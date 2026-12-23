//! # ConfigurationManager
//!
//! Typed platform configuration. Values are stored per key with an explicit
//! type tag so a misconfigured write cannot be silently read back as the wrong
//! type; reads return `None` for unset keys and typed getters return a typed
//! error instead of panicking.
//!
//! Key/type/range rules, enforced before any write is stored:
//! * `PlatformFeeBps` and `MaxFeeBps` require `U32` in
//!   `0..=ABSOLUTE_MAX_FEE_BPS` (1_000 bps = 10%); values above the ceiling
//!   fail with `LimitExceeded`.
//! * `Treasury`, `PriceOracle` and `EmergencyPause` require `Address`.
//! * `SettlementWindowSecs` requires `U64` in
//!   `MIN_SETTLEMENT_WINDOW_SECS..=MAX_SETTLEMENT_WINDOW_SECS` (1 second to
//!   30 days); zero fails with `InvalidInput` and values above the maximum
//!   fail with `LimitExceeded`.
//! * `MinPaymentAmount` requires `I128` in `0..=MAX_MIN_PAYMENT_AMOUNT`;
//!   negative values fail with `InvalidInput` and values above the maximum
//!   fail with `LimitExceeded`.
//! * `Custom(Symbol)` keys are rejected with `InvalidInput` until an explicit
//!   schema/registry exists. A custom key never bypasses type validation.
//!
//! Any other key/value variant pairing fails with `InvalidInput`. Rejected
//! writes leave the stored value and version untouched and emit no event.
//!
//! Security assumptions:
//! * Only an admin may write (`set`), and every write is preceded by
//!   [`validate`], which rejects out-of-range fee values.
//! * Configuration is instance storage: small, bounded and read on nearly every
//!   privileged call.
//! * There is no key deletion entry point, so a typo cannot remove a safety
//!   limit.

#![no_std]
// Events::publish is deprecated in SDK 29, but its tuple topics and data are
// the event schema the indexer consumes; migrate events and the decoder together.
#![allow(deprecated)]

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, BytesN, Env, Symbol,
};
use wpay_common::{access, ttl, Error, Role};

/// Well-known configuration keys plus an escape hatch for app-specific values.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ConfigKey {
    PlatformFeeBps,
    MaxFeeBps,
    Treasury,
    SettlementWindowSecs,
    MinPaymentAmount,
    PriceOracle,
    EmergencyPause,
    Custom(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ConfigValue {
    U32(u32),
    U64(u64),
    I128(i128),
    Address(Address),
    Bool(bool),
    Symbol(Symbol),
    Bytes32(BytesN<32>),
}

#[contracttype]
#[derive(Clone, Debug)]
pub enum DataKey {
    Config(ConfigKey),
    Version,
}

/// Hard ceiling on platform fees (10%).
pub const ABSOLUTE_MAX_FEE_BPS: u32 = 1_000;

/// Minimum settlement window (1 second).
pub const MIN_SETTLEMENT_WINDOW_SECS: u64 = 1;

/// Maximum settlement window (30 days).
pub const MAX_SETTLEMENT_WINDOW_SECS: u64 = 30 * 86_400;

/// Maximum minimum-payment threshold (matches the treasury threshold bound).
pub const MAX_MIN_PAYMENT_AMOUNT: i128 = 1_000_000_000_000_000;

#[contract]
pub struct ConfigurationManager;

#[contractimpl]
impl ConfigurationManager {
    pub fn initialize(env: Env, admin: Address) -> Result<(), Error> {
        access::init_admin(&env, &admin)?;
        env.storage().instance().set(&DataKey::Version, &1u32);
        Ok(())
    }

    /// Validates and stores `value` under `key`. Admin only.
    pub fn set(env: Env, caller: Address, key: ConfigKey, value: ConfigValue) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        validate(&key, &value)?;

        env.storage()
            .instance()
            .set(&DataKey::Config(key.clone()), &value);
        let version: u32 = env.storage().instance().get(&DataKey::Version).unwrap_or(0);
        env.storage()
            .instance()
            .set(&DataKey::Version, &(version + 1));

        env.events()
            .publish((symbol_short!("set"),), (caller, key, version + 1));
        Ok(())
    }

    pub fn get(env: Env, key: ConfigKey) -> Option<ConfigValue> {
        env.storage().instance().get(&DataKey::Config(key))
    }

    pub fn get_u32(env: Env, key: ConfigKey) -> Result<u32, Error> {
        match Self::get(env, key) {
            Some(ConfigValue::U32(v)) => Ok(v),
            Some(_) => Err(Error::InvalidInput),
            None => Err(Error::NotFound),
        }
    }

    pub fn get_i128(env: Env, key: ConfigKey) -> Result<i128, Error> {
        match Self::get(env, key) {
            Some(ConfigValue::I128(v)) => Ok(v),
            Some(_) => Err(Error::InvalidInput),
            None => Err(Error::NotFound),
        }
    }

    pub fn get_address(env: Env, key: ConfigKey) -> Result<Address, Error> {
        match Self::get(env, key) {
            Some(ConfigValue::Address(v)) => Ok(v),
            Some(_) => Err(Error::InvalidInput),
            None => Err(Error::NotFound),
        }
    }

    pub fn get_bool(env: Env, key: ConfigKey) -> Result<bool, Error> {
        match Self::get(env, key) {
            Some(ConfigValue::Bool(v)) => Ok(v),
            Some(_) => Err(Error::InvalidInput),
            None => Err(Error::NotFound),
        }
    }

    /// Monotonic write counter, useful for cache invalidation off-chain.
    pub fn version(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Version).unwrap_or(0)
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

    /// Grants `role` to `account`. Caller must hold `Admin`.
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

    pub fn has(env: Env, key: ConfigKey) -> bool {
        env.storage().instance().has(&DataKey::Config(key))
    }

    /// Permissionless keep-alive: extends this contract's instance storage and
    /// code TTL so idle configuration, roles and pause state are not archived.
    pub fn extend_ttl(env: Env) {
        ttl::extend_instance(&env);
    }
}

/// Type- and range-checks a configuration value.
fn validate(key: &ConfigKey, value: &ConfigValue) -> Result<(), Error> {
    match key {
        ConfigKey::PlatformFeeBps | ConfigKey::MaxFeeBps => match value {
            ConfigValue::U32(bps) if *bps <= ABSOLUTE_MAX_FEE_BPS => Ok(()),
            ConfigValue::U32(_) => Err(Error::LimitExceeded),
            _ => Err(Error::InvalidInput),
        },
        ConfigKey::Treasury | ConfigKey::PriceOracle | ConfigKey::EmergencyPause => match value {
            ConfigValue::Address(_) => Ok(()),
            _ => Err(Error::InvalidInput),
        },
        ConfigKey::SettlementWindowSecs => match value {
            ConfigValue::U64(secs) if *secs < MIN_SETTLEMENT_WINDOW_SECS => {
                Err(Error::InvalidInput)
            }
            ConfigValue::U64(secs) if *secs > MAX_SETTLEMENT_WINDOW_SECS => {
                Err(Error::LimitExceeded)
            }
            ConfigValue::U64(_) => Ok(()),
            _ => Err(Error::InvalidInput),
        },
        ConfigKey::MinPaymentAmount => match value {
            ConfigValue::I128(amount) if *amount < 0 => Err(Error::InvalidInput),
            ConfigValue::I128(amount) if *amount > MAX_MIN_PAYMENT_AMOUNT => {
                Err(Error::LimitExceeded)
            }
            ConfigValue::I128(_) => Ok(()),
            _ => Err(Error::InvalidInput),
        },
        // Custom keys need an explicit schema before they can be written;
        // accepting arbitrary variants would defeat typed configuration.
        ConfigKey::Custom(_) => Err(Error::InvalidInput),
    }
}

#[cfg(test)]
mod test;
