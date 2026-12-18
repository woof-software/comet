// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.15;

import { CometInterface } from "@comet-contracts/CometInterface.sol";
import { IAssetListStructs } from "@comet-contracts/interfaces/assetList/IAssetListStructs.sol";

import { FaucetToken } from "../../helpers/ProtocolFixture.sol";
import { LiquidationFuzzBase } from "./LiquidationFuzzBase.sol";
import { LiquidationMath } from "../../helpers/LiquidationMath.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

/**
 * @title Account state after liquidation
 * @notice What the absorb leaves behind: whether the debt is healthy again, and whether a shortfall
 *         reached reserves only when it had to. Health and value are read from balances and price
 *         feeds, never from the liquidation code, so the code is not compared against itself.
 *
 *         Each test builds its own position end to end. The repetition is deliberate: a position is
 *         the thing under test, and a shared builder hides the very bounds a reader has to check.
 */
contract AccountStateFuzzTest is LiquidationFuzzBase {
    using LiquidationMath for CometInterface;

    /// Base liquidity, comfortably above the largest borrow the bounds below allow.
    uint256 internal constant BASE_LIQUIDITY = 1e18;

    function setUp() public {
        prepareFixture();

        // Partial liquidation starts disabled
        vm.prank(pauseGuardian);
        comet.enablePartialLiquidation(true);

        baseToken.allocateTo(baseSupplier, BASE_LIQUIDITY);
        vm.startPrank(baseSupplier);
        baseToken.approve(address(comet), type(uint256).max);
        comet.supply(address(baseToken), BASE_LIQUIDITY);
        vm.stopPrank();
    }

    function _boundSupplyAndMaxBorrow(IAssetListStructs.AssetInfo memory info, uint256 supplySeed)
        internal view
        returns (uint256 supply, uint256 maxBorrow)
    {
        uint256 scale = info.scale;
        supply = bound(supplySeed, scale / 1000, Math.min(1_000_000 * scale, info.supplyCap));

        maxBorrow = supply * comet.getPrice(info.priceFeed) / scale;
        maxBorrow = maxBorrow * info.borrowCollateralFactor / FACTOR_SCALE;
        maxBorrow = maxBorrow * comet.baseScale() / comet.getPrice(comet.baseTokenPriceFeed());
    }

    function _supplyAndBorrow(uint8 index, uint256 supply, uint256 borrow) internal {
        FaucetToken collateral = collaterals[index];
        collateral.allocateTo(borrower, supply);

        vm.startPrank(borrower);
        collateral.approve(address(comet), supply);
        comet.supply(address(collateral), supply);
        comet.withdraw(address(baseToken), borrow);
        vm.stopPrank();
    }

    /// @notice After the absorb the account either owes nothing, or its debt is healthy again. There is
    ///         no state in between: a leftover debt still under target means the seizure stopped short.
    function testFuzz_healthAfterLiquidation(
        uint256 supplySeed,
        uint256 borrowSeed,
        uint256 priceSeed
    ) public {
        uint256 exercised;

        for (uint8 i; i < comet.numAssets(); ++i) {
            IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(i);
            uint256 scale = info.scale;
            (uint256 supply, uint256 maxBorrow) = _boundSupplyAndMaxBorrow(info, supplySeed);
            // Clear of the minimum: at or under it the plan closes the debt outright and there is no
            // partial seizure to say anything about.
            if (maxBorrow < comet.baseBorrowMin() * 4) continue;

            uint256 borrow = bound(borrowSeed, comet.baseBorrowMin() * 2, maxBorrow);

            uint256 boundary = borrow * comet.getPrice(comet.baseTokenPriceFeed()) / comet.baseScale();
            boundary = boundary * FACTOR_SCALE / info.liquidationFactor * scale / supply;
            uint256 liquidatableAt = borrow * comet.getPrice(comet.baseTokenPriceFeed()) / comet.baseScale();
            liquidatableAt = liquidatableAt * FACTOR_SCALE / info.liquidateCollateralFactor * scale / supply;
            if (boundary * 101 / 100 >= liquidatableAt * 99 / 100) continue;

            uint256 collateralPrice = bound(priceSeed, boundary * 101 / 100, liquidatableAt * 99 / 100);

            uint256 snapshot = vm.snapshotState();

            _supplyAndBorrow(i, supply, borrow);

            collateralPriceFeeds[i].setRoundData(0, int256(collateralPrice), 0, 0, 0);
            assertTrue(comet.isLiquidatable(borrower), "the position built is not liquidatable");

            address[] memory accounts = new address[](1);
            accounts[0] = borrower;
            vm.prank(liquidator);
            comet.absorb(liquidator, accounts);

            uint256 debt = comet.borrowBalanceOf(borrower);
            uint256 health = comet.healthFactor(borrower);

            assertTrue(debt == 0 || health >= TARGET_HF, "debt remains and health is below target");
            ++exercised;

            vm.revertToState(snapshot);
        }
        assertGt(exercised, 0, "no position was liquidatable, the property was never exercised");
    }

    /// @notice Minimum debt - debt = 0 || debt >= baseBorrowMin
    /// @dev Liquidation never leaves a debt smaller than the market's minimum borrow.
    function testFuzz_minimumDebtAfterLiquidation(uint256 supplySeed, uint8 targetDebtSeed, uint256 priceSeed) public {
        uint256 liquidated;
        uint256 minDebt = comet.baseBorrowMin();

        // Either side of the minimum: a hair under, exactly on, a hair over, and clear of it.
        uint256 choice = bound(targetDebtSeed, 0, 3);
        uint256 targetDebt;
        if (choice == 0) targetDebt = minDebt - 1;
        else if (choice == 1) targetDebt = minDebt;
        else if (choice == 2) targetDebt = minDebt + 1;
        else targetDebt = 2 * minDebt;

        for (uint8 i; i < comet.numAssets(); ++i) {
            IAssetListStructs.AssetInfo memory assetInfo = comet.getAssetInfo(i);

            // Comet refuses to open a borrow below the minimum, so a position that has to end up
            // under it is opened at the minimum and repaid down. Repayments have no minimum, which
            // is what lets a position sit there at all.
            uint256 opening = Math.max(targetDebt, minDebt);

            (bool ok, Position memory p) = _boundPositionAtDebt(i, supplySeed, opening, priceSeed);
            if (!ok) continue;

            // Measured against the debt the position ends with. Drawn against the opening it could
            // land where the larger debt is liquidatable and the target is not.
            p.dropCeiling = _dropCeiling(assetInfo, p.amounts[i], targetDebt, assetInfo.liquidateCollateralFactor);
            if (p.dropCeiling == 0) continue;

            p.dropPpb = bound(priceSeed, _minDropPpb(p.amounts), p.dropCeiling);

            uint256 snapshot = vm.snapshotState();

            // Partial mode is what can stop mid-way and leave a remainder, so it stays on.
            _baseScenario(p, true);

            if (comet.borrowBalanceOf(borrower) > targetDebt) {
                uint256 repayment = comet.borrowBalanceOf(borrower) - targetDebt;
                baseToken.allocateTo(borrower, repayment);

                vm.startPrank(borrower);
                baseToken.approve(address(comet), repayment);
                comet.supply(address(baseToken), repayment);
                vm.stopPrank();
            }
            assertEq(comet.borrowBalanceOf(borrower), targetDebt, "the position was not brought to the target debt");

            // The repayment moved the debt after the scenario checked it, so the state the absorb
            // actually sees is checked again rather than taken on trust.
            assertTrue(comet.isLiquidatable(borrower), "the position built is not liquidatable");

            _absorb();

            uint256 debt = comet.borrowBalanceOf(borrower);

            assertTrue(debt == 0 || debt >= minDebt, "debt != 0 and debt < baseBorrowMin");
            ++liquidated;

            vm.revertToState(snapshot);
        }
        assertGt(liquidated, 0, "no position was liquidatable, the invariant was never exercised");
    }

    /// @notice The borrower does not become a supplier - principal <= 0
    /// @dev The seizure cannot spill over in the borrower's favour.
    function testFuzz_borrowerDoesNotBecomeSupplier(uint256 supplySeed, uint256 borrowSeed, uint256 priceSeed) public {
        uint256 liquidated;

        for (uint8 i; i < comet.numAssets(); ++i) {
            IAssetListStructs.AssetInfo memory assetInfo = comet.getAssetInfo(i);

            // A third of the capacity, and only a moderate fall: the collateral has to stay abundant
            // against the debt, which is the only condition under which a seizure can overshoot.
            (bool ok, Position memory p) =
                _boundPosition(i, supplySeed, borrowSeed, priceSeed, 3, assetInfo.liquidateCollateralFactor);
            if (!ok) continue;

            p.dropPpb = bound(priceSeed, p.dropCeiling / 2, p.dropCeiling);

            uint256 snapshot = vm.snapshotState();

            // Full liquidation, so the whole seizure lands in one go.
            _baseScenario(p, false);
            _absorb();

            // Comet exposes `userBasic` as its storage getter, so the struct arrives flattened.
            (int104 principal,,,,) = comet.userBasic(borrower);

            assertLe(principal, 0, "the borrower holds a positive base balance after the absorb");
            ++liquidated;

            vm.revertToState(snapshot);
        }
        assertGt(liquidated, 0, "no position was liquidatable, the invariant was never exercised");
    }

    /// @notice The debt does not grow - debt after < debt before
    /// @dev Liquidation reduces the debt, never increases it.
    function testFuzz_debtDoesNotGrow(
        uint256 supplySeed,
        uint256 borrowSeed,
        uint256 priceSeed,
        bool partialEnabled
    ) public {
        uint256 liquidated;

        for (uint8 i; i < comet.numAssets(); ++i) {
            (bool ok, Position memory p) = _boundPosition(i, supplySeed, borrowSeed, priceSeed);
            if (!ok) continue;

            uint256 snapshot = vm.snapshotState();

            _baseScenario(p, partialEnabled);

            uint256 borrowIndexBefore = comet.totalsBasic().baseBorrowIndex;
            uint256 debtBefore = comet.borrowBalanceOf(borrower);

            _absorb();

            // No clock moves here, so no interest is blended into the difference below. Asserted
            // rather than assumed: a later edit that warps time would make accrual part of it.
            assertEq(comet.totalsBasic().baseBorrowIndex, borrowIndexBefore, "interest accrued across the absorb");

            assertLt(comet.borrowBalanceOf(borrower), debtBefore, "the debt did not shrink");
            ++liquidated;

            vm.revertToState(snapshot);
        }
        assertGt(liquidated, 0, "no position was liquidatable, the invariant was never exercised");
    }

    /// @notice Non-partial mode closes the debt in full - partial off → debt = 0
    /// @dev The fall runs the whole way down, so the range holds positions the collateral still
    ///      covers and positions it no longer does. Both must end at zero.
    function testFuzz_nonPartialModeClosesDebtInFull(uint256 supplySeed, uint256 borrowSeed, uint256 priceSeed) public {
        uint256 liquidated;

        for (uint8 i; i < comet.numAssets(); ++i) {
            (bool ok, Position memory p) = _boundPosition(i, supplySeed, borrowSeed, priceSeed);
            if (!ok) continue;

            uint256 snapshot = vm.snapshotState();

            _baseScenario(p, false);
            _absorb();

            assertEq(comet.borrowBalanceOf(borrower), 0, "the debt survived a non-partial liquidation");
            ++liquidated;

            vm.revertToState(snapshot);
        }
        assertGt(liquidated, 0, "no position was liquidatable, the invariant was never exercised");
    }

    /// @notice A shortfall goes to reserves only once the account holds nothing that counts towards the
    ///         liquidation threshold. Writing one off while such collateral remains hands the loss to
    ///         the protocol and leaves the borrower the rest.
    function testFuzz_badDebtOnlyAtZeroCollateralization(
        uint256 supplySeed,
        uint256 borrowSeed,
        uint256 priceSeed
    ) public {
        uint256 exercised;

        for (uint8 i; i < comet.numAssets(); ++i) {
            IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(i);
            uint256 scale = info.scale;
            (uint256 supply, uint256 maxBorrow) = _boundSupplyAndMaxBorrow(info, supplySeed);
            if (maxBorrow < comet.baseBorrowMin()) continue;

            uint256 borrow = bound(borrowSeed, comet.baseBorrowMin(), maxBorrow);

            // Below the liquidation-factor boundary even seizing every unit falls short, which is the
            // only state a write-off is meant for.
            uint256 badDebtAt = borrow * comet.getPrice(comet.baseTokenPriceFeed()) / comet.baseScale();
            badDebtAt = badDebtAt * FACTOR_SCALE / info.liquidationFactor * scale / supply;
            if (badDebtAt < 100) continue;

            uint256 collateralPrice = bound(priceSeed, 1, badDebtAt * 99 / 100);

            uint256 snapshot = vm.snapshotState();

            _supplyAndBorrow(i, supply, borrow);

            collateralPriceFeeds[i].setRoundData(0, int256(collateralPrice), 0, 0, 0);
            if (!comet.isLiquidatable(borrower)) {
                vm.revertToState(snapshot);
                continue;
            }

            uint256 debtValueBefore = comet.borrowBalanceOf(borrower)
                * comet.getPrice(comet.baseTokenPriceFeed()) / comet.baseScale();

            address[] memory accounts = new address[](1);
            accounts[0] = borrower;
            vm.prank(liquidator);
            comet.absorb(liquidator, accounts);

            // What the seizure actually paid down, at the discount the protocol takes collateral at.
            uint256 paid = (supply - comet.collateralBalanceOf(borrower, info.asset)) * collateralPrice
                * info.liquidationFactor / (uint256(info.scale) * FACTOR_SCALE);

            // A debt cleared for less than it was worth is a debt partly written off. Where the
            // seizure covered it there is nothing to write off and the property has no claim.
            if (comet.borrowBalanceOf(borrower) != 0 || paid >= debtValueBefore) {
                vm.revertToState(snapshot);
                continue;
            }

            uint256 collateralization = comet.weightedCollateral(borrower);

            assertEq(collateralization, 0, "a debt was written off while the account still had collateralization");
            ++exercised;

            vm.revertToState(snapshot);
        }
        assertGt(exercised, 0, "nothing was written off, the property was never exercised");
    }

    /**
     * @notice When the collateral is worth more than the debt at the liquidation factor, the absorb
     *         closes the debt with collateral and leaves reserves alone. Seizing everything and
     *         writing off a remainder here would hand a loss to the protocol that the position covers.
     */
    function testFuzz_coveredDebtClosesWithoutWriteOff(uint256 supplySeed, uint256 priceSeed) public {
        uint256 exercised;
        uint256 minDebt = comet.baseBorrowMin();

        for (uint8 i; i < comet.numAssets(); ++i) {
            IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(i);
            uint256 scale = info.scale;
            (uint256 supply, uint256 maxBorrow) = _boundSupplyAndMaxBorrow(info, supplySeed);
            if (maxBorrow < minDebt) continue;

            uint256 boundary = minDebt * comet.getPrice(comet.baseTokenPriceFeed()) / comet.baseScale();
            boundary = boundary * FACTOR_SCALE / info.liquidationFactor * scale / supply;
            uint256 liquidatableAt = minDebt * comet.getPrice(comet.baseTokenPriceFeed()) / comet.baseScale();
            liquidatableAt = liquidatableAt * FACTOR_SCALE / info.liquidateCollateralFactor * scale / supply;
            if (boundary * 101 / 100 >= liquidatableAt * 99 / 100) continue;

            uint256 collateralPrice = bound(priceSeed, boundary * 101 / 100, liquidatableAt * 99 / 100);

            uint256 snapshot = vm.snapshotState();

            _supplyAndBorrow(i, supply, minDebt);

            collateralPriceFeeds[i].setRoundData(0, int256(collateralPrice), 0, 0, 0);
            if (!comet.isLiquidatable(borrower)) {
                vm.revertToState(snapshot);
                continue;
            }

            address[] memory accounts = new address[](1);
            accounts[0] = borrower;
            vm.prank(liquidator);
            comet.absorb(liquidator, accounts);

            uint256 left = comet.collateralBalanceOf(borrower, info.asset);
            uint256 debt = comet.borrowBalanceOf(borrower);

            assertEq(debt, 0, "a debt the collateral covers survived the absorb");
            assertGt(left, 0, "the whole balance was taken for a debt it more than covers");
            ++exercised;

            vm.revertToState(snapshot);
        }
        assertGt(exercised, 0, "no covered position was built, the property was never exercised");
    }

    /*//////////////////////////////////////////////////////////////
                          BOUNDS AND SCENARIO
    //////////////////////////////////////////////////////////////*/

    /// @notice The draw as most of the invariants want it: the whole capacity in range, measured
    ///         against the factor a liquidation is judged by.
    function _boundPosition(uint8 index, uint256 supplySeed, uint256 borrowSeed, uint256 dropSeed)
        internal
        view
        returns (bool, Position memory)
    {
        return _boundPosition(
            index, supplySeed, borrowSeed, dropSeed, 1, comet.getAssetInfo(index).liquidateCollateralFactor
        );
    }

    /**
     * @notice Draws a position on one collateral: the deposit, the debt, and a fall that leaves it
     *         liquidatable.
     * @dev `amounts` holds the deposit at this asset's index and zeros elsewhere, so the shared
     *      scenario can treat a single collateral as a set of one.
     * @param borrowDivisor Cuts the debt ceiling by this factor, for the invariant that needs the
     *        collateral abundant against the debt. One leaves the whole capacity in range.
     * @param boundaryFactor What the fall is measured against: the liquidate collateral factor for
     *        the point the account turns liquidatable, the liquidation factor for the deeper point
     *        where seizing everything still falls short.
     * @return ok False where this asset cannot carry a position, so the caller skips it and keeps
     *         the rest of the enumeration. A `vm.assume` here would throw away the other assets too.
     */
    function _boundPosition(
        uint8 index,
        uint256 supplySeed,
        uint256 borrowSeed,
        uint256 dropSeed,
        uint256 borrowDivisor,
        uint64 boundaryFactor
    ) internal view returns (bool ok, Position memory p) {
        IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(index);

        // One collateral carries the whole position, so it alone has to reach the market's minimum
        // borrow - and where the draw uses only a share of its capacity, that many times over.
        uint256 floor = Math.max(uint256(info.scale) / 1000, _supplyForDebt(info, comet.baseBorrowMin() * borrowDivisor));
        uint256 ceiling = _supplyCeiling(info);
        if (ceiling < floor) return (false, p);

        p.amounts = new uint256[](comet.numAssets());
        p.amounts[index] = bound(supplySeed, floor, ceiling);

        uint256 maxBorrow = _maxBorrow(info, p.amounts[index]) / borrowDivisor;
        if (maxBorrow < comet.baseBorrowMin()) return (false, p); // the flooring left it a shade short

        // A debt small enough against its collateral needs a fall finer than one unit of
        // `DROP_SCALE`, which cannot be expressed. The floor is the debt whose fall is exactly a
        // hundred units, found by scaling: the fall moves with the debt, so the ratio at full
        // capacity carries straight over.
        uint256 topDrop = _maxDropPpb(info, p.amounts[index], maxBorrow, boundaryFactor);
        if (topDrop < 100) return (false, p);

        p.borrow = bound(borrowSeed, Math.max(comet.baseBorrowMin(), maxBorrow * 100 / topDrop), maxBorrow);

        p.dropCeiling = _dropCeiling(info, p.amounts[index], p.borrow, boundaryFactor);
        if (p.dropCeiling == 0) return (false, p);

        p.dropPpb = bound(dropSeed, _minDropPpb(p.amounts), p.dropCeiling);
        ok = true;
    }

    /// @notice The same draw for a debt the test names rather than one it draws.
    /// @dev The deposit is drawn around the debt, not the other way round: a debt pinned at the
    ///      market's minimum against a freely drawn deposit is a rounding error's worth of the
    ///      capacity, and needs a fall finer than the scenario can apply. The band tops out where
    ///      that fall is still a hundred units of `DROP_SCALE`.
    function _boundPositionAtDebt(uint8 index, uint256 supplySeed, uint256 debt, uint256 dropSeed)
        internal
        view
        returns (bool ok, Position memory p)
    {
        IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(index);

        uint256 floor = _supplyForDebt(info, debt);
        uint256 topDrop = _maxDropPpb(info, floor, debt, info.liquidateCollateralFactor);
        if (topDrop < 100) return (false, p);

        uint256 ceiling = Math.min(_supplyCeiling(info), floor * topDrop / 100);
        if (ceiling < floor) return (false, p);

        p.amounts = new uint256[](comet.numAssets());
        p.amounts[index] = bound(supplySeed, floor, ceiling);

        // Comet weighs the deposit in two divisions where `_maxBorrow` uses three, so the inversion
        // is checked against the figure that actually gates the withdrawal.
        if (_maxBorrow(info, p.amounts[index]) < debt) return (false, p);

        p.borrow = debt;

        p.dropCeiling = _dropCeiling(info, p.amounts[index], debt, info.liquidateCollateralFactor);
        if (p.dropCeiling == 0) return (false, p);

        p.dropPpb = bound(dropSeed, _minDropPpb(p.amounts), p.dropCeiling);
        ok = true;
    }

    function _maxBorrow(IAssetListStructs.AssetInfo memory info, uint256 supply) internal view returns (uint256 maxBorrow) {
        maxBorrow = supply * comet.getPrice(info.priceFeed) / uint256(info.scale);
        maxBorrow = maxBorrow * info.borrowCollateralFactor / FACTOR_SCALE;
        maxBorrow = maxBorrow * comet.baseScale() / comet.getPrice(comet.baseTokenPriceFeed());
    }

    /// @notice The top of the drawable fall.
    /// @dev Prices floor on the way into the feed, so a percent of clearance is kept; the boundary
    ///      itself belongs to its own invariant. Zero when that leaves nothing to draw from.
    function _dropCeiling(IAssetListStructs.AssetInfo memory info, uint256 supply, uint256 debt, uint64 factor)
        internal
        view
        returns (uint256)
    {
        uint256 maxDrop = _maxDropPpb(info, supply, debt, factor);

        return maxDrop < 100 ? 0 : maxDrop * 99 / 100;
    }

    /// @notice How far the price may fall, in parts of `DROP_SCALE`, before the deposit weighted by
    ///         `factor` stops covering the debt.
    function _maxDropPpb(IAssetListStructs.AssetInfo memory info, uint256 supply, uint256 debt, uint64 factor)
        internal
        view
        returns (uint256)
    {
        uint256 boundary = debt * comet.getPrice(comet.baseTokenPriceFeed()) / comet.baseScale();
        boundary = boundary * FACTOR_SCALE / uint256(factor);
        boundary = boundary * uint256(info.scale) / supply;

        return boundary * DROP_SCALE / comet.getPrice(info.priceFeed);
    }
}
