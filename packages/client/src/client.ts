import {
  address,
  fetchEncodedAccount,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  isSolanaError,
  type Address,
  type Base64EncodedWireTransaction,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import { CloseKind, STINT_PROGRAM_ADDRESS, decodeSession, hasEnded, type ClosedEvent, type Session } from "@lxfoundry/stint-program-client";
import {
  HEADERS,
  OWN_FUNDS,
  TransactionFailedError,
  USDC_DEVNET,
  X402_VERSION,
  buildCloseTransaction,
  buildOpenTransaction,
  buildSponsoredClose,
  buildTopUpTransaction,
  closeAmountsOf,
  createSessionToken,
  decodePaymentRequiredHeader,
  encodePaymentSignatureHeader,
  fetchClosedEvent,
  findClose,
  readCloseInfo,
  readElapsedRequirements,
  waitForConfirmation,
  type ElapsedRequirements,
  type FundingSource,
  type PaymentPayload,
  type PaymentRequired,
  type SessionStatus,
  type SponsoredCloseResponse,
  type TokenPurpose,
  type CloseAmounts,
  type WaitingPayouts,
} from "@lxfoundry/stint-x402";
import { WebSocket } from "ws";
import { allowanceShortfall, readAllowance, type AllowanceReport } from "./allowance.js";
import { checkOffer, checkTopUp, type Policy } from "./policy.js";

export class StintError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "StintError";
  }
}

/**
 * Which step of the close fallback chain closed the session (spec §9.3): the gate's close, the facilitator's sponsored
 * close through the offer's `closeUrl`, or a close the client sent to the chain itself.
 */
export type CloseVia = "gate" | "sponsored" | "unilateral";

/** What a close could not pay, because a token account was closed or frozen: it waits in the vault for a claim (spec §4.3). */
export interface WaitingShares {
  readonly refund: bigint;
  readonly receiver: bigint;
  /**
   * Unix seconds: until then the share can only be paid to its owner; from then on it may go to the other party. What a
   * session that ended at or after its `paidUntil` leaves the buyer has no deadline, and may go to the seller at any time.
   */
  readonly until: number;
}

/**
 * `paid` is what the session cost, `refunded` what came back. Both are absent when the amounts of a confirmed close could
 * not be read, or a pending close was not. `waiting` is there only when something waits.
 */
export interface CloseReceipt {
  readonly paid?: bigint;
  readonly refunded?: bigint;
  readonly waiting?: WaitingShares;
  readonly transaction: string;
  readonly via: CloseVia;
}

/** What a top-up bought. */
export interface TopUpReceipt {
  /** The session's new end, in Unix seconds. */
  readonly paidUntil: number;
  /** What the top-up cost, in base units. */
  readonly cost: bigint;
}

export interface StintSession {
  readonly id: Address;
  readonly gateUrl: string;
  /** Unix seconds: the end of the paid time, moved by each top-up made through this session. */
  readonly paidUntil: number;
  readonly wsUrl: string;
  /** Everything the session holds through this client, in base units: the opening deposit and each top-up. */
  readonly cost: bigint;
  connect(): Promise<WebSocket>;
  /**
   * Buys `seconds` more paid time (spec §9.4). The gate's offer is checked against the policy and against the terms the
   * session opened with before anything is signed. A session whose paid time has run out cannot be extended.
   */
  topUp(options: { readonly seconds: number }): Promise<TopUpReceipt>;
  /** The status the gate reports from the chain (spec §7.1): estimates use the gate's clock. */
  status(): Promise<SessionStatus>;
  /**
   * Closes the session through the close fallback chain (spec §9.3), and says which step closed it. Throws when the
   * session is already closed (`404`), and when no step can close it: the session then runs to the end of its paid time,
   * and a later call tries again. Overlapping calls share one chain.
   */
  close(): Promise<CloseReceipt>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface StintClient {
  open(url: string, options?: { readonly seconds?: number }): Promise<StintSession>;
  /** What the period budget still allows. */
  remainingBudget(): bigint;
  /** Where payments come from: this signer's own USDC, or an owner's allowance (spec §10). */
  readonly funding: FundingSource;
  /**
   * What the chain says about the allowance, for the policy's first asset (spec §10.3); undefined when the client pays
   * from its own USDC, or has no `rpc` to read it with.
   */
  allowance(): Promise<AllowanceReport | undefined>;
}

export interface ClientOptions {
  readonly signer: KeyPairSigner;
  readonly policy: Policy;
  /** Milliseconds; runs the period budget. Default `Date.now`. */
  readonly now?: () => number;
  /**
   * Milliseconds between reads of the gate's status while its close is pending (spec §9.3). Default 1,000. A whole number
   * from 1 to 2,147,483,647.
   */
  readonly closePollMs?: number;
  /**
   * Milliseconds after which a read of the close fallback chain that has no answer is given up (spec §9.3): the gate's
   * status, `GET closeUrl`, and the client's reads of its own node, `rpc`. Default 10,000. A whole number from 1 to
   * 2,147,483,647.
   */
  readonly requestTimeoutMs?: number;
  /**
   * Milliseconds after which a request of the close fallback chain that sends a close and has no answer is given up
   * (spec §9.3); that close may still land. It covers the gate's close, `POST closeUrl`, and the client's own close
   * through `rpc`, from its sending to its confirmation. Default 60,000: longer than the facilitator's wait for a close to
   * confirm before it answers (30 s by default). A whole number from 1 to 2,147,483,647.
   */
  readonly closeRequestTimeoutMs?: number;
  /**
   * A node, for the last step of the close fallback chain: a close the client sends to the chain itself, its fee paid by
   * the signer, which must hold SOL for it (spec §9.1, §9.3). With one, the client checks with its own read of the
   * session account a gate's or a facilitator's word that the session is closed. Without one, a session that neither the
   * gate nor the facilitator can close runs to the end of its paid time. The client's requests to it have the same time
   * limits as its other requests (`requestTimeoutMs`, `closeRequestTimeoutMs`), whatever the node's transport does.
   */
  readonly rpc?: Rpc<SolanaRpcApi>;
  /**
   * Funds every open and top-up from a recurring delegation that `owner` granted this signer on the Subscriptions &
   * Allowances program (spec §10), instead of from the signer's own USDC. Refunds go back to the owner. `nonce` names the
   * delegation, default 0. With `rpc`, the client reads the allowance before it signs and refuses a payment it cannot
   * fund. A read of the node that fails refuses the payment too: the client does not sign what it could not check.
   * Without `rpc`, such a payment is refused by the facilitator's simulation, as `simulation_failed`. The policy's limits
   * apply as well.
   */
  readonly allowance?: { readonly owner: Address; readonly nonce?: bigint };
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const describeBody = (body: unknown) => (typeof body === "string" ? body : JSON.stringify(body));

/** Whether a gate's answer body says the session is in outage (spec §7.3). */
const isResourceUnavailable = (body: unknown) => (body as { error?: unknown } | undefined)?.error === "resource_unavailable";

/** An error's message, with its cause's: `fetch` reports a host that cannot be reached as "fetch failed", and why in its cause. */
const describeError = (error: unknown): string =>
  error instanceof Error ? `${error.message}${error.cause instanceof Error ? `: ${error.cause.message}` : ""}` : String(error);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const DEFAULT_CLOSE_WAIT_SECONDS = 180;
const DEFAULT_CLOSE_POLL_MS = 1_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_CLOSE_REQUEST_TIMEOUT_MS = 60_000;
/**
 * The fee of a transaction with one signature. A fee payer may not drop below the rent-exempt minimum, so a signer must
 * hold this on top of it to send a close of its own.
 */
const SIGNATURE_FEE_LAMPORTS = 5_000n;
/** How the `Closed` event of the client's own close is read while the node does not return the transaction yet. */
const EVENT_READ_RETRY = { attempts: 5, delayMs: 200 };

/**
 * The running session at `session`, read at `confirmed`, or undefined if no account of the program is there, or if a close
 * has ended the session: its account then stays while a share waits (spec §4.3). Anyone can send lamports to the address
 * of a closed session (S12), which leaves a wallet there, not a session. The read is given up when `limit.abortSignal`
 * fires.
 */
async function readOwnSession(rpc: Rpc<SolanaRpcApi>, session: Address, limit: { readonly abortSignal: AbortSignal }): Promise<Session | undefined> {
  const account = await fetchEncodedAccount(rpc, session, { commitment: "confirmed", ...limit });
  if (!account.exists || account.programAddress !== STINT_PROGRAM_ADDRESS) return undefined;
  const stored = decodeSession(account).data;
  return hasEnded(stored) ? undefined : stored;
}

/**
 * What `promise` gives, or undefined if it has not settled within `ms`: for the scheme package's helpers, which make
 * several requests to the node and take no abort signal. A request still running then is left to finish, unread.
 */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The signature of a base64 wire transaction: its fee payer's, which the chain knows the transaction by. */
const signatureOf = (wire: string): string => getSignatureFromTransaction(getTransactionDecoder().decode(getBase64Encoder().encode(wire)));

/**
 * Whether the node answered with a JSON-RPC error, which `@solana/kit` reports as a `SolanaError` carrying the error's
 * own code, negative in JSON-RPC: a transaction refused so was not taken. Any other failure of a request (no answer in
 * time, a connection that drops, an HTTP error) leaves open whether the node took it.
 */
const refusedByNode = (error: unknown): boolean => isSolanaError(error) && error.context.__code < 0;

/** An amount as the gate reports it, in base units, or undefined for anything but digits: an agent reads what it goes into. */
const reportedAmount = (value: unknown): string | undefined => (typeof value === "string" && /^\d+$/.test(value) ? value : undefined);

/**
 * A close's amounts as a receipt reports them, from the fields of an answer to it, each absent when it is not known. The
 * answer is another party's word: when one amount it gives is not one, none is reported, since the close went through all
 * the same, and the others could mislead.
 */
function amountsFrom(answer: { readonly paid?: unknown; readonly refunded?: unknown; readonly waiting?: unknown }): Pick<CloseReceipt, "paid" | "refunded" | "waiting"> {
  const { paid, refunded } = answer;
  const waiting = answer.waiting as Partial<WaitingPayouts> | null | undefined;
  const given = [paid, refunded, ...(waiting === undefined ? [] : [waiting?.refund ?? null, waiting?.receiver ?? null])].filter((value) => value !== undefined);
  if (given.some((value) => reportedAmount(value) === undefined)) return {};
  return {
    ...(paid === undefined ? {} : { paid: BigInt(paid as string) }),
    ...(refunded === undefined ? {} : { refunded: BigInt(refunded as string) }),
    ...(waiting ? { waiting: { refund: BigInt(waiting.refund!), receiver: BigInt(waiting.receiver!), until: Number(waiting.until) } } : {}),
  };
}

const amountsOf = (event: ClosedEvent) => amountsFrom(closeAmountsOf(event));

/** A refund that waits, as an error says it, after the amounts. */
const refundWaits = (refund: string) => `, and ${refund} base units of the refund wait for a claim, because a token account is closed or frozen`;

/**
 * The amounts of a close that another party sent, as the error of a later close says them. `early`: it came before
 * `paid_until`. What a later one leaves the buyer has no deadline (spec §4.3).
 */
function describeAmounts({ paid, refunded, waiting }: CloseAmounts, early: boolean): string {
  const until = waiting && `; ${early ? `from ${new Date(waiting.until * 1000).toISOString()} on` : "at any time"} they may go to the seller`;
  return `paid ${paid}, refunded ${refunded}${waiting && waiting.refund !== "0" ? `${refundWaits(waiting.refund)}${until}` : ""}`;
}

/** The longest delay Node's timers keep: `AbortSignal.timeout` takes up to 2^32 - 1, but fires at once past this. */
const MAX_TIME_LIMIT_MS = 2_147_483_647;

/** A time limit or a delay as Node's timers keep it, whole milliseconds up to `MAX_TIME_LIMIT_MS`, checked when the client is created. */
function timeLimitMs(name: string, value: number | undefined, fallback: number): number {
  const ms = value ?? fallback;
  if (!Number.isInteger(ms) || ms < 1 || ms > MAX_TIME_LIMIT_MS) {
    throw new RangeError(`${name} must be a whole number of milliseconds from 1 to ${MAX_TIME_LIMIT_MS}: got ${ms}`);
  }
  return ms;
}

/** Whether a request was given up at its time limit (`AbortSignal.timeout`), rather than refused. */
const timedOut = (error: unknown) => error instanceof Error && error.name === "TimeoutError";

/**
 * The `code`s of the causes `fetch` fails with when it cannot connect: a connection refused, a name not resolved, a host
 * or a network not reachable, or no connection within the transport's own time limit.
 */
const CONNECT_FAILURES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * Whether a request failed before it was sent: `fetch` could not connect. Any other failure, such as a connection that
 * drops once the request is written (`other side closed`), may have delivered it.
 */
const neverSent = (error: unknown): boolean =>
  error instanceof Error && CONNECT_FAILURES.has(String((error.cause as { code?: unknown } | null | undefined)?.code));

/** The receipt of a close whose answer reports it: the gate's `200`, or the facilitator's successful sponsored close. */
function receiptFrom(body: unknown, via: CloseVia): CloseReceipt {
  const answer = body as Parameters<typeof amountsFrom>[0] & { transaction: string };
  return { ...amountsFrom(answer), transaction: answer.transaction, via };
}

/**
 * What one step of the close fallback chain came to (spec §9.3). `pending`, on a step that did not close the session, is
 * a close it sent that may still land; `unanswered`, a close it sent whose request had no answer, which may land too.
 */
type CloseStep =
  | { readonly kind: "closed"; readonly receipt: CloseReceipt }
  /** A check found the session closed. */
  | { readonly kind: "gone"; readonly reason: string; readonly pending?: CloseReceipt }
  /** The step did not close the session. */
  | { readonly kind: "next"; readonly reason: string; readonly pending?: CloseReceipt; readonly unanswered?: true };

/** The buyer's runtime (spec §9.4). It needs only a signer: no SOL and no node access (spec §9.1). */
export function createStintClient(options: ClientOptions): StintClient {
  const now = options.now ?? Date.now;
  const closePollMs = timeLimitMs("closePollMs", options.closePollMs, DEFAULT_CLOSE_POLL_MS);
  const closeWaitSeconds = options.policy.closeWaitSeconds ?? DEFAULT_CLOSE_WAIT_SECONDS;
  // A wait that is not a positive, finite number of seconds would never end (`NaN`, `Infinity`), or would not wait at all.
  if (!Number.isFinite(closeWaitSeconds) || closeWaitSeconds <= 0) {
    throw new RangeError(`closeWaitSeconds must be a positive, finite number of seconds: got ${closeWaitSeconds}`);
  }
  const requestTimeoutMs = timeLimitMs("requestTimeoutMs", options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  const closeRequestTimeoutMs = timeLimitMs("closeRequestTimeoutMs", options.closeRequestTimeoutMs, DEFAULT_CLOSE_REQUEST_TIMEOUT_MS);
  /** A read of the client's node, given up after `requestTimeoutMs`: the default transport of `@solana/kit` never gives up. */
  const readLimit = () => ({ abortSignal: AbortSignal.timeout(requestTimeoutMs) });
  const funding: FundingSource = options.allowance
    ? { kind: "allowance", owner: options.allowance.owner, nonce: options.allowance.nonce ?? 0n }
    : OWN_FUNDS;

  /** With an allowance and a node, refuses a payment of `amount` that the allowance cannot fund, before anything is signed. */
  async function checkAllowance(mint: Address, amount: bigint): Promise<void> {
    if (funding.kind !== "allowance" || !options.rpc) return;
    const report = await readAllowance(options.rpc, { owner: funding.owner, agent: options.signer.address, mint, nonce: funding.nonce }, readLimit());
    const why = allowanceShortfall(report, amount);
    if (why) throw new StintError(`The allowance cannot fund this payment: ${why}`);
  }

  /** What a refusal says when the payment came from an allowance and the chain refused it (spec §10.3). */
  const refusalHint = (body: unknown): string =>
    funding.kind === "allowance" && (body as { error?: unknown } | undefined)?.error === "simulation_failed"
      ? " (with an allowance, this is how a payment it cannot fund is refused: used up for the period, expired or revoked, or the owner's balance too low)"
      : "";

  const ledger: { readonly at: number; readonly amount: bigint }[] = [];
  const locked = () => {
    const since = now() - options.policy.budget.periodSeconds * 1000;
    return ledger.filter((entry) => entry.at > since).reduce((sum, entry) => sum + entry.amount, 0n);
  };

  /**
   * Locks `amount` in the period budget, and returns what unlocks it. It is called in the same synchronous step as the
   * policy check, so that concurrent payments cannot both pass against the same locked amount. Once signed, a payment may
   * land whatever the answer, so the amount stays locked unless the gate refused the payment before settlement.
   */
  function reserve(amount: bigint): () => void {
    const entry = { at: now(), amount };
    ledger.push(entry);
    return () => {
      const index = ledger.indexOf(entry);
      if (index >= 0) ledger.splice(index, 1);
    };
  }

  /** The offers the gate answers a first request with: a 402 (spec §5.1). */
  async function offersFrom(endpoint: string): Promise<PaymentRequired> {
    const first = await fetch(endpoint, { method: "POST" });
    if (first.status !== 402) {
      const body = await readBody(first);
      // A session in outage is refused before anything is offered (the same answer as a refused top-up).
      if (first.status === 503 && isResourceUnavailable(body)) {
        throw new StintError(`The resource is unavailable: the gate refused the request: ${describeBody(body)}`, 503, body);
      }
      throw new StintError(`Expected 402 from ${endpoint}, got ${first.status}: ${describeBody(body)}`, first.status, body);
    }
    const header = first.headers.get(HEADERS.paymentRequired);
    const required = (header ? decodePaymentRequiredHeader(header) : await first.json()) as PaymentRequired;
    if (required.x402Version !== X402_VERSION) throw new StintError(`x402Version ${required.x402Version} is not supported`);
    return required;
  }

  /** Sends a payment, its `PAYMENT-SIGNATURE` header already encoded, and returns the gate's answer. */
  async function send(endpoint: string, signature: string): Promise<{ status: number; body: unknown }> {
    const response = await fetch(endpoint, { method: "POST", headers: { [HEADERS.paymentSignature]: signature } });
    return { status: response.status, body: await readBody(response) };
  }

  function sessionFrom(
    gateUrl: string,
    opened: { session: string; paidUntil: number; wsUrl: string },
    offer: ElapsedRequirements,
    deposit: bigint,
  ): StintSession {
    const audience = new URL(gateUrl).origin;
    const token = (purpose: TokenPurpose) => createSessionToken(options.signer, { session: opened.session, audience, purpose });
    let closed = false;
    let paidUntil = opened.paidUntil;
    let cost = deposit;
    /** The close fallback chain in flight: overlapping calls of `close()` share it. */
    let closing: Promise<CloseReceipt> | undefined;

    /**
     * The close fallback chain (spec §9.3): the gate's close, then the facilitator's sponsored close through the offer's
     * `closeUrl`, then a close the client sends to the chain itself. A step that finds the session closed ends the chain,
     * since a close from an earlier step can land late: a close that an earlier step passed on is then the receipt. With
     * an `rpc`, the gate's or the facilitator's word that the session is closed is checked with the client's own read
     * (`stillOpen`): the chain goes on only if the chain still shows the session. When no step closes the session, it runs
     * to the end of its paid time.
     */
    async function closeWithFallbacks(): Promise<CloseReceipt> {
      const passed: string[] = [];
      const pending: CloseReceipt[] = [];
      let unanswered = 0;
      for (const step of [closeThroughGate, closeThroughFacilitator, closeOnChain]) {
        const outcome = await step();
        if (outcome.kind === "closed") return outcome.receipt;
        if (outcome.pending) pending.push(outcome.pending);
        if (outcome.kind === "gone" && (step === closeOnChain || !(await stillOpen()))) return alreadyClosed(pending);
        if (outcome.kind === "next" && outcome.unanswered) unanswered += 1;
        passed.push(outcome.reason);
      }
      throw notClosed(passed, pending, unanswered);
    }

    /**
     * Whether the client's own read still finds the session (spec §9.3), to check a gate's or a facilitator's word that it
     * is closed. False without an `rpc`, and when the read fails or has no answer within `requestTimeoutMs`: the seller's
     * word then stands.
     */
    async function stillOpen(): Promise<boolean> {
      if (!options.rpc) return false;
      return readOwnSession(options.rpc, address(opened.session), readLimit()).then(
        (stored) => stored !== undefined,
        () => false,
      );
    }

    /**
     * The session is closed. A close passed on by an earlier step is the receipt: with the client's `rpc`, the one the
     * chain shows landed (`findClose`), with its amounts; without it, while the chain shows no close yet, or when the
     * lookup cannot be read within `requestTimeoutMs`, the latest, without amounts. With none passed on, or when the close
     * that landed is none of them, another party closed the session: that is reported, with the amounts the chain shows and
     * what waits, and the session counts as closed.
     */
    async function alreadyClosed(pending: readonly CloseReceipt[]): Promise<CloseReceipt> {
      let mine = pending.at(-1);
      const landed = options.rpc && (await within(findClose(options.rpc, address(opened.session)), requestTimeoutMs).catch(() => undefined));
      if (landed && mine) {
        const match = pending.find((close) => close.transaction === landed.signature);
        mine = match && { ...match, ...amountsOf(landed.event) };
      }
      if (mine) return mine;
      closed = true;
      if (!landed) throw new StintError("The session is already closed", 404);
      const amounts = closeAmountsOf(landed.event);
      throw new StintError(`The session is already closed: ${describeAmounts(amounts, landed.event.at < landed.event.paidUntil)}`, 404, { ...amounts, transaction: landed.signature });
    }

    /**
     * No step closed the session: why each was passed over, the closes sent that may still land (`pending`, named, and
     * `unanswered` more, whose requests had no answer), and what that costs.
     */
    function notClosed(passed: readonly string[], pending: readonly CloseReceipt[], unanswered: number): StintError {
      const sent = pending.map((close) => `${close.transaction} (${close.via})`).join(", ");
      const named = pending.length === 0 ? "" : pending.length === 1 ? ` A close sent may still land: ${sent}.` : ` Closes sent may still land: ${sent}.`;
      const mayLand = pending.length + unanswered;
      const lands = mayLand === 0 ? "" : mayLand === 1 ? "that close lands or " : "one of those closes lands or ";
      return new StintError(
        `The session could not be closed: ${passed.join("; ")}.${named} ` +
          `It runs to the end of its paid time, which is charged in full, unless ${lands}a later close succeeds`,
      );
    }

    /**
     * Step 1: the gate's close. `200` is the receipt, and a `202` is waited for. Any other answer moves the chain on, as
     * does a gate that cannot be reached or does not answer within `closeRequestTimeoutMs`: a `404` (it does not track the
     * session, as after a restart), a `5xx`, and a `401` (a token it refuses, say from a skewed clock). A connection that
     * is refused means the close was never sent; one that drops once it was sent, like no answer, leaves a close that may
     * still land.
     */
    async function closeThroughGate(): Promise<CloseStep> {
      const authorization = `Bearer ${await token("close")}`;
      let status: number;
      let body: unknown;
      try {
        const response = await fetch(`${gateUrl}/sessions/${opened.session}/close`, {
          method: "POST",
          headers: { authorization },
          signal: AbortSignal.timeout(closeRequestTimeoutMs),
        });
        status = response.status;
        body = await readBody(response);
      } catch (error) {
        if (timedOut(error)) {
          return { kind: "next", reason: `the gate did not answer its close within ${closeRequestTimeoutMs} ms, and that close may still land`, unanswered: true };
        }
        if (neverSent(error)) return { kind: "next", reason: `the gate cannot be reached (${describeError(error)})` };
        const reason = `the connection to the gate dropped after its close was sent, and that close may still land (${describeError(error)})`;
        return { kind: "next", reason, unanswered: true };
      }
      if (status === 200) return { kind: "closed", receipt: receiptFrom(body, "gate") };
      if (status === 202) return awaitGateClose(body);
      return { kind: "next", reason: `the gate answered ${status}: ${describeBody(body)}` };
    }

    /**
     * The gate's close is pending (`202`): its status is read every `closePollMs` until it answers `404 unknown_session`,
     * for at most `closeWaitSeconds`. That answer means the session is closed, and the pending close is the receipt,
     * without amounts; another `404`, such as a proxy's, is not the gate's word and is waited out. Past the wait the chain
     * moves on, passing the pending close on, and the next step first checks that the session is still open.
     */
    async function awaitGateClose(body: unknown): Promise<CloseStep> {
      const transaction = (body as { transaction?: unknown } | null)?.transaction;
      const still = typeof transaction === "string" ? { pending: { transaction, via: "gate" as const } } : {};
      const deadline = Date.now() + closeWaitSeconds * 1000;
      for (;;) {
        try {
          const response = await fetch(`${gateUrl}/sessions/${opened.session}`, { signal: AbortSignal.timeout(requestTimeoutMs) });
          const answer = await readBody(response);
          if (response.status === 404 && (answer as { error?: unknown } | null)?.error === "unknown_session") {
            return { kind: "gone", reason: "the gate's status finds no session", ...still };
          }
        } catch {
          // A gate that cannot be reached now may answer at the next read.
        }
        if (Date.now() >= deadline) {
          return { kind: "next", reason: `the gate's close stayed pending for ${closeWaitSeconds} s`, ...still };
        }
        await sleep(closePollMs);
      }
    }

    /**
     * Step 2: the facilitator's sponsored close (spec §6.1, §9.3). `GET closeUrl?session=` says whether the session is
     * still open (`404 unknown_session`: it is closed) and gives the fee payer, a blockhash and the session's fields. The
     * client builds the close from them, signs it as the session's authority, and posts it. A refusal with
     * `unknown_session` means the session is closed too: another close, such as the gate's pending one, landed between the
     * `GET` and the `POST`. Any other failure moves the chain on: the facilitator cannot be reached or does not answer in
     * time, answers something else, or does not close it. A `POST` with no answer, or whose connection drops once it was
     * sent, leaves a close that may still land.
     */
    async function closeThroughFacilitator(): Promise<CloseStep> {
      const closeUrl = offer.extra.closeUrl;
      try {
        const lookup = await fetch(`${closeUrl}?session=${opened.session}`, { signal: AbortSignal.timeout(requestTimeoutMs) });
        const found = await readBody(lookup);
        if (lookup.status === 404 && (found as { error?: unknown } | null)?.error === "unknown_session") {
          return { kind: "gone", reason: "GET closeUrl finds no session" };
        }
        const info = lookup.status === 200 ? readCloseInfo(found) : undefined;
        if (!info) return { kind: "next", reason: `GET closeUrl answered ${lookup.status}: ${describeBody(found)}` };
        // Refuses a body that describes another session or program, or names this signer as the fee payer (spec S14).
        const transaction = await buildSponsoredClose(info, { session: address(opened.session), closer: options.signer });
        let posted: Response;
        let answer: SponsoredCloseResponse;
        try {
          posted = await fetch(closeUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ transaction }),
            signal: AbortSignal.timeout(closeRequestTimeoutMs),
          });
          // The time limit runs on while the answer is read: an answer started and never finished is no answer.
          answer = (await readBody(posted)) as SponsoredCloseResponse;
        } catch (error) {
          if (timedOut(error)) {
            const reason = `the facilitator did not answer its close within ${closeRequestTimeoutMs} ms, and that close may still land`;
            return { kind: "next", reason, unanswered: true };
          }
          if (neverSent(error)) throw error;
          const reason = `the connection to the facilitator dropped after its close was sent, and that close may still land (${describeError(error)})`;
          return { kind: "next", reason, unanswered: true };
        }
        if (posted.status === 200 && answer.success) return { kind: "closed", receipt: receiptFrom(answer, "sponsored") };
        if (posted.status === 200 && !answer.success && answer.errorReason === "unknown_session") {
          return { kind: "gone", reason: "POST closeUrl finds no session" };
        }
        const reason = `the facilitator did not close it (HTTP ${posted.status}: ${describeBody(answer)})`;
        // A close the facilitator sent and could not confirm may still land: if a later check finds the session closed, it is the receipt.
        const unconfirmed = posted.status === 200 && !answer.success && answer.errorReason === "settlement_pending";
        return { kind: "next", reason, ...(unconfirmed ? { pending: { transaction: answer.transaction, via: "sponsored" as const } } : {}) };
      } catch (error) {
        return { kind: "next", reason: `the facilitator's sponsored close failed (${describeError(error)})` };
      }
    }

    /**
     * Step 3: a close of the client's own, sent with its `rpc`, its fee paid by the signer (spec §9.1, §9.3). The session
     * account is read first: no running session of the program at the address means it is closed, which ends the chain. The
     * signer must hold the fee on top of a rent-exempt balance. The close is a `Standard` close by the authority, built
     * from the stored fields, and nothing else. Each read is given up after `requestTimeoutMs`, which moves the chain on
     * before anything is sent; the send and the wait for its confirmation, after `closeRequestTimeoutMs` together.
     *
     * The close is named by its signature, the fee payer's, known before the send. One the node refuses with an error
     * answer was not taken: the close failed. One that does not confirm moves the chain on; one still pending is passed
     * on, and so is one the node may have taken whose sending or confirmation cannot be read in time, since it may still
     * land. A confirmed close is the receipt even when its `Closed` event cannot be read: it then has no amounts.
     */
    async function closeOnChain(): Promise<CloseStep> {
      const rpc = options.rpc;
      if (!rpc) return { kind: "next", reason: "the client has no rpc to send a close of its own" };
      /** A close the node may have taken. */
      let signature: string | undefined;
      try {
        const stored = await readOwnSession(rpc, address(opened.session), readLimit());
        if (!stored) return { kind: "gone", reason: "the chain holds no session at its address" };
        const { value: lamports } = await rpc.getBalance(options.signer.address, { commitment: "confirmed" }).send(readLimit());
        const needed = SIGNATURE_FEE_LAMPORTS + (await rpc.getMinimumBalanceForRentExemption(0n, { commitment: "confirmed" }).send(readLimit()));
        if (lamports < needed) {
          return {
            kind: "next",
            reason: `the signer holds ${lamports} lamports, less than the fee of a close of its own on top of a rent-exempt balance (${needed})`,
          };
        }
        const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send(readLimit());
        const transaction = await buildCloseTransaction({
          session: address(opened.session),
          stored,
          closer: options.signer,
          // The signer pays the fee: the one signature covers both roles.
          feePayer: options.signer.address,
          lifetime,
          kind: CloseKind.Standard,
        });
        // The send and the wait for its confirmation share one time limit.
        const giveUpAt = Date.now() + closeRequestTimeoutMs;
        signature = signatureOf(transaction);
        try {
          await rpc
            .sendTransaction(transaction as Base64EncodedWireTransaction, { encoding: "base64", preflightCommitment: "confirmed" })
            .send({ abortSignal: AbortSignal.timeout(closeRequestTimeoutMs) });
        } catch (error) {
          // An error answer: the node refused the close without taking it, so it cannot land.
          if (refusedByNode(error)) return { kind: "next", reason: `the client's own close failed (${describeError(error)})` };
          throw error;
        }
        // The wait is given the time left, in place of its own default; `within` still ends it if a read hangs.
        const left = Math.max(0, giveUpAt - Date.now());
        const confirmation =
          (await within(waitForConfirmation(rpc, signature, lifetime.blockhash, left), left)) ?? `not confirmed within ${closeRequestTimeoutMs} ms`;
        if (confirmation !== "confirmed") {
          const still = confirmation === "expired" ? {} : { pending: { transaction: signature, via: "unilateral" as const } };
          return { kind: "next", reason: `the client's own close ${signature} is ${confirmation}`, ...still };
        }
        const event = await within(fetchClosedEvent(rpc, signature, EVENT_READ_RETRY), requestTimeoutMs).catch(() => undefined);
        return { kind: "closed", receipt: { ...(event ? amountsOf(event) : {}), transaction: signature, via: "unilateral" } };
      } catch (error) {
        // A close the node may have taken, and that did not fail on the chain, may still land: its signature is passed on.
        if (signature && !(error instanceof TransactionFailedError)) {
          const reason = `the client's own close ${signature} was sent, but its confirmation could not be read (${describeError(error)})`;
          return { kind: "next", reason, pending: { transaction: signature, via: "unilateral" } };
        }
        if (timedOut(error)) return { kind: "next", reason: `the client sent no close of its own: its node did not answer within ${requestTimeoutMs} ms` };
        return { kind: "next", reason: `the client's own close failed (${describeError(error)})` };
      }
    }

    const session: StintSession = {
      id: address(opened.session),
      gateUrl,
      get paidUntil() {
        return paidUntil;
      },
      wsUrl: opened.wsUrl,
      get cost() {
        return cost;
      },
      async connect() {
        const socket = new WebSocket(opened.wsUrl, { headers: { authorization: `Bearer ${await token("connect")}` } });
        await new Promise<void>((resolve, reject) => {
          socket.once("open", () => resolve());
          socket.once("unexpected-response", (_, response) =>
            reject(new StintError(`The gate refused the connection (HTTP ${response.statusCode})`, response.statusCode)),
          );
          socket.once("error", reject);
        });
        return socket;
      },
      async topUp({ seconds }) {
        if (closed) throw new StintError("The session is closed");
        const endpoint = `${gateUrl}/sessions/${opened.session}/top-up?seconds=${seconds}`;
        const required = await offersFrom(endpoint);
        // The entry is echoed exactly as received: the object decoded from the gate's response.
        const entry = required.accepts
          .map(readElapsedRequirements)
          .find((candidate) => candidate?.extra.action === "topUp" && candidate.extra.seconds === seconds);
        // Once its end timer has fired, the gate answers with offers for a new session only, and says why.
        if (!entry) {
          const expired = required.error === "session_expired";
          throw new StintError(expired ? "The session's paid time has run out: it cannot be extended" : `No top-up offer for ${seconds} s`, 402, required);
        }
        const check = checkTopUp(options.policy, entry, seconds, {
          opened: offer,
          session: session.id,
          sessionTotal: cost,
          locked: locked(),
          signer: options.signer.address,
        });
        if (!check.ok) throw new StintError(`Policy refuses the top-up: ${check.reason}`);
        // Reserved in the same synchronous step as the check, against the period budget and maxPerSession alike.
        const release = reserve(check.amount);
        cost += check.amount;
        const undo = () => {
          release();
          cost -= check.amount;
        };
        let signature: string;
        try {
          await checkAllowance(address(entry.asset), check.amount);
          const transaction = await buildTopUpTransaction({ requirements: entry, authority: options.signer, decimals: check.decimals, funding });
          const payload: PaymentPayload = {
            x402Version: X402_VERSION,
            resource: required.resource,
            accepted: entry,
            payload: { type: "topUp", transaction },
          };
          signature = encodePaymentSignatureHeader(payload);
        } catch (error) {
          undo(); // nothing was sent
          throw error;
        }
        const answer = await send(endpoint, signature);
        // Releasing the reservation matches what was spent: a 400 or a 402 refuses a payment that is not settled, and a
        // 404 comes before the route looks at a payment, or, after a settled top-up, only when the session closed once
        // the top-up had landed, a close that refunds what the session had not used, the top-up included.
        if (answer.status === 400 || answer.status === 402 || answer.status === 404) {
          undo();
          throw new StintError(`The gate refused the top-up: ${describeBody(answer.body)}${refusalHint(answer.body)}`, answer.status, answer.body);
        }
        // A session in outage is refused before the payment settles: nothing was spent.
        if (answer.status === 503 && isResourceUnavailable(answer.body)) {
          undo();
          throw new StintError(`The resource is unavailable: the gate refused the top-up before it settled: ${describeBody(answer.body)}`, 503, answer.body);
        }
        if (answer.status !== 200) {
          throw new StintError(`The top-up is not confirmed (HTTP ${answer.status}); the payment may still land`, answer.status, answer.body);
        }
        const toppedUp = answer.body as { paidUntil: number };
        paidUntil = Math.max(paidUntil, toppedUp.paidUntil);
        return { paidUntil: toppedUp.paidUntil, cost: check.amount };
      },
      async status() {
        const response = await fetch(`${gateUrl}/sessions/${opened.session}`);
        const body = await readBody(response);
        if (response.status === 404) throw new StintError("The session is closed, or was never opened", 404, body);
        if (response.status !== 200) throw new StintError(`Status failed (HTTP ${response.status}): ${describeBody(body)}`, response.status, body);
        return body as SessionStatus;
      },
      async close() {
        // A session closed through this client, or found closed, is not closed again.
        if (closed) throw new StintError("The session is already closed", 404);
        // Overlapping calls share one chain: two chains would each send a close, and only one can land.
        closing ??= closeWithFallbacks().finally(() => {
          closing = undefined;
        });
        const receipt = await closing;
        closed = true;
        return receipt;
      },
      async [Symbol.asyncDispose]() {
        if (!closed) await session.close();
      },
    };
    return session;
  }

  return {
    remainingBudget: () => options.policy.budget.amount - locked(),
    funding,
    async allowance() {
      if (funding.kind !== "allowance" || !options.rpc) return undefined;
      const mint = (options.policy.assets ?? [USDC_DEVNET])[0]!.mint;
      return readAllowance(options.rpc, { owner: funding.owner, agent: options.signer.address, mint, nonce: funding.nonce }, readLimit());
    },

    async open(url, { seconds } = {}) {
      const gateUrl = url.replace(/\/+$/, "");
      const endpoint = `${gateUrl}/sessions${seconds === undefined ? "" : `?seconds=${seconds}`}`;
      const required = await offersFrom(endpoint);

      // The entry is echoed exactly as received: the object decoded from the gate's response.
      const offer = required.accepts
        .map(readElapsedRequirements)
        .find((entry) => entry?.extra.action === "open" && (seconds === undefined || entry.extra.seconds === seconds));
      if (!offer) throw new StintError(`No elapsed offer${seconds === undefined ? "" : ` for ${seconds} s`}`);
      const check = checkOffer(options.policy, offer, seconds ?? offer.extra.seconds, locked(), options.signer.address);
      if (!check.ok) throw new StintError(`Policy refuses the offer: ${check.reason}`);

      // Reserved in the same synchronous step as the check, so that concurrent opens cannot both pass against the same
      // locked amount.
      const release = reserve(check.amount);
      let built: Awaited<ReturnType<typeof buildOpenTransaction>>;
      let signature: string;
      try {
        await checkAllowance(address(offer.asset), check.amount);
        built = await buildOpenTransaction({ requirements: offer, authority: options.signer, decimals: check.decimals, funding });
        const payload: PaymentPayload = {
          x402Version: X402_VERSION,
          resource: required.resource,
          accepted: offer,
          payload: { type: "open", transaction: built.transaction, session: built.session },
        };
        signature = encodePaymentSignatureHeader(payload);
      } catch (error) {
        release(); // nothing was sent
        throw error;
      }
      const answer = await send(endpoint, signature);
      if (answer.status === 402 || answer.status === 400) {
        release(); // refused before settlement: nothing was charged
        throw new StintError(`The gate refused the payment: ${describeBody(answer.body)}${refusalHint(answer.body)}`, answer.status, answer.body);
      }
      // The open settled, but the resource could not start, so the gate closed the session waiving the minimum, or is
      // closing it (spec §7.1, §7.3). That is final: the client does not poll. Once the close is confirmed with its
      // amounts, only what it paid stays locked in the period budget. While the gate is still closing the session, or
      // when it could not read the close's amounts, the deposit does.
      const failed = (answer.body ?? {}) as { error?: unknown; session?: unknown; paid?: unknown; refunded?: unknown; transaction?: unknown; closing?: unknown; waiting?: { refund?: unknown } };
      if (answer.status === 503 && failed.error === "resource_unavailable" && failed.session === built.session) {
        // What the gate reports is capped at the deposit this open paid: a gate cannot free more of the budget than that.
        const reported = reportedAmount(failed.paid);
        const paid = reported === undefined ? undefined : BigInt(reported) < check.amount ? BigInt(reported) : check.amount;
        if (paid !== undefined) {
          release();
          reserve(paid);
        }
        const waits = reportedAmount(failed.waiting?.refund);
        const outcome =
          paid !== undefined
            ? `closed without the minimum charge (paid ${paid}, refunded ${reportedAmount(failed.refunded) ?? "unknown"}${waits !== undefined && waits !== "0" ? refundWaits(waits) : ""})`
            : failed.closing === true
              ? "the gate is closing it without the minimum charge"
              : `closed without the minimum charge in transaction ${String(failed.transaction)}`;
        throw new StintError(`The resource is unavailable: session ${built.session} was opened, then ${outcome}`, 503, answer.body);
      }
      if (answer.status !== 201) {
        throw new StintError(`The open is not confirmed (HTTP ${answer.status}); the payment may still land`, answer.status, answer.body);
      }
      const opened = answer.body as { session: string; paidUntil: number; wsUrl: string };
      if (opened.session !== built.session) throw new StintError("The gate reported another session", 201, answer.body);
      return sessionFrom(gateUrl, opened, offer, check.amount);
    },
  };
}
