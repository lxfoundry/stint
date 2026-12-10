# Stage 8, Part 1: The Resource Outage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or
> executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** When the resource behind the gate fails, the buyer pays only for the time served
([#30](https://github.com/lxfoundry/stint/issues/30)). The program accepts `close(WaiveMinimum)` signed by the receiver
authorizer. The gate closes a session with it in two cases:
- the resource reports an outage: the gate drops the connections with `4503`, then closes;
- `provision()` fails for a session just paid for: the gate closes, then answers the open
  `503 resource_unavailable` with the close's amounts.

The client reads that `503` as final. Scenario 10, "Resource outage", becomes `required` and passes on `local` and on
devnet.

**Architecture:**
- **Program:** in `close.rs`, the refusal of `WaiveMinimum` becomes a signer check: the receiver authorizer, and
  nobody else, at any moment. `WaiveMinimum` then charges `elapsed` alone, which `maths::close_amounts` already
  computes. The account layout and the IDL are unchanged.
- **Gate, outage state:** a session enters outage once, through a new `Gate.reportOutage(session)` or a failed
  `provision()`. From then on:
  - its connections are dropped with `4503` and its idle timer stops;
  - an outage close (`WaiveMinimum`, reason `outage`, code `4503`) is sent at once;
  - a close that does not end the session is tried again on the end timer's waits;
  - every `Standard` close the gate makes (the buyer's) is sent as `WaiveMinimum`;
  - a connect is answered `503`, and a top-up `503 resource_unavailable`.

  #31's admin close is meant to reuse this machinery with a plan of its own.
- **Gate, failed provisioning:** `provision` no longer throws away a session whose `provision()` failed. The session
  is tracked without an upstream, enters outage at once, whatever `closeOnOutage` says, and the open waits for the
  first outage close to answer `503`.
- **Client:** `open()` turns `503 resource_unavailable` into a `StintError` that says so. When the close is confirmed,
  only what it paid stays locked in the period budget.
- **Harness:**
  - the example stream takes an optional `adapter` and exposes its `gate`;
  - `StackControl` gains `reportOutage(session)`, and `startGate({ provisionFails: true })` starts a gate whose
    resource cannot start;
  - scenario 10 runs both halves.

**Tech Stack:** Rust 1.99.1 and Anchor 1.2.1 for the program; TypeScript 7.0.2, vitest 5.0.5, `@solana/kit` 8.5.0,
`ws`; LiteSVM for the program tests; Surfpool 1.6.1 and Kora 2.0.5 for the scenarios.

**Spec:** `docs/specs/stint-system.md`:
- section 4.3 (the close table, row `WaiveMinimum`);
- section 7.1 (the routes' answers);
- section 7.3 (the rows "`provision()` fails" and "Resource outage");
- sections 7.4 to 7.6 (`4503`, `closeOnOutage`, the adapter);
- section 9.3 (the client after paying);
- sections 12.1, 12.2 and 12.7 (the program tests, stack control, scenario 10).

**Base:** `main`. Branch `feat/resource-outage` from it.

## Global Constraints

- Platform: Linux x86-64; on Windows, everything runs inside WSL 2. Run every command from the repository root,
  inside WSL. Keep scratch files under the home directory or a git-ignored folder of the repository, not `/tmp`.
- **Devnet only.** No transaction from this repository's code or scripts reaches another network.
- Transactions are version 0, without address lookup tables (spec section 3.5).
- Amounts are `bigint` in TypeScript, never `number`; amounts in JSON bodies are decimal strings.
- **No secrets, ever, in any commit.** Keypair files are named by path; never print a key's contents. An RPC URL may
  carry an API key: never print one.
- **Only the receiver authorizer waives the minimum.** `WaiveMinimum` signed by any other key fails with
  `Unauthorized`, before and after `paid_until`. `Standard` and `AtExpiry` are unchanged.
- **`WaiveMinimum` charges `elapsed` alone:** `min(deposited, rate × elapsed)`. That is what `AtExpiry` charges from
  `paid_until` on, and less than `Standard` before `min_seconds`.
- **The facilitator does not change.** A gate's close through `/settle` already accepts any kind when the receiver
  authorizer signs it. The sponsored close (`closeUrl`) keeps refusing `WaiveMinimum`, since the buyer signs it.
- **`closeOnOutage: false` affects only a reported outage.** A failed `provision()` closes with `WaiveMinimum` whatever
  its value: the buyer paid for a resource that never started.
- **A stopped gate closes nothing** (`Gate.close()`): a session in outage on a stopped gate is left to the sweeper, and
  an outage reported to a stopped gate is answered `unknown`.
- Scenario statuses follow the ratchet of spec section 12.2: scenario 10 is already `pending`, becomes `required` in
  the commit where it first passes on `local`, and never goes back.
- Test first: write the failing test, run it, implement, run it again, commit.
- Commit messages are neutral, technical and in the present tense.
- After any change under `programs/`, run `program_autofixer` (the Solana docs MCP) on the changed file and address its
  critical and high findings before committing. Send it only the program's own code.

## What this builds, and what it leaves out

**Builds:**
- `close(WaiveMinimum)` in the program, with LiteSVM tests for each signer and a waiver after a claim;
- the gate's outage state, `Gate.reportOutage`, the `4503` close code, and tracking of a session whose `provision()`
  failed;
- the client's handling of `503 resource_unavailable` after an open;
- the example stream's `adapter` option and `gate` member, the harness's `reportOutage` and `provisionFails`;
- scenario 10, `required`;
- the spec, the README, and a devnet upgrade.

**Leaves out:**
- **The admin port** ([#31](https://github.com/lxfoundry/stint/issues/31)): `POST /admin/sessions/:id/close` and its
  authentication, the second part of stage 8. It reuses the outage machinery built here: a close plan with
  `WaiveMinimum`, reason `admin` and code `4410`.
- **Outage detection in proxy mode.** There is no proxy mode yet. When it comes, the gate reports an outage itself
  when the upstream fails. Until then, in middleware mode, the application is the one that knows.
- **Recovery.** A session in outage stays in outage until it ends: the resource cannot report that it is back.
- **A charge that stops at the outage.** The charge runs to the close that lands. A retried close costs the buyer the
  time until it lands. The program cannot know when the resource failed, and the gate's retries are bounded by the end
  timer's waits.

## File structure

| File | Change | Responsibility |
|---|---|---|
| `programs/stint/src/instructions/close.rs` | Modify | `WaiveMinimum`: the receiver authorizer only, charging `elapsed` |
| `packages/program-client/test/program/close.test.ts` | Modify | LiteSVM tests of `WaiveMinimum` |
| `packages/gate/src/types.ts` | Modify | `CLOSE_CODES.RESOURCE_UNAVAILABLE`, `OutageOutcome`, the `closeOnOutage` and adapter docs |
| `packages/gate/src/gate.ts` | Modify | The outage state, `reportOutage`, the retries, the failed provisioning, the `503`s |
| `packages/gate/src/index.ts` | Modify | Exports `OutageOutcome` |
| `packages/gate/test/harness.ts` | Modify | `closeKindOf` moves here; `closeOnOutage` among the options |
| `packages/gate/test/outage.test.ts` | Create | Unit tests of the outage and of a failed `provision()` |
| `packages/gate/test/lifecycle.test.ts`, `packages/gate/test/gate.test.ts` | Modify | Import `closeKindOf`; the old "500 when the resource throws" test goes |
| `packages/client/src/client.ts` | Modify | `open()` reads `503 resource_unavailable` |
| `packages/client/test/gate.ts`, `packages/client/test/client.test.ts` | Modify | `provisionFails` on the test gate; the client's tests |
| `examples/solana-stream/src/server.ts`, `examples/solana-stream/test/server.test.ts` | Modify | The `adapter` option and the `gate` member |
| `conformance/src/types.ts` | Modify | `GateStartOptions.provisionFails`, `OutageReport`, `StackControl.reportOutage` |
| `conformance/test/expired-session-nobody-closes.test.ts`, `conformance/test/gate-and-facilitator-unreachable.test.ts` | Modify | Their fake stacks gain `reportOutage` |
| `e2e/src/targets/services.ts`, `e2e/src/targets/local.ts`, `e2e/src/targets/devnet.ts`, `e2e/test/services.test.ts` | Modify | A gate whose resource cannot start; `reportOutage` wired to the current gate |
| `conformance/src/scenarios/10-resource-outage.ts` | Create | Scenario 10 and `whileProvisionFails` |
| `conformance/test/resource-outage.test.ts` | Create | Unit test of `whileProvisionFails` |
| `conformance/src/catalogue.ts`, `conformance/test/catalogue.test.ts` | Modify | Scenario 10 required |
| `docs/specs/stint-system.md`, `README.md`, `docs/plans/README.md` | Modify | What was built |

---

### Task 1: `close(WaiveMinimum)` in the program

**Files:**
- Modify: `programs/stint/src/instructions/close.rs`
- Test: `packages/program-client/test/program/close.test.ts`

**Interfaces:**
- Produces: `close` with `kind = WaiveMinimum` succeeds when `closer == session.receiver_authorizer`, at any time, and
  charges `min(deposited, rate × elapsed)`. Any other closer fails with `Unauthorized` (error code
  `STINT_ERROR__UNAUTHORIZED`). The `Closed` event's `kind` is `WaiveMinimum`. The IDL and the generated client do not
  change.

- [ ] **Step 1: Replace the refusal test with the tests of `WaiveMinimum`**

In `packages/program-client/test/program/close.test.ts`, delete the test
`it.each([8n, 30n])("refuses kind WaiveMinimum with InvalidTerms, %s s after the start", …)` at the end of the
`close (Standard)` block. Remove `STINT_ERROR__INVALID_TERMS` from the import list: nothing else in the file uses it.
Add `type Address` to the import from `@solana/kit`. Then add this block between `describe("close (Standard)", …)` and `describe("close (AtExpiry)", …)`:

```ts
describe("close (WaiveMinimum)", () => {
  let fixture: Fixture;
  let buyer: Wallet;
  let startedAt: bigint;

  beforeEach(async () => {
    fixture = await Fixture.create();
    buyer = await fixture.wallet(1_000_000n);
    startedAt = fixture.now();
  });

  /** Opens 30 s at 1,000 per second (minimum 5 s), then moves the clock `seconds` forward. */
  async function openAndWait(seconds: bigint, refundOwner?: Wallet) {
    const opened = await fixture.open({
      authority: buyer,
      deposit: 30_000n,
      ...(refundOwner ? { refundOwner: refundOwner.signer.address } : {}),
    });
    expect(opened.sent.ok, opened.sent.logs.join("\n")).toBe(true);
    fixture.setNow(startedAt + seconds);
    return opened;
  }

  const waive = (session: Address, closer = fixture.receiverAuthorizer) =>
    fixture.close({ session, closer, kind: CloseKind.WaiveMinimum });

  it("by the receiver authorizer before minSeconds: charges the elapsed time alone, refunds the rest, returns the rent", async () => {
    const { session, vault } = await openAndWait(2n);
    const buyerBefore = fixture.tokenAmount(buyer.token)!;
    const rentBefore = fixture.lamportsOf(fixture.rentPayer.address);
    const deposits = fixture.lamportsOf(session) + fixture.lamportsOf(vault);

    const sent = await waive(session);
    expect(sent.ok, sent.logs.join("\n")).toBe(true);

    // A Standard close would charge minSeconds: 5,000.
    expect(fixture.tokenAmount(fixture.seller.token)).toBe(2_000n);
    expect(fixture.tokenAmount(buyer.token)! - buyerBefore).toBe(28_000n);
    expect(fixture.exists(session)).toBe(false);
    expect(fixture.exists(vault)).toBe(false);
    expect(fixture.lamportsOf(fixture.rentPayer.address) - rentBefore).toBe(deposits);
    expect(findClosedEvent(sent.inner)).toMatchObject({
      session,
      kind: CloseKind.WaiveMinimum,
      claimed: 0n,
      owed: 2_000n,
      refunded: 28_000n,
      redirected: 0n,
      closedBy: fixture.receiverAuthorizer.address,
      paidUntil: startedAt + 30n,
      at: startedAt + 2n,
    });
  });

  it("charges nothing in the second of the open, and skips the receiver's transfer of zero", async () => {
    const { session } = await openAndWait(0n);
    const buyerBefore = fixture.tokenAmount(buyer.token)!;
    const sent = await waive(session);
    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    expect(fixture.tokenAmount(fixture.seller.token)).toBe(0n);
    expect(fixture.tokenAmount(buyer.token)! - buyerBefore).toBe(30_000n);
    expect(findClosedEvent(sent.inner)).toMatchObject({ kind: CloseKind.WaiveMinimum, owed: 0n, refunded: 30_000n });
  });

  it("after a claim, pays only the elapsed time not yet claimed", async () => {
    const { session } = await openAndWait(3n);
    const claimed = await fixture.claim({ session });
    expect(claimed.ok, claimed.logs.join("\n")).toBe(true);
    fixture.setNow(startedAt + 4n);

    const sent = await waive(session);
    expect(sent.ok, sent.logs.join("\n")).toBe(true);

    // 4 s in all: 3,000 by the claim, 1,000 by the close. A Standard close would bring the total to 5,000.
    expect(fixture.tokenAmount(fixture.seller.token)).toBe(4_000n);
    expect(findClosedEvent(sent.inner)).toMatchObject({ kind: CloseKind.WaiveMinimum, claimed: 3_000n, owed: 1_000n, refunded: 26_000n });
  });

  it("from paid_until on, charges the whole covered time, as AtExpiry does", async () => {
    const { session } = await openAndWait(40n);
    const sent = await waive(session);
    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    expect(findClosedEvent(sent.inner)).toMatchObject({ kind: CloseKind.WaiveMinimum, owed: 30_000n, refunded: 0n, at: startedAt + 40n });
  });

  it.each([2n, 40n])("refuses the authority, the refund owner and any other key with Unauthorized, %s s after the start", async (seconds) => {
    const owner = await fixture.wallet(0n);
    const { session, vault } = await openAndWait(seconds, owner);

    for (const closer of [buyer.signer, owner.signer, await generateKeyPairSigner()]) {
      const sent = await waive(session, closer);
      expect(sent.errorCode).toBe(STINT_ERROR__UNAUTHORIZED);
    }

    expect(fixture.exists(session)).toBe(true);
    expect(fixture.tokenAmount(vault)).toBe(30_000n);
  });
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `anchor build && pnpm --filter @lxfoundry/stint-program-client test test/program/close.test.ts`

Expected: the four tests that waive with the receiver authorizer FAIL (`sent.ok` is false, the logs show
`InvalidTerms`). The `Unauthorized` test also FAILS: `errorCode` is the `InvalidTerms` code, since the kind is refused
before the closer is looked at.

- [ ] **Step 3: Implement**

In `programs/stint/src/instructions/close.rs`, delete the first two lines of `close_handler`:

```rust
    // `WaiveMinimum` is not supported yet: it is refused rather than guessed at.
    require!(kind != CloseKind::WaiveMinimum, StintError::InvalidTerms);
```

After the `AtExpiry` check (`if kind == CloseKind::AtExpiry { … }`), insert:

```rust
    // `WaiveMinimum` charges the elapsed time alone, at any moment, so only the receiver authorizer, which acts for the
    // receiver, may give up the minimum charge (spec section 4.3). The gate sends it when its resource fails.
    if kind == CloseKind::WaiveMinimum {
        require!(closer == session.receiver_authorizer, StintError::Unauthorized);
    }
```

Replace:

```rust
    // `AtExpiry` charges the elapsed time alone: from `paid_until` on, that is the whole covered time.
    let waive_minimum = kind == CloseKind::AtExpiry;
```

with:

```rust
    // `AtExpiry` charges the elapsed time alone: from `paid_until` on, that is the whole covered time. `WaiveMinimum`
    // charges it at any moment.
    let waive_minimum = kind == CloseKind::AtExpiry || kind == CloseKind::WaiveMinimum;
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `anchor build && cargo test -p stint && pnpm --filter @lxfoundry/stint-program-client test`

Expected: PASS, the whole program-client package included.

- [ ] **Step 5: Check that the generated client has not changed**

Run: `pnpm generate:client && git status --short packages/program-client/src/generated`

Expected: no output. The instruction's accounts, arguments and docs are unchanged.

- [ ] **Step 6: `program_autofixer`**

Call `program_autofixer` with the content of `programs/stint/src/instructions/close.rs`,
`filename: "close.rs"`, `framework: "anchor"`. Address every critical and high finding, then call it again until
`require_another_tool_call_after_fixing` is false. Re-run Step 4 after any change.

- [ ] **Step 7: Commit**

```bash
git add programs/stint/src/instructions/close.rs packages/program-client/test/program/close.test.ts
git commit -m "Accept a WaiveMinimum close signed by the receiver authorizer"
```

---

### Task 2: The outage state in the gate, and `reportOutage`

**Files:**
- Modify: `packages/gate/src/types.ts`, `packages/gate/src/gate.ts`, `packages/gate/src/index.ts`,
  `packages/gate/test/harness.ts`, `packages/gate/test/lifecycle.test.ts`
- Create: `packages/gate/test/outage.test.ts`

**Interfaces:**
- Consumes: the program's `WaiveMinimum` (Task 1), through the existing close path (`performClose`, which sends the
  kind its plan names).
- Produces:
  - `CLOSE_CODES.RESOURCE_UNAVAILABLE = 4503`;
  - `type OutageOutcome = "closed" | "closing" | "ignored" | "unknown"`, exported from `@lxfoundry/stint-gate`;
  - `Gate.reportOutage(session: Address): Promise<OutageOutcome>`;
  - inside `createGate`: `startOutage(tracked): Promise<CloseOutcome | undefined>`, which Task 3 calls for a failed
    `provision()`; the `Tracked.outage` field (the latest attempt of the outage close), which Task 3 reads.
- Test helpers: `closeKindOf(payload): CloseKind` is exported from `packages/gate/test/harness.ts`; `startHarness`
  accepts `closeOnOutage`.

- [ ] **Step 1: Move `closeKindOf` into the harness, and let the harness set `closeOnOutage`**

In `packages/gate/test/harness.ts`:
- add `STINT_PROGRAM_ADDRESS` and `parseCloseInstruction` to the import from `@lxfoundry/stint-program-client`, and
  `inspectTransaction` to the import from `@lxfoundry/stint-x402`;
- add, after `NOW_MS`:

```ts
/** The `CloseKind` of the `stint.close` in a close payload, read from the transaction's instruction data. */
export function closeKindOf(payload: PaymentPayload): CloseKind {
  const tx = inspectTransaction(readElapsedPayload(payload)!.transaction)!;
  const close = tx.instructions.find((instruction) => instruction.programAddress === STINT_PROGRAM_ADDRESS)!;
  return parseCloseInstruction(close as Parameters<typeof parseCloseInstruction>[0]).data.kind;
}
```

- change `startHarness`'s parameter type to
  `Pick<GateConfig, "idleCloseSeconds" | "endRetrySeconds" | "readRetry" | "closeOnOutage">`. It is already spread
  into the gate's configuration (`...timings`).

In `packages/gate/test/lifecycle.test.ts`, delete the local `closeKindOf` and import it from `./harness.js`. Remove
from its imports the three that only `closeKindOf` used: `STINT_PROGRAM_ADDRESS`, `parseCloseInstruction` and
`type PaymentPayload`.

Run: `pnpm --filter @lxfoundry/stint-gate test`. Expected: PASS, nothing else changed.

- [ ] **Step 2: Write the failing tests**

Create `packages/gate/test/outage.test.ts`:

```ts
import { generateKeyPairSigner } from "@solana/kit";
import { CloseKind } from "@lxfoundry/stint-program-client";
import { readElapsedPayload } from "@lxfoundry/stint-x402";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NOW_MS, closeKindOf, helpers, startHarness, type Harness } from "./harness.js";

/** The harness's `endRetrySeconds`: the wait before an outage close is tried again, for the first 30 s. */
const RETRY_MS = 3_000;
/** The harness's `idleCloseSeconds`, and the end of its sessions' paid time on the session clock. */
const IDLE_MS = 10_000;
const END_DUE = NOW_MS + 30_000;

describe("a resource outage (spec §7.3, §7.5)", () => {
  let h: Harness;
  const { open, closeWith, settleDown, token, connect, topUpOffers } = helpers(() => h);

  async function stop(harness: Harness): Promise<void> {
    expect(harness.escaped).toEqual([]);
    await harness.gate.close();
    harness.server.closeAllConnections();
    await new Promise((resolve) => harness.server.close(resolve));
  }

  beforeEach(async () => {
    h = await startHarness();
  });

  afterEach(() => stop(h));

  /** The close transactions the gate sent to the facilitator. */
  const closes = () => h.calls.settle.filter((payload) => readElapsedPayload(payload)?.type === "close");
  /** The pending idle timers: a session in outage has none. */
  const idleTimers = () => h.timers.pending.filter((timer) => timer.delayMs === IDLE_MS);
  /** The pending timers that are neither the idle timer nor the end timer: the outage close's retries. */
  const outageTimers = () => h.timers.pending.filter((timer) => timer.delayMs !== IDLE_MS && timer.dueMs !== END_DUE);
  /** Makes the fake facilitator's close wait until the returned function is called. */
  function holdClose(): () => void {
    let release!: () => void;
    h.hold.settleClose = new Promise<void>((resolve) => (release = resolve));
    return release;
  }

  /** An open session with one connection; `closed` resolves with the code the buyer's socket is closed with. */
  async function openConnected() {
    const { session } = await open();
    const { socket } = await connect(session, await token(session, "connect"));
    const closed = new Promise<number>((resolve) => socket!.once("close", (code) => resolve(code)));
    return { session, socket: socket!, closed };
  }

  it("drops the connections with 4503, closes waiving the minimum, and tears down with outage", async () => {
    const { session, closed } = await openConnected();

    expect(await h.gate.reportOutage(session)).toBe("closed");

    expect(await closed).toBe(4503);
    expect(closes().map(closeKindOf)).toEqual([CloseKind.WaiveMinimum]);
    expect(h.calls.teardown).toEqual(["outage"]);
    expect(h.logs).toContainEqual({ event: "outage", session });
    expect(h.timers.pending).toEqual([]);
  });

  it("drops the connections before the close confirms", async () => {
    const { session, closed } = await openConnected();
    const release = holdClose();

    const reported = h.gate.reportOutage(session);

    expect(await closed).toBe(4503);
    expect(h.calls.teardown).toEqual([]);
    release();
    expect(await reported).toBe("closed");
  });

  it("answers unknown for an address it does not track, and for a session that has ended", async () => {
    expect(await h.gate.reportOutage((await generateKeyPairSigner()).address)).toBe("unknown");
    const { session } = await open();
    expect((await closeWith(session)).status).toBe(200);

    expect(await h.gate.reportOutage(session)).toBe("unknown");
    expect(closes()).toHaveLength(1);
  });

  it("answers unknown once the gate has stopped, and closes nothing: the sweeper settles the session", async () => {
    const { session } = await open();
    await h.gate.close();

    expect(await h.gate.reportOutage(session)).toBe("unknown");
    expect(closes()).toEqual([]);
  });

  it("changes nothing when closeOnOutage is false", async () => {
    await stop(h);
    h = await startHarness({ closeOnOutage: false });
    const { session, socket } = await openConnected();

    expect(await h.gate.reportOutage(session)).toBe("ignored");

    await settleDown();
    expect(socket.readyState).toBe(socket.OPEN);
    expect(closes()).toEqual([]);
    expect(h.logs).toContainEqual({ event: "outage", session });
    socket.close();
  });

  it("tries a close that fails again, and meanwhile refuses connects and top-ups with 503", async () => {
    const { session, closed } = await openConnected();
    h.fail.settleClose = true;

    expect(await h.gate.reportOutage(session)).toBe("closing");

    expect(await closed).toBe(4503);
    // Once the gate's side has closed too: a drop in outage arms no idle timer.
    await expect.poll(() => h.attached[0]!.readyState).toBe(h.attached[0]!.CLOSED);
    expect(idleTimers()).toEqual([]);
    expect((await connect(session, await token(session, "connect"))).status).toBe(503);
    const topUp = await topUpOffers(session);
    expect(topUp.status).toBe(503);
    expect(topUp.body).toEqual({ error: "resource_unavailable", session });
    const [retry] = outageTimers();
    expect(retry?.delayMs).toBe(RETRY_MS);

    h.fail.settleClose = false;
    h.timers.fire(retry!);
    await expect.poll(() => h.calls.teardown).toEqual(["outage"]);
    expect(closes().map(closeKindOf)).toEqual([CloseKind.WaiveMinimum, CloseKind.WaiveMinimum]);
    expect(h.timers.pending).toEqual([]);
  });

  it("waits endRetrySeconds between tries for 30 s, then twice as long each time", async () => {
    const { session } = await open();
    h.fail.settleClose = true;
    await h.gate.reportOutage(session);
    // The session had no connection: the outage stops its idle timer.
    expect(idleTimers()).toEqual([]);

    h.timers.fire(outageTimers()[0]!);
    await expect.poll(() => closes()).toHaveLength(2);
    await expect.poll(() => outageTimers()).toHaveLength(1);
    expect(outageTimers()[0]!.delayMs).toBe(RETRY_MS);

    h.clock.now = NOW_MS + 30_000;
    h.timers.fire(outageTimers()[0]!, { advance: false });
    await expect.poll(() => closes()).toHaveLength(3);
    await expect.poll(() => outageTimers()).toHaveLength(1);
    expect(outageTimers()[0]!.delayMs).toBe(2 * RETRY_MS);
  });

  it("sends no more outage closes once another party has closed the session", async () => {
    const { session } = await open();
    h.fail.settleClose = true;
    await h.gate.reportOutage(session);
    const [retry] = outageTimers();
    let release!: () => void;
    h.hold.lastClose = new Promise<void>((resolve) => (release = resolve));

    // The buyer's own close lands while the gate's keeps failing: the account is gone.
    h.watchers.get(session)!.onChange(undefined);
    h.fail.settleClose = false;
    h.timers.fire(retry!);
    await settleDown();

    expect(closes()).toHaveLength(1);
    release();
    await expect.poll(() => h.calls.teardown).toEqual(["closedElsewhere"]);
    expect(h.timers.pending).toEqual([]);
  });

  it("arms no idle timer when a session in outage, its end timer fired, is paid for longer", async () => {
    const { session } = await open();
    h.fail.settleClose = true;
    await h.gate.reportOutage(session);
    // The end timer fires, and its close fails too: forwarding stops.
    h.timers.fire(h.timers.pending.find((timer) => timer.dueMs === END_DUE)!);
    await settleDown();

    // A top-up made elsewhere lands: the session resumes, paid for 20 s more.
    const stored = h.sessions.get(session)!;
    h.watchers.get(session)!.onChange({ ...stored, deposited: stored.deposited + 20_000n });

    expect(idleTimers()).toEqual([]);
  });

  it("stops trying the outage close when the gate stops", async () => {
    const { session } = await open();
    h.fail.settleClose = true;
    await h.gate.reportOutage(session);
    expect(outageTimers()).toHaveLength(1);

    await h.gate.close();

    expect(h.timers.pending).toEqual([]);
  });

  it("waives the minimum in the buyer's close once the resource has failed", async () => {
    const { session } = await open();
    h.fail.settleClose = true;
    await h.gate.reportOutage(session);
    h.fail.settleClose = false;

    expect((await closeWith(session)).status).toBe(200);

    expect(closes().map(closeKindOf)).toEqual([CloseKind.WaiveMinimum, CloseKind.WaiveMinimum]);
    expect(h.calls.teardown).toEqual(["closed"]);
    expect(h.timers.pending).toEqual([]);
  });

  it("joins a second report to the close in flight", async () => {
    const { session } = await open();
    const release = holdClose();

    const first = h.gate.reportOutage(session);
    const second = h.gate.reportOutage(session);
    await settleDown();
    release();

    expect(await Promise.all([first, second])).toEqual(["closed", "closed"]);
    expect(closes()).toHaveLength(1);
  });

  it("joins a close already in flight, which keeps the kind it was sent with", async () => {
    const { session } = await open();
    const release = holdClose();
    const buyerClose = closeWith(session);
    await settleDown();

    const reported = h.gate.reportOutage(session);
    release();

    expect((await buyerClose).status).toBe(200);
    expect(await reported).toBe("closed");
    expect(closes().map(closeKindOf)).toEqual([CloseKind.Standard]);
    expect(h.calls.teardown).toEqual(["closed"]);
  });
});
```

- [ ] **Step 3: Run the tests to see them fail**

Run: `pnpm --filter @lxfoundry/stint-gate test test/outage.test.ts`

Expected: FAIL, `h.gate.reportOutage is not a function` (and a type error from `typecheck`).

- [ ] **Step 4: The types**

In `packages/gate/src/types.ts`, replace `CLOSE_CODES` with:

```ts
/** The close codes the gate sends on a connection it drops (spec §7.4). */
export const CLOSE_CODES = { PAID_TIME_ENDED: 4402, SESSION_CLOSED: 4410, RESOURCE_UNAVAILABLE: 4503 } as const;

/**
 * What `Gate.reportOutage` did (spec §7.3, §7.5, §7.6):
 * - `closed`: the session has ended, by the outage close or by a close that was already in flight;
 * - `closing`: the session is in outage, its connections are dropped, and its close did not confirm: the gate tries it
 *   again until the session ends;
 * - `ignored`: `closeOnOutage` is false, and nothing changed;
 * - `unknown`: this gate does not track the session, the session has ended, or the gate has stopped.
 */
export type OutageOutcome = "closed" | "closing" | "ignored" | "unknown";
```

At the end of the `ResourceAdapter` doc comment, before its closing ` */`, add a paragraph:

```ts
 *
 * A `provision` that throws is a resource outage (spec §7.3): the gate tracks the session all the same and closes it,
 * waiving the minimum charge, and `teardown` still runs once, with `outage`, so a resource that started halfway can be
 * cleaned up.
```

Replace the `closeOnOutage` doc comment with:

```ts
  /**
   * Default true (spec §7.5). Announced in offers. When true, `Gate.reportOutage` drops the session's connections with
   * `4503` and closes it, waiving the minimum charge; when false, a reported outage changes nothing. A `provision()` that
   * fails closes the session waiving the minimum whatever this says: nothing was served.
   */
```

In `packages/gate/src/index.ts`, export the type:

```ts
export type { EndReason, GateConfig, OutageOutcome, ResourceAdapter, SessionInfo, Timers } from "./types.js";
```

- [ ] **Step 5: The gate's interface, timer slots and plan**

In `packages/gate/src/gate.ts`:

Import `OutageOutcome` with the other types from `./types.js`.

Add to `interface Gate`, before `close()`:

```ts
  /**
   * The resource behind `session` has failed (spec §7.3, §7.5). With `closeOnOutage` (the default), the gate drops the
   * session's connections with `4503` and closes it, waiving the minimum charge. Until that close confirms it tries it
   * again, answers a connect `503` and a top-up `503 resource_unavailable`, and sends every close it makes waiving the
   * minimum. Resolves once the first attempt has confirmed or failed. The host reports each session the failure affects.
   */
  reportOutage(session: Address): Promise<OutageOutcome>;
```

Replace the timer slot type with:

```ts
/** The timers of a session: no connection within the grace period, the end of the paid time, and the next try of an outage close. */
type TimerSlot = "idle" | "end" | "outage";
const TIMER_SLOTS: readonly TimerSlot[] = ["idle", "end", "outage"];
```

Add to `interface Tracked<U>`, after `endingElsewhere`:

```ts
  /**
   * Set once the resource has failed (spec §7.3): the latest attempt of the outage close. From then on the session gets
   * no connection, no top-up and no idle timer, and every `Standard` close the gate sends waives the minimum.
   */
  outage?: Promise<CloseOutcome | undefined>;
  /** Set when the outage close first fails: `since` on the session clock (ms), `delayMs` the wait last armed for a retry. */
  outageRetry?: { since: number; delayMs: number };
```

After `END_CLOSE`, add:

```ts
/** The resource failed: the buyer pays for the time served alone. */
const OUTAGE_CLOSE: ClosePlan = { kind: CloseKind.WaiveMinimum, reason: "outage", code: CLOSE_CODES.RESOURCE_UNAVAILABLE };
```

- [ ] **Step 6: One backoff for the end close and the outage close**

In `createGate`, before `expire`, add:

```ts
  /**
   * The next wait of a retry that first failed at `retry.since`: `endRetrySeconds` for the first 30 s, then twice the
   * previous wait each time, up to 60 s (or `endRetrySeconds`, if that is longer).
   */
  function backOff(retry: { since: number; delayMs: number }): number {
    if (sessionClock() - retry.since >= END_RETRY_STEADY_MS) retry.delayMs = Math.min(retry.delayMs * 2, Math.max(END_RETRY_MAX_MS, endRetryMs));
    return retry.delayMs;
  }
```

In `expire`, replace the last two lines:

```ts
    if (sessionClock() - retry.since >= END_RETRY_STEADY_MS) retry.delayMs = Math.min(retry.delayMs * 2, Math.max(END_RETRY_MAX_MS, endRetryMs));
    arm(tracked, "end", sessionClock() + retry.delayMs, expire);
```

with:

```ts
    arm(tracked, "end", sessionClock() + backOff(retry), expire);
```

Run: `pnpm --filter @lxfoundry/stint-gate test test/lifecycle.test.ts`. Expected: PASS: the end close's waits are
unchanged.

- [ ] **Step 7: The outage close**

After `startClose`, add:

```ts
  /**
   * The resource behind the session has failed (spec §7.3): its connections are dropped with 4503 before anything else,
   * since nothing would flow over them, the idle timer stops, and the session is closed waiving the minimum. A second
   * report joins the outage close's latest attempt.
   */
  function startOutage(tracked: Tracked<U>): Promise<CloseOutcome | undefined> {
    if (tracked.outage) return tracked.outage;
    disarm(tracked, "idle");
    for (const socket of tracked.connections) socket.close(CLOSE_CODES.RESOURCE_UNAVAILABLE, "resource unavailable");
    return (tracked.outage = outageClose(tracked));
  }

  /**
   * One attempt at the outage close. A close already in flight (the buyer's, the idle timer's or the end timer's) is
   * joined: it keeps the kind it was sent with. A close that does not end the session is tried again (`retryOutage`),
   * until the session ends. A stopped gate closes nothing (`close()`): the sweeper settles the session at its end. Nor
   * is a session closed that another party has closed: it ends once that close is looked up (`endClosedElsewhere`).
   */
  async function outageClose(tracked: Tracked<U>): Promise<CloseOutcome | undefined> {
    if (stopped || tracked.endingElsewhere) return undefined;
    let outcome: CloseOutcome | undefined;
    try {
      outcome = await (tracked.closing ??= startClose(tracked, OUTAGE_CLOSE));
    } catch (error) {
      logError(error);
    }
    if (!outcome?.ended && !tracked.ended) retryOutage(tracked);
    return outcome;
  }

  /** Arms the next try of the outage close, on the end close's waits (`backOff`). */
  function retryOutage(tracked: Tracked<U>): void {
    const retry = (tracked.outageRetry ??= { since: sessionClock(), delayMs: endRetryMs });
    arm(tracked, "outage", sessionClock() + backOff(retry), async (again) => {
      again.outage = outageClose(again);
      await again.outage;
    });
  }

  /** The kind a close is sent with: once the resource has failed, a `Standard` close waives the minimum (spec §7.3). */
  const closeKind = (tracked: Tracked<U>, plan: ClosePlan): CloseKind =>
    tracked.outage && plan.kind === CloseKind.Standard ? CloseKind.WaiveMinimum : plan.kind;
```

In `performClose`, replace `kind: plan.kind,` with `kind: closeKind(tracked, plan),`.

- [ ] **Step 8: No idle timer, connection or top-up in outage; every timer stops at the end**

In `connect`'s upgrade callback, replace:

```ts
      ws.once("close", () => {
        tracked.connections.delete(ws);
        if (tracked.connections.size === 0 && !tracked.muted) armIdle(tracked);
      });
```

with:

```ts
      ws.once("close", () => {
        tracked.connections.delete(ws);
        if (tracked.connections.size === 0 && !tracked.muted && !tracked.outage) armIdle(tracked);
      });
```

In `resume`, replace `if (tracked.connections.size === 0 && !tracked.pending.idle) armIdle(tracked);` with
`if (tracked.connections.size === 0 && !tracked.pending.idle && !tracked.outage) armIdle(tracked);`.

In `connect`, after `if (tracked.ended || tracked.endingElsewhere) return refuseUpgrade(socket, 404);`, add:

```ts
    // The resource has failed: there is nothing to connect to (spec §7.3).
    if (tracked.outage) return refuseUpgrade(socket, 503);
```

Nothing more is needed in the `wss.handleUpgrade` callback: `ws` runs it synchronously, in the same step as this check,
since the gate gives it no `verifyClient`.

In `topUp`, after the line that answers `404` for an unknown or ended session, add:

```ts
    // A session whose resource has failed is closing: it takes no more payment (spec §7.3).
    if (tracked.outage) return sendJson(response, 503, { error: "resource_unavailable", session });
```

In `end`, replace `disarm(tracked, "idle");` and `disarm(tracked, "end");` with
`for (const slot of TIMER_SLOTS) disarm(tracked, slot);`. Do the same in the returned `close()`.

- [ ] **Step 9: `reportOutage`**

In the object `createGate` returns, before `async close()`, add:

```ts
    async reportOutage(session) {
      const tracked = sessions.get(session);
      // A stopped gate closes nothing: the sweeper settles the session at its end.
      if (stopped || !tracked || tracked.ended || tracked.endingElsewhere) return "unknown";
      log({ event: "outage", session });
      if (!(config.closeOnOutage ?? true)) return "ignored";
      await startOutage(tracked);
      return tracked.ended ? "closed" : "closing";
    },
```

- [ ] **Step 10: Run the tests to see them pass**

Run: `pnpm --filter @lxfoundry/stint-gate typecheck && pnpm --filter @lxfoundry/stint-gate test`

Expected: PASS, the whole gate package included.

- [ ] **Step 11: Commit**

```bash
git add packages/gate
git commit -m "Close a session waiving the minimum when its resource reports an outage"
```

---

### Task 3: A session whose `provision()` fails

**Files:**
- Modify: `packages/gate/src/gate.ts`, `packages/gate/test/gate.test.ts`
- Test: `packages/gate/test/outage.test.ts`

**Interfaces:**
- Consumes: `startOutage`, `Tracked.outage` (Task 2).
- Produces: `POST /sessions` answers `503` with `{ error: "resource_unavailable", session, paid, refunded, transaction }`
  once the outage close is confirmed (or `{ error, session, transaction }` when its `Closed` event cannot be read), and
  `{ error: "resource_unavailable", session, closing: true }` when it did not confirm. The `PAYMENT-RESPONSE` header is
  set: the payment settled. Task 4's client relies on this body.

- [ ] **Step 1: Write the failing tests**

In `packages/gate/test/gate.test.ts`, delete the test `it("answers 500 internal when the resource's own code throws", …)`:
the gate no longer answers `500` for it.

In `packages/gate/test/outage.test.ts`, add `encodePaymentSignatureHeader` to the import from `@lxfoundry/stint-x402`,
add `prepareOpen` and `send` to the helpers taken from `helpers(() => h)`, and add this block inside the outer
`describe`, after the last test:

```ts
  describe("a provision() that fails (spec §7.3)", () => {
    it("closes the session waiving the minimum, then answers the open 503 with the close's amounts", async () => {
      h.fail.provision = true;

      const { session, status, body } = await open();

      expect(status).toBe(503);
      expect(body).toEqual({ error: "resource_unavailable", session, paid: "8000", refunded: "22000", transaction: "sig" });
      expect(closes().map(closeKindOf)).toEqual([CloseKind.WaiveMinimum]);
      expect(h.calls.teardown).toEqual(["outage"]);
      expect(h.logs).toContainEqual({ event: "provision_failed", session, error: "adapter broke" });
      expect(h.timers.pending).toEqual([]);
    });

    it("carries PAYMENT-RESPONSE: the payment settled", async () => {
      h.fail.provision = true;
      const { payload } = await prepareOpen();

      const response = await fetch(`${h.url}/sessions?seconds=30`, {
        method: "POST",
        headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload) },
      });

      expect(response.status).toBe(503);
      expect(response.headers.get("payment-response")).not.toBeNull();
    });

    it("waives the minimum even when closeOnOutage is false: nothing was served", async () => {
      await stop(h);
      h = await startHarness({ closeOnOutage: false });
      h.fail.provision = true;

      expect((await open()).status).toBe(503);

      expect(closes().map(closeKindOf)).toEqual([CloseKind.WaiveMinimum]);
    });

    it("answers closing: true when the close fails, refuses a connect, and tries the close again", async () => {
      h.fail.provision = true;
      h.fail.settleClose = true;

      const { session, status, body } = await open();

      expect(status).toBe(503);
      expect(body).toEqual({ error: "resource_unavailable", session, closing: true });
      expect(idleTimers()).toEqual([]);
      expect((await connect(session, await token(session, "connect"))).status).toBe(503);
      expect(h.calls.attach).toEqual([]);
      h.fail.settleClose = false;
      h.timers.fire(outageTimers()[0]!);
      await expect.poll(() => h.calls.teardown).toEqual(["outage"]);
    });

    it("answers a retried open with the same 503 while it closes, and 404 once the session has ended", async () => {
      h.fail.provision = true;
      h.fail.settleClose = true;
      const { session, payload } = await prepareOpen();

      expect((await send(payload)).status).toBe(503);
      expect(await send(payload)).toEqual({ status: 503, body: { error: "resource_unavailable", session, closing: true } });
      expect(h.calls.provision).toHaveLength(1);

      h.fail.settleClose = false;
      h.timers.fire(outageTimers()[0]!);
      await expect.poll(() => h.calls.teardown).toEqual(["outage"]);
      expect((await send(payload)).status).toBe(404);
    });

    it("closes nothing when the gate stops while provision() runs: the sweeper settles the session", async () => {
      h.fail.provision = true;
      let release!: () => void;
      h.hold.provision = new Promise<void>((resolve) => (release = resolve));
      const opening = open();
      await expect.poll(() => h.calls.provision).toHaveLength(1);

      await h.gate.close();
      release();

      const { session, status, body } = await opening;
      expect(status).toBe(503);
      expect(body).toEqual({ error: "resource_unavailable", session, closing: true });
      expect(closes()).toEqual([]);
    });

    it("refuses with 503 a connect that adopts a session whose provision fails, and closes it waiving the minimum", async () => {
      // On the fake chain, never opened through the gate: the connect adopts it (spec §7.3).
      const { session } = await prepareOpen();
      h.fail.provision = true;
      const release = holdClose();

      expect((await connect(session, await token(session, "connect"))).status).toBe(503);

      release();
      await expect.poll(() => h.calls.teardown).toEqual(["outage"]);
      expect(closes().map(closeKindOf)).toEqual([CloseKind.WaiveMinimum]);
    });
  });
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `pnpm --filter @lxfoundry/stint-gate test test/outage.test.ts`

Expected: the seven new tests FAIL. The open is answered `500 internal`, no close is sent, and the adopting connect is
answered `500`.

- [ ] **Step 3: Track the session whether or not `provision()` succeeds**

In `interface Tracked<U>`, replace `readonly upstream: U;` with:

```ts
  /** What `provision` returned. Unset when it failed: the session is then in outage and never gets a connection. */
  upstream?: U;
```

Replace `provision` with:

```ts
  /**
   * Provisions the resource and tracks the session: its end timer, its subscription, and its idle timer. A `provision()`
   * that fails is a resource outage (spec §7.3): the session is tracked all the same, without its idle timer, and closed
   * waiving the minimum whatever `closeOnOutage` says, since nothing was served. `open` waits for that close to answer.
   */
  async function provision(session: Address, stored: Session): Promise<Tracked<U>> {
    const info: SessionInfo = { session, authority: stored.authority, paidUntil: paidUntil(stored) };
    const tracked: Tracked<U> = { info, stored, connections: new Set(), ended: false, paidUntil: info.paidUntil, pending: {} };
    let failed = false;
    try {
      tracked.upstream = await config.adapter.provision(info);
    } catch (error) {
      failed = true;
      log({ event: "provision_failed", session, error: error instanceof Error ? error.message : String(error) });
    }
    sessions.set(session, tracked);
    armEnd(tracked);
    // After the timers: the session ends by itself whatever becomes of its subscription.
    follow(tracked);
    if (failed) void startOutage(tracked);
    else armIdle(tracked);
    return tracked;
  }
```

In `connect`'s upgrade callback, replace `config.adapter.attach(tracked.info, ws, tracked.upstream);` with:

```ts
      // Set: a session without an upstream is in outage, and was refused above.
      config.adapter.attach(tracked.info, ws, tracked.upstream as U);
```

- [ ] **Step 4: Answer the open `503`**

After `mayHaveLanded`, add:

```ts
  /**
   * The open settled, but the resource failed (spec §7.1, §7.3): `503 resource_unavailable`, once the outage close has
   * confirmed (with what a close answers: `paid`, `refunded`, `transaction`) or failed (`closing: true`: the gate tries
   * it again). The payment settled, so the answer carries `PAYMENT-RESPONSE`. The client takes the answer as final.
   */
  async function resourceUnavailable(response: ServerResponse, tracked: Tracked<U>, headers: Record<string, string>): Promise<void> {
    const outcome = await tracked.outage;
    const close = outcome?.ended ? (outcome.body as Record<string, unknown>) : { closing: true };
    sendJson(response, 503, { error: "resource_unavailable", session: tracked.info.session, ...close }, headers);
  }
```

In `open`, replace:

```ts
    const tracked = await track(session, stored);
    sendJson(response, 201, { session, paidUntil: Number(tracked.paidUntil), wsUrl: wsUrl(session) }, paymentResponse);
```

with:

```ts
    const tracked = await track(session, stored);
    if (tracked.outage) return resourceUnavailable(response, tracked, paymentResponse);
    sendJson(response, 201, { session, paidUntil: Number(tracked.paidUntil), wsUrl: wsUrl(session) }, paymentResponse);
```

- [ ] **Step 5: Run the tests to see them pass**

Run: `pnpm --filter @lxfoundry/stint-gate typecheck && pnpm --filter @lxfoundry/stint-gate test`

Expected: PASS, the whole gate package included.

- [ ] **Step 6: Commit**

```bash
git add packages/gate
git commit -m "Close a session whose provision fails, waiving the minimum, and answer its open 503"
```

---

### Task 4: The client reads `503 resource_unavailable`

**Files:**
- Modify: `packages/client/src/client.ts`, `packages/client/test/gate.ts`
- Test: `packages/client/test/client.test.ts`

**Interfaces:**
- Consumes: the gate's `503` body (Task 3).
- Produces: `client.open()` rejects with a `StintError` whose `status` is `503`, whose `body` is the gate's, and whose
  message begins `The resource is unavailable:`. When `body.paid` is given, the period budget keeps only that amount
  locked; otherwise the whole deposit stays locked.

- [ ] **Step 1: Let the test gate's resource fail to start**

In `packages/client/test/gate.ts`, add to `interface TestGate`, after `hideClosedEvent`:

```ts
  /** While set, the resource cannot start: `provision()` throws, and the gate closes the session waiving the minimum. */
  provisionFails: boolean;
```

In the object `testGate` is built from, beside `hideClosedEvent: false`, add `provisionFails: false,`. Replace the
adapter's `provision: async () => null,` with:

```ts
      provision: async () => {
        if (testGate.provisionFails) throw new Error("the resource cannot start");
        return null;
      },
```

- [ ] **Step 2: Write the failing tests**

In `packages/client/test/client.test.ts`, import `StintError` from `../src/index.js` with `createStintClient`, and add
inside the outer `describe`:

```ts
  describe("when the resource cannot start (spec §7.3, §9.3)", () => {
    it("reports that the session was closed without the minimum, and keeps only what it paid locked", async () => {
      gate.provisionFails = true;
      const client = createStintClient({ signer: buyer, policy });

      const error = await client.open(gate.url, { seconds: 30 }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(StintError);
      expect((error as StintError).status).toBe(503);
      expect((error as StintError).message).toMatch(/^The resource is unavailable: .*closed without the minimum charge \(paid 8000, refunded 22000\)/);
      expect((error as StintError).body).toMatchObject({ error: "resource_unavailable", paid: "8000", refunded: "22000" });
      expect(client.remainingBudget()).toBe(32_000n); // 40,000 less the 8,000 the close paid
    });

    it("keeps the whole deposit locked while the gate is still closing the session", async () => {
      gate.provisionFails = true;
      gate.closeSettlement = { success: false, errorReason: "simulation_failed", transaction: "", network: NETWORK };
      const client = createStintClient({ signer: buyer, policy });

      const error = await client.open(gate.url, { seconds: 30 }).catch((caught: unknown) => caught);

      expect((error as StintError).message).toMatch(/^The resource is unavailable: .*the gate is closing it without the minimum charge/);
      expect((error as StintError).body).toMatchObject({ error: "resource_unavailable", closing: true });
      expect(client.remainingBudget()).toBe(10_000n);
    });

    it("names the close's transaction when the gate cannot read its amounts, and keeps the whole deposit locked", async () => {
      gate.provisionFails = true;
      gate.hideClosedEvent = true;
      const client = createStintClient({ signer: buyer, policy });

      const error = await client.open(gate.url, { seconds: 30 }).catch((caught: unknown) => caught);

      expect((error as StintError).message).toMatch(/^The resource is unavailable: .*closed without the minimum charge in transaction sig$/);
      expect(client.remainingBudget()).toBe(10_000n);
    });
  });
```

Import `NETWORK` from `./gate.js` with `startTestGate`.

- [ ] **Step 3: Run the tests to see them fail**

Run: `pnpm --filter @lxfoundry/stint-client test test/client.test.ts`

Expected: the three new tests FAIL: the message is `The open is not confirmed (HTTP 503); the payment may still land`.

- [ ] **Step 4: Implement**

In `packages/client/src/client.ts`, in `open`, insert before `if (answer.status !== 201) {`:

```ts
      // The open settled, but the resource could not start, so the gate closed the session waiving the minimum, or is
      // closing it (spec §7.1, §7.3). That is final: the client does not poll. Once the close is confirmed with its
      // amounts, only what it paid stays locked in the period budget. While the gate is still closing the session, or
      // when it could not read the close's amounts, the deposit does.
      const failed = (answer.body ?? {}) as { error?: unknown; session?: unknown; paid?: unknown; refunded?: unknown; transaction?: unknown; closing?: unknown };
      if (answer.status === 503 && failed.error === "resource_unavailable" && failed.session === built.session) {
        const paid = typeof failed.paid === "string" && /^\d+$/.test(failed.paid) ? BigInt(failed.paid) : undefined;
        if (paid !== undefined) {
          release();
          reserve(paid);
        }
        const outcome =
          paid !== undefined
            ? `closed without the minimum charge (paid ${paid}, refunded ${String(failed.refunded)})`
            : failed.closing === true
              ? "the gate is closing it without the minimum charge"
              : `closed without the minimum charge in transaction ${String(failed.transaction)}`;
        throw new StintError(`The resource is unavailable: session ${built.session} was opened, then ${outcome}`, 503, answer.body);
      }
```

- [ ] **Step 5: Run the tests to see them pass**

Run: `pnpm --filter @lxfoundry/stint-client typecheck && pnpm --filter @lxfoundry/stint-client test`

Expected: PASS, the whole client package included.

- [ ] **Step 6: Commit**

```bash
git add packages/client
git commit -m "Report a 503 resource_unavailable after an open as final"
```

---

### Task 5: The harness reports outages and starts a resource that cannot start

**Files:**
- Modify: `examples/solana-stream/src/server.ts`, `examples/solana-stream/test/server.test.ts`,
  `conformance/src/types.ts`, `conformance/test/types.test.ts`, `conformance/test/expired-session-nobody-closes.test.ts`,
  `conformance/test/gate-and-facilitator-unreachable.test.ts`, `e2e/src/targets/services.ts`,
  `e2e/src/targets/local.ts`, `e2e/src/targets/devnet.ts`, `e2e/test/services.test.ts`

**Interfaces:**
- Consumes: `Gate.reportOutage`, `OutageOutcome`, `ResourceAdapter` from `@lxfoundry/stint-gate`.
- Produces:
  - `StreamConfig.adapter?: ResourceAdapter<null>` and `RunningStream.gate: Gate` in `@lxfoundry/stint-example-stream`;
  - in `@lxfoundry/stint-conformance`: `GateStartOptions.provisionFails?: boolean`,
    `type OutageReport = "closed" | "closing" | "ignored" | "unknown"`,
    `StackControl.reportOutage(session: Address): Promise<OutageReport>`; Task 6's scenario calls both.

- [ ] **Step 1: Write the failing tests**

In `examples/solana-stream/test/server.test.ts`, add at the end:

```ts
describe("the gate the stream mounts", () => {
  let stream: RunningStream | undefined;
  afterEach(async () => {
    await stream?.stop();
    stream = undefined;
  });

  it("is exposed, so the host can report an outage of the resource to it", async () => {
    stream = await startStream({ rpcWsUrl: NO_NODE, gate: await gateConfig() });
    expect(await stream.gate.reportOutage((await generateKeyPairSigner()).address)).toBe("unknown");
  });
});
```

In `conformance/test/types.test.ts`, add `OutageReport` to the import from `../src/index.js`, and add at the end of the
test "describe the gate's control and a session opened straight on the program":

```ts
    expectTypeOf<ReturnType<StackControl["reportOutage"]>>().toEqualTypeOf<Promise<OutageReport>>();
    expectTypeOf<Parameters<StackControl["reportOutage"]>>().toEqualTypeOf<[session: Address]>();
    expectTypeOf<GateStartOptions["provisionFails"]>().toEqualTypeOf<boolean | undefined>();
```

In `e2e/test/services.test.ts`, import `StintError` from `@lxfoundry/stint-client`, and add after the test
"starts a gate whose session clock runs ahead…":

```ts
  /** A client for a new buyer, on the local chain. */
  async function newClient() {
    const buyer = await newBuyer(chain.network.rpc, chain.keys.mintAuthority.signer, 1_000_000n);
    return createStintClient({
      signer: buyer.signer,
      policy: { maxRate: 10_000n, maxPerSession: 1_000_000n, budget: { amount: 1_000_000n, periodSeconds: 3_600 } },
    });
  }

  it("starts a gate whose resource cannot start when asked to, and an ordinary one at the next start", async () => {
    const own = await start();
    const url = own.stream.url;
    await own.stopGate();
    await own.startGate({ provisionFails: true });

    const error = await (await newClient()).open(url, { seconds: 30 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StintError);
    expect((error as StintError).status).toBe(503);
    expect((error as StintError).body).toMatchObject({ error: "resource_unavailable" });

    await own.stopGate();
    await own.startGate();
    expect(await openAndClose(url)).toBe(30_000n);
  }, 90_000);

  it("reports an outage to the gate that is current, which closes the session", async () => {
    const session = await (await newClient()).open(services.stream.url, { seconds: 30 });
    expect(await services.stream.gate.reportOutage(session.id)).toBe("closed");
  }, 60_000);
```

- [ ] **Step 2: Run the tests to see them fail**

Run:

```bash
pnpm --filter @lxfoundry/stint-example-stream test test/server.test.ts
anchor build && pnpm --filter @lxfoundry/stint-e2e test test/services.test.ts
```

Expected: FAIL: `stream.gate` is undefined, and `provisionFails` is not a known option (a type error under
`pnpm typecheck`; at run time the gate starts as an ordinary one and the open succeeds). `pnpm typecheck` also fails on
`conformance/test/types.test.ts`: `reportOutage`, `OutageReport` and `provisionFails` do not exist yet.

- [ ] **Step 3: The example stream's adapter option and gate**

In `examples/solana-stream/src/server.ts`:
- import `type Gate` and `type ResourceAdapter` with `createGate` and `type GateConfig` from `@lxfoundry/stint-gate`;
- add to `StreamConfig`, after `gate`:

```ts
  /** The resource adapter the gate calls. Default: the stream's own (`createStreamAdapter`), on `rpcWsUrl`. */
  readonly adapter?: ResourceAdapter<null>;
```

- add to `RunningStream`, after `url`:

```ts
  /** The gate the stream mounts: the host reports a failure of the resource through it (`reportOutage`, spec §7.6). */
  readonly gate: Gate;
```

- in `startStream`, replace the `adapter:` line of `createGate({ … })` with
  `adapter: config.adapter ?? createStreamAdapter(createSolanaRpcSubscriptions(config.rpcWsUrl)),`, and add `gate,`
  after `url,` in the object it returns.

- [ ] **Step 4: The conformance types**

In `conformance/src/types.ts`, add to `GateStartOptions`, after `sessionClockAheadMs`:

```ts
  /**
   * The resource cannot start: every `provision()` throws, so the gate closes each session it opens, waiving the minimum
   * charge, and answers the open `503 resource_unavailable` (spec §7.3, scenario 10). Default false.
   */
  readonly provisionFails?: boolean;
```

Add after `GateStartOptions`:

```ts
/** What the gate did with an outage reported to it (spec §7.6): the session ended, is being closed, the gate ignores outages, or it does not track the session. */
export type OutageReport = "closed" | "closing" | "ignored" | "unknown";
```

Add to `StackControl`, after `startFacilitator()`:

```ts
  /**
   * Reports to the gate that is running that its resource has failed for `session` (spec §7.3, §7.6). With the gate's
   * default `closeOnOutage`, it drops the session's connections with 4503 and closes it, waiving the minimum charge.
   */
  reportOutage(session: Address): Promise<OutageReport>;
```

In `conformance/test/expired-session-nobody-closes.test.ts` and `conformance/test/gate-and-facilitator-unreachable.test.ts`,
add to each `recording` stack: `reportOutage: async () => "unknown",`.

- [ ] **Step 5: The services and the targets**

In `e2e/src/targets/services.ts`:
- add `type ResourceAdapter` to the import from `@lxfoundry/stint-gate`, and `createStreamAdapter` to the import from
  `@lxfoundry/stint-example-stream`;
- add before `startServices`:

```ts
/** The stream's adapter, but its `provision` always throws: a resource that cannot start (scenario 10). */
function unableToStart(adapter: ResourceAdapter<null>): ResourceAdapter<null> {
  return {
    ...adapter,
    provision: async () => {
      throw new Error("the resource cannot start");
    },
  };
}
```

- replace the body of `startGate` up to `const started = …` with:

```ts
    const startGate = async (options: GateStartOptions = {}): Promise<void> => {
      if (running || stopped) return;
      const ahead = options.sessionClockAheadMs ?? 0;
      let config: StreamConfig = streamConfig;
      // Its idle and end timers fire `ahead` early; the chain's clock still decides every amount.
      if (ahead !== 0) config = { ...config, gate: { ...config.gate, sessionClock: () => Date.now() + ahead } };
      // Every `provision()` throws: the gate closes each session it opens, waiving the minimum.
      if (options.provisionFails) {
        config = { ...config, adapter: unableToStart(createStreamAdapter(createSolanaRpcSubscriptions(config.rpcWsUrl))) };
      }
      const started = await startOnFreedPort(() => startStream({ ...config, port }));
```

  The rest of `startGate` is unchanged.

In `e2e/src/targets/local.ts` and `e2e/src/targets/devnet.ts`, add to the `control: StackControl` object, after
`startFacilitator`, with the indentation of its other members:

```ts
      reportOutage: (session) => services.stream.gate.reportOutage(session),
```

`services.stream` is the gate that is current, after any restart.

- [ ] **Step 6: Run the tests to see them pass**

Run:

```bash
pnpm typecheck
pnpm --filter @lxfoundry/stint-example-stream test
pnpm --filter @lxfoundry/stint-conformance test
pnpm --filter @lxfoundry/stint-e2e test test/services.test.ts test/local-target.test.ts
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add examples/solana-stream conformance e2e
git commit -m "Let the harness report an outage and start a gate whose resource cannot start"
```

---

### Task 6: Scenario 10, made required

**Files:**
- Create: `conformance/src/scenarios/10-resource-outage.ts`, `conformance/test/resource-outage.test.ts`
- Modify: `conformance/src/catalogue.ts`, `conformance/test/catalogue.test.ts`, `docs/specs/stint-system.md`
  (section 12.7, row 10 only)

**Interfaces:**
- Consumes: `StackControl.reportOutage`, `GateStartOptions.provisionFails` (Task 5); the gate's `503` body (Task 3); the
  client's `StintError` (Task 4).
- Produces: `resourceOutage(context: ScenarioContext): Promise<void>` and
  `whileProvisionFails<T>(stack: StackControl, work: () => Promise<T>): Promise<T>`.

- [ ] **Step 1: Write the failing test of `whileProvisionFails`**

Create `conformance/test/resource-outage.test.ts`:

```ts
import type { Address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { whileProvisionFails } from "../src/scenarios/10-resource-outage.js";
import type { StackControl } from "../src/types.js";

/** A stack that records what is done to its gate. */
const recording = (calls: string[]): StackControl => ({
  rentPayer: "RENT" as Address,
  stopGate: async () => void calls.push("stop gate"),
  startGate: async (options) => void calls.push(options?.provisionFails ? "start failing gate" : "start gate"),
  stopFacilitator: async () => void calls.push("stop facilitator"),
  startFacilitator: async () => void calls.push("start facilitator"),
  reportOutage: async () => "unknown",
});

describe("whileProvisionFails", () => {
  it("runs the work on a gate whose resource cannot start, then starts an ordinary gate, and returns what the work returned", async () => {
    const calls: string[] = [];
    expect(await whileProvisionFails(recording(calls), async () => calls.push("work"))).toBe(3);
    expect(calls).toEqual(["stop gate", "start failing gate", "work", "stop gate", "start gate"]);
  });

  it("starts an ordinary gate again when the work fails", async () => {
    const calls: string[] = [];
    await expect(
      whileProvisionFails(recording(calls), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(calls).toEqual(["stop gate", "start failing gate", "stop gate", "start gate"]);
  });

  it("starts an ordinary gate again when the failing one does not start", async () => {
    const calls: string[] = [];
    const stack: StackControl = {
      ...recording(calls),
      startGate: async (options) => {
        if (options?.provisionFails) throw new Error("EADDRINUSE");
        calls.push("start gate");
      },
    };
    await expect(whileProvisionFails(stack, async () => calls.push("work"))).rejects.toThrow("EADDRINUSE");
    expect(calls).toEqual(["stop gate", "stop gate", "start gate"]);
  });
});
```

Run: `pnpm --filter @lxfoundry/stint-conformance test test/resource-outage.test.ts`. Expected: FAIL, the module
does not exist.

- [ ] **Step 2: Write the scenario**

Create `conformance/src/scenarios/10-resource-outage.ts`:

```ts
import type { Address } from "@solana/kit";
import { StintError } from "@lxfoundry/stint-client";
import { CloseKind, type Session } from "@lxfoundry/stint-program-client";
import { tokenBalanceChanges } from "@lxfoundry/stint-x402";
import { expectEqual, expectTrue, waitFor } from "../assert.js";
import { awaitClose, type FoundClose } from "../closes.js";
import { buyerClient, closePollMs, sessionSeconds } from "../helpers.js";
import { readOpenedSession } from "../sessions.js";
import type { Buyer, ScenarioContext, StackControl } from "../types.js";

/** How soon after the outage is reported the gate must have dropped the connection (spec §12.7). */
const DROP_WITHIN_MS = 5_000;
/** How long the scenario looks for an outage close on-chain: the gate sends it as soon as the resource fails. */
const CLOSE_WITHIN_MS = 30_000;

/** What `assertWaived` needs to know of a session. */
type Waived = Pick<Session, "startedAt" | "rate" | "minSeconds" | "receiverAuthorizer">;

/**
 * Runs `work` on a gate whose resource cannot start, then starts an ordinary gate again, whatever happened. The gate is the
 * run's common one: spec §12.2 gives scenario 10 a stack of its own, and restarting the common gate is safe only because
 * the runner runs one scenario at a time.
 */
export async function whileProvisionFails<T>(stack: StackControl, work: () => Promise<T>): Promise<T> {
  await stack.stopGate();
  try {
    await stack.startGate({ provisionFails: true });
    return await work();
  } finally {
    await stack.stopGate();
    await stack.startGate();
  }
}

/**
 * The close waived the minimum: the receiver authorizer signed it, it charged `rate × elapsed` alone, and it refunded the
 * rest to the buyer.
 */
async function assertWaived(context: ScenarioContext, found: FoundClose, session: Waived, buyer: Buyer): Promise<void> {
  const { event } = found;
  expectEqual(event.kind, CloseKind.WaiveMinimum, "the close waives the minimum");
  expectEqual(event.closedBy, session.receiverAuthorizer, "the gate's receiver authorizer signed the close: only it may waive the minimum");
  const elapsed = event.at - session.startedAt;
  expectEqual(event.claimed + event.owed, session.rate * elapsed, "the receiver is paid for the time served alone, rate × elapsed");
  // On the local network the close comes within a second or two of the open, before minSeconds, so the waiver shows in the
  // charge: a Standard close would have charged minSeconds. A public network can take longer than that to get there.
  if (context.target.name === "local") {
    expectTrue(elapsed < BigInt(session.minSeconds), "the close came before minSeconds, so the minimum was waived");
  }
  const changes = await tokenBalanceChanges(context.rpc, found.signature, context.readRetry);
  expectEqual(changes.get(buyer.usdcAccount), event.refunded, "the buyer is refunded the rest");
}

/** First half: the resource fails while a connection is open. */
async function outageDuringSession(context: ScenarioContext, stack: StackControl): Promise<Session> {
  const buyer = await context.newBuyer(100_000n); // the session costs 30,000 (40,000 on devnet)
  const session = await buyerClient(buyer).open(context.gateUrl, { seconds: sessionSeconds(context.target, 30) });
  const stored = await readOpenedSession(context, session.id);
  const socket = await session.connect();
  let code: number | undefined;
  socket.on("close", (closeCode) => {
    code = closeCode;
  });
  socket.on("error", () => {});
  try {
    expectEqual(await stack.reportOutage(session.id), "closed", "the gate closes the session as soon as the outage is reported");
    await waitFor(() => code !== undefined, DROP_WITHIN_MS, "the gate drops the connection within 5 s of the outage");
    expectEqual(code, 4503, "the connection is dropped with 4503: the resource is unavailable");
  } finally {
    socket.terminate();
  }
  const found = await awaitClose(context.rpc, session.id, context.readRetry, CLOSE_WITHIN_MS, "the outage close is on-chain", closePollMs(context.target));
  await assertWaived(context, found, stored, buyer);
  return stored;
}

/** Second half: the resource cannot start for a session just paid for. */
async function resourceThatCannotStart(context: ScenarioContext, stack: StackControl, gate: Pick<Session, "rate" | "minSeconds" | "receiverAuthorizer">): Promise<void> {
  const buyer = await context.newBuyer(100_000n);
  const seconds = sessionSeconds(context.target, 30);
  const refusal = await whileProvisionFails(stack, () =>
    buyerClient(buyer)
      .open(context.gateUrl, { seconds })
      .then(
        () => undefined,
        (error: unknown) => error,
      ),
  );
  expectTrue(refusal instanceof StintError, "the open fails: the resource could not start");
  expectEqual(refusal.status, 503, "the open is answered 503");
  const body = (refusal.body ?? {}) as { error?: string; session?: Address; paid?: string; refunded?: string; transaction?: string };
  expectEqual(body.error, "resource_unavailable", "the answer says that the resource is unavailable");
  expectTrue(
    body.session !== undefined && body.transaction !== undefined,
    "the answer names the session and the close's transaction: the close confirmed before the answer",
  );
  const found = await awaitClose(context.rpc, body.session, context.readRetry, CLOSE_WITHIN_MS, "the outage close is on-chain", closePollMs(context.target));
  expectEqual(found.signature, body.transaction, "the close on-chain is the one the answer names");
  const { event } = found;
  expectEqual(body.paid, String(event.claimed + event.owed + event.redirected), "the answer's paid is the close's");
  expectEqual(body.refunded, String(event.refunded), "the answer's refunded is the close's");
  // The account is closed by now. The deposit is `rate × seconds`, so the session started `seconds` before its paid_until.
  await assertWaived(context, found, { ...gate, startedAt: event.paidUntil - BigInt(seconds) }, buyer);
}

/**
 * Scenario 10 (spec §12.7): a resource outage. First the resource fails while a connection is open: the gate drops it with
 * 4503 and closes the session with `WaiveMinimum`. Then, on a gate whose resource cannot start, an open: the gate closes
 * the session it opened with `WaiveMinimum`, then answers `503 resource_unavailable` with the close's amounts. Each time
 * only the time served is charged.
 */
export async function resourceOutage(context: ScenarioContext): Promise<void> {
  const stack = context.stack;
  if (!stack) throw new Error("scenario 10 needs a target that provides stack control");
  const stored = await outageDuringSession(context, stack);
  await resourceThatCannotStart(context, stack, stored);
}
```

Run: `pnpm --filter @lxfoundry/stint-conformance test test/resource-outage.test.ts`. Expected: PASS.

- [ ] **Step 3: Make the scenario required**

In `conformance/test/catalogue.test.ts`, add `10` to `REQUIRED`:

```ts
const REQUIRED = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 25, 26, 32, 34, 35, 36];
```

Run: `pnpm --filter @lxfoundry/stint-conformance test test/catalogue.test.ts`. Expected: FAIL, scenario 10 is
`pending`.

In `conformance/src/catalogue.ts`, import `resourceOutage` from `./scenarios/10-resource-outage.js` (after the import
of scenario 9), and replace `pending(10, "Resource outage", ["stack"], "ownStack"),` with:

```ts
  required(10, "Resource outage", resourceOutage, ["stack"], "ownStack"),
```

In `docs/specs/stint-system.md`, section 12.7, replace row 10 with:

```markdown
| 10 | Resource outage: an outage reported to the gate while a connection is open; then an open on a gate whose resource cannot start | Stack | The connection is dropped (`4503`) within 5 s. Each session is closed with `WaiveMinimum` by the receiver authorizer: the receiver is paid `rate × elapsed` alone and the buyer refunded the rest. The open is answered `503 resource_unavailable` with the close's `paid`, `refunded` and `transaction` |
```

- [ ] **Step 4: Run the scenario**

Run:

```bash
anchor build
pnpm --filter @lxfoundry/stint-conformance test
pnpm e2e:local --only=10
pnpm e2e:local --only=10,9,26,34
```

Expected: PASS. Scenario 10 passes, and so do the scenarios that restart the gate or rely on its timers. If the
`minSeconds` check fails on `local`, the open-to-close path takes over 5 s on this machine: read the run's timings
before changing anything.

- [ ] **Step 5: Commit**

```bash
git add conformance docs/specs/stint-system.md
git commit -m "Run scenario 10, a resource outage, as required"
```

---

### Task 7: The spec, the README and the plans

**Files:**
- Modify: `docs/specs/stint-system.md`, `README.md`, `docs/plans/README.md`

- [ ] **Step 1: Section 4.3**

After the paragraph that begins "`AtExpiry` is how the gate and the sweeper close at the end.", add:

```markdown
  `WaiveMinimum` is how the gate closes when its resource fails (section 7.3), and how a resource
  ends a session through the gate (section 7.7). Only the receiver authorizer, which acts for the
  receiver, may give up the minimum, before or after `paid_until`; any other closer fails with
  `Unauthorized`.
```

- [ ] **Step 2: Section 7.1**

In the table, in the `POST /sessions?seconds=N` row, replace:

```text
`503 already_processed` (the payment may have landed: below); `400 invalid_duration` |
```

with:

```text
`503 already_processed` (the payment may have landed: below); `503 resource_unavailable {session, paid, refunded, transaction}` or `{session, closing: true}` (the payment settled, but the resource could not start: below); `400 invalid_duration` |
```

In the `POST /sessions/:id/top-up?seconds=N` row, replace:

```text
; `502` after a top-up settled when the node
```

with:

```text
; `503 resource_unavailable` (the resource has failed and the session is closing: section 7.3); `502` after a top-up settled when the node
```

In the `GET /sessions/:id/ws` row, replace:

```text
`502` (the chain cannot be read for a session the gate does not track); `503` |
```

with:

```text
`502` (the chain cannot be read for a session the gate does not track); `503` (the gate is stopping, or the resource has failed) |
```

After the bullet "When the facilitator answers `already_processed`", add:

```markdown
- **`503 resource_unavailable` to an open is final.** The payment settled and the session opened,
  but `provision()` failed, so the gate closed the session with `WaiveMinimum` before answering
  (section 7.3). The body names the `session`, and, once the close is confirmed, its `paid`,
  `refunded` and `transaction`, as a close answers. If the close has not confirmed, it holds
  `closing: true`, and the gate keeps trying. The answer carries `PAYMENT-RESPONSE`. The client
  does not poll (section 9.3).
```

- [ ] **Step 3: Section 7.3**

Replace the row "`provision()` fails" with:

```markdown
| `provision()` fails | A resource outage. The session is tracked all the same, without the idle timer, and enters outage (the row "A session in outage"), whatever `closeOnOutage` says, since nothing was served: close. The open is answered `503 resource_unavailable` once that close has confirmed, with its amounts, or failed, with `closing: true` (section 7.1). A retried open of the session gets the same answer while the gate tracks it, and `404` once it has ended. `teardown(outage)` still runs, so a resource that started halfway is cleaned up | `WaiveMinimum` |
```

Replace the row "Resource outage (`closeOnOutage`)" with:

```markdown
| Resource outage, reported by the resource (in middleware mode, `reportOutage(session)`: section 7.6) | With `closeOnOutage`: drop connections (`4503`) before anything else, stop the idle timer, close; the session is in outage. With it off, nothing changes | `WaiveMinimum` |
| A session in outage, until it ends | A close that does not end the session is tried again on the waits of the end timer's retries (`endRetrySeconds` for 30 s, then twice the previous wait, up to 60 s). Every `Standard` close the gate sends, the buyer's included, waives the minimum instead. A close already in flight when the outage began is joined, and keeps its kind. A connect is answered `503`; a top-up `503 resource_unavailable`, before any payment. The idle timer is not armed again | `WaiveMinimum` |
```

- [ ] **Step 4: Sections 7.4 to 7.6**

In 7.4, the `4503` row's meaning becomes: `The resource is unavailable; the session is closed, or being closed, without the minimum charge`.

In 7.5, after the "Close on outage" bullet's text, add:

```markdown
  With `closeOnOutage` off, a reported outage changes nothing, and the session runs on under its
  other rules. A `provision()` that fails closes the session waiving the minimum either way. The
  charge runs to the close that lands: if the facilitator cannot settle the first try, the time
  until a later try lands is charged too.
```

In 7.6, after the paragraph "`provision` is called once, …", add:

```markdown
A `provision` that throws is a resource outage (section 7.3): `teardown` still runs once, with the
reason `outage`. In middleware mode the gate also offers `reportOutage(session)`, which the
application calls for each session a failure of the resource affects. It resolves with `closed`
(the session has ended), `closing` (its close is being tried again), `ignored` (`closeOnOutage` is
off) or `unknown` (the gate does not track the session, the session has ended, or the gate has
stopped: a stopped gate closes nothing, and the sweeper settles the session at its end).
```

- [ ] **Step 5: Sections 9.3 and 12.2**

In 9.3, after the bullet "A timeout or a `5xx` after paying is treated the same way. …", add:

```markdown
- Except `503 resource_unavailable` to an open, which is final (section 7.1): the client reports
  that the resource is unavailable and the session closed without the minimum charge, with what
  the close paid and refunded. Only what it paid stays counted in the period budget. While the
  gate is still closing the session, or when the gate could not read the close's amounts and
  names only its transaction, the whole deposit does.
```

In 12.2, in the "Stack control" bullet, replace:

```markdown
  clock running ahead of the wall clock (scenario 34), and stop the facilitator, its sweeper included, and start it
  again on the same address while Kora keeps running (scenario 25).
```

with:

```markdown
  clock running ahead of the wall clock (scenario 34), stop the facilitator, its sweeper included, and start it
  again on the same address while Kora keeps running (scenario 25), start the gate with a resource that cannot
  start, so that every `provision()` fails, and report an outage of the resource to the gate (scenario 10).
```

- [ ] **Step 6: The README and the plans**

In `README.md`:
- in the status paragraph, after "…one in another mint is refused.", add: "When the resource fails, or cannot start for
  a session just paid for, the gate closes the session without the minimum charge, so the buyer pays only for the time
  served.";
- in "Before a production release", delete the row of #30 ("Close without the minimum charge when the resource fails").

In `docs/plans/README.md`, in the stages table, set the Plan cell of stage 8 to
`[08-resource-outage.md](08-resource-outage.md) (part 1: `WaiveMinimum` and the resource outage, scenario 10)`.

- [ ] **Step 7: Check and commit**

Run: `pnpm typecheck && pnpm test`. Expected: PASS.

```bash
git add docs/specs/stint-system.md README.md docs/plans/README.md
git commit -m "Describe the outage close in the specification and the README"
```

---

### Task 8: The branch level, and devnet

**Files:**
- Modify: `README.md` (the deployed program's size and hash, and the devnet line)

- [ ] **Step 1: The branch level**

Run:

```bash
anchor build && cargo test -p stint
pnpm typecheck && pnpm test
pnpm test:e2e
pnpm e2e:local
```

Expected: PASS. Every required scenario passes on `local`, 10 included. Run `pnpm e2e:local` five times in a row;
every run passes.

- [ ] **Step 2: Upgrade the program on devnet (the operator, with the program's upgrade authority)**

The change adds a close kind that was refused and changes no other path. The account layout and the IDL are
unchanged, so deployed clients and sellers keep working through the upgrade without a change.

Upgrade from the commit that will be merged: after the branch has been reviewed as a whole, and after any change that
review brings to `programs/`. A later change to the program means building, upgrading and verifying again. No devnet
run may be in progress, from this checkout or any other: the program cannot be invoked for the rest of the slot in
which the upgrade lands.

```bash
anchor build --verifiable
scripts/deploy-devnet.sh --payer <payer keypair> --upgrade-authority <upgrade authority keypair> --program target/verifiable/stint.so --dry-run
scripts/deploy-devnet.sh --payer <payer keypair> --upgrade-authority <upgrade authority keypair> --program target/verifiable/stint.so
scripts/verify-deployment.sh target/verifiable/stint.so
```

Expected: the dry run prints the upgrade it would send; the upgrade confirms; the verification exits 0, the deployed
bytes equal the verifiable build's. Note the size and the sha256 it prints.

- [ ] **Step 3: Devnet runs (the operator, with the devnet seed)**

Run `pnpm e2e:devnet` twice. Expected, both times:
- every required scenario passes, 10 included;
- no session and no delegation is left: the clean-ups at start and end report no problem;
- the funding key's USDC is unchanged.

- [ ] **Step 4: Record the devnet runs**

In `README.md`:
- in the paragraph on the devnet program, replace "197,680 bytes, sha256 `9cee476f…`" with the size and the sha256
  that `scripts/verify-deployment.sh` printed in Step 2;
- the line "Scenarios 1, 2, … 35 and 36 pass on devnet." becomes "Scenarios 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14,
  15, 16, 17, 18, 19, 20, 22, 24, 25, 26, 32, 34, 35 and 36 pass on devnet."

Put the two reports' counts and the upgrade's transaction in the PR's description.

```bash
git add README.md
git commit -m "Record the upgraded devnet program and the devnet runs with scenario 10"
```

## Done when

- [ ] The program accepts `WaiveMinimum` signed by the receiver authorizer, charging `elapsed` alone, and refuses any
      other closer with `Unauthorized`, before and after `paid_until`; the LiteSVM tests cover each signer, a waiver at
      the open's second, after a claim, and after `paid_until`.
- [ ] The gate's `reportOutage` drops the connections with `4503` and closes with `WaiveMinimum`; a failed close is
      tried again on the end timer's waits; a session in outage refuses connects and top-ups with `503`, and its buyer's
      close waives the minimum; `closeOnOutage: false` ignores a reported outage.
- [ ] A `provision()` that fails closes the session with `WaiveMinimum`, whatever `closeOnOutage` says, and the open
      is answered `503 resource_unavailable` with the close's amounts, or `closing: true`.
- [ ] The client reports that `503` as final, and keeps only what the close paid locked in its budget.
- [ ] Scenario 10 is `required` and passes on `local`, five runs in a row, with every earlier required scenario.
- [ ] The program is upgraded on devnet from the reviewed commit, the deployed bytes verified against the verifiable
      build and recorded in the README, and `pnpm e2e:devnet` passes twice with scenario 10.
- [ ] The spec (sections 4.3, 7.1, 7.3 to 7.6, 9.3, 12.2, 12.7) and the README describe what was built.
- [ ] `pnpm typecheck`, `pnpm test` and CI are green on the branch; the PR is reviewed and merged, closing #30.
