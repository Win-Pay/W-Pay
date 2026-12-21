# Database migrations

This is the single source of truth for the Prisma migration set and the
post-migration verification checklist. Operational docs (`INSTALL.md`,
`DEPLOYMENT.md`, `VERCEL.md`, `API.md`) link here instead of restating counts.

## Repository state

The repository contains **22 migrations** in
`packages/database/prisma/migrations/`:

| Migration | Purpose |
| --- | --- |
| `0001_init` | Base schema (users, merchants, payments, invoices, escrows, refunds, subscriptions, settlement windows, webhooks, audit logs, indexer events/checkpoints) |
| `0002_blockchain_links` | Contract ids, transaction hashes and unique links on payments/invoices/refunds/escrows/subscriptions |
| `0003_event_index_text` | Store opaque Soroban event paging tokens as text |
| `0004_indexer_failures` | Durable indexer dead-letter table |
| `0005_settlement_batches` | Durable settlement entries and unique token/period window key |
| `0006_refresh_tokens` | Hashed refresh-token families with rotation/revocation |
| `0007_indexer_cursor` | Persist the Soroban RPC paging cursor on checkpoints |
| `0008_settlement_automation` | Automatic settlement claim columns on `Payment`, retry/backoff and idempotency (`batchKey`) columns on `SettlementWindow`, `paymentCount`/`updatedAt` on `SettlementEntry`, supporting indexes and the `Payment.settlementWindowId` foreign key |
| `0009_payment_links` | `PaymentLink` table with unique `slug`, merchant foreign key, and nullable `Invoice.paymentLinkId` foreign key/index |
| `0010_notification_events` | Notification inbox metadata (`type`, `entityType`, `entityId`, `metadata`, unique `dedupeKey`) and inbox indexes |
| `0010_refresh_token_rotated_at` | Nullable `RefreshToken.rotatedAt` timestamp for concurrency-safe refresh-token rotation (`#119`) |
| `0011_settlement_terminal_at` | Nullable `SettlementWindow.terminalAt` to park non-retryable settlement failures and a matching retry index |
| `20261218000000_settlement_terminal_and_indexer_gap` | `SettlementWindow.autoRetryable` with retry index and the durable `IndexerGap` table for RPC retention gaps |
| `20261219000000_webhook_delivery_deduplication` | Nullable `WebhookDelivery.dedupeKey` with a unique index for idempotent delivery creation |
| `20261219000000_webhook_secret_encryption` | Versioned encrypted webhook-secret columns (`secretCiphertext`, `secretIv`, `secretTag`, `secretKeyVersion`, `previousSecret*`, `previousSecretExpiresAt`), nullable legacy `secret` and `WebhookEndpoint.deletedAt` soft-delete index |
| `20261220000000_data_retention_archives` | Durable `IndexedEventArchive` table and retention indexes on `RefreshToken`, `WebhookDelivery`, `IndexedEvent`, `Notification` and `WalletNonce` |
| `20261221000000_authoritative_fee_tracking` | `Payment.quotedFee` and `Payment.feeDrift` to record the captured quote and settlement fee divergence |
| `20261222000000_account_lifecycle` | `User.emailVerifiedAt` (backfilled from `createdAt`) and the `AccountToken` table for email-verification and password-reset tokens |
| `20261223000000_api_key_scopes_and_pending_states` | `ApiKey.scopes` backfilled with read-only defaults and `PENDING` added to `SubscriptionStatus` and `SettlementStatus` |
| `20261224000000_indexer_failure_resolution` | Nullable `IndexerFailure.resolvedBy` and `IndexerFailure.resolutionNote` so resolving a failure no longer overwrites the original `reason` |
| `20261224000100_user_token_version` | `User.tokenVersion` (default `0`) embedded in access tokens and incremented on logout-all, refresh-token reuse and password change |
| `20261225000000_refund_executed_status` | Adds `EXECUTED` to `RefundStatus` so on-chain execution is tracked separately from off-chain approval |

Migrations after 0007 are additive (`0008_settlement_automation`,
`0009_payment_links`, `0010_notification_events`, `0010_refresh_token_rotated_at`,
`0011_settlement_terminal_at`, `20261218000000_settlement_terminal_and_indexer_gap`,
`20261219000000_webhook_delivery_deduplication`, `20261219000000_webhook_secret_encryption`,
`20261220000000_data_retention_archives`, `20261221000000_authoritative_fee_tracking`,
`20261222000000_account_lifecycle`, `20261223000000_api_key_scopes_and_pending_states`,
`20261224000000_indexer_failure_resolution`, `20261224000100_user_token_version` and
`20261225000000_refund_executed_status`):
they add nullable columns, columns with defaults, tables, indexes, enum values and
foreign keys; they do not drop or rename existing data. The two settlement migrations
replace the `SettlementWindow` retry index with equivalent broader indexes. The
account-lifecycle migration backfills `User.emailVerifiedAt` from `createdAt`, and
the API-key migration backfills existing keys with the read-only scope defaults.

## Hosted rollout status

The hosted Neon database was last migrated at **7 migrations**
(`0001`–`0007`). All fifteen migrations after it — `0008_settlement_automation`,
`0009_payment_links`, `0010_notification_events`,
`0010_refresh_token_rotated_at`, `0011_settlement_terminal_at`,
`20261218000000_settlement_terminal_and_indexer_gap`,
`20261219000000_webhook_delivery_deduplication`, `20261219000000_webhook_secret_encryption`,
`20261220000000_data_retention_archives`, `20261221000000_authoritative_fee_tracking`,
`20261222000000_account_lifecycle`, `20261223000000_api_key_scopes_and_pending_states`,
`20261224000000_indexer_failure_resolution`, `20261224000100_user_token_version` and
`20261225000000_refund_executed_status` — are **pending** on hosted
until the owner runs `pnpm db:migrate` against the unpooled Neon connection
string and redeploys the Vercel API. The hosted API currently predates the
settlement-automation, payment-link, asset-registry and notification-event
routes; `GET /v1/assets` and `GET /v1/admin/settlements/automation` returned
`404` on 2026-12-04 (see
[DEPLOYMENT_VERIFICATION.md](DEPLOYMENT_VERIFICATION.md)).

Historical dated reports (for example `docs/AUDIT.md`,
`docs/FINAL-ENGINEERING-REPORT.md`, `docs/TESTNET_VERIFICATION.md` and the
2026-11-23 drill notes in `DEPLOYMENT.md`) describe state as of their date and
are not current migration counts.

## Applying migrations

Always take a backup/snapshot first. On a fresh checkout:

```bash
pnpm db:generate
pnpm db:migrate          # prisma migrate deploy: applies all 22 migrations
```

To migrate a hosted database (owner credentials required; never commit them):

```bash
DATABASE_URL='postgresql://<owner>@<neon-host>/<db>?sslmode=require' pnpm db:migrate
```

## Post-migration verification checklist

Run every step after `prisma migrate deploy` and before exposing traffic or
calling smoke tests. Replace `$DATABASE_URL` and `$API` (for example
`https://wpay-api-six.vercel.app`) with the target environment.

### 1. Confirm `prisma migrate deploy` applied all 22 migrations

```bash
pnpm --filter @wpay/database exec prisma migrate status
```

Expected: `Database schema is up to date!` and all 22 migrations listed as
applied (no pending migrations).

For a direct database check (works against Neon or local PostgreSQL):

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
SELECT count(*) AS applied_migrations
FROM "_prisma_migrations"
WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
-- expected: 22

SELECT migration_name, finished_at
FROM "_prisma_migrations"
WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
ORDER BY migration_name;
-- expected: 0001_init through 20261225000000_refund_executed_status
SQL
```

### 2. Verify `0008_settlement_automation` tables, columns, indexes and FK

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
SELECT table_name, column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (
    (table_name = 'Payment' AND column_name IN ('settlementWindowId', 'settlementAmount'))
    OR (table_name = 'SettlementEntry' AND column_name IN ('paymentCount', 'updatedAt'))
    OR (table_name = 'SettlementWindow' AND column_name IN (
      'alertedAt', 'attempts', 'auto', 'batchKey', 'lastAttemptAt',
      'lastError', 'nextAttemptAt', 'updatedAt'
    ))
  )
ORDER BY table_name, column_name;
-- expected: 12 rows; auto=false, attempts=0, paymentCount=0, updatedAt default CURRENT_TIMESTAMP

SELECT indexname
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN (
    'Payment_merchantId_settlementWindowId_idx',
    'Payment_status_settlementWindowId_idx',
    'SettlementWindow_batchKey_key'
  )
ORDER BY indexname;
-- expected: 3 rows (SettlementWindow_batchKey_key is unique); the retry index
-- created by 0008 was replaced by 0011 and 20261218000000, verified in step 5

SELECT conname
FROM pg_constraint
WHERE conname = 'Payment_settlementWindowId_fkey';
-- expected: 1 row (ON DELETE SET NULL)
SQL
```

### 3. Verify `0009_payment_links` tables, columns, indexes and FK

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
SELECT to_regclass('public."PaymentLink"') AS payment_link_table;
-- expected: PaymentLink

SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'PaymentLink'
ORDER BY ordinal_position;
-- expected: 14 columns (id, merchantId, slug, token, amount, memo, description,
-- active, expiresAt, maxUses, uses, createdById, createdAt, updatedAt)

SELECT column_name, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'Invoice' AND column_name = 'paymentLinkId';
-- expected: 1 row, nullable YES

SELECT indexname
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN ('PaymentLink_slug_key', 'PaymentLink_merchantId_createdAt_idx', 'Invoice_paymentLinkId_idx')
ORDER BY indexname;
-- expected: 3 rows (PaymentLink_slug_key is unique)

SELECT conname
FROM pg_constraint
WHERE conname IN ('PaymentLink_merchantId_fkey', 'Invoice_paymentLinkId_fkey')
ORDER BY conname;
-- expected: 2 rows
SQL
```

If `psql` is not installed, run the same statements with
`pnpm --filter @wpay/database exec prisma db execute --file <file.sql>` or keep
the local `db-restore-drill.sh` comparison for migration-name equality.

### 4. Verify `0010_notification_events` columns and indexes

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'Notification'
  AND column_name IN ('type', 'entityType', 'entityId', 'metadata', 'dedupeKey')
ORDER BY column_name;
-- expected: 5 rows; type is NOT NULL default 'general', metadata is jsonb,
-- dedupeKey/entityType/entityId are nullable

SELECT indexname
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN (
    'Notification_dedupeKey_key',
    'Notification_userId_readAt_idx',
    'Notification_entityType_entityId_idx'
  )
ORDER BY indexname;
-- expected: 3 rows (Notification_dedupeKey_key is unique)
SQL
```

Existing notification rows must remain readable with `type = 'general'`; new
lifecycle events populate `type`, `entityType`, `entityId`, JSON metadata and a
unique `dedupeKey` (duplicate keys are rejected).

### 5. Verify the latest settlement, indexer-gap and refund lifecycle migrations

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
SELECT table_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (
    (table_name = 'RefreshToken' AND column_name = 'rotatedAt')
    OR (table_name = 'SettlementWindow' AND column_name IN ('terminalAt', 'autoRetryable'))
  )
ORDER BY table_name, column_name;
-- expected: 3 rows (all nullable except autoRetryable, default true)

SELECT to_regclass('public."IndexerGap"') AS indexer_gap_table;
-- expected: IndexerGap

SELECT indexname
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN (
    'SettlementWindow_auto_status_terminalAt_nextAttemptAt_idx',
    'SettlementWindow_auto_status_autoRetryable_nextAttemptAt_idx',
    'IndexerGap_contractId_requestedStartLedger_retainedOldestLe_key'
  )
ORDER BY indexname;
-- expected: 3 rows

SELECT e.enumlabel
FROM pg_enum e
JOIN pg_type t ON t.oid = e.enumtypid
WHERE t.typname = 'RefundStatus'
ORDER BY e.enumsortorder;
-- expected: PENDING, APPROVED, REJECTED, EXECUTED
SQL
```

### 6. Smoke-check the runtime before the full payment test

Set `API` to the deployed origin and `ADMIN_JWT` to an ADMIN/OPERATOR token
(never paste secrets into tickets or logs):

```bash
API=https://wpay-api-six.vercel.app

# Core health and contract configuration
curl -sS "$API/v1/health" | jq '{status, database, soroban}'
curl -sS -o /dev/null -w '%{http_code}\n' "$API/v1/health/ready"       # expected 200

# Routes introduced after the 7-migration hosted build must not 404
curl -sS -o /dev/null -w '%{http_code}\n' "$API/v1/assets"             # expected 200
curl -sS -H "Authorization: Bearer $ADMIN_JWT" \
  -o /dev/null -w '%{http_code}\n' "$API/v1/admin/settlements/automation"  # expected 200
curl -sS -o /dev/null -w '%{http_code}\n' "$API/v1/health/metrics"    # expected 200
# Metrics include settlement automation series and API-side indexer freshness
```

Payment-link and public-invoice endpoints exercise `0009_payment_links`
end to end. Create a link with a merchant session (`$MERCHANT_JWT`), then read
it publicly, redeem it into a fresh invoice, and look up that invoice:

```bash
LINK=$(curl -sS -X POST "$API/v1/payment-links" \
  -H "Authorization: Bearer $MERCHANT_JWT" -H "Content-Type: application/json" \
  -d '{"token":"native","amount":"1000000","memo":"migration smoke","slug":"migration-smoke"}')
SLUG=$(echo "$LINK" | jq -r '.slug')
curl -sS -o /dev/null -w '%{http_code}\n' "$API/v1/payment-links/public/$SLUG"  # expected 200
INVOICE=$(curl -sS -X POST "$API/v1/payment-links/public/$SLUG/redeem")
NUMBER=$(echo "$INVOICE" | jq -r '.number')
curl -sS -o /dev/null -w '%{http_code}\n' "$API/v1/invoices/public/$NUMBER"     # expected 200
# Optional: deactivate/delete test data through the merchant API when done.
```

Also confirm the hosted `GET /v1/admin/settlements/automation` route and
`/v1/health/metrics` return `200` (not `404`) as recorded in
[DEPLOYMENT_VERIFICATION.md](DEPLOYMENT_VERIFICATION.md). Once all checks pass,
record the deployment date and evidence in `DEPLOYMENTS.md` and update the
hosted row from 7 applied migrations to 22.

## Adding a new migration

1. Add the migration under `packages/database/prisma/migrations/NNNN_name/`.
   Keep changes additive where possible and include defaults for new non-null
   columns on populated tables.
2. Update `packages/database/prisma/schema.prisma` to match.
3. Run `pnpm --filter @wpay/database exec prisma validate` and the migration
   drift/regression suite in `docs/TESTING.md` (`@wpay/database`).
4. Update this file's migration table, counts in `docs/INSTALL.md`,
   `docs/DEPLOYMENT.md`, `docs/VERCEL.md`, `docs/API.md` and `DEPLOYMENTS.md`,
   and extend the verification SQL/checklist for the new tables/columns.
5. `pnpm test:scripts` runs the docs cross-check that operational docs mention
   the latest migration and do not keep stale counts.
