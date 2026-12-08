import { Alias, Address } from './Types';
import { Cache } from './Cache';

export type Roots = Map<Alias, Address>;

// File to store root information in, e.g. `$pwd/deployments/$network/$deployment/roots.json`
let rootsSpec = { rel: 'roots.json' };

// Reads root information for given deployment
export async function getRoots(cache: Cache, fromDisk = false): Promise<Roots> {
  return await cache.readMap<Address>(rootsSpec, fromDisk);
}

// Stores new roots for a given deployment in cache
export async function putRoots(cache: Cache, roots: Roots): Promise<Roots> {
  await cache.storeMap<Alias, Address>(rootsSpec, roots);
  return roots;
}

export async function mergeRoots(cache: Cache, roots: Roots) {
  await cache.updateMap<Address>(rootsSpec, current => {
    for (const [alias, address] of roots) current.set(alias, address);
  });
}
