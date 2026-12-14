import { CloseKind, type Session } from "@lxfoundry/stint-program-client";
import { tokenBalanceChanges } from "@lxfoundry/stint-x402";
import { expectEqual, expectTrue } from "./assert.js";
import type { FoundClose } from "./closes.js";
import type { Buyer, ScenarioContext } from "./types.js";

/** What `assertWaived` needs to know of a session. */
export type Waived = Pick<Session, "startedAt" | "rate" | "minSeconds" | "receiverAuthorizer">;

/**
 * The close waived the minimum: the receiver authorizer signed it, it charged `rate × elapsed` alone, and it refunded the
 * rest to the buyer.
 */
export async function assertWaived(context: ScenarioContext, found: FoundClose, session: Waived, buyer: Buyer): Promise<void> {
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
