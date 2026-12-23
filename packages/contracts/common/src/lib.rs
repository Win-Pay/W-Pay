//! Shared primitives for W-Pay Soroban contracts.
//!
//! Every contract in this workspace stores its own state, so these storage keys
//! never collide across contracts. Keeping role, pause and validation logic in
//! one place means a security fix only has to be made once.

#![no_std]
// Events::publish and update_current_contract_wasm are deprecated in SDK 29, but
// the tuple event schema is consumed by the indexer; migrate events and the
// decoder together.
#![allow(deprecated)]

use soroban_sdk::{contractclient, contracterror, contracttype, Address, BytesN, Env, String};

/// Maximum time between creating an escrow and its `release_at` timestamp.
///
/// Mirrors `ESCROW_MAX_RELEASE_HORIZON_MS` in `@wpay/types`; both the contract
/// and the API enforce the same 365-day window so direct contract callers and
/// API clients agree on what is a valid release date.
pub const MAX_ESCROW_RELEASE_HORIZON_SECS: u64 = 365 * 24 * 60 * 60;

/// Errors shared by every W-Pay contract.
///
/// Codes are stable and part of the public ABI: clients map them to messages,
/// so never renumber an existing variant.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    Unauthorized = 3,
    NotFound = 4,
    InvalidInput = 5,
    Paused = 6,
    InsufficientFunds = 7,
    InvalidState = 8,
    Expired = 9,
    LimitExceeded = 10,
    AlreadyExists = 11,
    NotPaused = 12,
    TimelockActive = 13,
    StalePrice = 14,
    AlreadyVoted = 15,
    QuorumNotMet = 16,
    TimelockNotElapsed = 17,
    WindowClosed = 18,
    Unsupported = 19,
}

/// Permission roles. `Admin` is bootstrapped at initialization; the rest are
/// granted by an admin through [`access::grant`].
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Role {
    Admin,
    Operator,
    Merchant,
    Auditor,
    Pauser,
}

/// Fee split for a payment: the platform keeps `fee`, the merchant receives
/// `net`. Invariant: `fee + net == amount`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeSplit {
    pub fee: i128,
    pub net: i128,
}

/// Payment lifecycle as recorded by `PaymentRouter`.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PaymentStatus {
    Settled,
    PartiallyRefunded,
    Refunded,
}

/// A routed payment. Shared so consuming contracts (refunds, invoices) can read
/// a router record without duplicating the XDR shape.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payment {
    pub id: u64,
    pub merchant_id: u64,
    pub payer: Address,
    pub token: Address,
    pub amount: i128,
    pub fee: i128,
    pub net: i128,
    pub refunded: i128,
    pub memo: String,
    pub created_at: u64,
    pub status: PaymentStatus,
}

/// Merchant lifecycle, shared so that consuming contracts can decode registry
/// records without duplicating the XDR shape.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MerchantStatus {
    Pending,
    Active,
    Suspended,
    Closed,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Merchant {
    pub id: u64,
    pub owner: Address,
    pub settlement: Address,
    pub name: String,
    /// Legacy registry metadata; all payment fee splits use FeeManager.
    pub fee_bps: u32,
    pub status: MerchantStatus,
    pub created_at: u64,
}

/// Read-only view of `FeeManager` used by contracts that split a payment.
///
/// Declaring the interface here (rather than depending on the contract crate)
/// keeps each WASM binary free of its neighbours' code.
#[contractclient(name = "FeeManagerClient")]
pub trait FeeManagerInterface {
    fn calculate(env: Env, merchant: Address, amount: i128) -> Result<FeeSplit, Error>;
    fn treasury(env: Env) -> Result<Address, Error>;
}

/// Read-only view of `MerchantRegistry` used by the money-path contracts.
#[contractclient(name = "RegistryClient")]
pub trait MerchantRegistryInterface {
    fn get(env: Env, id: u64) -> Result<Merchant, Error>;
    fn is_active(env: Env, id: u64) -> bool;
}

/// View of `PaymentRouter` used by `InvoiceManager` and `RefundManager`.
#[contractclient(name = "RouterClient")]
pub trait PaymentRouterInterface {
    fn create_payment(
        env: Env,
        payer: Address,
        merchant_id: u64,
        token: Address,
        amount: i128,
        memo: String,
    ) -> Result<u64, Error>;

    fn get_payment(env: Env, payment_id: u64) -> Result<Payment, Error>;

    fn record_refund(
        env: Env,
        caller: Address,
        payment_id: u64,
        amount: i128,
    ) -> Result<i128, Error>;
}

/// Narrow view of `UpgradeManager` used by upgradeable contracts.
///
/// Only `consume_upgrade` is exposed: a target contract calls it after its own
/// admin authorizes an upgrade, and UpgradeManager verifies that the exact
/// wasm hash was approved for that target after its timelock.
#[contractclient(name = "UpgradeManagerClient")]
pub trait UpgradeManagerInterface {
    fn consume_upgrade(env: Env, target: Address, wasm_hash: BytesN<32>) -> Result<(), Error>;
}

#[contracttype]
#[derive(Clone, Debug)]
pub enum Key {
    /// Role membership for an address.
    Role(Role, Address),
    /// Set once the contract has been initialized.
    Initialized,
    /// Address allowed to pause this contract (normally EmergencyPause).
    PauseAuthority,
    /// Local pause flag.
    Paused,
    /// UpgradeManager contract authorized to approve wasm upgrades.
    UpgradeManager,
    /// The primary administrator reported by `admin()`: set at initialization
    /// and moved by [`access::transfer_admin`]. Contracts initialized before
    /// this key existed report `None` until their first admin transfer.
    Admin,
}

/// Role based access control backed by instance storage.
///
/// Instance storage is deliberately used: role sets are small and bounded, and
/// every privileged call needs the entry anyway, so this avoids an extra
/// persistent-entry read on the hot path.
///
/// Every role change is published so off-chain audit trails can follow it:
///
/// | Change | Topics | Data |
/// |---|---|---|
/// | grant | `("grant", role)` | `(caller, account)` |
/// | revoke | `("revoke", role)` | `(caller, account)` |
/// | admin transfer | `("xfer",)` | `(old_admin, new_admin)` |
pub mod access {
    use super::{Error, Key, Role};
    use soroban_sdk::{symbol_short, Address, Env};

    /// Records `admin` as the first administrator. Fails if already set, which
    /// makes re-initialization (and initialization front-running) impossible.
    pub fn init_admin(env: &Env, admin: &Address) -> Result<(), Error> {
        if env.storage().instance().has(&Key::Initialized) {
            return Err(Error::AlreadyInitialized);
        }
        env.storage().instance().set(&Key::Initialized, &true);
        env.storage()
            .instance()
            .set(&Key::Role(Role::Admin, admin.clone()), &true);
        env.storage().instance().set(&Key::Admin, admin);
        super::ttl::extend_instance(env);
        Ok(())
    }

    /// The primary administrator, or `None` before initialization (and for a
    /// contract initialized before the admin was recorded, until its first
    /// [`transfer_admin`]). Other addresses may also hold `Admin` through
    /// [`grant`]; check those with [`has_role`].
    pub fn admin(env: &Env) -> Option<Address> {
        env.storage().instance().get(&Key::Admin)
    }

    /// True once `init_admin` has run.
    pub fn is_initialized(env: &Env) -> bool {
        env.storage().instance().has(&Key::Initialized)
    }

    /// Grants `role` to `account`. The caller must authorize and hold `Admin`.
    pub fn grant(env: &Env, caller: &Address, role: Role, account: &Address) -> Result<(), Error> {
        caller.require_auth();
        require_role(env, Role::Admin, caller)?;
        env.storage()
            .instance()
            .set(&Key::Role(role, account.clone()), &true);
        env.events().publish(
            (symbol_short!("grant"), role),
            (caller.clone(), account.clone()),
        );
        Ok(())
    }

    /// Revokes `role` from `account`. The caller must hold `Admin`.
    ///
    /// An admin cannot revoke their own `Admin` role, which prevents a contract
    /// from being locked out of privileged operations by a single mistake.
    pub fn revoke(env: &Env, caller: &Address, role: Role, account: &Address) -> Result<(), Error> {
        caller.require_auth();
        require_role(env, Role::Admin, caller)?;
        if role == Role::Admin && caller == account {
            return Err(Error::InvalidInput);
        }
        env.storage()
            .instance()
            .remove(&Key::Role(role, account.clone()));
        // The recorded primary admin must always hold `Admin`; when another
        // admin removes it, the caller (still an admin) takes its place.
        if role == Role::Admin && admin(env).as_ref() == Some(account) {
            env.storage().instance().set(&Key::Admin, caller);
        }
        env.events().publish(
            (symbol_short!("revoke"), role),
            (caller.clone(), account.clone()),
        );
        Ok(())
    }

    /// Atomically hands `Admin` from `caller` to `new_admin`.
    ///
    /// Both addresses must authorize: the outgoing admin approves the handover
    /// and the incoming one proves it controls the key, so a mistyped address
    /// cannot lock the contract out. In one call `new_admin` gains `Admin`,
    /// becomes the primary admin and `caller` loses `Admin`. Other roles held
    /// by `caller` are left alone; revoke them separately if needed.
    pub fn transfer_admin(env: &Env, caller: &Address, new_admin: &Address) -> Result<(), Error> {
        require_initialized(env)?;
        caller.require_auth();
        require_role(env, Role::Admin, caller)?;
        if caller == new_admin {
            return Err(Error::InvalidInput);
        }
        new_admin.require_auth();
        env.storage()
            .instance()
            .set(&Key::Role(Role::Admin, new_admin.clone()), &true);
        revoke_unchecked(env, Role::Admin, caller);
        env.storage().instance().set(&Key::Admin, new_admin);
        env.events().publish(
            (symbol_short!("xfer"),),
            (caller.clone(), new_admin.clone()),
        );
        Ok(())
    }

    /// Removes a role without an authorization check.
    ///
    /// Reserved for flows that have already authorized their caller and need to
    /// bypass the self-revoke guard, such as [`transfer_admin`]. Never expose
    /// this directly as a contract entry point.
    pub fn revoke_unchecked(env: &Env, role: Role, account: &Address) {
        env.storage()
            .instance()
            .remove(&Key::Role(role, account.clone()));
    }

    pub fn has_role(env: &Env, role: Role, account: &Address) -> bool {
        env.storage()
            .instance()
            .get::<Key, bool>(&Key::Role(role, account.clone()))
            .unwrap_or(false)
    }

    /// Reverts with [`Error::Unauthorized`] unless `account` holds `role`.
    pub fn require_role(env: &Env, role: Role, account: &Address) -> Result<(), Error> {
        if !has_role(env, role, account) {
            return Err(Error::Unauthorized);
        }
        super::ttl::extend_instance(env);
        Ok(())
    }

    /// Reverts unless the contract has been initialized.
    pub fn require_initialized(env: &Env) -> Result<(), Error> {
        if !is_initialized(env) {
            return Err(Error::NotInitialized);
        }
        Ok(())
    }
}

/// Local pause switch.
///
/// Pausing is intentionally *local* to each contract: a global flag that every
/// contract read cross-contract would add an inter-contract call to the hot
/// path and create a single point of failure. `EmergencyPause` holds the
/// registry and calls [`set_paused`] on each contract it governs.
pub mod pause {
    use super::{access, Error, Key, Role};
    use soroban_sdk::{Address, Env};

    /// Sets the address permitted to pause/unpause (typically the
    /// `EmergencyPause` contract). Caller must hold `Admin`.
    pub fn set_authority(env: &Env, caller: &Address, authority: &Address) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(env, Role::Admin, caller)?;
        env.storage()
            .instance()
            .set(&Key::PauseAuthority, authority);
        Ok(())
    }

    pub fn authority(env: &Env) -> Option<Address> {
        env.storage().instance().get(&Key::PauseAuthority)
    }

    /// Flips the pause flag. The caller must authorize and be either the
    /// configured pause authority or an admin of this contract.
    pub fn set_paused(env: &Env, caller: &Address, paused: bool) -> Result<(), Error> {
        caller.require_auth();
        let is_authority = authority(env).map(|a| &a == caller).unwrap_or(false);
        if !is_authority {
            access::require_role(env, Role::Admin, caller)?;
        }
        env.storage().instance().set(&Key::Paused, &paused);
        Ok(())
    }

    pub fn is_paused(env: &Env) -> bool {
        env.storage()
            .instance()
            .get::<Key, bool>(&Key::Paused)
            .unwrap_or(false)
    }

    /// Reverts with [`Error::Paused`] while the contract is paused.
    pub fn require_not_paused(env: &Env) -> Result<(), Error> {
        if is_paused(env) {
            return Err(Error::Paused);
        }
        super::ttl::extend_instance(env);
        Ok(())
    }
}

/// Storage TTL policy shared by every contract.
///
/// Soroban archives instance and persistent entries whose TTL runs out. W-Pay
/// keeps them live in three ways:
///
/// * every write of a persistent record extends that record;
/// * every privileged or pause-guarded call extends the contract instance
///   (which holds roles, pause state, configuration and the contract code
///   reference), so an active contract never expires;
/// * every contract exposes a permissionless `extend_ttl` entry point, and the
///   registries that other contracts read on the payment path extend the record
///   they return, so idle state can be kept alive by anyone paying the rent.
///
/// An entry is topped up to [`EXTEND_TO`] once its remaining TTL falls below
/// [`THRESHOLD`], so a busy contract pays for at most one extension per day.
pub mod ttl {
    use soroban_sdk::{Env, IntoVal, Val};

    /// Ledgers per day at the ~5 second target close time.
    pub const DAY_IN_LEDGERS: u32 = 17_280;
    /// Remaining TTL after an extension: 30 days, well under the network's
    /// maximum entry TTL.
    pub const EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;
    /// Extend only when fewer than 29 days remain.
    pub const THRESHOLD: u32 = EXTEND_TO - DAY_IN_LEDGERS;

    /// Extends the contract instance and its code.
    pub fn extend_instance(env: &Env) {
        env.storage().instance().extend_ttl(THRESHOLD, EXTEND_TO);
    }

    /// Extends a persistent entry if it exists; missing keys are ignored so
    /// callers can extend unconditionally after a read or write.
    pub fn extend_persistent<K>(env: &Env, key: &K)
    where
        K: IntoVal<Env, Val>,
    {
        let storage = env.storage().persistent();
        if storage.has(key) {
            storage.extend_ttl(key, THRESHOLD, EXTEND_TO);
        }
    }
}

/// Thin wrappers over the Stellar token interface.
///
/// Contracts never assume a specific asset implementation: they hold a token
/// `Address` and call the standard token interface, which both Stellar Asset
/// Contracts and compliant custom tokens implement. Movements of zero are
/// skipped so an empty fee leg cannot fail a payment.
pub mod tokens {
    use soroban_sdk::{token, Address, Env};

    pub fn balance(env: &Env, token: &Address, account: &Address) -> i128 {
        token::Client::new(env, token).balance(account)
    }

    pub fn transfer(env: &Env, token: &Address, from: &Address, to: &Address, amount: i128) {
        if amount == 0 {
            return;
        }
        token::Client::new(env, token).transfer(from, to, &amount);
    }

    /// Moves `amount` from `from` using an allowance granted to `spender`.
    pub fn transfer_from(
        env: &Env,
        token: &Address,
        spender: &Address,
        from: &Address,
        to: &Address,
        amount: i128,
    ) {
        if amount == 0 {
            return;
        }
        token::Client::new(env, token).transfer_from(spender, from, to, &amount);
    }
}

/// Input validation helpers shared by the contracts.
pub mod validation {
    use super::Error;

    /// Rejects zero and negative amounts. Soroban amounts are i128 stroops.
    pub fn require_positive(amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidInput);
        }
        Ok(())
    }

    /// Rejects basis points outside `0..=max_bps` with [`Error::LimitExceeded`],
    /// which callers surface as "fee too high" rather than a malformed request.
    pub fn require_bps(bps: u32, max_bps: u32) -> Result<(), Error> {
        if bps > max_bps {
            return Err(Error::LimitExceeded);
        }
        Ok(())
    }

    /// Rejects a deadline that is not strictly in the future.
    pub fn require_future(env: &soroban_sdk::Env, timestamp: u64) -> Result<(), Error> {
        if timestamp <= env.ledger().timestamp() {
            return Err(Error::InvalidInput);
        }
        Ok(())
    }

    /// Rejects a deadline that is not strictly in the future or that lies more
    /// than `horizon_secs` beyond the current ledger timestamp.
    pub fn require_future_within(
        env: &soroban_sdk::Env,
        timestamp: u64,
        horizon_secs: u64,
    ) -> Result<(), Error> {
        require_future(env, timestamp)?;
        if timestamp.saturating_sub(env.ledger().timestamp()) > horizon_secs {
            return Err(Error::LimitExceeded);
        }
        Ok(())
    }
}

/// Timelocked, target-bound wasm upgrade hook shared by every upgradeable
/// contract.
///
/// A contract stores the `UpgradeManager` address once with
/// [`set_manager`] (admin only). Its `upgrade` entry point then calls
/// [`apply`], which requires a local `Admin`, asks `UpgradeManager` to consume
/// an approval bound to this contract's address and the exact wasm hash, and
/// only then updates the contract's wasm. State is preserved because the
/// contract id does not change; the `Key::Initialized` guard still rejects
/// re-initialization after an upgrade.
pub mod upgrade {
    use super::{access, Error, Key, Role, UpgradeManagerClient};
    use soroban_sdk::{symbol_short, Address, BytesN, Env};

    /// Configures the `UpgradeManager` that may authorize upgrades for this
    /// contract. Admin only and requires the caller's authorization.
    pub fn set_manager(env: &Env, caller: &Address, manager: &Address) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(env, Role::Admin, caller)?;
        env.storage().instance().set(&Key::UpgradeManager, manager);
        env.events()
            .publish((symbol_short!("upmgr"),), (caller, manager));
        Ok(())
    }

    pub fn manager(env: &Env) -> Option<Address> {
        env.storage().instance().get(&Key::UpgradeManager)
    }

    /// Applies a wasm hash authorized by `UpgradeManager` for this contract.
    pub fn apply(env: &Env, caller: &Address, wasm_hash: &BytesN<32>) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(env, Role::Admin, caller)?;
        let manager = manager(env).ok_or(Error::NotInitialized)?;
        let target = env.current_contract_address();
        match UpgradeManagerClient::new(env, &manager).try_consume_upgrade(&target, wasm_hash) {
            Ok(Ok(())) => {}
            Ok(Err(_)) => return Err(Error::Unauthorized),
            Err(Ok(err)) => return Err(err),
            Err(Err(_)) => return Err(Error::Unauthorized),
        }
        env.deployer()
            .update_current_contract_wasm(wasm_hash.clone());
        env.events().publish(
            (symbol_short!("upgraded"),),
            (target, wasm_hash.clone(), caller.clone()),
        );
        Ok(())
    }
}

#[cfg(test)]
extern crate std;

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::{contract, contractimpl, Env};

    // Storage helpers may only run inside a contract context, so the tests
    // execute their assertions inside a registered no-op harness contract.
    #[contract]
    pub struct Harness;

    #[contractimpl]
    impl Harness {
        pub fn init(env: Env, admin: Address) {
            access::init_admin(&env, &admin).unwrap();
        }
        pub fn grant(env: Env, caller: Address, account: Address) {
            access::grant(&env, &caller, Role::Operator, &account).unwrap();
        }
        pub fn revoke(env: Env, caller: Address, account: Address) {
            access::revoke(&env, &caller, Role::Operator, &account).unwrap();
        }
        pub fn transfer(env: Env, caller: Address, new_admin: Address) {
            access::transfer_admin(&env, &caller, &new_admin).unwrap();
        }
        pub fn admin(env: Env) -> Option<Address> {
            access::admin(&env)
        }
    }

    fn harness(env: &Env) -> soroban_sdk::Address {
        env.register(Harness, ())
    }

    #[test]
    fn admin_is_granted_once() {
        let env = Env::default();
        env.mock_all_auths();
        let id = harness(&env);
        let admin = Address::generate(&env);
        env.as_contract(&id, || {
            access::init_admin(&env, &admin).unwrap();
            assert!(access::has_role(&env, Role::Admin, &admin));
            assert_eq!(
                access::init_admin(&env, &admin),
                Err(Error::AlreadyInitialized)
            );
        });
    }

    #[test]
    fn non_admin_cannot_grant() {
        let env = Env::default();
        env.mock_all_auths();
        let id = harness(&env);
        let admin = Address::generate(&env);
        let stranger = Address::generate(&env);
        let target = Address::generate(&env);
        env.as_contract(&id, || {
            access::init_admin(&env, &admin).unwrap();
            assert_eq!(
                access::grant(&env, &stranger, Role::Operator, &target),
                Err(Error::Unauthorized)
            );
            access::grant(&env, &admin, Role::Operator, &target).unwrap();
            assert!(access::has_role(&env, Role::Operator, &target));
        });
    }

    #[test]
    fn admin_cannot_revoke_self() {
        let env = Env::default();
        env.mock_all_auths();
        let id = harness(&env);
        let admin = Address::generate(&env);
        env.as_contract(&id, || {
            access::init_admin(&env, &admin).unwrap();
            assert_eq!(
                access::revoke(&env, &admin, Role::Admin, &admin),
                Err(Error::InvalidInput)
            );
        });
    }

    #[test]
    fn admin_getter_tracks_initialization() {
        let env = Env::default();
        env.mock_all_auths();
        let id = harness(&env);
        let admin = Address::generate(&env);
        env.as_contract(&id, || {
            assert_eq!(access::admin(&env), None);
            access::init_admin(&env, &admin).unwrap();
            assert_eq!(access::admin(&env), Some(admin.clone()));
        });
    }

    // Soroban allows one `require_auth` per address per frame, so each step
    // below runs in its own `as_contract` frame, like separate transactions.

    #[test]
    fn transfer_admin_hands_over_atomically() {
        let env = Env::default();
        env.mock_all_auths();
        let id = harness(&env);
        let old = Address::generate(&env);
        let multisig = Address::generate(&env);
        let target = Address::generate(&env);
        env.as_contract(&id, || access::init_admin(&env, &old).unwrap());
        env.as_contract(&id, || {
            access::transfer_admin(&env, &old, &multisig).unwrap()
        });
        env.as_contract(&id, || {
            assert_eq!(access::admin(&env), Some(multisig.clone()));
            assert!(access::has_role(&env, Role::Admin, &multisig));
            assert!(!access::has_role(&env, Role::Admin, &old));
        });
        // The old key has no privileges left.
        env.as_contract(&id, || {
            assert_eq!(
                access::grant(&env, &old, Role::Operator, &target),
                Err(Error::Unauthorized)
            )
        });
        env.as_contract(&id, || {
            assert_eq!(
                access::transfer_admin(&env, &old, &target),
                Err(Error::Unauthorized)
            )
        });
        env.as_contract(&id, || {
            access::grant(&env, &multisig, Role::Operator, &target).unwrap()
        });
    }

    #[test]
    fn transfer_admin_rejects_self_and_requires_both_signatures() {
        let env = Env::default();
        env.mock_all_auths();
        let id = harness(&env);
        let admin = Address::generate(&env);
        let next = Address::generate(&env);
        env.as_contract(&id, || access::init_admin(&env, &admin).unwrap());
        env.as_contract(&id, || {
            assert_eq!(
                access::transfer_admin(&env, &admin, &admin),
                Err(Error::InvalidInput)
            )
        });
        let client = HarnessClient::new(&env, &id);
        client.transfer(&admin, &next);
        let signers: std::vec::Vec<Address> = env.auths().iter().map(|(a, _)| a.clone()).collect();
        assert!(signers.contains(&admin) && signers.contains(&next));
        assert!(client.admin() == Some(next));
    }

    #[test]
    fn transfer_admin_requires_initialization() {
        let env = Env::default();
        env.mock_all_auths();
        let id = harness(&env);
        let a = Address::generate(&env);
        let b = Address::generate(&env);
        env.as_contract(&id, || {
            assert_eq!(
                access::transfer_admin(&env, &a, &b),
                Err(Error::NotInitialized)
            );
        });
    }

    #[test]
    fn revoking_the_primary_admin_moves_it_to_the_caller() {
        let env = Env::default();
        env.mock_all_auths();
        let id = harness(&env);
        let first = Address::generate(&env);
        let second = Address::generate(&env);
        env.as_contract(&id, || access::init_admin(&env, &first).unwrap());
        env.as_contract(&id, || {
            access::grant(&env, &first, Role::Admin, &second).unwrap()
        });
        env.as_contract(&id, || {
            access::revoke(&env, &second, Role::Admin, &first).unwrap()
        });
        env.as_contract(&id, || {
            assert_eq!(access::admin(&env), Some(second.clone()));
            assert!(!access::has_role(&env, Role::Admin, &first));
        });
    }

    #[test]
    fn role_changes_emit_events() {
        use soroban_sdk::testutils::Events as _;
        use soroban_sdk::{symbol_short, vec, IntoVal};
        let env = Env::default();
        env.mock_all_auths();
        let id = harness(&env);
        let admin = Address::generate(&env);
        let operator = Address::generate(&env);
        let next = Address::generate(&env);
        let client = HarnessClient::new(&env, &id);
        client.init(&admin);

        client.grant(&admin, &operator);
        assert_eq!(
            env.events().all(),
            vec![
                &env,
                (
                    id.clone(),
                    (symbol_short!("grant"), Role::Operator).into_val(&env),
                    (admin.clone(), operator.clone()).into_val(&env),
                )
            ]
        );
        client.revoke(&admin, &operator);
        assert_eq!(
            env.events().all(),
            vec![
                &env,
                (
                    id.clone(),
                    (symbol_short!("revoke"), Role::Operator).into_val(&env),
                    (admin.clone(), operator.clone()).into_val(&env),
                )
            ]
        );
        client.transfer(&admin, &next);
        assert_eq!(
            env.events().all(),
            vec![
                &env,
                (
                    id.clone(),
                    (symbol_short!("xfer"),).into_val(&env),
                    (admin.clone(), next.clone()).into_val(&env),
                )
            ]
        );
    }

    #[test]
    fn positive_amounts_only() {
        assert_eq!(validation::require_positive(0), Err(Error::InvalidInput));
        assert_eq!(validation::require_positive(-5), Err(Error::InvalidInput));
        assert!(validation::require_positive(1).is_ok());
        assert!(validation::require_bps(1_001, 1_000).is_err());
    }

    #[test]
    fn ttl_extends_written_entries_and_skips_missing_ones() {
        use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
        use soroban_sdk::testutils::Ledger as _;
        let env = Env::default();
        let id = harness(&env);
        env.as_contract(&id, || {
            let key = Key::Paused;
            env.storage().persistent().set(&key, &true);
            ttl::extend_persistent(&env, &key);
            assert_eq!(env.storage().persistent().get_ttl(&key), ttl::EXTEND_TO);
            ttl::extend_instance(&env);
            assert_eq!(env.storage().instance().get_ttl(), ttl::EXTEND_TO);
            // A missing key is ignored instead of trapping.
            ttl::extend_persistent(&env, &Key::Initialized);
            assert!(!env.storage().persistent().has(&Key::Initialized));
        });
        // Within the threshold nothing is rewritten; past it the entry is
        // topped up again.
        env.ledger().with_mut(|l| l.sequence_number += 100);
        env.as_contract(&id, || {
            ttl::extend_persistent(&env, &Key::Paused);
            assert_eq!(
                env.storage().persistent().get_ttl(&Key::Paused),
                ttl::EXTEND_TO - 100
            );
        });
        env.ledger()
            .with_mut(|l| l.sequence_number += ttl::DAY_IN_LEDGERS);
        env.as_contract(&id, || {
            ttl::extend_persistent(&env, &Key::Paused);
            assert_eq!(
                env.storage().persistent().get_ttl(&Key::Paused),
                ttl::EXTEND_TO
            );
        });
    }

    #[test]
    fn privileged_calls_keep_the_instance_alive() {
        use soroban_sdk::testutils::storage::Instance as _;
        use soroban_sdk::testutils::Ledger as _;
        let env = Env::default();
        env.mock_all_auths();
        let id = harness(&env);
        let admin = Address::generate(&env);
        let operator = Address::generate(&env);
        let client = HarnessClient::new(&env, &id);
        client.init(&admin);
        env.ledger()
            .with_mut(|l| l.sequence_number += 10 * ttl::DAY_IN_LEDGERS);
        client.grant(&admin, &operator);
        env.as_contract(&id, || {
            assert_eq!(env.storage().instance().get_ttl(), ttl::EXTEND_TO);
        });
    }
}
