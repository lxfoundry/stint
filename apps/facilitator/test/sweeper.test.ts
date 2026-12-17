import {
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SolanaError,
  generateKeyPairSigner,
  getBase58Decoder,
  getBase58Encoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  partiallySignTransaction,
  type Address,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import { AccountState, TOKEN_PROGRAM_ADDRESS, getTokenEncoder } from "@solana-program/token";
import {
  CloseKind,
  SESSION_DISCRIMINATOR,
  STINT_PROGRAM_ADDRESS,
  StintInstruction,
  getCloseInstructionDataDecoder,
  getSessionEncoder,
  identifyStintInstruction,
} from "@lxfoundry/stint-program-client";
import { associatedTokenAddress, inspectTransaction, type InspectedTransaction } from "@lxfoundry/stint-x402";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { KoraClient } from "../src/kora.js";
import { RECOVER_RETRY_MS, createSweeper } from "../src/sweeper.js";
import type { FacilitatorContext } from "../src/verify.js";

/** A refusal by the node at preflight, as `@solana/kit` reports it: the program's error is its cause. */
const preflightRefusal = () =>
  new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, {
    cause: new SolanaError(SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, { code: 6004, index: 0 }),
  } as never);

const NETWORK = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";
const MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" as Address;

/** Sessions of 30 s at 1,000 per second, started at this second. The sweeper closes when `paid_until <= clock`. */
const STARTED_AT = 1_800_000_000n;
const PAID_UNTIL_MS = Number(STARTED_AT + 30n) * 1_000;
const JUST_BEFORE_MS = PAID_UNTIL_MS - 1;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(5);
  }
}

type Filter =
  | { readonly dataSize: bigint }
  | { readonly memcmp: { readonly offset: bigint; readonly bytes: string; readonly encoding: string } };
interface Listing {
  readonly program: Address;
  readonly config: { readonly commitment: string; readonly encoding: string; readonly filters: readonly Filter[] };
}

/** What the fake node holds and what it was asked; the unset parts are the happy path. */
interface Node {
  /** The session accounts, by address. A close or a claim that lands removes its account, as the program does. */
  accounts: Map<Address, Uint8Array>;
  /** The token accounts, by address: an address absent here holds none. */
  tokens: Map<Address, Uint8Array>;
  /** Sessions whose close the node refuses at submission. */
  refuse: Set<Address>;
  /** Makes every listing fail with this message. */
  listingError?: string;
  /** Makes every listing hold all the accounts, as an endpoint that does not apply the filters would. */
  ignoreFilters?: boolean;
  /** Holds every submission until it settles. */
  hold?: Promise<void>;
  /** Runs after a listing has been answered. */
  onListed?: () => void;
  /** Holds every listing until it settles. */
  listingHold?: Promise<void>;
  /** Sessions whose account stays when a claim lands: a token reached the vault just before it. */
  stay: Set<Address>;
  /** Runs when a submission is refused, before the refusal: another party's close can land here. */
  onRefused?: (session: Address) => void;
  /** Makes every read of one account fail with this message. */
  readError?: string;
  listings: Listing[];
  /** The accounts read one by one. */
  reads: Address[];
  /** Submissions that reached the node, held or not. */
  submitting: number;
  sent: { readonly session: Address; readonly tx: InspectedTransaction }[];
}

/**
 * Two views of one node: the main RPC, which refuses to list a program's accounts as a free tier does, and the
 * scan RPC, which does nothing else.
 */
function createChain(): { node: Node; rpc: Rpc<SolanaRpcApi>; scanRpc: Rpc<SolanaRpcApi> } {
  const node: Node = { accounts: new Map(), tokens: new Map(), refuse: new Set(), stay: new Set(), listings: [], reads: [], submitting: 0, sent: [] };
  const call = (answer: () => unknown) => ({ send: async () => answer() });
  const rpcAccount = (data: Uint8Array, owner: Address = STINT_PROGRAM_ADDRESS) => ({
    data: [getBase64Decoder().decode(data), "base64"],
    executable: false,
    lamports: 1_000_000n,
    owner,
    space: BigInt(data.length),
  });
  const matches = (data: Uint8Array, filter: Filter): boolean => {
    if ("dataSize" in filter) return BigInt(data.length) === filter.dataSize;
    const expected = getBase58Encoder().encode(filter.memcmp.bytes);
    return expected.every((byte, index) => data[Number(filter.memcmp.offset) + index] === byte);
  };
  const scanRpc = {
    getProgramAccounts: (program: Address, config: Listing["config"]) =>
      call(async () => {
        node.listings.push({ program, config });
        await node.listingHold;
        if (node.listingError) throw new Error(node.listingError);
        const listed = [...node.accounts]
          .filter(([, data]) => node.ignoreFilters || config.filters.every((filter) => matches(data, filter)))
          .map(([pubkey, data]) => ({ pubkey, account: rpcAccount(data) }));
        node.onListed?.();
        return listed;
      }),
  };
  const rpc = {
    getProgramAccounts: () =>
      call(() => {
        throw new Error("HTTP error (400): Bad Request");
      }),
    getAccountInfo: (target: Address) =>
      call(() => {
        node.reads.push(target);
        if (node.readError) throw new Error(node.readError);
        const data = node.accounts.get(target);
        return { value: data ? rpcAccount(data) : null };
      }),
    getMultipleAccounts: (targets: Address[]) =>
      call(() => ({
        value: targets.map((target) => {
          const data = node.tokens.get(target);
          return data ? rpcAccount(data, TOKEN_PROGRAM_ADDRESS) : null;
        }),
      })),
    getLatestBlockhash: () => call(() => ({ value: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_234n } })),
    sendTransaction: (wire: string) =>
      call(async () => {
        node.submitting++;
        await node.hold;
        const tx = inspectTransaction(wire)!;
        // `close`'s accounts: closer, session, vault, receiver token, refund account, rent payer; `claim`'s have no closer.
        const kind = identifyStintInstruction(tx.instructions[0]! as never);
        const session = tx.instructions[0]!.accounts![kind === StintInstruction.Claim ? 0 : 1]!.address;
        if (node.refuse.has(session)) {
          node.onRefused?.(session);
          throw preflightRefusal();
        }
        node.sent.push({ session, tx });
        if (!node.stay.has(session)) node.accounts.delete(session);
        return "accepted";
      }),
    getSignatureStatuses: () => call(() => ({ value: [{ confirmationStatus: "confirmed", err: null }] })),
    isBlockhashValid: () => call(() => ({ value: true })),
    getTransaction: () => call(() => null),
  };
  return { node, rpc: rpc as unknown as Rpc<SolanaRpcApi>, scanRpc: scanRpc as unknown as Rpc<SolanaRpcApi> };
}

interface FakeKora extends KoraClient {
  /** While set, Kora refuses to sign. */
  failing: boolean;
}

/** Signs as the fee payer, as Kora does: it adds its signature to a transaction that already carries the others. */
function createKora(feePayer: KeyPairSigner): FakeKora {
  const kora: FakeKora = {
    failing: false,
    getPayerSigner: async () => ({ signer_address: feePayer.address, payment_address: feePayer.address }),
    signTransaction: async (wire) => {
      if (kora.failing) throw new Error("Kora signTransaction: the policy refuses this transaction (-32000)");
      const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
      return getBase64EncodedWireTransaction(await partiallySignTransaction([feePayer.keyPair], transaction));
    },
  };
  return kora;
}

describe("the sweeper (spec §6.4)", () => {
  let buyer: Address;
  let seller: Address;
  let authorizer: Address;
  let feePayer: KeyPairSigner;
  let rentPayer: KeyPairSigner;
  let stranger: KeyPairSigner;
  let fake: ReturnType<typeof createChain>;
  let kora: FakeKora;
  let logs: Record<string, unknown>[];
  let ctx: FacilitatorContext;

  beforeAll(async () => {
    buyer = (await generateKeyPairSigner()).address;
    seller = (await generateKeyPairSigner()).address;
    authorizer = (await generateKeyPairSigner()).address;
    feePayer = await generateKeyPairSigner();
    rentPayer = await generateKeyPairSigner();
    stranger = await generateKeyPairSigner();
  });

  beforeEach(() => {
    fake = createChain();
    kora = createKora(feePayer);
    logs = [];
    ctx = {
      rpc: fake.rpc,
      network: NETWORK,
      keys: { feePayer: feePayer.address, rentPayer: rentPayer.address },
      rentPayer,
      kora,
      confirmTimeoutMs: 1_000,
      readRetry: { attempts: 1, delayMs: 0 },
    };
  });

  const sweeper = (clock: () => number = () => PAID_UNTIL_MS) =>
    createSweeper({ ctx, scanRpc: fake.scanRpc, clock, log: (entry) => logs.push(entry) });

  const sessionData = (options: { rentPayer?: Address; deposited?: bigint; startedAt?: bigint; endedAt?: bigint; receiverWaiting?: bigint }): Uint8Array =>
    Uint8Array.from(
      getSessionEncoder().encode({
        version: 2,
        bump: 255,
        authority: buyer,
        seed: 1n,
        mint: MINT,
        receiver: seller,
        receiverAuthorizer: authorizer,
        refundOwner: buyer,
        rentPayer: options.rentPayer ?? rentPayer.address,
        rate: 1_000n,
        minSeconds: 5,
        maxSeconds: 120,
        startedAt: options.startedAt ?? STARTED_AT,
        deposited: options.deposited ?? 30_000n,
        claimed: 0n,
        endedAt: options.endedAt ?? 0n,
        receiverWaiting: options.receiverWaiting ?? 0n,
        closedClaimSeconds: 2_592_000,
        frozenClaimSeconds: 31_536_000,
      }),
    );

  /** A session on the node, naming the facilitator's rent payer unless told otherwise. */
  const addSession = async (options: { rentPayer?: Address } = {}): Promise<Address> => {
    const address = (await generateKeyPairSigner()).address;
    fake.node.accounts.set(address, sessionData(options));
    return address;
  };

  it("lists the sessions that name its rent payer, on the scan RPC and never on the main one", async () => {
    const ours = await addSession();
    await addSession({ rentPayer: stranger.address });

    await sweeper().sweepOnce();

    // The main RPC refuses to list (see `createChain`): reaching it would have failed the sweep.
    expect(fake.node.listings).toEqual([
      {
        program: STINT_PROGRAM_ADDRESS,
        config: {
          commitment: "confirmed",
          encoding: "base64",
          filters: [
            { dataSize: 274n },
            { memcmp: { offset: 0n, bytes: getBase58Decoder().decode(SESSION_DISCRIMINATOR), encoding: "base58" } },
            { memcmp: { offset: 178n, bytes: rentPayer.address, encoding: "base58" } },
            // `ended_at` is 0: the session is running.
            { memcmp: { offset: 250n, bytes: "11111111", encoding: "base58" } },
          ],
        },
      },
    ]);
    // The fake applied those filters to the real layout: the other rent payer's session was never listed, so never read.
    expect(fake.node.reads).toEqual([ours]);
  });

  it("closes only the sessions that name its rent payer, whatever the listing holds: it checks the account it reads", async () => {
    const ours = await addSession();
    const theirs = await addSession({ rentPayer: stranger.address });
    fake.node.ignoreFilters = true; // a scan endpoint that lists every session, expired or not, whoever pays its rent

    expect(await sweeper().sweepOnce()).toEqual({ closed: [ours], failed: [] });

    expect(fake.node.reads).toEqual([ours, theirs]);
    expect(fake.node.sent.map(({ session }) => session)).toEqual([ours]);
    expect(fake.node.accounts.has(theirs)).toBe(true);
    expect(logs).toEqual([{ event: "sweep", closed: [ours], failed: [] }]);
  });

  it("closes an expired session with AtExpiry, signed by the rent payer and by Kora's fee payer", async () => {
    const session = await addSession();

    expect(await sweeper().sweepOnce()).toEqual({ closed: [session], failed: [] });

    expect(fake.node.sent).toHaveLength(1);
    const { tx } = fake.node.sent[0]!;
    const close = tx.instructions[0]!;
    expect(tx.instructions).toHaveLength(1);
    expect(getCloseInstructionDataDecoder().decode(close.data!).kind).toBe(CloseKind.AtExpiry);
    expect(close.accounts![0]!.address).toBe(rentPayer.address); // the closer
    expect(tx.feePayer).toBe(feePayer.address);
    expect(tx.blockhash).toBe(BLOCKHASH);
    expect(new Set(tx.signers)).toEqual(new Set([feePayer.address, rentPayer.address]));
    expect(tx.signed).toEqual(new Set([feePayer.address, rentPayer.address]));
  });

  it("leaves a session that a close has ended alone, though its account stays while a share waits", async () => {
    const ended = (await generateKeyPairSigner()).address;
    fake.node.accounts.set(ended, sessionData({ endedAt: STARTED_AT + 8n, receiverWaiting: 8_000n }));

    expect(await sweeper().sweepOnce()).toEqual({ closed: [], failed: [] });
    expect(fake.node.reads).toEqual([]);

    // A scan endpoint that does not apply the filters changes nothing: the account read says that the session has ended.
    fake.node.ignoreFilters = true;
    expect(await sweeper().sweepOnce()).toEqual({ closed: [], failed: [] });
    expect(fake.node.reads).toEqual([ended]);
    expect(fake.node.sent).toEqual([]);
  });

  it("leaves a session that has not expired alone", async () => {
    await addSession();

    expect(await sweeper(() => JUST_BEFORE_MS).sweepOnce()).toEqual({ closed: [], failed: [] });

    expect(fake.node.reads).toEqual([]);
    expect(fake.node.sent).toEqual([]);
  });

  it("skips a session that is gone when it reads it, without reporting it as failed", async () => {
    const session = await addSession();
    fake.node.onListed = () => fake.node.accounts.delete(session);

    expect(await sweeper().sweepOnce()).toEqual({ closed: [], failed: [] });

    expect(fake.node.reads).toEqual([session]);
    expect(fake.node.sent).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("decides on what it reads, not on the listing: a session whose paid time moved later is left alone", async () => {
    const session = await addSession();
    fake.node.onListed = () => fake.node.accounts.set(session, sessionData({ deposited: 60_000n }));

    expect(await sweeper().sweepOnce()).toEqual({ closed: [], failed: [] });

    expect(fake.node.reads).toEqual([session]);
    expect(fake.node.sent).toEqual([]);
  });

  it("does not stop at a failing close: it closes the others, reports the failure, and tries it again at the next sweep", async () => {
    const first = await addSession();
    const second = await addSession();
    const third = await addSession();
    fake.node.refuse.add(second);
    const sweep = sweeper();

    expect(await sweep.sweepOnce()).toEqual({
      closed: [first, third],
      failed: [{ session: second, error: expect.stringContaining("simulation_failed") }],
    });
    expect(fake.node.sent.map(({ session }) => session)).toEqual([first, third]);

    fake.node.refuse.delete(second);
    expect(await sweep.sweepOnce()).toEqual({ closed: [second], failed: [] });
  });

  it("skips a session whose close failed because it was closed meanwhile: a second close finds the account gone", async () => {
    const session = await addSession();
    fake.node.refuse.add(session);
    fake.node.onRefused = () => void fake.node.accounts.delete(session); // the gate's close landed first

    expect(await sweeper().sweepOnce()).toEqual({ closed: [], failed: [] });

    expect(logs).toEqual([]);
  });

  it("skips a session whose close failed because another close ended it meanwhile, its account staying for a share that waits", async () => {
    const session = await addSession();
    fake.node.refuse.add(session);
    fake.node.onRefused = () => void fake.node.accounts.set(session, sessionData({ endedAt: STARTED_AT + 30n }));

    expect(await sweeper().sweepOnce()).toEqual({ closed: [], failed: [] });

    expect(logs).toEqual([]);
  });

  it("skips a session whose close failed because another session was opened at its address meanwhile", async () => {
    const session = await addSession();
    fake.node.refuse.add(session);
    fake.node.onRefused = () => void fake.node.accounts.set(session, sessionData({ startedAt: STARTED_AT + 100n }));

    expect(await sweeper().sweepOnce()).toEqual({ closed: [], failed: [] });

    expect(logs).toEqual([]);
  });

  it("reports the close's own error when the read that follows its failure fails too", async () => {
    const session = await addSession();
    fake.node.refuse.add(session);
    fake.node.onRefused = () => void (fake.node.readError = "rpc down");

    expect(await sweeper().sweepOnce()).toEqual({
      closed: [],
      failed: [{ session, error: expect.stringContaining("simulation_failed") }],
    });
  });

  it("reports a close that Kora refuses to sign, and sends nothing", async () => {
    const session = await addSession();
    kora.failing = true;

    expect(await sweeper().sweepOnce()).toEqual({
      closed: [],
      failed: [{ session, error: expect.stringContaining("Kora") }],
    });
    expect(fake.node.sent).toEqual([]);
  });

  it("shares one sweep between callers that overlap, so a close is never sent twice", async () => {
    const session = await addSession();
    let release!: () => void;
    fake.node.hold = new Promise<void>((resolve) => (release = resolve));
    const sweep = sweeper();

    const first = sweep.sweepOnce();
    const second = sweep.sweepOnce();
    await until(() => fake.node.submitting === 1, "the close to reach the node");
    release();

    const [one, other] = await Promise.all([first, second]);
    expect(other).toBe(one);
    expect(one).toEqual({ closed: [session], failed: [] });
    expect(fake.node.sent).toHaveLength(1);
    expect(fake.node.listings).toHaveLength(1);

    // Once it has finished, the next call is a sweep of its own.
    expect(await sweep.sweepOnce()).toEqual({ closed: [], failed: [] });
    expect(fake.node.listings).toHaveLength(2);
  });

  it("sweeps on every interval with the clock it is given, until it is stopped", async () => {
    const session = await addSession();
    let now = JUST_BEFORE_MS;
    const sweep = sweeper(() => now);

    sweep.start(10);
    await until(() => fake.node.listings.length >= 3, "three sweeps");
    expect(fake.node.sent).toEqual([]);

    now = PAID_UNTIL_MS;
    await until(() => fake.node.sent.length === 1, "the close");
    await sweep.stop();
    expect(fake.node.sent[0]!.session).toBe(session);

    const sweeps = fake.node.listings.length;
    await sleep(50);
    expect(fake.node.listings).toHaveLength(sweeps);
  });

  it("never throws out of the interval: a failed sweep is logged, without the URL's secret, and the next one runs", async () => {
    fake.node.listingError = "HTTP error (429) from https://rpc.example/v2/secret-key: rate limited";
    const sweep = sweeper();
    // A caller that logs what `sweepOnce` rejects with must not leak the secret either.
    const rejection = (await sweep.sweepOnce().catch((error: unknown) => error)) as Error;
    expect(rejection.message).toBe("HTTP error (429) from https://rpc.example rate limited");

    sweep.start(10);
    await until(() => logs.length >= 2, "two failed sweeps");
    await sweep.stop();

    expect(logs[0]).toMatchObject({ event: "sweep_error" });
    expect(JSON.stringify(logs)).toContain("https://rpc.example");
    expect(JSON.stringify(logs)).not.toContain("secret-key");
  });

  it("does not let a logger that throws escape: the report is still returned, and the timer raises no unhandled rejection", async () => {
    const session = await addSession();
    let logged = 0;
    const sweep = createSweeper({
      ctx,
      scanRpc: fake.scanRpc,
      clock: () => PAID_UNTIL_MS,
      log: () => {
        logged++;
        throw new Error("the log is down");
      },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      expect(await sweep.sweepOnce()).toEqual({ closed: [session], failed: [] });

      fake.node.listingError = "listing failed";
      sweep.start(10);
      await until(() => logged >= 3, "the logger to be called for two failed sweeps");
      await sweep.stop();
      await sleep(20);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    expect(unhandled).toEqual([]);
  });

  it("waits, when it stops, for a sweep in flight", async () => {
    await addSession();
    let release!: () => void;
    fake.node.hold = new Promise<void>((resolve) => (release = resolve));
    const sweep = sweeper();
    try {
      sweep.start(10);
      await until(() => fake.node.submitting === 1, "a close in flight");

      let stopped = false;
      const stopping = sweep.stop().then(() => (stopped = true));
      await sleep(50);
      expect(stopped).toBe(false);

      release();
      await stopping;
      expect(fake.node.sent).toHaveLength(1);
    } finally {
      release();
    }
    const sweeps = fake.node.listings.length;
    await sleep(50);
    expect(fake.node.listings).toHaveLength(sweeps);
  });

  describe("recovering the rent of ended sessions", () => {
    /** The session ended 8 s in: 8,000 due to the receiver, 22,000 to the buyer. */
    const ENDED_AT = STARTED_AT + 8n;
    const DAY_MS = 86_400_000;
    const endedMs = Number(ENDED_AT) * 1_000;
    type Held = { readonly amount?: bigint; readonly frozen?: boolean };

    const tokenData = (owner: Address, { amount = 0n, frozen = false }: Held): Uint8Array =>
      Uint8Array.from(
        getTokenEncoder().encode({
          mint: MINT,
          owner,
          amount,
          delegate: null,
          state: frozen ? AccountState.Frozen : AccountState.Initialized,
          isNative: null,
          delegatedAmount: 0n,
          closeAuthority: null,
        }),
      );
    const setToken = async (owner: Address, held: Held = {}) =>
      void fake.node.tokens.set(await associatedTokenAddress(owner, MINT), tokenData(owner, held));

    /** An ended session whose receiver was paid and whose refund of 22,000 waits. The receiver's account is usable, the refund account closed. */
    const addEnded = async (options: { rentPayer?: Address; vault?: Held } = {}): Promise<Address> => {
      const session = (await generateKeyPairSigner()).address;
      fake.node.accounts.set(session, sessionData({ rentPayer: options.rentPayer, endedAt: ENDED_AT }));
      await setToken(session, { amount: 22_000n, ...options.vault });
      await setToken(seller);
      return session;
    };

    it("claims, signed by Kora's fee payer alone, once the refund account exists again", async () => {
      const session = await addEnded();
      await setToken(buyer);

      expect(await sweeper(() => endedMs + 1_000).recoverOnce()).toEqual({ finished: [session], failed: [], waiting: 0 });

      expect(fake.node.sent).toHaveLength(1);
      const { tx } = fake.node.sent[0]!;
      expect(tx.instructions.map((instruction) => identifyStintInstruction(instruction as never))).toEqual([StintInstruction.Claim]);
      expect(tx.feePayer).toBe(feePayer.address);
      expect(tx.signers).toEqual([feePayer.address]);
      expect(logs).toEqual([{ event: "recover", finished: [session], failed: [], waiting: 0 }]);
    });

    it("waits for the deadline of a closed account, 30 days after the end, then claims", async () => {
      const session = await addEnded();
      const deadlineMs = endedMs + 30 * DAY_MS;

      expect(await sweeper(() => deadlineMs - 1_000).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
      expect(fake.node.sent).toEqual([]);

      expect(await sweeper(() => deadlineMs).recoverOnce()).toEqual({ finished: [session], failed: [], waiting: 0 });
    });

    it("waits for the deadline of a frozen account, a year after the end, then claims", async () => {
      const session = await addEnded();
      await setToken(buyer, { frozen: true });
      const deadlineMs = endedMs + 365 * DAY_MS;

      expect(await sweeper(() => deadlineMs - 1_000).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
      expect(await sweeper(() => deadlineMs).recoverOnce()).toEqual({ finished: [session], failed: [], waiting: 0 });
    });

    it("sends nothing for a claim that would pay one share and leave the other: the rent would not come back", async () => {
      const session = (await generateKeyPairSigner()).address;
      // Both shares wait. The receiver can be paid now; the refund account is closed.
      fake.node.accounts.set(session, sessionData({ endedAt: ENDED_AT, receiverWaiting: 8_000n }));
      await setToken(session, { amount: 30_000n });
      await setToken(seller);

      expect(await sweeper(() => endedMs + DAY_MS).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
      expect(fake.node.sent).toEqual([]);
    });

    it("sends nothing while the vault is frozen, whatever the deadline", async () => {
      await addEnded({ vault: { frozen: true } });
      await setToken(buyer);

      expect(await sweeper(() => endedMs + 400 * DAY_MS).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
      expect(fake.node.sent).toEqual([]);
    });

    it("looks only at ended sessions that name its rent payer, whatever the listing holds", async () => {
      await addSession(); // running, and expired by then
      await addEnded({ rentPayer: stranger.address });
      fake.node.ignoreFilters = true;

      expect(await sweeper(() => endedMs + 400 * DAY_MS).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 0 });
      expect(fake.node.sent).toEqual([]);
    });

    it("goes on past a claim that fails, and reports it", async () => {
      const first = await addEnded();
      const second = await addEnded();
      await setToken(buyer);
      fake.node.refuse.add(first);

      expect(await sweeper(() => endedMs + 1_000).recoverOnce()).toEqual({
        finished: [second],
        failed: [{ session: first, error: expect.stringContaining("simulation_failed") }],
        waiting: 0,
      });
    });

    it("says that a session still waits when its claim landed and its account stayed: a token reached the vault just before", async () => {
      const session = await addEnded();
      await setToken(buyer);
      fake.node.stay.add(session);

      expect(await sweeper(() => endedMs + 1_000).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
      expect(fake.node.sent).toHaveLength(1);
    });

    it("reports no failure for a claim that lost a race to another one", async () => {
      const session = await addEnded();
      await setToken(buyer);
      fake.node.refuse.add(session);
      fake.node.onRefused = () => fake.node.accounts.delete(session);

      expect(await sweeper(() => endedMs + 1_000).recoverOnce()).toEqual({ finished: [], failed: [], waiting: 0 });
    });

    it("waits, when it stops, for the claim in flight, and leaves the rest of the list to a later pass", async () => {
      await addEnded();
      await addEnded();
      await setToken(buyer);
      let release!: () => void;
      fake.node.hold = new Promise<void>((resolve) => (release = resolve));
      const sweep = sweeper(() => endedMs + 1_000);
      try {
        sweep.start(10, 60_000);
        await until(() => fake.node.submitting === 1, "a claim in flight");

        let stopped = false;
        const stopping = sweep.stop().then(() => (stopped = true));
        await sleep(50);
        expect(stopped).toBe(false);

        release();
        await stopping;
      } finally {
        release();
      }
      expect(fake.node.sent).toHaveLength(1);
      expect((await sweep.recoverOnce()).finished).toHaveLength(1);
    });

    it("runs on the first tick, then once recoverIntervalMs has passed, while the sweeps go on at their own interval", async () => {
      const recovered = () => fake.node.listings.filter(({ config }) => config.filters.length === 3).length;
      const sweeps = () => fake.node.listings.filter(({ config }) => config.filters.length === 4).length;
      const sweep = sweeper(() => JUST_BEFORE_MS);

      sweep.start(10, 60_000);
      await until(() => sweeps() >= 5, "five sweeps");
      await sweep.stop();
      expect(recovered()).toBe(1);

      sweep.start(10, 30);
      await until(() => recovered() >= 3, "two more passes");
      await sweep.stop();
    });

    it("logs a pass that fails, without the URL's secret, and runs again at the next interval", async () => {
      fake.node.listingError = "HTTP error (429) from https://rpc.example/v2/secret-key: rate limited";
      const sweep = sweeper();

      sweep.start(10, 20);
      await until(() => logs.filter(({ event }) => event === "recover_error").length >= 2, "two failed passes");
      await sweep.stop();

      expect(JSON.stringify(logs)).not.toContain("secret-key");
    });

    it("tries a pass that failed again after RECOVER_RETRY_MS, not a day later", async () => {
      let shift = 0;
      const real = performance.now.bind(performance);
      const clock = vi.spyOn(performance, "now").mockImplementation(() => real() + shift);
      const recovered = () => fake.node.listings.filter(({ config }) => config.filters.length === 3).length;
      const sweeps = () => fake.node.listings.length - recovered();
      fake.node.listingError = "HTTP error (429): rate limited";
      const sweep = sweeper();
      try {
        sweep.start(10); // a day between passes
        await until(() => sweeps() >= 5, "five sweeps");
        expect(recovered()).toBe(1);

        fake.node.listingError = undefined;
        shift = RECOVER_RETRY_MS;
        await until(() => recovered() === 2, "the second pass");

        // That one succeeded: the next is a day away.
        const before = sweeps();
        shift = 3 * RECOVER_RETRY_MS;
        await until(() => sweeps() >= before + 5, "five more sweeps");
        expect(recovered()).toBe(2);
      } finally {
        await sweep.stop();
        clock.mockRestore();
      }
    });

    it("logs a pass that fails once, however many ticks went by while it ran", async () => {
      let release!: () => void;
      fake.node.listingHold = new Promise<void>((resolve) => (release = resolve));
      fake.node.listingError = "HTTP error (429): rate limited";
      const sweep = sweeper();
      try {
        sweep.start(5);
        await sleep(100);
        release();
        await until(() => logs.some(({ event }) => event === "recover_error"), "the failed pass");
        await sleep(20);
      } finally {
        release();
        await sweep.stop();
      }
      expect(logs.filter(({ event }) => event === "recover_error")).toHaveLength(1);
    });

    it("reports a session it cannot read without the URL's secret", async () => {
      const session = await addEnded();
      fake.node.readError = "HTTP error (500) from https://rpc.example/v2/secret-key";

      const { failed } = await sweeper(() => endedMs + 1_000).recoverOnce();
      expect(failed).toEqual([{ session, error: expect.stringContaining("HTTP error (500)") }]);
      expect(JSON.stringify([failed, logs])).not.toContain("secret-key");
    });
  });
});
