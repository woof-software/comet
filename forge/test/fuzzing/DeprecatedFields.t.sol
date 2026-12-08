// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.15;

import { CometConfiguration } from "@comet-contracts/CometConfiguration.sol";
import { ProtocolFixture } from "../helpers/ProtocolFixture.sol";

/**
 * @dev The live markets keep the values reward tracking left in the deprecated bytes of slot 0 (the two tracking
 *      indexes) and of every UserBasic (baseTrackingIndex and baseTrackingAccrued). Starting from such values, no
 *      supply, transfer, withdraw, accrual, absorb or buyCollateral changes those bytes
 */
contract DeprecatedFieldsTest is ProtocolFixture {
    /// @dev Comet's storage slot holding the indexes, and the slot of the userBasic mapping
    uint256 internal constant TOTALS_SLOT = 0;
    uint256 internal constant USER_BASIC_SLOT = 5;
    /// @dev The deprecated bytes: offsets 16-31 of slot 0, and offsets 13-28 of a UserBasic, between principal and assetsIn
    uint256 internal constant DEPRECATED_TOTALS_MASK = type(uint256).max << 128;
    uint256 internal constant DEPRECATED_USER_MASK = uint256(type(uint128).max) << 104;

    address[] internal actors;
    uint256 internal seededTotals;
    mapping(address => uint256) internal seededUser;

    function setUp() public {
        prepareFixture();
        actors.push(alice);
        actors.push(bob);
        actors.push(charlie);
    }

    /// @dev Reserves stay below the target, so the protocol sells the collateral it absorbs
    function buildCometConfiguration() internal view override returns (CometConfiguration.Configuration memory configuration) {
        configuration = super.buildCometConfiguration();
        configuration.targetReserves = type(uint104).max;
    }

    function testFuzz_deprecatedBytesNeverChange(
        uint128 deprecatedTotals,
        uint128 deprecatedUser,
        uint256 collateralSeed,
        uint256 collateralUsd,
        uint256 borrowPercent,
        uint256 elapsed
    ) public {
        seedDeprecatedBytes(deprecatedTotals, deprecatedUser);

        uint256 index = bound(collateralSeed, 0, collaterals.length - 1);
        collateralUsd = bound(collateralUsd, 10_000, 3_000_000);
        borrowPercent = bound(borrowPercent, 50, 95);
        elapsed = bound(elapsed, 1 hours, 365 days);

        address collateral = address(collaterals[index]);
        uint256 baseScale = 10 ** assetSpecs[0].decimals;
        uint256 basePrice = comet.getPrice(address(basePriceFeed));
        uint256 collateralScale = 10 ** assetSpecs[index + 1].decimals;
        uint256 collateralPrice = comet.getPrice(address(collateralPriceFeeds[index]));

        // Alice lends twice the collateral's value
        uint256 baseSupply = _dollarsToAmount(2 * collateralUsd, baseScale, basePrice);
        baseToken.allocateTo(alice, baseSupply);
        vm.startPrank(alice);
        baseToken.approve(address(comet), type(uint256).max);
        comet.supply(address(baseToken), baseSupply);
        vm.stopPrank();
        assertDeprecatedBytes();

        // Bob supplies collateral and moves a hundredth of it to Charlie
        uint256 collateralAmount = _dollarsToAmount(collateralUsd, collateralScale, collateralPrice);
        collaterals[index].allocateTo(bob, collateralAmount);
        vm.startPrank(bob);
        collaterals[index].approve(address(comet), type(uint256).max);
        comet.supply(collateral, collateralAmount);
        assertDeprecatedBytes();
        comet.transferAsset(charlie, collateral, collateralAmount / 100);
        assertDeprecatedBytes();

        // Bob borrows part of what his collateral allows
        uint256 borrowUsd = collateralUsd * 99 / 100 * assetSpecs[index + 1].borrowCollateralFactor / FACTOR_SCALE * borrowPercent / 100;
        comet.withdraw(address(baseToken), _dollarsToAmount(borrowUsd, baseScale, basePrice));
        vm.stopPrank();
        assertDeprecatedBytes();

        // Alice moves a tenth of her supply to Charlie
        vm.prank(alice);
        comet.transfer(charlie, baseSupply / 10);
        assertDeprecatedBytes();

        // Interest accrues, then Alice withdraws a tenth of her balance
        vm.warp(block.timestamp + elapsed);
        comet.accrueAccount(alice);
        assertDeprecatedBytes();
        uint256 withdrawAmount = comet.balanceOf(alice) / 10;
        vm.prank(alice);
        comet.withdraw(address(baseToken), withdrawAmount);
        assertDeprecatedBytes();

        // The collateral loses nine tenths of its value, and Charlie absorbs Bob
        (, int256 price,,,) = collateralPriceFeeds[index].latestRoundData();
        collateralPriceFeeds[index].setPrice(price / 10);
        assertTrue(comet.isLiquidatable(bob));
        address[] memory accounts = new address[](1);
        accounts[0] = bob;
        vm.prank(charlie);
        comet.absorb(charlie, accounts);
        assertEq(comet.collateralBalanceOf(bob, collateral), 0);
        assertDeprecatedBytes();

        // Charlie buys part of the absorbed collateral, about a tenth of it at the new price
        uint256 baseAmount = _dollarsToAmount(collateralUsd / 100, baseScale, basePrice);
        baseToken.allocateTo(charlie, baseAmount);
        vm.startPrank(charlie);
        baseToken.approve(address(comet), type(uint256).max);
        comet.buyCollateral(collateral, 0, baseAmount, charlie);
        vm.stopPrank();
        assertGt(collaterals[index].balanceOf(charlie), 0);
        assertDeprecatedBytes();
    }

    /// @dev Writes nonzero deprecated bytes into slot 0 and into each actor's UserBasic, different for each actor
    function seedDeprecatedBytes(uint128 deprecatedTotals, uint128 deprecatedUser) internal {
        deprecatedTotals = uint128(bound(deprecatedTotals, 1, type(uint128).max));
        uint256 totals = uint256(vm.load(address(comet), bytes32(TOTALS_SLOT)));
        seededTotals = uint256(deprecatedTotals) << 128;
        vm.store(address(comet), bytes32(TOTALS_SLOT), bytes32((totals & ~DEPRECATED_TOTALS_MASK) | seededTotals));

        for (uint256 i; i < actors.length; ++i) {
            uint128 value = uint128(uint256(keccak256(abi.encode(deprecatedUser, actors[i]))));
            if (value == 0) value = 1;
            bytes32 slot = userBasicSlot(actors[i]);
            seededUser[actors[i]] = uint256(value) << 104;
            vm.store(address(comet), slot, bytes32((uint256(vm.load(address(comet), slot)) & ~DEPRECATED_USER_MASK) | seededUser[actors[i]]));
        }
    }

    function assertDeprecatedBytes() internal {
        assertEq(uint256(vm.load(address(comet), bytes32(TOTALS_SLOT))) & DEPRECATED_TOTALS_MASK, seededTotals, "slot 0");
        for (uint256 i; i < actors.length; ++i) {
            assertEq(
                uint256(vm.load(address(comet), userBasicSlot(actors[i]))) & DEPRECATED_USER_MASK,
                seededUser[actors[i]],
                vm.toString(actors[i])
            );
        }
    }

    function userBasicSlot(address account) internal pure returns (bytes32) {
        return keccak256(abi.encode(account, USER_BASIC_SLOT));
    }
}
