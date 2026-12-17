import { AccountState, fetchMaybeToken, getFreezeAccountInstruction, getThawAccountInstruction } from "@solana-program/token";
import type { Address, Rpc, SolanaRpcApi, TransactionSigner } from "@solana/kit";
import type { ChainControl } from "@lxfoundry/stint-conformance";
import { sendInstructions } from "../network/transactions.js";
import { USDC_DEVNET_MINT } from "./usdc.js";

/**
 * Freezes and thaws USDC accounts with the real `FreezeAccount` and `ThawAccount` instructions, as the mint's freeze
 * authority (spec §12.2, §12.3, S10). `feePayer` pays the fees, so that the authority needs no SOL.
 */
export function createChainControl(options: {
  readonly rpc: Rpc<SolanaRpcApi>;
  readonly feePayer: TransactionSigner;
  readonly freezeAuthority: TransactionSigner;
}): ChainControl {
  const { rpc, feePayer, freezeAuthority } = options;
  /** SPL Token refuses to freeze a frozen account, and to thaw one that is not: the state is read first. */
  const isFrozen = async (account: Address): Promise<boolean | undefined> => {
    const held = await fetchMaybeToken(rpc, account, { commitment: "confirmed" });
    return held.exists ? held.data.state === AccountState.Frozen : undefined;
  };
  return {
    async freeze(account) {
      const frozen = await isFrozen(account);
      if (frozen === undefined) throw new Error(`There is no token account to freeze at ${account}`);
      if (frozen) return;
      await sendInstructions(rpc, feePayer, [getFreezeAccountInstruction({ account, mint: USDC_DEVNET_MINT, owner: freezeAuthority })]);
    },
    async thaw(account) {
      if (!(await isFrozen(account))) return;
      await sendInstructions(rpc, feePayer, [getThawAccountInstruction({ account, mint: USDC_DEVNET_MINT, owner: freezeAuthority })]);
    },
  };
}
