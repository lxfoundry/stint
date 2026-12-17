import { AccountState, TOKEN_PROGRAM_ADDRESS, decodeToken } from "@solana-program/token";
import { fetchEncodedAccount, fetchEncodedAccounts, unwrapOption, type Address, type MaybeEncodedAccount, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { hasEnded, type ClosedEvent, type PayoutInput, type Session, type TokenState } from "@lxfoundry/stint-program-client";
import { associatedTokenAddress } from "./transactions.js";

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

/** An ended session's payouts: the addresses of the three token accounts, and what `payoutsAt` needs to know of them. */
export interface PayoutAccounts extends Pick<PayoutInput, "vault" | "receiver" | "refund"> {
  readonly vaultAddress: Address;
  readonly receiverToken: Address;
  readonly refundTo: Address;
  /** What the receiver's and the refund account hold, 0 for a closed one. */
  readonly held: { readonly receiver: bigint; readonly refund: bigint };
  /** Who can close each of them: its close authority if it has one, otherwise its owner. Undefined for a closed one. */
  readonly closer: { readonly receiver: Address | undefined; readonly refund: Address | undefined };
}

/** SPL Token closes an account for its close authority alone, if one is set, and otherwise for its owner. */
function closerOf(account: MaybeEncodedAccount): Address | undefined {
  const token = tokenAccountIn(account);
  return token && (unwrapOption(token.closeAuthority) ?? token.owner);
}

/** Reads the three token accounts of an ended session at `confirmed`, in one request. Throws when the vault is gone. */
export async function readPayoutAccounts(
  rpc: Rpc<SolanaRpcApi>,
  session: Address,
  stored: Pick<Session, "mint" | "receiver" | "refundOwner" | "endedAt">,
): Promise<PayoutAccounts> {
  if (!hasEnded(stored)) throw new Error(`session ${session} has not ended`);
  const [vaultAddress, receiverToken, refundTo] = await Promise.all([
    associatedTokenAddress(session, stored.mint),
    associatedTokenAddress(stored.receiver, stored.mint),
    associatedTokenAddress(stored.refundOwner, stored.mint),
  ]);
  const accounts = await fetchEncodedAccounts(rpc, [vaultAddress, receiverToken, refundTo], { commitment: "confirmed" });
  const [vault, receiver, refund] = accounts as [MaybeEncodedAccount, MaybeEncodedAccount, MaybeEncodedAccount];
  const held = tokenAccountIn(vault);
  if (!held) throw new Error(`session ${session} has no vault`);
  return {
    vaultAddress,
    receiverToken,
    refundTo,
    vault: { amount: held.amount, frozen: held.state === AccountState.Frozen },
    receiver: stateOf(receiver),
    refund: stateOf(refund),
    held: { receiver: tokenAccountIn(receiver)?.amount ?? 0n, refund: tokenAccountIn(refund)?.amount ?? 0n },
    closer: { receiver: closerOf(receiver), refund: closerOf(refund) },
  };
}
