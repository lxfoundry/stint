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
