# Final engineering report

Date: 2026-11-12, updated 2026-11-22 after the automatic-settlement, indexer
replay, backup-verification, CI and contributor-readiness pass
Repository: `/workspaces/W-Pay`
Scope: gap closure against the engineering brief, run on the existing W-Pay
monorepo without rebuilding or replacing working modules.

This report is an acceptance record, not an audit opinion and not evidence of a
mainnet launch. Every result below was produced by a command or query in this
workspace; deployment identifiers live in [DEPLOYMENTS.md](../DEPLOYMENTS.md).

> **Later state (2026-11-13, residual-risk pass).** The API, Postgres and Redis
> are hosted on Vercel/Neon/Upstash; webhook delivery and indexing are caught
> up by the Vercel daily cron plus a 15-minute GitHub Actions job
> (`.github/workflows/maintenance.yml`); per-account login lockout and nonce
> CSP are deployed; and refund approval can be signed after linkage via
> `POST /v1/refunds/:id/approve-transaction`. Statements below that say the
> backend is not hosted, or that an unlinked refund always returns `409`,
> describe the earlier snapshot.
>
> **Latest state (2026-11-22).** Section 8 supersedes earlier test counts,
> coverage, settlement-worker, indexer-replay and backup statements. Section 8.1
> records the real isolated Testnet invoice and automatic settlement run, and
> section 9 is the final PASS/PARTIAL/FAIL/BLOCKED table with readiness
> percentages. The new migration and API code remain local only; the hosted
> deployment has not been migrated or redeployed.

## 1. What changed

| Area | Change |
| --- | --- |
| Testnet deployment | Deployed the four contracts missing from the earlier 12 and verified all 16 ids, upload/create transactions and WASM hashes; replaced the draft deployment table with records generated from `deployments/testnet.json` |
| On-chain confirmation | API confirmation requires a `SUCCESS` result for the expected contract call and amount; bogus hashes and mismatched amounts leave the invoice `OPEN` |
| Indexer | Event ingestion, checkpoints, payment/refund/escrow/settlement projections documented in [INDEXER.md](INDEXER.md); idempotent upserts; durable `IndexerFailure` dead letters with automatic retry and admin visibility; transaction hash and contract ids persisted |
| Postgres integration tests | Real Postgres suites for auth, merchants, invoices, payments, webhooks and on-chain write paths, using transactions and cleanup |
| Coverage | API coverage **89.4% statements**, with money paths at 90.03% (payments), 91.95% (invoices), 91.49% (operations), 91.97% (platform settlements), 90.76% (auth) |
| Rate limiting | Redis-backed store used when `REDIS_URL` is set; per-process fallback logs a warning |
| Wallet challenges | Single-use, expiring challenges persisted in the `WalletNonce` table instead of process memory |
| Webhooks | SSRF guard at registration and delivery; signature and timestamp checks; retry, dead-letter (`FAILED`) and requeue covered by integration tests |
| Refund linkage | Approval records the decision without fabricating a transaction; once the indexer links the contract-assigned refund id, `POST /v1/refunds/:id/approve-transaction` returns the settlement-wallet approval transaction (`409 REFUND_NOT_LINKED` before the link exists) |
| k6 | `loadtest/wpay.k6.js` with read and login scenarios, thresholds and a seed script; wired into CI |
| Backups | `scripts/db-backup.sh` (optional GPG encryption), `scripts/db-restore-drill.sh` (decrypts `.gpg`, checks new tables, reports wall time), and `.github/workflows/backup.yml` (daily dump, manifest, restore verification, 30-day artifact) |
| Images and supply chain | Docker bases pinned by digest, image build copies pnpm app-level `node_modules`, cosign keyless signing plus provenance/SBOM, digest-pinned CI services |
| Dependencies | zod upgraded to 4; transitive overrides moved to `pnpm-workspace.yaml`; production audit clean |
| Documentation | README, ROADMAP, DEPLOYMENTS, SECURITY, THREAT_MODEL, AUDIT, TESTING, DEPLOYMENT, DISASTER_RECOVERY, INDEXER and the engineering report reconciled with code and recorded results |
| Frontend integration (2026-11-13) | All three Next apps use the shared refresh-aware session client, render a visible config error without `NEXT_PUBLIC_API_URL`, and never show payment success before backend verification; merchant onboarding, admin intent signing, webhooks, API keys and settlement batches are wired to the real API |
| Auth hardening (2026-11-13) | Refresh token moved to an `HttpOnly`, `Secure`, `/v1/auth`-scoped cookie with CSRF header on refresh/logout; opaque tokens hashed, rotated and family-revoked on reuse; SEP-53 single-use challenges; unlisted-origin rejection |
| Production config fail-closed | Production boot refuses placeholder JWT secret, non-HTTPS or placeholder public URLs, and missing `REDIS_URL`; cookie SameSite/domain and `trust proxy` are configurable |
| Webhook delivery atomic claim | Timestamp-conditional claim prevents two workers from delivering the same attempt |
| Merchant fee enforcement | Non-staff merchant creation must match the authenticated wallet and is locked to the 250 bps platform rate |
| Invoice memo binding | Invoice confirmation verifies the contract invocation memo against the invoice number |
| Production deployment assets | `docker-compose.prod.yml` (Postgres, Redis, one-shot migrations, API, indexer, Caddy TLS), `.env.production.example`, `infra/caddy/Caddyfile`, per-app `.env.example` and `vercel.json`; nothing was deployed |

## 2. Verification results

The rows below are the 2026-11-12/13 checkpoint. Current counts and the new
checks are in section 8.

| Check | Command | Result |
| --- | --- | --- |
| Contract tests | `pnpm contracts:test` | 140 passed, 0 failed (18 suites, including 2 resource benchmarks) |
| Contract build | `pnpm contracts:build` | 16/16 WASM artifacts; hashes match the deployed Testnet contracts |
| Testnet deployment | `node scripts/deploy-testnet.cjs` | 16 contracts; upload and create transactions `SUCCESS` |
| Testnet payment | `node scripts/e2e-testnet.cjs` | payment 1 `Settled`; balances and event verified |
| API confirmation | local API + Testnet | invoice `PAID`, payment `SETTLED`, `contractPaymentId=1`; bogus hash and mismatched amount rejected |
| Typecheck | `pnpm typecheck` | 22/22 tasks |
| Build | `pnpm build` | API, indexer, three Next apps, mobile and extension build |
| TypeScript tests | `pnpm test` | 209 passed, 2 skipped (api 145, indexer 27, sdk 13, shared 10, e2e 10, database 4) |
| API coverage | `pnpm --filter @wpay/api test:coverage` | 89.4% statements |
| Postgres integration | `pnpm --filter @wpay/api test` with `DATABASE_URL` | real Postgres suites pass, including rollback/cleanup |
| Lint | `pnpm lint` | 15/15 tasks, 0 errors, 0 warnings |
| Dependency audit | `pnpm audit --prod --audit-level=high` | no known production vulnerabilities |
| Secrets | Gitleaks | no leaks in tracked history |
| Backup drill | `scripts/db-restore-drill.sh` | source and restored row counts match; encrypted backup round-trip passed; local restore ~1s |
| Browser checkout | `pnpm test:browser` | 5 passed with mocked Freighter + mocked API |
| Docker | API image build + health smoke | `/v1/health` returns `database: "up"` as non-root |
| Kubernetes/Helm | kubeconform, `helm lint`, `helm template` | 10 manifests and 8 rendered resources valid |
| Monitoring | promtool, amtool | Prometheus and Alertmanager configs valid |
| Compose | `docker compose config` | valid with required secrets supplied |

Full tables and per-package counts are in [TESTING.md](TESTING.md) and the
verification section of the [README](../README.md).

## 3. Contract deployment record

All 16 contracts are deployed on Stellar Testnet under a throwaway
friendbot-funded deployer key, deployed 2026-11-12T20:08:25Z. Each contract id,
upload transaction, create transaction and SHA-256 WASM hash is listed in
[DEPLOYMENTS.md](../DEPLOYMENTS.md). The record was generated from
`deployments/testnet.json`; no identifier in it was hand-written.

This is Testnet only. There is no mainnet deployment, no real funds and no
multisig key ceremony.

## 4. Security findings

Fixed during gap closure:

- Webhook SSRF: DNS resolution plus private/reserved IPv4/IPv6 (including
  mapped/embedded forms), local hostnames and credentials blocked; redirects
  refused; enforced at registration and delivery.
- Rate limiting across replicas: Redis store when configured.
- Wallet challenge replay: database-backed single-use records.
- Refund execution: no on-chain submission until the indexed refund is linked.
- Payment confirmation: settled only on a verified network result, with
  settlement/amount checks.
- Indexer failures: durable dead letters, automatic retry, health/metrics and
  admin endpoints; no silent projection loss.
- Production CORS allowlist and a readiness probe that checks Postgres and
  Soroban RPC.
- Settlement batches: operator-driven, duplicate-safe, 20-entry cap after a
  50-entry execute exceeded the local Soroban budget.
- Merchant fee evasion and owner spoofing: self-service creation is owner-bound
  and the fee is platform-controlled; `PATCH` cannot change it.
- Refresh-token theft: rotation plus family revocation; replay returns `401`.
- Invoice payment verification: memo is bound to the invoice number. The
  historical Testnet confirmation used an `e2e-invoice` memo and no longer
  passes invoice-level verification; it remains valid settlement evidence.
- Frontend fail-closed configuration: no localhost fallback in production
  builds.

Open and documented in [AUDIT.md](AUDIT.md):

- Centralized admin key (fee cap, pause, upgrade proposals); the Testnet
  deployer must not be reused.
- No independent audit or formal verification of contracts holding funds.
- Access and CSRF tokens are memory-only; the rotating refresh token is an
  `HttpOnly`, `Secure` cookie with CSRF headers on refresh/logout. Cross-site
  refresh depends on browser third-party-cookie policy, so a first-party cookie
  domain is preferred. The extension
  requests only the configured API origin at lookup time. Production Next builds
  send CSP and standard security headers.
- Real Freighter extension interaction is not covered by CI. The browser suite
  has nine Playwright tests (checkout, merchant dashboard, admin dashboard)
  using a mocked provider and mocked API; a real Varial 5.53.0 checkout was run
  manually on 2026-11-23 (tx `c21ae165…0092`), documented in section 10.
- Container hardening not exercised beyond build and health smoke test.
- `cargo audit` reports RUSTSEC-2026-0387 in transitive `crypto-bigint` 0.5.5
  (via `soroban-env-host` 29.0.1). The patched 0.7.x line is incompatible with
  the current SDK; CI ignores it explicitly and it is re-checked on SDK bumps.

The internal review in `AUDIT.md` is **not** an external audit, and none has
occurred.

## 5. Infrastructure and CI/CD

- CI runs typecheck, tests, lint, contract tests/build, `cargo audit`, a
  Playwright checkout job, `pnpm audit`, and a k6 load-test job against a
  seeded API.
- Backup workflow dumps production data daily, records row counts, verifies the
  dump by restoring it, and runs the restore drill against a fresh database.
- Deploy workflow builds multi-arch images with provenance/SBOM, signs digests
  with cosign keyless OIDC, verifies signatures, then runs Helm from a protected
  environment.
- Docker Compose, Kubernetes manifests, Helm chart, Prometheus/Alertmanager and
  Argo CD manifests are present and validate locally.
- Remote `CI` and `Security` runs succeeded on commit `3b197b0` (2026-11-12):
  Soroban contracts, TypeScript workspace, Rust dependency audit, browser wallet
  flow, indexer/API container builds, k6 load test, CodeQL, Trivy and Gitleaks.
  Dependency review is PR-only and image signing runs only in the deploy
  workflow, which was not executed. Cluster apply and alert delivery were not
  exercised.
- The backend was not hosted at the time of this snapshot; it is now live on
  Vercel/Neon/Upstash (see the later-state note above), with webhook and
  indexer catch-up on two schedulers rather than resident workers.

## 6. Remaining blockers

1. Independent smart-contract audit before any mainnet use.
2. Multisig/hardware key ceremony and a timelock for admin powers.
3. Real-time worker host attached to the hosted database (the API, Postgres and
   Redis are hosted; the indexer/webhook catch-up runs on schedulers); PITR and
   scheduled off-site upload of encrypted backups.
4. Real-extension Playwright tests covering Freighter rejection/approval.
5. Live Testnet settlement execution and reconciliation proof. Automatic
   prepare/execute orchestration and reconciliation are implemented, tested
   against Postgres with a fake executor, and were later exercised on Testnet
   through a supervised local API (section 8.1). The hosted database still lacks
   migration `0008` and the hosted API is not redeployed.
6. Cluster deployment, alert delivery, image signing, and measured production
   RTO/RPO (only logical restore time is measured). Remote `CI` and `Security`
   are green.

Until items 1-3 are complete, W-Pay is a verified Testnet prototype, not a
production payment gateway.

## 7. Update — 2026-11-20 review pass

This pass changed code and documentation without changing contract sources,
contract ids or deployed WASM. Results below were produced locally in this
workspace; no CI run or deployment was performed for these uncommitted changes.

Fixed:

- Unscoped API keys could widen beyond their owner. Non-staff keys now require a
  `merchantId`; access checks require a scoped key to match the merchant.
- Cross-merchant IDOR in subscription listing, notifications list/mark-read and
  treasury overview. Query filters now compose with ownership instead of
  replacing it.
- Merchant settlement changes bypassed the contract for registry-linked
  merchants. `PATCH /merchants/:id` now rejects settlement changes for linked
  merchants; `POST /merchants/:id/settlement-intent` builds the on-chain update.
  Registry-linked status changes return intents and are no longer written
  optimistically; reactivation uses `merchant_registry.reactivate`.
- The SDK sent `{ query }` as the JSON body of `GET /v1/analytics/overview`,
  which browsers reject ("Request with GET/HEAD method cannot have body") and
  which broke dashboard analytics. The query now goes in the options argument,
  with a regression test.
- The mobile app silently pointed a non-local deployment at localhost. It now
  requires `VITE_API_URL` and renders a configuration error otherwise.
- Freighter signing did not check the wallet network. Checkout and the shared
  signer now refuse to sign when the wallet reports a different network.
- Indexer retries could regress terminal projections (refunds, invoices,
  escrows, subscriptions, settlements, merchant status). Projections are now
  guarded by source state and monotonic where cumulative.
- Health reported static contract flags and had no Redis/indexer visibility.
  `/v1/health` now probes Redis and reports checkpoint lag and unresolved
  failures; `/v1/health/ready` includes Redis but never gates on indexer lag.

Verified locally:

- `pnpm typecheck`: 23/23 tasks.
- `pnpm lint`: 15/15 tasks, 0 errors.
- `pnpm build`: 15/15 tasks.
- `pnpm test`: 239 passed, 2 skipped (api 167, indexer 30, sdk 14, hooks 4,
  shared 10, e2e 10, database 4) against Postgres.
- `pnpm test:browser`: 9 passed (checkout 5, merchant 2, admin 2), mocked
  Freighter and API.
- API coverage: 88.8% statements, 72.73% branches, 92.02% functions.
- `pnpm audit --prod --audit-level=high`: no known production vulnerabilities
  (unchanged from the previous run).

Still open or BLOCKED:

- WASM hash re-verification was not run in this environment (`cargo` is not
  installed); contract sources are unchanged, but rebuild-and-compare is left to
  CI.
- No independent audit, no mainnet, no real-extension hosted payment, no live
  batched settlement execution.
- New documentation: [SETTLEMENT.md](SETTLEMENT.md) and
  [TESTNET_VERIFICATION.md](TESTNET_VERIFICATION.md).

## 8. Update — 2026-11-22 gap-closing pass

This pass adds functionality and tests on top of the checkout above. It did not
change contract sources, contract ids or deployed WASM. All results below were
produced locally; no CI run, migration or deployment of the new code was
performed.

Implemented:

- **Automatic settlement and reconciliation.** `SETTLEMENT_AUTOMATION=off|
  prepare|execute`, hold period, capped batch size, atomic payment claims,
  refund-aware amounts, resumable on-chain execution, exponential backoff,
  in-app alerts, admin retry and a reconciliation report. Routes:
  `POST /v1/admin/settlements/run`, `GET .../automation`, `GET
  .../reconciliation`, `POST .../:id/retry`. Migration
  `0008_settlement_automation`.
- **Indexer replay and consistency.** `Indexer.resetCheckpoint`, bounded
  `Indexer.replay`, `Indexer.consistency`; admin replay endpoint (ADMIN,
  audit-logged) and consistency endpoint (OPERATOR). Replay is idempotent and
  bounded by `maxPages`; the report checks checkpoints, staleness, dead letters,
  unknown event kinds, settled payments without a contract link, paid invoices
  without a payment, and executed windows without a transaction.
- **Backups.** Conditional archive TOC validation (`pg_restore --list` when
  available; the workflow verify job has it, the local run did not), SHA-256
  sidecars, AES-256 passphrase or GPG public-key encryption, safe retention
  pruning, full public-table and applied-migration restore comparison, workflow
  preflight/metadata/checksum/decryption steps.
- **CI and security gates.** `cargo clippy -D warnings`, ignored Soroban
  resource benchmark, `prisma validate`, shell syntax, Compose validation,
  production dependency audit on push/schedule, and backup workflow timeouts.
- **Settlement executor tests.** Twelve parser/executor tests cover open,
  partial resume without duplicate entries, close/execute, transaction budget,
  terminal windows, token/payee/amount mismatches, cancellation, undecodable
  state and a failed submission classified as retryable.
- **Contributor readiness.** Bug/feature/contributor-task issue templates, pull
  request template, and a scoped backlog in
  [CONTRIBUTOR_ISSUES.md](CONTRIBUTOR_ISSUES.md). No remote issues were created.

Verified locally:

- `pnpm build`: 15/15 tasks.
- `pnpm typecheck`: 23/23 tasks.
- `pnpm lint`: 15/15 tasks, 0 errors, 0 warnings.
- `pnpm test` with Postgres: 263 passed, 2 skipped (api 190, indexer 31, sdk 14,
  hooks 4, shared 10, e2e 10 + 2 skipped, database 4).
- API coverage: 88.25% statements, 71.87% branches, 91.36% functions; the
  settlement executor is 90.42% statements, including resume, budget, mismatch,
  cancellation and failed-transaction paths. The live submission path was later
  exercised on Testnet (section 8.1).
- `pnpm test:browser`: 9 passed on 2026-11-22 (Playwright 1.65, cached Chromium;
  checkout 5, merchant 2, admin 2) with mocked Freighter and API.
- API and indexer Docker images build and boot; `/v1/health` and indexer
  `/health` return 200.
- Backup: encrypted AES-256 round-trip, checksum verification, all 21 public
  tables plus `_prisma_migrations`, and all 8 applied migrations matched; the
  ciphertext SHA-256 was
  `c30370a3726d98d260fb91a1125a3e2197256383ccd59b9b2a4928c8f9ce5eda`.
  Retention pruning removed only WPay artifacts. Archive TOC validation is
  configured but was skipped locally because `pg_restore` is not installed; the
  backup workflow has not run.
- Rust on rustc 1.100.0: `cargo fmt --check`, `cargo clippy --all-targets -- -D
  warnings`, `cargo test` (140 passed, including both resource benchmarks) and
  the 16-contract WASM build all pass.
- Workflow YAML parses; `bash -n scripts/*.sh` passes.
- GitHub Actions on `89aa100` (2026-11-22): CI run 45074675192 and Security run
  45074675203 both succeeded; all 11 check runs completed and none was skipped.
  Dependency review is PR-only and will run on the next pull request.

Not verified / BLOCKED:

- The hosted Neon database still has 7 migrations, and the hosted API predates
  this code. Migration 0008 and a redeploy are required before using the routes;
  `GET /v1/admin/settlements/automation` still returns `404`.
- The GitHub `production` environment has no `DATABASE_URL` or
  `BACKUP_GPG_PASSPHRASE`. The last scheduled backup run (45008774752) failed at
  preflight, so no production backup exists. A local drill is not production
  evidence.
- No external audit, multisig, hardware-wallet custody or real-extension
  browser payment.

### 8.1 Real Testnet invoice, settlement and automation run (2026-11-22)

This pass deployed an isolated five-contract suite, paid a real invoice and ran
both manual and automatic settlement. It did not modify the original 16-contract
records.

- Five contracts deployed with matching local WASM hashes: payment router,
  invoice manager, settlement manager, merchant registry and fee manager.
- Invoice `2` (`5,000,000` stroops, 250 bps fee) was created in tx
  `e1df6666…e867` (ledger `5871815`) and paid in tx `22f24058…37dd` (ledger
  `5871816`). Events `invoice`, `payment` and `paid` were verified; payer,
  treasury and merchant balance deltas were exact.
- Settlement window `1` executed (`99ef0d30…4134`), window `2` rejected an
  underfunded execution (`Error(Contract, #7)`), then executed after funding and
  rejected a duplicate execution (`Error(Contract, #8)`).
- Negative cases rejected: duplicate payment (`#8`), non-owner creation (`#3`),
  unsupported token (`Storage MissingValue`) and expired invoice (`#9`). Wrong
  amount, wrong reference and invalid hash are not contract inputs; they are
  marked not applicable rather than claimed.
- The live events were replayed into a scratch Postgres database and processed by
  the real API indexer and settlement worker in `execute` mode. Window `4`
  executed with four `SUCCESS` transactions
  (`864391c9…130f`, `0a59385d…164f`, `4cc8c9e2…2914`, `921f5836…4319`, ledgers
  5871864–5871867), one payee and total `4,875,000`. Checkpoints advanced, four
  expected dead letters were reviewed and resolved through the operator endpoint,
  and a stable pass fetched/inserted/failed `0/0/0` with no duplicate payment or
  batch.
- Evidence: [TESTNET_VERIFICATION.md](TESTNET_VERIFICATION.md),
  `deployments/testnet-invoice-deployments.json`,
  `deployments/testnet-invoice-e2e.json` and
  `deployments/testnet-invoice-automation.json`.

This is not a real Freighter run: the transactions were signed by generated
keypairs through the SDK. It is also not the hosted deployment; the API/indexer
ran locally against a scratch database.

## 9. Final acceptance against the brief

Statuses are deliberately conservative. "PASS" means the item was implemented
and verified with the evidence named; "PARTIAL" means core evidence exists but a
required part is missing; "BLOCKED" means it could not be completed in this
workspace (credentials, permissions, an external party or hardware).

| Item | Status | Evidence / remaining gap |
| --- | --- | --- |
| Production backup | **BLOCKED** | Workflow is hardened (mandatory encryption, checksum, TOC verify, row/migration manifests, failure issue). Local AES-256 drill passed on 2026-11-22 (21 tables, 8 migrations). No production backup exists: `production` has no `DATABASE_URL`/`BACKUP_GPG_PASSPHRASE`; run 45008774752 failed at preflight |
| Migration `0008_settlement_automation` | **PARTIAL** | Locally applied through Prisma on PostgreSQL 16; data preservation, FK, nullability, unique index and `migrate diff` clean; additive/Neon-compatible. Hosted Neon remains at 7 migrations; command documented; no credentials in this workspace |
| Real Testnet invoice payment | **PASS (Testnet)** | On-chain invoice `2` payment (`22f24058…37dd`) with generated keypairs, plus a real Varial 5.53.0 checkout on 2026-11-23 (`c21ae165…0092`, ledger `5881013`, invoice `PAID`, payment `SETTLED`) |
| Automatic Testnet settlement | **PASS (Testnet, supervised)** | Real API worker claimed payment, created/executed window `4`, four `SUCCESS` transactions, no duplicate on stable pass; dead letters resolved. Not deployed to the hosted API |
| Indexer/backend reliability | **PARTIAL** | Durable checkpoints/cursors, live catch-up, replay, dead-letter review, duplicate protection and stable second pass verified. No multi-hour outage test, no resident worker, no RPC failover; hosted indexer is a periodic maintenance call |
| Admin/contract security | **PARTIAL** | RBAC, roles, pause, treasury timelock, upgrade delay, audit logging, rate limits and replay protection implemented and tested. Multisig, hardware wallet, external timelock and independent audit are **not** configured/verified; UpgradeManager only self-upgrades |
| Production deployment | **PARTIAL** | API `/v1/health` and `/v1/health/ready` 200 with DB/Soroban up and 16/16 contracts; three frontends 200. Hosted API is stale (`/v1/admin/settlements/automation` 404), migration 0008 absent, `winpay.com` DNS still wrong |
| GitHub governance | **BLOCKED** | CI/Security green on `89aa100` (CI 45074675192, Security 45074675203); workflows/templates exist; issues [#1](https://github.com/Win-Pay/W-Pay/issues/1), [#2](https://github.com/Win-Pay/W-Pay/issues/2) and [#3](https://github.com/Win-Pay/W-Pay/issues/3) filed. Branch protection and environment secret names return `403` with the current token; `production` has no protection rules. Owner runbook: [GITHUB_GOVERNANCE.md](GITHUB_GOVERNANCE.md) |
| Contributor readiness | **PARTIAL** | Issue/PR templates, contribution docs, a scoped backlog and three genuine remote issues now exist; tests and CI are strong. Branch protection/secrets and signed-commit enforcement remain blocked with the current token |
| Independent audit | **BLOCKED** | An audit hand-off package is prepared in [AUDIT.md](AUDIT.md#independent-soroban-audit-package): scope, privileged entry points, trust assumptions, tests, risks and remediation backlog. No auditor has been engaged and no report exists |

### Readiness percentages

These are judgement estimates for the remaining work, not measured pass rates.
Updated estimates after the real Freighter run are in section 10.

| Dimension | Estimate | Reasoning |
| --- | --- | --- |
| Drips Wave automated review readiness | **80%** | Green CI/Security, 140 Rust tests, 263 TypeScript tests, 9 browser tests, coverage, dependency audit and documented evidence. Gaps: uncommitted pass not yet pushed, hosted code/migration stale, production backup blocked, one transitive Rust advisory |
| Human review readiness | **65%** | Architecture, threat model, audit package, Testnet transaction evidence and honest limitations are documented. Gaps: no independent audit, no multisig/hardware ceremony, no real Freighter proof, no production backup, hosted deployment mismatch |
| Production deployment readiness | **35%** | Only Testnet, single-key admin, unaudited contracts, stale hosted API/migration, no production backup/PITR, no real-wallet E2E, scheduler-based indexer/webhooks. The verified core payment/settlement flow is real, but the production prerequisites are not met |

## 10. Update — 2026-11-23 metrics and Freighter-harness pass

This pass added the remaining code-side work for Issues #1 and #3. Contract
sources, contract ids, deployed WASM and migrations were not changed. Results
were produced locally in this workspace with an isolated PostgreSQL 16
container; nothing was deployed.

### Implemented

- **Settlement automation metrics (Issue #3).** `apps/api/src/metrics.ts` adds
  `wpay_settlement_eligible_payments`, pending windows by bounded `status`,
  oldest-pending age, run outcomes, retries grouped by six bounded reasons, last
  success timestamp, an execution-duration summary, reconciliation checks, the
  configured mode/worker state, and API-side indexer health. Existing payment,
  invoice, refund, merchant and contract gauges are preserved; the indexer's own
  metrics are untouched and the API-side names use the `wpay_api_` prefix.
  Values come from Postgres at scrape time, so they survive serverless cold
  starts. Wallet addresses, merchant names, memos, hashes and raw errors never
  become labels or values.
- **Real Freighter checkout harness (Issue #1).** `tests/freighter/checkout.spec.ts`
  drives the real extension in Chromium, creates and Friendbot-funds a fresh
  wallet, covers wrong-network refusal, signature rejection, an unconfirmed hash,
  an expired invoice and a successful payment, then verifies the invoice is
  `PAID`, the payment is `SETTLED`, the fee split, merchant balance delta, RPC
  ledger and duplicate protection. `scripts/seed-freighter-e2e.mjs` seeds the
  disposable invoices and `.github/workflows/freighter-e2e.yml` runs the whole
  setup on `workflow_dispatch` with the official extension download and
  sanitized evidence assertions. No wallet secret exists in CI.
- **Dependency and wallet plumbing.** The checkout and dashboards now use the
  official `@stellar/freighter-api` when no legacy injected provider exists;
  `connectFreighter` opens access once and the checkout reuses that provider, so
  real extension users are no longer treated as having no wallet. BigInt values
  returned by `POST /v1/transactions/submit` are serialized for JSON.
- **Monitoring and alerts.** `monitoring/alerts.yml` adds backlog, backoff and
  reconciliation alerts; `monitoring/grafana-dashboard.json` adds backlog, age,
  completion, retry-reason and p95-duration panels; SETTLEMENT and DEPLOYMENT
  document the exact series and scrape path.
- Removed two stray local artifacts (`tmp-probe.mjs`, `package-lock.json`) so the
  pnpm-only repository has no ad-hoc probe script or competing lockfile.

### Verified locally

| Check | Result |
| --- | --- |
| `pnpm build` | 15/15 tasks |
| `pnpm typecheck` | 23/23 tasks |
| `pnpm lint` | 15/15 tasks, 0 errors, 0 warnings |
| `pnpm test` (Postgres 16) | 278 passed, 2 skipped (api 201, indexer 31, sdk 14, hooks 8, shared 10, e2e 10, database 4) |
| Metrics unit tests | 9 passed (`apps/api/src/metrics.test.ts`) |
| Metrics integration | Postgres suite asserts exact series, success count >= 1, all bounded reasons and no addresses; the HTTP endpoint returns 200 with all series |
| `pnpm test:browser` | 9 passed (checkout 5, merchant 2, admin 2); the first run hit a stale Next dev cache after a production build, and passed after clearing `.next` |
| Real Freighter checkout | 5/5 passed in headed Chromium under Xvfb with Varial 5.53.0; payment tx `c21ae165…0092`, ledger `5881013`, invoice `PAID`, payment `SETTLED`, merchant balance exact |
| Workflow/config validation | Python YAML parse of the new and changed workflows/alerts, JSON parse of the dashboard, `bash -n` on every script |
| Prisma | `prisma generate` and all eight migrations applied to an isolated PostgreSQL 16 |
| Rust | **NOT RUN** in this workspace (`cargo` is not installed); contract sources are unchanged from the recorded 140-test/16-WASM run |

### Status after this pass

| Requirement | Status | Evidence / remaining gap |
| --- | --- | --- |
| Issue #1 — real Freighter E2E | **PASS (Testnet, local)** | Real Varial 5.53.0 extension run on 2026-11-23: tx `c21ae165…0092`, ledger `5881013`, invoice `PAID`, payment `SETTLED`; evidence `deployments/freighter-e2e.json` |
| Issue #2 — migration 0008 + hosted API | **BLOCKED** | Migration applied and validated locally; hosted Neon has no credentials in this workspace and the hosted API still returns 404 |
| Issue #3 — settlement metrics | **PASS (local)** | Implemented, unit + integration tested, served at `/v1/health/metrics`, documented and alerted; hosted deployment is still stale |
| Production backup and restore | **PARTIAL** | `production` still has no `DATABASE_URL`/`BACKUP_GPG_PASSPHRASE`, so no production dump exists. The URL bug and missing verify-job environment are fixed; local encrypted drill passes with checksum, TOC, 21 tables and 8 migrations |
| Soroban contract security | **PARTIAL** | Unchanged, tested suite and audit hand-off package; no independent audit |
| Automatic Testnet settlement | **PASS (Testnet, supervised)** | Recorded window 4 execution; not hosted |
| Indexer reliability | **PARTIAL** | Catch-up, replay and dead letters verified; no resident worker or outage test |
| Backend/API deployment | **PARTIAL** | Hosted health is green but predates this code; no redeploy performed |
| Frontend/Vercel deployment | **PARTIAL** | Hosted apps verified previously; the new Freighter SDK path is built locally but not redeployed |
| GitHub governance | **BLOCKED** | Branch protection/environment secrets still unavailable to the current token |
| Contributor readiness | **PARTIAL** | Templates, backlog and genuine issues exist; the new workflow and metrics raise readiness |
| Independent security audit | **BLOCKED** | Not commissioned; the internal review is not an audit |

### Real Freighter checkout evidence (2026-11-23)

The official Varial 5.53.0 extension was loaded into a throwaway Chromium
profile. A fresh wallet was created in-extension, funded by Friendbot, switched
to Testnet and used to pay `INV-FREIGHTER-20261123-37D04E` (`10,000,000`
stroops). The API verified the PaymentRouter invocation and event; the invoice
became `PAID` and the payment `SETTLED` in Postgres with the payer and ledger
matching. Wrong-network, rejected-signature, bogus-hash, expired-invoice and
duplicate-payment cases all behaved as required.

| Field | Value |
| --- | --- |
| Wallet | `GAIVD3XLXD5ZK2E4YPO6I24DOFBUP6CGVAON77MYMTYGC67OKRZVKNPJ` |
| Transaction | `c21ae1659d6f90ba363c8866bf34ad969a1f97b2bf40897f370ed46504740092` |
| Ledger | `5881013` (`SUCCESS`) |
| Fee / net | `250,000` / `9,750,000` stroops |
| Evidence | `deployments/freighter-e2e.json` (no secret material) |

The GitHub workflow could not be dispatched with the available token (`403`),
so this is a manual local run, not a CI or hosted payment.

### CI evidence

- CI run [45150999953](https://github.com/Win-Pay/W-Pay/actions/runs/45150999953)
  and Security run [45150999993](https://github.com/Win-Pay/W-Pay/actions/runs/45150999993)
  succeeded on `945d696` (2026-11-23). Security includes Gitleaks, CodeQL,
  the production dependency audit and Trivy.
- The manual Freighter workflow is not triggered by pushes. After the
  duplicate-`env` fix, no workflow-file failure is produced. Dispatch with the
  current token returns `403`, so the real extension run was performed locally
  instead and is recorded above.
- The pass was pushed as `9bd4e83` (feature commit) and `945d696` (workflow
  fixes).

### Readiness estimates (updated)

| Dimension | Estimate | Reasoning |
| --- | --- | --- |
| Drips Wave automated review readiness | **86%** | CI and Security green, build/typecheck/lint/tests/browser green locally, bounded metrics with tests, and a real Freighter checkout with on-chain evidence. Gaps: hosted code stale, production backup blocked, one transitive Rust advisory |
| Human review readiness | **74%** | Real-extension proof, Testnet settlement evidence, architecture, threat model and audit hand-off are documented. Gaps: no independent audit, no multisig ceremony, no production backup, hosted deployment mismatch |
| Production deployment readiness | **37%** | Real-wallet checkout and metrics reduce operational risk, but hosted migration/API, backups, audit, key custody and environment protection remain outstanding |

Contract deployment and audit statements above are unchanged from sections 3
and 8. This pass added one new on-chain evidence item: the real Varial checkout
recorded in section 10.

## 11. Update — 2026-11-23 backup URL fix and restore drill

Issue #4 exposed two backup defects. `restore-drill` passed Prisma's
`?schema=public` directly to `pg_dump`, which failed with `invalid URI query
parameter: "schema"`; and `verify-backup` referenced
`BACKUP_GPG_PASSPHRASE` without declaring the `production` environment, so it
could never read that secret. Both are fixed.

- `scripts/lib/postgres-url.mjs` keeps only libpq query parameters, preserves
  percent-encoded credentials and TLS settings, and rejects malformed or
  non-PostgreSQL URLs without echoing them. `scripts/pg-url.mjs` reads the URL
  from the environment, not argv.
- `db-backup.sh`, `db-restore-drill.sh` and the workflow manifest/metadata step
  use the normalized URL. The restore drill now connects to the source, admin
  and scratch databases through normalized URLs; the Docker fallback is
  unchanged.
- `verify-backup` declares `environment: production`.
- CI and `restore-drill` run `pnpm test:scripts`; nine tests cover
  `schema=public`, `sslmode`, TLS file parameters, Neon URLs, encoded passwords,
  scratch database names and malformed inputs.

### Local verification (2026-11-23)

| Check | Result |
| --- | --- |
| `pnpm test:scripts` | 9/9 passed |
| PostgreSQL 16.15 encrypted backup | custom-format dump, AES-256, SHA-256 sidecar |
| Archive validation | `pg_restore --list` passed |
| Restore | scratch DB created from sanitized URL; 21 public tables plus `_prisma_migrations` matched |
| Migration set | 8 applied migrations matched |
| Restore time | 1 second (scratch creation plus restore) |
| Hosted run | **BLOCKED**: `production` secrets absent; Issue #4 remains open |
| CI / Security on `5b3e704` | 45165881464 and 45165881452 succeeded |
| CI / Security on `3b79e2f` | 45167056648 and 45167056853 succeeded |

### Readiness estimates (updated after backup fix)

| Dimension | Estimate | Reasoning |
| --- | --- | --- |
| Drips Wave automated review readiness | **88%** | Green CI/Security, 278 TypeScript tests, 9 URL regression tests, 140 Rust tests, 9 browser tests and real Freighter evidence. Gaps: production backup and hosted deployment blocked; one transitive Rust advisory |
| Human review readiness | **75%** | Architecture, threat model, audit hand-off, real-wallet and settlement evidence are documented, and the backup failure has a tested fix. Gaps: no independent audit, multisig ceremony, production backup or hosted deployment |
| Production deployment readiness | **38%** | The backup path is now correct and locally proven, but production credentials, hosted migration/API, PITR, audit and key custody remain outstanding |

## 12. Update — 2026-11-30 security, verification and frontend pass

This pass audited the backend, indexer, contracts, SDK and all four frontends
against the brief, then fixed the defects it found. No hosted deployment,
migration, backup or Testnet transaction was performed, so none is claimed.

### Contract fixes

- `RefundManager` capped requests and approvals at the merchant's **net**
  proceeds (`payment.net - payment.refunded`) instead of the gross amount. The
  platform fee is routed to the treasury, so gross-cap refunds could not be
  funded from merchant settlement.
- `PaymentRouter.record_refund` now reports `Refunded` only when cumulative
  refunds equal net proceeds, otherwise `PartiallyRefunded`.
- `MerchantRegistry.reactivate` emits the `approve` event so the indexer
  projects a reactivated merchant back to `ACTIVE`.
- Tests added: `cannot_refund_the_platform_fee`,
  `full_net_proceeds_can_be_refunded`, updated cumulative router test, and an
  event assertion for reactivation. `docs/CONTRACTS.md` documents the net cap.
- **Not deployed:** the Testnet PaymentRouter, RefundManager and MerchantRegistry
  still run their pre-fix WASM. The 2026-11-30 rebuild hashes differ from
  `deployments/testnet.json`, and no deployment transaction was sent. The owner
  must upload and upgrade (or redeploy) these three contracts before the
  on-chain fixes are live; earlier Testnet evidence does not cover them.

### API and indexer fixes

- Payment verification returns the ledger `createdAt`; invoice confirmation and
  expiry use ledger time, so an on-time payment confirmed late is still valid
  and a payment created after `dueAt` is not.
- Invoice confirmation is conditional on `OPEN`, checks merchant/token/amount/
  memo consistency, treats the same transaction idempotently and conflicts on a
  different one. Cancellation is conditional on `OPEN`. Expired invoices are
  marked lazily and by the maintenance sweep.
- Invoice linking on payments is scoped to the merchant, token, amount and
  payment time; a payment memo can no longer settle another merchant's invoice.
  Failed payment-intent creation deletes its PENDING row.
- Refund approval enforces merchant access before the settlement-wallet check.
  Settlement execution is admin-only and an explicit `execute:false` stays a
  dry run even in execute mode. API-key settlement reads are merchant-scoped.
- Wallet registration catches the unique-address race and re-fetches instead of
  returning 500 or pre-empting an account; reserved internal emails are rejected.
  API-key last-used updates cannot crash the process.
- Indexer: duplicate-event detection is limited to the `(contractId, txHash,
  eventIndex)` unique target, so other domain conflicts no longer advance the
  checkpoint; settled projections are idempotent for the same transaction;
  retries stop after 20 attempts and are ordered by age; replay without
  `fromLedger` continues from the checkpoint; reconciliation counts indexed
  payment events for that merchant only; refund status compares against net.
- Stellar RPC returns `getTransaction.createdAt` as a Unix-seconds **string**
  (for example `"1752721821"`), not ISO 8601. The previous `Date.parse` produced
  `null`, silently disabling ledger-time invoice expiry and `paidAt`. It is now
  parsed from epoch seconds (string or number) or ISO, with a regression test
  that feeds the real string form.
- The Redis rate-limit store treated node-redis `isOpen` as usable, but that
  flag is also true while the socket is reconnecting, so commands queued
  indefinitely and every rate-limited request hung during a Redis outage. It
  now requires `isReady`, bounds each connect attempt at one second, disables
  the offline queue, and skips `reset` while degraded, falling back to the
  in-process limiter. The readiness probe disconnects before quitting so
  `/v1/health/ready` cannot hang either. Regression tests cover a connect that
  never settles, a `reset` against a reconnecting socket, and the probe against
  a closed port.

### Frontend fixes

- Checkout derives the transaction hash before submission and, after an
  ambiguous submission, only retries confirmation — it never asks for a second
  signature. A real envelope is now required for submission.
- Merchant dashboard and mobile copy an explicit checkout URL
  (`NEXT_PUBLIC_CHECKOUT_URL` / `VITE_CHECKOUT_URL`, default
  `https://wpay-web.vercel.app`) with `?invoice=`; the dead/wrong links are
  gone. Env examples and `docs/ENVIRONMENT.md` document both variables.
- Admin restores only `ADMIN`/`OPERATOR` sessions and logs out other roles.
  Logout records a signed-out marker so a failed server revocation cannot
  silently restore the session on reload.
- Destructive actions (invoice cancel, refund reject, webhook/API-key removal,
  merchant suspend, emergency pause, settlement execute/cancel) require
  confirmation. Alerts expose `role=alert/status`, tabs expose tab semantics,
  the merchant selector has an accessible label, the landing preview is marked
  `EXAMPLE`, and the admin contract hint no longer claims a fake total.

### Dependency advisory triage (2026-11-30)

The first CI run on the pushed commit (`d59913e`, run 46403565296) failed only
the `Rust dependency audit` job: a vulnerability advisory published on
2026-11-29, after SDK 29.0.1 was released, flags `curve25519-dalek` 4.1.3 and
5.0.0 (RUSTSEC-2026-0620, scalar-multiplication bug in the AVX-512 backend).
The Security workflow on the same commit (run 46403565481) passed. After the
triage commit (`ebfbb86`), CI run 46405006863 (7/7 jobs, including the Rust
audit) and Security run 46405006891 (4/4 jobs) both succeeded, 11 checks in
total with none skipped.

- The advisory affects only the **explicitly opt-in** AVX-512 backend
  (`--cfg curve25519_dalek_backend="avx512"`, `target_feature=+avx512ifma`, or
  `-C target-cpu=native` on rustc ≥ 1.89 with an AVX-512 CPU). Contracts build
  for `wasm32v1-none`, and the host test/tooling build uses stable Rust with
  the default serial/AVX2 backend, so the affected backend is not compiled.
- No compatible fix can be selected yet: the patch is `>=5.1.0`, but
  `ed25519-dalek` 2.x requires `curve25519-dalek ^4` and has no 4.x release
  with the fix, and the newest Soroban host (30.0.1, 2026-11-18) still requires
  `ed25519-dalek ^2.0.0`. Upgrading the whole SDK stack was not done in this
  pass because it would change contract artifacts and Testnet compatibility
  without fixing the advisory.
- CI now ignores RUSTSEC-2026-0620 explicitly, exactly as it already does for
  RUSTSEC-2026-0387, and `docs/AUDIT.md` finding 18 records the reasoning and
  the SDK-bump trigger. The 11 unmaintained/unsound warnings (chrono, paste,
  nine heapless advisories) are already allowed warnings and do not fail the
  job.

### Verification (2026-11-30, local checkout)

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `pnpm typecheck` | 23/23 tasks passed |
| Lint | `pnpm lint` | 15/15 tasks, 0 warnings/errors |
| Build | `pnpm build` | 15/15 tasks passed |
| TypeScript tests | `pnpm test` with local Postgres and JWT test secret | 23/23 tasks; 291 passed, 2 skipped (api 206, indexer 37, sdk 15, hooks 9, shared 10, e2e 10, database 4) |
| Contract format | `cargo fmt --all -- --check` | clean |
| Contract clippy | `cargo clippy --workspace --all-targets -- -D warnings` | clean |
| Contract tests | `cargo test --workspace` | 157 passed, 0 failed across 18 suites (15 regression tests added in section 14) |
| Contract WASM | `scripts/build-contracts.sh` | 16/16 artifacts, `wasm32v1-none` |
| API coverage | `pnpm --filter @wpay/api test:coverage` | 88.16% statements, 72.2% branches, 92.57% functions; settlement executor 90.42% |
| Browser suite | `pnpm test:browser` | 9/9 Playwright tests passed |
| Script tests | `pnpm test:scripts` | 9/9 passed |
| Dependency audit | `pnpm audit --prod --audit-level=high` | no known vulnerabilities |
| Rust dependency audit | CI run 46405006863 on `ebfbb86` | passed with the documented RUSTSEC-2026-0387 and RUSTSEC-2026-0620 ignores; 11 warnings allowed |
| Secret scan | `gitleaks detect --config .gitleaks.toml` | 46 commits, no leaks |
| Encrypted local backup | `db-backup.sh` against local Postgres | custom dump, AES-256, SHA-256 sidecar |
| Restore drill | `db-restore-drill.sh <backup>.gpg` | scratch restore, all 21 public tables plus `_prisma_migrations` matched, 8 applied migrations, drill passed |

Not run in this environment: the opt-in real-Freighter suite (needs the
unpacked extension and live Testnet stack), hosted Vercel deployment/migration,
and the production backup workflow (its `production` secrets are owner-only).
The change set is pushed and hosted CI/Security are green on it (`ebfbb86`).
Issue #1 and #3 remain closed on the evidence recorded above and in sections
8–10. Issues #2 and #4 remain blocked on owner credentials/permissions.

### Readiness estimates (updated)

| Dimension | Estimate | Reasoning |
| --- | --- | --- |
| Drips Wave automated review readiness | **88%** | Local build/typecheck/lint/tests, contract clippy/fmt/WASM, 9 browser tests, audit and secret scan are green, CI and Security are green on `ebfbb86`, and the highest-severity defects found in this audit are fixed with regression tests. Gaps: production backup and hosted deployment remain blocked; two triaged Rust advisories |
| Human review readiness | **77%** | Net-refund semantics, invoice/payment authorization, indexer replay/concurrency and checkout retry behaviour are now explained and tested, documentation is updated, and the change set is pushed with green CI. Gaps: no independent audit, no multisig ceremony and no production evidence |
| Production deployment readiness | **38%** | The code defects are materially reduced, but production migration, backup, key custody, monitoring/PITR and an independent audit remain outstanding |

## 13. Update — 2026-11-30 hosted, domain and governance follow-up

No owner credentials exist in this workspace (`DATABASE_URL`, `SOROBAN_*`
secrets, `VERCEL_TOKEN`, `NEON_API_KEY`, `BACKUP_GPG_PASSPHRASE` and
`REDIS_URL` are all unset), so this pass could not perform the production
migration, API redeploy, contract redeploy or production backup. It records the
current external state and completes the repository-side work that remained.

### Repository changes

- Every `uses:` in `.github/workflows` now references a 40-character commit SHA
  with the original tag in a comment. The refs were resolved through the GitHub
  API and annotated tags were dereferenced to commits. `dtolnay/rust-toolchain`
  gains an explicit `with: toolchain: stable` because a pinned SHA no longer
  carries the toolchain name in its ref.
- `actions/dependency-review-action@v4` was a broken reference: that major tag
  does not exist upstream (only `v4.x.y`). It was pinned to the `v4.9.0` commit
  (`2031cfc`), and the first PR showed that the action cannot diff this
  repository because the dependency graph has no manifests for the pnpm
  workspace. The `Dependency review` job now delegates to the pinned
  `google/osv-scanner-action` v2.7.1 PR workflow (`32d3cd4`), which scans
  `pnpm-lock.yaml` and `packages/contracts/Cargo.lock` on both revisions and
  fails on newly introduced vulnerabilities (section 14).
- `.github/dependabot.yml` opens one grouped `github-actions` update PR per week
  so the pins stay current. Workflow YAML parses and every action reference
  resolves to a 40-hex SHA (checked locally 2026-11-30; the next CI run
  exercises the pins).

### External state re-verified 2026-11-30

- Hosted API `https://wpay-api-six.vercel.app/v1/health` and `/v1/health/ready`
  return 200 with `database: up`, `soroban: up`, 16/16 contract flags, but
  `/v1/admin/settlements/automation` still returns **404**. The hosted build
  predates migration 0008 and this code; redeploy is required (owner).
- The three frontends return 200. No fake data was observed, but they call the
  same stale API.
- `winpay.com` and `www.winpay.com` resolve to Cloudflare and return `302` to
  `/zh-tw/` from an unrelated PHP 8.2.32 origin. The domain is not attached to
  this app; do not claim it. The DNS steps are in [VERCEL.md](VERCEL.md).
- Contract sources and local WASM builds differ from the deployed hashes:

  | Contract | Recorded `wasmSha256` | Local build |
  | --- | --- | --- |
  | PaymentRouter | `26028f4f…11412` | `f90aeb0b…32d07` |
  | RefundManager | `42685c37…6114` | `b52fc9e9…6bbdd` |
  | MerchantRegistry | `bbf99ed9…c80d` | `480f1b1c…b402` |

  This confirms the refund/reactivation fixes are **not** on Testnet. No signing
  secret is available, so redeploying remains owner-only.
- Scheduled backup run 46409755454 (`70bacfe`) failed for the documented reason:
  `production` has no `DATABASE_URL` or `BACKUP_GPG_PASSPHRASE`. The failure
  issue is automatically maintained. Local encrypted backup and restore drill
  evidence is unchanged and is not production evidence.
- `GET /repos/Win-Pay/W-Pay/branches/main/protection` and environment-secret
  reads still return `403` with this token; `production` still has no protection
  rules. The exact owner runbook is in [GITHUB_GOVERNANCE.md](GITHUB_GOVERNANCE.md).

Issues #2 and #4 remain open: neither acceptance criterion (a verified hosted
migration/redeploy for #2, a real production backup plus restore for #4) can be
met without the credentials above. Issue #1 and #3 remain closed on their
recorded evidence.

### Verification of the pinning change (2026-11-30)

- CI run [46410992127](https://github.com/Win-Pay/W-Pay/actions/runs/46410992127)
  and Security run [46410992116](https://github.com/Win-Pay/W-Pay/actions/runs/46410992116)
  succeeded on `43349d1`: Soroban contracts (with the SHA-pinned Rust toolchain
  and explicit `toolchain: stable`), Rust audit, TypeScript workspace, k6,
  browser wallet flow, both container builds, dependency audit, CodeQL, Trivy
  and Gitleaks.
- Local suite on the same tree: 291 passed, 2 skipped (api 206, indexer 37, sdk
  15, hooks 9, shared 10, e2e 10, database 4) against the local PostgreSQL 16
  database with all 8 migrations applied.
- Dependabot parsed the new `.github/dependabot.yml` immediately and opened PR
  [#5](https://github.com/Win-Pay/W-Pay/pull/5), a grouped bump of 16 actions
  across major versions (checkout 4→7, codeql 3→4, artifact actions 4→7/8).
  That is not a routine pin refresh, so it was closed unmerged pending separate
  review and test runs; Dependabot will reopen on its next cycle.
- The repaired dependency-review workflow ran on PR #5 but failed with `403`
  from the dependency-graph diff API. GraphQL reports zero dependency-graph
  manifests for this pnpm workspace, so there is nothing to diff; GitHub lists
  pnpm Dependabot graph jobs and automatic dependency submission as unsupported,
  and this token cannot read or change the repository security settings. The
  push-time `Dependency audit` job remains the operative gate on `main`. The
  check was deliberately not marked required at that point; section 14 replaces
  the action with an OSV-Scanner lockfile diff.

### Readiness estimates (unchanged by this pass)

| Dimension | Estimate | Reasoning |
| --- | --- | --- |
| Drips Wave automated review readiness | **88%** | Workflow actions are now immutable and the broken dependency-review ref is fixed, but the largest gaps (hosted deployment/migration, production backup, contract redeploy) are credential-bound |
| Human review readiness | **77%** | Evidence and documentation are current; independent audit, multisig ceremony and production evidence are still absent |
| Production deployment readiness | **38%** | Unchanged: no production migration, backup, key custody, PITR or audit |

## 14. Update — 2026-11-30 OSV dependency review and contract regression coverage

### Dependency review

- The dependency graph remains empty for the pnpm workspace
  (`dependencyGraphManifests.totalCount = 0`; SBOM `404`), so
  `actions/dependency-review-action` has nothing to compare even after the ref
  fix. GitHub documents pnpm Dependabot graph jobs and automatic dependency
  submission as unsupported, and this token cannot change repository settings.
- `.github/workflows/dependency-review.yml` now calls
  `google/osv-scanner-action/.github/workflows/osv-scanner-reusable-pr.yml`,
  pinned to commit `32d3cd482bdadfb38b186c0ad1b031902d55d932` (v2.7.1). The
  reusable workflow scans the base and PR revisions and fails the job on
  vulnerabilities the PR introduces; it also uploads SARIF to code scanning and
  keeps JSON artifacts. It reads `pnpm-lock.yaml` and
  `packages/contracts/Cargo.lock` directly, so it does not use the dependency
  graph.
- The job keeps the check name `Dependency review`. If a scan fails to complete,
  the upstream workflow verifies that no results file was written and fails
  rather than reporting a clean diff, so a broken scan cannot pass silently.

### 14.1 Validation runs (2026-11-30)

- Push `55bf153` (main): CI run
  [46420410204](https://github.com/Win-Pay/W-Pay/actions/runs/46420410204) and
  Security run [46420410164](https://github.com/Win-Pay/W-Pay/actions/runs/46420410164)
  succeeded with the 157-test contract suite.
- PR [#6](https://github.com/Win-Pay/W-Pay/pull/6) exercised the new dependency
  review job. Run
  [46420474061](https://github.com/Win-Pay/W-Pay/actions/runs/46420474061)
  completed the base scan, head scan, scan-completion check, reporter, JSON
  artifact upload and SARIF upload to code scanning. All 15 checks on the PR
  completed successfully, including `Dependency review / osv-scan`; the job is
  PR-only by design and does not appear on pushes.

### Contract regression tests

Fifteen behaviour tests were added; the suite is now 157 tests (155 behaviour +
2 resource benchmarks):

- PaymentRouter: privileged setters and `set_paused` reject non-admins; unknown
  payment and non-positive refunds are rejected; a suspended merchant cannot
  create payments; the 64-byte memo limit is inclusive; payment ids increment
  without gaps.
- RefundManager: non-positive requests rejected; unknown refund ids return
  `NotFound`; an over-length rejection reason leaves the request pending; a
  rotated settlement wallet takes over decision authority and receives the
  funds (the old wallet is refused); the exact remaining net proceeds can be
  requested after a partial refund while one stroop more is rejected.
- MerchantRegistry: unknown ids return `NotFound` for approve/suspend/reactivate;
  only the owner can close; suspend/reactivate require `Operator`; a suspended
  merchant cannot be approved again; the fee cap and 64-byte name limit are
  inclusive.

No contract source changed, so the WASM hashes and the Testnet redeploy gap in
section 13 are unchanged. `cargo fmt --check`, `cargo clippy --all-targets -D
warnings` and the full workspace test suite pass locally (157 tests). The
TypeScript matrix is unchanged: 291 passed, 2 skipped with local PostgreSQL and
all 8 migrations, plus green build/typecheck/lint.

Readiness estimates are unchanged: the dependency-review work is repository-side
and does not move the production blockers (hosted migration/redeploy, production
backup/restore, contract redeploy, protected environment), which remain
owner-credential-bound.
