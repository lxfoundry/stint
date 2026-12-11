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
