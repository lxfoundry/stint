import { randomBytes, randomUUID } from "node:crypto";
import { createSolanaRpc, createSolanaRpcSubscriptions, type Address, type Rpc, type SolanaRpcApi } from "@solana/kit";
import type { AdminCloseAnswer, GateStartOptions } from "@lxfoundry/stint-conformance";
import { STINT_PROGRAM_ADDRESS } from "@lxfoundry/stint-program-client";
import { createStreamAdapter, startStream, type RunningStream, type StreamConfig } from "@lxfoundry/stint-example-stream";
import { startFacilitator as runFacilitator, type FacilitatorConfig, type RunningFacilitator } from "@lxfoundry/stint-facilitator";
import { createFacilitatorClient, createRpcChain, type ResourceAdapter } from "@lxfoundry/stint-gate";
import { SOLANA_DEVNET, USDC_DEVNET, type RetryOptions, type Terms } from "@lxfoundry/stint-x402";
import type { HarnessKey } from "../fixtures/keys.js";
import { SUBSCRIPTIONS_PROGRAM_ADDRESS } from "../fixtures/programs.js";
import { USDC_DEVNET_MINT } from "../fixtures/usdc.js";
import { KORA_ALLOWED_PROGRAMS } from "../kora/config.js";
import { startKora, type KoraProcess } from "../kora/process.js";

/** The test offer of spec §12.6: a minimum of 5 s or less, and a short idle close. */
export const TEST_TERMS: Terms = { rate: 1_000n, minSeconds: 5, maxSeconds: 120 };
export const TEST_DURATIONS = [30] as const;
export const TEST_IDLE_CLOSE_SECONDS = 10;
/** How often the facilitator's sweeper runs in a test stack (spec §12.4): often enough that a session nobody closed ends within a scenario's patience. */
export const TEST_SWEEPER_INTERVAL_MS = 2_000;
/** How many times a service that starts again tries a port that something still holds, and how long it waits between tries. */
const RESTART_ATTEMPTS = 10;
const RESTART_DELAY_MS = 200;
/** How long `closeByResource` waits for the admin port's answer: the gate answers once its close is confirmed and read. */
const ADMIN_CALL_TIMEOUT_MS = 60_000;

/** The keys the services run with. */
export interface ServiceKeys {
  readonly koraFeePayer: HarnessKey;
  readonly rentPayer: HarnessKey;
  readonly receiverAuthorizer: HarnessKey;
  readonly seller: HarnessKey;
}

export interface ServicesOptions {
  readonly rpc: Rpc<SolanaRpcApi>;
  readonly rpcUrl: string;
  readonly rpcWsUrl: string;
  readonly keys: ServiceKeys;
  /** The longest an offer asks a buyer to take; at most the time its blockhash has left (spec §5.1). Default 60. */
  readonly maxTimeoutSeconds?: number;
  /** How the gate and the facilitator re-read what a node does not return yet. */
  readonly readRetry?: RetryOptions;
  /**
   * Whether the gate restores from the chain, each time it starts, the sessions that name its receiver authorizer (spec
   * §7.3, "Restarts"). Default true. A stack that shares its keys with another one that runs turns it off (spec §7.8).
   */
  readonly restoreSessions?: boolean;
  /** Milliseconds between the facilitator's sweeps. Default `TEST_SWEEPER_INTERVAL_MS`. */
  readonly sweeperIntervalMs?: number;
  /**
   * An endpoint that lists the program's accounts for the sweeper and the gate's restore, if `rpcUrl` refuses that (a
   * provider's free tier may). Default `rpcUrl`.
   */
  readonly scanRpcUrl?: string;
}

export interface Services {
  readonly kora: KoraProcess;
  /** The facilitator that is current: after `stopFacilitator()` and `startFacilitator()`, the new one, at the same URL. */
  readonly facilitator: RunningFacilitator;
  readonly facilitatorApiKey: string;
  /** The gate and the example stream that are current: after `stopGate()` and `startGate()`, the new ones, at the same URL. */
  readonly stream: RunningStream;
  /** The key the gate's admin port accepts: the resource's, which the harness holds (spec §12.2). New for each run. */
  readonly adminKey: string;
  /**
   * Asks the gate that is running, through its admin port, to close `session` (spec §7.7), with `adminKey`, or `key` in its
   * place. Resolves with the port's answer; throws when no gate is running.
   */
  closeByResource(session: Address, key?: string): Promise<AdminCloseAnswer>;
  /**
   * Stops the gate and its connections; the facilitator, its sweeper and Kora keep running. Safe to repeat when the calls are
   * made one after another, not while a `startGate()` is under way: there is no gate to stop yet, and the one that start then
   * brings up keeps running.
   */
  stopGate(): Promise<void>;
  /**
   * Starts the gate again on the port it had. The new gate restores from the chain the sessions that name its receiver
   * authorizer (spec §7.3, "Restarts"), as it starts. `options` hold for that gate only:
   * the next start without them brings up an ordinary one. Safe to repeat when the calls are
   * made one after another, not for two that overlap: they race for the port. It does nothing once `stop()` has been called: a
   * gate started then would be one that nothing stops.
   */
  startGate(options?: GateStartOptions): Promise<void>;
  /**
   * Stops the facilitator and its sweeper; Kora and the gate keep running, and the gate's calls to the facilitator fail
   * meanwhile. Safe to repeat when the calls are made one after another, not while a `startFacilitator()` is under way.
   */
  stopFacilitator(): Promise<void>;
  /**
   * Starts the facilitator again on the port it had, with the same keys and API key, so that the gate's facilitator client
   * and the `closeUrl` of its offers stay valid; its sweeper starts with it. Safe to repeat when the calls are made one after
   * another, not for two that overlap. It does nothing once `stop()` has been called.
   */
  startFacilitator(): Promise<void>;
  /** Stops everything that is running, a stopped gate included. Safe to repeat. */
  stop(): Promise<void>;
}

/** Stops each in turn, the last registered first, even when one of them fails to stop. */
export async function stopAll(stops: readonly (() => Promise<void> | void)[]): Promise<void> {
  let failure: unknown;
  for (const stop of stops) {
    try {
      await stop();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

/**
 * Starts a service again with `start`. One that has just stopped may still hold its port for a moment, so a port that is in
 * use is tried again a few times.
 */
async function startOnFreedPort<T>(start: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await start();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt >= RESTART_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, RESTART_DELAY_MS));
    }
  }
}

/**
 * A client's keep-alive socket to a stopped server is seen to be closed only when the event loop polls for I/O. One has to run
 * between the server's sockets being destroyed and the next request, or that request goes out on the dead socket once the
 * server is back on the same port. Two hops through the check phase always have a poll between them; a timer does not.
 */
async function letSocketsClose(): Promise<void> {
  for (let hop = 0; hop < 2; hop++) await new Promise((resolve) => setImmediate(resolve));
}

/** The stream's adapter, but its `provision` always throws: a resource that cannot start (scenario 10). */
function unableToStart(adapter: ResourceAdapter<null>): ResourceAdapter<null> {
  return {
    ...adapter,
    provision: async () => {
      throw new Error("the resource cannot start");
    },
  };
}

/** Kora, the facilitator with its sweeper, and the example stream with its gate, against the network at `rpcUrl`. */
export async function startServices(options: ServicesOptions): Promise<Services> {
  const stops: (() => Promise<void> | void)[] = [];
  /** Set by `stop()`: no service starts again after it. */
  let stopped = false;
  try {
    const kora = await startKora({
      rpcUrl: options.rpcUrl,
      config: {
        allowedPrograms: [...KORA_ALLOWED_PROGRAMS, STINT_PROGRAM_ADDRESS, SUBSCRIPTIONS_PROGRAM_ADDRESS],
        allowedTokens: [USDC_DEVNET_MINT],
        maxAllowedLamports: 1_000_000,
      },
      feePayerSecretKey: options.keys.koraFeePayer.secretKey,
      apiKey: randomUUID(),
    });
    stops.unshift(() => kora.stop());
    const facilitatorApiKey = randomUUID();
    const facilitatorConfig: FacilitatorConfig = {
      rpcUrl: options.rpcUrl,
      network: SOLANA_DEVNET,
      kora: { url: kora.url, apiKey: kora.apiKey },
      rentPayerSecretKey: options.keys.rentPayer.secretKey,
      apiKeys: [facilitatorApiKey],
      readRetry: options.readRetry,
      sweeper: { intervalMs: options.sweeperIntervalMs ?? TEST_SWEEPER_INTERVAL_MS, scanRpcUrl: options.scanRpcUrl },
    };
    let facilitator: RunningFacilitator | undefined = await runFacilitator(facilitatorConfig);
    let latestFacilitator: RunningFacilitator = facilitator;
    // A restarted facilitator takes the port it had, so that the gate's client and the offers' closeUrl stay valid.
    const facilitatorPort = Number(new URL(facilitator.url).port);
    const stopFacilitator = async (): Promise<void> => {
      const current = facilitator;
      facilitator = undefined;
      await current?.stop();
      await letSocketsClose();
    };
    const startFacilitator = async (): Promise<void> => {
      if (facilitator || stopped) return;
      const started = await startOnFreedPort(() => runFacilitator({ ...facilitatorConfig, port: facilitatorPort }));
      // A stop that landed during the start's tries found no facilitator to stop: this one would run on, with nothing to stop it.
      if (stopped) return started.stop();
      latestFacilitator = facilitator = started;
    };
    stops.unshift(stopFacilitator);
    // 32 random bytes: 43 characters in base64url, above the admin port's floor of 32.
    const adminKey = randomBytes(32).toString("base64url");
    const streamConfig: StreamConfig = {
      rpcWsUrl: options.rpcWsUrl,
      admin: { auth: { method: "key", keys: [adminKey] } },
      gate: {
        network: SOLANA_DEVNET,
        asset: USDC_DEVNET,
        payTo: options.keys.seller.signer.address,
        receiverAuthorizer: options.keys.receiverAuthorizer.signer,
        terms: TEST_TERMS,
        durations: TEST_DURATIONS,
        idleCloseSeconds: TEST_IDLE_CLOSE_SECONDS,
        maxTimeoutSeconds: options.maxTimeoutSeconds,
        readRetry: options.readRetry,
        restoreSessions: options.restoreSessions,
        facilitator: createFacilitatorClient(latestFacilitator.url, facilitatorApiKey),
        // The gate follows each session's account over the node's WebSocket (spec §7.3), and lists the sessions it restores
        // on the scan endpoint, when there is one.
        chain: createRpcChain(
          options.rpc,
          createSolanaRpcSubscriptions(options.rpcWsUrl),
          options.scanRpcUrl ? createSolanaRpc(options.scanRpcUrl) : undefined,
        ),
      },
    };
    let running: RunningStream | undefined = await startStream(streamConfig);
    let latest: RunningStream = running;
    // A restarted gate takes the port it had, so that the URL a scenario holds stays valid.
    const port = Number(new URL(running.url).port);
    const stopGate = async (): Promise<void> => {
      const current = running;
      running = undefined;
      await current?.stop();
      await letSocketsClose();
    };
    const startGate = async (options: GateStartOptions = {}): Promise<void> => {
      if (running || stopped) return;
      const ahead = options.sessionClockAheadMs ?? 0;
      let config: StreamConfig = streamConfig;
      // Its idle and end timers fire `ahead` early; the chain's clock still decides every amount.
      if (ahead !== 0) config = { ...config, gate: { ...config.gate, sessionClock: () => Date.now() + ahead } };
      // Every `provision()` throws: the gate closes each session it opens, waiving the minimum.
      if (options.provisionFails) {
        config = { ...config, adapter: unableToStart(createStreamAdapter(createSolanaRpcSubscriptions(config.rpcWsUrl))) };
      }
      const started = await startOnFreedPort(() => startStream({ ...config, port }));
      // A stop that landed during the start's tries found no gate to stop: this one would run on, with nothing to stop it.
      if (stopped) return started.stop();
      latest = running = started;
    };
    stops.unshift(stopGate);
    const closeByResource = async (session: Address, key: string = adminKey): Promise<AdminCloseAnswer> => {
      // A restarted gate has a new admin port: the running stream's. A stopped gate has none.
      if (running === undefined) throw new Error("no gate is running");
      const adminUrl = running.adminUrl;
      if (adminUrl === undefined) throw new Error("the gate runs without its admin port");
      // Bounded, so that a gate that hangs in its close fails here, naming the admin call.
      const response = await fetch(`${adminUrl}/admin/sessions/${session}/close`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(ADMIN_CALL_TIMEOUT_MS),
      }).catch((error: unknown) => {
        throw new Error(`the admin port's close of ${session} did not answer: ${error instanceof Error ? error.message : String(error)}`);
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    let stopping: Promise<void> | undefined;
    return {
      kora,
      get facilitator() {
        return latestFacilitator;
      },
      facilitatorApiKey,
      get stream() {
        return latest;
      },
      adminKey,
      closeByResource,
      stopGate,
      startGate,
      stopFacilitator,
      startFacilitator,
      stop: () => ((stopped = true), (stopping ??= stopAll(stops))),
    };
  } catch (error) {
    await stopAll(stops);
    throw error;
  }
}
