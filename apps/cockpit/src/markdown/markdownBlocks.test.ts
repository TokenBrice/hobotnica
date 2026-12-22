import { beforeAll, describe, expect, it } from "vite-plus/test";

import { splitMarkdownBlocks } from "./markdownBlocks.ts";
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
});
