# Bridge Receiver

How governance reaches markets on L2s and sidechains: the bridge receiver queues proposals bridged from mainnet governance in the chain's local timelock and executes them, in the order set on mainnet for proposals sent as a batch.

> Reference contracts: [`BaseBridgeReceiver`](../contracts/bridges/BaseBridgeReceiver.sol) (shared logic), [`SweepableBridgeReceiver`](../contracts/bridges/SweepableBridgeReceiver.sol) (token recovery), the chain receivers in [`contracts/bridges/`](../contracts/bridges/), and the interfaces in [`contracts/interfaces/bridges/`](../contracts/interfaces/bridges/).

---

## Table of Contents

1. [Overview](#1-overview)
2. [Proposal Lifecycle](#2-proposal-lifecycle)
3. [Ordered Batches](#3-ordered-batches)
4. [Deployment](#4-deployment)
5. [Replacing the Receiver](#5-replacing-the-receiver)
6. [Sweeping](#6-sweeping)
7. [Reference](#7-reference)

---

## 1. Overview

Markets on L2s have no governor of their own. Proposals are voted on mainnet, and the mainnet Timelock sends the L2 transactions through the chain's bridge to the market's bridge receiver. The receiver queues them in a **local timelock** on the L2. That local timelock governs the market (Comet, Configurator, CometProxyAdmin, ...), and the bridge receiver is its admin.

```mermaid
flowchart LR
    G["Governor Bravo<br/>(mainnet)"] --> T["Timelock<br/>(mainnet)"]
    T -- "bridge message" --> B["Chain bridge"]
    B --> R["Bridge receiver<br/>(L2)"]
    R -- "queue / execute" --> L["Local timelock<br/>(L2)"]
    L --> M["Market contracts"]
```

| Role | Who | Can |
|---|---|---|
| **Governing timelock** | The mainnet Timelock, fixed at deployment | Send proposals. Messages from any other sender are rejected |
| **Local timelock** | The L2 Timelock, fixed at deployment, with the receiver as its admin | Run proposal transactions. It is the only caller of the sweep functions and the chain-specific setters |
| **Anyone** | | Execute a queued proposal from its eta, in batch order for proposals of a batch; accept the timelock admin role for a receiver that is its pending admin |

Each chain has its own receiver contract, which only differs in how the bridge delivers the message. Every entry point ends in the shared `processMessage`, which rejects a message whose sender isn't the governing timelock:

| Chain | Contract | Message arrives through | Sweepable |
|---|---|---|---|
| Arbitrum | `ArbitrumBridgeReceiver` | `fallback`, called by the aliased governing timelock (retryable ticket) | Yes |
| Optimism, Base, Mantle, Unichain | `OptimismBridgeReceiver` | `fallback`, called by the L2 cross-domain messenger; the sender comes from `xDomainMessageSender()` | Yes |
| Polygon | `PolygonBridgeReceiver` | `processMessageFromRoot`, called by `fxChild` | No |
| Scroll | `ScrollBridgeReceiver` | `fallback`, called by the L2 messenger; the sender comes from `xDomainMessageSender()` | Yes |
| Linea | `LineaBridgeReceiver` | `fallback`, called by the message service; the sender comes from `sender()` | Yes |
| Ronin | `RoninBridgeReceiver` | `ccipReceive`, called by the CCIP router for messages from mainnet | Yes |

<div align="right"><a href="#table-of-contents">⬆ Back to Table of Contents</a></div>

---

## 2. Proposal Lifecycle

A bridged message is `abi.encode(targets, values, signatures, calldatas)`, the same transaction format as a Governor Bravo proposal. A message can also carry a batch id, a position and a batch size after the four arrays, to execute in a fixed order with the other proposals of its batch (see [section 3](#3-ordered-batches)).

**Queueing.** `processMessage` checks the four arrays have the same length (`BadData`), queues each transaction in the local timelock with `eta = block.timestamp + localTimelock.delay()`, stores the proposal under the next id and emits `ProposalCreated`. A transaction that is already queued with the same eta, for example one repeated in the message, reverts the whole message with `TransactionAlreadyQueued`.

**Execution.** Anyone can call `executeProposal(id)` from the eta until `eta + GRACE_PERIOD`, where `GRACE_PERIOD` is the local timelock's. Each transaction runs through the timelock's `executeTransaction`, and the receiver emits `ProposalExecuted`. If any transaction reverts, the whole call reverts and the proposal stays queued. Before the eta, the timelock rejects the call with its own `Transaction hasn't surpassed time lock.` message.

Proposals outside any batch execute independently of each other, in whatever order callers pick once their etas pass.

```mermaid
stateDiagram-v2
    [*] --> Queued: processMessage
    Queued --> Executed: executeProposal, from eta to eta + GRACE_PERIOD
    Queued --> Expired: eta + GRACE_PERIOD passes
```

`state(id)` checks executed first, then the grace period. The `ProposalState` values are `Queued = 0`, `Expired = 1` and `Executed = 2`.

<div align="right"><a href="#table-of-contents">⬆ Back to Table of Contents</a></div>

---

## 3. Ordered Batches

The order in which mainnet sends bridged proposals is not the order in which they run on the L2:

- bridges don't guarantee that messages land in the order they were sent. For example, an Arbitrum retryable ticket whose automatic redemption fails can be redeemed later by anyone;
- execution is open to anyone, so even proposals that landed in order can be executed in another one.

Proposals that depend on each other, such as a Configurator change and the `deployAndUpgradeTo` that deploys it, are sent as a **batch**. The proposals of a batch execute on the L2 only once all of them are queued, and only in the order set on mainnet, whatever order they arrive in.

**Message format.** A message of a batch is the usual four arrays followed by three values:

```ts
utils.defaultAbiCoder.encode(
  ['address[]', 'uint256[]', 'string[]', 'bytes[]', 'bytes32', 'uint256', 'uint256'],
  [targets, values, signatures, calldatas, batchId, index, size]
);
```

| Field | Meaning |
|---|---|
| `batchId` | Identifier shared by all proposals of the batch. Non-zero, and never used for an earlier batch on that receiver |
| `index` | Zero-based position of the proposal in the batch: the proposal at `index` executes after the one at `index - 1` |
| `size` | Number of proposals in the batch, the same in every message of the batch, from 1 to 256 |

The receiver tells the two formats apart by the first word of the message, which `abi.encode` sets to the size of the encoding head: `0x80` for the four arrays, `0xe0` for a batched message. Any other layout reverts with `BadData`. Both start with zero bytes, so on the chains whose receiver takes messages through `fallback`, neither can be mistaken for a function call.

The messages of a batch usually come from one mainnet proposal, one bridge message per position. The receiver only looks at the batch fields, so they can also come from several mainnet proposals.

**Queueing a batched message.** On top of the checks of [section 2](#2-proposal-lifecycle):

- `batchId` must be non-zero, `index` below `size`, and `size` at most 256. The first message of a batch sets its size, and later ones must carry the same (`BadData`);
- the position must not be queued already (`BatchPositionAlreadyQueued`). That rejects a message delivered twice, a second message for the same position, and a batch id reused after its batch completed;
- the proposal stores its `batchId` and `batchIndex`, the batch marks the position queued, and the receiver emits `ProposalBatched(id, batchId, index, size)` right after `ProposalCreated`.

**Executing a proposal of a batch.** `executeProposal(id)` additionally requires:

1. every position of the batch to be queued (`BatchIncomplete`);
2. the proposals at all earlier positions to be executed (`ProposalOutOfOrder`).

Each proposal keeps its own eta from the time it was queued, so a position whose turn has come still waits for its eta.

```mermaid
sequenceDiagram
    participant Bridge
    participant R as Bridge receiver
    participant Anyone
    Bridge->>R: position 1 of 2 → proposal 7
    Anyone->>R: executeProposal(7)
    R-->>Anyone: BatchIncomplete
    Bridge->>R: position 0 of 2 → proposal 8
    Anyone->>R: executeProposal(7)
    R-->>Anyone: ProposalOutOfOrder
    Anyone->>R: executeProposal(8) (position 0)
    Anyone->>R: executeProposal(7) (position 1)
```

Ordering is per batch only. Batches don't wait for each other, and proposals outside any batch execute independently, even while a batch is in progress.

**Tracking a batch.** `batches(batchId)` returns the batch `size`, its `queuedPositions` (bit `i` is set once position `i` is queued) and its `executedCount`, which is also the next position to execute. `batchQueuedCount(batchId)` returns the number of queued positions. `proposals(id)` returns the `batchId` and `batchIndex` of a proposal, both zero outside any batch. The receiver doesn't map positions to proposal ids; `ProposalBatched`, indexed by `batchId`, gives the id at each position.

> **Note:** a batch only moves forward. If a proposal of a batch expires before it executes, the positions after it can never execute. A proposal whose transactions revert stays queued and blocks the batch until it succeeds or expires. Either way, the rest has to be sent again under a new batch id.

<div align="right"><a href="#table-of-contents">⬆ Back to Table of Contents</a></div>

---

## 4. Deployment

Every receiver takes its chain-specific arguments (fxChild, messenger, message service or router; none on Arbitrum) followed by `govTimelock` and `localTimelock`. Both must be non-zero (`ZeroValue`). The two timelocks are immutable: a receiver serves one local timelock for its whole life.

The constructor reads `localTimelock.admin()`, so the local timelock must already be deployed when the receiver is created:

- **New chain.** Deploy the local timelock with the receiver's predicted address as admin, then the receiver. The constructor sees that it is already the admin and sets `adminAccepted`, so `acceptLocalTimelockAdmin` can never be used on it.
- **Existing timelock.** The receiver starts with `adminAccepted = false` and takes the admin role over as described in [section 5](#5-replacing-the-receiver).

```ts
// New chain: the receiver is the deployer's next contract after the timelock
const receiverAddress = utils.getContractAddress({ from: deployer.address, nonce: (await deployer.getTransactionCount()) + 1 });
const localTimelock = await dm.deploy('timelock', 'vendor/Timelock.sol', [receiverAddress, delay, gracePeriod, minimumDelay, maximumDelay]);
const bridgeReceiver = await dm.deploy('bridgeReceiver', 'bridges/arbitrum/ArbitrumBridgeReceiver.sol', [govTimelock, localTimelock.address]);
```

The local development deployment ([`deployments/hardhat/dai/deploy.ts`](../deployments/hardhat/dai/deploy.ts)) follows this order. The deploy scripts of the live L2 markets predate it and still call the removed `initialize`, so they must be updated before the next new chain is deployed.

<div align="right"><a href="#table-of-contents">⬆ Back to Table of Contents</a></div>

---

## 5. Replacing the Receiver

A chain moves to a new receiver (for example, to get ordered batches on an existing market) by keeping its local timelock and handing the timelock's admin role over:

1. Deploy the new receiver with the existing local timelock as `localTimelock`.
2. Through the current receiver, a proposal calls `localTimelock.setPendingAdmin(newReceiver)`.
3. Anyone calls `newReceiver.acceptLocalTimelockAdmin()`. The same proposal can also do it as its **last** transaction: `[localTimelock.setPendingAdmin(newReceiver), newReceiver.acceptLocalTimelockAdmin()]`. It has to be last, because the current receiver stays the admin until the accept, and it is the one executing the proposal's transactions.

`acceptLocalTimelockAdmin` works once (`AdminAlreadyAccepted` afterwards), and only while the receiver is the timelock's pending admin (otherwise the timelock rejects it). It is safe to leave open to anyone: the timelock is fixed at deployment, and only governance can make the receiver its pending admin.

The timelock keeps its address, so whatever it governs (the Comet governor, the ProxyAdmin owner, ...) doesn't change. After the handover:

- mainnet proposals must address the new receiver, and the market's `bridgeReceiver` root has to be updated so tooling finds it;
- proposals still queued on the old receiver can't be executed, because it is no longer the timelock's admin. Let them land before the handover, or send them again through the new receiver. The same goes for a batch: send all of it to one receiver.

<div align="right"><a href="#table-of-contents">⬆ Back to Table of Contents</a></div>

---

## 6. Sweeping

Every receiver except Polygon's extends `SweepableBridgeReceiver`, which recovers tokens sent to the receiver by mistake. Only the local timelock can call these functions (`Unauthorized`), so a sweep is a proposal:

- `sweepToken(recipient, asset)` sends the receiver's whole balance of an ERC-20, including non-standard tokens whose `transfer` returns nothing. It reverts with `TransferOutFailed` if `transfer` returns `false`.
- `sweepNativeToken(recipient)` sends the receiver's whole native balance. It reverts with `FailedToSendNativeToken` if the recipient rejects it.

<div align="right"><a href="#table-of-contents">⬆ Back to Table of Contents</a></div>

---

## 7. Reference

**Functions** (`BaseBridgeReceiver`, declared in `IBaseBridgeReceiver`)

| Function | Caller | Effect |
|---|---|---|
| `constructor(govTimelock, localTimelock)` | Deployer | Sets the timelocks; sets `adminAccepted` if already the timelock admin |
| `acceptLocalTimelockAdmin()` | Anyone, once | Accepts the local timelock admin role |
| `executeProposal(id)` | Anyone | Executes a queued proposal from its eta; a proposal of a batch only once the batch is queued and its previous positions executed |
| `state(id)` | View | `Queued`, `Expired` or `Executed` |
| `batches(batchId)` | View | `size`, `queuedPositions` (bit `i` set once position `i` is queued) and `executedCount` |
| `batchQueuedCount(batchId)` | View | Number of queued positions of the batch, zero for an unknown batch |
| `govTimelock()`, `localTimelock()`, `adminAccepted()`, `proposalCount()`, `proposals(id)` | View | Configuration and proposal data; `proposals(id)` returns `id`, `eta`, `executed`, `batchId`, `batchIndex` |

**Errors** (`IBaseBridgeReceiverErrors`, plus the two of `SweepableBridgeReceiver`)

| Error | When |
|---|---|
| `AdminAlreadyAccepted` | `acceptLocalTimelockAdmin` was already used, or the receiver was deployed as the admin |
| `BadData` | The arrays of a bridged message differ in length, the message has an unknown layout, or its batch data is invalid (zero batch id, index out of the batch, size above 256, or a size different from the batch's) |
| `BatchIncomplete` | Executing a proposal of a batch before every position is queued |
| `BatchPositionAlreadyQueued` | A batched message for a position that is already queued |
| `InvalidProposalId` | Proposal id is zero or above `proposalCount` |
| `ProposalNotExecutable` | Executing a proposal that is executed or expired |
| `ProposalOutOfOrder` | Executing a proposal of a batch before its previous positions |
| `TransactionAlreadyQueued` | A transaction of the message is already queued with the same eta |
| `Unauthorized` | A message not from the governing timelock, or a timelock-only function called by someone else |
| `ZeroValue` | A zero address passed to the constructor |
| `TransferOutFailed` / `FailedToSendNativeToken` | A sweep failed |

The chain receivers add their own errors for a wrong bridge caller (`InvalidChild`, `InvalidCrossDomainMessenger`, `InvalidL2Messenger`, `InvalidRouter`, `InvalidChainSelector`).

**Events** (`IBaseBridgeReceiverEvents`): `ProposalCreated`, `ProposalBatched` (right after `ProposalCreated`, for a proposal of a batch) and `ProposalExecuted`.

**Tests**

- Unit tests: [`test/bridges/`](../test/bridges/), one file per function (`constructor`, `process-message`, `execute-proposal`, `state`, `accept-local-timelock-admin`, and `sweep` for both sweep functions), plus `process-batched-message` and `execute-batched-proposal` for batches.
- Scenarios: [`scenario/BridgeReceiverOrderingScenario.ts`](../scenario/BridgeReceiverOrderingScenario.ts) executes a batch delivered out of order (a Configurator change, then the upgrade that deploys it) in the order set on mainnet, and a proposal outside any batch while a batch is pending. It runs on deployments whose receiver supports batches, currently the local `development` base. [`scenario/CrossChainGovernanceScenario.ts`](../scenario/CrossChainGovernanceScenario.ts) relays and executes a proposal on every bridged base, and runs the receiver handover on Polygon, Arbitrum and Scroll.

<div align="right"><a href="#table-of-contents">⬆ Back to Table of Contents</a></div>
