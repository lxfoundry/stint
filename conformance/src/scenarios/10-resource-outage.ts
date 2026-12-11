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
