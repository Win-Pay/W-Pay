import { describe, expect, it } from "vitest";
import { MERCHANT_TABS, type Tab } from "./tabs";

describe("MERCHANT_TABS", () => {
  it("lists every dashboard tab once with overview first and developers last", () => {
    const tabs: readonly Tab[] = MERCHANT_TABS;
    expect(tabs).toEqual([
      "overview",
      "payments",
      "invoices",
      "links",
      "refunds",
      "settlements",
      "subscriptions",
      "notifications",
      "developers",
    ]);
    expect(new Set(tabs).size).toBe(tabs.length);
  });
});
