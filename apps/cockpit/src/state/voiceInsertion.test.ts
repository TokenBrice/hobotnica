import { describe, expect, it } from "vite-plus/test";
import {
  applyLiveVoiceTranscript,
  createLiveVoiceAnchor,
  restoreLiveVoiceDraft,
} from "./voiceInsertion.ts";

function insert(input: {
  readonly currentText: string;
  readonly baselineText: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  readonly transcript: string;
}) {
  const { text, cursorOffset } = applyLiveVoiceTranscript(
    createLiveVoiceAnchor(input),
    input.currentText,
    input.transcript,
  );
  return { text, cursorOffset };
}

describe("voice insertion", () => {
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
        insert({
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
      insert({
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
      insert({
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

  const live = (baselineText: string, caret: number, partial: string) =>
    applyLiveVoiceTranscript(
      createLiveVoiceAnchor({ baselineText, selectionStart: caret, selectionEnd: caret }),
      baselineText,
      partial,
    );

  it.each([
    ["before", "Fix now", 3, "the", "Please Fix the now", "the bug", "Please Fix the bug now"],
    ["after", "Fix now", 3, "the", "Fix the now, thanks", "the bug", "Fix the bug now, thanks"],
    ["at the end", "", 0, "Check", "Check src/a.ts", "Check, and fix", "Check, and fix src/a.ts"],
    ["at the start", "", 0, "check it", "Note: check it", "check this", "Note: check this"],
    ["deleting after", "a b", 1, "x", "a x", "x y", "a x y"],
    ["with extra spaces", "a", 1, "x", "a  x", "x y", "a  x y"],
  ])("moves the live words over an edit %s", (_, baseline, caret, partial, edited, next, text) => {
    const first = live(baseline, caret, partial);
    const second = applyLiveVoiceTranscript(first.nextAnchor, edited, next);
    expect(second.text).toBe(text);
    expect(second.nextAnchor.frozenPrefix).toBe("");
    const { liveStart, liveEnd } = second.nextAnchor;
    expect(second.text.slice(liveStart, liveEnd)).toBe(next);
    // Undo keeps the user's edit and removes only what was dictated.
    expect(second.previousText).not.toContain(next);
    expect(restoreLiveVoiceDraft(second.nextAnchor, second.text)).toBe(second.previousText);
  });

  it("keeps a replaced selection in the Undo baseline while text around it changes", () => {
    const anchor = createLiveVoiceAnchor({
      baselineText: "Fix old bug",
      selectionStart: 4,
      selectionEnd: 7,
    });
    const first = applyLiveVoiceTranscript(anchor, "Fix old bug", "new");
    const second = applyLiveVoiceTranscript(first.nextAnchor, "Now Fix new bug", "newer");
    expect(second).toMatchObject({ text: "Now Fix newer bug", previousText: "Now Fix old bug" });
  });

  it("reverts live words after an unrelated edit that no partial has seen yet", () => {
    const { nextAnchor } = live("Fix now", 3, "the bug");
    expect(restoreLiveVoiceDraft(nextAnchor, "Fix the bug now!")).toBe("Fix now!");
    expect(restoreLiveVoiceDraft(nextAnchor, "Fix the big bug now")).toBeNull();
  });

  it.each([
    [
      "exact prefix",
      "check the file",
      "check the main file",
      "check the file and test",
      "and test",
    ],
    ["edited prefix", "open file", "open the file", "open the file and test", "and test"],
    ["normalized edit", "open file", "Open the file", "open the file, and test", "and test"],
    ["revised word", "check the file", "check that file", "Check the files and test", "and test"],
    ["cut-off word", "say hel", "say hey", "say hello world", "world"],
    ["dropped filler", "um check the file", "check a file", "Check the file. And test", "And test"],
    ["French marks", "tu viens", "tu vas", "Tu viens ? Oui !", "Oui !"],
    ["attached marks", "run", "runs", "run -v now", "-v now"],
    ["shorter revision", "check the file", "check a file", "check the", ""],
    ["suffix typed onto a word", "check the file", "check the files", "check the file now", "now"],
  ])(
    "appends only new words after an edit inside live text: %s",
    (_, partial, edited, next, rest) => {
      const first = live("", 0, partial);
      const { text, previousText } = applyLiveVoiceTranscript(first.nextAnchor, edited, next);
      expect(text).toBe(rest ? `${edited} ${rest}` : edited);
      expect(previousText).toBe(edited);
    },
  );

  it("aligns a revised 900-word transcript through the entire band", () => {
    const words = Array.from({ length: 900 }, (_, i) => `word${i}`).join(" ");
    const first = live("", 0, `start ${words}`);
    const edited = `edited ${words}`;
    const revised = `begin ${"extra ".repeat(24)}${words} and finish`;
    expect(applyLiveVoiceTranscript(first.nextAnchor, edited, revised).text).toBe(
      `${edited} and finish`,
    );
  });

  it("continues at the edited live words instead of the end of the draft", () => {
    const first = live("Fix  please", 4, "the bug");
    expect(first.text).toBe("Fix the bug please");
    expect(
      applyLiveVoiceTranscript(first.nextAnchor, "Fix this bug please", "the bug now").text,
    ).toBe("Fix this bug now please");
  });

  it("aligns against the raw transcript when cleanup rewrote the frozen words", () => {
    const first = live("", 0, "um so like open the config");
    const edited = "um so like open that config";
    const cleaned = "Launch settings, then restart the server.";
    const raw = "um so like open the config then restart the server";
    expect(applyLiveVoiceTranscript(first.nextAnchor, edited, cleaned, raw).text).toBe(
      `${edited} then restart the server`,
    );
    // Without a usable raw transcript the frozen words are still never repeated.
    expect(applyLiveVoiceTranscript(first.nextAnchor, edited, "One two three").text).toBe(edited);
  });

  it.each([
    ["Fix the bug.", " now", "Fix the bug now"],
    ["C'est prêt.", " ?", "C'est prêt ?"],
    ["Done.", "!", "Done!"],
    ["Wait...", " now", "Wait... now"],
    ["See e.g.", " this", "See e.g. this"],
    ["Fix it.", " Then ship", "Fix it. Then ship"],
    ["Fix it.", "\nthen ship", "Fix it.\nthen ship"],
    ["API and TypeScript", " types", "API and TypeScript types"],
  ])("joins %j to %j", (transcript, after, text) => {
    expect(live(after, 0, transcript).text).toBe(text);
  });

  it.each(['"', "'", "`"])("keeps the space before an opening %s and its casing", (quote) => {
    expect(live("Run", 3, `${quote}API${quote} as I said`).text).toBe(
      `Run ${quote}API${quote} as I said`,
    );
  });

  it("maps a caret around changed live words", () => {
    const { mapOffset, text } = live("ab tail", 2, "one");
    expect(text).toBe("ab one tail");
    expect([0, 2, 3, 7].map(mapOffset)).toEqual([0, 2, 7, 11]);
    const first = live("ab tail", 2, "one");
    const second = applyLiveVoiceTranscript(first.nextAnchor, first.text, "one two");
    expect([1, 3, 5, 7, 11].map(second.mapOffset)).toEqual([1, 3, 5, 11, 15]);
  });
});
