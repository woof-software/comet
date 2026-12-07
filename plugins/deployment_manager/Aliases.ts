import { Address, Alias } from './Types';
import { Cache } from './Cache';

export type Aliases = Map<Alias, Address>;
export type InvertedAliases = Map<Address, Alias[]>;

// File to store aliases in, e.g. `$pwd/deployments/deployment/aliases.json`
let aliasesSpec = { rel: 'aliases.json' };

// Read aliases
export async function getAliases(cache: Cache, fromDisk = false): Promise<Aliases> {
  return await cache.readMap<Address>(aliasesSpec, fromDisk);
}

// Stores aliases
export async function storeAliases(cache: Cache, aliases: Aliases, beforeCrawl: Aliases) {
  await cache.updateMap<Address>(aliasesSpec, current => {
    // A crawl only sees its own roots. Keep aliases from other deploys and
    // prefer writes made after this crawl started.
    for (const [alias, address] of aliases) {
      if (current.get(alias) === beforeCrawl.get(alias)) current.set(alias, address);
    }
  });
}

export async function putAlias(cache: Cache, alias: Alias, address: Address) {
  await cache.updateMap<Address>(aliasesSpec, aliases => { aliases.set(alias, address); });
}

// Returns an inverted alias map where you can look up a list of aliases from an address
export async function getInvertedAliases(cache: Cache): Promise<InvertedAliases> {
  let aliases = await getAliases(cache);
  let inverted = new Map();
  for (let [alias, address] of aliases.entries()) {
    let addressLower = address.toLowerCase();
    let previous = inverted.get(addressLower) ?? [];
    inverted.set(addressLower, [...previous, alias]);
  }
  return inverted;
}
