import { AccountState } from "@solana-program/token";
import { generateKeyPairSigner, unixTimestamp, type Address, type Instruction, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { SYSVAR_CLOCK_ADDRESS, getSysvarClockEncoder } from "@solana/sysvars";
import { getSessionDecoder, parseClaimInstruction } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET, associatedTokenAddress } from "@lxfoundry/stint-x402";
import { beforeEach, describe, expect, it } from "vitest";
import { runClaimCommand } from "../src/claim-command.js";
import { accountsRpc } from "./accounts-rpc.js";
import { keyFile } from "./keyfile.js";
import { sessionAccount, tokenAccount } from "./sessions.js";

const ENDED_AT = 1_800_000_000n;
const DAY = 86_400n;
const SYSVAR_OWNER = "Sysvar1111111111111111111111111111111111111" as Address;
const newAddress = async (): Promise<Address> => (await generateKeyPairSigner()).address;

describe("stint claim (spec §9.8)", () => {
  let key: { readonly json: string; readonly address: Address };
  let accounts: Map<Address, { readonly owner: Address; readonly data: Uint8Array }>;
  let sent: (readonly Instruction[])[];
  let printed: string[];
  const run = (args: readonly string[], options: { genesis?: string; rpc?: Rpc<SolanaRpcApi>; send?: () => Promise<string> } = {}) =>
    runClaimCommand(args, {
      rpc: options.rpc ?? accountsRpc(accounts, options.genesis === undefined ? {} : { genesis: options.genesis }),
      readKeyFile: () => key.json,
      send: options.send ?? (async (_, instructions) => (sent.push(instructions), "signature")),
      print: (line) => printed.push(line),
    });
  const output = () => printed.join("\n");
  const setClock = (seconds: bigint) => {
    const data = getSysvarClockEncoder().encode({
      slot: 1n,
      epochStartTimestamp: unixTimestamp(0n),
      epoch: 0n,
      leaderScheduleEpoch: 0n,
      unixTimestamp: unixTimestamp(seconds),
    });
    accounts.set(SYSVAR_CLOCK_ADDRESS, { owner: SYSVAR_OWNER, data: Uint8Array.from(data) });
  };
  const setToken = async (owner: Address, amount = 0n, state = AccountState.Initialized) =>
    void accounts.set(await associatedTokenAddress(owner, USDC_DEVNET.mint), tokenAccount(owner, amount, state));
  /** An ended session that owes 20,000 to the keypair's wallet, whose own account is closed. The seller has been paid. */
  const addWaiting = async (): Promise<Address> => {
    const session = await newAddress();
    const receiver = await newAddress();
    accounts.set(session, await sessionAccount({ authority: await newAddress(), refundOwner: key.address, receiver, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT }));
    await setToken(session, 20_000n);
    await setToken(receiver);
    return session;
  };

  beforeEach(async () => {
    key = await keyFile();
    [accounts, sent, printed] = [new Map(), [], []];
    setClock(ENDED_AT + DAY);
  });

  it("claims each session that owes the keypair's wallet, in a transaction of its own, and says what each paid", async () => {
    const sessions = [await addWaiting(), await addWaiting()];

    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);

    expect(sent.map((instructions) => parseClaimInstruction(instructions.at(-1) as never).accounts.session.address).sort()).toEqual([...sessions].sort());
    for (const instructions of sent) expect(instructions).toHaveLength(2); // the account is recreated first
    for (const session of sessions) {
      expect(printed).toContain(`claimed: session ${session}: 20000 base units to the buyer; nothing waits any more, and the session's accounts are closed`);
    }
  });

  it("only prints with --list: whose share, how much, why it waits and until when", async () => {
    const session = await addWaiting();

    expect(await run(["--keypair", "/k/buyer.json", "--list"])).toBe(0);

    expect(sent).toEqual([]);
    expect(printed[0]).toBe(`waiting: session ${session}`);
    expect(printed[1]).toMatch(new RegExp(`20000 base units for the buyer ${key.address}: its account \\S+ is closed, and can be created again at any time; from 2027-02-14T08:00:00.000Z the seller can claim them`));
    expect(output()).not.toContain("--wallet"); // it is the owner's own list
  });

  it("sends nothing while nothing can be paid, and says why: the wallet's account is frozen, then the vault", async () => {
    const session = await addWaiting();
    await setToken(key.address, 0n, AccountState.Frozen);

    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(output()).toMatch(/is frozen, and only the token's issuer can thaw it; from 2028-01-15T08:00:00.000Z the seller can claim them/);

    await setToken(session, 20_000n, AccountState.Frozen);
    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(output()).toMatch(/the session's vault is frozen.*its account \S+ is frozen.*from 2028-01-15T08:00:00.000Z the seller can claim them, once the vault is thawed/);
    expect(sent).toEqual([]);
  });

  it("creates the wallet's closed account while the vault is frozen, and says that nothing is paid yet", async () => {
    const session = await addWaiting();
    await setToken(session, 20_000n, AccountState.Frozen);

    expect(await run(["--keypair", "/k/buyer.json", "--list"])).toBe(0);
    expect(output()).toMatch(/vault is frozen.*is closed, and can be created again at any time; from 2027-02-14T08:00:00.000Z the seller can claim them, once the vault is thawed/);
    expect(sent).toEqual([]);

    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(1);
    expect(output()).toMatch(/created: the wallet's token account, for session \S+\. The session's vault is frozen/);
    expect(output()).not.toContain("claimed:");
  });

  it("sends no claim that would pay the wallet's share to the other party, by the chain's clock, and says what can be done", async () => {
    const session = await addWaiting();
    await setToken(key.address, 0n, AccountState.Frozen);
    setClock(ENDED_AT + 366n * DAY); // a moment this machine's clock has not reached

    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(sent).toEqual([]);
    expect(printed[0]).toBe(`waiting: session ${session}`);
    expect(output()).toMatch(/the seller can claim them since 2028-01-15T08:00:00.000Z/);
    expect(output()).toMatch(/a claim sent now could pay the buyer's share to the seller: this command does not send it/);
    expect(output()).toMatch(/not replaced: it is empty, so --replace-frozen can close it and create it again/);
    expect(output()).not.toContain("Only the buyer can still collect it"); // that is for a helper

    expect(await run(["--keypair", "/k/buyer.json", "--replace-frozen"])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(output()).toContain("20000 base units to the buyer");
  });

  it("names the other party's account when that is what blocks a share past its deadline, and the --wallet that frees it", async () => {
    const [session, buyer, seller] = [await newAddress(), await newAddress(), await newAddress()];
    accounts.set(session, await sessionAccount({ authority: await newAddress(), refundOwner: buyer, receiver: seller, rentPayer: key.address, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT }));
    await setToken(session, 20_000n);
    await setToken(buyer, 7n, AccountState.Frozen);
    const sellerAccount = await associatedTokenAddress(seller, USDC_DEVNET.mint);

    // Before the deadline, the seller's account has no part in it.
    expect(await run(["--keypair", "/k/operator.json"])).toBe(0);
    expect(output()).not.toContain(sellerAccount);

    setClock(ENDED_AT + 366n * DAY);
    expect(await run(["--keypair", "/k/operator.json"])).toBe(0);
    expect(sent).toEqual([]);
    expect(output()).toContain(`the seller can claim them since 2028-01-15T08:00:00.000Z, but its account ${sellerAccount} is closed: --wallet ${seller} creates it again and claims, which pays the seller`);

    expect(await run(["--keypair", "/k/operator.json", "--wallet", seller])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(output()).toContain("20000 base units to the seller");

    await setToken(seller, 0n, AccountState.Frozen);
    expect(await run(["--keypair", "/k/operator.json"])).toBe(0);
    expect(printed.at(-1)).toContain(`but its account ${sellerAccount} is frozen too`);
    expect(printed.at(-1)).not.toContain("--wallet");
  });

  it("does not tell the owner of a blocked share how to free it for the other party, and does not do it with that owner's keypair", async () => {
    const session = await addWaiting();
    const { receiver } = getSessionDecoder().decode(accounts.get(session)!.data);
    const sellerAccount = await associatedTokenAddress(receiver, USDC_DEVNET.mint);
    accounts.delete(sellerAccount);
    await setToken(key.address, 7n, AccountState.Frozen);
    setClock(ENDED_AT + 366n * DAY);

    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(output()).toContain(`but its account ${sellerAccount} is closed: if anyone creates it again, they can be paid to the seller`);
    expect(output()).not.toContain("--wallet");

    expect(await run(["--keypair", "/k/buyer.json", "--wallet", receiver])).toBe(0);
    expect(sent).toEqual([]);
    expect(output()).toContain("a claim sent now could pay the buyer's share to the seller: this command does not send it");

    const owner = key.address;
    key = await keyFile(); // another keypair, which claims for the buyer
    expect(await run(["--keypair", "/k/payer.json", "--wallet", owner])).toBe(0);
    expect(sent).toEqual([]);
    expect(output()).not.toContain("--wallet");
  });

  it("reads the chain's clock again for each session, and sends no claim once the wallet's deadline has come", async () => {
    const receiver = await newAddress();
    for (const session of [await newAddress(), await newAddress()]) {
      accounts.set(session, await sessionAccount({ authority: await newAddress(), refundOwner: key.address, receiver, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT, receiverWaiting: 10_000n }));
      await setToken(session, 30_000n);
    }
    await setToken(receiver);
    await setToken(key.address, 7n, AccountState.Frozen);
    setClock(ENDED_AT + 365n * DAY - 3_600n);
    let sends = 0;
    const send = async () => {
      sends += 1;
      setClock(ENDED_AT + 365n * DAY);
      return "signature";
    };

    expect(await run(["--keypair", "/k/buyer.json"], { send })).toBe(0);
    expect(sends).toBe(1);
    expect(output()).toMatch(/10000 base units to the seller[\s\S]*waiting: session[\s\S]*this command does not send it/);
  });

  it("says why the frozen account is not replaced also when the claim pays the other party its own share", async () => {
    const session = await newAddress();
    const receiver = await newAddress();
    accounts.set(session, await sessionAccount({ authority: await newAddress(), refundOwner: key.address, receiver, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT, receiverWaiting: 10_000n }));
    await setToken(session, 30_000n);
    await setToken(receiver);
    await setToken(key.address, 5n, AccountState.Frozen);

    expect(await run(["--keypair", "/k/buyer.json", "--replace-frozen"])).toBe(0);
    expect(output()).toMatch(/10000 base units to the seller[\s\S]*not replaced: it holds 5 base units/);
  });

  it("says that nothing waits any more after a claim that reported an error, and not that the wallet was paid", async () => {
    const session = await addWaiting();
    const send = async () => {
      accounts.delete(session);
      throw new Error("the confirmation timed out");
    };

    expect(await run(["--keypair", "/k/buyer.json"], { send })).toBe(0);
    expect(printed.slice(0, 2)).toEqual([
      `nothing waits any more in session ${session}: the claim reported an error, but it landed, or another one did`,
      "Check that the share arrived: past its deadline, another claim can have paid it to the other party",
    ]);
    expect(output()).toContain("has no delegate"); // the claim that landed created the account again
  });

  it("fails with the claim's own error, and says nothing else, when the share still waits", async () => {
    const session = await addWaiting();
    const send = async () => {
      throw new Error("insufficient funds for rent");
    };

    expect(await run(["--keypair", "/k/buyer.json"], { send })).toBe(1);
    expect(printed).toEqual([`session ${session}:`, expect.stringContaining("insufficient funds for rent")]);
  });

  it("does not take a session that it cannot read after a failed claim for one that is paid", async () => {
    const session = await addWaiting();
    const base = accountsRpc(accounts);
    let down = false;
    const rpc = {
      ...base,
      getAccountInfo: (...args: Parameters<typeof base.getAccountInfo>) =>
        down ? { send: async () => Promise.reject(new Error("the node is down")) } : base.getAccountInfo(...args),
    } as unknown as Rpc<SolanaRpcApi>;
    const send = async () => {
      down = true;
      throw new Error("the claim was refused");
    };

    expect(await run(["--keypair", "/k/buyer.json"], { rpc, send })).toBe(1);
    expect(printed).toEqual([`session ${session}:`, expect.stringContaining("the claim was refused")]);
  });

  it("fails when the account could not be created again while the vault was frozen, though the other share has been paid since", async () => {
    const session = await newAddress();
    const buyer = await newAddress();
    accounts.set(session, await sessionAccount({ authority: await newAddress(), refundOwner: buyer, receiver: key.address, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT, receiverWaiting: 10_000n }));
    await setToken(session, 30_000n, AccountState.Frozen);
    await setToken(buyer); // the seller's own account, the wallet's, is closed
    const send = async () => {
      await setToken(session, 10_000n); // thawed, and somebody else's claim has paid the buyer
      throw new Error("insufficient funds for rent");
    };

    expect(await run(["--keypair", "/k/seller.json"], { send })).toBe(1);
    expect(output()).toContain("insufficient funds for rent");
    expect(output()).not.toContain("it landed");
  });

  it("claims only USDC: it finds no session in another token, and refuses one that --session names", async () => {
    const session = await newAddress();
    const mint = await newAddress();
    accounts.set(session, await sessionAccount({ authority: await newAddress(), refundOwner: key.address, mint, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT }));
    accounts.set(await associatedTokenAddress(session, mint), tokenAccount(session, 20_000n));

    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(printed).toEqual([`nothing waits for ${key.address}`]);

    for (const more of [[], ["--list"]]) {
      printed = [];
      expect(await run(["--keypair", "/k/buyer.json", "--session", session, ...more])).toBe(1);
      expect(output()).toContain(`the session is in another token, ${mint}: this command claims devnet USDC only`);
      expect(output()).not.toContain("base units");
    }
    expect(sent).toEqual([]);
  });

  it("never names a --wallet that pays the other party, except to the rent payer when the owner's account is frozen, and says so", async () => {
    const states = ["usable", "closed", AccountState.Frozen] as const;
    const setState = async (owner: Address, state: (typeof states)[number]) => {
      accounts.delete(await associatedTokenAddress(owner, USDC_DEVNET.mint));
      if (state !== "closed") await setToken(owner, 0n, state === "usable" ? AccountState.Initialized : state);
    };
    let [followed, paidSeller] = [0, 0];
    for (const role of ["rent payer", "nobody"]) {
      for (const days of [1n, 31n, 366n]) {
        for (const ofBuyer of states) {
          for (const ofSeller of states) {
            for (const vault of [AccountState.Initialized, AccountState.Frozen]) {
              const [session, buyer, seller] = [await newAddress(), await newAddress(), await newAddress()];
              accounts.clear();
              accounts.set(session, await sessionAccount({ authority: await newAddress(), refundOwner: buyer, receiver: seller, ...(role === "rent payer" ? { rentPayer: key.address } : {}), startedAt: ENDED_AT - 10n, endedAt: ENDED_AT }));
              await setToken(session, 20_000n, vault);
              await setState(buyer, ofBuyer);
              await setState(seller, ofSeller);
              setClock(ENDED_AT + days * DAY);
              const state = `${role}, ${days} days, buyer ${ofBuyer}, seller ${ofSeller}, vault ${vault}`;
              [printed, sent] = [[], []];
              expect(await run(["--keypair", "/k/helper.json", "--session", session]), state).toBe(0);
              const said = output();
              if (sent.length > 0) continue;

              const named = [...said.matchAll(/--wallet (\S+) /g)].map((match) => match[1]!);
              // Whenever the owner's account is closed, its wallet is named: that collects the share, or stops its deadline.
              expect(named.includes(buyer), state).toBe(ofBuyer === "closed");
              for (const wallet of named) {
                followed += 1;
                [printed, sent] = [[], []];
                expect(await run(["--keypair", "/k/helper.json", "--session", session, "--wallet", wallet]), state).toBe(0);
                if (wallet === seller) {
                  paidSeller += 1;
                  expect([role, ofBuyer], state).toEqual(["rent payer", AccountState.Frozen]);
                  expect(said, state).toContain(`--wallet ${seller} creates it again and claims, which pays the seller`);
                  if (vault === AccountState.Initialized) expect(output(), state).toContain("20000 base units to the seller");
                } else {
                  expect(sent, state).toHaveLength(1);
                  expect(output(), state).toContain(vault === AccountState.Frozen ? "created: the wallet's token account" : "20000 base units to the buyer");
                }
              }
            }
          }
        }
      }
    }
    expect(followed).toBeGreaterThan(20);
    expect(paidSeller).toBeGreaterThan(0);
  });

  it("tells a helper that only the owner can still collect a share whose frozen account is past its deadline", async () => {
    const session = await addWaiting();
    await setToken(key.address, 0n, AccountState.Frozen);
    key = await keyFile();
    setClock(ENDED_AT + 366n * DAY);

    expect(await run(["--keypair", "/k/friend.json", "--session", session])).toBe(0);
    expect(sent).toEqual([]);
    expect(output()).toContain("this command does not send it. Only the buyer can still collect it, with its own keypair and --replace-frozen, if the account is empty");
    expect(output()).not.toContain("--wallet");
  });

  it("names the --wallet to give when a wallet with no part in the session would give the share to the other party", async () => {
    const session = await addWaiting();
    const owner = key.address;
    key = await keyFile(); // somebody who helps, and forgets --wallet
    setClock(ENDED_AT + 31n * DAY);

    expect(await run(["--keypair", "/k/friend.json", "--session", session])).toBe(0);
    expect(sent).toEqual([]);
    expect(output()).toContain(`--wallet ${owner} creates it again and collects them for the buyer`);
    expect(output()).toContain("a claim sent now could pay the buyer's share to the seller: this command does not send it");

    expect(await run(["--keypair", "/k/friend.json", "--session", session, "--wallet", owner])).toBe(0);
    expect(output()).toContain("20000 base units to the buyer");
  });

  it("says which share no longer waits after a claim that reported an error, when the other one still does", async () => {
    const session = await newAddress();
    const receiver = await newAddress();
    const fields = { authority: await newAddress(), refundOwner: key.address, receiver, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT, receiverWaiting: 10_000n };
    accounts.set(session, await sessionAccount(fields));
    await setToken(session, 30_000n);
    await setToken(receiver, 0n, AccountState.Frozen);
    const send = async () => {
      await setToken(session, 10_000n); // the buyer has been paid
      throw new Error("the confirmation timed out");
    };

    expect(await run(["--keypair", "/k/buyer.json"], { send })).toBe(0);
    expect(printed[0]).toBe(`the buyer's share no longer waits in session ${session}: the claim reported an error, but it landed, or another one did`);
    expect(output()).toContain("Check that the share arrived");
  });

  it("fails with the claim's own error when another claim paid one share only, and the one it would have paid still waits", async () => {
    const session = await newAddress();
    const buyer = await newAddress();
    const fields = { authority: await newAddress(), refundOwner: buyer, receiver: key.address, startedAt: ENDED_AT - 10n, endedAt: ENDED_AT, receiverWaiting: 10_000n };
    accounts.set(session, await sessionAccount(fields));
    await setToken(session, 30_000n);
    await setToken(buyer); // the seller's own account, the wallet's, is closed
    const send = async () => {
      await setToken(session, 10_000n); // somebody else's claim has paid the buyer
      throw new Error("insufficient funds for rent");
    };

    expect(await run(["--keypair", "/k/seller.json"], { send })).toBe(1);
    expect(printed).toEqual([`the buyer's share no longer waits in session ${session}: another claim paid it`, `session ${session}:`, expect.stringContaining("insufficient funds for rent")]);
  });

  it("warns that an account it created again no longer funds an allowance, and only then", async () => {
    await addWaiting();
    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(output()).toMatch(/has no delegate: if it funds agents' allowances, run `stint allowance revoke` for each of them, the last with --close-authority, then grant them again/);

    printed = [];
    await setToken(key.address); // the account is there: the claim creates none
    expect(await run(["--keypair", "/k/buyer.json"])).toBe(0);
    expect(output()).toContain("claimed: ");
    expect(output()).not.toContain("delegate");
  });

  it("lists for a wallet without its keypair, and sends nothing for one", async () => {
    const session = await addWaiting();
    const wallet = key.address;
    key = { json: "not a key", address: wallet };

    expect(await run(["--list", "--wallet", wallet])).toBe(0);
    expect(printed[0]).toBe(`waiting: session ${session}`);

    expect(await run(["--wallet", wallet])).toBe(2);
    expect(await run(["--list"])).toBe(2);
    expect(output()).toMatch(/--keypair is required, except for --list with --wallet/);
    expect(sent).toEqual([]);
  });

  it("says when --session names an account that is not a session", async () => {
    await setToken(key.address);
    const account = await associatedTokenAddress(key.address, USDC_DEVNET.mint);
    expect(await run(["--keypair", "/k/buyer.json", "--session", account])).toBe(1);
    expect(output()).toContain(`${account} is not a session`);
  });

  it("replaces the keypair's empty frozen account only with --replace-frozen, in the claim's transaction", async () => {
    await addWaiting();
    await setToken(key.address, 0n, AccountState.Frozen);

    expect(await run(["--keypair", "/k/buyer.json", "--replace-frozen"])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(3);

    await setToken(key.address, 5n, AccountState.Frozen);
    expect(await run(["--keypair", "/k/buyer.json", "--replace-frozen"])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(output()).toMatch(/the wallet's frozen account is not replaced: it holds 5 base units/);
  });

  it("claims for the wallet named by --wallet, the keypair paying", async () => {
    const session = await addWaiting();
    const owner = key.address;
    key = await keyFile();

    expect(await run(["--keypair", "/k/operator.json"])).toBe(0);
    expect(printed).toEqual([`nothing waits for ${key.address}`]);

    expect(await run(["--keypair", "/k/operator.json", "--wallet", owner])).toBe(0);
    expect(parseClaimInstruction(sent[0]!.at(-1) as never).accounts.session.address).toBe(session);
  });

  it("takes --session without listing the program's accounts, and says what to do when the node refuses to list them", async () => {
    const session = await addWaiting();
    const base = accountsRpc(accounts);
    const rpc = {
      ...base,
      getProgramAccounts: () => ({
        send: async () => {
          throw new Error("HTTP error (403) from https://node.example/?api-key=SECRET");
        },
      }),
    } as unknown as Rpc<SolanaRpcApi>;

    expect(await run(["--keypair", "/k/buyer.json"], { rpc })).toBe(1);
    expect(output()).toMatch(/give --session, or a node that lists them/);
    expect(output()).not.toContain("SECRET");
    expect(sent).toEqual([]);

    expect(await run(["--keypair", "/k/buyer.json", "--session", session], { rpc })).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("says when the session named by --session has nothing waiting", async () => {
    const session = await newAddress();
    expect(await run(["--keypair", "/k/buyer.json", "--session", session])).toBe(0);
    expect(output()).toContain(`nothing waits in session ${session}`);
  });

  it("goes on past a claim that fails, reports it without the node's URL, and exits 1", async () => {
    await addWaiting();
    await addWaiting();
    let sends = 0;
    const send = async () => {
      if (sends++ === 0) throw new Error("request to https://node.example/?api-key=SECRET failed");
      return "signature";
    };

    expect(await run(["--keypair", "/k/buyer.json"], { send })).toBe(1);

    expect(sends).toBe(2);
    expect(printed.filter((line) => line.startsWith("claimed: "))).toHaveLength(1);
    expect(output()).toContain("request to https://node.example");
    expect(output()).not.toContain("SECRET");
  });

  it("reports a node that fails without its URL, and exits 1", async () => {
    const rpc = {
      ...accountsRpc(accounts),
      getGenesisHash: () => ({
        send: async () => {
          throw new Error("HTTP error (500) from https://node.example/?api-key=SECRET");
        },
      }),
    } as unknown as Rpc<SolanaRpcApi>;

    expect(await run(["--keypair", "/k/buyer.json"], { rpc })).toBe(1);
    expect(output()).toContain("HTTP error (500) from https://node.example");
    expect(output()).not.toContain("SECRET");
  });

  it("refuses any network but devnet, and arguments it cannot use, before reading the key", async () => {
    await addWaiting();
    expect(await run(["--keypair", "/k/buyer.json"], { genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" })).toBe(1);
    expect(output()).toMatch(/not devnet's/);
    expect(await run(["--wallet", "nope"])).toBe(2);
    expect(output()).toMatch(/--keypair is required/);
    expect(output()).toMatch(/--wallet must be an address/);
    expect(await run(["--force"])).toBe(2);
    expect(sent).toEqual([]);
  });
});
