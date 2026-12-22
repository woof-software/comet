import { BigNumber } from 'ethers';

import { toBigInt } from './cast';

export const factorScale = BigInt(1e18);
const BASE_INDEX_SCALE = BigInt(1e15);

/**
 * @notice Multiplies a value by a price and normalizes by a scaling factor.
 * @dev Computes (n * price) / fromScale using bigint or BigNumber inputs.
 * @param n The value to scale (bigint or BigNumber)
 * @param price The price to multiply (bigint or BigNumber)
 * @param fromScale The scale to divide by (bigint or BigNumber)
 * @return Scaled value as bigint
 */
export function mulPrice(n: bigint | BigNumber, price: bigint | BigNumber, fromScale: bigint | BigNumber): bigint {
  return toBigInt(n) * toBigInt(price) / toBigInt(fromScale);
}

export function mulFactor(n: bigint | BigNumber, factor: bigint | BigNumber): bigint {
  return toBigInt(n) * toBigInt(factor) / factorScale;
}

export function divPrice(n: bigint | BigNumber, price: bigint | BigNumber, toScale: bigint | BigNumber): bigint {
  return toBigInt(n) * toBigInt(toScale) / toBigInt(price);
}

export function presentValueSupply(baseSupplyIndex: bigint | BigNumber, principalValue: bigint | BigNumber): bigint {
  return toBigInt(principalValue) * toBigInt(baseSupplyIndex) / BASE_INDEX_SCALE;
}

export function presentValueBorrow(baseBorrowIndex: bigint | BigNumber, principalValue: bigint | BigNumber): bigint {
  return toBigInt(principalValue) * toBigInt(baseBorrowIndex) / BASE_INDEX_SCALE;
}

export function presentValue(
  principalValue: bigint | BigNumber,
  baseSupplyIndex: bigint | BigNumber,
  baseBorrowIndex: bigint | BigNumber
): bigint {
  // Converted before it is negated: `-` on a BigNumber goes through a plain number and breaks on large values
  const principal = toBigInt(principalValue);
  if (principal >= 0n) {
    return presentValueSupply(baseSupplyIndex, principal);
  } else {
    return -presentValueBorrow(baseBorrowIndex, -principal);
  }
}

export function principalValueSupply(baseSupplyIndex: bigint | BigNumber, presentValue: bigint | BigNumber): bigint {
  return (toBigInt(presentValue) * BASE_INDEX_SCALE) / toBigInt(baseSupplyIndex);
}

export function principalValueBorrow(baseBorrowIndex: bigint | BigNumber, presentValue: bigint | BigNumber): bigint {
  return (toBigInt(presentValue) * BASE_INDEX_SCALE + toBigInt(baseBorrowIndex) - 1n) / toBigInt(baseBorrowIndex);
}

export function principalValue(
  presentValue: bigint | BigNumber,
  baseSupplyIndex: bigint | BigNumber,
  baseBorrowIndex: bigint | BigNumber
): bigint {
  const pv = toBigInt(presentValue);
  if (pv >= 0n) {
    return principalValueSupply(baseSupplyIndex, pv);
  } else {
    return -principalValueBorrow(baseBorrowIndex, -pv);
  }
}

export type Numeric = number | bigint;

// i * 10^d. Reads up to 6 decimals of i and throws if there are more; pass r to choose how many to keep and cut the rest.
export function exp(i: number, d: Numeric = 0, r?: Numeric): bigint {
  const sign = i < 0 ? -1n : 1n;
  const parts = Math.abs(i).toString().split('.');
  if (r === undefined) {
    if ((parts[1] || '').length > 6) throw new Error(`exp: ${i} has more than 6 decimals, pass the precision explicitly`);
    r = 6;
  }
  const intPart = parts[0];
  const fracPart = (parts[1] || '').padEnd(Number(r), '0').slice(0, Number(r));
  const scaled = BigInt(intPart + fracPart);
  return sign * (scaled * 10n ** BigInt(d)) / 10n ** BigInt(r);
}

// Division rounded up, for non-negative values only, like the uint256 math of the contracts.
export function ceilDiv(a: bigint | BigNumber, b: bigint | BigNumber): bigint {
  const numerator = toBigInt(a);
  const denominator = toBigInt(b);
  if (numerator < 0n || denominator <= 0n) throw new Error(`ceilDiv: expected a >= 0 and b > 0, got ${numerator} / ${denominator}`);

  return numerator === 0n ? 0n : (numerator - 1n) / denominator + 1n;
}

export function factor(f: number): bigint {
  return exp(f, 18);
}

export function defactor(f: bigint | BigNumber): number {
  return Number(toBigInt(f)) / 1e18;
}

// Division rounded towards zero, the floor counterpart of ceilDiv. Pass the whole product on each
// side: the contracts value a weighted balance in a single division, and splitting it truncates the
// balance at every step, losing a unit of value each time.
export function mulDiv(numerator: bigint | BigNumber, denominator: bigint | BigNumber): bigint {
  return toBigInt(numerator) / toBigInt(denominator);
}

export function annualize(n: bigint | BigNumber, secondsPerYear = 31536000n): number {
  return defactor(toBigInt(n) * secondsPerYear);
}

export function toYears(seconds: number, secondsPerYear = 31536000): number {
  return seconds / secondsPerYear;
}
