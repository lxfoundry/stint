# Implementation plans

The system is specified in [`docs/specs/stint-system.md`](../specs/stint-system.md). This
directory holds the plans that build it.

## How the build is cut

The build proceeds in **stages**. Each stage is a vertical cut through the components: it adds
just enough to the program, the scheme, the facilitator, the gate and the client to make a set of
end-to-end scenarios (spec §12.7) pass on the `local` target. A stage is done when:

- its scenarios pass on `local` and are marked `required` (rule 8 in [`CLAUDE.md`](../../CLAUDE.md));
- every earlier `required` scenario still passes;
- the unit and program tests of the components it touched pass (spec §12.1);
- continuous integration is green on the branch.

The 35 scenarios of the first specification existed from stage 0 as `pending`, so the run report shows how far the
build has come at any time.

Each stage has its own plan, written when the stage before it is done. A plan can then use what
the earlier stages confirmed (spec §14) and the versions they pinned, instead of guessing.

## Stages

| Stage | Delivers | Scenarios made `required` | Spec §14 questions answered | Plan |
|---|---|---|---|---|
| 0 | Toolchain, workspace, program skeleton, the local harness (embedded Surfpool with its fixtures, Kora), the scenario catalogue, continuous integration | None: a harness self-test | 6 | [00-toolchain-and-harness.md](00-toolchain-and-harness.md) |
| 1 | Walking skeleton: `open` and a `Standard` close in the program; the scheme, facilitator, gate, client and example resource in their minimal form, all through Kora | 1 | 1, 2, 4, 5, 7 | [01-walking-skeleton.md](01-walking-skeleton.md) |
| 2 | The redirect of a residual owed to a closed refund account; the session status; the example agent's task, scripted; the MCP server; the first devnet deployment, the `devnet` target and a run of scenarios 1 and 22 on it; the example agent | 22 | — | [02-agent-tools-and-devnet.md](02-agent-tools-and-devnet.md) |
| 3 | Payment refusals and settlement records | 5, 6, 13, 14, 17, 18, 19, 32 | — | [03-payment-refusals.md](03-payment-refusals.md) |
| 4 | End of session: `claim`, `AtExpiry`, the gate's timers, the sweeper | 2, 3, 9, 16, 26 | — | [04-end-of-session.md](04-end-of-session.md) |
| 5 | Top-up | 4, 34 | — | [05-top-up.md](05-top-up.md) |
| 6 | Session tokens and adoption | 8, 20, 35 | — | [06-tokens-and-adoption.md](06-tokens-and-adoption.md) |
| 7 | Fallback closes: unilateral, sponsored, without the gate or the facilitator | 7, 15, 24, 25 | — | [07-fallback-closes.md](07-fallback-closes.md) (part 1: the sponsored close, scenario 15); [07-fallback-closes-part-2.md](07-fallback-closes-part-2.md) (part 2: the client's fallback closes and the gate's drop of a session another party closed, scenarios 7, 24 and 25) |
| 8 | Closes that protect the buyer: outage and admin, `WaiveMinimum` | 10, 30 | — | [08-resource-outage.md](08-resource-outage.md) (part 1: `WaiveMinimum` and the resource outage, scenario 10); [08-admin-port.md](08-admin-port.md) (part 2: the admin port, scenario 30) |
| 9 | Account edge cases: a token account that is closed or frozen when a session closes ([design](../specs/waiting-payouts.md)) | 21, 27, 28 | — | [09-refund-account-closed.md](09-refund-account-closed.md) (part 1: `409 refund_account_closed`, scenario 21; part 2 replaces that answer); [09-waiting-payouts.md](09-waiting-payouts.md) (part 2: a close always ends the session, and what cannot be paid waits, scenarios 21, 27 and 28); [09-claim-and-rent.md](09-claim-and-rent.md) (part 3: `stint claim`, and the facilitator's recovery of its rent) |
| 10 | Resilience: several gate instances, gate restarts, client restarts, lost settlement replies | 11, 23, 29, 33 | — | [10-gate-restarts.md](10-gate-restarts.md) (gate restarts, scenario 23) |
| 11 | Allowance funding | 12 | 3; 6 completed with a real pull (stage 0 checked only that the program runs) | [11-allowance-funding.md](11-allowance-funding.md) |
| 12 | Long horizon: moving the network's time forward | 31 | — | |

Stages 0 to 2 come first, in that order. From stage 3 on, the order may change. Each plan names
the earlier stages it needs.

[claude-demo.md](claude-demo.md) is not a stage: it adds an example seller deployment and an example MCP server that
shows a Stint session in Claude Desktop, and changes no component.

[claude-demo-allowance.md](claude-demo-allowance.md) is not a stage either: it adds a second Claude Desktop example,
whose sessions are funded by an owner's allowance (section 10 of the specification), on the first example's code.

[owner-close.md](owner-close.md) is not a stage either: it lets a session's refund owner close it before `paid_until`,
in the program, the session client and the owner's command, and adds scenario 36.

## How the program grows

The program is complete only at stage 9. Its LiteSVM tests (spec §12.1) grow with it, and every
instruction gets its tests in the stage that adds it:

| Stage | Instructions and paths added |
|---|---|
| 1 | `open`; `close` (`Standard`); `Opened` and `Closed` events; the account checks of §4.1 |
| 2 | `close` (`Standard`): from `paid_until` on, a residual owed to a missing refund account goes to the receiver |
| 4 | `claim`; `close` (`AtExpiry`); the complete maths of §4.2 with its property tests |
| 5 | `top_up` |
| 8 | `close` (`WaiveMinimum`) |
| 9 | `close`: always ends the session, and leaves in the vault what cannot be paid; `claim`: pays what waits, to the other party after a deadline; `top_up`: refused on an ended session |
| [owner-close.md](owner-close.md) | `close` (`Standard`): the refund owner as a closer before `paid_until` |

Stage 4 adds `claim` and its program-client function, and no off-chain caller. Its callers come in
stage 9, for ended sessions: `stint claim`, and the facilitator's recovery of its rent.

## Conventions for every plan

- Plans are written for an engineer who knows TypeScript and Rust but not this codebase. Every
  step shows the code or the command.
- Test first: write the failing test, run it, implement, run it again, commit.
- A behaviour that crosses components starts as a `pending` scenario and is done only when that
  scenario passes on `local`.
- Each task ends with a commit on the stage's branch. Commit messages are neutral and technical.
- Plans contain no dates and no schedule.
