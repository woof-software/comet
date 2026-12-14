// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.15;

import { CometMainInterface } from "contracts/CometMainInterface.sol";
import { IERC20NonStandard } from "contracts/interfaces/IERC20NonStandard.sol";
import { IPriceFeed } from "contracts/interfaces/IPriceFeed.sol";
import { IAssetList } from "contracts/interfaces/assetList/IAssetList.sol";

/**
 * @title Compound's Comet Contract
 * @notice An efficient monolithic money market protocol
 * @author Compound
 */
contract CometWithExtendedAssetList is CometMainInterface {
    /** General configuration constants **/

    /// @notice The admin of the protocol
    address public override immutable governor;

    /// @notice The account which may trigger pauses
    address public override immutable pauseGuardian;

    /// @notice The address of the base token contract
    address public override immutable baseToken;

    /// @notice The address of the price feed for the base token
    address public override immutable baseTokenPriceFeed;

    /// @notice The address of the extension contract delegate
    address public override immutable extensionDelegate;

    /// @notice The point in the supply rates separating the low interest rate slope and the high interest rate slope (factor)
    /// @dev uint64
    uint public override immutable supplyKink;

    /// @notice Per second supply interest rate slope applied when utilization is below kink (factor)
    /// @dev uint64
    uint public override immutable supplyPerSecondInterestRateSlopeLow;

    /// @notice Per second supply interest rate slope applied when utilization is above kink (factor)
    /// @dev uint64
    uint public override immutable supplyPerSecondInterestRateSlopeHigh;

    /// @notice Per second supply base interest rate (factor)
    /// @dev uint64
    uint public override immutable supplyPerSecondInterestRateBase;

    /// @notice The point in the borrow rate separating the low interest rate slope and the high interest rate slope (factor)
    /// @dev uint64
    uint public override immutable borrowKink;

    /// @notice Per second borrow interest rate slope applied when utilization is below kink (factor)
    /// @dev uint64
    uint public override immutable borrowPerSecondInterestRateSlopeLow;

    /// @notice Per second borrow interest rate slope applied when utilization is above kink (factor)
    /// @dev uint64
    uint public override immutable borrowPerSecondInterestRateSlopeHigh;

    /// @notice Per second borrow base interest rate (factor)
    /// @dev uint64
    uint public override immutable borrowPerSecondInterestRateBase;

    /// @notice The fraction of the liquidation penalty that goes to buyers of collateral instead of the protocol
    /// @dev uint64
    uint public override immutable storeFrontPriceFactor;

    /// @notice The scale for base token (must be less than 18 decimals)
    /// @dev uint64
    uint public override immutable baseScale;

    /// @notice The scale for reward tracking
    /// @dev uint64
    uint public override immutable trackingIndexScale;

    /// @notice The speed at which supply rewards are tracked (in trackingIndexScale)
    /// @dev uint64
    uint public override immutable baseTrackingSupplySpeed;

    /// @notice The speed at which borrow rewards are tracked (in trackingIndexScale)
    /// @dev uint64
    uint public override immutable baseTrackingBorrowSpeed;

    /// @notice The minimum amount of base principal wei for rewards to accrue
    /// @dev This must be large enough so as to prevent division by base wei from overflowing the 64 bit indices
    /// @dev uint104
    uint public override immutable baseMinForRewards;

    /// @notice The minimum base amount required to initiate a borrow
    uint public override immutable baseBorrowMin;

    /// @notice The minimum base token reserves which must be held before collateral is hodled
    uint public override immutable targetReserves;

    /// @notice The target health factor for partial liquidation
    uint256 public override immutable targetHealthFactor;

    /// @notice The number of decimals for wrapped base token
    uint8 public override immutable decimals;

    /// @dev Borrows and withdrawals that would push utilization above this value are not allowed.
    /// It keeps the market healthy, with no over-utilization leading to illiquidity.
    /// It also guards the protocol reserves available for borrow: with 100% utilization borrowing
    /// from reserves is forbidden, with 200% utilization the same amount as supply can be borrowed from reserves.
    /// Scaled by FACTOR_SCALE
    uint64 public override immutable maxSupportedUtilization;

    /// @notice Factor to divide by when accruing rewards in order to preserve 6 decimals (i.e. baseScale / 1e6)
    uint internal immutable accrualDescaleFactor;
    
    /// @notice The address of the asset list (an upgradeable proxy, so it stays the same across Comet upgrades)
    IAssetList immutable public assetList;

    /**
     * @notice Construct a new protocol instance
     * @param config The mapping of initial/constant parameters
     **/
    constructor(Configuration memory config) {
        // Sanity checks
        uint8 decimals_ = IERC20NonStandard(config.baseToken).decimals();
        if (decimals_ > MAX_BASE_DECIMALS) revert BadDecimals();
        if (config.storeFrontPriceFactor > FACTOR_SCALE) revert BadDiscount();
        if (config.assetList == address(0)) revert ZeroAssetList();
        if (config.baseMinForRewards == 0) revert BadMinimum();
        if (IPriceFeed(config.baseTokenPriceFeed).decimals() != PRICE_FEED_DECIMALS) revert BadDecimals();
        if (config.targetHealthFactor < FACTOR_SCALE) revert TargetHealthFactorBelowMin();

        // Copy configuration
        unchecked {
            governor = config.governor;
            pauseGuardian = config.pauseGuardian;
            baseToken = config.baseToken;
            baseTokenPriceFeed = config.baseTokenPriceFeed;
            extensionDelegate = config.extensionDelegate;
            storeFrontPriceFactor = config.storeFrontPriceFactor;

            decimals = decimals_;
            baseScale = uint64(10 ** decimals_);
            trackingIndexScale = config.trackingIndexScale;
            if (baseScale < BASE_ACCRUAL_SCALE) revert BadDecimals();
            accrualDescaleFactor = baseScale / BASE_ACCRUAL_SCALE;

            baseMinForRewards = config.baseMinForRewards;
            baseTrackingSupplySpeed = config.baseTrackingSupplySpeed;
            baseTrackingBorrowSpeed = config.baseTrackingBorrowSpeed;

            baseBorrowMin = config.baseBorrowMin;
            targetReserves = config.targetReserves;
            maxSupportedUtilization = config.maxSupportedUtilization;
            targetHealthFactor = config.targetHealthFactor;
        }

        // Set interest rate model configs
        unchecked {
            supplyKink = config.supplyKink;
            supplyPerSecondInterestRateSlopeLow = config.supplyPerYearInterestRateSlopeLow / SECONDS_PER_YEAR;
            supplyPerSecondInterestRateSlopeHigh = config.supplyPerYearInterestRateSlopeHigh / SECONDS_PER_YEAR;
            supplyPerSecondInterestRateBase = config.supplyPerYearInterestRateBase / SECONDS_PER_YEAR;
            borrowKink = config.borrowKink;
            borrowPerSecondInterestRateSlopeLow = config.borrowPerYearInterestRateSlopeLow / SECONDS_PER_YEAR;
            borrowPerSecondInterestRateSlopeHigh = config.borrowPerYearInterestRateSlopeHigh / SECONDS_PER_YEAR;
            borrowPerSecondInterestRateBase = config.borrowPerYearInterestRateBase / SECONDS_PER_YEAR;
        }

        // The asset list is deployed and upgraded through the Configurator, the Comet only reads it
        assetList = IAssetList(config.assetList);
    }

    /**
     * @dev Prevents marked functions from being reentered 
     * Note: this restrict contracts from calling comet functions in their hooks.
     * Doing so will cause the transaction to revert.
     */
    modifier nonReentrant() {
        nonReentrantBefore();
        _;
        nonReentrantAfter();
    }

    /**
     * @dev Checks that the reentrancy flag is not set and then sets the flag
     */
    function nonReentrantBefore() internal {
        bytes32 slot = REENTRANCY_GUARD_FLAG_SLOT;
        uint256 status;
        assembly ("memory-safe") {
            status := sload(slot)
        }

        if (status == REENTRANCY_GUARD_ENTERED) revert ReentrantCallBlocked();
        assembly ("memory-safe") {
            sstore(slot, REENTRANCY_GUARD_ENTERED)
        }
    }

    /**
     * @dev Unsets the reentrancy flag
     */
    function nonReentrantAfter() internal {
        bytes32 slot = REENTRANCY_GUARD_FLAG_SLOT;
        uint256 status;
        assembly ("memory-safe") {
            sstore(slot, REENTRANCY_GUARD_NOT_ENTERED)
        }
    }

    /**
     * @notice Initialize storage for the contract
     * @dev Can be used from constructor or proxy
     */
    function initializeStorage() override external {
        if (lastAccrualTime != 0) revert AlreadyInitialized();

        // Initialize aggregates
        lastAccrualTime = getNowInternal();
        baseSupplyIndex = BASE_INDEX_SCALE;
        baseBorrowIndex = BASE_INDEX_SCALE;

        // Implicit initialization (not worth increasing contract size)
        // trackingSupplyIndex = 0;
        // trackingBorrowIndex = 0;
    }

    /**
     * @notice Get the number of assets this contract actually supports
     * @dev Read from the asset list, so a newly listed asset needs no Comet upgrade
     * @return The number of assets
     */
    function numAssets() override public view returns (uint8) {
        return assetList.numAssets();
    }

    /**
     * @notice Get the max number of assets the asset list can hold
     * @dev Kept for backward compatibility; the cap belongs to the asset list
     * @return The max number of assets
     */
    function maxAssets() override external view returns (uint8) {
        return assetList.MAX_ASSETS();
    }

    /**
     * @notice Get the i-th asset info, according to the order they were passed in originally
     * @param i The index of the asset info to get
     * @return The asset info object
     */
    function getAssetInfo(uint8 i) override public view returns (AssetInfo memory) {
        return assetList.getAssetInfo(i);
    }

    /**
     * @dev Determine index of asset that matches given address
     */
    function getAssetInfoByAddress(address asset) override public view returns (AssetInfo memory) {
        return assetList.getAssetInfoByAddress(asset);
    }

    /**
     * @return The current timestamp
     **/
    function getNowInternal() virtual internal view returns (uint40) {
        if (block.timestamp >= 2**40) revert TimestampTooLarge();
        return uint40(block.timestamp);
    }

    /**
     * @dev Calculate accrued interest indices for base token supply and borrows
     **/
    function accruedInterestIndices(uint timeElapsed) internal view returns (uint64, uint64) {
        uint64 baseSupplyIndex_ = baseSupplyIndex;
        uint64 baseBorrowIndex_ = baseBorrowIndex;
        if (timeElapsed > 0) {
            uint utilization = getUtilization();
            uint supplyRate = getSupplyRate(utilization);
            uint borrowRate = getBorrowRate(utilization);
            baseSupplyIndex_ += safe64(mulFactor(baseSupplyIndex_, supplyRate * timeElapsed));
            baseBorrowIndex_ += safe64(mulFactor(baseBorrowIndex_, borrowRate * timeElapsed));
        }

        return (baseSupplyIndex_, baseBorrowIndex_);
    }

    /**
     * @dev Accrue interest (and rewards) in base token supply and borrows
     **/
    function accrueInternal() internal {
        uint40 now_ = getNowInternal();
        uint timeElapsed = uint256(now_ - lastAccrualTime);
        if (timeElapsed > 0) {
            (baseSupplyIndex, baseBorrowIndex) = accruedInterestIndices(timeElapsed);
            if (totalSupplyBase >= baseMinForRewards) {
                trackingSupplyIndex += safe64(divBaseWei(baseTrackingSupplySpeed * timeElapsed, totalSupplyBase));
            }
            if (totalBorrowBase >= baseMinForRewards) {
                trackingBorrowIndex += safe64(divBaseWei(baseTrackingBorrowSpeed * timeElapsed, totalBorrowBase));
            }
            lastAccrualTime = now_;
        }
    }

    /**
     * @dev Accrue interest and rewards for an account
     * @param account The account to accrue interest and rewards for
     * @dev Function is internal to allow accrual for account inside supplying, transferring and borrowing collateral functions
     */
    function accrueAccountInternal(address account) internal {
        accrueInternal();

        UserBasic memory basic = userBasic[account];
        updateBasePrincipal(account, basic, basic.principal);
    }

    /**
     * @notice Accrue interest and rewards for an account
     * @param account The account to accrue interest and rewards for
     * @dev This function is splitted to allow accrueAccountInternal to be called from other functions
     **/
    function accrueAccount(address account) override external {
        accrueAccountInternal(account);
    }

    /**
     * @dev Note: Does not accrue interest first
     * @param utilization The utilization to check the supply rate for
     * @return The per second supply rate at `utilization`
     */
    function getSupplyRate(uint utilization) override public view returns (uint64) {
        /// No supply - no supply interest
        if (totalSupplyBase == 0) return 0;

        /// In several situations new market with reserves and have lenders, but may not have borrows
        /// In such case, lenders will farm on this market on the base supply per second, until reserves are exhausted
        /// So, we limit the farming possibility by the size of reserves:
        /// - for the new market with no borrows, the balance consists of reserves and supplied base asset
        /// - totalSupply() will grow based on the base rate until it will reach the available balance
        /// - once it happens - we cut off the supply rate to avoid illiquidity (when lenders will not be able to
        ///   withdraw as there is no tokens on the Comet balance
        if (utilization == 0 && supplyPerSecondInterestRateBase != 0) {
            if (presentValueSupply(baseSupplyIndex, totalSupplyBase) >= IERC20NonStandard(baseToken).balanceOf(address(this))) return 0;
        }

        if (utilization <= supplyKink) {
            // interestRateBase + interestRateSlopeLow * utilization
            return safe64(supplyPerSecondInterestRateBase + mulFactor(supplyPerSecondInterestRateSlopeLow, utilization));
        } else {
            // interestRateBase + interestRateSlopeLow * kink + interestRateSlopeHigh * (utilization - kink)
            return safe64(supplyPerSecondInterestRateBase + mulFactor(supplyPerSecondInterestRateSlopeLow, supplyKink) + mulFactor(supplyPerSecondInterestRateSlopeHigh, (utilization - supplyKink)));
        }
    }

    /**
     * @dev Note: Does not accrue interest first
     * @param utilization The utilization to check the borrow rate for
     * @return The per second borrow rate at `utilization`
     */
    function getBorrowRate(uint utilization) override public view returns (uint64) {
         /// No borrow - no borrow interest
        if (totalBorrowBase == 0) return 0;

        if (utilization <= borrowKink) {
            // interestRateBase + interestRateSlopeLow * utilization
            return safe64(borrowPerSecondInterestRateBase + mulFactor(borrowPerSecondInterestRateSlopeLow, utilization));
        } else {
            // interestRateBase + interestRateSlopeLow * kink + interestRateSlopeHigh * (utilization - kink)
            return safe64(borrowPerSecondInterestRateBase + mulFactor(borrowPerSecondInterestRateSlopeLow, borrowKink) + mulFactor(borrowPerSecondInterestRateSlopeHigh, (utilization - borrowKink)));
        }
    }

    /**
     * @dev Note: Does not accrue interest first
     * @return The utilization rate of the base asset
     */
    function getUtilization() override public view returns (uint) {
        uint totalSupply_ = presentValueSupply(baseSupplyIndex, totalSupplyBase);
        uint totalBorrow_ = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
        if (totalSupply_ == 0) {
            return 0;
        } else {
            return totalBorrow_ * FACTOR_SCALE / totalSupply_;
        }
    }

    /**
     * @notice Get the current price from a feed
     * @param priceFeed The address of a price feed
     * @return The price, scaled by `PRICE_SCALE`
     */
    function getPrice(address priceFeed) override public view returns (uint256) {
        (, int price, , , ) = IPriceFeed(priceFeed).latestRoundData();
        if (price <= 0) revert BadPrice();
        return uint256(price);
    }

    /**
     * @notice Gets the total balance of protocol collateral reserves for an asset
     * @dev Note: Reverts if collateral reserves are somehow negative, which should not be possible
     * @param asset The collateral asset
     */
    function getCollateralReserves(address asset) override public view returns (uint) {
        return IERC20NonStandard(asset).balanceOf(address(this)) - totalsCollateral[asset].totalSupplyAsset;
    }

    /**
     * @notice Gets the total amount of protocol reserves of the base asset
     */
    function getReserves() override public view returns (int) {
        (uint64 baseSupplyIndex_, uint64 baseBorrowIndex_) = accruedInterestIndices(getNowInternal() - lastAccrualTime);
        uint balance = IERC20NonStandard(baseToken).balanceOf(address(this));
        uint totalSupply_ = presentValueSupply(baseSupplyIndex_, totalSupplyBase);
        uint totalBorrow_ = presentValueBorrow(baseBorrowIndex_, totalBorrowBase);
        return signed256(balance) - signed256(totalSupply_) + signed256(totalBorrow_);
    }

    /**
     * @notice Check whether an account has enough collateral to borrow
     * @param account The address to check
     * @return Whether the account is minimally collateralized enough to borrow
     */
    function isBorrowCollateralized(address account) override public view returns (bool) {
        int104 principal = userBasic[account].principal;

        if (principal >= 0) {
            return true;
        }

        uint16 assetsIn = userBasic[account].assetsIn;
        uint8 _reserved = userBasic[account]._reserved;
        int liquidity = signedMulPrice(
            presentValue(principal),
            getPrice(baseTokenPriceFeed),
            uint64(baseScale)
        );

        AssetInfo memory asset;
        uint256 newAmount;
        // Read once, since the number of assets is an external call to the asset list
        uint8 numAssets_ = numAssets();
        for (uint8 i; i < numAssets_; ++i) {
            if (isInAsset(assetsIn, i, _reserved)) {
                if (liquidity >= 0) {
                    return true;
                }

                asset = getAssetInfo(i);

                // Block ALL borrow-side actions when the borrower still holds deactivated collateral.
                // This revert is intentionally broad: it prevents borrowing, withdrawing other
                // collateral, and transferring — even if the remaining active collateral would
                // pass the collateralization check on its own. The purpose is to force the
                // borrower to withdraw the deactivated collateral FIRST before doing anything
                // else (see the deactivation lifecycle comment on isCollateralDeactivated).
                //
                // If the borrower cannot withdraw the deactivated collateral without becoming
                // under-collateralized, they are stuck and must wait for liquidation.
                if (isCollateralDeactivated(asset.offset)) revert TokenIsDeactivated(asset.asset);

                // Mechanism to skip assets with no borrowing power. It avoids getPrice() call price feed,
                // so in case if excluded asset's oracle reverts (e.g. stale, broken, decommissioned),
                // it won't block the entire collateralization check, and won't paralyze borrows and transfers.
                // the asset has zero influence on their borrow capacity.
                if (asset.borrowCollateralFactor == 0) { 
                    continue; 
                }

                newAmount = mulPrice(
                    userCollateral[account][asset.asset].balance,
                    getPrice(asset.priceFeed),
                    asset.scale
                );
                liquidity += signed256(mulFactor(
                    newAmount,
                    asset.borrowCollateralFactor
                ));
            }
        }

        return liquidity >= 0;
    }

    /**
     * @notice Check whether an account has enough collateral to not be liquidated
     * @param account The address to check
     * @return Whether the account is minimally collateralized enough to not be liquidated
     *
     * @dev Intentionally does NOT check isCollateralDeactivated. Unlike isBorrowCollateralized,
     *      which reverts on deactivated collateral to block borrower actions, this function
     *      must always return a result so that liquidation remains possible. A stuck borrower
     *      who cannot withdraw deactivated collateral (see withdrawCollateral) relies on
     *      liquidation as their only exit path. If isLiquidatable reverted on deactivated
     *      collateral, the borrower would be permanently frozen with no way out.
     *
     *      When liquidateCollateralFactor is 0 for the deactivated asset, it contributes
     *      nothing to the liquidity calculation, making the account easier to liquidate.
     */
    function isLiquidatable(address account) override public view returns (bool) {
        UserBasic memory accountUser = userBasic[account];

        if (accountUser.principal >= 0) return false;

        int256 debt = signedMulPrice(
            presentValue(accountUser.principal),
            getPrice(baseTokenPriceFeed),
            uint64(baseScale)
        );

        (uint256 liquidity, ) = _getLiquidity(accountUser, account);
        return debt + int256(liquidity) < 0;
    }

    /**
     * @dev The change in principal broken into repay and supply amounts
     */
    function repayAndSupplyAmount(int104 oldPrincipal, int104 newPrincipal) internal pure returns (uint104, uint104) {
        // If the new principal is less than the old principal, then no amount has been repaid or supplied
        if (newPrincipal < oldPrincipal) return (0, 0);

        if (newPrincipal <= 0) {
            return (uint104(newPrincipal - oldPrincipal), 0);
        } else if (oldPrincipal >= 0) {
            return (0, uint104(newPrincipal - oldPrincipal));
        } else {
            return (uint104(-oldPrincipal), uint104(newPrincipal));
        }
    }

    /**
     * @dev The change in principal broken into withdraw and borrow amounts
     */
    function withdrawAndBorrowAmount(int104 oldPrincipal, int104 newPrincipal) internal pure returns (uint104, uint104) {
        // If the new principal is greater than the old principal, then no amount has been withdrawn or borrowed
        if (newPrincipal > oldPrincipal) return (0, 0);

        if (newPrincipal >= 0) {
            return (uint104(oldPrincipal - newPrincipal), 0);
        } else if (oldPrincipal <= 0) {
            return (0, uint104(oldPrincipal - newPrincipal));
        } else {
            return (uint104(oldPrincipal), uint104(-newPrincipal));
        }
    }

    /**
     * @notice Pauses different actions within Comet
     * @param supplyPaused Boolean for pausing supply actions
     * @param transferPaused Boolean for pausing transfer actions
     * @param withdrawPaused Boolean for pausing withdraw actions
     * @param absorbPaused Boolean for pausing absorb actions
     * @param buyPaused Boolean for pausing buy actions
     */
    function pause(
        bool supplyPaused,
        bool transferPaused,
        bool withdrawPaused,
        bool absorbPaused,
        bool buyPaused
    ) override external {
        if (msg.sender != governor && msg.sender != pauseGuardian) revert Unauthorized();

        pauseFlags =
            uint8(0) |
            (toUInt8(supplyPaused) << PAUSE_SUPPLY_OFFSET) |
            (toUInt8(transferPaused) << PAUSE_TRANSFER_OFFSET) |
            (toUInt8(withdrawPaused) << PAUSE_WITHDRAW_OFFSET) |
            (toUInt8(absorbPaused) << PAUSE_ABSORB_OFFSET) |
            (toUInt8(buyPaused) << PAUSE_BUY_OFFSET);

        emit PauseAction(supplyPaused, transferPaused, withdrawPaused, absorbPaused, buyPaused);
    }

    /**
     * @return Whether or not supply actions are paused
     */
    function isSupplyPaused() override public view returns (bool) {
        return toBool(pauseFlags & (uint8(1) << PAUSE_SUPPLY_OFFSET));
    }

    /**
     * @return Whether or not transfer actions are paused
     */
    function isTransferPaused() override public view returns (bool) {
        return toBool(pauseFlags & (uint8(1) << PAUSE_TRANSFER_OFFSET));
    }

    /**
     * @return Whether or not withdraw actions are paused
     */
    function isWithdrawPaused() override public view returns (bool) {
        return toBool(pauseFlags & (uint8(1) << PAUSE_WITHDRAW_OFFSET));
    }

    /**
     * @return Whether or not absorb actions are paused
     */
    function isAbsorbPaused() override public view returns (bool) {
        return toBool(pauseFlags & (uint8(1) << PAUSE_ABSORB_OFFSET));
    }

    /**
     * @return Whether or not buy actions are paused
     */
    function isBuyPaused() override public view returns (bool) {
        return toBool(pauseFlags & (uint8(1) << PAUSE_BUY_OFFSET));
    }

    /**
     * @return Whether or not lenders withdraw actions are paused
     */
    function isLendersWithdrawPaused() public view returns (bool) {
        return (extendedPauseFlags & (uint24(1) << PAUSE_LENDERS_WITHDRAW_OFFSET)) != 0;
    }

    /**
     * @return Whether or not borrowers withdraw actions are paused
     */
    function isBorrowersWithdrawPaused() public view returns (bool) {
        return (extendedPauseFlags & (uint24(1) << PAUSE_BORROWERS_WITHDRAW_OFFSET)) != 0;
    }

    /**
     * @param assetIndex The index of the asset (offset)
     * @return Whether or not collateral asset withdraw actions are paused
     */
    function isCollateralAssetWithdrawPaused(uint24 assetIndex)  public view returns (bool) {
        return (collateralsWithdrawPauseFlags & (uint24(1) << assetIndex)) != 0;
    }

    /**
     * @return Whether or not collateral withdraw actions are paused
     */
    function isCollateralWithdrawPaused() public view returns (bool) {
        return (extendedPauseFlags & (uint24(1) << PAUSE_COLLATERALS_WITHDRAW_OFFSET)) != 0;
    }

    /**
     * @return Whether or not collateral supply actions are paused
     */
    function isCollateralSupplyPaused() public view returns (bool) {
        return (extendedPauseFlags & (uint24(1) << PAUSE_COLLATERAL_SUPPLY_OFFSET)) != 0;
    }

    /**
     * @return Whether or not base supply actions are paused
     */
    function isBaseSupplyPaused() public view returns (bool) {
        return (extendedPauseFlags & (uint24(1) << PAUSE_BASE_SUPPLY_OFFSET)) != 0;
    }

    /**
     * @param assetIndex The index of the asset (offset)
     * @return Whether or not collateral asset supply actions are paused
     */
    function isCollateralAssetSupplyPaused(uint24 assetIndex) public view returns (bool) {
        return (collateralsSupplyPauseFlags & (uint24(1) << assetIndex)) != 0;
    }

    /**
     * @return Whether or not lenders transfer actions are paused
     */
    function isLendersTransferPaused() public view returns (bool) {
        return (extendedPauseFlags & (uint24(1) << PAUSE_LENDERS_TRANSFER_OFFSET)) != 0;
    }

    /**
     * @return Whether or not borrowers transfer actions are paused
     */
    function isBorrowersTransferPaused() public view returns (bool) {
        return (extendedPauseFlags & (uint24(1) << PAUSE_BORROWERS_TRANSFER_OFFSET)) != 0;
    }

    /**
     * @param assetIndex The index of the asset (offset)
     * @return Whether or not collateral asset transfer actions are paused
     */
    function isCollateralAssetTransferPaused(uint24 assetIndex) public view returns (bool) {
        return (collateralsTransferPauseFlags & (uint24(1) << assetIndex)) != 0;
    }

    /**
     * @return Whether or not collateral transfer actions are paused
     */
    function isCollateralTransferPaused() public view returns (bool) {
        return (extendedPauseFlags & (uint24(1) << PAUSE_COLLATERALS_TRANSFER_OFFSET)) != 0;
    }

    /**
     * @notice Check if partial liquidation is enabled
     * @return Whether partial liquidation is enabled; while it is not, absorb closes the account's debt in full
     */
    function isPartialLiquidationEnabled() public view returns (bool) {
        return (extendedPauseFlags & (uint24(1) << ENABLE_PARTIAL_LIQUIDATION_OFFSET)) != 0;
    }

    /**
     * @notice Check if a collateral asset is deactivated
     * @param assetIndex The index of the asset
     * @return Whether the collateral asset is deactivated
     *
     * Deactivation is an emergency action only. It can be called and executed
     * immediately by the pause guardian via `deactivateCollateral`.
     * When executed, the asset's bit is set in `deactivatedCollaterals`, and
     * supply and transfer for that collateral are paused.
     *
     * ─── Impact on borrowers holding deactivated collateral ─────────────────────
     *
     * If a borrower still has debt and still holds deactivated collateral, borrow-side
     * actions are blocked because `isBorrowCollateralized` reverts with
     * `TokenIsDeactivated` when that asset is encountered in `assetsIn`.
     *
     * The borrower then has two options:
     *
     *   1. Repay debt until principal is > 0 (i.e. no borrow position). This avoids
     *      collateral liquidity checks in `isBorrowCollateralized`, allowing the borrower
     *      to withdraw the deactivated collateral.
     *
     *   2. Wait for liquidation (`absorbInternal`), where collateral is seized and debt
     *      is absorbed according to the protocol's liquidation rules.
     *
     * If a user is not a borrower (no debt / principal >= 0), they can withdraw
     * deactivated collateral without these borrow-side restrictions.
     */
    function isCollateralDeactivated(uint24 assetIndex) public view returns (bool) {
        return (deactivatedCollaterals & (uint24(1) << assetIndex)) != 0;
    }

    /**
     * @dev Multiply a number by a factor
     */
    function mulFactor(uint n, uint factor) internal pure returns (uint) {
        return n * factor / FACTOR_SCALE;
    }

    /**
     * @dev Divide a number by an amount of base
     */
    function divBaseWei(uint n, uint baseWei) internal view returns (uint) {
        return n * baseScale / baseWei;
    }

    /**
     * @dev Multiply a `fromScale` quantity by a price, returning a common price quantity
     */
    function mulPrice(uint n, uint price, uint64 fromScale) internal pure returns (uint) {
        return n * price / fromScale;
    }

    /**
     * @dev Multiply a signed `fromScale` quantity by a price, returning a common price quantity
     */
    function signedMulPrice(int n, uint price, uint64 fromScale) internal pure returns (int) {
        return n * signed256(price) / int256(uint256(fromScale));
    }

    /**
     * @dev Divide a common price quantity by a price, returning a `toScale` quantity
     */
    function divPrice(uint n, uint price, uint64 toScale) internal pure returns (uint) {
        return n * toScale / price;
    }

    /**
     * @dev Whether user has a non-zero balance of an asset, given assetsIn flags
     * @dev _reserved is used to check bits 16-23 of assetsIn
     */
    function isInAsset(uint16 assetsIn, uint8 assetOffset, uint8 _reserved) internal pure returns (bool) {
        if (assetOffset < 16) {
            // check bit in assetsIn (for bits 0-15)
            return (assetsIn & (uint16(1) << assetOffset)) != 0;
        } else if (assetOffset < 24) {
            // check bit in reserved (for bits 16-23)
            return (_reserved & (uint8(1) << (assetOffset - 16))) != 0;
        }
        return false; // if assetOffset >= 24 (should not happen)
    }

    /**
     * @dev Update assetsIn bit vector if user has entered or exited an asset
     */
    function updateAssetsIn(
        address account,
        AssetInfo memory assetInfo,
        uint128 initialUserBalance,
        uint128 finalUserBalance
    ) internal {
        if (initialUserBalance == 0 && finalUserBalance != 0) {
            // set bit for asset
            if (assetInfo.offset < 16) {
                // set bit in assetsIn for bits 0-15
                userBasic[account].assetsIn |= (uint16(1) << assetInfo.offset);
            } else if (assetInfo.offset < 24) {
                // set bit in _reserved for bits 16-23
                userBasic[account]._reserved |= (uint8(1) << (assetInfo.offset - 16));
            }
        } else if (initialUserBalance != 0 && finalUserBalance == 0) {
            // clear bit for asset
            if (assetInfo.offset < 16) {
                // clear bit in assetsIn for bits 0-15
                userBasic[account].assetsIn &= ~(uint16(1) << assetInfo.offset);
            } else if (assetInfo.offset < 24) {
                // clear bit in _reserved for bits 16-23
                userBasic[account]._reserved &= ~(uint8(1) << (assetInfo.offset - 16));
            }
        }
    }

    /**
     * @dev Write updated principal to store and tracking participation
     */
    function updateBasePrincipal(address account, UserBasic memory basic, int104 principalNew) internal {
        int104 principal = basic.principal;
        basic.principal = principalNew;

        if (principal >= 0) {
            uint indexDelta = uint256(trackingSupplyIndex - basic.baseTrackingIndex);
            basic.baseTrackingAccrued += safe64(uint104(principal) * indexDelta / trackingIndexScale / accrualDescaleFactor);
        } else {
            uint indexDelta = uint256(trackingBorrowIndex - basic.baseTrackingIndex);
            basic.baseTrackingAccrued += safe64(uint104(-principal) * indexDelta / trackingIndexScale / accrualDescaleFactor);
        }

        if (principalNew >= 0) {
            basic.baseTrackingIndex = trackingSupplyIndex;
        } else {
            basic.baseTrackingIndex = trackingBorrowIndex;
        }

        userBasic[account] = basic;
    }

    /**
     * @dev Safe ERC20 transfer in and returns the final amount transferred (taking into account any fees)
     * @dev Note: Safely handles non-standard ERC-20 tokens that do not return a value. See here: https://medium.com/coinmonks/missing-return-value-bug-at-least-130-tokens-affected-d67bf08521ca
     */
    function doTransferIn(address asset, address from, uint amount) internal returns (uint) {
        uint256 preTransferBalance = IERC20NonStandard(asset).balanceOf(address(this));
        IERC20NonStandard(asset).transferFrom(from, address(this), amount);
        bool success;
        assembly ("memory-safe") {
            switch returndatasize()
                case 0 {                       // This is a non-standard ERC-20
                    success := not(0)          // set success to true
                }
                case 32 {                      // This is a compliant ERC-20
                    returndatacopy(0, 0, 32)
                    success := mload(0)        // Set `success = returndata` of override external call
                }
                default {                      // This is an excessively non-compliant ERC-20, revert.
                    revert(0, 0)
                }
        }
        if (!success) revert TransferInFailed();
        return IERC20NonStandard(asset).balanceOf(address(this)) - preTransferBalance;
    }

    /**
     * @dev Safe ERC20 transfer out
     * @dev Note: Safely handles non-standard ERC-20 tokens that do not return a value. See here: https://medium.com/coinmonks/missing-return-value-bug-at-least-130-tokens-affected-d67bf08521ca
     */
    function doTransferOut(address asset, address to, uint amount) internal {
        IERC20NonStandard(asset).transfer(to, amount);
        bool success;
        assembly ("memory-safe") {
            switch returndatasize()
                case 0 {                       // This is a non-standard ERC-20
                    success := not(0)          // set success to true
                }
                case 32 {                      // This is a compliant ERC-20
                    returndatacopy(0, 0, 32)
                    success := mload(0)        // Set `success = returndata` of override external call
                }
                default {                      // This is an excessively non-compliant ERC-20, revert.
                    revert(0, 0)
                }
        }
        if (!success) revert TransferOutFailed();
    }

    /**
     * @notice Supply an amount of asset to the protocol
     * @param asset The asset to supply
     * @param amount The quantity to supply
     */
    function supply(address asset, uint amount) override external {
        return supplyInternal(msg.sender, msg.sender, asset, amount);
    }

    /**
     * @notice Supply an amount of asset to dst
     * @param dst The address which will hold the balance
     * @param asset The asset to supply
     * @param amount The quantity to supply
     */
    function supplyTo(address dst, address asset, uint amount) override external {
        return supplyInternal(msg.sender, dst, asset, amount);
    }

    /**
     * @notice Supply an amount of asset from `from` to dst, if allowed
     * @param from The supplier address
     * @param dst The address which will hold the balance
     * @param asset The asset to supply
     * @param amount The quantity to supply
     */
    function supplyFrom(address from, address dst, address asset, uint amount) override external {
        return supplyInternal(from, dst, asset, amount);
    }

    /**
     * @dev Supply either collateral or base asset, depending on the asset, if operator is allowed
     * @dev Note: Specifying an `amount` of uint256.max will repay all of `dst`'s accrued base borrow balance
     * @dev Note: A zero amount (including uint256.max resolving to zero) reverts. A zero base amount would re-derive
     *  the principal through floor-rounded conversions and silently drop one principal unit
     */
    function supplyInternal(address from, address dst, address asset, uint amount) internal nonReentrant {
        if (isSupplyPaused()) revert Paused();
        if (!hasPermission(from, msg.sender)) revert Unauthorized();

        if (asset == baseToken) {
            if (isBaseSupplyPaused()) revert BaseSupplyPaused();
            if (amount == type(uint256).max) {
                amount = borrowBalanceOf(dst);
            }
            if (amount == 0) revert ZeroAmount();
            return supplyBase(from, dst, amount);
        } else {
            if (isCollateralSupplyPaused()) revert CollateralSupplyPaused();
            if (amount == 0) revert ZeroAmount();
            return supplyCollateral(from, dst, asset, safe128(amount));
        }
    }

    /**
     * @dev Supply an amount of base asset from `from` to dst
     */
    function supplyBase(address from, address dst, uint256 amount) internal {
        // Accrue before pulling tokens in, so that no-borrow supply rate cut-off doesn't treat pulled tokens as reserves
        accrueInternal();
        amount = doTransferIn(baseToken, from, amount);

        UserBasic memory dstUser = userBasic[dst];
        int104 dstPrincipal = dstUser.principal;
        int256 dstBalance = presentValue(dstPrincipal) + signed256(amount);
        int104 dstPrincipalNew = principalValue(dstBalance);

        (uint104 repayAmount, uint104 supplyAmount) = repayAndSupplyAmount(dstPrincipal, dstPrincipalNew);

        totalSupplyBase += supplyAmount;
        totalBorrowBase -= repayAmount;

        updateBasePrincipal(dst, dstUser, dstPrincipalNew);

        emit Supply(from, dst, amount);

        if (supplyAmount > 0) {
            emit Transfer(address(0), dst, presentValueSupply(baseSupplyIndex, supplyAmount));
        }
    }

    /**
     * @dev Supply an amount of collateral asset from `from` to dst
     */
    function supplyCollateral(address from, address dst, address asset, uint128 amount) internal {
        AssetInfo memory assetInfo = getAssetInfoByAddress(asset);
        uint8 offset = assetInfo.offset;

        if (isCollateralAssetSupplyPaused(offset)) revert CollateralAssetSupplyPaused(offset);
        accrueAccountInternal(dst);

        amount = safe128(doTransferIn(asset, from, amount));

        TotalsCollateral memory totals = totalsCollateral[asset];
        totals.totalSupplyAsset += amount;
        if (totals.totalSupplyAsset > assetInfo.supplyCap) revert SupplyCapExceeded();

        uint128 dstCollateral = userCollateral[dst][asset].balance;
        uint128 dstCollateralNew = dstCollateral + amount;

        totalsCollateral[asset] = totals;
        userCollateral[dst][asset].balance = dstCollateralNew;

        updateAssetsIn(dst, assetInfo, dstCollateral, dstCollateralNew);

        emit SupplyCollateral(from, dst, asset, amount);
    }

    /**
     * @notice ERC20 transfer an amount of base token to dst
     * @param dst The recipient address
     * @param amount The quantity to transfer
     * @return true
     */
    function transfer(address dst, uint amount) override external returns (bool) {
        transferInternal(msg.sender, msg.sender, dst, baseToken, amount);
        return true;
    }

    /**
     * @notice ERC20 transfer an amount of base token from src to dst, if allowed
     * @param src The sender address
     * @param dst The recipient address
     * @param amount The quantity to transfer
     * @return true
     */
    function transferFrom(address src, address dst, uint amount) override external returns (bool) {
        transferInternal(msg.sender, src, dst, baseToken, amount);
        return true;
    }

    /**
     * @notice Transfer an amount of asset to dst
     * @param dst The recipient address
     * @param asset The asset to transfer
     * @param amount The quantity to transfer
     */
    function transferAsset(address dst, address asset, uint amount) override external {
        return transferInternal(msg.sender, msg.sender, dst, asset, amount);
    }

    /**
     * @notice Transfer an amount of asset from src to dst, if allowed
     * @param src The sender address
     * @param dst The recipient address
     * @param asset The asset to transfer
     * @param amount The quantity to transfer
     */
    function transferAssetFrom(address src, address dst, address asset, uint amount) override external {
        return transferInternal(msg.sender, src, dst, asset, amount);
    }

    /**
     * @dev Transfer either collateral or base asset, depending on the asset, if operator is allowed
     * @dev Note: Specifying an `amount` of uint256.max will transfer all of `src`'s accrued base balance
     */
    function transferInternal(address operator, address src, address dst, address asset, uint amount) internal nonReentrant {
        if (isTransferPaused()) revert Paused();
        if (!hasPermission(src, operator)) revert Unauthorized();
        if (src == dst) revert NoSelfTransfer();

        if (asset == baseToken) {
            if (amount == type(uint256).max) {
                amount = balanceOf(src);
            }
            return transferBase(src, dst, amount);
        } else {
            if (isCollateralTransferPaused()) revert CollateralTransferPaused();
            if (amount == 0) revert ZeroAmount();
            return transferCollateral(src, dst, asset, safe128(amount));
        }
    }

    /**
     * @dev Transfer an amount of base asset from src to dst, borrowing if possible/necessary
     */
    function transferBase(address src, address dst, uint256 amount) internal {
        accrueInternal();

        // ERC-20 requires a zero-value transfer to succeed: it emits Transfer and leaves both principals as they are
        if (amount == 0) {
            emit Transfer(src, dst, 0);
            return;
        }

        UserBasic memory srcUser = userBasic[src];
        UserBasic memory dstUser = userBasic[dst];

        int104 srcPrincipal = srcUser.principal;
        int104 dstPrincipal = dstUser.principal;
        int256 srcBalance = presentValue(srcPrincipal) - signed256(amount);
        int256 dstBalance = presentValue(dstPrincipal) + signed256(amount);
        int104 srcPrincipalNew = principalValue(srcBalance);
        int104 dstPrincipalNew = principalValue(dstBalance);

        (uint104 withdrawAmount, uint104 borrowAmount) = withdrawAndBorrowAmount(srcPrincipal, srcPrincipalNew);
        (uint104 repayAmount, uint104 supplyAmount) = repayAndSupplyAmount(dstPrincipal, dstPrincipalNew);

        // Note: Instead of `total += addAmount - subAmount` to avoid underflow errors.
        totalSupplyBase = totalSupplyBase + supplyAmount - withdrawAmount;
        totalBorrowBase = totalBorrowBase + borrowAmount - repayAmount;

        updateBasePrincipal(src, srcUser, srcPrincipalNew);
        updateBasePrincipal(dst, dstUser, dstPrincipalNew);

        if (withdrawAmount > 0 && isLendersTransferPaused()) revert LendersTransferPaused();

        if (srcBalance < 0) {
            if (isBorrowersTransferPaused()) revert BorrowersTransferPaused();
            if (uint256(-srcBalance) < baseBorrowMin) revert BorrowTooSmall();
            if (!isBorrowCollateralized(src)) revert NotCollateralized();
        }

        /// @dev safeguard against the over-utilization leading to illiquidity and reserves exhaustion
        /// At this point totals are updated, so we can check resulting utilization for both lenders and borrowers.
        /// Cross-multiplication is used so that zero supply with outstanding borrows is also rejected.
        if (
            presentValueBorrow(baseBorrowIndex, totalBorrowBase) * FACTOR_SCALE >
            maxSupportedUtilization * presentValueSupply(baseSupplyIndex, totalSupplyBase)
        ) {
            revert ExceedsSupportedUtilization();
        }

        if (withdrawAmount > 0) {
            emit Transfer(src, address(0), presentValueSupply(baseSupplyIndex, withdrawAmount));
        }

        if (supplyAmount > 0) {
            emit Transfer(address(0), dst, presentValueSupply(baseSupplyIndex, supplyAmount));
        }
    }

    /**
     * @dev Transfer an amount of collateral asset from src to dst
     */
    function transferCollateral(address src, address dst, address asset, uint128 amount) internal {
        uint128 srcCollateral = userCollateral[src][asset].balance;
        uint128 dstCollateral = userCollateral[dst][asset].balance;
        uint128 srcCollateralNew = srcCollateral - amount;
        uint128 dstCollateralNew = dstCollateral + amount;

        userCollateral[src][asset].balance = srcCollateralNew;
        userCollateral[dst][asset].balance = dstCollateralNew;

        AssetInfo memory assetInfo = getAssetInfoByAddress(asset);
        uint8 offset = assetInfo.offset;

        if (isCollateralAssetTransferPaused(offset)) revert CollateralAssetTransferPaused(offset);
        accrueAccountInternal(src);
        accrueAccountInternal(dst);
        updateAssetsIn(src, assetInfo, srcCollateral, srcCollateralNew);
        updateAssetsIn(dst, assetInfo, dstCollateral, dstCollateralNew);

        if (!isBorrowCollateralized(src)) revert NotCollateralized();

        emit TransferCollateral(src, dst, asset, amount);
    }

    /**
     * @notice Withdraw an amount of asset from the protocol
     * @param asset The asset to withdraw
     * @param amount The quantity to withdraw
     */
    function withdraw(address asset, uint amount) override external {
        return withdrawInternal(msg.sender, msg.sender, msg.sender, asset, amount);
    }

    /**
     * @notice Withdraw an amount of asset to `to`
     * @param to The recipient address
     * @param asset The asset to withdraw
     * @param amount The quantity to withdraw
     */
    function withdrawTo(address to, address asset, uint amount) override external {
        return withdrawInternal(msg.sender, msg.sender, to, asset, amount);
    }

    /**
     * @notice Withdraw an amount of asset from src to `to`, if allowed
     * @param src The sender address
     * @param to The recipient address
     * @param asset The asset to withdraw
     * @param amount The quantity to withdraw
     */
    function withdrawFrom(address src, address to, address asset, uint amount) override external {
        return withdrawInternal(msg.sender, src, to, asset, amount);
    }

    /**
     * @dev Withdraw either collateral or base asset, depending on the asset, if operator is allowed
     * @dev Note: Specifying an `amount` of uint256.max will withdraw all of `src`'s accrued base balance
     */
    function withdrawInternal(address operator, address src, address to, address asset, uint amount) internal nonReentrant {
        if (isWithdrawPaused()) revert Paused();
        if (!hasPermission(src, operator)) revert Unauthorized();

        if (asset == baseToken) {
            if (amount == type(uint256).max) {
                amount = balanceOf(src);
            }
            if (amount == 0) revert ZeroAmount();
            return withdrawBase(src, to, amount);
        } else {
            if (isCollateralWithdrawPaused()) revert CollateralWithdrawPaused();
            if (amount == 0) revert ZeroAmount();
            return withdrawCollateral(src, to, asset, safe128(amount));
        }
    }

    /**
     * @dev Withdraw an amount of base asset from src to `to`, borrowing if possible/necessary
     */
    function withdrawBase(address src, address to, uint256 amount) internal {
        accrueInternal();

        UserBasic memory srcUser = userBasic[src];
        int104 srcPrincipal = srcUser.principal;
        int256 srcBalance = presentValue(srcPrincipal) - signed256(amount);
        int104 srcPrincipalNew = principalValue(srcBalance);

        (uint104 withdrawAmount, uint104 borrowAmount) = withdrawAndBorrowAmount(srcPrincipal, srcPrincipalNew);

        totalSupplyBase -= withdrawAmount;
        totalBorrowBase += borrowAmount;

        updateBasePrincipal(src, srcUser, srcPrincipalNew);

        if (withdrawAmount > 0 && isLendersWithdrawPaused()) revert LendersWithdrawPaused();

        if (srcBalance < 0) {
            if (isBorrowersWithdrawPaused()) revert BorrowersWithdrawPaused();
            if (uint256(-srcBalance) < baseBorrowMin) revert BorrowTooSmall();
            if (!isBorrowCollateralized(src)) revert NotCollateralized();
        }

        /// @dev safeguard against the over-utilization leading to illiquidity and reserves exhaustion
        /// At this point totals are updated, so we can check resulting utilization for both lenders and borrowers.
        /// Cross-multiplication is used so that zero supply with outstanding borrows is also rejected.
        if (
            presentValueBorrow(baseBorrowIndex, totalBorrowBase) * FACTOR_SCALE >
            maxSupportedUtilization * presentValueSupply(baseSupplyIndex, totalSupplyBase)
        ) {
            revert ExceedsSupportedUtilization();
        }

        doTransferOut(baseToken, to, amount);

        emit Withdraw(src, to, amount);

        if (withdrawAmount > 0) {
            emit Transfer(src, address(0), presentValueSupply(baseSupplyIndex, withdrawAmount));
        }
    }

    /**
     * @dev Withdraw an amount of collateral asset from src to `to`
     *
     * Note on deactivated collateral:
     *   This is the path a borrower must use to remove deactivated collateral from their
     *   account before they can resume normal operations (see deactivation lifecycle on
     *   isCollateralDeactivated). If the borrower withdraws ALL of the deactivated asset,
     *   updateAssetsIn clears its bit from `assetsIn`, so the subsequent
     *   isBorrowCollateralized call no longer encounters the deactivated asset.
     *
     *   However, if removing the deactivated collateral leaves the borrower under-
     *   collateralized (remaining active collateral is insufficient for the borrow),
     *   isBorrowCollateralized reverts with NotCollateralized — the borrower is stuck.
     *   In this case the borrower has no choice but to wait for liquidation, which will
     *   seize all collateral (including deactivated) and absorb the debt.
     */
    function withdrawCollateral(address src, address to, address asset, uint128 amount) internal {
        accrueAccountInternal(src);
        
        uint128 srcCollateral = userCollateral[src][asset].balance;
        uint128 srcCollateralNew = srcCollateral - amount;

        totalsCollateral[asset].totalSupplyAsset -= amount;
        userCollateral[src][asset].balance = srcCollateralNew;

        AssetInfo memory assetInfo = getAssetInfoByAddress(asset);
        uint8 offset = assetInfo.offset;
        if (isCollateralAssetWithdrawPaused(offset)) revert CollateralAssetWithdrawPaused(offset);

        updateAssetsIn(src, assetInfo, srcCollateral, srcCollateralNew);

        if (!isBorrowCollateralized(src)) revert NotCollateralized();

        doTransferOut(asset, to, amount);

        emit WithdrawCollateral(src, to, asset, amount);
    }

    /**
     * @notice Absorb a list of underwater accounts onto the protocol balance sheet
     * @param absorber The recipient of the incentive paid to the caller of absorb
     * @param accounts The list of underwater accounts to absorb
     */
    function absorb(address absorber, address[] calldata accounts) override external {
        if (isAbsorbPaused()) revert Paused();

        uint256 startGas = gasleft();
        accrueInternal();

        for (uint256 i; i < accounts.length; ) {
            absorbInternal(absorber, accounts[i]);
            unchecked { ++i; }
        }
        uint256 gasUsed = startGas - gasleft();

        // Note: liquidator points are an imperfect tool for governance,
        //  to be used while evaluating strategies for incentivizing absorption.
        // Using gas price instead of base fee would more accurately reflect spend,
        //  but is also subject to abuse if refunds were to be given automatically.
        LiquidatorPoints memory points = liquidatorPoints[absorber];
        points.numAbsorbs++;
        points.numAbsorbed += safe64(accounts.length);
        points.approxSpend += safe128(gasUsed * block.basefee);
        liquidatorPoints[absorber] = points;
    }

    /**
    * @notice Seizes collateral assets one by one until the account reaches target health factor
    *         or all debt is fully repaid. Any unrecoverable shortfall is written off
    *         as bad debt absorbed by the protocol
    * Note on deactivated collateral:
    *        Deactivation is ignored here: a deactivated asset is valued and seized like an active one,
    *        since liquidation is the only exit for a borrower whose borrow-side actions revert with
    *        TokenIsDeactivated. Its factors decide what happens to it:
    *        - liquidationFactor == 0: never priced or seized. The asset stays with the borrower and does
    *          not offset the debt; debt the other collateral cannot cover is written off.
    *        - liquidateCollateralFactor == 0: left out of the health factor and never priced, so if the
    *          loop reaches it, the whole balance is seized with no credit against the debt.
    * @dev Iterates over account collateral assets in index order. It handles the following liquidation cases:
    *      - partial liquidation when collateral can restore the account to the target health factor;
    *      - full liquidation when the account must be totally liquidated;
    *      - bad debt write-off when collateral cannot cover the account debt;
    *      - minimum debt handling when the remaining borrow falls below the configured borrow minimum.
    * @param absorber The recipient of the incentive paid to the caller of absorb()
    * @param account  The underwater account whose collateral and debt are being absorbed
    */
    function absorbInternal(address absorber, address account) internal {
        UserBasic memory accountUser = userBasic[account];
        int256 oldBalance = presentValue(accountUser.principal);
        bool partialEnabled = isPartialLiquidationEnabled();

        if (accountUser.principal > 0) revert NotLiquidatable();

        // replicate isLiquidatable() and cache collateral prices for this function execution.
        // The LCF-weighted value answers both questions at once: whether the account has fallen through
        // the liquidation threshold, and what the seizure below has to lift it back above.
        (uint256 totalCollateralizedValue, uint256[] memory collateralPrices) = _getLiquidity(accountUser, account);
        // cache base asset price
        uint256 basePrice = getPrice(baseTokenPriceFeed);

        uint256 debtRemainingValue = mulPrice(uint256(-oldBalance), basePrice, uint64(baseScale));
        if (debtRemainingValue <= totalCollateralizedValue) revert NotLiquidatable();

        uint256 minDebtValue = mulPrice(baseBorrowMin, basePrice, uint64(baseScale));

        AssetInfo memory collateralInfo;
        uint256 collateralAmount;
        uint256 collateralValue;
        uint256 wantedCollateralValue;
        uint256 seizedAmount;
        uint256 seizedValue;

        for (uint8 i; i < collateralPrices.length; ++i) {
            if (debtRemainingValue == 0) break;
            if (!isInAsset(accountUser.assetsIn, i, accountUser._reserved)) continue;

            collateralInfo = getAssetInfo(i);

            // Skip non-liquidatable assets - we must not seize collaterals with LF = 0:
            // 1. The collateral remains with the borrower: non-liquidatable assets should
            //    not be absorbed, and their value should not offset the account's debt.
            // 2. Avoids calling getPrice(): if the oracle is disabled or reverting,
            //    it would otherwise block liquidation even for assets that *should* be seized.
            if (collateralInfo.liquidationFactor == 0) continue;

            collateralAmount = userCollateral[account][collateralInfo.asset].balance;
            collateralValue = mulPrice(collateralAmount, collateralPrices[i], collateralInfo.scale);

            // fully close the account's debt.
            // If collateral is sufficient to cover the remaining debt, seize only as much as needed; otherwise seize all and move to the next asset.
            // Otherwise we derive value from the baseBorrowMin instead of comparing it directly with balance
            // as this branch can be taken at any cycle step, not just the 1st step

            if (!partialEnabled || debtRemainingValue <= minDebtValue) {
                (seizedAmount, seizedValue, wantedCollateralValue) = _processDebtClosing(debtRemainingValue, collateralInfo, collateralPrices[i], collateralAmount);
            }
            else if (mulFactor(debtRemainingValue, targetHealthFactor) <= totalCollateralizedValue) {
                // target HF is reached
                break;
            }
            // Calculate the collateral value S to seize in order to restore the account to targetHF
            //   HF   = health factor = totalCollateralValue / debt
            //   LF   = liquidationFactor (penalty to seized collateral)
            //   LCF  = liquidateCollateralFactor (the liquidation threshold HF is measured against)
            //
            // After seizing of one collateral of value S, debt is reduced by: S * LF
            // The account's collateral value counted against the threshold is reduced by: S * LCF
            // So, expected HF (which we want to be targetHF) after seizing collateral of value S:
            //   targetHF = (totalCollateralValue - S * LCF) / (debt - S * LF)
            //
            // After solving the formula for S:
            //   S = (targetHF * debt - totalCollateralValue) / (targetHF * LF - LCF)
            //
            // The denominator is always positive since with targetHF >= 1:
            //   LF * targetHF >= LF > LCF (enforced in Configurator)
            else {
                // Both carry an extra FACTOR_SCALE, which keeps the solve below to a single division.
                uint256 collateralizationGap = debtRemainingValue * targetHealthFactor - totalCollateralizedValue * FACTOR_SCALE;
                uint256 gapClosedPerSeizedValue = uint256(collateralInfo.liquidationFactor) * targetHealthFactor
                                    - uint256(collateralInfo.liquidateCollateralFactor) * FACTOR_SCALE;

                wantedCollateralValue = ceilDiv(collateralizationGap * FACTOR_SCALE, gapClosedPerSeizedValue);

                // we do not want more collateral than user's debt, though we must descale the value by penalty
                uint256 maxWantedCollateralValue = debtRemainingValue * FACTOR_SCALE / collateralInfo.liquidationFactor;
                if (wantedCollateralValue > maxWantedCollateralValue) wantedCollateralValue = maxWantedCollateralValue;

                // So, we want to seize a collateral of value calculated above.
                //   if user has more collateral than we want, we seize only calculated value
                //   if user has less collateral value than we want - we seize what we can and move to the next collateral
                if (wantedCollateralValue < collateralValue) {
                    // Collateral is seized in whole units, so the value above has to become an amount.
                    // Round up: rounding down would take less than is needed to cover the debt, and no
                    // later collateral makes up that shortfall. The branch condition keeps the rounded
                    // amount within the account's balance.
                    seizedAmount = ceilDiv(wantedCollateralValue * collateralInfo.scale, collateralPrices[i]);

                    // Rounding up means the amount taken is worth slightly more than was asked for, so
                    // restate the wanted value as what that amount is actually worth. This figure is what
                    // the seizure reports, and it has to match the balance the account loses.
                    wantedCollateralValue = mulPrice(seizedAmount, collateralPrices[i], collateralInfo.scale);

                    // From seizedAmount, not from the line above: that one is truncated, and crediting
                    // through it repays less than was seized.
                    seizedValue = ceilDiv(
                        seizedAmount * collateralPrices[i] * collateralInfo.liquidationFactor,
                        uint256(collateralInfo.scale) * FACTOR_SCALE
                    );
                    // Nothing bounds this one: a whole collateral unit can be worth more than is left
                    // owing, and the subtraction below would underflow.
                    if (seizedValue > debtRemainingValue) seizedValue = debtRemainingValue;

                    // we can fall below minDebt at this step, so check it on current iteration
                    if (debtRemainingValue - seizedValue <= minDebtValue) {
                        (seizedAmount, seizedValue, wantedCollateralValue) = _processDebtClosing(debtRemainingValue, collateralInfo, collateralPrices[i], collateralAmount);
                    }
                } else {
                    seizedAmount = collateralAmount;
                    seizedValue = (collateralAmount * collateralPrices[i] * collateralInfo.liquidationFactor) / (uint256(collateralInfo.scale) * FACTOR_SCALE);

                    wantedCollateralValue = collateralValue;
                }
            }
            if (seizedAmount != 0) {
                emit AbsorbCollateral(absorber, account, collateralInfo.asset, seizedAmount, wantedCollateralValue);

                // Collaterals storage update
                userCollateral[account][collateralInfo.asset].balance -= safe128(seizedAmount);
                totalsCollateral[collateralInfo.asset].totalSupplyAsset -= safe128(seizedAmount);
                updateAssetsIn(account, collateralInfo, uint128(collateralAmount), userCollateral[account][collateralInfo.asset].balance);
            }
            
            // cycle values update
            totalCollateralizedValue -= (seizedAmount * collateralPrices[i] * collateralInfo.liquidateCollateralFactor) / (uint256(collateralInfo.scale) * FACTOR_SCALE);
            debtRemainingValue -= seizedValue;
        }

        // After the liquidation user can either have debt closed (balance == 0) or "healthy" debt (negative balance)
        int256 newBalance = -signed256(divPrice(debtRemainingValue, basePrice, uint64(baseScale)));

        // If balance is negative but not "healthy" - bad debt occurred. (no asset brought HF to targetHF)
        // Zero out any residual shortfall as bad debt absorbed by the protocol.
        if (newBalance < 0 && totalCollateralizedValue == 0) {
            newBalance = 0;
        }
        uint256 basePaidOut = unsigned256(newBalance - oldBalance); // Base tokens effectively paid out to the account

        // Updates debt and principal of an absorbed account
        // Reload the account: updateAssetsIn() changed assetsIn in storage, and updateBasePrincipal() writes the whole struct back
        accountUser = userBasic[account];
        int104 oldPrincipal = accountUser.principal;
        int104 newPrincipal = principalValue(newBalance);

        updateBasePrincipal(account, accountUser, newPrincipal);

        totalBorrowBase -= uint104(newPrincipal - oldPrincipal);

        emit AbsorbDebt(absorber, account, basePaidOut, mulPrice(basePaidOut, basePrice, uint64(baseScale)));
    }

    /**
    * @notice The internal method which abstracts the account's collateral value calculation
    * @param account The account's cached UserBasic
    * @param accountAddress The address of the account
    * @return liquidity liquidation-threshold-weighted sum of collateral USD value for the account
    * @return collateralPrices array of cached collaterals prices
    */
    function _getLiquidity(UserBasic memory account, address accountAddress) internal view returns (uint256 liquidity, uint256[] memory collateralPrices) {
        uint16 assetsIn = account.assetsIn;
        uint8 _reserved = account._reserved;
        uint128 collateralBalance;
        AssetInfo memory asset;

        // Read once, since the number of assets is an external call to the asset list
        uint8 numAssets_ = numAssets();
        collateralPrices = new uint256[](numAssets_);
        for (uint8 i; i < numAssets_; ++i) {
            if (isInAsset(assetsIn, i, _reserved)) {
                asset = getAssetInfo(i);

                // Note: Intentionally skip isCollateralDeactivated() check: this method is for liquidation only, so we
                // only need the collaterized value. The user should still be able to liquidate the deactivated asset

                // Skip assets that do not count toward the liquidation threshold. It avoids getPrice() call for price feed
                // so in case if excluded asset's oracle reverts (e.g. stale, broken, decommissioned),
                // it won't block the entire liquidation check, and won't paralyze liquidations of accounts which hold it.
                if (asset.liquidateCollateralFactor == 0) continue;

                collateralPrices[i] = getPrice(asset.priceFeed);
                collateralBalance = userCollateral[accountAddress][asset.asset].balance;

                liquidity += (collateralBalance * collateralPrices[i] * asset.liquidateCollateralFactor) / (uint256(asset.scale) * FACTOR_SCALE);
            }
        }
    }

    /**
    * @notice Internal helper used in absorbInternal() per-collateral cycle
    * @param debtRemainingValue The account's debt value left to cover
    * @param collateralInfo The collateral's asset configuration
    * @param collateralPrice The collateral's cached price
    * @param collateralAmount The account's balance of the collateral
    * @return seizedAmount Collateral amount to cover the debt
    * @return seizedValue Collateral value scaled by LF, which covers the debt
    * @return wantedCollateralValue seizedAmount * collateral price
    */
    function _processDebtClosing(
        uint256 debtRemainingValue,
        AssetInfo memory collateralInfo,
        uint256 collateralPrice,
        uint256 collateralAmount
    ) internal pure returns (uint256 seizedAmount, uint256 seizedValue, uint256 wantedCollateralValue) {
        wantedCollateralValue = mulPrice(collateralAmount, collateralPrice, collateralInfo.scale);

        // One division rather than mulFactor(mulPrice(...)), which truncates twice and can come out a unit short.
        uint256 collateralValueLeft = (collateralAmount * collateralPrice * collateralInfo.liquidationFactor) / (uint256(collateralInfo.scale) * FACTOR_SCALE);

        if (debtRemainingValue < collateralValueLeft) {
            // Up: the whole debt is credited below, so anything truncated here is debt forgiven
            // against collateral that was never taken. The branch condition bounds it.
            seizedAmount = ceilDiv(
                debtRemainingValue * FACTOR_SCALE * collateralInfo.scale,
                collateralInfo.liquidationFactor * collateralPrice
            );

            seizedValue = debtRemainingValue;
            wantedCollateralValue = mulPrice(seizedAmount, collateralPrice, collateralInfo.scale);
        } else {
            // Collateral is insufficient for full closure — seize all and continue to the next asset.
            seizedAmount = collateralAmount;
            seizedValue = collateralValueLeft;
        }
    }

    /**
     * @notice Buy collateral from the protocol using base tokens, increasing protocol reserves
       A minimum collateral amount should be specified to indicate the maximum slippage acceptable for the buyer.
     * @param asset The asset to buy
     * @param minAmount The minimum amount of collateral tokens that should be received by the buyer
     * @param baseAmount The amount of base tokens used to buy the collateral
     * @param recipient The recipient address
     */
    function buyCollateral(address asset, uint minAmount, uint baseAmount, address recipient) override external nonReentrant {
        if (isBuyPaused()) revert Paused();

        int reserves = getReserves();
        if (reserves >= 0 && uint(reserves) >= targetReserves) revert NotForSale();

        // Note: Re-entrancy can skip the reserves check above on a second buyCollateral call.
        baseAmount = doTransferIn(baseToken, msg.sender, baseAmount);

        uint collateralAmount = quoteCollateral(asset, baseAmount);
        if (collateralAmount < minAmount) revert TooMuchSlippage();
        if (collateralAmount > getCollateralReserves(asset)) revert InsufficientReserves();

        // Note: Pre-transfer hook can re-enter buyCollateral with a stale collateral ERC20 balance.
        //  Assets should not be listed which allow re-entry from pre-transfer now, as too much collateral could be bought.
        //  This is also a problem if quoteCollateral derives its discount from the collateral ERC20 balance.
        doTransferOut(asset, recipient, safe128(collateralAmount));

        emit BuyCollateral(msg.sender, asset, baseAmount, collateralAmount);
    }

    /**
     * @notice Gets the quote for a collateral asset in exchange for an amount of base asset
     * @param asset The collateral asset to get the quote for
     * @param baseAmount The amount of the base asset to get the quote for
     * @return The quote in terms of the collateral asset
     */
    function quoteCollateral(address asset, uint baseAmount) override public view returns (uint) {
        AssetInfo memory assetInfo = getAssetInfoByAddress(asset);

        // NOTE: This getPrice() call is intentionally left unguarded. Unlike isBorrowCollateralized
        // and isLiquidatable — where we skip zero-factor assets to prevent a broken price feed
        // from paralyzing collateral checks — quoteCollateral is only called from buyCollateral,
        // which is a voluntary action by an external buyer. If the asset's price feed is disabled
        // or reverting, it is acceptable (and safer) for the quote to revert: the protocol should
        // not sell collateral whose price it cannot verify.
        uint256 assetPriceDiscounted = getPrice(assetInfo.priceFeed);

        // Only apply the store front discount for assets that participate in liquidation
        // (i.e. liquidationFactor > 0). Assets with liquidationFactor == 0 are non-liquidatable:
        // they are skipped during absorption (see absorbInternal) and therefore should not
        // receive a liquidation discount when purchased via buyCollateral.
        //
        // Additionally, if liquidationFactor == 0 the discount math would compute
        // discountFactor = storeFrontPriceFactor * (FACTOR_SCALE - 0) / FACTOR_SCALE
        //                = storeFrontPriceFactor,
        // and when storeFrontPriceFactor == FACTOR_SCALE (100%) that yields
        // assetPrice = assetPrice * (FACTOR_SCALE - FACTOR_SCALE) / FACTOR_SCALE = 0,
        // which would cause a division-by-zero revert in the return statement below.
        //
        // By skipping the discount, the protocol sells such collateral at the fair oracle
        // price — no liquidation incentive is needed for non-liquidatable assets.
        // Market price will be used if liquidationFactor == 0   
        if (assetInfo.liquidationFactor != 0) {
            // Store front discount is derived from the collateral asset's liquidationFactor and storeFrontPriceFactor
            // discount = storeFrontPriceFactor * (1e18 - liquidationFactor)
            uint256 discountFactor = mulFactor(storeFrontPriceFactor, FACTOR_SCALE - assetInfo.liquidationFactor);
            assetPriceDiscounted = mulFactor(assetPriceDiscounted, FACTOR_SCALE - discountFactor);
        }

        uint256 basePrice = getPrice(baseTokenPriceFeed);
        // # of collateral assets
        // = (TotalValueOfBaseAmount / DiscountedPriceOfCollateralAsset) * assetScale
        // = ((basePrice * baseAmount / baseScale) / assetPrice) * assetScale
        return basePrice * baseAmount * assetInfo.scale / assetPriceDiscounted / baseScale;
    }

    /**
     * @notice Withdraws base token reserves if called by the governor
     * @param to An address of the receiver of withdrawn reserves
     * @param amount The amount of reserves to be withdrawn from the protocol
     */
    function withdrawReserves(address to, uint amount) override external {
        if (msg.sender != governor) revert Unauthorized();

        int reserves = getReserves();
        if (reserves < 0 || amount > unsigned256(reserves)) revert InsufficientReserves();

        doTransferOut(baseToken, to, amount);

        emit WithdrawReserves(to, amount);
    }

    /**
     * @notice Sets Comet's ERC20 allowance of an asset for a manager
     * @dev Only callable by governor
     * @dev Note: Setting the `asset` as Comet's address will allow the manager
     * to withdraw from Comet's Comet balance
     * @dev Note: For USDT, if there is non-zero prior allowance, it must be reset to 0 first before setting a new value in proposal
     * @param asset The asset that the manager will gain approval of
     * @param manager The account which will be allowed or disallowed
     * @param amount The amount of an asset to approve
     */
    function approveThis(address manager, address asset, uint amount) override external {
        if (msg.sender != governor) revert Unauthorized();

        IERC20NonStandard(asset).approve(manager, amount);
    }

    /**
     * @notice Get the total number of tokens in circulation
     * @dev Note: uses updated interest indices to calculate
     * @return The supply of tokens
     **/
    function totalSupply() override external view returns (uint256) {
        (uint64 baseSupplyIndex_, ) = accruedInterestIndices(getNowInternal() - lastAccrualTime);
        return presentValueSupply(baseSupplyIndex_, totalSupplyBase);
    }

    /**
     * @notice Get the total amount of debt
     * @dev Note: uses updated interest indices to calculate
     * @return The amount of debt
     **/
    function totalBorrow() override external view returns (uint256) {
        (, uint64 baseBorrowIndex_) = accruedInterestIndices(getNowInternal() - lastAccrualTime);
        return presentValueBorrow(baseBorrowIndex_, totalBorrowBase);
    }

    /**
     * @notice Query the current positive base balance of an account or zero
     * @dev Note: uses updated interest indices to calculate
     * @param account The account whose balance to query
     * @return The present day base balance magnitude of the account, if positive
     */
    function balanceOf(address account) override public view returns (uint256) {
        (uint64 baseSupplyIndex_, ) = accruedInterestIndices(getNowInternal() - lastAccrualTime);
        int104 principal = userBasic[account].principal;
        return principal > 0 ? presentValueSupply(baseSupplyIndex_, unsigned104(principal)) : 0;
    }

    /**
     * @notice Query the current negative base balance of an account or zero
     * @dev Note: uses updated interest indices to calculate
     * @param account The account whose balance to query
     * @return The present day base balance magnitude of the account, if negative
     */
    function borrowBalanceOf(address account) override public view returns (uint256) {
        (, uint64 baseBorrowIndex_) = accruedInterestIndices(getNowInternal() - lastAccrualTime);
        int104 principal = userBasic[account].principal;
        return principal < 0 ? presentValueBorrow(baseBorrowIndex_, unsigned104(-principal)) : 0;
    }

    /**
     * @notice Fallback to calling the extension delegate for everything else
     */
    fallback() external payable {
        address delegate = extensionDelegate;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, 0, calldatasize())
            let result := delegatecall(gas(), delegate, ptr, calldatasize(), 0, 0)
            returndatacopy(ptr, 0, returndatasize())
            switch result
            case 0 { revert(ptr, returndatasize()) }
            default { return(ptr, returndatasize()) }
        }
    }
}