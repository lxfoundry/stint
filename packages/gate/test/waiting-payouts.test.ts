import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ClosedEvent } from "@lxfoundry/stint-program-client";
import { NOW_MS, helpers, startHarness, type Harness } from "./harness.js";

/** The `Closed` event's `waits_until`, in Unix seconds. */
const WAITS_UNTIL = 1_802_592_008;
/** The end of the paid time of a session the harness opens, on the session clock: 30 s from its start. */
const END_DUE = NOW_MS + 30_000;

describe("a close that leaves a share waiting in the vault (spec §4.3, §7.3)", () => {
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

  const { open, closeWith, token, connect } = helpers(() => h);

  it("answers 200 with what waits, and ends the session like any other close: 4410, teardown, no close left to send", async () => {
    const { session } = await open();
    const { socket } = await connect(session, await token(session, "connect"));
    const closed = new Promise<number>((resolve) => socket!.on("close", resolve));
    h.closedEvent = { ...h.closedEvent, refunded: 0n, refundWaiting: 22_000n, waitsUntil: BigInt(WAITS_UNTIL) };

    const response = await closeWith(session);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      paid: "8000",
      refunded: "0",
      waiting: { refund: "22000", receiver: "0", until: WAITS_UNTIL },
      transaction: "sig",
    });
    expect(await closed).toBe(4410);
    expect(h.calls.teardown).toEqual(["closed"]);
    expect(h.timers.pending).toEqual([]);
    expect(h.logs).toContainEqual({ event: "waiting", session, refund: "22000", receiver: "0", until: WAITS_UNTIL });
  });

  it("counts the receiver's waiting share in paid: the buyer's cost is the same whether the seller has been paid or not", async () => {
    const { session } = await open();
    h.closedEvent = { ...h.closedEvent, receiverWaiting: 8_000n, waitsUntil: BigInt(WAITS_UNTIL) };

    expect(await (await closeWith(session)).json()).toEqual({
      paid: "8000",
      refunded: "22000",
      waiting: { refund: "0", receiver: "8000", until: WAITS_UNTIL },
      transaction: "sig",
    });
  });

  it("tells the resource what waits when it ends the session itself (spec §7.7)", async () => {
    const { session } = await open();
    h.closedEvent = { ...h.closedEvent, refunded: 0n, refundWaiting: 22_000n, waitsUntil: BigInt(WAITS_UNTIL) };

    expect(await h.gate.closeByResource(session)).toEqual({
      status: "closed",
      paid: 8_000n,
      refunded: 0n,
      waiting: { refund: 22_000n, receiver: 0n, until: WAITS_UNTIL },
      transaction: "sig",
    });
  });

  it("says nothing of waiting shares when the close paid both parties", async () => {
    const { session } = await open();
    expect(await (await closeWith(session)).json()).toEqual({ paid: "8000", refunded: "22000", transaction: "sig" });
    expect(h.logs.filter(({ event }) => event === "waiting")).toEqual([]);
  });

  it("ends an expired session once, whatever the close leaves waiting: nothing is sent again, and the seller's log has its share", async () => {
    const { session } = await open();
    h.closedEvent = { ...h.closedEvent, receiverWaiting: 8_000n, waitsUntil: BigInt(WAITS_UNTIL) };
    const sent = h.calls.settle.length;

    h.timers.fire(h.timers.pending.find((timer) => timer.dueMs === END_DUE)!);

    await expect.poll(() => h.calls.teardown).toEqual(["expired"]);
    expect(h.calls.settle).toHaveLength(sent + 1);
    expect(h.timers.pending).toEqual([]);
    expect(h.logs).toContainEqual({ event: "waiting", session, refund: "0", receiver: "8000", until: WAITS_UNTIL });
  });

  it("logs what another party's close left waiting, when only the end timer's re-read finds the session closed", async () => {
    const { session } = await open();
    h.fail.settleClose = true; // the sweeper's close came first, and no notification told the gate
    h.sessions.delete(session);
    h.closes.set(session, { ...h.closedEvent, session, receiverWaiting: 8_000n, waitsUntil: BigInt(WAITS_UNTIL) } as ClosedEvent);

    h.timers.fire(h.timers.pending.find((timer) => timer.dueMs === END_DUE)!);

    await expect.poll(() => h.calls.teardown).toEqual(["expired"]);
    await expect.poll(() => h.logs).toContainEqual({ event: "waiting", session, refund: "0", receiver: "8000", until: WAITS_UNTIL });
  });
});
