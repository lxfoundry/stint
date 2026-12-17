import { AccountState, TOKEN_PROGRAM_ADDRESS, getTokenEncoder } from "@solana-program/token";
import { generateKeyPairSigner, getBase64Decoder, type Address, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { CloseKind, type ClosedEvent } from "@lxfoundry/stint-program-client";
import { beforeAll, describe, expect, it } from "vitest";
import { USDC_DEVNET, associatedTokenAddress, closeAmountsOf, readPayoutAccounts, readTokenState } from "../src/index.js";

const MINT = USDC_DEVNET.mint;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const newAddress = async (): Promise<Address> => (await generateKeyPairSigner()).address;

const closed = (fields: Partial<ClosedEvent> = {}): ClosedEvent =>
  ({
    kind: CloseKind.Standard,
    claimed: 1_000n,
    owed: 7_000n,
    refunded: 22_000n,
    redirected: 0n,
    receiverWaiting: 0n,
    refundWaiting: 0n,
    waitsUntil: 1_802_592_008n,
    ...fields,
  }) as ClosedEvent;

describe("the amounts of a close (spec §5.5)", () => {
  it("reports what the session cost and what was refunded, and nothing more when both were paid", () => {
    expect(closeAmountsOf(closed())).toEqual({ paid: "8000", refunded: "22000" });
    expect(closeAmountsOf(closed({ refunded: 0n, redirected: 5n }))).toEqual({ paid: "8005", refunded: "0" });
  });

  it("reports what waits and until when, the session's cost unchanged by a share that waits for the receiver", () => {
    expect(closeAmountsOf(closed({ receiverWaiting: 7_000n }))).toEqual({
      paid: "8000",
      refunded: "22000",
      waiting: { refund: "0", receiver: "7000", until: 1_802_592_008 },
    });
    expect(closeAmountsOf(closed({ refunded: 0n, refundWaiting: 22_000n }))).toEqual({
      paid: "8000",
      refunded: "0",
      waiting: { refund: "22000", receiver: "0", until: 1_802_592_008 },
    });
  });
});

type Held = { readonly owner: Address; readonly data: Uint8Array };

function token(owner: Address, amount: bigint, state = AccountState.Initialized, closeAuthority: Address | null = null): Held {
  const data = getTokenEncoder().encode({ mint: MINT, owner, amount, delegate: null, state, isNative: null, delegatedAmount: 0n, closeAuthority });
  return { owner: TOKEN_PROGRAM_ADDRESS, data: Uint8Array.from(data) };
}

function rpcHolding(accounts: ReadonlyMap<Address, Held>): Rpc<SolanaRpcApi> {
  const read = (target: Address) => {
    const account = accounts.get(target);
    return (
      account && {
        data: [getBase64Decoder().decode(account.data), "base64"],
        executable: false,
        lamports: 1n,
        owner: account.owner,
        space: BigInt(account.data.length),
      }
    );
  };
  return {
    getAccountInfo: (target: Address) => ({ send: async () => ({ value: read(target) ?? null }) }),
    getMultipleAccounts: (targets: Address[]) => ({ send: async () => ({ value: targets.map((target) => read(target) ?? null) }) }),
  } as unknown as Rpc<SolanaRpcApi>;
}

describe("the state of a payout's accounts (spec §4.3)", () => {
  let session: Address;
  let stored: { readonly mint: Address; readonly receiver: Address; readonly refundOwner: Address; readonly endedAt: bigint };
  let vault: Address;
  let receiverToken: Address;
  let refundTo: Address;

  beforeAll(async () => {
    session = await newAddress();
    stored = { mint: MINT, receiver: await newAddress(), refundOwner: await newAddress(), endedAt: 1_800_000_008n };
    vault = await associatedTokenAddress(session, MINT);
    receiverToken = await associatedTokenAddress(stored.receiver, MINT);
    refundTo = await associatedTokenAddress(stored.refundOwner, MINT);
  });

  it("reads a token account as usable or frozen, and an absent or System-owned one as closed (S12)", async () => {
    const [usable, frozen, system, absent] = [await newAddress(), await newAddress(), await newAddress(), await newAddress()];
    const rpc = rpcHolding(
      new Map([
        [usable, token(stored.receiver, 0n)],
        [frozen, token(stored.receiver, 0n, AccountState.Frozen)],
        [system, { owner: SYSTEM_PROGRAM, data: new Uint8Array(0) }],
      ]),
    );
    expect(await readTokenState(rpc, usable)).toBe("usable");
    expect(await readTokenState(rpc, frozen)).toBe("frozen");
    expect(await readTokenState(rpc, system)).toBe("closed");
    expect(await readTokenState(rpc, absent)).toBe("closed");
  });

  it("reads the vault and both parties' accounts of an ended session", async () => {
    const rpc = rpcHolding(new Map([[vault, token(session, 30_000n, AccountState.Frozen)], [receiverToken, token(stored.receiver, 12n, AccountState.Frozen)]]));
    expect(await readPayoutAccounts(rpc, session, stored)).toEqual({
      vaultAddress: vault,
      receiverToken,
      refundTo,
      vault: { amount: 30_000n, frozen: true },
      receiver: "frozen",
      refund: "closed",
      held: { receiver: 12n, refund: 0n },
      closer: { receiver: stored.receiver, refund: undefined },
    });
  });

  it("names the close authority, when an account has one, as the only party that can close it", async () => {
    const authority = await newAddress();
    const rpc = rpcHolding(new Map([[vault, token(session, 30_000n)], [refundTo, token(stored.refundOwner, 0n, AccountState.Frozen, authority)]]));
    expect((await readPayoutAccounts(rpc, session, stored)).closer).toEqual({ receiver: undefined, refund: authority });
  });

  it("refuses a session that is still running, and one whose vault is gone", async () => {
    const rpc = rpcHolding(new Map());
    await expect(readPayoutAccounts(rpc, session, { ...stored, endedAt: 0n })).rejects.toThrow(/has not ended/);
    await expect(readPayoutAccounts(rpc, session, stored)).rejects.toThrow(/has no vault/);
  });
});
