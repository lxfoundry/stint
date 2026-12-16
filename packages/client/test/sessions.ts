import { generateKeyPairSigner, type Address } from "@solana/kit";
import { STINT_PROGRAM_ADDRESS, getSessionEncoder } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET } from "@lxfoundry/stint-x402";

/** A session account as the program stores it (spec §4.1): 30 s at 1,000 per second, in devnet USDC, with fresh keys for the rest. */
export async function sessionAccount(fields: {
  readonly authority: Address;
  readonly refundOwner: Address;
  /** Unix seconds: a close has ended the session, and something waits. Default: it is running. */
  readonly endedAt?: bigint;
}) {
  const receiver = (await generateKeyPairSigner()).address;
  const rentPayer = (await generateKeyPairSigner()).address;
  const data = new Uint8Array(
    getSessionEncoder().encode({
      version: 2,
      bump: 255,
      authority: fields.authority,
      seed: 1n,
      mint: USDC_DEVNET.mint,
      receiver,
      receiverAuthorizer: (await generateKeyPairSigner()).address,
      refundOwner: fields.refundOwner,
      rentPayer,
      rate: 1_000n,
      minSeconds: 5,
      maxSeconds: 120,
      startedAt: 0n,
      deposited: 30_000n,
      claimed: 0n,
      endedAt: fields.endedAt ?? 0n,
      receiverWaiting: 0n,
      closedClaimSeconds: 2_592_000,
      frozenClaimSeconds: 31_536_000,
    }),
  );
  return { owner: STINT_PROGRAM_ADDRESS, data, receiver, rentPayer };
}
