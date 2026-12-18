// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.15;

import { Vm } from "forge-std/Vm.sol";

import { CometConfiguration } from "@comet-contracts/CometConfiguration.sol";
import { CometInterface } from "@comet-contracts/CometInterface.sol";
import { IAssetListStructs } from "@comet-contracts/interfaces/assetList/IAssetListStructs.sol";

import { LiquidationMath } from "../../helpers/LiquidationMath.sol";
import { LiquidationFuzzBase } from "./LiquidationFuzzBase.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

/**
 * @title Protocol accounting after a seizure
 * @notice That a seizure lands correctly in Comet's books, and that no token moves while it does.
 * @dev Market rates are zero throughout: accrual would shift the base totals independently of the
 *      liquidation and blur every delta. It also pins `baseBorrowIndex`, which is what lets the
 *      reserve check assert an equality rather than a tolerance.
 */
contract ProtocolAccountingFuzzTest is LiquidationFuzzBase {
    using LiquidationMath for CometInterface;

    uint64 internal constant BASE_INDEX_SCALE = 1e15;

    address internal secondBorrower = makeAddr("secondBorrower");

    function buildCometConfiguration()
        internal
        view
        override
        returns (CometConfiguration.Configuration memory config)
    {
        config = super.buildCometConfiguration();

        config.supplyPerYearInterestRateBase = 0;
        config.supplyPerYearInterestRateSlopeLow = 0;
        config.supplyPerYearInterestRateSlopeHigh = 0;
        config.borrowPerYearInterestRateBase = 0;
        config.borrowPerYearInterestRateSlopeLow = 0;
        config.borrowPerYearInterestRateSlopeHigh = 0;
    }

    function setUp() public {
        prepareFixture();
        seedMarketActivity();
    }

    /*//////////////////////////////////////////////////////////////
                              COLLATERAL
    //////////////////////////////////////////////////////////////*/

    /// @notice The asset total falls by the seized amount - totalSupplyAsset after = before - seizedAmount
    /// @dev Exactly what was taken from the borrower, no more and no less.
    function testFuzz_assetTotalFallsBySeizedAmount(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 borrowAmount,
        uint256 dropSeed,
        bool partialEnabled
    ) public {
        Position memory p = _boundPositionMask(_assetMask(maskSeed), supplySeed, borrowAmount, dropSeed, 0);
        _baseScenario(p, partialEnabled);
        uint8 numAssets = comet.numAssets();

        // A total holding nothing but the borrower's deposit cannot tell "fell by the seized amount"
        // apart from "was wiped". Added after the position, so the cap never turns the borrower away.
        if (_coinFlip(supplySeed, "second supplier")) {
            for (uint8 i; i < numAssets; ++i) {
                if (p.amounts[i] == 0) continue;

                IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(i);
                (uint128 totalSupplyAsset,) = comet.totalsCollateral(info.asset);
                uint256 headroom = uint256(info.supplyCap) - uint256(totalSupplyAsset);
                if (headroom == 0) continue;

                uint256 amount = Math.min(headroom, p.amounts[i]);
                collaterals[i].allocateTo(secondSupplier, amount);

                vm.startPrank(secondSupplier);
                collaterals[i].approve(address(comet), amount);
                comet.supply(address(collaterals[i]), amount);
                vm.stopPrank();
            }
        }

        uint256[] memory totalsBefore = new uint256[](numAssets);
        for (uint8 i; i < numAssets; ++i) {
            (uint128 totalSupplyAsset,) = comet.totalsCollateral(address(collaterals[i]));
            totalsBefore[i] = totalSupplyAsset;
        }
        uint256[] memory balancesBefore = _collateralBalances();

        _absorb();

        uint256[] memory seized = _seizedAmounts(balancesBefore);
        for (uint8 i; i < numAssets; ++i) {
            (uint128 totalSupplyAsset,) = comet.totalsCollateral(address(collaterals[i]));

            // An addition rather than a subtraction: a total that fell too far would underflow and
            // revert, and a revert says less than a failed assertion.
            assertEq(
                uint256(totalSupplyAsset) + seized[i],
                totalsBefore[i],
                "the asset total did not fall by the seized amount"
            );
        }
    }

    /// @notice Collateral tokens do not move - comet token balance unchanged
    /// @dev On the default route a seizure is an accounting move, not a transfer.
    function testFuzz_collateralTokensDoNotMove(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 borrowAmount,
        uint256 dropSeed,
        bool partialEnabled
    ) public {
        Position memory p = _boundPositionMask(_assetMask(maskSeed), supplySeed, borrowAmount, dropSeed, 0);
        _baseScenario(p, partialEnabled);

        // Every asset, not only the seized ones: a transfer of something unnamed is the failure.
        uint8 numAssets = comet.numAssets();
        uint256[] memory balancesBefore = new uint256[](numAssets);
        for (uint8 i; i < numAssets; ++i) balancesBefore[i] = collaterals[i].balanceOf(address(comet));

        _absorb();

        for (uint8 i; i < numAssets; ++i) {
            assertEq(
                collaterals[i].balanceOf(address(comet)),
                balancesBefore[i],
                "a collateral token moved on the default route"
            );
        }
    }

    /*//////////////////////////////////////////////////////////////
                                 BASE
    //////////////////////////////////////////////////////////////*/

    /// @notice Total borrow falls by the principal delta - totalBorrowBase after = before - dPrincipal
    /// @dev No divergence from index rounding.
    function testFuzz_totalBorrowFallsByPrincipalDelta(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 borrowAmount,
        uint256 dropSeed,
        bool partialEnabled
    ) public {
        Position memory p = _boundPositionMask(_assetMask(maskSeed), supplySeed, borrowAmount, dropSeed, 0);

        // A market whose only debt is the absorbed account's cannot tell "fell by the delta" apart
        // from "was zeroed". The second borrower stands on an asset the fall never reaches.
        if (_coinFlip(supplySeed, "second borrower")) _openSecondBorrow(p);

        _baseScenario(p, partialEnabled);

        uint256 totalBorrowBefore = comet.totalsBasic().totalBorrowBase;
        (int104 principalBefore,,,,) = comet.userBasic(borrower);

        _absorb();

        uint256 totalBorrowAfter = comet.totalsBasic().totalBorrowBase;
        (int104 principalAfter,,,,) = comet.userBasic(borrower);

        assertEq(
            int256(totalBorrowBefore) - int256(totalBorrowAfter),
            int256(principalAfter) - int256(principalBefore),
            "the market's total debt did not fall by the borrower's principal delta"
        );
    }

    /// @notice Total base supply does not change - totalSupply unchanged
    /// @dev Liquidating a borrower does not touch the base suppliers.
    function testFuzz_totalBaseSupplyDoesNotChange(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 borrowAmount,
        uint256 dropSeed,
        bool partialEnabled
    ) public {
        Position memory p = _boundPositionMask(_assetMask(maskSeed), supplySeed, borrowAmount, dropSeed, 0);
        _baseScenario(p, partialEnabled);

        uint256 totalSupplyBefore = comet.totalSupply();
        uint256 totalSupplyBaseBefore = comet.totalsBasic().totalSupplyBase;

        // A market with nothing supplied would hold this by having nothing to move.
        assertGt(totalSupplyBefore, 0, "the market carries no base supply for the invariant to protect");

        _absorb();

        assertEq(comet.totalSupply(), totalSupplyBefore, "absorbing a borrower moved the base suppliers");

        // The same claim one level down: the two part company only if a change in the total were
        // offset by a change in the supply index.
        assertEq(
            comet.totalsBasic().totalSupplyBase,
            totalSupplyBaseBefore,
            "absorbing a borrower moved the base suppliers' principal"
        );
    }

    /// @notice Base tokens do not move - comet base balance unchanged
    /// @dev Writing down a debt is bookkeeping, not a transfer.
    function testFuzz_baseTokensDoNotMove(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 borrowAmount,
        uint256 dropSeed,
        bool partialEnabled
    ) public {
        Position memory p = _boundPositionMask(_assetMask(maskSeed), supplySeed, borrowAmount, dropSeed, 0);
        _baseScenario(p, partialEnabled);

        uint256 balanceBefore = baseToken.balanceOf(address(comet));

        _absorb();

        assertEq(baseToken.balanceOf(address(comet)), balanceBefore, "the base token moved on the default route");
    }

    /// @notice Base reserves fall by the amount paid out - baseReserves after = before - basePaidOut
    /// @dev The payout is derived from the collateral that actually left the borrower, not read off
    ///      the `AbsorbDebt` event: a market that misfunds and misreports by the same amount would
    ///      satisfy a check that took its own report as the source. The event is then held to it.
    ///
    ///      The zero tolerance holds only while the borrow index sits at `BASE_INDEX_SCALE`, where
    ///      the principal-to-present conversion cannot round. Asserted below rather than assumed.
    function testFuzz_baseReservesFallByAmountPaidOut(
        uint256 maskSeed,
        uint256 supplySeed,
        uint256 borrowAmount,
        uint256 dropSeed,
        bool partialEnabled
    ) public {
        Position memory p = _boundPositionMask(_assetMask(maskSeed), supplySeed, borrowAmount, dropSeed, 0);
        uint256 basePrice = comet.getPrice(comet.baseTokenPriceFeed());

        // A fall drawn across the whole range nearly always exhausts the collateral, and a write-off
        // leaves the bracket below with nothing to say. The slice where the collateral still covers
        // the debt is only a few percent wide, so half the runs are drawn inside it on purpose.
        uint256 coversDebt = (p.borrow * basePrice / comet.baseScale()) * DROP_SCALE / p.seizable;
        if (coversDebt <= p.dropCeiling && _coinFlip(dropSeed, "covering drop")) {
            p.dropPpb = bound(dropSeed, coversDebt, p.dropCeiling);
        }

        _baseScenario(p, partialEnabled);

        // The premise of the zero tolerance above.
        assertEq(comet.totalsBasic().baseBorrowIndex, BASE_INDEX_SCALE, "the borrow index left BASE_INDEX_SCALE");

        int256 reservesBefore = comet.getReserves();
        uint256 debtBefore = comet.borrowBalanceOf(borrower);
        uint256[] memory balancesBefore = _collateralBalances();

        vm.recordLogs();
        _absorb();

        uint256 debtAfter = comet.borrowBalanceOf(borrower);

        // An account left with nothing that carries borrowing power can never cover a remainder, so
        // the protocol takes the loss instead of leaving the debt standing.
        {
            (uint256 low, uint256 high) =
                _debtLeftBySeizure(_seizedAmounts(balancesBefore), debtBefore * basePrice / comet.baseScale());

            if (comet.weightedCollateral(borrower) == 0) {
                assertEq(debtAfter, 0, "an account stripped of collateralization was left owing");
            } else {
                assertGe(debtAfter, low * comet.baseScale() / basePrice, "the seizure paid off more than it is worth");
                assertLe(debtAfter, high * comet.baseScale() / basePrice, "the seizure paid off less than it is worth");
            }
        }

        // Anchored to collateral that genuinely left the borrower, so both the reserve and the
        // report are held to it.
        uint256 paidOut = debtBefore - debtAfter;

        assertEq(
            comet.getReserves(),
            reservesBefore - int256(paidOut),
            "base reserves did not fall by the amount the seizure pays off"
        );
        (uint256 reported, uint256 reportedValue) = _absorbDebtReport(vm.getRecordedLogs());

        assertEq(reported, paidOut, "AbsorbDebt reported a payout the seizure does not pay for");

        // Nothing else in the suite reads this figure, so unchecked it could drift in silence.
        assertEq(
            reportedValue,
            paidOut * basePrice / comet.baseScale(),
            "AbsorbDebt priced the payout wrongly"
        );
    }

    /*//////////////////////////////////////////////////////////////
                               HELPERS
    //////////////////////////////////////////////////////////////*/

    /// @notice Opens a borrow for a second account on an asset the mask left out.
    /// @dev That asset's price never moves, so the account stays healthy across the absorb and its
    ///      debt is still on the books afterwards. A mask covering everything leaves nowhere to
    ///      stand, and the run goes ahead without it.
    function _openSecondBorrow(Position memory p) internal {
        uint8 numAssets = comet.numAssets();

        for (uint8 i; i < numAssets; ++i) {
            if (p.amounts[i] != 0) continue;

            IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(i);
            uint256 amount = _supplyCeiling(info);

            uint256 limit = amount * comet.getPrice(info.priceFeed) / uint256(info.scale);
            limit = limit * info.borrowCollateralFactor / FACTOR_SCALE;
            uint256 borrow = limit * comet.baseScale() / comet.getPrice(comet.baseTokenPriceFeed()) / 2;
            // Half of what the market can still lend once the absorbed position is drawn, so neither
            // borrow is turned away.
            borrow = Math.min(borrow, (baseToken.balanceOf(address(comet)) - p.borrow) / 2);
            if (borrow < comet.baseBorrowMin()) return;

            collaterals[i].allocateTo(secondBorrower, amount);

            vm.startPrank(secondBorrower);
            collaterals[i].approve(address(comet), amount);
            comet.supply(address(collaterals[i]), amount);
            comet.withdraw(address(baseToken), borrow);
            vm.stopPrank();

            return;
        }
    }

    /// @notice The debt a seizure can honestly leave, bracketed by which way its credits round.
    /// @dev A seizure's worth rarely lands on a whole value unit, and Comet chooses the rounding
    ///      direction per branch - so the walk is run both ways and the two bracket the answer. One
    ///      value unit per seized asset wide, which is the price feed's resolution, not a margin
    ///      picked to fit.
    /// @return low  crediting every part unit up
    /// @return high crediting every part unit down
    function _debtLeftBySeizure(uint256[] memory seized, uint256 debtValue)
        internal
        view
        returns (uint256 low, uint256 high)
    {
        low = debtValue;
        high = debtValue;

        for (uint8 i; i < seized.length; ++i) {
            if (seized[i] == 0) continue;

            IAssetListStructs.AssetInfo memory info = comet.getAssetInfo(i);

            uint256 worth = seized[i] * comet.getPrice(info.priceFeed) * info.liquidationFactor;
            uint256 valueUnit = uint256(info.scale) * FACTOR_SCALE;

            low -= Math.min(Math.ceilDiv(worth, valueUnit), low);
            high -= Math.min(worth / valueUnit, high);
        }
    }

    /// @notice What the absorb reported paying out, in base and in value units.
    function _absorbDebtReport(Vm.Log[] memory logs) internal view returns (uint256 basePaidOut, uint256 usdValue) {
        bytes32 signature = keccak256("AbsorbDebt(address,address,uint256,uint256)");

        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(comet)) continue;
            if (logs[i].topics.length == 0 || logs[i].topics[0] != signature) continue;

            return abi.decode(logs[i].data, (uint256, uint256));
        }
        revert("the absorb emitted no AbsorbDebt");
    }

    /// @notice Splits runs in two on a seed already in hand, so a branch costs no extra argument.
    function _coinFlip(uint256 seed, string memory tag) internal pure returns (bool) {
        return uint256(keccak256(abi.encode(seed, tag))) & 1 == 0;
    }
}
