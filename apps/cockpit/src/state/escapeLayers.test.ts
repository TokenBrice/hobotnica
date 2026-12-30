import { describe, expect, it } from "vite-plus/test";

import { isUnclaimedEscape } from "./escapeLayers.ts";

describe("isUnclaimedEscape", () => {
  const press = (init: KeyboardEventInit = {}) =>
    isUnclaimedEscape(new KeyboardEvent("keydown", { key: "Escape", ...init }));

  it("accepts a fresh press and ignores the repeats of a held key", () => {
    expect(press()).toBe(true);
    expect(press({ repeat: true })).toBe(false);
  });

  it.each([{ altKey: true }, { ctrlKey: true }, { key: "Enter" }])("ignores %j", (init) => {
    expect(press(init)).toBe(false);
  });
});
