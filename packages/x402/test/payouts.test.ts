import { AccountState, TOKEN_PROGRAM_ADDRESS, getTokenEncoder } from "@solana-program/token";
import { generateKeyPairSigner, getBase64Decoder, type Address, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { CloseKind, type ClosedEvent } from "@lxfoundry/stint-program-client";
import { describe, expect, it } from "vitest";
import { USDC_DEVNET, closeAmountsOf, readTokenState } from "../src/index.js";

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

function token(owner: Address, amount: bigint, state = AccountState.Initialized): Held {
  const data = getTokenEncoder().encode({ mint: MINT, owner, amount, delegate: null, state, isNative: null, delegatedAmount: 0n, closeAuthority: null });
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
  } as unknown as Rpc<SolanaRpcApi>;
}

describe("the state of a payout's accounts (spec §4.3)", () => {
  it("reads a token account as usable or frozen, and an absent or System-owned one as closed (S12)", async () => {
    const owner = await newAddress();
    const [usable, frozen, system, absent] = [await newAddress(), await newAddress(), await newAddress(), await newAddress()];
    const rpc = rpcHolding(
      new Map([
        [usable, token(owner, 0n)],
        [frozen, token(owner, 0n, AccountState.Frozen)],
        [system, { owner: SYSTEM_PROGRAM, data: new Uint8Array(0) }],
      ]),
    );
    expect(await readTokenState(rpc, usable)).toBe("usable");
    expect(await readTokenState(rpc, frozen)).toBe("frozen");
    expect(await readTokenState(rpc, system)).toBe("closed");
    expect(await readTokenState(rpc, absent)).toBe("closed");
  });
});
