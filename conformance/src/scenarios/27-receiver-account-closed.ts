import { buyerClient, sessionSeconds } from "../helpers.js";
import { directSessionOf, readOpenedSession } from "../sessions.js";
import type { ScenarioContext } from "../types.js";
import { expectClaimed, expectWaiting } from "../waiting.js";

/**
 * Scenario 27 (spec §12.7): the seller has closed its `receiver_token` when the buyer closes its session. The buyer is
 * refunded at once, and the seller's share waits. A claim that recreates the account first, in the same transaction, pays
 * the seller and returns the rent.
 */
export async function receiverAccountClosed(context: ScenarioContext): Promise<void> {
  const { direct } = context;
  if (!direct) throw new Error("scenario 27 needs a target that provides direct chain access");
  const buyer = await context.newBuyer(50_000n); // the session costs 30,000 (40,000 on devnet)
  const session = await buyerClient(buyer).open(context.gateUrl, { seconds: sessionSeconds(context.target, 30) });
  const stored = await readOpenedSession(context, session.id);
  const opened = await directSessionOf(session.id, stored);

  await direct.whileSellerAccountClosed(async () => {
    const receipt = await session.close();
    const { receiver } = await expectWaiting(context, { receipt, opened, stored, waits: "receiver" });

    const claim = await direct.claim(opened, { recreateFor: stored.receiver });
    await expectClaimed(context, claim, opened, new Map([[opened.receiverToken, receiver], [opened.refundTo, 0n]]));
  });
}
