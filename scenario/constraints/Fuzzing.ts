import { Requirements } from './Requirements';

export enum FuzzType {
  INT64,
  UINT64
}

export interface FuzzConfig {
  type: FuzzType;
  min?: any;
  max?: any;
}

interface KV {
  key: string;
  value: unknown;
}

function isFuzzConfig(object: unknown): object is FuzzConfig {
  return Object.prototype.hasOwnProperty.call(object, 'type');
}

function* combos<T>(choices: T[][]): Generator<T[]> {
  if (choices.length == 0) {
    yield [];
  } else {
    for (const option of choices[0])
      for (const combo of combos(choices.slice(1))) yield [option, ...combo];
  }
}

function getMinValForBits(bits: number, isSigned: boolean = false): bigint {
  let min;
  if (isSigned) {
    min = 2n ** (BigInt(bits / 2)) * -1n;
  } else {
    min = 0n;
  }
  return min;
}

function getMaxValForBits(bits: number, isSigned: boolean = false): bigint {
  let max;
  if (isSigned) {
    max = 2n ** (BigInt(bits / 2)) - 1n;
  } else {
    max = 2n ** (BigInt(bits)) - 1n;
  }
  return max;
}

function createObject(keyValues: KV[]): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (let kv of keyValues) {
    config[kv.key] = kv.value;
  }
  return config;
}

export function fuzzUint64(min = getMinValForBits(64), max = getMaxValForBits(64)): bigint[] {
  // TODO: Also generate a random bigint between min and max.
  return [min, max];
}

export function fuzzInt64(min = getMinValForBits(64, true), max = getMaxValForBits(64, true)): bigint[] {
  // TODO: Also generate a random bigint between min and max.
  return [min, max];
}

export function getFuzzedValues(fuzzConfig: FuzzConfig): any[] {
  switch (fuzzConfig.type) {
    case FuzzType.UINT64: {
      return fuzzUint64(fuzzConfig.min, fuzzConfig.max);
    }
    case FuzzType.INT64: {
      return fuzzInt64(fuzzConfig.min, fuzzConfig.max);
    }
    default:
      throw new Error(`Not a valid FuzzType: ${fuzzConfig.type}`);
  }
}

// Expands every FuzzConfig in the object, at any depth, into its fuzzed values: one object per combination
function fuzz(object: object): Record<string, unknown>[] {
  const fuzzedObjects: Record<string, unknown>[] = [];
  const keyValues: KV[][] = [];
  // Create a list of fuzzed values for each key that needs to be fuzzed.
  for (const [key, value] of Object.entries(object)) {
    if (isFuzzConfig(value)) {
      let fuzzedValues = getFuzzedValues(value);
      keyValues.push(fuzzedValues.map(v => ({ key, value: v.toString() })));
    } else if (typeof value === 'object' && value !== null) {
      // If value is a non-null object, recursively fuzz its properties
      keyValues.push(fuzz(value).map(v => ({ key, value: v })));
    } else {
      keyValues.push([{ key, value }]);
    }
  }

  // Create all combinations for the requirement.
  for (const combo of combos(keyValues)) {
    fuzzedObjects.push(createObject(combo));
  }

  return fuzzedObjects;
}

export function getFuzzedRequirements(requirements: Requirements): Requirements[] {
  // Fuzzing only replaces FuzzConfig values with fuzzed ones, so every result keeps the requirements' shape;
  // the compiler can't see that through the generic object rebuild
  return fuzz(requirements) as Requirements[];
}