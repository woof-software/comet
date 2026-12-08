import { World } from './World';
import { getStackFile } from './Stack';
// Types only: CometContext.ts needs the Loader at import time, so it can't be loaded before Loader.load()
import type { CometContext, CometProperties } from '../../scenario/context/CometContext';
import type { Requirements } from '../../scenario/constraints/Requirements';

// A solution modifies a given context and world in a way that satisfies a constraint.
export type Solution<Context> = (context: Context, world: World) => Promise<Context | void>;
export type Solutions<Context> = Solution<Context> | Solution<Context>[] | null;

// A constraint is capable of producing solutions for a world which satisfy it.
// A constraint can also check a given world to see if it *actually* satisfies.

export interface StaticConstraint<Context> {
  solve(world: World): Promise<Solutions<Context>>;
  check(world: World): Promise<void>;
}

export interface DynamicConstraint<Context, Requirements> {
  solve(requirements: Requirements, context: Context, world: World): Promise<Solutions<Context>>;
  check(requirements: Requirements, context: Context, world: World): Promise<void>;
}

export type { DynamicConstraint as Constraint };

export type Receipt = { cumulativeGasUsed: { toNumber: () => number } };
export type Property = (properties: CometProperties, context: CometContext, world: World) => Promise<Receipt | void>;
export type Initializer = (world: World) => Promise<CometContext>;
export type Transformer = (context: CometContext) => Promise<CometProperties>;

export interface ScenarioEnv {
  constraints: StaticConstraint<CometContext>[];
  initializer: Initializer;
  transformer: Transformer;
}

export type ScenarioFlags = null | 'only' | 'skip';

export class Scenario {
  name: string;
  file: string | null;
  constraints: DynamicConstraint<CometContext, Requirements>[];
  requirements: Requirements;
  property: Property;
  env: ScenarioEnv;
  flags: ScenarioFlags;

  constructor(
    name: string,
    constraints: DynamicConstraint<CometContext, Requirements>[],
    requirements: Requirements,
    property: Property,
    env: ScenarioEnv,
    flags: ScenarioFlags
  ) {
    this.name = name;
    this.constraints = constraints;
    this.requirements = requirements;
    this.property = property;
    this.env = env;
    this.flags = flags;
    this.file = getStackFile();
  }
}
