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
- **The facilitator pays a fee only for a claim that closes the accounts.**
- **`--replace-frozen` is never implied.** It takes an account out of a freeze, so the person who runs the command asks for
  it. It needs the wallet's own keypair and an empty account.
- The program does not change: there is nothing to deploy on devnet.

## What this builds, and what it leaves out

Builds:
- `readPayoutAccounts`, `claimInstruction` and `buildClaimTransaction` in the scheme package.
- The facilitator's `recoverOnce` and its daily pass.
- `findWaitingSessions` and `planClaim` in the client package, and `pnpm stint claim`.
- What waits, in the answers of `stint allowance close` and of the agent's `stint_close_session`.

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
| `packages/client/src/claim.ts` | New: finds ended sessions and plans a claim |
| `packages/client/src/command.ts` | New: what the two commands share, moved from `allowance-command.ts` |
| `packages/client/src/claim-command.ts`, `src/cli.ts` | New: `stint claim` |
| `packages/client/src/allowance-command.ts`, `src/tools.ts` | Say what waits after a close |
| `e2e/test/claim.test.ts` | New: a planned claim and the recovery on the local stack |
| `README.md`, `docs/plans/README.md`, `docs/specs/waiting-payouts.md` | The docs |

Changes to existing files are unified diffs against the state the task before left. Saved to a file, each applies with
`git apply <file>`.

---

### Task 1: The facilitator recovers its rent

**Files:**
- Modify: `packages/x402/src/{payouts,transactions}.ts`, `apps/facilitator/src/{sweeper,settle,server}.ts`
- Test: `packages/x402/test/payouts.test.ts`, `apps/facilitator/test/{sweeper,settle}.test.ts`

**Interfaces:**
- Consumes: `payoutsAt`, `hasEnded` from the program client.
- Produces, from `@lxfoundry/stint-x402`:
  - `readPayoutAccounts(rpc, session: Address, stored)`: `{ vaultAddress, receiverToken, refundTo: Address; vault: {
    amount: bigint, frozen: boolean }; receiver, refund: TokenState; held: { receiver, refund: bigint } }`;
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
@@ -82,4 +96,23 @@ describe("the state of a payout's accounts (spec §4.3)", () => {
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
+    });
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
@@ -92,13 +97,13 @@ interface Node {
  * scan RPC, which does nothing else.
  */
 function createChain(): { node: Node; rpc: Rpc<SolanaRpcApi>; scanRpc: Rpc<SolanaRpcApi> } {
-  const node: Node = { accounts: new Map(), refuse: new Set(), listings: [], reads: [], submitting: 0, sent: [] };
+  const node: Node = { accounts: new Map(), tokens: new Map(), refuse: new Set(), listings: [], reads: [], submitting: 0, sent: [] };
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
@@ -130,14 +135,22 @@ function createChain(): { node: Node; rpc: Rpc<SolanaRpcApi>; scanRpc: Rpc<Solan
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
@@ -524,4 +537,137 @@ describe("the sweeper (spec §6.4)", () => {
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

Expected: FAIL, 2 of 130 tests in the scheme package (`readPayoutAccounts` is not a function) and 9 of 187 in the
facilitator (`recoverOnce` is not a function).

- [ ] **Step 3: The reads and the claim transaction**

In `packages/x402/src/payouts.ts`:

```diff
--- a/packages/x402/src/payouts.ts
+++ b/packages/x402/src/payouts.ts
@@ -1,6 +1,7 @@
 import { AccountState, TOKEN_PROGRAM_ADDRESS, decodeToken } from "@solana-program/token";
-import { fetchEncodedAccount, type Address, type MaybeEncodedAccount, type Rpc, type SolanaRpcApi } from "@solana/kit";
-import type { ClosedEvent, TokenState } from "@lxfoundry/stint-program-client";
+import { fetchEncodedAccount, fetchEncodedAccounts, type Address, type MaybeEncodedAccount, type Rpc, type SolanaRpcApi } from "@solana/kit";
+import { hasEnded, type ClosedEvent, type PayoutInput, type Session, type TokenState } from "@lxfoundry/stint-program-client";
+import { associatedTokenAddress } from "./transactions.js";
 
 /** What a close could not pay, and left in the vault for a `claim` (spec §4.3), as the answers to a close carry it. */
 export interface WaitingPayouts {
@@ -52,3 +53,39 @@ function stateOf(account: MaybeEncodedAccount): TokenState {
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
@@ -50,13 +62,23 @@ export interface SweeperDeps {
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
+  /** Ends the interval and waits for the passes in flight. `sweepOnce` and `recoverOnce` still work afterwards. */
   stop(): Promise<void>;
 }
 
 export const DEFAULT_SWEEP_INTERVAL_MS = 30_000;
+export const DEFAULT_RECOVER_INTERVAL_MS = 24 * 60 * 60_000;
 
 /**
  * Where a session account stores `rent_payer`: discriminator 8, version 1, bump 1, authority 32, seed 8, mint 32,
@@ -76,7 +98,10 @@ function describeFailure(settled: SettleResponse): string {
   return redactUrls(settled.transaction ? `${detail} (transaction ${settled.transaction})` : detail);
 }
 
-/** Spec §6.4: closes the sessions that name the facilitator's rent payer and whose paid time has passed. */
+/**
+ * Spec §6.4: closes the sessions that name the facilitator's rent payer and whose paid time has passed, and recovers the
+ * rent of those that a close has ended while a share waits.
+ */
 export function createSweeper(deps: SweeperDeps): Sweeper {
   const { ctx, scanRpc, clock, log } = deps;
 
@@ -89,8 +114,8 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
     }
   };
 
-  /** The listed sessions that have expired at `now` (seconds), in the order the node lists them. */
-  async function listExpired(now: bigint): Promise<Address[]> {
+  /** The sessions that name the rent payer, in the order the node lists them; with `running`, only those that have not ended. */
+  async function list(running: boolean): Promise<{ readonly address: Address; readonly stored: Session }[]> {
     const accounts = await scanRpc
       .getProgramAccounts(STINT_PROGRAM_ADDRESS, {
         commitment: "confirmed",
@@ -99,16 +124,14 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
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
   }
 
   /**
@@ -155,6 +178,12 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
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
@@ -163,15 +192,56 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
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
+   * facilitator's reason to pay the fee, whatever the shares are worth. "waiting": it would not, now. "gone": the session
+   * is no longer there, or not ours. It never recreates a token account: its owner could close it again and keep the rent.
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
+    await settle("claim", transaction, lifetime.blockhash, stored);
+    return "finished";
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
@@ -180,7 +250,7 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
     const failed: { session: Address; error: string }[] = [];
     let expired: Address[];
     try {
-      expired = await listExpired(now);
+      expired = (await list(true)).filter(({ stored }) => paidUntil(stored) <= now).map(({ address }) => address);
     } catch (error) {
       // The caller may log this: an RPC URL can carry an API key.
       throw new Error(redactUrls(message(error)));
@@ -203,11 +273,23 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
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
@@ -215,8 +297,8 @@ export function createSweeper(deps: SweeperDeps): Sweeper {
   async function stop(): Promise<void> {
     clearInterval(timer);
     timer = undefined;
-    await inFlight?.catch(() => undefined);
+    await Promise.all([inFlight?.catch(() => undefined), recovering?.catch(() => undefined)]);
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

Expected: PASS, 130 tests in the scheme package and 187 in the facilitator.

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
- Modify: `packages/client/src/index.ts`
- Test: `packages/client/test/claim.test.ts`, `e2e/test/claim.test.ts` (new);
  `packages/client/test/{accounts-rpc,sessions}.ts`

**Interfaces:**
- Consumes: `readPayoutAccounts`, `claimInstruction` and, in the end-to-end test, `recoverOnce` (Task 1); `payoutsAt`, `claimDeadline`, `hasEnded`.
- Produces, from `@lxfoundry/stint-client`:
  - `findWaitingSessions(rpc, wallet: Address): Promise<Address[]>`;
  - `planClaim(rpc, options: ClaimOptions): Promise<ClaimPlan | undefined>`, with `ClaimOptions = { session, payer:
    TransactionSigner, wallet: Address, replaceFrozen?: boolean, now: bigint }` and `ClaimPlan = { session, shares:
    WaitingShare[], vaultFrozen: boolean, payouts: Payouts, instructions: Instruction[], notReplaced?: string }`.
    `instructions` is empty when nothing can be paid; `undefined` means that no ended session is at the address.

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
+export function tokenAccount(owner: Address, amount = 0n, state = AccountState.Initialized) {
+  const data = getTokenEncoder().encode({
+    mint: USDC_DEVNET.mint,
+    owner,
+    amount,
+    delegate: null,
+    state,
+    isNative: null,
+    delegatedAmount: 0n,
+    closeAuthority: null,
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
import { findWaitingSessions, planClaim } from "../src/claim.js";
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

  it("claims nothing while the wallet's account is frozen, and says until when the share waits for it", async () => {
    await setToken(buyer.address, 0n, AccountState.Frozen);
    const planned = (await plan())!;
    expect(planned.instructions).toEqual([]);
    expect(planned.notReplaced).toBeUndefined();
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

  it("does not touch an account that is fine because replaceFrozen is given", async () => {
    await setToken(buyer.address, 7n);
    expect(kinds((await plan({ replaceFrozen: true }))!.instructions)).toEqual(["Claim"]);
  });

  it("claims nothing while the vault is frozen, and recreates no account for it", async () => {
    await setToken(session, 20_000n, AccountState.Frozen);
    expect(await plan({ now: ENDED_AT + 400n * DAY })).toMatchObject({ vaultFrozen: true, instructions: [] });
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
  fetchMaybeSession,
  getSessionDecoder,
  getSessionSize,
  hasEnded,
  payoutsAt,
  type Payouts,
  type TokenState,
} from "@lxfoundry/stint-program-client";
import { claimInstruction, readPayoutAccounts } from "@lxfoundry/stint-x402";
import { SESSION_REFUND_OWNER_OFFSET } from "./owner-close.js";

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

/** A share that waits in an ended session. */
export interface WaitingShare {
  readonly party: "buyer" | "seller";
  /** The wallet it is owed to: the session's refund owner, or its receiver. */
  readonly owner: Address;
  /** That wallet's associated token account, where a claim pays it. */
  readonly account: Address;
  readonly state: TokenState;
  /** In base units. */
  readonly amount: bigint;
  /** Unix seconds: from then on, the other party can be paid it. Undefined when the account is usable. */
  readonly deadline?: bigint;
}

/** What can be done now for an ended session: `instructions` is empty when nothing can be paid. */
export interface ClaimPlan {
  readonly session: Address;
  readonly shares: readonly WaitingShare[];
  readonly vaultFrozen: boolean;
  /** What the claim would pay, the wallet's own account recreated or replaced first. */
  readonly payouts: Payouts;
  readonly instructions: readonly Instruction[];
  /** Why `replaceFrozen` did not replace the wallet's frozen account. */
  readonly notReplaced?: string;
}

export interface ClaimOptions {
  readonly session: Address;
  /** Pays the fee, and the deposit of an account it recreates. */
  readonly payer: TransactionSigner;
  /** The wallet claimed for: if its token account is closed and it is owed a share, the claim recreates the account first. */
  readonly wallet: Address;
  /** Replaces the wallet's own frozen account, which must be empty, in the same transaction as the claim. `payer` must be the wallet. */
  readonly replaceFrozen?: boolean;
  /** Unix seconds, on the chain's clock. */
  readonly now: bigint;
}

/**
 * The claim of what waits in an ended session, as the program would judge it at `now` (spec §4.3), or undefined when no
 * ended session is at the address: the last share may have been paid since it was listed. Nothing is signed or sent.
 *
 * The instructions belong in one transaction. With the wallet's account closed or replaced in a transaction of its own, a
 * claim that lands before the next one finds it closed, and past the deadline pays its share to the other party.
 */
export async function planClaim(rpc: Rpc<SolanaRpcApi>, options: ClaimOptions): Promise<ClaimPlan | undefined> {
  const { session, payer, wallet, replaceFrozen, now } = options;
  const read = await fetchMaybeSession(rpc, session, { commitment: "confirmed" });
  if (!read.exists || !hasEnded(read.data)) return undefined;
  const stored = read.data;
  const accounts = await readPayoutAccounts(rpc, session, stored);
  const share = (party: WaitingShare["party"], owner: Address, account: Address, state: TokenState, amount: bigint): WaitingShare => {
    const deadline = claimDeadline(stored, state);
    return { party, owner, account, state, amount, ...(deadline === undefined ? {} : { deadline }) };
  };
  const shares = [
    share("buyer", stored.refundOwner, accounts.refundTo, accounts.refund, accounts.vault.amount - stored.receiverWaiting),
    share("seller", stored.receiver, accounts.receiverToken, accounts.receiver, stored.receiverWaiting),
  ].filter(({ amount }) => amount > 0n);

  const before: Instruction[] = [];
  let notReplaced: string | undefined;
  let state: TokenState | undefined;
  const own = accounts.vault.frozen ? undefined : shares.find(({ owner }) => owner === wallet);
  if (own) {
    const create = getCreateAssociatedTokenIdempotentInstruction({ payer, ata: own.account, owner: wallet, mint: stored.mint });
    if (own.state === "closed") {
      before.push(create);
      state = "usable";
    } else if (own.state === "frozen" && replaceFrozen) {
      const held = own.party === "buyer" ? accounts.held.refund : accounts.held.receiver;
      if (payer.address !== wallet) notReplaced = "only its owner can close it: give the wallet's own keypair";
      else if (held > 0n) notReplaced = `it holds ${held} base units, and SPL Token closes only an empty account`;
      else {
        before.push(getCloseAccountInstruction({ account: own.account, destination: wallet, owner: payer }), create);
        state = "usable";
      }
    }
  }
  const payouts = payoutsAt({
    session: stored,
    vault: accounts.vault,
    receiver: stored.receiver === wallet ? (state ?? accounts.receiver) : accounts.receiver,
    refund: stored.refundOwner === wallet ? (state ?? accounts.refund) : accounts.refund,
    now,
  });
  const pays = payouts.finished || payouts.amount + payouts.returned + payouts.refunded + payouts.redirected > 0n;
  return {
    session,
    shares,
    vaultFrozen: accounts.vault.frozen,
    payouts,
    instructions: pays ? [...before, await claimInstruction(session, stored)] : [],
    ...(notReplaced === undefined ? {} : { notReplaced }),
  };
}
```

In `packages/client/src/index.ts`:

```diff
--- a/packages/client/src/index.ts
+++ b/packages/client/src/index.ts
@@ -32,5 +32,6 @@ export {
   type TopUpInput,
   type TopUpOutput,
 } from "./tools.js";
+export { findWaitingSessions, planClaim, type ClaimOptions, type ClaimPlan, type WaitingShare } from "./claim.js";
 export { OwnerCloseError, findOwnerSessions, ownerCloseInstruction } from "./owner-close.js";
 export { sendInstructions } from "./send.js";
```

- [ ] **Step 5: Run the tests to verify they pass**

```bash
pnpm --filter @lxfoundry/stint-client test
pnpm --filter @lxfoundry/stint-e2e test claim
```

Expected: PASS, 199 tests in the client and 2 in the end-to-end file.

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
import { parseClaimInstruction } from "@lxfoundry/stint-program-client";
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
    expect(output()).toMatch(/the session's vault is frozen/);
    expect(sent).toEqual([]);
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
    expect(output()).toMatch(/its frozen account is not replaced: it holds 5 base units/);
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
@@ -1,7 +1,6 @@
 import {
-  createKeyPairSignerFromPrivateKeyBytes,
   generateKeyPairSigner,
-  getAddressEncoder,
+  getBase58Decoder,
   getSolanaErrorFromJsonRpcError,
   type Address,
   type Instruction,
@@ -16,20 +15,18 @@ import {
   identifySubscriptionsInstruction,
   parseRevokeSubscriptionAuthorityInstruction,
 } from "@lxfoundry/stint-subscriptions-client";
-import { parseCloseInstruction } from "@lxfoundry/stint-program-client";
+import { EVENT_IX_TAG, CloseKind, STINT_PROGRAM_ADDRESS, getClosedEventEncoder, parseCloseInstruction } from "@lxfoundry/stint-program-client";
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
@@ -228,6 +225,40 @@ describe("stint allowance (spec §10.1)", () => {
       expect(h.printed.join("\n")).toMatch(/revoke/);
     });
 
+    it("says that a refund waits, and until when nobody else can claim it, when the owner's account could not be paid", async () => {
+      const { owner, agent, mine1, h } = await setUp();
+      const event = getClosedEventEncoder().encode({
+        session: mine1,
+        kind: CloseKind.Standard,
+        claimed: 0n,
+        owed: 8_000n,
+        refunded: 0n,
+        redirected: 0n,
+        closedBy: owner.address,
+        paidUntil: 1_800_000_030n,
+        at: 1_800_000_008n,
+        receiverWaiting: 0n,
+        refundWaiting: 22_000n,
+        waitsUntil: 1_802_592_008n,
+      });
+      const data = getBase58Decoder().decode(Uint8Array.from([...EVENT_IX_TAG, ...event]));
+      const close = {
+        transaction: { message: { accountKeys: [STINT_PROGRAM_ADDRESS], instructions: [] } },
+        meta: { err: null, innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 0, accounts: [], data }] }] },
+      };
+      const deps = h.deps(owner.json);
+      const rpc = { ...deps.rpc, getTransaction: () => ({ send: async () => close }) } as unknown as Rpc<SolanaRpcApi>;
+      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", mine1], {
+        ...deps,
+        rpc,
+        send: async () => getBase58Decoder().decode(new Uint8Array(64).fill(7)),
+      });
+      expect(code).toBe(0);
+      expect(h.printed).toContain(
+        "22000 base units could not be refunded: the refund account is closed or frozen. Run `stint claim` before 2027-02-14T08:00:08.000Z",
+      );
+    });
+
     it("closes only the session named by --session", async () => {
       const { owner, agent, mine2, h } = await setUp();
       const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", mine2], h.deps(owner.json));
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

`stint allowance close` also says, from now on, what its close left waiting. In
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
@@ -14,22 +12,11 @@ import {
   grantInstructions,
   revokeInstructions,
 } from "@lxfoundry/stint-subscriptions-client";
-import { USDC_DEVNET, redactUrls } from "@lxfoundry/stint-x402";
+import { USDC_DEVNET, fetchClosedEvent, redactUrls, waitingOf } from "@lxfoundry/stint-x402";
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
@@ -42,42 +29,6 @@ const USAGE = [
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
@@ -210,6 +161,21 @@ async function closedMeanwhile(rpc: Rpc<SolanaRpcApi>, session: Address): Promis
   }
 }
 
+/**
+ * Says what a close left waiting, if anything (spec §4.3). A read that fails says nothing: the close has landed, and
+ * `stint claim --list` finds the share.
+ */
+async function printWaiting(deps: CommandDeps, session: Address, signature: string): Promise<void> {
+  const event = await fetchClosedEvent(deps.rpc, signature, { attempts: 5, delayMs: 400 }).catch(() => undefined);
+  const waiting = event && waitingOf(event);
+  if (!waiting) return;
+  const until = new Date(waiting.until * 1000).toISOString();
+  if (waiting.refund !== "0") {
+    deps.print(`${waiting.refund} base units could not be refunded: the refund account is closed or frozen. Run \`stint claim\` before ${until}`);
+  }
+  if (waiting.receiver !== "0") deps.print(`${waiting.receiver} base units wait for the seller, whose account is closed or frozen`);
+}
+
 /**
  * `stint allowance close`: ends the agent's sessions that the owner funds, before their paid time runs out (spec §4.3,
  * §10.1). Each is a `Standard` close signed by the owner as refund owner, in its own transaction, whose fee the owner
@@ -242,6 +208,7 @@ async function closeSessions(deps: CommandDeps, owner: KeyPairSigner, agent: Add
       closed += 1;
       deps.print(`closed: session ${target}`);
       deps.print(`transaction ${signature}`);
+      await printWaiting(deps, target, signature);
     } catch (error) {
       // Another close came first (the gate's, the sweeper's or the agent's): nothing is left to do.
       if (error instanceof OwnerCloseError && error.reason === "closed") {
```

- [ ] **Step 4: The command**

Create `packages/client/src/claim-command.ts`:

```ts
import { parseArgs } from "node:util";
import { fetchSysvarClock } from "@solana/sysvars";
import { isAddress, type Address } from "@solana/kit";
import { redactUrls } from "@lxfoundry/stint-x402";
import { findWaitingSessions, planClaim, type ClaimPlan, type WaitingShare } from "./claim.js";
import { DEVNET_GENESIS_HASH, describeFailure, readKeypair, type CommandDeps } from "./command.js";

const USAGE = [
  "stint claim --keypair <keypair file> [--wallet <address>] [--session <address>] [--list] [--replace-frozen]",
  "Pays what a closed session still owes, because a token account was closed or frozen. The keypair pays the fee.",
  "--wallet: the buyer, the seller or the rent payer to claim for; by default the keypair's own address.",
  "--list: prints what waits, and sends nothing.",
  "--replace-frozen: closes the keypair's own frozen account, which must be empty, and creates it again, in the claim's transaction.",
  "The node is STINT_RPC_URL, an http or https URL.",
  "Give the keypair file's absolute path: the command runs in packages/client.",
].join("\n");

const isoDate = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();

/** One line for a share that waits: whose, how much, why, and until when. */
function describeShare(share: WaitingShare, vaultFrozen: boolean, now: bigint): string {
  const head = `  ${share.amount} base units for the ${share.party} ${share.owner}`;
  if (vaultFrozen) return `${head}: the session's vault is frozen, and only the token's issuer can thaw it`;
  if (share.state === "usable") return `${head}: its account ${share.account} can receive them`;
  const other = share.party === "buyer" ? "seller" : "buyer";
  const until = share.deadline! > now ? `from ${isoDate(share.deadline!)} the ${other} can claim them` : `the ${other} can claim them since ${isoDate(share.deadline!)}`;
  const what = share.state === "closed" ? "is closed, and can be created again at any time" : "is frozen, and only the token's issuer can thaw it";
  return `${head}: its account ${share.account} ${what}; ${until}`;
}

function describePaid({ payouts }: ClaimPlan): string {
  const toBuyer = payouts.refunded + payouts.returned;
  const toSeller = payouts.amount + payouts.redirected;
  const paid = [...(toBuyer > 0n ? [`${toBuyer} base units to the buyer`] : []), ...(toSeller > 0n ? [`${toSeller} base units to the seller`] : [])];
  return `${paid.length === 0 ? "nothing" : paid.join(", ")}${payouts.finished ? "; nothing waits any more, and the session's accounts are closed" : ""}`;
}

/**
 * `stint claim` (spec §9.8): collects what waits in the ended sessions of a wallet. Devnet only, as `stint allowance`:
 * it checks the node's genesis hash before it sends anything. Each session is a transaction of its own; one that fails is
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
  if (values.keypair === undefined) problems.push("--keypair is required");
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
    const payer = await readKeypair(deps, values.keypair!);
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
    // The chain's clock decides the deadlines, not this machine's.
    const { unixTimestamp: now } = await fetchSysvarClock(deps.rpc, { commitment: "confirmed" });
    let failed = 0;
    for (const session of sessions) {
      try {
        const plan = await planClaim(deps.rpc, { session, payer, wallet, now, replaceFrozen: values["replace-frozen"] ?? false });
        if (!plan) {
          deps.print(`nothing waits in session ${session}: it is still running, or everything has been paid`);
          continue;
        }
        if (values.list || plan.instructions.length === 0) {
          deps.print(`waiting: session ${session}`);
          for (const share of plan.shares) deps.print(describeShare(share, plan.vaultFrozen, now));
          if (plan.notReplaced !== undefined) deps.print(`  its frozen account is not replaced: ${plan.notReplaced}`);
          continue;
        }
        const signature = await deps.send(payer, plan.instructions);
        deps.print(`claimed: session ${session}: ${describePaid(plan)}`);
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

Run the command of Step 2. Expected: PASS, 210 tests.

- [ ] **Step 6: Commit (commit level)**

Run `pnpm typecheck && pnpm test`, then `pnpm e2e:local --only=1,36`. Expected: PASS.

```bash
git add packages/client
git commit -m "Add stint claim, which collects what waits in ended sessions"
```

---

### Task 4: Tell the agent that a refund waits

**Files:**
- Modify: `packages/client/src/{tools,index}.ts`
- Test: `packages/client/test/tools.test.ts`

**Interfaces:**
- Consumes: `CloseReceipt.waiting` (part 2).
- Produces: `CloseOutput.waiting?: WaitingOutput`, with `WaitingOutput = { refund: string; receiver: string; until:
  string; note: string }`, `until` in ISO 8601. The MCP server returns the tool's output as it is, so it needs no change.

- [ ] **Step 1: Write the failing test**

In `packages/client/test/tools.test.ts`:

```diff
--- a/packages/client/test/tools.test.ts
+++ b/packages/client/test/tools.test.ts
@@ -122,6 +122,36 @@ describe("session tools (spec §9.5)", () => {
     expect(await tools.stint_close_session.run({ sessionId: opened.sessionId })).toEqual({ transaction: "sig" });
   });
 
+  it("tells the agent that its refund waits, how to collect it and until when, and that a seller's share needs nothing from it", async () => {
+    const buyer = await generateKeyPairSigner();
+    const testGate = (gate = await startTestGate(buyer.address));
+    const client = createStintClient({
+      signer: buyer,
+      policy: { maxRate: 1_000n, maxPerSession: 100_000n, budget: { amount: 100_000n, periodSeconds: 3_600 } },
+    });
+    const { tools } = createSessionTools(client);
+    const open = () => tools.stint_open_session.run({ url: testGate.url, seconds: 30, reason: "test" });
+
+    gate.waits = { receiver: 0n, refund: 22_000n };
+    expect(await tools.stint_close_session.run({ sessionId: (await open()).sessionId })).toEqual({
+      paid: "8000",
+      refunded: "0",
+      transaction: "sig",
+      waiting: {
+        refund: "22000",
+        receiver: "0",
+        until: "2027-02-14T08:00:08.000Z",
+        note: expect.stringMatching(/22000 base units could not be refunded[\s\S]*stint claim[\s\S]*From 2027-02-14T08:00:08\.000Z on, the seller/),
+      },
+    });
+
+    gate.waits = { receiver: 8_000n, refund: 0n };
+    expect(await tools.stint_close_session.run({ sessionId: (await open()).sessionId })).toMatchObject({
+      refunded: "22000",
+      waiting: { note: expect.stringMatching(/needs nothing from you/) },
+    });
+  });
+
   it("reports the status of an open session, and refuses it once the session is closed", async () => {
     const buyer = await generateKeyPairSigner();
     gate = await startTestGate(buyer.address);
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm --filter @lxfoundry/stint-client test tools`

Expected: FAIL, 1 test: the output has no `waiting`.

- [ ] **Step 3: Implement**

In `packages/client/src/tools.ts`:

```diff
--- a/packages/client/src/tools.ts
+++ b/packages/client/src/tools.ts
@@ -1,5 +1,5 @@
 import type { WebSocket } from "ws";
-import { StintError, type CloseReceipt, type StintClient, type StintSession } from "./client.js";
+import { StintError, type CloseReceipt, type StintClient, type StintSession, type WaitingShares } from "./client.js";
 
 export class ToolError extends Error {
   override name = "ToolError";
@@ -40,10 +40,19 @@ export interface ReceiveOutput {
 export interface CloseInput {
   readonly sessionId: string;
 }
-/** `paid` and `refunded` are absent when the close is confirmed but its amounts could not be read. */
+/** What a close could not pay, in base units, and what to do about a refund that waits. */
+export interface WaitingOutput {
+  readonly refund: string;
+  readonly receiver: string;
+  /** ISO 8601. */
+  readonly until: string;
+  readonly note: string;
+}
+/** `paid` and `refunded` are absent when the close is confirmed but its amounts could not be read; `waiting`, when nothing waits. */
 export interface CloseOutput {
   readonly paid?: string;
   readonly refunded?: string;
+  readonly waiting?: WaitingOutput;
   readonly transaction: string;
 }
 
@@ -131,6 +140,15 @@ const strict = (properties: Record<string, unknown>, required: string[]) => ({
 const sessionIdSchema = { type: "string", description: "The session's address, from stint_open_session" };
 const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
 
+function describeWaiting({ refund, receiver, until }: WaitingShares): WaitingOutput {
+  const date = new Date(until * 1000).toISOString();
+  const note =
+    refund > 0n
+      ? `The session is closed, but ${refund} base units could not be refunded: the account the deposit came from is closed or frozen. Its owner must collect them with \`stint claim\`. From ${date} on, the seller may be able to claim them instead.`
+      : "The session is closed. The seller could not be paid yet, because its account is closed or frozen: this needs nothing from you.";
+  return { refund: refund.toString(), receiver: receiver.toString(), until: date, note };
+}
+
 /** The close codes a gate sends only once the session is over on chain (spec §7.4), and what a tool says about each. */
 const ENDED_BY_GATE: ReadonlyMap<number, string> = new Map([
   [4402, "The session has ended: the paid time ran out (4402)"],
@@ -402,7 +420,7 @@ export function createSessionTools(client: StintClient): SessionTools {
       stint_close_session: {
         name: "stint_close_session",
         description:
-          "Closes the session as soon as your task is done: the seller is paid for the time used and the rest of the deposit is refunded.",
+          "Closes the session as soon as your task is done: the seller is paid for the time used and the rest of the deposit is refunded. If the answer has `waiting`, tell the user what its note says.",
         inputSchema: strict({ sessionId: sessionIdSchema }, ["sessionId"]),
         async run(input) {
           const state = get(input.sessionId);
@@ -413,6 +431,7 @@ export function createSessionTools(client: StintClient): SessionTools {
           return {
             ...(receipt.paid === undefined ? {} : { paid: receipt.paid.toString() }),
             ...(receipt.refunded === undefined ? {} : { refunded: receipt.refunded.toString() }),
+            ...(receipt.waiting === undefined ? {} : { waiting: describeWaiting(receipt.waiting) }),
             transaction: receipt.transaction,
           };
         },
```

In `packages/client/src/index.ts`:

```diff
--- a/packages/client/src/index.ts
+++ b/packages/client/src/index.ts
@@ -31,6 +31,7 @@ export {
   type Tool,
   type TopUpInput,
   type TopUpOutput,
+  type WaitingOutput,
 } from "./tools.js";
 export { findWaitingSessions, planClaim, type ClaimOptions, type ClaimPlan, type WaitingShare } from "./claim.js";
 export { OwnerCloseError, findOwnerSessions, ownerCloseInstruction } from "./owner-close.js";
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm --filter @lxfoundry/stint-client test`. Expected: PASS, 211 tests.

- [ ] **Step 5: Commit (commit level)**

Run `pnpm typecheck && pnpm test`, then `pnpm e2e:local --only=1,22`. Expected: PASS.

```bash
git add packages/client
git commit -m "Tell the agent what a close left waiting, and how its owner collects it"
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
@@ -293,6 +294,26 @@ What an owner needs to know:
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
+    pnpm stint claim --keypair "$HOME/.config/stint/owner.json" --list   # what waits, why, and until when
+    pnpm stint claim --keypair "$HOME/.config/stint/owner.json"          # collects it
+    pnpm stint claim --keypair "$HOME/.config/stint/payer.json" --wallet <address>   # pays for another wallet's claim
+
+- The keypair pays the fee. If the wallet's account is closed, the same transaction creates it again, and the keypair
+  pays its rent deposit too. Whoever pays, the share goes to the wallet it is owed to.
+- The command finds the sessions by listing the program's accounts, which some providers' free tiers refuse:
+  `--session <address>` names one instead.
+- A frozen account is thawed by the token's issuer, and only by it. If yours is frozen and empty, `--replace-frozen`
+  closes it, creates it again and claims, in one transaction. Do not close it yourself first: while the account is
+  closed, its share falls under the 30-day deadline, and past it the other party could claim the share before you do.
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
scenario that applies passes, and the clean-ups report no problem. Then try the command with a keypair that nothing is
owed to:

```bash
STINT_RPC_URL=https://api.devnet.solana.com pnpm stint claim --keypair <keypair> --list
```

Expected: `nothing waits for <its address>`, and exit code 0.

## Done when

- [ ] `pnpm stint claim` finds the ended sessions of a wallet, says what waits, why and until when, and collects it, with a
      closed account recreated in the same transaction.
- [ ] `--replace-frozen` replaces the wallet's own empty frozen account in the claim's transaction, and nothing does so
      without the option.
- [ ] The facilitator claims once a day on the ended sessions that name its rent payer, only where that closes the
      accounts.
- [ ] `stint allowance close` and `stint_close_session` say when a refund waits, how it is collected and until when it is
      safe.
- [ ] `pnpm typecheck`, `pnpm test` and CI are green on the branch; the PR is reviewed and merged.
