import { diff as jestDiff } from 'jest-diff';
import { diff } from 'deep-object-diff';
import { Contract } from 'ethers';
import { CometInterface } from '../../build/types';

export async function diffState(
  contract: Contract,
  getState: (c: Contract, blockNumber?: number) => Promise<object>,
  oldBlockNumber: number,
  newBlockNumber?: number
): Promise<object> {
  const oldState = await getState(contract, oldBlockNumber);
  const newState = await getState(contract, newBlockNumber);

  // Informational log (can also generate a report if we think is valuable)
  console.log('State changes after migration');
  console.log(
    jestDiff(newState, oldState, {
      aAnnotation: 'New state',
      aIndicator: '+',
      bAnnotation: 'Old state',
      bIndicator: '-'
    })
  );

  return diff(oldState, newState);
}

// Comet's parameters, plus one asset config per collateral keyed by the asset's symbol
export async function getCometConfig(comet: CometInterface, blockNumber?: number) {
  const blockTag = { blockTag: blockNumber ?? 'latest' };

  const [
    governor,
    pauseGuardian,
    baseToken,
    baseTokenPriceFeed,
    extensionDelegate,
    supplyKink,
    supplyPerSecondInterestRateSlopeLow,
    supplyPerSecondInterestRateSlopeHigh,
    supplyPerSecondInterestRateBase,
    borrowKink,
    borrowPerSecondInterestRateSlopeLow,
    borrowPerSecondInterestRateSlopeHigh,
    borrowPerSecondInterestRateBase,
    storeFrontPriceFactor,
    baseTrackingSupplySpeed,
    baseTrackingBorrowSpeed,
    baseMinForRewards,
    baseBorrowMin,
    targetReserves,
    numAssets,
  ] = await Promise.all([
    comet.governor(blockTag),
    comet.pauseGuardian(blockTag),
    comet.baseToken(blockTag),
    comet.baseTokenPriceFeed(blockTag),
    comet.extensionDelegate(blockTag),
    comet.supplyKink(blockTag),
    comet.supplyPerSecondInterestRateSlopeLow(blockTag),
    comet.supplyPerSecondInterestRateSlopeHigh(blockTag),
    comet.supplyPerSecondInterestRateBase(blockTag),
    comet.borrowKink(blockTag),
    comet.borrowPerSecondInterestRateSlopeLow(blockTag),
    comet.borrowPerSecondInterestRateSlopeHigh(blockTag),
    comet.borrowPerSecondInterestRateBase(blockTag),
    comet.storeFrontPriceFactor(blockTag),
    comet.baseTrackingSupplySpeed(blockTag),
    comet.baseTrackingBorrowSpeed(blockTag),
    comet.baseMinForRewards(blockTag),
    comet.baseBorrowMin(blockTag),
    comet.targetReserves(blockTag),
    comet.numAssets(blockTag),
  ]);

  const assets = await Promise.all(
    Array.from({ length: numAssets }, async (_, i) => {
      const assetInfo = await comet.getAssetInfo(i, blockTag);
      const asset = new Contract(
        assetInfo.asset,
        ['function symbol() external view returns (string memory)'],
        comet.provider
      );
      const symbol = await asset.symbol(blockTag);
      // bigint instead of BigNumber, so migrations can compare against exp(...) values
      const assetConfig = {
        offset: assetInfo.offset,
        asset: assetInfo.asset,
        priceFeed: assetInfo.priceFeed,
        scale: assetInfo.scale.toBigInt(),
        borrowCollateralFactor: assetInfo.borrowCollateralFactor.toBigInt(),
        liquidateCollateralFactor: assetInfo.liquidateCollateralFactor.toBigInt(),
        liquidationFactor: assetInfo.liquidationFactor.toBigInt(),
        supplyCap: assetInfo.supplyCap.toBigInt(),
      };
      return [symbol, assetConfig] as const;
    })
  );

  return {
    governor,
    pauseGuardian,
    baseToken,
    baseTokenPriceFeed,
    extensionDelegate,
    supplyKink: supplyKink.toBigInt(),
    supplyPerSecondInterestRateSlopeLow: supplyPerSecondInterestRateSlopeLow.toBigInt(),
    supplyPerSecondInterestRateSlopeHigh: supplyPerSecondInterestRateSlopeHigh.toBigInt(),
    supplyPerSecondInterestRateBase: supplyPerSecondInterestRateBase.toBigInt(),
    borrowKink: borrowKink.toBigInt(),
    borrowPerSecondInterestRateSlopeLow: borrowPerSecondInterestRateSlopeLow.toBigInt(),
    borrowPerSecondInterestRateSlopeHigh: borrowPerSecondInterestRateSlopeHigh.toBigInt(),
    borrowPerSecondInterestRateBase: borrowPerSecondInterestRateBase.toBigInt(),
    storeFrontPriceFactor: storeFrontPriceFactor.toBigInt(),
    baseTrackingSupplySpeed: baseTrackingSupplySpeed.toBigInt(),
    baseTrackingBorrowSpeed: baseTrackingBorrowSpeed.toBigInt(),
    baseMinForRewards: baseMinForRewards.toBigInt(),
    baseBorrowMin: baseBorrowMin.toBigInt(),
    targetReserves: targetReserves.toBigInt(),
    numAssets,
    ...Object.fromEntries(assets),
  };
}
