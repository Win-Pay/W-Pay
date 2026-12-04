# Production Readiness — Evidence Report

Date: 2026-12-04 (updated after the Phase 1 ultimate audit)
Repository: `Win-Pay/W-Pay`
Baseline: `1de479f` (`Make deployment claims verifiable and reconcile readiness
evidence`) plus the working-tree changes listed in [Files changed](#files-changed).
See [ULTIMATE_GAP_ANALYSIS.md](ULTIMATE_GAP_ANALYSIS.md) for the full register
and [DEPLOYMENT_VERIFICATION.md](DEPLOYMENT_VERIFICATION.md) for raw checks.

This report reconciles the README, ROADMAP, `docs/AUDIT.md`, deployment
records and the source. Every result below was produced by a command in this
repository or a read-only network check on 2026-12-04. Anything that could not
be run is explicitly marked **BLOCKED** or **NOT VERIFIED**; nothing here is an
independent audit.

## Verdict

**Not ready for Mainnet, and not yet fully deployed on Testnet infrastructure.**

The repository is functionally complete for a Testnet-only, non-custodial
Stellar/Soroban product and its off-chain suites now pass against real
PostgreSQL and Redis. The remaining release blockers are operational and
assurance-related, not missing product code:

1. The hosted API/database is still the pre-automation build: migrations `0008`
   and `0009` are not applied and the new routes return `404`.
2. Three rebuilt contracts (PaymentRouter, RefundManager, MerchantRegistry) have
   not been redeployed, because this environment has no Rust toolchain.
3. No multisig/hardware-key ceremony has been executed; the settlement operator
   is a single hot key.
4. No production backup has run (owner secrets absent); only a local encrypted
   drill exists.
5. No independent security audit has occurred.
6. Persistent workers, alert delivery and RPC-failure recovery are not verified
   in production.

## 1. Reconciliation of prior claims

| Claim | Source | Resolved status |
| --- | --- | --- |
| 7 migrations hosted, 8 in repo | README (2026-11-22) | **Stale.** Repo has 9 (`0008_settlement_automation`, `0009_payment_links`); hosted still has 7. |
| 291 TypeScript tests | README (2026-11-30) | **Updated.** 320 passed, 2 skipped on 2026-12-04 with real Postgres/Redis; new money invariants and SDK/payment-link tests are included. |
| 140 Rust tests | `docs/AUDIT.md`, `docs/V2_GAP_ANALYSIS.md` | **Contradicts README's 157.** Source contains 153 `#[test]` attributes. The Rust suite was not run here (no `cargo`); neither count is re-verified. |
| No live Testnet settlement batch | ROADMAP | **Incorrect.** A supervised local API worker executed window `4` on 2026-11-22 (4 `SUCCESS` transactions); it is not a hosted run. ROADMAP corrected. |
| `/v1/assets` and payment links deployed | implied by latest commit | **False for hosted.** Both return `404` on `wpay-api-six.vercel.app` on 2026-12-04. |
| 16 contracts deployed and hashes match | DEPLOYMENTS.md | **Verified against deployment records.** On-chain WASM hashes match all 16 recorded hashes. A rebuild of current source could not be compared (no Rust). |

## 2. Evidence ledger (2026-12-04)

Environment: Node 24.22.2, pnpm 12.16.1, PostgreSQL 16 and Redis 7 in Docker,
no Rust toolchain, no hosted credentials.

| Check | Command | Result |
| --- | --- | --- |
| All workspace builds/typechecks | `pnpm typecheck` | 23/23 tasks pass |
| Lint | `pnpm lint` | 15/15 tasks pass |
| API suite with real Postgres + Redis | `DATABASE_URL=… REDIS_URL=… pnpm --filter @wpay/api test` | **217/217 pass**, 16 files (includes blockchain, settlement, webhook, payment-link suites) |
| Indexer suite with real Postgres | `pnpm --filter @wpay/indexer test` | **37/37 pass** |
| Config suite (money invariants + assets) | `pnpm --filter @wpay/config test` | **16/16 pass** |
| SDK suite | `pnpm --filter @wpay/sdk test` | **17/17 pass** |
| Hooks / shared / database / e2e | package `test` scripts | 9 / 10 / 4 / 10 pass, 2 e2e skipped |
| Fresh migration set | `prisma migrate deploy` on empty PG16 | 9/9 applied, 23 public tables |
| Migration drift | `prisma migrate diff --from-migrations … --exit-code` | **No difference detected** |
| Migration 0008 data safety | populated pre-0008 DB + raw 0008 SQL | all rows preserved; new columns defaulted; FK and unique `batchKey` enforced |
| Restore drill | `scripts/db-restore-drill.sh` | all 23 tables and 9 migrations restored, counts match (re-run 2026-12-04) |
| Encrypted backup + restore | `db-backup.sh` (AES-256) then `db-restore-drill.sh <file>.gpg` | checksum verified, decrypted, restored, counts match (re-run 2026-12-04, `restore drill passed`) |
| Web production build | `pnpm --filter @wpay/web build` | pass; QR component bundled |
| SEP-1 `stellar.toml` | `curl -I http://127.0.0.1:3000/.well-known/stellar.toml` | `200`, `Content-Type: text/plain; charset=utf-8` |
| Testnet deployment verifier | `pnpm verify:testnet` | 16/16 instances match recorded WASM hashes; 16/16 upload and create txs successful |
| Testnet transaction re-check | Horizon `/transactions/:hash` | 5 recorded hashes still `successful: true` (see §5) |
| Hosted liveness/readiness | `curl https://wpay-api-six.vercel.app/v1/health{,/ready}` | both `200`; database and Soroban up |
| Hosted new routes | `GET /v1/assets`, `/v1/admin/settlements/automation`, `/v1/payment-links/public/…` | all `404` — hosted build predates latest commit |
| Secret scan | not re-run here | last recorded Gitleaks run clean; no secrets found in this change |

## 3. Phase 2 — deployment status

### Migration 0008

- Additive only: new nullable columns, non-null columns with defaults, indexes
  and one FK. Verified on a populated pre-0008 database: 1 Payment, 1
  SettlementWindow and 1 SettlementEntry survived unchanged; defaults
  (`settlementAmount NULL`, `auto false`, `attempts 0`, `paymentCount 0`)
  applied; duplicate `batchKey` is rejected by the unique index.
- `packages/database/prisma/migrations/migration_lock.toml` was missing. That
  broke `prisma migrate dev` and `migrate diff --from-migrations`; it is added
  in this change and the drift check now passes.
- **BLOCKED:** applying 0008/0009 to Neon and redeploying Vercel need
  `DATABASE_URL`/`VERCEL_TOKEN`, which are not present. Issue #2 remains open.

### Contracts

- `deployments/testnet.json` records 16 contracts. A read-only RPC check with
  `pnpm verify:testnet` confirms every instance exists, its on-chain WASM hash
  equals the recorded hash, and every recorded upload/create transaction
  succeeded. The dated record is
  `deployments/testnet-verification-2026-12-04.json`; the original record was
  not modified.
- **BLOCKED:** rebuilding the three changed contracts and proving
  `deployed == current source` requires `cargo`/`wasm32v1-none`. The verifier
  supports this with `--wasm-dir`, but no artifacts exist in this environment.
- **Fixed defect:** `scripts/deploy-testnet.cjs` previously skipped any contract
  whose instance existed, without checking its WASM hash. After a rebuild it
  would have reported stale contracts as "already deployed". It now compares
  the on-chain hash with the local artifact and fails closed on a mismatch,
  instructing the operator to deploy to a new `DEPLOYMENTS_FILE` so history is
  preserved. The read-only hash path used by the fix was validated 16/16.

### Checkout additions in this pass

- `/.well-known/stellar.toml` is now served by the web app with the Testnet
  passphrase. It is intentionally unsigned and advertises no anchor/SEP-24/31/38
  service, because W-Pay does not provide one. Verified locally over HTTP.
- The invoice card renders a QR code for its `/?invoice=…` URL, so a desktop
  checkout can be handed to a phone. `qrcode.react` is the only new dependency;
  the production web build passes. It has **not** been scanned with a camera or
  deployed, so treat it as build-verified, not device-verified.
- SEP-7 `web+stellar:pay` is deliberately **not** implemented: W-Pay collects
  through a Soroban contract invocation whose event is verified before a payment
  is marked paid, and a classic pay URI would bypass that path and the fee logic.

## 4. Phase 3 — security and non-custodial controls

Verified in source (contract suites could not be re-run):

- Stellar/Soroban only; no EVM or bridge code.
- Contracts authorize an `Address`; roles are separated into Admin, Operator
  (settlement) and Pauser, with local checks in each contract
  (`access::require_role`, `pause::require_not_paused`, `require_auth`).
- Escrow release/refund paths require the party or arbiter; refunds authorize
  the settlement address; treasury withdrawals are Admin-only with a timelock;
  upgrades require Admin and a bounded delay.
- The API never stores customer/merchant secrets. Only an operator
  `SOROBAN_SOURCE_SECRET` exists server-side.
- Replay/duplicate/amount-mismatch/double-link/wrong-wallet cases are covered
  by the PostgreSQL/blockchain integration suite; unsupported token and expired
  invoice were rejected in the Testnet E2E. The confirmation path compares the
  contract invocation's token, payer, merchant, amount and memo
  (`apps/api/src/soroban.service.ts`).
- Property-style invariant tests for fee math, splits and stroop conversion were
  added in `packages/config/src/money.test.ts` (8 tests, fixed-seed PRNG,
  boundary and i128-scale inputs).

**Not done / blockers**

- **No multisig, hardware wallet or key ceremony has been executed.** The design
  exists in `docs/KEY_MANAGEMENT.md`; the Testnet deployer is a single throwaway
  key.
- `SOROBAN_SOURCE_SECRET` is a hot operator key; `SETTLEMENT_AUTOMATION=execute`
  remains unsafe for production without a dedicated low-balance key or external
  signer.
- No contract-level fuzzing/invariant testing (no Rust toolchain here).
- **No independent audit.** The audit package is prepared; no auditor has been
  engaged. Do not describe the internal review as an audit.

## 5. Testnet evidence (re-verified live)

| Scenario | Transaction | Ledger | Status |
| --- | --- | --- | --- |
| Original payment / fee split | `db354f7f…e47d` | 5698164 | SUCCESS |
| Invoice create (isolated run) | `e1df6666…e867` | 5871815 | SUCCESS |
| Invoice payment, 250 bps split | `22f24058…37dd` | 5871816 | SUCCESS |
| Automatic settlement window 4 | `921f5836…4319` | 5871867 | SUCCESS |
| Real Freighter (Varial 5.53.0) checkout | `c21ae165…0092` | 5881013 | SUCCESS |

Recorded balances for the isolated invoice run: payer 100,000,000 → 95,000,000;
treasury 125,000 → 250,000; merchant 4,875,000 → 9,750,000. Full hashes and
events are in `deployments/` and `docs/TESTNET_VERIFICATION.md`.

## 6. Phase 4 — operational reliability

- Local encrypted backup and full restore drill pass (§2). **No production
  backup exists:** the `production` environment lacks `DATABASE_URL` and
  `BACKUP_GPG_PASSPHRASE`; issue #4 remains open.
- Point-in-time recovery and off-site storage are **NOT CONFIGURED/VERIFIED**.
- Webhook/indexer work is driven by a daily Vercel cron plus a 15-minute GitHub
  Actions catch-up; neither is a resident worker. Real-time delivery and
  restart recovery are **NOT VERIFIED** in production.
- Indexer retry, dead-letter persistence, replay, checkpoints and consistency
  reporting are implemented and pass the Postgres integration suite.
- Prometheus/Alertmanager/Grafana configuration exists and validates; **no
  production alert delivery, RPC outage drill or stuck-payment exercise** was
  performed here.

## 7. Phase 5 — real-wallet verification

The only real-extension evidence is the 2026-11-23 Freighter/Varial 5.53.0 run
(`deployments/freighter-e2e.json`), recorded as passing connect/disconnect,
wrong-network rejection, user rejection, failed transaction, expired invoice,
duplicate protection, payment and ledger confirmation. It ran against a locally
hosted checkout and local API, **not** the hosted deployment, and is **not in
CI**. Playwright’s nine browser tests still mock both the wallet and the API, so
they are not a substitute.

## 8. Phase 6 — release gates

| Gate | Status |
| --- | --- |
| Independent security audit completed, critical findings fixed | **NO** |
| Admin/operator multisig verified | **NO** — designed, not executed |
| Production backup and restoration verified | **NO** — local drill only |
| Persistent workers and monitoring operational | **NO** — cron catch-up only |
| Testnet payment/refund/escrow/settlement scenarios pass | **PARTIAL** — payment, invoice, refund approval path and automatic settlement have Testnet evidence; escrow/subscription lifecycle has no live Testnet evidence in these records |
| Deployment hashes match reviewed source | **PARTIAL** — on-chain matches deployment records 16/16; current source not rebuilt |
| Incident response and recovery tested | **NO** |
| Legal/compliance review | **NO** |

## 9. Prioritized remaining blockers

1. **P0 — Apply 0008/0009 and redeploy the API; verify the hosted routes.**
   Owner must supply Neon `DATABASE_URL` and `VERCEL_TOKEN`.
2. **P0 — Rebuild and redeploy the three changed contracts**, then run
   `pnpm verify:testnet -- --wasm-dir packages/contracts/target/wasm32v1-none/release`
   to prove deployed code equals reviewed source. Requires Rust and a deployer
   key; use a new `DEPLOYMENTS_FILE` to preserve history.
3. **P0 — Execute and document the multisig/key ceremony**; remove the hot
   operator key from production `execute` mode or move it to an external signer.
4. **P0 — Configure production backup secrets and run the scheduled encrypted
   backup + restore acceptance check** (issue #4).
5. **P1 — Commission the independent Soroban/API audit.**
6. **P1 — Attach a persistent worker host (Compose/Kubernetes), verify restart
   recovery, queue retry, dead-letter handling and alert delivery.**
7. **P2 — Run escrow, subscription and refund flows on Testnet; automate the
   real-wallet suite in a controlled CI runner.**
8. **P2 — Verify point-in-time recovery and off-site backup storage.**

## Files changed

- `packages/database/prisma/migrations/migration_lock.toml` — **new**: restores
  Prisma’s expected lock file; unblocks `migrate dev` and drift checks.
- `scripts/deploy-testnet.cjs` — **modified**: compares on-chain WASM hash with
  the local build and fails closed instead of silently skipping changed
  contracts.
- `scripts/verify-testnet-deployments.cjs` — **new** (from the prior worktree):
  read-only verification of contract ids, WASM hashes and transactions.
- `packages/config/src/money.test.ts` — **new** (from the prior worktree):
  fixed-seed invariant tests for fee/split/stroop math.
- `package.json` — **modified**: adds `verify:testnet`.
- `deployments/testnet-verification-2026-12-04.json` — **new**: dated
  verification record; does not overwrite `deployments/testnet.json`.
- `README.md` — **modified**: migration counts, test counts and verification
  evidence reconciled to this run.
- `ROADMAP.md` — **modified**: settlement Testnet claim and fuzzing scope
  corrected.
- `docs/PRODUCTION_READINESS.md` — this report.
- `apps/web/public/.well-known/stellar.toml` — **new**: truthful SEP-1 file.
- `apps/web/next.config.mjs` — serves the file as `text/plain`.
- `apps/web/src/app/page.tsx`, `apps/web/src/app/globals.css` — invoice QR code.
- `apps/web/package.json`, `pnpm-lock.yaml` — `qrcode.react`.
- `docs/ULTIMATE_GAP_ANALYSIS.md`, `docs/MASTER_IMPLEMENTATION_PLAN.md` — **new**:
  full gap register and phased acceptance criteria.
- `docs/SECURITY_REVIEW.md`, `docs/DEPLOYMENT_VERIFICATION.md`,
  `docs/INCIDENT_RESPONSE.md`, `docs/MAINNET_RELEASE_CHECKLIST.md` — **new**.
- `docs/DISASTER_RECOVERY.md` — updated with the 2026-12-04 23-table/9-migration
  drill.

## Commands executed (principal)

```bash
pnpm typecheck
pnpm lint
pnpm --filter @wpay/config test
DATABASE_URL=… REDIS_URL=… pnpm --filter @wpay/api test
DATABASE_URL=… REDIS_URL=… pnpm --filter @wpay/indexer test
DATABASE_URL=… REDIS_URL=… pnpm --filter @wpay/e2e test
DATABASE_URL=… pnpm --filter @wpay/database test
pnpm --filter @wpay/sdk test
pnpm --filter @wpay/hooks test
pnpm --filter @wpay/shared test
DATABASE_URL=… pnpm --filter @wpay/database migrate
npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url … --exit-code
pnpm --filter @wpay/web build
curl -I http://127.0.0.1:3000/.well-known/stellar.toml
pnpm verify:testnet
curl https://wpay-api-six.vercel.app/v1/health
curl https://wpay-api-six.vercel.app/v1/health/ready
curl https://wpay-api-six.vercel.app/v1/assets
curl https://wpay-api-six.vercel.app/v1/admin/settlements/automation
POSTGRES_PASSWORD=… WPAY_PG_CONTAINER=… scripts/db-backup.sh /tmp/wpay-verify.dump
POSTGRES_PASSWORD=… WPAY_PG_CONTAINER=… scripts/db-restore-drill.sh /tmp/wpay-verify.dump.gpg
```

## Manual owner actions required

1. Provide Neon and Vercel credentials (or run the owner runbook in
   `docs/DEPLOYMENT.md`): apply migrations `0008` and `0009`, redeploy the API,
   then confirm `/v1/assets` and `/v1/admin/settlements/automation` are no
   longer `404`.
2. Provide a Rust build environment and a Testnet deployer key to rebuild and
   redeploy the changed contracts; keep the old record and publish a new one.
3. Create and fund the 2-of-3 admin/operator account, transfer roles, and record
   the ceremony; do not reuse the throwaway deployer.
4. Set `DATABASE_URL` and `BACKUP_GPG_PASSPHRASE` in the `production`
   environment and re-run the backup workflow; close issue #4 only after a
   verified restore.
5. Engage an independent auditor and publish only their real findings.
6. Decide whether the hosted deployment should move to a persistent worker host;
   the current cron catch-up is minutes-latent and not a resident worker.
