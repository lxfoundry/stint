import { TOKEN_ERROR__ACCOUNT_FROZEN, fetchToken } from "@solana-program/token";
import { generateKeyPairSigner } from "@solana/kit";
import { rejectedWithProgramError, type ScenarioContext } from "@lxfoundry/stint-conformance";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startLocalStack, type LocalStack } from "../src/targets/local.js";

/** How `attempt` was refused: true when SPL Token refused it because an account is frozen. */
const frozen = (attempt: Promise<unknown>) =>
  attempt.then(
    () => false,
    (error: unknown) => rejectedWithProgramError(error, TOKEN_ERROR__ACCOUNT_FROZEN),
  );

describe("freezing accounts and claiming, on the local stack", () => {
  let stack: LocalStack;
  let context: ScenarioContext;

  beforeAll(async () => {
    stack = await startLocalStack();
    context = stack.context();
  });

  afterAll(async () => {
    await stack?.stop();
  });

  const balance = async (account: Parameters<typeof fetchToken>[1]) =>
    (await fetchToken(context.rpc, account, { commitment: "confirmed" })).data.amount;

  it("freezes an account, so that nothing moves into it or out of it, and thaws it", async () => {
    const chain = context.chain!;
    const [one, other] = [await context.newBuyer(1_000n), await context.newBuyer(1_000n)];

    await chain.freeze(one.usdcAccount);
    await chain.freeze(one.usdcAccount); // frozen already: nothing to do

    expect(await frozen(context.sendUsdc(one, other.usdcAccount, 1n))).toBe(true);
    expect(await frozen(context.sendUsdc(other, one.usdcAccount, 1n))).toBe(true);

    await chain.thaw(one.usdcAccount);
    await chain.thaw(one.usdcAccount); // thawed already: nothing to do

    await context.sendUsdc(other, one.usdcAccount, 1n);
    expect(await balance(one.usdcAccount)).toBe(1_001n);
  });

  it("refuses to freeze an account that does not exist, and has nothing to thaw there", async () => {
    const nowhere = (await generateKeyPairSigner()).address;
    await expect(context.chain!.freeze(nowhere)).rejects.toThrow(`There is no token account to freeze at ${nowhere}`);
    await context.chain!.thaw(nowhere);
  });

  it("claims what a session has earned, and is refused while its vault is frozen", async () => {
    const opened = await context.direct!.open({ buyer: await context.newBuyer(100_000n), seconds: 60 });
    await context.chain!.freeze(opened.vault);
    const before = await balance(opened.receiverToken);
    await new Promise((resolve) => setTimeout(resolve, 2_000)); // something is earned by then

    expect(await frozen(context.direct!.claim(opened))).toBe(true);
    expect(await balance(opened.vault)).toBe(60_000n);

    await context.chain!.thaw(opened.vault);
    await context.direct!.claim(opened);

    const gained = (await balance(opened.receiverToken)) - before;
    expect(gained).toBeGreaterThan(0n);
    expect(await balance(opened.vault)).toBe(60_000n - gained);
  });
});
