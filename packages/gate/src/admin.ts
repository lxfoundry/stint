import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isAddress } from "@solana/kit";
import { isKnownKey, keyDigest, sendJson } from "@lxfoundry/stint-x402";
import type { Gate } from "./gate.js";
import type { ResourceCloseOutcome } from "./types.js";

/**
 * How the resource proves that a command is its own (spec §7.7). `key`: a bearer key, any of `keys`, so that a key can be
 * replaced without a moment when neither works. Mutual TLS is the other method the specification allows: it is added as a
 * second member of this union, `| { readonly method: "mtls"; … }`, and the key's configuration stays as it is.
 */
export type AdminAuth = { readonly method: "key"; readonly keys: readonly string[] };

export interface AdminServerOptions {
  readonly auth: AdminAuth;
  /**
   * The address the port listens on. Default `127.0.0.1`: the port is private. Across hosts it belongs on a private
   * network, or behind a proxy that ends TLS.
   */
  readonly host?: string;
  /** 0 (the default) picks a free port. */
  readonly port?: number;
  /** Where the port logs an error, and each refused request (`admin_unauthorized`). A key is never logged. */
  readonly log?: (entry: Record<string, unknown>) => void;
}

export interface AdminServer {
  /** `http://host:port`. */
  readonly url: string;
  /** Stops listening and drops the port's connections. The gate runs on. */
  close(): Promise<void>;
}

/** The shortest key the port accepts: 32 random bytes in base64url are 43 characters. */
export const MIN_ADMIN_KEY_LENGTH = 32;

/** `POST /admin/sessions/:id/close`; the id still has to be an address, which the regex does not say. */
const CLOSE_PATH = /^\/admin\/sessions\/([^/]+)\/close$/;

/** The digests of the keys `auth` names. A mistake in the configuration throws before the port listens, quoting no key. */
function adminKeys(auth: AdminAuth): Buffer[] {
  if (auth.method !== "key") {
    throw new TypeError(`The admin port does not support the authentication method ${String((auth as { method?: unknown }).method)}`);
  }
  if (auth.keys.length === 0) throw new TypeError("The admin port needs at least one key");
  if (auth.keys.some((key) => key.length < MIN_ADMIN_KEY_LENGTH)) {
    throw new TypeError(`Each admin key must be at least ${MIN_ADMIN_KEY_LENGTH} characters long`);
  }
  return auth.keys.map(keyDigest);
}

/** The answer to a close the resource asked for, by what the gate did. */
function closeAnswer(session: string, outcome: ResourceCloseOutcome): { status: number; body: Record<string, unknown> } {
  switch (outcome.status) {
    case "closed":
      return {
        status: 200,
        body: {
          session,
          ...(outcome.paid === undefined ? {} : { paid: outcome.paid.toString() }),
          ...(outcome.refunded === undefined ? {} : { refunded: outcome.refunded.toString() }),
          ...(outcome.waiting === undefined
            ? {}
            : { waiting: { refund: outcome.waiting.refund.toString(), receiver: outcome.waiting.receiver.toString(), until: outcome.waiting.until } }),
          ...(outcome.transaction === undefined ? {} : { transaction: outcome.transaction }),
        },
      };
    case "closing":
      return { status: 202, body: { session, closing: true } };
    case "unknown":
      return { status: 404, body: { error: "unknown_session" } };
  }
}

/** The gate's admin port (spec §7.7): a listener of its own, separate from the public routes, that serves the resource's commands. */
export async function createAdminServer(gate: Pick<Gate, "closeByResource">, options: AdminServerOptions): Promise<AdminServer> {
  const keys = adminKeys(options.auth);
  const log = options.log ?? (() => {});
  const host = options.host ?? "127.0.0.1";

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // No command has a body: whatever is sent is read and dropped.
    request.resume();
    const header = request.headers.authorization;
    const key = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
    // Before anything else: without a known key, nothing is said about the routes or the sessions.
    if (key === undefined || !isKnownKey(key, keys)) {
      // Refusals are logged, so that a resource with the wrong key, or a caller probing the port, shows; the key is not.
      log({ event: "admin_unauthorized" });
      return sendJson(response, 401, { error: "unauthorized" });
    }
    const match = CLOSE_PATH.exec(new URL(request.url ?? "/", "http://admin").pathname);
    if (!match) return sendJson(response, 404, { error: "not_found" });
    if (request.method !== "POST") return sendJson(response, 405, { error: "method_not_allowed" }, { allow: "POST" });
    const session = match[1]!;
    if (!isAddress(session)) return sendJson(response, 404, { error: "unknown_session" });
    const answer = closeAnswer(session, await gate.closeByResource(session));
    sendJson(response, answer.status, answer.body);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      log({ event: "error", error: error instanceof Error ? error.message : String(error) });
      if (!response.headersSent) sendJson(response, 500, { error: "internal" });
      else response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    // An IPv6 address is bracketed in a URL.
    url: `http://${host.includes(":") ? `[${host}]` : host}:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
