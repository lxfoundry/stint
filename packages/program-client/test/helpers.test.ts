import { address, type Address, type ReadonlyUint8Array } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  CloseKind,
  EVENT_IX_TAG,
  STINT_PROGRAM_ADDRESS,
  claimDeadline,
  dueAt,
  earnedAt,
  elapsedAt,
  findClaimedEvent,
  findToppedUpEvent,
  getClaimedEventEncoder,
  getClosedEventEncoder,
  getToppedUpEventEncoder,
  payoutsAt,
  type ProgramInstruction,
} from "../src/index.js";

// 30 s bought at 1,000 per second from t = 1,000, with a minimum charge of 5 s.
const session = { startedAt: 1_000n, deposited: 30_000n, rate: 1_000n, minSeconds: 5 };

describe("the deadlines of a waiting share (spec §4.3)", () => {
  // Ended 12 s in, with periods that are not the program's own: an upgrade may change those, and never a session's.
  const ended = { ...session, endedAt: 1_012n, receiverWaiting: 12_000n, closedClaimSeconds: 10, frozenClaimSeconds: 20 };

  it.each([["closed", 1_022n], ["frozen", 1_032n]] as const)("are those the session stores, for a %s account: %s", (refund, deadline) => {
    expect(claimDeadline(ended, "refund", refund)).toBe(deadline);
    expect(claimDeadline(ended, "receiver", refund)).toBe(deadline);
    const at = (now: bigint) => payoutsAt({ session: ended, vault: { amount: 30_000n, frozen: false }, receiver: "usable", refund, now });
    expect(at(deadline - 1n)).toMatchObject({ redirected: 0n, finished: false });
    expect(at(deadline)).toMatchObject({ redirected: 18_000n, finished: true });
  });

  it("do not protect the remainder of a session that ended at its paid_until, only the receiver's share", () => {
    const expired = { ...ended, endedAt: 1_030n };
    expect(claimDeadline(expired, "refund", "closed")).toBe(1_030n);
    expect(claimDeadline(expired, "receiver", "closed")).toBe(1_040n);
    expect(claimDeadline(expired, "refund", "usable")).toBeUndefined();
    // One second earlier, what is left is time the buyer did not use.
    expect(claimDeadline({ ...ended, endedAt: 1_029n }, "refund", "closed")).toBe(1_039n);
  });

  it("give that remainder to the receiver at any time, as the program does, even by a clock that is behind the end", () => {
    const expired = { ...ended, endedAt: 1_030n, receiverWaiting: 0n };
    const vault = { amount: 500n, frozen: false };
    expect(payoutsAt({ session: expired, vault, receiver: "usable", refund: "closed", now: 1_000n })).toMatchObject({ redirected: 500n, finished: true });
  });
});

describe("the amounts of spec §4.2, at a given moment", () => {
  it.each([
    // now, elapsed, earned, due
    [900n, 0n, 0n, 5_000n], // the clock is behind the start
    [1_000n, 0n, 0n, 5_000n],
    [1_002n, 2n, 2_000n, 5_000n], // inside the minimum
    [1_008n, 8n, 8_000n, 8_000n],
    [1_030n, 30n, 30_000n, 30_000n],
    [5_000n, 30n, 30_000n, 30_000n], // elapsed stops at paid_until
  ])("at %s: elapsed %s, earned %s, due %s", (now, elapsed, earned, due) => {
    expect(elapsedAt(session, now)).toBe(elapsed);
    expect(earnedAt(session, now)).toBe(earned);
    expect(dueAt(session, now)).toBe(due);
  });

  it("caps both at what the deposit buys when it is not a multiple of the rate", () => {
    const odd = { ...session, deposited: 30_500n };
    expect(earnedAt(odd, 9_000n)).toBe(30_000n);
    expect(dueAt(odd, 9_000n)).toBe(30_000n);
  });
});

describe("findClaimedEvent", () => {
  const key = address("11111111111111111111111111111111");
  const claimed = getClaimedEventEncoder().encode({
    session: key,
    amount: 8_000n,
    claimed: 8_000n,
    refunded: 0n,
    redirected: 0n,
    returned: 0n,
    finished: false,
  });
  const closed = getClosedEventEncoder().encode({
    session: key,
    kind: CloseKind.Standard,
    claimed: 0n,
    owed: 0n,
    refunded: 0n,
    redirected: 0n,
    closedBy: key,
    paidUntil: 0n,
    at: 0n,
    receiverWaiting: 0n,
    refundWaiting: 0n,
    waitsUntil: 2_592_000n,
  });

  /** An `emit_cpi!` instruction as it appears among a transaction's inner instructions. */
  function emitted(payload: ReadonlyUint8Array, programAddress: Address = STINT_PROGRAM_ADDRESS): ProgramInstruction {
    const data = new Uint8Array(EVENT_IX_TAG.length + payload.length);
    data.set(EVENT_IX_TAG, 0);
    data.set(payload, EVENT_IX_TAG.length);
    return { programAddress, data };
  }

  it("decodes the Claimed event that the program emitted, among other events", () => {
    const expected = { session: key, amount: 8_000n, claimed: 8_000n, refunded: 0n, redirected: 0n, returned: 0n, finished: false };
    expect(findClaimedEvent([emitted(claimed)])).toEqual(expected);
    expect(findClaimedEvent([emitted(closed), emitted(claimed)])).toEqual(expected);
  });

  it("is undefined when the program emitted no Claimed event", () => {
    expect(findClaimedEvent([])).toBeUndefined();
    expect(findClaimedEvent([emitted(closed)])).toBeUndefined();
  });

  it("ignores an event emitted by another program", () => {
    const tokenProgram = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    expect(findClaimedEvent([emitted(claimed, tokenProgram)])).toBeUndefined();
  });
});

describe("findToppedUpEvent", () => {
  const key = address("11111111111111111111111111111111");
  const toppedUp = getToppedUpEventEncoder().encode({ session: key, added: 10_000n, deposited: 40_000n, paidUntil: 1_040n });
  const claimed = getClaimedEventEncoder().encode({
    session: key,
    amount: 8_000n,
    claimed: 8_000n,
    refunded: 0n,
    redirected: 0n,
    returned: 0n,
    finished: false,
  });

  function emitted(payload: ReadonlyUint8Array, programAddress: Address = STINT_PROGRAM_ADDRESS): ProgramInstruction {
    const data = new Uint8Array(EVENT_IX_TAG.length + payload.length);
    data.set(EVENT_IX_TAG, 0);
    data.set(payload, EVENT_IX_TAG.length);
    return { programAddress, data };
  }

  it("decodes the ToppedUp event that the program emitted, among other events", () => {
    const expected = { session: key, added: 10_000n, deposited: 40_000n, paidUntil: 1_040n };
    expect(findToppedUpEvent([emitted(toppedUp)])).toEqual(expected);
    expect(findToppedUpEvent([emitted(claimed), emitted(toppedUp)])).toEqual(expected);
  });

  it("is undefined when the program emitted no ToppedUp event, or another program did", () => {
    expect(findToppedUpEvent([])).toBeUndefined();
    expect(findToppedUpEvent([emitted(claimed)])).toBeUndefined();
    expect(findToppedUpEvent([emitted(toppedUp, address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"))])).toBeUndefined();
  });
});
