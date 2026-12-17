import { parseArgs } from "node:util";
import {
  isAddress,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
  type TransactionSigner,
} from "@solana/kit";
import {
  allowanceAccounts,
  fetchMaybeSubscriptionAuthority,
  grantInstructions,
  revokeInstructions,
} from "@lxfoundry/stint-subscriptions-client";
import type { ClosedEvent } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET, fetchClosedEvent, findClose, redactUrls, waitingOf } from "@lxfoundry/stint-x402";
import { readAllowance } from "./allowance.js";
import { parseKeyFile } from "./keypair.js";
import { OwnerCloseError, findOwnerSessions, isSessionOver, ownerCloseInstruction } from "./owner-close.js";

/** Devnet's genesis hash: the command sends nothing to any other network. */
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

export interface CommandDeps {
  readonly rpc: Rpc<SolanaRpcApi>;
  readKeyFile(path: string): string;
  /** Sends `instructions` in one transaction whose fee `payer` pays, and returns its signature once `confirmed`. */
  send(payer: TransactionSigner, instructions: readonly Instruction[]): Promise<string>;
  print(line: string): void;
}

const USAGE = [
  "stint allowance grant  --keypair <owner keypair file> --agent <address> --per-period <base units> --period <seconds> --expires <ISO 8601 date> [--nonce <n>]",
  "stint allowance revoke --keypair <owner keypair file> --agent <address> [--nonce <n>] [--close-authority]",
  "stint allowance status --owner <address> --agent <address> [--nonce <n>]",
  "stint allowance close  --keypair <owner keypair file> --agent <address> [--session <address>]",
  "The node is STINT_RPC_URL, an http or https URL.",
  "Give the keypair file's absolute path: the command runs in packages/client. The owner's USDC account must exist.",
].join("\n");

/** The longest period the program accepts: a year (its `MAX_DELEGATION_PERIOD_SECS`). */
const MAX_PERIOD_SECONDS = 31_536_000n;

async function readKeypair(deps: CommandDeps, path: string): Promise<KeyPairSigner> {
  try {
    return await parseKeyFile(deps.readKeyFile(path));
  } catch {
    // Nothing is taken from the error: a parser's message quotes the start of the text it was given.
    throw new Error(`--keypair ${path}: the file cannot be read, or does not hold a keypair as a JSON array of 64 bytes`);
  }
}

/** The most causes followed: a chain is short, and the bound keeps a cycle from running for ever. */
const MAX_CAUSES = 8;

/**
 * Why a call failed, a line each: the error's message, then the message of each cause in turn, then the logs of a
 * simulation. Kit reports a refused transaction as "Transaction simulation failed", and keeps the program's error in
 * the cause and the program's logs in the context.
 */
function describeFailure(error: unknown): string[] {
  const lines: string[] = [];
  const logs: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSES; depth++) {
    const prefix = depth === 0 ? "" : "caused by: ";
    if (current instanceof Error) {
      lines.push(`${prefix}${current.message}`);
      const found = (current as { context?: { logs?: unknown } }).context?.logs;
      if (Array.isArray(found)) logs.push(...found.filter((line): line is string => typeof line === "string"));
      current = current.cause;
    } else {
      if (depth === 0 || typeof current === "string") lines.push(`${prefix}${String(current)}`);
      break;
    }
  }
  return logs.length === 0 ? lines : [...lines, "logs:", ...logs.map((line) => `  ${line}`)];
}

/**
 * `stint allowance grant | revoke | status | close` (spec §10.1). Devnet only: it checks the node's genesis hash before it sends
 * anything. The owner signs and pays the fee and the rent of the grant's accounts. Returns the exit code; problems are
 * printed, never a key's contents or the node's URL.
 */
export async function runAllowanceCommand(argv: readonly string[], deps: CommandDeps): Promise<number> {
  const [action, ...rest] = argv;
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...rest],
      options: {
        keypair: { type: "string" },
        owner: { type: "string" },
        agent: { type: "string" },
        session: { type: "string" },
        "per-period": { type: "string" },
        period: { type: "string" },
        expires: { type: "string" },
        nonce: { type: "string" },
        "close-authority": { type: "boolean" },
      },
      strict: true,
    }));
  } catch (error) {
    deps.print(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const problems: string[] = [];
  const text = (name: string): string | undefined => (typeof values[name] === "string" ? (values[name] as string) : undefined);
  const needAddress = (name: string): Address | undefined => {
    const value = text(name);
    if (value === undefined || !isAddress(value)) problems.push(`--${name} must be an address`);
    return value !== undefined && isAddress(value) ? value : undefined;
  };
  const whole = (name: string, min: bigint, fallback?: bigint): bigint | undefined => {
    const value = text(name);
    if (value === undefined && fallback !== undefined) return fallback;
    if (value === undefined || !/^\d+$/.test(value) || BigInt(value) < min) {
      problems.push(`--${name} must be a whole number of at least ${min}`);
      return undefined;
    }
    return BigInt(value);
  };
  if (!["grant", "revoke", "status", "close"].includes(action ?? "")) {
    deps.print(USAGE);
    return 2;
  }
  const agent = needAddress("agent");
  const nonce = whole("nonce", 0n, 0n);
  // A session records its authority and its refund owner, not the delegation that funded it: close cannot select by grant.
  if (action === "close" && text("nonce") !== undefined) {
    problems.push("--nonce does not apply to close: it ends every session of the agent that refunds this owner, whichever grant funded it");
  }
  const mint = USDC_DEVNET.mint;
  let perPeriod: bigint | undefined;
  let period: bigint | undefined;
  let expiresAt: bigint | undefined;
  if (action === "grant") {
    perPeriod = whole("per-period", 1n);
    period = whole("period", 1n);
    if (period !== undefined && period > MAX_PERIOD_SECONDS) problems.push(`--period may be at most ${MAX_PERIOD_SECONDS} s, the program's limit`);
    const expires = Date.parse(text("expires") ?? "");
    if (Number.isNaN(expires) || expires <= Date.now()) problems.push("--expires must be an ISO 8601 date in the future");
    else expiresAt = BigInt(Math.floor(expires / 1000));
  }
  const ownerAddress = action === "status" ? needAddress("owner") : undefined;
  const sessionText = text("session");
  if (action === "close" && sessionText !== undefined && !isAddress(sessionText)) problems.push("--session must be an address");
  if (action !== "status" && text("keypair") === undefined) problems.push("--keypair is required");
  if (problems.length > 0) {
    deps.print(`${problems.join("\n")}\n${USAGE}`);
    return 2;
  }
  try {
    const genesis = await deps.rpc.getGenesisHash().send();
    if (genesis !== DEVNET_GENESIS_HASH) {
      deps.print(`The node reports genesis hash ${genesis}, which is not devnet's: nothing is sent`);
      return 1;
    }
    if (action === "status") {
      const report = await readAllowance(deps.rpc, { owner: ownerAddress!, agent: agent!, mint, nonce: nonce! });
      const p = report.period;
      deps.print(`delegation ${report.delegation}`);
      deps.print(p ? `${p.status}: ${p.pulled} of ${p.perPeriod} pulled this period, ${p.available} left; the period ends at ${p.periodEnd}${p.expiresAt === 0n ? "" : `; expires at ${p.expiresAt}`}` : "no such allowance");
      deps.print(`the owner holds ${report.ownerBalance}`);
      return 0;
    }
    const owner = await readKeypair(deps, text("keypair")!);
    if (action === "close") return await closeSessions(deps, owner, agent!, sessionText as Address | undefined);
    const accounts = await allowanceAccounts({ owner: owner.address, agent: agent!, mint, nonce: nonce! });
    if (action === "grant") {
      const authority = await fetchMaybeSubscriptionAuthority(deps.rpc, accounts.subscriptionAuthority, { commitment: "confirmed" });
      const instructions = await grantInstructions({
        owner,
        agent: agent!,
        mint,
        perPeriod: perPeriod!,
        periodSeconds: period!,
        expiresAt: expiresAt!,
        nonce: nonce!,
        ...(authority.exists ? { existingInitId: authority.data.initId } : {}),
      });
      const signature = await deps.send(owner, instructions);
      deps.print(`granted: delegation ${accounts.delegation}, ${perPeriod} base units every ${period} s until ${new Date(Number(expiresAt) * 1000).toISOString()}`);
      deps.print(`transaction ${signature}`);
      return 0;
    }
    const closeAuthority =
      values["close-authority"] === true ? { subscriptionAuthority: accounts.subscriptionAuthority, ownerToken: accounts.ownerToken, mint } : undefined;
    const signature = await deps.send(owner, revokeInstructions({ owner, delegation: accounts.delegation, ...(closeAuthority ? { closeAuthority } : {}) }));
    deps.print(
      `revoked: delegation ${accounts.delegation}${closeAuthority ? ", and the owner's Subscription Authority closed, with its approval on the owner's USDC account" : ""}`,
    );
    deps.print(`transaction ${signature}`);
    return 0;
  } catch (error) {
    // A node's error can quote its URL, which may carry an API key: every URL is reduced to its scheme and host.
    for (const line of describeFailure(error)) deps.print(redactUrls(line));
    return 1;
  }
}

/** Whether `session` is over now. A read that fails says nothing, so the caller keeps the failure it has. */
async function closedMeanwhile(rpc: Rpc<SolanaRpcApi>, session: Address): Promise<boolean> {
  try {
    return await isSessionOver(rpc, session);
  } catch {
    return false;
  }
}

/** Says what a close left waiting, if anything (spec §4.3). A read that fails says nothing: the close has landed. */
async function printWaiting(deps: CommandDeps, close: Promise<ClosedEvent | undefined>): Promise<void> {
  const event = await close.catch(() => undefined);
  const waiting = event && waitingOf(event);
  if (!waiting) return;
  if (waiting.refund !== "0") {
    // What a session that ended at or after `paid_until` leaves has no deadline.
    const from = event.at < event.paidUntil ? `from ${new Date(waiting.until * 1000).toISOString()} on` : "at any time";
    deps.print(`${waiting.refund} base units could not be refunded, because a token account is closed or frozen: they wait for a claim, and the seller may be able to claim them ${from}`);
  }
  if (waiting.receiver !== "0") deps.print(`${waiting.receiver} base units wait for the seller, because a token account is closed or frozen`);
}

/**
 * `stint allowance close`: ends the agent's sessions that the owner funds, before their paid time runs out (spec §4.3,
 * §10.1). Each is a `Standard` close signed by the owner as refund owner, in its own transaction, whose fee the owner
 * pays. A close that fails is reported, and the others still go: the exit code is then 1.
 */
async function closeSessions(deps: CommandDeps, owner: KeyPairSigner, agent: Address, session: Address | undefined): Promise<number> {
  let sessions: Address[];
  if (session !== undefined) {
    sessions = [session];
  } else {
    try {
      sessions = await findOwnerSessions(deps.rpc, { owner: owner.address, agent });
    } catch (error) {
      for (const line of describeFailure(error)) deps.print(redactUrls(line));
      deps.print("The node did not list the program's accounts, which some providers' free tiers refuse: give --session, or a node that lists them");
      return 1;
    }
  }
  if (sessions.length === 0) {
    deps.print(`no open session of agent ${agent} refunds this owner`);
    return 0;
  }
  // Sessions this run closed, or found closed after its own send: what the revoke reminder is about.
  let closed = 0;
  let failed = 0;
  for (const target of sessions) {
    try {
      const instruction = await ownerCloseInstruction(deps.rpc, { owner, session: target, agent });
      const signature = await deps.send(owner, [instruction]);
      closed += 1;
      deps.print(`closed: session ${target}`);
      deps.print(`transaction ${signature}`);
      await printWaiting(deps, fetchClosedEvent(deps.rpc, signature, { attempts: 5, delayMs: 400 }));
    } catch (error) {
      // Another close came first (the gate's, the sweeper's or the agent's): nothing is left to do.
      if (error instanceof OwnerCloseError && error.reason === "closed") {
        deps.print(`already closed: session ${target}`);
        continue;
      }
      // The close reported an error and the session is over: this run's own transaction may have landed (a confirmation
      // timeout, an error while polling), so the close is not attributed to anyone else.
      if (!(error instanceof OwnerCloseError) && (await closedMeanwhile(deps.rpc, target))) {
        closed += 1;
        deps.print(`closed: session ${target} (the close reported an error, but the session is closed)`);
        await printWaiting(deps, findClose(deps.rpc, target).then((found) => found?.event));
        continue;
      }
      failed += 1;
      // A refusal of our own says what it is; anything else is described as the other actions describe theirs.
      const lines = error instanceof OwnerCloseError ? [error.message] : [`session ${target}:`, ...describeFailure(error)];
      for (const line of lines) deps.print(redactUrls(line));
    }
  }
  if (closed > 0) deps.print("Closing does not stop the agent from opening new sessions: `stint allowance revoke` does");
  return failed === 0 ? 0 : 1;
}
