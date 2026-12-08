// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.15;

import { CometProxyAdmin } from "@comet-contracts/CometProxyAdmin.sol";
import { CometProxyAdminOptimism } from "@comet-contracts/marketupdates/CometProxyAdminOptimism.sol";
import { MarketAdminPermissionCheckerInterface } from "@comet-contracts/marketupdates/MarketAdminPermissionCheckerInterface.sol";
import { Deployable } from "@comet-contracts/interfaces/Deployable.sol";
import { TransparentUpgradeableProxy } from "@comet-contracts/vendor/proxy/transparent/TransparentUpgradeableProxy.sol";
import { ConfiguratorV1 } from "@comet-contracts/test/configurator/ConfiguratorV1.sol";
import { ConfiguratorIntermediate } from "@comet-contracts/migration/ConfiguratorIntermediate.sol";
import { ConfiguratorIntermediateOptimism } from "@comet-contracts/migration/ConfiguratorIntermediateOptimism.sol";
import { CometConfigurationIntermediate } from "@comet-contracts/migration/CometConfigurationIntermediate.sol";
import { Configurator } from "@comet-contracts/Configurator.sol";
import { ConfiguratorOptimism } from "@comet-contracts/marketupdates/ConfiguratorOptimism.sol";
import { AssetList } from "@comet-contracts/AssetList.sol";
import { AssetListFactory } from "@comet-contracts/test/assetList/AssetListFactory.sol";
import { CometFactoryWithExtendedAssetList } from "@comet-contracts/test/CometFactoryWithExtendedAssetList.sol";
import { CometWithExtendedAssetList } from "@comet-contracts/CometWithExtendedAssetList.sol";
import { CometExt } from "@comet-contracts/CometExt.sol";
import { CometConfiguration } from "@comet-contracts/CometConfiguration.sol";
import { CometInterface } from "@comet-contracts/CometInterface.sol";
import { IAssetList } from "@comet-contracts/interfaces/assetList/IAssetList.sol";
import { IAssetListStructs } from "@comet-contracts/interfaces/assetList/IAssetListStructs.sol";
import { IERC20NonStandard } from "@comet-contracts/interfaces/IERC20NonStandard.sol";
import { ForkBase } from "./ForkBase.sol";

/**
 * @dev Replays the protocol upgrade on the live markets of every chain, then checks that their state survived it.
 *      Each later upgrade adds its steps and checks to runProtocolUpgrade
 */
contract ProtocolUpgradeForkTest is ForkBase {
    /// @dev What a market reports through getters that the live and the upgraded Comet share
    struct MarketState {
        /// @dev The totalsBasic fields the upgrade keeps: baseSupplyIndex, baseBorrowIndex, totalSupplyBase,
        ///      totalBorrowBase, lastAccrualTime and pauseFlags
        uint256[6] totals;
        /// @dev totalSupplyAsset of each collateral, in asset order
        uint256[] totalsCollateral;
        int256 reserves;
        /// @dev totalSupply, totalBorrow, utilization, and the supply and borrow rates at that utilization
        uint256[5] amounts;
        /// @dev isSupplyPaused, isTransferPaused, isWithdrawPaused, isAbsorbPaused, isBuyPaused
        bool[5] paused;
        /// @dev governor, pauseGuardian, baseToken, baseTokenPriceFeed
        address[4] roles;
        /// @dev supplyKink, the 3 supply rates, borrowKink, the 3 borrow rates, storeFrontPriceFactor, baseScale,
        ///      baseBorrowMin, targetReserves, decimals
        uint256[13] parameters;
        AccountState[] accounts;
    }

    /// @dev One account of a market, the deprecated UserBasic fields included
    struct AccountState {
        int104 principal;
        uint64 baseTrackingIndex;
        uint64 baseTrackingAccrued;
        uint16 assetsIn;
        uint8 reserved;
        uint256 balance;
        uint256 borrowBalance;
        uint256[] collateral;
        bool bulkerAllowed;
    }

    /// @dev What accrual changes in a market
    struct AccrualState {
        uint256[6] totals;
        int256 reserves;
        uint256 totalSupply;
        uint256 totalBorrow;
        uint256[] balances;
        uint256[] borrowBalances;
    }

    /// @dev The live Configurator proxy of the selected fork
    address internal proxy;
    /// @dev The same proxy as the final Configurator. Configurator and ConfiguratorOptimism share every function used
    ///      here, so one type serves both
    Configurator internal configurator;
    /// @dev The live Comet proxies of the selected fork
    address[] internal cometList;
    /// @dev The governor of the live Configurator, also the Configuration's governor
    address internal governor;

    /// @dev The full V1 Configuration of each market, ABI-encoded because a struct holding a struct array
    ///      can't be copied from memory to storage
    mapping(address => bytes) internal v1Configurations;
    /// @dev The asset configs each market had in V1, read from the live Configurator before the migration
    mapping(address => CometConfigurationIntermediate.AssetConfig[]) internal expectedAssetConfigs;
    /// @dev The raw slots 0-6 of each market's V1 Configuration, which hold the same fields in the final layout
    mapping(address => bytes32[7]) internal v1ConfigurationSlots;
    /// @dev Each market's state read through the live Comet, ABI-encoded because it holds dynamic arrays
    mapping(address => bytes) internal liveStates;
    /// @dev Each market's state after 30 days of accrual on the live Comet
    mapping(address => bytes) internal liveAccruals;
    /// @dev The deprecated bytes of slot 0 and of each account's UserBasic, read before the upgrade
    mapping(address => uint256) internal liveDeprecatedTotals;
    mapping(address => mapping(address => uint256)) internal liveDeprecatedUser;
    /// @dev The CometExt each market gets, with the market's name and symbol
    mapping(address => CometExt) internal extensions;

    /// @dev EIP-1967 slot holding a proxy's admin
    bytes32 internal constant ADMIN_SLOT = 0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103;
    /// @dev The max utilization every migrated market is given. V1 had no such field, so it reads as zero after the
    ///      migration, and a zero cap makes the Comet reject any borrow
    uint64 internal constant MAX_SUPPORTED_UTILIZATION = 2e18;
    /// @dev Storage slot of the Configurator's configuratorParams mapping
    uint256 internal constant CONFIGURATOR_PARAMS_SLOT = 1;
    /// @dev Comet's storage slot holding the indexes, and the slot of its userBasic mapping
    uint256 internal constant TOTALS_SLOT = 0;
    uint256 internal constant USER_BASIC_SLOT = 5;
    /// @dev How long both implementations accrue for the accrual comparison
    uint256 internal constant ACCRUAL_PERIOD = 30 days;

    function test_protocolUpgrade_mainnet() public {
        runProtocolUpgrade("mainnet");
    }

    function test_protocolUpgrade_arbitrum() public {
        runProtocolUpgrade("arbitrum");
    }

    function test_protocolUpgrade_base() public {
        runProtocolUpgrade("base");
    }

    function test_protocolUpgrade_optimism() public {
        runProtocolUpgrade("optimism");
    }

    function runProtocolUpgrade(string memory rpc) internal {
        (proxy, cometList) = createFork(rpc);
        configurator = Configurator(proxy);
        governor = configurator.governor();

        // We have separate Configurator and ProxyAdmin implementations for Optimism; watch 'contracts/marketupdates/' folder
        bool isOptimism = block.chainid == OPTIMISM;

        // Snapshot the live Configurations for markets. Split into asset configs and Comet configurations
        for (uint256 i; i < cometList.length; ++i) {
            CometConfigurationIntermediate.Configuration memory configuration = ConfiguratorV1(proxy).getConfiguration(cometList[i]);

            // Before all updates clean up previous chain's snapshots
            delete expectedAssetConfigs[cometList[i]];
            
            v1Configurations[cometList[i]] = abi.encode(configuration);
            
            for (uint256 j; j < configuration.assetConfigs.length; ++j) {
                expectedAssetConfigs[cometList[i]].push(configuration.assetConfigs[j]);
            }

            uint256 configurationSlot = configurationSlotOf(cometList[i]);
            for (uint256 j; j < 7; ++j) {
                v1ConfigurationSlots[cometList[i]][j] = vm.load(proxy, bytes32(configurationSlot + j));
            }
        }

        // Every market's state as the live Comet reports it, the deprecated bytes it holds, and what 30 days of accrual
        // make of it, all before anything changes
        recordLiveMarkets();

        // The live proxy admin can't deploy or upgrade asset lists, so the Configurator and every Comet move to a new one,
        // owned by the owner of the live one. On Optimism it also keeps the live market admin permission checker
        CometProxyAdmin oldProxyAdmin = adminOf(proxy);
        address proxyAdminOwner = oldProxyAdmin.owner();
        CometProxyAdmin proxyAdmin;
        if (isOptimism) {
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
        vm.stopPrank();

        // The new proxy admin is a new contract with the same owner, and now the admin of the Configurator and every Comet
        assertTrue(address(proxyAdmin) != address(oldProxyAdmin));
        assertEq(proxyAdmin.owner(), proxyAdminOwner);
        assertEq(address(adminOf(proxy)), address(proxyAdmin));
        for (uint256 i; i < cometList.length; ++i) {
            assertEq(address(adminOf(cometList[i])), address(proxyAdmin));
        }
        if (isOptimism) {
            assertEq(
                address(CometProxyAdminOptimism(address(proxyAdmin)).marketAdminPermissionChecker()),
                address(CometProxyAdminOptimism(address(oldProxyAdmin)).marketAdminPermissionChecker())
            );
        }

        // Move the asset configs out of the Configuration into their own mapping, then switch to the final Configurator
        vm.startPrank(proxyAdmin.owner());
        proxyAdmin.upgrade(
            TransparentUpgradeableProxy(payable(proxy)),
            isOptimism ? address(new ConfiguratorIntermediateOptimism()) : address(new ConfiguratorIntermediate())
        );
        vm.stopPrank();

        vm.prank(governor);
        ConfiguratorIntermediate(proxy).migrateAssetConfig(cometList);
        
        vm.startPrank(proxyAdmin.owner());
        proxyAdmin.upgrade(
            TransparentUpgradeableProxy(payable(proxy)),
            isOptimism ? address(new ConfiguratorOptimism()) : address(new Configurator())
        );
        vm.stopPrank();

        // Every field of the Configuration survives the migration, and the asset configs are gone from it
        for (uint256 i; i < cometList.length; ++i) {
            validateCometConfiguration(cometList[i]);
        }

        // The asset configs now live in their own mapping, in their original order with every field unchanged
        for (uint256 i; i < cometList.length; ++i) {
            validateAssetConfigs(cometList[i]);
        }

        // Give every market its asset list and a new Comet built on it
        AssetListFactory assetListFactory = new AssetListFactory(address(configurator));
        CometFactoryWithExtendedAssetList cometFactory = new CometFactoryWithExtendedAssetList();
        for (uint256 i; i < cometList.length; ++i) {
            address comet = cometList[i];

            vm.startPrank(governor);
            configurator.setAssetListFactory(comet, address(assetListFactory));

            // The market has no list yet and deployAssetList only redeploys an existing one, so the first implementation
            // comes straight from the factory, built from the migrated immutable configs
            address assetListImpl = assetListFactory.createAssetList(configurator.getImmutableAssetConfig(comet));

            // The list proxy is owned by the Comet's proxy admin, so later deploys can upgrade it
            address assetList = address(new TransparentUpgradeableProxy(
                assetListImpl,
                address(proxyAdmin),
                abi.encodeCall(AssetList.initialize, (configurator.getStorageAssetConfig(comet)))
            ));
            // setConfiguration sets the list proxy once, for a market that has none yet. The live extension still has
            // the reward getters and the 8-field totalsBasic, so the market also gets a new one
            Configurator.Configuration memory configuration = configurator.getConfiguration(comet);
            configuration.assetList = assetList;
            configuration.extensionDelegate = address(extensions[comet]);
            configurator.setConfiguration(comet, configuration);
            configurator.setFactory(comet, address(cometFactory));
            configurator.setMaxSupportedUtilization(comet, MAX_SUPPORTED_UTILIZATION);
            vm.stopPrank();

            // A Comet built on that list, through the market's proxy admin
            vm.prank(proxyAdminOwner);
            proxyAdmin.deployAndUpgradeTo(Deployable(proxy), TransparentUpgradeableProxy(payable(comet)));
        }

        // The asset list and the Comet built on it report the V1 asset configs
        for (uint256 i; i < cometList.length; ++i) {
            CometConfigurationIntermediate.AssetConfig[] storage expected = expectedAssetConfigs[cometList[i]];
            IAssetList assetList = IAssetList(configurator.getConfiguration(cometList[i]).assetList);
            CometWithExtendedAssetList market = CometWithExtendedAssetList(payable(cometList[i]));

            assertEq(assetList.numAssets(), expected.length);
            assertEq(market.numAssets(), expected.length);
            for (uint256 j; j < expected.length; ++j) {
                assertAssetInfo(assetList.getAssetInfo(uint8(j)), expected[j], j);
                assertAssetInfo(market.getAssetInfo(uint8(j)), expected[j], j);
            }
        }

        // The Comet built after the migration has the max utilization set for it
        for (uint256 i; i < cometList.length; ++i) {
            assertEq(CometWithExtendedAssetList(payable(cometList[i])).maxSupportedUtilization(), MAX_SUPPORTED_UTILIZATION);
        }

        // The upgraded Comet reports the state the live one did, returns 6 totalsBasic fields, and no longer has the
        // reward getters
        for (uint256 i; i < cometList.length; ++i) {
            validateMarketState(cometList[i]);
            validateRemovedGetters(cometList[i]);
        }

        // 30 days of accrual on the upgraded Comet give what they gave on the live one, to the wei, and leave the
        // deprecated bytes as they were
        uint256 beforeAccrual = vm.snapshotState();
        vm.warp(block.timestamp + ACCRUAL_PERIOD);
        for (uint256 i; i < cometList.length; ++i) {
            CometInterface(cometList[i]).accrueAccount(address(this));
            assertAccrualState(cometList[i], readAccrualState(cometList[i]), abi.decode(liveAccruals[cometList[i]], (AccrualState)));
            validateDeprecatedBytes(cometList[i]);
        }
        vm.revertToState(beforeAccrual);
    }

    /*//////////////////////////////////////////////////////////////
                                HELPERS
    //////////////////////////////////////////////////////////////*/

    function validateCometConfiguration(address comet) internal {
        CometConfigurationIntermediate.Configuration memory expected = abi.decode(v1Configurations[comet], (CometConfigurationIntermediate.Configuration));
        Configurator.Configuration memory actual = configurator.getConfiguration(comet);

        assertEq(configurator.governor(), governor);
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
        // V1 had no maxSupportedUtilization, so the migration leaves it at zero until it is set
        assertEq(actual.maxSupportedUtilization, 0);

        // assetList takes the old baseMinForRewards and baseBorrowMin slot, which the migration clears, so it must read as
        // no list yet. Every slot the old array's elements used is zeroed
        assertEq(actual.assetList, address(0));

        // In the raw storage, slots 0-6 are untouched, slot 7 holds baseBorrowMin and targetReserves and nothing else, so
        // no tracking field is left in it, and the old slots 8-10 (baseMinForRewards and baseBorrowMin, targetReserves,
        // the array length) are zero
        uint256 configurationSlot = configurationSlotOf(comet);
        for (uint256 i; i < 7; ++i) {
            assertEq(vm.load(proxy, bytes32(configurationSlot + i)), v1ConfigurationSlots[comet][i]);
        }
        assertEq(
            uint256(vm.load(proxy, bytes32(configurationSlot + 7))),
            uint256(expected.baseBorrowMin) | uint256(expected.targetReserves) << 104
        );
        for (uint256 i = 8; i <= 10; ++i) {
            assertEq(vm.load(proxy, bytes32(configurationSlot + i)), bytes32(0));
        }
    }

    /// @dev Reads every market through the live Comet, then accrues all of them for 30 days and reads them again,
    ///      and reverts the accrual
    function recordLiveMarkets() internal {
        for (uint256 i; i < cometList.length; ++i) {
            address comet = cometList[i];
            liveStates[comet] = abi.encode(readMarketState(comet));

            liveDeprecatedTotals[comet] = uint256(vm.load(comet, bytes32(TOTALS_SLOT))) >> 128;
            address[] storage accountList = accounts[block.chainid][comet];
            for (uint256 j; j < accountList.length; ++j) {
                liveDeprecatedUser[comet][accountList[j]] = deprecatedUserBytes(comet, accountList[j]);
            }

            CometInterface market = CometInterface(comet);
            extensions[comet] = new CometExt(CometConfiguration.ExtConfiguration({
                name32: bytes32(bytes(market.name())),
                symbol32: bytes32(bytes(market.symbol()))
            }));
        }

        // Reverting the snapshot also reverts this contract's storage, so the results are kept in memory until then
        bytes[] memory accruals = new bytes[](cometList.length);
        uint256 beforeAccrual = vm.snapshotState();
        vm.warp(block.timestamp + ACCRUAL_PERIOD);
        for (uint256 i; i < cometList.length; ++i) {
            // The live accrueAccount also updates the given account's tracking, so it is given one the test never reads
            CometInterface(cometList[i]).accrueAccount(address(this));
            accruals[i] = abi.encode(readAccrualState(cometList[i]));
        }
        vm.revertToState(beforeAccrual);
        for (uint256 i; i < cometList.length; ++i) {
            liveAccruals[cometList[i]] = accruals[i];
        }
    }

    /// @dev Reads a market through getters the live and the upgraded Comet share. The collaterals come from the V1
    ///      asset configs, which the live Comet was built from
    function readMarketState(address comet) internal view returns (MarketState memory state) {
        CometInterface market = CometInterface(comet);
        CometConfigurationIntermediate.AssetConfig[] storage assets = expectedAssetConfigs[comet];

        state.totals = keptTotals(comet);
        state.totalsCollateral = new uint256[](assets.length);
        for (uint256 i; i < assets.length; ++i) {
            (uint128 totalSupplyAsset,) = market.totalsCollateral(assets[i].asset);
            state.totalsCollateral[i] = totalSupplyAsset;
        }
        state.reserves = market.getReserves();
        uint256 utilization = market.getUtilization();
        state.amounts = [market.totalSupply(), market.totalBorrow(), utilization, market.getSupplyRate(utilization), market.getBorrowRate(utilization)];
        state.paused = [market.isSupplyPaused(), market.isTransferPaused(), market.isWithdrawPaused(), market.isAbsorbPaused(), market.isBuyPaused()];
        state.roles = [market.governor(), market.pauseGuardian(), market.baseToken(), market.baseTokenPriceFeed()];
        state.parameters = [
            market.supplyKink(),
            market.supplyPerSecondInterestRateSlopeLow(),
            market.supplyPerSecondInterestRateSlopeHigh(),
            market.supplyPerSecondInterestRateBase(),
            market.borrowKink(),
            market.borrowPerSecondInterestRateSlopeLow(),
            market.borrowPerSecondInterestRateSlopeHigh(),
            market.borrowPerSecondInterestRateBase(),
            market.storeFrontPriceFactor(),
            market.baseScale(),
            market.baseBorrowMin(),
            market.targetReserves(),
            uint256(market.decimals())
        ];

        address[] storage accountList = accounts[block.chainid][comet];
        state.accounts = new AccountState[](accountList.length);
        for (uint256 i; i < accountList.length; ++i) {
            AccountState memory account = state.accounts[i];
            address user = accountList[i];
            (account.principal, account.baseTrackingIndex, account.baseTrackingAccrued, account.assetsIn, account.reserved) = market.userBasic(user);
            account.balance = market.balanceOf(user);
            account.borrowBalance = market.borrowBalanceOf(user);
            account.collateral = new uint256[](assets.length);
            for (uint256 j; j < assets.length; ++j) {
                account.collateral[j] = market.collateralBalanceOf(user, assets[j].asset);
            }
            account.bulkerAllowed = market.isAllowed(user, bulkers[block.chainid][comet]);
        }
    }

    function readAccrualState(address comet) internal view returns (AccrualState memory state) {
        CometInterface market = CometInterface(comet);
        address[] storage accountList = accounts[block.chainid][comet];
        state.totals = keptTotals(comet);
        state.reserves = market.getReserves();
        state.totalSupply = market.totalSupply();
        state.totalBorrow = market.totalBorrow();
        state.balances = new uint256[](accountList.length);
        state.borrowBalances = new uint256[](accountList.length);
        for (uint256 i; i < accountList.length; ++i) {
            state.balances[i] = market.balanceOf(accountList[i]);
            state.borrowBalances[i] = market.borrowBalanceOf(accountList[i]);
        }
    }

    /// @dev The totalsBasic fields the upgrade keeps. The live Comet returns 8 fields, the two tracking indexes after
    ///      the base indexes, and the upgraded one returns 6
    function keptTotals(address comet) internal view returns (uint256[6] memory totals) {
        (bool success, bytes memory data) = comet.staticcall(abi.encodeWithSignature("totalsBasic()"));
        require(success, "totalsBasic reverted");
        if (data.length == 8 * 32) {
            (uint64 supplyIndex, uint64 borrowIndex,,, uint104 totalSupplyBase, uint104 totalBorrowBase, uint40 lastAccrualTime, uint8 pauseFlags) =
                abi.decode(data, (uint64, uint64, uint64, uint64, uint104, uint104, uint40, uint8));
            totals = [uint256(supplyIndex), borrowIndex, totalSupplyBase, totalBorrowBase, lastAccrualTime, pauseFlags];
        } else {
            (uint64 supplyIndex, uint64 borrowIndex, uint104 totalSupplyBase, uint104 totalBorrowBase, uint40 lastAccrualTime, uint8 pauseFlags) =
                abi.decode(data, (uint64, uint64, uint104, uint104, uint40, uint8));
            totals = [uint256(supplyIndex), borrowIndex, totalSupplyBase, totalBorrowBase, lastAccrualTime, pauseFlags];
        }
    }

    function validateMarketState(address comet) internal {
        MarketState memory live = abi.decode(liveStates[comet], (MarketState));
        MarketState memory upgraded = readMarketState(comet);
        string memory market = vm.toString(comet);

        assertEq(abi.encode(upgraded.totals), abi.encode(live.totals), string.concat("totalsBasic of ", market));
        assertEq(upgraded.totalsCollateral, live.totalsCollateral, string.concat("totalsCollateral of ", market));
        assertEq(upgraded.reserves, live.reserves, string.concat("reserves of ", market));
        assertEq(upgraded.amounts[0], live.amounts[0], string.concat("totalSupply of ", market));
        assertEq(upgraded.amounts[1], live.amounts[1], string.concat("totalBorrow of ", market));
        assertEq(upgraded.amounts[2], live.amounts[2], string.concat("utilization of ", market));
        if (hasBorrows(live)) {
            assertEq(upgraded.amounts[3], live.amounts[3], string.concat("supply rate of ", market));
            assertEq(upgraded.amounts[4], live.amounts[4], string.concat("borrow rate of ", market));
        } else {
            // The service patch in this release charges no borrow rate while nothing is borrowed, and may cut the supply
            // rate off when the supply already exceeds the market's balance
            assertLe(upgraded.amounts[3], live.amounts[3], string.concat("supply rate of ", market));
            assertEq(upgraded.amounts[4], 0, string.concat("borrow rate of ", market));
        }
        assertEq(abi.encode(upgraded.paused), abi.encode(live.paused), string.concat("pause flags of ", market));
        assertEq(abi.encode(upgraded.roles), abi.encode(live.roles), string.concat("addresses of ", market));
        assertEq(abi.encode(upgraded.parameters), abi.encode(live.parameters), string.concat("parameters of ", market));
        assertEq(CometInterface(comet).extensionDelegate(), address(extensions[comet]));

        assertEq(upgraded.accounts.length, live.accounts.length);
        for (uint256 i; i < live.accounts.length; ++i) {
            string memory account = string.concat(vm.toString(accounts[block.chainid][comet][i]), " in ", market);
            assertEq(abi.encode(upgraded.accounts[i]), abi.encode(live.accounts[i]), account);
        }
    }

    /// @dev totalsBasic now returns 6 words, and every reward getter is gone from both Comet and its extension
    function validateRemovedGetters(address comet) internal {
        (bool success, bytes memory data) = comet.staticcall(abi.encodeWithSignature("totalsBasic()"));
        assertTrue(success);
        assertEq(data.length, 6 * 32);

        bytes[6] memory removed = [
            abi.encodeWithSignature("trackingIndexScale()"),
            abi.encodeWithSignature("baseTrackingSupplySpeed()"),
            abi.encodeWithSignature("baseTrackingBorrowSpeed()"),
            abi.encodeWithSignature("baseMinForRewards()"),
            abi.encodeWithSignature("baseAccrualScale()"),
            abi.encodeWithSignature("baseTrackingAccrued(address)", accounts[block.chainid][comet][0])
        ];
        for (uint256 i; i < removed.length; ++i) {
            (success,) = comet.staticcall(removed[i]);
            assertFalse(success, string.concat("removed getter ", vm.toString(i), " of ", vm.toString(comet)));
        }
    }

    function assertAccrualState(address comet, AccrualState memory upgraded, AccrualState memory live) internal {
        string memory market = vm.toString(comet);
        MarketState memory before = abi.decode(liveStates[comet], (MarketState));
        if (!hasBorrows(before)) {
            // With nothing borrowed the release charges no borrow rate, so the borrow index stays where it was, while
            // the live Comet moves it. Nothing reads it until someone borrows
            assertEq(upgraded.totals[1], before.totals[1], string.concat("accrued baseBorrowIndex of ", market));
            live.totals[1] = before.totals[1];
        }
        assertEq(abi.encode(upgraded.totals), abi.encode(live.totals), string.concat("accrued totalsBasic of ", market));
        assertEq(upgraded.reserves, live.reserves, string.concat("accrued reserves of ", market));
        assertEq(upgraded.totalSupply, live.totalSupply, string.concat("accrued totalSupply of ", market));
        assertEq(upgraded.totalBorrow, live.totalBorrow, string.concat("accrued totalBorrow of ", market));
        assertEq(upgraded.balances, live.balances, string.concat("accrued balances of ", market));
        assertEq(upgraded.borrowBalances, live.borrowBalances, string.concat("accrued borrow balances of ", market));
    }

    function validateDeprecatedBytes(address comet) internal {
        assertEq(uint256(vm.load(comet, bytes32(TOTALS_SLOT))) >> 128, liveDeprecatedTotals[comet], "deprecated bytes of slot 0");
        address[] storage accountList = accounts[block.chainid][comet];
        for (uint256 i; i < accountList.length; ++i) {
            assertEq(deprecatedUserBytes(comet, accountList[i]), liveDeprecatedUser[comet][accountList[i]], vm.toString(accountList[i]));
        }
    }

    /// @dev Whether anything is borrowed from the market: totalBorrowBase is the fourth of the kept totalsBasic fields
    function hasBorrows(MarketState memory state) internal pure returns (bool) {
        return state.totals[3] != 0;
    }

    /// @dev baseTrackingIndex and baseTrackingAccrued, offsets 13-28 of a UserBasic
    function deprecatedUserBytes(address comet, address account) internal view returns (uint256) {
        return uint256(vm.load(comet, keccak256(abi.encode(account, USER_BASIC_SLOT)))) >> 104 & type(uint128).max;
    }

    /// @dev First slot of a market's Configuration, the same in V1 and the final layout
    function configurationSlotOf(address comet) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(comet, CONFIGURATOR_PARAMS_SLOT)));
    }

    function validateAssetConfigs(address comet) internal {
        CometConfigurationIntermediate.AssetConfig[] storage expected = expectedAssetConfigs[comet];
        Configurator.AssetConfig[] memory actual = configurator.getAssetConfigs(comet);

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

    function assertAssetInfo(IAssetListStructs.AssetInfo memory info, CometConfigurationIntermediate.AssetConfig storage expected, uint256 i) internal {
        assertEq(info.offset, i);
        assertEq(info.asset, expected.asset);
        assertEq(info.priceFeed, expected.priceFeed);
        assertEq(info.scale, 10 ** expected.decimals);
        assertEq(info.borrowCollateralFactor, expected.borrowCollateralFactor);
        assertEq(info.liquidateCollateralFactor, expected.liquidateCollateralFactor);
        assertEq(info.liquidationFactor, expected.liquidationFactor);
        assertEq(info.supplyCap, expected.supplyCap);
    }

    /// @dev The proxy admin of a live proxy, read from its EIP-1967 admin slot
    function adminOf(address proxyAddress) internal view returns (CometProxyAdmin) {
        return CometProxyAdmin(address(uint160(uint256(vm.load(proxyAddress, ADMIN_SLOT)))));
    }
}
