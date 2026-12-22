# Deployment runbook

This describes how to deploy. **Testnet:** all 16 contracts were deployed on
2026-11-12 and one end-to-end payment was verified; ids and transactions are in
[DEPLOYMENTS.md](../DEPLOYMENTS.md). **No production/mainnet deployment has been
performed**, and the production steps below have not been executed.

## 0. Preconditions

- [ ] Contracts audited (none has been) or an explicit risk acceptance signed.
- [ ] `wasm32v1-none` build reproducible; artifact hashes recorded.
- [ ] Postgres with PITR and a tested restore.
- [ ] Secrets in a manager (not `.env`, not CI logs).
- [ ] `ADMIN_ADDRESSES` and contract admin keys in hardware wallets or a
      multisig; no admin key on an application server. See
      [KEY_MANAGEMENT.md](KEY_MANAGEMENT.md) for the 2-of-3 design and ceremony.
- [ ] `CORS_ORIGINS` lists every browser origin (comma-separated). Production
      does not add localhost automatically.
- [ ] `WEB_PUBLIC_URL` and `API_PUBLIC_URL` are real public **HTTPS** origins
      (no placeholders). Production refuses to boot otherwise.
- [ ] `JWT_SECRET` is 32+ random characters and not a template value.
- [ ] `WEBHOOK_SECRET_ENCRYPTION_KEY` is a secret-manager value containing 32
      random bytes as 64 hex characters, with a unique
      `WEBHOOK_SECRET_KEY_VERSION`; production refuses to boot without it.
- [ ] `REDIS_URL` points at a reachable Redis (required in production unless
      `ALLOW_IN_MEMORY_RATE_LIMIT=1` is deliberately set).
- [ ] `TRUST_PROXY` matches the proxy/ingress hop count (defaults to `1`) so
      rate limits key on the client address, not the ingress.
- [ ] Decide cookie scope: default `SameSite=None` works across sites but
      depends on browser third-party-cookie policy; set a first-party
      `COOKIE_DOMAIN` and `REFRESH_COOKIE_SAMESITE=lax` where possible.
- [ ] Synchronized clocks and at least one reachable Stellar RPC endpoint;
      configure a primary via `STELLAR_RPC_URLS` (or legacy `STELLAR_RPC_URL`)
      plus independent provider(s) in `STELLAR_RPC_FALLBACK_URLS`. Verify
      `/v1/health/ready` reports up and returns `503` when all endpoints fail.
      Rehearse failover once; treat `sendTransaction` as single-shot (an
      ambiguous submission must be reconciled by transaction hash, never
      retried blindly).
- [ ] Domain, TLS certificate, and DNS for API + checkout.

## 1. Deploy contracts

```bash
pnpm contracts:build
# Inspect sizes/hashes
sha256sum packages/contracts/target/wasm32v1-none/release/*.wasm
```

### Testnet (automated, idempotent)

```bash
NODE_PATH=apps/api/node_modules \
SOROBAN_SOURCE_SECRET=S... \
DEPLOYMENTS_FILE=deployments/testnet-YYYY-MM-DD.json \
  node scripts/deploy-testnet.cjs --wasm-dir packages/contracts/target/wasm32v1-none/release
node scripts/e2e-testnet.cjs
```

The deployer writes `DEPLOYMENTS_FILE` (default `deployments/testnet.json`) with
contract ids, upload/create transaction hashes, WASM hashes, toolchain and
source commit, and resumes by verifying existing contract data against the RPC.
Use a new dated record for changed contracts; do not overwrite prior records.
The current source-matched record is `deployments/testnet-2026-12-18.json`.
For the full lifecycle run see `scripts/e2e-lifecycle-testnet.cjs` in this
record's Testnet verification section. When resuming:

- **Matching WASM hash:** the recorded contract is skipped.
- **Mismatched WASM hash:** the script fails closed and refuses to overwrite the
  existing record; use a new `DEPLOYMENTS_FILE` to preserve history.
- **Transient RPC / network error:** the script retries briefly, then aborts
  non-zero without modifying `DEPLOYMENTS_FILE` or deploying a replacement.
- **Definitive contract-not-found (`404`):** only when the RPC confirms no
  contract instance exists at the recorded ID does the script archive the prior
  record under `archivedContracts` and deploy a replacement.

`e2e-testnet.cjs` settles one payment and verifies the event and balances;
re-running verifies the recorded payment instead of paying twice. The Testnet
deployer in this repository is a throwaway key — do not reuse it for production.

### Contract upgrades (target-bound)

All contracts except `UpgradeManager` support in-contract upgrades through
`UpgradeManager` (`set_upgrade_manager`, `upgrade_manager`, `upgrade` on each
target, and `upgrade_self` on the manager). Deployed contracts must be linked
once before their first upgrade. The upgrade flow is:

1. `link` each target contract to the deployed `UpgradeManager` (from each
   target's admin; verify with `upgrade_manager()` / `status`).
2. `propose` a target and wasm hash or wasm path. The script uploads the wasm
   when given a path, then submits `UpgradeManager.propose(target, hash)`; this
   starts the timelock and returns `executable_at`.
3. Wait out the timelock, then `execute` the same target. This consumes the
   pending proposal and records a one-time approval bound to `(target, hash)`.
4. `apply` the target's `upgrade(admin, hash)`. The target consumes the approval
   through `UpgradeManager.consume_upgrade` and updates its wasm only if the
   target, hash and authorization all match; storage and the initialization
   guard are preserved.
5. `cancel` clears a pending proposal or unconsumed approval at any point before
   `apply`. Re-proposing replaces the pending proposal and restarts the delay.

```bash
# Admin signer for UpgradeManager and the target contract (Testnet).
export UPGRADE_SOURCE_SECRET=S...
pnpm contracts:build

pnpm upgrade:testnet link paymentRouter
pnpm upgrade:testnet propose paymentRouter packages/contracts/target/wasm32v1-none/release/wpay_payment_router.wasm
# wait until the timelock has elapsed (or cancel/re-propose)
pnpm upgrade:testnet execute paymentRouter
pnpm upgrade:testnet apply paymentRouter packages/contracts/target/wasm32v1-none/release/wpay_payment_router.wasm
pnpm upgrade:testnet status paymentRouter
```

`DEPLOYMENTS_FILE` selects another deployment record, `STELLAR_RPC_URL` and
`STELLAR_NETWORK_PASSPHRASE` select the network, and `pnpm upgrade:testnet`
loads the SDK from `apps/api/node_modules`. The script defaults to Testnet and
signs locally with the provided secret. For production, do not use a hot admin
secret: perform the equivalent `propose`, `execute`, and target `upgrade` calls
through the multisig/offline signing ceremony in
[KEY_MANAGEMENT.md](KEY_MANAGEMENT.md), keeping the production delay at least
48–72 hours. `cancel` requires the `UpgradeManager` admin and is the containment
step if an unexpected proposal or approval appears. The manager itself upgrades
with `propose(..., upgradeManagerId, hash)` → `execute` →
`apply upgradeManager <hash>` (which calls `upgrade_self`). Rehearse the flow
(including wrong-target, early, cancelled, stale and wrong-hash rejections) on
Testnet before Mainnet.

### Production

Deploy each contract with the Stellar CLI using an account you control:

```bash
stellar contract deploy \
  --wasm packages/contracts/target/wasm32v1-none/release/wpay_payment_router.wasm \
  --source <admin-identity> --network testnet
```

Then initialize roles and configuration in dependency order:
`role-manager` → `configuration-manager` → `fee-manager` →
`merchant-registry` → `emergency-pause` → `treasury-vault` → operational
contracts. Configure `upgrade-manager` with the production delay and call
`set_upgrade_manager(admin, upgradeManagerId)` on every other contract so the
controlled upgrade path is active; verify `upgrade_manager()` on each target.
Record every contract id and the transaction hash. Verify with
`stellar contract invoke --id <id> -- get_admin` (or the equivalent read call)
before trusting the id.

Do **not** publish ids until you have verified them on a block explorer.

**Storage TTL.** The contracts extend their own storage on use (see
[CONTRACTS.md](CONTRACTS.md#storage-ttl)), but contracts deployed before that
change must be upgraded through `upgrade-manager` or redeployed to get it;
after the new wasm is live, verify the hashes with
`scripts/verify-testnet-deployments.cjs`. Schedule a keep-alive job that calls
`extend_ttl` on every contract and `extend_merchant_ttl` for active merchants
at least weekly, and alert if any call fails with an archived entry.

## 2. Database

```bash
pnpm db:migrate     # prisma migrate deploy
```

Run migrations before rolling pods. Take a backup first; a failed migration is
not automatically reversible. Seed only the first time. The repository currently
has 22 migrations: `0008_settlement_automation` adds settlement batch/entry
columns and indexes, `0009_payment_links` adds payment links plus the nullable
`Invoice.paymentLinkId` link, `0010_notification_events` adds notification
event metadata, the dedupe key and inbox indexes (`type`, `entityType`,
`entityId`, `metadata`, `dedupeKey`), `0010_refresh_token_rotated_at` adds
`RefreshToken.rotatedAt`, `0011_settlement_terminal_at` adds
`SettlementWindow.terminalAt` and a retry index,
`20261218000000_settlement_terminal_and_indexer_gap` adds
`SettlementWindow.autoRetryable` plus the `IndexerGap` table,
`20261219000000_webhook_delivery_deduplication` adds a unique
`WebhookDelivery.dedupeKey`, `20261219000000_webhook_secret_encryption` adds
versioned encrypted webhook-secret fields, nullable plaintext `secret` and
soft-delete metadata, `20261220000000_data_retention_archives` adds the
`IndexedEventArchive` table and retention indexes,
`20261221000000_authoritative_fee_tracking` adds `Payment.quotedFee` and
`Payment.feeDrift`, `20261222000000_account_lifecycle` adds
`User.emailVerifiedAt` and the `AccountToken` table, and
`20261223000000_api_key_scopes_and_pending_states` backfills `ApiKey.scopes`
with read-only defaults and adds `PENDING` subscription/settlement states,
`20261224000000_indexer_failure_resolution` adds nullable
`IndexerFailure.resolvedBy` and `IndexerFailure.resolutionNote`,
`20261224000100_user_token_version` adds `User.tokenVersion` with a default of
0, and `20261225000000_refund_executed_status` adds `EXECUTED` to
`RefundStatus` for on-chain execution tracking.
These migrations are additive. The hosted Vercel/Neon
deployment was last migrated at 7, so all fifteen post-0007 migrations are
pending; run `pnpm db:migrate` against Neon before deploying the API code that
uses them. The API encrypts legacy webhook secrets and clears their plaintext
values in bounded startup batches. For this migration, configure the active key
first, pause webhook writes/workers on the old API version, apply the migration,
then deploy the new version and wait for startup backfill to finish before
resuming workers. Verify no legacy plaintext remains with
`SELECT COUNT(*) FROM "WebhookEndpoint" WHERE "secret" IS NOT NULL;`.

Migration 0008 was validated locally on 2026-11-22 against PostgreSQL 16 through
the real Prisma runner: migrations 0001–0007 were deployed, representative
merchant/payment/invoice/window/entry rows were inserted, then 0008 was deployed
with `prisma migrate deploy`. Every row count and pre-existing value was
unchanged; the new columns received their documented defaults; the
`Payment_settlementWindowId_fkey` link enforced references and set the column
to `NULL` on window deletion; duplicate `batchKey` values were rejected while
multiple `NULL`s were allowed; and `prisma migrate diff` reported
`No difference detected` between the migrated database and `schema.prisma`.
The migration is additive only (no drops or renames) and uses constructs
supported by Neon Postgres. Its `CREATE INDEX` statements take a normal write
lock, so apply it during a low-traffic window.

Apply it to Neon with the owner connection string; this requires credentials and
authorization that are not available in this workspace:

```bash
DATABASE_URL='postgresql://<owner>@<neon-host>/<db>?sslmode=require' pnpm db:migrate
```

Then confirm 22 applied migrations and redeploy the API before calling any
settlement-automation or payment-link/asset endpoint. Do not mark the hosted
migration complete until that command succeeds and the deployed API stops
returning `404` for the new routes.

`DATABASE_URL=... pnpm db:backup` writes a custom-format dump, validates its
archive TOC when `pg_restore` is installed (otherwise warns), and writes a
`.sha256` sidecar;
`pnpm db:restore-drill <dump>` restores it into a scratch database and compares
every public table plus applied migrations. Both scripts normalize the URL
through `scripts/pg-url.mjs`, which removes Prisma-only parameters such as
`schema=public` before invoking libpq while preserving TLS settings and
percent-encoded credentials. The daily workflow in
`.github/workflows/backup.yml` does both and fails closed on mismatch, and
refuses to upload a plaintext production dump.

The production workflow requires two **environment** secrets on the
`production` environment: `DATABASE_URL` and `BACKUP_GPG_PASSPHRASE` (symmetric
AES-256, also used by the verify job). Configure them with
`gh secret set DATABASE_URL --env production` and
`gh secret set BACKUP_GPG_PASSPHRASE --env production`, restrict the environment
to `main`, then run `gh workflow run backup.yml --ref main`. Do not run the
workflow until both secrets exist; it fails at preflight and opens a
deduplicated failure issue. As of 2026-11-23 the environment exists but has no
protection rules, and the secret names are not readable with the current token.
Scheduled run `45158391099` (commit `66d3fac`) failed at preflight with both
secret errors; its `restore-drill` job separately failed because
`?schema=public` was passed to `pg_dump`. That URL bug is fixed and covered by
`pnpm test:scripts`, and `verify-backup` now declares the `production`
environment. No successful production run exists yet. The local encrypted drill
passed on 2026-11-23 with the PostgreSQL 16 client (checksum and TOC verified,
all 21 public tables, eight migrations, 1s restore), but a local drill is not
production evidence. Full steps and acceptance criteria are in
[docs/DISASTER_RECOVERY.md](DISASTER_RECOVERY.md#enabling-production-backups).

For a manual encrypted off-site copy, export `BACKUP_GPG_RECIPIENT` (public key)
or `BACKUP_GPG_PASSPHRASE` before running the backup; the script writes
`<dump>.gpg`, removes the plaintext and checksums the ciphertext. Upload only
the ciphertext plus `.sha256` to storage in a different account/region; keep the
private key/passphrase offline. Set `BACKUP_RETENTION_DAYS` to prune old
`wpay-*` artifacts. Managed Postgres PITR is still required for RPO in minutes.

### Release workflow inputs and gates

The manual `Deploy` workflow (`.github/workflows/deploy.yml`) takes these
inputs:

| Input | Meaning |
| --- | --- |
| `commit_sha` | Required full 40-character Git SHA of the release commit. |
| `environment` | `staging` or `production` (environment-gated). |
| `use_existing_images` | Boolean. Deploy already-built, signed images for `commit_sha` without rebuilding (rollback/hotfix). |
| `break_glass` | Boolean. Emergency bypass of the CI/security gate only; provenance checks still run. |
| `break_glass_approval` | Required when `break_glass` is true: the approving maintainer and reference, recorded in the run summary. |

Gates, in order, all fail closed before any later job runs:

1. **Input binding.** `commit_sha` must be a full 40-character SHA. In build
   mode it must equal the checked-out workflow commit; dispatch the workflow
   from that commit. Every job checks out `commit_sha` and verifies `HEAD`
   matches it, so migrations and images come from the same source.
2. **Required checks.** The target commit must have completed, successful
   `ci.yml` and `security.yml` runs. Missing, pending or failed runs stop the
   deploy and the run summary lists each workflow and run URL. The only bypass
   is `break_glass=true` with a non-empty `break_glass_approval`; that bypass,
   the approval text and the actual check statuses are written to the job
   summary and the `deploy-summary.json` artifact.
3. **No tag overwrite.** Build mode tags images with the commit SHA only and
   refuses to push if any of the five image tags already exists in GHCR. Use
   `use_existing_images=true` to deploy previously built images for that commit.
4. **Signatures and provenance.** Images are signed keylessly and have build
   provenance attestations. Before migration or deploy, the workflow resolves
   each tag to its `sha256` digest and verifies `cosign verify`,
   `cosign verify-attestation` (SLSA provenance binds the digest to the
   repository, `.github/workflows/deploy.yml` and `commit_sha`) and
   `gh attestation verify`. A tag or digest without matching provenance stops
   the run.
5. **Database safety.** Production only: `backup.yml` succeeded on `main` in the
   last 24 hours. If it did not, run `gh workflow run backup.yml` and deploy
   again. `prisma migrate status` must report an up-to-date schema or only
   pending migrations; drift, a failed migration or an unreachable database
   stops the job. Do not edit an applied migration.
6. **Immutable deploy and audit record.** Helm deploys the verified digests
   (`image.digests.*`), not mutable tags. The job summary and
   `deploy-summary.json` artifact record the commit, check run URLs, image
   digests, cosign verification result, migration result, Helm revision, smoke
   result and any break-glass approval.

## 3. Images

```bash
docker build -f infra/docker/api.Dockerfile -t ghcr.io/<org>/wpay-api:<sha> .
docker build -f infra/docker/indexer.Dockerfile -t ghcr.io/<org>/wpay-indexer:<sha> .
docker build -f infra/docker/next.Dockerfile --build-arg APP=web \
  --build-arg NEXT_PUBLIC_API_URL=https://api.<your-domain> \
  -t ghcr.io/<org>/wpay-web:<sha> .
docker build -f infra/docker/next.Dockerfile --build-arg APP=merchant-dashboard \
  --build-arg NEXT_PUBLIC_API_URL=https://api.<your-domain> \
  -t ghcr.io/<org>/wpay-merchant-dashboard:<sha> .
docker build -f infra/docker/next.Dockerfile --build-arg APP=admin-dashboard \
  --build-arg NEXT_PUBLIC_API_URL=https://api.<your-domain> \
  -t ghcr.io/<org>/wpay-admin-dashboard:<sha> .
```

`NEXT_PUBLIC_API_URL` must be present at `next build` time: Next.js inlines it
into the browser bundle, and setting it later on a container has no effect. The
Dockerfile fails the build when the argument is missing. Use the same public
API origin that the API will use for `API_PUBLIC_URL`; every browser origin
that loads the apps must be listed in `CORS_ORIGINS`.

The deploy workflow builds and pushes these tagged with the full commit SHA,
attaches build provenance and SBOM attestations, signs them keylessly, verifies
every digest and deploy Helm from a protected environment using `@sha256:...`
digests. The workflow refuses to reuse an existing tag from another run.

### Single-host Docker Compose

For a VM or dedicated host, the repository includes a production stack with
Postgres, password-protected Redis, a one-shot migration job, the API, the
indexer and Caddy for automatic HTTPS:

```bash
cp .env.production.example .env.production
# edit every value: API_DOMAIN, POSTGRES_PASSWORD, REDIS_PASSWORD, JWT_SECRET,
# CORS_ORIGINS, contract ids, SOROBAN_SOURCE_SECRET if used
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build
docker compose --env-file .env.production -f docker-compose.prod.yml ps
```

`API_DOMAIN` must already resolve to the host and ports 80/443 must be open;
Caddy obtains and renews the certificate. Postgres and Redis are not published
outside the Compose network. The `migrate` service must exit 0 before the API
and indexer start. Back up `postgres-data` and keep `.env.production` out of
version control.

### Background worker

`node dist/worker.js` (the `worker` service in `docker-compose.prod.yml`) runs
webhook delivery, invoice expiry, an indexer pass and settlement automation in a
loop, without depending on requests or a schedule.

| Variable | Default | Meaning |
| --- | --- | --- |
| `WORKER_INTERVAL_MS` | `15000` | Pause between passes |
| `WORKER_PORT` | `4200` | Port for `/health` and `/metrics` |

`/health` returns `503` when no pass has completed for five minutes (or three
intervals, if longer). On `SIGTERM` the worker finishes the pass in flight and
exits, so give it a generous stop timeout. Set `WEBHOOK_WORKER=off` on the API
when the worker is deployed. Where the worker runs, the maintenance endpoint is
only a catch-up and can be left unscheduled. Serverless-only deployments still
need the schedule. Helm and Kubernetes manifests do not include the worker yet.

## 4. Kubernetes

```bash
kubectl create namespace wpay
kubectl -n wpay create secret generic wpay-secrets \
  --from-literal=DATABASE_URL="..." \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)" \
  --from-literal=WEBHOOK_SECRET_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  --from-literal=WEBHOOK_SECRET_KEY_VERSION=v1
helm upgrade --install wpay helm/wpay -n wpay \
  --set image.registry=ghcr.io/<org> --set image.tag=<sha> \
  --set config.API_PUBLIC_URL=https://api.<your-domain> \
  --set config.WEB_PUBLIC_URL=https://pay.<your-domain> \
  --set config.CORS_ORIGINS=https://pay.<your-domain>,https://merchant.<your-domain> \
  --set ingress.apiHost=api.<your-domain> --set ingress.webHost=pay.<your-domain>
```

For an immutable deploy, set a digest per image (it takes precedence over the
tag):

```bash
helm upgrade --install wpay helm/wpay -n wpay \
  --set image.registry=ghcr.io/<org> \
  --set image.digests.api=sha256:<digest> \
  --set image.digests.indexer=sha256:<digest> \
  --set image.digests.web=sha256:<digest> \
  --set config.API_PUBLIC_URL=https://api.<your-domain> \
  --set config.WEB_PUBLIC_URL=https://pay.<your-domain> \
  --set config.CORS_ORIGINS=https://pay.<your-domain>,https://merchant.<your-domain> \
  --set ingress.apiHost=api.<your-domain> --set ingress.webHost=pay.<your-domain>
```

The deploy workflow writes a values file with `image.digests` for all five
images and passes it with `--values`; it does not rely on mutable tags.

The chart defaults are deliberate `configuration-required.invalid` sentinels:
`helm lint` and `helm template` fail until real hosts are supplied, so a
half-configured release cannot be rendered. `helm/wpay/values-production.yaml`
is the documented sample values file referenced by
`gitops/apps/wpay-api.yaml`; its `*.wpay.test` hosts exist only so the example
renders and boots in a smoke test. Replace them with real public HTTPS origins
before syncing the Argo CD Application.

`k8s/` contains plain manifests if Helm is not used, but they are not drop-in
equivalents: replace the sample `*.wpay.test` hosts in `configmap.yaml` and
`ingress.yaml`, pin the images to a signed release, and build the frontend
images with the `--build-arg NEXT_PUBLIC_API_URL=<public API origin>` shown
above. No `NEXT_PUBLIC_API_URL` is injected at runtime.

### Merchant and admin dashboards on Kubernetes

The deploy workflow builds, signs and verifies `wpay-merchant-dashboard` and
`wpay-admin-dashboard` next to the other images. The chart leaves them off; to
deploy one, set `enabled: true` and its `host` under `dashboards` in
`helm/wpay/values.yaml`, which the workflow deploys from:

```yaml
dashboards:
  merchant-dashboard:
    enabled: true
    host: merchant.<your-domain>
```

`NEXT_PUBLIC_API_URL` is compiled into each dashboard image at build time (see
the commands above), and the dashboard origin must be listed in
`CORS_ORIGINS`. Setting it as a runtime environment variable on the Deployment
is unsupported. The raw `k8s/` manifests do not include the dashboards.

## 5. Post-deploy verification

The deploy workflow runs `node scripts/smoke-deploy.mjs`, which requires
readiness (`200` with `ready: true`), `/v1/assets` to answer `200`, and the
settlement automation route to refuse anonymous callers with `401` or `403`. A
`404` means an older build is still serving. Run it by hand against any origin
with `node scripts/smoke-deploy.mjs https://api.<your-domain>`. It does not yet
check a build identifier or the frontends.

```bash
curl https://api.<your-domain>/v1/health
curl https://api.<your-domain>/v1/health/ready
curl https://api.<your-domain>/v1/health/metrics | head
```

Expected: `/v1/health` returns `database: "up"`, `soroban: "up"` (the API calls
`getLatestLedger`; `not_configured` when no contracts are configured) and
`contracts` listing all 16 ids. `/v1/health/ready` returns `200` with
`ready: true` only when both Postgres and Soroban RPC answer; otherwise it
returns `503`. If contracts are empty, stop: the deployment is incomplete and
payment intents will return 503.

`/v1/health/metrics` also exposes the settlement automation series described in
[SETTLEMENT.md](SETTLEMENT.md#metrics): eligible payments, pending batches and
their age, run outcomes, retries by bounded reason, execution duration,
reconciliation failures, automation mode and API-side indexer freshness. Alert
rules for a two-hour backlog, batches in backoff and reconciliation
inconsistencies are in `monitoring/alerts.yml`. The hosted API only returns these
series after this code is deployed; the 2026-11-22 hosted build does not.

Operator checks:

```bash
curl -H "Authorization: Bearer <admin-jwt>" https://api.<your-domain>/v1/admin/indexer/status
curl -H "Authorization: Bearer <admin-jwt>" https://api.<your-domain>/v1/admin/indexer/failures
curl -H "Authorization: Bearer <admin-jwt>" https://api.<your-domain>/v1/admin/indexer/consistency
```

Indexer unresolved failures also appear in its `/health` (`degraded`) and
`wpay_indexer_unresolved_failures`. Review a failure before resolving it; the
resolve endpoint is audit-logged. Historical replay is
`POST /v1/admin/indexer/replay` with `{"contract":"...","fromLedger":123}`; it is
bounded by `maxPages` and audit-logged.

Settlement batches can still be created with `POST /v1/settlements/batches`
(1–20 entries, capped because a 50-entry execute exceeded the local Soroban
budget; `SettlementManager.MAX_ENTRIES` enforces the same 20-entry cap on chain)
and advanced through link/intents/execute. Automatic settlement is
opt-in and must be configured deliberately:

```bash
SETTLEMENT_AUTOMATION=off          # default: no automatic batches
SETTLEMENT_OPERATOR_ADDRESS=G...   # or derive it from SOROBAN_SOURCE_SECRET
SETTLEMENT_HOLD_HOURS=24
SETTLEMENT_MAX_ENTRIES=20
SETTLEMENT_MAX_STEPS=5
SETTLEMENT_RETRY_MINUTES=30
SETTLEMENT_DELAY_ALERT_MINUTES=120
```

`prepare` creates batches from due payments; `execute` additionally requires
`SOROBAN_SOURCE_SECRET` and signs `open/add/close/execute` as the operator. The
maintenance endpoint runs it after the indexer pass. Start with `prepare` and a
supervised `POST /v1/admin/settlements/run` before enabling `execute`. After a
failure, inspect `GET /v1/admin/settlements/automation` and only then clear the
backoff with `POST /v1/admin/settlements/:id/retry` (ADMIN). Check
`GET /v1/admin/settlements/reconciliation` after the first run.

Then exercise one real payment on testnet end to end, with a small amount, and
confirm the indexer writes the settled payment. Only after that should mainnet
be considered, and only with real funds you can afford to lose.

## 5a. Monitoring

`monitoring/docker-compose.monitoring.yml` adds Prometheus and Alertmanager to
the single-host Compose stack. Put the receiver's webhook URL in a file outside
the repository that the container user can read, then start both stacks:

```bash
ALERT_WEBHOOK_URL_FILE=/etc/wpay/alert-webhook-url \
  docker compose --env-file .env.production \
  -f docker-compose.prod.yml -f monitoring/docker-compose.monitoring.yml up -d
```

On Kubernetes or a managed service, load `monitoring/alerts.yml` as it is and
mount the receiver URL at `/run/secrets/alert_webhook_url`. CI runs
`promtool check rules` and `amtool check-config`. A test alert and an RPC outage
drill have not been performed.

## 5b. Frontends

Point each Vercel project at the API and list every origin in `CORS_ORIGINS`.
The full procedure and exact values are in [VERCEL.md](VERCEL.md). Remember that
`NEXT_PUBLIC_API_URL` is baked into the bundle, so changing it requires a new
deployment.

## 5c. Current Vercel deployment

The API is deployed at https://wpay-api-six.vercel.app (project `wpay-api`) with
Neon Postgres, Upstash Redis and all 16 Testnet contract ids. The three
frontends are rebuilt against it. `GET /v1/health` and `/v1/health/ready` were
verified against the live database and Soroban RPC on 2026-11-13.

Serverless functions are request-scoped, so two long-running processes cannot
stay resident on Vercel:

- the webhook delivery worker (the Vercel deployment sets `WEBHOOK_WORKER=off`);
- the contract-event indexer (`apps/indexer`), which keeps the operational
  projection in sync with on-chain state.

To keep both making progress without a worker host, two schedulers call the
same endpoint: `vercel.json` schedules a daily cron (`0 2 * * *`) and
`.github/workflows/maintenance.yml` runs every 15 minutes (GitHub may delay
scheduled runs under load). Run `gh workflow run maintenance.yml` for an
immediate pass. `GET /v1/internal/maintenance` is disabled unless
`CRON_SECRET` is set in both Vercel and the GitHub repository secrets, and only
accepts `Authorization: Bearer $CRON_SECRET`; it drains up to 50 due webhook
deliveries, runs one indexer pass over every configured contract from the
stored cursors, runs settlement automation in the configured mode
(`off` by default), and executes bounded data-retention batches. Retention
counts and per-table errors are returned in the maintenance result; start with
`RETENTION_DRY_RUN=1` and follow [DATA_RETENTION.md](DATA_RETENTION.md) before
enabling deletion. Event archival preserves replay identities. All operations
are idempotent, so overlapping runs are safe.
The repository secret is configured and a manual dispatch on 2026-11-13
returned `ok:true` across all 16 contracts. The hosted function predates the
settlement-automation code and migrations 0008/0009, so those steps only take
effect after the owner redeploys and migrates. Re-checks on 2026-11-30 and
2026-12-04 confirmed the stale build: `GET /v1/admin/settlements/automation`,
`/v1/assets` and `/v1/payment-links/...` return `404`, while `/v1/health` and
`/v1/health/ready` remain `200` with 16/16 contracts. Lag is minutes rather than the day
a Vercel-only cron would leave; real-time behaviour still needs the
Compose/Kubernetes workers. Health still reports
`database: "up"` because it checks the connection, not worker liveness. Refund
approval records the decision even when the on-chain refund id is not indexed
yet; once the indexer links it, `POST /v1/refunds/:id/approve-transaction`
returns the settlement-wallet approval transaction (`409 REFUND_NOT_LINKED`
before the link exists). See [VERCEL.md](VERCEL.md) for the build layout.

## 6. Rollback and hotfix

Use the same `Deploy` workflow so provenance and (where applicable) CI gates
still apply:

1. Pick the full 40-character SHA of the release to restore. Images built by
   this workflow already exist in GHCR under that commit tag with signed
   provenance.
2. Dispatch from `main` with `use_existing_images=true` and that `commit_sha`.
   The workflow checks out the old commit for migrations and deploy, resolves
   the existing images to digests, verifies signatures and provenance against
   that commit, and runs the production database gates before Helm deploys the
   digests. It does not rebuild or overwrite tags.
3. For a hotfix, commit the fix, wait for `ci.yml` and `security.yml` to pass on
   that exact commit, then dispatch a build deploy with its full SHA.

```bash
gh workflow run deploy.yml --ref main \
  -f commit_sha=<previous-full-sha> \
  -f environment=production \
  -f use_existing_images=true
```

`helm rollback wpay -n wpay` is an emergency cluster-only fallback when the
workflow cannot run; it rolls back the Helm revision manifest (which references
immutable digests) but leaves the audit flow and provenance re-verification to
the next workflow run. Record any manual rollback in
[DEPLOYMENT_VERIFICATION.md](DEPLOYMENT_VERIFICATION.md).

Emergency bypass: if CI/security checks for the target commit are red or
missing and a release cannot wait, dispatch with `break_glass=true` and a
`break_glass_approval` naming the approving maintainer and reference (for
example an issue or incident number). The bypass applies only to the
CI/security gate; input binding, signature and provenance verification,
backup safety and digest deployment are still mandatory. This also covers a
rollback whose original CI/security runs have aged out of retention. The
approval and check statuses are recorded in the run summary and
`deploy-summary.json`.

Database rollback is a restore, not a down-migration — write a restore drill
before you need it.

See [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md).
