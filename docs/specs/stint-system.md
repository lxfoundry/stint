# Stint — system specification

> **Status:** draft 0.2. It describes the system to be built, and it is normative. The wire format
> of the `elapsed` scheme will also be published separately, in the x402 scheme format; once that
> document exists, it takes precedence for the wire format.
>
> The key words MUST, SHOULD and MAY are used as in RFC 2119.

## 1. Overview

Stint lets AI agents **rent time on long-lived connections, and get back what they don't use**.

1. A buyer (typically an AI agent) asks a seller's service for a session and receives an HTTP 402
   response, following the x402 protocol (v2).
2. It pays once, in USDC on Solana, to open a **time-boxed session**. The payment goes into an
   escrow held by the Stint program. The seller receives nothing at this point.
3. The seller is paid **for elapsed time only**, when the session is closed or claimed.
4. When the buyer closes early, the unused remainder is refunded on-chain. When the paid time runs
   out, the connection closes.
5. The buyer can extend a session by topping it up while it runs.

The first resource served this way is a real-time stream of Solana account changes over
WebSocket. The design covers any connection that stays open for minutes or hours, such as a remote
browser.

### Guarantees

- **The seller can never receive more than the elapsed time** (with a minimum duration, set in
  the session's terms, which only the seller can waive) at the session's rate. There are two
  additions, both from section 4.3: the residual described next, and a refund that nobody could pay
  or claim for 30 days because the buyer closed its refund account, or for a year because that
  account is frozen.
- **The buyer's unused remainder always returns to the account it came from,** as long as the
  buyer keeps that account. If the buyer has closed it, the remainder waits in the program, and the
  buyer has 30 days to recreate the account and claim it. The payout maths is enforced by the
  program. Once the paid time has ended, nothing unused is left, only a residual: a rounding
  remainder plus any tokens sent to the vault by mistake. Both are zero when only exact payments
  (multiples of the rate) reached the vault, as with the facilitator. If the buyer's refund account
  is closed or frozen by then, that residual goes to the seller (section 4.3).
- **The buyer can end a session without the seller's gate:** through the facilitator, which
  sponsors the fee, or on-chain with its own SOL. It stops paying at that moment, whatever the state
  of anybody's token account. After the paid time ends, closing the session needs nobody's
  cooperation: anyone may do it.
- **No intermediary holds funds.** The facilitator pays transaction fees and fronts account rent,
  but never takes custody of the payment.

### Who integrates Stint

| Integrator | What they use |
|---|---|
| A **service provider** selling a long-lived connection | The scheme package inside an existing x402 server; or the gate middleware (Node); or the gate proxy (a Docker image in front of any WebSocket service) |
| A **facilitator operator** | The scheme's facilitator mechanism; or the ready-to-run facilitator image (with Kora) |
| An **agent developer** | The session client library (with tool definitions and a CLI); or the MCP server |

Everyone shares **one deployed Stint program**, the **`elapsed` scheme specification**, and a
**conformance suite** that checks any implementation of a gate, facilitator or client.

## 2. Terms and Solana background

### 2.1 Terms

| Term | Meaning |
|---|---|
| **Session** | One bounded use of a resource, paid in advance into escrow and settled by elapsed time |
| **Authority** | The buyer's key that controls a session: it signs payments, connection tokens and an optional unilateral close |
| **Receiver** | The seller. `payTo` is its wallet, the final payment recipient; `receiver_token` is the associated token account of `payTo` for the payment mint |
| **Receiver authorizer** | A hot key of the seller's gate, one per resource. It may close a session before its end and waive the minimum charge. It cannot redirect funds |
| **Rent payer** | A facilitator key that funds the session's accounts and gets the rent back when they are closed |
| **Closer** | The key that signs a `close`: the authority, the receiver authorizer, the refund owner, or, after `paid_until`, any key |
| **Gate** | The seller's component in front of the resource: it serves the 402, authenticates connections and enforces the session's end |
| **Facilitator** | The x402 service that verifies and settles session transactions, with Kora as fee payer |
| **Paid until** | The moment the session's deposit runs out at its rate |

### 2.2 Solana facts the design relies on

Many decisions in this specification follow from how Solana stores accounts and tokens. The facts
are listed here once, and the sections that depend on them cite them as (S1) to (S16).

**Accounts and programs**

- **S1. Programs hold no state; accounts do.** Every account has an address, a SOL balance in
  lamports, a data field and an owner program. Only the owner program can change the data or take
  lamports out. *Used in 4.1.*
- **S2. The caller passes in every account an instruction touches,** apart from sysvars such as
  the clock, which a program can read directly. A program cannot look any other account up by
  itself. It must check each account it receives: its address, its owner program and its contents.
  An instruction that accepts a different account than intended (account substitution) is a common
  flaw in Solana programs. *Used in 4.1, 12.*
- **S3. A program-derived address (PDA)** is computed from seeds and a program ID and has no
  private key. Only that program can sign for it. *Used in 4.1, 4.3.*

**Tokens**

- **S4. Tokens are run by a shared token program, not one contract per token.** This
  specification supports only SPL Token mints (section 3.4). A second program, Token-2022, adds
  extensions that change several facts below (permanent delegates, transfer fees and hooks,
  required memos).
  - A token is identified by its **mint** account, which records supply, decimals, mint authority
    and freeze authority.
  - Balances live in **token accounts**. A holder can have any number of them for one mint; one of
    them may be its associated token account (S7). Each records its mint, its `owner` (the wallet or
    PDA that controls the tokens), its amount, an optional delegate and its state.
  - The token account's owner *program* is SPL Token. Its `owner` *field* is a different thing.
  - Tokens can be received only into an existing token account for the right mint.

  *Used in 4.1, 4.3, 5.1.*
- **S5. Anyone can create a mint.** A token is identified only by its mint address. Apart from
  that address, a token minted a minute ago is indistinguishable from USDC. *Used in 4.6, 5.4,
  7.2, 12.*
- **S6. Anyone can create a token account for any owner.** The creator pays and names the owner,
  who does not sign. A token account whose `owner` is a given wallet or PDA therefore proves
  nothing about who created it or why. *Used in 4.1, 12.*
- **S7. The associated token account (ATA)** of a wallet (or of a PDA) for a mint lives at an
  address derived from (wallet, token program, mint). It is unique and predictable. Anyone can
  create it, and the idempotent create instruction succeeds if it already exists. Creating it
  requires knowing the wallet. The address is a PDA of the associated token account program
  (S3), which only ever creates a token account of the named token program there. *Used in 4.1,
  4.3, 5.3, 6.4, 10.1, 11, 12.*
- **S8. A token account has at most one delegate,** allowed to move tokens up to an approved
  amount. *Used in 10.1.*
- **S9. A transfer from a token account to itself succeeds and moves nothing.** *Used in 4.3.*
- **S10. The mint's freeze authority can freeze any token account of that mint.** Nothing can be
  transferred into or out of a frozen account, and only the freeze authority can thaw it. USDC's
  mint has a freeze authority, on devnet as on mainnet. *Used in 4.3, 4.6, 5.4, 6.4, 9.8, 11, 12.*

**Rent, opening and closing**

- **S11. An account must hold a minimum SOL balance that grows with its size** (rent exemption):
  `(128 + size) × lamports_per_byte` (section 6.3).
  - It is funded by whoever creates the account: a key that signs, or a program for one of its
    PDAs.
  - It is a deposit, not a fee: it is released when the account is closed, to whichever account
    the closer names (S12), not necessarily to whoever funded it. *Used in 4.1, 4.3, 5.3, 6.3, 6.5, 9.1.*
- **S12. Closing an account releases its deposit.** A token account with a zero balance can be
  closed by its `owner` (or its close authority), even when it is frozen (S10). An associated token
  account created again at its address is not frozen. One that holds tokens cannot be closed.
  - Its whole SOL deposit goes to whichever account the closer names, whoever paid for it.
  - From the next transaction on, the address is empty: no data, owned by the System program. It
    has no lamports either, but anyone can send it some, and it then stays a System-owned account
    with no data. Passed to an instruction, it arrives as such a System account.
  - It can be created again at the same address: by anyone for an associated token account (S7);
    for an account at a keypair's address, only by that key's holder.
  - Wallets often offer to close empty token accounts to reclaim the deposit, so a payout
    destination may not exist when a payout happens.
  - A program closes its own accounts by moving their lamports out. A PDA closed this way can be
    initialized again at the same address.
  - Until then it cannot: creating an account fails (`AccountAlreadyInUse`) while its address holds
    data or belongs to a program. Anchor's `init` relies on this; only `init_if_needed` accepts an
    account that already exists.

  *Used in 4.1, 4.3, 5.3, 6.3, 6.4, 7.3, 9.8, 11.*

**Transactions and time**

- **S13. A transaction is atomic.** If any instruction fails, none of the transaction's effects
  remain. *Used in 4.3, 4.6, 11.*
- **S14. A signature covers the whole transaction, and any instruction in it may use any of its
  signers.**
  - A key that co-signs a transaction someone else built authorizes every instruction in which
    that key appears as a signer. The co-signer must therefore check every place its key appears.
  - The fee payer is simply the first signer. It need not own anything the transaction moves,
    which is how fees are sponsored.

  *Used in 5.3, 5.4, 6.2, 9.1, 12.*
- **S15. `Clock::unix_timestamp` approximates real time.**
  - It is derived from validators' timestamps and bounded around the time expected from the slot
    count, so it can differ from a wall clock.
  - The runtime keeps it from moving backwards, but test harnesses can set it to any value.

  *Used in 4.2, 7.3.*
- **S16. A transaction message is processed at most once.** The runtime records the hash of every
  message it processes and rejects the same message again (`AlreadyProcessed`) while its
  blockhash is valid. After that the blockhash has expired, and the message can no longer land.
  This holds whatever signatures the transaction carries. *Used in 5.5.*

For readers who know EVM chains, the main differences:

| | EVM (ERC-20) | Solana (SPL Token) |
|---|---|---|
| Token code | One contract per token | A shared token program: SPL Token, or Token-2022, which this specification does not support (S4) |
| Token identity | The contract address | The mint address (S4, S5) |
| A holder's balance | A slot in the token contract's storage | Any number of token accounts per holder and mint, one of which may be the associated token account (S4, S7) |
| Receiving | Possible unless the token blocks the address | Needs a token account for that mint (S4, S7) |
| Storage cost | Gas, paid once; clearing a slot refunds only part of it | A deposit held in the account, released on close to the account the closer names (S11, S12) |
| Which accounts are used | The contract looks them up (`msg.sender`, mappings) | The caller passes them in; the program must check them (S2) |
| Freezing | Only if the token implements it (USDC's blacklist) | Built in, if the mint has a freeze authority (S10) |
| Paying someone else's fees | A relayer or a paymaster | A different first signer: the fee payer (S14) |

### 2.3 Tooling facts the design relies on

The facilitator (section 6) and the end-to-end harness (section 12) depend on how their tools
behave. These facts were read in each tool's source or documentation, or observed at run time, at
the version named. They are re-checked whenever the implementation plan pins another version, and
the sections that depend on them cite them as (T1) to (T10).

- **T1. On Windows, Solana programs are built inside WSL.** The Solana and Anchor installation
  guides require it, and the official installer supports macOS, Linux and WSL. *Used in 3.5.*
- **T2. The embedded Surfpool** (`@solana/surfpool`, v1.6.1) ships native builds for macOS
  (x86-64 and arm64) and Linux x86-64 (glibc) only. *Used in 3.5.*
- **T3. Surfpool's chain clock is its start time plus the slot time for each block produced**
  (v1.6.1).
  - In `clock` mode it produces a block at every slot interval, so the chain's clock follows the
    wall clock.
  - The embedded library defaults to `transaction` mode, one block per transaction, with a 1 ms
    slot.

  *Used in 12.3.*
- **T4. Surfpool's cheatcodes are JSON-RPC methods named `surfnet_*`** (v1.6.1). They can move
  the network's time forward, never back. The clock then keeps running from the new time.
  *Used in 12.2.*
- **T5. Cheatcodes are applied outside Surfpool's transaction queue,** so a cheatcode and a
  transaction sent together can take effect in either order (Surfpool issue #820). *Used in 12.3.*
- **T6. Surfpool simulates commitment levels** (v1.6.1). Account reads and account subscriptions
  return the latest state at any commitment, and account notifications carry the slot at which the
  subscription was made. *Used in 12.5.*
- **T7. Kora makes no outside request with its `Mock` price source and free pricing.** Its
  `Jupiter` price source needs an API key and the network. *Used in 12.3.*
- **T8. Kora's Lighthouse assertions change the message Kora signs.** With `[kora.lighthouse]
  enabled = true` (off by default; present in v2.2.0-beta.8, absent from v2.0.5), Kora appends an
  instruction that checks the fee payer's balance to a transaction it signs without sending.
  *Used in 6.2.*
- **T9. Surfpool truncates a transaction's `preTokenBalances`** (v1.6.1). It keeps the lowest
  account indices, up to the length of `postTokenBalances`, so a transaction that closes a token
  account loses one pre balance. Inner instructions are reported completely. *Used in 12.2, 12.5.*
- **T10. Devnet's slots take about 240 ms, so a blockhash, valid for 150 blocks, lasts about 36 s.**
  Measured from devnet's own performance samples over half an hour: 7,502 slots in 1,800 s, with
  238 to 243 ms per slot. The local network's 400 ms slots give a blockhash 60 s. *Used in 5.1, 12.6.*

## 3. Architecture

### 3.1 Components

| Component | Package / artifact | Responsibility |
|---|---|---|
| **Stint program** | `programs/stint` (Anchor) | Holds each session's escrow; pays by elapsed time; refunds the remainder |
| **Program client** | `@lxfoundry/stint-program-client` (generated by Codama) | Typed instructions and account decoders for `@solana/kit` |
| **`elapsed` scheme** | `@lxfoundry/stint-x402` | The x402 mechanism for client, resource server and facilitator: offers, payloads, verification, settlement |
| **Facilitator** | `apps/facilitator` and a Docker Compose stack (with Kora) | `/verify`, `/settle`, `/supported` for `elapsed`; the buyer's sponsored close; the sweeper |
| **Gate** | `@lxfoundry/stint-gate` (middleware) and `apps/gate-proxy` (Docker image) | Sessions endpoints, connection authentication, end-of-session enforcement, resource adapters |
| **Session client** | `@lxfoundry/stint-client` | The buyer-side runtime, its tool definitions and the `stint` CLI |
| **MCP server** | `@lxfoundry/stint-mcp` | The session tools over MCP |
| **Conformance suite** | `conformance/` | End-to-end scenarios against any gate, facilitator or client |
| **End-to-end harness** | `e2e/` | Starts the whole stack, on a local network or against devnet, and runs the conformance scenarios with control over the chain and the services (section 12.2) |
| **Example resource** | `examples/solana-stream` | A WebSocket stream of Solana account changes |
| **Example agent** | `examples/agent` | An LLM agent that uses a session for a task |

### 3.2 Flow

```mermaid
sequenceDiagram
  participant A as Agent (session client)
  participant G as Gate (seller)
  participant F as Facilitator (+ Kora)
  participant P as Stint program
  participant R as Resource
  A->>G: POST /sessions?seconds=300
  G-->>A: 402 (elapsed offer)
  A->>G: POST /sessions?seconds=300 + PAYMENT-SIGNATURE (open)
  G->>F: /verify, /settle (open)
  F->>P: open (deposit into the session vault)
  G-->>A: 201 {session, paidUntil, wsUrl}
  A->>G: WebSocket connect + connect token
  G->>R: forward (signed assertion)
  R-->>A: data (through the gate)
  A->>G: POST /sessions/:id/close + close token
  G->>F: /settle (close, signed by the receiver authorizer)
  F->>P: close (pay owed, refund the rest)
  G-->>A: 200 {paid, refunded}
```

### 3.3 Repository layout

```
programs/stint/                  on-chain program (Anchor)
packages/program-client/         generated client (Codama, @solana/kit)
packages/subscriptions-client/   generated client of the Subscriptions & Allowances program (Codama, from its vendored IDL)
packages/x402/                   the elapsed scheme mechanism
packages/gate/                   gate middleware and core
packages/client/                 session runtime, tools, CLI
packages/mcp/                    MCP server
apps/facilitator/                facilitator service, Compose stack with Kora
apps/gate-proxy/                 gate proxy image
examples/solana-stream/          example resource
examples/agent/                  example agent
examples/seller/                 example seller deployment: Kora, facilitator and stream in one process
examples/claude-demo/            example MCP server that shows a session in Claude Desktop
examples/claude-demo-allowance/  the same, with the session funded by an owner's allowance
conformance/                     conformance suite: the scenario library and its CLI
e2e/                             end-to-end harness: targets, fixtures, report
docs/specs/                      specifications
```

### 3.4 Network and token

Devnet first. USDC on devnet is mint `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` (SPL Token, 6
decimals). Only classic SPL Token mints are supported; Token-2022 is out of scope.

### 3.5 Toolchain

| Area | Choice |
|---|---|
| Program | Rust and Anchor; events emitted with `emit_cpi!` |
| Program client | Generated by Codama, for `@solana/kit` |
| Off-chain code | TypeScript on Node.js (an LTS release), in one workspace |
| Tests | LiteSVM for the program; a TypeScript test runner for packages; Surfpool as the local network, embedded in the end-to-end harness (section 12.2) |
| Facilitator stack | Docker Compose, with Kora |
| Kora in tests | The `kora` binary, run as a process by the harness, so every service shares the host's network |
| Transactions | Version 0 transactions, without address lookup tables (section 14) |
| Local start | One command starts the whole stack locally: Surfpool, the facilitator with Kora, the gate, the example resource. The same command can use devnet in place of Surfpool |
| Platform | Linux x86-64 or macOS. On Windows, WSL 2: the Solana and Anchor toolchains require it (T1), and the embedded Surfpool has no Windows build (T2) |
| Continuous integration | The local end-to-end target runs on every push and pull request; the devnet target runs on demand only |

Exact versions, the package manager, the test runner and the build, test and run commands are
pinned by the implementation plan.

## 4. The Stint program

One program instance serves every seller and buyer. There is no global configuration and no seller
registry: each session records its own terms.

### 4.1 Accounts

**Session**: a PDA at seeds `["session", authority, seed]`, where `seed` is a `u64` (little-endian
bytes) chosen at random by the client. 274 bytes. Only the Stint program can change its data
(S1) or sign for it (S3), which is what makes the program, and nobody else, the escrow's keeper. An
address is unique only while its account exists: after a close, the same `(authority, seed)` could
open again (S12), so clients draw a fresh random seed for every session. For the same reason, what
off-chain components keep about a session ends when a close ends it: the facilitator's record
of the API key it opened through, and the gate's timers, subscription and connections. An open at
a reused address starts with new records. The facilitator's settlement records (section 5.5) are
the exception: they are kept per transaction, not per session, and follow their own expiry, which
can outlast the session.

| Field | Type | Meaning |
|---|---|---|
| `version` | `u8` | Layout version |
| `bump` | `u8` | PDA bump |
| `authority` | `Pubkey` | The buyer's controlling key |
| `seed` | `u64` | PDA seed |
| `mint` | `Pubkey` | The payment token |
| `receiver` | `Pubkey` | The seller's wallet (`payTo`). Payouts go to its associated token account, `receiver_token` |
| `receiver_authorizer` | `Pubkey` | The seller's hot key |
| `refund_owner` | `Pubkey` | The wallet whose associated token account, `refund_to`, receives the remainder |
| `rent_payer` | `Pubkey` | The account the rent returns to |
| `rate` | `u64` | Token base units per second |
| `min_seconds` | `u32` | Minimum charged duration |
| `max_seconds` | `u32` | Maximum paid duration |
| `started_at` | `i64` | Unix time at open (`Clock::unix_timestamp`) |
| `deposited` | `u64` | Total credited deposits |
| `claimed` | `u64` | Total paid to the receiver so far, for the session's time |
| `ended_at` | `i64` | The chain's clock at the close that ended the session; 0 while it runs |
| `receiver_waiting` | `u64` | What the receiver is still owed since the end (section 4.3) |
| `closed_claim_seconds` | `u32` | Seconds after `ended_at` from which a share owed to a closed account can go to the other party |
| `frozen_claim_seconds` | `u32` | The same, for a frozen account |

The last two are copied at open from constants of the program, `CLOSED_CLAIM_SECONDS` (2,592,000: 30
days) and `FROZEN_CLAIM_SECONDS` (31,536,000: 365 days). Changing a constant takes an upgrade, and
applies to the sessions opened afterwards: a deadline already given is never shortened.

**A session runs, then has ended.** It runs while its account exists and `ended_at` is 0. It has
ended once a close has set `ended_at`, or once its account is gone. An ended session's account is
there only while a share waits in the vault (section 4.3), and for every off-chain component that
session is over, as if the account were gone: the gate, the facilitator and the client answer and act
alike in both cases. Only a claim, and what looks for one, reads it.

**Vault**: the associated token account of the session address for `mint` (S7). It holds the
escrowed tokens; anyone can read its balance. Its `owner` is the session PDA, so only the Stint
program can move the tokens out (S3, S4).

Both accounts hold rent deposits fronted by the rent payer (S11). They are closed by the instruction
that empties the vault, the close in the usual case, and their lamports return to `rent_payer` (S12).

**Account checks, in every instruction.** The caller supplies every account (S2), so:
- `vault` MUST be exactly the associated token account of `session` for `mint`. A token account
  merely owned by the session is rejected, since anyone can create one (S6).
- `receiver_token` and `refund_to` MUST be the associated token accounts, for `mint`, of the
  stored `receiver` and `refund_owner`.
  - The session stores the wallets rather than the token-account addresses because a closed
    account keeps nothing (S12), and recreating an associated token account requires its wallet
    (S7).
  - Their addresses and owners are therefore always known, and anyone can recreate one that was
    closed.
- `rent_payer` MUST equal the stored value.

A mismatch fails with `AccountMismatch`.

### 4.2 Time and amounts

All arithmetic uses checked integers with 128-bit intermediates.

```
covered    = floor(deposited / rate)                  seconds the deposit buys
paid_until = started_at + covered
end        = min(now, paid_until)
elapsed    = max(0, end - started_at)
earned     = min(deposited, rate × elapsed)           what claim may pay out
charged    = max(min_seconds, elapsed)                at close; elapsed alone if the close waives the minimum
due        = min(deposited, rate × charged)           at close: the session's total charge
owed       = max(claimed, due) - claimed              at close: what is still to be paid to the receiver
refund     = vault.amount - owed                      at close
```

`owed` excludes what earlier claims already paid, so it is exactly the receiver's share of the vault at
the close, and `refund` is the buyer's. The close fixes both: whether a share is paid at once or waits
(section 4.3), no later moment changes it. `refund` includes the rounding remainder (`deposited mod rate`) and any tokens that reached the
vault without being credited.

`claim` never pays the minimum: it pays `earned - claimed`. Both are running totals since
`started_at`: `earned` is everything earned so far, `claimed` everything already paid out, so each
claim pays only what was earned since the last one. So `claimed ≤ earned ≤ due` at every close,
including one that waives the minimum.

`earned` only grows while the chain's clock does. The runtime keeps that clock from moving
backwards, but test harnesses can set it to any value (S15). The `max(claimed, …)` in `owed`, and a
claim that pays nothing when `earned ≤ claimed`, keep the maths safe either way.

`now` is `Clock::unix_timestamp`. The chain's clock is authoritative for every amount. It can
differ from a wall clock (S15), so off-chain components use their own clocks only to decide when to
act (section 7.3).

### 4.3 Instructions

The program never transfers the buyer's tokens in `open` or `top_up`. The transaction funds the
vault with an earlier instruction (a token transfer, or an allowance pull: section 10), and the
program credits what the vault received. A transaction is atomic (S13), so the funding and the
instruction that credits it succeed or fail together.

**`open(seed: u64, rate: u64, min_seconds: u32, max_seconds: u32)`**

- **Signers:** `authority`, `rent_payer`.
- **Accounts:**
  - `session` (initialized here, its rent deposit funded by `rent_payer`: S11);
  - `vault` (must exist; the associated token account of `session` for `mint`);
  - `mint`;
  - `receiver` (the seller's wallet);
  - `receiver_authorizer`;
  - `refund_owner` (the wallet the funding comes from);
  - token and system programs.
- **Checks:**
  - no session exists at the address. `session` is created with `init`, never `init_if_needed`, so
    an open at the address of a live session, or of one that has ended while a share waits, fails and
    leaves it untouched (S12): a seed already
    in use costs the client a retry with a fresh one, never a reset of that session's `claimed` or
    `deposited`;
  - `rate > 0`;
  - `0 < min_seconds ≤ max_seconds`;
  - `receiver` and `refund_owner` are not the session itself. Otherwise a payout account would be
    the vault (S7), a payout to it would move nothing (S9), and the vault could never be emptied
    and closed (S12);
  - `vault.amount ≥ rate × min_seconds`;
  - `vault.amount ≤ rate × max_seconds`;
  - the account checks of section 4.1.
- **Effects:**
  - stores the terms and accounts, and the two claim periods (section 4.1);
  - `started_at = now`;
  - `deposited = vault.amount`, `claimed = 0`, `ended_at = 0`, `receiver_waiting = 0`.
- Emits `Opened`.

**`top_up()`**

- **Signer:** `authority`.
- **Accounts:** `session`, `vault`.
- **Checks:**
  - the account checks of section 4.1;
  - `ended_at` is 0, else `SessionEnded`;
  - `now < paid_until`: a session that has run out cannot be extended, so a buyer never pays for
    a gap;
  - `vault.amount + claimed > deposited`: tokens have arrived since the last credit;
  - `vault.amount + claimed ≤ rate × max_seconds`.
- **Effects:** `deposited = vault.amount + claimed`. Only claims take tokens out of a running
  session's vault, so this adds exactly the newly arrived amount, `vault.amount - (deposited -
  claimed)`.
- Emits `ToppedUp`.

**`claim()`**

- **Signer:** none required. Anyone may call it.
- **Accounts:** `session`, `vault`, `receiver_token`, `refund_to`, `rent_payer`, token program.
- **Checks:** the account checks of section 4.1.
- **Effects, while the session runs:** when `earned(now) > claimed`, transfers `earned(now) - claimed`
  to `receiver_token` and sets `claimed = earned(now)`. It fails if that account cannot receive
  tokens. Emits `Claimed` when it transfers something; a claim that finds nothing newly earned
  succeeds and emits nothing.
- **Effects, once the session has ended:** pays what waits and can now be paid, by the rules of
  "Who is paid" below, and, if that empties the vault, closes the vault and the session and returns
  their lamports to `rent_payer`. Emits `Claimed`. If it can neither pay anything nor close the
  accounts, it fails with `NothingToClaim`, so that a simulation says so before a fee is paid.

**`close(kind: CloseKind)`**

- **Signer:** `closer`.
- **Accounts:** `closer`, `session`, `vault`, `receiver_token`, `refund_to`, `rent_payer`, token
  program.
- **Kinds:**

  | `kind` | Who may sign as `closer` | Charged | Extra check |
  |---|---|---|---|
  | `Standard` | Before `paid_until`: `authority`, `receiver_authorizer` or `refund_owner`. From `paid_until` on: anyone | `max(min_seconds, elapsed)` | None |
  | `AtExpiry` | Anyone | `elapsed` (equal to `covered`) | `now ≥ paid_until`, else `NotExpired` |
  | `WaiveMinimum` | `receiver_authorizer` only | `elapsed` | None |

  `AtExpiry` is how the gate and the sweeper close at the end. A top-up that lands first moves
  `paid_until`, so the close fails instead of ending an extended session. A gate whose clock runs
  ahead of the chain's simply retries.

  `WaiveMinimum` is how the gate closes when its resource fails (section 7.3), and how a resource
  ends a session through the gate (section 7.7). Only the receiver authorizer, which acts for the
  receiver, may give up the minimum, before or after `paid_until`; any other closer fails with
  `Unauthorized`.
- **Checks:** the account checks of section 4.1, and `ended_at` is 0, else `SessionEnded`.
- **Effects:**
  1. ends the session: `ended_at = now`, and `receiver_waiting = owed`. The charge stops here,
     whatever happens to the payouts;
  2. pays what can be paid, by the rules of "Who is paid" below. What cannot be paid **waits** in the
     vault;
  3. if the vault is empty, closes the vault and the session, returning their lamports to
     `rent_payer`. Otherwise both stay until a claim empties the vault.
- Emits `Closed`, once per session.

**Who is paid.** Payout accounts belong to other parties, who can empty and close them at any time
(S12), and the mint's freeze authority can freeze them or the vault (S10). One failed transfer would
fail the whole instruction (S13). So `close`, and `claim` on an ended session, read the state of every
account first, and never try a transfer that would fail:
- an account is **closed** when **the System program owns it**, whatever its lamports (S12). A
  balance check would not do: anyone can send lamports to the address, and so change the answer. The
  address can only ever hold an SPL Token account or a System-owned one (S3, S7), so this check is
  complete;
- it is **frozen** when its SPL Token state says so (S10), and **usable** otherwise.

The vault holds two shares: the receiver's, `receiver_waiting`, and the buyer's, which is the rest,
`vault.amount - receiver_waiting`. Tokens sent to the vault after the end are therefore part of the
buyer's share.

| Share | Its owner's account is usable | Closed | Frozen |
|---|---|---|---|
| The receiver's | Paid to `receiver_token` | From `ended_at + closed_claim_seconds`, paid to `refund_to` if that is usable; waits otherwise | From `ended_at + frozen_claim_seconds`, the same |
| The buyer's, when the session ended before `paid_until` | Paid to `refund_to` | From `ended_at + closed_claim_seconds`, paid to `receiver_token` if that is usable; waits otherwise | From `ended_at + frozen_claim_seconds`, the same |
| The buyer's, when it ended at or after `paid_until` | Paid to `refund_to` | Paid to `receiver_token` at once if that is usable; waits otherwise | As for closed |

- If the vault is frozen, both shares wait. **The deadlines run all the same:** once the vault is thawed, a
  share past its deadline can go to the other party. A usable account has no deadline, so an owner whose
  account is closed should create it again before the deadline, which needs neither a claim nor a thaw.
- A transfer of zero is skipped, so a party that is owed nothing needs no account.
- **Each party is paid on its own:** one whose account is usable is paid at once, whatever the state of
  the other's.
- **A deadline only adds a second destination.** After it, a share still goes to its owner if its account
  is usable when the claim runs. The owner of a closed account can recreate it at any time (S7), so it
  has 30 days; a freeze is not in its owner's hands, so it has a year. Without a deadline, a party that
  never comes back would lock the rent for ever.
- **The third row is immediate** because nothing unused is left at `paid_until`: the deposit has been
  charged in full, and the buyer's share is only the rounding remainder plus tokens sent to the vault by
  mistake, both zero when only exact payments (multiples of the rate, as the facilitator requires)
  reached the vault. Without it, a buyer could close its refund account, send one base unit to the
  vault, and lock the rent of a session that ran to its end.
- **A close recreates no account.** Anyone can, before a claim (S7). Whoever closes a recreated account
  keeps its deposit (S12), which is why the facilitator never does (section 5.3).

**The state that counts is the one when the claim runs.** An account can change state while its
owner's share waits:
- **From frozen to closed.** The owner of a frozen account can close it when it is empty, and create it
  again: the new one is not frozen (S12). While it is closed, the shorter deadline applies. Closing
  takes the signature of the account's close authority, or of its owner if it has none, so the other
  party cannot bring its own deadline forward, unless the owner had made it the close authority.
- **From closed to frozen.** Only the mint's freeze authority can freeze, so a party cannot trade the
  shorter deadline for the longer one to keep the rent locked.

**An owner that replaces its frozen account MUST close it, create it and claim in one transaction.**
With the account closed in one transaction and created in the next, a claim that lands in between
finds it closed, and past 30 days pays the share to the other party.

In Anchor, `receiver_token` and `refund_to` are therefore declared as mutable unchecked accounts
with an `address` constraint on the derived associated token account, not as typed token accounts.
A closed account arrives as a System-owned account with no data (S12), which a typed token account
would reject.

### 4.4 Events

Events are emitted with Anchor's `emit_cpi!`, so they can be read from the transaction's inner
instructions even when its logs are truncated. The gate reads `Closed` to report what was paid,
refunded and left waiting.

| Event | Fields |
|---|---|
| `Opened` | `session`, `authority`, `rate`, `min_seconds`, `max_seconds`, `deposited`, `started_at`, `paid_until` |
| `ToppedUp` | `session`, `added`, `deposited`, `paid_until` |
| `Claimed` | `session`, `amount` (the receiver's share, paid to the receiver), `claimed`; and, for a session that has ended: `refunded` (the buyer's share, paid to the buyer), `redirected` (the buyer's share, paid to the receiver), `returned` (the receiver's share, paid to the buyer), `finished` (nothing waits any more: the accounts are closed) |
| `Closed` | `session`, `kind`, `claimed` (paid by earlier claims), `owed` (what the close charges beyond them: paid by it, except for `receiver_waiting`), `refunded`, `redirected`, `closed_by`, `paid_until` (as computed at the close), `at` (the chain's clock at the close: `Clock::unix_timestamp`), `receiver_waiting` and `refund_waiting` (what waits in the vault; both 0 in the usual case), `waits_until` (`at + closed_claim_seconds`, the shortest deadline: until then, whatever happens to an account, a share that waits is only ever paid to its owner; the exception is the buyer's share of a session that ended at or after `paid_until`, which has no deadline) |

### 4.5 Errors

`InvalidTerms`, `DepositTooSmall`, `DepositTooLarge`, `SessionExpired`, `NotExpired`,
`NothingToTopUp`, `Unauthorized`, `MintMismatch`, `AccountMismatch`, `MathOverflow`,
`SessionEnded`, `NothingToClaim`.

### 4.6 Trust properties and limits

- **The program cannot know the seller's offer.** Terms are proposed by the buyer and stored
  as signed. The program accepts any mint, and anyone can create one (S5), so the mint is one of
  those terms. The facilitator (before settling) and the gate (before serving) check that a
  session's terms, mint included, match the offer. A session with other terms is never served.
  Its buyer can close it through the facilitator's sponsored close or on-chain (section 5.3).
- **`refund_owner` is supplied by the client.** The session client always sets it to the owner of
  the account the funds came from. When the vault is funded through an allowance (section 10), the authority
  key is the allowance's delegate. If it is compromised, it can pull up to the period's cap to any
  destination, not only point refunds elsewhere. The cap and the delegation's expiry bound that
  exposure.
  - Before `paid_until`, `refund_owner` may close the session too (section 4.3). The receiver is paid what any
    `Standard` close pays, and the remainder goes to `refund_owner`. With an allowance, that lets the owner stop its
    agent's session.
  - The program does not check `refund_owner` against the funding source. A session opened directly on-chain can
    therefore name any wallet, which may then close it early. Only the opener is affected, since it chose that wallet.
- **Frozen accounts.** USDC's mint has a freeze authority (S10). A freeze never keeps a session
  running, and never delays the party it does not concern (section 4.3):
  - if it freezes `receiver_token` or `refund_to`, the share owed to that account waits for the thaw,
    and after a year the other party can claim it. Neither party can cause a freeze, so neither gains a
    lever;
  - if it freezes the vault itself, both shares and the rent wait for the thaw, however long it takes,
    while the deadlines run (section 4.3): SPL Token refuses to move or burn the tokens of a frozen account, and to close an account that holds
    some. The same goes for a session whose two payout accounts stay frozen.
- **A seller gains a refund that its buyer abandons.** A seller that sees that the buyer's refund
  account is closed can end the session at once, and claim the refund 30 days later if the buyer has
  not. Until then the buyer can prevent it: anyone can recreate the account, at any time and even while
  the vault is frozen, and a usable account has no deadline. Afterwards it is soon too late, since the
  facilitator claims once a day (section 6.4). This is why the gate, the facilitator and the client
  say, after a close, what waits and until when (section 5.5).
- **A party can lock the facilitator's rent for 30 days,** by closing its own token account before its
  sessions end. After that, the other party has a reason to claim, and the facilitator has one whatever
  the amount (section 6.4).
- **Upgrades:** the program is upgradeable on devnet, built verifiably. Before any mainnet
  deployment, its upgrade authority MUST move to a multisig or be revoked.

## 5. The `elapsed` x402 scheme

### 5.1 The offer (`PaymentRequirements`)

Standard x402 v2 fields, with the scheme's terms in `extra`.

```json
{
  "scheme": "elapsed",
  "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  "amount": "150000",
  "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  "payTo": "<receiver wallet>",
  "maxTimeoutSeconds": 60,
  "extra": {
    "paymentFlow": "escrow",
    "action": "open",
    "programId": "<stint program>",
    "rate": "500",
    "seconds": 300,
    "minSeconds": 60,
    "maxSeconds": 3600,
    "receiverAuthorizer": "<gate hot key>",
    "feePayer": "<fee payer>",
    "rentPayer": "<rent payer>",
    "closeUrl": "https://facilitator.example/close",
    "recentBlockhash": "<blockhash>",
    "lastValidBlockHeight": "<height>",
    "idleCloseSeconds": 60,
    "closeOnOutage": true
  }
}
```

| Field | Meaning |
|---|---|
| `amount` | **The exact deposit** for this entry: `rate × extra.seconds`, in base units |
| `payTo` | **The final payment recipient.** The deposit goes into the session's escrow first; `payTo`'s associated token account for `asset` receives only what `close` or `claim` pays out. Tokens can be received only into an existing token account (S4), so it MUST exist, and not be frozen, when the session opens: the facilitator checks this, since the program does not |
| `extra.paymentFlow` | `"escrow"`: the deposit is committed before the resource runs, and a second settlement records the final charge. In `elapsed`, that second settlement happens at close, on a later request (section 5.5) |
| `extra.action` | `"open"`, or `"topUp"` with `extra.session` set to the session address. `"close"` appears only in the requirements the gate sends with a close (section 5.5), never in an offer |
| `extra.rate`, `seconds`, `minSeconds`, `maxSeconds` | The session's terms |
| `extra.receiverAuthorizer` | The gate's hot key for this resource, stored in the session |
| `extra.feePayer`, `extra.rentPayer`, `extra.closeUrl` | Published by the facilitator in `/supported`. Servers MUST copy them from there and MUST NOT hard-code them. `closeUrl` is the facilitator's sponsored close for buyers (section 6.1) |
| `extra.recentBlockhash`, `extra.lastValidBlockHeight` | Advisory: they let a client without access to a Solana node build its transaction. `maxTimeoutSeconds` MUST NOT exceed the time the blockhash still has left when the offer is issued |
| `extra.idleCloseSeconds`, `extra.closeOnOutage` | The gate's buyer-protecting policies (section 7.5) |

**Number encoding.** `u64` values (`amount`, `rate`, `lastValidBlockHeight`) are decimal strings.
`u32` values (`seconds`, `minSeconds`, `maxSeconds`, `idleCloseSeconds`) are JSON numbers.

**Decimals.** `TransferChecked` needs the mint's decimals, which are stored in the mint account
(S4). Clients take them from their asset
allowlist, which records each allowed mint with its decimals, so no node access is needed.

Network identifiers: devnet `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`, mainnet
`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`.

### 5.2 Durations

- A request MAY carry `seconds` (open and top-up).
- Without it, the 402 lists **one `accepts` entry per duration** in the seller's configured menu
  (by default, `minSeconds` alone). For a top-up, only the durations that still fit are listed.
- With it, the 402 lists exactly that duration.
- Valid durations:
  - for an open, `minSeconds`…`maxSeconds`;
  - for a top-up, 1…(`maxSeconds` − ⌈`deposited` ÷ `rate`⌉), the most that keeps
    `deposited + rate × seconds` within `rate × maxSeconds` (§5.4); `minSeconds` does not apply.
- A duration outside these bounds is refused with `400 invalid_duration`, with the bounds stated
  in the body. A top-up request that carries its payment is the exception: the gate leaves the fit
  to the deposit to the facilitator (section 7.1).
- **A client cannot deposit more than the `amount` of the entry it accepts.** To pay more it asks
  for a longer duration, picks a longer entry, or tops up.

### 5.3 Actions and payloads

| Action | Initiated by | x402 handshake | Payload `type` | Transaction signed by the client |
|---|---|---|---|---|
| Open | Client | 402, then retry with `PAYMENT-SIGNATURE` | `open` | Yes |
| Top up | Client | 402, then retry with `PAYMENT-SIGNATURE` | `topUp` | Yes |
| Close | Gate: on the client's authenticated request, at expiry, after idling, on a resource outage, or on an admin command (section 7.3) | None: it is not a payment | `close` | No: signed by the receiver authorizer |
| Sponsored close | Client, when the gate cannot close: sent to `extra.closeUrl` | None | `close` | Yes: signed by the authority |
| Unilateral close | Client, submitted on-chain directly, paying its own fee | None | — | Yes: signed and paid by the authority |

**Client payload** (`PAYMENT-SIGNATURE`, base64 JSON):

```json
{
  "x402Version": 2,
  "resource": { "url": "https://gate.example/sessions" },
  "accepted": { "...": "the chosen entry, exactly as received" },
  "payload": { "type": "open", "transaction": "<base64, partially signed>", "session": "<address>" }
}
```

- `accepted` MUST be the chosen entry exactly as received, byte for byte.
- `x402Version` MUST be 2.
- `payload.session` is informative: the facilitator derives the address itself.
- A top-up's payload is `{ "type": "topUp", "transaction": "<base64, partially signed>" }`. The session it extends is
  `accepted.extra.session`.

**Transaction layouts.** Transactions are version 0. The fee payer is the first account and is
left unsigned by the client: the facilitator pays the fees, and the client holds no SOL (S14).

| Type | Instructions, in order |
|---|---|
| `open` | [compute budget, optional] → create the vault, idempotent (S7), its rent deposit funded by `rentPayer` (S11) → **exactly one** funding instruction: a `TransferChecked` from the authority's associated token account (or one allowance pull, section 10) into the vault for exactly `amount` → `stint.open` |
| `topUp` | [compute budget, optional] → exactly one funding instruction into the vault for exactly `amount` → `stint.top_up` |
| `close` | [compute budget, optional] → `stint.close`, whose `closer` is `receiverAuthorizer` (gate), the authority (sponsored close) or the rent payer (sweeper) |

**Where the facilitator's keys may appear.** The facilitator co-signs transactions that clients
build, and its signature authorizes every instruction in which its key appears as a signer (S14).
Its keys are therefore confined:
- **the fee payer** only as the fee payer: in no instruction's accounts, and as no program;
- **the rent payer** only as:
  - the funder of the vault's idempotent creation at open;
  - `stint.open`'s `rent_payer`;
  - `stint.close`'s `rent_payer`, which receives lamports and does not sign;
  - and, in the sweeper's own transactions, the `closer` of a close and the `rent_payer` of a claim.

  It is never an authority, a token-account owner, a transfer source or any other account. The
  rent payer signs open transactions and the sweeper's closes.

**The facilitator never recreates a token account.** The creator pays the new account's deposit (S11),
but its owner gets that deposit when it closes the account (S12). A party could close its account,
have the facilitator recreate it, and pocket the deposit, over and over. A close needs no account to
exist: the share owed to a closed one waits for its owner's claim (section 4.3), which its owner, or
anyone else, pays for (section 9.8).

### 5.4 Verification (facilitator `/verify`)

`/verify` MUST be read-only: it simulates and never submits.

**A payload whose message this facilitator has recorded** (a retry: see Idempotency in section 5.5) is not verified
again: `/verify` answers from its record. A message that is only claimed, its transaction not recorded yet, has not
been submitted, so its payload is verified as any other.

**Every type:**

- **Payload:** `x402Version` is 2; `scheme`, `network` and `asset` match (the asset is a mint
  address, the only thing that identifies a token: S5); `accepted` equals the issued entry
  exactly.
- **Fee payer:** it is `feePayer`, the first account, unsigned (S14).
- **Facilitator keys:** the fee payer and the rent payer appear only where section 5.3 allows.
  The fee-payer and facilitator-key checks come before the per-type checks of the transaction
  (below), so that a transaction that breaks both is refused `payer_misuse`. For a `topUp` or a
  `close`, the checks of the session it names, which is read first, come before them.
- **Allowed programs:** compute budget, associated token account, SPL Token, Stint, and the
  allowance program (section 10).
- **Simulation** (including inner instructions):
  - the transaction succeeds;
  - the fee payer is debited only the fee;
  - the rent payer funds only the session and vault accounts;
  - for an open or a top-up, the vault receives exactly `amount` (`invalid_amount` otherwise): the token transfers into
    it, less those out of it, among the instructions the transaction executes and those its programs invoke. A pull from
    an allowance moves its tokens in an inner instruction (section 10.2).
- **Blockhash:** still valid.
- **Requirements:** compared with the requirements **issued by the resource server**, never with
  the client's echo of them.

**Per type:**

| Type | Checks |
|---|---|
| `open` | The `stint.open` terms equal `extra` (`rate`, `minSeconds`, `maxSeconds`), and `receiver_authorizer` equals `extra.receiverAuthorizer`. `receiver` is `payTo`, and its associated token account for `asset` exists and is not frozen: its share would otherwise wait, and the facilitator's rent with it (section 4.3). `refund_owner` owns the associated token account the funding comes from. `rent_payer` is `rentPayer`. The funding moves **exactly `amount`** of `asset` into the vault. The authority signed |
| `topUp` | The session is running (section 4.1) and its terms match the gate's offer. The signer is its `authority`. `paid_until` is at least 10 s away on the facilitator's clock, so the transaction lands before the end (`session_expired` otherwise). The funding moves exactly `amount` of the session's mint into its vault, from the associated token account of its stored `refund_owner`, so that a refund goes back to the account the money came from. The total stays within `maxSeconds` (`invalid_amount` otherwise, unless the simulation reports the message already processed: a top-up that landed is already in the deposit, and is answered `already_processed`). The rent payer appears nowhere: a top-up creates no account |
| `close` (from the gate, through `/settle`) | The session is running and its terms match the requirements. The `closer` is its `receiver_authorizer` |
| `close` (sponsored, through `closeUrl`) | The session is running, in an account the program owns (else `unknown_session`), and its `rent_payer` is one of this facilitator's keys (else `invalid_terms`). The `closer` is its `authority` (else `invalid_payload`), and `kind` is `Standard` or `AtExpiry` (else `invalid_terms`). The payload, `accepted` and requirements checks do not apply: the request carries only the transaction. The fee-payer, facilitator-key, program, layout, simulation and blockhash checks do, and the rent payer funds nothing |

Refusals return `isValid: false` with one of these reasons. Where x402 defines a standard reason,
it is used.

| Reason | Meaning |
|---|---|
| `invalid_x402_version` | `x402Version` is not 2 |
| `invalid_payload` | The payload or its transaction cannot be decoded, or the transaction's signers or its closer are not the expected ones |
| `invalid_payment_requirements` | `accepted` differs from the issued entry, or the scheme, network or asset differ |
| `invalid_terms` | The terms differ from the offer; for an open, the seller's token account is missing or frozen; for a sponsored close, the session is not this facilitator's to sponsor, or the close's `kind` is not allowed |
| `invalid_amount` | The funding is not exactly `amount`, or a top-up would take the session past `maxSeconds` |
| `unexpected_instruction` | An instruction outside the allowed layout |
| `payer_misuse` | The fee payer or the rent payer appears where section 5.3 forbids it |
| `blockhash_expired` | The transaction's blockhash is no longer valid |
| `session_expired` | A top-up after `paid_until`, or within 10 s of it |
| `simulation_failed` | Including an exhausted allowance |
| `unknown_session` | No such session, or it has ended (section 4.1) |
| `already_processed` | The chain has already processed this message, and the facilitator holds no record of it (section 5.5). **Not final:** the payment may have landed |

### 5.5 Settlement (facilitator `/settle`)

1. Claim the hash of the transaction's message. The claim is atomic, and succeeds only if no claim
   or record exists for that hash. If one exists, the payload is a retry and is answered as
   described under Idempotency, below.
2. Re-verify.
3. The rent payer signs (`open` only).
4. Kora signs as fee payer.
5. Complete the record (see Idempotency), then submit the transaction and wait for `confirmed`.

If step 2, 3 or 4 refuses the payload, or fails, the claim is released. So is it when the node refuses the
transaction at its first submission with an error that a node returns before it forwards a transaction (a failed
preflight, a signature that does not verify, an unhealthy node, invalid parameters): it did not take the transaction.
A node that reports it already processed has it (S16): its outcome is read by its ID. After any other failure to
submit, such as a request with no answer or another error, which a proxy can return after forwarding, the node may have
taken the transaction: the facilitator waits for its outcome as for one it submitted, keeps the record, and answers
`settlement_pending` while the outcome is unknown.

The response follows x402 v2:
- `success`, `transaction`, `network`;
- **`payer` = the session authority** (not the fee payer);
- `amount`: for `open` and `topUp`, the amount deposited; for `close`, `owed - receiver_waiting +
  redirected` from the `Closed` event, which is what this transaction paid the receiver. It leaves
  out earlier claims and what waits, which the gate's `paid` adds (below);
- `settlement_pending` is a non-final `errorReason`, accompanied by a non-empty `transaction`. The one exception needs
  a store shared by instances: an instance that finds the message claimed by another, which has not recorded its
  transaction yet, has no transaction to give, and answers with an empty one.

Servers MUST derive the payer from the signed transaction, not from the response.

**A close through `/settle`.** The gate sends:
- `paymentPayload` with `payload.type: "close"` and the close transaction, signed by its
  receiver authorizer;
- `paymentRequirements`: the gate's offer for the session's terms, with `amount: "0"` (a close
  deposits nothing), `extra.action: "close"` and `extra.session` set.

The gate takes the amounts from the `Closed` event in the confirmed transaction:
- `paid` is `claimed + owed + redirected`: what the session cost the buyer, whether the receiver has
  been paid it or it waits;
- `refunded` is `refunded`: what reached the refund account;
- `waiting` is there only when a share waits (section 4.3): `{refund, receiver, until}`, with the
  buyer's waiting share and the receiver's, in base units, as decimal strings, and `until`, the event's
  `waits_until` in Unix seconds. Until then a waiting share is only ever paid to its owner; a share
  that waits for a frozen account keeps that protection longer. The remainder of a session that ended
  at or after `paid_until` has no such protection (section 4.3).

If the event cannot be read after the retries, the close is still a success: the gate ends the
session and answers with the transaction alone, and the client reports a close without amounts.

**Payment flow.** `elapsed` declares `escrow`: open is the first settlement (the deposit), close is
the second (the final charge and the refund). Unlike a single-request escrow flow, the second
settlement happens on a later request, or after expiry. So the gate drives both settlements itself
rather than through a per-request middleware flow.

**Idempotency.** A message is processed at most once (S16), so a retried settlement can never pay
twice. The facilitator recognises a retry from its own records:
- **What it records.** A record starts as the claim of step 1, made before anything is verified,
  so two identical payloads can never both proceed. Before submission it is completed with the
  signed transaction, its ID (the fee payer's signature), the requirements and API key it came
  with, and, once known, its outcome. All of the facilitator's instances share these records, in
  a store that survives restarts (section 6.5).
- **How a retry is answered.** A payload whose message is claimed or recorded, and that comes with
  the same API key and the same requirements, is a retry. "The same requirements" leaves out the
  advisory fields that a fresh offer changes: `maxTimeoutSeconds`, `extra.recentBlockhash` and
  `extra.lastValidBlockHeight`. Every field the transaction is checked against must match. Once its
  transaction is recorded, a retry is answered from that record: nothing is verified, signed or
  submitted again, since the message is the one being, or already, settled. A message that is only
  claimed, its transaction not recorded yet, has not been submitted: `/verify` verifies its payload
  as any other, and a `/settle` of it is a duplicate in flight (below).
  - `/verify` reports it valid while its settlement is pending or has succeeded. Otherwise it
    reports the recorded failure: `blockhash_expired` for a transaction that never landed, and
    `simulation_failed` for one that landed with an error.
  - `/settle` reports the recorded outcome, or `settlement_pending` while there is none yet. A
    duplicate that reaches the instance settling its message, while that settlement runs, waits for
    it and gets its answer. If the transaction was submitted but its outcome is not known, it first
    looks the transaction up by its ID, in the node's transaction history as well as its recent
    statuses, since a record outlives them. If the transaction has not landed and its blockhash is
    still valid, it submits the recorded transaction again, which S16 makes safe.
- **A repeated submission.** Submitting the recorded transaction again either returns the same
  ID, since the bytes are identical, or is refused with `AlreadyProcessed` because the first
  submission has landed (S16). Either way, the facilitator then reads the outcome by that ID.
- **Already processed, with no record.** The chain can report a message as already processed
  (`AlreadyProcessed`, in simulation) for which the facilitator holds no record,
  for example after a store failure. The payload is then not refused: it is answered with
  `already_processed`, a non-final reason (section 5.4). The payment may have landed, so the gate
  and the client watch the chain (sections 7.1 and 9.3).
- **How long.** A record is kept until the node reports its transaction's blockhash as no longer
  valid, at the commitment the facilitator verifies at, plus a margin. It is never dropped after a
  fixed time: dropping it early cannot pay twice (S16), but it reopens the case of a retry with no
  record.
  After that the payload is verified as new and fails (`blockhash_expired`), so a landed
  transaction cannot be presented as a payment again.
- **Other requirements or another API key.** A payload that matches a record but comes with other
  requirements (beyond the advisory fields above) or another API key is refused
  (`invalid_payment_requirements`). Its transaction belongs to another settlement,
  which may still be in flight.

### 5.6 Optional `exact` fallback

There is no x402 rule that makes clients skip a scheme they don't know. A seller MAY therefore add
a plain `exact` entry to the same `accepts` list:
- a fixed pass for a fixed duration, with `paymentFlow: "upfront"` and no refund;
- the difference stated in `resource.description`.

The gate does not build this fallback yet.

## 6. The facilitator

### 6.1 Interface

Standard x402 facilitator endpoints, for resource servers, with an API key:

| Endpoint | Behaviour |
|---|---|
| `/verify` | As section 5.4 |
| `/settle` | As section 5.5 |
| `/supported` | Lists, in `kinds`, `{x402Version: 2, scheme: "elapsed", network, extra: {feePayer, rentPayer, programId, closeUrl}}` |

One endpoint for buyers, without an API key:

| Endpoint | Behaviour |
|---|---|
| `GET /close` (the `closeUrl`) | What a client needs to build a close without access to a Solana node: `{feePayer, recentBlockhash, lastValidBlockHeight, blockHeight, programId}`, read at most a few seconds before the request (see below), with `lastValidBlockHeight` and `blockHeight` as decimal strings. `blockHeight` is read at `confirmed`, and also tells a client without node access when one of its own transactions can no longer land (section 9.3). With `?session=<address>`, also `session`: the session's `address` and its stored fields (section 4.1) other than `version`, `bump` and those that only an ended session uses, with `u64` values as decimal strings, `u32` values as numbers and `startedAt` in Unix seconds; or `404 {error: "unknown_session"}` if no session is running at that address (none was opened there, or it has ended: section 4.1) |
| `POST /close` (the `closeUrl`) | The **sponsored close**. Body: `{transaction}`, a `close` transaction signed by the session's authority. Accepted only for sessions whose `rent_payer` is one of this facilitator's keys. Verified as in section 5.4 (sponsored row) and submitted as in section 5.5, steps 4 and 5, without a settlement record: once a close of the session has landed, the session has ended, so the same close sent again is refused at verification (`unknown_session`), which the client reads as a closed session (section 9.3). Returns `200 {success: true, transaction, paid, refunded, waiting?}`, with the amounts of section 5.5, as for the gate, or `200 {success: true, transaction}` when the close is confirmed but its `Closed` event cannot be read. A refusal or a failure is `200 {success: false, errorReason, errorMessage, transaction}`, with a reason of section 5.4 or 5.5, and `errorMessage` when there is one; `transaction` is empty when the close was refused before it was submitted, and otherwise carries its signature, also when the node rejected it (`simulation_failed`) or when it may still land (`settlement_pending`). While a sponsored close of a session is being settled, another sponsored close of the same session that passes verification is not submitted: it gets that close's answer. A body that is not JSON is `400 {error: "invalid_json"}` |

Both are rate-limited per session and per client address. `GET` serves a blockhash cached for a few
seconds, so unauthenticated requests do not each reach the node.

Together they let a buyer that holds no SOL, and has no node access, leave a session when the
seller's gate is unreachable.

### 6.2 Kora

Kora runs beside the facilitator and is reachable only by it, with an API key.

- **Policy:**
  - allowed programs as in section 5.4, plus the System program, which account creation invokes.
    Kora applies its program allowlist and its fee-payer policy to the inner instructions of the
    simulated transaction as well, so every program reached through a call from another program
    must be listed (to be confirmed at run time: section 14);
  - the fee payer may not transfer SOL or tokens, create accounts, or act on token accounts:
    its signature would otherwise authorize any of these in a client-built transaction (S14);
  - a cap on lamports per transaction.
- **Lighthouse assertions off.** The facilitator has Kora sign without sending, then submits the
  transaction itself (section 5.5). With Lighthouse on, Kora would add an instruction, which
  changes the message and invalidates the client's signature (T8).
- **Pricing:** `free` (fees sponsored).
- **Several signers** MAY be configured to spread fee-payer write locks.

### 6.3 Keys and costs

| Cost | Who pays | Amount | Recovered |
|---|---|---|---|
| Transaction fees | The fee payer (Kora) | 5,000 lamports per signature. A typical session costs about 3 transactions | No (sponsored) |
| Rent for the session and vault accounts (S11) | The rent payer | `(128 + size) × lamports_per_byte` per account, read from the chain | Yes, at close, or at the claim that empties the vault when a share had to wait (S12, section 6.4) |

The rent payer MAY be a pool of keys: each session records its own `rent_payer`. Keys are loaded
from the environment or a mounted volume.

### 6.4 The sweeper

The sweeper does two things, on two intervals: it closes the sessions that nobody closed, and it
recovers the rent of those that ended while a share waited.

**Closes.** It periodically lists the running sessions whose `rent_payer` is one of this facilitator's
keys (a filter on `ended_at = 0` leaves the ended ones out of the answer), and closes those whose
`paid_until` has passed with `close(AtExpiry)`, the rent payer signing as `closer`:
- the receiver is paid;
- the buyer gets any residual, or the receiver does if the buyer's refund account is closed or frozen
  (section 4.3);
- the rent returns to the facilitator.

A closed or frozen token account makes no close fail: the share it concerns waits (section 4.3). The
session has ended, and the sweeper does not close it again. A close that fails for another reason, such
as a node that does not answer, is tried again at the next interval.

It runs on one elected instance, or on all of them tolerating duplicates: a second close finds the
session over and is skipped.

**Rent.** A share can be worth less than the fee of the claim that pays it. Neither party then has a
reason to claim, and the rent would stay locked. The facilitator has one whatever the amount: a claim
costs it one signature fee, 5,000 lamports, and the one that empties the vault returns the rent of both
accounts. So once a day by default, the sweeper lists the ended sessions that name its rent payer, reads
the vault and the two payout accounts of each, and sends a `claim` **when, and only when, that claim
would close the accounts**:

| Situation | Who can end it | What the facilitator does |
|---|---|---|
| The account was thawed or recreated | Either party, or the facilitator | Claims |
| The account is past its deadline, and the other one is usable | The other party, or the facilitator | Claims |
| The account is closed or frozen, before its deadline | Its owner | Waits |
| Neither account is usable past the deadlines, and one of them is closed | Its owner, or the operator by hand: `stint claim` with that party's wallet (section 9.8) recreates the account, which frees every session it blocks | Waits |
| The vault is frozen, or both payout accounts are | Nobody, until a thaw | Waits |

The rule needs no price and no minimum amount. A claim that would pay one party and leave the accounts
open is not sent. A token that reaches the vault between the read and the claim can still cost the
facilitator one fee, as it costs its sender one: the session then stays, and the next pass looks at it
again. The program still decides who is paid, so a share waits until its deadline here too. And the
sweeper recreates no account (section 5.3). This pass serves the facilitator, not the parties: they may
be paid by it, but nothing promises when, and a party that wants its money claims it.

The fee payer is the only signer of these claims. A pass that fails as a whole, as when a node refuses the listing, runs
again an hour later.

It lists sessions through an endpoint that may differ from the facilitator's main one (`scanRpcUrl`), because
a provider's free tier can refuse the listing of a program's accounts.

### 6.5 Packaging and configuration

A Docker Compose stack: the facilitator, Kora and a configuration template.

| Setting | Meaning |
|---|---|
| `RPC_URL`, `NETWORK`, `PROGRAM_ID` | Where and what to settle. `RPC_URL` reaches a node, or a proxy that does not send a `sendTransaction` on to another backend: a node's refusal before forwarding, returned after another backend has forwarded the same transaction, would release the claim and answer as refused a payment that can still land (section 5.5) |
| Key paths | Fee-payer and rent-payer keys |
| API keys | One per resource server; REQUIRED on `/verify` and `/settle` by default |
| Limits per API key | Open sessions, rent fronted (ended sessions whose share waits included), and the session horizon: offers with a `maxSeconds` above the cap (default 86,400 s) are refused |
| Rate limits | Per API key and per authority; for `/close`, per session and per client address |
| Seller allowlist | Optional, for hosted operators |
| Sponsorship policy | Who pays fees (sponsored by default) |
| Store | Where the settlement records (section 5.5) and the record of each open's API key live: a store that survives restarts and is shared by all instances, such as Redis. An in-memory store is for tests only: a restart loses its records |

Fees are sponsored and rent is fronted, and a deposit comes back only when its account closes
(S11). An anonymous resource server could therefore make the facilitator lock rent in long
sessions it opens with itself. The API key and the limits per key bound that.

## 7. The gate

### 7.1 HTTP and WebSocket surface

| Endpoint | Purpose | Responses |
|---|---|---|
| `POST /sessions?seconds=N` | Open | `402` (offers); `201 {session, paidUntil, wsUrl}`; `202 {session, transaction}` while the settlement is pending; `503 already_processed` (the payment may have landed: below); `503 resource_unavailable {session, paid, refunded, waiting?, transaction}`, `{session, transaction}` (the close is confirmed but its `Closed` event cannot be read) or `{session, closing: true}` (the payment settled, but the resource could not start: below); `400 invalid_duration` |
| `POST /sessions/:id/top-up?seconds=N` | Top up | `402` (offers for this session; once the end timer has fired, or when the facilitator answers `session_expired`, the reason `session_expired` with offers for a new session); `200 {paidUntil}`; `202 {transaction}` while the settlement is pending; `503 already_processed` (the payment may have landed: below); `400 invalid_duration` (for a request that carries a payment, the duration is checked only against 1…`maxSeconds`, not against the deposit: a payment sent again after it landed is already in the deposit, and is answered from the facilitator's record, and the facilitator refuses a new one that does not fit with `invalid_amount`. A refused payment is answered `400` too, with the deposit's bounds, as the request for offers is, when none of the durations the request names fits the deposit, its `seconds` or else the seller's menu, which leaves nothing to offer); `404` for a session this gate does not track, and after a top-up settled when the session, read once the chain shows its transaction, is gone or holds another session (section 7.3); `503 resource_unavailable` (the resource has failed, or has ended the session, and the session is closing; or the session was restored after a restart without its resource: section 7.3); `502` after a top-up settled when the node does not show its transaction within the gate's reads (section 7.3) |
| `POST /sessions/:id/close` | Normal close, with a `close` token | `200 {paid, refunded, waiting?, transaction}`, with the amounts of section 5.5 (`waiting` is there when a token account is closed or frozen and its owner's share waits: the session has ended all the same), or `200 {transaction}` when the close is confirmed but its `Closed` event cannot be read; `202 {transaction}` while the settlement is pending (the client polls the status until `404`, for at most `closeWaitSeconds`: section 9.3); `401`; `404` |
| `GET /sessions/:id` | Status from the chain, public like the chain. Body: `session`, `paidUntil`, `startedAt`, `deposited`, `claimed`, `rate`, `minSeconds`, `maxSeconds`, a fresh `blockhash` with its `lastValidBlockHeight`, and, as estimates at the gate's session clock (section 7.3), `timeLeft`, `earned` (section 4.2), `due` (what a close then charges in total) and `refundable` (`deposited - max(claimed, due)`). `u64` values are decimal strings. The chain's clock decides the amounts (section 4.2). It works for a session the gate does not track yet. It reads the chain on every call and is not authenticated: a deployment rate-limits it like any public route | `200`; `404` for an address that holds no running session (section 4.1), or a session with other terms (section 4.6) |
| `GET /sessions/:id/ws` | WebSocket upgrade, with a `connect` token | Upgrade; `401`; `402` (the session has ended or is within the margin of its end: offers for a new session); `403`; `404`; `502` (the chain cannot be read for a session the gate does not track); `503` (the gate is stopping, or the resource has failed or has ended the session, or the session was restored after a restart without its resource: section 7.3) |
| `GET /.well-known/jwks.json` | The gate's assertion keys (section 7.7) | `200` |

- The `201`, `200` and `202` responses to open and top-up carry the `PAYMENT-RESPONSE` header.
- **`202` is specific to this scheme.** It means the facilitator answered `settlement_pending`
  (section 5.5): the transaction was submitted and is not yet confirmed. Its `PAYMENT-RESPONSE`
  has `success: false`, `errorReason: "settlement_pending"` and the submitted `transaction`.
- **After a `202` to an open,** the gate subscribes to the session address at `confirmed` until
  the transaction's own blockhash is no longer valid. It then reads the address once more, since a
  transaction that landed just before the expiry can become visible just after. If the account
  has appeared with the offer's terms, the gate proceeds as when an open settles (section 7.3).
  Otherwise the transaction never landed, and nothing was charged. A pending top-up needs nothing
  more: the gate is already subscribed to the session and sees it land.
- **When the facilitator answers `already_processed`** (section 5.4), the payment may have landed
  without a record of it. The gate answers `503`, never `402`. It watches the session address as
  after a `202`: for an open, it takes the address from the payload's `stint.open` accounts; for a
  top-up, it is already subscribed. The client treats
  the `503` as it treats any `5xx` after paying: it polls the session (section 9.3).
- **`503 resource_unavailable` to an open is final.** The payment settled and the session opened,
  but `provision()` failed, so the gate closed the session with `WaiveMinimum` before answering
  (section 7.3). The body names the `session`, and, once the close is confirmed, its `paid`,
  `refunded` and `transaction`, as a close answers. If the close has not confirmed, it holds
  `closing: true`, and the gate keeps trying while it runs. The answer carries `PAYMENT-RESPONSE`. The client
  does not poll (section 9.3).
- Every check on a WebSocket connect runs before the upgrade and fails with an HTTP status. Close
  codes (section 7.4) apply only to connections already open.
- **One gate per resource.** A gate (all of its instances), or a middleware mount, sells one
  resource and has one receiver authorizer, shared by its instances. Every session records that
  key, so a session opened for one resource is never accepted by another.
- TLS (`https`, `wss`) is REQUIRED except on localhost.

### 7.2 The session token

A short-lived JWS signed by the session's `authority` with its Ed25519 key.
- **Algorithm:** clients emit `alg: Ed25519` (RFC 9864); gates accept `Ed25519` and the older
  `EdDSA`.
- **Signing:** the signature covers the raw JWS signing input, with no message envelope added by
  the signer.

| Claim | Value |
|---|---|
| `sub` | The session address |
| `aud` | The gate's origin |
| `purpose` | `connect` or `close` |
| `iat`, `exp` | `exp` at most 120 s after `iat` |
| `jti` | A unique id |

- **Produced by:** the session client, immediately before each request that needs it. The gate
  never issues anything.
- **Required on:**
  - every WebSocket connect and reconnect (`purpose: connect`);
  - the close request (`purpose: close`).
- **Not required on:** open and top-up, which are authenticated by the signed payment transaction;
  status, which is public.
- **Carried in:** `Authorization: Bearer <token>`, or `?token=<token>` for clients that can only
  pass a URL. The gate removes it before forwarding and never logs it.
- **Gate checks:**
  1. the signature is from the session's on-chain `authority`;
  2. `aud` and `purpose` match, and `exp` has not passed (with 30 s of tolerance for clock skew
     on `iat` and `exp`);
  3. `jti` has not been seen before;
  4. the session's terms match one of the gate's offers (program, `mint` equal to the offer's
     `asset`, `receiver`, `receiver_authorizer`, rate, bounds). The mint matters: anyone can
     create a mint (S5) and the program accepts any mint, so a session opened directly on-chain
     in a token the buyer minted itself would otherwise match;
  5. `paid_until` is more than the margin away (default 2 s).

### 7.3 Session lifecycle in the gate

**From open to end.** When an open settles, the gate provisions the resource and subscribes to the
session account at `confirmed` commitment. It stays subscribed until the session ends, whether or
not a connection is live.

Everywhere in this section, a session whose account says that it has ended reads as one whose account is
gone (section 4.1): "gone" covers both.

| Trigger | Gate action | `close` kind |
|---|---|---|
| Open settled | Read the session at `confirmed`. If its account is gone, or holds a session this gate has ended (a repeated payment answered after the session closed, read from a node that still shows the account), answer `404` and do nothing more. Otherwise `provision()`; subscribe; start the idle timer and the end timer | — |
| An open settled again for a session this gate already tracks (a retried or repeated payment). With several instances, this is decided gate-wide (section 7.8) | Answer `201` with the session's current state. No `provision()`, and no timer is touched. The exception is a session in outage, whatever put it there: the retried open is answered `503 resource_unavailable`, as in the row "`provision()` fails" | — |
| A top-up settled for a session this gate tracks, the first time or again (a retried or repeated payment, answered from the facilitator's record) | Read the session at `confirmed` once the chain shows the settlement's transaction, from a node at or past its slot, asking again for a few reads while it does not. The end comes from that read, never from the deposit read before the payment plus the amount, which already holds a payment settled again. The end timer moves only if that end is later than the one the gate knows, and the `200` answers the later of the two. If the account is gone, or holds another session, answer `404`, and nothing more: the session ends as it would have without the top-up. If the node still does not show the transaction after those reads, answer `502`, which a client treats as any `5xx` after paying (section 9.3): the subscription, or the end timer's re-read, finds the later end | — |
| `provision()` fails | A resource outage. The session is tracked all the same, without the idle timer, and enters outage (the row "A session in outage"), whatever `closeOnOutage` says, since nothing was served: close. The open is answered `503 resource_unavailable` once that close has confirmed, with its amounts, or failed, with `closing: true` (section 7.1). A retried open of the session gets the same answer while the gate tracks it, and `404` once it has ended. `teardown` still runs once, when the session ends, so a resource that started halfway is cleaned up | `WaiveMinimum` |
| Connect for a session this gate does not track (opened directly on-chain, or through another of the seller's gates) | Answer `401` to a connect with no token, before anything is read. Otherwise read the session at `confirmed`, and answer `404` if the address holds none. Run checks 1 to 3 of section 7.2 against the account (`401`), then answer `404` if it holds a session this gate has ended: a node can still show a closed account for a moment, so the gate remembers the sessions it ended, for ten minutes. Then check 4 (`403`, the mint and the receiver authorizer included) and check 5 (`402`). Since a subscription reports changes only, the gate then reads the account once more, after its bound on a node's lag, so every such connect waits that long: an account gone, or holding another session, is answered `404`, and check 5 is made again. A gate that stops meanwhile answers `503`, and one whose buyer's connection has dropped meanwhile adopts nothing. A connect refused at any of these steps adopts nothing. A session that passes them all is adopted as if its open had just settled (`provision()`, the subscription, the idle and end timers; a retried open or a second connect joins that provisioning), and the connection is accepted. Each such connect reads the chain before the token's signature can be checked, so a deployment rate-limits the route, as it does the status route | — |
| Connection accepted | `attach()`; stop the idle timer | — |
| Last connection drops | Start the idle timer (`idleCloseSeconds`), unless forwarding is stopped (see "End timer fires") | — |
| Idle timer fires (never connected, or not reconnected) | Close | `Standard` |
| The buyer's close request | Close. Once the close is confirmed, drop connections (`4410`). If its settlement is pending, drop them when the subscription finds the session gone, and if the close's blockhash expires first, build and send the close again, once. If it fails, keep them: the session continues. A closed or frozen token account does not make it fail (section 4.3): the session ends, and the answer says what waits | `Standard` |
| Resource outage, reported by the resource (in middleware mode, `reportOutage(session)`: section 7.6) | With `closeOnOutage`: drop connections (`4503`) before anything else, stop the idle timer, close; the session is in outage. With it off, nothing changes | `WaiveMinimum` |
| A session in outage, until it ends | A close that does not end the session is tried again on the waits of the end timer's retries (`endRetrySeconds` for 30 s, then twice the previous wait, up to 60 s). Every `Standard` close the gate sends, the buyer's included, waives the minimum instead. A close already in flight when the outage began is joined, and keeps its kind. A connect is answered `503`; a top-up `503 resource_unavailable`, before any payment. The idle timer is not armed again. | `WaiveMinimum` |
| Admin command: the resource asks the gate to end the session (section 7.7) | As a resource outage, whatever `closeOnOutage` says, since the resource asked for it: drop connections (`4503`) before anything else, stop the idle timer, close; the session is in outage (the row "A session in outage"), and `teardown` runs with the reason `admin`. A close already in flight is joined, and keeps its kind and its reason. On a session already in outage, the command joins its close, and the session keeps the reason `outage` | `WaiveMinimum` |
| A top-up seen on the account | Move the end timer | — |
| End timer fires | Stop forwarding (the gate discards what the resource sends to a connection and what the connection sends to the resource, and forwards both again if the session continues), and stop the idle timer: it does not run while forwarding is stopped, a connection that drops then does not start it, and if the session continues with no connection left, it starts again for `idleCloseSeconds`. A close already in flight when the timer fires is joined with no re-read, and one that starts during the re-read decides the same way: that close, the buyer's or the idle timer's, ends the session with its own reason and code (`4410` for the buyer's), not `4402`. Re-read the session at `confirmed`. If the account is gone, or holds another session (another `started_at`, or terms the gate does not offer: an account opened again at the address after a close, section 4.1), the session the gate tracks has ended: drop its connections (`4402`), with no close. Once the lookup of a close by another party has started (the row "Account closed by another party"), that lookup decides instead, whatever the re-read finds. If `paid_until` moved on the same session, resume forwarding and reset the timer. Otherwise close. On `NotExpired`, re-read the same way: gone or another session, drop the connections (`4402`); `paid_until` moved on the same session (a top-up landed), resume forwarding and reset the timer; neither (the chain's clock is behind), retry. Whatever made a close fail while the session is unchanged, each retry waits `endRetrySeconds` for the first 30 s since the timer first fired at this `paid_until`, then twice the previous wait each time, up to 60 s (or `endRetrySeconds`, if that is longer), until the session ends; a session paid for longer starts again with the short wait. Once the gate's own close is confirmed, drop connections (`4402`) | `AtExpiry` |
| Account closed by another party: the subscription finds the account gone, or holding another session (section 4.1) | A close of the gate's own in flight decides first: once confirmed, it ends the session with its own reason and code. Otherwise, or if that close does not confirm, stop forwarding at once, answer a new connection, a close or a top-up of the session with `404`, and drop connections, with no close: `4402` if the `Closed` event's `at` is at or after its `paid_until`, since the paid time ran out whoever closed it; otherwise `4410`. The gate lists the session address's transactions at `confirmed`, which still works once the account is gone. It takes the most recent successful one whose inner instructions hold a `Closed` event for this session (section 4.4). Failed transactions and later lamport transfers to the address (S12) can come after the close, so the latest entry alone is not enough. The node's list can lag the notification, so a lookup that finds nothing is repeated for a few seconds at most. If it still finds nothing, or fails, the gate compares its session clock with the last `paid_until` it saw | — |
| The session ends, whatever the cause | `teardown(reason)`, once; unsubscribe | — |

- **Clocks.** The gate has two injectable clocks.
  - The **session clock** runs the timers of this table (idle, end, margin). It is the wall
    clock in production. In tests it may follow the test network's clock, so that moving the
    network's time forward (section 12.2) moves these timers too.
  - The **token clock** checks `iat`, `exp` and the `jti` cache (section 7.2). It also stamps the
    `iat` and `exp` of assertions and the `timestamp` of events (section 7.7). It is always the
    wall clock, which clients and resources also use, so tokens, assertions and events stay valid
    when a test moves the network's time.

  The chain's clock decides every amount and can differ from both (S15); `AtExpiry` makes an
  early gate harmless.
- **Restarts.** The gate keeps its sessions in memory. When it starts, it restores from the chain
  the sessions it should be tracking, in the background: it serves its routes meanwhile. A gate
  whose receiver authorizer other running gates share turns this off (`restoreSessions: false`,
  section 7.8). One pass of the restore:
  1. **Lists** the running sessions whose `receiver_authorizer` is the gate's key: a
     program-account query filtered on the account's size, its discriminator, that field and
     `ended_at = 0`. Some providers refuse that query, so the gate can send it to another endpoint,
     a scan endpoint. The scan endpoint is asked for an answer no older than the slot the gate's
     own node has reached (`minContextSlot`), and refuses otherwise: a listing that lags would
     leave out a running session. A refused listing is asked for again, within the gate's bound
     on a node's lag (the wait of step 2 starts once it answers); one still refused after that
     fails the pass. The gate checks every session the listing names (step 2), but
     cannot tell when it leaves one out, and `reconcile()` relies on it being complete: a scan
     endpoint is one the operator trusts to list every running session.
  2. **Checks** them. It keeps the listed sessions that pass check 4 of section 7.2 (the mint
     included), waits its bound on a node's lag, as a connect that adopts a session does, then
     reads each again at `confirmed` from its own node. It keeps those that are still running,
     still pass check 4, and are not a session it has ended. A listed session that its own node
     does not show is not restored, and the pass is not complete. A session it tracks by then (an
     open settled, or a connect adopted it) is left as it is.
  3. **Restores** each session still paid for as an open session is tracked (the row "Open
     settled"): the resource is found again with `locate()` when the adapter has one, and
     started with `provision()` otherwise (section 7.6); the gate subscribes to the account, sets
     the end timer, and starts the idle timer for `idleCloseSeconds` from the restore, since how
     long the session has gone without a connection is not known. A `locate()` that fails is a
     resource outage, as a `provision()` that fails is. A retried open or a connect joins the
     restore of its session, as it joins a provisioning.
  4. **Closes** each session whose `paid_until` has passed on the session clock as the end timer
     closes one (`AtExpiry`, retried the same way), without its resource: neither `locate()` nor
     `provision()` is called. Until it ends, a connect is answered `402` (check 5), and a top-up
     `503 resource_unavailable` before any payment. A top-up made on-chain meanwhile leaves the
     session running without a resource, refusing connects with `503`, so the idle timer closes it.
     `teardown` runs once the session ends, so that a resource the earlier process left is cleaned
     up.

  Until the first pass has ended, a close, a top-up, an admin command (section 7.7) or an outage
  report (section 7.6) for a session the gate does not track waits for it, for 10 s more than
  twice the gate's bound on a node's lag at most (the listing can take that bound, and step 2
  waits it), or until the gate stops, then is answered as for any
  session the gate does not track. A connect does not wait: it adopts the session (the row
  "Connect for a session this gate does not track"). Anyone can make a close or a top-up wait
  this way, by naming any address, so a deployment rate-limits those routes, as it does connects.

  A pass fails when the listing or one of the reads fails, or has not answered within 30 s, or
  when the pass is not complete. A pass waits 30 s at most for the resource of the sessions it
  restores (`locate()` or `provision()`): one that has not answered by then leaves the pass not
  complete, and its session's restore goes on, which a retried open or a connect still joins,
  and which a later pass leaves as it is. The failure is logged and the pass is run again on the waits of
  the end timer's retries (`endRetrySeconds` for 30 s, then twice the
  previous wait, up to 60 s), each pass listing anew. The gate gives up `maxSeconds` after it
  started: a session on its terms that was running before then has run out of paid time by then,
  and the sweeper settles those that have expired (section 6.4). A gate that stops ends its
  restore, and restores nothing more.

  Once a pass has listed and read every session, the gate calls the adapter's `reconcile()`
  (section 7.6), once, with every session it tracks then, after the sessions being provisioned at
  that moment have been provisioned.

  What the gate held only in memory is lost: when each session's last connection dropped, whether
  a session was in outage, the `jti` cache (a token seen before the restart can be replayed within
  its lifetime, as on a failover: section 7.8), and the sessions it ended. A session in outage is
  restored as any other.
- **The gate never writes into the resource's data stream.** Clients learn the remaining time from
  `paidUntil` and the status endpoint.
- **One live connection per session** by default, configurable. A connection over the limit
  replaces the oldest, which is closed with `4429`. Only the authority can sign connect tokens, so
  a client reconnecting over a half-open connection is never locked out.

### 7.4 Close codes

| Code | Meaning |
|---|---|
| `4402` | The paid time has run out and the session is closed. Open a new session to continue |
| `4410` | Session closed |
| `4429` | Replaced by a newer connection to this session |
| `4503` | The resource is unavailable, or has ended the session; the session is closed, or being closed, without the minimum charge |

To continue without a break, a client tops up before the end (section 9.3). A session that has run
out cannot be extended (section 4.3).

### 7.5 Buyer-protecting policies

Both are on by default and announced in the offer's `extra`:
- **Close on disconnect** (`idleCloseSeconds`, default 60): when no connection has returned within
  the grace period, or none was made within it after open, the gate closes the session and the
  remainder is refunded. The minimum charge applies.
- **Close on outage** (`closeOnOutage`): when the resource fails, the gate closes the session
  immediately and waives the minimum charge, so the buyer pays only for the time served.
  With `closeOnOutage` off, a reported outage changes nothing, and the session runs on under its
  other rules. A `provision()` that fails closes the session waiving the minimum either way. The
  charge runs to the close that lands: if the facilitator cannot settle the first try, the time
  until a later try lands is charged too. A gate that is stopped during an outage closes nothing: the
  session is left to the sweeper, which settles it at its end.

### 7.6 Resource adapters

```ts
interface ResourceAdapter {
  provision(session: SessionInfo): Promise<Upstream>;             // e.g. start a browser
  attach(session: SessionInfo, socket: WebSocket, upstream: Upstream): void;
  teardown(session: SessionInfo, reason: EndReason): Promise<void>;
  locate?(session: SessionInfo): Promise<Upstream>;                // a resource that outlives the gate
  reconcile?(sessions: readonly SessionInfo[]): Promise<void>;     // after a restart
}
```

`provision` is called once, when the open settles (or a connect adopts the session, when the
adapter has no `locate`); `attach` on each accepted connection; `teardown` once, when the
session ends, whatever the cause. These hold for one process of the gate. After a restart, the gate
restores the sessions still running (section 7.3):
- **`locate`**, for a resource that outlives the gate's process, returns the upstream that the
  session already has, starting one if the resource holds none. The gate calls it in place of
  `provision` when it restores a session, and when a connect adopts one (section 7.3), which is
  how a session reaches another instance after a failover (section 7.8). A `locate` that throws
  is a resource outage, as a `provision` that throws is. A `locate` must not wait for the gate's
  answer about the same session (`reportOutage`, an admin command): during the first pass of the
  restore, that answer waits for the pass, so both would wait until the pass's bound.
- Without `locate`, the gate calls `provision` again for a restored session: a resource that
  outlives the gate's process and has no `locate` must accept a second `provision` for the same
  session.
- **`reconcile`** is called once after a restart, when the gate has listed and read every running
  session. It names every session the gate tracks then. The resource ends whatever it holds for
  any other session, such as one closed while the gate was stopped, for which `teardown` never
  ran. Opens and connects go on meanwhile: a session provisioned or located since the call began
  is not in the list, and the resource keeps it: it compares the list with what it held when the
  call began. A session that ends meanwhile can be cleaned up twice, by `reconcile` and by its
  `teardown`, and the resource accepts both. `reconcile` relies on the listing being complete
  (section 7.3). A `reconcile` that throws is logged. A gate whose passes fail until it gives up
  never calls it.
- A session restored after the end of its paid time gets neither: only its `teardown` runs, once
  it ends.

A `provision` that throws is a resource outage (section 7.3): `teardown` still runs once, when the
session ends. In middleware mode the gate also offers `reportOutage(session)`, which the
application calls for each session a failure of the resource affects. It resolves with `closed`
(the session has ended), `closing` (its close is being tried again), `ignored` (`closeOnOutage` is
off) or `unknown` (the gate does not track the session, the session has ended, the gate has
stopped, or the session's `provision()` is still running: a stopped gate closes nothing, and the sweeper settles the session at its end; a resource that fails while it provisions throws from `provision()` instead).

It also offers `closeByResource(session)`, the admin port's command (section 7.7) for a resource
in the same process. It resolves with `closed` (the session has ended, with the close's `paid`,
`refunded` and `transaction` when the gate sent or joined it), `closing` (its close is being tried
again) or `unknown`, as `reportOutage` does.

**Middleware mode:** the gate runs in the provider's process and hands the application a verified
`SessionInfo` (`session`, `authority`, `paidUntil`).

**Proxy mode:** configuration names an upstream WebSocket URL (or pool), with optional webhooks
replacing the hooks:

| Webhook | Sent when |
|---|---|
| `onOpen` | A session's open has settled (in place of `provision`) |
| `onTopUp` | A top-up moves `paidUntil` |
| `onClose` | The session ends, with the reason |

### 7.7 Security between the gate and the resource

- **Network isolation:** in proxy mode the resource MUST NOT be reachable except through the
  gate (a private network, localhost or a firewall). Mutual TLS is RECOMMENDED across hosts.
- **Assertion:** on every forwarded connection, the gate adds a `Stint-Assertion` header.
  - It is a JWS signed by the gate's own Ed25519 key. Its header carries `kid`, the key's RFC 7638
    thumbprint.
  - Claims: `iss` (the gate's origin), `aud` (the upstream), `session`, `authority`, `paidUntil`,
    a connection id, `iat`, and `exp` at most 60 s after `iat`.
  - The gate removes any `Stint-*` header sent by a client.
- **Keys:** each gate instance has its own key, published at `/.well-known/jwks.json`. A retired
  key stays published for at least an hour after its last use.
  - Resources cache the JWKS for at most 10 minutes, and refetch it, at most once a minute, when
    they meet an unknown `kid`.
  - Resources fail closed: a connection whose assertion cannot be verified is refused, including
    when the JWKS cannot be fetched.
- **Events:** each webhook body is JSON with an `eventId` and a `timestamp`. The `Stint-Signature`
  header carries a detached JWS (RFC 7515, appendix F) over the raw body, signed with the same
  keys. Resources reject events older than 5 minutes, and duplicate `eventId`s.
- **Commands from the resource:** a private admin port on the gate (`POST
  /admin/sessions/:id/close`), authenticated by a resource key, lets a resource end
  a session. The gate then closes it on-chain, waiving the minimum charge, and the buyer is
  refunded the unused time (section 7.3, the row "Admin command").
  - The port is a listener of its own, separate from the public routes, on loopback by default.
    Across hosts it belongs on a private network, or behind a proxy that ends TLS.
  - Mutual TLS is the other method this design allows for the port, as for the gate's other traffic
    with the resource. The gate implements the key alone: the port's authentication is a choice of
    method, so that mutual TLS can be added beside the key without changing the key's configuration.
  - A resource key is sent as `Authorization: Bearer <key>`. The gate accepts any of a list of
    keys, so that a key can be replaced without a moment when neither works. It compares them in
    constant time, and never logs them; it logs each refused request, without the key. A key is
    at least 32 characters long.
  - The answers: `200 {session, paid, refunded, waiting?, transaction}` once the close is confirmed
    (`{session, transaction}` when its `Closed` event cannot be read, `{session}` when another
    party's close ended the session); `202 {session, closing: true}` while the close has not
    confirmed and the gate keeps trying; `404 unknown_session` for a session the gate does not
    track, has ended, or is still provisioning, for an id that is not an address, and from a
    stopped gate. `401 unauthorized` without a known key comes before anything else, then
    `404 not_found` for another path and `405` (with `Allow: POST`) for another method.
- **Defence in depth:** resources MAY enforce `paidUntil` from the assertion and from `onTopUp`
  themselves, and MAY read the session account on-chain instead of trusting the gate.
- **A compromised gate key** (receiver authorizer) can close sessions early and waive minimum
  charges. It cannot redirect funds: payouts go only to `receiver_token` and refunds only to
  `refund_to`.

### 7.8 Scaling

The chain is the only shared state.

| Activity | With several gate instances |
|---|---|
| Offers, open, top-up, status, closing expired sessions | Any instance can handle them |
| A live connection | Handled by the instance that holds it |
| The connection limit, `jti` replay protection, disconnect grace | Need coordination: one of the two options below |
| Whether a settled open is a repeat for a session already tracked (section 7.3) | Needs the shared registry: `POST /sessions` carries no session id for affinity to route on |

**Coordination options:**
- **Session affinity** (RECOMMENDED): route `/sessions/:id/…` by a consistent hash of the session
  id. All three items then stay local to one instance. A failover loses that instance's `jti`
  cache, so a token it had seen could be replayed on the new instance within its remaining
  lifetime (at most 120 s). Use the shared registry where that matters.
- **A shared registry:** a `SessionRegistry` interface, in-memory by default, with a Redis
  implementation.

**Keys:** the receiver authorizer key is accessed through a signer interface: a local key, or a KMS
or HSM. Assertion keys are per instance and published as a JWKS.

**Stateful resources** use `locate()` to find a session's upstream again after a reconnect.

**Restarts with several instances.** The restore after a restart (section 7.3) assumes that no
other running gate holds the same sessions: an instance that starts while another serves them
would restore them too, and close as idle those whose buyers stay connected to the other one. A
gate run as several instances turns the restore off (`restoreSessions: false`): a session is then
adopted when its buyer connects, and the sessions of an instance that stops without coming back
are left to the idle timer of the instance the buyer reconnects to, or else to the sweeper.

## 8. Example resource: Solana account stream

A WebSocket server behind the gate. Notifications are at `confirmed` commitment. A session may
subscribe to at most 10 accounts.

| Direction | Message |
|---|---|
| Client → server | `{"op": "subscribe", "accounts": ["<address>", …]}` · `{"op": "unsubscribe", "accounts": […]}` |
| Server → client | `{"type": "account", "address", "slot", "lamports", "owner", "encoding", "data"}` · `{"type": "slot", "slot"}` · `{"type": "error", "code", "message"}` |

`data` is parsed when the node can parse the account (`encoding: "jsonParsed"`; a token account
then includes its token amount), and base64 otherwise (`encoding: "base64"`). Account
notifications carry no transaction, so a change has no sender.

The node's endpoint and key are configured in `.env`.

## 9. Session client and agent integration

### 9.1 Requirements

- **Required:** a signer (the authority's Ed25519 key), and an HTTP and WebSocket client.
- **Not required:**
  - access to a Solana node: offers carry a recent blockhash;
  - SOL: the facilitator's fee payer pays the fees (S14), and its rent payer fronts the rent
    (S11).

**Optional:**

| Option | Enables |
|---|---|
| `store` (a `StateStore`: in-memory by default; file or custom) | Period budgets that survive restarts; sponsored recovery of sessions left open by a crash; a local audit log |
| `rpc` | Checking refunds on-chain after close; finding orphaned sessions at startup; unilateral close |
| SOL on the authority key | Unilateral close, independent of the gate and the facilitator |
| Allowance funding (section 10) | Period caps enforced on-chain; with `rpc`, the client checks the allowance before signing |

### 9.2 Policy

| Field | Default | Meaning |
|---|---|---|
| `networks` | devnet | Allowed networks |
| `programs` | The Stint program | Allowed program IDs |
| `assets` | Devnet USDC, 6 decimals | Allowed mints, each with its decimals |
| `sellers` | Any | Optional allowlist of `payTo` addresses |
| `maxRate` | None: REQUIRED | Highest rate accepted, in base units per second |
| `maxPerSession` | None: REQUIRED | Most one session may lock, open and top-ups together |
| `budget` | None: REQUIRED | `{amount, periodSeconds}`: most locked across sessions per period |
| `maxMinSeconds` | 300 | Highest `minSeconds` accepted. With `maxRate`, it caps the charge a session incurs however early it ends |
| `autoTopUp` | Off | Top up automatically while connected |
| `topUpAheadSeconds` | 30 | How long before `paidUntil` an automatic top-up starts. It MUST exceed the facilitator's 10 s margin plus confirmation time |
| `topUpSeconds` | The session's opening duration | Duration bought by each automatic top-up |
| `inactivityCloseSeconds` | 300 | Close a session after this long without tool activity (distinct from the gate's `idleCloseSeconds`) |
| `closeWaitSeconds` | 180 | How long to wait for a pending close from the gate before the next fallback step (section 9.3). It MUST exceed two blockhash lifetimes: the gate's close and its one resend |

A session bought at its minimum duration has no refundable part: the minimum is charged in any
case. To keep a refundable part, a client requests a duration above `minSeconds`, or opens at the
minimum and tops up.

### 9.3 Guarantees in every configuration

**Before signing any payment**, the client checks:
- `x402Version` 2, scheme `elapsed`, `paymentFlow: "escrow"`, the configured network;
- the program and the asset are on its allowlists, and so is the seller if a seller list is set;
- the rate is at most `maxRate`, and `minSeconds` at most `maxMinSeconds`;
- `seconds` is a valid duration (section 5.2): for an open, `minSeconds ≤ seconds ≤ maxSeconds`;
  for a top-up, at most what `maxSeconds` leaves after the time already covered;
- `amount = rate × seconds`;
- `amount` fits `maxPerSession` and the period budget;
- `seconds` is what was requested.

It also echoes the accepted entry byte for byte, and **builds the transaction itself** from the
terms: it never signs a transaction supplied by the seller.

**After paying,** it treats `settlement_pending` (a `202` from the gate) as not final.
- It polls the session status until the session appears (for a top-up, until `paidUntil` moves).
- It stops only once its transaction can no longer land, that is, once the transaction's
  blockhash has expired, and after one last read of the status (as the gate does: section 7.1).
  Stopping earlier could report a failure for a payment that lands afterwards.
  - With an `rpc`, the client checks the blockhash itself.
  - Without one, it built the transaction from the offer's `recentBlockhash`. It compares that
    offer's `lastValidBlockHeight` (section 5.1) with the current block height, which `GET
    closeUrl` reports (section 6.1).
- A timeout or a `5xx` after paying is treated the same way. The client derives the session
  address from its authority and seed, and polls it.
- Except `503 resource_unavailable` to an open, which is final (section 7.1): the client reports
  that the resource is unavailable and the session closed without the minimum charge, with what
  the close paid and refunded. Only what it paid stays counted in the period budget. While the
  gate is still closing the session, or when the gate could not read the close's amounts and
  names only its transaction, the whole deposit does.

**During a session:**
- with `autoTopUp`, it tops up `topUpAheadSeconds` before `paidUntil`, only while connected and
  within budget;
- it reconnects with backoff, signing a fresh token each time.

**It closes** on an explicit close, when the session goes out of scope, after `inactivityCloseSeconds`,
on error, and on process exit or signal.

**Close fallback chain:**
1. the gate's close;
2. the facilitator's sponsored close: fetch the fee payer and a blockhash from `extra.closeUrl`,
   then sign the close as the authority and post it there;
3. a unilateral on-chain close, if the authority holds SOL;
4. otherwise, the session runs to expiry and the deposit is spent in full.

Before each step after the first, the client checks that the session is still open. It asks the
gate's status endpoint, `closeUrl` with `?session=`, or its `rpc`. A close from an earlier step
can land late, so a session already closed ends the chain. A `202` from the gate's close means
that close is pending. The client polls the status until `404`, for at most `closeWaitSeconds`,
then moves on. A gate close that lands later is harmless: the next step first checks that the
session is still open, and two closes of one session cannot both land.

The client moves to the next step on any answer to the gate's close but `200` and `202`, and
when the gate cannot be reached: a refusal of the close itself is met again by
the later steps, which judge the close for themselves. It also moves on when the facilitator
cannot be reached, answers `GET closeUrl` with anything but the session's fields or `404
unknown_session`, or does not close the session. A request with no answer is given up: a read
after a few seconds, a request that sends a close after a longer limit, past the facilitator's
wait for the close to confirm; that close may still land. So may a close whose connection drops
after it was sent; a connection that cannot be made means the close was never sent. A step whose
close may still land (a `202` past `closeWaitSeconds`, `settlement_pending` from the facilitator,
or the client's own close that is still pending, or whose sending or confirmation could not be
read in time) passes its signature on. The check finds the session closed when the gate's status
or `GET closeUrl` answers `404 unknown_session`, and so does a sponsored close that the
facilitator refuses with `unknown_session` (another close, such as the gate's pending one, landed
between the `GET` and the `POST`): the latest close passed on is then the receipt, and with none
the client reports the session closed by another party, with that close's amounts and what waits if it
has an `rpc` to read them. When no step closes the session, the
client names the closes that may still land. Overlapping closes of one session share one chain.
The receipt says which step closed the session, and, when a share could not be paid, what waits and
until when (`waiting`, section 5.5). The session is over all the same: nothing is left for the client to
close, and the owner of the account collects the share with `stint claim` (section 9.8).

With an `rpc`, the client checks the gate's or the facilitator's word that the session is
closed with its own read of the account: if the chain still shows the session, the chain goes
on; if the read fails, that word stands. When it finds the session closed with closes of its own
passed on, it looks the close up on the chain: the one it matches is the receipt, with its
amounts; a close that matches none of them was another party's; while the chain shows no close,
or the lookup cannot be read, the latest close passed on is the receipt. The client's own
requests to its node have the same time limits as its other requests: a read is given up after a
few seconds, and its own close, from its sending to its confirmation, after the longer limit.
Step 3 needs the authority to hold the fee of one signature on top of a rent-exempt balance,
since a fee payer may not drop below it.

### 9.4 API

```ts
const stint = createStintClient({ signer, policy, store?, rpc?, allowance? });
await using session = await stint.open(url, { seconds });
const ws = await session.connect();
await session.topUp({ seconds });
const status = await session.status();   // from the gate's status endpoint, or the chain with `rpc`
const receipt = await session.close();
```

`allowance: { owner, nonce? }` funds every payment from that owner's allowance (section 10); `stint.funding` says which,
and `stint.allowance()` reads it with `rpc`.

`findOwnerSessions(rpc, { owner, agent })` and `ownerCloseInstruction(rpc, { owner, session, agent? })` let an
allowance's owner list its agent's sessions and close one (section 10.1); `sendInstructions(rpc, payer, instructions)`
sends a transaction whose fee `payer` pays.

`findWaitingSessions(rpc, wallet, mint?)` lists the ended sessions in `mint`, devnet USDC by default, in which a share
waits and `wallet` is the refund owner, the receiver or the rent payer, and `planClaim(rpc, { session, payer, wallet,
now, replaceFrozen? })` says what waits in one of them, why and until when, with the instructions that claim what can
be paid (section 9.8).

### 9.5 Tools

Exported with strict schemas, for any tool-calling agent. They share one runtime with the MCP
server.

| Tool | Input | Output |
|---|---|---|
| `stint_open_session` | `url`, `seconds?`, `reason` | `sessionId`, `paidUntil`, cost, remaining budget |
| `stint_session_status` | `sessionId` | `paidUntil`, `timeLeftSeconds`, `spent` (what closing now would pay the seller, the minimum included), `refundable` (what it would return) |
| `stint_top_up` | `sessionId`, `seconds` | `paidUntil`, cost |
| `stint_allowance` | — | what the agent pays with; for an allowance, the cap per period, pulled this period, left, when the period ends, the expiry, the owner's balance |
| `stint_close_session` | `sessionId` | paid, refunded, transaction; when a share could not be paid, `waiting`: the amounts, until when, and a note for the agent's user on what to do; when the amounts could not be read, a note that says so |
| `stint_send` | `sessionId`, `message` | ok |
| `stint_receive` | `sessionId`, `max?`, `timeoutSeconds`, `match?` | messages, or a timeout |

- `stint_send` and `stint_receive` are generic over any WebSocket resource.
- `match` filters `stint_receive`: a message is returned only if each field in `match` equals the
  message's top-level field of the same name.
- Tool descriptions instruct agents to close sessions as soon as their task is done.
- Policy refusals are returned as readable tool errors.
- The runtime that holds the tools can close every session still open at once (`closeAll`), for a
  process that is shutting down. No session can be opened after it. It returns what its closes left waiting and the closes whose
  amounts could not be read, with the same notes, and `stint-mcp` writes them to stderr: no agent is left to pass them on.

### 9.6 MCP server

`stint-mcp` serves the tools in section 9.5 over stdio. It is configured by environment variables:
the key path, caps and allowlists, and optionally an allowance's owner and nonce
(`STINT_ALLOWANCE_OWNER`, `STINT_ALLOWANCE_NONCE`) and a node (`STINT_RPC_URL`). A node's URL may carry an API key:
a value that cannot be a node's URL (it is not an http or https URL, or it has user info) is refused without being
quoted, and the node's errors carry none of the URL's user info, path, query or fragment: an error may still name its
scheme and host.

### 9.7 Example agent

A Claude (`claude-opus-5-5`) agent using the Anthropic TypeScript SDK's tool runner
(`client.beta.messages.toolRunner`), at low effort (`output_config.effort: "low"`), with `tool_choice: auto`.
Its system prompt directs it to open a session first and to close it as soon as its task is done. It
asks for the API's default server-side fallback (`fallbacks: "default"`, under the beta header
`server-side-fallback-2026-07-01`), so that a refusal by the first model is routed to the API's default fallback. If the
response still ends with the `refusal` stop reason, the agent reports the refusal's explanation. Whatever happens, it closes every session still open before it
returns.

**Task:** watch a devnet token account until payments arrive; report the amount of the last payment and
its slot; close the session. The stream reports an account's balance after each change, so the agent
takes the payment as the difference between two consecutive messages.

**Untrusted input.** Stream messages reach the model as data. Every spending limit is enforced by
the client's policy in code, so content in the stream cannot raise one.

The agent's key path and the API key are configured in `.env`.

### 9.8 Claiming what waits

```
stint claim --keypair <keypair file> [--wallet <address>] [--session <address>] [--replace-frozen]
stint claim --list [--keypair <keypair file>] [--wallet <address>] [--session <address>]
```

A party whose token account was closed or frozen when its session ended collects its share with this command, once
the account can receive it. It serves the buyer and the seller alike, and any other wallet can run it for them: whoever
pays, the money goes to the accounts fixed at open (section 4.3). The facilitator does not sponsor it.

- **Which sessions:** every ended session in which `--wallet`, by default the keypair's own address, is the refund
  owner, the receiver or the rent payer, or the one `--session` names. Finding them takes a listing of the program's
  accounts, which a provider's free tier may refuse; `--session` needs none.
- **Only sessions in devnet USDC.** The program takes any token, so anyone can open and close a session in a worthless one that
  names somebody else's wallet. A claim would have that wallet pay for an account of the token, and return the opener's
  rent. The listing leaves these sessions out, and the command refuses one that `--session` names.
- **Each is claimed in a transaction of its own.** One that fails is reported, and the others still go.
- **A closed account is recreated first,** in the same transaction, when the wallet is owed a share, or when that lets it
  be paid a share of the other party's that is past its deadline (section 6.4).
- **While the vault is frozen,** nothing can be paid, but the wallet's closed account is still recreated if it is owed a
  share: the deadline then no longer counts (section 4.3).
- **It never gives away the wallet's own share, nor that of the keypair that pays.** Past the deadline of an account that is not usable, a claim would pay
  the other party. The command does not send it, nor in the last 5 minutes before that deadline, since a claim can land
  after it: it says so, and whether the account can be replaced. The chain's clock is read again for each session.
- **Nor does it give away a share for a wallet that has no part in the session,** one that is neither party nor the rent payer:
  somebody who helps may have forgotten `--wallet`. It sends nothing, and says how the share can still be collected for its
  owner.
- **Who pays:** the keypair pays the fee, 5,000 lamports, and the deposit of an account it recreates, which the account's
  owner gets back by closing it (S12). An agent that holds no SOL needs some for this, or somebody who does.
- **When nothing can be paid,** it sends nothing, and says for each share whose it is, which account is closed or
  frozen, and from when the other party can claim it. If that party cannot receive it either, it names that account
  too. `--list` only prints this: it signs nothing, so `--wallet` is enough and no keypair is needed.
- **A `--wallet` that it names does not pay the wrong party.** When the owner's account is closed, it names the owner,
  for whom the account can be created again. It names the other party only to that party itself, or to the rent payer
  when the owner's account is frozen and there is no other way to recover the rent, and says whom that pays. To anyone
  else, it says that the share goes to the other party if anyone creates that party's account again.
- **A claim that reports an error can have landed,** or somebody else's has. If nothing waits any more, or one of the
  shares does not, the command says that, and not that the wallet was paid: past its deadline, the share may have gone to
  the other party.
- **An account that is created again has no delegate,** so it no longer funds an allowance (section 10.1). The command says
  so, and how to restore the allowances: revoke each one, the last with `--close-authority`, then grant them again. A grant
  alone does not set the approval while the owner's Subscription Authority exists, and is refused while the agent's
  delegation does.
- **`--replace-frozen`** closes the wallet's own frozen account, creates it again and claims, in one transaction, as
  section 4.3 requires. It needs the wallet's own keypair and an empty account with no other close authority. It is never done
  without the option, since it takes the account out of a freeze.
- It reads its node and protects its URL as the command of section 10.1 does, and sends to devnet only.

## 10. Allowance funding

An optional funding mode. An owner grants the agent's key a recurring delegation on the Solana
Foundation's Subscriptions & Allowances program (`De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44`).

### 10.1 Setup

```
stint allowance grant  --keypair <owner keypair file> --agent <address> --per-period <base units> --period <seconds> --expires <ISO 8601 date> [--nonce <n>]
stint allowance revoke --keypair <owner keypair file> --agent <address> [--nonce <n>] [--close-authority]
stint allowance status --owner <address> --agent <address> [--nonce <n>]
stint allowance close  --keypair <owner keypair file> --agent <address> [--session <address>]
```

The grant is one transaction, signed by the owner, who pays its fee and the rent of the accounts it creates: the owner's
Subscription Authority for the mint and the delegation, about 0.004 SOL together. It holds `initSubscriptionAuthority`,
unless the owner's Subscription Authority for the mint exists (then the owner pays the delegation's rent alone), then
`createRecurringDelegation` for the agent's key (amount per period, period length in seconds, an expiry), starting when
the transaction lands. `revoke` closes the delegation, and `--close-authority` the owner's Subscription Authority too;
their rent returns to the owner. The grant makes the Subscription Authority the SPL Token delegate of the owner's
associated token account for the mint, so `--close-authority` closes it with `revokeSubscriptionAuthority` (the
program's instruction 14), which first removes that approval from the token account and then closes the authority; the
token account is left with no delegate and a delegated amount of 0, and its one delegate slot is free. Closing the
authority alone (`closeSubscriptionAuthority`) would leave the approval in place.

`close` ends the agent's sessions that the owner funds:
- the one `--session` names, or every session whose authority is the agent and whose `refund_owner` is the owner, still
  open when it lists them;
- it covers every grant of this owner: a session records its authority and its refund owner, not the delegation that
  funded it, so `close` cannot select sessions by grant, and it refuses `--nonce`;
- an address that holds an account that is not a session (an account of another program, or of this one with another
  layout) is refused and counts as a failure; an address with no account, or with an empty account of the System
  Program, which lamports sent to a closed session leave, is a closed session, and so is a session that has ended while a
  share waits;
- each as a `Standard` close, signed by the owner as closer, in its own transaction whose fee the owner pays;
- the seller is paid `max(min_seconds, elapsed)` and the remainder returns to the owner, and the gate drops the
  session's connections (`4410` before `paid_until`, `4402` from it on);
- when the refund or the seller's share could not be paid, because a token account is closed or frozen, it says how much
  waits and until when; the owner collects its refund with `stint claim` (section 9.8);
- a session that is already closed when `close` reads it is reported as already closed, not as a failure; one that is
  gone when the send reports an error is reported as closed, without saying whose close ended it, since this
  command's own transaction may have landed; neither is a failure, and the reminder to revoke is printed when this
  run closed a session or found one closed after its own send;
- without `--session` it needs a listing of the program's accounts, which a provider's free tier may refuse;
  `--session` needs none.

The command reads its node from `STINT_RPC_URL`, never from its arguments, since an RPC URL may carry an API key, and it
prints none of the URL's user info, path, query or fragment: an error may still name its scheme and host. It sends to
devnet only: it checks the node's genesis hash before any other call to the node.

SPL Token allows one delegate per token account (S8), and refunds return to an associated token
account, of which a wallet has exactly one per mint (section 4.1, S7). A dedicated owner wallet for
agent budgets is therefore RECOMMENDED: its USDC associated token account then holds only that
budget, and its single delegate slot serves only the agent.

### 10.2 Transactions

The funding instruction in `open` and `topUp` (section 5.3) is one `transferRecurring` (the program's instruction 5)
from the delegation, in the same transaction as `stint.open` or `stint.top_up`:
- from the owner's associated token account into the vault;
- signed by the authority as delegate;
- for exactly `amount`.

Its data are the `amount`, the `delegator` (the owner) and the `mint`. Its nine accounts, in order:
1. `delegationPda` (writable): the recurring delegation;
2. `subscriptionAuthority`: the owner's Subscription Authority for the mint;
3. `delegatorAta` (writable): the owner's associated token account;
4. `receiverAta` (writable): the vault, which exists by then (the open creates it in the instruction before);
5. `tokenMint`;
6. `tokenProgram`: SPL Token;
7. `delegatee` (signer): the session's authority;
8. `eventAuthority`: the program's event authority, the PDA `["event_authority"]`;
9. `selfProgram`: the Subscriptions program.

In `open`, `refund_owner` is the owner, so refunds return to the owner's associated token account.

Facilitator checks:
- the program is the Subscriptions program;
- the delegate is the session authority;
- the destination is the vault;
- the amount equals `amount`, in `asset`;
- its `subscriptionAuthority` and `eventAuthority` are the canonical PDAs for its owner and mint;
- `tokenProgram` is SPL Token;
- it has exactly nine accounts;
- its delegator is `refund_owner` (for a top-up, the stored one);
- another instruction of the program (a fixed delegation's or a subscription's pull) is refused as
  `unexpected_instruction`;
- simulation confirms the vault receives exactly `amount`.

### 10.3 Behaviour

- **Hard cap:** the per-period cap is enforced on-chain.
- **Refunds return to the owner** but do not restore the period's allowance, so the cap bounds
  what can be **locked** per period. The client reports, per period, the cap, what has been pulled (a refund does not
  lower it), what is left, and when the period ends (`stint_allowance`).
- **Revoking** stops new sessions and top-ups. Running sessions continue until they close; the owner can close them
  itself (`stint allowance close`). To stop an agent, revoke first, then close: a session the agent opens after the
  close and before the revoke would keep running.
- **Exposure:** a compromised agent key can pull up to the period's cap, to any destination, until
  the delegation is revoked or expires. A compromised owner key can also close the agent's running sessions before their
  paid time runs out: the seller is paid for the time used, at least the minimum, and the remainders go to the owner's
  own token account.
- **Without an `rpc`,** an exhausted allowance surfaces as a refused payment
  (`simulation_failed`). With an `rpc`, the client checks it before signing.
- **A refusal by the program** names the cause in the message of the facilitator's `/verify` (the period's cap used up,
  the delegation expired or not started). Its reason stays `simulation_failed`, which is all a gate passes on to the
  client, so a client in allowance mode says what that reason can mean.

## 11. Failure handling

| Phase | Failure | Outcome | Buyer's funds |
|---|---|---|---|
| Offer | Duration out of bounds | `400 invalid_duration` | Untouched |
| Payment | Terms or amount mismatch, unexpected instruction, failed simulation | `402` with the reason | Untouched |
| Payment | Insufficient balance, or allowance exhausted | `402` with the reason | Untouched |
| Settlement | Network error after submission | Idempotent retry | Opened or untouched, never both |
| Connect | Bad, expired, replayed or wrong-purpose token | `401` | In escrow |
| Connect | Foreign or altered terms | `403` | In escrow; the buyer closes through the facilitator or on-chain |
| Session | Resource fails | `4503`, then the gate closes, waiving the minimum | Only the time served is charged |
| Session | Client disconnects, or never connects | Closed after the grace period unless it reconnects | Unused time above the minimum refunded |
| Session | Gate instance fails | The client reconnects elsewhere | The session continues |
| Session | Gate restarts | Timers restored from the chain | The session continues |
| End | Paid time runs out | Forwarding stops, the session settles with `AtExpiry`, then `4402` | Receiver paid for the full time; any rounding remainder refunded |
| End | A top-up lands just as the gate closes at expiry | The `AtExpiry` close fails; the session continues | The top-up counts |
| Close | Gate unreachable | Sponsored close through the facilitator | Unused time above the minimum refunded |
| Close | Gate and facilitator unreachable | Unilateral close if the authority holds SOL; otherwise the session runs to expiry | With SOL: unused time refunded. Without: the deposit is spent in full |
| Close | The seller closed its `receiver_token` (S12) | The session ends and the buyer is refunded. The seller's share waits: the seller recreates the account and claims it, within 30 days of the end; after that, the buyer can claim it too (section 4.3) | Refunded at once |
| Close | The buyer closed its `refund_to` (S12) | The session ends and the seller is paid. Before `paid_until`, the refund waits: the buyer recreates the account and claims it, within 30 days of the end; after that, the seller can claim it too (section 4.3). From `paid_until` on, any residual goes to the receiver at once | Only the time used is charged, as in any close. The unused time is the buyer's to claim |
| Close | The mint's freeze authority freezes a payout account, or the vault itself (S10) | The session ends. A frozen payout account's share waits for the thaw, and the other party is paid; after a year, the other party can claim that share too. With a frozen vault, both shares wait for the thaw, and the deadlines run meanwhile (section 4.6) | The charge stops at the close. The refund is paid at once, or claimed after the thaw |
| Crash | The agent stops with a session open | On restart, closed via the store or a chain lookup; otherwise at expiry | Bounded by the deposit |

Funds are only ever in the buyer's account, in a session's vault, or paid out by the program's
maths.

## 12. Testing and conformance

### 12.1 Layers

| Layer | Tooling | Coverage |
|---|---|---|
| Program | LiteSVM, with clock control | The maths, including property tests: `claimed + owed ≤ deposited` always, `earned ≤ due` at every close, `claimed ≤ earned` while the clock never steps back, and every token that entered the vault leaves it exactly once (what the close and the claims paid, plus what waits, equals `deposited + uncredited`). Every signer on every instruction, before and after `paid_until`. Every `close` kind: `AtExpiry` before and after `paid_until`, `WaiveMinimum` by each signer, a waiver after a claim. Account substitution on every instruction (S2, S6: a vault that is not the canonical one, payout accounts other than the derived ones, another rent payer; `receiver` or `refund_owner` equal to the session). Zero transfers skipped with a missing destination. Payouts that wait (section 4.3), for `close` and for `claim`: every state of each payout account and of the vault, including when someone has sent lamports to a closed address; each deadline just before, at and after it; an account that goes from frozen to closed and from closed to frozen while a share waits; a frozen account closed, created and paid in one transaction; tokens sent to the vault after the end; `close` and `top_up` on an ended session. Only this layer tests the deadlines. A clock that steps back. Funding by a preceding transfer. Top-up refused after expiry. Rent return. Events |
| Scheme | Unit tests | Offer construction, payload parsing, every refusal reason, byte-for-byte echo, number encoding |
| Facilitator | Surfpool with the fixtures of section 12.3, and Kora | Every action in both funding modes; fee-payer and rent-payer isolation; the sponsored close, including `GET /close` for a client without node access; an open refused for a seller whose account is closed or frozen; limits per API key; rent round trip; the sweeper, and its recovery of rent, which claims only when that closes the accounts; `settlement_pending`; settlement records: a retry answered from its record, a concurrent duplicate, a retry with other requirements or another API key, a record's expiry |
| Gate | Unit tests, plus a fake upstream and injected clocks (section 7.3) | Tokens, close codes, policies, the lifecycle table of section 7.3, assertions, the JWKS, events, timers, restart recovery. The failures that stay inside the gate: a failed `provision()`, a connection replaced with `4429`, `402` on a connect within the margin or after the end, `404` |
| Client | Unit tests against a fake gate | Policy refusals, closing paths, reconnects, top-up timing, the optional store and RPC |
| End to end | The harness of section 12.2: the whole stack on Surfpool for every change, and the same scenarios against devnet on demand | The example agent's task, every scenario of section 12.7, and every failure in section 11 |

Unit and program tests check each component on its own; the end-to-end suite checks them
together. It runs from the first version of every component, not once they are finished: a
behaviour that crosses components is complete only when a scenario that covers it passes on the
`local` target.

### 12.2 End-to-end harness

The harness runs the system as it is deployed, with one substitution: **scripted buyers replace
the language model.** A scripted buyer calls the session client's tool functions (section 9.5) in
a fixed order and checks every result. Every component except the model is exercised, and every
run is repeatable.

**One scenario library, three targets.** The scenarios live in the conformance suite
(`conformance/`); the harness (`e2e/`) provides the targets.

| Target | What the harness starts | Network | Capabilities | Runs |
|---|---|---|---|---|
| `local` | Surfpool (embedded) and Kora, then the facilitator, the gate and the example resource from this repository | Surfpool, offline, with the fixtures of section 12.3 | Chain control, stack control, facilitator API, allowance | On every change, and in continuous integration on every push and pull request |
| `devnet` | Kora, the facilitator, the gate and the example resource | Devnet, with the deployed program and a funding key (section 12.6) | Stack control, facilitator API, allowance | On demand. Never a merge gate: the public network is shared and rate-limited, and its faucets cannot be scripted |
| `external` | Nothing: `stint-conformance` targets a running gate, and optionally a facilitator (section 12.6) | The target's own | Allowance, when declared (below). Every scenario that needs chain control also needs stack control, so none runs here | Against any implementation |

**Capabilities.**
- **Chain control** (`local` only): freeze and thaw a token account, and move the network's time
  forward. The harness freezes and thaws with the real `FreezeAccount` and `ThawAccount`
  instructions, as the mint's freeze authority (section 12.3, S10), and moves time with Surfpool's
  cheatcodes (T4).
- **Stack control:** the harness runs the services, so it holds their keys (the seller's wallet,
  the receiver authorizer, the facilitator's API key, the resource's admin key) and can stop,
  restart or add instances of them. In particular, it can stop the gate and start it again on the same
  address while the facilitator, its sweeper and Kora keep running (scenario 26), start it with its session
  clock running ahead of the wall clock (scenario 34), stop the facilitator, its sweeper included, and start it
  again on the same address while Kora keeps running (scenario 25), start the gate with a resource that cannot
  start, so that every `provision()` fails, report an outage of the resource to the gate (scenario 10), and close a
  session through the gate's admin port, with the resource's key or another (scenario 30).
- **Facilitator API:** the harness can call the facilitator's `/verify` with an API key (section 6.5). Always
  on `local` and `devnet`; on `external` only with `--facilitator` and `--facilitator-key`.
- **Allowance:** the facilitator accepts an allowance pull as the funding instruction (section
  10), an optional mode. The `local` and `devnet` targets have it: the harness grants an allowance from a new owner
  to a new agent key, and revokes it after. On `external`, `stint-conformance` assumes it only when given `--allowance`;
  scenarios 12 and 36 also need the harness to grant an allowance (`ScenarioContext.allowance`), with an owner key it can fund.

A scenario states the capabilities it needs (section 12.7). On a target that lacks one, it is
reported as not applicable, not as failed.

**Sessions opened directly on-chain** (scenarios 15, 16, 20 and 35). Where the harness holds the keys to do so, it
opens a session straight on the program, with no gate and no facilitator. The buyer funds the vault, and a harness key
pays the rent, so the facilitator neither sweeps the session nor closes it for its buyer (scenarios 15 and 16). The
receiver authorizer is one of two keys:
- a throwaway key, so that no gate takes the session up;
- or the gate's own, read from its offer, so that the gate may adopt the session (scenarios 20 and 35).

For scenario 20 it opens the session in a second mint that it holds, of 6 decimals like USDC, so that only the mint
differs from the gate's terms (S5).

**A closed token account** (scenarios 21 and 27). The harness closes a buyer's USDC account, or the seller's, for it: what
the account holds goes to a key of the harness, and so does its rent. The program then finds the account gone (section
4.3). The owner signs, and the harness pays the fee. The scenario claims with the instruction of section 4.3, after
recreating the account in the same transaction, and the harness gives the seller its account back when the scenario
ends, whatever happened.

**The example agent's task, scripted** (scenario 22): `stint_open_session` → `stint_send`
(subscribe to a watched account) → the harness sends a payment to that account →
`stint_receive` with `match` returns the notification → `stint_close_session` → the `paid`
reported by the close (`claimed + owed + redirected`, section 5.5) equals what the receiver gained in the
close, and `refunded` what the buyer gained in the close. The scenario makes no claim before it closes, so
`claimed` is zero and the close is the only transaction that pays the receiver; a claim made earlier would
have to be added to the receiver's gain.

A scenario sends a payment through the context's `sendUsdc` (from a buyer's token account to any
token account): the harness signs for the buyer and pays the fee. The scenario creates the watched
account before it subscribes and waits the target's `subscriptionSettleMs` (the stream acknowledges a
subscription with nothing), then reads `stint_receive` until a message about that account carries
the payment's amount, because the node sends one message per change, the account's creation
included. The stream's `slot` is asserted only on `devnet`: the local network reports the slot of the
subscription (T6). The rent payer's balance change is read from the close transaction's lamport
balances (`preBalances` and `postBalances`), which are not the token balances that T9 is about.

A buyer holds no SOL (section 9.1). A scenario whose buyer pays a fee itself gives it SOL through the context's
`fundSol`, from the harness (scenario 25).

**Status.** Every scenario is `required` or `pending`; the library records which, beside the
scenario.
- Both kinds run every time. A failing required scenario fails the run; a pending one is only
  reported.
- A behaviour is written as a pending scenario before it is built.
- A pending scenario that passes is made required in the same change, and the report flags it
  until it is. A required scenario never goes back to pending, unless the behaviour it covers is
  removed from this specification.

**Report.** Every run writes a table: scenario, target, status, result (pass, fail, pending, not
applicable) and duration. Continuous integration publishes it as the job summary. When a scenario
fails, the logs of every service for that run are kept with the report.

**Isolation.** Every scenario uses fresh buyer keys and new sessions. All scenarios run
concurrently, each in one of three groups, set by what it changes:

| Group | What the scenario changes | Scenarios | Runs on |
|---|---|---|---|
| Shared | Nothing another scenario uses | All others | The run's common stack |
| Own stack | It stops, restarts, adds or reconfigures a service, or changes the seller's accounts | 10, 11, 23–28, 33, 34 | A stack of its own on the run's network: Kora, the facilitator, the gate and the example resource, with their own keys and seller wallet |
| Own network | It moves the network's time | 31 | A Surfpool and a stack of its own |

Moving the network's time affects every session on that network and cannot be undone, hence the
third group.

On `devnet` and `external` the network's RPC is shared and rate-limited, and every own stack adds
its own traffic. There the harness caps how many scenarios run at once, with a configurable limit.
`local` has no cap.

**Measuring money.** Shared scenarios pay the same receiver at the same time, so no scenario
measures an account's balance over a period. It computes the changes from the token transfer
instructions recorded in its own sessions' transactions, not from the transactions' balance
metadata (T9).

**Timing.**
- Scenarios run in real time, on a network whose clock follows the wall clock (section 12.3), with
  short terms: `minSeconds` of 5 s or less, and a short `idleCloseSeconds`. The timing tolerance of
  section 12.6 applies.
- Moving the network's time forward is used only where a scenario needs a long horizon
  (scenario 31). It requires the gate's session clock to follow the network (section 7.3).

### 12.3 Local network fixtures

Surfpool runs **offline**, embedded in the harness's process. Nothing is fetched from another
network during a run, so no remote request can fail a transaction. Kora is configured with free
pricing and its `Mock` price source, so it makes no outside request either (T7).

It **produces blocks on a clock**, with a 400 ms slot time, as a public network does. The harness
sets both explicitly:
- Surfpool's clock advances by the slot time with each block (T3).
- Its embedded library defaults to one block per transaction with a 1 ms slot (T3). In that mode
  the chain's clock would barely move between transactions, `paid_until` would never arrive, and
  every expiry scenario would fail.
- In clock mode the chain's clock follows the wall clock. It falls behind when blocks are late,
  which the gate's `AtExpiry` retry already handles (section 7.3).

Before the first scenario, the harness writes:
- the USDC mint at its devnet address (section 3.4: SPL Token, 6 decimals), with harness keys as
  its mint authority and its freeze authority. Balances are minted by ordinary transactions, and
  freeze scenarios use the real `FreezeAccount` instruction (S10);
- the Stint program, built from this repository, at its program ID;
- the Subscriptions & Allowances program at its devnet address (section 10), from a copy cached
  outside version control. When the cache is empty, the copy is fetched from devnet before the
  run starts and checked against a pinned hash, so the run itself stays offline. The program's client
  comes from its vendored IDL, and a real pull runs on the copy (scenario 12), which answers section 14,
  question 6;
- the common stack's keys, funded with SOL: Kora's fee payer, the rent payer, the receiver
  authorizer and the seller's wallet, whose associated token account is created. An own stack's
  keys are written the same way when it starts (section 12.2), and so are each scenario's buyer
  keys, which also receive USDC.

Every component is configured with the devnet identifiers (program IDs, the mint, the network
identifier) and the URLs of the local services. A configuration that passes locally therefore
differs from devnet's only by its URLs and its keys (section 14, question 7 is the one exception
that could arise).

Surfpool applies cheatcodes outside its transaction queue, so the two can race (T5). The harness
therefore waits for a new slot after its setup, and after every cheatcode a scenario sends,
before the next step.

### 12.4 Testability requirements

These let the harness run the services. They are part of each component's interface.

- **Start and stop.** The facilitator, the gate, the gate proxy and the example resource each
  export `start(config)`, which resolves to their URLs and a `stop()`. Port 0 picks a free port.
  The command-line entry points wrap `start`. The harness runs these services in its own process,
  and Kora as a child process.
- **Configuration is passed in.** No service reads a fixed path or a fixed port. Keys are passed
  as values or as paths.
- **Every timer a scenario exercises is configurable:** the gate's `idleCloseSeconds`, margin and
  retry back-off; the facilitator's two sweeper intervals; the client's `topUpAheadSeconds` and
  `inactivityCloseSeconds`. The facilitator's `start` also returns a `sweepOnce()`, which runs one
  sweep immediately, and a `recoverOnce()`, which runs one pass over the ended sessions (section 6.4).
- **Clocks are injectable:** the gate's session clock and token clock (section 7.3), the client's
  timers, and the facilitator's clock, which runs the sweeper and the top-up margin of section 5.4.
- **Health and logs.** Each service answers a health check, and writes structured logs to a
  destination named in its configuration.
- **The example resource** takes its node endpoint from its configuration, so it streams from
  Surfpool locally.

### 12.5 What the local network does not reproduce

These hold for Surfpool at the release the implementation plan pins, and are re-checked on every
upgrade.

| Difference | Effect on the scenarios | Covered by |
|---|---|---|
| Commitment levels are simulated: account reads and account subscriptions return the latest state at any commitment (T6) | The delay before `confirmed`, which the gate's margin and the facilitator's 10 s top-up margin allow for, does not occur | The `devnet` target |
| Account notifications carry the slot at which the subscription was made (T6) | The `slot` of the example stream's `account` messages (section 8) is not meaningful locally; scenario 22 asserts on it, on the devnet target only | The `devnet` target |
| One node, no network latency, no other traffic | Expired blockhashes, retries and rate limits are rare | The `devnet` target |
| The USDC mint's authorities are harness keys | Freeze scenarios run locally only: on `devnet`, the mint's freeze authority (S10) is a key the harness does not hold | — |
| A transaction's `preTokenBalances` is truncated to the length of its `postTokenBalances` (T9) | Balance metadata is not used: token balance changes are computed from the transfer instructions | The `devnet` target |
| The feature gate `disable_sbpf_v0_v1_v2_deployment` is disabled, so programs built for older SBPF versions can be deployed | The Subscriptions program copy deploys and runs locally (section 14, question 6), but a program devnet would refuse to deploy could still deploy locally | The `devnet` target |

### 12.6 Conformance suite

```
stint-conformance --gate <url> [--facilitator <url> [--facilitator-key <key>]] [--rpc <url>] [--allowance]
```

It runs the scenarios of section 12.7 whose capabilities the target offers. `--facilitator-key` is
an API key of that facilitator, which `/verify` requires (section 6.5); `--allowance` declares that
the target accepts allowance funding. It also has a client mode, run against a reference gate.

**Prerequisites** for the `devnet` and `external` targets (the `local` target sets these up
itself):
- a gate configured with a test offer: `minSeconds` of 5 s or less, a short `idleCloseSeconds`, and, on
  a network whose blockhashes last less than 60 s, a `maxTimeoutSeconds` below that lifetime (T10);
- a funding key with SOL and the offer's asset on the target network, which it uses for nothing but
  funding and fees. The harness derives every other key it needs from one seed, so the keys of any
  earlier run are known without a record. It creates the keys that each scenario, and on `devnet` each
  stack, needs, and funds them from the funding key, which is the fee payer of its own transactions
  (S14), since some buyers hold no SOL. Before a run, and again after it, the harness cleans up: it
  closes every session still open, of the USDC mint, that one of its keys opened or paid the rent of, including
  those left open when a scenario stopped its stack or a run ended abnormally, and returns what its keys
  hold to the funding key. It also revokes the delegations those keys granted and closes their Subscription
  Authorities, whose rent returns to them before their balances go back to the funding key. The second mint of
  scenario 20 is derived from the seed too, as its own mint authority: the first run that needs it creates it, with the
  seller's token account for it, and both are kept for later runs. The scenario closes its own session in that mint and
  gives back the buyer's account for it. A session that names one of its keys only as its receiver is reported and left
  alone: an open is signed by its `authority` and `rent_payer` only (section 4.3), so anyone may name the
  seller, for as long as they choose to pay for, and such a session is its opener's to close. A close is a
  `Standard` close (section 4.3) signed by the session's authority,
  or, when the harness does not hold that key, by the session's `receiver_authorizer`. So that nothing is left waiting, the same transaction first recreates the seller's `receiver_token` if
  it is closed (S7, S13), and the buyer's refund account when the close is made before `paid_until`: from
  then on, a residual owed to a closed refund account goes to the receiver (section 4.3). A session that
  has ended while a share waits gets a `claim` in place of the close, with both accounts recreated first. The clean-up
  starts from the keys alone, so it is the same after any run, and after none. The harness holds neither
  the authority nor the receiver authorizer of a session that an outside key opened with one of its keys as
  rent payer: from the session's `paid_until` on, anyone may close it (section 4.3), so the funding key,
  which pays the fees, signs that close. Before then the clean-up reports the session. A run does not
  start when its start-up clean-up fails, unless it is given `--force`;
- the network's RPC URL.

**Timing tolerance:** a timed condition passes within 5 s (`confirmed` commitment plus the gate's
reaction), unless stated otherwise.

### 12.7 Scenarios

**Needs:** "—" runs on every target; "Chain", "Stack" and "Allowance" are the capabilities of
section 12.2.

| # | Scenario | Needs | Pass condition |
|---|---|---|---|
| 1 | Open, connect, close early | — | Refund = deposit − due; the receiver receives due, across claims and the close |
| 2 | Close before `minSeconds` | — | `minSeconds` charged |
| 3 | Expiry | — | Forwarding stopped within 5 s of `paidUntil`; the close confirmed and `4402` sent within 30 s |
| 4 | Top-up before and after expiry | — | Extended; then refused |
| 5 | A payment with wrong terms; with a wrong amount; with a Memo instruction appended after `stint.open`, outside the layout of section 5.3 | — | `402` with the reason (`invalid_terms`; `invalid_amount`; `unexpected_instruction`); no session on-chain |
| 6 | Failed payment | — | `402`, and no session created |
| 7 | Unilateral on-chain close | — | Connection dropped (`4410`) within 5 s |
| 8 | Token: expired, wrong `aud`, wrong `purpose`, replayed | — | `401` each time |
| 9 | Disconnect past the grace period; reconnect within it; never connect | — | Closed and refunded; kept; closed and refunded |
| 10 | Resource outage: an outage reported to the gate while a connection is open; then an open on a gate whose resource cannot start | Stack | The connection is dropped (`4503`) within 5 s. Each session is closed with `WaiveMinimum` by the receiver authorizer: the receiver is paid `rate × elapsed` alone and the buyer refunded the rest. The open is answered `503 resource_unavailable` with the close's `paid`, `refunded` and `transaction` |
| 11 | Two gate instances, reconnecting elsewhere | Stack | Not closed |
| 12 | Allowance funding | Allowance | Pulled from the owner; refunded to the owner; refused over the cap |
| 13 | Payment whose `accepted` differs from the offer by one byte; `x402Version` 1 | — | Refused (`invalid_payment_requirements`; `invalid_x402_version`); no session |
| 14 | The same payment sent twice | — | The same session reported twice; one session on-chain; the second answer changes nothing at the gate (its idle timer keeps running from the first) |
| 15 | Sponsored close through `closeUrl`, built only from what `GET /close` returns | — | Closed and refunded. A session whose rent payer is not one of this facilitator's keys (opened directly on-chain with a harness rent payer) is refused |
| 16 | Close by an unrelated key after `paid_until`, on a session opened directly on-chain whose receiver authorizer and rent payer are harness keys, so that no gate or sweeper closes it first | — | Succeeds: the receiver is paid, the remainder refunded, the rent returned to the harness's rent payer |
| 17 | Top-up for an unknown session | — | `unknown_session` |
| 18 | *(on `external`, only with `--facilitator` and `--facilitator-key`; otherwise not applicable)* Fee payer or rent payer in a forbidden position | — | Refused (`payer_misuse`) |
| 19 | *(on `external`, only with `--facilitator` and `--facilitator-key`; otherwise not applicable)* `/verify` of a valid open | — | No change on-chain |
| 20 | A session opened directly on-chain with the gate's terms but another mint (S5) | — | `403` on connect; not adopted |
| 21 | The buyer closes its refund account, then asks the gate to close its session | — | The close is answered `200`: the receiver is paid, and the refund waits, with the amounts of a close at that moment. The connection is dropped with `4410`. A claim that recreates the account first, in the same transaction, refunds the buyer; the session and the vault are closed, and the rent returns to the rent payer |
| 22 | The example agent's task, scripted (section 12.2) | Stack | `stint_receive` returns the payment to the watched account (on `devnet`, with a `slot` at or after the payment's); `paid` and `refunded` equal the balance changes recorded in the session's close; the session account is closed and the rent payer's balance rises by exactly what the session account and the vault held, read from the close's own metadata |
| 23 | The gate restarts with a session open: one session connected, to which the buyer reconnects after the restart, then tops it up through the gate; a second, opened just before the restart, to which nobody connects | Stack | Timers restored from the chain. A top-up asked for without a payment is answered `402` once the gate has restored the first session, and the paid top-up `200`; the first session is not closed early, and settles at its new `paidUntil` as in scenario 3. The gate closes the second with `Standard` once `idleCloseSeconds` have passed from the restore, before its `paidUntil`, and the buyer is refunded the rest |
| 24 | The gate is unreachable when the buyer closes | Stack | The client's fallback (section 9.3) closes through `closeUrl`; refund as in scenario 1 |
| 25 | The gate and the facilitator are unreachable when the buyer closes | Stack | With SOL on the authority: a unilateral close, refunded as in scenario 1. Without: the session runs to expiry |
| 26 | An expired session that nobody closes (the gate is stopped) | Stack | The sweeper closes it with `AtExpiry`: the receiver is paid, the rent returns to the rent payer |
| 27 | The seller has closed its `receiver_token` when the buyer closes its session | — | The close refunds the buyer at once, and the seller's share waits. A claim that recreates the account first, in the same transaction, pays the seller, and the rent returns to the rent payer |
| 28 | A freeze (S10) of an account that a close uses: the receiver's; in a second session, the vault; in a third, which runs to its end with a stray base unit in its vault, the refund account | Chain | The receiver's: the buyer is refunded at once, a claim is refused (`NothingToClaim`) while the account is frozen, and pays the seller after the thaw. The vault: the close ends the session and nothing moves; after the thaw, a claim pays both what they were due at the close. The refund account: the close at expiry pays the stray unit to the receiver, and nothing waits. The rent returns to the rent payer each time |
| 29 | The buyer's process stops with a session open, then restarts: with the same store; and, in a second session, with no store but with an `rpc` | — | The restarted client finds the session (from the store; by a chain lookup) and closes it; refund as in scenario 1 |
| 30 | The resource closes a session through the gate's admin port, while a connection is open | Stack | A command without the resource's key is refused (`401`) and changes nothing. With the key, the answer is `200` with the close's `paid`, `refunded` and `transaction`; the connection is dropped (`4503`) within 5 s; the session is closed with `WaiveMinimum` by the receiver authorizer: the receiver is paid `rate × elapsed` alone and the buyer refunded the rest |
| 31 | A session bought for `maxSeconds`, with the network's time moved forward to its end | Chain, Stack | Forwarding stops and the session settles with `AtExpiry` within the timing tolerance, measured on the network's clock |
| 32 | A duration below `minSeconds`; above `maxSeconds`; a top-up that would take the session past `maxSeconds` | — | `400 invalid_duration` each time; nothing signed, nothing on-chain |
| 33 | The reply to an open's settlement is lost after the transaction lands: a proxy run by the harness, between the stack and the network, forwards the transaction and drops the reply | Stack | Exactly one session on-chain, charged once; the client ends up with that session, from a retried settlement (section 5.5) or by polling after `settlement_pending` (section 9.3) |
| 34 | A top-up lands while the gate is closing at expiry: the gate's session clock runs 5 s ahead, so its `AtExpiry` close fails with `NotExpired`, and the authority tops up on-chain meanwhile | Stack | The gate resumes forwarding and resets its end timer; the session continues to the new `paidUntil`, and the top-up counts |
| 35 | A session opened directly on-chain with the gate's terms, mint and receiver authorizer, and a harness key as rent payer, then a connect (the valid counterpart of scenario 20) | — | The connection is accepted and the gate adopts the session; the buyer's close through the gate settles it, refunded as in scenario 1, with the rent returned to the harness's rent payer |
| 36 | The allowance owner closes the agent's session: a session funded by an allowance, with a connection open, closed by the allowance's owner before `paid_until` | Allowance | The close is a `Standard` close signed by the owner: the receiver is paid `max(min_seconds, elapsed)`, and the owner is refunded the rest. The connection is dropped (`4410`) within 5 s |

## 13. Not built

- A remote-browser resource. The adapter interface supports it.
- The `exact` fallback entry. It is specified in section 5.6.
- A shared hosted facilitator. The image makes it a deployment.
- A store for settlement records that survives restarts and is shared by the facilitator's instances (section 6.5). The
  facilitator takes one through its interface; this repository has only the in-memory one, which a restart empties.
- Token-2022 mints.
- Mainnet deployment.
- A facilitator fee paid by the buyer.
- The program itself acting as allowance delegate, which would limit where an allowance can be
  spent.

## 14. To confirm during implementation

| # | Question | Fallback |
|---|---|---|
| 1 | Does `@x402/core` (TypeScript) register a third-party scheme on client, resource server and facilitator, and declare its payment flow? | Implement the v2 handshake directly: the headers `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE` and `PAYMENT-RESPONSE`, and the facilitator calls |
| 2 | Does Kora sign as fee payer for transactions where another signer (the rent payer) funds account creation inside our program? Its source applies the program allowlist and the fee-payer policy to the simulated inner instructions (section 6.2): confirm this at run time | The facilitator signs as fee payer without Kora |
| 3 | Can an allowance pull and `stint.open` share one transaction, through Kora, and what are the pull instruction's exact name and accounts? | Allowance funding stays disabled; direct funding remains |
| 4 | Do the x402 TypeScript SDK and Kora accept version 0 transactions? | Legacy transactions |
| 5 | Does Kora's TypeScript client work with the `@solana/kit` major version the plan pins? Its published releases declare earlier Kit major versions as peer dependencies | Call Kora's JSON-RPC interface directly |
| 6 | Does Surfpool, offline, run the Subscriptions program from a copy written at its devnet address, and accept the USDC mint written at its devnet address with harness keys as its authorities (section 12.3)? | Fork devnet, with those accounts preloaded from a snapshot |
| 7 | Does any component, such as the x402 SVM SDK or Kora, compare the node's genesis hash with the network identifier (`solana:EtWT…`)? If so, which genesis hash does offline Surfpool report? | The `local` target configures the network identifier from Surfpool's genesis hash |
