import { generateKeyPairSigner, type Address } from "@solana/kit";
import { afterEach, describe, expect, it } from "vitest";
import { createAdminServer, type AdminServer, type AdminServerOptions } from "../src/admin.js";
import type { ResourceCloseOutcome } from "../src/types.js";

const KEY = "resource-key-0123456789abcdefghijklmnop";
const NEXT_KEY = "resource-key-replacing-the-first-0123456";

describe("the admin port (spec §7.7)", () => {
  let server: AdminServer | undefined;
  /** The sessions the fake gate was asked to close. */
  let asked: Address[] = [];
  /** What the fake gate answers, or the error it throws. */
  let outcome: ResourceCloseOutcome | Error;
  const logs: Record<string, unknown>[] = [];

  async function start(options: Partial<AdminServerOptions> = {}): Promise<AdminServer> {
    asked = [];
    outcome = { status: "closed", paid: 8_000n, refunded: 22_000n, transaction: "sig" };
    server = await createAdminServer(
      {
        closeByResource: async (session) => {
          asked.push(session);
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
      },
      { auth: { method: "key", keys: [KEY] }, log: (entry) => logs.push(entry), ...options },
    );
    return server;
  }

  afterEach(async () => {
    await server?.close();
    server = undefined;
    logs.length = 0;
  });

  async function post(path: string, key?: string, method = "POST") {
    const response = await fetch(`${server!.url}${path}`, { method, headers: key === undefined ? {} : { authorization: `Bearer ${key}` } });
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, allow: response.headers.get("allow") };
  }
  const closePath = (session: string) => `/admin/sessions/${session}/close`;
  const anySession = async () => (await generateKeyPairSigner()).address;

  it("listens on 127.0.0.1 by default", async () => {
    await start();
    expect(server!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it("closes the session through the gate and answers 200 with the close's amounts, as decimal strings", async () => {
    await start();
    const session = await anySession();

    expect(await post(closePath(session), KEY)).toMatchObject({ status: 200, body: { session, paid: "8000", refunded: "22000", transaction: "sig" } });
    expect(asked).toEqual([session]);
  });

  it("says what the close left waiting", async () => {
    await start();
    const session = await anySession();
    outcome = { status: "closed", paid: 8_000n, refunded: 0n, waiting: { refund: 22_000n, receiver: 0n, until: 1_802_592_008 }, transaction: "sig" };

    expect((await post(closePath(session), KEY)).body).toEqual({
      session,
      paid: "8000",
      refunded: "0",
      waiting: { refund: "22000", receiver: "0", until: 1_802_592_008 },
      transaction: "sig",
    });
  });

  it("answers 200 with the session alone when another party's close ended it", async () => {
    await start();
    const session = await anySession();
    outcome = { status: "closed" };

    const answer = await post(closePath(session), KEY);

    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ session });
  });

  it("answers 202 while the gate tries the close again, and 404 for a session the gate does not track", async () => {
    await start();
    const session = await anySession();

    outcome = { status: "closing" };
    expect(await post(closePath(session), KEY)).toMatchObject({ status: 202, body: { session, closing: true } });
    outcome = { status: "unknown" };
    expect(await post(closePath(session), KEY)).toMatchObject({ status: 404, body: { error: "unknown_session" } });
  });

  it("refuses a request without a known key with 401, and asks the gate nothing", async () => {
    await start();
    const session = await anySession();

    for (const key of [undefined, "wrong-key-0123456789abcdefghijklmnopq", `${KEY}x`, KEY.slice(0, -1)]) {
      expect(await post(closePath(session), key)).toMatchObject({ status: 401, body: { error: "unauthorized" } });
    }
    const unprefixed = await fetch(`${server!.url}${closePath(session)}`, { method: "POST", headers: { authorization: KEY } });
    expect(unprefixed.status).toBe(401);
    expect(asked).toEqual([]);
    // Each refusal is logged, without the key that was sent.
    expect(logs).toEqual(Array.from({ length: 5 }, () => ({ event: "admin_unauthorized" })));
    expect(JSON.stringify(logs)).not.toContain(KEY.slice(0, -1));
  });

  it("checks the key before the path, the method and the session: a caller without one learns nothing of the routes", async () => {
    await start();
    const session = await anySession();

    expect((await post(`/sessions/${session}/close`)).status).toBe(401);
    expect((await post(closePath(session), undefined, "GET")).status).toBe(401);
    expect((await post(closePath("not-an-address"))).status).toBe(401);
    expect(asked).toEqual([]);
  });

  it("accepts each of its keys, so that a key can be replaced without a moment when neither works", async () => {
    await start({ auth: { method: "key", keys: [KEY, NEXT_KEY] } });
    const session = await anySession();

    expect((await post(closePath(session), KEY)).status).toBe(200);
    expect((await post(closePath(session), NEXT_KEY)).status).toBe(200);
  });

  it("answers 404 for another path, 405 for another method, and 404 for an id that is not an address", async () => {
    await start();
    const session = await anySession();

    expect(await post(`/admin/sessions/${session}`, KEY)).toMatchObject({ status: 404, body: { error: "not_found" } });
    expect(await post(`/sessions/${session}/close`, KEY)).toMatchObject({ status: 404, body: { error: "not_found" } });
    expect(await post(closePath(session), KEY, "GET")).toMatchObject({ status: 405, body: { error: "method_not_allowed" }, allow: "POST" });
    expect(await post(closePath("not-an-address"), KEY)).toMatchObject({ status: 404, body: { error: "unknown_session" } });
    expect(asked).toEqual([]);
  });

  it("answers 500 when the gate fails, and logs the error without the key", async () => {
    await start();
    outcome = new Error("chain down");

    expect((await post(closePath(await anySession()), KEY)).status).toBe(500);

    expect(logs).toContainEqual({ event: "error", error: "chain down" });
    expect(JSON.stringify(logs)).not.toContain(KEY);
  });

  it("refuses a configuration without keys, with a short key, or with another method, without quoting a key", async () => {
    const gate = { closeByResource: async (): Promise<ResourceCloseOutcome> => ({ status: "unknown" }) };
    const short = "x".repeat(31);

    await expect(createAdminServer(gate, { auth: { method: "key", keys: [] } })).rejects.toThrow("at least one key");
    const error = await createAdminServer(gate, { auth: { method: "key", keys: [KEY, short] } }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(String(error)).toContain("at least 32 characters");
    expect(String(error)).not.toContain(short);
    await expect(createAdminServer(gate, { auth: { method: "mtls" } as never })).rejects.toThrow("authentication method");
    // 32 characters is enough.
    await (await createAdminServer(gate, { auth: { method: "key", keys: ["x".repeat(32)] } })).close();
  });

  it("stops listening when closed", async () => {
    const running = await start();
    await running.close();
    server = undefined;

    await expect(fetch(`${running.url}${closePath(await anySession())}`, { method: "POST" })).rejects.toThrow();
  });
});
