import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  copyState: "idle" as "idle" | "copied" | "failed",
  setCopyState: vi.fn(),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T): [T, (value: T) => void] => [
      state.copyState === "idle" ? initial : (state.copyState as T),
      state.setCopyState,
    ],
  };
});

import {
  TransactionHash,
  copyTextToClipboard,
  shortenTransactionHash,
} from "./index";

const HASH = "a1".repeat(32);
const SHORT = `${HASH.slice(0, 10)}…${HASH.slice(-6)}`;

type NodeLike = {
  type?: unknown;
  props?: Record<string, any>;
  children?: unknown;
};

function collect(node: unknown, visit: (element: NodeLike) => void): void {
  if (node === null || node === undefined || typeof node === "boolean") return;
  if (Array.isArray(node)) {
    for (const child of node) collect(child, visit);
    return;
  }
  if (typeof node === "object" && node !== null && "props" in node) {
    const element = node as NodeLike;
    visit(element);
    if (element.props && "children" in element.props) {
      collect(element.props.children, visit);
    }
  }
}

function elements(value: unknown): NodeLike[] {
  const found: NodeLike[] = [];
  collect(value, (element) => found.push(element));
  return found;
}

function texts(value: unknown): string[] {
  const result: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === "string" || typeof node === "number") {
      result.push(String(node));
    } else if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (node && typeof node === "object" && "props" in node) {
      visit((node as NodeLike).props?.children);
    }
  };
  visit(value);
  return result;
}

afterEach(() => {
  state.copyState = "idle";
  state.setCopyState.mockReset();
  vi.unstubAllGlobals();
});

describe("TransactionHash", () => {
  it("renders the full hash with a copy action and mainnet explorer link", () => {
    const tree = TransactionHash({
      hash: HASH,
      network: "Public Global Stellar Network ; September 2015",
    });
    const all = elements(tree);
    const label = all.find((element) => element.props?.title === HASH);
    expect(label?.props?.["aria-label"]).toBe(`Transaction hash ${HASH}`);
    expect(texts(tree)).toContain(HASH);

    const copy = all.find((element) => element.type === "button");
    expect(copy?.props?.["aria-label"]).toBe(`Copy transaction hash ${SHORT}`);
    expect(texts(copy)).toContain("Copy");

    const link = all.find((element) => element.type === "a");
    expect(link?.props).toMatchObject({
      href: `https://stellar.expert/explorer/public/tx/${HASH}`,
      target: "_blank",
      rel: "noopener noreferrer",
    });
    expect(texts(link)).toContain("Explorer ↗");
  });

  it("renders a truncated hash for tables while keeping the full value accessible", () => {
    const tree = TransactionHash({
      hash: HASH,
      network: { network: "testnet", networkPassphrase: "Test SDF Network ; September 2015" },
      truncate: true,
    });
    const all = elements(tree);
    const label = all.find((element) => element.props?.title === HASH);
    expect(texts(label)).toEqual([SHORT]);
    expect(label?.props?.["aria-label"]).toBe(`Transaction hash ${HASH}`);
    const link = all.find((element) => element.type === "a");
    expect(link?.props?.href).toBe(
      `https://stellar.expert/explorer/testnet/tx/${HASH}`,
    );
  });

  it("omits explorer links for unsupported and missing networks but keeps copy", () => {
    for (const network of [
      "futurenet",
      "Test SDF Future Network ; October 2022",
      "custom-net",
      null,
      undefined,
    ]) {
      const tree = TransactionHash({ hash: HASH, network });
      const all = elements(tree);
      expect(all.some((element) => element.type === "a")).toBe(false);
      expect(all.some((element) => element.type === "button")).toBe(true);
      expect(texts(tree)).toContain(HASH);
    }
  });

  it("renders an empty marker when no hash exists", () => {
    const tree = TransactionHash({ hash: null });
    expect(tree).toMatchObject({
      type: "span",
      props: { className: "wp-muted", children: "—" },
    });
    expect(elements(TransactionHash({ hash: "   " }))).toHaveLength(1);
    expect(texts(TransactionHash({ hash: "   " }))).toContain("—");
  });

  it("copies successfully and reports a manual fallback on failure", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    const tree = TransactionHash({ hash: HASH, network: "testnet" });
    const copy = elements(tree).find((element) => element.type === "button");
    await copy!.props!.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.setCopyState).toHaveBeenCalledWith("copied");

    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    state.setCopyState.mockReset();
    await copy!.props!.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.setCopyState).toHaveBeenCalledWith("failed");

    state.copyState = "failed";
    const failed = TransactionHash({ hash: HASH, network: "testnet" });
    const fallback = elements(failed).find(
      (element) => element.props?.className === "wp-hash-fallback",
    );
    expect(fallback?.props?.role).toBe("alert");
    const input = elements(failed).find((element) => element.type === "input");
    expect(input?.props).toMatchObject({ readOnly: true, value: HASH });
    const focusEvent = { currentTarget: { select: vi.fn() } };
    input!.props!.onFocus(focusEvent);
    expect(focusEvent.currentTarget.select).toHaveBeenCalled();
  });
});

describe("shortenTransactionHash", () => {
  it("keeps short values and shortens full hashes", () => {
    expect(shortenTransactionHash("abc")).toBe("abc");
    expect(shortenTransactionHash(HASH)).toBe(SHORT);
  });
});

describe("copyTextToClipboard", () => {
  it("returns true on success", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    await expect(copyTextToClipboard(HASH, { writeText })).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith(HASH);
  });

  it("returns false when the clipboard rejects or is unavailable", async () => {
    await expect(
      copyTextToClipboard(HASH, { writeText: vi.fn().mockRejectedValue(new Error("denied")) }),
    ).resolves.toBe(false);
    await expect(copyTextToClipboard(HASH, null)).resolves.toBe(false);
    await expect(copyTextToClipboard(HASH, undefined)).resolves.toBe(false);
  });
});
