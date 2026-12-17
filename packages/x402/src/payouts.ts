import { AccountState, TOKEN_PROGRAM_ADDRESS, decodeToken } from "@solana-program/token";
import { fetchEncodedAccount, type Address, type MaybeEncodedAccount, type Rpc, type SolanaRpcApi } from "@solana/kit";
import type { ClosedEvent, TokenState } from "@lxfoundry/stint-program-client";

/** What a close could not pay, and left in the vault for a `claim` (spec §4.3), as the answers to a close carry it. */
export interface WaitingPayouts {
  /** The buyer's share that waits, in base units. */
  readonly refund: string;
  /** The receiver's. */
  readonly receiver: string;
  /**
   * Unix seconds. Until then a waiting share can only be paid to its owner; from then on it may go to the other party. The
   * remainder of a session that ended at or after its `paid_until` is the exception: it has no deadline to wait for.
   */
  readonly until: number;
}

/** What a close left waiting, from its `Closed` event; undefined when it paid everything. */
export function waitingOf(event: ClosedEvent): WaitingPayouts | undefined {
  if (event.refundWaiting === 0n && event.receiverWaiting === 0n) return undefined;
  return { refund: event.refundWaiting.toString(), receiver: event.receiverWaiting.toString(), until: Number(event.waitsUntil) };
}

/** A close's amounts as the answers to it carry them (spec §5.5), from its `Closed` event. */
export interface CloseAmounts {
  /** What the session cost the buyer: what the receiver has been paid, and what waits for it. */
  readonly paid: string;
  /** What reached the refund account. */
  readonly refunded: string;
  /** Absent in the usual case, when nothing waits. */
  readonly waiting?: WaitingPayouts;
}

export function closeAmountsOf(event: ClosedEvent): CloseAmounts {
  const waiting = waitingOf(event);
  return {
    paid: (event.claimed + event.owed + event.redirected).toString(),
    refunded: event.refunded.toString(),
    ...(waiting ? { waiting } : {}),
  };
}

/** A token account as a payout finds it: anything else at its address than an account of SPL Token is a closed account (S12). */
function tokenAccountIn(account: MaybeEncodedAccount) {
  return account.exists && account.programAddress === TOKEN_PROGRAM_ADDRESS ? decodeToken(account).data : undefined;
}

function stateOf(account: MaybeEncodedAccount): TokenState {
  const token = tokenAccountIn(account);
  if (!token) return "closed";
  return token.state === AccountState.Frozen ? "frozen" : "usable";
}

/** The state of one token account, as a payout to it would find it, read at `confirmed`. */
export async function readTokenState(rpc: Rpc<SolanaRpcApi>, account: Address): Promise<TokenState> {
  return stateOf(await fetchEncodedAccount(rpc, account, { commitment: "confirmed" }));
}
