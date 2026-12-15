import { CometContext } from 'scenario/context/CometContext';
import { exp } from '../../test/helpers';

/**
 * Healthy supply amounts in the market's price unit, the one `comet.getPrice` returns.
 * It is USD by default, and ETH, wstETH or BTC for the deployments listed by name
 */
export const HEALTHY_SUPPLY_BASE = { default: 1_000, weth: 0.5, wsteth: 0.5, wbtc: 0.02 };
export const HEALTHY_SUPPLY_COLLATERAL = { default: 1_000, weth: 0.5, wsteth: 0.5, wbtc: 0.02 };

/** Converts healthy amount -> token amount */
export async function toTokenAmount(
  ctx: CometContext,
  priceFeed: string,
  scale: bigint,
  healthyAmounts: typeof HEALTHY_SUPPLY_BASE
): Promise<bigint> {
  const comet = await ctx.getComet();
  const price = await comet.getPrice(priceFeed);
  const healthyAmount = healthyAmounts[ctx.world.base.deployment] ?? healthyAmounts.default;
  // Comet prices have 8 decimals
  return (exp(healthyAmount, 8) * scale) / price.toBigInt();
}

/** Healthy base token supply amount */
export async function getHealthySupplyBaseAmount(ctx: CometContext): Promise<bigint> {
  const comet = await ctx.getComet();
  const [priceFeed, baseScale] = await Promise.all([comet.baseTokenPriceFeed(), comet.baseScale()]);
  return toTokenAmount(ctx, priceFeed, baseScale.toBigInt(), HEALTHY_SUPPLY_BASE);
}
