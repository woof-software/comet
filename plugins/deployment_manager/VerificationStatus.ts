import { AsyncLocalStorage } from 'async_hooks';
import { setTimeout as sleep } from 'timers/promises';
import { ProxyAgent, request } from 'undici';
import etherscanService = require('@nomiclabs/hardhat-etherscan/dist/src/etherscan/EtherscanService');
import type { EtherscanCheckStatusRequest } from '@nomiclabs/hardhat-etherscan/dist/src/etherscan/EtherscanVerifyContractRequest';
import { isTransientReadError, withTimeout } from './Retry';

interface VerificationPolling {
  address: string;
  timeoutMs: number;
}

export class VerificationStatusError extends Error {}

const pollingContext = new AsyncLocalStorage<VerificationPolling>();
const upstreamPoll = etherscanService.getVerificationStatus;

// Hardhat's verify task owns artifact matching and submission. Its Etherscan v3 adapter
// calls this CommonJS export for polling. Scope the replacement to Deployment Manager calls.
etherscanService.getVerificationStatus = (url, query) => {
  const options = pollingContext.getStore();
  return options ? pollVerificationStatus(url, query, options) : upstreamPoll(url, query);
};

export function withVerificationPolling<T>(address: string, verify: () => Promise<T>, timeoutMs = 120_000): Promise<T> {
  return pollingContext.run({ address, timeoutMs }, verify);
}

async function pollVerificationStatus(url: string, query: EtherscanCheckStatusRequest, { address, timeoutMs }: VerificationPolling) {
  const endpoint = new URL(url);
  endpoint.search = new URLSearchParams({ ...query }).toString();
  const proxy = process.env.http_proxy ? new ProxyAgent(process.env.http_proxy) : undefined;

  try {
    return await withTimeout(async signal => {
      for (;;) {
        signal.throwIfAborted();
        try {
          const response = await request(endpoint, { signal, dispatcher: proxy });
          if (response.statusCode < 200 || response.statusCode >= 300) {
            await response.body.dump();
            throw Object.assign(new Error(`Explorer returned HTTP ${response.statusCode}`), { status: response.statusCode });
          }
          const status = new etherscanService.EtherscanResponse(await response.body.json());
          if (!status.isPending()) {
            if (status.isVerificationFailure() || status.isOk()) return status;
            throw new Error(status.message);
          }
        } catch (error) {
          if (!isTransientReadError(error)) throw error;
        }
        await sleep(3000, undefined, { signal });
      }
    }, timeoutMs);
  } catch (cause) {
    throw Object.assign(new VerificationStatusError(
      `The explorer has not confirmed verification for ${address}. Check verification ID ${query.guid} in the explorer.`
    ), { cause });
  } finally {
    await proxy?.destroy();
  }
}
