/**
 * Forward-migration and data-preservation regression tests.
 *
 * Runs only through `pnpm test:migrations`, which provisions a disposable
 * PostgreSQL server (or reuses a localhost DATABASE_URL in CI) and sets
 * MIGRATION_TEST_DATABASE_URL. Every run creates and drops its own databases.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, it } from "vitest";

const cwd = process.cwd();
const packageDir = existsSync(join(cwd, "prisma", "schema.prisma"))
  ? cwd
  : resolve(cwd, "packages", "database");
const schemaPath = join(packageDir, "prisma", "schema.prisma");
const migrationsDir = join(packageDir, "prisma", "migrations");
const prismaCli = createRequire(join(packageDir, "package.json")).resolve("prisma/build/index.js");
const connectionString = process.env.MIGRATION_TEST_DATABASE_URL;

const MIGRATIONS = [
  "0001_init",
  "0002_blockchain_links",
  "0003_event_index_text",
  "0004_indexer_failures",
  "0005_settlement_batches",
  "0006_refresh_tokens",
  "0007_indexer_cursor",
  "0008_settlement_automation",
  "0009_payment_links",
  "0010_notification_events",
  "0010_refresh_token_rotated_at",
  "0011_settlement_terminal_at",
  "20261218000000_settlement_terminal_and_indexer_gap",
  "20261219000000_webhook_delivery_deduplication",
  "20261219000000_webhook_secret_encryption",
  "20261220000000_data_retention_archives",
  "20261221000000_authoritative_fee_tracking",
  "20261222000000_account_lifecycle",
  "20261223000000_api_key_scopes_and_pending_states",
  "20261224000000_indexer_failure_resolution",
  "20261224000100_user_token_version",
  "20261225000000_refund_executed_status",
] as const;

const ID = {
  user: "seed_user_1",
  apiKey: "seed_apikey_1",
  merchant: "seed_merchant_1",
  payment: "seed_payment_1",
  invoice: "seed_invoice_1",
  escrow: "seed_escrow_1",
  refund: "seed_refund_1",
  plan: "seed_plan_1",
  subscription: "seed_subscription_1",
  window: "seed_window_1",
  webhook: "seed_webhook_1",
  delivery: "seed_delivery_1",
  audit: "seed_audit_1",
  indexedEvent: "seed_indexed_event_1",
  checkpoint: "seed_checkpoint_1",
  notification: "seed_notification_1",
  nonce: "seed_nonce_1",
  idempotency: "seed_idempotency_1",
  entry: "seed_entry_1",
  failure: "seed_failure_1",
} as const;

const T = "2026-01-02T03:04:05.000Z";


const BASELINE_SEED_IDS: Record<string, string> = {
  User: ID.user,
  ApiKey: ID.apiKey,
  Merchant: ID.merchant,
  Payment: ID.payment,
  Invoice: ID.invoice,
  Escrow: ID.escrow,
  Refund: ID.refund,
  SubscriptionPlan: ID.plan,
  Subscription: ID.subscription,
  SettlementWindow: ID.window,
  WebhookEndpoint: ID.webhook,
  WebhookDelivery: ID.delivery,
  AuditLog: ID.audit,
  IndexedEvent: ID.indexedEvent,
  IndexerCheckpoint: ID.checkpoint,
  Notification: ID.notification,
  WalletNonce: ID.nonce,
  IdempotencyKey: ID.idempotency,
};

const ENUM_COLUMNS: Record<string, string> = {
  "User.role": '"UserRole"',
  "Merchant.status": '"MerchantStatus"',
  "Payment.status": '"PaymentStatus"',
  "Invoice.status": '"InvoiceStatus"',
  "Escrow.status": '"EscrowStatus"',
  "Refund.status": '"RefundStatus"',
  "Subscription.status": '"SubscriptionStatus"',
  "SettlementWindow.status": '"SettlementStatus"',
  "WebhookDelivery.status": '"WebhookDeliveryStatus"',
};

const BASELINE_TABLES: Record<string, readonly string[]> = {
  User: ["id", "email", "passwordHash", "displayName", "stellarAddress", "role", "createdAt", "updatedAt"],
  ApiKey: ["id", "userId", "merchantId", "name", "prefix", "keyHash", "lastUsedAt", "revokedAt", "createdAt"],
  Merchant: [
    "id",
    "registryId",
    "ownerUserId",
    "ownerAddress",
    "settlementAddress",
    "name",
    "feeBps",
    "status",
    "website",
    "description",
    "createdAt",
    "updatedAt",
  ],
  Payment: [
    "id",
    "merchantId",
    "payerAddress",
    "token",
    "amount",
    "fee",
    "net",
    "refunded",
    "status",
    "memo",
    "txHash",
    "contractPaymentId",
    "ledger",
    "createdAt",
    "settledAt",
  ],
  Invoice: [
    "id",
    "number",
    "merchantId",
    "token",
    "amount",
    "memo",
    "status",
    "dueAt",
    "paidAt",
    "paymentId",
    "customerEmail",
    "createdAt",
  ],
  Escrow: [
    "id",
    "merchantId",
    "payerAddress",
    "payeeAddress",
    "arbiterAddress",
    "token",
    "amount",
    "releaseAt",
    "status",
    "contractEscrowId",
    "txHash",
    "createdAt",
    "updatedAt",
  ],
  Refund: [
    "id",
    "paymentId",
    "merchantId",
    "payerAddress",
    "amount",
    "reason",
    "status",
    "txHash",
    "createdAt",
    "decidedAt",
  ],
  SubscriptionPlan: ["id", "merchantId", "token", "amount", "intervalSecs", "active", "planIdOnChain", "createdAt"],
  Subscription: [
    "id",
    "planId",
    "subscriber",
    "prepaid",
    "cyclesCharged",
    "nextDueAt",
    "status",
    "contractSubId",
    "createdAt",
    "updatedAt",
  ],
  SettlementWindow: [
    "id",
    "merchantId",
    "token",
    "periodStart",
    "periodEnd",
    "status",
    "total",
    "windowIdOnChain",
    "txHash",
    "createdAt",
    "executedAt",
  ],
  WebhookEndpoint: ["id", "merchantId", "url", "secret", "events", "active", "createdAt"],
  WebhookDelivery: [
    "id",
    "endpointId",
    "event",
    "payload",
    "status",
    "attempts",
    "responseStatus",
    "lastError",
    "nextAttemptAt",
    "createdAt",
    "deliveredAt",
  ],
  AuditLog: ["id", "actorId", "actorAddress", "action", "entity", "entityId", "metadata", "ip", "createdAt"],
  IndexedEvent: ["id", "contractId", "ledger", "txHash", "eventIndex", "kind", "payload", "processedAt"],
  IndexerCheckpoint: ["id", "contractId", "lastLedger", "updatedAt"],
  Notification: ["id", "userId", "merchantId", "channel", "title", "body", "readAt", "createdAt"],
  WalletNonce: ["id", "address", "nonce", "expiresAt", "usedAt", "createdAt"],
  IdempotencyKey: ["id", "key", "scope", "requestHash", "response", "statusCode", "createdAt", "expiresAt"],
};

type Snapshot = Record<string, Array<Record<string, unknown>>>;

let admin: PrismaClient;
let prisma: PrismaClient;
let runDb = "";
let shadowDb = "";
let runUrl = "";
let shadowUrl = "";
let workDir = "";
let baseline: Snapshot = {};

function makeClient(url: string): PrismaClient {
  return new PrismaClient({ datasources: { db: { url } } });
}

function databaseUrl(base: string, database: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  url.searchParams.delete("schema");
  return url.toString();
}

function maintenanceUrl(base: string): string {
  const url = new URL(base);
  url.pathname = "/postgres";
  url.searchParams.delete("schema");
  return url.toString();
}

function runPrisma(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [prismaCli, ...args], {
    cwd: packageDir,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  return result;
}

async function step<T>(stage: string, assertion: string, fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`[${stage}] ${assertion} failed: ${detail}`, { cause: error });
  }
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

async function insertRow(
  table: string,
  row: Record<string, unknown>,
  casts: Record<string, string> = {},
): Promise<void> {
  const entries = Object.entries(row);
  const columns = entries.map(([column]) => quoteIdent(column)).join(", ");
  const placeholders = entries
    .map(([column], index) => {
      const cast =
        casts[column] ??
        ENUM_COLUMNS[`${table}.${column}`] ??
        (column.endsWith("At") || column === "periodStart" || column === "periodEnd"
          ? "timestamp(3)"
          : undefined);
      return `$${index + 1}${cast ? `::${cast}` : ""}`;
    })
    .join(", ");
  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO ${quoteIdent(table)} (${columns}) VALUES (${placeholders})`,
      ...entries.map(([, value]) => value),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`insert into ${table} failed: ${message}`);
  }
}

async function rows<T extends Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
  return prisma.$queryRawUnsafe<T[]>(sql, ...params);
}

async function applyMigration(name: string): Promise<void> {
  cpSync(join(migrationsDir, name), join(workDir, "migrations", name), { recursive: true });
  // DDL changes column types during forward migration runs; reconnect so
  // Prisma/Postgres do not reuse cached plans with the old result shape.
  if (prisma) await prisma.$disconnect();
  const result = runPrisma(
    ["migrate", "deploy", "--schema", join(workDir, "schema.prisma")],
    { DATABASE_URL: runUrl },
  );
  prisma = makeClient(runUrl);
  if (result.status !== 0) {
    throw new Error(
      `prisma migrate deploy failed with exit ${result.status}\n${result.stdout}\n${result.stderr}`,
    );
  }
}

async function seedBaseline(): Promise<void> {
  await insertRow("User", {
    id: ID.user,
    email: "seed@example.test",
    passwordHash: "seed-password-hash",
    displayName: "Seed User",
    stellarAddress: "GSEEDUSER1",
    role: "MERCHANT",
    createdAt: T,
    updatedAt: T,
  });
  await insertRow("Merchant", {
    id: ID.merchant,
    registryId: 101n,
    ownerUserId: ID.user,
    ownerAddress: "GSEEDOWNER1",
    settlementAddress: "GSEEDSETTLE1",
    name: "Seed Merchant",
    feeBps: 250,
    status: "ACTIVE",
    website: "https://merchant.example.test",
    description: "Seed merchant row",
    createdAt: T,
    updatedAt: T,
  });
  await insertRow("ApiKey", {
    id: ID.apiKey,
    userId: ID.user,
    merchantId: ID.merchant,
    name: "Seed key",
    prefix: "wpay_seed",
    keyHash: "seed-key-hash",
    lastUsedAt: T,
    revokedAt: null,
    createdAt: T,
  });
  await insertRow("Payment", {
    id: ID.payment,
    merchantId: ID.merchant,
    payerAddress: "GSEEDPAYER1",
    token: "TOKENSEED",
    amount: 1_000_000n,
    fee: 25_000n,
    net: 975_000n,
    refunded: 1_000n,
    status: "SETTLED",
    memo: "seed payment",
    txHash: "seed_tx_payment",
    contractPaymentId: 501n,
    ledger: 12345,
    createdAt: T,
    settledAt: T,
  });
  await insertRow("Invoice", {
    id: ID.invoice,
    number: "INV-SEED-1",
    merchantId: ID.merchant,
    token: "TOKENSEED",
    amount: 500_000n,
    memo: "seed invoice",
    status: "PAID",
    dueAt: T,
    paidAt: T,
    paymentId: ID.payment,
    customerEmail: "payer@example.test",
    createdAt: T,
  });
  await insertRow("Escrow", {
    id: ID.escrow,
    merchantId: ID.merchant,
    payerAddress: "GSEEDPAYER1",
    payeeAddress: "GSEEDPAYEE1",
    arbiterAddress: "GSEEDARBITER1",
    token: "TOKENSEED",
    amount: 300_000n,
    releaseAt: T,
    status: "FUNDED",
    contractEscrowId: 701n,
    txHash: "seed_tx_escrow",
    createdAt: T,
    updatedAt: T,
  });
  await insertRow("Refund", {
    id: ID.refund,
    paymentId: ID.payment,
    merchantId: ID.merchant,
    payerAddress: "GSEEDPAYER1",
    amount: 1_000n,
    reason: "seed refund",
    status: "APPROVED",
    txHash: "seed_tx_refund",
    createdAt: T,
    decidedAt: T,
  });
  await insertRow("SubscriptionPlan", {
    id: ID.plan,
    merchantId: ID.merchant,
    token: "TOKENSEED",
    amount: 10_000n,
    intervalSecs: 2_592_000,
    active: true,
    planIdOnChain: 801n,
    createdAt: T,
  });
  await insertRow("Subscription", {
    id: ID.subscription,
    planId: ID.plan,
    subscriber: "GSEEDSUBSCRIBER1",
    prepaid: 20_000n,
    cyclesCharged: 1,
    nextDueAt: T,
    status: "ACTIVE",
    contractSubId: 901n,
    createdAt: T,
    updatedAt: T,
  });
  await insertRow("SettlementWindow", {
    id: ID.window,
    merchantId: ID.merchant,
    token: "TOKENSEED",
    periodStart: "2026-01-01T00:00:00.000Z",
    periodEnd: "2026-01-02T00:00:00.000Z",
    status: "OPEN",
    total: 1_000_000n,
    windowIdOnChain: 1001n,
    txHash: null,
    createdAt: T,
    executedAt: null,
  });
  await insertRow("WebhookEndpoint", {
    id: ID.webhook,
    merchantId: ID.merchant,
    url: "https://merchant.example.test/webhook",
    secret: "whsec_seed",
    events: "{payment.settled,invoice.paid}",
    active: true,
    createdAt: T,
  }, { events: "text[]" });
  await insertRow("WebhookDelivery", {
    id: ID.delivery,
    endpointId: ID.webhook,
    event: "payment.settled",
    payload: JSON.stringify({ paymentId: ID.payment, amount: "1000000" }),
    status: "DELIVERED",
    attempts: 1,
    responseStatus: 200,
    lastError: null,
    nextAttemptAt: T,
    createdAt: T,
    deliveredAt: T,
  }, { payload: "jsonb" });
  await insertRow("AuditLog", {
    id: ID.audit,
    actorId: ID.user,
    actorAddress: "GSEEDOWNER1",
    action: "seed.action",
    entity: "Payment",
    entityId: ID.payment,
    metadata: JSON.stringify({ source: "seed" }),
    ip: "127.0.0.1",
    createdAt: T,
  }, { metadata: "jsonb" });
  await insertRow("IndexedEvent", {
    id: ID.indexedEvent,
    contractId: "CSEEDCONTRACT",
    ledger: 12345,
    txHash: "seed_tx_payment",
    eventIndex: 7,
    kind: "payment",
    payload: JSON.stringify({ amount: "1000000" }),
    processedAt: T,
  }, { payload: "jsonb" });
  await insertRow("IndexerCheckpoint", {
    id: ID.checkpoint,
    contractId: "CSEEDCONTRACT",
    lastLedger: 12345,
    updatedAt: T,
  });
  await insertRow("Notification", {
    id: ID.notification,
    userId: ID.user,
    merchantId: ID.merchant,
    channel: "in_app",
    title: "Seed notification",
    body: "Seed body",
    readAt: null,
    createdAt: T,
  });
  await insertRow("WalletNonce", {
    id: ID.nonce,
    address: "GSEEDOWNER1",
    nonce: "seed-nonce-1",
    expiresAt: T,
    usedAt: null,
    createdAt: T,
  });
  await insertRow("IdempotencyKey", {
    id: ID.idempotency,
    key: "seed-key",
    scope: "payments",
    requestHash: "seed-request-hash",
    response: JSON.stringify({ ok: true }),
    statusCode: 201,
    createdAt: T,
    expiresAt: T,
  }, { response: "jsonb" });
}

function normalizeValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, normalizeValue(record[key])]),
    );
  }
  return value;
}

async function snapshotBaseline(): Promise<Snapshot> {
  const snapshot: Snapshot = {};
  for (const [table, columns] of Object.entries(BASELINE_TABLES)) {
    const raw = await rows<Record<string, unknown>>(
      `SELECT ${columns.map(quoteIdent).join(", ")} FROM ${quoteIdent(table)} WHERE "id" = $1`,
      BASELINE_SEED_IDS[table],
    );
    snapshot[table] = raw.map((row) => {
      const normalized = normalizeValue(row) as Record<string, unknown>;
      if (table === "IndexedEvent" && "eventIndex" in row) {
        normalized.eventIndex = String(row.eventIndex);
      }
      return normalized;
    });
  }
  return snapshot;
}

async function assertBaselinePreserved(origin: string): Promise<void> {
  const current = await snapshotBaseline();
  assert.deepEqual(
    Object.keys(current).sort(),
    Object.keys(baseline).sort(),
    `${origin}: seeded table set changed`,
  );
  for (const table of Object.keys(baseline)) {
    try {
      assert.deepEqual(current[table], baseline[table]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${origin}: seeded rows in table ${table} changed: ${detail}`);
    }
  }
}

async function expectRejected(
  label: string,
  statement: () => Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let rejected = false;
  let detail = "";
  try {
    await statement();
  } catch (error) {
    rejected = true;
    const message = error instanceof Error ? error.message : String(error);
    const meta = JSON.stringify((error as { meta?: unknown }).meta ?? {});
    detail = `${message} ${meta}`;
    if (!pattern.test(detail)) {
      throw new Error(`${label}: rejected with unexpected error (${detail})`);
    }
  }
  if (!rejected) {
    throw new Error(`${label}: expected statement to be rejected, but it succeeded`);
  }
}

async function assertColumn(
  table: string,
  columnName: string,
  expected: { dataType: string; nullable: boolean; defaultIncludes?: string },
): Promise<void> {
  const result = await rows<{
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }>(
    `SELECT data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    table,
    columnName,
  );
  const column = result[0];
  assert.ok(column, `column ${table}.${columnName} is missing`);
  assert.equal(column.data_type, expected.dataType, `${table}.${columnName} type`);
  assert.equal(column.is_nullable === "YES", expected.nullable, `${table}.${columnName} nullability`);
  if (expected.defaultIncludes !== undefined) {
    assert.ok(
      column.column_default?.includes(expected.defaultIncludes),
      `${table}.${columnName} default expected to include ${expected.defaultIncludes}, got ${String(column.column_default)}`,
    );
  }
}

async function assertIndexes(table: string, ...expected: string[]): Promise<void> {
  const found = await rows<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1`,
    table,
  );
  const names = new Set(found.map((entry) => entry.indexname));
  for (const name of expected) {
    assert.ok(names.has(name), `missing index ${name} on table ${table}`);
  }
}

async function assertForeignKey(table: string, constraint: string): Promise<void> {
  const found = await rows<{ conname: string }>(
    `SELECT c.conname
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = $1 AND c.contype = 'f' AND c.conname = $2`,
    table,
    constraint,
  );
  assert.ok(found.length === 1, `missing foreign key ${constraint} on table ${table}`);
}

describe.skipIf(!connectionString)("PostgreSQL migration regression", () => {
  beforeAll(async () => {
    if (!connectionString) throw new Error("MIGRATION_TEST_DATABASE_URL is required");
    const discovered = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d{4,}_/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(
      discovered,
      [...MIGRATIONS],
      "new migration detected: update packages/database/src/migrations.integration.test.ts with stage assertions",
    );

    const suffix = `${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
    runDb = `wpay_mig_${suffix}`;
    shadowDb = `wpay_mig_shadow_${suffix}`;
    admin = makeClient(maintenanceUrl(connectionString));
    await admin.$executeRawUnsafe(`CREATE DATABASE "${runDb}"`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${shadowDb}"`);

    runUrl = databaseUrl(connectionString, runDb);
    shadowUrl = databaseUrl(connectionString, shadowDb);
    prisma = makeClient(runUrl);

    workDir = mkdtempSync(join(tmpdir(), "wpay-migrations-"));
    cpSync(schemaPath, join(workDir, "schema.prisma"));
    mkdirSync(join(workDir, "migrations"));
    cpSync(
      join(migrationsDir, "migration_lock.toml"),
      join(workDir, "migrations", "migration_lock.toml"),
    );

    await step("0001_init", "prisma migrate deploy", () => applyMigration("0001_init"));
    await step("0001_init", "seed representative rows", () => seedBaseline());
    baseline = await step("0001_init", "snapshot baseline rows", () => snapshotBaseline());
  }, 120_000);

  afterAll(async () => {
    if (prisma) await prisma.$disconnect().catch(() => undefined);
    if (admin) {
      for (const database of [runDb, shadowDb].filter(Boolean)) {
        await admin
          .$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
          .catch(() => undefined);
      }
      await admin.$disconnect().catch(() => undefined);
    }
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }, 60_000);

  it("0002_blockchain_links preserves seeded rows and enforces contract links", async () => {
    const stage = "0002_blockchain_links";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("contract columns and indexes exist", async () => {
      await assertColumn("Payment", "contractMerchantId", { dataType: "bigint", nullable: true });
      await assertColumn("Invoice", "contractInvoiceId", { dataType: "bigint", nullable: true });
      await assertColumn("Invoice", "contractPaymentId", { dataType: "bigint", nullable: true });
      await assertColumn("Invoice", "txHash", { dataType: "text", nullable: true });
      await assertColumn("Refund", "contractRefundId", { dataType: "bigint", nullable: true });
      await assertColumn("Subscription", "txHash", { dataType: "text", nullable: true });
      await assertIndexes("Payment", "Payment_contractMerchantId_idx");
      await assertIndexes("Invoice", "Invoice_contractInvoiceId_key", "Invoice_contractPaymentId_idx");
      await assertIndexes("Refund", "Refund_contractRefundId_key", "Refund_txHash_idx");
      await assertIndexes("Escrow", "Escrow_txHash_idx");
    });
    await check("existing rows default to NULL contract links", async () => {
      const payments = await rows<{ contractMerchantId: unknown }>(
        `SELECT "contractMerchantId" FROM "Payment" WHERE "id" = $1`,
        ID.payment,
      );
      const invoices = await rows<{ contractInvoiceId: unknown; contractPaymentId: unknown; txHash: unknown }>(
        `SELECT "contractInvoiceId", "contractPaymentId", "txHash" FROM "Invoice" WHERE "id" = $1`,
        ID.invoice,
      );
      const refunds = await rows<{ contractRefundId: unknown }>(
        `SELECT "contractRefundId" FROM "Refund" WHERE "id" = $1`,
        ID.refund,
      );
      assert.equal(payments[0]?.contractMerchantId, null);
      assert.equal(invoices[0]?.contractInvoiceId, null);
      assert.equal(invoices[0]?.contractPaymentId, null);
      assert.equal(invoices[0]?.txHash, null);
      assert.equal(refunds[0]?.contractRefundId, null);
    });
    await check("contract identifiers link rows and enforce uniqueness", async () => {
      await prisma.$executeRawUnsafe(
        `UPDATE "Payment" SET "contractMerchantId" = 101 WHERE "id" = $1`,
        ID.payment,
      );
      await prisma.$executeRawUnsafe(
        `UPDATE "Invoice"
            SET "contractInvoiceId" = 601, "contractPaymentId" = 501, "txHash" = 'seed_invoice_tx'
          WHERE "id" = $1`,
        ID.invoice,
      );
      await prisma.$executeRawUnsafe(
        `UPDATE "Refund" SET "contractRefundId" = 1001 WHERE "id" = $1`,
        ID.refund,
      );
      await prisma.$executeRawUnsafe(
        `UPDATE "Subscription" SET "txHash" = 'seed_subscription_tx' WHERE "id" = $1`,
        ID.subscription,
      );
      const joined = await rows<{ name: string }>(
        `SELECT m."name"
           FROM "Payment" p
           JOIN "Merchant" m ON m."registryId" = p."contractMerchantId"
          WHERE p."id" = $1`,
        ID.payment,
      );
      assert.equal(joined[0]?.name, "Seed Merchant");
      await expectRejected(
        "duplicate contractInvoiceId",
        () =>
          insertRow("Invoice", {
            id: "temp_invoice_dup",
            number: "INV-TEMP-DUP",
            merchantId: ID.merchant,
            token: "TOKENSEED",
            amount: 1n,
            dueAt: T,
            contractInvoiceId: 601n,
          }),
        /unique|duplicate key|already exists/i,
      );
      await expectRejected(
        "duplicate contractRefundId",
        () =>
          insertRow("Refund", {
            id: "temp_refund_dup",
            paymentId: ID.payment,
            merchantId: ID.merchant,
            payerAddress: "GSEEDPAYER1",
            amount: 1n,
            reason: "duplicate",
            contractRefundId: 1001n,
          }),
        /unique|duplicate key|already exists/i,
      );
    });
  });

  it("0003_event_index_text converts event indexes without losing rows", async () => {
    const stage = "0003_event_index_text";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("eventIndex is text and retains seeded paging token", async () => {
      await assertColumn("IndexedEvent", "eventIndex", { dataType: "text", nullable: false });
      const result = await rows<{ eventIndex: string }>(
        `SELECT "eventIndex" FROM "IndexedEvent" WHERE "id" = $1`,
        ID.indexedEvent,
      );
      assert.equal(result[0]?.eventIndex, "7");
      await insertRow("IndexedEvent", {
        id: "temp_event_text",
        contractId: "CSEEDCONTRACT",
        ledger: 12346,
        txHash: "temp_tx_text",
        eventIndex: "0000000000000000007",
        kind: "payment",
        payload: JSON.stringify({ ok: true }),
        processedAt: T,
      }, { payload: "jsonb" });
      const stored = await rows<{ eventIndex: string }>(
        `SELECT "eventIndex" FROM "IndexedEvent" WHERE "id" = 'temp_event_text'`,
      );
      assert.equal(stored[0]?.eventIndex, "0000000000000000007");
    });
  });

  it("0004_indexer_failures adds durable failure tracking", async () => {
    const stage = "0004_indexer_failures";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("failure table columns and indexes exist", async () => {
      await assertColumn("IndexerFailure", "reason", { dataType: "text", nullable: false });
      await assertColumn("IndexerFailure", "projection", { dataType: "jsonb", nullable: true });
      await assertColumn("IndexerFailure", "attempts", {
        dataType: "integer",
        nullable: false,
        defaultIncludes: "1",
      });
      await assertColumn("IndexerFailure", "resolvedAt", {
        dataType: "timestamp without time zone",
        nullable: true,
      });
      await assertColumn("IndexerFailure", "createdAt", {
        dataType: "timestamp without time zone",
        nullable: false,
        defaultIncludes: "CURRENT_TIMESTAMP",
      });
      await assertColumn("IndexerFailure", "updatedAt", {
        dataType: "timestamp without time zone",
        nullable: false,
      });
      await assertIndexes(
        "IndexerFailure",
        "IndexerFailure_contractId_eventIndex_key",
        "IndexerFailure_resolvedAt_createdAt_idx",
        "IndexerFailure_txHash_idx",
      );
    });
    await check("failure rows default attempts and reject duplicates", async () => {
      await insertRow("IndexerFailure", {
        id: ID.failure,
        contractId: "CSEEDCONTRACT",
        eventIndex: "7",
        txHash: "seed_tx_payment",
        ledger: 12345,
        kind: "payment",
        reason: "seed failure",
        projection: JSON.stringify({ attempt: 1 }),
        resolvedAt: null,
        updatedAt: T,
      }, { projection: "jsonb" });
      const result = await rows<{ attempts: number; projection: Record<string, unknown>; resolvedAt: unknown }>(
        `SELECT "attempts", "projection", "resolvedAt" FROM "IndexerFailure" WHERE "id" = $1`,
        ID.failure,
      );
      assert.equal(result[0]?.attempts, 1);
      assert.deepEqual(result[0]?.projection, { attempt: 1 });
      assert.equal(result[0]?.resolvedAt, null);
      await expectRejected(
        "duplicate contractId/eventIndex failure",
        () =>
          insertRow("IndexerFailure", {
            id: "temp_failure_dup",
            contractId: "CSEEDCONTRACT",
            eventIndex: "7",
            txHash: "other_tx",
            ledger: 12346,
            kind: "payment",
            reason: "duplicate",
            updatedAt: T,
          }),
        /unique|duplicate key|already exists/i,
      );
    });
  });

  it("0005_settlement_batches adds entries and unique batch periods", async () => {
    const stage = "0005_settlement_batches";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("entry table, foreign keys, and indexes exist", async () => {
      await assertColumn("SettlementEntry", "amount", { dataType: "bigint", nullable: false });
      await assertColumn("SettlementEntry", "settlementWindowId", { dataType: "text", nullable: false });
      await assertColumn("SettlementEntry", "merchantId", { dataType: "text", nullable: true });
      await assertIndexes(
        "SettlementEntry",
        "SettlementEntry_settlementWindowId_payee_key",
        "SettlementEntry_merchantId_idx",
      );
      await assertIndexes("SettlementWindow", "SettlementWindow_token_periodStart_periodEnd_key");
    });
    await check("entries enforce uniqueness and foreign keys", async () => {
      await insertRow("SettlementEntry", {
        id: ID.entry,
        settlementWindowId: ID.window,
        merchantId: ID.merchant,
        payee: "GSEEDPAYEE1",
        amount: 900_000n,
      });
      const entry = await rows<{ amount: string; createdAt: unknown }>(
        `SELECT "amount", "createdAt" FROM "SettlementEntry" WHERE "id" = $1`,
        ID.entry,
      );
      assert.equal(String(entry[0]?.amount), "900000");
      assert.ok(entry[0]?.createdAt instanceof Date);
      await expectRejected(
        "duplicate window/payee entry",
        () =>
          insertRow("SettlementEntry", {
            id: "temp_entry_dup",
            settlementWindowId: ID.window,
            merchantId: ID.merchant,
            payee: "GSEEDPAYEE1",
            amount: 1n,
          }),
        /unique|duplicate key|already exists/i,
      );
      await expectRejected(
        "settlement entry foreign key",
        () =>
          insertRow("SettlementEntry", {
            id: "temp_entry_bad_fk",
            settlementWindowId: "missing_window",
            merchantId: ID.merchant,
            payee: "GPAYEE_MISSING",
            amount: 1n,
          }),
        /foreign key/i,
      );
      await expectRejected(
        "duplicate settlement window token/period",
        () =>
          insertRow("SettlementWindow", {
            id: "temp_window_dup",
            merchantId: ID.merchant,
            token: "TOKENSEED",
            periodStart: "2026-01-01T00:00:00.000Z",
            periodEnd: "2026-01-02T00:00:00.000Z",
          }),
        /unique|duplicate key|already exists/i,
      );
    });
    await check("entry foreign keys set null on merchant delete and cascade on window delete", async () => {
      await insertRow("Merchant", {
        id: "temp_merchant_entry",
        ownerAddress: "GOWNER_TEMP_ENTRY",
        settlementAddress: "GSETTLE_TEMP_ENTRY",
        name: "Temp Entry Merchant",
        updatedAt: T,
      });
      await insertRow("SettlementWindow", {
        id: "temp_window_entry",
        merchantId: "temp_merchant_entry",
        token: "TOKENTEMPENTRY",
        periodStart: "2026-02-01T00:00:00.000Z",
        periodEnd: "2026-02-02T00:00:00.000Z",
      });
      await insertRow("SettlementEntry", {
        id: "temp_entry_cascade",
        settlementWindowId: "temp_window_entry",
        merchantId: "temp_merchant_entry",
        payee: "GPAYEE_TEMP",
        amount: 500n,
      });
      await prisma.$executeRawUnsafe(`DELETE FROM "Merchant" WHERE "id" = 'temp_merchant_entry'`);
      const afterMerchantDelete = await rows<{ merchantId: unknown }>(
        `SELECT "merchantId" FROM "SettlementEntry" WHERE "id" = 'temp_entry_cascade'`,
      );
      assert.equal(afterMerchantDelete[0]?.merchantId, null);
      await prisma.$executeRawUnsafe(`DELETE FROM "SettlementWindow" WHERE "id" = 'temp_window_entry'`);
      const afterWindowDelete = await rows<{ id: string }>(
        `SELECT "id" FROM "SettlementEntry" WHERE "id" = 'temp_entry_cascade'`,
      );
      assert.equal(afterWindowDelete.length, 0);
    });
  });

  it("0006_refresh_tokens adds hashed families with cascade cleanup", async () => {
    const stage = "0006_refresh_tokens";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("refresh token columns and indexes exist", async () => {
      await assertColumn("RefreshToken", "tokenHash", { dataType: "text", nullable: false });
      await assertColumn("RefreshToken", "familyId", { dataType: "text", nullable: false });
      await assertColumn("RefreshToken", "revokedAt", {
        dataType: "timestamp without time zone",
        nullable: true,
      });
      await assertColumn("RefreshToken", "replacedByHash", { dataType: "text", nullable: true });
      await assertColumn("RefreshToken", "createdAt", {
        dataType: "timestamp without time zone",
        nullable: false,
        defaultIncludes: "CURRENT_TIMESTAMP",
      });
      await assertIndexes(
        "RefreshToken",
        "RefreshToken_tokenHash_key",
        "RefreshToken_userId_revokedAt_idx",
        "RefreshToken_familyId_idx",
        "RefreshToken_expiresAt_idx",
      );
    });
    await check("refresh tokens enforce hashes, families, foreign keys, and cascades", async () => {
      await insertRow("RefreshToken", {
        id: "seed_refresh_1",
        userId: ID.user,
        tokenHash: "seed-token-hash-1",
        familyId: "seed_family_1",
        expiresAt: T,
        revokedAt: null,
        replacedByHash: null,
      });
      await insertRow("RefreshToken", {
        id: "seed_refresh_2",
        userId: ID.user,
        tokenHash: "seed-token-hash-2",
        familyId: "seed_family_1",
        expiresAt: T,
        revokedAt: T,
        replacedByHash: "seed-token-hash-2",
      });
      const family = await rows<{ count: bigint }>(
        `SELECT COUNT(*)::bigint AS "count" FROM "RefreshToken" WHERE "familyId" = 'seed_family_1'`,
      );
      assert.equal(String(family[0]?.count), "2");
      await expectRejected(
        "duplicate refresh token hash",
        () =>
          insertRow("RefreshToken", {
            id: "temp_refresh_dup",
            userId: ID.user,
            tokenHash: "seed-token-hash-1",
            familyId: "seed_family_1",
            expiresAt: T,
          }),
        /unique|duplicate key|already exists/i,
      );
      await expectRejected(
        "refresh token foreign key",
        () =>
          insertRow("RefreshToken", {
            id: "temp_refresh_bad_fk",
            userId: "missing_user",
            tokenHash: "temp-token-hash-fk",
            familyId: "temp_family_fk",
            expiresAt: T,
          }),
        /foreign key/i,
      );
      await insertRow("User", {
        id: "temp_user_refresh",
        email: "refresh.temp@example.test",
        passwordHash: "temp-password-hash",
        updatedAt: T,
      });
      await insertRow("RefreshToken", {
        id: "temp_refresh_cascade",
        userId: "temp_user_refresh",
        tokenHash: "temp-token-hash-cascade",
        familyId: "temp_family_cascade",
        expiresAt: T,
      });
      await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" = 'temp_user_refresh'`);
      const remaining = await rows<{ id: string }>(
        `SELECT "id" FROM "RefreshToken" WHERE "id" = 'temp_refresh_cascade'`,
      );
      assert.equal(remaining.length, 0);
    });
  });

  it("0007_indexer_cursor adds nullable cursor storage", async () => {
    const stage = "0007_indexer_cursor";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("cursor column stores paging tokens", async () => {
      await assertColumn("IndexerCheckpoint", "cursor", { dataType: "text", nullable: true });
      const initial = await rows<{ cursor: unknown }>(
        `SELECT "cursor" FROM "IndexerCheckpoint" WHERE "id" = $1`,
        ID.checkpoint,
      );
      assert.equal(initial[0]?.cursor, null);
      await prisma.$executeRawUnsafe(
        `UPDATE "IndexerCheckpoint" SET "cursor" = 'cursor_1234567890' WHERE "id" = $1`,
        ID.checkpoint,
      );
      const updated = await rows<{ cursor: string; lastLedger: number }>(
        `SELECT "cursor", "lastLedger" FROM "IndexerCheckpoint" WHERE "id" = $1`,
        ID.checkpoint,
      );
      assert.equal(updated[0]?.cursor, "cursor_1234567890");
      assert.equal(updated[0]?.lastLedger, 12345);
    });
  });

  it("0008_settlement_automation preserves rows and adds batch constraints", async () => {
    const stage = "0008_settlement_automation";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("new columns, defaults, indexes, and foreign key exist", async () => {
      await assertColumn("Payment", "settlementAmount", { dataType: "bigint", nullable: true });
      await assertColumn("Payment", "settlementWindowId", { dataType: "text", nullable: true });
      await assertColumn("SettlementEntry", "paymentCount", {
        dataType: "integer",
        nullable: false,
        defaultIncludes: "0",
      });
      await assertColumn("SettlementEntry", "updatedAt", {
        dataType: "timestamp without time zone",
        nullable: false,
        defaultIncludes: "CURRENT_TIMESTAMP",
      });
      await assertColumn("SettlementWindow", "alertedAt", {
        dataType: "timestamp without time zone",
        nullable: true,
      });
      await assertColumn("SettlementWindow", "attempts", {
        dataType: "integer",
        nullable: false,
        defaultIncludes: "0",
      });
      await assertColumn("SettlementWindow", "auto", {
        dataType: "boolean",
        nullable: false,
        defaultIncludes: "false",
      });
      await assertColumn("SettlementWindow", "batchKey", { dataType: "text", nullable: true });
      await assertColumn("SettlementWindow", "lastError", { dataType: "text", nullable: true });
      await assertColumn("SettlementWindow", "updatedAt", {
        dataType: "timestamp without time zone",
        nullable: false,
        defaultIncludes: "CURRENT_TIMESTAMP",
      });
      await assertIndexes(
        "Payment",
        "Payment_merchantId_settlementWindowId_idx",
        "Payment_status_settlementWindowId_idx",
      );
      await assertForeignKey("Payment", "Payment_settlementWindowId_fkey");
      await assertIndexes(
        "SettlementWindow",
        "SettlementWindow_batchKey_key",
        "SettlementWindow_auto_status_nextAttemptAt_idx",
      );
    });
    await check("existing rows receive defaults", async () => {
      const payment = await rows<{ settlementAmount: unknown; settlementWindowId: unknown }>(
        `SELECT "settlementAmount", "settlementWindowId" FROM "Payment" WHERE "id" = $1`,
        ID.payment,
      );
      assert.equal(payment[0]?.settlementAmount, null);
      assert.equal(payment[0]?.settlementWindowId, null);
      const window = await rows<{
        alertedAt: unknown;
        attempts: number;
        auto: boolean;
        batchKey: unknown;
        lastAttemptAt: unknown;
        lastError: unknown;
        nextAttemptAt: unknown;
        updatedAt: unknown;
      }>(
        `SELECT "alertedAt", "attempts", "auto", "batchKey", "lastAttemptAt", "lastError",
                "nextAttemptAt", "updatedAt"
           FROM "SettlementWindow" WHERE "id" = $1`,
        ID.window,
      );
      assert.equal(window[0]?.auto, false);
      assert.equal(window[0]?.attempts, 0);
      assert.equal(window[0]?.batchKey, null);
      assert.equal(window[0]?.alertedAt, null);
      assert.equal(window[0]?.lastAttemptAt, null);
      assert.equal(window[0]?.lastError, null);
      assert.equal(window[0]?.nextAttemptAt, null);
      assert.ok(window[0]?.updatedAt instanceof Date);
      const entry = await rows<{ paymentCount: number; updatedAt: unknown }>(
        `SELECT "paymentCount", "updatedAt" FROM "SettlementEntry" WHERE "id" = $1`,
        ID.entry,
      );
      assert.equal(entry[0]?.paymentCount, 0);
      assert.ok(entry[0]?.updatedAt instanceof Date);
    });
    await check("automation columns link payments and enforce constraints", async () => {
      await prisma.$executeRawUnsafe(
        `UPDATE "Payment"
            SET "settlementWindowId" = $1, "settlementAmount" = 975000
          WHERE "id" = $2`,
        ID.window,
        ID.payment,
      );
      const linked = await rows<{ windowTotal: string; settlementAmount: string }>(
        `SELECT w."total" AS "windowTotal", p."settlementAmount"
           FROM "Payment" p
           JOIN "SettlementWindow" w ON w."id" = p."settlementWindowId"
          WHERE p."id" = $1`,
        ID.payment,
      );
      assert.equal(String(linked[0]?.windowTotal), "1000000");
      assert.equal(String(linked[0]?.settlementAmount), "975000");

      await prisma.$executeRawUnsafe(
        `UPDATE "SettlementWindow"
            SET "batchKey" = $1, "auto" = TRUE, "attempts" = $2, "lastError" = $3,
                "lastAttemptAt" = $4::timestamp(3), "nextAttemptAt" = $5::timestamp(3),
                "alertedAt" = $6::timestamp(3)
          WHERE "id" = $7`,
        "seed-batch-1",
        2,
        "retry test",
        T,
        T,
        T,
        ID.window,
      );
      const automation = await rows<{
        batchKey: string;
        auto: boolean;
        attempts: number;
        lastError: string;
        lastAttemptAt: Date | null;
      }>(
        `SELECT "batchKey", "auto", "attempts", "lastError", "lastAttemptAt"
           FROM "SettlementWindow" WHERE "id" = $1`,
        ID.window,
      );
      assert.equal(automation[0]?.batchKey, "seed-batch-1");
      assert.equal(automation[0]?.auto, true);
      assert.equal(automation[0]?.attempts, 2);
      assert.equal(automation[0]?.lastError, "retry test");
      assert.ok(automation[0]?.lastAttemptAt instanceof Date);

      await expectRejected(
        "duplicate batchKey",
        () =>
          insertRow("SettlementWindow", {
            id: "temp_window_batch_dup",
            merchantId: ID.merchant,
            token: "TOKENDUPBATCH",
            periodStart: "2026-03-01T00:00:00.000Z",
            periodEnd: "2026-03-02T00:00:00.000Z",
            batchKey: "seed-batch-1",
          }),
        /unique|duplicate key|already exists/i,
      );
      await expectRejected(
        "payment settlement window foreign key",
        () =>
          insertRow("Payment", {
            id: "temp_payment_bad_window",
            merchantId: ID.merchant,
            payerAddress: "GSEEDPAYER1",
            token: "TOKENSEED",
            amount: 1n,
            fee: 0n,
            net: 1n,
            settlementWindowId: "missing_window",
          }),
        /foreign key/i,
      );
      await expectRejected(
        "auto not null",
        () =>
          prisma.$executeRawUnsafe(
            `UPDATE "SettlementWindow" SET "auto" = NULL WHERE "id" = $1`,
            ID.window,
          ),
        /null value|not.null|23502/i,
      );
      await expectRejected(
        "paymentCount not null",
        () =>
          prisma.$executeRawUnsafe(
            `UPDATE "SettlementEntry" SET "paymentCount" = NULL WHERE "id" = $1`,
            ID.entry,
          ),
        /null value|not.null|23502/i,
      );

      await insertRow("SettlementWindow", {
        id: "temp_window_setnull",
        merchantId: ID.merchant,
        token: "TOKENSETNULL",
        periodStart: "2026-04-01T00:00:00.000Z",
        periodEnd: "2026-04-02T00:00:00.000Z",
      });
      await insertRow("Payment", {
        id: "temp_payment_setnull",
        merchantId: ID.merchant,
        payerAddress: "GSEEDPAYER1",
        token: "TOKENSEED",
        amount: 2n,
        fee: 0n,
        net: 2n,
        settlementWindowId: "temp_window_setnull",
      });
      await prisma.$executeRawUnsafe(
        `DELETE FROM "SettlementWindow" WHERE "id" = 'temp_window_setnull'`,
      );
      const payment = await rows<{ settlementWindowId: unknown }>(
        `SELECT "settlementWindowId" FROM "Payment" WHERE "id" = 'temp_payment_setnull'`,
      );
      assert.equal(payment[0]?.settlementWindowId, null);
    });
  });

  it("0009_payment_links adds reusable links and invoice association", async () => {
    const stage = "0009_payment_links";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("payment link table, indexes, and invoice column exist", async () => {
      await assertColumn("PaymentLink", "merchantId", { dataType: "text", nullable: false });
      await assertColumn("PaymentLink", "slug", { dataType: "text", nullable: false });
      await assertColumn("PaymentLink", "amount", { dataType: "bigint", nullable: false });
      await assertColumn("PaymentLink", "active", {
        dataType: "boolean",
        nullable: false,
        defaultIncludes: "true",
      });
      await assertColumn("PaymentLink", "uses", {
        dataType: "integer",
        nullable: false,
        defaultIncludes: "0",
      });
      await assertColumn("PaymentLink", "createdAt", {
        dataType: "timestamp without time zone",
        nullable: false,
        defaultIncludes: "CURRENT_TIMESTAMP",
      });
      await assertColumn("PaymentLink", "updatedAt", {
        dataType: "timestamp without time zone",
        nullable: false,
      });
      await assertColumn("Invoice", "paymentLinkId", { dataType: "text", nullable: true });
      await assertIndexes(
        "PaymentLink",
        "PaymentLink_slug_key",
        "PaymentLink_merchantId_createdAt_idx",
      );
      await assertIndexes("Invoice", "Invoice_paymentLinkId_idx");
    });
    await check("payment links enforce defaults, uniqueness, foreign keys, and nullability", async () => {
      await insertRow("PaymentLink", {
        id: "seed_link_1",
        merchantId: ID.merchant,
        slug: "seed-link",
        token: "TOKENSEED",
        amount: 250_000n,
        memo: "seed link",
        description: "Seed payment link",
        expiresAt: T,
        maxUses: 5,
        createdById: ID.user,
        updatedAt: T,
      });
      const link = await rows<{ active: boolean; uses: number; createdAt: unknown }>(
        `SELECT "active", "uses", "createdAt" FROM "PaymentLink" WHERE "id" = 'seed_link_1'`,
      );
      assert.equal(link[0]?.active, true);
      assert.equal(link[0]?.uses, 0);
      assert.ok(link[0]?.createdAt instanceof Date);
      await expectRejected(
        "duplicate payment link slug",
        () =>
          insertRow("PaymentLink", {
            id: "temp_link_dup",
            merchantId: ID.merchant,
            slug: "seed-link",
            token: "TOKENSEED",
            amount: 1n,
            updatedAt: T,
          }),
        /unique|duplicate key|already exists/i,
      );
      await expectRejected(
        "payment link merchant foreign key",
        () =>
          insertRow("PaymentLink", {
            id: "temp_link_bad_fk",
            merchantId: "missing_merchant",
            slug: "missing-merchant-link",
            token: "TOKENSEED",
            amount: 1n,
            updatedAt: T,
          }),
        /foreign key/i,
      );
      await expectRejected(
        "payment link slug not null",
        () =>
          prisma.$executeRawUnsafe(
            `UPDATE "PaymentLink" SET "slug" = NULL WHERE "id" = 'seed_link_1'`,
          ),
        /null value|not.null|23502/i,
      );

      await insertRow("Merchant", {
        id: "temp_merchant_link",
        ownerAddress: "GOWNER_TEMP_LINK",
        settlementAddress: "GSETTLE_TEMP_LINK",
        name: "Temp Link Merchant",
        updatedAt: T,
      });
      await insertRow("PaymentLink", {
        id: "temp_link_restrict",
        merchantId: "temp_merchant_link",
        slug: "temp-restrict-link",
        token: "TOKENSEED",
        amount: 1n,
        updatedAt: T,
      });
      await expectRejected(
        "merchant delete restricted by payment link",
        () => prisma.$executeRawUnsafe(`DELETE FROM "Merchant" WHERE "id" = 'temp_merchant_link'`),
        /foreign key/i,
      );
      await prisma.$executeRawUnsafe(`DELETE FROM "PaymentLink" WHERE "id" = 'temp_link_restrict'`);
      await prisma.$executeRawUnsafe(`DELETE FROM "Merchant" WHERE "id" = 'temp_merchant_link'`);

      await prisma.$executeRawUnsafe(
        `UPDATE "Invoice" SET "paymentLinkId" = 'seed_link_1' WHERE "id" = $1`,
        ID.invoice,
      );
      const invoice = await rows<{ slug: string }>(
        `SELECT l."slug"
           FROM "Invoice" i
           JOIN "PaymentLink" l ON l."id" = i."paymentLinkId"
          WHERE i."id" = $1`,
        ID.invoice,
      );
      assert.equal(invoice[0]?.slug, "seed-link");
      await prisma.$executeRawUnsafe(`DELETE FROM "PaymentLink" WHERE "id" = 'seed_link_1'`);
      const detached = await rows<{ paymentLinkId: unknown }>(
        `SELECT "paymentLinkId" FROM "Invoice" WHERE "id" = $1`,
        ID.invoice,
      );
      assert.equal(detached[0]?.paymentLinkId, null);
    });
  });

  it("0010_notification_events adds lifecycle metadata, dedupe, and inbox indexes", async () => {
    const stage = "0010_notification_events";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("notification columns and indexes exist", async () => {
      await assertColumn("Notification", "type", {
        dataType: "text",
        nullable: false,
        defaultIncludes: "'general'",
      });
      await assertColumn("Notification", "entityType", { dataType: "text", nullable: true });
      await assertColumn("Notification", "entityId", { dataType: "text", nullable: true });
      await assertColumn("Notification", "metadata", { dataType: "jsonb", nullable: true });
      await assertColumn("Notification", "dedupeKey", { dataType: "text", nullable: true });
      await assertIndexes(
        "Notification",
        "Notification_dedupeKey_key",
        "Notification_userId_readAt_idx",
        "Notification_entityType_entityId_idx",
      );
      await assertForeignKey("Notification", "Notification_userId_fkey");
      await assertForeignKey("Notification", "Notification_merchantId_fkey");
    });
    await check("existing notifications default safely and new fields persist", async () => {
      const seeded = await rows<{
        type: string;
        entityType: unknown;
        entityId: unknown;
        metadata: unknown;
        dedupeKey: unknown;
      }>(
        `SELECT "type", "entityType", "entityId", "metadata", "dedupeKey"
           FROM "Notification"
          WHERE "id" = $1`,
        ID.notification,
      );
      assert.equal(seeded[0]?.type, "general");
      assert.equal(seeded[0]?.entityType, null);
      assert.equal(seeded[0]?.entityId, null);
      assert.equal(seeded[0]?.metadata, null);
      assert.equal(seeded[0]?.dedupeKey, null);

      await insertRow(
        "Notification",
        {
          id: "temp_notification_event",
          userId: ID.user,
          merchantId: ID.merchant,
          channel: "in_app",
          type: "payment.settled",
          title: "Payment settled",
          body: "Payment event",
          entityType: "Payment",
          entityId: ID.payment,
          metadata: JSON.stringify({ paymentId: ID.payment, amount: "1000000" }),
          dedupeKey: "payment.settled:seed_payment_1:seed_tx",
          readAt: null,
          createdAt: T,
        },
        { metadata: "jsonb" },
      );
      const stored = await rows<{ type: string; metadata: unknown; dedupeKey: string }>(
        `SELECT "type", "metadata", "dedupeKey"
           FROM "Notification"
          WHERE "id" = 'temp_notification_event'`,
      );
      assert.equal(stored[0]?.type, "payment.settled");
      assert.deepEqual(stored[0]?.metadata, {
        paymentId: ID.payment,
        amount: "1000000",
      });
      assert.equal(stored[0]?.dedupeKey, "payment.settled:seed_payment_1:seed_tx");

      await expectRejected(
        "duplicate notification dedupeKey",
        () =>
          insertRow("Notification", {
            id: "temp_notification_duplicate",
            channel: "in_app",
            type: "payment.settled",
            title: "Duplicate",
            body: "Duplicate dedupe",
            dedupeKey: "payment.settled:seed_payment_1:seed_tx",
            readAt: null,
            createdAt: T,
          }),
        /unique|duplicate key|already exists/i,
      );
      await insertRow("Notification", {
        id: "temp_notification_null_dedupe",
        channel: "in_app",
        title: "No dedupe",
        body: "Null dedupe keys are not constrained",
        dedupeKey: null,
        readAt: null,
        createdAt: T,
      });
      const defaults = await rows<{ type: string }>(
        `SELECT "type" FROM "Notification" WHERE "id" = 'temp_notification_null_dedupe'`,
      );
      assert.equal(defaults[0]?.type, "general");
    });
  });

  it("0010_refresh_token_rotated_at records rotation without changing existing tokens", async () => {
    const stage = "0010_refresh_token_rotated_at";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("rotatedAt is nullable and existing tokens stay unrotated", async () => {
      await assertColumn("RefreshToken", "rotatedAt", {
        dataType: "timestamp without time zone",
        nullable: true,
      });
      const existing = await rows<{ rotatedAt: unknown }>(
        `SELECT "rotatedAt" FROM "RefreshToken" WHERE "id" = 'seed_refresh_1'`,
      );
      assert.equal(existing.length, 1);
      assert.equal(existing[0]?.rotatedAt, null);
      await prisma.$executeRawUnsafe(
        `UPDATE "RefreshToken" SET "rotatedAt" = $1::timestamp(3) WHERE "id" = 'seed_refresh_1'`,
        T,
      );
      const updated = await rows<{ rotatedAt: Date }>(
        `SELECT "rotatedAt" FROM "RefreshToken" WHERE "id" = 'seed_refresh_1'`,
      );
      assert.ok(updated[0]?.rotatedAt instanceof Date);
      assert.equal(updated[0]?.rotatedAt.toISOString(), T);
    });
  });

  it("0011_settlement_terminal_at parks non-retryable windows with a retry index", async () => {
    const stage = "0011_settlement_terminal_at";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("terminalAt column and retry index replace the old retry index", async () => {
      await assertColumn("SettlementWindow", "terminalAt", {
        dataType: "timestamp without time zone",
        nullable: true,
      });
      await assertIndexes(
        "SettlementWindow",
        "SettlementWindow_auto_status_terminalAt_nextAttemptAt_idx",
      );
      const oldIndex = await rows<{ indexname: string }>(
        `SELECT indexname
           FROM pg_indexes
          WHERE schemaname = 'public'
            AND tablename = 'SettlementWindow'
            AND indexname = 'SettlementWindow_auto_status_nextAttemptAt_idx'`,
      );
      assert.equal(oldIndex.length, 0);
    });
    await check("existing windows remain terminal-free and can be parked", async () => {
      const existing = await rows<{ terminalAt: unknown }>(
        `SELECT "terminalAt" FROM "SettlementWindow" WHERE "id" = $1`,
        ID.window,
      );
      assert.equal(existing[0]?.terminalAt, null);
      await prisma.$executeRawUnsafe(
        `UPDATE "SettlementWindow" SET "terminalAt" = $1::timestamp(3) WHERE "id" = $2`,
        T,
        ID.window,
      );
      const updated = await rows<{ terminalAt: Date }>(
        `SELECT "terminalAt" FROM "SettlementWindow" WHERE "id" = $1`,
        ID.window,
      );
      assert.ok(updated[0]?.terminalAt instanceof Date);
      assert.equal(updated[0]?.terminalAt.toISOString(), T);
    });
  });

  it("20261218000000_settlement_terminal_and_indexer_gap adds retryability and durable gaps", async () => {
    const stage = "20261218000000_settlement_terminal_and_indexer_gap";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("settlement retryability and IndexerGap schema exist", async () => {
      await assertColumn("SettlementWindow", "autoRetryable", {
        dataType: "boolean",
        nullable: false,
        defaultIncludes: "true",
      });
      await assertIndexes(
        "SettlementWindow",
        "SettlementWindow_auto_status_autoRetryable_nextAttemptAt_idx",
      );
      await assertColumn("IndexerGap", "contractId", { dataType: "text", nullable: false });
      await assertColumn("IndexerGap", "requestedStartLedger", {
        dataType: "integer",
        nullable: false,
      });
      await assertColumn("IndexerGap", "retainedOldestLedger", {
        dataType: "integer",
        nullable: false,
      });
      await assertColumn("IndexerGap", "retainedLatestLedger", {
        dataType: "integer",
        nullable: false,
      });
      await assertColumn("IndexerGap", "reason", { dataType: "text", nullable: false });
      await assertColumn("IndexerGap", "detectedAt", {
        dataType: "timestamp without time zone",
        nullable: false,
        defaultIncludes: "CURRENT_TIMESTAMP",
      });
      await assertColumn("IndexerGap", "resolvedAt", {
        dataType: "timestamp without time zone",
        nullable: true,
      });
      await assertColumn("IndexerGap", "resolvedBy", { dataType: "text", nullable: true });
      await assertColumn("IndexerGap", "resolutionNote", { dataType: "text", nullable: true });
      await assertIndexes(
        "IndexerGap",
        "IndexerGap_contractId_requestedStartLedger_retainedOldestLe_key",
        "IndexerGap_resolvedAt_detectedAt_idx",
        "IndexerGap_contractId_resolvedAt_idx",
      );
    });
    await check("existing windows default retryable and gaps enforce uniqueness", async () => {
      const existing = await rows<{ autoRetryable: boolean; terminalAt: Date | null }>(
        `SELECT "autoRetryable", "terminalAt" FROM "SettlementWindow" WHERE "id" = $1`,
        ID.window,
      );
      assert.equal(existing[0]?.autoRetryable, true);
      assert.equal(existing[0]?.terminalAt?.toISOString(), T);

      await insertRow("IndexerGap", {
        id: "temp_gap_1",
        contractId: "CSEEDCONTRACT",
        requestedStartLedger: 1,
        retainedOldestLedger: 500,
        retainedLatestLedger: 1000,
        reason: "retention window shrank",
        detectedAt: T,
        resolvedAt: null,
      });
      const stored = await rows<{
        detectedAt: Date;
        resolvedAt: unknown;
        resolvedBy: unknown;
      }>(
        `SELECT "detectedAt", "resolvedAt", "resolvedBy"
           FROM "IndexerGap"
          WHERE "id" = 'temp_gap_1'`,
      );
      assert.ok(stored[0]?.detectedAt instanceof Date);
      assert.equal(stored[0]?.resolvedAt, null);
      assert.equal(stored[0]?.resolvedBy, null);
      await expectRejected(
        "duplicate unresolved IndexerGap",
        () =>
          insertRow("IndexerGap", {
            id: "temp_gap_duplicate",
            contractId: "CSEEDCONTRACT",
            requestedStartLedger: 1,
            retainedOldestLedger: 500,
            retainedLatestLedger: 1001,
            reason: "duplicate gap",
            detectedAt: T,
            resolvedAt: null,
          }),
        /unique|duplicate key|already exists/i,
      );
      await prisma.$executeRawUnsafe(
        `UPDATE "IndexerGap"
            SET "resolvedAt" = $1::timestamp(3), "resolvedBy" = 'operator', "resolutionNote" = 'replayed'
          WHERE "id" = 'temp_gap_1'`,
        T,
      );
      const resolved = await rows<{
        resolvedAt: Date;
        resolvedBy: string;
        resolutionNote: string;
      }>(
        `SELECT "resolvedAt", "resolvedBy", "resolutionNote"
           FROM "IndexerGap"
          WHERE "id" = 'temp_gap_1'`,
      );
      assert.equal(resolved[0]?.resolvedAt.toISOString(), T);
      assert.equal(resolved[0]?.resolvedBy, "operator");
      assert.equal(resolved[0]?.resolutionNote, "replayed");
    });
  });

  it("20261219000000_webhook_delivery_deduplication adds unique dedupe keys", async () => {
    const stage = "20261219000000_webhook_delivery_deduplication";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("dedupe key column and unique index exist", async () => {
      await assertColumn("WebhookDelivery", "dedupeKey", { dataType: "text", nullable: true });
      await assertIndexes("WebhookDelivery", "WebhookDelivery_dedupeKey_key");
    });
  });

  it("20261219000000_webhook_secret_encryption adds encrypted secret storage", async () => {
    const stage = "20261219000000_webhook_secret_encryption";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("encrypted secret columns and soft delete exist", async () => {
      await assertColumn("WebhookEndpoint", "secret", { dataType: "text", nullable: true });
      for (const column of [
        "secretCiphertext",
        "secretIv",
        "secretTag",
        "secretKeyVersion",
        "previousSecretCiphertext",
        "previousSecretIv",
        "previousSecretTag",
        "previousSecretKeyVersion",
      ]) {
        await assertColumn("WebhookEndpoint", column, { dataType: "text", nullable: true });
      }
      await assertColumn("WebhookEndpoint", "previousSecretExpiresAt", {
        dataType: "timestamp without time zone",
        nullable: true,
      });
      await assertColumn("WebhookEndpoint", "deletedAt", {
        dataType: "timestamp without time zone",
        nullable: true,
      });
      await assertIndexes("WebhookEndpoint", "WebhookEndpoint_deletedAt_idx");
    });
  });

  it("20261220000000_data_retention_archives adds archive storage and cleanup indexes", async () => {
    const stage = "20261220000000_data_retention_archives";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("archive table, columns, and indexes exist", async () => {
      await assertColumn("IndexedEventArchive", "id", { dataType: "text", nullable: false });
      await assertColumn("IndexedEventArchive", "contractId", { dataType: "text", nullable: false });
      await assertColumn("IndexedEventArchive", "ledger", { dataType: "integer", nullable: false });
      await assertColumn("IndexedEventArchive", "txHash", { dataType: "text", nullable: false });
      await assertColumn("IndexedEventArchive", "eventIndex", { dataType: "text", nullable: false });
      await assertColumn("IndexedEventArchive", "kind", { dataType: "text", nullable: false });
      await assertColumn("IndexedEventArchive", "payload", { dataType: "jsonb", nullable: false });
      await assertColumn("IndexedEventArchive", "processedAt", {
        dataType: "timestamp without time zone",
        nullable: false,
      });
      await assertColumn("IndexedEventArchive", "archivedAt", {
        dataType: "timestamp without time zone",
        nullable: false,
        defaultIncludes: "CURRENT_TIMESTAMP",
      });
      await assertIndexes(
        "IndexedEventArchive",
        "IndexedEventArchive_contractId_txHash_eventIndex_key",
        "IndexedEventArchive_contractId_ledger_idx",
        "IndexedEventArchive_archivedAt_idx",
      );
      await assertIndexes("RefreshToken", "RefreshToken_familyId_expiresAt_idx");
      await assertIndexes("WebhookDelivery", "WebhookDelivery_status_deliveredAt_idx");
      await assertIndexes("IndexedEvent", "IndexedEvent_processedAt_idx");
      await assertIndexes("Notification", "Notification_readAt_idx");
      await assertIndexes("WalletNonce", "WalletNonce_expiresAt_idx");
    });
  });

  it("20261221000000_authoritative_fee_tracking records quoted fees and drift flags", async () => {
    const stage = "20261221000000_authoritative_fee_tracking";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("payment fee tracking columns exist with safe defaults", async () => {
      await assertColumn("Payment", "quotedFee", { dataType: "bigint", nullable: true });
      await assertColumn("Payment", "feeDrift", {
        dataType: "boolean",
        nullable: false,
        defaultIncludes: "false",
      });
      const existing = await rows<{ feeDrift: boolean; quotedFee: unknown }>(
        `SELECT "feeDrift", "quotedFee" FROM "Payment" WHERE "id" = $1`,
        ID.payment,
      );
      assert.equal(existing[0]?.feeDrift, false);
      assert.equal(existing[0]?.quotedFee, null);
    });
  });

  it("20261222000000_account_lifecycle backfills verification and adds account tokens", async () => {
    const stage = "20261222000000_account_lifecycle";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("AccountToken schema, enum, and verification backfill exist", async () => {
      await assertColumn("User", "emailVerifiedAt", {
        dataType: "timestamp without time zone",
        nullable: true,
      });
      const user = await rows<{ emailVerifiedAt: Date | null }>(
        `SELECT "emailVerifiedAt" FROM "User" WHERE "id" = $1`,
        ID.user,
      );
      assert.equal(user[0]?.emailVerifiedAt?.toISOString(), T);

      await assertColumn("AccountToken", "id", { dataType: "text", nullable: false });
      await assertColumn("AccountToken", "userId", { dataType: "text", nullable: false });
      await assertColumn("AccountToken", "type", {
        dataType: "USER-DEFINED",
        nullable: false,
      });
      await assertColumn("AccountToken", "tokenHash", { dataType: "text", nullable: false });
      await assertColumn("AccountToken", "expiresAt", {
        dataType: "timestamp without time zone",
        nullable: false,
      });
      await assertColumn("AccountToken", "consumedAt", {
        dataType: "timestamp without time zone",
        nullable: true,
      });
      await assertColumn("AccountToken", "createdAt", {
        dataType: "timestamp without time zone",
        nullable: false,
        defaultIncludes: "CURRENT_TIMESTAMP",
      });
      await assertIndexes(
        "AccountToken",
        "AccountToken_tokenHash_key",
        "AccountToken_userId_type_createdAt_idx",
        "AccountToken_expiresAt_idx",
      );
      await assertForeignKey("AccountToken", "AccountToken_userId_fkey");
      const tokenTypes = await rows<{ enumlabel: string }>(
        `SELECT e.enumlabel
           FROM pg_enum e
           JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'AccountTokenType'
          ORDER BY e.enumlabel`,
      );
      assert.deepEqual(
        tokenTypes.map((entry) => entry.enumlabel),
        ["EMAIL_VERIFICATION", "PASSWORD_RESET"],
      );
    });
  });

  it("20261223000000_api_key_scopes_and_pending_states backfills read-only scopes", async () => {
    const stage = "20261223000000_api_key_scopes_and_pending_states";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("existing API keys receive least-privilege scopes", async () => {
      const keys = await rows<{ scopes: string[] }>(
        `SELECT "scopes" FROM "ApiKey" WHERE "id" = $1`,
        ID.apiKey,
      );
      assert.equal(keys[0]?.scopes.length, 13);
      assert.ok(keys[0]?.scopes.includes("profile:read"));
      assert.ok(keys[0]?.scopes.every((scope) => scope.endsWith(":read")));
      const pending = await rows<{ typname: string; enumlabel: string }>(
        `SELECT t.typname, e.enumlabel
           FROM pg_enum e
           JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname IN ('SubscriptionStatus', 'SettlementStatus')
            AND e.enumlabel = 'PENDING'
          ORDER BY t.typname`,
      );
      assert.deepEqual(
        pending.map((entry) => entry.typname),
        ["SettlementStatus", "SubscriptionStatus"],
      );
    });
  });

  it("20261224000000_indexer_failure_resolution keeps the original failure reason", async () => {
    const stage = "20261224000000_indexer_failure_resolution";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("resolution metadata columns exist and preserve the reason", async () => {
      await assertColumn("IndexerFailure", "resolvedBy", { dataType: "text", nullable: true });
      await assertColumn("IndexerFailure", "resolutionNote", { dataType: "text", nullable: true });
      await insertRow("IndexerFailure", {
        id: "temp_failure_resolution",
        contractId: "CSEEDCONTRACT",
        eventIndex: "seed-event-1",
        txHash: "seed-failure-tx",
        ledger: 12345,
        kind: "projection",
        reason: "original projection failure",
        createdAt: T,
        updatedAt: T,
      });
      await prisma.$executeRawUnsafe(
        `UPDATE "IndexerFailure"
            SET "resolvedAt" = $1::timestamp(3), "resolvedBy" = 'operator', "resolutionNote" = 'replayed'
          WHERE "id" = 'temp_failure_resolution'`,
        T,
      );
      const resolved = await rows<{
        reason: string;
        resolvedBy: string;
        resolutionNote: string;
      }>(
        `SELECT "reason", "resolvedBy", "resolutionNote"
           FROM "IndexerFailure"
          WHERE "id" = 'temp_failure_resolution'`,
      );
      assert.equal(resolved[0]?.reason, "original projection failure");
      assert.equal(resolved[0]?.resolvedBy, "operator");
      assert.equal(resolved[0]?.resolutionNote, "replayed");
    });
  });

  it("20261224000100_user_token_version defaults existing users to zero", async () => {
    const stage = "20261224000100_user_token_version";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("existing users receive token version zero and can be incremented", async () => {
      await assertColumn("User", "tokenVersion", {
        dataType: "integer",
        nullable: false,
        defaultIncludes: "0",
      });
      const existing = await rows<{ tokenVersion: number }>(
        `SELECT "tokenVersion" FROM "User" WHERE "id" = $1`,
        ID.user,
      );
      assert.equal(existing[0]?.tokenVersion, 0);
      await prisma.$executeRawUnsafe(
        `UPDATE "User" SET "tokenVersion" = "tokenVersion" + 1 WHERE "id" = $1`,
        ID.user,
      );
      const bumped = await rows<{ tokenVersion: number }>(
        `SELECT "tokenVersion" FROM "User" WHERE "id" = $1`,
        ID.user,
      );
      assert.equal(bumped[0]?.tokenVersion, 1);
    });
  });

  it("20261225000000_refund_executed_status adds EXECUTED without altering existing rows", async () => {
    const stage = "20261225000000_refund_executed_status";
    const check = <T>(assertion: string, fn: () => Promise<T> | T) => step(stage, assertion, fn);
    await check("prisma migrate deploy", () => applyMigration(stage));
    await check("baseline rows preserved", () => assertBaselinePreserved(stage));
    await check("RefundStatus accepts EXECUTED and existing refunds keep their status", async () => {
      const values = await rows<{ enumlabel: string }>(
        `SELECT e.enumlabel
           FROM pg_enum e
           JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'RefundStatus'
          ORDER BY e.enumsortorder`,
      );
      assert.deepEqual(
        values.map((entry) => entry.enumlabel),
        ["PENDING", "APPROVED", "REJECTED", "EXECUTED"],
      );
      const existing = await rows<{ status: string }>(
        `SELECT "status" FROM "Refund" WHERE "id" = $1`,
        ID.refund,
      );
      assert.equal(existing[0]?.status, "APPROVED");
      await prisma.$executeRawUnsafe(
        `UPDATE "Refund" SET "status" = 'EXECUTED' WHERE "id" = $1`,
        ID.refund,
      );
      const executed = await rows<{ status: string }>(
        `SELECT "status" FROM "Refund" WHERE "id" = $1`,
        ID.refund,
      );
      assert.equal(executed[0]?.status, "EXECUTED");
      await prisma.$executeRawUnsafe(
        `UPDATE "Refund" SET "status" = 'APPROVED' WHERE "id" = $1`,
        ID.refund,
      );
    });
  });

  it("migrations match the Prisma schema with no drift", async () => {
    const stage = "schema-drift";
    await step(stage, "prisma migrate diff --from-migrations --to-schema-datamodel --exit-code", () => {
      const result = runPrisma([
        "migrate",
        "diff",
        "--from-migrations",
        migrationsDir,
        "--to-schema-datamodel",
        schemaPath,
        "--shadow-database-url",
        shadowUrl,
        "--exit-code",
      ]);
      if (result.status !== 0) {
        throw new Error(
          `schema drift detected (exit ${String(result.status)})\n${result.stdout}\n${result.stderr}`,
        );
      }
    });
    await step(stage, "all migrations recorded as applied", async () => {
      const applied = await rows<{ migration_name: string; finished_at: Date | null }>(
        `SELECT migration_name, finished_at FROM "_prisma_migrations" ORDER BY migration_name`,
      );
      assert.deepEqual(
        applied.map((entry) => entry.migration_name),
        [...MIGRATIONS],
      );
      assert.ok(applied.every((entry) => entry.finished_at instanceof Date));
    });
  }, 120_000);

  it("drift check fails when the Prisma model diverges from migrations", async () => {
    await step("schema-drift-negative", "diff returns non-zero and reports driftProbe", () => {
      const driftedSchema = join(workDir, "schema-drift.prisma");
      const source = readFileSync(schemaPath, "utf8");
      const marker = "  @@index([status, settlementWindowId])";
      if (!source.includes(marker)) {
        throw new Error("Payment model anchor not found for drift probe");
      }
      const drifted = source.replace(
        marker,
        `${marker}\n  driftProbe String?`,
      );
      writeFileSync(driftedSchema, drifted);
      const result = runPrisma([
        "migrate",
        "diff",
        "--from-migrations",
        migrationsDir,
        "--to-schema-datamodel",
        driftedSchema,
        "--shadow-database-url",
        shadowUrl,
        "--exit-code",
      ]);
      if (result.status === 0) {
        throw new Error("expected migrate diff to report drift, but it exited 0");
      }
      assert.match(`${result.stdout}\n${result.stderr}`, /driftProbe/);
    });
  }, 60_000);

  it("negative data checks: altered or missing seeded rows are detected", async () => {
    await step("negative-data", "altered payment amount is detected and restored", async () => {
      const original = await rows<{ amount: string }>(
        `SELECT "amount" FROM "Payment" WHERE "id" = $1`,
        ID.payment,
      );
      await prisma.$executeRawUnsafe(
        `UPDATE "Payment" SET "amount" = "amount" + 1 WHERE "id" = $1`,
        ID.payment,
      );
      try {
        let caught: unknown;
        try {
          await assertBaselinePreserved("negative altered rows");
        } catch (error) {
          caught = error;
        }
        assert.ok(caught instanceof Error, "altered seeded row was not detected");
        assert.match(caught.message, /negative altered rows/);
        assert.match(caught.message, /table Payment/);
      } finally {
        await prisma.$executeRawUnsafe(
          `UPDATE "Payment" SET "amount" = $1::bigint WHERE "id" = $2`,
          original[0]?.amount ?? "0",
          ID.payment,
        );
      }
      await assertBaselinePreserved("negative restored rows");
    });
    await step("negative-data", "missing notification row is detected and restored", async () => {
      await prisma.$executeRawUnsafe(`DELETE FROM "Notification" WHERE "id" = $1`, ID.notification);
      try {
        let caught: unknown;
        try {
          await assertBaselinePreserved("negative missing rows");
        } catch (error) {
          caught = error;
        }
        assert.ok(caught instanceof Error, "missing seeded row was not detected");
        assert.match(caught.message, /negative missing rows/);
        assert.match(caught.message, /table Notification/);
      } finally {
        await insertRow("Notification", {
          id: ID.notification,
          userId: ID.user,
          merchantId: ID.merchant,
          channel: "in_app",
          title: "Seed notification",
          body: "Seed body",
          readAt: null,
          createdAt: T,
        });
      }
      await assertBaselinePreserved("negative restored notification");
    });
  }, 60_000);
});
