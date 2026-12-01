import { randomUUID } from 'crypto';
import { open, readFile, rename, rm, writeFile } from 'fs/promises';

const statuses = [
  'pending', 'proposed', 'queued', 'pending-l2', 'executed',
  'defeated', 'cancelled', 'expired', 'failed-on-l2', 'needs-review',
] as const;

export interface MigrationRegistryEntry {
  status: typeof statuses[number];
  governanceChainId?: number;
  governor?: string;
  proposalId?: string;
  proposeTx?: string;
  executeTx?: string;
  destinationProposals?: DestinationProposal[];
  expectedDestinationActions?: number[];
}

export interface DestinationProposal {
  actionIndex: number;
  chainId: number;
  receiver: string;
  proposalId: string;
  createTx: string;
  status: 'queued' | 'expired' | 'executed';
  executeTx?: string;
}

export function validDestinationActions(value: unknown): value is number[] {
  return Array.isArray(value) &&
    value.every(index => typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) &&
    new Set(value).size === value.length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function isHex(value: unknown, bytes: number): boolean {
  return typeof value === 'string' && value.length === 2 + 2 * bytes && /^0x[0-9a-f]+$/i.test(value);
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isProposalId(value: unknown): boolean {
  return typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
}

function validDestinations(value: unknown): value is DestinationProposal[] {
  if (!Array.isArray(value)) return false;
  const actionIndexes = new Set<number>();
  for (const proposal of value) {
    if (!isRecord(proposal) ||
      typeof proposal.actionIndex !== 'number' || !Number.isSafeInteger(proposal.actionIndex) || proposal.actionIndex < 0 ||
      actionIndexes.has(proposal.actionIndex) || !isPositiveInteger(proposal.chainId) ||
      !isHex(proposal.receiver, 20) || !isProposalId(proposal.proposalId) || !isHex(proposal.createTx, 32) ||
      !['queued', 'expired', 'executed'].some(status => status === proposal.status) ||
      ((proposal.status === 'executed' || proposal.executeTx !== undefined) && !isHex(proposal.executeTx, 32))
    ) return false;
    actionIndexes.add(proposal.actionIndex);
  }
  return true;
}

export async function readMigrationRegistry(file: string): Promise<ReadonlyMap<string, MigrationRegistryEntry>> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return new Map();
    throw error;
  }

  let registry: unknown;
  try {
    registry = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid migration registry ${file}: ${message}`);
  }
  if (!isRecord(registry) || registry.version !== 1 || !isRecord(registry.migrations)) {
    throw new Error(`Invalid migration registry ${file}: expected version 1 and a migrations object`);
  }

  const entries = new Map<string, MigrationRegistryEntry>();
  for (const [name, entry] of Object.entries(registry.migrations)) {
    if (!isRecord(entry) || !statuses.some(status => status === entry.status)) {
      throw new Error(`Invalid migration registry ${file}: invalid status for ${name}`);
    }

    const requiresProposal = entry.status !== 'pending' && entry.status !== 'needs-review';
    if (
      ((requiresProposal || entry.governanceChainId !== undefined) && !isPositiveInteger(entry.governanceChainId)) ||
      ((requiresProposal || entry.governor !== undefined) && !isHex(entry.governor, 20)) ||
      ((requiresProposal || entry.proposalId !== undefined) && !isProposalId(entry.proposalId)) ||
      ((requiresProposal || entry.proposeTx !== undefined) && !isHex(entry.proposeTx, 32)) ||
      (entry.executeTx !== undefined && !isHex(entry.executeTx, 32))
    ) {
      throw new Error(`Invalid migration registry ${file}: invalid or missing proposal data for ${name}`);
    }
    const destinations = entry.destinationProposals === undefined ? [] : entry.destinationProposals;
    if (!validDestinations(destinations)) {
      throw new Error(`Invalid migration registry ${file}: invalid destination proposals for ${name}`);
    }
    const expected = entry.expectedDestinationActions === undefined ? [] : entry.expectedDestinationActions;
    if (!validDestinationActions(expected)) {
      throw new Error(`Invalid migration registry ${file}: invalid expected destination actions for ${name}`);
    }
    const hasExecutionOutcome = entry.status === 'executed' || entry.status === 'failed-on-l2';
    if (hasExecutionOutcome && entry.expectedDestinationActions === undefined) {
      throw new Error(`Invalid migration registry ${file}: missing expected destination actions for ${name}`);
    }
    if (hasExecutionOutcome && entry.executeTx === undefined) {
      throw new Error(`Invalid migration registry ${file}: missing L1 execution transaction for ${name}`);
    }
    if (entry.expectedDestinationActions !== undefined && destinations.some(proposal => !expected.includes(proposal.actionIndex))) {
      throw new Error(`Invalid migration registry ${file}: unexpected destination evidence for ${name}`);
    }
    if (entry.status === 'executed' &&
        (destinations.length !== expected.length || destinations.some(proposal => proposal.status !== 'executed'))) {
      throw new Error(`Invalid migration registry ${file}: incomplete L2 execution evidence for ${name}`);
    }
    if (entry.status === 'failed-on-l2' && !destinations.some(proposal => proposal.status === 'expired')) {
      throw new Error(`Invalid migration registry ${file}: missing expired destination evidence for ${name}`);
    }

    entries.set(name, entry as unknown as MigrationRegistryEntry);
  }
  return entries;
}

export async function updateMigrationRegistry(
  file: string, update: (entries: Map<string, MigrationRegistryEntry>) => void
): Promise<void> {
  const lockPath = `${file}.lock`;
  // Exclusive creation prevents concurrent read-modify-write updates to this file.
  const lock = await open(lockPath, 'wx').catch((error: unknown) => {
    if (hasErrorCode(error, 'EEXIST')) throw new Error(`Migration registry is locked: ${lockPath}`);
    throw error;
  });
  const temporary = `${file}.tmp.${randomUUID()}`;
  try {
    const entries = new Map(await readMigrationRegistry(file));
    update(entries);
    await writeFile(temporary, JSON.stringify({ version: 1, migrations: Object.fromEntries(entries) }, null, 2) + '\n');
    // Validate the complete replacement before readers can see it.
    await readMigrationRegistry(temporary);
    await rename(temporary, file);
  } finally {
    await lock.close();
    await rm(lockPath, { force: true });
    await rm(temporary, { force: true });
  }
}
