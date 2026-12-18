import { createServer } from "node:net";
import { generateKeyPairSigner } from "@solana/kit";
import { StintError, createSessionTools, createStintClient } from "@lxfoundry/stint-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBuyer } from "../src/fixtures/buyers.js";
import { startLocalChain, type LocalChain } from "../src/targets/chain.js";
import { startServices, type Services } from "../src/targets/services.js";

describe("the services of a stack, run against the local chain", () => {
  let chain: LocalChain;
  let services: Services;
  const started: Services[] = [];

  /**
   * The services as the targets start them, with a sweeper that runs every second. A stack that a test starts beside the
   * shared one has its keys, the receiver authorizer included, so its gate restores nothing (spec §7.8).
   */
  async function start(restoreSessions = true): Promise<Services> {
    const running = await startServices({
      rpc: chain.network.rpc,
      rpcUrl: chain.network.rpcUrl,
      rpcWsUrl: chain.network.wsUrl,
      keys: chain.keys,
      sweeperIntervalMs: 1_000,
      restoreSessions,
    });
    started.push(running);
    return running;
  }

  beforeAll(async () => {
    chain = await startLocalChain();
    services = await start();
  });

  afterAll(async () => {
    for (const running of started) await running.stop();
    chain?.stop();
  });

  const healthy = async (url: string) => (await fetch(`${url}/health`)).status === 200;
  const unreachable = (url: string) => fetch(`${url}/health`).then(() => false, () => true);

  /**
   * A whole session through the gate at `url`: the open, which the facilitator and Kora settle, and the close.
   * Returns what the close paid and refunded, together.
   */
  async function openAndClose(url: string): Promise<bigint> {
    const buyer = await newBuyer(chain.network.rpc, chain.keys.mintAuthority.signer, 1_000_000n);
    const { tools } = createSessionTools(
      createStintClient({
        signer: buyer.signer,
        policy: { maxRate: 10_000n, maxPerSession: 1_000_000n, budget: { amount: 1_000_000n, periodSeconds: 3_600 } },
      }),
    );
    const opened = await tools.stint_open_session.run({ url, seconds: 30, reason: "stack control test" });
    const { paid, refunded } = await tools.stint_close_session.run({ sessionId: opened.sessionId });
    return BigInt(paid ?? 0) + BigInt(refunded ?? 0);
  }

  /** Opens a 30 s session through the gate at `url`, reads the time left that the gate reports, and closes the session. */
  async function reportedTimeLeft(url: string): Promise<number> {
    const buyer = await newBuyer(chain.network.rpc, chain.keys.mintAuthority.signer, 1_000_000n);
    const { tools } = createSessionTools(
      createStintClient({
        signer: buyer.signer,
        policy: { maxRate: 10_000n, maxPerSession: 1_000_000n, budget: { amount: 1_000_000n, periodSeconds: 3_600 } },
      }),
    );
    const opened = await tools.stint_open_session.run({ url, seconds: 30, reason: "clock test" });
    const { timeLeftSeconds } = await tools.stint_session_status.run({ sessionId: opened.sessionId });
    await tools.stint_close_session.run({ sessionId: opened.sessionId });
    return timeLeftSeconds;
  }

  it("starts a gate whose session clock runs ahead when asked to, and an ordinary one at the next start", async () => {
    const own = await start(false);
    const url = own.stream.url;
    await own.stopGate();
    await own.startGate({ sessionClockAheadMs: 20_000 });

    // 30 s bought, on a gate whose session clock runs 20 s ahead: it counts at most 10 s left.
    expect(await reportedTimeLeft(url)).toBeLessThanOrEqual(10);

    await own.stopGate();
    await own.startGate();
    expect(own.stream.url).toBe(url);
    expect(await reportedTimeLeft(url)).toBeGreaterThanOrEqual(25);
  }, 90_000);

  /** A client for a new buyer, on the local chain. */
  async function newClient() {
    const buyer = await newBuyer(chain.network.rpc, chain.keys.mintAuthority.signer, 1_000_000n);
    return createStintClient({
      signer: buyer.signer,
      policy: { maxRate: 10_000n, maxPerSession: 1_000_000n, budget: { amount: 1_000_000n, periodSeconds: 3_600 } },
    });
  }

  it("starts a gate whose resource cannot start when asked to, and an ordinary one at the next start", async () => {
    const own = await start(false);
    const url = own.stream.url;
    await own.stopGate();
    await own.startGate({ provisionFails: true });

    const error = await (await newClient()).open(url, { seconds: 30 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StintError);
    expect((error as StintError).status).toBe(503);
    expect((error as StintError).body).toMatchObject({ error: "resource_unavailable" });

    await own.stopGate();
    await own.startGate();
    expect(await openAndClose(url)).toBe(30_000n);
  }, 90_000);

  it("reports an outage to the gate that is current, which closes the session", async () => {
    const session = await (await newClient()).open(services.stream.url, { seconds: 30 });
    expect(await services.stream.gate.reportOutage(session.id)).toBe("closed");
  }, 60_000);

  it("closes a session through the admin port of the gate that is running, with the resource's key alone", async () => {
    // A restarted gate has a new admin port: the close must reach it, not the first gate's.
    await services.stopGate();
    try {
      await expect(services.closeByResource((await generateKeyPairSigner()).address)).rejects.toThrow("no gate is running");
    } finally {
      // The next tests need a gate, whatever happened here.
      await services.startGate();
    }
    const session = await (await newClient()).open(services.stream.url, { seconds: 30 });

    expect((await services.closeByResource(session.id, "not-the-resource-key-0123456789abcdefghij")).status).toBe(401);
    const answer = await services.closeByResource(session.id);

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ session: session.id, transaction: expect.any(String) });
  }, 90_000);

  it("stops the gate and starts it again on the same URL, with the facilitator and Kora as they were", async () => {
    const { kora, facilitator } = services;
    const url = services.stream.url;
    expect(await openAndClose(url)).toBe(30_000n);

    await services.stopGate();

    expect(await unreachable(url)).toBe(true);
    expect(await healthy(facilitator.url)).toBe(true);

    await services.startGate();

    expect(services.stream.url).toBe(url);
    expect(await healthy(url)).toBe(true);
    expect(services.facilitator).toBe(facilitator);
    expect(services.kora).toBe(kora);
    // The new gate settles through the same facilitator and Kora: a session opens and closes on it.
    expect(await openAndClose(url)).toBe(30_000n);
  }, 90_000);

  it("stops the facilitator and starts it again on the same URL, with the gate and Kora as they were, and stops it with the rest", async () => {
    const own = await start(false);
    const { kora } = own;
    const url = own.facilitator.url;
    const gateUrl = own.stream.url;

    await own.stopFacilitator();

    expect(await unreachable(url)).toBe(true);
    expect(await healthy(gateUrl)).toBe(true);

    await own.startFacilitator();

    expect(own.facilitator.url).toBe(url);
    expect(await healthy(url)).toBe(true);
    expect(own.kora).toBe(kora);
    // The gate settles through the facilitator started again: a session opens and closes on it.
    expect(await openAndClose(gateUrl)).toBe(30_000n);

    await own.stop();
    expect(await unreachable(url)).toBe(true);
  }, 90_000);

  it("takes a second stop or a second start of the gate as it comes", async () => {
    const url = services.stream.url;

    await services.stopGate();
    await services.stopGate();
    expect(await unreachable(url)).toBe(true);

    await services.startGate();
    await services.startGate();
    expect(await healthy(url)).toBe(true);
  });

  it("starts the gate again once whatever held its port lets go of it", async () => {
    const url = services.stream.url;
    await services.stopGate();
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(Number(new URL(url).port), "127.0.0.1", resolve));

    const starting = services.startGate();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    await starting;

    expect(await healthy(url)).toBe(true);
  });

  it("stops the restarted gate with the rest", async () => {
    const own = await start(false);
    const url = own.stream.url;
    await own.stopGate();
    await own.startGate();
    expect(await healthy(url)).toBe(true);

    await own.stop();

    expect(await unreachable(url)).toBe(true);
    expect(await unreachable(own.facilitator.url)).toBe(true);
  }, 60_000);

  it("starts no gate, and leaves nothing listening, when the stack stops while the start waits for the port", async () => {
    const own = await start(false);
    const url = own.stream.url;
    await own.stopGate();
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(Number(new URL(url).port), "127.0.0.1", resolve));

    const starting = own.startGate(); // it cannot succeed while the holder has the port
    const stopping = own.stop(); // it lands during the start's tries, and finds no gate to stop
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    await starting;
    await stopping;

    expect(await unreachable(url)).toBe(true);
  }, 60_000);

  it("stops with a gate that is already stopped, takes a second stop, and starts no gate after it", async () => {
    const url = services.stream.url;
    await services.stopGate();

    await services.stop();
    await services.stop();

    expect(await unreachable(url)).toBe(true);
    expect(await unreachable(services.facilitator.url)).toBe(true);
    // A scenario's clean-up can ask for the gate after the stack has stopped: a gate started now is one that nothing stops.
    await services.startGate();
    expect(await unreachable(url)).toBe(true);
  });
});
