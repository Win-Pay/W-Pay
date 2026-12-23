import { expect, test, type Page } from "@playwright/test";

const API = "http://localhost:4100";
const WALLET = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const MERCHANT_ID = "mer_playwright";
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
  id: MERCHANT_ID,
  registryId: "12",
  name: "Playwright Store",
  ownerAddress: WALLET,
  settlementAddress: WALLET,
  feeBps: 250,
  status: "ACTIVE",
  website: null,
  description: null,
  createdAt: new Date().toISOString(),
};
const NOW = new Date().toISOString();
const PAYMENT = {
  id: "pay_lazy",
  merchantId: MERCHANT_ID,
  payerAddress: WALLET,
  token: "native",
  amount: "25000000",
  fee: "625000",
  net: "24375000",
  refunded: "0",
  status: "SETTLED",
  memo: "lazy",
  txHash: "a".repeat(64),
  contractPaymentId: "1",
  createdAt: NOW,
  settledAt: NOW,
};
const INVOICE = {
  id: "inv_lazy",
  number: "INV-LAZY-1",
  merchantId: MERCHANT_ID,
  token: "native",
  amount: "10000000",
  fee: "250000",
  net: "9750000",
  memo: "lazy invoice",
  status: "OPEN",
  dueAt: new Date(Date.now() + 86_400_000).toISOString(),
  paidAt: null,
  paymentId: null,
  txHash: null,
  contractInvoiceId: null,
  createdAt: NOW,
};
const LINK = {
  id: "link_lazy",
  merchantId: MERCHANT_ID,
  slug: "lazy-link",
  token: "native",
  amount: "5000000",
  description: "Lazy payment link",
  active: true,
  uses: 0,
  maxUses: 10,
  expiresAt: null,
  createdAt: NOW,
};
const REFUND = {
  id: "ref_lazy",
  merchantId: MERCHANT_ID,
  paymentId: PAYMENT.id,
  amount: "1000000",
  reason: "duplicate charge",
  status: "PENDING",
  contractRefundId: null,
  createdAt: NOW,
};
const SETTLEMENT = {
  id: "set_lazy",
  token: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
  periodStart: NOW,
  periodEnd: new Date(Date.now() + 86_400_000).toISOString(),
  status: "CLOSED",
  total: "15000000",
};
const PLAN = {
  id: "plan_lazy",
  merchantId: MERCHANT_ID,
  token: "native",
  amount: "5000000",
  intervalSecs: 2_592_000,
  active: true,
  planIdOnChain: "3",
  createdAt: NOW,
};
const SUBSCRIPTION = {
  id: "sub_lazy",
  planId: PLAN.id,
  merchantId: MERCHANT_ID,
  subscriber: WALLET,
  prepaid: "5000000",
  status: "ACTIVE",
  nextDueAt: new Date(Date.now() + 86_400_000).toISOString(),
  createdAt: NOW,
};
const WEBHOOK = {
  id: "wh_lazy",
  merchantId: MERCHANT_ID,
  url: "https://example.com/wpay",
  events: ["payment.settled"],
  active: true,
  createdAt: NOW,
};
const API_KEY = {
  id: "key_lazy",
  name: "CI key",
  prefix: "wpay_test",
  merchantId: MERCHANT_ID,
  createdAt: NOW,
  lastUsedAt: null,
  revokedAt: null,
};

async function mockMerchant(page: Page): Promise<{ calls: Map<string, number> }> {
  const calls = new Map<string, number>();
  await page.route(`${API}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    calls.set(path, (calls.get(path) ?? 0) + 1);
    const method = route.request().method();
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === "/v1/auth/refresh") return json(401, { code: "UNAUTHENTICATED" });
    if (path === "/v1/auth/login") return json(201, SESSION);
    if (path === "/v1/auth/me") return json(200, SESSION.user);
    if (path === "/v1/merchants") return json(200, { items: [MERCHANT], nextCursor: null });
    if (path === "/v1/analytics/overview") {
      return json(200, {
        merchantId: MERCHANT_ID,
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
            daily: [],
          },
        ],
      });
    }
    if (path === "/v1/payments") return json(200, { items: [PAYMENT], nextCursor: null });
    if (path === "/v1/invoices" && method === "POST") {
      return json(400, { message: "mock invoice failure" });
    }
    if (path === "/v1/invoices") return json(200, { items: [INVOICE], nextCursor: null });
    if (path === "/v1/payment-links") return json(200, { items: [LINK], nextCursor: null });
    if (path === "/v1/refunds") return json(200, { items: [REFUND], nextCursor: null });
    if (path === "/v1/settlements") return json(200, { items: [SETTLEMENT], nextCursor: null });
    if (path === "/v1/subscriptions/plans") return json(200, { items: [PLAN], nextCursor: null });
    if (path === "/v1/subscriptions") {
      return json(200, { items: [SUBSCRIPTION], nextCursor: null });
    }
    if (path === "/v1/webhooks") return json(200, { items: [WEBHOOK], nextCursor: null });
    if (path === "/v1/api-keys") return json(200, { items: [API_KEY], nextCursor: null });
    return json(404, { code: "NOT_FOUND" });
  });
  return { calls };
}

async function signIn(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByLabel("Email").fill("merchant@wpay.test");
  await page.getByLabel("Password").fill("correct-horse-battery");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Merchant operations")).toBeVisible();
}

const CHUNK_URL = /\/_next\/static\/chunks\/.*\.js(\?.*)?$/;

test("renders every lazily loaded tab and preserves panel state and errors", async ({ page }) => {
  const { calls } = await mockMerchant(page);
  await signIn(page);
  await expect(page.getByText("Gross volume (30d)")).toBeVisible();
  expect(calls.get("/v1/invoices") ?? 0).toBe(0);

  await page.getByRole("tab", { name: "Payments", exact: true }).click();
  await expect(page.getByText("SETTLED", { exact: true })).toBeVisible();

  await page.getByRole("tab", { name: "Invoices", exact: true }).click();
  await expect(page.getByText("Create invoice").first()).toBeVisible();
  await expect(page.getByText("INV-LAZY-1")).toBeVisible();
  expect(calls.get("/v1/invoices") ?? 0).toBeGreaterThan(0);

  const memo = page.getByPlaceholder("PO number or description");
  await memo.fill("preserve this memo");
  await page.getByLabel("Amount (stroops)").fill("10000000");
  await page.getByLabel("Asset contract").fill("native");
  await page.getByRole("button", { name: "Create invoice" }).click();
  await expect(page.getByText("mock invoice failure")).toBeVisible();

  await page.getByRole("tab", { name: "Payments", exact: true }).click();
  await expect(page.getByText("SETTLED", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Invoices", exact: true }).click();
  await expect(memo).toHaveValue("preserve this memo");
  await expect(page.getByText("mock invoice failure")).toBeVisible();

  await page.getByRole("tab", { name: "Links", exact: true }).click();
  await expect(page.getByText("lazy-link")).toBeVisible();

  await page.getByRole("tab", { name: "Refunds", exact: true }).click();
  await expect(page.getByText("duplicate charge")).toBeVisible();

  await page.getByRole("tab", { name: "Settlements", exact: true }).click();
  await expect(page.getByText("Settlement batches")).toBeVisible();
  await expect(page.getByText("CLOSED", { exact: true })).toBeVisible();

  await page.getByRole("tab", { name: "Subscriptions", exact: true }).click();
  await expect(page.getByRole("cell", { name: "30 days", exact: true })).toBeVisible();
  await expect(page.getByText("ACTIVE", { exact: true }).last()).toBeVisible();

  await page.getByRole("tab", { name: "Developers", exact: true }).click();
  await expect(page.getByText("https://example.com/wpay")).toBeVisible();
  await expect(page.getByText("CI key")).toBeVisible();
  await expect(page.getByText("wpay_test…")).toBeVisible();
});

test("shows a loading fallback while a lazy panel chunk is delayed", async ({ page }) => {
  await mockMerchant(page);
  await signIn(page);
  await expect(page.getByText("Gross volume (30d)")).toBeVisible();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = 0;
  await page.route(CHUNK_URL, async (route) => {
    held += 1;
    await gate;
    await route.continue();
  });

  try {
    await page.getByRole("tab", { name: "Invoices", exact: true }).click();
    await expect(page.getByText("Loading invoices…").first()).toBeVisible();
    await expect.poll(() => held).toBeGreaterThan(0);
  } finally {
    release();
  }
  await expect(page.getByText("INV-LAZY-1")).toBeVisible();
});

test("keeps the dashboard usable when a lazy panel fails to load", async ({ page }) => {
  await mockMerchant(page);
  await signIn(page);
  await expect(page.getByText("Gross volume (30d)")).toBeVisible();

  await page.route(CHUNK_URL, (route) => route.abort());
  await page.getByRole("tab", { name: "Invoices", exact: true }).click();
  await expect(page.getByText("Section unavailable")).toBeVisible();
  await expect(page.getByRole("button", { name: "Reload page" })).toBeVisible();

  await page.getByRole("tab", { name: "Overview", exact: true }).click();
  await expect(page.getByText("Gross volume (30d)")).toBeVisible();
});
