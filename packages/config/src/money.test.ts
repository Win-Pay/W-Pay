/**
 * Property-style invariant tests for the money helpers used by the API, SDK and
 * dashboards. Inputs are pseudo-random but generated from a fixed seed, so a
 * failure is reproducible; the point is to cover the whole input space, not a
 * handful of examples.
 */
import { describe, expect, it } from "vitest";
import { feeFor, fromStroops, splitAmount, toStroops } from "./index";

/** Deterministic 32-bit PRNG (mulberry32). */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomStroops(random: () => number): bigint {
  // Mix small, boundary and large amounts, including i128-scale values.
  const bucket = Math.floor(random() * 4);
  if (bucket === 0) return BigInt(Math.floor(random() * 1_000));
  if (bucket === 1) return BigInt(Math.floor(random() * 10_000_000));
  if (bucket === 2) return BigInt(Math.floor(random() * 1_000_000_000_000));
  const digits = 1 + Math.floor(random() * 38);
  let value = "";
  for (let i = 0; i < digits; i += 1) value += Math.floor(random() * 10);
  return BigInt(value.replace(/^0+(?=\d)/, ""));
}

describe("feeFor invariants", () => {
  it("never charges more than the amount and matches integer floor math", () => {
    const random = prng(0x5eed);
    for (let i = 0; i < 2_000; i += 1) {
      const amount = randomStroops(random);
      const bps = Math.floor(random() * 1001);
      const fee = feeFor(amount, bps);
      expect(fee >= 0n).toBe(true);
      expect(fee <= amount).toBe(true);
      expect(fee).toBe((amount * BigInt(bps)) / 10_000n);
      // Flooring: the fee must never exceed the exact rational fee.
      expect(fee * 10_000n <= amount * BigInt(bps)).toBe(true);
    }
  });

  it("is zero at zero and monotonic in amount for a fixed rate", () => {
    const random = prng(0xfee);
    expect(feeFor(0n, 250)).toBe(0n);
    let previous = 0n;
    for (let i = 0; i < 1_000; i += 1) {
      const amount = randomStroops(random);
      const fee = feeFor(amount, 250);
      expect(fee >= 0n).toBe(true);
    }
    const ascending = [0n, 1n, 39n, 40n, 1_000n, 10_000n, 10n ** 20n];
    for (const amount of ascending) {
      const fee = feeFor(amount, 250);
      expect(fee >= previous).toBe(true);
      previous = fee;
    }
  });

  it("rejects out-of-range rates and negative amounts", () => {
    expect(() => feeFor(1n, -1)).toThrow(/bps/);
    expect(() => feeFor(1n, 1_001)).toThrow(/bps/);
    expect(() => feeFor(-1n, 10)).toThrow(/negative/);
  });
});

describe("splitAmount invariants", () => {
  it("conserves value for every amount and rate", () => {
    const random = prng(0xabcd);
    for (let i = 0; i < 2_000; i += 1) {
      const amount = randomStroops(random);
      const bps = Math.floor(random() * 1001);
      const { fee, net } = splitAmount(amount, bps);
      expect(fee + net).toBe(amount);
      expect(net >= 0n).toBe(true);
      expect(fee >= 0n).toBe(true);
    }
  });

  it("leaves at least 90% to the merchant at the maximum 10% rate", () => {
    const random = prng(0x1234);
    for (let i = 0; i < 1_000; i += 1) {
      const amount = randomStroops(random);
      const { net } = splitAmount(amount, 1_000);
      expect(net * 10n >= amount * 9n).toBe(true);
    }
  });
});

describe("stroop conversion invariants", () => {
  it("round-trips every 7-decimal amount exactly", () => {
    const random = prng(0x9999);
    for (let i = 0; i < 2_000; i += 1) {
      const whole = Math.floor(random() * 1_000_000_000);
      const fraction = Math.floor(random() * 10_000_000);
      const text = `${whole}.${String(fraction).padStart(7, "0")}`;
      expect(fromStroops(toStroops(text))).toBe(
        fraction === 0 ? String(whole) : `${whole}.${String(fraction).padStart(7, "0").replace(/0+$/, "")}`,
      );
    }
  });

  it("keeps precision that floating point would lose", () => {
    expect(toStroops("9007199254740993.1234567")).toBe(90071992547409931234567n);
    expect(toStroops("0.0000001")).toBe(1n);
    expect(fromStroops(1n)).toBe("0.0000001");
  });

  it("rejects negative, malformed and over-precise input", () => {
    expect(() => toStroops("-1")).toThrow(/invalid/);
    expect(() => toStroops("1e7")).toThrow(/invalid/);
    expect(() => toStroops("1.12345678")).toThrow(/decimal places/);
  });
});
