# Mainnet: SP2 migration batches

Call path: TMC Safe `0x8BacCcA3e83843555867b3865d7689D099406567` → Treasury Timelock `0xefeD08b791423C7D7937507Cf840E86a7ddC11c1` (OpenZeppelin TimelockController, operations scheduled with a 1-day delay) → Compound Timelock `0x6d903f6003cca6255D85CcA4D3B5E5146dC33925` (2-day delay) → targets. The Treasury Timelock is the admin of the Compound Timelock.
Every Safe tx is a Treasury Timelock `scheduleBatch` or `executeBatch`, with predecessor 0 and salt 0. Each call in it has target = Compound Timelock, value 0, and a Compound Timelock call with eta `1798390800` (Sun 2026-12-27 17:00 UTC, 12:00 ET) as payload. A `scheduleBatch` creates one Treasury operation, and the `executeBatch` with the same calls runs it in one transaction.
The Configurator migration and the Comet deployments are processed in separate batches. Both use the same eta, so they share the deadlines below.

| Step | Batch | When |
|---|---|---|
| 1 | `sp2_mainnet_configurator_schedule.json`, `sp2_mainnet_comets_schedule.json` | Thu 2026-12-24, at the latest 17:00 UTC (12:00 ET) |
| 2 | `sp2_mainnet_configurator_migration.json`, `sp2_mainnet_comets_migration.json` | 1 day after the matching schedule batch, at the latest Fri 2026-12-25 17:00 UTC (12:00 ET) |
| 3 | `sp2_mainnet_execution_configurator.json`, then the 3 market batches | From Sun 2026-12-27 17:00 UTC (12:00 ET) until Sun 2027-01-10 17:00 UTC |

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

## sp2_mainnet_comets_schedule.json

4 txs `scheduleBatch(…, 0, 0, 86400)`, each scheduling one Treasury operation:

| Tx | Calls | Executed by |
|---|---|---|
| 1 | 6 `queueTransaction` | `sp2_mainnet_comets_migration.json` |
| 2 | 2 `executeTransaction` (cUSDCv3, cUSDTv3) | `sp2_mainnet_execution_usdc_usdt.json` |
| 3 | 2 `executeTransaction` (cUSDSv3, cWBTCv3) | `sp2_mainnet_execution_usds_wbtc.json` |
| 4 | 2 `executeTransaction` (cWETHv3, cWstETHv3) | `sp2_mainnet_execution_weth_wsteth.json` |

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

## sp2_mainnet_comets_migration.json

Contains transactions necessary to deploy the Service Patch 2 Comets on Mainnet.
1 tx `executeBatch(…, 0, 0)` of 6 calls `queueTransaction(target, 0, signature, data, eta)`. Each queues New CometProxyAdmin `deployAndUpgradeTo(Configurator, Comet)` in the Compound Timelock, for cUSDCv3, cUSDTv3, cUSDSv3, cWBTCv3, cWETHv3, cWstETHv3. Each call deploys a new Comet implementation from the market's configuration and upgrades the proxy to it. The asset list is kept, its config hash already matches.

## sp2_mainnet_execution_*.json

Execute the calls queued by the two migration batches.
Each batch is 1 tx `executeBatch(…, 0, 0)` of `executeTransaction(target, 0, signature, data, eta)` calls, with the same arguments as their queued calls. `sp2_mainnet_execution_configurator.json` runs first; the Comet deployments revert before it.

| Batch | Executes queued calls | Effect |
|---|---|---|
| `sp2_mainnet_execution_configurator.json` | `sp2_mainnet_configurator_migration.json` calls 1–28 | Configurator migration and setup of all 6 markets |
| `sp2_mainnet_execution_usdc_usdt.json` | `sp2_mainnet_comets_migration.json` calls 1–2 | Deploys and upgrades cUSDCv3 and cUSDTv3 |
| `sp2_mainnet_execution_usds_wbtc.json` | `sp2_mainnet_comets_migration.json` calls 3–4 | Deploys and upgrades cUSDSv3 and cWBTCv3 |
| `sp2_mainnet_execution_weth_wsteth.json` | `sp2_mainnet_comets_migration.json` calls 5–6 | Deploys and upgrades cWETHv3 and cWstETHv3 |

## sp2_inst_migration_batch_1.json – sp2_inst_migration_batch_5.json

Contains transactions necessary to migrate Institutional markets to Service Patch 2. Split into 5 batches, since two Safes signes them:
- `0x76A07f14B53a205000d010aF6cf96d4a41638629`, owner of the old and new CometProxyAdmin (batches 1, 3, 5);
- `0x4f05f11CA5dE8946958d58AD765f16755f23b113`, governor of the Configurator (batches 2, 4).

| Contract | Address |
|---|---|
| Configurator (proxy) | `0xd61c0169e931381fb3cC4B40316805333808c1Fa` |
| Old CometProxyAdmin | `0x362739F84fFe4E5f06395301617A90F62eE1f4CF` |
| New CometProxyAdmin | `0xf538926BCe496AdA4cDf62D7f4268d9BDE09caB7` |
| ConfiguratorIntermediate | `0x8cb3124A75378287feA26F3b029F5d5E1ef36F25` |
| Configurator implementation | `0x999816C51FEDcEde01aF85aa10d305Cb550D1A2B` |
| AssetListFactory 2.0.0 | `0xe161858ac3B2537d16080EFaee32F58faFE20Cf3` |
| CometFactory 1.2.2 | `0xd0073617a0067d6B3a4a77e8639d0db229A27139` |

| Market | Comet | AssetList (proxy) | CometExt |
|---|---|---|---|
| ciUSDCv3 | `0x207158a267CBD2598BB3d611D8CBdEE2709F2F8C` | `0xf1f8654E6C5094F3017C43Cf95FC6e4018eC997F` | `0x0F7F7E9a623740d13a9347A7312Dcd338c9c63e0` |
| ciUSDGv3 | `0xe58fC3D0ECcB7dE485CD1F477427b680c96436d0` | `0x44b3a5bEA6686ef29cC9C5cE3ad1A053E1a01832` | `0xf64Ac14b232257509E85E0d780aC7D39680567f6` |

| Batch | Tx | Call | Effect |
|---|---|---|---|
| 1 | 1 | Old CometProxyAdmin `upgrade(Configurator, ConfiguratorIntermediate)` | Switches the Configurator to the intermediate implementation |
| 2 | 1 | Configurator `migrateAssetConfig([ciUSDCv3, ciUSDGv3])` | Moves the asset configs of both markets into the new asset config storage |
| 3 | 1 | Old CometProxyAdmin `upgrade(Configurator, Configurator implementation)` | Switches the Configurator to the final implementation |
| 3 | 2 | Old CometProxyAdmin `changeProxyAdmin(Configurator, New CometProxyAdmin)` | Moves the Configurator to the new proxy admin |
| 3 | 3–4 | Old CometProxyAdmin `changeProxyAdmin(Comet, New CometProxyAdmin)` | Moves ciUSDCv3 and ciUSDGv3 to the new proxy admin |
| 4 | 1–2 | Configurator `setAssetListFactory(Comet, AssetListFactory)` | Sets the asset list factory of ciUSDCv3 and ciUSDGv3 |
| 4 | 3–4 | Configurator `setConfiguration(Comet, configuration)` | Sets the configuration of ciUSDCv3 and ciUSDGv3: the current values, with `extensionDelegate` = its CometExt, `maxSupportedUtilization` = 2e18 (200%) and `assetList` = its AssetList proxy |
| 4 | 5–6 | Configurator `setFactory(Comet, CometFactory)` | Sets the Comet factory of ciUSDCv3 and ciUSDGv3 |
| 5 | 1–2 | New CometProxyAdmin `deployAndUpgradeTo(Configurator, Comet)` | Deploys a new Comet implementation for ciUSDCv3 and ciUSDGv3 and upgrades each proxy to it |
