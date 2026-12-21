import type { rpc } from "@stellar/stellar-sdk";
import type { ContractName } from "@wpay/config";
import {
  ResilientRpcClient,
  type RpcClientOptions,
  type RpcHealthReport,
} from "@wpay/sdk";
import {
  Prisma,
  createNotification,
  createWebhookDeliveries,
  type NotificationInput,
  type PrismaClient,
  type WebhookDeliveryInput,
} from "@wpay/database";
import type { WebhookEvent, WebhookEventDataMap } from "@wpay/types";
import {
  decodeEvent,
  eventPayload,
  planEvent,
  type Projection,
  type RawEvent,
} from "./decode";

export interface IndexerOptions {
  rpcUrl: string;
  /** Ordered failover endpoint list; defaults to `[rpcUrl]`. */
  rpcUrls?: string[];
  rpc?: RpcClientOptions;
  contracts: Partial<Record<ContractName, string>>;
  startLedger: number;
  batchSize: number;
  logger?: (message: string) => void;
}

export type IngestStatus = "succeeded" | "failed" | "skipped";
type WebhookDraft = {
  [Event in WebhookEvent]: Omit<WebhookDeliveryInput, "event" | "payload"> & {
    event: Event;
    payload: WebhookEventDataMap[Event] & Record<string, unknown>;
  };
}[WebhookEvent];
export type WebhookCollector = (draft: WebhookDraft) => void;

export interface IngestResult {
  contract: ContractName;
  contractId: string;
  status: IngestStatus;
  fetched: number;
  inserted: number;
  skipped: number;
  applied: number;
  failed: number;
  lastLedger: number;
  /** Sanitized failure detail, set only when status is "failed". */
  error?: string;
}

export interface RetryResult {
  retried: number;
  resolved: number;
  stillFailing: number;
}

export interface ReconcileResult {
  indexedEvents: number;
  settledPayments: number;
  linkedPayments: number;
  pendingPayments: number;
}

export interface ReplayResult {
  contractId: string;
  fromLedger: number;
  pages: number;
  fetched: number;
  inserted: number;
  skipped: number;
  applied: number;
  failed: number;
  lastLedger: number;
  done: boolean;
}

export interface ConsistencyReport {
  generatedAt: string;
  ok: boolean;
  contracts: {
    contractId: string;
    configured: boolean;
    lastLedger: number | null;
    cursor: string | null;
    lagMinutes: number | null;
    stale: boolean;
  }[];
  events: {
    total: number;
    byKind: Record<string, number>;
    oldestLedger: number | null;
    latestLedger: number | null;
  };
  failures: {
    unresolved: number;
    oldestUnresolvedAt: string | null;
    maxAttempts: number;
  };
  gaps: {
    unresolved: number;
    oldestDetectedAt: string | null;
    items: {
      id: string;
      contractId: string;
      requestedStartLedger: number;
      retainedOldestLedger: number;
      retainedLatestLedger: number;
      reason: string;
      detectedAt: string;
    }[];
  };
  invariants: {
    settledWithoutContractLink: number;
    paidInvoicesWithoutPayment: number;
    executedWindowsWithoutTx: number;
    unknownEvents: number;
    feeDriftPayments: number;
  };
  pending: {
    escrows: number;
    subscriptionPlans: number;
    subscriptions: number;
    settlementWindows: number;
    stale: number;
  };
  feeDriftPayments: {
    count: number;
    items: {
      id: string;
      merchantId: string;
      contractPaymentId: string | null;
      txHash: string | null;
      amount: string;
      quotedFee: string;
      settledFee: string;
      settledNet: string;
    }[];
  };
}

/**
 * Unmatched projections are retried until this many attempts, after which they
 * stay visible in the consistency report but stop consuming retry slots.
 */
export const MAX_RETRY_ATTEMPTS = 20;

/** True only for the IndexedEvent unique index, not unrelated P2002 conflicts. */
export function isDuplicateEventError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
    return false;
  }
  const target = error.meta?.target;
  const fields = Array.isArray(target)
    ? target.map(String)
    : typeof target === "string"
      ? target.split(/[,\s]+/)
      : [];
  return ["contractId", "txHash", "eventIndex"].every((field) => fields.includes(field));
}

/**
 * Ingests Soroban contract events into Postgres.
 *
 * Each event is persisted and projected inside one transaction, so a crash can
 * never leave an event recorded without its domain update (or vice versa).
 * Idempotency comes from the unique (contractId, txHash, eventIndex) indexes
 * on both the hot and archive tables. Event-scoped advisory locks serialize
 * replay against archival, and archived identities are counted as skipped.
 */
export class Indexer {
  private readonly server: Pick<ResilientRpcClient, "getEvents">;
  private readonly log: (message: string) => void;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly options: IndexerOptions,
  ) {
    this.server = new ResilientRpcClient({
      rpcUrls: options.rpcUrls?.length ? options.rpcUrls : [options.rpcUrl],
      ...options.rpc,
    });
    this.log = options.logger ?? ((message) => console.log(`[indexer] ${message}`));
  }

  get rpcUrls(): readonly string[] {
    return this.options.rpcUrls?.length ? this.options.rpcUrls : [this.options.rpcUrl];
  }

  get lastRpcEndpoint(): string | null {
    return this.server instanceof ResilientRpcClient ? this.server.lastEndpoint : null;
  }

  rpcHealth(): RpcHealthReport | null {
    return this.server instanceof ResilientRpcClient ? this.server.getHealth() : null;
  }

  async runOnce(): Promise<IngestResult[]> {
    const retry = await this.retryFailures();
    if (retry.retried > 0) {
      this.log(
        `retried=${retry.retried} resolved=${retry.resolved} still_failing=${retry.stillFailing}`,
      );
    }
    const results: IngestResult[] = [];
    for (const [name, contractId] of Object.entries(this.options.contracts)) {
      const contractName = name as ContractName;
      if (!contractId) {
        results.push({
          contract: contractName,
          contractId: "",
          status: "skipped",
          fetched: 0,
          inserted: 0,
          skipped: 0,
          applied: 0,
          failed: 0,
          lastLedger: 0,
        });
        continue;
      }
      try {
        results.push(await this.ingestContract(contractName, contractId));
      } catch (error) {
        // One contract's failure must not stall the others: record it and move
        // on. The failed contract keeps its old checkpoint, so the next tick
        // retries from the last successfully applied event.
        const message = safeErrorMessage(error);
        this.log(
          `${contractName} (${contractId}): ingestion failed: ${message}; continuing with remaining contracts`,
        );
        const lastLedger = await this.currentCheckpointLedger(contractId);
        results.push({
          contract: contractName,
          contractId,
          status: "failed",
          fetched: 0,
          inserted: 0,
          skipped: 0,
          applied: 0,
          failed: 0,
          lastLedger: lastLedger ?? this.options.startLedger,
          error: message,
        });
      }
    }
    return results;
  }

  /**
   * Persists notifications collected inside a committed projection transaction.
   * Every draft is best-effort: notification failures are logged and never
   * roll back a projection or stop the checkpoint from advancing.
   */
  private async emitNotifications(drafts: NotificationInput[]): Promise<void> {
    if (drafts.length === 0) return;
    const seen = new Set<string>();
    for (const draft of drafts) {
      if (draft.dedupeKey) {
        if (seen.has(draft.dedupeKey)) continue;
        seen.add(draft.dedupeKey);
      }
      try {
        const result = await createNotification(this.prisma, draft);
        if (result.skipped && !result.deduped) {
          this.log(`notification ${draft.type} was skipped`);
        }
      } catch (error) {
        this.log(`notification ${draft.type} failed: ${safeErrorMessage(error)}`);
      }
    }
  }

  /** Last durable ledger for a contract, without letting a lookup error escape. */
  private async currentCheckpointLedger(contractId: string): Promise<number | null> {
    try {
      const checkpoint = await this.prisma.indexerCheckpoint.findUnique({
        where: { contractId },
      });
      return checkpoint?.lastLedger ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Re-applies projections that previously could not be matched. This is safe
   * because projections only mutate rows they can identify unambiguously; a
   * second success is impossible once the row is linked.
   */
  async retryFailures(limit = 50): Promise<RetryResult> {
    const rows = await this.prisma.indexerFailure.findMany({
      where: {
        resolvedAt: null,
        projection: { not: Prisma.DbNull },
        attempts: { lt: MAX_RETRY_ATTEMPTS },
      },
      // Rotate by last attempt so a permanently failing older row cannot
      // monopolise every retry batch and starve newer failures.
      orderBy: { updatedAt: "asc" },
      take: limit,
    });
    let resolved = 0;
    for (const row of rows) {
      const projection = row.projection as unknown as Projection;
      const drafts: NotificationInput[] = [];
      const webhookDrafts: WebhookDraft[] = [];
      try {
        const applied = await this.prisma.$transaction(async (tx) => {
          const didApply = await applyProjection(
            tx,
            projection,
            (draft) => drafts.push(draft),
            undefined,
            (draft) => webhookDrafts.push(draft),
          );
          if (didApply) {
            for (const draft of webhookDrafts) await createWebhookDeliveries(tx, draft);
          }
          return didApply;
        });
        if (applied) {
          await this.emitNotifications(drafts);
          await this.prisma.indexerFailure.update({
            where: { id: row.id },
            data: { resolvedAt: new Date(), attempts: { increment: 1 }, reason: "resolved on retry" },
          });
          resolved += 1;
        } else {
          await this.prisma.indexerFailure.update({
            where: { id: row.id },
            data: { attempts: { increment: 1 } },
          });
        }
      } catch (error) {
        await this.prisma.indexerFailure.update({
          where: { id: row.id },
          data: {
            attempts: { increment: 1 },
            reason: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
    return { retried: rows.length, resolved, stillFailing: rows.length - resolved };
  }

  async ingestContract(name: ContractName, contractId: string): Promise<IngestResult> {
    const checkpoint = await this.prisma.indexerCheckpoint.findUnique({
      where: { contractId },
    });
    const startLedger = Math.max(
      checkpoint?.lastLedger ?? this.options.startLedger,
      this.options.startLedger,
    );
    const filters = [{ type: "contract" as const, contractIds: [contractId] }];

    // Cursor mode can resume in the middle of a ledger. If the RPC provider has
    // already pruned that cursor, fall back to the last fully processed ledger;
    // duplicate records are skipped by the unique event index.
    let response: rpc.Api.GetEventsResponse;
    let usedCursor = Boolean(checkpoint?.cursor);
    if (checkpoint?.cursor) {
      try {
        response = await this.server.getEvents({
          cursor: checkpoint.cursor,
          filters,
          limit: this.options.batchSize,
        });
      } catch (error) {
        this.log(
          `${contractId}: cursor ${checkpoint.cursor} rejected (${describeError(error)}); resuming from ledger ${startLedger}`,
        );
        usedCursor = false;
        response = await this.fetchFromLedger(contractId, startLedger, filters);
      }
    } else {
      response = await this.fetchFromLedger(contractId, startLedger, filters);
    }

    const events = response.events ?? [];
    let inserted = 0;
    let skipped = 0;
    let applied = 0;
    let failed = 0;
    let lastLedger = checkpoint?.lastLedger ?? startLedger;

    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]!;
      const eventIndex = event.id ?? `${event.txHash}:${index}`;
      const raw: RawEvent = {
        contractId,
        ledger: event.ledger,
        txHash: event.txHash,
        topics: event.topic,
        value: event.value,
        pagingToken: event.id,
        ledgerClosedAt: event.ledgerClosedAt,
      };
      const decoded = decodeEvent(raw);
      const malformed = decoded.kind === "unknown" || decoded.data === null;
      let projection: Projection | null = null;
      let planError: string | null = null;
      if (!malformed) {
        try {
          projection = planEvent(name, decoded);
        } catch (cause) {
          planError = cause instanceof Error ? cause.message : String(cause);
        }
      }

      const drafts: NotificationInput[] = [];
      const eventLockKey = `${event.txHash}:${eventIndex}`;
      const webhookDrafts: WebhookDraft[] = [];
      try {
        const outcome = await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${contractId}), hashtext(${eventLockKey}))`;
          const archived = await tx.indexedEventArchive.findUnique({
            where: {
              contractId_txHash_eventIndex: {
                contractId,
                txHash: event.txHash,
                eventIndex,
              },
            },
            select: { id: true },
          });
          if (archived) return { didApply: false, archived: true };
          await tx.indexedEvent.create({
            data: {
              contractId,
              ledger: event.ledger,
              txHash: event.txHash,
              eventIndex,
              kind: decoded.kind,
              payload: eventPayload(decoded) as Prisma.InputJsonValue,
            },
          });
          if (malformed || planError) {
            await tx.indexerFailure.create({
              data: {
                contractId,
                eventIndex,
                txHash: event.txHash,
                ledger: event.ledger,
                kind: decoded.kind,
                reason: malformed ? "event could not be decoded" : `projection planning failed: ${planError}`,
              },
            });
            return { didApply: false, archived: false };
          }
          if (!projection) return { didApply: false, archived: false };
          let rejection: string | null = null;
          const didApply = await applyProjection(
            tx,
            projection,
            (draft) => drafts.push(draft),
            (reason) => {
              rejection = reason;
            },
            (draft) => webhookDrafts.push(draft),
          );
          if (!didApply) {
            await tx.indexerFailure.create({
              data: {
                contractId,
                eventIndex,
                txHash: event.txHash,
                ledger: event.ledger,
                kind: decoded.kind,
                reason: rejection ?? "projection could not match a unique local record",
                projection: projection as unknown as Prisma.InputJsonValue,
              },
            });
          } else {
            for (const draft of webhookDrafts) await createWebhookDeliveries(tx, draft);
          }
          return { didApply, archived: false };
        });
        if (outcome.archived) {
          skipped += 1;
          lastLedger = Math.max(lastLedger, event.ledger);
          continue;
        }
        const didApply = outcome.didApply;
        if (didApply) await this.emitNotifications(drafts);
        inserted += 1;
        if (didApply) {
          applied += 1;
          await this.prisma.indexerFailure.updateMany({
            where: { contractId, eventIndex, resolvedAt: null },
            data: { resolvedAt: new Date(), reason: "resolved by later application" },
          });
        } else if (malformed || planError || projection) {
          failed += 1;
        }
      } catch (error) {
        if (isDuplicateEventError(error)) {
          skipped += 1;
          continue;
        }
        // Domain unique conflicts (for example a txHash already linked to a
        // different payment) must stop the pass so the checkpoint is not
        // advanced past an event that was never applied.
        throw error;
      }
      lastLedger = Math.max(lastLedger, event.ledger);
    }

    // A partial page means the node reached the tip of the event stream and we
    // can checkpoint past empty ranges. A full page keeps the last processed
    // ledger, because more events may follow in the same ledger.
    const latestLedger =
      events.length < this.options.batchSize && typeof response.latestLedger === "number"
        ? response.latestLedger
        : lastLedger;
    lastLedger = Math.max(lastLedger, latestLedger);

    const nextCursor =
      typeof response.cursor === "string" && response.cursor.length > 0
        ? response.cursor
        : checkpoint?.cursor ?? null;
    const checkpointBefore = checkpoint?.lastLedger ?? this.options.startLedger;
    if (
      events.length > 0 ||
      lastLedger > checkpointBefore ||
      nextCursor !== (checkpoint?.cursor ?? null)
    ) {
      await this.saveCheckpoint(contractId, checkpoint, { lastLedger, cursor: nextCursor });
    }

    if (inserted > 0 || skipped > 0) {
      this.log(
        `${contractId}: fetched=${events.length} inserted=${inserted} skipped=${skipped} applied=${applied} mode=${usedCursor ? "cursor" : "ledger"}`,
      );
    }
    return {
      contract: name,
      contractId,
      status: "succeeded",
      fetched: events.length,
      inserted,
      skipped,
      applied,
      failed,
      lastLedger,
    };
  }

  /**
   * Writes a checkpoint only if the row is still the one this pass started
   * from, so a slow or former leader cannot move a newer cursor backwards.
   */
  private async saveCheckpoint(
    contractId: string,
    previous: { lastLedger: number; cursor: string | null } | null,
    next: { lastLedger: number; cursor: string | null },
  ): Promise<void> {
    if (!previous) {
      await this.prisma.indexerCheckpoint.createMany({
        data: [{ contractId, ...next }],
        skipDuplicates: true,
      });
      return;
    }
    const { count } = await this.prisma.indexerCheckpoint.updateMany({
      where: { contractId, lastLedger: previous.lastLedger, cursor: previous.cursor },
      data: next,
    });
    if (count === 0) this.log(`${contractId}: checkpoint changed by another writer; keeping it`);
  }

  /**
   * Fetches from a ledger, clamping to the RPC provider's retention window.
   * A brand-new deployment that starts at ledger 1 (or long after a cursor
   * expired) would otherwise fail forever: Soroban RPC only retains a recent
   * range, and events older than it are already pruned. Starting at the oldest
   * retained ledger keeps the indexer making progress instead of erroring.
   */
  private async fetchFromLedger(
    contractId: string,
    startLedger: number,
    filters: rpc.Api.EventFilter[],
  ): Promise<rpc.Api.GetEventsResponse> {
    try {
      return await this.server.getEvents({ startLedger, filters, limit: this.options.batchSize });
    } catch (error) {
      const range = retainedLedgerRange(describeError(error));
      if (!range || range.oldest <= startLedger) throw error;
      const reason = `startLedger ${startLedger} is outside the retained range ${range.oldest}-${range.latest}; resumed from ${range.oldest}`;
      this.log(`${contractId}: ${reason}`);
      const gapModel =
        "indexerGap" in this.prisma && this.prisma.indexerGap ? this.prisma.indexerGap : undefined;
      if (gapModel) {
        await gapModel.upsert({
          where: {
            contractId_requestedStartLedger_retainedOldestLedger: {
              contractId,
              requestedStartLedger: startLedger,
              retainedOldestLedger: range.oldest,
            },
          },
          create: {
            contractId,
            requestedStartLedger: startLedger,
            retainedOldestLedger: range.oldest,
            retainedLatestLedger: range.latest,
            reason,
          },
          update: {
            retainedLatestLedger: range.latest,
          },
        });
      }
      return await this.server.getEvents({
        startLedger: range.oldest,
        filters,
        limit: this.options.batchSize,
      });
    }
  }

  /**
   * Resolves or acknowledges a recorded RPC retention history gap (#123).
   */
  async resolveGap(gapId: string, actor: string, note?: string) {
    return this.prisma.indexerGap.update({
      where: { id: gapId },
      data: {
        resolvedAt: new Date(),
        resolvedBy: actor,
        resolutionNote: note ?? null,
      },
    });
  }

  /**
   * Resets a contract's durable cursor to an earlier ledger so the next pass
   * re-fetches history. Replayed events are deduplicated by the unique
   * (contractId, txHash, eventIndex) index, so projections are not applied
   * twice.
   */
  async resetCheckpoint(
    name: ContractName,
    fromLedger?: number,
  ): Promise<{ contractId: string; lastLedger: number }> {
    const contractId = this.options.contracts[name];
    if (!contractId) throw new Error(`contract ${name} is not configured`);
    const lastLedger = Math.max(0, Math.floor(fromLedger ?? this.options.startLedger));
    await this.prisma.indexerCheckpoint.upsert({
      where: { contractId },
      create: { contractId, lastLedger, cursor: null },
      update: { lastLedger, cursor: null },
    });
    return { contractId, lastLedger };
  }

  /**
   * Historical replay bounded to `maxPages` RPC pages so it fits inside a
   * serverless request. Call it again to continue from the advanced cursor;
   * `done` is true once a final partial page has been processed.
   */
  async replay(
    name: ContractName,
    options: { fromLedger?: number; maxPages?: number } = {},
  ): Promise<ReplayResult> {
    const contractId = this.options.contracts[name];
    if (!contractId) throw new Error(`contract ${name} is not configured`);
    // An explicit fromLedger rewinds the cursor. Without one, continue from the
    // persisted checkpoint: the first call starts at startLedger, later calls
    // resume where the previous bounded page left off instead of restarting.
    let fromLedger: number;
    const existing = await this.prisma.indexerCheckpoint.findUnique({
      where: { contractId },
    });
    if (options.fromLedger !== undefined) {
      const target = Math.max(0, Math.floor(options.fromLedger));
      if (!existing || existing.lastLedger !== target || existing.cursor !== null) {
        fromLedger = (await this.resetCheckpoint(name, target)).lastLedger;
      } else {
        fromLedger = target;
      }
    } else if (!existing) {
      fromLedger = (await this.resetCheckpoint(name)).lastLedger;
    } else {
      fromLedger = existing.lastLedger;
    }
    const maxPages = Math.min(Math.max(Math.floor(options.maxPages ?? 10), 1), 100);
    const totals = { fetched: 0, inserted: 0, skipped: 0, applied: 0, failed: 0 };
    let pages = 0;
    let lastLedger = fromLedger;
    let done = false;
    while (pages < maxPages) {
      const result = await this.ingestContract(name, contractId);
      pages += 1;
      totals.fetched += result.fetched;
      totals.inserted += result.inserted;
      totals.skipped += result.skipped;
      totals.applied += result.applied;
      totals.failed += result.failed;
      lastLedger = result.lastLedger;
      if (result.fetched < this.options.batchSize) {
        done = true;
        break;
      }
    }
    this.log(
      `${contractId}: replay from ${fromLedger} pages=${pages} fetched=${totals.fetched} inserted=${totals.inserted} skipped=${totals.skipped}`,
    );
    return {
      contractId,
      fromLedger,
      pages,
      ...totals,
      lastLedger,
      done,
    };
  }

  /**
   * Compares durable indexer state with the operational projection. This is a
   * read-only report; it never mutates rows or contacts Soroban.
   */
  async consistency(staleAfterMinutes = 30): Promise<ConsistencyReport> {
    const now = Date.now();
    const configured = new Map(
      Object.entries(this.options.contracts).filter(
        (entry): entry is [string, string] => Boolean(entry[1]),
      ),
    );
    const gapModel =
      "indexerGap" in this.prisma && this.prisma.indexerGap ? this.prisma.indexerGap : undefined;
    const [
      checkpoints,
      activeByKind,
      archivedByKind,
      activeRange,
      archivedRange,
      failures,
      attempts,
      settledWithoutLink,
      paidWithoutPayment,
      executedWithoutTx,
      feeDriftCount,
      feeDriftRows,
      unresolvedGaps,
      pendingEscrows,
      pendingPlans,
      pendingSubscriptions,
      pendingWindows,
      stalePending,
    ] =
      await Promise.all([
        this.prisma.indexerCheckpoint.findMany({ orderBy: { contractId: "asc" } }),
        this.prisma.indexedEvent.groupBy({ by: ["kind"], _count: { _all: true } }),
        this.prisma.indexedEventArchive.groupBy({ by: ["kind"], _count: { _all: true } }),
        this.prisma.indexedEvent.aggregate({
          _count: { _all: true },
          _min: { ledger: true },
          _max: { ledger: true },
        }),
        this.prisma.indexedEventArchive.aggregate({
          _count: { _all: true },
          _min: { ledger: true },
          _max: { ledger: true },
        }),
        this.prisma.indexerFailure.findMany({
          where: { resolvedAt: null },
          orderBy: { createdAt: "asc" },
          select: { createdAt: true, attempts: true },
        }),
        this.prisma.indexerFailure.aggregate({
          where: { resolvedAt: null },
          _max: { attempts: true },
        }),
        this.prisma.payment.count({
          where: {
            status: { in: ["SETTLED", "PARTIALLY_REFUNDED", "REFUNDED"] },
            OR: [{ txHash: null }, { contractPaymentId: null }],
          },
        }),
        this.prisma.invoice.count({ where: { status: "PAID", paymentId: null } }),
        this.prisma.settlementWindow.count({ where: { status: "EXECUTED", txHash: null } }),
        this.prisma.payment.count({ where: { feeDrift: true } }),
        this.prisma.payment.findMany({
          where: { feeDrift: true },
          orderBy: [{ settledAt: "desc" }, { id: "desc" }],
          take: 20,
          select: {
            id: true,
            merchantId: true,
            contractPaymentId: true,
            txHash: true,
            amount: true,
            quotedFee: true,
            fee: true,
            net: true,
          },
        }),
        gapModel
          ? gapModel.findMany({
              where: { resolvedAt: null },
              orderBy: { detectedAt: "asc" },
              take: 50,
            })
          : Promise.resolve([]),
        countOptional(this.prisma.escrow, { status: "CREATED", contractEscrowId: null }),
        countOptional(this.prisma.subscriptionPlan, { active: false, planIdOnChain: null }),
        countOptional(this.prisma.subscription, { status: "PENDING", contractSubId: null }),
        countOptional(this.prisma.settlementWindow, { status: "PENDING", windowIdOnChain: null }),
        countOptional(this.prisma.escrow, {
          status: "CREATED",
          contractEscrowId: null,
          createdAt: { lt: new Date(now - staleAfterMinutes * 60_000) },
        }).then(async (escrows) =>
          escrows +
            (await countOptional(this.prisma.subscriptionPlan, {
              active: false,
              planIdOnChain: null,
              createdAt: { lt: new Date(now - staleAfterMinutes * 60_000) },
            })) +
            (await countOptional(this.prisma.subscription, {
              status: "PENDING",
              contractSubId: null,
              createdAt: { lt: new Date(now - staleAfterMinutes * 60_000) },
            })) +
            (await countOptional(this.prisma.settlementWindow, {
              status: "PENDING",
              windowIdOnChain: null,
              createdAt: { lt: new Date(now - staleAfterMinutes * 60_000) },
            })),
        ),
      ]);

    const byKindCounts = new Map<string, number>();
    for (const row of [...activeByKind, ...archivedByKind]) {
      byKindCounts.set(row.kind, (byKindCounts.get(row.kind) ?? 0) + row._count._all);
    }
    const byKind = [...byKindCounts].map(([kind, count]) => ({
      kind,
      _count: { _all: count },
    }));
    const oldestLedgers = [activeRange._min.ledger, archivedRange._min.ledger].filter(
      (ledger): ledger is number => ledger !== null,
    );
    const latestLedgers = [activeRange._max.ledger, archivedRange._max.ledger].filter(
      (ledger): ledger is number => ledger !== null,
    );
    const unknownEvents = byKindCounts.get("unknown") ?? 0;
    const checkpointById = new Map(checkpoints.map((row) => [row.contractId, row]));
    const contractIds = new Set([...configured.values(), ...checkpoints.map((row) => row.contractId)]);
    const contracts = [...contractIds].sort().map((contractId) => {
      const checkpoint = checkpointById.get(contractId);
      const lagMinutes = checkpoint
        ? Math.max(0, Math.floor((now - checkpoint.updatedAt.getTime()) / 60_000))
        : null;
      return {
        contractId,
        configured: [...configured.values()].includes(contractId),
        lastLedger: checkpoint?.lastLedger ?? null,
        cursor: checkpoint?.cursor ?? null,
        lagMinutes,
        stale: lagMinutes === null || lagMinutes > staleAfterMinutes,
      };
    });

    const invariants = {
      settledWithoutContractLink: settledWithoutLink,
      paidInvoicesWithoutPayment: paidWithoutPayment,
      executedWindowsWithoutTx: executedWithoutTx,
      unknownEvents,
      feeDriftPayments: feeDriftCount,
    };
    const stale = contracts.some((entry) => entry.configured && entry.stale);
    return {
      generatedAt: new Date(now).toISOString(),
      ok:
        !stale &&
        failures.length === 0 &&
        unresolvedGaps.length === 0 &&
        feeDriftCount === 0 &&
        Object.values(invariants).every((value) => value === 0),
      contracts,
      events: {
        total: activeRange._count._all + archivedRange._count._all,
        byKind: Object.fromEntries(byKind.map((row) => [row.kind, row._count._all])),
        oldestLedger: oldestLedgers.length > 0 ? Math.min(...oldestLedgers) : null,
        latestLedger: latestLedgers.length > 0 ? Math.max(...latestLedgers) : null,
      },
      failures: {
        unresolved: failures.length,
        oldestUnresolvedAt: failures[0]?.createdAt.toISOString() ?? null,
        maxAttempts: attempts._max.attempts ?? 0,
      },
      gaps: {
        unresolved: unresolvedGaps.length,
        oldestDetectedAt: unresolvedGaps[0]?.detectedAt.toISOString() ?? null,
        items: unresolvedGaps.map((gap) => ({
          id: gap.id,
          contractId: gap.contractId,
          requestedStartLedger: gap.requestedStartLedger,
          retainedOldestLedger: gap.retainedOldestLedger,
          retainedLatestLedger: gap.retainedLatestLedger,
          reason: gap.reason,
          detectedAt: gap.detectedAt.toISOString(),
        })),
      },
      invariants,
      pending: {
        escrows: pendingEscrows,
        subscriptionPlans: pendingPlans,
        subscriptions: pendingSubscriptions,
        settlementWindows: pendingWindows,
        stale: stalePending,
      },
      feeDriftPayments: {
        count: feeDriftCount,
        items: feeDriftRows.map((row) => ({
          id: row.id,
          merchantId: row.merchantId,
          contractPaymentId: row.contractPaymentId?.toString() ?? null,
          txHash: row.txHash,
          amount: row.amount.toString(),
          quotedFee: row.quotedFee?.toString() ?? "unknown",
          settledFee: row.fee.toString(),
          settledNet: row.net.toString(),
        })),
      },
    };
  }

  /** Compares indexed totals with the operational ledger for one merchant. */
  async reconcile(merchantId: string): Promise<ReconcileResult> {
    const merchant = await this.prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { registryId: true },
    });
    const [liveIndexedEvents, archivedIndexedEvents, settledPayments, linkedPayments, pendingPayments] =
      await Promise.all([
      merchant?.registryId
        ? this.prisma.indexedEvent.count({
            where: {
              kind: "payment",
              payload: { path: ["data", "1"], equals: merchant.registryId.toString() },
            },
          })
        : Promise.resolve(0),
      merchant?.registryId
        ? this.prisma.indexedEventArchive.count({
            where: {
              kind: "payment",
              payload: { path: ["data", "1"], equals: merchant.registryId.toString() },
            },
          })
        : Promise.resolve(0),
      this.prisma.payment.count({ where: { merchantId, status: "SETTLED" } }),
      this.prisma.payment.count({
        where: { merchantId, contractPaymentId: { not: null } },
      }),
      this.prisma.payment.count({ where: { merchantId, status: "PENDING" } }),
      ]);
    return {
      indexedEvents: liveIndexedEvents + archivedIndexedEvents,
      settledPayments,
      linkedPayments,
      pendingPayments,
    };
  }
}

function countOptional(model: unknown, where: Record<string, unknown>): Promise<number> {
  const count = (
    model as { count?: (args: { where: Record<string, unknown> }) => Promise<number> } | undefined
  )?.count;
  if (typeof count !== "function") return Promise.resolve(0);
  return count.call(model, { where }).catch(() => 0);
}

function single<T>(rows: T[]): T | null {
  return rows.length === 1 ? rows[0]! : null;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

/** Bounds and scrubs upstream error text before it reaches logs or health. */
export function safeErrorMessage(error: unknown, maxLength = 300): string {
  const message = describeError(error)
    .replace(/\/\/[^/\s@]+@/g, "//***@")
    .replace(/\s+/g, " ")
    .trim();
  if (message.length === 0) return "unknown error";
  return message.length > maxLength ? `${message.slice(0, maxLength - 1)}…` : message;
}

/** Parses Soroban RPC's "startLedger must be within the ledger range: A - B". */
export function retainedLedgerRange(message: string): { oldest: number; latest: number } | null {
  const match = /ledger range:\s*(\d+)\s*-\s*(\d+)/.exec(message);
  if (!match) return null;
  const oldest = Number(match[1]);
  const latest = Number(match[2]);
  if (!Number.isFinite(oldest) || !Number.isFinite(latest)) return null;
  return { oldest, latest };
}

export type NotificationCollector = (draft: NotificationInput) => void;

async function applyPaymentSettled(
  tx: Prisma.TransactionClient,
  p: Extract<Projection, { type: "payment.settled" }>,
  notify?: NotificationCollector,
  reject?: (reason: string) => void,
  webhook?: WebhookCollector,
): Promise<boolean> {
  const fail = (reason: string): false => {
    reject?.(reason);
    return false;
  };
  if (!p.amount) return fail("payment event is missing amount");
  if (!p.token) {
    return fail(
      "legacy payment event is missing token; confirm through the API before projecting settlement",
    );
  }
  const amount = BigInt(p.amount);
  const contractPaymentId = BigInt(p.contractPaymentId);
  const merchant = p.contractMerchantId
    ? await tx.merchant.findFirst({ where: { registryId: BigInt(p.contractMerchantId) } })
    : null;
  if (p.contractMerchantId && !merchant) {
    return fail(`merchant registry id ${p.contractMerchantId} is not projected locally`);
  }

  let payment = await tx.payment.findFirst({
    where: { OR: [{ contractPaymentId }, { txHash: p.txHash }] },
  });

  if (!payment) {
    const candidateWhere: Prisma.PaymentWhereInput = {
      status: "PENDING",
      txHash: null,
      amount,
      ...(p.payer ? { payerAddress: p.payer } : {}),
      ...(merchant ? { merchantId: merchant.id } : {}),
    };
    const candidates = await tx.payment.findMany({
      where: { ...candidateWhere, token: p.token },
      take: 2,
      orderBy: { createdAt: "asc" },
    });
    if (candidates.length === 0) {
      const mismatched = await tx.payment.findFirst({
        where: candidateWhere,
        orderBy: { createdAt: "asc" },
      });
      if (mismatched) {
        return fail(
          `payment token mismatch: event token ${p.token} does not match local payment token ${mismatched.token}`,
        );
      }
    }
    payment = single(candidates);
  }
  if (!payment) {
    return fail(
      `no unique local payment matches event paymentId=${p.contractPaymentId} merchant=${p.contractMerchantId ?? "unknown"} amount=${p.amount} token=${p.token}`,
    );
  }
  if (payment.token !== p.token) {
    return fail(
      `payment token mismatch: event token ${p.token} does not match local payment token ${payment.token}`,
    );
  }
  if (payment.amount !== amount) {
    return fail(
      `payment amount mismatch: event amount ${p.amount} does not match local payment amount ${payment.amount.toString()}`,
    );
  }
  if (p.payer && payment.payerAddress !== p.payer) {
    return fail("payment payer does not match the local payment");
  }
  if (merchant && payment.merchantId !== merchant.id) {
    return fail("payment merchant does not match the event registry merchant");
  }

  // A settled payment must never be re-pointed at a different transaction.
  if (payment.status === "SETTLED" && payment.txHash !== p.txHash) return false;

  const alreadyLinked = await tx.payment.findUnique({ where: { contractPaymentId } });
  if (alreadyLinked && alreadyLinked.id !== payment.id) {
    return fail("contract payment id is already linked to another local payment");
  }

  const fee = p.fee ? BigInt(p.fee) : payment.fee;
  const feeDrift =
    (payment.quotedFee ?? payment.fee) !== fee || payment.net !== amount - fee;
  if (payment.status !== "SETTLED") {
    payment = await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: "SETTLED",
        txHash: p.txHash,
        ledger: p.ledger,
        contractPaymentId,
        contractMerchantId: p.contractMerchantId
          ? BigInt(p.contractMerchantId)
          : payment.contractMerchantId,
        fee,
        net: amount - fee,
        feeDrift,
        settledAt: payment.settledAt ?? new Date(),
      },
    });
  }

  webhook?.({
    merchantId: payment.merchantId,
    event: "payment.settled",
    dedupeKey: `${payment.id}:${p.txHash}`,
    payload: {
      paymentId: payment.id,
      merchantId: payment.merchantId,
      txHash: p.txHash,
      contractPaymentId: contractPaymentId.toString(),
      ledger: p.ledger,
      feeDrift,
      settledAt: payment.settledAt ?? new Date(),
      amount: amount.toString(),
      fee: fee.toString(),
      net: payment.net.toString(),
    },
  });

  notify?.({
    type: "payment.settled",
    title: "Payment settled",
    body: `Payment ${payment.id} settled for ${amount.toString()} base units.`,
    merchantId: payment.merchantId,
    entityType: "Payment",
    entityId: payment.id,
    metadata: {
      paymentId: payment.id,
      merchantId: payment.merchantId,
      txHash: p.txHash,
      contractPaymentId: contractPaymentId.toString(),
      ledger: p.ledger,
      amount: amount.toString(),
      fee: fee.toString(),
      net: payment.net.toString(),
    },
    dedupeKey: `payment.settled:${payment.id}:${p.txHash}`,
  });

  // The event token matched above, so invoice ownership is checked against the
  // verified local payment row. This prevents a merchant-chosen memo from
  // settling another merchant's public invoice, including in a different token.
  const eventTime =
    p.eventTime && !Number.isNaN(Date.parse(p.eventTime)) ? new Date(p.eventTime) : null;
  const invoiceEligibility = eventTime
    ? {
        OR: [
          { status: "OPEN" as const },
          { status: "EXPIRED" as const, dueAt: { gte: eventTime } },
        ],
      }
    : { status: "OPEN" as const };
  if (payment.memo) {
    await tx.invoice.updateMany({
      where: {
        number: payment.memo,
        merchantId: payment.merchantId,
        token: payment.token,
        amount,
        paymentId: null,
        ...invoiceEligibility,
      },
      data: {
        status: "PAID",
        paidAt: eventTime ?? new Date(),
        paymentId: payment.id,
        contractPaymentId,
        txHash: p.txHash,
      },
    });
  }
  await tx.invoice.updateMany({
    where: {
      contractPaymentId,
      merchantId: payment.merchantId,
      token: payment.token,
      amount,
      paymentId: null,
      ...invoiceEligibility,
    },
    data: {
      status: "PAID",
      paidAt: eventTime ?? new Date(),
      paymentId: payment.id,
      txHash: p.txHash,
    },
  });

  if (typeof tx.invoice.findMany === "function") {
    const invoices = await tx.invoice.findMany({
      where: {
        txHash: p.txHash,
        paymentId: payment.id,
        merchantId: payment.merchantId,
      },
      select: { id: true, number: true, merchantId: true, amount: true },
    });
    for (const invoice of invoices) {
      webhook?.({
        merchantId: invoice.merchantId,
        event: "invoice.paid",
        dedupeKey: `${invoice.id}:${p.txHash}`,
        payload: {
          invoiceId: invoice.id,
          number: invoice.number,
          merchantId: invoice.merchantId,
          amount: invoice.amount.toString(),
          paymentId: payment.id,
          txHash: p.txHash,
        },
      });
      notify?.({
        type: "invoice.paid",
        title: "Invoice paid",
        body: `Invoice ${invoice.number} was paid in full.`,
        merchantId: invoice.merchantId,
        entityType: "Invoice",
        entityId: invoice.id,
        metadata: {
          invoiceId: invoice.id,
          number: invoice.number,
          merchantId: invoice.merchantId,
          amount: invoice.amount.toString(),
          paymentId: payment.id,
          txHash: p.txHash,
        },
        dedupeKey: `invoice.paid:${invoice.id}:${p.txHash}`,
      });
    }
  }
  return true;
}

export async function applyProjection(
  tx: Prisma.TransactionClient,
  projection: Projection,
  notify?: NotificationCollector,
  reject?: (reason: string) => void,
  webhook?: WebhookCollector,
): Promise<boolean> {
  switch (projection.type) {
    case "payment.settled":
      return applyPaymentSettled(tx, projection, notify, reject, webhook);

    case "payment.refunded": {
      const payment = await tx.payment.findUnique({
        where: { contractPaymentId: BigInt(projection.contractPaymentId) },
      });
      if (!payment) return false;
      const refunded = BigInt(projection.refunded);
      // Cumulative refunds only grow; a replayed older event must not lower
      // the recorded total or un-refund a payment.
      if (refunded < payment.refunded) return true;
      const status = refunded >= payment.net ? "REFUNDED" : "PARTIALLY_REFUNDED";
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          refunded,
          status,
        },
      });
      webhook?.({
        merchantId: payment.merchantId,
        event: "payment.refunded",
        dedupeKey: `${payment.id}:${projection.txHash}`,
        payload: {
          paymentId: payment.id,
          merchantId: payment.merchantId,
          contractPaymentId: projection.contractPaymentId,
          refunded: refunded.toString(),
          amount: payment.net.toString(),
          status,
          txHash: projection.txHash,
        },
      });
      return true;
    }

    case "refund.requested": {
      const payment = await tx.payment.findUnique({
        where: { contractPaymentId: BigInt(projection.contractPaymentId) },
      });
      if (!payment) return false;
      const refund = single(
        await tx.refund.findMany({
          where: {
            paymentId: payment.id,
            status: "PENDING",
            contractRefundId: null,
            ...(projection.amount ? { amount: BigInt(projection.amount) } : {}),
          },
          take: 2,
          orderBy: { createdAt: "asc" },
        }),
      );
      if (!refund) return false;
      await tx.refund.update({
        where: { id: refund.id },
        data: {
          contractRefundId: BigInt(projection.contractRefundId),
          txHash: projection.txHash,
        },
      });
      notify?.({
        type: "refund.requested",
        title: "Refund requested",
        body: `A refund of ${refund.amount.toString()} was requested for payment ${refund.paymentId}.`,
        merchantId: refund.merchantId,
        entityType: "Refund",
        entityId: refund.id,
        metadata: {
          refundId: refund.id,
          paymentId: refund.paymentId,
          merchantId: refund.merchantId,
          amount: refund.amount.toString(),
          reason: refund.reason,
          contractRefundId: projection.contractRefundId,
          txHash: projection.txHash,
        },
        dedupeKey: `refund.requested:${refund.id}`,
      });
      webhook?.({
        merchantId: refund.merchantId,
        event: "refund.requested",
        dedupeKey: `${refund.id}:${projection.txHash}`,
        payload: {
          refundId: refund.id,
          paymentId: refund.paymentId,
          merchantId: refund.merchantId,
          amount: refund.amount.toString(),
          reason: refund.reason,
          contractRefundId: projection.contractRefundId,
          txHash: projection.txHash,
        },
      });
      return true;
    }

    case "refund.approved":
    case "refund.rejected": {
      const approved = projection.type === "refund.approved";
      const target = approved ? "EXECUTED" : "REJECTED";
      const contractRefundId = BigInt(projection.contractRefundId);
      const candidates = await tx.refund.findMany({
        where: { contractRefundId, status: { in: ["PENDING", "APPROVED"] } },
        take: 2,
      });
      const refund = single(candidates);
      const result = await tx.refund.updateMany({
        // Pending or off-chain approved refunds finalize on chain; a replayed
        // decision must not overwrite a terminal EXECUTED/REJECTED row.
        where: { contractRefundId, status: { in: ["PENDING", "APPROVED"] } },
        data: {
          status: target,
          txHash: projection.txHash,
          decidedAt: refund?.decidedAt ?? new Date(),
        },
      });
      if (result.count > 0) {
        if (refund) {
          notify?.({
            type: projection.type,
            title: approved ? "Refund approved" : "Refund rejected",
            body: `A refund of ${refund.amount.toString()} for payment ${refund.paymentId} was ${approved ? "approved" : "rejected"}.`,
            merchantId: refund.merchantId,
            entityType: "Refund",
            entityId: refund.id,
            metadata: {
              refundId: refund.id,
              paymentId: refund.paymentId,
              merchantId: refund.merchantId,
              amount: refund.amount.toString(),
              contractRefundId: projection.contractRefundId,
              txHash: projection.txHash,
            },
            dedupeKey: `${projection.type}:${refund.id}`,
          });
          if (approved) {
            webhook?.({
              merchantId: refund.merchantId,
              event: "refund.approved",
              dedupeKey: `${refund.id}:${projection.txHash}`,
              payload: {
                refundId: refund.id,
                paymentId: refund.paymentId,
                merchantId: refund.merchantId,
                amount: refund.amount.toString(),
                contractRefundId: projection.contractRefundId,
                txHash: projection.txHash,
              },
            });
          } else {
            webhook?.({
              merchantId: refund.merchantId,
              event: "refund.rejected",
              dedupeKey: `${refund.id}:${projection.txHash}`,
              payload: {
                refundId: refund.id,
                paymentId: refund.paymentId,
                merchantId: refund.merchantId,
                amount: refund.amount.toString(),
                reason: refund.reason,
                contractRefundId: projection.contractRefundId,
                txHash: projection.txHash,
              },
            });
          }
        }
        return true;
      }
      const existing = (
        await tx.refund.findMany({
          where: { contractRefundId, status: target },
          take: 1,
        })
      )[0] ?? null;
      if (existing) {
        if (approved) {
          webhook?.({
            merchantId: existing.merchantId,
            event: "refund.approved",
            dedupeKey: `${existing.id}:${projection.txHash}`,
            payload: {
              refundId: existing.id,
              paymentId: existing.paymentId,
              merchantId: existing.merchantId,
              amount: existing.amount.toString(),
              contractRefundId: projection.contractRefundId,
              txHash: projection.txHash,
            },
          });
        } else {
          webhook?.({
            merchantId: existing.merchantId,
            event: "refund.rejected",
            dedupeKey: `${existing.id}:${projection.txHash}`,
            payload: {
              refundId: existing.id,
              paymentId: existing.paymentId,
              merchantId: existing.merchantId,
              amount: existing.amount.toString(),
              reason: existing.reason,
              contractRefundId: projection.contractRefundId,
              txHash: projection.txHash,
            },
          });
        }
      }
      if (existing !== null) return true;
      const decided = await tx.refund.count({
        where: { contractRefundId, status: { in: ["EXECUTED", "REJECTED"] } },
      });
      return decided > 0;
    }

    case "escrow.created": {
      if (!projection.payer || !projection.payee || !projection.amount) return false;
      const escrow = single(
        await tx.escrow.findMany({
          where: {
            payerAddress: projection.payer,
            payeeAddress: projection.payee,
            amount: BigInt(projection.amount),
            status: "CREATED",
            contractEscrowId: null,
          },
          take: 2,
          orderBy: { createdAt: "asc" },
        }),
      );
      if (!escrow) return false;
      await tx.escrow.update({
        where: { id: escrow.id },
        data: {
          contractEscrowId: BigInt(projection.contractEscrowId),
          txHash: projection.txHash,
          status: "FUNDED",
        },
      });
      notify?.({
        type: "escrow.funded",
        title: "Escrow funded",
        body: `Escrow ${escrow.id} is now funded.`,
        merchantId: escrow.merchantId,
        entityType: "Escrow",
        entityId: escrow.id,
        metadata: {
          escrowId: escrow.id,
          merchantId: escrow.merchantId,
          payerAddress: escrow.payerAddress,
          payeeAddress: escrow.payeeAddress,
          arbiterAddress: escrow.arbiterAddress,
          amount: escrow.amount.toString(),
          contractEscrowId: projection.contractEscrowId,
          txHash: projection.txHash,
        },
        dedupeKey: `escrow.funded:${escrow.id}:${projection.txHash}`,
      });
      return true;
    }

    case "escrow.status": {
      const contractEscrowId = BigInt(projection.contractEscrowId);
      const escrow = await tx.escrow.findUnique({ where: { contractEscrowId } });
      // A dispute can resolve, but a terminal payout can never move again.
      const allowedFrom = projection.status === "DISPUTED"
        ? (["CREATED", "FUNDED"] as const)
        : (["FUNDED", "DISPUTED"] as const);
      const result = await tx.escrow.updateMany({
        where: { contractEscrowId, status: { in: [...allowedFrom] } },
        data: { status: projection.status, txHash: projection.txHash },
      });
      if (result.count > 0) {
        if (escrow) {
          const resolved = projection.resolved === true || escrow.status === "DISPUTED";
          const eventType = resolved
            ? "escrow.resolved"
            : projection.status === "RELEASED"
              ? "escrow.released"
              : projection.status === "REFUNDED"
                ? "escrow.refunded"
                : "escrow.disputed";
          const label =
            eventType === "escrow.resolved"
              ? "Escrow dispute resolved"
              : eventType === "escrow.released"
                ? "Escrow released"
                : eventType === "escrow.refunded"
                  ? "Escrow refunded"
                  : "Escrow disputed";
          notify?.({
            type: eventType,
            title: label,
            body: `Escrow ${escrow.id} moved from ${escrow.status.toLowerCase()} to ${projection.status.toLowerCase()}.`,
            merchantId: escrow.merchantId,
            entityType: "Escrow",
            entityId: escrow.id,
            metadata: {
              escrowId: escrow.id,
              merchantId: escrow.merchantId,
              contractEscrowId: projection.contractEscrowId,
              previousStatus: escrow.status,
              status: projection.status,
              resolved,
              amount: escrow.amount.toString(),
              payerAddress: escrow.payerAddress,
              payeeAddress: escrow.payeeAddress,
              arbiterAddress: escrow.arbiterAddress,
              txHash: projection.txHash,
            },
            dedupeKey: `${eventType}:${escrow.id}:${projection.txHash}`,
          });
          if (projection.status === "DISPUTED") {
            webhook?.({
              merchantId: escrow.merchantId,
              event: "escrow.disputed",
              dedupeKey: `${escrow.id}:${projection.txHash}`,
              payload: {
                escrowId: escrow.id,
                merchantId: escrow.merchantId,
                contractEscrowId: projection.contractEscrowId,
                previousStatus: escrow.status,
                status: "DISPUTED",
                resolved,
                amount: escrow.amount.toString(),
                payerAddress: escrow.payerAddress,
                payeeAddress: escrow.payeeAddress,
                arbiterAddress: escrow.arbiterAddress,
                txHash: projection.txHash,
              },
            });
          } else if (projection.status === "RELEASED") {
            webhook?.({
              merchantId: escrow.merchantId,
              event: "escrow.released",
              dedupeKey: `${escrow.id}:${projection.txHash}`,
              payload: {
                escrowId: escrow.id,
                merchantId: escrow.merchantId,
                contractEscrowId: projection.contractEscrowId,
                previousStatus: escrow.status,
                status: "RELEASED",
                resolved,
                amount: escrow.amount.toString(),
                payerAddress: escrow.payerAddress,
                payeeAddress: escrow.payeeAddress,
                arbiterAddress: escrow.arbiterAddress,
                txHash: projection.txHash,
              },
            });
          }
        }
        return true;
      }
      // An old failure for a transition that already advanced must resolve,
      // not fail forever.
      return (
        (await tx.escrow.count({
          where: {
            contractEscrowId,
            status: { in: ["RELEASED", "REFUNDED", "RESOLVED"] },
          },
        })) > 0
      );
    }

    case "invoice.created": {
      if (!projection.contractMerchantId || !projection.amount) return false;
      const merchant = await tx.merchant.findFirst({
        where: { registryId: BigInt(projection.contractMerchantId) },
      });
      if (!merchant) return false;
      const invoice = single(
        await tx.invoice.findMany({
          where: {
            merchantId: merchant.id,
            amount: BigInt(projection.amount),
            status: "OPEN",
            contractInvoiceId: null,
          },
          take: 2,
          orderBy: { createdAt: "asc" },
        }),
      );
      if (!invoice) return false;
      await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          contractInvoiceId: BigInt(projection.contractInvoiceId),
          txHash: projection.txHash,
        },
      });
      return true;
    }

    case "invoice.paid": {
      const contractInvoiceId = BigInt(projection.contractInvoiceId);
      const invoice = await tx.invoice.findUnique({ where: { contractInvoiceId } });
      if (!invoice) return false;
      let paymentId = invoice.paymentId;
      if (projection.contractPaymentId) {
        const payment = await tx.payment.findUnique({
          where: { contractPaymentId: BigInt(projection.contractPaymentId) },
        });
        if (payment) paymentId = payment.id;
      }
      await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          status: "PAID",
          paidAt: invoice.paidAt ?? new Date(),
          paymentId,
          txHash: projection.txHash,
          contractPaymentId: projection.contractPaymentId
            ? BigInt(projection.contractPaymentId)
            : invoice.contractPaymentId,
        },
      });
      notify?.({
        type: "invoice.paid",
        title: "Invoice paid",
        body: `Invoice ${invoice.number} was paid in full.`,
        merchantId: invoice.merchantId,
        entityType: "Invoice",
        entityId: invoice.id,
        metadata: {
          invoiceId: invoice.id,
          number: invoice.number,
          merchantId: invoice.merchantId,
          amount: invoice.amount.toString(),
          paymentId,
          txHash: projection.txHash,
          contractInvoiceId: projection.contractInvoiceId,
          ...(projection.contractPaymentId
            ? { contractPaymentId: projection.contractPaymentId }
            : {}),
        },
        dedupeKey: `invoice.paid:${invoice.id}:${projection.txHash}`,
      });
      webhook?.({
        merchantId: invoice.merchantId,
        event: "invoice.paid",
        dedupeKey: `${invoice.id}:${projection.txHash}`,
        payload: {
          invoiceId: invoice.id,
          number: invoice.number,
          merchantId: invoice.merchantId,
          amount: invoice.amount.toString(),
          paymentId,
          txHash: projection.txHash,
          contractInvoiceId: projection.contractInvoiceId,
          ...(projection.contractPaymentId
            ? { contractPaymentId: projection.contractPaymentId }
            : {}),
        },
      });
      return true;
    }

    case "invoice.status": {
      const contractInvoiceId = BigInt(projection.contractInvoiceId);
      const invoice = await tx.invoice.findUnique({ where: { contractInvoiceId } });
      const result = await tx.invoice.updateMany({
        // Cancellation/expiry cannot undo a settled invoice.
        where: { contractInvoiceId, status: "OPEN" },
        data: { status: projection.status, txHash: projection.txHash },
      });
      if (result.count > 0) {
        if (invoice) {
          const eventType = `invoice.${projection.status.toLowerCase()}`;
          notify?.({
            type: eventType,
            title: projection.status === "CANCELLED" ? "Invoice cancelled" : "Invoice expired",
            body: `Invoice ${invoice.number} is now ${projection.status.toLowerCase()}.`,
            merchantId: invoice.merchantId,
            entityType: "Invoice",
            entityId: invoice.id,
            metadata: {
              invoiceId: invoice.id,
              number: invoice.number,
              merchantId: invoice.merchantId,
              amount: invoice.amount.toString(),
              status: projection.status,
              contractInvoiceId: projection.contractInvoiceId,
              txHash: projection.txHash,
            },
            dedupeKey: `${eventType}:${invoice.id}`,
          });
          if (projection.status === "EXPIRED") {
            webhook?.({
              merchantId: invoice.merchantId,
              event: "invoice.expired",
              dedupeKey: invoice.id,
              payload: {
                invoiceId: invoice.id,
                number: invoice.number,
                merchantId: invoice.merchantId,
                amount: invoice.amount.toString(),
                dueAt: invoice.dueAt.toISOString(),
                status: projection.status,
                contractInvoiceId: projection.contractInvoiceId,
                txHash: projection.txHash,
              },
            });
          }
        }
        return true;
      }
      const settled = await tx.invoice.count({
        where: {
          contractInvoiceId,
          status: { in: ["PAID", "CANCELLED", "EXPIRED"] },
        },
      });
      return settled > 0;
    }

    case "plan.created": {
      if (!projection.contractMerchantId || !projection.amount) return false;
      const merchant = await tx.merchant.findFirst({
        where: { registryId: BigInt(projection.contractMerchantId) },
      });
      if (!merchant) return false;
      const plan = single(
        await tx.subscriptionPlan.findMany({
          where: {
            merchantId: merchant.id,
            amount: BigInt(projection.amount),
            planIdOnChain: null,
          },
          take: 2,
          orderBy: { createdAt: "asc" },
        }),
      );
      if (!plan) return false;
      await tx.subscriptionPlan.update({
        where: { id: plan.id },
        // The plan becomes usable only once the on-chain event links it.
        data: { planIdOnChain: BigInt(projection.planIdOnChain), active: true },
      });
      return true;
    }

    case "plan.active": {
      const result = await tx.subscriptionPlan.updateMany({
        where: { planIdOnChain: BigInt(projection.planIdOnChain) },
        data: { active: projection.active },
      });
      return result.count > 0;
    }

    case "subscription.created": {
      const plan = await tx.subscriptionPlan.findUnique({
        where: { planIdOnChain: BigInt(projection.planIdOnChain) },
      });
      if (!plan || !projection.subscriber) return false;
      const subscription = await tx.subscription.findUnique({
        where: { planId_subscriber: { planId: plan.id, subscriber: projection.subscriber } },
      });
      if (!subscription) return false;
      // Already linked, perhaps cancelled since: replaying the creation must
      // not reactivate it.
      if (subscription.contractSubId !== null) return true;
      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          contractSubId: BigInt(projection.contractSubId),
          txHash: projection.txHash,
          status: "ACTIVE",
          nextDueAt: new Date(Date.now() + plan.intervalSecs * 1000),
        },
      });
      return true;
    }

    case "subscription.charged": {
      const contractSubId = BigInt(projection.contractSubId);
      const subscription = await tx.subscription.findUnique({
        where: { contractSubId },
      });
      if (!subscription) return false;
      // A cancelled or lapsed subscription is no longer charged locally; the
      // stale charge must not extend a dead subscription.
      if (subscription.status !== "ACTIVE") return true;
      const plan = await tx.subscriptionPlan.findUnique({
        where: { id: subscription.planId },
      });
      const prepaid = subscription.prepaid - BigInt(projection.amount);
      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          cyclesCharged: subscription.cyclesCharged + Number(projection.cyclesCharged),
          prepaid: prepaid > 0n ? prepaid : 0n,
          nextDueAt: new Date(
            subscription.nextDueAt.getTime() + (plan?.intervalSecs ?? 0) * 1000,
          ),
          txHash: projection.txHash,
        },
      });
      if (plan) {
        webhook?.({
          merchantId: plan.merchantId,
          event: "subscription.charged",
          dedupeKey: `${subscription.id}:${projection.txHash}`,
          payload: {
            subscriptionId: subscription.id,
            planId: subscription.planId,
            merchantId: plan.merchantId,
            contractSubId: projection.contractSubId,
            amount: projection.amount,
            cyclesCharged: projection.cyclesCharged,
            prepaid: (prepaid > 0n ? prepaid : 0n).toString(),
            status: "ACTIVE",
            txHash: projection.txHash,
          },
        });
      }
      return true;
    }

    case "subscription.cancelled": {
      const result = await tx.subscription.updateMany({
        where: { contractSubId: BigInt(projection.contractSubId) },
        data: { status: "CANCELLED", prepaid: 0n, txHash: projection.txHash },
      });
      return result.count > 0;
    }

    case "subscription.lapsed": {
      const subscription = await tx.subscription.findUnique({
        where: { contractSubId: BigInt(projection.contractSubId) },
      });
      if (!subscription) return false;
      // Cancellation is terminal; a stale lapse replay must not reopen it.
      if (subscription.status === "CANCELLED") return true;
      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          status: "LAPSED",
          ...(projection.prepaid !== undefined ? { prepaid: BigInt(projection.prepaid) } : {}),
          txHash: projection.txHash,
        },
      });
      return true;
    }

    case "subscription.topped_up": {
      const subscription = await tx.subscription.findUnique({
        where: { contractSubId: BigInt(projection.contractSubId) },
      });
      if (!subscription) return false;
      if (subscription.status === "CANCELLED") return true;
      const plan = await tx.subscriptionPlan.findUnique({
        where: { id: subscription.planId },
      });
      const prepaid =
        projection.prepaid !== undefined ? BigInt(projection.prepaid) : subscription.prepaid;
      const reactivated =
        subscription.status === "LAPSED" && plan !== null && prepaid >= plan.amount;
      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          prepaid,
          ...(reactivated ? { status: "ACTIVE" } : {}),
          txHash: projection.txHash,
        },
      });
      return true;
    }

    case "settlement.opened": {
      if (!projection.token || projection.periodStart === undefined || projection.periodEnd === undefined) {
        return false;
      }
      const onChainId = BigInt(projection.windowIdOnChain);
      const linked = await tx.settlementWindow.findUnique({ where: { windowIdOnChain: onChainId } });
      if (linked) {
        return (
          linked.token === projection.token &&
          linked.periodStart.getTime() === projection.periodStart * 1000 &&
          linked.periodEnd.getTime() === projection.periodEnd * 1000
        );
      }
      const window = single(
        await tx.settlementWindow.findMany({
          where: {
            token: projection.token,
            periodStart: new Date(projection.periodStart * 1000),
            periodEnd: new Date(projection.periodEnd * 1000),
            windowIdOnChain: null,
          },
          take: 2,
          orderBy: { createdAt: "asc" },
        }),
      );
      if (!window) return false;
      await tx.settlementWindow.update({
        where: { id: window.id },
        data: {
          windowIdOnChain: onChainId,
          txHash: projection.txHash,
          status: "OPEN",
        },
      });
      return true;
    }

    case "settlement.closed": {
      const windowIdOnChain = BigInt(projection.windowIdOnChain);
      const result = await tx.settlementWindow.updateMany({
        where: { windowIdOnChain, status: "OPEN" },
        data: { status: "CLOSED", total: BigInt(projection.total), txHash: projection.txHash },
      });
      if (result.count > 0) return true;
      return (
        (await tx.settlementWindow.count({
          where: { windowIdOnChain, status: { in: ["CLOSED", "EXECUTED", "CANCELLED"] } },
        })) > 0
      );
    }

    case "settlement.executed": {
      const windowIdOnChain = BigInt(projection.windowIdOnChain);
      // Execution is terminal and only valid directly after closing.
      const result = await tx.settlementWindow.updateMany({
        where: { windowIdOnChain, status: "CLOSED" },
        data: {
          status: "EXECUTED",
          total: BigInt(projection.total),
          executedAt: new Date(),
          txHash: projection.txHash,
        },
      });
      if (result.count > 0) return true;
      return (
        (await tx.settlementWindow.count({
          where: { windowIdOnChain, status: "EXECUTED" },
        })) > 0
      );
    }

    case "settlement.cancelled": {
      const windowIdOnChain = BigInt(projection.windowIdOnChain);
      // Cancellation is legal for open and closed windows, never after payout.
      const result = await tx.settlementWindow.updateMany({
        where: { windowIdOnChain, status: { in: ["OPEN", "CLOSED"] } },
        data: { status: "CANCELLED", txHash: projection.txHash },
      });
      if (result.count > 0) return true;
      return (
        (await tx.settlementWindow.count({
          where: { windowIdOnChain, status: { in: ["CANCELLED", "EXECUTED"] } },
        })) > 0
      );
    }

    case "merchant.registered": {
      const result = await tx.merchant.updateMany({
        where: { ownerAddress: projection.owner, registryId: null },
        data: { registryId: BigInt(projection.registryId) },
      });
      return result.count > 0;
    }

    case "merchant.status": {
      const registryId = BigInt(projection.registryId);
      const merchant = await tx.merchant.findUnique({ where: { registryId } });
      // Closed is terminal. Approval/reactivation may only leave the states the
      // registry contract permits, so a replayed event cannot regress a close.
      const allowedFrom =
        projection.status === "CLOSED"
          ? (["PENDING", "ACTIVE", "SUSPENDED"] as const)
          : projection.status === "SUSPENDED"
            ? (["ACTIVE"] as const)
            : (["PENDING", "SUSPENDED"] as const);
      const result = await tx.merchant.updateMany({
        where: { registryId, status: { in: [...allowedFrom] } },
        data: { status: projection.status },
      });
      if (result.count > 0) {
        if (merchant) {
          const eventType =
            projection.status === "SUSPENDED"
              ? "merchant.suspended"
              : projection.status === "CLOSED"
                ? "merchant.closed"
                : merchant.status === "SUSPENDED"
                  ? "merchant.reactivated"
                  : "merchant.approved";
          const label =
            eventType === "merchant.suspended"
              ? "Merchant suspended"
              : eventType === "merchant.closed"
                ? "Merchant closed"
                : eventType === "merchant.reactivated"
                  ? "Merchant reactivated"
                  : "Merchant approved";
          notify?.({
            type: eventType,
            title: label,
            body: `${merchant.name} is now ${projection.status.toLowerCase()}.`,
            merchantId: merchant.id,
            entityType: "Merchant",
            entityId: merchant.id,
            metadata: {
              merchantId: merchant.id,
              registryId: projection.registryId,
              previousStatus: merchant.status,
              status: projection.status,
              txHash: projection.txHash,
            },
            dedupeKey: `${eventType}:${merchant.id}:${projection.txHash}`,
          });
          webhook?.({
            merchantId: merchant.id,
            event: "merchant.status_changed",
            dedupeKey: `${merchant.id}:${projection.txHash}`,
            payload: {
              merchantId: merchant.id,
              registryId: projection.registryId,
              previousStatus: merchant.status,
              status: projection.status,
              txHash: projection.txHash,
            },
          });
        }
        return true;
      }
      return (
        (await tx.merchant.count({
          where: { registryId, status: projection.status },
        })) > 0
      );
    }

    case "merchant.settlement": {
      const result = await tx.merchant.updateMany({
        where: { registryId: BigInt(projection.registryId) },
        data: { settlementAddress: projection.settlement },
      });
      return result.count > 0;
    }
  }
}

/** Stable 31-bit-ish integer from a paging token, retained for compatibility. */
export function hashToken(token: string): number {
  let hash = 0;
  for (let i = 0; i < token.length; i += 1) {
    hash = (hash * 31 + token.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}
