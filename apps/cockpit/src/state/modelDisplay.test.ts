import { afterEach, describe, expect, it } from "vite-plus/test";

import { getT, setLanguage } from "../i18n/index.ts";
import { describeModelDisplay, localizeModelName, localizeOptionLabel } from "./modelDisplay.ts";

describe("model display names and option labels", () => {
  afterEach(async () => {
    await setLanguage("en");
  });

  it.each([
    ["GPT-6.3-Astra", "ГПТ-6.3-Астра"],
    ["GPT-6.3 Astra", "ГПТ-6.3 Астра"],
    ["Claude Opus 5.5", "Клод Опус 5.5"],
    ["Claude Fable 5.2", "Клод Фејбл 5.2"],
    ["Gemini 4 Neon", "Џемини 4 Неон"],
    ["Gemini Helium", "Џемини Хелијум"],
    ["Gemini 3.8 Flash (High)", "Џемини 3.8 Флеш (Високо)"],
    ["GPT-5.3 Codex Spark", "ГПТ-5.3 Кодекс Спарк"],
    ["DeepSeek V4 Pro", "ДипСик V4 Про"],
    ["GLM-5.4", "ГЛМ-5.4"],
    ["5.4 Mini", "5.4 Мини"],
    // Any word outside the built-in catalog keeps the whole name verbatim.
    ["GPT-OSS 120B (Medium)", "GPT-OSS 120B (Medium)"],
    ["My Claude finetune", "My Claude finetune"],
    ["claude opus 5.5", "claude opus 5.5"],
  ])("spells %s as %s in Serbian Cyrillic", (name, expected) => {
    expect(localizeModelName(name, "sr-Cyrl")).toBe(expected);
    expect(localizeModelName(name, "en")).toBe(name);
  });

  it("leaves user-custom names alone and keeps slug, original name and Latin search terms", () => {
    expect(localizeModelName("Claude Opus 5.5", "sr-Cyrl", true)).toBe("Claude Opus 5.5");
    const model = {
      name: "Claude Opus 5.5",
      shortName: "Opus 5.5",
      slug: "claude-opus-5-5",
      isCustom: false,
      aliases: ["opus"],
    };
    const display = describeModelDisplay(model, "sr-Cyrl");
    expect(display).toMatchObject({
      label: "Клод Опус 5.5",
      shortLabel: "Опус 5.5",
      original: "Claude Opus 5.5",
      slug: "claude-opus-5-5",
      localized: true,
    });
    for (const term of ["опус", "opus 5.5", "claude-opus-5-5", "клод"]) {
      expect(display.searchText).toContain(term);
    }
    expect(model).toEqual({
      name: "Claude Opus 5.5",
      shortName: "Opus 5.5",
      slug: "claude-opus-5-5",
      isCustom: false,
      aliases: ["opus"],
    });
    expect(describeModelDisplay(model, "en")).toMatchObject({
      label: "Claude Opus 5.5",
      shortLabel: "Opus 5.5",
      localized: false,
    });
  });

  it("translates effort levels, their aliases and mode labels with the composer catalog", async () => {
    const labels = [
      "Extra High",
      "xhigh",
      "extra_high",
      "Ultra",
      "Persistent",
      "none",
      "Max",
      "Reasoning effort",
      "Thinking",
      "Default",
      "Plan",
      "Even faster, more expensive",
      "Ultrathink",
      "Ultracode",
      "Vendor Turbo",
    ];
    expect(labels.map((label) => localizeOptionLabel(label, getT("composer")))).toEqual(labels);

    await setLanguage("sr-Cyrl");
    expect(labels.map((label) => localizeOptionLabel(label, getT("composer")))).toEqual([
      "Врло високо",
      "Врло високо",
      "Врло високо",
      "Ултра",
      "Истрајно",
      "Без расуђивања",
      "Макс.",
      "Ниво расуђивања",
      "Размишљање",
      "Подразумевано",
      "План",
      "Још брже, уз већу цену",
      "Ultrathink",
      "Ultracode",
      "Vendor Turbo",
    ]);
  });
});
