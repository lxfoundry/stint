# Stage 9, Part 3: Claiming What Waits, and Recovering the Rent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or
> executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** A buyer, a seller or anyone who pays for them collects what a close left waiting with `pnpm stint claim`, and
the facilitator gets its rent back from every ended session that a claim can finish
([#34](https://github.com/lxfoundry/stint/issues/34)).

**Architecture:**
- **One set of reads, one rule.** `readPayoutAccounts` reads the vault and both token accounts of a session in one
  request, and the program client's `payoutsAt` (part 2) says what a claim would pay. The facilitator and the command
  both decide with them.
- **The facilitator claims only where the claim closes the accounts.** That returns its rent, 1,789,625 lamports for a
  fee of 5,000, whatever the shares are worth: the rule needs no price and no minimum amount. It never recreates a token
  account, since its owner could close it again and keep the deposit. The pass runs once a day, on the sweeper's timer but
  not after the sweep, so that a long list of claims does not delay a close.
- **The command never gives away the wallet's own share, nor the paying keypair's.** Anyone's claim pays the other party once a share is past the
  deadline of an account that cannot receive. `planClaim` plans no such claim for the wallet or the payer that would lose by it, from
  5 minutes before the deadline on, since a claim sent before it can land after it: it says so (`forfeits`), and why the
  account was not replaced. The command reads the chain's clock again for each session.
- **The command names what blocks a share.** Past a deadline, that can be the closed account of the party that is owed
  nothing. `planClaim` reports both parties' accounts, and the command prints the `--wallet` that frees the session. To the owner of the share, it says
  instead what it risks.
- **A frozen vault does not stop the deadlines.** `planClaim` then recreates the wallet's closed account alone: an account
  that can receive has no deadline.
- **The command puts everything a claim needs in one transaction:** recreate the wallet's closed account, then claim; or,
  only with `--replace-frozen`, close the wallet's empty frozen account, create it again, then claim. In two
  transactions, a claim by someone else could land while the account is closed, and past 30 days it would pay the other
  party.
- **The library and the command are separate.** `findWaitingSessions` and `planClaim` sign and send nothing, and the client
  package exports them; `claim-command.ts` parses, prints and sends. What `stint allowance` and `stint claim` share moves
  to `command.ts`.

**Tech Stack:** TypeScript 7.0.2, vitest 5.0.5, `@solana/kit` 8.5.0, `@solana-program/token`; Surfpool 1.6.1 and Kora
2.0.5 for the end-to-end tests.

**Spec:** [`docs/specs/waiting-payouts.md`](../specs/waiting-payouts.md) (section 5) and `docs/specs/stint-system.md`
(sections 6.4, 9.4, 9.5 and 9.8), which part 2 brought up to date.

**Base:** `main`, with [part 2](09-waiting-payouts.md) merged. Branch `feat/claim-and-rent` from it.

## Global Constraints

- Platform: Linux x86-64; on Windows, everything runs inside WSL 2. Run every command from the repository root,
  inside WSL. Keep scratch files under the home directory or a git-ignored folder of the repository, not `/tmp`.
- **Devnet only.** The command checks the node's genesis hash before it reads a session, and sends nothing to another
  network.
- Amounts are `bigint` in TypeScript, never `number`.
- **No secrets in any commit, log or error message.** A node's URL can carry a key: every error that is printed or logged
  goes through `redactUrls`. An error about a keypair file quotes nothing of it.
- **The facilitator sends only claims that would close the accounts,** as it has just read them.
- **`stint claim` never sends a claim that pays, or could by the time it lands pay, the share of the wallet or of the
  keypair to the other party.**
- **`--replace-frozen` is never implied.** It takes an account out of a freeze, so the person who runs the command asks for
  it. It needs the wallet's own keypair and an empty account with no other close authority.
- The program does not change: there is nothing to deploy on devnet.

## What this builds, and what it leaves out

Builds:
- `readPayoutAccounts`, `claimInstruction` and `buildClaimTransaction` in the scheme package.
- The facilitator's `recoverOnce` and its daily pass.
- `findWaitingSessions` and `planClaim` in the client package, and `pnpm stint claim`.
- Pointers to `stint claim`, where `stint allowance close` and the agent's `stint_close_session` say that a refund waits, and
  where the tool can only say that another party closed the session.

Leaves out:
- A claim sponsored by the facilitator: the claimer pays its fee.
- A claim that recreates the other party's account. `--wallet` claims for that party instead.
- Counting the rent of ended sessions in the limits per API key
  ([#41](https://github.com/lxfoundry/stint/issues/41)).

## File structure

| File | Change |
|---|---|
| `packages/x402/src/payouts.ts`, `src/transactions.ts` | `readPayoutAccounts`; `claimInstruction`, `buildClaimTransaction` |
| `apps/facilitator/src/sweeper.ts`, `src/settle.ts`, `src/server.ts` | The pass that recovers rent, its report and its interval |
| `packages/client/src/claim.ts`, `src/owner-close.ts` | New: finds ended sessions and plans a claim, with the owner's close's tests of an address |
| `packages/client/src/command.ts` | New: what the two commands share, moved from `allowance-command.ts` |
| `packages/client/src/claim-command.ts`, `src/cli.ts` | New: `stint claim` |
| `packages/client/src/allowance-command.ts`, `src/tools.ts` | Point to `stint claim` when a refund waits, or may wait |
| `e2e/test/claim.test.ts` | New: a planned claim and the recovery on the local stack |
| `README.md`, `docs/plans/README.md`, `docs/specs/waiting-payouts.md` | The docs |

Changes to existing files are unified diffs against the state the task before left. Saved to a file, each applies with
`git apply <file>`.

---

### Task 1: The facilitator recovers its rent

**Files:**
- Modify: `packages/x402/src/{payouts,transactions}.ts`, `apps/facilitator/src/{sweeper,settle,server}.ts`
- Test: `packages/x402/test/payouts.test.ts`, `apps/facilitator/test/{sweeper,sweeper-server,settle}.test.ts`

**Interfaces:**
- Consumes: `payoutsAt`, `hasEnded` from the program client.
- Produces, from `@lxfoundry/stint-x402`:
  - `readPayoutAccounts(rpc, session: Address, stored)`: `{ vaultAddress, receiverToken, refundTo: Address; vault: {
    amount: bigint, frozen: boolean }; receiver, refund: TokenState; held: { receiver, refund: bigint }; closer: {
    receiver, refund: Address | undefined } }`;
  - `claimInstruction(session: Address, stored): Promise<Instruction>`;
  - `buildClaimTransaction({ session, stored, feePayer, lifetime }): Promise<string>`, unsigned, in base64.
- Produces, from the facilitator: `Sweeper.recoverOnce(): Promise<RecoverReport>`, with `RecoverReport = { finished:
  Address[]; failed: { session, error }[]; waiting: number }`; `SweeperConfig.recoverIntervalMs`, a day by default;
  `recoverOnce` on the running facilitator.

- [ ] **Step 1: Write the failing tests**

In `packages/x402/test/payouts.test.ts`:

```diff
--- a/packages/x402/test/payouts.test.ts
+++ b/packages/x402/test/payouts.test.ts
@@ -1,8 +1,8 @@
 import { AccountState, TOKEN_PROGRAM_ADDRESS, getTokenEncoder } from "@solana-program/token";
 import { generateKeyPairSigner, getBase64Decoder, type Address, type Rpc, type SolanaRpcApi } from "@solana/kit";
 import { CloseKind, type ClosedEvent } from "@lxfoundry/stint-program-client";
-import { describe, expect, it } from "vitest";
-import { USDC_DEVNET, closeAmountsOf, readTokenState } from "../src/index.js";
+import { beforeAll, describe, expect, it } from "vitest";
+import { USDC_DEVNET, associatedTokenAddress, closeAmountsOf, readPayoutAccounts, readTokenState } from "../src/index.js";
 
 const MINT = USDC_DEVNET.mint;
 const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
@@ -43,8 +43,8 @@ describe("the amounts of a close (spec §5.5)", () => {
 
 type Held = { readonly owner: Address; readonly data: Uint8Array };
 
-function token(owner: Address, amount: bigint, state = AccountState.Initialized): Held {
-  const data = getTokenEncoder().encode({ mint: MINT, owner, amount, delegate: null, state, isNative: null, delegatedAmount: 0n, closeAuthority: null });
+function token(owner: Address, amount: bigint, state = AccountState.Initialized, closeAuthority: Address | null = null): Held {
+  const data = getTokenEncoder().encode({ mint: MINT, owner, amount, delegate: null, state, isNative: null, delegatedAmount: 0n, closeAuthority });
   return { owner: TOKEN_PROGRAM_ADDRESS, data: Uint8Array.from(data) };
 }
 
@@ -63,17 +63,31 @@ function rpcHolding(accounts: ReadonlyMap<Address, Held>): Rpc<SolanaRpcApi> {
   };
   return {
     getAccountInfo: (target: Address) => ({ send: async () => ({ value: read(target) ?? null }) }),
+    getMultipleAccounts: (targets: Address[]) => ({ send: async () => ({ value: targets.map((target) => read(target) ?? null) }) }),
   } as unknown as Rpc<SolanaRpcApi>;
 }
 
 describe("the state of a payout's accounts (spec §4.3)", () => {
+  let session: Address;
+  let stored: { readonly mint: Address; readonly receiver: Address; readonly refundOwner: Address; readonly endedAt: bigint };
+  let vault: Address;
+  let receiverToken: Address;
+  let refundTo: Address;
+
+  beforeAll(async () => {
+    session = await newAddress();
+    stored = { mint: MINT, receiver: await newAddress(), refundOwner: await newAddress(), endedAt: 1_800_000_008n };
+    vault = await associatedTokenAddress(session, MINT);
+    receiverToken = await associatedTokenAddress(stored.receiver, MINT);
+    refundTo = await associatedTokenAddress(stored.refundOwner, MINT);
+  });
+
   it("reads a token account as usable or frozen, and an absent or System-owned one as closed (S12)", async () => {
-    const owner = await newAddress();
     const [usable, frozen, system, absent] = [await newAddress(), await newAddress(), await newAddress(), await newAddress()];
     const rpc = rpcHolding(
       new Map([
-        [usable, token(owner, 0n)],
-        [frozen, token(owner, 0n, AccountState.Frozen)],
+        [usable, token(stored.receiver, 0n)],
+        [frozen, token(stored.receiver, 0n, AccountState.Frozen)],
         [system, { owner: SYSTEM_PROGRAM, data: new Uint8Array(0) }],
       ]),
     );
@@ -82,4 +96,30 @@ describe("the state of a payout's accounts (spec §4.3)", () => {
     expect(await readTokenState(rpc, system)).toBe("closed");
     expect(await readTokenState(rpc, absent)).toBe("closed");
   });
+
+  it("reads the vault and both parties' accounts of an ended session", async () => {
+    const rpc = rpcHolding(new Map([[vault, token(session, 30_000n, AccountState.Frozen)], [receiverToken, token(stored.receiver, 12n, AccountState.Frozen)]]));
+    expect(await readPayoutAccounts(rpc, session, stored)).toEqual({
+      vaultAddress: vault,
+      receiverToken,
+      refundTo,
+      vault: { amount: 30_000n, frozen: true },
+      receiver: "frozen",
+      refund: "closed",
+      held: { receiver: 12n, refund: 0n },
+      closer: { receiver: stored.receiver, refund: undefined },
+    });
+  });
+
+  it("names the close authority, when an account has one, as the only party that can close it", async () => {
+    const authority = await newAddress();
+    const rpc = rpcHolding(new Map([[vault, token(session, 30_000n)], [refundTo, token(stored.refundOwner, 0n, AccountState.Frozen, authority)]]));
+    expect((await readPayoutAccounts(rpc, session, stored)).closer).toEqual({ receiver: undefined, refund: authority });
+  });
+
+  it("refuses a session that is still running, and one whose vault is gone", async () => {
+    const rpc = rpcHolding(new Map());
+    await expect(readPayoutAccounts(rpc, session, { ...stored, endedAt: 0n })).rejects.toThrow(/has not ended/);
+    await expect(readPayoutAccounts(rpc, session, stored)).rejects.toThrow(/has no vault/);
+  });
 });
```

In `apps/facilitator/test/sweeper.test.ts`:

```diff
--- a/apps/facilitator/test/sweeper.test.ts
+++ b/apps/facilitator/test/sweeper.test.ts
@@ -15,14 +15,17 @@ import {
   type Rpc,
   type SolanaRpcApi,
 } from "@solana/kit";
+import { AccountState, TOKEN_PROGRAM_ADDRESS, getTokenEncoder } from "@solana-program/token";
 import {
   CloseKind,
   SESSION_DISCRIMINATOR,
   STINT_PROGRAM_ADDRESS,
+  StintInstruction,
   getCloseInstructionDataDecoder,
   getSessionEncoder,
+  identifyStintInstruction,
 } from "@lxfoundry/stint-program-client";
-import { inspectTransaction, type InspectedTransaction } from "@lxfoundry/stint-x402";
+import { associatedTokenAddress, inspectTransaction, type InspectedTransaction } from "@lxfoundry/stint-x402";
 import { beforeAll, beforeEach, describe, expect, it } from "vitest";
 import type { KoraClient } from "../src/kora.js";
 import { createSweeper } from "../src/sweeper.js";
@@ -63,8 +66,10 @@ interface Listing {
 
 /** What the fake node holds and what it was asked; the unset parts are the happy path. */
 interface Node {
-  /** The session accounts, by address. A close that lands removes its account, as the program does. */
+  /** The session accounts, by address. A close or a claim that lands removes its account, as the program does. */
   accounts: Map<Address, Uint8Array>;
+  /** The token accounts, by address: an address absent here holds none. */
+  tokens: Map<Address, Uint8Array>;
   /** Sessions whose close the node refuses at submission. */
   refuse: Set<Address>;
   /** Makes every listing fail with this message. */
@@ -75,6 +80,8 @@ interface Node {
   hold?: Promise<void>;
   /** Runs after a listing has been answered. */
   onListed?: () => void;
+  /** Sessions whose account stays when a claim lands: a token reached the vault just before it. */
+  stay: Set<Address>;
   /** Runs when a submission is refused, before the refusal: another party's close can land here. */
   onRefused?: (session: Address) => void;
   /** Makes every read of one account fail with this message. */
@@ -92,13 +99,13 @@ interface Node {
  * scan RPC, which does nothing else.
  */
 function createChain(): { node: Node; rpc: Rpc<SolanaRpcApi>; scanRpc: Rpc<SolanaRpcApi> } {
-  const node: Node = { accounts: new Map(), refuse: new Set(), listings: [], reads: [], submitting: 0, sent: [] };
+  const node: Node = { accounts: new Map(), tokens: new Map(), refuse: new Set(), stay: new Set(), listings: [], reads: [], submitting: 0, sent: [] };
   const call = (answer: () => unknown) => ({ send: async () => answer() });
-  const rpcAccount = (data: Uint8Array) => ({
+  const rpcAccount = (data: Uint8Array, owner: Address = STINT_PROGRAM_ADDRESS) => ({
     data: [getBase64Decoder().decode(data), "base64"],
     executable: false,
     lamports: 1_000_000n,
-    owner: STINT_PROGRAM_ADDRESS,
+    owner,
     space: BigInt(data.length),
   });
   const matches = (data: Uint8Array, filter: Filter): boolean => {
@@ -130,20 +137,28 @@ function createChain(): { node: Node; rpc: Rpc<SolanaRpcApi>; scanRpc: Rpc<Solan
         const data = node.accounts.get(target);
         return { value: data ? rpcAccount(data) : null };
       }),
+    getMultipleAccounts: (targets: Address[]) =>
+      call(() => ({
+        value: targets.map((target) => {
+          const data = node.tokens.get(target);
+          return data ? rpcAccount(data, TOKEN_PROGRAM_ADDRESS) : null;
+        }),
+      })),
     getLatestBlockhash: () => call(() => ({ value: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_234n } })),
     sendTransaction: (wire: string) =>
       call(async () => {
         node.submitting++;
         await node.hold;
         const tx = inspectTransaction(wire)!;
-        // `close`'s accounts: closer, session, vault, receiver token, refund account, rent payer.
-        const session = tx.instructions[0]!.accounts![1]!.address;
+        // `close`'s accounts: closer, session, vault, receiver token, refund account, rent payer; `claim`'s have no closer.
+        const kind = identifyStintInstruction(tx.instructions[0]! as never);
+        const session = tx.instructions[0]!.accounts![kind === StintInstruction.Claim ? 0 : 1]!.address;
         if (node.refuse.has(session)) {
           node.onRefused?.(session);
           throw preflightRefusal();
         }
         node.sent.push({ session, tx });
-        node.accounts.delete(session);
+        if (!node.stay.has(session)) node.accounts.delete(session);
         return "accepted";
       }),
     getSignatureStatuses: () => call(() => ({ value: [{ confirmationStatus: "confirmed", err: null }] })),
@@ -524,4 +539,180 @@ describe("the sweeper (spec §6.4)", () => {
     await sleep(50);
     expect(fake.node.listings).toHaveLength(sweeps);
   });
+
+  describe("recovering the rent of ended sessions", () => {
+    /** The session ended 8 s in: 8,000 due to the receiver, 22,000 to the buyer. */
+    const ENDED_AT = STARTED_AT + 8n;
+    const DAY_MS = 86_400_000;
+    const endedMs = Number(ENDED_AT) * 1_000;
+    type Held = { readonly amount?: bigint; readonly frozen?: boolean };
+
+    const tokenData = (owner: Address, { amount = 0n, frozen = false }: Held): Uint8Array =>
+      Uint8Array.from(
+        getTokenEncoder().encode({
+          mint: MINT,
+          owner,
+          amount,
+          delegate: null,
+          state: frozen ? AccountState.Frozen : AccountState.Initialized,
+          isNative: null,
+          delegatedAmount: 0n,
+          closeAuthority: null,
+        }),
+      );
+    const setToken = async (owner: Address, held: Held = {}) =>
+      void fake.node.tokens.set(await associatedTokenAddress(owner, MINT), tokenData(owner, held));
+
+    /** An ended session whose receiver was paid and whose refund of 22,000 waits. The receiver's account is usable, the refund account closed. */
+    const addEnded = async (options: { rentPayer?: Address; vault?: Held } = {}): Promise<Address> => {
+      const session = (await generateKeyPairSigner()).address;
+      fake.node.accounts.set(session, sessionData({ rentPayer: options.rentPayer, endedAt: ENDED_AT }));
+      await setToken(session, { amount: 22_000n, ...options.vault });
+      await setToken(seller);
+      return session;
+    };
+
+    it("claims, signed by Kora's fee payer alone, once the refund account exists again", async () => {
+      const session = await addEnded();
+      await setToken(buyer);
+
+      expect(await sweeper(() => endedMs + 1_000).recoverOnce()).toEqual({ finished: [session], failed: [], waiting: 0 });
+
+      expect(fake.node.sent).toHaveLength(1);
+      const { tx } = fake.node.sent[0]!;
+      expect(tx.instructions.map((instruction) => identifyStintInstruction(instruction as never))).toEqual([StintInstruction.Claim]);
+      expect(tx.feePayer).toBe(feePayer.address);
+      expect(tx.signers).toEqual([feePayer.address]);
+      expect(logs).toEqual([{ event: "recover", finished: [session], failed: [], waiting: 0 }]);
+    });
+
+    it("waits for the deadline of a closed account, 30 days after the end, then claims", async () => {
+      const session = await addEnded();
+      const deadlineMs = endedMs + 30 * DAY_MS;
+
+      expect(await sweeper(() => deadlineMs - 1_000).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
+      expect(fake.node.sent).toEqual([]);
+
+      expect(await sweeper(() => deadlineMs).recoverOnce()).toEqual({ finished: [session], failed: [], waiting: 0 });
+    });
+
+    it("waits for the deadline of a frozen account, a year after the end, then claims", async () => {
+      const session = await addEnded();
+      await setToken(buyer, { frozen: true });
+      const deadlineMs = endedMs + 365 * DAY_MS;
+
+      expect(await sweeper(() => deadlineMs - 1_000).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
+      expect(await sweeper(() => deadlineMs).recoverOnce()).toEqual({ finished: [session], failed: [], waiting: 0 });
+    });
+
+    it("sends nothing for a claim that would pay one share and leave the other: the rent would not come back", async () => {
+      const session = (await generateKeyPairSigner()).address;
+      // Both shares wait. The receiver can be paid now; the refund account is closed.
+      fake.node.accounts.set(session, sessionData({ endedAt: ENDED_AT, receiverWaiting: 8_000n }));
+      await setToken(session, { amount: 30_000n });
+      await setToken(seller);
+
+      expect(await sweeper(() => endedMs + DAY_MS).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
+      expect(fake.node.sent).toEqual([]);
+    });
+
+    it("sends nothing while the vault is frozen, whatever the deadline", async () => {
+      await addEnded({ vault: { frozen: true } });
+      await setToken(buyer);
+
+      expect(await sweeper(() => endedMs + 400 * DAY_MS).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
+      expect(fake.node.sent).toEqual([]);
+    });
+
+    it("looks only at ended sessions that name its rent payer, whatever the listing holds", async () => {
+      await addSession(); // running, and expired by then
+      await addEnded({ rentPayer: stranger.address });
+      fake.node.ignoreFilters = true;
+
+      expect(await sweeper(() => endedMs + 400 * DAY_MS).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 0 });
+      expect(fake.node.sent).toEqual([]);
+    });
+
+    it("goes on past a claim that fails, and reports it", async () => {
+      const first = await addEnded();
+      const second = await addEnded();
+      await setToken(buyer);
+      fake.node.refuse.add(first);
+
+      expect(await sweeper(() => endedMs + 1_000).recoverOnce()).toEqual({
+        finished: [second],
+        failed: [{ session: first, error: expect.stringContaining("simulation_failed") }],
+        waiting: 0,
+      });
+    });
+
+    it("says that a session still waits when its claim landed and its account stayed: a token reached the vault just before", async () => {
+      const session = await addEnded();
+      await setToken(buyer);
+      fake.node.stay.add(session);
+
+      expect(await sweeper(() => endedMs + 1_000).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
+      expect(fake.node.sent).toHaveLength(1);
+    });
+
+    it("reports no failure for a claim that lost a race to another one", async () => {
+      const session = await addEnded();
+      await setToken(buyer);
+      fake.node.refuse.add(session);
+      fake.node.onRefused = () => fake.node.accounts.delete(session);
+
+      expect(await sweeper(() => endedMs + 1_000).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 0 });
+    });
+
+    it("waits, when it stops, for the claim in flight, and leaves the rest of the list to a later pass", async () => {
+      await addEnded();
+      await addEnded();
+      await setToken(buyer);
+      let release!: () => void;
+      fake.node.hold = new Promise<void>((resolve) => (release = resolve));
+      const sweep = sweeper(() => endedMs + 1_000);
+      try {
+        sweep.start(10, 60_000);
+        await until(() => fake.node.submitting === 1, "a claim in flight");
+
+        let stopped = false;
+        const stopping = sweep.stop().then(() => (stopped = true));
+        await sleep(50);
+        expect(stopped).toBe(false);
+
+        release();
+        await stopping;
+      } finally {
+        release();
+      }
+      expect(fake.node.sent).toHaveLength(1);
+      expect((await sweep.recoverOnce()).finished).toHaveLength(1);
+    });
+
+    it("runs on the first tick, then once recoverIntervalMs has passed, while the sweeps go on at their own interval", async () => {
+      const recovered = () => fake.node.listings.filter(({ config }) => config.filters.length === 3).length;
+      const sweeps = () => fake.node.listings.filter(({ config }) => config.filters.length === 4).length;
+      const sweep = sweeper(() => JUST_BEFORE_MS);
+
+      sweep.start(10, 60_000);
+      await until(() => sweeps() >= 5, "five sweeps");
+      await sweep.stop();
+      expect(recovered()).toBe(1);
+
+      sweep.start(10, 30);
+      await until(() => recovered() >= 3, "two more passes");
+      await sweep.stop();
+    });
+
+    it("logs a pass that fails, without the URL's secret, and runs again at the next interval", async () => {
+      fake.node.listingError = "HTTP error (429) from https://rpc.example/v2/secret-key: rate limited";
+      const sweep = sweeper();
+
+      sweep.start(10, 20);
+      await until(() => logs.filter(({ event }) => event === "recover_error").length >= 2, "two failed passes");
+      await sweep.stop();
+
+      expect(JSON.stringify(logs)).not.toContain("secret-key");
+    });
+  });
 });
```

In `apps/facilitator/test/sweeper-server.test.ts`:

```diff
--- a/apps/facilitator/test/sweeper-server.test.ts
+++ b/apps/facilitator/test/sweeper-server.test.ts
@@ -32,18 +32,22 @@ function newSecretKey(): Uint8Array {
 interface Endpoint {
   readonly url: string;
   count(method: string): number;
+  /** The listings of every session of the rent payer, ended ones included: the recovery's. A sweep's has one more filter. */
+  recoveries(): number;
   stop(): Promise<void>;
 }
 
 /** A JSON-RPC node over HTTP: it answers every call from `answer`, and counts the calls by method. */
 async function startEndpoint(answer: (method: string) => unknown): Promise<Endpoint> {
   const calls: string[] = [];
+  let recoveries = 0;
   const server: Server = createServer((request, response) => {
     let body = "";
     request.on("data", (chunk) => (body += chunk));
     request.on("end", () => {
-      const { id, method } = JSON.parse(body) as { id: unknown; method: string };
+      const { id, method, params } = JSON.parse(body) as { id: unknown; method: string; params?: [unknown, { filters?: unknown[] }?] };
       calls.push(method);
+      if (method === "getProgramAccounts" && params?.[1]?.filters?.length === 3) recoveries += 1;
       response.setHeader("content-type", "application/json");
       response.end(JSON.stringify({ jsonrpc: "2.0", id, result: answer(method) }));
     });
@@ -52,6 +56,7 @@ async function startEndpoint(answer: (method: string) => unknown): Promise<Endpo
   return {
     url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
     count: (method) => calls.filter((called) => called === method).length,
+    recoveries: () => recoveries,
     stop: () =>
       new Promise<void>((resolve) => {
         server.closeAllConnections();
@@ -149,6 +154,16 @@ describe("the sweeper inside startFacilitator (spec §6.4, §12.4)", () => {
     expect(endpoint.count("getProgramAccounts")).toBe(sweeps);
   });
 
+  it("recovers rent at the interval it is configured with", async () => {
+    const often = await node([]);
+    const daily = await node([]);
+    await launch(often.url, { intervalMs: 10, recoverIntervalMs: 20 });
+    await launch(daily.url, { intervalMs: 10 });
+
+    await until(() => often.recoveries() >= 3 && daily.count("getProgramAccounts") >= 5, "three passes");
+    expect(daily.recoveries()).toBe(1);
+  });
+
   it("starts no interval without a sweeper configuration, and still sweeps on demand", async () => {
     const timers = vi.spyOn(globalThis, "setInterval");
     // The default interval is 30 s: no short wait could show that a timer was started by mistake, a spy can.
```

In `apps/facilitator/test/settle.test.ts`:

```diff
--- a/apps/facilitator/test/settle.test.ts
+++ b/apps/facilitator/test/settle.test.ts
@@ -143,6 +143,12 @@ describe("submitSettlement (spec §5.5)", () => {
     expect(await submitSettlement(ctx(rpc), signed("close"))).toMatchObject({ success: true, amount: "500" });
   });
 
+  it("answers a claim once it is confirmed, without reading the transaction", async () => {
+    const { rpc, reads } = fakeRpc({ statuses: [confirmed], transactions: [() => null] });
+    expect(await submitSettlement(ctx(rpc), signed("claim", "0"))).toMatchObject({ success: true, transaction: SIGNATURE });
+    expect(reads.transactions).toBe(0);
+  });
+
   it("answers success with the signature, and no amount, when a confirmed close cannot be read at all", async () => {
     const failing = [
       () => null,
```

- [ ] **Step 2: Run them to verify they fail**

```bash
pnpm --filter @lxfoundry/stint-x402 test
pnpm --filter @lxfoundry/stint-facilitator test
```

Expected: FAIL, 3 of 131 tests in the scheme package (`readPayoutAccounts` is not a function) and 13 of 192 in the
facilitator (`recoverOnce` is not a function, or no pass runs).

- [ ] **Step 3: The reads and the claim transaction**

In `packages/x402/src/payouts.ts`:

```diff
--- a/packages/x402/src/payouts.ts
+++ b/packages/x402/src/payouts.ts
@@ -1,6 +1,7 @@
 import { AccountState, TOKEN_PROGRAM_ADDRESS, decodeToken } from "@solana-program/token";
-import { fetchEncodedAccount, type Address, type MaybeEncodedAccount, type Rpc, type SolanaRpcApi } from "@solana/kit";
-import type { ClosedEvent, TokenState } from "@lxfoundry/stint-program-client";
+import { fetchEncodedAccount, fetchEncodedAccounts, unwrapOption, type Address, type MaybeEncodedAccount, type Rpc, type SolanaRpcApi } from "@solana/kit";
+import { hasEnded, type ClosedEvent, type PayoutInput, type Session, type TokenState } from "@lxfoundry/stint-program-client";
+import { associatedTokenAddress } from "./transactions.js";
 
 /** What a close could not pay, and left in the vault for a `claim` (spec §4.3), as the answers to a close carry it. */
 export interface WaitingPayouts {
@@ -55,3 +56,48 @@ function stateOf(account: MaybeEncodedAccount): TokenState {
 export async function readTokenState(rpc: Rpc<SolanaRpcApi>, account: Address): Promise<TokenState> {
   return stateOf(await fetchEncodedAccount(rpc, account, { commitment: "confirmed" }));
 }
+
+/** An ended session's payouts: the addresses of the three token accounts, and what `payoutsAt` needs to know of them. */
+export interface PayoutAccounts extends Pick<PayoutInput, "vault" | "receiver" | "refund"> {
+  readonly vaultAddress: Address;
+  readonly receiverToken: Address;
+  readonly refundTo: Address;
+  /** What the receiver's and the refund account hold, 0 for a closed one. */
+  readonly held: { readonly receiver: bigint; readonly refund: bigint };
+  /** Who can close each of them: its close authority if it has one, otherwise its owner. Undefined for a closed one. */
+  readonly closer: { readonly receiver: Address | undefined; readonly refund: Address | undefined };
+}
+
+/** SPL Token closes an account for its close authority alone, if one is set, and otherwise for its owner. */
+function closerOf(account: MaybeEncodedAccount): Address | undefined {
+  const token = tokenAccountIn(account);
+  return token && (unwrapOption(token.closeAuthority) ?? token.owner);
+}
+
+/** Reads the three token accounts of an ended session at `confirmed`, in one request. Throws when the vault is gone. */
+export async function readPayoutAccounts(
+  rpc: Rpc<SolanaRpcApi>,
+  session: Address,
+  stored: Pick<Session, "mint" | "receiver" | "refundOwner" | "endedAt">,
+): Promise<PayoutAccounts> {
+  if (!hasEnded(stored)) throw new Error(`session ${session} has not ended`);
+  const [vaultAddress, receiverToken, refundTo] = await Promise.all([
+    associatedTokenAddress(session, stored.mint),
+    associatedTokenAddress(stored.receiver, stored.mint),
+    associatedTokenAddress(stored.refundOwner, stored.mint),
+  ]);
+  const accounts = await fetchEncodedAccounts(rpc, [vaultAddress, receiverToken, refundTo], { commitment: "confirmed" });
+  const [vault, receiver, refund] = accounts as [MaybeEncodedAccount, MaybeEncodedAccount, MaybeEncodedAccount];
+  const held = tokenAccountIn(vault);
+  if (!held) throw new Error(`session ${session} has no vault`);
+  return {
+    vaultAddress,
+    receiverToken,
+    refundTo,
+    vault: { amount: held.amount, frozen: held.state === AccountState.Frozen },
+    receiver: stateOf(receiver),
+    refund: stateOf(refund),
+    held: { receiver: tokenAccountIn(receiver)?.amount ?? 0n, refund: tokenAccountIn(refund)?.amount ?? 0n },
+    closer: { receiver: closerOf(receiver), refund: closerOf(refund) },
+  };
+}
```

In `packages/x402/src/transactions.ts`:

```diff
--- a/packages/x402/src/transactions.ts
+++ b/packages/x402/src/transactions.ts
@@ -24,6 +24,7 @@ import {
   CloseKind,
   eventAccounts,
   findSessionPda,
+  getClaimInstruction,
   getCloseInstruction,
   getOpenInstruction,
   getTopUpInstruction,
@@ -186,4 +187,28 @@ export async function buildCloseTransaction(input: BuildCloseInput): Promise<str
   );
 }
 
+/** A `claim` on `session` (spec §4.3), every account derived from its stored fields. It needs no signer. */
+export async function claimInstruction(
+  session: Address,
+  stored: Pick<Session, "mint" | "receiver" | "refundOwner" | "rentPayer">,
+): Promise<Instruction> {
+  return getClaimInstruction({
+    session,
+    vault: await associatedTokenAddress(session, stored.mint),
+    receiverToken: await associatedTokenAddress(stored.receiver, stored.mint),
+    refundTo: await associatedTokenAddress(stored.refundOwner, stored.mint),
+    rentPayer: stored.rentPayer,
+    ...(await eventAccounts()),
+  });
+}
+
+/** A `claim` alone in a transaction, which only its fee payer signs. */
+export async function buildClaimTransaction(input: Omit<BuildCloseInput, "closer" | "kind">): Promise<string> {
+  return compile(
+    input.feePayer,
+    { blockhash: blockhash(input.lifetime.blockhash), lastValidBlockHeight: input.lifetime.lastValidBlockHeight },
+    [await claimInstruction(input.session, input.stored)],
+  );
+}
+
 export { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS };
```

- [ ] **Step 4: The pass**

In `apps/facilitator/src/sweeper.ts`:

```diff
--- a/apps/facilitator/src/sweeper.ts
+++ b/apps/facilitator/src/sweeper.ts
@@ -18,9 +18,10 @@ import {
   getSessionSize,
   hasEnded,
   paidUntil,
+  payoutsAt,
   type Session,
 } from "@lxfoundry/stint-program-client";
-import { buildCloseTransaction, redactUrls, type SettleResponse } from "@lxfoundry/stint-x402";
+import { buildClaimTransaction, buildCloseTransaction, readPayoutAccounts, redactUrls, type SettleResponse } from "@lxfoundry/stint-x402";
 import { submitSettlement } from "./settle.js";
 import type { FacilitatorContext } from "./verify.js";
 
@@ -29,8 +30,10 @@ export interface SweeperConfig {
   readonly intervalMs?: number;
   /** An endpoint that lists the program's accounts, if `rpcUrl` refuses that (a provider's free tier may). Default `rpcUrl`. */
   readonly scanRpcUrl?: string;
-  /** Milliseconds since the epoch; default `Date.now`. Decides which sessions have expired. */
+  /** Milliseconds since the epoch; default `Date.now`. Decides which sessions have expired, and which shares have waited long enough. */
   readonly clock?: () => number;
+  /** Milliseconds between two passes that recover the rent of ended sessions (spec §6.4). Default a day. */
+  readonly recoverIntervalMs?: number;
 }
 
 export interface SweepReport {
@@ -38,6 +41,15 @@ export interface SweepReport {
   readonly failed: readonly { readonly session: Address; readonly error: string }[];
 }
 
+/** What a pass over the ended sessions did (spec §6.4). */
+export interface RecoverReport {
+  /** The sessions whose last shares a claim paid: their accounts are closed and their rent is back. */
+  readonly finished: readonly Address[];
+  readonly failed: readonly { readonly session: Address; readonly error: string }[];
+  /** How many still wait: a claim could not close their accounts now. */
+  readonly waiting: number;
+}
+
 export interface SweeperDeps {
   readonly ctx: FacilitatorContext;
   /** Lists the program's accounts: the main RPC, unless its provider refuses that. */
@@ -50,13 +62,26 @@ export interface SweeperDeps {
 export interface Sweeper {
   /** Runs one sweep now and resolves to its report. A sweep already in flight is joined, not repeated. */
   sweepOnce(): Promise<SweepReport>;
-  /** Sweeps every `intervalMs` from now on, the first sweep one interval from now. The timer does not keep the process alive, and no tick throws: a failed sweep is logged. */
-  start(intervalMs: number): void;
-  /** Ends the interval and waits for a sweep in flight. `sweepOnce` still works afterwards. */
+  /**
+   * Looks once at every session that has ended and still holds this facilitator's rent, and sends a `claim` where that
+   * would close the accounts. A pass already in flight is joined, not repeated.
+   */
+  recoverOnce(): Promise<RecoverReport>;
+  /**
+   * Sweeps every `intervalMs` from now on, the first sweep one interval from now, and recovers rent on the first tick and
+   * then on the first one `recoverIntervalMs` after each pass. The timer does not keep the process alive, and no tick
+   * throws: a failed pass is logged.
+   */
+  start(intervalMs: number, recoverIntervalMs?: number): void;
+  /**
+   * Ends the interval and waits for the passes in flight: the sweep, and the claim that a recovery is at, not the rest of its
+   * list. `sweepOnce` and `recoverOnce` still work afterwards.
+   */
   stop(): Promise<void>;
 }
 
 export const DEFAULT_SWEEP_INTERVAL_MS = 30_000;
+export const DEFAULT_RECOVER_INTERVAL_MS = 24 * 60 * 60_000;
 
 /**
  * Where a session account stores `rent_payer`: discriminator 8, version 1, bump 1, authority 32, seed 8, mint 32,
@@ -76,7 +101,10 @@ function describeFailure(settled: SettleResponse): string {
   return redactUrls(settled.transaction ? `${detail} (transaction ${settled.transaction})` : detail);
 }
 
-/** Spec §6.4: closes the sessions that name the facilitator's rent payer and whose paid time has passed. */
+/**
+ * Spec §6.4: closes the sessions that name the facilitator's rent payer and whose paid time has passed, and recovers the
+ * rent of those that a close has ended while a share waits.
+ */
 export function createSweeper(deps: SweeperDeps): Sweeper {
   const { ctx, scanRpc, clock, log } = deps;
 
@@ -89,8 +117,8 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
     }
   };
 
-  /** The listed sessions that have expired at `now` (seconds), in the order the node lists them. */
-  async function listExpired(now: bigint): Promise<Address[]> {
+  /** The sessions that name the rent payer, in the order the node lists them; with `running`, only those that have not ended. */
+  async function list(running: boolean): Promise<{ readonly address: Address; readonly stored: Session }[]> {
     const accounts = await scanRpc
       .getProgramAccounts(STINT_PROGRAM_ADDRESS, {
         commitment: "confirmed",
@@ -99,16 +127,20 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
           { dataSize: BigInt(getSessionSize()) },
           { memcmp: { offset: 0n, bytes: getBase58Decoder().decode(SESSION_DISCRIMINATOR) as Base58EncodedBytes, encoding: "base58" } },
           { memcmp: { offset: RENT_PAYER_OFFSET, bytes: ctx.keys.rentPayer as string as Base58EncodedBytes, encoding: "base58" } },
-          // The running sessions only. The fourth filter is the last one a node accepts.
-          { memcmp: { offset: ENDED_AT_OFFSET, bytes: RUNNING, encoding: "base58" } },
+          // The fourth filter is the last one a node accepts.
+          ...(running ? [{ memcmp: { offset: ENDED_AT_OFFSET, bytes: RUNNING, encoding: "base58" } } as const] : []),
         ],
       })
       .send();
     const decoder = getSessionDecoder();
     const base64 = getBase64Encoder();
-    return accounts
-      .filter(({ account }) => paidUntil(decoder.decode(base64.encode(account.data[0]))) <= now)
-      .map(({ pubkey }) => pubkey);
+    return accounts.map(({ pubkey, account }) => ({ address: pubkey, stored: decoder.decode(base64.encode(account.data[0])) }));
+  }
+
+  /** The session account as it is now: undefined when it is gone, or holds another session, which started at another moment. */
+  async function readAgain(session: Address, stored: Session): Promise<Session | undefined> {
+    const current = await fetchMaybeSession(ctx.rpc, session, { commitment: "confirmed" });
+    return current.exists && current.data.startedAt === stored.startedAt ? current.data : undefined;
   }
 
   /**
@@ -118,8 +150,8 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
    */
   async function closedMeanwhile(session: Address, stored: Session): Promise<boolean> {
     try {
-      const current = await fetchMaybeSession(ctx.rpc, session, { commitment: "confirmed" });
-      return !current.exists || current.data.startedAt !== stored.startedAt || hasEnded(current.data);
+      const current = await readAgain(session, stored);
+      return current === undefined || hasEnded(current);
     } catch {
       return false;
     }
@@ -155,6 +187,12 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
       lifetime,
       kind: CloseKind.AtExpiry,
     });
+    await settle("close", transaction, lifetime.blockhash, stored);
+    return "closed";
+  }
+
+  /** Has Kora sign a transaction as its fee payer, submits it and waits for it; throws when it does not land. */
+  async function settle(type: "close" | "claim", transaction: string, blockhash: string, stored: Session): Promise<void> {
     let wire: Base64EncodedWireTransaction;
     try {
       wire = await ctx.kora.signTransaction(transaction as Base64EncodedWireTransaction);
@@ -163,15 +201,67 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
     }
     const signature = getSignatureFromTransaction(getTransactionDecoder().decode(getBase64Encoder().encode(wire)));
     const settled = await submitSettlement(ctx, {
-      type: "close",
+      type,
       wire,
       signature,
-      blockhash: lifetime.blockhash,
+      blockhash,
       payer: stored.authority,
       amount: "0",
     });
     if (!settled.success) throw new Error(describeFailure(settled));
-    return "closed";
+  }
+
+  /**
+   * Claims on one ended session if, and only if, that would close its accounts: the rent it returns is then the
+   * facilitator's reason to pay the fee, whatever the shares are worth. "waiting": it would not, now, or something kept it
+   * from doing so, such as a token that reached the vault just before it. "gone": the session is no longer there, another
+   * claim came first, or it is not ours. It never recreates a token account: its owner could close it again and keep the
+   * rent.
+   */
+  async function recoverOne(session: Address, now: bigint): Promise<"finished" | "waiting" | "gone"> {
+    // Read again, as `closeOne` does: a claim costs a fee, and the listing may be old, or a third party's.
+    const current = await fetchMaybeSession(ctx.rpc, session, { commitment: "confirmed" });
+    if (!current.exists || current.data.rentPayer !== ctx.keys.rentPayer || !hasEnded(current.data)) return "gone";
+    const stored = current.data;
+    const accounts = await readPayoutAccounts(ctx.rpc, session, stored);
+    if (!payoutsAt({ session: stored, ...accounts, now }).finished) return "waiting";
+    const { value: lifetime } = await ctx.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
+    const transaction = await buildClaimTransaction({ session, stored, feePayer: ctx.keys.feePayer, lifetime });
+    try {
+      await settle("claim", transaction, lifetime.blockhash, stored);
+    } catch (error) {
+      const over = await readAgain(session, stored).then((left) => left === undefined, () => false);
+      if (over) return "gone";
+      throw error;
+    }
+    // The claim landed: only a read that still shows the session says that its accounts are open.
+    const left = await readAgain(session, stored).catch(() => undefined);
+    return left === undefined ? "finished" : "waiting";
+  }
+
+  async function recover(): Promise<RecoverReport> {
+    const now = BigInt(Math.floor(clock() / 1000));
+    const finished: Address[] = [];
+    const failed: { session: Address; error: string }[] = [];
+    let waiting = 0;
+    let ended: Address[];
+    try {
+      ended = (await list(false)).filter(({ stored }) => hasEnded(stored)).map(({ address }) => address);
+    } catch (error) {
+      throw new Error(redactUrls(message(error)));
+    }
+    for (const session of ended) {
+      if (stopping) break; // the next pass, a later run's, looks at the rest
+      try {
+        const outcome = await recoverOne(session, now);
+        if (outcome === "finished") finished.push(session);
+        if (outcome === "waiting") waiting += 1;
+      } catch (error) {
+        failed.push({ session, error: redactUrls(message(error)) });
+      }
+    }
+    if (ended.length > 0) record({ event: "recover", finished, failed, waiting });
+    return { finished, failed, waiting };
   }
 
   async function sweep(): Promise<SweepReport> {
@@ -180,7 +270,7 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
     const failed: { session: Address; error: string }[] = [];
     let expired: Address[];
     try {
-      expired = await listExpired(now);
+      expired = (await list(true)).filter(({ stored }) => paidUntil(stored) <= now).map(({ address }) => address);
     } catch (error) {
       // The caller may log this: an RPC URL can carry an API key.
       throw new Error(redactUrls(message(error)));
@@ -203,11 +293,25 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
       inFlight = undefined;
     }));
 
+  let recovering: Promise<RecoverReport> | undefined;
+  const recoverOnce = (): Promise<RecoverReport> =>
+    (recovering ??= recover().finally(() => {
+      recovering = undefined;
+    }));
+
   let timer: NodeJS.Timeout | undefined;
-  function start(intervalMs: number): void {
+  /** While `stop` waits: a pass over a long list of sessions ends after the claim it is at. */
+  let stopping = false;
+  function start(intervalMs: number, recoverIntervalMs = DEFAULT_RECOVER_INTERVAL_MS): void {
     if (timer) return;
+    let recoverAt = 0;
     timer = setInterval(() => {
       sweepOnce().catch((error: unknown) => record({ event: "sweep_error", error: redactUrls(message(error)) }));
+      // On its own, not after the sweep: a long list of sessions to claim on must not delay the closes.
+      if (performance.now() < recoverAt || recovering) return;
+      recoverOnce()
+        .catch((error: unknown) => record({ event: "recover_error", error: redactUrls(message(error)) }))
+        .finally(() => (recoverAt = performance.now() + recoverIntervalMs));
     }, intervalMs);
     timer.unref();
   }
@@ -215,8 +319,10 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
   async function stop(): Promise<void> {
     clearInterval(timer);
     timer = undefined;
-    await inFlight?.catch(() => undefined);
+    stopping = true;
+    await Promise.all([inFlight?.catch(() => undefined), recovering?.catch(() => undefined)]);
+    stopping = false;
   }
 
-  return { sweepOnce, start, stop };
+  return { sweepOnce, recoverOnce, start, stop };
 }
```

In `apps/facilitator/src/settle.ts`:

```diff
--- a/apps/facilitator/src/settle.ts
+++ b/apps/facilitator/src/settle.ts
@@ -210,7 +210,7 @@ export function createSettlement(ctx: FacilitatorContext, store: SettlementStore
 
 /** A verified transaction, signed by every party, ready to submit. */
 export interface SignedSettlement {
-  readonly type: "open" | "topUp" | "close";
+  readonly type: "open" | "topUp" | "close" | "claim";
   /** The fully signed transaction, base64. */
   readonly wire: string;
   /** Its ID: the fee payer's signature. */
@@ -218,7 +218,7 @@ export interface SignedSettlement {
   readonly blockhash: string;
   /** The session authority. */
   readonly payer: Address;
-  /** The amount an open or a top-up deposits; a close reports what its `Closed` event says it paid. */
+  /** The amount an open or a top-up deposits; a close reports what its `Closed` event says it paid, and a claim nothing. */
   readonly amount: string;
 }
 
```

In `apps/facilitator/src/server.ts`:

```diff
--- a/apps/facilitator/src/server.ts
+++ b/apps/facilitator/src/server.ts
@@ -7,7 +7,7 @@ import { createCloseInfoSource, createSponsoredCloser } from "./close.js";
 import { createKoraClient } from "./kora.js";
 import { DEFAULT_PRUNE_INTERVAL_MS, createMemoryStore, createRecordPruner, type SettlementStore } from "./records.js";
 import { createSettlement } from "./settle.js";
-import { DEFAULT_SWEEP_INTERVAL_MS, createSweeper, type SweepReport, type SweeperConfig } from "./sweeper.js";
+import { DEFAULT_SWEEP_INTERVAL_MS, createSweeper, type RecoverReport, type SweepReport, type SweeperConfig } from "./sweeper.js";
 import type { FacilitatorContext } from "./verify.js";
 
 export interface FacilitatorConfig {
@@ -42,6 +42,8 @@ export interface RunningFacilitator {
   readonly rentPayer: Address;
   /** Runs one sweep of expired sessions now (spec §12.4); a sweep already in flight is joined. */
   sweepOnce(): Promise<SweepReport>;
+  /** Looks once at the ended sessions that still hold its rent (spec §6.4), and claims on those it can finish. */
+  recoverOnce(): Promise<RecoverReport>;
   /** Ends the sweeper's interval and waits for a sweep in flight, then stops the server. */
   stop(): Promise<void>;
 }
@@ -146,7 +148,7 @@ export async function startFacilitator(config: FacilitatorConfig): Promise<Runni
   });
   url = `http://${host}:${(server.address() as AddressInfo).port}`;
   // Started only once the server listens, so that a start that fails leaves no timer behind.
-  if (config.sweeper) sweeper.start(config.sweeper.intervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
+  if (config.sweeper) sweeper.start(config.sweeper.intervalMs ?? DEFAULT_SWEEP_INTERVAL_MS, config.sweeper.recoverIntervalMs);
   pruning = setInterval(
     () => void pruner.pruneOnce().catch((error: unknown) => log({ event: "error", error: error instanceof Error ? error.message : String(error) })),
     config.recordPruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS,
@@ -159,6 +161,7 @@ export async function startFacilitator(config: FacilitatorConfig): Promise<Runni
     feePayer,
     rentPayer: rentPayer.address,
     sweepOnce: () => sweeper.sweepOnce(),
+    recoverOnce: () => sweeper.recoverOnce(),
     stop: async () => {
       clearInterval(pruning);
       // The sweeper first: a close it has sent is waited for before the server goes.
```

- [ ] **Step 5: Run the tests to verify they pass**

```bash
pnpm --filter @lxfoundry/stint-x402 test
pnpm --filter @lxfoundry/stint-facilitator test
```

Expected: PASS, 131 tests in the scheme package and 192 in the facilitator.

- [ ] **Step 6: Commit (commit level)**

Run `pnpm typecheck && pnpm test`, then `pnpm e2e:local --only=1,26`. Expected: PASS.

```bash
git add packages/x402 apps/facilitator
git commit -m "Recover the rent of ended sessions that a claim can close"
```

---

### Task 2: Find the sessions, and plan a claim

**Files:**
- Create: `packages/client/src/claim.ts`
- Modify: `packages/client/src/{index,owner-close}.ts`
- Test: `packages/client/test/claim.test.ts`, `e2e/test/claim.test.ts` (new);
  `packages/client/test/{accounts-rpc,sessions}.ts`

**Interfaces:**
- Consumes: `readPayoutAccounts`, `claimInstruction` and, in the end-to-end test, `recoverOnce` (Task 1); `payoutsAt`, `claimDeadline`, `hasEnded`.
- Produces, from `@lxfoundry/stint-client`:
  - `findWaitingSessions(rpc, wallet: Address): Promise<Address[]>`;
  - `planClaim(rpc, options: ClaimOptions): Promise<ClaimPlan | undefined>`, with `ClaimOptions = { session, payer:
    TransactionSigner, wallet: Address, replaceFrozen?: boolean, now: bigint }` and `ClaimPlan = { session, shares:
    WaitingShare[], accounts: Record<"buyer" | "seller", PartyAccount>, vaultFrozen: boolean, payouts: Payouts,
    instructions: Instruction[], forfeits: Party | undefined,
    notReplaced?: string }`. `instructions` is empty when there is nothing to send, only recreates the wallet's account
    while the vault is frozen, and is empty with `forfeits` when a claim could pay the wallet's or the payer's share to the other
    party,
    which `DEADLINE_MARGIN_SECONDS` (300) before the deadline already counts as; `undefined` means that no ended session is
    at the address. It throws for an account that is not a session.
- `owner-close.ts` exports its two tests of an address, `isClosedAddress` and `isSession`.

- [ ] **Step 1: Let the test doubles hold token accounts and ended sessions**

In `packages/client/test/accounts-rpc.ts`:

```diff
--- a/packages/client/test/accounts-rpc.ts
+++ b/packages/client/test/accounts-rpc.ts
@@ -28,7 +28,8 @@ function passes(account: Account, filter: Filter): boolean {
 }
 
 /**
- * A node that answers `getAccountInfo` from `accounts`, as `fetchEncodedAccount` reads them, `getProgramAccounts` with its
+ * A node that answers `getAccountInfo` and `getMultipleAccounts` from `accounts`, as `fetchEncodedAccount` and
+ * `fetchEncodedAccounts` read them, `getProgramAccounts` with its
  * `dataSize` and base58 `memcmp` filters, and `getGenesisHash`.
  */
 export function accountsRpc(accounts: ReadonlyMap<Address, Account>, options: { readonly genesis?: string } = {}): Rpc<SolanaRpcApi> {
@@ -38,6 +39,14 @@ export function accountsRpc(accounts: ReadonlyMap<Address, Account>, options: {
       return { value: account ? encoded(account) : null };
     },
   });
+  const getMultipleAccounts = (targets: readonly Address[]) => ({
+    send: async () => ({
+      value: targets.map((target) => {
+        const account = accounts.get(target);
+        return account ? encoded(account) : null;
+      }),
+    }),
+  });
   const getProgramAccounts = (program: Address, config: { readonly filters?: readonly Filter[] } = {}) => ({
     send: async () =>
       [...accounts]
@@ -45,5 +54,5 @@ export function accountsRpc(accounts: ReadonlyMap<Address, Account>, options: {
         .map(([pubkey, account]) => ({ pubkey, account: encoded(account) })),
   });
   const getGenesisHash = () => ({ send: async () => options.genesis ?? DEVNET });
-  return { getAccountInfo, getProgramAccounts, getGenesisHash } as unknown as Rpc<SolanaRpcApi>;
+  return { getAccountInfo, getMultipleAccounts, getProgramAccounts, getGenesisHash } as unknown as Rpc<SolanaRpcApi>;
 }
```

In `packages/client/test/sessions.ts`:

```diff
--- a/packages/client/test/sessions.ts
+++ b/packages/client/test/sessions.ts
@@ -1,3 +1,4 @@
+import { AccountState, TOKEN_PROGRAM_ADDRESS, getTokenEncoder } from "@solana-program/token";
 import { generateKeyPairSigner, type Address } from "@solana/kit";
 import { STINT_PROGRAM_ADDRESS, getSessionEncoder } from "@lxfoundry/stint-program-client";
 import { USDC_DEVNET } from "@lxfoundry/stint-x402";
@@ -6,11 +7,16 @@ import { USDC_DEVNET } from "@lxfoundry/stint-x402";
 export async function sessionAccount(fields: {
   readonly authority: Address;
   readonly refundOwner: Address;
+  readonly receiver?: Address;
+  readonly rentPayer?: Address;
+  /** Unix seconds. Default: 0, so paid until 30. */
+  readonly startedAt?: bigint;
   /** Unix seconds: a close has ended the session, and something waits. Default: it is running. */
   readonly endedAt?: bigint;
+  readonly receiverWaiting?: bigint;
 }) {
-  const receiver = (await generateKeyPairSigner()).address;
-  const rentPayer = (await generateKeyPairSigner()).address;
+  const receiver = fields.receiver ?? (await generateKeyPairSigner()).address;
+  const rentPayer = fields.rentPayer ?? (await generateKeyPairSigner()).address;
   const data = new Uint8Array(
     getSessionEncoder().encode({
       version: 2,
@@ -25,14 +31,29 @@ export async function sessionAccount(fields: {
       rate: 1_000n,
       minSeconds: 5,
       maxSeconds: 120,
-      startedAt: 0n,
+      startedAt: fields.startedAt ?? 0n,
       deposited: 30_000n,
       claimed: 0n,
       endedAt: fields.endedAt ?? 0n,
-      receiverWaiting: 0n,
+      receiverWaiting: fields.receiverWaiting ?? 0n,
       closedClaimSeconds: 2_592_000,
       frozenClaimSeconds: 31_536_000,
     }),
   );
   return { owner: STINT_PROGRAM_ADDRESS, data, receiver, rentPayer };
 }
+
+/** A devnet USDC account of `owner` as SPL Token stores it. */
+export function tokenAccount(owner: Address, amount = 0n, state = AccountState.Initialized, closeAuthority: Address | null = null) {
+  const data = getTokenEncoder().encode({
+    mint: USDC_DEVNET.mint,
+    owner,
+    amount,
+    delegate: null,
+    state,
+    isNative: null,
+    delegatedAmount: 0n,
+    closeAuthority,
+  });
+  return { owner: TOKEN_PROGRAM_ADDRESS, data: Uint8Array.from(data) };
+}
```

- [ ] **Step 2: Write the failing tests**

Create `packages/client/test/claim.test.ts`:

```ts
import { AccountState, TokenInstruction, identifyTokenInstruction } from "@solana-program/token";
import { generateKeyPairSigner, type Address, type Instruction, type KeyPairSigner } from "@solana/kit";
import { STINT_PROGRAM_ADDRESS, StintInstruction, identifyStintInstruction, parseClaimInstruction } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET, associatedTokenAddress } from "@lxfoundry/stint-x402";
import { beforeEach, describe, expect, it } from "vitest";
import { DEADLINE_MARGIN_SECONDS, findWaitingSessions, planClaim } from "../src/claim.js";
import { accountsRpc } from "./accounts-rpc.js";
import { sessionAccount, tokenAccount } from "./sessions.js";

/** A session of 30,000 paid until 30, closed at 10: 10,000 due to the seller, 20,000 to the buyer. */
const ENDED_AT = 10n;
const DAY = 86_400n;
const newAddress = async (): Promise<Address> => (await generateKeyPairSigner()).address;

/** What each instruction is: the associated token account program's only one here creates an account. */
const kinds = (instructions: readonly Instruction[]): string[] =>
  instructions.map((instruction) => {
    if (instruction.programAddress === STINT_PROGRAM_ADDRESS) return StintInstruction[identifyStintInstruction(instruction as never)];
    if (instruction.programAddress === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL") return "Create";
    return TokenInstruction[identifyTokenInstruction(instruction as never)];
  });

describe("finding the sessions that wait", () => {
  it("lists the ended sessions that name the wallet as refund owner, receiver or rent payer, each once, and no running one", async () => {
    const wallet = await newAddress();
    const other = async () => ({ authority: await newAddress(), refundOwner: await newAddress() });
    const [refund, receiver, rent, all, running, unrelated] = await Promise.all(Array.from({ length: 6 }, newAddress)) as [Address, Address, Address, Address, Address, Address];
    const rpc = accountsRpc(
      new Map([
        [refund, await sessionAccount({ ...(await other()), refundOwner: wallet, endedAt: ENDED_AT })],
        [receiver, await sessionAccount({ ...(await other()), receiver: wallet, endedAt: ENDED_AT })],
        [rent, await sessionAccount({ ...(await other()), rentPayer: wallet, endedAt: ENDED_AT })],
        [all, await sessionAccount({ authority: wallet, refundOwner: wallet, receiver: wallet, rentPayer: wallet, endedAt: ENDED_AT })],
        [running, await sessionAccount({ ...(await other()), refundOwner: wallet })],
        [unrelated, await sessionAccount({ ...(await other()), endedAt: ENDED_AT })],
      ]),
    );

    expect((await findWaitingSessions(rpc, wallet)).sort()).toEqual([refund, receiver, rent, all].sort());
    expect(await findWaitingSessions(rpc, await newAddress())).toEqual([]);
  });
});

describe("planning a claim", () => {
  let buyer: KeyPairSigner;
  let seller: KeyPairSigner;
  let session: Address;
  let accounts: Map<Address, { readonly owner: Address; readonly data: Uint8Array }>;
  const ata = (owner: Address) => associatedTokenAddress(owner, USDC_DEVNET.mint);
  const setToken = async (owner: Address, amount = 0n, state = AccountState.Initialized) => void accounts.set(await ata(owner), tokenAccount(owner, amount, state));
  const plan = (options: { payer?: KeyPairSigner; wallet?: Address; now?: bigint; replaceFrozen?: boolean } = {}) => {
    const payer = options.payer ?? buyer;
    return planClaim(accountsRpc(accounts), {
      session,
      payer,
      wallet: options.wallet ?? payer.address,
      now: options.now ?? ENDED_AT + DAY,
      ...(options.replaceFrozen === undefined ? {} : { replaceFrozen: options.replaceFrozen }),
    });
  };

  // The seller has been paid and the buyer's 20,000 wait, its account closed, until a test says otherwise.
  beforeEach(async () => {
    [buyer, seller, session] = [await generateKeyPairSigner(), await generateKeyPairSigner(), await newAddress()];
    accounts = new Map();
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address, receiver: seller.address, endedAt: ENDED_AT }));
    await setToken(session, 20_000n);
    await setToken(seller.address);
  });

  it("refuses an account that is not a session, and takes an address that only holds lamports for a closed session", async () => {
    accounts.set(session, tokenAccount(buyer.address, 0n, AccountState.Initialized));
    await expect(plan()).rejects.toThrow(`${session} is not a session: it is an account of TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`);

    accounts.set(session, { owner: "11111111111111111111111111111111" as Address, data: new Uint8Array() });
    expect(await plan()).toBeUndefined();
  });

  it("recreates the wallet's closed account and claims, in that order, and says what that pays", async () => {
    const planned = (await plan())!;

    expect(kinds(planned.instructions)).toEqual(["Create", "Claim"]);
    expect(planned.payouts).toEqual({ amount: 0n, returned: 0n, refunded: 20_000n, redirected: 0n, finished: true });
    expect(planned.shares).toEqual([
      { party: "buyer", owner: buyer.address, account: await ata(buyer.address), state: "closed", amount: 20_000n, deadline: ENDED_AT + 30n * DAY },
    ]);
    const { accounts: named } = parseClaimInstruction(planned.instructions[1] as never);
    expect(named.session.address).toBe(session);
    expect(named.refundTo.address).toBe(await ata(buyer.address));
    expect(named.receiverToken.address).toBe(await ata(seller.address));
  });

  it("recreates the wallet's account whoever pays the fee", async () => {
    const stranger = await generateKeyPairSigner();
    expect(kinds((await plan({ payer: stranger, wallet: buyer.address }))!.instructions)).toEqual(["Create", "Claim"]);
  });

  it("only claims when the account is usable already", async () => {
    await setToken(buyer.address);
    expect(kinds((await plan())!.instructions)).toEqual(["Claim"]);
  });

  it("recreates nobody else's account: a seller with nothing to collect before the deadline has no claim, and one that has takes the share after it", async () => {
    expect((await plan({ payer: seller }))!.instructions).toEqual([]);

    const late = (await plan({ payer: seller, now: ENDED_AT + 30n * DAY }))!;
    expect(kinds(late.instructions)).toEqual(["Claim"]);
    expect(late.payouts).toMatchObject({ redirected: 20_000n, finished: true });
  });

  it("recreates the closed account of a wallet that is owed nothing only when that lets it take a share past its deadline", async () => {
    accounts.delete(await ata(seller.address));
    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect((await plan({ payer: seller, now: ENDED_AT + 365n * DAY - 1n }))!.instructions).toEqual([]);

    // Neither account is usable, so nobody could claim: this frees the rent of the session, and pays the seller.
    const stranger = await generateKeyPairSigner();
    const late = (await plan({ payer: stranger, wallet: seller.address, now: ENDED_AT + 365n * DAY }))!;
    expect(kinds(late.instructions)).toEqual(["Create", "Claim"]);
    expect(late.payouts).toMatchObject({ redirected: 20_000n, finished: true });
  });

  it("names the account of a party that is owed nothing too: past the deadline, it can be what blocks the other's share", async () => {
    accounts.delete(await ata(seller.address));
    await setToken(buyer.address, 7n, AccountState.Frozen);
    expect(await plan({ now: ENDED_AT + 366n * DAY })).toMatchObject({
      instructions: [],
      shares: [{ party: "buyer" }],
      accounts: {
        buyer: { owner: buyer.address, account: await ata(buyer.address), state: "frozen" },
        seller: { owner: seller.address, account: await ata(seller.address), state: "closed" },
      },
    });
  });

  it("never plans a claim that would pay the wallet's own share to the other party", async () => {
    await setToken(buyer.address, 7n, AccountState.Frozen);
    const now = ENDED_AT + 365n * DAY;
    expect(await plan({ now: now - DAY })).toMatchObject({ forfeits: undefined, instructions: [] });
    expect(await plan({ now })).toMatchObject({ forfeits: "buyer", instructions: [], payouts: { redirected: 20_000n } });
    expect(await plan({ now, replaceFrozen: true })).toMatchObject({ forfeits: "buyer", instructions: [], notReplaced: expect.stringContaining("holds 7") });

    // Whoever pays.
    expect(await plan({ payer: await generateKeyPairSigner(), wallet: buyer.address, now })).toMatchObject({ forfeits: "buyer", instructions: [] });

    // The seller is not the one who would lose it.
    expect(kinds((await plan({ payer: seller, now }))!.instructions)).toEqual(["Claim"]);

    // Empty, the account can be replaced, and the buyer is paid after all.
    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect(await plan({ now, replaceFrozen: true })).toMatchObject({ forfeits: undefined, payouts: { refunded: 20_000n, redirected: 0n } });
  });

  it("plans no claim that could land past the wallet's deadline, though it would only pay the other party's share now", async () => {
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address, receiver: seller.address, endedAt: ENDED_AT, receiverWaiting: 10_000n }));
    await setToken(session, 30_000n);
    await setToken(buyer.address, 7n, AccountState.Frozen);
    const margin = ENDED_AT + 365n * DAY - DEADLINE_MARGIN_SECONDS;

    const early = (await plan({ now: margin - 1n }))!;
    expect(early).toMatchObject({ forfeits: undefined, payouts: { amount: 10_000n, redirected: 0n } });
    expect(kinds(early.instructions)).toEqual(["Claim"]);
    expect(await plan({ now: margin })).toMatchObject({ forfeits: "buyer", instructions: [] });

    // With the account replaced in the claim's transaction, there is no deadline to miss.
    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect(kinds((await plan({ now: margin, replaceFrozen: true }))!.instructions)).toEqual(["CloseAccount", "Create", "Claim"]);
  });

  it("never gives up the seller's own share either", async () => {
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address, receiver: seller.address, endedAt: ENDED_AT, receiverWaiting: 20_000n }));
    await setToken(seller.address, 7n, AccountState.Frozen);
    await setToken(buyer.address);
    expect(await plan({ payer: seller, now: ENDED_AT + 365n * DAY })).toMatchObject({ forfeits: "seller", instructions: [], payouts: { returned: 20_000n } });
  });

  it("never gives up the payer's share either, whatever wallet it names: creating the other party's account would be enough", async () => {
    accounts.delete(await ata(seller.address));
    await setToken(buyer.address, 7n, AccountState.Frozen);
    const late = { wallet: seller.address, now: ENDED_AT + 366n * DAY };
    expect(await plan(late)).toMatchObject({ forfeits: "buyer", instructions: [] });
    const stranger = await generateKeyPairSigner();
    expect(kinds((await plan({ ...late, payer: stranger }))!.instructions)).toEqual(["Create", "Claim"]);

    // With both shares waiting and the vault frozen, the seller's account alone would be created: after the thaw, it could be paid both.
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address, receiver: seller.address, endedAt: ENDED_AT, receiverWaiting: 10_000n }));
    await setToken(session, 30_000n, AccountState.Frozen);
    expect(await plan(late)).toMatchObject({ forfeits: "buyer", instructions: [] });
    expect(kinds((await plan({ ...late, payer: stranger }))!.instructions)).toEqual(["Create"]);
    // Before the deadline, the buyer may pay for the seller's claim: it loses nothing by it.
    expect(kinds((await plan({ ...late, now: ENDED_AT + DAY }))!.instructions)).toEqual(["Create"]);
  });

  it("gives the remainder of a session that ran to its end no deadline but its end", async () => {
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address, receiver: seller.address, endedAt: 30n }));
    await setToken(session, 500n);
    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect(await plan({ now: 31n })).toMatchObject({ shares: [{ amount: 500n, deadline: 30n }], payouts: { redirected: 500n } });
  });

  it("claims nothing while the wallet's account is frozen, and says until when the share waits for it", async () => {
    await setToken(buyer.address, 0n, AccountState.Frozen);
    const planned = (await plan())!;
    expect(planned.instructions).toEqual([]);
    expect(planned.notReplaced).toMatch(/it is empty, so --replace-frozen can/);
    expect(planned.shares).toMatchObject([{ state: "frozen", deadline: ENDED_AT + 365n * DAY }]);
  });

  it("replaces the wallet's empty frozen account when asked to, in the claim's own transaction", async () => {
    await setToken(buyer.address, 0n, AccountState.Frozen);
    const planned = (await plan({ replaceFrozen: true }))!;
    expect(kinds(planned.instructions)).toEqual(["CloseAccount", "Create", "Claim"]);
    expect(planned.payouts).toMatchObject({ refunded: 20_000n, finished: true });
  });

  it("does not replace a frozen account that holds tokens, or that another wallet owns, and says why", async () => {
    await setToken(buyer.address, 7n, AccountState.Frozen);
    expect(await plan({ replaceFrozen: true })).toMatchObject({ instructions: [], notReplaced: expect.stringContaining("holds 7 base units") });

    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect(await plan({ payer: seller, wallet: buyer.address, replaceFrozen: true })).toMatchObject({
      instructions: [],
      notReplaced: expect.stringContaining("only its owner can close it"),
    });
  });

  it("does not replace an account that has a close authority: SPL Token lets only that one close it", async () => {
    const authority = await newAddress();
    accounts.set(await ata(buyer.address), tokenAccount(buyer.address, 0n, AccountState.Frozen, authority));
    expect(await plan({ replaceFrozen: true })).toMatchObject({ instructions: [], notReplaced: `only its close authority, ${authority}, can close it` });
  });

  it("says that replaceFrozen has nothing to do for a wallet that is owed nothing", async () => {
    await setToken(seller.address, 0n, AccountState.Frozen);
    expect(await plan({ payer: seller, replaceFrozen: true })).toMatchObject({ instructions: [], notReplaced: "nothing waits for it in this session" });
    expect((await plan({ payer: seller }))!.notReplaced).toBeUndefined();
  });

  it("does not touch an account that is fine because replaceFrozen is given", async () => {
    await setToken(buyer.address, 7n);
    expect(kinds((await plan({ replaceFrozen: true }))!.instructions)).toEqual(["Claim"]);
  });

  it("claims nothing while the vault is frozen, but makes the wallet's account usable, so that its deadline no longer counts", async () => {
    await setToken(session, 20_000n, AccountState.Frozen);
    const recreated = (await plan())!;
    expect(recreated).toMatchObject({ vaultFrozen: true, payouts: { refunded: 0n, finished: false } });
    expect(kinds(recreated.instructions)).toEqual(["Create"]);

    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect((await plan())!.instructions).toEqual([]);
    expect(kinds((await plan({ replaceFrozen: true }))!.instructions)).toEqual(["CloseAccount", "Create"]);

    await setToken(buyer.address);
    expect((await plan({ now: ENDED_AT + 400n * DAY }))!.instructions).toEqual([]);
    expect((await plan({ payer: seller }))!.instructions).toEqual([]);
  });

  it("has no plan for a session that is running or gone", async () => {
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address }));
    expect(await plan()).toBeUndefined();
    accounts.delete(session);
    expect(await plan()).toBeUndefined();
  });
});
```

Create `e2e/test/claim.test.ts`, which runs the plan and Task 1's recovery on the local stack:

```ts
import { fetchToken } from "@solana-program/token";
import { fetchMaybeSession } from "@lxfoundry/stint-program-client";
import { findWaitingSessions, planClaim, sendInstructions } from "@lxfoundry/stint-client";
import type { Buyer, DirectChain, DirectSession, ScenarioContext } from "@lxfoundry/stint-conformance";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fundSol } from "../src/fixtures/keys.js";
import { createUsdcAccount } from "../src/fixtures/usdc.js";
import { waitForNewSlot } from "../src/network/surfnet.js";
import { createDirectChain } from "../src/targets/direct.js";
import { startLocalStack, type LocalStack } from "../src/targets/local.js";
import { TEST_TERMS } from "../src/targets/services.js";

describe("collecting what waits, on the local stack", () => {
  let stack: LocalStack;
  let context: ScenarioContext;
  /** Opens sessions whose rent the facilitator's rent payer pays, so that the facilitator recovers it. */
  let direct: DirectChain;

  beforeAll(async () => {
    stack = await startLocalStack();
    context = stack.context();
    direct = createDirectChain({
      rpc: context.rpc,
      terms: TEST_TERMS,
      seller: { signer: stack.keys.seller.signer, usdcAccount: stack.keys.sellerUsdcAccount },
      feePayer: stack.keys.mintAuthority.signer,
      rentPayer: async () => stack.keys.rentPayer.signer,
      readRetry: { attempts: 1, delayMs: 0 },
    });
  });

  afterAll(async () => {
    await stack?.stop();
  });

  const exists = async ({ session }: DirectSession) => (await fetchMaybeSession(context.rpc, session, { commitment: "confirmed" })).exists;
  const balance = async (account: Buyer["usdcAccount"]) => (await fetchToken(context.rpc, account, { commitment: "confirmed" })).data.amount;
  const lamports = async (account: Buyer["usdcAccount"]) => (await context.rpc.getBalance(account, { commitment: "confirmed" }).send()).value;

  it("replaces the buyer's empty frozen account and claims its refund in one transaction, with the client's own plan", async () => {
    const buyer = await context.newBuyer(60_000n);
    fundSol(stack.network, buyer.signer.address, 1);
    await waitForNewSlot(context.rpc);
    const opened = await direct.open({ buyer, seconds: 60 }); // all the buyer holds: its account is empty
    await context.chain!.freeze(buyer.usdcAccount);
    await direct.close(opened, buyer.signer);
    expect(await exists(opened)).toBe(true);
    expect(await findWaitingSessions(context.rpc, buyer.signer.address)).toEqual([opened.session]);
    const now = BigInt(Math.floor(Date.now() / 1000));
    const options = { session: opened.session, payer: buyer.signer, wallet: buyer.signer.address, now };
    expect((await planClaim(context.rpc, options))!.instructions).toEqual([]);

    const plan = (await planClaim(context.rpc, { ...options, replaceFrozen: true }))!;
    await sendInstructions(context.rpc, buyer.signer, plan.instructions);

    expect(await balance(buyer.usdcAccount)).toBe(plan.payouts.refunded);
    expect(plan.payouts.refunded).toBeGreaterThan(0n);
    expect(await exists(opened)).toBe(false);
    expect(await findWaitingSessions(context.rpc, buyer.signer.address)).toEqual([]);
  });

  it("has the facilitator recover its rent, its claim signed by Kora, once the refund account exists again and not before", async () => {
    const rentBefore = await lamports(stack.facilitator.rentPayer);
    const buyer = await context.newBuyer(60_000n);
    const opened = await direct.open({ buyer, seconds: 60 });
    await direct.closeUsdcAccount(buyer);
    await direct.close(opened, buyer.signer);

    expect(await stack.facilitator.recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
    expect(await exists(opened)).toBe(true);

    await createUsdcAccount(context.rpc, stack.keys.mintAuthority.signer, buyer.signer.address);
    expect(await stack.facilitator.recoverOnce()).toEqual({ finished: [opened.session], failed: [], waiting: 0 });

    expect(await exists(opened)).toBe(false);
    expect(await balance(buyer.usdcAccount)).toBeGreaterThan(0n);
    expect(await lamports(stack.facilitator.rentPayer)).toBe(rentBefore);
  });
});
```

- [ ] **Step 3: Run them to verify they fail**

Run the commands of Step 5.

Expected: FAIL, `claim.test.ts` cannot load: `../src/claim.js` does not exist.

- [ ] **Step 4: Implement**

Create `packages/client/src/claim.ts`:

```ts
import {
  getCloseAccountInstruction,
  getCreateAssociatedTokenIdempotentInstruction,
} from "@solana-program/token";
import {
  fetchEncodedAccount,
  getBase58Decoder,
  getBase64Encoder,
  type Address,
  type Base58EncodedBytes,
  type Instruction,
  type Rpc,
  type SolanaRpcApi,
  type TransactionSigner,
} from "@solana/kit";
import {
  SESSION_DISCRIMINATOR,
  STINT_PROGRAM_ADDRESS,
  claimDeadline,
  decodeSession,
  getSessionDecoder,
  getSessionSize,
  hasEnded,
  payoutsAt,
  type Payouts,
  type TokenState,
} from "@lxfoundry/stint-program-client";
import { claimInstruction, readPayoutAccounts } from "@lxfoundry/stint-x402";
import { SESSION_REFUND_OWNER_OFFSET, isClosedAddress, isSession } from "./owner-close.js";

/** Where a session account stores `receiver` and `rent_payer` (`programs/stint/src/state.rs`). */
export const SESSION_RECEIVER_OFFSET = 82n;
export const SESSION_RENT_PAYER_OFFSET = 178n;

/**
 * The sessions that have ended while a share still waits, and in which `wallet` is the refund owner, the receiver or the
 * rent payer (spec §4.3). Read at `confirmed`, from the program's accounts, which some providers' free tiers refuse to
 * list.
 */
export async function findWaitingSessions(rpc: Rpc<SolanaRpcApi>, wallet: Address): Promise<Address[]> {
  const base58 = (value: string) => value as Base58EncodedBytes;
  const decoder = getSessionDecoder();
  const base64 = getBase64Encoder();
  const found = new Set<Address>();
  for (const offset of [SESSION_REFUND_OWNER_OFFSET, SESSION_RECEIVER_OFFSET, SESSION_RENT_PAYER_OFFSET]) {
    const accounts = await rpc
      .getProgramAccounts(STINT_PROGRAM_ADDRESS, {
        commitment: "confirmed",
        encoding: "base64",
        filters: [
          { dataSize: BigInt(getSessionSize()) },
          { memcmp: { offset: 0n, bytes: base58(getBase58Decoder().decode(SESSION_DISCRIMINATOR)), encoding: "base58" } },
          { memcmp: { offset, bytes: base58(wallet), encoding: "base58" } },
        ],
      })
      .send();
    for (const { pubkey, account } of accounts) {
      if (hasEnded(decoder.decode(base64.encode(account.data[0])))) found.add(pubkey);
    }
  }
  return [...found];
}

/**
 * How long before its deadline a wallet's own share is treated as past it, in seconds: a claim sent before the deadline can
 * land after it, since a transaction stays valid for over a minute.
 */
export const DEADLINE_MARGIN_SECONDS = 300n;

export type Party = "buyer" | "seller";

/** Where a claim pays a party of a session. */
export interface PartyAccount {
  /** The party's wallet: the session's refund owner, or its receiver. */
  readonly owner: Address;
  /** That wallet's associated token account. */
  readonly account: Address;
  readonly state: TokenState;
}

/** A share that waits in an ended session, and the account it is owed to. */
export interface WaitingShare extends PartyAccount {
  readonly party: Party;
  /** In base units. */
  readonly amount: bigint;
  /** Unix seconds: from then on, the other party can be paid it, once the vault is not frozen. Undefined when the account is usable. */
  readonly deadline?: bigint;
}

/** What can be done now for an ended session: `instructions` is empty when there is nothing to send. */
export interface ClaimPlan {
  readonly session: Address;
  readonly shares: readonly WaitingShare[];
  /** Both parties' accounts, also of one that is owed nothing: past a deadline, the other party's can be what blocks a share. */
  readonly accounts: Readonly<Record<Party, PartyAccount>>;
  readonly vaultFrozen: boolean;
  /** What a claim would pay, the wallet's own account recreated or replaced first where `instructions` does so. */
  readonly payouts: Payouts;
  /**
   * The claim, after what makes the wallet's account usable. While the vault is frozen nothing can be claimed, and they only
   * create the account again: once it can receive, its share has no deadline to lose.
   */
  readonly instructions: readonly Instruction[];
  /**
   * Whose share could go to the other party if what can be done now were sent, when that party is the wallet or the payer: its
   * deadline has passed, or is less than `DEADLINE_MARGIN_SECONDS` away. `instructions` is then empty.
   */
  readonly forfeits: Party | undefined;
  /** Why the wallet's frozen account is not replaced. */
  readonly notReplaced?: string;
}

export interface ClaimOptions {
  readonly session: Address;
  /** Pays the fee, and the deposit of an account it recreates. */
  readonly payer: TransactionSigner;
  /** The wallet claimed for: if its token account is closed and it can be paid a share, the claim recreates the account first. */
  readonly wallet: Address;
  /** Replaces the wallet's own frozen account, which must be empty, in the same transaction as the claim. `payer` must be the wallet. */
  readonly replaceFrozen?: boolean;
  /** Unix seconds, on the chain's clock, read just before: the deadlines are judged by it. */
  readonly now: bigint;
}

/**
 * The claim of what waits in an ended session, as the program would judge it at `now` (spec §4.3), or undefined when no
 * ended session is at the address: the last share may have been paid since it was listed. An account that is not a session
 * throws. Nothing is signed or sent.
 *
 * A claim pays whoever the program says, so one that lands past a deadline can pay a share to the other party. The plan never
 * risks the wallet's own share, nor the payer's, who may name the other party as the wallet: it has no instructions from
 * `DEADLINE_MARGIN_SECONDS` before the deadline on, and says so (`forfeits`).
 *
 * The instructions belong in one transaction. With the wallet's account closed or replaced in a transaction of its own, a
 * claim that lands before the next one finds it closed, and past the deadline pays its share to the other party.
 */
export async function planClaim(rpc: Rpc<SolanaRpcApi>, options: ClaimOptions): Promise<ClaimPlan | undefined> {
  const { session, payer, wallet, replaceFrozen, now } = options;
  const read = await fetchEncodedAccount(rpc, session, { commitment: "confirmed" });
  // `!read.exists` only narrows the type for what follows: `isClosedAddress` covers it.
  if (!read.exists || isClosedAddress(read)) return undefined;
  if (!isSession(read)) throw new Error(`${session} is not a session: it is an account of ${read.programAddress}`);
  const stored = decodeSession(read).data;
  if (!hasEnded(stored)) return undefined;
  const accounts = await readPayoutAccounts(rpc, session, stored);
  const parties: ClaimPlan["accounts"] = {
    buyer: { owner: stored.refundOwner, account: accounts.refundTo, state: accounts.refund },
    seller: { owner: stored.receiver, account: accounts.receiverToken, state: accounts.receiver },
  };
  const share = (party: Party, amount: bigint): WaitingShare => {
    const deadline = claimDeadline(stored, party === "buyer" ? "refund" : "receiver", parties[party].state);
    return { party, ...parties[party], amount, ...(deadline === undefined ? {} : { deadline }) };
  };
  const shares = [
    share("buyer", accounts.vault.amount - stored.receiverWaiting),
    share("seller", stored.receiverWaiting),
  ].filter(({ amount }) => amount > 0n);
  const own = shares.find(({ owner }) => owner === wallet);
  const side = wallet === stored.refundOwner ? "refund" : wallet === stored.receiver ? "receiver" : undefined;

  /** What a claim that lands at `at` would pay, with the wallet's account in `state` if given. */
  const payoutsWith = (state?: TokenState, at = now, vault = accounts.vault) =>
    payoutsAt({
      session: stored,
      vault,
      receiver: stored.receiver === wallet ? (state ?? accounts.receiver) : accounts.receiver,
      refund: stored.refundOwner === wallet ? (state ?? accounts.refund) : accounts.refund,
      now: at,
    });
  const total = ({ amount, returned, refunded, redirected }: Payouts) => amount + returned + refunded + redirected;

  const before: Instruction[] = [];
  let payouts = payoutsWith();
  let becomes: TokenState | undefined;
  let notReplaced: string | undefined;
  if (side) {
    const account = side === "refund" ? accounts.refundTo : accounts.receiverToken;
    const create = getCreateAssociatedTokenIdempotentInstruction({ payer, ata: account, owner: wallet, mint: stored.mint });
    const usable = payoutsWith("usable");
    // Also for a wallet that is owed nothing, when the other party's share, past its deadline, has no other way out.
    if (accounts[side] === "closed" && (own || total(usable) > total(payouts))) {
      before.push(create);
      [payouts, becomes] = [usable, "usable"];
    } else if (accounts[side] === "frozen" && (own || replaceFrozen)) {
      notReplaced = whyNotReplaced(own !== undefined, payer.address, wallet, accounts.held[side], accounts.closer[side], replaceFrozen);
      if (notReplaced === undefined) {
        before.push(getCloseAccountInstruction({ account, destination: wallet, owner: payer }), create);
        [payouts, becomes] = [usable, "usable"];
      }
    }
  }
  const pays = payouts.finished || total(payouts) > 0n;
  const possible = pays ? [...before, await claimInstruction(session, stored)] : before;
  // Judged as late as the claim could land: once the other party can be paid a share, it always can, so this covers `now` too.
  // And as if the vault were thawed: an account created while it is frozen can be paid by anyone's claim after the thaw.
  const latest = payoutsWith(becomes, now + DEADLINE_MARGIN_SECONDS, { ...accounts.vault, frozen: false });
  const lost = shares.find(({ party, owner }) => (owner === wallet || owner === payer.address) && (party === "buyer" ? latest.redirected : latest.returned) > 0n);
  const forfeits = possible.length > 0 ? lost?.party : undefined;
  return {
    session,
    shares,
    accounts: parties,
    vaultFrozen: accounts.vault.frozen,
    payouts,
    instructions: forfeits === undefined ? possible : [],
    forfeits,
    ...(notReplaced === undefined ? {} : { notReplaced }),
  };
}

/** Why the wallet's frozen account is not closed and created again; undefined when it is. */
function whyNotReplaced(owed: boolean, payer: Address, wallet: Address, held: bigint, closer: Address | undefined, asked = false): string | undefined {
  if (!owed) return "nothing waits for it in this session";
  if (held > 0n) return `it holds ${held} base units, and SPL Token closes only an empty account`;
  if (closer !== wallet) return `only its close authority, ${closer}, can close it`;
  if (payer !== wallet) return "only its owner can close it: give the wallet's own keypair";
  return asked ? undefined : "it is empty, so --replace-frozen can close it and create it again";
}
```

In `packages/client/src/owner-close.ts`:

```diff
--- a/packages/client/src/owner-close.ts
+++ b/packages/client/src/owner-close.ts
@@ -61,12 +61,12 @@ type ExistingAccount = Extract<MaybeEncodedAccount, { readonly exists: true }>;
  * Whether `account` is what a close leaves at a session's address: no account, or, once lamports are sent there (S12), an
  * account of the System Program with no data.
  */
-function isClosedAddress(account: MaybeEncodedAccount): boolean {
+export function isClosedAddress(account: MaybeEncodedAccount): boolean {
   return !account.exists || (account.programAddress === SYSTEM_PROGRAM_ADDRESS && account.data.length === 0);
 }
 
 /** Whether `account` holds a session, running or ended: an account of the program with a session's bytes. */
-function isSession(account: ExistingAccount): boolean {
+export function isSession(account: ExistingAccount): boolean {
   return account.programAddress === STINT_PROGRAM_ADDRESS && isSessionData(account.data);
 }
 
```

In `packages/client/src/index.ts`:

```diff
--- a/packages/client/src/index.ts
+++ b/packages/client/src/index.ts
@@ -33,5 +33,6 @@ export {
   type TopUpOutput,
   type WaitingOutput,
 } from "./tools.js";
+export { findWaitingSessions, planClaim, type ClaimOptions, type ClaimPlan, type PartyAccount, type WaitingShare } from "./claim.js";
 export { OwnerCloseError, findOwnerSessions, ownerCloseInstruction } from "./owner-close.js";
 export { sendInstructions } from "./send.js";
```

- [ ] **Step 5: Run the tests to verify they pass**

```bash
pnpm --filter @lxfoundry/stint-client test
pnpm --filter @lxfoundry/stint-e2e test claim
```

Expected: PASS, 229 tests in the client and 2 in the end-to-end file.

- [ ] **Step 6: Commit (commit level)**

Run `pnpm typecheck && pnpm test`. Expected: PASS. No scenario claims through this code; `claim.test.ts` does.

```bash
git add packages/client e2e/test/claim.test.ts
git commit -m "Find the ended sessions of a wallet, and plan the claim of what waits"
```

---

### Task 3: `stint claim`

**Files:**
- Create: `packages/client/src/command.ts`, `packages/client/src/claim-command.ts`
- Modify: `packages/client/src/{cli,allowance-command}.ts`
- Test: `packages/client/test/claim-command.test.ts`, `packages/client/test/keyfile.ts` (new);
  `packages/client/test/allowance-command.test.ts`

**Interfaces:**
- Consumes: `findWaitingSessions`, `planClaim` (Task 2).
- Produces: `runClaimCommand(argv: readonly string[], deps: CommandDeps): Promise<number>`, the exit code: 2 for a wrong
  usage, 1 when a claim failed, 0 otherwise. From `command.ts`: `CommandDeps`, `DEVNET_GENESIS_HASH`, `readKeypair`,
  `describeFailure`.

- [ ] **Step 1: Write the failing tests**

Create `packages/client/test/keyfile.ts`:

```ts
import { createKeyPairSignerFromPrivateKeyBytes, getAddressEncoder, type Address } from "@solana/kit";

/** A keypair file's contents, as the Solana CLI writes it, and its address. */
export async function keyFile(): Promise<{ readonly json: string; readonly address: Address }> {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  return { json: JSON.stringify([...seed, ...getAddressEncoder().encode(signer.address)]), address: signer.address };
}
```

Create `packages/client/test/claim-command.test.ts`:

```ts
import { AccountState } from "@solana-program/token";
import { generateKeyPairSigner, unixTimestamp, type Address, type Instruction, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { SYSVAR_CLOCK_ADDRESS, getSysvarClockEncoder } from "@solana/sysvars";
import { getSessionDecoder, parseClaimInstruction } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET, associatedTokenAddress } from "@lxfoundry/stint-x402";
import { beforeEach, describe, expect, it } from "vitest";
import { runClaimCommand } from "../src/claim-command.js";
import { accountsRpc } from "./accounts-rpc.js";
import { keyFile } from "./keyfile.js";
import { sessionAccount, tokenAccount } from "./sessions.js";

const ENDED_AT = 1_800_000_000n;
const DAY = 86_400n;
const SYSVAR_OWNER = "Sysvar1111111111111111111111111111111111111" as Address;
const newAddress = async (): Promise<Address> => (await generateKeyPairSigner()).address;

describe("stint claim (spec §9.8)", () => {
  let key: { readonly json: string; readonly address: Address };
  let accounts: Map<Address, { readonly owner: Address; readonly data: Uint8Array }>;
  let sent: (readonly Instruction[])[];
  let printed: string[];
  const run = (args: readonly string[], options: { genesis?: string; rpc?: Rpc<SolanaRpcApi>; send?: () => Promise<string> } = {}) =>
    runClaimCommand(args, {
      rpc: options.rpc ?? accountsRpc(accounts, options.genesis === undefined ? {} : { genesis: options.genesis }),
      readKeyFile: () => key.json,
      send: options.send ?? (async (_, instructions) => (sent.push(instructions), "signature")),
      print: (line) => printed.push(line),
    });
  const output = () => printed.join("\n");
  const setClock = (seconds: bigint) => {
    const data = getSysvarClockEncoder().encode({
      slot: 1n,
      epochStartTimestamp: unixTimestamp(0n),
      epoch: 0n,
      leaderScheduleEpoch: 0n,
      unixTimestamp: unixTimestamp(seconds),
    });
    accounts.set(SYSVAR_CLOCK_ADDRESS, { owner: SYSVAR_OWNER, data: Uint8Array.from(data) });
  };
  const setToken = async (owner: Address, amount = 0n, state = AccountState.Initialized) =>
    void accounts.set(await associatedTokenAddress(owner, USDC_DEVNET.mint), tokenAccount(owner, amount, state));
  /** An ended session that owes 20,000 to the keypair's wallet, whose own account is closed. The seller has been paid. */
  const addWaiting = async (): Promise<Address> => {
    const session = await newAddress();
    const receiver = await newAddress();
    accounts.set(session, await sessionAccount({ authority: await newAddress(), refundOwner: key.address, receiver, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT }));
    await setToken(session, 20_000n);
    await setToken(receiver);
    return session;
  };

  beforeEach(async () => {
    key = await keyFile();
    [accounts, sent, printed] = [new Map(), [], []];
    setClock(ENDED_AT + DAY);
  });

  it("claims each session that owes the keypair's wallet, in a transaction of its own, and says what each paid", async () => {
    const sessions = [await addWaiting(), await addWaiting()];

    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);

    expect(sent.map((instructions) => parseClaimInstruction(instructions.at(-1) as never).accounts.session.address).sort()).toEqual([...sessions].sort());
    for (const instructions of sent) expect(instructions).toHaveLength(2); // the account is recreated first
    for (const session of sessions) {
      expect(printed).toContain(`claimed: session ${session}: 20000 base units to the buyer; nothing waits any more, and the session's accounts are closed`);
    }
  });

  it("only prints with --list: whose share, how much, why it waits and until when", async () => {
    const session = await addWaiting();

    expect(await run(["--keypair", "/k/buyer.json", "--list"])).toBe(0);

    expect(sent).toEqual([]);
    expect(printed[0]).toBe(`waiting: session ${session}`);
    expect(printed[1]).toMatch(new RegExp(`20000 base units for the buyer ${key.address}: its account \\S+ is closed, and can be created again at any time; from 2027-02-14T08:00:00.000Z the seller can claim them`));
  });

  it("sends nothing while nothing can be paid, and says why: the wallet's account is frozen, then the vault", async () => {
    const session = await addWaiting();
    await setToken(key.address, 0n, AccountState.Frozen);

    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(output()).toMatch(/is frozen, and only the token's issuer can thaw it; from 2028-01-15T08:00:00.000Z the seller can claim them/);

    await setToken(session, 20_000n, AccountState.Frozen);
    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(output()).toMatch(/the session's vault is frozen.*its account \S+ is frozen.*from 2028-01-15T08:00:00.000Z the seller can claim them, once the vault is thawed/);
    expect(sent).toEqual([]);
  });

  it("creates the wallet's closed account while the vault is frozen, and says that nothing is paid yet", async () => {
    const session = await addWaiting();
    await setToken(session, 20_000n, AccountState.Frozen);

    expect(await run(["--keypair", "/k/buyer.json", "--list"])).toBe(0);
    expect(output()).toMatch(/vault is frozen.*is closed, and can be created again at any time; from 2027-02-14T08:00:00.000Z the seller can claim them, once the vault is thawed/);
    expect(sent).toEqual([]);

    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(1);
    expect(output()).toMatch(/created: the wallet's token account, for session \S+\. The session's vault is frozen/);
    expect(output()).not.toContain("claimed:");
  });

  it("sends no claim that would pay the wallet's share to the other party, by the chain's clock, and says what can be done", async () => {
    const session = await addWaiting();
    await setToken(key.address, 0n, AccountState.Frozen);
    setClock(ENDED_AT + 366n * DAY); // a moment this machine's clock has not reached

    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(sent).toEqual([]);
    expect(printed[0]).toBe(`waiting: session ${session}`);
    expect(output()).toMatch(/the seller can claim them since 2028-01-15T08:00:00.000Z/);
    expect(output()).toMatch(/a claim sent now could pay the buyer's share to the seller: this command does not send it/);
    expect(output()).toMatch(/not replaced: it is empty, so --replace-frozen can close it and create it again/);

    expect(await run(["--keypair", "/k/buyer.json", "--replace-frozen"])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(output()).toContain("20000 base units to the buyer");
  });

  it("names the other party's account when that is what blocks a share past its deadline, and the --wallet that frees it", async () => {
    const [session, buyer, seller] = [await newAddress(), await newAddress(), await newAddress()];
    accounts.set(session, await sessionAccount({ authority: await newAddress(), refundOwner: buyer, receiver: seller, rentPayer: key.address, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT }));
    await setToken(session, 20_000n);
    await setToken(buyer, 7n, AccountState.Frozen);
    const sellerAccount = await associatedTokenAddress(seller, USDC_DEVNET.mint);

    // Before the deadline, the seller's account has no part in it.
    expect(await run(["--keypair", "/k/operator.json"])).toBe(0);
    expect(output()).not.toContain(sellerAccount);

    setClock(ENDED_AT + 366n * DAY);
    expect(await run(["--keypair", "/k/operator.json"])).toBe(0);
    expect(sent).toEqual([]);
    expect(output()).toContain(`the seller can claim them since 2028-01-15T08:00:00.000Z, but its account ${sellerAccount} is closed: --wallet ${seller} creates it again and claims`);

    expect(await run(["--keypair", "/k/operator.json", "--wallet", seller])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(output()).toContain("20000 base units to the seller");

    await setToken(seller, 0n, AccountState.Frozen);
    expect(await run(["--keypair", "/k/operator.json"])).toBe(0);
    expect(printed.at(-1)).toContain(`but its account ${sellerAccount} is frozen too`);
    expect(printed.at(-1)).not.toContain("--wallet");
  });

  it("does not tell the owner of a blocked share how to free it for the other party, and does not do it with that owner's keypair", async () => {
    const session = await addWaiting();
    const { receiver } = getSessionDecoder().decode(accounts.get(session)!.data);
    const sellerAccount = await associatedTokenAddress(receiver, USDC_DEVNET.mint);
    accounts.delete(sellerAccount);
    await setToken(key.address, 7n, AccountState.Frozen);
    setClock(ENDED_AT + 366n * DAY);

    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(output()).toContain(`but its account ${sellerAccount} is closed: if anyone creates it again, they can be paid to the seller`);
    expect(output()).not.toContain("--wallet");

    expect(await run(["--keypair", "/k/buyer.json", "--wallet", receiver])).toBe(0);
    expect(sent).toEqual([]);
    expect(output()).toContain("a claim sent now could pay the buyer's share to the seller: this command does not send it");

    const owner = key.address;
    key = await keyFile(); // another keypair, which claims for the buyer
    expect(await run(["--keypair", "/k/payer.json", "--wallet", owner])).toBe(0);
    expect(sent).toEqual([]);
    expect(output()).not.toContain("--wallet");
  });

  it("reads the chain's clock again for each session, and sends no claim once the wallet's deadline has come", async () => {
    const receiver = await newAddress();
    for (const session of [await newAddress(), await newAddress()]) {
      accounts.set(session, await sessionAccount({ authority: await newAddress(), refundOwner: key.address, receiver, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT, receiverWaiting: 10_000n }));
      await setToken(session, 30_000n);
    }
    await setToken(receiver);
    await setToken(key.address, 7n, AccountState.Frozen);
    setClock(ENDED_AT + 365n * DAY - 3_600n);
    let sends = 0;
    const send = async () => {
      sends += 1;
      setClock(ENDED_AT + 365n * DAY);
      return "signature";
    };

    expect(await run(["--keypair", "/k/buyer.json"], { send })).toBe(0);
    expect(sends).toBe(1);
    expect(output()).toMatch(/10000 base units to the seller[\s\S]*waiting: session[\s\S]*this command does not send it/);
  });

  it("says why the frozen account is not replaced also when the claim pays the other party its own share", async () => {
    const session = await newAddress();
    const receiver = await newAddress();
    accounts.set(session, await sessionAccount({ authority: await newAddress(), refundOwner: key.address, receiver, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT, receiverWaiting: 10_000n }));
    await setToken(session, 30_000n);
    await setToken(receiver);
    await setToken(key.address, 5n, AccountState.Frozen);

    expect(await run(["--keypair", "/k/buyer.json", "--replace-frozen"])).toBe(0);
    expect(output()).toMatch(/10000 base units to the seller[\s\S]*not replaced: it holds 5 base units/);
  });

  it("says that nothing waits any more after a claim that reported an error, and not that the wallet was paid", async () => {
    const session = await addWaiting();
    const send = async () => {
      accounts.delete(session);
      throw new Error("the confirmation timed out");
    };

    expect(await run(["--keypair", "/k/buyer.json"], { send })).toBe(0);
    expect(printed.slice(0, 2)).toEqual([
      `nothing waits any more in session ${session}: the claim reported an error, but it landed, or another one did`,
      "Check that the share arrived: past its deadline, another claim can have paid it to the other party",
    ]);
  });

  it("says which share no longer waits after a claim that reported an error, when the other one still does", async () => {
    const session = await newAddress();
    const receiver = await newAddress();
    const fields = { authority: await newAddress(), refundOwner: key.address, receiver, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT, receiverWaiting: 10_000n };
    accounts.set(session, await sessionAccount(fields));
    await setToken(session, 30_000n);
    await setToken(receiver, 0n, AccountState.Frozen);
    const send = async () => {
      await setToken(session, 10_000n); // the buyer has been paid
      throw new Error("the confirmation timed out");
    };

    expect(await run(["--keypair", "/k/buyer.json"], { send })).toBe(0);
    expect(printed[0]).toBe(`the buyer's share no longer waits in session ${session}: the claim reported an error, but it landed, or another one did`);
    expect(output()).toContain("Check that the share arrived");
  });

  it("fails with the claim's own error when another claim paid one share only, and the one it would have paid still waits", async () => {
    const session = await newAddress();
    const buyer = await newAddress();
    const fields = { authority: await newAddress(), refundOwner: buyer, receiver: key.address, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT, receiverWaiting: 10_000n };
    accounts.set(session, await sessionAccount(fields));
    await setToken(session, 30_000n);
    await setToken(buyer); // the seller's own account, the wallet's, is closed
    const send = async () => {
      await setToken(session, 10_000n); // somebody else's claim has paid the buyer
      throw new Error("insufficient funds for rent");
    };

    expect(await run(["--keypair", "/k/seller.json"], { send })).toBe(1);
    expect(printed).toEqual([`the buyer's share no longer waits in session ${session}: another claim paid it`, `session ${session}:`, expect.stringContaining("insufficient funds for rent")]);
  });

  it("warns that an account it created again no longer funds an allowance, and only then", async () => {
    await addWaiting();
    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(output()).toMatch(/has no delegate: if it funds agents' allowances, run `stint allowance revoke` for each of them, the last with --close-authority, then grant them again/);

    printed = [];
    await setToken(key.address); // the account is there: the claim creates none
    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(output()).toContain("claimed: ");
    expect(output()).not.toContain("delegate");
  });

  it("lists for a wallet without its keypair, and sends nothing for one", async () => {
    const session = await addWaiting();
    const wallet = key.address;
    key = { json: "not a key", address: wallet };

    expect(await run(["--list", "--wallet", wallet])).toBe(0);
    expect(printed[0]).toBe(`waiting: session ${session}`);

    expect(await run(["--wallet", wallet])).toBe(2);
    expect(await run(["--list"])).toBe(2);
    expect(output()).toMatch(/--keypair is required, except for --list with --wallet/);
    expect(sent).toEqual([]);
  });

  it("says when --session names an account that is not a session", async () => {
    await setToken(key.address);
    const account = await associatedTokenAddress(key.address, USDC_DEVNET.mint);
    expect(await run(["--keypair", "/k/buyer.json", "--session", account])).toBe(1);
    expect(output()).toContain(`${account} is not a session`);
  });

  it("replaces the keypair's empty frozen account only with --replace-frozen, in the claim's transaction", async () => {
    await addWaiting();
    await setToken(key.address, 0n, AccountState.Frozen);

    expect(await run(["--keypair", "/k/buyer.json", "--replace-frozen"])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(3);

    await setToken(key.address, 5n, AccountState.Frozen);
    expect(await run(["--keypair", "/k/buyer.json", "--replace-frozen"])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(output()).toMatch(/the wallet's frozen account is not replaced: it holds 5 base units/);
  });

  it("claims for the wallet named by --wallet, the keypair paying", async () => {
    const session = await addWaiting();
    const owner = key.address;
    key = await keyFile();

    expect(await run(["--keypair", "/k/operator.json"])).toBe(0);
    expect(printed).toEqual([`nothing waits for ${key.address}`]);

    expect(await run(["--keypair", "/k/operator.json", "--wallet", owner])).toBe(0);
    expect(parseClaimInstruction(sent[0]!.at(-1) as never).accounts.session.address).toBe(session);
  });

  it("takes --session without listing the program's accounts, and says what to do when the node refuses to list them", async () => {
    const session = await addWaiting();
    const base = accountsRpc(accounts);
    const rpc = {
      ...base,
      getProgramAccounts: () => ({
        send: async () => {
          throw new Error("HTTP error (403) from https://node.example/?api-key=SECRET");
        },
      }),
    } as unknown as Rpc<SolanaRpcApi>;

    expect(await run(["--keypair", "/k/buyer.json"], { rpc })).toBe(1);
    expect(output()).toMatch(/give --session, or a node that lists them/);
    expect(output()).not.toContain("SECRET");
    expect(sent).toEqual([]);

    expect(await run(["--keypair", "/k/buyer.json", "--session", session], { rpc })).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("says when the session named by --session has nothing waiting", async () => {
    const session = await newAddress();
    expect(await run(["--keypair", "/k/buyer.json", "--session", session])).toBe(0);
    expect(output()).toContain(`nothing waits in session ${session}`);
  });

  it("goes on past a claim that fails, reports it without the node's URL, and exits 1", async () => {
    await addWaiting();
    await addWaiting();
    let sends = 0;
    const send = async () => {
      if (sends++ === 0) throw new Error("request to https://node.example/?api-key=SECRET failed");
      return "signature";
    };

    expect(await run(["--keypair", "/k/buyer.json"], { send })).toBe(1);

    expect(sends).toBe(2);
    expect(printed.filter((line) => line.startsWith("claimed: "))).toHaveLength(1);
    expect(output()).toContain("request to https://node.example");
    expect(output()).not.toContain("SECRET");
  });

  it("reports a node that fails without its URL, and exits 1", async () => {
    const rpc = {
      ...accountsRpc(accounts),
      getGenesisHash: () => ({
        send: async () => {
          throw new Error("HTTP error (500) from https://node.example/?api-key=SECRET");
        },
      }),
    } as unknown as Rpc<SolanaRpcApi>;

    expect(await run(["--keypair", "/k/buyer.json"], { rpc })).toBe(1);
    expect(output()).toContain("HTTP error (500) from https://node.example");
    expect(output()).not.toContain("SECRET");
  });

  it("refuses any network but devnet, and arguments it cannot use, before reading the key", async () => {
    await addWaiting();
    expect(await run(["--keypair", "/k/buyer.json"], { genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" })).toBe(1);
    expect(output()).toMatch(/not devnet's/);
    expect(await run(["--wallet", "nope"])).toBe(2);
    expect(output()).toMatch(/--keypair is required/);
    expect(output()).toMatch(/--wallet must be an address/);
    expect(await run(["--force"])).toBe(2);
    expect(sent).toEqual([]);
  });
});
```

In `packages/client/test/allowance-command.test.ts`:

```diff
--- a/packages/client/test/allowance-command.test.ts
+++ b/packages/client/test/allowance-command.test.ts
@@ -1,7 +1,5 @@
 import {
-  createKeyPairSignerFromPrivateKeyBytes,
   generateKeyPairSigner,
-  getAddressEncoder,
   getBase58Decoder,
   getSolanaErrorFromJsonRpcError,
   type Address,
@@ -19,18 +17,16 @@ import {
 } from "@lxfoundry/stint-subscriptions-client";
 import { CloseKind, EVENT_IX_TAG, STINT_PROGRAM_ADDRESS, getClosedEventEncoder, parseCloseInstruction } from "@lxfoundry/stint-program-client";
 import { USDC_DEVNET } from "@lxfoundry/stint-x402";
-import { DEVNET_GENESIS_HASH, runAllowanceCommand } from "../src/allowance-command.js";
+import { runAllowanceCommand } from "../src/allowance-command.js";
+import { DEVNET_GENESIS_HASH } from "../src/command.js";
 import { accountsRpc } from "./accounts-rpc.js";
+import { keyFile } from "./keyfile.js";
 import { sessionAccount } from "./sessions.js";
 
 /** An expiry the command accepts whenever the test runs: it refuses one in the past. */
 const inAYear = (): string => new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
 
-async function ownerFile(): Promise<{ readonly json: string; readonly address: string }> {
-  const seed = crypto.getRandomValues(new Uint8Array(32));
-  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
-  return { json: JSON.stringify([...seed, ...getAddressEncoder().encode(signer.address)]), address: signer.address };
-}
+const ownerFile = keyFile;
 
 function harness(genesis = DEVNET_GENESIS_HASH, accounts: ReadonlyMap<Address, { readonly owner: Address; readonly data: Uint8Array }> = new Map()) {
   const sent: Instruction[][] = [];
@@ -241,7 +237,7 @@ describe("stint allowance (spec §10.1)", () => {
         owed: 8_000n,
         refunded: 0n,
         redirected: 0n,
-        closedBy: owner.address as Address,
+        closedBy: owner.address,
         paidUntil: 1_800_000_030n,
         at,
         receiverWaiting: 8_000n,
@@ -262,7 +258,7 @@ describe("stint allowance (spec §10.1)", () => {
       });
       expect(code).toBe(0);
       expect(h.printed).toContain(
-        `22000 base units could not be refunded, because a token account is closed or frozen: they wait for a claim, and the seller may be able to claim them ${from}`,
+        `22000 base units could not be refunded, because a token account is closed or frozen. Run \`stint claim\`: it says which, and pays them or keeps them yours if it can. The seller may be able to claim them ${from}`,
       );
       expect(h.printed).toContain("8000 base units wait for the seller, because a token account is closed or frozen");
     });
@@ -312,7 +308,7 @@ describe("stint allowance (spec §10.1)", () => {
       const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", gone], h.deps(owner.json));
       expect(code).toBe(0);
       expect(h.sent).toHaveLength(0);
-      expect(h.printed).toContain(`already closed: session ${gone}`);
+      expect(h.printed).toContain(`already closed: session ${gone}. If a refund is missing, \`stint claim --list\` shows whether it waits`);
     });
 
     it("reports a session that is gone after a failed send as closed, without saying who closed it", async () => {
```

- [ ] **Step 2: Run them to verify they fail**

Run: `pnpm --filter @lxfoundry/stint-client test`

Expected: FAIL, `claim-command.test.ts` and `allowance-command.test.ts` cannot load: `../src/command.js` and
`../src/claim-command.js` do not exist.

- [ ] **Step 3: Move what the two commands share**

Create `packages/client/src/command.ts`:

```ts
import type { Instruction, KeyPairSigner, Rpc, SolanaRpcApi, TransactionSigner } from "@solana/kit";
import { parseKeyFile } from "./keypair.js";

/** Devnet's genesis hash: the command sends nothing to any other network. */
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

export interface CommandDeps {
  readonly rpc: Rpc<SolanaRpcApi>;
  readKeyFile(path: string): string;
  /** Sends `instructions` in one transaction whose fee `payer` pays, and returns its signature once `confirmed`. */
  send(payer: TransactionSigner, instructions: readonly Instruction[]): Promise<string>;
  print(line: string): void;
}

/** The signer of the `--keypair` file. Throws an error that quotes nothing of the file. */
export async function readKeypair(deps: CommandDeps, path: string): Promise<KeyPairSigner> {
  try {
    return await parseKeyFile(deps.readKeyFile(path));
  } catch {
    // Nothing is taken from the error: a parser's message quotes the start of the text it was given.
    throw new Error(`--keypair ${path}: the file cannot be read, or does not hold a keypair as a JSON array of 64 bytes`);
  }
}

/** The most causes followed: a chain is short, and the bound keeps a cycle from running for ever. */
const MAX_CAUSES = 8;

/**
 * Why a call failed, a line each: the error's message, then the message of each cause in turn, then the logs of a
 * simulation. Kit reports a refused transaction as "Transaction simulation failed", and keeps the program's error in
 * the cause and the program's logs in the context.
 */
export function describeFailure(error: unknown): string[] {
  const lines: string[] = [];
  const logs: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSES; depth++) {
    const prefix = depth === 0 ? "" : "caused by: ";
    if (current instanceof Error) {
      lines.push(`${prefix}${current.message}`);
      const found = (current as { context?: { logs?: unknown } }).context?.logs;
      if (Array.isArray(found)) logs.push(...found.filter((line): line is string => typeof line === "string"));
      current = current.cause;
    } else {
      if (depth === 0 || typeof current === "string") lines.push(`${prefix}${String(current)}`);
      break;
    }
  }
  return logs.length === 0 ? lines : [...lines, "logs:", ...logs.map((line) => `  ${line}`)];
}
```

`stint allowance close` says what its close left waiting since part 2. From now on it also says how to collect it. In
`packages/client/src/allowance-command.ts`:

```diff
--- a/packages/client/src/allowance-command.ts
+++ b/packages/client/src/allowance-command.ts
@@ -2,11 +2,9 @@ import { parseArgs } from "node:util";
 import {
   isAddress,
   type Address,
-  type Instruction,
   type KeyPairSigner,
   type Rpc,
   type SolanaRpcApi,
-  type TransactionSigner,
 } from "@solana/kit";
 import {
   allowanceAccounts,
@@ -17,20 +15,9 @@ import {
 import type { ClosedEvent } from "@lxfoundry/stint-program-client";
 import { USDC_DEVNET, fetchClosedEvent, findClose, redactUrls, waitingOf } from "@lxfoundry/stint-x402";
 import { readAllowance } from "./allowance.js";
-import { parseKeyFile } from "./keypair.js";
+import { DEVNET_GENESIS_HASH, describeFailure, readKeypair, type CommandDeps } from "./command.js";
 import { OwnerCloseError, findOwnerSessions, isSessionOver, ownerCloseInstruction } from "./owner-close.js";
 
-/** Devnet's genesis hash: the command sends nothing to any other network. */
-export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
-
-export interface CommandDeps {
-  readonly rpc: Rpc<SolanaRpcApi>;
-  readKeyFile(path: string): string;
-  /** Sends `instructions` in one transaction whose fee `payer` pays, and returns its signature once `confirmed`. */
-  send(payer: TransactionSigner, instructions: readonly Instruction[]): Promise<string>;
-  print(line: string): void;
-}
-
 const USAGE = [
   "stint allowance grant  --keypair <owner keypair file> --agent <address> --per-period <base units> --period <seconds> --expires <ISO 8601 date> [--nonce <n>]",
   "stint allowance revoke --keypair <owner keypair file> --agent <address> [--nonce <n>] [--close-authority]",
@@ -43,42 +30,6 @@ const USAGE = [
 /** The longest period the program accepts: a year (its `MAX_DELEGATION_PERIOD_SECS`). */
 const MAX_PERIOD_SECONDS = 31_536_000n;
 
-async function readKeypair(deps: CommandDeps, path: string): Promise<KeyPairSigner> {
-  try {
-    return await parseKeyFile(deps.readKeyFile(path));
-  } catch {
-    // Nothing is taken from the error: a parser's message quotes the start of the text it was given.
-    throw new Error(`--keypair ${path}: the file cannot be read, or does not hold a keypair as a JSON array of 64 bytes`);
-  }
-}
-
-/** The most causes followed: a chain is short, and the bound keeps a cycle from running for ever. */
-const MAX_CAUSES = 8;
-
-/**
- * Why a call failed, a line each: the error's message, then the message of each cause in turn, then the logs of a
- * simulation. Kit reports a refused transaction as "Transaction simulation failed", and keeps the program's error in
- * the cause and the program's logs in the context.
- */
-function describeFailure(error: unknown): string[] {
-  const lines: string[] = [];
-  const logs: string[] = [];
-  let current: unknown = error;
-  for (let depth = 0; depth <= MAX_CAUSES; depth++) {
-    const prefix = depth === 0 ? "" : "caused by: ";
-    if (current instanceof Error) {
-      lines.push(`${prefix}${current.message}`);
-      const found = (current as { context?: { logs?: unknown } }).context?.logs;
-      if (Array.isArray(found)) logs.push(...found.filter((line): line is string => typeof line === "string"));
-      current = current.cause;
-    } else {
-      if (depth === 0 || typeof current === "string") lines.push(`${prefix}${String(current)}`);
-      break;
-    }
-  }
-  return logs.length === 0 ? lines : [...lines, "logs:", ...logs.map((line) => `  ${line}`)];
-}
-
 /**
  * `stint allowance grant | revoke | status | close` (spec §10.1). Devnet only: it checks the node's genesis hash before it sends
  * anything. The owner signs and pays the fee and the rent of the grant's accounts. Returns the exit code; problems are
@@ -211,7 +162,10 @@ async function closedMeanwhile(rpc: Rpc<SolanaRpcApi>, session: Address): Promis
   }
 }
 
-/** Says what a close left waiting, if anything (spec §4.3). A read that fails says nothing: the close has landed. */
+/**
+ * Says what a close left waiting, if anything (spec §4.3). A read that fails says nothing: the close has landed, and
+ * `stint claim --list` finds the share.
+ */
 async function printWaiting(deps: CommandDeps, close: Promise<ClosedEvent | undefined>): Promise<void> {
   const event = await close.catch(() => undefined);
   const waiting = event && waitingOf(event);
@@ -219,7 +173,7 @@ async function printWaiting(deps: CommandDeps, close: Promise<ClosedEvent | unde
   if (waiting.refund !== "0") {
     // What a session that ended at or after `paid_until` leaves has no deadline.
     const from = event.at < event.paidUntil ? `from ${new Date(waiting.until * 1000).toISOString()} on` : "at any time";
-    deps.print(`${waiting.refund} base units could not be refunded, because a token account is closed or frozen: they wait for a claim, and the seller may be able to claim them ${from}`);
+    deps.print(`${waiting.refund} base units could not be refunded, because a token account is closed or frozen. Run \`stint claim\`: it says which, and pays them or keeps them yours if it can. The seller may be able to claim them ${from}`);
   }
   if (waiting.receiver !== "0") deps.print(`${waiting.receiver} base units wait for the seller, because a token account is closed or frozen`);
 }
@@ -260,7 +214,7 @@ async function closeSessions(deps: CommandDeps, owner: KeyPairSigner, agent: Add
     } catch (error) {
       // Another close came first (the gate's, the sweeper's or the agent's): nothing is left to do.
       if (error instanceof OwnerCloseError && error.reason === "closed") {
-        deps.print(`already closed: session ${target}`);
+        deps.print(`already closed: session ${target}. If a refund is missing, \`stint claim --list\` shows whether it waits`);
         continue;
       }
       // The close reported an error and the session is over: this run's own transaction may have landed (a confirmation
```

- [ ] **Step 4: The command**

Create `packages/client/src/claim-command.ts`:

```ts
import { parseArgs } from "node:util";
import { fetchSysvarClock } from "@solana/sysvars";
import { createNoopSigner, isAddress, type Address } from "@solana/kit";
import { redactUrls } from "@lxfoundry/stint-x402";
import { findWaitingSessions, planClaim, type ClaimPlan, type Party, type WaitingShare } from "./claim.js";
import { DEVNET_GENESIS_HASH, describeFailure, readKeypair, type CommandDeps } from "./command.js";

const USAGE = [
  "stint claim --keypair <keypair file> [--wallet <address>] [--session <address>] [--list] [--replace-frozen]",
  "Pays what a closed session still owes, because a token account was closed or frozen. The keypair pays the fee, and the deposit of an account created again.",
  "--wallet: the buyer, the seller or the rent payer to claim for; by default the keypair's own address.",
  "--list: prints what waits, and sends nothing. With --wallet, it needs no --keypair.",
  "--replace-frozen: closes the keypair's own frozen account, which must be empty, and creates it again, in the claim's transaction.",
  "The node is STINT_RPC_URL, an http or https URL.",
  "Give the keypair file's absolute path: the command runs in packages/client.",
].join("\n");

const isoDate = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();

const otherParty = (party: Party): Party => (party === "buyer" ? "seller" : "buyer");

/**
 * One line for a share that waits: whose, how much, why, and until when. Past its deadline, also what keeps the other party
 * from being paid it: that party may be owed nothing, and so have no line of its own. `mine`: the share is the wallet's or the
 * payer's, who is told what it risks, not how to free it for the other party.
 */
function describeShare(share: WaitingShare, { vaultFrozen, accounts }: ClaimPlan, now: bigint, mine: boolean): string {
  const why: string[] = [];
  if (vaultFrozen) why.push("the session's vault is frozen, and only the token's issuer can thaw it");
  if (share.state === "usable") {
    if (!vaultFrozen) why.push(`its account ${share.account} can receive them`);
  } else {
    const other = otherParty(share.party);
    const what = share.state === "closed" ? "is closed, and can be created again at any time" : "is frozen, and only the token's issuer can thaw it";
    // The deadline runs while the vault is frozen, though no claim can pay anyone until it is thawed.
    const thawed = vaultFrozen ? ", once the vault is thawed" : "";
    const until = share.deadline! > now ? `from ${isoDate(share.deadline!)} the ${other} can claim them${thawed}` : `the ${other} can claim them since ${isoDate(share.deadline!)}${thawed}`;
    const { owner, account, state } = accounts[other];
    const blocked =
      share.deadline! > now || state === "usable"
        ? ""
        : state === "frozen"
          ? `, but its account ${account} is frozen too`
          : mine
            ? `, but its account ${account} is closed: if anyone creates it again, they can be paid to the ${other}`
            : `, but its account ${account} is closed: ${vaultFrozen ? "once the vault is thawed, " : ""}--wallet ${owner} creates it again and claims`;
    why.push(`its account ${share.account} ${what}`, `${until}${blocked}`);
  }
  return `  ${share.amount} base units for the ${share.party} ${share.owner}: ${why.join("; ")}`;
}

function describePaid({ payouts }: ClaimPlan): string {
  const toBuyer = payouts.refunded + payouts.returned;
  const toSeller = payouts.amount + payouts.redirected;
  const paid = [...(toBuyer > 0n ? [`${toBuyer} base units to the buyer`] : []), ...(toSeller > 0n ? [`${toSeller} base units to the seller`] : [])];
  return `${paid.length === 0 ? "nothing" : paid.join(", ")}${payouts.finished ? "; nothing waits any more, and the session's accounts are closed" : ""}`;
}

/**
 * `stint claim` (spec §9.8): collects what waits in the ended sessions of a wallet. Devnet only, as `stint allowance`:
 * it checks the node's genesis hash before it sends anything. It never sends a claim that could pay the share of the
 * wallet, or of the keypair, to the other party. Each session is a transaction of its own; one that fails is
 * reported, and the others still go. Returns the exit code: 1 when a claim failed, 0 otherwise.
 */
export async function runClaimCommand(argv: readonly string[], deps: CommandDeps): Promise<number> {
  let values: { keypair?: string; wallet?: string; session?: string; list?: boolean; "replace-frozen"?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        keypair: { type: "string" },
        wallet: { type: "string" },
        session: { type: "string" },
        list: { type: "boolean" },
        "replace-frozen": { type: "boolean" },
      },
      strict: true,
    }));
  } catch (error) {
    deps.print(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const problems: string[] = [];
  // A list signs nothing, so the address alone is enough for it.
  if (values.keypair === undefined && !(values.list && values.wallet !== undefined)) problems.push("--keypair is required, except for --list with --wallet");
  for (const name of ["wallet", "session"] as const) {
    if (values[name] !== undefined && !isAddress(values[name])) problems.push(`--${name} must be an address`);
  }
  if (problems.length > 0) {
    deps.print(`${problems.join("\n")}\n${USAGE}`);
    return 2;
  }
  try {
    const genesis = await deps.rpc.getGenesisHash().send();
    if (genesis !== DEVNET_GENESIS_HASH) {
      deps.print(`The node reports genesis hash ${genesis}, which is not devnet's: nothing is sent`);
      return 1;
    }
    const payer = values.keypair === undefined ? createNoopSigner(values.wallet as Address) : await readKeypair(deps, values.keypair);
    const wallet = (values.wallet as Address | undefined) ?? payer.address;
    let sessions: Address[];
    if (values.session !== undefined) {
      sessions = [values.session as Address];
    } else {
      try {
        sessions = await findWaitingSessions(deps.rpc, wallet);
      } catch (error) {
        for (const line of describeFailure(error)) deps.print(redactUrls(line));
        deps.print("The node did not list the program's accounts, which some providers' free tiers refuse: give --session, or a node that lists them");
        return 1;
      }
    }
    if (sessions.length === 0) {
      deps.print(`nothing waits for ${wallet}`);
      return 0;
    }
    const printNotReplaced = ({ notReplaced }: ClaimPlan) => {
      if (notReplaced !== undefined) deps.print(`  the wallet's frozen account is not replaced: ${notReplaced}`);
    };
    const printDelegateGone = () =>
      deps.print("An account created again has no delegate: if it funds agents' allowances, run `stint allowance revoke` for each of them, the last with --close-authority, then grant them again");
    let failed = 0;
    for (const session of sessions) {
      try {
        // The chain's clock decides the deadlines, not this machine's. Read for each session: the claims before it take time.
        const { unixTimestamp: now } = await fetchSysvarClock(deps.rpc, { commitment: "confirmed" });
        const plan = await planClaim(deps.rpc, { session, payer, wallet, now, replaceFrozen: values["replace-frozen"] ?? false });
        if (!plan) {
          deps.print(`nothing waits in session ${session}: it is still running, everything has been paid, or no session was ever at this address`);
          continue;
        }
        if (values.list || plan.instructions.length === 0) {
          deps.print(`waiting: session ${session}`);
          for (const share of plan.shares) deps.print(describeShare(share, plan, now, share.owner === wallet || share.owner === payer.address));
          if (plan.forfeits !== undefined) {
            const what = plan.vaultFrozen ? "creating the account again" : "a claim sent now";
            deps.print(`  ${what} could pay the ${plan.forfeits}'s share to the ${otherParty(plan.forfeits)}: this command does not send it`);
          }
          printNotReplaced(plan);
          continue;
        }
        let signature: string;
        try {
          signature = await deps.send(payer, plan.instructions);
        } catch (error) {
          // A claim can land without its confirmation being seen, and anyone can send one.
          const waited = plan.shares.map(({ party }) => party);
          const left = await planClaim(deps.rpc, { session, payer, wallet, now }).then((after) => after?.shares.map(({ party }) => party) ?? [], () => waited);
          const gone = waited.filter((party) => !left.includes(party));
          if (gone.length === 0 && left.length > 0) throw error;
          const { amount, returned, refunded, redirected } = plan.payouts;
          const pays = { buyer: refunded + redirected > 0n, seller: amount + returned > 0n };
          // A claim pays every share it can at once: with one of them still waiting, this one did not land.
          if (left.some((party) => plan.vaultFrozen || pays[party])) {
            deps.print(`the ${gone.join("'s share and the ")}'s share no longer waits in session ${session}: another claim paid it`);
            throw error;
          }
          // Not "claimed": past the deadline, another claim can have paid the wallet's share to the other party.
          const what = left.length === 0 ? "nothing waits any more" : `the ${gone.join("'s share and the ")}'s share no longer waits`;
          deps.print(`${what} in session ${session}: the claim reported an error, but it landed, or another one did`);
          deps.print("Check that the share arrived: past its deadline, another claim can have paid it to the other party");
          if (plan.instructions.length > 1) printDelegateGone();
          continue;
        }
        if (plan.vaultFrozen) {
          deps.print(`created: the wallet's token account, for session ${session}. The session's vault is frozen: claim again once the token's issuer has thawed it`);
          deps.print("Keep the account open: while it can receive, the other party cannot be paid the share");
          printDelegateGone();
        } else {
          deps.print(`claimed: session ${session}: ${describePaid(plan)}`);
          printNotReplaced(plan);
          if (plan.instructions.length > 1) printDelegateGone();
        }
        deps.print(`transaction ${signature}`);
      } catch (error) {
        failed += 1;
        for (const line of [`session ${session}:`, ...describeFailure(error)]) deps.print(redactUrls(line));
      }
    }
    return failed === 0 ? 0 : 1;
  } catch (error) {
    // A node's error can quote its URL, which may carry an API key: every URL is reduced to its scheme and host.
    for (const line of describeFailure(error)) deps.print(redactUrls(line));
    return 1;
  }
}
```

In `packages/client/src/cli.ts`:

```diff
--- a/packages/client/src/cli.ts
+++ b/packages/client/src/cli.ts
@@ -1,11 +1,13 @@
 import { readFileSync } from "node:fs";
 import { runAllowanceCommand } from "./allowance-command.js";
+import { runClaimCommand } from "./claim-command.js";
 import { createNodeRpc, hideNodeUrl, isNodeUrl } from "./node.js";
 import { sendInstructions } from "./send.js";
 
 const [command, ...rest] = process.argv.slice(2);
-if (command !== "allowance") {
-  console.error("Usage: stint allowance grant | revoke | status | close …");
+const run = command === "allowance" ? runAllowanceCommand : command === "claim" ? runClaimCommand : undefined;
+if (!run) {
+  console.error("Usage: stint allowance grant | revoke | status | close …\n       stint claim …");
   process.exit(2);
 }
 // From the environment, not the command line: an RPC URL may carry an API key, and pnpm echoes the command line.
@@ -17,7 +19,7 @@ if (!isNodeUrl(rpcUrl)) {
 }
 // Its errors carry no part of the URL that may be a key, so neither does anything the command prints.
 const rpc = createNodeRpc(rpcUrl);
-process.exitCode = await runAllowanceCommand(rest, {
+process.exitCode = await run(rest, {
   rpc,
   readKeyFile: (path) => readFileSync(path, "utf8"),
   send: (payer, instructions) => sendInstructions(rpc, payer, instructions),
```

- [ ] **Step 5: Run the tests to verify they pass**

Run the command of Step 2. Expected: PASS, 251 tests.

- [ ] **Step 6: Commit (commit level)**

Run `pnpm typecheck && pnpm test`, then `pnpm e2e:local --only=1,36`. Expected: PASS.

```bash
git add packages/client
git commit -m "Add stint claim, which collects what waits in ended sessions"
```

---

### Task 4: Tell the agent how a refund that waits is collected

**Files:**
- Modify: `packages/client/src/tools.ts`
- Test: `packages/client/test/tools.test.ts`

**Interfaces:**
- Consumes: `CloseOutput.waiting?: WaitingOutput`, with its `note` (part 2).
- Produces: no new type. The note names `stint claim`, and so do the errors for a session that another party closed. The MCP
  server returns both as they are, so it needs no change.

- [ ] **Step 1: Write the failing test**

In `packages/client/test/tools.test.ts`:

```diff
--- a/packages/client/test/tools.test.ts
+++ b/packages/client/test/tools.test.ts
@@ -125,7 +125,7 @@ describe("session tools (spec §9.5)", () => {
     });
   });
 
-  it("tells the agent that its refund waits, who can claim it and until when, and that a seller's share needs nothing from it", async () => {
+  it("tells the agent that its refund waits, how to collect it and until when, and that a seller's share needs nothing from it", async () => {
     const buyer = await generateKeyPairSigner();
     const testGate = (gate = await startTestGate(buyer.address));
     const client = createStintClient({
@@ -144,7 +144,7 @@ describe("session tools (spec §9.5)", () => {
         refund: "22000",
         receiver: "0",
         until: "2027-02-14T08:00:08.000Z",
-        note: expect.stringMatching(/22000 base units could not be refunded[\s\S]*The owner of that account can claim them[\s\S]*The seller may be able to claim them instead from 2027-02-14T08:00:08\.000Z on, or at once if the paid time had run out/),
+        note: expect.stringMatching(/22000 base units could not be refunded[\s\S]*stint claim[\s\S]*The seller may be able to claim them instead from 2027-02-14T08:00:08\.000Z on, or at once if the paid time had run out/),
       },
     });
 
@@ -161,6 +161,20 @@ describe("session tools (spec §9.5)", () => {
     expect(waiting).toEqual({ refund: "22000", receiver: "0", note: expect.stringMatching(/claim them instead, after a time, or at once if/) });
   });
 
+  it.each([
+    ["the gate dropped its connection with 4410", 4410, "The session was closed (4410)"],
+    ["its close finds it closed already", 4503, "The session is already closed"],
+  ])("points to stint claim when another party closed the session: %s", async (_, code, message) => {
+    const session = await connected();
+    gate!.gateDown = true;
+    gate!.sessionOpen = false; // the facilitator's word, when the close gets that far
+    await session.dropWith(code);
+
+    await expect(session.tools.stint_close_session.run({ sessionId: session.sessionId })).rejects.toThrow(
+      `${message}. If a refund is missing, \`stint claim --list\` shows the owner of the account the deposit came from whether it waits`,
+    );
+  });
+
   it("reports the status of an open session, and refuses it once the session is closed", async () => {
     const buyer = await generateKeyPairSigner();
     gate = await startTestGate(buyer.address);
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm --filter @lxfoundry/stint-client test tools`

Expected: FAIL, 3 tests: neither the note nor the errors point to `stint claim`.

- [ ] **Step 3: Implement**

In `packages/client/src/tools.ts`:

```diff
--- a/packages/client/src/tools.ts
+++ b/packages/client/src/tools.ts
@@ -154,14 +154,17 @@ function describeWaiting({ refund, receiver, until }: WaitingShares): WaitingOut
   const date = Number.isNaN(time.getTime()) ? undefined : time.toISOString();
   const note =
     refund > 0n
-      ? `The session is closed, but ${refund} base units could not be refunded: the account the deposit came from, or the session's vault, is closed or frozen. The owner of that account can claim them once it can receive them, and must create it again if it is closed. The seller may be able to claim them instead${date === undefined ? ", after a time" : ` from ${date} on`}, or at once if the paid time had run out when the session closed.`
+      ? `The session is closed, but ${refund} base units could not be refunded: the account the deposit came from, or the session's vault, is closed or frozen. The owner of that account must run \`stint claim\`, which says which it is, and collects them once it can. The seller may be able to claim them instead${date === undefined ? ", after a time" : ` from ${date} on`}, or at once if the paid time had run out when the session closed.`
       : "The session is closed. The seller could not be paid yet, because a token account is closed or frozen: this needs nothing from you.";
   return { refund: refund.toString(), receiver: receiver.toString(), ...(date === undefined ? {} : { until: date }), note };
 }
 
 /** What a close's answer says when it has no amounts. */
 const AMOUNTS_UNKNOWN =
-  "The session is closed, but its amounts could not be read. If a refund was due and does not reach the account the deposit came from, it may be waiting because a token account is closed or frozen: the owner of that account can then claim it.";
+  "The session is closed, but its amounts could not be read. If a refund was due and does not reach the account the deposit came from, it may be waiting because a token account is closed or frozen: the owner of that account then collects it with `stint claim`.";
+
+/** What a tool adds when it can only say that another party closed the session. */
+const REFUND_MAY_WAIT = "If a refund is missing, `stint claim --list` shows the owner of the account the deposit came from whether it waits";
 
 /** The close codes a gate sends only once the session is over on chain (spec §7.4), and what a tool says about each. */
 const ENDED_BY_GATE: ReadonlyMap<number, string> = new Map([
@@ -450,8 +453,10 @@ export function createSessionTools(client: StintClient): SessionTools {
           const state = get(input.sessionId);
           // A close of the buyer's own in flight is answered with its receipt, even when the gate's 4410 arrives before it.
           const ended = state.closing ? undefined : endedByGate(state);
-          if (ended) throw new ToolError(ended);
-          const receipt = await closeSession(state);
+          if (ended) throw new ToolError(`${ended}. ${REFUND_MAY_WAIT}`);
+          const receipt = await closeSession(state).catch((error: unknown) => {
+            throw error instanceof StintError && error.status === 404 ? new ToolError(`${error.message}. ${REFUND_MAY_WAIT}`) : error;
+          });
           return {
             ...(receipt.paid === undefined ? {} : { paid: receipt.paid.toString() }),
             ...(receipt.refunded === undefined ? {} : { refunded: receipt.refunded.toString() }),
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm --filter @lxfoundry/stint-client test`. Expected: PASS, 253 tests.

- [ ] **Step 5: Commit (commit level)**

Run `pnpm typecheck && pnpm test`, then `pnpm e2e:local --only=1,22`. Expected: PASS.

```bash
git add packages/client
git commit -m "Tell the agent how the owner of a refund that waits collects it"
```

---

### Task 5: The docs, and the branch level

**Files:**
- Modify: `README.md`, `docs/plans/README.md`, `docs/specs/waiting-payouts.md`

- [ ] **Step 1: The README**

In `README.md`:

```diff
--- a/README.md
+++ b/README.md
@@ -132,9 +132,10 @@ built.
 
 A close always ends the session, and the charge stops there. If a party's USDC account is closed or frozen at that
 moment, the other party is paid at once, and the first one's share waits in the program: the answer to the close says how
-much, and until when. The program's `claim`, which anyone may send, pays it once the account can receive it. After 30
-days for a closed account, or a year for a frozen one, a claim can pay the share to the other party, so that a share
-nobody comes back for does not lock the session's accounts for ever.
+much, and until when. Its owner collects it once the account can receive it, with `pnpm stint claim` ([Claiming what
+waits](#claiming-what-waits)). After 30 days for a closed account, or a year for a frozen one, the other party can claim
+the share too, so that a share nobody comes back for does not lock the session's accounts for ever. The facilitator
+recovers its rent the same way: once a day, it claims on the ended sessions whose accounts that closes.
 
 ### Before a production release
 
@@ -144,7 +145,6 @@ the [Production release](https://github.com/lxfoundry/stint/milestone/1) milesto
 
 | Area | What is missing | Scenario | Issue |
 |---|---|---|---|
-| Account edge cases | A command that claims what a close left waiting, and the facilitator's recovery of its rent | — | [#34](https://github.com/lxfoundry/stint/issues/34) |
 | Scale and restarts | Run a seller's gate as several instances | 11 | [#35](https://github.com/lxfoundry/stint/issues/35) |
 | Scale and restarts | Restore a gate's sessions and timers after a restart | 23 | [#36](https://github.com/lxfoundry/stint/issues/36) |
 | Scale and restarts | A client state store, and recovery of leftover sessions at start-up | 29 | [#37](https://github.com/lxfoundry/stint/issues/37) |
@@ -180,6 +180,7 @@ The toolchain is pinned in `CLAUDE.md` (section "Toolchain") and checked by
     pnpm e2e:devnet funds                     # the address to fund for it, and what that address holds
     pnpm e2e:devnet clean                     # the clean-up alone
     pnpm stint allowance grant|status|revoke|close  # an owner's allowance for an agent (see Allowance funding)
+    pnpm stint claim                          # what a closed session still owes (see Claiming what waits)
 
 The end-to-end report is written to `e2e/report/report.md`; after a run with `--only`, it lists only the
 scenarios named.
@@ -293,6 +294,33 @@ What an owner needs to know:
 runs in Claude Desktop, with the allowance extension, or in Claude Code; the owner grants from a terminal with the
 repository in both cases.
 
+## Claiming what waits
+
+A session's close pays the seller's USDC account and the account the deposit came from. If one of them is closed or
+frozen, its owner's share waits in the program. The owner, or anyone for it, collects the share from the repository root
+(inside WSL on Windows). The node and the keypair's path are given as for `stint allowance`, and the command works on
+devnet only:
+
+    export STINT_RPC_URL=https://api.devnet.solana.com
+    pnpm stint claim --list --wallet <address>                           # what waits, why, and until when; needs no key
+    pnpm stint claim --keypair "$HOME/.config/stint/owner.json"          # collects it
+    pnpm stint claim --keypair "$HOME/.config/stint/payer.json" --wallet <address>   # pays for another wallet's claim
+
+- The keypair pays the fee. If the wallet's account is closed, the same transaction creates it again, and the keypair
+  pays its rent deposit too. Whoever pays, the share goes to the wallet it is owed to.
+- An account that is created again has no delegate, so it no longer funds agents' allowances. To restore them, revoke each
+  one, the last with `--close-authority`, then grant them again (see [Allowance funding](#allowance-funding)).
+- The command finds the sessions by listing the program's accounts, which some providers' free tiers refuse:
+  `--session <address>` names one instead.
+- A frozen account is thawed by the token's issuer, and only by it. If yours is frozen and empty, `--replace-frozen`
+  closes it, creates it again and claims, in one transaction. Do not close it yourself first: while the account is
+  closed, its share falls under the 30-day deadline, and past it the other party could claim the share before you do.
+- If the session's own vault is frozen, nothing can be paid until the token's issuer thaws it, but the deadlines still
+  run. The command then only creates your closed account again: with an account that can receive, your share has no
+  deadline.
+- Past the deadline of an account that cannot receive, anyone's claim pays the other party. The command does not send
+  that one for you: it says what can still be done.
+
 ## Examples: a seller deployment, and a session in Claude Desktop
 
 [`examples/seller`](examples/seller/README.md) runs Kora, the facilitator with its sweeper and the example stream with
```

- [ ] **Step 2: The plans index**

In `docs/plans/README.md`:

```diff
--- a/docs/plans/README.md
+++ b/docs/plans/README.md
@@ -65,8 +65,8 @@ instruction gets its tests in the stage that adds it:
 | 9 | `close`: always ends the session, and leaves in the vault what cannot be paid; `claim`: pays what waits, to the other party after a deadline; `top_up`: refused on an ended session |
 | [owner-close.md](owner-close.md) | `close` (`Standard`): the refund owner as a closer before `paid_until` |
 
-The spec gives `claim` no off-chain caller. Stage 4 adds the instruction and its program-client
-function, and no automatic caller.
+Stage 4 adds `claim` and its program-client function, and no off-chain caller. Its callers come in
+stage 9, for ended sessions: `stint claim`, and the facilitator's recovery of its rent.
 
 ## Conventions for every plan
 
```

- [ ] **Step 3: The design's status**

In `docs/specs/waiting-payouts.md`, the status paragraph at the top becomes:

```markdown
**Status: built.** [stint-system.md](stint-system.md) is the reference for what it does; this document keeps the reasons
and the alternatives. Facts cited as (S1) to (S16) are those of that specification's section 2.
```

- [ ] **Step 4: Commit**

```bash
git add README.md docs
git commit -m "Document stint claim and the facilitator's rent recovery"
```

- [ ] **Step 5: The branch level**

```bash
anchor build && cargo test -p stint
pnpm typecheck && pnpm test
pnpm test:e2e
pnpm e2e:local
```

Expected: PASS. Every required scenario passes on `local`: 31 required, 0 failed. `e2e/test/claim.test.ts` covers the
claim of the client library and the recovery. The command itself refuses any network but devnet, so its unit tests cover
it here, and Step 6 runs it for real.

- [ ] **Step 6: Devnet (the operator)**

The program is the one that part 2 deployed: there is nothing to upgrade. Run `pnpm e2e:devnet` once: every required
scenario that applies passes, and the clean-ups report no problem. Then try the command with a wallet that nothing is
owed to:

```bash
STINT_RPC_URL=https://api.devnet.solana.com pnpm stint claim --list --wallet <its address>
```

Expected: `nothing waits for <its address>`, and exit code 0.

## Done when

- [ ] `pnpm stint claim` finds the ended sessions of a wallet, says what waits, why and until when, and collects it, with a
      closed account recreated in the same transaction.
- [ ] `--list --wallet` needs no keypair, and an account that was created again comes with the warning that it no longer
      funds an allowance.
- [ ] `--replace-frozen` replaces the wallet's own empty frozen account in the claim's transaction, and nothing does so
      without the option.
- [ ] When an account of the other party blocks a share past its deadline, the command names it, and the `--wallet` to use.
- [ ] No run of `pnpm stint claim` pays the wallet's or the keypair's share to the other party, and while the vault is frozen it recreates
      the wallet's closed account.
- [ ] The facilitator claims once a day on the ended sessions that name its rent payer, only where that closes the
      accounts.
- [ ] `stint allowance close` and `stint_close_session` say when a refund waits, how it is collected and until when it is
      safe; when another party closed the session, the tool points to `stint claim --list`.
- [ ] `pnpm typecheck`, `pnpm test` and CI are green on the branch; the PR is reviewed and merged.
