# Asset List

How `CometWithExtendedAssetList` keeps its collateral assets in a separate, upgradeable AssetList contract: what the list holds, who can change it, and which changes need a redeploy.

> Reference contracts: [`AssetList`](../contracts/AssetList.sol), [`Configurator`](../contracts/Configurator.sol), [`CometProxyAdmin`](../contracts/CometProxyAdmin.sol), [`CometWithExtendedAssetList`](../contracts/CometWithExtendedAssetList.sol), [`ConfigHash`](../contracts/libraries/ConfigHash.sol), [`AssetListFactory`](../contracts/test/assetList/AssetListFactory.sol).

---

## Table of Contents

1. [Purpose](#1-purpose)
2. [Structure](#2-structure)
3. [Roles](#3-roles)
4. [Changing a Live Asset](#4-changing-a-live-asset)
5. [Deployment Scenarios](#5-deployment-scenarios)
6. [When a Redeploy Is Needed](#6-when-a-redeploy-is-needed)
7. [Limits and Other Notes](#7-limits-and-other-notes)

---

## 1. Purpose

The AssetList holds a market's collateral assets outside Comet, so changing a factor or a supply cap no longer means a new Comet implementation.

In the old Comet every asset config is packed into Comet's own immutables. Any change, even one supply cap, needs a full Comet redeploy and proxy upgrade. The old packing also rounds factors to 4 decimals and supply caps to whole tokens.

`CometWithExtendedAssetList` keeps only the list's address, as an immutable `assetList`. Every asset read is forwarded to it:

| Comet call | Forwarded to | Returns |
|---|---|---|
| `numAssets()` | `assetList.numAssets()` | Count of listed assets |
| `getAssetInfo(i)` | `assetList.getAssetInfo(i)` | Asset, scale, price feed, factors and supply cap of the i-th asset |
| `getAssetInfoByAddress(asset)` | `assetList.getAssetInfoByAddress(asset)` | The same, found by address |

The list joins two halves in each answer: the asset, scale and price feed come from its immutables, the factors and supply cap from its storage. Factors are returned exactly as set, with no rounding.

---

## 2. Structure

Each market has one AssetList proxy (`TransparentUpgradeableProxy`). Its implementation holds the immutable half of the asset configs, and its storage holds the mutable half.

Each market must have its own asset list proxy.

```mermaid
flowchart LR
    C["Comet proxy<br/>(CometWithExtendedAssetList)<br/>immutable assetList"] -- "getAssetInfo(i)" --> P["AssetList proxy<br/>storage: factors,<br/>supply caps"]
    P -- delegatecall --> I["AssetList implementation<br/>immutables: asset, decimals,<br/>scale, price feed"]
    A["CometProxyAdmin"] -. "admin of" .-> P
    A -. "admin of" .-> C
    CF["Configurator"] -- "setters (onlyConfigurator)" --> P
```

### Why a proxy

Comet stores the list's address as an immutable. If that address were the implementation itself, every new asset or price feed would need a new list and therefore a new Comet.

With a proxy, the address Comet holds never changes. A new implementation is swapped in behind it, and Comet keeps working without a redeploy. The proxy's storage, which holds the factors and supply caps, also survives the swap.

### Immutable config

`ImmutableAssetConfig` = `asset`, `priceFeed`. The asset decimals are not part of the config: the constructor reads them from the token's own `decimals()`, so they can never disagree with it. These values are read on every account health check and rarely change. Keeping them in the implementation's bytecode means a read costs no storage access: an immutable is a `PUSH`, a cold storage read is 2,100 gas.

The constructor takes up to 24 configs (`MAX_ASSETS`) and checks each one:

- neither the asset nor its price feed is the zero address;
- the price feed has 8 decimals;
- the token's decimals are at most 19, so the scale fits in `uint64`.

It also stores `numAssets`, `configHash` and `configurator`, the only address allowed to call the setters. The factory sets `configurator` to the Configurator proxy it was deployed with, and `Configurator.deployAssetList` reverts with `AssetListConfiguratorMismatch` if a new implementation answers to any other address.

### Storage config

`StorageAssetConfig` = `borrowCollateralFactor`, `liquidateCollateralFactor`, `liquidationFactor`, `supplyCap`. These are the values risk managers change, so they live in the proxy's storage:

- `assetConfigs`: the config of each asset, keyed by asset address, so it stays with the right asset whatever its index in a new implementation.
- `assets`: an `EnumerableSet` of registered assets, so a setter rejects an unlisted asset with one lookup.

`initialize(storageConfigs)` fills storage once, in the same order as the constructor's assets, and rejects an asset listed twice.

Every write validates the factors:

- the borrow collateral factor is below the liquidate collateral factor;
- the liquidate collateral factor is below the liquidation factor;
- the liquidation factor is at most 1e18.

Zeros are allowed for de-listing (see [Limits and Other Notes](#7-limits-and-other-notes)).

### Word A and the price feed

Each asset takes two immutables: `assetNN_a` (a `uint256`) and `priceFeedAddressNN` (an `address`).

| Bits of word A | Field |
|---|---|
| 0–159 | Asset address |
| 160–167 | Decimals |
| 168–231 | Scale, 10 to the power of the decimals |
| 232–255 | Unused |

The asset, decimals and scale fit in one 256-bit word, so they are packed into it. The price feed is another 160-bit address and does not fit in the 24 bits left, so it gets its own immutable. Two immutables per asset is the fewest that hold all of it.

Unused slots past `numAssets` hold zero, which is why a zero asset address is rejected: it would look like an empty slot.

---

## 3. Roles

Only the Configurator can change a single asset's factors or supply cap, and only the proxy admin can swap the implementation, writing every asset's config as it does. Governance controls both.

| Role | Contract | What it does to the asset list |
|---|---|---|
| **Governor** (timelock) | Governor of the Configurator, owner of the proxy admin | Calls every Configurator setter, sets the factories, sets the list proxy once through `setConfiguration` |
| **Market admin** (L2s with market updates, e.g. Optimism) | `ConfiguratorOptimism` and `CometProxyAdminOptimism`, through `MarketAdminPermissionChecker` | Factor and supply cap setters, `deployAndUpgradeTo`, `deployUpgradeToAndCall`, `deployAndUpgradeAssetListTo`. Not `addAsset` or `updateAssetPriceFeed`. Trusted: the deploy functions take any `configuratorProxy`, so it can install any implementation on any proxy this admin owns |
| **Configurator** | `Configurator` / `ConfiguratorOptimism` | The only caller the list's `onlyConfigurator` allows. Keeps the full `AssetConfig[]` of each market as the source of truth |
| **Proxy admin** | `CometProxyAdmin` | Admin of both the Comet proxy and the AssetList proxy. Upgrades the list when `deployAssetList` returns a new implementation, calling the list's `setAssetConfigs` (`onlyProxyAdmin`) in the same `upgradeAndCall` |
| **Asset list factory** | `AssetListFactory` | Deploys a new implementation from the immutable configs. No access control |
| **Anyone** | — | `Configurator.deployAssetList` and `Configurator.deploy` are open: they only create contracts, which do nothing until the admin upgrades to them |

The proxy admin must be the admin of the AssetList proxy. If the list was deployed with a different admin, `deployAndUpgradeTo` fails when it tries to upgrade the list.

---

## 4. Changing a Live Asset

A factor or supply cap change is one Configurator call that takes effect at once: no new AssetList, no new Comet, no upgrade.

Each setter writes the value twice: into the Configurator's `assetConfigs`, so a later list upgrade uses it, and straight into the list's storage. The second write happens only when the list already holds the asset (its index is below `assetList.numAssets()`). An asset added with `addAsset` but not yet in the list has its value stored in the Configurator only, and it reaches the list with the next list upgrade.

| Configurator setter | Calls on the AssetList | Takes effect |
|---|---|---|
| `updateAssetBorrowCollateralFactor` | `setBorrowCollateralFactor` | Immediately |
| `updateAssetLiquidateCollateralFactor` | `setLiquidateCollateralFactor` | Immediately |
| `updateAssetLiquidationFactor` | `setLiquidationFactor` | Immediately |
| `updateAssetSupplyCap` | `setSupplyCap` | Immediately |
| `updateAssetPriceFeed`, `addAsset` | Nothing | Only after a new list implementation (see [Deployment Scenarios](#5-deployment-scenarios)) |

Each single-factor setter checks the new value against the other two current factors, so the order of changes matters:

- to raise the borrow collateral factor above the current liquidate collateral factor, raise the liquidate collateral factor first;
- to lower the liquidate collateral factor to or below the borrow collateral factor, lower the borrow collateral factor first.

What this saves, compared with the old Comet:

- A supply cap change on one asset is one governance action, instead of a Configurator update plus `deployAndUpgradeTo`.
- No new Comet implementation is deployed, so there is no bytecode deploy cost and no new contract to verify.
- The proposal is smaller and easier to review: it shows the one value that changes.
- Values are stored exactly, with no 4-decimal rounding of factors and no whole-token rounding of caps.
- On L2s with market updates, the market admin can make these changes without a full governance proposal.

---

## 5. Deployment Scenarios

The proxy admin redeploys the AssetList only when its immutable half changed. The config hash is how it knows.

### The config hash

The constructor stores `configHash` = keccak256 of `TYPEHASH` joined with `abi.encode(immutableConfigs)`. `Configurator.deployAssetList` builds the same hash from its current `assetConfigs` and compares:

1. **Hash matches:** returns the zero address. Nothing is deployed or upgraded.
2. **Hash differs:** the factory deploys a new implementation, and the proxy admin upgrades the proxy to it with `upgradeAndCall`, calling `setAssetConfigs(getStorageAssetConfig(comet))`. Every asset's factors and supply cap are written from the Configurator in the same transaction, and a new asset is registered.

`deployAssetList` only redeploys an existing list: it reverts with `AssetListNotSet` if the market has no list proxy. A market's first list is deployed outside the Configurator (its implementation straight from the factory, its proxy initialized with `getStorageAssetConfig`) and set with `setConfiguration`.

Without the hash, every Comet redeploy would have to deploy an identical list, or rely on a person deciding whether it changed. With it, `deployAndUpgradeTo` and `deployUpgradeToAndCall` always call `deployAssetList` and pays only for a hash and a compare when nothing changed. `TYPEHASH` names the config's shape, so a future change to the immutable fields gives a different hash even for the same bytes.

The hash covers the configs, not the code. A change to the AssetList logic alone keeps the same hash, so `deployAssetList` will not deploy it.

### Change paths

```mermaid
flowchart TB
    subgraph S["Storage path"]
        direction TB
        S1["Factor or supply cap"] --> S2["Configurator setter<br/>updateAsset…Factor, updateAssetSupplyCap"]
        S2 --> S3["AssetList storage write<br/>checked against the other factors"]
        S3 --> S4(["Live at once:<br/>no list deploy, no Comet deploy"])
    end
    subgraph L["List upgrade"]
        direction TB
        L1["Immutable change<br/>new asset, price feed"] --> L2["Configurator setter<br/>addAsset, updateAssetPriceFeed"]
        L2 --> L3{"deployAssetList<br/>hash differs?"}
        L3 -- yes --> L4["Factory deploys a new implementation,<br/>proxy admin upgrades the list proxy"]
        L4 --> L5["Same call: setAssetConfigs writes<br/>every asset's factors and cap<br/>from the Configurator, registers a new asset"]
    end
    subgraph CU["Comet upgrade"]
        direction TB
        C1["Comet change<br/>code or config: rates, governor, delegate"] --> C2["Configurator setter<br/>setBorrowKink, setGovernor, …"]
        C2 --> C3{"deployAndUpgradeTo:<br/>deployAssetList runs first,<br/>hash differs?"}
        C3 -- no --> C4["Factory clones a new Comet,<br/>proxy admin upgrades the Comet proxy"]
    end
```

A factor change stops at storage. An immutable change upgrades the list behind the same proxy. A Comet change redeploys Comet while the hash check skips the list.

### Scenarios

| Change | Governance actions | AssetList | Comet |
|---|---|---|---|
| Factor or supply cap | `updateAsset…Factor` / `updateAssetSupplyCap` | Storage write | Untouched |
| New asset | `addAsset`, `deployAndUpgradeAssetListTo` | New implementation; the asset is registered and every storage config rewritten from the Configurator, in the same call | Untouched: `numAssets` is read from the list |
| Price feed | `updateAssetPriceFeed`, `deployAndUpgradeAssetListTo` | New implementation; every storage config rewritten from the Configurator | Untouched |
| AssetList code only | Deploy the implementation outside the Configurator, then `proxyAdmin.upgrade(listProxy, impl)` | New implementation, storage kept | Untouched |
| Comet code or Comet config | Setter, `deployAndUpgradeTo` | Hash matches, nothing happens | New implementation |
| New list proxy (first migration) | Deploy and `initialize` the proxy, `setConfiguration`, `setAssetListFactory`, `setFactory`, `deployAndUpgradeTo` | New proxy | New implementation: its immutable `assetList` address changes |

A new asset needs no call after the upgrade. `initialize` runs only once, so the upgrade itself writes the storage configs through `setAssetConfigs`, which registers the new asset with the factors and supply cap the Configurator holds for it. The implementation and the configs change in one transaction, so there is no moment where the asset is listed without its config. If any config breaks the factor rules, the whole upgrade reverts.

A new implementation's storage stays attached by asset address. `getAssetInfoByAddress` finds an asset without scanning: its position in the registered assets is its index in the immutables. To keep that true, `setAssetConfigs` reverts with `AssetIndexMismatch(i)` if any asset's position does not match its index, and with `StorageConfigsLengthMismatch` if there is not exactly one config per asset. New assets are appended, so they are registered in the order they were added.

---

## 6. When a Redeploy Is Needed

Storage values never need a redeploy. Immutable values need a new AssetList implementation. Only a change to the list's address, or to Comet's own code or config, needs a new Comet.

| What is redeployed | When |
|---|---|
| Nothing | Borrow collateral factor, liquidate collateral factor, liquidation factor, supply cap |
| AssetList implementation (proxy upgrade) | Asset added, price feed changed, AssetList code changed |
| Comet implementation | Comet code changed, or any Comet-level config: rates, kinks, governor, pause guardian, base price feed, extension delegate, tracking speeds, reserves, store front price factor |
| AssetList proxy and Comet implementation | Moving a market to the asset list for the first time, or replacing the list proxy (new `assetList` address) |

`deployAndUpgradeTo` and `deployUpgradeToAndCall` always check the list first, so one call covers a Comet redeploy that also carries an asset change. `deployAndUpgradeAssetListTo` upgrades the list alone when Comet does not need to change.

---

## 7. Limits and Other Notes

- **At most 24 assets per list,** the same as Comet's `assetsIn` bits allow.
- **No `removeAsset`.** An asset is retired by setting both collateral factors to 0 (fully de-listed), or only the borrow collateral factor to 0 (soft de-list: no new borrows, liquidations continue). See [Collateral Delisting](collateral-delisting.md).
- **Asset order is fixed** by the Configurator's `assetConfigs`. A new asset is always appended, so existing indexes and users' `assetsIn` bits stay valid.
- **A liquidation factor of 0** is allowed only when both collateral factors are 0, which makes the asset non-liquidatable.
