import { expect } from 'chai';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import assert from 'node:assert/strict';
import { DestinationProposal, readMigrationRegistry } from '../MigrationRegistry';

describe('Migration registry', () => {
  let directory: string;
  let file: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'comet-migration-registry-'));
    file = join(directory, 'migrations.json');
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('allows deployments without a registry', async () => {
    expect((await readMigrationRegistry(file)).size).to.equal(0);
  });

  it('reads proposal evidence without losing precision and distinguishes missing entries', async () => {
    const proposal = {
      status: 'proposed',
      governanceChainId: 1,
      governor: '0x' + '1'.repeat(40),
      proposalId: '9007199254740993',
      proposeTx: '0x' + '2'.repeat(64),
    };
    await writeFile(file, JSON.stringify({
      version: 1,
      migrations: { archived: proposal, next: { status: 'pending' }, unknown: { status: 'needs-review' } },
    }));

    const registry = await readMigrationRegistry(file);
    expect(registry.get('archived')).to.deep.equal(proposal);
    expect(registry.get('next')?.status).to.equal('pending');
    expect(registry.get('unknown')?.status).to.equal('needs-review');
    expect(registry.get('not-recorded')).to.equal(undefined);
  });

  it('fails on malformed JSON and unsupported versions', async () => {
    await writeFile(file, '{');
    await assert.rejects(() => readMigrationRegistry(file), /Invalid migration registry .*migrations\.json/);
    await writeFile(file, JSON.stringify({ version: 2, migrations: {} }));
    await assert.rejects(() => readMigrationRegistry(file), /expected version 1/);
  });

  it('fails on unknown statuses and submitted entries without proposal data', async () => {
    await writeFile(file, JSON.stringify({ version: 1, migrations: { bad: { status: 'typo' } } }));
    await assert.rejects(() => readMigrationRegistry(file), /invalid status for bad/);
    await writeFile(file, JSON.stringify({ version: 1, migrations: { bad: { status: 'proposed' } } }));
    await assert.rejects(() => readMigrationRegistry(file), /missing proposal data for bad/);
  });

  it('requires an L1 execution transaction for an executed migration', async () => {
    const entry = {
      status: 'executed', governanceChainId: 1, governor: '0x' + '1'.repeat(40),
      proposalId: '123', proposeTx: '0x' + '2'.repeat(64), expectedDestinationActions: [],
    };
    const write = (migration: Omit<typeof entry, 'expectedDestinationActions'>) =>
      writeFile(file, JSON.stringify({ version: 1, migrations: { l1: migration } }));

    await write(entry);
    await assert.rejects(() => readMigrationRegistry(file), /missing L1 execution transaction for l1/);
    const { expectedDestinationActions, ...proposal } = entry;
    const withL1Execution = { ...proposal, executeTx: '0x' + '3'.repeat(64) };
    await write(withL1Execution);
    await assert.rejects(() => readMigrationRegistry(file), /missing expected destination actions for l1/);
    const executed = { ...withL1Execution, expectedDestinationActions };
    await write(executed);
    expect((await readMigrationRegistry(file)).get('l1')).to.deep.equal(executed);
  });

  it('retains separate evidence for two actions on the same destination chain', async () => {
    const receiver = '0x' + '1'.repeat(40);
    const createTx = '0x' + '2'.repeat(64);
    const executeTx = '0x' + '3'.repeat(64);
    const proposal: Omit<DestinationProposal, 'actionIndex' | 'proposalId'> = {
      chainId: 42161, receiver, createTx, status: 'executed', executeTx,
    };
    const entry = {
      status: 'pending-l2', governanceChainId: 1, governor: receiver, proposalId: '584', proposeTx: createTx,
      destinationProposals: [
        { ...proposal, actionIndex: 0, proposalId: '67' },
        { ...proposal, actionIndex: 1, proposalId: '68' },
      ],
    };
    const write = () => writeFile(file, JSON.stringify({ version: 1, migrations: { bridged: entry } }));
    await write();
    expect((await readMigrationRegistry(file)).get('bridged')).to.deep.equal(entry);

    entry.destinationProposals[1].actionIndex = 0;
    await write();
    await assert.rejects(() => readMigrationRegistry(file), /invalid destination proposals for bridged/);
    entry.destinationProposals[1].actionIndex = 1;
    delete entry.destinationProposals[1].executeTx;
    await write();
    await assert.rejects(() => readMigrationRegistry(file), /invalid destination proposals for bridged/);
  });

  it('requires execution evidence for every declared bridge action', async () => {
    const receiver = '0x' + '1'.repeat(40);
    const proposeTx = '0x' + '2'.repeat(64);
    const executeTx = '0x' + '3'.repeat(64);
    const executed: DestinationProposal = {
      actionIndex: 0, chainId: 42161, receiver, proposalId: '67',
      createTx: '0x' + '4'.repeat(64), status: 'executed', executeTx: '0x' + '5'.repeat(64),
    };
    const entry = {
      status: 'executed', governanceChainId: 1, governor: receiver, proposalId: '584', proposeTx, executeTx,
      expectedDestinationActions: [0, 1], destinationProposals: [executed],
    };
    const write = () => writeFile(file, JSON.stringify({ version: 1, migrations: { bridged: entry } }));

    await write();
    await assert.rejects(() => readMigrationRegistry(file), /incomplete L2 execution evidence for bridged/);

    entry.destinationProposals.push({
      ...executed, actionIndex: 1, proposalId: '68', status: 'queued', executeTx: undefined,
    });
    await write();
    await assert.rejects(() => readMigrationRegistry(file), /incomplete L2 execution evidence for bridged/);

    entry.destinationProposals[1] = { ...executed, actionIndex: 1, proposalId: '68', executeTx: '0x' + '6'.repeat(64) };
    await write();
    expect((await readMigrationRegistry(file)).get('bridged')).to.deep.equal(entry);

    entry.status = 'failed-on-l2';
    await write();
    await assert.rejects(() => readMigrationRegistry(file), /missing expired destination evidence for bridged/);
    entry.destinationProposals[1] = { ...entry.destinationProposals[1], status: 'expired', executeTx: undefined };
    await write();
    expect((await readMigrationRegistry(file)).get('bridged')?.status).to.equal('failed-on-l2');
  });
});
