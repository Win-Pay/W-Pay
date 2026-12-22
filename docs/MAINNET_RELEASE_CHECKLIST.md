# Mainnet Release Checklist

Status as of 2026-12-04: **NOT APPROVED. NOT MAINNET-READY.**

Every item requires evidence, not an assertion. An unchecked item blocks
release. Items marked **OWNER** cannot be completed by the repository alone.

## 1. Security and audit

- [ ] Independent Soroban/contract audit completed — **OWNER** (not commissioned)
- [ ] Independent API/infrastructure review completed or explicitly scoped out — **OWNER**
- [ ] All critical/high audit findings remediated and retested
- [ ] No unresolved critical dependency advisories (`pnpm audit`, `cargo audit`)
- [ ] Contract fuzz/invariant suite exists and passes — **BLOCKED: no Rust here**
- [ ] Threat model reviewed against the deployed architecture
- [ ] Internal review is not presented as an external audit (confirmed)

## 2. Keys and authority

- [ ] 2-of-3 admin multisig created on hardware/offline signers — **OWNER**
- [ ] Low/medium/high thresholds = 2; master key weight 0
- [ ] Every contract admin/role transferred to the multisig; getters verified
- [ ] Deployer key has no remaining authority
- [ ] Upgrade delay set to 48–72 h and tested
- [ ] Pauser authority separated from upgrade/admin authority
- [ ] Settlement operator is a dedicated low-balance key or signer service
- [ ] No admin seed in the production API environment
- [ ] Key-loss and signer-compromise recovery tested on Testnet

## 3. Contracts and deployment

- [ ] All 16 contracts rebuilt from reviewed source — **BLOCKED: no Rust here**
- [ ] `verify-testnet-deployments.cjs --wasm-dir` passes for every contract
- [ ] Mainnet deployment record created; old records preserved
- [ ] Contract source hashes recorded and reproducible
- [ ] Storage TTL extension implemented and tested — **implemented in code (G-07)**; redeploy and keep-alive job still required
- [ ] Every upgradeable contract linked to `UpgradeManager`; `propose`/`cancel`/`execute`/`apply` and wrong-target/stale-hash rejection rehearsed on Testnet with `scripts/upgrade-contracts.cjs`
- [ ] Emergency pause verified by an authorized non-admin signer
- [ ] Escrow release/refund/dispute paths verified on Testnet, including the `release_at` boundary (payee release allowed, payer refund disallowed) and the 365-day creation horizon
- [ ] Subscription limits/expiry/revocation verified on Testnet

## 4. Payments and reconciliation

- [ ] Payment, invoice, payment-link and QR flows verified with real wallets
- [ ] Refund lifecycle verified end to end
- [ ] Settlement automation executed, reconciled and checked for duplicates
- [ ] Hosted API and database on the current build (migrations `0008`/`0009`)
- [ ] Indexer catch-up and replay verified against a real ledger window
- [ ] Database projections reconcile with contract balances
- [ ] Confirmation never relies on submission alone (code + test evidence)

## 5. Data and recovery

- [ ] Production encrypted backup runs successfully — **OWNER**
- [ ] Restore into a scratch database verified from the production artifact
- [ ] PITR/WAL archiving enabled and a restore demonstrated — **OWNER**
- [ ] Ciphertext stored off-site in a separate account/region — **OWNER**
- [ ] RTO/RPO measured, not only targeted
- [ ] Backup-failure alert delivered to a human

## 6. Reliability and operations

- [ ] Persistent indexer and webhook workers deployed — **OPEN (G-06)**
- [ ] Worker restart/queue recovery tested
- [ ] RPC outage and failover exercised
- [ ] Webhook DLQ and replay exercised in staging
- [ ] Prometheus/Grafana/Alertmanager live; test alert received
- [ ] On-call rotation, status page and incident contacts assigned — **OWNER**
- [ ] Incident response plan exercised (tabletop or drill)
- [ ] Load test recorded with results and known bottlenecks

## 7. Application security

- [ ] Production secrets stored in the provider secret manager, not env files
- [ ] JWT/database/API/operator secret rotation performed at least once
- [ ] CORS/CSRF/cookie settings verified on the production domains
- [ ] Rate-limit fail-closed behavior verified with Redis available and absent
- [ ] API keys hashed and scoped; a leaked key can be revoked
- [ ] Webhook HMAC and replay protection verified against a live endpoint
- [ ] Dependency and container scans green

## 8. Product and documentation

- [ ] Checkout shows exact asset, issuer, amount, destination and network
- [ ] QR code scanned from a phone and payment completed
- [ ] SEP-1 `stellar.toml` deployed with the correct network passphrase
- [ ] No SEP compliance claimed beyond what is implemented
- [ ] Merchant dashboard has no fabricated analytics/balances
- [ ] CSV export and audit log verified
- [ ] README, API docs, error catalogue and runbooks match production
- [ ] Accessibility and mobile viewport checks completed

## 9. Legal and compliance

- [ ] Operating jurisdictions and licensing position reviewed — **OWNER/LEGAL**
- [ ] KYB/AML/sanctions/privacy obligations assessed — **OWNER/LEGAL**
- [ ] Licensed partner engaged if fiat rails/custody are offered — **OWNER**
- [ ] Terms, privacy policy and merchant agreement published
- [ ] No compliance certification claimed without evidence

## 10. Release approval

- [ ] Release candidate tagged and reproducible
- [ ] Rollback plan and previous artifact available
- [ ] Two-person approval recorded (technical + business) — **OWNER**
- [ ] Explicit human authorization to deploy to Mainnet — **OWNER**
- [ ] Post-deploy verification: 16/16 instances, one real low-value payment,
      health/readiness, reconciliation

## Verdict

**BLOCKED.** The repository is Testnet-scoped. Do not deploy to Mainnet, move
real funds, or describe W-Pay as audited/production-ready until the unchecked
items above have evidence.
