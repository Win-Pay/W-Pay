import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { timingSafeEqual } from "node:crypto";
import type { Response } from "express";
import { z } from "zod";
import {
  AuditLogListQuerySchema,
  CreateApiKeySchema,
  DEFAULT_API_KEY_SCOPES,
  MerchantListQuerySchema,
  NotificationListQuerySchema,
  ResourceIdSchema,
  I128_MAX,
  SettlementBatchSchema,
  SettlementListQuerySchema,
  SettlementLinkInputSchema,
  SETTLEMENT_MAX_ENTRIES,
  SETTLEMENT_MAX_PERIOD_SECS,
  TreasuryWithdrawSchema,
  type CreateApiKeyInput,
  type SettlementBatchInput,
  type SettlementLinkInput,
  type TreasuryWithdrawInput,
  type TransactionIntent,
  type UserRole,
} from "@wpay/types";
import { clampPageSize, resolveRpcUrls, rpcResilienceFromEnv } from "@wpay/config";
import { encodeCursor } from "@wpay/shared";
import { Prisma, serializeBigInts } from "@wpay/database";
import type { ContractName } from "@wpay/config";
import { Indexer } from "@wpay/indexer/indexer";
import { PrismaService } from "../prisma.service";
import { SorobanService } from "../soroban.service";
import {
  readSettlementWindow,
  SettlementExecutionError,
  SettlementWindowNotFoundError,
  type OnChainWindow,
} from "../settlement-executor";
import { AuditService } from "../audit.service";
import { probeRedis } from "../rate-limit.store";
import { formatHttpMetrics } from "../http-metrics";
import { settlementMetrics } from "../metrics";
import { APP_CONFIG, type AppConfig } from "../config";
import {
  CurrentUser,
  Public,
  Roles,
  ZodPipe,
  generateApiKey,
  pageCursor,
  requireStellarAddress,
  requireMerchantAccess,
  type AuthUser,
} from "../common";
import { Inject } from "@nestjs/common";
import { ApiRoute } from "../openapi";
import { runIdempotent } from "../idempotency";

/* ------------------------------------------------------------------ */
/* Health + metrics                                                    */
/* ------------------------------------------------------------------ */

/**
 * Build version reported by /health. Injected at build or startup (APP_VERSION,
 * then GIT_SHA), falling back to the package version npm/pnpm sets.
 */
function buildVersion(): string {
  return process.env.APP_VERSION || process.env.GIT_SHA || process.env.npm_package_version || "unknown";
}

/**
 * Metrics expose business counters, so they are gated. With METRICS_TOKEN set a
 * matching bearer token is required. Without it they stay open outside
 * production, and in production only when METRICS_PUBLIC=1 opts in.
 */
function metricsAllowed(authorization: string | undefined): boolean {
  const token = process.env.METRICS_TOKEN;
  if (token) {
    const given = Buffer.from(authorization?.replace(/^Bearer\s+/i, "") ?? "");
    const expected = Buffer.from(token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }
  return process.env.NODE_ENV !== "production" || process.env.METRICS_PUBLIC === "1";
}

@ApiTags("health")
@Controller("health")
export class HealthController {
  private readonly startedAt = Date.now();

  constructor(
    private readonly prisma: PrismaService,
    private readonly soroban: SorobanService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @ApiRoute({"summary":"Liveness and dependency health","description":"Reports database, Soroban RPC, Redis, indexer lag and configured contracts. Never requires authentication.","public":true,"status":200,"response":"HealthResponse","errors":[500]})
  @Public()
  @Get()
  async health() {
    let database: "up" | "down" = "up";
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      database = "down";
    }
    const contracts: Record<string, boolean> = {};
    for (const name of Object.keys(this.config.contracts)) {
      contracts[name] = this.soroban.has(name as Parameters<SorobanService["has"]>[0]);
    }
    const [soroban, redis, indexer] = await Promise.all([
      this.soroban.rpcHealth(),
      this.redisHealth(),
      this.indexerHealth(),
    ]);
    return {
      status:
        database === "up" && soroban !== "down" && redis !== "down" ? "ok" : "degraded",
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
      version: buildVersion(),
      database,
      soroban,
      redis,
      indexer,
      network: this.config.network?.name ?? null,
      networkPassphrase: this.config.network?.networkPassphrase ?? null,
      contracts,
    };
  }

  @ApiRoute({"summary":"Readiness probe","description":"Returns 200 when PostgreSQL, Soroban RPC and Redis are usable, otherwise 503 with the same body shape.","public":true,"status":200,"response":"ReadyResponse","extraResponses":[{"status":503,"description":"One or more required dependencies are unavailable","schema":"ReadyResponse"}],"errors":[500]})
  @Public()
  @Get("ready")
  async ready(@Res({ passthrough: true }) response: Response) {
    let database = true;
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      database = false;
    }
    const [soroban, redis, indexer] = await Promise.all([
      this.soroban.rpcHealth(),
      this.redisHealth(),
      this.indexerHealth(),
    ]);
    const ready = database && soroban !== "down" && redis !== "down";
    response.status(ready ? 200 : 503);
    return {
      ready,
      database: database ? "up" : "down",
      soroban,
      redis,
      indexer,
    };
  }

  private async redisHealth(): Promise<"up" | "down" | "not_configured"> {
    const url = this.config.env.REDIS_URL;
    if (!url) return "not_configured";
    return probeRedis(url);
  }

  /**
   * Visibility only: a healthy API can serve traffic while the indexer catches
   * up, so indexer lag never fails readiness. Thirty minutes is well past the
   * normal poll interval and flags a stalled worker. Never throws when the
   * database is unreachable so /health and /health/ready stay structured (#127).
   */
  private async indexerHealth(): Promise<{
    status: "up" | "stale" | "not_started" | "unavailable";
    lagSeconds: number | null;
    checkpoints: number | null;
    unresolvedFailures: number | null;
    unresolvedGaps: number | null;
  }> {
    try {
      const [latest, checkpoints, unresolvedFailures, unresolvedGaps] = await Promise.all([
        this.prisma.indexerCheckpoint.findFirst({
          orderBy: { updatedAt: "desc" },
          select: { updatedAt: true },
        }),
        this.prisma.indexerCheckpoint.count(),
        this.prisma.indexerFailure.count({ where: { resolvedAt: null } }),
        typeof (this.prisma as unknown as { indexerGap?: { count: Function } }).indexerGap?.count ===
        "function"
          ? this.prisma.indexerGap.count({ where: { resolvedAt: null } })
          : Promise.resolve(0),
      ]);
      if (!latest) {
        return {
          status: "not_started",
          lagSeconds: null,
          checkpoints,
          unresolvedFailures,
          unresolvedGaps,
        };
      }
      const lagSeconds = Math.max(0, Math.floor((Date.now() - latest.updatedAt.getTime()) / 1000));
      return {
        status: lagSeconds > 1_800 ? "stale" : "up",
        lagSeconds,
        checkpoints,
        unresolvedFailures,
        unresolvedGaps,
      };
    } catch {
      return {
        status: "unavailable",
        lagSeconds: null,
        checkpoints: null,
        unresolvedFailures: null,
        unresolvedGaps: null,
      };
    }
  }

  /** Minimal Prometheus exposition; the full stack scrapes this endpoint. */
  @ApiRoute({"summary":"Prometheus metrics exposition","description":"Plain-text Prometheus metrics for the API, database and indexer.","public":true,"status":200,"response":{"type":"string"},"responseDescription":"Prometheus text exposition format","errors":[403]})
  @Public()
  @Get("/metrics")
  async metrics(
    @Res() response: Response,
    @Headers("authorization") authorization?: string,
  ): Promise<void> {
    if (!metricsAllowed(authorization)) {
      throw new ForbiddenException("metrics are restricted");
    }
    let databaseUp = 1;
    let payments = 0;
    let invoices = 0;
    let refunds = 0;
    let merchants = 0;
    let settlement = "";
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      [payments, invoices, refunds, merchants] = await Promise.all([
        this.prisma.payment.count(),
        this.prisma.invoice.count(),
        this.prisma.refund.count(),
        this.prisma.merchant.count(),
      ]);
      settlement = await settlementMetrics(this.prisma, this.config);
    } catch {
      databaseUp = 0;
    }
    const indexer = await this.indexerHealth();
    const indexerUp = indexer.status === "up" || indexer.status === "not_started" ? 1 : 0;
    const lines = [
      "# HELP wpay_database_up Whether PostgreSQL is reachable (1 = up, 0 = down)",
      "# TYPE wpay_database_up gauge",
      `wpay_database_up ${databaseUp}`,
      "# HELP wpay_indexer_up Whether the indexer status is healthy (1 = up/not_started, 0 = stale/unavailable)",
      "# TYPE wpay_indexer_up gauge",
      `wpay_indexer_up ${indexerUp}`,
      "# HELP wpay_indexer_unresolved_gaps Unresolved Soroban RPC retention history gaps",
      "# TYPE wpay_indexer_unresolved_gaps gauge",
      `wpay_indexer_unresolved_gaps ${indexer.unresolvedGaps ?? 0}`,
      "# HELP wpay_payments_total Payments recorded",
      "# TYPE wpay_payments_total gauge",
      `wpay_payments_total ${payments}`,
      "# HELP wpay_invoices_total Invoices recorded",
      "# TYPE wpay_invoices_total gauge",
      `wpay_invoices_total ${invoices}`,
      "# HELP wpay_refunds_total Refunds recorded",
      "# TYPE wpay_refunds_total gauge",
      `wpay_refunds_total ${refunds}`,
      "# HELP wpay_merchants_total Merchants recorded",
      "# TYPE wpay_merchants_total gauge",
      `wpay_merchants_total ${merchants}`,
      "# HELP wpay_contracts_configured Contracts with a configured id",
      "# TYPE wpay_contracts_configured gauge",
      `wpay_contracts_configured ${Object.keys(this.config.contracts).length}`,
    ];
    response.setHeader("content-type", "text/plain; version=0.0.4");
    const base = `${lines.join("\n")}\n`;
    response.send(`${base}${settlement}${settlement && !settlement.endsWith("\n") ? "\n" : ""}${formatHttpMetrics()}`);
  }
}

/* ------------------------------------------------------------------ */
/* Analytics                                                           */
/* ------------------------------------------------------------------ */

/** Default analytics window when neither `from`/`to` nor `days` is given. */
export const ANALYTICS_DEFAULT_DAYS = 30;
/** Longest window one analytics request may cover. */
export const ANALYTICS_MAX_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

const IsoInstantSchema = z
  .string()
  .trim()
  .refine((v) => /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/.test(v) && !Number.isNaN(Date.parse(v)), {
    message: "must be an ISO 8601 date or date-time",
  });

export const AnalyticsOverviewQuerySchema = z
  .object({
    merchantId: ResourceIdSchema,
    from: IsoInstantSchema.optional(),
    to: IsoInstantSchema.optional(),
    days: z.coerce.number().int().min(1).max(ANALYTICS_MAX_DAYS).optional(),
  })
  .strict()
  .refine((q) => q.days === undefined || (q.from === undefined && q.to === undefined), {
    message: "use either days or from/to, not both",
  });

export type AnalyticsOverviewQuery = z.infer<typeof AnalyticsOverviewQuerySchema>;

export interface AnalyticsRange {
  /** Inclusive start of the window. */
  from: Date;
  /** Exclusive end of the window. */
  to: Date;
}

/**
 * Resolves the analytics window. `from` is inclusive and `to` exclusive; a bare
 * date (YYYY-MM-DD) means midnight UTC. Defaults to the last 30 days ending now.
 * Inverted, empty or longer-than-366-day windows are rejected with 400.
 */
export function resolveAnalyticsRange(
  query: { from?: string; to?: string; days?: number } = {},
  now: Date = new Date(),
): AnalyticsRange {
  if (query.days !== undefined && (query.from !== undefined || query.to !== undefined)) {
    throw new BadRequestException("use either days or from/to, not both");
  }
  const to = query.to !== undefined ? new Date(query.to) : now;
  const from =
    query.from !== undefined
      ? new Date(query.from)
      : new Date(to.getTime() - (query.days ?? ANALYTICS_DEFAULT_DAYS) * DAY_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new BadRequestException("from and to must be ISO 8601 dates");
  }
  if (from.getTime() >= to.getTime()) {
    throw new BadRequestException("from must be earlier than to");
  }
  if (to.getTime() - from.getTime() > ANALYTICS_MAX_DAYS * DAY_MS) {
    throw new BadRequestException(`analytics range must not exceed ${ANALYTICS_MAX_DAYS} days`);
  }
  return { from, to };
}

type TokenTotalsRow = {
  token: string;
  paymentCount: number;
  settledCount: number;
  refundCount: number;
  grossVolume: string;
  feesPaid: string;
  refundedVolume: string;
};
type DailyRow = { token: string; date: string; volume: string; count: number };

@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Per-token analytics for one merchant over a date range, aggregated in
   * PostgreSQL over every matching payment (no row cap). Amounts are summed as
   * NUMERIC and returned as strings, so they keep full precision. A payment is
   * "settled" when its status is anything but PENDING or FAILED, which includes
   * REFUNDED and PARTIALLY_REFUNDED; daily buckets are UTC calendar days.
   */
  async overview(user: AuthUser, merchantId: string, query: { from?: string; to?: string; days?: number } = {}) {
    const merchant = await this.prisma.merchant.findUnique({ where: { id: merchantId } });
    if (!merchant) throw new NotFoundException("merchant not found");
    requireMerchantAccess(user, merchant);

    const { from, to } = resolveAnalyticsRange(query);
    const scope = Prisma.sql`"merchantId" = ${merchantId} AND "createdAt" >= ${from} AND "createdAt" < ${to}`;
    const settled = Prisma.sql`"status" NOT IN ('PENDING', 'FAILED')`;

    const [totals, daily, pendingRefunds] = await Promise.all([
      this.prisma.$queryRaw<TokenTotalsRow[]>(Prisma.sql`
        SELECT "token",
               COUNT(*)::int AS "paymentCount",
               (COUNT(*) FILTER (WHERE ${settled}))::int AS "settledCount",
               (COUNT(*) FILTER (WHERE ${settled} AND "refunded" > 0))::int AS "refundCount",
               COALESCE(SUM("amount"::numeric) FILTER (WHERE ${settled}), 0)::text AS "grossVolume",
               COALESCE(SUM("fee"::numeric) FILTER (WHERE ${settled}), 0)::text AS "feesPaid",
               COALESCE(SUM("refunded"::numeric) FILTER (WHERE ${settled}), 0)::text AS "refundedVolume"
          FROM "Payment"
         WHERE ${scope}
         GROUP BY "token"`),
      this.prisma.$queryRaw<DailyRow[]>(Prisma.sql`
        SELECT "token",
               to_char("createdAt", 'YYYY-MM-DD') AS "date",
               SUM("amount"::numeric)::text AS "volume",
               COUNT(*)::int AS "count"
          FROM "Payment"
         WHERE ${scope} AND ${settled}
         GROUP BY "token", 2
         ORDER BY "token", 2`),
      this.prisma.refund.findMany({
        where: { merchantId, status: "PENDING" },
        select: { payment: { select: { token: true } } },
      }),
    ]);

    const empty = (token: string): TokenTotalsRow => ({
      token,
      paymentCount: 0,
      settledCount: 0,
      refundCount: 0,
      grossVolume: "0",
      feesPaid: "0",
      refundedVolume: "0",
    });
    const byToken = new Map<string, TokenTotalsRow>(totals.map((row) => [row.token, row]));
    const pendingByToken = new Map<string, number>();
    for (const refund of pendingRefunds) {
      const token = refund.payment.token;
      pendingByToken.set(token, (pendingByToken.get(token) ?? 0) + 1);
      if (!byToken.has(token)) byToken.set(token, empty(token));
    }
    const dailyByToken = new Map<string, DailyRow[]>();
    for (const row of daily) dailyByToken.set(row.token, [...(dailyByToken.get(row.token) ?? []), row]);

    return {
      merchantId,
      range: { from: from.toISOString(), to: to.toISOString() },
      pendingRefunds: pendingRefunds.length,
      byToken: [...byToken.values()]
        .sort((a, b) => a.token.localeCompare(b.token))
        .map((row) => ({
          token: row.token,
          grossVolume: String(row.grossVolume),
          feesPaid: String(row.feesPaid),
          refundedVolume: String(row.refundedVolume),
          paymentCount: Number(row.paymentCount),
          settledCount: Number(row.settledCount),
          refundCount: Number(row.refundCount),
          pendingRefunds: pendingByToken.get(row.token) ?? 0,
          averagePayment:
            Number(row.settledCount) > 0
              ? (BigInt(String(row.grossVolume)) / BigInt(row.settledCount)).toString()
              : "0",
          daily: (dailyByToken.get(row.token) ?? [])
            .sort((a, b) => a.date.localeCompare(b.date))
            .map((day) => ({ date: day.date, volume: String(day.volume), count: Number(day.count) })),
        })),
    };
  }
}

@ApiTags("analytics")
@Controller("analytics")
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @ApiRoute({"summary":"Get analytics overview for a date range","query":[{"name":"merchantId","required":true,"description":"Merchant identifier"},{"name":"from","description":"Inclusive start (ISO 8601 date or date-time). Defaults to 30 days before to."},{"name":"to","description":"Exclusive end (ISO 8601 date or date-time). Defaults to now."},{"name":"days","description":"Window length in days ending at now (1-366); not combinable with from/to."}],"status":200,"response":"AnalyticsOverview","errors":[400,404]})
  @Get("overview")
  overview(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(AnalyticsOverviewQuerySchema)) query: AnalyticsOverviewQuery,
  ) {
    const { merchantId, ...range } = query;
    return this.analytics.overview(user, merchantId, range);
  }
}

/* ------------------------------------------------------------------ */
/* Settlements, treasury, api keys, notifications, admin               */
/* ------------------------------------------------------------------ */

@Injectable()
export class PlatformService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly soroban: SorobanService,
    private readonly audit: AuditService,
  ) {}

  async settlements(user: AuthUser, query: { merchantId?: string; limit?: number; cursor?: string }) {
    const limit = clampPageSize(query.limit);
    const rows = await this.prisma.settlementWindow.findMany({
      where: {
        ...(query.merchantId ? { merchantId: query.merchantId } : {}),
        ...(user.role === "ADMIN" || user.role === "OPERATOR"
          ? {}
          : user.viaApiKey
            ? { merchantId: user.scopedMerchantId ?? "__no_merchant_scope__" }
            : { merchant: { ownerUserId: user.id } }),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...pageCursor(query.cursor),
    });
    const items = rows.slice(0, limit).map((row) => ({
      id: row.id,
      token: row.token,
      periodStart: row.periodStart.toISOString(),
      periodEnd: row.periodEnd.toISOString(),
      status: row.status,
      total: row.total.toString(),
      txHash: row.txHash,
    }));
    return {
      items,
      nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1]!.id) : null,
    };
  }

  async createSettlementBatch(
    user: AuthUser,
    input: SettlementBatchInput,
    idempotencyKey?: string,
  ) {
    return runIdempotent(this.prisma, {
      scope: `settlement_batch.create:${user.id}`,
      key: idempotencyKey,
      request: input,
      execute: async () => {
        if (!user.stellarAddress) {
          throw new BadRequestException("an operator wallet address is required to open a settlement window");
        }
        const periodStart = new Date(input.periodStart);
        const periodEnd = new Date(input.periodEnd);
        const periodStartSecs = Math.floor(periodStart.getTime() / 1000);
        const periodEndSecs = Math.floor(periodEnd.getTime() / 1000);
        if (!(periodStartSecs < periodEndSecs)) {
          throw new BadRequestException("periodStart must be before periodEnd");
        }
        if (periodStartSecs > Math.floor(Date.now() / 1000)) {
          throw new BadRequestException("periodStart must not be in the future");
        }
        if (periodEndSecs - periodStartSecs > SETTLEMENT_MAX_PERIOD_SECS) {
          throw new BadRequestException(
            `settlement period must not exceed ${SETTLEMENT_MAX_PERIOD_SECS} seconds`,
          );
        }
        if (input.entries.length === 0 || input.entries.length > SETTLEMENT_MAX_ENTRIES) {
          throw new BadRequestException(
            `a settlement batch needs between 1 and ${SETTLEMENT_MAX_ENTRIES} entries`,
          );
        }
        const payees = new Set<string>();
        let total = 0n;
        const entries: { payee: string; amount: bigint; merchantId: string | null }[] = [];
        for (const entry of input.entries) {
          if (payees.has(entry.payee)) {
            throw new BadRequestException(`duplicate payee ${entry.payee} in settlement batch`);
          }
          payees.add(entry.payee);
          const amount = BigInt(entry.amount);
          if (amount <= 0n) throw new BadRequestException("settlement amounts must be positive");
          if (entry.merchantId) {
            const merchant = await this.prisma.merchant.findUnique({ where: { id: entry.merchantId } });
            if (!merchant) throw new NotFoundException("merchant not found");
            if (merchant.settlementAddress !== entry.payee) {
              throw new BadRequestException("entry payee must match the merchant settlement address");
            }
          }
          total += amount;
          if (total > I128_MAX) {
            throw new BadRequestException("settlement total exceeds i128 range");
          }
          entries.push({ payee: entry.payee, amount, merchantId: entry.merchantId ?? null });
        }

        // Build the intent before inserting any rows. The window is PENDING until
        // the operator submits it and the indexer observes settlement.opened.
        const intent = await this.soroban.openSettlementWindowIntent({
          operator: user.stellarAddress,
          token: input.token,
          periodStart: periodStartSecs,
          periodEnd: periodEndSecs,
        });
        if (!intent) throw new ServiceUnavailableException("unable to build settlement window intent");

        let window;
        try {
          window = await this.prisma.settlementWindow.create({
            data: {
              token: input.token,
              periodStart,
              periodEnd,
              status: "PENDING",
              total,
              entries: { create: entries },
            },
            include: { entries: true },
          });
        } catch (error) {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
            throw new ConflictException("a settlement batch already exists for this token and period");
          }
          throw error;
        }

        await this.audit.record(user, "settlement.batch.create", "SettlementWindow", window.id, {
          token: input.token,
          total: total.toString(),
          entries: entries.length,
        });
        return { window: settlementWindowRecord(window), intent };
      },
    });
  }

  async getSettlementBatch(id: string) {
    const row = await this.prisma.settlementWindow.findUnique({
      where: { id },
      include: { entries: true },
    });
    if (!row) throw new NotFoundException("settlement batch not found");
    return settlementWindowRecord(row);
  }

  /** Links an on-chain window id before the indexer observes the open event. */
  async linkSettlementWindow(user: AuthUser, id: string, windowId: string) {
    const row = await this.prisma.settlementWindow.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("settlement batch not found");
    if (row.windowIdOnChain !== null) {
      throw new ConflictException("settlement batch is already linked on chain");
    }
    const onChain = BigInt(windowId);
    const onChainWindow = await this.readSettlementBatchWindow(user, row, onChain);
    if (onChainWindow.status !== "OPEN") {
      throw new ConflictException("only an open on-chain settlement window can be linked");
    }
    if (onChainWindow.entries.length !== 0) {
      throw new ConflictException("only an empty on-chain settlement window can be linked");
    }
    const clash = await this.prisma.settlementWindow.findUnique({ where: { windowIdOnChain: onChain } });
    if (clash) throw new ConflictException("that on-chain window is already linked");
    let updated: Prisma.SettlementWindowGetPayload<{ include: { entries: true } }>;
    try {
      updated = await this.prisma.settlementWindow.update({
        where: { id },
        data: { windowIdOnChain: onChain, status: "OPEN" },
        include: { entries: true },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictException("that on-chain window is already linked");
      }
      throw error;
    }
    await this.audit.record(user, "settlement.batch.link", "SettlementWindow", id, { windowId });
    return settlementWindowRecord(updated);
  }

  async settlementBatchIntents(user: AuthUser, id: string) {
    if (!user.stellarAddress) throw new BadRequestException("operator wallet address is required");
    const row = await this.prisma.settlementWindow.findUnique({
      where: { id },
      include: { entries: true },
    });
    if (!row) throw new NotFoundException("settlement batch not found");
    if (row.status !== "OPEN") throw new ConflictException("settlement batch is not open");
    if (row.windowIdOnChain === null) {
      throw new ConflictException("settlement batch must be linked before entry intents can be built");
    }
    const onChain = await this.readSettlementBatchWindow(user, row, row.windowIdOnChain);

    const expected = new Map(row.entries.map((entry) => [entry.payee, entry.amount]));
    const onChainEntries = new Map<string, bigint>();
    for (const entry of onChain.entries) {
      if (onChainEntries.has(entry.payee)) {
        throw new ConflictException("on-chain settlement window contains duplicate payees");
      }
      if (expected.get(entry.payee) !== entry.amount) {
        throw new ConflictException("on-chain settlement entries do not match the batch");
      }
      onChainEntries.set(entry.payee, entry.amount);
    }
    if (onChain.status === "CLOSED" && onChainEntries.size === expected.size) {
      return { windowIdOnChain: row.windowIdOnChain.toString(), intents: [] };
    }
    if (onChain.status !== "OPEN") {
      throw new ConflictException("on-chain settlement window is not open");
    }

    const missingEntries = row.entries.filter((entry) => !onChainEntries.has(entry.payee));
    const intents: TransactionIntent[] = [];
    for (const entry of missingEntries.sort((a, b) => a.payee.localeCompare(b.payee))) {
      const intent = await this.soroban.addSettlementEntryIntent({
        operator: user.stellarAddress,
        windowId: row.windowIdOnChain,
        payee: entry.payee,
        amount: entry.amount,
      });
      if (!intent) throw new ServiceUnavailableException("unable to build settlement entry intent");
      intents.push(intent);
    }
    if (missingEntries.length === 0) {
      const close = await this.soroban.closeSettlementWindowIntent(
        user.stellarAddress,
        row.windowIdOnChain,
      );
      if (!close) throw new ServiceUnavailableException("unable to build settlement close intent");
      intents.push(close);
    }
    return { windowIdOnChain: row.windowIdOnChain.toString(), intents };
  }

  async executeSettlementIntent(user: AuthUser, id: string) {
    if (!user.stellarAddress) throw new BadRequestException("operator wallet address is required");
    const row = await this.prisma.settlementWindow.findUnique({
      where: { id },
      include: { entries: true },
    });
    if (!row) throw new NotFoundException("settlement batch not found");
    if (row.windowIdOnChain === null) throw new ConflictException("settlement batch is not linked");
    if (row.status !== "CLOSED") throw new ConflictException("settlement batch is not closed");
    const onChain = await this.readSettlementBatchWindow(user, row, row.windowIdOnChain);
    this.assertSettlementEntriesMatch(row.entries, onChain.entries);
    if (onChain.status !== "CLOSED") {
      throw new ConflictException("on-chain settlement batch is not closed");
    }
    const intent = await this.soroban.executeSettlementWindowIntent(
      user.stellarAddress,
      row.windowIdOnChain,
    );
    if (!intent) throw new ServiceUnavailableException("unable to build settlement execute intent");
    await this.audit.record(user, "settlement.batch.execute", "SettlementWindow", id, {
      windowId: row.windowIdOnChain.toString(),
    });
    return { intent };
  }

  async cancelSettlementIntent(user: AuthUser, id: string) {
    if (!user.stellarAddress) throw new BadRequestException("admin wallet address is required");
    const row = await this.prisma.settlementWindow.findUnique({
      where: { id },
      include: { entries: true },
    });
    if (!row) throw new NotFoundException("settlement batch not found");
    if (row.windowIdOnChain === null) throw new ConflictException("settlement batch is not linked");
    if (row.status === "EXECUTED" || row.status === "CANCELLED") {
      throw new ConflictException("terminal settlement batches cannot be cancelled");
    }
    const onChain = await this.readSettlementBatchWindow(user, row, row.windowIdOnChain);
    if (onChain.status !== "OPEN" && onChain.status !== "CLOSED") {
      throw new ConflictException("on-chain settlement batch cannot be cancelled");
    }
    const intent = await this.soroban.cancelSettlementWindowIntent(
      user.stellarAddress,
      row.windowIdOnChain,
    );
    if (!intent) throw new ServiceUnavailableException("unable to build settlement cancel intent");
    await this.audit.record(user, "settlement.batch.cancel", "SettlementWindow", id, {
      windowId: row.windowIdOnChain.toString(),
    });
    return { intent };
  }

  private async readSettlementBatchWindow(
    user: AuthUser,
    row: { token: string; periodStart: Date; periodEnd: Date },
    windowId: bigint,
  ) {
    const source = requireStellarAddress(user);
    if (!this.soroban.has("settlementManager")) {
      throw new ServiceUnavailableException("settlement manager contract is not configured");
    }
    let onChain: OnChainWindow;
    try {
      onChain = await readSettlementWindow(this.soroban, windowId, source);
    } catch (error) {
      if (error instanceof SettlementWindowNotFoundError) {
        throw new NotFoundException("on-chain settlement window not found");
      }
      if (error instanceof SettlementExecutionError) {
        throw new ConflictException("on-chain settlement window state could not be verified");
      }
      throw error;
    }
    if (
      onChain.token !== row.token ||
      onChain.periodStartSecs !== BigInt(Math.floor(row.periodStart.getTime() / 1000)) ||
      onChain.periodEndSecs !== BigInt(Math.floor(row.periodEnd.getTime() / 1000))
    ) {
      throw new ConflictException("on-chain settlement window does not match the batch");
    }
    return onChain;
  }

  private assertSettlementEntriesMatch(
    expected: { payee: string; amount: bigint }[],
    actual: { payee: string; amount: bigint }[],
  ): void {
    if (expected.length !== actual.length) {
      throw new ConflictException("on-chain settlement entries do not match the batch");
    }
    const byPayee = new Map(expected.map((entry) => [entry.payee, entry.amount]));
    if (
      byPayee.size !== expected.length ||
      new Set(actual.map((entry) => entry.payee)).size !== actual.length ||
      actual.some((entry) => byPayee.get(entry.payee) !== entry.amount)
    ) {
      throw new ConflictException("on-chain settlement entries do not match the batch");
    }
  }

  async treasuryOverview(user: AuthUser, merchantId?: string) {
    let where: Prisma.PaymentWhereInput;
    if (merchantId) {
      const merchant = await this.prisma.merchant.findUnique({ where: { id: merchantId } });
      if (!merchant) throw new NotFoundException("merchant not found");
      requireMerchantAccess(user, merchant);
      where = { merchantId };
    } else if (user.role === "ADMIN" || user.role === "OPERATOR") {
      where = {};
    } else if (user.viaApiKey && user.scopedMerchantId) {
      where = { merchantId: user.scopedMerchantId };
    } else {
      where = { merchant: { ownerUserId: user.id } };
    }
    const rows = await this.prisma.payment.groupBy({
      by: ["token"],
      where: { ...where, status: { in: ["SETTLED", "PARTIALLY_REFUNDED", "REFUNDED"] } },
      _sum: { fee: true, amount: true, refunded: true },
      _count: { _all: true },
    });
    return {
      vaultConfigured: this.soroban.has("treasuryVault"),
      byToken: rows
        .map((row) => ({
          token: row.token,
          feeRevenue: (row._sum.fee ?? 0n).toString(),
          grossVolume: (row._sum.amount ?? 0n).toString(),
          refundedVolume: (row._sum.refunded ?? 0n).toString(),
          paymentCount: row._count._all,
        }))
        .sort((a, b) => a.token.localeCompare(b.token)),
    };
  }

  async withdrawIntent(user: AuthUser, body: { token: string; to: string; amount: string }) {
    if (user.role !== "ADMIN") throw new BadRequestException("admin role required");
    if (!user.stellarAddress) {
      throw new BadRequestException(
        "the admin account has no Stellar wallet; sign in with the admin wallet to withdraw",
      );
    }
    const intent = await this.soroban.withdrawIntent({
      admin: user.stellarAddress,
      token: body.token,
      to: body.to,
      amount: BigInt(body.amount),
    });
    if (!intent) throw new BadRequestException("treasury vault is not configured");
    await this.audit.record(user, "treasury.withdraw_intent", "TreasuryVault", null, body);
    return intent;
  }

  async createApiKey(user: AuthUser, body: CreateApiKeyInput) {
    if (body.merchantId) {
      const merchant = await this.prisma.merchant.findUnique({ where: { id: body.merchantId } });
      if (!merchant) throw new NotFoundException("merchant not found");
      requireMerchantAccess(user, merchant);
    } else if (user.role !== "ADMIN" && user.role !== "OPERATOR") {
      // An unscoped key is not limited to one merchant, so only staff may mint
      // one; otherwise any account could read every merchant through it.
      throw new ForbiddenException("merchantId is required for non-staff API keys");
    }
    const generated = generateApiKey();
    const scopes = body.scopes ?? [...DEFAULT_API_KEY_SCOPES];
    const row = await this.prisma.apiKey.create({
      data: {
        userId: user.id,
        merchantId: body.merchantId ?? null,
        name: body.name,
        prefix: generated.prefix,
        keyHash: generated.hash,
        scopes,
      },
    });
    await this.audit.record(user, "api_key.created", "ApiKey", row.id, {
      name: body.name,
      scopes,
    });
    return {
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      merchantId: row.merchantId,
      scopes: row.scopes,
      createdAt: row.createdAt.toISOString(),
      lastUsedAt: null,
      revokedAt: null,
      key: generated.key,
    };
  }

  async listApiKeys(user: AuthUser) {
    const rows = await this.prisma.apiKey.findMany({
      where: { userId: user.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return {
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        prefix: row.prefix,
        merchantId: row.merchantId,
        scopes: row.scopes,
        createdAt: row.createdAt.toISOString(),
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
        revokedAt: row.revokedAt?.toISOString() ?? null,
      })),
      nextCursor: null,
    };
  }

  async revokeApiKey(user: AuthUser, id: string): Promise<void> {
    const row = await this.prisma.apiKey.findFirst({ where: { id, userId: user.id } });
    if (!row) throw new NotFoundException("api key not found");
    await this.prisma.apiKey.update({ where: { id }, data: { revokedAt: new Date() } });
    await this.audit.record(user, "api_key.revoked", "ApiKey", id, { scopes: row.scopes });
  }

  private async notificationMerchantScope(
    user: AuthUser,
    merchantId?: string,
  ): Promise<Prisma.NotificationWhereInput> {
    const staff = user.role === "ADMIN" || user.role === "OPERATOR";
    if (merchantId) {
      const merchant = await this.prisma.merchant.findUnique({ where: { id: merchantId } });
      if (!merchant) throw new NotFoundException("merchant not found");
      requireMerchantAccess(user, merchant);
      return { merchantId };
    }
    if (staff) return {};
    if (user.viaApiKey && user.scopedMerchantId) {
      return { merchantId: user.scopedMerchantId };
    }
    return { merchant: { ownerUserId: user.id } };
  }

  private async notificationWhere(
    user: AuthUser,
    query: { merchantId?: string; unreadOnly?: boolean },
  ): Promise<Prisma.NotificationWhereInput> {
    const merchantScope = await this.notificationMerchantScope(user, query.merchantId);
    return {
      AND: [
        { OR: [{ userId: user.id }, merchantScope] },
        ...(query.unreadOnly ? [{ readAt: null }] : []),
      ],
    };
  }

  async notifications(
    user: AuthUser,
    query: { merchantId?: string; unreadOnly?: boolean; limit?: number; cursor?: string },
  ) {
    const limit = clampPageSize(query.limit);
    const baseWhere = await this.notificationWhere(user, query);
    const rows = await this.prisma.notification.findMany({
      where: baseWhere,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...pageCursor(query.cursor),
    });
    const items = rows.slice(0, limit);
    return {
      items: serializeBigInts(items),
      nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1]!.id) : null,
    };
  }

  async markRead(user: AuthUser, id: string): Promise<void> {
    const row = await this.prisma.notification.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("notification not found");
    const staff = user.role === "ADMIN" || user.role === "OPERATOR";
    if (!staff) {
      if (row.userId) {
        if (row.userId !== user.id) throw new NotFoundException("notification not found");
      } else if (row.merchantId) {
        const merchant = await this.prisma.merchant.findUnique({ where: { id: row.merchantId } });
        if (!merchant) throw new NotFoundException("notification not found");
        requireMerchantAccess(user, merchant);
      } else {
        throw new NotFoundException("notification not found");
      }
    }
    await this.prisma.notification.update({ where: { id }, data: { readAt: new Date() } });
  }

  async markAllRead(user: AuthUser, query: { merchantId?: string } = {}): Promise<{ read: number }> {
    const baseWhere = await this.notificationWhere(user, {
      merchantId: query.merchantId,
      unreadOnly: true,
    });
    const result = await this.prisma.notification.updateMany({
      where: baseWhere,
      data: { readAt: new Date() },
    });
    return { read: result.count };
  }

  async pauseAll(user: AuthUser): Promise<TransactionIntent> {
    const caller = requireStellarAddress(user);
    const intent = await this.soroban.pauseAllIntent(caller);
    if (!intent) throw new BadRequestException("EmergencyPause is not configured");
    await this.audit.record(user, "emergency.pause_all", "EmergencyPause", null, {});
    return intent;
  }

  async unpauseAll(user: AuthUser): Promise<TransactionIntent> {
    const caller = requireStellarAddress(user);
    const intent = await this.soroban.unpauseAllIntent(caller);
    if (!intent) throw new BadRequestException("EmergencyPause is not configured");
    await this.audit.record(user, "emergency.unpause_all", "EmergencyPause", null, {});
    return intent;
  }

  async setDefaultFeeIntent(user: AuthUser, feeBps: number): Promise<TransactionIntent> {
    const caller = requireStellarAddress(user);
    const intent = await this.soroban.setDefaultFeeIntent(caller, feeBps);
    if (!intent) throw new ServiceUnavailableException("FeeManager is not configured");
    await this.audit.record(user, "fee.default.intent_created", "FeeManager", null, { feeBps });
    return intent;
  }

  async setMerchantFeeIntent(
    user: AuthUser,
    merchantId: string,
    feeBps: number | null,
  ): Promise<TransactionIntent> {
    const merchant = await this.prisma.merchant.findUnique({ where: { id: merchantId } });
    if (!merchant) throw new NotFoundException("merchant not found");
    const caller = requireStellarAddress(user);
    const intent = await this.soroban.setMerchantFeeIntent(
      caller,
      merchant.ownerAddress,
      feeBps,
    );
    if (!intent) throw new ServiceUnavailableException("FeeManager is not configured");
    await this.audit.record(user, "fee.merchant.intent_created", "Merchant", merchantId, {
      feeBps,
    });
    return intent;
  }
}

const ApiKeySchema = CreateApiKeySchema.extend({
  merchantId: ResourceIdSchema.optional(),
});

const MerchantScopeQuerySchema = z.object({
  merchantId: ResourceIdSchema.optional(),
}).strict();

@ApiTags("treasury")
@Controller("treasury")
export class TreasuryController {
  constructor(private readonly platform: PlatformService) {}

  @ApiRoute({"summary":"Get treasury overview","query":[{"name":"merchantId","description":"Optional merchant scope"}],"status":200,"response":"TreasuryOverview","errors":[400,404]})
  @Get("overview")
  overview(@CurrentUser() user: AuthUser, @Query(new ZodPipe(MerchantScopeQuerySchema)) query: z.infer<typeof MerchantScopeQuerySchema>) {
    return this.platform.treasuryOverview(user, query.merchantId);
  }

  @ApiRoute({"summary":"Build an admin treasury withdrawal intent","roles":["ADMIN"],"body":"WithdrawInput","status":201,"response":"TransactionIntent","errors":[400,404,503]})
  @Roles("ADMIN")
  @Post("withdraw-intent")
  withdraw(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(TreasuryWithdrawSchema)) body: TreasuryWithdrawInput,
  ) {
    return this.platform.withdrawIntent(user, body);
  }
}

function settlementWindowRecord(row: {
  id: string;
  token: string;
  periodStart: Date;
  periodEnd: Date;
  status: string;
  total: bigint;
  windowIdOnChain: bigint | null;
  txHash: string | null;
  createdAt: Date;
  executedAt: Date | null;
  entries: { payee: string; amount: bigint; merchantId: string | null }[];
}) {
  return {
    id: row.id,
    token: row.token,
    periodStart: row.periodStart.toISOString(),
    periodEnd: row.periodEnd.toISOString(),
    status: row.status,
    total: row.total.toString(),
    windowIdOnChain: row.windowIdOnChain?.toString() ?? null,
    txHash: row.txHash,
    createdAt: row.createdAt.toISOString(),
    executedAt: row.executedAt?.toISOString() ?? null,
    entries: row.entries.map((entry) => ({
      payee: entry.payee,
      amount: entry.amount.toString(),
      merchantId: entry.merchantId,
    })),
  };
}

@ApiTags("settlements")
@Controller("settlements")
export class SettlementsController {
  constructor(private readonly platform: PlatformService) {}

  @ApiRoute({"summary":"List settlement batches","query":[{"name":"merchantId","description":"Merchant filter"},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor returned as nextCursor","schema":{"type":"string"}}],"status":200,"response":"SettlementWindowPage","errors":[400]})
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(SettlementListQuerySchema)) query: z.infer<typeof SettlementListQuerySchema>,
  ) {
    return this.platform.settlements(user, query);
  }

  @ApiRoute({"summary":"Create a settlement batch","description":"Prepares a PENDING settlement batch and returns the transaction that opens it on chain.","roles":["OPERATOR"],"body":"SettlementBatchInput","status":201,"response":"SettlementBatchCreatedResponse","headers":[{"name":"Idempotency-Key","description":"Optional caller-generated key for safe retries"}],"errors":[400,404,409,503]})
  @Roles("OPERATOR" as UserRole)
  @Post("batches")
  createBatch(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(SettlementBatchSchema)) body: SettlementBatchInput,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return this.platform.createSettlementBatch(user, body, idempotencyKey);
  }

  @ApiRoute({"summary":"Get a settlement batch","roles":["OPERATOR"],"params":[{"name":"id","description":"Resource identifier"}],"status":200,"response":"SettlementWindow","errors":[404]})
  @Roles("OPERATOR" as UserRole)
  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    void user;
    return this.platform.getSettlementBatch(id);
  }

  @ApiRoute({"summary":"Link an on-chain settlement window id","roles":["OPERATOR"],"params":[{"name":"id","description":"Resource identifier"}],"body":"SettlementLinkInput","status":201,"response":"SettlementWindow","errors":[400,404,409,503]})
  @Roles("OPERATOR" as UserRole)
  @Post(":id/link")
  link(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodPipe(SettlementLinkInputSchema)) body: SettlementLinkInput,
  ) {
    return this.platform.linkSettlementWindow(user, id, body.windowId);
  }

  @ApiRoute({"summary":"Build settlement window transactions","roles":["OPERATOR"],"params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"SettlementIntentsResponse","errors":[400,404,409,503]})
  @Roles("OPERATOR" as UserRole)
  @Post(":id/intents")
  intents(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.platform.settlementBatchIntents(user, id);
  }

  @ApiRoute({"summary":"Build the settlement window execution intent","roles":["OPERATOR"],"params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"SettlementIntentResponse","errors":[400,404,409,503]})
  @Roles("OPERATOR" as UserRole)
  @Post(":id/execute-intent")
  executeIntent(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.platform.executeSettlementIntent(user, id);
  }

  @ApiRoute({"summary":"Build the settlement window cancellation intent","roles":["ADMIN"],"params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"SettlementIntentResponse","errors":[400,404,409,503]})
  @Roles("ADMIN")
  @Post(":id/cancel-intent")
  cancelIntent(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.platform.cancelSettlementIntent(user, id);
  }
}

@ApiTags("api-keys")
@Controller("api-keys")
export class ApiKeysController {
  constructor(private readonly platform: PlatformService) {}

  @ApiRoute({"summary":"Create an API key","description":"Returns the full key exactly once; only the prefix and hash are stored.","body":"CreateApiKeyInput","status":201,"response":"ApiKeyCreated","errors":[400,403,404]})
  @Post()
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(ApiKeySchema)) body: CreateApiKeyInput,
  ) {
    return this.platform.createApiKey(user, body);
  }

  @ApiRoute({"summary":"List the caller's API keys","status":200,"response":"ApiKeyPage"})
  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.platform.listApiKeys(user);
  }

  @ApiRoute({"summary":"Revoke an API key","description":"Soft-revokes an API key owned by the caller.","params":[{"name":"id","description":"Resource identifier"}],"status":200,"response":"DeletedResponse","errors":[404]})
  @Delete(":id")
  async revoke(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.platform.revokeApiKey(user, id);
    return { deleted: true };
  }
}

@ApiTags("notifications")
@Controller("notifications")
export class NotificationsController {
  constructor(private readonly platform: PlatformService) {}

  @ApiRoute({"summary":"List notifications","query":[{"name":"merchantId","description":"Merchant scope"},{"name":"unreadOnly","description":"Return only unread notifications (true/false/1/0)","schema":{"type":"string","enum":["true","false","1","0"]}},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor"}],"status":200,"response":"NotificationPage","errors":[400]})
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(NotificationListQuerySchema)) query: z.infer<typeof NotificationListQuerySchema>,
  ) {
    return this.platform.notifications(user, query);
  }

  @ApiRoute({"summary":"Mark notifications as read","query":[{"name":"merchantId","description":"Optional merchant scope"}],"status":201,"response":"ReadResponse","errors":[400]})
  @Post("read-all")
  async readAll(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(MerchantScopeQuerySchema)) query: z.infer<typeof MerchantScopeQuerySchema>,
  ) {
    return this.platform.markAllRead(user, query);
  }

  @ApiRoute({"summary":"Mark one notification read","params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"MarkReadResponse","errors":[404]})
  @Post(":id/read")
  async read(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.platform.markRead(user, id);
    return { read: true };
  }
}

const IndexerResolveSchema = z
  .object({ note: z.string().trim().min(1).max(500).optional() })
  .optional();

const IndexerReplaySchema = z.object({
  contract: z.string().min(1),
  fromLedger: z.coerce.number().int().min(0).optional(),
  maxPages: z.coerce.number().int().min(1).max(50).default(10),
});

const FeeBpsSchema = z.object({
  feeBps: z.number().int().min(0).max(1_000),
});

const MerchantFeeOverrideSchema = z.object({
  feeBps: z.number().int().min(0).max(1_000).nullable(),
});

@ApiTags("admin")
@Controller("admin")
export class AdminController {
  constructor(
    private readonly platform: PlatformService,
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private cachedIndexer?: Indexer;

  private indexer(): Indexer {
    if (!this.cachedIndexer) {
      const rpcUrls =
        this.config.rpcUrls && this.config.rpcUrls.length > 0
          ? this.config.rpcUrls
          : resolveRpcUrls(this.config.env, this.config.network);
      this.cachedIndexer = new Indexer(this.prisma, {
        rpcUrl: rpcUrls[0] ?? this.config.network.rpcUrl,
        rpcUrls: rpcUrls.length > 0 ? rpcUrls : [this.config.network.rpcUrl],
        rpc: this.config.rpc ?? rpcResilienceFromEnv(this.config.env),
        contracts: this.config.contracts,
        startLedger: this.config.env.INDEXER_START_LEDGER,
        batchSize: this.config.env.INDEXER_BATCH_SIZE,
      });
    }
    return this.cachedIndexer;
  }

  @ApiRoute({"summary":"Build an emergency pause-all intent","roles":["ADMIN"],"status":201,"response":"TransactionIntent","errors":[400,503]})
  @Roles("ADMIN")
  @Post("pause")
  pause(@CurrentUser() user: AuthUser) {
    return this.platform.pauseAll(user);
  }

  @ApiRoute({"summary":"Build an emergency unpause-all intent","roles":["ADMIN"],"status":201,"response":"TransactionIntent","errors":[400,503]})
  @Roles("ADMIN")
  @Post("unpause")
  unpause(@CurrentUser() user: AuthUser) {
    return this.platform.unpauseAll(user);
  }

  @ApiRoute({"summary":"Build an intent to update the default platform fee","description":"The signed FeeManager transaction is authoritative; this request is audited.","roles":["ADMIN"],"body":"FeeBpsInput","status":201,"response":"TransactionIntent","errors":[400,503]})
  @Roles("ADMIN")
  @Post("fees/default-intent")
  setDefaultFee(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(FeeBpsSchema)) body: z.infer<typeof FeeBpsSchema>,
  ) {
    return this.platform.setDefaultFeeIntent(user, body.feeBps);
  }

  @ApiRoute({"summary":"Build an intent to set or clear a merchant fee override","description":"Pass null to clear the override and use the FeeManager default. The signed transaction request is audited.","roles":["ADMIN"],"params":[{"name":"id","description":"Merchant identifier"}],"body":"MerchantFeeOverrideInput","status":201,"response":"TransactionIntent","errors":[400,404,503]})
  @Roles("ADMIN")
  @Post("fees/merchants/:id/intent")
  setMerchantFee(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodPipe(MerchantFeeOverrideSchema))
    body: z.infer<typeof MerchantFeeOverrideSchema>,
  ) {
    return this.platform.setMerchantFeeIntent(user, id, body.feeBps);
  }

  @ApiRoute({"summary":"List audit log entries","roles":["OPERATOR"],"query":[{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"action","description":"Audit action filter"},{"name":"entity","description":"Entity type filter"},{"name":"cursor","description":"Opaque cursor"}],"status":200,"response":"AuditLogPage"})
  @ApiRoute({"summary":"List audit log entries","roles":["OPERATOR"],"query":[{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"action","description":"Audit action filter"},{"name":"entity","description":"Entity type filter"},{"name":"cursor","description":"Opaque cursor"}],"status":200,"response":"AuditLogPage","errors":[400]})
  @Roles("OPERATOR" as UserRole)
  @Get("audit-logs")
  auditLogs(@Query(new ZodPipe(AuditLogListQuerySchema)) query: z.infer<typeof AuditLogListQuerySchema>) {
    return this.audit.list(query);
  }

  @ApiRoute({"summary":"Get indexer checkpoint and failure status","roles":["OPERATOR"],"status":200,"response":"IndexerStatusResponse"})
  @Roles("OPERATOR" as UserRole)
  @Get("indexer/status")
  async indexerStatus() {
    const [checkpoints, unresolved, recent] = await Promise.all([
      this.prisma.indexerCheckpoint.findMany({ orderBy: { contractId: "asc" } }),
      this.prisma.indexerFailure.count({ where: { resolvedAt: null } }),
      this.prisma.indexerFailure.findMany({
        where: { resolvedAt: null },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 10,
      }),
    ]);
    return {
      unresolvedFailures: unresolved,
      checkpoints: checkpoints.map((row) => ({
        contractId: row.contractId,
        lastLedger: row.lastLedger,
        updatedAt: row.updatedAt.toISOString(),
      })),
      recent: recent.map((row) => ({
        id: row.id,
        contractId: row.contractId,
        txHash: row.txHash,
        ledger: row.ledger,
        kind: row.kind,
        reason: row.reason,
        attempts: row.attempts,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  @ApiRoute({"summary":"List unresolved indexer failures","roles":["OPERATOR"],"query":[{"name":"limit","description":"Maximum failures to return (1-200)","schema":{"type":"integer","minimum":1,"maximum":200,"default":50}}],"status":200,"response":"IndexerFailurePage"})
  @Roles("OPERATOR" as UserRole)
  @Get("indexer/failures")
  async indexerFailures(
    @Query("limit", new ZodPipe(z.coerce.number().int().min(1).max(200).default(50)))
    take: number,
  ) {
    const rows = await this.prisma.indexerFailure.findMany({
      where: { resolvedAt: null },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take,
    });
    return {
      items: rows.map((row) => ({
        id: row.id,
        contractId: row.contractId,
        eventIndex: row.eventIndex,
        txHash: row.txHash,
        ledger: row.ledger,
        kind: row.kind,
        reason: row.reason,
        attempts: row.attempts,
        createdAt: row.createdAt.toISOString(),
      })),
      nextCursor: null,
    };
  }

  @ApiRoute({"summary":"Mark an indexer failure resolved","roles":["OPERATOR"],"params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"IndexerResolveResponse","errors":[404,409]})
  @Roles("OPERATOR" as UserRole)
  @Post("indexer/failures/:id/resolve")
  async resolveIndexerFailure(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodPipe(IndexerResolveSchema)) body: z.infer<typeof IndexerResolveSchema>,
  ) {
    const row = await this.prisma.indexerFailure.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("indexer failure not found");
    // The original reason stays as it was; only the resolution fields are
    // written, and only while the row is still unresolved.
    const updated = await this.prisma.indexerFailure.updateMany({
      where: { id, resolvedAt: null },
      data: {
        resolvedAt: new Date(),
        resolutionNote: body?.note ?? null,
        resolvedBy: user.id,
      },
    });
    if (updated.count === 0) throw new ConflictException("indexer failure is already resolved");
    await this.audit.record(user, "indexer.failure.resolve", "IndexerFailure", id, {
      contractId: row.contractId,
      txHash: row.txHash,
      reason: row.reason,
      note: body?.note ?? null,
    });
    return { resolved: true };
  }

  /**
   * Re-reads history from an earlier ledger. Deduplication is enforced by the
   * unique event index, so this cannot apply a projection twice. The page cap
   * keeps a large backfill inside the request timeout; repeat to continue.
   */
  @ApiRoute({"summary":"Replay contract event history","description":"Re-reads a bounded page range of contract events; deduplication makes replay idempotent.","roles":["ADMIN"],"body":"IndexerReplayInput","status":201,"response":"IndexerReplayResponse","errors":[400,404,503]})
  @Roles("ADMIN")
  @Post("indexer/replay")
  async replayIndexer(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(IndexerReplaySchema)) body: z.infer<typeof IndexerReplaySchema>,
  ) {
    const contract = body.contract as ContractName;
    if (!(contract in this.config.contracts) || !this.config.contracts[contract]) {
      throw new BadRequestException(`contract ${body.contract} is not configured`);
    }
    const result = await this.indexer().replay(contract, {
      fromLedger: body.fromLedger,
      maxPages: body.maxPages,
    });
    await this.audit.record(user, "indexer.replay", "IndexerCheckpoint", result.contractId, {
      fromLedger: result.fromLedger,
      pages: result.pages,
      fetched: result.fetched,
      inserted: result.inserted,
      skipped: result.skipped,
      failed: result.failed,
      done: result.done,
    });
    return result;
  }

  @ApiRoute({"summary":"Get indexer consistency report","roles":["OPERATOR"],"status":200,"response":"ConsistencyReport","errors":[503]})
  @Roles("OPERATOR" as UserRole)
  @Get("indexer/consistency")
  async indexerConsistency() {
    return this.indexer().consistency();
  }

  @ApiRoute({"summary":"List merchants for staff","roles":["OPERATOR"],"query":[{"name":"status","description":"Merchant status filter","schema":{"type":"string","enum":["PENDING","ACTIVE","SUSPENDED","CLOSED"]}},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor"}],"status":200,"response":"MerchantPage","errors":[400]})
  @Roles("OPERATOR" as UserRole)
  @Get("merchants")
  async merchants(
    @Query(new ZodPipe(MerchantListQuerySchema)) query: z.infer<typeof MerchantListQuerySchema>,
  ) {
    const limit = clampPageSize(query.limit);
    const rows = await this.prisma.merchant.findMany({
      where: query.status ? { status: query.status as never } : {},
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...pageCursor(query.cursor),
    });
    const items = rows.slice(0, limit).map((row) => ({
      id: row.id,
      name: row.name,
      ownerAddress: row.ownerAddress,
      settlementAddress: row.settlementAddress,
      status: row.status,
      feeBps: row.feeBps,
      registryId: row.registryId?.toString() ?? null,
      createdAt: row.createdAt.toISOString(),
    }));
    return {
      items,
      nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1]!.id) : null,
    };
  }
}

const SubmitSchema = z.object({ xdr: z.string().min(32).max(100_000) });

/**
 * Submits a wallet-signed Soroban transaction. Public by design: the network
 * validates signatures and the payload is useless without a valid one. The
 * response reflects the final ledger status, never an optimistic success.
 */
@ApiTags("transactions")
@Controller("transactions")
export class TransactionsController {
  constructor(private readonly soroban: SorobanService) {}

  @ApiRoute({"summary":"Submit a wallet-signed transaction","description":"Public by design: the network validates signatures. Returns the final ledger status, never an optimistic success.","public":true,"body":"SubmitTransactionInput","status":201,"response":"TransactionSubmitResult","errors":[400,502,503]})
  @Public()
  @Post("submit")
  submit(@Body(new ZodPipe(SubmitSchema)) body: { xdr: string }) {
    return this.soroban.submit(body.xdr);
  }
}

@Module({
  controllers: [
    HealthController,
    TransactionsController,
    AnalyticsController,
    TreasuryController,
    SettlementsController,
    ApiKeysController,
    NotificationsController,
    AdminController,
  ],
  providers: [AnalyticsService, PlatformService, AuditService],
  exports: [PlatformService],
})
export class PlatformModule {}
