// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.15;

import { CometProxyAdmin } from "@comet-contracts/CometProxyAdmin.sol";
import { Deployable } from "@comet-contracts/interfaces/Deployable.sol";
import { TransparentUpgradeableProxy } from "@comet-contracts/vendor/proxy/transparent/TransparentUpgradeableProxy.sol";
import { Configurator } from "@comet-contracts/Configurator.sol";
import { ConfiguratorOptimism } from "@comet-contracts/marketupdates/ConfiguratorOptimism.sol";
import { CometConfiguration } from "@comet-contracts/CometConfiguration.sol";
import { CometFactoryWithExtendedAssetList } from "@comet-contracts/test/CometFactoryWithExtendedAssetList.sol";
import { CometWithExtendedAssetList } from "@comet-contracts/CometWithExtendedAssetList.sol";
import { CometExt } from "@comet-contracts/CometExt.sol";
import { ServicePatch2Upgrade } from "./archive/2026_12_ServicePatch2.t.sol";

/**
 * @dev Replays the partial liquidation upgrade on the live markets of every chain, then checks that their state
 *      survived it. It forks the latest block, so it runs against the markets as they are now.
 *
 *      Partial liquidation is built on Service Patch 2, which may not be live yet on every chain. Where a Configurator
 *      is still on V1, Service Patch 2 is replayed first (_upgradeServicePatch2, from the archived Service Patch 2 test).
 *      Once Service Patch 2 is live everywhere, drop that call and inherit ForkBase instead of ServicePatch2Upgrade
 */
contract CometWithPartialLiquidationForkTest is ServicePatch2Upgrade {
    /// @dev The target health factor every market is given. Service Patch 2 had no such field, so it reads as zero
    ///      before the upgrade, and a zero target makes the Comet constructor revert with TargetHealthFactorBelowMin
    uint64 internal constant TARGET_HEALTH_FACTOR = 1.05e18;

    function test_cometWithPartialLiquidation() public {
        runUpgrade("mainnet");
        runUpgrade("arbitrum");
        runUpgrade("base");
        runUpgrade("optimism");
    }

    /// @dev Replays the upgrade for every Configurator of the chain, one after another on the same fork
    function runUpgrade(string memory rpc) internal {
        ForkMarkets[] memory markets = createFork(rpc);
        for (uint256 i; i < markets.length; ++i) {
            selectMarkets(markets[i]);

            if (!isServicePatch2Live()) {
                _upgradeServicePatch2(markets[i]);
            }
            _upgradePartialLiquidation(markets[i]);
        }
    }

    /*//////////////////////////////////////////////////////////////
                        PARTIAL LIQUIDATION UPGRADE
    //////////////////////////////////////////////////////////////*/

    function _upgradePartialLiquidation(ForkMarkets memory markets) internal {
        CometProxyAdmin proxyAdmin = adminOf(proxy);
        address proxyAdminOwner = proxyAdmin.owner();

        // The new Configurator adds targetHealthFactor, packed into the slot that holds assetList
        // Deployed before the prank, which a contract creation would use up
        address configuratorImpl = markets.hasMarketAdminLayout ? address(new ConfiguratorOptimism()) : address(new Configurator());
        vm.prank(proxyAdminOwner);
        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(proxy)), configuratorImpl);

        CometFactoryWithExtendedAssetList cometFactory = new CometFactoryWithExtendedAssetList();
        for (uint256 i; i < cometList.length; ++i) {
            address comet = cometList[i];
            Configurator.Configuration memory previous = configurator.getConfiguration(comet);

            // The asset list shares its slot with the new field: the list survives and the target reads as unset
            assertTrue(previous.assetList != address(0));
            assertEq(previous.targetHealthFactor, 0);

            // Partial liquidation is switched on through the extension, so the market gets a new one with the same
            // name and symbol
            CometExt extensionDelegate = new CometExt(CometConfiguration.ExtConfiguration({
                name32: bytes32(bytes(CometExt(comet).name())),
                symbol32: bytes32(bytes(CometExt(comet).symbol()))
            }));

            vm.startPrank(governor);
            configurator.setExtensionDelegate(comet, address(extensionDelegate));
            configurator.setFactory(comet, address(cometFactory));
            configurator.setTargetHealthFactor(comet, TARGET_HEALTH_FACTOR);
            vm.stopPrank();

            // Only the fields set above changed. The whole struct is compared, so a field added later is covered too
            previous.extensionDelegate = address(extensionDelegate);
            previous.targetHealthFactor = TARGET_HEALTH_FACTOR;
            assertEq(abi.encode(configurator.getConfiguration(comet)), abi.encode(previous));

            bool[] memory statusesBefore = pauseStatuses(comet);

            vm.prank(proxyAdminOwner);
            proxyAdmin.deployAndUpgradeTo(Deployable(proxy), TransparentUpgradeableProxy(payable(comet)));

            CometWithExtendedAssetList market = CometWithExtendedAssetList(payable(comet));
            assertEq(market.extensionDelegate(), address(extensionDelegate));
            assertEq(market.targetHealthFactor(), TARGET_HEALTH_FACTOR);
            // Every pause status is the same as before the upgrade, and partial liquidation is still disabled
            assertEq(pauseStatuses(comet), statusesBefore);
        }
    }

    /// @dev Every pause status of the market, then whether partial liquidation is enabled. Older live Comets lack the
    ///      newer getters, and a getter the Comet doesn't have reads as false, the status a new Comet starts with
    function pauseStatuses(address comet) internal view returns (bool[] memory statuses) {
        bytes4[14] memory getters = [
            CometWithExtendedAssetList.isSupplyPaused.selector,
            CometWithExtendedAssetList.isTransferPaused.selector,
            CometWithExtendedAssetList.isWithdrawPaused.selector,
            CometWithExtendedAssetList.isAbsorbPaused.selector,
            CometWithExtendedAssetList.isBuyPaused.selector,
            CometWithExtendedAssetList.isLendersWithdrawPaused.selector,
            CometWithExtendedAssetList.isBorrowersWithdrawPaused.selector,
            CometWithExtendedAssetList.isCollateralWithdrawPaused.selector,
            CometWithExtendedAssetList.isCollateralSupplyPaused.selector,
            CometWithExtendedAssetList.isBaseSupplyPaused.selector,
            CometWithExtendedAssetList.isLendersTransferPaused.selector,
            CometWithExtendedAssetList.isBorrowersTransferPaused.selector,
            CometWithExtendedAssetList.isCollateralTransferPaused.selector,
            CometWithExtendedAssetList.isPartialLiquidationEnabled.selector
        ];
        statuses = new bool[](getters.length);
        for (uint256 i; i < getters.length; ++i) {
            (bool ok, bytes memory data) = comet.staticcall(abi.encodeWithSelector(getters[i]));
            statuses[i] = ok && data.length == 32 && abi.decode(data, (bool));
        }
    }
}
