# Recording governance proposals

For a new migration, add a `pending` entry to the deployment's `migrations.json`.
For a live governance submission, declare `proposal: { destinationActions: [] }`
and return the `governor.propose(...)` transaction from `enact` before waiting
for its receipt. For a bridged proposal, list the zero-based indexes of all
bridge actions in `destinationActions`. The CLI waits for confirmation and
checks the declaration against recognized bridge calls in the proposal
before recording it. Include actions for any other bridges in the declaration
and review their execution evidence manually.

A missing entry or `needs-review` blocks the CLI's enact command and scenario
runs for that migration. Verify historical migrations before assigning a status.
Prepare-only commands still work for migrations without a registry entry.

## Shared submission journal

Before enabling tracked migrations, provision a dedicated GitHub branch for
the journal (for example, `deployment-journals`). Set the repository variable
`DEPLOYMENT_JOURNAL_REF` to that branch. Enact Migration uses the workflow token
with Contents write access.
For local runs, set `DEPLOYMENT_JOURNAL_REPOSITORY` to the same owner/repository,
`DEPLOYMENT_JOURNAL_REF` to the same branch, and `DEPLOYMENT_JOURNAL_TOKEN` to a
token with Contents write access. Keep its value out of Git.

The CLI creates a journal entry before preparing or deploying for a tracked
enact. It adds the transaction hash as soon as the sender returns it. A later
run with a recorded hash can recover the registry entry from the confirmed
receipt without submitting again.

When `govDm.propose(...)` submits a proposal, the transaction journal records
the hash as soon as the RPC returns it. If writing that hash to the migration
journal fails, rerun the same migration. The CLI reads the hash from the
transaction journal, verifies the confirmed receipt and proposer, and updates
the migration journal and registry. Without confirmed transaction evidence,
the command stops for review.

### Recovering an interrupted enactment

Wait for the original run to finish and coordinate with anyone else running
the migration. Open `migration-attempts/<network>/<deployment>/<migration>.json`
on the branch configured by `DEPLOYMENT_JOURNAL_REF`. Use the governance chain
and governor in that record when looking up a transaction. These can differ
from the migration's deployment network.

- **A hash is available.** If the journal lacks it, look for
  `Migration <name>: submitted transaction <hash>` in the workflow logs, then
  check the signer's transaction history on the governance chain. Verify the
  hash belongs to this attempt and the confirmed receipt contains the expected
  `ProposalCreated` event from the recorded governor. Add the verified hash to
  `transactionHash` in the existing journal file if it is missing. Keep the
  other fields. Run the same migration with `--enact` using the same journal
  and a checkout where its registry entry is still `pending`. The CLI
  recovers the registry entry from the receipt, then stops before preparing,
  deploying or submitting. In GitHub Actions, keep **Simulate** off for
  receipt recovery and review the uploaded registry artifact.
- **The attempt stopped before submission.** If the logs and signer records
  establish that submission never started, review any preparation or deployment
  completed by the original run before retrying. Remove that attempt file in a
  commit on the journal branch so its history remains available. Run again only
  after confirming the registry entry is still `pending` and that no other
  operator is handling the attempt.
- **The outcome is unclear.** Leave the attempt in the journal and coordinate
  a review. A missing log line or receipt alone gives insufficient evidence to
  retry. For a known pending transaction, wait for its outcome. Reverted or
  replaced transactions and receipts that fail verification require manual review.

## Synchronizing status

Run `yarn hardhat migrations:sync --network mainnet --deployment usdc` to
preview changes. Add `--write-registry` to save them locally. The task reads
chain state and execution events. For bridge actions with a known destination
proposal and creation transaction in `destinationProposals`, it verifies the
payload and checks execution. It does not discover new destination proposals.
Keep a migration pending on L2 until every declared action has execution
evidence. The preview uses the configured RPC providers, including historical
state when locating execution events.
Pass `--verify-final` to check the stored `executed` and `failed-on-l2` outcomes
against chain evidence. A discrepancy stops the command for manual review.

## Validating registry files

Run `yarn ts-node scripts/validate-migration-registries.ts` to validate all saved
registries. On pull requests, CI also checks that every new migration script
has a `{ "status": "pending" }` entry in its deployment registry and that a
registry stays in place while that deployment still has migration scripts.
To run the pull request check locally, stage any new scripts and set
`MIGRATION_REGISTRY_BASE_REF` to the commit where your branch diverged from
the target branch.

A `pending` entry needs no transaction data. Entries marked `executed` or `failed-on-l2` need
the L1 execution transaction hash and an explicit `expectedDestinationActions` list.
Use `[]` for L1-only proposals. An `executed` entry needs execution evidence
for every listed action, and a `failed-on-l2` entry needs evidence of at least
one expired action. Use synchronization to compare proposal status with
on-chain evidence.
