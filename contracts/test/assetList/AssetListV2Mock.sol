// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.15;

import { AssetList } from "../../AssetList.sol";
import { IAssetListStructs } from "../../interfaces/assetList/IAssetListStructs.sol";

/**
 * @dev AssetList with the same storage and TYPEHASH, plus isV2Mock(), so its code differs from AssetList while it is
 *      built from the same configs
 */
contract AssetListV2Mock is AssetList {
    constructor(ImmutableAssetConfig[] memory assetConfigs, address configurator) AssetList(assetConfigs, configurator) {}

    function isV2Mock() external pure returns (bool) {
        return true;
    }
}

contract AssetListFactoryV2Mock {
    address public immutable configurator;

    constructor(address configurator_) {
        configurator = configurator_;
    }

    function createAssetList(IAssetListStructs.ImmutableAssetConfig[] memory assetConfigs) external returns (address) {
        return address(new AssetListV2Mock(assetConfigs, configurator));
    }
}
