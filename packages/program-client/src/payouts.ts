import { paidUntil } from "./helpers.js";

/** What a party's token account can do for a payout (spec §4.3): the state of SPL Token, or closed when the System program owns it (S12). */
export type TokenState = "usable" | "closed" | "frozen";

/** What a session's payouts are worked out from: its stored fields, its vault, and the state of both parties' accounts. */
export interface PayoutInput {
  readonly session: {
    readonly startedAt: bigint;
    readonly deposited: bigint;
    readonly rate: bigint;
    readonly endedAt: bigint;
    readonly receiverWaiting: bigint;
    readonly closedClaimSeconds: number;
    readonly frozenClaimSeconds: number;
  };
  readonly vault: { readonly amount: bigint; readonly frozen: boolean };
  readonly receiver: TokenState;
  readonly refund: TokenState;
  /** Unix seconds, on the chain's clock. */
  readonly now: bigint;
}

/** What a `claim` on an ended session would do, in base units, with the names of its `Claimed` event (spec §4.4). */
export interface Payouts {
  /** The receiver's share, paid to the receiver. */
  readonly amount: bigint;
  /** The receiver's share, paid to the refund account. */
  readonly returned: bigint;
  /** The buyer's share, paid to the refund account. */
  readonly refunded: bigint;
  /** The buyer's share, paid to the receiver. */
  readonly redirected: bigint;
  /** Whether it would empty the vault, and so close the accounts and return the rent. */
  readonly finished: boolean;
}

/**
 * The moment from which the share owed to `party`, whose account is in `state`, can go to the other party; undefined for a
 * usable one. What a session that ended at or after its `paid_until` leaves the buyer is no unused time, only a remainder:
 * it has no deadline to wait for, so that moment is the end.
 */
export function claimDeadline(session: PayoutInput["session"], party: "receiver" | "refund", state: TokenState): bigint | undefined {
  if (state === "usable") return undefined;
  if (party === "refund" && session.endedAt >= paidUntil(session)) return session.endedAt;
  return session.endedAt + BigInt(state === "closed" ? session.closedClaimSeconds : session.frozenClaimSeconds);
}

/** What a `claim` on an ended session would pay at `now`: the program's own rule (`programs/stint/src/maths.rs`, `payouts`). */
export function payoutsAt({ session, vault, receiver, refund, now }: PayoutInput): Payouts {
  const receiverShare = session.receiverWaiting;
  const buyerShare = vault.amount - receiverShare;
  // Tested apart from the deadline, as the program does: `now` may come from a clock that is behind `endedAt`.
  const noUnusedTime = session.endedAt >= paidUntil(session);
  const past = (party: "receiver" | "refund", state: TokenState) => {
    const deadline = claimDeadline(session, party, state);
    return deadline !== undefined && now >= deadline;
  };
  const pays = (condition: boolean, share: bigint) => (!vault.frozen && condition ? share : 0n);
  const amount = pays(receiver === "usable", receiverShare);
  const returned = pays(receiver !== "usable" && refund === "usable" && past("receiver", receiver), receiverShare);
  const refunded = pays(refund === "usable", buyerShare);
  const redirected = pays(refund !== "usable" && receiver === "usable" && (noUnusedTime || past("refund", refund)), buyerShare);
  return { amount, returned, refunded, redirected, finished: amount + returned + refunded + redirected === vault.amount };
}
