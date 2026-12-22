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
import { ForkBase } from "./ForkBase.sol";

// Only for the preparation
import { CometProxyAdminOptimism } from "@comet-contracts/marketupdates/CometProxyAdminOptimism.sol";
import { MarketAdminPermissionCheckerInterface } from "@comet-contracts/marketupdates/MarketAdminPermissionCheckerInterface.sol";
import { ConfiguratorIntermediate } from "@comet-contracts/migration/ConfiguratorIntermediate.sol";
import { ConfiguratorIntermediateOptimism } from "@comet-contracts/migration/ConfiguratorIntermediateOptimism.sol";
import { AssetList } from "@comet-contracts/AssetList.sol";
import { AssetListFactory } from "@comet-contracts/test/assetList/AssetListFactory.sol";

/**
 * @dev Replays the partial liquidation upgrade on the live markets of every chain, then checks that their state
 *      survived it. It forks the latest block, so it runs against the markets as they are now.
 *
 *      Partial liquidation is built on Service Patch 2, which may not be live yet on every chain, so
 *      CometWithPartialLiquidationForkTestPreparation first brings the markets to it where needed
 */
contract CometWithPartialLiquidationForkTest is ForkBase {
    /// @dev The target health factor every market is given. Service Patch 2 had no such field, so it reads as zero
    ///      before the upgrade, and a zero target makes the Comet constructor revert with TargetHealthFactorBelowMin
    uint64 internal constant TARGET_HEALTH_FACTOR = 1.05e18;

    function test_protocolUpgrade() public {
        runUpgrade("mainnet");
        runUpgrade("arbitrum");
        runUpgrade("base");
        runUpgrade("optimism");
    }

    /// @dev Replays the upgrade for every Configurator of the chain, one after another on the same fork
    function runUpgrade(string memory rpc) internal {
        ForkMarkets[] memory markets = createFork(rpc);
        for (uint256 i; i < markets.length; ++i) {
            new CometWithPartialLiquidationForkTestPreparation().prepare(markets[i]);
            _runUpgrade(markets[i]);
        }
    }

    function _runUpgrade(ForkMarkets memory markets) internal {
        proxy = markets.configurator;
        cometList = markets.comets;
        configurator = Configurator(proxy);
        governor = configurator.governor();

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

/**
 * @dev Temporary: brings a live Configurator and its Comets to Service Patch 2, so an upgrade built on it can be tested
 *      before Service Patch 2 is live on every chain. It only performs the steps, Service Patch 2 has its own test.
 *      Once Service Patch 2 is live everywhere, delete this contract, the prepare call and the imports grouped
 *      under "Only for the preparation"
 */
contract CometWithPartialLiquidationForkTestPreparation is ForkBase {
    /// @dev V1 had no max utilization, and a zero cap makes the Comet reject any borrow
    uint64 internal constant MAX_SUPPORTED_UTILIZATION = 2e18;

    /// @dev Does nothing if Service Patch 2 is already live. The new Comet is not deployed here: the current Comet needs
    ///      a target health factor, which only the partial liquidation upgrade sets
    function prepare(ForkMarkets memory markets) external {
        proxy = markets.configurator;
        cometList = markets.comets;
        configurator = Configurator(proxy);
        governor = configurator.governor();

        // Only a Service Patch 2 Configurator has getAssetConfigs, a V1 one reverts
        (bool isLive, ) = proxy.staticcall(abi.encodeCall(Configurator.getAssetConfigs, (cometList[0])));
        if (isLive) return;

        // The live proxy admin can't deploy or upgrade asset lists, so the Configurator and every Comet move to a new one,
        // owned by the owner of the live one. On Optimism it also keeps the live market admin permission checker
        CometProxyAdmin oldProxyAdmin = adminOf(proxy);
        address proxyAdminOwner = oldProxyAdmin.owner();
        CometProxyAdmin proxyAdmin;
        if (markets.hasMarketAdminLayout) {
            CometProxyAdminOptimism proxyAdminOptimism = new CometProxyAdminOptimism(proxyAdminOwner);
            // Read before the prank, which only covers the next call
            MarketAdminPermissionCheckerInterface marketAdminPermissionChecker =
                CometProxyAdminOptimism(address(oldProxyAdmin)).marketAdminPermissionChecker();
            vm.prank(proxyAdminOwner);
            proxyAdminOptimism.setMarketAdminPermissionChecker(marketAdminPermissionChecker);
            proxyAdmin = CometProxyAdmin(address(proxyAdminOptimism));
        } else {
            proxyAdmin = new CometProxyAdmin(proxyAdminOwner);
        }

        vm.startPrank(proxyAdminOwner);
        oldProxyAdmin.changeProxyAdmin(TransparentUpgradeableProxy(payable(proxy)), address(proxyAdmin));
        for (uint256 i; i < cometList.length; ++i) {
            oldProxyAdmin.changeProxyAdmin(TransparentUpgradeableProxy(payable(cometList[i])), address(proxyAdmin));
        }

        // Move the asset configs out of the Configuration into their own mapping, then switch to the final Configurator
        proxyAdmin.upgrade(
            TransparentUpgradeableProxy(payable(proxy)),
            markets.hasMarketAdminLayout ? address(new ConfiguratorIntermediateOptimism()) : address(new ConfiguratorIntermediate())
        );
        vm.stopPrank();

        vm.prank(governor);
        ConfiguratorIntermediate(proxy).migrateAssetConfig(cometList);

        vm.startPrank(proxyAdminOwner);
        proxyAdmin.upgrade(
            TransparentUpgradeableProxy(payable(proxy)),
            markets.hasMarketAdminLayout ? address(new ConfiguratorOptimism()) : address(new Configurator())
        );
        vm.stopPrank();

        // Give every market its asset list
        AssetListFactory assetListFactory = new AssetListFactory(address(configurator));
        vm.startPrank(governor);
        for (uint256 i; i < cometList.length; ++i) {
            address comet = cometList[i];
            configurator.setAssetListFactory(comet, address(assetListFactory));

            // The market has no list yet and deployAssetList only redeploys an existing one, so the first implementation
            // comes straight from the factory. The list proxy is owned by the Comet's proxy admin
            address assetList = address(new TransparentUpgradeableProxy(
                assetListFactory.createAssetList(configurator.getImmutableAssetConfig(comet)),
                address(proxyAdmin),
                abi.encodeCall(AssetList.initialize, (configurator.getStorageAssetConfig(comet)))
            ));
            // setConfiguration sets the list proxy once, for a market that has none yet
            Configurator.Configuration memory configuration = configurator.getConfiguration(comet);
            configuration.assetList = assetList;
            configurator.setConfiguration(comet, configuration);
            configurator.setMaxSupportedUtilization(comet, MAX_SUPPORTED_UTILIZATION);
        }
        vm.stopPrank();
    }
}
