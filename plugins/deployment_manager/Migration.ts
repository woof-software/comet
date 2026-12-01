import { DeploymentManager } from './DeploymentManager';
import { FileSpec } from './Cache';
import type { ContractTransaction } from 'ethers';

export interface Actions<T> {
  prepare: (dm: DeploymentManager, govDm: DeploymentManager) => Promise<T>;
  enact: (dm: DeploymentManager, govDm: DeploymentManager, t: T) => Promise<void | ContractTransaction>;
  proposal?: { destinationActions: number[] };
  /** @deprecated Historical migration metadata. Runtime status comes from migrations.json. */
  enacted?: (dm: DeploymentManager, govDm: DeploymentManager) => Promise<boolean>;
  verify?: (dm: DeploymentManager, govDm: DeploymentManager, preMigrationBlockNumber: number) => Promise<void>;
}

export class Migration<T> {
  name: string;
  actions: Actions<T>;

  constructor(name: string, actions: Actions<T>) {
    this.name = name;
    this.actions = actions;
  }
}

export async function loadMigration(path: string): Promise<Migration<any>> {
  const { default: thing } = await import(path);
  if (!(thing instanceof Migration))
    throw new Error(`Does not export a valid default Migration`);
  return thing;
}

export function migration<T>(name: string, actions: Actions<T>) {
  return new Migration(name, actions);
}

export function getArtifactSpec<T>(migration: Migration<T>): FileSpec {
  return { rel: ['artifacts', `${migration.name}.json`] };
}
