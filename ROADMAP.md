# Roadmap

Status legend: done / partial / not started. Nothing here is a promise of a date.

## Now — correctness and honesty

- [x] 16 contracts with tests and WASM builds
- [x] API, SDK, indexer, three web apps, mobile PWA, extension
- [x] Database schema, migration, seed
- [x] Infrastructure manifests, Helm, monitoring, CI, security scans
- [x] Documentation and honest deployment status
- [x] Link contract-assigned refund ids to API records so approval can build a real transaction
- [x] Rebuild the refund approval transaction after the link appears (`POST /v1/refunds/:id/approve-transaction`)
- [x] Shared (Redis) rate limiting with an explicit in-process fallback
- [x] Webhook SSRF protection (DNS resolution + private/reserved address blocking)
- [x] DB-backed API integration tests against Postgres
- [x] Testnet deployment with published, verified contract ids and transactions
- [x] End-to-end Testnet payment verified on-chain and through the API
- [x] k6 load test wired into CI with latency and error thresholds
- [x] Automated PostgreSQL backup workflow with checksum, conditional archive validation, AES-256/public-key encryption, retention and a full-schema restore drill (workflow configured; the production run is blocked on the `DATABASE_URL` secret, so the encrypted drill was verified locally only)
- [x] Playwright checkout tests with a mocked wallet and mocked API (real-extension E2E remains open)
- [x] Playwright browser E2E for merchant/admin dashboards (mocked API + wallet)
- [x] Indexer historical replay API and consistency report (checkpoints, failures, projection invariants)
- [x] Payment-link QR code in checkout and a truthful SEP-1 `stellar.toml` (2026-12-04; QR build-verified, not device-scanned)
- [x] Current gap register and phased plan ([docs/ULTIMATE_GAP_ANALYSIS.md](docs/ULTIMATE_GAP_ANALYSIS.md), [docs/MASTER_IMPLEMENTATION_PLAN.md](docs/MASTER_IMPLEMENTATION_PLAN.md))
- [x] Internal security review, deployment verification, incident-response and Mainnet-gate documents (2026-12-04)

## Next — before mainnet

- [ ] Independent security audit of contracts and API
- [ ] Mainnet deployment after audit; replace the throwaway Testnet deployer key
- [ ] Multisig/timelock for admin roles; documented key ceremony
- [ ] Fuzz/invariant testing for fee math, refunds and escrow transitions in the contracts (property-style tests for the TypeScript money helpers were added on 2026-12-04; the Rust suites cannot be run in the current environment)
- [x] Settlement worker on Testnet: automatic batch execution and reconciliation are implemented and tested against Postgres with a fake executor; a supervised local API worker executed window `4` on Testnet on 2026-11-22 with four `SUCCESS` transactions and no duplicate on a stable pass. The **hosted** deployment is still not migrated (0008) or redeployed, so this is not a hosted run.
- [ ] Code-splitting for the mobile bundle
- [x] Hosted API and Postgres (Vercel/Neon) with webhook and indexer catch-up via the Vercel cron plus a 15-minute GitHub Actions job
- [ ] Real-time worker host attached to the hosted database (Compose or Kubernetes), plus dashboards
- [ ] Contract storage TTL extension: implemented and tested in code (shared `ttl` policy, keep-alive entry points); resource-budget benchmarks and the redeploy remain
- [ ] Albedo/xBull wallet adapters with real-wallet evidence
- [ ] Incident drill with recorded timings (backup restore is automated)

## Later

- [ ] Wallet signing in mobile (WalletConnect or deep links) and extension
- [ ] Additional assets and path-payment support
- [ ] Multi-currency pricing via the oracle with staleness guarantees
- [ ] Merchant webhooks UI and delivery analytics (API retry/requeue exists)
- [ ] Localisation and accessibility audit
- [ ] Mainnet canary and staged merchant rollout

## Explicitly out of scope

- Custody of customer funds
- Fiat on/off-ramp
- Native mobile app stores (the PWA is the mobile client)
