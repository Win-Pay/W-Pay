/**
 * Typed client for the W-Pay REST API. Every method maps to one endpoint; the
 * request bodies are the schemas from `@wpay/types`.
 */
import type {
  ApiErrorBody,
  AssetListResponse,
  CreateApiKeyInput,
  CreateEscrowInput,
  CreateInvoiceInput,
  CreateMerchantInput,
  CreatePaymentInput,
  CreatePaymentLinkInput,
  CreatePlanInput,
  CreateWebhookInput,
  EscrowRecord,
  InvoiceRecord,
  LoginInput,
  MerchantRecord,
  NotificationRecord,
  Page,
  PaymentLinkRecord,
  PaymentRecord,
  PublicInvoiceRecord,
  PublicPaymentLinkRecord,
  RefundRecord,
  RegisterInput,
  RequestRefundInput,
  SubscribeInput,
  SubscriptionPlanRecord,
  TopUpSubscriptionInput,
  SubscriptionRecord,
  TransactionIntent,
  UpdateMerchantInput,
  UpdatePaymentLinkInput,
  WalletVerifyInput,
} from "@wpay/types";
import { HttpClient, type ApiClientOptions, type RequestOptions } from "./http";

export interface AuthSession {
  accessToken: string;
  expiresIn: number;
  refreshExpiresIn: number;
  /** Sent back as `x-csrf-token` on refresh and logout. */
  csrfToken: string;
  user: {
    id: string;
    email: string;
    role: string;
    stellarAddress: string | null;
    displayName: string | null;
  };
}

export interface WalletChallenge {
  nonce: string;
  message: string;
  expiresAt: string;
}

export interface PaymentIntentResponse {
  payment: PaymentRecord;
  transaction: TransactionIntent | null;
}

export interface EscrowIntentResponse {
  escrow: EscrowRecord;
  transaction: TransactionIntent | null;
}

export interface RefundIntentResponse {
  refund: RefundRecord;
  transaction: TransactionIntent | null;
}

export interface AnalyticsTokenOverview {
  token: string;
  grossVolume: string;
  feesPaid: string;
  refundedVolume: string;
  paymentCount: number;
  settledCount: number;
  refundCount: number;
  pendingRefunds: number;
  averagePayment: string;
  daily: Array<{ date: string; volume: string; count: number }>;
}

export interface AnalyticsOverview {
  merchantId: string;
  pendingRefunds: number;
  /** Financial totals and daily series isolated per token; assets are never summed together. */
  byToken: AnalyticsTokenOverview[];
}

export interface TreasuryTokenOverview {
  token: string;
  feeRevenue: string;
  grossVolume: string;
  refundedVolume: string;
  paymentCount: number;
}

export interface TreasuryOverview {
  vaultConfigured: boolean;
  /** Treasury totals isolated per token; amounts are base units for each token. */
  byToken: TreasuryTokenOverview[];
}

export type NotificationPage = Page<NotificationRecord>;

export interface TransactionSubmitResult {
  hash: string;
  status: "SUCCESS" | "FAILED" | "NOT_FOUND";
  /**
   * Set with `NOT_FOUND` when the API's wait ran out before the transaction was
   * final. It may still settle: keep `hash` and check it again, do not resubmit.
   */
  pending?: true;
  /** Final ledger that included the transaction, when the network reported one. */
  ledger?: number;
  /** Alias of `ledger` matching `SorobanGateway.submit`'s `SubmitResult`. */
  latestLedger?: number;
  returnValue?: unknown;
}

export interface SettlementEntryRecord {
  payee: string;
  amount: string;
  merchantId: string | null;
}

export interface SettlementBatchSummary {
  id: string;
  token: string;
  periodStart: string;
  periodEnd: string;
  status: "OPEN" | "CLOSED" | "EXECUTED" | "CANCELLED" | string;
  total: string;
  /** Set once the settlement window has been executed on chain. */
  txHash?: string | null;
}

export interface SettlementBatchRecord extends SettlementBatchSummary {
  windowIdOnChain: string | null;
  txHash: string | null;
  createdAt: string;
  executedAt: string | null;
  entries: SettlementEntryRecord[];
}

export interface SettlementBatchInput {
  token: string;
  periodStart: string;
  periodEnd: string;
  entries: Array<{ payee: string; amount: string; merchantId?: string }>;
}

export interface SettlementBatchCreatedResponse {
  window: SettlementBatchRecord;
  intent: TransactionIntent | null;
}

export interface SettlementIntentsResponse {
  windowIdOnChain: string | null;
  intents: TransactionIntent[];
}

export interface SettlementIntentResponse {
  intent: TransactionIntent | null;
}

export type SettlementMode = "off" | "prepare" | "execute";

export interface SettlementRunSummary {
  mode: SettlementMode;
  skipped?: string;
  releasedPayments: number;
  batchesCreated: number;
  paymentsAssigned: number;
  assignedTotal: string;
  batches: Array<{ id: string; token: string; total: string; entries: number }>;
  execution: {
    attempted: number;
    executed: number;
    pending: number;
    failed: number;
    skipped?: string;
  };
  alerts: number;
  errors: string[];
}

/** A settlement batch created by the automatic settlement worker. */
export interface SettlementAutomationRecord {
  id: string;
  token: string;
  status: SettlementBatchSummary["status"];
  total: string;
  periodStart: string;
  periodEnd: string;
  windowIdOnChain: string | null;
  txHash: string | null;
  attempts: number;
  lastError: string | null;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  terminalAt: string | null;
  createdAt: string;
  executedAt: string | null;
  entries: Array<{ payee: string; amount: string; paymentCount: number }>;
}

export interface SettlementAutomationStatus {
  mode: SettlementMode;
  operatorAddress: string | null;
  executorAvailable: boolean;
  items: SettlementAutomationRecord[];
  nextCursor: string | null;
}

export interface SettlementRetryResult {
  retrying: boolean;
  nextAttemptAt: string;
}

export interface SettlementReconciliationPayments {
  count: number;
  gross: string;
  fees: string;
  refunded: string;
  payable: string;
  allocated: string;
  unallocated: string;
}

export interface SettlementReconciliationMerchant {
  merchantId: string;
  name: string;
  settlementAddress: string;
  paymentCount: number;
  gross: string;
  fees: string;
  refunded: string;
  payable: string;
  allocated: string;
}

export interface SettlementReconciliationWindowStatus {
  token: string;
  status: string;
  count: number;
  total: string;
}

export interface SettlementReconciliationWindows {
  byStatus: Record<string, SettlementReconciliationWindowStatus>;
  stale: number;
  failed: number;
}

export interface SettlementReconciliationTreasury {
  feeRevenue: string;
  grossVolume: string;
  refundedVolume: string;
}

export interface SettlementReconciliationInvariants {
  settledWithoutTx: number;
  paidInvoicesWithoutPayment: number;
  executedWithoutTx: number;
  unallocatedPayments: number;
  windowTotalMismatch: Array<{
    token?: string;
    id: string;
    total: string;
    entryTotal: string;
  }>;
}

export interface SettlementReconciliationTokenReport {
  token: string;
  payments: SettlementReconciliationPayments;
  merchants: SettlementReconciliationMerchant[];
  windows: SettlementReconciliationWindows;
  treasury: SettlementReconciliationTreasury;
  invariants: SettlementReconciliationInvariants;
}

export interface SettlementReconciliationRecord {
  generatedAt: string;
  filters: { merchantId: string | null; token: string | null };
  settings: {
    mode: SettlementMode;
    holdHours: number;
    maxEntries: number;
    retryMinutes: number;
    alertMinutes: number;
    executorAvailable: boolean;
  };
  tokens: SettlementReconciliationTokenReport[];
  invariants: SettlementReconciliationInvariants;
  /** Populated only when a single `token` filter scopes the report. */
  payments: SettlementReconciliationPayments | null;
  merchants: SettlementReconciliationMerchant[] | null;
  windows: SettlementReconciliationWindows | null;
  treasury: SettlementReconciliationTreasury | null;
}

export interface IndexerStatusRecord {
  unresolvedFailures: number;
  checkpoints: Array<{ contractId: string; lastLedger: number; updatedAt: string }>;
  recent: Array<{
    id: string;
    contractId: string;
    txHash: string;
    ledger: number;
    kind: string;
    reason: string;
    attempts: number;
    createdAt: string;
  }>;
}

export interface IndexerFailureRecord {
  id: string;
  contractId: string;
  eventIndex: string;
  txHash: string;
  ledger: number;
  kind: string;
  reason: string;
  attempts: number;
  createdAt: string;
}

export type IndexerFailurePage = Page<IndexerFailureRecord>;

export interface IndexerReplayInput {
  contract: string;
  fromLedger?: number;
  maxPages?: number;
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
  contracts: Array<{
    contractId: string;
    configured: boolean;
    lastLedger: number | null;
    cursor: string | null;
    lagMinutes: number | null;
    stale: boolean;
  }>;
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
    items: Array<{
      id: string;
      contractId: string;
      requestedStartLedger: number;
      retainedOldestLedger: number;
      retainedLatestLedger: number;
      reason: string;
      detectedAt: string;
    }>;
  };
  invariants: {
    settledWithoutContractLink: number;
    paidInvoicesWithoutPayment: number;
    executedWindowsWithoutTx: number;
    unknownEvents: number;
  };
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  merchantId: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** Present only in the creation response. */
  key?: string;
}

export interface WebhookRecord {
  id: string;
  merchantId: string;
  url: string;
  events: string[];
  active: boolean;
  createdAt: string;
  /** Present only in the creation response. */
  secret?: string;
}

export interface WebhookDeliveryRecord {
  id: string;
  endpointId: string;
  event: string;
  status: string;
  attempts: number;
  responseStatus: number | null;
  lastError: string | null;
  nextAttemptAt: string;
  createdAt: string;
  deliveredAt: string | null;
}

export interface AdminMerchantRecord {
  id: string;
  name: string;
  ownerAddress: string;
  settlementAddress: string;
  status: string;
  feeBps: number;
  registryId: string | null;
  createdAt: string;
}

export interface AuditLogRecord {
  id: string;
  actorId: string | null;
  actorAddress: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  metadata: unknown;
  ip: string | null;
  createdAt: string;
}

export interface HealthStatus {
  status: "ok" | "degraded";
  uptimeSeconds: number;
  version: string;
  database: "up" | "down";
  soroban: "up" | "down" | "not_configured";
  redis?: "up" | "down" | "not_configured";
  /** Active Stellar network configured on the API; used for explorer links. */
  network?: "futurenet" | "testnet" | "mainnet" | null;
  networkPassphrase?: string | null;
  indexer?: {
    status: "up" | "stale" | "not_started";
    lagSeconds: number | null;
    checkpoints: number;
    unresolvedFailures: number;
  };
  contracts: Record<string, boolean>;
}

export class WPayApi {
  readonly http: HttpClient;

  constructor(options: ApiClientOptions) {
    this.http = new HttpClient(options);
  }

  setToken(token: string | undefined): void {
    this.http.setToken(token);
  }

  setApiKey(apiKey: string | undefined): void {
    this.http.setApiKey(apiKey);
  }

  setUnauthorizedHandler(handler: (() => Promise<string | null>) | undefined): void {
    this.http.setUnauthorizedHandler(handler);
  }

  auth = {
    register: (input: RegisterInput) =>
      this.http.request<AuthSession>("POST", "/v1/auth/register", input, {
        skipAuthRefresh: true,
      }),
    login: (input: LoginInput) =>
      this.http.request<AuthSession>("POST", "/v1/auth/login", input, {
        skipAuthRefresh: true,
      }),
    csrf: () =>
      this.http.request<{ csrfToken: string }>("GET", "/v1/auth/csrf", undefined, {
        skipAuthRefresh: true,
      }),
    refresh: (csrfToken: string) =>
      this.http.request<AuthSession>("POST", "/v1/auth/refresh", undefined, {
        skipAuthRefresh: true,
        headers: { "x-csrf-token": csrfToken },
      }),
    logout: (csrfToken: string) =>
      this.http.request<{ revoked: true }>("POST", "/v1/auth/logout", undefined, {
        skipAuthRefresh: true,
        headers: { "x-csrf-token": csrfToken },
      }),
    logoutAll: () => this.http.request<{ revoked: true }>("POST", "/v1/auth/logout-all"),
    walletChallenge: (address: string) =>
      this.http.request<WalletChallenge>("POST", "/v1/auth/wallet/challenge", { address }),
    walletVerify: (input: WalletVerifyInput) =>
      this.http.request<AuthSession>("POST", "/v1/auth/wallet/verify", input, {
        skipAuthRefresh: true,
      }),
    me: () => this.http.request<AuthSession["user"]>("GET", "/v1/auth/me"),
  };

  merchants = {
    create: (input: CreateMerchantInput) =>
      this.http.request<MerchantRecord>("POST", "/v1/merchants", input, {
        idempotencyKey: undefined,
      }),
    list: (query: { status?: string; limit?: number; cursor?: string } = {}) =>
      this.http.requestPage<MerchantRecord>("/v1/merchants", query),
    get: (id: string) => this.http.request<MerchantRecord>("GET", `/v1/merchants/${id}`),
    update: (id: string, input: UpdateMerchantInput) =>
      this.http.request<MerchantRecord>("PATCH", `/v1/merchants/${id}`, input),
    approve: (id: string) =>
      this.http.request<{ merchant: MerchantRecord; transaction: TransactionIntent | null }>(
        "POST",
        `/v1/merchants/${id}/approve`,
      ),
    suspend: (id: string) =>
      this.http.request<{ merchant: MerchantRecord; transaction: TransactionIntent | null }>(
        "POST",
        `/v1/merchants/${id}/suspend`,
      ),
    settlementIntent: (id: string, settlementAddress: string) =>
      this.http.request<TransactionIntent>("POST", `/v1/merchants/${id}/settlement-intent`, {
        settlementAddress,
      }),
  };

  payments = {
    create: (input: CreatePaymentInput, idempotencyKey?: string) =>
      this.http.request<PaymentIntentResponse>("POST", "/v1/payments", input, {
        idempotencyKey,
      }),
    list: (query: { merchantId?: string; status?: string; limit?: number; cursor?: string } = {}) =>
      this.http.requestPage<PaymentRecord>("/v1/payments", query),
    get: (id: string) => this.http.request<PaymentRecord>("GET", `/v1/payments/${id}`),
    /**
     * Rebuilds the unsigned payment intent for checkout retries. Only a
     * `PENDING` payment for an `ACTIVE` merchant with an on-chain `registryId`
     * succeeds; finalized payments, inactive merchants and missing registry ids
     * return `409 Conflict` (`ApiError.statusCode === 409`) without calling
     * Soroban.
     */
    intent: (id: string) =>
      this.http.request<TransactionIntent>("GET", `/v1/payments/${id}/intent`),
    confirm: (id: string, txHash: string) =>
      this.http.request<PaymentRecord>("POST", `/v1/payments/${id}/confirm`, { txHash }),
  };

  invoices = {
    create: (input: CreateInvoiceInput) =>
      this.http.request<InvoiceRecord>("POST", "/v1/invoices", input),
    list: (query: { merchantId?: string; status?: string; limit?: number; cursor?: string } = {}) =>
      this.http.requestPage<InvoiceRecord>("/v1/invoices", query),
    get: (id: string) => this.http.request<InvoiceRecord>("GET", `/v1/invoices/${id}`),
    public: (number: string) =>
      this.http.request<PublicInvoiceRecord>("GET", `/v1/invoices/public/${number}`),
    cancel: (id: string) => this.http.request<InvoiceRecord>("POST", `/v1/invoices/${id}/cancel`),
    payIntent: (number: string, payer: string) =>
      this.http.request<TransactionIntent>("POST", `/v1/invoices/public/${number}/intent`, {
        payer,
      }),
    confirmPayment: (number: string, txHash: string) =>
      this.http.request<InvoiceRecord>("POST", `/v1/invoices/public/${number}/confirm`, {
        txHash,
      }),
  };

  paymentLinks = {
    create: (input: CreatePaymentLinkInput) =>
      this.http.request<PaymentLinkRecord>("POST", "/v1/payment-links", input),
    list: (query: { merchantId?: string; limit?: number; cursor?: string } = {}) =>
      this.http.requestPage<PaymentLinkRecord>("/v1/payment-links", query),
    get: (id: string) =>
      this.http.request<PaymentLinkRecord>("GET", `/v1/payment-links/${id}`),
    update: (id: string, input: UpdatePaymentLinkInput) =>
      this.http.request<PaymentLinkRecord>("PATCH", `/v1/payment-links/${id}`, input),
    public: (slug: string) =>
      this.http.request<PublicPaymentLinkRecord>("GET", `/v1/payment-links/public/${slug}`),
    /** Issues a fresh invoice for this payer and returns its public checkout view. */
    redeem: (slug: string) =>
      this.http.request<PublicInvoiceRecord>("POST", `/v1/payment-links/public/${slug}/redeem`),
  };

  assets = {
    list: (query: { code?: string; token?: string } = {}) =>
      this.http.request<AssetListResponse>("GET", "/v1/assets", undefined, { query }),
  };

  escrows = {
    create: (input: CreateEscrowInput) =>
      this.http.request<EscrowIntentResponse>("POST", "/v1/escrows", input),
    list: (query: { merchantId?: string; status?: string; limit?: number; cursor?: string } = {}) =>
      this.http.requestPage<EscrowRecord>("/v1/escrows", query),
    get: (id: string) => this.http.request<EscrowRecord>("GET", `/v1/escrows/${id}`),
    intent: (
      id: string,
      action: "release" | "refund" | "dispute" | "resolve",
      resolveToPayee?: boolean,
    ) =>
      this.http.request<TransactionIntent>("POST", `/v1/escrows/${id}/${action}`, {
        resolveToPayee,
      }),
  };

  refunds = {
    request: (input: RequestRefundInput) =>
      this.http.request<RefundRecord>("POST", "/v1/refunds", input),
    list: (query: { merchantId?: string; status?: string; limit?: number; cursor?: string } = {}) =>
      this.http.requestPage<RefundRecord>("/v1/refunds", query),
    get: (id: string) => this.http.request<RefundRecord>("GET", `/v1/refunds/${id}`),
    requestIntent: (id: string) =>
      this.http.request<TransactionIntent>("POST", `/v1/refunds/${id}/intent`),
    approveIntent: (id: string) =>
      this.http.request<RefundIntentResponse>("POST", `/v1/refunds/${id}/approve`),
    approveTransaction: (id: string) =>
      this.http.request<{ refund: RefundRecord; transaction: TransactionIntent }>(
        "POST",
        `/v1/refunds/${id}/approve-transaction`,
      ),
    reject: (id: string, reason: string) =>
      this.http.request<RefundRecord>("POST", `/v1/refunds/${id}/reject`, { reason }),
  };

  subscriptions = {
    createPlan: (input: CreatePlanInput) =>
      this.http.request<SubscriptionPlanRecord & { transaction: TransactionIntent | null }>(
        "POST",
        "/v1/subscriptions/plans",
        input,
      ),
    listPlans: (
      merchantId: string,
      query: { limit?: number; cursor?: string } = {},
    ) =>
      this.http.requestPage<SubscriptionPlanRecord>("/v1/subscriptions/plans", {
        merchantId,
        ...query,
      }),
    subscribe: (input: SubscribeInput) =>
      this.http.request<{ subscription: SubscriptionRecord; transaction: TransactionIntent | null }>(
        "POST",
        "/v1/subscriptions",
        input,
      ),
    list: (query: { merchantId?: string; subscriber?: string; limit?: number; cursor?: string } = {}) =>
      this.http.requestPage<SubscriptionRecord>("/v1/subscriptions", query),
    cancelIntent: (id: string) =>
      this.http.request<TransactionIntent>("POST", `/v1/subscriptions/${id}/cancel`),
    topUpIntent: (id: string, input: TopUpSubscriptionInput) =>
      this.http.request<{ subscription: SubscriptionRecord; transaction: TransactionIntent }>(
        "POST",
        `/v1/subscriptions/${id}/top-up`,
        input,
      ),
  };

  transactions = {
    /**
     * Submits a wallet-signed Soroban transaction envelope. Public endpoint;
     * the network validates signatures. Resolves only with the final ledger
     * outcome (`FAILED` and `NOT_FOUND` are returned, not thrown).
     */
    submit: async (
      xdr: string,
      options?: RequestOptions,
    ): Promise<TransactionSubmitResult> => {
      const result = await this.http.request<TransactionSubmitResult>(
        "POST",
        "/v1/transactions/submit",
        { xdr },
        options,
      );
      if (result.latestLedger === undefined && result.ledger !== undefined) {
        return { ...result, latestLedger: result.ledger };
      }
      return result;
    },
  };

  treasury = {
    /** Returns fee revenue and processed volume, isolated per token. */
    overview: (query: { merchantId?: string } = {}) =>
      this.http.request<TreasuryOverview>("GET", "/v1/treasury/overview", undefined, {
        query,
      }),
    /**
     * Builds an unsigned treasury withdrawal intent. Requires ADMIN with a
     * linked Stellar wallet; the API never signs the transaction.
     */
    withdrawIntent: (input: { token: string; to: string; amount: string }) =>
      this.http.request<TransactionIntent>(
        "POST",
        "/v1/treasury/withdraw-intent",
        input,
      ),
  };

  /**
   * Settlement automation controls under `/v1/admin/settlements`.
   * `run`, `automation`, and `reconciliation` require OPERATOR or ADMIN;
   * signed execution (`execute: true` or inherited execute mode) and `retry`
   * require ADMIN.
   */
  adminSettlements = {
    run: (input: { execute?: boolean; force?: boolean } = {}) =>
      this.http.request<SettlementRunSummary>(
        "POST",
        "/v1/admin/settlements/run",
        input,
      ),
    automation: (limit?: number) =>
      this.http.request<SettlementAutomationStatus>(
        "GET",
        "/v1/admin/settlements/automation",
        undefined,
        { query: { limit } },
      ),
    /** Scope by merchant or token; non-staff callers only see their merchants. */
    reconciliation: (query: { merchantId?: string; token?: string } = {}) =>
      this.http.request<SettlementReconciliationRecord>(
        "GET",
        "/v1/admin/settlements/reconciliation",
        undefined,
        { query },
      ),
    /** ADMIN only. Clears a parked batch's backoff so the worker retries it. */
    retry: (id: string) =>
      this.http.request<SettlementRetryResult>(
        "POST",
        `/v1/admin/settlements/${encodeURIComponent(id)}/retry`,
      ),
  };

  settlements = {
    list: (query: { merchantId?: string; status?: string; limit?: number; cursor?: string } = {}) =>
      this.http.requestPage<SettlementBatchSummary>("/v1/settlements", query),
    get: (id: string) =>
      this.http.request<SettlementBatchRecord>(
        "GET",
        `/v1/settlements/${encodeURIComponent(id)}`,
      ),
    /** OPERATOR or ADMIN. Entries must aggregate per merchant settlement address. */
    createBatch: (input: SettlementBatchInput) =>
      this.http.request<SettlementBatchCreatedResponse>(
        "POST",
        "/v1/settlements/batches",
        input,
      ),
    /** Links an on-chain window id; returns 409 if already linked. */
    link: (id: string, windowId: string) =>
      this.http.request<SettlementBatchRecord>(
        "POST",
        `/v1/settlements/${encodeURIComponent(id)}/link`,
        { windowId },
      ),
    /** Builds open/add-entry/close intents, or an open intent when unlinked. */
    intents: (id: string) =>
      this.http.request<SettlementIntentsResponse>(
        "POST",
        `/v1/settlements/${encodeURIComponent(id)}/intents`,
      ),
    /** Requires a linked, CLOSED batch. */
    executeIntent: (id: string) =>
      this.http.request<SettlementIntentResponse>(
        "POST",
        `/v1/settlements/${encodeURIComponent(id)}/execute-intent`,
      ),
    /** ADMIN only. Executed batches cannot be cancelled (409). */
    cancelIntent: (id: string) =>
      this.http.request<SettlementIntentResponse>(
        "POST",
        `/v1/settlements/${encodeURIComponent(id)}/cancel-intent`,
      ),
    admin: this.adminSettlements,
  };

  webhooks = {
    create: (input: CreateWebhookInput) =>
      this.http.request<WebhookRecord>("POST", "/v1/webhooks", input),
    list: (merchantId: string) =>
      this.http.requestPage<WebhookRecord>("/v1/webhooks", { merchantId }),
    remove: (id: string) => this.http.request<void>("DELETE", `/v1/webhooks/${id}`),
    deliveries: (id: string) =>
      this.http.requestPage<WebhookDeliveryRecord>("/v1/webhooks/%s/deliveries".replace("%s", id)),
    retry: (deliveryId: string) =>
      this.http.request<WebhookDeliveryRecord>(
        "POST",
        `/v1/webhooks/deliveries/${deliveryId}/retry`,
      ),
  };

  apiKeys = {
    create: (input: CreateApiKeyInput) =>
      this.http.request<ApiKeyRecord>("POST", "/v1/api-keys", input),
    list: () => this.http.requestPage<ApiKeyRecord>("/v1/api-keys"),
    revoke: (id: string) => this.http.request<void>("DELETE", `/v1/api-keys/${id}`),
  };

  admin = (() => {
    const auditLogs = ((
      query: { action?: string; entity?: string; limit?: number; cursor?: string } = {},
    ) => this.http.requestPage<AuditLogRecord>("/v1/admin/audit-logs", query)) as ((
      query?: { action?: string; entity?: string; limit?: number; cursor?: string },
    ) => Promise<Page<AuditLogRecord>>) & {
      list: (
        query?: { action?: string; entity?: string; limit?: number; cursor?: string },
      ) => Promise<Page<AuditLogRecord>>;
    };
    auditLogs.list = auditLogs;

    const merchants = ((
      query: { status?: string; limit?: number; cursor?: string } = {},
    ) => this.http.requestPage<AdminMerchantRecord>("/v1/admin/merchants", query)) as ((
      query?: { status?: string; limit?: number; cursor?: string },
    ) => Promise<Page<AdminMerchantRecord>>) & {
      list: (
        query?: { status?: string; limit?: number; cursor?: string },
      ) => Promise<Page<AdminMerchantRecord>>;
    };
    merchants.list = merchants;

    return {
      /** ADMIN only. Builds an emergency pause-all intent; requires a linked wallet. */
      pause: () =>
        this.http.request<TransactionIntent>("POST", "/v1/admin/pause"),
      /** ADMIN only. Builds an emergency unpause-all intent; requires a linked wallet. */
      unpause: () =>
        this.http.request<TransactionIntent>("POST", "/v1/admin/unpause"),
      /** OPERATOR or ADMIN. Paginated audit trail, filtered by action/entity. */
      auditLogs,
      /** OPERATOR or ADMIN. Checkpoints, unresolved failure count, and recent failures. */
      indexerStatus: () =>
        this.http.request<IndexerStatusRecord>("GET", "/v1/admin/indexer/status"),
      /** OPERATOR or ADMIN. Lists unresolved indexer failures (1-200). */
      indexerFailures: (limit?: number) =>
        this.http.request<IndexerFailurePage>(
          "GET",
          "/v1/admin/indexer/failures",
          undefined,
          { query: { limit } },
        ),
      /** OPERATOR or ADMIN. Marks a failure resolved; 404 when unknown. */
      resolveIndexerFailure: (id: string) =>
        this.http.request<{ resolved: true }>(
          "POST",
          `/v1/admin/indexer/failures/${encodeURIComponent(id)}/resolve`,
        ),
      /**
       * ADMIN only. Replays a bounded range of contract events; deduplication
       * makes repeated calls idempotent. The contract must be configured.
       */
      indexerReplay: (input: IndexerReplayInput) =>
        this.http.request<ReplayResult>("POST", "/v1/admin/indexer/replay", input),
      /** OPERATOR or ADMIN. Compares indexed state against contract ledger history. */
      indexerConsistency: () =>
        this.http.request<ConsistencyReport>("GET", "/v1/admin/indexer/consistency"),
      /** OPERATOR or ADMIN. Lists all merchants with status/limit/cursor filters. */
      merchants,
    };
  })();

  analytics = {
    overview: (merchantId: string) =>
      this.http.request<AnalyticsOverview>("GET", "/v1/analytics/overview", undefined, {
        query: { merchantId },
      }),
  };

  notifications = {
    list: (
      query: {
        merchantId?: string;
        unreadOnly?: boolean;
        limit?: number;
        cursor?: string;
      } = {},
    ): Promise<NotificationPage> =>
      this.http.requestPage<NotificationRecord>("/v1/notifications", query),
    markRead: (id: string) =>
      this.http.request<{ read: true }>(
        "POST",
        `/v1/notifications/${encodeURIComponent(id)}/read`,
      ),
    markAllRead: (query: { merchantId?: string } = {}) =>
      this.http.request<{ read: number }>(
        "POST",
        "/v1/notifications/read-all",
        undefined,
        { query },
      ),
  };

  health = () => this.http.request<HealthStatus>("GET", "/v1/health");

  async raw<T>(method: string, path: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.http.request<T>(method, path, body, options);
  }
}

export type { ApiErrorBody };
