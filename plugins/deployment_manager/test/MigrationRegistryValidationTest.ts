import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { validateMigrationRegistries } from '../../../scripts/validate-migration-registries';

describe('Migration registry pull request validation', () => {
  const deployment = 'deployments/mainnet/usdc';
  let root: string;

  function git(...args: string[]) {
    execFileSync('git', args, { cwd: root });
  }

  function commit(message: string) {
    git('add', '.');
    git('-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
  }

  async function writeRegistry(migrations: object) {
    await writeFile(join(root, deployment, 'migrations.json'), JSON.stringify({ version: 1, migrations }));
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'comet-migration-pr-'));
    await mkdir(join(root, deployment, 'migrations'), { recursive: true });
    await writeFile(join(root, deployment, 'migrations', 'historical.ts'), 'export default 0;');
    git('init', '-q');
    commit('Base');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('requires a pending entry for the new script in the same deployment', async () => {
    const name = 'new_migration';
    await writeFile(join(root, deployment, 'migrations', `${name}.ts`), 'export default 1;');
    git('add', '.');

    await assert.rejects(() => validateMigrationRegistries(root, 'HEAD'), /new_migration\.ts:.*found no entry/);
    await writeRegistry({ [name]: { status: 'needs-review' } });
    await assert.rejects(() => validateMigrationRegistries(root, 'HEAD'), /found needs-review/);
    await writeRegistry({ [name]: { status: 'pending' } });
    assert.equal(await validateMigrationRegistries(root, 'HEAD'), 1);
  });

  it('permits editing an existing script without backfilling it first', async () => {
    await writeFile(join(root, deployment, 'migrations', 'historical.ts'), 'export default 2;');
    assert.equal(await validateMigrationRegistries(root, 'HEAD'), 0);
  });

  it('only permits deleting an existing registry once its scripts are gone', async () => {
    await writeRegistry({ historical: { status: 'pending' } });
    commit('Add registry');
    await rm(join(root, deployment, 'migrations.json'));
    await assert.rejects(() => validateMigrationRegistries(root, 'HEAD'), /restore the registry/);
    await rm(join(root, deployment, 'migrations', 'historical.ts'));
    assert.equal(await validateMigrationRegistries(root, 'HEAD'), 0);
  });
});
