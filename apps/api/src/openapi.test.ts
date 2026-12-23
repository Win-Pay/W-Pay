import type { INestApplication } from "@nestjs/common";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { MetadataScanner } from "@nestjs/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

type JsonObject = Record<string, unknown>;

const REQUIRED_COMPONENTS = [
  "ApiErrorBody",
  "Page",
  "PaymentRecord",
  "InvoiceRecord",
  "PublicInvoiceRecord",
  "PaymentLinkRecord",
  "EscrowRecord",
  "RefundRecord",
  "MerchantRecord",
  "AuthSession",
  "AccountActionAccepted",
  "EmailVerified",
  "PasswordChanged",
  "TransactionIntent",
  "CreatePaymentInput",
  "CreateInvoiceInput",
  "RegisterInput",
  "LoginInput",
];

const BODY_ROUTES: Record<string, string> = {
  "POST /v1/auth/register": "RegisterInput",
  "POST /v1/auth/login": "LoginInput",
  "POST /v1/auth/password-reset/request": "RequestPasswordResetInput",
  "POST /v1/auth/password-reset/confirm": "ResetPasswordInput",
  "POST /v1/auth/email/verification/request": "RequestEmailVerificationInput",
  "POST /v1/auth/email/verification/confirm": "VerifyEmailInput",
  "POST /v1/auth/password/change": "ChangePasswordInput",
  "POST /v1/auth/wallet/challenge": "WalletChallengeInput",
  "POST /v1/auth/wallet/verify": "WalletVerifyInput",
  "POST /v1/merchants": "CreateMerchantInput",
  "PATCH /v1/merchants/{id}": "UpdateMerchantInput",
  "POST /v1/merchants/{id}/settlement-intent": "UpdateMerchantSettlementInput",
  "POST /v1/payments": "CreatePaymentInput",
  "POST /v1/payments/{id}/confirm": "ConfirmPaymentInput",
  "POST /v1/invoices": "CreateInvoiceInput",
  "POST /v1/invoices/public/{number}/intent": "PayInvoiceIntentInput",
  "POST /v1/invoices/public/{number}/confirm": "ConfirmPaymentInput",
  "POST /v1/escrows": "CreateEscrowInput",
  "POST /v1/escrows/{id}/resolve": "EscrowResolveInput",
  "POST /v1/refunds": "RequestRefundInput",
  "POST /v1/refunds/{id}/reject": "RejectRefundInput",
  "POST /v1/refunds/{id}/reject-intent": "RejectRefundInput",
  "POST /v1/subscriptions/plans": "CreatePlanInput",
  "POST /v1/subscriptions": "SubscribeInput",
  "POST /v1/subscriptions/{id}/top-up": "TopUpSubscriptionInput",
  "POST /v1/payment-links": "CreatePaymentLinkInput",
  "PATCH /v1/payment-links/{id}": "UpdatePaymentLinkInput",
  "POST /v1/treasury/withdraw-intent": "WithdrawInput",
  "POST /v1/settlements/batches": "SettlementBatchInput",
  "POST /v1/settlements/{id}/link": "SettlementLinkInput",
  "POST /v1/api-keys": "CreateApiKeyInput",
  "POST /v1/admin/indexer/replay": "IndexerReplayInput",
  "POST /v1/admin/fees/default-intent": "FeeBpsInput",
  "POST /v1/admin/fees/merchants/{id}/intent": "MerchantFeeOverrideInput",
  "POST /v1/transactions/submit": "SubmitTransactionInput",
  "POST /v1/admin/settlements/run": "SettlementRunInput",
  "POST /v1/webhooks": "CreateWebhookInput",
  "PATCH /v1/webhooks/{id}": "UpdateWebhookInput",
};

const HEADER_ROUTES: Record<string, string[]> = {
  "POST /v1/auth/refresh": ["x-csrf-token"],
  "POST /v1/auth/logout": ["x-csrf-token"],
  "GET /v1/internal/maintenance": ["authorization"],
  "POST /v1/payments": ["Idempotency-Key"],
};

const QUERY_ROUTES: Record<string, string[]> = {
  "GET /v1/payments": ["merchantId", "status", "limit", "cursor"],
  "GET /v1/invoices": ["merchantId", "status", "limit", "cursor"],
  "GET /v1/merchants": ["status", "limit", "cursor"],
  "GET /v1/assets": ["code", "token"],
  "GET /v1/analytics/overview": ["merchantId", "from", "to", "days"],
  "GET /v1/settlements": ["merchantId", "limit", "cursor"],
  "GET /v1/admin/audit-logs": ["limit", "action", "entity", "cursor"],
  "GET /v1/admin/settlements/reconciliation": ["merchantId", "token"],
  "GET /v1/notifications": ["merchantId", "unreadOnly", "limit", "cursor"],
  "GET /v1/webhooks": ["merchantId"],
  "GET /v1/subscriptions/plans": ["merchantId", "limit", "cursor"],
};

function joinPath(...parts: string[]): string {
  const joined = parts
    .filter((part) => part !== "")
    .join("/")
    .replace(/\/+/g, "/")
    .replace(/^\/|\/$/g, "");
  return `/${joined}`.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

function operationEntry(
  document: JsonObject,
  path: string,
  method: string,
): JsonObject | undefined {
  const paths = document.paths as Record<string, Record<string, JsonObject>>;
  return paths[path]?.[method];
}

function schemaRef(schema: unknown): string | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const value = schema as { $ref?: string };
  return value.$ref;
}

describe("OpenAPI document", () => {
  let app: INestApplication;
  let document: JsonObject;
  let routes: Array<{ method: string; path: string; controller: string; handler: string }>;
  const originalEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    "PRISMA_SKIP_CONNECT",
    "NODE_ENV",
    "DATABASE_URL",
    "JWT_SECRET",
    "REDIS_URL",
    "SOROBAN_SOURCE_SECRET",
    "SETTLEMENT_AUTOMATION",
  ];

  beforeAll(async () => {
    for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
    process.env.PRISMA_SKIP_CONNECT = "1";
    process.env.NODE_ENV = "test";
    process.env.DATABASE_URL = "postgresql://wpay:wpay@localhost:5432/wpay";
    process.env.JWT_SECRET = "openapi-test-secret-that-is-at-least-32-chars";
    process.env.REDIS_URL = "";
    delete process.env.REDIS_URL;
    delete process.env.SOROBAN_SOURCE_SECRET;
    delete process.env.SETTLEMENT_AUTOMATION;

    const [{ createApp, createOpenApiDocument }, ...modules] = await Promise.all([
      import("./app"),
      import("./modules/auth"),
      import("./modules/assets"),
      import("./modules/invoices"),
      import("./modules/merchants"),
      import("./modules/operations"),
      import("./modules/payment-links"),
      import("./modules/payments"),
      import("./modules/platform"),
      import("./settlement.controller"),
      import("./webhooks/webhooks.controller"),
      import("./maintenance"),
    ]);
    const controllers = [
      (modules[0] as typeof import("./modules/auth")).AuthController,
      (modules[1] as typeof import("./modules/assets")).AssetsController,
      (modules[2] as typeof import("./modules/invoices")).InvoicesController,
      (modules[3] as typeof import("./modules/merchants")).MerchantsController,
      (modules[4] as typeof import("./modules/operations")).EscrowsController,
      (modules[4] as typeof import("./modules/operations")).RefundsController,
      (modules[4] as typeof import("./modules/operations")).SubscriptionsController,
      (modules[5] as typeof import("./modules/payment-links")).PaymentLinksController,
      (modules[6] as typeof import("./modules/payments")).PaymentsController,
      (modules[7] as typeof import("./modules/platform")).HealthController,
      (modules[7] as typeof import("./modules/platform")).AnalyticsController,
      (modules[7] as typeof import("./modules/platform")).TreasuryController,
      (modules[7] as typeof import("./modules/platform")).SettlementsController,
      (modules[7] as typeof import("./modules/platform")).ApiKeysController,
      (modules[7] as typeof import("./modules/platform")).NotificationsController,
      (modules[7] as typeof import("./modules/platform")).AdminController,
      (modules[7] as typeof import("./modules/platform")).TransactionsController,
      (modules[8] as typeof import("./settlement.controller")).SettlementAutomationController,
      (modules[9] as typeof import("./webhooks/webhooks.controller")).WebhooksController,
      (modules[10] as typeof import("./maintenance")).MaintenanceController,
    ];

    app = await createApp({ swagger: false });
    document = createOpenApiDocument(app);

    const methodNames = new Map<number, string>([
      [RequestMethod.GET, "get"],
      [RequestMethod.POST, "post"],
      [RequestMethod.PUT, "put"],
      [RequestMethod.PATCH, "patch"],
      [RequestMethod.DELETE, "delete"],
    ]);
    const scanner = new MetadataScanner();
    routes = [];
    for (const controller of controllers) {
      const prefix = Reflect.getMetadata(PATH_METADATA, controller) as string | undefined;
      for (const handler of scanner.getAllMethodNames(controller.prototype)) {
        const prototype = controller.prototype as Record<string, unknown>;
        const fn = prototype[handler];
        const requestMethod = Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod | undefined;
        if (requestMethod === undefined) continue;
        const subPath = (Reflect.getMetadata(PATH_METADATA, fn) as string | undefined) ?? "";
        routes.push({
          method: methodNames.get(requestMethod) ?? String(requestMethod),
          path: joinPath("v1", prefix ?? "", subPath),
          controller: controller.name,
          handler,
        });
      }
    }
  });

  afterAll(async () => {
    await app?.close();
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  it("serializes deterministically without BigInt or circular values", async () => {
    const first = JSON.stringify(document);
    expect(() => JSON.parse(first)).not.toThrow();
    expect(first).not.toContain('"type":"bigint"');
    const { createOpenApiDocument } = await import("./app");
    const second = JSON.stringify(createOpenApiDocument(app));
    expect(second).toBe(first);
  });

  it("documents every controller route exactly once with typed metadata", () => {
    expect(routes.length).toBeGreaterThan(80);
    const paths = document.paths as Record<string, Record<string, JsonObject>>;
    const documented = new Set<string>();
    for (const [path, methods] of Object.entries(paths)) {
      for (const method of Object.keys(methods)) {
        if (!["get", "post", "patch", "put", "delete"].includes(method)) continue;
        documented.add(`${method.toUpperCase()} ${path}`);
      }
    }
    const actual = new Set(routes.map((route) => `${route.method.toUpperCase()} ${route.path}`));
    expect([...documented].sort()).toEqual([...actual].sort());

    for (const route of routes) {
      const key = `${route.method.toUpperCase()} ${route.path}`;
      const operation = operationEntry(document, route.path, route.method);
      expect(operation, key).toBeDefined();
      expect(typeof operation?.summary, key).toBe("string");
      expect(String(operation?.summary).trim().length, key).toBeGreaterThan(0);
      const tags = operation?.tags as string[] | undefined;
      expect(Array.isArray(tags) && tags.length > 0, `${key} tags`).toBe(true);
    }
  });

  it("marks public/auth/roles consistently with the actual guards", async () => {
    const controllerMap: Array<[object, string]> = [];
    const modules = await Promise.all([
      import("./modules/auth"),
      import("./modules/assets"),
      import("./modules/invoices"),
      import("./modules/merchants"),
      import("./modules/operations"),
      import("./modules/payment-links"),
      import("./modules/payments"),
      import("./modules/platform"),
      import("./settlement.controller"),
      import("./webhooks/webhooks.controller"),
      import("./maintenance"),
    ]);
    for (const mod of modules) {
      for (const value of Object.values(mod as Record<string, unknown>)) {
        if (
          typeof value === "function" &&
          typeof (value as { name?: string }).name === "string" &&
          (value as { name: string }).name.endsWith("Controller")
        ) {
          controllerMap.push([value, (value as { name: string }).name]);
        }
      }
    }

    for (const [controller, name] of controllerMap) {
      const prefix = Reflect.getMetadata(PATH_METADATA, controller) as string | undefined;
      const proto = (controller as { prototype: Record<string, unknown> }).prototype;
      for (const property of Object.getOwnPropertyNames(proto)) {
        const fn = proto[property];
        if (typeof fn !== "function") continue;
        const requestMethod = Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod | undefined;
        if (requestMethod === undefined) continue;
        const subPath = (Reflect.getMetadata(PATH_METADATA, fn) as string | undefined) ?? "";
        const methodMap: Record<number, string> = {
          [RequestMethod.GET]: "get",
          [RequestMethod.POST]: "post",
          [RequestMethod.PUT]: "put",
          [RequestMethod.PATCH]: "patch",
          [RequestMethod.DELETE]: "delete",
        };
        const method = methodMap[requestMethod];
        const path = joinPath("v1", prefix ?? "", subPath);
        const operation = operationEntry(document, path, method);
        expect(operation, `${name}.${property}`).toBeDefined();

        const isPublic =
          Reflect.getMetadata("wpay:isPublic", controller) === true ||
          Reflect.getMetadata("wpay:isPublic", fn) === true;
        const roles =
          (Reflect.getMetadata("wpay:roles", fn) as string[] | undefined) ??
          (Reflect.getMetadata("wpay:roles", controller) as string[] | undefined) ??
          [];
        const security = operation?.security as Array<Record<string, unknown>>;
        expect(Array.isArray(security), path).toBe(true);
        if (isPublic) {
          expect(security, path).toEqual([]);
          expect(operation?.["x-public"], path).toBe(true);
        } else {
          expect(security.length, path).toBeGreaterThan(0);
          expect(JSON.stringify(security), path).toContain("bearer");
          expect(JSON.stringify(security), path).toContain("api-key");
          expect(operation?.["x-public"], path).toBeUndefined();
        }
        if (roles.length > 0) {
          expect(operation?.["x-required-roles"], path).toEqual(roles);
          expect(String(operation?.description), path).toContain("Required role:");
        } else {
          expect(operation?.["x-required-roles"], path).toBeUndefined();
        }
      }
    }
  });

  it("declares path parameters for every parameterized route", () => {
    const paths = document.paths as Record<string, Record<string, JsonObject>>;
    for (const [path, methods] of Object.entries(paths)) {
      const placeholders = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
      if (placeholders.length === 0) continue;
      for (const [method, operation] of Object.entries(methods)) {
        if (!["get", "post", "patch", "put", "delete"].includes(method)) continue;
        const parameters = (operation.parameters ?? []) as Array<{
          name: string;
          in: string;
          required?: boolean;
        }>;
        for (const placeholder of placeholders) {
          const param = parameters.find(
            (candidate) => candidate.in === "path" && candidate.name === placeholder,
          );
          expect(param, `${method.toUpperCase()} ${path} missing {${placeholder}}`).toBeDefined();
          expect(param?.required, `${method.toUpperCase()} ${path} {${placeholder}} required`).toBe(
            true,
          );
        }
      }
    }
  });

  it("documents request bodies and headers for mutating and checkpoint routes", () => {
    const paths = document.paths as Record<string, Record<string, JsonObject>>;
    for (const [key, schemaName] of Object.entries(BODY_ROUTES)) {
      const [method, path] = key.split(" ") as [string, string];
      const operation = paths[path]?.[method.toLowerCase()];
      expect(operation, key).toBeDefined();
      const requestBody = operation?.requestBody as
        | { required?: boolean; content?: Record<string, { schema?: unknown }> }
        | undefined;
      expect(requestBody?.required, `${key} requestBody.required`).toBe(true);
      const schema = requestBody?.content?.["application/json"]?.schema;
      expect(schemaRef(schema), `${key} body schema`).toBe(
        `#/components/schemas/${schemaName}`,
      );
    }
    const bodyOperations = Object.entries(BODY_ROUTES).map(([key]) => key.toLowerCase());
    for (const [path, methods] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        if (operation.requestBody === undefined) continue;
        expect(
          bodyOperations.includes(`${method} ${path}`),
          `${method.toUpperCase()} ${path} has unexpected requestBody`,
        ).toBe(true);
      }
    }

    for (const [key, headers] of Object.entries(HEADER_ROUTES)) {
      const [method, path] = key.split(" ") as [string, string];
      const operation = paths[path]?.[method.toLowerCase()];
      const parameters = (operation?.parameters ?? []) as Array<{
        name: string;
        in: string;
        required?: boolean;
      }>;
      for (const header of headers) {
        const param = parameters.find(
          (candidate) =>
            candidate.in === "header" && candidate.name.toLowerCase() === header.toLowerCase(),
        );
        expect(param, `${key} header ${header}`).toBeDefined();
        expect(param?.required, `${key} header ${header} required`).toBe(true);
      }
    }
  });

  it("documents expected query parameters and typed success/error responses", () => {
    const paths = document.paths as Record<string, Record<string, JsonObject>>;
    for (const [key, queries] of Object.entries(QUERY_ROUTES)) {
      const [method, path] = key.split(" ") as [string, string];
      const operation = paths[path]?.[method.toLowerCase()];
      const parameters = (operation?.parameters ?? []) as Array<{
        name: string;
        in: string;
        required?: boolean;
      }>;
      for (const query of queries) {
        const param = parameters.find(
          (candidate) => candidate.in === "query" && candidate.name === query,
        );
        expect(param, `${key} query ${query}`).toBeDefined();
      }
    }

    for (const [path, methods] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        if (!["get", "post", "patch", "put", "delete"].includes(method)) continue;
        const key = `${method.toUpperCase()} ${path}`;
        const responses = (operation.responses ?? {}) as Record<
          string,
          { content?: Record<string, { schema?: unknown }> }
        >;
        const successCodes = Object.keys(responses).filter((code) => /^2\d\d$/.test(code));
        expect(successCodes.length, `${key} success response`).toBeGreaterThan(0);
        const success = responses[successCodes[0]!];
        expect(success?.content?.["application/json"]?.schema, `${key} success schema`).toBeDefined();

        for (const [status, response] of Object.entries(responses)) {
          if (!/^[45]\d\d$/.test(status)) continue;
          if (key === "GET /v1/health/ready" && status === "503") {
            expect(schemaRef(response.content?.["application/json"]?.schema)).toBe(
              "#/components/schemas/ReadyResponse",
            );
            continue;
          }
          expect(schemaRef(response.content?.["application/json"]?.schema), `${key} ${status}`).toBe(
            "#/components/schemas/ApiErrorBody",
          );
        }
      }
    }
  });

  it("contains the required component schemas and i128 strings", () => {
    const components = document.components as { schemas: Record<string, JsonObject> };
    for (const name of REQUIRED_COMPONENTS) {
      expect(components.schemas[name], name).toBeDefined();
    }
    const i128Fields: Record<string, string[]> = {
      PaymentRecord: ["amount", "fee", "net", "refunded"],
      InvoiceRecord: ["amount"],
      PublicInvoiceRecord: ["amount", "fee", "net"],
      PaymentLinkRecord: ["amount"],
      EscrowRecord: ["amount"],
      RefundRecord: ["amount"],
      SubscriptionPlanRecord: ["amount"],
      SubscriptionRecord: ["prepaid"],
      SettlementWindow: ["total"],
      SettlementEntry: ["amount"],
      AnalyticsTokenOverview: ["grossVolume", "feesPaid", "refundedVolume", "averagePayment"],
      TreasuryTokenOverview: ["feeRevenue", "grossVolume", "refundedVolume"],
    };
    for (const [record, fields] of Object.entries(i128Fields)) {
      const properties = components.schemas[record]?.properties as
        | Record<string, JsonObject>
        | undefined;
      expect(properties, record).toBeDefined();
      for (const field of fields) {
        const property = properties?.[field];
        expect(property, `${record}.${field}`).toBeDefined();
        expect(property?.type, `${record}.${field} should be an i128 string`).toBe("string");
        expect(typeof property?.pattern, `${record}.${field} pattern`).toBe("string");
        const matcher = new RegExp(`^(?:${String(property?.pattern)})$`);
        expect(matcher.test("10000000"), `${record}.${field} accepts positive integer`).toBe(true);
        expect(matcher.test("-1"), `${record}.${field} rejects negative`).toBe(false);
        expect(matcher.test("1.5"), `${record}.${field} rejects decimals`).toBe(false);
      }
    }
    expect(components.schemas.ApiErrorBody?.properties).toBeDefined();
    expect(components.schemas.CreatePaymentInput?.properties).toBeDefined();
    const withdrawProperties = components.schemas.WithdrawInput?.properties as
      | Record<string, JsonObject>
      | undefined;
    expect(withdrawProperties?.token?.pattern).toBe("^C[A-Z2-7]{55}$");
    expect(withdrawProperties?.to?.pattern).toBe("^G[A-Z2-7]{55}$");
    expect(withdrawProperties?.amount?.maxLength).toBe(39);
    const refundRejectProperties = components.schemas.RejectRefundInput?.properties as
      | Record<string, JsonObject>
      | undefined;
    expect(refundRejectProperties?.reason?.maxLength).toBe(128);
    expect(refundRejectProperties?.reason?.pattern).toBe("^[^\\u0000-\\u001F\\u007F]+$");
    const settlementCreatedProperties = components.schemas.SettlementBatchCreatedResponse
      ?.properties as Record<string, JsonObject> | undefined;
    expect(settlementCreatedProperties?.intent?.nullable).not.toBe(true);
    const paymentProperties = components.schemas.PaymentRecord?.properties as Record<string, JsonObject>;
    expect(paymentProperties.amount?.type).toBe("string");
    expect(paymentProperties.fee?.type).toBe("string");
  });

  it("keeps every schema $ref resolvable inside components", () => {
    const components = document.components as { schemas: Record<string, unknown> };
    const references = new Set<string>();
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (!value || typeof value !== "object") return;
      for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
        if (entryKey === "$ref" && typeof entryValue === "string") {
          references.add(entryValue);
        } else {
          visit(entryValue);
        }
      }
    };
    visit(document);
    for (const reference of references) {
      expect(reference.startsWith("#/components/schemas/"), reference).toBe(true);
      const name = reference.slice("#/components/schemas/".length);
      expect(components.schemas[name], reference).toBeDefined();
    }
  });
});
