import { fetchToken } from "@solana-program/token";
import { fetchMaybeSession } from "@lxfoundry/stint-program-client";
import { findWaitingSessions, planClaim, sendInstructions } from "@lxfoundry/stint-client";
import type { Buyer, DirectChain, DirectSession, ScenarioContext } from "@lxfoundry/stint-conformance";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fundSol } from "../src/fixtures/keys.js";
import { createUsdcAccount } from "../src/fixtures/usdc.js";
import { waitForNewSlot } from "../src/network/surfnet.js";
import { createDirectChain } from "../src/targets/direct.js";
import { startLocalStack, type LocalStack } from "../src/targets/local.js";
import { TEST_TERMS } from "../src/targets/services.js";

describe("collecting what waits, on the local stack", () => {
  let stack: LocalStack;
  let context: ScenarioContext;
  /** Opens sessions whose rent the facilitator's rent payer pays, so that the facilitator recovers it. */
  let direct: DirectChain;

  beforeAll(async () => {
    stack = await startLocalStack();
    context = stack.context();
    direct = createDirectChain({
      rpc: context.rpc,
      terms: TEST_TERMS,
      seller: { signer: stack.keys.seller.signer, usdcAccount: stack.keys.sellerUsdcAccount },
      feePayer: stack.keys.mintAuthority.signer,
      rentPayer: async () => stack.keys.rentPayer.signer,
      readRetry: { attempts: 1, delayMs: 0 },
    });
  });

  afterAll(async () => {
    await stack?.stop();
  });

  const exists = async ({ session }: DirectSession) => (await fetchMaybeSession(context.rpc, session, { commitment: "confirmed" })).exists;
  const balance = async (account: Buyer["usdcAccount"]) => (await fetchToken(context.rpc, account, { commitment: "confirmed" })).data.amount;
  const lamports = async (account: Buyer["usdcAccount"]) => (await context.rpc.getBalance(account, { commitment: "confirmed" }).send()).value;

  it("replaces the buyer's empty frozen account and claims its refund in one transaction, with the client's own plan", async () => {
    const buyer = await context.newBuyer(60_000n);
    fundSol(stack.network, buyer.signer.address, 1);
    await waitForNewSlot(context.rpc);
    const opened = await direct.open({ buyer, seconds: 60 }); // all the buyer holds: its account is empty
    await context.chain!.freeze(buyer.usdcAccount);
    await direct.close(opened, buyer.signer);
    expect(await exists(opened)).toBe(true);
    expect(await findWaitingSessions(context.rpc, buyer.signer.address)).toEqual([opened.session]);
    const now = BigInt(Math.floor(Date.now() / 1000));
    const options = { session: opened.session, payer: buyer.signer, wallet: buyer.signer.address, now };
    expect((await planClaim(context.rpc, options))!.instructions).toEqual([]);

    const plan = (await planClaim(context.rpc, { ...options, replaceFrozen: true }))!;
    await sendInstructions(context.rpc, buyer.signer, plan.instructions);

    expect(await balance(buyer.usdcAccount)).toBe(plan.payouts.refunded);
    expect(plan.payouts.refunded).toBeGreaterThan(0n);
    expect(await exists(opened)).toBe(false);
    expect(await findWaitingSessions(context.rpc, buyer.signer.address)).toEqual([]);
  });

  it("has the facilitator recover its rent, its claim signed by Kora, once the refund account exists again and not before", async () => {
    const rentBefore = await lamports(stack.facilitator.rentPayer);
    const buyer = await context.newBuyer(60_000n);
    const opened = await direct.open({ buyer, seconds: 60 });
    await direct.closeUsdcAccount(buyer);
    await direct.close(opened, buyer.signer);

    expect(await stack.facilitator.recoverOnce()).toEqual({ finished: [], failed: [], waiting: 1 });
    expect(await exists(opened)).toBe(true);

    await createUsdcAccount(context.rpc, stack.keys.mintAuthority.signer, buyer.signer.address);
    expect(await stack.facilitator.recoverOnce()).toEqual({ finished: [opened.session], failed: [], waiting: 0 });

    expect(await exists(opened)).toBe(false);
    expect(await balance(buyer.usdcAccount)).toBeGreaterThan(0n);
    expect(await lamports(stack.facilitator.rentPayer)).toBe(rentBefore);
  });
});
