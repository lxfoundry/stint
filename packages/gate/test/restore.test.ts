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

  it("takes a session whose paid time ends as the gate restores it for one that ran out: no locate", async () => {
    const [session] = await restart(1, { startMs: 30_000, locate: true });
    await restored();

    expect(h.logs).toContainEqual({ event: "restore", session, expired: true });
    expect(h.calls.locate).toEqual([]);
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

  it("leaves to a connect that adopts it while the restore waits for a node's lag a session it listed, and does not count it as restored", async () => {
    const list = holder();
    const [session] = await restart(
      1,
      { before: (harness) => void (harness.hold.list = list.promise) },
      { readRetry: { attempts: 1, delayMs: 1_000 } },
    );
    // The connect waits for a node's lag too, from before the listing answers: it adopts the session before the restore
    // reads it again.
    const connected = connect(session!, await token(session!, "connect"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    list.release();
    const { socket } = await connected;
    await restored();

    expect(h.logs).toContainEqual({ event: "restored", sessions: 0 });
    expect(h.logs).not.toContainEqual(expect.objectContaining({ event: "restore" }));
    expect(h.calls.provision.map((info) => info.session)).toEqual([session]);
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
    "answers a request for a session it does not track as before once the first pass has run 10 s more than twice its lag wait",
    async () => {
      const [session] = await restart(
        1,
        { before: (harness) => void (harness.hold.list = new Promise<void>(() => {})) },
        { readRetry: { attempts: 2, delayMs: 1_000 } },
      );
      // The monotonic clock: the wall clock can step back meanwhile.
      const started = performance.now();

      expect((await closeWith(session!)).status).toBe(404);

      // 10 s, and 2 s twice: the listing can take the gate's wait for a node's lag, and the pass waits it again.
      expect(performance.now() - started).toBeGreaterThanOrEqual(13_900);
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

  it("asks again, within its wait for a node's lag, for a listing that an endpoint behind its own node refuses", async () => {
    const [session] = await restart(
      1,
      { before: (harness) => void (harness.missing.list = 2) },
      { readRetry: { attempts: 3, delayMs: 200 } },
    );
    await restored();

    expect(h.reads.list).toBe(3);
    expect(h.logs).not.toContainEqual(expect.objectContaining({ event: "restore_failed" }));
    expect(h.calls.provision.map((info) => info.session)).toEqual([session]);
  });

  it("fails a pass whose listing an endpoint behind its own node still refuses once that wait is over, and runs it again", async () => {
    const [session] = await restart(1, { before: (harness) => void (harness.missing.list = 2) }, { readRetry: { attempts: 2, delayMs: 0 } });
    await until(() => h.logs.some((entry) => entry.event === "restore_failed"), "the failed pass");

    expect(h.logs).toContainEqual({ event: "restore_failed", error: "the listing's endpoint has not reached the slot of the gate's node" });
    expect(h.timers.pending.map((timer) => timer.delayMs)).toEqual([RETRY_MS]);
    h.timers.fire(h.timers.pending[0]!);
    await restored();

    expect(h.reads.list).toBe(3);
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

  it("ends a pass whose resource does not answer within 30 s as not complete: requests stop waiting, and it reconciles once it answers", async () => {
    const locate = holder();
    const [session] = await restart(1, { locate: true, reconcile: true, before: (harness) => void (harness.hold.locate = locate.promise) });
    await until(
      () => h.calls.locate.length === 1 && h.timers.pending.some((timer) => timer.delayMs === CALL_MS),
      "the pass's wait for the resource",
    );

    h.timers.fire(h.timers.pending.find((timer) => timer.delayMs === CALL_MS)!, { advance: false });
    await until(() => h.logs.some((entry) => entry.event === "restore_failed"), "the pass that is not complete");

    expect(h.logs).toContainEqual({ event: "restore_failed", error: "the resource did not answer within 30 s" });
    expect(h.logs).not.toContainEqual(expect.objectContaining({ event: "restored" }));
    expect(h.timers.pending.map((timer) => timer.delayMs)).toEqual([RETRY_MS]);
    // The first pass has ended: a request for a session the gate does not track is answered at once.
    const started = performance.now();
    expect((await closeWith(await address())).status).toBe(404);
    expect(performance.now() - started).toBeLessThan(1_000);

    // The next pass leaves the session to the restore under way, and reconciles once its resource has answered.
    h.timers.fire(h.timers.pending[0]!);
    await restored();
    await settleDown();
    expect(h.logs).toContainEqual({ event: "restored", sessions: 0 });
    expect(h.calls.locate).toHaveLength(1);
    expect(h.calls.reconcile).toEqual([]);
    locate.release();
    await until(() => h.calls.reconcile.length === 1, "the reconcile");

    expect(h.calls.reconcile[0]!.map((info) => info.session)).toEqual([session]);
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

  it("gives the restore up maxSeconds after the gate started, however late its first pass failed", async () => {
    await restart(1, { before: (harness) => void (harness.hold.list = new Promise<void>(() => {})) });
    await until(() => h.timers.pending.some((timer) => timer.delayMs === CALL_MS), "the listing's bound");
    // The first pass fails once its listing's bound has run out: 30 s after the start.
    h.timers.fire(h.timers.pending.find((timer) => timer.delayMs === CALL_MS)!);
    await until(() => h.logs.some((entry) => entry.event === "restore_failed"), "the failed pass");

    h.clock.now = NOW_MS + 120_000;
    h.timers.fire(h.timers.pending[0]!, { advance: false });

    expect(h.logs).toContainEqual({ event: "restore_given_up" });
    expect(h.reads.list).toBe(1);
  });

  it("waits twice as long before each pass from 30 s after the first failure on, until it gives up", async () => {
    await restart(1, { before: (harness) => void (harness.fail.list = true) });
    const waits: number[] = [];
    for (let failures = 1; failures <= 14; failures++) {
      await until(() => h.logs.filter((entry) => entry.event === "restore_failed").length === failures, `failure ${failures}`);
      const next = h.timers.pending.find((timer) => timer.delayMs !== CALL_MS)!;
      waits.push(next.delayMs);
      h.timers.fire(next);
    }

    // Each wait moves the session clock on: the 11th failure comes 30 s after the first, and the last wait ends 120 s after the start.
    expect(waits).toEqual([...Array<number>(10).fill(RETRY_MS), 6_000, 12_000, 24_000, 48_000]);
    expect(h.logs).toContainEqual({ event: "restore_given_up" });
    expect(h.reads.list).toBe(14);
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

  it("does not reconcile once it has stopped while the sessions being provisioned were", async () => {
    const list = holder();
    const provision = holder();
    const { prepareOpen, send } = helpers(() => h);
    await restart(1, {
      locate: true,
      reconcile: true,
      before: (harness) => {
        harness.hold.list = list.promise;
        harness.hold.provision = provision.promise;
      },
    });
    const { payload } = await prepareOpen();
    const answer = send(payload);
    await until(() => h.calls.provision.length === 1, "the open's provision");
    list.release();
    await restored();

    await h.gate.close();
    provision.release();
    await answer;
    await settleDown();

    expect(h.calls.reconcile).toEqual([]);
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

  it("answers at once, once it has stopped, a request for a session it does not track, one that waited for the first pass included", async () => {
    const [held, later] = await restart(2, { before: (harness) => void (harness.hold.list = new Promise<void>(() => {})) });
    const outage = h.gate.reportOutage(held!);
    await settleDown();
    const started = performance.now();

    await h.gate.close();

    expect(await outage).toBe("unknown");
    expect(await h.gate.closeByResource(later!)).toEqual({ status: "unknown" });
    expect(performance.now() - started).toBeLessThan(1_000);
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
    // The next pass's timer, not the listing's bound.
    await until(() => h.timers.pending.some((timer) => timer.delayMs === RETRY_MS), "the next pass");

    await h.gate.close();

    expect(h.timers.pending).toEqual([]);
  });
});
