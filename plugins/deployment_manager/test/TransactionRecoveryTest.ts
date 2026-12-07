import assert from 'assert';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import hre from 'hardhat';
import { constants, providers, utils } from 'ethers';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici';
import { DeploymentManager } from '../DeploymentManager';
import { githubTransactionJournal, localTransactionJournal, memoryTransactionJournal } from '../TransactionJournal';
import { sendTx } from '../SendTransaction';
import { storeBuildFile } from '../ContractMap';
import { getRoots } from '../Roots';
import { faucetTokenBuildFile, tokenArgs } from './DeployHelpers';
import { World } from '../../scenario/World';

describe('Transaction recovery', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'comet-transaction-recovery-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function manager() {
    const dm = new DeploymentManager('hardhat', 'recovery-test', hre, {
      baseDir: path.join(directory, 'deployments'),
      writeCacheToDisk: true,
      transactionJournal: localTransactionJournal(path.join(directory, 'journal')),
    });
    dm.contractsCache = new Map();
    return dm;
  }

  it('keeps EIP-712 signing and reuses the on-chain nonce after a scenario revert', async () => {
    const world = new World({ name: 'recovery-test', network: 'hardhat', deployment: 'recovery-test' });
    const dm = new DeploymentManager('hardhat', 'recovery-test', hre);
    dm.contractsCache = new Map();
    world.deploymentManager = dm;
    const [signer, recipient] = await dm.getSigners();
    const provider = hre.ethers.provider;
    const domain = { name: 'Comet test', version: '1', chainId: (await provider.getNetwork()).chainId };
    const types = { Note: [{ name: 'account', type: 'address' }] };
    const message = { account: signer.address };
    const signature = await signer._signTypedData(domain, types, message);
    assert.strictEqual(utils.verifyTypedData(domain, types, message, signature), signer.address);

    const originalNonce = await signer.getTransactionCount('pending');
    const cleanupSnapshot = await provider.send('evm_snapshot', []);
    try {
      const snapshot = await world._snapshot();
      const contract = await world.deploymentManager.deploy('testToken', 'test/FaucetToken.sol', tokenArgs);
      assert.strictEqual(contract.deployTransaction.nonce, originalNonce);
      assert.strictEqual((await signer.sendTransaction({ to: recipient.address, value: 1 })).nonce, originalNonce + 1);
      await world._revert(snapshot);

      const rerun = await world.deploymentManager.deploy('testToken', 'test/FaucetToken.sol', tokenArgs);
      assert.strictEqual(rerun.address, contract.address);
      assert.strictEqual(rerun.deployTransaction.nonce, originalNonce);
      assert.strictEqual((await signer.sendTransaction({ to: recipient.address, value: 2 })).nonce, originalNonce + 1);
    } finally {
      await provider.send('evm_revert', [cleanupSnapshot]);
    }
  });

  it('serializes sends across managers and continues after a failed send', async () => {
    const first = await manager().getSigner();
    const second = await manager().getSigner();
    const nonce = await first.getTransactionCount('pending');
    const [, recipient] = await hre.ethers.getSigners();
    const [failed, sentFirst, sentSecond] = await Promise.allSettled([
      first.sendTransaction({ to: recipient.address, gasLimit: 1 }),
      first.sendTransaction({ to: recipient.address, value: 1 }),
      second.sendTransaction({ to: recipient.address, value: 2 }),
    ]);

    assert.strictEqual(failed.status, 'rejected');
    assert(sentFirst.status === 'fulfilled' && sentSecond.status === 'fulfilled');
    assert.deepStrictEqual([sentFirst.value.nonce, sentSecond.value.nonce], [nonce, nonce + 1]);
  });

  it('runs a historical migration callback once and surfaces its original error', async () => {
    const failure = new Error('RPC response was lost');
    let attempts = 0;
    await assert.rejects(manager().retry(async () => {
      attempts++;
      throw failure;
    }, 7, 1, 1), error => error === failure);
    assert.strictEqual(attempts, 1);
  });

  for (const kind of ['artifact', 'clone'] as const) {
    it(`recovers the ${kind} deployment after alias recording fails`, async () => {
      const first = manager();
      const signer = await first.getSigner();
      const nonce = await signer.getTransactionCount();
      const expected = utils.getContractAddress({ from: signer.address, nonce });
      const source = '0x0000000000000000000000000000000000000001';
      await storeBuildFile(first.cache, 'mainnet', source, faucetTokenBuildFile);
      const deploy = (dm: DeploymentManager, force = false) => kind === 'artifact'
        ? dm.deploy('testToken', 'test/FaucetToken.sol', tokenArgs, force)
        : dm.clone('testToken', source, tokenArgs, 'mainnet', force);
      const diskError = new Error('alias write failed');
      first.putAlias = async () => { throw diskError; };

      await assert.rejects(deploy(first), error => error === diskError);

      const fresh = manager();
      assert.strictEqual((await deploy(fresh)).address, expected);
      assert.strictEqual(await fresh.readAlias('hardhat', 'recovery-test', 'testToken'), expected);
      assert.strictEqual(await signer.getTransactionCount(), nonce + 1);
      assert.notStrictEqual((await deploy(fresh, true)).address, expected);
      assert.strictEqual(await signer.getTransactionCount(), nonce + 2);
    });
  }

  it('recovers a remote-signed transaction when the send response was lost', async () => {
    const first = manager();
    const signer = await first.getSigner();
    const nonce = await signer.getTransactionCount();
    const expected = utils.getContractAddress({ from: signer.address, nonce });
    const provider = signer.provider as providers.JsonRpcProvider;
    const send = provider.send;
    const rpcError = new Error('RPC response was lost');
    provider.send = async (method, params) => {
      const result = await send.call(provider, method, params);
      if (method === 'eth_sendTransaction') throw rpcError;
      return result;
    };

    try {
      await assert.rejects(first.deploy('testToken', 'test/FaucetToken.sol', tokenArgs), error => error === rpcError);
    } finally {
      provider.send = send;
    }

    const recovered = await manager().deploy('testToken', 'test/FaucetToken.sol', tokenArgs);
    assert.strictEqual(recovered.address, expected);
    assert.strictEqual(await signer.getTransactionCount(), nonce + 1);
  });

  it('saves the remote hash before reading the transaction and recovers it after an RPC error', async () => {
    const [signer, recipient] = await hre.ethers.getSigners();
    const provider = signer.provider as providers.JsonRpcProvider;
    const send = provider.send;
    const getTransaction = provider.getTransaction;
    const journal = localTransactionJournal(path.join(directory, 'journal'));
    const submit = () => sendTx(signer, journal, 'remote', { to: recipient.address, value: 1 });
    const journalKey = `${(await provider.getNetwork()).chainId}-${signer.address.toLowerCase()}`;
    const failure = new Error('RPC transaction lookup failed');
    let broadcasts = 0;
    let sentHash: string | undefined;
    provider.send = async (method, params) => {
      const result = await send.call(provider, method, params);
      if (method === 'eth_sendTransaction') {
        broadcasts++;
        sentHash = result;
      }
      return result;
    };

    try {
      provider.getTransaction = async hash => {
        assert.ok(sentHash, 'Expected a hash from eth_sendTransaction before lookup');
        const { value } = await journal.read(journalKey);
        assert.strictEqual(await hash, sentHash);
        assert.strictEqual(value.attempts[utils.id('remote')].hash, sentHash);
        throw failure;
      };
      await assert.rejects(submit(), error => error === failure);
      assert.ok(sentHash, 'Expected a hash for recovery');
      provider.getTransaction = getTransaction;
      assert.strictEqual((await submit()).hash, sentHash);
      assert.strictEqual(broadcasts, 1);
    } finally {
      provider.getTransaction = getTransaction;
      provider.send = send;
    }
  });

  it('releases the reserved nonce when the remote signer declines the transaction', async () => {
    const [signer, recipient] = await hre.ethers.getSigners();
    const provider = signer.provider as providers.JsonRpcProvider;
    const send = provider.send;
    const journal = localTransactionJournal(path.join(directory, 'journal'));
    const nonce = await signer.getTransactionCount('pending');
    const submit = () => sendTx(signer, journal, 'declined', { to: recipient.address, value: 1 });
    const rejected = Object.assign(new Error('User rejected the signature'), { code: 4001 });

    provider.send = (method, params) => method === 'eth_sendTransaction'
      ? Promise.reject(rejected)
      : send.call(provider, method, params);
    try {
      await assert.rejects(submit(), error => error === rejected);
      assert.strictEqual(await signer.getTransactionCount('pending'), nonce);
    } finally {
      provider.send = send;
    }

    assert.strictEqual((await submit()).nonce, nonce);
  });

  it('resumes a deployment when receipt waiting times out after the hash was saved', async () => {
    const first = manager();
    const signer = await first.getSigner();
    const provider = signer.provider;
    assert(provider);
    const nonce = await signer.getTransactionCount();
    const expected = utils.getContractAddress({ from: signer.address, nonce });
    const wait = provider.waitForTransaction;
    const error = new Error('RPC receipt timeout');
    provider.waitForTransaction = async () => { throw error; };

    try {
      await assert.rejects(first.deploy('testToken', 'test/FaucetToken.sol', tokenArgs), actual => actual === error);
    } finally {
      provider.waitForTransaction = wait;
    }

    const recovered = await manager().deploy('testToken', 'test/FaucetToken.sol', tokenArgs);
    assert.strictEqual(recovered.address, expected);
    assert.strictEqual(await signer.getTransactionCount(), nonce + 1);
  });

  it('sends zero transactions when the intent cannot be persisted', async () => {
    const [signer, recipient] = await hre.ethers.getSigners();
    const nonce = await signer.getTransactionCount();
    const journal = memoryTransactionJournal();
    const error = new Error('journal unavailable');
    journal.write = async () => { throw error; };
    await assert.rejects(sendTx(signer, journal, 'test', { to: recipient.address, value: 1 }), actual => actual === error);
    assert.strictEqual(await signer.getTransactionCount(), nonce);
  });

  it('stops for review when there is no evidence about the attempted send', async () => {
    const [signer, recipient] = await hre.ethers.getSigners();
    const journalPath = path.join(directory, 'journal');
    const nonce = await signer.getTransactionCount();
    const failure = new Error('send timed out');
    const provider = signer.provider as providers.JsonRpcProvider;
    const originalSend = provider.send;
    let attempts = 0;
    provider.send = async (method, params) => {
      if (method !== 'eth_sendTransaction') return originalSend.call(provider, method, params);
      attempts++;
      throw failure;
    };
    const send = () => sendTx(signer, localTransactionJournal(journalPath), 'test', { to: recipient.address, value: 1 });

    try {
      await assert.rejects(send(), actual => actual === failure);
      await assert.rejects(send(), /Unresolved transaction/);
      assert.strictEqual(attempts, 1);
      assert.strictEqual(await signer.getTransactionCount(), nonce);
    } finally {
      provider.send = originalSend;
    }
  });

  it('coordinates concurrent operations from the same signer', async () => {
    const [signer, recipient] = await hre.ethers.getSigners();
    const journalPath = path.join(directory, 'journal');
    const send = (label: string) => sendTx(signer, localTransactionJournal(journalPath), label, { to: recipient.address, value: 1 });
    const nonce = await signer.getTransactionCount();
    const [first, repeated, second] = await Promise.all([send('first'), send('first'), send('second')]);

    assert.strictEqual(first.hash, repeated.hash);
    assert.notStrictEqual(first.nonce, second.nonce);
    assert.strictEqual(await signer.getTransactionCount(), nonce + 2);
  });

  it('stores both aliases when different managers deploy in parallel', async () => {
    const [first, second] = await Promise.all([
      manager().deploy('first', 'test/FaucetToken.sol', tokenArgs),
      manager().deploy('second', 'test/FaucetToken.sol', tokenArgs),
    ]);
    await Promise.all([manager().spider({ first }), manager().spider({ second })]);
    const fresh = manager();
    assert.notStrictEqual(first.deployTransaction.nonce, second.deployTransaction.nonce);
    assert.strictEqual(await fresh.readAlias('hardhat', 'recovery-test', 'first'), first.address);
    assert.strictEqual(await fresh.readAlias('hardhat', 'recovery-test', 'second'), second.address);
    assert.deepStrictEqual(await getRoots(fresh.cache), new Map([
      ['first', first.address], ['second', second.address],
    ]));
  });

  it('uses the saved file revision for writes to the shared journal branch', async () => {
    const originalDispatcher = getGlobalDispatcher();
    const mock = new MockAgent();
    mock.disableNetConnect();
    setGlobalDispatcher(mock);

    try {
      const journal = githubTransactionJournal('fixture/comet', 'journal', 'fixture-token');
      const key = `1-${constants.AddressZero}`;
      const file = `/repos/fixture/comet/contents/transaction-attempts/${key}.json`;
      const value = { attempts: {} };
      const content = Buffer.from(JSON.stringify(value)).toString('base64');
      const github = mock.get('https://api.github.com');
      github.intercept({ path: `${file}?ref=journal`, method: 'GET' })
        .reply(200, { sha: 'saved-revision', encoding: 'base64', content });
      github.intercept({
        path: file, method: 'PUT', body: raw => {
          const body = JSON.parse(String(raw));
          return body.branch === 'journal' && body.sha === 'saved-revision' && body.content === content;
        },
      }).reply(409);

      const snapshot = await journal.read(key);
      assert.deepStrictEqual(snapshot.value, value);
      assert.strictEqual(await journal.write(key, snapshot.value, snapshot.revision), false);
      mock.assertNoPendingInterceptors();
    } finally {
      setGlobalDispatcher(originalDispatcher);
      await mock.close();
    }
  });

  it('returns the original proposal transaction across manager restarts', async () => {
    const [signer, target] = await hre.ethers.getSigners();
    const governor = await (await hre.ethers.getContractFactory('GovernorSimple')).deploy();
    await (await governor.initialize(constants.AddressZero, [signer.address])).wait();
    const actions = [{ target: target.address, signature: '', calldata: '0x' }];
    const first = manager();
    const fresh = manager();
    (await first.contracts()).set('governor', governor);
    (await fresh.contracts()).set('governor', governor);

    const tx = await first.propose(actions, 'Recoverable proposal');
    const recovered = await fresh.propose(actions, 'Recoverable proposal');
    const receipt = await recovered.wait();

    assert.strictEqual(recovered.hash, tx.hash);
    assert.strictEqual(receipt.events?.filter(event => event.event === 'ProposalCreated').length, 1);
    assert.strictEqual((await governor.proposalCount()).toNumber(), 1);
    await assert.rejects(fresh.propose([{ ...actions[0], value: 1 }], 'Recoverable proposal'), /Transaction inputs changed/);

    const external = await governor.propose([target.address], [0], [''], ['0x'], 'Previously submitted proposal');
    await external.wait();
    assert.strictEqual((await first.propose(actions, 'Previously submitted proposal')).hash, external.hash);
    assert.strictEqual((await governor.proposalCount()).toNumber(), 2);
  });
});
