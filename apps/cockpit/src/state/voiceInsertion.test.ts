import { describe, expect, it } from "vite-plus/test";
import {
  applyLiveVoiceTranscript,
  createLiveVoiceAnchor,
  mergeVoiceTranscript,
  restoreLiveVoiceDraft,
} from "./voiceInsertion.ts";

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

describe("live voice insertion", () => {
  it("streams partials in place, restores pre-dictation draft on cancel, and preserves Undo baseline", () => {
    const anchor = createLiveVoiceAnchor({
      baselineText: "Fix old!",
      selectionStart: 4,
      selectionEnd: 7,
    });
    const p1 = applyLiveVoiceTranscript(anchor, "Fix old!", "the bug");
    expect(p1).toMatchObject({ text: "Fix the bug!", cursorOffset: 11, previousText: "Fix old!" });
    const p2 = applyLiveVoiceTranscript(p1.nextAnchor, p1.text, "the voice bug");
    expect(p2).toMatchObject({
      text: "Fix the voice bug!",
      cursorOffset: 17,
      previousText: "Fix old!",
    });
    expect(restoreLiveVoiceDraft(p2.nextAnchor, p2.text)).toBe("Fix old!");
    expect(restoreLiveVoiceDraft(p2.nextAnchor, "manually edited")).toBeNull();
  });

  it("preserves manual edits mixed with live voice without duplicating already-rendered words", () => {
    const anchor = createLiveVoiceAnchor({ baselineText: "", selectionStart: 0, selectionEnd: 0 });
    const p1 = applyLiveVoiceTranscript(anchor, "", "Check the file");
    expect(p1.text).toBe("Check the file");
    const edited = "Check the file VoiceCapture.ts";
    const p2 = applyLiveVoiceTranscript(p1.nextAnchor, edited, "Check the file, and fix tests");
    expect(p2).toMatchObject({
      text: "Check the file VoiceCapture.ts and fix tests",
      previousText: edited,
    });
  });
});
