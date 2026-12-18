import type { Address, KeyPairSigner } from "@solana/kit";
import type { RetryOptions, Terms } from "@lxfoundry/stint-x402";
import type { WebSocket } from "ws";
import type { GateChain } from "./chain.js";
import type { FacilitatorClient } from "./facilitator.js";

/** What the gate hands the resource (spec §7.6, middleware mode). */
export interface SessionInfo {
  readonly session: Address;
  readonly authority: Address;
  /** Unix seconds. */
  readonly paidUntil: bigint;
}

/**
 * Why a session ended, as `teardown` receives it. `idle`: no connection came back within `idleCloseSeconds`. `admin`: the
 * resource asked the gate to close it (`Gate.closeByResource`, the admin port: spec §7.7).
 */
export type EndReason = "closed" | "expired" | "idle" | "outage" | "admin" | "closedElsewhere";

/** The close codes the gate sends on a connection it drops (spec §7.4). */
export const CLOSE_CODES = { PAID_TIME_ENDED: 4402, SESSION_CLOSED: 4410, RESOURCE_UNAVAILABLE: 4503 } as const;

/**
 * What `Gate.reportOutage` did (spec §7.3, §7.5, §7.6):
 * - `closed`: the session has ended, by the outage close, by a close that was already in flight, or by another party's close;
 * - `closing`: the session is in outage, its connections are dropped, and its close did not confirm: the gate tries it
 *   again until the session ends;
 * - `ignored`: `closeOnOutage` is false, and nothing changed;
 * - `unknown`: this gate does not track the session, the session has ended, or the gate has stopped; it also covers a
 *   session whose `provision()` is still running. A resource that fails while it provisions throws from `provision()`
 *   instead.
 *
 * While the first pass of the restore after a restart runs (spec §7.3, "Restarts"), a report for a session the gate does
 * not track yet waits for that pass, 10 s more than twice the gate's wait for a node's lag (`readRetry`) at most, and so does
 * `Gate.closeByResource`.
 */
export type OutageOutcome = "closed" | "closing" | "ignored" | "unknown";

/**
 * What `Gate.closeByResource` did (spec §7.3, §7.7):
 * - `closed`: the session has ended. When the gate's close, or a close already in flight that it joined, ended it: that
 *   close's `transaction`, with its `paid` and `refunded` when its `Closed` event could be read, and `waiting` when a
 *   share could not be paid (spec §4.3; `until` in Unix seconds). None of them when another party's close ended it;
 * - `closing`: the session is in outage, its connections are dropped, and its close did not confirm: the gate tries it
 *   again until the session ends;
 * - `unknown`: as for `reportOutage`: this gate does not track the session, the session has ended, the gate has stopped,
 *   or the session's `provision()` is still running.
 */
export type ResourceCloseOutcome =
  | {
      readonly status: "closed";
      readonly paid?: bigint;
      readonly refunded?: bigint;
      readonly waiting?: { readonly refund: bigint; readonly receiver: bigint; readonly until: number };
      readonly transaction?: string;
    }
  | { readonly status: "closing" }
  | { readonly status: "unknown" };

/** The timers the gate arms (spec §12.4). A test replaces them to fire one on demand. */
export interface Timers {
  /** Runs `callback` once, after `delayMs`; the handle goes to `clear`. */
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

/**
 * Spec §7.6. `provision` once when the open settles, `attach` per connection, `teardown` once, in one process of the gate.
 * After a restart, the gate restores the sessions still running (spec §7.3): with `locate` when the adapter has it, with
 * `provision` again otherwise, and with neither for a session whose paid time has run out. At the end of the paid
 * time the gate stops forwarding, both ways, by replacing each socket's `send` and `emit`: only sends made through
 * `socket.send` at send time are dropped, so an adapter that captured `send` earlier is not muted. The buyer's
 * frames are withheld from the socket's `message` listeners while the session is muted, dropped and not queued; the
 * socket's other events, its `close` included, are delivered as usual. Both come back if the session continues.
 *
 * A `provision` that throws is a resource outage (spec §7.3): the gate tracks the session all the same and closes it,
 * waiving the minimum charge, and `teardown` still runs once, when the session ends, so a resource that started halfway
 * can be cleaned up.
 */
export interface ResourceAdapter<U = unknown> {
  provision(session: SessionInfo): Promise<U>;
  attach(session: SessionInfo, socket: WebSocket, upstream: U): void;
  teardown(session: SessionInfo, reason: EndReason): Promise<void>;
  /**
   * For a resource that outlives the gate's process: the upstream that the session already has, started now if the
   * resource holds none. The gate calls it in place of `provision` when it restores a session after a restart, and when a
   * connect adopts a session it does not track (spec §7.3), as after a failover. One that throws is a resource outage, as
   * a `provision` that throws is. It must not wait for the gate's answer about the same session (`reportOutage`,
   * `closeByResource`): during the restore's first pass, that answer waits for the pass, until the pass's bound.
   */
  locate?(session: SessionInfo): Promise<U>;
  /**
   * Called once after a restart, when the gate has listed and read every running session: every session the gate tracks
   * then. The resource ends whatever it holds for any other session, such as one closed while the gate was stopped, for
   * which `teardown` never ran. A session provisioned or located since the call began is not in the list, and the
   * resource keeps it. A session that ends meanwhile can be cleaned up twice, by this call and by its `teardown`. The call
   * relies on the listing being complete: a scan endpoint is one the seller trusts (spec §7.3). One that throws is
   * logged.
   */
  reconcile?(sessions: readonly SessionInfo[]): Promise<void>;
}

export interface GateConfig<U = unknown> {
  /** The gate's origin, e.g. `http://127.0.0.1:4000`: the `aud` of session tokens (spec §7.2). */
  readonly origin: string;
  readonly network: string;
  readonly asset: { readonly mint: Address; readonly decimals: number };
  /** The seller's wallet (spec §5.1). */
  readonly payTo: Address;
  /** One per resource (spec §7.1); signs closes. */
  readonly receiverAuthorizer: KeyPairSigner;
  readonly terms: Terms;
  /** Durations offered when a request names none (spec §5.2). Default: `[terms.minSeconds]`. */
  readonly durations?: readonly number[];
  /**
   * Seconds a session may go without a connection, from its open or from the drop of its last connection,
   * before the gate closes it. Default 60 (spec §7.5); a value that is not a finite number gives 60, and a negative
   * one gives 0. 0 does not turn the timer off: it fires at once, so the gate starts to close a session as soon as its
   * open settles, before the buyer has had time to connect, and as soon as its last connection drops. Announced in offers.
   */
  readonly idleCloseSeconds?: number;
  /**
   * Default true (spec §7.5). Announced in offers. When true, `Gate.reportOutage` drops the session's connections with
   * `4503` and closes it, waiving the minimum charge; when false, a reported outage changes nothing. A `provision()` that
   * fails closes the session waiving the minimum whatever this says: nothing was served.
   */
  readonly closeOnOutage?: boolean;
  /**
   * Default true (spec §7.3, "Restarts"). When true, and the chain can list sessions (`GateChain.listSessions`), the gate
   * restores from the chain, as it starts, the running sessions that name its receiver authorizer, and their timers. Set it
   * to false when other running gates share the receiver authorizer (spec §7.8): this gate would restore their sessions too,
   * and close as idle those whose buyers stay connected to them.
   */
  readonly restoreSessions?: boolean;
  /** Default 60. At most the time an offer's blockhash has left (spec §5.1). */
  readonly maxTimeoutSeconds?: number;
  /** A connect within this many seconds of `paidUntil` is refused (spec §7.2, check 5). Default 2. */
  readonly marginSeconds?: number;
  readonly facilitator: FacilitatorClient;
  readonly chain: GateChain;
  readonly adapter: ResourceAdapter<U>;
  /** Milliseconds. Checks token times and the `jti` cache (spec §7.3). Default `Date.now`. */
  readonly tokenClock?: () => number;
  /** Milliseconds. Runs the idle and end timers and the margin (spec §7.3). Default `Date.now`. */
  readonly sessionClock?: () => number;
  /** The idle and end timers. Default: `setTimeout` and `clearTimeout`, without keeping the process alive. */
  readonly timers?: Timers;
  /**
   * Seconds to wait before the close at the end of the paid time is tried again, after it failed and the session was
   * unchanged. It is the wait for the first 30 s after the end timer first fired at the session's `paid_until`; after
   * that each wait is twice the previous one, up to 60 s (or this value, if it is longer), and a session paid for longer
   * starts again from this value. Default 2; a value below 1 is raised to 1, and one that is not a finite number gives 2.
   */
  readonly endRetrySeconds?: number;
  /**
   * How a read that the node may not answer yet is asked again: the session after a settled open, the session once
   * the chain shows a settled top-up's transaction (`GateChain.readSessionAfter`), the `Closed` event after a confirmed
   * close, and the `Closed` event of a close by another party, for 2 s at most. Default 5 reads, 200 ms apart. A top-up
   * whose transaction the node does not show within these reads is answered `502` although it settled (spec §7.3): a
   * gate whose node can lag by more than that needs a larger bound. It is also the gate's bound on a node's lag when a
   * connect adopts a session (spec §7.3): that connect waits `attempts × delayMs`, 1 s by default, before it reads the
   * account a second time, so a larger bound makes every such connect wait longer.
   */
  readonly readRetry?: RetryOptions;
  /** The largest WebSocket message a buyer may send; a bigger one closes the connection with 1009. Default 65536. */
  readonly maxMessageBytes?: number;
  readonly log?: (entry: Record<string, unknown>) => void;
}
