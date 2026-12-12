import { CometContext } from '../context/CometContext';
import { AggregatorV3Interface__factory, IWstETH__factory } from '../../build/types';

/** The size of a "healthy user" action, in whole USD. See the scenario rules, section 5. */
export const HEALTHY_USD = 1_000n;

/**
 * Chainlink ETH / USD feeds, by network. Each address is the one the network's markets already use for ETH / USD:
 * the WETH feed of a USD market (`deployments/<network>/usdc/configuration.json`), or `ETH_USD_PRICE_FEED` in
 * `deployments/ronin/weth/deploy.ts`, or the oracle under `WETH:priceFeed` in `deployments/unichain/usdc/deploy.ts`.
 */
const ETH_USD_FEEDS: Record<string, string> = {
  mainnet: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419',
  arbitrum: '0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612',
  base: '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70',
  optimism: '0x13e3Ee699D1909E989722E753853AE30b17e08c5',
  linea: '0x3c6Cd9Cc7c7a4c2Cf5a82734CD249D7D593354dA',
  unichain: '0xe8D9FbC10e00ecc9f0694617075fDAF657a76FB2',
  ronin: '0x662Fdb0E7D95d89CD3458E4A3506296E48BB1F44',
};

/**
 * Markets that do not price in USD: their base token has a constant price of 1, so `comet.getPrice` returns prices
 * in that token. Every other market prices in USD.
 */
const NON_USD_UNITS: Record<string, 'ETH' | 'wstETH'> = {
  'mainnet/weth': 'ETH',
  'arbitrum/weth': 'ETH',
  'base/weth': 'ETH',
  'optimism/weth': 'ETH',
  'linea/weth': 'ETH',
  'unichain/weth': 'ETH',
  'ronin/weth': 'ETH',
  'mainnet/wsteth': 'wstETH',
};

/** USD price of the unit the market prices in, scaled by `comet.priceScale()`. */
async function unitUsdPrice(ctx: CometContext): Promise<bigint> {
  const comet = await ctx.getComet();
  const priceScale = (await comet.priceScale()).toBigInt();
  const { network, deployment } = ctx.world.base;
  const unit = NON_USD_UNITS[`${network}/${deployment}`];
  if (unit === undefined) return priceScale;

  const provider = ctx.world.deploymentManager.hre.ethers.provider;
  const feed = AggregatorV3Interface__factory.connect(ETH_USD_FEEDS[network], provider);
  const [{ answer }, decimals] = await Promise.all([feed.latestRoundData(), feed.decimals()]);
  const ethUsd = (answer.toBigInt() * priceScale) / 10n ** BigInt(decimals);
  if (unit === 'ETH') return ethUsd;

  // wstETH / USD = stETH per wstETH × ETH / USD, taking stETH as 1 ETH: precise enough for a reference amount.
  const wstETH = IWstETH__factory.connect(await comet.baseToken(), provider);
  return (ethUsd * (await wstETH.stEthPerToken()).toBigInt()) / 10n ** 18n;
}

/** Converts `usd` whole dollars into units of a token, at the live price of the token's feed in this market. */
export async function usdToTokenAmount(ctx: CometContext, priceFeed: string, scale: bigint, usd: bigint): Promise<bigint> {
  const comet = await ctx.getComet();
  const priceScale = (await comet.priceScale()).toBigInt();
  const tokenUsdPrice = ((await comet.getPrice(priceFeed)).toBigInt() * (await unitUsdPrice(ctx))) / priceScale;
  return (usd * priceScale * scale) / tokenUsdPrice;
}

/** `HEALTHY_USD` worth of the base token, in its units. */
export async function healthyBaseAmount(ctx: CometContext): Promise<bigint> {
  const comet = await ctx.getComet();
  return usdToTokenAmount(ctx, await comet.baseTokenPriceFeed(), (await comet.baseScale()).toBigInt(), HEALTHY_USD);
}
