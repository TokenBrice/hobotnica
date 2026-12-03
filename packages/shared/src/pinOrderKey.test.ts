import { describe, expect, it } from "vite-plus/test";

import { generateSpreadPinOrderKeys, pinOrderKeyBetween } from "./pinOrderKey.ts";

describe("pinOrderKeyBetween", () => {
  it("returns a key strictly between its neighbors and a fresh key with open bounds", () => {
    expect(pinOrderKeyBetween(null, null)).toBe("n");
    const key = pinOrderKeyBetween("g", "m");
    expect(key).not.toBeNull();
    expect(key! > "g" && key! < "m").toBe(true);
  });

  it("keeps a key before a leading-tier neighbor in the leading tier", () => {
    const key = pinOrderKeyBetween(null, "0n");
    expect(key).not.toBeNull();
    expect(key!.startsWith("0")).toBe(true);
    expect(key! < "0n").toBe(true);
  });

  it("returns null for corrupt or out-of-order neighbors", () => {
    expect(pinOrderKeyBetween("m", "g")).toBeNull();
    expect(pinOrderKeyBetween("A", null)).toBeNull();
  });
});

describe("generateSpreadPinOrderKeys", () => {
  it("produces unique, strictly ascending keys", () => {
    const keys = generateSpreadPinOrderKeys(40);
    expect(keys).toHaveLength(40);
    expect(keys.toSorted()).toEqual(keys);
    expect(new Set(keys).size).toBe(40);
  });
});
