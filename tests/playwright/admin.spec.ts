import { expect, test, type Page } from "@playwright/test";
import {
  expectAccessibleTableRegions,
  expectNoHorizontalOverflow,
  expectTouchTarget,
} from "./helpers";

const API = "http://localhost:4100";
const WALLET = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const NOW = new Date().toISOString();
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
const MERCHANT = {
  id: "mer_admin",
  name: "Indexed Store",
  ownerAddress: WALLET,
  settlementAddress: WALLET,
  status: "ACTIVE",
  feeBps: 250,
  registryId: "7",
  createdAt: NOW,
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
  indexer: { status: "up", lagSeconds: 4, checkpoints: 1, unresolvedFailures: 2 },
  contracts: { paymentRouter: true, refundManager: true },
};
const AUDIT = {
  id: "audit_1",
  actorId: "usr_admin",
  actorAddress: WALLET,
  action: "merchant.approved",
  entity: "Merchant",
  entityId: "mer_admin",
  metadata: { registryId: "7", feeBps: 250 },
  ip: "127.0.0.1",
  createdAt: NOW,
};
const TREASURY = {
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
};
const SETTLEMENT = {
  id: "settlement_admin_1",
  token: "native",
  periodStart: NOW,
  periodEnd: new Date(Date.now() + 86_400_000).toISOString(),
  status: "OPEN",
  total: "25000000",
  txHash: null,
};
const CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

async function mockAdmin(
  page: Page,
  role: "ADMIN" | "OPERATOR" | "USER" = "OPERATOR",
): Promise<{ notificationQueries: string[]; notificationActions: string[] }> {
  const notificationQueries: string[] = [];
  const notificationActions: string[] = [];
  const notifications = [
    {
      id: "n_admin_1",
      merchantId: MERCHANT.id,
      type: "merchant.suspended",
      title: "Merchant suspended",
      body: "Indexed Store is now suspended.",
      readAt: null as string | null,
      entityType: "Merchant",
      entityId: MERCHANT.id,
      metadata: { merchantId: MERCHANT.id, status: "SUSPENDED" },
      createdAt: NOW,
    },
    {
      id: "n_admin_2",
      merchantId: null as string | null,
      type: "settlement.delayed",
      title: "Settlement batch delayed",
      body: "Batch win_1 has not executed.",
      readAt: NOW as string | null,
      entityType: "SettlementWindow",
      entityId: "win_1",
      metadata: { windowId: "win_1" },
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
    if (path === "/v1/auth/login") {
      return json(201, { ...SESSION, user: { ...SESSION.user, role } });
    }
    if (path === "/v1/auth/logout") return json(200, { revoked: true });
    if (path === "/v1/health") return json(200, HEALTH);
    if (path === "/v1/notifications" && method === "GET") {
      notificationQueries.push(url.search);
      return json(200, { items: notifications, nextCursor: null });
    }
    if (path === "/v1/notifications/read-all" && method === "POST") {
      notificationActions.push(`POST ${path}${url.search}`);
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
    if (path === "/v1/admin/merchants") return json(200, { items: [MERCHANT], nextCursor: null });
    if (path === "/v1/admin/audit-logs") return json(200, { items: [AUDIT], nextCursor: null });
    if (path === "/v1/admin/indexer/status") {
      return json(200, {
        unresolvedFailures: 2,
        checkpoints: [{ contractId: CONTRACT, lastLedger: 5698164, updatedAt: NOW }],
        recent: [],
      });
    }
    if (path === "/v1/admin/indexer/failures") {
      return json(200, {
        items: [
          {
            id: "fail_1",
            contractId: CONTRACT,
            eventIndex: 0,
            txHash: "b".repeat(64),
            ledger: 5698165,
            kind: "payment",
            reason: "projection could not match a unique local record",
            attempts: 1,
            createdAt: NOW,
          },
        ],
      });
    }
    if (path === "/v1/treasury/overview") return json(200, TREASURY);
    if (path === "/v1/settlements") return json(200, { items: [SETTLEMENT], nextCursor: null });
    return json(404, { code: "NOT_FOUND", message: "not mocked" });
  });
  return { notificationQueries, notificationActions };
}

async function signIn(page: Page, role: "ADMIN" | "OPERATOR" | "USER" = "OPERATOR"): Promise<void> {
  await page.goto("/");
  await expectNoHorizontalOverflow(page, "admin login");
  await expectTouchTarget(page.getByLabel("Email"), "Email input");
  await expectTouchTarget(page.getByLabel("Password"), "Password input");
  await expectTouchTarget(page.getByRole("button", { name: "Sign in", exact: true }), "Sign in button");
  await expectTouchTarget(
    page.getByRole("button", { name: "Sign in with admin wallet" }),
    "Admin wallet sign in button",
  );
  await page
    .getByLabel("Email")
    .fill(role === "USER" ? "user@wpay.test" : role === "ADMIN" ? "admin@wpay.test" : "operator@wpay.test");
  await page.getByLabel("Password").fill("correct-horse-battery");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

test("signs in, shows health and exposes indexer failures to the operator", async ({ page }) => {
  await mockAdmin(page);
  await signIn(page);
  await expect(page.getByText("Platform administration")).toBeVisible();
  await expect(page.getByText("Indexed Store")).toBeVisible();
  await expect(page.getByText("ok", { exact: true })).toBeVisible();
  await expect(page.locator(".wp-nav .wp-badge")).toHaveText("OPERATOR");
  await expect(page.getByRole("button", { name: "Pause all" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Unpause" })).toBeDisabled();
  await expect(page.getByText(/Pause all and Unpause are restricted to ADMIN accounts/i)).toBeVisible();
  await expectNoHorizontalOverflow(page, "admin merchants");
  await expectAccessibleTableRegions(page);
  await expectTouchTarget(page.getByRole("button", { name: "Pause all" }), "Pause all button");
  await expectTouchTarget(page.getByRole("button", { name: "Unpause" }), "Unpause button");
  await expectTouchTarget(page.getByRole("button", { name: "Sign out" }), "Sign out button");

  const indexerTab = page.getByRole("tab", { name: "Indexer", exact: true });
  await expectTouchTarget(indexerTab, "Indexer tab");
  await indexerTab.click();
  await expect(page.getByText("Unresolved failures")).toBeVisible();
  await expect(page.getByText("5698164")).toBeVisible();
  await expect(page.getByText(/could not match a unique local record/)).toBeVisible();
  await expectNoHorizontalOverflow(page, "admin indexer");
  await expectAccessibleTableRegions(page);
  await expectTouchTarget(
    page.getByRole("button", { name: "Mark resolved" }),
    "Mark resolved button",
  );
});

test("refuses a wallet account without operator role", async ({ page }) => {
  await mockAdmin(page, "USER");
  await signIn(page, "USER");
  await expect(page.getByText(/does not have operator access/i)).toBeVisible();
  await expect(page.getByText("Platform administration")).toHaveCount(0);
  await expectNoHorizontalOverflow(page, "admin refused login");
});

test("navigates every operator section and keeps forms usable on a narrow viewport", async ({ page }) => {
  await mockAdmin(page);
  await signIn(page);

  for (const section of ["Audit", "Indexer", "Treasury", "Settlements", "Merchants"]) {
    const tab = page.getByRole("tab", { name: section, exact: true });
    await expectTouchTarget(tab, `${section} tab`);
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expectNoHorizontalOverflow(page, `admin ${section} section`);
  }

  await page.getByRole("tab", { name: "Audit", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Audit log" })).toBeVisible();
  await expect(page.getByText("merchant.approved")).toBeVisible();
  await expectTouchTarget(page.getByPlaceholder("Filter by action"), "Audit filter input");
  await expectTouchTarget(
    page.getByRole("button", { name: "Refresh", exact: true }).first(),
    "Audit refresh button",
  );
  await expectNoHorizontalOverflow(page, "admin audit");
  await expectAccessibleTableRegions(page);

  await page.getByRole("tab", { name: "Indexer", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Indexer status" })).toBeVisible();
  await expectTouchTarget(
    page.getByRole("button", { name: "Refresh", exact: true }).first(),
    "Indexer refresh button",
  );
  await expectNoHorizontalOverflow(page, "admin indexer");
  await expectAccessibleTableRegions(page);

  await page.getByRole("tab", { name: "Treasury", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Withdraw fees" })).toBeVisible();
  await expectTouchTarget(page.getByLabel("Asset contract"), "Treasury asset input");
  await expectTouchTarget(page.getByLabel("Destination"), "Treasury destination input");
  await expectTouchTarget(page.getByLabel("Amount (stroops)"), "Treasury amount input");
  await expectTouchTarget(
    page.getByRole("button", { name: "Build withdrawal transaction" }),
    "Build withdrawal transaction button",
  );
  await expect(page.getByLabel("Asset contract")).toBeDisabled();
  await expect(page.getByLabel("Destination")).toBeDisabled();
  await expect(page.getByLabel("Amount (stroops)")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Build withdrawal transaction" })).toBeDisabled();
  await expect(page.getByText(/Treasury withdrawals is restricted to ADMIN accounts/i)).toBeVisible();
  await expectNoHorizontalOverflow(page, "admin treasury");

  await page.getByRole("tab", { name: "Settlements", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Open settlement batch" })).toBeVisible();
  await expectTouchTarget(page.getByLabel("Period start"), "Settlement period start input");
  await expectTouchTarget(page.getByLabel("Period end"), "Settlement period end input");
  await expectTouchTarget(page.getByLabel("Entries"), "Settlement entries textarea");
  await expectTouchTarget(page.getByRole("button", { name: "Create batch" }), "Create batch button");
  await expect(page.getByLabel("Period start")).toBeEnabled();
  await expect(page.getByRole("button", { name: "Create batch" })).toBeEnabled();
  await expect(page.getByText(/Settlement cancellation is restricted to ADMIN accounts/i)).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel", exact: true }).first()).toBeDisabled();
  await expectNoHorizontalOverflow(page, "admin settlements");
  await expectAccessibleTableRegions(page);
});

test("ADMIN sees ADMIN badge and can use emergency, withdrawal and cancellation controls", async ({
  page,
}) => {
  await mockAdmin(page, "ADMIN");
  await signIn(page, "ADMIN");
  await expect(page.getByText("Platform administration")).toBeVisible();
  await expect(page.locator(".wp-nav .wp-badge")).toHaveText("ADMIN");
  await expect(page.getByRole("button", { name: "Pause all" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Unpause" })).toBeEnabled();
  await expect(page.getByText(/Pause all and Unpause are restricted to ADMIN accounts/i)).toHaveCount(0);

  await page.getByRole("tab", { name: "Treasury", exact: true }).click();
  await expect(page.getByLabel("Asset contract")).toBeEnabled();
  await expect(page.getByLabel("Destination")).toBeEnabled();
  await expect(page.getByLabel("Amount (stroops)")).toBeEnabled();
  await expect(page.getByText(/Treasury withdrawals is restricted to ADMIN accounts/i)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Build withdrawal transaction" })).toBeEnabled();

  await page.getByRole("tab", { name: "Settlements", exact: true }).click();
  await expect(page.getByText(/Settlement cancellation is restricted to ADMIN accounts/i)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel", exact: true }).first()).toBeEnabled();
});

test("shows the staff notification inbox and marks notifications read", async ({ page }) => {
  const { notificationQueries, notificationActions } = await mockAdmin(page);
  await signIn(page);

  const tab = page.getByRole("tab", { name: "Notifications", exact: true });
  await expectTouchTarget(tab, "Notifications tab");
  await tab.click();
  await expect(page.getByRole("heading", { name: "Notifications", exact: true })).toBeVisible();
  await expect(page.getByRole("list", { name: "Notification inbox" })).toBeVisible();
  await expect(page.getByText("1 unread")).toBeVisible();
  await expect(page.getByText("Showing 2 notifications")).toBeVisible();
  await expect(page.getByText("Merchant suspended", { exact: true })).toBeVisible();
  await expect(page.getByText(/Related:/).first()).toContainText("Merchant mer_admin");
  await expectNoHorizontalOverflow(page, "admin notifications");

  await page.getByRole("button", { name: "Mark read", exact: true }).click();
  await expect(page.getByText("0 unread")).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark all read", exact: true })).toBeDisabled();
  expect(notificationQueries.length).toBeGreaterThanOrEqual(2);
  expect(notificationActions).toContain("POST /v1/notifications/n_admin_1/read");
});

test("marks every visible staff notification read in one request", async ({ page }) => {
  const { notificationActions } = await mockAdmin(page);
  await signIn(page);
  await page.getByRole("tab", { name: "Notifications", exact: true }).click();
  await expect(page.getByText("1 unread")).toBeVisible();

  await page.getByRole("button", { name: "Mark all read", exact: true }).click();
  await expect(page.getByText("0 unread")).toBeVisible();
  await expect(page.getByText("Marked 1 notification as read.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark all read", exact: true })).toBeDisabled();
  expect(notificationActions).toContain("POST /v1/notifications/read-all");
});
