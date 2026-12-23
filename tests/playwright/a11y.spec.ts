import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

const API = "http://localhost:4100";
const WALLET = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const TX_HASH = "a".repeat(64);
const INVOICE_NUMBER = "INV-202612-A1B2C3D4E5F60718";

async function expectNoSeriousA11yViolations(page: Page, state: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const serious = results.violations.filter(
    (violation) => violation.impact === "serious" || violation.impact === "critical",
  );
  expect(
    serious.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      nodes: violation.nodes.map((node) => node.target),
    })),
    `serious/critical axe violations in ${state}`,
  ).toEqual([]);
}

async function expectMinimumTouchTargets(page: Page, state: string): Promise<void> {
  const undersized = await page
    .locator("button, input, select, textarea, [role='tab']")
    .evaluateAll((elements) =>
      elements
        .filter((element) => {
          const htmlElement = element as HTMLElement;
          const style = window.getComputedStyle(htmlElement);
          const rect = htmlElement.getBoundingClientRect();
          return (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            rect.width > 0 &&
            rect.height > 0 &&
            (rect.width < 24 || rect.height < 24)
          );
        })
        .map((element) => {
          const htmlElement = element as HTMLElement;
          const rect = htmlElement.getBoundingClientRect();
          return {
            tag: htmlElement.tagName,
            text: (htmlElement.textContent ?? htmlElement.getAttribute("aria-label") ?? "").trim(),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
        }),
    );
  expect(undersized, `touch targets smaller than 24px in ${state}`).toEqual([]);
}

async function pressTabUntil(
  page: Page,
  target: Locator,
  options: { shift?: boolean; maxPresses?: number } = {},
): Promise<void> {
  const maxPresses = options.maxPresses ?? 40;
  const key = options.shift ? "Shift+Tab" : "Tab";
  for (let index = 0; index < maxPresses; index += 1) {
    if (await target.evaluate((element) => document.activeElement === element)) return;
    await page.keyboard.press(key);
  }
  await expect(target).toBeFocused();
}

async function expectVisibleFocus(locator: Locator, state: string): Promise<void> {
  const outline = await locator.evaluate((element) => {
    const style = window.getComputedStyle(element);
    return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
  });
  expect(outline.style, `focus outline style in ${state}`).not.toBe("none");
  expect(outline.width, `focus outline width in ${state}`).toBeGreaterThanOrEqual(2);
}

async function expectTablesAccessible(page: Page, state: string): Promise<void> {
  const tables = await page.locator('[role="tabpanel"] table').evaluateAll((elements) =>
    elements.map((table) => ({
      caption: table.querySelector("caption")?.textContent?.trim() ?? "",
      scopes: Array.from(table.querySelectorAll("th")).map((header) => header.getAttribute("scope")),
    })),
  );
  expect(tables.length, `expected at least one table in ${state}`).toBeGreaterThan(0);
  for (const table of tables) {
    expect(table.caption.length, `missing caption in ${state}`).toBeGreaterThan(0);
    expect(table.scopes.every((scope) => scope === "col"), `missing th scope in ${state}`).toBe(true);
  }
}

async function expectRovingTab(page: Page, activeName: string): Promise<void> {
  const tab = page.getByRole("tab", { name: activeName, exact: true });
  await expect(tab).toBeFocused();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(tab).toHaveAttribute("tabindex", "0");
  const panelId = await tab.getAttribute("aria-controls");
  expect(panelId).toBeTruthy();
  const panel = page.locator(`#${panelId}`);
  await expect(panel).toHaveAttribute("role", "tabpanel");
  await expect(panel).toHaveAttribute("aria-labelledby", (await tab.getAttribute("id")) ?? "");
  await expect(panel).toBeVisible();
  const tabIndexes = await page
    .getByRole("tab")
    .evaluateAll((tabs) => tabs.map((element) => element.getAttribute("tabindex")));
  expect(tabIndexes.filter((value) => value === "0")).toHaveLength(1);
}

test.describe("checkout accessibility", () => {
  test("is axe-clean, keyboard-operable, and announces errors and status", async ({ page }) => {
    let submissions = 0;
    const openInvoice = {
      id: "inv_a11y",
      number: INVOICE_NUMBER,
      merchantId: "mer_playwright",
      merchantName: "Playwright Merchant",
      merchantWebsite: null,
      merchantDescription: null,
      feeBps: 250,
      fee: "250000",
      net: "9750000",
      token: "native",
      amount: "10000000",
      memo: "a11y",
      status: "OPEN",
      dueAt: new Date(Date.now() + 86_400_000).toISOString(),
      paidAt: null,
      paymentId: null,
      contractInvoiceId: null,
      contractPaymentId: null,
      txHash: null,
      customerEmail: null,
      createdAt: new Date().toISOString(),
    };
    await page.route(`${API}/**`, async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const json = (status: number, body: unknown) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (path === "/v1/auth/refresh") return json(401, { code: "UNAUTHENTICATED" });
      if (path === "/v1/invoices/public/INV-202612-BADBAD") {
        return json(404, { code: "NOT_FOUND", message: "Invoice not found" });
      }
      if (path === `/v1/invoices/public/${INVOICE_NUMBER}`) return json(200, openInvoice);
      if (path === `/v1/invoices/public/${INVOICE_NUMBER}/intent`) {
        return json(201, {
          xdr: "AAAAAgAAAAA8LDSl/jWu0rc/zJ5YARuWkZbUbq0X449WXJtNri270gAAAGQAAAAAAAAAAgAAAAEAAAAAAAAAAAAAAABrDUmAAAAAAAAAAAEAAAAAAAAACwAAAAAAAAACAAAAAAAAAAA=",
          networkPassphrase: "Test SDF Network ; September 2015",
          contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
          method: "create_payment",
          description: "Pay merchant through PaymentRouter",
        });
      }
      if (path === "/v1/transactions/submit") {
        submissions += 1;
        return json(201, { hash: TX_HASH, status: "SUCCESS", ledger: 123 });
      }
      if (path === `/v1/invoices/public/${INVOICE_NUMBER}/confirm`) {
        return json(201, {
          ...openInvoice,
          status: "PAID",
          paidAt: new Date().toISOString(),
          txHash: TX_HASH,
        });
      }
      return json(404, { code: "NOT_FOUND" });
    });
    await page.addInitScript(({ address }) => {
      (window as unknown as { freighter: unknown }).freighter = {
        getAddress: async () => ({ address }),
        signTransaction: async (xdr: string) => ({ signedTxXdr: xdr }),
      };
    }, { address: WALLET });

    await page.goto("http://localhost:3100/");
    await expectNoSeriousA11yViolations(page, "checkout landing");
    await expectMinimumTouchTargets(page, "checkout landing");

    const invoiceInput = page.getByLabel("Invoice number");
    await pressTabUntil(page, invoiceInput);
    await expectVisibleFocus(invoiceInput, "checkout invoice input");
    await expect(invoiceInput).toHaveAccessibleDescription(/INV-202611-A1B2C3/);
    await page.keyboard.type("INV-202612-BADBAD");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert").filter({ hasText: /not found/i })).toBeVisible();

    await expect(invoiceInput).toBeFocused();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type(INVOICE_NUMBER);
    await page.keyboard.press("Enter");
    await expect(page.getByText("Playwright Merchant")).toBeVisible();
    await expect(page.getByText("Scan to open invoice")).toBeVisible();
    await expect(page.locator(".wp-alert-error")).toHaveCount(0);
    await expectNoSeriousA11yViolations(page, "checkout open invoice");
    await expectMinimumTouchTargets(page, "checkout open invoice");

    await pressTabUntil(page, page.getByRole("button", { name: "Connect wallet" }));
    await page.keyboard.press("Enter");
    await expect(page.getByText(new RegExp(WALLET.slice(0, 8)))).toBeVisible();

    await pressTabUntil(page, page.getByRole("button", { name: "Pay invoice" }));
    await page.keyboard.press("Enter");
    await expect(page.getByText(`Payment confirmed on chain: ${TX_HASH}`)).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Payment confirmed on chain" })).toBeVisible();
    expect(submissions).toBe(1);
  });
});

test.describe("merchant dashboard accessibility", () => {
  const SESSION = {
    accessToken: "playwright-access-token",
    expiresIn: 900,
    refreshExpiresIn: 604_800,
    csrfToken: "playwright-csrf",
    user: {
      id: "usr_merchant",
      email: "merchant@wpay.test",
      role: "MERCHANT",
      stellarAddress: WALLET,
      displayName: null,
    },
  };
  const MERCHANT = {
    id: "mer_for_a11y",
    registryId: "12",
    name: "Accessible Store",
    ownerAddress: WALLET,
    settlementAddress: WALLET,
    feeBps: 250,
    status: "ACTIVE",
    website: null,
    description: null,
    createdAt: new Date().toISOString(),
  };
  const PAYMENT = {
    id: "pay_a11y",
    merchantId: MERCHANT.id,
    payerAddress: WALLET,
    token: "native",
    amount: "25000000",
    fee: "625000",
    net: "24375000",
    refunded: "0",
    status: "SETTLED",
    memo: "a11y",
    txHash: TX_HASH,
    contractPaymentId: "1",
    createdAt: new Date().toISOString(),
    settledAt: new Date().toISOString(),
  };
  const now = new Date().toISOString();

  async function mockMerchantApi(page: Page): Promise<void> {
    await page.route(`${API}/**`, async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const method = request.method();
      const json = (status: number, body: unknown) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (path === "/v1/auth/refresh") return json(401, { code: "UNAUTHENTICATED" });
      if (path === "/v1/auth/login" && method === "POST") {
        const credentials = request.postDataJSON() as { password?: string };
        if (credentials.password !== "correct-horse-battery") {
          return json(401, { message: "invalid credentials" });
        }
        return json(201, SESSION);
      }
      if (path === "/v1/auth/me") return json(200, SESSION.user);
      if (path === "/v1/merchants") return json(200, { items: [MERCHANT], nextCursor: null });
      if (path === "/v1/analytics/overview") {
        return json(200, {
          merchantId: MERCHANT.id,
          range: { from: "2026-11-24T00:00:00.000Z", to: "2026-12-24T00:00:00.000Z" },
          pendingRefunds: 0,
          byToken: [
            {
              token: "native",
              grossVolume: "25000000",
              feesPaid: "625000",
              refundedVolume: "0",
              paymentCount: 1,
              settledCount: 1,
              refundCount: 0,
              pendingRefunds: 0,
              averagePayment: "25000000",
              daily: [{ date: "2026-12-16", volume: "25000000", count: 1 }],
            },
          ],
        });
      }
      if (path === "/v1/payments") return json(200, { items: [PAYMENT], nextCursor: null });
      if (path === "/v1/invoices") {
        return json(200, {
          items: [
            {
              id: "inv_a11y",
              number: "INV-202612-A11A11",
              merchantId: MERCHANT.id,
              amount: "10000000",
              token: "native",
              memo: null,
              status: "OPEN",
              dueAt: now,
              txHash: null,
            },
          ],
          nextCursor: null,
        });
      }
      if (path === "/v1/payment-links") {
        return json(200, {
          items: [
            {
              id: "link_a11y",
              merchantId: MERCHANT.id,
              slug: "a11y-link",
              amount: "10000000",
              token: "native",
              description: null,
              uses: 0,
              maxUses: null,
              expiresAt: null,
              active: true,
            },
          ],
          nextCursor: null,
        });
      }
      if (path === "/v1/refunds") {
        return json(200, {
          items: [
            {
              id: "refund_a11y",
              amount: "1000",
              reason: "duplicate payment",
              status: "PENDING",
              createdAt: now,
              contractRefundId: null,
            },
          ],
          nextCursor: null,
        });
      }
      if (path === "/v1/settlements") {
        return json(200, {
          items: [
            {
              id: "window_a11y",
              token: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
              periodStart: now,
              periodEnd: now,
              status: "OPEN",
              total: "25000000",
            },
          ],
          nextCursor: null,
        });
      }
      if (path === "/v1/subscriptions/plans") {
        return json(200, {
          items: [
            {
              id: "plan_a11y",
              amount: "5000000",
              intervalSecs: 2_592_000,
              planIdOnChain: "7",
              active: true,
            },
          ],
          nextCursor: null,
        });
      }
      if (path === "/v1/subscriptions") {
        return json(200, {
          items: [
            {
              id: "sub_a11y",
              subscriber: WALLET,
              prepaid: "5000000",
              nextDueAt: now,
              status: "ACTIVE",
            },
          ],
          nextCursor: null,
        });
      }
      if (path === "/v1/webhooks") {
        return json(200, {
          items: [
            {
              id: "wh_a11y",
              url: "https://example.test/webhook",
              events: ["payment.settled"],
              active: true,
            },
          ],
          nextCursor: null,
        });
      }
      if (path === "/v1/api-keys") {
        return json(200, {
          items: [
            {
              id: "key_a11y",
              merchantId: MERCHANT.id,
              name: "server key",
              prefix: "wpay_test",
              lastUsedAt: null,
            },
          ],
          nextCursor: null,
        });
      }
      if (path === "/v1/notifications" && method === "GET") {
        return json(200, {
          items: [
            {
              id: "notification_a11y",
              merchantId: MERCHANT.id,
              type: "payment.settled",
              title: "Payment settled",
              body: "Payment pay_a11y settled.",
              readAt: null,
              entityType: "Payment",
              entityId: "pay_a11y",
              metadata: { paymentId: "pay_a11y" },
              createdAt: now,
            },
          ],
          nextCursor: null,
        });
      }
      if (method === "GET") return json(200, { items: [], nextCursor: null });
      return json(404, { code: "NOT_FOUND" });
    });
  }

  test("supports keyboard sign-in, error recovery, roving tabs, and axe checks", async ({ page }) => {
    await mockMerchantApi(page);
    await page.goto("http://localhost:3101/");
    await expectNoSeriousA11yViolations(page, "merchant login");

    const email = page.getByLabel("Email");
    const password = page.getByLabel("Password");
    const signIn = page.getByRole("button", { name: "Sign in", exact: true });
    await pressTabUntil(page, email);
    await page.keyboard.type("merchant@wpay.test");
    await pressTabUntil(page, password);
    await page.keyboard.type("wrong-password");
    await pressTabUntil(page, signIn);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert").filter({ hasText: /invalid credentials/i })).toBeVisible();
    await expect(password).toHaveAttribute("aria-invalid", "true");
    await expect(password).toHaveAccessibleDescription(/invalid credentials/i);
    await expectNoSeriousA11yViolations(page, "merchant login error");

    await pressTabUntil(page, password, { shift: true, maxPresses: 8 });
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("correct-horse-battery");
    await pressTabUntil(page, signIn, { maxPresses: 8 });
    await page.keyboard.press("Enter");
    await expect(page.getByText("Merchant operations")).toBeVisible();
    await expectNoSeriousA11yViolations(page, "merchant overview");
    await expectMinimumTouchTargets(page, "merchant overview");

    const overviewTab = page.getByRole("tab", { name: "Overview", exact: true });
    await overviewTab.focus();
    await expectRovingTab(page, "Overview");
    await page.keyboard.press("ArrowRight");
    await expectRovingTab(page, "Payments");
    await expectVisibleFocus(page.getByRole("tab", { name: "Payments", exact: true }), "merchant tab");
    await expect(page.locator('[role="tabpanel"] table')).toBeVisible();
    await page.keyboard.press("End");
    await expectRovingTab(page, "Developers");
    await expect(page.locator('[role="tabpanel"] table').first()).toBeVisible();
    await page.keyboard.press("Home");
    await expectRovingTab(page, "Overview");
    await page.keyboard.press("ArrowLeft");
    await expectRovingTab(page, "Developers");

    const states: Array<[string, RegExp]> = [
      ["Overview", /Daily settled .* volume/],
      ["Payments", /SETTLED/],
      ["Invoices", /INV-202612-A11A11/],
      ["Links", /a11y-link/],
      ["Refunds", /duplicate payment/],
      ["Settlements", /Settlement batches/],
      ["Subscriptions", /No plans|Merchant subscription plans|30 days/],
      ["Notifications", /Payment settled/],
      ["Developers", /example\.test\/webhook/],
    ];
    for (const [name, expected] of states) {
      await page.getByRole("tab", { name, exact: true }).click();
      await expect(page.locator('[role="tabpanel"]')).toContainText(expected);
      await expectNoSeriousA11yViolations(page, `merchant ${name} tab`);
      await expectMinimumTouchTargets(page, `merchant ${name} tab`);
      if (name !== "Notifications") await expectTablesAccessible(page, `merchant ${name} tab`);
    }
  });
});

test.describe("admin dashboard accessibility", () => {
  const SESSION = {
    accessToken: "playwright-admin-token",
    expiresIn: 900,
    refreshExpiresIn: 604_800,
    csrfToken: "playwright-csrf",
    user: {
      id: "usr_admin",
      email: "operator@wpay.test",
      role: "OPERATOR",
      stellarAddress: WALLET,
      displayName: null,
    },
  };
  const CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
  const now = new Date().toISOString();
  const MERCHANT = {
    id: "mer_admin",
    name: "Indexed Store",
    ownerAddress: WALLET,
    settlementAddress: WALLET,
    status: "ACTIVE",
    feeBps: 250,
    registryId: "7",
    createdAt: now,
  };

  async function mockAdminApi(page: Page): Promise<void> {
    await page.route(`${API}/**`, async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const method = request.method();
      const json = (status: number, body: unknown) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (path === "/v1/auth/refresh") return json(401, { code: "UNAUTHENTICATED" });
      if (path === "/v1/auth/login" && method === "POST") {
        const credentials = request.postDataJSON() as { password?: string };
        if (credentials.password !== "correct-horse-battery") {
          return json(401, { message: "invalid credentials" });
        }
        return json(201, SESSION);
      }
      if (path === "/v1/health") {
        return json(200, {
          status: "ok",
          uptimeSeconds: 120,
          version: "0.1.0",
          database: "up",
          soroban: "up",
          redis: "up",
          indexer: { status: "up", lagSeconds: 4, checkpoints: 1, unresolvedFailures: 2 },
          contracts: { paymentRouter: true, refundManager: true },
        });
      }
      if (path === "/v1/admin/merchants") return json(200, { items: [MERCHANT], nextCursor: null });
      if (path === "/v1/admin/audit-logs") {
        return json(200, {
          items: [
            {
              id: "audit_a11y",
              actorId: "usr_admin",
              actorAddress: WALLET,
              action: "merchant.approve",
              entity: "merchant",
              entityId: "mer_admin",
              metadata: { ok: true },
              ip: null,
              createdAt: now,
            },
          ],
        });
      }
      if (path === "/v1/admin/indexer/status") {
        return json(200, {
          unresolvedFailures: 1,
          checkpoints: [{ contractId: CONTRACT, lastLedger: 5698164, updatedAt: now }],
          recent: [],
        });
      }
      if (path === "/v1/admin/indexer/failures") {
        return json(200, {
          items: [
            {
              id: "fail_1",
              contractId: CONTRACT,
              eventIndex: 1,
              txHash: "b".repeat(64),
              ledger: 5698165,
              kind: "payment",
              reason: "projection could not match a unique local record",
              attempts: 1,
              createdAt: now,
            },
          ],
        });
      }
      if (path === "/v1/admin/settlements/automation") {
        return json(200, {
          mode: "prepare",
          operatorAddress: WALLET,
          executorAvailable: true,
          items: [
            {
              id: "set_auto_a11y",
              token: CONTRACT,
              status: "FAILED",
              total: "25000000",
              periodStart: now,
              periodEnd: now,
              windowIdOnChain: null,
              txHash: null,
              attempts: 1,
              lastError: "horizon timeout",
              lastAttemptAt: now,
              nextAttemptAt: now,
              terminalAt: null,
              createdAt: now,
              executedAt: null,
              entries: [],
            },
          ],
          nextCursor: null,
        });
      }
      if (path === "/v1/admin/settlements/reconciliation") {
        return json(200, {
          generatedAt: now,
          filters: { merchantId: null, token: null },
          settings: {
            mode: "prepare",
            holdHours: 24,
            maxEntries: 100,
            retryMinutes: 5,
            alertMinutes: 30,
            executorAvailable: true,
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
        });
      }
      if (path === "/v1/admin/indexer/consistency") {
        return json(200, {
          generatedAt: now,
          ok: true,
          contracts: [
            {
              contractId: CONTRACT,
              configured: true,
              lastLedger: 5698170,
              cursor: null,
              lagMinutes: 1,
              stale: false,
            },
          ],
          events: { total: 1, byKind: { payment: 1 }, oldestLedger: 1, latestLedger: 5698170 },
          failures: { unresolved: 0, oldestUnresolvedAt: null, maxAttempts: 0 },
          gaps: { unresolved: 0, oldestDetectedAt: null, items: [] },
          invariants: {
            settledWithoutContractLink: 0,
            paidInvoicesWithoutPayment: 0,
            executedWindowsWithoutTx: 0,
            unknownEvents: 0,
          },
        });
      }
      if (path === "/v1/treasury/overview") {
        return json(200, {
          vaultConfigured: true,
          byToken: [
            {
              token: "native",
              feeRevenue: "625000",
              grossVolume: "25000000",
              refundedVolume: "0",
              paymentCount: 1,
            },
          ],
        });
      }
      if (path === "/v1/settlements") {
        return json(200, {
          items: [
            {
              id: "window_a11y",
              token: CONTRACT,
              periodStart: now,
              periodEnd: now,
              status: "OPEN",
              total: "25000000",
            },
          ],
          nextCursor: null,
        });
      }
      if (path === "/v1/notifications" && method === "GET") {
        return json(200, {
          items: [
            {
              id: "notification_admin_a11y",
              merchantId: MERCHANT.id,
              type: "merchant.suspended",
              title: "Merchant suspended",
              body: "Indexed Store is now suspended.",
              readAt: null,
              entityType: "Merchant",
              entityId: MERCHANT.id,
              metadata: { merchantId: MERCHANT.id },
              createdAt: now,
            },
          ],
          nextCursor: null,
        });
      }
      if (method === "GET") return json(200, { items: [], nextCursor: null });
      return json(404, { code: "NOT_FOUND" });
    });
  }

  test("supports keyboard sign-in and roving tabs, and passes axe on every panel", async ({ page }) => {
    await mockAdminApi(page);
    await page.goto("http://localhost:3102/");
    await expectNoSeriousA11yViolations(page, "admin login");

    const email = page.getByLabel("Email");
    const password = page.getByLabel("Password");
    const signIn = page.getByRole("button", { name: "Sign in", exact: true });
    await pressTabUntil(page, email);
    await page.keyboard.type("operator@wpay.test");
    await pressTabUntil(page, password);
    await page.keyboard.type("wrong-password");
    await pressTabUntil(page, signIn);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert").filter({ hasText: /invalid credentials/i })).toBeVisible();
    await expect(password).toHaveAttribute("aria-invalid", "true");
    await expect(password).toHaveAccessibleDescription(/invalid credentials/i);

    await pressTabUntil(page, password, { shift: true, maxPresses: 8 });
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("correct-horse-battery");
    await pressTabUntil(page, signIn, { maxPresses: 8 });
    await page.keyboard.press("Enter");
    await expect(page.getByText("Platform administration")).toBeVisible();
    await expectNoSeriousA11yViolations(page, "admin merchants tab");
    await expectMinimumTouchTargets(page, "admin merchants tab");

    await page.getByRole("tab", { name: "Merchants", exact: true }).focus();
    await expectRovingTab(page, "Merchants");
    await page.keyboard.press("ArrowRight");
    await expectRovingTab(page, "Audit");
    await expectVisibleFocus(page.getByRole("tab", { name: "Audit", exact: true }), "admin tab");
    await page.keyboard.press("End");
    await expectRovingTab(page, "Settlements");
    await page.keyboard.press("Home");
    await expectRovingTab(page, "Merchants");
    await page.keyboard.press("ArrowLeft");
    await expectRovingTab(page, "Settlements");

    const states: Array<[string, RegExp]> = [
      ["Merchants", /Indexed Store/],
      ["Audit", /merchant\.approve/],
      ["Notifications", /Merchant suspended/],
      ["Indexer", /5698164/],
      ["Treasury", /Withdraw fees/],
      ["Settlements", /Settlement windows/],
    ];
    for (const [name, expected] of states) {
      await page.getByRole("tab", { name, exact: true }).click();
      await expect(page.locator('[role="tabpanel"]')).toContainText(expected);
      await expectNoSeriousA11yViolations(page, `admin ${name} tab`);
      await expectMinimumTouchTargets(page, `admin ${name} tab`);
      if (name !== "Treasury" && name !== "Notifications") {
        await expectTablesAccessible(page, `admin ${name} tab`);
      }
    }
  });
});

test.describe("mobile PWA accessibility", () => {
  test("is axe-clean and supports keyboard lookup with error recovery", async ({ page }) => {
    const invoice = {
      id: "inv_mobile_a11y",
      number: "INV-202612-A11A11",
      merchantId: "mer_playwright",
      amount: "10000000",
      status: "OPEN",
      dueAt: new Date(Date.now() + 86_400_000).toISOString(),
      memo: "mobile",
      asset: {
        network: "testnet",
        token: "native",
        code: "XLM",
        issuer: null,
        contractId: null,
        type: "native",
        decimals: 7,
        verified: true,
        riskLevel: "low",
        trustlineRequired: false,
        label: "Stellar Lumens",
      },
    };
    await page.route(`${API}/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      const json = (status: number, body: unknown) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (path === "/v1/invoices/public/INV-202612-BADBAD") {
        return json(404, { code: "NOT_FOUND", message: "Invoice not found" });
      }
      if (path === "/v1/invoices/public/INV-202612-A11A11") return json(200, invoice);
      return json(404, { code: "NOT_FOUND" });
    });

    await page.goto("http://localhost:3103/");
    await expectNoSeriousA11yViolations(page, "mobile start");
    await expectMinimumTouchTargets(page, "mobile start");

    const input = page.getByLabel("Invoice number");
    await pressTabUntil(page, input);
    await page.keyboard.type("INV-202612-BADBAD");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert").filter({ hasText: /not found/i })).toBeVisible();
    await expectNoSeriousA11yViolations(page, "mobile error");

    await expect(input).toBeFocused();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("INV-202612-A11A11");
    await page.keyboard.press("Enter");
    await expect(page.getByText("INV-202612-A11A11")).toBeVisible();
    await expect(page.locator(".wp-alert-error")).toHaveCount(0);
    await expectNoSeriousA11yViolations(page, "mobile result");
    await expectMinimumTouchTargets(page, "mobile result");
  });
});

test.describe("extension popup accessibility", () => {
  test("is axe-clean and supports keyboard lookup", async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { chrome: unknown }).chrome = {
        storage: {
          local: {
            get: async () => ({
              apiUrl: "https://api.wpay.test",
              webUrl: "https://wpay.test",
              pendingInvoice: "",
            }),
            set: async () => undefined,
            remove: async () => undefined,
          },
        },
        permissions: {
          request: async () => true,
        },
      };
    });
    await page.route("https://api.wpay.test/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/v1/invoices/public/INV-202612-A11A11") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            number: "INV-202612-A11A11",
            amount: "10000000",
            status: "OPEN",
            dueAt: new Date(Date.now() + 86_400_000).toISOString(),
          }),
        });
      }
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ code: "NOT_FOUND" }),
      });
    });

    await page.goto("http://localhost:3104/popup.html");
    const numberInput = page.getByLabel("Invoice number");
    const lookupButton = page.getByRole("button", { name: "Look up invoice" });
    await expect(page.getByLabel("API base URL")).toHaveValue("https://api.wpay.test");
    await expect(numberInput).toHaveValue("");
    await expectNoSeriousA11yViolations(page, "extension popup initial");
    await expectMinimumTouchTargets(page, "extension popup initial");

    await pressTabUntil(page, numberInput);
    await page.keyboard.type("INV-202612-A11A11");
    await pressTabUntil(page, lookupButton);
    await page.keyboard.press("Enter");
    await expect(page.locator("#result")).toContainText("INV-202612-A11A11");
    await expect(page.getByText(/Status: OPEN/)).toBeVisible();
    await expectNoSeriousA11yViolations(page, "extension popup result");
    await expectMinimumTouchTargets(page, "extension popup result");
  });
});
