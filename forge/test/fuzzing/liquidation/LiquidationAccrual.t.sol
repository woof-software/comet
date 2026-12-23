// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.15;

import { CometConfiguration } from "@comet-contracts/CometConfiguration.sol";
import { Deployable } from "@comet-contracts/CometProxyAdmin.sol";
import { ICometData } from "@comet-contracts/interfaces/ICometData.sol";
import { IAssetListStructs } from "@comet-contracts/interfaces/assetList/IAssetListStructs.sol";

import { LiquidationFuzzBase } from "./LiquidationFuzzBase.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

/**
 * @title Accrual and time
 * @notice That a liquidation accrues interest, reads the accrued debt, and never walks an index back.
 * @dev The one group with non-zero rates, and the only one that moves the clock. Each test sizes the
 *      base pool itself, so it does not take the fixture's seeded market: utilization is what places
 *      the rate, and a pre-filled pool would pin it near zero.
 */
contract LiquidationAccrualFuzzTest is LiquidationFuzzBase {
    function setUp() public {
        prepareFixture();
    }

    /// @dev Reward tracking off: with a small pool and a long elapsed its per-unit index overflows a
    ///      uint64, which has nothing to do with interest accrual. Rates stay as the fixture ships them.
    function buildCometConfiguration()
        internal
        view
        override
        returns (CometConfiguration.Configuration memory config)
    {
        config = super.buildCometConfiguration();

        config.baseTrackingSupplySpeed = 0;
        config.baseTrackingBorrowSpeed = 0;
    }

    /// @notice Accrual always happens - lastAccrualTime = block.timestamp
    /// @dev No conditional "too little time" skip may leave the clock behind, so zero and one second
    ///      are drawn on purpose alongside the longer intervals.
    /// @param elapsedSeed how long passes before the call; 0 and 1 second are guaranteed to occur.
    /// @param utilizationSeed where to put utilization, spanning the rate kink.
    function testFuzz_accrualAlwaysHappens(
        uint256 supplyAmount,
        uint256 borrowAmount,
        uint256 priceSeed,
        uint256 elapsedSeed,
        uint256 utilizationSeed
    ) public {
        uint256 exercised;

        // Elapsed spans zero to a year, with zero and one second guaranteed to appear among the values.
        uint256 elapsed;
        {
            uint256 pick = elapsedSeed % 4;
            if (pick == 0) elapsed = 0;
            else if (pick == 1) elapsed = 1;
            else elapsed = bound(elapsedSeed, 2, 365 days);
        }

        // Target utilization in bps, spanning the 80% borrow kink so both rate slopes are exercised.
        uint256 targetUtilBps = bound(utilizationSeed, 100, 9_900);
        IAssetListStructs.AssetInfo memory assetInfo;

        for (uint8 i; i < comet.numAssets(); ++i) {
            assetInfo = comet.getAssetInfo(i);

            // One collateral carries the whole position, so it alone has to reach the minimum borrow.
            uint256 supply = bound(
                supplyAmount,
                Math.max(uint256(assetInfo.scale) / 1000, _supplyForDebt(assetInfo, comet.baseBorrowMin())),
                _supplyCeiling(assetInfo)
            );

            uint256 maxBorrow = supply * comet.getPrice(assetInfo.priceFeed) / uint256(assetInfo.scale);
            maxBorrow = maxBorrow * assetInfo.borrowCollateralFactor / FACTOR_SCALE;
            maxBorrow = maxBorrow * comet.baseScale() / comet.getPrice(address(basePriceFeed));
            if (maxBorrow < comet.baseBorrowMin()) continue;

            uint256 borrow = bound(borrowAmount, comet.baseBorrowMin(), maxBorrow);

            uint256 snapshot = vm.snapshotState();

            // Utilization is placed by sizing the pool rather than by a second borrower: supply caps
            // hold one account's borrow far below the pool, so it could never reach the kink.
            _supplyBase(borrow * 10_000 / targetUtilBps);
            _openPosition(i, supply, borrow);

            // Taken before the warp: the gate reads the stored debt, so the fall has to be measured
            // against that same figure.
            uint256 thresholdPrice = _firstHealthyPrice(assetInfo);
            if (thresholdPrice < 2) {
                vm.revertToState(snapshot);
                continue;
            }

            vm.warp(block.timestamp + elapsed);

            collateralPriceFeeds[i].setRoundData(0, int256(bound(priceSeed, 1, thresholdPrice * 99 / 100)), 0, 0, 0);

            if (!comet.isLiquidatable(borrower)) {
                vm.revertToState(snapshot);
                continue;
            }

            _absorb();

            assertEq(
                comet.totalsBasic().lastAccrualTime,
                uint40(block.timestamp),
                "the absorb did not accrue to the current time"
            );
            ++exercised;

            vm.revertToState(snapshot);
        }
        assertGt(exercised, 0, "the invariant was never exercised");
    }

    /// @notice Liquidation looks at the current debt - absorb == absorb after accrueAccount
    /// @dev No price moves here: the position has to go underwater on interest alone. An absorb that
    ///      valued the stored, unaccrued debt would refuse the account or seize for a smaller debt, so
    ///      an explicit accrual beforehand must change nothing.
    function testFuzz_liquidationUsesCurrentDebt(
        uint256 supplyAmount,
        uint256 borrowAmount,
        uint256 elapsedSeed
    ) public {
        uint256 exercised;

        // At the fixture's rate (~0.65/yr at full utilization) interest needs months to carry a debt
        // over the liquidate line, so the interval starts at half a year rather than at an hour.
        uint256 elapsed = bound(elapsedSeed, 180 days, 365 days);
        IAssetListStructs.AssetInfo memory assetInfo;

        for (uint8 i; i < comet.numAssets(); ++i) {
            assetInfo = comet.getAssetInfo(i);

            // One collateral carries the whole position, so it alone has to reach the minimum borrow.
            uint256 supply = bound(
                supplyAmount,
                Math.max(uint256(assetInfo.scale) / 1000, _supplyForDebt(assetInfo, comet.baseBorrowMin())),
                _supplyCeiling(assetInfo)
            );

            uint256 maxBorrow = supply * comet.getPrice(assetInfo.priceFeed) / uint256(assetInfo.scale);
            maxBorrow = maxBorrow * assetInfo.borrowCollateralFactor / FACTOR_SCALE;
            maxBorrow = maxBorrow * comet.baseScale() / comet.getPrice(address(basePriceFeed));
            if (maxBorrow < comet.baseBorrowMin()) continue;

            // Near the top of the capacity, so interest alone can carry it over the line. Clamped to
            // the minimum: 95% of a maxBorrow that barely clears it would fall under and be rejected.
            uint256 borrow = bound(borrowAmount, Math.max(maxBorrow * 95 / 100, comet.baseBorrowMin()), maxBorrow);

            uint256 snapshot = vm.snapshotState();

            // Near-full utilization for the fastest accrual the rate model allows.
            _supplyBase(borrow * 100 / 99);
            _openPosition(i, supply, borrow);

            vm.warp(block.timestamp + elapsed);

            // The views read the stored index, so interest stays invisible to them until it is
            // written back. Probed on a copy, so the absorb below still meets the unaccrued state.
            uint256 unaccrued = vm.snapshotState();
            comet.accrueAccount(borrower);
            bool liquidatable = comet.isLiquidatable(borrower);
            vm.revertToState(unaccrued);

            if (!liquidatable) {
                vm.revertToState(snapshot);
                continue;
            }

            _absorb();
            uint256 debtA = comet.borrowBalanceOf(borrower);
            uint256 collateralA = comet.collateralBalanceOf(borrower, assetInfo.asset);
            vm.revertToState(unaccrued);

            comet.accrueAccount(borrower);
            _absorb();

            assertEq(comet.borrowBalanceOf(borrower), debtA, "the debt left changed with an explicit accrual");
            assertEq(
                comet.collateralBalanceOf(borrower, assetInfo.asset),
                collateralA,
                "the seized collateral changed with an explicit accrual"
            );
            ++exercised;

            vm.revertToState(snapshot);
        }
        assertGt(exercised, 0, "the invariant was never exercised");
    }

    /// @notice Indexes never decrease - index after >= index before
    /// @dev An index moving backwards would mean accrued interest disappeared. Both regimes have to
    ///      satisfy it: with zero rates the indexes stay put, with the default they grow.
    /// @param rateKind 0 zero rates via a redeploy, 1 the non-zero default.
    function testFuzz_indexesNeverDecrease(
        uint256 supplyAmount,
        uint256 borrowAmount,
        uint256 priceSeed,
        uint256 elapsedSeed,
        uint8 rateKind
    ) public {
        if (bound(rateKind, 0, 1) == 0) _switchToZeroRates();

        uint256 exercised;
        uint256 elapsed = bound(elapsedSeed, 0, 365 days);
        IAssetListStructs.AssetInfo memory assetInfo;

        for (uint8 i; i < comet.numAssets(); ++i) {
            assetInfo = comet.getAssetInfo(i);

            // One collateral carries the whole position, so it alone has to reach the minimum borrow.
            uint256 supply = bound(
                supplyAmount,
                Math.max(uint256(assetInfo.scale) / 1000, _supplyForDebt(assetInfo, comet.baseBorrowMin())),
                _supplyCeiling(assetInfo)
            );

            uint256 maxBorrow = supply * comet.getPrice(assetInfo.priceFeed) / uint256(assetInfo.scale);
            maxBorrow = maxBorrow * assetInfo.borrowCollateralFactor / FACTOR_SCALE;
            maxBorrow = maxBorrow * comet.baseScale() / comet.getPrice(address(basePriceFeed));
            if (maxBorrow < comet.baseBorrowMin()) continue;

            uint256 borrow = bound(borrowAmount, comet.baseBorrowMin(), maxBorrow);

            uint256 snapshot = vm.snapshotState();

            _supplyBase(borrow * 2);
            _openPosition(i, supply, borrow);

            // Taken before the warp: the gate reads the stored debt either way.
            uint256 thresholdPrice = _firstHealthyPrice(assetInfo);
            if (thresholdPrice < 2) {
                vm.revertToState(snapshot);
                continue;
            }

            vm.warp(block.timestamp + elapsed);

            collateralPriceFeeds[i].setRoundData(0, int256(bound(priceSeed, 1, thresholdPrice * 99 / 100)), 0, 0, 0);

            if (!comet.isLiquidatable(borrower)) {
                vm.revertToState(snapshot);
                continue;
            }

            uint64 supplyIndexBefore = comet.totalsBasic().baseSupplyIndex;
            uint64 borrowIndexBefore = comet.totalsBasic().baseBorrowIndex;

            _absorb();

            ICometData.TotalsBasic memory totals = comet.totalsBasic();
            assertGe(totals.baseSupplyIndex, supplyIndexBefore, "the supply index moved backwards across the absorb");
            assertGe(totals.baseBorrowIndex, borrowIndexBefore, "the borrow index moved backwards across the absorb");
            ++exercised;

            vm.revertToState(snapshot);
        }
        assertGt(exercised, 0, "the invariant was never exercised");
    }

    /*//////////////////////////////////////////////////////////////
                                HELPERS
    //////////////////////////////////////////////////////////////*/

    /// @notice Redeploys the market implementation with zeroed interest rates.
    /// @dev Rates are constructor immutables, so changing them means a new implementation. Storage
    ///      survives the upgrade; only the immutables change.
    function _switchToZeroRates() internal {
        vm.startPrank(timelock);
        configurator.setSupplyPerYearInterestRateBase(address(cometProxy), 0);
        configurator.setSupplyPerYearInterestRateSlopeLow(address(cometProxy), 0);
        configurator.setSupplyPerYearInterestRateSlopeHigh(address(cometProxy), 0);
        configurator.setBorrowPerYearInterestRateBase(address(cometProxy), 0);
        configurator.setBorrowPerYearInterestRateSlopeLow(address(cometProxy), 0);
        configurator.setBorrowPerYearInterestRateSlopeHigh(address(cometProxy), 0);
        proxyAdmin.deployAndUpgradeTo(Deployable(address(configuratorProxy)), cometProxy);
        vm.stopPrank();
    }

    /// @notice Funds the pool. Sized per test, because utilization is what places the rate.
    function _supplyBase(uint256 amount) internal {
        baseToken.allocateTo(baseSupplier, amount);
        vm.startPrank(baseSupplier);
        baseToken.approve(address(comet), amount);
        comet.supply(address(baseToken), amount);
        vm.stopPrank();
    }

    function _openPosition(uint8 i, uint256 supply, uint256 borrow) internal {
        collaterals[i].allocateTo(borrower, supply);
        vm.startPrank(borrower);
        collaterals[i].approve(address(comet), supply);
        comet.supply(address(collaterals[i]), supply);
        comet.withdraw(address(baseToken), borrow);
        vm.stopPrank();
    }

    /// @notice The smallest collateral price at which the borrower is no longer liquidatable.
    /// @dev Assumes a single supplied collateral, which every position here has.
    function _firstHealthyPrice(IAssetListStructs.AssetInfo memory assetInfo) internal view returns (uint256) {
        uint256 debtValue =
            comet.borrowBalanceOf(borrower) * comet.getPrice(address(basePriceFeed)) / comet.baseScale();
        uint256 collBalance = comet.collateralBalanceOf(borrower, assetInfo.asset);

        return Math.ceilDiv(
            debtValue * uint256(assetInfo.scale) * uint256(FACTOR_SCALE),
            collBalance * uint256(assetInfo.liquidateCollateralFactor)
        );
    }
}
