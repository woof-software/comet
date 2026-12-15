import { CometContext } from '../context/CometContext';
import { supportsExtendedPause } from './index';
import { HEALTHY_SUPPLY_COLLATERAL_USD, usdToTokenAmount } from './healthyAmount';

/** Market-wide pauses. Extended ones are false on markets without extended pause */
export interface PausesState {
  supply: boolean;
  transfer: boolean;
  withdraw: boolean;
  absorb: boolean;
  buy: boolean;
  baseSupply: boolean;
  collateralSupply: boolean;
  lendersWithdraw: boolean;
  borrowersWithdraw: boolean;
  collateralWithdraw: boolean;
  lendersTransfer: boolean;
  borrowersTransfer: boolean;
  collateralTransfer: boolean;
}

/** Pauses of one collateral asset. False on markets without extended pause */
export interface CollateralPausesState {
  supply: boolean;
  withdraw: boolean;
  transfer: boolean;
  /** Deactivating an asset also pauses its supply and transfer */
  deactivated: boolean;
}

/** Supply cap data of one collateral asset */
export interface CollateralSupplyState {
  supplyCap: bigint;
  totalSupply: bigint;
  /** Room left under the supply cap: 0 when the cap is 0 or already reached */
  capRoom: bigint;
  /** Healthy collateral supply amount */
  healthySupplyAmount: bigint;
}

export async function getPausesState(ctx: CometContext): Promise<PausesState> {
  const comet = await ctx.getComet();
  const [supply, transfer, withdraw, absorb, buy, extendedPause] = await Promise.all([
    comet.isSupplyPaused(),
    comet.isTransferPaused(),
    comet.isWithdrawPaused(),
    comet.isAbsorbPaused(),
    comet.isBuyPaused(),
    supportsExtendedPause(ctx),
  ]);

  // The extended pause getters are not on CometInterface, and revert on markets without extended pause
  const extended = await ctx.world.deploymentManager.hre.ethers.getContractAt('CometWithExtendedAssetList', comet.address);
  const [
    baseSupply,
    collateralSupply,
    lendersWithdraw,
    borrowersWithdraw,
    collateralWithdraw,
    lendersTransfer,
    borrowersTransfer,
    collateralTransfer,
  ] = extendedPause
    ? await Promise.all([
      extended.isBaseSupplyPaused(),
      extended.isCollateralSupplyPaused(),
      extended.isLendersWithdrawPaused(),
      extended.isBorrowersWithdrawPaused(),
      extended.isCollateralWithdrawPaused(),
      extended.isLendersTransferPaused(),
      extended.isBorrowersTransferPaused(),
      extended.isCollateralTransferPaused(),
    ])
    : [false, false, false, false, false, false, false, false];

  return {
    supply,
    transfer,
    withdraw,
    absorb,
    buy,
    baseSupply,
    collateralSupply,
    lendersWithdraw,
    borrowersWithdraw,
    collateralWithdraw,
    lendersTransfer,
    borrowersTransfer,
    collateralTransfer,
  };
}

export async function getCollateralPausesState(ctx: CometContext, asset: string): Promise<CollateralPausesState> {
  const comet = await ctx.getComet();
  if (!(await supportsExtendedPause(ctx))) return { supply: false, withdraw: false, transfer: false, deactivated: false };

  const { offset } = await comet.getAssetInfoByAddress(asset);
  const extended = await ctx.world.deploymentManager.hre.ethers.getContractAt('CometWithExtendedAssetList', comet.address);
  const [supply, withdraw, transfer, deactivated] = await Promise.all([
    extended.isCollateralAssetSupplyPaused(offset),
    extended.isCollateralAssetWithdrawPaused(offset),
    extended.isCollateralAssetTransferPaused(offset),
    extended.isCollateralDeactivated(offset),
  ]);
  return { supply, withdraw, transfer, deactivated };
}

export async function getCollateralSupplyState(ctx: CometContext, asset: string): Promise<CollateralSupplyState> {
  const comet = await ctx.getComet();
  const { priceFeed, scale, supplyCap } = await comet.getAssetInfoByAddress(asset);
  const [{ totalSupplyAsset }, healthySupplyAmount] = await Promise.all([
    comet.totalsCollateral(asset),
    usdToTokenAmount(ctx, priceFeed, scale.toBigInt(), HEALTHY_SUPPLY_COLLATERAL_USD),
  ]);
  const cap = supplyCap.toBigInt();
  const totalSupply = totalSupplyAsset.toBigInt();
  return {
    supplyCap: cap,
    totalSupply,
    capRoom: cap > totalSupply ? cap - totalSupply : 0n,
    healthySupplyAmount,
  };
}
