# Waiting payouts: a close that always ends the session

**Status: proposed.** It changes sections 4, 5.3, 6.4, 6.5, 7, 9, 11 and 12 of [stint-system.md](stint-system.md), which
stays the reference until this is built. Facts cited as (S1) to (S16) are those of its section 2.

It answers three issues with one change to the program: a frozen account
([#34](https://github.com/lxfoundry/stint/issues/34)), the time that keeps running while a close is blocked
([#65](https://github.com/lxfoundry/stint/issues/65)), and a seller that closed its token account
([#33](https://github.com/lxfoundry/stint/issues/33)).

## 1. The problem

`close` pays the receiver, refunds the buyer and closes the accounts in one instruction. One transfer that fails undoes
all of it (S13). A transfer fails when its destination is closed (S4, S12), or when the destination or the vault is
frozen (S10). Then:
- the session goes on, and the buyer who asked to stop is charged until a close lands;
- a party whose own account is fine is not paid either;
- someone has to try again, without knowing when it can work.

## 2. The rule

1. **`close` always ends the session.** The charge stops at that moment. Each side whose account can receive is paid at
   once. What cannot be paid stays in the vault: it **waits**.
2. **`claim` pays what waits.** Anyone may send it, at any time, and it only pays the accounts fixed at open. The party
   that thawed or recreated its account knows when to send it.
3. **A share owed to a closed account can go to the other party after 30 days.** From then on, a claim pays it to the
   other party if the account is still closed. A share owed to a frozen account waits until the thaw, with no limit.
4. **When nothing waits any more,** the same instruction closes the vault and the session, and returns the rent.

In the usual case nothing waits, and a close does exactly what it does today, in one transaction.

| State of the account at the close | The session | That party's share | The other party |
|---|---|---|---|
| Fine | Ends | Paid | Paid |
| Closed | Ends | Waits; after 30 days, the other party can claim it | Paid |
| Frozen | Ends | Waits for the thaw | Paid |
| The vault is frozen | Ends | Waits for the thaw | Waits for the thaw |

### 2.1 A remainder at the end of the paid time

A session that ends at or after `paid_until` has no unused time. What is left after the receiver's share is a rounding
remainder plus tokens sent to the vault by mistake. As today, it goes to the receiver at once when `refund_to` is
closed, and now also when it is frozen. Keeping a session open for it would lock rent over a few base units.

### 2.2 The guarantees that change

Section 1 of the system specification promises two things that this makes conditional on one more case:
- **"The seller can never receive more than the elapsed time":** it can, when the buyer's refund account is closed and
  nobody claims the refund for 30 days after the session ends.
- **"The buyer's unused remainder always returns to the account it came from, as long as the buyer keeps that
  account":** this holds as written, and a buyer that did not keep it now has 30 days to recreate it.

The seller has the same 30 days: if its own account stays closed that long after a session ends, the buyer can claim the
seller's share.

One promise gets stronger: a buyer that closes its session stops paying at that moment, whatever state any token account
is in.

## 3. The program

### 3.1 The session account, version 2

Three fields are added at the end, so every existing offset stays:

| Field | Type | Meaning |
|---|---|---|
| `ended_at` | `i64` | The chain's clock at the close that ended the session; 0 while it runs |
| `receiver_waiting` | `u64` | What the receiver is still owed since the end |
| `claim_period` | `u32` | Seconds after `ended_at` from which a share owed to a closed account goes to the other party |

The buyer's waiting share is not stored: it is `vault.amount - receiver_waiting`, so tokens sent to the vault after
the end are part of the buyer's share. The account grows from 250 to 270 bytes.

`claim_period` is copied at open from a constant of the program, `CLAIM_PERIOD_SECONDS = 2_592_000` (30 days). Changing
it takes a program upgrade, and applies to sessions opened afterwards: a deadline already given is never shortened.

### 3.2 Who is paid

`close` and `claim` use one function. A token account is **closed** when the System program owns it, whatever its
lamports (S12), and **frozen** when SPL Token says so (S10). Otherwise it is **usable**. With `left = vault.amount -
receiver_waiting`:

| Share | Usable | Closed | Frozen |
|---|---|---|---|
| The receiver's, `receiver_waiting` | Paid to `receiver_token` | From `ended_at + claim_period`, paid to `refund_to` if that is usable; waits otherwise | Waits |
| The buyer's, `left`, when the session ended before `paid_until` | Paid to `refund_to` | From `ended_at + claim_period`, paid to `receiver_token` if that is usable; waits otherwise | Waits |
| The remainder, `left`, when it ended at or after `paid_until` | Paid to `refund_to` | Paid to `receiver_token` if that is usable; waits otherwise | As for closed |

If the vault is frozen, both shares wait. The states are read before any transfer, so no transfer is tried that would
fail.

After the deadline, a share still goes to its owner if its account is usable when the claim runs. The deadline only adds
a second destination.

### 3.3 Instructions

**`close(kind)`**: signers, kinds, accounts and the amount charged do not change. Effects:
1. `ended_at = now`, and `receiver_waiting = owed` (section 4.2 of the system specification);
2. pays what can be paid, by the table above, and lowers `receiver_waiting` by what left the receiver's share;
3. if the vault is empty and not frozen, closes the vault and the session and returns their lamports to `rent_payer`;
   otherwise both stay;
4. emits `Closed`.

On a session that has ended it fails with `SessionEnded`.

**`claim()`**: needs no signer but the fee payer. Accounts: `session`, `vault`, `receiver_token`, `refund_to`,
`rent_payer`, token program, all checked against the session as in `close`.
- On a running session: as today. It pays the receiver what is earned, and fails if the receiver's account cannot take
  it.
- On an ended session: steps 2 and 3 of `close`, then it emits `Claimed`. If it can neither pay
  anything nor close the accounts, it fails with `NothingToClaim`, so that a simulation says so before a fee is paid.

**`top_up`** fails with `SessionEnded` on an ended session. **`open`** sets the three new fields. It fails at the
address of a session whose payouts still wait, since the account exists.

**Events.** `Closed` gains `receiver_waiting` and `refund_waiting`, both 0 in the usual case. It is emitted once per
session, by the close that ends it. `Claimed` gains `refunded` (the buyer's share, paid to the buyer), `redirected` (the
buyer's share, paid to the receiver), `returned` (the receiver's share, paid to the buyer) and `finished` (the accounts
are closed).

**Errors.** `SessionEnded` and `NothingToClaim`, added at the end so that existing codes keep their numbers.

**Invariants**, checked by property tests:
- every token that entered the vault leaves it once: what the close and the claims paid, plus what waits, equals
  `deposited + uncredited`;
- the charge is fixed by the close: no later claim changes either share, except by the deadline;
- before the deadline, no unused time is ever paid to the receiver;
- the rent returns to `rent_payer` in the instruction that empties the vault, and never before.

## 4. Can a party abuse it?

While a payout waits, the facilitator's rent stays in the session and the vault: 1,779,325 lamports, about 0.0018 SOL,
at
the 2,575 lamports per byte that devnet and mainnet charge today (the amount is read from the chain, never assumed). The
money itself never goes to a third party.

| Who | How | What limits it |
|---|---|---|
| **The buyer locks rent** | Closes its refund account, then its sessions, and leaves the refunds waiting | 30 days. After that the seller has a reason to claim them, and the buyer loses them |
| **The seller locks rent** | Closes `receiver_token`, so that its share of every session waits | The same rule the other way: after 30 days the buyer can claim the seller's share |
| **The seller takes a refund** | Sees that the buyer's refund account is closed, ends the session at once, and waits 30 days | Only if the buyer does nothing for 30 days. Anyone can recreate the account and claim, and the seller cannot prevent it |
| Buyer and seller together lock rent | Both close their accounts | The deadline has no usable destination. The facilitator can recreate one account (754,475 lamports) and claim: that frees every session the account blocks |

**On the third row.** The seller does gain from a buyer that stays away, which is why the close's answer must tell the
buyer that a refund waits, and until when. It gains nothing it cannot get today: with a closed refund account, a close
before `paid_until` fails, and the whole deposit goes to the seller at `paid_until`. The buyer's time to react grows
from the rest of the session to 30 days.

**Within the 30 days** a buyer can lock the rent of many sessions at once, at little cost, and claim its refunds just
before the deadline. One recreated account frees them all, as in the fourth row. The limits per API key (section 6.5,
[#41](https://github.com/lxfoundry/stint/issues/41)) must count the rent of ended sessions too.

**A freeze gives nobody a lever.** Only the mint's freeze authority can cause it, and it has no deadline, so neither
party gains by it. A refund account is usable when a session opens through the facilitator, which requires the deposit
to come from that account.

## 5. Claiming

**A party claims for itself:** the facilitator does not sponsor its claim. The claimer pays the fee, 5,000 lamports, and,
if its account was closed, the deposit of a new one, 754,475 lamports, which it gets back when it closes it. An agent
that closed its refund account therefore needs about 0.0008 SOL to collect its refund, from its own key or from anyone
else's: whoever pays, the money goes to the same account.

**A command for both parties:**

```
pnpm stint claim --keypair <keypair> [--wallet <address>] [--list]
```

- It finds the ended sessions in which `--wallet` (by default the keypair's own address) is the refund owner, the
  receiver or the rent payer, and claims each of them. The keypair pays.
- If the wallet is owed a share and its token account is closed, the same transaction recreates it first.
- If an account is frozen, it says which, and sends nothing for that session.
- `--list` only prints what waits, why, and until when.

Finding the sessions takes `getProgramAccounts`, which some providers refuse: the command takes a second endpoint for
it, as the owner's close does. The same functions are exported by the client package.

### 5.1 Small amounts: the facilitator recovers its rent

A share can be worth less than the fee of the claim. Neither party then has a reason to claim, and the rent would stay
locked. The facilitator has one whatever the amount, since a claim that closes the accounts returns its rent:

| Situation | Who can end it | Cost to the facilitator | What it recovers |
|---|---|---|---|
| The account was thawed or recreated | Either party, or the facilitator | 5,000 lamports | 1,779,325 |
| The account is still closed after 30 days, and the other is usable | The other party, or the facilitator | 5,000 lamports | 1,779,325 |
| The account is still closed, within the 30 days | Its owner | It waits | Later, as above |
| Both accounts are closed after 30 days | Either owner, or the operator by hand | 759,475 lamports, one account recreated | 1,779,325 for each session it frees |
| An account or the vault stays frozen | Nobody | It waits | Nothing until the thaw |

So once a day (configurable), the sweeper lists the ended sessions that name its rent payer, reads the vault and the two
token accounts of each, and sends a claim **when, and only when, that claim would close the accounts**. The rule needs no
price and no minimum amount:
- it never pays a fee without getting the rent back, so a stray token sent to a waiting session cannot make it pay;
- the program still decides who is paid: a share owed to a closed account waits its 30 days here too;
- it never recreates an account, since a buyer could close it again and keep the deposit.

This serves the facilitator, not the parties. They may be paid by it, but nothing promises when, and a party that wants
its money claims it.

## 6. The components

**"The session has ended" no longer means "the account is gone".** It means that the account is gone, or that `ended_at`
is set. The program client gains that test, and every reader uses it: the gate's reads and its subscription, the
facilitator's checks, the sweeper, the client's look-ups and the owner's close.

| Component | Change |
|---|---|
| Gate | The buyer's close is answered `200`, with `waiting: {refund, receiver, until}` when something waits, and connections drop with `4410`. `409 refund_account_closed` and the read of `refund_to` behind it are removed. The end timer's close no longer fails on a closed or frozen account, so it does not repeat for as long as a freeze lasts |
| Facilitator | Refuses a top-up or a close of an ended session. The sponsored close reports what waits. It no longer recreates a closed `receiver_token`: no close needs it |
| Sweeper | Its closes: lists only sessions with `ended_at = 0`, with one more filter in the request. No back-off and no read of accounts after a failure: a freeze does not make its close fail. Its rent: the daily pass of section 5.1, signed by Kora's fee payer alone |
| Client | The close's result gains what waits. `claim` and the search for ended sessions are added |
| MCP tools | `stint_close_session` says that a refund waits, why that can be, and until when |
| Owner's close | Reports what waits; the owner claims with the command above |

## 7. Upgrade

No session needs to survive the upgrade. Version 1 accounts are not read by the new program, so before it is upgraded
the
operator stops the sellers, closes every session, and checks that the program has no account left. The sellers and the
clients are then updated together.

## 8. Tests

- **Program (LiteSVM, with the clock moved):** every row of the tables in sections 2 and 3.2, for `close` and for
  `claim`; the deadline one second before, at and after; both accounts closed; a share whose account is usable again
  after
  the deadline; a stray transfer after the end; `close` and `top_up` on an ended session; the rent; the invariants, as
  property tests. This is the only layer that tests the 30 days.
- **Facilitator:** the daily pass sends a claim that closes the accounts, and none that would only pay one party or pay
  nothing; one account still closed before and after the deadline; a frozen account; a stray token.
- **Scenarios:**

| # | Becomes |
|---|---|
| 21 | The buyer closes its refund account, then the session: `200`, the refund waits, the connection drops with `4410`. The buyer claims, its account recreated in the same transaction: it is refunded for the unused time and the rent returns |
| 27 | The seller has closed `receiver_token`: the buyer's close refunds it at once, and the seller's share waits. The seller claims and is paid |
| 28 | `local` only. The receiver's account frozen: the buyer is refunded at once, and a claim after the thaw pays the seller. The vault frozen: the close ends the session, nothing moves, and a claim after the thaw pays both what they were due at the close. The refund account frozen past `paid_until`: the stray unit goes to the receiver and the rent returns |

## 9. Alternatives not taken

| Alternative | Why not |
|---|---|
| Try the close again until it lands | The buyer is charged meanwhile, the other party waits too, and nobody but the account's owner knows when it can work |
| Record the end only, and pay everything later | The party whose account is fine waits for no reason |
| A separate instruction for each party | `claim` already exists, needs no signer, and can only pay the right accounts. One instruction also closes the accounts when the last share leaves |
| One vault for all waiting payouts, so that the rent returns at once | Freezing that one account would block everyone's |
| Pay an unclaimed share to the facilitator, or burn it | The first gives the facilitator a reason to leave payouts unclaimed. The second destroys money to remove a gain that the seller already has today |
| The facilitator recreates the closed account | A buyer could close it again and keep the deposit, over and over |
| The claim period in a configuration account with an administrator | One more instruction, account and key to protect, to change a value that a program upgrade can change |
| A deadline for frozen accounts | The owner cannot act on a freeze. It would lose its share for something it did not cause |

## 10. Limits

- When both accounts stay closed, the rent comes back only if somebody recreates one. The operator does it by hand, with
  the command of section 5 and the rent payer's address.
- A share owed to an account that stays frozen for ever waits for ever, and its rent with it.
