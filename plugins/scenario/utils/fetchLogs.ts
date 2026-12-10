import { Contract, Event, EventFilter, ethers } from 'ethers';
import { HardhatRuntimeEnvironment } from 'hardhat/types';

const BLOCK_SPAN = 10_000; // most blocks our RPCs accept in one eth_getLogs
const MAX_CONCURRENT_REQUESTS = 5;

// How RPCs say that a range covers too many blocks, or has too many logs, for one request
const RANGE_TOO_BIG = /query returned more|block range|\d range|response size|response (is )?too (large|big)/i;

export interface ForkSource {
  provider: ethers.providers.StaticJsonRpcProvider;
  blockNumber: number;
}

const providers = new Map<string, ethers.providers.StaticJsonRpcProvider>();

/**
 * Returns the remote chain that `hre` is a fork of. Requests sent straight to it can run concurrently, while the
 * fork itself serves them one at a time. It only knows the chain up to `blockNumber`, not what happened on the fork.
 * @returns undefined if `hre` is not a fork
 */
export function getForkSource(hre: HardhatRuntimeEnvironment): ForkSource | undefined {
  const { config } = hre.network;
  if (!('forking' in config) || !config.forking?.enabled) return undefined;

  const { url, blockNumber } = config.forking;
  if (!url || blockNumber === undefined) return undefined;

  if (!providers.has(url)) providers.set(url, new ethers.providers.StaticJsonRpcProvider({ url, allowGzip: true }));
  return { provider: providers.get(url), blockNumber };
}

// Queries a range at once, or in halves (as often as needed) if it's too big for the RPC
async function queryRange(contract: Contract, filter: EventFilter, fromBlock: number, toBlock: number): Promise<Event[]> {
  try {
    return await contract.queryFilter(filter, fromBlock, toBlock);
  } catch (e) {
    if (fromBlock >= toBlock || !RANGE_TOO_BIG.test(e.message)) throw e;

    const midBlock = Math.floor((fromBlock + toBlock) / 2);
    return [
      ...await queryRange(contract, filter, fromBlock, midBlock),
      ...await queryRange(contract, filter, midBlock + 1, toBlock),
    ];
  }
}

/**
 * Fetches the logs of a contract, oldest first. On a fork, blocks from before the fork are queried on the remote
 * chain, several ranges at once; newer blocks exist only locally and are queried on the fork.
 * @param hre Environment `contract` lives in
 * @param contract Contract that emitted the logs
 * @param filter Event to look for
 * @param fromBlock First block, inclusive
 * @param toBlock Last block, inclusive
 */
export async function fetchLogs(
  hre: HardhatRuntimeEnvironment,
  contract: Contract,
  filter: EventFilter,
  fromBlock: number,
  toBlock: number
): Promise<Event[]> {
  const source = getForkSource(hre);
  const firstBlock = Math.max(fromBlock, 0);
  const lastRemoteBlock = source ? Math.min(toBlock, source.blockNumber) : firstBlock - 1;
  const firstLocalBlock = Math.max(firstBlock, lastRemoteBlock + 1);

  const ranges: [number, number][] = [];
  for (let from = firstBlock; from <= lastRemoteBlock; from += BLOCK_SPAN) {
    ranges.push([from, Math.min(from + BLOCK_SPAN - 1, lastRemoteBlock)]);
  }

  const logs: Event[] = [];
  for (let i = 0; i < ranges.length; i += MAX_CONCURRENT_REQUESTS) {
    const remoteContract = contract.connect(source.provider);
    const results = await Promise.all(
      ranges.slice(i, i + MAX_CONCURRENT_REQUESTS).map(([from, to]) => queryRange(remoteContract, filter, from, to))
    );
    logs.push(...results.flat());
  }

  if (firstLocalBlock <= toBlock) {
    logs.push(...await queryRange(contract, filter, firstLocalBlock, toBlock));
  }
  return logs;
}
