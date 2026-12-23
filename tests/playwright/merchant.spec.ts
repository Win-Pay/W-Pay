import { expect, test, type Page } from "@playwright/test";
import {
  expectAccessibleTableRegions,
  expectNoHorizontalOverflow,
  expectTouchTarget,
} from "./helpers";

const API = "http://localhost:4100";
const WALLET = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const MERCHANT_ID = "mer_playwright";
const NOW = new Date().toISOString();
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
  createdAt: NOW,
};
const PAYMENT = {
  id: "pay_playwright",
  merchantId: MERCHANT_ID,
  payerAddress: WALLET,
  token: "native",
  amount: "25000000",
  fee: "625000",
  net: "24375000",
  refunded: "0",
  status: "SETTLED",
  memo: "playwright",
  txHash: "a".repeat(64),
  contractPaymentId: "1",
  createdAt: NOW,
  settledAt: NOW,
};
const INVOICE = {
  id: "inv_merchant_1",
  number: "INV-MER-1",
  merchantId: MERCHANT_ID,
  token: "native",
  amount: "10000000",
  memo: "order 1",
  status: "OPEN",
  dueAt: new Date(Date.now() + 86_400_000).toISOString(),
  paidAt: null,
  paymentId: null,
  contractInvoiceId: null,
  contractPaymentId: null,
  txHash: null,
  customerEmail: null,
  createdAt: NOW,
};
const CREATED_INVOICE = {
  ...INVOICE,
  id: "inv_merchant_new",
  number: "INV-NEW-1",
  memo: "new order",
};
const LINK = {
  id: "link_merchant_1",
  merchantId: MERCHANT_ID,
  slug: "coffee-club",
  token: "native",
  amount: "5000000",
  memo: null,
  description: "Coffee subscription",
  active: true,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  maxUses: 5,
  uses: 1,
  createdAt: NOW,
  updatedAt: NOW,
};
const REFUND = {
  id: "refund_merchant_1",
  paymentId: PAYMENT.id,
  merchantId: MERCHANT_ID,
  payerAddress: WALLET,
  amount: "1000000",
  reason: "damaged item",
  status: "PENDING",
  contractRefundId: null,
  txHash: null,
  createdAt: NOW,
  decidedAt: null,
};
const SETTLEMENT = {
  id: "settlement_merchant_1",
  token: "native",
  periodStart: NOW,
  periodEnd: new Date(Date.now() + 86_400_000).toISOString(),
  status: "OPEN",
  total: "25000000",
  txHash: null,
};
const HEALTH = {
  status: "ok",
  uptimeSeconds: 120,
  version: "0.1.0",
  database: "up",
  soroban: "up",
  redis: "up",
  network: "testnet",
  networkPassphrase: "Test SDF Network ; September 2015",
  contracts: { paymentRouter: true },
};
const PLAN = {
  id: "plan_merchant_1",
  merchantId: MERCHANT_ID,
  token: "native",
  amount: "5000000",
  intervalSecs: 2_592_000,
  active: true,
  planIdOnChain: "1",
  createdAt: NOW,
};
const SUBSCRIPTION = {
  id: "sub_merchant_1",
  planId: PLAN.id,
  subscriber: WALLET,
  prepaid: "5000000",
  cyclesCharged: 1,
  nextDueAt: new Date(Date.now() + 86_400_000).toISOString(),
  status: "ACTIVE",
  createdAt: NOW,
};
const WEBHOOK = {
  id: "wh_merchant_1",
  merchantId: MERCHANT_ID,
  url: "https://merchant.example/wpay-hook",
  events: ["payment.settled"],
  active: true,
  createdAt: NOW,
};
const API_KEY = {
  id: "key_merchant_1",
  name: "server key",
  prefix: "wpay_live_1234",
  merchantId: MERCHANT_ID,
  createdAt: NOW,
  lastUsedAt: null,
  revokedAt: null,
};

async function mockMerchantApi(page: Page): Promise<{
  notificationQueries: string[];
  notificationActions: string[];
}> {
  const notificationQueries: string[] = [];
  const notificationActions: string[] = [];
  const notifications = [
    {
      id: "n_merchant_1",
      merchantId: MERCHANT_ID,
      type: "payment.settled",
      title: "Payment settled",
      body: "Payment pay_playwright settled for 2.5 XLM.",
      readAt: null as string | null,
      entityType: "Payment",
      entityId: PAYMENT.id,
      metadata: { paymentId: PAYMENT.id, amount: "25000000" },
      createdAt: NOW,
    },
    {
      id: "n_merchant_2",
      merchantId: MERCHANT_ID,
      type: "refund.requested",
      title: "Refund requested",
      body: "A refund of 1000000 was requested.",
      readAt: null as string | null,
      entityType: "Refund",
      entityId: REFUND.id,
      metadata: { refundId: REFUND.id, paymentId: PAYMENT.id },
      createdAt: NOW,
    },
    {
      id: "n_merchant_3",
      merchantId: MERCHANT_ID,
      type: "invoice.paid",
      title: "Invoice paid",
      body: "Invoice INV-MER-1 was paid in full.",
      readAt: NOW as string | null,
      entityType: "Invoice",
      entityId: INVOICE.id,
      metadata: { invoiceId: INVOICE.id },
      createdAt: NOW,
    },
  ];
  await page.route(`${API}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === "/v1/auth/csrf") return json(200, { csrfToken: SESSION.csrfToken });
    if (path === "/v1/auth/refresh") return json(401, { code: "UNAUTHENTICATED" });
    if (path === "/v1/auth/login") return json(201, SESSION);
    if (path === "/v1/auth/me") return json(200, SESSION.user);
    if (path === "/v1/health") return json(200, HEALTH);
    if (path === "/v1/notifications" && method === "GET") {
      notificationQueries.push(url.search);
      return json(200, { items: notifications, nextCursor: null });
    }
    if (path === "/v1/notifications/read-all" && method === "POST") {
      notificationActions.push(`POST ${path}`);
      let read = 0;
      for (const notification of notifications) {
        if (!notification.readAt) {
          notification.readAt = new Date().toISOString();
          read += 1;
        }
      }
      return json(200, { read });
    }
    const markRead = /^\/v1\/notifications\/([^/]+)\/read$/.exec(path);
    if (markRead && method === "POST") {
      notificationActions.push(`POST ${path}`);
      const notification = notifications.find((entry) => entry.id === markRead[1]);
      if (!notification) return json(404, { code: "NOT_FOUND", message: "notification not found" });
      notification.readAt = new Date().toISOString();
      return json(200, { read: true });
    }
    if (path === "/v1/merchants") return json(200, { items: [MERCHANT], nextCursor: null });
    if (path === `/v1/merchants/${MERCHANT_ID}/fee`) {
      return json(200, { feeBps: MERCHANT.feeBps, source: "fee_manager" });
    }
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
            daily: [{ date: "2026-12-01", volume: "25000000", count: 1 }],
          },
        ],
      });
    }
    if (path === "/v1/payments") return json(200, { items: [PAYMENT], nextCursor: null });
    if (path === "/v1/invoices") {
      return method === "POST"
        ? json(201, CREATED_INVOICE)
        : json(200, { items: [INVOICE], nextCursor: null });
    }
    if (path === "/v1/payment-links") {
      return method === "POST" ? json(201, LINK) : json(200, { items: [LINK], nextCursor: null });
    }
    if (path === `/v1/payment-links/${LINK.id}`) return json(200, LINK);
    if (path === "/v1/refunds") return json(200, { items: [REFUND], nextCursor: null });
    if (path === "/v1/settlements") return json(200, { items: [SETTLEMENT], nextCursor: null });
    if (path === "/v1/subscriptions/plans") {
      return method === "POST"
        ? json(201, { ...PLAN, transaction: null })
        : json(200, { items: [PLAN], nextCursor: null });
    }
    if (path === "/v1/subscriptions") {
      return json(200, { items: [SUBSCRIPTION], nextCursor: null });
    }
    if (path === "/v1/webhooks") {
      return json(200, { items: [WEBHOOK], nextCursor: null });
    }
    if (path === "/v1/api-keys") return json(200, { items: [API_KEY], nextCursor: null });
    return json(404, { code: "NOT_FOUND", message: "not mocked" });
  });
  return { notificationQueries, notificationActions };
}

async function signIn(page: Page): Promise<void> {
  await page.goto("/");
  await expectNoHorizontalOverflow(page, "merchant login");
  await expectTouchTarget(page.getByLabel("Email"), "Email input");
  await expectTouchTarget(page.getByLabel("Password"), "Password input");
  await expectTouchTarget(page.getByRole("button", { name: "Sign in", exact: true }), "Sign in button");
  await page.getByLabel("Email").fill("merchant@wpay.test");
  await page.getByLabel("Password").fill("correct-horse-battery");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Merchant operations")).toBeVisible();
}

test("signs in and shows only API-backed merchant data", async ({ page }) => {
  await mockMerchantApi(page);
  await signIn(page);
  await expect(page.getByText("ACTIVE", { exact: true })).toBeVisible();
  await expect(page.getByText("250 bps on-chain fee", { exact: true })).toBeVisible();
  await expect(page.getByText("registry #12")).toBeVisible();
  await expect(page.getByText("Gross volume (30d)")).toBeVisible();
  await expect(page.getByText("2.5", { exact: true }).first()).toBeVisible();

  await page.getByRole("tab", { name: "Payments", exact: true }).click();
  await expect(page.getByText("0.0625", { exact: true })).toBeVisible();
  await expect(page.getByText("SETTLED", { exact: true })).toBeVisible();
});

test("explains a rejected sign-in instead of rendering an empty dashboard", async ({ page }) => {
  await page.route(`${API}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === "/v1/auth/csrf") return json(200, { csrfToken: SESSION.csrfToken });
    if (path === "/v1/auth/refresh") return json(401, { code: "UNAUTHENTICATED" });
    if (path === "/v1/auth/login") return json(401, { message: "invalid credentials" });
    return json(404, { code: "NOT_FOUND" });
  });

  await page.goto("/");
  await expectNoHorizontalOverflow(page, "merchant login");
  await expectTouchTarget(page.getByLabel("Email"), "Email input");
  await expectTouchTarget(page.getByLabel("Password"), "Password input");
  await expectTouchTarget(page.getByRole("button", { name: "Sign in", exact: true }), "Sign in button");
  await page.getByLabel("Email").fill("merchant@wpay.test");
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText(/invalid credentials/i)).toBeVisible();
  await expect(page.getByText("Merchant operations")).toHaveCount(0);
});

function paymentWith(id: string, amount: string) {
  const fee = (BigInt(amount) / 100n).toString();
  const net = (BigInt(amount) - BigInt(fee)).toString();
  return {
    ...PAYMENT,
    id,
    amount,
    fee,
    net,
    memo: id,
  };
}

test("loads additional pages, retries failures, de-duplicates and resets on tab switch", async ({
  page,
}) => {
  const first = paymentWith("pay_page_1", "123400000");
  const second = paymentWith("pay_page_2", "234500000");
  const third = paymentWith("pay_page_3", "345600000");
  let secondPageAttempts = 0;
  const paymentRequests: Array<string | null> = [];

  await page.route(`${API}/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === "/v1/auth/refresh") return json(401, { code: "UNAUTHENTICATED" });
    if (path === "/v1/auth/login") return json(201, SESSION);
    if (path === "/v1/auth/me") return json(200, SESSION.user);
    if (path === "/v1/health") return json(200, HEALTH);
    if (path === "/v1/merchants") return json(200, { items: [MERCHANT], nextCursor: null });
    if (path === `/v1/merchants/${MERCHANT_ID}/fee`) {
      return json(200, { feeBps: MERCHANT.feeBps, source: "fee_manager" });
    }
    if (path === "/v1/analytics/overview") {
      return json(200, {
        merchantId: MERCHANT_ID,
        range: { from: "2026-11-24T00:00:00.000Z", to: "2026-12-24T00:00:00.000Z" },
        pendingRefunds: 0,
        byToken: [],
      });
    }
    if (path === "/v1/payments") {
      const cursor = url.searchParams.get("cursor");
      paymentRequests.push(cursor);
      if (!cursor) return json(200, { items: [first, second], nextCursor: "page-2" });
      if (cursor === "page-2") {
        secondPageAttempts += 1;
        if (secondPageAttempts === 1) {
          return json(400, {
            statusCode: 400,
            code: "PAGINATION_FAILED",
            message: "could not load next page",
          });
        }
        return json(200, { items: [second, third], nextCursor: null });
      }
      return json(400, { statusCode: 400, code: "VALIDATION_FAILED", message: "invalid cursor" });
    }
    if (path === "/v1/invoices") return json(200, { items: [], nextCursor: null });
    return json(404, { code: "NOT_FOUND" });
  });

  await signIn(page);
  await page.getByRole("tab", { name: "Payments", exact: true }).click();
  await expect(page.getByText("Showing 2 items")).toBeVisible();
  await expect(page.getByText("12.34", { exact: true })).toBeVisible();
  await expect(page.getByText("23.45", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByText("could not load next page")).toBeVisible();
  await expect(page.getByText("Showing 2 items")).toBeVisible();

  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("Showing 3 items")).toBeVisible();
  await expect(page.getByText("34.56", { exact: true })).toBeVisible();
  await expect(page.getByText("23.45", { exact: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);
  await expect(page.getByText("End of list")).toBeVisible();
  expect(secondPageAttempts).toBe(2);

  await page.getByRole("tab", { name: "Invoices", exact: true }).click();
  await expect(page.getByText("No invoices yet")).toBeVisible();
  await page.getByRole("tab", { name: "Payments", exact: true }).click();
  await expect(page.getByText("Showing 2 items")).toBeVisible();
  await expect(page.getByText("34.56", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Load more" })).toBeVisible();
  expect(paymentRequests.filter((cursor) => cursor === null).length).toBeGreaterThanOrEqual(2);
});

test("shows merchant notifications and marks one or all read", async ({ page }) => {
  const { notificationQueries, notificationActions } = await mockMerchantApi(page);
  await signIn(page);

  const tab = page.getByRole("tab", { name: "Notifications", exact: true });
  await expectTouchTarget(tab, "Notifications tab");
  await tab.click();
  await expect(page.getByRole("heading", { name: "Notifications", exact: true })).toBeVisible();
  await expect(page.getByRole("list", { name: "Notification inbox" })).toBeVisible();
  await expect(page.getByText("2 unread")).toBeVisible();
  await expect(page.getByText("Showing 3 notifications")).toBeVisible();
  await expect(page.getByText("Payment settled", { exact: true })).toBeVisible();
  await expect(page.getByText("refund.requested", { exact: true })).toBeVisible();
  await expect(page.getByText(/Related:/).first()).toContainText("Payment pay_playwright");
  await expectNoHorizontalOverflow(page, "merchant notifications");

  await page.getByRole("button", { name: "Mark read", exact: true }).first().click();
  await expect(page.getByText("1 unread")).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark read", exact: true })).toHaveCount(1);

  await page.getByRole("button", { name: "Mark all read", exact: true }).click();
  await expect(page.getByText("0 unread")).toBeVisible();
  await expect(page.getByText("Marked 1 notification as read.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark all read", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Mark read", exact: true })).toHaveCount(0);

  expect(notificationQueries.length).toBeGreaterThanOrEqual(3);
  expect(
    notificationQueries.every((query) => query.includes(`merchantId=${MERCHANT_ID}`)),
  ).toBe(true);
  expect(notificationActions).toContain("POST /v1/notifications/n_merchant_1/read");
  expect(notificationActions).toContain("POST /v1/notifications/read-all");
});
