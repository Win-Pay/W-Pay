import { describe, expect, it } from "vitest";
import { Prisma } from "@wpay/database";
import { isDuplicateEventError, retainedLedgerRange } from "./indexer";

describe("retainedLedgerRange", () => {
  it("parses the Soroban RPC retention error", () => {
    expect(
      retainedLedgerRange("startLedger must be within the ledger range: 5590029 - 5710988"),
    ).toEqual({ oldest: 5590029, latest: 5710988 });
  });

  it("ignores unrelated errors", () => {
    expect(retainedLedgerRange("contract ID 1 invalid")).toBeNull();
    expect(retainedLedgerRange("connection refused")).toBeNull();
  });
});

describe("isDuplicateEventError", () => {
  function unique(target: unknown): Prisma.PrismaClientKnownRequestError {
    return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "test",
      meta: { target },
    });
  }

  it("recognises the IndexedEvent unique index", () => {
    expect(isDuplicateEventError(unique(["contractId", "txHash", "eventIndex"]))).toBe(true);
  });

  it("does not hide domain unique conflicts", () => {
    expect(isDuplicateEventError(unique(["txHash"]))).toBe(false);
    expect(isDuplicateEventError(unique(["contractPaymentId"]))).toBe(false);
  });

  it("ignores other errors", () => {
    expect(isDuplicateEventError(new Error("P2002"))).toBe(false);
    expect(
      isDuplicateEventError(
        new Prisma.PrismaClientKnownRequestError("not found", {
          code: "P2025",
          clientVersion: "test",
        }),
      ),
    ).toBe(false);
  });
});
