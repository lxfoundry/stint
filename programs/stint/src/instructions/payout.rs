use anchor_lang::prelude::*;
use anchor_spl::token::{self, CloseAccount, Token, TokenAccount, Transfer};

use crate::errors::StintError;
use crate::maths::{self, Payouts, TokenState};
use crate::state::{Session, SESSION_SEED};

/// The accounts that the payouts of an ended session use. `close` and `claim` have both checked them against the
/// session.
pub struct PayoutAccounts<'a, 'info> {
    pub session: &'a mut Account<'info, Session>,
    pub vault: &'a Account<'info, TokenAccount>,
    pub receiver_token: &'a UncheckedAccount<'info>,
    pub refund_to: &'a UncheckedAccount<'info>,
    pub rent_payer: &'a UncheckedAccount<'info>,
    pub token_program: &'a Program<'info, Token>,
}

/// What `pay` did.
pub struct Paid {
    pub payouts: Payouts,
    /// What is left of the buyer's share.
    pub refund_waiting: u64,
    /// The vault was emptied and closed: the caller closes the session once it has emitted its event.
    pub finished: bool,
}

/// Pays each share of an ended session that can be paid at `now`, and closes the vault once it is empty (spec
/// section 4.3). Every account's state is read first, so no transfer is tried that its destination would refuse.
pub fn pay(accounts: PayoutAccounts, now: i64) -> Result<Paid> {
    let PayoutAccounts { session, vault, receiver_token, refund_to, rent_payer, token_program } = accounts;
    let payouts = maths::payouts(
        session,
        vault.amount,
        vault.is_frozen(),
        token_state(receiver_token)?,
        token_state(refund_to)?,
        now,
    )?;
    let (to_receiver, to_refund) = (payouts.to_receiver()?, payouts.to_refund()?);

    let authority = session.authority;
    let seed = session.seed.to_le_bytes();
    let bump = [session.bump];
    let signer_seeds: &[&[&[u8]]] = &[&[SESSION_SEED, authority.as_ref(), &seed, &bump]];
    for (amount, destination) in [(to_receiver, receiver_token), (to_refund, refund_to)] {
        if amount > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    token_program.key(),
                    Transfer {
                        from: vault.to_account_info(),
                        to: destination.to_account_info(),
                        authority: session.to_account_info(),
                    },
                    signer_seeds,
                ),
                amount,
            )?;
        }
    }

    let overflow = || error!(StintError::MathOverflow);
    session.claimed = session.claimed.checked_add(payouts.paid).ok_or_else(overflow)?;
    session.receiver_waiting = session
        .receiver_waiting
        .checked_sub(payouts.paid)
        .and_then(|waiting| waiting.checked_sub(payouts.returned))
        .ok_or_else(overflow)?;
    let left = vault
        .amount
        .checked_sub(to_receiver)
        .and_then(|left| left.checked_sub(to_refund))
        .ok_or_else(overflow)?;
    if left == 0 {
        token::close_account(CpiContext::new_with_signer(
            token_program.key(),
            CloseAccount {
                account: vault.to_account_info(),
                destination: rent_payer.to_account_info(),
                authority: session.to_account_info(),
            },
            signer_seeds,
        ))?;
    }
    let refund_waiting = left.checked_sub(session.receiver_waiting).ok_or_else(overflow)?;
    Ok(Paid { payouts, refund_waiting, finished: left == 0 })
}

/// What a party's associated token account can do. It is closed when the System program owns it, whatever its lamports
/// (S12): anyone can send lamports to a closed address, so a balance check would let them change the answer.
fn token_state(account: &UncheckedAccount) -> Result<TokenState> {
    if *account.owner == System::id() {
        return Ok(TokenState::Closed);
    }
    let token = TokenAccount::try_deserialize(&mut &account.try_borrow_data()?[..])?;
    Ok(if token.is_frozen() { TokenState::Frozen } else { TokenState::Usable })
}
