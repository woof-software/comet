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

**Only one upgrade test file is active at a time.** When a new upgrade gets its test, the previous one moves to `archive/`.

## Writing one

- **Fork the latest block.** Don't pin a block: the test should run against the markets as they are now, so anything that changed on a network shows up in the test.
- **Markets come from `ForkBase`.** It lists each chain's live Configurator proxies and their Comets, taken from `deployments/*/roots.json`. When a market is added on-chain, add it there. `createFork(rpc)` selects a fork and returns that chain's markets.
- **Replay the governance steps, not a shortcut.** Use the live proxy admin and governor (`adminOf(proxy)`, `vm.prank`), deploy the new implementations, and upgrade through `deployAndUpgradeTo`, the same way the proposal will.
- **Check what the upgrade touches.** Snapshot the values before the upgrade and expect the same values after it. Assert new fields equal what was set.
- **Keep the test self-contained.** It inherits only `ForkBase` and never imports from the archive.
- **Put an earlier upgrade that isn't live yet into a separate preparation contract.** `<UpgradeName>ForkTestPreparation`, in the same file as the test, has one function, `prepare(markets)`, which checks on-chain whether that upgrade is live and performs its steps if not. The test calls it before its own upgrade. Once the earlier upgrade is live everywhere, delete the contract, its imports and the call.

## Run command

```sh
forge test --match-test test_protocolUpgrade
```

The tests run only on mainnet, Base, Arbitrum and Optimism, so only these RPC env vars are required:

- `MAINNET_QUICKNODE_LINK`
- `BASE_QUICKNODE_LINK`
- `ARBITRUM_QUICKNODE_LINK`
- `OPTIMISM_QUICKNODE_LINK`

## Archive

When an upgrade ships (or the next upgrade replaces its test), its test moves to `forge/test/upgrades/archive/`. It is kept as the record of how that upgrade was verified, not as a test.

[`foundry.toml`](../foundry.toml) leaves the archive out of both steps:

- `skip` keeps it out of the build;
- `no_match_path` keeps its tests from running.

**Archived tests are not supported.** They are frozen at the code they were written for, and nobody keeps them compiling as contracts change.

## Naming

- File: `YYYY_MM_<UpgradeName>.t.sol`, the year and month the upgrade was written. No `Upgrade` or `Fork` in the name, since the folder already says it. E.g. `2026_12_ServicePatch2.t.sol`.
- Contract: `<UpgradeName>ForkTest`. Test function: always `test_protocolUpgrade`, so the run command is the same for every upgrade.
- An archived test keeps the contract and function names it was written with.
