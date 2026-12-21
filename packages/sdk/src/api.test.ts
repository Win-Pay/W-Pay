import { describe, expect, it, vi } from "vitest";
import { ApiError, WPayApi } from "./index";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function client(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  );
  const api = new WPayApi({
    baseUrl: "https://api.wpay.test/",
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxRetries: 1,
  });
  return { api, fetchImpl };
}

describe("WPayApi", () => {
  it("does not call fetch when the caller's signal is already aborted", async () => {
    const { api, fetchImpl } = client(() => jsonResponse({ ok: true }));
    const controller = new AbortController();
    controller.abort();
    await expect(
      api.http.request("GET", "/v1/payments", undefined, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("creates a payment with an idempotency key", async () => {
    const { api, fetchImpl } = client(() =>
      jsonResponse({
        payment: { id: "p_1", amount: "1000", status: "PENDING" },
        transaction: null,
      }),
    );

    const result = await api.payments.create(
      {
        merchantId: "m_1",
        token: "C".padEnd(56, "A"),
        amount: "1000",
      },
      "idem_123",
    );

    expect(result.payment.id).toBe("p_1");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://api.wpay.test/v1/payments");
    expect(init?.method).toBe("POST");
    expect((init!.headers as Record<string, string>)["idempotency-key"]).toBe("idem_123");
  });

  it("sends bearer auth after login", async () => {
    const { api, fetchImpl } = client(() =>
      jsonResponse({
        accessToken: "jwt.token.here",
        expiresIn: 3600,
        user: { id: "u_1", email: "a@b.c", role: "USER", stellarAddress: null, displayName: null, emailVerified: true },
      }),
    );
    api.setToken("jwt.token.here");
    await api.payments.list({ limit: 5 });
    const [, init] = fetchImpl.mock.calls[0]!;
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer jwt.token.here");
    expect(String(fetchImpl.mock.calls[0]![0])).toContain("limit=5");
  });

  it("refreshes with cookies and a CSRF header instead of a token body", async () => {
    const { api, fetchImpl } = client(() =>
      jsonResponse({
        accessToken: "fresh.jwt",
        expiresIn: 3600,
        refreshExpiresIn: 86400,
        csrfToken: "new-csrf",
        user: { id: "u_1", email: "a@b.c", role: "USER", stellarAddress: null, displayName: null, emailVerified: true },
      }),
    );
    const session = await api.auth.refresh("csrf-token");
    expect(session.accessToken).toBe("fresh.jwt");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://api.wpay.test/v1/auth/refresh");
    expect(init?.credentials).toBe("include");
    expect(init?.body).toBeUndefined();
    expect((init!.headers as Record<string, string>)["x-csrf-token"]).toBe("csrf-token");
  });

  it("supports password recovery, email verification, and password change", async () => {
    const { api, fetchImpl } = client((_url, init) => {
      const path = String(_url);
      if (path.endsWith("/password-reset/request") || path.endsWith("/email/verification/request")) {
        return jsonResponse({ accepted: true }, 202);
      }
      if (path.endsWith("/email/verification/confirm")) {
        return jsonResponse({ verified: true });
      }
      return jsonResponse({ changed: true });
    });

    await expect(
      api.auth.requestPasswordReset({ email: "owner@example.com" }),
    ).resolves.toEqual({ accepted: true });
    await expect(
      api.auth.requestEmailVerification({ email: "owner@example.com" }),
    ).resolves.toEqual({ accepted: true });
    await expect(api.auth.verifyEmail({ token: "v".repeat(43) })).resolves.toEqual({
      verified: true,
    });
    await expect(
      api.auth.resetPassword({ token: "r".repeat(43), newPassword: "new-correct-password" }),
    ).resolves.toEqual({ changed: true });
    await expect(
      api.auth.changePassword({
        currentPassword: "old-correct-password",
        newPassword: "new-correct-password",
      }),
    ).resolves.toEqual({ changed: true });

    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.wpay.test/v1/auth/password-reset/request",
      "https://api.wpay.test/v1/auth/email/verification/request",
      "https://api.wpay.test/v1/auth/email/verification/confirm",
      "https://api.wpay.test/v1/auth/password-reset/confirm",
      "https://api.wpay.test/v1/auth/password/change",
    ]);
  });

  it("supports API key auth", async () => {
    const { api, fetchImpl } = client(() => jsonResponse({ items: [], nextCursor: null }));
    api.setApiKey("wpay_live_abc");
    await api.payments.list();
    const [, init] = fetchImpl.mock.calls[0]!;
    expect((init!.headers as Record<string, string>)["x-api-key"]).toBe("wpay_live_abc");
  });

  it("maps API errors to ApiError", async () => {
    const { api } = client(() =>
      jsonResponse(
        { statusCode: 404, code: "NOT_FOUND", message: "payment not found" },
        404,
      ),
    );
    await expect(api.payments.get("missing")).rejects.toBeInstanceOf(ApiError);
    await expect(api.payments.get("missing")).rejects.toMatchObject({
      statusCode: 404,
      code: "NOT_FOUND",
    });
  });

  it("retries idempotent requests on 5xx", async () => {
    let calls = 0;
    const { api } = client(() => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ message: "boom" }, 503)
        : jsonResponse({ items: [], nextCursor: null });
    });
    const page = await api.payments.list();
    expect(page.items).toEqual([]);
    expect(calls).toBe(2);
  });

  it("does not retry POSTs on 5xx", async () => {
    let calls = 0;
    const { api } = client(() => {
      calls += 1;
      return jsonResponse({ message: "boom" }, 500);
    });
    await expect(
      api.payments.create({ merchantId: "m", token: "C".padEnd(56, "A"), amount: "1" }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(calls).toBe(1);
  });

  it("keeps GET query parameters out of the request body", async () => {
    const { api, fetchImpl } = client(() => jsonResponse({ merchantId: "m_1" }));
    await api.analytics.overview("m_1");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(String(url)).toBe("https://api.wpay.test/v1/analytics/overview?merchantId=m_1");
  });

  it("redeems a payment link and returns the public invoice", async () => {
    const { api, fetchImpl } = client(() =>
      jsonResponse({ number: "INV-202612-A1B2C3", status: "OPEN" }),
    );
    const invoice = await api.paymentLinks.redeem("pay-abc123");
    expect(invoice.number).toBe("INV-202612-A1B2C3");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(
      "https://api.wpay.test/v1/payment-links/public/pay-abc123/redeem",
    );
    expect(init?.method).toBe("POST");
  });

  it("lists assets with an optional token filter", async () => {
    const { api, fetchImpl } = client(() =>
      jsonResponse({ network: "testnet", items: [] }),
    );
    const response = await api.assets.list({ token: "native" });
    expect(response.network).toBe("testnet");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(init?.method).toBe("GET");
    expect(String(url)).toBe("https://api.wpay.test/v1/assets?token=native");
  });

  it("fetches a single refund by id", async () => {
    const { api, fetchImpl } = client(() =>
      jsonResponse({ id: "ref_1", payerAddress: "GPAYER", status: "APPROVED" }),
    );
    const refund = await api.refunds.get("ref_1");
    expect(refund.id).toBe("ref_1");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://api.wpay.test/v1/refunds/ref_1");
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
  });

  it("builds a refund rejection transaction with an optional reason", async () => {
    const { api, fetchImpl } = client(() =>
      jsonResponse({
        refund: { id: "ref_1", payerAddress: "GPAYER", status: "PENDING" },
        transaction: { xdr: "reject_xdr" },
      }),
    );
    const result = await api.refunds.rejectIntent("ref_1", "invalid claim");
    expect(result.transaction?.xdr).toBe("reject_xdr");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://api.wpay.test/v1/refunds/ref_1/reject-intent");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ reason: "invalid claim" });
  });

  it("lists notifications with filters and cursor pagination", async () => {
    const { api, fetchImpl } = client(() =>
      jsonResponse({
        items: [
          {
            id: "n_1",
            merchantId: "m_1",
            type: "payment.settled",
            title: "Payment settled",
            body: "Payment p_1 settled.",
            readAt: null,
            entityType: "Payment",
            entityId: "p_1",
            metadata: { paymentId: "p_1" },
            createdAt: "2026-12-17T00:00:00.000Z",
          },
        ],
        nextCursor: "n_1",
      }),
    );
    const page = await api.notifications.list({
      merchantId: "m_1",
      unreadOnly: true,
      limit: 20,
      cursor: "n_0",
    });
    expect(page.items[0]?.id).toBe("n_1");
    expect(page.nextCursor).toBe("n_1");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(String(url)).toBe(
      "https://api.wpay.test/v1/notifications?merchantId=m_1&unreadOnly=true&limit=20&cursor=n_0",
    );
  });

  it("marks one notification read with an encoded id and no body", async () => {
    const { api, fetchImpl } = client(() => jsonResponse({ read: true }));
    const result = await api.notifications.markRead("notif/1");
    expect(result).toEqual({ read: true });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(init?.method).toBe("POST");
    expect(init?.body).toBeUndefined();
    expect(String(url)).toBe("https://api.wpay.test/v1/notifications/notif%2F1/read");
  });

  it("marks all visible notifications read with an optional merchant scope", async () => {
    const { api, fetchImpl } = client(() => jsonResponse({ read: 3 }));
    await expect(api.notifications.markAllRead({ merchantId: "m_1" })).resolves.toEqual({ read: 3 });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(init?.method).toBe("POST");
    expect(init?.body).toBeUndefined();
    expect(String(url)).toBe(
      "https://api.wpay.test/v1/notifications/read-all?merchantId=m_1",
    );

    const unscoped = client(() => jsonResponse({ read: 0 }));
    await expect(unscoped.api.notifications.markAllRead()).resolves.toEqual({ read: 0 });
    expect(String(unscoped.fetchImpl.mock.calls[0]![0])).toBe(
      "https://api.wpay.test/v1/notifications/read-all",
    );
  });

  it("exposes health", async () => {
    const { api } = client(() =>
      jsonResponse({
        status: "ok",
        uptimeSeconds: 12,
        version: "0.1.0",
        database: "up",
        soroban: "not_configured",
        contracts: {},
      }),
    );
    const health = await api.health();
    expect(health.status).toBe("ok");
  });
});

describe("typed transactions, treasury, settlements and admin endpoints", () => {
  it("submits a signed transaction and aliases ledger to latestLedger", async () => {
    const { api, fetchImpl } = client(() =>
      jsonResponse(
        {
          hash: "abc123",
          status: "SUCCESS",
          ledger: 987,
          returnValue: { id: "1" },
        },
        201,
      ),
    );
    const controller = new AbortController();
    const result = await api.transactions.submit("AAAA-signed-xdr", {
      signal: controller.signal,
    });
    expect(result).toEqual({
      hash: "abc123",
      status: "SUCCESS",
      ledger: 987,
      latestLedger: 987,
      returnValue: { id: "1" },
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://api.wpay.test/v1/transactions/submit");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("include");
    expect(JSON.parse(String(init?.body))).toEqual({ xdr: "AAAA-signed-xdr" });
  });

  it("returns failed transaction outcomes without throwing", async () => {
    const { api } = client(() =>
      jsonResponse({ hash: "bad", status: "FAILED" }, 201),
    );
    await expect(api.transactions.submit("bad-xdr")).resolves.toEqual({
      hash: "bad",
      status: "FAILED",
    });
  });

  it("surfaces ApiError with status, code, message and details for transaction failures", async () => {
    const { api } = client(() =>
      jsonResponse(
        {
          statusCode: 400,
          code: "VALIDATION_FAILED",
          message: "invalid signed transaction envelope",
          details: { field: "xdr" },
        },
        400,
      ),
    );
    const error = await api.transactions.submit("not-an-envelope").catch((cause) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      statusCode: 400,
      code: "VALIDATION_FAILED",
      message: "invalid signed transaction envelope",
      details: { field: "xdr" },
    });
  });

  it("loads treasury overview with optional merchant scope and withdraws with a body", async () => {
    const overview = {
      vaultConfigured: true,
      byToken: [
        {
          token: "native",
          feeRevenue: "25",
          grossVolume: "1000",
          refundedVolume: "0",
          paymentCount: 2,
        },
      ],
    };
    const { api, fetchImpl } = client((url) =>
      url.includes("withdraw-intent")
        ? jsonResponse(
            {
              xdr: "intent-xdr",
              networkPassphrase: "Test SDF Network ; September 2015",
              contractId: "C123",
              method: "withdraw",
              description: "Withdraw treasury fees",
            },
            201,
          )
        : jsonResponse(overview),
    );

    await expect(api.treasury.overview({ merchantId: "m_1" })).resolves.toEqual(overview);
    let [url, init] = fetchImpl.mock.calls[0]!;
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(String(url)).toBe(
      "https://api.wpay.test/v1/treasury/overview?merchantId=m_1",
    );

    await api.treasury.overview();
    expect(String(fetchImpl.mock.calls[1]![0])).toBe(
      "https://api.wpay.test/v1/treasury/overview",
    );

    const intent = await api.treasury.withdrawIntent({
      token: "native",
      to: "G".padEnd(56, "A"),
      amount: "100",
    });
    expect(intent.xdr).toBe("intent-xdr");
    [url, init] = fetchImpl.mock.calls[2]!;
    expect(String(url)).toBe("https://api.wpay.test/v1/treasury/withdraw-intent");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      token: "native",
      to: "G".padEnd(56, "A"),
      amount: "100",
    });
  });

  it("uses typed settlement CRUD and intent endpoints", async () => {
    const window = {
      id: "w_1",
      token: "native",
      periodStart: "2026-12-01T00:00:00.000Z",
      periodEnd: "2026-12-02T00:00:00.000Z",
      status: "OPEN",
      total: "1000",
      windowIdOnChain: null,
      txHash: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      executedAt: null,
      entries: [],
    };
    const { api, fetchImpl } = client((url) => {
      if (url.endsWith("/intents")) {
        return jsonResponse({ windowIdOnChain: "42", intents: [] }, 201);
      }
      if (url.endsWith("/execute-intent") || url.endsWith("/cancel-intent")) {
        return jsonResponse({ intent: null }, 201);
      }
      if (url.includes("/link")) return jsonResponse({ ...window, windowIdOnChain: "42" }, 201);
      if (url.endsWith("/v1/settlements/batches")) {
        return jsonResponse({ window, intent: null }, 201);
      }
      return jsonResponse(window);
    });

    await expect(api.settlements.get("w/1")).resolves.toMatchObject({ id: "w_1" });
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(
      "https://api.wpay.test/v1/settlements/w%2F1",
    );

    const created = await api.settlements.createBatch({
      token: "C".padEnd(56, "A"),
      periodStart: window.periodStart,
      periodEnd: window.periodEnd,
      entries: [{ payee: "G".padEnd(56, "A"), amount: "1000" }],
    });
    expect(created.window.id).toBe("w_1");
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body))).toMatchObject({
      token: "C".padEnd(56, "A"),
      entries: [{ payee: "G".padEnd(56, "A"), amount: "1000" }],
    });

    await expect(api.settlements.link("w_1", "42")).resolves.toMatchObject({
      windowIdOnChain: "42",
    });
    await expect(api.settlements.intents("w_1")).resolves.toEqual({
      windowIdOnChain: "42",
      intents: [],
    });
    await expect(api.settlements.executeIntent("w_1")).resolves.toEqual({ intent: null });
    await expect(api.settlements.cancelIntent("w_1")).resolves.toEqual({ intent: null });

    expect(String(fetchImpl.mock.calls[2]![0])).toContain("/v1/settlements/w_1/link");
    expect(JSON.parse(String(fetchImpl.mock.calls[2]![1]?.body))).toEqual({ windowId: "42" });
    expect(String(fetchImpl.mock.calls[3]![0])).toContain("/v1/settlements/w_1/intents");
    expect(String(fetchImpl.mock.calls[4]![0])).toContain(
      "/v1/settlements/w_1/execute-intent",
    );
    expect(String(fetchImpl.mock.calls[5]![0])).toContain("/v1/settlements/w_1/cancel-intent");
  });

  it("exposes settlement automation run, status, reconciliation and retry", async () => {
    const runSummary = {
      mode: "prepare",
      releasedPayments: 0,
      batchesCreated: 1,
      paymentsAssigned: 1,
      assignedTotal: "1000",
      batches: [{ id: "w_1", token: "native", total: "1000", entries: 1 }],
      execution: { attempted: 0, executed: 0, pending: 0, failed: 0, skipped: "prepare_only" },
      alerts: 0,
      errors: [],
    };
    const { api, fetchImpl } = client((url) => {
      if (url.includes("/run")) return jsonResponse(runSummary, 201);
      if (url.includes("/automation")) {
        return jsonResponse(
          {
            mode: "prepare",
            operatorAddress: null,
            executorAvailable: false,
            items: [],
            nextCursor: null,
          },
          200,
        );
      }
      if (url.includes("/reconciliation")) {
        return jsonResponse(
          {
            generatedAt: "2026-12-18T00:00:00.000Z",
            filters: { merchantId: "m_1", token: null },
            settings: {
              mode: "prepare",
              holdHours: 24,
              maxEntries: 20,
              retryMinutes: 5,
              alertMinutes: 30,
              executorAvailable: false,
            },
            tokens: [],
            invariants: {
              settledWithoutTx: 0,
              paidInvoicesWithoutPayment: 0,
              executedWithoutTx: 0,
              unallocatedPayments: 0,
              windowTotalMismatch: [],
            },
            payments: null,
            merchants: null,
            windows: null,
            treasury: null,
          },
          200,
        );
      }
      return jsonResponse(
        { retrying: true, nextAttemptAt: "2026-12-18T00:00:00.000Z" },
        201,
      );
    });

    await expect(api.adminSettlements.run({ execute: false })).resolves.toEqual(runSummary);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toEqual({
      execute: false,
    });
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(
      "https://api.wpay.test/v1/admin/settlements/run",
    );

    await api.adminSettlements.automation(25);
    expect(String(fetchImpl.mock.calls[1]![0])).toBe(
      "https://api.wpay.test/v1/admin/settlements/automation?limit=25",
    );

    const reconciliation = await api.settlements.admin.reconciliation({
      merchantId: "m_1",
      token: "native",
    });
    expect(reconciliation.payments).toBeNull();
    expect(String(fetchImpl.mock.calls[2]![0])).toBe(
      "https://api.wpay.test/v1/admin/settlements/reconciliation?merchantId=m_1&token=native",
    );

    await expect(api.adminSettlements.retry("w/1")).resolves.toMatchObject({ retrying: true });
    expect(String(fetchImpl.mock.calls[3]![0])).toBe(
      "https://api.wpay.test/v1/admin/settlements/w%2F1/retry",
    );
  });

  it("exposes typed emergency controls, audit logs, indexer operations and admin merchants", async () => {
    const intent = {
      xdr: "pause-xdr",
      networkPassphrase: "Test SDF Network ; September 2015",
      contractId: "C_PAUSE",
      method: "pause",
      description: "Pause all contracts",
    };
    const { api, fetchImpl } = client((url) => {
      if (url.endsWith("/admin/pause")) return jsonResponse(intent, 201);
      if (url.endsWith("/admin/unpause")) {
        return jsonResponse({ ...intent, xdr: "unpause-xdr" }, 201);
      }
      if (url.includes("/admin/audit-logs")) {
        return jsonResponse({ items: [], nextCursor: null });
      }
      if (url.endsWith("/admin/indexer/status")) {
        return jsonResponse(
          { unresolvedFailures: 1, checkpoints: [], recent: [] },
          200,
        );
      }
      if (url.includes("/admin/indexer/failures") && url.includes("/resolve")) {
        return jsonResponse({ resolved: true }, 201);
      }
      if (url.includes("/admin/indexer/failures")) {
        return jsonResponse({ items: [], nextCursor: null });
      }
      if (url.endsWith("/admin/indexer/replay")) {
        return jsonResponse(
          {
            contractId: "C_PAY",
            fromLedger: 10,
            pages: 1,
            fetched: 0,
            inserted: 0,
            skipped: 0,
            applied: 0,
            failed: 0,
            lastLedger: 10,
            done: true,
          },
          201,
        );
      }
      if (url.endsWith("/admin/indexer/consistency")) {
        return jsonResponse(
          {
            generatedAt: "2026-12-18T00:00:00.000Z",
            ok: true,
            contracts: [],
            events: {
              total: 0,
              byKind: {},
              oldestLedger: null,
              latestLedger: null,
            },
            failures: { unresolved: 0, oldestUnresolvedAt: null, maxAttempts: 0 },
            gaps: { unresolved: 0, oldestDetectedAt: null, items: [] },
            invariants: {
              settledWithoutContractLink: 0,
              paidInvoicesWithoutPayment: 0,
              executedWindowsWithoutTx: 0,
              unknownEvents: 0,
              feeDriftPayments: 0,
            },
            feeDriftPayments: { count: 0, items: [] },
          },
          200,
        );
      }
      return jsonResponse({ items: [], nextCursor: null });
    });

    await expect(api.admin.pause()).resolves.toEqual(intent);
    await expect(api.admin.unpause()).resolves.toMatchObject({ xdr: "unpause-xdr" });
    await api.admin.auditLogs({ action: "payment.refunded", limit: 10 });
    await api.admin.auditLogs.list({ entity: "Payment" });
    await expect(api.admin.indexerStatus()).resolves.toMatchObject({ unresolvedFailures: 1 });
    await api.admin.indexerFailures(5);
    await expect(api.admin.resolveIndexerFailure("fail/1")).resolves.toEqual({
      resolved: true,
    });
    await expect(
      api.admin.indexerReplay({ contract: "paymentRouter", fromLedger: 10, maxPages: 1 }),
    ).resolves.toMatchObject({ done: true });
    await expect(api.admin.indexerConsistency()).resolves.toMatchObject({ ok: true });
    await api.admin.merchants({ status: "ACTIVE", limit: 20 });
    await api.admin.merchants.list({ cursor: "c_1" });

    const calls = fetchImpl.mock.calls.map(([url, init]) => ({
      method: init?.method,
      url: String(url),
      body: init?.body,
    }));
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://api.wpay.test/v1/admin/pause",
    });
    expect(calls[1]).toMatchObject({
      method: "POST",
      url: "https://api.wpay.test/v1/admin/unpause",
    });
    expect(calls[2]).toMatchObject({
      method: "GET",
      url: "https://api.wpay.test/v1/admin/audit-logs?action=payment.refunded&limit=10",
    });
    expect(calls[3]).toMatchObject({
      method: "GET",
      url: "https://api.wpay.test/v1/admin/audit-logs?entity=Payment",
    });
    expect(calls[4]).toMatchObject({
      method: "GET",
      url: "https://api.wpay.test/v1/admin/indexer/status",
    });
    expect(calls[5]).toMatchObject({
      method: "GET",
      url: "https://api.wpay.test/v1/admin/indexer/failures?limit=5",
    });
    expect(calls[6]).toMatchObject({
      method: "POST",
      url: "https://api.wpay.test/v1/admin/indexer/failures/fail%2F1/resolve",
    });
    expect(calls[7]).toMatchObject({
      method: "POST",
      url: "https://api.wpay.test/v1/admin/indexer/replay",
      body: JSON.stringify({ contract: "paymentRouter", fromLedger: 10, maxPages: 1 }),
    });
    expect(calls[8]).toMatchObject({
      method: "GET",
      url: "https://api.wpay.test/v1/admin/indexer/consistency",
    });
    expect(calls[9]).toMatchObject({
      method: "GET",
      url: "https://api.wpay.test/v1/admin/merchants?status=ACTIVE&limit=20",
    });
    expect(calls[10]).toMatchObject({
      method: "GET",
      url: "https://api.wpay.test/v1/admin/merchants?cursor=c_1",
    });
  });

  it("surfaces ApiError for failed admin operations", async () => {
    const { api } = client(() =>
      jsonResponse(
        {
          statusCode: 403,
          code: "FORBIDDEN",
          message: "only an ADMIN may trigger signed settlement execution",
        },
        403,
      ),
    );
    await expect(api.adminSettlements.run({ execute: true })).rejects.toMatchObject({
      name: "ApiError",
      statusCode: 403,
      code: "FORBIDDEN",
      message: "only an ADMIN may trigger signed settlement execution",
    });
    await expect(api.admin.pause()).rejects.toBeInstanceOf(ApiError);
  });
});
