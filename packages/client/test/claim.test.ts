import { AccountState, TokenInstruction, identifyTokenInstruction, parseCloseAccountInstruction } from "@solana-program/token";
import { generateKeyPairSigner, type Address, type Instruction, type KeyPairSigner } from "@solana/kit";
import { STINT_PROGRAM_ADDRESS, StintInstruction, identifyStintInstruction, parseClaimInstruction } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET, associatedTokenAddress } from "@lxfoundry/stint-x402";
import { beforeEach, describe, expect, it } from "vitest";
import { DEADLINE_MARGIN_SECONDS, findWaitingSessions, planClaim } from "../src/claim.js";
import { accountsRpc } from "./accounts-rpc.js";
import { sessionAccount, tokenAccount } from "./sessions.js";

/** A session of 30,000 paid until 30, closed at 10: 10,000 due to the seller, 20,000 to the buyer. */
const ENDED_AT = 10n;
const DAY = 86_400n;
const newAddress = async (): Promise<Address> => (await generateKeyPairSigner()).address;

/** What each instruction is: the associated token account program's only one here creates an account. */
const kinds = (instructions: readonly Instruction[]): string[] =>
  instructions.map((instruction) => {
    if (instruction.programAddress === STINT_PROGRAM_ADDRESS) return StintInstruction[identifyStintInstruction(instruction as never)];
    if (instruction.programAddress === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL") return "Create";
    return TokenInstruction[identifyTokenInstruction(instruction as never)];
  });

describe("finding the sessions that wait", () => {
  it("lists the ended sessions that name the wallet as refund owner, receiver or rent payer, each once, and no running one", async () => {
    const wallet = await newAddress();
    const other = async () => ({ authority: await newAddress(), refundOwner: await newAddress() });
    const [refund, receiver, rent, all, running, unrelated] = await Promise.all(Array.from({ length: 6 }, newAddress)) as [Address, Address, Address, Address, Address, Address];
    const rpc = accountsRpc(
      new Map([
        [refund, await sessionAccount({ ...(await other()), refundOwner: wallet, endedAt: ENDED_AT })],
        [receiver, await sessionAccount({ ...(await other()), receiver: wallet, endedAt: ENDED_AT })],
        [rent, await sessionAccount({ ...(await other()), rentPayer: wallet, endedAt: ENDED_AT })],
        [all, await sessionAccount({ authority: wallet, refundOwner: wallet, receiver: wallet, rentPayer: wallet, endedAt: ENDED_AT })],
        [running, await sessionAccount({ ...(await other()), refundOwner: wallet })],
        [unrelated, await sessionAccount({ ...(await other()), endedAt: ENDED_AT })],
      ]),
    );

    expect((await findWaitingSessions(rpc, wallet)).sort()).toEqual([refund, receiver, rent, all].sort());
    expect(await findWaitingSessions(rpc, await newAddress())).toEqual([]);
  });

  it("leaves out the sessions in another token: anyone can open one that names the wallet, and have it pay for a worthless account", async () => {
    const [wallet, mint, usdc, other] = [await newAddress(), await newAddress(), await newAddress(), await newAddress()];
    const ended = { authority: await newAddress(), refundOwner: wallet, endedAt: ENDED_AT };
    const rpc = accountsRpc(new Map([[usdc, await sessionAccount(ended)], [other, await sessionAccount({ ...ended, mint })]]));

    expect(await findWaitingSessions(rpc, wallet)).toEqual([usdc]);
    expect(await findWaitingSessions(rpc, wallet, mint)).toEqual([other]);
  });
});

describe("planning a claim", () => {
  let buyer: KeyPairSigner;
  let seller: KeyPairSigner;
  let session: Address;
  let rentPayer: Address;
  let accounts: Map<Address, { readonly owner: Address; readonly data: Uint8Array }>;
  const ata = (owner: Address) => associatedTokenAddress(owner, USDC_DEVNET.mint);
  const setToken = async (owner: Address, amount = 0n, state = AccountState.Initialized) => void accounts.set(await ata(owner), tokenAccount(owner, amount, state));
  const plan = (options: { payer?: KeyPairSigner; wallet?: Address; now?: bigint; replaceFrozen?: boolean } = {}) => {
    const payer = options.payer ?? buyer;
    return planClaim(accountsRpc(accounts), {
      session,
      payer,
      wallet: options.wallet ?? payer.address,
      now: options.now ?? ENDED_AT + DAY,
      ...(options.replaceFrozen === undefined ? {} : { replaceFrozen: options.replaceFrozen }),
    });
  };

  // The seller has been paid and the buyer's 20,000 wait, its account closed, until a test says otherwise.
  beforeEach(async () => {
    [buyer, seller, session] = [await generateKeyPairSigner(), await generateKeyPairSigner(), await newAddress()];
    accounts = new Map();
    const stored = await sessionAccount({ authority: buyer.address, refundOwner: buyer.address, receiver: seller.address, endedAt: ENDED_AT });
    rentPayer = stored.rentPayer;
    accounts.set(session, stored);
    await setToken(session, 20_000n);
    await setToken(seller.address);
  });

  it("refuses an account that is not a session, and takes an address that only holds lamports for a closed session", async () => {
    accounts.set(session, tokenAccount(buyer.address, 0n, AccountState.Initialized));
    await expect(plan()).rejects.toThrow(`${session} is not a session: it is an account of TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`);

    accounts.set(session, { owner: "11111111111111111111111111111111" as Address, data: new Uint8Array() });
    expect(await plan()).toBeUndefined();
  });

  it("recreates the wallet's closed account and claims, in that order, and says what that pays", async () => {
    const planned = (await plan())!;

    expect(kinds(planned.instructions)).toEqual(["Create", "Claim"]);
    expect(planned.payouts).toEqual({ amount: 0n, returned: 0n, refunded: 20_000n, redirected: 0n, finished: true });
    expect(planned.shares).toEqual([
      { party: "buyer", owner: buyer.address, account: await ata(buyer.address), state: "closed", amount: 20_000n, deadline: ENDED_AT + 30n * DAY },
    ]);
    const { accounts: named } = parseClaimInstruction(planned.instructions[1] as never);
    expect(planned.mint).toBe(USDC_DEVNET.mint);
    expect(named.session.address).toBe(session);
    expect(named.rentPayer.address).toBe(rentPayer);
    expect(named.refundTo.address).toBe(await ata(buyer.address));
    expect(named.receiverToken.address).toBe(await ata(seller.address));
  });

  it("recreates the wallet's account whoever pays the fee", async () => {
    const stranger = await generateKeyPairSigner();
    expect(kinds((await plan({ payer: stranger, wallet: buyer.address }))!.instructions)).toEqual(["Create", "Claim"]);
  });

  it("only claims when the account is usable already", async () => {
    await setToken(buyer.address);
    expect(kinds((await plan())!.instructions)).toEqual(["Claim"]);
  });

  it("recreates nobody else's account: a seller with nothing to collect before the deadline has no claim, and one that has takes the share after it", async () => {
    expect((await plan({ payer: seller }))!.instructions).toEqual([]);

    const late = (await plan({ payer: seller, now: ENDED_AT + 30n * DAY }))!;
    expect(kinds(late.instructions)).toEqual(["Claim"]);
    expect(late.payouts).toMatchObject({ redirected: 20_000n, finished: true });
  });

  it("recreates the closed account of a wallet that is owed nothing only when that lets it take a share past its deadline", async () => {
    accounts.delete(await ata(seller.address));
    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect((await plan({ payer: seller, now: ENDED_AT + 365n * DAY - 1n }))!.instructions).toEqual([]);

    // Neither account is usable, so nobody could claim: this frees the rent of the session, and pays the seller.
    const stranger = await generateKeyPairSigner();
    const late = (await plan({ payer: stranger, wallet: seller.address, now: ENDED_AT + 365n * DAY }))!;
    expect(kinds(late.instructions)).toEqual(["Create", "Claim"]);
    expect(late.payouts).toMatchObject({ redirected: 20_000n, finished: true });
  });

  it("recreates the buyer's closed account too when that lets it take the seller's share past its deadline", async () => {
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address, receiver: seller.address, endedAt: ENDED_AT, receiverWaiting: 20_000n }));
    await setToken(seller.address, 0n, AccountState.Frozen);
    const late = (await plan({ now: ENDED_AT + 365n * DAY }))!;
    expect(kinds(late.instructions)).toEqual(["Create", "Claim"]);
    expect(late.payouts).toMatchObject({ returned: 20_000n, finished: true });
  });

  it("names the account of a party that is owed nothing too: past the deadline, it can be what blocks the other's share", async () => {
    accounts.delete(await ata(seller.address));
    await setToken(buyer.address, 7n, AccountState.Frozen);
    expect(await plan({ now: ENDED_AT + 366n * DAY })).toMatchObject({
      instructions: [],
      shares: [{ party: "buyer" }],
      accounts: {
        buyer: { owner: buyer.address, account: await ata(buyer.address), state: "frozen" },
        seller: { owner: seller.address, account: await ata(seller.address), state: "closed" },
      },
    });
  });

  it("never plans a claim that would pay the wallet's own share to the other party", async () => {
    await setToken(buyer.address, 7n, AccountState.Frozen);
    const now = ENDED_AT + 365n * DAY;
    expect(await plan({ now: now - DAY })).toMatchObject({ forfeits: undefined, instructions: [] });
    expect(await plan({ now })).toMatchObject({ forfeits: "buyer", instructions: [], payouts: { redirected: 20_000n } });
    expect(await plan({ now, replaceFrozen: true })).toMatchObject({ forfeits: "buyer", instructions: [], notReplaced: expect.stringContaining("holds 7") });

    // Whoever pays.
    expect(await plan({ payer: await generateKeyPairSigner(), wallet: buyer.address, now })).toMatchObject({ forfeits: "buyer", instructions: [] });

    // The seller is not the one who would lose it.
    expect(kinds((await plan({ payer: seller, now }))!.instructions)).toEqual(["Claim"]);

    // Empty, the account can be replaced, and the buyer is paid after all.
    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect(await plan({ now, replaceFrozen: true })).toMatchObject({ forfeits: undefined, payouts: { refunded: 20_000n, redirected: 0n } });
  });

  it("plans no claim that could land past the wallet's deadline, though it would only pay the other party's share now", async () => {
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address, receiver: seller.address, endedAt: ENDED_AT, receiverWaiting: 10_000n }));
    await setToken(session, 30_000n);
    await setToken(buyer.address, 7n, AccountState.Frozen);
    const margin = ENDED_AT + 365n * DAY - DEADLINE_MARGIN_SECONDS;
    expect(DEADLINE_MARGIN_SECONDS).toBeGreaterThanOrEqual(150n); // a transaction stays valid for over a minute

    const early = (await plan({ now: margin - 1n }))!;
    expect(early).toMatchObject({ forfeits: undefined, payouts: { amount: 10_000n, redirected: 0n } });
    expect(kinds(early.instructions)).toEqual(["Claim"]);
    expect(await plan({ now: margin })).toMatchObject({ forfeits: "buyer", instructions: [] });

    // With the account replaced in the claim's transaction, there is no deadline to miss.
    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect(kinds((await plan({ now: margin, replaceFrozen: true }))!.instructions)).toEqual(["CloseAccount", "Create", "Claim"]);
  });

  it("never gives up the seller's own share either", async () => {
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address, receiver: seller.address, endedAt: ENDED_AT, receiverWaiting: 20_000n }));
    await setToken(seller.address, 7n, AccountState.Frozen);
    await setToken(buyer.address);
    expect(await plan({ payer: seller, now: ENDED_AT + 365n * DAY })).toMatchObject({ forfeits: "seller", instructions: [], payouts: { returned: 20_000n } });
  });

  it("never gives up the payer's share either, whatever wallet it names: creating the other party's account would be enough", async () => {
    accounts.delete(await ata(seller.address));
    await setToken(buyer.address, 7n, AccountState.Frozen);
    const late = { wallet: seller.address, now: ENDED_AT + 366n * DAY };
    expect(await plan(late)).toMatchObject({ forfeits: "buyer", instructions: [] });
    const stranger = await generateKeyPairSigner();
    expect(kinds((await plan({ ...late, payer: stranger }))!.instructions)).toEqual(["Create", "Claim"]);

    // With both shares waiting and the vault frozen, the seller's account alone would be created: after the thaw, it could be paid both.
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address, receiver: seller.address, endedAt: ENDED_AT, receiverWaiting: 10_000n }));
    await setToken(session, 30_000n, AccountState.Frozen);
    expect(await plan(late)).toMatchObject({ forfeits: "buyer", instructions: [] });
    expect(kinds((await plan({ ...late, payer: stranger }))!.instructions)).toEqual(["Create"]);
    // Before the deadline, the buyer may pay for the seller's claim: it loses nothing by it.
    expect(kinds((await plan({ ...late, now: ENDED_AT + DAY }))!.instructions)).toEqual(["Create"]);
  });

  it("gives no share to the other party for a wallet that has no part in the session: it may have meant to name its owner", async () => {
    const stranger = await generateKeyPairSigner();
    const late = { payer: stranger, now: ENDED_AT + 30n * DAY };
    expect(await plan(late)).toMatchObject({ forfeits: "buyer", instructions: [], payouts: { redirected: 20_000n } });
    expect(await plan({ ...late, wallet: buyer.address })).toMatchObject({ forfeits: undefined, payouts: { refunded: 20_000n, redirected: 0n } });

    // The rent payer has its rent to recover, and the seller is the one paid.
    expect(kinds((await plan({ ...late, wallet: rentPayer }))!.instructions)).toEqual(["Claim"]);
    expect(kinds((await plan({ ...late, wallet: seller.address }))!.instructions)).toEqual(["Claim"]);

    // Anyone may pay each party its own.
    await setToken(buyer.address);
    expect(kinds((await plan(late))!.instructions)).toEqual(["Claim"]);
  });

  it("gives the remainder of a session that ran to its end no deadline but its end", async () => {
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address, receiver: seller.address, endedAt: 30n }));
    await setToken(session, 500n);
    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect(await plan({ now: 31n })).toMatchObject({ shares: [{ amount: 500n, deadline: 30n }], payouts: { redirected: 500n } });
  });

  it("claims nothing while the wallet's account is frozen, and says until when the share waits for it", async () => {
    await setToken(buyer.address, 0n, AccountState.Frozen);
    const planned = (await plan())!;
    expect(planned.instructions).toEqual([]);
    expect(planned.notReplaced).toMatch(/it is empty, so --replace-frozen can/);
    expect(planned.shares).toMatchObject([{ state: "frozen", deadline: ENDED_AT + 365n * DAY }]);
  });

  it("replaces the wallet's empty frozen account when asked to, in the claim's own transaction", async () => {
    await setToken(buyer.address, 0n, AccountState.Frozen);
    const planned = (await plan({ replaceFrozen: true }))!;
    expect(kinds(planned.instructions)).toEqual(["CloseAccount", "Create", "Claim"]);
    expect(parseCloseAccountInstruction(planned.instructions[0] as never).accounts.destination.address).toBe(buyer.address);
    expect(planned.payouts).toMatchObject({ refunded: 20_000n, finished: true });
  });

  it("does not replace a frozen account that holds tokens, or that another wallet owns, and says why", async () => {
    await setToken(buyer.address, 7n, AccountState.Frozen);
    expect(await plan({ replaceFrozen: true })).toMatchObject({ instructions: [], notReplaced: expect.stringContaining("holds 7 base units") });

    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect(await plan({ payer: seller, wallet: buyer.address, replaceFrozen: true })).toMatchObject({
      instructions: [],
      notReplaced: expect.stringContaining("only its owner can close it"),
    });
  });

  it("does not replace an account that has a close authority: SPL Token lets only that one close it", async () => {
    const authority = await newAddress();
    accounts.set(await ata(buyer.address), tokenAccount(buyer.address, 0n, AccountState.Frozen, authority));
    expect(await plan({ replaceFrozen: true })).toMatchObject({ instructions: [], notReplaced: `only its close authority, ${authority}, can close it` });
  });

  it("says that replaceFrozen has nothing to do for a wallet that is owed nothing", async () => {
    await setToken(seller.address, 0n, AccountState.Frozen);
    expect(await plan({ payer: seller, replaceFrozen: true })).toMatchObject({ instructions: [], notReplaced: "nothing waits for it in this session" });
    expect((await plan({ payer: seller }))!.notReplaced).toBeUndefined();
  });

  it("does not touch an account that is fine because replaceFrozen is given", async () => {
    await setToken(buyer.address, 7n);
    expect(kinds((await plan({ replaceFrozen: true }))!.instructions)).toEqual(["Claim"]);
  });

  it("claims nothing while the vault is frozen, but makes the wallet's account usable, so that its deadline no longer counts", async () => {
    await setToken(session, 20_000n, AccountState.Frozen);
    const recreated = (await plan())!;
    expect(recreated).toMatchObject({ vaultFrozen: true, payouts: { refunded: 0n, finished: false } });
    expect(kinds(recreated.instructions)).toEqual(["Create"]);

    await setToken(buyer.address, 0n, AccountState.Frozen);
    expect((await plan())!.instructions).toEqual([]);
    expect(kinds((await plan({ replaceFrozen: true }))!.instructions)).toEqual(["CloseAccount", "Create"]);

    await setToken(buyer.address);
    expect((await plan({ now: ENDED_AT + 400n * DAY }))!.instructions).toEqual([]);
    expect((await plan({ payer: seller }))!.instructions).toEqual([]);
  });

  it("has no plan for a session that is running or gone", async () => {
    accounts.set(session, await sessionAccount({ authority: buyer.address, refundOwner: buyer.address }));
    expect(await plan()).toBeUndefined();
    accounts.delete(session);
    expect(await plan()).toBeUndefined();
  });
});
