// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.15;

import { IAssetListErrors } from "./IAssetListErrors.sol";
import { IAssetListStructs } from "./IAssetListStructs.sol";

/**
 * @title Compound's Asset List
 * @notice Interface of the asset list. The functions are documented in the AssetList contract
 * @author Compound
 */
interface IAssetList is IAssetListErrors, IAssetListStructs {
    function version() external view returns (string memory);

    function numAssets() external view returns (uint8);
    
    function MAX_ASSETS() external view returns (uint8);

    function configurator() external view returns (address);

    function setAssetConfigs(StorageAssetConfig[] calldata storageConfigs) external;

    function setBorrowCollateralFactor(address asset, uint64 borrowCollateralFactor) external;

    function setLiquidateCollateralFactor(address asset, uint64 liquidateCollateralFactor) external;

    function setLiquidationFactor(address asset, uint64 liquidationFactor) external;

    function setSupplyCap(address asset, uint128 supplyCap) external;

    function getAssetInfo(uint8 i) external view returns (AssetInfo memory);

    function getAssetInfoByAddress(address asset) external view returns (AssetInfo memory);
}
