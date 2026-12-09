import { expect } from 'chai';
import {
  AbiCoder,
  Contract,
  EventLog,
  Interface,
  ZeroAddress,
  getAddress,
  hexlify,
  id,
  keccak256,
  parseEther,
  parseUnits,
  toBeHex,
  toQuantity,
  toNumber,
  zeroPadValue,
} from 'ethers';
import type {
  BaseContract,
  BigNumberish,
  ContractEventName,
  ContractTransactionReceipt,
  ContractTransactionResponse,
  Log,
  Signer,
} from 'ethers';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import axios from 'axios';
import { CometContext } from '../context/CometContext';
import CometAsset from '../context/CometAsset';
import { exp } from '../../test/helpers';
import { DeploymentManager } from '../../plugins/deployment_manager';
import { impersonateAddress } from '../../plugins/scenario/utils';
import { ProposalState, OpenProposal } from '../context/Gov';
import { debug } from '../../plugins/deployment_manager/Utils';
import { COMP_WHALES } from '../../src/deploy';
import relayMessage from './relayMessage';
import {
  mineBlocks,
  setEtherBalance,
  setNextBaseFeeToZero,
  setNextBlockTimestamp,
} from './hreUtils';
import type { BaseBridgeReceiver, CometInterface, FaucetToken } from '../../build/types';
import { FaucetToken__factory } from '../../build/types';
import CometActor from './../context/CometActor';
import { isBridgeProposal } from './isBridgeProposal';
import { getHardhatEthers } from '../../plugins/deployment_manager/hardhat3/runtime';
export { mineBlocks, setEtherBalance, setNextBaseFeeToZero, setNextBlockTimestamp };

const abiCoder = AbiCoder.defaultAbiCoder();
const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));

import { vnetHreForBase } from '../../plugins/scenario/utils/hreForBase';
import { getOrCreateVirtualTestnet } from './tenderlyVnet';
import { MAX_ASSETS, SECONDS_PER_YEAR } from './constants';
export { MAX_ASSETS, UINT256_MAX, SECONDS_PER_YEAR } from './constants';
export * from './hreUtils';

/** Convert a per-year interest factor to per-second (Comet constructor truncation). */
export function perSecond(perYear: bigint): bigint {
  return perYear / SECONDS_PER_YEAR;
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
    signers.push(await signer.getAddress());
    return signer;
  } else {
    const signerAddress = COMP_WHALES[gm.network][signers.length];
    console.log(signerAddress);
    signers.push(signerAddress);
    // impersonate
    const { provider } = await getHardhatEthers(gm.hre);
    await provider.send('hardhat_impersonateAccount', [signerAddress]);
    await provider.send('hardhat_setBalance', [signerAddress, toQuantity(exp(1, 18))]);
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
  expect(abs(expected - actual)).to.be.lte(precision);
}

export function expectBase(expected: bigint, actual: bigint, precision = 2n) {
  expectApproximately(expected, actual, precision);
}

export function expectRevertCustom(
  tx: Promise<ContractTransactionReceipt | ContractTransactionResponse>,
  custom: string
) {
  return tx
    .then((_) => {
      throw new Error('Expected transaction to be reverted');
    })
    .catch((e) => {
      const selector = id(custom).slice(2, 2 + 8);
      const errorName = custom.replace(/\(\)$/, '');
      const escaped = custom.replace(/[()]/g, '\\$&');

      // Recognize decoded errors as well as raw revert selectors.
      if (
        e.revert?.signature === custom ||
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
  tx: Promise<ContractTransactionReceipt | ContractTransactionResponse>,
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
      actorAddress = await (await context.getComet()).getAddress();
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
  if (BigInt(assetNum) >= await comet.numAssets()) return false;
  const assetInfo = await comet.getAssetInfo(assetNum);
  if (assetInfo.borrowCollateralFactor == 0n) return false;
  if (assetInfo.supplyCap == 0n) return false;
  if (assetInfo.liquidateCollateralFactor == 0n) return false;
  if (assetInfo.liquidationFactor == 0n) return false;
  if (assetInfo.liquidateCollateralFactor <= assetInfo.borrowCollateralFactor) return false;
  return true;
}

export async function isAssetDelisted(
  ctx: CometContext,
  assetNum: number
): Promise<boolean> {
  const comet = await ctx.getComet();
  const assetInfo = await comet.getAssetInfo(assetNum);
  return assetInfo.borrowCollateralFactor === 0n;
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
  const amountInWei = BigInt(amount) * assetInfo.scale;
  // Fauceteer should have greater than the expected amount of the asset
  return (await asset.balanceOf(await fauceteer.getAddress())) > amountInWei;
}

export async function isBulkerSupported(ctx: CometContext): Promise<boolean> {
  const bulker = await ctx.getBulker();
  return bulker == null ? false : true;
}

export async function hasMinBorrowGreaterThanOne(
  ctx: CometContext
): Promise<boolean> {
  const comet = await ctx.getComet();
  const minBorrow = await comet.baseBorrowMin();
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

  const [rewardTokenAddress] = await rewards.rewardConfig(await comet.getAddress());
  if (rewardTokenAddress === ZeroAddress) return false;

  const totalSupply = await COMP.totalSupply();
  if (totalSupply < exp(1, 18)) return false;

  return true;
}

export async function usesAssetList(ctx: CometContext): Promise<boolean> {
  const comet = await ctx.getComet();
  return await comet.maxAssets() === BigInt(MAX_ASSETS);
}

export function isBridgedDeployment(ctx: CometContext): boolean {
  return ctx.world.auxiliaryDeploymentManager !== undefined;
}

async function supportsCometFunction(ctx: CometContext, signature: string): Promise<boolean> {
  const comet = await ctx.getComet();
  const { provider } = await getHardhatEthers(ctx.world.deploymentManager.hre);
  const to = await comet.getAddress();
  try {
    const result = await provider.call({
      to,
      data: id(signature).slice(0, 10),
    });
    return result !== '0x';
  } catch (e) {
    // Hardhat's simulated provider surfaces an empty revert as a SolidityError.
    if (e?.code === 'CALL_EXCEPTION' || (e?.name === 'SolidityError' && e?.code === 3 && e?.data === '0x')) {
      return false;
    }
    throw e;
  }
}

export async function supportUtilizationLimit(ctx: CometContext): Promise<boolean> {
  return supportsCometFunction(ctx, 'MAX_SUPPORTED_UTILIZATION()');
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
    return totals.totalSupplyBase === 0n && totals.totalBorrowBase === 0n;
  } catch {
    return false;
  }
}

/**
 * @notice Deploys an ERC20 token that is not listed in the market, for scenarios that expect Comet to reject it
 */
export async function deployUnsupportedAsset(ctx: CometContext): Promise<FaucetToken> {
  const token = await ctx.world.deploymentManager.deploy(
    'unsupportedAsset',
    'test/FaucetToken.sol',
    [0, 'Unsupported Asset', 18, 'UNSUPPORTED']
  );
  return FaucetToken__factory.connect(await token.getAddress(), token.runner);
}

export async function fetchLogs(
  contract: BaseContract,
  filter: ContractEventName,
  fromBlock: number,
  toBlock: number,
  BLOCK_SPAN = 2047
): Promise<(EventLog | Log)[]> {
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
    const { provider } = await getHardhatEthers(dm.hre);
    // renzo admin 	0xD1e6626310fD54Eceb5b9a51dA2eC329D6D4B68A
    const renzoOracle = new Contract(
      '0x5a12796f7e7EBbbc8a402667d266d2e65A814042',
      [
        'function setOracleAddress(address _token, address _oracleAddress) external',
      ],
      provider
    );

    const admin = await impersonateAddress(
      dm,
      '0xD1e6626310fD54Eceb5b9a51dA2eC329D6D4B68A'
    );
    // set balance
    await provider.send('hardhat_setBalance', [
      await admin.getAddress(),
      toQuantity(parseUnits('100', 'ether')),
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
      .getFunction('setOracleAddress')(
        '0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84',
        await newOracle.getAddress()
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

  const ethers = await getHardhatEthers(dm.hre);
  await ethers.provider.send('hardhat_impersonateAccount', [commitStore]);
  await ethers.provider.send('hardhat_setBalance', [commitStore, '0x56bc75e2d63100000']);
  const commitStoreSigner = await ethers.getSigner(commitStore);

  const registryContract = new Contract(
    priceRegistry,
    abi,
    ethers.provider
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
    } catch {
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
  const { provider } = await getHardhatEthers(dm.hre);
  const admin = await provider.getStorage(
    proxyAddress,
    '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103'
  );
  // Convert the admin address to a checksum address
  const adminAddress = getAddress(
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
    } catch {
      await mockRedstoneOracle(dm, feed);
    }
  }
}

async function mockRedstoneOracle(dm: DeploymentManager, feed: string) {
  const { provider } = await getHardhatEthers(dm.hre);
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
  await provider.send('hardhat_setBalance', [
    await owner.getAddress(),
    toQuantity(parseUnits('100', 'ether')),
  ]);
  const price = (await feedContract.latestRoundData()).answer;
  console.log(`Current price for ${feed} is ${price}`);
  const newImplementation = await dm.deploy(
    `MockRedstoneOracle:${feed}`,
    'test/MockRedstoneOracle.sol',
    [feed, price],
    true
  );
  await proxyAdmin
    .connect(owner)
    .getFunction('upgrade')(feed, await newImplementation.getAddress());
}

export async function tenderlyExecute(
  gdm: DeploymentManager,
  bdm: DeploymentManager,
  governor: Contract,
  timelock: Contract
): Promise<void> {
  const governanceEthers = await getHardhatEthers(gdm.hre);
  const latest = await governanceEthers.provider.getBlock('latest');
  if (latest === null) {
    throw new Error(`Cannot load latest block for ${gdm.network}`);
  }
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
  const proposalId = BigInt(await governor.proposalCount());
  const govIF = new Interface(governor.interface.fragments);
  const signer = await gdm.getSigner();
  const fromAddr = await signer.getAddress();
  const governorAddress = await governor.getAddress();
  const timelockAddress = await timelock.getAddress();

  const patchTL = { '0x2': '0x' + '00'.repeat(64) };

  const packed = (1n << 48n) | 1n;
  const rawGS = zeroPadValue(toBeHex(packed), 32);
  const keyGS =
    '0x00d7616c8fe29c6c2fbe1d0c5bc8f2faa4c35b43746e70b24b4d532752affd01';

  const basePLQ = BigInt(
    '0x042f525fd47e44d02e065dd7bb464f47b4f926fbd05b5e087891ebd756adf100'
  );
  const slotVoteExt = '0x' + basePLQ.toString(16).padStart(64, '0');
  const slotMapRoot = '0x' + (basePLQ + 1n).toString(16).padStart(64, '0');
  const slotExtDead = keccak256(
    abiCoder.encode(
      ['uint256', 'bytes32'],
      [proposalId, slotMapRoot]
    )
  );

  const patchGov = {
    [keyGS]: rawGS,
    [slotVoteExt]: '0x' + '00'.repeat(64),
    [slotExtDead]: '0x' + '00'.repeat(64),
  };

  const statePatch = {
    [timelockAddress]: { storage: patchTL },
    [governorAddress]: { storage: patchGov },
  };

  const whales =
    gdm.network === 'mainnet' ? COMP_WHALES.mainnet : COMP_WHALES.testnet;

  const deployBytecodes = loadCachedBytecodes();
  const chainId1 = (await governanceEthers.provider.getNetwork()).chainId;

  const simsL1 = [
    ...deployBytecodes.map((code) => ({
      network_id: chainId1.toString(),
      from: fromAddr,
      to: '',
      block_number: Number(B0),
      block_header: { timestamp: toBeHex(T0) },
      input: hexlify(code),
      state_objects: statePatch,
      save: true,
      gas_price: 0,
      gas_limit: 16_777_215,
    })),
    {
      network_id: chainId1.toString(),
      from: fromAddr,
      to: governorAddress,
      block_number: Number(B0),
      block_header: { timestamp: toBeHex(T0) },
      input: govIF.encodeFunctionData('propose', proposalArgs),
      state_objects: statePatch,
      save: true,
      gas_price: 0,
      gas_limit: 16_777_215,
    },
    ...whales.map((w) => ({
      network_id: chainId1.toString(),
      from: w,
      to: governorAddress,
      block_number: Number(blockCast),
      block_header: { timestamp: toBeHex(timestampCast) },
      input: govIF.encodeFunctionData('castVote', [proposalId, 1]),
      state_objects: statePatch,
      save: true,
      save_if_fails: true,
      gas_price: 0,
      gas_limit: 16_777_215,
    })),
    {
      network_id: chainId1.toString(),
      from: fromAddr,
      to: governorAddress,
      block_number: Number(blockQueue),
      block_header: { timestamp: toBeHex(timestampQueue) },
      input: govIF.encodeFunctionData('queue', [proposalId]),
      state_objects: statePatch,
      save: true,
      save_if_fails: true,
      gas_price: 0,
      gas_limit: 16_777_215,
    },
    {
      network_id: chainId1.toString(),
      from: fromAddr,
      to: governorAddress,
      block_number: Number(blockExec),
      block_header: { timestamp: toBeHex(timestampExec) },
      input: govIF.encodeFunctionData('execute', [proposalId]),
      state_objects: statePatch,
      save: true,
      save_if_fails: true,
      gas_price: 0,
      gas_limit: 16_777_215,
    },
  ];

  console.log(`\n========================== TENDERLY ==========================\n`);

  console.log(`\nExecuting Tenderly simulation for proposal ${proposalId}...`);
  const bundle = await simulateBundle(gdm, simsL1, Number(B0));
  console.log(`Tenderly simulation bundle size: ${bundle.length}`);
  await shareSimulation(gdm, bundle[bundle.length - 1].simulation.id);

  const exec1 = bundle[bundle.length - 1].simulation;

  console.log(` >>> PROPOSAL EXECUTED  ${proposalId}`);
  console.log(`Simulation ${exec1.id} done, status: ${exec1.status}`);
  console.log(`Link: https://www.tdly.co/shared/simulation/${exec1.id} \n`);

  const bdms = [bdm];
  for (const dm of gdm.bridgedDeploymentManagers.values()) {
    if (!bdms.includes(dm)) {
      bdms.push(dm);
    }
  }

  // make bdm contain only 1 dm per network
  const uniqueBdms = new Map<bigint, DeploymentManager>();
  for (const dm of bdms) {
    const { provider } = await getHardhatEthers(dm.hre);
    const chainId = (await provider.getNetwork()).chainId;
    if (!uniqueBdms.has(chainId)) {
      uniqueBdms.set(chainId, dm);
    }
  }
  bdms.length = 0;
  bdms.push(...uniqueBdms.values());


  for (const currentBdm of bdms) {
    const { provider: bridgeProvider } = await getHardhatEthers(currentBdm.hre);
    const chainId2 = (await bridgeProvider.getNetwork()).chainId;
    let proposals;
    if (chainId1 !== chainId2) {
      const relayPath = path.resolve(moduleDirectory, '../../cache/relay.json');
      if (existsSync(relayPath)) unlinkSync(relayPath);

      proposals = await relayMessage(gdm, currentBdm, parseFloat(B0.toString()), bundle[bundle.length - 1].transaction.transaction_info.logs);

      debug(`Proposals relayed to ${currentBdm.network}: ${proposals?.length ?? 0}`);

      if (proposals && proposals.length > 0) {
        const timelockL2 = await currentBdm.getContractOrThrow('timelock');
        const delay = toNumber(await timelockL2.delay());
        const relayMessages = loadCachedRelayMessages();
        const executeProposalSig = id('executeProposal(uint256)').substring(0, 10);

        const latestL2 = await bridgeProvider.getBlock('latest');
        if (latestL2 === null) {
          throw new Error(`Cannot load latest block for ${currentBdm.network}`);
        }
        const maxEta = Math.max(...proposals.map(p => Number(p.eta || 0))) + delay;
        const T0L2 = Math.max(latestL2.timestamp, maxEta + 1);
        const B0L2 = Number(latestL2.number) + 1;

        let previousBlock = latestL2.number;
        let previousTimestamp = T0L2;
        const simsL2 = relayMessages.map((msg) => {
          let block = previousBlock;
          let timestamp = previousTimestamp;

          if (msg.callData.startsWith(executeProposalSig) && !msg.eta) {
            block = block + 1;
            timestamp = timestamp + delay + 1;
          }

          previousBlock = block;
          previousTimestamp = timestamp;

          return {
            network_id: chainId2.toString(),
            from: msg.signer,
            to: msg.messenger,
            block_number: Number(block),
            block_header: {
              timestamp: toBeHex(timestamp)
            },
            input: msg.callData,
            save: true,
            save_if_fails: true,
            gas_price: 0,
            gas_limit: 16_777_215,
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
  proposalId: bigint
): Promise<void> {
  const entrySlot = BigInt(keccak256(
    abiCoder.encode(
      ['uint256', 'uint256'],
      [proposalId, GOV_COUNTING_FRACTIONAL_STORAGE_LOCATION]
    )
  ));
  const forVotesSlot = toBeHex(entrySlot + 1n, 32);
  const forVotesValue = toBeHex(10_000_000n * 10n ** 18n, 32);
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

  const { provider: governanceVnetProvider } = await getHardhatEthers(governanceVnetDm.hre);
  const vnetGovernor = governor.connect(governanceVnetProvider);

  const proposalArgs = loadCachedProposal();
  proposalArgs.pop(); // drop signatures; governor.propose(targets, values, calldatas, description)

  const deployBytecodes = loadCachedBytecodes();
  const proposerAddress = await (await governanceDm.getSigner()).getAddress();

  await setEtherBalance(governanceVnetDm, proposerAddress, 10n ** 20n);
  const proposerSigner = await governanceVnetDm.getSigner(proposerAddress);

  for (const code of deployBytecodes) {
    const tx = await proposerSigner.sendTransaction({ data: hexlify(code) });
    await tx.wait();
  }

  console.log('Submitting proposal to Virtual TestNet governor...');

  const proposeTx = await vnetGovernor.connect(proposerSigner).getFunction('propose')(...proposalArgs);
  const proposeReceipt = await proposeTx.wait();
  if (proposeReceipt === null) {
    throw new Error('Virtual TestNet proposal transaction has no receipt');
  }
  const governorAddress = await vnetGovernor.getAddress();
  const proposalTopic = vnetGovernor.interface.getEvent('ProposalCreated')?.topicHash;
  const proposeLog = proposeReceipt.logs.find(log =>
    log.address.toLowerCase() === governorAddress.toLowerCase()
    && log.topics[0] === proposalTopic
  );
  const parsedProposal = proposeLog && vnetGovernor.interface.parseLog(proposeLog);
  if (!parsedProposal) {
    throw new Error('ProposalCreated log not found or could not be parsed on Virtual TestNet');
  }
  const [proposalId] = parsedProposal.args;
  console.log(`Proposal ${proposalId.toString()} submitted on Virtual TestNet`);

  await forceProposalVotesSucceeded(governanceVnetProvider, governorAddress, proposalId);

  const deadline = toNumber(await vnetGovernor.getFunction('proposalDeadline')(proposalId));
  const currentBlock = await governanceVnetProvider.getBlockNumber();
  if (currentBlock <= deadline) {
    await governanceVnetProvider.send('evm_increaseBlocks', [toQuantity(deadline - currentBlock + 1)]);
  }

  const startingBlockNumber = await governanceVnetProvider.getBlockNumber();

  console.log(`Queueing proposal ${proposalId.toString()} (vote skipped via state override)...`);
  const queueTx = await vnetGovernor.connect(proposerSigner).getFunction('queue(uint256)')(proposalId);
  await queueTx.wait();

  const eta = toNumber(await vnetGovernor.getFunction('proposalEta')(proposalId));
  const latestBlock = await governanceVnetProvider.getBlock('latest');
  if (latestBlock === null) {
    throw new Error(`Cannot load latest block for ${governanceVnetDm.network}`);
  }
  if (latestBlock.timestamp <= eta) {
    await governanceVnetProvider.send('evm_setNextBlockTimestamp', [eta + 1]);
    await governanceVnetProvider.send('evm_mine', []);
  }

  console.log('Updating CCIP prices...');
  await updateCCIPStats(governanceVnetDm);

  console.log(`Executing proposal ${proposalId.toString()}...`);
  const executeTx = await vnetGovernor.connect(proposerSigner).getFunction('execute(uint256)')(proposalId, { gasLimit: 30_000_000 });
  await executeTx.wait();

  console.log(`\n >>> PROPOSAL EXECUTED ${proposalId.toString()} \n`);
  console.log(`Public RPC: ${governanceVnet.publicRpcUrl}`);
  if (governanceVnet.dashboardUrl) {
    console.log(`Dashboard:  ${governanceVnet.dashboardUrl}`);
  }

  // Collect every L2 this proposal touches: marketDm plus whatever the migration registered via
  // addBridgedDeploymentManager() (multichain proposals)
  const { provider: governanceProvider } = await getHardhatEthers(governanceDm.hre);
  const governanceChainId = (await governanceProvider.getNetwork()).chainId;
  const candidateL2Dms = [marketDm, ...governanceDm.bridgedDeploymentManagers.values()];
  const uniqueL2DmsByChainId = new Map<bigint, DeploymentManager>();
  for (const dm of candidateL2Dms) {
    const { provider } = await getHardhatEthers(dm.hre);
    const chainId = (await provider.getNetwork()).chainId;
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
  const { provider } = await getHardhatEthers(dm.hre);
  const blockNow = await provider.getBlockNumber();
  const blocksUntilStart = Number(startBlock) - blockNow;
  const blocksUntilEnd =
    Number(endBlock) - Math.max(Number(startBlock), blockNow);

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
        await governor.connect(voter).getFunction('castVote')(id, 1, { gasPrice: 0 });
      } catch (err) {
        debug(`Error while voting for ${whale}`, (err as Error).message);
      }
    }
  }
}

function loadCachedProposal() {
  const file = path.resolve(
    moduleDirectory,
    '../..',
    'cache',
    'currentProposal.json'
  );
  const json = JSON.parse(readFileSync(file, 'utf8'));

  return json;
}

function loadCachedRelayMessages() {
  const file = path.resolve(moduleDirectory, '../../cache/relay.json');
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
  const file = path.resolve(moduleDirectory, '../../cache/bytecodes.json');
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
  const { provider } = await getHardhatEthers(dm.hre);
  const blockNow = await provider.getBlockNumber();
  const blocksUntilEnd =
    Number(endBlock) - Math.max(Number(startBlock), blockNow) + 1;

  if (blocksUntilEnd > 0) {
    await mineBlocks(dm, blocksUntilEnd);
  }

  if ((await governor.state(id)) == ProposalState.Succeeded) {
    await setNextBaseFeeToZero(dm);
    await governor.queue(id, { gasPrice: 0 });
  }

  // Execute proposal (maybe, w/ gas limit so we see if exec reverts, not a gas estimation error)
  if ((await governor.state(id)) == ProposalState.Queued) {
    const block = await provider.getBlock('latest');
    if (block === null) {
      throw new Error(`Cannot load latest block for ${dm.network}`);
    }
    const eta = await (async () => {
      try {
        return await governor.proposalEta(id);
      }
      catch {
        const proposal = await governor.proposals(id);
        return proposal.eta;
      }
    })();
    await setNextBlockTimestamp(
      dm,
      Math.max(block.timestamp, Number(eta)) + 1
    );

    await setNextBaseFeeToZero(dm);
    console.log(`Updating CCIP prices...`);
    await updateCCIPStats(dm);

    const tx = await governor.execute(id, { gasPrice: 0, gasLimit: 120000000 });
    const receipt = await tx.wait();

    if (receipt === null) {
      throw new Error('Proposal execution transaction was not mined');
    }
    if (receipt.gasUsed >= 16_777_215n) {
      throw new Error('Execution may have failed due to hitting gas limit');
    }
  }

  await redeployRenzoOracle(dm);

  // mine a block
  await provider.send('evm_mine', []);
}

async function testnetPropose(
  dm: DeploymentManager,
  proposer: Signer,
  targets: string[],
  values: BigNumberish[],
  signatures: string[],
  calldatas: string[],
  description: string,
  gasPrice: BigNumberish
) {
  const governor = await dm.getContractOrThrow('governor');
  const testnetGovernor = new Contract(
    await governor.getAddress(),
    [
      'function propose(address[] memory targets, uint256[] memory values, string[] memory signatures, bytes[] memory calldatas, string memory description) external returns (uint256 proposalId)',
      'event ProposalCreated(uint256 proposalId, address proposer, address[] targets, uint256[] values, string[] signatures, bytes[] calldatas, uint256 startBlock, uint256 endBlock, string description)',
    ],
    governor.runner
  );

  return testnetGovernor
    .connect(proposer)
    .getFunction('propose')(targets, values, signatures, calldatas, description, { gasPrice });
}

// Instantly executes some actions through the governance proposal process
export async function fastGovernanceExecute(
  dm: DeploymentManager,
  proposer: Signer,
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
        await governor.connect(proposer).getFunction('propose')(
          targets,
          values,
          calldatas.map((calldata, i) => {
            return id(signatures[i]).slice(0, 10) + calldata.slice(2);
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
  const proposeEvent = proposeTxn.logs.find(
    (event): event is EventLog =>
      event instanceof EventLog && event.eventName === 'ProposalCreated'
  );
  if (proposeEvent === undefined) {
    throw new Error('ProposalCreated event not found');
  }
  const [proposalId, , , , , , startBlock, endBlock] = proposeEvent.args;
  const proposerAddress = await proposer.getAddress();

  await voteForOpenProposal(dm, {
    id: proposalId,
    proposer: proposerAddress,
    targets,
    values,
    signatures,
    calldatas,
    startBlock,
    endBlock,
  });
  await executeOpenProposal(dm, {
    id: proposalId,
    proposer: proposerAddress,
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
  proposer: Signer,
  targets: string[],
  values: BigNumberish[],
  signatures: string[],
  calldatas: string[]
) {
  const { provider } = await getHardhatEthers(governanceDeploymentManager.hre);
  const startingBlockNumber =
    await provider.getBlockNumber();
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
  const bridgeReceiverAddress = await bridgeReceiver.getAddress();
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
      const refundAddress = ZeroAddress;
      const createRetryableTicketCalldata = abiCoder.encode(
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
          bridgeReceiverAddress, // address to,
          0, // uint256 l2CallValue,
          0, // uint256 maxSubmissionCost,
          refundAddress, // address excessFeeRefundAddress,
          refundAddress, // address callValueRefundAddress,
          0, // uint256 gasLimit,
          0, // uint256 maxFeePerGas,
          l2ProposalData, // bytes calldata data
        ]
      );
      targets.push(await inbox.getAddress());
      values.push(0);
      signatures.push(
        'createRetryableTicket(address,uint256,uint256,address,address,uint256,uint256,bytes)'
      );
      calldata.push(createRetryableTicketCalldata);
      break;
    }
    case 'base': {
      const sendMessageCalldata = abiCoder.encode(
        ['address', 'bytes', 'uint32'],
        [bridgeReceiverAddress, l2ProposalData, 1_000_000] // XXX find a reliable way to estimate the gasLimit
      );
      const baseL1CrossDomainMessenger =
        await govDeploymentManager.getContractOrThrow(
          'baseL1CrossDomainMessenger'
        );

      targets.push(await baseL1CrossDomainMessenger.getAddress());
      values.push(0);
      signatures.push('sendMessage(address,bytes,uint32)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'polygon': {
      const sendMessageToChildCalldata = abiCoder.encode(
        ['address', 'bytes'],
        [bridgeReceiverAddress, l2ProposalData]
      );
      const fxRoot = await govDeploymentManager.getContractOrThrow('fxRoot');

      targets.push(await fxRoot.getAddress());
      values.push(0);
      signatures.push('sendMessageToChild(address,bytes)');
      calldata.push(sendMessageToChildCalldata);
      break;
    }
    case 'linea': {
      const sendMessageCalldata = abiCoder.encode(
        ['address', 'uint256', 'bytes'],
        [bridgeReceiverAddress, 0, l2ProposalData]
      );
      const lineaMessageService = await govDeploymentManager.getContractOrThrow(
        'lineaMessageService'
      );
      targets.push(await lineaMessageService.getAddress());
      values.push(0);
      signatures.push('sendMessage(address,uint256,bytes)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'optimism': {
      const sendMessageCalldata = abiCoder.encode(
        ['address', 'bytes', 'uint32'],
        [bridgeReceiverAddress, l2ProposalData, 2_500_000]
      );
      const opL1CrossDomainMessenger =
        await govDeploymentManager.getContractOrThrow(
          'opL1CrossDomainMessenger'
        );

      targets.push(await opL1CrossDomainMessenger.getAddress());
      values.push(0);
      signatures.push('sendMessage(address,bytes,uint32)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'mantle': {
      const sendMessageCalldata = abiCoder.encode(
        ['address', 'bytes', 'uint256'],
        [bridgeReceiverAddress, l2ProposalData, 2_500_000]
      );
      const mantleL1CrossDomainMessenger =
        await govDeploymentManager.getContractOrThrow(
          'mantleL1CrossDomainMessenger'
        );
      targets.push(await mantleL1CrossDomainMessenger.getAddress());
      values.push(0);
      signatures.push('sendMessage(address,bytes,uint32)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'unichain': {
      const sendMessageCalldata = abiCoder.encode(
        ['address', 'bytes', 'uint256'],
        [bridgeReceiverAddress, l2ProposalData, 2_500_000]
      );
      const unichainL1CrossDomainMessenger =
        await govDeploymentManager.getContractOrThrow(
          'unichainL1CrossDomainMessenger'
        );
      targets.push(await unichainL1CrossDomainMessenger.getAddress());
      values.push(0);
      signatures.push('sendMessage(address,bytes,uint32)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'scroll': {
      const sendMessageCalldata = abiCoder.encode(
        ['address', 'uint256', 'bytes', 'uint256'],
        [bridgeReceiverAddress, 0, l2ProposalData, 1_000_000] // XXX find a reliable way to estimate the gasLimit
      );
      const scrollMessenger = await govDeploymentManager.getContractOrThrow(
        'scrollMessenger'
      );
      targets.push(await scrollMessenger.getAddress());
      values.push(exp(1, 18)); // XXX fees are paid via msg.value
      signatures.push('sendMessage(address,uint256,bytes,uint256)');
      calldata.push(sendMessageCalldata);
      break;
    }
    case 'ronin': {
      const l1CCIPRouter = await govDeploymentManager.getContractOrThrow(
        'l1CCIPRouter'
      );

      targets.push(await l1CCIPRouter.getAddress());
      values.push(parseEther('0.5'));

      const destinationChainSelector = '6916147374840168594';

      const args = [
        destinationChainSelector,
        [
          abiCoder.encode(['address'], [bridgeReceiverAddress]),
          l2ProposalData,
          [],
          ZeroAddress,
          '0x',
        ],
      ];

      const data = abiCoder.encode(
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

export async function executeOpenProposalAndRelay(
  governanceDeploymentManager: DeploymentManager,
  bridgeDeploymentManager: DeploymentManager,
  openProposal: OpenProposal
) {
  const { provider } = await getHardhatEthers(governanceDeploymentManager.hre);
  const startingBlockNumber =
    await provider.getBlockNumber();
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
    const collatBalance = await comet.collateralBalanceOf(actor.address, asset);
    const collatPrice = await comet.getPrice(priceFeed);
    const collatValue = (collatBalance * collatPrice) / scale;
    liquidity +=
      (collatValue * liquidateCollateralFactor) / factorScale;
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
  const baseScale = await comet.baseScale();
  const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
  const baseLiquidity = (baseBalance * basePrice) / baseScale;
  const utilization = await comet.getUtilization();
  const borrowRate = await comet.getBorrowRate(utilization);
  const factorScale = await comet.factorScale();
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
    const ethers = await getHardhatEthers(ctx.world.deploymentManager.hre);
    
    // Use function selector to probe existence without reverting on unsupported networks
    const iface = new Interface([
      'function marketAdminPermissionChecker() public view returns (address)'
    ]);
    const functionSelector = iface.getFunction('marketAdminPermissionChecker')!.selector;
    
    const result = await ethers.provider.call({
      to: await configurator.getAddress(),
      data: functionSelector
    });
    
    if (result && result !== '0x') {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Check if Comet supports extended pause functionality
 * @param ctx The Comet context
 * @returns true if Comet supports extended pause functions, false otherwise
 */
export async function supportsExtendedPause(ctx: CometContext): Promise<boolean> {
  return supportsCometFunction(ctx, 'isLendersWithdrawPaused()');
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
    if (info.supplyCap === 0n) continue;

    // We skip assets with a borrow collateral factor, liquidate collateral factor, or liquidation factor of 0
    if (info.borrowCollateralFactor === 0n || info.liquidateCollateralFactor === 0n || info.liquidationFactor === 0n) continue;

    indices.push(i);
  }
  return indices;
}

// returns asset of collateral, supply amount, and borrow amount
// borrow amount is 1.5 times the market's minimum borrow, or $100 of base when that minimum is worth less than $10.
export async function getMinimumBorrowAmounts(context: CometContext, collateralIndex: number) {
  const comet = await context.getComet();
  const baseScale = await comet.baseScale();
  const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
  const priceScale = await comet.priceScale();
  const factorScale = await comet.factorScale();

  // baseBorrowMin is an amount of the base token, not USD. Some markets set it to almost nothing (1 wei of USDC),
  // which makes a meaningless borrow, so below $10 borrow $100 worth of base instead.
  const baseBorrowMin = await comet.baseBorrowMin();
  const baseBorrowMinUsd = (baseBorrowMin * basePrice) / baseScale;
  const borrowAmount = baseBorrowMinUsd < 10n * priceScale
    ? (100n * priceScale * baseScale) / basePrice
    : (baseBorrowMin * 3n) / 2n;

  const {
    asset: collateralAddress,
    priceFeed: collateralPriceFeed,
    scale: collateralScale,
    borrowCollateralFactor
  } = await comet.getAssetInfo(collateralIndex);
  const collateralAsset = context.getAssetByAddress(collateralAddress);
  const collateralPrice = await comet.getPrice(collateralPriceFeed);

  let supplyAmount = (borrowAmount * basePrice * collateralScale) / (baseScale * collateralPrice);
  supplyAmount = (supplyAmount * factorScale) / borrowCollateralFactor;
  supplyAmount = (supplyAmount * 11n) / 10n;

  return { collateralAsset, supplyAmount, borrowAmount };
}
