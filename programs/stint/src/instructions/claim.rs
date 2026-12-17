use anchor_lang::prelude::*;
use anchor_lang::AccountsClose;
use anchor_spl::associated_token::get_associated_token_address;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use super::payout::{pay, Paid, PayoutAccounts};
use crate::errors::StintError;
use crate::events::Claimed;
use crate::maths;
use crate::state::{Session, SESSION_SEED};

/// Pays what a session owes (spec section 4.3): while it runs, what the receiver has earned and not yet been paid; once
/// it has ended, the shares that its close could not pay. It needs no signer: whoever calls it, it only moves tokens
/// from the vault to the accounts fixed at open, by the session's own terms.
#[event_cpi]
#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub session: Account<'info, Session>,

    #[account(
        mut,
        address = get_associated_token_address(&session.key(), &session.mint) @ StintError::AccountMismatch,
    )]
    pub vault: Account<'info, TokenAccount>,

    /// CHECK: the receiver's associated token account; unchecked so that a closed one arrives System-owned (S12), as in `close`.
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

    /// CHECK: receives the rent deposits when nothing waits any more; must be the stored rent payer.
    #[account(mut, address = session.rent_payer @ StintError::AccountMismatch)]
    pub rent_payer: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token>,
}

pub fn claim_handler(ctx: Context<Claim>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    if ctx.accounts.session.has_ended() {
        claim_waiting(ctx, now)
    } else {
        claim_earned(ctx, now)
    }
}

/// A claim on a running session: pays the receiver, and leaves the session open.
fn claim_earned(ctx: Context<Claim>, now: i64) -> Result<()> {
    let session = &ctx.accounts.session;

    // What is earned and not yet paid: the same difference as a close's `owed`. It is zero when the
    // clock has not moved since the last claim, and when it has stepped back (S15): then `claimed`
    // stays as it is, and the claim succeeds without moving anything or emitting an event. A transfer
    // of zero is skipped, so the receiver's account need not exist then (spec section 4.3).
    let maths::ClaimAmounts { amount, claimed } = maths::claim_amounts(session, now)?;
    if amount == 0 {
        return Ok(());
    }

    let session_key = session.key();
    let authority = session.authority;
    let seed = session.seed.to_le_bytes();
    let bump = [session.bump];
    let signer_seeds: &[&[&[u8]]] = &[&[SESSION_SEED, authority.as_ref(), &seed, &bump]];

    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.vault.to_account_info(),
                to: ctx.accounts.receiver_token.to_account_info(),
                authority: ctx.accounts.session.to_account_info(),
            },
            signer_seeds,
        ),
        amount,
    )?;

    ctx.accounts.session.claimed = claimed;
    emit_cpi!(Claimed {
        session: session_key,
        amount,
        claimed,
        refunded: 0,
        redirected: 0,
        returned: 0,
        finished: false,
    });
    Ok(())
}

/// A claim on an ended session: pays each waiting share whose destination can now receive it, and closes the accounts
/// with the last one. It fails when it can do neither, so that a simulation says so before a fee is paid.
fn claim_waiting(ctx: Context<Claim>, now: i64) -> Result<()> {
    let Paid { payouts, finished, .. } = pay(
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
    require!(finished || payouts != maths::Payouts::default(), StintError::NothingToClaim);

    emit_cpi!(Claimed {
        session: ctx.accounts.session.key(),
        amount: payouts.paid,
        claimed: ctx.accounts.session.claimed,
        refunded: payouts.refunded,
        redirected: payouts.redirected,
        returned: payouts.returned,
        finished,
    });
    if finished {
        ctx.accounts.session.close(ctx.accounts.rent_payer.to_account_info())?;
    }
    Ok(())
}
