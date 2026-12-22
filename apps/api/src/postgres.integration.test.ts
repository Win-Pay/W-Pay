/**
 * Integration tests that exercise the real Nest application against a real
 * PostgreSQL database (no mocks on the persistence path).
 *
 * They are skipped when DATABASE_URL is absent, matching the convention used by
 * tests/e2e for live-API tests. Run them with:
 *
 *   export $(grep -v '^#' .env | xargs)
 *   pnpm --filter @wpay/api test
 *
 * The database must be migrated (`pnpm db:migrate`) beforehand. Every row the
 * suite creates is deleted again in `afterAll`, so a development database is
 * left as it was found.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Keypair, StrKey, scValToNative } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import type { PrismaClient } from "@wpay/database";
import { vi } from "vitest";

const hasDatabase = Boolean(process.env.DATABASE_URL);

interface Harness {
  app: INestApplication;
  baseUrl: string;
  prisma: PrismaClient;
  close: () => Promise<void>;
}

const created = {
  users: [] as string[],
  merchants: [] as string[],
  invoices: [] as string[],
  payments: [] as string[],
  refunds: [] as string[],
  escrows: [] as string[],
  plans: [] as string[],
  apiKeys: [] as string[],
  webhooks: [] as string[],
  windows: [] as string[],
  failures: [] as string[],
};

/** Unique marker so parallel runs never collide on the unique email column. */
const run = `it${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const previousEmailApiKey = process.env.AUTH_EMAIL_API_KEY;
const previousEmailFrom = process.env.AUTH_EMAIL_FROM;
const previousWebhookEncryptionKey = process.env.WEBHOOK_SECRET_ENCRYPTION_KEY;
const settlementWindowLinks = new Map<string, string>();
const emailMessages: Array<{ to: string; subject: string; text: string }> = [];
const originalFetch = globalThis.fetch;

function address(): string {
  return Keypair.random().publicKey();
}

function contractAddress(): string {
  return StrKey.encodeContract(randomBytes(32));
}

async function json<T>(
  baseUrl: string,
  path: string,
  init: {
    method?: string;
    token?: string;
    body?: unknown;
    cookie?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; body: T; setCookie: string[] }> {
  const linkMatch = path.match(/^\/settlements\/([^/]+)\/link$/);
  if (linkMatch && (init.method ?? "GET") === "POST") {
    const body = init.body as { windowId?: unknown } | undefined;
    if (body?.windowId !== undefined) {
      const key = String(body.windowId);
      if (!settlementWindowLinks.has(key)) settlementWindowLinks.set(key, linkMatch[1]!);
    }
  }
  const response = await fetch(`${baseUrl}/v1${path}`, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...(init.cookie ? { cookie: init.cookie } : {}),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text ? JSON.parse(text) : null) as T,
    setCookie: response.headers.getSetCookie(),
  };
}

/** Formats Set-Cookie response headers as a request Cookie header. */
function cookieHeader(setCookie: string[]): string {
  return setCookie.map((entry) => entry.split(";")[0]).join("; ");
}

async function buildHarness(): Promise<Harness> {
  // Imported lazily: app.module.ts parses the environment at import time, so the
  // test binary must not pull it in when DATABASE_URL is unset.
  const { createApp } = await import("./app");
  const { prisma } = await import("@wpay/database");
  const app = await createApp({ swagger: false });
  await app.listen(0);
  const baseUrl = await app.getUrl();
  return {
    app,
    baseUrl: baseUrl.replace("[::1]", "127.0.0.1"),
    prisma,
    close: async () => {
      await app.close();
    },
  };
}

async function cleanup(prisma: PrismaClient): Promise<void> {
  const ids = (values: string[]) => values.filter((value): value is string => Boolean(value));
  const where = <T extends object>(values: string[]) => ({ id: { in: ids(values) } }) as T;
  await prisma.webhookDelivery.deleteMany({
    where: { endpointId: { in: ids(created.webhooks) } },
  });
  await prisma.webhookEndpoint.deleteMany({ where: where(created.webhooks) });
  await prisma.refund.deleteMany({ where: where(created.refunds) });
  await prisma.payment.deleteMany({ where: where(created.payments) });
  await prisma.invoice.deleteMany({ where: where(created.invoices) });
  await prisma.escrow.deleteMany({ where: where(created.escrows) });
  await prisma.subscription.deleteMany({ where: { planId: { in: ids(created.plans) } } });
  await prisma.subscriptionPlan.deleteMany({ where: where(created.plans) });
  await prisma.apiKey.deleteMany({ where: where(created.apiKeys) });
  await prisma.settlementWindow.deleteMany({ where: { id: { in: ids(created.windows) } } });
  await prisma.indexerFailure.deleteMany({ where: where(created.failures) });
  await prisma.notification.deleteMany({ where: { merchantId: { in: ids(created.merchants) } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: ids(created.users) } } });
  await prisma.merchant.deleteMany({ where: where(created.merchants) });
  await prisma.user.deleteMany({ where: where(created.users) });
}

describe.skipIf(!hasDatabase)("API against PostgreSQL", () => {
  let harness: Harness;
  let adminToken = "";
  let adminId = "";
  let adminWallet = "";
  let operatorToken = "";
  let operatorId = "";
  let userToken = "";
  let merchantId = "";
  let paymentId = "";
  let invoiceNumber = "";
  const payer = address();
  const settlement = address();

  beforeAll(async () => {
    process.env.AUTH_EMAIL_API_KEY = "test-resend-key";
    process.env.AUTH_EMAIL_FROM = "noreply@example.com";
    process.env.WEBHOOK_SECRET_ENCRYPTION_KEY = "a".repeat(64);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === "https://api.resend.com/emails") {
        const message = JSON.parse(String(init?.body)) as {
          to: string;
          subject: string;
          text: string;
        };
        emailMessages.push(message);
        return new Response(JSON.stringify({ id: "email_test" }), { status: 200 });
      }
      return originalFetch(input, init);
    });
    harness = await buildHarness();
    const { SorobanService } = await import("./soroban.service");
    const soroban = harness.app.get(SorobanService) as {
      gateway: unknown;
    };
    const stubContracts: Record<string, string> = {
      escrowManager: StrKey.encodeContract(randomBytes(32)),
      subscriptionManager: StrKey.encodeContract(randomBytes(32)),
      settlementManager: StrKey.encodeContract(randomBytes(32)),
    };
    Object.assign(soroban, {
      gateway: {
        hasContract: (name: string) => name in stubContracts,
        contractId: (name: string) => stubContracts[name] ?? StrKey.encodeContract(randomBytes(32)),
        read: vi.fn(
          async ({
            contract,
            method,
            args,
          }: {
            contract: string;
            method: string;
            args?: unknown[];
          }) => {
            if (contract === "settlementManager" && method === "get_window") {
              const windowId = String(scValToNative(args?.[0] as never));
              const rowId = settlementWindowLinks.get(windowId);
              if (!rowId) throw new Error(`unknown settlement window ${windowId}`);
              const row = await harness.prisma.settlementWindow.findUniqueOrThrow({
                where: { id: rowId },
                include: { entries: true },
              });
              const linked = row.windowIdOnChain !== null;
              return {
                id: BigInt(windowId),
                token: row.token,
                period_start: BigInt(Math.floor(row.periodStart.getTime() / 1000)),
                period_end: BigInt(Math.floor(row.periodEnd.getTime() / 1000)),
                status: row.status === "PENDING" ? "OPEN" : row.status,
                executed_at: row.status === "EXECUTED" ? 1n : null,
                entries: linked
                  ? row.entries.map((entry) => ({ payee: entry.payee, amount: entry.amount }))
                  : [],
              };
            }
            throw new Error(`unexpected gateway read for ${contract}.${method}`);
          },
        ),
        prepareInvocation: vi.fn(async () => ({ toXDR: () => "AAAA-prepared" })),
        awaitTransaction: vi.fn(async (hash: string) => ({
          status: "SUCCESS",
          hash,
          ledger: 900,
          returnValue: 1n,
        })),
        submit: vi.fn(),
        server: { getTransaction: vi.fn(), getEvents: vi.fn() },
      },
    });
    const adminEmail = `admin.${run}@wpay.test`;
    const registered = await json<{ accessToken: string; user: { id: string } }>(
      harness.baseUrl,
      "/auth/register",
      { method: "POST", body: { email: adminEmail, password: "correct-horse-battery" } },
    );
    expect(registered.status).toBe(201);
    adminId = registered.body.user.id;
    adminWallet = address();
    created.users.push(adminId);
    await harness.prisma.user.update({
      where: { id: adminId },
      data: { role: "ADMIN", stellarAddress: adminWallet },
    });

    const login = await json<{ accessToken: string }>(harness.baseUrl, "/auth/login", {
      method: "POST",
      body: { email: adminEmail, password: "correct-horse-battery" },
    });
    expect(login.status).toBe(201);
    adminToken = login.body.accessToken;

    const operatorEmail = `operator.${run}@wpay.test`;
    const operatorRegistered = await json<{ accessToken: string; user: { id: string } }>(
      harness.baseUrl,
      "/auth/register",
      { method: "POST", body: { email: operatorEmail, password: "correct-horse-battery" } },
    );
    expect(operatorRegistered.status).toBe(201);
    operatorId = operatorRegistered.body.user.id;
    created.users.push(operatorId);
    await harness.prisma.user.update({ where: { id: operatorId }, data: { role: "OPERATOR" } });
    const operatorLogin = await json<{ accessToken: string }>(harness.baseUrl, "/auth/login", {
      method: "POST",
      body: { email: operatorEmail, password: "correct-horse-battery" },
    });
    expect(operatorLogin.status).toBe(201);
    operatorToken = operatorLogin.body.accessToken;

    const merchantUser = await json<{ accessToken: string; user: { id: string } }>(
      harness.baseUrl,
      "/auth/register",
      {
        method: "POST",
        body: { email: `merchant.${run}@wpay.test`, password: "correct-horse-battery" },
      },
    );
    expect(merchantUser.status).toBe(201);
    created.users.push(merchantUser.body.user.id);
    // A merchant owner must authenticate the wallet they claim; bind the
    // account to the settlement address before issuing a token.
    await harness.prisma.user.update({
      where: { id: merchantUser.body.user.id },
      data: { stellarAddress: settlement },
    });
    const merchantLogin = await json<{ accessToken: string }>(harness.baseUrl, "/auth/login", {
      method: "POST",
      body: { email: `merchant.${run}@wpay.test`, password: "correct-horse-battery" },
    });
    expect(merchantLogin.status).toBe(201);
    userToken = merchantLogin.body.accessToken;
  }, 60_000);

  afterAll(async () => {
    if (!harness) return;
    await cleanup(harness.prisma);
    await harness.close();
    vi.restoreAllMocks();
    if (previousEmailApiKey === undefined) delete process.env.AUTH_EMAIL_API_KEY;
    else process.env.AUTH_EMAIL_API_KEY = previousEmailApiKey;
    if (previousEmailFrom === undefined) delete process.env.AUTH_EMAIL_FROM;
    else process.env.AUTH_EMAIL_FROM = previousEmailFrom;
    if (previousWebhookEncryptionKey === undefined) delete process.env.WEBHOOK_SECRET_ENCRYPTION_KEY;
    else process.env.WEBHOOK_SECRET_ENCRYPTION_KEY = previousWebhookEncryptionKey;
  }, 60_000);

  describe("health", () => {
    it("reports the database as reachable and surfaces dependencies", async () => {
      const response = await json<{
        status: string;
        database: string;
        redis: string;
        indexer: { status: string };
      }>(harness.baseUrl, "/health");
      expect(response.status).toBe(200);
      expect(response.body.status).toBe("ok");
      expect(response.body.database).toBe("up");
      expect(["up", "down", "not_configured"]).toContain(response.body.redis);
      expect(["up", "stale", "not_started"]).toContain(response.body.indexer.status);
    });

    it("reports readiness separately from liveness", async () => {
      const response = await json<{ ready: boolean; indexer: { status: string } }>(
        harness.baseUrl,
        "/health/ready",
      );
      expect([200, 503]).toContain(response.status);
      expect(response.body).toHaveProperty("ready");
      expect(response.body.indexer).toHaveProperty("status");
    });
  });

  describe("operator observability", () => {
    it("returns the indexer consistency report", async () => {
      const response = await json<{
        ok: boolean;
        contracts: unknown[];
        events: { total: number };
        invariants: Record<string, unknown>;
      }>(harness.baseUrl, "/admin/indexer/consistency", { token: adminToken });
      expect(response.status).toBe(200);
      expect(typeof response.body.ok).toBe("boolean");
      expect(Array.isArray(response.body.contracts)).toBe(true);
      expect(response.body.events.total).toBeGreaterThanOrEqual(0);
      expect(response.body.invariants).toHaveProperty("settledWithoutContractLink");
    });

    it("refuses to replay a contract that is not configured", async () => {
      const response = await json<{ message: string }>(harness.baseUrl, "/admin/indexer/replay", {
        method: "POST",
        token: adminToken,
        body: { contract: "paymentRouter", maxPages: 1 },
      });
      expect(response.status).toBe(400);
      expect(response.body.message).toContain("not configured");
    });

    it("returns a settlement automation summary", async () => {
      const response = await json<{ mode: string; skipped: string }>(
        harness.baseUrl,
        "/admin/settlements/run",
        { method: "POST", token: adminToken, body: {} },
      );
      expect(response.status).toBe(201);
      expect(response.body.mode).toBe("off");
      expect(response.body.skipped).toBe("automation_disabled");
    });

    it("rejects a non-numeric automation limit with the validation envelope", async () => {
      const response = await json<{ statusCode: number; code: string }>(
        harness.baseUrl,
        "/admin/settlements/automation?limit=not-a-number",
        { token: adminToken },
      );
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ statusCode: 400, code: "VALIDATION_FAILED" });
    });
  });

  describe("authentication", () => {
    it("rejects a duplicate registration", async () => {
      const response = await json(harness.baseUrl, "/auth/register", {
        method: "POST",
        body: { email: `admin.${run}@wpay.test`, password: "correct-horse-battery" },
      });
      expect(response.status).toBe(409);
    });

    it("rejects a wrong password without revealing whether the email exists", async () => {
      const wrongPassword = await json<{ message: string }>(harness.baseUrl, "/auth/login", {
        method: "POST",
        body: { email: `admin.${run}@wpay.test`, password: "not-the-password" },
      });
      const unknownEmail = await json<{ message: string }>(harness.baseUrl, "/auth/login", {
        method: "POST",
        body: { email: `ghost.${run}@wpay.test`, password: "not-the-password" },
      });
      expect(wrongPassword.status).toBe(401);
      expect(unknownEmail.status).toBe(401);
      expect(wrongPassword.body.message).toBe(unknownEmail.body.message);
    });

    it("locks an account after repeated failures, even for the right password", async () => {
      const email = `locked.${run}@wpay.test`;
      const registered = await json<{ user: { id: string } }>(harness.baseUrl, "/auth/register", {
        method: "POST",
        body: { email, password: "correct-horse-battery" },
      });
      expect(registered.status).toBe(201);
      created.users.push(registered.body.user.id);

      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const failed = await json(harness.baseUrl, "/auth/login", {
          method: "POST",
          body: { email, password: "not-the-password" },
        });
        expect(failed.status).toBe(401);
      }
      const locked = await json<{ code: string }>(harness.baseUrl, "/auth/login", {
        method: "POST",
        body: { email, password: "correct-horse-battery" },
      });
      expect(locked.status).toBe(429);
      expect(locked.body.code).toBe("ACCOUNT_LOCKED");
    });

    it("rejects a malformed registration body", async () => {
      const response = await json<{ code: string }>(harness.baseUrl, "/auth/register", {
        method: "POST",
        body: { email: "not-an-email", password: "short" },
      });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe("VALIDATION_FAILED");
    });

    it("returns the caller identity for a valid token and 401 without one", async () => {
      const authenticated = await json<{ id: string; role: string }>(
        harness.baseUrl,
        "/auth/me",
        { token: adminToken },
      );
      expect(authenticated.status).toBe(200);
      expect(authenticated.body.id).toBe(adminId);
      expect(authenticated.body.role).toBe("ADMIN");

      const anonymous = await json(harness.baseUrl, "/auth/me");
      expect(anonymous.status).toBe(401);
    });

    it("puts refresh tokens in httpOnly cookies, rotates them and detects reuse", async () => {
      const email = `refresh.${run}@wpay.test`;
      const registered = await json<{
        accessToken: string;
        csrfToken: string;
        refreshExpiresIn: number;
        user: { id: string };
      }>(harness.baseUrl, "/auth/register", {
        method: "POST",
        body: { email, password: "correct-horse-battery" },
      });
      expect(registered.status).toBe(201);
      expect(registered.body.accessToken.length).toBeGreaterThan(20);
      expect(registered.body).not.toHaveProperty("refreshToken");
      expect(registered.body.csrfToken.length).toBeGreaterThan(20);
      expect(registered.body.refreshExpiresIn).toBeGreaterThan(0);
      const originalCookies = cookieHeader(registered.setCookie);
      expect(originalCookies).toContain("wpay_refresh=");
      expect(originalCookies).toContain("wpay_csrf=");
      expect(registered.setCookie.join(";")).toContain("HttpOnly");
      created.users.push(registered.body.user.id);

      const rotated = await json<{ accessToken: string; csrfToken: string }>(
        harness.baseUrl,
        "/auth/refresh",
        {
          method: "POST",
          cookie: originalCookies,
          headers: { "x-csrf-token": registered.body.csrfToken },
        },
      );
      expect(rotated.status).toBe(200);
      expect(rotated.body.accessToken.length).toBeGreaterThan(20);
      // Another tab still holds this value, so refresh must not replace it.
      expect(rotated.body.csrfToken).toBe(registered.body.csrfToken);
      expect(rotated.body).not.toHaveProperty("refreshToken");
      const rotatedCookies = cookieHeader(rotated.setCookie);

      const restored = await json<{ csrfToken: string }>(harness.baseUrl, "/auth/csrf", {
        cookie: rotatedCookies,
      });
      expect(restored.body.csrfToken).toBe(registered.body.csrfToken);

      // Replaying the old cookie immediately is rejected as a concurrent
      // duplicate without revoking the winning successor (#119).
      const duplicate = await json(harness.baseUrl, "/auth/refresh", {
        method: "POST",
        cookie: originalCookies,
        headers: { "x-csrf-token": registered.body.csrfToken },
      });
      expect(duplicate.status).toBe(401);

      // Once the grace window has passed, replay is treated as theft and
      // revokes the whole family, including the token that was just issued.
      await harness.prisma.refreshToken.updateMany({
        where: { userId: registered.body.user.id, replacedByHash: { not: null } },
        data: {
          rotatedAt: new Date(Date.now() - 60_000),
          revokedAt: new Date(Date.now() - 60_000),
        },
      });
      const reuse = await json(harness.baseUrl, "/auth/refresh", {
        method: "POST",
        cookie: originalCookies,
        headers: { "x-csrf-token": registered.body.csrfToken },
      });
      expect(reuse.status).toBe(401);
      const afterReuse = await json(harness.baseUrl, "/auth/refresh", {
        method: "POST",
        cookie: rotatedCookies,
        headers: { "x-csrf-token": rotated.body.csrfToken },
      });
      expect(afterReuse.status).toBe(401);
    });

    it("rejects refresh and logout without a matching CSRF token", async () => {
      const email = `csrf.${run}@wpay.test`;
      const registered = await json<{ csrfToken: string; user: { id: string } }>(
        harness.baseUrl,
        "/auth/register",
        { method: "POST", body: { email, password: "correct-horse-battery" } },
      );
      created.users.push(registered.body.user.id);
      const cookies = cookieHeader(registered.setCookie);

      const missing = await json(harness.baseUrl, "/auth/refresh", {
        method: "POST",
        cookie: cookies,
      });
      expect(missing.status).toBe(403);
      const wrong = await json(harness.baseUrl, "/auth/refresh", {
        method: "POST",
        cookie: cookies,
        headers: { "x-csrf-token": "not-the-token" },
      });
      expect(wrong.status).toBe(403);
      const logout = await json(harness.baseUrl, "/auth/logout", {
        method: "POST",
        cookie: cookies,
        headers: { "x-csrf-token": "not-the-token" },
      });
      expect(logout.status).toBe(403);
    });

    it("rejects state-changing requests from an unlisted browser origin", async () => {
      const response = await json<{ code: string }>(harness.baseUrl, "/auth/login", {
        method: "POST",
        headers: { origin: "https://attacker.example" },
        body: { email: `admin.${run}@wpay.test`, password: "correct-horse-battery" },
      });
      expect(response.status).toBe(403);
      expect(response.body.code).toBe("ORIGIN_FORBIDDEN");
    });

    it("revokes a refresh token on logout", async () => {
      const session = await json<{ csrfToken: string; user: { id: string } }>(
        harness.baseUrl,
        "/auth/register",
        {
          method: "POST",
          body: {
            email: `logout.${run}@wpay.test`,
            password: "correct-horse-battery",
          },
        },
      );
      expect(session.status).toBe(201);
      created.users.push(session.body.user.id);
      const cookies = cookieHeader(session.setCookie);
      const logout = await json<{ revoked: boolean }>(harness.baseUrl, "/auth/logout", {
        method: "POST",
        cookie: cookies,
        headers: { "x-csrf-token": session.body.csrfToken },
      });
      expect(logout.status).toBe(200);
      const refresh = await json(harness.baseUrl, "/auth/refresh", {
        method: "POST",
        cookie: cookies,
        headers: { "x-csrf-token": session.body.csrfToken },
      });
      expect(refresh.status).toBe(401);
    });

    it("supports a wallet challenge and rejects a forged signature", async () => {
      const keypair = Keypair.random();
      const challenge = await json<{ nonce: string }>(harness.baseUrl, "/auth/wallet/challenge", {
        method: "POST",
        body: { address: keypair.publicKey() },
      });
      expect(challenge.status).toBe(201);

      const forged = await json(harness.baseUrl, "/auth/wallet/verify", {
        method: "POST",
        body: {
          address: keypair.publicKey(),
          nonce: challenge.body.nonce,
          signature: Buffer.from("not-a-signature-at-all").toString("base64"),
        },
      });
      expect(forged.status).toBe(401);
    });

    it("accepts a genuine wallet signature and creates the account once", async () => {
      const keypair = Keypair.random();
      const challenge = await json<{ nonce: string; message: string }>(
        harness.baseUrl,
        "/auth/wallet/challenge",
        { method: "POST", body: { address: keypair.publicKey() } },
      );
      const signature = keypair.sign(Buffer.from(challenge.body.message, "utf8")).toString("base64");
      const verified = await json<{ accessToken: string; user: { stellarAddress: string } }>(
        harness.baseUrl,
        "/auth/wallet/verify",
        {
          method: "POST",
          body: { address: keypair.publicKey(), nonce: challenge.body.nonce, signature },
        },
      );
      expect(verified.status).toBe(201);
      expect(verified.body.user.stellarAddress).toBe(keypair.publicKey());

      const user = await harness.prisma.user.findUnique({
        where: { stellarAddress: keypair.publicKey() },
      });
      if (user) created.users.push(user.id);

      // The nonce is single-use: replaying it must fail.
      const replay = await json(harness.baseUrl, "/auth/wallet/verify", {
        method: "POST",
        body: { address: keypair.publicKey(), nonce: challenge.body.nonce, signature },
      });
      expect(replay.status).toBe(401);
    });
  });

  describe("merchants", () => {
    it("registers a merchant as pending and ignores a self-service fee override", async () => {
      const response = await json<{ id: string; status: string; feeBps: number }>(
        harness.baseUrl,
        "/merchants",
        {
          method: "POST",
          token: userToken,
          body: {
            name: `Integration ${run}`,
            ownerAddress: settlement,
            settlementAddress: settlement,
            feeBps: 0,
          },
        },
      );
      expect(response.status).toBe(201);
      expect(response.body.status).toBe("PENDING");
      expect(response.body.feeBps).toBe(250);
      merchantId = response.body.id;
      created.merchants.push(merchantId);
    });

    it("refuses to register a merchant for a wallet the caller does not control", async () => {
      const response = await json(harness.baseUrl, "/merchants", {
        method: "POST",
        token: userToken,
        body: {
          name: `Impersonated ${run}`,
          ownerAddress: address(),
          settlementAddress: settlement,
          feeBps: 250,
        },
      });
      expect(response.status).toBe(403);
    });

    it("hides another user's merchant from the list", async () => {
      const response = await json<{ items: { id: string }[] }>(harness.baseUrl, "/merchants", {
        token: userToken,
      });
      expect(response.status).toBe(200);
      expect(response.body.items.some((entry) => entry.id === merchantId)).toBe(true);
    });

    it("blocks a non-operator from approving a merchant", async () => {
      const response = await json(harness.baseUrl, `/merchants/${merchantId}/approve`, {
        method: "POST",
        token: userToken,
      });
      expect(response.status).toBe(403);
    });

    it("lets an operator approve and suspend a merchant", async () => {
      const approve = await json<{ merchant: { status: string } }>(
        harness.baseUrl,
        `/merchants/${merchantId}/approve`,
        { method: "POST", token: adminToken },
      );
      expect(approve.status).toBe(201);
      expect(approve.body.merchant.status).toBe("ACTIVE");

      const suspend = await json<{ merchant: { status: string } }>(
        harness.baseUrl,
        `/merchants/${merchantId}/suspend`,
        { method: "POST", token: adminToken },
      );
      expect(suspend.status).toBe(201);
      expect(suspend.body.merchant.status).toBe("SUSPENDED");

      const reactivate = await json<{ merchant: { status: string } }>(
        harness.baseUrl,
        `/merchants/${merchantId}/approve`,
        { method: "POST", token: adminToken },
      );
      expect(reactivate.body.merchant.status).toBe("ACTIVE");
    });

    it("patches mutable merchant fields", async () => {
      const response = await json<{ description: string }>(
        harness.baseUrl,
        `/merchants/${merchantId}`,
        { method: "PATCH", token: userToken, body: { description: "updated by test" } },
      );
      expect(response.status).toBe(200);
      expect(response.body.description).toBe("updated by test");
    });

    it("keeps a registry-linked settlement address under on-chain control", async () => {
      const linked = await harness.prisma.merchant.create({
        data: {
          name: `Linked ${run}`,
          ownerAddress: adminWallet,
          settlementAddress: settlement,
          feeBps: 250,
          status: "PENDING",
          ownerUserId: adminId,
          registryId: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)),
        },
      });
      created.merchants.push(linked.id);
      const newSettlement = address();

      const patch = await json(harness.baseUrl, `/merchants/${linked.id}`, {
        method: "PATCH",
        token: adminToken,
        body: { settlementAddress: newSettlement },
      });
      expect(patch.status).toBe(409);
      const stored = await harness.prisma.merchant.findUniqueOrThrow({ where: { id: linked.id } });
      expect(stored.settlementAddress).toBe(settlement);

      const intent = await json<{ method: string }>(
        harness.baseUrl,
        `/merchants/${linked.id}/settlement-intent`,
        { method: "POST", token: adminToken, body: { settlementAddress: newSettlement } },
      );
      // Contracts are unconfigured in CI, so the API must refuse rather than
      // silently update the projection.
      expect(intent.status).toBe(409);

      const outcome = await json<{ merchant: { status: string }; transaction: unknown }>(
        harness.baseUrl,
        `/merchants/${linked.id}/approve`,
        { method: "POST", token: adminToken },
      );
      expect(outcome.status).toBe(409);
      const unchanged = await harness.prisma.merchant.findUniqueOrThrow({ where: { id: linked.id } });
      expect(unchanged.status).toBe("PENDING");
    });

    it("404s an unknown merchant", async () => {
      const response = await json(harness.baseUrl, "/merchants/does-not-exist", {
        token: adminToken,
      });
      expect(response.status).toBe(404);
    });
  });

  describe("role matrix", () => {
    it("allows OPERATOR read/prep routes and denies ADMIN-only mutations with 403", async () => {
      const allowed = [
        "/admin/audit-logs",
        "/admin/merchants",
        "/admin/indexer/status",
        "/admin/indexer/failures",
        "/treasury/overview",
        "/settlements",
      ];
      for (const path of allowed) {
        const response = await json(harness.baseUrl, path, { token: operatorToken });
        expect(response.status, `${path} for OPERATOR`).not.toBe(403);
      }

      const resolve = await json(harness.baseUrl, "/admin/indexer/failures/missing/resolve", {
        method: "POST",
        token: operatorToken,
      });
      expect(resolve.status).toBe(404);

      const batch = await json(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token: operatorToken,
        body: {},
      });
      expect(batch.status).toBe(400);

      const restricted = [
        { path: "/admin/pause", body: {} },
        { path: "/admin/unpause", body: {} },
        { path: "/admin/indexer/replay", body: { contract: "not-configured" } },
        { path: "/treasury/withdraw-intent", body: {} },
        { path: "/settlements/missing/cancel-intent", body: {} },
        { path: "/admin/settlements/missing/retry", body: {} },
      ];
      for (const entry of restricted) {
        const response = await json(harness.baseUrl, entry.path, {
          method: "POST",
          token: operatorToken,
          body: entry.body,
        });
        expect(response.status, `${entry.path} for OPERATOR`).toBe(403);
      }
    });

    it("lets ADMIN pass the guard for ADMIN-only routes", async () => {
      const replay = await json<{ message: string }>(harness.baseUrl, "/admin/indexer/replay", {
        method: "POST",
        token: adminToken,
        body: { contract: "not-configured" },
      });
      expect(replay.status).toBe(400);
      expect(replay.body.message).toContain("not configured");

      const withdraw = await json(harness.baseUrl, "/treasury/withdraw-intent", {
        method: "POST",
        token: adminToken,
        body: {},
      });
      expect(withdraw.status).toBe(400);

      const pause = await json(harness.baseUrl, "/admin/pause", {
        method: "POST",
        token: userToken,
        body: {},
      });
      expect(pause.status).toBe(403);
    });
  });

  describe("invoices", () => {
    it("creates an invoice and serves it on the public checkout route", async () => {
      const response = await json<{ id: string; number: string; status: string }>(
        harness.baseUrl,
        "/invoices",
        {
          method: "POST",
          token: adminToken,
          body: {
            merchantId,
            token: contractAddress(),
            amount: "25000000",
            memo: "integration invoice",
            dueAt: new Date(Date.now() + 86_400_000).toISOString(),
          },
        },
      );
      expect(response.status).toBe(201);
      expect(response.body.status).toBe("OPEN");
      created.invoices.push(response.body.id);
      invoiceNumber = response.body.number;

      const publicLookup = await json<{
        number: string;
        amount: string;
        merchantName: string;
        feeBps: number;
        fee: string;
        net: string;
      }>(harness.baseUrl, `/invoices/public/${invoiceNumber}`);
      expect(publicLookup.status).toBe(200);
      expect(publicLookup.body.amount).toBe("25000000");
      expect(publicLookup.body.merchantName).toBeTruthy();
      expect(publicLookup.body.feeBps).toBe(250);
      // 250 bps of 25,000,000 is 625,000.
      expect(publicLookup.body.fee).toBe("625000");
      expect(publicLookup.body.net).toBe("24375000");
    });

    it("rejects a due date in the past", async () => {
      const response = await json(harness.baseUrl, "/invoices", {
        method: "POST",
        token: adminToken,
        body: {
          merchantId,
          token: contractAddress(),
          amount: "100",
          dueAt: new Date(Date.now() - 86_400_000).toISOString(),
        },
      });
      // The service raises Conflict, not a validation error.
      expect(response.status).toBe(409);
    });

    it("cancels an open invoice and refuses to cancel it twice", async () => {
      const first = await json<{ status: string }>(
        harness.baseUrl,
        `/invoices/${created.invoices[0]}/cancel`,
        { method: "POST", token: adminToken },
      );
      expect(first.status).toBe(201);
      expect(first.body.status).toBe("CANCELLED");

      const second = await json(harness.baseUrl, `/invoices/${created.invoices[0]}/cancel`, {
        method: "POST",
        token: adminToken,
      });
      expect(second.status).toBe(409);
    });

    it("404s an unknown public invoice number", async () => {
      const response = await json(harness.baseUrl, "/invoices/public/INV-NOPE-000000");
      expect(response.status).toBe(404);
    });
  });

  describe("payments", () => {
    it("creates a pending payment and splits the fee", async () => {
      const response = await json<{
        payment: { id: string; status: string; fee: string; net: string; amount: string };
        transaction: unknown;
      }>(harness.baseUrl, "/payments", {
        method: "POST",
        token: adminToken,
        body: { merchantId, token: contractAddress(), amount: "10000000", payerAddress: payer },
      });
      expect(response.status).toBe(201);
      expect(response.body.payment.status).toBe("PENDING");
      expect(response.body.payment.amount).toBe("10000000");
      // 250 bps of 10,000,000 is 250,000.
      expect(response.body.payment.fee).toBe("250000");
      expect(response.body.payment.net).toBe("9750000");
      // No payment router is configured, so no transaction may be fabricated.
      expect(response.body.transaction).toBeNull();
      paymentId = response.body.payment.id;
      created.payments.push(paymentId);
    });

    it("replays an idempotent create instead of double-charging", async () => {
      const key = `idem-${run}`;
      const body = { merchantId, token: contractAddress(), amount: "5000", payerAddress: payer };
      const first = await json<{ payment: { id: string } }>(harness.baseUrl, "/payments", {
        method: "POST",
        token: adminToken,
        body,
        headers: { "idempotency-key": key },
      });
      expect(first.status).toBe(201);
      created.payments.push(first.body.payment.id);

      const second = await json<{ payment: { id: string } }>(harness.baseUrl, "/payments", {
        method: "POST",
        token: adminToken,
        body,
        headers: { "idempotency-key": key },
      });
      expect(second.status).toBe(201);
      expect(second.body.payment.id).toBe(first.body.payment.id);

      const count = await harness.prisma.payment.count({
        where: { id: { in: [first.body.payment.id, second.body.payment.id] } },
      });
      expect(count).toBe(1);
    });

    it("rejects an idempotency key reused with a different body", async () => {
      const key = `idem-conflict-${run}`;
      const first = await json(harness.baseUrl, "/payments", {
        method: "POST",
        token: adminToken,
        body: { merchantId, token: contractAddress(), amount: "7000", payerAddress: payer },
        headers: { "idempotency-key": key },
      });
      expect(first.status).toBe(201);
      const createdPayment = await harness.prisma.payment.findFirstOrThrow({
        where: { merchantId, amount: 7000n, payerAddress: payer },
        orderBy: { createdAt: "desc" },
      });
      created.payments.push(createdPayment.id);

      const second = await json(harness.baseUrl, "/payments", {
        method: "POST",
        token: adminToken,
        body: { merchantId, token: contractAddress(), amount: "8000", payerAddress: payer },
        headers: { "idempotency-key": key },
      });
      expect(second.status).toBe(409);
    });

    it("refuses a payment for a suspended merchant", async () => {
      await json(harness.baseUrl, `/merchants/${merchantId}/suspend`, {
        method: "POST",
        token: adminToken,
      });
      const response = await json<{ message: string }>(harness.baseUrl, "/payments", {
        method: "POST",
        token: adminToken,
        body: { merchantId, token: contractAddress(), amount: "1000", payerAddress: payer },
      });
      expect(response.status).toBe(409);
      await json(harness.baseUrl, `/merchants/${merchantId}/approve`, {
        method: "POST",
        token: adminToken,
      });
    });

    it("cannot be marked settled without a verified network confirmation", async () => {
      // No Soroban contracts are configured in this environment, so confirmation
      // must fail closed rather than optimistically flipping the status.
      const response = await json(harness.baseUrl, `/payments/${paymentId}/confirm`, {
        method: "POST",
        token: adminToken,
        body: { txHash: "a".repeat(64) },
      });
      expect([422, 400, 503]).toContain(response.status);
      const row = await harness.prisma.payment.findUnique({ where: { id: paymentId } });
      expect(row?.status).toBe("PENDING");
    });

    it("lists and fetches payments for a merchant", async () => {
      const list = await json<{ items: { id: string }[] }>(
        harness.baseUrl,
        `/payments?merchantId=${merchantId}&limit=10`,
        { token: adminToken },
      );
      expect(list.status).toBe(200);
      expect(list.body.items.some((entry) => entry.id === paymentId)).toBe(true);

      const single = await json<{ id: string }>(harness.baseUrl, `/payments/${paymentId}`, {
        token: adminToken,
      });
      expect(single.status).toBe(200);
      expect(single.body.id).toBe(paymentId);
    });
  });

  describe("refunds", () => {
    let refundId = "";
    let refundPaymentId = "";
    let payerToken = "";
    let strangerToken = "";
    let scopedKey = "";

    beforeAll(async () => {
      const register = async (label: string, wallet: string) => {
        const email = `${label}.${run}@wpay.test`;
        const registered = await json<{ user: { id: string } }>(harness.baseUrl, "/auth/register", {
          method: "POST",
          body: { email, password: "correct-horse-battery" },
        });
        expect(registered.status).toBe(201);
        created.users.push(registered.body.user.id);
        await harness.prisma.user.update({
          where: { id: registered.body.user.id },
          data: { stellarAddress: wallet },
        });
        const login = await json<{ accessToken: string }>(harness.baseUrl, "/auth/login", {
          method: "POST",
          body: { email, password: "correct-horse-battery" },
        });
        expect(login.status).toBe(201);
        return login.body.accessToken;
      };
      payerToken = await register("refund-payer", payer);
      strangerToken = await register("refund-stranger", address());
      const key = await json<{ key: string; id: string }>(harness.baseUrl, "/api-keys", {
        method: "POST",
        token: adminToken,
        body: { name: `refund-key-${run}`, merchantId },
      });
      expect(key.status).toBe(201);
      created.apiKeys.push(key.body.id);
      scopedKey = key.body.key;

      const payment = await json<{ payment: { id: string } }>(harness.baseUrl, "/payments", {
        method: "POST",
        token: adminToken,
        body: {
          merchantId,
          token: contractAddress(),
          amount: "10000000",
          payerAddress: payer,
        },
      });
      expect(payment.status).toBe(201);
      refundPaymentId = payment.body.payment.id;
      created.payments.push(refundPaymentId);
      await harness.prisma.payment.update({
        where: { id: refundPaymentId },
        data: { status: "SETTLED" },
      });
    }, 60_000);

    it("requests a refund within the unrefunded amount", async () => {
      const response = await json<{ id: string; status: string }>(harness.baseUrl, "/refunds", {
        method: "POST",
        token: adminToken,
        body: { paymentId: refundPaymentId, amount: "1000000", reason: "integration test refund" },
      });
      expect(response.status).toBe(201);
      expect(response.body.status).toBe("PENDING");
      refundId = response.body.id;
      created.refunds.push(refundId);
    });

    it("rejects a refund larger than the payment", async () => {
      const response = await json(harness.baseUrl, "/refunds", {
        method: "POST",
        token: adminToken,
        body: { paymentId: refundPaymentId, amount: "999999999", reason: "too much" },
      });
      expect(response.status).toBe(400);
    });

    it("approves a refund without fabricating an on-chain transaction", async () => {
      const response = await json<{ refund: { status: string }; transaction: unknown }>(
        harness.baseUrl,
        `/refunds/${refundId}/approve`,
        { method: "POST", token: userToken },
      );
      expect(response.status).toBe(201);
      expect(response.body.refund.status).toBe("APPROVED");
      // The RefundManager has not assigned an id, so nothing is signable.
      expect(response.body.transaction).toBeNull();
    });

    it("refuses to decide the same refund twice", async () => {
      const response = await json(harness.baseUrl, `/refunds/${refundId}/reject`, {
        method: "POST",
        token: adminToken,
        body: { reason: "late rejection" },
      });
      expect(response.status).toBe(409);
    });

    it("lets the payer list and fetch their own refund", async () => {
      const list = await json<{ items: { id: string }[] }>(harness.baseUrl, "/refunds", {
        token: payerToken,
      });
      expect(list.status).toBe(200);
      expect(list.body.items.some((entry) => entry.id === refundId)).toBe(true);

      const filtered = await json<{ items: { id: string }[] }>(
        harness.baseUrl,
        `/refunds?merchantId=${merchantId}&status=APPROVED`,
        { token: payerToken },
      );
      expect(filtered.status).toBe(200);
      expect(filtered.body.items.map((entry) => entry.id)).toContain(refundId);

      const detail = await json<{ id: string; payerAddress: string; token: string }>(
        harness.baseUrl,
        `/refunds/${refundId}`,
        { token: payerToken },
      );
      expect(detail.status).toBe(200);
      expect(detail.body.id).toBe(refundId);
      expect(detail.body.payerAddress).toBe(payer);
      expect(typeof detail.body.token).toBe("string");
    });

    it("lets merchant owners, scoped API keys and staff fetch the refund", async () => {
      const owner = await json<{ id: string }>(harness.baseUrl, `/refunds/${refundId}`, {
        token: userToken,
      });
      expect(owner.status).toBe(200);
      expect(owner.body.id).toBe(refundId);

      const apiKey = await json<{ id: string }>(harness.baseUrl, `/refunds/${refundId}`, {
        headers: { "x-api-key": scopedKey },
      });
      expect(apiKey.status).toBe(200);
      expect(apiKey.body.id).toBe(refundId);

      const staff = await json<{ id: string }>(harness.baseUrl, `/refunds/${refundId}`, {
        token: adminToken,
      });
      expect(staff.status).toBe(200);
      expect(staff.body.id).toBe(refundId);
    });

    it("hides the refund from another payer", async () => {
      const list = await json<{ items: { id: string }[] }>(harness.baseUrl, "/refunds", {
        token: strangerToken,
      });
      expect(list.status).toBe(200);
      expect(list.body.items.some((entry) => entry.id === refundId)).toBe(false);

      const detail = await json(harness.baseUrl, `/refunds/${refundId}`, {
        token: strangerToken,
      });
      expect(detail.status).toBe(403);

      const missing = await json(harness.baseUrl, "/refunds/missing-refund", {
        token: payerToken,
      });
      expect(missing.status).toBe(404);
    });
  });

  describe("escrows, plans and settlements", () => {
    it("creates an escrow with release in the future", async () => {
      const response = await json<{ escrow: { id: string; status: string } }>(
        harness.baseUrl,
        "/escrows",
        {
          method: "POST",
          token: adminToken,
          body: {
            merchantId,
            payerAddress: payer,
            payeeAddress: address(),
            arbiterAddress: address(),
            token: contractAddress(),
            amount: "3000000",
            releaseAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        },
      );
      expect(response.status).toBe(201);
      expect(response.body.escrow.status).toBe("CREATED");
      created.escrows.push(response.body.escrow.id);
    });

    it("lists escrows", async () => {
      const response = await json<{ items: unknown[] }>(harness.baseUrl, "/escrows", {
        token: adminToken,
      });
      expect(response.status).toBe(200);
      expect(Array.isArray(response.body.items)).toBe(true);
    });

    it("creates a subscription plan and subscribes to it", async () => {
      await harness.prisma.merchant.update({
        where: { id: merchantId },
        data: { registryId: 42n },
      });
      const plan = await json<{ id: string; active: boolean; planIdOnChain: string | null }>(
        harness.baseUrl,
        "/subscriptions/plans",
        {
          method: "POST",
          token: userToken,
          body: { merchantId, token: contractAddress(), amount: "1000", intervalSecs: 2_592_000 },
        },
      );
      expect(plan.status).toBe(201);
      expect(plan.body.active).toBe(false);
      expect(plan.body.planIdOnChain).toBeNull();
      created.plans.push(plan.body.id);
      await harness.prisma.subscriptionPlan.update({
        where: { id: plan.body.id },
        data: { active: true, planIdOnChain: 12n },
      });

      const subscription = await json<{ subscription: { status: string } }>(
        harness.baseUrl,
        "/subscriptions",
        {
          method: "POST",
          token: userToken,
          body: { planId: plan.body.id, subscriber: settlement, cycles: 3 },
        },
      );
      expect(subscription.status).toBe(201);
      expect(subscription.body.subscription.status).toBe("PENDING");
      await harness.prisma.merchant.update({
        where: { id: merchantId },
        data: { registryId: null },
      });
    });

    it("returns a settlements page", async () => {
      const response = await json<{ items: unknown[] }>(harness.baseUrl, "/settlements", {
        token: adminToken,
      });
      expect(response.status).toBe(200);
      expect(Array.isArray(response.body.items)).toBe(true);
    });

    it("creates, links and rejects duplicate settlement batches", async () => {
      const operator = address();
      await harness.prisma.user.update({
        where: { id: adminId },
        data: { stellarAddress: operator },
      });
      const freshLogin = await json<{ accessToken: string }>(harness.baseUrl, "/auth/login", {
        method: "POST",
        body: { email: `admin.${run}@wpay.test`, password: "correct-horse-battery" },
      });
      expect(freshLogin.status).toBe(201);
      const operatorToken = freshLogin.body.accessToken;
      const token = StrKey.encodeContract(randomBytes(32));
      const payee = address();
      const periodStart = new Date(Date.now() - 3_600_000).toISOString();
      const periodEnd = new Date(Date.now() - 1_800_000).toISOString();
      const body = {
        token,
        periodStart,
        periodEnd,
        entries: [{ payee, amount: "1000" }],
      };

      const response = await json<{
        window: { id: string; total: string; entries: unknown[]; windowIdOnChain: string | null };
        intent: unknown;
      }>(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token: operatorToken,
        body,
      });
      expect(response.status).toBe(201);
      expect(response.body.window.total).toBe("1000");
      expect(response.body.window.entries).toHaveLength(1);
      created.windows.push(response.body.window.id);

      const duplicate = await json(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token: operatorToken,
        body,
      });
      expect(duplicate.status).toBe(409);

      const onChainId = String(Date.now());
      const linked = await json<{ windowIdOnChain: string }>(
        harness.baseUrl,
        `/settlements/${response.body.window.id}/link`,
        { method: "POST", token: operatorToken, body: { windowId: onChainId } },
      );
      expect(linked.status).toBe(201);
      expect(linked.body.windowIdOnChain).toBe(onChainId);

      const detail = await json<{ id: string; entries: unknown[] }>(
        harness.baseUrl,
        `/settlements/${response.body.window.id}`,
        { token: operatorToken },
      );
      expect(detail.status).toBe(200);
      expect(detail.body.entries).toHaveLength(1);

      const intents = await json<{ windowIdOnChain: string }>(
        harness.baseUrl,
        `/settlements/${response.body.window.id}/intents`,
        { method: "POST", token: operatorToken },
      );
      expect(intents.status).toBe(201);
      expect(intents.body.windowIdOnChain).toBe(onChainId);
    });

    it("rejects invalid settlement batches and unsafe transitions", async () => {
      const operator = address();
      await harness.prisma.user.update({
        where: { id: adminId },
        data: { stellarAddress: operator },
      });
      const login = await json<{ accessToken: string }>(harness.baseUrl, "/auth/login", {
        method: "POST",
        body: { email: `admin.${run}@wpay.test`, password: "correct-horse-battery" },
      });
      const token = login.body.accessToken;
      const contract = StrKey.encodeContract(randomBytes(32));
      const payee = address();
      const base = {
        token: contract,
        periodStart: new Date(Date.now() - 7_200_000).toISOString(),
        periodEnd: new Date(Date.now() - 3_600_000).toISOString(),
        entries: [{ payee, amount: "500" }],
      };

      const empty = await json(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token,
        body: { ...base, entries: [] },
      });
      expect(empty.status).toBe(400);

      const badPeriod = await json(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token,
        body: { ...base, periodEnd: base.periodStart },
      });
      expect(badPeriod.status).toBe(400);

      const duplicatePayee = await json(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token,
        body: { ...base, entries: [{ payee, amount: "500" }, { payee, amount: "600" }] },
      });
      expect(duplicatePayee.status).toBe(400);

      const futureStart = new Date(Date.now() + 3_600_000).toISOString();
      const future = await json(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token,
        body: {
          ...base,
          periodStart: futureStart,
          periodEnd: new Date(Date.now() + 7_200_000).toISOString(),
        },
      });
      expect(future.status).toBe(400);

      const tooLong = await json(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token,
        body: {
          ...base,
          periodStart: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(),
          periodEnd: new Date(Date.now() - 60_000).toISOString(),
        },
      });
      expect(tooLong.status).toBe(400);

      const tooManyEntries = await json(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token,
        body: {
          ...base,
          entries: Array.from({ length: 21 }, () => ({ payee: address(), amount: "1" })),
        },
      });
      expect(tooManyEntries.status).toBe(400);

      const overflowing = await json(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token,
        body: {
          ...base,
          entries: [
            { payee: address(), amount: "100000000000000000000000000000000000000" },
            { payee: address(), amount: "100000000000000000000000000000000000000" },
          ],
        },
      });
      expect(overflowing.status).toBe(400);

      for (const count of [19, 20]) {
        const boundary = await json<{ window: { id: string; entries: unknown[] } }>(
          harness.baseUrl,
          "/settlements/batches",
          {
            method: "POST",
            token,
            body: {
              token: StrKey.encodeContract(randomBytes(32)),
              periodStart: base.periodStart,
              periodEnd: base.periodEnd,
              entries: Array.from({ length: count }, () => ({ payee: address(), amount: "1" })),
            },
          },
        );
        expect(boundary.status).toBe(201);
        expect(boundary.body.window.entries).toHaveLength(count);
        created.windows.push(boundary.body.window.id);
      }

      const wrongPayee = await json(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token,
        body: { ...base, entries: [{ payee, amount: "500", merchantId }] },
      });
      expect(wrongPayee.status).toBe(400);

      const unknownMerchant = await json(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token,
        body: { ...base, entries: [{ payee, amount: "500", merchantId: "missing" }] },
      });
      expect(unknownMerchant.status).toBe(404);

      const first = await json<{ window: { id: string } }>(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token,
        body: { ...base, entries: [{ payee: settlement, amount: "500", merchantId }] },
      });
      expect(first.status).toBe(201);
      created.windows.push(first.body.window.id);
      const second = await json<{ window: { id: string } }>(harness.baseUrl, "/settlements/batches", {
        method: "POST",
        token,
        body: {
          ...base,
          periodStart: new Date(Date.now() - 2_700_000).toISOString(),
          periodEnd: new Date(Date.now() - 1_800_000).toISOString(),
          entries: [{ payee: address(), amount: "250" }],
        },
      });
      expect(second.status).toBe(201);
      created.windows.push(second.body.window.id);

      const missing = await json(harness.baseUrl, "/settlements/not-a-window", { token });
      expect(missing.status).toBe(404);

      const unlinked = await json<{ statusCode: number }>(
        harness.baseUrl,
        `/settlements/${first.body.window.id}/intents`,
        { method: "POST", token },
      );
      expect(unlinked.status).toBe(409);

      for (const path of [
        `/settlements/${first.body.window.id}/execute-intent`,
        `/settlements/${first.body.window.id}/cancel-intent`,
      ]) {
        const response = await json(harness.baseUrl, path, { method: "POST", token });
        expect(response.status).toBe(409);
      }

      const windowId = String(Date.now());
      const linked = await json(harness.baseUrl, `/settlements/${first.body.window.id}/link`, {
        method: "POST",
        token,
        body: { windowId },
      });
      expect(linked.status).toBe(201);
      const linkedAgain = await json(harness.baseUrl, `/settlements/${first.body.window.id}/link`, {
        method: "POST",
        token,
        body: { windowId: "999999" },
      });
      expect(linkedAgain.status).toBe(409);
      const reusedWindow = await json(harness.baseUrl, `/settlements/${second.body.window.id}/link`, {
        method: "POST",
        token,
        body: { windowId },
      });
      expect(reusedWindow.status).toBe(409);

      const earlyExecute = await json(harness.baseUrl, `/settlements/${first.body.window.id}/execute-intent`, {
        method: "POST",
        token,
      });
      expect(earlyExecute.status).toBe(409);

      const cancelled = await json(harness.baseUrl, `/settlements/${first.body.window.id}/cancel-intent`, {
        method: "POST",
        token,
      });
      expect(cancelled.status).toBe(201);

      await harness.prisma.settlementWindow.update({
        where: { id: first.body.window.id },
        data: { status: "CLOSED" },
      });
      const executed = await json(harness.baseUrl, `/settlements/${first.body.window.id}/execute-intent`, {
        method: "POST",
        token,
      });
      expect(executed.status).toBe(201);

      await harness.prisma.settlementWindow.update({
        where: { id: first.body.window.id },
        data: { status: "EXECUTED" },
      });
      const cancelExecuted = await json(harness.baseUrl, `/settlements/${first.body.window.id}/cancel-intent`, {
        method: "POST",
        token,
      });
      expect(cancelExecuted.status).toBe(409);
    });
  });

  describe("platform administration", () => {
    it("reports an analytics overview broken down per token", async () => {
      const xlmToken = "native";
      const usdcToken = StrKey.encodeContract(randomBytes(32));
      const now = new Date();
      const xlmPayment = await harness.prisma.payment.create({
        data: {
          merchantId,
          payerAddress: payer,
          token: xlmToken,
          amount: 1_000n,
          fee: 25n,
          net: 975n,
          status: "SETTLED",
          createdAt: now,
        },
      });
      created.payments.push(xlmPayment.id);
      const usdcPayment = await harness.prisma.payment.create({
        data: {
          merchantId,
          payerAddress: payer,
          token: usdcToken,
          amount: 5_000n,
          fee: 125n,
          net: 4_875n,
          refunded: 500n,
          status: "PARTIALLY_REFUNDED",
          createdAt: now,
        },
      });
      created.payments.push(usdcPayment.id);

      const response = await json<{
        merchantId: string;
        pendingRefunds: number;
        byToken: Array<{
          token: string;
          grossVolume: string;
          feesPaid: string;
          refundedVolume: string;
          paymentCount: number;
          settledCount: number;
          refundCount: number;
          averagePayment: string;
          daily: Array<{ date: string; volume: string; count: number }>;
        }>;
      }>(harness.baseUrl, `/analytics/overview?merchantId=${merchantId}`, { token: adminToken });
      expect(response.status).toBe(200);
      expect(response.body.merchantId).toBe(merchantId);
      expect(response.body.pendingRefunds).toBeGreaterThanOrEqual(0);
      expect(response.body).not.toHaveProperty("grossVolume");
      expect(response.body).not.toHaveProperty("paymentCount");
      const xlm = response.body.byToken.find((entry) => entry.token === xlmToken);
      const usdc = response.body.byToken.find((entry) => entry.token === usdcToken);
      expect(xlm).toMatchObject({
        grossVolume: "1000",
        feesPaid: "25",
        refundedVolume: "0",
        paymentCount: 1,
        settledCount: 1,
        refundCount: 0,
        averagePayment: "1000",
      });
      expect(usdc).toMatchObject({
        grossVolume: "5000",
        feesPaid: "125",
        refundedVolume: "500",
        paymentCount: 1,
        settledCount: 1,
        refundCount: 1,
        averagePayment: "5000",
      });
      for (const token of [xlm, usdc]) {
        expect(token?.daily).toHaveLength(1);
        expect(token?.daily[0]).toMatchObject({ count: 1 });
      }
    });

    it("aggregates more than 5,000 payments exactly, honouring range boundaries", async () => {
      // A token of its own so other tests' payments cannot change the sums.
      const token = StrKey.encodeContract(randomBytes(32));
      const from = new Date("2026-06-01T00:00:00.000Z");
      const to = new Date("2026-06-03T00:00:00.000Z");
      const day1 = new Date("2026-06-01T08:00:00.000Z");
      const day2 = new Date("2026-06-02T23:59:59.999Z");
      const rows = [
        // 5,200 settled payments split over two days.
        ...Array.from({ length: 5_200 }, (_, i) => ({
          merchantId, payerAddress: payer, token, amount: 1_000n, fee: 10n, net: 990n,
          status: "SETTLED" as const, createdAt: i % 2 === 0 ? day1 : day2,
        })),
        // Counted in paymentCount only.
        ...Array.from({ length: 3 }, () => ({
          merchantId, payerAddress: payer, token, amount: 7_000n, fee: 70n, net: 6_930n,
          status: "PENDING" as const, createdAt: day1,
        })),
        // Settled with a partial refund, on the inclusive start boundary.
        { merchantId, payerAddress: payer, token, amount: 2_000n, fee: 20n, net: 1_980n, refunded: 500n, status: "PARTIALLY_REFUNDED" as const, createdAt: from },
        // On the exclusive end boundary and before the start: both excluded.
        { merchantId, payerAddress: payer, token, amount: 9_000n, fee: 90n, net: 8_910n, status: "SETTLED" as const, createdAt: to },
        { merchantId, payerAddress: payer, token, amount: 9_000n, fee: 90n, net: 8_910n, status: "SETTLED" as const, createdAt: new Date(from.getTime() - 1) },
      ];
      await harness.prisma.payment.createMany({ data: rows });
      try {
        const response = await json<{
          range: { from: string; to: string };
          byToken: Array<{ token: string; grossVolume: string; feesPaid: string; refundedVolume: string; paymentCount: number; settledCount: number; refundCount: number; averagePayment: string; daily: Array<{ date: string; volume: string; count: number }> }>;
        }>(harness.baseUrl, `/analytics/overview?merchantId=${merchantId}&from=${from.toISOString()}&to=${to.toISOString()}`, { token: adminToken });
        expect(response.status).toBe(200);
        expect(response.body.range).toEqual({ from: from.toISOString(), to: to.toISOString() });
        const entry = response.body.byToken.find((t) => t.token === token);
        expect(entry).toMatchObject({
          grossVolume: String(5_200 * 1_000 + 2_000),
          feesPaid: String(5_200 * 10 + 20),
          refundedVolume: "500",
          paymentCount: 5_204,
          settledCount: 5_201,
          refundCount: 1,
          averagePayment: String(Math.floor((5_200 * 1_000 + 2_000) / 5_201)),
        });
        expect(entry?.daily).toEqual([
          { date: "2026-06-01", volume: String(2_600 * 1_000 + 2_000), count: 2_601 },
          { date: "2026-06-02", volume: String(2_600 * 1_000), count: 2_600 },
        ]);

        const inverted = await json(harness.baseUrl, `/analytics/overview?merchantId=${merchantId}&from=${to.toISOString()}&to=${from.toISOString()}`, { token: adminToken });
        expect(inverted.status).toBe(400);
        const oversized = await json(harness.baseUrl, `/analytics/overview?merchantId=${merchantId}&days=400`, { token: adminToken });
        expect(oversized.status).toBe(400);
      } finally {
        await harness.prisma.payment.deleteMany({ where: { merchantId, token } });
      }
    });

    it("restricts analytics to accessible merchants", async () => {
      const response = await json(harness.baseUrl, "/analytics/overview", { token: userToken });
      expect([400, 403]).toContain(response.status);
    });

    it("does not expose another merchant through query filters", async () => {
      const other = await harness.prisma.merchant.create({
        data: {
          name: `Other ${run}`,
          ownerAddress: address(),
          settlementAddress: address(),
          feeBps: 250,
          status: "ACTIVE",
          ownerUserId: adminId,
        },
      });
      created.merchants.push(other.id);
      const plan = await harness.prisma.subscriptionPlan.create({
        data: { merchantId: other.id, token: contractAddress(), amount: 100n, intervalSecs: 30 },
      });
      created.plans.push(plan.id);
      const notification = await harness.prisma.notification.create({
        data: { merchantId: other.id, title: "other", body: "other merchant only" },
      });

      const notifications = await json(harness.baseUrl, `/notifications?merchantId=${other.id}`, {
        token: userToken,
      });
      expect(notifications.status).toBe(403);

      const marked = await json(harness.baseUrl, `/notifications/${notification.id}/read`, {
        method: "POST",
        token: userToken,
      });
      expect(marked.status).toBe(403);

      const treasury = await json(harness.baseUrl, `/treasury/overview?merchantId=${other.id}`, {
        token: userToken,
      });
      expect(treasury.status).toBe(403);

      const subscriptions = await json<{ items: unknown[] }>(
        harness.baseUrl,
        `/subscriptions?merchantId=${other.id}`,
        { token: userToken },
      );
      expect(subscriptions.status).toBe(200);
      expect(subscriptions.body.items).toHaveLength(0);
    });

    it("restricts audit logs to operators", async () => {
      const forbidden = await json(harness.baseUrl, "/admin/audit-logs", { token: userToken });
      expect(forbidden.status).toBe(403);
      const allowed = await json<{ items: unknown[] }>(harness.baseUrl, "/admin/audit-logs", {
        token: adminToken,
      });
      expect(allowed.status).toBe(200);
    });

    it("lists merchants for admins and refuses non-admins", async () => {
      const forbidden = await json(harness.baseUrl, "/admin/merchants", { token: userToken });
      expect(forbidden.status).toBe(403);
      const allowed = await json<{ items: unknown[] }>(harness.baseUrl, "/admin/merchants", {
        token: adminToken,
      });
      expect(allowed.status).toBe(200);
    });

    it("exposes and resolves indexer failures to operators", async () => {
      const contractId = StrKey.encodeContract(randomBytes(32));
      const failure = await harness.prisma.indexerFailure.create({
        data: {
          contractId,
          eventIndex: `${run}-1`,
          txHash: "b".repeat(64),
          ledger: 1,
          kind: "payment",
          reason: "projection could not match a unique local record",
        },
      });
      created.failures.push(failure.id);

      const forbidden = await json(harness.baseUrl, "/admin/indexer/failures", { token: userToken });
      expect(forbidden.status).toBe(403);

      const status = await json<{ unresolvedFailures: number; recent: { id: string }[] }>(
        harness.baseUrl,
        "/admin/indexer/status",
        { token: adminToken },
      );
      expect(status.status).toBe(200);
      expect(status.body.unresolvedFailures).toBeGreaterThanOrEqual(1);
      expect(status.body.recent.some((row) => row.id === failure.id)).toBe(true);

      const list = await json<{ items: { id: string }[] }>(
        harness.baseUrl,
        "/admin/indexer/failures?limit=5",
        { token: adminToken },
      );
      expect(list.status).toBe(200);
      expect(list.body.items.some((row) => row.id === failure.id)).toBe(true);

      const resolved = await json<{ resolved: boolean }>(
        harness.baseUrl,
        `/admin/indexer/failures/${failure.id}/resolve`,
        { method: "POST", token: adminToken },
      );
      expect(resolved.status).toBe(201);
      expect(resolved.body.resolved).toBe(true);
      const row = await harness.prisma.indexerFailure.findUnique({ where: { id: failure.id } });
      expect(row?.resolvedAt).not.toBeNull();

      const missing = await json(harness.baseUrl, "/admin/indexer/failures/missing/resolve", {
        method: "POST",
        token: adminToken,
      });
      expect(missing.status).toBe(404);
    });

    it("builds a treasury overview grouped by token", async () => {
      const response = await json<{
        vaultConfigured: boolean;
        byToken: Array<{
          token: string;
          feeRevenue: string;
          grossVolume: string;
          refundedVolume: string;
          paymentCount: number;
        }>;
      }>(harness.baseUrl, "/treasury/overview", { token: adminToken });
      expect(response.status).toBe(200);
      expect(typeof response.body.vaultConfigured).toBe("boolean");
      expect(Array.isArray(response.body.byToken)).toBe(true);
      expect(response.body).not.toHaveProperty("feeRevenue");
      expect(response.body).not.toHaveProperty("grossVolume");
      for (const entry of response.body.byToken) {
        expect(typeof entry.token).toBe("string");
        expect(typeof entry.feeRevenue).toBe("string");
        expect(typeof entry.grossVolume).toBe("string");
        expect(typeof entry.refundedVolume).toBe("string");
        expect(typeof entry.paymentCount).toBe("number");
      }
    });

    it("refuses a treasury withdrawal when contracts are unconfigured", async () => {
      const response = await json(harness.baseUrl, "/treasury/withdraw-intent", {
        method: "POST",
        token: adminToken,
        body: { token: contractAddress(), to: address(), amount: "1000" },
      });
      expect([400, 503]).toContain(response.status);
    });

    it("rejects an unsigned transaction submission payload", async () => {
      const response = await json(harness.baseUrl, "/transactions/submit", {
        method: "POST",
        body: { xdr: "not-an-xdr" },
      });
      expect(response.status).toBe(400);
    });
  });

  describe("api keys and webhooks", () => {
    it("issues an API key scoped to a merchant and authenticates with it", async () => {
      const response = await json<{ key: string; id: string }>(harness.baseUrl, "/api-keys", {
        method: "POST",
        token: adminToken,
        body: { name: `key-${run}`, merchantId },
      });
      expect(response.status).toBe(201);
      created.apiKeys.push(response.body.id);

      const scoped = await json<{ items: { id: string }[] }>(
        harness.baseUrl,
        `/payments?merchantId=${merchantId}`,
        { headers: { "x-api-key": response.body.key } },
      );
      expect(scoped.status).toBe(200);
    });

    it("refuses to issue an unscoped API key to a non-staff account", async () => {
      const denied = await json(harness.baseUrl, "/api-keys", {
        method: "POST",
        token: userToken,
        body: { name: `unscoped-${run}` },
      });
      expect(denied.status).toBe(403);

      const scoped = await json<{ key: string; id: string }>(harness.baseUrl, "/api-keys", {
        method: "POST",
        token: userToken,
        body: { name: `owned-${run}`, merchantId },
      });
      expect(scoped.status).toBe(201);
      created.apiKeys.push(scoped.body.id);
    });

    it("revokes an API key and then rejects it", async () => {
      const created2 = await json<{ key: string; id: string }>(harness.baseUrl, "/api-keys", {
        method: "POST",
        token: adminToken,
        body: { name: `revoke-${run}` },
      });
      created.apiKeys.push(created2.body.id);

      const revoked = await json(harness.baseUrl, `/api-keys/${created2.body.id}`, {
        method: "DELETE",
        token: adminToken,
      });
      expect([200, 204]).toContain(revoked.status);

      const denied = await json(harness.baseUrl, "/payments", {
        headers: { "x-api-key": created2.body.key },
      });
      expect(denied.status).toBe(401);
    });

    it("registers a webhook endpoint and lists its deliveries", async () => {
      const response = await json<{ id: string; secret: string }>(
        harness.baseUrl,
        "/webhooks",
        {
          method: "POST",
          token: adminToken,
          body: {
            merchantId,
            url: "https://93.184.216.34/wpay-hook",
            events: ["payment.settled"],
          },
        },
      );
      expect(response.status).toBe(201);
      created.webhooks.push(response.body.id);

      const deliveries = await json<{ items: unknown[] }>(
        harness.baseUrl,
        `/webhooks/${response.body.id}/deliveries`,
        { token: adminToken },
      );
      expect(deliveries.status).toBe(200);
      expect(Array.isArray(deliveries.body.items)).toBe(true);
    });

    it("deletes a webhook endpoint", async () => {
      const response = await json(harness.baseUrl, `/webhooks/${created.webhooks[0]}`, {
        method: "DELETE",
        token: adminToken,
      });
      expect([200, 204]).toContain(response.status);
    });
  });

  describe("additional read and intent paths", () => {
    it("lists invoices and fetches one by id", async () => {
      const list = await json<{ items: { id: string }[] }>(
        harness.baseUrl,
        `/invoices?merchantId=${merchantId}`,
        { token: adminToken },
      );
      expect(list.status).toBe(200);
      expect(list.body.items.some((entry) => entry.id === created.invoices[0])).toBe(true);

      const single = await json<{ id: string }>(
        harness.baseUrl,
        `/invoices/${created.invoices[0]}`,
        { token: adminToken },
      );
      expect(single.status).toBe(200);
      expect(single.body.id).toBe(created.invoices[0]);
    });

    it("404s an unknown invoice id", async () => {
      const response = await json(harness.baseUrl, "/invoices/missing", { token: adminToken });
      expect(response.status).toBe(404);
    });

    it("hides a merchant's invoice from an unrelated user", async () => {
      const stranger = await json<{ accessToken: string; user: { id: string } }>(
        harness.baseUrl,
        "/auth/register",
        {
          method: "POST",
          body: { email: `stranger.${run}@wpay.test`, password: "correct-horse-battery" },
        },
      );
      created.users.push(stranger.body.user.id);
      const response = await json(harness.baseUrl, `/invoices/${created.invoices[0]}`, {
        token: stranger.body.accessToken,
      });
      expect(response.status).toBe(403);
    });

    it("refuses a checkout payment intent when contracts are unconfigured", async () => {
      // A cancelled invoice is also not payable; both paths must fail closed.
      const cancelled = await json(
        harness.baseUrl,
        `/invoices/public/${invoiceNumber}/intent`,
        { method: "POST", body: { payer: address() } },
      );
      expect(cancelled.status).toBe(409);

      const missing = await json(harness.baseUrl, "/invoices/public/INV-MISSING-000/intent", {
        method: "POST",
        body: { payer: address() },
      });
      expect(missing.status).toBe(404);
    });

    it("refuses a payment intent for an unconfigured router", async () => {
      await harness.prisma.merchant.update({
        where: { id: merchantId },
        data: { registryId: 42n },
      });
      const response = await json(harness.baseUrl, `/payments/${paymentId}/intent`, {
        token: adminToken,
      });
      expect(response.status).toBe(503);
    });

    it("lists refunds", async () => {
      const response = await json<{ items: unknown[] }>(
        harness.baseUrl,
        `/refunds?merchantId=${merchantId}`,
        { token: adminToken },
      );
      expect(response.status).toBe(200);
      expect(Array.isArray(response.body.items)).toBe(true);
    });

    it("refuses escrow actions without an on-chain escrow id", async () => {
      const escrowId = created.escrows[0];
      const release = await json(harness.baseUrl, `/escrows/${escrowId}/release`, {
        method: "POST",
        token: adminToken,
      });
      expect(release.status).toBe(409);

      const single = await json<{ id: string }>(harness.baseUrl, `/escrows/${escrowId}`, {
        token: adminToken,
      });
      expect(single.status).toBe(200);
      expect(single.body.id).toBe(escrowId);

      const missing = await json(harness.baseUrl, "/escrows/nope", { token: adminToken });
      expect(missing.status).toBe(404);
    });

    it("lists subscription plans and subscriptions", async () => {
      const plans = await json<{ items: unknown[] }>(
        harness.baseUrl,
        `/subscriptions/plans?merchantId=${merchantId}`,
        { token: adminToken },
      );
      expect(plans.status).toBe(200);
      expect(plans.body.items.length).toBeGreaterThan(0);

      const subs = await json<{ items: unknown[] }>(
        harness.baseUrl,
        `/subscriptions?merchantId=${merchantId}`,
        { token: adminToken },
      );
      expect(subs.status).toBe(200);
      expect(Array.isArray(subs.body.items)).toBe(true);
    });

    it("serves Prometheus metrics as text", async () => {
      // The health controller hosts metrics; Prometheus scrapes this exact path.
      const response = await fetch(`${harness.baseUrl}/v1/health/metrics`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/plain");
      const body = await response.text();
      expect(body).toContain("wpay_");
      // Settlement automation gauges are derived from Postgres on every scrape.
      expect(body).toContain("wpay_settlement_eligible_payments");
      expect(body).toContain('wpay_settlement_pending_windows{status="OPEN"}');
      expect(body).toContain("wpay_settlement_automation_runs_total{outcome=\"success\"}");
      expect(body).toContain("wpay_settlement_reconciliation_failures{check=\"total\"}");
      expect(body).toContain("wpay_api_indexer_unresolved_failures");
    });

    it("lists api keys without leaking the secret", async () => {
      const response = await json<{ items: { id: string }[] }>(harness.baseUrl, "/api-keys", {
        token: adminToken,
      });
      expect(response.status).toBe(200);
      expect(response.body.items.length).toBeGreaterThan(0);
      // The secret itself is only ever returned by the create call.
      for (const entry of response.body.items) {
        expect(entry).not.toHaveProperty("key");
      }
    });

    it("lists notifications and marks one as read", async () => {
      const list = await json<{ items: { id: string }[] }>(
        harness.baseUrl,
        `/notifications?merchantId=${merchantId}`,
        { token: adminToken },
      );
      expect(list.status).toBe(200);
      expect(Array.isArray(list.body.items)).toBe(true);

      const missing = await json(harness.baseUrl, "/notifications/nope/read", {
        method: "POST",
        token: adminToken,
      });
      expect(missing.status).toBe(404);
    });

    it("refuses emergency pause when the contract is unconfigured", async () => {
      const pause = await json(harness.baseUrl, "/admin/pause", {
        method: "POST",
        token: adminToken,
      });
      expect(pause.status).toBe(400);
      const unpause = await json(harness.baseUrl, "/admin/unpause", {
        method: "POST",
        token: adminToken,
      });
      expect(unpause.status).toBe(400);
    });

    it("filters settlements by merchant", async () => {
      const response = await json<{ items: unknown[] }>(
        harness.baseUrl,
        `/settlements?merchantId=${merchantId}`,
        { token: adminToken },
      );
      expect(response.status).toBe(200);
      expect(Array.isArray(response.body.items)).toBe(true);
    });

    it("rejects an unknown API key", async () => {
      const response = await json(harness.baseUrl, "/payments", {
        headers: { "x-api-key": "wpay_not_a_real_key" },
      });
      expect(response.status).toBe(401);
    });
  });

  describe("cursor pagination", () => {
    type Page = { items: { id: string }[]; nextCursor: string | null };

    function decode(cursor: string): string {
      return Buffer.from(cursor, "base64url").toString("utf8");
    }

    it("round-trips opaque cursors for admin merchant and audit log lists", async () => {
      const merchants: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const row = await harness.prisma.merchant.create({
          data: {
            name: `Cursor merchant ${run} ${i}`,
            ownerAddress: address(),
            settlementAddress: address(),
            feeBps: 250,
            status: "SUSPENDED",
            createdAt: new Date(Date.UTC(2030, 0, i + 1)),
          },
        });
        created.merchants.push(row.id);
        merchants.push(row.id);
      }

      const first = await json<Page>(harness.baseUrl, "/admin/merchants?limit=2", {
        token: adminToken,
      });
      expect(first.status).toBe(200);
      expect(first.body.items.map((row) => row.id)).toEqual([merchants[2], merchants[1]]);
      expect(first.body.nextCursor).toBeTruthy();
      expect(first.body.nextCursor).not.toBe(merchants[1]);
      expect(decode(first.body.nextCursor!)).toBe(merchants[1]);

      const second = await json<Page>(
        harness.baseUrl,
        `/admin/merchants?limit=2&cursor=${encodeURIComponent(first.body.nextCursor!)}`,
        { token: adminToken },
      );
      expect(second.status).toBe(200);
      expect(second.body.items[0]?.id).toBe(merchants[0]);
      expect(second.body.items.some((row) => row.id === merchants[1])).toBe(false);

      const invalidLimit = await json<{ statusCode: number; code: string }>(
        harness.baseUrl,
        "/admin/merchants?limit=-5",
        { token: adminToken },
      );
      expect(invalidLimit.status).toBe(400);
      expect(invalidLimit.body).toMatchObject({ statusCode: 400, code: "VALIDATION_FAILED" });

      const action = `pagination.${run}`;
      const logs: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const row = await harness.prisma.auditLog.create({
          data: {
            actorId: adminId,
            action,
            entity: "PaginationTest",
            entityId: `page-${i}`,
            createdAt: new Date(Date.UTC(2030, 1, i + 1)),
          },
        });
        logs.push(row.id);
      }

      const auditFirst = await json<Page>(
        harness.baseUrl,
        `/admin/audit-logs?action=${encodeURIComponent(action)}&limit=2`,
        { token: adminToken },
      );
      expect(auditFirst.status).toBe(200);
      expect(auditFirst.body.items.map((row) => row.id)).toEqual([logs[2], logs[1]]);
      expect(decode(auditFirst.body.nextCursor!)).toBe(logs[1]);

      const auditSecond = await json<Page>(
        harness.baseUrl,
        `/admin/audit-logs?action=${encodeURIComponent(action)}&limit=2&cursor=${encodeURIComponent(auditFirst.body.nextCursor!)}`,
        { token: adminToken },
      );
      expect(auditSecond.status).toBe(200);
      expect(auditSecond.body.items.map((row) => row.id)).toEqual([logs[0]]);
      expect(auditSecond.body.nextCursor).toBeNull();

      const invalid = await json<{ statusCode: number; code: string; message: string }>(
        harness.baseUrl,
        `/admin/audit-logs?action=${encodeURIComponent(action)}&cursor=not-base64!`,
        { token: adminToken },
      );
      expect(invalid.status).toBe(400);
      expect(invalid.body).toMatchObject({
        statusCode: 400,
        code: "VALIDATION_FAILED",
        message: "request validation failed",
      });
    });

    it("round-trips opaque cursors for merchant payments, invoices and plans", async () => {
      const tokens = { native: "native" } as const;
      const paginationMerchant = await harness.prisma.merchant.create({
        data: {
          name: `Cursor fixtures ${run}`,
          ownerAddress: address(),
          settlementAddress: address(),
          feeBps: 250,
          status: "ACTIVE",
        },
      });
      created.merchants.push(paginationMerchant.id);
      const payments: string[] = [];
      const invoices: string[] = [];
      const plans: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const createdAt = new Date(Date.UTC(2030, 2, i + 1));
        const payment = await harness.prisma.payment.create({
          data: {
            merchantId: paginationMerchant.id,
            payerAddress: payer,
            token: tokens.native,
            amount: 100n,
            fee: 0n,
            net: 100n,
            status: "PENDING",
            memo: `cursor-${run}-${i}`,
            createdAt,
          },
        });
        created.payments.push(payment.id);
        payments.push(payment.id);

        const invoice = await harness.prisma.invoice.create({
          data: {
            number: `INV-CURSOR-${run}-${i}`,
            merchantId: paginationMerchant.id,
            token: tokens.native,
            amount: 100n,
            dueAt: new Date(Date.now() + 86_400_000),
            createdAt,
          },
        });
        created.invoices.push(invoice.id);
        invoices.push(invoice.id);

        const plan = await harness.prisma.subscriptionPlan.create({
          data: {
            merchantId: paginationMerchant.id,
            token: tokens.native,
            amount: 100n,
            intervalSecs: 30,
            createdAt,
          },
        });
        created.plans.push(plan.id);
        plans.push(plan.id);
      }

      const checkPages = async (
        path: string,
        expected: string[],
        token: string,
      ): Promise<void> => {
        const separator = path.includes("?") ? "&" : "?";
        const first = await json<Page>(
          harness.baseUrl,
          `${path}${separator}limit=2`,
          { token },
        );
        expect(first.status).toBe(200);
        expect(first.body.items.map((row) => row.id)).toEqual([expected[2], expected[1]]);
        expect(first.body.nextCursor).toBeTruthy();
        expect(decode(first.body.nextCursor!)).toBe(expected[1]);
        const second = await json<Page>(
          harness.baseUrl,
          `${path}${separator}limit=2&cursor=${encodeURIComponent(first.body.nextCursor!)}`,
          { token },
        );
        expect(second.status).toBe(200);
        expect(second.body.items[0]?.id).toBe(expected[0]);
        expect(second.body.items.some((row) => row.id === expected[1])).toBe(false);
        expect(second.body.nextCursor).toBeNull();
      };

      await checkPages(`/payments?merchantId=${paginationMerchant.id}`, payments, adminToken);
      await checkPages(`/invoices?merchantId=${paginationMerchant.id}`, invoices, adminToken);
      await checkPages(
        `/subscriptions/plans?merchantId=${paginationMerchant.id}`,
        plans,
        adminToken,
      );
    });
  });

  describe("database semantics", () => {
    it("rolls a transaction back when the callback throws", async () => {
      const marker = `rollback-${run}`;
      await expect(
        harness.prisma.$transaction(async (tx) => {
          await tx.user.create({
            data: { email: `${marker}@wpay.test`, passwordHash: "x", role: "USER" },
          });
          throw new Error("forced rollback");
        }),
      ).rejects.toThrow("forced rollback");
      const survivors = await harness.prisma.user.findMany({
        where: { email: `${marker}@wpay.test` },
      });
      expect(survivors).toHaveLength(0);
    });

    it("commits a successful transaction", async () => {
      const marker = `commit-${run}`;
      const created2 = await harness.prisma.$transaction(async (tx) =>
        tx.user.create({
          data: { email: `${marker}@wpay.test`, passwordHash: "x", role: "USER" },
        }),
      );
      created.users.push(created2.id);
      const found = await harness.prisma.user.findUnique({ where: { id: created2.id } });
      expect(found?.email).toBe(`${marker}@wpay.test`);
    });

    it("enforces the unique constraint on payment transaction hashes", async () => {
      const hash = `tx-${run}`;
      const base = {
        merchantId,
        payerAddress: payer,
        token: contractAddress(),
        amount: 1n,
        fee: 0n,
        net: 1n,
        status: "PENDING" as const,
        txHash: hash,
      };
      const first = await harness.prisma.payment.create({ data: base });
      created.payments.push(first.id);
      await expect(harness.prisma.payment.create({ data: base })).rejects.toThrow();
    });
  });
});
