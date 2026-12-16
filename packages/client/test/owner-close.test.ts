import { generateKeyPairSigner, getAddressEncoder, type Address } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { describe, expect, it } from "vitest";
import { CloseKind, STINT_PROGRAM_ADDRESS, parseCloseInstruction } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET, associatedTokenAddress } from "@lxfoundry/stint-x402";
import {
  OwnerCloseError,
  SESSION_AUTHORITY_OFFSET,
  SESSION_REFUND_OWNER_OFFSET,
  findOwnerSessions,
  isSessionOver,
  ownerCloseInstruction,
} from "../src/owner-close.js";
import { accountsRpc } from "./accounts-rpc.js";
import { sessionAccount } from "./sessions.js";

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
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

  it("refuses an address that holds no account, as already closed", async () => {
    const owner = await generateKeyPairSigner();
    const rpc = accountsRpc(new Map());
    await expect(ownerCloseInstruction(rpc, { owner, session: await newAddress() })).rejects.toMatchObject({
      reason: "closed",
      message: expect.stringMatching(/no open session at/),
    });
  });

  it("refuses a session that a close has ended, as already closed, though its account stays while a share waits", async () => {
    const owner = await generateKeyPairSigner();
    const agent = await newAddress();
    const session = await newAddress();
    const rpc = accountsRpc(new Map([[session, await sessionAccount({ authority: agent, refundOwner: owner.address, endedAt: 10n })]]));
    await expect(ownerCloseInstruction(rpc, { owner, session })).rejects.toMatchObject({ reason: "closed" });
    expect(await isSessionOver(rpc, session)).toBe(true);
    expect(await findOwnerSessions(rpc, { owner: owner.address, agent })).toEqual([]);
  });

  it("refuses a System-owned account with no data, which lamports sent to a closed session leave, as already closed", async () => {
    const owner = await generateKeyPairSigner();
    const address = await newAddress();
    const rpc = accountsRpc(new Map([[address, { owner: SYSTEM_PROGRAM, data: new Uint8Array(0) }]]));
    await expect(ownerCloseInstruction(rpc, { owner, session: address })).rejects.toMatchObject({ reason: "closed" });
    expect(await isSessionOver(rpc, address)).toBe(true);
  });

  it("refuses an account of the program that is not a session, without decoding it", async () => {
    const owner = await generateKeyPairSigner();
    const other = await newAddress();
    const rpc = accountsRpc(new Map([[other, { owner: STINT_PROGRAM_ADDRESS, data: new Uint8Array(16) }]]));
    await expect(ownerCloseInstruction(rpc, { owner, session: other })).rejects.toMatchObject({
      reason: "not-session",
      message: `${other} is not a session: it is an account of ${STINT_PROGRAM_ADDRESS}`,
    });
  });

  it("refuses a session-sized account of the program with another discriminator", async () => {
    const owner = await generateKeyPairSigner();
    const other = await newAddress();
    const { data } = await sessionAccount({ authority: await newAddress(), refundOwner: owner.address });
    const wrong = new Uint8Array(data);
    wrong[0] = (wrong[0]! + 1) % 256;
    const rpc = accountsRpc(new Map([[other, { owner: STINT_PROGRAM_ADDRESS, data: wrong }]]));
    await expect(ownerCloseInstruction(rpc, { owner, session: other })).rejects.toMatchObject({ reason: "not-session" });
  });

  it("refuses a token account as not a session", async () => {
    const owner = await generateKeyPairSigner();
    const token = await newAddress();
    const rpc = accountsRpc(new Map([[token, { owner: TOKEN_PROGRAM_ADDRESS, data: new Uint8Array(165) }]]));
    await expect(ownerCloseInstruction(rpc, { owner, session: token })).rejects.toMatchObject({
      reason: "not-session",
      message: expect.stringContaining(`it is an account of ${TOKEN_PROGRAM_ADDRESS}`),
    });
  });

  it("calls an address gone only when it is a closed one, not when it holds an account that is not a session", async () => {
    const session = await newAddress();
    const token = await newAddress();
    const accounts = new Map<Address, { readonly owner: Address; readonly data: Uint8Array }>([
      [session, await sessionAccount({ authority: await newAddress(), refundOwner: await newAddress() })],
      [token, { owner: TOKEN_PROGRAM_ADDRESS, data: new Uint8Array(165) }],
    ]);
    const rpc = accountsRpc(accounts);
    expect(await isSessionOver(rpc, session)).toBe(false);
    expect(await isSessionOver(rpc, token)).toBe(false);
    expect(await isSessionOver(rpc, await newAddress())).toBe(true);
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
