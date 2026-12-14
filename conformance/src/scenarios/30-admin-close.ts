import type { Address } from "@solana/kit";
import { fetchMaybeSession } from "@lxfoundry/stint-program-client";
import { expectEqual, expectTrue, waitFor } from "../assert.js";
import { awaitClose } from "../closes.js";
import { buyerClient, closePollMs, sessionSeconds } from "../helpers.js";
import { readOpenedSession } from "../sessions.js";
import type { ScenarioContext } from "../types.js";
import { assertWaived } from "../waived.js";

/** How soon after the command the gate must have dropped the connection. */
const DROP_WITHIN_MS = 5_000;
/**
 * How long the scenario watches the connection after a refused command: a drop would show within it. Short, since the
 * session must still be inside its minimum duration when it closes, for the waiver to show.
 */
const REFUSED_WAIT_MS = 500;
/** How long the scenario looks for the close on-chain: the gate answers once it is confirmed, so it is there already. */
const CLOSE_WITHIN_MS = 30_000;
/** A key of the harness key's length (43 characters) that the gate was not given. */
const WRONG_KEY = "not-the-resource-key-0123456789abcdefghijkl";

/**
 * Scenario 30 (spec §12.7): the resource closes a session through the gate's admin port. A command without the resource's
 * key is refused and changes nothing. With it, the gate drops the connection with 4503, closes the session with
 * `WaiveMinimum`, and answers with the close's amounts: only the time served is charged.
 */
export async function resourceClosesSession(context: ScenarioContext): Promise<void> {
  const stack = context.stack;
  if (!stack) throw new Error("scenario 30 needs a target that provides stack control");
  const buyer = await context.newBuyer(50_000n); // the session costs 30,000 (40,000 on devnet)
  const session = await buyerClient(buyer).open(context.gateUrl, { seconds: sessionSeconds(context.target, 30) });
  const stored = await readOpenedSession(context, session.id);
  const socket = await session.connect();
  let code: number | undefined;
  socket.on("close", (closeCode) => {
    code = closeCode;
  });
  socket.on("error", () => {});
  try {
    const refused = await stack.closeByResource(session.id, { key: WRONG_KEY });
    expectEqual(refused.status, 401, "a command without the resource's key is refused");
    // A close frame the gate sent would arrive within this wait.
    await new Promise((resolve) => setTimeout(resolve, REFUSED_WAIT_MS));
    expectEqual(code, undefined, "and it changes nothing: the connection stays open");
    const account = await fetchMaybeSession(context.rpc, session.id, { commitment: "confirmed" });
    expectTrue(account.exists, "and the session is still open on-chain");

    // Not awaited yet, so that the drop is timed from the command, not from the answer. That the drop comes before the
    // close confirms is the gate's unit tests' to check: here both orders land within the wait.
    const answering = stack.closeByResource(session.id);
    await waitFor(() => code !== undefined, DROP_WITHIN_MS, "the gate drops the connection within 5 s of the command");
    expectEqual(code, 4503, "the connection is dropped with 4503: the resource has ended the session");
    const answer = await answering;
    expectEqual(answer.status, 200, "the gate answers once its close is confirmed");

    const body = answer.body as { session?: Address; paid?: string; refunded?: string; transaction?: string };
    expectEqual(body.session, session.id, "the answer names the session");
    const found = await awaitClose(context.rpc, session.id, context.readRetry, CLOSE_WITHIN_MS, "the close is on-chain", closePollMs(context.target));
    expectEqual(found.signature, body.transaction, "the close on-chain is the one the answer names");
    const { event } = found;
    expectEqual(body.paid, String(event.claimed + event.owed + event.redirected), "the answer's paid is the close's");
    expectEqual(body.refunded, String(event.refunded), "the answer's refunded is the close's");
    await assertWaived(context, found, stored, buyer);
  } finally {
    socket.terminate();
  }
}
