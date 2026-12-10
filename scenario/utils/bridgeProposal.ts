import { DeploymentManager } from '../../plugins/deployment_manager';
import { BridgedProposalState, OpenBridgedProposal } from '../context/Gov';
import { fetchLogs } from '../../plugins/scenario/utils/fetchLogs';
import { setNextBaseFeeToZero, setNextBlockTimestamp } from './hreUtils';

export async function getOpenBridgedProposals(
  deploymentManager: DeploymentManager,
): Promise<OpenBridgedProposal[]> {
  const receiver = await deploymentManager.contract('bridgeReceiver');
  if (receiver === undefined) return [];
  const timelockBuf = deploymentManager.network === 'ronin' ? 500 : 500_000; // XXX using a high value because Arbitrum has fast block times
  const searchBlocks = timelockBuf;
  const block = await deploymentManager.hre.ethers.provider.getBlockNumber();
  const filter = receiver.filters.ProposalCreated();
  const allLogs = await fetchLogs(deploymentManager.hre, receiver, filter, block - searchBlocks, block);
  const logs = allLogs.filter((log) => log.args !== undefined);
  const states = await Promise.all(logs.map(({ args: [, id] }) => receiver.state(id)));
  const proposals: OpenBridgedProposal[] = [];
  for (const [i, log] of logs.entries()) {
    const [, id, , , , , eta] = log.args;
    if ([BridgedProposalState.Queued].includes(states[i])) {
      proposals.push({ id, eta });
    }
  }
  return proposals;
}

export async function executeBridgedProposal(
  deploymentManager: DeploymentManager,
  proposal: OpenBridgedProposal,
) {
  const receiver = await deploymentManager.getContractOrThrow('bridgeReceiver');
  const { id, eta } = proposal;

  const blockNow = await deploymentManager.hre.ethers.provider.getBlock('latest');
  // fast forward l2 time
  await setNextBlockTimestamp(deploymentManager, Math.max(eta.toNumber() + 1, blockNow.timestamp + 1));

  // execute queued proposal
  await setNextBaseFeeToZero(deploymentManager);
  await receiver.executeProposal(id, { gasPrice: 0 });
}
