# Arbitrum: SP2 migration batches

All batches run on Mainnet. Call path: TMC Safe `0x8BacCcA3e83843555867b3865d7689D099406567` → Treasury Timelock `0xefeD08b791423C7D7937507Cf840E86a7ddC11c1` (OpenZeppelin TimelockController, 2-day delay) → Compound Timelock `0x6d903f6003cca6255D85CcA4D3B5E5146dC33925` (2-day delay) → Inbox, which sends the messages to Arbitrum. The Treasury Timelock must be the admin of the Compound Timelock.
Every Safe tx calls the Treasury Timelock with target = Compound Timelock, value 0, predecessor 0 and salt 0. Its payload is a Compound Timelock call with eta `1798120800` (2026-12-24 14:00 UTC).

| Step | Batch | When |
|---|---|---|
| 1 | `sp2_arbitrum_schedule.json` | Before 2026-12-20 14:00 UTC |
| 2 | `sp2_arbitrum_migration.json` | 2 days after step 1, before 2026-12-22 14:00 UTC |
| 3 | `sp2_arbitrum_execution.json` | From 2026-12-24 14:00 UTC until 2027-01-07 14:00 UTC |

## sp2_arbitrum_schedule.json

6 txs `schedule(Compound Timelock, 0, call, 0, 0, 172800)`. Txs 1–3 schedule the `queueTransaction` calls of `sp2_arbitrum_migration.json`, txs 4–6 the `executeTransaction` calls of `sp2_arbitrum_execution.json`, in the same order.

## sp2_arbitrum_migration.json

Contains transactions necessary to migrate Configurator on Arbitrum and Arbitrum markets to Service Patch 2.
3 txs `execute(Compound Timelock, 0, queueTransaction(Inbox, value, createRetryableTicket, data, eta), 0, 0)`. Each queues one of the calls below in the Compound Timelock.

Each ticket calls the Arbitrum BridgeReceiver with a proposal (targets, values, signatures, calldatas). The BridgeReceiver queues it in the Arbitrum Timelock as one Arbitrum proposal.

| Contract | Address |
|---|---|
| Inbox (mainnet) | `0x4Dbd4fc535Ac27206064B68FfCf827b0A60BAB3f` |
| BridgeReceiver | `0x42480C37B249e33aABaf4c22B20235656bd38068` |
| Arbitrum Timelock | `0x3fB4d38ea7EC20D91917c09591490Eeda38Cf88A` |
| Configurator (proxy) | `0xb21b06D71c75973babdE35b49fFDAc3F82Ad3775` |
| Old CometProxyAdmin | `0xD10b40fF1D92e2267D099Da3509253D9Da4D715e` |
| New CometProxyAdmin | `0x1b23428AF3E726d941a5a8b7b9D4336C761517CF` |
| ConfiguratorIntermediate | `0x9f4001c75295049Dc5D566acfB27054D1fa1af35` |
| Configurator implementation | `0x2529f183b387A8D127961f9e48d2D6336Eb1C043` |
| AssetListFactory 2.0.0 | `0x1D073c96b43fa429f9CA37996A04F4a46b23526b` |
| CometFactory 1.2.2 | `0xB534bd08A60173F7783037ed79bEA90121197128` |
| ARB | `0x912CE59144191C1204E64559FE8253a0e49E6548` |

| Market | Comet | AssetList (proxy) | CometExt |
|---|---|---|---|
| cUSDCv3 | `0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf` | `0xd0f513BB3067C76affcAeb65f48365AA3e3bE615` | `0x1e64ECB8CBF3Fc642aE76ca1D5c5F6Ddd6eF9497` |
| cUSDCev3 | `0xA5EDBDD9646f8dFF606d7448e414884C7d905dCA` | `0x28fd9FA6C8E6e1bBcB09B2845D464F4772b45e09` | `0xFCE0E10173c64C08ccFe5a52197081c60Eaf63aE` |
| cUSDTv3 | `0xd98Be00b5D27fc98112BdE293e487f8D4cA57d07` | `0x40fCEe8Cdda01522846D197df9d9C1199B1CB1D3` | `0xa95891B44cE208F80d5d9d4DC435f8f956aFb799` |
| cWETHv3 | `0x6f7D514bbD4aFf3BcD1140B7344b32f063dEe486` | `0x3A36cddCE90BF28d40180F23729b01AB69C67d00` | `0x3eB48218bD3C0b6C89592d79f6F63dD243D4ca9B` |

| Tx | Ticket value | maxSubmissionCost | L2 gas limit | maxFeePerGas | Arbitrum proposal |
|---|---|---|---|---|---|
| 1 | 0.034616877 ETH | 0.01241441 ETH | 9,788,057 | 1 gwei | Configurator migration, 21 actions |
| 2 | 0.003810372 ETH | 0.00135521 ETH | 1,099,952 | 1 gwei | Upgrade cUSDCv3 and cUSDCev3, 2 actions |
| 3 | 0.003810033 ETH | 0.00135521 ETH | 1,099,613 | 1 gwei | Upgrade cUSDTv3 and cWETHv3, 2 actions |

Arbitrum proposal of tx 1:

| Action | Call | Effect |
|---|---|---|
| 1 | Old CometProxyAdmin `upgrade(Configurator, ConfiguratorIntermediate)` | Switches the Configurator to the intermediate implementation |
| 2 | Configurator `migrateAssetConfig([all 4 Comets])` | Moves the asset configs of each market out of its V1 Configuration into the new asset config storage |
| 3 | Old CometProxyAdmin `upgrade(Configurator, Configurator implementation)` | Switches the Configurator to the final implementation |
| 4 | Old CometProxyAdmin `changeProxyAdmin(Configurator, New CometProxyAdmin)` | Moves the Configurator to the new proxy admin |
| 5–8 | Old CometProxyAdmin `changeProxyAdmin(Comet, New CometProxyAdmin)` | Moves cUSDCv3, cUSDCev3, cUSDTv3, cWETHv3 to the new proxy admin |
| 9–12 | Configurator `setAssetListFactory(Comet, AssetListFactory)` | Sets the asset list factory of each market, same market order |
| 13–16 | Configurator `setConfiguration(Comet, configuration)` | Sets the configuration of each market, same market order: the current values, with `extensionDelegate` = its CometExt, `maxSupportedUtilization` = 2e18 (200%) and `assetList` = its AssetList proxy |
| 17 | Configurator `updateAssetBorrowCollateralFactor(cUSDCev3, ARB, 0.55e18)` | Sets the ARB borrow collateral factor on cUSDCev3 to exactly 0.55e18, in the Configurator and its asset list. The Configurator held 0.55e18 + 64 wei, which the old Comet read as 0.55 |
| 18–21 | Configurator `setFactory(Comet, CometFactory)` | Sets the Comet factory of each market, same market order |

Arbitrum proposals of tx 2 and tx 3: New CometProxyAdmin `deployAndUpgradeTo(Configurator, Comet)` for cUSDCv3 and cUSDCev3 (tx 2), then cUSDTv3 and cWETHv3 (tx 3). Each deploys a new Comet implementation from the market's configuration and upgrades the proxy to it.

## sp2_arbitrum_execution.json

Executes the 3 calls queued by `sp2_arbitrum_migration.json`.
Each tx is `execute(Compound Timelock, 0, executeTransaction(Inbox, value, createRetryableTicket, data, eta), 0, 0)` with the same arguments as its queued call, and sends one message to Arbitrum.
