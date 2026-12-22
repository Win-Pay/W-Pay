use super::*;
use soroban_sdk::testutils::{Address as _, Events as _};
use soroban_sdk::String;

fn setup() -> (Env, MerchantRegistryClient<'static>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(MerchantRegistry, ());
    let client = MerchantRegistryClient::new(&env, &id);
    client.initialize(&admin);
    (env, client, admin)
}

fn name(env: &Env) -> String {
    String::from_str(env, "Blue Harbor Coffee")
}

#[test]
fn register_then_approve_activates() {
    let (env, client, admin) = setup();
    let owner = Address::generate(&env);
    let settlement = Address::generate(&env);
    let id = client.register(&owner, &settlement, &name(&env), &200);

    let merchant = client.get(&id);
    assert_eq!(merchant.status, MerchantStatus::Pending);
    assert_eq!(merchant.fee_bps, 200);
    assert_eq!(client.merchant_of(&owner), Some(id));
    assert!(!client.is_active(&id));

    client.grant_role(&admin, &Role::Operator, &admin);
    client.approve(&admin, &id);
    assert!(client.is_active(&id));
    assert_eq!(client.active_count(), 1);
}

#[test]
fn duplicate_registration_rejected() {
    let (env, client, _admin) = setup();
    let owner = Address::generate(&env);
    let settlement = Address::generate(&env);
    client.register(&owner, &settlement, &name(&env), &100);
    assert_eq!(
        client.try_register(&owner, &settlement, &name(&env), &100),
        Err(Ok(Error::AlreadyExists))
    );
}

#[test]
fn fee_above_cap_rejected() {
    let (env, client, _admin) = setup();
    assert_eq!(
        client.try_register(
            &Address::generate(&env),
            &Address::generate(&env),
            &name(&env),
            &(MAX_FEE_BPS + 1)
        ),
        Err(Ok(Error::LimitExceeded))
    );
}

#[test]
fn empty_name_rejected() {
    let (env, client, _admin) = setup();
    let empty = String::from_str(&env, "");
    assert_eq!(
        client.try_register(
            &Address::generate(&env),
            &Address::generate(&env),
            &empty,
            &100
        ),
        Err(Ok(Error::InvalidInput))
    );
}

#[test]
fn suspend_and_reactivate() {
    let (env, client, admin) = setup();
    let owner = Address::generate(&env);
    let id = client.register(&owner, &Address::generate(&env), &name(&env), &100);
    client.grant_role(&admin, &Role::Operator, &admin);
    client.approve(&admin, &id);

    client.suspend(&admin, &id);
    assert_eq!(client.get(&id).status, MerchantStatus::Suspended);
    assert_eq!(client.active_count(), 0);

    // Drain earlier events: the test host only reports events from the most
    // recent contract invocation.
    let _ = env.events().all();
    client.reactivate(&admin, &id);
    // The reactivation invocation must emit exactly one event (the approve
    // topic the indexer projects to ACTIVE); otherwise the indexer keeps the
    // merchant suspended. Read events before any other contract call resets
    // the host's event buffer.
    assert_eq!(env.events().all().events().len(), 1);
    assert!(client.is_active(&id));
}

#[test]
fn invalid_transitions_rejected() {
    let (env, client, admin) = setup();
    let id = client.register(
        &Address::generate(&env),
        &Address::generate(&env),
        &name(&env),
        &100,
    );
    client.grant_role(&admin, &Role::Operator, &admin);

    // Cannot suspend a merchant that was never approved.
    assert_eq!(
        client.try_suspend(&admin, &id),
        Err(Ok(Error::InvalidState))
    );
    // Cannot reactivate an active merchant.
    client.approve(&admin, &id);
    assert_eq!(
        client.try_reactivate(&admin, &id),
        Err(Ok(Error::InvalidState))
    );
}

#[test]
fn close_is_terminal() {
    let (env, client, admin) = setup();
    let owner = Address::generate(&env);
    let id = client.register(&owner, &Address::generate(&env), &name(&env), &100);
    client.grant_role(&admin, &Role::Operator, &admin);
    client.approve(&admin, &id);

    client.close(&owner, &id);
    assert_eq!(client.get(&id).status, MerchantStatus::Closed);
    assert_eq!(client.active_count(), 0);
    assert_eq!(client.try_close(&owner, &id), Err(Ok(Error::InvalidState)));
    assert_eq!(
        client.try_update_settlement(&owner, &id, &Address::generate(&env)),
        Err(Ok(Error::InvalidState))
    );
}

#[test]
fn only_owner_can_change_settlement() {
    let (env, client, _admin) = setup();
    let owner = Address::generate(&env);
    let id = client.register(&owner, &Address::generate(&env), &name(&env), &100);
    let next = Address::generate(&env);
    client.update_settlement(&owner, &id, &next);
    assert_eq!(client.get(&id).settlement, next);

    assert_eq!(
        client.try_update_settlement(&Address::generate(&env), &id, &next),
        Err(Ok(Error::Unauthorized))
    );
}

#[test]
fn operator_role_required_to_approve() {
    let (env, client, admin) = setup();
    let id = client.register(
        &Address::generate(&env),
        &Address::generate(&env),
        &name(&env),
        &100,
    );
    assert_eq!(
        client.try_approve(&admin, &id),
        Err(Ok(Error::Unauthorized))
    );
}

#[test]
fn paused_registry_blocks_registration() {
    let (env, client, admin) = setup();
    client.set_paused(&admin, &true);
    assert!(client.is_paused());
    assert_eq!(
        client.try_register(
            &Address::generate(&env),
            &Address::generate(&env),
            &name(&env),
            &100
        ),
        Err(Ok(Error::Paused))
    );
}

#[test]
fn unknown_merchant_lifecycle_calls_are_not_found() {
    let (_env, client, admin) = setup();
    client.grant_role(&admin, &Role::Operator, &admin);
    assert_eq!(client.try_approve(&admin, &404), Err(Ok(Error::NotFound)));
    assert_eq!(client.try_suspend(&admin, &404), Err(Ok(Error::NotFound)));
    assert_eq!(
        client.try_reactivate(&admin, &404),
        Err(Ok(Error::NotFound))
    );
}

#[test]
fn only_owner_can_close() {
    let (env, client, _admin) = setup();
    let owner = Address::generate(&env);
    let id = client.register(&owner, &Address::generate(&env), &name(&env), &100);
    assert_eq!(
        client.try_close(&Address::generate(&env), &id),
        Err(Ok(Error::Unauthorized))
    );
    client.close(&owner, &id);
    assert_eq!(client.get(&id).status, MerchantStatus::Closed);
}

#[test]
fn operator_role_required_for_suspend_and_reactivate() {
    let (env, client, _admin) = setup();
    let id = client.register(
        &Address::generate(&env),
        &Address::generate(&env),
        &name(&env),
        &100,
    );
    let stranger = Address::generate(&env);
    assert_eq!(
        client.try_suspend(&stranger, &id),
        Err(Ok(Error::Unauthorized))
    );
    assert_eq!(
        client.try_reactivate(&stranger, &id),
        Err(Ok(Error::Unauthorized))
    );
}

#[test]
fn suspended_merchant_cannot_be_approved_again() {
    let (env, client, admin) = setup();
    let id = client.register(
        &Address::generate(&env),
        &Address::generate(&env),
        &name(&env),
        &100,
    );
    client.grant_role(&admin, &Role::Operator, &admin);
    client.approve(&admin, &id);
    client.suspend(&admin, &id);
    assert_eq!(
        client.try_approve(&admin, &id),
        Err(Ok(Error::InvalidState))
    );
}

#[test]
fn fee_cap_and_name_length_boundaries_are_inclusive() {
    let (env, client, _admin) = setup();

    // Exactly the cap is accepted; one basis point more is not.
    let at_cap = client.register(
        &Address::generate(&env),
        &Address::generate(&env),
        &name(&env),
        &MAX_FEE_BPS,
    );
    assert_eq!(client.get(&at_cap).fee_bps, MAX_FEE_BPS);
    assert_eq!(
        client.try_register(
            &Address::generate(&env),
            &Address::generate(&env),
            &name(&env),
            &(MAX_FEE_BPS + 1)
        ),
        Err(Ok(Error::LimitExceeded))
    );

    // A 64-byte name is accepted; 65 bytes is rejected.
    let max_name = String::from_str(
        &env,
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    assert_eq!(max_name.len(), MAX_NAME_LEN);
    client.register(
        &Address::generate(&env),
        &Address::generate(&env),
        &max_name,
        &100,
    );
    let over_name = String::from_str(
        &env,
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    assert_eq!(
        client.try_register(
            &Address::generate(&env),
            &Address::generate(&env),
            &over_name,
            &100
        ),
        Err(Ok(Error::InvalidInput))
    );
}

fn advance_days(env: &Env, days: u32) {
    use soroban_sdk::testutils::Ledger as _;
    env.ledger()
        .with_mut(|l| l.sequence_number += days * wpay_common::ttl::DAY_IN_LEDGERS);
}

#[test]
fn merchant_records_survive_idle_periods_through_reads_and_keep_alive() {
    use soroban_sdk::testutils::storage::Persistent as _;
    let (env, client, admin) = setup();
    let owner = Address::generate(&env);
    let id = client.register(&owner, &Address::generate(&env), &name(&env), &100);
    client.grant_role(&admin, &Role::Operator, &admin);
    client.approve(&admin, &id);
    let ttl_of = |key: &DataKey| {
        env.as_contract(&client.address, || env.storage().persistent().get_ttl(key))
    };
    assert_eq!(ttl_of(&DataKey::Merchant(id)), wpay_common::ttl::EXTEND_TO);

    // Payment-path reads extend the record they return.
    advance_days(&env, 20);
    assert!(client.is_active(&id));
    assert_eq!(ttl_of(&DataKey::Merchant(id)), wpay_common::ttl::EXTEND_TO);
    client.extend_merchant_ttl(&id);

    // Anyone can keep an idle merchant and its owner index alive.
    advance_days(&env, 20);
    assert_eq!(
        ttl_of(&DataKey::Owner(owner.clone())),
        10 * wpay_common::ttl::DAY_IN_LEDGERS
    );
    client.extend_merchant_ttl(&id);
    assert_eq!(
        ttl_of(&DataKey::Owner(owner.clone())),
        wpay_common::ttl::EXTEND_TO
    );
    client.extend_ttl();

    // 60 days after registration, well past one TTL window, the merchant is
    // still readable and can still be operated on.
    advance_days(&env, 20);
    assert_eq!(client.merchant_of(&owner), Some(id));
    assert!(client.is_active(&id));
    client.suspend(&admin, &id);
    assert!(!client.is_active(&id));
}
