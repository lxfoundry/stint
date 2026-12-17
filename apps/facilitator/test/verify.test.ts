import {
  AccountState,
  TOKEN_PROGRAM_ADDRESS,
  getTokenEncoder,
  getTokenSize,
  getTransferCheckedInstruction,
} from "@solana-program/token";
import {
  createNoopSigner,
  generateKeyPairSigner,
  getBase58Decoder,
  getBase64Decoder,
  none,
  type Address,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import { STINT_PROGRAM_ADDRESS, findSessionPda, getSessionEncoder, getSessionSize } from "@lxfoundry/stint-program-client";
import {
  associatedTokenAddress,
  buildCloseTransaction,
  buildOpenOffer,
  buildOpenTransaction,
  buildCloseRequirements,
  buildTopUpOffer,
  buildTopUpTransaction,
  inspectTransaction,
  type ElapsedRequirements,
} from "@lxfoundry/stint-x402";
import { beforeAll, describe, expect, it } from "vitest";
import { verifyPayment, type FacilitatorContext } from "../src/verify.js";

const NETWORK = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";
const MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" as Address;

/** What the fake node answers; the unset parts are the happy path. */
interface Node {
  accounts: Map<string, { owner: Address; data: Uint8Array }>;
  blockhashValid: boolean;
  simulation: { err: unknown; logs?: string[]; innerInstructions?: unknown[] };
  simulated: number;
}

/** Only the methods `verifyPayment` calls, each answering from `node`. */
function fakeRpc(node: Node): Rpc<SolanaRpcApi> {
  const call = (answer: () => unknown) => ({ send: async () => answer() });
  const rpc = {
    getAccountInfo: (target: string) =>
      call(() => {
        const account = node.accounts.get(target);
        if (!account) return { value: null };
        return {
          value: {
            data: [getBase64Decoder().decode(account.data), "base64"],
            executable: false,
            lamports: 1_000_000n,
            owner: account.owner,
            space: BigInt(account.data.length),
          },
        };
      }),
    getMinimumBalanceForRentExemption: (space: bigint) => call(() => (space === BigInt(getSessionSize()) ? 2_000_000n : 2_039_280n)),
    isBlockhashValid: () => call(() => ({ value: node.blockhashValid })),
    simulateTransaction: () =>
      call(() => {
        node.simulated++;
        return { value: { logs: [], innerInstructions: [], ...node.simulation } };
      }),
  };
  return rpc as unknown as Rpc<SolanaRpcApi>;
}

function tokenAccount(owner: Address, state = AccountState.Initialized): { owner: Address; data: Uint8Array } {
  const data = getTokenEncoder().encode({
    mint: MINT,
    owner,
    amount: 0n,
    delegate: none(),
    state,
    isNative: none(),
    delegatedAmount: 0n,
    closeAuthority: none(),
  });
  expect(data.length).toBe(getTokenSize());
  return { owner: TOKEN_PROGRAM_ADDRESS, data: Uint8Array.from(data) };
}

describe("verifyPayment (spec §5.4)", () => {
  let buyer: KeyPairSigner;
  let feePayer: Address;
  let rentPayer: KeyPairSigner;
  let authorizer: KeyPairSigner;
  let offer: ElapsedRequirements;
  let node: Node;
  let ctx: FacilitatorContext;

  const payload = (accepted: unknown, body: unknown) => ({ x402Version: 2, accepted, payload: body });
  const openPayload = async (requirements: ElapsedRequirements = offer) => {
    const built = await buildOpenTransaction({ requirements, authority: buyer, decimals: 6 });
    return payload(requirements, { type: "open", transaction: built.transaction, session: built.session });
  };

  beforeAll(async () => {
    buyer = await generateKeyPairSigner();
    rentPayer = await generateKeyPairSigner();
    feePayer = (await generateKeyPairSigner()).address;
    const seller = (await generateKeyPairSigner()).address;
    authorizer = await generateKeyPairSigner();
    const receiverAuthorizer = authorizer.address;
    offer = buildOpenOffer({
      network: NETWORK,
      asset: MINT,
      payTo: seller,
      receiverAuthorizer,
      terms: { rate: 1_000n, minSeconds: 5, maxSeconds: 120 },
      seconds: 30,
      facilitator: { feePayer, rentPayer: rentPayer.address, programId: STINT_PROGRAM_ADDRESS, closeUrl: "http://127.0.0.1:4021/close" },
      lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_234n },
      maxTimeoutSeconds: 60,
      idleCloseSeconds: 10,
      closeOnOutage: true,
    });
  });

  // The seller's token account exists, the blockhash is valid and the simulation succeeds, until a test says otherwise.
  const resetNode = async () => {
    node = { accounts: new Map(), blockhashValid: true, simulation: { err: null }, simulated: 0 };
    node.accounts.set(await associatedTokenAddress(offer.payTo as Address, MINT), tokenAccount(offer.payTo as Address));
    ctx = {
      rpc: fakeRpc(node),
      network: NETWORK,
      keys: { feePayer, rentPayer: rentPayer.address },
      rentPayer,
      kora: undefined as never,
      confirmTimeoutMs: 1_000,
    };
  };

  describe("an open", () => {
    it("accepts a transaction that passes every check and simulates", async () => {
      await resetNode();
      const built = await openPayload();
      const verified = await verifyPayment(ctx, built, offer);
      expect(verified).toMatchObject({ ok: true, type: "open", payer: buyer.address });
      expect(node.simulated).toBe(1);
    });

    it("refuses a payload that is not an object, and a wrong x402 version", async () => {
      await resetNode();
      expect(await verifyPayment(ctx, "nope", offer)).toMatchObject({ ok: false, reason: "invalid_payload" });
      expect(await verifyPayment(ctx, { ...(await openPayload()), x402Version: 1 }, offer)).toMatchObject({
        ok: false,
        reason: "invalid_x402_version",
      });
    });

    it("refuses requirements that are not elapsed requirements", async () => {
      await resetNode();
      expect(await verifyPayment(ctx, await openPayload(), { scheme: "exact" })).toMatchObject({
        ok: false,
        reason: "invalid_payment_requirements",
      });
    });

    it("refuses requirements naming another network, program or fee payer, or rent payer", async () => {
      await resetNode();
      const built = await openPayload();
      const other = (await generateKeyPairSigner()).address;
      // Each variant is echoed as `accepted`, so only the comparison with the facilitator's own keys can refuse it.
      const variants: ElapsedRequirements[] = [
        { ...offer, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" },
        { ...offer, extra: { ...offer.extra, programId: other } },
        { ...offer, extra: { ...offer.extra, feePayer: other } },
        { ...offer, extra: { ...offer.extra, rentPayer: other } },
      ];
      for (const requirements of variants) {
        const verified = await verifyPayment(ctx, { ...built, accepted: requirements }, requirements);
        expect(verified).toMatchObject({ ok: false, reason: "invalid_payment_requirements" });
        expect(verified.ok ? "" : verified.message).toContain("another network, program or facilitator");
      }
      expect(node.simulated).toBe(0);
    });

    it("refuses requirements with a malformed address as invalid, without throwing", async () => {
      await resetNode();
      const built = await openPayload();
      // Echoed as `accepted` too, so that the read of the requirements is the only thing that can refuse them.
      for (const requirements of [{ ...offer, asset: "0OIl" }, { ...offer, extra: { ...offer.extra, session: "0OIl" } }]) {
        const verified = await verifyPayment(ctx, { ...built, accepted: requirements }, requirements);
        expect(verified).toMatchObject({ ok: false, reason: "invalid_payment_requirements", message: "not elapsed requirements" });
      }
      expect(node.simulated).toBe(0);
    });

    it("refuses an accepted entry that differs from the issued requirements", async () => {
      await resetNode();
      const built = await openPayload();
      const echoed = { ...built, accepted: { ...offer, amount: "1" } };
      expect(await verifyPayment(ctx, echoed, offer)).toMatchObject({ ok: false, reason: "invalid_payment_requirements" });
    });

    it("refuses a payload whose type does not match the action", async () => {
      await resetNode();
      const built = await openPayload();
      const wrongType = { ...built, payload: { ...(built.payload as object), type: "close" } };
      expect(await verifyPayment(ctx, wrongType, offer)).toMatchObject({ ok: false, reason: "invalid_payload" });
    });

    it("refuses a transaction that cannot be decoded", async () => {
      await resetNode();
      expect(await verifyPayment(ctx, payload(offer, { type: "open", transaction: "AQ==", session: buyer.address }), offer)).toMatchObject({
        ok: false,
        reason: "invalid_payload",
      });
    });

    it("refuses a deposit that is not the offered amount", async () => {
      await resetNode();
      const lower = { ...offer, amount: "29999" };
      const built = await buildOpenTransaction({ requirements: lower, authority: buyer, decimals: 6 });
      expect(await verifyPayment(ctx, payload(offer, { type: "open", transaction: built.transaction, session: built.session }), offer)).toMatchObject({
        ok: false,
        reason: "invalid_amount",
      });
    });

    it("refuses a payTo that has no token account for the asset", async () => {
      await resetNode();
      node.accounts.clear();
      expect(await verifyPayment(ctx, await openPayload(), offer)).toMatchObject({ ok: false, reason: "invalid_terms" });
      expect(node.simulated).toBe(0);
    });

    it("refuses a payTo whose token account is frozen: its share of the session would wait, and the rent with it", async () => {
      await resetNode();
      const payTo = offer.payTo as Address;
      node.accounts.set(await associatedTokenAddress(payTo, MINT), tokenAccount(payTo, AccountState.Frozen));
      expect(await verifyPayment(ctx, await openPayload(), offer)).toMatchObject({
        ok: false,
        reason: "invalid_terms",
        message: "payTo's token account for the asset is frozen",
      });
      expect(node.simulated).toBe(0);
    });

    it("refuses an expired blockhash without simulating", async () => {
      await resetNode();
      node.blockhashValid = false;
      expect(await verifyPayment(ctx, await openPayload(), offer)).toMatchObject({ ok: false, reason: "blockhash_expired" });
      expect(node.simulated).toBe(0);
    });

    it("refuses a transaction whose simulation fails, with the node's error", async () => {
      await resetNode();
      node.simulation = { err: { InstructionError: [2, { Custom: 6000 }] }, logs: ["Program log: failed"] };
      const verified = await verifyPayment(ctx, await openPayload(), offer);
      expect(verified).toMatchObject({ ok: false, reason: "simulation_failed" });
      expect(verified.ok ? "" : verified.message).toContain("6000");
    });

    it("answers already_processed, which is not final, when the simulation reports this very message processed", async () => {
      await resetNode();
      node.simulation = { err: "AlreadyProcessed" };
      expect(await verifyPayment(ctx, await openPayload(), offer)).toMatchObject({ ok: false, reason: "already_processed" });
    });
  });

  describe("an open funded from an allowance (spec §10.2)", () => {
    /** The open's payload, and the inner instructions a node would report for its pull moving `moved` into the vault. */
    async function allowanceOpen(moved: bigint) {
      const owner = (await generateKeyPairSigner()).address;
      const built = await buildOpenTransaction({ requirements: offer, authority: buyer, decimals: 6, funding: { kind: "allowance", owner, nonce: 0n } });
      const tx = inspectTransaction(built.transaction)!;
      // Pull accounts: subscription authority 1, owner's account 2, vault 3.
      const [authority, source, vault] = [1, 2, 3].map((at) => tx.instructions[1]!.accounts![at]!.address) as [Address, Address, Address];
      const index = (key: Address) => tx.accounts.indexOf(key);
      const transfer = getTransferCheckedInstruction({
        source,
        mint: MINT,
        destination: vault,
        authority: createNoopSigner(authority),
        amount: moved,
        decimals: 6,
      });
      const inner = [
        {
          index: 1,
          instructions: [
            {
              programIdIndex: index(TOKEN_PROGRAM_ADDRESS),
              accounts: [index(source), index(MINT), index(vault), index(authority)],
              data: getBase58Decoder().decode(transfer.data),
            },
          ],
        },
      ];
      return { body: payload(offer, { type: "open", transaction: built.transaction, session: built.session }), inner, vault };
    }

    it("accepts it when the simulated pull moves exactly the amount into the vault", async () => {
      await resetNode();
      const { body, inner } = await allowanceOpen(30_000n);
      node.simulation = { err: null, innerInstructions: inner };
      expect(await verifyPayment(ctx, body, offer)).toMatchObject({ ok: true, type: "open", payer: buyer.address });
    });

    it("refuses it when the simulation moves another amount into the vault", async () => {
      await resetNode();
      const { body, inner } = await allowanceOpen(29_999n);
      node.simulation = { err: null, innerInstructions: inner };
      expect(await verifyPayment(ctx, body, offer)).toMatchObject({ ok: false, reason: "invalid_amount" });
    });

    it("refuses it, without throwing, when what the vault receives cannot be told", async () => {
      await resetNode();
      const { body, vault } = await allowanceOpen(30_000n);
      const minting = [
        {
          index: 1,
          instructions: [
            { program: "spl-token", programId: TOKEN_PROGRAM_ADDRESS, parsed: { type: "mintTo", info: { mint: MINT, account: vault, mintAuthority: buyer.address, amount: "1" } } },
          ],
        },
      ];
      node.simulation = { err: null, innerInstructions: minting };
      expect(await verifyPayment(ctx, body, offer)).toMatchObject({ ok: false, reason: "invalid_amount", message: expect.stringMatching(/cannot be told/) });
    });

    it("names an allowance that is used up for the period", async () => {
      await resetNode();
      const { body } = await allowanceOpen(30_000n);
      node.simulation = {
        err: { InstructionError: [1n, { Custom: 400n }] },
        logs: ["Program De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44 failed: custom program error: 0x190"],
      };
      const verified = await verifyPayment(ctx, body, offer);
      expect(verified).toMatchObject({ ok: false, reason: "simulation_failed" });
      expect((verified as { message: string }).message).toMatch(/allowance for this period is used up/);
    });
  });

  describe("a close", () => {
    let closeRequirements: ElapsedRequirements;
    let session: Address;
    let closer: KeyPairSigner;

    const storedSession = (overrides: { rate?: bigint; endedAt?: bigint } = {}) => ({
      owner: STINT_PROGRAM_ADDRESS,
      data: Uint8Array.from(
        getSessionEncoder().encode({
          version: 2,
          bump: 255,
          authority: buyer.address,
          seed: 1n,
          mint: MINT,
          receiver: offer.payTo as Address,
          receiverAuthorizer: authorizer.address,
          refundOwner: buyer.address,
          rentPayer: rentPayer.address,
          rate: overrides.rate ?? 1_000n,
          minSeconds: 5,
          maxSeconds: 120,
          startedAt: 1_800_000_000n,
          deposited: 30_000n,
          claimed: 0n,
          endedAt: overrides.endedAt ?? 0n,
          receiverWaiting: 0n,
          closedClaimSeconds: 2_592_000,
          frozenClaimSeconds: 31_536_000,
        }),
      ),
    });

    const closePayload = async (signedBy: KeyPairSigner = closer) => {
      const wire = await buildCloseTransaction({
        session,
        stored: { mint: MINT, receiver: offer.payTo as Address, refundOwner: buyer.address, rentPayer: rentPayer.address },
        closer: signedBy,
        feePayer,
        lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 100n },
      });
      return payload(closeRequirements, { type: "close", transaction: wire });
    };

    beforeAll(async () => {
      session = (await generateKeyPairSigner()).address;
      closeRequirements = buildCloseRequirements({
        network: NETWORK,
        asset: MINT,
        payTo: offer.payTo as Address,
        receiverAuthorizer: offer.extra.receiverAuthorizer as Address,
        terms: { rate: 1_000n, minSeconds: 5, maxSeconds: 120 },
        facilitator: { feePayer, rentPayer: rentPayer.address, programId: STINT_PROGRAM_ADDRESS, closeUrl: "http://127.0.0.1:4021/close" },
        lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 100n },
        maxTimeoutSeconds: 60,
        idleCloseSeconds: 10,
        closeOnOutage: true,
        session,
      });
      closer = authorizer;
    });

    it("refuses a session that does not exist", async () => {
      await resetNode();
      expect(await verifyPayment(ctx, await closePayload(), closeRequirements)).toMatchObject({ ok: false, reason: "unknown_session" });
    });

    it("refuses a session that a close has ended, as one that does not exist, though its account stays while a share waits", async () => {
      await resetNode();
      node.accounts.set(session, storedSession({ endedAt: 1_800_000_008n }));
      expect(await verifyPayment(ctx, await closePayload(), closeRequirements)).toMatchObject({ ok: false, reason: "unknown_session" });
      expect(node.simulated).toBe(0);
    });

    it("refuses a session whose terms differ from the requirements", async () => {
      await resetNode();
      node.accounts.set(session, storedSession({ rate: 999n }));
      expect(await verifyPayment(ctx, await closePayload(), closeRequirements)).toMatchObject({ ok: false, reason: "invalid_terms" });
      expect(node.simulated).toBe(0);
    });

    it("accepts a close signed by the session's receiver authorizer, and simulates it", async () => {
      await resetNode();
      node.accounts.set(session, storedSession());
      expect(await verifyPayment(ctx, await closePayload(), closeRequirements)).toMatchObject({
        ok: true,
        type: "close",
        payer: buyer.address,
        session,
      });
      expect(node.simulated).toBe(1);
    });

    it("refuses a close that names a closer other than the session's receiver authorizer", async () => {
      await resetNode();
      node.accounts.set(session, storedSession());
      const verified = await verifyPayment(ctx, await closePayload(await generateKeyPairSigner()), closeRequirements);
      expect(verified).toMatchObject({ ok: false, reason: "invalid_payload", message: "the closer is not the expected one" });
      expect(node.simulated).toBe(0);
    });
  });

  describe("a top-up", () => {
    let session: Address;
    let topUpOffer: ElapsedRequirements;
    /** The session opened at 1,800,000,000 with 30,000 at 1,000 per second: paid until 1,800,000,030. */
    const STARTED_AT = 1_800_000_000n;

    const storedSession = (overrides: { rate?: bigint; deposited?: bigint; refundOwner?: Address; endedAt?: bigint } = {}) => ({
      owner: STINT_PROGRAM_ADDRESS,
      data: Uint8Array.from(
        getSessionEncoder().encode({
          version: 2,
          bump: 255,
          authority: buyer.address,
          seed: 1n,
          mint: MINT,
          receiver: offer.payTo as Address,
          receiverAuthorizer: authorizer.address,
          refundOwner: overrides.refundOwner ?? buyer.address,
          rentPayer: rentPayer.address,
          rate: overrides.rate ?? 1_000n,
          minSeconds: 5,
          maxSeconds: 120,
          startedAt: STARTED_AT,
          deposited: overrides.deposited ?? 30_000n,
          claimed: 0n,
          endedAt: overrides.endedAt ?? 0n,
          receiverWaiting: 0n,
          closedClaimSeconds: 2_592_000,
          frozenClaimSeconds: 31_536_000,
        }),
      ),
    });

    const topUpPayload = async (signedBy: KeyPairSigner = buyer, requirements: ElapsedRequirements = topUpOffer) => {
      const transaction = await buildTopUpTransaction({ requirements, authority: signedBy, decimals: 6 });
      return payload(requirements, { type: "topUp", transaction });
    };

    /** The facilitator's clock at `seconds` after the session's start. */
    const at = (seconds: number) => {
      ctx = { ...ctx, clock: () => (Number(STARTED_AT) + seconds) * 1000 };
    };

    /** A node holding the session, with the facilitator's clock 5 s into it: 25 s before the end of its paid time. */
    const withSession = async (overrides: { rate?: bigint; deposited?: bigint; refundOwner?: Address; endedAt?: bigint } = {}) => {
      await resetNode();
      node.accounts.set(session, storedSession(overrides));
      at(5);
    };

    beforeAll(async () => {
      [session] = await findSessionPda(buyer.address, 1n);
      topUpOffer = buildTopUpOffer({
        network: NETWORK,
        asset: MINT,
        payTo: offer.payTo as Address,
        receiverAuthorizer: authorizer.address,
        terms: { rate: 1_000n, minSeconds: 5, maxSeconds: 120 },
        seconds: 12,
        facilitator: { feePayer, rentPayer: rentPayer.address, programId: STINT_PROGRAM_ADDRESS, closeUrl: "http://127.0.0.1:4021/close" },
        lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_234n },
        maxTimeoutSeconds: 60,
        idleCloseSeconds: 10,
        closeOnOutage: true,
        session,
      });
    });

    it("accepts a top-up that passes every check and simulates, with the session's authority as the payer", async () => {
      await withSession();
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: true, type: "topUp", payer: buyer.address, session });
      expect(node.simulated).toBe(1);
    });

    it("refuses a session that does not exist", async () => {
      await resetNode();
      at(5);
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: false, reason: "unknown_session" });
      expect(node.simulated).toBe(0);
    });

    it("refuses a session that a close has ended, as one that does not exist", async () => {
      await withSession({ endedAt: 1_800_000_004n });
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: false, reason: "unknown_session" });
      expect(node.simulated).toBe(0);
    });

    it("refuses a session whose terms differ from the offer", async () => {
      await withSession({ rate: 999n, deposited: 29_970n });
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: false, reason: "invalid_terms" });
      expect(node.simulated).toBe(0);
    });

    it.each([21, 30, 35])("refuses a top-up %s s into a session paid for 30 s: within 10 s of its end, or after it", async (seconds) => {
      await withSession();
      at(seconds);
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: false, reason: "session_expired" });
      expect(node.simulated).toBe(0);
    });

    it("accepts a top-up exactly 10 s before the end of the paid time", async () => {
      await withSession();
      at(20);
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: true, type: "topUp" });
    });

    it("refuses a top-up 1 ms less than 10 s before the end: the margin is not rounded to whole seconds", async () => {
      await withSession();
      ctx = { ...ctx, clock: () => Number(STARTED_AT + 20n) * 1000 + 1 };
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: false, reason: "session_expired" });
      expect(node.simulated).toBe(0);
    });

    it("refuses as unknown_session a top-up the program refuses because a close ended the session since it was read", async () => {
      await withSession();
      // 6010 is the program's SessionEnded.
      node.simulation = { err: { InstructionError: [1n, { Custom: 6010n }] }, logs: ["Program log: AnchorError: SessionEnded"] };
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: false, reason: "unknown_session" });
    });

    it("refuses as session_expired a top-up the program refuses because the session has run out on the chain's clock", async () => {
      await withSession();
      // Instruction 1 is `top_up`; 6003 is the program's SessionExpired. Kit's RPC returns both numbers as bigints.
      node.simulation = { err: { InstructionError: [1n, { Custom: 6003n }] }, logs: ["Program log: AnchorError: SessionExpired"] };
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: false, reason: "session_expired" });
    });

    it("refuses as simulation_failed the same error code raised by another program of the transaction", async () => {
      await withSession();
      // Instruction 0 is the token transfer.
      node.simulation = { err: { InstructionError: [0n, { Custom: 6003n }] } };
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: false, reason: "simulation_failed" });
    });

    it("accepts a top-up that takes the session to maxSeconds exactly", async () => {
      // Paid for 108 s of 120: 12 s more makes 120.
      await withSession({ deposited: 108_000n });
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: true, type: "topUp" });
    });

    it.each([
      ["simulates", (): void => {}, 1],
      ["fails its simulation", (): void => void (node.simulation = { err: { InstructionError: [0n, { Custom: 1n }] } }), 1],
      ["is refused by the program as expired", (): void => void (node.simulation = { err: { InstructionError: [1n, { Custom: 6003n }] } }), 1],
      ["has an expired blockhash", (): void => void (node.blockhashValid = false), 0],
    ] as const)("refuses as invalid_amount a top-up that would take the session past maxSeconds and %s", async (_, change, simulations) => {
      // Paid for 110 s of 120: 12 s more would make 122.
      await withSession({ deposited: 110_000n });
      change();
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: false, reason: "invalid_amount" });
      expect(node.simulated).toBe(simulations);
    });

    it("answers already_processed, not invalid_amount, for a top-up past maxSeconds whose simulation reports this very message processed", async () => {
      // The top-up landed, and the facilitator holds no record of it: its 12 s are already in the 110 s of 120 read now.
      await withSession({ deposited: 110_000n });
      node.simulation = { err: "AlreadyProcessed" };
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: false, reason: "already_processed" });
    });

    it("refuses a top-up signed by a key other than the session's authority", async () => {
      await withSession();
      expect(await verifyPayment(ctx, await topUpPayload(await generateKeyPairSigner()), topUpOffer)).toMatchObject({
        ok: false,
        reason: "invalid_payload",
      });
      expect(node.simulated).toBe(0);
    });

    it("refuses a top-up payload against an open's requirements, and an open payload against a top-up's", async () => {
      await withSession();
      expect(await verifyPayment(ctx, { ...(await topUpPayload()), accepted: offer }, offer)).toMatchObject({ ok: false, reason: "invalid_payload" });
      expect(await verifyPayment(ctx, { ...(await openPayload()), accepted: topUpOffer }, topUpOffer)).toMatchObject({
        ok: false,
        reason: "invalid_payload",
      });
    });

    it("refuses a simulation in which the rent payer funds anything", async () => {
      await withSession();
      node.simulation = {
        err: null,
        innerInstructions: [
          {
            index: 1,
            instructions: [
              {
                programId: "11111111111111111111111111111111",
                parsed: { type: "transfer", info: { source: rentPayer.address, destination: session, lamports: 1 } },
              },
            ],
          },
        ],
      };
      expect(await verifyPayment(ctx, await topUpPayload(), topUpOffer)).toMatchObject({ ok: false, reason: "payer_misuse" });
    });

    describe("funded from an allowance (spec §10.2)", () => {
      /** The top-up's payload, and the inner instructions a node would report for its pull moving `moved` into the vault. */
      async function allowanceTopUp(moved: bigint) {
        const owner = (await generateKeyPairSigner()).address;
        const transaction = await buildTopUpTransaction({
          requirements: topUpOffer,
          authority: buyer,
          decimals: 6,
          funding: { kind: "allowance", owner, nonce: 0n },
        });
        const tx = inspectTransaction(transaction)!;
        // The pull is the first instruction. Its accounts: subscription authority 1, owner's account 2, vault 3.
        const [authority, source, vault] = [1, 2, 3].map((at) => tx.instructions[0]!.accounts![at]!.address) as [Address, Address, Address];
        const index = (key: Address) => tx.accounts.indexOf(key);
        const transfer = getTransferCheckedInstruction({
          source,
          mint: MINT,
          destination: vault,
          authority: createNoopSigner(authority),
          amount: moved,
          decimals: 6,
        });
        const inner = [
          {
            index: 0,
            instructions: [
              {
                programIdIndex: index(TOKEN_PROGRAM_ADDRESS),
                accounts: [index(source), index(MINT), index(vault), index(authority)],
                data: getBase58Decoder().decode(transfer.data),
              },
            ],
          },
        ];
        return { body: payload(topUpOffer, { type: "topUp", transaction }), inner, owner };
      }

      it("refuses it when the simulation moves another amount into the vault", async () => {
        // The offer is 12 s at 1,000 per second.
        const { body, inner, owner } = await allowanceTopUp(11_999n);
        await withSession({ refundOwner: owner });
        node.simulation = { err: null, innerInstructions: inner };
        const verified = await verifyPayment(ctx, body, topUpOffer);
        expect(verified).toMatchObject({ ok: false, reason: "invalid_amount" });
        expect((verified as { message: string }).message).toBe("the vault would receive 11999, not 12000");
      });
    });
  });
});
