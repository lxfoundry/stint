import { type Address, generateKeyPairSigner, lamports } from "@solana/kit";
import { getTransferCheckedInstruction } from "@solana-program/token";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CloseKind,
  STINT_ERROR__ACCOUNT_MISMATCH,
  STINT_ERROR__NOT_EXPIRED,
  STINT_ERROR__UNAUTHORIZED,
  findClosedEvent,
} from "../../src/index.js";
import { DECIMALS, Fixture, type Wallet } from "./fixture.js";

describe("close (Standard)", () => {
  let fixture: Fixture;
  let buyer: Wallet;
  let startedAt: bigint;

  beforeEach(async () => {
    fixture = await Fixture.create();
    buyer = await fixture.wallet(1_000_000n);
    startedAt = fixture.now();
  });

  /** Opens 30 s at 1,000 per second (minimum 5 s), then moves the clock `seconds` forward. */
  async function openAndWait(seconds: bigint) {
    const opened = await fixture.open({ authority: buyer, deposit: 30_000n });
    expect(opened.sent.ok, opened.sent.logs.join("\n")).toBe(true);
    fixture.setNow(startedAt + seconds);
    return opened;
  }

  it("by the authority before paid_until: pays the elapsed time and refunds the rest", async () => {
    const { session, vault } = await openAndWait(8n);
    const buyerBefore = fixture.tokenAmount(buyer.token)!;
    const rentBefore = fixture.lamportsOf(fixture.rentPayer.address);
    const deposits = fixture.lamportsOf(session) + fixture.lamportsOf(vault);

    const sent = await fixture.close({ session, closer: buyer.signer });
    expect(sent.ok, sent.logs.join("\n")).toBe(true);

    expect(fixture.tokenAmount(fixture.seller.token)).toBe(8_000n);
    expect(fixture.tokenAmount(buyer.token)! - buyerBefore).toBe(22_000n);
    expect(fixture.exists(session)).toBe(false);
    expect(fixture.exists(vault)).toBe(false);
    expect(fixture.lamportsOf(fixture.rentPayer.address) - rentBefore).toBe(deposits);
    expect(findClosedEvent(sent.inner)).toMatchObject({
      session,
      kind: CloseKind.Standard,
      claimed: 0n,
      owed: 8_000n,
      refunded: 22_000n,
      redirected: 0n,
      closedBy: buyer.signer.address,
      paidUntil: startedAt + 30n,
      at: startedAt + 8n,
    });
  });

  it("charges minSeconds when closed before it", async () => {
    const { session } = await openAndWait(2n);
    const sent = await fixture.close({ session, closer: buyer.signer });
    expect(findClosedEvent(sent.inner)?.owed).toBe(5_000n);
  });

  it("charges minSeconds when the clock is behind started_at", async () => {
    const { session } = await openAndWait(0n);
    fixture.setNow(startedAt - 100n);
    const sent = await fixture.close({ session, closer: buyer.signer });
    expect(findClosedEvent(sent.inner)?.owed).toBe(5_000n);
  });

  it("may be signed by the receiver authorizer before paid_until", async () => {
    const { session } = await openAndWait(8n);
    const sent = await fixture.close({ session, closer: fixture.receiverAuthorizer });
    expect(sent.ok).toBe(true);
    expect(findClosedEvent(sent.inner)?.closedBy).toBe(fixture.receiverAuthorizer.address);
  });

  describe("by the refund owner, which is not the authority (an allowance's owner, spec §10.2)", () => {
    /** Opens the 30 s session of `openAndWait`, refunding to `owner`, then moves the clock `seconds` forward. */
    async function openForOwner(owner: Wallet, seconds: bigint) {
      const opened = await fixture.open({ authority: buyer, deposit: 30_000n, refundOwner: owner.signer.address });
      expect(opened.sent.ok, opened.sent.logs.join("\n")).toBe(true);
      fixture.setNow(startedAt + seconds);
      return opened;
    }

    it("closes before paid_until: the receiver is paid the elapsed time, the owner refunded the rest", async () => {
      const owner = await fixture.wallet(0n);
      const { session } = await openForOwner(owner, 8n);
      const sent = await fixture.close({ session, closer: owner.signer });
      expect(sent.ok, sent.logs.join("\n")).toBe(true);
      expect(fixture.tokenAmount(fixture.seller.token)).toBe(8_000n);
      expect(fixture.tokenAmount(owner.token)).toBe(22_000n);
      expect(fixture.exists(session)).toBe(false);
      expect(findClosedEvent(sent.inner)).toMatchObject({
        kind: CloseKind.Standard,
        owed: 8_000n,
        refunded: 22_000n,
        redirected: 0n,
        closedBy: owner.signer.address,
      });
    });

    it("charges minSeconds when it closes before it, as the authority's close does", async () => {
      const owner = await fixture.wallet(0n);
      const { session } = await openForOwner(owner, 2n);
      const sent = await fixture.close({ session, closer: owner.signer });
      expect(sent.ok, sent.logs.join("\n")).toBe(true);
      expect(findClosedEvent(sent.inner)).toMatchObject({ owed: 5_000n, refunded: 25_000n });
    });

    it("leaves the authority and the receiver authorizer able to close too", async () => {
      const owner = await fixture.wallet(0n);
      const byAuthority = await openForOwner(owner, 8n);
      expect((await fixture.close({ session: byAuthority.session, closer: buyer.signer })).ok).toBe(true);
      const byGate = await openForOwner(owner, 8n);
      expect((await fixture.close({ session: byGate.session, closer: fixture.receiverAuthorizer })).ok).toBe(true);
    });

    it("still refuses an unrelated key before paid_until", async () => {
      const owner = await fixture.wallet(0n);
      const { session } = await openForOwner(owner, 8n);
      const sent = await fixture.close({ session, closer: await generateKeyPairSigner() });
      expect(sent.errorCode).toBe(STINT_ERROR__UNAUTHORIZED);
    });

    it("gains no other kind of close: its AtExpiry before paid_until still fails with NotExpired", async () => {
      const owner = await fixture.wallet(0n);
      const { session } = await openForOwner(owner, 8n);
      const sent = await fixture.close({ session, closer: owner.signer, kind: CloseKind.AtExpiry });
      expect(sent.errorCode).toBe(STINT_ERROR__NOT_EXPIRED);
    });
  });

  it("refuses any other key before paid_until", async () => {
    const { session } = await openAndWait(8n);
    const stranger = await generateKeyPairSigner();
    const sent = await fixture.close({ session, closer: stranger });
    expect(sent.errorCode).toBe(STINT_ERROR__UNAUTHORIZED);
  });

  it("accepts any key from paid_until on, and charges the whole deposit", async () => {
    const { session } = await openAndWait(30n);
    const stranger = await generateKeyPairSigner();
    const sent = await fixture.close({ session, closer: stranger });
    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    expect(findClosedEvent(sent.inner)).toMatchObject({ owed: 30_000n, refunded: 0n });
  });

  it("refunds tokens that reached the vault without being credited", async () => {
    const { session, vault } = await openAndWait(8n);
    await fixture.send([
      getTransferCheckedInstruction({
        source: buyer.token,
        mint: fixture.mint,
        destination: vault,
        authority: buyer.signer,
        amount: 500n,
        decimals: DECIMALS,
      }),
    ]);
    const sent = await fixture.close({ session, closer: buyer.signer });
    expect(findClosedEvent(sent.inner)).toMatchObject({ owed: 8_000n, refunded: 22_500n });
  });

  it("sends the remainder of a deposit that is not a multiple of the rate to the refund", async () => {
    const opened = await fixture.open({ authority: buyer, deposit: 30_500n });
    expect(opened.sent.ok, opened.sent.logs.join("\n")).toBe(true);
    fixture.setNow(startedAt + 60n);
    const sent = await fixture.close({ session: opened.session, closer: buyer.signer });
    expect(findClosedEvent(sent.inner)).toMatchObject({ owed: 30_000n, refunded: 500n, paidUntil: startedAt + 30n });
  });

  describe("payout accounts that are closed (S12)", () => {
    it("skips a transfer of zero: a closed refund account does not matter when nothing is refunded", async () => {
      const { session } = await openAndWait(30n);
      fixture.removeAccount(buyer.token);
      const sent = await fixture.close({ session, closer: buyer.signer });
      expect(sent.ok, sent.logs.join("\n")).toBe(true);
      expect(findClosedEvent(sent.inner)).toMatchObject({ owed: 30_000n, refunded: 0n });
      expect(fixture.tokenAmount(fixture.seller.token)).toBe(30_000n);
    });

    it("fails when a refund is due and the refund account is closed, and changes nothing", async () => {
      const { session, vault } = await openAndWait(8n);
      fixture.removeAccount(buyer.token);
      const sent = await fixture.close({ session, closer: buyer.signer });
      expect(sent.ok).toBe(false);
      expect(fixture.exists(session)).toBe(true);
      expect(fixture.tokenAmount(vault)).toBe(30_000n);
      expect(fixture.tokenAmount(fixture.seller.token)).toBe(0n);
    });

    it("fails when the receiver's account is closed and an amount is owed", async () => {
      const { session, vault } = await openAndWait(8n);
      fixture.removeAccount(fixture.seller.token);
      const sent = await fixture.close({ session, closer: buyer.signer });
      expect(sent.ok).toBe(false);
      expect(fixture.exists(session)).toBe(true);
      expect(fixture.tokenAmount(vault)).toBe(30_000n);
    });

    // From paid_until on, a residual owed to a refund account that no longer exists goes to the
    // receiver (spec section 4.3), so that account's owner cannot keep a session open by closing it
    // and sending the vault one base unit.
    describe("a residual owed to a refund account that no longer exists", () => {
      /** Opens 30 s at 1,000 per second for `deposit`, adds `stray` base units to the vault, then closes the refund account. */
      async function openWithClosedRefundAccount(deposit: bigint, stray: bigint) {
        const opened = await fixture.open({ authority: buyer, deposit });
        expect(opened.sent.ok, opened.sent.logs.join("\n")).toBe(true);
        if (stray > 0n) {
          await fixture.send([
            getTransferCheckedInstruction({
              source: buyer.token,
              mint: fixture.mint,
              destination: opened.vault,
              authority: buyer.signer,
              amount: stray,
              decimals: DECIMALS,
            }),
          ]);
        }
        fixture.removeAccount(buyer.token);
        return opened;
      }

      it("goes to the receiver once paid_until has passed, and the rent comes back", async () => {
        const { session, vault } = await openWithClosedRefundAccount(30_000n, 1n);
        fixture.setNow(startedAt + 60n);
        const rentBefore = fixture.lamportsOf(fixture.rentPayer.address);
        const deposits = fixture.lamportsOf(session) + fixture.lamportsOf(vault);

        const sent = await fixture.close({ session, closer: await generateKeyPairSigner() });

        expect(sent.ok, sent.logs.join("\n")).toBe(true);
        expect(findClosedEvent(sent.inner)).toMatchObject({ owed: 30_000n, refunded: 0n, redirected: 1n });
        expect(fixture.tokenAmount(fixture.seller.token)).toBe(30_001n);
        expect(fixture.exists(session)).toBe(false);
        expect(fixture.exists(vault)).toBe(false);
        expect(fixture.lamportsOf(fixture.rentPayer.address) - rentBefore).toBe(deposits);
      });

      it("includes the rounding remainder, from paid_until itself", async () => {
        const { session } = await openWithClosedRefundAccount(30_500n, 0n);
        fixture.setNow(startedAt + 30n);

        const sent = await fixture.close({ session, closer: await generateKeyPairSigner() });

        expect(sent.ok, sent.logs.join("\n")).toBe(true);
        expect(findClosedEvent(sent.inner)).toMatchObject({ owed: 30_000n, refunded: 0n, redirected: 500n });
        expect(fixture.tokenAmount(fixture.seller.token)).toBe(30_500n);
      });

      it("still goes to the receiver when lamports were sent to the closed address (S12)", async () => {
        const { session } = await openWithClosedRefundAccount(30_000n, 1n);
        fixture.svm.airdrop(buyer.token, lamports(1_000_000n));
        fixture.setNow(startedAt + 60n);

        const sent = await fixture.close({ session, closer: await generateKeyPairSigner() });

        expect(sent.ok, sent.logs.join("\n")).toBe(true);
        expect(findClosedEvent(sent.inner)).toMatchObject({ refunded: 0n, redirected: 1n });
      });

      it("is paid to the refund account instead when that account exists again", async () => {
        const { session } = await openWithClosedRefundAccount(30_000n, 1n);
        fixture.writeTokenAccount(buyer.token, buyer.signer.address, 0n);
        fixture.setNow(startedAt + 60n);

        const sent = await fixture.close({ session, closer: await generateKeyPairSigner() });

        expect(sent.ok, sent.logs.join("\n")).toBe(true);
        expect(findClosedEvent(sent.inner)).toMatchObject({ owed: 30_000n, refunded: 1n, redirected: 0n });
        expect(fixture.tokenAmount(buyer.token)).toBe(1n);
      });

      it("is not redirected before paid_until: the close fails and changes nothing", async () => {
        const { session, vault } = await openWithClosedRefundAccount(30_500n, 0n);
        fixture.setNow(startedAt + 29n);

        const sent = await fixture.close({ session, closer: buyer.signer });

        expect(sent.ok).toBe(false);
        expect(fixture.exists(session)).toBe(true);
        expect(fixture.tokenAmount(vault)).toBe(30_500n);
        expect(fixture.tokenAmount(fixture.seller.token)).toBe(0n);

        // The failure is the missing refund account and nothing else: with the account back, the same close goes through.
        fixture.writeTokenAccount(buyer.token, buyer.signer.address, 0n);
        const retried = await fixture.close({ session, closer: buyer.signer });
        expect(retried.ok, retried.logs.join("\n")).toBe(true);
        expect(fixture.exists(session)).toBe(false);
      });

      it("fails, and changes nothing, when the receiver's account is closed too", async () => {
        const { session, vault } = await openWithClosedRefundAccount(30_000n, 1n);
        fixture.removeAccount(fixture.seller.token);
        fixture.setNow(startedAt + 60n);

        const sent = await fixture.close({ session, closer: await generateKeyPairSigner() });

        expect(sent.ok).toBe(false);
        expect(fixture.exists(session)).toBe(true);
        expect(fixture.tokenAmount(vault)).toBe(30_001n);
      });
    });
  });

  it.each(["vault", "receiverToken", "refundTo", "rentPayer"] as const)(
    "refuses a substituted %s with AccountMismatch (S2)",
    async (field) => {
      const { session } = await openAndWait(8n);
      const other = await fixture.wallet(0n);
      const impostor = field === "rentPayer" ? other.signer.address : other.token;
      const sent = await fixture.close({ session, closer: buyer.signer, [field]: impostor });
      expect(sent.errorCode).toBe(STINT_ERROR__ACCOUNT_MISMATCH);
    },
  );
});

describe("close (WaiveMinimum)", () => {
  let fixture: Fixture;
  let buyer: Wallet;
  let startedAt: bigint;

  beforeEach(async () => {
    fixture = await Fixture.create();
    buyer = await fixture.wallet(1_000_000n);
    startedAt = fixture.now();
  });

  /** Opens 30 s at 1,000 per second (minimum 5 s), then moves the clock `seconds` forward. */
  async function openAndWait(seconds: bigint, refundOwner?: Wallet) {
    const opened = await fixture.open({
      authority: buyer,
      deposit: 30_000n,
      ...(refundOwner ? { refundOwner: refundOwner.signer.address } : {}),
    });
    expect(opened.sent.ok, opened.sent.logs.join("\n")).toBe(true);
    fixture.setNow(startedAt + seconds);
    return opened;
  }

  const waive = (session: Address, closer = fixture.receiverAuthorizer) =>
    fixture.close({ session, closer, kind: CloseKind.WaiveMinimum });

  it("by the receiver authorizer before minSeconds: charges the elapsed time alone, refunds the rest, returns the rent", async () => {
    const { session, vault } = await openAndWait(2n);
    const buyerBefore = fixture.tokenAmount(buyer.token)!;
    const rentBefore = fixture.lamportsOf(fixture.rentPayer.address);
    const deposits = fixture.lamportsOf(session) + fixture.lamportsOf(vault);

    const sent = await waive(session);
    expect(sent.ok, sent.logs.join("\n")).toBe(true);

    // A Standard close would charge minSeconds: 5,000.
    expect(fixture.tokenAmount(fixture.seller.token)).toBe(2_000n);
    expect(fixture.tokenAmount(buyer.token)! - buyerBefore).toBe(28_000n);
    expect(fixture.exists(session)).toBe(false);
    expect(fixture.exists(vault)).toBe(false);
    expect(fixture.lamportsOf(fixture.rentPayer.address) - rentBefore).toBe(deposits);
    expect(findClosedEvent(sent.inner)).toMatchObject({
      session,
      kind: CloseKind.WaiveMinimum,
      claimed: 0n,
      owed: 2_000n,
      refunded: 28_000n,
      redirected: 0n,
      closedBy: fixture.receiverAuthorizer.address,
      paidUntil: startedAt + 30n,
      at: startedAt + 2n,
    });
  });

  it("charges nothing in the second of the open, and skips the receiver's transfer of zero", async () => {
    const { session } = await openAndWait(0n);
    const buyerBefore = fixture.tokenAmount(buyer.token)!;
    const sent = await waive(session);
    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    expect(fixture.tokenAmount(fixture.seller.token)).toBe(0n);
    expect(fixture.tokenAmount(buyer.token)! - buyerBefore).toBe(30_000n);
    expect(findClosedEvent(sent.inner)).toMatchObject({ kind: CloseKind.WaiveMinimum, owed: 0n, refunded: 30_000n });
  });

  it("after a claim, pays only the elapsed time not yet claimed", async () => {
    const { session } = await openAndWait(3n);
    const claimed = await fixture.claim({ session });
    expect(claimed.ok, claimed.logs.join("\n")).toBe(true);
    fixture.setNow(startedAt + 4n);

    const sent = await waive(session);
    expect(sent.ok, sent.logs.join("\n")).toBe(true);

    // 4 s in all: 3,000 by the claim, 1,000 by the close. A Standard close would bring the total to 5,000.
    expect(fixture.tokenAmount(fixture.seller.token)).toBe(4_000n);
    expect(findClosedEvent(sent.inner)).toMatchObject({ kind: CloseKind.WaiveMinimum, claimed: 3_000n, owed: 1_000n, refunded: 26_000n });
  });

  it("from paid_until on, charges the whole covered time, as AtExpiry does", async () => {
    const { session } = await openAndWait(40n);
    const sent = await waive(session);
    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    expect(findClosedEvent(sent.inner)).toMatchObject({ kind: CloseKind.WaiveMinimum, owed: 30_000n, refunded: 0n, at: startedAt + 40n });
  });

  it.each([2n, 40n])("refuses the authority, the refund owner and any other key with Unauthorized, %s s after the start", async (seconds) => {
    const owner = await fixture.wallet(0n);
    const { session, vault } = await openAndWait(seconds, owner);

    for (const closer of [buyer.signer, owner.signer, await generateKeyPairSigner()]) {
      const sent = await waive(session, closer);
      expect(sent.errorCode).toBe(STINT_ERROR__UNAUTHORIZED);
    }

    expect(fixture.exists(session)).toBe(true);
    expect(fixture.tokenAmount(vault)).toBe(30_000n);
  });
});

describe("close (AtExpiry)", () => {
  let fixture: Fixture;
  let buyer: Wallet;
  let startedAt: bigint;

  beforeEach(async () => {
    fixture = await Fixture.create();
    buyer = await fixture.wallet(1_000_000n);
    startedAt = fixture.now();
  });

  /** Opens `deposit` at 1,000 per second (minimum 5 s), then moves the clock `seconds` forward. */
  async function openAndWait(seconds: bigint, deposit = 30_000n) {
    const opened = await fixture.open({ authority: buyer, deposit });
    expect(opened.sent.ok, opened.sent.logs.join("\n")).toBe(true);
    fixture.setNow(startedAt + seconds);
    return opened;
  }

  it.each([29n, -100n])("fails with NotExpired %s s after the start, for any signer, and changes nothing", async (seconds) => {
    const { session, vault } = await openAndWait(seconds);
    const stranger = await generateKeyPairSigner();

    for (const closer of [buyer.signer, fixture.receiverAuthorizer, stranger]) {
      const sent = await fixture.close({ session, closer, kind: CloseKind.AtExpiry });
      expect(sent.errorCode).toBe(STINT_ERROR__NOT_EXPIRED);
    }

    expect(fixture.exists(session)).toBe(true);
    expect(fixture.tokenAmount(vault)).toBe(30_000n);
    expect(fixture.tokenAmount(fixture.seller.token)).toBe(0n);
  });

  it.each(["stranger", "authority", "receiverAuthorizer"] as const)(
    "accepts the %s at paid_until, charges the whole covered time and returns the rent",
    async (who) => {
      const { session, vault } = await openAndWait(30n);
      const closer =
        who === "authority" ? buyer.signer : who === "receiverAuthorizer" ? fixture.receiverAuthorizer : await generateKeyPairSigner();
      const rentBefore = fixture.lamportsOf(fixture.rentPayer.address);
      const deposits = fixture.lamportsOf(session) + fixture.lamportsOf(vault);

      const sent = await fixture.close({ session, closer, kind: CloseKind.AtExpiry });

      expect(sent.ok, sent.logs.join("\n")).toBe(true);
      expect(findClosedEvent(sent.inner)).toMatchObject({
        session,
        kind: CloseKind.AtExpiry,
        claimed: 0n,
        owed: 30_000n,
        refunded: 0n,
        redirected: 0n,
        closedBy: closer.address,
        paidUntil: startedAt + 30n,
        at: startedAt + 30n,
      });
      expect(fixture.tokenAmount(fixture.seller.token)).toBe(30_000n);
      expect(fixture.exists(session)).toBe(false);
      expect(fixture.exists(vault)).toBe(false);
      expect(fixture.lamportsOf(fixture.rentPayer.address) - rentBefore).toBe(deposits);
    },
  );

  it("charges the whole covered time after paid_until, and refunds the rounding remainder", async () => {
    const { session } = await openAndWait(60n, 30_500n);
    const buyerBefore = fixture.tokenAmount(buyer.token)!;

    const sent = await fixture.close({ session, closer: await generateKeyPairSigner(), kind: CloseKind.AtExpiry });

    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    expect(findClosedEvent(sent.inner)).toMatchObject({
      kind: CloseKind.AtExpiry,
      owed: 30_000n,
      refunded: 500n,
      redirected: 0n,
      paidUntil: startedAt + 30n,
      at: startedAt + 60n,
    });
    expect(fixture.tokenAmount(fixture.seller.token)).toBe(30_000n);
    expect(fixture.tokenAmount(buyer.token)! - buyerBefore).toBe(500n);
  });

  it("pays only the rest after earlier claims: claimed + owed + refunded is the deposit", async () => {
    const { session } = await openAndWait(0n, 30_500n);
    for (const seconds of [4n, 11n]) {
      fixture.setNow(startedAt + seconds);
      const claimed = await fixture.claim({ session });
      expect(claimed.ok, claimed.logs.join("\n")).toBe(true);
    }
    fixture.setNow(startedAt + 30n);

    const sent = await fixture.close({ session, closer: await generateKeyPairSigner(), kind: CloseKind.AtExpiry });

    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    const closed = findClosedEvent(sent.inner)!;
    expect(closed).toMatchObject({ claimed: 11_000n, owed: 19_000n, refunded: 500n, redirected: 0n });
    expect(closed.claimed + closed.owed + closed.refunded + closed.redirected).toBe(30_500n);
    expect(fixture.tokenAmount(fixture.seller.token)).toBe(30_000n);
  });

  it("still redirects a residual to the receiver when the refund account is closed", async () => {
    const { session } = await openAndWait(30n, 30_500n);
    fixture.removeAccount(buyer.token);

    const sent = await fixture.close({ session, closer: await generateKeyPairSigner(), kind: CloseKind.AtExpiry });

    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    expect(findClosedEvent(sent.inner)).toMatchObject({ owed: 30_000n, refunded: 0n, redirected: 500n });
    expect(fixture.tokenAmount(fixture.seller.token)).toBe(30_500n);
  });

  it("accepts the rent payer itself as the closer, and the rent still returns to it", async () => {
    const { session, vault } = await openAndWait(30n);
    const rentBefore = fixture.lamportsOf(fixture.rentPayer.address);
    const deposits = fixture.lamportsOf(session) + fixture.lamportsOf(vault);

    const sent = await fixture.close({ session, closer: fixture.rentPayer, kind: CloseKind.AtExpiry });

    expect(sent.ok, sent.logs.join("\n")).toBe(true);
    expect(findClosedEvent(sent.inner)).toMatchObject({ closedBy: fixture.rentPayer.address, owed: 30_000n });
    expect(fixture.tokenAmount(fixture.seller.token)).toBe(30_000n);
    expect(fixture.exists(session)).toBe(false);
    expect(fixture.lamportsOf(fixture.rentPayer.address) - rentBefore).toBe(deposits);
  });
});
