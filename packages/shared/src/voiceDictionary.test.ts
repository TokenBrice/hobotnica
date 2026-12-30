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
  expect(buildVoiceSttPrompt(entries, 7)).toBe("one, 0.");
  expect(buildVoiceSttPrompt(entries, 1)).toBeUndefined();
  expect(buildVoiceSttPrompt([])).toBeUndefined();
});

it("puts context hints first, skips oversized terms and ends the prompt as a sentence", () => {
  const hints = ["Hobotnica", "hobotnica", "feat/voice-live"];
  expect(buildVoiceSttPrompt([{ term: "Effect.fn" }], undefined, hints)).toBe(
    "Hobotnica, feat/voice-live, Effect.fn.",
  );
  expect(buildVoiceSttPrompt([{ term: "Effect.fn" }, { term: "Go" }], 14, ["Hobotnica"])).toBe(
    "Hobotnica, Go.",
  );
  expect(buildVoiceSttPrompt([{ term: "Go" }], 14, ["x".repeat(14), "Hobotnica"])).toBe(
    "Hobotnica, Go.",
  );
  expect(buildVoiceSttPrompt([{ term: "Yahoo!" }])).toBe("Yahoo!");

  const dictionary = Array.from({ length: 100 }, (_, i) => ({ term: "term" + i }));
  const prompt = buildVoiceSttPrompt(dictionary, undefined, hints);
  expect(prompt?.startsWith("Hobotnica, feat/voice-live, term0, ")).toBe(true);
  expect(prompt?.length).toBeLessThanOrEqual(200);
});
