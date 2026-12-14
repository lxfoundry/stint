import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createSolanaRpcSubscriptions } from "@solana/kit";
import { createAdminServer, createGate, type AdminAuth, type Gate, type GateConfig, type ResourceAdapter } from "@lxfoundry/stint-gate";
import { sendJson } from "@lxfoundry/stint-x402";
import { createStreamAdapter } from "./adapter.js";

export interface StreamConfig {
  readonly host?: string;
  /** 0 picks a free port (spec §12.4). */
  readonly port?: number;
  /**
   * The origin buyers reach the stream at, such as `https://stream.example.com` behind a proxy that ends TLS: the gate's
   * origin, which session tokens name as their `aud` (spec §7.2) and which starts the `wsUrl` and `resource.url` it
   * answers with. An http or https URL, of which only the origin is kept; any other value throws before the server
   * listens. Default: the address the server listens on.
   */
  readonly origin?: string;
  /** The node's WebSocket endpoint (spec §8, §12.4). */
  readonly rpcWsUrl: string;
  /** The gate's configuration, but its origin and adapter, which the stream supplies. */
  readonly gate: Omit<GateConfig<null>, "origin" | "adapter">;
  /** The resource adapter the gate calls. Default: the stream's own (`createStreamAdapter`), on `rpcWsUrl`. */
  readonly adapter?: ResourceAdapter<null>;
  /**
   * The gate's admin port (spec §7.7), on `127.0.0.1` whatever `host` says, at `port` (default 0, a free one). Absent:
   * no admin port. A key shorter than 32 characters throws, and nothing the stream started stays running.
   */
  readonly admin?: { readonly auth: AdminAuth; readonly port?: number };
  /**
   * An HTML page answered to `GET /` and `HEAD /`, such as a page that says what the deployment sells and how to buy
   * it. Without one, `/` is a 404 like any other path the gate does not serve.
   */
  readonly home?: string;
}

export interface RunningStream {
  readonly url: string;
  /** The gate the stream mounts: the host reports a failure of the resource through it (`reportOutage`, spec §7.6). */
  readonly gate: Gate;
  /** The admin port's URL, when the stream was given `admin`. */
  readonly adminUrl?: string;
  stop(): Promise<void>;
}

/** The origin of an http or https URL. The message does not quote the value, which could carry credentials. */
function httpOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("The stream's origin must be an http or https URL, such as https://stream.example.com");
  }
  return url.origin;
}

/** A static page: no script runs in it, and nothing on it loads from elsewhere. */
function sendHtml(response: ServerResponse, page: string, headOnly: boolean): void {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(page),
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "cache-control": "no-cache",
  });
  response.end(headOnly ? undefined : page);
}

/** The example resource with its gate mounted as middleware (spec §7.6, §8). */
export async function startStream(config: StreamConfig): Promise<RunningStream> {
  const host = config.host ?? "127.0.0.1";
  // Checked before the server listens, with nothing to stop: an origin that does not parse, or that is not http or
  // https, throws here. A host and a port without a scheme parses, but its origin is "null", which no token names.
  const publicOrigin = config.origin === undefined ? undefined : httpOrigin(config.origin);
  // The admin port starts before the public one: a mistake in its keys, or a port already in use, throws before the
  // stream accepts a request, with nothing to stop. The gate needs the public URL, so it does not exist yet: until it
  // does, no session can be tracked, and the admin port answers that none is known.
  let gate: Gate | undefined;
  const admin =
    config.admin &&
    (await createAdminServer(
      { closeByResource: async (session) => (gate === undefined ? { status: "unknown" } : gate.closeByResource(session)) },
      { auth: config.admin.auth, port: config.admin.port, log: config.gate.log },
    ));
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port ?? 0, host, resolve);
    });
  } catch (error) {
    // The public port could not open: the admin port does not stay running.
    await admin?.close();
    throw error;
  }
  const url = `http://${host}:${(server.address() as AddressInfo).port}`;
  const mounted = createGate({
    ...config.gate,
    origin: publicOrigin ?? url,
    adapter: config.adapter ?? createStreamAdapter(createSolanaRpcSubscriptions(config.rpcWsUrl)),
  });
  gate = mounted;

  server.on("request", (request, response) => {
    mounted
      .handleRequest(request, response)
      .then((handled) => {
        if (handled) return;
        if (request.method === "GET" && request.url === "/health") return sendJson(response, 200, { ok: true });
        if (config.home !== undefined && request.url === "/" && (request.method === "GET" || request.method === "HEAD")) {
          return sendHtml(response, config.home, request.method === "HEAD");
        }
        sendJson(response, 404, { error: "not_found" });
      })
      .catch((error: unknown) => {
        config.gate.log?.({ event: "error", error: error instanceof Error ? error.message : String(error) });
        if (!response.headersSent) sendJson(response, 500, { error: "internal" });
      });
  });
  server.on("upgrade", (request, socket, head) => {
    if (!mounted.handleUpgrade(request, socket, head)) socket.destroy();
  });

  return {
    url,
    gate: mounted,
    ...(admin === undefined ? {} : { adminUrl: admin.url }),
    stop: async () => {
      await admin?.close();
      await mounted.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
