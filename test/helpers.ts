import hre from 'hardhat';
import { ethers } from 'hardhat';
import { expect } from 'chai';
import { Block } from '@ethersproject/abstract-provider';
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';
import {
  BaseBulker,
  BaseBulker__factory,
  CometHarnessInterfaceExtendedAssetList as Comet,
  CometRewards,
  CometRewards__factory,
  EvilToken__factory,
  FaucetToken,
  FaucetToken__factory,
  FaucetWETH__factory,
  SimplePriceFeed,
  SimplePriceFeed__factory,
  TransparentUpgradeableProxy,
  TransparentUpgradeableProxy__factory,
  ConfiguratorProxy,
  ConfiguratorProxy__factory,
  CometProxyAdmin,
  CometProxyAdminOptimism,
  CometProxyAdminOptimism__factory,
  CometFactoryWithExtendedAssetList,
  CometFactoryWithExtendedAssetList__factory,
  Configurator,
  ConfiguratorOptimism,
  ConfiguratorOptimism__factory,
  CometHarnessInterfaceExtendedAssetList,
  CometInterface,
  CometMainInterface,
  NonStandardFaucetFeeToken,
  NonStandardFaucetFeeToken__factory,
  AssetList,
  AssetList__factory,
  AssetListFactory,
  AssetListFactory__factory,
  CometHarnessExtendedAssetList__factory,
  CometHarnessInterfaceExtendedAssetList as CometWithExtendedAssetList,
  MarketAdminPermissionChecker, MarketAdminPermissionChecker__factory, CometExt, CometExt__factory,
  CometWithExtendedAssetList as CometWithExtendedAssetListContract,
} from '../build/types';
import { BigNumber } from 'ethers';
import { TransactionReceipt, TransactionResponse } from '@ethersproject/abstract-provider';
import { TotalsBasicStructOutput, TotalsCollateralStructOutput } from '../build/types/CometHarnessExtendedAssetList';
import { ImmutableAssetConfigStruct, StorageAssetConfigStruct } from '../build/types/AssetList';
import { AssetConfigStruct } from '../build/types/Configurator';

// Snapshot
import { takeSnapshot, SnapshotRestorer } from './helpers/snapshot';
import { TARGET_HEALTH_FACTOR } from './helpers/liquidation';

// Math helpers
export * from './helpers/math';
export * from './helpers/network-helpers';
export * from './helpers/liquidation';
export { default24Assets } from './helpers/default-assets';

export { Comet, ethers, expect, hre, takeSnapshot, SnapshotRestorer, SignerWithAddress, BigNumber };

export type Numeric = number | bigint;

export enum ReentryAttack {
  TransferFrom = 0,
  WithdrawFrom = 1,
  SupplyFrom = 2,
  BuyCollateral = 3,
}

export type ProtocolOpts = {
  start?: number;
  assets?: {
    [symbol: string]: {
      name?: string;
      initial?: Numeric;
      decimals?: Numeric;
      borrowCF?: Numeric;
      liquidateCF?: Numeric;
      liquidationFactor?: Numeric;
      supplyCap?: Numeric;
      initialPrice?: number;
      priceFeedDecimals?: number;
      factory?: FaucetToken__factory | EvilToken__factory | FaucetWETH__factory | NonStandardFaucetFeeToken__factory;
    };
  };
  name?: string;
  symbol?: string;
  governor?: SignerWithAddress;
  pauseGuardian?: SignerWithAddress;
  extensionDelegateAssetList?: CometExt;
  base?: string;
  reward?: string;
  supplyKink?: Numeric;
  supplyInterestRateBase?: Numeric;
  supplyInterestRateSlopeLow?: Numeric;
  supplyInterestRateSlopeHigh?: Numeric;
  borrowKink?: Numeric;
  borrowInterestRateBase?: Numeric;
  borrowInterestRateSlopeLow?: Numeric;
  borrowInterestRateSlopeHigh?: Numeric;
  storeFrontPriceFactor?: Numeric;
  trackingIndexScale?: Numeric;
  baseTrackingSupplySpeed?: Numeric;
  baseTrackingBorrowSpeed?: Numeric;
  baseMinForRewards?: Numeric;
  baseBorrowMin?: Numeric;
  targetReserves?: Numeric;
  maxSupportedUtilization?: Numeric;
  targetHealthFactor?: Numeric;
  baseTokenBalance?: Numeric;
  skipInitStorage?: boolean;
  marketAdminPermissionCheckerContract?: MarketAdminPermissionChecker;
  assetListProxyAdmin?: string;
  assetListConfigurator?: string;
};

export type Protocol = {
  opts: ProtocolOpts;
  governor: SignerWithAddress;
  pauseGuardian: SignerWithAddress;
  extensionDelegateAssetList: CometExt;
  users: SignerWithAddress[];
  base: string;
  reward: string;
  cometWithExtendedAssetList: CometWithExtendedAssetList;
  assetList: AssetList;
  assetListFactory: AssetListFactory;
  tokens: {
    [symbol: string]: FaucetToken | NonStandardFaucetFeeToken;
  };
  unsupportedToken: FaucetToken;
  priceFeeds: {
    [symbol: string]: SimplePriceFeed;
  };
};

export type AssetsOpts = Pick<ProtocolOpts, 'assets' | 'base'>;

export type PreparedAssets = {
  assets: NonNullable<ProtocolOpts['assets']>;
  base: string;
  tokens: {
    [symbol: string]: FaucetToken | NonStandardFaucetFeeToken;
  };
  priceFeeds: {
    [symbol: string]: SimplePriceFeed;
  };
  // The collateral assets, in the order they are listed; every config list below follows it
  collateralSymbols: string[];
  // The part of each collateral config the asset list keeps in its immutables
  immutableConfigs: ImmutableAssetConfigStruct[];
  // The part of each collateral config the asset list keeps in its storage
  storageConfigs: StorageAssetConfigStruct[];
  // The full collateral configs, as the Configurator stores them
  assetConfigs: AssetConfigStruct[];
};

export type ConfiguratorAndProtocol = {
  configurator: ConfiguratorOptimism;
  configuratorProxy: ConfiguratorProxy;
  proxyAdmin: CometProxyAdminOptimism;
  cometFactoryWithExtendedAssetList: CometFactoryWithExtendedAssetList;
  cometProxyWithExtendedAssetList: TransparentUpgradeableProxy;
} & Protocol;

export type RewardsOpts = {
  governor?: SignerWithAddress;
  configs?: [Comet, FaucetToken | NonStandardFaucetFeeToken, Numeric?][];
};

export type Rewards = {
  opts: RewardsOpts;
  governor: SignerWithAddress;
  rewards: CometRewards;
};

export type BulkerOpts = {
  admin?: SignerWithAddress;
  weth?: string;
};

export type BulkerInfo = {
  opts: BulkerOpts;
  bulker: BaseBulker;
};

export type UserCollateral = {
  balance: BigNumber;
  _reserved: BigNumber;
};

export type UserBasic = {
  principal: BigNumber;
  baseTrackingIndex: BigNumber;
  baseTrackingAccrued: BigNumber;
  assetsIn: number;
  _reserved: number;
};

export function dfn<T>(x: T | undefined | null, dflt: T): T {
  return x == undefined ? dflt : x;
}

export function exp(i: number, d: Numeric = 0, r: Numeric = 6): bigint {
  const sign = i < 0 ? -1n : 1n;
  const parts = Math.abs(i).toString().split('.');
  const intPart = parts[0];
  const fracPart = (parts[1] || '').padEnd(Number(r), '0').slice(0, Number(r));
  const scaled = BigInt(intPart + fracPart);
  return sign * (scaled * 10n ** BigInt(d)) / 10n ** BigInt(r);
}

export function factor(f: number): bigint {
  return exp(f, factorDecimals);
}

export function defactor(f: bigint | BigNumber): number {
  return Number(toBigInt(f)) / 1e18;
}

// Truncates a factor to a certain number of decimals
export function truncateDecimals(factor: bigint | BigNumber, decimals = 4) {
  const descaleFactor = factorScale / exp(1, decimals);
  return (toBigInt(factor) / descaleFactor) * descaleFactor;
}

export function mulPrice(n: bigint | BigNumber, price: bigint | BigNumber, fromScale: bigint | BigNumber): bigint {
  return (toBigInt(n) * toBigInt(price)) / toBigInt(fromScale);
}

export function mulFactor(n: bigint | BigNumber, factor: bigint | BigNumber):bigint {
  return toBigInt(n) * toBigInt(factor) / factorScale;
}

export function divPrice(n: bigint | BigNumber, price: bigint | BigNumber, toScale: bigint | BigNumber): bigint {
  return (toBigInt(n) * toBigInt(toScale)) / toBigInt(price);
}

const BASE_INDEX_SCALE = 10n ** 15n;

export function presentValueSupply(baseSupplyIndex: bigint | BigNumber, principalValue: bigint | BigNumber): bigint {
  const principal = toBigInt(principalValue);
  const index = toBigInt(baseSupplyIndex);
  return principal * index / BASE_INDEX_SCALE;
}

function presentValueBorrow(baseBorrowIndex: bigint | BigNumber, principalValue: bigint | BigNumber): bigint {
  const principal = toBigInt(principalValue);
  const index = toBigInt(baseBorrowIndex);
  return principal * index / BigInt(BASE_INDEX_SCALE);
}

export function presentValue(
  principalValue: bigint | BigNumber,
  baseSupplyIndex: bigint | BigNumber,
  baseBorrowIndex: bigint | BigNumber
): bigint {
  const principal = toBigInt(principalValue);
  if (principal >= 0n) {
    return presentValueSupply(baseSupplyIndex, principal);
  } else {
    return -presentValueBorrow(baseBorrowIndex, -principal);
  }
}

function principalValueSupply(baseSupplyIndex: bigint, presentValue: bigint): bigint {
  return (presentValue * BigInt(BASE_INDEX_SCALE)) / baseSupplyIndex;
}

function principalValueBorrow(baseBorrowIndex: bigint, presentValue: bigint): bigint {
  return (presentValue * BigInt(BASE_INDEX_SCALE) + baseBorrowIndex - 1n) / baseBorrowIndex;
}

export function principalValue(
  presentValue: bigint | BigNumber,
  baseSupplyIndex: bigint | BigNumber,
  baseBorrowIndex: bigint | BigNumber
): bigint {
  const pv = toBigInt(presentValue);
  if (pv >= 0n) {
    return principalValueSupply(toBigInt(baseSupplyIndex), pv);
  } else {
    return -principalValueBorrow(toBigInt(baseBorrowIndex), -pv);
  }
}

export function toBigInt(f: bigint | BigNumber): bigint {
  if (typeof f === 'bigint') {
    return f;
  } else {
    return f.toBigInt();
  }
}

export function annualize(n: bigint | BigNumber, secondsPerYear = 31536000n): number {
  return defactor(toBigInt(n) * secondsPerYear);
}

export function toYears(seconds: number, secondsPerYear = 31536000): number {
  return seconds / secondsPerYear;
}

export function defaultAssets(overrides = {}, perAssetOverrides = {}) {
  return {
    COMP: Object.assign(
      {
        initial: 1e7,
        decimals: 18,
        initialPrice: 175,
      },
      overrides,
      perAssetOverrides['COMP'] || {}
    ),
    USDC: Object.assign(
      {
        initial: 1e6,
        decimals: 6,
      },
      overrides,
      perAssetOverrides['USDC'] || {}
    ),
    WETH: Object.assign(
      {
        initial: 1e4,
        decimals: 18,
        initialPrice: 3000,
      },
      overrides,
      perAssetOverrides['WETH'] || {}
    ),
    WBTC: Object.assign(
      {
        initial: 1e3,
        decimals: 8,
        initialPrice: 41000,
      },
      overrides,
      perAssetOverrides['WBTC'] || {}
    ),
  };
}

export const oneDay = 24 * 60 * 60;
export const oneMonth = 30 * oneDay;
export const factorDecimals = 18;
export const factorScale = factor(1);
export const ONE = factorScale;
export const ZERO = factor(0);
export const ZERO_ADDRESS = ethers.constants.AddressZero;
export const DEFAULT_PRICEFEED_DECIMALS = 8;
export const MAX_ASSETS = 24;
// The largest value a uint128 field, like a supply cap, can hold
export const MAX_UINT128 = 2n ** 128n - 1n;

// ConfigHash.hashConfig(typeHash, abi.encode(configs)), computed off-chain: the configHash of an asset list
export function hashConfig(configs: ImmutableAssetConfigStruct[], typeHash: string): string {
  const encoded = ethers.utils.defaultAbiCoder.encode(['tuple(address asset, address priceFeed)[]'], [configs]);
  return ethers.utils.keccak256(ethers.utils.hexConcat([typeHash, encoded]));
}
export const DEFAULT_MAX_SUPPORTED_UTILIZATION = exp(2, 18);

export async function getBlock(n?: number, ethers_ = ethers): Promise<Block> {
  const blockNumber = n == undefined ? await ethers_.provider.getBlockNumber() : n;
  return ethers_.provider.getBlock(blockNumber);
}

export async function fastForward(seconds: number, ethers_ = ethers): Promise<Block> {
  const block = await getBlock();
  await ethers_.provider.send('evm_setNextBlockTimestamp', [block.timestamp + seconds]);
  return block;
}

/** True while `hardhat coverage` runs (solidity-coverage sets this flag on the HRE). */
export function isCoverageRun(): boolean {
  return Boolean((hre as unknown as { __SOLIDITY_COVERAGE_RUNNING?: boolean }).__SOLIDITY_COVERAGE_RUNNING);
}

/**
 * Upper bound for a gas assertion. Exact under `yarn test`; disabled under coverage,
 * where instrumented bytecode makes gas numbers meaningless.
 */
export function gasLimit(limit: number): number {
  return isCoverageRun() ? Number.MAX_SAFE_INTEGER : limit;
}

/**
 * Coverage runs with a base fee of 0, which zeroes anything priced by `block.basefee`
 * (e.g. absorb's `approxSpend`). Forces a 1 wei base fee for the next block, under coverage only.
 */
export async function nonZeroBaseFeeUnderCoverage(): Promise<void> {
  if (isCoverageRun()) await ethers.provider.send('hardhat_setNextBlockBaseFeePerGas', ['0x1']);
}

// Admin of the asset list proxy when a test names none. A transparent proxy never lets its admin reach the
// implementation, so this must not be an address that reads or configures the asset list
const DEFAULT_ASSET_LIST_PROXY_ADMIN = '0x00000000000000000000000000000000000A11CE';

/**
 * Deploys the tokens and price feeds of a market (the base asset and the collaterals) and builds every config of the
 * collaterals at once: the immutable part the asset list is built from, the storage part it is initialized with, and
 * the full configs the Configurator stores. makeProtocol and makeConfigurator use it, and so can a test that needs
 * only the assets.
 */
export async function prepareAssets(opts: AssetsOpts = {}): Promise<PreparedAssets> {
  const assets = opts.assets || defaultAssets();
  const base = opts.base || 'USDC';

  const priceFeeds = {};
  const PriceFeedFactory = (await ethers.getContractFactory('SimplePriceFeed')) as SimplePriceFeed__factory;
  for (const asset in assets) {
    const initialPrice = exp(assets[asset].initialPrice || 1, 8);
    const priceFeedDecimals = assets[asset].priceFeedDecimals || 8;
    const priceFeed = await PriceFeedFactory.deploy(initialPrice, priceFeedDecimals);
    await priceFeed.deployed();
    priceFeeds[asset] = priceFeed;
  }

  const FaucetFactory = (await ethers.getContractFactory('FaucetToken')) as FaucetToken__factory;
  const tokens = {};
  for (const symbol in assets) {
    const config = assets[symbol];
    const decimals = dfn(config.decimals, 18);
    const initial = config.initial || 1e6;
    const name = config.name || symbol;
    const factory = config.factory || FaucetFactory;
    const token = tokens[symbol] = await factory.deploy(initial, name, decimals, symbol);
    await token.deployed();
  }

  const collateralSymbols = Object.keys(assets).filter(symbol => symbol != base);
  const immutableConfigs = collateralSymbols.map(symbol => ({
    asset: tokens[symbol].address,
    priceFeed: priceFeeds[symbol].address,
  }));
  const storageConfigs = collateralSymbols.map(symbol => ({
    borrowCollateralFactor: dfn(assets[symbol].borrowCF, exp(0.75, 18)),
    liquidateCollateralFactor: dfn(assets[symbol].liquidateCF, exp(0.8, 18)),
    liquidationFactor: dfn(assets[symbol].liquidationFactor, exp(0.9, 18)),
    supplyCap: dfn(assets[symbol].supplyCap, exp(150000, dfn(assets[symbol].decimals, 18))),
  }));
  const assetConfigs = immutableConfigs.map((immutableConfig, i) => ({ ...immutableConfig, ...storageConfigs[i] }));

  return { assets, base, tokens, priceFeeds, collateralSymbols, immutableConfigs, storageConfigs, assetConfigs };
}

export async function makeProtocol(opts: ProtocolOpts = {}): Promise<Protocol> {
  const signers = await ethers.getSigners();

  const { assets, base, tokens, priceFeeds, immutableConfigs, storageConfigs } = await prepareAssets(opts);

  const name32 = ethers.utils.formatBytes32String(opts.name || 'Compound Comet');
  const symbol32 = ethers.utils.formatBytes32String(opts.symbol || '📈BASE');
  const governor = opts.governor || signers[0];
  const pauseGuardian = opts.pauseGuardian || signers[1];
  const users = signers.slice(2); // guaranteed to not be governor or pause guardian
  const reward = opts.reward || 'COMP';
  const supplyKink = dfn(opts.supplyKink, exp(0.8, 18));
  const supplyPerYearInterestRateBase = dfn(opts.supplyInterestRateBase, exp(0.0, 18));
  const supplyPerYearInterestRateSlopeLow = dfn(opts.supplyInterestRateSlopeLow, exp(0.05, 18));
  const supplyPerYearInterestRateSlopeHigh = dfn(opts.supplyInterestRateSlopeHigh, exp(2, 18));
  const borrowKink = dfn(opts.borrowKink, exp(0.8, 18));
  const borrowPerYearInterestRateBase = dfn(opts.borrowInterestRateBase, exp(0.005, 18));
  const borrowPerYearInterestRateSlopeLow = dfn(opts.borrowInterestRateSlopeLow, exp(0.1, 18));
  const borrowPerYearInterestRateSlopeHigh = dfn(opts.borrowInterestRateSlopeHigh, exp(3, 18));
  const storeFrontPriceFactor = dfn(opts.storeFrontPriceFactor, ONE);
  const trackingIndexScale = opts.trackingIndexScale || exp(1, 15);
  const baseTrackingSupplySpeed = dfn(opts.baseTrackingSupplySpeed, trackingIndexScale);
  const baseTrackingBorrowSpeed = dfn(opts.baseTrackingBorrowSpeed, trackingIndexScale);
  const baseMinForRewards = dfn(opts.baseMinForRewards, exp(1, assets[base].decimals));
  const baseBorrowMin = dfn(opts.baseBorrowMin, exp(1, assets[base].decimals));
  const targetReserves = dfn(opts.targetReserves, 0);
  const maxSupportedUtilization = dfn(opts.maxSupportedUtilization, DEFAULT_MAX_SUPPORTED_UTILIZATION);
  const targetHealthFactor = dfn(opts.targetHealthFactor, TARGET_HEALTH_FACTOR);

  const FaucetFactory = (await ethers.getContractFactory('FaucetToken')) as FaucetToken__factory;
  const unsupportedToken = await FaucetFactory.deploy(1e6, 'Unsupported Token', 6, 'USUP');


  let extensionDelegateAssetList = opts.extensionDelegateAssetList;
  if (extensionDelegateAssetList === undefined) {
    const CometExtFactory = (await ethers.getContractFactory('CometExt')) as CometExt__factory;
    extensionDelegateAssetList = await CometExtFactory.deploy({ name32, symbol32 });
    await extensionDelegateAssetList.deployed();
  }

  const config = {
    governor: governor.address,
    pauseGuardian: pauseGuardian.address,
    extensionDelegate: extensionDelegateAssetList.address,
    baseToken: tokens[base].address,
    baseTokenPriceFeed: priceFeeds[base].address,
    supplyKink,
    supplyPerYearInterestRateBase,
    supplyPerYearInterestRateSlopeLow,
    supplyPerYearInterestRateSlopeHigh,
    borrowKink,
    borrowPerYearInterestRateBase,
    borrowPerYearInterestRateSlopeLow,
    borrowPerYearInterestRateSlopeHigh,
    storeFrontPriceFactor,
    trackingIndexScale,
    baseTrackingSupplySpeed,
    baseTrackingBorrowSpeed,
    baseMinForRewards,
    baseBorrowMin,
    targetReserves,
    maxSupportedUtilization,
    targetHealthFactor
  };

  // The asset list holds the immutable part of each asset config; factors and supply caps live in its storage
  const assetListConfigurator = dfn(opts.assetListConfigurator, governor.address);
  const AssetListFactory = (await ethers.getContractFactory('AssetListFactory')) as AssetListFactory__factory;
  const assetListFactory = await AssetListFactory.deploy(assetListConfigurator);
  await assetListFactory.deployed();
  const assetListImplementation = await assetListFactory.callStatic.createAssetList(immutableConfigs);
  await assetListFactory.createAssetList(immutableConfigs);
  const AssetListContractFactory = (await ethers.getContractFactory('AssetList')) as AssetList__factory;
  const AssetListProxyFactory = (await ethers.getContractFactory('TransparentUpgradeableProxy')) as TransparentUpgradeableProxy__factory;
  const assetListProxy = await AssetListProxyFactory.deploy(
    assetListImplementation,
    dfn(opts.assetListProxyAdmin, DEFAULT_ASSET_LIST_PROXY_ADMIN),
    AssetListContractFactory.interface.encodeFunctionData('initialize', [storageConfigs]),
  );
  await assetListProxy.deployed();
  const assetList = AssetListContractFactory.attach(assetListProxy.address);

  const CometFactoryWithExtendedAssetList = (await ethers.getContractFactory('CometHarnessExtendedAssetList')) as CometHarnessExtendedAssetList__factory;

  const cometWithExtendedAssetList = await CometFactoryWithExtendedAssetList.deploy({ ...config, assetList: assetList.address });
  await cometWithExtendedAssetList.deployed();

  if (opts.start) await ethers.provider.send('evm_setNextBlockTimestamp', [opts.start]);
  if (!opts.skipInitStorage) await cometWithExtendedAssetList.initializeStorage();

  const baseTokenBalance = opts.baseTokenBalance;
  if (baseTokenBalance) {
    const baseToken = tokens[base];
    await wait(baseToken.allocateTo(cometWithExtendedAssetList.address, baseTokenBalance));
  }

  return {
    opts,
    governor,
    pauseGuardian,
    extensionDelegateAssetList: extensionDelegateAssetList as CometExt,
    users,
    base,
    reward,
    cometWithExtendedAssetList: await ethers.getContractAt('CometHarnessInterfaceExtendedAssetList', cometWithExtendedAssetList.address) as CometWithExtendedAssetList,
    assetList,
    assetListFactory: assetListFactory,
    tokens,
    unsupportedToken,
    priceFeeds,
  };
}

export async function getConfigurationForConfigurator(
  opts: ProtocolOpts,
  cometWithExtendedAssetList: CometHarnessInterfaceExtendedAssetList,
  governor: SignerWithAddress,
  pauseGuardian: SignerWithAddress,
  extensionDelegateAssetList: CometExt,
  assetList: AssetList,
  tokens: {
    [p: string]: FaucetToken | NonStandardFaucetFeeToken;
  },
  base: string,
  priceFeeds: { [p: string]: SimplePriceFeed }) {


  // Derive the rest of the Configurator configuration values
  const supplyKink = dfn(opts.supplyKink, exp(0.8, 18));
  const supplyPerYearInterestRateBase = dfn(opts.supplyInterestRateBase, exp(0.0, 18));
  const supplyPerYearInterestRateSlopeLow = dfn(opts.supplyInterestRateSlopeLow, exp(0.05, 18));
  const supplyPerYearInterestRateSlopeHigh = dfn(opts.supplyInterestRateSlopeHigh, exp(2, 18));
  const borrowKink = dfn(opts.borrowKink, exp(0.8, 18));
  const borrowPerYearInterestRateBase = dfn(opts.borrowInterestRateBase, exp(0.005, 18));
  const borrowPerYearInterestRateSlopeLow = dfn(opts.borrowInterestRateSlopeLow, exp(0.1, 18));
  const borrowPerYearInterestRateSlopeHigh = dfn(opts.borrowInterestRateSlopeHigh, exp(3, 18));
  const storeFrontPriceFactor = await cometWithExtendedAssetList.storeFrontPriceFactor();
  const trackingIndexScale = await cometWithExtendedAssetList.trackingIndexScale();
  const baseTrackingSupplySpeed = await cometWithExtendedAssetList.baseTrackingSupplySpeed();
  const baseTrackingBorrowSpeed = await cometWithExtendedAssetList.baseTrackingBorrowSpeed();
  const baseMinForRewards = await cometWithExtendedAssetList.baseMinForRewards();
  const baseBorrowMin = await cometWithExtendedAssetList.baseBorrowMin();
  const targetReserves = await cometWithExtendedAssetList.targetReserves();
  const maxSupportedUtilization = await cometWithExtendedAssetList.maxSupportedUtilization();
  const targetHealthFactor = await cometWithExtendedAssetList.targetHealthFactor();


  const configuration = {
    governor: governor.address,
    pauseGuardian: pauseGuardian.address,
    extensionDelegate: extensionDelegateAssetList.address,
    baseToken: tokens[base].address,
    baseTokenPriceFeed: priceFeeds[base].address,
    supplyKink,
    supplyPerYearInterestRateBase,
    supplyPerYearInterestRateSlopeLow,
    supplyPerYearInterestRateSlopeHigh,
    borrowKink,
    borrowPerYearInterestRateBase,
    borrowPerYearInterestRateSlopeLow,
    borrowPerYearInterestRateSlopeHigh,
    storeFrontPriceFactor,
    trackingIndexScale,
    baseTrackingSupplySpeed,
    baseTrackingBorrowSpeed,
    baseMinForRewards,
    baseBorrowMin,
    targetReserves,
    maxSupportedUtilization,
    targetHealthFactor,
    assetList: assetList.address,
  };
  return configuration;
}

// Only for testing configurator. Non-configurator tests need to deploy the CometHarness instead.
export async function makeConfigurator(opts: ProtocolOpts = {}): Promise<ConfiguratorAndProtocol> {
  const signers = await ethers.getSigners();
  const governor = opts.governor || signers[0];

  // Deploy ProxyAdmin
  const ProxyAdmin = (await ethers.getContractFactory('CometProxyAdminOptimism')) as CometProxyAdminOptimism__factory;
  const proxyAdmin = await ProxyAdmin.connect(governor).deploy(governor.address);
  await proxyAdmin.deployed();

  // Deploy Configurator
  const ConfiguratorFactory = (await ethers.getContractFactory('ConfiguratorOptimism')) as ConfiguratorOptimism__factory;
  const configurator = await ConfiguratorFactory.deploy();
  await configurator.deployed();

  // Deploy Configurator proxy
  const initializeCalldata = (await configurator.populateTransaction.initialize(governor.address)).data;
  const ConfiguratorProxy = (await ethers.getContractFactory('ConfiguratorProxy')) as ConfiguratorProxy__factory;
  const configuratorProxy = await ConfiguratorProxy.deploy(configurator.address, proxyAdmin.address, initializeCalldata);
  await configuratorProxy.deployed();

  // The asset list is upgraded by the proxy admin and configured by the Configurator, so both exist before the protocol
  const {
    pauseGuardian,
    extensionDelegateAssetList,
    users,
    base,
    reward,
    cometWithExtendedAssetList,
    assetList,
    assetListFactory,
    tokens,
    unsupportedToken,
    priceFeeds,
  } = await makeProtocol({
    ...opts,
    assetListProxyAdmin: dfn(opts.assetListProxyAdmin, proxyAdmin.address),
    assetListConfigurator: dfn(opts.assetListConfigurator, configuratorProxy.address),
  });

  // Deploy Comet proxy
  const CometProxy = (await ethers.getContractFactory('TransparentUpgradeableProxy')) as TransparentUpgradeableProxy__factory;
  const cometProxyWithExtendedAssetList = await CometProxy.deploy(
    cometWithExtendedAssetList.address,
    proxyAdmin.address,
    (await cometWithExtendedAssetList.populateTransaction.initializeStorage()).data,
  );
  await cometProxyWithExtendedAssetList.deployed();

  // Deploy CometFactory
  const CometFactoryWithExtendedAssetListFactory = (await ethers.getContractFactory('CometFactoryWithExtendedAssetList')) as CometFactoryWithExtendedAssetList__factory;
  const cometFactoryWithExtendedAssetList = await CometFactoryWithExtendedAssetListFactory.deploy();
  await cometFactoryWithExtendedAssetList.deployed();

  // Set the initial factories and configuration for Comet in Configurator
  const configuratorAsProxy = configurator.attach(configuratorProxy.address);
  const configuration = await getConfigurationForConfigurator(
    opts,
    cometWithExtendedAssetList,
    governor,
    pauseGuardian,
    extensionDelegateAssetList,
    assetList,
    tokens,
    base,
    priceFeeds,
  );
  await configuratorAsProxy.connect(governor).setConfiguration(cometProxyWithExtendedAssetList.address, configuration);
  await configuratorAsProxy.connect(governor).setFactory(cometProxyWithExtendedAssetList.address, cometFactoryWithExtendedAssetList.address);
  await configuratorAsProxy.connect(governor).setAssetListFactory(cometProxyWithExtendedAssetList.address, assetListFactory.address);

  // The Configurator keeps the full asset configs, in the order the asset list was built with, so their hashes match
  const assets = opts.assets || defaultAssets();
  const collateralSymbols = Object.keys(assets).filter(symbol => symbol != base);
  for (let i = 0; i < collateralSymbols.length; i++) {
    const assetInfo = await assetList.getAssetInfo(i);
    await configuratorAsProxy.connect(governor).addAsset(cometProxyWithExtendedAssetList.address, {
      asset: assetInfo.asset,
      priceFeed: assetInfo.priceFeed,
      borrowCollateralFactor: assetInfo.borrowCollateralFactor,
      liquidateCollateralFactor: assetInfo.liquidateCollateralFactor,
      liquidationFactor: assetInfo.liquidationFactor,
      supplyCap: assetInfo.supplyCap,
    });
  }

  if(opts.marketAdminPermissionCheckerContract) {
    await configuratorAsProxy.connect(governor).setMarketAdminPermissionChecker(opts.marketAdminPermissionCheckerContract.address);
    await proxyAdmin.connect(governor).setMarketAdminPermissionChecker(opts.marketAdminPermissionCheckerContract.address);
  } else {
    const MarketAdminPermissionCheckerFactory = (await ethers.getContractFactory(
      'MarketAdminPermissionChecker'
    )) as MarketAdminPermissionChecker__factory;

    const marketAdminPermissionCheckerContract =  await MarketAdminPermissionCheckerFactory.deploy(
      governor.address,
      ethers.constants.AddressZero,
      ethers.constants.AddressZero
    );

    await configuratorAsProxy.connect(governor).setMarketAdminPermissionChecker(marketAdminPermissionCheckerContract.address);
    await proxyAdmin.connect(governor).setMarketAdminPermissionChecker(marketAdminPermissionCheckerContract.address);
  }

  return {
    opts,
    governor,
    pauseGuardian,
    extensionDelegateAssetList,
    users,
    base,
    reward,
    proxyAdmin,
    cometWithExtendedAssetList,
    assetList,
    assetListFactory,
    cometProxyWithExtendedAssetList,
    configurator,
    configuratorProxy,
    cometFactoryWithExtendedAssetList,
    tokens,
    unsupportedToken,
    priceFeeds,
  };
}

export type CollateralState = {
  tokenBalanceBefore: BigNumber;
  totalsCollateralBefore: BigNumber;
  collateralReservesBefore: BigNumber;
  seizeAmount: bigint;
  seizedValue: bigint;
};

export async function makeCollateralStates(
  comet: CometMainInterface,
  tokens: { [symbol: string]: FaucetToken | NonStandardFaucetFeeToken },
  keys: string[]
): Promise<Record<string, CollateralState>> {
  const col: Record<string, CollateralState> = {};
  for (const key of keys) {
    const asset = tokens[key] as FaucetToken;
    col[key] = {
      tokenBalanceBefore: await asset.balanceOf(comet.address),
      totalsCollateralBefore: (await comet.totalsCollateral(asset.address)).totalSupplyAsset,
      collateralReservesBefore: await comet.getCollateralReserves(asset.address),
      seizeAmount: 0n,
      seizedValue: 0n,
    };
  }
  return col;
}

export async function seedMarketActivity(
  comet: CometHarnessInterfaceExtendedAssetList,
  tokens: { [symbol: string]: FaucetToken | NonStandardFaucetFeeToken },
  priceFeeds: { [symbol: string]: SimplePriceFeed },
  lenderUser: SignerWithAddress,
  borrowerUser: SignerWithAddress,
  baseToken: FaucetToken,
  initialBaseFunding: bigint,
): Promise<void> {
  const collateralConfigs = [
    { key: 'COMP', amount: exp(1.5, 18) }, // ~$150
    { key: 'WETH', amount: exp(0.075, 18) }, // ~$150
    { key: 'USDT', amount: exp(150, 6) }, // ~$150
  ];

  // Seed the market with other users so balances are non-empty, simulating a live
  // market where reserves, supplies and borrows are already non-zero before the test acts.
  // The lender supplies the first 3 collaterals (~$150 each) and base liquidity.
  for (const config of collateralConfigs) {
    await tokens[config.key].allocateTo(lenderUser.address, config.amount);
    await tokens[config.key].connect(lenderUser).approve(comet.address, config.amount);
    await comet.connect(lenderUser).supply(tokens[config.key].address, config.amount);
  }

  // Seed base liquidity
  const baseTokenAmount = exp(2000, 6); // ~$2000
  await baseToken.allocateTo(lenderUser.address, baseTokenAmount);
  await baseToken.connect(lenderUser).approve(comet.address, baseTokenAmount);
  await comet.connect(lenderUser).supply(baseToken.address, baseTokenAmount);

  // seed reserves
  await baseToken.allocateTo(comet.address, initialBaseFunding);

  // The borrower supplies every collateral (~$100 each) and opens a ~$300 borrow.
  // amount = targetValue * scale / price (targetValue and price both in 1e8 units).
  const borrowerCollateralValue = exp(100, 8); // $100 in 1e8 price units
  const borrowAmount = exp(300, 6); // ~$300
  for (const symbol in tokens) {
    const { scale } = await comet.getAssetInfoByAddress(tokens[symbol].address);
    const price = (await priceFeeds[symbol].latestRoundData())[1].toBigInt();
    const amount = borrowerCollateralValue * scale.toBigInt() / price;
    await tokens[symbol].allocateTo(borrowerUser.address, amount);
    await tokens[symbol].connect(borrowerUser).approve(comet.address, amount);
    await comet.connect(borrowerUser).supply(tokens[symbol].address, amount);
  }
  await comet.connect(borrowerUser).withdraw(baseToken.address, borrowAmount); // ~$300
}

export async function makeRewards(opts: RewardsOpts = {}): Promise<Rewards> {
  const signers = await ethers.getSigners();

  const governor = opts.governor || signers[0];
  const configs = opts.configs || [];

  const RewardsFactory = (await ethers.getContractFactory('CometRewards')) as CometRewards__factory;
  const rewards = await RewardsFactory.deploy(governor.address);
  await rewards.deployed();

  for (const [comet, token, multiplier] of configs) {
    if (multiplier === undefined) await wait(rewards.setRewardConfig(comet.address, token.address));
    else await wait(rewards.setRewardConfigWithMultiplier(comet.address, token.address, multiplier));
  }

  return {
    opts,
    governor,
    rewards,
  };
}

export async function makeBulker(opts: BulkerOpts): Promise<BulkerInfo> {
  const signers = await ethers.getSigners();

  const admin = opts.admin || signers[0];
  const weth = opts.weth;

  const BulkerFactory = (await ethers.getContractFactory('BaseBulker')) as BaseBulker__factory;
  const bulker = await BulkerFactory.deploy(admin.address, weth);
  await bulker.deployed();

  return {
    opts,
    bulker,
  };
}
export async function bumpTotalsCollateral(cometWithExtendedAssetList: CometHarnessInterfaceExtendedAssetList, token: FaucetToken | NonStandardFaucetFeeToken, delta: bigint): Promise<TotalsCollateralStructOutput> {
  const t0 = await cometWithExtendedAssetList.totalsCollateral(token.address);
  const t1 = Object.assign({}, t0, { totalSupplyAsset: t0.totalSupplyAsset.toBigInt() + delta });
  await token.allocateTo(cometWithExtendedAssetList.address, delta);
  await wait(cometWithExtendedAssetList.setTotalsCollateral(token.address, t1));
  return t1;
}

// Raises the debt of an account without moving tokens or accruing, to reach states regular operations cannot
export async function bumpBorrow(cometWithExtendedAssetList: CometHarnessInterfaceExtendedAssetList, account: string, amount: bigint) {
  const principal = (await cometWithExtendedAssetList.userBasic(account)).principal.toBigInt();
  await wait(cometWithExtendedAssetList.setBasePrincipal(account, principal - amount));
  await setTotalsBasic(cometWithExtendedAssetList, { totalBorrowBase: (await cometWithExtendedAssetList.totalsBasic()).totalBorrowBase.toBigInt() + amount });
}

export async function allocateAndSupply(
  cometWithExtendedAssetList: CometHarnessInterfaceExtendedAssetList | CometWithExtendedAssetListContract,
  token: FaucetToken | NonStandardFaucetFeeToken,
  user: SignerWithAddress,
  amount: bigint
) {
  await wait(token.allocateTo(user.address, amount));
  await wait(token.connect(user).approve(cometWithExtendedAssetList.address, amount));
  await wait(cometWithExtendedAssetList.connect(user).supply(token.address, amount));
}

export async function setTotalsBasic(cometWithExtendedAssetList: CometHarnessInterfaceExtendedAssetList, overrides = {}): Promise<TotalsBasicStructOutput> {
  const t0 = await cometWithExtendedAssetList.totalsBasic();
  const t1 = Object.assign({}, t0, overrides);
  await wait(cometWithExtendedAssetList.setTotalsBasic(t1));
  return t1;
}

export async function updateAssetBorrowCollateralFactor(configurator: Configurator, cometProxyAdmin: CometProxyAdmin, cometAddress: string, assetAddress: string, borrowCF: bigint, governor: SignerWithAddress) {
  await configurator.connect(governor).updateAssetBorrowCollateralFactor(cometAddress, assetAddress, borrowCF);
  await cometProxyAdmin.connect(governor).deployAndUpgradeTo(configurator.address, cometAddress);
}

export async function updateAssetLiquidateCollateralFactor(configurator: Configurator, cometProxyAdmin: CometProxyAdmin, cometAddress: string, assetAddress: string, liquidateCF: bigint, governor: SignerWithAddress) {
  await configurator.connect(governor).updateAssetLiquidateCollateralFactor(cometAddress, assetAddress, liquidateCF);
  await cometProxyAdmin.connect(governor).deployAndUpgradeTo(configurator.address, cometAddress);
}

export async function getLiquidity(comet: CometWithExtendedAssetList, token: FaucetToken | NonStandardFaucetFeeToken, amount: bigint): Promise<BigNumber> {
  const assetInfo = await comet.getAssetInfoByAddress(token.address);
  const priceUSD = mulPrice(amount, await comet.getPrice(assetInfo.priceFeed), assetInfo.scale);
  return BigNumber.from(priceUSD).mul(assetInfo.borrowCollateralFactor).div(factorScale);
}

export async function getLiquidityWithLiquidateCF(comet: CometMainInterface, token: FaucetToken | NonStandardFaucetFeeToken, amount: bigint): Promise<BigNumber> {
  const assetInfo = await comet.getAssetInfoByAddress(token.address);
  const priceUSD = mulPrice(amount, await comet.getPrice(assetInfo.priceFeed), assetInfo.scale);
  if (assetInfo.liquidateCollateralFactor.eq(0)) {
    return BigNumber.from(0);
  }
  return BigNumber.from(priceUSD).mul(assetInfo.liquidateCollateralFactor).div(factorScale);
}

export function objectify(arrayObject) {
  const obj = {};
  for (const key in arrayObject) {
    if (isNaN(Number(key))) {
      const value = arrayObject[key];
      if (value._isBigNumber) {
        obj[key] = BigInt(value);
      } else {
        obj[key] = value;
      }
    }
  }
  return obj;
}

export async function baseBalanceOf(comet: CometInterface, account: string): Promise<bigint> {
  const balanceOf = await comet.balanceOf(account);
  const borrowBalanceOf = await comet.borrowBalanceOf(account);
  return balanceOf.sub(borrowBalanceOf).toBigInt();
}

type Portfolio = {
  internal: {
    [symbol: string]: bigint;
  };
  external: {
    [symbol: string]: bigint;
  };
};

type TotalsAndReserves = {
  totals: {
    [symbol: string]: bigint;
  };
  reserves: {
    [symbol: string]: bigint;
  };
};

export async function portfolio({ cometWithExtendedAssetList, base, tokens }, account): Promise<Portfolio> {
  const internal = { [base]: await baseBalanceOf(cometWithExtendedAssetList, account) };
  const external = { [base]: BigInt(await tokens[base].balanceOf(account)) };
  for (const symbol in tokens) {
    if (symbol != base) {
      internal[symbol] = BigInt(await cometWithExtendedAssetList.collateralBalanceOf(account, tokens[symbol].address));
      external[symbol] = BigInt(await tokens[symbol].balanceOf(account));
    }
  }
  return { internal, external };
}

export async function totalsAndReserves({ cometWithExtendedAssetList, base, tokens }): Promise<TotalsAndReserves> {
  const totals = { [base]: BigInt((await cometWithExtendedAssetList.totalsBasic()).totalSupplyBase) };
  const reserves = { [base]: BigInt(await cometWithExtendedAssetList.getReserves()) };
  for (const symbol in tokens) {
    if (symbol != base) {
      totals[symbol] = BigInt((await cometWithExtendedAssetList.totalsCollateral(tokens[symbol].address)).totalSupplyAsset);
      reserves[symbol] = BigInt(await cometWithExtendedAssetList.getCollateralReserves(tokens[symbol].address));
    }
  }
  return { totals, reserves };
}

export interface TransactionResponseExt extends TransactionResponse {
  receipt: TransactionReceipt;
}

export async function wait(tx: TransactionResponse | Promise<TransactionResponse>): Promise<TransactionResponseExt> {
  const tx_ = await tx;
  let receipt = await tx_.wait();
  return {
    ...tx_,
    receipt,
  };
}

export function event(tx, index) {
  const ev = tx.receipt.events[index],
    args = {};
  for (const k in ev.args) {
    const v = ev.args[k];
    if (isNaN(Number(k))) {
      if (v._isBigNumber) {
        args[k] = BigInt(v);
      } else if (Array.isArray(v)) {
        args[k] = convertToBigInt(v);
      } else {
        args[k] = v;
      }
    }
  }
  return { [ev.event]: args };
}

// Convert all BigNumbers in an array into BigInts
function convertToBigInt(arr) {
  const newArr = [];
  for (const v of arr) {
    if (Array.isArray(v)) {
      newArr.push(convertToBigInt(v));
    } else {
      newArr.push(v._isBigNumber ? BigInt(v) : v);
    }
  }
  return newArr;
}

export function getGasUsed(tx: TransactionResponseExt): bigint {
  return tx.receipt.gasUsed.mul(tx.receipt.effectiveGasPrice).toBigInt();
}

/*//////////////////////////////////////////////////////////////
                          FORK SETUP
//////////////////////////////////////////////////////////////*/

export async function setupFork(blockNumber?: number, jsonRpcUrl?: string) {
  const mainnetConfig = hre.config.networks.mainnet as any;

  await hre.network.provider.request({
    method: 'hardhat_reset',
    params: [
      {
        forking: {
          jsonRpcUrl: jsonRpcUrl ?? mainnetConfig.url,
          blockNumber: blockNumber ?? undefined,
        },
      },
    ],
  });
}