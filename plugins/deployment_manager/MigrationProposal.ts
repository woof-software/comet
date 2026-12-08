import { Contract, providers, utils } from 'ethers';
import type { MigrationAttempt } from './MigrationJournal';
import type { MigrationRegistryEntry } from './MigrationRegistry';

const governorAbi = new utils.Interface([
  'event ProposalCreated(uint256 proposalId,address proposer,address[] targets,uint256[] values,string[] signatures,bytes[] calldatas,uint256 startBlock,uint256 endBlock,string description)',
  'event ProposalExecuted(uint256 proposalId)',
  'function state(uint256 proposalId) view returns (uint8)',
  'function timelock() view returns (address)',
]);
const receiverAbi = new utils.Interface([
  'event ProposalCreated(address indexed rootMessageSender,uint256 id,address[] targets,uint256[] values,string[] signatures,bytes[] calldatas,uint256 eta)',
  'event ProposalExecuted(uint256 indexed id)',
  'function state(uint256 proposalId) view returns (uint8)',
]);
const bridgeSignatures = [
  ['createRetryableTicket(address,uint256,uint256,address,address,uint256,uint256,bytes)', 7],
  ['sendMessage(address,bytes,uint32)', 1],
  ['sendMessage(address,uint256,bytes)', 2],
] as const;
const bridgeSelectors = new Set(
  [...bridgeSignatures.map(([signature]) => signature), 'sendMessageToChild(address,bytes)']
    .map(signature => utils.id(signature).slice(0, 10))
);

function events(receipt: providers.TransactionReceipt | null, address: string, abi: utils.Interface, name: string) {
  if (receipt?.status !== 1) return [];
  const topic = abi.getEventTopic(name);
  return receipt.logs
    .filter(log => log.topics[0] === topic && log.address.toLowerCase() === address.toLowerCase())
    .map(log => abi.parseLog(log).args);
}

function proposalCreated(receipt: providers.TransactionReceipt | null, governor: string) {
  const [proposal, ...others] = events(receipt, governor, governorAbi, 'ProposalCreated');
  if (!proposal || others.length) throw new Error('Expected exactly one confirmed ProposalCreated event from the configured governor. Review before retrying.');
  return proposal;
}

export function confirmedProposal(attempt: MigrationAttempt, receipt: providers.TransactionReceipt | null): MigrationRegistryEntry {
  // The governor event supplies the proposal ID after the submission is confirmed.
  if (!attempt.transactionHash || receipt?.transactionHash.toLowerCase() !== attempt.transactionHash.toLowerCase()) {
    throw new Error('The submission receipt is unavailable or does not match the attempt. Review before retrying.');
  }
  const proposal = proposalCreated(receipt, attempt.governor);
  if (attempt.proposalSigner && proposal.proposer.toLowerCase() !== attempt.proposalSigner.toLowerCase()) {
    throw new Error('The confirmed proposal was created by a different signer. Review before retrying.');
  }
  checkDestinationActions(proposal, attempt.expectedDestinationActions);
  return {
    status: 'proposed',
    governanceChainId: attempt.governanceChainId,
    governor: attempt.governor,
    proposalId: proposal.proposalId.toString(),
    proposeTx: receipt.transactionHash,
    expectedDestinationActions: attempt.expectedDestinationActions,
  };
}

type ProviderForChain = (chainId: number) => Promise<providers.Provider>;

async function executionBlock(contract: Contract, id: string, start: number, end: number, executed: number) {
  let low = start;
  let high = end;
  // Execution is final, so find its first block without scanning the full history.
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (await contract.state(id, { blockTag: mid }) === executed) high = mid;
    else low = mid + 1;
  }
  return low;
}

async function executionHash(
  provider: providers.Provider, contract: Contract, id: string, start: number, latest: number, executed: number, indexed: boolean
) {
  const block = await executionBlock(contract, id, start, latest, executed);
  const topics = [contract.interface.getEventTopic('ProposalExecuted')];
  if (indexed) topics.push(utils.hexZeroPad(utils.hexlify(BigInt(id)), 32));
  const logs = await provider.getLogs({ address: contract.address, topics, fromBlock: block, toBlock: block });
  const matches = logs.filter(log => contract.interface.parseLog(log).args[0].toString() === id);
  if (matches.length !== 1) throw new Error(`Could not verify execution for proposal ${id}`);
  return matches[0].transactionHash;
}

function actionCalldata(proposal: utils.Result, index: number): string {
  const signature = proposal.signatures[index];
  return signature
    ? utils.id(signature).slice(0, 10) + proposal.calldatas[index].slice(2)
    : proposal.calldatas[index];
}

function checkDestinationActions(proposal: utils.Result, expected: number[]) {
  if (expected.some(index => index >= proposal.targets.length)) {
    throw new Error('A declared destination action is outside the submitted proposal. Review before retrying.');
  }
  const missing = (proposal.targets as string[])
    .map((_, index) => index)
    .filter(index => bridgeSelectors.has(actionCalldata(proposal, index).slice(0, 10)) && !expected.includes(index));
  if (missing.length) {
    throw new Error(`Missing destination action indexes: ${missing.join(', ')}. Review the submitted proposal.`);
  }
}

function matchesBridgeAction(proposal: utils.Result, index: number, event: utils.Result, receiver: string) {
  const calldata = actionCalldata(proposal, index);
  const method = bridgeSignatures.find(([sig]) => utils.id(sig).slice(0, 10) === calldata?.slice(0, 10));
  if (!method) return false;
  const [methodSignature, payloadIndex] = method;
  const decoded = new utils.Interface([`function ${methodSignature}`]).decodeFunctionData(methodSignature, calldata);
  // Use positions because ethers Result.values is also an Array method.
  const payload = utils.defaultAbiCoder.encode(['address[]', 'uint256[]', 'string[]', 'bytes[]'], event.slice(2, 6));
  return decoded[0].toLowerCase() === receiver.toLowerCase() && decoded[payloadIndex] === payload;
}

export async function syncMigrationProposal(
  entry: MigrationRegistryEntry, providerForChain: ProviderForChain, verifyFinal = false
): Promise<MigrationRegistryEntry> {
  const active = ['proposed', 'queued', 'pending-l2'].includes(entry.status);
  const verifyExecution = verifyFinal && ['executed', 'failed-on-l2'].includes(entry.status);
  if (!active && !verifyExecution) return entry;
  const { governanceChainId, governor, proposalId, proposeTx } = entry;
  if (governanceChainId === undefined || !governor || !proposalId || !proposeTx) {
    throw new Error(`Migration with status ${entry.status} is missing governance proposal data`);
  }
  const provider = await providerForChain(governanceChainId);
  const receipt = await provider.getTransactionReceipt(proposeTx);
  const created = proposalCreated(receipt, governor);
  if (created.proposalId.toString() !== proposalId) throw new Error(`Submission receipt does not match proposal ${proposalId}`);
  const expected = entry.expectedDestinationActions;
  if (expected) checkDestinationActions(created, expected);
  const contract = new Contract(governor, governorAbi, provider);
  const latest = await provider.getBlockNumber();
  const state = await contract.state(proposalId, { blockTag: latest });
  const statuses = ['proposed', 'proposed', 'cancelled', 'defeated', 'proposed', 'queued', 'expired'] as const;
  if (state !== 7) {
    if (!statuses[state]) throw new Error(`Unknown governor state for proposal ${proposalId}`);
    const next = { ...entry, status: statuses[state] };
    delete next.executeTx;
    return next;
  }
  const executeTx = await executionHash(provider, contract, proposalId, receipt.blockNumber, latest, 7, false);
  // A missing declaration is not proof that a historical proposal was L1-only.
  if (!expected) return { ...entry, status: 'pending-l2', executeTx };
  if (!expected.length) return { ...entry, status: 'executed', executeTx };
  if (!entry.destinationProposals?.length) return { ...entry, status: 'pending-l2', executeTx };

  const timelock: string = await contract.timelock({ blockTag: receipt.blockNumber });
  const destinations = await Promise.all(entry.destinationProposals.map(async destination => {
    if (!expected.includes(destination.actionIndex)) throw new Error('Unexpected destination action in registry');
    const l2 = await providerForChain(destination.chainId);
    const l2Receipt = await l2.getTransactionReceipt(destination.createTx);
    // Tie this destination proposal to the payload of the declared L1 action.
    const matches = events(l2Receipt, destination.receiver, receiverAbi, 'ProposalCreated').filter(event =>
      event.id.toString() === destination.proposalId && event.rootMessageSender.toLowerCase() === timelock.toLowerCase() &&
      matchesBridgeAction(created, destination.actionIndex, event, destination.receiver)
    );
    if (matches.length !== 1) throw new Error(`Could not verify destination action ${destination.actionIndex}`);
    const receiver = new Contract(destination.receiver, receiverAbi, l2);
    const head = await l2.getBlockNumber();
    const state = await receiver.state(destination.proposalId, { blockTag: head });
    if (state === 2) {
      return { ...destination, status: 'executed' as const,
        executeTx: await executionHash(l2, receiver, destination.proposalId, l2Receipt.blockNumber, head, 2, true) };
    }
    if (state !== 0 && state !== 1) throw new Error(`Unknown state for destination action ${destination.actionIndex}`);
    const next = { ...destination, status: state === 0 ? 'queued' as const : 'expired' as const };
    delete next.executeTx;
    return next;
  }));

  // Count actions by index because one chain can receive several separate messages.
  const status = destinations.some(destination => destination.status === 'expired') ? 'failed-on-l2'
    : expected.every(index => destinations.some(destination => destination.actionIndex === index && destination.status === 'executed'))
      ? 'executed' : 'pending-l2';
  return { ...entry, status, executeTx, destinationProposals: destinations };
}
