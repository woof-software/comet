import '../../plugins/scenario/type-extensions';
import config, { networkConfigs } from '../../hardhat.config';
import { getSharedForkBlocks } from '../../plugins/scenario/utils/forkBlock';

function resolveBases(all: string[], inputBases: string, inputNetwork: string): string[] {
  if (inputBases) {
    return inputBases.split(',').map((name) => name.trim());
  }
  if (!inputNetwork || inputNetwork === 'all') {
    return all;
  }
  return all.filter((name) => name === inputNetwork || name.startsWith(`${inputNetwork}-`));
}

function groupBy(names: string[], keyOf: (name: string) => string): { name: string, bases: string }[] {
  const groups = new Map<string, string[]>();
  for (const name of names) {
    const key = keyOf(name);
    const group = groups.get(key) ?? [];
    group.push(name);
    groups.set(key, group);
  }
  return [...groups.entries()].map(([name, groupBases]) => ({ name, bases: groupBases.join(',') }));
}

async function main() {
  const allBases = config.scenario.bases;
  const all = allBases.map((base) => base.name);
  const networkMap: Record<string, string> = {};
  for (const base of allBases) {
    networkMap[base.name] = base.network;
  }

  const bases = resolveBases(all, process.env.INPUT_BASES ?? '', process.env.INPUT_NETWORK ?? '');

  const runNetworkGroups = groupBy(bases, (name) => networkMap[name]);
  const runBaseGroups = groupBy(bases, (name) => name);

  // Picked once here, so that every job forks a network at the same block. mainnet is always included, as the
  // auxiliary base of every L2.
  const networks = new Set(['mainnet', ...bases.map((name) => networkMap[name])]);
  const forkBlocks = await getSharedForkBlocks(networkConfigs.filter((c) => networks.has(c.network)));

  process.stdout.write(JSON.stringify({
    bases,
    run_network_groups: runNetworkGroups,
    run_base_groups: runBaseGroups,
    fork_blocks: forkBlocks,
  }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
