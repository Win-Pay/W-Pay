import { describe, expect, it, vi } from "vitest";
import type { Response } from "express";
import { HealthController } from "./platform";
import type { AppConfig } from "../config";
import type { PrismaService } from "../prisma.service";
import type { SorobanService } from "../soroban.service";

function mockResponse() {
  let statusCode = 200;
  let body = "";
  const headers: Record<string, string> = {};
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return this;
    },
    send(payload: string) {
      body = payload;
      return this;
    },
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body,
    getHeaders: () => headers,
  };
}

describe("HealthController resilience when PostgreSQL is unavailable (#127)", () => {
  const dbError = new Error("connect ECONNREFUSED 127.0.0.1:5432");
  const prismaDown = {
    $queryRaw: vi.fn().mockRejectedValue(dbError),
    indexerCheckpoint: {
      findFirst: vi.fn().mockRejectedValue(dbError),
      count: vi.fn().mockRejectedValue(dbError),
    },
    indexerFailure: {
      count: vi.fn().mockRejectedValue(dbError),
    },
    indexerGap: {
      count: vi.fn().mockRejectedValue(dbError),
    },
    payment: { count: vi.fn().mockRejectedValue(dbError) },
    invoice: { count: vi.fn().mockRejectedValue(dbError) },
    refund: { count: vi.fn().mockRejectedValue(dbError) },
    merchant: { count: vi.fn().mockRejectedValue(dbError) },
  } as unknown as PrismaService;

  const sorobanUp = {
    has: vi.fn().mockReturnValue(true),
    rpcHealth: vi.fn().mockResolvedValue("up"),
  } as unknown as SorobanService;

  const config = {
    contracts: { paymentRouter: "CAAA" },
    env: {},
    network: { name: "testnet", networkPassphrase: "Test SDF Network ; September 2015" },
  } as unknown as AppConfig;

  const controller = new HealthController(prismaDown, sorobanUp, config);

  it("/health returns structured degraded JSON without throwing when Postgres is down", async () => {
    const body = await controller.health();
    expect(body.status).toBe("degraded");
    expect(body.database).toBe("down");
    expect(body.network).toBe("testnet");
    expect(body.networkPassphrase).toBe("Test SDF Network ; September 2015");
    expect(body.indexer).toEqual({
      status: "unavailable",
      lagSeconds: null,
      checkpoints: null,
      unresolvedFailures: null,
      unresolvedGaps: null,
    });
  });

  it("/health/ready sets HTTP 503 and returns structured JSON when Postgres is down", async () => {
    const mockRes = mockResponse();
    const body = await controller.ready(mockRes.res);
    expect(mockRes.getStatus()).toBe(503);
    expect(body.ready).toBe(false);
    expect(body.database).toBe("down");
    expect(body.soroban).toBe("up");
    expect(body.indexer.status).toBe("unavailable");
  });

  it("/health/metrics returns HTTP 200 valid Prometheus text with wpay_database_up 0 when Postgres is down", async () => {
    const mockRes = mockResponse();
    await controller.metrics(mockRes.res);
    expect(mockRes.getStatus()).toBe(200);
    expect(mockRes.getHeaders()["content-type"]).toBe("text/plain; version=0.0.4");
    const text = mockRes.getBody();
    expect(text).toContain("wpay_database_up 0");
    expect(text).toContain("wpay_indexer_up 0");
    expect(text).toContain("wpay_payments_total 0");
  });

  it("/health reports null network context when the config has no network", async () => {
    const controllerWithoutNetwork = new HealthController(prismaDown, sorobanUp, {
      contracts: {},
      env: {},
    } as unknown as AppConfig);
    const body = await controllerWithoutNetwork.health();
    expect(body.network).toBeNull();
    expect(body.networkPassphrase).toBeNull();
  });
});
