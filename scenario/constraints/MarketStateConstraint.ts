import { StaticConstraint } from '../../plugins/scenario';
import { CometContext } from '../context/CometContext';
import { supportsExtendedPause } from '../utils';
import { CometWithExtendedAssetList__factory } from '../../build/types';
import { HEALTHY_USD, usdToTokenAmount } from '../utils/healthyAmount';

export interface CollateralState {
  index: number;
  asset: string;
  scale: bigint;
  supplyCap: bigint;
  totalSupply: bigint;
  /** Room left under the supply cap: 0 when the cap is 0 or already reached */
  capRoom: bigint;
  /** HEALTHY_USD worth of the collateral, in its units */
  healthyAmount: bigint;
  /** Extended pause of this asset's supply: false on markets without it */
  supplyPaused: boolean;
}

/** The live state of the market that decides what a user can do, read once per market for every scenario filter. */
export interface MarketState {
  pauses: {
    supply: boolean;
    transfer: boolean;
    withdraw: boolean;
    absorb: boolean;
    buy: boolean;
    // Extended pause: false on markets without it
    baseSupply: boolean;
    collateralSupply: boolean;
    lendersWithdraw: boolean;
    borrowersWithdraw: boolean;
    collateralWithdraw: boolean;
    lendersTransfer: boolean;
    borrowersTransfer: boolean;
    collateralTransfer: boolean;
  };
  /** Collaterals by asset index */
  collaterals: CollateralState[];
}

export async function loadMarketState(ctx: CometContext): Promise<MarketState> {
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
  const extended = CometWithExtendedAssetList__factory.connect(comet.address, comet.provider);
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

  const collaterals = await Promise.all(
    Array.from({ length: await comet.numAssets() }, async (_, index): Promise<CollateralState> => {
      const { asset, priceFeed, scale, supplyCap } = await comet.getAssetInfo(index);
      const [{ totalSupplyAsset }, healthyAmount, supplyPaused] = await Promise.all([
        comet.totalsCollateral(asset),
        usdToTokenAmount(ctx, priceFeed, scale.toBigInt(), HEALTHY_USD),
        extendedPause ? extended.isCollateralAssetSupplyPaused(index) : false,
      ]);
      const cap = supplyCap.toBigInt();
      const total = totalSupplyAsset.toBigInt();
      return {
        index,
        asset,
        scale: scale.toBigInt(),
        supplyCap: cap,
        totalSupply: total,
        capRoom: cap > total ? cap - total : 0n,
        healthyAmount,
        supplyPaused,
      };
    })
  );

  return {
    collaterals,
    pauses: {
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
    },
  };
}

/**
 * Reads the market state once per market, after migrations and proposals have run (it comes after
 * MigrationConstraint and ProposalConstraint in the static constraints), and keeps it in the context that every
 * scenario's filter receives.
 */
export class MarketStateConstraint<T extends CometContext> implements StaticConstraint<T> {
  async solve() {
    return async function (ctx: T): Promise<T> {
      ctx.marketState = await loadMarketState(ctx);
      return ctx;
    };
  }

  async check() {
    // Nothing to check: the constraint only reads state
  }
}
