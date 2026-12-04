import { CometContext } from '../context/CometContext';
import CometAsset from '../context/CometAsset';
import { max, min, exp } from './math';
import type { AmountRequirement } from '../constraints/Requirements';

export enum ComparisonOp {
  GTE,
  GT,
  LTE,
  LT,
  EQ,
}

export interface ComparativeAmount {
  val: number;
  op: ComparisonOp;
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
export function parseAmount(amount: AmountRequirement): ComparativeAmount {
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
      return matchGroup(amount, [
        [ComparisonOp.GTE, />=\s*(-?\d+)/],
        [ComparisonOp.GT, />\s*(-?\d+)/],
        [ComparisonOp.LTE, /<=\s*(-?\d+)/],
        [ComparisonOp.LT, /<\s*(-?\d+)/],
        [ComparisonOp.EQ, /==\s*(-?\d+)/],
      ]);
    case 'object':
      return amount;
    default:
      throw new Error(`Unrecognized amount: ${JSON.stringify(amount)}`);
  }
}

export async function getAssetFromName(
  name: string,
  context: CometContext
): Promise<CometAsset> {
  const comet = await context.getComet(); // TODO: can optimize by taking this as an arg instead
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

// Patterns are tried in order, so `>=` must come before `>`
function matchGroup(str: string, patterns: [ComparisonOp, RegExp][]): ComparativeAmount {
  for (const [op, pattern] of patterns) {
    const match = pattern.exec(str);
    if (match) return { val: Number(match[1]), op };
  }
  throw new Error(`No match for ${str} in ${patterns}`);
}
