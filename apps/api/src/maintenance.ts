import {
  Controller,
  Get,
  Headers,
  HttpException,
  Inject,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { Indexer } from "@wpay/indexer/indexer";
import { timingSafeEqual } from "node:crypto";
import { APP_CONFIG, type AppConfig } from "./config";
import { PrismaService } from "./prisma.service";
import { Public } from "./common";
import { WebhooksModule } from "./webhooks/webhooks.controller";
import { WebhooksService } from "./webhooks/webhooks.service";
import { SettlementAutomationService } from "./settlement.service";
import { SettlementModule } from "./settlement.controller";

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    if ("message" in error) return String((error as { message: unknown }).message);
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

function secretMatches(header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const provided = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${secret}`);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/**
 * Catch-up entry point for the two long-running processes the serverless host
 * cannot keep alive: webhook delivery and Soroban event ingestion.
 *
 * A Vercel cron invokes it with `Authorization: Bearer $CRON_SECRET` (Vercel
 * only sends that header when the variable exists). Each call drains due
 * webhook deliveries and runs one indexer pass over every configured contract,
 * resuming from the durable cursor, so work missed between invocations is
 * applied in order rather than lost.
 */
@Injectable()
export class MaintenanceService {
  private readonly logger = new Logger("maintenance");

  constructor(
    private readonly prisma: PrismaService,
    private readonly webhooks: WebhooksService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly settlement?: SettlementAutomationService,
  ) {}

  async run(): Promise<Record<string, unknown>> {
    const started = Date.now();
    let delivered = 0;
    let webhookError: string | null = null;
    try {
      delivered = await this.webhooks.drain(50);
    } catch (error) {
      webhookError = describeError(error);
      this.logger.warn(`webhook drain failed: ${webhookError}`);
    }

    let expiredInvoices = 0;
    let invoiceError: string | null = null;
    try {
      expiredInvoices = (
        await this.prisma.invoice.updateMany({
          where: { status: "OPEN", dueAt: { lt: new Date() } },
          data: { status: "EXPIRED" },
        })
      ).count;
    } catch (error) {
      invoiceError = describeError(error);
      this.logger.warn(`invoice expiry sweep failed: ${invoiceError}`);
    }

    let indexer: Record<string, unknown> = { skipped: true };
    try {
      const runner = new Indexer(this.prisma, {
        rpcUrl: this.config.env.STELLAR_RPC_URL ?? this.config.network.rpcUrl,
        contracts: this.config.contracts,
        startLedger: Number(process.env.INDEXER_START_LEDGER ?? 1),
        batchSize: Number(process.env.INDEXER_BATCH_SIZE ?? 100),
        logger: (message) => this.logger.log(message),
      });
      const results = await runner.runOnce();
      indexer = {
        contracts: results.length,
        fetched: results.reduce((sum, result) => sum + result.fetched, 0),
        inserted: results.reduce((sum, result) => sum + result.inserted, 0),
        applied: results.reduce((sum, result) => sum + result.applied, 0),
        failed: results.reduce((sum, result) => sum + result.failed, 0),
      };
    } catch (error) {
      const message = describeError(error);
      indexer = { error: message };
      this.logger.warn(`indexer pass failed: ${message}`);
    }

    let settlement: Record<string, unknown> = { skipped: "settlement_worker_not_configured" };
    let settlementError: string | null = null;
    if (this.settlement) {
      try {
        settlement = { ...(await this.settlement.run()) };
      } catch (error) {
        settlementError = describeError(error);
        settlement = { error: settlementError };
        this.logger.warn(`settlement pass failed: ${settlementError}`);
      }
    }

    return {
      ok:
        webhookError === null &&
        !("error" in indexer) &&
        settlementError === null &&
        invoiceError === null,
      webhooks: { delivered, error: webhookError },
      invoices: { expired: expiredInvoices, error: invoiceError },
      indexer,
      settlement,
      durationMs: Date.now() - started,
    };
  }
}

@Controller("internal")
export class MaintenanceController {
  constructor(private readonly maintenance: MaintenanceService) {}

  @Public()
  @Get("maintenance")
  async run(@Headers("authorization") authorization: string | undefined) {
    const secret = process.env.CRON_SECRET;
    if (!secret) throw new NotFoundException();
    if (!secretMatches(authorization, secret)) {
      throw new UnauthorizedException("invalid cron credential");
    }
    const result = await this.maintenance.run();
    if (!result.ok) {
      throw new HttpException(
        {
          statusCode: 502,
          code: "MAINTENANCE_DEGRADED",
          message: "maintenance pass completed with errors",
          details: result,
        },
        502,
      );
    }
    return result;
  }
}

@Module({
  imports: [WebhooksModule, SettlementModule],
  controllers: [MaintenanceController],
  providers: [MaintenanceService],
})
export class MaintenanceModule {}
