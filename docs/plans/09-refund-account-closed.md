# Stage 9, Part 1: `409 refund_account_closed` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or
> executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** When the buyer's refund account (`refund_to`) is closed and a close before `paid_until` would pay it, the gate
answers the buyer's close `409 refund_account_closed`, keeps the session and its connections, and sends that close no
more; the session settles at expiry with `AtExpiry`, which pays the residual to the receiver
([#32](https://github.com/lxfoundry/stint/issues/32)). Scenario 21, "Refund account closed, a stray base unit, then
expiry", becomes `required` and passes on `local` and on devnet.

**Architecture:**
- **The program already does its part.** Before `paid_until`, a close whose residual goes to a `refund_to` that no
  longer exists fails inside SPL Token's transfer; from `paid_until` on, the residual goes to `receiver_token` and is
  reported as `redirected` (spec §4.3). The program raises no error of its own for this case, so the facilitator's
  `/settle` reports the failure as `simulation_failed`, which the gate answers `502` today.
- **The gate learns the cause from the failure.** When a close fails with `simulation_failed` before `paid_until` on the
  gate's session clock, the gate reads `refund_to` at `confirmed`. If no account is there, or the System program owns it
  (the program's own test, spec §4.3), the answer is `409 refund_account_closed`; otherwise it stays `502`, and so does
  a read that fails or takes more than 2 seconds. A new `GateChain.accountGone(account)` makes that read.
- **Why not check before each close.** A check of `refund_to` (and of the vault's balance, where a stray transfer
  shows) before sending each close was considered and rejected, for three reasons:
  1. it adds an RPC read to every close, the ones that succeed included, to save work in a case that is rare;
  2. whether a close pays `refund_to` depends on the chain's clock when the close runs, not the gate's, and the chain's
     clock can lag by several seconds: near `paid_until`, a check before the close would refuse closes that land, since
     the program then redirects the residual;
  3. the buyer owns `refund_to` and can close or recreate it between the read and the close, so a close the check let
     through can still fail this way: the handling after a failure is needed whatever, and a check before it only adds
     to it.

  The facilitator's `/settle` already simulates the close against the chain's state before anything is signed or sent:
  a close that would fail costs no fee and leaves no trace. The read after the failure only names the cause.
- **Nothing is sent again.** The buyer's close is never retried by the gate; a failed idle close leaves the session to
  run to the end of its paid time; the end timer's `AtExpiry` close, from `paid_until` on, succeeds with the residual
  redirected. Only a session in outage tries its close again, until `paid_until`, as spec §7.3 already says: the buyer's
  close during an outage gets the `409` too, and the outage close goes on. The gate does not remember the `409`: the
  buyer's next close is tried anew, and lands if it has recreated the account.
- **The client does not change.** It already moves on to its later close steps on any answer but `200` and `202`, and
  names the gate's `409 refund_account_closed` when no later step closes the session (spec §9.3).
- **Harness:** `DirectChain` gains `closeUsdcAccount(buyer)`, which empties a buyer's USDC account into the harness's fee
  payer and closes it, its rent to the fee payer. Scenario 21 sends the vault one stray base unit, closes the buyer's
  account, asks the gate to close, and lets the session expire.

**Tech Stack:** TypeScript 7.0.2, vitest 5.0.5, `@solana/kit` 8.5.0, `@solana-program/token`, `ws`; Surfpool 1.6.1 and
Kora 2.0.5 for the scenarios. No program change.

**Spec:** `docs/specs/stint-system.md`:
- section 4.3 (the close's effects: "No longer exists", the redirect from `paid_until` on);
- section 7.1 (the close's responses);
- section 7.3 (the rows "The buyer's close request", "A session in outage", "A close before `paid_until` fails because
  the buyer's `refund_to` is closed");
- section 9.3 (the close fallback chain);
- sections 12.2 and 12.7 (the harness's direct sessions, scenario 21).

**Base:** `main`. Branch `feat/refund-account-closed` from it.

## Global Constraints

- Platform: Linux x86-64; on Windows, everything runs inside WSL 2. Run every command from the repository root,
  inside WSL. Keep scratch files under the home directory or a git-ignored folder of the repository, not `/tmp`.
- **Devnet only.** No transaction from this repository's code or scripts reaches another network.
- **No program change.** Nothing under `programs/` changes, and the devnet program is not upgraded.
- Amounts are `bigint` in TypeScript, never `number`; amounts in JSON bodies are decimal strings.
- **No secrets in any commit, log or error message.**
- **"Gone" is the program's test, nothing else:** no account at the address, or one the System program owns, whatever its
  lamports (spec §4.3, S12). A balance check would not do.
- **The `409` needs all three:** the facilitator's `simulation_failed`, the gate's session clock before the session's
  `paid_until`, and `refund_to` gone. Any other failure, or a read of `refund_to` that fails, keeps today's `502`.
- **No read of `refund_to` before a close**, and no new state in the gate: the `409` is not remembered.
- The client, the facilitator and the program do not change.

## What this builds, and what it leaves out

Builds:
- `GateChain.accountGone(account)`, in `createRpcChain` and in every fake.
- The gate's `409 refund_account_closed`, for every close it sends; the buyer is the one who sees it.
- `DirectChain.closeUsdcAccount(buyer)` on `local` and devnet.
- Scenario 21, required.
- Spec §7.1, §7.3, §12.2 and §12.7, the README and the plans index.

Leaves out:
- A check before the close (see Architecture).
- A closed `receiver_token` (scenario 27) and frozen accounts (scenario 28): later parts of stage 9.
- Any change to the client's fallback chain.

## File structure

| File | Change |
|---|---|
| `packages/gate/src/chain.ts` | `GateChain.accountGone`, and its RPC implementation |
| `packages/gate/test/chain.test.ts` | Tests of `accountGone` over a fake RPC |
| `packages/gate/test/harness.ts` | The fake chain's `accountGone`: `goneAccounts`, `reads.accountGone`, `fail.accountGone`, `hold.accountGone` |
| `examples/seller/test/seller.test.ts`, `examples/solana-stream/test/server.test.ts`, `packages/client/test/gate.ts` | Their fake chains gain `accountGone` |
| `packages/gate/src/gate.ts` | `refundAccountClosed`, and the `409` in `performClose` |
| `packages/gate/test/refund-account.test.ts` | New: the gate's `409` |
| `conformance/src/types.ts` | `DirectChain.closeUsdcAccount` |
| `e2e/src/targets/direct.ts` | Its implementation |
| `e2e/test/direct-chain.test.ts` | Its test on the local stack |
| `conformance/src/scenarios/21-refund-account-closed.ts` | New: scenario 21 |
| `conformance/src/catalogue.ts`, `conformance/test/catalogue.test.ts` | 21 required |
| `docs/specs/stint-system.md`, `README.md`, `docs/plans/README.md` | The spec and the docs |

---

### Task 1: `accountGone` on the gate's chain

**Files:**
- Modify: `packages/gate/src/chain.ts`
- Modify: `packages/gate/test/harness.ts`
- Modify: `examples/seller/test/seller.test.ts`, `examples/solana-stream/test/server.test.ts`, `packages/client/test/gate.ts`
- Test: `packages/gate/test/chain.test.ts`

**Interfaces:**
- Produces: `GateChain.accountGone(account: Address): Promise<boolean>`, required. In the gate's test harness:
  `Harness.goneAccounts: Set<Address>` (the accounts the fake chain reports gone), `Harness.reads.accountGone: number`,
  `Harness.fail.accountGone: boolean` (the read throws `rpc down`), `Harness.hold.accountGone?: Promise<void>` (the read
  waits for it).

- [ ] **Step 1: Write the failing tests**

In `packages/gate/test/chain.test.ts`, after the `describe("the RPC chain's session read", …)` block (it uses
`rpcHolding`, `SYSTEM_PROGRAM` and `TOKEN_PROGRAM`, which the file already defines), add:

```ts
describe("the RPC chain's read of a payout account", () => {
  const someAddress = async () => (await generateKeyPairSigner()).address;

  it("finds the account gone where none exists", async () => {
    expect(await createRpcChain(rpcHolding(null)).accountGone(await someAddress())).toBe(true);
  });

  it("finds the account gone where the System program owns it, whatever its lamports", async () => {
    // `rpcHolding` gives every account 1,000,000 lamports: someone sent lamports to the closed address (S12).
    expect(await createRpcChain(rpcHolding({ owner: SYSTEM_PROGRAM, data: new Uint8Array() })).accountGone(await someAddress())).toBe(true);
  });

  it("finds a token account there", async () => {
    expect(await createRpcChain(rpcHolding({ owner: TOKEN_PROGRAM, data: new Uint8Array(165) })).accountGone(await someAddress())).toBe(false);
  });

  it("still rejects when the node cannot be reached", async () => {
    const down = { getAccountInfo: () => ({ send: async () => Promise.reject(new Error("rpc down")) }) } as unknown as Rpc<SolanaRpcApi>;
    await expect(createRpcChain(down).accountGone(await someAddress())).rejects.toThrow("rpc down");
  });

  it("reads at confirmed: finalized lags, and would still show an account just closed", async () => {
    const reads: unknown[] = [];
    const recording = {
      getAccountInfo: (account: Address, config: unknown) => (reads.push({ account, config }), rpcHolding(null).getAccountInfo(account)),
    } as unknown as Rpc<SolanaRpcApi>;
    const account = await someAddress();

    await createRpcChain(recording).accountGone(account);

    expect(reads).toEqual([{ account, config: expect.objectContaining({ commitment: "confirmed" }) }]);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `pnpm --filter @lxfoundry/stint-gate exec vitest run test/chain.test.ts`
Expected: FAIL, `accountGone` is not a function (and a type error in `pnpm typecheck`).

- [ ] **Step 3: Add the method**

In `packages/gate/src/chain.ts`, add to the `GateChain` interface, after `closedEvent`:

```ts
  /**
   * Whether `account` no longer exists, as the program judges a payout account (spec §4.3): no account at the address,
   * or one the System program owns, whatever its lamports (S12). A token account that its owner has closed reads that
   * way. Read at `confirmed`. The gate reads the buyer's `refund_to` with it once a close has failed (spec §7.3).
   */
  accountGone(account: Address): Promise<boolean>;
```

Above `createRpcChain`, add:

```ts
/** The System program, which owns an address that holds no account of any other program (spec §4.3). */
const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111" as Address;
```

and in `createRpcChain`'s `chain` object, after `closedEvent`:

```ts
    async accountGone(account) {
      const read = await fetchEncodedAccount(rpc, account, { commitment: "confirmed" });
      return !read.exists || read.programAddress === SYSTEM_PROGRAM_ADDRESS;
    },
```

- [ ] **Step 4: Give every fake chain the method**

In `packages/gate/test/harness.ts`, in the `Harness` interface, add to `fail` the member `accountGone: boolean`, to
`hold` the member `accountGone?: Promise<void>`, to `reads` the member `accountGone: number`, and after
`closes: Map<Address, ClosedEvent>;` the member (the code blocks of this step are indented as they go in the file):

```ts
  /** The accounts the fake chain reports gone (`GateChain.accountGone`): a test adds the buyer's refund account here. */
  goneAccounts: Set<Address>;
```

In `startHarness`, initialise them: `fail: { …, lastClose: false, accountGone: false }`,
`reads: { session: 0, closedEvent: 0, lastClose: 0, after: 0, accountGone: 0 }`, and, after
`closes: new Map<Address, ClosedEvent>(),`, `goneAccounts: new Set(),`. In the fake `chain`, after `closedEvent`'s
member, add:

```ts
    accountGone: async (account) => {
      harness.reads.accountGone++;
      await harness.hold.accountGone;
      if (harness.fail.accountGone) throw new Error("rpc down");
      return harness.goneAccounts.has(account);
    },
```

Three more fake chains are typed `GateChain`, and must gain the method or `pnpm typecheck` fails. In
`examples/seller/test/seller.test.ts` and `packages/client/test/gate.ts`, after their `readSession` member, add:

```ts
      accountGone: async () => false,
```

In `examples/solana-stream/test/server.test.ts`, after its `readSession` member, add:

```ts
    accountGone: async () => false,
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `pnpm typecheck && pnpm --filter @lxfoundry/stint-gate exec vitest run test/chain.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit (commit level)**

Run `pnpm typecheck && pnpm test`. Expected: PASS.

```bash
git add packages/gate/src/chain.ts packages/gate/test/chain.test.ts packages/gate/test/harness.ts examples/seller/test/seller.test.ts examples/solana-stream/test/server.test.ts packages/client/test/gate.ts
git commit -m "Read whether a payout account still exists on the gate's chain"
```

---

### Task 2: The gate answers `409 refund_account_closed`

**Files:**
- Modify: `packages/gate/src/gate.ts`
- Create: `packages/gate/test/refund-account.test.ts`

**Interfaces:**
- Consumes: `GateChain.accountGone` and the harness members of Task 1.
- Produces: the close's answer `409 {error: "refund_account_closed", message}`, and the log entry
  `{event: "refund_account_closed", session}`.

- [ ] **Step 1: Write the failing tests**

Create `packages/gate/test/refund-account.test.ts`:

```ts
import { CloseKind } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET, associatedTokenAddress, readElapsedPayload, type SettleResponse } from "@lxfoundry/stint-x402";
import { generateKeyPairSigner } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NOW_MS, closeKindOf, helpers, startHarness, type Harness } from "./harness.js";

const NETWORK = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
/** The end of the paid time of a session the harness opens, on the session clock: 30 s from its start. */
const END_DUE = NOW_MS + 30_000;

describe("a close that would refund a closed refund account (spec §7.3)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness();
  });

  afterEach(async () => {
    expect(h.escaped).toEqual([]);
    await h.gate.close();
    h.server.closeAllConnections();
    await new Promise((resolve) => h.server.close(resolve));
  });

  const { open, prepareOpen, send, closeWith, token, connect, prepareTopUp, sendTopUp } = helpers(() => h);

  /** The buyer's refund account: the harness's buyer is the refund owner, in USDC. */
  const refundTo = () => associatedTokenAddress(h.buyer.address, USDC_DEVNET.mint);
  /** The close transactions the gate sent to the facilitator. */
  const closes = () => h.calls.settle.filter((payload) => readElapsedPayload(payload)?.type === "close");

  /** Opens and top-ups settle; every close fails with `reason`, as the facilitator's simulation answers a close that fails. */
  function closesFail(reason = "simulation_failed"): void {
    h.settleAnswer = (payload) =>
      (readElapsedPayload(payload)?.type === "close"
        ? { success: false, errorReason: reason, errorMessage: "custom program error", transaction: "", network: NETWORK }
        : { success: true, transaction: "sig", network: NETWORK }) as SettleResponse;
  }

  function closesSucceed(): void {
    h.settleAnswer = () => ({ success: true, transaction: "sig", network: NETWORK });
  }

  /** An open session with one connection, whose buyer has closed its refund account. */
  async function openWithRefundGone() {
    const { session } = await open();
    const { socket } = await connect(session, await token(session, "connect"));
    let code: number | undefined;
    socket!.on("close", (closeCode) => (code = closeCode));
    h.goneAccounts.add(await refundTo());
    closesFail();
    return { session, socket: socket!, code: () => code };
  }

  it("answers 409 refund_account_closed, keeps the connection and the session, and logs why", async () => {
    const { session, code } = await openWithRefundGone();

    const response = await closeWith(session);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "refund_account_closed", message: expect.stringContaining("recreate the account and close again before the paid time ends") });
    expect(h.reads.accountGone).toBe(1);
    expect(h.calls.teardown).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(code()).toBeUndefined();
    expect(h.logs).toContainEqual({ event: "refund_account_closed", session });
  });

  it("sends the close no more: only the end timer is left, and the buyer's next close is tried anew", async () => {
    const { session } = await openWithRefundGone();
    expect((await closeWith(session)).status).toBe(409);

    // The connection holds the idle timer off; nothing retries the buyer's close.
    expect(h.timers.pending.map((timer) => timer.dueMs)).toEqual([END_DUE]);
    expect(closes()).toHaveLength(1);

    // Nothing is remembered: once the buyer has recreated its account, its next close lands.
    h.goneAccounts.clear();
    closesSucceed();
    expect((await closeWith(session)).status).toBe(200);
    expect(closes()).toHaveLength(2);
    expect(h.calls.teardown).toEqual(["closed"]);
  });

  it("answers 502, as before, when the refund account exists", async () => {
    const { session } = await openWithRefundGone();
    h.goneAccounts.clear();

    const response = await closeWith(session);

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: "simulation_failed" });
    expect(h.reads.accountGone).toBe(1);
  });

  it("reads the account of the session's refund owner, not its authority's, which an allowance's agent need not have", async () => {
    const owner = (await generateKeyPairSigner()).address;
    const { session, payload } = await prepareOpen();
    h.sessions.set(session, { ...h.sessions.get(session)!, refundOwner: owner });
    expect((await send(payload)).status).toBe(201);
    h.goneAccounts.add(await refundTo()); // the authority's own account
    closesFail();

    expect((await closeWith(session)).status).toBe(502);

    h.goneAccounts.clear();
    h.goneAccounts.add(await associatedTokenAddress(owner, USDC_DEVNET.mint));
    expect((await closeWith(session)).status).toBe(409);
  });

  it("answers 409 after the first end of a session whose paid time a top-up extended", async () => {
    const { session } = await open();
    expect((await sendTopUp(session, await prepareTopUp(session))).status).toBe(200);
    h.goneAccounts.add(await refundTo());
    closesFail();
    h.clock.now = END_DUE + 5_000; // the top-up bought 10 s

    expect((await closeWith(session)).status).toBe(409);
  });

  it("answers 502 without reading the refund account from paid_until on, when the program redirects the residual", async () => {
    const { session } = await openWithRefundGone();
    h.clock.now = END_DUE;

    expect((await closeWith(session)).status).toBe(502);
    expect(h.reads.accountGone).toBe(0);
  });

  it("answers 502 without reading the refund account when the close fails for another reason", async () => {
    const { session } = await openWithRefundGone();
    closesFail("blockhash_expired");

    const response = await closeWith(session);

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: "blockhash_expired" });
    expect(h.reads.accountGone).toBe(0);
  });

  it("answers 502, and logs the error, when the refund account cannot be read", async () => {
    const { session } = await openWithRefundGone();
    h.fail.accountGone = true;

    expect((await closeWith(session)).status).toBe(502);
    expect(h.logs).toContainEqual({ event: "error", error: "rpc down" });
  });

  it("answers 502 within a few seconds when the refund account read never answers, and the session and its connection stay", async () => {
    const { session, code } = await openWithRefundGone();
    let release!: () => void;
    h.hold.accountGone = new Promise<void>((resolve) => (release = resolve));
    h.fail.accountGone = true;
    const started = Date.now();

    const response = await closeWith(session);

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: "simulation_failed" });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(h.logs).toContainEqual({ event: "error", error: expect.stringContaining("refund account") });
    expect(h.calls.teardown).toEqual([]);
    expect(code()).toBeUndefined();

    // The read rejects once the bound has passed: nothing is left unhandled (the run fails on an unhandled rejection).
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.escaped).toEqual([]);
  }, 10_000);

  it("leaves a session whose idle close failed this way to run to the end of its paid time", async () => {
    const { session } = await open();
    h.goneAccounts.add(await refundTo());
    closesFail();
    const idle = h.timers.pending.find((timer) => timer.dueMs !== END_DUE)!;

    h.timers.fire(idle);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(h.logs).toContainEqual({ event: "refund_account_closed", session });
    expect(h.calls.teardown).toEqual([]);
    expect(h.timers.pending.map((timer) => timer.dueMs)).toEqual([END_DUE]);
  });

  it("answers the buyer's close 409 during an outage, waiving the minimum, and the outage close is tried again", async () => {
    const { session } = await openWithRefundGone();

    expect(await h.gate.reportOutage(session)).toBe("closing");
    const response = await closeWith(session);

    expect(response.status).toBe(409);
    expect(closes().map(closeKindOf)).toEqual([CloseKind.WaiveMinimum, CloseKind.WaiveMinimum]);
    // The outage close's retry is armed besides the end timer.
    expect(h.timers.pending.some((timer) => timer.dueMs !== END_DUE)).toBe(true);
    expect(h.calls.teardown).toEqual([]);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `pnpm --filter @lxfoundry/stint-gate exec vitest run test/refund-account.test.ts`
Expected: FAIL, 9 of the 11 tests. The tests that expect `409` get `502`; the two that expect `502` and also expect a read
of `refund_to` (one that finds the account there, one that fails) fail for the missing read; the one whose read never
answers fails for the missing log of the bound; the two that expect no read (from `paid_until` on, and another reason)
pass already.

- [ ] **Step 3: Implement**

In `packages/gate/src/gate.ts`, add `associatedTokenAddress` to the import from `@lxfoundry/stint-x402`, between
`X402_VERSION` and `buildCloseRequirements`.

After `const CLOSE_LOOKUP_MS = 2_000;` add:

```ts
/**
 * The longest the read of a buyer's `refund_to`, after a close has failed, takes (spec §7.3). The close has already failed
 * and the session's `closing` is held while the read waits, so the end timer and an outage close wait on it: a read that
 * has not answered by then names nothing, and the close is answered as any other failure.
 */
const REFUND_ACCOUNT_READ_MS = 2_000;
```

After `const ENDED_MEMORY_MS = 10 * 60_000;` add:

```ts
/** What the `409` tells the buyer (spec §7.1, §7.3). */
const REFUND_ACCOUNT_CLOSED =
  "The buyer's refund account is closed, so this close cannot pay the refund. The session goes on. To be refunded for the unused time, recreate the account and close again before the paid time ends; otherwise the whole paid time is charged.";
```

Before `performClose`, add:

```ts
  /**
   * Whether a close failed because the buyer's `refund_to` is gone (spec §4.3, §7.3): before `paid_until`, a close that
   * pays a residual to a refund account that no longer exists fails. The gate learns it from the failure: it reads
   * `refund_to` only once a close has failed in simulation, before `paid_until` on its session clock. It does not check
   * before each close: that would add a read to every close; whether a close pays `refund_to` depends on the chain's clock
   * when it runs, which can lag the gate's, so near `paid_until` such a check would refuse closes that land; and the buyer
   * can close or recreate the account between the read and the close, so the handling here would be needed whatever.
   * The facilitator's simulation already ran the program against the chain's state; this read only names the cause. A
   * read that fails, or has not answered within `REFUND_ACCOUNT_READ_MS`, names nothing: the close is then answered as any
   * other failure.
   */
  async function refundAccountClosed(tracked: Tracked<U>): Promise<boolean> {
    if (sessionClock() >= Number(tracked.paidUntil) * 1000) return false;
    try {
      const refundTo = await associatedTokenAddress(tracked.stored.refundOwner, tracked.stored.mint);
      const gone = await within(config.chain.accountGone(refundTo), REFUND_ACCOUNT_READ_MS);
      if (gone === undefined) {
        logError(new Error(`the read of the refund account did not answer within ${REFUND_ACCOUNT_READ_MS} ms`));
        return false;
      }
      return gone;
    } catch (error) {
      logError(error);
      return false;
    }
  }
```

In `performClose`, replace:

```ts
    if (!settled.success) {
      if (settled.errorReason === "settlement_pending") return { status: 202, body: { transaction: settled.transaction }, ended: false };
      const body = { error: settled.errorReason ?? "settlement_failed", message: settled.errorMessage };
```

with:

```ts
    if (!settled.success) {
      if (settled.errorReason === "settlement_pending") return { status: 202, body: { transaction: settled.transaction }, ended: false };
      // The session continues, and nothing sends this close again, except in an outage, whose close
      // is retried (spec §7.3).
      if (settled.errorReason === "simulation_failed" && (await refundAccountClosed(tracked))) {
        log({ event: "refund_account_closed", session });
        return { status: 409, body: { error: "refund_account_closed", message: REFUND_ACCOUNT_CLOSED }, ended: false };
      }
      const body = { error: settled.errorReason ?? "settlement_failed", message: settled.errorMessage };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm --filter @lxfoundry/stint-gate exec vitest run`
Expected: PASS, the new file and every other file of the gate.

- [ ] **Step 5: Commit (commit level)**

Run `pnpm typecheck && pnpm test`. Expected: PASS.

```bash
git add packages/gate/src/gate.ts packages/gate/test/refund-account.test.ts
git commit -m "Answer a close that would refund a closed refund account with 409"
```

---

### Task 3: The harness closes a buyer's USDC account

**Files:**
- Modify: `conformance/src/types.ts`
- Modify: `e2e/src/targets/direct.ts`
- Test: `e2e/test/direct-chain.test.ts`

**Interfaces:**
- Produces: `DirectChain.closeUsdcAccount(buyer: Buyer): Promise<void>`.

- [ ] **Step 1: Write the failing test**

In `e2e/test/direct-chain.test.ts`, after the test "gives the rent of a reclaimed account back to the direct chain's fee
payer" (it uses `fundedKey`, `directChainPaidBy`, `buyerWith` and `balanceOf`, which the file defines), add:

```ts
  it("closes a buyer's USDC account, its balance and its rent going to the fee payer, so that the program finds it gone", async () => {
    const payer = await fundedKey();
    const chain = directChainPaidBy(payer);
    const buyer = await buyerWith(25_000n);
    const before = await balanceOf(payer.address);

    await chain.closeUsdcAccount(buyer);

    expect((await fetchMaybeToken(stack.network.rpc, buyer.usdcAccount, { commitment: "confirmed" })).exists).toBe(false);
    const payerUsdc = await associatedTokenAddress(payer.address, USDC_DEVNET_MINT);
    expect((await fetchToken(stack.network.rpc, payerUsdc, { commitment: "confirmed" })).data.amount).toBe(25_000n);
    // The fee payer's own USDC account costs the rent the buyer's gives back: only the fee of two signatures is spent.
    expect((await balanceOf(payer.address)) - before).toBe(-10_000n);

    // A second call finds nothing to close, and sends nothing.
    await chain.closeUsdcAccount(buyer);
    expect((await balanceOf(payer.address)) - before).toBe(-10_000n);
  });
```

Add `associatedTokenAddress` to the file's import from `@lxfoundry/stint-x402`, which becomes
`import { associatedTokenAddress, fetchClosedEvent, lamportBalances, tokenBalanceChanges } from "@lxfoundry/stint-x402";`.

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm --filter @lxfoundry/stint-e2e test direct-chain.test.ts -t "closes a buyer's USDC account"`
Expected: FAIL, `closeUsdcAccount` is not a function.

- [ ] **Step 3: Declare it**

In `conformance/src/types.ts`, in `DirectChain`, after `topUp`:

```ts
  /**
   * Closes `buyer`'s USDC account, as a buyer may (spec §4.3, scenario 21): what it holds goes to the harness's fee
   * payer's USDC account, which is created if it does not exist, and its rent to the fee payer. The program then finds
   * the account gone: the address holds nothing, or a System-owned account. The buyer signs as the owner; the fee payer
   * pays the fee. Does nothing if the account is already closed.
   */
  closeUsdcAccount(buyer: Buyer): Promise<void>;
```

- [ ] **Step 4: Implement it**

In `e2e/src/targets/direct.ts`, in the object `createDirectChain` returns, after `topUp`:

```ts
    async closeUsdcAccount(buyer) {
      const destination = await associatedTokenAddress(feePayer.address, USDC_DEVNET_MINT);
      // A node that lags can show an older balance than the account holds, right after a transfer out of it, and then the
      // transfer or the close fails: the balance is read again, after a pause, and the close tried once more.
      for (let attempt = 1; ; attempt++) {
        const held = await fetchMaybeToken(rpc, buyer.usdcAccount, { commitment: "confirmed" });
        if (!held.exists) return;
        const instructions: Instruction[] = [
          await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: feePayer, owner: feePayer.address, mint: USDC_DEVNET_MINT }),
        ];
        if (held.data.amount > 0n) {
          instructions.push(
            getTransferCheckedInstruction({
              source: buyer.usdcAccount,
              mint: USDC_DEVNET_MINT,
              destination,
              authority: buyer.signer,
              amount: held.data.amount,
              decimals: USDC_DECIMALS,
            }),
          );
        }
        instructions.push(getCloseAccountInstruction({ account: buyer.usdcAccount, destination: feePayer.address, owner: buyer.signer }));
        try {
          await sendInstructions(rpc, feePayer, instructions, send);
          return;
        } catch (error) {
          if (attempt >= 2) throw error;
          await new Promise((resolve) => setTimeout(resolve, RECLAIM_RETRY_MS));
        }
      }
    },
```

Update the comment on `RECLAIM_RETRY_MS` to: "How long `OtherMint.reclaim` and `closeUsdcAccount` wait before they read a
balance again that a node may have shown stale."

On devnet the fee payer is the funding key, which lent the buyer its USDC and paid its account's rent: both come back to
it, so the run's balance is unchanged.

- [ ] **Step 5: Run it to verify it passes**

Run: `pnpm typecheck && pnpm --filter @lxfoundry/stint-e2e test direct-chain.test.ts`
Expected: PASS, the whole file.

- [ ] **Step 6: Commit (commit level)**

Run `pnpm typecheck && pnpm test`. Expected: PASS.

```bash
git add conformance/src/types.ts e2e/src/targets/direct.ts e2e/test/direct-chain.test.ts
git commit -m "Let the harness close a buyer's USDC account"
```

---

### Task 4: Scenario 21, made required

**Files:**
- Create: `conformance/src/scenarios/21-refund-account-closed.ts`
- Modify: `conformance/src/catalogue.ts`
- Test: `conformance/test/catalogue.test.ts`

**Interfaces:**
- Consumes: the gate's `409` (Task 2), `DirectChain.closeUsdcAccount` (Task 3); `tokenFor` and `closeWith` from
  `conformance/src/tokens.ts`; `awaitClose`, `readOpenedSession`, `assertRentReturned`.
- Produces: `refundAccountClosed(context: ScenarioContext): Promise<void>`.

- [ ] **Step 1: Make the catalogue test expect 21 required**

In `conformance/test/catalogue.test.ts`, `REQUIRED` becomes:

```ts
const REQUIRED = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 24, 25, 26, 30, 32, 34, 35, 36];
```

Run: `pnpm --filter @lxfoundry/stint-conformance exec vitest run test/catalogue.test.ts`
Expected: FAIL, scenario 21 is pending.

- [ ] **Step 2: Write the scenario**

Create `conformance/src/scenarios/21-refund-account-closed.ts`:

```ts
import { CloseKind, fetchMaybeSession } from "@lxfoundry/stint-program-client";
import { associatedTokenAddress, lamportBalances, tokenBalanceChanges } from "@lxfoundry/stint-x402";
import { expectEqual, expectTrue, sleep, waitFor } from "../assert.js";
import { awaitClose } from "../closes.js";
import { buyerClient, closePollMs, sessionSeconds } from "../helpers.js";
import { readUntil } from "../reads.js";
import { readOpenedSession } from "../sessions.js";
import { closeWith, tokenFor } from "../tokens.js";
import type { ScenarioContext } from "../types.js";
import { assertRentReturned } from "./22-example-agent-task.js";

/** How long the scenario watches the connection after the refused close: a drop would show within it. */
const KEPT_WAIT_MS = 1_000;
/** The stray transfer: one base unit, below the rate, so it buys no time and is still in the vault at the end. */
const STRAY = 1n;

/**
 * Scenario 21 (spec §12.7): the buyer closes its refund account after sending one base unit to the vault, then asks the
 * gate to close. The close would refund the closed account, so the gate refuses it with `409 refund_account_closed`,
 * keeps the connection, and sends no close of its own until the paid time ends. The session is closed at expiry with
 * `AtExpiry`: the receiver is paid the deposit, and the residual, the stray unit, is redirected to it.
 */
export async function refundAccountClosed(context: ScenarioContext): Promise<void> {
  const direct = context.direct;
  if (!direct) throw new Error("scenario 21 needs a target that provides direct chain access");
  const buyer = await context.newBuyer(50_000n); // the session costs 30,000 (40,000 on devnet)
  // Two transactions and a close come between the open and the 2 s margin before paid_until: on devnet each can take
  // several seconds, and the account's close is retried once after a 2 s pause when a node shows a stale balance.
  const session = await buyerClient(buyer).open(context.gateUrl, { seconds: sessionSeconds(context.target, 30) });
  const stored = await readOpenedSession(context, session.id);
  const vault = await associatedTokenAddress(session.id, stored.mint);
  const refundTo = await associatedTokenAddress(stored.refundOwner, stored.mint);
  expectEqual(refundTo, buyer.usdcAccount, "the session refunds the buyer's USDC account");
  const paidUntilMs = session.paidUntil * 1_000;
  const readSession = () => fetchMaybeSession(context.rpc, session.id, { commitment: "confirmed" });

  const socket = await session.connect();
  let code: number | undefined;
  socket.on("close", (closeCode) => {
    code = closeCode;
  });
  socket.on("error", () => {});
  try {
    await context.sendUsdc(buyer, vault, STRAY);
    await direct.closeUsdcAccount(buyer);
    // The gate reads the account from its own node, which can be another one: this narrows the window in which a node that lags
    // still shows the account to the gate, and the close would be answered 502, not 409.
    const readAccount = () => context.rpc.getAccountInfo(buyer.usdcAccount, { encoding: "base64", commitment: "confirmed" }).send();
    const closed = await readUntil(context.readRetry, readAccount, (read) => read.value === null);
    expectTrue(closed.value === null, "the node shows the buyer's USDC account closed before the close is asked");

    expectTrue(Date.now() < paidUntilMs - 2_000, "the close is asked at least 2 s before paid_until: the steps before it took too long");
    const refused = await closeWith(context.gateUrl, session.id, await tokenFor(buyer.signer, context.gateUrl, session.id, "close"));
    expectEqual(refused.status, 409, "the gate refuses the close");
    expectEqual((refused.body as { error?: unknown }).error, "refund_account_closed", "and names the closed refund account");
    await sleep(KEPT_WAIT_MS);
    expectEqual(code, undefined, "the connection stays open: the session continues");
    expectTrue((await readSession()).exists, "and the session is still open on-chain");

    await waitFor(
      () => code !== undefined,
      Math.max(1_000, paidUntilMs + 30_000 - Date.now()),
      "the connection is closed within 30 s of paid_until",
    );
    expectEqual(code, 4402, "the connection is dropped with 4402 when the paid time ends");
  } finally {
    socket.terminate();
  }

  const found = await awaitClose(context.rpc, session.id, context.readRetry, 15_000, "the expiry close is on-chain", closePollMs(context.target));
  const { event } = found;
  // A Standard close sent again from paid_until on would land, the residual redirected: its kind would show it.
  expectEqual(event.kind, CloseKind.AtExpiry, "the session is closed at expiry with AtExpiry: the refused close was not sent again");
  expectTrue(event.at >= event.paidUntil, "the chain's clock had reached paid_until at the close");
  expectEqual(event.claimed + event.owed, stored.deposited, "the receiver is paid the whole deposit");
  expectEqual(event.redirected, STRAY, "the stray base unit is redirected to the receiver, since the refund account is gone");
  expectEqual(event.refunded, 0n, "nothing is refunded");
  const changes = await tokenBalanceChanges(context.rpc, found.signature, context.readRetry);
  const receiverToken = await associatedTokenAddress(stored.receiver, stored.mint);
  expectEqual(changes.get(receiverToken), event.owed + event.redirected, "the receiver's gain in the close");
  expectEqual(changes.get(buyer.usdcAccount) ?? 0n, 0n, "the buyer's closed account gains nothing");
  assertRentReturned(await lamportBalances(context.rpc, found.signature, context.readRetry), {
    rentPayer: stored.rentPayer,
    session: session.id,
    vault,
  });
  expectTrue(!(await readUntil(context.readRetry, readSession, (read) => !read.exists)).exists, "the session account is closed");
}
```

The scenario does not assert who signed the expiry close: the gate's end timer and the facilitator's sweeper both close
with `AtExpiry`, and either may land first.

- [ ] **Step 3: Make it required**

In `conformance/src/catalogue.ts`, add after the import of `otherMintRefused`:

```ts
import { refundAccountClosed } from "./scenarios/21-refund-account-closed.js";
```

and replace:

```ts
  pending(21, "Refund account closed, a stray base unit, then expiry"),
```

with:

```ts
  required(21, "Refund account closed, a stray base unit, then expiry", refundAccountClosed),
```

The scenario needs no capability, as scenario 16 needs none: it throws without `context.direct`.

- [ ] **Step 4: Run it**

Run:

```bash
pnpm --filter @lxfoundry/stint-conformance exec vitest run test/catalogue.test.ts
pnpm e2e:local --only=21
```

Expected: PASS; scenario 21 passes on `local` in about 32 s.

- [ ] **Step 5: Commit (commit level)**

Run `pnpm typecheck && pnpm test`, then `pnpm e2e:local --only=1,3,21` (the gate's close and expiry paths). Expected:
PASS.

```bash
git add conformance/src/scenarios/21-refund-account-closed.ts conformance/src/catalogue.ts conformance/test/catalogue.test.ts
git commit -m "Run scenario 21, a close refused because the refund account is closed, as required"
```

---

### Task 5: The spec, the README and the plans

**Files:**
- Modify: `docs/specs/stint-system.md`, `README.md`, `docs/plans/README.md`

- [ ] **Step 1: Section 7.1**

In the row of `POST /sessions/:id/close`, replace:

```markdown
`409 refund_account_closed` (the buyer's `refund_to` is closed and the close would pay it) |
```

with:

```markdown
`409 {error: "refund_account_closed", message}` (the buyer's `refund_to` is closed and the close would pay it; the session continues: section 7.3) |
```

- [ ] **Step 2: Section 7.3**

Replace the row:

```markdown
| A close before `paid_until` fails because the buyer's `refund_to` is closed and the close pays it | Do not retry. The session settles at expiry with `AtExpiry`, which pays any residual to the receiver (section 4.3) | — |
```

with:

```markdown
| A close before `paid_until` fails because the buyer's `refund_to` is closed and the close pays it | The gate learns it from the failure. When the facilitator answers a close `simulation_failed` before `paid_until` on the gate's session clock, the gate reads `refund_to` at `confirmed`: if no account is there, or the System program owns it (section 4.3), the buyer's close is answered `409 refund_account_closed`; otherwise `502`, and so is a read that fails or takes more than 2 seconds. The gate does not work out whether the close had anything to refund: when it had nothing, a close that failed for another reason is still answered `409` while `refund_to` is gone, and a later close lands once that other cause clears. Keep the connections, and do not retry: a failed idle close leaves the session to run to the end of its paid time, and the buyer's next close is tried anew, so it lands if the buyer has recreated the account. The session settles at expiry with `AtExpiry`, which pays any residual to the receiver (section 4.3). In an outage, the row "A session in outage" applies. The gate does not check `refund_to` before each close: that would add a read to every close for a rare case; whether a close pays `refund_to` depends on the chain's clock when it runs, which can lag the gate's, so near `paid_until` such a check would refuse closes that land; and the buyer can close or recreate the account between the read and the close, so a close the check let through can still fail this way. The facilitator's simulation already runs the program against the chain's state before anything is signed or sent; the read after it only names the cause | — |
```

- [ ] **Step 3: Sections 12.2 and 12.7**

In 12.2, after the paragraph that ends "so that only the mint differs from the gate's terms (S5).", add:

```markdown
**A closed refund account** (scenario 21). The harness closes a buyer's USDC account for it: what the account holds
goes to a key of the harness, and so does its rent. The program then finds the account gone (section 4.3). The buyer
signs as the account's owner, and the harness pays the fee.
```

In 12.7, the row of scenario 21 becomes:

```markdown
| 21 | The buyer sends one base unit to the vault, closes its refund account, asks the gate to close, then lets the session expire | — | The close request gets `409 refund_account_closed`; the connection stays open, and the gate does not send that close again. Closed at expiry with `AtExpiry`, and the connection dropped with `4402`; the receiver is paid the deposit, the residual (the stray unit) is redirected to it; the rent returns to the rent payer |
```

- [ ] **Step 4: The README**

In "Status", after the sentence "A resource can also end a session through the gate's private admin port, with the same
waiver.", add:

```markdown
A buyer that has closed its refund account gets `409 refund_account_closed` on a close that would refund it, and its
session goes on. To be refunded for the unused time, it recreates the account and closes again before the paid time
ends; otherwise the whole paid time is charged.
```

In "Before a production release", delete the row:

```markdown
| Account edge cases | Answer `409 refund_account_closed` when the buyer's refund account is gone | 21 | [#32](https://github.com/lxfoundry/stint/issues/32) |
```

- [ ] **Step 5: The plans index**

In `docs/plans/README.md`, the stage 9 row's last cell becomes:

```markdown
[09-refund-account-closed.md](09-refund-account-closed.md) (part 1: `409 refund_account_closed`, scenario 21)
```

- [ ] **Step 6: Commit**

Docs only: no check beyond reading the rendered tables.

```bash
git add docs/specs/stint-system.md README.md docs/plans/README.md
git commit -m "Describe the 409 for a closed refund account in the specification and the README"
```

---

### Task 6: The branch level, and devnet

**Files:**
- Modify: `README.md` (the devnet line)

- [ ] **Step 1: The branch level**

Run:

```bash
pnpm typecheck && pnpm test
pnpm test:e2e
pnpm e2e:local
```

Expected: PASS. Every required scenario passes on `local`, 21 included: 29 required, 0 failed. Run `pnpm e2e:local`
three times in a row; every run passes. `programs/` does not change, so `anchor build` runs only if
`target/deploy/stint.so` is missing.

- [ ] **Step 2: Devnet runs (the operator, with the devnet seed)**

The devnet program does not change. Run `pnpm e2e:devnet` twice. Expected, both times:
- every required scenario passes, 21 included;
- no session and no delegation is left: the clean-ups at start and end report no problem;
- the funding key's USDC is unchanged: the stray base unit goes to the seller's account, which the clean-up empties as
  it does every key of the stack, and `closeUsdcAccount` returns the buyer's balance and rent to the funding key.

- [ ] **Step 3: Record the devnet runs**

In `README.md`, the line "Scenarios 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 25, 26,
30, 32, 34, 35 and 36 pass on devnet." becomes "Scenarios 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19,
20, 21, 22, 24, 25, 26, 30, 32, 34, 35 and 36 pass on devnet."

Put the two reports' counts in the PR's description.

```bash
git add README.md
git commit -m "Record scenario 21 on devnet"
```

## Done when

- [ ] `GateChain.accountGone` reads "no account, or System-owned" at `confirmed`, in `createRpcChain` and every fake.
- [ ] A close that fails with `simulation_failed` before `paid_until`, with `refund_to` gone, is answered
      `409 refund_account_closed`; the connections and the session are kept; nothing sends that close again; the
      buyer's next close is tried anew. Any other failure, a close from `paid_until` on, or a read that fails or takes more than 2 seconds is
      `502`.
- [ ] During an outage, the buyer's close gets the `409` and the outage close is still tried again.
- [ ] `DirectChain.closeUsdcAccount` closes a buyer's USDC account on `local` and devnet, with its balance and rent back
      to the harness.
- [ ] Scenario 21 is `required` and passes on `local`, three runs in a row, with every earlier required scenario.
- [ ] `pnpm e2e:devnet` passes twice with scenario 21, and the README's devnet line names it.
- [ ] The spec (sections 7.1, 7.3, 12.2, 12.7) and the README describe what was built, the reasons for reading
      `refund_to` after the failure included.
- [ ] `pnpm typecheck`, `pnpm test` and CI are green on the branch; the PR is reviewed and merged, closing #32.
