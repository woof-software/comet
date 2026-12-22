import { ethers } from 'hardhat';
import { ImmutableAssetConfigStruct } from '../../build/types/AssetList';

// ConfigHash.hashConfig(typeHash, abi.encode(configs)), computed off-chain: the configHash of an asset list
export function hashConfig(configs: ImmutableAssetConfigStruct[], typeHash: string): string {
  const encoded = ethers.utils.defaultAbiCoder.encode(['tuple(address asset, address priceFeed)[]'], [configs]);
  return ethers.utils.keccak256(ethers.utils.hexConcat([typeHash, encoded]));
}
