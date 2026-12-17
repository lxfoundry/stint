import {
  getBase58Decoder,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  type Address,
  type Base58EncodedBytes,
  type Base64EncodedWireTransaction,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import {
  CloseKind,
  SESSION_DISCRIMINATOR,
  STINT_PROGRAM_ADDRESS,
  fetchMaybeSession,
  getSessionDecoder,
  getSessionSize,
  hasEnded,
  paidUntil,
  payoutsAt,
  type Session,
} from "@lxfoundry/stint-program-client";
import { buildClaimTransaction, buildCloseTransaction, readPayoutAccounts, redactUrls, type SettleResponse } from "@lxfoundry/stint-x402";
import { submitSettlement } from "./settle.js";
import type { FacilitatorContext } from "./verify.js";

export interface SweeperConfig {
  /** Milliseconds between sweeps. Default 30_000. */
  readonly intervalMs?: number;
  /** An endpoint that lists the program's accounts, if `rpcUrl` refuses that (a provider's free tier may). Default `rpcUrl`. */
  readonly scanRpcUrl?: string;
  /** Milliseconds since the epoch; default `Date.now`. Decides which sessions have expired, and which shares have waited long enough. */
  readonly clock?: () => number;
  /** Milliseconds between two passes that recover the rent of ended sessions (spec §6.4). Default a day. */
  readonly recoverIntervalMs?: number;
}

export interface SweepReport {
  readonly closed: readonly Address[];
  readonly failed: readonly { readonly session: Address; readonly error: string }[];
}

/** What a pass over the ended sessions did (spec §6.4). */
export interface RecoverReport {
  /** The sessions whose last shares a claim paid: their accounts are closed and their rent is back. */
  readonly finished: readonly Address[];
  readonly failed: readonly { readonly session: Address; readonly error: string }[];
  /** How many still wait: a claim could not close their accounts now. */
  readonly waiting: number;
}

export interface SweeperDeps {
  readonly ctx: FacilitatorContext;
  /** Lists the program's accounts: the main RPC, unless its provider refuses that. */
  readonly scanRpc: Rpc<SolanaRpcApi>;
  /** Milliseconds since the epoch. */
  readonly clock: () => number;
  readonly log: (entry: Record<string, unknown>) => void;
}

export interface Sweeper {
  /** Runs one sweep now and resolves to its report. A sweep already in flight is joined, not repeated. */
  sweepOnce(): Promise<SweepReport>;
  /**
   * Looks once at every session that has ended and still holds this facilitator's rent, and sends a `claim` where that
   * would close the accounts. A pass already in flight is joined, not repeated.
   */
  recoverOnce(): Promise<RecoverReport>;
  /**
   * Sweeps every `intervalMs` from now on, the first sweep one interval from now, and recovers rent on the first tick and
   * then on the first one `recoverIntervalMs` after each pass, or `RECOVER_RETRY_MS` after one that failed. The timer does not keep the process alive, and no tick
   * throws: a failed pass is logged.
   */
  start(intervalMs: number, recoverIntervalMs?: number): void;
  /**
   * Ends the interval and waits for the passes in flight: the sweep, and the claim that a recovery is at, not the rest of its
   * list. `sweepOnce` and `recoverOnce` still work afterwards.
   */
  stop(): Promise<void>;
}

export const DEFAULT_SWEEP_INTERVAL_MS = 30_000;
export const DEFAULT_RECOVER_INTERVAL_MS = 24 * 60 * 60_000;
/** How long after a pass that failed as a whole, such as one whose listing was refused, the next one runs, if that is sooner than the interval. */
export const RECOVER_RETRY_MS = 60 * 60_000;

/**
 * Where a session account stores `rent_payer`: discriminator 8, version 1, bump 1, authority 32, seed 8, mint 32,
 * receiver 32, receiver authorizer 32 and refund owner 32 come first (`programs/stint/src/state.rs`).
 */
const RENT_PAYER_OFFSET = 178n;

/** Where it stores `ended_at`: after the rent payer come the rate 8, the two durations 4 each, the start 8, the deposit 8 and the claims 8. */
const ENDED_AT_OFFSET = 250n;
/** `ended_at` of a running session, 8 bytes of zero, in base58. */
const RUNNING = "11111111" as Base58EncodedBytes;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function describeFailure(settled: SettleResponse): string {
  const detail = [settled.errorReason, settled.errorMessage].filter((part) => part).join(": ");
  return redactUrls(settled.transaction ? `${detail} (transaction ${settled.transaction})` : detail);
}

/**
 * Spec §6.4: closes the sessions that name the facilitator's rent payer and whose paid time has passed, and recovers the
 * rent of those that a close has ended while a share waits.
 */
export function createSweeper(deps: SweeperDeps): Sweeper {
  const { ctx, scanRpc, clock, log } = deps;

  // A logger that throws must not escape: it would lose a sweep's report, or become an unhandled rejection in the timer.
  const record = (entry: Record<string, unknown>): void => {
    try {
      log(entry);
    } catch {
      // Nothing else can be done with a logger that fails.
    }
  };

  /** The sessions that name the rent payer, in the order the node lists them; with `running`, only those that have not ended. */
  async function list(running: boolean): Promise<{ readonly address: Address; readonly stored: Session }[]> {
    const accounts = await scanRpc
      .getProgramAccounts(STINT_PROGRAM_ADDRESS, {
        commitment: "confirmed",
        encoding: "base64",
        filters: [
          { dataSize: BigInt(getSessionSize()) },
          { memcmp: { offset: 0n, bytes: getBase58Decoder().decode(SESSION_DISCRIMINATOR) as Base58EncodedBytes, encoding: "base58" } },
          { memcmp: { offset: RENT_PAYER_OFFSET, bytes: ctx.keys.rentPayer as string as Base58EncodedBytes, encoding: "base58" } },
          // The fourth filter is the last one a node accepts.
          ...(running ? [{ memcmp: { offset: ENDED_AT_OFFSET, bytes: RUNNING, encoding: "base58" } } as const] : []),
        ],
      })
      .send();
    const decoder = getSessionDecoder();
    const base64 = getBase64Encoder();
    return accounts.map(({ pubkey, account }) => ({ address: pubkey, stored: decoder.decode(base64.encode(account.data[0])) }));
  }

  /** The session account as it is now: undefined when it is gone, or holds another session, which started at another moment. */
  async function readAgain(session: Address, stored: Session): Promise<Session | undefined> {
    const current = await fetchMaybeSession(ctx.rpc, session, { commitment: "confirmed" });
    return current.exists && current.data.startedAt === stored.startedAt ? current.data : undefined;
  }

  /**
   * True when the session is over now: its account is gone, holds another session (it started at another moment), or says
   * that the session has ended. A close that failed then lost a race to another one, and has nothing left to do. A read
   * that fails settles nothing: false.
   */
  async function closedMeanwhile(session: Address, stored: Session): Promise<boolean> {
    try {
      const current = await readAgain(session, stored);
      return current === undefined || hasEnded(current);
    } catch {
      return false;
    }
  }

  /**
   * Closes one session; throws when the close fails. "skipped": it is over, no longer expired, or not ours to close, or its
   * close failed because the gate's, or another instance's, landed first (spec §6.4: a second close finds the session over).
   */
  async function closeOne(session: Address, now: bigint): Promise<"closed" | "skipped"> {
    // The listing may be old, or from another node: the gate or another instance may have closed the session since. The scan
    // endpoint may be a third party's, too: the filters it was asked for are not taken on trust, because a close costs a fee.
    const current = await fetchMaybeSession(ctx.rpc, session, { commitment: "confirmed" });
    if (!current.exists || current.data.rentPayer !== ctx.keys.rentPayer) return "skipped";
    if (hasEnded(current.data) || paidUntil(current.data) > now) return "skipped";
    const stored = current.data;
    try {
      return await settleClose(session, stored);
    } catch (error) {
      if (await closedMeanwhile(session, stored)) return "skipped";
      throw error;
    }
  }

  /** Builds, signs and settles an `AtExpiry` close of a session read just now. */
  async function settleClose(session: Address, stored: Session): Promise<"closed"> {
    const { value: lifetime } = await ctx.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const transaction = await buildCloseTransaction({
      session,
      stored,
      closer: ctx.rentPayer,
      feePayer: ctx.keys.feePayer,
      lifetime,
      kind: CloseKind.AtExpiry,
    });
    await settle("close", transaction, lifetime.blockhash, stored);
    return "closed";
  }

  /** Has Kora sign a transaction as its fee payer, submits it and waits for it; throws when it does not land. */
  async function settle(type: "close" | "claim", transaction: string, blockhash: string, stored: Session): Promise<void> {
    let wire: Base64EncodedWireTransaction;
    try {
      wire = await ctx.kora.signTransaction(transaction as Base64EncodedWireTransaction);
    } catch (error) {
      throw new Error(`Kora: ${message(error)}`);
    }
    const signature = getSignatureFromTransaction(getTransactionDecoder().decode(getBase64Encoder().encode(wire)));
    const settled = await submitSettlement(ctx, {
      type,
      wire,
      signature,
      blockhash,
      payer: stored.authority,
      amount: "0",
    });
    if (!settled.success) throw new Error(describeFailure(settled));
  }

  /**
   * Claims on one ended session if, and only if, that would close its accounts: the rent it returns is then the
   * facilitator's reason to pay the fee, whatever the shares are worth. "waiting": it would not, now, or something kept it
   * from doing so, such as a token that reached the vault just before it. "gone": the session is no longer there, another
   * claim came first, or it is not ours. It never recreates a token account: its owner could close it again and keep the
   * rent.
   */
  async function recoverOne(session: Address, now: bigint): Promise<"finished" | "waiting" | "gone"> {
    // Read again, as `closeOne` does: a claim costs a fee, and the listing may be old, or a third party's.
    const current = await fetchMaybeSession(ctx.rpc, session, { commitment: "confirmed" });
    if (!current.exists || current.data.rentPayer !== ctx.keys.rentPayer || !hasEnded(current.data)) return "gone";
    const stored = current.data;
    const accounts = await readPayoutAccounts(ctx.rpc, session, stored);
    if (!payoutsAt({ session: stored, ...accounts, now }).finished) return "waiting";
    const { value: lifetime } = await ctx.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const transaction = await buildClaimTransaction({ session, stored, feePayer: ctx.keys.feePayer, lifetime });
    try {
      await settle("claim", transaction, lifetime.blockhash, stored);
    } catch (error) {
      const over = await readAgain(session, stored).then((left) => left === undefined, () => false);
      if (over) return "gone";
      throw error;
    }
    // The claim landed: only a read that still shows the session says that its accounts are open.
    const left = await readAgain(session, stored).catch(() => undefined);
    return left === undefined ? "finished" : "waiting";
  }

  async function recover(): Promise<RecoverReport> {
    const now = BigInt(Math.floor(clock() / 1000));
    const finished: Address[] = [];
    const failed: { session: Address; error: string }[] = [];
    let waiting = 0;
    let ended: Address[];
    try {
      ended = (await list(false)).filter(({ stored }) => hasEnded(stored)).map(({ address }) => address);
    } catch (error) {
      throw new Error(redactUrls(message(error)));
    }
    for (const session of ended) {
      if (stopping) break; // the next pass, a later run's, looks at the rest
      try {
        const outcome = await recoverOne(session, now);
        if (outcome === "finished") finished.push(session);
        if (outcome === "waiting") waiting += 1;
      } catch (error) {
        failed.push({ session, error: redactUrls(message(error)) });
      }
    }
    if (ended.length > 0) record({ event: "recover", finished, failed, waiting });
    return { finished, failed, waiting };
  }

  async function sweep(): Promise<SweepReport> {
    const now = BigInt(Math.floor(clock() / 1000));
    const closed: Address[] = [];
    const failed: { session: Address; error: string }[] = [];
    let expired: Address[];
    try {
      expired = (await list(true)).filter(({ stored }) => paidUntil(stored) <= now).map(({ address }) => address);
    } catch (error) {
      // The caller may log this: an RPC URL can carry an API key.
      throw new Error(redactUrls(message(error)));
    }
    for (const session of expired) {
      try {
        if ((await closeOne(session, now)) === "closed") closed.push(session);
      } catch (error) {
        failed.push({ session, error: redactUrls(message(error)) });
      }
    }
    if (closed.length > 0 || failed.length > 0) record({ event: "sweep", closed, failed });
    return { closed, failed };
  }

  // A call that arrives while a sweep is in flight gets that sweep: no close is sent twice, with no lock per session.
  let inFlight: Promise<SweepReport> | undefined;
  const sweepOnce = (): Promise<SweepReport> =>
    (inFlight ??= sweep().finally(() => {
      inFlight = undefined;
    }));

  let recovering: Promise<RecoverReport> | undefined;
  const recoverOnce = (): Promise<RecoverReport> =>
    (recovering ??= recover().finally(() => {
      recovering = undefined;
    }));

  let timer: NodeJS.Timeout | undefined;
  /** While `stop` waits: a pass over a long list of sessions ends after the claim it is at. */
  let stopping = false;
  function start(intervalMs: number, recoverIntervalMs = DEFAULT_RECOVER_INTERVAL_MS): void {
    if (timer) return;
    let recoverAt = 0;
    timer = setInterval(() => {
      sweepOnce().catch((error: unknown) => record({ event: "sweep_error", error: redactUrls(message(error)) }));
      // On its own, not after the sweep: a long list of sessions to claim on must not delay the closes.
      if (performance.now() < recoverAt || recovering) return;
      void recoverOnce()
        .then(
          () => recoverIntervalMs,
          (error: unknown) => {
            record({ event: "recover_error", error: redactUrls(message(error)) });
            return Math.min(recoverIntervalMs, RECOVER_RETRY_MS);
          },
        )
        .then((wait) => (recoverAt = performance.now() + wait));
    }, intervalMs);
    timer.unref();
  }

  async function stop(): Promise<void> {
    clearInterval(timer);
    timer = undefined;
    stopping = true;
    await Promise.all([inFlight?.catch(() => undefined), recovering?.catch(() => undefined)]);
    stopping = false;
  }

  return { sweepOnce, recoverOnce, start, stop };
}
