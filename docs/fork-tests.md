# Upgrade Fork Tests

Every protocol upgrade gets a forge test that replays it on the live markets of every chain and checks that their state survived. These tests live in [`forge/test/upgrades/`](../forge/test/upgrades).

## Layout

```
forge/test/upgrades/
  ForkBase.sol                                # live Configurators and Comets per chain, shared fork helpers
  2026_12_CometWithPartialLiquidation.t.sol   # the active upgrade test
  archive/
    2026_12_ServicePatch2.t.sol               # upgrades already shipped
```

## Writing one

- **Fork the latest block.** Don't pin a block: the test should run against the markets as they are now, so anything that changed on a network shows up in the test.
- **Markets come from `ForkBase`.** It lists each chain's live Configurator proxies and their Comets, taken from `deployments/*/roots.json`. When a market is added on-chain, add it there. `createFork(rpc)` selects a fork and returns that chain's markets. `selectMarkets(markets)` points `proxy`, `configurator`, `cometList` and `governor` at one Configurator.
- **Replay the governance steps, not a shortcut.** Use the live proxy admin and governor (`adminOf(proxy)`, `vm.prank`), deploy the new implementations, and upgrade through `deployAndUpgradeTo`, the same way the proposal will.
- **Check what the upgrade touches.** Snapshot the values before the upgrade and expect the same values after it. Assert new fields equal what was set.
- **Depend on earlier upgrades that aren't live yet through the archive.** An upgrade can build on one that isn't enacted on every chain yet. The test then detects that on-chain (e.g. `isServicePatch2Live()`) and replays the earlier upgrade first, using the steps from its archived test (e.g. `ServicePatch2Upgrade`). Once that upgrade is live everywhere, drop the call and the import.

Run them with:

```sh
forge test --match-path "forge/test/upgrades/*"
```

They need the RPC env vars from [`foundry.toml`](../foundry.toml) `[rpc_endpoints]`.

## Archive

When an upgrade ships (or the next upgrade replaces its test), its test moves to `forge/test/upgrades/archive/`. It is kept as the record of how that upgrade was verified, not as a test.

[`foundry.toml`](../foundry.toml) leaves the archive out of both steps:

- `skip` keeps it out of the build;
- `no_match_path` keeps its tests from running.

**Archived tests are not supported.** They are frozen at the code they were written for, and nobody keeps them compiling as contracts change. The one exception is a file that an active test still imports for its replay steps. It is compiled again until that import is removed, but its own tests still never run.

## Naming

- File: `YYYY_MM_<UpgradeName>.t.sol`, the year and month the upgrade was written. No `Upgrade` or `Fork` in the name, since the folder already says it. E.g. `2026_12_ServicePatch2.t.sol`.
- Contract: `<UpgradeName>ForkTest`. Test function: `test_<upgradeName>`.
- Steps another test can reuse go in an `abstract contract <UpgradeName>Upgrade` in the same file, with no test functions. Forge also runs inherited `test_*` functions, so the test itself must stay in a separate contract.
