# Mainnet: SP2 migration batches

Call path: TMC Safe `0x8BacCcA3e83843555867b3865d7689D099406567` → Treasury Timelock `0xefeD08b791423C7D7937507Cf840E86a7ddC11c1` (OpenZeppelin TimelockController, operations scheduled with a 1-day delay) → Compound Timelock `0x6d903f6003cca6255D85CcA4D3B5E5146dC33925` (2-day delay) → targets. The Treasury Timelock is the admin of the Compound Timelock.
Every Safe tx is a Treasury Timelock `scheduleBatch` or `executeBatch`, with predecessor 0 and salt 0. Each call in it has target = Compound Timelock, value 0, and a Compound Timelock call with eta `1798390800` (Sun 2026-12-27 17:00 UTC, 12:00 ET) as payload. A `scheduleBatch` creates one Treasury operation, and the `executeBatch` with the same calls runs it in one transaction.

| Step | Batch | When |
|---|---|---|
| 1 | `sp2_mainnet_configurator_schedule.json` | Thu 2026-12-24, at the latest 17:00 UTC (12:00 ET) |
| 2 | `sp2_mainnet_configurator_migration.json` | 1 day after the schedule batch, at the latest Fri 2026-12-25 17:00 UTC (12:00 ET) |
| 3 | `sp2_mainnet_execution_configurator.json` | From Sun 2026-12-27 17:00 UTC (12:00 ET) until Sun 2027-01-10 17:00 UTC |

| Contract | Address |
|---|---|
| Configurator (proxy) | `0x316f9708bB98af7dA9c68C1C3b5e79039cD336E3` |
| Old CometProxyAdmin | `0x1EC63B5883C3481134FD50D5DAebc83Ecd2E8779` |
| New CometProxyAdmin | `0x6eAB7C2e26333037754C5EB53230CC15F2Fa6ff0` |
| ConfiguratorIntermediate | `0x6fb4D4872aF841eE9e220cB616E4e59951546C49` |
| Configurator implementation | `0x342C72E043aFB92E2425b6FDdB847eC1F4087097` |
| AssetListFactory 2.0.0 | `0x854155AdF086D49Bc3ED5cdd3845E08BC48d3ebd` |
| CometFactory 1.2.2 | `0x53f65B6F9c02beE75d674A007ED51Ea6230a59E1` |

| Market | Comet | AssetList (proxy) | CometExt |
|---|---|---|---|
| cUSDCv3 | `0xc3d688B66703497DAA19211EEdff47f25384cdc3` | `0xB30Fe8b38ffF9576Bd4a2d6dc790F71158f598C7` | `0x7B70C0E9d2A06Df7fa79B4FF6650349b8add6013` |
| cUSDSv3 | `0x5D409e56D886231aDAf00c8775665AD0f9897b56` | `0xF6Be9b283aa5fc00dbC6beF56842C7e7AE0C761d` | `0x218C02cDBcb1F5dcF3945D58Ffc4565190fa5274` |
| cUSDTv3 | `0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840` | `0xE2A14EDdeA86A3763a8B6e503C511f521A82a5Db` | `0x45d297b74B78d5Ea4951824F3C536256A827D3CD` |
| cWBTCv3 | `0xe85Dc543813B8c2CFEaAc371517b925a166a9293` | `0xD1BAb300A0ee5Df7f3eDd274955fCC461Cb0d8A3` | `0x7903344fB8fe6dAdeE36bdb8d3A2bBa6cfb342f6` |
| cWETHv3 | `0xA17581A9E3356d9A858b789D68B4d866e593aE94` | `0x07C1810921cB823aB4bd2835E7Ab98eeef64adc6` | `0xD2dF6CeC6E010ADA7a3CAd88aeb70627A092be9c` |
| cWstETHv3 | `0x3D0bb1ccaB520A66e607822fC55BC921738fAFE3` | `0xeDf40d91fEDF221bCC812E520c2695bc0764569b` | `0x594e15283111708bC367778e14831b7Ae42B9911` |

## sp2_mainnet_configurator_schedule.json

2 txs `scheduleBatch(…, 0, 0, 86400)`, each scheduling one Treasury operation:

| Tx | Calls | Executed by |
|---|---|---|
| 1 | 28 `queueTransaction` | `sp2_mainnet_configurator_migration.json` |
| 2 | 28 `executeTransaction` | `sp2_mainnet_execution_configurator.json` |

## sp2_mainnet_configurator_migration.json

Contains transactions necessary to migrate Configurator on Mainnet and prepare Mainnet markets for Service Patch 2.
1 tx `executeBatch(…, 0, 0)` of 28 calls `queueTransaction(target, 0, signature, data, eta)`. Each queues one of the calls below in the Compound Timelock.

| Call | Queued call | Effect |
|---|---|---|
| 1 | Old CometProxyAdmin `upgrade(Configurator, ConfiguratorIntermediate)` | Switches the Configurator to the intermediate implementation |
| 2 | Configurator `migrateAssetConfig([all 6 Comets])` | Moves the asset configs of each market out of its V1 Configuration into the new asset config storage |
| 3 | Old CometProxyAdmin `upgrade(Configurator, Configurator implementation)` | Switches the Configurator to the final implementation |
| 4 | Old CometProxyAdmin `changeProxyAdmin(Configurator, New CometProxyAdmin)` | Moves the Configurator to the new proxy admin |
| 5–10 | Old CometProxyAdmin `changeProxyAdmin(Comet, New CometProxyAdmin)` | Moves cUSDCv3, cUSDSv3, cUSDTv3, cWBTCv3, cWETHv3, cWstETHv3 to the new proxy admin |
| 11–16 | Configurator `setAssetListFactory(Comet, AssetListFactory)` | Sets the asset list factory of each market, same market order |
| 17–22 | Configurator `setConfiguration(Comet, configuration)` | Sets the configuration of each market, same market order: the current values, with `extensionDelegate` = its CometExt, `maxSupportedUtilization` = 2e18 (200%) and `assetList` = its AssetList proxy |
| 23–28 | Configurator `setFactory(Comet, CometFactory)` | Sets the Comet factory of each market, same market order |

## sp2_mainnet_execution_configurator.json

Executes the calls queued by `sp2_mainnet_configurator_migration.json`.
1 tx `executeBatch(…, 0, 0)` of 28 calls `executeTransaction(target, 0, signature, data, eta)`, with the same arguments as their queued calls.
