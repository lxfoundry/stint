import {
  getCloseAccountInstruction,
  getCreateAssociatedTokenIdempotentInstruction,
} from "@solana-program/token";
import {
  fetchEncodedAccount,
  getBase58Decoder,
  getBase64Encoder,
  type Address,
  type Base58EncodedBytes,
  type Instruction,
  type Rpc,
  type SolanaRpcApi,
  type TransactionSigner,
} from "@solana/kit";
import {
  SESSION_DISCRIMINATOR,
  STINT_PROGRAM_ADDRESS,
  claimDeadline,
  decodeSession,
  getSessionDecoder,
  getSessionSize,
  hasEnded,
  payoutsAt,
  type Payouts,
  type TokenState,
} from "@lxfoundry/stint-program-client";
import { USDC_DEVNET, claimInstruction, readPayoutAccounts } from "@lxfoundry/stint-x402";
import { SESSION_REFUND_OWNER_OFFSET, isClosedAddress, isSession } from "./owner-close.js";

/** Where a session account stores `mint`, `receiver` and `rent_payer` (`programs/stint/src/state.rs`). */
export const SESSION_MINT_OFFSET = 50n;
export const SESSION_RECEIVER_OFFSET = 82n;
export const SESSION_RENT_PAYER_OFFSET = 178n;

/**
 * The sessions that have ended while a share still waits, and in which `wallet` is the refund owner, the receiver or the
 * rent payer (spec §4.3). Read at `confirmed`, from the program's accounts, which some providers' free tiers refuse to
 * list.
 *
 * Only those in `mint`, devnet USDC by default. The program takes any token, so anyone can open and close a session in a
 * worthless one that names this wallet: a claim would make the wallet pay for an account of that token, and return the
 * opener's rent.
 */
export async function findWaitingSessions(rpc: Rpc<SolanaRpcApi>, wallet: Address, mint: Address = USDC_DEVNET.mint): Promise<Address[]> {
  const base58 = (value: string) => value as Base58EncodedBytes;
  const decoder = getSessionDecoder();
  const base64 = getBase64Encoder();
  const found = new Set<Address>();
  for (const offset of [SESSION_REFUND_OWNER_OFFSET, SESSION_RECEIVER_OFFSET, SESSION_RENT_PAYER_OFFSET]) {
    const accounts = await rpc
      .getProgramAccounts(STINT_PROGRAM_ADDRESS, {
        commitment: "confirmed",
        encoding: "base64",
        filters: [
          { dataSize: BigInt(getSessionSize()) },
          { memcmp: { offset: 0n, bytes: base58(getBase58Decoder().decode(SESSION_DISCRIMINATOR)), encoding: "base58" } },
          { memcmp: { offset, bytes: base58(wallet), encoding: "base58" } },
          // The fourth filter is the last one a node accepts: whether the session has ended is read from the answer.
          { memcmp: { offset: SESSION_MINT_OFFSET, bytes: base58(mint), encoding: "base58" } },
        ],
      })
      .send();
    for (const { pubkey, account } of accounts) {
      if (hasEnded(decoder.decode(base64.encode(account.data[0])))) found.add(pubkey);
    }
  }
  return [...found];
}

/**
 * How long before its deadline a wallet's own share is treated as past it, in seconds: a claim sent before the deadline can
 * land after it, since a transaction stays valid for over a minute.
 */
export const DEADLINE_MARGIN_SECONDS = 300n;

export type Party = "buyer" | "seller";

/** Where a claim pays a party of a session. */
export interface PartyAccount {
  /** The party's wallet: the session's refund owner, or its receiver. */
  readonly owner: Address;
  /** That wallet's associated token account. */
  readonly account: Address;
  readonly state: TokenState;
}

/** A share that waits in an ended session, and the account it is owed to. */
export interface WaitingShare extends PartyAccount {
  readonly party: Party;
  /** In base units. */
  readonly amount: bigint;
  /** Unix seconds: from then on, the other party can be paid it, once the vault is not frozen. Undefined when the account is usable. */
  readonly deadline?: bigint;
}

/** What can be done now for an ended session: `instructions` is empty when there is nothing to send. */
export interface ClaimPlan {
  readonly session: Address;
  /** The session's token, which the amounts are in. Anyone can open a session in a worthless one: check it before sending. */
  readonly mint: Address;
  readonly shares: readonly WaitingShare[];
  /** Both parties' accounts, also of one that is owed nothing: past a deadline, the other party's can be what blocks a share. */
  readonly accounts: Readonly<Record<Party, PartyAccount>>;
  /** Paid the session's rent, and gets it back once nothing waits. */
  readonly rentPayer: Address;
  readonly vaultFrozen: boolean;
  /** What a claim would pay, the wallet's own account recreated or replaced first where `instructions` does so. */
  readonly payouts: Payouts;
  /**
   * The claim, after what makes the wallet's account usable. While the vault is frozen nothing can be claimed, and they only
   * create the account again: once it can receive, its share has no deadline to lose.
   */
  readonly instructions: readonly Instruction[];
  /**
   * Whose share could go to the other party if what can be done now were sent, when that party is the wallet or the payer, or
   * when the wallet has no part in the session: its deadline has passed, or is less than `DEADLINE_MARGIN_SECONDS` away.
   * `instructions` is then empty.
   */
  readonly forfeits: Party | undefined;
  /** Why the wallet's frozen account is not replaced. */
  readonly notReplaced?: string;
}

export interface ClaimOptions {
  readonly session: Address;
  /** Pays the fee, and the deposit of an account it recreates. */
  readonly payer: TransactionSigner;
  /** The wallet claimed for: if its token account is closed and it can be paid a share, the claim recreates the account first. */
  readonly wallet: Address;
  /** Replaces the wallet's own frozen account, which must be empty, in the same transaction as the claim. `payer` must be the wallet. */
  readonly replaceFrozen?: boolean;
  /** Unix seconds, on the chain's clock, read just before: the deadlines are judged by it. */
  readonly now: bigint;
}

/**
 * The claim of what waits in an ended session, as the program would judge it at `now` (spec §4.3), or undefined when no
 * ended session is at the address: the last share may have been paid since it was listed. An account that is not a session
 * throws. Nothing is signed or sent.
 *
 * A claim pays whoever the program says, so one that lands past a deadline can pay a share to the other party. The plan never
 * risks the wallet's own share, nor the payer's, who may name the other party as the wallet: it has no instructions from
 * `DEADLINE_MARGIN_SECONDS` before the deadline on, and says so (`forfeits`). Nor does it risk anyone's for a wallet that is
 * neither party nor the rent payer: whoever helps to collect a share names its owner as the wallet.
 *
 * The instructions belong in one transaction. With the wallet's account closed or replaced in a transaction of its own, a
 * claim that lands before the next one finds it closed, and past the deadline pays its share to the other party.
 */
export async function planClaim(rpc: Rpc<SolanaRpcApi>, options: ClaimOptions): Promise<ClaimPlan | undefined> {
  const { session, payer, wallet, replaceFrozen, now } = options;
  const read = await fetchEncodedAccount(rpc, session, { commitment: "confirmed" });
  // `!read.exists` only narrows the type for what follows: `isClosedAddress` covers it.
  if (!read.exists || isClosedAddress(read)) return undefined;
  if (!isSession(read)) throw new Error(`${session} is not a session: it is an account of ${read.programAddress}`);
  const stored = decodeSession(read).data;
  if (!hasEnded(stored)) return undefined;
  const accounts = await readPayoutAccounts(rpc, session, stored);
  const parties: ClaimPlan["accounts"] = {
    buyer: { owner: stored.refundOwner, account: accounts.refundTo, state: accounts.refund },
    seller: { owner: stored.receiver, account: accounts.receiverToken, state: accounts.receiver },
  };
  const share = (party: Party, amount: bigint): WaitingShare => {
    const deadline = claimDeadline(stored, party === "buyer" ? "refund" : "receiver", parties[party].state);
    return { party, ...parties[party], amount, ...(deadline === undefined ? {} : { deadline }) };
  };
  const shares = [
    share("buyer", accounts.vault.amount - stored.receiverWaiting),
    share("seller", stored.receiverWaiting),
  ].filter(({ amount }) => amount > 0n);
  const own = shares.find(({ owner }) => owner === wallet);
  const side = wallet === stored.refundOwner ? "refund" : wallet === stored.receiver ? "receiver" : undefined;

  /** What a claim that lands at `at` would pay, with the wallet's account in `state` if given. */
  const payoutsWith = (state?: TokenState, at = now, vault = accounts.vault) =>
    payoutsAt({
      session: stored,
      vault,
      receiver: stored.receiver === wallet ? (state ?? accounts.receiver) : accounts.receiver,
      refund: stored.refundOwner === wallet ? (state ?? accounts.refund) : accounts.refund,
      now: at,
    });
  const total = ({ amount, returned, refunded, redirected }: Payouts) => amount + returned + refunded + redirected;

  const before: Instruction[] = [];
  let payouts = payoutsWith();
  let becomes: TokenState | undefined;
  let notReplaced: string | undefined;
  if (side) {
    const account = side === "refund" ? accounts.refundTo : accounts.receiverToken;
    const create = getCreateAssociatedTokenIdempotentInstruction({ payer, ata: account, owner: wallet, mint: stored.mint });
    const usable = payoutsWith("usable");
    // Also for a wallet that is owed nothing, when the other party's share, past its deadline, has no other way out.
    if (accounts[side] === "closed" && (own || total(usable) > total(payouts))) {
      before.push(create);
      [payouts, becomes] = [usable, "usable"];
    } else if (accounts[side] === "frozen" && (own || replaceFrozen)) {
      notReplaced = whyNotReplaced(own !== undefined, payer.address, wallet, accounts.held[side], accounts.closer[side], replaceFrozen);
      if (notReplaced === undefined) {
        before.push(getCloseAccountInstruction({ account, destination: wallet, owner: payer }), create);
        [payouts, becomes] = [usable, "usable"];
      }
    }
  }
  const pays = payouts.finished || total(payouts) > 0n;
  const possible = pays ? [...before, await claimInstruction(session, stored)] : before;
  // Judged as late as the claim could land: once the other party can be paid a share, it always can, so this covers `now` too.
  // And as if the vault were thawed: an account created while it is frozen can be paid by anyone's claim after the thaw.
  const latest = payoutsWith(becomes, now + DEADLINE_MARGIN_SECONDS, { ...accounts.vault, frozen: false });
  const outsider = side === undefined && wallet !== stored.rentPayer;
  const lost = shares.find(({ party, owner }) => (outsider || owner === wallet || owner === payer.address) && (party === "buyer" ? latest.redirected : latest.returned) > 0n);
  const forfeits = possible.length > 0 ? lost?.party : undefined;
  return {
    session,
    mint: stored.mint,
    shares,
    accounts: parties,
    rentPayer: stored.rentPayer,
    vaultFrozen: accounts.vault.frozen,
    payouts,
    instructions: forfeits === undefined ? possible : [],
    forfeits,
    ...(notReplaced === undefined ? {} : { notReplaced }),
  };
}

/** Why the wallet's frozen account is not closed and created again; undefined when it is. */
function whyNotReplaced(owed: boolean, payer: Address, wallet: Address, held: bigint, closer: Address | undefined, asked = false): string | undefined {
  if (!owed) return "nothing waits for it in this session";
  if (held > 0n) return `it holds ${held} base units, and SPL Token closes only an empty account`;
  if (closer !== wallet) return `only its close authority, ${closer}, can close it`;
  if (payer !== wallet) return "only its owner can close it: give the wallet's own keypair";
  return asked ? undefined : "it is empty, so --replace-frozen can close it and create it again";
}
