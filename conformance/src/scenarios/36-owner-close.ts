import { createStintClient, ownerCloseInstruction, sendInstructions, type Policy } from "@lxfoundry/stint-client";
import { expectEqual, expectTrue, sleep, waitFor } from "../assert.js";
import { sessionSeconds } from "../helpers.js";
import { openOffers } from "../payments.js";
import { describeError } from "../runner.js";
import { expectRefunded, readOpenedSession } from "../sessions.js";
import type { ScenarioContext } from "../types.js";

/** The limits scenario 12 uses, so that only the allowance's cap could refuse the payment. */
const POLICY: Policy = { maxRate: 10_000n, maxPerSession: 1_000_000n, budget: { amount: 1_000_000n, periodSeconds: 3_600 } };

/** How soon after the close is confirmed the gate must have dropped the connection, as in scenario 7. */
const DROP_WITHIN_MS = 5_000;

/**
 * Scenario 36 (spec §4.3, §10, §12.7): the allowance's owner closes its agent's session before `paid_until`. The agent
 * opens a session funded by the allowance and holds a connection; the owner, its refund owner, closes it on the program
 * with a `Standard` close it signs and pays the fee of. The receiver is paid `max(min_seconds, elapsed)`, the owner is
 * refunded the rest, and the gate drops the connection with `4410`.
 */
export async function ownerClosesAgentSession(context: ScenarioContext): Promise<void> {
  const allowance = context.allowance;
  if (!allowance) throw new Error("Scenario 36 needs the harness to grant an allowance (context.allowance), as the local and devnet targets do");
  const { offer } = await openOffers(context.gateUrl);
  const rate = BigInt(offer.extra.rate);
  const seconds = sessionSeconds(context.target, 30);
  const deposit = rate * BigInt(seconds);
  const grant = await allowance.grant({ usdc: deposit + rate * 10n, perPeriod: deposit + rate * 5n, periodSeconds: 3_600 });
  try {
    const owner = grant.owner.signer;
    const client = createStintClient({ signer: grant.agent, policy: POLICY, allowance: { owner: owner.address, nonce: grant.nonce } });
    const session = await client.open(context.gateUrl, { seconds });
    const socket = await session.connect();
    let code: number | undefined;
    socket.on("close", (closeCode) => {
      code = closeCode;
    });
    socket.on("error", () => {});
    try {
      const stored = await readOpenedSession(context, session.id);
      expectEqual(stored.refundOwner, owner.address, "the session's refund owner is the allowance's owner");
      expectEqual(stored.authority, grant.agent.address, "the session's authority is the agent");
      // The gate subscribes to the account when the open settles; the node takes a moment to have the subscription.
      await sleep(context.subscriptionSettleMs);
      expectTrue(code === undefined, "the connection is open before the owner's close");

      const instruction = await ownerCloseInstruction(context.rpc, { owner, session: session.id, agent: grant.agent.address });
      const signature = await sendInstructions(context.rpc, owner, [instruction]);

      await waitFor(() => code !== undefined, DROP_WITHIN_MS, "the gate drops the connection within 5 s of the owner's close");
      expectEqual(code, 4410, "the connection is dropped with 4410: the session was closed before its paid time ran out");
      // The receiver gains due = max(min_seconds, elapsed) × rate, and the owner, the refund owner, deposit − due.
      const event = await expectRefunded(context, { signature, session: session.id, stored, buyer: grant.owner });
      expectEqual(event.closedBy, owner.address, "the owner signed the close");
      expectTrue(event.at < event.paidUntil, "the close came before paid_until");
    } finally {
      socket.terminate();
    }
  } finally {
    // A failed revoke must not hide the scenario's own outcome. On devnet, the clean-up revokes whatever is left.
    await allowance.revoke(grant).catch((error: unknown) => console.error(`scenario 36: the revoke failed: ${describeError(error)}`));
  }
}
