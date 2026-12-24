import { expect } from 'chai';
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';
import {
  BigNumber,
  BigNumberish,
  Contract,
  ContractReceipt,
  ContractTransaction,
  Event,
  EventFilter,
  constants,
  utils,
} from 'ethers';
import { execSync } from 'child_process';
import { existsSync, unlinkSync } from 'fs';
import { CometContext } from '../context/CometContext';
import CometAsset from '../context/CometAsset';
import { exp } from '../../test/helpers';
import { DeploymentManager } from '../../plugins/deployment_manager';
import { impersonateAddress } from '../../plugins/scenario/utils';
import { ProposalState, OpenProposal } from '../context/Gov';
import { debug } from '../../plugins/deployment_manager/Utils';
import { COMP_WHALES } from '../../src/deploy';
import relayMessage from './relayMessage';
import { mineBlocks, setEtherBalance, setNextBaseFeeToZero, setNextBlockTimestamp } from './hreUtils';
import { vnetHreForBase } from '../../plugins/scenario/utils/hreForBase';
import { getOrCreateVirtualTestnet } from './tenderlyVnet';
import { AssetList, BaseBridgeReceiver, CometInterface, CometProxyAdmin, Configurator, ERC20, FaucetToken } from '../../build/types';
import { servicePatch2 } from './versionControl';
import CometActor from './../context/CometActor';
import { isBridgeProposal } from './isBridgeProposal';
import { Interface } from 'ethers/lib/utils';
import axios from 'axios';
export { mineBlocks, setEtherBalance, setNextBaseFeeToZero, setNextBlockTimestamp };
import { readFileSync } from 'fs';
import path from 'path';
export { MAX_ASSETS, UINT256_MAX, SECONDS_PER_YEAR } from './constants';
import { MAX_ASSETS, SECONDS_PER_YEAR } from './constants';

export * from './hreUtils';
export * from './versionControl';
export * from './userOperations';

/** Convert a per-year interest factor to per-second (Comet constructor truncation). */
export function perSecond(perYear: BigNumber): BigNumber {
  return perYear.div(SECONDS_PER_YEAR);
}

export interface ComparativeAmount {
  val: number;
  op: ComparisonOp;
}

export enum ComparisonOp {
  GTE,
  GT,
  LTE,
  LT,
  EQ,
}

const usedSigners = new Map<string, string[]>();

export async function getSignerForProposal(
  dm: DeploymentManager,
  gm: DeploymentManager
) {
  const network = dm.network;
  const deployment = dm.deployment;
  const key = `${network}-${deployment}`;
  if (!usedSigners.has(key)) {
    usedSigners.set(key, []);
  }
  const signers = usedSigners.get(key);
  if (signers.length == 0) {
    const signer = (await gm.getSigners())[0];
    signers.push(signer.address);
    return signer;
  } else {
    const signerAddress = COMP_WHALES[gm.network][signers.length];
    console.log(signerAddress);
    signers.push(signerAddress);
    // impersonate
    await gm.hre.network.provider.request({
      method: 'hardhat_impersonateAccount',
      params: [signerAddress],
    });
    await gm.hre.network.provider.request({
      method: 'hardhat_setBalance',
      params: [signerAddress, (BigNumber.from(exp(1, 18))).toHexString()],
    });
    return await gm.getSigner(signerAddress);
  }
}

export const max = (...args) => args.reduce((m, e) => (e > m ? e : m));
export const min = (...args) => args.reduce((m, e) => (e < m ? e : m));

export function abs(x: bigint): bigint {
  return x < 0n ? -x : x;
}

export function expectApproximately(
  expected: bigint,
  actual: bigint,
  precision = 0n
) {
  expect(BigNumber.from(abs(expected - actual))).to.be.lte(
    BigNumber.from(precision)
  );
}

export function expectBase(expected: bigint, actual: bigint, precision = 2n) {
  expectApproximately(expected, actual, precision);
}

export function expectRevertCustom(
  tx: Promise<ContractReceipt | ContractTransaction>,
  custom: string
) {
  return tx
    .then((_) => {
      throw new Error('Expected transaction to be reverted');
    })
    .catch((e) => {
      const selector = utils
        .keccak256(
          custom
            .split('')
            .reduce((a, s) => a + s.charCodeAt(0).toString(16), '0x')
        )
        .slice(2, 2 + 8);
      const errorName = custom.replace(/\(\)$/, '');
      const escaped = custom.replace(/[()]/g, '\\$&');

      // ethers sometimes decodes the error (CALL_EXCEPTION), sometimes only the selector
      if (
        e.errorName === errorName ||
        e.errorSignature === custom ||
        e.data === `0x${selector}`
      ) {
        return;
      }

      const patterns = [
        new RegExp(`custom error '${escaped}'`),
        new RegExp(`unrecognized custom error with selector ${selector}`),
        new RegExp(
          `unrecognized custom error \\(return data: 0x${selector}\\)`
        ),
        new RegExp(`errorSignature="${escaped}"`),
        new RegExp(`errorName="${errorName}"`),
        new RegExp(`data="0x${selector}"`),
      ];
      for (const pattern of patterns)
        if (pattern.test(e.message) || pattern.test(e.reason)) return;
      throw new Error(
        `Expected revert message in one of [${patterns}], but reverted with: ${e.message}`
      );
    });
}

export function expectRevertMatches(
  tx: Promise<ContractReceipt | ContractTransaction>,
  patterns: RegExp[]
) {
  return tx
    .then((_) => {
      throw new Error('Expected transaction to be reverted');
    })
    .catch((e) => {
      for (const pattern of patterns) if (pattern.test(e.message)) return;
      throw new Error(
        `Expected revert message in one of ${patterns}, but reverted with: ${e.message}`
      );
    });
}

export function requireString(o: object, key: string, err: string): string {
  let value: unknown = o[key];
  if (value === undefined) {
    throw new Error(err);
  }
  if (typeof value !== 'string') {
    throw new Error(`${err} [requirement ${key} required to be string type]`);
  }
  return value;
}

export function requireList<T>(o: object, key: string, err: string): T[] {
  let value: unknown = o[key];
  if (value === undefined) {
    throw new Error(err);
  }
  if (!Array.isArray(value)) {
    throw new Error(`${err} [requirement ${key} required to be list type]`);
  }
  return value as T[];
}

export function requireNumber(o: object, key: string, err: string): number {
  let value: unknown = o[key];
  if (value === undefined) {
    throw new Error(err);
  }
  if (typeof value !== 'number') {
    throw new Error(`${err} [requirement ${key} required to be number type]`);
  }
  return value;
}

export function optionalNumber(o: object, key: string): number | undefined {
  let value: unknown = o[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number') {
    throw new Error(`[requirement ${key} required to be number type]`);
  }
  return value;
}

export function* subsets<T>(array: T[], offset = 0): Generator<T[]> {
  while (offset < array.length) {
    const first = array[offset++];
    for (const subset of subsets(array, offset)) {
      subset.push(first);
      yield subset;
    }
  }
  yield [];
}

export function getExpectedBaseBalance(
  balance: bigint,
  baseIndexScale: bigint,
  borrowOrSupplyIndex: bigint
): bigint {
  const principalValue = (balance * baseIndexScale) / borrowOrSupplyIndex;
  const baseBalanceOf = (principalValue * borrowOrSupplyIndex) / baseIndexScale;
  return baseBalanceOf;
}

// A supplier's balance at a given supply index, computed from their stored principal.
// Read the principal before a transaction and apply the index from after it: the transaction
// accrues interest before it moves any funds, so a balance read beforehand misses the interest
// earned in the block the transaction lands in.
export function presentValueSupply(principal: bigint, baseSupplyIndex: bigint, baseIndexScale: bigint): bigint {
  return (principal * baseSupplyIndex) / baseIndexScale;
}

// A borrower's debt at a given borrow index, computed from their stored (negative) principal.
// Same idea as presentValueSupply: read the principal before a transaction, apply the index from after it.
export function presentValueBorrow(principal: bigint, baseBorrowIndex: bigint, baseIndexScale: bigint): bigint {
  return (-principal * baseBorrowIndex) / baseIndexScale;
}

export function getInterest(balance: bigint, rate: bigint, seconds: bigint) {
  return (balance * rate * seconds) / 10n ** 18n;
}

export async function getActorAddressFromName(
  name: string,
  context: CometContext
): Promise<string> {
  if (name.startsWith('$')) {
    const cometRegex = /comet/;
    let actorAddress: string;
    if (cometRegex.test(name)) {
      // If name matches regex, e.g. '$comet'
      actorAddress = (await context.getComet()).address;
    } else {
      throw new Error(`Invalid actor name: ${name}`);
    }
    return actorAddress;
  } else {
    return context.actors[name].address;
  }
}

export async function getAssetFromName(
  name: string,
  context: CometContext
): Promise<CometAsset> {
  let comet = await context.getComet(); // TODO: can optimize by taking this as an arg instead
  if (name.startsWith('$')) {
    const collateralAssetRegex = /asset[0-9]+/;
    const baseAssetRegex = /base/;
    let asset: string;
    if (collateralAssetRegex.test(name)) {
      // If name matches regex, e.g. '$asset10'
      const assetIndex = name.match(/[0-9]+/g)![0];
      ({ asset } = await comet.getAssetInfo(assetIndex));
    } else if (baseAssetRegex.test(name)) {
      // If name matches 'base'
      asset = await comet.baseToken();
    } else {
      throw new Error(`Invalid asset name: ${name}`);
    }
    return context.getAssetByAddress(asset);
  } else {
    // If name doesn't match regex, try to find the asset directly from the assets list
    return context.assets[name];
  }
}

// Returns the amount that needs to be transferred to satisfy a constraint
export function getToTransferAmount(
  amount: ComparativeAmount,
  existingBalance: bigint,
  decimals: number
): bigint {
  let toTransfer = 0n;
  switch (amount.op) {
    case ComparisonOp.EQ:
      toTransfer = exp(amount.val, decimals) - existingBalance;
      break;
    case ComparisonOp.GTE:
      // `toTransfer` should not be negative
      toTransfer = max(exp(amount.val, decimals) - existingBalance, 0n);
      break;
    case ComparisonOp.LTE:
      // `toTransfer` should not be positive
      toTransfer = min(exp(amount.val, decimals) - existingBalance, 0n);
      break;
    case ComparisonOp.GT:
      toTransfer = exp(amount.val, decimals) - existingBalance + 1n;
      break;
    case ComparisonOp.LT:
      toTransfer = exp(amount.val, decimals) - existingBalance - 1n;
      break;
    default:
      throw new Error(`Bad amount: ${JSON.stringify(amount)}`);
  }
  return toTransfer;
}

// `amount` should be the unit amount of an asset instead of the gwei amount
export function parseAmount(amount): ComparativeAmount {
  switch (typeof amount) {
    case 'bigint':
      return amount >= 0n
        ? { val: Number(amount), op: ComparisonOp.GTE }
        : { val: Number(amount), op: ComparisonOp.LTE };
    case 'number':
      return amount >= 0
        ? { val: amount, op: ComparisonOp.GTE }
        : { val: amount, op: ComparisonOp.LTE };
    case 'string':
      return matchGroup(amount, {
        GTE: />=\s*(-?\d+)/,
        GT: />\s*(-?\d+)/,
        LTE: /<=\s*(-?\d+)/,
        LT: /<\s*(-?\d+)/,
        EQ: /==\s*(-?\d+)/,
      });
    case 'object':
      return amount;
    default:
      throw new Error(`Unrecognized amount: ${JSON.stringify(amount)}`);
  }
}

function matchGroup(str, patterns): ComparativeAmount {
  for (const k in patterns) {
    const match = patterns[k].exec(str);
    if (match) return { val: match[1], op: ComparisonOp[k] };
  }
  throw new Error(`No match for ${str} in ${patterns}`);
}

export async function modifiedPaths(
  pattern: RegExp,
  against: string = 'origin/main'
): Promise<string[]> {
  const output = execSync(
    `git diff --numstat $(git merge-base ${against} HEAD)`
  );
  const paths = output
    .toString()
    .split('\n')
    .map((l) => l.split(/\s+/)[2]);
  const modified = paths.filter((p) => pattern.test(p) && existsSync(p));
  return modified;
}

export async function isValidAssetIndex(
  ctx: CometContext,
  assetNum: number
): Promise<boolean> {
  // Sanity checks
  if (assetNum < 0) return false;
  if (assetNum >= MAX_ASSETS) return false;
  // Asset info checks. If any of these are false, the asset is invalid. This means that the asset is deprecated.
  const comet = await ctx.getComet();

  const numAssets = await comet.numAssets();
  if (assetNum >= numAssets) return false;

  const assetInfo = await comet.getAssetInfo(assetNum);
  if (assetInfo.borrowCollateralFactor.toBigInt() == 0n) return false;
  if (assetInfo.supplyCap.toBigInt() == 0n) return false;
  if (assetInfo.liquidateCollateralFactor.toBigInt() == 0n) return false;
  if (assetInfo.liquidationFactor.toBigInt() == 0n) return false;
  if (assetInfo.liquidateCollateralFactor.toBigInt() <= assetInfo.borrowCollateralFactor.toBigInt()) return false;
  return true;
}

export async function isAssetDelisted(
  ctx: CometContext,
  assetNum: number
): Promise<boolean> {
  const comet = await ctx.getComet();
  const assetInfo = await comet.getAssetInfo(assetNum);
  return assetInfo.borrowCollateralFactor.toBigInt() === 0n;
}

/// Finds the index of the first collateral asset that can back a borrow in the bulker scenarios.
/// The wrapped native token is skipped, since it is supplied and withdrawn through the native token actions,
/// and so are delisted assets, which have a zero borrow collateral factor. Returns -1 if there is none.
export async function getBulkerCollateralIndex(ctx: CometContext): Promise<number> {
  const bulker = await ctx.getBulker();
  if (bulker == null) return -1;

  const comet = await ctx.getComet();
  const wrappedNativeToken = (await bulker.wrappedNativeToken()).toLowerCase();
  const numAssets = await comet.numAssets();
  for (let i = 0; i < numAssets; i++) {
    const { asset } = await comet.getAssetInfo(i);
    if (asset.toLowerCase() === wrappedNativeToken) continue;
    if (await isAssetDelisted(ctx, i)) continue;
    return i;
  }
  return -1;
}

export async function isTriviallySourceable(
  ctx: CometContext,
  assetNum: number,
  amount: number
): Promise<boolean> {
  const fauceteer = await ctx.getFauceteer();
  // If fauceteer does not exist (e.g. mainnet), then token is likely sourceable from events
  if (fauceteer == null) return true;

  const comet = await ctx.getComet();
  const assetInfo = await comet.getAssetInfo(assetNum);
  const asset = ctx.getAssetByAddress(assetInfo.asset);
  const amountInWei = BigInt(amount) * assetInfo.scale.toBigInt();
  // Fauceteer should have greater than the expected amount of the asset
  return (await asset.balanceOf(fauceteer.address)) > amountInWei;
}

export async function isBulkerSupported(ctx: CometContext): Promise<boolean> {
  const bulker = await ctx.getBulker();
  return bulker == null ? false : true;
}

export async function hasMinBorrowGreaterThanOne(
  ctx: CometContext
): Promise<boolean> {
  const comet = await ctx.getComet();
  const minBorrow = (await comet.baseBorrowMin()).toBigInt();
  return minBorrow > 1n;
}

type DeploymentCriterion = {
  network?: string;
  deployment?: string;
};

export function matchesDeployment(
  ctx: CometContext,
  deploymentCriteria: DeploymentCriterion[]
): boolean {
  const currentDeployment = {
    network: ctx.world.base.network,
    deployment: ctx.world.base.deployment,
  };

  function matchesCurrentDeployment(deploymentCriterion: DeploymentCriterion) {
    for (const [k, v] of Object.entries(deploymentCriterion)) {
      if (currentDeployment[k] !== v) return false;
    }
    return true;
  }

  return deploymentCriteria.some(matchesCurrentDeployment);
}

export async function isRewardSupported(ctx: CometContext): Promise<boolean> {
  const rewards = await ctx.getRewards();
  const comet = await ctx.getComet();
  const COMP = await ctx.getComp();

  if (rewards == null) return false;

  const [rewardTokenAddress] = await rewards.rewardConfig(comet.address);
  if (rewardTokenAddress === constants.AddressZero) return false;

  const totalSupply = await COMP.totalSupply();
  if (totalSupply.toBigInt() < exp(1, 18)) return false;

  return true;
}

export function isBridgedDeployment(ctx: CometContext): boolean {
  return ctx.world.auxiliaryDeploymentManager !== undefined;
}

/**
 * @notice Checks if the market is fresh (no supplies and no borrows)
 * @dev A fresh market has totalSupplyBase == 0 and totalBorrowBase == 0
 *      This is used to filter scenarios that should only run on new/empty markets
 */
export async function isFreshMarket(ctx: CometContext): Promise<boolean> {
  try {
    const comet = await ctx.getComet();
    const totals = await comet.totalsBasic();
    return totals.totalSupplyBase.isZero() && totals.totalBorrowBase.isZero();
  } catch (error) {
    return false;
  }
}

/**
 * @notice Whether interest takes utilization of the market above its limit: debt grows faster than supply only while
 *         the borrow rate is above the supply rate
 */
export async function utilizationGrowsAboveLimit(ctx: CometContext): Promise<boolean> {
  const comet = await ctx.getComet();
  const maxSupportedUtilization = await comet.maxSupportedUtilization();
  return (await comet.getBorrowRate(maxSupportedUtilization)).gt(await comet.getSupplyRate(maxSupportedUtilization));
}

/**
 * @notice Deploys an ERC20 token that is not listed in the market, for scenarios that expect Comet to reject it
 */
export async function deployUnsupportedAsset(ctx: CometContext): Promise<FaucetToken> {
  return await ctx.world.deploymentManager.deploy(
    'unsupportedAsset',
    'test/FaucetToken.sol',
    [0, 'Unsupported Asset', 18, 'UNSUPPORTED']
  ) as FaucetToken;
}

export async function fetchLogs(
  contract: Contract,
  filter: EventFilter,
  fromBlock: number,
  toBlock: number,
  BLOCK_SPAN = 2047
): Promise<Event[]> {
  if (toBlock - fromBlock > BLOCK_SPAN) {
    const midBlock = fromBlock + BLOCK_SPAN;
    const logs = await contract.queryFilter(filter, fromBlock, midBlock);
    return logs.concat(
      await fetchLogs(contract, filter, midBlock + 1, toBlock)
    );
  } else {
    return contract.queryFilter(filter, fromBlock, toBlock);
  }
}

async function redeployRenzoOracle(dm: DeploymentManager) {
  if (dm.network === 'mainnet') {
    // renzo admin 	0xD1e6626310fD54Eceb5b9a51dA2eC329D6D4B68A
    const renzoOracle = new Contract(
      '0x5a12796f7e7EBbbc8a402667d266d2e65A814042',
      [
        'function setOracleAddress(address _token, address _oracleAddress) external',
      ],
      dm.hre.ethers.provider
    );

    const admin = await impersonateAddress(
      dm,
      '0xD1e6626310fD54Eceb5b9a51dA2eC329D6D4B68A'
    );
    // set balance
    await dm.hre.ethers.provider.send('hardhat_setBalance', [
      admin.address,
      dm.hre.ethers.utils.hexStripZeros(
        dm.hre.ethers.utils.parseUnits('100', 'ether').toHexString()
      ),
    ]);

    const newOracle = await dm.deploy(
      'renzo:Oracle',
      'test/MockRenzoOracle.sol',
      [
        '0x86392dC19c0b719886221c78AB11eb8Cf5c52812', // stETH / ETH oracle address
      ]
    );

    await renzoOracle
      .connect(admin)
      .setOracleAddress(
        '0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84',
        newOracle.address
      );
  }
}

const tokens = [
  ['mainnet', 'WETH', '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'],
  ['mainnet', 'LINK', '0x514910771AF9Ca656af840dff83E8264EcF986CA'],
  ['mainnet', 'GHO', '0x40D16FC0246aD3160Ccc09B8D0D3A2cD28aE6C2f'],
  ['ronin', 'WETH', '0xc99a6a985ed2cac1ef41640596c5a5f9f4e19ef5'],
  ['ronin', 'WRON', '0xe514d9deb7966c8be0ca922de8a064264ea6bcd4'],
  ['ronin', 'LINK', '0x3902228d6a3d2dc44731fd9d45fee6a61c722d0b'],
];

const dest = new Map<string, string>([
  ['ronin', '6916147374840168594'],
  ['mainnet', '5009297550715157269'],
]);

export async function updateCCIPStats(
  dm: DeploymentManager,
  tenderlyLogs?: any[]
) {
  const config = [
    {
      network: 'mainnet',
      commitStore: '0x2aa101bf99caef7fc1355d4c493a1fe187a007ce',
      priceRegistry: '0x8c9b2Efb7c64C394119270bfecE7f54763b958Ad'
    },
    {
      network: 'ronin',
      commitStore: '0x28c66d9693b2634b2f3b170f6d9584eec2f72ff0',
      priceRegistry: '0xefCEa3CFA330adcDdeCe99219C57fd45cd166ac1'
    }
  ];
  const { commitStore, priceRegistry } = config.find(c => c.network === dm.network) || {};
  if (!commitStore || !priceRegistry) {
    console.log(`No CCIP config for network ${dm.network}, skipping CCIP stats update.`);
    return;
  }
  const abi = [
    {
      inputs: [
        {
          components: [
            {
              components: [
                {
                  internalType: 'address',
                  name: 'sourceToken',
                  type: 'address',
                },
                {
                  internalType: 'uint224',
                  name: 'usdPerToken',
                  type: 'uint224',
                },
              ],
              internalType: 'struct TokenPriceUpdate[]',
              name: 'tokenPriceUpdates',
              type: 'tuple[]',
            },
            {
              components: [
                {
                  internalType: 'uint64',
                  name: 'destChainSelector',
                  type: 'uint64',
                },
                {
                  internalType: 'uint224',
                  name: 'usdPerUnitGas',
                  type: 'uint224',
                },
              ],
              internalType: 'struct GasPriceUpdate[]',
              name: 'gasPriceUpdates',
              type: 'tuple[]',
            },
          ],
          internalType: 'struct PriceUpdates',
          name: 'priceUpdates',
          type: 'tuple',
        },
      ],
      name: 'updatePrices',
      outputs: [],
      stateMutability: 'nonpayable',
      type: 'function',
    },
    {
      inputs: [
        {
          internalType: 'uint64',
          name: 'destChainSelector',
          type: 'uint64',
        },
      ],
      name: 'getDestinationChainGasPrice',
      outputs: [
        {
          components: [
            {
              internalType: 'uint224',
              name: 'value',
              type: 'uint224',
            },
            {
              internalType: 'uint32',
              name: 'timestamp',
              type: 'uint32',
            },
          ],
          internalType: 'struct TimestampedPackedUint224',
          name: '',
          type: 'tuple',
        },
      ],
      stateMutability: 'view',
      type: 'function',
    },
    {
      inputs: [
        {
          internalType: 'address',
          name: 'token',
          type: 'address',
        },
      ],
      name: 'getTokenPrice',
      outputs: [
        {
          components: [
            {
              internalType: 'uint224',
              name: 'value',
              type: 'uint224',
            },
            {
              internalType: 'uint32',
              name: 'timestamp',
              type: 'uint32',
            },
          ],
          internalType: 'struct TimestampedPackedUint224',
          name: '',
          type: 'tuple',
        },
      ],
      stateMutability: 'view',
      type: 'function',
    },
  ];

  await dm.hre.network.provider.request({
    method: 'hardhat_impersonateAccount',
    params: [commitStore],
  });

  await dm.hre.network.provider.request({
    method: 'hardhat_setBalance',
    params: [commitStore, '0x56bc75e2d63100000'],
  });
  const commitStoreSigner = await dm.hre.ethers.getSigner(commitStore);

  const registryContract = new Contract(
    priceRegistry,
    abi,
    dm.hre.ethers.provider
  );

  const tokenPrices = [];
  const gasPrices = [];
  for (const [network, , address] of tokens) {
    if (network !== dm.network) continue;
    const price = await registryContract.getTokenPrice(address);
    tokenPrices.push([address, price.value]);
  }

  for (const [, chainSelector] of dest) {
    try {
      const price = await registryContract.getDestinationChainGasPrice(chainSelector);
      gasPrices.push([chainSelector, price.value]);
    } catch (e) {
      continue;
    }
  }

  if (tenderlyLogs) {
    dm.stashRelayMessage(
      priceRegistry,
      registryContract.interface.encodeFunctionData('updatePrices', [
        {
          tokenPriceUpdates: tokenPrices,
          gasPriceUpdates: gasPrices,
        },
      ]),
      commitStore
    );
  }

  const tx0 = await commitStoreSigner.sendTransaction({
    to: priceRegistry,
    data: registryContract.interface.encodeFunctionData('updatePrices', [
      {
        tokenPriceUpdates: tokenPrices,
        gasPriceUpdates: gasPrices,
      },
    ]),
  });

  await tx0.wait();
}

const REDSTONE_FEEDS = {
  mantle: [
    '0x3DFA26B9A15D37190bB8e50aE093730DcA88973E', // USDe / USD
    '0x9b2C948dbA5952A1f5Ab6fA16101c1392b8da1ab', // mETH / ETH
    '0xFc34806fbD673c21c1AEC26d69AA247F1e69a2C6', // ETH / USD
  ],
  unichain: [
    '0xe8D9FbC10e00ecc9f0694617075fDAF657a76FB2', // ETH / USD
    '0xD15862FC3D5407A03B696548b6902D6464A69b8c', // USDC / ETH
    '0xc44be6D00307c3565FDf753e852Fc003036cBc13', // BTC / USD
    '0xf1454949C6dEdfb500ae63Aa6c784Aa1Dde08A6c', // UNI / USD
    '0x24c8964338Deb5204B096039147B8e8C3AEa42Cc', // wstETH / ETH
    '0xBf3bA2b090188B40eF83145Be0e9F30C6ca63689', // weETH / ETH
    '0xa0f2EF6ceC437a4e5F6127d6C51E1B0d3A746911', // ezETH / ETH
    '0x85C4F855Bc0609D2584405819EdAEa3aDAbfE97D', // rsETH / ETH
  ],
};

async function getProxyAdmin(
  dm: DeploymentManager,
  proxyAddress: string
): Promise<string> {
  // Retrieve the proxy admin address
  const admin = await dm.hre.ethers.provider.getStorageAt(
    proxyAddress,
    '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103'
  );
  // Convert the admin address to a checksum address
  const adminAddress = dm.hre.ethers.utils.getAddress(
    '0x' + admin.substring(26)
  );
  return adminAddress;
}

async function mockAllRedstoneOracles(dm: DeploymentManager) {
  const feeds = REDSTONE_FEEDS[dm.network];
  if (!Array.isArray(feeds)) {
    debug(`No redstone feeds found for network: ${dm.network}`);
    return;
  }
  for (const feed of feeds) {
    console.log(`Mocking Redstone oracle for feed: ${feed}`);
    try {
      await dm.getContractOrThrow(`MockRedstoneOracle:${feed}`);
    } catch (_) {
      await mockRedstoneOracle(dm, feed);
    }
  }
}

async function mockRedstoneOracle(dm: DeploymentManager, feed: string) {
  const feedContract = new Contract(
    feed,
    [
      'function latestRoundData() external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
    ],
    await dm.getSigner()
  );
  const proxyAdminAddress = await getProxyAdmin(dm, feed);
  const proxyAdmin = new Contract(
    proxyAdminAddress,
    [
      'function upgrade(address proxy, address newImplementation) external',
      'function owner() external view returns (address)',
    ],
    await dm.getSigner()
  );
  const ownerAddress = await proxyAdmin.owner();
  const owner = await impersonateAddress(dm, ownerAddress);
  // set balance
  await dm.hre.ethers.provider.send('hardhat_setBalance', [
    owner.address,
    dm.hre.ethers.utils.hexStripZeros(
      dm.hre.ethers.utils.parseUnits('100', 'ether').toHexString()
    ),
  ]);
  const price = (await feedContract.latestRoundData()).answer;
  console.log(`Current price for ${feed} is ${price}`);
  const newImplementation = await dm.deploy(
    `MockRedstoneOracle:${feed}`,
    'test/MockRedstoneOracle.sol',
    [feed, price],
    true
  );
  await proxyAdmin.connect(owner).upgrade(feed, newImplementation.address);
}

export async function tenderlyExecute(
  gdm: DeploymentManager,
  bdm: DeploymentManager,
  governor: Contract,
  timelock: Contract
): Promise<void> {
  const latest = await gdm.hre.ethers.provider.getBlock('latest');
  const B0 = BigInt(latest.number);
  const T0 = BigInt(latest.timestamp);

  const blockStart = B0 + 1n;
  const blockEnd = blockStart + 1n;
  const blockCast = blockEnd;
  const blockQueue = blockCast + 1n;
  const blockExec = blockQueue + 3n;

  const tsShift = (t: bigint, dBlocks: bigint) => t + dBlocks * 12n;
  const timestampCast = tsShift(T0, blockCast - B0);
  const timestampQueue = tsShift(T0, blockQueue - B0);
  const timestampExec = tsShift(T0, blockExec - B0);

  const proposalArgs = loadCachedProposal();
  proposalArgs.pop();
  const id = BigInt(await governor.proposalCount());
  const govIF = new Interface(governor.interface.fragments);
  const signer = await gdm.getSigner();
  const fromAddr = await signer.getAddress();

  const patchTL = { '0x2': '0x' + '00'.repeat(64) };

  const packed = (1n << 48n) | 1n;
  const rawGS = gdm.hre.ethers.utils.hexZeroPad(
    gdm.hre.ethers.BigNumber.from(packed).toHexString(),
    32
  );
  const keyGS =
    '0x00d7616c8fe29c6c2fbe1d0c5bc8f2faa4c35b43746e70b24b4d532752affd01';

  const basePLQ = BigInt(
    '0x042f525fd47e44d02e065dd7bb464f47b4f926fbd05b5e087891ebd756adf100'
  );
  const slotVoteExt = '0x' + basePLQ.toString(16).padStart(64, '0');
  const slotMapRoot = '0x' + (basePLQ + 1n).toString(16).padStart(64, '0');
  const slotExtDead = gdm.hre.ethers.utils.keccak256(
    gdm.hre.ethers.utils.defaultAbiCoder.encode(
      ['uint256', 'bytes32'],
      [id, slotMapRoot]
    )
  );

  const patchGov = {
    [keyGS]: rawGS,
    [slotVoteExt]: '0x' + '00'.repeat(64),
    [slotExtDead]: '0x' + '00'.repeat(64),
  };

  const statePatch = {
    [timelock.address]: { storage: patchTL },
    [governor.address]: { storage: patchGov },
  };

  const whales =
    gdm.network === 'mainnet' ? COMP_WHALES.mainnet : COMP_WHALES.testnet;

  const deployBytecodes = loadCachedBytecodes();
  const chainId1 = gdm.hre.ethers.provider.network.chainId;

  const simsL1 = [
    ...deployBytecodes.map((code) => ({
      network_id: chainId1,
      from: fromAddr,
      to: '',
      block_number: Number(B0),
      block_header: { timestamp: gdm.hre.ethers.utils.hexlify(T0) },
      input: gdm.hre.ethers.utils.hexlify(code),
      state_objects: statePatch,
      save: true,
      gas_price: 0,
      gas_limit: 16_777_215,
    })),
    {
      network_id: chainId1.toString(),
      from: fromAddr,
      to: governor.address,
      block_number: Number(B0),
      block_header: { timestamp: gdm.hre.ethers.utils.hexlify(T0) },
      input: govIF.encodeFunctionData('propose', proposalArgs),
      state_objects: statePatch,
      save: true,
      gas_price: 0,
      gas_limit: 16_777_215,
    },
    ...whales.map((w) => ({
      network_id: chainId1.toString(),
      from: w,
      to: governor.address,
      block_number: Number(blockCast),
      block_header: { timestamp: gdm.hre.ethers.utils.hexlify(timestampCast) },
      input: govIF.encodeFunctionData('castVote', [id, 1]),
      state_objects: statePatch,
      save: true,
      save_if_fails: true,
      gas_price: 0,
      gas_limit: 16_777_215,
    })),
    {
      network_id: chainId1.toString(),
      from: fromAddr,
      to: governor.address,
      block_number: Number(blockQueue),
      block_header: { timestamp: gdm.hre.ethers.utils.hexlify(timestampQueue) },
      input: govIF.encodeFunctionData('queue', [id]),
      state_objects: statePatch,
      save: true,
      save_if_fails: true,
      gas_price: 0,
      gas_limit: 16_777_215,
    },
    {
      network_id: chainId1.toString(),
      from: fromAddr,
      to: governor.address,
      block_number: Number(blockExec),
      block_header: { timestamp: gdm.hre.ethers.utils.hexlify(timestampExec) },
      input: govIF.encodeFunctionData('execute', [id]),
      state_objects: statePatch,
      save: true,
      save_if_fails: true,
      gas_price: 0,
      gas_limit: 16_777_215,
    },
  ];

  console.log(`\n========================== TENDERLY ==========================\n`);

  console.log(`\nExecuting Tenderly simulation for proposal ${id}...`);
  const bundle = await simulateBundle(gdm, simsL1, Number(B0));
  console.log(`Tenderly simulation bundle size: ${bundle.length}`);
  await shareSimulation(gdm, bundle[bundle.length - 1].simulation.id);

  const exec1 = bundle[bundle.length - 1].simulation;

  console.log(` >>> PROPOSAL EXECUTED  ${id}`);
  console.log(`Simulation ${exec1.id} done, status: ${exec1.status}`);
  console.log(`Link: https://www.tdly.co/shared/simulation/${exec1.id} \n`);
  
  const bdms = [bdm];
  for (const dm of gdm.bridgedDeploymentManagers.values()) {
    if (!bdms.includes(dm)) {
      bdms.push(dm);
    }
  }

  // make bdm contain only 1 dm per network
  const uniqueBdms = new Map();
  for (const dm of bdms) {
    const chainId = dm.hre.ethers.provider.network.chainId;
    if (!uniqueBdms.has(chainId)) {
      uniqueBdms.set(chainId, dm);
    }
  }
  bdms.length = 0;
  bdms.push(...uniqueBdms.values());


  for (const currentBdm of bdms) {
    const chainId2 = currentBdm.hre.ethers.provider.network.chainId;
    let proposals;
    if (chainId1 !== chainId2) {
      const relayPath = path.resolve(__dirname, '../../cache/relay.json');
      if (existsSync(relayPath)) unlinkSync(relayPath);

      proposals = await relayMessage(gdm, currentBdm, parseFloat(B0.toString()), bundle[bundle.length - 1].transaction.transaction_info.logs);

      debug(`Proposals relayed to ${currentBdm.network}: ${proposals?.length ?? 0}`);
      
      if (proposals && proposals.length > 0) {
        const timelockL2 = await currentBdm.getContractOrThrow('timelock');
        const delay = await timelockL2.delay();
        const relayMessages = loadCachedRelayMessages();
        const executeProposalSig = utils.id('executeProposal(uint256)').substring(0, 10);

        const latestL2 = await currentBdm.hre.ethers.provider.getBlock('latest');
        const maxEta = Math.max(...proposals.map(p => Number(p.eta || 0))) + delay.toNumber();
        const T0L2 = Math.max(latestL2.timestamp, maxEta + 1);
        const B0L2 = Number(latestL2.number) + 1;

        let previousBlock = latestL2.number;
        let previousTimestamp = T0L2;
        const simsL2 = relayMessages.map((msg) => {
          let block = previousBlock;
          let timestamp = previousTimestamp;

          if (msg.callData.startsWith(executeProposalSig) && !msg.eta) {
            block = block + 1;
            timestamp = timestamp + delay.toNumber() + 1;
          }

          previousBlock = block;
          previousTimestamp = timestamp;

          return {
            network_id: chainId2.toString(),
            from: msg.signer,
            to: msg.messenger,
            block_number: Number(block),
            block_header: {
              timestamp: currentBdm.hre.ethers.utils.hexlify(Number(timestamp))
            },
            input: msg.callData,
            save: true,
            save_if_fails: true,
            gas_price: 0,
          };
        });

        if (simsL2.length > 0) {
          const bundle2 = await simulateBundle(currentBdm, simsL2, Number(B0L2));
          
          // filter from bundle every entry with simulation.input that starts with 0x0d61b519 i.e. executeProposal(uint256)
          const filteredBundle = bundle2.filter(entry => entry.simulation.input.startsWith(executeProposalSig));
          for (const sim of filteredBundle) {
            await shareSimulation(currentBdm, sim.simulation.id);
            console.log(`\nRelayed to ${currentBdm.network}`);
            console.log(`Simulation ${sim.simulation.id} done, status: ${sim.simulation.status}`);
            console.log(`Link: https://www.tdly.co/shared/simulation/${sim.simulation.id} \n`);
          }
        }
      }
    }
  }

  console.log(`\n================================================================\n`);
}

// Multisig governance: TMC Safe schedules and executes operations in Treasury Timelock, the admin of the Timelock
const TMC_SAFE = '0x8BacCcA3e83843555867b3865d7689D099406567';
const TREASURY_TIMELOCK = '0xefeD08b791423C7D7937507Cf840E86a7ddC11c1';
// Safe 1.4.1 MultiSendCallOnly, which the Safe delegatecalls to run a batch of calls as one Safe transaction
const MULTISEND_CALL_ONLY = '0x9641d764fc13c8B624c04430C7356C1C7C8102e2';
const SAFE_ABI = [
  'function getOwners() view returns (address[])',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
];
const MULTISEND_ABI = ['function multiSend(bytes transactions) payable'];
const TREASURY_TIMELOCK_ABI = [
  'function getMinDelay() view returns (uint256)',
  'function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)',
  'function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable',
];
// Without Safe batches every operation is scheduled with this delay, whatever the Treasury Timelock minimum is
const TREASURY_SCHEDULE_DELAY = 24 * 60 * 60;
// Slot of `admin` in the Timelock
const TIMELOCK_ADMIN_SLOT = utils.hexZeroPad('0x0', 32);
// Slot of `threshold` in the Safe
const SAFE_THRESHOLD_SLOT = utils.hexZeroPad('0x4', 32);
// Slack between the steps of the timeline, so a transaction mined a few blocks late still passes the timelock checks
const TIMELINE_SLACK = 60;
// Gas limit of a single transaction on Mainnet (EIP-7825)
const TRANSACTION_GAS_LIMIT = 16_777_215;

interface MultisigTransaction {
  name: string;
  input: string; // calldata of Safe.execTransaction
  timestamp: number;
}

interface MultisigPlan {
  owner: string;
  actions: number;
  scheduleDelay: number;
  timelockDelay: number;
  eta: number;
  etaSource: string;
  transactions: MultisigTransaction[];
}

// A transaction of a Safe batch, as the Safe Transaction Builder takes it
interface SafeBatchTransaction {
  from: string;
  to: string;
  calldata: string;
}

// The Safe batches of the schedule, queue and execute steps, in that order
export type MultisigBatches = SafeBatchTransaction[][];

export function loadMultisigBatches(files: string[]): MultisigBatches {
  if (files.length !== 3) {
    throw new Error(`Expected the Safe batch files of the schedule, queue and execute steps, got ${files.length}`);
  }
  return files.map((file) => JSON.parse(readFileSync(path.resolve(__dirname, '../..', file), 'utf8')));
}

const toIsoDate = (timestamp: number) => new Date(timestamp * 1000).toISOString();

// The eta and the Treasury Timelock delay the Safe batches carry: every Timelock call has the same eta
function readMultisigBatches(batches: MultisigBatches, timelock: Contract) {
  const treasuryTimelock = new Interface(TREASURY_TIMELOCK_ABI);
  const etas = new Set<string>();
  const scheduleDelays = new Set<string>();
  for (const { calldata } of batches.flat()) {
    const call = treasuryTimelock.parseTransaction({ data: calldata });
    if (call.name === 'scheduleBatch') {
      scheduleDelays.add(call.args.delay.toString());
    }
    for (const payload of call.args.payloads) {
      etas.add(timelock.interface.parseTransaction({ data: payload }).args.eta.toString());
    }
  }
  if (etas.size !== 1 || scheduleDelays.size !== 1) {
    throw new Error(`Safe batches must share one eta and one schedule delay, got eta ${[...etas]}, delay ${[...scheduleDelays]}`);
  }
  return { eta: Number([...etas][0]), scheduleDelay: Number([...scheduleDelays][0]) };
}

// Fails unless the Safe batches make exactly the calls of the simulated steps
function checkMultisigBatches(batches: MultisigBatches, steps: { name: string, calls: string[] }[]) {
  for (const [i, { name, calls }] of steps.entries()) {
    const batch = batches[i];
    if (batch.length !== calls.length) {
      throw new Error(`${name} Safe batch has ${batch.length} transactions, the proposal needs ${calls.length}`);
    }
    for (const [j, { from, to, calldata }] of batch.entries()) {
      const matches = from.toLowerCase() === TMC_SAFE.toLowerCase()
        && to.toLowerCase() === TREASURY_TIMELOCK.toLowerCase()
        && calldata.toLowerCase() === calls[j].toLowerCase();
      if (!matches) {
        throw new Error(`${name} Safe batch transaction ${j + 1} does not match the proposal calldata`);
      }
    }
  }
}

/*
Builds the Safe transactions that push the cached proposal the way the multisig batches do: two Treasury Timelock batch
operations calling the Timelock, one with the queueTransaction calls and one with the executeTransaction calls of every
action, with no predecessor and no salt.
  1. schedule: schedules both operations with scheduleBatch
  2. queue: once the schedule delay passes, runs the queueTransaction operation with executeBatch
  3. execute: once the Timelock eta passes, runs the executeTransaction operation with executeBatch
With Safe batches, the eta and the schedule delay come from them and the timeline runs back from the eta: it fails if the
schedule step is already too late for the eta, or if the batches differ from the proposal calldata. Without them, the eta
follows from the start of the run.
Each Safe transaction delegatecalls MultiSendCallOnly and carries a pre-validated signature of the owner sending it,
so it goes through once the Safe threshold is lowered to one. Each one happens soon after the timelocks allow it.
*/
async function buildMultisigPlan(
  provider: any,
  timelock: Contract,
  startTimestamp: number,
  batches?: MultisigBatches
): Promise<MultisigPlan> {
  const [targets, values, calldatas, , signatures] = loadCachedProposal();
  const safe = new Contract(TMC_SAFE, SAFE_ABI, provider);
  const multiSend = new Contract(MULTISEND_CALL_ONLY, MULTISEND_ABI, provider);
  const treasuryTimelock = new Contract(TREASURY_TIMELOCK, TREASURY_TIMELOCK_ABI, provider);
  const timelockDelay = (await timelock.connect(provider).delay()).toNumber();
  const [owner] = await safe.getOwners();

  let scheduleDelay: number, timestampQueue: number, eta: number, timestampExecute: number;
  if (batches) {
    ({ eta, scheduleDelay } = readMultisigBatches(batches, timelock));
    // The Timelock only queues a call whose eta is at least its delay away
    const queueDeadline = eta - timelockDelay;
    timestampQueue = startTimestamp + scheduleDelay + TIMELINE_SLACK;
    if (timestampQueue > queueDeadline) {
      throw new Error(
        `eta ${eta} (${toIsoDate(eta)}) of the Safe batches can no longer be met: the schedule batch had to run by ` +
        `${toIsoDate(queueDeadline - scheduleDelay)} and the queue batch by ${toIsoDate(queueDeadline)}, ` +
        `the schedule batch runs at ${toIsoDate(startTimestamp)}`
      );
    }
    timestampExecute = eta + TIMELINE_SLACK;
  } else {
    scheduleDelay = Math.max(TREASURY_SCHEDULE_DELAY, (await treasuryTimelock.getMinDelay()).toNumber());
    timestampQueue = startTimestamp + scheduleDelay + TIMELINE_SLACK;
    eta = timestampQueue + timelockDelay + TIMELINE_SLACK;
    timestampExecute = eta;
  }

  // The Timelock calls carry the function signature apart from its arguments, as the multisig batches do
  const timelockCall = (method: 'queueTransaction' | 'executeTransaction', i: number) => {
    const data = signatures[i] ? utils.hexDataSlice(calldatas[i], 4) : calldatas[i];
    return timelock.interface.encodeFunctionData(method, [targets[i], values[i], signatures[i], data, eta]);
  };
  const queueCalls = targets.map((_: string, i: number) => timelockCall('queueTransaction', i));
  const executeCalls = targets.map((_: string, i: number) => timelockCall('executeTransaction', i));

  const timelockTargets = targets.map(() => timelock.address);
  const timelockValues = targets.map(() => 0);
  const scheduleBatch = (payloads: string[]) => treasuryTimelock.interface.encodeFunctionData(
    'scheduleBatch', [timelockTargets, timelockValues, payloads, constants.HashZero, constants.HashZero, scheduleDelay]
  );
  const executeBatch = (payloads: string[]) => treasuryTimelock.interface.encodeFunctionData(
    'executeBatch', [timelockTargets, timelockValues, payloads, constants.HashZero, constants.HashZero]
  );

  // A Safe transaction that runs every call against Treasury Timelock through MultiSendCallOnly
  const safeTransaction = (calls: string[]) => {
    const transactions = utils.hexConcat(calls.map((call) => utils.solidityPack(
      ['uint8', 'address', 'uint256', 'uint256', 'bytes'],
      [0, TREASURY_TIMELOCK, 0, utils.hexDataLength(call), call]
    )));
    // Pre-validated signature: the owner sending the transaction approves it
    const signature = utils.hexConcat([utils.hexZeroPad(owner, 32), constants.HashZero, '0x01']);
    return safe.interface.encodeFunctionData('execTransaction', [
      MULTISEND_CALL_ONLY,
      0,
      multiSend.interface.encodeFunctionData('multiSend', [transactions]),
      1, // delegatecall
      0,
      0,
      0,
      constants.AddressZero,
      constants.AddressZero,
      signature,
    ]);
  };

  const steps = [
    { name: 'Schedule', calls: [scheduleBatch(queueCalls), scheduleBatch(executeCalls)], timestamp: startTimestamp },
    { name: 'Queue', calls: [executeBatch(queueCalls)], timestamp: timestampQueue },
    { name: 'Execute', calls: [executeBatch(executeCalls)], timestamp: timestampExecute },
  ];
  if (batches) {
    checkMultisigBatches(batches, steps);
  }

  const transactions: MultisigTransaction[] = steps.map(({ name, calls, timestamp }) => ({
    name,
    input: safeTransaction(calls),
    timestamp,
  }));
  const etaSource = batches ? 'Safe batches' : 'start of the run';

  return { owner, actions: targets.length, scheduleDelay, timelockDelay, eta, etaSource, transactions };
}

function logMultisigPlan(plan: MultisigPlan) {
  console.log(`Proposal actions: ${plan.actions}`);
  console.log(`Schedule delay: ${plan.scheduleDelay}s, Timelock delay: ${plan.timelockDelay}s`);
  console.log(`eta: ${plan.eta} (${toIsoDate(plan.eta)}), from the ${plan.etaSource}`);
  console.log(`Safe transactions sent by owner ${plan.owner}`);
}

/*
Alternative to tenderlyExecute() for a proposal pushed by the multisig instead of voted through the governor.
Simulates the Safe transactions of buildMultisigPlan() as a chain of stateless Tenderly simulations, one shared link each.
Time moves forward through the block header of each simulation, so the real delays of both timelocks apply.
Treasury Timelock is set as the Timelock admin and the Safe threshold is lowered through state overrides.
*/
export async function tenderlyMultisigExecute(
  gdm: DeploymentManager,
  timelock: Contract,
  batches?: MultisigBatches
): Promise<void> {
  const ethers = gdm.hre.ethers;
  const latest = await ethers.provider.getBlock('latest');
  const B0 = BigInt(latest.number);
  const T0 = latest.timestamp;
  const chainId1 = ethers.provider.network.chainId;
  const blockAt = (timestamp: number) => Number(B0) + Math.ceil((timestamp - T0) / 12);

  const plan = await buildMultisigPlan(ethers.provider, timelock, T0 + 12, batches);

  const statePatch = {
    [timelock.address]: { storage: { [TIMELOCK_ADMIN_SLOT]: utils.hexZeroPad(TREASURY_TIMELOCK, 32) } },
    [TMC_SAFE]: { storage: { [SAFE_THRESHOLD_SLOT]: utils.hexZeroPad('0x1', 32) } },
    // Tenderly rejects a sender without funds even at a zero gas price
    [plan.owner]: { balance: utils.parseEther('1').toHexString() },
  };

  // Tenderly only simulates on top of an existing block, so later blocks come from the block header override
  const steps = plan.transactions.map(({ name, input, timestamp }) => ({
    name,
    sim: {
      network_id: chainId1.toString(),
      from: plan.owner,
      to: TMC_SAFE,
      block_number: Number(B0),
      block_header: { number: utils.hexValue(blockAt(timestamp)), timestamp: utils.hexValue(timestamp) },
      input,
      state_objects: statePatch,
      save: true,
      save_if_fails: true,
      gas_price: 0,
      gas_limit: TRANSACTION_GAS_LIMIT,
    },
  }));

  const deployer = await (await gdm.getSigner()).getAddress();
  const deploys = loadCachedBytecodes().map((code) => ({
    network_id: chainId1.toString(),
    from: deployer,
    to: '',
    block_number: Number(B0),
    block_header: { timestamp: utils.hexValue(T0) },
    input: utils.hexlify(code),
    state_objects: statePatch,
    save: true,
    gas_price: 0,
    gas_limit: TRANSACTION_GAS_LIMIT,
  }));

  console.log(`\n=================== TENDERLY MULTISIG ===================\n`);
  logMultisigPlan(plan);

  const bundle = await simulateBundle(gdm, [...deploys, ...steps.map(({ sim }) => sim)], Number(B0));
  const results = bundle.slice(deploys.length);

  const failed: string[] = [];
  for (const [i, { name }] of steps.entries()) {
    const { simulation, transaction, error } = results[i] ?? {};
    const { number, timestamp } = steps[i].sim.block_header;
    console.log(`\n${i + 1}. ${name} at ${new Date(Number(timestamp) * 1000).toISOString()}, block ${Number(number)}`);
    if (!simulation?.id) {
      console.log(`Tenderly returned no simulation: ${JSON.stringify(error ?? results[i] ?? null).slice(0, 500)}`);
      failed.push(name);
      continue;
    }
    await shareSimulation(gdm, simulation.id);
    console.log(`Simulation ${simulation.id} done, status: ${simulation.status}`);
    if (!simulation.status) {
      console.log(`Error: ${transaction?.error_message}`);
      failed.push(name);
    }
    console.log(`Link: https://www.tdly.co/shared/simulation/${simulation.id}`);
  }

  if (failed.length > 0) {
    throw new Error(`Multisig simulation failed at: ${failed.join(', ')}`);
  }

  console.log(`\n================================================================\n`);
}

/*
Alternative to tenderlyVnetExecute() for a proposal pushed by the multisig instead of voted through the governor.
Sends the Safe transactions of buildMultisigPlan() as real transactions on a Tenderly Virtual TestNet, moving its clock
to the time of each one, so the post-proposal state stays queryable afterwards, deployed contracts included.
Treasury Timelock is set as the Timelock admin and the Safe threshold is lowered through storage writes on the testnet.
*/
export async function tenderlyVnetMultisigExecute(
  governanceDm: DeploymentManager,
  timelock: Contract,
  batches?: MultisigBatches
): Promise<void> {
  console.log(`\n=================== TENDERLY VNET MULTISIG ===================\n`);

  const governanceVnet = await getOrCreateVirtualTestnet(governanceDm);
  console.log(`Virtual TestNet ready for ${governanceDm.network}`);
  console.log(`  Public RPC: ${governanceVnet.publicRpcUrl}`);
  if (governanceVnet.dashboardUrl) {
    console.log(`  Dashboard:  ${governanceVnet.dashboardUrl}`);
  }

  const governanceVnetEnv = await vnetHreForBase(governanceDm.network, governanceVnet.adminRpcUrl);
  const governanceVnetDm = new DeploymentManager(governanceDm.network, governanceDm.deployment, governanceVnetEnv, {
    writeCacheToDisk: false,
    verificationStrategy: 'lazy',
  });
  const governanceVnetProvider = governanceVnetDm.hre.ethers.provider;

  await governanceVnetProvider.send('tenderly_setStorageAt', [
    timelock.address, TIMELOCK_ADMIN_SLOT, utils.hexZeroPad(TREASURY_TIMELOCK, 32),
  ]);
  await governanceVnetProvider.send('tenderly_setStorageAt', [TMC_SAFE, SAFE_THRESHOLD_SLOT, utils.hexZeroPad('0x1', 32)]);

  const deployerAddress = await (await governanceDm.getSigner()).getAddress();
  await setEtherBalance(governanceVnetDm, deployerAddress, 10n ** 20n);
  const deployer = await governanceVnetDm.getSigner(deployerAddress);
  for (const code of loadCachedBytecodes()) {
    const tx = await deployer.sendTransaction({ data: utils.hexlify(code) });
    await tx.wait();
  }

  // The timeline starts after the setup transactions, which move the testnet clock
  const latest = await governanceVnetProvider.getBlock('latest');
  const plan = await buildMultisigPlan(governanceVnetProvider, timelock, latest.timestamp + 12, batches);
  logMultisigPlan(plan);

  await setEtherBalance(governanceVnetDm, plan.owner, 10n ** 20n);
  const owner = await governanceVnetDm.getSigner(plan.owner);

  for (const [i, { name, input, timestamp }] of plan.transactions.entries()) {
    const block = await governanceVnetProvider.getBlock('latest');
    if (block.timestamp < timestamp) {
      await governanceVnetProvider.send('evm_setNextBlockTimestamp', [timestamp]);
    }

    const tx = await owner.sendTransaction({ to: TMC_SAFE, data: input, gasLimit: TRANSACTION_GAS_LIMIT });
    const receipt = await tx.wait();
    const mined = await governanceVnetProvider.getBlock(receipt.blockNumber);
    console.log(`\n${i + 1}. ${name} at ${new Date(mined.timestamp * 1000).toISOString()}, block ${receipt.blockNumber}`);
    console.log(`Transaction ${receipt.transactionHash}, gas used ${receipt.gasUsed.toString()}`);
  }

  console.log(`\n >>> MULTISIG PROPOSAL EXECUTED \n`);
  console.log(`Public RPC: ${governanceVnet.publicRpcUrl}`);
  if (governanceVnet.dashboardUrl) {
    console.log(`Dashboard:  ${governanceVnet.dashboardUrl}`);
  }

  console.log(`\n================================================================\n`);
}

// Safe batches run file by file: each batch file is one Safe transaction
interface SafeBatchStep {
  name: string;
  safe: string;
  owner: string;
  calls: number;
  input: string; // calldata of Safe.execTransaction
  timestamp: number;
}

const COMPOUND_TIMELOCK_ABI = [
  'function queueTransaction(address target, uint256 value, string signature, bytes data, uint256 eta) returns (bytes32)',
  'function executeTransaction(address target, uint256 value, string signature, bytes data, uint256 eta) payable returns (bytes)',
];

/*
The time of each Safe batch: the earliest moment after the batch before it that the timelocks allow. A batch of direct
calls runs right after the one before it. A Treasury Timelock executeBatch runs once the delay of its scheduleBatch in
an earlier batch passes, and, when its payloads are Timelock executeTransaction calls, once their eta passes. A stale
eta is not caught here: the Timelock rejects its queueTransaction calls and the simulation fails at that batch.
*/
function safeBatchTimestamps(batches: { to: string, calldata: string }[][], startTimestamp: number): number[] {
  const treasuryTimelock = new Interface(TREASURY_TIMELOCK_ABI);
  const timelock = new Interface(COMPOUND_TIMELOCK_ABI);
  // Treasury Timelock operations as it identifies them, hashOperationBatch: targets, values, payloads, predecessor, salt
  const operationId = (args: utils.Result) => utils.keccak256(
    utils.defaultAbiCoder.encode(['address[]', 'uint256[]', 'bytes[]', 'bytes32', 'bytes32'], args.slice(0, 5))
  );
  const readyAt = new Map<string, number>();
  const timestamps: number[] = [];
  let timestamp = startTimestamp;
  for (const [i, batch] of batches.entries()) {
    const calls = batch
      .filter(({ to }) => utils.getAddress(to) === TREASURY_TIMELOCK)
      .map(({ calldata }) => treasuryTimelock.parseTransaction({ data: calldata }));
    if (i > 0) {
      timestamp += 12;
    }
    for (const { args } of calls.filter(({ name }) => name === 'executeBatch')) {
      const ready = readyAt.get(operationId(args));
      if (ready !== undefined) {
        timestamp = Math.max(timestamp, ready + TIMELINE_SLACK);
      }
      for (const payload of args.payloads) {
        const timelockCall = timelock.parseTransaction({ data: payload });
        if (timelockCall.name === 'executeTransaction') {
          timestamp = Math.max(timestamp, timelockCall.args.eta.toNumber() + TIMELINE_SLACK);
        }
      }
    }
    for (const { args } of calls.filter(({ name }) => name === 'scheduleBatch')) {
      readyAt.set(operationId(args), timestamp + args.delay.toNumber());
    }
    timestamps.push(timestamp);
  }
  return timestamps;
}

/*
Builds one Safe transaction per batch file, in order, the way the Safe Transaction Builder sends a batch: the Safe of the
batch delegatecalls MultiSendCallOnly with every call of the file, and carries a pre-validated signature of its first
owner, so it goes through once the Safe threshold is lowered to one. The first batch runs at startTimestamp.
*/
async function buildSafeBatchSteps(provider: any, files: string[], startTimestamp: number): Promise<SafeBatchStep[]> {
  const batches = files.map((file) => JSON.parse(readFileSync(path.resolve(file), 'utf8')));
  const timestamps = safeBatchTimestamps(batches, startTimestamp);
  const steps: SafeBatchStep[] = [];
  for (const [i, file] of files.entries()) {
    const batch = batches[i];
    const safes = new Set<string>(batch.map(({ from }) => utils.getAddress(from)));
    if (safes.size !== 1) {
      throw new Error(`${file}: every transaction of a Safe batch must come from one Safe, got ${[...safes]}`);
    }
    const [safeAddress] = [...safes];
    const safe = new Contract(safeAddress, SAFE_ABI, provider);
    const multiSend = new Contract(MULTISEND_CALL_ONLY, MULTISEND_ABI, provider);
    const [owner] = await safe.getOwners();

    const transactions = utils.hexConcat(batch.map(({ to, value, calldata }) => utils.solidityPack(
      ['uint8', 'address', 'uint256', 'uint256', 'bytes'],
      [0, to, value ?? 0, utils.hexDataLength(calldata), calldata]
    )));
    // Pre-validated signature: the owner sending the transaction approves it
    const signature = utils.hexConcat([utils.hexZeroPad(owner, 32), constants.HashZero, '0x01']);
    const input = safe.interface.encodeFunctionData('execTransaction', [
      MULTISEND_CALL_ONLY,
      0,
      multiSend.interface.encodeFunctionData('multiSend', [transactions]),
      1, // delegatecall
      0,
      0,
      0,
      constants.AddressZero,
      constants.AddressZero,
      signature,
    ]);
    steps.push({
      name: path.basename(file, '.json'), safe: safeAddress, owner, calls: batch.length, input, timestamp: timestamps[i],
    });
  }
  return steps;
}

function logSafeBatchStep(i: number, { name, safe, owner, calls, timestamp }: SafeBatchStep) {
  console.log(`\n${i + 1}. ${name} at ${toIsoDate(timestamp)}: ${calls} calls from Safe ${safe}, sent by owner ${owner}`);
}

/*
Simulates the Safe batch files, in order, as a chain of stateless Tenderly simulations, one shared link each.
The threshold of every Safe involved is lowered to one through state overrides.
*/
export async function tenderlySafeBatchesExecute(
  dm: DeploymentManager,
  files: string[]
): Promise<void> {
  const ethers = dm.hre.ethers;
  const latest = await ethers.provider.getBlock('latest');
  const B0 = latest.number;
  const T0 = latest.timestamp;
  const chainId = ethers.provider.network.chainId;

  const blockAt = (timestamp: number) => B0 + Math.ceil((timestamp - T0) / 12);

  const steps = await buildSafeBatchSteps(ethers.provider, files, T0 + 12);
  const statePatch = {};
  for (const { safe, owner } of steps) {
    statePatch[safe] = { storage: { [SAFE_THRESHOLD_SLOT]: utils.hexZeroPad('0x1', 32) } };
    // Tenderly rejects a sender without funds even at a zero gas price
    statePatch[owner] = { balance: utils.parseEther('1').toHexString() };
  }

  // Tenderly only simulates on top of an existing block, so later blocks come from the block header override
  const sims = steps.map(({ owner, safe, input, timestamp }) => ({
    network_id: chainId.toString(),
    from: owner,
    to: safe,
    block_number: B0,
    block_header: { number: utils.hexValue(blockAt(timestamp)), timestamp: utils.hexValue(timestamp) },
    input,
    state_objects: statePatch,
    save: true,
    save_if_fails: true,
    gas_price: 0,
    gas_limit: TRANSACTION_GAS_LIMIT,
  }));

  console.log(`\n=================== TENDERLY SAFE BATCHES ===================\n`);

  const results = await simulateBundle(dm, sims, B0);

  const failed: string[] = [];
  for (const [i, step] of steps.entries()) {
    logSafeBatchStep(i, step);
    const { simulation, transaction, error } = results[i] ?? {};
    if (!simulation?.id) {
      console.log(`Tenderly returned no simulation: ${JSON.stringify(error ?? results[i] ?? null).slice(0, 500)}`);
      failed.push(step.name);
      continue;
    }
    await shareSimulation(dm, simulation.id);
    console.log(`Simulation ${simulation.id} done, status: ${simulation.status}`);
    if (!simulation.status) {
      console.log(`Error: ${transaction?.error_message}`);
      failed.push(step.name);
    }
    console.log(`Link: https://www.tdly.co/shared/simulation/${simulation.id}`);
  }

  if (failed.length > 0) {
    throw new Error(`Safe batches simulation failed at: ${failed.join(', ')}`);
  }

  console.log(`\n================================================================\n`);
}

/*
Sends the Safe batch files, in order, as real transactions on a Tenderly Virtual TestNet, so the resulting state stays
queryable afterwards. The threshold of every Safe involved is lowered to one through storage writes on the testnet.
*/
export async function tenderlyVnetSafeBatchesExecute(
  dm: DeploymentManager,
  files: string[]
): Promise<void> {
  console.log(`\n=================== TENDERLY VNET SAFE BATCHES ===================\n`);

  const vnet = await getOrCreateVirtualTestnet(dm);
  console.log(`Virtual TestNet ready for ${dm.network}`);
  console.log(`  Public RPC: ${vnet.publicRpcUrl}`);
  if (vnet.dashboardUrl) {
    console.log(`  Dashboard:  ${vnet.dashboardUrl}`);
  }

  const vnetEnv = await vnetHreForBase(dm.network, vnet.adminRpcUrl);
  const vnetDm = new DeploymentManager(dm.network, dm.deployment, vnetEnv, {
    writeCacheToDisk: false,
    verificationStrategy: 'lazy',
  });
  const vnetProvider = vnetDm.hre.ethers.provider;

  const latest = await vnetProvider.getBlock('latest');
  const steps = await buildSafeBatchSteps(vnetProvider, files, latest.timestamp + 12);
  // Each write on the testnet takes one of its limited blocks, so every Safe and owner is set up once
  for (const safe of new Set(steps.map(({ safe }) => safe))) {
    await vnetProvider.send('tenderly_setStorageAt', [safe, SAFE_THRESHOLD_SLOT, utils.hexZeroPad('0x1', 32)]);
  }
  for (const owner of new Set(steps.map(({ owner }) => owner))) {
    await setEtherBalance(vnetDm, owner, 10n ** 20n);
  }

  for (const [i, step] of steps.entries()) {
    // The clock moves only for a batch the timelocks hold back, the slack covers the rest
    const block = await vnetProvider.getBlock('latest');
    if (block.timestamp < step.timestamp - TIMELINE_SLACK) {
      await vnetProvider.send('evm_setNextBlockTimestamp', [step.timestamp]);
    }
    const owner = await vnetDm.getSigner(step.owner);
    const tx = await owner.sendTransaction({ to: step.safe, data: step.input, gasLimit: TRANSACTION_GAS_LIMIT });
    const receipt = await tx.wait();
    logSafeBatchStep(i, step);
    console.log(`Transaction ${receipt.transactionHash}, block ${receipt.blockNumber}, gas used ${receipt.gasUsed.toString()}`);
  }

  console.log(`\n >>> SAFE BATCHES EXECUTED \n`);
  console.log(`Public RPC: ${vnet.publicRpcUrl}`);
  if (vnet.dashboardUrl) {
    console.log(`Dashboard:  ${vnet.dashboardUrl}`);
  }

  console.log(`\n================================================================\n`);
}

async function simulateBundle(
  dm: DeploymentManager,
  simulations: any[],
  blockNumber: number = 0
): Promise<any> {
  const rollingStateChanges = {};
  const results = [];

  for (const sim of simulations) {
    const project = 'comet';
    const username = process.env.TENDERLY_USERNAME || '';
    const accessKey = process.env.TENDERLY_ACCESS_KEY || '';

    // Merge rolling state changes with simulation's own state_objects
    const stateObjects = sim.state_objects
      ? { ...rollingStateChanges, ...sim.state_objects }
      : rollingStateChanges;

    const body = {
      simulations: [{
        ...sim,
        state_objects: stateObjects,
        block_number: sim.block_number || blockNumber,
        simulation_type: 'full',
        save: true,
        save_if_fails: true,
      }]
    };

    const result = await axios.post(
      `https://api.tenderly.co/api/v1/account/${username}/project/${project}/simulate-bundle`,
      body,
      {
        headers: {
          'X-Access-Key': accessKey,
          'Content-Type': 'application/json',
        },
      }
    );

    // Extract and accumulate state changes from state_diff
    const simResult = result.data.simulation_results[0];
    if (simResult?.transaction?.transaction_info?.call_trace?.state_diff) {
      const stateDiff = simResult.transaction.transaction_info.call_trace.state_diff;

      // state_diff is an array of objects with { address, raw: [...] }
      for (const stateDiffEntry of stateDiff) {
        const address = stateDiffEntry.address;

        if (!rollingStateChanges[address]) {
          rollingStateChanges[address] = { storage: {} };
        }

        if (stateDiffEntry.raw && Array.isArray(stateDiffEntry.raw)) {
          for (const change of stateDiffEntry.raw) {
            // Each change has: { address, key, original, dirty }
            rollingStateChanges[address].storage[change.key] = change.dirty;
          }
        }
      }
    }

    results.push(simResult);
  }
  return results;
}

async function shareSimulation(dm: DeploymentManager, simulationId: string) {
  const project = 'comet';
  const username = process.env.TENDERLY_USERNAME || '';
  const accessKey = process.env.TENDERLY_ACCESS_KEY || '';

  return axios.post(
    `https://api.tenderly.co/api/v1/account/${username}/project/${project}/simulations/${simulationId}/share`,
    {},
    {
      headers: {
        'X-Access-Key': accessKey,
        'Content-Type': 'application/json',
      },
    }
  );
}

// storage slot:
//   keccak256(abi.encode(uint256(keccak256("openzeppelin.storage.GovernorCountingFractional")) - 1))
//   & ~bytes32(uint256(0xff))
const GOV_COUNTING_FRACTIONAL_STORAGE_LOCATION =
  '0xd073797d8f9d07d835a3fc13195afeafd2f137da609f97a44f7a3aa434170800';

/*
Directly sets a proposal's forVotes tally high enough to satisfy both _quorumReached() and _voteSucceeded(),
without casting any real votes.
*/
async function forceProposalVotesSucceeded(
  vnetProvider: any,
  governorAddress: string,
  proposalId: BigNumber
): Promise<void> {
  const entrySlot = BigNumber.from(
    utils.keccak256(
      utils.defaultAbiCoder.encode(
        ['uint256', 'uint256'],
        [proposalId, GOV_COUNTING_FRACTIONAL_STORAGE_LOCATION]
      )
    )
  );
  const forVotesSlot = utils.hexZeroPad(entrySlot.add(1).toHexString(), 32);
  const forVotesValue = utils.hexZeroPad(BigNumber.from(10_000_000).mul(BigNumber.from(10).pow(18)).toHexString(), 32);
  await vnetProvider.send('tenderly_setStorageAt', [governorAddress, forVotesSlot, forVotesValue]);
}

/*
Alternative to tenderlyExecute() that runs the migration's cached proposal through the real
governor on a Tenderly Virtual TestNet (a persistent, sharable fork), instead of chaining together
stateless Tenderly simulate-bundle calls. propose(), queue() and execute() are all real
transactions, exactly as governance requires; only the vote itself is skipped.

governanceDm is the deployment manager for the network that hosts the governor (e.g. mainnet).
marketDm is the deployment manager for the market actually being migrated - for a non-bridged
market (e.g. mainnet USDC) this is the exact same deployment manager as governanceDm; for a
bridged market (e.g. Base WETH) it's the L2 side, and its own Virtual TestNet is only created if
the proposal needs relaying there.
*/
export async function tenderlyVnetExecute(
  governanceDm: DeploymentManager,
  marketDm: DeploymentManager,
  governor: Contract,
  _timelock: Contract
): Promise<void> {
  console.log(`\n========================== TENDERLY VNET ==========================\n`);

  const governanceVnet = await getOrCreateVirtualTestnet(governanceDm);
  console.log(`Virtual TestNet ready for ${governanceDm.network}`);
  console.log(`  Public RPC: ${governanceVnet.publicRpcUrl}`);
  if (governanceVnet.dashboardUrl) {
    console.log(`  Dashboard:  ${governanceVnet.dashboardUrl}`);
  }

  const governanceVnetEnv = await vnetHreForBase(governanceDm.network, governanceVnet.adminRpcUrl);
  const governanceVnetDm = new DeploymentManager(governanceDm.network, governanceDm.deployment, governanceVnetEnv, {
    writeCacheToDisk: false,
    verificationStrategy: 'lazy',
  });

  const governanceVnetProvider = governanceVnetDm.hre.ethers.provider;
  const vnetGovernor = governor.connect(governanceVnetProvider);

  const proposalArgs = loadCachedProposal();
  proposalArgs.pop(); // drop signatures; governor.propose(targets, values, calldatas, description)

  const deployBytecodes = loadCachedBytecodes();
  const proposerAddress = await (await governanceDm.getSigner()).getAddress();

  await setEtherBalance(governanceVnetDm, proposerAddress, 10n ** 20n);
  const proposerSigner = await governanceVnetDm.getSigner(proposerAddress);

  for (const code of deployBytecodes) {
    const tx = await proposerSigner.sendTransaction({ data: utils.hexlify(code) });
    await tx.wait();
  }

  console.log('Submitting proposal to Virtual TestNet governor...');

  const proposeTx = await vnetGovernor.connect(proposerSigner).propose(...proposalArgs);
  const proposeReceipt: ContractReceipt = await proposeTx.wait();
  const proposeEvent = proposeReceipt.events.find((event: Event) => event.event === 'ProposalCreated');
  const [proposalId] = proposeEvent.args;
  console.log(`Proposal ${proposalId.toString()} submitted on Virtual TestNet`);

  await forceProposalVotesSucceeded(governanceVnetProvider, vnetGovernor.address, proposalId);

  const deadline = (await vnetGovernor.proposalDeadline(proposalId)).toNumber();
  const currentBlock = await governanceVnetProvider.getBlockNumber();
  if (currentBlock <= deadline) {
    await governanceVnetProvider.send('evm_increaseBlocks', [utils.hexlify(deadline - currentBlock + 1)]);
  }

  const startingBlockNumber = await governanceVnetProvider.getBlockNumber();

  console.log(`Queueing proposal ${proposalId.toString()} (vote skipped via state override)...`);
  const queueTx = await vnetGovernor.connect(proposerSigner)['queue(uint256)'](proposalId);
  await queueTx.wait();

  const eta = (await vnetGovernor.proposalEta(proposalId)).toNumber();
  const latestBlock = await governanceVnetProvider.getBlock('latest');
  if (latestBlock.timestamp <= eta) {
    await governanceVnetProvider.send('evm_setNextBlockTimestamp', [eta + 1]);
    await governanceVnetProvider.send('evm_mine', []);
  }

  console.log('Updating CCIP prices...');
  await updateCCIPStats(governanceVnetDm);

  console.log(`Executing proposal ${proposalId.toString()}...`);
  const executeTx = await vnetGovernor.connect(proposerSigner)['execute(uint256)'](proposalId, { gasLimit: 30_000_000 });
  await executeTx.wait();

  console.log(`\n >>> PROPOSAL EXECUTED ${proposalId.toString()} \n`);
  console.log(`Public RPC: ${governanceVnet.publicRpcUrl}`);
  if (governanceVnet.dashboardUrl) {
    console.log(`Dashboard:  ${governanceVnet.dashboardUrl}`);
  }

  // Collect every L2 this proposal touches: marketDm plus whatever the migration registered via
  // addBridgedDeploymentManager() (multichain proposals)
  const governanceChainId = governanceDm.hre.ethers.provider.network.chainId;
  const candidateL2Dms = [marketDm, ...governanceDm.bridgedDeploymentManagers.values()];
  const uniqueL2DmsByChainId = new Map<number, DeploymentManager>();
  for (const dm of candidateL2Dms) {
    const chainId = dm.hre.ethers.provider.network.chainId;
    if (chainId !== governanceChainId && !uniqueL2DmsByChainId.has(chainId)) {
      uniqueL2DmsByChainId.set(chainId, dm);
    }
  }
  const l2Dms = [...uniqueL2DmsByChainId.values()];

  if (l2Dms.length > 0) {
    await governanceVnetDm.spider();
  }

  for (const l2Dm of l2Dms) {
    try {
      const l2Vnet = await getOrCreateVirtualTestnet(l2Dm);
      console.log(`\nVirtual TestNet ready for ${l2Dm.network}`);
      console.log(`  Public RPC: ${l2Vnet.publicRpcUrl}`);
      if (l2Vnet.dashboardUrl) {
        console.log(`  Dashboard:  ${l2Vnet.dashboardUrl}`);
      }

      const l2VnetEnv = await vnetHreForBase(l2Dm.network, l2Vnet.adminRpcUrl);
      const l2VnetDm = new DeploymentManager(l2Dm.network, l2Dm.deployment, l2VnetEnv, {
        writeCacheToDisk: false,
        verificationStrategy: 'lazy',
      });
      await l2VnetDm.spider();
      await l2VnetDm.getSigner(proposerAddress);

      await relayMessage(governanceVnetDm, l2VnetDm, startingBlockNumber);

      console.log(`\n >>> PROPOSAL RELAYED to ${l2Dm.network} \n`);
      console.log(`Public RPC: ${l2Vnet.publicRpcUrl}`);
      if (l2Vnet.dashboardUrl) {
        console.log(`Dashboard:  ${l2Vnet.dashboardUrl}`);
      }
    } catch (e) {
      console.log(`\n >>> FAILED to relay to ${l2Dm.network}: ${e.message} \n`);
    }
  }

  console.log(`\n================================================================\n`);
}

export async function voteForOpenProposal(
  dm: DeploymentManager,
  { id, startBlock, endBlock }: OpenProposal
) {
  const governor = await dm.getContractOrThrow('governor');
  const blockNow = await dm.hre.ethers.provider.getBlockNumber();
  const blocksUntilStart = startBlock.toNumber() - blockNow;
  const blocksUntilEnd =
    endBlock.toNumber() - Math.max(startBlock.toNumber(), blockNow);

  if (blocksUntilStart > 0) {
    await mineBlocks(dm, blocksUntilStart + 1);
  }

  const compWhales =
    dm.network === 'mainnet' ? COMP_WHALES.mainnet : COMP_WHALES.testnet;

  if (blocksUntilEnd > 0) {
    for (const whale of compWhales) {
      try {
        const voter = await impersonateAddress(dm, whale);
        await setNextBaseFeeToZero(dm);
        await governor.connect(voter).castVote(id, 1, { gasPrice: 0 });
      } catch (err) {
        debug(`Error while voting for ${whale}`, err.message);
      }
    }
  }
}

function loadCachedProposal() {
  const file = path.resolve(
    __dirname,
    '../..',
    'cache',
    'currentProposal.json'
  );
  const json = JSON.parse(readFileSync(file, 'utf8'));

  return json;
}

function loadCachedRelayMessages() {
  const file = path.resolve(__dirname, '../../cache/relay.json');
  if (!existsSync(file)) {
    return [];
  }

  const raw = readFileSync(file, 'utf8').trim();
  if (!raw) {
    return [];
  }
  return JSON.parse(raw);
}

function loadCachedBytecodes() {
  const file = path.resolve(__dirname, '../../cache/bytecodes.json');
  if (!existsSync(file)) {
    return [];
  }
  const raw = readFileSync(file, 'utf8').trim();
  if (!raw) {
    return [];
  }
  return JSON.parse(raw);
}

export async function executeOpenProposal(
  dm: DeploymentManager,
  { id, startBlock, endBlock }: OpenProposal
) {
  const governor = await dm.getContractOrThrow('governor');
  const blockNow = await dm.hre.ethers.provider.getBlockNumber();
  const blocksUntilEnd =
    endBlock.toNumber() - Math.max(startBlock.toNumber(), blockNow) + 1;

  if (blocksUntilEnd > 0) {
    await mineBlocks(dm, blocksUntilEnd);
  }

  if ((await governor.state(id)) == ProposalState.Succeeded) {
    await setNextBaseFeeToZero(dm);
    await governor.queue(id, { gasPrice: 0 });
  }

  // Execute proposal (maybe, w/ gas limit so we see if exec reverts, not a gas estimation error)
  if ((await governor.state(id)) == ProposalState.Queued) {
    const block = await dm.hre.ethers.provider.getBlock('latest');
    const eta = await (async () => {
      try {
        return await governor.proposalEta(id);
      }
      catch (err) {
        const proposal = await governor.proposals(id);
        return proposal.eta;
      }
    })();
    await setNextBlockTimestamp(
      dm,
      Math.max(block.timestamp, eta.toNumber()) + 1
    );

    await setNextBaseFeeToZero(dm);
    console.log(`Updating CCIP prices...`);
    await updateCCIPStats(dm);

    const tx = await governor.execute(id, { gasPrice: 0, gasLimit: 120000000 });
    const receipt = await tx.wait();

    if (receipt.gasUsed.toNumber() >= 16_777_215) {
      throw new Error('Execution may have failed due to hitting gas limit');
    }
  }

  await redeployRenzoOracle(dm);

  // mine a block
  await dm.hre.ethers.provider.send('evm_mine', []);
}

async function testnetPropose(
  dm: DeploymentManager,
  proposer: SignerWithAddress,
  targets: string[],
  values: BigNumberish[],
  signatures: string[],
  calldatas: string[],
  description: string,
  gasPrice: BigNumberish
) {
  const governor = await dm.getContractOrThrow('governor');
  const testnetGovernor = new Contract(
    governor.address,
    [
      'function propose(address[] memory targets, uint256[] memory values, string[] memory signatures, bytes[] memory calldatas, string memory description) external returns (uint256 proposalId)',
      'event ProposalCreated(uint256 proposalId, address proposer, address[] targets, uint256[] values, string[] signatures, bytes[] calldatas, uint256 startBlock, uint256 endBlock, string description)',
    ],
    governor.signer
  );

  return testnetGovernor
    .connect(proposer)
    .propose(targets, values, signatures, calldatas, description, { gasPrice });
}

// Instantly executes some actions through the governance proposal process
export async function fastGovernanceExecute(
  dm: DeploymentManager,
  proposer: SignerWithAddress,
  targets: string[],
  values: BigNumberish[],
  signatures: string[],
  calldatas: string[]
) {
  const governor = await dm.getContractOrThrow('governor');

  await setNextBaseFeeToZero(dm);

  const proposeTxn =
    dm.network === 'mainnet'
      ? await (
        await governor.connect(proposer).propose(
          targets,
          values,
          calldatas.map((calldata, i) => {
            return utils.id(signatures[i]).slice(0, 10) + calldata.slice(2);
          }),
          'FastExecuteProposal',
          { gasPrice: 0 }
        )
      ).wait()
      : await (
        await testnetPropose(
          dm,
          proposer,
          targets,
          values,
          signatures,
          calldatas,
          'FastExecuteProposal',
          0
        )
      ).wait();
  const proposeEvent = proposeTxn.events.find(
    (event) => event.event === 'ProposalCreated'
  );
  const [id, , , , , , startBlock, endBlock] = proposeEvent.args;

  await voteForOpenProposal(dm, {
    id,
    proposer: proposer.address,
    targets,
    values,
    signatures,
    calldatas,
    startBlock,
    endBlock,
  });
  await executeOpenProposal(dm, {
    id,
    proposer: proposer.address,
    targets,
    values,
    signatures,
    calldatas,
    startBlock,
    endBlock,
  });
}

export async function fastL2GovernanceExecute(
  governanceDeploymentManager: DeploymentManager,
  bridgeDeploymentManager: DeploymentManager,
  proposer: SignerWithAddress,
  targets: string[],
  values: BigNumberish[],
  signatures: string[],
  calldatas: string[]
) {
  const startingBlockNumber =
    await governanceDeploymentManager.hre.ethers.provider.getBlockNumber();
  await fastGovernanceExecute(
    governanceDeploymentManager,
    proposer,
    targets,
    values,
    signatures,
    calldatas
  );

  await relayMessage(
    governanceDeploymentManager,
    bridgeDeploymentManager,
    startingBlockNumber
  );
}

export async function createCrossChainProposal(
  context: CometContext,
  l2ProposalData: string,
  bridgeReceiver: BaseBridgeReceiver
) {
  const govDeploymentManager = context.world.auxiliaryDeploymentManager!;
  const bridgeDeploymentManager = context.world.deploymentManager!;
  const proposer = await context.getProposer();
  const bridgeNetwork = bridgeDeploymentManager.network;
  const targets: string[] = [];
  const values: BigNumberish[] = [];
  const signatures: string[] = [];
  const calldata: string[] = [];

  // Create the chain-specific wrapper around the L2 proposal data
  switch (bridgeNetwork) {
    case 'arbitrum': {
      const inbox = await govDeploymentManager.getContractOrThrow(
        'arbitrumInbox'
      );
      const refundAddress = constants.AddressZero;
      const createRetryableTicketCalldata = utils.defaultAbiCoder.encode(
        [
          'address',
          'uint256',
          'uint256',
          'address',
          'address',
          'uint256',
          'uint256',
          'bytes',
        ],
        [
          bridgeReceiver.address, // address to,
          0, // uint256 l2CallValue,
          0, // uint256 maxSubmissionCost,
          refundAddress, // address excessFeeRefundAddress,
          refundAddress, // address callValueRefundAddress,
          0, // uint256 gasLimit,
          0, // uint256 maxFeePerGas,
          l2ProposalData, // bytes calldata data
        ]
      );
      targets.push(inbox.address);
      values.push(0);
      signatures.push(
        'createRetryableTicket(address,uint256,uint256,address,address,uint256,uint256,bytes)'
      );
      calldata.push(createRetryableTicketCalldata);
      break;
    }
    case 'base': {
      const sendMessageCalldata = utils.defaultAbiCoder.encode(
        ['address', 'bytes', 'uint32'],
        [bridgeReceiver.address, l2ProposalData, 1_000_000] // XXX find a reliable way to estimate the gasLimit
      );
      const baseL1CrossDomainMessenger =
        await govDeploymentManager.getContractOrThrow(
          'baseL1CrossDomainMessenger'
        );

      targets.push(baseL1CrossDomainMessenger.address);
      values.push(0);
      signatures.push('sendMessage(address,bytes,uint32)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'polygon': {
      const sendMessageToChildCalldata = utils.defaultAbiCoder.encode(
        ['address', 'bytes'],
        [bridgeReceiver.address, l2ProposalData]
      );
      const fxRoot = await govDeploymentManager.getContractOrThrow('fxRoot');

      targets.push(fxRoot.address);
      values.push(0);
      signatures.push('sendMessageToChild(address,bytes)');
      calldata.push(sendMessageToChildCalldata);
      break;
    }
    case 'linea': {
      const sendMessageCalldata = utils.defaultAbiCoder.encode(
        ['address', 'uint256', 'bytes'],
        [bridgeReceiver.address, 0, l2ProposalData]
      );
      const lineaMessageService = await govDeploymentManager.getContractOrThrow(
        'lineaMessageService'
      );
      targets.push(lineaMessageService.address);
      values.push(0);
      signatures.push('sendMessage(address,uint256,bytes)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'optimism': {
      const sendMessageCalldata = utils.defaultAbiCoder.encode(
        ['address', 'bytes', 'uint32'],
        [bridgeReceiver.address, l2ProposalData, 2_500_000]
      );
      const opL1CrossDomainMessenger =
        await govDeploymentManager.getContractOrThrow(
          'opL1CrossDomainMessenger'
        );

      targets.push(opL1CrossDomainMessenger.address);
      values.push(0);
      signatures.push('sendMessage(address,bytes,uint32)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'mantle': {
      const sendMessageCalldata = utils.defaultAbiCoder.encode(
        ['address', 'bytes', 'uint256'],
        [bridgeReceiver.address, l2ProposalData, 2_500_000]
      );
      const mantleL1CrossDomainMessenger =
        await govDeploymentManager.getContractOrThrow(
          'mantleL1CrossDomainMessenger'
        );
      targets.push(mantleL1CrossDomainMessenger.address);
      values.push(0);
      signatures.push('sendMessage(address,bytes,uint32)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'unichain': {
      const sendMessageCalldata = utils.defaultAbiCoder.encode(
        ['address', 'bytes', 'uint256'],
        [bridgeReceiver.address, l2ProposalData, 2_500_000]
      );
      const unichainL1CrossDomainMessenger =
        await govDeploymentManager.getContractOrThrow(
          'unichainL1CrossDomainMessenger'
        );
      targets.push(unichainL1CrossDomainMessenger.address);
      values.push(0);
      signatures.push('sendMessage(address,bytes,uint32)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'scroll': {
      const sendMessageCalldata = utils.defaultAbiCoder.encode(
        ['address', 'uint256', 'bytes', 'uint256'],
        [bridgeReceiver.address, 0, l2ProposalData, 1_000_000] // XXX find a reliable way to estimate the gasLimit
      );
      const scrollMessenger = await govDeploymentManager.getContractOrThrow(
        'scrollMessenger'
      );
      targets.push(scrollMessenger.address);
      values.push(exp(1, 18)); // XXX fees are paid via msg.value
      signatures.push('sendMessage(address,uint256,bytes,uint256)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'ronin': {
      const l1CCIPRouter = await govDeploymentManager.getContractOrThrow(
        'l1CCIPRouter'
      );

      targets.push(l1CCIPRouter.address);
      values.push(utils.parseEther('0.5'));

      const destinationChainSelector = '6916147374840168594';

      const args = [
        destinationChainSelector,
        [
          utils.defaultAbiCoder.encode(['address'], [bridgeReceiver.address]),
          l2ProposalData,
          [],
          constants.AddressZero,
          '0x',
        ],
      ];

      const data = utils.defaultAbiCoder.encode(
        ['uint64', '(bytes,bytes,(address,uint256)[],address,bytes)'],
        args
      );

      signatures.push(
        'ccipSend(uint64,(bytes,bytes,(address,uint256)[],address,bytes))'
      );
      calldata.push(data);
      break;
    }
    default:
      throw new Error(
        `No cross-chain proposal constructor implementation for ${govDeploymentManager.network} -> ${bridgeNetwork}`
      );
  }

  await fastL2GovernanceExecute(
    govDeploymentManager,
    bridgeDeploymentManager,
    proposer,
    targets,
    values,
    signatures,
    calldata
  );
}

// Runs the actions as one governance proposal: the governor executes it on mainnet, and on an L2 it is relayed to the
// bridge receiver, whose timelock governs the market there
export async function executeProposal(
  context: CometContext,
  bridgeReceiver: BaseBridgeReceiver,
  targets: string[],
  signatures: string[],
  calldatas: string[]
) {
  const values = targets.map(() => 0);
  if (isBridgedDeployment(context)) {
    const l2ProposalData = utils.defaultAbiCoder.encode(
      ['address[]', 'uint256[]', 'string[]', 'bytes[]'],
      [targets, values, signatures, calldatas]
    );
    await createCrossChainProposal(context, l2ProposalData, bridgeReceiver);
  } else {
    await context.fastGovernanceExecute(targets, values, signatures, calldatas);
  }
}

export async function executeOpenProposalAndRelay(
  governanceDeploymentManager: DeploymentManager,
  bridgeDeploymentManager: DeploymentManager,
  openProposal: OpenProposal
) {
  const startingBlockNumber =
    await governanceDeploymentManager.hre.ethers.provider.getBlockNumber();
  await executeOpenProposal(governanceDeploymentManager, openProposal);

  console.log(`Executed proposal ${openProposal.id} on ${governanceDeploymentManager.network}, checking if relay to ${bridgeDeploymentManager.network} is needed...`);

  const bridgeManagers = await isBridgeProposal(
    governanceDeploymentManager,
    bridgeDeploymentManager,
    openProposal
  );

  for (const bridgeManager of bridgeManagers) {
    await mockAllRedstoneOracles(bridgeManager);
    console.log(`All Redstone oracles on ${bridgeManager.network} are mocked`);
    await relayMessage(
      governanceDeploymentManager,
      bridgeManager,
      startingBlockNumber
    );
  }
}

async function getLiquidationMargin({
  comet,
  actor,
  baseLiquidity,
  factorScale,
}): Promise<bigint> {
  const numAssets = await comet.numAssets();
  let liquidity = baseLiquidity;
  for (let i = 0; i < numAssets; i++) {
    const { asset, priceFeed, scale, liquidateCollateralFactor } =
      await comet.getAssetInfo(i);
    const collatBalance = (
      await comet.collateralBalanceOf(actor.address, asset)
    ).toBigInt();
    const collatPrice = (await comet.getPrice(priceFeed)).toBigInt();
    const collatValue = (collatBalance * collatPrice) / scale.toBigInt();
    liquidity +=
      (collatValue * liquidateCollateralFactor.toBigInt()) / factorScale;
  }

  return liquidity;
}

/*
invariant:
((borrowRate / factorScale) * timeElapsed) * (baseBalanceOf * price / baseScale) = -liquidationMargin

isolating for timeElapsed:
timeElapsed = -liquidationMargin / (baseBalanceOf * price / baseScale) / (borrowRate / factorScale);
*/
export async function timeUntilUnderwater({
  comet,
  actor,
  fudgeFactor = 0n,
}: {
  comet: CometInterface;
  actor: CometActor;
  fudgeFactor?: bigint;
}): Promise<number> {
  const baseBalance = await actor.getCometBaseBalance();
  const baseScale = (await comet.baseScale()).toBigInt();
  const basePrice = (
    await comet.getPrice(await comet.baseTokenPriceFeed())
  ).toBigInt();
  const baseLiquidity = (baseBalance * basePrice) / baseScale;
  const utilization = await comet.getUtilization();
  const borrowRate = (await comet.getBorrowRate(utilization)).toBigInt();
  const factorScale = (await comet.factorScale()).toBigInt();
  const liquidationMargin = await getLiquidationMargin({
    comet,
    actor,
    baseLiquidity,
    factorScale,
  });

  if (liquidationMargin < 0) {
    return 0; // already underwater
  }

  // XXX throw error if baseBalanceOf is positive and liquidationMargin is positive
  return Number(
    (-liquidationMargin * factorScale) / baseLiquidity / borrowRate +
    fudgeFactor
  );
}

export function applyL1ToL2Alias(address: string) {
  const offset = BigInt('0x1111000000000000000000000000000000001111');
  return `0x${(BigInt(address) + offset).toString(16)}`;
}

export function isTenderlyLog(log: any): log is { raw: { topics: string[], data: string } } {
  return !!log?.raw?.topics && !!log?.raw?.data;
}

export async function supportsMarketAdminPermissionChecker(ctx: CometContext): Promise<boolean> {
  try {
    const configurator = await ctx.getConfigurator();
    const ethers = ctx.world.deploymentManager.hre.ethers;
    
    // Use function selector to probe existence without reverting on unsupported networks
    const iface = new ethers.utils.Interface([
      'function marketAdminPermissionChecker() public view returns (address)'
    ]);
    const functionSelector = iface.getSighash('marketAdminPermissionChecker');
    
    const result = await ethers.provider.call({
      to: configurator.address,
      data: functionSelector
    });
    
    if (result && result !== '0x') {
      return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

/**
 * Check if Comet supports extended pause functionality
 * @param ctx The Comet context
 * @returns true if Comet supports extended pause functions, false otherwise
 */
export async function supportsExtendedPause(ctx: CometContext): Promise<boolean> {
  try {
    const comet = await ctx.getComet();
    const ethers = ctx.world.deploymentManager.hre.ethers;
    
    // Get the function selector for isLendersWithdrawPaused()
    // This function only exists in CometWithExtendedAssetList
    const iface = new ethers.utils.Interface([
      'function isLendersWithdrawPaused() external view returns (bool)'
    ]);
    const functionSelector = iface.getSighash('isLendersWithdrawPaused');
    
    // Try to call the function using a low-level static call
    // If the function doesn't exist, this will revert
    const result = await ethers.provider.call({
      to: comet.address,
      data: functionSelector
    });
    
    // If the call succeeds (doesn't revert), the function exists
    // Decode the result to verify it's a valid bool response
    if (result && result !== '0x') {
      return true;
    }
    return false;
  } catch (e) {
    // A missing function makes the call return '0x' (handled above); a provider that throws on the revert instead
    // reports CALL_EXCEPTION. Anything else (RPC down, rate limit, getComet failing) must fail the run, not skip it.
    if (e?.code === 'CALL_EXCEPTION') return false;
    throw e;
  }
}

/**
 * Check if Comet rejects zero-amount supply, transfer and withdraw with ZeroAmount
 * @param ctx The Comet context
 * @returns true if a zero base withdraw from an empty account reverts with ZeroAmount, false otherwise
 */
export async function rejectsZeroAmounts(ctx: CometContext): Promise<boolean> {
  const comet = await ctx.getComet();
  const ethers = ctx.world.deploymentManager.hre.ethers;

  // Local ABI, so the custom error is decoded even if the deployment's ABI predates it
  const cometWithZeroAmount = new ethers.Contract(
    comet.address,
    ['function withdraw(address asset, uint amount)', 'error ZeroAmount()'],
    ethers.provider
  );

  try {
    await cometWithZeroAmount.callStatic.withdraw(await comet.baseToken(), 0, { from: ethers.Wallet.createRandom().address });
    return false;
  } catch (e) {
    return e.errorName === 'ZeroAmount';
  }
}

// returns indices of collaterals that have a supply cap and all collateral factors above zero.
// pass `amount` to get only the first N of them, omit it to get all.
export async function getUsableCollateralIndices(ctx: CometContext, amount?: number): Promise<number[]> {
  const comet = await ctx.getComet();
  const numAssets = await comet.numAssets();
  const indices: number[] = [];

  for (let i = 0; i < numAssets; i++) {
    if (amount !== undefined && indices.length >= amount) break;

    const info = await comet.getAssetInfo(i);

    // We skip assets with a supply cap of 0
    if (info.supplyCap.isZero()) continue;

    // We skip assets with a borrow collateral factor, liquidate collateral factor, or liquidation factor of 0
    if (info.borrowCollateralFactor.isZero() || info.liquidateCollateralFactor.isZero() || info.liquidationFactor.isZero()) continue;
    
    indices.push(i);
  }
  return indices;
}

// returns asset of collateral, supply amount, and borrow amount
// borrow amount is 1.5 times the market's minimum borrow, or $100 of base when that minimum is worth less than $10.
export async function getMinimumBorrowAmounts(context: CometContext, collateralIndex: number) {
  const comet = await context.getComet();
  const baseScale = (await comet.baseScale()).toBigInt();
  const basePrice = (await comet.getPrice(await comet.baseTokenPriceFeed())).toBigInt();
  const priceScale = (await comet.priceScale()).toBigInt();
  const factorScale = (await comet.factorScale()).toBigInt();

  // baseBorrowMin is an amount of the base token, not USD. Some markets set it to almost nothing (1 wei of USDC),
  // which makes a meaningless borrow, so below $10 borrow $100 worth of base instead.
  const baseBorrowMin = (await comet.baseBorrowMin()).toBigInt();
  const baseBorrowMinUsd = (baseBorrowMin * basePrice) / baseScale;
  const borrowAmount = baseBorrowMinUsd < 10n * priceScale
    ? (100n * priceScale * baseScale) / basePrice
    : (baseBorrowMin * 3n) / 2n;

  const {
    asset: collateralAddress,
    priceFeed: collateralPriceFeed,
    scale: collateralScaleBN,
    borrowCollateralFactor
  } = await comet.getAssetInfo(collateralIndex);
  const collateralAsset = context.getAssetByAddress(collateralAddress);
  const collateralScale = collateralScaleBN.toBigInt();
  const collateralPrice = (await comet.getPrice(collateralPriceFeed)).toBigInt();

  let supplyAmount = (borrowAmount * basePrice * collateralScale) / (baseScale * collateralPrice);
  supplyAmount = (supplyAmount * factorScale) / borrowCollateralFactor.toBigInt();
  supplyAmount = (supplyAmount * 11n) / 10n;

  return { collateralAsset, supplyAmount, borrowAmount };
}

// TEMP SOLUTION: remove as soon as the real asset list migration is prepared or executed on chain.
// Moves a live market from the V1 Configurator to the asset list, the same steps as
// forge/test/upgrades/ProtocolUpgradeFork.t.sol but called directly by the governor instead of through proposals:
//  - the live proxy admin can't deploy or upgrade asset lists, so the Configurator and the Comet move to a new one
//  - the Configurator is upgraded through the intermediate version that migrates the asset configs
//  - an asset list factory and an asset list are deployed, and the Comet is rebuilt on the list
//  - the live extension predates the extended pause functions, so the Comet gets a new one
//  - V1 has no maxSupportedUtilization, which reads as zero after the migration and blocks every borrow
// The new contracts are deployed under the aliases deployComet and the spider read, and the deployment is crawled again
// at the end, so every contract the scenarios get (configurator, cometAdmin, comet) has the new address and ABI
export async function migrateToAssetList(ctx: CometContext, admin: SignerWithAddress) {
  const dm = ctx.world.deploymentManager;
  const ethers = dm.hre.ethers;
  const comet = await ctx.getComet();
  const configuratorAddress = (await ctx.getConfigurator()).address;
  const configurator = (await ethers.getContractAt('Configurator', configuratorAddress, admin)) as Configurator;

  // The live proxy admins of the Comet and of the Configurator, read from their EIP-1967 admin slots
  const adminSlot = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
  const adminOf = async (proxy: string) => (await ethers.getContractAt(
    'CometProxyAdmin',
    utils.getAddress('0x' + (await ethers.provider.getStorageAt(proxy, adminSlot)).slice(26)),
  )) as CometProxyAdmin;
  const oldCometAdmin = await adminOf(comet.address);
  const oldConfiguratorAdmin = await adminOf(configurator.address);
  const proxyAdminOwner = await ctx.world.impersonateAddress(await oldCometAdmin.owner(), { value: exp(1, 18) });

  // A Configurator that stores the market admin permission checker has its own storage layout and proxy admin
  const withMarketAdmin = await supportsMarketAdminPermissionChecker(ctx);
  const configuratorIntermediate = await dm.deploy(
    'test:configuratorIntermediate',
    withMarketAdmin ? 'migration/ConfiguratorIntermediateOptimism.sol' : 'migration/ConfiguratorIntermediate.sol',
    [],
    true
  );
  const configuratorImplementation = await dm.deploy(
    'configurator:implementation',
    withMarketAdmin ? 'marketupdates/ConfiguratorOptimism.sol' : 'Configurator.sol',
    [],
    true
  );
  const proxyAdmin = (await dm.deploy(
    'cometAdmin',
    withMarketAdmin ? 'marketupdates/CometProxyAdminOptimism.sol' : 'CometProxyAdmin.sol',
    [proxyAdminOwner.address],
    true
  )).connect(proxyAdminOwner) as CometProxyAdmin;
  const cometExt = await dm.deploy(
    'comet:implementation:implementation',
    'CometExt.sol',
    [{
      name32: utils.formatBytes32String(await comet.name()),
      symbol32: utils.formatBytes32String(await comet.symbol()),
    }],
    true
  );
  const assetListFactory = await dm.deploy('assetListFactory', 'test/assetList/AssetListFactory.sol', [configurator.address], true);
  const cometFactory = await dm.deploy('cometFactory', 'test/CometFactoryWithExtendedAssetList.sol', [], true);

  // The new proxy admin keeps the live market admin permission checker
  if (withMarketAdmin) {
    const oldAdminOptimism = await ethers.getContractAt('CometProxyAdminOptimism', oldCometAdmin.address);
    const newAdminOptimism = await ethers.getContractAt('CometProxyAdminOptimism', proxyAdmin.address, proxyAdminOwner);
    await newAdminOptimism.setMarketAdminPermissionChecker(await oldAdminOptimism.marketAdminPermissionChecker());
  }

  // The Configurator and the Comet move to the new proxy admin, each from its own live one
  const configuratorAdminOwner = await ctx.world.impersonateAddress(await oldConfiguratorAdmin.owner(), { value: exp(1, 18) });
  await oldConfiguratorAdmin.connect(configuratorAdminOwner).changeProxyAdmin(configurator.address, proxyAdmin.address);
  await oldCometAdmin.connect(proxyAdminOwner).changeProxyAdmin(comet.address, proxyAdmin.address);

  // Move the asset configs out of the Configuration into their own mapping, then switch to the final Configurator
  const intermediate = await ethers.getContractAt('ConfiguratorIntermediate', configurator.address, admin);
  await proxyAdmin.upgrade(configurator.address, configuratorIntermediate.address);
  await intermediate.migrateAssetConfig([comet.address]);
  await proxyAdmin.upgrade(configurator.address, configuratorImplementation.address);
  await configurator.setAssetListFactory(comet.address, assetListFactory.address);

  // The list is built from the immutable part of the migrated configs, and its proxy, owned by the new proxy admin so
  // later deploys can upgrade it, keeps the factors and caps
  const assetListImplementation = (await dm.deploy(
    'assetList:implementation',
    'AssetList.sol',
    [await configurator.getImmutableAssetConfig(comet.address), configurator.address],
    true
  )) as AssetList;
  const assetListProxy = await dm.deploy(
    'assetList',
    'vendor/proxy/transparent/TransparentUpgradeableProxy.sol',
    [
      assetListImplementation.address,
      proxyAdmin.address,
      assetListImplementation.interface.encodeFunctionData('initialize', [
        await configurator.getStorageAssetConfig(comet.address),
      ]),
    ],
    true
  );

  // setConfiguration sets the list proxy once, for a market that has none yet
  const configuration = await configurator.getConfiguration(comet.address);
  await configurator.setConfiguration(comet.address, {
    ...configuration,
    assetList: assetListProxy.address,
    extensionDelegate: cometExt.address,
  });
  await configurator.setFactory(comet.address, cometFactory.address);
  if (configuration.maxSupportedUtilization.isZero()) {
    await configurator.setMaxSupportedUtilization(comet.address, exp(2, 18));
  }
  await proxyAdmin.deployAndUpgradeTo(configurator.address, comet.address);

  // The cached configurator, cometAdmin and comet still carry the V1 addresses and ABIs, crawl them again.
  // The deploy script run at world setup left cometFactory as a spider root pointing to the live factory, so the new
  // one replaces it there, or the crawl finds two factories
  await dm.spider({ cometFactory });
}

// The token of a collateral, which the asset list reads the decimals from
export const getToken = async (context: CometContext, asset: string): Promise<ERC20> =>
  await context.world.deploymentManager.hre.ethers.getContractAt('ERC20', asset) as ERC20;

// Comet forwards an asset lookup to the market's asset list, so an unknown asset reverts with the list's
// AssetNotFound. A market not yet on the new list still reverts with BadAsset.
// The call is passed as a function and sent only after the expected error and contract are resolved, so nothing
// is awaited while its revert is pending
export async function expectUnknownAssetRevert(context: CometContext, call: () => Promise<unknown>) {
  const [contract, error] = await servicePatch2(context)
    ? [await context.getAssetList(), 'AssetNotFound']
    : [await context.getComet(), 'BadAsset'];
  await expect(call()).to.be.revertedWithCustomError(contract, error);
}

export async function deployMockERC20(context: CometContext, alias: string, force?: boolean): Promise<string> {
  const dm = context.world.deploymentManager;

  const mockERC20 = await dm.deploy(
    `mockERC20:${alias}`,
    'test/FaucetToken.sol',
    [0, 'Mock Token', 18, 'MOCK'],
    force
  );

  return mockERC20.address;
}

export async function deployTimelock(context: CometContext, force?: boolean): Promise<string> {
  const dm = context.world.deploymentManager;
  const admin = context.actors.admin;
  const timelock = await dm.deploy('test:timelock', 'test/SimpleTimelock.sol', [admin.address], force);

  return timelock.address;
}

export async function deployPriceFeed(context: CometContext, alias: string, force?: boolean): Promise<string> {
  const dm = context.world.deploymentManager;
  const PRICE_FEED_DECIMALS = 8;
  const PRICE_FEED_ANSWER = 1 * 10 ** PRICE_FEED_DECIMALS;

  const priceFeed = await dm.deploy(
    `test:${alias}PriceFeed`,
    'test/SimplePriceFeed.sol',
    [PRICE_FEED_ANSWER, PRICE_FEED_DECIMALS],
    force
  );

  return priceFeed.address;
}
