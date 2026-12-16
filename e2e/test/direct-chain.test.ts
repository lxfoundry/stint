import { fetchMaybeToken, fetchMint, fetchToken } from "@solana-program/token";
import { createStintClient } from "@lxfoundry/stint-client";
import { rejectedWithProgramError, sleep, type DirectChain } from "@lxfoundry/stint-conformance";
import { CloseKind, STINT_ERROR__SESSION_EXPIRED, dueAt, fetchMaybeSession, fetchSession, paidUntil } from "@lxfoundry/stint-program-client";
import { associatedTokenAddress, fetchClosedEvent, lamportBalances, tokenBalanceChanges } from "@lxfoundry/stint-x402";
import { generateKeyPairSigner, some, type Address, type KeyPairSigner } from "@solana/kit";
import { fetchSysvarClock } from "@solana/sysvars";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBuyer } from "../src/fixtures/buyers.js";
import { fundSol, newHarnessKey } from "../src/fixtures/keys.js";
import { USDC_DEVNET_MINT } from "../src/fixtures/usdc.js";
import { waitForNewSlot } from "../src/network/surfnet.js";
import { createDirectChain } from "../src/targets/direct.js";
import { startLocalStack, type LocalStack } from "../src/targets/local.js";
import { TEST_TERMS } from "../src/targets/services.js";

const ONE_READ = { attempts: 1, delayMs: 0 };

describe("sessions opened straight on the program, on the local stack", () => {
  let stack: LocalStack;
  let rentPayer: KeyPairSigner;
  let direct: DirectChain;

  /** A direct chain on the stack's chain and seller, with `payer` as its rent payer and a fresh funded key as its fee payer. */
  async function directChainWith(payer: KeyPairSigner): Promise<DirectChain> {
    const feePayer = await newHarnessKey();
    fundSol(stack.network, feePayer.signer.address, 5);
    await waitForNewSlot(stack.network.rpc);
    return createDirectChain({
      rpc: stack.network.rpc,
      terms: TEST_TERMS,
      seller: { signer: stack.keys.seller.signer, usdcAccount: stack.keys.sellerUsdcAccount },
      feePayer: feePayer.signer,
      rentPayer: async () => payer,
      readRetry: ONE_READ,
    });
  }

  beforeAll(async () => {
    stack = await startLocalStack();
    const key = await newHarnessKey();
    fundSol(stack.network, key.signer.address, 5);
    await waitForNewSlot(stack.network.rpc);
    rentPayer = key.signer;
    direct = await directChainWith(rentPayer);
  });

  afterAll(async () => {
    await stack?.stop();
  });

  const buyerWith = (usdc: bigint) => newBuyer(stack.network.rpc, stack.keys.mintAuthority.signer, usdc);
  const balanceOf = async (account: Address) => (await stack.network.rpc.getBalance(account, { commitment: "confirmed" }).send()).value;
  const sessionExists = async (session: Address) => (await fetchMaybeSession(stack.network.rpc, session, { commitment: "confirmed" })).exists;
  const chainClockReaches = (seconds: bigint) => async () =>
    (await fetchSysvarClock(stack.network.rpc, { commitment: "confirmed" })).unixTimestamp >= seconds;

  it("opens a session whose rent payer and receiver authorizer are not the stack's, funded by the buyer", async () => {
    const buyer = await buyerWith(1_000_000n);

    const opened = await direct.open({ buyer, seconds: 30 });

    const stored = (await fetchSession(stack.network.rpc, opened.session, { commitment: "confirmed" })).data;
    expect(stored).toMatchObject({
      authority: buyer.signer.address,
      receiver: stack.keys.seller.signer.address,
      refundOwner: buyer.signer.address,
      rentPayer: rentPayer.address,
      deposited: 30_000n,
      rate: 1_000n,
      minSeconds: 5,
      maxSeconds: 120,
    });
    expect(stored.rentPayer).not.toBe(stack.facilitator.rentPayer);
    expect(stored.receiverAuthorizer).not.toBe(stack.keys.receiverAuthorizer.signer.address);
    expect(stored.receiverAuthorizer).not.toBe(stack.facilitator.rentPayer);
    expect(opened).toMatchObject({
      rentPayer: rentPayer.address,
      receiverToken: stack.keys.sellerUsdcAccount,
      refundTo: buyer.usdcAccount,
      deposit: 30_000n,
      startedAt: stored.startedAt,
      paidUntil: stored.startedAt + 30n,
    });
    expect((await fetchToken(stack.network.rpc, opened.vault, { commitment: "confirmed" })).data.amount).toBe(30_000n);
    expect((await fetchToken(stack.network.rpc, buyer.usdcAccount, { commitment: "confirmed" })).data.amount).toBe(970_000n);
  });

  it.each([4, 121, 5.5, Number.NaN])("refuses %s seconds before it sends anything: the offer sells whole seconds from 5 to 120", async (seconds) => {
    const buyer = await buyerWith(1_000_000n);

    await expect(direct.open({ buyer, seconds })).rejects.toThrow(/whole number of seconds between 5 and 120/);

    expect((await fetchToken(stack.network.rpc, buyer.usdcAccount, { commitment: "confirmed" })).data.amount).toBe(1_000_000n);
  });

  it.each([1_000n, 1_001n, -1n])("refuses a remainder of %s before it sends anything: it must be below the rate", async (remainder) => {
    const buyer = await buyerWith(1_000_000n);

    await expect(direct.open({ buyer, seconds: 5, remainder })).rejects.toThrow(/remainder.*below the rate \(1000\)/);

    expect((await fetchToken(stack.network.rpc, buyer.usdcAccount, { commitment: "confirmed" })).data.amount).toBe(1_000_000n);
  });

  it("refuses a remainder on the longest session, whose deposit could not take it", async () => {
    const buyer = await buyerWith(1_000_000n);

    await expect(direct.open({ buyer, seconds: 120, remainder: 1n })).rejects.toThrow(/longest session takes no remainder/);

    expect((await fetchToken(stack.network.rpc, buyer.usdcAccount, { commitment: "confirmed" })).data.amount).toBe(1_000_000n);
  });

  it("has the stack's gate follow a top-up made on the program: it accepts a connection within its margin of the old end", async () => {
    const buyer = await buyerWith(1_000_000n);
    const client = createStintClient({
      signer: buyer.signer,
      policy: { maxRate: 10_000n, maxPerSession: 1_000_000n, budget: { amount: 1_000_000n, periodSeconds: 3_600 } },
    });
    // 8 s, and no connection until near its end: under the stack's idle close of 10 s.
    const session = await client.open(stack.stream.url, { seconds: 8 });
    const oldEndMs = session.paidUntil * 1_000;
    // The gate's subscription is not acknowledged when the open answers; the local target's subscription wait covers it.
    await sleep(1_500);

    await direct.topUp({ buyer, session: session.id, seconds: 20 });
    expect(Date.now(), "the top-up was confirmed more than 2 s before the old end: the open and the top-up took too long").toBeLessThan(
      oldEndMs - 2_000,
    );
    await sleep(Math.max(0, oldEndMs - 1_000 - Date.now()));

    // 1 s before the old end, within the gate's 2 s margin: a gate that has not seen the top-up refuses with 402.
    const socket = await session.connect();
    socket.terminate();
    await session.close();
  }, 60_000);

  it("tops up a session on the program, signed by the buyer, until its paid time runs out: then SessionExpired", async () => {
    const buyer = await buyerWith(1_000_000n);
    const opened = await direct.open({ buyer, seconds: 8 });

    await direct.topUp({ buyer, session: opened.session, seconds: 10 });

    const after = (await fetchSession(stack.network.rpc, opened.session, { commitment: "confirmed" })).data;
    expect(after).toMatchObject({ deposited: 18_000n, claimed: 0n, startedAt: opened.startedAt });
    expect(paidUntil(after)).toBe(opened.paidUntil + 10n);
    await expect.poll(chainClockReaches(opened.paidUntil + 10n), { timeout: 30_000, interval: 250 }).toBe(true);
    const refused = await direct.topUp({ buyer, session: opened.session, seconds: 1 }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(rejectedWithProgramError(refused, STINT_ERROR__SESSION_EXPIRED)).toBe(true);
    // Closed by the buyer, so that nothing is left of it: the receiver is paid the 18 s.
    const signature = await direct.close(opened, buyer.signer);
    expect(await fetchClosedEvent(stack.network.rpc, signature, ONE_READ)).toMatchObject({ owed: 18_000n, refunded: 0n });
  }, 60_000);

  it("leaves the session to whoever closes it: refused before its paid time, and accepted from then on from a key that holds nothing", async () => {
    const buyer = await buyerWith(1_000_000n);
    const remainder = 250n;
    // 8 s and not the minimum: the refusal below must land before the paid time, whatever the machine is doing.
    const opened = await direct.open({ buyer, seconds: 8, remainder });
    // The remainder is in the vault but buys no time: the session is paid for 8 s.
    expect(opened).toMatchObject({ deposit: 8_250n, paidUntil: opened.startedAt + 8n });
    expect((await fetchSession(stack.network.rpc, opened.session, { commitment: "confirmed" })).data.deposited).toBe(8_250n);
    const stranger = await direct.newKey();
    expect(await balanceOf(stranger.address)).toBe(0n);

    await expect(direct.close(opened, stranger)).rejects.toThrow();
    expect(await sessionExists(opened.session)).toBe(true);

    await expect.poll(chainClockReaches(opened.paidUntil), { timeout: 30_000, interval: 250 }).toBe(true);
    // The stack's gate has never heard of this session, and its sweeper serves only sessions that name the facilitator's own
    // rent payer: several sweeps pass at the stack's interval, and nobody closes it.
    await sleep(4_500);
    expect(await sessionExists(opened.session)).toBe(true);

    const signature = await direct.close(opened, stranger);

    expect(await sessionExists(opened.session)).toBe(false);
    expect(await fetchClosedEvent(stack.network.rpc, signature, ONE_READ)).toMatchObject({
      kind: CloseKind.Standard,
      closedBy: stranger.address,
      owed: 8_000n,
      refunded: remainder,
    });
    // The receiver is paid rate x seconds, and the buyer gets the remainder back.
    const changes = await tokenBalanceChanges(stack.network.rpc, signature);
    expect(changes.get(opened.receiverToken)).toBe(8_000n);
    expect(changes.get(opened.refundTo)).toBe(remainder);
    const balances = await lamportBalances(stack.network.rpc, signature);
    const paying = balances.get(opened.rentPayer)!;
    const account = balances.get(opened.session)!;
    const vault = balances.get(opened.vault)!;
    expect(account.pre + vault.pre).toBeGreaterThan(0n);
    expect(account.post + vault.post).toBe(0n);
    expect(paying.post - paying.pre).toBe(account.pre + vault.pre);
    expect(await balanceOf(stranger.address)).toBe(0n);
  }, 60_000);

  it("has the stack's sweeper close a session that names the facilitator's rent payer, once its paid time has passed", async () => {
    // Scenario 26 covers the same through the gate with the gate stopped. This keeps the harness's side of it in one place:
    // the sweeper runs at the stack's interval (2 s), signing as the facilitator's rent payer, which gets the rent back.
    const swept = await directChainWith(stack.keys.rentPayer.signer);
    const buyer = await buyerWith(1_000_000n);
    const rentBefore = await balanceOf(stack.facilitator.rentPayer);

    const opened = await swept.open({ buyer, seconds: 5 });

    expect(opened.rentPayer).toBe(stack.facilitator.rentPayer);
    expect(await sessionExists(opened.session)).toBe(true);
    expect(await balanceOf(stack.facilitator.rentPayer)).toBeLessThan(rentBefore);
    await expect.poll(() => sessionExists(opened.session), { timeout: 30_000, interval: 500 }).toBe(false);
    expect(await balanceOf(stack.facilitator.rentPayer)).toBe(rentBefore);
  }, 60_000);

  it("opens a session that names the gate's receiver authorizer when asked to, still with the harness's rent payer", async () => {
    const buyer = await buyerWith(1_000_000n);
    const gateAuthorizer = stack.keys.receiverAuthorizer.signer.address;

    const opened = await direct.open({ buyer, seconds: 30, receiverAuthorizer: gateAuthorizer });

    const stored = (await fetchSession(stack.network.rpc, opened.session, { commitment: "confirmed" })).data;
    expect(stored.receiverAuthorizer).toBe(gateAuthorizer);
    expect(stored.rentPayer).toBe(rentPayer.address);
    expect(opened.mint).toBe(USDC_DEVNET_MINT);
    await direct.close(opened, buyer.signer);
  });

  it("makes one second mint, of 6 decimals and its own authority, funds an owner in it, and gives the account's rent back", async () => {
    const other = await direct.otherMint();
    expect((await direct.otherMint()).mint).toBe(other.mint);
    expect(other.mint).not.toBe(USDC_DEVNET_MINT);
    const mint = (await fetchMint(stack.network.rpc, other.mint, { commitment: "confirmed" })).data;
    expect(mint.decimals).toBe(6);
    expect(mint.mintAuthority).toEqual(some(other.mint));
    const owner = await direct.newKey();

    const account = await other.fund(owner.address, 50_000n);
    expect(await other.fund(owner.address, 0n)).toBe(account);
    expect((await fetchToken(stack.network.rpc, account, { commitment: "confirmed" })).data.amount).toBe(50_000n);

    await other.reclaim(owner);
    expect((await fetchMaybeToken(stack.network.rpc, account, { commitment: "confirmed" })).exists).toBe(false);
  });

  /** A key with SOL, which the test holds. */
  const fundedKey = async (): Promise<KeyPairSigner> => {
    const key = await newHarnessKey();
    fundSol(stack.network, key.signer.address, 5);
    await waitForNewSlot(stack.network.rpc);
    return key.signer;
  };

  /** A direct chain on the stack's chain and seller whose fee payer the test holds, and whose second mint is `mintKey` when given. */
  const directChainPaidBy = (feePayer: KeyPairSigner, mintKey?: KeyPairSigner): DirectChain =>
    createDirectChain({
      rpc: stack.network.rpc,
      terms: TEST_TERMS,
      seller: { signer: stack.keys.seller.signer, usdcAccount: stack.keys.sellerUsdcAccount },
      feePayer,
      rentPayer: async () => rentPayer,
      readRetry: ONE_READ,
      ...(mintKey === undefined ? {} : { otherMint: async () => mintKey }),
    });

  it("gives the rent of a reclaimed account back to the direct chain's fee payer", async () => {
    const payer = await fundedKey();
    const chain = directChainPaidBy(payer);
    const other = await chain.otherMint();
    const owner = await chain.newKey();
    await other.fund(owner.address, 50_000n);
    const rent = await stack.network.rpc.getMinimumBalanceForRentExemption(165n).send();
    const before = await balanceOf(payer.address);

    await other.reclaim(owner);

    // The fee payer pays the fee of two signatures, its own and the owner's, and gets the account's rent back.
    expect((await balanceOf(payer.address)) - before).toBe(rent - 10_000n);
  });

  it("closes a buyer's USDC account, its balance and its rent going to the fee payer, so that the program finds it gone", async () => {
    const payer = await fundedKey();
    const chain = directChainPaidBy(payer);
    const buyer = await buyerWith(25_000n);
    const before = await balanceOf(payer.address);

    await chain.closeUsdcAccount(buyer);

    expect((await fetchMaybeToken(stack.network.rpc, buyer.usdcAccount, { commitment: "confirmed" })).exists).toBe(false);
    const payerUsdc = await associatedTokenAddress(payer.address, USDC_DEVNET_MINT);
    expect((await fetchToken(stack.network.rpc, payerUsdc, { commitment: "confirmed" })).data.amount).toBe(25_000n);
    // The fee payer's own USDC account costs the rent the buyer's gives back: only the fee of two signatures is spent.
    expect((await balanceOf(payer.address)) - before).toBe(-10_000n);

    // A second call finds nothing to close, and sends nothing.
    await chain.closeUsdcAccount(buyer);
    expect((await balanceOf(payer.address)) - before).toBe(-10_000n);
  });

  it("closes the seller's USDC account for the work it is given, and creates it again though the work fails", async () => {
    const exists = async () => (await fetchMaybeToken(stack.network.rpc, stack.keys.sellerUsdcAccount, { commitment: "confirmed" })).exists;

    const work = direct.whileSellerAccountClosed(async () => {
      expect(await exists()).toBe(false);
      throw new Error("the work failed");
    });

    await expect(work).rejects.toThrow("the work failed");
    expect(await exists()).toBe(true);
  });

  it("finds the second mint an earlier run made, without creating it again, and mints with it", async () => {
    const mintKey = await generateKeyPairSigner();
    const first = await directChainPaidBy(await fundedKey(), mintKey).otherMint();

    // A second chain with the same key, as the devnet target is on every run: creating the account again would fail.
    const second = await directChainPaidBy(await fundedKey(), mintKey).otherMint();

    expect(second.mint).toBe(first.mint);
    const owner = await direct.newKey();
    const account = await second.fund(owner.address, 1_000n);
    expect((await fetchToken(stack.network.rpc, account, { commitment: "confirmed" })).data.amount).toBe(1_000n);
  });

  it("opens a session in the second mint from the buyer's account for it, and closes it paying the seller's account for it", async () => {
    const other = await direct.otherMint();
    const signer = await direct.newKey();
    const account = await other.fund(signer.address, 30_000n);
    const sellerAccount = await other.fund(stack.keys.seller.signer.address, 0n);

    const opened = await direct.open({ buyer: { signer, usdcAccount: account }, seconds: 30, mint: other.mint });

    const stored = (await fetchSession(stack.network.rpc, opened.session, { commitment: "confirmed" })).data;
    expect(stored.mint).toBe(other.mint);
    expect(opened).toMatchObject({ mint: other.mint, receiverToken: sellerAccount, refundTo: account, deposit: 30_000n });
    expect((await fetchToken(stack.network.rpc, opened.vault, { commitment: "confirmed" })).data.amount).toBe(30_000n);
    const signature = await direct.close(opened, signer);
    const closed = await fetchClosedEvent(stack.network.rpc, signature, ONE_READ);
    expect(closed).toBeDefined();
    const due = dueAt(stored, closed!.at);
    const changes = await tokenBalanceChanges(stack.network.rpc, signature, ONE_READ);
    expect(changes.get(sellerAccount)).toBe(due);
    expect(changes.get(account)).toBe(30_000n - due);
  });
});
