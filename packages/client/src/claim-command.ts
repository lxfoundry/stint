import { parseArgs } from "node:util";
import { fetchSysvarClock } from "@solana/sysvars";
import { createNoopSigner, isAddress, type Address } from "@solana/kit";
import { USDC_DEVNET, redactUrls } from "@lxfoundry/stint-x402";
import { findWaitingSessions, planClaim, type ClaimPlan, type Party, type WaitingShare } from "./claim.js";
import { DEVNET_GENESIS_HASH, describeFailure, readKeypair, type CommandDeps } from "./command.js";

const USAGE = [
  "stint claim --keypair <keypair file> [--wallet <address>] [--session <address>] [--list] [--replace-frozen]",
  "Pays the devnet USDC that a closed session still owes, because a token account was closed or frozen. The keypair pays the fee, and the deposit of an account created again.",
  "--wallet: the buyer, the seller or the rent payer to claim for; by default the keypair's own address.",
  "--list: prints what waits, and sends nothing. With --wallet, it needs no --keypair.",
  "--replace-frozen: closes the keypair's own frozen account, which must be empty, and creates it again, in the claim's transaction.",
  "The node is STINT_RPC_URL, an http or https URL.",
  "Give the keypair file's absolute path: the command runs in packages/client.",
].join("\n");

const isoDate = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();

const otherParty = (party: Party): Party => (party === "buyer" ? "seller" : "buyer");

/**
 * One line for a share that waits: whose, how much, why, and until when. Past its deadline, also what keeps the other party
 * from being paid it: that party may be owed nothing, and so have no line of its own.
 *
 * A `--wallet` it names must never make a helper pay the share to the wrong party. So it names the share's owner whenever
 * that collects the share; the other party only to that party itself, or to the rent payer when the owner's frozen account
 * leaves no other way to recover the rent. `mine`: the share is the wallet's or the payer's, who is told what it risks.
 */
function describeShare(share: WaitingShare, { vaultFrozen, accounts, rentPayer }: ClaimPlan, now: bigint, wallet: Address, mine: boolean): string {
  const why: string[] = [];
  if (vaultFrozen) why.push("the session's vault is frozen, and only the token's issuer can thaw it");
  if (share.state === "usable") {
    if (!vaultFrozen) why.push(`its account ${share.account} can receive them`);
  } else {
    const other = otherParty(share.party);
    const what = share.state === "closed" ? "is closed, and can be created again at any time" : "is frozen, and only the token's issuer can thaw it";
    // The deadline runs while the vault is frozen, though no claim can pay anyone until it is thawed.
    const thawed = vaultFrozen ? ", once the vault is thawed" : "";
    const until = share.deadline! > now ? `from ${isoDate(share.deadline!)} the ${other} can claim them${thawed}` : `the ${other} can claim them since ${isoDate(share.deadline!)}${thawed}`;
    const { owner, account, state } = accounts[other];
    const forOther = !mine && (wallet === owner || (wallet === rentPayer && share.state === "frozen"));
    const blocked =
      share.deadline! > now || state === "usable"
        ? ""
        : state === "frozen"
          ? `, but its account ${account} is frozen too`
          : forOther
            ? `, but its account ${account} is closed: ${vaultFrozen ? "once the vault is thawed, " : ""}--wallet ${owner} creates it again and claims, which pays the ${other}`
            : `, but its account ${account} is closed: if anyone creates it again, they can be paid to the ${other}`;
    why.push(`its account ${share.account} ${what}`, `${until}${blocked}`);
    if (share.state === "closed" && !mine && wallet !== owner) {
      why.push(`--wallet ${share.owner} creates it again and ${vaultFrozen ? "keeps them" : "collects them"} for the ${share.party}`);
    }
  }
  return `  ${share.amount} base units for the ${share.party} ${share.owner}: ${why.join("; ")}`;
}

function describePaid({ payouts }: ClaimPlan): string {
  const toBuyer = payouts.refunded + payouts.returned;
  const toSeller = payouts.amount + payouts.redirected;
  const paid = [...(toBuyer > 0n ? [`${toBuyer} base units to the buyer`] : []), ...(toSeller > 0n ? [`${toSeller} base units to the seller`] : [])];
  return `${paid.length === 0 ? "nothing" : paid.join(", ")}${payouts.finished ? "; nothing waits any more, and the session's accounts are closed" : ""}`;
}

/**
 * `stint claim` (spec §9.8): collects what waits in the ended sessions of a wallet. Devnet only, as `stint allowance`:
 * it checks the node's genesis hash before it sends anything. It never sends a claim that could pay the share of the
 * wallet, or of the keypair, to the other party, nor anyone's for a wallet that has no part in the session. Each session is a transaction of its own; one that fails is
 * reported, and the others still go. Returns the exit code: 1 when a claim failed, 0 otherwise.
 */
export async function runClaimCommand(argv: readonly string[], deps: CommandDeps): Promise<number> {
  let values: { keypair?: string; wallet?: string; session?: string; list?: boolean; "replace-frozen"?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        keypair: { type: "string" },
        wallet: { type: "string" },
        session: { type: "string" },
        list: { type: "boolean" },
        "replace-frozen": { type: "boolean" },
      },
      strict: true,
    }));
  } catch (error) {
    deps.print(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const problems: string[] = [];
  // A list signs nothing, so the address alone is enough for it.
  if (values.keypair === undefined && !(values.list && values.wallet !== undefined)) problems.push("--keypair is required, except for --list with --wallet");
  for (const name of ["wallet", "session"] as const) {
    if (values[name] !== undefined && !isAddress(values[name])) problems.push(`--${name} must be an address`);
  }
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
    const payer = values.keypair === undefined ? createNoopSigner(values.wallet as Address) : await readKeypair(deps, values.keypair);
    const wallet = (values.wallet as Address | undefined) ?? payer.address;
    let sessions: Address[];
    if (values.session !== undefined) {
      sessions = [values.session as Address];
    } else {
      try {
        sessions = await findWaitingSessions(deps.rpc, wallet);
      } catch (error) {
        for (const line of describeFailure(error)) deps.print(redactUrls(line));
        deps.print("The node did not list the program's accounts, which some providers' free tiers refuse: give --session, or a node that lists them");
        return 1;
      }
    }
    if (sessions.length === 0) {
      deps.print(`nothing waits for ${wallet}`);
      return 0;
    }
    const printNotReplaced = ({ notReplaced }: ClaimPlan) => {
      if (notReplaced !== undefined) deps.print(`  the wallet's frozen account is not replaced: ${notReplaced}`);
    };
    const printDelegateGone = () =>
      deps.print("An account created again has no delegate: if it funds agents' allowances, run `stint allowance revoke` for each of them, the last with --close-authority, then grant them again");
    let failed = 0;
    for (const session of sessions) {
      try {
        // The chain's clock decides the deadlines, not this machine's. Read for each session: the claims before it take time.
        const { unixTimestamp: now } = await fetchSysvarClock(deps.rpc, { commitment: "confirmed" });
        const plan = await planClaim(deps.rpc, { session, payer, wallet, now, replaceFrozen: values["replace-frozen"] ?? false });
        if (!plan) {
          deps.print(`nothing waits in session ${session}: it is still running, everything has been paid, or no session was ever at this address`);
          continue;
        }
        // Only --session can name one. Its amounts mean nothing to the wallet, and its claim would have it pay for an account of that token.
        if (plan.mint !== USDC_DEVNET.mint) throw new Error(`the session is in another token, ${plan.mint}: this command claims devnet USDC only`);
        if (values.list || plan.instructions.length === 0) {
          deps.print(`waiting: session ${session}`);
          for (const share of plan.shares) deps.print(describeShare(share, plan, now, wallet, share.owner === wallet || share.owner === payer.address));
          if (plan.forfeits !== undefined) {
            const what = plan.vaultFrozen ? "creating the account again" : "a claim sent now";
            const { owner, state } = plan.accounts[plan.forfeits];
            // With a closed account, the share's own line has named the --wallet that collects it.
            const helper = owner !== wallet && owner !== payer.address;
            const instead = helper && state === "frozen" ? `. Only the ${plan.forfeits} can still collect it, with its own keypair and --replace-frozen, if the account is empty` : "";
            deps.print(`  ${what} could pay the ${plan.forfeits}'s share to the ${otherParty(plan.forfeits)}: this command does not send it${instead}`);
          }
          printNotReplaced(plan);
          continue;
        }
        let signature: string;
        try {
          signature = await deps.send(payer, plan.instructions);
        } catch (error) {
          // A claim can land without its confirmation being seen, and anyone can send one.
          const waited = plan.shares.map(({ party }) => party);
          const left = await planClaim(deps.rpc, { session, payer, wallet, now }).then((after) => after?.shares.map(({ party }) => party) ?? [], () => waited);
          const gone = waited.filter((party) => !left.includes(party));
          if (gone.length === 0 && left.length > 0) throw error;
          const { amount, returned, refunded, redirected } = plan.payouts;
          const pays = { buyer: refunded + redirected > 0n, seller: amount + returned > 0n };
          // A claim pays every share it can at once: with one of them still waiting, this one did not land.
          if (left.some((party) => plan.vaultFrozen || pays[party])) {
            deps.print(`the ${gone.join("'s share and the ")}'s share no longer waits in session ${session}: another claim paid it`);
            throw error;
          }
          // Not "claimed": past the deadline, another claim can have paid the wallet's share to the other party.
          const what = left.length === 0 ? "nothing waits any more" : `the ${gone.join("'s share and the ")}'s share no longer waits`;
          deps.print(`${what} in session ${session}: the claim reported an error, but it landed, or another one did`);
          deps.print("Check that the share arrived: past its deadline, another claim can have paid it to the other party");
          if (plan.instructions.length > 1) printDelegateGone();
          continue;
        }
        if (plan.vaultFrozen) {
          deps.print(`created: the wallet's token account, for session ${session}. The session's vault is frozen: claim again once the token's issuer has thawed it`);
          deps.print("Keep the account open: while it can receive, the other party cannot be paid the share");
          printDelegateGone();
        } else {
          deps.print(`claimed: session ${session}: ${describePaid(plan)}`);
          printNotReplaced(plan);
          if (plan.instructions.length > 1) printDelegateGone();
        }
        deps.print(`transaction ${signature}`);
      } catch (error) {
        failed += 1;
        for (const line of [`session ${session}:`, ...describeFailure(error)]) deps.print(redactUrls(line));
      }
    }
    return failed === 0 ? 0 : 1;
  } catch (error) {
    // A node's error can quote its URL, which may carry an API key: every URL is reduced to its scheme and host.
    for (const line of describeFailure(error)) deps.print(redactUrls(line));
    return 1;
  }
}
