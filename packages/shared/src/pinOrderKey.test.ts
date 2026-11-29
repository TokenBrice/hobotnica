import { describe, expect, it } from "vite-plus/test";

import { pinOrderKeyBetween, topOfPinnedRunOrderKey } from "./pinOrderKey.ts";

describe("topOfPinnedRunOrderKey", () => {
  it("returns a fresh key with no existing keys and a strictly smaller key otherwise", () => {
    expect(topOfPinnedRunOrderKey([])).toBe("n");
    expect(topOfPinnedRunOrderKey([null, undefined])).toBe("n");
    const key = topOfPinnedRunOrderKey(["m", "g", null]);
    expect(key).toBe(pinOrderKeyBetween(null, "g"));
    expect(key! < "g").toBe(true);
  });

  it("pins above the lowest boundary key 'a' via the leading tier instead of dropping the key", () => {
    expect(topOfPinnedRunOrderKey(["a"])).toBe("0n");
    for (const foreign of ["A", "1", "Zz"]) {
      const next = topOfPinnedRunOrderKey([foreign]);
      expect(next).not.toBeNull();
      expect(next! < foreign).toBe(true);
    }
    expect(topOfPinnedRunOrderKey(["0a"])).toBeNull();
  });

  it("keeps producing unique, strictly descending keys across repeated pins from the 'a' boundary", () => {
    const keys = ["a"];
    for (let idx = 1; idx <= 40; idx += 1) {
      const key = topOfPinnedRunOrderKey(keys);
      expect(key, `pin #${idx}`).not.toBeNull();
      expect(key! < keys.at(-1)!).toBe(true);
      expect(keys.includes(key!)).toBe(false);
      keys.push(key!);
    }
  });
});
