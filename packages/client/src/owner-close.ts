import {
  fetchEncodedAccount,
  getBase58Decoder,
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
  getSessionSize,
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
 * A session that the refund owner cannot close this way, said before anything is signed. `closed`: no session of the
 * program at the address, which is what a close that came first leaves; `not-owner`: the owner does not fund it;
 * `other-agent`: another key opened it.
 */
export class OwnerCloseError extends Error {
  override name = "OwnerCloseError";
  constructor(
    message: string,
    readonly reason: "closed" | "not-owner" | "other-agent",
  ) {
    super(message);
  }
}

/** Whether `data` is a session account's: its size and its discriminator. */
function isSessionData(data: ReadonlyUint8Array): boolean {
  return data.length === getSessionSize() && SESSION_DISCRIMINATOR.every((byte, index) => data[index] === byte);
}

/**
 * Whether `account` is an open session. Anyone can send lamports to a closed session's address (S12): only an account of
 * the program holding a session's bytes is a session.
 */
function isOpenSession(account: MaybeEncodedAccount): account is Extract<MaybeEncodedAccount, { readonly exists: true }> {
  return account.exists && account.programAddress === STINT_PROGRAM_ADDRESS && isSessionData(account.data);
}

/** Whether `session` is still an open session, read at `confirmed`: false once a close has ended it. */
export async function isSessionOpen(rpc: Rpc<SolanaRpcApi>, session: Address): Promise<boolean> {
  return isOpenSession(await fetchEncodedAccount(rpc, session, { commitment: "confirmed" }));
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
  return accounts.map(({ pubkey }) => pubkey);
}

/**
 * A `Standard` close of `session` signed by `owner` as its refund owner (spec §4.3): before `paid_until` the program
 * accepts it from the refund owner, and charges what the authority's close would. Every account is derived from the
 * session as stored. Refuses, with an `OwnerCloseError`, an address that holds no session, a session that `owner` does
 * not fund, and, when `agent` is given, a session another key opened.
 */
export async function ownerCloseInstruction(
  rpc: Rpc<SolanaRpcApi>,
  options: { readonly owner: TransactionSigner; readonly session: Address; readonly agent?: Address },
): Promise<Instruction> {
  const { owner, session, agent } = options;
  const account = await fetchEncodedAccount(rpc, session, { commitment: "confirmed" });
  if (!isOpenSession(account)) {
    throw new OwnerCloseError(`no open session at ${session}`, "closed");
  }
  const stored = decodeSession(account).data;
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
