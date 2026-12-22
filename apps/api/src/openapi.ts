import { applyDecorators } from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiBody,
  ApiExtension,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiSecurity,
} from "@nestjs/swagger";
import {
  apiKeyScopes,
  SETTLEMENT_MAX_ENTRIES,
  SUBSCRIPTION_MAX_CYCLES,
  SUBSCRIPTION_MAX_INTERVAL_SECS,
  SUBSCRIPTION_MIN_INTERVAL_SECS,
  type UserRole,
} from "@wpay/types";

export type OpenApiSchema = Record<string, unknown>;
export type SchemaLike = string | OpenApiSchema;

/** A component schema reference, e.g. `$ref: "#/components/schemas/PaymentRecord"`. */
export function ref(name: string): OpenApiSchema {
  return { $ref: `#/components/schemas/${name}` };
}

const STRING_I128: OpenApiSchema = {
  type: "string",
  pattern: "^\\d{1,39}$",
  description: "Non-negative i128 stroop amount encoded as a decimal string",
  example: "10000000",
};

const POSITIVE_I128: OpenApiSchema = {
  type: "string",
  pattern: "^[1-9][0-9]*$",
  maxLength: 39,
  description: "Positive i128 stroop amount encoded as a decimal string (at most 170141183460469231731687303715884105727)",
  example: "10000000",
};

const NULLABLE_STRING: OpenApiSchema = { type: "string", nullable: true };
const NULLABLE_TIMESTAMP: OpenApiSchema = { type: "string", format: "date-time", nullable: true };
const TIMESTAMP: OpenApiSchema = { type: "string", format: "date-time" };
const ADDRESS: OpenApiSchema = {
  type: "string",
  pattern: "^[GC][A-Z2-7]{55}$",
  description: "Stellar account (G...) or Soroban contract (C...) StrKey",
};
const ACCOUNT_ADDRESS: OpenApiSchema = {
  type: "string",
  pattern: "^G[A-Z2-7]{55}$",
  description: "Stellar account StrKey (G...)",
};
const CONTRACT_ADDRESS: OpenApiSchema = {
  type: "string",
  pattern: "^C[A-Z2-7]{55}$",
  description: "Soroban contract StrKey (C...)",
};
const TX_HASH: OpenApiSchema = {
  type: "string",
  pattern: "^[0-9a-fA-F]{64}$",
  description: "64-character hexadecimal Stellar transaction hash",
};

function object(
  properties: Record<string, OpenApiSchema>,
  required: string[] = [],
  extra: OpenApiSchema = {},
): OpenApiSchema {
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    ...extra,
  };
}

function array(items: OpenApiSchema): OpenApiSchema {
  return { type: "array", items };
}

function pageOf(itemSchema: SchemaLike): OpenApiSchema {
  return object(
    {
      items: array(typeof itemSchema === "string" ? ref(itemSchema) : itemSchema),
      nextCursor: NULLABLE_STRING,
    },
    ["items", "nextCursor"],
  );
}

const ASSET_RECORD = object(
  {
    network: { type: "string", enum: ["futurenet", "testnet", "mainnet"] },
    token: { type: "string", description: "native or a SAC/account identifier" },
    code: NULLABLE_STRING,
    issuer: NULLABLE_STRING,
    contractId: NULLABLE_STRING,
    type: {
      type: "string",
      nullable: true,
      enum: ["native", "credit_alphanum4", "credit_alphanum12", null],
    },
    decimals: { type: "integer" },
    verified: { type: "boolean" },
    riskLevel: { type: "string", enum: ["low", "medium", "high"] },
    trustlineRequired: { type: "boolean" },
    label: { type: "string" },
  },
  ["network", "token", "code", "issuer", "contractId", "type", "decimals", "verified", "riskLevel", "trustlineRequired", "label"],
);

const PAYMENT_RECORD = object(
  {
    id: { type: "string" },
    merchantId: { type: "string" },
    payerAddress: { type: "string" },
    token: { type: "string" },
    amount: STRING_I128,
    fee: STRING_I128,
    net: STRING_I128,
    feeDrift: { type: "boolean" },
    refunded: STRING_I128,
    status: { type: "string", enum: ["PENDING", "SETTLED", "PARTIALLY_REFUNDED", "REFUNDED", "FAILED"] },
    memo: NULLABLE_STRING,
    txHash: NULLABLE_STRING,
    contractPaymentId: NULLABLE_STRING,
    createdAt: TIMESTAMP,
    settledAt: NULLABLE_TIMESTAMP,
  },
  ["id", "merchantId", "payerAddress", "token", "amount", "fee", "net", "feeDrift", "refunded", "status", "memo", "txHash", "contractPaymentId", "createdAt", "settledAt"],
);

const INVOICE_RECORD = object(
  {
    id: { type: "string" },
    number: { type: "string" },
    merchantId: { type: "string" },
    token: { type: "string" },
    amount: STRING_I128,
    memo: NULLABLE_STRING,
    status: { type: "string", enum: ["OPEN", "PAID", "CANCELLED", "EXPIRED"] },
    dueAt: TIMESTAMP,
    paidAt: NULLABLE_TIMESTAMP,
    paymentId: NULLABLE_STRING,
    contractInvoiceId: NULLABLE_STRING,
    contractPaymentId: NULLABLE_STRING,
    txHash: NULLABLE_STRING,
    customerEmail: NULLABLE_STRING,
    createdAt: TIMESTAMP,
  },
  ["id", "number", "merchantId", "token", "amount", "memo", "status", "dueAt", "paidAt", "paymentId", "contractInvoiceId", "contractPaymentId", "txHash", "customerEmail", "createdAt"],
);

const PUBLIC_INVOICE_RECORD = object(
  {
    ...(INVOICE_RECORD.properties as Record<string, OpenApiSchema>),
    memo: { type: "string", description: "Canonical on-chain PaymentRouter memo; always equals number" },
    reference: NULLABLE_STRING,
    merchantName: { type: "string" },
    merchantWebsite: NULLABLE_STRING,
    merchantDescription: NULLABLE_STRING,
    feeBps: { type: "integer" },
    fee: STRING_I128,
    net: STRING_I128,
    asset: ref("AssetRecord"),
    paymentLinkId: NULLABLE_STRING,
  },
  [
    "id", "number", "merchantId", "token", "amount", "memo", "status", "dueAt", "paidAt",
    "paymentId", "contractInvoiceId", "contractPaymentId", "txHash", "customerEmail", "createdAt",
    "reference", "merchantName", "merchantWebsite", "merchantDescription", "feeBps", "fee", "net",
    "asset", "paymentLinkId",
  ],
);

const PAYMENT_LINK_RECORD = object(
  {
    id: { type: "string" },
    merchantId: { type: "string" },
    slug: { type: "string" },
    token: { type: "string" },
    amount: STRING_I128,
    memo: NULLABLE_STRING,
    description: NULLABLE_STRING,
    active: { type: "boolean" },
    expiresAt: NULLABLE_TIMESTAMP,
    maxUses: { type: "integer", nullable: true },
    uses: { type: "integer" },
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  },
  ["id", "merchantId", "slug", "token", "amount", "memo", "description", "active", "expiresAt", "maxUses", "uses", "createdAt", "updatedAt"],
);

const PUBLIC_PAYMENT_LINK_RECORD = object(
  {
    ...(PAYMENT_LINK_RECORD.properties as Record<string, OpenApiSchema>),
    merchantName: { type: "string" },
    merchantWebsite: NULLABLE_STRING,
    merchantDescription: NULLABLE_STRING,
    asset: ref("AssetRecord"),
    redeemable: { type: "boolean" },
  },
  [
    "id", "merchantId", "slug", "token", "amount", "memo", "description", "active", "expiresAt",
    "maxUses", "uses", "createdAt", "updatedAt", "merchantName", "merchantWebsite",
    "merchantDescription", "asset", "redeemable",
  ],
);

const MERCHANT_RECORD = object(
  {
    id: { type: "string" },
    registryId: NULLABLE_STRING,
    name: { type: "string" },
    ownerAddress: { type: "string" },
    settlementAddress: { type: "string" },
    feeBps: { type: "integer" },
    status: { type: "string", enum: ["PENDING", "ACTIVE", "SUSPENDED", "CLOSED"] },
    website: NULLABLE_STRING,
    description: NULLABLE_STRING,
    createdAt: TIMESTAMP,
  },
  ["id", "registryId", "name", "ownerAddress", "settlementAddress", "feeBps", "status", "website", "description", "createdAt"],
);

const EFFECTIVE_FEE_RATE = object(
  {
    feeBps: { type: "integer", minimum: 0, maximum: 1000 },
    source: { type: "string", enum: ["fee_manager", "database_fallback"] },
  },
  ["feeBps", "source"],
);

const ESCROW_RECORD = object(
  {
    id: { type: "string" },
    merchantId: { type: "string" },
    payerAddress: { type: "string" },
    payeeAddress: { type: "string" },
    arbiterAddress: { type: "string" },
    token: { type: "string" },
    amount: STRING_I128,
    releaseAt: TIMESTAMP,
    status: { type: "string", enum: ["CREATED", "FUNDED", "RELEASED", "REFUNDED", "DISPUTED", "RESOLVED"], description: "CREATED is pending wallet funding; the indexer confirms it to FUNDED" },
    contractEscrowId: NULLABLE_STRING,
    createdAt: TIMESTAMP,
    viewerRoles: array({ type: "string", enum: ["PAYER", "PAYEE", "ARBITER"] }),
    allowedActions: array({ type: "string", enum: ["release", "refund", "dispute", "resolve"] }),
  },
  ["id", "merchantId", "payerAddress", "payeeAddress", "arbiterAddress", "token", "amount", "releaseAt", "status", "contractEscrowId", "createdAt", "viewerRoles", "allowedActions"],
);

const REFUND_RECORD = object(
  {
    id: { type: "string" },
    paymentId: { type: "string" },
    merchantId: { type: "string" },
    payerAddress: { type: "string" },
    token: { type: "string" },
    amount: STRING_I128,
    reason: { type: "string" },
    status: { type: "string", enum: ["PENDING", "APPROVED", "EXECUTED", "REJECTED"] },
    contractRefundId: NULLABLE_STRING,
    txHash: NULLABLE_STRING,
    createdAt: TIMESTAMP,
    decidedAt: NULLABLE_TIMESTAMP,
  },
  ["id", "paymentId", "merchantId", "payerAddress", "token", "amount", "reason", "status", "contractRefundId", "txHash", "createdAt", "decidedAt"],
);

const PLAN_RECORD = object(
  {
    id: { type: "string" },
    merchantId: { type: "string" },
    token: { type: "string" },
    amount: STRING_I128,
    intervalSecs: { type: "integer" },
    active: { type: "boolean" },
    planIdOnChain: NULLABLE_STRING,
    createdAt: TIMESTAMP,
  },
  ["id", "merchantId", "token", "amount", "intervalSecs", "active", "planIdOnChain", "createdAt"],
);

const SUBSCRIPTION_RECORD = object(
  {
    id: { type: "string" },
    planId: { type: "string" },
    subscriber: { type: "string" },
    prepaid: STRING_I128,
    cyclesCharged: { type: "integer" },
    nextDueAt: TIMESTAMP,
    status: { type: "string", enum: ["PENDING", "ACTIVE", "CANCELLED", "LAPSED"], description: "PENDING awaits on-chain confirmation; the indexer activates it" },
    createdAt: TIMESTAMP,
  },
  ["id", "planId", "subscriber", "prepaid", "cyclesCharged", "nextDueAt", "status", "createdAt"],
);

const TRANSACTION_INTENT = object(
  {
    xdr: { type: "string", description: "Unsigned transaction envelope XDR" },
    networkPassphrase: { type: "string" },
    contractId: { type: "string" },
    method: { type: "string" },
    description: { type: "string" },
    paymentId: { type: "string" },
  },
  ["xdr", "networkPassphrase", "contractId", "method", "description"],
);

const SESSION_USER = object(
  {
    id: { type: "string" },
    email: { type: "string", format: "email" },
    role: { type: "string", enum: ["USER", "MERCHANT", "OPERATOR", "ADMIN"] },
    stellarAddress: NULLABLE_STRING,
    displayName: NULLABLE_STRING,
    emailVerified: { type: "boolean" },
  },
  ["id", "email", "role", "stellarAddress", "displayName", "emailVerified"],
);

const AUTH_SESSION = object(
  {
    accessToken: { type: "string" },
    expiresIn: { type: "integer", description: "Access token lifetime in seconds" },
    refreshExpiresIn: { type: "integer", description: "Refresh session lifetime in seconds" },
    csrfToken: { type: "string" },
    user: ref("SessionUser"),
  },
  ["accessToken", "expiresIn", "refreshExpiresIn", "csrfToken", "user"],
);

const AUTH_USER = object(
  {
    id: { type: "string" },
    email: { type: "string", format: "email" },
    role: { type: "string", enum: ["USER", "MERCHANT", "OPERATOR", "ADMIN"] },
    stellarAddress: NULLABLE_STRING,
    scopedMerchantId: NULLABLE_STRING,
    viaApiKey: { type: "boolean" },
    scopes: { ...array({ type: "string", enum: [...apiKeyScopes, "*"] }), description: "Granted scopes, or [\"*\"] for a JWT user" },
  },
  ["id", "email", "role", "stellarAddress", "scopedMerchantId", "viaApiKey", "scopes"],
);

const NOTIFICATION_RECORD = object(
  {
    id: { type: "string" },
    userId: NULLABLE_STRING,
    merchantId: NULLABLE_STRING,
    channel: { type: "string" },
    type: { type: "string" },
    title: { type: "string" },
    body: { type: "string" },
    readAt: NULLABLE_TIMESTAMP,
    entityType: NULLABLE_STRING,
    entityId: NULLABLE_STRING,
    metadata: { nullable: true },
    createdAt: TIMESTAMP,
  },
  ["id", "userId", "merchantId", "channel", "type", "title", "body", "readAt", "entityType", "entityId", "metadata", "createdAt"],
);

const WEBHOOK_ENDPOINT = object(
  {
    id: { type: "string" },
    merchantId: { type: "string" },
    url: { type: "string", format: "uri" },
    events: array({
      type: "string",
      enum: [
        "payment.settled", "payment.refunded", "invoice.paid", "invoice.expired",
        "escrow.released", "escrow.disputed", "refund.requested", "refund.approved",
        "subscription.charged", "merchant.status_changed",
      ],
    }),
    active: { type: "boolean" },
    createdAt: TIMESTAMP,
  },
  ["id", "merchantId", "url", "events", "active", "createdAt"],
);

const WEBHOOK_ENDPOINT_CREATED = object(
  {
    ...(WEBHOOK_ENDPOINT.properties as Record<string, OpenApiSchema>),
    secret: { type: "string", description: "Signing secret returned once at creation time" },
  },
  ["id", "merchantId", "url", "events", "active", "createdAt", "secret"],
);

const WEBHOOK_SECRET_ROTATION = object(
  {
    id: { type: "string" },
    merchantId: { type: "string" },
    secret: { type: "string", description: "New signing secret returned once" },
    previousSecretExpiresAt: TIMESTAMP,
  },
  ["id", "merchantId", "secret", "previousSecretExpiresAt"],
);

const WEBHOOK_DELIVERY = object(
  {
    id: { type: "string" },
    endpointId: { type: "string" },
    event: { type: "string" },
    status: { type: "string", enum: ["PENDING", "DELIVERED", "FAILED"] },
    attempts: { type: "integer" },
    responseStatus: { type: "integer", nullable: true },
    lastError: NULLABLE_STRING,
    nextAttemptAt: TIMESTAMP,
    createdAt: TIMESTAMP,
    deliveredAt: NULLABLE_TIMESTAMP,
  },
  ["id", "endpointId", "event", "status", "attempts", "responseStatus", "lastError", "nextAttemptAt", "createdAt", "deliveredAt"],
);

const SETTLEMENT_ENTRY = object(
  {
    payee: { type: "string" },
    amount: STRING_I128,
    merchantId: NULLABLE_STRING,
  },
  ["payee", "amount", "merchantId"],
);

const SETTLEMENT_WINDOW = object(
  {
    id: { type: "string" },
    token: { type: "string" },
    periodStart: TIMESTAMP,
    periodEnd: TIMESTAMP,
    status: { type: "string", enum: ["PENDING", "OPEN", "CLOSED", "EXECUTED", "CANCELLED"], description: "PENDING awaits on-chain open confirmation" },
    total: STRING_I128,
    windowIdOnChain: NULLABLE_STRING,
    txHash: NULLABLE_STRING,
    createdAt: TIMESTAMP,
    executedAt: NULLABLE_TIMESTAMP,
    entries: array(ref("SettlementEntry")),
  },
  ["id", "token", "periodStart", "periodEnd", "status", "total", "windowIdOnChain", "txHash", "createdAt", "executedAt", "entries"],
);

const API_KEY = object(
  {
    id: { type: "string" },
    name: { type: "string" },
    prefix: { type: "string" },
    merchantId: NULLABLE_STRING,
    scopes: { ...array({ type: "string", enum: [...apiKeyScopes] }), description: "Granted least-privilege scopes" },
    createdAt: TIMESTAMP,
    lastUsedAt: NULLABLE_TIMESTAMP,
    revokedAt: NULLABLE_TIMESTAMP,
  },
  ["id", "name", "prefix", "merchantId", "scopes", "createdAt", "lastUsedAt", "revokedAt"],
);

const API_KEY_CREATED = object(
  {
    ...(API_KEY.properties as Record<string, OpenApiSchema>),
    key: { type: "string", description: "Full API key returned once at creation time" },
  },
  ["id", "name", "prefix", "merchantId", "scopes", "createdAt", "lastUsedAt", "revokedAt", "key"],
);

const AUDIT_LOG = object(
  {
    id: { type: "string" },
    actorId: NULLABLE_STRING,
    actorAddress: NULLABLE_STRING,
    action: { type: "string" },
    entity: { type: "string" },
    entityId: NULLABLE_STRING,
    metadata: { nullable: true },
    ip: NULLABLE_STRING,
    createdAt: TIMESTAMP,
  },
  ["id", "actorId", "actorAddress", "action", "entity", "entityId", "metadata", "ip", "createdAt"],
);

const INDEXER_STATUS = object(
  {
    unresolvedFailures: { type: "integer" },
    checkpoints: array(
      object(
        {
          contractId: { type: "string" },
          lastLedger: { type: "integer" },
          updatedAt: TIMESTAMP,
        },
        ["contractId", "lastLedger", "updatedAt"],
      ),
    ),
    recent: array(
      object(
        {
          id: { type: "string" },
          contractId: { type: "string" },
          txHash: { type: "string" },
          ledger: { type: "integer" },
          kind: { type: "string" },
          reason: { type: "string" },
          attempts: { type: "integer" },
          createdAt: TIMESTAMP,
        },
        ["id", "contractId", "txHash", "ledger", "kind", "reason", "attempts", "createdAt"],
      ),
    ),
  },
  ["unresolvedFailures", "checkpoints", "recent"],
);

const INDEXER_FAILURE = object(
  {
    id: { type: "string" },
    contractId: { type: "string" },
    eventIndex: { type: "integer" },
    txHash: { type: "string" },
    ledger: { type: "integer" },
    kind: { type: "string" },
    reason: { type: "string" },
    attempts: { type: "integer" },
    createdAt: TIMESTAMP,
  },
  ["id", "contractId", "eventIndex", "txHash", "ledger", "kind", "reason", "attempts", "createdAt"],
);

const INDEXER_REPLAY = object(
  {
    contractId: { type: "string" },
    fromLedger: { type: "integer" },
    pages: { type: "integer" },
    fetched: { type: "integer" },
    inserted: { type: "integer" },
    skipped: { type: "integer" },
    applied: { type: "integer" },
    failed: { type: "integer" },
    lastLedger: { type: "integer" },
    done: { type: "boolean" },
  },
  ["contractId", "fromLedger", "pages", "fetched", "inserted", "skipped", "applied", "failed", "lastLedger", "done"],
);

const INDEXER_CONSISTENCY = object(
  {
    generatedAt: TIMESTAMP,
    ok: { type: "boolean" },
    contracts: array(
      object(
        {
          contractId: { type: "string" },
          configured: { type: "boolean" },
          lastLedger: { type: "integer", nullable: true },
          cursor: NULLABLE_STRING,
          lagMinutes: { type: "number", nullable: true },
          stale: { type: "boolean" },
        },
        ["contractId", "configured", "lastLedger", "cursor", "lagMinutes", "stale"],
      ),
    ),
    events: object(
      {
        total: { type: "integer" },
        byKind: { type: "object", additionalProperties: { type: "integer" } },
        oldestLedger: { type: "integer", nullable: true },
        latestLedger: { type: "integer", nullable: true },
      },
      ["total", "byKind", "oldestLedger", "latestLedger"],
    ),
    failures: object(
      {
        unresolved: { type: "integer" },
        oldestUnresolvedAt: NULLABLE_TIMESTAMP,
        maxAttempts: { type: "integer" },
      },
      ["unresolved", "oldestUnresolvedAt", "maxAttempts"],
    ),
    gaps: object(
      {
        unresolved: { type: "integer" },
        oldestDetectedAt: NULLABLE_TIMESTAMP,
        items: array(
          object(
            {
              id: { type: "string" },
              contractId: { type: "string" },
              requestedStartLedger: { type: "integer" },
              retainedOldestLedger: { type: "integer" },
              retainedLatestLedger: { type: "integer" },
              reason: { type: "string" },
              detectedAt: TIMESTAMP,
            },
            ["id", "contractId", "requestedStartLedger", "retainedOldestLedger", "retainedLatestLedger", "reason", "detectedAt"],
          ),
        ),
      },
      ["unresolved", "oldestDetectedAt", "items"],
    ),
    invariants: object(
      {
        settledWithoutContractLink: { type: "integer" },
        paidInvoicesWithoutPayment: { type: "integer" },
        executedWindowsWithoutTx: { type: "integer" },
        unknownEvents: { type: "integer" },
        feeDriftPayments: { type: "integer" },
      },
      ["settledWithoutContractLink", "paidInvoicesWithoutPayment", "executedWindowsWithoutTx", "unknownEvents", "feeDriftPayments"],
    ),
    pending: object(
      {
        escrows: { type: "integer" },
        subscriptionPlans: { type: "integer" },
        subscriptions: { type: "integer" },
        settlementWindows: { type: "integer" },
        stale: { type: "integer" },
      },
      ["escrows", "subscriptionPlans", "subscriptions", "settlementWindows", "stale"],
    ),
    feeDriftPayments: object(
      {
        count: { type: "integer" },
        items: array(
          object(
            {
              id: { type: "string" },
              merchantId: { type: "string" },
              contractPaymentId: NULLABLE_STRING,
              txHash: NULLABLE_STRING,
              amount: STRING_I128,
              quotedFee: { type: "string" },
              settledFee: STRING_I128,
              settledNet: STRING_I128,
            },
            ["id", "merchantId", "contractPaymentId", "txHash", "amount", "quotedFee", "settledFee", "settledNet"],
          ),
        ),
      },
      ["count", "items"],
    ),
  },
  ["generatedAt", "ok", "contracts", "events", "failures", "gaps", "invariants", "pending", "feeDriftPayments"],
);

const HEALTH_INDEXER = object(
  {
    status: { type: "string", enum: ["up", "stale", "not_started", "unavailable"] },
    lagSeconds: { type: "integer", nullable: true },
    checkpoints: { type: "integer", nullable: true },
    unresolvedFailures: { type: "integer", nullable: true },
    unresolvedGaps: { type: "integer", nullable: true },
  },
  ["status", "lagSeconds", "checkpoints", "unresolvedFailures", "unresolvedGaps"],
);

const HEALTH_RESPONSE = object(
  {
    status: { type: "string", enum: ["ok", "degraded"] },
    uptimeSeconds: { type: "integer" },
    version: { type: "string" },
    database: { type: "string", enum: ["up", "down"] },
    soroban: { type: "string", enum: ["up", "down", "not_configured"] },
    redis: { type: "string", enum: ["up", "down", "not_configured"] },
    indexer: ref("HealthIndexer"),
    network: { type: "string", enum: ["futurenet", "testnet", "mainnet"], nullable: true },
    networkPassphrase: { ...NULLABLE_STRING },
    contracts: { type: "object", additionalProperties: { type: "boolean" } },
  },
  ["status", "uptimeSeconds", "version", "database", "soroban", "redis", "indexer", "network", "networkPassphrase", "contracts"],
);

const READY_RESPONSE = object(
  {
    ready: { type: "boolean" },
    database: { type: "string", enum: ["up", "down"] },
    soroban: { type: "string", enum: ["up", "down", "not_configured"] },
    redis: { type: "string", enum: ["up", "down", "not_configured"] },
    indexer: ref("HealthIndexer"),
  },
  ["ready", "database", "soroban", "redis", "indexer"],
);

const ANALYTICS_TOKEN_OVERVIEW = object(
  {
    token: { type: "string" },
    grossVolume: STRING_I128,
    feesPaid: STRING_I128,
    refundedVolume: STRING_I128,
    paymentCount: { type: "integer" },
    settledCount: { type: "integer" },
    refundCount: { type: "integer" },
    pendingRefunds: { type: "integer" },
    averagePayment: STRING_I128,
    daily: array(
      object(
        {
          date: { type: "string", format: "date" },
          volume: STRING_I128,
          count: { type: "integer" },
        },
        ["date", "volume", "count"],
      ),
    ),
  },
  ["token", "grossVolume", "feesPaid", "refundedVolume", "paymentCount", "settledCount", "refundCount", "pendingRefunds", "averagePayment", "daily"],
);

const ANALYTICS_OVERVIEW = object(
  {
    merchantId: { type: "string" },
    range: object(
      {
        from: { type: "string", format: "date-time", description: "Inclusive start of the window." },
        to: { type: "string", format: "date-time", description: "Exclusive end of the window." },
      },
      ["from", "to"],
    ),
    pendingRefunds: { type: "integer" },
    byToken: array(ref("AnalyticsTokenOverview")),
  },
  ["merchantId", "range", "pendingRefunds", "byToken"],
);

const TREASURY_TOKEN_OVERVIEW = object(
  {
    token: { type: "string" },
    feeRevenue: STRING_I128,
    grossVolume: STRING_I128,
    refundedVolume: STRING_I128,
    paymentCount: { type: "integer" },
  },
  ["token", "feeRevenue", "grossVolume", "refundedVolume", "paymentCount"],
);

const TREASURY_OVERVIEW = object(
  {
    vaultConfigured: { type: "boolean" },
    byToken: array(ref("TreasuryTokenOverview")),
  },
  ["vaultConfigured", "byToken"],
);

const SETTLEMENT_BATCH_CREATED = object(
  {
    window: ref("SettlementWindow"),
    intent: TRANSACTION_INTENT,
  },
  ["window", "intent"],
);

const SETTLEMENT_INTENTS = object(
  {
    windowIdOnChain: { type: "string" },
    intents: array(ref("TransactionIntent")),
  },
  ["windowIdOnChain", "intents"],
);

const SETTLEMENT_INTENT_WRAPPER = object(
  {
    intent: TRANSACTION_INTENT,
  },
  ["intent"],
);

const TRANSACTION_SUBMIT_RESULT = object(
  {
    hash: { type: "string" },
    status: { type: "string", enum: ["SUCCESS", "FAILED", "NOT_FOUND"] },
    pending: { type: "boolean", enum: [true] },
    ledger: { type: "integer" },
    returnValue: { nullable: true },
  },
  ["hash", "status"],
);

const SETTLEMENT_RUN_SUMMARY = object(
  {
    mode: { type: "string", enum: ["off", "prepare", "execute"] },
    skipped: { type: "string" },
    releasedPayments: { type: "integer" },
    batchesCreated: { type: "integer" },
    paymentsAssigned: { type: "integer" },
    assignedTotal: STRING_I128,
    batches: array({ type: "object" }),
    execution: object(
      {
        attempted: { type: "integer" },
        executed: { type: "integer" },
        pending: { type: "integer" },
        failed: { type: "integer" },
        skipped: { type: "string" },
      },
      ["attempted", "executed", "pending", "failed"],
    ),
    alerts: { type: "integer" },
    errors: array({ type: "string" }),
  },
  ["mode", "releasedPayments", "batchesCreated", "paymentsAssigned", "assignedTotal", "batches", "execution", "alerts", "errors"],
);

const SETTLEMENT_AUTOMATION_ITEM = object(
  {
    id: { type: "string" },
    token: { type: "string" },
    status: { type: "string" },
    total: STRING_I128,
    periodStart: TIMESTAMP,
    periodEnd: TIMESTAMP,
    windowIdOnChain: NULLABLE_STRING,
    txHash: NULLABLE_STRING,
    attempts: { type: "integer" },
    lastError: NULLABLE_STRING,
    lastAttemptAt: NULLABLE_TIMESTAMP,
    nextAttemptAt: NULLABLE_TIMESTAMP,
    terminalAt: NULLABLE_TIMESTAMP,
    createdAt: TIMESTAMP,
    executedAt: NULLABLE_TIMESTAMP,
    entries: array(
      object(
        {
          payee: { type: "string" },
          amount: STRING_I128,
          paymentCount: { type: "integer" },
        },
        ["payee", "amount", "paymentCount"],
      ),
    ),
  },
  ["id", "token", "status", "total", "periodStart", "periodEnd", "windowIdOnChain", "txHash", "attempts", "lastError", "lastAttemptAt", "nextAttemptAt", "terminalAt", "createdAt", "executedAt", "entries"],
);

const SETTLEMENT_AUTOMATION_STATUS = object(
  {
    mode: { type: "string", enum: ["off", "prepare", "execute"] },
    operatorAddress: NULLABLE_STRING,
    executorAvailable: { type: "boolean" },
    items: array(ref("SettlementAutomationItem")),
    nextCursor: NULLABLE_STRING,
  },
  ["mode", "operatorAddress", "executorAvailable", "items", "nextCursor"],
);

const SETTLEMENT_RETRY_RESULT = object(
  {
    retrying: { type: "boolean" },
    nextAttemptAt: TIMESTAMP,
  },
  ["retrying", "nextAttemptAt"],
);

const RECONCILIATION_PAYMENT_TOTALS = object(
  {
    count: { type: "integer" },
    gross: STRING_I128,
    fees: STRING_I128,
    refunded: STRING_I128,
    payable: STRING_I128,
    allocated: STRING_I128,
    unallocated: STRING_I128,
  },
  ["count", "gross", "fees", "refunded", "payable", "allocated", "unallocated"],
);

const RECONCILIATION_MERCHANT = object(
  {
    merchantId: { type: "string" },
    name: { type: "string" },
    settlementAddress: { type: "string" },
    paymentCount: { type: "integer" },
    gross: STRING_I128,
    fees: STRING_I128,
    refunded: STRING_I128,
    payable: STRING_I128,
    allocated: STRING_I128,
  },
  ["merchantId", "name", "settlementAddress", "paymentCount", "gross", "fees", "refunded", "payable", "allocated"],
);

const RECONCILIATION_WINDOW_STAT = object(
  {
    token: { type: "string" },
    status: { type: "string" },
    count: { type: "integer" },
    total: STRING_I128,
  },
  ["token", "status", "count", "total"],
);

const RECONCILIATION_WINDOWS = object(
  {
    byStatus: {
      type: "object",
      additionalProperties: ref("ReconciliationWindowStat"),
    },
    stale: { type: "integer" },
    failed: { type: "integer" },
  },
  ["byStatus", "stale", "failed"],
);

const RECONCILIATION_TREASURY = object(
  {
    feeRevenue: STRING_I128,
    grossVolume: STRING_I128,
    refundedVolume: STRING_I128,
  },
  ["feeRevenue", "grossVolume", "refundedVolume"],
);

const RECONCILIATION_WINDOW_MISMATCH = object(
  {
    token: { type: "string" },
    id: { type: "string" },
    total: STRING_I128,
    entryTotal: STRING_I128,
  },
  ["id", "total", "entryTotal"],
);

const RECONCILIATION_INVARIANTS = object(
  {
    settledWithoutTx: { type: "integer" },
    paidInvoicesWithoutPayment: { type: "integer" },
    executedWithoutTx: { type: "integer" },
    unallocatedPayments: { type: "integer" },
    windowTotalMismatch: array(ref("ReconciliationWindowMismatch")),
  },
  [
    "settledWithoutTx",
    "paidInvoicesWithoutPayment",
    "executedWithoutTx",
    "unallocatedPayments",
    "windowTotalMismatch",
  ],
);

const RECONCILIATION_TOKEN_REPORT = object(
  {
    token: { type: "string" },
    payments: ref("ReconciliationPaymentTotals"),
    merchants: array(ref("ReconciliationMerchant")),
    windows: ref("ReconciliationWindows"),
    treasury: ref("ReconciliationTreasury"),
    invariants: ref("ReconciliationInvariants"),
  },
  ["token", "payments", "merchants", "windows", "treasury", "invariants"],
);

const RECONCILIATION_RESULT = object(
  {
    generatedAt: TIMESTAMP,
    filters: object(
      {
        merchantId: NULLABLE_STRING,
        token: NULLABLE_STRING,
      },
      ["merchantId", "token"],
    ),
    settings: object(
      {
        mode: { type: "string" },
        holdHours: { type: "number" },
        maxEntries: { type: "integer" },
        retryMinutes: { type: "number" },
        alertMinutes: { type: "number" },
        executorAvailable: { type: "boolean" },
      },
      ["mode", "holdHours", "maxEntries", "retryMinutes", "alertMinutes", "executorAvailable"],
    ),
    tokens: array(ref("ReconciliationTokenReport")),
    invariants: ref("ReconciliationInvariants"),
    payments: { ...RECONCILIATION_PAYMENT_TOTALS, nullable: true },
    merchants: { ...array(ref("ReconciliationMerchant")), nullable: true },
    windows: { ...RECONCILIATION_WINDOWS, nullable: true },
    treasury: { ...RECONCILIATION_TREASURY, nullable: true },
  },
  ["generatedAt", "filters", "settings", "tokens", "invariants", "payments", "merchants", "windows", "treasury"],
);

const API_ERROR_BODY = object(
  {
    statusCode: { type: "integer", example: 400 },
    code: { type: "string", example: "VALIDATION_FAILED" },
    message: { type: "string" },
    details: { nullable: true, description: "Optional structured error details" },
    requestId: { type: "string", description: "Request correlation id when available" },
  },
  ["statusCode", "code", "message"],
);

const REQUEST_SCHEMAS: Record<string, OpenApiSchema> = {
  RegisterInput: object(
    {
      email: { type: "string", format: "email", maxLength: 320 },
      password: { type: "string", minLength: 10, maxLength: 128 },
      displayName: { type: "string", minLength: 1, maxLength: 80 },
    },
    ["email", "password"],
  ),
  LoginInput: object(
    {
      email: { type: "string", format: "email", maxLength: 320 },
      password: { type: "string", minLength: 10, maxLength: 128 },
    },
    ["email", "password"],
  ),
  RequestPasswordResetInput: object(
    { email: { type: "string", format: "email", maxLength: 320 } },
    ["email"],
  ),
  RequestEmailVerificationInput: object(
    { email: { type: "string", format: "email", maxLength: 320 } },
    ["email"],
  ),
  VerifyEmailInput: object(
    { token: { type: "string", minLength: 32, maxLength: 128 } },
    ["token"],
  ),
  ResetPasswordInput: object(
    {
      token: { type: "string", minLength: 32, maxLength: 128 },
      newPassword: { type: "string", minLength: 10, maxLength: 128 },
    },
    ["token", "newPassword"],
  ),
  ChangePasswordInput: object(
    {
      currentPassword: { type: "string", minLength: 10, maxLength: 128 },
      newPassword: { type: "string", minLength: 10, maxLength: 128 },
    },
    ["currentPassword", "newPassword"],
  ),
  WalletChallengeInput: object({ address: ADDRESS }, ["address"]),
  WalletVerifyInput: object(
    {
      address: ADDRESS,
      nonce: { type: "string", minLength: 16, maxLength: 128 },
      signature: { type: "string", minLength: 16, maxLength: 256 },
    },
    ["address", "nonce", "signature"],
  ),
  CreateMerchantInput: object(
    {
      name: { type: "string", minLength: 1, maxLength: 64 },
      ownerAddress: ADDRESS,
      settlementAddress: ADDRESS,
      feeBps: {
        type: "integer",
        minimum: 0,
        maximum: 1000,
        default: 250,
        description: "Legacy fallback only; registered merchants use FeeManager.",
      },
      website: { type: "string", format: "uri", maxLength: 200 },
      description: { type: "string", maxLength: 500 },
    },
    ["name", "ownerAddress", "settlementAddress"],
  ),
  UpdateMerchantInput: object({
    name: { type: "string", minLength: 1, maxLength: 64 },
    settlementAddress: ADDRESS,
    website: { type: "string", format: "uri", maxLength: 200, nullable: true },
    description: { type: "string", maxLength: 500, nullable: true },
  }),
  EffectiveFeeRate: EFFECTIVE_FEE_RATE,
  FeeBpsInput: object(
    { feeBps: { type: "integer", minimum: 0, maximum: 1000 } },
    ["feeBps"],
  ),
  MerchantFeeOverrideInput: object(
    { feeBps: { type: "integer", minimum: 0, maximum: 1000, nullable: true } },
    ["feeBps"],
  ),
  UpdateMerchantSettlementInput: object({ settlementAddress: ADDRESS }, ["settlementAddress"]),
  CreatePaymentInput: object(
    {
      merchantId: { type: "string", minLength: 1 },
      token: ADDRESS,
      amount: POSITIVE_I128,
      memo: { type: "string", maxLength: 64 },
      payerAddress: ADDRESS,
    },
    ["merchantId", "token", "amount"],
  ),
  ConfirmPaymentInput: object(
    {
      txHash: TX_HASH,
      contractPaymentId: { type: "string", pattern: "^\\d+$" },
    },
    ["txHash"],
  ),
  CreateInvoiceInput: object(
    {
      merchantId: { type: "string", minLength: 1 },
      token: ADDRESS,
      amount: POSITIVE_I128,
      memo: { type: "string", maxLength: 64 },
      dueAt: TIMESTAMP,
      customerEmail: { type: "string", format: "email", maxLength: 320 },
    },
    ["merchantId", "token", "amount", "dueAt"],
  ),
  PayInvoiceIntentInput: object({ payer: ADDRESS }, ["payer"]),
  CreatePaymentLinkInput: object(
    {
      merchantId: { type: "string", minLength: 1 },
      token: ADDRESS,
      amount: POSITIVE_I128,
      memo: { type: "string", maxLength: 64 },
      description: { type: "string", maxLength: 200 },
      expiresAt: TIMESTAMP,
      maxUses: { type: "integer", minimum: 1, maximum: 100000 },
      slug: { type: "string", minLength: 3, maxLength: 64, pattern: "^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$" },
    },
    ["merchantId", "token", "amount"],
  ),
  UpdatePaymentLinkInput: object({
    active: { type: "boolean" },
    description: { type: "string", maxLength: 200, nullable: true },
    expiresAt: { ...TIMESTAMP, nullable: true },
    maxUses: { type: "integer", minimum: 1, maximum: 100000, nullable: true },
  }),
  CreateEscrowInput: object(
    {
      merchantId: { type: "string", minLength: 1 },
      payerAddress: ADDRESS,
      payeeAddress: ADDRESS,
      arbiterAddress: ADDRESS,
      token: ADDRESS,
      amount: POSITIVE_I128,
      releaseAt: {
        ...TIMESTAMP,
        description:
          "Release timestamp; must be strictly in the future and no more than 365 days ahead",
      },
    },
    ["merchantId", "payerAddress", "payeeAddress", "arbiterAddress", "token", "amount", "releaseAt"],
  ),
  EscrowResolveInput: object({ releaseToPayee: { type: "boolean", default: true } }),
  RequestRefundInput: object(
    {
      paymentId: { type: "string", minLength: 1 },
      amount: POSITIVE_I128,
      reason: { type: "string", minLength: 1, maxLength: 128 },
    },
    ["paymentId", "amount", "reason"],
  ),
  RejectRefundInput: object({
    reason: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      pattern: "^[^\\u0000-\\u001F\\u007F]+$",
      description: "Optional trimmed reason; control characters are not allowed",
    },
  }),
  CreatePlanInput: object(
    {
      merchantId: { type: "string", minLength: 1 },
      token: ADDRESS,
      amount: {
        ...POSITIVE_I128,
        description:
          "Positive i128 stroop amount encoded as a decimal string, at most 1000000000000000",
      },
      intervalSecs: {
        type: "integer",
        minimum: SUBSCRIPTION_MIN_INTERVAL_SECS,
        maximum: SUBSCRIPTION_MAX_INTERVAL_SECS,
      },
    },
    ["merchantId", "token", "amount", "intervalSecs"],
  ),
  SubscribeInput: object(
    {
      planId: { type: "string", minLength: 1 },
      subscriber: ADDRESS,
      cycles: { type: "integer", minimum: 1, maximum: SUBSCRIPTION_MAX_CYCLES },
    },
    ["planId", "subscriber", "cycles"],
  ),
  TopUpSubscriptionInput: object(
    {
      cycles: { type: "integer", minimum: 1, maximum: SUBSCRIPTION_MAX_CYCLES },
    },
    ["cycles"],
  ),
  CreateWebhookInput: object(
    {
      merchantId: { type: "string", minLength: 1 },
      url: { type: "string", format: "uri", maxLength: 500 },
      events: array({
        type: "string",
        enum: [
          "payment.settled", "payment.refunded", "invoice.paid", "invoice.expired",
          "escrow.released", "escrow.disputed", "refund.requested", "refund.approved",
          "subscription.charged", "merchant.status_changed",
        ],
      }),
    },
    ["merchantId", "url", "events"],
  ),
  UpdateWebhookInput: object(
    {
      url: { type: "string", format: "uri", maxLength: 500 },
      events: array({
        type: "string",
        enum: [
          "payment.settled", "payment.refunded", "invoice.paid", "invoice.expired",
          "escrow.released", "escrow.disputed", "refund.requested", "refund.approved",
          "subscription.charged", "merchant.status_changed",
        ],
        minItems: 1,
      }),
      active: { type: "boolean" },
    },
    [],
  ),
  CreateApiKeyInput: object(
    {
      name: { type: "string", minLength: 1, maxLength: 60 },
      merchantId: { type: "string" },
      scopes: {
        ...array({ type: "string", enum: [...apiKeyScopes] }),
        minItems: 1,
        description: "Allowed scopes; omit for the documented read-only least-privilege default",
      },
    },
    ["name"],
  ),
  WithdrawInput: object(
    {
      token: CONTRACT_ADDRESS,
      to: ACCOUNT_ADDRESS,
      amount: POSITIVE_I128,
    },
    ["token", "to", "amount"],
  ),
  SettlementBatchInput: object(
    {
      token: CONTRACT_ADDRESS,
      periodStart: TIMESTAMP,
      periodEnd: TIMESTAMP,
      entries: {
        type: "array",
        minItems: 1,
        maxItems: SETTLEMENT_MAX_ENTRIES,
        items: object(
          {
            payee: ACCOUNT_ADDRESS,
            amount: POSITIVE_I128,
            merchantId: { type: "string" },
          },
          ["payee", "amount"],
        ),
      },
    },
    ["token", "periodStart", "periodEnd", "entries"],
  ),
  SettlementLinkInput: object({ windowId: { type: "string", pattern: "^[1-9][0-9]*$" } }, ["windowId"]),
  IndexerReplayInput: object(
    {
      contract: { type: "string", minLength: 1 },
      fromLedger: { type: "integer", minimum: 0 },
      maxPages: { type: "integer", minimum: 1, maximum: 50, default: 10 },
    },
    ["contract"],
  ),
  SettlementRunInput: object({
    execute: { type: "boolean", description: "Explicit signed execution; ADMIN is required when true" },
    force: { type: "boolean", description: "Run even when automation mode is off" },
  }),
  SubmitTransactionInput: object(
    { xdr: { type: "string", minLength: 32, maxLength: 100000 } },
    ["xdr"],
  ),
};

export const OPENAPI_COMPONENT_SCHEMAS: Record<string, OpenApiSchema> = {
  ApiErrorBody: API_ERROR_BODY,
  Page: pageOf({}),
  AssetRecord: ASSET_RECORD,
  AssetListResponse: object(
    {
      network: { type: "string", enum: ["futurenet", "testnet", "mainnet"] },
      items: array(ref("AssetRecord")),
    },
    ["network", "items"],
  ),
  AuthSession: AUTH_SESSION,
  SessionUser: SESSION_USER,
  AuthUser: AUTH_USER,
  AccountActionAccepted: object(
    { accepted: { type: "boolean", enum: [true] } },
    ["accepted"],
  ),
  EmailVerified: object({ verified: { type: "boolean", enum: [true] } }, ["verified"]),
  PasswordChanged: object({ changed: { type: "boolean", enum: [true] } }, ["changed"]),
  CsrfTokenResponse: object({ csrfToken: { type: "string" } }, ["csrfToken"]),
  WalletChallengeResponse: object(
    {
      nonce: { type: "string" },
      message: { type: "string" },
      expiresAt: TIMESTAMP,
    },
    ["nonce", "message", "expiresAt"],
  ),
  RevokedResponse: object({ revoked: { type: "boolean", enum: [true] } }, ["revoked"]),
  MerchantRecord: MERCHANT_RECORD,
  MerchantPage: pageOf("MerchantRecord"),
  PaymentRecord: PAYMENT_RECORD,
  PaymentPage: pageOf("PaymentRecord"),
  InvoiceRecord: INVOICE_RECORD,
  PublicInvoiceRecord: PUBLIC_INVOICE_RECORD,
  InvoicePage: pageOf("InvoiceRecord"),
  PaymentLinkRecord: PAYMENT_LINK_RECORD,
  PublicPaymentLinkRecord: PUBLIC_PAYMENT_LINK_RECORD,
  PaymentLinkPage: pageOf("PaymentLinkRecord"),
  EscrowRecord: ESCROW_RECORD,
  EscrowPage: pageOf("EscrowRecord"),
  RefundRecord: REFUND_RECORD,
  RefundPage: pageOf("RefundRecord"),
  RefundApprovalResponse: object(
    {
      refund: ref("RefundRecord"),
      transaction: { ...TRANSACTION_INTENT, nullable: true },
    },
    ["refund", "transaction"],
  ),
  SubscriptionPlanRecord: PLAN_RECORD,
  SubscriptionPlanPage: pageOf("SubscriptionPlanRecord"),
  SubscriptionRecord: SUBSCRIPTION_RECORD,
  SubscriptionPage: pageOf("SubscriptionRecord"),
  SubscribeResponse: object(
    {
      subscription: ref("SubscriptionRecord"),
      transaction: { ...TRANSACTION_INTENT, nullable: true },
    },
    ["subscription", "transaction"],
  ),
  TopUpSubscriptionResponse: object(
    {
      subscription: ref("SubscriptionRecord"),
      transaction: TRANSACTION_INTENT,
    },
    ["subscription", "transaction"],
  ),
  TransactionIntent: TRANSACTION_INTENT,
  NotificationRecord: NOTIFICATION_RECORD,
  NotificationPage: pageOf("NotificationRecord"),
  WebhookEndpoint: WEBHOOK_ENDPOINT,
  WebhookEndpointCreated: WEBHOOK_ENDPOINT_CREATED,
  WebhookSecretRotation: WEBHOOK_SECRET_ROTATION,
  WebhookEndpointPage: pageOf("WebhookEndpoint"),
  WebhookDelivery: WEBHOOK_DELIVERY,
  WebhookDeliveryPage: pageOf("WebhookDelivery"),
  SettlementEntry: SETTLEMENT_ENTRY,
  SettlementWindow: SETTLEMENT_WINDOW,
  SettlementWindowPage: pageOf("SettlementWindow"),
  SettlementBatchCreatedResponse: SETTLEMENT_BATCH_CREATED,
  SettlementIntentsResponse: SETTLEMENT_INTENTS,
  SettlementIntentResponse: SETTLEMENT_INTENT_WRAPPER,
  ApiKey: API_KEY,
  ApiKeyCreated: API_KEY_CREATED,
  ApiKeyPage: pageOf("ApiKey"),
  AuditLog: AUDIT_LOG,
  AuditLogPage: pageOf("AuditLog"),
  IndexerStatusResponse: INDEXER_STATUS,
  IndexerFailure: INDEXER_FAILURE,
  IndexerFailurePage: pageOf("IndexerFailure"),
  IndexerResolveResponse: object({ resolved: { type: "boolean", enum: [true] } }, ["resolved"]),
  IndexerReplayResponse: INDEXER_REPLAY,
  ConsistencyReport: INDEXER_CONSISTENCY,
  HealthIndexer: HEALTH_INDEXER,
  HealthResponse: HEALTH_RESPONSE,
  ReadyResponse: READY_RESPONSE,
  AnalyticsTokenOverview: ANALYTICS_TOKEN_OVERVIEW,
  AnalyticsOverview: ANALYTICS_OVERVIEW,
  TreasuryTokenOverview: TREASURY_TOKEN_OVERVIEW,
  TreasuryOverview: TREASURY_OVERVIEW,
  TransactionSubmitResult: TRANSACTION_SUBMIT_RESULT,
  SettlementRunSummary: SETTLEMENT_RUN_SUMMARY,
  SettlementAutomationItem: SETTLEMENT_AUTOMATION_ITEM,
  SettlementAutomationStatus: SETTLEMENT_AUTOMATION_STATUS,
  SettlementRetryResult: SETTLEMENT_RETRY_RESULT,
  ReconciliationPaymentTotals: RECONCILIATION_PAYMENT_TOTALS,
  ReconciliationMerchant: RECONCILIATION_MERCHANT,
  ReconciliationWindowStat: RECONCILIATION_WINDOW_STAT,
  ReconciliationWindows: RECONCILIATION_WINDOWS,
  ReconciliationTreasury: RECONCILIATION_TREASURY,
  ReconciliationWindowMismatch: RECONCILIATION_WINDOW_MISMATCH,
  ReconciliationInvariants: RECONCILIATION_INVARIANTS,
  ReconciliationTokenReport: RECONCILIATION_TOKEN_REPORT,
  ReconciliationResult: RECONCILIATION_RESULT,
  DeletedResponse: object({ deleted: { type: "boolean", enum: [true] } }, ["deleted"]),
  ReadResponse: object({ read: { type: "integer" } }, ["read"]),
  MarkReadResponse: object({ read: { type: "boolean", enum: [true] } }, ["read"]),
  ...REQUEST_SCHEMAS,
};

export interface OpenApiQueryParam {
  name: string;
  required?: boolean;
  description?: string;
  schema?: OpenApiSchema;
}

export interface OpenApiPathParam {
  name: string;
  description?: string;
  schema?: OpenApiSchema;
}

export interface OpenApiHeaderParam {
  name: string;
  required?: boolean;
  description?: string;
  schema?: OpenApiSchema;
}

export interface OpenApiRouteOptions {
  summary: string;
  description?: string;
  public?: boolean;
  roles?: UserRole[];
  body?: string;
  status?: 200 | 201 | 202;
  response?: SchemaLike;
  responseDescription?: string;
  query?: OpenApiQueryParam[];
  params?: OpenApiPathParam[];
  headers?: OpenApiHeaderParam[];
  errors?: number[];
  extraResponses?: Array<{ status: number; description: string; schema?: SchemaLike }>;
}

function schemaOf(value: SchemaLike | undefined): OpenApiSchema | undefined {
  if (!value) return undefined;
  return typeof value === "string" ? ref(value) : value;
}

const STATUS_DESCRIPTIONS: Record<number, string> = {
  400: "Validation failed or invalid request",
  401: "Authentication required or invalid credentials",
  403: "Forbidden (role, CSRF/origin check, or resource access)",
  404: "Resource not found",
  409: "Conflict with current state or idempotency key",
  413: "Request body too large",
  422: "Unprocessable request",
  429: "Rate limit exceeded",
  500: "Internal server error",
  502: "Bad gateway",
  503: "Service unavailable or required contract/worker not configured",
};

/**
 * Composes route metadata so every operation in the generated document has a
 * summary, parameters/body, typed success response, consistent error envelope,
 * and explicit authentication/role markers.
 */
export function ApiRoute(options: OpenApiRouteOptions): MethodDecorator & ClassDecorator {
  const isPublic = options.public === true;
  const descriptionParts = [options.description].filter(
    (part): part is string => Boolean(part && part.trim()),
  );
  if (options.roles?.length) {
    descriptionParts.push(
      `Required role: ${options.roles.join(" or ")} (ADMIN is always allowed).`,
    );
  }
  const decorators: (ClassDecorator | MethodDecorator)[] = [
    ApiOperation({
      summary: options.summary,
      ...(descriptionParts.length > 0 ? { description: descriptionParts.join(" ") } : {}),
    }),
  ];
  if (isPublic) {
    decorators.push(ApiExtension("x-public", true));
  } else {
    decorators.push(ApiBearerAuth(), ApiSecurity("api-key"));
  }
  if (options.roles?.length) {
    decorators.push(ApiExtension("x-required-roles", options.roles));
  }
  if (options.body) {
    decorators.push(ApiBody({ required: true, schema: ref(options.body) }));
  }
  for (const header of options.headers ?? []) {
    decorators.push(
      ApiHeader({
        name: header.name,
        required: header.required ?? false,
        description: header.description,
        schema: header.schema ?? { type: "string" },
      }),
    );
  }
  for (const param of options.params ?? []) {
    decorators.push(
      ApiParam({
        name: param.name,
        required: true,
        description: param.description,
        schema: param.schema ?? { type: "string" },
      }),
    );
  }
  for (const query of options.query ?? []) {
    decorators.push(
      ApiQuery({
        name: query.name,
        required: query.required ?? false,
        description: query.description,
        schema: query.schema ?? { type: "string" },
      }),
    );
  }

  const responses = new Map<number, { description: string; schema?: SchemaLike }>();
  if (options.response) {
    responses.set(options.status ?? 200, {
      description: options.responseDescription ?? "Successful response",
      schema: options.response,
    });
  }
  for (const extra of options.extraResponses ?? []) {
    responses.set(extra.status, { description: extra.description, schema: extra.schema });
  }
  const defaultErrors = isPublic ? [400, 429, 500] : [400, 401, 403, 429, 500];
  for (const status of new Set([...defaultErrors, ...(options.errors ?? [])])) {
    if (!responses.has(status)) {
      responses.set(status, {
        description: STATUS_DESCRIPTIONS[status] ?? "Error",
        schema: status === 503 ? ref("ApiErrorBody") : ref("ApiErrorBody"),
      });
    }
  }
  for (const [status, response] of responses) {
    decorators.push(
      ApiResponse({
        status,
        description: response.description,
        schema: schemaOf(response.schema),
      }),
    );
  }
  return applyDecorators(...decorators);
}

/** Adds all component schemas and fills public operations' security array. */
export function applyOpenApiComponents<T extends object>(document: T): T {
  const target = document as Record<string, unknown>;
  const components = (target.components as Record<string, unknown> | undefined) ?? {};
  const existing = (components.schemas as Record<string, OpenApiSchema> | undefined) ?? {};
  target.components = {
    ...components,
    schemas: { ...OPENAPI_COMPONENT_SCHEMAS, ...existing },
  };
  const paths =
    (target.paths as Record<string, Record<string, Record<string, unknown>>> | undefined) ?? {};
  for (const pathItem of Object.values(paths)) {
    for (const method of ["get", "post", "put", "patch", "delete", "options", "head"]) {
      const operation = pathItem[method];
      if (!operation) continue;
      if (!Array.isArray(operation.security) || operation.security.length === 0) {
        operation.security = [];
      }
    }
  }
  return document;
}
