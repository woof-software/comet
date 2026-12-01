import hre from 'hardhat';
import { expect } from 'chai';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { basename, join, resolve } from 'path';
import { getArtifactSpec, loadMigration, migration } from '../Migration';
import { DeploymentManager } from '../../deployment_manager/DeploymentManager';

describe('Migration', () => {
  it('test a simple migration', async () => {
    let x = [];
    let m = migration('test migration', {
      prepare: async (_deploymentManager, _govDm) => {
        x = [...x, 'step 1'];
        return 'step 2';
      },
      enact: async (_deploymentManager, _govDm, y) => {
        x = [...x, y];
      }
    });
    let dm = new DeploymentManager('test-network', 'test-deployment', hre);
    expect(m.name).to.eql('test migration');
    expect(x).to.eql([]);
    let v = await m.actions.prepare(dm, dm);
    expect(x).to.eql(['step 1']);
    await m.actions.enact(dm, dm, v);
    expect(x).to.eql(['step 1', 'step 2']);
  });

  it('loads a simple migration', async () => {
    const m = await loadMigration(`${__dirname}/migration.ts`);
    let dm = new DeploymentManager('test-network', 'test-market', hre);
    expect(m.name).to.eql('test migration');
    expect(await m.actions.prepare(dm, dm)).to.eql(['step 1']);
    expect(await m.actions.enact(dm, dm, [])).to.eql(undefined);
  });

  it('returns proper artifact file spec', async () => {
    let m = migration('test', {
      prepare: async () => null,
      enact: async () => { /* */ }
    });

    expect(getArtifactSpec(m)).to.eql({ rel: ['artifacts', 'test.json'] });
  });
});

describe('Migration enactment registry guard', () => {
  const name = 'test_migration';
  let directory: string | undefined;

  beforeEach(async () => {
    const networkDirectory = resolve(__dirname, '../../../deployments', hre.network.name);
    await mkdir(networkDirectory, { recursive: true });
    directory = await mkdtemp(join(networkDirectory, 'test-cutover-'));
  });

  afterEach(async () => {
    if (!directory) return;
    await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  for (const taskName of ['migrate', 'deploy_and_migrate']) {
    it(`${taskName} stops before loading unresolved or already submitted migrations`, async () => {
      assert.ok(directory);
      const deployment = basename(directory);
      const run = () => hre.run(taskName, { deployment, migration: name, enact: true });
      const registry = join(directory, 'migrations.json');

      await assert.rejects(run, /needs manual review before enact: no registry entry/);
      await writeFile(registry, JSON.stringify({ version: 1, migrations: { [name]: { status: 'needs-review' } } }));
      await assert.rejects(run, /needs manual review before enact: needs-review/);

      const submitted = {
        status: 'proposed', governanceChainId: 1, governor: '0x' + '1'.repeat(40),
        proposalId: '123', proposeTx: '0x' + '2'.repeat(64),
      };
      await writeFile(registry, JSON.stringify({ version: 1, migrations: { [name]: submitted } }));
      await run();
    });

    it(`${taskName} rejects a live enact without proposal tracking`, async () => {
      assert.ok(directory);
      const deployment = basename(directory);
      const migrationDirectory = join(directory, 'migrations');
      await mkdir(migrationDirectory);
      const fixture = resolve(__dirname, 'migration');
      await writeFile(join(migrationDirectory, `${name}.ts`), `export { default } from ${JSON.stringify(fixture)};\n`);
      await writeFile(join(directory, 'migrations.json'), JSON.stringify({
        version: 1, migrations: { [name]: { status: 'pending' } },
      }));

      await assert.rejects(
        () => hre.run(taskName, { deployment, migration: name, enact: true }),
        /needs valid proposal\.destinationActions before a live enact/,
      );
    });
  }
});
