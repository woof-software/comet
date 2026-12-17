# Base: SP2 migration batches

All batches run on Mainnet. Call path: TMC Safe `0x8BacCcA3e83843555867b3865d7689D099406567` → Treasury Timelock `0xefeD08b791423C7D7937507Cf840E86a7ddC11c1` (OpenZeppelin TimelockController, 2-day delay) → Compound Timelock `0x6d903f6003cca6255D85CcA4D3B5E5146dC33925` (2-day delay) → L1CrossDomainMessenger, which sends the messages to Base. The Treasury Timelock must be the admin of the Compound Timelock.
Every Safe tx calls the Treasury Timelock with target = Compound Timelock, value 0, predecessor 0 and salt 0. Its payload is a Compound Timelock call with eta `1798120800` (2026-12-24 14:00 UTC).

| Step | Batch | When |
|---|---|---|
| 1 | `sp2_base_schedule.json` | Before 2026-12-20 14:00 UTC |
| 2 | `sp2_base_migration.json` | 2 days after step 1, before 2026-12-22 14:00 UTC |
| 3 | `sp2_base_execution.json` | From 2026-12-24 14:00 UTC until 2027-01-07 14:00 UTC |

## sp2_base_schedule.json

6 txs `schedule(Compound Timelock, 0, call, 0, 0, 172800)`. Txs 1–3 schedule the `queueTransaction` calls of `sp2_base_migration.json`, txs 4–6 the `executeTransaction` calls of `sp2_base_execution.json`, in the same order.

## sp2_base_migration.json

Contains transactions necessary to migrate Configurator on Base and Base markets to Service Patch 2.
3 txs `execute(Compound Timelock, 0, queueTransaction(L1CrossDomainMessenger, 0, sendMessage, data, eta), 0, 0)`. Each queues one of the calls below in the Compound Timelock.

Each message calls the Base BridgeReceiver with a proposal (targets, values, signatures, calldatas). The BridgeReceiver queues it in the Base Timelock as one Base proposal. The gas limit only covers queueing it.

| Contract | Address |
|---|---|
| L1CrossDomainMessenger (mainnet) | `0x866E82a600A1414e583f7F13623F1aC5d58b0Afa` |
| BridgeReceiver | `0x18281dfC4d00905DA1aaA6731414EABa843c468A` |
| Base Timelock | `0xCC3E7c85Bb0EE4f09380e041fee95a0caeDD4a02` |
| Configurator (proxy) | `0x45939657d1CA34A8FA39A924B71D28Fe8431e581` |
| Old CometProxyAdmin | `0xbdE8F31D2DdDA895264e27DD990faB3DC87b372d` |
| New CometProxyAdmin | `0x261841f4Be6066a7F824feEF98798dfdB52F056F` |
| ConfiguratorIntermediate | `0x0Af91E13383FD771f21B40b79421B2d59E8214C2` |
| Configurator implementation | `0x2529f183b387A8D127961f9e48d2D6336Eb1C043` |
| AssetListFactory 2.0.0 | `0x1D073c96b43fa429f9CA37996A04F4a46b23526b` |
| CometFactory 1.2.2 | `0xB534bd08A60173F7783037ed79bEA90121197128` |

| Market | Comet | AssetList (proxy) | CometExt |
|---|---|---|---|
| cUSDCv3 | `0xb125E6687d4313864e53df431d5425969c15Eb2F` | `0xA6E2174FBa4A13eeFb0006D6A7c4f338B4F1DaC2` | `0x1e64ECB8CBF3Fc642aE76ca1D5c5F6Ddd6eF9497` |
| cWETHv3 | `0x46e6b214b524310239732D51387075E0e70970bf` | `0x943c2789960141Fe8F27f50E1Ceb9Fd8AC63FC4a` | `0x3eB48218bD3C0b6C89592d79f6F63dD243D4ca9B` |
| cAEROv3 | `0x784efeB622244d2348d4F2522f8860B96fbEcE89` | `0x79553746Db89fd07C3FCBB7eC8ce6C91Ea5ED498` | `0xfb029169615cb6F98165aF6b3bFFbdD3B6bfB2F4` |
| cUSDbCv3 | `0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf` | `0x04eAB657b065238aA67C3879f4d71BfdD09C2796` | `0xC93E5A2f50dFDC1c54Aa343273469c23E8E89dCC` |
| cUSDSv3 | `0x2c776041CCFe903071AF44aa147368a9c8EEA518` | `0xe51a17c21B4CD878CdAE305df9baCC3477425282` | `0x608Ea8aAfBC19D8B8683fa856Ee21E4161e4E2B4` |

| Tx | L2 gas limit | Base proposal |
|---|---|---|
| 1 | 8,000,000 | Configurator migration, 24 actions |
| 2 | 1,000,000 | Upgrade cUSDCv3, cWETHv3 and cAEROv3, 3 actions |
| 3 | 1,000,000 | Upgrade cUSDbCv3 and cUSDSv3, 2 actions |

Base proposal of tx 1:

| Action | Call | Effect |
|---|---|---|
| 1 | Old CometProxyAdmin `upgrade(Configurator, ConfiguratorIntermediate)` | Switches the Configurator to the intermediate implementation |
| 2 | Configurator `migrateAssetConfig([all 5 Comets])` | Moves the asset configs of each market out of its V1 Configuration into the new asset config storage |
| 3 | Old CometProxyAdmin `upgrade(Configurator, Configurator implementation)` | Switches the Configurator to the final implementation |
| 4 | Old CometProxyAdmin `changeProxyAdmin(Configurator, New CometProxyAdmin)` | Moves the Configurator to the new proxy admin |
| 5–9 | Old CometProxyAdmin `changeProxyAdmin(Comet, New CometProxyAdmin)` | Moves cUSDCv3, cWETHv3, cAEROv3, cUSDbCv3, cUSDSv3 to the new proxy admin |
| 10–14 | Configurator `setAssetListFactory(Comet, AssetListFactory)` | Sets the asset list factory of each market, same market order |
| 15–19 | Configurator `setConfiguration(Comet, configuration)` | Sets the configuration of each market, same market order: the current values, with `extensionDelegate` = its CometExt, `maxSupportedUtilization` = 2e18 (200%) and `assetList` = its AssetList proxy |
| 20–24 | Configurator `setFactory(Comet, CometFactory)` | Sets the Comet factory of each market, same market order |

Base proposals of tx 2 and tx 3: New CometProxyAdmin `deployAndUpgradeTo(Configurator, Comet)` for cUSDCv3, cWETHv3 and cAEROv3 (tx 2), then cUSDbCv3 and cUSDSv3 (tx 3). Each deploys a new Comet implementation from the market's configuration and upgrades the proxy to it.

## sp2_base_execution.json

Executes the 3 calls queued by `sp2_base_migration.json`.
Each tx is `execute(Compound Timelock, 0, executeTransaction(L1CrossDomainMessenger, 0, sendMessage, data, eta), 0, 0)` with the same arguments as its queued call, and sends one message to Base. Each message arrives as one Base proposal.
