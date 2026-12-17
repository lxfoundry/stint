import { CloseKind, dueAt, fetchMaybeSession, hasEnded, type ClosedEvent, type Session } from "@lxfoundry/stint-program-client";
import type { CloseReceipt } from "@lxfoundry/stint-client";
import { fetchClosedEvent, lamportBalances, tokenBalanceChanges } from "@lxfoundry/stint-x402";
import type { Address } from "@solana/kit";
import { expectEqual, expectTrue } from "./assert.js";
import { readUntil } from "./reads.js";
import { assertRentReturned } from "./scenarios/22-example-agent-task.js";
import type { DirectSession, ScenarioContext } from "./types.js";

/** Each side's share of a session: what it is due at the close (spec §4.2). */
export interface Shares {
  readonly receiver: bigint;
  readonly refund: bigint;
}

/** Which shares a close could not pay. */
export type Waits = "refund" | "receiver" | "both";

/**
 * Checks a buyer's close that could not pay everything (spec §4.3): it ends the session all the same, at the price of the
 * time used; the share that can be paid is paid in the close's own transaction, and the receipt and the `Closed` event say
 * what waits and until when; the session's account and its vault stay, with their rent. Returns what each side is due.
 */
export async function expectWaiting(
  context: ScenarioContext,
  close: { readonly receipt: CloseReceipt; readonly opened: DirectSession; readonly stored: Session; readonly waits: Waits },
): Promise<Shares> {
  const { receipt, opened, stored, waits } = close;
  const event: ClosedEvent | undefined = await fetchClosedEvent(context.rpc, receipt.transaction, context.readRetry);
  expectTrue(event, "the close emitted Closed");
  expectEqual(event.kind, CloseKind.Standard, "the buyer's close is a Standard close");
  const due = dueAt(stored, event.at);
  const shares: Shares = { receiver: due, refund: stored.deposited - due };
  expectTrue(shares.refund > 0n, "the session is closed before its paid time ends: some of it is unused");
  const waiting: Shares = { receiver: waits === "refund" ? 0n : shares.receiver, refund: waits === "receiver" ? 0n : shares.refund };
  const paidNow: Shares = { receiver: shares.receiver - waiting.receiver, refund: shares.refund - waiting.refund };

  expectEqual(event.owed, due, "the close charges the time used, whether the seller can be paid or not");
  expectEqual(event.receiverWaiting, waiting.receiver, "what waits for the receiver");
  expectEqual(event.refundWaiting, waiting.refund, "what waits for the buyer");
  expectEqual(event.waitsUntil, event.at + BigInt(stored.closedClaimSeconds), "nothing can go to the other party before the first deadline");
  expectEqual(receipt.paid, due, "the receipt's paid = due");
  expectEqual(receipt.refunded, paidNow.refund, "the receipt's refunded is what reached the buyer");
  expectTrue(receipt.waiting, "the receipt says that something waits");
  expectEqual(receipt.waiting.receiver, waiting.receiver, "the receipt's share of the receiver that waits");
  expectEqual(receipt.waiting.refund, waiting.refund, "the receipt's refund that waits");
  expectEqual(receipt.waiting.until, Number(event.waitsUntil), "the receipt's deadline");

  const changes = await tokenBalanceChanges(context.rpc, receipt.transaction, context.readRetry);
  expectEqual(changes.get(opened.receiverToken) ?? 0n, paidNow.receiver, "the receiver's gain in the close");
  expectEqual(changes.get(opened.refundTo) ?? 0n, paidNow.refund, "the buyer's gain in the close");

  const account = await readUntil(
    context.readRetry,
    () => fetchMaybeSession(context.rpc, opened.session, { commitment: "confirmed" }),
    (read) => !read.exists || hasEnded(read.data),
  );
  expectTrue(account.exists, "the session account stays while a share waits");
  expectEqual(account.data.endedAt, event.at, "the session ended at the close");
  return shares;
}

/**
 * Checks the transaction that pays the last of what a session owes (spec §4.3): `gains` reach the accounts they are for,
 * the rent returns to the rent payer, and the session account is closed.
 */
export async function expectClaimed(context: ScenarioContext, signature: string, opened: DirectSession, gains: ReadonlyMap<Address, bigint>): Promise<void> {
  const changes = await tokenBalanceChanges(context.rpc, signature, context.readRetry);
  for (const [account, gain] of gains) expectEqual(changes.get(account) ?? 0n, gain, `the gain of ${account} in ${signature}`);
  assertRentReturned(await lamportBalances(context.rpc, signature, context.readRetry), opened);
  const readSession = () => fetchMaybeSession(context.rpc, opened.session, { commitment: "confirmed" });
  expectTrue(!(await readUntil(context.readRetry, readSession, (read) => !read.exists)).exists, "the session account is closed");
}
