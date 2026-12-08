import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { basename, join } from 'path';
import { providers, utils } from 'ethers';
import hre from 'hardhat';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici';
import { DeploymentManager } from '../DeploymentManager';
import type { MigrationAttempt } from '../MigrationJournal';
import { readMigrationRegistry } from '../MigrationRegistry';

const name = 'test_migration';
const governor = '0x0000000000000000000000000000000000000001';
const proposer = '0x0000000000000000000000000000000000000002';
const hash = utils.hexZeroPad('0x01', 32);
const startedAt = '2026-12-01T00:00:00Z';
const governorAbi = new utils.Interface([
  'event ProposalCreated(uint256 proposalId,address proposer,address[] targets,uint256[] values,string[] signatures,bytes[] calldatas,uint256 startBlock,uint256 endBlock,string description)',
]);

describe('Migration journal recovery', () => {
  async function checkRecovery(
    task: string, route: 'recorded' | 'linked' | 'unavailable' | 'wrong-proposer',
  ) {
    const network = hre.network.name;
    const directory = await mkdtemp(join(process.cwd(), 'deployments', network, 'test-recovery-'));
    const deployment = basename(directory);
    const registryFile = join(directory, 'migrations.json');
    const onchainProposer = route === 'wrong-proposer' ? governor : proposer;
    const attempt: MigrationAttempt = {
      governanceChainId: (await hre.ethers.provider.getNetwork()).chainId,
      governor, startedAt, expectedDestinationActions: [],
      ...(route === 'recorded' ? { transactionHash: hash } : { proposalSigner: proposer }),
    };

    const [{ provider }] = await hre.ethers.getSigners();
    assert.ok(provider);
    const getReceipt = provider.getTransactionReceipt;
    const dispatcher = getGlobalDispatcher();
    const mock = new MockAgent();
    mock.disableNetConnect();
    const github = mock.get('https://api.github.com');
    const journalFile = `/repos/fixture/comet/contents/migration-attempts/${network}/${deployment}/${name}.json`;
    const config = {
      DEPLOYMENT_JOURNAL_REPOSITORY: 'fixture/comet',
      DEPLOYMENT_JOURNAL_REF: 'test-journal',
      DEPLOYMENT_JOURNAL_TOKEN: 'test-token',
    };
    const previousEnv = Object.entries(config).map(([key]) => [key, process.env[key]] as const);
    const recovery = DeploymentManager.prototype as DeploymentManager & {
      trackMigrationProposal?: (operation?: string) => void;
      recordedMigrationProposal?: (operation: string, signerAddress: string) => Promise<string | undefined>;
    };
    const previousTrack = recovery.trackMigrationProposal;
    const previousLookup = recovery.recordedMigrationProposal;
    let lookups = 0;
    let receiptReads = 0;

    try {
      Object.assign(process.env, config);
      setGlobalDispatcher(mock);
      hre.config.scenario.bases.push({ network, deployment, name: deployment });
      await mkdir(join(directory, 'migrations'));
      await writeFile(registryFile, JSON.stringify({ version: 1, migrations: { [name]: { status: 'pending' } } }));
      await writeFile(join(directory, 'migrations', `${name}.ts`), `
        import { migration } from '../../../../plugins/deployment_manager/Migration';
        export default migration('${name}', {
          proposal: { destinationActions: [] },
          prepare: async () => { throw new Error('Recovery must not prepare'); },
          enact: async () => { throw new Error('Recovery must not resubmit'); },
        });
      `);

      if (route === 'linked' || route === 'wrong-proposer') {
        recovery.trackMigrationProposal = () => { throw new Error('Recovery must not start a submission'); };
        recovery.recordedMigrationProposal = async (operation, signerAddress) => {
          assert.deepEqual(JSON.parse(operation), ['migration-proposal', network, deployment, name, startedAt]);
          assert.equal(signerAddress, proposer);
          lookups++;
          return hash;
        };
      }
      provider.getTransactionReceipt = async transactionHash => {
        assert.equal(await transactionHash, hash);
        receiptReads++;
        const log = governorAbi.encodeEventLog(governorAbi.getEvent('ProposalCreated'), [
          123, onchainProposer, [], [], [], [], 1, 2, 'Fixture proposal',
        ]);
        return { status: 1, transactionHash: hash, logs: [{ address: governor, ...log }] } as providers.TransactionReceipt;
      };
      github.intercept({ method: 'GET', path: `${journalFile}?ref=test-journal` }).reply(200, {
        encoding: 'base64', content: Buffer.from(JSON.stringify(attempt)).toString('base64'), sha: 'original-sha',
      });
      if (route === 'linked') {
        github.intercept({ method: 'PUT', path: journalFile, body: body => {
          const update = JSON.parse(body);
          assert.equal(update.sha, 'original-sha');
          assert.deepEqual(JSON.parse(Buffer.from(update.content, 'base64').toString('utf8')), { ...attempt, transactionHash: hash });
          return true;
        } }).reply(200, { content: { sha: 'updated-sha' } });
      }

      const run = () => hre.run(task, { deployment, migration: name, enact: true });
      if (route === 'unavailable') {
        await assert.rejects(run, /Unresolved submission attempt/);
        assert.equal(receiptReads, 0);
      } else if (route === 'wrong-proposer') {
        await assert.rejects(run, /created by a different signer/);
        assert.equal(receiptReads, 1);
      } else {
        await run();
        assert.equal(receiptReads, 1);
      }

      const entry = (await readMigrationRegistry(registryFile)).get(name);
      if (route === 'linked' || route === 'recorded') {
        assert.equal(entry?.status, 'proposed');
        assert.equal(entry?.proposalId, '123');
        assert.equal(entry?.proposeTx, hash);
      } else {
        assert.equal(entry?.status, 'pending');
      }
      assert.equal(lookups, route === 'linked' || route === 'wrong-proposer' ? 1 : 0);
      mock.assertNoPendingInterceptors();
    } finally {
      provider.getTransactionReceipt = getReceipt;
      if (previousTrack) recovery.trackMigrationProposal = previousTrack;
      else delete recovery.trackMigrationProposal;
      if (previousLookup) recovery.recordedMigrationProposal = previousLookup;
      else delete recovery.recordedMigrationProposal;
      hre.config.scenario.bases = hre.config.scenario.bases.filter(base => base.name !== deployment);
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      setGlobalDispatcher(dispatcher);
      await mock.close();
      await rm(directory, { recursive: true, force: true });
    }
  }

  for (const task of ['migrate', 'deploy_and_migrate']) {
    it(`${task} fills in the missing hash from the transaction journal`, async () => checkRecovery(task, 'linked'));
  }

  it('recovers a hash already saved in the migration journal', async () => checkRecovery('migrate', 'recorded'));
  it('stops without resubmitting when the transaction journal is unavailable', async () => checkRecovery('migrate', 'unavailable'));
  it('rejects a recovered proposal from a different signer', async () => checkRecovery('migrate', 'wrong-proposer'));
});
