import { describe, expect, it, vi } from "vitest";
import { BadRequestException } from "@nestjs/common";
import { AnalyticsOverviewQuerySchema, AnalyticsService, PlatformService, resolveAnalyticsRange } from "./platform";
import type { AuthUser } from "../common";
import type { PrismaService } from "../prisma.service";
import type { SorobanService } from "../soroban.service";
import type { AuditService } from "../audit.service";

const XLM = "native";
const USDC = `C${"A".repeat(55)}`;
const ADMIN: AuthUser = {
  id: "u_admin",
  email: "admin@example.com",
  role: "ADMIN",
  stellarAddress: null,
  scopedMerchantId: null,
  viaApiKey: false,
};

type SqlLike = { strings?: readonly string[]; sql?: string; values?: unknown[] };
const sqlText = (query: SqlLike) => (query.sql ?? (query.strings ?? []).join("?")).replace(/\s+/g, " ");

/** Aggregate rows as PostgreSQL returns them: counts as integers, sums as strings. */
function analyticsService(
  totals: Array<Record<string, unknown>>,
  daily: Array<Record<string, unknown>> = [],
  pendingRefunds: unknown[] = [],
) {
  const queries: SqlLike[] = [];
  const prisma = {
    merchant: {
      findUnique: vi.fn(async () => ({ id: "m_1", ownerUserId: "u_1", status: "ACTIVE" })),
    },
    $queryRaw: vi.fn(async (query: SqlLike) => {
      queries.push(query);
      return sqlText(query).includes("to_char") ? daily : totals;
    }),
    payment: { findMany: vi.fn(async () => { throw new Error("analytics must not fetch payment rows"); }) },
    refund: { findMany: vi.fn(async () => pendingRefunds) },
  };
  return { service: new AnalyticsService(prisma as unknown as PrismaService), queries, prisma };
}

function treasuryService(
  rows: Array<{
    token: string;
    _sum: { fee: bigint | null; amount: bigint | null; refunded: bigint | null };
    _count: { _all: number };
  }>,
) {
  const prisma = {
    payment: { groupBy: vi.fn(async () => rows) },
  };
  const soroban = { has: vi.fn(() => true) };
  return {
    service: new PlatformService(
      prisma as unknown as PrismaService,
      soroban as unknown as SorobanService,
      { record: vi.fn() } as unknown as AuditService,
    ),
    prisma,
  };
}

describe("resolveAnalyticsRange", () => {
  const now = new Date("2026-12-22T12:00:00Z");

  it("defaults to the last 30 days ending now", () => {
    expect(resolveAnalyticsRange({}, now)).toEqual({ from: new Date("2026-11-22T12:00:00Z"), to: now });
  });

  it("accepts days or an explicit from/to window", () => {
    expect(resolveAnalyticsRange({ days: 7 }, now).from).toEqual(new Date("2026-12-15T12:00:00Z"));
    expect(resolveAnalyticsRange({ from: "2026-12-01", to: "2026-12-02" }, now)).toEqual({
      from: new Date("2026-12-01T00:00:00Z"),
      to: new Date("2026-12-02T00:00:00Z"),
    });
    expect(resolveAnalyticsRange({ from: "2026-01-01" }, now).to).toEqual(now);
  });

  it("allows exactly 366 days and rejects inverted, empty, oversized or mixed ranges", () => {
    expect(() => resolveAnalyticsRange({ from: "2025-01-01", to: "2026-01-02" }, now)).not.toThrow();
    for (const bad of [
      { from: "2026-12-02", to: "2026-12-01" },
      { from: "2026-12-01", to: "2026-12-01" },
      { from: "2025-01-01", to: "2026-01-03" },
      { days: 7, from: "2026-12-01" },
      { from: "not-a-date" },
    ]) {
      expect(() => resolveAnalyticsRange(bad, now)).toThrow(BadRequestException);
    }
  });

  it("validates the query parameters", () => {
    const ok = AnalyticsOverviewQuerySchema.safeParse({ merchantId: "m_1", days: "90" });
    expect(ok.success && ok.data.days).toBe(90);
    for (const bad of [{ merchantId: "m_1", days: "0" }, { merchantId: "m_1", days: "367" }, { merchantId: "m_1", from: "yesterday" }, { merchantId: "m_1", days: "7", to: "2026-12-01" }, { merchantId: "m_1", limit: "10" }]) {
      expect(AnalyticsOverviewQuerySchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("AnalyticsService.overview", () => {
  it("aggregates in SQL over the whole window, without a row cap", async () => {
    const { service, queries, prisma } = analyticsService([]);
    await service.overview(ADMIN, "m_1", { from: "2026-12-01", to: "2026-12-08" });

    expect(prisma.payment.findMany).not.toHaveBeenCalled();
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      const text = sqlText(query);
      expect(text).toMatch(/GROUP BY "token"/);
      expect(text).not.toMatch(/LIMIT|take/i);
      expect(text).toMatch(/"createdAt" >= \? AND "createdAt" < \?/);
      expect(query.values).toEqual(expect.arrayContaining(["m_1", new Date("2026-12-01T00:00:00Z"), new Date("2026-12-08T00:00:00Z")]));
    }
  });

  it("reports financial totals and daily series separately per token", async () => {
    const { service } = analyticsService(
      [
        { token: XLM, paymentCount: 2, settledCount: 1, refundCount: 0, grossVolume: "1000", feesPaid: "25", refundedVolume: "0" },
        { token: USDC, paymentCount: 2, settledCount: 1, refundCount: 1, grossVolume: "5000", feesPaid: "125", refundedVolume: "500" },
      ],
      [
        { token: USDC, date: "2026-12-01", volume: "5000", count: 1 },
        { token: XLM, date: "2026-12-01", volume: "1000", count: 1 },
      ],
      [{ payment: { token: USDC } }, { payment: { token: USDC } }],
    );

    const overview = await service.overview(ADMIN, "m_1", { from: "2026-11-25", to: "2026-12-25" });

    expect(overview.range).toEqual({ from: "2026-11-25T00:00:00.000Z", to: "2026-12-25T00:00:00.000Z" });
    expect(overview.byToken).toEqual([
      {
        token: USDC,
        grossVolume: "5000",
        feesPaid: "125",
        refundedVolume: "500",
        paymentCount: 2,
        settledCount: 1,
        refundCount: 1,
        pendingRefunds: 2,
        averagePayment: "5000",
        daily: [{ date: "2026-12-01", volume: "5000", count: 1 }],
      },
      {
        token: XLM,
        grossVolume: "1000",
        feesPaid: "25",
        refundedVolume: "0",
        paymentCount: 2,
        settledCount: 1,
        refundCount: 0,
        pendingRefunds: 0,
        averagePayment: "1000",
        daily: [{ date: "2026-12-01", volume: "1000", count: 1 }],
      },
    ]);
    expect(overview.pendingRefunds).toBe(2);
    expect("grossVolume" in overview).toBe(false);
  });

  it("keeps amounts beyond 2^64 exact and rounds the average down", async () => {
    const huge = "340282366920938463463374607431768211455";
    const { service } = analyticsService([
      { token: XLM, paymentCount: 7000, settledCount: 6000, refundCount: 0, grossVolume: huge, feesPaid: "1", refundedVolume: "0" },
    ]);
    const [entry] = (await service.overview(ADMIN, "m_1")).byToken;
    expect(entry.grossVolume).toBe(huge);
    expect(entry.paymentCount).toBe(7000);
    expect(entry.averagePayment).toBe((BigInt(huge) / 6000n).toString());
  });

  it("keeps pending-refund-only tokens isolated with zero aggregates", async () => {
    const { service } = analyticsService([], [], [{ payment: { token: USDC } }]);
    const overview = await service.overview(ADMIN, "m_1");
    expect(overview.byToken).toEqual([
      {
        token: USDC,
        grossVolume: "0",
        feesPaid: "0",
        refundedVolume: "0",
        paymentCount: 0,
        settledCount: 0,
        refundCount: 0,
        pendingRefunds: 1,
        averagePayment: "0",
        daily: [],
      },
    ]);
  });

  it("returns an empty per-token list for an empty range", async () => {
    const { service } = analyticsService([]);
    const overview = await service.overview(ADMIN, "m_1", { days: 7 });
    expect(overview.byToken).toEqual([]);
    expect(overview.pendingRefunds).toBe(0);
  });

  it("rejects an invalid range before querying", async () => {
    const { service, queries } = analyticsService([]);
    await expect(service.overview(ADMIN, "m_1", { from: "2026-12-02", to: "2026-12-01" })).rejects.toThrow(BadRequestException);
    expect(queries).toHaveLength(0);
  });

  it("keeps merchant scoping: a user without access is refused", async () => {
    const { service, queries } = analyticsService([]);
    const outsider: AuthUser = { ...ADMIN, id: "u_other", role: "USER" };
    await expect(service.overview(outsider, "m_1")).rejects.toThrow();
    expect(queries).toHaveLength(0);
  });
});

describe("PlatformService.treasuryOverview", () => {
  it("groups revenue by token instead of summing mixed assets", async () => {
    const { service, prisma } = treasuryService([
      { token: USDC, _sum: { fee: 125n, amount: 5000n, refunded: 500n }, _count: { _all: 2 } },
      { token: XLM, _sum: { fee: 25n, amount: 1000n, refunded: 0n }, _count: { _all: 1 } },
    ]);
    const overview = await service.treasuryOverview(ADMIN);
    expect(overview).toEqual({
      vaultConfigured: true,
      byToken: [
        {
          token: USDC,
          feeRevenue: "125",
          grossVolume: "5000",
          refundedVolume: "500",
          paymentCount: 2,
        },
        {
          token: XLM,
          feeRevenue: "25",
          grossVolume: "1000",
          refundedVolume: "0",
          paymentCount: 1,
        },
      ],
    });
    expect(prisma.payment.groupBy).toHaveBeenCalledWith({
      by: ["token"],
      where: { status: { in: ["SETTLED", "PARTIALLY_REFUNDED", "REFUNDED"] } },
      _sum: { fee: true, amount: true, refunded: true },
      _count: { _all: true },
    });
  });

  it("returns no token entries for a merchant without settled payments", async () => {
    const { service } = treasuryService([]);
    await expect(service.treasuryOverview(ADMIN)).resolves.toEqual({
      vaultConfigured: true,
      byToken: [],
    });
  });
});
