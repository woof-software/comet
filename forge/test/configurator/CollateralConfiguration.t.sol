// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.15;

import { CometConfiguration } from "@comet-contracts/CometConfiguration.sol";
import { CometInterface } from "@comet-contracts/CometInterface.sol";
import { CometWithExtendedAssetList } from "@comet-contracts/CometWithExtendedAssetList.sol";
import { Deployable } from "@comet-contracts/CometProxyAdmin.sol";
import { IAssetListErrors } from "@comet-contracts/interfaces/assetList/IAssetListErrors.sol";
import { IAssetListStructs } from "@comet-contracts/interfaces/assetList/IAssetListStructs.sol";
import { TransparentUpgradeableProxy } from "@comet-contracts/vendor/proxy/transparent/TransparentUpgradeableProxy.sol";

import { ProtocolFixture } from "../helpers/ProtocolFixture.sol";

/**
 * @title Collateral configuration invariants
 * @notice The configurator holds the caps governance votes on and writes each one to the market's
 *         asset list as it is set. These tests hold the two sides to the same numbers.
 */
contract CollateralConfigurationTest is ProtocolFixture {
    function setUp() public {
        prepareFixture();
    }

    /// A cap set through the configurator is the cap the market answers with, for every collateral,
    /// with no upgrade in between. Caps cover the whole uint128 range and differ per
    /// asset, so a cap landing on the wrong collateral shows up as well.
    function testFuzz_configuredSupplyCapsReachTheMarket(uint256 seed) public {
        CometConfiguration.AssetConfig[] memory assetConfigs =
            configurator.getAssetConfigs(address(cometProxy));

        vm.startPrank(timelock);
        for (uint256 i; i < assetConfigs.length; ++i) {
            uint128 supplyCap = uint128(uint256(keccak256(abi.encode(seed, i))));
            configurator.updateAssetSupplyCap(address(cometProxy), assetConfigs[i].asset, supplyCap);
        }
        vm.stopPrank();

        CometConfiguration.AssetConfig[] memory storedConfigs = configurator.getAssetConfigs(address(cometProxy));

        for (uint8 i; i < storedConfigs.length; ++i) {
            IAssetListStructs.AssetInfo memory assetInfo = comet.getAssetInfo(i);

            assertEq(storedConfigs[i].supplyCap, uint128(uint256(keccak256(abi.encode(seed, i)))), "configurator did not store the cap");
            assertEq(assetInfo.asset, storedConfigs[i].asset, "collateral order differs from the configurator's");
            assertEq(assetInfo.supplyCap, storedConfigs[i].supplyCap, "market cap differs from the configurator's");
        }
    }

    /// A market set up through the configurator with any number of collaterals, from one to every slot of the
    /// asset list, reports that number in Comet, its asset list and the configurator, lists the collaterals in the
    /// configured order and has no asset past the last one. The market replaces the fixture's one and is set up the
    /// way governance does it, with the fixture's ProxyAdmin, configurator and factories
    function testFuzz_numAssetsMatchesTheConfiguredCollaterals(uint8 count) public {
        count = uint8(bound(count, 1, assetList.MAX_ASSETS()));

        // The first `count` collaterals of the fixture
        CometConfiguration.AssetConfig[] memory allAssetConfigs = buildAssetConfigs();
        CometConfiguration.AssetConfig[] memory assetConfigs = new CometConfiguration.AssetConfig[](count);
        for (uint256 i; i < count; ++i) {
            assetConfigs[i] = allAssetConfigs[i];
        }

        // The asset list comes first, because the Comet constructor already reads it
        assetList = deployAssetList(assetConfigs, address(proxyAdmin), address(configuratorProxy));
        CometConfiguration.Configuration memory configuration = buildCometConfiguration();
        cometProxy = new TransparentUpgradeableProxy(
            address(new CometWithExtendedAssetList(configuration)),
            address(proxyAdmin),
            ""
        );
        comet = CometInterface(address(cometProxy));

        vm.startPrank(timelock);
        configurator.setConfiguration(address(cometProxy), configuration);
        configurator.setFactory(address(cometProxy), address(cometFactory));
        configurator.setAssetListFactory(address(cometProxy), address(assetListFactory));
        for (uint256 i; i < count; ++i) {
            configurator.addAsset(address(cometProxy), assetConfigs[i]);
        }
        proxyAdmin.deployUpgradeToAndCall(
            Deployable(address(configuratorProxy)),
            cometProxy,
            abi.encodeWithSignature("initializeStorage()")
        );
        vm.stopPrank();

        assertEq(comet.numAssets(), count, "Comet asset count differs from the configured one");
        assertEq(assetList.numAssets(), count, "asset list count differs from the configured one");
        assertEq(configurator.getAssetConfigs(address(cometProxy)).length, count, "configurator asset count differs from the configured one");

        for (uint8 i; i < count; ++i) {
            assertEq(comet.getAssetInfo(i).asset, address(collaterals[i]), "collateral order differs from the configured one");
        }

        vm.expectRevert(IAssetListErrors.AssetIndexOutOfRange.selector);
        comet.getAssetInfo(count);
    }
}
