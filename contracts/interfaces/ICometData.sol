// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.15;

/**
 * @title Comet Data
 * @author Woof
 * @notice Data structures used in the Comet
 * @custom:security-contact dmitriy@woof.software
 */
interface ICometData {
    /// @dev The market totals as totalsBasic() returns them. Storage keeps two deprecated reward
    ///      indexes after baseBorrowIndex (see CometStorage), which are not returned
    struct TotalsBasic {
        uint64 baseSupplyIndex;
        uint64 baseBorrowIndex;
        uint104 totalSupplyBase;
        uint104 totalBorrowBase;
        uint40 lastAccrualTime;
        uint8 pauseFlags;
    }

    struct TotalsCollateral {
        uint128 totalSupplyAsset;
        uint128 _reserved;
    }

    /// @dev The two deprecated fields held reward tracking, which was removed. They keep their place,
    ///      as removing them would shift assetsIn and _reserved; nothing reads or writes them anymore
    struct UserBasic {
        int104 principal;
        uint64 _deprecatedBaseTrackingIndex;
        uint64 _deprecatedBaseTrackingAccrued;
        uint16 assetsIn;
        uint8 _reserved;
    }

    struct UserCollateral {
        uint128 balance;
        uint128 _reserved;
    }

    struct LiquidatorPoints {
        uint32 numAbsorbs;
        uint64 numAbsorbed;
        uint128 approxSpend;
        uint32 _reserved;
    }
}
