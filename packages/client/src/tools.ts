import type { WebSocket } from "ws";
import { StintError, type CloseReceipt, type StintClient, type StintSession, type WaitingShares } from "./client.js";

export class ToolError extends Error {
  override name = "ToolError";
}

export interface Tool<I, O> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  run(input: I): Promise<O>;
}

export interface OpenInput {
  readonly url: string;
  readonly seconds?: number;
  readonly reason: string;
}
export interface OpenOutput {
  readonly sessionId: string;
  readonly paidUntil: number;
  readonly cost: string;
  readonly remainingBudget: string;
}
export interface SendInput {
  readonly sessionId: string;
  readonly message: unknown;
}
export interface ReceiveInput {
  readonly sessionId: string;
  readonly max?: number;
  readonly timeoutSeconds: number;
  readonly match?: Record<string, unknown>;
}
export interface ReceiveOutput {
  readonly messages: unknown[];
  readonly timedOut: boolean;
}
export interface CloseInput {
  readonly sessionId: string;
}
/** What a close could not pay, in base units, and what to do about a refund that waits. */
export interface WaitingOutput {
  readonly refund: string;
  readonly receiver: string;
  /** ISO 8601; absent when the answer to the close gave no valid time. */
  readonly until?: string;
  readonly note: string;
}
/**
 * `paid` and `refunded` are absent when the session is closed but the close's amounts could not be read: `note` then says
 * so, since a refund may wait. With the amounts, `waiting` is absent when nothing waits.
 */
export interface CloseOutput {
  readonly paid?: string;
  readonly refunded?: string;
  readonly waiting?: WaitingOutput;
  readonly note?: string;
  readonly transaction: string;
}

export interface StatusInput {
  readonly sessionId: string;
}
/** `spent` is what closing the session now would pay the seller, the minimum included; `refundable` is what it would return. */
export interface StatusOutput {
  readonly paidUntil: number;
  readonly timeLeftSeconds: number;
  readonly spent: string;
  readonly refundable: string;
}
export interface TopUpInput {
  readonly sessionId: string;
  readonly seconds: number;
}
/** `paidUntil` is the session's new end, in Unix seconds; `cost` is what this top-up cost, in base units. */
export interface TopUpOutput {
  readonly paidUntil: number;
  readonly cost: string;
}

/** Amounts in base units; times in Unix seconds, on the chain's clock. */
export interface AllowanceOutput {
  readonly funding: "own" | "allowance";
  readonly owner?: string;
  /** `none`: the owner has granted no such allowance, or has revoked it. */
  readonly status?: "active" | "expired" | "notStarted" | "none";
  readonly perPeriod?: string;
  /** Pulled in the current period. A refund does not lower it. */
  readonly pulledThisPeriod?: string;
  readonly leftThisPeriod?: string;
  readonly periodEndsAt?: number;
  /** Absent for an allowance that never expires. */
  readonly expiresAt?: number;
  readonly ownerBalance?: string;
}

export interface CloseAllOutput {
  readonly closed: string[];
  readonly failed: { readonly sessionId: string; readonly error: string }[];
  /** What is known to wait in the closed sessions, for the runtime to say on its way out: no agent is left to. Absent when none is. */
  readonly waiting?: (WaitingOutput & { readonly sessionId: string })[];
  /** The closed sessions whose amounts could not be read, so that a refund may wait in them, with a note to say too. Absent when there is none. */
  readonly amountsUnknown?: { readonly sessionId: string; readonly note: string }[];
}

export interface SessionTools {
  readonly tools: {
    readonly stint_open_session: Tool<OpenInput, OpenOutput>;
    readonly stint_session_status: Tool<StatusInput, StatusOutput>;
    readonly stint_top_up: Tool<TopUpInput, TopUpOutput>;
    readonly stint_allowance: Tool<Record<string, never>, AllowanceOutput>;
    readonly stint_send: Tool<SendInput, { ok: true }>;
    readonly stint_receive: Tool<ReceiveInput, ReceiveOutput>;
    readonly stint_close_session: Tool<CloseInput, CloseOutput>;
  };
  /** The close code of the session's connection, once it has closed. */
  closeCode(sessionId: string): number | undefined;
  /**
   * Closes every session still open, for a runtime that is shutting down; none can be opened afterwards. A failure is reported, never thrown.
   * A session the gate has ended (its connection closed with 4402 or 4410) is left alone: it is neither closed nor failed.
   * One it dropped with 4503 (an outage began) is still closed: the gate may not have finished closing it. If that close
   * finds the session already closed (404), it is neither closed nor failed, but what the gate's close left waiting is reported.
   */
  closeAll(): Promise<CloseAllOutput>;
}

interface Live {
  readonly session: StintSession;
  socket?: WebSocket;
  /** The connection in progress, shared by concurrent callers. */
  connecting?: Promise<WebSocket>;
  readonly inbox: unknown[];
  readonly waiters: Set<() => void>;
  closeCode?: number;
  closed: boolean;
  /** The close in flight, shared by every caller, so that a session is never closed twice at once. */
  closing?: Promise<CloseReceipt>;
}

const strict = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const sessionIdSchema = { type: "string", description: "The session's address, from stint_open_session" };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function describeWaiting({ refund, receiver, until }: WaitingShares): WaitingOutput {
  // The gate's word, unchecked: a time that is not one must not cost the agent the receipt of a close that went through.
  const time = new Date(until * 1000);
  const date = Number.isNaN(time.getTime()) ? undefined : time.toISOString();
  const note =
    refund > 0n
      ? `The session is closed, but ${refund} base units could not be refunded: the account the deposit came from, or the session's vault, is closed or frozen. The owner of that account must run \`stint claim\`, which says which it is, and collects them once it can. The seller may be able to claim them instead${date === undefined ? ", after a time" : ` from ${date} on`}, or at once if the paid time had run out when the session closed.`
      : "The session is closed. The seller could not be paid yet, because a token account is closed or frozen: this needs nothing from you.";
  return { refund: refund.toString(), receiver: receiver.toString(), ...(date === undefined ? {} : { until: date }), note };
}

/** What a close's answer says when it has no amounts. */
const AMOUNTS_UNKNOWN =
  "The session is closed, but its amounts could not be read. If a refund was due and does not reach the account the deposit came from, it may be waiting because a token account is closed or frozen: the owner of that account then collects it with `stint claim`.";

/** What a tool adds when it can only say that another party closed the session. */
const REFUND_MAY_WAIT = "If a refund is missing, `stint claim --list` shows the owner of the account the deposit came from whether it waits";

/** The close codes a gate sends only once the session is over on chain (spec §7.4), and what a tool says about each. */
const ENDED_BY_GATE: ReadonlyMap<number, string> = new Map([
  [4402, "The session has ended: the paid time ran out (4402)"],
  [4410, "The session was closed (4410)"],
]);

/**
 * The close code with which a gate drops a connection when an outage begins, or the resource ends the session, before its
 * close confirms (spec §7.4).
 */
const RESOURCE_UNAVAILABLE = 4503;

/**
 * The close codes after which a top-up is refused: those of `ENDED_BY_GATE`, and 4503, which the gate sends when an outage
 * begins, before its close confirms. A session dropped with 4503 may still need a close, so it is not in `ENDED_BY_GATE`.
 */
const NO_TOP_UP: ReadonlyMap<number, string> = new Map([
  ...ENDED_BY_GATE,
  [
    RESOURCE_UNAVAILABLE,
    "The resource is unavailable, or has ended the session: the session is closed, or being closed, without the minimum charge (4503)",
  ],
]);

/** The session tools of spec §9.5, sharing one runtime. */
export function createSessionTools(client: StintClient): SessionTools {
  const live = new Map<string, Live>();
  const opens = new Set<Promise<unknown>>();
  let closing = false;

  const get = (sessionId: unknown): Live => {
    const state = typeof sessionId === "string" ? live.get(sessionId) : undefined;
    if (!state) throw new ToolError(`Unknown session ${String(sessionId)}: open one with stint_open_session`);
    return state;
  };
  const wake = (state: Live) => {
    for (const waiter of state.waiters) waiter();
    state.waiters.clear();
  };
  /** What to tell about a session the gate ended, with nothing left to close, read from its connection's close code; any other code says nothing. */
  const endedByGate = (state: Live): string | undefined =>
    state.closeCode === undefined ? undefined : ENDED_BY_GATE.get(state.closeCode);
  /** Whether the gate dropped the connection when an outage began: its own close may have confirmed by now. */
  const droppedForOutage = (state: Live): boolean => state.closeCode === RESOURCE_UNAVAILABLE;
  /** What to tell when a top-up is refused because of the connection's close code; any other code says nothing. */
  const refusesTopUp = (state: Live): string | undefined =>
    state.closeCode === undefined ? undefined : NO_TOP_UP.get(state.closeCode);

  async function connect(state: Live): Promise<WebSocket> {
    const socket = await state.session.connect();
    socket.on("message", (data) => {
      const text = String(data);
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        message = text;
      }
      state.inbox.push(message);
      wake(state);
    });
    socket.on("close", (code) => {
      state.closeCode = code;
      wake(state);
    });
    state.socket = socket;
    return socket;
  }

  function connected(state: Live): Promise<WebSocket> {
    if (state.socket && state.socket.readyState === state.socket.OPEN) return Promise.resolve(state.socket);
    if (state.closed) return Promise.reject(new ToolError("The session is closed"));
    if (state.connecting) return state.connecting;
    const attempt = connect(state);
    state.connecting = attempt;
    // Cleared once settled, so that a failed attempt can be retried.
    const clear = () => {
      if (state.connecting === attempt) state.connecting = undefined;
    };
    attempt.then(clear, clear);
    return attempt;
  }

  function closeSession(state: Live): Promise<CloseReceipt> {
    if (state.closing) return state.closing;
    // Marked closed within the promise itself, so that whoever awaits it sees the session closed.
    const attempt = state.session.close().then((receipt) => {
      state.closed = true;
      return receipt;
    });
    // Cleared once settled, so that a failed close can be tried again.
    const clear = () => {
      if (state.closing === attempt) state.closing = undefined;
    };
    attempt.then(clear, clear);
    state.closing = attempt;
    return attempt;
  }

  const matches = (message: unknown, match: Record<string, unknown> | undefined) =>
    !match || (isRecord(message) && Object.entries(match).every(([key, value]) => message[key] === value));

  return {
    closeCode: (sessionId) => live.get(sessionId)?.closeCode,
    async closeAll() {
      const outcome: { closed: string[]; failed: { sessionId: string; error: string }[] } = { closed: [], failed: [] };
      const waiting: (WaitingOutput & { sessionId: string })[] = [];
      const amountsUnknown: { sessionId: string; note: string }[] = [];
      const note = (sessionId: string, close: Partial<CloseReceipt> | undefined) => {
        if (close?.waiting) waiting.push({ sessionId, ...describeWaiting(close.waiting) });
        else if (close?.paid === undefined) amountsUnknown.push({ sessionId, note: AMOUNTS_UNKNOWN });
      };
      // No open starts from here on; one still in flight registers its session when it ends: wait for it, or its deposit is orphaned.
      closing = true;
      await Promise.allSettled([...opens]);
      const open = [...live.entries()].filter(([, state]) => !state.closed);
      await Promise.all(
        open.map(async ([sessionId, state]) => {
          // A close already in flight is waited for, not repeated, and is not counted as this one's; if it fails, this tries once more.
          if (state.closing) {
            const receipt = await state.closing.catch(() => undefined);
            if (state.closed) return note(sessionId, receipt);
          }
          // The gate ended it by itself: nothing is left to close, and the gate would answer 404. Not a failure.
          if (endedByGate(state)) return;
          try {
            const receipt = await closeSession(state);
            outcome.closed.push(sessionId);
            note(sessionId, receipt);
          } catch (error) {
            // The gate's outage close had confirmed: the session is gone, as for one ended with 4402 or 4410. Not a failure.
            if (droppedForOutage(state) && error instanceof StintError && error.status === 404) {
              // Its body has the amounts of the close the chain shows, if the client could read them.
              return note(sessionId, error.body as Partial<CloseReceipt> | undefined);
            }
            outcome.failed.push({ sessionId, error: error instanceof Error ? error.message : String(error) });
          }
        }),
      );
      return { ...outcome, ...(waiting.length === 0 ? {} : { waiting }), ...(amountsUnknown.length === 0 ? {} : { amountsUnknown }) };
    },
    tools: {
      stint_open_session: {
        name: "stint_open_session",
        description:
          "Opens a paid, time-boxed session on a seller's resource. The deposit is held in escrow; only the time used is paid. Close it with stint_close_session as soon as your task is done.",
        inputSchema: strict(
          {
            url: { type: "string", description: "The seller's gate URL" },
            seconds: { type: "integer", minimum: 1, description: "How long to buy; omit to take the seller's default" },
            reason: { type: "string", description: "Why the session is needed" },
          },
          ["url", "reason"],
        ),
        async run(input) {
          if (closing) throw new ToolError("The session runtime is shutting down: no new session can be opened");
          // Tracked until its session is registered, so that `closeAll` can wait for an open that is in flight.
          const work = (async () => {
            const session = await client.open(input.url, input.seconds === undefined ? {} : { seconds: input.seconds });
            live.set(session.id, { session, inbox: [], waiters: new Set(), closed: false });
            return {
              sessionId: session.id,
              paidUntil: session.paidUntil,
              cost: session.cost.toString(),
              remainingBudget: client.remainingBudget().toString(),
            };
          })();
          opens.add(work);
          return work.finally(() => opens.delete(work));
        },
      },
      stint_session_status: {
        name: "stint_session_status",
        description:
          "Reports how much time a session has left, what closing it now would pay the seller (spent, the minimum charge included) and what it would refund. The figures are estimates on the seller's clock; the chain's clock decides the final amounts.",
        inputSchema: strict({ sessionId: sessionIdSchema }, ["sessionId"]),
        async run(input) {
          const state = get(input.sessionId);
          if (state.closed) throw new ToolError("The session is closed");
          const status = await state.session.status();
          return {
            paidUntil: status.paidUntil,
            timeLeftSeconds: status.timeLeft,
            spent: status.due,
            refundable: status.refundable,
          };
        },
      },
      stint_top_up: {
        name: "stint_top_up",
        description:
          "Buys more time on an open session before its paid time runs out. The extra deposit is held in escrow like the first, and what is not used is still refunded at close. A session whose paid time has run out cannot be extended: open a new one.",
        inputSchema: strict(
          { sessionId: sessionIdSchema, seconds: { type: "integer", minimum: 1, description: "How many seconds to add" } },
          ["sessionId", "seconds"],
        ),
        async run(input) {
          const state = get(input.sessionId);
          const refused = refusesTopUp(state);
          if (refused) throw new ToolError(refused);
          if (state.closed || state.closing) throw new ToolError("The session is closed");
          const receipt = await state.session.topUp({ seconds: input.seconds });
          return { paidUntil: receipt.paidUntil, cost: receipt.cost.toString() };
        },
      },
      stint_allowance: {
        name: "stint_allowance",
        description:
          "Reports what this agent pays with: its own USDC, or an allowance that an owner granted it on the Solana Foundation's Subscriptions & Allowances program. For an allowance: the cap per period, what has been pulled this period, what is left and when the period ends. The cap is enforced on-chain. Refunds go back to the owner, but do not restore the period's allowance.",
        inputSchema: strict({}, []),
        async run() {
          if (client.funding.kind === "own") return { funding: "own" };
          const report = await client.allowance();
          if (!report) return { funding: "allowance", owner: client.funding.owner };
          const period = report.period;
          if (!period) return { funding: "allowance", owner: report.owner, status: "none", ownerBalance: report.ownerBalance.toString() };
          return {
            funding: "allowance",
            owner: report.owner,
            status: period.status,
            perPeriod: period.perPeriod.toString(),
            pulledThisPeriod: period.pulled.toString(),
            leftThisPeriod: period.available.toString(),
            periodEndsAt: Number(period.periodEnd),
            ...(period.expiresAt === 0n ? {} : { expiresAt: Number(period.expiresAt) }),
            ownerBalance: report.ownerBalance.toString(),
          };
        },
      },
      stint_send: {
        name: "stint_send",
        description: "Sends one message to the session's resource over its connection, connecting first if needed.",
        inputSchema: strict(
          { sessionId: sessionIdSchema, message: { description: "A JSON value, or a string sent as is" } },
          ["sessionId", "message"],
        ),
        async run(input) {
          const socket = await connected(get(input.sessionId));
          socket.send(typeof input.message === "string" ? input.message : JSON.stringify(input.message));
          return { ok: true };
        },
      },
      stint_receive: {
        name: "stint_receive",
        description:
          "Waits for messages from the session's resource and returns up to `max` of them. With `match`, returns only messages whose top-level fields equal it; others stay queued.",
        inputSchema: strict(
          {
            sessionId: sessionIdSchema,
            max: { type: "integer", minimum: 1, description: "Default 10" },
            timeoutSeconds: { type: "number", minimum: 0 },
            match: { type: "object", description: "Top-level fields a message must equal" },
          },
          ["sessionId", "timeoutSeconds"],
        ),
        async run(input) {
          const state = get(input.sessionId);
          const max = input.max ?? 10;
          const deadline = Date.now() + input.timeoutSeconds * 1000;
          for (;;) {
            const taken: unknown[] = [];
            for (let index = 0; index < state.inbox.length && taken.length < max; ) {
              if (matches(state.inbox[index], input.match)) taken.push(state.inbox.splice(index, 1)[0]);
              else index++;
            }
            if (taken.length > 0) return { messages: taken, timedOut: false };
            const left = deadline - Date.now();
            if (left <= 0) return { messages: [], timedOut: true };
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, left);
              state.waiters.add(() => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
        },
      },
      stint_close_session: {
        name: "stint_close_session",
        description:
          "Closes the session as soon as your task is done: the seller is paid for the time used and the rest of the deposit is refunded. If the answer, or its `waiting`, has a `note`, tell the user what it says.",
        inputSchema: strict({ sessionId: sessionIdSchema }, ["sessionId"]),
        async run(input) {
          const state = get(input.sessionId);
          // A close of the buyer's own in flight is answered with its receipt, even when the gate's 4410 arrives before it.
          const ended = state.closing ? undefined : endedByGate(state);
          if (ended) throw new ToolError(`${ended}. ${REFUND_MAY_WAIT}`);
          const receipt = await closeSession(state).catch((error: unknown) => {
            throw error instanceof StintError && error.status === 404 ? new ToolError(`${error.message}. ${REFUND_MAY_WAIT}`) : error;
          });
          return {
            ...(receipt.paid === undefined ? {} : { paid: receipt.paid.toString() }),
            ...(receipt.refunded === undefined ? {} : { refunded: receipt.refunded.toString() }),
            ...(receipt.waiting === undefined ? {} : { waiting: describeWaiting(receipt.waiting) }),
            ...(receipt.paid === undefined ? { note: AMOUNTS_UNKNOWN } : {}),
            transaction: receipt.transaction,
          };
        },
      },
    },
  };
}
