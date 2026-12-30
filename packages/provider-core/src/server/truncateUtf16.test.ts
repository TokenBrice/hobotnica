import { describe, expect, it } from "vite-plus/test";

import { truncateUtf16 } from "./truncateUtf16.ts";

describe("truncateUtf16", () => {
  it("keeps text that fits and cuts plain text at the limit", () => {
    expect(truncateUtf16("abc", 3)).toBe("abc");
    expect(truncateUtf16("abcd", 3)).toBe("abc");
  });

  it("never leaves half an emoji at the cut", () => {
    expect(truncateUtf16("ab😀c", 3)).toBe("ab");
    expect(truncateUtf16("ab😀c", 4)).toBe("ab😀");
  });

  it("returns nothing for an empty budget", () => {
    expect(truncateUtf16("abc", 0)).toBe("");
    expect(truncateUtf16("abc", -1)).toBe("");
  });
});
