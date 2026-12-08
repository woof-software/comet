import { Scenario, ScenarioEnv, Solution } from './Scenario';
import { ForkSpec, World } from './World';
import { Loader } from './Loader';
import { showReport, pluralize, Result, FormatConfig } from './Report';
import { AssertionError } from 'chai';
// Types only: CometContext.ts needs the Loader at import time, so it can't be loaded before Loader.load()
import type { CometContext } from '../../scenario/context/CometContext';

function* combos<T>(choices: T[][]): Generator<T[]> {
  if (choices.length == 0) {
    yield [];
  } else {
    for (const option of choices[0])
      for (const combo of combos(choices.slice(1))) yield [option, ...combo];
  }
}

function asList(solutions: Solution<CometContext> | Solution<CometContext>[]): Solution<CometContext>[] {
  return Array.isArray(solutions) ? solutions : [solutions];
}

export class Runner {
  base: ForkSpec;
  world: World;

  constructor(base: ForkSpec, world: World) {
    this.base = base;
    this.world = world;
  }

  async *applyStaticConstraints(env: ScenarioEnv): AsyncGenerator<CometContext> {
    const { world } = this;
    const { constraints } = env;

    // snapshot the world initially
    let worldSnapshot = await world._snapshot();

    // generate worlds which satisfy the constraints
    // note: constraints should be independent or conflicts will be detected
    const solutions = await Promise.all(
      constraints.map((c) => c.solve(world))
    );
    // null means the constraint has nothing to change, unlike [] which means it has no solution
    const solutionChoices = solutions.filter((s) => s != null).map((s) => asList(s));

    for (const combo of combos(solutionChoices)) {
      // create a fresh copy of context that solutions can modify
      // note: changes to the static context won't currently be shared with dynamic constraints
      //  if context forking is added back to the env it could be supported
      let context: CometContext = await env.initializer(world);

      // apply each solution in the combo, then check they all still hold
      for (const solution of combo)
        context = (await solution(context, world)) || context;
      for (const constraint of constraints)
        await constraint.check(world);
      yield context;

      worldSnapshot = await world._revertAndSnapshot(worldSnapshot);
    }
  }

  async run(
    scenario: Scenario,
    staticContext: CometContext
  ): Promise<Result> {
    const { base, world } = this;
    const { constraints = [], env } = scenario;

    let startTime = Date.now();
    let numSolutionSets = 0;

    // snapshot the world initially
    let worldSnapshot = await world._snapshot();

    // generate worlds which satisfy the constraints
    // note: constraints should be independent or conflicts will be detected
    const solutions = await Promise.all(
      constraints.map((c) => c.solve(scenario.requirements, staticContext, world))
    );
    // null means the constraint has nothing to change, unlike [] which means it has no solution
    const solutionChoices = solutions.filter((s) => s != null).map((s) => asList(s));

    let cumulativeGas = 0;
    for (const combo of combos(solutionChoices)) {
      // create a fresh copy of context that solutions can modify
      // note: context is not 'forked' from the static constraint context
      //  a forker could be added back to the env if needed to support that
      let context: CometContext = await env.initializer(world);

      try {
        // apply each solution in the combo, then check they all still hold
        for (const solution of combo) {
          context = (await solution(context, world)) || context;
        }

        for (const constraint of constraints) {
          await constraint.check(scenario.requirements, context, world);
        }

        // requirements met, run the property
        let txnReceipt = await scenario.property(await env.transformer(context), context, world);
        if (txnReceipt) {
          cumulativeGas += txnReceipt.cumulativeGasUsed.toNumber();
        }
        numSolutionSets++;
      } catch (e) {
        // TODO: Include the specific solution (set of states) that failed in the result
        return this.generateResult(base, scenario, startTime, 0, ++numSolutionSets, e);
      } finally {
        worldSnapshot = await world._revertAndSnapshot(worldSnapshot);
      }
    }
    // Send success result only after all combinations of solutions have passed for this scenario.
    return this.generateResult(base, scenario, startTime, cumulativeGas, numSolutionSets);
  }

  private generateResult(
    base: ForkSpec,
    scenario: Scenario,
    startTime: number,
    totalGas: number,
    numSolutionSets: number,
    err?: any
  ): Result {
    let diff = null;
    if (err instanceof AssertionError) {
      let { actual, expected } = <any>err; // Types unclear
      if (actual !== expected) {
        diff = { actual, expected };
      }
    }
    return {
      base: base.name,
      file: scenario.file || scenario.name,
      scenario: scenario.name,
      gasUsed: numSolutionSets > 0 ? totalGas / numSolutionSets : 0,
      numSolutionSets,
      elapsed: Date.now() - startTime,
      error: err || null,
      trace: err && err.stack ? err.stack : err,
      diff,
      skipped: numSolutionSets === 0, // empty constraint solution space, the property never ran
    };
  }
}


async function retry(fn: () => Promise<void>, retries: number = 10, timeLimit?: number, wait: number = 250): Promise<void> {
  try {
    return await asyncCallWithTimeout(fn(), timeLimit);
  } catch (e) {
    if (retries === 0) throw e;
    if (e.reason !== 'could not detect network')
      throw e;

    console.warn(`Retrying in ${wait}ms...`);

    await new Promise(ok => setTimeout(ok, wait));
    return retry(fn, retries - 1, timeLimit, wait >= 10000 ? 10000 : wait * 2);
  }
}

async function asyncCallWithTimeout<T>(asyncPromise: Promise<T>, timeLimit: number = 5000_000): Promise<T> {
  let timeoutHandle: string | number | NodeJS.Timeout;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error('Async call timeout limit reached')),
      timeLimit
    );
  });

  return Promise.race([asyncPromise, timeoutPromise]).then(result => {
    clearTimeout(timeoutHandle);
    return result;
  });
}

export async function runScenarios(bases: ForkSpec[], glob: string = 'scenario/**.ts', output?: string) {
  const loader = await Loader.load(glob);
  const [runningScenarios, skippedScenarios] = loader.splitScenarios();

  const startTime = Date.now();
  const results: Result[] = [];

  for (const base of bases) {
    let runner: Runner;
    await retry(async () => {
      const world = new World(base);
      await world.initialize(base);
      const dm = world.deploymentManager;
      await dm.loadContractsFromExistingCache();
      const delta = await dm.runDeployScript({ allMissing: true });
      console.log(`[${base.name}] Deployed ${dm.counter} contracts, spent ${dm.spent} to initialize world 🗺`);
      console.log(`[${base.name}]\n${dm.diffDelta(delta)}`);

      if (world.auxiliaryDeploymentManager) {
        await world.auxiliaryDeploymentManager.spider();
      }
      runner = new Runner(base, world);
    });

    // NB: contexts are (still) a bit awkward
    //  they prob dont even really need to get passed through here currently
    //  and story around context and world is weird
    for await (const context of runner.applyStaticConstraints(loader.env())) {
      for (const scenario of skippedScenarios) {
        results.push({
          base: base.name,
          file: scenario.file || scenario.name,
          scenario: scenario.name,
          elapsed: undefined,
          error: undefined,
          skipped: true,
        });
      }

      for (const scenario of runningScenarios) {
        console.log(`[${base.name}] Running ${scenario.name} ...`);
        try {
          const result = await runner.run(scenario, context), N = result.numSolutionSets;
          if (N) {
            console.log(`[${base.name}] ... ran ${scenario.name}`);
            console.log(`[${base.name}]  ⛽ consumed ${result.gasUsed} gas on average over ${pluralize(N, 'solution', 'solutions')}`);
          } else {
            console.log(`[${base.name}]   ∅ for ${scenario.name}, has empty constraint solution space`);
          }
          results.push(result);
        } catch (e) {
          console.error('Encountered worker error', e);
        }
      }
    }
  }

  const formatConfig: FormatConfig | undefined = output ? { console: {}, json: { output } } : undefined;
  await showReport(results, startTime, Date.now(), formatConfig);
}
