// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.15;

import "./ConfiguratorIntermediateStorageOptimism.sol";

/**
 * @title Compound's Configurator Contract, Intermediate version for Optimism
 * @dev Temporary implementation for the Configurator upgrade path on Optimism (ConfiguratorV1 -> ConfiguratorIntermediateOptimism -> ConfiguratorOptimism).
 *      Same as ConfiguratorIntermediate, but keeps the marketAdminPermissionChecker slot of the Optimism Configurator.
 *      It only moves the asset configs to their new storage and drops the reward fields from the Configuration,
 *      so it has nothing else of the Configurator.
 *      Delete this folder once the upgrade is deployed.
 */
contract ConfiguratorIntermediateOptimism is ConfiguratorIntermediateStorageOptimism {

    /** Custom events **/
    event AssetConfigsMigrated(address indexed cometProxy, uint256 numAssets);

    /** Custom errors **/
    error AlreadyInitialized();
    error AlreadyMigrated();
    error InvalidAddress();
    error Unauthorized();

    /**
     * @notice Constructs a new Configurator instance
     **/
    constructor() {
        // Set a high version to prevent the implementation contract from being initialized
        version = type(uint256).max;
    }

    /**
     * @notice Initializes the storage for Configurator
     * @param governor_ The address of the governor
     **/
    function initialize(address governor_) public {
        if (version != 0) revert AlreadyInitialized();
        if (governor_ == address(0)) revert InvalidAddress();

        governor = governor_;
        version = 1;
    }

    /**
     * @notice Moves the asset configs of each market from Configuration.assetConfigs to the assetConfigs mapping,
     *         and moves its Configuration to the final layout, which has no reward fields
     * @dev Note: Only callable by governor. Every field but decimals is copied, factors and supply caps included;
     *      decimals are dropped because the asset list now reads them from the token.
     *      Without the 4 reward fields, baseBorrowMin and targetReserves move up into the slot of the tracking fields,
     *      and the old slots after it are zeroed. The final Configuration reads maxSupportedUtilization and assetList
     *      from one of them, so both start at zero.
     *      Each market must be migrated exactly once: a market left out reads its tracking fields as baseBorrowMin
     *      and targetReserves
     * @param comets The Comet proxies to migrate
     */
    function migrateAssetConfig(address[] calldata comets) external {
        if (msg.sender != governor) revert Unauthorized();

        for (uint256 i; i < comets.length; ++i) {
            address cometProxy = comets[i];
            // A second run would copy the already cleared, empty array over the migrated configs
            if (assetConfigs[cometProxy].length != 0) revert AlreadyMigrated();
            // A second run would also wipe baseBorrowMin and targetReserves, even for a market without assets. Before the
            // migration baseMinForRewards is never zero (the old Comet constructor rejects zero), and the migration zeroes it
            Configuration storage oldConfiguration = configuratorParams[cometProxy];
            if (oldConfiguration.baseMinForRewards == 0) revert AlreadyMigrated();

            AssetConfig[] storage oldConfigs = configuratorParams[cometProxy].assetConfigs;
            uint256 numAssets = oldConfigs.length;
            // The old struct has decimals between the price feed and the factors, so the two layouts differ
            // and each config is rebuilt field by field instead of copying the array as a whole
            for (uint256 j; j < numAssets; ++j) {
                AssetConfig storage oldConfig = oldConfigs[j];
                assetConfigs[cometProxy].push(CometConfiguration.AssetConfig({
                    asset: oldConfig.asset,
                    priceFeed: oldConfig.priceFeed,
                    borrowCollateralFactor: oldConfig.borrowCollateralFactor,
                    liquidateCollateralFactor: oldConfig.liquidateCollateralFactor,
                    liquidationFactor: oldConfig.liquidationFactor,
                    supplyCap: oldConfig.supplyCap
                }));
            }
            delete configuratorParams[cometProxy].assetConfigs;

            // Zero the reward fields and the old places of baseBorrowMin and targetReserves, then write both
            // through the final struct, which reads the same storage
            uint104 baseBorrowMin = oldConfiguration.baseBorrowMin;
            uint104 targetReserves = oldConfiguration.targetReserves;
            delete oldConfiguration.trackingIndexScale;
            delete oldConfiguration.baseTrackingSupplySpeed;
            delete oldConfiguration.baseTrackingBorrowSpeed;
            delete oldConfiguration.baseMinForRewards;
            delete oldConfiguration.baseBorrowMin;
            delete oldConfiguration.targetReserves;

            CometConfiguration.Configuration storage newConfiguration;
            assembly ("memory-safe") {
                newConfiguration.slot := oldConfiguration.slot
            }
            newConfiguration.baseBorrowMin = baseBorrowMin;
            newConfiguration.targetReserves = targetReserves;
            emit AssetConfigsMigrated(cometProxy, numAssets);
        }
    }
}
