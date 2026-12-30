import * as NodeUtil from "node:util";
import { describe, expect, it } from "vite-plus/test";

import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  normalizeTerminalOutput,
  TERMINAL_OUTPUT_TAIL_CHARS,
  terminalOutputResumeText,
  terminalOutputTail,
  type TerminalOutputState,
} from "./terminalOutput.ts";

function feed(chunks: ReadonlyArray<string>, maxChars?: number): TerminalOutputState {
  return chunks.reduce(
    (state, chunk) => appendTerminalOutput(state, chunk, maxChars),
    EMPTY_TERMINAL_OUTPUT,
  );
}

const ENDLESS_LINE_PREFIX_ITERATIONS = 64;
const ENDLESS_LINE_PREFIX_CHUNK = "y\n".repeat(200);
const MAX_LINE_RUNS = 2_048;

// appendTerminalOutput only reads the previous state, so all four cases can share this prefix.
const endlessLinePrefix = feed(
  Array.from({ length: ENDLESS_LINE_PREFIX_ITERATIONS }, () => ENDLESS_LINE_PREFIX_CHUNK),
  4_096,
);

describe("appendTerminalOutput", () => {
  it("keeps only the latest frame of a carriage-return progress bar", () => {
    expect(feed(["[1/3]", "\r[2/3]", "\r[3/3] done\nnext"]).text).toBe("[3/3] done\nnext");
  });

  it.each([
    ["😀\u001b[1Gx", "x "],
    ["界a\u001b[3GZ", "界Z"],
    ["e\u0301a\u001b[2GZ", "e\u0301Z"],
    ["𐐀a\u001b[2GZ", "𐐀Z"],
    ["界a\bZ", "界Z"],
    ["界a\u001b[2GZ", " Za"],
    ["a界b\rXY", "XY b"],
    ["e\u0301a\rZ", "Za"],
    ["界a\u001b[2G\u001b[K", " "],
    ["界a\u001b[1G\u001b[1K", "  a"],
    ["\u001b[31m界\u001b[32ma\u001b[3GZ", "\u001b[0;31m界\u001b[0;32mZ\u001b[0m"],
    ["e\u001b[31m\u0301a\u001b[1GZ", "\u001b[0;31mZa\u001b[0m"],
  ])("overwrites Unicode at terminal columns: %j", (input, expected) => {
    expect(feed([input]).text).toBe(expected);
    for (let cut = 1; cut < input.length; cut += 1) {
      const source = feed([input.slice(0, cut)]);
      const chunk = input.slice(cut);
      expect(appendTerminalOutput(source, chunk).text).toBe(expected);
      expect(feed([terminalOutputResumeText(source), chunk]).text).toBe(expected);
    }
  });

  it("redraws several lines in place when the cursor moves up", () => {
    const frames = [
      "layer a: 10%\nlayer b: 10%\n",
      "\u001b[2A\u001b[2Klayer a: 60%\n\u001b[2Klayer b: 40%\n",
      "\u001b[2A\u001b[2Klayer a: done\n\u001b[2Klayer b: done\n",
    ];
    expect(feed(frames).text).toBe("layer a: done\nlayer b: done\n");
  });

  it("treats CRLF as one newline even when the pair is split across chunks", () => {
    const state = feed(["one\r", "\ntwo\r\n"]);
    expect(state.text).toBe("one\ntwo\n");
    expect(state.pending).toBe("");
  });

  it("holds an escape sequence split across chunks until it finishes", () => {
    const first = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, "red: \u001b[3");
    expect(first.text).toBe("red: ");
    expect(feed(["red: \u001b[3", "1mR\u001b[0m"]).text).toBe("red: \u001b[0;31mR\u001b[0m");
    expect(feed(["\u001b[38:2::12:", "34:56mR"]).text).toBe("\u001b[0;38;2;12;34;56mR\u001b[0m");
  });

  it.each(["\u001b[3", "\u001b]0;title"])(
    "keeps output after CAN or SUB cancels %j, wherever the chunk splits",
    (sequence) => {
      for (const cancel of ["\u0018", "\u001a"]) {
        const input = `before${sequence}${cancel}Ready`;
        for (let cut = 0; cut <= input.length; cut += 1) {
          expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe("beforeReady");
        }
      }
    },
  );

  it("keeps a bounded tail that starts on a fresh line", () => {
    const lines = Array.from({ length: 2_000 }, (_, index) => `line ${index}`).join("\n");
    const state = feed([lines], 1_000);
    expect(state.truncated).toBe(true);
    expect(state.text.length).toBeLessThanOrEqual(1_000);
    expect(state.text.startsWith("line ")).toBe(true);
    expect(state.text.endsWith("line 1999")).toBe(true);
    // A newline a quarter of the budget past the cut is too far to start on.
    expect(feed(["abcdefgh\nij\nklmnop"], 8).text).toBe("klmnop");
    expect(feed(["abcdefgh\nijk\nlmnop"], 8).text).toBe("jk\nlmnop");
  });

  it("keeps Unicode tails bounded without shifting saved cursor columns", () => {
    const source = feed(["界界e\u0301\u001b7ab"], 4);
    expect(source.text).toBe("e\u0301ab");
    expect(source.screen.col).toBe(3);
    expect(source.screen.saved?.col).toBe(1);
    expect(appendTerminalOutput(source, "\u001b8Z", 4).text).toBe("e\u0301Zb");
    expect(feed([terminalOutputResumeText(source), "\u001b8Z"], 4).text).toBe("e\u0301Zb");
    expect(feed(["𐐀a"], 2).text).toBe("a");
    expect(feed(["e\u0301ab"], 3).text).toBe("ab");
    const wide = feed(["界".repeat(40_000), "\u001b7"]);
    expect(feed([terminalOutputResumeText(wide)]).screen.col).toBe(wide.screen.col);
  });

  it.each([".", "界", "😀", "\u001b[31m界\u001b[0m"])(
    "stays bounded across many appends of huge output, including one endless line of %s",
    (character) => {
      const prefixChars = ENDLESS_LINE_PREFIX_ITERATIONS * ENDLESS_LINE_PREFIX_CHUNK.length;
      expect(prefixChars).toBeGreaterThan(4_096);
      let state = endlessLinePrefix;
      expect(state.text.length).toBeLessThanOrEqual(4_096);
      expect(state.truncated).toBe(true);
      for (let index = 0; index < 1_000; index += 1) {
        state = appendTerminalOutput(state, character.repeat(100), 4_096);
      }
      const plainText = NodeUtil.stripVTControlCharacters(state.text);
      expect(plainText.length).toBeLessThanOrEqual(4_096);
      expect(plainText.endsWith(NodeUtil.stripVTControlCharacters(character))).toBe(true);
    },
  );

  it("flattens old style runs when a single line exceeds MAX_LINE_RUNS", () => {
    const runCount = MAX_LINE_RUNS + 100;
    const input = Array.from(
      { length: runCount },
      (_, index) => `\u001b[${index % 2 === 0 ? 31 : 32}m${index % 10}`,
    ).join("");
    const state = feed([input], 10_000);
    expect(state.truncated).toBe(false);
    const plainText = NodeUtil.stripVTControlCharacters(state.text);
    expect(plainText).toBe(
      Array.from({ length: runCount }, (_, index) => String(index % 10)).join(""),
    );
    expect(state.screen.lines).toHaveLength(1);
    const line = state.screen.lines[0]!;
    expect(line.length).toBeLessThanOrEqual(MAX_LINE_RUNS);
    expect(line[0]?.pen).toBe("");
    expect(line.at(-1)?.pen).not.toBe("");
  });

  it("hides a long string sequence's payload however it is split into chunks", () => {
    const input = `a\u001b]0;${"t".repeat(100)}\u0007b`;
    expect(feed([input]).text).toBe("ab");
    expect(feed(["a\u001b]0;", "t".repeat(100), "\u0007b"]).text).toBe("ab");
    expect(feed([`a\u001b]0;${"t".repeat(80)}`, "\u001b", "\\b"]).text).toBe("ab");
  });

  it("drops an escape sequence that never terminates and resumes after it", () => {
    expect(feed(["ok\u001b]", "x".repeat(200), "\nafter"]).text).toBe("ok\nafter");
    expect(feed(["ok\u001b]0;title\u001b", "\u001b[31mred"]).text).toBe(
      "ok\u001b[0;31mred\u001b[0m",
    );
    for (const input of ["a\u001b[1;\u001b[32mb\u001b[0m", "a\u001b[\u001b[32mb"]) {
      expect(normalizeTerminalOutput(input).text).toBe("a\u001b[0;32mb\u001b[0m");
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe("a\u001b[0;32mb\u001b[0m");
      }
    }
  });
});

describe("appendTerminalOutput edge cases from review", () => {
  it.each([
    ["a curly underline", "\u001b[1;31m\u001b[4:3mX", "1;4;31"],
    ["underline off in colon form", "\u001b[1;31m\u001b[4:0mX", "1;31"],
    ["a true-colour underline colour", "\u001b[1;31m\u001b[58;2;255;0;0mX", "1;31"],
    ["a 256-colour underline colour", "\u001b[58;5;31mX", ""],
    ["a colon-form underline colour", "\u001b[4m\u001b[58:2::255:0:0mX", "4"],
    ["extra fields in a colon-form indexed underline colour", "\u001b[58:5:0:32mX", ""],
    ["extra fields in a colon-form indexed colour", "\u001b[38:5:1:4mX", "38;5;1"],
    ["a true colour with its fields after colons", "\u001b[38;2:255:0:0;1mX", "1;38;2;255;0;0"],
    ["an indexed colour with its index after a colon", "\u001b[38;5:1;4mX", "4;38;5;1"],
    [
      "a semicolon-form colour value that looks like a colour code",
      "\u001b[38;5;38;2:1:2:3mX",
      "2;38;5;38",
    ],
  ])("reads %s without disturbing the other attributes", (_, input, params) => {
    const text = params === "" ? "X" : `\u001b[0;${params}mX\u001b[0m`;
    expect(normalizeTerminalOutput(input).text).toBe(text);
    for (let cut = 1; cut < input.length; cut += 1) {
      expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe(text);
    }
  });

  it("leaves the screen and cursor alone for unsupported erase modes", () => {
    for (const sequence of ["3K", "4J", "99K", "99J"]) {
      const input = `a\nb\nc\u001b[${sequence}X`;
      expect(feed([input]).text).toBe("a\nb\ncX");
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe("a\nb\ncX");
      }
    }
  });

  it("clears only scrollback on ESC[3J", () => {
    const lines = Array.from({ length: 70 }, (_, index) => `line ${index}`).join("\n");
    const state = feed([lines, "\u001b[3J"]);
    expect(state.text.startsWith("line 6\n")).toBe(true);
    expect(state.text.endsWith("line 69")).toBe(true);
    expect(state.truncated).toBe(true);
  });

  it("keeps the whole window within the tail when every line is long", () => {
    const long = `${"x".repeat(900)}\n`;
    const state = feed([long.repeat(64)], 4_096);
    const windowChars = state.screen.lines.reduce(
      (total, line) => total + line.reduce((sum, run) => sum + run.text.length, 0),
      0,
    );
    expect(windowChars).toBeLessThanOrEqual(4_096);
    expect(state.text.length).toBeLessThanOrEqual(4_096);
    for (const prefix of ["😀", "e\u0301"]) {
      expect(feed([`a\n${prefix}bx\nZ\u001b[2A`], 4).text).toBe("bx\nZ");
    }
  });
});

describe("appendTerminalOutput under adversarial output", () => {
  it("ignores unsupported cursor-control parameters without corrupting the screen", () => {
    for (const sequence of ["1.5A", "1.5G", "1$K", "1$J", ">1A", "?25l", "1:2A", "1:2K", "1:2J"]) {
      const input = `a\nb\nc\u001b[${sequence}X`;
      expect(feed([input]).text).toBe("a\nb\ncX");
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe("a\nb\ncX");
      }
    }
  });

  it("drops escape sequences with intermediate bytes without printing their final byte", () => {
    for (const sequence of ["#8", "#6", "%G", " F", "-A", ".A", "(%5", "(B"]) {
      const input = `a\u001b${sequence}b`;
      expect(feed([input]).text).toBe("ab");
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe("ab");
      }
    }
    for (const [interrupted, expected] of [
      ["a\u001b#\u001b[31mb", feed(["a\u001b[31mb"]).text],
      ["a\u001b#\n8b", "a\n8b"],
    ] as const) {
      for (let cut = 0; cut < interrupted.length; cut += 1) {
        expect(feed([interrupted.slice(0, cut), interrupted.slice(cut)]).text).toBe(expected);
      }
    }
  });

  it("consumes an escape followed by an emoji whole, however it is split", () => {
    for (const [input, expected] of [
      ["a\u001b😀b", "ab"],
      ["a\u001b\ud83dX", "aX"],
    ] as const) {
      expect(normalizeTerminalOutput(input).text).toBe(expected);
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe(expected);
      }
    }
  });

  it("gives the same result however the output is split into chunks", () => {
    const input =
      "abcdef\rX\u001b[31mred\u001b[0m\nnext line\r\u001b[2Kdone\n" +
      "\u001b[1;31mbold red\u001b[mplain\u001b[38:2::12:34:56mrgb\u001b[0m\n" +
      "\u001b[1;31mbold red again\u001b[mplain again\u001b[38:2::12:34:56mrgb again\u001b[0m";
    for (const maxChars of [3, 1_024]) {
      const whole = feed([input], maxChars).text;
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)], maxChars).text).toBe(whole);
      }
    }
    expect(feed(["abcdef", "\rX"], 3).text).toBe(feed(["abcdef\rX"], 3).text);
  });
});

describe("terminalOutputResumeText", () => {
  it("lets a viewer that starts from it apply later chunks exactly as the source does", () => {
    const chunks = [
      "a: 1%\nb: 1%\n",
      "\u001b[2A\u001b[2K\u001b[33ma: 5",
      "0%\u001b[0",
      "m\n\u001b[2Kb: 50%\n",
    ];
    const source = feed(chunks.slice(0, 3));
    const viewer = appendTerminalOutput(
      appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, terminalOutputResumeText(source)),
      chunks[3]!,
    );
    expect(viewer.text).toBe(feed(chunks).text);
    expect(viewer.text).toBe("\u001b[0;33ma: 50%\u001b[0m\nb: 50%\n");
  });
});

describe("terminalOutputResumeText with a saved cursor or trimmed output", () => {
  it("restores a cursor saved before the resync", () => {
    const source = feed(["界e\u0301\u001b7def"]);
    const viewer = appendTerminalOutput(
      appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, terminalOutputResumeText(source)),
      "\u001b8X",
    );
    expect(viewer.text).toBe("界e\u0301Xef");
  });

  it("restores a cursor saved on a row erased before the resync", () => {
    for (const [prefix, next, expected] of [
      ["\n\u001b7\u001b[A\u001b[J", "A\nB\u001b8Z", "A\nZ"],
      [
        "hello\n\n  \u001b7\u001b[2A\u001b[6G\u001b[J\u001b[2G",
        "X\n\n1234\u001b8Z",
        "hXllo\n\n12Z4",
      ],
      ["\u0301\n\u001b7\u001b[A\u001b[2G\u001b[J", "\nB\u001b8Z", "\u0301\nZ"],
      [
        `Build started\n${"working\n".repeat(63)}\u001b7\u001b[63A\u001b[J`,
        `A${"\n".repeat(63)}B\u001b8Z`,
        `Build started\nA${"\n".repeat(63)}Z`,
      ],
    ] as const) {
      const source = feed([prefix]);
      const viewer = feed([terminalOutputResumeText(source)]);
      expect(viewer.text).toBe(source.text);
      expect(appendTerminalOutput(viewer, next).text).toBe(appendTerminalOutput(source, next).text);
      expect(appendTerminalOutput(viewer, next).text).toBe(expected);
    }
  });

  it("stays on the right line when early output was trimmed away", () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
    const source = feed([lines, "\u001b[1A\rLINE"], 120);
    const viewer = appendTerminalOutput(
      appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, terminalOutputResumeText(source), 120),
      " edited",
      120,
    );
    expect(viewer.text).toBe(appendTerminalOutput(source, " edited", 120).text);
  });

  it("keeps scrollback when a redraw after a cleared screen moves above the live window", () => {
    const history = "Build started\n";
    const source = feed([history + "working\n".repeat(63), "\u001b[2J", "Progress: 10%"]);
    const redraw = "\u001b[1A\r\u001b[2KProgress: 20%";
    expect(feed([terminalOutputResumeText(source), redraw]).text).toBe(history + "Progress: 20%");
  });

  it("recovers scrollback hidden by a full output tail once a redraw shortens it", () => {
    const history = "Build started\n";
    const progress = "x".repeat(TERMINAL_OUTPUT_TAIL_CHARS);
    const source = feed([history + "working\n".repeat(63) + "\u001b[2J" + progress]);
    const viewer = feed([terminalOutputResumeText(source)]);
    expect(viewer.text).toBe(progress);
    const redraw = "\r\u001b[2KProgress: done";
    expect(appendTerminalOutput(viewer, redraw).text).toBe(history + "Progress: done");
  });
});

describe("terminalOutputTail", () => {
  it("never begins on a lone low surrogate", () => {
    const text = `${"a".repeat(10)}😀${"b".repeat(4)}`;
    const tail = terminalOutputTail(text, 5);
    expect(tail.text).toBe("bbbb");
  });

  it("bounds CSI column amplification and oversized SGR parameter strings", () => {
    const amplified = feed(["\u001b[999999Cx\r".repeat(250)], 1_000);
    expect(amplified.text.length).toBeLessThanOrEqual(1_000);
    expect(amplified.text.endsWith("x")).toBe(true);

    const longSgr = `\u001b[${"0;".repeat(200)}31mred\u001b[0m`;
    expect(feed([longSgr]).text).toBe("\u001b[0;31mred\u001b[0m");
  });
});
