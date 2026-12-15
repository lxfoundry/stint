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
