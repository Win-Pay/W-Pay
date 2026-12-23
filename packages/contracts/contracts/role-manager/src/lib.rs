//! # RoleManager
//!
//! Canonical registry for platform-level roles (admin, operator, auditor,
//! pauser). Individual contracts still enforce their own local role table —
//! this contract is the source of truth that dashboards and the API read, and
//! the place operators are onboarded.
//!
//! Security assumptions:
//! * The first admin is set exactly once in `initialize`; there is no re-init.
//! * `grant_role`/`revoke_role` require the caller's authorization *and* the
//!   `Admin` role.
//! * An admin cannot revoke their own `Admin` role, so the registry can never
//!   be left with zero administrators by an accidental self-revoke.
//! * Role enumeration is capped at [`MAX_HOLDERS_PER_ROLE`] to keep the ledger
//!   entry bounded; exceeding the cap is an explicit error, not silent loss.

#![no_std]
// Events::publish is deprecated in SDK 29, but its tuple topics and data are
// the event schema the indexer consumes; migrate events and the decoder together.
#![allow(deprecated)]

use soroban_sdk::{contract, contractimpl, contracttype, symbol_short, Address, Env, Vec};
use wpay_common::{access, ttl, Error, Role};

/// Upper bound on holders tracked per role. Keeps enumeration affordable.
pub const MAX_HOLDERS_PER_ROLE: u32 = 100;

#[contracttype]
#[derive(Clone, Debug)]
pub enum DataKey {
    Holders(Role),
    RoleCount(Role),
}

#[contract]
pub struct RoleManager;

#[contractimpl]
impl RoleManager {
    /// One-time initialization. `admin` becomes the first administrator.
    pub fn initialize(env: Env, admin: Address) -> Result<(), Error> {
        access::init_admin(&env, &admin)?;
        let mut holders = Vec::new(&env);
        holders.push_back(admin.clone());
        env.storage()
            .persistent()
            .set(&DataKey::Holders(Role::Admin), &holders);
        ttl::extend_persistent(&env, &DataKey::Holders(Role::Admin));
        env.storage()
            .persistent()
            .set(&DataKey::RoleCount(Role::Admin), &1u32);
        ttl::extend_persistent(&env, &DataKey::RoleCount(Role::Admin));
        env.events().publish((symbol_short!("init"),), admin);
        Ok(())
    }

    /// Grants `role` to `account`. Caller must be an admin.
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
        access::grant(&env, &caller, role, &account)?;

        let key = DataKey::Holders(role);
        let mut holders: Vec<Address> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| Vec::new(&env));
        if !holders.contains(&account) {
            if holders.len() >= MAX_HOLDERS_PER_ROLE {
                return Err(Error::LimitExceeded);
            }
            holders.push_back(account.clone());
            env.storage().persistent().set(&key, &holders);
            ttl::extend_persistent(&env, &key);
            let count_key = DataKey::RoleCount(role);
            let count: u32 = env.storage().persistent().get(&count_key).unwrap_or(0);
            env.storage().persistent().set(&count_key, &(count + 1));
            ttl::extend_persistent(&env, &count_key);
        }

        // `access::grant` publishes the ("grant", role) event.
        Ok(())
    }

    /// Revokes `role` from `account`. Caller must be an admin.
    pub fn revoke_role(
        env: Env,
        caller: Address,
        role: Role,
        account: Address,
    ) -> Result<(), Error> {
        access::revoke(&env, &caller, role, &account)?;

        let key = DataKey::Holders(role);
        let holders: Vec<Address> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| Vec::new(&env));
        let mut kept = Vec::new(&env);
        for holder in holders.iter() {
            if holder != account {
                kept.push_back(holder);
            }
        }
        env.storage().persistent().set(&key, &kept);
        ttl::extend_persistent(&env, &key);
        env.storage()
            .persistent()
            .set(&DataKey::RoleCount(role), &kept.len());
        ttl::extend_persistent(&env, &DataKey::RoleCount(role));

        // `access::revoke` publishes the ("revoke", role) event.
        Ok(())
    }

    /// Hands `Admin` to `new_admin` without leaving the old admin in place.
    /// Both addresses must sign; the caller loses `Admin` in the same call.
    pub fn transfer_admin(env: Env, caller: Address, new_admin: Address) -> Result<(), Error> {
        // Grants the new admin, removes the caller and publishes ("xfer",).
        access::transfer_admin(&env, &caller, &new_admin)?;

        let key = DataKey::Holders(Role::Admin);
        let holders: Vec<Address> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| Vec::new(&env));
        let mut kept = Vec::new(&env);
        for holder in holders.iter() {
            if holder != caller {
                kept.push_back(holder);
            }
        }
        if !kept.contains(&new_admin) {
            kept.push_back(new_admin.clone());
        }
        env.storage().persistent().set(&key, &kept);
        ttl::extend_persistent(&env, &key);
        env.storage()
            .persistent()
            .set(&DataKey::RoleCount(Role::Admin), &kept.len());
        ttl::extend_persistent(&env, &DataKey::RoleCount(Role::Admin));
        Ok(())
    }

    /// The primary administrator recorded by `initialize`/`transfer_admin`.
    pub fn admin(env: Env) -> Option<Address> {
        access::admin(&env)
    }

    pub fn has_role(env: Env, role: Role, account: Address) -> bool {
        access::has_role(&env, role, &account)
    }

    pub fn is_admin(env: Env, account: Address) -> bool {
        access::has_role(&env, Role::Admin, &account)
    }

    /// Every address currently holding `role`, in grant order.
    pub fn holders(env: Env, role: Role) -> Vec<Address> {
        env.storage()
            .persistent()
            .get(&DataKey::Holders(role))
            .unwrap_or_else(|| Vec::new(&env))
    }

    pub fn role_count(env: Env, role: Role) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::RoleCount(role))
            .unwrap_or(0)
    }

    /// Permissionless keep-alive: extends this contract's instance storage and
    /// code TTL so idle configuration, roles and pause state are not archived.
    pub fn extend_ttl(env: Env) {
        ttl::extend_instance(&env);
    }
}

#[cfg(test)]
mod test;
