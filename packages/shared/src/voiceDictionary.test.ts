import { expect, it } from "vite-plus/test";
import {
  applyVoiceDictionary,
  buildVoiceSttPrompt,
  mergeVoiceDictionaries,
} from "./voiceDictionary.ts";

it("matches whole Cyrillic and Latin words, identifiers, literal punctuation and longest phrases", () => {
  const entries = [
    { term: "Хоботница", aliases: ["octopus"] },
    { term: "ЋЂЏЉЊ", aliases: ["ћ ђ џ љ њ"] },
    { term: "VoiceSessionService", aliases: ["voice session", "voice session service"] },
    { term: "Effect.fn", aliases: ["effect"] },
    { term: "hobotnica.json", aliases: ["config file"] },
  ];
  expect(
    applyVoiceDictionary("octopus Ћ ђ џ љ њ VOICE SESSION SERVICE effect.fn CONFIG FILE", entries),
  ).toBe("Хоботница ЋЂЏЉЊ VoiceSessionService Effect.fn hobotnica.json");
  const original = "хоботницама прећ ђ џ љ њ octopuses _octopus octopus2 ефoctopus hobotnicaXjson";
  expect(applyVoiceDictionary(original, entries)).toBe(original);
});

it("normalizes NFC, protects project spellings and gives project aliases priority", () => {
  const merged = mergeVoiceDictionaries(
    [
      { term: "personal", aliases: ["Shared", "other"] },
      { term: "ČAS", aliases: ["time"] },
      { term: "shared" },
    ],
    [{ term: "C\u030cas", aliases: ["shared", "SHARED", "s\u030c"] }],
  );
  expect(merged).toEqual([
    { term: "Čas", aliases: ["shared", "š"] },
    { term: "personal", aliases: ["other"] },
  ]);
  expect(applyVoiceDictionary("SHARED S\u030c c\u030cas other", merged)).toBe(
    "Čas Čas Čas personal",
  );
  expect(applyVoiceDictionary("s\u030c", [])).toBe("š");
});

it("does not reprocess output or interpret replacement templates", () => {
  expect(
    applyVoiceDictionary("start middle", [
      { term: "$&", aliases: ["middle"] },
      { term: "middle", aliases: ["start"] },
    ]),
  ).toBe("middle $&");
});

it("caps entries, aliases and complete prompt terms", () => {
  const entries = mergeVoiceDictionaries(
    Array.from({ length: 110 }, (_, i) => ({ term: String(i) })),
    [{ term: "one", aliases: Array.from({ length: 10 }, (_, i) => "a" + i) }],
  );
  expect(entries).toHaveLength(100);
  expect(entries[0]?.aliases).toHaveLength(8);
  expect(buildVoiceSttPrompt(entries, 6)).toBe("one, 0");
  expect(buildVoiceSttPrompt(entries, 2)).toBeUndefined();
  expect(buildVoiceSttPrompt([])).toBeUndefined();
  expect(
    buildVoiceSttPrompt([{ term: "Effect.fn" }], 480, [
      "Hobotnica",
      "hobotnica",
      "feat/voice-live",
    ]),
  ).toBe("Effect.fn, Hobotnica, feat/voice-live");
  expect(buildVoiceSttPrompt([{ term: "Effect.fn" }], 14, ["Hobotnica"])).toBe("Effect.fn");
});
