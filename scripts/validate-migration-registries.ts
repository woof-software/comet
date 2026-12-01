import { execFileSync } from 'child_process';
import glob from 'fast-glob';
import { posix, resolve } from 'path';
import { MigrationRegistryEntry, readMigrationRegistry } from '../plugins/deployment_manager/MigrationRegistry';

export async function validateMigrationRegistries(root: string, baseRef?: string): Promise<number> {
  const files = await glob('deployments/*/*/migrations.json', { cwd: root });
  const registries = new Map<string, ReadonlyMap<string, MigrationRegistryEntry>>();
  for (const file of files.sort()) {
    registries.set(file, await readMigrationRegistry(resolve(root, file)));
  }

  if (baseRef) {
    const options = { cwd: root, encoding: 'utf8' as const };
    const base = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`], options).trim();
    const gitDiff = (flags: string[], pattern: string) =>
      execFileSync('git', ['diff', '--name-only', '-z', ...flags, base, '--', pattern], options)
        .split('\0').filter(Boolean);

    const added = gitDiff(['--find-renames', '--diff-filter=A'], ':(glob)deployments/*/*/migrations/*.ts');
    const removed = gitDiff(['--no-renames', '--diff-filter=D'], ':(glob)deployments/*/*/migrations.json');
    const errors: string[] = [];

    for (const migration of added) {
      const registry = posix.join(posix.dirname(posix.dirname(migration)), 'migrations.json');
      const name = posix.basename(migration, '.ts');
      const status = registries.get(registry)?.get(name)?.status;
      if (status !== 'pending') {
        errors.push(`${migration}: add "${name}": { "status": "pending" } to ${registry} (found ${status ?? 'no entry'}).`);
      }
    }

    for (const registry of removed) {
      const scripts = await glob('migrations/*.ts', { cwd: resolve(root, posix.dirname(registry)) });
      if (scripts.length) {
        errors.push(`${registry}: restore the registry while migration scripts remain in this deployment.`);
      }
    }

    if (errors.length) throw new Error(errors.join('\n'));
  }

  return registries.size;
}

if (require.main === module) {
  validateMigrationRegistries(resolve(__dirname, '..'), process.env.MIGRATION_REGISTRY_BASE_REF)
    .then(count => console.log(`Validated migration registries: ${count}`))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
