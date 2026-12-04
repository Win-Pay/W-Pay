# W-Pay V2 — Master Implementation Plan

Date: 2026-12-04
Baseline: `1de479f` + the working-tree changes recorded in
[ULTIMATE_GAP_ANALYSIS.md](ULTIMATE_GAP_ANALYSIS.md)

This plan turns the gap register into ordered phases with binary acceptance
criteria. A phase is complete only when its evidence is committed and
reproducible. Credentials and ceremonies that the repository cannot perform are
explicit owner actions, not silent omissions.

Status: **DONE**, **PARTIAL**, **BLOCKED**, **NOT STARTED**.

## Phase 1 — Repository audit and evidence

| Work | Status | Evidence |
| --- | --- | --- |
| Inspect all workspaces, 16 contracts, API routes, schema, migrations, indexer, webhooks, SDK, frontends, infra | DONE | Gap register G-01…G-25 |
| Reconcile README/ROADMAP/AUDIT claims | DONE | 9 migrations, 320 tests, 16 contracts, settlement run corrected |
| Run off-chain suites on real PostgreSQL/Redis | DONE | 320 passed, 2 skipped |
| Read-only Testnet and hosted checks | DONE | 16/16 contracts; hosted 404s |
| Produce `ULTIMATE_GAP_ANALYSIS.md` | DONE | This iteration |

**Acceptance:** every claim in the new docs cites a command or file. **Met.**

## Phase 2 — Database migrations and hosted API synchronization

| Work | Status | Evidence |
| --- | --- | --- |
| Review `0008`/`0009` for safety | DONE | Additive-only; populated-DB test recorded |
| Fresh migration run and drift check | DONE | 9/9, no drift |
| Back up hosted DB | BLOCKED | No hosted credentials |
| Apply `0008`/`0009` to Neon | BLOCKED | Owner supplies `DATABASE_URL` |
| Redeploy API | BLOCKED | Owner supplies `VERCEL_TOKEN` |
| Verify hosted settlement/assets/payment-link routes | BLOCKED | Still 404 today |

**Acceptance:** `/v1/assets`, `/v1/payment-links/public/:slug` and
`/v1/admin/settlements/automation` return non-404 on the hosted origin, and the
hosted `_prisma_migrations` table contains 9 rows.

**Owner runbook:** `docs/DEPLOYMENT.md`; take a provider snapshot or verified
backup first; apply migrations before deploying code; roll back code first if
the deploy fails.

## Phase 3 — Soroban source/deployment synchronization

| Work | Status | Evidence |
| --- | --- | --- |
| Verify all 16 recorded instances and txs | DONE | `pnpm verify:testnet`, 16/16 |
| Fail closed on changed WASM | DONE | `scripts/deploy-testnet.cjs` |
| Rebuild current source | BLOCKED | No `cargo`/`wasm32v1-none` |
| Redeploy PaymentRouter, RefundManager, MerchantRegistry | BLOCKED | Needs Rust + deployer key |
| Prove deployed == source with `--wasm-dir` | BLOCKED | Needs build artifacts |

**Acceptance:** all 16 contracts pass `verify-testnet-deployments.cjs --wasm-dir
<release-dir>`, a new dated deployment record exists, and the previous record is
unchanged.

**Rule:** use `DEPLOYMENTS_FILE=deployments/testnet-<date>.json`; never overwrite
`deployments/testnet.json`.

## Phase 4 — Key security and authorization

| Work | Status | Evidence |
| --- | --- | --- |
| 2-of-3 admin multisig design and ceremony checklist | DONE (design) | `docs/KEY_MANAGEMENT.md` |
| Execute ceremony, transfer roles, disable deployer | BLOCKED | Requires hardware signers |
| Separate settlement operator from admin | BLOCKED | Requires new accounts and env |
| Remove hot admin key from production execute mode | BLOCKED | Requires signer service |

**Acceptance:** every admin getter returns the multisig address; the deployer
has no role; a test admin action requires two signatures; the API has no admin
seed; the ceremony record lists transaction hashes.

## Phase 5 — Backup, restore and disaster recovery

| Work | Status | Evidence |
| --- | --- | --- |
| Local encrypted backup and restore drill | DONE | 2026-12-04: 23 tables, 9 migrations |
| Production environment secrets | BLOCKED | Issue #4 |
| Scheduled production backup + verify | BLOCKED | Same |
| Off-site ciphertext and PITR | NOT STARTED | Provider configuration |
| Measured RTO/RPO | NOT STARTED | Targets only |

**Acceptance:** `backup.yml` completes all jobs against production; a restore
into a scratch database matches every table and the migration list; PITR restore
is demonstrated; a failed backup opens an issue.

## Phase 6 — Persistent indexer, webhook and worker infrastructure

| Work | Status | Evidence |
| --- | --- | --- |
| Durable cursors, retries, DLQ, replay | DONE (code) | 37/37 indexer tests |
| Resident worker deployment | NOT STARTED | Vercel cron + Actions catch-up only |
| Restart/queue recovery and RPC-outage drill | NOT STARTED | No worker host |
| Production alert delivery | NOT STARTED | Monitoring config only |

**Acceptance:** a 5-second worker is live; killing it mid-batch resumes without
duplicate projections; a forced RPC outage produces a delivered alert; webhook
DLQ replay is exercised in staging.

## Phase 7 — Payment/refund/escrow/subscription correctness

| Work | Status | Evidence |
| --- | --- | --- |
| Confirmation verifies contract event, token, payer, amount, memo | DONE (code/tests) | API 217/217 |
| Refund approval and settlement executor paths | DONE (tests) | Integration suites |
| Live Testnet escrow/subscription/refund evidence | PARTIAL/BLOCKED | No recorded txs for full lifecycle |
| Storage TTL extension | NOT STARTED | No Rust |

**Acceptance:** each lifecycle has a Testnet transaction hash, a confirmed
projection and a reconciliation check; TTL extension is covered by a
resource-budget test.

## Phase 8 — Wallet and real Testnet integration

| Work | Status | Evidence |
| --- | --- | --- |
| Freighter network/refusal handling | DONE | 9 hook tests |
| Real Freighter checkout | DONE (manual) | 2026-11-23 record |
| Albedo/xBull adapters | NOT STARTED | Requires real-wallet testing |
| Real-wallet CI | NOT STARTED | Manual only |

**Acceptance:** at least two real wallets complete a Testnet checkout; wrong
network and user rejection are recorded; the suite runs in a controlled CI job
or is documented as a required manual gate.

## Phase 9 — Checkout and merchant dashboard completion

| Work | Status | Evidence |
| --- | --- | --- |
| Hosted checkout, asset/issuer/network disclosure, fee split | DONE | Build + tests |
| QR code for invoice URL | DONE (build) | `CheckoutQr`; web build |
| SEP-1 `stellar.toml` | DONE | HTTP 200 `text/plain` |
| Empty/error/loading states | DONE | Existing UI |
| Device/browser visual pass | NOT VERIFIED | No browser in this environment |
| Mobile code-splitting | NOT STARTED | Bundle note only |

**Acceptance:** a manual mobile and desktop pass completes a real Testnet
payment; QR is scanned; no dead-end state is found.

## Phase 10 — Developer platform and SDK

| Work | Status | Evidence |
| --- | --- | --- |
| REST API, Swagger, typed SDK, API keys, idempotency, rate limits | DONE | 17 SDK tests; API tests |
| Developer portal / sandbox walkthrough | NOT STARTED | Swagger only |
| Error catalogue and public changelog | PARTIAL | Scattered docs |
| Route naming parity with the brief | NOT APPLICABLE | Existing `/v1/payments` covers payment intents; do not duplicate |

**Acceptance:** a new developer can create a key, a payment link and a test
payment from the docs alone; the error catalogue matches live responses.

## Phase 11 — Monitoring, performance and scalability

| Work | Status | Evidence |
| --- | --- | --- |
| Health, readiness, metrics, bounded labels | DONE | API tests; hosted 200 |
| Prometheus/Grafana/Alertmanager manifests | DONE (config) | `monitoring/` |
| Load tests | NOT STARTED | `loadtest/` not run |
| Production tracing/alert delivery | NOT STARTED | No target |

**Acceptance:** load results are recorded with a reproducible command; dashboards
and alerts are live; an RPC outage is visible and alerted.

## Phase 12 — Security review and audit preparation

| Work | Status | Evidence |
| --- | --- | --- |
| Internal review, threat model, authorization matrix | DONE | `SECURITY_REVIEW.md`, `THREAT_MODEL.md` |
| Financial invariants and test evidence | PARTIAL | Money tests; Rust not run |
| Independent audit | BLOCKED | Not commissioned |
| Finding tracking to remediation | NOT STARTED | No auditor findings yet |

**Acceptance:** an independent auditor publishes a report; every critical/high
finding is fixed and re-tested; the report is linked without altering it.

## Phase 13 — Documentation and release verification

| Work | Status | Evidence |
| --- | --- | --- |
| Readiness, gap, plan, security, deployment, incident, DR, checklist docs | DONE | This iteration |
| README/ROADMAP reconciliation | DONE | 2026-12-04 evidence |
| Mainnet gates | NOT MET | `MAINNET_RELEASE_CHECKLIST.md` |
| Human release approval | NOT OBTAINED | Required |

**Acceptance:** every gate is checked with evidence and a named approver.

## Immediate next actions

1. Owner: apply `0008`/`0009` to Neon and redeploy the API; re-run the three
   hosted route checks.
2. Owner: provide a Rust builder and deployer key; rebuild and redeploy the three
   changed contracts; publish a new deployment record.
3. Owner: execute the multisig ceremony and record hashes.
4. Owner: set `production` backup secrets and run `backup.yml`; restore-verify.
5. Owner: deploy a persistent worker host and monitoring target; run recovery and
   alert drills.
6. Owner: commission an independent audit before any Mainnet decision.
