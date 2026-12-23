//! # TreasuryVault
//!
//! Custody for platform funds. All deposits are permissionless; every outflow
//! needs an admin authorization, and anything above a per-token threshold must
//! be scheduled and wait out a timelock before it can be executed.
//!
//! Security assumptions:
//! * Balances are tracked per token in persistent storage and every withdrawal
//!   is checked against the tracked balance, so the vault can never overdraw.
//! * A withdrawal at or below the token threshold is immediate; above it the
//!   only path is `schedule_withdrawal` + `execute_withdrawal` after
//!   [`TIMELOCK_SECS`]. This gives operators time to notice a compromised admin
//!   key and cancel.
//! * Raising a token's threshold is itself timelocked in `PendingThreshold`:
//!   `set_threshold` applies decreases (and zero) immediately, while increases
//!   only take effect after `execute_threshold_change` once [`TIMELOCK_SECS`]
//!   has elapsed. A pending increase can be cancelled by an admin before it
//!   executes, and thresholds are bounded by [`MAX_THRESHOLD`]. An admin can
//!   therefore never raise the threshold to make an above-threshold withdrawal
//!   immediate.
//! * A scheduled withdrawal can be cancelled by an admin until it executes.
//! * Pausing blocks withdrawals and scheduling but never blocks deposits, so
//!   fees already routed to the treasury are not lost during an incident.
//! * The timelock is a constant, not a settable parameter: shortening it would
//!   defeat its purpose, and changing it requires a contract upgrade.

#![no_std]
// Events::publish is deprecated in SDK 29, but its tuple topics and data are
// the event schema the indexer consumes; migrate events and the decoder together.
#![allow(deprecated)]

use soroban_sdk::{contract, contractimpl, contracttype, symbol_short, Address, Env};
use wpay_common::{access, pause, tokens, ttl, validation, Error, Role};

/// Delay applied to withdrawals above the token threshold and to threshold
/// increases (24 hours).
pub const TIMELOCK_SECS: u64 = 86_400;

/// Upper bound for a per-token immediate-withdrawal threshold (1e15 stroops).
/// Larger values are rejected with [`Error::LimitExceeded`] so a threshold can
/// never be used as an unbounded immediate-withdrawal bypass.
pub const MAX_THRESHOLD: i128 = 1_000_000_000_000_000;

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WithdrawalStatus {
    Scheduled,
    Executed,
    Cancelled,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ScheduledWithdrawal {
    pub id: u64,
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    pub execute_after: u64,
    pub status: WithdrawalStatus,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingThreshold {
    pub amount: i128,
    pub execute_after: u64,
}

#[contracttype]
#[derive(Clone, Debug)]
pub enum DataKey {
    Balance(Address),
    Threshold(Address),
    PendingThreshold(Address),
    Withdrawal(u64),
    NextWithdrawalId,
}

#[contract]
pub struct TreasuryVault;

#[contractimpl]
impl TreasuryVault {
    pub fn initialize(env: Env, admin: Address) -> Result<(), Error> {
        access::init_admin(&env, &admin)?;
        env.storage()
            .instance()
            .set(&DataKey::NextWithdrawalId, &1u64);
        Ok(())
    }

    /// Adds `amount` of `token` to the vault. Anyone may fund the treasury.
    pub fn deposit(env: Env, from: Address, token: Address, amount: i128) -> Result<i128, Error> {
        from.require_auth();
        validation::require_positive(amount)?;
        tokens::transfer(&env, &token, &from, &env.current_contract_address(), amount);
        let balance = Self::credit(&env, &token, amount)?;
        env.events()
            .publish((symbol_short!("deposit"), token), (from, amount, balance));
        Ok(balance)
    }

    /// Immediate withdrawal for amounts at or below the token threshold.
    pub fn withdraw(
        env: Env,
        caller: Address,
        token: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), Error> {
        pause::require_not_paused(&env)?;
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        validation::require_positive(amount)?;
        if amount > Self::threshold(env.clone(), token.clone()) {
            return Err(Error::TimelockActive);
        }
        Self::debit(&env, &token, amount)?;
        tokens::transfer(&env, &token, &env.current_contract_address(), &to, amount);
        env.events()
            .publish((symbol_short!("withdraw"), token), (to, amount, caller));
        Ok(())
    }

    /// Schedules an unlimited withdrawal that may execute after the timelock.
    pub fn schedule_withdrawal(
        env: Env,
        caller: Address,
        token: Address,
        to: Address,
        amount: i128,
    ) -> Result<u64, Error> {
        pause::require_not_paused(&env)?;
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        validation::require_positive(amount)?;
        if amount > Self::balance(env.clone(), token.clone()) {
            return Err(Error::InsufficientFunds);
        }
        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextWithdrawalId)
            .unwrap_or(1);
        let withdrawal = ScheduledWithdrawal {
            id,
            token: token.clone(),
            to,
            amount,
            execute_after: env.ledger().timestamp() + TIMELOCK_SECS,
            status: WithdrawalStatus::Scheduled,
        };
        env.storage()
            .persistent()
            .set(&DataKey::Withdrawal(id), &withdrawal);
        ttl::extend_persistent(&env, &DataKey::Withdrawal(id));
        env.storage()
            .instance()
            .set(&DataKey::NextWithdrawalId, &(id + 1));
        env.events().publish(
            (symbol_short!("schedule"), id),
            (token, amount, withdrawal.execute_after),
        );
        Ok(id)
    }

    pub fn execute_withdrawal(env: Env, caller: Address, withdrawal_id: u64) -> Result<(), Error> {
        pause::require_not_paused(&env)?;
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        let mut withdrawal = Self::get_withdrawal(env.clone(), withdrawal_id)?;
        if withdrawal.status != WithdrawalStatus::Scheduled {
            return Err(Error::InvalidState);
        }
        if env.ledger().timestamp() < withdrawal.execute_after {
            return Err(Error::TimelockNotElapsed);
        }
        Self::debit(&env, &withdrawal.token, withdrawal.amount)?;
        tokens::transfer(
            &env,
            &withdrawal.token,
            &env.current_contract_address(),
            &withdrawal.to,
            withdrawal.amount,
        );
        withdrawal.status = WithdrawalStatus::Executed;
        env.storage()
            .persistent()
            .set(&DataKey::Withdrawal(withdrawal_id), &withdrawal);
        ttl::extend_persistent(&env, &DataKey::Withdrawal(withdrawal_id));
        env.events().publish(
            (symbol_short!("executed"), withdrawal_id),
            (withdrawal.to, withdrawal.amount),
        );
        Ok(())
    }

    pub fn cancel_withdrawal(env: Env, caller: Address, withdrawal_id: u64) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        let mut withdrawal = Self::get_withdrawal(env.clone(), withdrawal_id)?;
        if withdrawal.status != WithdrawalStatus::Scheduled {
            return Err(Error::InvalidState);
        }
        withdrawal.status = WithdrawalStatus::Cancelled;
        env.storage()
            .persistent()
            .set(&DataKey::Withdrawal(withdrawal_id), &withdrawal);
        ttl::extend_persistent(&env, &DataKey::Withdrawal(withdrawal_id));
        env.events()
            .publish((symbol_short!("cancelwd"), withdrawal_id), caller);
        Ok(())
    }

    /// Proposes a new per-token withdrawal threshold. Decreases (including to
    /// zero) take effect immediately; increases are stored as a pending change
    /// and only apply after [`TIMELOCK_SECS`] via `execute_threshold_change`.
    /// Negative values are [`Error::InvalidInput`]; values above
    /// [`MAX_THRESHOLD`] are [`Error::LimitExceeded`].
    pub fn set_threshold(
        env: Env,
        caller: Address,
        token: Address,
        amount: i128,
    ) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        if amount < 0 {
            return Err(Error::InvalidInput);
        }
        if amount > MAX_THRESHOLD {
            return Err(Error::LimitExceeded);
        }
        let current = Self::threshold(env.clone(), token.clone());
        if amount <= current {
            env.storage()
                .instance()
                .set(&DataKey::Threshold(token.clone()), &amount);
            env.storage()
                .instance()
                .remove(&DataKey::PendingThreshold(token.clone()));
            env.events()
                .publish((symbol_short!("threshold"), token), (caller, amount));
            return Ok(());
        }
        let execute_after = env.ledger().timestamp() + TIMELOCK_SECS;
        env.storage().instance().set(
            &DataKey::PendingThreshold(token.clone()),
            &PendingThreshold {
                amount,
                execute_after,
            },
        );
        env.events().publish(
            (symbol_short!("thrpend"), token),
            (caller, amount, execute_after),
        );
        Ok(())
    }

    /// Applies a previously scheduled threshold increase after its timelock.
    pub fn execute_threshold_change(
        env: Env,
        caller: Address,
        token: Address,
    ) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        let pending: PendingThreshold = env
            .storage()
            .instance()
            .get(&DataKey::PendingThreshold(token.clone()))
            .ok_or(Error::NotFound)?;
        if env.ledger().timestamp() < pending.execute_after {
            return Err(Error::TimelockNotElapsed);
        }
        env.storage()
            .instance()
            .set(&DataKey::Threshold(token.clone()), &pending.amount);
        env.storage()
            .instance()
            .remove(&DataKey::PendingThreshold(token.clone()));
        env.events()
            .publish((symbol_short!("threxec"), token), (caller, pending.amount));
        Ok(())
    }

    /// Cancels a pending threshold increase before it becomes effective.
    pub fn cancel_threshold_change(env: Env, caller: Address, token: Address) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        let pending: PendingThreshold = env
            .storage()
            .instance()
            .get(&DataKey::PendingThreshold(token.clone()))
            .ok_or(Error::NotFound)?;
        env.storage()
            .instance()
            .remove(&DataKey::PendingThreshold(token.clone()));
        env.events().publish(
            (symbol_short!("thrcancel"), token),
            (caller, pending.amount),
        );
        Ok(())
    }

    pub fn pending_threshold(env: Env, token: Address) -> Option<PendingThreshold> {
        env.storage()
            .instance()
            .get(&DataKey::PendingThreshold(token))
    }

    pub fn balance(env: Env, token: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(token))
            .unwrap_or(0)
    }

    pub fn threshold(env: Env, token: Address) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::Threshold(token))
            .unwrap_or(0)
    }

    pub fn get_withdrawal(env: Env, id: u64) -> Result<ScheduledWithdrawal, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Withdrawal(id))
            .ok_or(Error::NotFound)
    }

    pub fn next_withdrawal_id(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::NextWithdrawalId)
            .unwrap_or(1)
    }

    pub fn set_upgrade_manager(env: Env, caller: Address, manager: Address) -> Result<(), Error> {
        wpay_common::upgrade::set_manager(&env, &caller, &manager)
    }

    pub fn upgrade_manager(env: Env) -> Option<Address> {
        wpay_common::upgrade::manager(&env)
    }

    pub fn upgrade(
        env: Env,
        caller: Address,
        wasm_hash: soroban_sdk::BytesN<32>,
    ) -> Result<(), Error> {
        wpay_common::upgrade::apply(&env, &caller, &wasm_hash)
    }

    pub fn grant_role(
        env: Env,
        caller: Address,
        role: Role,
        account: Address,
    ) -> Result<(), Error> {
        access::grant(&env, &caller, role, &account)
    }

    /// Revokes `role` from `account`. Caller must hold `Admin`; an admin cannot
    /// revoke its own `Admin` role (use `transfer_admin` to hand it over).
    pub fn revoke_role(
        env: Env,
        caller: Address,
        role: Role,
        account: Address,
    ) -> Result<(), Error> {
        access::revoke(&env, &caller, role, &account)
    }

    /// Atomically moves `Admin` from `caller` to `new_admin`; both must sign.
    pub fn transfer_admin(env: Env, caller: Address, new_admin: Address) -> Result<(), Error> {
        access::transfer_admin(&env, &caller, &new_admin)
    }

    /// The primary administrator recorded by `initialize`/`transfer_admin`.
    pub fn admin(env: Env) -> Option<Address> {
        access::admin(&env)
    }

    pub fn has_role(env: Env, role: Role, account: Address) -> bool {
        access::has_role(&env, role, &account)
    }

    pub fn set_pause_authority(env: Env, caller: Address, authority: Address) -> Result<(), Error> {
        pause::set_authority(&env, &caller, &authority)
    }

    pub fn set_paused(env: Env, caller: Address, paused: bool) -> Result<(), Error> {
        pause::set_paused(&env, &caller, paused)
    }

    pub fn is_paused(env: Env) -> bool {
        pause::is_paused(&env)
    }

    /// Permissionless keep-alive: extends this contract's instance storage and
    /// code TTL so idle configuration, roles and pause state are not archived.
    pub fn extend_ttl(env: Env) {
        ttl::extend_instance(&env);
    }
}

impl TreasuryVault {
    fn credit(env: &Env, token: &Address, amount: i128) -> Result<i128, Error> {
        let balance: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(token.clone()))
            .unwrap_or(0);
        let balance = balance.checked_add(amount).ok_or(Error::InvalidInput)?;
        env.storage()
            .persistent()
            .set(&DataKey::Balance(token.clone()), &balance);
        ttl::extend_persistent(env, &DataKey::Balance(token.clone()));
        Ok(balance)
    }

    fn debit(env: &Env, token: &Address, amount: i128) -> Result<(), Error> {
        let balance: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(token.clone()))
            .unwrap_or(0);
        if balance < amount {
            return Err(Error::InsufficientFunds);
        }
        env.storage()
            .persistent()
            .set(&DataKey::Balance(token.clone()), &(balance - amount));
        ttl::extend_persistent(env, &DataKey::Balance(token.clone()));
        Ok(())
    }
}

#[cfg(test)]
mod test;
