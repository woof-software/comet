// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.15;

import { ConfiguratorProxy } from "contracts/ConfiguratorProxy.sol";
import { CometProxyAdmin } from "contracts/CometProxyAdmin.sol";
import { TransparentUpgradeableProxy } from "contracts/vendor/proxy/transparent/TransparentUpgradeableProxy.sol";
import { ConfiguratorV1 } from "contracts/test/configurator/ConfiguratorV1.sol";
import { ConfiguratorIntermediate } from "contracts/migration/ConfiguratorIntermediate.sol";
import { ConfiguratorIntermediateOptimism } from "contracts/migration/ConfiguratorIntermediateOptimism.sol";
import { CometConfigurationIntermediate } from "contracts/migration/CometConfigurationIntermediate.sol";
import { Configurator } from "contracts/Configurator.sol";
import { ConfiguratorOptimism } from "contracts/marketupdates/ConfiguratorOptimism.sol";
import { CometConfiguration } from "contracts/CometConfiguration.sol";
import { IConfiguratorErrors } from "contracts/interfaces/configurator/IConfiguratorErrors.sol";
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
    /// @dev Offset of assetConfigs inside the V1 Configuration, which is assetList in the final one
    uint256 internal constant ASSET_CONFIGS_OFFSET = 10;
    /// @dev Storage slots taken by one V1 AssetConfig
    uint256 internal constant V1_ASSET_CONFIG_SLOTS = 3;
    /// @dev Assets per market: a small one, a mid-size one, and a full one with the most an asset list can hold
    uint256 internal constant NUM_ASSETS_A = 4;
    uint256 internal constant NUM_ASSETS_B = 16;
    uint256 internal constant NUM_ASSETS_C = 24;

    function setUp() public {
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
    }

    function test_configuratorMigration() public {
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

    /*//////////////////////////////////////////////////////////////
                    REVERT: MARKET NOT CONFIGURED
    //////////////////////////////////////////////////////////////*/

    // A migration list with an address that has no legacy configuration reverts as a whole, so the configured
    // markets before it are not migrated either

    function test_revertWhen_migrationListHasZeroAddress() public {
        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(address(proxy))), address(new ConfiguratorIntermediate()));
        address[] memory cometList = new address[](2);
        cometList[0] = cometA;
        cometList[1] = address(0);

        vm.prank(governor);
        vm.expectRevert(abi.encodeWithSelector(ConfiguratorIntermediate.MarketNotConfigured.selector, address(0)));
        ConfiguratorIntermediate(address(proxy)).migrateAssetConfig(cometList);
    }

    function test_revertWhen_migrationListHasUnconfiguredAddress() public {
        address unconfiguredComet = makeAddr("unconfiguredComet");
        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(address(proxy))), address(new ConfiguratorIntermediate()));
        address[] memory cometList = new address[](2);
        cometList[0] = cometA;
        cometList[1] = unconfiguredComet;

        vm.prank(governor);
        vm.expectRevert(abi.encodeWithSelector(ConfiguratorIntermediate.MarketNotConfigured.selector, unconfiguredComet));
        ConfiguratorIntermediate(address(proxy)).migrateAssetConfig(cometList);
    }

    function test_revertWhen_migrationListHasZeroAddress_optimism() public {
        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(address(proxy))), address(new ConfiguratorIntermediateOptimism()));
        address[] memory cometList = new address[](2);
        cometList[0] = cometA;
        cometList[1] = address(0);

        vm.prank(governor);
        vm.expectRevert(abi.encodeWithSelector(ConfiguratorIntermediateOptimism.MarketNotConfigured.selector, address(0)));
        ConfiguratorIntermediateOptimism(address(proxy)).migrateAssetConfig(cometList);
    }

    function test_revertWhen_migrationListHasUnconfiguredAddress_optimism() public {
        address unconfiguredComet = makeAddr("unconfiguredComet");
        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(address(proxy))), address(new ConfiguratorIntermediateOptimism()));
        address[] memory cometList = new address[](2);
        cometList[0] = cometA;
        cometList[1] = unconfiguredComet;

        vm.prank(governor);
        vm.expectRevert(abi.encodeWithSelector(ConfiguratorIntermediateOptimism.MarketNotConfigured.selector, unconfiguredComet));
        ConfiguratorIntermediateOptimism(address(proxy)).migrateAssetConfig(cometList);
    }

    /*//////////////////////////////////////////////////////////////
                    SET CONFIGURATION AFTER MIGRATION
    //////////////////////////////////////////////////////////////*/

    // A migrated market has a base token but no asset list yet, so setConfiguration gives it its first asset list.
    // It must keep the base token and tracking index scale it had before the migration

    function test_setConfigurationOnMigratedMarket() public {
        migrateCometA(address(new ConfiguratorIntermediate()), address(new Configurator()));
        CometConfiguration.Configuration memory configuration = Configurator(address(proxy)).getConfiguration(cometA);
        assertEq(configuration.assetList, address(0), "sanity check: the migrated market has no asset list yet");
        configuration.assetList = makeAddr("assetList");

        vm.prank(governor);
        Configurator(address(proxy)).setConfiguration(cometA, configuration);

        assertEq(Configurator(address(proxy)).getConfiguration(cometA).assetList, configuration.assetList);
    }

    function test_revertWhen_setConfigurationChangesBaseTokenOfMigratedMarket() public {
        migrateCometA(address(new ConfiguratorIntermediate()), address(new Configurator()));
        CometConfiguration.Configuration memory configuration = Configurator(address(proxy)).getConfiguration(cometA);
        configuration.assetList = makeAddr("assetList");
        configuration.baseToken = makeAddr("otherBaseToken");

        vm.prank(governor);
        vm.expectRevert(IConfiguratorErrors.ConfigurationAlreadyExists.selector);
        Configurator(address(proxy)).setConfiguration(cometA, configuration);
    }

    function test_revertWhen_setConfigurationChangesTrackingIndexScaleOfMigratedMarket() public {
        migrateCometA(address(new ConfiguratorIntermediate()), address(new Configurator()));
        CometConfiguration.Configuration memory configuration = Configurator(address(proxy)).getConfiguration(cometA);
        configuration.assetList = makeAddr("assetList");
        configuration.trackingIndexScale += 1;

        vm.prank(governor);
        vm.expectRevert(IConfiguratorErrors.ConfigurationAlreadyExists.selector);
        Configurator(address(proxy)).setConfiguration(cometA, configuration);
    }

    function test_setConfigurationOnMigratedMarket_optimism() public {
        migrateCometA(address(new ConfiguratorIntermediateOptimism()), address(new ConfiguratorOptimism()));
        CometConfiguration.Configuration memory configuration = ConfiguratorOptimism(address(proxy)).getConfiguration(cometA);
        assertEq(configuration.assetList, address(0), "sanity check: the migrated market has no asset list yet");
        configuration.assetList = makeAddr("assetList");

        vm.prank(governor);
        ConfiguratorOptimism(address(proxy)).setConfiguration(cometA, configuration);

        assertEq(ConfiguratorOptimism(address(proxy)).getConfiguration(cometA).assetList, configuration.assetList);
    }

    function test_revertWhen_setConfigurationChangesBaseTokenOfMigratedMarket_optimism() public {
        migrateCometA(address(new ConfiguratorIntermediateOptimism()), address(new ConfiguratorOptimism()));
        CometConfiguration.Configuration memory configuration = ConfiguratorOptimism(address(proxy)).getConfiguration(cometA);
        configuration.assetList = makeAddr("assetList");
        configuration.baseToken = makeAddr("otherBaseToken");

        vm.prank(governor);
        vm.expectRevert(IConfiguratorErrors.ConfigurationAlreadyExists.selector);
        ConfiguratorOptimism(address(proxy)).setConfiguration(cometA, configuration);
    }

    function test_revertWhen_setConfigurationChangesTrackingIndexScaleOfMigratedMarket_optimism() public {
        migrateCometA(address(new ConfiguratorIntermediateOptimism()), address(new ConfiguratorOptimism()));
        CometConfiguration.Configuration memory configuration = ConfiguratorOptimism(address(proxy)).getConfiguration(cometA);
        configuration.assetList = makeAddr("assetList");
        configuration.trackingIndexScale += 1;

        vm.prank(governor);
        vm.expectRevert(IConfiguratorErrors.ConfigurationAlreadyExists.selector);
        ConfiguratorOptimism(address(proxy)).setConfiguration(cometA, configuration);
    }

    /*//////////////////////////////////////////////////////////////
                                HELPERS
    //////////////////////////////////////////////////////////////*/

    /// @dev Migrates cometA through the given intermediate implementation, then switches to the given final Configurator.
    ///      Both intermediates have the same migrateAssetConfig, so the call goes through ConfiguratorIntermediate
    function migrateCometA(address intermediateImplementation, address configuratorImplementation) internal {
        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(address(proxy))), intermediateImplementation);
        address[] memory cometList = new address[](1);
        cometList[0] = cometA;
        vm.prank(governor);
        ConfiguratorIntermediate(address(proxy)).migrateAssetConfig(cometList);
        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(address(proxy))), configuratorImplementation);
    }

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

        configuration.governor = governor;
        configuration.pauseGuardian = governor;
        configuration.baseToken = makeAddr("baseToken");
        configuration.baseTokenPriceFeed = makeAddr("baseTokenPriceFeed");
        configuration.storeFrontPriceFactor = 0.5e18;
        configuration.trackingIndexScale = 1e15;
        configuration.baseMinForRewards = 1e6;
        configuration.baseBorrowMin = 1e6;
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

    /// @dev Records the Configuration the V1 Configurator holds for a market, and its asset configs separately
    function snapshotV1Configuration(address comet) internal {
        CometConfigurationIntermediate.Configuration memory configuration = ConfiguratorV1(address(proxy)).getConfiguration(comet);
        v1Configurations[comet] = abi.encode(configuration);
        for (uint256 i; i < configuration.assetConfigs.length; ++i) {
            expectedAssetConfigs[comet].push(configuration.assetConfigs[i]);
        }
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
        assertEq(actual.trackingIndexScale, expected.trackingIndexScale);
        assertEq(actual.baseTrackingSupplySpeed, expected.baseTrackingSupplySpeed);
        assertEq(actual.baseTrackingBorrowSpeed, expected.baseTrackingBorrowSpeed);
        assertEq(actual.baseMinForRewards, expected.baseMinForRewards);
        assertEq(actual.baseBorrowMin, expected.baseBorrowMin);
        assertEq(actual.targetReserves, expected.targetReserves);
        // V1 has no maxSupportedUtilization. It takes the free bytes of the targetReserves slot, which V1 never wrote
        assertEq(actual.maxSupportedUtilization, 0);

        // The slot the old array used is now assetList, and it must read as no list yet.
        // Every slot the old array's elements used is zeroed
        assertEq(actual.assetList, address(0));
        assertOldElementsZeroed(comet, expectedAssetConfigs[comet].length);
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

    /// @dev Slot of the V1 Configuration.assetConfigs array of a market, which holds the array's length
    function oldArraySlot(address comet) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(comet, CONFIGURATOR_PARAMS_SLOT))) + ASSET_CONFIGS_OFFSET;
    }

    /// @dev Reads the old array's element slots straight from the proxy's storage: delete must have zeroed all of them
    function assertOldElementsZeroed(address comet, uint256 numAssets) internal {
        uint256 elementsStart = uint256(keccak256(abi.encode(oldArraySlot(comet))));
        for (uint256 k; k < numAssets * V1_ASSET_CONFIG_SLOTS; ++k) {
            assertEq(vm.load(address(proxy), bytes32(elementsStart + k)), bytes32(0));
        }
    }
}
