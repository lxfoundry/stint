# The Refund Owner's Close Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or
> executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** The owner of an allowance can end a session that its agent opened, before `paid_until`
([#51](https://github.com/lxfoundry/stint/issues/51)). The program accepts `refund_owner` as the `closer` of a
`Standard` close before `paid_until`, with the same charge as when the authority closes. The session client gains an owner close, and
`stint allowance close` sends it, signed by the owner's keypair. A new scenario, 36, "The allowance owner closes the
agent's session", starts as `pending`, becomes `required` when it passes on `local`, and passes on devnet after the
program is upgraded there.

**Architecture:**
- **Program:** one condition in `close.rs`. Account layout, IDL and every other path are unchanged.
- **Client:** a module, `owner-close.ts`, with two functions:
  - `findOwnerSessions` lists an agent's open sessions that an owner funds, filtering the program's accounts on
    `authority` and `refund_owner`;
  - `ownerCloseInstruction` reads one session, checks that the owner is its `refund_owner`, and builds the `Standard`
    close it signs.
- **Sending:** the CLI's send helper moves into a module of its own, `send.ts`, exported as `sendInstructions`, so the
  scenario sends the owner's close with the same code as the command.
- **Command:** `stint allowance close` wraps both functions.
- **Scenario 36:** an allowance-funded session with a connection open, closed by its owner. The seller receives
  `max(min_seconds, elapsed)`, the owner the remainder, and the gate drops the connection with `4410`.

**Tech Stack:** Rust 1.99.1 and Anchor 1.2.1 for the program; TypeScript 7.0.2, vitest 5.0.5, `@solana/kit` 8.5.0;
LiteSVM for the program tests; Surfpool 1.6.1 and Kora 2.0.5 for the scenarios.

**Spec:** `docs/specs/stint-system.md`:
- section 2.1 (the term "Closer");
- section 4.3 (the close table, row `Standard`);
- section 4.6 (the `refund_owner` note);
- section 9.4 (the client's API);
- sections 10.1 and 10.3 (the owner's command, revoking);
- sections 12.2 and 12.7 (the Allowance capability, scenario 36).

**Base:** `main`. Branch `feat/owner-close` from it.

## Global Constraints

- Platform: Linux x86-64; on Windows, everything runs inside WSL 2. Run every command from the repository root,
  inside WSL. Keep scratch files under the home directory or a git-ignored folder of the repository, not `/tmp`.
- **Devnet only.** No transaction from this repository's code or scripts reaches another network. `stint allowance`
  checks devnet's genesis hash before it sends anything; `close` goes through the same check.
- Transactions are version 0, without address lookup tables (spec section 3.5).
- Amounts are `bigint` in TypeScript, never `number`.
- **No secrets, ever, in any commit.** Keypair files are named by path; never print a key's contents. An RPC URL may
  carry an API key: never print one.
- **The charge does not change with the closer.** An owner's close is a `Standard` close: the receiver is paid
  `max(min_seconds, elapsed)` (spec section 4.2), exactly what it is paid when the authority closes.
- **Only the closer set widens.** Before `paid_until`, a `Standard` close accepts `authority`, `receiver_authorizer`
  or `refund_owner`, and refuses every other key with `Unauthorized`. `AtExpiry` and `WaiveMinimum` are unchanged.
- Scenario statuses follow the ratchet of spec section 12.2: scenario 36 is added as `pending`, made `required` in the
  commit where it first passes on `local`, and never goes back to `pending`.
- Test first: write the failing test, run it, implement, run it again, commit.
- Commit messages are neutral, technical and in the present tense.
- After any change under `programs/`, run `program_autofixer` (the Solana docs MCP) on the changed file and address its
  critical and high findings before committing. Send it only the program's own code.

## What this builds, and what it leaves out

**Builds:**
- the program's acceptance of `refund_owner` as a closer;
- the client's owner close and session lookup;
- the `stint allowance close` command;
- scenario 36;
- the spec and README text;
- a devnet upgrade.

**Leaves out:**
- **A sponsored owner close.** The facilitator's `closeUrl` still requires `closer == authority` (spec section 5.4),
  so the owner pays its own fee, about 5,000 lamports. An owner already holds SOL: it paid for the grant.
- **An owner close in the agent's tools or the MCP server.** The owner is not the agent: its key is not the
  agent's, and the agent's tools never hold it.
- **A gate change.** The gate learns of a close through its subscription to the session account, whoever signed it
  (scenario 7), and drops the connection with `4410` before `paid_until`.

**Why this is safe:**
- **Who can be affected.** The program does not check `refund_owner` against the funding source: the client sets
  it, and the facilitator checks it in `/verify` (sections 4.6 and 5.4). A session opened directly on-chain can
  therefore name any wallet as `refund_owner`, and that wallet can then close it early. Only the opener is affected,
  since it chose that wallet.
- **Where the money goes.** The remainder goes to that same wallet, and the receiver is paid as in any `Standard`
  close.

## File structure

| File | Change | Responsibility |
|---|---|---|
| `programs/stint/src/instructions/close.rs` | Modify | `refund_owner` joins the closers allowed before `paid_until` |
| `packages/program-client/test/program/close.test.ts` | Modify | LiteSVM tests of the refund owner's close |
| `packages/client/src/send.ts` | Create | `sendInstructions`: build, sign, send a version 0 transaction, and wait for `confirmed` (moved from `cli.ts`) |
| `packages/client/src/owner-close.ts` | Create | `findOwnerSessions`, `ownerCloseInstruction`, `OwnerCloseError`, the two field offsets |
| `packages/client/src/cli.ts` | Modify | Uses `sendInstructions`; usage line names `close` |
| `packages/client/src/allowance-command.ts` | Modify | The `close` action |
| `packages/client/src/index.ts` | Modify | Exports the new functions |
| `packages/client/test/accounts-rpc.ts` | Modify | The fake node answers `getProgramAccounts` |
| `packages/client/test/sessions.ts` | Create | `sessionAccount`: a session account's bytes, for the fakes |
| `packages/client/test/owner-close.test.ts` | Create | Unit tests of the owner close and the lookup |
| `packages/client/test/allowance-command.test.ts` | Modify | Tests of `stint allowance close` |
| `conformance/src/scenarios/36-owner-close.ts` | Create | Scenario 36 |
| `conformance/src/catalogue.ts`, `conformance/test/catalogue.test.ts` | Modify | Scenario 36, first pending, then required |
| `docs/specs/stint-system.md`, `README.md`, `docs/plans/README.md` | Modify | What was built |

---

### Task 1: Scenario 36, listed as pending

**Files:**
- Modify: `conformance/src/catalogue.ts`, `conformance/test/catalogue.test.ts`, `docs/specs/stint-system.md` (section
  12.7 only)

**Interfaces:**
- Produces: scenario id `36`, title `"The allowance owner closes the agent's session"`, needs `["allowance"]`, group
  `"shared"`. Task 6 gives it its `run`.

- [ ] **Step 1: Change the catalogue's test first**

In `conformance/test/catalogue.test.ts`:

```ts
  it("lists the 36 scenarios of spec section 12.7, numbered 1 to 36", () => {
    expect(catalogue.map((scenario) => scenario.id)).toEqual(
      Array.from({ length: 36 }, (_, index) => index + 1),
    );
  });
```

and, in "states the needs of spec section 12.7":

```ts
    expect(idsWhere((needs) => same(needs, ["allowance"]))).toEqual([12, 36]);
```

and, in "places scenarios in the isolation groups of spec section 12.2":

```ts
    expect(shared).toHaveLength(25);
```

- [ ] **Step 2: Run it and watch it fail**

Run: `pnpm --filter @lxfoundry/stint-conformance test catalogue`
Expected: FAIL, three tests: 35 ids instead of 36, `[12]` instead of `[12, 36]`, 24 shared instead of 25.

- [ ] **Step 3: Add the scenario**

At the end of the `catalogue` array in `conformance/src/catalogue.ts`:

```ts
  required(35, "A session opened on-chain with the gate's terms is adopted", adoptedSession),
  pending(36, "The allowance owner closes the agent's session", ["allowance"]),
];
```

and change the comment above `pending`: `/** The scenarios of spec section 12.7. Each is pending until a change builds it. */`

- [ ] **Step 4: The spec's row**

In `docs/specs/stint-system.md`, section 12.7, after row 35:

```markdown
| 36 | The allowance owner closes the agent's session: a session funded by an allowance, with a connection open, closed by the allowance's owner before `paid_until` | Allowance | The close is a `Standard` close signed by the owner: the receiver is paid `max(min_seconds, elapsed)`, and the owner is refunded the rest. The connection is dropped (`4410`) within 5 s |
```

In section 12.2, the "Allowance" bullet's last sentence becomes: "On `external`, `stint-conformance` assumes it only
when given `--allowance`; scenarios 12 and 36 also need the harness to grant an allowance
(`ScenarioContext.allowance`), with an owner key it can fund."

- [ ] **Step 5: Run it and watch it pass**

Run: `pnpm typecheck && pnpm test`
Expected: PASS. Scenario 36 is only listed: it does not run yet, and no other scenario changes.

- [ ] **Step 6: Commit**

```bash
git add conformance docs/specs/stint-system.md
git commit -m "List scenario 36, the allowance owner closes the agent's session, as pending"
```

---

### Task 2: The program accepts the refund owner as a closer

**Files:**
- Modify: `programs/stint/src/instructions/close.rs:61-66`
- Modify: `docs/specs/stint-system.md` (sections 2.1, 4.3, 4.6), `conformance/src/scenarios/16-close-after-paid-until.ts:59`
  (a comment)
- Test: `packages/program-client/test/program/close.test.ts`

**Interfaces:**
- Produces: a `Standard` close signed by `session.refund_owner` before `paid_until` succeeds. Instruction, accounts,
  IDL and generated clients are unchanged.

- [ ] **Step 1: Write the failing tests**

In `packages/program-client/test/program/close.test.ts`, inside `describe("close (Standard)", …)`, after the test "may be
signed by the receiver authorizer before paid_until":

```ts
  describe("by the refund owner, which is not the authority (an allowance's owner, spec §10.2)", () => {
    /** Opens the 30 s session of `openAndWait`, refunding to `owner`, then moves the clock `seconds` forward. */
    async function openForOwner(owner: Wallet, seconds: bigint) {
      const opened = await fixture.open({ authority: buyer, deposit: 30_000n, refundOwner: owner.signer.address });
      expect(opened.sent.ok, opened.sent.logs.join("\n")).toBe(true);
      fixture.setNow(startedAt + seconds);
      return opened;
    }

    it("closes before paid_until: the receiver is paid the elapsed time, the owner refunded the rest", async () => {
      const owner = await fixture.wallet(0n);
      const { session } = await openForOwner(owner, 8n);
      const sent = await fixture.close({ session, closer: owner.signer });
      expect(sent.ok, sent.logs.join("\n")).toBe(true);
      expect(fixture.tokenAmount(fixture.seller.token)).toBe(8_000n);
      expect(fixture.tokenAmount(owner.token)).toBe(22_000n);
      expect(fixture.exists(session)).toBe(false);
      expect(findClosedEvent(sent.inner)).toMatchObject({
        kind: CloseKind.Standard,
        owed: 8_000n,
        refunded: 22_000n,
        redirected: 0n,
        closedBy: owner.signer.address,
      });
    });

    it("charges minSeconds when it closes before it, as the authority's close does", async () => {
      const owner = await fixture.wallet(0n);
      const { session } = await openForOwner(owner, 2n);
      const sent = await fixture.close({ session, closer: owner.signer });
      expect(sent.ok, sent.logs.join("\n")).toBe(true);
      expect(findClosedEvent(sent.inner)).toMatchObject({ owed: 5_000n, refunded: 25_000n });
    });

    it("leaves the authority and the receiver authorizer able to close too", async () => {
      const owner = await fixture.wallet(0n);
      const byAuthority = await openForOwner(owner, 8n);
      expect((await fixture.close({ session: byAuthority.session, closer: buyer.signer })).ok).toBe(true);
      const byGate = await openForOwner(owner, 8n);
      expect((await fixture.close({ session: byGate.session, closer: fixture.receiverAuthorizer })).ok).toBe(true);
    });

    it("still refuses an unrelated key before paid_until", async () => {
      const owner = await fixture.wallet(0n);
      const { session } = await openForOwner(owner, 8n);
      const sent = await fixture.close({ session, closer: await generateKeyPairSigner() });
      expect(sent.errorCode).toBe(STINT_ERROR__UNAUTHORIZED);
    });

    it("gains no other kind of close: its AtExpiry before paid_until still fails with NotExpired", async () => {
      const owner = await fixture.wallet(0n);
      const { session } = await openForOwner(owner, 8n);
      const sent = await fixture.close({ session, closer: owner.signer, kind: CloseKind.AtExpiry });
      expect(sent.errorCode).toBe(STINT_ERROR__NOT_EXPIRED);
    });
  });
```

`fixture.open` gives each session a random seed, so the two sessions of the third test are distinct. `Wallet`,
`CloseKind` and `STINT_ERROR__NOT_EXPIRED` are already imported. A `WaiveMinimum` case is not added here: the program
refuses that kind from every closer today, and the change that builds it tests it by each signer.

- [ ] **Step 2: Build the current program and watch the tests fail**

Run: `anchor build && pnpm --filter @lxfoundry/stint-program-client test close`
Expected: FAIL. The first two tests fail with `Unauthorized`, since the program still refuses the refund owner. The
other three pass.

- [ ] **Step 3: Accept the refund owner**

In `programs/stint/src/instructions/close.rs`, replace lines 61-66:

```rust
    // Before `paid_until`, the authority, the receiver authorizer or the refund owner may close (spec section 4.3). When an
    // allowance funds the session, the refund owner is the allowance's owner (spec section 10.2), which can then end its
    // agent's session; the charge is the one the authority's close would make.
    if now < paid_until {
        require!(
            closer == session.authority
                || closer == session.receiver_authorizer
                || closer == session.refund_owner,
            StintError::Unauthorized
        );
    }
```

- [ ] **Step 4: Say who may close, in the spec and in scenario 16's comment**

In `docs/specs/stint-system.md`:
- **§2.1, row "Closer":** "The key that signs a `close`: the authority, the receiver authorizer, the refund owner, or,
  after `paid_until`, any key".
- **§4.3, the close table, row `Standard`, column "Who may sign as `closer`":** "Before `paid_until`: `authority`,
  `receiver_authorizer` or `refund_owner`. From `paid_until` on: anyone".
- **§4.6, the bullet "`refund_owner` is supplied by the client":** after its last sentence, add:
  - "Before `paid_until`, `refund_owner` may close the session too (section 4.3). The receiver is paid what any
    `Standard` close pays, and the remainder goes to `refund_owner`. With an allowance, that lets the owner stop its
    agent's session.
  - The program does not check `refund_owner` against the funding source. A session opened directly on-chain can
    therefore name any wallet, which may then close it early. Only the opener is affected, since it chose that wallet."

In `conformance/src/scenarios/16-close-after-paid-until.ts`, line 59, the comment becomes:
`// Before paid_until only the authority, the receiver authorizer and the refund owner may close (spec §4.3): not this stranger.`

- [ ] **Step 5: Check the change with `program_autofixer`**

Run the Solana docs MCP's `program_autofixer` on `programs/stint/src/instructions/close.rs` (framework: Anchor).
Expected: no critical or high finding about this change. Record any medium or low finding in the PR's description
rather than acting on it here.

- [ ] **Step 6: Build, and run the commit level**

Run:

```bash
anchor build && cargo test -p stint
pnpm typecheck && pnpm test
pnpm e2e:local --only=1,2,7,15,16,35
```

Expected: PASS, the five new program tests included. Every scenario that closes a session in the shared group still
passes on the new program; scenario 16 still sees `Unauthorized` for its stranger.

- [ ] **Step 7: Check that the generated clients do not change**

Run: `pnpm generate:client && git status --porcelain packages/program-client/src/generated`
Expected: no output. Only the handler changed, and the IDL does not describe it.

- [ ] **Step 8: Commit**

```bash
git add programs/stint/src/instructions/close.rs packages/program-client/test/program/close.test.ts docs/specs/stint-system.md conformance/src/scenarios/16-close-after-paid-until.ts
git commit -m "Accept the refund owner as a closer of a Standard close before paid_until"
```

---

### Task 3: The owner close in the session client

**Files:**
- Create: `packages/client/src/send.ts`, `packages/client/src/owner-close.ts`, `packages/client/test/sessions.ts`,
  `packages/client/test/owner-close.test.ts`
- Modify: `packages/client/src/cli.ts`, `packages/client/src/index.ts`, `packages/client/test/accounts-rpc.ts`

**Interfaces:**
- Consumes: Task 2's program behaviour (only through the scenario, in Task 6).
- Produces:
  - `sendInstructions(rpc: Rpc<SolanaRpcApi>, payer: TransactionSigner, instructions: readonly Instruction[]): Promise<string>`
  - `findOwnerSessions(rpc: Rpc<SolanaRpcApi>, options: { readonly owner: Address; readonly agent: Address }): Promise<Address[]>`
  - `ownerCloseInstruction(rpc: Rpc<SolanaRpcApi>, options: { readonly owner: TransactionSigner; readonly session: Address; readonly agent?: Address }): Promise<Instruction>`
  - `class OwnerCloseError extends Error`, with `reason: "closed" | "not-owner" | "other-agent"`
  - `SESSION_AUTHORITY_OFFSET = 10n`, `SESSION_REFUND_OWNER_OFFSET = 146n`, exported from the module only, not from the
    package's index
  - test helper `sessionAccount(fields: { readonly authority: Address; readonly refundOwner: Address }): Promise<{ owner: Address; data: Uint8Array; receiver: Address; rentPayer: Address }>`

- [ ] **Step 1: Move the send helper**

Create `packages/client/src/send.ts` with the body of `send` from `packages/client/src/cli.ts` (lines 19-40), under a
new name and export:

```ts
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type Rpc,
  type SolanaRpcApi,
  type TransactionSigner,
} from "@solana/kit";

/**
 * Builds, signs and sends a version 0 transaction (spec §3.5) whose fee `payer` pays, then waits for `confirmed`, for up
 * to 60 s. Returns its signature; rejects if it fails on-chain or is not confirmed in time.
 */
export async function sendInstructions(rpc: Rpc<SolanaRpcApi>, payer: TransactionSigner, instructions: readonly Instruction[]): Promise<string> {
  const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const transaction = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(transaction);
  await rpc.sendTransaction(getBase64EncodedWireTransaction(transaction), { encoding: "base64", preflightCommitment: "confirmed" }).send();
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const status = value[0];
    if (status?.err) throw new Error(`Transaction ${signature} failed: ${JSON.stringify(status.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return signature;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Transaction ${signature} was not confirmed within 60 s`);
}
```

In `packages/client/src/cli.ts`:
- delete the function `send` and the `@solana/kit` import (nothing else in the file uses it);
- add `import { sendInstructions } from "./send.js";`;
- change the `send` dependency to `send: (payer, instructions) => sendInstructions(rpc, payer, instructions),`.

The usage line does not change here: `close` arrives in Task 4.

Run: `pnpm --filter @lxfoundry/stint-client typecheck && pnpm --filter @lxfoundry/stint-client test`
Expected: PASS. Nothing has changed in behaviour. (The commit level runs at the end of the task.)

- [ ] **Step 2: Let the fake node list program accounts**

Replace `packages/client/test/accounts-rpc.ts` with:

```ts
import { getBase58Encoder, getBase64Decoder, type Address, type Rpc, type SolanaRpcApi } from "@solana/kit";

/** Devnet's genesis hash, which the fake reports unless told otherwise. */
const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

type Account = { readonly owner: Address; readonly data: Uint8Array };
type Filter = { readonly dataSize?: bigint; readonly memcmp?: { readonly offset: bigint; readonly bytes: string } };

function encoded(account: Account) {
  return {
    data: [getBase64Decoder().decode(account.data), "base64"],
    executable: false,
    lamports: 1_000_000n,
    owner: account.owner,
    space: BigInt(account.data.length),
  };
}

/** Whether `account` passes `filter`, as a node applies `getProgramAccounts` filters. */
function passes(account: Account, filter: Filter): boolean {
  if (filter.dataSize !== undefined) return BigInt(account.data.length) === filter.dataSize;
  if (filter.memcmp) {
    const expected = getBase58Encoder().encode(filter.memcmp.bytes);
    const start = Number(filter.memcmp.offset);
    return expected.every((byte, index) => account.data[start + index] === byte);
  }
  return true;
}

/**
 * A node that answers `getAccountInfo` from `accounts`, as `fetchEncodedAccount` reads them, `getProgramAccounts` with its
 * `dataSize` and base58 `memcmp` filters, and `getGenesisHash`.
 */
export function accountsRpc(accounts: ReadonlyMap<Address, Account>, options: { readonly genesis?: string } = {}): Rpc<SolanaRpcApi> {
  const getAccountInfo = (target: Address) => ({
    send: async () => {
      const account = accounts.get(target);
      return { value: account ? encoded(account) : null };
    },
  });
  const getProgramAccounts = (program: Address, config: { readonly filters?: readonly Filter[] } = {}) => ({
    send: async () =>
      [...accounts]
        .filter(([, account]) => account.owner === program && (config.filters ?? []).every((filter) => passes(account, filter)))
        .map(([pubkey, account]) => ({ pubkey, account: encoded(account) })),
  });
  const getGenesisHash = () => ({ send: async () => options.genesis ?? DEVNET });
  return { getAccountInfo, getProgramAccounts, getGenesisHash } as unknown as Rpc<SolanaRpcApi>;
}
```

Create `packages/client/test/sessions.ts`:

```ts
import { generateKeyPairSigner, type Address } from "@solana/kit";
import { STINT_PROGRAM_ADDRESS, getSessionEncoder } from "@lxfoundry/stint-program-client";
import { USDC_DEVNET } from "@lxfoundry/stint-x402";

/** A session account as the program stores it (spec §4.1): 30 s at 1,000 per second, in devnet USDC, with fresh keys for the rest. */
export async function sessionAccount(fields: { readonly authority: Address; readonly refundOwner: Address }) {
  const receiver = (await generateKeyPairSigner()).address;
  const rentPayer = (await generateKeyPairSigner()).address;
  const data = new Uint8Array(
    getSessionEncoder().encode({
      version: 1,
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
    }),
  );
  return { owner: STINT_PROGRAM_ADDRESS, data, receiver, rentPayer };
}
```

- [ ] **Step 3: Write the failing tests**

Create `packages/client/test/owner-close.test.ts`:

```ts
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
  });

  it("refuses a session of another agent, when an agent is named", async () => {
    const owner = await generateKeyPairSigner();
    const session = await newAddress();
    const rpc = accountsRpc(new Map([[session, await sessionAccount({ authority: await newAddress(), refundOwner: owner.address })]]));
    await expect(ownerCloseInstruction(rpc, { owner, session, agent: await newAddress() })).rejects.toThrow(/belongs to/);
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
```

- [ ] **Step 4: Run them and watch them fail**

Run: `pnpm --filter @lxfoundry/stint-client test owner-close`
Expected: FAIL: the module `../src/owner-close.js` cannot be found or loaded.

- [ ] **Step 5: Implement the module**

Create `packages/client/src/owner-close.ts`:

```ts
import {
  fetchEncodedAccount,
  getBase58Decoder,
  type Address,
  type Base58EncodedBytes,
  type Instruction,
  type ReadonlyUint8Array,
  type Rpc,
  type SolanaRpcApi,
  type TransactionSigner,
} from "@solana/kit";
import {
  CloseKind,
  SESSION_DISCRIMINATOR,
  STINT_PROGRAM_ADDRESS,
  decodeSession,
  eventAccounts,
  getCloseInstruction,
  getSessionSize,
} from "@lxfoundry/stint-program-client";
import { associatedTokenAddress } from "@lxfoundry/stint-x402";

/**
 * Where a session account stores `authority` and `refund_owner` (`programs/stint/src/state.rs`): after the discriminator
 * (8), the version (1) and the bump (1) comes the authority; then the seed (8), the mint, the receiver and the receiver
 * authorizer (32 each) come before the refund owner.
 */
export const SESSION_AUTHORITY_OFFSET = 10n;
export const SESSION_REFUND_OWNER_OFFSET = 146n;

/**
 * A session that the refund owner cannot close this way, said before anything is signed. `closed`: no session of the
 * program at the address, which is what a close that came first leaves; `not-owner`: the owner does not fund it;
 * `other-agent`: another key opened it.
 */
export class OwnerCloseError extends Error {
  override name = "OwnerCloseError";
  constructor(
    message: string,
    readonly reason: "closed" | "not-owner" | "other-agent",
  ) {
    super(message);
  }
}

/** Whether `data` is a session account's: its size and its discriminator. */
function isSessionData(data: ReadonlyUint8Array): boolean {
  return data.length === getSessionSize() && SESSION_DISCRIMINATOR.every((byte, index) => data[index] === byte);
}

/**
 * The open sessions whose authority is `agent` and whose refund owner is `owner`: with an allowance, the agent's sessions
 * that the owner funds (spec §10.2). Read at `confirmed`, from the program's accounts, which some providers' free tiers
 * refuse to list.
 */
export async function findOwnerSessions(
  rpc: Rpc<SolanaRpcApi>,
  options: { readonly owner: Address; readonly agent: Address },
): Promise<Address[]> {
  const base58 = (value: string) => value as Base58EncodedBytes;
  const accounts = await rpc
    .getProgramAccounts(STINT_PROGRAM_ADDRESS, {
      commitment: "confirmed",
      encoding: "base64",
      filters: [
        { dataSize: BigInt(getSessionSize()) },
        { memcmp: { offset: 0n, bytes: base58(getBase58Decoder().decode(SESSION_DISCRIMINATOR)), encoding: "base58" } },
        { memcmp: { offset: SESSION_AUTHORITY_OFFSET, bytes: base58(options.agent), encoding: "base58" } },
        { memcmp: { offset: SESSION_REFUND_OWNER_OFFSET, bytes: base58(options.owner), encoding: "base58" } },
      ],
    })
    .send();
  return accounts.map(({ pubkey }) => pubkey);
}

/**
 * A `Standard` close of `session` signed by `owner` as its refund owner (spec §4.3): before `paid_until` the program
 * accepts it from the refund owner, and charges what the authority's close would. Every account is derived from the
 * session as stored. Refuses, with an `OwnerCloseError`, an address that holds no session, a session that `owner` does
 * not fund, and, when `agent` is given, a session another key opened.
 */
export async function ownerCloseInstruction(
  rpc: Rpc<SolanaRpcApi>,
  options: { readonly owner: TransactionSigner; readonly session: Address; readonly agent?: Address },
): Promise<Instruction> {
  const { owner, session, agent } = options;
  const account = await fetchEncodedAccount(rpc, session, { commitment: "confirmed" });
  // Anyone can send lamports to a closed session's address (S12): only an account of the program holding a session's
  // bytes is a session.
  if (!account.exists || account.programAddress !== STINT_PROGRAM_ADDRESS || !isSessionData(account.data)) {
    throw new OwnerCloseError(`no open session at ${session}`, "closed");
  }
  const stored = decodeSession(account).data;
  if (stored.refundOwner !== owner.address) {
    throw new OwnerCloseError(`session ${session} refunds ${stored.refundOwner}, not ${owner.address}: only its refund owner may close it`, "not-owner");
  }
  if (agent !== undefined && stored.authority !== agent) {
    throw new OwnerCloseError(`session ${session} belongs to ${stored.authority}, not to the agent ${agent}`, "other-agent");
  }
  return getCloseInstruction({
    closer: owner,
    session,
    vault: await associatedTokenAddress(session, stored.mint),
    receiverToken: await associatedTokenAddress(stored.receiver, stored.mint),
    refundTo: await associatedTokenAddress(stored.refundOwner, stored.mint),
    rentPayer: stored.rentPayer,
    ...(await eventAccounts()),
    kind: CloseKind.Standard,
  });
}
```

In `packages/client/src/index.ts`, add:

```ts
export { OwnerCloseError, findOwnerSessions, ownerCloseInstruction } from "./owner-close.js";
export { sendInstructions } from "./send.js";
```

The two offsets stay exports of the module, for its tests: they describe the program's layout, not the client's API.

- [ ] **Step 6: Run the tests and watch them pass**

Run:

```bash
pnpm typecheck && pnpm test
pnpm e2e:local --only=12
```

Expected: PASS, the seven new tests included, and every existing test still passing, the fake node's change included.
Scenario 12 covers the allowance path of the client, whose index and CLI changed.

- [ ] **Step 7: Commit**

```bash
git add packages/client
git commit -m "Add the refund owner's close and the lookup of an agent's sessions to the session client"
```

---

### Task 4: `stint allowance close`

**Files:**
- Modify: `packages/client/src/allowance-command.ts`, `packages/client/src/cli.ts` (its usage line)
- Test: `packages/client/test/allowance-command.test.ts`

**Interfaces:**
- Consumes: `findOwnerSessions`, `ownerCloseInstruction`, `OwnerCloseError` (Task 3); `CommandDeps.send`, unchanged.
- Produces: `stint allowance close --keypair <owner keypair file> --agent <address> [--session <address>]`.

**Behaviour:**
- With `--session`, the command closes that session, after checking that the owner funds it and that `--agent` opened
  it.
- Without `--session`, it closes every open session returned by `findOwnerSessions`.
- Each close is its own transaction, whose fee the owner pays, and prints `closed: session <address>`, then
  `transaction <signature>`.
- With no session to close, it prints `no open session of agent <address> refunds this owner` and exits 0.
- A session that is gone by the time the owner's close is built prints `already closed: session <address>` and is not a
  failure: the gate's close, the sweeper's or the agent's came first.
- A close that fails prints why and does not stop the others. The command then exits 1.
- A node that refuses to list the program's accounts gets a hint: give `--session`, or a node that lists them. Exit 1.
- After a close, it reminds the owner that closing does not stop the agent from opening new sessions: revoking does.

- [ ] **Step 1: Write the failing tests**

In `packages/client/test/allowance-command.test.ts`:
- give `harness` a map of accounts: `function harness(genesis = DEVNET_GENESIS_HASH, accounts: ReadonlyMap<Address, { readonly owner: Address; readonly data: Uint8Array }> = new Map())`,
  and pass `accounts` to `accountsRpc` in place of `new Map()`;
- add these imports:

```ts
import { parseCloseInstruction } from "@lxfoundry/stint-program-client";
import { sessionAccount } from "./sessions.js";
```

Then add, inside `describe("stint allowance (spec §10.1)", …)`:

```ts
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
```

- [ ] **Step 2: Run them and watch them fail**

Run: `pnpm --filter @lxfoundry/stint-client test allowance-command`
Expected: FAIL. `close` is not an action yet, so the command prints its usage and exits 2.

- [ ] **Step 3: Implement `close`**

In `packages/client/src/allowance-command.ts`:

1. Imports: add `import { OwnerCloseError, findOwnerSessions, ownerCloseInstruction } from "./owner-close.js";`.
   In `packages/client/src/cli.ts`, the usage line becomes `"Usage: stint allowance grant | revoke | status | close …"`.
2. `USAGE`: after the `status` line, add
   `"stint allowance close  --keypair <owner keypair file> --agent <address> [--session <address>]",`.
3. Doc comment of `runAllowanceCommand`: `` `stint allowance grant | revoke | status | close` (spec §10.1) ``.
4. `parseArgs` options: add `session: { type: "string" },`.
5. The action check becomes `if (!["grant", "revoke", "status", "close"].includes(action ?? "")) {`.
6. After `const ownerAddress = …`, add:

```ts
  const sessionText = text("session");
  if (action === "close" && sessionText !== undefined && !isAddress(sessionText)) problems.push("--session must be an address");
```

7. In the `try` block, right after `const owner = await readKeypair(deps, text("keypair")!);`, before
   `allowanceAccounts`:

```ts
    if (action === "close") return await closeSessions(deps, owner, agent!, sessionText as Address | undefined);
```

8. After `describeFailure`, add:

```ts
/**
 * `stint allowance close`: ends the agent's sessions that the owner funds, before their paid time runs out (spec §4.3,
 * §10.1). Each is a `Standard` close signed by the owner as refund owner, in its own transaction, whose fee the owner
 * pays. A close that fails is reported, and the others still go: the exit code is then 1.
 */
async function closeSessions(deps: CommandDeps, owner: KeyPairSigner, agent: Address, session: Address | undefined): Promise<number> {
  let sessions: Address[];
  if (session !== undefined) {
    sessions = [session];
  } else {
    try {
      sessions = await findOwnerSessions(deps.rpc, { owner: owner.address, agent });
    } catch (error) {
      for (const line of describeFailure(error)) deps.print(redactUrls(line));
      deps.print("The node did not list the program's accounts, which some providers' free tiers refuse: give --session, or a node that lists them");
      return 1;
    }
  }
  if (sessions.length === 0) {
    deps.print(`no open session of agent ${agent} refunds this owner`);
    return 0;
  }
  let closed = 0;
  let failed = 0;
  for (const target of sessions) {
    try {
      const instruction = await ownerCloseInstruction(deps.rpc, { owner, session: target, agent });
      const signature = await deps.send(owner, [instruction]);
      closed += 1;
      deps.print(`closed: session ${target}`);
      deps.print(`transaction ${signature}`);
    } catch (error) {
      // Another close came first (the gate's, the sweeper's or the agent's): nothing is left to do.
      if (error instanceof OwnerCloseError && error.reason === "closed") {
        deps.print(`already closed: session ${target}`);
        continue;
      }
      failed += 1;
      // A refusal of our own says what it is; anything else is described as the other actions describe theirs.
      const lines = error instanceof OwnerCloseError ? [error.message] : [`session ${target}:`, ...describeFailure(error)];
      for (const line of lines) deps.print(redactUrls(line));
    }
  }
  if (closed > 0) deps.print("Closing does not stop the agent from opening new sessions: `stint allowance revoke` does");
  return failed === 0 ? 0 : 1;
}
```

`close` accepts the command's other options (`--nonce`, `--owner`, `--close-authority`) and ignores them, as the other
actions ignore the options they do not use.

- [ ] **Step 4: Run the tests and watch them pass**

Run:

```bash
pnpm typecheck && pnpm test
pnpm e2e:local --only=12
```

Expected: PASS, the eight new tests and the existing tests of the command included.

- [ ] **Step 5: Commit**

```bash
git add packages/client
git commit -m "Add stint allowance close: the owner ends its agent's sessions"
```

---

### Task 5: The spec and the README

**Files:**
- Modify: `docs/specs/stint-system.md`, `README.md`, `docs/plans/README.md`

The spec's sections on who may close (2.1, 4.3, 4.6) changed with the program, in Task 2. This task describes the client
and the command.

- [ ] **Step 1: Amend the spec**

In `docs/specs/stint-system.md`:
- **§9.4:** after the paragraph on `allowance`, add: "`findOwnerSessions(rpc, { owner, agent })` and
  `ownerCloseInstruction(rpc, { owner, session, agent? })` let an allowance's owner list its agent's sessions and close
  one (section 10.1); `sendInstructions(rpc, payer, instructions)` sends a transaction whose fee `payer` pays."
- **§10.1:**
  - In the command block, add after `status`:
    `stint allowance close  --keypair <owner keypair file> --agent <address> [--session <address>]`
  - After the paragraph on `revoke`, add a paragraph on `close`, saying that it:
    - ends the agent's sessions that the owner funds: the one `--session` names, or every session whose authority is
      the agent and whose `refund_owner` is the owner, still open when it lists them;
    - sends each as a `Standard` close, signed by the owner as closer, in its own transaction whose fee the owner pays;
    - pays the seller `max(min_seconds, elapsed)` and returns the remainder to the owner, and the gate drops the
      session's connections (`4410` before `paid_until`, `4402` from it on);
    - reports a session that another close ended first as already closed, not as a failure;
    - needs a listing of the program's accounts without `--session`, which a provider's free tier may refuse;
      `--session` needs none.
- **§10.3, bullet "Revoking":** "Revoking stops new sessions and top-ups. Running sessions continue until they close;
  the owner can close them itself (`stint allowance close`). To stop an agent, revoke first, then close: a session the
  agent opens after the close and before the revoke would keep running."

Keep every other sentence as it is. Cite nothing outside this repository.

- [ ] **Step 2: The README**

In `README.md`:
- In "Working today", the end of the sentence on allowances becomes: "…which `pnpm stint allowance` grants, checks and
  revokes, and with which the owner can close its agent's sessions."
- In the commands block, replace `pnpm stint allowance grant|status|revoke` with
  `pnpm stint allowance grant|status|revoke|close`.
- In "Allowance funding", the sentence "The owner grants, checks and revokes with `pnpm stint allowance`" becomes "The
  owner grants, checks and revokes, and closes its agent's sessions, with `pnpm stint allowance`". Add, after the
  `revoke` example:

```bash
    pnpm stint allowance close --keypair "$HOME/.config/stint/owner.json" --agent <agent address>
```

- After the paragraph on `status`, add: "`close` ends the agent's open sessions that the owner funds, before their
  paid time runs out; `--session <address>` closes only that one. The seller is paid for the time used, at least the
  minimum, and the rest returns to the owner. To stop an agent, revoke first, then close: revoking stops new sessions
  and top-ups, and closing ends the running ones."

In `docs/plans/README.md`:
- The sentence "All 35 scenarios exist from stage 0 as `pending`, …" becomes "The 35 scenarios of the first
  specification existed from stage 0 as `pending`, …". Keep the rest of the sentence.
- After the paragraph on `claude-demo-allowance.md`, add: "[owner-close.md](owner-close.md) is not a stage either: it
  lets a session's refund owner close it before `paid_until`, in the program, the session client and the owner's
  command, and adds scenario 36."
- In "How the program grows", add this row at the end of the table:

```markdown
| [owner-close.md](owner-close.md) | `close` (`Standard`): the refund owner as a closer before `paid_until` |
```

- [ ] **Step 3: Check**

Run: `pnpm typecheck && pnpm test`
Expected: PASS. Read the diff once: every changed sentence describes what the system does.

- [ ] **Step 4: Commit**

```bash
git add docs README.md
git commit -m "Document the refund owner's close in the client and stint allowance close"
```

- [ ] **Step 5: Point the README's roadmap at the issues that replace #43**

This is outside the owner close, so it is a commit of its own. In `README.md`, "Before a production release", replace
the `#43` row with:

```markdown
| Production | The gate as a proxy: a Docker image with assertions, a JWKS and signed webhooks | — | [#52](https://github.com/lxfoundry/stint/issues/52) |
| Production | The facilitator's Docker Compose stack, with Kora and a configuration template | — | [#53](https://github.com/lxfoundry/stint/issues/53) |
| Production | Publish the packages to a registry | — | [#54](https://github.com/lxfoundry/stint/issues/54) |
```

```bash
git add README.md
git commit -m "List the issues that replace #43 in the README's roadmap"
```

---

### Task 6: Scenario 36, made required

**Files:**
- Create: `conformance/src/scenarios/36-owner-close.ts`
- Modify: `conformance/src/catalogue.ts`, `conformance/test/catalogue.test.ts`, `conformance/src/types.ts:141` and
  `e2e/src/fixtures/allowance.ts:9` (comments on the owner's SOL)

**Interfaces:**
- Consumes: `ownerCloseInstruction`, `sendInstructions` (Task 3); `readOpenedSession`, `expectRefunded`
  (`conformance/src/sessions.ts`); `AllowanceControl` (`conformance/src/types.ts`).
- Produces: `ownerClosesAgentSession(context: ScenarioContext): Promise<void>`.

- [ ] **Step 1: Write the scenario**

Create `conformance/src/scenarios/36-owner-close.ts`:

```ts
import { createStintClient, ownerCloseInstruction, sendInstructions, type Policy } from "@lxfoundry/stint-client";
import { expectEqual, expectTrue, sleep, waitFor } from "../assert.js";
import { sessionSeconds } from "../helpers.js";
import { openOffers } from "../payments.js";
import { describeError } from "../runner.js";
import { expectRefunded, readOpenedSession } from "../sessions.js";
import type { ScenarioContext } from "../types.js";

/** The limits scenario 12 uses, so that only the allowance's cap could refuse the payment. */
const POLICY: Policy = { maxRate: 10_000n, maxPerSession: 1_000_000n, budget: { amount: 1_000_000n, periodSeconds: 3_600 } };

/** How soon after the close is confirmed the gate must have dropped the connection, as in scenario 7. */
const DROP_WITHIN_MS = 5_000;

/**
 * Scenario 36 (spec §4.3, §10, §12.7): the allowance's owner closes its agent's session before `paid_until`. The agent
 * opens a session funded by the allowance and holds a connection; the owner, its refund owner, closes it on the program
 * with a `Standard` close it signs and pays the fee of. The receiver is paid `max(min_seconds, elapsed)`, the owner is
 * refunded the rest, and the gate drops the connection with `4410`.
 */
export async function ownerClosesAgentSession(context: ScenarioContext): Promise<void> {
  const allowance = context.allowance;
  if (!allowance) throw new Error("Scenario 36 needs the harness to grant an allowance (context.allowance), as the local and devnet targets do");
  const { offer } = await openOffers(context.gateUrl);
  const rate = BigInt(offer.extra.rate);
  const seconds = sessionSeconds(context.target, 30);
  const deposit = rate * BigInt(seconds);
  const grant = await allowance.grant({ usdc: deposit + rate * 10n, perPeriod: deposit + rate * 5n, periodSeconds: 3_600 });
  try {
    const owner = grant.owner.signer;
    const client = createStintClient({ signer: grant.agent, policy: POLICY, allowance: { owner: owner.address, nonce: grant.nonce } });
    const session = await client.open(context.gateUrl, { seconds });
    const socket = await session.connect();
    let code: number | undefined;
    socket.on("close", (closeCode) => {
      code = closeCode;
    });
    socket.on("error", () => {});
    try {
      const stored = await readOpenedSession(context, session.id);
      expectEqual(stored.refundOwner, owner.address, "the session's refund owner is the allowance's owner");
      expectEqual(stored.authority, grant.agent.address, "the session's authority is the agent");
      // The gate subscribes to the account when the open settles; the node takes a moment to have the subscription.
      await sleep(context.subscriptionSettleMs);
      expectTrue(code === undefined, "the connection is open before the owner's close");

      const instruction = await ownerCloseInstruction(context.rpc, { owner, session: session.id, agent: grant.agent.address });
      const signature = await sendInstructions(context.rpc, owner, [instruction]);

      await waitFor(() => code !== undefined, DROP_WITHIN_MS, "the gate drops the connection within 5 s of the owner's close");
      expectEqual(code, 4410, "the connection is dropped with 4410: the session was closed before its paid time ran out");
      // The receiver gains due = max(min_seconds, elapsed) × rate, and the owner, the refund owner, deposit − due.
      const event = await expectRefunded(context, { signature, session: session.id, stored, buyer: grant.owner });
      expectEqual(event.closedBy, owner.address, "the owner signed the close");
      expectTrue(event.at < event.paidUntil, "the close came before paid_until");
    } finally {
      socket.terminate();
    }
  } finally {
    // A failed revoke must not hide the scenario's own outcome. On devnet, the clean-up revokes whatever is left.
    await allowance.revoke(grant).catch((error: unknown) => console.error(`scenario 36: the revoke failed: ${describeError(error)}`));
  }
}
```

- [ ] **Step 2: Make it required, and run it**

The catalogue test holds a pending scenario to having no `run`, so the scenario is registered as required in the same
change that runs it first (rule 8 of `CLAUDE.md`). In `conformance/src/catalogue.ts`, import it:

```ts
import { ownerClosesAgentSession } from "./scenarios/36-owner-close.js";
```

and replace the pending entry:

```ts
  required(36, "The allowance owner closes the agent's session", ownerClosesAgentSession, ["allowance"]),
```

In `conformance/test/catalogue.test.ts`:

```ts
const REQUIRED = [1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 25, 26, 32, 34, 35, 36];
```

Run: `pnpm e2e:local --only=36`
Expected: PASS. If the gate does not drop the connection, or the amounts differ, find out why before going on: do not
commit a required scenario that fails.

The owner now pays a close fee too. `GRANT_LAMPORTS` (5,000,000) still covers it: the grant takes about 3,993,080, and
what is left stays above the rent-exempt minimum after a close fee and the revoke's. Say so in the two comments:
- `e2e/src/fixtures/allowance.ts:9`: `/** What an owner needs in SOL: 3,993,080 lamports were measured for its grant (two accounts' rent and the fee), then the fees of a close (scenario 36) and of its revoke. */`
- `conformance/src/types.ts:141`: `/** The owner: its USDC account funds the sessions and receives their refunds. It holds, in SOL, what its grant costs and the fees of a close and a revoke. */`

- [ ] **Step 3: Run the commit level**

Run:

```bash
pnpm typecheck && pnpm test
pnpm e2e:local --only=36
pnpm e2e:local --only=7,12,16,36
```

Expected: PASS. Scenario 36 is required and passes; 7, 12 and 16, which touch closes and allowances, still pass.

- [ ] **Step 4: Commit**

```bash
git add conformance e2e/src/fixtures/allowance.ts
git commit -m "Make scenario 36 required: the allowance owner closes the agent's session"
```

---

### Task 7: The branch level, and devnet

**Files:**
- Modify: `README.md` (the deployed program's size and hash, and the devnet line)

- [ ] **Step 1: The branch level**

Run:

```bash
anchor build && cargo test -p stint
pnpm typecheck && pnpm test
pnpm test:e2e
pnpm e2e:local
```

Expected: PASS. Every required scenario passes on `local`, 36 included. Run `pnpm e2e:local` five times in a row;
every run passes.

- [ ] **Step 2: Upgrade the program on devnet (the operator, with the program's upgrade authority)**

The change only widens who may sign a `Standard` close before `paid_until`. The account layout, the IDL and every
other path are unchanged, so deployed clients and sellers keep working through the upgrade without a change.

Upgrade from the commit that will be merged: after the branch has been reviewed as a whole, and after any change that
review brings to `programs/`. A later change to the program means building, upgrading and verifying again. No devnet
run may be in progress, from this checkout or any other: the program cannot be invoked for the rest of the slot in
which the upgrade lands.

```bash
anchor build --verifiable
scripts/deploy-devnet.sh --payer <payer keypair> --upgrade-authority <upgrade authority keypair> --program target/verifiable/stint.so --dry-run
scripts/deploy-devnet.sh --payer <payer keypair> --upgrade-authority <upgrade authority keypair> --program target/verifiable/stint.so
scripts/verify-deployment.sh target/verifiable/stint.so
```

Expected: the dry run prints the upgrade it would send; the upgrade confirms; the verification exits 0, the deployed
bytes equal the verifiable build's. Note the size and the sha256 it prints.

- [ ] **Step 3: Devnet runs (the operator, with the devnet seed)**

Run `pnpm e2e:devnet` twice. Expected, both times:
- every required scenario passes, 36 included;
- no session and no delegation is left: the clean-ups at start and end report no problem;
- the funding key's USDC is unchanged.

Then try the command once by hand, on devnet. Use a throwaway owner keypair that holds devnet SOL and USDC, and an
agent with an open session that the owner funds (for example, opened by the allowance example):

```bash
export STINT_RPC_URL=https://api.devnet.solana.com
pnpm stint allowance close --keypair "$HOME/owner.json" --agent <the agent address>
```

Expected: one `closed: session …` line and its transaction per open session, then the reminder to revoke. Wait a few
seconds, then run it again: it prints `no open session of agent … refunds this owner`. (A node that lags may still list
a session just closed; the command then prints `already closed: session …` for it.) Then revoke the throwaway grant:

```bash
pnpm stint allowance revoke --keypair "$HOME/owner.json" --agent <the agent address> --close-authority
```

- [ ] **Step 4: Record the devnet runs**

In `README.md`:
- In the paragraph on the devnet program, replace "197,624 bytes, sha256 `0412176d…`" with the size and the sha256
  that `scripts/verify-deployment.sh` printed in Step 2.
- The line "Scenarios 1, 2, … 34 and 35 pass on devnet." becomes "Scenarios 1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 15,
  16, 17, 18, 19, 20, 22, 24, 25, 26, 32, 34, 35 and 36 pass on devnet."

Put the two reports' counts and the upgrade's transaction in the PR's description.

```bash
git add README.md
git commit -m "Record the upgraded devnet program and the devnet runs with scenario 36"
```

## Done when

- [ ] The program accepts `refund_owner` as the closer of a `Standard` close before `paid_until`, and still refuses any
      other key with `Unauthorized`; the LiteSVM tests cover both.
- [ ] `stint allowance close` and the client's `ownerCloseInstruction` and `findOwnerSessions` exist, with unit tests.
- [ ] Scenario 36 is `required` and passes on `local`, five runs in a row, with every earlier required scenario.
- [ ] The program is upgraded on devnet from the reviewed commit, the deployed bytes verified against the verifiable
      build and recorded in the README, and `pnpm e2e:devnet` passes twice with scenario 36.
- [ ] The spec (sections 2.1, 4.3, 4.6, 9.4, 10.1, 10.3, 12.2, 12.7) and the README describe what was built, including
      that an owner who wants to stop an agent revokes first, then closes.
- [ ] `pnpm typecheck`, `pnpm test` and CI are green on the branch; the PR is reviewed and merged, closing #51.
