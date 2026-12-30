import { beforeAll, describe, expect, it } from "vite-plus/test";

import { hasOpenTrailingFence, splitMarkdownBlocks } from "./markdownBlocks.ts";
import { loadWordsMarkdown, type WordsMarkdownEngine } from "./wordsBridge.ts";

const FRAGMENTS = [
  "Plain text",
  "two\nlines",
  "# Heading",
  "- item",
  "* star",
  "1. one",
  "2) two",
  "- a\n  - b",
  "- a\n\n  still a",
  "  indented",
  "    code",
  "> quote",
  "> ```\n> q",
  "```js\nconst a = 1;\n\nconst b = 2;\n```",
  "~~~\ntilde\n\n```\n~~~",
  "```",
  "  ```\n  x",
  "- ```\n  in item\n\n  more\n  ```",
  "1. step\n   ```sh\n   run\n\n   ```",
  "| a | b |\n| - | - |\n| 1 | 2 |",
  "---",
  "Title\n===",
  "`<div>` and a < b",
  "<details>\n\ninside\n\n</details>",
  "text <b>bold",
  "see [ref] and [^1]",
  "[ref]: https://example.com",
  "[^1]: note",
  "- [ ] task",
  "**open\n\nclose**",
  "2026",
];

describe("splitMarkdownBlocks", () => {
  let engine: WordsMarkdownEngine;
  beforeAll(async () => {
    engine = await loadWordsMarkdown();
  });

  const render = (parts: ReadonlyArray<string>) =>
    parts
      .map((part) => engine.renderHtml(part))
      .join("")
      .replace(/\s*\n\s*/gu, "\n")
      .trim();

  it("renders every sequence of three fragments the same split or whole", () => {
    const differing: string[] = [];
    for (const a of FRAGMENTS) {
      for (const b of FRAGMENTS) {
        for (const c of FRAGMENTS) {
          const markdown = [a, b, c].join("\n\n");
          const blocks = splitMarkdownBlocks(markdown);
          expect(blocks.join("")).toBe(markdown);
          if (blocks.length > 1 && render(blocks) !== render([markdown])) differing.push(markdown);
        }
      }
    }
    expect(differing).toEqual([]);
  });

  it("keeps settled blocks identical while text streams in", () => {
    const markdown = "# Plan\n\nIntro text.\n\n1. one\n\n2. two\n\n```js\na\n\nb\n```\n\nDone.";
    let previous: ReadonlyArray<string> = [];
    for (let end = 1; end <= markdown.length; end += 1) {
      const blocks = splitMarkdownBlocks(markdown.slice(0, end));
      expect(blocks.slice(0, previous.length - 1)).toEqual(previous.slice(0, -1));
      previous = blocks;
    }
    expect(previous).toEqual([
      "# Plan\n\n",
      "Intro text.\n\n",
      "1. one\n\n2. two\n\n",
      "```js\na\n\nb\n```\n\n",
      "Done.",
    ]);
  });

  it("does not split text whose link definitions apply to earlier blocks", () => {
    const markdown = "See [docs].\n\nMore.\n\n[docs]: https://example.com";
    expect(splitMarkdownBlocks(markdown)).toEqual([markdown]);
  });

  it.each([
    ["an item fence closed left of the item", "- ```\n```\n\n# literal\n\n```"],
    ["an item fence closed inside the item", "- ```\n  ```\n\n# Heading\n\ntext"],
    ["an empty item followed by a fence", "-\n\n  ```\nlazy\n\n| - | - |\n\t```"],
    ["a nested item fence", "- a\n  - ```\n  ```\n\nafter\n\n```"],
    ["a numbered item fence", "10. ~~~\n   ~~~\n\n# literal\n\n~~~"],
    ["a code span opened on an earlier line", "`a\nb` <b> `c`\n\n**x\n\ny**"],
    ["an unmatched run before a tag", "``a` <b>\n\ntext\n\n</b>"],
    ["a fence whose info string holds backticks", "``` a`b\n\n# Heading\n\n```\n\ncode"],
  ])("renders %s the same split or whole", (_name, markdown) => {
    const blocks = splitMarkdownBlocks(markdown);
    expect(blocks.join("")).toBe(markdown);
    expect(render(blocks)).toBe(render([markdown]));
  });

  it("still splits after a list item whose fence closed or was dedented away", () => {
    expect(splitMarkdownBlocks("- ```\n  code\n  ```\n\nOne.\n\nTwo.")).toEqual([
      "- ```\n  code\n  ```\n\n",
      "One.\n\n",
      "Two.",
    ]);
    expect(splitMarkdownBlocks("- ```\n  code\n\nOne.\n\nTwo.")).toEqual([
      "- ```\n  code\n\n",
      "One.\n\n",
      "Two.",
    ]);
  });

  it.each([
    "See [foo bar].\n\n[foo\nbar]: /link",
    "See [foo bar].\n\n> [foo\n> bar]: /link",
    "See [a\\]b].\n\n[a\\]b]: /link",
    "A [link]\n\n- > [link]: /local",
    "A [link]\n\n1. > [link]: /local",
    "A [link]\n\n> - > [link]: /local",
  ])(
    "does not split text defined by a multiline, escaped, or nested container label: %j",
    (markdown) => {
      expect(splitMarkdownBlocks(markdown)).toEqual([markdown]);
    },
  );

  it("tracks open trailing fences by fence character, length, and enclosing container", () => {
    expect(hasOpenTrailingFence("~~~~md\nfoo\n~~~")).toBe(true);
    expect(hasOpenTrailingFence("~~~~md\nfoo\n~~~\n~~~~")).toBe(false);
    expect(hasOpenTrailingFence("~~~~md\nfoo\n~~~~~")).toBe(false);
    expect(hasOpenTrailingFence("```md\n~~~")).toBe(true);
    expect(hasOpenTrailingFence("```md\n``` extra")).toBe(true);
    expect(hasOpenTrailingFence("```md\n```   ")).toBe(false);
    expect(hasOpenTrailingFence("> ```ts\n> const nested = 42;")).toBe(true);
    expect(hasOpenTrailingFence("> ```ts\n> const nested = 42;\n> ```")).toBe(false);
    expect(hasOpenTrailingFence("> ```ts\n> const nested = 42;\n\nAfter")).toBe(false);
    expect(hasOpenTrailingFence("- ~~~~md\n  foo\n  ~~~")).toBe(true);
    expect(hasOpenTrailingFence("- ~~~~md\n  foo\n  ~~~~")).toBe(false);
  });

  // The larger run turns any backtracking scan into a hang instead of a slow pass.
  it.each([16_000, 512_000])("scans %i unmatched backticks linearly", (count) => {
    const run = `x ${"`".repeat(count)}`;
    expect(splitMarkdownBlocks(`${run}\n\nNext.`)).toEqual([`${run}\n\n`, "Next."]);
    expect(splitMarkdownBlocks(`${run} <b>\n\nNext.`)).toEqual([`${run} <b>\n\nNext.`]);
  });
});
