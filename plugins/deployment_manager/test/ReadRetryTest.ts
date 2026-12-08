import assert from 'assert';
import hre from 'hardhat';
import { Loader } from '../../scenario/Loader';
import { runScenarios } from '../../scenario/Runner';
import { World } from '../../scenario/World';
import { DeploymentManager } from '../DeploymentManager';
import { isTransientReadError, withRetry, withTimeout } from '../Retry';

describe('Read retry', () => {
  it('uses a capped retry budget for rate limits, server errors and timeouts', async () => {
    const errors = [
      { response: { status: 429 } },
      { code: 'SERVER_ERROR', status: 503 },
      Object.assign(new Error('timeout'), { code: 'TIMEOUT' }),
    ];
    const delays: number[] = [];
    let attempts = 0;

    await assert.rejects(withRetry(async () => { throw errors[attempts++]; }, {
      retries: 2,
      baseDelayMs: 2,
      maxDelayMs: 2,
      onRetry: (_error, delay) => delays.push(delay),
    }), error => error === errors[2]);

    assert.strictEqual(attempts, 3);
    assert.strictEqual(delays.length, 2);
    assert(delays.every(delay => delay >= 1 && delay <= 2));
  });

  it('preserves permanent errors and recognizes nested transport failures', async () => {
    const error = Object.assign(new Error('invalid request'), { code: 'CALL_EXCEPTION', status: 503 });
    let attempts = 0;
    await assert.rejects(withRetry(async () => { attempts++; throw error; }), actual => actual === error);
    assert.strictEqual(attempts, 1);
    assert(!isTransientReadError({ code: 'NETWORK_ERROR', serverError: { status: 401 } }));
    assert(isTransientReadError({ code: 'SERVER_ERROR', serverError: { code: 'ECONNRESET' } }));
    assert(!isTransientReadError({ code: 'SERVER_ERROR', error: { code: -32602 } }));
  });

  it('clears the timeout after success and failure and signals an expired read', async () => {
    const signals: AbortSignal[] = [];
    assert.strictEqual(await withTimeout(async signal => { signals.push(signal); return 42; }, 5), 42);
    const failure = new Error('read failed');
    await assert.rejects(withTimeout(async signal => { signals.push(signal); throw failure; }, 5), error => error === failure);

    let aborted = false;
    await assert.rejects(withTimeout(signal => new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted by caller'));
      });
    }), 10), { code: 'TIMEOUT' });

    assert(aborted);
    assert(signals.every(signal => !signal.aborted));
  });

  it('does not replay scenario setup when a read fails after deployment starts', async () => {
    const error = Object.assign(new Error('could not detect network'), {
      code: 'NETWORK_ERROR', reason: 'could not detect network',
    });
    const initialize = World.prototype.initialize;
    const loader = Loader.instance;
    let deployAttempts = 0;
    const manager = new DeploymentManager('hardhat', 'test-deployment', hre);
    manager.loadContractsFromExistingCache = async () => undefined;
    manager.runDeployScript = async () => {
      deployAttempts++;
      throw error;
    };
    World.prototype.initialize = async function () {
      this.deploymentManager = manager;
    };

    try {
      Loader.instance = undefined;
      await assert.rejects(runScenarios([
        { name: 'test', network: 'hardhat', deployment: 'test-deployment' },
      ], '!**/*'), actual => actual === error);
      assert.strictEqual(deployAttempts, 1);
    } finally {
      Loader.instance = loader;
      World.prototype.initialize = initialize;
    }
  });
});
