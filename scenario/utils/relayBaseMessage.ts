import { DeploymentManager } from '../../plugins/deployment_manager';
import { impersonateAddress } from '../../plugins/scenario/utils';
import { setNextBaseFeeToZero, setNextBlockTimestamp } from './hreUtils';
import { BigNumber, ethers } from 'ethers';
import { Log } from '@ethersproject/abstract-provider';
import { OpenBridgedProposal } from '../context/Gov';
import { applyL1ToL2Alias, isTenderlyLog } from './index';
import { fetchBridgeReceiverProposals } from './bridgeReceiverProposals';
import { BRIDGE_ERC20_TO_SIGNATURE, simulateOpStackBridgeERC20To } from './opStackL2ToL1Transfer';
/*
The Base relayer applies an offset to the message sender.

applyL1ToL2Alias mimics the AddressAliasHelper.applyL1ToL2Alias fn that converts
an L1 address to its offset, L2 equivalent.

https://basescan.org/address/0x4200000000000000000000000000000000000007#code
*/

export default async function relayBaseMessage(
  governanceDeploymentManager: DeploymentManager,
  bridgeDeploymentManager: DeploymentManager,
  startingBlockNumber: number,
  tenderlyLogs?: any[]
) {
  const baseL1CrossDomainMessenger = await governanceDeploymentManager.getContractOrThrow('baseL1CrossDomainMessenger');
  const bridgeReceiver = await bridgeDeploymentManager.getContractOrThrow('bridgeReceiver');
  const l2CrossDomainMessenger = await bridgeDeploymentManager.getContractOrThrow('l2CrossDomainMessenger');
  const l2StandardBridge = await bridgeDeploymentManager.getContractOrThrow('l2StandardBridge');
  const l2USDSBridge = await bridgeDeploymentManager.contract('l2USDSBridge');

  const openBridgedProposals: OpenBridgedProposal[] = [];

  // Grab all events on the L1CrossDomainMessenger contract since the `startingBlockNumber`
  const filter = baseL1CrossDomainMessenger.filters.SentMessage();
  let sentMessageEvents: Log[] = [];

  if (tenderlyLogs) {
    const sentMessageTopic = baseL1CrossDomainMessenger.interface.getEventTopic('SentMessage');

    const tenderlySentMessageEvents = tenderlyLogs.filter(log =>
      log.raw?.topics?.[0] === sentMessageTopic &&
      log.raw?.address?.toLowerCase() === baseL1CrossDomainMessenger.address.toLowerCase()
    );

    const realSentMessageEvents = await governanceDeploymentManager.hre.ethers.provider.getLogs({
      fromBlock: startingBlockNumber,
      toBlock: 'latest',
      address: baseL1CrossDomainMessenger.address,
      topics: filter.topics!,
    });

    sentMessageEvents = [...realSentMessageEvents, ...tenderlySentMessageEvents];
  } else {
    sentMessageEvents = await governanceDeploymentManager.hre.ethers.provider.getLogs({
      fromBlock: startingBlockNumber,
      toBlock: 'latest',
      address: baseL1CrossDomainMessenger.address,
      topics: filter.topics!,
    });
  }

  for (let sentMessageEvent of sentMessageEvents) {
    let parsedLog;
    
    if (isTenderlyLog(sentMessageEvent)) {
      parsedLog = baseL1CrossDomainMessenger.interface.parseLog({
        topics: sentMessageEvent.raw.topics,
        data: sentMessageEvent.raw.data,
      });
    } else {
      parsedLog = baseL1CrossDomainMessenger.interface.parseLog(sentMessageEvent);
    }

    const {
      args: { target, sender, message, messageNonce, gasLimit },
    } = parsedLog;

    const aliasedSigner = await impersonateAddress(
      bridgeDeploymentManager,
      applyL1ToL2Alias(baseL1CrossDomainMessenger.address)
    );

    let relayMessageTxn: { events: any[], gasUsed: BigNumber };
    await setNextBaseFeeToZero(bridgeDeploymentManager);
    
    if (tenderlyLogs) {
      const callData = l2CrossDomainMessenger.interface.encodeFunctionData(
        'relayMessage',
        [messageNonce, sender, target, 0, 0, message]
      );
      bridgeDeploymentManager.stashRelayMessage(
        l2CrossDomainMessenger.address,
        callData,
        aliasedSigner.address
      );
    }

    relayMessageTxn = await (
      await l2CrossDomainMessenger
        .connect(aliasedSigner)
        .relayMessage(messageNonce, sender, target, 0, 0, message, {
          gasPrice: 0,
          gasLimit,
        })
    ).wait();

    // Try to decode the SentMessage data to determine what type of cross-chain activity this is. So far,
    // there are two types:
    // 1. Bridging ERC20 token or ETH
    // 2. Cross-chain message passing
    if (target === l2StandardBridge.address || (l2USDSBridge && target === l2USDSBridge.address)) {
      // Bridging ERC20 token
      const messageWithoutPrefix = message.slice(2); // strip out the 0x prefix
      const messageWithoutSigHash = '0x' + messageWithoutPrefix.slice(8);
      try {
        // 1a. Bridging ERC20 token
        const { _l2Token, l1Token, _from, to, amount, _data } =
          ethers.utils.defaultAbiCoder.decode(
            ['address l2Token', 'address l1Token', 'address from', 'address to', 'uint256 amount', 'bytes data'],
            messageWithoutSigHash
          );

        console.log(
          `[${governanceDeploymentManager.network} -> ${bridgeDeploymentManager.network}] Bridged over ${amount} of ${l1Token} to user ${to}`
        );
      } catch (e) {
        // 1a. Bridging ETH
        const { _from, to, amount, _data } = ethers.utils.defaultAbiCoder.decode(
          ['address from', 'address to', 'uint256 amount', 'bytes data'],
          messageWithoutSigHash
        );

        const oldBalance = await bridgeDeploymentManager.hre.ethers.provider.getBalance(to);
        const newBalance = oldBalance.add(BigNumber.from(amount));
        // This is our best attempt to mimic the deposit transaction type (not supported in Hardhat) that Optimism uses to deposit ETH to an L2 address
        await bridgeDeploymentManager.hre.ethers.provider.send('hardhat_setBalance', [
          to,
          ethers.utils.hexStripZeros(newBalance.toHexString()),
        ]);

        console.log(
          `[${governanceDeploymentManager.network} -> ${bridgeDeploymentManager.network}] Bridged over ${amount} of ETH to user ${to}`
        );
      }
    } else if (target === bridgeReceiver.address) {
      // Cross-chain message passing
      if (relayMessageTxn) {
        const proposalCreatedEvent = relayMessageTxn.events.find(
          (event) => event.address === bridgeReceiver.address
        );
        // The L2 messenger catches a failed call, e.g. out of gas, and only records it
        if (!proposalCreatedEvent) {
          throw new Error(
            `[${governanceDeploymentManager.network} -> ${bridgeDeploymentManager.network}] Message ${messageNonce} to the BridgeReceiver failed on L2, using ${relayMessageTxn.gasUsed} of ${gasLimit} gas`
          );
        }
        const {
          args: { id, eta },
        } = bridgeReceiver.interface.parseLog(proposalCreatedEvent);
        console.log(
          `[${governanceDeploymentManager.network} -> ${bridgeDeploymentManager.network}] Queued bridged proposal ${id} using ${relayMessageTxn.gasUsed} of ${gasLimit} gas`
        );

        // Add the proposal to the list of open bridged proposals to be executed after all the messages have been relayed
        openBridgedProposals.push({ id, eta });
      }
    } else {
      throw new Error(
        `[${governanceDeploymentManager.network} -> ${bridgeDeploymentManager.network}] Unrecognized target for cross-chain message`
      );
    }
  }

  // Execute open bridged proposals now that all messages have been bridged
  for (let proposal of openBridgedProposals) {
    const { eta, id } = proposal;
    // Fast forward l2 time
    await setNextBlockTimestamp(bridgeDeploymentManager, eta.toNumber() + 1);

    // Execute queued proposal
    await setNextBaseFeeToZero(bridgeDeploymentManager);
    if (tenderlyLogs) {
      const callData = bridgeReceiver.interface.encodeFunctionData(
        'executeProposal',
        [id]
      );
      const signer = await bridgeDeploymentManager.getSigner();
      bridgeDeploymentManager.stashRelayMessage(
        bridgeReceiver.address,
        callData,
        await signer.getAddress()
      );
    } else {
      const receipt = await (await bridgeReceiver.executeProposal(id, { gasPrice: 0 })).wait();
      console.log(
        `[${governanceDeploymentManager.network} -> ${bridgeDeploymentManager.network}] Executed bridged proposal ${id} using ${receipt.gasUsed} gas`
      );
      continue;
    }
    console.log(
      `[${governanceDeploymentManager.network} -> ${bridgeDeploymentManager.network}] Executed bridged proposal ${id}`
    );
  }

  return openBridgedProposals;
}

export async function simulateL2ToL1TokenBridging(
  governanceDeploymentManager: DeploymentManager,
  bridgeDeploymentManager: DeploymentManager,
  l2StartingBlockNumber?: number,
  tenderlyLogs?: any[],
  proposalIds?: BigNumber[]
) {
  if(tenderlyLogs) {
    return;
  }
  console.log('Simulating L2→L1 token bridging for any executed Base proposals...');

  // L1 contracts
  const baseL1CrossDomainMessenger = await governanceDeploymentManager.getContractOrThrow('baseL1CrossDomainMessenger');
  const baseL1Bridge = await governanceDeploymentManager.getContractOrThrow('baseL1StandardBridge');
  const BASE_L1_PORTAL = '0x49048044D57e1C92A77f79988d21Fa8fAF74E97e';

  const { events } = await fetchBridgeReceiverProposals(bridgeDeploymentManager, l2StartingBlockNumber, proposalIds);

  for (const { signatures, calldatas } of events) {
    for (let i = 0; i < signatures.length; i++) {
      if (signatures[i] === BRIDGE_ERC20_TO_SIGNATURE) {
        await simulateOpStackBridgeERC20To(governanceDeploymentManager, bridgeDeploymentManager, calldatas[i], {
          networkLabel: 'Base',
          l1Portal: BASE_L1_PORTAL,
          l1CrossDomainMessenger: baseL1CrossDomainMessenger,
          l1StandardBridge: baseL1Bridge,
        });
      }
    }
  }
}
