# W-Pay V2 — Ultimate Gap Analysis

Date: 2026-12-04 (updated 2026-12-18 for G-02 and G-09)
Repository: `Win-Pay/W-Pay`
Audited commit: `1de479f` plus the working-tree changes listed at the end
Method: source inspection of every workspace, the 16 Soroban crates, Prisma
schema and migrations, API controllers, indexer, webhooks, SDK, frontends,
Docker/Kubernetes/Helm/monitoring, CI workflows and deployment records; local
build, typecheck, lint and test runs; a fresh PostgreSQL 16 + Redis 7 integration
run; an encrypted backup/restore drill; and read-only checks of Stellar Testnet
and the hosted API.

This document is an internal engineering review, **not** an independent audit.
Status keys:

- **IMPLEMENTED AND VERIFIED** — present in source and exercised by a command run
  for this audit, or by a recorded network check repeated today.
- **IMPLEMENTED BUT NOT VERIFIED** — present and covered by automated checks, but
  the production/deployed behaviour was not exercised (or cannot be from this
  environment).
- **BLOCKED BY EXTERNAL ACTION** — preparation exists; completion needs
  credentials, a signing ceremony, an auditor, or infrastructure the repository
  does not own.
- **NOT IMPLEMENTED** — no implementation exists.

Environment limits: no Rust toolchain (`cargo` absent), no `psql`/`pg_dump` on
the host (Docker PostgreSQL used instead), no hosted database or Vercel
credentials, no real browser wallet. These limits are the reason several items
stay unverified; they are not treated as passes.

## 1. Executive result

The repository is a complete Testnet-scoped Stellar/Soroban product. On this
checkout:

- 320 TypeScript tests pass and 2 skip across seven packages, with real
  PostgreSQL 16 and Redis 7.
- `pnpm typecheck` (23/23) and `pnpm lint` (15/15) pass.
- All 9 migrations apply to an empty database, the schema has no drift from the
  migrations, and an encrypted backup restores all 23 tables and 9 migrations.
- All 16 recorded Testnet contracts match their recorded WASM hashes on chain
  and their upload/create transactions are successful.
- The hosted API is reachable but is still an older build: `/v1/assets` and
  `/v1/admin/settlements/automation` return `404`.

**Verdict: NOT MAINNET-READY.** The remaining blockers are operational and
assurance-related, not missing payment features: hosted migration/redeploy,
contract source-vs-deployed proof, multisig ceremony, production backups,
persistent workers/alerting, and an independent audit.

## 2. Gap register

| ID | Gap | Severity | Evidence / affected files | Root cause | Fix and status | Verification | Owner action |
| --- | --- | --- | --- | --- | --- | --- | --- |
| G-01 | Hosted API/database run the pre-automation build; migrations `0008` and `0009` are not applied | Critical | `curl` on 2026-12-04: `/v1/assets` 404, `/v1/admin/settlements/automation` 404; `/v1/health` 200. README deployment table | Deployment happens outside this repository; no `DATABASE_URL`/`VERCEL_TOKEN` here | **BLOCKED BY EXTERNAL ACTION.** Migrations are additive and verified on a populated copy; fail-closed notes in README | 9/9 migrations apply locally; drift check clean | Supply Neon/Vercel credentials; back up, `prisma migrate deploy`, redeploy, re-check routes |
| G-02 | PaymentRouter, RefundManager and MerchantRegistry were rebuilt after deployment; deployed WASM must be proved equal to current source | Critical | `deployments/testnet-2026-12-18.json`; `deployments/testnet-2026-12-18-verification.json` | Contract change without a Rust build/redeploy in the earlier environment | **IMPLEMENTED AND VERIFIED (2026-12-18, Testnet).** All 16 contracts rebuilt with `rustc 1.100.1`/`wasm32v1-none` and redeployed into a new record; fail-closed verifier `--record ... --wasm-dir ...` passed 16/16; prior records preserved | Built = recorded = on-chain WASM hash for 16/16; upload/create txs `SUCCESS` | Update hosted `CONTRACT_*_ID` from the new record and redeploy the API to use it |
| G-03 | No multisig/hardware-key ceremony; settlement operator is a single hot key | Critical | `docs/KEY_MANAGEMENT.md`; `SOROBAN_SOURCE_SECRET`; `ADMIN_ADDRESSES` | Testnet used a throwaway deployer; ceremony needs people and hardware | **BLOCKED BY EXTERNAL ACTION.** Design, thresholds, roles and ceremony checklist exist | Source review only; no ceremony executed | Execute 2-of-3 ceremony, transfer roles, remove hot admin key |
| G-04 | No successful production backup | Critical | `.github/workflows/backup.yml`; issue #4; `docs/DISASTER_RECOVERY.md` | `production` environment lacks `DATABASE_URL` and `BACKUP_GPG_PASSPHRASE` | **BLOCKED BY EXTERNAL ACTION.** Local encrypted backup/restore drill passes | 2026-12-04: AES-256 backup, checksum, restore, 23 tables, 9 migrations match | Set production environment secrets; run `backup.yml`; verify restore |
| G-05 | No independent security audit | Critical | `docs/AUDIT.md` is explicitly internal; no auditor report | Audit not commissioned | **BLOCKED BY EXTERNAL ACTION.** Review package and findings register prepared in `docs/SECURITY_REVIEW.md` | Internal review only; must not be represented as an audit | Engage an independent Soroban/API auditor; track findings |
| G-06 | Persistent indexer/webhook workers and real alert delivery are absent in production | High | `vercel.json` cron; `.github/workflows` catch-up; `monitoring/` config | Vercel serverless cannot host resident workers; no worker host deployed | **NOT IMPLEMENTED** in production. Code and Compose/Helm/K8s definitions exist | Indexer suite 37/37; local config validation only | Deploy a worker host and verify restart, retry and alert delivery |
| G-07 | Soroban storage TTL is not extended | High | No `extend_ttl` in `packages/contracts/contracts/*` | Contracts assume persistent entries never expire | **IMPLEMENTED IN CODE.** Shared `ttl` module, write/read extension and permissionless keep-alive in all 16 crates | `cargo test` with ledger-sequence advancement in `wpay-common` and `merchant-registry` | Upgrade or redeploy the contracts, schedule the keep-alive job, add resource-budget benchmarks |
| G-08 | No contract fuzz/invariant suite | High | 153 `#[test]` attributes; no fuzz target | Rust toolchain unavailable; fuzzing not set up | **IMPLEMENTED BUT NOT VERIFIED** for unit tests; **NOT IMPLEMENTED** for fuzz | Rust suite not run today | Add proptest/fuzz targets and run in CI |
| G-09 | Escrow, subscription, refund and settlement lifecycle lack live Testnet evidence in current records | High | `deployments/testnet-2026-12-18-lifecycle-e2e.json`; `deployments/testnet-2026-12-18-api-confirmation.json`; `docs/TESTNET_VERIFICATION.md` | Only payment, invoice, auto-settlement and Freighter checkout had recorded txs | **IMPLEMENTED AND VERIFIED (2026-12-18, Testnet).** Recorded merchant reactivation event, invoice/checkout memo payments, net-cap partial/full/rejected refunds, escrow release/dispute/resolve, subscription subscribe/charge/cancel and settlement create/execute, plus local API memo-binding confirmation | All recorded txs `SUCCESS`; state, events and balance deltas checked; wrong-memo control rejected `400` | Re-run the lifecycle script when contracts or events change |
| G-10 | Real-wallet test is manual and not in CI | High | `deployments/freighter-e2e.json`; `tests/freighter` | Browser extension needs a real profile | **IMPLEMENTED BUT NOT VERIFIED** in CI/hosted | One manual Varial run recorded 2026-11-23 | Decide on a controlled runner with a funded test wallet |
| G-11 | No PITR, off-site backup replication or measured RTO/RPO | High | `docs/DISASTER_RECOVERY.md` | Provider-level configuration and storage not in repository | **NOT IMPLEMENTED**; targets documented | Local logical restore only | Enable Neon PITR, ship ciphertext off-site, measure restore |
| G-12 | Monitoring stack exists but no production alert delivery/RPC-outage drill was performed | High | `monitoring/`, `helm/`, `k8s/`; API `/v1/health/metrics` | No deployed Prometheus/Alertmanager target | **IMPLEMENTED BUT NOT VERIFIED** | Config exists; no alert received | Deploy monitoring, send a test alert, exercise RPC outage |
| G-13 | Wallet support is Freighter-only | Medium | `packages/hooks/src/index.ts` | Only the Freighter adapter is implemented | **NOT IMPLEMENTED** for Albedo/xBull | 9 hook tests cover Freighter only | Add adapters behind `FreighterLike` and test with real wallets |
| G-14 | QR-code payments were absent | Medium | Checkout had no QR; `docs/V2_GAP_ANALYSIS.md` marked ABSENT | No renderer in the checkout | **IMPLEMENTED AND VERIFIED (build).** `CheckoutQr` encodes `/?invoice=…`; `qrcode.react` added | `pnpm --filter @wpay/web build` passes; not scanned with a camera | Visual/device check in a browser |
| G-15 | SEP-0001 `stellar.toml` was absent | Medium | No `.well-known` file | Not implemented | **IMPLEMENTED AND VERIFIED.** `apps/web/public/.well-known/stellar.toml`, served `text/plain` | HTTP 200 + `text/plain; charset=utf-8` from `next start` | Deploy the web app for it to be public |
| G-16 | SEP-0007 pay URIs are absent | Low | Checkout uses HTTPS deep links | W-Pay payments are Soroban contract invocations, not classic payments; a SEP-7 `pay` URI cannot express the contract call safely | **NOT IMPLEMENTED — deliberate.** Documented rather than faked | — | None unless a classic-payment product is added |
| G-17 | SEP-0010/0024/0031/0038 anchor services are absent | Low | No SEP-10/24/31/38 endpoints | W-Pay is not an anchor and has no licensed fiat partner | **NOT IMPLEMENTED — out of product scope.** Not advertised anywhere | — | Partner with a licensed anchor if fiat rails are required |
| G-18 | Subscription spending limits/revocation are contract-level only | Medium | `packages/contracts/contracts/subscription-manager`; no limits UI | Product surface not built | **IMPLEMENTED BUT NOT VERIFIED** on chain; UI absent | Rust suite not run | Add API/UI policy controls, verify on Testnet |
| G-19 | Developer portal is only hosted Swagger | Low | `/v1/docs`; no portal app | Product surface not built | **NOT IMPLEMENTED** | Swagger config present | Build a portal with a sandbox and error catalogue |
| G-20 | Stale documentation counts (migrations, tests, settlement claim) | Medium | README, ROADMAP, `docs/AUDIT.md` | Claims drifted from code | **IMPLEMENTED AND VERIFIED.** README/ROADMAP/AUDIT reconciled; this audit re-checked them | 9 migrations, 320 tests, 16 contracts | Keep docs updated per release |
| G-21 | `migration_lock.toml` was missing | Medium | `packages/database/prisma/migrations/` | Omitted from the repository | **IMPLEMENTED AND VERIFIED** | `prisma migrate diff` reports no difference | — |
| G-22 | Deploy script silently skipped changed contracts | High | `scripts/deploy-testnet.cjs` | Checked instance existence, not WASM hash | **IMPLEMENTED AND VERIFIED (read-only path).** Hash compare + fail closed | Verifier path 16/16; deploy not executed | — |
| G-23 | `winpay.com` DNS is misconfigured | Low | README deployment notes | DNS outside repository | **BLOCKED BY EXTERNAL ACTION** | Not checked today | Fix DNS records |
| G-24 | Mobile bundle is not code-split | Low | `apps/mobile` | Single entry bundle | **NOT IMPLEMENTED** | Build passes | Split only if bundle size becomes a problem |
| G-25 | No load/performance evidence for API, indexer or webhooks | Medium | `loadtest/` | Expanded suite covers reads, merchant reads, writes, intent concurrency, logins, submit/confirm, webhook drain, rate limiting and settlement prepare/execute | **IMPLEMENTED AND MEASURED LOCALLY.** Local baseline on 2026-12-16 (commit `a974a4f`): smoke, rate-limit contract and settlement benchmark passed all thresholds; evidence in `docs/TESTING.md` | Loopback stub/sink/Postgres/Redis, not a staging soak; manual soak/stress workflow added (`.github/workflows/loadtest-soak.yml`) | Run the soak/stress workflow against staging |

## 3. What was closed in this iteration

| Item | Status | Evidence |
| --- | --- | --- |
| SEP-1 `stellar.toml` on the checkout origin, with correct `Content-Type` | IMPLEMENTED AND VERIFIED | File added; `next start` returned 200 `text/plain; charset=utf-8`; `next.config.mjs` header |
| QR code for an invoice checkout URL | IMPLEMENTED AND VERIFIED (build) | `CheckoutQr` in `apps/web/src/app/page.tsx`; `qrcode.react` dependency; production build passed. Camera scan not performed |
| Fresh migration/backup evidence | IMPLEMENTED AND VERIFIED | 9/9 migrations; encrypted backup + restore of 23 tables / 9 migrations on 2026-12-04 |
| Current test evidence | IMPLEMENTED AND VERIFIED | 320 passed, 2 skipped; typecheck 23/23; lint 15/15 |
| Contract record verification | IMPLEMENTED AND VERIFIED | `pnpm verify:testnet` → 16/16, latest ledger 6072821 |
| Fail-closed contract deployment | IMPLEMENTED AND VERIFIED (read-only) | `scripts/deploy-testnet.cjs`; hash path used by verifier |
| Source-matched Testnet redeploy (#58) | IMPLEMENTED AND VERIFIED (2026-12-18) | 16/16 rebuilt and redeployed in `deployments/testnet-2026-12-18.json`; verifier `--wasm-dir` passed 16/16 |
| Missing lifecycle Testnet evidence (#58) | IMPLEMENTED AND VERIFIED (2026-12-18) | `deployments/testnet-2026-12-18-lifecycle-e2e.json`; API memo confirmation in `deployments/testnet-2026-12-18-api-confirmation.json` |

## 4. Not implemented, and why

These items from the master prompt are **not** claimed:

- **Albedo/xBull adapters.** Both have distinct SDKs and require real-wallet
  testing. Adding untested adapters would create a false impression of support.
- **SEP-7 pay URIs.** W-Pay checkout is a Soroban contract invocation verified by
  contract event. A classic `web+stellar:pay` URI cannot carry that operation
  without changing the payment model; a URI that silently paid a G-address would
  bypass the contract and fee logic.
- **SEP-10/24/31/38.** These are anchor/deposit flows; W-Pay is not an anchor.
- **Contract storage TTL extension.** Cannot compile or test Rust here; changing
  deployed contracts without tooling or a redeploy plan is unsafe.
- **Contract fuzzing.** No Rust toolchain.
- **Resident workers, PITR, off-site storage, production alerting.** Require
  infrastructure and credentials outside the repository.
- **Independent audit.** Not performed; must not be claimed.
- **Mainnet deployment.** Prohibited without explicit human authorization and a
  completed audit; no Mainnet keys exist.

## 5. Test and verification evidence (2026-12-04)

| Check | Command | Result |
| --- | --- | --- |
| API tests, real PG16 + Redis 7 | `DATABASE_URL=… REDIS_URL=… pnpm --filter @wpay/api test` | 217/217 |
| Indexer | `pnpm --filter @wpay/indexer test` | 37/37 |
| Config | `pnpm --filter @wpay/config test` | 16/16 |
| SDK | `pnpm --filter @wpay/sdk test` | 17/17 |
| Hooks | `pnpm --filter @wpay/hooks test` | 9/9 |
| Shared | `pnpm --filter @wpay/shared test` | 10/10 |
| E2E | `pnpm --filter @wpay/e2e test` | 10 passed, 2 skipped |
| Database | `pnpm --filter @wpay/database test` | 4/4 |
| Typecheck | `pnpm typecheck` | 23/23 tasks |
| Lint | `pnpm lint` | 15/15 tasks |
| Migrations | `prisma migrate deploy` on empty PG16 | 9/9, 23 public tables |
| Drift | `prisma migrate diff --from-migrations` | “No difference detected” |
| Encrypted backup/restore | `db-backup.sh` + `db-restore-drill.sh` | 23 tables, 9 migrations match |
| Web build | `pnpm --filter @wpay/web build` | pass |
| SEP-1 serving | `curl -I http://127.0.0.1:3000/.well-known/stellar.toml` | 200, `text/plain` |
| Testnet contracts | `pnpm verify:testnet` | 16/16 |
| Hosted API liveness | `/v1/health`, `/v1/health/ready` | 200, 200 |
| Hosted new routes | `/v1/assets`, `/v1/admin/settlements/automation` | 404, 404 |

Not run: Rust contract suite, `cargo audit`, Playwright browser suite, real
Freighter run, production backup workflow, load tests. Absence of a run is not a
pass.

## 6. Files changed in this iteration

- `apps/web/src/app/page.tsx` — QR component for the invoice checkout URL.
- `apps/web/src/app/globals.css` — QR layout.
- `apps/web/next.config.mjs` — `text/plain` header for `stellar.toml`.
- `apps/web/public/.well-known/stellar.toml` — **new** SEP-1 file.
- `apps/web/package.json`, `pnpm-lock.yaml` — `qrcode.react`.
- `docs/ULTIMATE_GAP_ANALYSIS.md` — **new**, this document.
- `docs/MASTER_IMPLEMENTATION_PLAN.md` — **new**.
- `docs/SECURITY_REVIEW.md` — **new**.
- `docs/DEPLOYMENT_VERIFICATION.md` — **new**.
- `docs/INCIDENT_RESPONSE.md` — **new**.
- `docs/MAINNET_RELEASE_CHECKLIST.md` — **new**.
- `docs/DISASTER_RECOVERY.md`, `docs/PRODUCTION_READINESS.md`, `README.md`,
  `ROADMAP.md` — updated with 2026-12-04 evidence.

## 7. Release verdict

| Status | Meaning for W-Pay |
| --- | --- |
| Testnet-only product | Usable for supervised evaluation; hosted build is stale |
| Mainnet | **NOT READY** — see `docs/MAINNET_RELEASE_CHECKLIST.md` |
| Audit | Not performed; this document is internal |
| Funds | No real funds moved; no Mainnet keys exist |
