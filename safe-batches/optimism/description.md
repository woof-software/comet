# Optimism: SP2 migration batches

All batches run on Mainnet. Call path: TMC Safe `0x8BacCcA3e83843555867b3865d7689D099406567` → Treasury Timelock `0xefeD08b791423C7D7937507Cf840E86a7ddC11c1` (OpenZeppelin TimelockController, 2-day delay) → Compound Timelock `0x6d903f6003cca6255D85CcA4D3B5E5146dC33925` (2-day delay) → L1CrossDomainMessenger, which sends the messages to Optimism. The Treasury Timelock must be the admin of the Compound Timelock.
Every Safe tx calls the Treasury Timelock with target = Compound Timelock, value 0, predecessor 0 and salt 0. Its payload is a Compound Timelock call with eta `1798120800` (2026-12-24 14:00 UTC).

| Step | Batch | When |
|---|---|---|
| 1 | `sp2_optimism_schedule.json` | Before 2026-12-20 14:00 UTC |
| 2 | `sp2_optimism_migration.json` | 2 days after step 1, before 2026-12-22 14:00 UTC |
| 3 | `sp2_optimism_execution.json` | From 2026-12-24 14:00 UTC until 2027-01-07 14:00 UTC |

## sp2_optimism_schedule.json

6 txs `schedule(Compound Timelock, 0, call, 0, 0, 172800)`. Txs 1–3 schedule the `queueTransaction` calls of `sp2_optimism_migration.json`, txs 4–6 the `executeTransaction` calls of `sp2_optimism_execution.json`, in the same order.

## sp2_optimism_migration.json

Contains transactions necessary to migrate Configurator on Optimism and Optimism markets to Service Patch 2.
3 txs `execute(Compound Timelock, 0, queueTransaction(L1CrossDomainMessenger, 0, sendMessage, data, eta), 0, 0)`. Each queues one of the calls below in the Compound Timelock.

Each message calls the Optimism BridgeReceiver with a proposal (targets, values, signatures, calldatas). The BridgeReceiver queues it in the Optimism Timelock as one Optimism proposal.

| Contract | Address |
|---|---|
| L1CrossDomainMessenger (mainnet) | `0x25ace71c97B33Cc4729CF772ae268934F7ab5fA1` |
| BridgeReceiver | `0xC3a73A70d1577CD5B02da0bA91C0Afc8fA434DAF` |
| Optimism Timelock | `0xd98Be00b5D27fc98112BdE293e487f8D4cA57d07` |
| Configurator (proxy) | `0x84E93EC6170ED630f5ebD89A1AAE72d4F63f2713` |
| Old CometProxyAdmin | `0x24D86Da09C4Dd64e50dB7501b0f695d030f397aF` |
| New CometProxyAdmin | `0xD48e4e7d395F5e990be0a862B5f5e3bcdB5ae0e3` |
| MarketAdminPermissionChecker | `0x62DD0452411113404cf9a7fE88A5E6E86f9B71a6` |
| ConfiguratorIntermediate | `0xA6E2174FBa4A13eeFb0006D6A7c4f338B4F1DaC2` |
| Configurator implementation | `0x069a4A8527Eb55dE75A5F309c3EF16196a6d0844` |
| AssetListFactory 2.0.0 | `0x1D073c96b43fa429f9CA37996A04F4a46b23526b` |
| CometFactory 1.2.2 | `0xB534bd08A60173F7783037ed79bEA90121197128` |

| Market | Comet | AssetList (proxy) | CometExt |
|---|---|---|---|
| cUSDCv3 | `0x2e44e174f7D53F0212823acC11C01A11d58c5bCB` | `0x6Af327313876eF9a5D342105747Ebf3aa2543547` | `0x1e64ECB8CBF3Fc642aE76ca1D5c5F6Ddd6eF9497` |
| cUSDTv3 | `0x995E394b8B2437aC8Ce61Ee0bC610D617962B214` | `0x98fA39d63cD7fa3cB265b8eDEFFf468Dd90509B1` | `0xa95891B44cE208F80d5d9d4DC435f8f956aFb799` |
| cWETHv3 | `0xE36A30D249f7761327fd973001A32010b521b6Fd` | `0xad18D112dA66f2af6921b6105D4acF0a586B37bC` | `0x3eB48218bD3C0b6C89592d79f6F63dD243D4ca9B` |

| Tx | L2 gas limit | Optimism proposal |
|---|---|---|
| 1 | 8,000,000 | Configurator migration, 17 actions |
| 2 | 1,000,000 | Upgrade cUSDCv3 and cUSDTv3, 2 actions |
| 3 | 1,000,000 | Upgrade cWETHv3, 1 action |

Optimism proposal of tx 1:

| Action | Call | Effect |
|---|---|---|
| 1 | New CometProxyAdmin `setMarketAdminPermissionChecker(MarketAdminPermissionChecker)` | Gives the new proxy admin the current market admin permission checker |
| 2 | Old CometProxyAdmin `upgrade(Configurator, ConfiguratorIntermediate)` | Switches the Configurator to the intermediate implementation |
| 3 | Configurator `migrateAssetConfig([all 3 Comets])` | Moves the asset configs of each market out of its V1 Configuration into the new asset config storage |
| 4 | Old CometProxyAdmin `upgrade(Configurator, Configurator implementation)` | Switches the Configurator to the final implementation |
| 5 | Old CometProxyAdmin `changeProxyAdmin(Configurator, New CometProxyAdmin)` | Moves the Configurator to the new proxy admin |
| 6–8 | Old CometProxyAdmin `changeProxyAdmin(Comet, New CometProxyAdmin)` | Moves cUSDCv3, cUSDTv3, cWETHv3 to the new proxy admin |
| 9–11 | Configurator `setAssetListFactory(Comet, AssetListFactory)` | Sets the asset list factory of each market, same market order |
| 12–14 | Configurator `setConfiguration(Comet, configuration)` | Sets the configuration of each market, same market order: the current values, with `extensionDelegate` = its CometExt, `maxSupportedUtilization` = 2e18 (200%) and `assetList` = its AssetList proxy |
| 15–17 | Configurator `setFactory(Comet, CometFactory)` | Sets the Comet factory of each market, same market order |

Optimism proposals of tx 2 and tx 3: New CometProxyAdmin `deployAndUpgradeTo(Configurator, Comet)` for cUSDCv3 and cUSDTv3 (tx 2), then cWETHv3 (tx 3). Each deploys a new Comet implementation from the market's configuration and upgrades the proxy to it.

## sp2_optimism_execution.json

Executes the 3 calls queued by `sp2_optimism_migration.json`.
Each tx is `execute(Compound Timelock, 0, executeTransaction(L1CrossDomainMessenger, 0, sendMessage, data, eta), 0, 0)` with the same arguments as its queued call, and sends one message to Optimism. Each message arrives as one Optimism proposal.
