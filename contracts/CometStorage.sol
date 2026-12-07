// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.15;

import { ICometData } from "./interfaces/ICometData.sol";

/**
 * @title Compound's Comet Storage Interface
 * @dev Versions can enforce append-only storage slots via inheritance.
 * @author Compound
 */
contract CometStorage is ICometData {

    /// @dev Aggregate variables tracked for the entire market
    uint64 internal baseSupplyIndex;
    uint64 internal baseBorrowIndex;
    /// @dev Deprecated: the reward tracking indexes, removed with reward tracking. They keep their place,
    ///      as removing them would shift every variable after them; nothing reads or writes them anymore
    uint64 internal _deprecatedTrackingSupplyIndex;
    uint64 internal _deprecatedTrackingBorrowIndex;
    uint104 internal totalSupplyBase;
    uint104 internal totalBorrowBase;
    uint40 internal lastAccrualTime;
    uint8 internal pauseFlags;

    /// @notice Aggregate variables tracked for each collateral asset
    mapping(address => TotalsCollateral) public totalsCollateral;

    /// @notice Mapping of users to accounts which may be permitted to manage the user account
    mapping(address => mapping(address => bool)) public isAllowed;

    /// @notice The next expected nonce for an address, for validating authorizations via signature
    mapping(address => uint) public userNonce;

    /// @notice Mapping of users to base principal and other basic data
    mapping(address => UserBasic) public userBasic;

    /// @notice Mapping of users to collateral data per collateral asset
    mapping(address => mapping(address => UserCollateral)) public userCollateral;

    /// @notice Mapping of magic liquidator points
    mapping(address => LiquidatorPoints) public liquidatorPoints;

    /**
     * @notice The extended pause flags represented as a bitmap
     * @dev Each bit represents a pause flag for a different action
     */
    uint24 public extendedPauseFlags;

    /**
     * @notice The collaterals withdraw pause flags represented as a bitmap
     * @dev Each bit represents a pause flag for an asset index
     */
    uint24 public collateralsWithdrawPauseFlags;

    /**
     * @notice The collaterals supply pause flags represented as a bitmap
     * @dev Each bit represents a pause flag for an asset index
     */
    uint24 public collateralsSupplyPauseFlags;

    /**
     * @notice The collaterals transfer pause flags represented as a bitmap
     * @dev Each bit represents a pause flag for an asset index
     */
    uint24 public collateralsTransferPauseFlags;

    /**
     * @notice The deactivated collaterals flags represented as a bitmap
     * @dev Each bit represents whether a collateral asset is deactivated
     */
    uint24 public deactivatedCollaterals;
}
