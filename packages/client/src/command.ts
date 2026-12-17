import type { Instruction, KeyPairSigner, Rpc, SolanaRpcApi, TransactionSigner } from "@solana/kit";
import { parseKeyFile } from "./keypair.js";

/** Devnet's genesis hash: the command sends nothing to any other network. */
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

export interface CommandDeps {
  readonly rpc: Rpc<SolanaRpcApi>;
  readKeyFile(path: string): string;
  /** Sends `instructions` in one transaction whose fee `payer` pays, and returns its signature once `confirmed`. */
  send(payer: TransactionSigner, instructions: readonly Instruction[]): Promise<string>;
  print(line: string): void;
}

/** The signer of the `--keypair` file. Throws an error that quotes nothing of the file. */
export async function readKeypair(deps: CommandDeps, path: string): Promise<KeyPairSigner> {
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
export function describeFailure(error: unknown): string[] {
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
