import { describe, expect, it } from "vitest";
import {
  checkoutBase,
  invoiceCheckoutUrl,
  paymentLinkCheckoutUrl,
  resolveCheckoutBase,
} from "./checkout";

describe("resolveCheckoutBase", () => {
  it("uses and normalizes a configured public checkout origin", () => {
    expect(resolveCheckoutBase({ configured: "https://checkout.example.com/", hostname: "shop.example.com" })).toEqual({
      ok: true,
      baseUrl: "https://checkout.example.com",
      error: null,
    });
  });

  it("keeps a configured base path and strips trailing slashes", () => {
    expect(resolveCheckoutBase({ configured: "https://shop.example.com/pay///" })).toEqual({
      ok: true,
      baseUrl: "https://shop.example.com/pay",
      error: null,
    });
  });

  it("falls back to localhost only on loopback hosts when unset", () => {
    for (const hostname of ["localhost", "127.0.0.1"]) {
      expect(resolveCheckoutBase({ configured: "", hostname })).toEqual({
        ok: true,
        baseUrl: "http://localhost:3000",
        error: null,
      });
    }
  });

  it("fails closed when unset on a production origin", () => {
    const result = resolveCheckoutBase({ configured: "", hostname: "merchant.example.com" });
    expect(result.ok).toBe(false);
    expect(result.baseUrl).toBeNull();
    expect(result.error).toMatch(/NEXT_PUBLIC_CHECKOUT_URL is not configured/);
    expect(result.error).toMatch(/required|Set it/i);
  });

  it("reports malformed, non-http and credential/query values clearly", () => {
    for (const configured of ["not a url", "ftp://checkout.example.com", "https://user:pass@checkout.example.com", "https://checkout.example.com/?x=1", "https://checkout.example.com/#top"]) {
      const result = resolveCheckoutBase({ configured, hostname: "merchant.example.com" });
      expect(result.ok).toBe(false);
      expect(result.baseUrl).toBeNull();
      expect(result.error).toMatch(/NEXT_PUBLIC_CHECKOUT_URL/);
    }
  });

  it("never exposes the fallback hosted deployment", () => {
    const missing = resolveCheckoutBase({ configured: "", hostname: "merchant.example.com" });
    expect(JSON.stringify(missing)).not.toContain("wpay-web.vercel.app");
    expect(checkoutBase({ configured: "", hostname: "merchant.example.com" }).baseUrl).toBeNull();
  });

  it("reads the configured environment variable when no value is passed", () => {
    const previous = process.env.NEXT_PUBLIC_CHECKOUT_URL;
    process.env.NEXT_PUBLIC_CHECKOUT_URL = "https://env-checkout.example.com";
    try {
      expect(resolveCheckoutBase({ hostname: "merchant.example.com" })).toEqual({
        ok: true,
        baseUrl: "https://env-checkout.example.com",
        error: null,
      });
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_CHECKOUT_URL;
      else process.env.NEXT_PUBLIC_CHECKOUT_URL = previous;
    }
  });

  it("defaults the hostname to localhost outside a browser", () => {
    expect(resolveCheckoutBase({ configured: "" })).toEqual({
      ok: true,
      baseUrl: "http://localhost:3000",
      error: null,
    });
  });

  it("only builds links from a valid resolution", () => {
    const valid = resolveCheckoutBase({ configured: "https://checkout.example.com" });
    expect(invoiceCheckoutUrl(valid, "INV-1")).toBe("https://checkout.example.com/?invoice=INV-1");
    expect(paymentLinkCheckoutUrl(valid, "pay-abc")).toBe("https://checkout.example.com/?link=pay-abc");
    const invalid = resolveCheckoutBase({ configured: "", hostname: "merchant.example.com" });
    expect(invoiceCheckoutUrl(invalid, "INV-1")).toBeNull();
    expect(paymentLinkCheckoutUrl(invalid, "pay-abc")).toBeNull();
  });
});
