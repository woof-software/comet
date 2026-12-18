// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.15;

import { Vm } from "forge-std/Vm.sol";

import { IAssetListStructs } from "@comet-contracts/interfaces/assetList/IAssetListStructs.sol";

import { LiquidationFuzzBase } from "./LiquidationFuzzBase.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

/**
 * @title Seizure economics
 * @notice What was taken against what was written off, in value terms.
 * @dev The asset table is given scales nothing in production uses, because inconsistent rounding
 *      surfaces precisely there: a conversion that quietly assumes eighteen decimals lands on the
 *      right answer for a 6/8/18 table often enough to survive a whole suite. The mask is drawn
 *      freely but always reaches one of those odd assets.
 *
 *      Every claim here relates quantities inside a single call. None of them checks Comet against
 *      an independent model of what it should have taken.
 */
contract SeizureEconomicsFuzzTest is LiquidationFuzzBase {

    function setUp() public {
        prepareFixture();

        // Nudged off the round dollar: whole-dollar prices divide evenly by the six- and
        // eight-decimal scales, and a repricing that never leaves a remainder cannot tell a value
        // restated from the amount apart from one carried over mid-computation.
        uint8 numAssets = comet.numAssets();
        for (uint8 i; i < numAssets; ++i) {
            int256 price = int256(comet.getPrice(address(collateralPriceFeeds[i])));
            collateralPriceFeeds[i].setRoundData(0, price + int256(uint256(i)) * 2 + 1, 0, 0, 0);
        }
        seedMarketActivity();
    }

    /// @notice The fixture's table with two odd scales, and one asset the protocol will not seize.
    /// @dev Only the decimals move, so the pairs the other groups lean on all survive. The dead row
    ///      replaces one rather than joining, because the membership bitmap holds twenty-four and no
    ///      more, and it is priced far above everything else so a market that counted it would be
    ///      caught by how much it counted rather than by a rounding.
    function defaultAssets() internal pure override returns (AssetSpec[] memory specs) {
        specs = super.defaultAssets();

        specs[17].decimals = 7; // LDO, at $2
        specs[20].decimals = 12; // ARB, at $1

        //                                symbol  decimals      price   borrow  liquidate  liquidation
        specs[specs.length - 1] = AssetSpec("DEAD", 8, 1_000_000, 0, 0, 0);
    }

    /// @notice The seizure is minimal - a step less → the debt is not closed
    /// @dev Without this, a market that seized twice what it needed would satisfy every other claim
    ///      in the group. The real absorb is held against a replay a step short: every seizure before
    ///      the last is credited at its value truncated, as Comet credits a balance it takes whole,
    ///      and the last is shortened by the step.
    ///
    ///      Worked out rather than written into Comet, which offers no entry point to seize a chosen
    ///      amount. Partial mode is off: against a health target Comet overshoots by a margin of its
    ///      own, far larger than a single step, so minimality cannot be stated.
    function testFuzz_theSeizureIsMinimal(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 borrowAmount,
        uint256 dropSeed
    ) public {
        Position memory p = _boundPositionMask(_assetMask(maskSeed), supplySeed, borrowAmount, dropSeed, 0);

        uint256 badDebtDrop = _badDebtDrop(p);
        vm.assume(badDebtDrop <= p.dropCeiling); // no room between covering the debt and the threshold

        p.dropPpb = bound(dropSeed, badDebtDrop, p.dropCeiling);

        _baseScenario(p, false);

        uint256 debtBase = comet.borrowBalanceOf(borrower);
        uint256[] memory balancesBefore = _collateralBalances();

        // Held against a closure that actually happened, not one the bounds merely expect.
        _absorb();
        assertEq(comet.borrowBalanceOf(borrower), 0, "the seizure left a debt the bounds meant to close");

        uint256[] memory seized = _seizedAmounts(balancesBefore);

        uint8 last = type(uint8).max;
        for (uint8 i; i < seized.length; ++i) {
            if (seized[i] != 0) last = i;
        }

        IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(last);
        uint256 step = _smallestObservableStep(info);

        // A seizure smaller than the step is one the ledger could not tell apart anyway.
        vm.assume(seized[last] > step);

        assertGt(_debtLeftShort(seized, last, debtBase, step), 0, "a shorter seizure still closed the debt");
    }

    /// @notice Entry value matches the seized amount - wantedCollateralValue = seizedAmount × price / scale
    /// @dev Comet puts this value in `AbsorbCollateral`, so a stale one misreports every seizure
    ///      without changing a single balance. The whole fall range is drawn, because Comet reaches
    ///      this figure by three branches and each restates it in its own place.
    function testFuzz_entryValueMatchesTheSeizedAmount(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 borrowAmount,
        uint256 dropSeed,
        bool partialEnabled
    ) public {
        Position memory p = _boundPositionMask(_assetMask(maskSeed), supplySeed, borrowAmount, dropSeed, 0);
        _baseScenario(p, partialEnabled);

        vm.recordLogs();
        _absorb();
        (uint256[] memory amounts, uint256[] memory usdValues) = _absorbCollateralReports(vm.getRecordedLogs());

        uint256 withRemainder;

        for (uint8 i; i < amounts.length; ++i) {
            if (amounts[i] == 0) continue;

            IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(i);
            uint256 priced = amounts[i] * comet.getPrice(info.priceFeed);

            if (priced % uint256(info.scale) != 0) ++withRemainder;

            assertEq(
                usdValues[i],
                priced / uint256(info.scale),
                "the entry's declared value is not the repricing of the amount it seizes"
            );
        }

        // A seizure whose divisions all came out even would hold just as well against a stale value.
        vm.assume(withRemainder > 0);
    }

    /// @notice Non-seizable collateral provides no coverage - LF = 0 → contributes no coverage
    /// @dev Built so the two readings are far apart: the ordinary collateral falls below covering the
    ///      debt while the non-seizable deposit beside it is worth several times that debt. A market
    ///      that counted it would have no shortfall at all, so the outcomes differ by the whole
    ///      uncovered remainder rather than by a rounding.
    function testFuzz_nonSeizableCollateralProvidesNoCoverage(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 deadAmount,
        uint256 borrowAmount,
        uint256 dropSeed
    ) public {
        uint8 dead = _deadIndex();

        // The draw never sees the non-seizable asset, so the borrow, the fall and the prices that
        // move are all worked out over the ordinary collateral alone.
        uint256 mask = _assetMask(maskSeed) & ~(uint256(1) << dead);
        vm.assume(mask != 0); // a position standing on nothing but the non-seizable asset

        Position memory p = _boundPositionMask(mask, supplySeed, borrowAmount, dropSeed, 0);

        uint256 badDebtDrop = _badDebtDrop(p);
        vm.assume(badDebtDrop >= 100); // no room left below full exhaustion to drop the prices into

        p.dropPpb = bound(dropSeed, _minDropPpb(p.amounts), badDebtDrop * 99 / 100);

        // Supplied here rather than through the scenario, so it is on the books when the account is
        // absorbed but its price never moves. Worth more than the whole debt, or its being ignored would
        // prove nothing.
        IAssetListStructs.AssetInfo memory deadInfo = comet.getAssetInfo(dead);
        uint256 deadCeiling = _supplyCeiling(deadInfo);
        uint256 deadFloor = _baseValue(p.borrow) * uint256(deadInfo.scale) / comet.getPrice(deadInfo.priceFeed) + 1;

        vm.assume(deadFloor <= deadCeiling); // the cap cannot hold a deposit that outweighs the debt

        uint256 deadSupply = bound(deadAmount, deadFloor, deadCeiling);

        collaterals[dead].allocateTo(borrower, deadSupply);

        vm.startPrank(borrower);
        collaterals[dead].approve(address(comet), deadSupply);
        comet.supply(address(collaterals[dead]), deadSupply);
        vm.stopPrank();

        _baseScenario(p, false);

        uint256 debtValueBefore = _baseValue(comet.borrowBalanceOf(borrower));
        uint256[] memory balancesBefore = _collateralBalances();

        _absorb();

        // What the collateral that left the borrower was worth at the liquidation factor.
        uint256[] memory seized = _seizedAmounts(balancesBefore);
        uint256 seizedValue;
        for (uint8 i; i < seized.length; ++i) {
            if (seized[i] == 0) continue;

            IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(i);
            seizedValue += seized[i] * comet.getPrice(info.priceFeed) * info.liquidationFactor
                / (uint256(info.scale) * FACTOR_SCALE);
        }

        // Nothing of it was taken, so nothing of it can have been credited.
        assertEq(
            comet.collateralBalanceOf(borrower, deadInfo.asset),
            deadSupply,
            "the non-seizable deposit was seized"
        );

        // At this fall, owing nothing can only be the protocol writing the remainder off. Counting
        // the deposit would have left the account collateralized and the debt standing instead.
        assertEq(comet.borrowBalanceOf(borrower), 0, "the debt survived a drop meant to exhaust the collateral");

        // And the loss is real: the borrower held collateral worth more than the whole debt and the
        // protocol still recovered less, which is only right if that collateral counted for nothing.
        assertLt(seizedValue, debtValueBefore, "the non-seizable deposit was counted towards the debt");
    }

    /*//////////////////////////////////////////////////////////////
                          BOUNDS AND SCENARIO
    //////////////////////////////////////////////////////////////*/

    /// @notice The set of collaterals, guaranteed to reach a scale the market does not otherwise use.
    /// @dev A draw that misses every odd scale has one forced on rather than being discarded, which
    ///      reshapes the run instead of throwing it away.
    function _assetMask(uint256 maskSeed) internal view override returns (uint256 mask) {
        uint8 numAssets = comet.numAssets();
        mask = bound(maskSeed, 1, (uint256(1) << numAssets) - 1);

        uint8[] memory odd = _oddScaleIndexes();

        uint256 oddMask;
        for (uint256 k; k < odd.length; ++k) {
            oddMask |= uint256(1) << odd[k];
        }

        if (mask & oddMask == 0) mask |= uint256(1) << odd[maskSeed % odd.length];
    }

    /*//////////////////////////////////////////////////////////////
                               HELPERS
    //////////////////////////////////////////////////////////////*/

    /// @notice The indexes whose scale is not one the market otherwise runs on.
    /// @dev Found on the market rather than named, so it follows the table above. A table without one
    ///      cannot state what this group is for, so the absence is a failure.
    function _oddScaleIndexes() internal view returns (uint8[] memory indexes) {
        uint8 numAssets = comet.numAssets();
        uint8[] memory found = new uint8[](numAssets);
        uint256 n;

        for (uint8 i; i < numAssets; ++i) {
            uint64 scale = comet.getAssetInfo(i).scale;
            if (scale == 1e6 || scale == 1e8 || scale == 1e18) continue;

            found[n] = i;
            ++n;
        }

        require(n != 0, "the market holds no asset on a non-standard scale");

        indexes = new uint8[](n);
        for (uint256 k; k < n; ++k) {
            indexes[k] = found[k];
        }
    }

    /// @notice The smallest reduction of a seizure the protocol can notice.
    /// @dev A debt is stored in whole base tokens, so a shortfall worth less than one is forgiven on
    ///      the way back into the ledger rather than recorded - and on most assets a single token is
    ///      worth far less than that. The step is one base token in the collateral's own units, plus
    ///      the token Comet was already granted by rounding its amount up. Both are read off the
    ///      market, neither is a margin chosen to make runs pass.
    function _smallestObservableStep(IAssetListStructs.AssetInfo memory info) internal view returns (uint256) {
        uint256 baseQuantum = Math.ceilDiv(comet.getPrice(address(basePriceFeed)), comet.baseScale());

        uint256 perBaseToken = Math.ceilDiv(
            baseQuantum * uint256(info.scale) * FACTOR_SCALE,
            comet.getPrice(info.priceFeed) * info.liquidationFactor
        );

        return perBaseToken + 1;
    }

    /// @notice The debt a seizure a step short would leave, in base tokens.
    /// @dev Every seizure before the last took its balance whole and is credited at its value
    ///      truncated, as Comet credits it. The shortened one is credited at what the collateral it
    ///      still takes is worth, truncated: crediting a part unit that was never taken is what would
    ///      let the replay reach a target it has not paid for.
    function _debtLeftShort(uint256[] memory seized, uint8 last, uint256 debtBase, uint256 step)
        internal
        view
        returns (uint256)
    {
        uint256 credited;

        for (uint8 i; i <= last; ++i) {
            if (seized[i] == 0) continue;

            IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(i);
            uint256 amount = i == last ? seized[i] - step : seized[i];

            credited += amount * comet.getPrice(info.priceFeed) * info.liquidationFactor
                / (uint256(info.scale) * FACTOR_SCALE);
        }

        uint256 debtValue = _baseValue(debtBase);
        if (credited > debtValue) credited = debtValue; // a seizure cannot repay more than is owed

        return (debtValue - credited) * comet.baseScale() / comet.getPrice(address(basePriceFeed));
    }

    /// @notice The shallowest fall at which the whole position still settles the debt.
    /// @dev Two roundings are answered by raising the multiplier rather than hoping they cancel: the
    ///      division goes upwards, and one price unit per asset is added for the flooring each price
    ///      takes on its way into the feed. Neither term is tuned.
    function _badDebtDrop(Position memory p) internal view returns (uint256) {
        uint256 debtValue = _baseValue(p.borrow);

        for (uint8 i; i < uint8(p.amounts.length); ++i) {
            if (p.amounts[i] == 0) continue;

            IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(i);
            debtValue += Math.ceilDiv(p.amounts[i] * info.liquidationFactor, uint256(info.scale) * FACTOR_SCALE);
        }

        return Math.ceilDiv(debtValue * DROP_SCALE, p.seizable);
    }

    /// @notice The index of the asset the protocol will not seize.
    /// @dev Found by its factor, not its position, so the row can move without the test following.
    function _deadIndex() internal view returns (uint8) {
        uint8 numAssets = comet.numAssets();

        for (uint8 i; i < numAssets; ++i) {
            if (comet.getAssetInfo(i).liquidationFactor == 0) return i;
        }

        revert("the market holds no asset with a zero liquidation factor");
    }

    function _baseValue(uint256 amount) internal view returns (uint256) {
        return amount * comet.getPrice(address(basePriceFeed)) / comet.baseScale();
    }
}
