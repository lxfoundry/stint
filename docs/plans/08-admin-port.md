# Stage 8, Part 2: The Admin Port Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or
> executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** A resource can end a session through a private admin port on the gate
([#31](https://github.com/lxfoundry/stint/issues/31)). On `POST /admin/sessions/:id/close` with a valid resource key, the
gate drops the session's connections with `4503` and closes it with `WaiveMinimum`, so the buyer pays for the time
served alone and gets the rest back. Scenario 30, "The resource closes a session through the admin port", becomes
`required` and passes on `local` and on devnet.

**Architecture:**
- **The command is an outage the resource asks for.** Part 1 built the outage state: connections dropped with `4503`, a
  `WaiveMinimum` close tried again until it lands, connects and top-ups refused with `503`, every close the gate makes
  waiving the minimum. A new `Gate.closeByResource(session)` enters that state with a close plan of its own
  (`WaiveMinimum`, reason `admin`, code `4503`), whatever `closeOnOutage` says, since the resource asked for it. The
  outage close and its retries carry the plan the outage started with, so the session ends with the reason `admin`.
- **The admin port is a separate listener.** `createAdminServer(gate, options)` in `packages/gate` serves
  `POST /admin/sessions/:id/close` on its own port, on `127.0.0.1` unless told otherwise. It authenticates with a resource
  key, `Authorization: Bearer <key>`, one of a list. `auth` is a choice of method, of which the key is the only one built,
  so that mutual TLS can be added without changing the key's configuration.
- **The key check is shared.** The facilitator already checks its API keys in constant time over SHA-256 digests. That
  check moves to `@lxfoundry/stint-x402`, and the facilitator and the admin port both use it.
- **The client's behaviour does not change.** It already reads `4503` as "closed, or being closed": a top-up is refused,
  a close still runs. Only the message it gives the agent for `4503` names the second cause, as the spec's row does.
- **Harness:** the example stream starts the admin port when given keys and exposes its URL. The services generate a
  random key per run. `StackControl` gains `closeByResource(session, { key })`, and scenario 30 runs it with a wrong key,
  then with the right one.

**Tech Stack:** TypeScript 7.0.2, vitest 5.0.5, `@solana/kit` 8.5.0, `ws`, `node:http`, `node:crypto`; Surfpool 1.6.1 and
Kora 2.0.5 for the scenarios. No program change.

**Spec:** `docs/specs/stint-system.md`:
- section 7.3 (the row "Admin command");
- section 7.4 (`4503`);
- section 7.6 (what the gate offers in middleware mode);
- section 7.7 ("Commands from the resource");
- sections 12.2 and 12.7 (stack control, scenario 30).

**Base:** `main`. Branch `feat/admin-port` from it.

## Global Constraints

- Platform: Linux x86-64; on Windows, everything runs inside WSL 2. Run every command from the repository root,
  inside WSL. Keep scratch files under the home directory or a git-ignored folder of the repository, not `/tmp`.
- **Devnet only.** No transaction from this repository's code or scripts reaches another network.
- **No program change.** The program already accepts `close(WaiveMinimum)` signed by the receiver authorizer, at any
  time. Nothing under `programs/` changes, and the devnet program is not upgraded.
- Amounts are `bigint` in TypeScript, never `number`; amounts in JSON bodies are decimal strings.
- **No secrets, ever, in any commit, log or error message.** An admin key is never logged and never quoted in an error.
  The harness generates its admin key at random for each run.
- **The admin port listens on `127.0.0.1` by default.** Across hosts it belongs on a private network or behind a proxy that
  ends TLS.
- **Admin keys:** `Authorization: Bearer <key>`, any of a list, each at least 32 characters, compared in constant time over
  SHA-256 digests. The facilitator keeps its own rules: the shared check does not add the length floor to its API keys.
- **The admin close is the outage close with the reason `admin`:** `WaiveMinimum`, connections dropped with `4503` before
  anything else, tried again until it lands, whatever `closeOnOutage` says. A close already in flight is joined and keeps
  its kind and its reason. A session already in outage keeps the reason `outage`.
- **A stopped gate closes nothing:** `closeByResource` on a stopped gate answers `unknown`, and the admin port `404`.
- Scenario statuses follow the ratchet of spec section 12.2: scenario 30 is `pending`, becomes `required` in the commit
  where it first passes on `local`, and never goes back.
- Test first: write the failing test, run it, implement, run it again, commit.
- Commit messages are neutral, technical and in the present tense.

## What this builds, and what it leaves out

**Builds:**
- `isKnownKey` and `keyDigest` in `@lxfoundry/stint-x402`, used by the facilitator and the admin port;
- `Gate.closeByResource(session)` and `ResourceCloseOutcome`;
- `createAdminServer` with `AdminAuth`, `AdminServerOptions`, `AdminServer` and `MIN_ADMIN_KEY_LENGTH`;
- the example stream's `admin` option and `adminUrl`, the services' admin key and `closeByResource`,
  `StackControl.closeByResource`;
- scenario 30, `required`;
- the spec and the README.

**Leaves out:**
- **Mutual TLS** ([#52](https://github.com/lxfoundry/stint/issues/52)), the other method section 7.7 allows. It comes with
  the gate's TLS settings towards the resource. `AdminAuth` is a union of one member today, so that a second one is added
  beside it.
- **Other commands.** The port serves the close alone.
- **The hosted seller** (`examples/seller`) does not open an admin port: its resource runs in the gate's process, where
  `closeByResource` is a call.
- **Rate limiting.** The port is private, and every request is authenticated before anything else.

## File structure

| File | Change | Responsibility |
|---|---|---|
| `packages/x402/src/api-key.ts`, `packages/x402/test/api-key.test.ts` | Create | `keyDigest`, `isKnownKey` |
| `packages/x402/src/index.ts` | Modify | Exports them |
| `apps/facilitator/src/server.ts` | Modify | Uses the shared check |
| `packages/gate/src/types.ts` | Modify | `ResourceCloseOutcome`; the `admin` reason's doc |
| `packages/gate/src/gate.ts` | Modify | `closeByResource`; the outage close carries its close plan |
| `packages/gate/test/resource-close.test.ts` | Create | Unit tests of `closeByResource` |
| `packages/gate/src/admin.ts`, `packages/gate/test/admin.test.ts` | Create | The admin port |
| `packages/gate/src/index.ts` | Modify | Exports the new names |
| `examples/solana-stream/src/server.ts`, `examples/solana-stream/test/server.test.ts` | Modify | The `admin` option and `adminUrl` |
| `conformance/src/types.ts`, `conformance/test/types.test.ts` | Modify | `AdminCloseAnswer`, `StackControl.closeByResource` |
| `conformance/test/expired-session-nobody-closes.test.ts`, `conformance/test/gate-and-facilitator-unreachable.test.ts`, `conformance/test/resource-outage.test.ts` | Modify | Their fake stacks gain `closeByResource` |
| `e2e/src/targets/services.ts`, `e2e/src/targets/local.ts`, `e2e/src/targets/devnet.ts`, `e2e/test/services.test.ts` | Modify | The admin key, `closeByResource`, wired to the current gate |
| `conformance/src/waived.ts` | Create | `assertWaived`, moved out of scenario 10 |
| `conformance/src/scenarios/10-resource-outage.ts` | Modify | Imports `assertWaived` |
| `conformance/src/scenarios/30-admin-close.ts` | Create | Scenario 30 |
| `conformance/src/catalogue.ts`, `conformance/test/catalogue.test.ts` | Modify | Scenario 30 required |
| `packages/client/src/tools.ts`, `packages/client/test/tools.test.ts` | Modify | The `4503` message names the resource's close |
| `docs/specs/stint-system.md`, `README.md`, `docs/plans/README.md` | Modify | What was built |

---

### Task 1: The key check, shared

**Files:**
- Create: `packages/x402/src/api-key.ts`
- Create: `packages/x402/test/api-key.test.ts`
- Modify: `packages/x402/src/index.ts`
- Modify: `apps/facilitator/src/server.ts`

**Interfaces:**
- Produces: `keyDigest(key: string): Buffer` and `isKnownKey(presented: string, configured: readonly Buffer[]): boolean`,
  exported by `@lxfoundry/stint-x402`. Task 3 uses both.

- [ ] **Step 1: Write the failing test**

Create `packages/x402/test/api-key.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { isKnownKey, keyDigest } from "../src/api-key.js";

describe("keyDigest", () => {
  it("is the SHA-256 of the key's UTF-8 bytes", () => {
    expect(keyDigest("abc").toString("hex")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("isKnownKey", () => {
  const configured = ["first-key", "second-key"].map(keyDigest);

  it("knows each configured key", () => {
    expect(isKnownKey("first-key", configured)).toBe(true);
    expect(isKnownKey("second-key", configured)).toBe(true);
  });

  it("refuses another key, a prefix, an extension, and the empty string", () => {
    for (const presented of ["third-key", "first-ke", "first-key2", ""]) expect(isKnownKey(presented, configured)).toBe(false);
  });

  it("refuses every key when none is configured", () => {
    expect(isKnownKey("first-key", [])).toBe(false);
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `pnpm --filter @lxfoundry/stint-x402 test api-key`
Expected: FAIL, the module `../src/api-key.js` cannot be found.

- [ ] **Step 3: Write the check**

Create `packages/x402/src/api-key.ts`:

```ts
import { createHash, timingSafeEqual } from "node:crypto";

/** The SHA-256 digest of a key: what is compared, and what a record may hold in the key's place (spec §5.5). */
export function keyDigest(key: string): Buffer {
  return createHash("sha256").update(key, "utf8").digest();
}

/**
 * Whether `presented` is one of the keys whose digests are `configured`. Compared in constant time over SHA-256
 * digests, which have one length whatever the keys', and against every key without stopping early.
 */
export function isKnownKey(presented: string, configured: readonly Buffer[]): boolean {
  const candidate = keyDigest(presented);
  let found = false;
  for (const key of configured) found = timingSafeEqual(candidate, key) || found;
  return found;
}
```

In `packages/x402/src/index.ts`, after `export * from "./close-url.js";`, add:

```ts
export * from "./api-key.js";
```

- [ ] **Step 4: Run it to see it pass**

Run: `pnpm --filter @lxfoundry/stint-x402 test api-key`
Expected: PASS.

- [ ] **Step 5: The facilitator uses it**

In `apps/facilitator/src/server.ts`, delete the first line:

```ts
import { createHash, timingSafeEqual } from "node:crypto";
```

Replace:

```ts
import { HttpError, SCHEME, X402_VERSION, readJson, sendJson, type Network, type RetryOptions, type SupportedResponse } from "@lxfoundry/stint-x402";
```

with:

```ts
import { HttpError, SCHEME, X402_VERSION, isKnownKey, keyDigest, readJson, sendJson, type Network, type RetryOptions, type SupportedResponse } from "@lxfoundry/stint-x402";
```

Delete:

```ts
const digest = (key: string) => createHash("sha256").update(key, "utf8").digest();

/**
 * Whether `presented` is one of the configured keys. Compared in constant time over SHA-256
 * digests, which have one length whatever the keys', and against every key without stopping early.
 */
function isKnownKey(presented: string, configured: readonly Buffer[]): boolean {
  const candidate = digest(presented);
  let found = false;
  for (const key of configured) found = timingSafeEqual(candidate, key) || found;
  return found;
}

```

Replace `const apiKeys = config.apiKeys.map(digest);` with `const apiKeys = config.apiKeys.map(keyDigest);`, and
`const apiKey = digest(key).toString("hex");` with `const apiKey = keyDigest(key).toString("hex");`.

- [ ] **Step 6: Check and commit**

Run: `pnpm typecheck && pnpm --filter @lxfoundry/stint-x402 test && pnpm --filter @lxfoundry/stint-facilitator test`
Expected: PASS. The facilitator's tests of `401` on `/verify` and `/settle` pass unchanged.

```bash
git add packages/x402/src/api-key.ts packages/x402/test/api-key.test.ts packages/x402/src/index.ts apps/facilitator/src/server.ts
git commit -m "Share the constant-time key check between the facilitator and the gate"
```

---

### Task 2: `closeByResource` in the gate

**Files:**
- Modify: `packages/gate/src/types.ts`
- Modify: `packages/gate/src/gate.ts`
- Modify: `packages/gate/src/index.ts`
- Test: `packages/gate/test/resource-close.test.ts`

**Interfaces:**
- Consumes: the outage state of part 1 in `gate.ts`: `startOutage`, `outageClose`, `retryOutage`, `OUTAGE_CLOSE`,
  `Tracked.outage`.
- Produces:
  - `Gate.closeByResource(session: Address): Promise<ResourceCloseOutcome>`;
  - `ResourceCloseOutcome`, exported by `@lxfoundry/stint-gate`:
    `{ status: "closed"; paid?: bigint; refunded?: bigint; transaction?: string } | { status: "closing" } | { status: "unknown" }`;
  - the log entry `{ event: "resource_close", session }`.

- [ ] **Step 1: Write the failing tests**

Create `packages/gate/test/resource-close.test.ts`:

```ts
import { generateKeyPairSigner } from "@solana/kit";
import { CloseKind } from "@lxfoundry/stint-program-client";
import { readElapsedPayload } from "@lxfoundry/stint-x402";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NOW_MS, closeKindOf, helpers, startHarness, type Harness } from "./harness.js";

/** The harness's `endRetrySeconds`: the wait before a failed close is tried again, for the first 30 s. */
const RETRY_MS = 3_000;
/** The harness's `idleCloseSeconds`, and the end of its sessions' paid time on the session clock. */
const IDLE_MS = 10_000;
const END_DUE = NOW_MS + 30_000;

describe("a close the resource asks for (spec §7.3, §7.7)", () => {
  let h: Harness;
  const { open, closeWith, settleDown, token, connect, topUpOffers, prepareOpen, send } = helpers(() => h);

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

  it("drops the connections with 4503, closes waiving the minimum, tears down with admin, and answers the close's amounts", async () => {
    const { session, closed } = await openConnected();

    expect(await h.gate.closeByResource(session)).toEqual({ status: "closed", paid: 8_000n, refunded: 22_000n, transaction: "sig" });

    expect(await closed).toBe(4503);
    expect(closes().map(closeKindOf)).toEqual([CloseKind.WaiveMinimum]);
    expect(h.calls.teardown).toEqual(["admin"]);
    expect(h.logs).toContainEqual({ event: "resource_close", session });
    expect(h.timers.pending).toEqual([]);
  });

  it("drops the connections before the close confirms", async () => {
    const { session, closed } = await openConnected();
    const release = holdClose();

    const asked = h.gate.closeByResource(session);

    expect(await closed).toBe(4503);
    expect(h.calls.teardown).toEqual([]);
    release();
    expect((await asked).status).toBe("closed");
  });

  it("closes even when closeOnOutage is false: the resource asked for it", async () => {
    await stop(h);
    h = await startHarness({ closeOnOutage: false });
    const { session } = await open();

    expect((await h.gate.closeByResource(session)).status).toBe("closed");

    expect(closes().map(closeKindOf)).toEqual([CloseKind.WaiveMinimum]);
    expect(h.calls.teardown).toEqual(["admin"]);
  });

  it("answers unknown for an address it does not track, a session that has ended, and once the gate has stopped", async () => {
    expect(await h.gate.closeByResource((await generateKeyPairSigner()).address)).toEqual({ status: "unknown" });
    const { session } = await open();
    expect((await closeWith(session)).status).toBe(200);
    expect(await h.gate.closeByResource(session)).toEqual({ status: "unknown" });
    const other = await open();

    await h.gate.close();

    expect(await h.gate.closeByResource(other.session)).toEqual({ status: "unknown" });
    expect(closes()).toHaveLength(1);
  });

  it("answers unknown while the session's provision() runs", async () => {
    let release!: () => void;
    h.hold.provision = new Promise<void>((resolve) => (release = resolve));
    const { session, payload } = await prepareOpen();
    const opening = send(payload);
    await expect.poll(() => h.calls.provision).toHaveLength(1);

    expect(await h.gate.closeByResource(session)).toEqual({ status: "unknown" });

    release();
    expect((await opening).status).toBe(201);
    expect(closes()).toEqual([]);
  });

  it("answers unknown, and sends no close, while it ends a session another party closed", async () => {
    const { session } = await open();
    let release!: () => void;
    h.hold.lastClose = new Promise<void>((resolve) => (release = resolve));
    // The account is gone: the gate looks up the close that removed it, and is held there.
    h.watchers.get(session)!.onChange(undefined);

    expect(await h.gate.closeByResource(session)).toEqual({ status: "unknown" });

    release();
    await expect.poll(() => h.calls.teardown).toEqual(["closedElsewhere"]);
    expect(closes()).toEqual([]);
  });

  it("answers closing when the close fails, refuses connects and top-ups meanwhile, and tries again until it lands", async () => {
    const { session, closed } = await openConnected();
    h.fail.settleClose = true;

    expect(await h.gate.closeByResource(session)).toEqual({ status: "closing" });

    expect(await closed).toBe(4503);
    expect((await connect(session, await token(session, "connect"))).status).toBe(503);
    const topUp = await topUpOffers(session);
    expect(topUp.status).toBe(503);
    expect(topUp.body).toEqual({ error: "resource_unavailable", session });
    const [retry] = outageTimers();
    expect(retry?.delayMs).toBe(RETRY_MS);

    h.fail.settleClose = false;
    h.timers.fire(retry!);
    await expect.poll(() => h.calls.teardown).toEqual(["admin"]);
    expect(closes().map(closeKindOf)).toEqual([CloseKind.WaiveMinimum, CloseKind.WaiveMinimum]);
    expect(h.timers.pending).toEqual([]);
  });

  it("joins a close already in flight, which keeps its kind and its reason", async () => {
    const { session } = await open();
    const release = holdClose();
    const buyerClose = closeWith(session);
    await settleDown();

    const asked = h.gate.closeByResource(session);
    release();

    expect((await buyerClose).status).toBe(200);
    expect(await asked).toEqual({ status: "closed", paid: 8_000n, refunded: 22_000n, transaction: "sig" });
    expect(closes().map(closeKindOf)).toEqual([CloseKind.Standard]);
    expect(h.calls.teardown).toEqual(["closed"]);
  });

  it("joins an outage already reported: the session keeps the reason outage", async () => {
    const { session } = await open();
    h.fail.settleClose = true;
    expect(await h.gate.reportOutage(session)).toBe("closing");

    expect(await h.gate.closeByResource(session)).toEqual({ status: "closing" });

    expect(closes()).toHaveLength(1);
    h.fail.settleClose = false;
    h.timers.fire(outageTimers()[0]!);
    await expect.poll(() => h.calls.teardown).toEqual(["outage"]);
  });

  it("joins its own close when asked twice: one close is sent", async () => {
    const { session } = await open();
    h.fail.settleClose = true;

    expect(await h.gate.closeByResource(session)).toEqual({ status: "closing" });
    expect(await h.gate.closeByResource(session)).toEqual({ status: "closing" });

    expect(closes()).toHaveLength(1);
    h.fail.settleClose = false;
    h.timers.fire(outageTimers()[0]!);
    await expect.poll(() => h.calls.teardown).toEqual(["admin"]);
  });

  it("keeps the reason admin when an outage is reported afterwards, even with closeOnOutage false", async () => {
    await stop(h);
    h = await startHarness({ closeOnOutage: false });
    const { session } = await open();
    h.fail.settleClose = true;
    expect(await h.gate.closeByResource(session)).toEqual({ status: "closing" });

    // The session is in outage already: the report joins its close rather than being ignored.
    expect(await h.gate.reportOutage(session)).toBe("closing");

    expect(closes()).toHaveLength(1);
    h.fail.settleClose = false;
    h.timers.fire(outageTimers()[0]!);
    await expect.poll(() => h.calls.teardown).toEqual(["admin"]);
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter @lxfoundry/stint-gate test resource-close`
Expected: FAIL, `h.gate.closeByResource is not a function`.

- [ ] **Step 3: The outcome's type**

In `packages/gate/src/types.ts`, replace:

```ts
/** Why a session ended, as `teardown` receives it. `idle`: no connection came back within `idleCloseSeconds`. */
```

with:

```ts
/**
 * Why a session ended, as `teardown` receives it. `idle`: no connection came back within `idleCloseSeconds`. `admin`: the
 * resource asked the gate to close it (`Gate.closeByResource`, the admin port: spec §7.7).
 */
```

After the line `export type OutageOutcome = "closed" | "closing" | "ignored" | "unknown";`, add:

```ts

/**
 * What `Gate.closeByResource` did (spec §7.3, §7.7):
 * - `closed`: the session has ended. When the gate's close, or a close already in flight that it joined, ended it: that
 *   close's `transaction`, with its `paid` and `refunded` when its `Closed` event could be read. Neither when another
 *   party's close ended it;
 * - `closing`: the session is in outage, its connections are dropped, and its close did not confirm: the gate tries it
 *   again until the session ends;
 * - `unknown`: as for `reportOutage`: this gate does not track the session, the session has ended, the gate has stopped,
 *   or the session's `provision()` is still running.
 */
export type ResourceCloseOutcome =
  | { readonly status: "closed"; readonly paid?: bigint; readonly refunded?: bigint; readonly transaction?: string }
  | { readonly status: "closing" }
  | { readonly status: "unknown" };
```

In `packages/gate/src/index.ts`, replace:

```ts
export type { EndReason, GateConfig, OutageOutcome, ResourceAdapter, SessionInfo, Timers } from "./types.js";
```

with:

```ts
export type { EndReason, GateConfig, OutageOutcome, ResourceAdapter, ResourceCloseOutcome, SessionInfo, Timers } from "./types.js";
```

- [ ] **Step 4: The outage close carries its close plan**

In `packages/gate/src/gate.ts`, replace:

```ts
import { CLOSE_CODES, type EndReason, type GateConfig, type OutageOutcome, type SessionInfo, type Timers } from "./types.js";
```

with:

```ts
import { CLOSE_CODES, type EndReason, type GateConfig, type OutageOutcome, type ResourceCloseOutcome, type SessionInfo, type Timers } from "./types.js";
```

In the `Gate` interface, after `  reportOutage(session: Address): Promise<OutageOutcome>;`, add:

```ts
  /**
   * The resource asks the gate to end `session` (spec §7.3, §7.7). The session enters outage as on `reportOutage`, whatever
   * `closeOnOutage` says, since the resource asked for it: its connections are dropped with `4503`, and it is closed
   * waiving the minimum charge, tried again until that lands; it ends with the reason `admin`. Resolves once the first
   * attempt has confirmed or failed, and, when it confirmed, after `teardown(…, "admin")` has run: a resource must not make
   * its `teardown` wait for this call. `createAdminServer` serves it on the admin port.
   */
  closeByResource(session: Address): Promise<ResourceCloseOutcome>;
```

After the line `const OUTAGE_CLOSE: ClosePlan = { kind: CloseKind.WaiveMinimum, reason: "outage", code: CLOSE_CODES.RESOURCE_UNAVAILABLE };`,
add:

```ts
/** The resource asked for the close (spec §7.7): an outage, but the session ends with the reason `admin`. */
const ADMIN_CLOSE: ClosePlan = { kind: CloseKind.WaiveMinimum, reason: "admin", code: CLOSE_CODES.RESOURCE_UNAVAILABLE };
```

After the function `upstream`:

```ts
async function upstream<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw error instanceof UpstreamError ? error : new UpstreamError(error);
  }
}
```

add:

```ts

/** `closeByResource`'s answer once the session has ended: what the close that ended it answered, if the gate sent or joined it. */
function closedOutcome(outcome: CloseOutcome | undefined): ResourceCloseOutcome {
  const body = (outcome?.ended ? outcome.body : {}) as { paid?: string; refunded?: string; transaction?: string };
  return {
    status: "closed",
    ...(body.paid === undefined ? {} : { paid: BigInt(body.paid) }),
    ...(body.refunded === undefined ? {} : { refunded: BigInt(body.refunded) }),
    ...(body.transaction === undefined ? {} : { transaction: body.transaction }),
  };
}
```

Replace `    if (failed) void startOutage(tracked);` with `    if (failed) void startOutage(tracked, OUTAGE_CLOSE);`.

Replace the function `startOutage` and its comment:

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
```

with:

```ts
  /**
   * The resource behind the session has failed, or asked for the close (spec §7.3): its connections are dropped with
   * `plan.code` before anything else, since nothing would flow over them, the idle timer stops, and the session is closed
   * with `plan`, which waives the minimum. A second report, or a command on a session already in outage, joins the outage
   * close's latest attempt, and the session keeps the plan it entered outage with.
   */
  function startOutage(tracked: Tracked<U>, plan: ClosePlan): Promise<CloseOutcome | undefined> {
    if (tracked.outage) return tracked.outage;
    disarm(tracked, "idle");
    for (const socket of tracked.connections) socket.close(plan.code, "resource unavailable");
    return (tracked.outage = outageClose(tracked, plan));
  }
```

In `outageClose`, replace:

```ts
  async function outageClose(tracked: Tracked<U>): Promise<CloseOutcome | undefined> {
```

with:

```ts
  async function outageClose(tracked: Tracked<U>, plan: ClosePlan): Promise<CloseOutcome | undefined> {
```

then replace:

```ts
      outcome = await (tracked.closing ??= startClose(tracked, OUTAGE_CLOSE));
```

with:

```ts
      outcome = await (tracked.closing ??= startClose(tracked, plan));
```

and replace:

```ts
    if (!outcome?.ended && !tracked.ended) retryOutage(tracked);
```

with:

```ts
    if (!outcome?.ended && !tracked.ended) retryOutage(tracked, plan);
```

Replace the function `retryOutage` and its comment:

```ts
  /** Arms the next try of the outage close, on the end close's waits (`backOff`). */
  function retryOutage(tracked: Tracked<U>): void {
    const retry = (tracked.outageRetry ??= { since: sessionClock(), delayMs: endRetryMs });
    arm(tracked, "outage", sessionClock() + backOff(retry), async (again) => {
      again.outage = outageClose(again);
      await again.outage;
    });
  }
```

with:

```ts
  /** Arms the next try of the outage close, with the plan the outage started with, on the end close's waits (`backOff`). */
  function retryOutage(tracked: Tracked<U>, plan: ClosePlan): void {
    const retry = (tracked.outageRetry ??= { since: sessionClock(), delayMs: endRetryMs });
    arm(tracked, "outage", sessionClock() + backOff(retry), async (again) => {
      again.outage = outageClose(again, plan);
      await again.outage;
    });
  }
```

In `reportOutage`, replace `      await startOutage(tracked);` with `      await startOutage(tracked, OUTAGE_CLOSE);`.

- [ ] **Step 5: `closeByResource`**

In the object `createGate` returns, replace:

```ts
      return tracked.ended ? "closed" : "closing";
    },
    async close() {
```

with:

```ts
      return tracked.ended ? "closed" : "closing";
    },
    async closeByResource(session) {
      const tracked = sessions.get(session);
      // A stopped gate closes nothing: the sweeper settles the session at its end.
      if (stopped || !tracked || tracked.ended || tracked.endingElsewhere) return { status: "unknown" };
      log({ event: "resource_close", session });
      // Whatever closeOnOutage says: the resource asked for the close.
      const outcome = await startOutage(tracked, ADMIN_CLOSE);
      return tracked.ended ? closedOutcome(outcome) : { status: "closing" };
    },
    async close() {
```

- [ ] **Step 6: Run the tests to see them pass**

Run: `pnpm --filter @lxfoundry/stint-gate test`
Expected: PASS, the new file and every earlier test of the gate, the outage tests included.

- [ ] **Step 7: Check and commit**

Run: `pnpm typecheck && pnpm test`
Expected: PASS.

```bash
git add packages/gate/src/types.ts packages/gate/src/gate.ts packages/gate/src/index.ts packages/gate/test/resource-close.test.ts
git commit -m "Close a session waiving the minimum when its resource asks for it"
```

---

### Task 3: The admin port

**Files:**
- Create: `packages/gate/src/admin.ts`
- Modify: `packages/gate/src/index.ts`
- Test: `packages/gate/test/admin.test.ts`

**Interfaces:**
- Consumes: `isKnownKey`, `keyDigest`, `sendJson` from `@lxfoundry/stint-x402` (Task 1); `Gate.closeByResource` and
  `ResourceCloseOutcome` (Task 2).
- Produces, exported by `@lxfoundry/stint-gate`:
  - `createAdminServer(gate: Pick<Gate, "closeByResource">, options: AdminServerOptions): Promise<AdminServer>`;
  - `AdminAuth = { method: "key"; keys: readonly string[] }`;
  - `AdminServerOptions = { auth: AdminAuth; host?: string; port?: number; log?: (entry) => void }`;
  - `AdminServer = { url: string; close(): Promise<void> }`;
  - `MIN_ADMIN_KEY_LENGTH = 32`.
- The answers of `POST /admin/sessions/:id/close`:
  - `200 {session, paid?, refunded?, transaction?}` (`closed`);
  - `202 {session, closing: true}` (`closing`);
  - `404 {error: "unknown_session"}` (`unknown`, or an id that is not an address);
  - `401 {error: "unauthorized"}` without a known key, before anything else, logged as `{ event: "admin_unauthorized" }`;
  - `404 {error: "not_found"}` on another path;
  - `405 {error: "method_not_allowed"}` with `Allow: POST` for another method;
  - `500 {error: "internal"}` when the gate throws.

- [ ] **Step 1: Write the failing tests**

Create `packages/gate/test/admin.test.ts`:

```ts
import { generateKeyPairSigner, type Address } from "@solana/kit";
import { afterEach, describe, expect, it } from "vitest";
import { createAdminServer, type AdminServer, type AdminServerOptions } from "../src/admin.js";
import type { ResourceCloseOutcome } from "../src/types.js";

const KEY = "resource-key-0123456789abcdefghijklmnop";
const NEXT_KEY = "resource-key-replacing-the-first-0123456";

describe("the admin port (spec §7.7)", () => {
  let server: AdminServer | undefined;
  /** The sessions the fake gate was asked to close. */
  let asked: Address[] = [];
  /** What the fake gate answers, or the error it throws. */
  let outcome: ResourceCloseOutcome | Error;
  const logs: Record<string, unknown>[] = [];

  async function start(options: Partial<AdminServerOptions> = {}): Promise<AdminServer> {
    asked = [];
    outcome = { status: "closed", paid: 8_000n, refunded: 22_000n, transaction: "sig" };
    server = await createAdminServer(
      {
        closeByResource: async (session) => {
          asked.push(session);
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
      },
      { auth: { method: "key", keys: [KEY] }, log: (entry) => logs.push(entry), ...options },
    );
    return server;
  }

  afterEach(async () => {
    await server?.close();
    server = undefined;
    logs.length = 0;
  });

  async function post(path: string, key?: string, method = "POST") {
    const response = await fetch(`${server!.url}${path}`, { method, headers: key === undefined ? {} : { authorization: `Bearer ${key}` } });
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, allow: response.headers.get("allow") };
  }
  const closePath = (session: string) => `/admin/sessions/${session}/close`;
  const anySession = async () => (await generateKeyPairSigner()).address;

  it("listens on 127.0.0.1 by default", async () => {
    await start();
    expect(server!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it("closes the session through the gate and answers 200 with the close's amounts, as decimal strings", async () => {
    await start();
    const session = await anySession();

    expect(await post(closePath(session), KEY)).toMatchObject({ status: 200, body: { session, paid: "8000", refunded: "22000", transaction: "sig" } });
    expect(asked).toEqual([session]);
  });

  it("answers 200 with the session alone when another party's close ended it", async () => {
    await start();
    const session = await anySession();
    outcome = { status: "closed" };

    const answer = await post(closePath(session), KEY);

    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ session });
  });

  it("answers 202 while the gate tries the close again, and 404 for a session the gate does not track", async () => {
    await start();
    const session = await anySession();

    outcome = { status: "closing" };
    expect(await post(closePath(session), KEY)).toMatchObject({ status: 202, body: { session, closing: true } });
    outcome = { status: "unknown" };
    expect(await post(closePath(session), KEY)).toMatchObject({ status: 404, body: { error: "unknown_session" } });
  });

  it("refuses a request without a known key with 401, and asks the gate nothing", async () => {
    await start();
    const session = await anySession();

    for (const key of [undefined, "wrong-key-0123456789abcdefghijklmnopq", `${KEY}x`, KEY.slice(0, -1)]) {
      expect(await post(closePath(session), key)).toMatchObject({ status: 401, body: { error: "unauthorized" } });
    }
    const unprefixed = await fetch(`${server!.url}${closePath(session)}`, { method: "POST", headers: { authorization: KEY } });
    expect(unprefixed.status).toBe(401);
    expect(asked).toEqual([]);
    // Each refusal is logged, without the key that was sent.
    expect(logs).toEqual(Array.from({ length: 5 }, () => ({ event: "admin_unauthorized" })));
    expect(JSON.stringify(logs)).not.toContain(KEY.slice(0, -1));
  });

  it("checks the key before the path, the method and the session: a caller without one learns nothing of the routes", async () => {
    await start();
    const session = await anySession();

    expect((await post(`/sessions/${session}/close`)).status).toBe(401);
    expect((await post(closePath(session), undefined, "GET")).status).toBe(401);
    expect((await post(closePath("not-an-address"))).status).toBe(401);
    expect(asked).toEqual([]);
  });

  it("accepts each of its keys, so that a key can be replaced without a moment when neither works", async () => {
    await start({ auth: { method: "key", keys: [KEY, NEXT_KEY] } });
    const session = await anySession();

    expect((await post(closePath(session), KEY)).status).toBe(200);
    expect((await post(closePath(session), NEXT_KEY)).status).toBe(200);
  });

  it("answers 404 for another path, 405 for another method, and 404 for an id that is not an address", async () => {
    await start();
    const session = await anySession();

    expect(await post(`/admin/sessions/${session}`, KEY)).toMatchObject({ status: 404, body: { error: "not_found" } });
    expect(await post(`/sessions/${session}/close`, KEY)).toMatchObject({ status: 404, body: { error: "not_found" } });
    expect(await post(closePath(session), KEY, "GET")).toMatchObject({ status: 405, body: { error: "method_not_allowed" }, allow: "POST" });
    expect(await post(closePath("not-an-address"), KEY)).toMatchObject({ status: 404, body: { error: "unknown_session" } });
    expect(asked).toEqual([]);
  });

  it("answers 500 when the gate fails, and logs the error without the key", async () => {
    await start();
    outcome = new Error("chain down");

    expect((await post(closePath(await anySession()), KEY)).status).toBe(500);

    expect(logs).toContainEqual({ event: "error", error: "chain down" });
    expect(JSON.stringify(logs)).not.toContain(KEY);
  });

  it("refuses a configuration without keys, with a short key, or with another method, without quoting a key", async () => {
    const gate = { closeByResource: async (): Promise<ResourceCloseOutcome> => ({ status: "unknown" }) };
    const short = "x".repeat(31);

    await expect(createAdminServer(gate, { auth: { method: "key", keys: [] } })).rejects.toThrow("at least one key");
    const error = await createAdminServer(gate, { auth: { method: "key", keys: [KEY, short] } }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(String(error)).toContain("at least 32 characters");
    expect(String(error)).not.toContain(short);
    await expect(createAdminServer(gate, { auth: { method: "mtls" } as never })).rejects.toThrow("authentication method");
    // 32 characters is enough.
    await (await createAdminServer(gate, { auth: { method: "key", keys: ["x".repeat(32)] } })).close();
  });

  it("stops listening when closed", async () => {
    const running = await start();
    await running.close();
    server = undefined;

    await expect(fetch(`${running.url}${closePath(await anySession())}`, { method: "POST" })).rejects.toThrow();
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter @lxfoundry/stint-gate test admin`
Expected: FAIL, the module `../src/admin.js` cannot be found.

- [ ] **Step 3: The admin port**

Create `packages/gate/src/admin.ts`:

```ts
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isAddress } from "@solana/kit";
import { isKnownKey, keyDigest, sendJson } from "@lxfoundry/stint-x402";
import type { Gate } from "./gate.js";
import type { ResourceCloseOutcome } from "./types.js";

/**
 * How the resource proves that a command is its own (spec §7.7). `key`: a bearer key, any of `keys`, so that a key can be
 * replaced without a moment when neither works. Mutual TLS is the other method the specification allows: it is added as a
 * second member of this union, `| { readonly method: "mtls"; … }`, and the key's configuration stays as it is.
 */
export type AdminAuth = { readonly method: "key"; readonly keys: readonly string[] };

export interface AdminServerOptions {
  readonly auth: AdminAuth;
  /**
   * The address the port listens on. Default `127.0.0.1`: the port is private. Across hosts it belongs on a private
   * network, or behind a proxy that ends TLS.
   */
  readonly host?: string;
  /** 0 (the default) picks a free port. */
  readonly port?: number;
  /** Where the port logs an error, and each refused request (`admin_unauthorized`). A key is never logged. */
  readonly log?: (entry: Record<string, unknown>) => void;
}

export interface AdminServer {
  /** `http://host:port`. */
  readonly url: string;
  /** Stops listening and drops the port's connections. The gate runs on. */
  close(): Promise<void>;
}

/** The shortest key the port accepts: 32 random bytes in base64url are 43 characters. */
export const MIN_ADMIN_KEY_LENGTH = 32;

/** `POST /admin/sessions/:id/close`; the id still has to be an address, which the regex does not say. */
const CLOSE_PATH = /^\/admin\/sessions\/([^/]+)\/close$/;

/** The digests of the keys `auth` names. A mistake in the configuration throws before the port listens, quoting no key. */
function adminKeys(auth: AdminAuth): Buffer[] {
  if (auth.method !== "key") {
    throw new TypeError(`The admin port does not support the authentication method ${String((auth as { method?: unknown }).method)}`);
  }
  if (auth.keys.length === 0) throw new TypeError("The admin port needs at least one key");
  if (auth.keys.some((key) => key.length < MIN_ADMIN_KEY_LENGTH)) {
    throw new TypeError(`Each admin key must be at least ${MIN_ADMIN_KEY_LENGTH} characters long`);
  }
  return auth.keys.map(keyDigest);
}

/** The answer to a close the resource asked for, by what the gate did. */
function closeAnswer(session: string, outcome: ResourceCloseOutcome): { status: number; body: Record<string, unknown> } {
  switch (outcome.status) {
    case "closed":
      return {
        status: 200,
        body: {
          session,
          ...(outcome.paid === undefined ? {} : { paid: outcome.paid.toString() }),
          ...(outcome.refunded === undefined ? {} : { refunded: outcome.refunded.toString() }),
          ...(outcome.transaction === undefined ? {} : { transaction: outcome.transaction }),
        },
      };
    case "closing":
      return { status: 202, body: { session, closing: true } };
    case "unknown":
      return { status: 404, body: { error: "unknown_session" } };
  }
}

/** The gate's admin port (spec §7.7): a listener of its own, separate from the public routes, that serves the resource's commands. */
export async function createAdminServer(gate: Pick<Gate, "closeByResource">, options: AdminServerOptions): Promise<AdminServer> {
  const keys = adminKeys(options.auth);
  const log = options.log ?? (() => {});
  const host = options.host ?? "127.0.0.1";

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // No command has a body: whatever is sent is read and dropped.
    request.resume();
    const header = request.headers.authorization;
    const key = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
    // Before anything else: without a known key, nothing is said about the routes or the sessions.
    if (key === undefined || !isKnownKey(key, keys)) {
      // Refusals are logged, so that a resource with the wrong key, or a caller probing the port, shows; the key is not.
      log({ event: "admin_unauthorized" });
      return sendJson(response, 401, { error: "unauthorized" });
    }
    const match = CLOSE_PATH.exec(new URL(request.url ?? "/", "http://admin").pathname);
    if (!match) return sendJson(response, 404, { error: "not_found" });
    if (request.method !== "POST") return sendJson(response, 405, { error: "method_not_allowed" }, { allow: "POST" });
    const session = match[1]!;
    if (!isAddress(session)) return sendJson(response, 404, { error: "unknown_session" });
    const answer = closeAnswer(session, await gate.closeByResource(session));
    sendJson(response, answer.status, answer.body);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      log({ event: "error", error: error instanceof Error ? error.message : String(error) });
      if (!response.headersSent) sendJson(response, 500, { error: "internal" });
      else response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    // An IPv6 address is bracketed in a URL.
    url: `http://${host.includes(":") ? `[${host}]` : host}:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
```

In `packages/gate/src/index.ts`, after `export { createGate, type Gate } from "./gate.js";`, add:

```ts
export { MIN_ADMIN_KEY_LENGTH, createAdminServer, type AdminAuth, type AdminServer, type AdminServerOptions } from "./admin.js";
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `pnpm --filter @lxfoundry/stint-gate test admin`
Expected: PASS.

- [ ] **Step 5: Check and commit**

Run: `pnpm typecheck && pnpm test`
Expected: PASS.

```bash
git add packages/gate/src/admin.ts packages/gate/src/index.ts packages/gate/test/admin.test.ts
git commit -m "Serve the resource's close on a private admin port authenticated by a key"
```

---

### Task 4: The harness closes a session through the admin port

**Files:**
- Modify: `examples/solana-stream/src/server.ts`
- Test: `examples/solana-stream/test/server.test.ts`
- Modify: `conformance/src/types.ts`
- Test: `conformance/test/types.test.ts`
- Modify: `conformance/test/expired-session-nobody-closes.test.ts`, `conformance/test/gate-and-facilitator-unreachable.test.ts`,
  `conformance/test/resource-outage.test.ts`
- Modify: `e2e/src/targets/services.ts`, `e2e/src/targets/local.ts`, `e2e/src/targets/devnet.ts`
- Test: `e2e/test/services.test.ts`

**Interfaces:**
- Consumes: `createAdminServer`, `AdminAuth`, `AdminServer` (Task 3).
- Produces:
  - `StreamConfig.admin?: { auth: AdminAuth; port?: number }` and `RunningStream.adminUrl?: string`;
  - `AdminCloseAnswer = { status: number; body: Record<string, unknown> }`, exported by `@lxfoundry/stint-conformance`;
  - `StackControl.closeByResource(session: Address, options?: { readonly key?: string }): Promise<AdminCloseAnswer>`.
    Task 5's scenario uses it;
  - `Services.adminKey: string` and `Services.closeByResource(session: Address, key?: string): Promise<AdminCloseAnswer>`.

- [ ] **Step 1: Write the failing tests**

In `examples/solana-stream/test/server.test.ts`, replace:

```ts
import { generateKeyPairSigner } from "@solana/kit";
```

with:

```ts
import { createServer, type AddressInfo } from "node:net";
import { generateKeyPairSigner } from "@solana/kit";
```

and at the end of the file, add:

```ts

describe("the stream's admin port", () => {
  const KEY = "resource-key-for-the-example-stream-0001";
  let stream: RunningStream | undefined;
  afterEach(async () => {
    await stream?.stop();
    stream = undefined;
  });

  it("is off without admin settings", async () => {
    stream = await startStream({ rpcWsUrl: NO_NODE, gate: await gateConfig() });
    expect(stream.adminUrl).toBeUndefined();
  });

  it("listens on loopback with the given keys, closes through the stream's gate, and stops with the stream", async () => {
    stream = await startStream({ rpcWsUrl: NO_NODE, gate: await gateConfig(), admin: { auth: { method: "key", keys: [KEY] } } });
    const adminUrl = stream.adminUrl!;
    expect(adminUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const session = (await generateKeyPairSigner()).address;
    const close = (key: string) => fetch(`${adminUrl}/admin/sessions/${session}/close`, { method: "POST", headers: { authorization: `Bearer ${key}` } });

    expect((await close("another-key-that-is-long-enough-0000000")).status).toBe(401);
    const answer = await close(KEY);
    expect(answer.status).toBe(404);
    expect(await answer.json()).toEqual({ error: "unknown_session" });

    await stream.stop();
    stream = undefined;
    await expect(close(KEY)).rejects.toThrow();
  });

  it("refuses a key that is too short, and leaves nothing running", async () => {
    // A port that was free a moment ago: the refused stream must give it back.
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    await expect(
      startStream({ rpcWsUrl: NO_NODE, port, gate: await gateConfig(), admin: { auth: { method: "key", keys: ["short"] } } }),
    ).rejects.toThrow("at least 32 characters");

    stream = await startStream({ rpcWsUrl: NO_NODE, port, gate: await gateConfig() });
    expect(new URL(stream.url).port).toBe(String(port));
  });
});
```

In `conformance/test/types.test.ts`, replace:

```ts
import type { Buyer, DirectChain, DirectSession, GateStartOptions, OtherMint, OutageReport, ScenarioContext, StackControl } from "../src/index.js";
```

with:

```ts
import type { AdminCloseAnswer, Buyer, DirectChain, DirectSession, GateStartOptions, OtherMint, OutageReport, ScenarioContext, StackControl } from "../src/index.js";
```

and after the line `    expectTypeOf<GateStartOptions["provisionFails"]>().toEqualTypeOf<boolean | undefined>();`, add:

```ts
    expectTypeOf<ReturnType<StackControl["closeByResource"]>>().toEqualTypeOf<Promise<AdminCloseAnswer>>();
    expectTypeOf<Parameters<StackControl["closeByResource"]>>().toEqualTypeOf<[session: Address, options?: { readonly key?: string }]>();
    expectTypeOf<AdminCloseAnswer>().toEqualTypeOf<{ readonly status: number; readonly body: Record<string, unknown> }>();
```

In `e2e/test/services.test.ts`, replace:

```ts
import { createServer } from "node:net";
import { StintError, createSessionTools, createStintClient } from "@lxfoundry/stint-client";
```

with:

```ts
import { createServer } from "node:net";
import { generateKeyPairSigner } from "@solana/kit";
import { StintError, createSessionTools, createStintClient } from "@lxfoundry/stint-client";
```

and after the test "reports an outage to the gate that is current, which closes the session" (the line `  }, 60_000);`
that ends it), add:

```ts

  it("closes a session through the admin port of the gate that is running, with the resource's key alone", async () => {
    // A restarted gate has a new admin port: the close must reach it, not the first gate's.
    await services.stopGate();
    try {
      await expect(services.closeByResource((await generateKeyPairSigner()).address)).rejects.toThrow("no gate is running");
    } finally {
      // The next tests need a gate, whatever happened here.
      await services.startGate();
    }
    const session = await (await newClient()).open(services.stream.url, { seconds: 30 });

    expect((await services.closeByResource(session.id, "not-the-resource-key-0123456789abcdefghij")).status).toBe(401);
    const answer = await services.closeByResource(session.id);

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ session: session.id, transaction: expect.any(String) });
  }, 90_000);
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter @lxfoundry/stint-example-stream test server && pnpm --filter @lxfoundry/stint-conformance typecheck`
Expected: FAIL. The stream has no `adminUrl` (`.toMatch() expects to receive a string, but got undefined`), the stream
with a short key starts (`promise resolved … instead of rejecting`), and the conformance types have no `AdminCloseAnswer`.
The test "is off without admin settings" passes already: it guards the default. The new test of `e2e/test/services.test.ts`
is not run here: it starts a local network, and until Step 5 it does not typecheck, since `Services` has no
`closeByResource`. Step 6 runs it.

- [ ] **Step 3: The stream's admin port**

In `examples/solana-stream/src/server.ts`, replace:

```ts
import { createGate, type Gate, type GateConfig, type ResourceAdapter } from "@lxfoundry/stint-gate";
```

with:

```ts
import { createAdminServer, createGate, type AdminAuth, type AdminServer, type Gate, type GateConfig, type ResourceAdapter } from "@lxfoundry/stint-gate";
```

In `StreamConfig`, after the `adapter` member and its comment, add:

```ts
  /**
   * The gate's admin port (spec §7.7), on `127.0.0.1` whatever `host` says, at `port` (default 0, a free one). Absent:
   * no admin port. A key shorter than 32 characters throws, and nothing the stream started stays running.
   */
  readonly admin?: { readonly auth: AdminAuth; readonly port?: number };
```

Replace:

```ts
  /** The gate the stream mounts: the host reports a failure of the resource through it (`reportOutage`, spec §7.6). */
  readonly gate: Gate;
  stop(): Promise<void>;
```

with:

```ts
  /** The gate the stream mounts: the host reports a failure of the resource through it (`reportOutage`, spec §7.6). */
  readonly gate: Gate;
  /** The admin port's URL, when the stream was given `admin`. */
  readonly adminUrl?: string;
  stop(): Promise<void>;
```

In `startStream`, replace:

```ts
  server.on("upgrade", (request, socket, head) => {
    if (!gate.handleUpgrade(request, socket, head)) socket.destroy();
  });

  return {
    url,
    gate,
    stop: async () => {
      await gate.close();
```

with:

```ts
  server.on("upgrade", (request, socket, head) => {
    if (!gate.handleUpgrade(request, socket, head)) socket.destroy();
  });
  let admin: AdminServer | undefined;
  try {
    admin = config.admin && (await createAdminServer(gate, { auth: config.admin.auth, port: config.admin.port, log: config.gate.log }));
  } catch (error) {
    // A mistake in the admin keys: nothing the stream started stays running.
    await gate.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }

  return {
    url,
    gate,
    ...(admin === undefined ? {} : { adminUrl: admin.url }),
    stop: async () => {
      await admin?.close();
      await gate.close();
```

- [ ] **Step 4: Stack control's type**

In `conformance/src/types.ts`, before `/** What a scenario may do to the services that the target runs (spec §12.2). */`, add:

```ts
/**
 * The gate's admin port's answer to `POST /admin/sessions/:id/close` (spec §7.7): `200` with the close's `paid`,
 * `refunded` and `transaction`, `202` while the gate tries the close again, `401` without the resource's key, `404` for a
 * session the gate does not track.
 */
export interface AdminCloseAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

```

In `StackControl`, after `  reportOutage(session: Address): Promise<OutageReport>;`, add:

```ts
  /**
   * Asks the gate that is running, through its admin port, to close `session` (spec §7.7), as the resource does: with the
   * resource's key, which the harness holds, or with `options.key` in its place.
   */
  closeByResource(session: Address, options?: { readonly key?: string }): Promise<AdminCloseAnswer>;
```

`conformance/src/index.ts` re-exports `./types.js` whole (`export * from "./types.js";`), so `AdminCloseAnswer` is
exported with no change there.

In each of `conformance/test/expired-session-nobody-closes.test.ts`, `conformance/test/gate-and-facilitator-unreachable.test.ts`
and `conformance/test/resource-outage.test.ts`, after the line `  reportOutage: async () => "unknown",`, add:

```ts
  closeByResource: async () => ({ status: 404, body: { error: "unknown_session" } }),
```

- [ ] **Step 5: The services hold the resource's key**

In `e2e/src/targets/services.ts`, replace:

```ts
import { randomUUID } from "node:crypto";
import { createSolanaRpcSubscriptions, type Rpc, type SolanaRpcApi } from "@solana/kit";
import type { GateStartOptions } from "@lxfoundry/stint-conformance";
```

with:

```ts
import { randomBytes, randomUUID } from "node:crypto";
import { createSolanaRpcSubscriptions, type Address, type Rpc, type SolanaRpcApi } from "@solana/kit";
import type { AdminCloseAnswer, GateStartOptions } from "@lxfoundry/stint-conformance";
```

After the line `const RESTART_DELAY_MS = 200;`, add:

```ts
/** How long `closeByResource` waits for the admin port's answer: the gate answers once its close is confirmed and read. */
const ADMIN_CALL_TIMEOUT_MS = 60_000;
```

In `Services`, after `  readonly stream: RunningStream;`, add:

```ts
  /** The key the gate's admin port accepts: the resource's, which the harness holds (spec §12.2). New for each run. */
  readonly adminKey: string;
  /**
   * Asks the gate that is running, through its admin port, to close `session` (spec §7.7), with `adminKey`, or `key` in its
   * place. Resolves with the port's answer; throws when no gate is running.
   */
  closeByResource(session: Address, key?: string): Promise<AdminCloseAnswer>;
```

Replace:

```ts
    const streamConfig: StreamConfig = {
      rpcWsUrl: options.rpcWsUrl,
```

with:

```ts
    // 32 random bytes: 43 characters in base64url, above the admin port's floor of 32.
    const adminKey = randomBytes(32).toString("base64url");
    const streamConfig: StreamConfig = {
      rpcWsUrl: options.rpcWsUrl,
      admin: { auth: { method: "key", keys: [adminKey] } },
```

Replace:

```ts
    stops.unshift(stopGate);
    let stopping: Promise<void> | undefined;
```

with:

```ts
    stops.unshift(stopGate);
    const closeByResource = async (session: Address, key: string = adminKey): Promise<AdminCloseAnswer> => {
      // A restarted gate has a new admin port: the running stream's. A stopped gate has none.
      if (running === undefined) throw new Error("no gate is running");
      const adminUrl = running.adminUrl;
      if (adminUrl === undefined) throw new Error("the gate runs without its admin port");
      // Bounded, so that a gate that hangs in its close fails here, naming the admin call.
      const response = await fetch(`${adminUrl}/admin/sessions/${session}/close`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(ADMIN_CALL_TIMEOUT_MS),
      }).catch((error: unknown) => {
        throw new Error(`the admin port's close of ${session} did not answer: ${error instanceof Error ? error.message : String(error)}`);
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    let stopping: Promise<void> | undefined;
```

In the object returned, replace:

```ts
      stopGate,
      startGate,
      stopFacilitator,
```

with:

```ts
      adminKey,
      closeByResource,
      stopGate,
      startGate,
      stopFacilitator,
```

In `e2e/src/targets/local.ts`, replace:

```ts
      reportOutage: (session) => services.stream.gate.reportOutage(session),
```

with:

```ts
      reportOutage: (session) => services.stream.gate.reportOutage(session),
      closeByResource: (session, options) => services.closeByResource(session, options?.key),
```

In `e2e/src/targets/devnet.ts`, replace:

```ts
    reportOutage: (session) => services.stream.gate.reportOutage(session),
```

with:

```ts
    reportOutage: (session) => services.stream.gate.reportOutage(session),
    closeByResource: (session, options) => services.closeByResource(session, options?.key),
```

- [ ] **Step 6: Run the tests to see them pass**

Run:

```bash
pnpm --filter @lxfoundry/stint-example-stream test server
pnpm --filter @lxfoundry/stint-conformance test
pnpm --filter @lxfoundry/stint-e2e test services
```

Expected: PASS, the new test of `services.test.ts` included (it starts a local network: `anchor build` and
`scripts/fetch-subscriptions-program.sh` must have run).

- [ ] **Step 7: Check and commit**

Run: `pnpm typecheck && pnpm test`
Expected: PASS.

```bash
git add examples/solana-stream conformance/src/types.ts conformance/test e2e/src/targets e2e/test/services.test.ts
git commit -m "Let the harness close a session through the gate's admin port"
```

---

### Task 5: Scenario 30, made required

**Files:**
- Create: `conformance/src/waived.ts`
- Modify: `conformance/src/scenarios/10-resource-outage.ts`
- Create: `conformance/src/scenarios/30-admin-close.ts`
- Modify: `conformance/src/catalogue.ts`
- Test: `conformance/test/catalogue.test.ts`

**Interfaces:**
- Consumes: `StackControl.closeByResource`, `AdminCloseAnswer` (Task 4).
- Produces: `assertWaived(context, found, session, buyer)` and `Waived` in `conformance/src/waived.ts`;
  `resourceClosesSession(context: ScenarioContext): Promise<void>`.

- [ ] **Step 1: Write the failing test**

In `conformance/test/catalogue.test.ts`, replace:

```ts
const REQUIRED = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 25, 26, 32, 34, 35, 36];
```

with:

```ts
const REQUIRED = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 25, 26, 30, 32, 34, 35, 36];
```

- [ ] **Step 2: Run it to see it fail**

Run: `pnpm --filter @lxfoundry/stint-conformance test catalogue`
Expected: FAIL: scenario 30 is `pending`, without an implementation.

- [ ] **Step 3: `assertWaived`, shared**

Create `conformance/src/waived.ts`:

```ts
import { CloseKind, type Session } from "@lxfoundry/stint-program-client";
import { tokenBalanceChanges } from "@lxfoundry/stint-x402";
import { expectEqual, expectTrue } from "./assert.js";
import type { FoundClose } from "./closes.js";
import type { Buyer, ScenarioContext } from "./types.js";

/** What `assertWaived` needs to know of a session. */
export type Waived = Pick<Session, "startedAt" | "rate" | "minSeconds" | "receiverAuthorizer">;

/**
 * The close waived the minimum: the receiver authorizer signed it, it charged `rate × elapsed` alone, and it refunded the
 * rest to the buyer.
 */
export async function assertWaived(context: ScenarioContext, found: FoundClose, session: Waived, buyer: Buyer): Promise<void> {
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
```

In `conformance/src/scenarios/10-resource-outage.ts`, replace the imports:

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
```

with:

```ts
import type { Address } from "@solana/kit";
import { StintError } from "@lxfoundry/stint-client";
import type { Session } from "@lxfoundry/stint-program-client";
import { expectEqual, expectTrue, waitFor } from "../assert.js";
import { awaitClose } from "../closes.js";
import { buyerClient, closePollMs, sessionSeconds } from "../helpers.js";
import { readOpenedSession } from "../sessions.js";
import type { ScenarioContext, StackControl } from "../types.js";
import { assertWaived } from "../waived.js";
```

and delete two pieces of the same file, keeping `whileProvisionFails`, which sits between them and which scenario 10
and `conformance/test/resource-outage.test.ts` use:
- the type `Waived` with its comment, from `/** What \`assertWaived\` needs to know of a session. */` to the end of
  the type, and the blank line after it;
- the function `assertWaived` with its comment, from its comment's first line to its closing `}`, and the blank line
  after it.

- [ ] **Step 4: The scenario**

Create `conformance/src/scenarios/30-admin-close.ts`:

```ts
import type { Address } from "@solana/kit";
import { fetchMaybeSession } from "@lxfoundry/stint-program-client";
import { expectEqual, expectTrue, waitFor } from "../assert.js";
import { awaitClose } from "../closes.js";
import { buyerClient, closePollMs, sessionSeconds } from "../helpers.js";
import { readOpenedSession } from "../sessions.js";
import type { ScenarioContext } from "../types.js";
import { assertWaived } from "../waived.js";

/** How soon after the command the gate must have dropped the connection. */
const DROP_WITHIN_MS = 5_000;
/**
 * How long the scenario watches the connection after a refused command: a drop would show within it. Short, since the
 * session must still be inside its minimum duration when it closes, for the waiver to show.
 */
const REFUSED_WAIT_MS = 500;
/** How long the scenario looks for the close on-chain: the gate answers once it is confirmed, so it is there already. */
const CLOSE_WITHIN_MS = 30_000;
/** A key of the right length that the gate was not given. */
const WRONG_KEY = "not-the-resource-key-0123456789abcdefghijk";

/**
 * Scenario 30 (spec §12.7): the resource closes a session through the gate's admin port. A command without the resource's
 * key is refused and changes nothing. With it, the gate drops the connection with 4503, closes the session with
 * `WaiveMinimum`, and answers with the close's amounts: only the time served is charged.
 */
export async function resourceClosesSession(context: ScenarioContext): Promise<void> {
  const stack = context.stack;
  if (!stack) throw new Error("scenario 30 needs a target that provides stack control");
  const buyer = await context.newBuyer(50_000n); // the session costs 30,000 (40,000 on devnet)
  const session = await buyerClient(buyer).open(context.gateUrl, { seconds: sessionSeconds(context.target, 30) });
  const stored = await readOpenedSession(context, session.id);
  const socket = await session.connect();
  let code: number | undefined;
  socket.on("close", (closeCode) => {
    code = closeCode;
  });
  socket.on("error", () => {});
  try {
    const refused = await stack.closeByResource(session.id, { key: WRONG_KEY });
    expectEqual(refused.status, 401, "a command without the resource's key is refused");
    // A close frame the gate sent would arrive within this wait.
    await new Promise((resolve) => setTimeout(resolve, REFUSED_WAIT_MS));
    expectEqual(code, undefined, "and it changes nothing: the connection stays open");
    const account = await fetchMaybeSession(context.rpc, session.id, { commitment: "confirmed" });
    expectTrue(account.exists, "and the session is still open on-chain");

    // Not awaited yet, so that the drop is timed from the command, not from the answer. That the drop comes before the
    // close confirms is the gate's unit tests' to check: here both orders land within the wait.
    const answering = stack.closeByResource(session.id);
    await waitFor(() => code !== undefined, DROP_WITHIN_MS, "the gate drops the connection within 5 s of the command");
    expectEqual(code, 4503, "the connection is dropped with 4503: the resource has ended the session");
    const answer = await answering;
    expectEqual(answer.status, 200, "the gate answers once its close is confirmed");

    const body = answer.body as { session?: Address; paid?: string; refunded?: string; transaction?: string };
    expectEqual(body.session, session.id, "the answer names the session");
    const found = await awaitClose(context.rpc, session.id, context.readRetry, CLOSE_WITHIN_MS, "the close is on-chain", closePollMs(context.target));
    expectEqual(found.signature, body.transaction, "the close on-chain is the one the answer names");
    const { event } = found;
    expectEqual(body.paid, String(event.claimed + event.owed + event.redirected), "the answer's paid is the close's");
    expectEqual(body.refunded, String(event.refunded), "the answer's refunded is the close's");
    await assertWaived(context, found, stored, buyer);
  } finally {
    socket.terminate();
  }
}
```

In `conformance/src/catalogue.ts`, after `import { expiredSessionNobodyCloses } from "./scenarios/26-expired-session-nobody-closes.js";`,
add:

```ts
import { resourceClosesSession } from "./scenarios/30-admin-close.js";
```

and replace:

```ts
  pending(30, "The resource closes a session through the admin port", ["stack"]),
```

with:

```ts
  required(30, "The resource closes a session through the admin port", resourceClosesSession, ["stack"]),
```

The scenario shares the run's stack: it stops nothing and starts nothing.

- [ ] **Step 5: Run the tests and the scenarios to see them pass**

Run:

```bash
pnpm --filter @lxfoundry/stint-conformance test
pnpm e2e:local --only=10,30
```

Expected: PASS. Scenarios 10 and 30 pass on `local`. The run's tally stays within a devnet run's funds: scenario 30 lends
50,000 USDC base units and takes one key.

- [ ] **Step 6: Check and commit**

Run: `pnpm typecheck && pnpm test`
Expected: PASS.

```bash
git add conformance/src/waived.ts conformance/src/scenarios/10-resource-outage.ts conformance/src/scenarios/30-admin-close.ts conformance/src/catalogue.ts conformance/test/catalogue.test.ts
git commit -m "Run scenario 30, a close through the admin port, as required"
```

---

### Task 6: The spec, the client's message, the README and the plans

**Files:**
- Modify: `docs/specs/stint-system.md`, `README.md`, `docs/plans/README.md`
- Modify: `packages/client/src/tools.ts`
- Test: `packages/client/test/tools.test.ts`

- [ ] **Step 1: Sections 7.1 and 7.3**

In 7.1, in the row of `POST /sessions/:id/top-up?seconds=N`, replace:

```markdown
`503 resource_unavailable` (the resource has failed and the session is closing: section 7.3)
```

with:

```markdown
`503 resource_unavailable` (the resource has failed, or has ended the session, and the session is closing: section 7.3)
```

and in the row of `GET /sessions/:id/ws`, replace:

```markdown
`503` (the gate is stopping, or the resource has failed)
```

with:

```markdown
`503` (the gate is stopping, or the resource has failed or has ended the session)
```

In 7.3, replace the row:

```markdown
| Admin command (section 7.7) | Drop connections (`4410`); close | `WaiveMinimum` |
```

with:

```markdown
| Admin command: the resource asks the gate to end the session (section 7.7) | As a resource outage, whatever `closeOnOutage` says, since the resource asked for it: drop connections (`4503`) before anything else, stop the idle timer, close; the session is in outage (the row "A session in outage"), and `teardown` runs with the reason `admin`. A close already in flight is joined, and keeps its kind and its reason. On a session already in outage, the command joins its close, and the session keeps the reason `outage` | `WaiveMinimum` |
```

- [ ] **Step 2: Sections 7.4 and 7.6**

In 7.4, replace the `4503` row:

```markdown
| `4503` | The resource is unavailable; the session is closed, or being closed, without the minimum charge |
```

with:

```markdown
| `4503` | The resource is unavailable, or has ended the session; the session is closed, or being closed, without the minimum charge |
```

In 7.6, after the paragraph that ends "…a resource that fails while it provisions throws from `provision()` instead).",
add:

```markdown

It also offers `closeByResource(session)`, the admin port's command (section 7.7) for a resource
in the same process. It resolves with `closed` (the session has ended, with the close's `paid`,
`refunded` and `transaction` when the gate sent or joined it), `closing` (its close is being tried
again) or `unknown`, as `reportOutage` does.
```

- [ ] **Step 3: Section 7.7**

Replace:

```markdown
- **Commands from the resource:** a private admin port on the gate (`POST
  /admin/sessions/:id/close`), authenticated by mutual TLS or a resource key, lets a resource end
  a session. The gate then closes it on-chain, waiving the minimum charge, and the buyer is
  refunded the unused time.
```

with:

```markdown
- **Commands from the resource:** a private admin port on the gate (`POST
  /admin/sessions/:id/close`), authenticated by mutual TLS or a resource key, lets a resource end
  a session. The gate then closes it on-chain, waiving the minimum charge, and the buyer is
  refunded the unused time (section 7.3, the row "Admin command").
  - The port is a listener of its own, separate from the public routes, on loopback by default.
    Across hosts it belongs on a private network, or behind a proxy that ends TLS.
  - A resource key is sent as `Authorization: Bearer <key>`. The gate accepts any of a list of
    keys, so that a key can be replaced without a moment when neither works. It compares them in
    constant time, and never logs them; it logs each refused request, without the key. A key is
    at least 32 characters long.
  - The answers: `200 {session, paid, refunded, transaction}` once the close is confirmed
    (`{session, transaction}` when its `Closed` event cannot be read, `{session}` when another
    party's close ended the session); `202 {session, closing: true}` while the close has not
    confirmed and the gate keeps trying; `404 unknown_session` for a session the gate does not
    track, has ended, or is still provisioning, for an id that is not an address, and from a
    stopped gate. `401 unauthorized` without a known key comes before anything else, then
    `404 not_found` for another path and `405` (with `Allow: POST`) for another method.
```

- [ ] **Step 4: Sections 12.2 and 12.7**

In 12.2, in the "Stack control" bullet, replace:

```markdown
  start, so that every `provision()` fails, and report an outage of the resource to the gate (scenario 10).
```

with:

```markdown
  start, so that every `provision()` fails, report an outage of the resource to the gate (scenario 10), and close a
  session through the gate's admin port, with the resource's key or another (scenario 30).
```

In 12.7, replace the row of scenario 30:

```markdown
| 30 | The resource closes a session through the gate's admin port | Stack | Connections dropped (`4410`); the close waives the minimum, so only the time served is charged |
```

with:

```markdown
| 30 | The resource closes a session through the gate's admin port, while a connection is open | Stack | A command without the resource's key is refused (`401`) and changes nothing. With the key, the answer is `200` with the close's `paid`, `refunded` and `transaction`; the connection is dropped (`4503`) within 5 s; the session is closed with `WaiveMinimum` by the receiver authorizer: the receiver is paid `rate × elapsed` alone and the buyer refunded the rest |
```

- [ ] **Step 5: The README and the plans**

In `README.md`:
- in the status paragraph, replace "so the buyer pays only for the time
served." with "so the buyer pays only for the time
served. A resource can also end a session through the gate's private admin port, with the same waiver." (the line
break after "time" is in the file);
- in "Before a production release", delete the row of #31 ("Let the resource close a session through a private admin
  port").

In `docs/plans/README.md`, in the stages table, replace the Plan cell of stage 8:

```markdown
[08-resource-outage.md](08-resource-outage.md) (part 1: `WaiveMinimum` and the resource outage, scenario 10) |
```

with:

```markdown
[08-resource-outage.md](08-resource-outage.md) (part 1: `WaiveMinimum` and the resource outage, scenario 10); [08-admin-port.md](08-admin-port.md) (part 2: the admin port, scenario 30) |
```

- [ ] **Step 6: The client's message for `4503`**

The message the session tools give the agent after a `4503` drop follows the 7.4 row. In
`packages/client/test/tools.test.ts`, replace:

```ts
    "The resource is unavailable: the session is closed, or being closed, without the minimum charge (4503)",
```

with:

```ts
    "The resource is unavailable, or has ended the session: the session is closed, or being closed, without the minimum charge (4503)",
```

Run: `pnpm --filter @lxfoundry/stint-client test tools`
Expected: FAIL, the tool still gives the old message.

In `packages/client/src/tools.ts`, replace:

```ts
  [RESOURCE_UNAVAILABLE, "The resource is unavailable: the session is closed, or being closed, without the minimum charge (4503)"],
```

with:

```ts
  [
    RESOURCE_UNAVAILABLE,
    "The resource is unavailable, or has ended the session: the session is closed, or being closed, without the minimum charge (4503)",
  ],
```

and replace:

```ts
/** The close code with which a gate drops a connection when an outage begins, before its close confirms (spec §7.4). */
```

with:

```ts
/**
 * The close code with which a gate drops a connection when an outage begins, or the resource ends the session, before its
 * close confirms (spec §7.4).
 */
```

Run: `pnpm --filter @lxfoundry/stint-client test tools`
Expected: PASS.

- [ ] **Step 7: Check and commit**

Run: `pnpm typecheck && pnpm test`
Expected: PASS.

```bash
git add docs/specs/stint-system.md README.md docs/plans/README.md packages/client/src/tools.ts packages/client/test/tools.test.ts
git commit -m "Describe the admin port in the specification, the README and the client's 4503 message"
```

---

### Task 7: The branch level, and devnet

**Files:**
- Modify: `README.md` (the devnet line)

- [ ] **Step 1: The branch level**

Run:

```bash
pnpm typecheck && pnpm test
pnpm test:e2e
pnpm e2e:local
```

Expected: PASS. Every required scenario passes on `local`, 30 included. Run `pnpm e2e:local` five times in a row; every
run passes. `programs/` does not change, so `anchor build` runs only if `target/deploy/stint.so` is missing.

- [ ] **Step 2: Devnet runs (the operator, with the devnet seed)**

The devnet program does not change: it already accepts `WaiveMinimum` from the receiver authorizer. Run
`pnpm e2e:devnet` twice. Expected, both times:
- every required scenario passes, 30 included;
- no session and no delegation is left: the clean-ups at start and end report no problem;
- the funding key's USDC is unchanged.

- [ ] **Step 3: Record the devnet runs**

In `README.md`, the line "Scenarios 1, 2, … 35 and 36 pass on devnet." becomes "Scenarios 1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 25, 26, 30, 32, 34, 35 and 36 pass on devnet."

Put the two reports' counts in the PR's description.

```bash
git add README.md
git commit -m "Record scenario 30 on devnet"
```

## Done when

- [ ] The facilitator and the gate share one constant-time key check; the facilitator's `401`s are unchanged.
- [ ] `Gate.closeByResource` drops the connections with `4503`, closes with `WaiveMinimum` whatever `closeOnOutage` says,
      tries a failed close again, and ends the session with the reason `admin`; it joins a close in flight and an outage
      already reported; it answers `unknown` for a session it does not track, has ended, or is still provisioning, and
      on a stopped gate.
- [ ] `createAdminServer` listens on `127.0.0.1` by default, refuses a request without a known key with `401` before
      anything else, accepts each of several keys, refuses a key under 32 characters at start-up without quoting it, and
      never logs a key.
- [ ] Scenario 30 is `required` and passes on `local`, five runs in a row, with every earlier required scenario.
- [ ] `pnpm e2e:devnet` passes twice with scenario 30, and the README's devnet line names it.
- [ ] The spec (sections 7.3, 7.4, 7.6, 7.7, 12.2, 12.7) and the README describe what was built.
- [ ] `pnpm typecheck`, `pnpm test` and CI are green on the branch; the PR is reviewed and merged, closing #31.
