import { describe, expect, it } from "@effect/vitest";

import { stableStringify } from "./relaySigning.ts";

describe("relaySigning", () => {
  it("canonicalizes object keys recursively", () => {
    expect(
      stableStringify({
        z: 1,
        a: {
          y: true,
          b: null,
        },
        list: [{ c: "three", a: "one" }],
      }),
    ).toBe('{"a":{"b":null,"y":true},"list":[{"a":"one","c":"three"}],"z":1}');
  });

  it("invokes toJSON on Dates and custom objects before recursing", () => {
    // @effect-diagnostics-next-line globalDate:off -- tests stableStringify handling of native Date.prototype.toJSON
    const date = new Date("2026-01-01T00:00:00.000Z");
    expect(stableStringify(date)).toBe('"2026-01-01T00:00:00.000Z"');
    expect(
      stableStringify({
        when: date,
        custom: {
          toJSON: () => ({ b: 2, a: 1 }),
        },
      }),
    ).toBe('{"custom":{"a":1,"b":2},"when":"2026-01-01T00:00:00.000Z"}');
  });
});
