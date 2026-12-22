//! # Governance
//!
//! Minimal on-chain governance for protocol parameter changes and upgrades: a
//! fixed electorate of members, one vote per member per proposal, an absolute
//! quorum on yes votes and a strict majority over no votes.
//!
//! Parameters and semantics:
//! * `voting_period_secs` is bounded to
//!   `MIN_VOTING_PERIOD_SECS..=MAX_VOTING_PERIOD_SECS` (1 minute to 30 days).
//!   Admins can update it through `set_voting_period`; the new value applies to
//!   proposals created afterwards.
//! * `quorum` is an absolute count of yes votes in `1..=MAX_MEMBERS`. It is
//!   snapshotted into each proposal at `propose` time, so a later `set_quorum`
//!   only affects future proposals. A quorum greater than the current member
//!   count produces proposals that cannot pass (they finalize as `Rejected`);
//!   admins must keep quorum achievable relative to membership.
//! * Membership is live for voting eligibility: a removed member cannot cast
//!   new votes. Votes already cast before removal remain counted toward the
//!   proposal's totals.
//! * Proposal `payload` is a 32-byte commitment to the exact action being
//!   approved (for upgrades, the `UpgradeManager` wasm hash; for parameter
//!   changes, a deterministic hash of the target contract, entry point and
//!   arguments). `mark_executed` requires the admin to supply the executed
//!   action hash, rejects any mismatch with `payload`, and emits an audit
//!   `executed` event.
//!
//! Security assumptions:
//! * Membership is admin-managed and capped at [`MAX_MEMBERS`]; the electorate
//!   is defined on-chain and cannot be inflated by an attacker holding tokens.
//! * Only members may propose or vote, and a member can vote once per proposal.
//! * Voting closes strictly after `voting_ends`; `finalize` cannot run before
//!   that, and cannot run twice.
//! * A passed proposal only becomes `Executed` through an explicit admin call to
//!   `mark_executed` carrying the matching action hash. Execution itself is out
//!   of scope (a timelock or the `UpgradeManager` performs it), so the
//!   governance contract never moves funds or installs code by itself.
//! * Governance is combined with, not a replacement for, the `UpgradeManager`
//!   delay: a passed upgrade proposal must still go through `UpgradeManager`.

#![no_std]
// Events::publish is deprecated in SDK 29, but its tuple topics and data are
// the event schema the indexer consumes; migrate events and the decoder together.
#![allow(deprecated)]

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, BytesN, Env, String, Vec,
};
use wpay_common::{access, ttl, Error, Role};

pub const MAX_MEMBERS: u32 = 100;
pub const MAX_DESCRIPTION_LEN: u32 = 256;
pub const MIN_VOTING_PERIOD_SECS: u64 = 60;
pub const MAX_VOTING_PERIOD_SECS: u64 = 30 * 86_400;
pub const MIN_QUORUM: u32 = 1;

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProposalStatus {
    Active,
    Passed,
    Rejected,
    Executed,
    Cancelled,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proposal {
    pub id: u64,
    pub proposer: Address,
    pub payload: BytesN<32>,
    pub description: String,
    pub created_at: u64,
    pub voting_ends: u64,
    pub quorum: u32,
    pub for_votes: u32,
    pub against_votes: u32,
    pub status: ProposalStatus,
}

#[contracttype]
#[derive(Clone, Debug)]
pub enum DataKey {
    Proposal(u64),
    NextId,
    Members,
    Membership(Address),
    Vote(u64, Address),
    VotingPeriod,
    Quorum,
}

#[contract]
pub struct Governance;

#[contractimpl]
impl Governance {
    pub fn initialize(
        env: Env,
        admin: Address,
        voting_period_secs: u64,
        quorum: u32,
    ) -> Result<(), Error> {
        access::init_admin(&env, &admin)?;
        validate_voting_period(voting_period_secs)?;
        validate_quorum(quorum)?;
        env.storage()
            .instance()
            .set(&DataKey::VotingPeriod, &voting_period_secs);
        env.storage().instance().set(&DataKey::Quorum, &quorum);
        env.storage().instance().set(&DataKey::NextId, &1u64);
        env.storage()
            .persistent()
            .set(&DataKey::Members, &Vec::<Address>::new(&env));
        ttl::extend_persistent(&env, &DataKey::Members);
        Ok(())
    }

    /// Updates the voting period for proposals created afterwards. Admin only.
    pub fn set_voting_period(
        env: Env,
        caller: Address,
        voting_period_secs: u64,
    ) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        validate_voting_period(voting_period_secs)?;
        env.storage()
            .instance()
            .set(&DataKey::VotingPeriod, &voting_period_secs);
        env.events()
            .publish((symbol_short!("vperiod"),), (caller, voting_period_secs));
        Ok(())
    }

    /// Updates the absolute quorum for proposals created afterwards. Admin only.
    pub fn set_quorum(env: Env, caller: Address, quorum: u32) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        validate_quorum(quorum)?;
        env.storage().instance().set(&DataKey::Quorum, &quorum);
        env.events()
            .publish((symbol_short!("quorum"),), (caller, quorum));
        Ok(())
    }

    pub fn add_member(env: Env, caller: Address, member: Address) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        if env
            .storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::Membership(member.clone()))
            .unwrap_or(false)
        {
            return Err(Error::AlreadyExists);
        }
        let mut members = Self::members(env.clone());
        if members.len() >= MAX_MEMBERS {
            return Err(Error::LimitExceeded);
        }
        members.push_back(member.clone());
        env.storage().persistent().set(&DataKey::Members, &members);
        ttl::extend_persistent(&env, &DataKey::Members);
        env.storage()
            .persistent()
            .set(&DataKey::Membership(member.clone()), &true);
        ttl::extend_persistent(&env, &DataKey::Membership(member.clone()));
        env.events()
            .publish((symbol_short!("member"),), (caller, member));
        Ok(())
    }

    pub fn remove_member(env: Env, caller: Address, member: Address) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        if !env
            .storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::Membership(member.clone()))
            .unwrap_or(false)
        {
            return Err(Error::NotFound);
        }
        let members = Self::members(env.clone());
        let mut kept = Vec::new(&env);
        for existing in members.iter() {
            if existing != member {
                kept.push_back(existing);
            }
        }
        env.storage().persistent().set(&DataKey::Members, &kept);
        ttl::extend_persistent(&env, &DataKey::Members);
        env.storage()
            .persistent()
            .remove(&DataKey::Membership(member.clone()));
        env.events()
            .publish((symbol_short!("unmember"),), (caller, member));
        Ok(())
    }

    pub fn propose(
        env: Env,
        proposer: Address,
        payload: BytesN<32>,
        description: String,
    ) -> Result<u64, Error> {
        proposer.require_auth();
        Self::require_member(&env, &proposer)?;
        if description.len() > MAX_DESCRIPTION_LEN {
            return Err(Error::InvalidInput);
        }
        let id: u64 = env.storage().instance().get(&DataKey::NextId).unwrap_or(1);
        let voting_period = Self::voting_period(env.clone());
        let now = env.ledger().timestamp();
        let voting_ends = now.checked_add(voting_period).ok_or(Error::InvalidInput)?;
        let proposal = Proposal {
            id,
            proposer: proposer.clone(),
            payload,
            description,
            created_at: now,
            voting_ends,
            quorum: Self::quorum(env.clone()),
            for_votes: 0,
            against_votes: 0,
            status: ProposalStatus::Active,
        };
        env.storage()
            .persistent()
            .set(&DataKey::Proposal(id), &proposal);
        ttl::extend_persistent(&env, &DataKey::Proposal(id));
        env.storage().instance().set(&DataKey::NextId, &(id + 1));
        env.events()
            .publish((symbol_short!("propose"), id), proposer);
        Ok(id)
    }

    pub fn vote(env: Env, voter: Address, proposal_id: u64, support: bool) -> Result<(), Error> {
        voter.require_auth();
        Self::require_member(&env, &voter)?;
        let mut proposal = Self::get(env.clone(), proposal_id)?;
        if proposal.status != ProposalStatus::Active {
            return Err(Error::InvalidState);
        }
        if env.ledger().timestamp() >= proposal.voting_ends {
            return Err(Error::InvalidState);
        }
        let vote_key = DataKey::Vote(proposal_id, voter.clone());
        if env
            .storage()
            .persistent()
            .get::<DataKey, bool>(&vote_key)
            .unwrap_or(false)
        {
            return Err(Error::AlreadyVoted);
        }
        env.storage().persistent().set(&vote_key, &true);
        ttl::extend_persistent(&env, &vote_key);
        if support {
            proposal.for_votes += 1;
        } else {
            proposal.against_votes += 1;
        }
        env.storage()
            .persistent()
            .set(&DataKey::Proposal(proposal_id), &proposal);
        ttl::extend_persistent(&env, &DataKey::Proposal(proposal_id));
        env.events()
            .publish((symbol_short!("vote"), proposal_id), (voter, support));
        Ok(())
    }

    /// Closes voting and records the outcome. Anyone may call it.
    pub fn finalize(env: Env, proposal_id: u64) -> Result<ProposalStatus, Error> {
        let mut proposal = Self::get(env.clone(), proposal_id)?;
        if proposal.status != ProposalStatus::Active {
            return Err(Error::InvalidState);
        }
        if env.ledger().timestamp() < proposal.voting_ends {
            return Err(Error::InvalidState);
        }
        let quorum = proposal.quorum;
        proposal.status =
            if proposal.for_votes >= quorum && proposal.for_votes > proposal.against_votes {
                ProposalStatus::Passed
            } else {
                ProposalStatus::Rejected
            };
        env.storage()
            .persistent()
            .set(&DataKey::Proposal(proposal_id), &proposal);
        ttl::extend_persistent(&env, &DataKey::Proposal(proposal_id));
        env.events()
            .publish((symbol_short!("finalize"), proposal_id), proposal.status);
        Ok(proposal.status)
    }

    /// Marks a passed proposal as executed. The caller must supply the hash of
    /// the action that was carried out; it must equal the proposal's approved
    /// payload. Emits an `executed` event recording the caller and hash.
    pub fn mark_executed(
        env: Env,
        caller: Address,
        proposal_id: u64,
        executed_action_hash: BytesN<32>,
    ) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        let mut proposal = Self::get(env.clone(), proposal_id)?;
        if proposal.status != ProposalStatus::Passed {
            return Err(Error::InvalidState);
        }
        if executed_action_hash != proposal.payload {
            return Err(Error::InvalidInput);
        }
        proposal.status = ProposalStatus::Executed;
        env.storage()
            .persistent()
            .set(&DataKey::Proposal(proposal_id), &proposal);
        ttl::extend_persistent(&env, &DataKey::Proposal(proposal_id));
        env.events().publish(
            (symbol_short!("executed"), proposal_id),
            (caller, executed_action_hash),
        );
        Ok(())
    }

    pub fn cancel(env: Env, caller: Address, proposal_id: u64) -> Result<(), Error> {
        caller.require_auth();
        access::require_role(&env, Role::Admin, &caller)?;
        let mut proposal = Self::get(env.clone(), proposal_id)?;
        if proposal.status == ProposalStatus::Executed
            || proposal.status == ProposalStatus::Cancelled
        {
            return Err(Error::InvalidState);
        }
        proposal.status = ProposalStatus::Cancelled;
        env.storage()
            .persistent()
            .set(&DataKey::Proposal(proposal_id), &proposal);
        ttl::extend_persistent(&env, &DataKey::Proposal(proposal_id));
        env.events()
            .publish((symbol_short!("cancel"), proposal_id), caller);
        Ok(())
    }

    pub fn get(env: Env, id: u64) -> Result<Proposal, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Proposal(id))
            .ok_or(Error::NotFound)
    }

    pub fn has_voted(env: Env, proposal_id: u64, voter: Address) -> bool {
        env.storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::Vote(proposal_id, voter))
            .unwrap_or(false)
    }

    pub fn members(env: Env) -> Vec<Address> {
        env.storage()
            .persistent()
            .get(&DataKey::Members)
            .unwrap_or_else(|| Vec::new(&env))
    }

    pub fn member_count(env: Env) -> u32 {
        Self::members(env).len()
    }

    pub fn is_member(env: Env, who: Address) -> bool {
        env.storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::Membership(who))
            .unwrap_or(false)
    }

    pub fn proposal_count(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::NextId).unwrap_or(1) - 1
    }

    pub fn voting_period(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::VotingPeriod)
            .unwrap_or(0)
    }

    pub fn quorum(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Quorum).unwrap_or(0)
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

    /// Permissionless keep-alive: extends this contract's instance storage and
    /// code TTL so idle configuration, roles and pause state are not archived.
    pub fn extend_ttl(env: Env) {
        ttl::extend_instance(&env);
    }
}

impl Governance {
    fn require_member(env: &Env, who: &Address) -> Result<(), Error> {
        if !env
            .storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::Membership(who.clone()))
            .unwrap_or(false)
        {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }
}

fn validate_voting_period(voting_period_secs: u64) -> Result<(), Error> {
    if !(MIN_VOTING_PERIOD_SECS..=MAX_VOTING_PERIOD_SECS).contains(&voting_period_secs) {
        return Err(Error::InvalidInput);
    }
    Ok(())
}

fn validate_quorum(quorum: u32) -> Result<(), Error> {
    if !(MIN_QUORUM..=MAX_MEMBERS).contains(&quorum) {
        return Err(Error::InvalidInput);
    }
    Ok(())
}

#[cfg(test)]
mod test;
