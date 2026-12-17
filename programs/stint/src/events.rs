use anchor_lang::prelude::*;

/// How a session is closed (spec section 4.3).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseKind {
    Standard,
    AtExpiry,
    WaiveMinimum,
}

/// Events (spec section 4.4).
#[event]
pub struct Opened {
    pub session: Pubkey,
    pub authority: Pubkey,
    pub rate: u64,
    pub min_seconds: u32,
    pub max_seconds: u32,
    pub deposited: u64,
    pub started_at: i64,
    pub paid_until: i64,
}

#[event]
pub struct ToppedUp {
    pub session: Pubkey,
    pub added: u64,
    pub deposited: u64,
    pub paid_until: i64,
}

#[event]
pub struct Claimed {
    pub session: Pubkey,
    /// The receiver's share, paid to the receiver.
    pub amount: u64,
    pub claimed: u64,
    /// The buyer's share, paid to the refund account. The last four fields are zero while the session runs.
    pub refunded: u64,
    /// The buyer's share, paid to the receiver.
    pub redirected: u64,
    /// The receiver's share, paid to the refund account.
    pub returned: u64,
    /// Whether nothing waits any more: the session and the vault are closed.
    pub finished: bool,
}

#[event]
pub struct Closed {
    pub session: Pubkey,
    pub kind: CloseKind,
    /// Paid by earlier claims.
    pub claimed: u64,
    /// What the close charges beyond `claimed`: paid by it, except for `receiver_waiting`.
    pub owed: u64,
    pub refunded: u64,
    pub redirected: u64,
    pub closed_by: Pubkey,
    /// As computed at the close.
    pub paid_until: i64,
    /// The chain's clock at the close: `Clock::unix_timestamp`.
    pub at: i64,
    /// The part of `owed` that waits in the vault, because the receiver's account or the vault cannot move tokens.
    pub receiver_waiting: u64,
    /// The buyer's share that waits in the vault, for the same reason.
    pub refund_waiting: u64,
    /// `at` plus the shortest deadline: until then, a share that waits can only be paid to its owner. The exception is the
    /// buyer's share of a session that ended at or after `paid_until`, which has no deadline.
    pub waits_until: i64,
}
