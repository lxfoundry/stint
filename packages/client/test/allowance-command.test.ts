import {
  createKeyPairSignerFromPrivateKeyBytes,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase58Decoder,
  getSolanaErrorFromJsonRpcError,
  type Address,
  type Instruction,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { describe, expect, it } from "vitest";
import {
  SubscriptionsInstruction,
  allowanceAccounts,
  identifySubscriptionsInstruction,
  parseRevokeSubscriptionAuthorityInstruction,
} from "@lxfoundry/stint-subscriptions-client";
import { CloseKind, EVENT_IX_TAG, STINT_PROGRAM_ADDRESS, getClosedEventEncoder, parseCloseInstruction } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET } from "@lxfoundry/stint-x402";
import { DEVNET_GENESIS_HASH, runAllowanceCommand } from "../src/allowance-command.js";
import { accountsRpc } from "./accounts-rpc.js";
import { sessionAccount } from "./sessions.js";

/** An expiry the command accepts whenever the test runs: it refuses one in the past. */
const inAYear = (): string => new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();

async function ownerFile(): Promise<{ readonly json: string; readonly address: string }> {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  return { json: JSON.stringify([...seed, ...getAddressEncoder().encode(signer.address)]), address: signer.address };
}

function harness(genesis = DEVNET_GENESIS_HASH, accounts: ReadonlyMap<Address, { readonly owner: Address; readonly data: Uint8Array }> = new Map()) {
  const sent: Instruction[][] = [];
  const printed: string[] = [];
  const rpc = accountsRpc(accounts, { genesis });
  return {
    sent,
    printed,
    deps: (json: string) => ({
      rpc: rpc as Rpc<SolanaRpcApi>,
      readKeyFile: () => json,
      send: async (_payer: unknown, instructions: readonly Instruction[]) => (sent.push([...instructions]), "signature"),
      print: (line: string) => printed.push(line),
    }),
  };
}

describe("stint allowance (spec §10.1)", () => {
  it("grants in one transaction, creating the owner's authority, and prints the delegation", async () => {
    const owner = await ownerFile();
    const agent = (await generateKeyPairSigner()).address;
    const h = harness();
    const code = await runAllowanceCommand(
      ["grant", "--keypair", "/k/owner.json", "--agent", agent, "--per-period", "300000", "--period", "3600", "--expires", inAYear()],
      h.deps(owner.json),
    );
    expect(code).toBe(0);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.map((ix) => identifySubscriptionsInstruction(ix as never))).toEqual([
      SubscriptionsInstruction.InitSubscriptionAuthority,
      SubscriptionsInstruction.CreateRecurringDelegation,
    ]);
    expect(h.printed.join("\n")).toMatch(/delegation/);
    expect(h.printed.join("\n")).not.toContain(owner.json);
  });

  it("refuses any network but devnet, before sending", async () => {
    const owner = await ownerFile();
    const h = harness("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
    const code = await runAllowanceCommand(
      ["grant", "--keypair", "/k/owner.json", "--agent", owner.address, "--per-period", "1", "--period", "60", "--expires", inAYear()],
      h.deps(owner.json),
    );
    expect(code).not.toBe(0);
    expect(h.sent).toHaveLength(0);
    expect(h.printed.join("\n")).toMatch(/devnet/);
  });

  it("refuses an expiry in the past, a period of zero and a malformed address, naming each", async () => {
    const owner = await ownerFile();
    const h = harness();
    const code = await runAllowanceCommand(
      ["grant", "--keypair", "/k/owner.json", "--agent", "nope", "--per-period", "1", "--period", "0", "--expires", "2000-01-01T00:00:00Z"],
      h.deps(owner.json),
    );
    expect(code).not.toBe(0);
    expect(h.sent).toHaveLength(0);
    const out = h.printed.join("\n");
    expect(out).toMatch(/--agent/);
    expect(out).toMatch(/--period/);
    expect(out).toMatch(/--expires/);
  });

  it("prints no URL from a node's error", async () => {
    const owner = await ownerFile();
    const printed: string[] = [];
    const failing = {
      getGenesisHash: () => ({
        send: async () => {
          throw new Error("request to https://node.example/?api-key=SECRET failed");
        },
      }),
    } as unknown as Rpc<SolanaRpcApi>;
    const code = await runAllowanceCommand(["status", "--owner", owner.address, "--agent", owner.address], {
      rpc: failing,
      readKeyFile: () => owner.json,
      send: async () => "signature",
      print: (line) => printed.push(line),
    });
    expect(code).toBe(1);
    expect(printed.join("\n")).not.toContain("SECRET");
  });

  it("revokes the delegation, and closes the authority only when asked", async () => {
    const owner = await ownerFile();
    const agent = (await generateKeyPairSigner()).address;
    const h = harness();
    await runAllowanceCommand(["revoke", "--keypair", "/k/owner.json", "--agent", agent], h.deps(owner.json));
    await runAllowanceCommand(["revoke", "--keypair", "/k/owner.json", "--agent", agent, "--close-authority"], h.deps(owner.json));
    expect(h.sent.map((ixs) => ixs.map((ix) => identifySubscriptionsInstruction(ix as never)))).toEqual([
      [SubscriptionsInstruction.RevokeDelegation],
      [SubscriptionsInstruction.RevokeDelegation, SubscriptionsInstruction.RevokeSubscriptionAuthority],
    ]);
    // The authority's approval is taken off the owner's USDC account, which the closing instruction names.
    const { accounts } = parseRevokeSubscriptionAuthorityInstruction(h.sent[1]![1] as never);
    const expected = await allowanceAccounts({ owner: owner.address as Address, agent, mint: USDC_DEVNET.mint, nonce: 0n });
    expect(accounts.userAta.address).toBe(expected.ownerToken);
    expect(accounts.subscriptionAuthority.address).toBe(expected.subscriptionAuthority);
    expect(accounts.tokenMint.address).toBe(USDC_DEVNET.mint);
  });

  it("refuses a key file that is not JSON, or whose bytes are not all from 0 to 255, without printing any of it", async () => {
    const owner = await ownerFile();
    const agent = (await generateKeyPairSigner()).address;
    // A Uint8Array wraps 256 to 0, so this file would read as a valid keypair if its bytes were coerced.
    const bytes = JSON.parse(owner.json) as number[];
    const wrapped = JSON.stringify([bytes[0]! + 256, ...bytes.slice(1)]);
    for (const contents of [wrapped, "MARKER-hunter2 is not JSON"]) {
      const h = harness();
      const code = await runAllowanceCommand(["revoke", "--keypair", "/k/owner.json", "--agent", agent], h.deps(contents));
      expect(code).toBe(1);
      expect(h.sent).toHaveLength(0);
      const out = h.printed.join("\n");
      expect(out).toMatch(/--keypair \/k\/owner\.json/);
      expect(out).not.toContain(contents);
      expect(out).not.toMatch(/MARKER|hunter2/);
    }
  });

  it("prints why a transaction was refused: the program's error in its cause, and the logs of its simulation", async () => {
    const owner = await ownerFile();
    const agent = (await generateKeyPairSigner()).address;
    const refused = getSolanaErrorFromJsonRpcError({
      code: -32002,
      message: "Transaction simulation failed: Error processing Instruction 1: custom program error: 0x190",
      data: {
        accounts: null,
        err: { InstructionError: [1, { Custom: 400 }] },
        innerInstructions: null,
        loadedAccountsDataSize: null,
        logs: ["Program De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44 invoke [1]", "Program De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44 failed: custom program error: 0x190"],
        replacementBlockhash: null,
        returnData: null,
        unitsConsumed: 1_200n,
      },
    });
    const h = harness();
    const code = await runAllowanceCommand(
      ["grant", "--keypair", "/k/owner.json", "--agent", agent, "--per-period", "1", "--period", "60", "--expires", inAYear()],
      { ...h.deps(owner.json), send: async () => { throw refused; } },
    );
    expect(code).toBe(1);
    const out = h.printed.join("\n");
    expect(out).toContain(refused.message);
    expect(out).toContain((refused.cause as Error).message);
    expect(out).toContain("failed: custom program error: 0x190");
  });

  it("reduces every URL in what it prints of a failure: its message, its causes and its logs", async () => {
    const owner = await ownerFile();
    const agent = (await generateKeyPairSigner()).address;
    const failed = Object.assign(new Error("send failed", { cause: new Error("fetch failed", { cause: new Error("connect to https://node.example/?api-key=SECRET refused") }) }), {
      context: { logs: ["Program log: via https://node.example/v2/SECRET"] },
    });
    const h = harness();
    const code = await runAllowanceCommand(["revoke", "--keypair", "/k/owner.json", "--agent", agent], {
      ...h.deps(owner.json),
      send: async () => {
        throw failed;
      },
    });
    expect(code).toBe(1);
    const out = h.printed.join("\n");
    expect(out).toContain("send failed");
    expect(out).toContain("fetch failed");
    expect(out).toContain("connect to https://node.example");
    expect(out).toContain("Program log: via https://node.example");
    expect(out).not.toContain("SECRET");
  });

  describe("close", () => {
    async function setUp() {
      const owner = await ownerFile();
      const agent = (await generateKeyPairSigner()).address;
      const other = async () => (await generateKeyPairSigner()).address;
      const [mine1, mine2, notMine] = [await other(), await other(), await other()];
      const accounts = new Map([
        [mine1, await sessionAccount({ authority: agent, refundOwner: owner.address as Address })],
        [mine2, await sessionAccount({ authority: agent, refundOwner: owner.address as Address })],
        [notMine, await sessionAccount({ authority: agent, refundOwner: await other() })],
      ]);
      return { owner, agent, mine1, mine2, notMine, h: harness(DEVNET_GENESIS_HASH, accounts) };
    }
    const closerOf = (instructions: readonly Instruction[]) => parseCloseInstruction(instructions[0] as never).accounts.closer.address;

    it("closes every open session of the agent that the owner funds, each in its own transaction signed by the owner", async () => {
      const { owner, agent, h } = await setUp();
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent], h.deps(owner.json));
      expect(code).toBe(0);
      expect(h.sent).toHaveLength(2);
      for (const instructions of h.sent) {
        expect(instructions).toHaveLength(1);
        expect(closerOf(instructions)).toBe(owner.address);
      }
      expect(h.printed.filter((line) => line.startsWith("closed: session "))).toHaveLength(2);
      expect(h.printed.join("\n")).toMatch(/revoke/);
    });

    it.each([
      ["from 2027-02-14T08:00:08.000Z on, before the end of the paid time", 1_800_000_008n, "from 2027-02-14T08:00:08.000Z on"],
      ["at any time, from that end on", 1_800_000_030n, "at any time"],
    ])("says that a refund waits, and when the seller may claim it, when the owner's account could not be paid: %s", async (_, at, from) => {
      const { owner, agent, mine1, h } = await setUp();
      const event = getClosedEventEncoder().encode({
        session: mine1,
        kind: CloseKind.Standard,
        claimed: 0n,
        owed: 8_000n,
        refunded: 0n,
        redirected: 0n,
        closedBy: owner.address as Address,
        paidUntil: 1_800_000_030n,
        at,
        receiverWaiting: 8_000n,
        refundWaiting: 22_000n,
        waitsUntil: 1_802_592_008n,
      });
      const data = getBase58Decoder().decode(Uint8Array.from([...EVENT_IX_TAG, ...event]));
      const close = {
        transaction: { message: { accountKeys: [STINT_PROGRAM_ADDRESS], instructions: [] } },
        meta: { err: null, innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 0, accounts: [], data }] }] },
      };
      const deps = h.deps(owner.json);
      const rpc = { ...deps.rpc, getTransaction: () => ({ send: async () => close }) } as unknown as Rpc<SolanaRpcApi>;
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", mine1], {
        ...deps,
        rpc,
        send: async () => getBase58Decoder().decode(new Uint8Array(64).fill(7)),
      });
      expect(code).toBe(0);
      expect(h.printed).toContain(
        `22000 base units could not be refunded, because a token account is closed or frozen: they wait for a claim, and the seller may be able to claim them ${from}`,
      );
      expect(h.printed).toContain("8000 base units wait for the seller, because a token account is closed or frozen");
    });

    it("closes only the session named by --session", async () => {
      const { owner, agent, mine2, h } = await setUp();
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", mine2], h.deps(owner.json));
      expect(code).toBe(0);
      expect(h.sent).toHaveLength(1);
      expect(parseCloseInstruction(h.sent[0]![0] as never).accounts.session.address).toBe(mine2);
    });

    it("refuses a session the owner does not fund, sending nothing", async () => {
      const { owner, agent, notMine, h } = await setUp();
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", notMine], h.deps(owner.json));
      expect(code).toBe(1);
      expect(h.sent).toHaveLength(0);
      expect(h.printed.join("\n")).toMatch(/only its refund owner may close it/);
    });

    it("says when the agent has no open session that the owner funds", async () => {
      const owner = await ownerFile();
      const agent = (await generateKeyPairSigner()).address;
      const h = harness();
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent], h.deps(owner.json));
      expect(code).toBe(0);
      expect(h.sent).toHaveLength(0);
      expect(h.printed).toContain(`no open session of agent ${agent} refunds this owner`);
    });

    it("needs --keypair and --agent, and refuses a malformed --session", async () => {
      const owner = await ownerFile();
      const h = harness();
      expect(await runAllowanceCommand(["close", "--session", "not-an-address"], h.deps(owner.json))).toBe(2);
      const printed = h.printed.join("\n");
      expect(printed).toMatch(/--agent must be an address/);
      expect(printed).toMatch(/--keypair is required/);
      expect(printed).toMatch(/--session must be an address/);
      expect(h.sent).toHaveLength(0);
    });

    it("reports a session that is already gone as closed, not as a failure", async () => {
      const owner = await ownerFile();
      const agent = (await generateKeyPairSigner()).address;
      const gone = (await generateKeyPairSigner()).address;
      const h = harness();
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", gone], h.deps(owner.json));
      expect(code).toBe(0);
      expect(h.sent).toHaveLength(0);
      expect(h.printed).toContain(`already closed: session ${gone}`);
    });

    it("reports a session that is gone after a failed send as closed, without saying who closed it", async () => {
      const owner = await ownerFile();
      const agent = (await generateKeyPairSigner()).address;
      const session = (await generateKeyPairSigner()).address;
      const accounts = new Map([[session, await sessionAccount({ authority: agent, refundOwner: owner.address as Address })]]);
      const h = harness(DEVNET_GENESIS_HASH, accounts);
      const deps = {
        ...h.deps(owner.json),
        send: async () => {
          accounts.delete(session);
          throw new Error("Transaction simulation failed: AccountNotFound");
        },
      };
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", session], deps);
      expect(code).toBe(0);
      expect(h.printed).toContain(`closed: session ${session} (the close reported an error, but the session is closed)`);
      expect(h.printed.join("\n")).not.toMatch(/already closed|Transaction simulation failed/);
      expect(h.printed.join("\n")).toMatch(/revoke/);
    });

    it("says what waits when its own close landed though the send reported an error", async () => {
      const { owner, agent, mine1, h } = await setUp();
      const event = getClosedEventEncoder().encode({
        session: mine1,
        kind: CloseKind.Standard,
        claimed: 0n,
        owed: 8_000n,
        refunded: 0n,
        redirected: 0n,
        closedBy: owner.address as Address,
        paidUntil: 1_800_000_030n,
        at: 1_800_000_008n,
        receiverWaiting: 0n,
        refundWaiting: 22_000n,
        waitsUntil: 1_802_592_008n,
      });
      const data = getBase58Decoder().decode(Uint8Array.from([...EVENT_IX_TAG, ...event]));
      const close = {
        transaction: { message: { accountKeys: [STINT_PROGRAM_ADDRESS], instructions: [] } },
        meta: { err: null, innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 0, accounts: [], data }] }] },
      };
      const signature = getBase58Decoder().decode(new Uint8Array(64).fill(7));
      const deps = h.deps(owner.json);
      const ended = await sessionAccount({ authority: agent, refundOwner: owner.address as Address, endedAt: 1_800_000_008n });
      let landed = false;
      const rpc = {
        ...deps.rpc,
        getAccountInfo: (target: Address) => (landed && target === mine1 ? accountsRpc(new Map([[mine1, ended]])) : deps.rpc).getAccountInfo(target),
        getSignaturesForAddress: () => ({ send: async () => [{ signature, err: null }] }),
        getTransaction: () => ({ send: async () => close }),
      } as unknown as Rpc<SolanaRpcApi>;
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", mine1], {
        ...deps,
        rpc,
        send: async () => {
          landed = true;
          throw new Error("the confirmation timed out");
        },
      });
      expect(code).toBe(0);
      expect(h.printed).toContain(`closed: session ${mine1} (the close reported an error, but the session is closed)`);
      expect(h.printed.join("\n")).toMatch(/22000 base units could not be refunded/);
    });

    it("does not print the revoke reminder when every session was closed before the send", async () => {
      const owner = await ownerFile();
      const agent = (await generateKeyPairSigner()).address;
      const gone = (await generateKeyPairSigner()).address;
      const h = harness();
      await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", gone], h.deps(owner.json));
      expect(h.printed.join("\n")).not.toMatch(/revoke/);
    });

    it("refuses a token account as --session, sending nothing, and exits 1", async () => {
      const owner = await ownerFile();
      const agent = (await generateKeyPairSigner()).address;
      const token = (await generateKeyPairSigner()).address;
      const h = harness(DEVNET_GENESIS_HASH, new Map([[token, { owner: TOKEN_PROGRAM_ADDRESS, data: new Uint8Array(165) }]]));
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", token], h.deps(owner.json));
      expect(code).toBe(1);
      expect(h.sent).toHaveLength(0);
      expect(h.printed.join("\n")).toContain(`${token} is not a session`);
      expect(h.printed.join("\n")).not.toMatch(/already closed/);
    });

    it("refuses --nonce, which cannot select sessions by grant, listing and sending nothing", async () => {
      const { owner, agent, h } = await setUp();
      let listed = 0;
      const base = h.deps(owner.json).rpc;
      const spying = {
        ...base,
        getProgramAccounts: (...args: Parameters<typeof base.getProgramAccounts>) => {
          listed += 1;
          return (base.getProgramAccounts as (...a: unknown[]) => unknown)(...args);
        },
      } as unknown as Rpc<SolanaRpcApi>;
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--nonce", "1"], { ...h.deps(owner.json), rpc: spying });
      expect(code).toBe(2);
      expect(h.sent).toHaveLength(0);
      expect(listed).toBe(0);
      expect(h.printed.join("\n")).toContain(
        "--nonce does not apply to close: it ends every session of the agent that refunds this owner, whichever grant funded it",
      );
    });

    it("still reports a failed send as a failure while the session exists", async () => {
      const { owner, agent, mine1, h } = await setUp();
      const deps = {
        ...h.deps(owner.json),
        send: async () => {
          throw new Error("Transaction simulation failed");
        },
      };
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", mine1], deps);
      expect(code).toBe(1);
      expect(h.printed.join("\n")).toMatch(/Transaction simulation failed/);
      expect(h.printed.join("\n")).not.toMatch(/already closed/);
    });

    it("keeps the original failure when the second read of the session fails too", async () => {
      const { owner, agent, mine1, h } = await setUp();
      let reads = 0;
      const base = h.deps(owner.json).rpc;
      const flaky = {
        ...base,
        getAccountInfo: (...args: Parameters<typeof base.getAccountInfo>) => {
          reads += 1;
          if (reads > 1) return { send: async () => { throw new Error("node unreachable"); } };
          return base.getAccountInfo(...args);
        },
      } as unknown as Rpc<SolanaRpcApi>;
      const deps = {
        ...h.deps(owner.json),
        rpc: flaky,
        send: async () => {
          throw new Error("Transaction simulation failed");
        },
      };
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent, "--session", mine1], deps);
      expect(code).toBe(1);
      expect(h.printed.join("\n")).toMatch(/Transaction simulation failed/);
    });

    it("refuses any network but devnet for close, sending and listing nothing", async () => {
      const { owner, agent, accounts } = await (async () => {
        const o = await ownerFile();
        const a = (await generateKeyPairSigner()).address;
        return { owner: o, agent: a, accounts: new Map([[(await generateKeyPairSigner()).address, await sessionAccount({ authority: a, refundOwner: o.address as Address })]]) };
      })();
      const h = harness("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", accounts);
      let listed = 0;
      const base = h.deps(owner.json).rpc;
      const spying = {
        ...base,
        getProgramAccounts: (...args: Parameters<typeof base.getProgramAccounts>) => {
          listed += 1;
          return (base.getProgramAccounts as (...a: unknown[]) => unknown)(...args);
        },
      } as unknown as Rpc<SolanaRpcApi>;
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent], { ...h.deps(owner.json), rpc: spying });
      expect(code).toBe(1);
      expect(h.sent).toHaveLength(0);
      expect(listed).toBe(0);
      expect(h.printed.join("\n")).toBe("The node reports genesis hash 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d, which is not devnet's: nothing is sent");
    });

    it("says what to do when the node will not list the program's accounts", async () => {
      const owner = await ownerFile();
      const agent = (await generateKeyPairSigner()).address;
      const h = harness();
      const refusing = {
        ...accountsRpc(new Map()),
        getProgramAccounts: () => ({
          send: async () => {
            throw new Error("HTTP error (400): Bad Request");
          },
        }),
      } as unknown as Rpc<SolanaRpcApi>;
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent], { ...h.deps(owner.json), rpc: refusing });
      expect(code).toBe(1);
      expect(h.sent).toHaveLength(0);
      expect(h.printed.join("\n")).toMatch(/give --session, or a node that lists them/);
    });

    it("goes on after a close that fails, and exits 1", async () => {
      const { owner, agent, h } = await setUp();
      let calls = 0;
      const deps = {
        ...h.deps(owner.json),
        send: async () => {
          calls += 1;
          if (calls === 1) throw new Error("Transaction simulation failed");
          return "signature";
        },
      };
      const code = await runAllowanceCommand(["close", "--keypair", "/k/owner.json", "--agent", agent], deps);
      expect(code).toBe(1);
      expect(calls).toBe(2);
      expect(h.printed.filter((line) => line.startsWith("closed: session "))).toHaveLength(1);
    });
  });
});
