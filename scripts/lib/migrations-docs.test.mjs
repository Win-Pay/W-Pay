import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");
const migrationsDir = path.join(root, "packages/database/prisma/migrations");

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

const migrationNames = fs
  .readdirSync(migrationsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

const operationalDocs = [
  "docs/INSTALL.md",
  "docs/DEPLOYMENT.md",
  "docs/VERCEL.md",
  "docs/API.md",
  "DEPLOYMENTS.md",
  "docs/MIGRATIONS.md",
];

test("repository has the documented twenty-two migrations", () => {
  assert.equal(migrationNames.length, 22, `unexpected migration set: ${migrationNames.join(", ")}`);
  assert.equal(migrationNames[0], "0001_init");
  assert.equal(migrationNames.at(-1), "20261225000000_refund_executed_status");
});

test("operational docs reference 0010 and avoid stale counts", () => {
  const stalePatterns = [
    /\b10 migrations\b/i,
    /has 10 migrations/i,
    /confirm 10 applied migrations/i,
    /\b9 migrations\b/i,
    /has 9 migrations/i,
    /confirm 9 applied migrations/i,
    /0001_init\s+…\s+0009_payment_links/,
    /0001_init\s+\.\.\.\s+0009_payment_links/,
    /\b13 migrations\b/i,
    /has 13 migrations/i,
    /confirm 13 applied migrations/i,
    /0001_init\s+…\s+20261218000000_settlement_terminal_and_indexer_gap/,
    /\b14 migrations\b/i,
    /has 14 migrations/i,
    /confirm 14 applied migrations/i,
    /\b19 migrations\b/i,
    /has 19 migrations/i,
    /confirm 19 applied migrations/i,
    /0001_init\s+…\s+20261223000000_api_key_scopes_and_pending_states/,
    /\b21 migrations\b/i,
    /has 21 migrations/i,
    /confirm 21 applied migrations/i,
    /0001_init\s+…\s+20261224000100_user_token_version/,
    /0001_init\s+\.\.\.\s+20261224000100_user_token_version/,
  ];
  for (const doc of operationalDocs) {
    const contents = read(doc);
    assert.match(contents, /0010_notification_events/, `${doc} must mention migration 0010_notification_events`);
    assert.match(contents, /\b22\b/, `${doc} must state the current 22-migration count`);
    for (const pattern of stalePatterns) {
      assert.doesNotMatch(contents, pattern, `${doc} still contains stale migration text: ${pattern}`);
    }
  }
});

test("hosted status docs name all pending migrations", () => {
  for (const doc of ["docs/DEPLOYMENT.md", "docs/VERCEL.md", "docs/API.md", "DEPLOYMENTS.md"]) {
    const contents = read(doc);
    const flat = contents.replace(/\s+/g, " ");
    for (const name of [
      "0008_settlement_automation",
      "0009_payment_links",
      "0010_notification_events",
      "0010_refresh_token_rotated_at",
      "0011_settlement_terminal_at",
      "20261218000000_settlement_terminal_and_indexer_gap",
      "20261225000000_refund_executed_status",
    ]) {
      assert.match(flat, new RegExp(name), `${doc} must mention ${name}`);
    }
    assert.match(flat, /7 migrations|migrated at 7/, `${doc} must state the hosted 7-migration baseline`);
    assert.match(flat, /pending|not\*{0,2}\s+applied/i, `${doc} must mark pending migrations on hosted`);
  }
});

test("canonical migration runbook contains the verification checklist and its commands", () => {
  const runbook = read("docs/MIGRATIONS.md");
  for (const name of migrationNames) {
    assert.ok(runbook.includes(name), `docs/MIGRATIONS.md must list ${name}`);
  }
  for (const fragment of [
    "prisma migrate status",
    "0008_settlement_automation",
    "0009_payment_links",
    "0010_notification_events",
    "20261225000000_refund_executed_status",
    "Notification",
    "dedupeKey",
    "_prisma_migrations",
    "PaymentLink",
    "/v1/payment-links",
    "/v1/invoices/public/",
    "/v1/admin/settlements/automation",
    "/v1/assets",
  ]) {
    assert.ok(runbook.includes(fragment), `docs/MIGRATIONS.md must include ${fragment}`);
  }
});
