import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { z } from "zod";
import {
  I128_MAX,
  PositiveAmountSchema,
  SETTLEMENT_MAX_ENTRIES,
  SETTLEMENT_MAX_PERIOD_SECS,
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
  requireMerchantAccess,
  type AuthUser,
} from "../common";
import { Inject } from "@nestjs/common";
import { ApiRoute } from "../openapi";

/* ------------------------------------------------------------------ */
/* Health + metrics                                                    */
/* ------------------------------------------------------------------ */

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
      version: "0.1.0",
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
  @ApiRoute({"summary":"Prometheus metrics exposition","description":"Plain-text Prometheus metrics for the API, database and indexer.","public":true,"status":200,"response":{"type":"string"},"responseDescription":"Prometheus text exposition format"})
  @Public()
  @Get("/metrics")
  async metrics(@Res() response: Response): Promise<void> {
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

@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  async overview(user: AuthUser, merchantId: string) {
    const merchant = await this.prisma.merchant.findUnique({ where: { id: merchantId } });
    if (!merchant) throw new NotFoundException("merchant not found");
    requireMerchantAccess(user, merchant);

    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const payments = await this.prisma.payment.findMany({
      where: { merchantId, createdAt: { gte: since } },
      select: { token: true, amount: true, fee: true, refunded: true, status: true, createdAt: true },
      orderBy: { createdAt: "asc" },
      take: 5_000,
    });

    type TokenBucket = {
      grossVolume: bigint;
      feesPaid: bigint;
      refundedVolume: bigint;
      paymentCount: number;
      settledCount: number;
      refundCount: number;
      byDay: Map<string, { volume: bigint; count: number }>;
    };
    const buckets = new Map<string, TokenBucket>();
    const bucketFor = (token: string): TokenBucket => {
      let bucket = buckets.get(token);
      if (!bucket) {
        bucket = {
          grossVolume: 0n,
          feesPaid: 0n,
          refundedVolume: 0n,
          paymentCount: 0,
          settledCount: 0,
          refundCount: 0,
          byDay: new Map(),
        };
        buckets.set(token, bucket);
      }
      return bucket;
    };

    for (const payment of payments) {
      const bucket = bucketFor(payment.token);
      bucket.paymentCount += 1;
      if (payment.status === "PENDING" || payment.status === "FAILED") continue;
      bucket.grossVolume += payment.amount;
      bucket.feesPaid += payment.fee;
      bucket.refundedVolume += payment.refunded;
      bucket.settledCount += 1;
      if (payment.refunded > 0n) bucket.refundCount += 1;
      const date = payment.createdAt.toISOString().slice(0, 10);
      const day = bucket.byDay.get(date) ?? { volume: 0n, count: 0 };
      day.volume += payment.amount;
      day.count += 1;
      bucket.byDay.set(date, day);
    }

    const pendingRefunds = await this.prisma.refund.findMany({
      where: { merchantId, status: "PENDING" },
      select: { payment: { select: { token: true } } },
    });
    const pendingByToken = new Map<string, number>();
    for (const refund of pendingRefunds) {
      const token = refund.payment.token;
      pendingByToken.set(token, (pendingByToken.get(token) ?? 0) + 1);
      bucketFor(token);
    }

    return {
      merchantId,
      pendingRefunds: pendingRefunds.length,
      byToken: [...buckets.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([token, bucket]) => ({
          token,
          grossVolume: bucket.grossVolume.toString(),
          feesPaid: bucket.feesPaid.toString(),
          refundedVolume: bucket.refundedVolume.toString(),
          paymentCount: bucket.paymentCount,
          settledCount: bucket.settledCount,
          refundCount: bucket.refundCount,
          pendingRefunds: pendingByToken.get(token) ?? 0,
          averagePayment:
            bucket.settledCount > 0
              ? (bucket.grossVolume / BigInt(bucket.settledCount)).toString()
              : "0",
          daily: [...bucket.byDay.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([date, day]) => ({
              date,
              volume: day.volume.toString(),
              count: day.count,
            })),
        })),
    };
  }
}

@ApiTags("analytics")
@Controller("analytics")
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @ApiRoute({"summary":"Get 30-day analytics overview","query":[{"name":"merchantId","required":true,"description":"Merchant identifier"}],"status":200,"response":"AnalyticsOverview","errors":[400,404]})
  @Get("overview")
  overview(@CurrentUser() user: AuthUser, @Query("merchantId") merchantId: string) {
    if (!merchantId) throw new BadRequestException("merchantId is required");
    return this.analytics.overview(user, merchantId);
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
    input: {
      token: string;
      periodStart: string;
      periodEnd: string;
      entries: { payee: string; amount: string; merchantId?: string }[];
    },
  ) {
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

    let window;
    try {
      window = await this.prisma.settlementWindow.create({
        data: {
          token: input.token,
          periodStart,
          periodEnd,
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

    const intent = await this.soroban.openSettlementWindowIntent({
      operator: user.stellarAddress,
      token: input.token,
      periodStart: Math.floor(periodStart.getTime() / 1000),
      periodEnd: Math.floor(periodEnd.getTime() / 1000),
    });
    await this.audit.record(user, "settlement.batch.create", "SettlementWindow", window.id, {
      token: input.token,
      total: total.toString(),
      entries: entries.length,
    });
    return { window: settlementWindowRecord(window), intent };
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
    const clash = await this.prisma.settlementWindow.findUnique({ where: { windowIdOnChain: onChain } });
    if (clash) throw new ConflictException("that on-chain window is already linked");
    const updated = await this.prisma.settlementWindow.update({
      where: { id },
      data: { windowIdOnChain: onChain },
      include: { entries: true },
    });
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
      const intent = await this.soroban.openSettlementWindowIntent({
        operator: user.stellarAddress,
        token: row.token,
        periodStart: Math.floor(row.periodStart.getTime() / 1000),
        periodEnd: Math.floor(row.periodEnd.getTime() / 1000),
      });
      return { windowIdOnChain: null, intents: intent ? [intent] : [] };
    }
    const intents: TransactionIntent[] = [];
    for (const entry of row.entries.sort((a, b) => a.payee.localeCompare(b.payee))) {
      const intent = await this.soroban.addSettlementEntryIntent({
        operator: user.stellarAddress,
        windowId: row.windowIdOnChain,
        payee: entry.payee,
        amount: entry.amount,
      });
      if (intent) intents.push(intent);
    }
    const close = await this.soroban.closeSettlementWindowIntent(
      user.stellarAddress,
      row.windowIdOnChain,
    );
    if (close) intents.push(close);
    return { windowIdOnChain: row.windowIdOnChain.toString(), intents };
  }

  async executeSettlementIntent(user: AuthUser, id: string) {
    if (!user.stellarAddress) throw new BadRequestException("operator wallet address is required");
    const row = await this.prisma.settlementWindow.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("settlement batch not found");
    if (row.windowIdOnChain === null) throw new ConflictException("settlement batch is not linked");
    if (row.status !== "CLOSED") throw new ConflictException("settlement batch is not closed");
    const intent = await this.soroban.executeSettlementWindowIntent(
      user.stellarAddress,
      row.windowIdOnChain,
    );
    await this.audit.record(user, "settlement.batch.execute", "SettlementWindow", id, {
      windowId: row.windowIdOnChain.toString(),
    });
    return { intent };
  }

  async cancelSettlementIntent(user: AuthUser, id: string) {
    if (!user.stellarAddress) throw new BadRequestException("admin wallet address is required");
    const row = await this.prisma.settlementWindow.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("settlement batch not found");
    if (row.windowIdOnChain === null) throw new ConflictException("settlement batch is not linked");
    if (row.status === "EXECUTED") throw new ConflictException("executed batches cannot be cancelled");
    const intent = await this.soroban.cancelSettlementWindowIntent(
      user.stellarAddress,
      row.windowIdOnChain,
    );
    await this.audit.record(user, "settlement.batch.cancel", "SettlementWindow", id, {
      windowId: row.windowIdOnChain.toString(),
    });
    return { intent };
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

  async createApiKey(user: AuthUser, body: { name: string; merchantId?: string }) {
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
    const row = await this.prisma.apiKey.create({
      data: {
        userId: user.id,
        merchantId: body.merchantId ?? null,
        name: body.name,
        prefix: generated.prefix,
        keyHash: generated.hash,
      },
    });
    await this.audit.record(user, "api_key.created", "ApiKey", row.id, { name: body.name });
    return {
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      merchantId: row.merchantId,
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
    await this.audit.record(user, "api_key.revoked", "ApiKey", id, {});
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
}

/**
 * Emergency actions are signed by the caller's wallet, so an account without a
 * linked Stellar address cannot invoke them. Building the call with an empty
 * address used to surface as an opaque 500 from the SDK; fail with a clear 400.
 */
function requireStellarAddress(user: AuthUser): string {
  if (!user.stellarAddress) {
    throw new BadRequestException("a linked Stellar address is required for this action");
  }
  return user.stellarAddress;
}

const WithdrawSchema = z.object({
  token: z.string().min(1),
  to: z.string().min(1),
  amount: z.string().regex(/^\d+$/),
});

const ApiKeySchema = z.object({
  name: z.string().min(1).max(60),
  merchantId: z.string().optional(),
});

@ApiTags("treasury")
@Controller("treasury")
export class TreasuryController {
  constructor(private readonly platform: PlatformService) {}

  @ApiRoute({"summary":"Get treasury overview","query":[{"name":"merchantId","description":"Optional merchant scope"}],"status":200,"response":"TreasuryOverview","errors":[404]})
  @Get("overview")
  overview(@CurrentUser() user: AuthUser, @Query("merchantId") merchantId?: string) {
    return this.platform.treasuryOverview(user, merchantId);
  }

  @ApiRoute({"summary":"Build an admin treasury withdrawal intent","roles":["ADMIN"],"body":"WithdrawInput","status":201,"response":"TransactionIntent","errors":[400,404,503]})
  @Roles("ADMIN")
  @Post("withdraw-intent")
  withdraw(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(WithdrawSchema)) body: { token: string; to: string; amount: string },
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

const SettlementBatchSchema = z.object({
  token: z.string().regex(/^C[A-Z2-7]{55}$/),
  periodStart: z.string().datetime(),
  periodEnd: z.string().datetime(),
  entries: z
    .array(
      z.object({
        payee: z.string().regex(/^G[A-Z2-7]{55}$/),
        amount: PositiveAmountSchema,
        merchantId: z.string().optional(),
      }),
    )
    .min(1)
    .max(SETTLEMENT_MAX_ENTRIES),
});

const SettlementLinkSchema = z.object({ windowId: z.string().regex(/^[1-9][0-9]*$/) });

@ApiTags("settlements")
@Controller("settlements")
export class SettlementsController {
  constructor(private readonly platform: PlatformService) {}

  @ApiRoute({"summary":"List settlement batches","query":[{"name":"merchantId","description":"Merchant filter"},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor returned as nextCursor","schema":{"type":"string"}}],"status":200,"response":"SettlementWindowPage"})
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: { merchantId?: string; limit?: string; cursor?: string },
  ) {
    return this.platform.settlements(user, {
      merchantId: query.merchantId,
      limit: query.limit ? Number(query.limit) : undefined,
      cursor: query.cursor,
    });
  }

  @ApiRoute({"summary":"Create a settlement batch","roles":["OPERATOR"],"body":"SettlementBatchInput","status":201,"response":"SettlementBatchCreatedResponse","errors":[400,404,409,503]})
  @Roles("OPERATOR" as UserRole)
  @Post("batches")
  createBatch(@CurrentUser() user: AuthUser, @Body(new ZodPipe(SettlementBatchSchema)) body: z.infer<typeof SettlementBatchSchema>) {
    return this.platform.createSettlementBatch(user, body);
  }

  @ApiRoute({"summary":"Get a settlement batch","roles":["OPERATOR"],"params":[{"name":"id","description":"Resource identifier"}],"status":200,"response":"SettlementWindow","errors":[404]})
  @Roles("OPERATOR" as UserRole)
  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    void user;
    return this.platform.getSettlementBatch(id);
  }

  @ApiRoute({"summary":"Link an on-chain settlement window id","roles":["OPERATOR"],"params":[{"name":"id","description":"Resource identifier"}],"body":"SettlementLinkInput","status":201,"response":"SettlementWindow","errors":[404,409]})
  @Roles("OPERATOR" as UserRole)
  @Post(":id/link")
  link(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodPipe(SettlementLinkSchema)) body: { windowId: string },
  ) {
    return this.platform.linkSettlementWindow(user, id, body.windowId);
  }

  @ApiRoute({"summary":"Build settlement window transactions","roles":["OPERATOR"],"params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"SettlementIntentsResponse","errors":[404,409,503]})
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
    @Body(new ZodPipe(ApiKeySchema)) body: { name: string; merchantId?: string },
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

  @ApiRoute({"summary":"List notifications","query":[{"name":"merchantId","description":"Merchant scope"},{"name":"unreadOnly","description":"Return only unread notifications (true/1)","schema":{"type":"string","enum":["true","false","1","0"]}},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor"}],"status":200,"response":"NotificationPage"})
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query()
    query: {
      merchantId?: string;
      unreadOnly?: string;
      limit?: string;
      cursor?: string;
    },
  ) {
    return this.platform.notifications(user, {
      merchantId: query.merchantId,
      unreadOnly: query.unreadOnly === "true" || query.unreadOnly === "1",
      limit: query.limit ? Number(query.limit) : undefined,
      cursor: query.cursor,
    });
  }

  @ApiRoute({"summary":"Mark notifications as read","query":[{"name":"merchantId","description":"Optional merchant scope"}],"status":201,"response":"ReadResponse"})
  @Post("read-all")
  async readAll(
    @CurrentUser() user: AuthUser,
    @Query("merchantId") merchantId?: string,
  ) {
    return this.platform.markAllRead(user, { merchantId });
  }

  @ApiRoute({"summary":"Mark one notification read","params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"MarkReadResponse","errors":[404]})
  @Post(":id/read")
  async read(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.platform.markRead(user, id);
    return { read: true };
  }
}

const IndexerReplaySchema = z.object({
  contract: z.string().min(1),
  fromLedger: z.coerce.number().int().min(0).optional(),
  maxPages: z.coerce.number().int().min(1).max(50).default(10),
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

  @ApiRoute({"summary":"List audit log entries","roles":["OPERATOR"],"query":[{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"action","description":"Audit action filter"},{"name":"entity","description":"Entity type filter"},{"name":"cursor","description":"Opaque cursor"}],"status":200,"response":"AuditLogPage"})
  @Roles("OPERATOR" as UserRole)
  @Get("audit-logs")
  auditLogs(@Query() query: { limit?: string; action?: string; entity?: string; cursor?: string }) {
    return this.audit.list({
      limit: query.limit ? Number(query.limit) : undefined,
      action: query.action,
      entity: query.entity,
      cursor: query.cursor,
    });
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
  async indexerFailures(@Query("limit") limit?: string) {
    const take = Math.min(Math.max(Number(limit ?? 50), 1), 200);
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

  @ApiRoute({"summary":"Mark an indexer failure resolved","roles":["OPERATOR"],"params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"IndexerResolveResponse","errors":[404]})
  @Roles("OPERATOR" as UserRole)
  @Post("indexer/failures/:id/resolve")
  async resolveIndexerFailure(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    const row = await this.prisma.indexerFailure.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("indexer failure not found");
    await this.prisma.indexerFailure.update({
      where: { id },
      data: { resolvedAt: new Date(), reason: "manually resolved by operator" },
    });
    await this.audit.record(user, "indexer.failure.resolve", "IndexerFailure", id, {
      contractId: row.contractId,
      txHash: row.txHash,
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

  @ApiRoute({"summary":"List merchants for staff","roles":["OPERATOR"],"query":[{"name":"status","description":"Merchant status filter","schema":{"type":"string","enum":["PENDING","ACTIVE","SUSPENDED","CLOSED"]}},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor"}],"status":200,"response":"MerchantPage"})
  @Roles("OPERATOR" as UserRole)
  @Get("merchants")
  async merchants(
    @Query() query: { status?: string; limit?: string; cursor?: string },
  ) {
    const limit = clampPageSize(query.limit ? Number(query.limit) : undefined);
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
