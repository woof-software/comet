import { fetch } from 'undici';
import { validDestinationActions } from './MigrationRegistry';

export interface MigrationAttempt {
  governanceChainId: number;
  governor: string;
  expectedDestinationActions: number[];
  startedAt: string;
  transactionHash?: string;
  proposalSigner?: string;
}

export interface MigrationJournal {
  read(): Promise<{ attempt: MigrationAttempt, revision: string } | undefined>;
  reserve(attempt: MigrationAttempt): Promise<string>;
  recordHash(attempt: MigrationAttempt, revision: string, hash: string): Promise<void>;
}

export function migrationJournal(network: string, deployment: string, name: string): MigrationJournal {
  const repository = process.env.DEPLOYMENT_JOURNAL_REPOSITORY || process.env.GITHUB_REPOSITORY;
  const ref = process.env.DEPLOYMENT_JOURNAL_REF;
  const token = process.env.DEPLOYMENT_JOURNAL_TOKEN;
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository) || !ref || !token) {
    throw new Error('A shared migration journal requires DEPLOYMENT_JOURNAL_REPOSITORY, DEPLOYMENT_JOURNAL_REF and DEPLOYMENT_JOURNAL_TOKEN');
  }
  if (![network, deployment, name].every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')) {
    throw new Error('Invalid migration journal path');
  }
  // Each migration has one attempt file shared by local operators and the workflow.
  const path = `migration-attempts/${network}/${deployment}/${name}.json`;
  const url = `https://api.github.com/repos/${repository}/contents/${path}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  async function write(attempt: MigrationAttempt, sha?: string): Promise<string> {
    const response = await fetch(url, {
      method: 'PUT', headers, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        branch: ref, message: `Record migration attempt for ${network}/${deployment}/${name}`,
        content: Buffer.from(JSON.stringify(attempt) + '\n').toString('base64'), sha,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Could not persist migration attempt (${response.status}). Check the shared journal before retrying.`);
    }
    const result = await response.json() as { content?: { sha?: string } };
    if (!result.content?.sha) throw new Error('Invalid response from migration journal');
    return result.content.sha;
  }

  return {
    async read() {
      const response = await fetch(`${url}?ref=${encodeURIComponent(ref)}`, { headers, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404) return;
        throw new Error(`Could not read migration attempt (${response.status})`);
      }
      const result = await response.json() as { content?: string, encoding?: string, sha?: string };
      if (result.encoding !== 'base64' || !result.content || !result.sha) throw new Error('Invalid response from migration journal');
      const attempt = JSON.parse(Buffer.from(result.content, 'base64').toString('utf8')) as MigrationAttempt;
      if (!attempt || !Number.isSafeInteger(attempt.governanceChainId) || attempt.governanceChainId <= 0 ||
          !/^0x[0-9a-f]{40}$/i.test(attempt.governor) || !validDestinationActions(attempt.expectedDestinationActions) ||
          typeof attempt.startedAt !== 'string' ||
          (attempt.proposalSigner !== undefined && !/^0x[0-9a-f]{40}$/i.test(attempt.proposalSigner)) ||
          (attempt.transactionHash !== undefined && !/^0x[0-9a-f]{64}$/i.test(attempt.transactionHash))) {
        throw new Error('Invalid migration attempt in shared journal');
      }
      return { attempt, revision: result.sha };
    },
    // Create without a SHA. Updating the attempt requires the SHA from that creation.
    reserve: attempt => write(attempt),
    async recordHash(attempt, revision, hash) {
      await write({ ...attempt, transactionHash: hash }, revision);
    },
  };
}
