import { CloseKind, STINT_ERROR__NOTHING_TO_CLAIM } from "@lxfoundry/stint-program-client";
import type { Address } from "@solana/kit";
import { expectEqual, expectTrue, sleep } from "../assert.js";
import { awaitClose } from "../closes.js";
import { buyerClient, closePollMs, rejectedWithProgramError, usdcBalance } from "../helpers.js";
import { directSessionOf, readOpenedSession } from "../sessions.js";
import type { ChainControl, DirectChain, DirectSession, ScenarioContext } from "../types.js";
import { expectClaimed, expectWaiting } from "../waiting.js";

/** The stray transfer that leaves a remainder at `paid_until`: one base unit, below the rate, so it buys no time. */
const STRAY = 1n;

/** What the scenario does with the network, all of it present on the target it runs on. */
interface Controls {
  readonly chain: ChainControl;
  readonly direct: DirectChain;
}

/**
 * Scenario 28 (spec §12.7): the mint's freeze authority freezes an account that a close uses (S10).
 * - The receiver's account: the buyer is refunded at once and stops paying; the seller's share waits for the thaw.
 * - The vault: the close ends the session and nothing moves; a claim after the thaw pays both what they were due then.
 * - The refund account, past `paid_until`, with a remainder owed to it: the remainder goes to the receiver, nothing waits.
 */
export async function frozenAccounts(context: ScenarioContext): Promise<void> {
  const { chain, direct } = context;
  if (!chain || !direct) throw new Error("scenario 28 needs a target that provides chain control and direct chain access");
  await receiverFrozen(context, { chain, direct });
  await vaultFrozen(context, { chain, direct });
  await refundAccountFrozenAtExpiry(context, { chain, direct });
}

/** Runs `work` with `account` frozen, and thaws it afterwards, whatever happened: the receiver's account is every scenario's. */
async function whileFrozen<T>(chain: ChainControl, account: Address, work: () => Promise<T>): Promise<T> {
  await chain.freeze(account);
  try {
    return await work();
  } finally {
    await chain.thaw(account);
  }
}

/** Checks that a claim on `opened` is refused because nothing that waits can be paid. */
async function expectNothingToClaim(direct: DirectChain, opened: DirectSession, what: string): Promise<void> {
  const refused = await direct.claim(opened).then(
    () => false,
    (error: unknown) => {
      if (!rejectedWithProgramError(error, STINT_ERROR__NOTHING_TO_CLAIM)) throw error;
      return true;
    },
  );
  expectTrue(refused, what);
}

async function receiverFrozen(context: ScenarioContext, { chain, direct }: Controls): Promise<void> {
  const buyer = await context.newBuyer(50_000n);
  const session = await buyerClient(buyer).open(context.gateUrl, { seconds: 30 });
  const stored = await readOpenedSession(context, session.id);
  const opened = await directSessionOf(session.id, stored);
  const { receiver } = await whileFrozen(chain, opened.receiverToken, async () => {
    const shares = await expectWaiting(context, { receipt: await session.close(), opened, stored, waits: "receiver" });
    await expectNothingToClaim(direct, opened, "a claim is refused while the receiver's account is frozen");
    return shares;
  });
  await expectClaimed(context, await direct.claim(opened), opened, new Map([[opened.receiverToken, receiver], [opened.refundTo, 0n]]));
}

async function vaultFrozen(context: ScenarioContext, { chain, direct }: Controls): Promise<void> {
  const buyer = await context.newBuyer(50_000n);
  const session = await buyerClient(buyer).open(context.gateUrl, { seconds: 30 });
  const stored = await readOpenedSession(context, session.id);
  const opened = await directSessionOf(session.id, stored);
  const { receiver, refund } = await whileFrozen(chain, opened.vault, async () => {
    const shares = await expectWaiting(context, { receipt: await session.close(), opened, stored, waits: "both" });
    await expectNothingToClaim(direct, opened, "a claim is refused while the vault is frozen");
    expectEqual(await usdcBalance(context.rpc, opened.vault), stored.deposited, "the whole deposit stays in the vault");
    await sleep((stored.minSeconds + 1) * 1_000); // a session still running would have earned more than the minimum by then
    return shares;
  });
  await expectClaimed(context, await direct.claim(opened), opened, new Map([[opened.receiverToken, receiver], [opened.refundTo, refund]]));
}

async function refundAccountFrozenAtExpiry(context: ScenarioContext, { chain }: Controls): Promise<void> {
  const buyer = await context.newBuyer(50_000n);
  const session = await buyerClient(buyer).open(context.gateUrl, { seconds: 10 });
  const opened = await directSessionOf(session.id, await readOpenedSession(context, session.id));
  const socket = await session.connect(); // so that the gate does not close the session as idle
  socket.on("error", () => {});
  try {
    await context.sendUsdc(buyer, opened.vault, STRAY);
    await whileFrozen(chain, opened.refundTo, async () => {
      const timeoutMs = Math.max(0, session.paidUntil * 1_000 - Date.now()) + 30_000;
      const found = await awaitClose(context.rpc, session.id, context.readRetry, timeoutMs, "the session is closed at its end", closePollMs(context.target));
      const { event } = found;
      expectEqual(event.kind, CloseKind.AtExpiry, "the session is closed at expiry");
      expectEqual(event.owed, opened.deposit, "the receiver is paid the whole deposit");
      expectEqual(event.redirected, STRAY, "the stray base unit goes to the receiver, since the refund account is frozen");
      expectEqual(event.refunded + event.refundWaiting + event.receiverWaiting, 0n, "nothing is refunded, and nothing waits");
      await expectClaimed(context, found.signature, opened, new Map([[opened.receiverToken, opened.deposit + STRAY], [opened.refundTo, 0n]]));
    });
  } finally {
    socket.terminate();
  }
}
