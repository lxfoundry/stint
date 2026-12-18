# Stage 10: Gate Restarts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or
> executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** A gate that restarts restores from the chain the sessions still running on its terms, with their timers, and
closes those whose paid time ran out meanwhile ([#36](https://github.com/lxfoundry/stint/issues/36)).

**Architecture:**
- **The chain is the record.** The gate keeps its sessions in memory, and everything a timer needs is in the session
  account: the terms, `paid_until`, the receiver authorizer, whether it has ended. A restart loses only what the gate held
  in memory alone: when the last connection dropped, an outage, the `jti` cache, the sessions it ended.
- **One listing, then the checks of an adopted session.** `listSessions` asks the node for the running accounts whose
  `receiver_authorizer` is the gate's key, with four filters, the most a node accepts: the account's size, its
  discriminator, that field, and `ended_at = 0`. The answer can come from another endpoint (a scan endpoint), which is
  asked for an answer no older than the slot of the gate's own node (`minContextSlot`), and is not trusted: the gate keeps
  what passes check 4, waits its bound on a node's lag, then reads each session again from its own node, as a connect that
  adopts a session does. A listed session that its own node does not show leaves the pass incomplete.
- **A restored session is tracked as an open one is.** The resource is found again with the adapter's `locate()`, or
  started with `provision()` when there is none (a connect that adopts a session does the same); the gate subscribes to the account and sets the end timer. The idle timer
  starts from the restore, since how long the session went without a connection is not known.
- **An expired session is closed without its resource.** Its `paid_until` passed while the gate was down: the end timer's
  `AtExpiry` close runs at once, and `teardown` cleans up what the earlier process may have left.
- **The routes do not wait for the restore,** which runs in the background. A close, a top-up or an admin command for a
  session the gate does not track yet waits for the first pass, 10 s more than its wait on a node's lag at most. A connect
  does not wait: it adopts the session.
- **A failed pass is run again** on the end timer's retry waits, until `maxSeconds` after the start: by then every session
  that was running at the restart has run out of paid time, and the sweeper settles it. A listing or a read that has not
  answered within 30 s fails the pass, so that an endpoint that never answers cannot stall the restore. After a complete
  pass, the adapter's `reconcile()` hears once which sessions the gate tracks, so that it can stop what no session holds
  any more.
- **The example seller closes at start-up only what its gate will not restore:** a session left on other terms.

**Tech Stack:** TypeScript 7.0.2, vitest 5.0.5, `@solana/kit` 8.5.0; Surfpool 1.6.1 and Kora 2.0.5 for the end-to-end
tests.

**Spec:** `docs/specs/stint-system.md`: section 7.3 (the bullet "Restarts"), 7.6 (`locate` and `reconcile`), 7.8
("Restarts with several instances") and 12.7 (scenario 23).

**Base:** `main`. Branch `feat/gate-restarts` from it.

## Global Constraints

- Platform: Linux x86-64; on Windows, everything runs inside WSL 2. Run every command from the repository root,
  inside WSL. Keep scratch files under the home directory or a git-ignored folder of the repository, not `/tmp`.
- **A listing is never older than the gate's own node:** a scan endpoint gets `minContextSlot`. A pass that lists a session
  its own node does not show is not complete, and `reconcile()` waits for one that is.
- **What the listing names is never trusted.** A listed session is tracked only once the gate's own node has returned it,
  after the wait on a node's lag, still running, still on the gate's terms (check 4 of section 7.2, the mint included),
  and not one this gate has ended. What it leaves out cannot be checked: `reconcile()` relies on the listing being
  complete, so a scan endpoint is one the operator trusts (section 7.3).
- **No call of the restore waits for ever:** a listing or a read that has not answered within 30 s fails the pass. A stop
  clears those bounds.
- **A session the gate already tracks is left as it is:** a pass never tracks a session twice, and an open or a connect
  during the pass joins its restore.
- **A restored session never gets its resource after its paid time:** neither `locate()` nor `provision()` runs for it.
- **The restore ends when the gate stops,** and then tracks nothing more.
- **No secrets in any log.** A failed listing's error goes through `redactUrls`: a node's URL can carry a key.
- `restoreSessions: false` turns the restore off: for gates that share a receiver authorizer with other running gates
  (section 7.8).
- The program does not change: there is nothing to deploy on devnet.

## What this builds, and what it leaves out

Builds:
- `GateChain.listSessions`, on the RPC chain, with an optional scan endpoint.
- The restore in `createGate`: the passes, the wait of the routes for the first one, the retries, `restoreSessions`.
- `ResourceAdapter.locate` and `ResourceAdapter.reconcile`.
- The example seller's start-up close, limited to sessions on other terms, and its gate's scan endpoint.
- Scenario 23, required.

Leaves out:
- Restoring what was only in memory: how long a session had been without a connection, an outage, the `jti` cache.
- Several gate instances that share a receiver authorizer: each would restore the others' sessions
  ([#35](https://github.com/lxfoundry/stint/issues/35), scenario 11).
- A `locate()` for the example stream: it holds no state outside the gate's process, so `provision()` starts it again.

## File structure

| File | Change |
|---|---|
| `packages/gate/src/chain.ts`, `src/index.ts` | `listSessions` and `ListedSession`; `createRpcChain`'s scan endpoint |
| `packages/gate/src/types.ts` | `locate`, `reconcile`, `restoreSessions` |
| `packages/gate/src/gate.ts` | The restore |
| `packages/gate/test/harness.ts` | The harness lists sessions, and can make the listing, a read, `locate` and `reconcile` fail or wait |
| `packages/gate/test/restore.test.ts` | New: the restore |
| `examples/seller/src/{chain,seller,index}.ts` | The start-up close leaves the sessions on the gate's terms; `sellerTerms`; the gate's scan endpoint |
| `e2e/src/targets/services.ts` | The stack's gate lists through the scan endpoint |
| `conformance/src/scenarios/23-gate-restart.ts` | New: scenario 23 |
| `conformance/src/{catalogue,types}.ts` | Scenario 23 is required; `startGate` restores |
| `README.md`, `examples/seller/{README.md,fly.toml}`, `docs/plans/README.md` | The docs |

Changes to existing files are unified diffs against the state the task before left. Saved to a file, each applies with
`git apply <file>`.

---

### Task 1: List a gate's running sessions

**Files:**
- Modify: `packages/gate/src/chain.ts`, `packages/gate/src/index.ts`
- Test: `packages/gate/test/chain.test.ts`

**Interfaces:**
- Consumes: `sessionIn` and `parseBase64RpcAccount`, already in `chain.ts`.
- Produces, from `@lxfoundry/stint-gate`:
  - `ListedSession = { address: Address; stored: Session }`;
  - `GateChain.listSessions?(receiverAuthorizer: Address): Promise<readonly ListedSession[]>`, optional, so a chain of
    another kind can leave it out;
  - `createRpcChain(rpc, subscriptions?, scanRpc = rpc)`: `listSessions` sends its query to `scanRpc`, with the slot
    of `rpc` (`getSlot` at `confirmed`) as `minContextSlot` when `scanRpc` is another node.

- [ ] **Step 1: Write the failing tests**

In `packages/gate/test/chain.test.ts`:

```diff
--- a/packages/gate/test/chain.test.ts
+++ b/packages/gate/test/chain.test.ts
@@ -2,6 +2,7 @@ import {
   SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
   SolanaError,
   generateKeyPairSigner,
+  getAddressEncoder,
   getBase58Decoder,
   getBase64Decoder,
   type Address,
@@ -13,6 +14,7 @@ import {
 import {
   CloseKind,
   EVENT_IX_TAG,
+  SESSION_DISCRIMINATOR,
   STINT_PROGRAM_ADDRESS,
   getClosedEventEncoder,
   getSessionEncoder,
@@ -125,6 +127,116 @@ describe("the RPC chain's session read", () => {
   });
 });
 
+describe("the RPC chain's listing of running sessions (spec §7.3, \"Restarts\")", () => {
+  const [first, second, third, fourth] = [
+    "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDyLb",
+    "So11111111111111111111111111111111111111112",
+    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
+    "SysvarRent111111111111111111111111111111111",
+  ] as [Address, Address, Address, Address];
+
+  /** An RPC whose `getProgramAccounts` answers with `accounts`, owned by the program unless they say otherwise, and records each call. */
+  function rpcListing(accounts: { address: Address; data: Uint8Array; owner?: Address }[]) {
+    const calls: unknown[][] = [];
+    const rpc = {
+      getProgramAccounts: (...params: unknown[]) => ({
+        send: async () => {
+          calls.push(params);
+          return accounts.map(({ address, data, owner }) => ({
+            pubkey: address,
+            account: {
+              data: [getBase64Decoder().decode(data), "base64"],
+              executable: false,
+              lamports: 3_000_000n,
+              owner: owner ?? STINT_PROGRAM_ADDRESS,
+              space: BigInt(data.length),
+            },
+          }));
+        },
+      }),
+    } as unknown as Rpc<SolanaRpcApi>;
+    return { rpc, calls };
+  }
+
+  it("asks for the program's sessions by size, discriminator, receiver_authorizer and ended_at = 0, where the session's layout keeps those fields", async () => {
+    const authorizer = (await generateKeyPairSigner()).address;
+    const data = new Uint8Array(getSessionEncoder().encode({ ...(await sessionArgs()), receiverAuthorizer: authorizer }));
+    const { rpc, calls } = rpcListing([]);
+
+    await createRpcChain(rpc).listSessions!(authorizer);
+
+    expect(calls).toEqual([
+      [
+        STINT_PROGRAM_ADDRESS,
+        {
+          commitment: "confirmed",
+          encoding: "base64",
+          filters: [
+            { dataSize: BigInt(data.length) },
+            { memcmp: { offset: 0n, bytes: getBase58Decoder().decode(SESSION_DISCRIMINATOR), encoding: "base58" } },
+            { memcmp: { offset: 114n, bytes: authorizer, encoding: "base58" } },
+            { memcmp: { offset: 250n, bytes: "11111111", encoding: "base58" } },
+          ],
+        },
+      ],
+    ]);
+    // The offsets are where the encoded session holds the receiver authorizer and `ended_at`.
+    expect(data.slice(114, 146)).toEqual(new Uint8Array(getAddressEncoder().encode(authorizer)));
+    expect(data.slice(250, 258)).toEqual(new Uint8Array(8));
+    expect(data.length).toBe(274);
+  });
+
+  it("returns the running sessions listed, and leaves out what is not one: an ended session, another program's account, data that is not a session", async () => {
+    const authorizer = (await generateKeyPairSigner()).address;
+    const args = { ...(await sessionArgs()), receiverAuthorizer: authorizer };
+    const running = new Uint8Array(getSessionEncoder().encode(args));
+    const ended = new Uint8Array(getSessionEncoder().encode({ ...args, endedAt: 1_800_000_008n, receiverWaiting: 8_000n }));
+    const notSession = running.slice();
+    notSession.fill(0, 0, 8);
+    const { rpc } = rpcListing([
+      { address: first, data: running },
+      { address: second, data: ended },
+      { address: third, data: running, owner: TOKEN_PROGRAM },
+      { address: fourth, data: notSession },
+    ]);
+
+    const listed = await createRpcChain(rpc).listSessions!(authorizer);
+
+    expect(listed).toHaveLength(1);
+    expect(listed[0]!.address).toBe(first);
+    expect(listed[0]!.stored).toMatchObject({ authority: args.authority, receiverAuthorizer: authorizer, deposited: 30_000n });
+  });
+
+  it("lists on the scan endpoint when it is given one, no earlier than the slot of the chain's own RPC, and on its own RPC otherwise", async () => {
+    const own = rpcListing([]);
+    const slots: unknown[][] = [];
+    const ownRpc = { ...own.rpc, getSlot: (...params: unknown[]) => ({ send: async () => (slots.push(params), 9_000n) }) } as unknown as Rpc<SolanaRpcApi>;
+    const scan = rpcListing([]);
+    const authorizer = (await generateKeyPairSigner()).address;
+
+    await createRpcChain(ownRpc, undefined, scan.rpc).listSessions!(authorizer);
+    expect([own.calls.length, scan.calls.length]).toEqual([0, 1]);
+    expect(slots).toEqual([[{ commitment: "confirmed" }]]);
+    expect(scan.calls[0]![1]).toMatchObject({ commitment: "confirmed", minContextSlot: 9_000n });
+
+    await createRpcChain(ownRpc).listSessions!(authorizer);
+    expect([own.calls.length, scan.calls.length]).toEqual([1, 1]);
+    expect(slots).toHaveLength(1);
+    expect(own.calls[0]![1]).not.toHaveProperty("minContextSlot");
+  });
+
+  it("still rejects when the endpoint refuses the query", async () => {
+    const refusing = {
+      getProgramAccounts: () => ({
+        send: async () => {
+          throw new Error("HTTP error (400)");
+        },
+      }),
+    } as unknown as Rpc<SolanaRpcApi>;
+    await expect(createRpcChain(refusing).listSessions!((await generateKeyPairSigner()).address)).rejects.toThrow(/HTTP error \(400\)/);
+  });
+});
+
 /** An account notification as the node sends it, in base64. */
 const notification = (account: { owner: Address; data: Uint8Array }) => ({
   context: { slot: 1n },
```

- [ ] **Step 2: Run them to verify they fail**

```bash
pnpm --filter @lxfoundry/stint-gate exec vitest run test/chain.test.ts
```

Expected: FAIL, 4 of 28 tests (`chain.listSessions is not a function`).

- [ ] **Step 3: The listing**

In `packages/gate/src/chain.ts`:

```diff
--- a/packages/gate/src/chain.ts
+++ b/packages/gate/src/chain.ts
@@ -3,9 +3,11 @@ import {
   containsBytes,
   fetchEncodedAccount,
   isSolanaError,
+  getBase58Decoder,
   parseBase64RpcAccount,
   signature as toSignature,
   type Address,
+  type Base58EncodedBytes,
   type MaybeEncodedAccount,
   type Rpc,
   type RpcSubscriptions,
@@ -23,6 +25,12 @@ import {
 } from "@lxfoundry/stint-program-client";
 import { fetchClosedEvent, findClose } from "@lxfoundry/stint-x402";
 
+/** A running session that the chain lists, with its address. */
+export interface ListedSession {
+  readonly address: Address;
+  readonly stored: Session;
+}
+
 /** The chain reads the gate needs, so tests can replace them. */
 export interface GateChain {
   latestBlockhash(): Promise<{ readonly blockhash: string; readonly lastValidBlockHeight: bigint }>;
@@ -49,6 +57,14 @@ export interface GateChain {
    * Optional: a gate whose chain cannot look a close up compares its session clock with the last `paid_until` it saw.
    */
   lastClose?(session: Address, notCloses?: Set<string>): Promise<ClosedEvent | undefined>;
+  /**
+   * The running sessions whose `receiver_authorizer` is `receiverAuthorizer` (spec §7.3, "Restarts"), at `confirmed`: a
+   * program-account query filtered on the account's size, its discriminator, that field and `ended_at = 0`. An account
+   * listed that does not hold a running session is left out. The endpoint that answers may be a third party's, so the
+   * gate checks the terms of what is listed, and reads each session again on its own node. Optional: a gate whose chain
+   * cannot list restores nothing after a restart.
+   */
+  listSessions?(receiverAuthorizer: Address): Promise<readonly ListedSession[]>;
   /**
    * Follows the account at `session` at `confirmed` (spec §7.3): `onChange` receives the session after each change to the
    * account, or undefined once the address holds no Stint session; `onError` receives a subscription that failed or ended,
@@ -58,6 +74,19 @@ export interface GateChain {
   watchSession?(session: Address, onChange: (stored: Session | undefined) => void, onError: (error: unknown) => void): () => void;
 }
 
+/**
+ * Where a session account stores `receiver_authorizer`: discriminator 8, version 1, bump 1, authority 32, seed 8, mint 32
+ * and receiver 32 come first (`programs/stint/src/state.rs`).
+ */
+const RECEIVER_AUTHORIZER_OFFSET = 114n;
+/**
+ * Where it stores `ended_at`: after the receiver authorizer come the refund owner 32, the rent payer 32, the rate 8, the two
+ * durations 4 each, the start 8, the deposit 8 and the claims 8.
+ */
+const ENDED_AT_OFFSET = 250n;
+/** `ended_at` of a running session, 8 bytes of zero, in base58. */
+const RUNNING = "11111111" as Base58EncodedBytes;
+
 /**
  * The running session an account holds, or undefined: no account, a wallet, an account of another program, a closed one, or
  * a session that has ended.
@@ -69,8 +98,15 @@ function sessionIn(account: MaybeEncodedAccount): Session | undefined {
   return hasEnded(stored) ? undefined : stored;
 }
 
-/** The chain over an RPC client and, to follow session accounts, an RPC subscriptions client. */
-export function createRpcChain(rpc: Rpc<SolanaRpcApi>, subscriptions?: RpcSubscriptions<SolanaRpcSubscriptionsApi>): GateChain {
+/**
+ * The chain over an RPC client and, to follow session accounts, an RPC subscriptions client. `scanRpc` answers the
+ * listing of sessions after a restart, for a node that refuses program-account queries; default `rpc`.
+ */
+export function createRpcChain(
+  rpc: Rpc<SolanaRpcApi>,
+  subscriptions?: RpcSubscriptions<SolanaRpcSubscriptionsApi>,
+  scanRpc: Rpc<SolanaRpcApi> = rpc,
+): GateChain {
   const chain: GateChain = {
     latestBlockhash: async () => (await rpc.getLatestBlockhash({ commitment: "confirmed" }).send()).value,
     // Any address can be asked about: a wallet, or an account of another program, is not a session.
@@ -91,6 +127,33 @@ export function createRpcChain(rpc: Rpc<SolanaRpcApi>, subscriptions?: RpcSubscr
     },
     closedEvent: (signature) => fetchClosedEvent(rpc, signature),
     lastClose: async (session, notCloses) => (await findClose(rpc, session, undefined, notCloses))?.event,
+    async listSessions(receiverAuthorizer) {
+      // A scan endpoint is another node, which may lag behind the gate's own: it answers only once it has reached the slot
+      // the gate's node is at, or refuses, so that the listing leaves out no session that the gate's node shows.
+      const minContextSlot = scanRpc === rpc ? undefined : await rpc.getSlot({ commitment: "confirmed" }).send();
+      const accounts = await scanRpc
+        .getProgramAccounts(STINT_PROGRAM_ADDRESS, {
+          commitment: "confirmed",
+          encoding: "base64",
+          ...(minContextSlot === undefined ? {} : { minContextSlot }),
+          filters: [
+            { dataSize: BigInt(getSessionSize()) },
+            { memcmp: { offset: 0n, bytes: getBase58Decoder().decode(SESSION_DISCRIMINATOR) as Base58EncodedBytes, encoding: "base58" } },
+            { memcmp: { offset: RECEIVER_AUTHORIZER_OFFSET, bytes: receiverAuthorizer as string as Base58EncodedBytes, encoding: "base58" } },
+            // The fourth filter is the last one a node accepts.
+            { memcmp: { offset: ENDED_AT_OFFSET, bytes: RUNNING, encoding: "base58" } },
+          ],
+        })
+        .send();
+      const listed: ListedSession[] = [];
+      for (const { pubkey, account } of accounts) {
+        // Not taken on trust: an account that does not hold a running session of the program is left out. Typed as possibly
+        // missing, the account parses to a `MaybeEncodedAccount`, as a read's does.
+        const stored = sessionIn(parseBase64RpcAccount(pubkey, account as typeof account | null));
+        if (stored) listed.push({ address: pubkey, stored });
+      }
+      return listed;
+    },
   };
   if (!subscriptions) return chain;
   return {
```

In `packages/gate/src/index.ts`:

```diff
--- a/packages/gate/src/index.ts
+++ b/packages/gate/src/index.ts
@@ -3,4 +3,4 @@ export { MIN_ADMIN_KEY_LENGTH, createAdminServer, type AdminAuth, type AdminServ
 export { CLOSE_CODES } from "./types.js";
 export type { EndReason, GateConfig, OutageOutcome, ResourceAdapter, ResourceCloseOutcome, SessionInfo, Timers } from "./types.js";
 export { createFacilitatorClient, type FacilitatorClient } from "./facilitator.js";
-export { createRpcChain, type GateChain } from "./chain.js";
+export { createRpcChain, type GateChain, type ListedSession } from "./chain.js";
```

- [ ] **Step 4: Run the tests to verify they pass**

```bash
pnpm --filter @lxfoundry/stint-gate exec vitest run test/chain.test.ts
```

Expected: PASS, 28 tests.

- [ ] **Step 5: Commit (commit level)**

Run `pnpm typecheck && pnpm test`. Expected: PASS. No scenario covers the listing alone: Task 4's does.

```bash
git add packages/gate
git commit -m "List a gate's running sessions on the chain"
```

---

### Task 2: Restore the sessions when the gate starts

**Files:**
- Modify: `packages/gate/src/types.ts`, `packages/gate/src/gate.ts`
- Test: `packages/gate/test/harness.ts`, `packages/gate/test/lifecycle.test.ts`; `packages/gate/test/restore.test.ts` (new)

**Interfaces:**
- Consumes: `GateChain.listSessions` and `ListedSession` (Task 1); `sessionMatches` and `redactUrls` from
  `@lxfoundry/stint-x402`; the gate's own `hasEnded(session, startedAt)`, which knows the sessions this gate ended.
- Produces:
  - `ResourceAdapter.locate?(session: SessionInfo): Promise<U>`: finds again the resource of a restored session, or of
    one a connect adopts, in place of `provision()`;
  - `ResourceAdapter.reconcile?(sessions: readonly SessionInfo[]): Promise<void>`: called once after a complete pass;
  - `GateConfig.restoreSessions?: boolean`, true by default;
  - the log events `restore` (`{ session, expired }`), `restored` (`{ sessions }`), `restore_failed` (`{ error }`, or
    `{ session, error }` for a read; `the listing did not answer within 30 s`, `the read did not answer within 30 s`,
    `not found on the gate's node`), `restore_given_up` and `reconcile_failed` (`{ error }`).
- In the test harness: `startHarness(timings, options)` takes `restoreSessions` among its timings and `HarnessOptions =
  { before?, locate?, reconcile? }`; the harness has `seller`, `listed`, `readFailures`, `calls.locate`,
  `calls.reconcile`, `fail.list`, `fail.locate`, `fail.reconcile`, `hold.list`, `hold.locate`, `reads.list`; `until`
  is exported.

- [ ] **Step 1: Let the harness list sessions**

The fake chain lists the running sessions it holds for the authorizer, or answers `listed` as it is, when a test sets it,
as an endpoint that is not trusted may; the adapter
gets `locate` and `reconcile` only when a test asks for them; `before` runs once the chain exists and before the gate
starts, so that a test can put sessions on the chain that the gate restores. In `packages/gate/test/harness.ts`:

```diff
--- a/packages/gate/test/harness.ts
+++ b/packages/gate/test/harness.ts
@@ -17,7 +17,16 @@ import {
   type VerifyResponse,
 } from "@lxfoundry/stint-x402";
 import { WebSocket } from "ws";
-import { createGate, type EndReason, type Gate, type GateChain, type GateConfig, type SessionInfo, type Timers } from "../src/index.js";
+import {
+  createGate,
+  type EndReason,
+  type Gate,
+  type GateChain,
+  type GateConfig,
+  type ResourceAdapter,
+  type SessionInfo,
+  type Timers,
+} from "../src/index.js";
 
 export const NOW_MS = 1_800_000_000_000;
 
@@ -75,16 +84,28 @@ export class FakeTimers implements Timers {
   }
 }
 
+/** Waits until `condition` holds, for 2 s at most, then fails naming `what`. */
+export async function until(condition: () => boolean, what: string): Promise<void> {
+  for (let tries = 0; tries < 400 && !condition(); tries++) await new Promise((resolve) => setTimeout(resolve, 5));
+  if (!condition()) throw new Error(`timed out waiting for ${what}`);
+}
+
 export interface Harness {
   readonly url: string;
   readonly gate: Gate;
   readonly server: Server;
   readonly buyer: KeyPairSigner;
   readonly authorizer: KeyPairSigner;
+  /** The seller's wallet, the `payTo` of the gate's offers. */
+  readonly seller: Address;
   readonly calls: {
     verify: PaymentPayload[];
     settle: PaymentPayload[];
     provision: SessionInfo[];
+    /** Each `locate`, when the adapter has one (`HarnessOptions.locate`). */
+    locate: SessionInfo[];
+    /** The sessions each `reconcile` named, when the adapter has one (`HarnessOptions.reconcile`). */
+    reconcile: SessionInfo[][];
     attach: SessionInfo[];
     teardown: EndReason[];
     /** The session of each subscription the gate started. */
@@ -95,13 +116,36 @@ export interface Harness {
   verifyAnswer: VerifyResponse;
   settleAnswer: (payload: PaymentPayload) => SettleResponse;
   sessions: Map<Address, Session>;
+  /** What `listSessions` answers, as it is, as an endpoint that is not trusted may; default the running sessions of `sessions` that name the authorizer. */
+  listed?: Map<Address, Session>;
+  /** Sessions whose next read fails, once each. */
+  readonly readFailures: Set<Address>;
   /** The close `lastClose` finds for each session; a session absent here has no close showing. */
   closes: Map<Address, ClosedEvent>;
   /** The `Closed` event of a close the gate settles: a test changes its amounts. */
   closedEvent: ClosedEvent;
   /** Faults and pauses a test switches on. */
-  fail: { supported: boolean; settleClose: boolean; closedEvent: boolean; provision: boolean; teardown: boolean; watch: boolean; lastClose: boolean };
-  hold: { provision?: Promise<void>; settleClose?: Promise<void>; settleTopUp?: Promise<void>; readSession?: Promise<void>; lastClose?: Promise<void> };
+  fail: {
+    supported: boolean;
+    settleClose: boolean;
+    closedEvent: boolean;
+    provision: boolean;
+    teardown: boolean;
+    watch: boolean;
+    lastClose: boolean;
+    list: boolean;
+    locate: boolean;
+    reconcile: boolean;
+  };
+  hold: {
+    provision?: Promise<void>;
+    settleClose?: Promise<void>;
+    settleTopUp?: Promise<void>;
+    readSession?: Promise<void>;
+    lastClose?: Promise<void>;
+    list?: Promise<void>;
+    locate?: Promise<void>;
+  };
   /** Runs inside the fake facilitator's close, after `hold` and before `fail`: a test changes the chain here. */
   onSettleClose?: () => void;
   /**
@@ -109,7 +153,7 @@ export interface Harness {
    * settlement that answers nothing is a node that does not show the settlement's transaction yet.
    */
   missing: { session: number; closedEvent: number; after: number };
-  reads: { session: number; closedEvent: number; lastClose: number; after: number };
+  reads: { session: number; closedEvent: number; lastClose: number; after: number; list: number };
   /** Rejections that escaped `handleRequest`: the gate must contain its own errors. */
   escaped: unknown[];
   /** The gate's session clock and its timers: the timers run only when a test fires them. */
@@ -127,7 +171,22 @@ export interface Harness {
   readonly chain: GateChain;
 }
 
-export async function startHarness(timings: Pick<GateConfig, "idleCloseSeconds" | "endRetrySeconds" | "readRetry" | "closeOnOutage"> = {}): Promise<Harness> {
+export interface HarnessOptions {
+  /**
+   * Runs once the harness and its fake chain exist, before the gate is created: a test puts sessions on the chain here,
+   * for the gate to restore as it starts, or holds and fails what the restore calls.
+   */
+  readonly before?: (harness: Harness) => void;
+  /** Gives the adapter a `locate`, which records its calls and fails with `fail.locate`. */
+  readonly locate?: boolean;
+  /** Gives the adapter a `reconcile`, which records its calls and fails with `fail.reconcile`. */
+  readonly reconcile?: boolean;
+}
+
+export async function startHarness(
+  timings: Pick<GateConfig, "idleCloseSeconds" | "endRetrySeconds" | "readRetry" | "closeOnOutage" | "restoreSessions"> = {},
+  options: HarnessOptions = {},
+): Promise<Harness> {
   const buyer = await generateKeyPairSigner();
   const authorizer = await generateKeyPairSigner();
   const seller = await generateKeyPairSigner();
@@ -143,10 +202,12 @@ export async function startHarness(timings: Pick<GateConfig, "idleCloseSeconds"
     server,
     buyer,
     authorizer,
-    calls: { verify: [], settle: [], provision: [], attach: [], teardown: [], watch: [], readAfter: [] },
+    seller: seller.address,
+    calls: { verify: [], settle: [], provision: [], locate: [], reconcile: [], attach: [], teardown: [], watch: [], readAfter: [] },
     verifyAnswer: { isValid: true },
     settleAnswer: () => ({ success: true, transaction: "sig", network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" }),
     sessions: new Map<Address, Session>(),
+    readFailures: new Set<Address>(),
     closes: new Map<Address, ClosedEvent>(),
     closedEvent: {
       claimed: 0n,
@@ -158,10 +219,21 @@ export async function startHarness(timings: Pick<GateConfig, "idleCloseSeconds"
       waitsUntil: 0n,
       kind: CloseKind.Standard,
     },
-    fail: { supported: false, settleClose: false, closedEvent: false, provision: false, teardown: false, watch: false, lastClose: false },
+    fail: {
+      supported: false,
+      settleClose: false,
+      closedEvent: false,
+      provision: false,
+      teardown: false,
+      watch: false,
+      lastClose: false,
+      list: false,
+      locate: false,
+      reconcile: false,
+    },
     hold: {},
     missing: { session: 0, closedEvent: 0, after: 0 },
-    reads: { session: 0, closedEvent: 0, lastClose: 0, after: 0 },
+    reads: { session: 0, closedEvent: 0, lastClose: 0, after: 0, list: 0 },
     escaped: [],
     clock,
     timers: new FakeTimers(clock),
@@ -179,8 +251,20 @@ export async function startHarness(timings: Pick<GateConfig, "idleCloseSeconds"
     readSession: async (session) => {
       const missing = harness.reads.session++ < harness.missing.session;
       await harness.hold.readSession;
+      if (harness.readFailures.delete(session)) throw new Error("rpc down");
       return missing ? undefined : harness.sessions.get(session);
     },
+    // A held listing is counted when it starts, and lists the chain as it is when it is released.
+    listSessions: async (receiverAuthorizer) => {
+      harness.reads.list++;
+      await harness.hold.list;
+      // A node that refuses program-account queries, quoting its URL, which can carry a key.
+      if (harness.fail.list) throw new Error("HTTP error (400) from https://rpc.example.com/v2/key-123");
+      const listed = harness.listed
+        ? [...harness.listed]
+        : [...harness.sessions].filter(([, stored]) => stored.receiverAuthorizer === receiverAuthorizer && stored.endedAt === 0n);
+      return listed.map(([address, stored]) => ({ address, stored }));
+    },
     // The fake facilitator credits the chain before its settlement answers, so the chain as it is includes it.
     readSessionAfter: async (session, signature) => {
       harness.calls.readAfter.push(signature);
@@ -209,6 +293,41 @@ export async function startHarness(timings: Pick<GateConfig, "idleCloseSeconds"
       };
     },
   };
+  const adapter: ResourceAdapter = {
+    provision: async (info) => {
+      harness.calls.provision.push(info);
+      await harness.hold.provision;
+      if (harness.fail.provision) throw new Error("adapter broke");
+    },
+    attach: (info, socket) => {
+      harness.calls.attach.push(info);
+      harness.attached.push(socket);
+      socket.send(JSON.stringify({ type: "hello" }));
+    },
+    teardown: async (_, reason) => {
+      harness.calls.teardown.push(reason);
+      if (harness.fail.teardown) throw new Error("teardown broke");
+    },
+    ...(options.locate
+      ? {
+          locate: async (info: SessionInfo) => {
+            harness.calls.locate.push(info);
+            await harness.hold.locate;
+            if (harness.fail.locate) throw new Error("the resource lost the session");
+          },
+        }
+      : {}),
+    ...(options.reconcile
+      ? {
+          reconcile: async (sessions: readonly SessionInfo[]) => {
+            harness.calls.reconcile.push([...sessions]);
+            if (harness.fail.reconcile) throw new Error("reconcile broke");
+          },
+        }
+      : {}),
+  };
+  Object.assign(harness, { chain });
+  options.before?.(harness);
   const gate = createGate({
     origin: url,
     network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
@@ -260,22 +379,7 @@ export async function startHarness(timings: Pick<GateConfig, "idleCloseSeconds"
       },
     },
     chain,
-    adapter: {
-      provision: async (info) => {
-        harness.calls.provision.push(info);
-        await harness.hold.provision;
-        if (harness.fail.provision) throw new Error("adapter broke");
-      },
-      attach: (info, socket) => {
-        harness.calls.attach.push(info);
-        harness.attached.push(socket);
-        socket.send(JSON.stringify({ type: "hello" }));
-      },
-      teardown: async (_, reason) => {
-        harness.calls.teardown.push(reason);
-        if (harness.fail.teardown) throw new Error("teardown broke");
-      },
-    },
+    adapter,
     tokenClock: () => NOW_MS,
     sessionClock: () => clock.now,
     timers: harness.timers,
@@ -296,7 +400,7 @@ export async function startHarness(timings: Pick<GateConfig, "idleCloseSeconds"
   server.on("upgrade", (req, socket, head) => {
     if (!gate.handleUpgrade(req, socket, head)) socket.destroy();
   });
-  return Object.assign(harness, { gate, chain });
+  return Object.assign(harness, { gate });
 }
 
 /** The requests and connections the tests make, against whichever harness `get` returns. */
```

- [ ] **Step 2: Write the failing tests**

The restore's listing now arms a timer, its bound, which it clears when the listing answers: a test of the idle timer that
counted every timer ever armed counts the pending ones instead. In `packages/gate/test/lifecycle.test.ts`:

```diff
--- a/packages/gate/test/lifecycle.test.ts
+++ b/packages/gate/test/lifecycle.test.ts
@@ -65,7 +65,7 @@ describe("the gate's lifecycle", () => {
   describe("the idle timer", () => {
     it("is armed for idleCloseSeconds when an open settles, and a repeated open arms nothing", async () => {
       const { payload } = await prepareOpen();
-      expect(h.timers.all).toHaveLength(0);
+      expect(h.timers.pending).toHaveLength(0);
 
       expect((await send(payload)).status).toBe(201);
       expect(h.timers.pending.map((timer) => timer.delayMs)).toContain(IDLE_MS);
```

Create `packages/gate/test/restore.test.ts`:

```ts
import { generateKeyPairSigner, type Address } from "@solana/kit";
import { CloseKind, type Session } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET, readElapsedPayload } from "@lxfoundry/stint-x402";
import { afterEach, describe, expect, it } from "vitest";
import { NOW_MS, closeKindOf, helpers, startHarness, until, type Harness, type HarnessOptions } from "./harness.js";

/** The harness's `idleCloseSeconds` and `endRetrySeconds`. */
const IDLE_MS = 10_000;
const RETRY_MS = 3_000;
/** How long a listing or a read of the restore may take. */
const CALL_MS = 30_000;
/** The end of the paid time of a session on the chain, on the session clock: 30 s from `NOW_MS`. */
const END_MS = NOW_MS + 30_000;

describe("the gate's restore of its sessions after a restart (spec §7.3, \"Restarts\")", () => {
  let h: Harness;
  const { closeWith, connect, token, topUpOffers, settleDown } = helpers(() => h);

  afterEach(async () => {
    expect(h.escaped).toEqual([]);
    await h.gate.close();
    h.server.closeAllConnections();
    await new Promise((resolve) => h.server.close(resolve));
  });

  /**
   * A session on the chain that a gate with the harness's terms, mint and receiver authorizer opened before this one
   * started, paid for 30 s from `NOW_MS`, then `change`.
   */
  function running(harness: Harness, change: Partial<Session> = {}): Session {
    return {
      version: 2,
      bump: 255,
      authority: harness.buyer.address,
      seed: 7n,
      mint: USDC_DEVNET.mint,
      receiver: harness.seller,
      receiverAuthorizer: harness.authorizer.address,
      refundOwner: harness.buyer.address,
      rentPayer: harness.seller,
      rate: 1_000n,
      minSeconds: 5,
      maxSeconds: 120,
      startedAt: BigInt(NOW_MS / 1000),
      deposited: 30_000n,
      claimed: 0n,
      endedAt: 0n,
      receiverWaiting: 0n,
      closedClaimSeconds: 2_592_000,
      frozenClaimSeconds: 31_536_000,
    } as Session;
  }

  const address = async () => (await generateKeyPairSigner()).address;

  /**
   * Starts the gate with `count` sessions on the chain, made by `make` (default: running ones), after `before`. Its session
   * clock starts at `NOW_MS + startMs`.
   */
  async function restart(
    count: number,
    { startMs = 0, make = running, ...options }: HarnessOptions & { startMs?: number; make?: (harness: Harness) => Session } = {},
    timings: Parameters<typeof startHarness>[0] = {},
  ): Promise<Address[]> {
    const addresses = await Promise.all(Array.from({ length: count }, address));
    h = await startHarness(timings, {
      ...options,
      before: (harness) => {
        harness.clock.now = NOW_MS + startMs;
        for (const session of addresses) harness.sessions.set(session, make(harness));
        options.before?.(harness);
      },
    });
    return addresses;
  }

  const restored = () => until(() => h.logs.some((entry) => entry.event === "restored"), "the end of the restore's pass");
  const closes = () => h.calls.settle.filter((payload) => readElapsedPayload(payload)?.type === "close");
  /** Makes what `hold` names wait until the returned function is called. */
  function holder(): { promise: Promise<void>; release: () => void } {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => (release = resolve));
    return { promise, release };
  }

  it("restores a session still paid for: provisions it, follows it, and sets its end timer and an idle timer from the restart", async () => {
    const [session] = await restart(1, { startMs: 5_000 });

    await restored();

    const info = { session, authority: h.buyer.address, paidUntil: BigInt(END_MS / 1000) };
    expect(h.calls.provision).toEqual([info]);
    expect(h.calls.watch).toEqual([session]);
    expect(h.timers.pending.map((timer) => timer.dueMs)).toEqual([END_MS, NOW_MS + 5_000 + IDLE_MS]);
    expect(h.logs).toContainEqual({ event: "restore", session, expired: false });
    expect(h.logs).toContainEqual({ event: "restored", sessions: 1 });
    expect(h.calls.verify).toEqual([]);
    expect(h.calls.settle).toEqual([]);

    // The buyer reconnects to the restored session: the connection is attached, and the idle timer stops.
    const { socket } = await connect(session!, await token(session!, "connect"));
    expect(socket).toBeDefined();
    expect(h.calls.attach).toEqual([info]);
    expect(h.calls.provision).toHaveLength(1);
    expect(h.timers.pending.map((timer) => timer.dueMs)).toEqual([END_MS]);
    socket!.close();
  });

  it("closes a restored session on the buyer's request, and when its idle timer fires", async () => {
    const [first, second] = await restart(2);
    await restored();

    expect((await closeWith(first!)).status).toBe(200);
    const idle = h.timers.pending.find((timer) => timer.dueMs === NOW_MS + IDLE_MS)!;
    h.timers.fire(idle);
    await until(() => h.calls.teardown.length === 2, "the idle close");

    expect(closes().map(closeKindOf)).toEqual([CloseKind.Standard, CloseKind.Standard]);
    expect(h.calls.teardown).toEqual(["closed", "idle"]);
    expect(h.timers.pending).toEqual([]);
    expect([first, second].every((session) => h.unwatched.includes(session!))).toBe(true);
  });

  it.each<[string, (harness: Harness, other: Address) => Partial<Session>]>([
    ["in another mint", (_, other) => ({ mint: other })],
    ["at another rate", () => ({ rate: 2_000n, deposited: 60_000n })],
    ["for another receiver", (_, other) => ({ receiver: other })],
    ["naming another receiver authorizer", (_, other) => ({ receiverAuthorizer: other })],
  ])("leaves out a session listed %s, and one that the read after the listing finds on other terms", async (_, change) => {
    const other = await address();
    const [listedOtherTerms, readOtherTerms] = await restart(2, {
      before: (harness) => {
        const [first, second] = [...harness.sessions.keys()];
        // The listing may come from another endpoint, which is not taken on trust: the gate reads each session again.
        harness.listed = new Map(harness.sessions);
        harness.sessions.set(first!, { ...running(harness), ...change(harness, other) });
        harness.listed.set(first!, harness.sessions.get(first!)!);
        harness.sessions.set(second!, { ...running(harness), ...change(harness, other) });
      },
    });

    await restored();

    expect(h.calls.provision).toEqual([]);
    expect(h.calls.watch).toEqual([]);
    expect(h.timers.pending).toEqual([]);
    expect(h.logs).toContainEqual({ event: "restored", sessions: 0 });
    // Neither is read twice: the first is left out on what the listing shows, before any read.
    expect(h.reads.session).toBe(1);
    expect([listedOtherTerms, readOtherTerms]).toHaveLength(2);
  });

  it("leaves out a session listed that its own node does not show, and reconciles only after a pass that reads all it lists", async () => {
    const [gone] = await restart(1, {
      reconcile: true,
      before: (harness) => {
        harness.listed = new Map(harness.sessions);
        harness.sessions.clear();
      },
    });
    await until(() => h.logs.some((entry) => entry.event === "restore_failed"), "the pass that is not complete");

    expect(h.logs).toContainEqual({ event: "restore_failed", session: gone, error: "not found on the gate's node" });
    expect(h.logs).not.toContainEqual(expect.objectContaining({ event: "restore", session: gone }));
    expect(h.calls.provision).toEqual([]);
    expect(h.calls.reconcile).toEqual([]);
    expect(h.timers.pending.map((timer) => timer.delayMs)).toEqual([RETRY_MS]);

    // Closed since: the listing no longer shows it.
    h.listed!.clear();
    h.timers.fire(h.timers.pending[0]!);
    await restored();
    await until(() => h.calls.reconcile.length === 1, "the reconcile");

    expect(h.calls.reconcile).toEqual([[]]);
  });

  it("restores the session that the read finds, not the one listed, when the address holds another since", async () => {
    const [session] = await restart(1, {
      before: (harness) => {
        const [only] = [...harness.sessions.keys()];
        harness.listed = new Map(harness.sessions);
        // Closed, then opened again at the address with a later start: a node that lags still listed the first.
        harness.sessions.set(only!, { ...running(harness), startedAt: BigInt(NOW_MS / 1000 + 5), deposited: 10_000n });
      },
    });

    await restored();

    expect(h.calls.provision).toEqual([{ session, authority: h.buyer.address, paidUntil: BigInt(NOW_MS / 1000 + 15) }]);
  });

  it("closes at once, without its resource, a session whose paid time ran out while the gate was stopped", async () => {
    const [session] = await restart(1, { startMs: 40_000, locate: true });
    await restored();

    expect(h.calls.provision).toEqual([]);
    expect(h.calls.locate).toEqual([]);
    expect(h.logs).toContainEqual({ event: "restore", session, expired: true });
    // Only the end timer, due at once: no idle timer.
    expect(h.timers.pending.map((timer) => timer.dueMs)).toEqual([NOW_MS + 40_000]);
    // Until it ends, a connect is past the margin, and a top-up finds no resource.
    expect((await connect(session!, await token(session!, "connect"))).status).toBe(402);
    expect((await topUpOffers(session!)).status).toBe(503);

    h.timers.fire(h.timers.pending[0]!);
    await until(() => h.calls.teardown.length === 1, "the end close");

    expect(closes().map(closeKindOf)).toEqual([CloseKind.AtExpiry]);
    expect(h.calls.teardown).toEqual(["expired"]);
    expect(h.calls.attach).toEqual([]);
  });

  it("refuses a connect with 503 to such a session that a top-up made on-chain extended, and closes it when idle", async () => {
    const [session] = await restart(1, { startMs: 40_000 });
    await restored();
    // Topped up on-chain before the end close: paid until 60 s from NOW_MS.
    h.sessions.set(session!, { ...h.sessions.get(session!)!, deposited: 60_000n });

    h.timers.fire(h.timers.pending[0]!);
    await until(() => h.timers.pending.some((timer) => timer.dueMs === NOW_MS + 40_000 + IDLE_MS), "the idle timer");

    expect(closes()).toEqual([]);
    expect((await connect(session!, await token(session!, "connect"))).status).toBe(503);
    expect((await topUpOffers(session!)).status).toBe(503);
    h.timers.fire(h.timers.pending.find((timer) => timer.dueMs === NOW_MS + 40_000 + IDLE_MS)!);
    await until(() => h.calls.teardown.length === 1, "the idle close");
    expect(closes().map(closeKindOf)).toEqual([CloseKind.Standard]);
    expect(h.calls.teardown).toEqual(["idle"]);
    expect(h.calls.provision).toEqual([]);
  });

  it("finds a restored session's resource with locate when the adapter has one, in place of provision", async () => {
    const [session] = await restart(1, { locate: true });
    await restored();

    expect(h.calls.locate).toEqual([{ session, authority: h.buyer.address, paidUntil: BigInt(END_MS / 1000) }]);
    expect(h.calls.provision).toEqual([]);
    const { socket } = await connect(session!, await token(session!, "connect"));
    expect(h.calls.attach).toHaveLength(1);
    socket!.close();
  });

  it("takes a locate that fails for a resource outage: closes the session waiving the minimum", async () => {
    await restart(1, { locate: true, before: (harness) => void (harness.fail.locate = true) });
    await restored();
    await until(() => h.calls.teardown.length === 1, "the outage close");

    expect(closes().map(closeKindOf)).toEqual([CloseKind.WaiveMinimum]);
    expect(h.calls.teardown).toEqual(["outage"]);
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "provision_failed", error: "the resource lost the session" }));
  });

  it("leaves alone a session that a connect adopted while the listing was under way, its resource found with locate", async () => {
    const list = holder();
    const [session] = await restart(1, { locate: true, before: (harness) => void (harness.hold.list = list.promise) });
    const { socket } = await connect(session!, await token(session!, "connect"));
    expect(socket).toBeDefined();

    list.release();
    await restored();

    expect(h.calls.locate).toEqual([{ session, authority: h.buyer.address, paidUntil: BigInt(END_MS / 1000) }]);
    expect(h.calls.provision).toEqual([]);
    expect(h.logs).toContainEqual({ event: "adopt", session });
    expect(h.logs).not.toContainEqual(expect.objectContaining({ event: "restore", session }));
    socket!.close();
  });

  it("lets a connect join the restore of its session: one provision", async () => {
    const provision = holder();
    const [session] = await restart(1, { before: (harness) => void (harness.hold.provision = provision.promise) });
    await until(() => h.calls.provision.length === 1, "the restore's provision");

    const connecting = connect(session!, await token(session!, "connect"));
    await settleDown();
    provision.release();
    const { socket } = await connecting;

    expect(socket).toBeDefined();
    expect(h.calls.provision).toHaveLength(1);
    expect(h.logs).not.toContainEqual({ event: "adopt", session });
    socket!.close();
  });

  it("makes a close, a top-up, a command and an outage report of the resource for a session it does not track yet wait for the first pass", async () => {
    const list = holder();
    const [closed, toppedUp, ended, failed] = await restart(4, { before: (harness) => void (harness.hold.list = list.promise) });

    const close = closeWith(closed!);
    const offers = topUpOffers(toppedUp!);
    const command = h.gate.closeByResource(ended!);
    const outage = h.gate.reportOutage(failed!);
    await settleDown();
    list.release();

    expect((await close).status).toBe(200);
    expect((await offers).status).toBe(402);
    expect(await command).toMatchObject({ status: "closed" });
    expect(await outage).toBe("closed");
    expect(h.calls.teardown.sort()).toEqual(["admin", "closed", "outage"]);
  });

  it(
    "answers a request for a session it does not track as before once the first pass has run 10 s more than its lag wait",
    async () => {
      const [session] = await restart(
        1,
        { before: (harness) => void (harness.hold.list = new Promise<void>(() => {})) },
        { readRetry: { attempts: 2, delayMs: 1_000 } },
      );
      // The monotonic clock: the wall clock can step back meanwhile.
      const started = performance.now();

      expect((await closeWith(session!)).status).toBe(404);

      expect(performance.now() - started).toBeGreaterThanOrEqual(11_900);
    },
    25_000,
  );

  it("answers a request for a session it does not track at once once the first pass has ended", async () => {
    await restart(0);
    await restored();
    const started = performance.now();

    expect((await closeWith(await address())).status).toBe(404);

    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("runs a pass that failed again on the end timer's waits, logging the failure with the URLs cut to their hosts", async () => {
    const [session] = await restart(1, { before: (harness) => void (harness.fail.list = true) });
    await until(() => h.logs.some((entry) => entry.event === "restore_failed"), "the failed pass");

    expect(h.logs).toContainEqual({ event: "restore_failed", error: "HTTP error (400) from https://rpc.example.com" });
    expect(h.calls.provision).toEqual([]);
    expect(h.timers.pending.map((timer) => timer.delayMs)).toEqual([RETRY_MS]);

    h.fail.list = false;
    h.timers.fire(h.timers.pending[0]!);
    await restored();

    expect(h.reads.list).toBe(2);
    expect(h.calls.provision.map((info) => info.session)).toEqual([session]);
  });

  it("fails a pass whose listing does not answer within 30 s, and runs it again", async () => {
    const [session] = await restart(1, { before: (harness) => void (harness.hold.list = new Promise<void>(() => {})) });
    await until(() => h.timers.pending.some((timer) => timer.delayMs === CALL_MS), "the listing's bound");

    // Real time, which the session clock does not follow here: the session is still paid for.
    h.timers.fire(h.timers.pending.find((timer) => timer.delayMs === CALL_MS)!, { advance: false });
    await until(() => h.logs.some((entry) => entry.event === "restore_failed"), "the failed pass");

    expect(h.logs).toContainEqual({ event: "restore_failed", error: "the listing did not answer within 30 s" });
    expect(h.timers.pending.map((timer) => timer.delayMs)).toEqual([RETRY_MS]);
    h.hold.list = undefined;
    h.timers.fire(h.timers.pending[0]!);
    await restored();

    expect(h.calls.provision.map((info) => info.session)).toEqual([session]);
  });

  it("takes a read that does not answer within 30 s for a pass that is not complete", async () => {
    const [session] = await restart(1, { reconcile: true, before: (harness) => void (harness.hold.readSession = new Promise<void>(() => {})) });
    await until(() => h.reads.session === 1, "the read after the listing");

    h.timers.fire(h.timers.pending.find((timer) => timer.delayMs === CALL_MS)!, { advance: false });
    await until(() => h.logs.some((entry) => entry.event === "restore_failed"), "the pass that is not complete");

    expect(h.logs).toContainEqual({ event: "restore_failed", session, error: "the read did not answer within 30 s" });
    expect(h.timers.pending.map((timer) => timer.delayMs)).toEqual([RETRY_MS]);
    expect(h.calls.reconcile).toEqual([]);
  });

  it("reads the sessions it lists again only once a node has had the time the gate gives it to catch up", async () => {
    const list = holder();
    const [session] = await restart(
      1,
      { before: (harness) => void (harness.hold.list = list.promise) },
      { readRetry: { attempts: 1, delayMs: 500 } },
    );
    list.release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Closed meanwhile: the gate's own node, once it has caught up, no longer shows the account.
    h.sessions.delete(session!);
    await until(() => h.logs.some((entry) => entry.event === "restore_failed"), "the pass");

    expect(h.logs).toContainEqual({ event: "restore_failed", session, error: "not found on the gate's node" });
    expect(h.calls.provision).toEqual([]);
  });

  it("gives the restore up maxSeconds after the gate started", async () => {
    await restart(1, { before: (harness) => void (harness.fail.list = true) });
    await until(() => h.logs.some((entry) => entry.event === "restore_failed"), "the failed pass");

    h.clock.now = NOW_MS + 120_000;
    h.timers.fire(h.timers.pending[0]!, { advance: false });

    expect(h.logs).toContainEqual({ event: "restore_given_up" });
    expect(h.reads.list).toBe(1);
    expect(h.timers.pending).toEqual([]);
  });

  it("runs a pass again when a read fails, and reconciles once, when a pass has read every session", async () => {
    const [first, second] = await restart(2, {
      reconcile: true,
      before: (harness) => void harness.readFailures.add([...harness.sessions.keys()][1]!),
    });
    await until(() => h.calls.provision.length === 1 && h.timers.pending.some((timer) => timer.delayMs === RETRY_MS), "the failed pass");

    expect(h.logs).toContainEqual({ event: "restore_failed", session: second, error: "rpc down" });
    expect(h.logs).not.toContainEqual(expect.objectContaining({ event: "restored" }));
    expect(h.calls.reconcile).toEqual([]);

    h.timers.fire(h.timers.pending.find((timer) => timer.delayMs === RETRY_MS)!);
    await restored();
    await until(() => h.calls.reconcile.length === 1, "the reconcile");

    expect(h.calls.provision.map((info) => info.session)).toEqual([first, second]);
    expect(h.calls.reconcile).toEqual([
      [
        { session: first, authority: h.buyer.address, paidUntil: BigInt(END_MS / 1000) },
        { session: second, authority: h.buyer.address, paidUntil: BigInt(END_MS / 1000) },
      ],
    ]);
  });

  it("does not restore again a session it has ended, which a node that lags still lists and shows", async () => {
    const [first, second] = await restart(2, { before: (harness) => void harness.readFailures.add([...harness.sessions.keys()][1]!) });
    await until(() => h.timers.pending.some((timer) => timer.delayMs === RETRY_MS), "the failed pass");
    // The fake chain still holds the first session once the gate's close has ended it.
    expect((await closeWith(first!)).status).toBe(200);

    h.timers.fire(h.timers.pending.find((timer) => timer.delayMs === RETRY_MS)!);
    await restored();

    expect(h.calls.provision.map((info) => info.session)).toEqual([first, second]);
    expect(h.logs).toContainEqual({ event: "restored", sessions: 1 });
  });

  it("reconciles only once the sessions being provisioned then are, and with them", async () => {
    const list = holder();
    const provision = holder();
    const { prepareOpen, send } = helpers(() => h);
    const [restoredOne] = await restart(1, {
      locate: true,
      reconcile: true,
      before: (harness) => {
        harness.hold.list = list.promise;
        harness.hold.provision = provision.promise;
      },
    });
    // An open settles during the restore: its provision is under way when the pass ends.
    const { session: opened, payload } = await prepareOpen();
    const answer = send(payload);
    await until(() => h.calls.provision.length === 1, "the open's provision");
    list.release();
    await restored();
    await settleDown();

    expect(h.calls.reconcile).toEqual([]);
    provision.release();
    expect((await answer).status).toBe(201);
    await until(() => h.calls.reconcile.length === 1, "the reconcile");

    expect(h.calls.reconcile[0]!.map((info) => info.session).sort()).toEqual([restoredOne, opened].sort());
  });

  it("reconciles with every session it tracks then, one adopted during the restore included, and logs a reconcile that fails", async () => {
    const list = holder();
    const [restoredOne, adopted] = await restart(2, {
      reconcile: true,
      before: (harness) => {
        harness.hold.list = list.promise;
        harness.fail.reconcile = true;
      },
    });
    const { socket } = await connect(adopted!, await token(adopted!, "connect"));
    list.release();
    await until(() => h.calls.reconcile.length === 1, "the reconcile");

    expect(h.calls.reconcile[0]!.map((info) => info.session).sort()).toEqual([restoredOne, adopted].sort());
    await until(() => h.logs.some((entry) => entry.event === "reconcile_failed"), "the failed reconcile");
    expect(h.logs).toContainEqual({ event: "reconcile_failed", error: "reconcile broke" });
    socket!.close();
  });

  it("restores nothing, and makes nothing wait, when restoreSessions is false", async () => {
    const [session] = await restart(1, { reconcile: true }, { restoreSessions: false });
    await settleDown();

    expect(h.reads.list).toBe(0);
    expect(h.calls.provision).toEqual([]);
    expect(h.calls.reconcile).toEqual([]);
    expect((await closeWith(session!)).status).toBe(404);
  });

  it("restores nothing when its chain cannot list sessions", async () => {
    const [session] = await restart(1, { before: (harness) => void delete (harness.chain as { listSessions?: unknown }).listSessions });
    await settleDown();

    expect(h.calls.provision).toEqual([]);
    expect((await closeWith(session!)).status).toBe(404);
  });

  it("tracks nothing once it has stopped: neither the pass the stop interrupts nor a pass to come", async () => {
    const list = holder();
    await restart(1, { before: (harness) => void (harness.hold.list = list.promise) });

    await h.gate.close();
    list.release();
    await settleDown();

    expect(h.calls.provision).toEqual([]);
    expect(h.calls.watch).toEqual([]);
    expect(h.timers.pending).toEqual([]);
  });

  it("tracks nothing that it reads once it has stopped", async () => {
    const read = holder();
    await restart(1, { before: (harness) => void (harness.hold.readSession = read.promise) });
    await until(() => h.reads.session === 1, "the read after the listing");

    await h.gate.close();
    // The read's bound is cleared with the rest.
    expect(h.timers.pending).toEqual([]);
    read.release();
    await settleDown();

    expect(h.calls.provision).toEqual([]);
    expect(h.logs).not.toContainEqual(expect.objectContaining({ event: "restore" }));
  });

  it("arms no pass to come once it has stopped", async () => {
    await restart(1, { before: (harness) => void (harness.fail.list = true) });
    await until(() => h.timers.pending.length === 1, "the next pass");

    await h.gate.close();

    expect(h.timers.pending).toEqual([]);
  });
});
```

- [ ] **Step 3: Run them to verify they fail**

```bash
pnpm --filter @lxfoundry/stint-gate exec vitest run test/restore.test.ts
```

Expected: FAIL, 28 of 31 tests. The ones that pass are those where nothing is restored: `restoreSessions: false`, a chain
without `listSessions`, a gate that stops during the listing.

- [ ] **Step 4: The adapter's and the gate's options**

In `packages/gate/src/types.ts`:

```diff
--- a/packages/gate/src/types.ts
+++ b/packages/gate/src/types.ts
@@ -30,6 +30,10 @@ export const CLOSE_CODES = { PAID_TIME_ENDED: 4402, SESSION_CLOSED: 4410, RESOUR
  * - `unknown`: this gate does not track the session, the session has ended, or the gate has stopped; it also covers a
  *   session whose `provision()` is still running. A resource that fails while it provisions throws from `provision()`
  *   instead.
+ *
+ * While the first pass of the restore after a restart runs (spec §7.3, "Restarts"), a report for a session the gate does
+ * not track yet waits for that pass, 10 s more than the gate waits for a node's lag (`readRetry`) at most, and so does
+ * `Gate.closeByResource`.
  */
 export type OutageOutcome = "closed" | "closing" | "ignored" | "unknown";
 
@@ -62,7 +66,9 @@ export interface Timers {
 }
 
 /**
- * Spec §7.6. `provision` once when the open settles, `attach` per connection, `teardown` once. At the end of the paid
+ * Spec §7.6. `provision` once when the open settles, `attach` per connection, `teardown` once, in one process of the gate.
+ * After a restart, the gate restores the sessions still running (spec §7.3): with `locate` when the adapter has it, with
+ * `provision` again otherwise, and with neither for a session whose paid time has run out. At the end of the paid
  * time the gate stops forwarding, both ways, by replacing each socket's `send` and `emit`: only sends made through
  * `socket.send` at send time are dropped, so an adapter that captured `send` earlier is not muted. The buyer's
  * frames are withheld from the socket's `message` listeners while the session is muted, dropped and not queued; the
@@ -76,6 +82,23 @@ export interface ResourceAdapter<U = unknown> {
   provision(session: SessionInfo): Promise<U>;
   attach(session: SessionInfo, socket: WebSocket, upstream: U): void;
   teardown(session: SessionInfo, reason: EndReason): Promise<void>;
+  /**
+   * For a resource that outlives the gate's process: the upstream that the session already has, started now if the
+   * resource holds none. The gate calls it in place of `provision` when it restores a session after a restart, and when a
+   * connect adopts a session it does not track (spec §7.3), as after a failover. One that throws is a resource outage, as
+   * a `provision` that throws is. It must not wait for the gate's answer about the same session (`reportOutage`,
+   * `closeByResource`): during the restore's first pass, that answer waits for the pass, until the pass's bound.
+   */
+  locate?(session: SessionInfo): Promise<U>;
+  /**
+   * Called once after a restart, when the gate has listed and read every running session: every session the gate tracks
+   * then. The resource ends whatever it holds for any other session, such as one closed while the gate was stopped, for
+   * which `teardown` never ran. A session provisioned or located since the call began is not in the list, and the
+   * resource keeps it. A session that ends meanwhile can be cleaned up twice, by this call and by its `teardown`. The call
+   * relies on the listing being complete: a scan endpoint is one the seller trusts (spec §7.3). One that throws is
+   * logged.
+   */
+  reconcile?(sessions: readonly SessionInfo[]): Promise<void>;
 }
 
 export interface GateConfig<U = unknown> {
@@ -103,6 +126,13 @@ export interface GateConfig<U = unknown> {
    * fails closes the session waiving the minimum whatever this says: nothing was served.
    */
   readonly closeOnOutage?: boolean;
+  /**
+   * Default true (spec §7.3, "Restarts"). When true, and the chain can list sessions (`GateChain.listSessions`), the gate
+   * restores from the chain, as it starts, the running sessions that name its receiver authorizer, and their timers. Set it
+   * to false when other running gates share the receiver authorizer (spec §7.8): this gate would restore their sessions too,
+   * and close as idle those whose buyers stay connected to them.
+   */
+  readonly restoreSessions?: boolean;
   /** Default 60. At most the time an offer's blockhash has left (spec §5.1). */
   readonly maxTimeoutSeconds?: number;
   /** A connect within this many seconds of `paidUntil` is refused (spec §7.2, check 5). Default 2. */
```

- [ ] **Step 5: The restore**

In `packages/gate/src/gate.ts`:

```diff
--- a/packages/gate/src/gate.ts
+++ b/packages/gate/src/gate.ts
@@ -31,6 +31,7 @@ import {
   readElapsedPayload,
   readElapsedRequirements,
   readUntilFound,
+  redactUrls,
   sendJson,
   sessionMatches,
   verifySessionToken,
@@ -46,6 +47,7 @@ import {
   type TokenPurpose,
 } from "@lxfoundry/stint-x402";
 import { WebSocketServer, type WebSocket } from "ws";
+import type { GateChain } from "./chain.js";
 import { CLOSE_CODES, type EndReason, type GateConfig, type OutageOutcome, type ResourceCloseOutcome, type SessionInfo, type Timers } from "./types.js";
 
 export interface Gate {
@@ -68,7 +70,10 @@ export interface Gate {
    * its `teardown` wait for this call. `createAdminServer` serves it on the admin port.
    */
   closeByResource(session: Address): Promise<ResourceCloseOutcome>;
-  /** Stops the gate's timers and subscriptions, and drops every connection. It does not end the sessions: nothing is closed on chain. */
+  /**
+   * Stops the gate's timers and subscriptions, ends its restore, and drops every connection. It does not end the sessions:
+   * nothing is closed on chain.
+   */
   close(): Promise<void>;
 }
 
@@ -80,8 +85,16 @@ interface Tracked<U> {
   /** What the resource is handed. Its `paidUntil` follows the session's, so a connection attached after a top-up gets the new end. */
   info: SessionInfo;
   readonly stored: Session;
-  /** What `provision` returned. Unset when it failed: the session is then in outage and never gets a connection. */
+  /**
+   * What `provision`, or `locate`, returned. Unset when it failed, the session is then in outage and never gets a connection,
+   * or when the session was restored without its resource (`withoutResource`).
+   */
   upstream?: U;
+  /**
+   * Set for a session restored after the end of its paid time (spec §7.3, "Restarts"): its resource was neither found nor
+   * started, so it gets no connection and no top-up, even if a top-up made on-chain extends it.
+   */
+  withoutResource?: true;
   readonly connections: Set<WebSocket>;
   /** The close in flight, or finished with the session ended: every close of the session shares it. */
   closing?: Promise<CloseOutcome>;
@@ -194,6 +207,23 @@ async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined
     clearTimeout(timer);
   }
 }
+/**
+ * How long a close, a top-up or a command of the resource for a session the gate does not track waits for the first pass
+ * of the restore (spec §7.3, "Restarts"), beyond the wait for a node's lag (`readRetry`) that the pass makes itself.
+ */
+const RESTORE_WAIT_MS = 10_000;
+/**
+ * How long a listing, or a read, of the restore may take: one that has not answered by then fails the pass, which runs
+ * again (spec §7.3, "Restarts"). An endpoint that never answered would otherwise stall the restore for good.
+ */
+const RESTORE_CALL_MS = 30_000;
+
+/**
+ * How a session comes to be tracked: an open; a restore, or a connect that adopts it, for which the resource may hold the
+ * session already; a restore after its paid time.
+ */
+type Provisioning = "open" | "existing" | "expired";
+
 /** The longest delay `setTimeout` takes: a longer one fires at once. */
 const MAX_TIMER_MS = 2_147_483_647;
 
@@ -251,6 +281,16 @@ export function createGate<U>(config: GateConfig<U>): Gate {
   const endRetryMs = (Number.isFinite(endRetrySeconds) ? Math.max(1, endRetrySeconds) : 2) * 1000;
   /** Set when the gate stops: from then on no timer is armed. */
   let stopped = false;
+  /** When the gate started, on the session clock: the restore gives up `maxSeconds` later (spec §7.3, "Restarts"). */
+  const startedAtMs = sessionClock();
+  /** Set while the first pass of the restore runs: a request for a session the gate does not track waits for it. */
+  let firstPass: Promise<void> | undefined;
+  /** The waits between passes of the restore that failed, from the first failure on. */
+  let restoreRetry: { since: number; delayMs: number } | undefined;
+  /** Cancels the next pass of the restore, while one is armed. */
+  let nextPass: (() => void) | undefined;
+  /** Clears the bounds of the restore's calls under way: a stopped gate arms nothing. */
+  const callBounds = new Set<() => void>();
   const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxMessageBytes ?? 64 * 1024 });
   const sessions = new Map<Address, Tracked<U>>();
   /** Sessions being provisioned, so a retried open waits for the first instead of provisioning again. */
@@ -652,37 +692,45 @@ export function createGate<U>(config: GateConfig<U>): Gate {
    * Provisions the resource and tracks the session: its end timer, its subscription, and its idle timer. A `provision()`
    * that fails is a resource outage (spec §7.3): the session is tracked all the same, without its idle timer, and closed
    * waiving the minimum whatever `closeOnOutage` says, since nothing was served. `open` waits for that close to answer.
+   *
+   * A session that a restore brings back (spec §7.3, "Restarts"), or that a connect adopts, finds its resource with
+   * `locate()` when the adapter has it, and with `provision()` otherwise; a `locate()` that fails is an outage too. One restored after the end of its paid
+   * time gets no resource and no idle timer: its end timer, due at once, closes it.
    */
-  async function provision(session: Address, stored: Session): Promise<Tracked<U>> {
+  async function provision(session: Address, stored: Session, how: Provisioning): Promise<Tracked<U>> {
     const info: SessionInfo = { session, authority: stored.authority, paidUntil: paidUntil(stored) };
     const tracked: Tracked<U> = { info, stored, connections: new Set(), ended: false, paidUntil: info.paidUntil, pending: {} };
     let failed = false;
-    try {
-      tracked.upstream = await config.adapter.provision(info);
-    } catch (error) {
-      failed = true;
-      log({ event: "provision_failed", session, error: error instanceof Error ? error.message : String(error) });
+    if (how === "expired") tracked.withoutResource = true;
+    else {
+      const locate = how === "existing" ? config.adapter.locate?.bind(config.adapter) : undefined;
+      try {
+        tracked.upstream = await (locate ? locate(info) : config.adapter.provision(info));
+      } catch (error) {
+        failed = true;
+        log({ event: "provision_failed", session, error: error instanceof Error ? error.message : String(error) });
+      }
     }
     sessions.set(session, tracked);
     armEnd(tracked);
     // After the timers: the session ends by itself whatever becomes of its subscription.
     follow(tracked);
     if (failed) void startOutage(tracked, OUTAGE_CLOSE);
-    else armIdle(tracked);
+    else if (!tracked.withoutResource) armIdle(tracked);
     return tracked;
   }
 
   /**
    * The session at `session`, tracked once: an open settled again, and a connect that adopts the session, join a
-   * provisioning in flight instead of provisioning again (spec §7.3).
+   * provisioning in flight instead of provisioning again (spec §7.3), the restore's included.
    */
-  function track(session: Address, stored: Session): Promise<Tracked<U>> {
+  function track(session: Address, stored: Session, how: Provisioning = "open"): Promise<Tracked<U>> {
     const tracked = sessions.get(session);
     if (tracked) return Promise.resolve(tracked);
     // No `await` between the lookup and the registration: a retried open, or a second connect, joins this provisioning.
     let pending = provisioning.get(session);
     if (!pending) {
-      pending = provision(session, stored);
+      pending = provision(session, stored, how);
       provisioning.set(session, pending);
       const done = () => void provisioning.delete(session);
       pending.then(done, done);
@@ -785,11 +833,12 @@ export function createGate<U>(config: GateConfig<U>): Gate {
    * the later one.
    */
   async function topUp(request: IncomingMessage, response: ServerResponse, url: URL, session: Address): Promise<void> {
-    const tracked = sessions.get(session);
+    const tracked = await tracking(session);
     // A session that another party closed is over on chain while the gate looks its close up (spec §7.3).
     if (!tracked || tracked.ended || tracked.endingElsewhere) return sendJson(response, 404, { error: "unknown_session" });
-    // A session whose resource has failed is closing: it takes no more payment (spec §7.3).
-    if (tracked.outage) return sendJson(response, 503, { error: "resource_unavailable", session });
+    // A session whose resource has failed is closing, and one restored after its paid time has none: neither takes more
+    // payment (spec §7.3).
+    if (tracked.outage || tracked.withoutResource) return sendJson(response, 503, { error: "resource_unavailable", session });
     if (tracked.muted) return paymentRequired(response, menu, "session_expired");
     const stored = await upstream(() => config.chain.readSession(session));
     if (!sameSession(tracked, stored)) {
@@ -929,7 +978,7 @@ export function createGate<U>(config: GateConfig<U>): Gate {
   }
 
   async function closeSession(request: IncomingMessage, response: ServerResponse, session: Address): Promise<void> {
-    const tracked = sessions.get(session);
+    const tracked = await tracking(session);
     if (!tracked) return sendJson(response, 404, { error: "unknown_session" });
     if (!(await authenticate(bearer(request), session, tracked.stored.authority, "close"))) return sendJson(response, 401, { error: "unauthorized" });
     // The session may have ended while the token was checked, or another party may have closed it (spec §7.3).
@@ -1108,7 +1157,7 @@ export function createGate<U>(config: GateConfig<U>): Gate {
     // The server keeps an upgrade socket half-open when its peer closes, so a socket that ended is as gone as one destroyed.
     if (socket.destroyed || socket.readableEnded) return undefined;
     if (!sessions.has(session) && !provisioning.has(session)) log({ event: "adopt", session });
-    return track(session, again);
+    return track(session, again, "existing");
   }
 
   async function connect(request: IncomingMessage, socket: Duplex, head: Buffer, url: URL, session: Address): Promise<void> {
@@ -1133,6 +1182,8 @@ export function createGate<U>(config: GateConfig<U>): Gate {
     if (tracked.outage) return refuseUpgrade(socket, 503);
     if (!sessionMatches(tracked.stored, seller)) return refuseUpgrade(socket, 403);
     if (Number(tracked.paidUntil) * 1000 - sessionClock() <= marginMs) return refuseUpgrade(socket, 402);
+    // Restored after its paid time, then extended on-chain: it has no resource to connect to (spec §7.3, "Restarts").
+    if (tracked.withoutResource) return refuseUpgrade(socket, 503);
     wss.handleUpgrade(request, socket, head, (ws) => {
       tracked.connections.add(ws);
       disarm(tracked, "idle");
@@ -1148,6 +1199,140 @@ export function createGate<U>(config: GateConfig<U>): Gate {
     });
   }
 
+  /**
+   * The session this gate tracks at `session`. While the first pass of the restore runs, a session the gate does not
+   * track yet may be one that it restores: the caller waits for that pass, `RESTORE_WAIT_MS` more than the pass's wait
+   * for a node's lag at most (spec §7.3, "Restarts"). A connect does not wait: it adopts the session.
+   */
+  async function tracking(session: Address): Promise<Tracked<U> | undefined> {
+    const tracked = sessions.get(session);
+    if (tracked || !firstPass) return tracked;
+    await within(firstPass, RESTORE_WAIT_MS + readRetry.attempts * readRetry.delayMs);
+    return sessions.get(session);
+  }
+
+  /**
+   * Restores from the chain the sessions this gate should be tracking (spec §7.3, "Restarts"): one pass, then another
+   * while a pass fails, on the waits of the end timer's retries, until one succeeds, the gate stops, or `maxSeconds` have
+   * passed since the gate started. Once a pass succeeds, the adapter reconciles (`reconcile`).
+   */
+  async function restore(list: NonNullable<GateChain["listSessions"]>): Promise<void> {
+    let done = false;
+    try {
+      done = await restorePass(list);
+    } catch (error) {
+      log({ event: "restore_failed", error: redactUrls(error instanceof Error ? error.message : String(error)) });
+    }
+    if (stopped) return;
+    if (done) return void reconcile().catch(logError);
+    const retry = (restoreRetry ??= { since: sessionClock(), delayMs: endRetryMs });
+    const handle = timers.set(() => {
+      nextPass = undefined;
+      if (stopped) return;
+      // A session on the gate's terms that ran before the gate started has run out of paid time by then: the sweeper
+      // settles those that have expired.
+      if (sessionClock() >= startedAtMs + config.terms.maxSeconds * 1000) return log({ event: "restore_given_up" });
+      void restore(list);
+    }, backOff(retry));
+    nextPass = () => timers.clear(handle);
+  }
+
+  /** `call`, which fails once it has gone `RESTORE_CALL_MS` without an answer: `what` names it in the error. */
+  function bounded<T>(call: Promise<T>, what: string): Promise<T> {
+    return new Promise<T>((resolve, reject) => {
+      const handle = timers.set(() => {
+        callBounds.delete(clear);
+        reject(new Error(`${what} did not answer within ${RESTORE_CALL_MS / 1000} s`));
+      }, RESTORE_CALL_MS);
+      const clear = () => timers.clear(handle);
+      callBounds.add(clear);
+      const settle = () => {
+        clear();
+        callBounds.delete(clear);
+      };
+      call.then(
+        (value) => (settle(), resolve(value)),
+        (error: unknown) => (settle(), reject(error)),
+      );
+    });
+  }
+
+  /**
+   * One pass of the restore. Lists the running sessions that name the gate's receiver authorizer, keeps those on its
+   * terms (check 4 of spec §7.2, the mint included), then, once a node has had the time the gate gives it to catch up
+   * (`readRetry`), as for a connect that adopts a session, reads each again on its own node: the listing may come from
+   * another endpoint, which is not taken on trust, or from a node that lags. A session still running, still on its terms,
+   * that the gate has not ended, is tracked: restored, or, if its paid time has run out on the session clock, closed
+   * without its resource. A session the gate tracks when it is listed is not read again, and a gate that stops tracks
+   * nothing more. Resolves once every session restored is tracked: true when the listing and every read succeeded, false
+   * when a read failed or did not answer, or its own node did not show a session listed. A listing that fails, or does
+   * not answer within `RESTORE_CALL_MS`, rejects.
+   */
+  async function restorePass(list: NonNullable<GateChain["listSessions"]>): Promise<boolean> {
+    const listed = await bounded(upstream(() => list(config.receiverAuthorizer.address)), "the listing");
+    const candidates = listed.filter(({ address, stored }) => sessionMatches(stored, seller) && !sessions.has(address) && !provisioning.has(address));
+    if (candidates.length > 0) await sleep(readRetry.attempts * readRetry.delayMs);
+    let complete = true;
+    const restored: Promise<Tracked<U>>[] = [];
+    for (const { address } of candidates) {
+      if (stopped) break;
+      let stored: Session | undefined;
+      try {
+        stored = await bounded(upstream(() => config.chain.readSession(address)), "the read");
+      } catch (error) {
+        complete = false;
+        log({ event: "restore_failed", session: address, error: redactUrls(error instanceof Error ? error.message : String(error)) });
+        continue;
+      }
+      // No `await` from here to `track`'s registration. A gate stopped meanwhile would set no timer to end the session.
+      if (stopped) break;
+      if (!stored) {
+        // Listed, and not shown by the gate's own node after its lag: that node may lag further. The pass is not complete,
+        // so `reconcile()` waits for one that is; a session closed since is not listed again.
+        complete = false;
+        log({ event: "restore_failed", session: address, error: "not found on the gate's node" });
+        continue;
+      }
+      if (!sessionMatches(stored, seller) || hasEnded(address, stored.startedAt)) continue;
+      // A session tracked meanwhile, through an open settled again or a connect that adopted it, is left as it is: `track`
+      // joins it.
+      const expired = Number(paidUntil(stored)) * 1000 <= sessionClock();
+      log({ event: "restore", session: address, expired });
+      restored.push(track(address, stored, expired ? "expired" : "existing"));
+    }
+    await Promise.allSettled(restored);
+    if (complete) log({ event: "restored", sessions: restored.length });
+    return complete;
+  }
+
+  /**
+   * Hands the resource every session the gate tracks, once a pass of the restore has listed and read them all (spec §7.6),
+   * after the sessions being provisioned then: the resource ends whatever it holds for any other session.
+   */
+  async function reconcile(): Promise<void> {
+    const reconcileWith = config.adapter.reconcile?.bind(config.adapter);
+    if (!reconcileWith) return;
+    // The sessions being provisioned now. One that an open starts later is not waited for, so that a steady flow of opens
+    // cannot put the call off, and the resource keeps it.
+    await Promise.allSettled([...provisioning.values()]);
+    if (stopped) return;
+    try {
+      await reconcileWith([...sessions.values()].map((tracked) => tracked.info));
+    } catch (error) {
+      log({ event: "reconcile_failed", error: error instanceof Error ? error.message : String(error) });
+    }
+  }
+
+  // The restore runs in the background: the gate serves its routes meanwhile (spec §7.3, "Restarts").
+  const listSessions = config.restoreSessions === false ? undefined : config.chain.listSessions?.bind(config.chain);
+  if (listSessions) {
+    const first = restore(listSessions);
+    firstPass = first;
+    void first.finally(() => {
+      if (firstPass === first) firstPass = undefined;
+    });
+  }
+
   return {
     /** Never rejects: a failure is logged and answered, 502 for the facilitator or the chain, 500 otherwise. */
     async handleRequest(request, response) {
@@ -1206,7 +1391,7 @@ export function createGate<U>(config: GateConfig<U>): Gate {
       return true;
     },
     async reportOutage(session) {
-      const tracked = sessions.get(session);
+      const tracked = await tracking(session);
       // A stopped gate closes nothing: the sweeper settles the session at its end.
       if (stopped || !tracked || tracked.ended || tracked.endingElsewhere) return "unknown";
       log({ event: "outage", session });
@@ -1216,7 +1401,7 @@ export function createGate<U>(config: GateConfig<U>): Gate {
       return tracked.ended ? "closed" : "closing";
     },
     async closeByResource(session) {
-      const tracked = sessions.get(session);
+      const tracked = await tracking(session);
       // A stopped gate closes nothing: the sweeper settles the session at its end.
       if (stopped || !tracked || tracked.ended || tracked.endingElsewhere) return { status: "unknown" };
       log({ event: "resource_close", session });
@@ -1226,6 +1411,9 @@ export function createGate<U>(config: GateConfig<U>): Gate {
     },
     async close() {
       stopped = true;
+      nextPass?.();
+      for (const clear of callBounds) clear();
+      callBounds.clear();
       for (const tracked of sessions.values()) {
         for (const slot of TIMER_SLOTS) disarm(tracked, slot);
         tracked.unwatch?.();
```

- [ ] **Step 6: Run the tests to verify they pass**

```bash
pnpm --filter @lxfoundry/stint-gate test
```

Expected: PASS, 267 tests in 12 files. The harness restores by default, so every earlier test of the gate now runs with a
listing that finds nothing, or the session the test put on the chain before the gate started.

- [ ] **Step 7: Commit (commit level)**

Run `pnpm typecheck && pnpm test`, then `pnpm e2e:local --only=10,24,25,26,34`: these restart the gate, which now restores.
Expected: PASS.

```bash
git add packages/gate
git commit -m "Restore a gate's sessions and their timers when it starts"
```

---

### Task 3: The example seller leaves its sessions to the restore

**Files:**
- Modify: `examples/seller/src/{chain,seller,index}.ts`, `e2e/src/targets/services.ts`, `examples/seller/README.md`,
  `examples/seller/fly.toml`
- Test: `examples/seller/test/{chain,seller}.test.ts`, `e2e/test/seller-start-up-close.test.ts`

**Interfaces:**
- Consumes: `createRpcChain(rpc, subscriptions, scanRpc)` (Task 1); the restore (Task 2); `sessionMatches` and
  `SellerTerms` from `@lxfoundry/stint-x402`.
- Produces, from the example seller:
  - `closableAtStart(sessions, keys, nowSeconds, offered: SellerTerms)` and `closeLeftSessions(rpc, scanRpc, funding,
    keys, offered: SellerTerms)`: the start-up close takes the terms the gate offers, and leaves the sessions on them;
  - `sellerTerms({ seller, receiverAuthorizer: KeyPairSigner }): SellerTerms`, exported, built from `sellerGateSettings`
    so that the two cannot differ.

- [ ] **Step 1: Write the failing tests**

In `examples/seller/test/chain.test.ts`:

```diff
--- a/examples/seller/test/chain.test.ts
+++ b/examples/seller/test/chain.test.ts
@@ -30,7 +30,7 @@ import {
   type Session,
   type SessionArgs,
 } from "@lxfoundry/stint-program-client";
-import { associatedTokenAddress } from "@lxfoundry/stint-x402";
+import { associatedTokenAddress, type SellerTerms } from "@lxfoundry/stint-x402";
 import { afterEach, describe, expect, it } from "vitest";
 import {
   DEVNET_GENESIS_HASH,
@@ -94,18 +94,38 @@ describe("the SOL the stack's keys are given", () => {
   });
 });
 
+/**
+ * What the deployment's gate sells now, for `receiverAuthorizer`: 2,000 base units a second, so that a session of the
+ * fixtures, at 1,000, is on terms it no longer offers, unless `terms` say otherwise.
+ */
+const offeredBy = (receiverAuthorizer: Address, terms: Partial<SellerTerms["terms"]> = {}): SellerTerms => ({
+  programId: STINT_PROGRAM_ADDRESS,
+  asset: MINT,
+  payTo: RECEIVER,
+  receiverAuthorizer,
+  terms: { rate: 2_000n, minSeconds: 5, maxSeconds: 300, ...terms },
+});
+
 describe("the sessions the start-up closes", () => {
-  it("closes the deployment's own sessions that are still paid for, and leaves the rest to the sweeper or their owner", () => {
+  const mine = { rentPayer: RENT_PAYER, receiverAuthorizer: AUTHORIZER };
+
+  it("closes the deployment's own sessions that are still paid for on terms it no longer offers, and leaves the rest to the sweeper or their owner", () => {
     const sessions = [listed(A), listed(B, { startedAt: 900n }), listed(C, { rentPayer: OTHER }), listed(D, { receiverAuthorizer: OTHER })];
-    expect(closableAtStart(sessions, { rentPayer: RENT_PAYER, receiverAuthorizer: AUTHORIZER }, 1_050n)).toEqual([A]);
+    expect(closableAtStart(sessions, mine, 1_050n, offeredBy(AUTHORIZER))).toEqual([A]);
+  });
+
+  it("leaves alone a session on the terms the gate offers, which the gate restores", () => {
+    const onTerms = listed(A, { mint: MINT, receiver: RECEIVER, minSeconds: 5, maxSeconds: 300 });
+    expect(closableAtStart([onTerms], mine, 1_050n, offeredBy(AUTHORIZER, { rate: 1_000n }))).toEqual([]);
+    expect(closableAtStart([onTerms], mine, 1_050n, offeredBy(AUTHORIZER))).toEqual([A]);
   });
 
   it("leaves alone a session that a close has ended, whose account stays while a share waits", () => {
-    expect(closableAtStart([listed(A, { endedAt: 1_040n })], { rentPayer: RENT_PAYER, receiverAuthorizer: AUTHORIZER }, 1_050n)).toEqual([]);
+    expect(closableAtStart([listed(A, { endedAt: 1_040n })], mine, 1_050n, offeredBy(AUTHORIZER))).toEqual([]);
   });
 
   it("leaves a session alone from its paid_until on", () => {
-    expect(closableAtStart([listed(A)], { rentPayer: RENT_PAYER, receiverAuthorizer: AUTHORIZER }, 1_100n)).toEqual([]);
+    expect(closableAtStart([listed(A)], mine, 1_100n, offeredBy(AUTHORIZER))).toEqual([]);
   });
 });
 
@@ -304,7 +324,9 @@ describe("the start-up close", () => {
     const scan = await fakeNode({ getProgramAccounts: () => listing([[SECOND, stored]]) });
     const node = await fakeNode(chainAnswers(new Map([[SECOND, stored]]), [1_050n]));
 
-    await expect(closeLeftSessions(node.rpc, scan.rpc, funding, { rentPayer: RENT_PAYER, receiverAuthorizer: authorizer })).resolves.toEqual({ closed: [SECOND], failed: [] });
+    await expect(
+      closeLeftSessions(node.rpc, scan.rpc, funding, { rentPayer: RENT_PAYER, receiverAuthorizer: authorizer }, offeredBy(authorizer.address)),
+    ).resolves.toEqual({ closed: [SECOND], failed: [] });
 
     // The sessions are listed on the scan node; each is read again, and closed, on the other.
     expect(scan.asked.map(({ method }) => method)).toEqual(["getProgramAccounts"]);
@@ -337,7 +359,21 @@ describe("the start-up close", () => {
     // Paid for at the listing, on the chain's clock; at 1,100, when it is read again, it is the sweeper's.
     const node = await fakeNode(chainAnswers(new Map([[SECOND, expired]]), [1_050n, 1_100n]));
 
-    await expect(closeLeftSessions(node.rpc, scan.rpc, funding, { rentPayer: RENT_PAYER, receiverAuthorizer: authorizer })).resolves.toEqual({ closed: [], failed: [] });
+    await expect(
+      closeLeftSessions(node.rpc, scan.rpc, funding, { rentPayer: RENT_PAYER, receiverAuthorizer: authorizer }, offeredBy(authorizer.address)),
+    ).resolves.toEqual({ closed: [], failed: [] });
+    expect(node.asked.map(({ method }) => method)).not.toContain("sendTransaction");
+  });
+
+  it("leaves a session on the terms the gate offers to the gate's restore, and sends nothing for it", async () => {
+    const { funding, authorizer } = await signers();
+    const stored = sessionBytes(RENT_PAYER, authorizer.address);
+    const scan = await fakeNode({ getProgramAccounts: () => listing([[SECOND, stored]]) });
+    const node = await fakeNode(chainAnswers(new Map([[SECOND, stored]]), [1_050n]));
+
+    await expect(
+      closeLeftSessions(node.rpc, scan.rpc, funding, { rentPayer: RENT_PAYER, receiverAuthorizer: authorizer }, offeredBy(authorizer.address, { rate: 1_000n })),
+    ).resolves.toEqual({ closed: [], failed: [] });
     expect(node.asked.map(({ method }) => method)).not.toContain("sendTransaction");
   });
 
@@ -360,7 +396,7 @@ describe("the start-up close", () => {
       },
     });
 
-    const report = await closeLeftSessions(node.rpc, scan.rpc, funding, { rentPayer: RENT_PAYER, receiverAuthorizer: authorizer });
+    const report = await closeLeftSessions(node.rpc, scan.rpc, funding, { rentPayer: RENT_PAYER, receiverAuthorizer: authorizer }, offeredBy(authorizer.address));
 
     expect(report.closed).toEqual([SECOND]);
     expect(report.failed).toEqual([{ session: FIRST, error: expect.stringContaining("https://rpc.example.invalid") }]);
```

In `examples/seller/test/seller.test.ts`:

```diff
--- a/examples/seller/test/seller.test.ts
+++ b/examples/seller/test/seller.test.ts
@@ -1,9 +1,10 @@
 import { generateKeyPairSigner } from "@solana/kit";
 import { startStream, type RunningStream } from "@lxfoundry/stint-example-stream";
 import type { FacilitatorClient, GateChain } from "@lxfoundry/stint-gate";
-import { HEADERS, SOLANA_DEVNET, decodePaymentRequiredHeader, readElapsedRequirements } from "@lxfoundry/stint-x402";
+import { STINT_PROGRAM_ADDRESS } from "@lxfoundry/stint-program-client";
+import { HEADERS, SOLANA_DEVNET, USDC_DEVNET, decodePaymentRequiredHeader, readElapsedRequirements } from "@lxfoundry/stint-x402";
 import { afterEach, describe, expect, it } from "vitest";
-import { IDLE_CLOSE_SECONDS, SELLER_TERMS, sellerGateSettings } from "../src/seller.js";
+import { IDLE_CLOSE_SECONDS, SELLER_TERMS, sellerGateSettings, sellerTerms } from "../src/seller.js";
 
 const PROGRAM = "5iCYPqLjCWw5KzQTU6NBUhR2hxg5SWGmS1ctUn3qESvr";
 
@@ -73,4 +74,17 @@ describe("the seller's offer", () => {
     expect(SELLER_TERMS).toEqual({ rate: 1_000n, minSeconds: 5, maxSeconds: 1000 });
     expect(IDLE_CLOSE_SECONDS).toBe(30);
   });
+
+  it("names the terms its gate offers for the start-up close, which leaves the sessions on them to the gate", async () => {
+    const seller = (await generateKeyPairSigner()).address;
+    const receiverAuthorizer = await generateKeyPairSigner();
+
+    expect(sellerTerms({ seller, receiverAuthorizer })).toEqual({
+      programId: STINT_PROGRAM_ADDRESS,
+      asset: USDC_DEVNET.mint,
+      payTo: seller,
+      receiverAuthorizer: receiverAuthorizer.address,
+      terms: SELLER_TERMS,
+    });
+  });
 });
```

In `e2e/test/seller-start-up-close.test.ts`:

```diff
--- a/e2e/test/seller-start-up-close.test.ts
+++ b/e2e/test/seller-start-up-close.test.ts
@@ -1,18 +1,19 @@
 import { createStintClient } from "@lxfoundry/stint-client";
 import { findClose } from "@lxfoundry/stint-conformance";
 import { closeLeftSessions } from "@lxfoundry/stint-example-seller";
-import { CloseKind, fetchMaybeSession } from "@lxfoundry/stint-program-client";
-import { associatedTokenAddress, lamportBalances, tokenBalanceChanges } from "@lxfoundry/stint-x402";
+import { CloseKind, STINT_PROGRAM_ADDRESS, fetchMaybeSession } from "@lxfoundry/stint-program-client";
+import { USDC_DEVNET, associatedTokenAddress, lamportBalances, tokenBalanceChanges, type SellerTerms } from "@lxfoundry/stint-x402";
 import { fetchSysvarClock } from "@solana/sysvars";
 import { afterAll, beforeAll, describe, expect, it } from "vitest";
 import { fundSol, newHarnessKey } from "../src/fixtures/keys.js";
 import { waitForNewSlot } from "../src/network/surfnet.js";
 import { startLocalStack, type LocalStack } from "../src/targets/local.js";
+import { TEST_TERMS } from "../src/targets/services.js";
 
 // The example seller (`examples/seller`) closes, at its start, the sessions an earlier process of the deployment left
-// open: those whose rent payer and receiver authorizer are its own and whose paid time has not run out, with a `Standard`
-// close its receiver authorizer signs. Here the stack's gate and facilitator are that earlier process: they open the
-// sessions, then stop, as a restart stops them.
+// open on terms that its gate no longer offers: those whose rent payer and receiver authorizer are its own and whose paid
+// time has not run out, with a `Standard` close its receiver authorizer signs. Its gate restores the others. Here the
+// stack's gate and facilitator are that earlier process: they open the sessions, then stop, as a restart stops them.
 
 /** The node is ours: a read right after a write is not answered from behind, but a close lands a moment after it is sent. */
 const READ_RETRY = { attempts: 20, delayMs: 100 };
@@ -28,7 +29,7 @@ describe("the example seller's start-up close, on the local stack", () => {
     await stack?.stop();
   });
 
-  it("closes a session an earlier process left open and paid for, paying the seller for the time used and refunding the buyer the rest, and leaves an expired one to the sweeper", async () => {
+  it("leaves a session an earlier process left open on the gate's terms to the gate; closes one on terms it no longer offers, paying the seller for the time used and refunding the buyer the rest; and leaves an expired one to the sweeper", async () => {
     const context = stack.context();
     const control = context.stack!;
     const rpc = stack.network.rpc;
@@ -65,11 +66,23 @@ describe("the example seller's start-up close, on the local stack", () => {
     fundSol(stack.network, funding.signer.address, 1);
     await waitForNewSlot(rpc);
 
-    const report = await closeLeftSessions(rpc, rpc, funding.signer, {
-      rentPayer: stack.keys.rentPayer.signer.address,
-      receiverAuthorizer: stack.keys.receiverAuthorizer.signer,
+    const keys = { rentPayer: stack.keys.rentPayer.signer.address, receiverAuthorizer: stack.keys.receiverAuthorizer.signer };
+    /** What the stack's gate sells, with `terms` in place of its own. */
+    const offered = (terms: SellerTerms["terms"]): SellerTerms => ({
+      programId: STINT_PROGRAM_ADDRESS,
+      asset: USDC_DEVNET.mint,
+      payTo: stack.keys.seller.signer.address,
+      receiverAuthorizer: stack.keys.receiverAuthorizer.signer.address,
+      terms,
     });
 
+    // On the terms the gate still offers, the session is the gate's to restore: the start-up sends nothing.
+    expect(await closeLeftSessions(rpc, rpc, funding.signer, keys, offered(TEST_TERMS))).toEqual({ closed: [], failed: [] });
+    expect((await fetchMaybeSession(rpc, paidFor.id, { commitment: "confirmed" })).exists).toBe(true);
+
+    // The deployment now sells at twice the rate: the gate would refuse the session, so the start-up closes it.
+    const report = await closeLeftSessions(rpc, rpc, funding.signer, keys, offered({ ...TEST_TERMS, rate: 2n * TEST_TERMS.rate }));
+
     expect(report).toEqual({ closed: [paidFor.id], failed: [] });
     const found = await findClose(rpc, paidFor.id, READ_RETRY);
     expect(found, "the close is on the chain").toBeDefined();
```

- [ ] **Step 2: Run them to verify they fail**

```bash
pnpm --filter @lxfoundry/stint-example-seller exec vitest run test/chain.test.ts test/seller.test.ts
pnpm --filter @lxfoundry/stint-e2e test test/seller-start-up-close.test.ts
```

Expected: FAIL, 3 of 21 tests in the seller's two files (`sellerTerms` is not a function, or the session on the gate's terms is
closed), and the end-to-end test (the session on the terms the gate offers is closed).

- [ ] **Step 3: The start-up close**

In `examples/seller/src/chain.ts`:

```diff
--- a/examples/seller/src/chain.ts
+++ b/examples/seller/src/chain.ts
@@ -33,7 +33,7 @@ import {
   paidUntil,
   type Session,
 } from "@lxfoundry/stint-program-client";
-import { associatedTokenAddress, redactUrls } from "@lxfoundry/stint-x402";
+import { associatedTokenAddress, redactUrls, sessionMatches, type SellerTerms } from "@lxfoundry/stint-x402";
 import { fetchSysvarClock } from "@solana/sysvars";
 
 /** Devnet's genesis hash: the network identifier `solana:EtWT…` is its first 32 characters (spec §5.1). */
@@ -122,19 +122,26 @@ export interface ListedSession {
 
 /**
  * The sessions a start-up closes: those this deployment opened (its rent payer) for its gate (its receiver authorizer)
- * whose paid time has not run out. The receiver authorizer may close them before `paid_until` (spec §4.3); from then on
- * the sweeper closes them, as it closes any expired session naming the facilitator's rent payer (spec §6.4). A session
- * that a close has ended is not open any more, though its account stays while a share waits (spec §4.3).
+ * whose paid time has not run out, on terms that the gate no longer offers (`offered`), such as an earlier price. The
+ * gate restores the others when it starts (spec §7.3), and their buyers reconnect; it would refuse these. The receiver
+ * authorizer may close them before `paid_until` (spec §4.3); from then on the sweeper closes them, as it closes any
+ * expired session naming the facilitator's rent payer (spec §6.4). A session that a close has ended is not open any
+ * more, though its account stays while a share waits (spec §4.3).
  */
 export function closableAtStart(
   sessions: readonly ListedSession[],
   keys: { readonly rentPayer: Address; readonly receiverAuthorizer: Address },
   nowSeconds: bigint,
+  offered: SellerTerms,
 ): Address[] {
   return sessions
     .filter(
       ({ stored }) =>
-        !hasEnded(stored) && stored.rentPayer === keys.rentPayer && stored.receiverAuthorizer === keys.receiverAuthorizer && paidUntil(stored) > nowSeconds,
+        !hasEnded(stored) &&
+        stored.rentPayer === keys.rentPayer &&
+        stored.receiverAuthorizer === keys.receiverAuthorizer &&
+        paidUntil(stored) > nowSeconds &&
+        !sessionMatches(stored, offered),
     )
     .map(({ address }) => address);
 }
@@ -168,25 +175,27 @@ async function chainNow(rpc: Rpc<SolanaRpcApi>): Promise<bigint> {
 }
 
 /**
- * Closes the sessions an earlier process left open (`closableAtStart`, on the chain's clock), each with a `Standard`
- * close signed by the receiver authorizer, its fee paid by the funding key: the seller is paid for the time used, the
- * buyer refunded the rest. Each is read again on `rpc` first, since `scanRpc` may be another node. A share whose account
- * is closed waits in the vault for its owner's claim (spec §4.3), so nothing is created for anyone. A close that fails is
- * reported, and the session is left to the sweeper at its paid time. Never throws for one session.
+ * Closes the sessions an earlier process left open on terms that the gate no longer offers (`closableAtStart`, on the
+ * chain's clock), each with a `Standard` close signed by the receiver authorizer, its fee paid by the funding key: the
+ * seller is paid for the time used, the buyer refunded the rest. Each is read again on `rpc` first, since `scanRpc` may
+ * be another node. A share whose account is closed waits in the vault for its owner's claim (spec §4.3), so nothing is
+ * created for anyone. A close that fails is reported, and the session is left to the sweeper at its paid time. Never
+ * throws for one session.
  */
 export async function closeLeftSessions(
   rpc: Rpc<SolanaRpcApi>,
   scanRpc: Rpc<SolanaRpcApi>,
   funding: KeyPairSigner,
   keys: { readonly rentPayer: Address; readonly receiverAuthorizer: KeyPairSigner },
+  offered: SellerTerms,
 ): Promise<CleanUpReport> {
   const mine = { rentPayer: keys.rentPayer, receiverAuthorizer: keys.receiverAuthorizer.address };
   const report: { closed: Address[]; failed: { session: Address; error: string }[] } = { closed: [], failed: [] };
-  for (const session of closableAtStart(await listSessionsOf(scanRpc, keys.rentPayer), mine, await chainNow(rpc))) {
+  for (const session of closableAtStart(await listSessionsOf(scanRpc, keys.rentPayer), mine, await chainNow(rpc), offered)) {
     try {
       const current = await fetchMaybeSession(rpc, session, { commitment: "confirmed" });
       // Read just before the close is built: one read as expired is the sweeper's, and one read as ended is over.
-      if (!current.exists || closableAtStart([{ address: session, stored: current.data }], mine, await chainNow(rpc)).length === 0) continue;
+      if (!current.exists || closableAtStart([{ address: session, stored: current.data }], mine, await chainNow(rpc), offered).length === 0) continue;
       const stored = current.data;
       await sendInstructions(rpc, funding, [
         getCloseInstruction({
```

In `examples/seller/src/seller.ts`:

```diff
--- a/examples/seller/src/seller.ts
+++ b/examples/seller/src/seller.ts
@@ -12,7 +12,7 @@ import { startStream, type StreamConfig } from "@lxfoundry/stint-example-stream"
 import { startFacilitator } from "@lxfoundry/stint-facilitator";
 import { createFacilitatorClient, createRpcChain } from "@lxfoundry/stint-gate";
 import { STINT_PROGRAM_ADDRESS } from "@lxfoundry/stint-program-client";
-import { SOLANA_DEVNET, USDC_DEVNET, associatedTokenAddress, redactUrls, type RetryOptions, type Terms } from "@lxfoundry/stint-x402";
+import { SOLANA_DEVNET, USDC_DEVNET, associatedTokenAddress, redactUrls, type RetryOptions, type SellerTerms, type Terms } from "@lxfoundry/stint-x402";
 import { assertDevnet, assertProgramDeployed, closeLeftSessions, ensureTokenAccount, fundingNeeded, lamportsToSend, topUpSol } from "./chain.js";
 import type { SellerConfig } from "./config.js";
 import { deriveSellerKeys, type SellerKeys } from "./keys.js";
@@ -57,6 +57,18 @@ export function sellerGateSettings(keys: { readonly seller: Address; readonly re
   };
 }
 
+/** What the gate sells, as its check of a session's terms takes it (spec §7.2, check 4), from its settings. */
+export function sellerTerms(keys: { readonly seller: Address; readonly receiverAuthorizer: KeyPairSigner }): SellerTerms {
+  const settings = sellerGateSettings(keys);
+  return {
+    programId: STINT_PROGRAM_ADDRESS,
+    asset: settings.asset.mint,
+    payTo: settings.payTo,
+    receiverAuthorizer: settings.receiverAuthorizer.address,
+    terms: settings.terms,
+  };
+}
+
 /** The page served at `/`: this offer, how to try it, and what Stint provides. */
 export function sellerLandingPage(origin: string): string {
   return landingPage({
@@ -109,7 +121,8 @@ async function fundStack(rpc: Rpc<SolanaRpcApi>, keys: SellerKeys): Promise<void
 /**
  * The example seller (spec §6, §7, §8): Kora behind its API key, the facilitator with its sweeper on 127.0.0.1, and
  * the stream with its gate on `config.host:config.port`, announcing `config.publicOrigin`. It starts only on devnet,
- * with the program deployed, once its keys hold their SOL and the sessions an earlier process left open are closed.
+ * with the program deployed, once its keys hold their SOL and the sessions an earlier process left open on terms the gate
+ * no longer offers are closed. The gate restores the others as it starts (spec §7.3).
  */
 export async function startSeller(config: SellerConfig, log: Log = jsonLog): Promise<RunningSeller> {
   const rpc = createSolanaRpc(config.rpcUrl);
@@ -120,10 +133,13 @@ export async function startSeller(config: SellerConfig, log: Log = jsonLog): Pro
   if (scanRpc !== rpc) await assertDevnet(scanRpc);
   await assertProgramDeployed(rpc);
   await fundStack(rpc, keys);
-  const cleaned = await closeLeftSessions(rpc, scanRpc, keys.funding.signer, {
-    rentPayer: keys.rentPayer.signer.address,
-    receiverAuthorizer: keys.receiverAuthorizer.signer,
-  });
+  const cleaned = await closeLeftSessions(
+    rpc,
+    scanRpc,
+    keys.funding.signer,
+    { rentPayer: keys.rentPayer.signer.address, receiverAuthorizer: keys.receiverAuthorizer.signer },
+    sellerTerms({ seller: keys.seller.signer.address, receiverAuthorizer: keys.receiverAuthorizer.signer }),
+  );
   log({ event: "start_clean_up", closed: cleaned.closed, failed: cleaned.failed });
 
   // Filled as each service starts, the last started first: the stops run in that order.
@@ -180,8 +196,9 @@ export async function startSeller(config: SellerConfig, log: Log = jsonLog): Pro
       gate: {
         ...sellerGateSettings({ seller: keys.seller.signer.address, receiverAuthorizer: keys.receiverAuthorizer.signer }),
         facilitator: createFacilitatorClient(facilitator.url, facilitatorApiKey),
-        // The gate follows each session's account over the node's WebSocket (spec §7.3).
-        chain: createRpcChain(rpc, createSolanaRpcSubscriptions(config.wsUrl)),
+        // The gate follows each session's account over the node's WebSocket (spec §7.3), and lists the sessions it
+        // restores on the scan endpoint.
+        chain: createRpcChain(rpc, createSolanaRpcSubscriptions(config.wsUrl), scanRpc),
         log,
       },
     });
```

In `examples/seller/src/index.ts`:

```diff
--- a/examples/seller/src/index.ts
+++ b/examples/seller/src/index.ts
@@ -1,5 +1,16 @@
 export { closeLeftSessions, type CleanUpReport } from "./chain.js";
 export { SellerConfigError, loadSeed, loadSellerConfig, type SellerConfig } from "./config.js";
 export { KEY_INDEX, deriveSellerKey, deriveSellerKeys, describeKeys, type SellerKey, type SellerKeys } from "./keys.js";
-export { IDLE_CLOSE_SECONDS, SELLER_DURATIONS, SELLER_TERMS, jsonLog, sellerGateSettings, sellerLandingPage, startSeller, type Log, type RunningSeller } from "./seller.js";
+export {
+  IDLE_CLOSE_SECONDS,
+  SELLER_DURATIONS,
+  SELLER_TERMS,
+  jsonLog,
+  sellerGateSettings,
+  sellerLandingPage,
+  sellerTerms,
+  startSeller,
+  type Log,
+  type RunningSeller,
+} from "./seller.js";
 export { LATEST_RELEASE_URL, LIVE_DEMO_GUIDE_URL, REPOSITORY_URL, SPECIFICATION_URL, landingPage, usdc, type LandingPageInput } from "./landing.js";
```

- [ ] **Step 4: The stack's gate lists through the scan endpoint**

In `e2e/src/targets/services.ts`:

```diff
--- a/e2e/src/targets/services.ts
+++ b/e2e/src/targets/services.ts
@@ -1,5 +1,5 @@
 import { randomBytes, randomUUID } from "node:crypto";
-import { createSolanaRpcSubscriptions, type Address, type Rpc, type SolanaRpcApi } from "@solana/kit";
+import { createSolanaRpc, createSolanaRpcSubscriptions, type Address, type Rpc, type SolanaRpcApi } from "@solana/kit";
 import type { AdminCloseAnswer, GateStartOptions } from "@lxfoundry/stint-conformance";
 import { STINT_PROGRAM_ADDRESS } from "@lxfoundry/stint-program-client";
 import { createStreamAdapter, startStream, type RunningStream, type StreamConfig } from "@lxfoundry/stint-example-stream";
@@ -43,7 +43,10 @@ export interface ServicesOptions {
   readonly readRetry?: RetryOptions;
   /** Milliseconds between the facilitator's sweeps. Default `TEST_SWEEPER_INTERVAL_MS`. */
   readonly sweeperIntervalMs?: number;
-  /** An endpoint that lists the program's accounts for the sweeper, if `rpcUrl` refuses that (a provider's free tier may). Default `rpcUrl`. */
+  /**
+   * An endpoint that lists the program's accounts for the sweeper and the gate's restore, if `rpcUrl` refuses that (a
+   * provider's free tier may). Default `rpcUrl`.
+   */
   readonly scanRpcUrl?: string;
 }
 
@@ -68,7 +71,8 @@ export interface Services {
    */
   stopGate(): Promise<void>;
   /**
-   * Starts the gate again on the port it had. The new gate has no memory of earlier sessions. `options` hold for that gate only:
+   * Starts the gate again on the port it had. The new gate restores from the chain the sessions that name its receiver
+   * authorizer (spec §7.3, "Restarts"), as it starts. `options` hold for that gate only:
    * the next start without them brings up an ordinary one. Safe to repeat when the calls are
    * made one after another, not for two that overlap: they race for the port. It does nothing once `stop()` has been called: a
    * gate started then would be one that nothing stops.
@@ -197,8 +201,13 @@ export async function startServices(options: ServicesOptions): Promise<Services>
         maxTimeoutSeconds: options.maxTimeoutSeconds,
         readRetry: options.readRetry,
         facilitator: createFacilitatorClient(latestFacilitator.url, facilitatorApiKey),
-        // The gate follows each session's account over the node's WebSocket (spec §7.3).
-        chain: createRpcChain(options.rpc, createSolanaRpcSubscriptions(options.rpcWsUrl)),
+        // The gate follows each session's account over the node's WebSocket (spec §7.3), and lists the sessions it restores
+        // on the scan endpoint, when there is one.
+        chain: createRpcChain(
+          options.rpc,
+          createSolanaRpcSubscriptions(options.rpcWsUrl),
+          options.scanRpcUrl ? createSolanaRpc(options.scanRpcUrl) : undefined,
+        ),
       },
     };
     let running: RunningStream | undefined = await startStream(streamConfig);
```

- [ ] **Step 5: The seller's docs**

In `examples/seller/README.md`:

```diff
--- a/examples/seller/README.md
+++ b/examples/seller/README.md
@@ -21,7 +21,7 @@ platform's checks.
 | `STINT_SELLER_SEED` | 64 hexadecimal characters (`openssl rand -hex 32`), or a recovery phrase of 12 to 24 words in quotes. Every key of the deployment derives from it, by this example's own rule, so a phrase does not give the addresses a wallet shows for it. Required; secret |
 | `STINT_SELLER_RPC_URL` | A devnet RPC endpoint, http or https. Required; it may carry an API key, so treat it as a secret |
 | `STINT_SELLER_WS_URL` | Its WebSocket endpoint. Default: the RPC URL with `ws` for `http`. It may carry an API key too |
-| `STINT_SELLER_SCAN_RPC_URL` | An endpoint that answers `getProgramAccounts`, for the start-up and the sweeper, if the RPC URL's provider refuses it, such as `https://api.devnet.solana.com`. Default: the RPC URL |
+| `STINT_SELLER_SCAN_RPC_URL` | An endpoint that answers `getProgramAccounts`, for the start-up, the gate's restore and the sweeper, if the RPC URL's provider refuses it, such as `https://api.devnet.solana.com`. Default: the RPC URL |
 | `PORT` | The stream's port. Default 8080 |
 | `HOST` | The stream's address. Default `0.0.0.0` |
 | `PUBLIC_ORIGIN` | The origin buyers reach the stream at, such as `https://stint-demo.lxfoundry.ai`. Required: session tokens are checked against it |
@@ -43,9 +43,9 @@ Five keys derive from the seed, by this example's own rule:
 | 4 | seller | The USDC that buyers pay |
 
 Use a seed made for this deployment: not the devnet harness's `STINT_DEVNET_SEED`, nor another deployment's. At each
-start the process closes the open sessions of this deployment that are still paid for (those whose rent payer and
-receiver authorizer are its own), so two processes on one seed would close each other's sessions and spend from the
-same keys. The harness's seed also controls the harness's funding key: a copy of it on a server is a copy of that key,
+start the process takes over the open sessions of this deployment (see [In operation](#in-operation)): its gate restores
+those that name its receiver authorizer, and closes the ones that nobody connects to. Two processes on one seed would
+close each other's sessions, and spend from the same keys. The harness's seed also controls the harness's funding key: a copy of it on a server is a copy of that key,
 even though this example derives other addresses from it.
 
 Make a seed and print the addresses (in WSL, from the repository root):
@@ -63,8 +63,8 @@ both are empty), and look at its balance before each deploy (for example `solana
 
 The start-up's own check is smaller. It keeps 0.01 SOL beyond what it sends, and only when it has something to send: a
 restart that finds the two keys full and the seller's USDC account in place checks nothing. Yet the start-up closes each
-session an earlier process left open, and the funding key pays the fee of each close: two signatures, 10,000 lamports.
-0.05 SOL pays for thousands of them.
+session an earlier process left open on terms that the gate no longer offers, after a change of price for example, and
+the funding key pays the fee of each close: two signatures, 10,000 lamports. 0.05 SOL pays for thousands of them.
 
 A close the key cannot pay for is not retried. Its session is listed under `failed` in the `start_clean_up` line, and it
 runs to the end of its paid time, when the sweeper closes it: the seller is paid in full, and the buyer is not refunded
@@ -72,9 +72,9 @@ the unused time.
 
 ## Running it locally
 
-Run it locally on a seed of its own, never the deployment's: its start-up closes the open sessions of its seed's rent
-payer, and on the deployment's seed that would close the live deployment's sessions, refunding their buyers and
-dropping their connections. Make the local seed once, fund its funding key as above, and run it with Kora 2.0.5 on the
+Run it locally on a seed of its own, never the deployment's: it takes over the open sessions of its seed's keys, and on
+the deployment's seed it would close the live deployment's sessions, as idle or as on other terms, refunding their
+buyers and dropping their connections. Make the local seed once, fund its funding key as above, and run it with Kora 2.0.5 on the
 `PATH` (`cargo install kora-cli --version 2.0.5 --locked`, or `KORA_BIN`):
 
     (umask 077; mkdir -p ~/.config/stint; openssl rand -hex 32 > ~/.config/stint/seller-seed-local)
@@ -89,8 +89,10 @@ It logs one JSON line per event on stdout, `at` first, with every URL cut to its
 
     {"at":"2026-01-01T12:00:00.000Z","event":"start_clean_up","closed":[],"failed":[]}
     {"at":"2026-01-01T12:00:09.000Z","event":"ready","url":"http://127.0.0.1:8080","origin":"http://127.0.0.1:8080","seller":"<the seller's address>"}
+    {"at":"2026-01-01T12:00:09.400Z","event":"restored","sessions":0}
 
-`ready` comes once the stream listens. Then:
+`ready` comes once the stream listens, and `restored` once its gate has restored the sessions an earlier process left
+open (a `restore` line for each). Then:
 
     curl -s http://127.0.0.1:8080/health                                   # {"ok":true}
     curl -si -X POST 'http://127.0.0.1:8080/sessions?seconds=100' | head -1  # HTTP/1.1 402 Payment Required
@@ -146,14 +148,19 @@ From the repository root, with `flyctl` signed in:
 ## In operation
 
 - The machine runs all the time: `fly.toml` turns off Fly.io's automatic stop and start, and keeps one machine.
-- The gate keeps its sessions in memory. A deploy or a restart drops every open connection and every session the gate
-  knew. The new process's start-up then closes each session the old one left open while it is still paid for: the
-  seller is paid for the time used and the buyer gets the rest back. A session whose paid time has run out by then is
-  the sweeper's. Keep the margin on the funding key for those closes (above).
+- The gate keeps its sessions in memory, so a deploy or a restart drops every open connection. As it starts, the new
+  process's gate restores from the chain the sessions that name its receiver authorizer and that it still sells: their
+  buyers reconnect, and go on to the end of their paid time; a session that nobody reconnects to is closed
+  `idleCloseSeconds` (30 s) after the restore, and its buyer gets the rest back. A session whose paid time ran out
+  meanwhile is closed at once, or by the sweeper. Each is logged (`restore`), then the count (`restored`).
+- Before that, the start-up closes each session that the old process left open on terms the gate no longer offers,
+  after a change of price for example, while it is still paid for: the seller is paid for the time used and the buyer
+  gets the rest back. Keep the margin on the funding key for those closes (above).
 - The stream listens only after that start-up, which `fly.toml` allows 90 s. A buyer's close made before it fails to
-  connect, and the start-up's close ends the session on the chain, where the buyer's client can see it. After it
-  listens, a close for a session the new gate does not know answers `404`: such a session, the sweeper's or one whose
-  close failed, ends at its paid time.
+  connect. Once it listens, a close of a session that the gate has yet to restore waits for the restore, 20 s at most:
+  10 s beyond the 10 s that the gate gives a node to catch up.
+  If the gate cannot list the sessions (a `restore_failed` line: set `STINT_SELLER_SCAN_RPC_URL` if the provider refuses
+  `getProgramAccounts`), it tries again, and a buyer who reconnects is served all the same.
 - The facilitator is not public. The `closeUrl` in the offers names its internal address, `http://127.0.0.1:<port>/close`:
   a client that falls back on the sponsored close would call that address on the buyer's own machine, so that
   fallback does not apply to this deployment. The gate's close is the path.
```

In `examples/seller/fly.toml`:

```diff
--- a/examples/seller/fly.toml
+++ b/examples/seller/fly.toml
@@ -1,5 +1,5 @@
-# The example seller as one always-on machine. The gate keeps sessions in memory, so the app runs one machine,
-# which Fly.io neither stops when idle nor starts a second of.
+# The example seller as one always-on machine. The gate keeps sessions in memory, and restores them from the chain when
+# it starts, so the app runs one machine, which Fly.io neither stops when idle nor starts a second of.
 # Deploy from the repository root (examples/seller/README.md):
 #   fly deploy . --config examples/seller/fly.toml --dockerfile examples/seller/Dockerfile --ignorefile examples/seller/Dockerfile.dockerignore --ha=false
 # --ha=false: a first deploy otherwise adds a spare machine, and two machines are two processes on one seed.
@@ -21,7 +21,7 @@ kill_timeout = 20
 
 [deploy]
   # One machine replaced by its successor. Not bluegreen or canary: those run two machines at once, two processes on
-  # one seed, each closing the other's sessions at its start-up.
+  # one seed, each restoring the other's sessions and closing as idle those whose buyers stay connected to the other.
   strategy = "rolling"
 
 [env]
@@ -37,7 +37,8 @@ kill_timeout = 20
   min_machines_running = 1
 
   [[http_service.checks]]
-    # The start-up funds the keys and closes the sessions an earlier machine left before the stream listens.
+    # The start-up funds the keys, and closes the sessions an earlier machine left on terms it no longer sells, before
+    # the stream listens.
     grace_period = "90s"
     interval = "15s"
     timeout = "5s"
```

- [ ] **Step 6: Run the tests to verify they pass**

```bash
pnpm --filter @lxfoundry/stint-example-seller test
pnpm --filter @lxfoundry/stint-e2e test test/seller-start-up-close.test.ts test/services.test.ts
```

Expected: PASS, 66 tests in the seller package, and 12 in the two end-to-end files.

- [ ] **Step 7: Commit (commit level)**

Run `pnpm typecheck && pnpm test`. Expected: PASS.

```bash
git add examples/seller e2e
git commit -m "Leave a seller's sessions on its terms to its gate's restore"
```

---

### Task 4: Scenario 23, the docs, and the branch level

**Files:**
- Create: `conformance/src/scenarios/23-gate-restart.ts`
- Modify: `conformance/src/catalogue.ts`, `conformance/src/types.ts`,
  `conformance/src/scenarios/25-gate-and-facilitator-unreachable-at-close.ts`, `README.md`, `docs/plans/README.md`
- Test: `conformance/test/catalogue.test.ts`

**Interfaces:**
- Consumes: the restore (Task 2); `whileGateStopped` (scenario 26), `watchWhilePaying`, `awaitClose`.
- Produces: `gateRestart(context)`, scenario 23 in the catalogue.

- [ ] **Step 1: Write the scenario**

Two sessions, each with its own buyer, lent what the sessions cost on devnet and no more: `pnpm e2e:local` checks that
the scenarios together lend no more than a devnet run's funding key spares. The first is connected while a payer changes a
watched account; the second, opened just before the gate stops, nobody connects to. After the restart, a top-up asked for
without a payment is answered `402` only because the gate restored the session (an untracked one gets `404`, as in
scenario 17), and waits for the restore's first pass. The buyer then reconnects at once, since the restored gate counts the
idle close from the restore, tops up while connected, and is served until the new `paidUntil`. The second is
watched meanwhile: the gate closes it with `Standard`, signed by the receiver authorizer, no sooner than `idleCloseSeconds`
after the restart and before its `paidUntil`. The time between the restart and the restore is measured on the
monotonic clock: the wall clock can step back. Create `conformance/src/scenarios/23-gate-restart.ts`:

```ts
import type { StintSession } from "@lxfoundry/stint-client";
import { CloseKind, dueAt, fetchMaybeSession, paidUntil, type Session } from "@lxfoundry/stint-program-client";
import { associatedTokenAddress, tokenBalanceChanges } from "@lxfoundry/stint-x402";
import { expectEqual, expectTrue, waitFor } from "../assert.js";
import { awaitClose } from "../closes.js";
import { buyerClient, closePollMs, sessionSeconds } from "../helpers.js";
import { readUntil } from "../reads.js";
import { describeError } from "../runner.js";
import type { Buyer, ScenarioContext } from "../types.js";
import { watchWhilePaying } from "../watch.js";
import { whileGateStopped } from "./26-expired-session-nobody-closes.js";

/** The test offer's idle close (spec §12.6), in seconds: the restored gate closes a session nobody connects to after it. */
const IDLE_CLOSE_SECONDS = 10;

interface Opened {
  readonly buyer: Buyer;
  readonly session: StintSession;
  readonly stored: Session;
  readonly read: () => ReturnType<typeof fetchMaybeSession>;
}

/** Opens a session of `seconds` for the buyer through the gate, and reads what the chain stored. */
async function openSession(context: ScenarioContext, buyer: Buyer, seconds: number): Promise<Opened> {
  const session = await buyerClient(buyer).open(context.gateUrl, { seconds });
  const read = () => fetchMaybeSession(context.rpc, session.id, { commitment: "confirmed" });
  const account = await readUntil(context.readRetry, read, (found) => found.exists);
  expectTrue(account.exists, "the session exists on-chain after the open");
  expectEqual(account.data.deposited, session.cost, "the deposit credited at open");
  return { buyer, session, stored: account.data, read };
}

/**
 * The connected session after the restart. A top-up asked for without a payment is answered `402` only for a session the
 * gate tracks, and `404` otherwise (scenario 17): it waits for the restore's first pass, and so shows that the restore
 * brought the session back. The buyer reconnects at once, since the restored gate counts the idle close from the restore,
 * tops up while connected, and is served until the new `paidUntil`, where the session is settled with `AtExpiry`, as in
 * scenario 3.
 */
async function reconnectedAndToppedUp(context: ScenarioContext, connected: Opened, payer: Buyer, watched: Buyer): Promise<void> {
  const firstEndMs = connected.session.paidUntil * 1_000;
  const seconds = sessionSeconds(context.target, 10);
  const asked = await fetch(`${context.gateUrl}/sessions/${connected.session.id}/top-up?seconds=${seconds}`, { method: "POST" });
  expectEqual(asked.status, 402, "the restarted gate offers a top-up of the session: it restored it");

  const watch = await watchWhilePaying(context, connected.session, payer, watched);
  let deposited: bigint;
  let endMs: number;
  try {
    const extended = await connected.session.topUp({ seconds });
    expectEqual(extended.paidUntil * 1_000, firstEndMs + seconds * 1_000, "the top-up moves paid_until by the seconds it bought");
    endMs = extended.paidUntil * 1_000;
    const toppedUp = await readUntil(context.readRetry, connected.read, (read) => read.exists && paidUntil(read.data) === BigInt(extended.paidUntil));
    expectTrue(toppedUp.exists, "the session is still open after the top-up");
    deposited = toppedUp.data.deposited;
    await waitFor(() => watch.closeCode !== undefined, Math.max(1_000, endMs + 30_000 - Date.now()), "the connection is closed within 30 s of the new paid_until");
  } finally {
    await watch.stop();
  }
  expectEqual(watch.closeCode, 4402, "the new connection is dropped with 4402");
  expectTrue(watch.paymentFailure === undefined, "every payment that changed the watched account went through");
  expectTrue(
    watch.frames.some((at) => at > firstEndMs + 2_000 && at <= endMs),
    "frames about the watched account arrived on the new connection after the first paid_until, which the top-up moved",
  );
  expectEqual(watch.frames.filter((at) => at > endMs + 5_000).length, 0, "no frame arrived more than 5 s after the new paid_until");

  const { event } = await awaitClose(context.rpc, connected.session.id, context.readRetry, 15_000, "the expiry close is on-chain", closePollMs(context.target));
  expectEqual(event.kind, CloseKind.AtExpiry, "the session is closed with AtExpiry: it was not closed early");
  expectEqual(event.paidUntil * 1_000n, BigInt(endMs), "the close's paid_until is the one the top-up moved it to");
  expectEqual(event.claimed + event.owed, deposited, "the receiver is paid the whole deposit, the top-up's included");
  expectEqual(event.refunded + event.redirected, 0n, "nothing is refunded");
}

/**
 * The session nobody connects to: the restored gate closes it with `Standard` once `idleCloseSeconds` have passed from the
 * restore, which follows the restart by its listing, its wait on a node's lag and its reads, and before its `paidUntil`.
 */
async function closedForIdleness(context: ScenarioContext, idle: Opened, restartedAt: number): Promise<void> {
  const found = await awaitClose(
    context.rpc,
    idle.session.id,
    context.readRetry,
    Math.max(1_000, idle.session.paidUntil * 1_000 - Date.now()),
    "the restored gate closes the session nobody connects to before its paid_until",
    closePollMs(context.target),
  );
  // The monotonic clock: the wall clock can step back meanwhile.
  expectTrue(performance.now() - restartedAt >= (IDLE_CLOSE_SECONDS - 1) * 1_000, "the gate waited idleCloseSeconds from the restart before closing");
  const { event } = found;
  expectEqual(event.kind, CloseKind.Standard, "the session is closed with Standard");
  expectEqual(event.closedBy, idle.stored.receiverAuthorizer, "the gate closed it, as the session's receiver authorizer");
  expectTrue(event.at < event.paidUntil, "the close came before paid_until");
  const due = dueAt(idle.stored, event.at);
  expectEqual(event.claimed + event.owed, due, "paid = rate × max(minSeconds, elapsed)");
  expectEqual(event.refunded, idle.stored.deposited - due, "refunded = deposit − paid");
  expectTrue(event.refunded > 0n, "part of the deposit is refunded");
  const changes = await tokenBalanceChanges(context.rpc, found.signature, context.readRetry);
  const receiverToken = await associatedTokenAddress(idle.stored.receiver, idle.stored.mint);
  expectEqual(changes.get(receiverToken), event.owed, "the receiver's gain in the close");
  expectEqual(changes.get(idle.buyer.usdcAccount), event.refunded, "the buyer's refund in the close");
  expectTrue(!(await readUntil(context.readRetry, idle.read, (read) => !read.exists)).exists, "the session account is closed");
}

/**
 * Scenario 23 (spec §12.7): the gate restarts with two sessions open. The first is connected: its connection drops with the
 * gate, and after the restart the buyer reconnects and tops it up through the gate. Nobody connects to the second, opened
 * just before the restart: the restored gate closes it once its idle close has passed. The gate is the run's common one,
 * which is safe only because the runner runs one scenario at a time (scenario 26).
 */
export async function gateRestart(context: ScenarioContext): Promise<void> {
  const stack = context.stack;
  if (!stack) throw new Error("scenario 23 needs a target that provides stack control");
  // Each buyer is lent what its sessions cost on devnet, the most a run's funding key spares (`pnpm e2e:local` counts it).
  const connectedBuyer = await context.newBuyer(70_000n); // 40 s, then a 10 s top-up: 50,000 (70,000 on devnet)
  const idleBuyer = await context.newBuyer(40_000n); // 30 s: 30,000 (40,000 on devnet)
  const payer = await context.newBuyer(1_000n);
  // The watched account exists before the subscription: the node then sends one message per change (scenario 22).
  const watched = await context.newBuyer(0n);

  const connected = await openSession(context, connectedBuyer, sessionSeconds(context.target, 40));
  const first = await watchWhilePaying(context, connected.session, payer, watched);
  const idle = await openSession(context, idleBuyer, sessionSeconds(context.target, 30));
  let restartedAt = 0;
  await whileGateStopped(stack, async () => {
    try {
      await waitFor(() => first.closeCode !== undefined, 5_000, "the connection drops when the gate stops");
    } finally {
      await first.stop();
    }
    restartedAt = performance.now();
  });
  expectEqual(first.closeCode, 1001, "the connection is dropped with 1001, the gate going away");
  expectTrue(first.paymentFailure === undefined, "every payment that changed the watched account went through");
  // The probe waits for the restore's first pass, which waits for a node's lag first: the session must still be paid for well
  // after that, or the restore would close it as expired.
  const lagMs = context.readRetry.attempts * context.readRetry.delayMs;
  expectTrue(
    connected.session.paidUntil * 1_000 - Date.now() > lagMs + 15_000,
    "the gate restarted at least 15 s more than a node's lag before the first session's paid_until: the opens took too long",
  );

  const branches: readonly (readonly [string, Promise<void>])[] = [
    ["the connected session", reconnectedAndToppedUp(context, connected, payer, watched)],
    ["the session nobody connects to", closedForIdleness(context, idle, restartedAt)],
  ];
  const results = await Promise.allSettled(branches.map(([, branch]) => branch));
  const failures = results.flatMap((result, index) =>
    result.status === "rejected" ? [`${branches[index]![0]}: ${describeError(result.reason)}`] : [],
  );
  if (failures.length > 0) throw new Error(failures.join("; "));
}
```

In `conformance/src/catalogue.ts`:

```diff
--- a/conformance/src/catalogue.ts
+++ b/conformance/src/catalogue.ts
@@ -19,6 +19,7 @@ import { verifyValidOpen } from "./scenarios/19-verify-valid-open.js";
 import { otherMintRefused } from "./scenarios/20-other-mint.js";
 import { refundAccountClosed } from "./scenarios/21-refund-account-closed.js";
 import { exampleAgentTask } from "./scenarios/22-example-agent-task.js";
+import { gateRestart } from "./scenarios/23-gate-restart.js";
 import { gateUnreachableAtClose } from "./scenarios/24-gate-unreachable-at-close.js";
 import { gateAndFacilitatorUnreachableAtClose } from "./scenarios/25-gate-and-facilitator-unreachable-at-close.js";
 import { expiredSessionNobodyCloses } from "./scenarios/26-expired-session-nobody-closes.js";
@@ -75,7 +76,7 @@ export const catalogue: readonly Scenario[] = [
   required(20, "Session opened on-chain with the gate's terms but another mint", otherMintRefused),
   required(21, "Refund account closed, then the session: the refund waits for a claim", refundAccountClosed),
   required(22, "The example agent's task, scripted", exampleAgentTask, ["stack"]),
-  pending(23, "The gate restarts with a session open", ["stack"], "ownStack"),
+  required(23, "The gate restarts with a session open", gateRestart, ["stack"], "ownStack"),
   required(24, "The gate is unreachable when the buyer closes", gateUnreachableAtClose, ["stack"], "ownStack"),
   required(25, "The gate and the facilitator are unreachable when the buyer closes", gateAndFacilitatorUnreachableAtClose, ["stack"], "ownStack"),
   required(26, "An expired session that nobody closes", expiredSessionNobodyCloses, ["stack"], "ownStack"),
```

In `conformance/src/types.ts`:

```diff
--- a/conformance/src/types.ts
+++ b/conformance/src/types.ts
@@ -60,7 +60,8 @@ export interface StackControl {
   /** Stops the gate and its connections. The facilitator, its sweeper and Kora keep running. */
   stopGate(): Promise<void>;
   /**
-   * Starts the gate again on the port it had, so that `gateUrl` stays valid. The new gate has no memory of earlier sessions.
+   * Starts the gate again on the port it had, so that `gateUrl` stays valid. The new gate restores from the chain the
+   * sessions that are still running on its terms (spec §7.3, "Restarts"); it has no other memory of earlier sessions.
    * `options` hold for that gate only: the next start without them brings up an ordinary one.
    */
   startGate(options?: GateStartOptions): Promise<void>;
```

The catalogue's test pins which scenarios are required. In `conformance/test/catalogue.test.ts`:

```diff
--- a/conformance/test/catalogue.test.ts
+++ b/conformance/test/catalogue.test.ts
@@ -4,7 +4,7 @@ import type { Capability, IsolationGroup } from "../src/types.js";
 
 const byId = new Map(catalogue.map((scenario) => [scenario.id, scenario]));
 /** The scenarios the build has made required: each passes on `local`, and none goes back to pending (spec §12.2). */
-const REQUIRED = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 24, 25, 26, 27, 28, 30, 32, 34, 35, 36];
+const REQUIRED = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 30, 32, 34, 35, 36];
 
 function idsWhere(predicate: (needs: readonly Capability[]) => boolean): number[] {
   return catalogue.filter((scenario) => predicate(scenario.needs)).map((scenario) => scenario.id);
```

- [ ] **Step 2: Run it**

```bash
pnpm e2e:local --only=23
```

Expected: PASS, 1 required, 0 failed. Before Task 2, the probe gets `404` and the scenario fails.

- [ ] **Step 3: The other scenarios that restart the gate**

The scenarios share one stack, and since Task 2 each `startGate()` restores the sessions still running on the run's
receiver authorizer, whichever scenario opened them. Scenario 10's gate whose resource cannot start closes those it
restores for an outage, and scenario 34's gate, its session clock ahead, restores them too: neither scenario checks those
sessions, and `pnpm e2e:local` passes with every scenario. Scenario 25's session without SOL is still running when its
gate restarts, so the restarted gate's end timer, or the sweeper, closes it with `AtExpiry`: the idle close of the
restored session would come after its `paidUntil`. Its message no longer names the sweeper alone. In
`conformance/src/scenarios/25-gate-and-facilitator-unreachable-at-close.ts`:

```diff
--- a/conformance/src/scenarios/25-gate-and-facilitator-unreachable-at-close.ts
+++ b/conformance/src/scenarios/25-gate-and-facilitator-unreachable-at-close.ts
@@ -34,8 +34,8 @@ export async function whileGateAndFacilitatorStopped<T>(stack: StackControl, wor
  * Scenario 25 (spec §12.7): the gate and the facilitator cannot be reached when the buyer closes. With SOL on the
  * authority, and a node, the client's close fallback (spec §9.3) ends with a close of its own on the chain: refunded as
  * in scenario 1. Without SOL, nothing can close the session before its paid time runs out: the client says so, and the
- * session runs to expiry. Once the facilitator is back, its sweeper closes it with `AtExpiry`, and the receiver is paid
- * the whole deposit.
+ * session runs to expiry. Once the gate and the facilitator are back, the restarted gate, which restores the session
+ * (spec §7.3, "Restarts"), or the sweeper closes it with `AtExpiry`, and the receiver is paid the whole deposit.
  */
 export async function gateAndFacilitatorUnreachableAtClose(context: ScenarioContext): Promise<void> {
   const stack = context.stack;
@@ -91,9 +91,10 @@ export async function gateAndFacilitatorUnreachableAtClose(context: ScenarioCont
     stranded.id,
     context.readRetry,
     Math.max(0, paidUntilMs - Date.now()) + 30_000,
-    "the sweeper closes the session without SOL within 30 s of paid_until",
+    "the restarted gate or the sweeper closes the session without SOL within 30 s of paid_until",
     closePollMs(context.target),
   );
+  // The restored gate's idle close would come later: idleCloseSeconds after the restore, which is after paid_until.
   expectEqual(found.event.kind, CloseKind.AtExpiry, "the session without SOL ran to expiry, and was closed with AtExpiry");
   expectEqual(found.event.claimed + found.event.owed, storedStranded.deposited, "the whole deposit is charged");
   expectEqual(found.event.refunded + found.event.redirected, 0n, "nothing is refunded");
```

Run `pnpm e2e:local --only=10,25,34`. Expected: PASS.

- [ ] **Step 4: The docs**

In `README.md`:

```diff
--- a/README.md
+++ b/README.md
@@ -127,7 +127,9 @@ payment sent twice is settled once and answered twice. The gate refuses a sessio
 another audience or purpose, or was used before, and adopts a session opened directly on-chain on the seller's terms
 when its buyer connects; one in another mint is refused. When the resource fails, or cannot start for
 a session just paid for, the gate closes the session without the minimum charge, so the buyer pays only for the time
-served. A resource can also end a session through the gate's private admin port, with the same waiver. The [plans](docs/plans/README.md) record how each stage was
+served. A resource can also end a session through the gate's private admin port, with the same waiver. A gate that
+restarts restores from the chain the sessions still running on its terms, with their timers, and closes those whose paid
+time ran out meanwhile. The [plans](docs/plans/README.md) record how each stage was
 built.
 
 A close always ends the session, and the charge stops there. If a party's USDC account is closed or frozen at that
@@ -146,7 +148,6 @@ the [Production release](https://github.com/lxfoundry/stint/milestone/1) milesto
 | Area | What is missing | Scenario | Issue |
 |---|---|---|---|
 | Scale and restarts | Run a seller's gate as several instances | 11 | [#35](https://github.com/lxfoundry/stint/issues/35) |
-| Scale and restarts | Restore a gate's sessions and timers after a restart | 23 | [#36](https://github.com/lxfoundry/stint/issues/36) |
 | Scale and restarts | A client state store, and recovery of leftover sessions at start-up | 29 | [#37](https://github.com/lxfoundry/stint/issues/37) |
 | Scale and restarts | Follow a payment whose settlement is pending, in the gate and in the client | 33 | [#38](https://github.com/lxfoundry/stint/issues/38) |
 | Test harness | Move the network's time forward in the local harness | 31 | [#39](https://github.com/lxfoundry/stint/issues/39) |
```

In `docs/plans/README.md`:

```diff
--- a/docs/plans/README.md
+++ b/docs/plans/README.md
@@ -34,7 +34,7 @@ the earlier stages confirmed (spec §14) and the versions they pinned, instead o
 | 7 | Fallback closes: unilateral, sponsored, without the gate or the facilitator | 7, 15, 24, 25 | — | [07-fallback-closes.md](07-fallback-closes.md) (part 1: the sponsored close, scenario 15); [07-fallback-closes-part-2.md](07-fallback-closes-part-2.md) (part 2: the client's fallback closes and the gate's drop of a session another party closed, scenarios 7, 24 and 25) |
 | 8 | Closes that protect the buyer: outage and admin, `WaiveMinimum` | 10, 30 | — | [08-resource-outage.md](08-resource-outage.md) (part 1: `WaiveMinimum` and the resource outage, scenario 10); [08-admin-port.md](08-admin-port.md) (part 2: the admin port, scenario 30) |
 | 9 | Account edge cases: a token account that is closed or frozen when a session closes ([design](../specs/waiting-payouts.md)) | 21, 27, 28 | — | [09-refund-account-closed.md](09-refund-account-closed.md) (part 1: `409 refund_account_closed`, scenario 21; part 2 replaces that answer); [09-waiting-payouts.md](09-waiting-payouts.md) (part 2: a close always ends the session, and what cannot be paid waits, scenarios 21, 27 and 28); [09-claim-and-rent.md](09-claim-and-rent.md) (part 3: `stint claim`, and the facilitator's recovery of its rent) |
-| 10 | Resilience: several gate instances, gate restarts, client restarts, lost settlement replies | 11, 23, 29, 33 | — | |
+| 10 | Resilience: several gate instances, gate restarts, client restarts, lost settlement replies | 11, 23, 29, 33 | — | [10-gate-restarts.md](10-gate-restarts.md) (gate restarts, scenario 23) |
 | 11 | Allowance funding | 12 | 3; 6 completed with a real pull (stage 0 checked only that the program runs) | [11-allowance-funding.md](11-allowance-funding.md) |
 | 12 | Long horizon: moving the network's time forward | 31 | — | |
 
```

- [ ] **Step 5: Commit (commit level)**

Run `pnpm typecheck && pnpm test`, then `pnpm e2e:local --only=10,23,24,25,26,34`. Expected: PASS.

```bash
git add conformance README.md docs/plans/README.md
git commit -m "Make the gate restart scenario required"
```

- [ ] **Step 6: The branch level**

```bash
pnpm typecheck && pnpm test
pnpm test:e2e
pnpm e2e:local
```

Expected: PASS. Every required scenario passes on `local`: 32 required, 0 failed.

- [ ] **Step 7: Devnet (the operator)**

The program does not change. Run `pnpm e2e:devnet` once: scenario 23 passes with the others, and the clean-ups report no
problem. Then add 23 to the README's list of the scenarios that pass on devnet, in its own commit.

## Done when

- [ ] A gate that restarts tracks again every session still running on its terms, with its end and idle timers, and
      closes with `AtExpiry`, without the resource, each one whose paid time ran out.
- [ ] A close, a top-up or an admin command for a session the gate does not track yet waits for the restore's first pass;
      a connect does not.
- [ ] A failed pass is run again until `maxSeconds` after the start, and `reconcile()` is called once after a complete one.
- [ ] `restoreSessions: false` turns the restore off.
- [ ] The example seller closes at start-up only the sessions on other terms.
- [ ] Scenario 23 is required, and passes on `local` and on devnet.
- [ ] `pnpm typecheck`, `pnpm test` and CI are green on the branch; the PR is reviewed and merged.
