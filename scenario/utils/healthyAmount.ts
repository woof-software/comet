import { CometContext } from 'scenario/context/CometContext';

/** Healthy supply amounts in USD */
export const HEALTHY_SUPPLY_BASE_USD = 1_000n;
export const HEALTHY_SUPPLY_COLLATERAL_USD = 1_000n;

/** Converts USD -> token amount */
export async function usdToTokenAmount(ctx: CometContext, priceFeed: string, scale: bigint, usd: bigint): Promise<bigint> {
  const comet = await ctx.getComet();
  const [priceScale, price] = await Promise.all([comet.priceScale(), comet.getPrice(priceFeed)]);
  return (usd * priceScale.toBigInt() * scale) / price.toBigInt();
}

/** Healthy base token supply amount */
export async function getHealthySupplyBaseAmount(ctx: CometContext): Promise<bigint> {
  const comet = await ctx.getComet();
  const [priceFeed, baseScale] = await Promise.all([comet.baseTokenPriceFeed(), comet.baseScale()]);
  return usdToTokenAmount(ctx, priceFeed, baseScale.toBigInt(), HEALTHY_SUPPLY_BASE_USD);
}
