import { describe, expect, it, vi } from "vite-plus/test";

import { createMarkdownSegmentCache } from "./markdownSegmentCache.ts";

describe("Markdown segment cache", () => {
  it("keys hits by text and render options and promotes them within the 256-entry limit", () => {
    const cache = createMarkdownSegmentCache();
    const parse = (text: string) => [{ kind: "html" as const, key: "html", html: text }];
    const get = (text: string, options = "default") =>
      cache(text, options, false, false, () => parse(text));
    const first = get("0");
    const second = get("1");
    for (let index = 2; index < 256; index += 1) get(String(index));

    expect(get("0")).toBe(first);
    expect(get("0", "other")).not.toBe(first);
    expect(get("0")).toBe(first);
    expect(get("1")).not.toBe(second);
  });

  it("bounds combined source and segment bytes and skips individually oversized entries", () => {
    const cache = createMarkdownSegmentCache();
    const text = "x".repeat(600_000);
    const parse = () => [{ kind: "html" as const, key: "html", html: text }];
    const get = (key: string) => cache(key, "default", false, false, parse);
    const first = get(`${text}a`);
    const second = get(`${text}b`);
    const oversized = `${text}${text}${text}${text}`;

    expect(get(`${text}b`)).toBe(second);
    expect(get(oversized)).not.toBe(get(oversized));
    expect(get(`${text}b`)).toBe(second);
    expect(get(`${text}a`)).not.toBe(first);
  });

  it("bypasses the cache for partials and keeps settled entries warm", () => {
    const cache = createMarkdownSegmentCache();
    const parse = vi.fn(() => [{ kind: "html" as const, key: "html", html: "safe" }]);
    const settled = cache("settled", "default", false, false, parse);
    expect(cache("settled", "default", true, false, parse)).not.toBe(settled);
    for (let index = 0; index < 256; index += 1)
      cache(String(index), "default", true, false, parse);
    expect(cache("settled", "default", false, false, parse)).toBe(settled);
    expect(parse).toHaveBeenCalledTimes(258);
  });

  it("counts promoted container target and rel lengths in byte budgets and clears entries on reset", () => {
    const cache = createMarkdownSegmentCache();
    const parseSmall = vi.fn(() => [{ kind: "html" as const, key: "html", html: "small" }]);
    const first = cache("small", "default", false, false, parseSmall);
    expect(cache("small", "default", false, false, parseSmall)).toBe(first);

    cache.clear();
    expect(cache("small", "default", false, false, parseSmall)).not.toBe(first);
    expect(parseSmall).toHaveBeenCalledTimes(2);

    const oversizedTarget = "t".repeat(1_200_000);
    const oversizedRel = "r".repeat(1_200_000);
    const parseOversizedLink = () => [
      {
        kind: "container" as const,
        key: "a-0",
        tag: "a" as const,
        href: "https://example.com",
        target: oversizedTarget,
        rel: oversizedRel,
        children: [],
      },
    ];
    expect(cache("big-link", "default", false, false, parseOversizedLink)).not.toBe(
      cache("big-link", "default", false, false, parseOversizedLink),
    );
  });
});
