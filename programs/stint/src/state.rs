use anchor_lang::prelude::*;

/// Seed prefix of the session PDA: `["session", authority, seed]` (spec section 4.1).
pub const SESSION_SEED: &[u8] = b"session";

/// Layout version stored in `Session::version`.
pub const SESSION_VERSION: u8 = 2;

/// Seconds after the end of a session from which a share owed to a closed token account can go to the other party
/// (spec section 4.3): 30 days. Its owner can recreate the account at any time.
pub const CLOSED_CLAIM_SECONDS: u32 = 2_592_000;

/// The same for a frozen token account: 365 days. Only the mint's freeze authority can end a freeze (S10).
pub const FROZEN_CLAIM_SECONDS: u32 = 31_536_000;

/// One session's terms and running totals (spec section 4.1).
#[account]
#[derive(InitSpace)]
pub struct Session {
    pub version: u8,
    pub bump: u8,
    pub authority: Pubkey,
    pub seed: u64,
    pub mint: Pubkey,
    pub receiver: Pubkey,
    pub receiver_authorizer: Pubkey,
    pub refund_owner: Pubkey,
    pub rent_payer: Pubkey,
    pub rate: u64,
    pub min_seconds: u32,
    pub max_seconds: u32,
    pub started_at: i64,
    pub deposited: u64,
    /// What the receiver has been paid for the session's time, by the claims and by the close.
    pub claimed: u64,
    /// The chain's clock at the close that ended the session; 0 while it runs.
    pub ended_at: i64,
    /// What the receiver is still owed since the end. The rest of the vault is the buyer's share.
    pub receiver_waiting: u64,
    /// `CLOSED_CLAIM_SECONDS` and `FROZEN_CLAIM_SECONDS` at the open: a later upgrade never shortens a deadline given.
    pub closed_claim_seconds: u32,
    pub frozen_claim_seconds: u32,
}

impl Session {
    /// Account size: Anchor's 8-byte discriminator, then the fields.
    pub const SIZE: usize = 8 + Session::INIT_SPACE;

    /// Whether a close has ended the session. Its accounts may still exist, while a share waits.
    pub fn has_ended(&self) -> bool {
        self.ended_at != 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_account_is_274_bytes() {
        assert_eq!(Session::SIZE, 274);
    }
}
