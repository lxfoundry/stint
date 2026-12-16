use anchor_lang::prelude::*;
use anchor_lang::AccountsClose;
use anchor_spl::associated_token::get_associated_token_address;
use anchor_spl::token::{Token, TokenAccount};

use super::payout::{pay, Paid, PayoutAccounts};
use crate::errors::StintError;
use crate::events::{CloseKind, Closed};
use crate::maths;
use crate::state::Session;

/// Ends a session (spec section 4.3): fixes what each party is owed, pays whoever can be paid, and returns the rent
/// once the vault is empty. What cannot be paid waits in the vault for a `claim`.
#[event_cpi]
#[derive(Accounts)]
pub struct Close<'info> {
    pub closer: Signer<'info>,

    #[account(mut)]
    pub session: Account<'info, Session>,

    #[account(
        mut,
        address = get_associated_token_address(&session.key(), &session.mint) @ StintError::AccountMismatch,
    )]
    pub vault: Account<'info, TokenAccount>,

    /// CHECK: the receiver's associated token account. Unchecked so that a closed account arrives as
    /// a System-owned one (S12): its share then waits.
    #[account(
        mut,
        address = get_associated_token_address(&session.receiver, &session.mint) @ StintError::AccountMismatch,
    )]
    pub receiver_token: UncheckedAccount<'info>,

    /// CHECK: the refund owner's associated token account; unchecked for the same reason.
    #[account(
        mut,
        address = get_associated_token_address(&session.refund_owner, &session.mint) @ StintError::AccountMismatch,
    )]
    pub refund_to: UncheckedAccount<'info>,

    /// CHECK: receives the rent deposits; must be the stored rent payer.
    #[account(mut, address = session.rent_payer @ StintError::AccountMismatch)]
    pub rent_payer: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token>,
}

pub fn close_handler(ctx: Context<Close>, kind: CloseKind) -> Result<()> {
    require!(!ctx.accounts.session.has_ended(), StintError::SessionEnded);
    let now = Clock::get()?.unix_timestamp;
    let session = &ctx.accounts.session;
    let paid_until = maths::paid_until(session.started_at, session.deposited, session.rate)?;
    let closer = ctx.accounts.closer.key();
    // An `AtExpiry` close is for a session whose paid time has run out, and anyone may sign it (spec
    // section 4.3). A top-up that lands first moves `paid_until`, so this close then fails instead of
    // ending an extended session.
    if kind == CloseKind::AtExpiry {
        require!(now >= paid_until, StintError::NotExpired);
    }
    // `WaiveMinimum` charges the elapsed time alone, at any moment, so only the receiver authorizer, which acts for the
    // receiver, may give up the minimum charge (spec section 4.3). The gate sends it when its resource fails.
    if kind == CloseKind::WaiveMinimum {
        require!(closer == session.receiver_authorizer, StintError::Unauthorized);
    }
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

    // `AtExpiry` charges the elapsed time alone: from `paid_until` on, that is the whole covered time. `WaiveMinimum`
    // charges it at any moment.
    let waive_minimum = kind == CloseKind::AtExpiry || kind == CloseKind::WaiveMinimum;
    let owed = maths::close_owed(session, now, waive_minimum)?;
    let claimed = session.claimed;

    // The session ends here, whatever state the token accounts are in: the charge is fixed, and nothing that cannot be
    // paid now can undo it.
    ctx.accounts.session.ended_at = now;
    ctx.accounts.session.receiver_waiting = owed;
    let Paid { payouts, refund_waiting, finished } = pay(
        PayoutAccounts {
            session: &mut ctx.accounts.session,
            vault: &ctx.accounts.vault,
            receiver_token: &ctx.accounts.receiver_token,
            refund_to: &ctx.accounts.refund_to,
            rent_payer: &ctx.accounts.rent_payer,
            token_program: &ctx.accounts.token_program,
        },
        now,
    )?;

    emit_cpi!(Closed {
        session: ctx.accounts.session.key(),
        kind,
        claimed,
        owed,
        refunded: payouts.refunded,
        redirected: payouts.redirected,
        closed_by: closer,
        paid_until,
        at: now,
        receiver_waiting: ctx.accounts.session.receiver_waiting,
        refund_waiting,
        waits_until: now.saturating_add(i64::from(ctx.accounts.session.closed_claim_seconds)),
    });
    if finished {
        ctx.accounts.session.close(ctx.accounts.rent_payer.to_account_info())?;
    }
    Ok(())
}
