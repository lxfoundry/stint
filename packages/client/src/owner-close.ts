import {
  fetchEncodedAccount,
  getBase58Decoder,
  getBase64Encoder,
  type Address,
  type Base58EncodedBytes,
  type Instruction,
  type MaybeEncodedAccount,
  type ReadonlyUint8Array,
  type Rpc,
  type SolanaRpcApi,
  type TransactionSigner,
} from "@solana/kit";
import {
  CloseKind,
  SESSION_DISCRIMINATOR,
  STINT_PROGRAM_ADDRESS,
  decodeSession,
  eventAccounts,
  getCloseInstruction,
  getSessionDecoder,
  getSessionSize,
  hasEnded,
} from "@lxfoundry/stint-program-client";
import { associatedTokenAddress } from "@lxfoundry/stint-x402";

/**
 * Where a session account stores `authority` and `refund_owner` (`programs/stint/src/state.rs`): after the discriminator
 * (8), the version (1) and the bump (1) comes the authority; then the seed (8), the mint, the receiver and the receiver
 * authorizer (32 each) come before the refund owner.
 */
export const SESSION_AUTHORITY_OFFSET = 10n;
export const SESSION_REFUND_OWNER_OFFSET = 146n;

/**
 * A session that the refund owner cannot close this way, said before anything is signed. `closed`: no session at the
 * address, or one that has ended, which is what a close that came first leaves; `not-session`: the address holds an
 * account that is not a session of the program; `not-owner`: the owner does not fund it; `other-agent`: another key opened it.
 */
export class OwnerCloseError extends Error {
  override name = "OwnerCloseError";
  constructor(
    message: string,
    readonly reason: "closed" | "not-session" | "not-owner" | "other-agent",
  ) {
    super(message);
  }
}

/** Whether `data` is a session account's: its size and its discriminator. */
function isSessionData(data: ReadonlyUint8Array): boolean {
  return data.length === getSessionSize() && SESSION_DISCRIMINATOR.every((byte, index) => data[index] === byte);
}

/** The System Program, which owns the account that lamports sent to a closed session's address leave there. */
const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111" as Address;

type ExistingAccount = Extract<MaybeEncodedAccount, { readonly exists: true }>;

/**
 * Whether `account` is what a close leaves at a session's address: no account, or, once lamports are sent there (S12), an
 * account of the System Program with no data.
 */
export function isClosedAddress(account: MaybeEncodedAccount): boolean {
  return !account.exists || (account.programAddress === SYSTEM_PROGRAM_ADDRESS && account.data.length === 0);
}

/** Whether `account` holds a session, running or ended: an account of the program with a session's bytes. */
export function isSession(account: ExistingAccount): boolean {
  return account.programAddress === STINT_PROGRAM_ADDRESS && isSessionData(account.data);
}

/**
 * Whether `session` is over, read at `confirmed`: its address is a closed one (see `isClosedAddress`), or holds a session
 * that a close has ended and whose account stays while a share waits (spec §4.3). An account of anything else is neither.
 */
export async function isSessionOver(rpc: Rpc<SolanaRpcApi>, session: Address): Promise<boolean> {
  const account = await fetchEncodedAccount(rpc, session, { commitment: "confirmed" });
  if (!account.exists || isClosedAddress(account)) return true;
  return isSession(account) && hasEnded(decodeSession(account).data);
}

/**
 * The open sessions whose authority is `agent` and whose refund owner is `owner`: with an allowance, the agent's sessions
 * that the owner funds (spec §10.2). Read at `confirmed`, from the program's accounts, which some providers' free tiers
 * refuse to list.
 */
export async function findOwnerSessions(
  rpc: Rpc<SolanaRpcApi>,
  options: { readonly owner: Address; readonly agent: Address },
): Promise<Address[]> {
  const base58 = (value: string) => value as Base58EncodedBytes;
  const accounts = await rpc
    .getProgramAccounts(STINT_PROGRAM_ADDRESS, {
      commitment: "confirmed",
      encoding: "base64",
      // Four filters: the most a node accepts in one request.
      filters: [
        { dataSize: BigInt(getSessionSize()) },
        { memcmp: { offset: 0n, bytes: base58(getBase58Decoder().decode(SESSION_DISCRIMINATOR)), encoding: "base58" } },
        { memcmp: { offset: SESSION_AUTHORITY_OFFSET, bytes: base58(options.agent), encoding: "base58" } },
        { memcmp: { offset: SESSION_REFUND_OWNER_OFFSET, bytes: base58(options.owner), encoding: "base58" } },
      ],
    })
    .send();
  // The node takes no fifth filter: those that have ended, whose refund waits, are left out here.
  const decoder = getSessionDecoder();
  const base64 = getBase64Encoder();
  return accounts.filter(({ account }) => !hasEnded(decoder.decode(base64.encode(account.data[0])))).map(({ pubkey }) => pubkey);
}

/**
 * A `Standard` close of `session` signed by `owner` as its refund owner (spec §4.3): before `paid_until` the program
 * accepts it from the refund owner, and charges what the authority's close would. Every account is derived from the
 * session as stored. Refuses, with an `OwnerCloseError`, an address that holds no open session, an account that is not a
 * session, a session that `owner` does not fund, and, when `agent` is given, a session another key opened.
 */
export async function ownerCloseInstruction(
  rpc: Rpc<SolanaRpcApi>,
  options: { readonly owner: TransactionSigner; readonly session: Address; readonly agent?: Address },
): Promise<Instruction> {
  const { owner, session, agent } = options;
  const account = await fetchEncodedAccount(rpc, session, { commitment: "confirmed" });
  // `!account.exists` only narrows the type for what follows: `isClosedAddress` covers it.
  if (!account.exists || isClosedAddress(account)) throw new OwnerCloseError(`no open session at ${session}`, "closed");
  if (!isSession(account)) {
    throw new OwnerCloseError(`${session} is not a session: it is an account of ${account.programAddress}`, "not-session");
  }
  const stored = decodeSession(account).data;
  if (hasEnded(stored)) throw new OwnerCloseError(`session ${session} has already been closed`, "closed");
  if (stored.refundOwner !== owner.address) {
    throw new OwnerCloseError(`session ${session} refunds ${stored.refundOwner}, not ${owner.address}: only its refund owner may close it`, "not-owner");
  }
  if (agent !== undefined && stored.authority !== agent) {
    throw new OwnerCloseError(`session ${session} belongs to ${stored.authority}, not to the agent ${agent}`, "other-agent");
  }
  return getCloseInstruction({
    closer: owner,
    session,
    vault: await associatedTokenAddress(session, stored.mint),
    receiverToken: await associatedTokenAddress(stored.receiver, stored.mint),
    refundTo: await associatedTokenAddress(stored.refundOwner, stored.mint),
    rentPayer: stored.rentPayer,
    ...(await eventAccounts()),
    kind: CloseKind.Standard,
  });
}
