import {
  TOKEN_ERROR__ACCOUNT_FROZEN,
  getCloseAccountInstruction,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
} from "@solana-program/token";
import { generateKeyPairSigner, type Address } from "@solana/kit";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CloseKind,
  STINT_ERROR__NOTHING_TO_CLAIM,
  STINT_ERROR__SESSION_ENDED,
  findClaimedEvent,
  findClosedEvent,
  payoutsAt,
} from "../../src/index.js";
import { DECIMALS, Fixture, type Wallet } from "./fixture.js";

type State = "usable" | "closed" | "frozen";
const CLOSED_CLAIM = 2_592_000n;
const FROZEN_CLAIM = 31_536_000n;

/** Spec §4.3, "Payouts that wait": a close always ends the session, and what it cannot pay waits for a claim. */
describe("payouts that wait", () => {
  let fixture: Fixture;
  let buyer: Wallet;
  let startedAt: bigint;
  /** What the rent payer held before the open: it has it again once the accounts are closed. */
  let rentBefore: bigint;

  beforeEach(async () => {
    fixture = await Fixture.create();
    buyer = await fixture.wallet(1_000_000n);
    startedAt = fixture.now();
    rentBefore = fixture.lamportsOf(fixture.rentPayer.address);
  });

  async function send(token: Address, owner: Wallet, destination: Address, amount: bigint): Promise<void> {
    const sent = await fixture.send([
      getTransferCheckedInstruction({ source: token, mint: fixture.mint, destination, authority: owner.signer, amount, decimals: DECIMALS }),
    ]);
    expect(sent.ok, sent.logs.join("\n")).toBe(true);
  }

  /** Opens 30 s at 1,000 per second (minimum 5 s), and adds `stray` base units to the vault. */
  async function open(stray = 0n) {
    const { session, vault, sent } = await fixture.open({ authority: buyer, deposit: 30_000n });
    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    if (stray > 0n) await send(buyer.token, buyer, vault, stray);
    // The buyer keeps nothing in its account, so a refund is all it holds, and the account can be closed.
    const rest = fixture.tokenAmount(buyer.token)!;
    await send(buyer.token, buyer, (await fixture.wallet(0n)).token, rest);
    return { session, vault };
  }

  async function put(account: Address, state: State): Promise<void> {
    if (state === "closed") fixture.removeAccount(account);
    if (state === "frozen") await fixture.freeze(account);
  }

  async function restore(wallet: Wallet, state: State): Promise<void> {
    if (state === "closed") fixture.writeTokenAccount(wallet.token, wallet.signer.address, 0n);
    if (state === "frozen") await fixture.thaw(wallet.token);
  }

  /** A close at `seconds` by the buyer, which always lands. */
  async function close(session: Address, seconds: bigint) {
    fixture.setNow(startedAt + seconds);
    const sent = await fixture.close({ session, closer: buyer.signer });
    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    return findClosedEvent(sent.inner)!;
  }

  async function claim(session: Address) {
    const sent = await fixture.claim({ session });
    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    return findClaimedEvent(sent.inner)!;
  }

  function expectFinished(session: Address, vault: Address): void {
    expect(fixture.exists(session)).toBe(false);
    expect(fixture.exists(vault)).toBe(false);
    expect(fixture.lamportsOf(fixture.rentPayer.address)).toBe(rentBefore);
  }

  const states = ["usable", "closed", "frozen"] as const;
  const pairs = states.flatMap((receiver) => states.map((refund) => [receiver, refund] as const));

  it.each(pairs)("a close before paid_until ends the session: receiver_token %s, refund_to %s", async (receiver, refund) => {
    const { session, vault } = await open();
    await put(fixture.seller.token, receiver);
    await put(buyer.token, refund);

    const event = await close(session, 8n);

    const receiverWaiting = receiver === "usable" ? 0n : 8_000n;
    const refundWaiting = refund === "usable" ? 0n : 22_000n;
    expect(event).toMatchObject({
      claimed: 0n,
      owed: 8_000n,
      refunded: 22_000n - refundWaiting,
      redirected: 0n,
      receiverWaiting,
      refundWaiting,
      waitsUntil: startedAt + 8n + CLOSED_CLAIM,
    });
    expect(fixture.tokenAmount(fixture.seller.token) ?? 0n).toBe(8_000n - receiverWaiting);
    expect(fixture.tokenAmount(buyer.token) ?? 0n).toBe(22_000n - refundWaiting);
    if (receiverWaiting + refundWaiting === 0n) return expectFinished(session, vault);
    expect(fixture.tokenAmount(vault)).toBe(receiverWaiting + refundWaiting);
    expect(fixture.stored(session)).toMatchObject({ endedAt: startedAt + 8n, receiverWaiting, claimed: 8_000n - receiverWaiting });
    expect(fixture.lamportsOf(fixture.rentPayer.address)).toBeLessThan(rentBefore);
  });

  it("a close ends the session while the vault is frozen: nothing moves, and a claim after the thaw pays both", async () => {
    const { session, vault } = await open();
    await fixture.freeze(vault);

    expect(await close(session, 8n)).toMatchObject({ owed: 8_000n, refunded: 0n, receiverWaiting: 8_000n, refundWaiting: 22_000n });
    expect(fixture.tokenAmount(vault)).toBe(30_000n);
    fixture.setNow(startedAt + FROZEN_CLAIM * 2n);
    expect((await fixture.claim({ session })).errorCode).toBe(STINT_ERROR__NOTHING_TO_CLAIM);

    await fixture.thaw(vault);
    expect(await claim(session)).toMatchObject({ amount: 8_000n, claimed: 8_000n, refunded: 22_000n, finished: true });
    expectFinished(session, vault);
  });

  it("closes the accounts when the vault is frozen and empty", async () => {
    const { session, vault } = await open();
    fixture.setNow(startedAt + 30n);
    await claim(session);
    await fixture.freeze(vault);

    expect(await close(session, 30n)).toMatchObject({ claimed: 30_000n, owed: 0n, refunded: 0n, receiverWaiting: 0n, refundWaiting: 0n });
    expectFinished(session, vault);
  });

  it("a claim on a running session still fails while the vault or receiver_token is frozen", async () => {
    const { session, vault } = await open();
    fixture.setNow(startedAt + 8n);
    for (const account of [vault, fixture.seller.token]) {
      await fixture.freeze(account);
      expect((await fixture.claim({ session })).errorCode).toBe(TOKEN_ERROR__ACCOUNT_FROZEN);
      await fixture.thaw(account);
    }
    expect(await claim(session)).toMatchObject({ amount: 8_000n, finished: false });
  });

  describe.each([CloseKind.Standard, CloseKind.AtExpiry])("at or after paid_until, what is left of the vault (close kind %s)", (kind) => {
    async function closeAt(session: Address, seconds: bigint) {
      fixture.setNow(startedAt + seconds);
      const sent = await fixture.close({ session, closer: await generateKeyPairSigner(), kind });
      expect(sent.ok, sent.logs.join("\n")).toBe(true);
      return findClosedEvent(sent.inner)!;
    }

    it.each(["closed", "frozen"] as const)("goes to the receiver at once when refund_to is %s", async (state) => {
      const { session, vault } = await open(1n);
      await put(buyer.token, state);

      expect(await closeAt(session, 30n)).toMatchObject({ owed: 30_000n, refunded: 0n, redirected: 1n, refundWaiting: 0n });
      expect(fixture.tokenAmount(fixture.seller.token)).toBe(30_001n);
      expectFinished(session, vault);
    });

    it("waits with the receiver's share when neither account is usable, and leaves with it", async () => {
      const { session, vault } = await open(1n);
      await fixture.freeze(fixture.seller.token);
      await fixture.freeze(buyer.token);

      expect(await closeAt(session, 60n)).toMatchObject({ owed: 30_000n, receiverWaiting: 30_000n, refundWaiting: 1n });
      await fixture.thaw(fixture.seller.token);
      expect(await claim(session)).toMatchObject({ amount: 30_000n, redirected: 1n, refunded: 0n, finished: true });
      expectFinished(session, vault);
    });
  });

  it.each(["closed", "frozen"] as const)("one second before paid_until, a refund owed to a %s account waits", async (state) => {
    const { session } = await open(1n);
    await put(buyer.token, state);
    expect(await close(session, 29n)).toMatchObject({ owed: 29_000n, redirected: 0n, refundWaiting: 1_001n });
  });

  describe.each(["closed", "frozen"] as const)("a claim, when an account was %s at the close", (state) => {
    const deadline = state === "closed" ? CLOSED_CLAIM : FROZEN_CLAIM;

    it("fails with NothingToClaim while nothing has changed, and changes nothing", async () => {
      const { session, vault } = await open();
      await put(buyer.token, state);
      await close(session, 8n);
      const before = fixture.stored(session);

      expect((await fixture.claim({ session })).errorCode).toBe(STINT_ERROR__NOTHING_TO_CLAIM);
      expect(fixture.stored(session)).toEqual(before);
      expect(fixture.tokenAmount(vault)).toBe(22_000n);
    });

    it("pays the buyer once refund_to is usable again, only for the time it did not use", async () => {
      const { session, vault } = await open();
      await put(buyer.token, state);
      await close(session, 8n);
      await restore(buyer, state);
      fixture.setNow(startedAt + 1_000_000n);

      expect(await claim(session)).toMatchObject({ amount: 0n, claimed: 8_000n, refunded: 22_000n, redirected: 0n, returned: 0n, finished: true });
      expect(fixture.tokenAmount(buyer.token)).toBe(22_000n);
      expect(fixture.tokenAmount(fixture.seller.token)).toBe(8_000n);
      expectFinished(session, vault);
    });

    it("pays the receiver once receiver_token is usable again, only for the time charged at the close", async () => {
      const { session, vault } = await open();
      await put(fixture.seller.token, state);
      await close(session, 8n);
      await restore(fixture.seller, state);
      fixture.setNow(startedAt + 1_000_000n);

      expect(await claim(session)).toMatchObject({ amount: 8_000n, claimed: 8_000n, refunded: 0n, redirected: 0n, returned: 0n, finished: true });
      expect(fixture.tokenAmount(fixture.seller.token)).toBe(8_000n);
      expectFinished(session, vault);
    });

    it("pays one share and leaves the accounts open while the other still waits", async () => {
      const { session, vault } = await open();
      await put(buyer.token, state);
      await put(fixture.seller.token, state);
      await close(session, 8n);

      await restore(buyer, state);
      expect(await claim(session)).toMatchObject({ amount: 0n, refunded: 22_000n, finished: false });
      expect(fixture.tokenAmount(vault)).toBe(8_000n);
      expect((await fixture.claim({ session })).errorCode).toBe(STINT_ERROR__NOTHING_TO_CLAIM);

      await restore(fixture.seller, state);
      expect(await claim(session)).toMatchObject({ amount: 8_000n, refunded: 0n, finished: true });
      expectFinished(session, vault);
    });

    it("pays the buyer's share to the receiver from the deadline on, and not one second before", async () => {
      const { session, vault } = await open();
      await put(buyer.token, state);
      await close(session, 8n);

      fixture.setNow(startedAt + 8n + deadline - 1n);
      expect((await fixture.claim({ session })).errorCode).toBe(STINT_ERROR__NOTHING_TO_CLAIM);
      fixture.setNow(startedAt + 8n + deadline);
      expect(await claim(session)).toMatchObject({ amount: 0n, refunded: 0n, redirected: 22_000n, returned: 0n, finished: true });
      expect(fixture.tokenAmount(fixture.seller.token)).toBe(30_000n);
      expectFinished(session, vault);
    });

    it("pays the receiver's share to the buyer from the deadline on, and not one second before", async () => {
      const { session, vault } = await open();
      await put(fixture.seller.token, state);
      await close(session, 8n);

      fixture.setNow(startedAt + 8n + deadline - 1n);
      expect((await fixture.claim({ session })).errorCode).toBe(STINT_ERROR__NOTHING_TO_CLAIM);
      fixture.setNow(startedAt + 8n + deadline);
      expect(await claim(session)).toMatchObject({ amount: 0n, claimed: 0n, refunded: 0n, redirected: 0n, returned: 8_000n, finished: true });
      expect(fixture.tokenAmount(buyer.token)).toBe(30_000n);
      expectFinished(session, vault);
    });

    it("still pays the owner after the deadline when its account is usable again", async () => {
      const { session } = await open();
      await put(buyer.token, state);
      await close(session, 8n);
      fixture.setNow(startedAt + FROZEN_CLAIM * 2n);
      await restore(buyer, state);

      expect(await claim(session)).toMatchObject({ refunded: 22_000n, redirected: 0n, finished: true });
    });

    it("pays nothing after the deadline while the other account is unusable too", async () => {
      const { session } = await open();
      await put(buyer.token, state);
      await put(fixture.seller.token, state);
      await close(session, 8n);
      fixture.setNow(startedAt + FROZEN_CLAIM * 2n);

      expect((await fixture.claim({ session })).errorCode).toBe(STINT_ERROR__NOTHING_TO_CLAIM);
    });
  });

  // The state that counts is the one at the claim (spec §4.3).
  describe("an account whose state changes while a share waits", () => {
    const closeAccount = (wallet: Wallet) =>
      getCloseAccountInstruction({ account: wallet.token, destination: wallet.signer.address, owner: wallet.signer });
    const recreate = (wallet: Wallet) =>
      getCreateAssociatedTokenIdempotentInstruction({ payer: fixture.payer, ata: wallet.token, owner: wallet.signer.address, mint: fixture.mint });

    it("frozen, then closed by its owner in a transaction of its own: past 30 days, the other party can claim the share", async () => {
      const { session } = await open();
      await fixture.freeze(buyer.token);
      await close(session, 8n);
      fixture.setNow(startedAt + 8n + CLOSED_CLAIM);
      expect((await fixture.claim({ session })).errorCode).toBe(STINT_ERROR__NOTHING_TO_CLAIM);

      expect((await fixture.send([closeAccount(buyer)])).ok).toBe(true);
      expect(await claim(session)).toMatchObject({ refunded: 0n, redirected: 22_000n, finished: true });
    });

    it("frozen, then replaced by its owner in one transaction with the claim: the owner is paid, at any time", async () => {
      const { session, vault } = await open();
      await fixture.freeze(buyer.token);
      await close(session, 8n);
      fixture.setNow(startedAt + 8n + FROZEN_CLAIM * 2n);

      const sent = await fixture.send([closeAccount(buyer), recreate(buyer), await fixture.claimInstruction({ session })]);

      expect(sent.ok, sent.logs.join("\n")).toBe(true);
      expect(findClaimedEvent(sent.inner)).toMatchObject({ refunded: 22_000n, redirected: 0n, finished: true });
      expect(fixture.tokenAmount(buyer.token)).toBe(22_000n);
      expectFinished(session, vault);
    });

    it("closed, then recreated and frozen: the share waits for the longer deadline", async () => {
      const { session } = await open();
      fixture.removeAccount(buyer.token);
      await close(session, 8n);
      fixture.writeTokenAccount(buyer.token, buyer.signer.address, 0n);
      await fixture.freeze(buyer.token);

      fixture.setNow(startedAt + 8n + CLOSED_CLAIM);
      expect((await fixture.claim({ session })).errorCode).toBe(STINT_ERROR__NOTHING_TO_CLAIM);
      fixture.setNow(startedAt + 8n + FROZEN_CLAIM);
      expect(await claim(session)).toMatchObject({ redirected: 22_000n, finished: true });
    });

    it("closed, with lamports sent to its address: it is still closed (S12)", async () => {
      const { session } = await open();
      fixture.removeAccount(buyer.token);
      fixture.svm.airdrop(buyer.token, 1_000_000n as never);
      expect(await close(session, 8n)).toMatchObject({ refundWaiting: 22_000n });
    });
  });

  describe("an ended session", () => {
    async function ended() {
      const opened = await open();
      await fixture.freeze(buyer.token);
      await close(opened.session, 8n);
      return opened;
    }

    it.each([
      ["the authority", CloseKind.Standard],
      ["the receiver authorizer", CloseKind.WaiveMinimum],
      ["anyone", CloseKind.AtExpiry],
    ] as const)("cannot be closed again by %s (kind %s)", async (who, kind) => {
      const { session } = await ended();
      const closer = { "the authority": buyer.signer, "the receiver authorizer": fixture.receiverAuthorizer, anyone: fixture.payer }[who];
      for (const seconds of [9n, 60n]) {
        fixture.setNow(startedAt + seconds);
        expect((await fixture.close({ session, closer, kind })).errorCode).toBe(STINT_ERROR__SESSION_ENDED);
      }
    });

    it("cannot be extended", async () => {
      const { session, vault } = await ended();
      const rich = await fixture.wallet(1_000_000n);
      const topUp = await fixture.topUp({ session, authority: { signer: rich.signer, token: rich.token }, amount: 10_000n, signer: buyer.signer });
      expect(topUp.errorCode).toBe(STINT_ERROR__SESSION_ENDED);
      expect(fixture.tokenAmount(vault)).toBe(22_000n);
    });

    it("adds tokens sent to the vault after the end to the buyer's share", async () => {
      const { session } = await ended();
      const rich = await fixture.wallet(500n);
      await send(rich.token, rich, await fixture.ata(session), 500n);
      await fixture.thaw(buyer.token);
      expect(await claim(session)).toMatchObject({ amount: 0n, refunded: 22_500n, finished: true });
    });
  });

  // Off chain, the claim command and the facilitator ask this before they send a claim (spec §4.3).
  describe("payoutsAt foretells what the program does", () => {
    const cases = pairs.flatMap(([receiver, refund]) =>
      [8n, 29n, 30n].flatMap((endedAfter) => [false, true].map((vaultFrozen) => ({ receiver, refund, endedAfter, vaultFrozen }))),
    );

    it.each(cases)("receiver $receiver, refund $refund, ended after $endedAfter s, vault frozen: $vaultFrozen", async (given) => {
      const { receiver, refund, endedAfter, vaultFrozen } = given;
      const { session, vault } = await open(7n);
      // Frozen at the close, so that everything waits whatever the state of the other accounts.
      await fixture.freeze(vault);
      await close(session, endedAfter);
      if (!vaultFrozen) await fixture.thaw(vault);
      await put(fixture.seller.token, receiver);
      await put(buyer.token, refund);

      for (const after of [0n, CLOSED_CLAIM - 1n, CLOSED_CLAIM, FROZEN_CLAIM - 1n, FROZEN_CLAIM]) {
        const now = startedAt + endedAfter + after;
        fixture.setNow(now);
        const held = { amount: fixture.tokenAmount(vault)!, frozen: vaultFrozen };
        const foretold = payoutsAt({ session: fixture.stored(session), vault: held, receiver, refund, now });
        const sent = await fixture.claim({ session });
        if (!sent.ok) {
          expect(sent.errorCode).toBe(STINT_ERROR__NOTHING_TO_CLAIM);
          expect(foretold).toEqual({ amount: 0n, returned: 0n, refunded: 0n, redirected: 0n, finished: false });
          continue;
        }
        expect(findClaimedEvent(sent.inner)).toMatchObject(foretold);
        if (foretold.finished) return;
      }
    });
  });

  it("pays both shares to the one account of a wallet that is buyer and seller at once, or keeps both for it", async () => {
    const { session, vault, sent } = await fixture.open({ authority: buyer, deposit: 30_000n, receiver: buyer.signer.address });
    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    await send(buyer.token, buyer, (await fixture.wallet(0n)).token, fixture.tokenAmount(buyer.token)!);
    await put(buyer.token, "closed");
    expect(await close(session, 8n)).toMatchObject({ owed: 8_000n, receiverWaiting: 8_000n, refunded: 0n, refundWaiting: 22_000n });

    // Past the deadline there is no other party whose account could take a share.
    fixture.setNow(startedAt + 8n + CLOSED_CLAIM);
    expect((await fixture.claim({ session })).ok).toBe(false);

    await restore(buyer, "closed");
    expect(await claim(session)).toMatchObject({ amount: 8_000n, refunded: 22_000n, redirected: 0n, returned: 0n, finished: true });
    expect(fixture.tokenAmount(buyer.token)).toBe(30_000n);
    expectFinished(session, vault);
  });

  it("keeps its address while a share waits: an open with the same seed fails and changes nothing", async () => {
    const first = await fixture.open({ authority: buyer, deposit: 30_000n, seed: 7n });
    await fixture.freeze(fixture.seller.token);
    await close(first.session, 8n);
    const before = fixture.stored(first.session);

    expect((await fixture.open({ authority: buyer, deposit: 30_000n, seed: 7n })).sent.ok).toBe(false);
    expect(fixture.stored(first.session)).toEqual(before);
  });
});
