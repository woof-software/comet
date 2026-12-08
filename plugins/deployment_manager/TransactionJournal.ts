import { randomUUID, createHash } from 'crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'fs/promises';
import path from 'path';
import { fetch } from 'undici';
import { withTimeout } from './Retry';

export interface TransactionAttempt {
  label: string;
  nonce: number;
  startBlock: number;
  fingerprint: string;
  hash?: string;
  signedHash?: string;
}

export interface SignerJournal {
  attempts: Record<string, TransactionAttempt>;
  active?: string;
}

interface JournalSnapshot {
  revision?: string;
  value: SignerJournal;
}

export interface TransactionJournal {
  read(key: string): Promise<JournalSnapshot>;
  write(key: string, value: SignerJournal, revision?: string): Promise<boolean>;
  fork(): TransactionJournal;
}

const hashPattern = /^0x[0-9a-f]{64}$/i;

function parseJournal(data: string): SignerJournal {
  const value = JSON.parse(data) as SignerJournal;
  if (!value || !value.attempts || typeof value.attempts !== 'object' || Array.isArray(value.attempts) ||
      (value.active !== undefined && (!hashPattern.test(value.active) || !value.attempts[value.active])) ||
      Object.entries(value.attempts).some(([id, attempt]) => !hashPattern.test(id) || !attempt || typeof attempt.label !== 'string' ||
        !Number.isSafeInteger(attempt.nonce) || attempt.nonce < 0 ||
        !Number.isSafeInteger(attempt.startBlock) || attempt.startBlock < 0 || !hashPattern.test(attempt.fingerprint) ||
        (attempt.hash !== undefined && !hashPattern.test(attempt.hash)) ||
        (attempt.signedHash !== undefined && !hashPattern.test(attempt.signedHash)))) {
    throw new Error('Invalid transaction journal. Review the saved data before retrying.');
  }
  return value;
}

export function memoryTransactionJournal(entries = new Map<string, JournalSnapshot>()): TransactionJournal {
  return {
    async read(key) {
      return entries.get(key) ?? { value: { attempts: {} } };
    },
    async write(key, value, revision) {
      if (entries.get(key)?.revision !== revision) return false;
      entries.set(key, { value, revision: randomUUID() });
      return true;
    },
    fork: () => memoryTransactionJournal(new Map(entries)),
  };
}

export function localTransactionJournal(directory: string): TransactionJournal {
  const filename = (key: string) => path.join(directory, `${key}.json`);

  async function read(key: string): Promise<JournalSnapshot> {
    let data: string;
    try {
      data = await readFile(filename(key), 'utf8');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      return { value: { attempts: {} } };
    }
    return { value: parseJournal(data), revision: createHash('sha256').update(data).digest('hex') };
  }

  return {
    read,
    async write(key, value, revision) {
      await mkdir(directory, { recursive: true });
      const file = filename(key);
      const lockPath = `${file}.lock`;
      let lock: Awaited<ReturnType<typeof open>>;
      try {
        lock = await open(lockPath, 'wx');
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false;
        throw error;
      }
      try {
        if ((await read(key)).revision !== revision) return false;
        const temporary = `${file}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
        await rename(temporary, file);
        return true;
      } finally {
        await lock.close();
        await unlink(lockPath);
      }
    },
    fork: () => localTransactionJournal(directory),
  };
}

export function githubTransactionJournal(
  repository: string | undefined, ref: string | undefined, token: string | undefined, baseUrl = 'https://api.github.com'
): TransactionJournal {
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository) || !ref || !token) {
    throw new Error('Transaction recovery requires DEPLOYMENT_JOURNAL_REPOSITORY, DEPLOYMENT_JOURNAL_REF and DEPLOYMENT_JOURNAL_TOKEN');
  }

  const apiUrl = `${baseUrl}/repos/${repository}/contents/transaction-attempts`;
  const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  return {
    async read(key) {
      return withTimeout(async signal => {
        const response = await fetch(`${apiUrl}/${key}.json?ref=${encodeURIComponent(ref)}`, { headers, signal });
        if (!response.ok) {
          await response.body?.cancel();
          if (response.status === 404) return { value: { attempts: {} } };
          throw new Error(`Could not read the transaction journal (${response.status})`);
        }
        const result = await response.json() as { sha?: string, encoding?: string, content?: string };
        if (!result.sha || result.encoding !== 'base64' || !result.content) throw new Error('Invalid transaction journal response');
        return { revision: result.sha, value: parseJournal(Buffer.from(result.content, 'base64').toString('utf8')) };
      }, 15_000);
    },
    async write(key, value, revision) {
      return withTimeout(async signal => {
        const response = await fetch(`${apiUrl}/${key}.json`, {
          method: 'PUT', headers, signal,
          body: JSON.stringify({
            branch: ref, sha: revision, message: `Update transaction attempts for ${key}`,
            content: Buffer.from(JSON.stringify(value)).toString('base64'),
          }),
        });
        await response.body?.cancel();
        // GitHub responds with 422 when an unversioned create races an existing file.
        if (response.status === 409 || (response.status === 422 && !revision)) return false;
        if (!response.ok) throw new Error(`Could not persist the transaction journal (${response.status})`);
        return true;
      }, 15_000);
    },
    fork: () => githubTransactionJournal(repository, ref, token, baseUrl),
  };
}

export function deploymentTransactionJournal(directory: string): TransactionJournal {
  const { GITHUB_ACTIONS, GITHUB_REPOSITORY, DEPLOYMENT_JOURNAL_REPOSITORY,
    DEPLOYMENT_JOURNAL_REF, DEPLOYMENT_JOURNAL_TOKEN } = process.env;
  if (GITHUB_ACTIONS === 'true' || DEPLOYMENT_JOURNAL_REPOSITORY || DEPLOYMENT_JOURNAL_REF || DEPLOYMENT_JOURNAL_TOKEN) {
    return githubTransactionJournal(DEPLOYMENT_JOURNAL_REPOSITORY || GITHUB_REPOSITORY, DEPLOYMENT_JOURNAL_REF, DEPLOYMENT_JOURNAL_TOKEN);
  }
  return localTransactionJournal(directory);
}
