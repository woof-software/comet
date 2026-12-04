import type { ProtocolConfiguration } from '../../src/deploy';
import type { CometContext } from '../context/CometContext';
import type { ComparativeAmount } from '../utils/constraints';
import type { FuzzConfig } from './Fuzzing';

// An amount in whole units of the asset (not wei): a number or bigint means at least that much
// (at most, if negative); a string compares, e.g. '>= 100', '== 0'
export type AmountRequirement = number | bigint | string | ComparativeAmount;

// By asset alias, e.g. { $base: 100, $asset0: '== 0' }
export type AmountsByAsset = { [asset: string]: AmountRequirement };

// By actor name (or $comet), e.g. { albert: { $base: 100 }, $comet: { $base: '>= 1000' } }
export type AmountsByActor = { [actor: string]: AmountsByAsset };

// A requirement given directly, or computed from the scenario's context
export type FromContext<T> = T | ((context: CometContext) => T | Promise<T>);

// Pause flags to set; `all` takes precedence over the individual ones
export interface PauseRequirement {
  all?: boolean;
  supplyPaused?: boolean;
  transferPaused?: boolean;
  withdrawPaused?: boolean;
  absorbPaused?: boolean;
  buyPaused?: boolean;
}

// Configuration overrides to upgrade Comet with; a FuzzConfig value runs the scenario once per fuzzed value
export type UpgradeRequirement = {
  [K in keyof ProtocolConfiguration]?: ProtocolConfiguration[K] | FuzzConfig;
};

export interface Requirements {
  filter?: (context: CometContext) => Promise<boolean>; // Filter constraint
  upgrade?: boolean | UpgradeRequirement; // Modern constraint
  pause?: PauseRequirement; // Pause constraint
  supplyCaps?: FromContext<AmountsByAsset>; // Supply cap constraint
  cometBalances?: FromContext<AmountsByActor>; // Comet balance constraint
  tokenBalances?: FromContext<AmountsByActor>; // Token balance constraint
  utilization?: number; // Utilization constraint
  prices?: { [asset: string]: number }; // Price constraint, in USD
  reserves?: number | string; // Reserves constraint
}
