import { expect, it } from "vite-plus/test";
import {
  applyVoiceDictionary,
  buildVoiceSttPrompt,
  compileVoiceDictionary,
  findVoiceDictionaryCollisions,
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

it("appends fallback hints after context and dictionary entries without displacing them", () => {
  expect(
    buildVoiceSttPrompt(
      [{ term: "Effect.fn" }],
      80,
      ["Hobotnica"],
      ["hobotnica", "Codex", "Astra", "effect.fn", "Opus"],
    ),
  ).toBe("Hobotnica, Effect.fn, Codex, Astra, Opus.");
  expect(buildVoiceSttPrompt([{ term: "Effect.fn" }], 25, ["Hobotnica"], ["Codex", "Go"])).toBe(
    "Hobotnica, Effect.fn, Go.",
  );
  expect(buildVoiceSttPrompt([], 40, [], ["Claude", "Opus", "Astra"])).toBe("Claude, Opus, Astra.");
});

it("reuses compiled rules across partials without mutating or re-reading the source", () => {
  const entries = [{ term: "Hobotnica", aliases: ["octopus"] }];
  const compiled = compileVoiceDictionary(entries);
  entries[0]!.aliases.push("squid");
  expect(applyVoiceDictionary("octopus", compiled)).toBe("Hobotnica");
  expect(applyVoiceDictionary("octopus squid octopus", compiled)).toBe("Hobotnica squid Hobotnica");
  expect(applyVoiceDictionary("octopus squid", entries)).toBe("Hobotnica Hobotnica");
});

it("preserves prompt-only hints through project precedence without rewriting terms or aliases", () => {
  const project = [{ term: "Effect", aliases: ["affect"], promptOnly: true }];
  const merged = mergeVoiceDictionaries(
    [{ term: "Affect" }, { term: "Go", promptOnly: true }, { term: "TypeScript" }],
    project,
  );
  expect(merged).toEqual([...project, { term: "Go", promptOnly: true }, { term: "TypeScript" }]);
  expect(buildVoiceSttPrompt(merged)).toBe("Effect, Go, TypeScript.");
  for (const entries of [merged, compileVoiceDictionary(merged)]) {
    expect(applyVoiceDictionary("go affect effect typescript", entries)).toBe(
      "go affect effect TypeScript",
    );
  }
});

it("keeps flags, paths, URLs and dotted identifiers intact except for exact dotted entries", () => {
  const entries = [
    { term: "Effect", aliases: ["effect"] },
    { term: "F" },
    { term: "Hobotnica" },
    { term: "Effect.fn", aliases: ["effect.func"] },
    { term: "UseEffect", aliases: ["use effect"] },
  ];
  expect(
    applyVoiceDictionary("use effect in src/effect/index.ts with --effect and obj.effect", [
      entries[0]!,
    ]),
  ).toBe("use Effect in src/effect/index.ts with --effect and obj.effect");
  const unrelated = "run --effect on src/effect/index.ts, then foo.effect";
  expect(applyVoiceDictionary(unrelated, entries)).toBe(unrelated);
  const code = [
    "--use-effect -f --effect=effect --effect.fn (--effect) ./hobotnica/foo",
    "src/effect.fn effect/index.ts https://host/effect?q=effect#effect",
    "hobotnica.json obj.effect.fn effect.fn.extra obj.effect-name my-effect.json .effect",
    "use effect/file use --effect use effect.json",
  ].join(" ");
  expect(applyVoiceDictionary(code, entries)).toBe(code);
  expect(applyVoiceDictionary("effect.fn(), effect.func. use effect. effect!", entries)).toBe(
    "Effect.fn(), Effect.fn. UseEffect. Effect!",
  );
});

it("joins phrases across spaces, single hyphens and fragment periods without losing punctuation", () => {
  const entries = [
    { term: "WhisperLiveKit", aliases: ["whisper live kit", "whisper live"] },
    { term: "Claude Code" },
  ];
  expect(applyVoiceDictionary("whisper. Live-kit, whisper-live\tkit. CLAUDE-code!", entries)).toBe(
    "WhisperLiveKit, WhisperLiveKit. Claude Code!",
  );
  const separate = "whisper.live kit, whisper, live kit, whisper--live kit, claude - code";
  expect(applyVoiceDictionary(separate, entries)).toBe(separate);
});

it("matches phrases that contain dotted names and never expands them twice", () => {
  const entries = [
    { term: "Opus 4.5", aliases: ["opus"] },
    { term: "GPT-5.1", aliases: ["gpt 5.1"] },
    { term: "Next.js App Router", aliases: ["next.js router", "app router"] },
    { term: "Claude Code", aliases: ["code"] },
    { term: "CI/CD", aliases: ["ci cd"] },
    { term: "--dry-run", aliases: ["dry run"] },
  ];
  for (const [text, expected] of [
    ["ask Opus 4.5 now", "ask Opus 4.5 now"],
    ["ask opus now", "ask Opus 4.5 now"],
    ["ask opus. 4.5, or opus.", "ask Opus 4.5, or Opus 4.5."],
    ["Opus 4.5-like, Opus 4.5--the best, Opus 4.5/high", null],
    ["use gpt 5.1 or gpt-5.1.", "use GPT-5.1 or GPT-5.1."],
    ["gpt-5.1-mini", null],
    ["the next.js app router and NEXT.JS router", "the Next.js App Router and Next.js App Router"],
    ["Next.js App Router", null],
    ["pre-claude code", null],
    ["our ci cd, then ci/cd.", "our CI/CD, then CI/CD."],
    ["a dry run with --dry-run", "a --dry-run with --dry-run"],
  ] as const) {
    const once = applyVoiceDictionary(text, entries);
    expect(once).toBe(expected ?? text);
    expect(applyVoiceDictionary(once, entries)).toBe(once);
  }
});

it("leaves longer kebab-case names and separate lines alone", () => {
  const entries = [{ term: "Claude Code", aliases: ["claude"] }];
  for (const text of ["claude-code-review", "fix-claude-code-bug", "fix-claude", "2-claude-code"]) {
    expect(applyVoiceDictionary(text, entries)).toBe(text);
  }
  for (const text of [
    "- Ask Claude\n- Code it",
    "Claude\nCode",
    "Claude.\nCode",
    "Claude \r\n Code",
  ]) {
    expect(applyVoiceDictionary(text, [{ term: "Claude Code" }])).toBe(text);
  }
  expect(applyVoiceDictionary("- claude-code\n- claude\u00a0code", entries)).toBe(
    "- Claude Code\n- Claude Code",
  );
});

it("matches both apostrophes, decomposed French accents and Serbian Cyrillic", () => {
  const entries = [
    { term: "L’École" },
    { term: "Aujourd’hui", aliases: ["au jourd'hui"] },
    { term: "Љубљана", aliases: ["љуб љана"] },
  ];
  expect(
    applyVoiceDictionary("l'e\u0301cole L’ÉCOLE au jourd’hui ЉУБ. ЉАНА љубљанама", entries),
  ).toBe("L’École L’École Aujourd’hui Љубљана љубљанама");
});

it("reports normalized cross-entry collisions once and ignores self aliases and unrelated projects", () => {
  const personal = [
    { term: "L’École", aliases: ["l’école", "CLAUDE-code"] },
    { term: "Claude Code", aliases: ["L'E\u0301COLE", "љуб"], promptOnly: true },
  ];
  expect(findVoiceDictionaryCollisions(personal)).toEqual(["claude code", "l'école"]);
  expect(
    findVoiceDictionaryCollisions(personal, [
      { term: "ЉУБ", aliases: ["other", "claude. code"] },
      { term: "Other" },
    ]),
  ).toEqual(["claude code", "l'école", "љуб"]);
  expect(
    findVoiceDictionaryCollisions([{ term: "Effect", aliases: ["effect", "EFFECT"] }]),
  ).toEqual([]);
});

it("supports a full dictionary of long overlapping phrases", () => {
  const prefix = "a ".repeat(60);
  const entries = Array.from({ length: 100 }, (_, index) => ({
    term: "Term" + index,
    aliases: Array.from({ length: 8 }, (_, alias) => prefix + index + "x" + alias),
  }));
  expect(applyVoiceDictionary(prefix + "99x7", compileVoiceDictionary(entries))).toBe("Term99");
});
