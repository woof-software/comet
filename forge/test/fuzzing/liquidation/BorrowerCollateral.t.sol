// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.15;

import { CometWithExtendedAssetList } from "@comet-contracts/CometWithExtendedAssetList.sol";
import { IAssetListStructs } from "@comet-contracts/interfaces/assetList/IAssetListStructs.sol";

import { LiquidationFuzzBase } from "./LiquidationFuzzBase.sol";

/**
 * @title Borrower collateral
 * @notice What a seizure does to the borrower's collateral balances and to the account's asset bitmap.
 * @dev Positions stand on several collaterals at once. Twenty-four assets make sixteen million
 *      subsets, so the set is fuzzed by a bit mask rather than enumerated.
 */
contract BorrowerCollateralFuzzTest is LiquidationFuzzBase {
    function setUp() public {
        prepareFixture();
        seedMarketActivity();
    }

    /// @notice A non-seizable asset is untouched - LF = 0 → balance unchanged
    /// @dev Holds even once everything else is exhausted and the remainder is written off.
    function testFuzz_nonSeizableAssetIsUntouched(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 deadAmount,
        uint256 borrowAmount,
        uint256 dropSeed,
        bool partialEnabled
    ) public {
        // Placed last, where the seizure reaches it only once everything before it is gone - the
        // hardest place to survive. Kept out of the mask so the shared chain never counts it: while
        // the position is built it still carries its factors, so the borrow is accepted with room to
        // spare, and by the time anything is seized its liquidation factor is zero.
        uint8 dead = comet.numAssets() - 1;
        Position memory p = _boundPositionMask(bound(maskSeed, 1, (uint256(1) << dead) - 1), supplySeed, borrowAmount, dropSeed, 0);

        // Below this the seizable collateral no longer covers the debt, so the liquidation runs out
        // of anything it may touch and writes off the remainder.
        {
            uint256 badDebtDrop = p.borrow * comet.getPrice(address(basePriceFeed)) / comet.baseScale();
            badDebtDrop = badDebtDrop * DROP_SCALE / p.seizable;
            vm.assume(badDebtDrop >= 100); // no room left below the boundary to drop the prices into

            p.dropPpb = bound(dropSeed, _minDropPpb(p.amounts), badDebtDrop * 99 / 100);
        }

        // Large on purpose: an asset well worth taking, sitting in front of a liquidation that has
        // nothing left it is allowed to take.
        uint256 deadSupply;
        {
            IAssetListStructs.AssetInfo memory deadInfo = comet.getAssetInfo(dead);
            deadSupply = bound(
                deadAmount,
                uint256(deadInfo.scale) / 1000,
                _supplyCeiling(deadInfo)
            );
        }

        for (uint8 i; i < dead; ++i) {
            if (p.amounts[i] == 0) continue;

            collaterals[i].allocateTo(borrower, p.amounts[i]);

            vm.startPrank(borrower);
            collaterals[i].approve(address(comet), p.amounts[i]);
            comet.supply(address(collaterals[i]), p.amounts[i]);
            vm.stopPrank();
        }

        collaterals[dead].allocateTo(borrower, deadSupply);

        vm.startPrank(borrower);
        collaterals[dead].approve(address(comet), deadSupply);
        comet.supply(address(collaterals[dead]), deadSupply);
        comet.withdraw(address(baseToken), p.borrow);
        vm.stopPrank();

        // The last asset keeps its price: its balance surviving has to be the market refusing to
        // touch it, not the arithmetic valuing it at nothing.
        for (uint8 i; i < dead; ++i) {
            if (p.amounts[i] == 0) continue;

            uint256 dropped = comet.getPrice(address(collateralPriceFeeds[i])) * p.dropPpb / DROP_SCALE;
            collateralPriceFeeds[i].setRoundData(0, int256(dropped), 0, 0, 0);
        }

        // Stripped only now, on a market that already holds the position - which is how governance
        // dropping an asset actually plays out for the borrowers standing on it.
        vm.startPrank(timelock);
        configurator.updateAssetBorrowCollateralFactor(address(cometProxy), address(collaterals[dead]), 0);
        configurator.updateAssetLiquidateCollateralFactor(address(cometProxy), address(collaterals[dead]), 0);
        configurator.updateAssetLiquidationFactor(address(cometProxy), address(collaterals[dead]), 0);
        vm.stopPrank();

        // The factors live in the asset list, which Comet reads on every call, so the change applies
        // without a new implementation.
        if (CometWithExtendedAssetList(payable(address(comet))).isPartialLiquidationEnabled() != partialEnabled) {
            vm.prank(pauseGuardian);
            comet.enablePartialLiquidation(partialEnabled);
        }

        assertTrue(comet.isLiquidatable(borrower), "the position built is not liquidatable");

        _absorb();

        assertEq(
            comet.collateralBalanceOf(borrower, address(collaterals[dead])),
            deadSupply,
            "the non-seizable asset lost collateral"
        );
    }

    /// @notice Exactly the reported amount is taken - balance after = balance before - collateralAbsorbed
    /// @dev Execution does not round, does not add and does not trim. Held against every asset: one
    ///      with no `AbsorbCollateral` entry reports zero and must keep its balance to the last unit.
    function testFuzz_exactlyTheReportedAmountIsTaken(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 borrowAmount,
        uint256 dropSeed,
        bool partialEnabled
    ) public {
        Position memory p = _boundPositionMask(_assetMask(maskSeed), supplySeed, borrowAmount, dropSeed, 0);
        _baseScenario(p, partialEnabled);

        uint8 numAssets = comet.numAssets();
        uint256[] memory balancesBefore = new uint256[](numAssets);
        for (uint8 i; i < numAssets; ++i) {
            balancesBefore[i] = comet.collateralBalanceOf(borrower, address(collaterals[i]));
        }

        vm.recordLogs();
        _absorb();
        (uint256[] memory reported,) = _absorbCollateralReports(vm.getRecordedLogs());

        for (uint8 i; i < numAssets; ++i) {
            assertEq(
                comet.collateralBalanceOf(borrower, address(collaterals[i])),
                balancesBefore[i] - reported[i],
                "the seizure did not match what AbsorbCollateral reported"
            );
        }
    }

    /// @notice The membership bit clears exactly at zero - bit set <=> balance > 0
    /// @dev Not earlier, not later.
    function testFuzz_membershipBitClearsExactlyAtZero(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 borrowAmount,
        uint256 dropSeed,
        bool partialEnabled
    ) public {
        uint8 numAssets = comet.numAssets();
        uint256 mask = _assetMask(maskSeed);

        // The bitmap spans two fields, and the ends of those words are where a shift goes wrong, so
        // at least one edge index is forced into the set rather than left to the draw.
        {
            uint8[4] memory edges = [uint8(0), 15, 16, numAssets - 1];
            uint256 boundaries;
            for (uint256 e; e < edges.length; ++e) {
                boundaries |= uint256(1) << edges[e];
            }
            if (mask & boundaries == 0) mask |= uint256(1) << edges[maskSeed % 4];
        }

        // The whole range: a shallow fall leaves remainders and the bits must stay, a deep one
        // empties the balances and the bits must go. Both are the claim.
        Position memory p = _boundPositionMask(mask, supplySeed, borrowAmount, dropSeed, 0);
        _baseScenario(p, partialEnabled);

        _absorb();

        // Comet exposes `userBasic` as its storage getter, so the struct arrives flattened.
        (,,, uint16 assetsIn, uint8 reservedBits) = comet.userBasic(borrower);

        for (uint8 i; i < numAssets; ++i) {
            assertEq(
                _inBitmap(assetsIn, reservedBits, i),
                comet.collateralBalanceOf(borrower, address(collaterals[i])) > 0,
                "the membership bit disagrees with the balance"
            );
        }
    }

    /*//////////////////////////////////////////////////////////////
                               HELPERS
    //////////////////////////////////////////////////////////////*/

    /// @dev The bitmap spans two `userBasic` fields: the first sixteen assets in `assetsIn`, the
    ///      rest in `_reserved`, which is not reserved in this Comet.
    function _inBitmap(uint16 assetsIn, uint8 reservedBits, uint8 i) internal pure returns (bool) {
        return i < 16 ? assetsIn & (uint16(1) << i) != 0 : reservedBits & (uint8(1) << (i - 16)) != 0;
    }
}
