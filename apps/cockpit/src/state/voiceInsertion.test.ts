import { describe, expect, it } from "vite-plus/test";
import { mergeVoiceTranscript } from "./voiceInsertion.ts";

describe("mergeVoiceTranscript", () => {
  it.each([
    ["", 0, 0, "  hello\n", "hello", 5],
    ["Look over here.", 5, 9, "right", "Look right here.", 10],
    ["abc", -1, 99, "reset", "reset", 5],
    ["abc", 9, 4, "more", "abc more", 8],
    ["ЋЂ", 1, 1, "Хоботница Џ", "Ћ Хоботница Џ Ђ", 13],
    ["(old)!", 1, 4, " ново ", "(ново)!", 5],
    ["first\n next", 6, 6, "  second ", "first\nsecond next", 12],
    ["hello", 5, 5, ", world!", "hello, world!", 13],
    ["keep text", 0, 4, "  ", "keep text", 0],
  ] as const)(
    "inserts in %j from %i to %i",
    (currentText, selectionStart, selectionEnd, transcript, text, cursorOffset) => {
      expect(
        mergeVoiceTranscript({
          currentText,
          baselineText: currentText,
          selectionStart,
          selectionEnd,
          transcript,
        }),
      ).toEqual({ text, cursorOffset });
    },
  );

  it.each(Array.from(".,!?;:)"))("leaves %s attached", (mark) => {
    expect(
      mergeVoiceTranscript({
        currentText: mark,
        baselineText: mark,
        selectionStart: 0,
        selectionEnd: 0,
        transcript: "Џ",
      }).text,
    ).toBe("Џ" + mark);
  });

  it.each(["edited", "edited "])("preserves concurrent edits to %j", (currentText) => {
    expect(
      mergeVoiceTranscript({
        currentText,
        baselineText: "original",
        selectionStart: 0,
        selectionEnd: 8,
        transcript: "  Ђ ",
      }),
    ).toEqual({ text: "edited Ђ", cursorOffset: 8 });
  });
});
