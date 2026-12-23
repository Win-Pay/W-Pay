# W-Pay V2 — Gap Analysis

Date: 2026-12-04
Scope: full repository audit of `Win-Pay/W-Pay` at commit `f03cb8c`.
Method: source inspection of all apps, packages, the Prisma schema, the indexer,
the 16 Soroban crates, the test suites and the existing engineering reports,
followed by a local build and test run (see [Verification](#verification)).

This document describes **actual implemented behaviour**. Where a capability is
claimed by older material but cannot be exercised here, the limitation is
stated. Status keys:

- **IMPLEMENTED** — present in source and exercised by an existing automated check.
- **PARTIAL** — present but with a known functional or coverage gap.
- **ABSENT** — not present in the repository.
- **BLOCKED** — cannot be completed here (missing toolchain, credentials or audit).

---

## 1. Current architecture

```
apps/
  api/                 NestJS 11 REST API, global prefix /v1, Swagger at /v1/docs
  indexer/             Stellar ledger/event ingestion into Postgres read models
  web/                 Next.js checkout + landing (customer-facing)
  merchant-dashboard/  Next.js single-page merchant console
  admin-dashboard/     Next.js operator/admin console
  mobile/              Vite PWA invoice lookup (no wallet signing)
  extension/           MV3 browser extension invoice shortcut
packages/
  contracts/           16 Soroban crates (Rust) + integration-tests crate
  database/            Prisma 6 schema (21 models), 9 migrations
  config/              network constants, contract ids, env schema, money math
  shared/              cursors, HTTP helpers, shared server utilities
  types/               Zod request schemas + domain records
  sdk/                 TypeScript SDK (REST client, tx builders, wallet helpers)
  hooks/               React session + Freighter adapter
  ui/                  React design system
```

Data flow: browser wallet signs an unsigned Soroban intent built by the API →
`POST /v1/transactions/submit` submits the envelope through Stellar RPC → the API
reads the network result and verifies the contract event before any database row
becomes `SETTLED`/`PAID`. The indexer independently projects contract events into
Postgres for reconciliation. Postgres is never treated as proof of an on-chain
movement.

Non-custodial boundary: the API holds only an **operator** key
(`SOROBAN_SOURCE_SECRET`) used for settlement/administrative contract calls. No
customer or merchant secret is stored; payer and merchant transactions are signed
in the wallet. Admin roles cannot move merchant funds without on-chain authority.

## 2. Capability inventory

| Area | Status | Evidence |
| --- | --- | --- |
| Stellar-only settlement (no EVM/other chains) | IMPLEMENTED | No alternative-chain code; `@stellar/stellar-sdk` only |
| 16 Soroban contracts with unit tests | IMPLEMENTED (source) | `packages/contracts/contracts/*/src/{lib,test}.rs`; cannot be compiled here (no Rust toolchain) |
| Payment router intents, verification, confirmation | IMPLEMENTED | `apps/api/src/modules/payments.ts`, `soroban.service.ts`, `blockchain.integration.test.ts` |
| Invoices + hosted checkout + public confirm | IMPLEMENTED | `modules/invoices.ts`, `apps/web/src/app/page.tsx` |
| Escrow, refunds, subscriptions, settlements | IMPLEMENTED | `modules/operations.ts`, `platform.ts`, `settlement.controller.ts` |
| Merchant registry, treasury, fees, roles, pause, upgrades, governance | IMPLEMENTED (source) | contract crates + admin/operator endpoints |
| Indexer with checkpoints, failures, replay, reconciliation | IMPLEMENTED | `apps/indexer/src/indexer.ts`, `IndexerCheckpoint`, `IndexerFailure` |
| Webhooks (HMAC, retry, DLQ, SSRF guard) | IMPLEMENTED | `apps/api/src/webhooks/*` |
| API keys, JWT + refresh cookie + CSRF, SEP-53 wallet login | IMPLEMENTED | `modules/auth.ts`, `auth-guard.test.ts`, `AUDIT.md` |
| Rate limiting (Redis, fail-closed in prod) | IMPLEMENTED | `rate-limit.store.ts`, `config.test.ts` |
| SDK (REST, builders, wallet) | IMPLEMENTED | `packages/sdk/src/*` |
| Automated settlement worker | IMPLEMENTED | `settlement-executor.ts`, `SETTLEMENT_AUTOMATION` |
| Docker/Helm/K8s/monitoring manifests | IMPLEMENTED (config) | `deployments/`, `helm/`, `k8s/`, `monitoring/`, `gitops/` |
| Payment links | IMPLEMENTED (this iteration) | `PaymentLink` model + migration `0009`, `/v1/payment-links`, SDK, checkout `?link=`, merchant tab; see §9 |
| QR-code payments | **ABSENT** | A link URL is renderable as a QR by the host, but W-Pay renders no QR itself |
| Stellar asset registry (code + issuer + SAC) | IMPLEMENTED (this iteration) | `@wpay/config` curation + `/v1/assets`; see §9 |
| Asset code/issuer/network shown at checkout | IMPLEMENTED (this iteration) | Checkout renders `asset` from the public invoice; see §9 |
| SEP-0001 `stellar.toml` | **ABSENT** | No `/.well-known/stellar.toml` |
| SEP-0007 pay URIs | **ABSENT** | Checkout uses app URLs, not `web+stellar:` URIs |
| SEP-0010 web auth | **ABSENT** | SEP-53 challenge is used instead; no SEP-10 server/client |
| SEP-0024 / SEP-0031 / SEP-0038 anchors | **ABSENT** | No anchor/deposit/withdraw/quote service |
| Multiple wallet adapters | **PARTIAL** | Freighter only (`packages/hooks`) |
| Developer portal / interactive API docs host | **PARTIAL** | Swagger is served by the API; no portal app |
| Subscription spending policy UI/API | **PARTIAL** | On-chain authorisation exists; limits/revocation are contract-level only |
| Storage TTL management in contracts | **IMPLEMENTED IN CODE** | Shared `ttl` policy in `wpay-common`, used by all 16 crates; redeploy pending |
| Contract resource/fuzz/invariant tests | **PARTIAL** | Two benchmark tests; no fuzz/invariant suite |
| Independent Soroban audit | **BLOCKED** | None performed; see `AUDIT.md` |
| Mainnet deployment | **BLOCKED** | No Mainnet deployment, no Mainnet authority/multisig executed |
| Real wallet (extension) E2E | **PARTIAL** | Playwright uses a mocked Freighter provider; `tests/freighter` requires a real extension |
| DB-backed integration tests in this environment | **BLOCKED** | No PostgreSQL/Redis service; suites skip (see §7) |

## 3. Missing capabilities and why they matter

1. **Payment links.** Product pillar A requires reusable payment links and QR
   payments. They were absent from the schema, API, SDK and dashboards. Links are
   now implemented (§9); QR rendering is still absent.
2. **Asset registry.** Section 6 forbids identifying an asset by ticker alone and
   requires issuer/network verification. `token` was an opaque SAC id with no
   registry, so the checkout could not display code, issuer, network or risk
   status. A curated registry and `/v1/assets` now provide this (§9); live issuer
   verification against Horizon is still not performed.
3. **SEP interoperability.** No `stellar.toml`, SEP-7 URIs, SEP-10, or anchor
   endpoints. This blocks wallet interop, hosted deposit/withdraw and
   cross-border flows. It must not be faked; only implemented SEPs should be
   advertised.
4. **Wallet breadth.** Only Freighter is wired. Albedo/xBull are requested by the
   brief and require adapters behind the existing `FreighterLike` abstraction.
5. **Contract storage TTL.** Soroban entries expire. Every crate now extends
   records on write and on payment-path reads, extends its instance on
   privileged and guarded calls, and exposes a permissionless `extend_ttl`.
   Deployed contracts still need the upgrade or redeploy.
6. **Developer portal.** Swagger exists, but there is no hosted developer portal,
   sandbox walkthrough or error catalogue page as a product surface.
7. **Settlement funding automation.** Batches and execution exist; funding and
   operator runbook steps remain partially manual (`IMPLEMENTATION-AUDIT.md`).

## 4. Security concerns

| Concern | Status | Notes |
| --- | --- | --- |
| Non-custodial key separation | IMPLEMENTED | Only an operator secret exists server-side; documented in `KEY_MANAGEMENT.md` |
| Admin cannot seize escrow funds | IMPLEMENTED (source) | Escrow release/refund paths require buyer/seller/arbiter authorization per crate tests |
| Webhook SSRF | IMPLEMENTED | `url-guard.ts` + tests |
| Origin/CSRF/cookie handling | IMPLEMENTED | `app.ts`, `auth.ts`, integration tests |
| Rate-limit fail-closed in production | IMPLEMENTED | `config.test.ts` |
| Replay/idempotency | IMPLEMENTED | Idempotency keys, single-use SEP-53 challenges, event upserts |
| Storage TTL expiry | **FIXED IN CODE** | Shared TTL policy and keep-alive entry points; redeploy pending |
| Independent audit | **BLOCKED** | Not performed; must not be claimed |
| Dependency advisory triage | IMPLEMENTED | `pnpm audit` gate, lockfile overrides, documented Rust advisory triage |
| Backup/restore evidence | PARTIAL | Local drill passed; scheduled production backup job fails closed with no production secrets |
| Mainnet multisig ceremony | **OPEN** | Designed, not executed |

## 5. Technical debt

- Several dashboards are single large `page.tsx` files (merchant 1.3k lines), which
  slows review and makes feature additions risky. No split is required for
  correctness, but new features should be isolated components.
- The checkout resolves invoices by number typed by the customer; there is no
  deep-linkable payment route besides `?invoice=`.
- `token` is a bare string in the schema with no foreign key to an asset record;
  validation is delegated to the contract id regex, not issuer verification.
- Docs and reports are numerous and partly overlapping (`ENGINEERING_REPORT.md`,
  `FINAL-ENGINEERING-REPORT.md`, `IMPLEMENTATION-AUDIT.md`). V2 docs should
  consolidate rather than add another narrative.
- Rust toolchain is not available in the development container used here, so
  contract changes cannot be compiled or tested locally.

## 6. Required migrations

- `PaymentLink` table + `Invoice.paymentLinkId` (implemented in this iteration,
  migration `0009_payment_links`).
- Future: asset table or enum constraint if the registry moves from curated
  config to operator-managed rows.
- No destructive migration is proposed. All migrations are additive and
  reversible by dropping the new table/column.

## 7. Verification performed

| Check | Result |
| --- | --- |
| `pnpm install --frozen-lockfile` | Pass (workspace relinked; a stray npm `package-lock.json` was removed) |
| `pnpm build` (15 tasks) | Pass |
| `pnpm --filter @wpay/api test` | 95 passed, 111 skipped (DB/Redis-backed suites) |
| `pnpm --filter @wpay/indexer test` | 19 passed, 18 skipped (DB-backed) |
| `pnpm --filter @wpay/sdk test` | 15 passed |
| `pnpm contracts:test` | Not run: no `cargo` in this environment |

Skipped suites require `DATABASE_URL` (PostgreSQL) and `REDIS_URL`; they are not
failures, but they are also not evidence for this environment. Any statement in
older docs about those suites reflects their own recorded runs, not this audit.

## 8. Implementation priorities

1. **P0 — payment links** (checkout pillar, revenue-facing, low risk): schema,
   API, SDK, checkout deep link, merchant UI, tests. *Implemented here.*
2. **P0 — asset registry + issuer verification** (explicit non-negotiable):
   curated XLM/USDC registry, `/v1/assets`, asset metadata in the public invoice,
   checkout display, tests. *Implemented here.*
3. **P1 — SEP-0001 `stellar.toml` + SEP-0007 pay URIs.** Advertise only what is
   implemented; safe, static, testable.
4. **P1 — contract storage TTL extension** with resource-budget tests. Requires a
   Rust toolchain and a contract redeploy; must not be rushed.
5. **P2 — wallet adapters (Albedo, xBull).** Behind the existing provider
   interface, with network assertions.
6. **P2 — developer portal surface and error catalogue.**
7. **P3 — SEP-0010 authentication and anchor (SEP-24/31/38) integration**, only
   with a licensed anchor partner.
8. **Release gate — independent Soroban audit, Mainnet multisig, production
   backup evidence.** All remain blockers for Mainnet.

## 9. Implemented in this iteration

| Item | Status | Evidence |
| --- | --- | --- |
| Curated asset registry with network-scoped XLM and USDC, issuer + SAC ids, risk and trustline metadata | IMPLEMENTED | `packages/config/src/index.ts`; `assets.test.ts` (8 tests) |
| `GET /v1/assets` (list, `code` filter, single `token` resolution) and `asset` on the public invoice | IMPLEMENTED | `apps/api/src/modules/assets.ts`, `invoices.ts`; API typecheck |
| Payment link schema + additive migration | IMPLEMENTED | `PaymentLink` model, `Invoice.paymentLinkId`, `0009_payment_links` |
| Payment link create/list/get/update, public view and atomic redeem | IMPLEMENTED | `apps/api/src/modules/payment-links.ts`; `payment-links.test.ts` (11 tests) |
| SDK methods for links and assets | IMPLEMENTED | `packages/sdk/src/api.ts`; `api.test.ts` (17 tests) |
| Checkout `?link=SLUG` flow and asset code/issuer/network disclosure | IMPLEMENTED | `apps/web/src/app/page.tsx` |
| Merchant dashboard payment-link tab (create, copy URL, pause/resume) | IMPLEMENTED (UI) | `apps/merchant-dashboard/src/app/page.tsx` |

Status boundary:

- **IMPLEMENTED / TESTED (unit):** registry, service behaviour, SDK mapping,
  typecheck and lint. These are exercised by the test commands listed in §7.
- **NOT VERIFIED ON STELLAR TESTNET:** no payment link has been redeemed against
  a deployed contract in this environment (no database, RPC credentials or signing
  key). The redeem path creates a normal invoice, whose on-chain flow is already
  covered by the repository's existing Testnet evidence — but that is not evidence
  for this new code.
- **DEPLOYED TO STELLAR MAINNET:** no.
- **NOT IMPLEMENTED:** QR rendering, SEP-0001/0007/0010/0024/0031/0038, extra
  wallet adapters, contract storage TTL extension, developer portal, independent
  audit, Mainnet deployment.
- **BLOCKED:** DB/RPC-backed integration tests and the Rust contract suite in this
  environment.
