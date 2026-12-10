import { generateKeyPairSigner } from "@solana/kit";
import { CloseKind } from "@lxfoundry/stint-program-client";
import { encodePaymentSignatureHeader, readElapsedPayload } from "@lxfoundry/stint-x402";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NOW_MS, closeKindOf, helpers, startHarness, type Harness } from "./harness.js";

/** The harness's `endRetrySeconds`: the wait before an outage close is tried again, for the first 30 s. */
const RETRY_MS = 3_000;
/** The harness's `idleCloseSeconds`, and the end of its sessions' paid time on the session clock. */
const IDLE_MS = 10_000;
const END_DUE = NOW_MS + 30_000;

describe("a resource outage (spec §7.3, §7.5)", () => {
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

  it("keeps the kind a close was started with when the outage is reported before its transaction is built", async () => {
    const { session } = await open();
    // The close has started (`closing` is set) but waits for the latest blockhash, before it builds its transaction.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const latest = h.chain.latestBlockhash.bind(h.chain);
    h.chain.latestBlockhash = async () => (await held, latest());
    const buyerClose = closeWith(session);
    await settleDown();

    const reported = h.gate.reportOutage(session);
    await settleDown();
    release();

    expect((await buyerClose).status).toBe(200);
    expect(await reported).toBe("closed");
    expect(closes().map(closeKindOf)).toEqual([CloseKind.Standard]);
  });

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

    it("answers a report on a session already in outage from its close, even when closeOnOutage is false", async () => {
      await stop(h);
      h = await startHarness({ closeOnOutage: false });
      h.fail.provision = true;
      h.fail.settleClose = true;
      const { session, status, body } = await open();
      expect(status).toBe(503);
      expect(body).toEqual({ error: "resource_unavailable", session, closing: true });

      expect(await h.gate.reportOutage(session)).toBe("closing");

      h.fail.settleClose = false;
      h.timers.fire(outageTimers()[0]!);
      await expect.poll(() => h.calls.teardown).toEqual(["outage"]);
      expect(await h.gate.reportOutage(session)).toBe("unknown");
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
});
