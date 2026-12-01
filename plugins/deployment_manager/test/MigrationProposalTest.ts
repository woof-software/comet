import assert from 'node:assert/strict';
import { BigNumber, providers, utils } from 'ethers';
import { confirmedProposal, syncMigrationProposal } from '../MigrationProposal';
import type { MigrationAttempt } from '../MigrationJournal';
import type { DestinationProposal } from '../MigrationRegistry';

const address = (value: number) => utils.hexZeroPad(utils.hexlify(value), 20);
const hash = (value: number) => utils.hexZeroPad(utils.hexlify(value), 32);
const governor = address(1);
const timelock = address(2);
const receiver = address(3);
const bridge = address(4);
const governorAbi = new utils.Interface([
  'event ProposalCreated(uint256 proposalId,address proposer,address[] targets,uint256[] values,string[] signatures,bytes[] calldatas,uint256 startBlock,uint256 endBlock,string description)',
  'event ProposalExecuted(uint256 proposalId)',
  'function state(uint256) view returns (uint8)',
  'function timelock() view returns (address)',
]);
const receiverAbi = new utils.Interface([
  'event ProposalCreated(address indexed rootMessageSender,uint256 id,address[] targets,uint256[] values,string[] signatures,bytes[] calldatas,uint256 eta)',
  'event ProposalExecuted(uint256 indexed id)',
  'function state(uint256) view returns (uint8)',
]);
const messenger = new utils.Interface(['function sendMessage(address,bytes,uint32)']);
const attempt: MigrationAttempt = {
  governanceChainId: 1, governor, startedAt: '2026-11-27T00:00:00Z',
  transactionHash: hash(1), expectedDestinationActions: [],
};

function log(abi: utils.Interface, event: string, emitter: string, tx: number, values: unknown[]) {
  return { address: emitter, transactionHash: hash(tx), ...abi.encodeEventLog(abi.getEvent(event), values) } as providers.Log;
}

function receipt(event: providers.Log) {
  return { status: 1, blockNumber: 1, transactionHash: event.transactionHash, logs: [event] } as providers.TransactionReceipt;
}

function fixture(payloads: string[] = []) {
  const submission = receipt(log(governorAbi, 'ProposalCreated', governor, 1, [
    123, address(5), payloads.map(() => bridge), payloads.map(() => 0), payloads.map(() => ''),
    payloads.map(payload => messenger.encodeFunctionData('sendMessage', [receiver, payload, 1])),
    2, 3, 'Fixture proposal',
  ]));
  const transactions = new Map([[submission.transactionHash, submission]]);
  const executed = new Map<string, providers.Log>();
  const l1Execution = log(governorAbi, 'ProposalExecuted', governor, 2, [123]);
  executed.set(governor, l1Execution);

  const provider = {
    _isProvider: true,
    resolveName: async (name: string) => name,
    getBlockNumber: async () => 2,
    getTransactionReceipt: async (key: string) => transactions.get(key) ?? null,
    call: async (transaction: providers.TransactionRequest, block: providers.BlockTag) => {
      const abi = transaction.to === governor ? governorAbi : receiverAbi;
      const call = abi.parseTransaction({ data: transaction.data as string });
      if (call.name === 'timelock') return abi.encodeFunctionResult('timelock', [timelock]);
      const id = (call.args[0] as BigNumber).toNumber();
      const state = transaction.to === governor
        ? (block === 2 ? 7 : 5)
        : (block === 2 && executed.has(String(id)) ? 2 : 0);
      return abi.encodeFunctionResult('state', [state]);
    },
    getLogs: async (filter: providers.Filter) => filter.address === governor
      ? [l1Execution]
      : [...executed.values()].filter(event => event.address === filter.address && event.topics[1] === filter.topics?.[1]),
  } as unknown as providers.Provider;
  return { submission, transactions, executed, providerForChain: async () => provider };
}

describe('Migration proposal evidence', () => {
  it('records the confirmed proposal from the governor receipt and rejects a missing receipt', () => {
    const { submission } = fixture();
    assert.equal(confirmedProposal(attempt, submission).proposalId, '123');
    assert.throws(() => confirmedProposal(attempt, null), /receipt is unavailable/);
    assert.throws(() => confirmedProposal({ ...attempt, governor: address(9) }, submission), /ProposalCreated/);
  });

  it('records execution evidence for an explicitly L1-only proposal', async () => {
    const { submission, providerForChain } = fixture();
    const entry = confirmedProposal(attempt, submission);
    const result = await syncMigrationProposal(entry, providerForChain);
    assert.equal(result.status, 'executed');
    assert.equal(result.executeTx, hash(2));
    const stale = { ...result, executeTx: hash(99) };
    assert.deepEqual(await syncMigrationProposal(stale, providerForChain), stale);
    assert.deepEqual(await syncMigrationProposal(stale, providerForChain, true), result);
  });

  it('keeps a bridge migration pending until both actions on the same chain execute', async () => {
    const actions = [address(7), address(8)].map(target => [[target], [0], [''], ['0x']]);
    const payloads = actions.map(action => utils.defaultAbiCoder.encode(['address[]', 'uint256[]', 'string[]', 'bytes[]'], action));
    const f = fixture(payloads);
    assert.throws(() => confirmedProposal(attempt, f.submission), /Missing destination action indexes: 0, 1/);
    assert.throws(
      () => confirmedProposal({ ...attempt, expectedDestinationActions: [0] }, f.submission),
      /Missing destination action indexes: 1/
    );
    const entry = confirmedProposal({ ...attempt, expectedDestinationActions: [0, 1] }, f.submission);
    await assert.rejects(
      () => syncMigrationProposal({ ...entry, expectedDestinationActions: [] }, f.providerForChain),
      /Missing destination action indexes: 0, 1/
    );
    const destinations: DestinationProposal[] = actions.map((action, actionIndex) => {
      const id = 67 + actionIndex;
      const creation = log(receiverAbi, 'ProposalCreated', receiver, 3 + actionIndex, [timelock, id, ...action, 1]);
      f.transactions.set(creation.transactionHash, receipt(creation));
      return { actionIndex, chainId: 42161, receiver, proposalId: String(id), createTx: creation.transactionHash, status: 'queued' };
    });
    assert.equal((await syncMigrationProposal({ ...entry, destinationProposals: [] }, f.providerForChain)).status, 'pending-l2');
    f.executed.set('67', log(receiverAbi, 'ProposalExecuted', receiver, 5, [67]));
    assert.equal((await syncMigrationProposal({ ...entry, destinationProposals: destinations }, f.providerForChain)).status, 'pending-l2');
    f.executed.set('68', log(receiverAbi, 'ProposalExecuted', receiver, 6, [68]));
    const result = await syncMigrationProposal({ ...entry, destinationProposals: destinations }, f.providerForChain);
    assert.equal(result.status, 'executed');
    assert.deepEqual(result.destinationProposals?.map(x => x.executeTx), [hash(5), hash(6)]);
  });
});
