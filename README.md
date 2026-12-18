<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/readme-header-dark.svg">
    <img src="brand/readme-header.svg" alt="Stint: rent time on live connections, get the rest back" width="100%">
  </picture>
</p>

Stint is an open-source payment layer that lets AI agents rent time on long-lived connections, and
get back what they don't use:
1. An agent pays once over [x402](https://www.x402.org) to open a time-boxed session.
2. A Solana program releases the payment to the seller as time elapses.
3. If the agent closes the session early, the unused remainder is refunded on-chain.
4. An owner can fund the agent's sessions from an allowance of the Solana Foundation's Subscriptions & Allowances
   program: a budget per period, enforced on-chain, which the agent cannot raise.

**Try it:** the [live demo](docs/live-demo.md) runs a session in Claude Desktop against a seller on devnet, with nothing
to build: download the extension, fund the agent's wallet with test USDC, and rent time on a live stream.

<p align="center">
  <a href="https://youtu.be/PBlbQeD2K1M"><img src="docs/media/readme-demo.gif" alt="An animated illustration of the Stint panel in Claude Desktop: the agent's wallet holds USDC only, with its limits in code; the x402 exchange (POST /sessions, 402 Payment Required, PAYMENT-SIGNATURE, 201 Created); the paid time; a wallet log with a launch, a top-up and a close; and 0.156 USDC refunded at the close, 44 s used of 200 s" width="720"></a>
  <br>
  <sub>An illustration of a real run on devnet, from the demo video.</sub>
</p>

## Demo

| The demo video | The slides |
|---|---|
| [![The Stint demo video](docs/media/video-thumbnail.png)](https://youtu.be/PBlbQeD2K1M) | [![The Stint slides](docs/media/deck-cover.png)](docs/media/stint-deck.pdf) |

| In Claude Desktop, paid from the agent's wallet | Funded by an owner's allowance |
|---|---|
| <a href="docs/live-demo.md"><img src="docs/media/readme-panel-wallet.png" alt="The Stint demo panel in Claude Desktop after an early close: paid 0.044 USDC, refunded 0.156 USDC, the agent's wallet log, the x402 exchange of the last top-up, and the session's links on Solana Explorer" width="400"></a> | <a href="docs/live-demo-allowance.md"><img src="docs/media/readme-panel-allowance.png" alt="The Stint allowance demo panel in Claude Desktop: the owner's address and USDC, the agent holding no USDC and no SOL, the allowance at 0.200 of 0.200 USDC pulled this period, a running session, and a top-up refused on-chain because the allowance for this period is used up" width="400"></a> |
| Closed early: the seller is paid 0.044 USDC for the time used, and 0.156 USDC goes back to the agent's wallet. | The cap for this period is used up: the program refuses the next pull, and the panel says why. |

- **Live demo:** [stint-demo.lxfoundry.ai](https://stint-demo.lxfoundry.ai), a seller on devnet that sells a live
  stream of Solana account changes over WebSocket, at 0.001 USDC a second. Run a session against it in Claude Desktop
  with the extension from the [latest release](https://github.com/lxfoundry/stint/releases/latest), following the
  [live demo guide](docs/live-demo.md).
- **Allowance demo:** the same session, funded by an owner's allowance instead of the agent's own USDC, with the
  extension from its [release](https://github.com/lxfoundry/stint/releases/tag/claude-demo-allowance-v0.1.0), following
  [the allowance guide](docs/live-demo-allowance.md).
- **On devnet:** the program
  [`5iCYPqLjCWw5KzQTU6NBUhR2hxg5SWGmS1ctUn3qESvr`](https://explorer.solana.com/address/5iCYPqLjCWw5KzQTU6NBUhR2hxg5SWGmS1ctUn3qESvr?cluster=devnet).

## How it works

Stint changes three steps of the x402 flow: the offer is a price per second, the payment and the session's opening
are one transaction, and a gate in front of the connection ends it when the paid time ends.

<p align="center">
  <img src="docs/media/readme-slide-flow.png" alt="Three changes to the x402 flow: request, 402, pay, access. On the 402, a scheme for time: the offer carries a price per second, the time bought, a minimum and a maximum (scheme elapsed). On payment, one transaction: the agent's USDC moves into the session's vault and the session opens, and Kora pays the fee, so the agent holds only USDC. At the connection, a gate: it checks the session on Solana, opens the WebSocket, and drops the connection with close code 4402 when the paid time ends" width="720">
</p>

The messages of one session, from the offer to the refund:

```mermaid
sequenceDiagram
  participant A as Agent (session client)
  participant G as Gate (seller)
  participant F as Facilitator (+ Kora)
  participant P as Stint program
  participant R as Resource
  A->>G: POST /sessions?seconds=100
  G-->>A: 402 Payment Required (elapsed offer)
  A->>G: POST /sessions?seconds=100 + PAYMENT-SIGNATURE (open)
  G->>F: /verify, /settle (open)
  F->>P: open (deposit into the session's vault)
  G-->>A: 201 {session, paidUntil, wsUrl}
  A->>G: WebSocket connect + connect token
  G->>R: forward (signed assertion)
  R-->>A: data, through the gate, until the paid time ends
  A->>G: POST /sessions/:id/close + close token
  G->>F: /settle (close)
  F->>P: close (pay the time used, refund the rest)
  G-->>A: 200 {paid, refunded}
```

When the agent closes early, the program pays the seller for the time used and refunds the rest, in one transaction:

<p align="center">
  <img src="docs/media/readme-slide-close.png" alt="Closing early: the program refunds what is not used, in one transaction enforced by the Solana program. A bar split into time used and time left: the seller is paid for the time used, at least the minimum it set; the agent is refunded the rest, back to the account the deposit came from" width="720">
</p>

## What Stint provides

| Part | Where | What it does |
|---|---|---|
| The Solana program | [`programs/stint`](programs/stint) | Holds each session's deposit in a vault of its own and settles it by the chain's clock: `open`, `top_up`, `claim`, `close`. Deployed on devnet, built verifiably |
| The `elapsed` x402 scheme | [`@lxfoundry/stint-x402`](packages/x402) | The offer (a price per second, the time bought, a minimum, a maximum), the payment transaction, its checks, and the session token |
| The facilitator | [`@lxfoundry/stint-facilitator`](apps/facilitator) | Checks each payment against its offer before anything is signed, settles it through Kora, which pays the fees, keeps a record of each settlement, closes expired sessions, and closes a session for a buyer with no SOL |
| The gate | [`@lxfoundry/stint-gate`](packages/gate) | Middleware in front of a long-lived connection: sells sessions, checks each one on Solana, and ends the connection when the paid time ends |
| The client | [`@lxfoundry/stint-client`](packages/client) | Opens, tops up and closes sessions, with spending limits enforced in code, whatever a seller offers or a model asks |
| The MCP server | [`@lxfoundry/stint-mcp`](packages/mcp) | Gives any MCP host the session tools |
| Allowance funding | [Allowance funding](#allowance-funding) | An owner grants an agent a budget per period with the Subscriptions & Allowances program. Each open and top-up is pulled from it, refunds go back to the owner, and past the period's cap the program refuses the pull |
| The program's client | [`@lxfoundry/stint-program-client`](packages/program-client) | Generated from the program's interface with Codama, on `@solana/kit` |
| Examples | [`examples/`](examples) | A seller deployment, a session in Claude Desktop, an agent, and the stream it sells |

All of it is MIT licensed. The packages are workspace packages of this repository; none is published to a registry.

Brand assets and usage rules: [`brand/`](brand/README.md).

## Status

Stint works end to end on Solana devnet, released as
[v0.1.0](https://github.com/lxfoundry/stint/releases/tag/v0.1.0). Payments and their refusals, early closes and
refunds, expiry, top-ups, fallback closes, session tokens and allowance funding pass the end-to-end scenarios of the
[specification](docs/specs/stint-system.md) (section 12.7) on a local network and on devnet; "Running the scenarios on
devnet" lists them. What a production release still needs is tracked as issues (see
[Before a production release](#before-a-production-release)).

Working today: the Solana program, deployed on devnet (`open`, `top_up`, `claim`, and `close`,
which pays the seller for the time used, or for the whole paid time once it has run out, and refunds the rest); the
x402 `elapsed` scheme; the facilitator with its sweeper and its sponsored close (a buyer with no SOL closes its
session through the facilitator when the gate cannot), the gate with its timers, the client library, which falls back
on the facilitator's sponsored close, then on a close of its own when it has a node and SOL, an MCP server and an
example agent, and funding from an allowance: an agent's opens and top-ups pulled from an owner's recurring
delegation, which `pnpm stint allowance` grants, checks and revokes, and with which the owner can close its agent's
sessions.
A session ends by itself: the gate drops its connection with `4402` when the paid time runs out, closes a session
that nobody connects to, and for a session that another party closed, stops forwarding at once and drops its
connections once it has looked the close up (within about 2 s); the sweeper closes an expired session that nobody
closed, if it names the facilitator's own rent payer. A buyer can top up a session before its paid time runs out,
which moves its end; a session whose paid time has run out cannot be extended. The facilitator refuses a payment that
does not match its offer with its reason before anything is signed, and keeps a record of each settlement, so that a
payment sent twice is settled once and answered twice. The gate refuses a session token that has expired, names
another audience or purpose, or was used before, and adopts a session opened directly on-chain on the seller's terms
when its buyer connects; one in another mint is refused. When the resource fails, or cannot start for
a session just paid for, the gate closes the session without the minimum charge, so the buyer pays only for the time
served. A resource can also end a session through the gate's private admin port, with the same waiver. A gate that
restarts restores from the chain the sessions still running on its terms, with their timers, and closes those whose paid
time ran out meanwhile. The [plans](docs/plans/README.md) record how each stage was
built.

A close always ends the session, and the charge stops there. If a party's USDC account is closed or frozen at that
moment, the other party is paid at once, and the first one's share waits in the program: the answer to the close says how
much, and until when. Its owner collects it once the account can receive it, with `pnpm stint claim` ([Claiming what
waits](#claiming-what-waits)). After 30 days for a closed account, or a year for a frozen one, the other party can claim
the share too, so that a share nobody comes back for does not lock the session's accounts for ever. The facilitator
recovers its rent the same way: once a day, it claims on the ended sessions whose accounts that closes.

### Before a production release

The remaining scenarios of the specification, and what a deployment beyond devnet needs, are tracked as issues in
the [Production release](https://github.com/lxfoundry/stint/milestone/1) milestone, with a checklist in
[#44](https://github.com/lxfoundry/stint/issues/44).

| Area | What is missing | Scenario | Issue |
|---|---|---|---|
| Scale and restarts | Run a seller's gate as several instances | 11 | [#35](https://github.com/lxfoundry/stint/issues/35) |
| Scale and restarts | A client state store, and recovery of leftover sessions at start-up | 29 | [#37](https://github.com/lxfoundry/stint/issues/37) |
| Scale and restarts | Follow a payment whose settlement is pending, in the gate and in the client | 33 | [#38](https://github.com/lxfoundry/stint/issues/38) |
| Test harness | Move the network's time forward in the local harness | 31 | [#39](https://github.com/lxfoundry/stint/issues/39) |
| Production | A settlement store that survives restarts and is shared by facilitator instances | — | [#40](https://github.com/lxfoundry/stint/issues/40) |
| Production | The facilitator's limits: per API key, rate limits, seller allowlist, sponsorship policy | — | [#41](https://github.com/lxfoundry/stint/issues/41) |
| Production | Mainnet: upgrade authority, configuration, and an independent security review | — | [#42](https://github.com/lxfoundry/stint/issues/42) |
| Production | The gate as a proxy: a Docker image with assertions, a JWKS and signed webhooks | — | [#52](https://github.com/lxfoundry/stint/issues/52) |
| Production | The facilitator's Docker Compose stack, with Kora and a configuration template | — | [#53](https://github.com/lxfoundry/stint/issues/53) |
| Production | Publish the packages to a registry | — | [#54](https://github.com/lxfoundry/stint/issues/54) |

Scenarios 28 and 31 need controls that only a local network offers, a mint's freeze authority and moving the network's
time, so the devnet run reports them as not applicable. Out of scope, as section 13 of the specification states: a
remote-browser resource, Token-2022 mints, and a facilitator fee paid by the buyer.

## Development

The toolchain is pinned in `CLAUDE.md` (section "Toolchain") and checked by
`scripts/check-toolchain.sh`. On Windows, work inside WSL 2.

    anchor build                              # build the program
    cargo test -p stint                       # program unit tests
    pnpm install
    pnpm generate:client                      # regenerate the program client after an interface change
    pnpm --filter @lxfoundry/stint-subscriptions-client run generate   # regenerate the Subscriptions client from its pinned IDL
    scripts/fetch-subscriptions-program.sh    # fetch and check the Subscriptions program copy, once
    pnpm test                                 # unit and integration tests of every package but e2e
    pnpm test:e2e                             # the e2e package's tests, each file starting a local network
    pnpm e2e:local                            # end-to-end scenarios on the local target
    pnpm e2e:local --only=4,34                # only the scenarios named
    pnpm e2e:devnet                           # the same scenarios on devnet (needs .env.devnet and a deployed program)
    pnpm e2e:devnet funds                     # the address to fund for it, and what that address holds
    pnpm e2e:devnet clean                     # the clean-up alone
    pnpm stint allowance grant|status|revoke|close  # an owner's allowance for an agent (see Allowance funding)
    pnpm stint claim                          # what a closed session still owes (see Claiming what waits)

The end-to-end report is written to `e2e/report/report.md`; after a run with `--only`, it lists only the
scenarios named.

## MCP server

`@lxfoundry/stint-mcp` serves the session tools over MCP, on stdio, for any MCP host. It is configured
by environment variables, and refuses to start without the caps:

| Variable | Meaning |
|---|---|
| `STINT_KEYPAIR_PATH` | The absolute path of a Solana CLI keypair file, a JSON array of 64 bytes (`~` is not expanded). Required |
| `STINT_MAX_RATE` | The highest rate accepted, in base units per second. Required |
| `STINT_MAX_PER_SESSION` | The most one session may lock, in base units. Required |
| `STINT_BUDGET_AMOUNT`, `STINT_BUDGET_PERIOD_SECONDS` | The most locked across sessions per period. Required |
| `STINT_MAX_MIN_SECONDS` | The highest minimum charge accepted. Default 300 |
| `STINT_SELLERS`, `STINT_PROGRAMS`, `STINT_NETWORKS`, `STINT_ASSETS` | Optional allowlists, comma-separated (`mint:decimals` for assets) |
| `STINT_ALLOWANCE_OWNER`, `STINT_ALLOWANCE_NONCE` | Optional. The address of an owner whose allowance funds every session ([Allowance funding](#allowance-funding)), and the nonce that names its delegation (default 0). The nonce needs the owner |
| `STINT_RPC_URL` | Optional. A Solana node's http or https URL. With it the client reads the chain: it checks an allowance before it signs, and `stint_allowance` reports it. The URL may carry an API key, so its user info, path, query and fragment are never printed; an error may still name its scheme and host |

Every limit is enforced by the client's code, whatever a seller offers or the model asks. The agent's
key holds USDC and no SOL; funded from an allowance, it needs no USDC. When the host disconnects, or the process
is stopped, every session still open (and any open still in flight) is closed first, so the unused part of each
deposit comes back. The server waits at most 90 s for that, and then exits with an error.

Register it with an MCP host as a command, from the repository root. For Claude Code:

    claude mcp add stint \
      --env STINT_KEYPAIR_PATH=$HOME/.config/stint/agent.json --env STINT_MAX_RATE=5000 \
      --env STINT_MAX_PER_SESSION=600000 --env STINT_BUDGET_AMOUNT=2000000 --env STINT_BUDGET_PERIOD_SECONDS=3600 \
      -- "$PWD/node_modules/.bin/tsx" "$PWD/packages/mcp/src/cli.ts"

stdout carries the protocol, so the entry point writes nothing else to it. Run the host inside WSL on
Windows, where the toolchain lives.

## Example agent

`examples/agent` gives the session tools to a Claude model through the Anthropic SDK's tool runner, at low
effort, with server-side fallback, and lets it watch a token account on the example stream until a
payment arrives. It takes the same `STINT_*` variables as the MCP server, plus `ANTHROPIC_API_KEY`,
`STINT_GATE_URL` and `STINT_WATCH_ACCOUNT`:

    pnpm e2e:serve:devnet    # starts a stack on devnet, prints the gate's URL and a watched account, pays it every 30 s
    pnpm --filter @lxfoundry/stint-example-agent start

`serve` prints `gateUrl` and `watchedAccount`: copy them into `STINT_GATE_URL` and `STINT_WATCH_ACCOUNT`. The
agent stops once it has worked out the last payment from two consecutive messages about the account.

`STINT_KEYPAIR_PATH` names a keypair file made for the agent that holds devnet USDC and nothing else, or nothing
when an allowance funds it: do not point it at the key that deploys the program or at the harness's funding key.
Every spending limit is enforced by the client's policy in code. The stream's messages reach the model as data and
cannot raise one. Every session is closed before the agent returns, whatever happened.

## Allowance funding

An owner can fund an agent's sessions from a budget instead of putting USDC on the agent's key. The owner grants the
agent's key a recurring delegation on the Solana Foundation's Subscriptions & Allowances program: an amount per
period, a period length and an expiry, which the program enforces on-chain. The agent then pays each open and top-up
by pulling from the owner's USDC account, in the same transaction as the open or the top-up, and its key needs no USDC
or SOL. When a session closes early, the unused part goes back to the owner's account.

<p align="center">
  <img src="docs/media/readme-slide-allowance.png" alt="A budget the agent cannot raise: the owner's allowance is a cap per period, split into pulled this period and left in the cap. 1, granted once: the owner sets a cap per period with the Solana Foundation's Subscriptions and Allowances program. 2, pulled from it: each open and top-up is pulled in the same transaction, and an early close refunds the owner. 3, refused past it: the program refuses the pull, so no session opens" width="720">
</p>

The owner grants, checks and revokes, and closes its agent's sessions, with `pnpm stint allowance`, from the repository
root (inside WSL on Windows). The node is read from `STINT_RPC_URL`, not from the arguments, because an RPC URL may
carry an API key; the command prints none of the URL's user info, path, query or fragment, though an error may still
name its scheme and host. It works on devnet only: it checks the node's genesis hash before it sends anything. The owner's keypair is given by its
absolute path (`~` is not expanded; the shell expands `$HOME`):

    export STINT_RPC_URL=https://api.devnet.solana.com
    # 0.3 USDC (300000 base units) every hour, until the expiry
    pnpm stint allowance grant --keypair "$HOME/.config/stint/owner.json" --agent <agent address> --per-period 300000 --period 3600 --expires 2030-01-01T00:00:00Z
    pnpm stint allowance status --owner <owner address> --agent <agent address>
    pnpm stint allowance revoke --keypair "$HOME/.config/stint/owner.json" --agent <agent address> --close-authority
    pnpm stint allowance close --keypair "$HOME/.config/stint/owner.json" --agent <agent address>

`status` prints how much of the period's cap has been pulled, how much is left, when the period ends (Unix seconds)
and the owner's USDC balance, or `no such allowance`. To fund an agent from the allowance, give the MCP server or the
example agent `STINT_ALLOWANCE_OWNER` (and `STINT_ALLOWANCE_NONCE` if the grant named one); the client library takes
`allowance: { owner, nonce? }`. With `STINT_RPC_URL` (the library's `rpc`) the client checks the allowance before it
signs; without it, a payment the allowance cannot fund is refused by the facilitator instead. Every spending limit of
the client's policy still applies on top of the allowance's cap.

`close` ends the agent's open sessions that the owner funds, before their paid time runs out; `--session <address>`
closes only that one. It ends the sessions from every grant of this owner, since a session records the agent and the
owner, not the delegation that funded it. The seller is paid for the time used, at least the minimum, and the rest
returns to the owner. To stop an agent, revoke first, then close: revoking stops new sessions and top-ups, and closing
ends the running ones.

What an owner needs to know:
- The owner pays the grant's fee and the rent of the accounts it creates: about 0.004 SOL for a first grant, which
  creates two, a Subscription Authority and the delegation. When the owner's Subscription Authority for USDC already
  exists, a grant creates the delegation alone, and the owner pays only its rent. Revoking closes the delegation and
  `--close-authority` the Subscription Authority too: their rent returns to the owner. `--close-authority` also removes
  the Subscription Authority's approval on the owner's USDC account, which a grant sets with no limit on the amount and
  which closing the authority alone would leave in place, with the account's one delegate slot taken. Leave `--close-authority`
  out to revoke one allowance and keep the others, since closing the Subscription Authority ends every allowance the
  owner granted for USDC.
- A dedicated owner wallet is recommended. SPL Token allows one delegate per token account, and the allowance uses the
  owner's associated USDC account, of which a wallet has one: it takes that account's delegate slot, and refunds
  return to that account too.
- Refunds come back to the owner but do not restore the period's allowance: the program counts what was pulled, so
  the cap bounds what can be locked per period.
- The agent's key can pull up to the period's cap into any USDC account, not only a session's vault, until the
  delegation is revoked or expires. Choose the cap, the period and the expiry for what the owner is willing to lose if
  that key leaks.

[An agent funded by an allowance](docs/live-demo-allowance.md) runs it step by step against the hosted seller. The agent
runs in Claude Desktop, with the allowance extension, or in Claude Code; the owner grants from a terminal with the
repository in both cases.

## Claiming what waits

A session's close pays the seller's USDC account and the account the deposit came from. If one of them is closed or
frozen, its owner's share waits in the program. The owner, or anyone for it, collects the share from the repository root
(inside WSL on Windows). The node and the keypair's path are given as for `stint allowance`, and the command works on
devnet only:

    export STINT_RPC_URL=https://api.devnet.solana.com
    pnpm stint claim --list --wallet <address>                           # what waits, why, and until when; needs no key
    pnpm stint claim --keypair "$HOME/.config/stint/owner.json"          # collects it
    pnpm stint claim --keypair "$HOME/.config/stint/payer.json" --wallet <address>   # pays for another wallet's claim

- The keypair pays the fee. If the wallet's account is closed, the same transaction creates it again, and the keypair
  pays its rent deposit too. Whoever pays, the share goes to the wallet it is owed to.
- An account that is created again has no delegate, so it no longer funds agents' allowances. To restore them, revoke each
  one, the last with `--close-authority`, then grant them again (see [Allowance funding](#allowance-funding)).
- The command finds the sessions by listing the program's accounts, which some providers' free tiers refuse:
  `--session <address>` names one instead. It claims devnet USDC only: anyone can open a session in another token that
  names your wallet.
- A frozen account is thawed by the token's issuer, and only by it. If yours is frozen and empty, `--replace-frozen`
  closes it, creates it again and claims, in one transaction. Do not close it yourself first: while the account is
  closed, its share falls under the 30-day deadline, and past it the other party could claim the share before you do.
- If the session's own vault is frozen, nothing can be paid until the token's issuer thaws it, but the deadlines still
  run. The command then only creates your closed account again: with an account that can receive, your share has no
  deadline.
- Do not wait for the deadline. Past the deadline of an account that cannot receive, anyone's claim pays the other party,
  and the facilitator sends one within about a day whenever that closes the session's accounts. From then on, `stint claim`
  sends nothing that would pay your share to the other party: it says what can still be done.
- To collect a share for somebody else, name its owner with `--wallet`.

## Examples: a seller deployment, and a session in Claude Desktop

[`examples/seller`](examples/seller/README.md) runs Kora, the facilitator with its sweeper and the example stream with
its gate in one process, deployable on Fly.io as one always-on machine that sells the stream on devnet.
[`examples/claude-demo`](examples/claude-demo/README.md) is an MCP server whose panel shows a Stint session in Claude
Desktop: the agent's wallet, the x402 exchange, the paid time draining, a top-up, and an early close with its refund.
The [live demo guide](docs/live-demo.md) installs it from the latest release, against the hosted seller at
`https://stint-demo.lxfoundry.ai`, whose page at `/` describes the offer.
[`examples/claude-demo-allowance`](examples/claude-demo-allowance/README.md) is the same session funded by an owner's
allowance instead of the agent's own USDC.

## Deploying to devnet

The program is upgradeable on devnet and built verifiably. Both scripts refuse any cluster whose
genesis hash is not devnet's: the Solana CLI's own default is mainnet.

    anchor build --verifiable                  # needs Docker; writes target/verifiable/stint.so
    scripts/deploy-devnet.sh --payer ~/.config/stint/devnet.json --upgrade-authority ~/.config/stint/upgrade-authority.json --program target/verifiable/stint.so --dry-run
    scripts/deploy-devnet.sh --payer ~/.config/stint/devnet.json --upgrade-authority ~/.config/stint/upgrade-authority.json --program target/verifiable/stint.so
    scripts/verify-deployment.sh target/verifiable/stint.so

The payer needs about 1.8 SOL plus fees while the deploy runs, and the script asks for 2.2 (about 0.9 SOL
stays in the program's data account; the buffer's share returns). Run the same command again to upgrade: `solana program deploy`
upgrades in place, and extends the program's data account when the new build is larger. The upgrade
authority is the payer unless `--upgrade-authority` names another key; keep it a key of its own, apart
from the payer, which holds the SOL. Before any
mainnet deployment it must move to a multisig or be revoked.

The program's ID is in `Anchor.toml`; its keypair is `target/deploy/stint-keypair.json` and is never
committed. Back it up.

On devnet the program is `5iCYPqLjCWw5KzQTU6NBUhR2hxg5SWGmS1ctUn3qESvr`, its upgrade authority is
`3DjL1cy8rLGXbNrHRDHUrUk1RuEsxSLGybL6kMY1oWgZ`, and `scripts/verify-deployment.sh` confirmed that its bytes are
`target/verifiable/stint.so` as `anchor build --verifiable` built it: 208,576 bytes, sha256
`0c030aff879ee8b5d6fabf7c167ea8434a440781136b7144015c7d1d3ffacbd1`. An upgrade changes the hash.
## Running the scenarios on devnet

`pnpm e2e:devnet` runs the end-to-end scenarios against devnet, with the program deployed by
`scripts/deploy-devnet.sh`. It is run on demand, never as a merge gate: the public network is shared and
rate-limited. Create `.env.devnet` (git-ignored; `.env.example` lists the names) with:

- `STINT_DEVNET_RPC_URL`: a devnet endpoint (and `STINT_DEVNET_WS_URL` if its WebSocket URL is not the
  same address with `ws` for `http`);
- `STINT_DEVNET_SCAN_RPC_URL`, optional: the endpoint that lists the program's accounts, which is how the
  clean-up finds open sessions. Some providers' free tiers refuse that method (Alchemy's does: the run's
  start-up fails with `HTTP error (400)`); set this to another endpoint that answers it, such as
  `https://api.devnet.solana.com`. It is asked for devnet's genesis hash at preflight, for the clean-up's
  listings (at the start and at the end of a run) and by the facilitator's sweeper, every 5 s while a run
  lasts, and the rest goes to `STINT_DEVNET_RPC_URL`;
- `STINT_DEVNET_SEED`: a recovery phrase of 12 to 24 words in quotes, or 64 hexadecimal characters
  (`openssl rand -hex 32`). Every key of the target derives from it, by the harness's own rule, so the
  addresses are not the ones a wallet shows for the same phrase. Use a phrase made for this, never one
  that holds funds elsewhere, and keep a copy off this machine.

`pnpm e2e:devnet funds` prints the funding key's address and balances, then `✓ Funded` when it holds enough
for a run, or what it still needs. Fund that address once, with at
least 0.5 SOL from a devnet faucet and 5 USDC from Circle's (Solana Devnet). It is the only key to
watch: it plays no part in any scenario, and the fees that runs spend are the only thing that does not
come back to it, apart from the rent, paid once for a seed, of scenario 20's second mint and of the seller's account
for it.

Scenarios 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 30, 32, 34, 35 and 36 pass on devnet.

A run checks that the endpoint is devnet and that the program is deployed, then cleans up: it closes
every session that the seed's keys have open, revokes the allowances they granted, and returns what they hold to
the funding key. On a first run there is nothing to do; after a run that was killed it repairs what that run left.
Then it funds the keys it needs from the funding key, runs the scenarios, and cleans up again. `pnpm e2e:devnet clean`
does the clean-up alone. Run one at a time per seed: the clean-up closes every session that the seed's
keys have open, whichever run opened it. A session that an outside key opened, naming the seed's seller
as its receiver, is reported and left alone. If the start-up clean-up fails, the run does not start; `pnpm e2e:devnet --force` goes
on regardless. The report is written to `e2e/report/`. Kora is given the RPC
URL, which may carry an API key, in its environment and not on its command line, which `ps` shows to every user of the machine.
Its log, which a failed run writes to `e2e/report/kora.log` (git-ignored), has every URL cut to its scheme and host.

## Licence

[MIT](LICENSE). The third-party skills vendored under `.claude/skills` keep their own licences, listed in
`.claude/skills/VENDORED.md`.
