import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";
import { format } from "vite-plus/fmt";

import goldenFixture from "./__fixtures__/markdownText.golden.json" with { type: "json" };
import { collectComposerContextReferences } from "./composerContextReferences.ts";
import { appendGeneratedImageEmbeds } from "./generatedImageMarkdown.ts";
import {
  extractMarkdownLinkHrefsForTest,
  parseMarkdownFileLink,
  stripMarkdownLinkTargets,
} from "./markdownLinks.ts";
import { MARKDOWN_CORPUS } from "./testing/markdownTextCorpus.ts";
import {
  chatMarkdownImageSources,
  decodeMarkdownLinkEscapesForTest,
  lastMarkdownBlock,
  markdownCodeBlocks,
  markdownTree,
  type MarkdownNode,
  renderCodexInlineDirectivesAsMarkdownForTest,
} from "./markdownText.ts";
import { searchableMessageSegments, searchablePlanSegments } from "./threadFindText.ts";

const GOLDEN_FIXTURE_URL = new URL("./__fixtures__/markdownText.golden.json", import.meta.url);
const SKILLS = [{ name: "test-t3-app", displayName: "T3 App Testing" }] as never;

/** A variant output is recorded only where it differs from its base output. */
function variant<T>(key: string, value: T, base: T) {
  return JSON.stringify(value) === JSON.stringify(base) ? {} : { [key]: value };
}

function corpusOutputs(text: string, cwd: string | undefined) {
  const user = searchableMessageSegments({ role: "user", text, streaming: false }, cwd, SKILLS);
  const assistant = searchableMessageSegments(
    { role: "assistant", text, streaming: false },
    cwd,
    SKILLS,
  );
  return {
    imageSources: chatMarkdownImageSources(text),
    stripLinks: stripMarkdownLinkTargets(text),
    user,
    ...variant(
      "userContext",
      searchableMessageSegments(
        { role: "user", text, streaming: false, context: { version: 1, records: [] } },
        cwd,
        SKILLS,
      ),
      user,
    ),
    assistant,
    ...variant(
      "assistantDark",
      searchableMessageSegments({ role: "assistant", text, streaming: false }, cwd, SKILLS, "dark"),
      assistant,
    ),
    plan: searchablePlanSegments(text, cwd),
    generated: appendGeneratedImageEmbeds(text, ["/tmp/shot.png", "/tmp/new.png"]),
    contextRefs: collectComposerContextReferences(text).map(({ start, end }) => [start, end]),
    inlineDirectives: renderCodexInlineDirectivesAsMarkdownForTest(text),
  };
}

function buildGolden() {
  return Object.fromEntries(
    MARKDOWN_CORPUS.map(({ name, text, cwd }) => [name, corpusOutputs(text, cwd)]),
  );
}

function findElement(node: MarkdownNode, tagName: string): MarkdownNode | undefined {
  if (node.tagName === tagName) return node;
  for (const child of node.children ?? []) {
    const found = findElement(child, tagName);
    if (found) return found;
  }
  return undefined;
}

// The corpus outputs were first captured from the unified/remark/rehype pipeline this module
// replaced; every case matched it except the two intentional divergences pinned below.
describe("markdown corpus golden", () => {
  it("matches the committed markdownText.golden.json", async () => {
    const generated = buildGolden();
    if (process.env.UPDATE_GOLDEN === "1") {
      if (process.env.CI) throw new Error("UPDATE_GOLDEN=1 is forbidden under CI");
      const { code, errors } = await format(
        "markdownText.golden.json",
        JSON.stringify(generated, null, 2),
      );
      expect(errors).toEqual([]);
      NodeFS.writeFileSync(GOLDEN_FIXTURE_URL, code);
      return;
    }
    expect(goldenFixture, "Regenerate intentional changes with UPDATE_GOLDEN=1").toEqual(generated);
  });

  it("has unique case names", () => {
    const names = MARKDOWN_CORPUS.map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("chatMarkdownImageSources", () => {
  it.each([
    [
      "markdown images",
      "![a](/tmp/a.png) and ![b](<C:\\shots\\b.png>)",
      ["/tmp/a.png", "C:%5Cshots%5Cb.png"],
    ],
    ["reference images", "![r][ref]\n\n[ref]: /tmp/ref.png", ["/tmp/ref.png"]],
    [
      "html images",
      "<img src=\"/tmp/h.png\"> <img src='/tmp/q.png'>",
      ["/tmp/h.png", "/tmp/q.png"],
    ],
    [
      "picture color-scheme sources",
      '<picture><source media="(prefers-color-scheme: dark)" srcset="/tmp/dark.png 2x"><img src="/tmp/light.png"></picture>',
      ["/tmp/light.png", "/tmp/dark.png"],
    ],
    ["fenced code", '```\n![x](/tmp/fenced.png)\n<img src="/tmp/fenced.png">\n```', []],
    ["indented code", "    ![x](/tmp/indented.png)", []],
    ["inline code", '`![x](/tmp/inline.png)` `<img src="/tmp/inline.png">`', []],
    ["html comment", "<!-- ![x](/tmp/comment.png) -->", []],
    ["escaped image", "\\![x](/tmp/escaped.png)", []],
    ["script body", '<script>\n<img src="/tmp/script.png">\n</script>', []],
    [
      "template content",
      '<template><img src="/tmp/t.png"><img data-light-src="/tmp/l.png" data-dark-src="/tmp/d.png"></template>',
      [],
    ],
    ["unclosed template", '<template>\n\n![x](/tmp/after.png)\n\n<img src="/tmp/t.png">', []],
    ["unsafe protocol", '<img src="javascript:alert(1)"> ![x](data:image/png;base64,AA)', []],
    ["unquoted value with slash", "<img src=/tmp/unquoted.png>", []],
  ])("%s", (_name, markdown, expected) => {
    expect(chatMarkdownImageSources(markdown)).toEqual(expected);
  });

  it("ignores an authored data-local-src and keeps the sanitized src", () => {
    // The replaced pipeline returned "/tmp/secret.png"; only a Windows drive src sets the local src.
    expect(chatMarkdownImageSources('<img src="x.png" data-local-src="/tmp/secret.png">')).toEqual([
      "x.png",
    ]);
  });

  it("ignores authored data-dark-src and data-light-src standalone and inside picture", () => {
    expect(
      chatMarkdownImageSources(
        '<img src="x.png" data-dark-src="/tmp/secret-dark.png" data-light-src="/tmp/secret-light.png">',
      ),
    ).toEqual(["x.png"]);
    expect(
      chatMarkdownImageSources(
        '<picture><source media="(prefers-color-scheme: dark)" srcset="/tmp/real-dark.png"><img src="/tmp/fallback.png" data-dark-src="/tmp/spoof-dark.png" data-light-src="/tmp/spoof-light.png"></picture>',
      ),
    ).toEqual(["/tmp/fallback.png", "/tmp/real-dark.png"]);
  });

  it("parses multiline image destinations with CRLF and CR line endings", () => {
    expect(chatMarkdownImageSources("![a](\r\n/tmp/a.png\r\n)")).toEqual(["/tmp/a.png"]);
    expect(chatMarkdownImageSources("![a](\r/tmp/b.png\r)")).toEqual(["/tmp/b.png"]);
  });
});

describe("searchable text", () => {
  const assistant = (text: string) =>
    searchableMessageSegments({ role: "assistant", text, streaming: false }, undefined, SKILLS);

  it("leaves inert template content out", () => {
    expect(assistant("shown <template>hidden words</template> after")?.join("")).toBe(
      "shown  after",
    );
  });

  it("decodes HTML5 named entities as the renderer displays them", () => {
    expect(
      assistant("caf&eacute; na&iuml;ve &Scaron;koda &ccaron; &hellip; &lsqb;x&rsqb;")?.join(""),
    ).toBe("café naïve Škoda č … [x]");
    expect(assistant("&constructor; &toString; &nosuch;")?.join("")).toBe(
      "&constructor; &toString; &nosuch;",
    );
  });
});

function plainText(root: MarkdownNode): string {
  let out = "";
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    out += node.value ?? "";
    pending.push(...(node.children ?? []).toReversed());
  }
  return out;
}

// A quadratic scan takes tens of seconds on these sizes, so it fails on the test timeout.
describe("adversarial inline input", () => {
  const n = 100_000;

  it("matches unpaired emphasis delimiters in linear time", () => {
    const unmatched = `${"*a ".repeat(n)}${"a_ ".repeat(n)}`.trim();
    expect(plainText(markdownTree(unmatched))).toBe(unmatched);
    const oddRuns = `${"a**a ".repeat(n)}${"a*a ".repeat(n)}`.trim();
    expect(plainText(markdownTree(oddRuns))).toBe(`${"aa ".repeat(n)}${"aa ".repeat(n)}`.trim());
    expect(plainText(markdownTree("*a* _b_ ~~c~~ ".repeat(n).trim()))).toBe(
      "a b c ".repeat(n).trim(),
    );
  });

  it("trims an autolink's trailing parentheses in linear time", () => {
    const path = "x".repeat(n);
    const tree = markdownTree(`see http://a.b/${path}${")".repeat(n)}.`);
    expect(findElement(tree, "a")?.properties?.href).toBe(`http://a.b/${path}`);
    expect(plainText(tree)).toBe(`see http://a.b/${path}${")".repeat(n)}.`);
    const balanced = markdownTree(`http://a.b/${"(".repeat(n)}${")".repeat(n + 3)}`);
    expect(findElement(balanced, "a")?.properties?.href).toBe(
      `http://a.b/${"(".repeat(n)}${")".repeat(n)}`,
    );
    const dots = markdownTree(`http://a.b/${".".repeat(n)}x${".".repeat(n)}`);
    expect(findElement(dots, "a")?.properties?.href).toBe(`http://a.b/${".".repeat(n)}x`);
  });

  it("handles pathological HTML tokens, link definitions, headings, escapes, resources, leads, insights, and deep nesting", () => {
    expect(plainText(markdownTree(`<div>\n${"<a".repeat(4_000)}`, { html: true }))).toContain("<a");
    expect(plainText(markdownTree(`<div>\n${"<a ".repeat(2_000)}">`, { html: true }))).toContain(
      "<a ",
    );
    expect(plainText(markdownTree(`[a]:${" ".repeat(2_000)}x`))).toBe("");
    expect(plainText(markdownTree(`# a\u2028b${" ".repeat(4_000)} #`))).toBe("a\u2028b");
    const escapedWord = `${"a".repeat(10_000)}${"\\.".repeat(5_000)}`;
    expect(plainText(markdownTree(escapedWord))).toBe(`${"a".repeat(10_000)}${".".repeat(5_000)}`);
    expect(plainText(markdownTree("[a](".repeat(10_000)))).toBe("[a](".repeat(10_000));
    expect(plainText(markdownTree("  a\n".repeat(10_000), { leadingWhitespace: true }))).toContain(
      "  a",
    );
    const insights = `★ Insight ───\n${"```\nx\n```\n".repeat(2_500)}───`;
    expect(plainText(markdownTree(insights, { insights: true }))).toContain("x\n");
    expect(plainText(markdownTree("a<!--".repeat(10_000), { html: true }))).toContain("a");
    expect(plainText(markdownTree("a<?".repeat(10_000), { html: true }))).toContain("a");
    expect(plainText(markdownTree("a<!A".repeat(10_000), { html: true }))).toContain("a");
    expect(plainText(markdownTree(`${"> ".repeat(5_000)}hi`))).toContain("hi");
    expect(plainText(markdownTree(`${"+ ".repeat(5_000)}hi`))).toContain("hi");
    expect(plainText(markdownTree(`${"<div>".repeat(3_000)}hi`, { html: true }))).toContain("hi");
  });

  it("handles 64 KB repeated unclosed directives and Insight paragraphs in linear time", () => {
    const repeatedDirective = ":codex-followup[".repeat(4_096);
    expect(plainText(markdownTree(repeatedDirective))).toBe(repeatedDirective);
    expect(renderCodexInlineDirectivesAsMarkdownForTest(repeatedDirective)).toBe(repeatedDirective);

    const trailingCloseDirective = `${":codex-followup[".repeat(4_096)}]`;
    expect(plainText(markdownTree(trailingCloseDirective))).toBe(trailingCloseDirective);
    expect(renderCodexInlineDirectivesAsMarkdownForTest(trailingCloseDirective)).toBe(
      trailingCloseDirective,
    );

    const insightLine = "★ Insight ─────\n";
    const openCount = Math.ceil(65_536 / insightLine.length);
    const repeatedInsightOpen = insightLine.repeat(openCount);
    expect(plainText(markdownTree(repeatedInsightOpen))).toBe(repeatedInsightOpen.slice(0, -1));
    expect(plainText(markdownTree(repeatedInsightOpen, { insights: true }))).toBe(
      `\n${insightLine.repeat(openCount - 1)}`,
    );

    const insightBlock = "★ Insight ─────\nx\n─────\n";
    const blockCount = Math.ceil(65_536 / insightBlock.length);
    const repeatedInsightBlock = insightBlock.repeat(blockCount);
    expect(plainText(markdownTree(repeatedInsightBlock))).toBe(repeatedInsightBlock.slice(0, -1));
    expect(plainText(markdownTree(repeatedInsightBlock, { insights: true }))).toBe(
      Array.from({ length: blockCount }, () => "\nx\n").join("\n"),
    );
  });
});

describe("markdown parser correctness", () => {
  it("keeps a valid follow-up directive after an earlier unclosed directive bracket", () => {
    const markdown = ':codex-followup[ prefix :codex-followup[Next step]{prompt="Do it"}';
    expect(renderCodexInlineDirectivesAsMarkdownForTest(markdown)).toBe(
      ":codex-followup[ prefix Next step",
    );
    expect(plainText(markdownTree(markdown))).toBe(":codex-followup[ prefix Next step");
  });

  it("handles trailing spaces and tabs before line breaks", () => {
    expect(findElement(markdownTree("a  \nb"), "br")).toBeDefined();
    expect(findElement(markdownTree("a   \nb"), "br")).toBeDefined();
    expect(findElement(markdownTree("a \nb"), "br")).toBeUndefined();
    expect(plainText(markdownTree("a \nb"))).toBe("a\nb");
    expect(findElement(markdownTree("a\t\nb"), "br")).toBeUndefined();
    expect(plainText(markdownTree("a\t\nb"))).toBe("a\nb");
  });

  it("closes short HTML blocks on the opening line", () => {
    for (const prefix of ["<!-->", "<??>", "<!A>"]) {
      const tree = markdownTree(`${prefix}\n\nHello`, { html: true });
      expect(plainText(tree).trim()).toBe("Hello");
    }
  });

  it("keeps a lone hash in ATX headings like ## # #", () => {
    const heading = findElement(markdownTree("## # #"), "h2");
    expect(heading ? plainText(heading) : undefined).toBe("#");
    const empty = findElement(markdownTree("## ###"), "h2");
    expect(empty ? plainText(empty) : undefined).toBe("");
  });

  it("preserves typed line indentation after a multiline inline code span", () => {
    expect(
      searchableMessageSegments({
        role: "user",
        text: "`a\nb`\n   indented",
        streaming: false,
      }),
    ).toEqual(["a b", "    indented"]);
  });

  it("still links bare file paths after self-closing or commented anchors", () => {
    const collectHrefs = (node: MarkdownNode): string[] => [
      ...(node.tagName === "a" && typeof node.properties?.href === "string"
        ? [node.properties.href]
        : []),
      ...(node.children ?? []).flatMap(collectHrefs),
    ];
    for (const prefix of ["hi <a/> ", 'hi <!-- <a href="x"> --> ']) {
      const tree = markdownTree(`${prefix}/tmp/sample.ts`, { html: true });
      expect(collectHrefs(tree)).toEqual(["/tmp/sample.ts"]);
    }
  });

  it("respects exact backtick run lengths and paragraph boundaries in Codex directives", () => {
    const codeSpan = '`a ``` :codex-file-citation{path="foo.ts"} b`';
    expect(renderCodexInlineDirectivesAsMarkdownForTest(codeSpan)).toBe(codeSpan);
    const acrossParagraphs =
      'Unclosed [bracket\n\n:codex-file-citation{path="outputs/report.xlsx"}';
    expect(renderCodexInlineDirectivesAsMarkdownForTest(acrossParagraphs)).toBe(
      "Unclosed [bracket\n\n[report.xlsx](<outputs/report.xlsx>)",
    );
  });
});

describe("markdown blocks", () => {
  it("reports closed fenced code ranges", () => {
    const markdown = "a\n\n```ts\ncode\n```\n\n~~~\nopen";
    expect(markdownCodeBlocks(markdown)).toEqual([
      { start: 3, end: 17, fence: "```", closed: true },
      { start: 19, end: markdown.length, fence: "~~~", closed: false },
    ]);
  });

  it("describes the last top-level block", () => {
    expect(lastMarkdownBlock("text\n\n```\ncode")).toMatchObject({ kind: "code", closed: false });
    expect(lastMarkdownBlock("text\n\n<div>\nhtml")).toMatchObject({ kind: "html" });
    expect(lastMarkdownBlock("text")).toMatchObject({ kind: "paragraph", source: "text" });
  });
});

const FILE_CITATION = ':codex-file-citation{path="outputs/report.xlsx" purpose="output"}';
const FOLLOW_UP =
  ':codex-followup[Prepare print version]{prompt="Prepare the document for printing."}';
const ARTIFACT_TEMPLATE =
  '::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/Users/test/.codex/skills/artifact-template-hello-world" display_name="Hello World" artifact_kind="document"}';

describe("codex directives", () => {
  it("renders a file citation as a link", () => {
    expect(findElement(markdownTree(`Created ${FILE_CITATION}.`), "a")).toMatchObject({
      properties: { href: "outputs/report.xlsx" },
      children: [{ type: "text", value: "report.xlsx" }],
    });
  });

  it("renders an artifact template as block metadata", () => {
    expect(findElement(markdownTree(ARTIFACT_TEMPLATE), "div")).toMatchObject({
      properties: {
        dataCodexArtifactTemplate: "true",
        dataArtifactKind: "document",
        dataDisplayName: "Hello World",
        dataSkillName: "artifact-template-hello-world",
      },
    });
  });

  it.each([
    "Meeting at 10:30",
    ":::note\ncontent\n:::",
    ':codex-file-citation-extra{path="outputs/report.xlsx"}',
    ':codex-followup-extra[Label]{prompt="Prompt"}',
    ':codex-file-citation{purpose="output"}',
    ":codex-followup[Prepare print version]",
    ':codex-followup[ ]{prompt="Prepare the document for printing."}',
  ])("keeps unrelated and malformed colon syntax literal: %s", (markdown) => {
    expect(renderCodexInlineDirectivesAsMarkdownForTest(markdown)).toBe(markdown);
    expect(findElement(markdownTree(markdown), "a")).toBeUndefined();
  });

  it("renders follow-up suggestions as their label Markdown", () => {
    expect(
      renderCodexInlineDirectivesAsMarkdownForTest(
        `- ${FOLLOW_UP}\n- :codex-followup[Review **document**]{prompt="Review it."}`,
      ),
    ).toBe("- Prepare print version\n- Review **document**");
  });

  it.each([
    `\\${FILE_CITATION}`,
    `\`${FILE_CITATION}\``,
    `[See ${FILE_CITATION}](https://example.com)`,
    `\`\`\`\n${FILE_CITATION}\n\`\`\``,
    `    ${FILE_CITATION}`,
  ])("does not render excluded citation syntax: %s", (markdown) => {
    expect(renderCodexInlineDirectivesAsMarkdownForTest(markdown)).toBe(markdown);
  });

  it("renders a directive between and after code blocks", () => {
    const fence = `\`\`\`\n${FILE_CITATION}\n\`\`\``;
    const rendered = renderCodexInlineDirectivesAsMarkdownForTest(
      `${fence}\n\n${FOLLOW_UP}\n\n${fence}\n\n${FOLLOW_UP}`,
    );
    expect(rendered).toBe(`${fence}\n\nPrepare print version\n\n${fence}\n\nPrepare print version`);
  });

  it("leaves a directive inside a multi-line code span as written", () => {
    // The replaced pipeline rendered the follow-up label inside this code span.
    const markdown = '```\n:codex-followup[z]{prompt="w"}\n```';
    expect(renderCodexInlineDirectivesAsMarkdownForTest(`and ${markdown}`)).toBe(`and ${markdown}`);
  });

  // regression: #12243 copied Codex citations keep their backslashes
  it.each([
    ["C:\\Users\\test\\[draft]\\report.md", "C:\\Users\\test\\[draft]\\report.md"],
    ["\\\\server\\share\\report.md", "\\\\server\\share\\report.md"],
    ["/tmp/report%5C.md", "/tmp/report%5C.md"],
    ["~\\reports\\draft.md", "~/reports/draft.md"],
    ["reports/100% #1? draft.md", "./reports/100% #1? draft.md"],
    ["./reports/draft.md", "./reports/draft.md"],
    ["/tmp/a&amp;copy;.txt", "/tmp/a&copy;.txt"],
  ])("round-trips the citation path and line: %s", (path, linkPath) => {
    const markdown = renderCodexInlineDirectivesAsMarkdownForTest(
      `:codex-file-citation{path="${path}" line_range_start="7"}`,
    );
    const [href] = extractMarkdownLinkHrefsForTest(markdown);
    expect(parseMarkdownFileLink(decodeMarkdownLinkEscapesForTest(href ?? ""))).toEqual({
      path: linkPath,
      line: 7,
    });
  });
});
