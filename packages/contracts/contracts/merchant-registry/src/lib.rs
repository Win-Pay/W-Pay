//! # MerchantRegistry
//!
//! On-chain merchant records: one merchant per owner address, an explicit
//! approval lifecycle, and the settlement address revenue is routed to.
//!
//! State machine:
//!
//! ```text
//! register -> Pending --approve--> Active <--reactivate-- Suspended
//!                                   |                      ^
//!                                   +------suspend---------+
//!                                   |
//!                               close --> Closed (terminal)
//! ```
//!
//! Security assumptions:
//! * Registration is self-service and requires the owner's authorization, so an
//!   address can only register itself.
//! * Approval, suspension and reactivation require local `Operator`; closing
//!   requires the merchant owner.
//! * A closed merchant is terminal — it cannot be reopened, which keeps the
//!   settlement history of an offboarded merchant unambiguous.
//! * `settlement` is a plain address, not validated against a Stellar account
//!   existance check; the API verifies the account before submitting.

#![no_std]
// Events::publish is deprecated in SDK 29, but its tuple topics and data are
// the event schema the indexer consumes; migrate events and the decoder together.
#![allow(deprecated)]

use soroban_sdk::{contract, contractimpl, contracttype, symbol_short, Address, Env, String};
use wpay_common::{access, ttl, validation, Error, Role};

pub use wpay_common::{Merchant, MerchantStatus};

pub const MAX_NAME_LEN: u32 = 64;
pub const MAX_FEE_BPS: u32 = 1_000;

#[contracttype]
#[derive(Clone, Debug)]
pub enum DataKey {
    Merchant(u64),
    Owner(Address),
    NextId,
    Count,
    ActiveCount,
}

#[contract]
pub struct MerchantRegistry;

#[contractimpl]
impl MerchantRegistry {
    pub fn initialize(env: Env, admin: Address) -> Result<(), Error> {
        access::init_admin(&env, &admin)?;
        env.storage().instance().set(&DataKey::NextId, &1u64);
        Ok(())
    }

    /// Self-service registration. `fee_bps` is retained as legacy metadata;
    /// payment contracts use FeeManager as the fee source of truth.
    pub fn register(
        env: Env,
        owner: Address,
        settlement: Address,
        name: String,
        fee_bps: u32,
    ) -> Result<u64, Error> {
        access::require_initialized(&env)?;
        owner.require_auth();
        wpay_common::pause::require_not_paused(&env)?;
        validation::require_bps(fee_bps, MAX_FEE_BPS)?;
        if name.is_empty() || name.len() > MAX_NAME_LEN {
            return Err(Error::InvalidInput);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::Owner(owner.clone()))
        {
            return Err(Error::AlreadyExists);
        }

        let id: u64 = env.storage().instance().get(&DataKey::NextId).unwrap_or(1);
        let merchant = Merchant {
            id,
            owner: owner.clone(),
            settlement,
            name,
            fee_bps,
            status: MerchantStatus::Pending,
            created_at: env.ledger().timestamp(),
        };

        env.storage()
            .persistent()
            .set(&DataKey::Merchant(id), &merchant);
        ttl::extend_persistent(&env, &DataKey::Merchant(id));
        env.storage()
            .persistent()
            .set(&DataKey::Owner(owner.clone()), &id);
        ttl::extend_persistent(&env, &DataKey::Owner(owner.clone()));
        env.storage().instance().set(&DataKey::NextId, &(id + 1));
        let count: u64 = env.storage().instance().get(&DataKey::Count).unwrap_or(0);
        env.storage().instance().set(&DataKey::Count, &(count + 1));

        env.events()
            .publish((symbol_short!("register"),), (id, owner));
        Ok(id)
    }

    /// Pending -> Active. Operator only.
    pub fn approve(env: Env, caller: Address, id: u64) -> Result<(), Error> {
        wpay_common::pause::require_not_paused(&env)?;
        caller.require_auth();
        access::require_role(&env, Role::Operator, &caller)?;
        let mut merchant = Self::get(env.clone(), id)?;
        if merchant.status != MerchantStatus::Pending {
            return Err(Error::InvalidState);
        }
        merchant.status = MerchantStatus::Active;
        env.storage()
            .persistent()
            .set(&DataKey::Merchant(id), &merchant);
        ttl::extend_persistent(&env, &DataKey::Merchant(id));
        let active: u64 = env
            .storage()
            .instance()
            .get(&DataKey::ActiveCount)
            .unwrap_or(0);
        env.storage()
            .instance()
            .set(&DataKey::ActiveCount, &(active + 1));
        env.events().publish((symbol_short!("approve"), id), caller);
        Ok(())
    }

    /// Active -> Suspended. Operator only. Suspended merchants must not be
    /// allowed to create new payments by the consuming contracts.
    pub fn suspend(env: Env, caller: Address, id: u64) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Operator, &caller)?;
        let mut merchant = Self::get(env.clone(), id)?;
        if merchant.status != MerchantStatus::Active {
            return Err(Error::InvalidState);
        }
        merchant.status = MerchantStatus::Suspended;
        env.storage()
            .persistent()
            .set(&DataKey::Merchant(id), &merchant);
        ttl::extend_persistent(&env, &DataKey::Merchant(id));
        let active: u64 = env
            .storage()
            .instance()
            .get(&DataKey::ActiveCount)
            .unwrap_or(0);
        env.storage()
            .instance()
            .set(&DataKey::ActiveCount, &active.saturating_sub(1));
        env.events().publish((symbol_short!("suspend"), id), caller);
        Ok(())
    }

    /// Suspended -> Active. Operator only.
    pub fn reactivate(env: Env, caller: Address, id: u64) -> Result<(), Error> {
        wpay_common::pause::require_not_paused(&env)?;
        caller.require_auth();
        access::require_role(&env, Role::Operator, &caller)?;
        let mut merchant = Self::get(env.clone(), id)?;
        if merchant.status != MerchantStatus::Suspended {
            return Err(Error::InvalidState);
        }
        merchant.status = MerchantStatus::Active;
        env.storage()
            .persistent()
            .set(&DataKey::Merchant(id), &merchant);
        ttl::extend_persistent(&env, &DataKey::Merchant(id));
        let active: u64 = env
            .storage()
            .instance()
            .get(&DataKey::ActiveCount)
            .unwrap_or(0);
        env.storage()
            .instance()
            .set(&DataKey::ActiveCount, &(active + 1));
        // Reuse the approve event so the indexer projects the merchant back to
        // ACTIVE exactly as it does for first approval.
        env.events().publish((symbol_short!("approve"), id), caller);
        Ok(())
    }

    /// Terminal offboarding by the owner.
    pub fn close(env: Env, owner: Address, id: u64) -> Result<(), Error> {
        wpay_common::pause::require_not_paused(&env)?;
        let mut merchant = Self::get(env.clone(), id)?;
        if merchant.owner != owner {
            return Err(Error::Unauthorized);
        }
        owner.require_auth();
        if merchant.status == MerchantStatus::Closed {
            return Err(Error::InvalidState);
        }
        let was_active = merchant.status == MerchantStatus::Active;
        merchant.status = MerchantStatus::Closed;
        env.storage()
            .persistent()
            .set(&DataKey::Merchant(id), &merchant);
        ttl::extend_persistent(&env, &DataKey::Merchant(id));
        if was_active {
            let active: u64 = env
                .storage()
                .instance()
                .get(&DataKey::ActiveCount)
                .unwrap_or(0);
            env.storage()
                .instance()
                .set(&DataKey::ActiveCount, &active.saturating_sub(1));
        }
        env.events().publish((symbol_short!("close"), id), owner);
        Ok(())
    }

    /// Owner-only settlement address rotation.
    pub fn update_settlement(
        env: Env,
        owner: Address,
        id: u64,
        settlement: Address,
    ) -> Result<(), Error> {
        wpay_common::pause::require_not_paused(&env)?;
        let mut merchant = Self::get(env.clone(), id)?;
        if merchant.owner != owner {
            return Err(Error::Unauthorized);
        }
        owner.require_auth();
        if merchant.status == MerchantStatus::Closed {
            return Err(Error::InvalidState);
        }
        merchant.settlement = settlement.clone();
        env.storage()
            .persistent()
            .set(&DataKey::Merchant(id), &merchant);
        ttl::extend_persistent(&env, &DataKey::Merchant(id));
        env.events()
            .publish((symbol_short!("settle"), id), settlement);
        Ok(())
    }

    /// Updates legacy registry metadata only; this does not change FeeManager rates.
    pub fn set_fee_bps(env: Env, caller: Address, id: u64, fee_bps: u32) -> Result<(), Error> {
        wpay_common::pause::require_not_paused(&env)?;
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        validation::require_bps(fee_bps, MAX_FEE_BPS)?;
        let mut merchant = Self::get(env.clone(), id)?;
        merchant.fee_bps = fee_bps;
        env.storage()
            .persistent()
            .set(&DataKey::Merchant(id), &merchant);
        ttl::extend_persistent(&env, &DataKey::Merchant(id));
        Ok(())
    }

    pub fn get(env: Env, id: u64) -> Result<Merchant, Error> {
        let key = DataKey::Merchant(id);
        let merchant = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::NotFound)?;
        ttl::extend_persistent(&env, &key);
        Ok(merchant)
    }

    /// Permissionless keep-alive for one merchant's record and owner index.
    pub fn extend_merchant_ttl(env: Env, id: u64) -> Result<(), Error> {
        let merchant = Self::get(env.clone(), id)?;
        ttl::extend_persistent(&env, &DataKey::Owner(merchant.owner));
        ttl::extend_instance(&env);
        Ok(())
    }

    pub fn merchant_of(env: Env, owner: Address) -> Option<u64> {
        env.storage().persistent().get(&DataKey::Owner(owner))
    }

    pub fn is_active(env: Env, id: u64) -> bool {
        matches!(Self::get(env, id), Ok(m) if m.status == MerchantStatus::Active)
    }

    pub fn count(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::Count).unwrap_or(0)
    }

    pub fn active_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::ActiveCount)
            .unwrap_or(0)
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

    /// Sets the address allowed to pause this contract, normally the
    /// `EmergencyPause` contract. Admin only.
    pub fn set_pause_authority(env: Env, caller: Address, authority: Address) -> Result<(), Error> {
        wpay_common::pause::set_authority(&env, &caller, &authority)
    }

    pub fn set_paused(env: Env, caller: Address, paused: bool) -> Result<(), Error> {
        wpay_common::pause::set_paused(&env, &caller, paused)
    }

    pub fn is_paused(env: Env) -> bool {
        wpay_common::pause::is_paused(&env)
    }

    /// Permissionless keep-alive: extends this contract's instance storage and
    /// code TTL so idle configuration, roles and pause state are not archived.
    pub fn extend_ttl(env: Env) {
        ttl::extend_instance(&env);
    }
}

#[cfg(test)]
mod test;
