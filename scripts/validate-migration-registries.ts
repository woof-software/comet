import glob from 'fast-glob';
import { resolve } from 'path';
import { readMigrationRegistry } from '../plugins/deployment_manager/MigrationRegistry';

async function main() {
  const root = resolve(__dirname, '..');
  const files = await glob('deployments/*/*/migrations.json', { cwd: root });
  for (const file of files.sort()) {
    await readMigrationRegistry(resolve(root, file));
  }
  console.log(`Validated migration registries: ${files.length}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
