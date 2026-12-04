<p align="center">
  <img src="docs/assets/wpay-mark.svg" width="88" height="88" alt="WPay logo" />
</p>

# W-Pay

W-Pay is a Stellar/Soroban-native payment gateway: merchants accept payments,
issue invoices and payment links, hold funds in escrow, process refunds and
subscriptions, and settle to their own treasury address — with customer,
merchant and administrator applications, an on-chain event indexer, and a
TypeScript SDK.

> **Deployment status (rechecked 2026-11-22): backend and frontends hosted,
> contracts live on Testnet.** The API runs on Vercel at
> https://wpay-api-six.vercel.app on Neon Postgres and Upstash Redis. Seven
> migrations were applied at that deployment; the repository now contains nine.
> `0008_settlement_automation` and `0009_payment_links` must be applied with
> `prisma migrate deploy` before automatic settlement and payment links can run
> in production, and the new code has not been redeployed. A direct check on
> 2026-12-04 returned `404` for `/v1/admin/settlements/automation`, `/v1/assets`
> and `/v1/payment-links/...`, confirming the hosted code is still the older
> build. All 16 original Testnet contract ids are configured.
> `/v1/health` reports `database: "up"`, `soroban: "up"` and every contract;
> `/v1/health/ready` returns `200`; the three frontends are deployed against
> that origin and browser-to-API calls were verified from each one.
> Two long-running processes do not fit a request-scoped serverless host. They
> are covered by a Vercel daily cron plus a GitHub Actions catch-up every
> 15 minutes (`.github/workflows/maintenance.yml`), both calling
> `GET /v1/internal/maintenance` with `CRON_SECRET`. The route drains due
> webhook deliveries and runs one indexer pass from the durable cursor, so
> missed work is applied rather than lost. The repository secret is configured,
> and a manual dispatch on 2026-11-13 returned `ok:true` across all 16 contracts.
> Lag is therefore minutes rather than hours
> (GitHub can delay scheduled runs), but real-time behaviour still needs the
> Compose/Kubernetes workers. There is no mainnet deployment and no external
> audit. A separate isolated five-contract deployment on 2026-11-22 executed a
> real invoice payment, settlement windows and automatic settlement on Testnet;
> see [docs/TESTNET_VERIFICATION.md](docs/TESTNET_VERIFICATION.md). See
> [DEPLOYMENTS.md](DEPLOYMENTS.md) for verified contract ids and transaction
> hashes, [docs/VERCEL.md](docs/VERCEL.md) for hosting details and
> [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the worker runbook.

## Live deployments

| Component | URL | Host |
| --- | --- | --- |
| REST API | https://wpay-api-six.vercel.app | [Vercel](https://vercel.com/w-pay/wpay-api) |
| Customer checkout | https://wpay-web.vercel.app | [Vercel](https://vercel.com/w-pay/wpay-web) |
| Merchant dashboard | https://wpay-merchant.vercel.app | [Vercel](https://vercel.com/w-pay/wpay-merchant) |
| Admin dashboard | https://wpay-admin.vercel.app | [Vercel](https://vercel.com/w-pay/wpay-admin) |

Verified against the hosted stack on 2026-11-13:

- `GET /v1/health` and `/v1/health/ready` return `200` with Postgres and
  Soroban RPC up; all 16 contract flags are true.
- A login attempt for an unknown account returns `401` after a real Neon query
  (no fallback storage); a sixth failed attempt for one address returns
  `429 ACCOUNT_LOCKED`.
- `/v1/auth/csrf` sets a `Secure; HttpOnly; SameSite=None` cookie.
- `GET /v1/internal/maintenance` with the cron bearer secret returned
  `ok:true` over all 16 contracts with no failures (454 ms from `curl`,
  435 ms from GitHub Actions run 43460637331) and drained webhooks; the same
  route returns `401` without the secret and is hidden (`404`) when
  `CRON_SECRET` is unset.
- The deployed API exposes `POST /v1/refunds/:id/approve-transaction`
  (`401` without a session, not `404`), and the served merchant bundle contains
  the matching retry action; the linked, unlinked and unauthorized branches are
  covered by the blockchain integration suite.
- Each frontend origin is echoed in `Access-Control-Allow-Origin`; a mutation
  from an unlisted origin returns `403 ORIGIN_FORBIDDEN`.
- Headless Chromium loaded all three frontends, reported **zero CSP
  violations**, and successfully called the API from the page (`/v1/health`
  200, `/v1/auth/csrf` 200, refresh `401` without a session). Each response
  carries a per-request `script-src 'nonce-…' 'strict-dynamic'` policy with no
  `'unsafe-inline'` for scripts.
- All 16 contract instances still exist on Testnet (read-only RPC check).

The `wpay-web` project also has `winpay.com` attached, but Vercel reports the
domain as misconfigured: DNS still resolves to an unrelated Cloudflare/PHP site.
The exact records to move it are in [docs/VERCEL.md](docs/VERCEL.md); use the
`*.vercel.app` URLs until then.

### How the backend is hosted

The repository root has a `vercel.json` that rewrites every path to one
serverless function. `api/index.js` is generated at build time (git-ignored) by
`scripts/build-serverless.mjs`: esbuild bundles the Nest entrypoint and SWC
emits decorator metadata, because Vercel's Node launcher cannot `require()`
ESM-only packages that `@stellar/stellar-sdk` depends on. `@prisma/client` stays
external so the generated client and its `rhel-openssl-3.0.x` engine are traced
into the function. Build order: workspace builds → root `prisma generate` →
bundle → static `public/`.

Environment on the Vercel project: `DATABASE_URL`/`DATABASE_URL_UNPOOLED`
(Neon), `REDIS_URL` plus the Upstash `KV_*` values, `JWT_SECRET`,
`API_PUBLIC_URL`, `WEB_PUBLIC_URL`, `CORS_ORIGINS`, `STELLAR_NETWORK=testnet`,
`TRUST_PROXY=1`, `REFRESH_COOKIE_SAMESITE=none`, `WEBHOOK_WORKER=off`,
`CRON_SECRET` (enables the maintenance cron; the same value must exist as a
GitHub repository secret for the 15-minute catch-up workflow), and the 16
`CONTRACT_*_ID` values. The frontends need only the build-time
`NEXT_PUBLIC_API_URL`.

| Resource | Value |
| --- | --- |
| Neon project | `neon-citrine-compass` (free tier, `iad1`) |
| Upstash database | `upstash-kv-indigo-marble` (free tier) |
| Function region | `iad1`, Node.js 26 runtime, 60 s max duration |
| Migrations | 7 applied on the hosted database; 9 in the repository (0008 and 0009 pending owner deployment) |

Serverless functions are request-scoped, so the 5-second webhook loop and the
indexer cannot stay resident on Vercel. Instead `vercel.json` schedules a daily
cron (`0 2 * * *`, the Hobby plan's maximum frequency) and
`.github/workflows/maintenance.yml` runs every 15 minutes, both against
`/v1/internal/maintenance`. The endpoint requires `Authorization: Bearer
$CRON_SECRET`, drains up to 50 due webhook deliveries and runs one indexer pass
over all 16 contracts from the stored cursors. Work is therefore applied within
minutes (GitHub can delay scheduled runs), not sub-second; attach the
Compose/Kubernetes workers for real-time delivery and indexing. `gh workflow run
maintenance.yml` forces an immediate pass. Without `CRON_SECRET` the endpoint
is hidden (404) and both schedulers fail cleanly.

### Redeploying the hosted stack

Authenticate the CLI with a team-scoped token in `VERCEL_TOKEN`, then:

```bash
# API: rebuild the bundle and promote the prebuilt output
npx vercel build --prod --yes
npx vercel deploy --prebuilt --prod --yes

# Frontends: NEXT_PUBLIC_API_URL must be set on each project first
VERCEL_ORG_ID=team_1J3KJ7Vqb8fO1IZVH7NlosLS \
VERCEL_PROJECT_ID=prj_ePrybo8ylQ4nEvFpv9ka2paEpZ90 \
  npx vercel deploy --prod --yes   # wpay-web
```

| Project | Project id |
| --- | --- |
| `wpay-api` | `prj_EaaBNYt6rLVeL4BcgPzF07wktN3l` |
| `wpay-web` | `prj_ePrybo8ylQ4nEvFpv9ka2paEpZ90` |
| `wpay-merchant` | `prj_d1hQJC5YkOUWCxzGgfrDzo2bKX4E` |
| `wpay-admin` | `prj_v3O7BqaSJQybVv82udQBtDVVX70J` |

The frontends are separate projects with root directories under `apps/`, so
deploy them from the repository root with `VERCEL_PROJECT_ID` set (the API link
lives in the root `.vercel/project.json`). Contracts are independent of Vercel:
redeploying them needs `SOROBAN_SOURCE_SECRET` and
`node scripts/deploy-testnet.cjs`, which resumes from
`deployments/testnet.json` and skips contracts already recorded there.

## What is implemented

| Area | State |
| --- | --- |
| 16 Soroban contracts | Implemented in Rust; 157 tests (155 behaviour + 2 resource benchmarks) were recorded on the last Rust run, while the current source contains 153 `#[test]` attributes and the suite was not re-run on 2026-12-04 (no Rust toolchain). Builds to `wasm32v1-none`; **all 16 deployed to Testnet** |
| REST API (NestJS) | Implemented and hosted on Vercel: auth with HttpOnly refresh cookies, CSRF headers, rotating tokens and per-account lockout, merchants, payments, invoices, escrows, refunds, subscriptions, settlements, treasury, webhooks, analytics, audit, health, metrics; 217 tests including real Postgres/Redis integration |
| Database (Postgres + Prisma) | Schema, 9 migrations (including refresh-token families, indexer cursor, settlement automation and payment links), client, seed; transactions and rollbacks covered by integration tests; hosted on Neon with 7 migrations applied, 0008 and 0009 pending |
| Indexer | Soroban RPC event ingestion with durable cursors, idempotent persistence, checkpoints, dead-letter retry with admin visibility, historical replay and consistency reporting, health/metrics, payment/refund/escrow/settlement projections — implemented; runs as a 15-minute GitHub Actions + daily Vercel cron catch-up, **not** as a 5-second worker |
| Settlement automation | Opt-in `off`/`prepare`/`execute` worker invoked by maintenance: atomic payment claims, refund-aware amounts, hold period, bounded resumable Soroban execution, exponential backoff, in-app alerts, retry endpoint and reconciliation report. The real API worker executed window 4 on Testnet on 2026-11-22 with four `SUCCESS` Soroban transactions; a later stable pass created no duplicate batch. The hosted API is still on the pre-automation build |
| TypeScript SDK | API client with automatic refresh retry, Soroban gateway, contract call builders, wallet adapters, tests |
| Customer checkout | Invoice lookup, merchant branding, transparent fee split, wallet connect/disconnect, signed Soroban payment, QR code for handing an invoice to a phone, progress and receipt with Explorer link; success only after backend verification. A separate `/landing` page presents the product |
| SEP-1 | `/.well-known/stellar.toml` served by the checkout app as `text/plain`, with the Testnet passphrase. Unsigned and limited to facts W-Pay can prove; no anchor/SEP-24/31/38 claims |
| Merchant dashboard | Email or wallet login, wallet onboarding, analytics, payments, invoices, refunds, settlement batches, subscriptions, webhooks and API keys |
| Admin dashboard | Email or wallet login, health, merchant approval/suspension, emergency pause intents, audit log, indexer failures, treasury withdrawals, settlement batches |
| Mobile PWA | Read-only invoice lookup and payment-link sharing |
| Browser extension (MV3) | Invoice lookup popup and checkout-link copying; host access is requested per configured API origin (`optional_host_permissions`) |
| Infrastructure | Hosted on Vercel (API + 3 frontends) with Neon and Upstash; Docker images, development and production Compose, Caddy HTTPS, Kubernetes manifests, Helm chart, Prometheus/Alertmanager/Grafana, Argo CD, CI + security workflows |

## What is not implemented / not verified

See [ROADMAP.md](ROADMAP.md), [docs/ULTIMATE_GAP_ANALYSIS.md](docs/ULTIMATE_GAP_ANALYSIS.md),
[docs/PRODUCTION_READINESS.md](docs/PRODUCTION_READINESS.md) and the
[final engineering report](docs/FINAL-ENGINEERING-REPORT.md). Short version:

- **Testnet only.** No mainnet deployment, no real funds, no external audit.
  The Testnet deployer is a throwaway friendbot-funded key, not multisig.
- The API and database are hosted on Vercel/Neon. The **webhook delivery
  worker and indexer** run as a Vercel daily cron plus a GitHub Actions
  catch-up every 15 minutes (`.github/workflows/maintenance.yml`), so
  deliveries and indexed reads lag by minutes rather than hours
  (GitHub can delay scheduled runs under load). Run
  `gh workflow run maintenance.yml` for an immediate catch-up. Neither is a
  resident worker; real-time delivery still needs the long-running Compose or
  Kubernetes processes. Both schedulers require `CRON_SECRET`; the repository
  secret is configured and a manual dispatch on 2026-11-13 returned
  `ok:true` across all 16 contracts. GitHub may delay scheduled runs under
  load.
- `winpay.com` is attached to `wpay-web` in Vercel but its DNS is misconfigured
  and currently serves an unrelated Cloudflare/PHP site; use the
  `*.vercel.app` URLs until the records in
  [docs/VERCEL.md](docs/VERCEL.md) are applied.
- A real Varial (Freighter) 5.53.0 checkout was exercised against Testnet on
  2026-11-23 from a locally hosted checkout: tx `c21ae165…0092`, ledger
  `5881013`, invoice `PAID`, payment `SETTLED`. The wallet was created inside a
  throwaway browser profile and funded by Friendbot; no secret was exported.
  This is not a hosted or CI run, and the GitHub workflow remains manual.
- The historical Testnet payment (`db354f7f…e47d`) proves on-chain settlement and
  fee splitting. Its memo was `e2e-invoice`, so after invoice-number memo
  binding it no longer qualifies as an invoice-level confirmation replay.
- A separate isolated five-contract run on 2026-11-22 created and paid invoice
  `2` (`e1df6666…e867`, payment `22f24058…37dd`, ledger `5871816`), verified the
  `invoice`/`payment`/`paid` events and the exact 250 bps balance split, then
  executed settlement windows and automatic settlement window `4`
  (`921f5836…4319`). Duplicate payment, non-owner creation, unsupported token
  and expired-invoice calls were rejected. Evidence is in
  [docs/TESTNET_VERIFICATION.md](docs/TESTNET_VERIFICATION.md); this is not a
  Freighter run and not the hosted API.
- Wallet flows are implemented with Freighter connect/sign/submit. Nine
  Playwright tests mock the provider and API (checkout, fee disclosure, failed
  submission, landing page, merchant dashboard, admin dashboard); real-extension
  signing is not covered by CI.
- The mobile app is a read-only PWA (no wallet signing), and the extension does
  not sign transactions.
- Refund approval records the decision without fabricating a transaction:
  until the indexer links the contract-assigned refund id, `POST
  /v1/refunds/:id/approve` returns `transaction: null`. Once linked,
  `POST /v1/refunds/:id/approve-transaction` returns the settlement-wallet
  approval transaction to sign (`409 REFUND_NOT_LINKED` before that).
- Redis-backed rate limiting is implemented, but deployments without `REDIS_URL`
  fall back to per-process counters and multiply the quota per replica.
- Automatic settlement has executed a batch on Testnet through a supervised
  local API process: payment `2` was claimed once, window `4` was created and
  executed with four `SUCCESS` transactions, four expected dead letters were
  reviewed and resolved through the audited endpoint, and a stable second pass
  inserted no events and created no duplicate. Migration `0008` and the new API
  code are **not** deployed to the hosted stack, and
  `GET /v1/admin/settlements/automation` returns `404` there.
  `SETTLEMENT_AUTOMATION` defaults to `off`, and `execute` additionally requires
  an operator key with the contract `Operator` role and a funded pool.
- The daily production backup workflow fails closed because the `production`
  environment has neither `DATABASE_URL` nor `BACKUP_GPG_PASSPHRASE` configured.
  Scheduled run `45158391099` (commit `66d3fac`) failed at preflight for those
  missing secrets, so no automatic production backup exists. The independent
  `restore-drill` job also exposed a real bug: Prisma's `?schema=public` was
  passed to `pg_dump`, which rejects it. A shared normalizer now strips
  Prisma-only parameters before `pg_dump`, `pg_restore`, `psql` or `createdb`
  see the URL, while preserving TLS and connection parameters and URL-encoded
  credentials; nine regression tests cover it. The local encrypted drill now
  passes with the PostgreSQL 16 client: checksum and archive TOC verified, all
  21 public tables plus `_prisma_migrations` restored into a scratch database,
  eight migrations matched, 1s restore time (2026-11-23). A local drill is not
  a production backup. Follow
  [docs/DISASTER_RECOVERY.md](docs/DISASTER_RECOVERY.md#enabling-production-backups)
  to set both environment secrets and run the acceptance check; Issue #4 stays
  open until that succeeds.
- No external security audit has occurred. The internal review in
  [docs/AUDIT.md](docs/AUDIT.md) is not an audit.

## Architecture

A pnpm + Turborepo monorepo:

```
apps/
  web/                  customer checkout (Next.js)
  api/                  REST API (NestJS + Prisma)
  merchant-dashboard/   merchant operations (Next.js)
  admin-dashboard/      platform administration (Next.js)
  indexer/              Soroban RPC event ingestion
  mobile/               installable PWA (Vite + React)
  extension/            MV3 browser extension
packages/
  contracts/            Soroban contracts (Rust) + tests
  sdk/                  TypeScript SDK
  database/             Prisma schema, migration, client, seed
  types/                shared schemas (zod) and DTOs
  ui/                   shared React components + CSS design system
  hooks/                shared React hooks
  shared/               isomorphic utilities (errors, cursors, webhook HMAC)
  config/               networks, contract env mapping, fee math
tests/e2e/              cross-package tests
docs/                   architecture, API, contracts, key management, runbooks
monitoring/ infra/ helm/ k8s/ gitops/ scripts/
```

Money lives on-chain. The database is an operational projection that the
indexer reconciles from contract events. The API builds unsigned Soroban
transactions for wallets and never reports a payment as settled until the
network returns `SUCCESS`.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design and
[docs/CONTRACTS.md](docs/CONTRACTS.md) for each contract's state machine and
security assumptions. Settlement batches, their intents and the reconciliation
runbook are in [docs/SETTLEMENT.md](docs/SETTLEMENT.md); Testnet evidence and
re-verification steps are in
[docs/TESTNET_VERIFICATION.md](docs/TESTNET_VERIFICATION.md).

## Quickstart

Prerequisites: Node.js ≥ 20, pnpm 12.16.1, Rust 1.84+ with the
`wasm32v1-none` target, and either Docker or a local Postgres 16.

```bash
pnpm install
cp .env.example .env            # fill DATABASE_URL and JWT_SECRET
pnpm db:generate
pnpm db:migrate
pnpm db:seed                    # prints a generated admin password
pnpm dev                        # turbo runs api + apps
```

Contracts:

```bash
rustup target add wasm32v1-none
pnpm contracts:test             # 157 tests recorded; requires Rust (not run on 2026-12-04)
pnpm contracts:build            # 16 WASM artifacts
```

Full instructions: [docs/INSTALL.md](docs/INSTALL.md).

## Verification (current checkout)

| Check | Command | Result |
| --- | --- | --- |
| Contract tests | `pnpm contracts:test` | 157 passed, 0 failed (18 suites) recorded previously; **not re-run on 2026-12-04** because this environment has no Rust toolchain |
| Contract WASM build | `pnpm contracts:build` | 16/16 artifacts, `wasm32v1-none`; deployment-time hashes are recorded in `deployments/*.json`. The 2026-11-30 rebuild differs for the three changed contracts (PaymentRouter, RefundManager, MerchantRegistry), so those on-chain instances still run the pre-fix code until redeployed. Not re-run on 2026-12-04 (no Rust toolchain), so deployed code is verified against the deployment records, not against a rebuild of the current source |
| Testnet deployment | `node scripts/deploy-testnet.cjs` | 16 contracts, all upload/create txs `SUCCESS` (2026-11-12 deployment record) |
| Testnet E2E payment | `node scripts/e2e-testnet.cjs` | payment 1 `Settled`, balances and event verified |
| Isolated Testnet deployment | five-contract deploy with `DEPLOYMENTS_FILE=deployments/testnet-invoice-deployments.json` | 5/5 upload/create `SUCCESS`; hashes matched the local build at deployment time (2026-11-22) |
| Isolated invoice E2E | `node scripts/e2e-invoice-testnet.cjs` | invoice 2 `Paid`, payment 2 `Settled`; events and exact fee split verified; four negative cases rejected |
| Manual settlement on Testnet | same E2E | windows 1 and 2 `Executed`; underfunded and duplicate executions rejected |
| Automatic settlement on Testnet | local API maintenance in `execute` mode | window 4 `EXECUTED`, 4/4 Soroban txs `SUCCESS`, no duplicate on stable pass |
| TypeScript typecheck | `pnpm typecheck` | 23/23 tasks pass |
| TypeScript build | `pnpm build` | passes (api, indexer, 3 Next apps, mobile, extension) |
| TypeScript tests | `pnpm test` with `DATABASE_URL` and `REDIS_URL` | 320 passed, 2 skipped on 2026-12-04 (api 217 including real Postgres/Redis suites, indexer 37, config 16, sdk 17, hooks 9, shared 10, e2e 10, database 4) |
| API coverage | `pnpm --filter @wpay/api test:coverage` | 88.16% statements, 72.2% branches, 92.57% functions; the settlement executor is 90.42% statements |
| Settlement automation (unit/integration) | Postgres integration suite, fake executor | claim once, refund aggregation, hold exclusion, success, retry backoff, non-retryable and cancellation paths, reconciliation totals and malformed-window detection |
| Settlement metrics | `GET /v1/health/metrics` | 200 on 2026-11-23 with eligible, pending, age, run, retry-reason, duration, reconciliation and worker series; bounded labels, no addresses; unit + Postgres integration tests |
| Settlement automation (Testnet) | supervised API maintenance | real claim, batch and four `SUCCESS` on-chain transactions; see `deployments/testnet-invoice-automation.json` |
| Indexer replay/consistency | Postgres integration suite | replay from an earlier ledger inserted one event, skipped it on rerun, and reported the malformed event plus projection invariant |
| Indexer Testnet catch-up | maintenance against scratch DB + Testnet | 19 events fetched/inserted, 12 projections applied, 0 failures; checkpoints advanced; 4 expected dead letters resolved; stable pass 0/0/0 |
| Browser tests | `pnpm test:browser` | 9 passed on 2026-11-23: checkout 5, merchant dashboard 2, admin dashboard 2 (mocked Freighter + API) |
| Web build + QR | `pnpm --filter @wpay/web build` | pass on 2026-12-04; QR component bundled (not camera-scanned) |
| SEP-1 file | `curl -I …/.well-known/stellar.toml` | 2026-12-04: `200`, `Content-Type: text/plain; charset=utf-8` from `next start` |
| Real Freighter checkout | `xvfb-run -a pnpm test:e2e:freighter` | **5/5 passed 2026-11-23** with Varial 5.53.0; payment tx `c21ae165…0092` ledger `5881013`, invoice `PAID`, payment `SETTLED`; not a CI/hosted run |
| Live API smoke | built API against local Postgres/Redis | health OK, database/Soroban up, Swagger 200, CORS origin echoed, cookie/CSRF refresh rotation and reuse revocation, merchant ownership 403, unlisted origin 403 |
| Hosted API | `curl https://wpay-api-six.vercel.app/v1/health` and `/v1/health/ready` | rechecked 2026-11-22: both 200; Neon and Soroban up; 16/16 contract flags; previously verified CSRF cookie, unknown-account 401, sixth-failure 429, disallowed origin 403 |
| Hosted settlement automation | `GET /v1/admin/settlements/automation` | BLOCKED: 404 on 2026-11-22; migration 0008 and the new API code are not deployed |
| Hosted maintenance cron | `GET /v1/internal/maintenance` with and without `CRON_SECRET` | 200 `ok:true` (16 contracts scanned, 454 ms) with the bearer secret after the 2026-11-13 redeploy; 401 without/with a wrong secret; 404 when unset |
| Hosted maintenance catch-up | GitHub Actions run 43460637331 (`maintenance.yml`, manual dispatch) | success; `ok:true`, 16 contracts scanned, 0 failures, 435 ms; `CRON_SECRET` masked in the log |
| Hosted refund retry | `POST /v1/refunds/:id/approve-transaction` on the deployed API | 401 `UNAUTHORIZED` without a session (route present after the 2026-11-13 redeploy); linked/unlinked/unauthorized behaviour covered by the blockchain integration suite |
| Hosted merchant build | served JavaScript chunk | chunk `app/page-*.js` contains `approve-transaction`, so the retry action ships; CSP nonce headers present |
| Refund approval retry | blockchain integration suite | `POST /v1/refunds/:id/approve-transaction` returns the `approve` intent once the on-chain id is linked, `409 REFUND_NOT_LINKED` before that, and 409 for a wallet that is not the settlement wallet |
| Hosted error mapping | oversized (300 KB) body and malformed JSON against `/v1/auth/login` | `413 PAYLOAD_TOO_LARGE` and `400 BAD_REQUEST` JSON envelopes (not `500 INTERNAL`) |
| Hosted token handling | forged `alg: none` / `HS384` bearer tokens against `/v1/auth/me` | rejected (403 at the edge, 401 `UNAUTHORIZED` from the API); only HS256-issued tokens are accepted |
| Hosted frontends | headless Chromium against all three URLs | pages 200, zero CSP violations, no "Backend not configured"; per-request nonce CSP with `'strict-dynamic'`; API calls from each page origin succeed (`health` 200, `csrf` 200, refresh 401 without session) |
| Hosted contracts | Soroban `getContractData` for each recorded id | 16/16 contract instances live on Testnet |
| GitHub Actions | CI + Security workflows | green on `55bf153` (CI 46420410204, Security 46420410164); all push checks completed, none skipped. Dependency review runs on PRs: pinned OSV-Scanner passed on PR #6 (run 46420474061). Every workflow action is pinned to a commit SHA and kept current by `.github/dependabot.yml` |
| GitHub governance | branch protection, environment rules, scoped issues | BLOCKED for protection/secrets: the current token gets `403` for branch protection and environment secret names; `production` has no protection rules. Issues #1–#3 are filed; exact owner runbook in [docs/GITHUB_GOVERNANCE.md](docs/GITHUB_GOVERNANCE.md) |
| Production image smoke | Docker image with `NODE_ENV=production`, read-only rootfs, `cap-drop ALL` | `/v1/health` and `/v1/health/ready` 200; `HttpOnly; Secure; SameSite=None` cookies; refresh rotation/reuse enforced |
| Testnet RPC re-check | Soroban `getLedgerEntries` + `getTransaction` | 16/16 contract instances exist; 16/16 create txs and the E2E payment tx `SUCCESS` |
| Dependency audit | `pnpm audit --prod --audit-level=high` | no known production vulnerabilities |
| Rust audit | `cargo audit --file packages/contracts/Cargo.lock` | 2 triaged advisories (RUSTSEC-2026-0387, unfixable upstream; RUSTSEC-2026-0620, opt-in AVX-512 backend only); both documented in `docs/AUDIT.md` |
| Database schema | `prisma validate` + `generate` | valid |
| Migration set | fresh PostgreSQL 16 + `prisma migrate deploy` | 9/9 applied, 23 public tables; `prisma migrate diff --from-migrations` reports no schema drift (2026-12-04). Missing `migration_lock.toml` was restored so `migrate dev`/`diff` work |
| Migration 0008 safety | populated pre-0008 database + raw 0008 SQL | all Payment/SettlementWindow/SettlementEntry rows preserved, new columns defaulted, FK and unique `batchKey` enforced (2026-12-04) |
| Encrypted backup drill | `db-backup.sh` + `db-restore-drill.sh` with AES-256 | encrypted artifact checksum verified, decrypted, all 23 tables and 9 migrations restored, checksums matched (2026-12-04) |
| Deployment verification | `pnpm verify:testnet` | 16/16 contract instances match the recorded WASM hashes; all 16 upload/create transactions succeed on Horizon (2026-12-04) |
| Backup restore drill | `scripts/db-restore-drill.sh` | 2026-11-23: checksum and `pg_restore --list` TOC verified, all 21 public tables plus `_prisma_migrations` matched, 8 applied migrations matched after AES-256 decryption, 1s restore |
| PostgreSQL URL regression tests | `pnpm test:scripts` | 9/9 passed: `schema=public` removed; `sslmode`, TLS files, encoded credentials and Neon URLs preserved; malformed input rejected without echoing secrets |
| Production backup workflow | GitHub Actions `backup.yml` | **BLOCKED**: run 45158391099 failed at preflight (both secrets absent) and the drill failed on `schema`; the URL and `verify-backup` environment bugs are fixed, but no successful production run exists |
| Backup retention | `BACKUP_RETENTION_DAYS=0 scripts/db-backup.sh` | prune path removed only `wpay-*.dump*` artifacts older than the cutoff |
| Testnet resources | `pnpm measure:testnet` | recorded fee 82,589 stroops; simulated create 2,419,372 CPU, 83,770 stroops min resource fee, 1,840-byte assembled envelope |

These results come from the commands above in this repository. The fresh
2026-12-04 rows for migrations, migration 0008, the encrypted drill, the
deployment verifier, typecheck/lint and the TypeScript suites were re-run in a
container with PostgreSQL 16 and Redis 7 but no Rust toolchain; the hosted stack
was checked read-only and was not redeployed. The hosted rows were run on
2026-11-13 against the live URLs. Contract/Rust rows are the
recorded 2026-11-13 evidence and were not re-run in the 2026-11-22 pass because
no Rust toolchain was installed. The on-chain claim is limited to the recorded
Testnet transactions in [`deployments/`](deployments); no mainnet behaviour is
claimed.

## Security

- No secrets, keys or real credentials are in the repository.
- Every privileged contract entry point requires authorization and an explicit
  role; see the security assumptions in each contract module.
- API auth supports JWT, scoped API keys (`sha256`, prefix-indexed), and Stellar
  wallet signature verification (challenge/response, raw or SEP-53). Access
  tokens are signed and verified with `HS256` only, so a token carrying a
  different `alg` header is rejected even if the secret would validate it.
- Failed sign-ins are counted per account in Redis (`LOGIN_MAX_ATTEMPTS=5` in
  `LOGIN_LOCKOUT_MINUTES=15`); the next attempt returns `429 ACCOUNT_LOCKED`
  even with the correct password, and a successful sign-in clears the counter.
  Unknown addresses are counted the same way, so the lock does not reveal which
  accounts exist. This complements the per-IP request quota against
  distributed password guessing.
- Refresh tokens are opaque, stored as SHA-256 hashes, rotated on every use, and
  reused-token detection revokes the whole token family. They are delivered as
  `HttpOnly`, `Secure` cookies scoped to `/v1/auth`; refresh and logout require a
  matching `x-csrf-token`. Access and CSRF tokens live in memory only, and
  state-changing requests from unlisted browser origins are rejected.
- Production refuses to boot with a placeholder JWT secret, non-HTTPS public
  URLs, or without `REDIS_URL` (unless `ALLOW_IN_MEMORY_RATE_LIMIT=1` is set
  deliberately); `trust proxy` defaults to one hop so rate limits key on the
  client address.
- The hosted deployment runs that fail-closed configuration: real HTTPS
  `API_PUBLIC_URL`/`WEB_PUBLIC_URL`, generated `JWT_SECRET`, Upstash
  `REDIS_URL`, `TRUST_PROXY=1`, `SameSite=None` refresh cookies, and an exact
  `CORS_ORIGINS` allowlist of the three frontend origins. Vercel access tokens
  were rotated on 2026-11-13 and the previous token is revoked; no token is
  stored in the repository.
- Self-service merchants cannot choose their own fee rate; only ADMIN/OPERATOR
  accounts may override the platform default (250 bps).
- Payment and invoice confirmation verifies the contract invocation arguments,
  memo and emitted event before changing database state.
- Every failure is normalized into the documented `ApiErrorBody` envelope;
  body-parser failures keep their status (`413 PAYLOAD_TOO_LARGE`,
  `400 BAD_REQUEST`) instead of being reported as `500 INTERNAL`.
- Webhooks are HMAC-SHA256 signed over `timestamp.body` with replay tolerance.
- All three Next apps send CSP, `X-Frame-Options: DENY`, nosniff,
  referrer-policy and permissions-policy headers in production. The CSP is
  built per request with a nonce (`script-src 'nonce-…' 'strict-dynamic'`), so
  no `'unsafe-inline'` is allowed for scripts; Next stamps the nonce onto its
  script tags because the root layout reads request headers. Inline style
  attributes still require `style-src 'unsafe-inline'`. The browser extension
  requests host access only for the API origin the user configures.
- The maintenance endpoint is disabled unless `CRON_SECRET` is set, only
  accepts the matching bearer token (constant-time comparison), and is the only
  route that triggers background catch-up work.

Please read [SECURITY.md](SECURITY.md) and [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).
Do not open public issues for vulnerabilities.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md),
[docs/CONTRIBUTOR_ISSUES.md](docs/CONTRIBUTOR_ISSUES.md) for scoped tasks, and
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Run
`pnpm typecheck && pnpm test && pnpm contracts:test && pnpm lint` before opening
a pull request.

## Licence

MIT — see [LICENSE](LICENSE). Third-party components retain their original
licences and notices.
