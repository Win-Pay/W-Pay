//! Cross-contract integration tests: the merchant lifecycle from registration
//! through invoicing, settlement, refunds, treasury custody and an emergency
//! halt, exercised against one shared ledger.
//!
//! These tests deploy the real contract crates — no mocks — so they catch ABI
//! drift between contracts (shared types in `wpay-common`) and authorization
//! mistakes that unit tests with narrowed interfaces can miss.

#![no_std]

#[cfg(test)]
extern crate std;

#[cfg(test)]
mod tests {
    use configuration_manager::{ConfigKey, ConfigValue, ConfigurationManagerClient};
    use emergency_pause::EmergencyPauseClient;
    use escrow_manager::{EscrowManager, EscrowManagerClient, EscrowStatus};
    use fee_manager::FeeManagerClient;
    use governance::{GovernanceClient, ProposalStatus};
    use invoice_manager::{InvoiceManagerClient, InvoiceStatus};
    use merchant_registry::MerchantRegistryClient;
    use payment_router::{PaymentRouter, PaymentRouterClient, PaymentStatus};
    use price_oracle::PriceOracleClient;
    use refund_manager::RefundManagerClient;
    use soroban_sdk::testutils::{Address as _, ContractFunctionSet, Ledger as _};
    use soroban_sdk::token::{StellarAssetClient, TokenClient};
    use soroban_sdk::{symbol_short, Address, BytesN, ContractExecutable, Env, String};
    use treasury_vault::TreasuryVaultClient;
    use upgrade_manager::{UpgradeManager, UpgradeManagerClient};
    use wpay_common::Role;

    struct Platform {
        env: Env,
        registry: MerchantRegistryClient<'static>,
        fee: FeeManagerClient<'static>,
        router: PaymentRouterClient<'static>,
        registry_id: Address,
        fee_id: Address,
        treasury_addr: Address,
        invoices: InvoiceManagerClient<'static>,
        refunds: RefundManagerClient<'static>,
        treasury: TreasuryVaultClient<'static>,
        pause: EmergencyPauseClient<'static>,
        oracle: PriceOracleClient<'static>,
        token: Address,
        admin: Address,
        merchant_owner: Address,
        settlement: Address,
        payer: Address,
    }

    fn text(env: &Env, s: &str) -> String {
        String::from_str(env, s)
    }

    /// Uploads a contract type as wasm and deploys an instance with a
    /// deterministic address, so `update_current_contract_wasm` can be tested.
    fn deploy_wasm<T>(
        env: &Env,
        contract: T,
        deployer: &Address,
        salt_byte: u8,
    ) -> (Address, BytesN<32>)
    where
        T: ContractFunctionSet + 'static,
    {
        let wasm_hash = env.upload(contract);
        let salt = BytesN::from_array(env, &[salt_byte; 32]);
        let id = env
            .deployer()
            .with_address(deployer.clone(), salt)
            .deploy_contract(ContractExecutable::Wasm(wasm_hash.clone()), ());
        (id, wasm_hash)
    }

    /// Deploys the platform and provisions one approved merchant.
    fn platform() -> Platform {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000);

        let admin = Address::generate(&env);
        let merchant_owner = Address::generate(&env);
        let settlement = Address::generate(&env);
        let payer = Address::generate(&env);
        let treasury_addr = Address::generate(&env);

        let registry_id = env.register(merchant_registry::MerchantRegistry, ());
        let registry = MerchantRegistryClient::new(&env, &registry_id);
        registry.initialize(&admin);

        let fee_id = env.register(fee_manager::FeeManager, ());
        let fee = FeeManagerClient::new(&env, &fee_id);
        fee.initialize(&admin, &treasury_addr, &250);

        let router_id = env.register(payment_router::PaymentRouter, ());
        let router = PaymentRouterClient::new(&env, &router_id);
        router.initialize(&admin, &registry_id, &fee_id, &treasury_addr);

        let invoices_id = env.register(invoice_manager::InvoiceManager, ());
        let invoices = InvoiceManagerClient::new(&env, &invoices_id);
        invoices.initialize(&admin, &router_id, &registry_id);

        let refunds_id = env.register(refund_manager::RefundManager, ());
        let refunds = RefundManagerClient::new(&env, &refunds_id);
        refunds.initialize(&admin, &router_id, &registry_id);
        router.grant_role(&admin, &Role::Operator, &refunds_id);

        let vault_id = env.register(treasury_vault::TreasuryVault, ());
        let treasury = TreasuryVaultClient::new(&env, &vault_id);
        treasury.initialize(&admin);

        let pause_id = env.register(emergency_pause::EmergencyPause, ());
        let pause = EmergencyPauseClient::new(&env, &pause_id);
        pause.initialize(&admin);

        let oracle_id = env.register(price_oracle::PriceOracle, ());
        let oracle = PriceOracleClient::new(&env, &oracle_id);
        oracle.initialize(&admin, &3_600);

        // Every pauseable contract adopts the circuit breaker.
        treasury.set_pause_authority(&admin, &pause_id);
        pause.register_target(&admin, &vault_id);

        // Merchant onboarding: self-register, then the operator approves.
        registry.grant_role(&admin, &Role::Operator, &admin);
        let merchant_id = registry.register(
            &merchant_owner,
            &settlement,
            &text(&env, "Northwind Supply"),
            &250,
        );
        registry.approve(&admin, &merchant_id);

        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let token = sac.address();
        StellarAssetClient::new(&env, &token).mint(&payer, &100_000);
        StellarAssetClient::new(&env, &token).mint(&admin, &100_000);

        Platform {
            env,
            registry,
            fee,
            router,
            registry_id,
            fee_id,
            treasury_addr,
            invoices,
            refunds,
            treasury,
            pause,
            oracle,
            token,
            admin,
            merchant_owner,
            settlement,
            payer,
        }
    }

    #[test]
    fn merchant_lifecycle_from_registration_to_refund() {
        let p = platform();
        let merchant_id = p.registry.merchant_of(&p.merchant_owner).unwrap();
        assert!(p.registry.is_active(&merchant_id));

        // Invoice -> routed payment.
        let invoice = p.invoices.create(
            &p.merchant_owner,
            &merchant_id,
            &p.token,
            &20_000,
            &5_000,
            &text(&p.env, "PO-7741"),
        );
        let payment_id = p.invoices.pay(&p.payer, &invoice);
        assert_eq!(p.invoices.get(&invoice).status, InvoiceStatus::Paid);

        let payment = p.router.get_payment(&payment_id);
        assert_eq!(payment.fee, 500); // 250 bps
        assert_eq!(payment.net, 19_500);

        let token = TokenClient::new(&p.env, &p.token);
        assert_eq!(token.balance(&p.settlement), 19_500);
        assert_eq!(p.router.volume(&merchant_id, &p.token), 20_000);

        // Partial refund approved by the settlement wallet.
        let refund = p.refunds.request(
            &p.payer,
            &payment_id,
            &5_000,
            &text(&p.env, "short shipment"),
        );
        p.refunds.approve(&p.settlement, &refund);
        assert_eq!(
            p.router.get_payment(&payment_id).status,
            PaymentStatus::PartiallyRefunded
        );
        assert_eq!(token.balance(&p.settlement), 14_500);
        assert_eq!(token.balance(&p.payer), 85_000);

        // Fee revenue lands in the treasury vault and can be withdrawn.
        let revenue = token.balance(&p.payer);
        let _ = revenue;
        p.treasury.set_threshold(&p.admin, &p.token, &1_000);
        p.env
            .ledger()
            .set_timestamp(p.env.ledger().timestamp() + treasury_vault::TIMELOCK_SECS);
        p.treasury.execute_threshold_change(&p.admin, &p.token);
        assert_eq!(p.treasury.deposit(&p.admin, &p.token, &500), 500);
        let recipient = Address::generate(&p.env);
        p.treasury.withdraw(&p.admin, &p.token, &recipient, &400);
        assert_eq!(p.treasury.balance(&p.token), 100);
    }

    #[test]
    fn oracle_and_fee_policy_are_consistent() {
        let p = platform();
        let usdc = symbol_short!("USDC");
        let eurc = symbol_short!("EURC");
        p.oracle.set_price(&p.admin, &usdc, &1_000_000, &6);
        p.oracle.set_price(&p.admin, &eurc, &1_100_000, &6);
        assert_eq!(p.oracle.convert(&1_000_000, &usdc, &eurc), 909_090);

        // A per-merchant override changes the split at the next payment.
        p.fee
            .set_merchant_fee(&p.admin, &p.merchant_owner, &Some(100));
        let payment_id = p.router.create_payment(
            &p.payer,
            &p.registry.merchant_of(&p.merchant_owner).unwrap(),
            &p.token,
            &10_000,
            &text(&p.env, "override"),
        );
        assert_eq!(p.router.get_payment(&payment_id).fee, 100);
    }

    #[test]
    fn emergency_pause_halts_treasury_outflows() {
        let p = platform();
        p.treasury.deposit(&p.admin, &p.token, &1_000);
        p.treasury.set_threshold(&p.admin, &p.token, &5_000);
        p.env
            .ledger()
            .set_timestamp(p.env.ledger().timestamp() + treasury_vault::TIMELOCK_SECS);
        p.treasury.execute_threshold_change(&p.admin, &p.token);
        p.pause.pause_all(&p.admin);
        assert!(p.treasury.is_paused());

        let recipient = Address::generate(&p.env);
        assert_eq!(
            p.treasury
                .try_withdraw(&p.admin, &p.token, &recipient, &100),
            Err(Ok(wpay_common::Error::Paused))
        );

        p.pause.unpause_all(&p.admin);
        assert!(!p.treasury.is_paused());
        p.treasury.withdraw(&p.admin, &p.token, &recipient, &100);
    }

    #[test]
    fn suspended_merchant_cannot_take_new_payments() {
        let p = platform();
        let merchant_id = p.registry.merchant_of(&p.merchant_owner).unwrap();
        p.registry.suspend(&p.admin, &merchant_id);
        assert_eq!(
            p.router.try_create_payment(
                &p.payer,
                &merchant_id,
                &p.token,
                &1_000,
                &text(&p.env, "x")
            ),
            Err(Ok(wpay_common::Error::InvalidState))
        );
        let _ = &p.env;
    }

    #[test]
    fn configuration_typed_getters_and_rejected_writes() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let config_id = env.register(configuration_manager::ConfigurationManager, ());
        let config = ConfigurationManagerClient::new(&env, &config_id);
        config.initialize(&admin);

        let treasury = Address::generate(&env);
        config.set(&admin, &ConfigKey::PlatformFeeBps, &ConfigValue::U32(250));
        config.set(
            &admin,
            &ConfigKey::Treasury,
            &ConfigValue::Address(treasury.clone()),
        );
        config.set(
            &admin,
            &ConfigKey::MinPaymentAmount,
            &ConfigValue::I128(500),
        );

        assert_eq!(config.get_u32(&ConfigKey::PlatformFeeBps), 250);
        assert_eq!(config.get_address(&ConfigKey::Treasury), treasury);
        assert_eq!(config.get_i128(&ConfigKey::MinPaymentAmount), 500);
        assert_eq!(config.version(), 4);

        assert_eq!(
            config.try_set(
                &admin,
                &ConfigKey::PlatformFeeBps,
                &ConfigValue::I128(999_999_999)
            ),
            Err(Ok(wpay_common::Error::InvalidInput))
        );
        assert_eq!(
            config.try_set(
                &admin,
                &ConfigKey::SettlementWindowSecs,
                &ConfigValue::Address(treasury)
            ),
            Err(Ok(wpay_common::Error::InvalidInput))
        );
        assert_eq!(config.get_u32(&ConfigKey::PlatformFeeBps), 250);
        assert_eq!(config.version(), 4);
    }

    #[test]
    fn governance_payload_binds_to_upgrade_hash() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000);
        let admin = Address::generate(&env);
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);

        let gov_id = env.register(governance::Governance, ());
        let gov = GovernanceClient::new(&env, &gov_id);
        gov.initialize(&admin, &1_000, &2);
        gov.add_member(&admin, &alice);
        gov.add_member(&admin, &bob);

        let upgrade_id = env.register(upgrade_manager::UpgradeManager, ());
        let upgrades = UpgradeManagerClient::new(&env, &upgrade_id);
        upgrades.initialize(&admin, &upgrade_manager::MIN_DELAY_SECS);

        let wasm_hash = BytesN::from_array(&env, &[5u8; 32]);
        let proposal_id = gov.propose(&alice, &wasm_hash, &text(&env, "upgrade wasm"));
        gov.vote(&alice, &proposal_id, &true);
        gov.vote(&bob, &proposal_id, &true);
        env.ledger().set_timestamp(2_000);
        assert_eq!(gov.finalize(&proposal_id), ProposalStatus::Passed);

        let executable_at = upgrades.propose(&admin, &upgrade_id, &wasm_hash);
        env.ledger().set_timestamp(executable_at);
        let executed_hash = upgrades.execute(&admin, &upgrade_id);
        assert_eq!(executed_hash, wasm_hash);

        let wrong_hash = BytesN::from_array(&env, &[6u8; 32]);
        assert_eq!(
            gov.try_mark_executed(&admin, &proposal_id, &wrong_hash),
            Err(Ok(wpay_common::Error::InvalidInput))
        );
        gov.mark_executed(&admin, &proposal_id, &executed_hash);
        assert_eq!(gov.get(&proposal_id).status, ProposalStatus::Executed);
    }

    #[test]
    fn target_bound_upgrade_preserves_payment_router_state() {
        let p = platform();
        let deployer = Address::generate(&p.env);
        let (router_id, _) = deploy_wasm(&p.env, PaymentRouter, &deployer, 1);
        let router = PaymentRouterClient::new(&p.env, &router_id);
        router.initialize(&p.admin, &p.registry_id, &p.fee_id, &p.treasury_addr);

        let merchant_id = p.registry.merchant_of(&p.merchant_owner).unwrap();
        let payment_id = router.create_payment(
            &p.payer,
            &merchant_id,
            &p.token,
            &10_000,
            &text(&p.env, "before upgrade"),
        );
        assert_eq!(router.volume(&merchant_id, &p.token), 10_000);

        let manager_id = p.env.register(UpgradeManager, ());
        let manager = UpgradeManagerClient::new(&p.env, &manager_id);
        manager.initialize(&p.admin, &upgrade_manager::MIN_DELAY_SECS);
        router.set_upgrade_manager(&p.admin, &manager_id);
        assert_eq!(router.upgrade_manager(), Some(manager_id.clone()));

        let new_wasm = p.env.upload(PaymentRouter);
        let other_target = Address::generate(&p.env);
        manager.propose(&p.admin, &other_target, &new_wasm);
        assert_eq!(
            manager.try_execute(&p.admin, &router_id),
            Err(Ok(wpay_common::Error::Unauthorized))
        );

        let executable_at = manager.propose(&p.admin, &router_id, &new_wasm);
        // Applying before manager approval (and before the delay) is rejected.
        assert_eq!(
            router.try_upgrade(&p.admin, &new_wasm),
            Err(Ok(wpay_common::Error::NotFound))
        );
        assert_eq!(
            manager.try_execute(&p.admin, &router_id),
            Err(Ok(wpay_common::Error::TimelockNotElapsed))
        );

        p.env.ledger().set_timestamp(executable_at);
        let stranger = Address::generate(&p.env);
        assert_eq!(
            router.try_upgrade(&stranger, &new_wasm),
            Err(Ok(wpay_common::Error::Unauthorized))
        );
        manager.execute(&p.admin, &router_id);

        assert_eq!(
            router.try_upgrade(&p.admin, &BytesN::from_array(&p.env, &[9u8; 32])),
            Err(Ok(wpay_common::Error::InvalidInput))
        );
        router.upgrade(&p.admin, &new_wasm);
        assert_eq!(
            router.try_upgrade(&p.admin, &new_wasm),
            Err(Ok(wpay_common::Error::NotFound))
        );

        // Storage and state survive the upgrade and re-initialization is blocked.
        let payment = router.get_payment(&payment_id);
        assert_eq!(payment.amount, 10_000);
        assert_eq!(router.volume(&merchant_id, &p.token), 10_000);
        assert_eq!(
            router.try_initialize(&p.admin, &manager_id, &manager_id, &manager_id),
            Err(Ok(wpay_common::Error::AlreadyInitialized))
        );
    }

    #[test]
    fn cancelled_or_stale_escrow_upgrade_is_rejected_and_state_survives() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000);
        let admin = Address::generate(&env);
        let deployer = Address::generate(&env);
        let (escrow_id, _) = deploy_wasm(&env, EscrowManager, &deployer, 2);
        let escrow = EscrowManagerClient::new(&env, &escrow_id);
        escrow.initialize(&admin);

        let manager_id = env.register(UpgradeManager, ());
        let manager = UpgradeManagerClient::new(&env, &manager_id);
        manager.initialize(&admin, &upgrade_manager::MIN_DELAY_SECS);
        escrow.set_upgrade_manager(&admin, &manager_id);
        assert_eq!(escrow.upgrade_manager(), Some(manager_id.clone()));

        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let token = sac.address();
        let payer = Address::generate(&env);
        StellarAssetClient::new(&env, &token).mint(&payer, &10_000);
        let payee = Address::generate(&env);
        let arbiter = Address::generate(&env);
        let id = escrow.create(&payer, &payee, &arbiter, &token, &4_000, &5_000);
        let before = escrow.get(&id);
        assert_eq!(before.status, EscrowStatus::Funded);

        let cancelled_wasm = env.upload(EscrowManager);
        let cancelled_at = manager.propose(&admin, &escrow_id, &cancelled_wasm);
        env.ledger().set_timestamp(cancelled_at);
        manager.cancel(&admin, &escrow_id);
        assert_eq!(
            escrow.try_upgrade(&admin, &cancelled_wasm),
            Err(Ok(wpay_common::Error::NotFound))
        );

        // A replacement proposal restarts the timer; the old hash cannot apply.
        let stale_wasm = env.upload(EscrowManager);
        env.ledger().set_timestamp(cancelled_at + 100);
        let stale_at = manager.propose(&admin, &escrow_id, &stale_wasm);
        let new_wasm = env.upload(EscrowManager);
        env.ledger().set_timestamp(cancelled_at + 200);
        let new_at = manager.propose(&admin, &escrow_id, &new_wasm);
        assert!(new_at > stale_at);
        env.ledger().set_timestamp(stale_at);
        assert_eq!(
            manager.try_execute(&admin, &escrow_id),
            Err(Ok(wpay_common::Error::TimelockNotElapsed))
        );
        assert_eq!(
            escrow.try_upgrade(&admin, &stale_wasm),
            Err(Ok(wpay_common::Error::NotFound))
        );

        env.ledger().set_timestamp(new_at);
        manager.execute(&admin, &escrow_id);
        assert_eq!(
            escrow.try_upgrade(&admin, &stale_wasm),
            Err(Ok(wpay_common::Error::InvalidInput))
        );
        escrow.upgrade(&admin, &new_wasm);
        assert_eq!(escrow.get(&id), before);
        assert_eq!(escrow.count(), 1);
        assert_eq!(escrow.locked(&token), 4_000);
        assert_eq!(
            escrow.try_initialize(&admin),
            Err(Ok(wpay_common::Error::AlreadyInitialized))
        );

        // The upgraded contract still enforces escrow state transitions.
        env.ledger().set_timestamp(5_000);
        escrow.release(&payee, &id);
        assert_eq!(escrow.get(&id).status, EscrowStatus::Released);
        assert_eq!(TokenClient::new(&env, &token).balance(&payee), 4_000);
    }

    /// Registers every contract crate and initializes it with `admin`, so
    /// workspace-wide properties (admin handover, pause coverage, TTL) can be
    /// checked against the real binaries in one place.
    fn all_contracts(env: &Env, admin: &Address) -> std::vec::Vec<(&'static str, Address)> {
        use soroban_sdk::{IntoVal, Symbol, Val, Vec as SVec};
        let dummy = Address::generate(env);
        let a = admin.clone();
        let entries: [(&'static str, Address, SVec<Val>); 16] = [
            (
                "configuration-manager",
                env.register(configuration_manager::ConfigurationManager, ()),
                (a.clone(),).into_val(env),
            ),
            (
                "emergency-pause",
                env.register(emergency_pause::EmergencyPause, ()),
                (a.clone(),).into_val(env),
            ),
            (
                "escrow-manager",
                env.register(EscrowManager, ()),
                (a.clone(),).into_val(env),
            ),
            (
                "fee-manager",
                env.register(fee_manager::FeeManager, ()),
                (a.clone(), dummy.clone(), 100u32).into_val(env),
            ),
            (
                "governance",
                env.register(governance::Governance, ()),
                (a.clone(), 86_400u64, 1u32).into_val(env),
            ),
            (
                "impact-nft",
                env.register(impact_nft::ImpactNFT, ()),
                (a.clone(),).into_val(env),
            ),
            (
                "invoice-manager",
                env.register(invoice_manager::InvoiceManager, ()),
                (a.clone(), dummy.clone(), dummy.clone()).into_val(env),
            ),
            (
                "merchant-registry",
                env.register(merchant_registry::MerchantRegistry, ()),
                (a.clone(),).into_val(env),
            ),
            (
                "payment-router",
                env.register(PaymentRouter, ()),
                (a.clone(), dummy.clone(), dummy.clone(), dummy.clone()).into_val(env),
            ),
            (
                "price-oracle",
                env.register(price_oracle::PriceOracle, ()),
                (a.clone(), 600u64).into_val(env),
            ),
            (
                "refund-manager",
                env.register(refund_manager::RefundManager, ()),
                (a.clone(), dummy.clone(), dummy.clone()).into_val(env),
            ),
            (
                "role-manager",
                env.register(role_manager::RoleManager, ()),
                (a.clone(),).into_val(env),
            ),
            (
                "settlement-manager",
                env.register(settlement_manager::SettlementManager, ()),
                (a.clone(),).into_val(env),
            ),
            (
                "subscription-manager",
                env.register(subscription_manager::SubscriptionManager, ()),
                (a.clone(), dummy.clone(), dummy.clone()).into_val(env),
            ),
            (
                "treasury-vault",
                env.register(treasury_vault::TreasuryVault, ()),
                (a.clone(),).into_val(env),
            ),
            (
                "upgrade-manager",
                env.register(UpgradeManager, ()),
                (a.clone(), 3_600u64).into_val(env),
            ),
        ];
        let mut out = std::vec::Vec::new();
        for (name, id, args) in entries {
            env.invoke_contract::<()>(&id, &Symbol::new(env, "initialize"), args);
            out.push((name, id));
        }
        out
    }

    #[test]
    fn every_contract_supports_an_atomic_admin_handover() {
        use soroban_sdk::{IntoVal, Symbol};
        use wpay_common::Error;
        let env = Env::default();
        env.mock_all_auths();
        let deployer = Address::generate(&env);
        let multisig = Address::generate(&env);
        let operator = Address::generate(&env);
        let call = |id: &Address, f: &str, args: soroban_sdk::Vec<soroban_sdk::Val>| {
            env.try_invoke_contract::<(), Error>(id, &Symbol::new(&env, f), args)
        };

        for (name, id) in all_contracts(&env, &deployer) {
            let admin = || {
                env.invoke_contract::<Option<Address>>(
                    &id,
                    &Symbol::new(&env, "admin"),
                    soroban_sdk::vec![&env],
                )
            };
            assert_eq!(
                admin(),
                Some(deployer.clone()),
                "{name}: admin getter after initialize"
            );

            // Grant and revoke a role; an admin cannot revoke its own Admin role.
            assert!(
                call(
                    &id,
                    "grant_role",
                    (deployer.clone(), Role::Operator, operator.clone()).into_val(&env)
                )
                .is_ok(),
                "{name}: grant"
            );
            assert!(
                call(
                    &id,
                    "revoke_role",
                    (deployer.clone(), Role::Operator, operator.clone()).into_val(&env)
                )
                .is_ok(),
                "{name}: revoke"
            );
            assert_eq!(
                call(
                    &id,
                    "revoke_role",
                    (deployer.clone(), Role::Admin, deployer.clone()).into_val(&env)
                ),
                Err(Ok(Error::InvalidInput)),
                "{name}: self-revoke guard"
            );
            assert_eq!(
                call(
                    &id,
                    "transfer_admin",
                    (deployer.clone(), deployer.clone()).into_val(&env)
                ),
                Err(Ok(Error::InvalidInput)),
                "{name}: transfer to self"
            );

            // Hand over to the multisig: the deployer key loses every admin power.
            assert!(
                call(
                    &id,
                    "transfer_admin",
                    (deployer.clone(), multisig.clone()).into_val(&env)
                )
                .is_ok(),
                "{name}: transfer"
            );
            let auths = env.auths();
            let signers: std::vec::Vec<Address> = auths.iter().map(|(a, _)| a.clone()).collect();
            assert!(
                signers.contains(&deployer) && signers.contains(&multisig),
                "{name}: both keys must sign the handover"
            );
            assert_eq!(
                admin(),
                Some(multisig.clone()),
                "{name}: admin getter after transfer"
            );
            assert_eq!(
                call(
                    &id,
                    "grant_role",
                    (deployer.clone(), Role::Operator, operator.clone()).into_val(&env)
                ),
                Err(Ok(Error::Unauthorized)),
                "{name}: old admin keeps no privileges"
            );
            assert_eq!(
                call(
                    &id,
                    "transfer_admin",
                    (deployer.clone(), operator.clone()).into_val(&env)
                ),
                Err(Ok(Error::Unauthorized)),
                "{name}: old admin cannot transfer again"
            );
            assert!(
                call(
                    &id,
                    "grant_role",
                    (multisig.clone(), Role::Operator, operator.clone()).into_val(&env)
                )
                .is_ok(),
                "{name}: new admin can grant"
            );
        }
    }

    /// Contracts whose mutating entry points honour the pause switch.
    const PAUSABLE: [&str; 8] = [
        "escrow-manager",
        "invoice-manager",
        "merchant-registry",
        "payment-router",
        "refund-manager",
        "settlement-manager",
        "subscription-manager",
        "treasury-vault",
    ];

    #[test]
    fn emergency_pause_halts_every_guarded_entry_point() {
        use soroban_sdk::{IntoVal, Symbol, Val, Vec as SVec};
        use wpay_common::Error;
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let contracts = all_contracts(&env, &admin);
        let id_of = |name: &str| {
            contracts
                .iter()
                .find(|(n, _)| *n == name)
                .unwrap()
                .1
                .clone()
        };
        let pause = id_of("emergency-pause");

        // Wire every pausable contract to EmergencyPause, then pause them all.
        for name in PAUSABLE {
            let target = id_of(name);
            env.invoke_contract::<()>(
                &target,
                &Symbol::new(&env, "set_pause_authority"),
                (admin.clone(), pause.clone()).into_val(&env),
            );
            env.invoke_contract::<()>(
                &pause,
                &Symbol::new(&env, "register_target"),
                (admin.clone(), target).into_val(&env),
            );
        }
        let paused: u32 = env.invoke_contract(
            &pause,
            &Symbol::new(&env, "pause_all"),
            (admin.clone(),).into_val(&env),
        );
        assert_eq!(paused, PAUSABLE.len() as u32);

        let a = Address::generate(&env);
        let b = Address::generate(&env);
        let memo = String::from_str(&env, "x");
        let calls: std::vec::Vec<(&str, &str, SVec<Val>)> = std::vec![
            (
                "payment-router",
                "create_payment",
                (a.clone(), 1u64, b.clone(), 10i128, memo.clone()).into_val(&env)
            ),
            (
                "payment-router",
                "record_refund",
                (a.clone(), 1u64, 1i128).into_val(&env)
            ),
            (
                "invoice-manager",
                "create",
                (a.clone(), 1u64, b.clone(), 10i128, 9_999u64, memo.clone()).into_val(&env)
            ),
            ("invoice-manager", "pay", (a.clone(), 1u64).into_val(&env)),
            (
                "invoice-manager",
                "cancel",
                (a.clone(), 1u64).into_val(&env)
            ),
            ("invoice-manager", "mark_expired", (1u64,).into_val(&env)),
            (
                "escrow-manager",
                "create",
                (
                    a.clone(),
                    b.clone(),
                    admin.clone(),
                    b.clone(),
                    10i128,
                    9_999u64
                )
                    .into_val(&env)
            ),
            (
                "escrow-manager",
                "release",
                (a.clone(), 1u64).into_val(&env)
            ),
            ("escrow-manager", "refund", (a.clone(), 1u64).into_val(&env)),
            (
                "escrow-manager",
                "dispute",
                (a.clone(), 1u64).into_val(&env)
            ),
            (
                "escrow-manager",
                "resolve",
                (a.clone(), 1u64, true).into_val(&env)
            ),
            (
                "subscription-manager",
                "create_plan",
                (a.clone(), 1u64, b.clone(), 10i128, 3_600u64).into_val(&env)
            ),
            (
                "subscription-manager",
                "subscribe",
                (a.clone(), 1u64, 1u32).into_val(&env)
            ),
            (
                "subscription-manager",
                "top_up",
                (a.clone(), 1u64, 1u32).into_val(&env)
            ),
            ("subscription-manager", "charge", (1u64,).into_val(&env)),
            (
                "subscription-manager",
                "cancel",
                (a.clone(), 1u64).into_val(&env)
            ),
            (
                "subscription-manager",
                "set_plan_active",
                (a.clone(), 1u64, false).into_val(&env)
            ),
            (
                "merchant-registry",
                "register",
                (a.clone(), b.clone(), memo.clone(), 0u32).into_val(&env)
            ),
            (
                "merchant-registry",
                "approve",
                (admin.clone(), 1u64).into_val(&env)
            ),
            (
                "merchant-registry",
                "reactivate",
                (admin.clone(), 1u64).into_val(&env)
            ),
            (
                "merchant-registry",
                "close",
                (a.clone(), 1u64).into_val(&env)
            ),
            (
                "merchant-registry",
                "update_settlement",
                (a.clone(), 1u64, b.clone()).into_val(&env)
            ),
            (
                "merchant-registry",
                "set_fee_bps",
                (admin.clone(), 1u64, 10u32).into_val(&env)
            ),
            (
                "settlement-manager",
                "open_window",
                (admin.clone(), b.clone(), 1u64, 2u64).into_val(&env)
            ),
            (
                "settlement-manager",
                "add_entry",
                (admin.clone(), 1u64, a.clone(), 10i128).into_val(&env)
            ),
            (
                "settlement-manager",
                "close_window",
                (admin.clone(), 1u64).into_val(&env)
            ),
            (
                "settlement-manager",
                "fund",
                (a.clone(), b.clone(), 10i128).into_val(&env)
            ),
            (
                "settlement-manager",
                "execute",
                (admin.clone(), 1u64).into_val(&env)
            ),
            (
                "treasury-vault",
                "withdraw",
                (admin.clone(), b.clone(), a.clone(), 10i128).into_val(&env)
            ),
            (
                "treasury-vault",
                "schedule_withdrawal",
                (admin.clone(), b.clone(), a.clone(), 10i128).into_val(&env)
            ),
            (
                "treasury-vault",
                "execute_withdrawal",
                (admin.clone(), 1u64).into_val(&env)
            ),
            (
                "refund-manager",
                "request",
                (a.clone(), 1u64, 1i128, memo.clone()).into_val(&env)
            ),
            (
                "refund-manager",
                "approve",
                (a.clone(), 1u64).into_val(&env)
            ),
            (
                "refund-manager",
                "reject",
                (a.clone(), 1u64, memo.clone()).into_val(&env)
            ),
        ];
        for (name, function, args) in calls {
            let result = env.try_invoke_contract::<Val, Error>(
                &id_of(name),
                &Symbol::new(&env, function),
                args,
            );
            assert_eq!(
                result.err(),
                Some(Ok(Error::Paused)),
                "{name}.{function} must reject while paused"
            );
        }

        // Containment actions and treasury inflows are intentionally not paused:
        // they fail here only because the records or balances do not exist,
        // never with `Paused`.
        let exempt: std::vec::Vec<(&str, &str, SVec<Val>)> = std::vec![
            (
                "merchant-registry",
                "suspend",
                (admin.clone(), 1u64).into_val(&env)
            ),
            (
                "treasury-vault",
                "cancel_withdrawal",
                (admin.clone(), 1u64).into_val(&env)
            ),
            (
                "treasury-vault",
                "deposit",
                (a.clone(), b.clone(), 10i128).into_val(&env)
            ),
            (
                "settlement-manager",
                "cancel",
                (admin.clone(), 1u64).into_val(&env)
            ),
        ];
        for (name, function, args) in exempt {
            let result = env.try_invoke_contract::<Val, Error>(
                &id_of(name),
                &Symbol::new(&env, function),
                args,
            );
            assert_ne!(
                result.err(),
                Some(Ok(Error::Paused)),
                "{name}.{function} is a containment action"
            );
        }

        let unpaused: u32 = env.invoke_contract(
            &pause,
            &Symbol::new(&env, "unpause_all"),
            (admin.clone(),).into_val(&env),
        );
        assert_eq!(unpaused, PAUSABLE.len() as u32);
        for name in PAUSABLE {
            let is_paused: bool = env.invoke_contract(
                &id_of(name),
                &Symbol::new(&env, "is_paused"),
                soroban_sdk::vec![&env],
            );
            assert!(!is_paused, "{name} resumes after unpause_all");
        }
    }
}
