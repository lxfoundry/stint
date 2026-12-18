import type { StintSession } from "@lxfoundry/stint-client";
import { CloseKind, dueAt, fetchMaybeSession, paidUntil, type Session } from "@lxfoundry/stint-program-client";
import { associatedTokenAddress, tokenBalanceChanges } from "@lxfoundry/stint-x402";
import { expectEqual, expectTrue, waitFor } from "../assert.js";
import { awaitClose } from "../closes.js";
import { buyerClient, closePollMs, sessionSeconds } from "../helpers.js";
import { readUntil } from "../reads.js";
import { describeError } from "../runner.js";
import type { Buyer, ScenarioContext } from "../types.js";
import { watchWhilePaying } from "../watch.js";
import { whileGateStopped } from "./26-expired-session-nobody-closes.js";

/** The test offer's idle close (spec §12.6), in seconds: the restored gate closes a session nobody connects to after it. */
const IDLE_CLOSE_SECONDS = 10;

interface Opened {
  readonly buyer: Buyer;
  readonly session: StintSession;
  readonly stored: Session;
  readonly read: () => ReturnType<typeof fetchMaybeSession>;
}

/** Opens a session of `seconds` for the buyer through the gate, and reads what the chain stored. */
async function openSession(context: ScenarioContext, buyer: Buyer, seconds: number): Promise<Opened> {
  const session = await buyerClient(buyer).open(context.gateUrl, { seconds });
  const read = () => fetchMaybeSession(context.rpc, session.id, { commitment: "confirmed" });
  const account = await readUntil(context.readRetry, read, (found) => found.exists);
  expectTrue(account.exists, "the session exists on-chain after the open");
  expectEqual(account.data.deposited, session.cost, "the deposit credited at open");
  return { buyer, session, stored: account.data, read };
}

/**
 * The connected session after the restart. A top-up asked for without a payment is answered `402` only for a session the
 * gate tracks, and `404` otherwise (scenario 17): it waits for the restore's first pass, and so shows that the restore
 * brought the session back. The buyer reconnects at once, since the restored gate counts the idle close from the restore,
 * tops up while connected, and is served until the new `paidUntil`, where the session is settled with `AtExpiry`, as in
 * scenario 3.
 */
async function reconnectedAndToppedUp(context: ScenarioContext, connected: Opened, payer: Buyer, watched: Buyer): Promise<void> {
  const firstEndMs = connected.session.paidUntil * 1_000;
  const seconds = sessionSeconds(context.target, 10);
  const asked = await fetch(`${context.gateUrl}/sessions/${connected.session.id}/top-up?seconds=${seconds}`, { method: "POST" });
  expectEqual(asked.status, 402, "the restarted gate offers a top-up of the session: it restored it");

  const watch = await watchWhilePaying(context, connected.session, payer, watched);
  let deposited: bigint;
  let endMs: number;
  try {
    const extended = await connected.session.topUp({ seconds });
    expectEqual(extended.paidUntil * 1_000, firstEndMs + seconds * 1_000, "the top-up moves paid_until by the seconds it bought");
    endMs = extended.paidUntil * 1_000;
    const toppedUp = await readUntil(context.readRetry, connected.read, (read) => read.exists && paidUntil(read.data) === BigInt(extended.paidUntil));
    expectTrue(toppedUp.exists, "the session is still open after the top-up");
    deposited = toppedUp.data.deposited;
    await waitFor(() => watch.closeCode !== undefined, Math.max(1_000, endMs + 30_000 - Date.now()), "the connection is closed within 30 s of the new paid_until");
  } finally {
    await watch.stop();
  }
  expectEqual(watch.closeCode, 4402, "the new connection is dropped with 4402");
  expectTrue(watch.paymentFailure === undefined, "every payment that changed the watched account went through");
  expectTrue(
    watch.frames.some((at) => at > firstEndMs + 2_000 && at <= endMs),
    "frames about the watched account arrived on the new connection after the first paid_until, which the top-up moved",
  );
  expectEqual(watch.frames.filter((at) => at > endMs + 5_000).length, 0, "no frame arrived more than 5 s after the new paid_until");

  const { event } = await awaitClose(context.rpc, connected.session.id, context.readRetry, 15_000, "the expiry close is on-chain", closePollMs(context.target));
  expectEqual(event.kind, CloseKind.AtExpiry, "the session is closed with AtExpiry: it was not closed early");
  expectEqual(event.paidUntil * 1_000n, BigInt(endMs), "the close's paid_until is the one the top-up moved it to");
  expectEqual(event.claimed + event.owed, deposited, "the receiver is paid the whole deposit, the top-up's included");
  expectEqual(event.refunded + event.redirected, 0n, "nothing is refunded");
}

/**
 * The session nobody connects to: the restored gate closes it with `Standard` once `idleCloseSeconds` have passed from the
 * restore, which follows the restart by its listing, its wait on a node's lag and its reads, and before its `paidUntil`.
 * The close is found after it is made: the check below bounds how early it came, not how late.
 */
async function closedForIdleness(context: ScenarioContext, idle: Opened, restartedAt: number): Promise<void> {
  const found = await awaitClose(
    context.rpc,
    idle.session.id,
    context.readRetry,
    Math.max(1_000, idle.session.paidUntil * 1_000 - Date.now()),
    "the restored gate closes the session nobody connects to before its paid_until",
    closePollMs(context.target),
  );
  // The monotonic clock: the wall clock, and the local chain's with it, can step back meanwhile. `restartedAt` comes before
  // the gate starts, and its idle timer after the restore's wait on a node's lag: 100 ms is for a timer's rounding.
  const lagMs = context.readRetry.attempts * context.readRetry.delayMs;
  expectTrue(
    performance.now() - restartedAt >= lagMs + IDLE_CLOSE_SECONDS * 1_000 - 100,
    "the gate waited idleCloseSeconds from the restore, after its wait on a node's lag, before closing",
  );
  const { event } = found;
  expectEqual(event.kind, CloseKind.Standard, "the session is closed with Standard");
  expectEqual(event.closedBy, idle.stored.receiverAuthorizer, "the gate closed it, as the session's receiver authorizer");
  expectTrue(event.at < event.paidUntil, "the close came before paid_until");
  const due = dueAt(idle.stored, event.at);
  expectEqual(event.claimed + event.owed, due, "paid = rate × max(minSeconds, elapsed)");
  expectEqual(event.refunded, idle.stored.deposited - due, "refunded = deposit − paid");
  expectTrue(event.refunded > 0n, "part of the deposit is refunded");
  const changes = await tokenBalanceChanges(context.rpc, found.signature, context.readRetry);
  const receiverToken = await associatedTokenAddress(idle.stored.receiver, idle.stored.mint);
  expectEqual(changes.get(receiverToken), event.owed, "the receiver's gain in the close");
  expectEqual(changes.get(idle.buyer.usdcAccount), event.refunded, "the buyer's refund in the close");
  expectTrue(!(await readUntil(context.readRetry, idle.read, (read) => !read.exists)).exists, "the session account is closed");
}

/**
 * Scenario 23 (spec §12.7): the gate restarts with two sessions open. The first is connected: its connection drops with the
 * gate, and after the restart the buyer reconnects and tops it up through the gate. Nobody connects to the second, opened
 * just before the restart: the restored gate closes it once its idle close has passed. The gate is the run's common one,
 * which is safe only because the runner runs one scenario at a time (scenario 26).
 */
export async function gateRestart(context: ScenarioContext): Promise<void> {
  const stack = context.stack;
  if (!stack) throw new Error("scenario 23 needs a target that provides stack control");
  // Each buyer is lent what its sessions cost on devnet, the most a run's funding key spares (`pnpm e2e:local` counts it).
  const connectedBuyer = await context.newBuyer(70_000n); // 40 s, then a 10 s top-up: 50,000 (70,000 on devnet)
  const idleBuyer = await context.newBuyer(40_000n); // 30 s: 30,000 (40,000 on devnet)
  const payer = await context.newBuyer(1_000n);
  // The watched account exists before the subscription: the node then sends one message per change (scenario 22).
  const watched = await context.newBuyer(0n);

  const connected = await openSession(context, connectedBuyer, sessionSeconds(context.target, 40));
  const first = await watchWhilePaying(context, connected.session, payer, watched);
  const idle = await openSession(context, idleBuyer, sessionSeconds(context.target, 30));
  let restartedAt = 0;
  await whileGateStopped(stack, async () => {
    try {
      await waitFor(() => first.closeCode !== undefined, 5_000, "the connection drops when the gate stops");
    } finally {
      await first.stop();
    }
    restartedAt = performance.now();
  });
  expectEqual(first.closeCode, 1001, "the connection is dropped with 1001, the gate going away");
  expectTrue(first.paymentFailure === undefined, "every payment that changed the watched account went through");
  // The probe waits for the restore's first pass, which waits for a node's lag first: the session must still be paid for well
  // after that, or the restore would close it as expired.
  const lagMs = context.readRetry.attempts * context.readRetry.delayMs;
  expectTrue(
    connected.session.paidUntil * 1_000 - Date.now() > lagMs + 15_000,
    "the gate restarted at least 15 s more than a node's lag before the first session's paid_until: the opens took too long",
  );

  const branches: readonly (readonly [string, Promise<void>])[] = [
    ["the connected session", reconnectedAndToppedUp(context, connected, payer, watched)],
    ["the session nobody connects to", closedForIdleness(context, idle, restartedAt)],
  ];
  const results = await Promise.allSettled(branches.map(([, branch]) => branch));
  const failures = results.flatMap((result, index) =>
    result.status === "rejected" ? [`${branches[index]![0]}: ${describeError(result.reason)}`] : [],
  );
  if (failures.length > 0) throw new Error(failures.join("; "));
}
