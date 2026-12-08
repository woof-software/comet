// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.15;

import { ConfiguratorProxy } from "contracts/ConfiguratorProxy.sol";
import { CometProxyAdmin } from "contracts/CometProxyAdmin.sol";
import { TransparentUpgradeableProxy } from "contracts/vendor/proxy/transparent/TransparentUpgradeableProxy.sol";
import { ConfiguratorV1 } from "contracts/test/configurator/ConfiguratorV1.sol";
import { ConfiguratorIntermediate } from "contracts/migration/ConfiguratorIntermediate.sol";
import { CometConfigurationIntermediate } from "contracts/migration/CometConfigurationIntermediate.sol";
import { Configurator } from "contracts/Configurator.sol";
import { FaucetToken } from "contracts/test/FaucetToken.sol";
import { IERC20NonStandard } from "contracts/interfaces/IERC20NonStandard.sol";
import { Test } from "forge-std/Test.sol";

contract ConfiguratorMigrationTest is Test {
    address internal governor = makeAddr("governor");

    /// @dev Only the Comet addresses matter: they are the keys of the Configurator storage
    address internal cometA = makeAddr("cometA");
    address internal cometB = makeAddr("cometB");
    address internal cometC = makeAddr("cometC");

    CometProxyAdmin internal proxyAdmin;
    ConfiguratorProxy internal proxy;

    /// @dev The full V1 Configuration of each market, ABI-encoded because a struct holding a struct array
    ///      can't be copied from memory to storage
    mapping(address => bytes) internal v1Configurations;
    /// @dev The asset configs each market had in V1, read from the V1 Configurator before the migration
    mapping(address => CometConfigurationIntermediate.AssetConfig[]) internal expectedAssetConfigs;

    /// @dev Storage slot of the configuratorParams mapping, the same in all three versions
    uint256 internal constant CONFIGURATOR_PARAMS_SLOT = 1;
    /// @dev Offset of assetConfigs inside the V1 Configuration
    uint256 internal constant ASSET_CONFIGS_OFFSET = 10;
    /// @dev Slots 0-6 of the Configuration hold the same fields in V1 and the final layout, from governor to storeFrontPriceFactor
    uint256 internal constant UNCHANGED_SLOTS = 7;
    /// @dev Offset of the slot V1 used for the three tracking fields, which holds baseBorrowMin and targetReserves in the final layout
    uint256 internal constant BORROW_MIN_OFFSET = 7;
    /// @dev Storage slots taken by one V1 AssetConfig
    uint256 internal constant V1_ASSET_CONFIG_SLOTS = 3;
    /// @dev Assets per market: a small one, a mid-size one, and a full one with the most an asset list can hold
    uint256 internal constant NUM_ASSETS_A = 4;
    uint256 internal constant NUM_ASSETS_B = 16;
    uint256 internal constant NUM_ASSETS_C = 24;

    /// @dev The raw V1 storage slots of each market's Configuration that hold the same fields in the final layout
    mapping(address => bytes32[UNCHANGED_SLOTS]) internal v1Slots;

    function test_configuratorMigration() public {
        // The proxy admin owns the upgrades; the governor is set once at initialization and must survive both upgrades
        proxyAdmin = new CometProxyAdmin(address(this));
        proxy = new ConfiguratorProxy(
            address(new ConfiguratorV1()),
            address(proxyAdmin),
            abi.encodeCall(ConfiguratorV1.initialize, (governor))
        );

        // Three markets configured the V1 way, each with its asset configs inside the Configuration
        configureV1Market(cometA, NUM_ASSETS_A);
        configureV1Market(cometB, NUM_ASSETS_B);
        configureV1Market(cometC, NUM_ASSETS_C);

        // Snapshot the V1 Configurations, the reference for every check after the migration
        snapshotV1Configuration(cometA);
        snapshotV1Configuration(cometB);
        snapshotV1Configuration(cometC);

        // Move the asset configs out of the Configuration into their own mapping, then switch to the final Configurator
        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(address(proxy))), address(new ConfiguratorIntermediate()));
        vm.prank(governor);
        address[] memory cometList = new address[](3);
        cometList[0] = cometA;
        cometList[1] = cometB;
        cometList[2] = cometC;
        ConfiguratorIntermediate(address(proxy)).migrateAssetConfig(cometList);
        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(address(proxy))), address(new Configurator()));

        // Every field of the Configuration survives the migration, and the asset configs are gone from it
        validateConfiguration(cometA);
        validateConfiguration(cometB);
        validateConfiguration(cometC);

        // The asset configs now live in their own mapping, in their original order with every field unchanged
        validateAssetConfigs(cometA);
        validateAssetConfigs(cometB);
        validateAssetConfigs(cometC);
    }

    function test_configuratorMigration_revertsForMigratedMarket() public {
        proxyAdmin = new CometProxyAdmin(address(this));
        proxy = new ConfiguratorProxy(
            address(new ConfiguratorV1()),
            address(proxyAdmin),
            abi.encodeCall(ConfiguratorV1.initialize, (governor))
        );

        // A market with assets and one without: the second has no asset configs to show that it was migrated
        configureV1Market(cometA, NUM_ASSETS_A);
        configureV1Market(cometB, 0);

        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(address(proxy))), address(new ConfiguratorIntermediate()));
        ConfiguratorIntermediate intermediate = ConfiguratorIntermediate(address(proxy));

        // The same market twice in one call
        address[] memory duplicated = new address[](2);
        duplicated[0] = cometB;
        duplicated[1] = cometB;
        vm.prank(governor);
        vm.expectRevert(ConfiguratorIntermediate.AlreadyMigrated.selector);
        intermediate.migrateAssetConfig(duplicated);

        address[] memory cometList = new address[](2);
        cometList[0] = cometA;
        cometList[1] = cometB;
        vm.prank(governor);
        intermediate.migrateAssetConfig(cometList);

        // A second run would read baseBorrowMin and targetReserves from their old places, which are zero by then
        address[] memory single = new address[](1);
        for (uint256 i; i < cometList.length; ++i) {
            single[0] = cometList[i];
            vm.prank(governor);
            vm.expectRevert(ConfiguratorIntermediate.AlreadyMigrated.selector);
            intermediate.migrateAssetConfig(single);
        }
    }

    /*//////////////////////////////////////////////////////////////
                                HELPERS
    //////////////////////////////////////////////////////////////*/

    /// @dev Sets a market's V1 Configuration
    function configureV1Market(address comet, uint256 numAssets) internal {
        CometConfigurationIntermediate.Configuration memory configuration = createV1ConfigurationForMarket(numAssets);
        vm.prank(governor);
        ConfiguratorV1(address(proxy)).setConfiguration(comet, configuration);
    }

    /// @dev A V1 Configuration with a real token for every asset, so the migrated config can be checked against the
    ///      token's decimals. Everything except the assets is the same for all markets.
    ///      V1 and the intermediate version share these structs, so it is built from CometConfigurationIntermediate
    function createV1ConfigurationForMarket(uint256 numAssets) internal returns (CometConfigurationIntermediate.Configuration memory configuration) {
        uint8[3] memory decimalsList = [6, 8, 18];

        // Every field is nonzero and differs from the others, so a field read from the wrong place or a value left behind
        // shows up. baseBorrowMin and targetReserves also differ per market
        configuration.governor = governor;
        configuration.pauseGuardian = makeAddr("pauseGuardian");
        configuration.baseToken = makeAddr("baseToken");
        configuration.baseTokenPriceFeed = makeAddr("baseTokenPriceFeed");
        configuration.extensionDelegate = makeAddr("extensionDelegate");
        configuration.supplyKink = 0.8e18;
        configuration.supplyPerYearInterestRateSlopeLow = 0.0325e18;
        configuration.supplyPerYearInterestRateSlopeHigh = 0.4e18;
        configuration.supplyPerYearInterestRateBase = 0.001e18;
        configuration.borrowKink = 0.85e18;
        configuration.borrowPerYearInterestRateSlopeLow = 0.035e18;
        configuration.borrowPerYearInterestRateSlopeHigh = 0.25e18;
        configuration.borrowPerYearInterestRateBase = 0.015e18;
        configuration.storeFrontPriceFactor = 0.5e18;
        // The reward fields hold the values of a live market that tracked rewards
        configuration.trackingIndexScale = 1e15;
        configuration.baseTrackingSupplySpeed = 11574074074;
        configuration.baseTrackingBorrowSpeed = 1145833333333;
        configuration.baseMinForRewards = 1_000_000e6;
        configuration.baseBorrowMin = uint104(100e6 + numAssets);
        configuration.targetReserves = uint104(5_000_000e6 + numAssets);
        configuration.assetConfigs = new CometConfigurationIntermediate.AssetConfig[](numAssets);
        for (uint256 i; i < numAssets; ++i) {
            // Each asset gets one of the decimals from the list, picked pseudo-randomly from its index
            uint8 decimals = decimalsList[uint256(keccak256(abi.encode(i))) % decimalsList.length];
            FaucetToken token = new FaucetToken(0, "Token", decimals, "TKN");

            configuration.assetConfigs[i] = CometConfigurationIntermediate.AssetConfig({
                asset: address(token),
                priceFeed: makeAddr(string(abi.encodePacked("priceFeed", vm.toString(i)))),
                decimals: decimals,
                borrowCollateralFactor: 0.7e18,
                liquidateCollateralFactor: 0.8e18,
                liquidationFactor: 0.9e18,
                supplyCap: uint128(1_000_000 * 10 ** decimals)
            });
        }
    }

    /// @dev Records the Configuration the V1 Configurator holds for a market, its asset configs separately, and the raw
    ///      slots that keep their fields
    function snapshotV1Configuration(address comet) internal {
        CometConfigurationIntermediate.Configuration memory configuration = ConfiguratorV1(address(proxy)).getConfiguration(comet);
        v1Configurations[comet] = abi.encode(configuration);
        for (uint256 i; i < configuration.assetConfigs.length; ++i) {
            expectedAssetConfigs[comet].push(configuration.assetConfigs[i]);
        }

        uint256 configurationSlot = configurationSlotOf(comet);
        for (uint256 i; i < UNCHANGED_SLOTS; ++i) {
            v1Slots[comet][i] = vm.load(address(proxy), bytes32(configurationSlot + i));
        }
        // The V1 slot that the final layout gives to baseBorrowMin and targetReserves holds the tracking fields
        assertNotEq(vm.load(address(proxy), bytes32(configurationSlot + BORROW_MIN_OFFSET)), bytes32(0));
    }

    function validateConfiguration(address comet) internal {
        CometConfigurationIntermediate.Configuration memory expected = abi.decode(v1Configurations[comet], (CometConfigurationIntermediate.Configuration));
        Configurator.Configuration memory actual = Configurator(address(proxy)).getConfiguration(comet);

        assertEq(Configurator(address(proxy)).governor(), governor);
        assertEq(actual.governor, expected.governor);
        assertEq(actual.pauseGuardian, expected.pauseGuardian);
        assertEq(actual.baseToken, expected.baseToken);
        assertEq(actual.baseTokenPriceFeed, expected.baseTokenPriceFeed);
        assertEq(actual.extensionDelegate, expected.extensionDelegate);
        assertEq(actual.supplyKink, expected.supplyKink);
        assertEq(actual.supplyPerYearInterestRateSlopeLow, expected.supplyPerYearInterestRateSlopeLow);
        assertEq(actual.supplyPerYearInterestRateSlopeHigh, expected.supplyPerYearInterestRateSlopeHigh);
        assertEq(actual.supplyPerYearInterestRateBase, expected.supplyPerYearInterestRateBase);
        assertEq(actual.borrowKink, expected.borrowKink);
        assertEq(actual.borrowPerYearInterestRateSlopeLow, expected.borrowPerYearInterestRateSlopeLow);
        assertEq(actual.borrowPerYearInterestRateSlopeHigh, expected.borrowPerYearInterestRateSlopeHigh);
        assertEq(actual.borrowPerYearInterestRateBase, expected.borrowPerYearInterestRateBase);
        assertEq(actual.storeFrontPriceFactor, expected.storeFrontPriceFactor);
        assertEq(actual.baseBorrowMin, expected.baseBorrowMin);
        assertEq(actual.targetReserves, expected.targetReserves);
        // V1 has no maxSupportedUtilization. It shares the old baseMinForRewards and baseBorrowMin slot with assetList,
        // which the migration clears
        assertEq(actual.maxSupportedUtilization, 0);

        // assetList takes the old baseMinForRewards and baseBorrowMin slot, which the migration clears, so it must read as
        // no list yet. Every slot the old array's elements used is zeroed
        assertEq(actual.assetList, address(0));
        assertOldElementsZeroed(comet, expectedAssetConfigs[comet].length);

        assertConfigurationSlots(comet, expected.baseBorrowMin, expected.targetReserves);
    }

    function validateAssetConfigs(address comet) internal {
        CometConfigurationIntermediate.AssetConfig[] storage expected = expectedAssetConfigs[comet];
        Configurator.AssetConfig[] memory actual = Configurator(address(proxy)).getAssetConfigs(comet);

        assertEq(actual.length, expected.length);
        for (uint256 i; i < actual.length; ++i) {
            assertEq(actual[i].asset, expected[i].asset);
            assertEq(actual[i].priceFeed, expected[i].priceFeed);
            // Decimals are dropped by the migration, as the asset list reads them from the token, so the V1 value must be the token's
            assertEq(IERC20NonStandard(actual[i].asset).decimals(), expected[i].decimals);
            assertEq(actual[i].borrowCollateralFactor, expected[i].borrowCollateralFactor);
            assertEq(actual[i].liquidateCollateralFactor, expected[i].liquidateCollateralFactor);
            assertEq(actual[i].liquidationFactor, expected[i].liquidationFactor);
            assertEq(actual[i].supplyCap, expected[i].supplyCap);
        }
    }

    /// @dev First slot of a market's Configuration, the same in V1 and the final layout
    function configurationSlotOf(address comet) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(comet, CONFIGURATOR_PARAMS_SLOT)));
    }

    /// @dev Slot of the V1 Configuration.assetConfigs array of a market, which holds the array's length
    function oldArraySlot(address comet) internal pure returns (uint256) {
        return configurationSlotOf(comet) + ASSET_CONFIGS_OFFSET;
    }

    /// @dev Reads the market's Configuration straight from the proxy's storage. Slots 0-6 are untouched. Slot 7 holds
    ///      baseBorrowMin and targetReserves and nothing else, so no tracking field is left in it. Slot 8 (the old
    ///      baseMinForRewards and baseBorrowMin, now maxSupportedUtilization and assetList), slot 9 (the old
    ///      targetReserves) and slot 10 (the old array length) are all zero
    function assertConfigurationSlots(address comet, uint104 baseBorrowMin, uint104 targetReserves) internal {
        uint256 configurationSlot = configurationSlotOf(comet);
        for (uint256 i; i < UNCHANGED_SLOTS; ++i) {
            assertEq(vm.load(address(proxy), bytes32(configurationSlot + i)), v1Slots[comet][i]);
        }
        assertEq(
            uint256(vm.load(address(proxy), bytes32(configurationSlot + BORROW_MIN_OFFSET))),
            uint256(baseBorrowMin) | uint256(targetReserves) << 104
        );
        for (uint256 i = BORROW_MIN_OFFSET + 1; i <= ASSET_CONFIGS_OFFSET; ++i) {
            assertEq(vm.load(address(proxy), bytes32(configurationSlot + i)), bytes32(0));
        }
    }

    /// @dev Reads the old array's element slots straight from the proxy's storage: delete must have zeroed all of them
    function assertOldElementsZeroed(address comet, uint256 numAssets) internal {
        uint256 elementsStart = uint256(keccak256(abi.encode(oldArraySlot(comet))));
        for (uint256 k; k < numAssets * V1_ASSET_CONFIG_SLOTS; ++k) {
            assertEq(vm.load(address(proxy), bytes32(elementsStart + k)), bytes32(0));
        }
    }
}
