use anchor_lang::prelude::*;
use anchor_spl::associated_token::get_associated_token_address;
use anchor_spl::token::{self, CloseAccount, Token, TokenAccount, Transfer};

use crate::errors::StintError;
use crate::events::{CloseKind, Closed};
use crate::maths;
use crate::state::{Session, SESSION_SEED};

/// Closes a session (spec section 4.3): pays what is owed, refunds the rest, and returns the rent.
#[event_cpi]
#[derive(Accounts)]
pub struct Close<'info> {
    pub closer: Signer<'info>,

    #[account(mut, close = rent_payer)]
    pub session: Account<'info, Session>,

    #[account(
        mut,
        address = get_associated_token_address(&session.key(), &session.mint) @ StintError::AccountMismatch,
    )]
    pub vault: Account<'info, TokenAccount>,

    /// CHECK: the receiver's associated token account. Unchecked so that a closed account arrives as
    /// a System-owned one (S12); SPL Token validates it whenever a non-zero amount moves.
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

    // From `paid_until` on, a residual owed to a refund account that no longer exists goes to the
    // receiver (spec section 4.3), so the account's owner cannot keep a session open by closing it
    // and sending the vault one base unit. "No longer exists" means owned by the System program,
    // whatever its lamports (S12): anyone can send lamports to a closed address, so a balance check
    // would let them block the redirect.
    let refund_account_gone = *ctx.accounts.refund_to.owner == System::id();
    // `AtExpiry` charges the elapsed time alone: from `paid_until` on, that is the whole covered time. `WaiveMinimum`
    // charges it at any moment.
    let waive_minimum = kind == CloseKind::AtExpiry || kind == CloseKind::WaiveMinimum;
    let maths::CloseAmounts { owed, refunded, redirected } =
        maths::close_amounts(session, ctx.accounts.vault.amount, now, waive_minimum, refund_account_gone)?;
    let to_receiver = owed
        .checked_add(redirected)
        .ok_or_else(|| error!(StintError::MathOverflow))?;

    let authority = session.authority;
    let seed = session.seed.to_le_bytes();
    let bump = [session.bump];
    let signer_seeds: &[&[&[u8]]] = &[&[SESSION_SEED, authority.as_ref(), &seed, &bump]];
    let token_program = ctx.accounts.token_program.key();

    // A transfer of zero is skipped: its destination need not exist (spec section 4.3). An account
    // that a close pays must exist (S4), so a close that pays a missing `receiver_token`, or a
    // missing `refund_to` before `paid_until`, fails and changes nothing.
    for (amount, destination) in [
        (to_receiver, ctx.accounts.receiver_token.to_account_info()),
        (refunded, ctx.accounts.refund_to.to_account_info()),
    ] {
        if amount > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    token_program,
                    Transfer {
                        from: ctx.accounts.vault.to_account_info(),
                        to: destination,
                        authority: ctx.accounts.session.to_account_info(),
                    },
                    signer_seeds,
                ),
                amount,
            )?;
        }
    }

    token::close_account(CpiContext::new_with_signer(
        token_program,
        CloseAccount {
            account: ctx.accounts.vault.to_account_info(),
            destination: ctx.accounts.rent_payer.to_account_info(),
            authority: ctx.accounts.session.to_account_info(),
        },
        signer_seeds,
    ))?;

    let claimed = ctx.accounts.session.claimed;
    emit_cpi!(Closed {
        session: ctx.accounts.session.key(),
        kind,
        claimed,
        owed,
        refunded,
        redirected,
        closed_by: closer,
        paid_until,
        at: now,
    });
    Ok(())
}
