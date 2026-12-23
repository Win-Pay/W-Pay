//! # UpgradeManager
//!
//! Timelocked, target-bound contract-upgrade approvals. A wasm hash is
//! proposed for one specific target contract, becomes executable after
//! [`MIN_DELAY_SECS`], and can be cancelled before the target applies it.
//!
//! Flow for a governed contract (everything except this manager):
//! 1. Admin proposes `(target, wasm_hash)`. The proposal binds the target
//!    contract address from the start; re-proposing replaces it and restarts
//!    the delay.
//! 2. After the delay, admin calls [`UpgradeManager::execute`] with the same
//!    target. This consumes the pending proposal and records an approval bound
//!    to `(target, wasm_hash)`.
//! 3. The target's admin invokes the target's own `upgrade(caller, wasm_hash)`
//!    entry point. The target calls [`UpgradeManager::consume_upgrade`] (with
//!    the target contract's authorization), consumes the matching approval,
//!    and only then updates its own wasm.
//!
//! The manager itself uses [`UpgradeManager::propose`] + delay +
//! [`UpgradeManager::upgrade_self`], which also requires the pending target to
//! equal the manager's address.
//!
//! Security assumptions:
//! * Only an admin may propose, execute, cancel or self-upgrade.
//! * Approvals are bound to one target contract and one wasm hash; an approval
//!   for one target cannot be applied to another contract or with a different
//!   hash.
//! * Nothing is executable before the delay has elapsed; cancellation removes
//!   both pending proposals and unconsumed approvals.
//! * Re-proposing replaces the pending proposal and restarts the delay, so a
//!   compromised admin cannot "refresh" a proposal to make it instantly valid.
//! * `consume_upgrade` requires the target contract's authorization, so an
//!   unrelated account or contract cannot burn another target's approval.
//! * Consuming removes the approval before the target updates its wasm, so a
//!   failed update cannot leave an executable approval behind.

#![no_std]
// Events::publish is deprecated in SDK 29, but its tuple topics and data are
// the event schema the indexer consumes; migrate events and the decoder together.
#![allow(deprecated)]

use soroban_sdk::{contract, contractimpl, contracttype, symbol_short, Address, BytesN, Env};
use wpay_common::{access, ttl, Error, Role};

pub const MIN_DELAY_SECS: u64 = 3_600;
pub const MAX_DELAY_SECS: u64 = 30 * 86_400;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingUpgrade {
    pub target: Address,
    pub wasm_hash: BytesN<32>,
    pub proposed_at: u64,
    pub executable_at: u64,
}

/// An authorization that passed the timelock and is ready for its target to
/// consume. One record per target so several contracts can be upgraded.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApprovedUpgrade {
    pub target: Address,
    pub wasm_hash: BytesN<32>,
    pub approved_at: u64,
    pub approved_by: Address,
}

#[contracttype]
#[derive(Clone, Debug)]
pub enum DataKey {
    Pending,
    Approved(Address),
    Delay,
}

#[contract]
pub struct UpgradeManager;

#[contractimpl]
impl UpgradeManager {
    pub fn initialize(env: Env, admin: Address, delay_secs: u64) -> Result<(), Error> {
        access::init_admin(&env, &admin)?;
        if !(MIN_DELAY_SECS..=MAX_DELAY_SECS).contains(&delay_secs) {
            return Err(Error::InvalidInput);
        }
        env.storage().instance().set(&DataKey::Delay, &delay_secs);
        Ok(())
    }

    /// Proposes (or replaces) a wasm hash for `target`. Starts a new timelock.
    pub fn propose(
        env: Env,
        caller: Address,
        target: Address,
        wasm_hash: BytesN<32>,
    ) -> Result<u64, Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        let delay = Self::delay(env.clone());
        let now = env.ledger().timestamp();
        let executable_at = now.checked_add(delay).ok_or(Error::InvalidInput)?;
        let pending = PendingUpgrade {
            target: target.clone(),
            wasm_hash: wasm_hash.clone(),
            proposed_at: now,
            executable_at,
        };
        env.storage().instance().set(&DataKey::Pending, &pending);
        env.events().publish(
            (symbol_short!("propose"),),
            (caller, target, wasm_hash, executable_at),
        );
        Ok(executable_at)
    }

    /// Consumes the pending proposal once the delay has elapsed and records an
    /// approval bound to `(target, wasm_hash)`. The target's own `upgrade`
    /// entry point applies it via [`Self::consume_upgrade`].
    pub fn execute(env: Env, caller: Address, target: Address) -> Result<BytesN<32>, Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        let pending = Self::get_pending(env.clone())?;
        if pending.target != target {
            return Err(Error::Unauthorized);
        }
        let now = env.ledger().timestamp();
        if now < pending.executable_at {
            return Err(Error::TimelockNotElapsed);
        }
        env.storage().instance().remove(&DataKey::Pending);
        let approved = ApprovedUpgrade {
            target: target.clone(),
            wasm_hash: pending.wasm_hash.clone(),
            approved_at: now,
            approved_by: caller.clone(),
        };
        env.storage()
            .instance()
            .set(&DataKey::Approved(target.clone()), &approved);
        env.events().publish(
            (symbol_short!("execute"),),
            (caller, target, pending.wasm_hash.clone()),
        );
        Ok(pending.wasm_hash)
    }

    /// Called by a target contract during its own `upgrade` entry point.
    ///
    /// Requires the target contract's authorization and consumes the approval
    /// only when the target address and wasm hash both match.
    pub fn consume_upgrade(env: Env, target: Address, wasm_hash: BytesN<32>) -> Result<(), Error> {
        target.require_auth();
        let key = DataKey::Approved(target.clone());
        let approved: ApprovedUpgrade =
            env.storage().instance().get(&key).ok_or(Error::NotFound)?;
        if approved.wasm_hash != wasm_hash {
            return Err(Error::InvalidInput);
        }
        env.storage().instance().remove(&key);
        env.events()
            .publish((symbol_short!("consume"),), (target, wasm_hash));
        Ok(())
    }

    /// Applies the pending hash to this contract once the delay has elapsed.
    pub fn upgrade_self(env: Env, caller: Address) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        let pending = Self::get_pending(env.clone())?;
        let current = env.current_contract_address();
        if pending.target != current {
            return Err(Error::Unauthorized);
        }
        if env.ledger().timestamp() < pending.executable_at {
            return Err(Error::TimelockNotElapsed);
        }
        env.storage().instance().remove(&DataKey::Pending);
        env.deployer()
            .update_current_contract_wasm(pending.wasm_hash.clone());
        env.events().publish(
            (symbol_short!("upgraded"),),
            (current, pending.wasm_hash, caller),
        );
        Ok(())
    }

    /// Cancels a pending proposal or an unconsumed approval for `target`.
    pub fn cancel(env: Env, caller: Address, target: Address) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        if let Some(pending) = env
            .storage()
            .instance()
            .get::<_, PendingUpgrade>(&DataKey::Pending)
        {
            if pending.target != target {
                return Err(Error::Unauthorized);
            }
            env.storage().instance().remove(&DataKey::Pending);
            env.events().publish(
                (symbol_short!("cancel"),),
                (caller, target, pending.wasm_hash),
            );
            return Ok(());
        }
        let approved = Self::approved(env.clone(), target.clone()).ok_or(Error::NotFound)?;
        env.storage()
            .instance()
            .remove(&DataKey::Approved(target.clone()));
        env.events()
            .publish((symbol_short!("cancel"),), (caller, target, approved));
        Ok(())
    }

    pub fn pending(env: Env) -> Option<PendingUpgrade> {
        env.storage().instance().get(&DataKey::Pending)
    }

    /// The approved wasm hash for `target`, if it passed the timelock and has
    /// not been consumed or cancelled yet.
    pub fn approved(env: Env, target: Address) -> Option<BytesN<32>> {
        env.storage()
            .instance()
            .get::<_, ApprovedUpgrade>(&DataKey::Approved(target))
            .map(|approved| approved.wasm_hash)
    }

    /// True when a proposal exists and its delay has elapsed.
    pub fn is_ready(env: Env) -> bool {
        match Self::pending(env.clone()) {
            Some(pending) => env.ledger().timestamp() >= pending.executable_at,
            None => false,
        }
    }

    pub fn delay(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::Delay).unwrap_or(0)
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

    /// Permissionless keep-alive: extends this contract's instance storage and
    /// code TTL so idle configuration, roles and pause state are not archived.
    pub fn extend_ttl(env: Env) {
        ttl::extend_instance(&env);
    }
}

impl UpgradeManager {
    fn get_pending(env: Env) -> Result<PendingUpgrade, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Pending)
            .ok_or(Error::NotFound)
    }
}

#[cfg(test)]
mod test;
