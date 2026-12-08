import { Signer, VoidSigner, Wallet, constants, providers, utils } from 'ethers';
import { SignerJournal, TransactionAttempt, TransactionJournal } from './TransactionJournal';
import { withRetry, withTimeout } from './Retry';
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';

class JournalBusy extends Error {}

export const transactionWaitMs = 120_000;

type ExistingTransactionLookup = (provider: providers.Provider, sender: string) => Promise<providers.TransactionResponse | undefined>;

function fingerprint(tx: { to?: string | null, data?: providers.TransactionRequest['data'], value?: providers.TransactionRequest['value'] }) {
  return utils.keccak256(utils.defaultAbiCoder.encode(
    ['bool', 'address', 'uint256', 'bytes'],
    [tx.to == null, tx.to ?? constants.AddressZero, tx.value ?? 0, tx.data ?? '0x']
  ));
}

async function findMinedTransaction(provider: providers.Provider, sender: string, attempt: TransactionAttempt) {
  const { nonce, startBlock } = attempt;
  let low = startBlock;
  let high = await withRetry(() => provider.getBlockNumber());
  if (low > high || await withRetry(() => provider.getTransactionCount(sender, high)) <= nonce) return undefined;

  // Find the first block after the reservation in which the sender used this nonce.
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (await withRetry(() => provider.getTransactionCount(sender, mid)) > nonce) high = mid;
    else low = mid + 1;
  }
  const block = await withRetry(() => provider.getBlockWithTransactions(low));
  return block?.transactions.find(tx => tx.from.toLowerCase() === sender && tx.nonce === nonce);
}

function verifyTransaction(tx: providers.TransactionResponse, sender: string, attempt: TransactionAttempt) {
  const expectedHash = attempt.hash ?? attempt.signedHash;
  if (tx.from.toLowerCase() !== sender || tx.nonce !== attempt.nonce || fingerprint(tx) !== attempt.fingerprint ||
      (expectedHash && tx.hash !== expectedHash)) {
    throw new Error(`Transaction ${tx.hash} does not match the recorded intent. Review before retrying.`);
  }
}

export async function waitForTransaction(provider: providers.Provider, hash: string): Promise<providers.TransactionReceipt> {
  const receipt = await provider.waitForTransaction(hash, 1, transactionWaitMs);
  if (!receipt || receipt.status !== 1) throw new Error(`Transaction ${hash} did not succeed. Review before retrying.`);
  return receipt;
}

export async function sendTx(
  signer: Signer, journal: TransactionJournal, label: string, request: providers.TransactionRequest,
  findExisting?: ExistingTransactionLookup
): Promise<providers.TransactionResponse> {
  const provider = signer.provider;
  if (!provider) throw new Error('Transaction recovery requires a signer with a provider');
  const sender = (await signer.getAddress()).toLowerCase();
  const { chainId } = await withRetry(() => provider.getNetwork());
  const key = `${chainId}-${sender}`;
  const id = utils.id(label);
  const intent = fingerprint(request);
  const busy = { retries: 7, baseDelayMs: 100, maxDelayMs: 1000, isRetryable: (error: unknown) => error instanceof JournalBusy };

  async function recordHash(attempt: TransactionAttempt, hash: string) {
    await withRetry(async () => {
      const { revision, value } = await journal.read(key);
      const current = value.attempts[id];
      if (!current || current.nonce !== attempt.nonce || current.fingerprint !== attempt.fingerprint ||
          (current.hash && current.hash !== hash)) {
        throw new Error(`Transaction journal conflict for ${label}. Review transaction ${hash} before retrying.`);
      }
      if (current.hash === hash) return;
      const next: SignerJournal = { ...value, attempts: { ...value.attempts, [id]: { ...current, hash } } };
      if (next.active === id) delete next.active;
      if (!await journal.write(key, next, revision)) throw new JournalBusy(`Could not record transaction ${hash}. Review before retrying.`);
    }, busy);
  }

  async function releaseRejectedAttempt(attempt: TransactionAttempt) {
    await withRetry(async () => {
      const { revision, value } = await journal.read(key);
      const current = value.attempts[id];
      if (value.active !== id || !current || current.hash ||
          current.nonce !== attempt.nonce || current.fingerprint !== attempt.fingerprint) return;

      const attempts = { ...value.attempts };
      delete attempts[id];
      if (!await journal.write(key, { attempts }, revision)) {
        throw new JournalBusy(`Could not release the rejected transaction for ${label}`);
      }
    }, busy);
  }

  let gasLimit: providers.TransactionRequest['gasLimit'];
  const reserved = await withRetry(async () => {
    const { revision, value } = await journal.read(key);
    const previous = value.attempts[id];
    if (previous) {
      if (previous.fingerprint !== intent) throw new Error(`Transaction inputs changed for ${label}. Review the existing attempt.`);
      const recordedHash = previous.hash;
      const hash = recordedHash ?? previous.signedHash;
      let existing = hash ? await withRetry(() => provider.getTransaction(hash)) : undefined;
      if (!existing && recordedHash) {
        await waitForTransaction(provider, recordedHash);
        existing = await withRetry(() => provider.getTransaction(recordedHash));
      }
      if (!existing && !hash) existing = await findMinedTransaction(provider, sender, previous);
      if (!existing) {
        throw new JournalBusy(`Unresolved transaction for ${label} (sender ${sender}, nonce ${previous.nonce}). Review before retrying.`);
      }
      verifyTransaction(existing, sender, previous);
      await recordHash(previous, existing.hash);
      return { existing };
    }
    if (value.active) throw new JournalBusy(`Signer ${sender} has an unresolved send. Review the transaction journal before retrying.`);

    const existing = await findExisting?.(provider, sender);
    if (existing) {
      const startBlock = existing.blockNumber;
      if (startBlock == null) throw new Error(`Transaction ${existing.hash} is not confirmed`);
      const attempt = { label, nonce: existing.nonce, startBlock, fingerprint: intent, hash: existing.hash };
      verifyTransaction(existing, sender, attempt);
      const next = { attempts: { ...value.attempts, [id]: attempt } };
      if (!await journal.write(key, next, revision)) throw new JournalBusy(`Transaction journal is busy for ${sender}`);
      return { existing };
    }

    // Estimation is a read. Let definitive pre-send failures surface before claiming a nonce.
    gasLimit ??= request.gasLimit ?? await withRetry(() => signer.estimateGas(request));
    const pending = await withRetry(() => provider.getTransactionCount(sender, 'pending'));
    const nonce = Object.values(value.attempts).reduce((next, attempt) => Math.max(next, attempt.nonce + 1), pending);
    const startBlock = await withRetry(() => provider.getBlockNumber());
    const unsigned = { ...request, gasLimit, nonce };
    const signed = signer instanceof Wallet ? await signer.signTransaction(await signer.populateTransaction(unsigned)) : undefined;
    const attempt = { label, nonce, startBlock, fingerprint: intent, ...(signed ? { signedHash: utils.keccak256(signed) } : {}) };
    const next = { active: id, attempts: { ...value.attempts, [id]: attempt } };
    if (!await journal.write(key, next, revision)) throw new JournalBusy(`Transaction journal is busy for ${sender}`);
    return { attempt, unsigned, signed };
  }, busy);

  if (reserved.existing) return reserved.existing;

  const unchecked = provider instanceof providers.JsonRpcProvider &&
    (signer instanceof SignerWithAddress || signer instanceof providers.JsonRpcSigner)
    ? provider.getUncheckedSigner(sender)
    : undefined;

  let tx: providers.TransactionResponse;
  try {
    tx = reserved.signed ? await provider.sendTransaction(reserved.signed)
      : await (unchecked ?? signer).sendTransaction(reserved.unsigned);
  } catch (error) {
    const { code, transactionHash } = (error ?? {}) as { code?: string | number, transactionHash?: string };
    if (!reserved.signed && typeof transactionHash === 'string' && utils.isHexString(transactionHash, 32)) {
      console.error(`Transaction for ${label}: ${transactionHash}`);
      await recordHash(reserved.attempt, transactionHash);
    } else if (code === 'ACTION_REJECTED' || code === 4001) {
      await releaseRejectedAttempt(reserved.attempt);
    } else {
      console.error(`Transaction outcome unknown for ${label} (sender ${sender}, nonce ${reserved.attempt.nonce}). Review the journal before retrying.`);
    }
    throw error;
  }

  if (!unchecked) verifyTransaction(tx, sender, reserved.attempt);
  if (!utils.isHexString(tx.hash, 32)) throw new Error(`Invalid transaction hash for ${label}. Review before retrying.`);
  console.log(`Transaction for ${label}: ${tx.hash}`);
  await recordHash(reserved.attempt, tx.hash);
  if (unchecked) {
    const hash = tx.hash;
    tx = await withRetry(async () => {
      const visible = await withTimeout(() => provider.getTransaction(hash), 10_000);
      if (!visible) throw Object.assign(new Error(`Transaction ${hash} is not visible yet. Rerun to resume by hash.`), { code: 'TIMEOUT' });
      return visible;
    });
    verifyTransaction(tx, sender, { ...reserved.attempt, hash });
  }
  return tx;
}

export async function journaledSigner(
  signer: Signer, journal: TransactionJournal, label: string,
  { deployment = false, findExisting }: { deployment?: boolean, findExisting?: ExistingTransactionLookup } = {}
): Promise<Signer> {
  const provider = signer.provider;
  if (!provider) throw new Error('Transaction recovery requires a signer with a provider');
  const submitter = new VoidSigner(await signer.getAddress(), provider);
  submitter.sendTransaction = async request => {
    const tx = await sendTx(signer, journal, label, await utils.resolveProperties(request), findExisting);
    if (!deployment) return {
      ...tx,
      wait: (confirmations = 1) => confirmations === 1 ? waitForTransaction(provider, tx.hash) : tx.wait(confirmations),
    };

    const receipt = await waitForTransaction(provider, tx.hash);
    const expected = utils.getContractAddress(tx);
    if (receipt.contractAddress?.toLowerCase() !== expected.toLowerCase() ||
        await withRetry(() => provider.getCode(expected, receipt.blockNumber)) === '0x') {
      throw new Error(`Transaction ${tx.hash} did not deploy the expected contract ${expected}. Review before retrying.`);
    }
    return { ...tx, wait: confirmations => confirmations != null && confirmations > 1 ? tx.wait(confirmations) : Promise.resolve(receipt) };
  };
  return submitter;
}
