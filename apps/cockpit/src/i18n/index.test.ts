import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getT, restoreLanguage, setLanguage } from "./index.ts";

const KEY = "hobotnica.cockpit.v1.language";

describe("interface language", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await setLanguage("en");
    window.localStorage.removeItem(KEY);
  });

  it("restores Serbian on boot and ignores unrecognised preferences", async () => {
    window.localStorage.setItem(KEY, "other");
    expect(restoreLanguage()).toBeUndefined();
    expect(getT("shell")("Settings")).toBe("Settings");
    window.localStorage.setItem(KEY, "sr-Cyrl");
    await restoreLanguage();
    expect(document.documentElement.lang).toBe("sr-Cyrl");
    expect(getT("shell")("Settings")).toBe("Подешавања");
    await setLanguage("en");
    expect(document.documentElement.lang).toBe("en");
    expect(window.localStorage.getItem(KEY)).toBe("en");
  });

  it("keeps commands, braces and substitution tokens in user-provided text untouched", async () => {
    const name = "Review {count} $& $$ /commit";
    await setLanguage("sr-Cyrl");
    const t = getT("shell");
    expect(t("{name}: {percent}% remaining", { name, percent: 75 })).toBe(name + ": преостало 75%");
    expect(t("Unrecognized {name}", { name })).toBe("Unrecognized " + name);
    expect(t("constructor")).toBe("constructor");
    expect(t("__proto__")).toBe("__proto__");
  });

  it("handles Serbian singular, few, plural and teens", async () => {
    await setLanguage("sr-Cyrl");
    const t = getT("approvals");
    const counts = [0, 1, 2, 5, 11, 12, 21, 22, 24, 25];
    expect(counts.map((count) => t("{count} files", { count }))).toEqual([
      "0 фајлова",
      "1 фајл",
      "2 фајла",
      "5 фајлова",
      "11 фајлова",
      "12 фајлова",
      "21 фајл",
      "22 фајла",
      "24 фајла",
      "25 фајлова",
    ]);
  });

  it("does not let a late catalog load overwrite the last choice", async () => {
    const first = setLanguage("sr-Cyrl");
    await setLanguage("en");
    await first;
    expect(getT("shell")("Settings")).toBe("Settings");
    expect(document.documentElement.lang).toBe("en");
  });

  it("keeps working if storage is unavailable", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    await setLanguage("sr-Cyrl");
    expect(getT("shell")("Settings")).toBe("Подешавања");
  });
});
