import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { Contract } from 'ethers';

import { manualVerifyContract } from './ManualVerify';
import { BuildFile } from './Types';
import { debug } from './Utils';
import { isTransientReadError, withRetry } from './Retry';
import { VerificationStatusError, withVerificationPolling } from './VerificationStatus';

export type VerifyArgs =
  | { via: 'artifacts', address: string, constructorArguments: any, contract?: string }
  | { via: 'buildfile', contract: Contract, buildFile: BuildFile, deployArgs: any[] };

export type VerificationStrategy = 'none' | 'eager' | 'lazy';

function isRetryableVerificationError(error: unknown): boolean {
  if (error instanceof VerificationStatusError) return false;
  const message = String(error);
  if (/verification may (?:still succeed|have succeeded)/i.test(message)) return false;
  // hardhat-etherscan exposes failed HTTP statuses in its error message.
  const status = message.match(/The HTTP server response is not ok\. Status code: (\d{3})\b/i);
  if (status) return isTransientReadError({ status: Number(status[1]) });
  return isTransientReadError(error) || /does not have bytecode|max rate limit reached/i.test(message);
}

export async function verifyContract(
  verifyArgs: VerifyArgs,
  hre: HardhatRuntimeEnvironment,
  raise = false,
  retries = 10,
  pollingTimeoutMs?: number
): Promise<boolean> {
  const address = verifyArgs.via === 'artifacts' ? verifyArgs.address : verifyArgs.contract?.address;
  try {
    await withRetry(() => withVerificationPolling(address, async () => {
      if (verifyArgs.via === 'artifacts') {
        await hre.run('verify:verify', {
          address: verifyArgs.address,
          constructorArguments: verifyArgs.constructorArguments,
          ...(verifyArgs.contract !== undefined && { contract: verifyArgs.contract }),
        });
      } else if (verifyArgs.via === 'buildfile') {
        await manualVerifyContract(verifyArgs.contract, verifyArgs.buildFile, verifyArgs.deployArgs, hre);
      } else {
        throw new Error('Unknown verification via');
      }
    }, pollingTimeoutMs), {
      retries,
      baseDelayMs: 5000,
      isRetryable: isRetryableVerificationError,
      onRetry: (_error, delay) => debug(`Retrying verification at ${address} in ${delay}ms`),
    });
    debug('Contract at address ' + address + ' verified on Etherscan.');
    return true;
  } catch (error) {
    if (/Already Verified/i.test(String(error))) {
      debug('Contract at address ' + address + ' is already verified on Etherscan');
      return true;
    }
    if (raise) throw error;
    console.error(`Unable to verify contract at ${address}: ${error}`);
    console.error('Continuing on anyway...');
    return false;
  }
}
