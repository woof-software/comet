import { task } from 'hardhat/config';
import { resolve } from 'path';
import { ContractTransaction, providers } from 'ethers';
import { isDeepStrictEqual } from 'util';
import { Migration, loadMigration } from '../../plugins/deployment_manager/Migration';
import { MigrationRegistryEntry, readMigrationRegistry, updateMigrationRegistry, validDestinationActions } from '../../plugins/deployment_manager/MigrationRegistry';
import { migrationJournal, MigrationAttempt } from '../../plugins/deployment_manager/MigrationJournal';
import { confirmedProposal, syncMigrationProposal } from '../../plugins/deployment_manager/MigrationProposal';
import { HardhatRuntimeEnvironment, HardhatConfig } from 'hardhat/types';
import { DeploymentManager, VerifyArgs } from '../../plugins/deployment_manager';
import { impersonateAddress } from '../../plugins/scenario/utils';
import hreForBase, { migrationStarted} from '../../plugins/scenario/utils/hreForBase';

// TODO: Don't depend on scenario's hreForBase
async function getForkEnv(env: HardhatRuntimeEnvironment, deployment: string): Promise<HardhatRuntimeEnvironment> {
  const base = env.config.scenario.bases.find(b => b.network == env.network.name && b.deployment == deployment);
  if (!base) {
    throw new Error(`No fork spec for ${env.network.name}-${deployment}`);
  }
  return await hreForBase(base);
}

function getDefaultDeployment(config: HardhatConfig, network: string): string {
  const base = config.scenario.bases.find(b => b.name == network);
  if (!base) {
    throw new Error(`No bases for ${network}`);
  }
  return base.deployment;
}

async function loadTaskMigration(network: string, deployment: string, name: string, enact: boolean, simulate: boolean) {
  const directory = resolve(__dirname, '../../deployments', network, deployment);
  const registryFile = resolve(directory, 'migrations.json');
  // Only enactment is gated by status. Prepare-only runs can still build artifacts.
  const entry = enact ? (await readMigrationRegistry(registryFile)).get(name) : undefined;
  if (enact && (!entry || entry.status === 'needs-review')) {
    throw new Error(`Migration ${name} needs manual review before enact: ${entry?.status ?? 'no registry entry'}.`);
  }
  if (entry && entry.status !== 'pending') {
    const message = `Migration ${name}: ${entry.status}${entry.proposalId ? ` (proposal ${entry.proposalId})` : ''}`;
    if (['proposed', 'queued', 'pending-l2', 'executed'].includes(entry.status)) {
      console.log(message);
      return;
    }
    throw new Error(`${message}. Review the migration before enacting it again.`);
  }

  const migration = await loadMigration(resolve(directory, 'migrations', `${name}.ts`));
  if (!enact || simulate) return { migration, registryFile };

  // Every live enact must be tracked so retries can recover instead of resubmitting.
  const destinationActions = migration.actions.proposal?.destinationActions;
  if (!validDestinationActions(destinationActions)) {
    throw new Error(`Migration ${name} needs valid proposal.destinationActions before a live enact.`);
  }
  return { migration, registryFile, destinationActions };
}

type Enact = () => Promise<void | ContractTransaction>;

interface ProposalRecovery {
  trackMigrationProposal(operation?: string): void;
  recordedMigrationProposal(operation: string, signerAddress: string): Promise<string | undefined>;
}

// A deployment manager may support receipt recovery without a transaction submission journal.
function getProposalRecovery(manager: DeploymentManager): ProposalRecovery | undefined {
  const candidate = manager as DeploymentManager & Partial<ProposalRecovery>;
  if (typeof candidate.trackMigrationProposal === 'function' &&
      typeof candidate.recordedMigrationProposal === 'function') {
    return candidate as ProposalRecovery;
  }
}

async function beginProposalAttempt(
  loaded: NonNullable<Awaited<ReturnType<typeof loadTaskMigration>>>,
  name: string,
  dm: DeploymentManager,
  govDm: DeploymentManager
) {
  const { destinationActions, registryFile } = loaded;
  if (!destinationActions) return { stop: false };

  const journal = migrationJournal(dm.network, dm.deployment, name);
  const provider = govDm.hre.ethers.provider;
  const governanceChainId = (await provider.getNetwork()).chainId;
  const snapshot = await journal.read();
  const recovery = getProposalRecovery(govDm);
  const proposalOperation = (startedAt: string) => JSON.stringify(['migration-proposal', dm.network, dm.deployment, name, startedAt]);

  async function save(attempt: MigrationAttempt & { transactionHash: string }, persistHash?: () => Promise<void>) {
    const hash = attempt.transactionHash;
    const entry = confirmedProposal(attempt, await provider.getTransactionReceipt(hash));
    await persistHash?.();
    await updateMigrationRegistry(registryFile, entries => {
      const previous = entries.get(name);
      if (!previous || previous.status === 'pending') entries.set(name, entry);
      else if (previous.proposeTx?.toLowerCase() !== hash.toLowerCase()) {
        throw new Error(`Migration ${name} is linked to a different submission. Review the registry before retrying.`);
      }
    });
    console.log(`Migration ${name}: recorded proposal ${entry.proposalId}`);
  }

  // Recover the registry from a known transaction instead of submitting again.
  if (snapshot) {
    const { attempt, revision } = snapshot;
    if (attempt.governanceChainId !== governanceChainId) {
      throw new Error(`The recorded submission for ${name} belongs to a different governance chain. Review before retrying.`);
    }
    const hash = attempt.transactionHash ?? (attempt.proposalSigner
      ? await recovery?.recordedMigrationProposal(proposalOperation(attempt.startedAt), attempt.proposalSigner)
      : undefined);
    if (!hash) throw new Error(`Unresolved submission attempt for ${name}. Review the shared journal before retrying.`);
    const persistHash = attempt.transactionHash ? undefined : () => journal.recordHash(attempt, revision, hash);
    await save({ ...attempt, transactionHash: hash }, persistHash);
    return { stop: true };
  }

  const governor = await govDm.getContractOrThrow('governor');
  const attempt: MigrationAttempt = {
    governanceChainId, governor: governor.address, startedAt: new Date().toISOString(),
    expectedDestinationActions: destinationActions,
    ...(recovery && { proposalSigner: (await govDm.getSigner()).address }),
  };
  // Reserve the migration before any deploy, prepare, or enact work begins.
  const revision = await journal.reserve(attempt);
  return {
    stop: false,
    track: recovery && (async (submit: Enact) => {
      recovery.trackMigrationProposal(proposalOperation(attempt.startedAt));
      try {
        return await submit();
      } finally {
        recovery.trackMigrationProposal();
      }
    }),
    async record(tx: void | ContractTransaction) {
      if (!tx || !/^0x[0-9a-f]{64}$/i.test(tx.hash)) {
        throw new Error(`Migration ${name} did not return the submission transaction. Review the shared journal before retrying.`);
      }
      console.log(`Migration ${name}: submitted transaction ${tx.hash}`);
      // Save the hash before waiting so a retry can look up the same transaction.
      await journal.recordHash(attempt, revision, tx.hash);
      await tx.wait(1);
      await save({ ...attempt, transactionHash: tx.hash });
    },
  };
}

async function runMigration<T>(
  deploymentManager: DeploymentManager,
  govDeploymentManager: DeploymentManager,
  prepare: boolean,
  enact: boolean,
  migration: Migration<T>,
  overwrite: boolean,
  tenderly: boolean = false,
  tenderlyVnet: boolean = false,
  recordSubmission?: (tx: void | ContractTransaction) => Promise<void>,
  trackSubmission?: (submit: Enact) => ReturnType<Enact>
) {
  await deploymentManager.cleanCache();
  console.log(`Reading artifact for migration: ${migration.name}`);
  let artifact: T = await deploymentManager.readArtifact(migration);
  if (prepare) {
    if (artifact && !overwrite) {
      throw new Error(
        'Artifact already exists for migration, please specify --overwrite to overwrite artifact.'
      );
    }

    console.log('Running preparation step...');
    artifact = await migration.actions.prepare(deploymentManager, govDeploymentManager);
    console.log('Preparation artifact', artifact);
    let outputFile = await deploymentManager.storeArtifact(migration, artifact);
    if (deploymentManager.cache.writeCacheToDisk) {
      console.log(`Migration preparation artifact stored in ${outputFile}.`);
    } else {
      console.log(`Migration preparation artifact would have been stored in ${outputFile}, but not writing to disk in a simulation.`);
    }
  }

  if (enact) {
    console.log('Running enactment step...');
    const {
      governor,
      timelock
    } = await govDeploymentManager.getContracts();

    console.log('Running enact...');
    const submit = () => migration.actions.enact(
      deploymentManager,
      govDeploymentManager,
      artifact
    );
    const tx = await (trackSubmission ? trackSubmission(submit) : submit());
    if (recordSubmission) await recordSubmission(tx);
    else if (tx) await tx.wait();
    console.log('Enactment complete');

    if (tenderly) {
      const { tenderlyExecute } = await import('../../scenario/utils');
      await tenderlyExecute(govDeploymentManager, deploymentManager, governor, timelock);
    }
    if (tenderlyVnet) {
      const { tenderlyVnetExecute } = await import('../../scenario/utils');
      await tenderlyVnetExecute(govDeploymentManager, deploymentManager, governor, timelock);
    }
    await govDeploymentManager.cleanCache();
  }
}

task('migrations:sync', 'Read proposal outcomes and show registry updates')
  .addParam('deployment', 'The deployment whose registry to synchronize')
  .addFlag('writeRegistry', 'Apply verified updates to the local registry')
  .addFlag('verifyFinal', 'Check recorded execution outcomes against chain evidence')
  .setAction(async ({ deployment, writeRegistry, verifyFinal }, env) => {
    const file = resolve(__dirname, '../../deployments', env.network.name, deployment, 'migrations.json');
    const registry = await readMigrationRegistry(file);
    const chainProviders = new Map<number, providers.Provider>();
    const providerForChain = async (chainId: number) => {
      const cached = chainProviders.get(chainId);
      if (cached) return cached;
      const network = Object.values(env.config.networks).find(config => config.chainId === chainId && 'url' in config && config.url);
      if (!network || !('url' in network)) throw new Error(`No RPC configured for chain ${chainId}`);
      const provider = new providers.JsonRpcProvider(network.url);
      if ((await provider.getNetwork()).chainId !== chainId) throw new Error(`RPC does not match chain ${chainId}`);
      chainProviders.set(chainId, provider);
      return provider;
    };
    const updates = new Map<string, MigrationRegistryEntry>();
    for (const [name, entry] of registry) {
      const next = await syncMigrationProposal(entry, providerForChain, verifyFinal);
      if (isDeepStrictEqual(entry, next)) continue;
      if (entry.status === 'executed' || entry.status === 'failed-on-l2') {
        throw new Error(`Recorded execution evidence for ${name} differs from chain evidence. Review the registry.`);
      }
      updates.set(name, next);
    }
    if (!updates.size) {
      console.log('No registry changes');
      return;
    }
    console.log(JSON.stringify(Object.fromEntries(updates), null, 2));
    if (writeRegistry) await updateMigrationRegistry(file, entries => {
      // RPC reads take place outside the lock. Recheck the entries before saving.
      for (const [name, entry] of updates) {
        if (!isDeepStrictEqual(entries.get(name), registry.get(name))) {
          throw new Error(`Registry entry ${name} changed during sync. Run sync again.`);
        }
        entries.set(name, entry);
      }
    });
  });

task('deploy', 'Deploys market')
  .addFlag('simulate', 'only simulates the blockchain effects')
  .addFlag('noDeploy', 'skip the actual deploy step')
  .addFlag('noVerify', 'do not verify any contracts')
  .addFlag('noVerifyImpl', 'do not verify the impl contract')
  .addFlag('overwrite', 'overwrites cache')
  .addParam('deployment', 'The deployment to deploy')
  .setAction(async ({ simulate, noDeploy, noVerify, noVerifyImpl, overwrite, deployment }, env) => {
    const maybeForkEnv = simulate ? await getForkEnv(env, deployment) : env;
    const network = env.network.name;
    const tag = `${network}/${deployment}`;
    const dm = new DeploymentManager(
      network,
      deployment,
      maybeForkEnv,
      {
        writeCacheToDisk: !simulate || overwrite, // Don't write to disk when simulating, unless overwrite is set
        verificationStrategy: simulate? 'lazy' : 'eager',
      }
    );

    if (noDeploy) {
      // Don't run the deploy script
    } else {
      try {
        const overrides = undefined; // TODO: pass through cli args
        const delta = await dm.runDeployScript(overrides ?? { allMissing: true });
        console.log(`[${tag}] Deployed ${dm.counter} contracts, spent ${dm.spent} Ξ`);
        console.log(`[${tag}]\n${dm.diffDelta(delta)}`);
      } catch (e) {
        console.log(`[${tag}] Failed to deploy with error: ${e}`);
      }
    }

    const verify = noVerify ? false : !simulate;
    const desc = verify ? 'Verify' : 'Would verify';
    if (noVerify && simulate) {
      // Don't even print if --no-verify is set with --simulate
    } else {
      await dm.verifyContracts(async (address, args) => {
        if (args.via === 'buildfile') {
          const { contract: _, ...rest } = args;
          console.log(`[${tag}] ${desc} ${address}:`, rest);
        } else {
          console.log(`[${tag}] ${desc} ${address}:`, args);
        }
        return verify;
      });

      if (noVerifyImpl) {
        // Don't even try if --no-verify-impl
      } else {
        // Maybe verify the comet impl too
        const comet = await dm.getContractOrThrow('comet');
        const cometImpl = await dm.getContractOrThrow('comet:implementation');
        const configurator = await dm.getContractOrThrow('configurator');
        const config = await configurator.getConfiguration(comet.address);
        const args: VerifyArgs = {
          via: 'artifacts',
          address: cometImpl.address,
          constructorArguments: [config]
        };
        console.log(`[${tag}] ${desc} ${cometImpl.address}:`, args);
        if (verify) {
          await dm.verifyContract(args);
        }
      }
    }
  });

task('publish', 'Verifies a known contract at an address, given its args')
  .addParam('address', 'The address to publish')
  .addParam('deployment', 'The deployment to use to verify', '')
  .addVariadicPositionalParam('constructorArguments', 'The contract args', [])
  .setAction(async ({ address, constructorArguments, deployment }, env) => {
    const network = env.network.name;
    const deployment_ = deployment || getDefaultDeployment(env.config, network);
    const tag = `${network}/${deployment_}`;
    const dm = new DeploymentManager(network, deployment_, env);
    const args: VerifyArgs = {
      via: 'artifacts',
      address,
      constructorArguments,
    };
    console.log(`[${tag} ${address}:`, args);
    await dm.verifyContract(args);
  });

task('gen:migration', 'Generates a new migration')
  .addPositionalParam('name', 'name of the migration')
  .addParam('deployment', 'The deployment to generate the migration for')
  .setAction(async ({ name, deployment }, env) => {
    const network = env.network.name;
    const dm = new DeploymentManager(
      network,
      deployment,
      env,
      {
        writeCacheToDisk: true,
        verificationStrategy: 'lazy',
      }
    );
    const file = await dm.generateMigration(name);
    console.log(`Generated migration ${network}/${deployment}/${file}`);
  });

task('migrate', 'Runs migration')
  .addPositionalParam('migration', 'name of migration')
  .addOptionalParam('impersonate', 'the governor will impersonate the passed account for proposals [only when simulating]')
  .addParam('deployment', 'The deployment to apply the migration to')
  .addFlag('prepare', 'runs preparation [defaults to true if enact not specified]')
  .addFlag('enact', 'enacts migration [implies prepare]')
  .addFlag('simulate', 'only simulates the blockchain effects')
  .addFlag('tenderly', 'use tenderly to simulate the migration')
  .addFlag('tenderlyVnet', 'use a Tenderly Virtual TestNet to execute the migration as real transactions')
  .addFlag('overwrite', 'overwrites artifact if exists, fails otherwise')
  .setAction(
    async (
      {
        migration: migrationName,
        prepare,
        enact,
        simulate,
        tenderly,
        tenderlyVnet,
        overwrite,
        deployment,
        impersonate,
      },
      env
    ) => {
      const network = env.network.name;
      const loaded = await loadTaskMigration(network, deployment, migrationName, enact, simulate);
      if (!loaded) return;
      const { migration } = loaded;

      const maybeForkEnv = simulate ? await getForkEnv(env, deployment) : env;
      const dm = new DeploymentManager(
        network,
        deployment,
        maybeForkEnv,
        {
          writeCacheToDisk: !simulate || overwrite, // Don't write to disk when simulating, unless overwrite is set
          verificationStrategy: 'eager', // We use eager here to verify contracts right after they are deployed
          saveBytecode: tenderly || tenderlyVnet, // Save bytecode to cache if a tenderly simulation mode is enabled
        },
      );

      await dm.spider();

      let governanceDm: DeploymentManager;
      const base = env.config.scenario.bases.find(b => b.network === network && b.deployment === deployment);
      if (!base) throw new Error(`No scenario base for ${network}/${deployment}`);
      const isBridgedDeployment = base.auxiliaryBase !== undefined;
      const governanceBase = isBridgedDeployment ? env.config.scenario.bases.find(b => b.name === base.auxiliaryBase) : undefined;

      if (governanceBase) {
        const governanceEnv = await hreForBase(governanceBase, simulate);
        governanceDm = new DeploymentManager(
          governanceBase.network,
          governanceBase.deployment,
          governanceEnv,
          {
            writeCacheToDisk: !simulate || overwrite, // Don't write to disk when simulating, unless overwrite is set
            verificationStrategy: 'eager', // We use eager here to verify contracts right after they are deployed
            saveBytecode: tenderly || tenderlyVnet
          },
        );
        await governanceDm.spider();
      } else {
        governanceDm = dm;
      }

      migrationStarted();
      if (impersonate && !simulate) {
        throw new Error('Cannot impersonate an address if not simulating a migration. Please specify --simulate to simulate.');
      } else if (impersonate && simulate) {
        const signer = await impersonateAddress(governanceDm, impersonate, 10n ** 18n);
        governanceDm._signers.unshift(signer);
      }

      if(simulate) {
        console.log('Simulating migration without verification');
        dm.setVerificationStrategy('lazy');
        governanceDm.setVerificationStrategy('lazy');
      }

      const attempt = await beginProposalAttempt(loaded, migrationName, dm, governanceDm);
      if (attempt.stop) return;
      if (!prepare && !enact) {
        prepare = true;
      }

      await runMigration(dm, governanceDm, prepare, enact, migration, overwrite, tenderly, tenderlyVnet, attempt.record, attempt.track);
    }
  );

task('deploy_and_migrate', 'Runs deploy and migration')
  .addPositionalParam('migration', 'name of migration')
  .addOptionalParam('impersonate', 'the governor will impersonate the passed account for proposals [only when simulating]')
  .addFlag('simulate', 'only simulates the blockchain effects')
  .addFlag('noDeploy', 'skip the actual deploy step')
  .addFlag('noVerify', 'do not verify any contracts')
  .addFlag('noVerifyImpl', 'do not verify the impl contract')
  .addFlag('overwrite', 'overwrites cache')
  .addFlag('prepare', 'runs preparation [defaults to true if enact not specified]')
  .addFlag('enact', 'enacts migration [implies prepare]')
  .addParam('deployment', 'The deployment to deploy')
  .setAction(
    async ({ migration: migrationName, prepare, enact, simulate, overwrite, deployment, impersonate, noDeploy, noVerify, noVerifyImpl }, env) => {
      const network = env.network.name;
      const loaded = await loadTaskMigration(network, deployment, migrationName, enact, simulate);
      if (!loaded) return;
      const { migration } = loaded;

      const maybeForkEnv = simulate ? await getForkEnv(env, deployment) : env;
      const tag = `${network}/${deployment}`;
      const dm = new DeploymentManager(
        network,
        deployment,
        maybeForkEnv,
        {
          writeCacheToDisk: !simulate || overwrite, // Don't write to disk when simulating, unless overwrite is set
          verificationStrategy: simulate? 'lazy' : 'eager',
        }
      );

      const base = env.config.scenario.bases.find(b => b.network === network && b.deployment === deployment);
      if (!base) throw new Error(`No scenario base for ${network}/${deployment}`);
      const governanceBase = base.auxiliaryBase === undefined
        ? undefined
        : env.config.scenario.bases.find(b => b.name === base.auxiliaryBase);
      const governanceDm = governanceBase
        ? new DeploymentManager(governanceBase.network, governanceBase.deployment, await hreForBase(governanceBase, simulate), {
          writeCacheToDisk: !simulate || overwrite,
          verificationStrategy: 'eager',
        })
        : dm;
      const attempt = await beginProposalAttempt(loaded, migrationName, dm, governanceDm);
      if (attempt.stop) return;

      if (noDeploy) {
        // Don't run the deploy script
      } else {
        try {
          const overrides = undefined; // TODO: pass through cli args
          const delta = await dm.runDeployScript(overrides ?? { allMissing: true });
          console.log(`[${tag}] Deployed ${dm.counter} contracts, spent ${dm.spent} Ξ`);
          console.log(`[${tag}]\n${dm.diffDelta(delta)}`);
        } catch (e) {
          console.log(`[${tag}] Failed to deploy with error: ${e}`);
          throw e;
        }
      }

      const verify = noVerify ? false : !simulate;
      const desc = verify ? 'Verify' : 'Would verify';
      if (noVerify && simulate) {
        // Don't even print if --no-verify is set with --simulate
      } else {
        await dm.verifyContracts(async (address, args) => {
          if (args.via === 'buildfile') {
            const { contract: _, ...rest } = args;
            console.log(`[${tag}] ${desc} ${address}:`, rest);
          } else {
            console.log(`[${tag}] ${desc} ${address}:`, args);
          }
          return verify;
        });

        if (noVerifyImpl) {
          // Don't even try if --no-verify-impl
        } else {
          // Maybe verify the comet impl too
          const comet = await dm.getContractOrThrow('comet');
          const cometImpl = await dm.getContractOrThrow('comet:implementation');
          const configurator = await dm.getContractOrThrow('configurator');
          const config = await configurator.getConfiguration(comet.address);
          const args: VerifyArgs = {
            via: 'artifacts',
            address: cometImpl.address,
            constructorArguments: [config]
          };
          console.log(`[${tag}] ${desc} ${cometImpl.address}:`, args);
          if (verify) {
            await dm.verifyContract(args);
          }
        }
      }
      await dm.spider();

      if (governanceBase) await governanceDm.spider();

      migrationStarted();
      if (impersonate && !simulate) {
        throw new Error('Cannot impersonate an address if not simulating a migration. Please specify --simulate to simulate.');
      } else if (impersonate && simulate) {
        const signer = await impersonateAddress(governanceDm, impersonate, 10n ** 18n);
        governanceDm._signers.unshift(signer);
      }

      if (!prepare && !enact) {
        prepare = true;
      }

      await runMigration(dm, governanceDm, prepare, enact, migration, overwrite, false, false, attempt.record, attempt.track);
    });
