import { expectEqual, expectTrue, waitFor } from "../assert.js";
import { buyerClient, sessionSeconds } from "../helpers.js";
import { readUntil } from "../reads.js";
import { directSessionOf, readOpenedSession } from "../sessions.js";
import type { ScenarioContext } from "../types.js";
import { expectClaimed, expectWaiting } from "../waiting.js";

/**
 * Scenario 21 (spec §12.7): the buyer closes its refund account, then its session. The close ends the session and pays the
 * receiver; the refund waits in the vault, and the connection is dropped with `4410` like any closed session's. A claim that
 * recreates the account first, in the same transaction, pays the refund and returns the rent.
 */
export async function refundAccountClosed(context: ScenarioContext): Promise<void> {
  const { direct } = context;
  if (!direct) throw new Error("scenario 21 needs a target that provides direct chain access");
  const buyer = await context.newBuyer(50_000n); // the session costs 30,000 (40,000 on devnet)
  // A transaction and a close come between the open and paid_until: on devnet each can take several seconds, and the
  // account's close is retried once after a 2 s pause when a node shows a stale balance.
  const session = await buyerClient(buyer).open(context.gateUrl, { seconds: sessionSeconds(context.target, 30) });
  const stored = await readOpenedSession(context, session.id);
  const opened = await directSessionOf(session.id, stored);
  expectEqual(opened.refundTo, buyer.usdcAccount, "the session refunds the buyer's USDC account");

  const socket = await session.connect();
  let code: number | undefined;
  socket.on("close", (closeCode) => {
    code = closeCode;
  });
  socket.on("error", () => {});
  try {
    await direct.closeUsdcAccount(buyer);
    // The facilitator simulates the close on its own node, which can be another one: this narrows the window in which one
    // that lags still shows the account.
    const readAccount = () => context.rpc.getAccountInfo(buyer.usdcAccount, { encoding: "base64", commitment: "confirmed" }).send();
    const closed = await readUntil(context.readRetry, readAccount, (read) => read.value === null);
    expectTrue(closed.value === null, "the node shows the buyer's USDC account closed before the close is asked");

    const receipt = await session.close();
    expectEqual(receipt.via, "gate", "the gate closes the session");
    const { refund } = await expectWaiting(context, { receipt, opened, stored, waits: "refund" });
    await waitFor(() => code !== undefined, 5_000, "the connection is dropped once the session is closed");
    expectEqual(code, 4410, "the connection is dropped with 4410");

    const claim = await direct.claim(opened, { recreateFor: buyer.signer.address });
    await expectClaimed(context, claim, opened, new Map([[opened.refundTo, refund], [opened.receiverToken, 0n]]));
  } finally {
    socket.terminate();
  }
}
