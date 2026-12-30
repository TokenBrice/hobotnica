import { describe, expect, it } from "vite-plus/test";

import { deepMerge } from "./Struct.ts";

describe("deepMerge", () => {
  it("merges nested objects and skips undefined patch values", () => {
    const base: { a: number; nested: { x?: number | undefined; y: number } } = {
      a: 1,
      nested: { x: 1, y: 2 },
    };
    expect(deepMerge(base, { nested: { x: undefined, y: 3 } })).toEqual({
      a: 1,
      nested: { x: 1, y: 3 },
    });
  });

  it("ignores __proto__, constructor, and prototype keys from untrusted JSON patches", () => {
    const patch = JSON.parse(
      '{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}},"prototype":{"polluted":"yes"},"safe":"ok"}',
    ) as Record<string, unknown>;
    const merged = deepMerge({ safe: "initial" } as Record<string, unknown>, patch);

    expect(merged.safe).toBe("ok");
    expect((merged as { polluted?: unknown }).polluted).toBeUndefined();
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
  });
});
