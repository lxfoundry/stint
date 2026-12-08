import { generateKeyPairSigner, getAddressEncoder, type Address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { CloseKind, STINT_PROGRAM_ADDRESS, parseCloseInstruction } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET, associatedTokenAddress } from "@lxfoundry/stint-x402";
import {
  OwnerCloseError,
  SESSION_AUTHORITY_OFFSET,
  SESSION_REFUND_OWNER_OFFSET,
  findOwnerSessions,
  ownerCloseInstruction,
} from "../src/owner-close.js";
import { accountsRpc } from "./accounts-rpc.js";
import { sessionAccount } from "./sessions.js";

const newAddress = async (): Promise<Address> => (await generateKeyPairSigner()).address;

describe("the refund owner's close (spec §4.3, §10.1)", () => {
  it("builds a Standard close signed by the refund owner, every account derived from the stored session", async () => {
    const owner = await generateKeyPairSigner();
    const agent = await newAddress();
    const session = await newAddress();
    const account = await sessionAccount({ authority: agent, refundOwner: owner.address });
    const rpc = accountsRpc(new Map([[session, account]]));

    const parsed = parseCloseInstruction((await ownerCloseInstruction(rpc, { owner, session, agent })) as never);

    expect(parsed.accounts.closer.address).toBe(owner.address);
    expect(parsed.accounts.session.address).toBe(session);
    expect(parsed.accounts.vault.address).toBe(await associatedTokenAddress(session, USDC_DEVNET.mint));
    expect(parsed.accounts.receiverToken.address).toBe(await associatedTokenAddress(account.receiver, USDC_DEVNET.mint));
    expect(parsed.accounts.refundTo.address).toBe(await associatedTokenAddress(owner.address, USDC_DEVNET.mint));
    expect(parsed.accounts.rentPayer.address).toBe(account.rentPayer);
    expect(parsed.data.kind).toBe(CloseKind.Standard);
  });

  it("refuses a session whose refund owner is another wallet", async () => {
    const owner = await generateKeyPairSigner();
    const session = await newAddress();
    const rpc = accountsRpc(new Map([[session, await sessionAccount({ authority: await newAddress(), refundOwner: await newAddress() })]]));
    await expect(ownerCloseInstruction(rpc, { owner, session })).rejects.toThrow(OwnerCloseError);
    await expect(ownerCloseInstruction(rpc, { owner, session })).rejects.toThrow(/refunds .*, not /);
    await expect(ownerCloseInstruction(rpc, { owner, session })).rejects.toMatchObject({ reason: "not-owner" });
  });

  it("refuses a session of another agent, when an agent is named", async () => {
    const owner = await generateKeyPairSigner();
    const session = await newAddress();
    const rpc = accountsRpc(new Map([[session, await sessionAccount({ authority: await newAddress(), refundOwner: owner.address })]]));
    await expect(ownerCloseInstruction(rpc, { owner, session, agent: await newAddress() })).rejects.toThrow(/belongs to/);
    await expect(ownerCloseInstruction(rpc, { owner, session, agent: await newAddress() })).rejects.toMatchObject({ reason: "other-agent" });
  });

  it("refuses an address that holds no session of the program, as already closed", async () => {
    const owner = await generateKeyPairSigner();
    const rpc = accountsRpc(new Map());
    await expect(ownerCloseInstruction(rpc, { owner, session: await newAddress() })).rejects.toMatchObject({
      reason: "closed",
      message: expect.stringMatching(/no open session at/),
    });
  });

  it("refuses an account of the program that is not a session, without decoding it", async () => {
    const owner = await generateKeyPairSigner();
    const other = await newAddress();
    const rpc = accountsRpc(new Map([[other, { owner: STINT_PROGRAM_ADDRESS, data: new Uint8Array(16) }]]));
    await expect(ownerCloseInstruction(rpc, { owner, session: other })).rejects.toMatchObject({ reason: "closed" });
  });

  it("lists the open sessions of the agent that the owner funds, and no other", async () => {
    const owner = await newAddress();
    const agent = await newAddress();
    const [mine1, mine2, otherOwner, otherAgent] = [await newAddress(), await newAddress(), await newAddress(), await newAddress()];
    const rpc = accountsRpc(
      new Map([
        [mine1, await sessionAccount({ authority: agent, refundOwner: owner })],
        [mine2, await sessionAccount({ authority: agent, refundOwner: owner })],
        [otherOwner, await sessionAccount({ authority: agent, refundOwner: await newAddress() })],
        [otherAgent, await sessionAccount({ authority: await newAddress(), refundOwner: owner })],
      ]),
    );
    expect((await findOwnerSessions(rpc, { owner, agent })).sort()).toEqual([mine1, mine2].sort());
  });

  it("filters on the offsets where a session stores its authority and its refund owner", async () => {
    const authority = await newAddress();
    const refundOwner = await newAddress();
    const { data } = await sessionAccount({ authority, refundOwner });
    const at = (offset: bigint) => data.slice(Number(offset), Number(offset) + 32);
    expect(at(SESSION_AUTHORITY_OFFSET)).toEqual(new Uint8Array(getAddressEncoder().encode(authority)));
    expect(at(SESSION_REFUND_OWNER_OFFSET)).toEqual(new Uint8Array(getAddressEncoder().encode(refundOwner)));
  });
});
