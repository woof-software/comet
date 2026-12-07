import { ethers } from 'ethers';

/*
How many blocks behind the chain head each network is forked.

Hardhat (EDR) caches the state it downloads only for blocks it considers safe from reorgs: 32 blocks behind
the head on mainnet, 128 on every other chain we use (`safe_block_depth` in EDR's reorg.rs). Forking any
closer re-downloads the same state on every snapshot revert, which makes scenarios several times slower.
Forking further back only makes the state (prices, balances, open proposals) older. So each value is that
cutoff plus a small margin for RPC nodes that lag behind each other.
*/
export const FORK_BLOCK_ROLLBACK: Record<string, number> = {
  mainnet: 36,   // 32 + 4,   12s blocks:  ~7 min old
  polygon: 140,  // 128 + 12, 1.5s blocks: ~3.5 min old
  optimism: 140, // 128 + 12, 2s blocks:   ~4.5 min old
  mantle: 140,   // 128 + 12, 2s blocks:   ~4.5 min old
  scroll: 140,   // 128 + 12, 2s blocks:   ~4.5 min old
  unichain: 140, // 128 + 12, 1s blocks:   ~2.5 min old
  linea: 132,    // 128 + 4,  ~6s blocks:  ~13 min old
  base: 160,     // 128 + 32, 0.2s blocks: ~30 sec old
  arbitrum: 160, // 128 + 32, 0.25s blocks: ~40 sec old
  ronin: 1,      // not raised: unverified that its RPC serves state older than the last 128 blocks
};

const DEFAULT_ROLLBACK = 140;

// Networks forked at the head, whose RPC may not serve the block for long enough to share it
const UNSHARED_NETWORKS = ['ronin'];

// JSON object of network -> block number. Makes separate processes (multistream, CI jobs) fork the same
// blocks, so that they can reuse each other's cache/hardhat-network-fork.
export const FORK_BLOCKS_ENV = 'SCENARIO_FORK_BLOCKS';

const forkBlocks = new Map<string, Promise<number>>();

async function getBlockNumberWithRetry(url: string): Promise<number> {
  const maxAttempts = 5;
  const retryDelayMs = 5000;
  const requestTimeoutMs = 10000;
  const provider = new ethers.providers.JsonRpcProvider(url);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let timeout: NodeJS.Timeout;
    try {
      return await Promise.race([
        provider.getBlockNumber(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`Timed out fetching block number after ${requestTimeoutMs / 1000}s`)), requestTimeoutMs);
        }),
      ]);
    } catch (error) {
      if (attempt === maxAttempts) {
        throw error;
      }

      console.warn(`Failed to fetch block number (attempt ${attempt}/${maxAttempts}). Retrying in ${retryDelayMs / 1000}s...`);
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    } finally {
      clearTimeout(timeout);
    }
  }

  throw new Error('Failed to fetch block number after retries.');
}

async function getLatestForkBlock(network: string, url: string): Promise<number> {
  return await getBlockNumberWithRetry(url) - (FORK_BLOCK_ROLLBACK[network] ?? DEFAULT_ROLLBACK);
}

/**
 * Returns the block to fork a network at. Every fork of a network within a run gets the same block.
 * @param network DeploymentManager network name
 * @param url RPC URL of the network
 * @returns The block pinned in SCENARIO_FORK_BLOCKS, or else one picked relative to the current head
 */
export async function getForkBlock(network: string, url: string): Promise<number> {
  const pinned: Record<string, number> = JSON.parse(process.env[FORK_BLOCKS_ENV] || '{}');
  if (pinned[network]) return pinned[network];
  if (UNSHARED_NETWORKS.includes(network)) return getLatestForkBlock(network, url);

  if (!forkBlocks.has(network)) {
    const forkBlock = getLatestForkBlock(network, url);
    // don't hold on to a failure, so the caller can retry
    forkBlock.catch(() => forkBlocks.delete(network));
    forkBlocks.set(network, forkBlock);
  }
  return forkBlocks.get(network);
}

/**
 * Picks the fork block of several networks, to be passed to other processes through SCENARIO_FORK_BLOCKS.
 * A network whose RPC can't be reached is left out: whoever forks it will pick its own block.
 * @param networks Networks with their RPC URLs
 * @returns Fork block by network name
 */
export async function getSharedForkBlocks(networks: { network: string, url?: string }[]): Promise<Record<string, number>> {
  // urls come from env vars, so the ones that aren't set don't look like urls
  const shared = networks.filter(({ network, url }) => !UNSHARED_NETWORKS.includes(network) && /^https?:/.test(url));
  const results = await Promise.allSettled(shared.map(({ network, url }) => getForkBlock(network, url)));

  const blocks: Record<string, number> = {};
  for (const [i, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      blocks[shared[i].network] = result.value;
    } else {
      console.warn(`Could not pick a shared fork block for ${shared[i].network}`);
    }
  }
  return blocks;
}
