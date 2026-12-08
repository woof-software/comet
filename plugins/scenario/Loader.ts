import fg from 'fast-glob';
import * as path from 'path';
import {
  Scenario,
  ScenarioEnv,
  ScenarioFlags,
  Property,
  Initializer,
  StaticConstraint,
  DynamicConstraint,
  Transformer
} from './Scenario';
// Types only: CometContext.ts needs the Loader at import time, so it can't be loaded before Loader.load()
import type { CometContext } from '../../scenario/context/CometContext';
import type { Requirements } from '../../scenario/constraints/Requirements';

export interface ScenarioBuilder {
  (name: string, requirements: Requirements, property: Property): void;
  only: (name: string, requirements: Requirements, property: Property) => void;
  skip: (name: string, requirements: Requirements, property: Property) => void;
}

export class Loader {
  scenarios: { [name: string]: Scenario };
  constraints?: StaticConstraint<CometContext>[];
  initializer?: Initializer;
  transformer?: Transformer;

  static instance: Loader;

  static get(): Loader {
    if (!this.instance)
      throw new Error('Loader not initialized');
    return this.instance;
  }

  static async load(glob = 'scenario/**.ts'): Promise<Loader> {
    if (this.instance)
      throw new Error('Loader already initialized');
    return await (this.instance = new Loader()).load(glob);
  }

  async load(glob = 'scenario/**.ts'): Promise<this> {
    for (let entry of await fg(glob))
      await import(path.join(process.cwd(), entry));
    return this;
  }

  constructor() {
    this.scenarios = {};
  }

  configure(
    constraints: StaticConstraint<CometContext>[],
    initializer: Initializer,
    transformer: Transformer,
  ): this {
    this.constraints = constraints;
    this.initializer = initializer;
    this.transformer = transformer;
    return this;
  }

  env(): ScenarioEnv {
    if (!this.constraints || !this.initializer || !this.transformer)
      throw new Error('Loader not configured');
    return this as ScenarioEnv;
  }

  scenarioFun(
    constraints: DynamicConstraint<CometContext, Requirements>[]
  ): ScenarioBuilder {
    const addScenarioWithOpts =
      (flags: ScenarioFlags) => (name: string, requirements: Requirements, property: Property) => {
        this.addScenario(name, constraints, requirements, property, flags);
      };
    return Object.assign(addScenarioWithOpts(null), {
      only: addScenarioWithOpts('only'),
      skip: addScenarioWithOpts('skip'),
    });
  }

  addScenario(
    name: string,
    constraints: DynamicConstraint<CometContext, Requirements>[],
    requirements: Requirements,
    property: Property,
    flags: ScenarioFlags = null
  ) {
    if (this.scenarios[name])
      throw new Error(`Duplicate scenarios by name: ${name}`);
    this.scenarios[name] = new Scenario(
      name,
      constraints,
      requirements,
      property,
      this.env(),
      flags
    );
  }

  splitScenarios(): [Scenario[], Scenario[]] {
    const scenarios = Object.values(this.scenarios);
    const rest = scenarios.filter(s => s.flags === null);
    const only = scenarios.filter(s => s.flags === 'only');
    const skip = scenarios.filter(s => s.flags === 'skip');
    if (only.length > 0) {
      return [only, skip.concat(rest)];
    } else {
      return [rest, skip];
    }
  }
}
