import { matchRosters } from "@hobotnica/shared/rosterMatch";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import {
  appendQuoteToDraft,
  buildDiffExcerpt,
  buildQuoteBlock,
  buildReplyQuoteBlock,
  collectQuoteExcerpts,
  formatDiffReference,
  pickReplyExcerpt,
} from "./quoteExcerpt.ts";
import { parseUnifiedDiffLines } from "./UnifiedDiffView.tsx";

const sanitizeQuoteText = (text: string) => collectQuoteExcerpts(text, null)[0]?.text ?? "";

const SOURCE = { project: "Alpha", title: "Fix the parser", branch: "feat/parser" };

describe("quote excerpts", () => {
  it("removes secrets, signed URLs, embedded controls and file embeds but keeps plain links", () => {
    const text = [
      "Use OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwx to call it.",
      "Token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345 and Authorization: Bearer abcdefghijklmnop0123.",
      "Download https://bucket.s3.amazonaws.com/a.zip?X-Amz-Signature=deadbeef&X-Amz-Expires=60 now.",
      "Login at https://user:hunter2@example.com/admin please.",
      "Docs live at https://example.com/docs?page=2.",
      '<button onclick="approve()">Approve</button> <form action="/x"><input name="a"></form>',
      "<script>steal()</script>",
      "![screenshot](/home/dev/secret.png)",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");

    const sanitized = sanitizeQuoteText(text);

    expect(sanitized).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(sanitized).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345");
    expect(sanitized).not.toContain("abcdefghijklmnop0123");
    expect(sanitized).not.toContain("X-Amz-Signature");
    expect(sanitized).not.toContain("hunter2");
    expect(sanitized).not.toContain("<button");
    expect(sanitized).not.toContain("<form");
    expect(sanitized).not.toContain("<input");
    expect(sanitized).not.toContain("steal()");
    expect(sanitized).not.toContain("/home/dev/secret.png");
    expect(sanitized).not.toContain("BEGIN OPENSSH");
    expect(sanitized).toContain("OPENAI_API_KEY=[secret removed]");
    expect(sanitized).toContain("Bearer [secret removed]");
    expect(sanitized).toContain("[signed URL removed] now.");
    expect(sanitized).toContain("https://example.com/docs?page=2");
    expect(sanitized).toContain("[image: screenshot]");
    expect(sanitized).toContain("[private key removed]");
  });

  it.each([
    ['clientSecret = "very secret value"', 'clientSecret = "[secret removed]"'],
    ["accessToken: 'abc'", "accessToken: '[secret removed]'"],
    ['"refresh_token": "example-123"', '"refresh_token": "[secret removed]"'],
    ['db_password: "pw"', 'db_password: "[secret removed]"'],
    ["password: x", "password: [secret removed]"],
    ["service-api-key: xyz", "service-api-key: [secret removed]"],
    ["https://example.org/?api_key=abc", "[signed URL removed]"],
    ["https://example.org/?apikey=abc", "[signed URL removed]"],
    ["postgres://user:pass@db.example.org/demo", "[signed URL removed]"],
    ["git+ssh://user:pass@server/path", "[signed URL removed]"],
    ["glpat-abcdefghijklmnopqrst", "[secret removed]"],
  ])("filters %s from excerpts", (source, expected) => {
    expect(sanitizeQuoteText(source)).toBe(expected);
  });

  it("filters selections using the surrounding reply before narrowing", () => {
    const reply = "Notes\nclientSecret = 'example-value'\nOther text";
    expect(pickReplyExcerpt(reply, "example-value")).toBe("[secret removed]");
    expect(pickReplyExcerpt(reply, "Other text")).toBe("Other text");
    const pem = "Example\n-----BEGIN PRIVATE KEY-----\nExample\n-----END PRIVATE KEY-----";
    expect(pickReplyExcerpt(pem, "Example")).toBe("[private key removed]");
  });

  it("offers the selection first, then the whole reply, then each fenced code block", () => {
    const markdown = [
      "The parser drops trailing commas.",
      "",
      "```ts",
      "const items = parse(input);",
      "return items.filter(Boolean);",
      "```",
      "",
      "~~~",
      "vp test run parser",
      "~~~",
    ].join("\n");

    const excerpts = collectQuoteExcerpts(markdown, "  drops trailing commas ");

    expect(excerpts.map((excerpt) => excerpt.label)).toEqual([
      "Selection · 21 chars",
      "Whole reply",
      "Code · ts · 2 lines",
      "Code · code · 1 line",
    ]);
    expect(excerpts[0]?.text).toBe("drops trailing commas");
    expect(excerpts[2]?.text).toBe(
      "```ts\nconst items = parse(input);\nreturn items.filter(Boolean);\n```",
    );
    expect(collectQuoteExcerpts(markdown, null)[0]?.kind).toBe("reply");
    expect(collectQuoteExcerpts("x".repeat(6_050), null)[0]?.text).toHaveLength(6_000);
  });

  it("applies the same filtering to the title and branch as the excerpt", () => {
    const block = buildQuoteBlock(
      {
        project: "Alpha",
        title: "Debug https://logs.example/trace?token=abcdef",
        branch: "feat/sk-abcdefghijklmnopqrstuvwx",
      },
      "Ready",
    );
    expect(block).toContain("Debug [signed URL removed]");
    expect(block).toContain("feat/[secret removed]");
    expect(block).not.toContain("abcdef");
  });

  it("blockquotes every line with provenance so roster keywords stay inert", () => {
    const block = buildQuoteBlock(SOURCE, "Ask the council about it.\n\n```sh\nvp test\n```");

    expect(block).toBe(
      [
        "> From Alpha / Fix the parser (feat/parser)",
        ">",
        "> Ask the council about it.",
        ">",
        "> ```sh",
        "> vp test",
        "> ```",
      ].join("\n"),
    );
    const council = { id: "council", keywords: ["council"] };
    expect(matchRosters(block, [council])).toEqual([]);
    expect(matchRosters(`${block}\n\nconvene the council`, [council])).toEqual([council]);
  });

  it("appends after existing draft text and leaves a fresh paragraph for the operator", () => {
    expect(appendQuoteToDraft("", "> q")).toBe("> q\n\n");
    expect(appendQuoteToDraft("My notes  \n", "> q")).toBe("My notes\n\n> q\n\n");
  });

  describe("Serbian Cyrillic localization", () => {
    afterEach(async () => {
      await setLanguage("en");
    });

    it("localizes excerpt labels with Serbian plural forms while preserving excerpts, redactions, and provenance", async () => {
      const fiveLines = ["a", "b", "c", "d", "e"].join("\n");
      const markdown = [
        "Use OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwx carefully.",
        "",
        "```ts",
        "const a = 1;",
        "const b = 2;",
        "```",
        "",
        "```",
        "single()",
        "```",
        "",
        "```py",
        fiveLines,
        "```",
      ].join("\n");

      await setLanguage("sr-Cyrl");
      const srExcerpts = collectQuoteExcerpts(markdown, "123456789012345678901");
      expect(srExcerpts.map((excerpt) => excerpt.label)).toEqual([
        "Избор · 21 знак",
        "Цео одговор",
        "Код · ts · 2 реда",
        "Код · код · 1 ред",
        "Код · py · 5 редова",
      ]);
      expect(srExcerpts[0]?.text).toBe("123456789012345678901");
      expect(srExcerpts[1]?.text).toContain("OPENAI_API_KEY=[secret removed]");
      expect(buildQuoteBlock(SOURCE, srExcerpts[2]!.text)).toBe(
        [
          "> From Alpha / Fix the parser (feat/parser)",
          ">",
          "> ```ts",
          "> const a = 1;",
          "> const b = 2;",
          "> ```",
        ].join("\n"),
      );

      await setLanguage("en");
      expect(collectQuoteExcerpts(markdown, "123456789012345678901").map((e) => e.label)).toEqual([
        "Selection · 21 chars",
        "Whole reply",
        "Code · ts · 2 lines",
        "Code · code · 1 line",
        "Code · py · 5 lines",
      ]);
    });
  });
});

describe("same-thread quotes", () => {
  it("quotes the selection or the whole text as a plain blockquote without provenance", () => {
    const markdown = "First line.\n\n/deploy @council now";
    expect(pickReplyExcerpt(markdown, " First ")).toBe("First");
    expect(pickReplyExcerpt("  \n", null)).toBeNull();
    expect(buildReplyQuoteBlock(pickReplyExcerpt(markdown, null)!)).toBe(
      "> First line.\n>\n> /deploy @council now",
    );
  });

  it("names the new line range, or the old one when every line was deleted", () => {
    const lines = parseUnifiedDiffLines({
      diffStr: ["@@ -10,3 +20,3 @@", " keep", "-old", "+new", " end"].join("\n"),
    });
    expect(formatDiffReference("src/a.ts", lines)).toBe("src/a.ts:20-22");
    expect(formatDiffReference("src/a.ts", lines.slice(2, 3))).toBe("src/a.ts:11");
    expect(formatDiffReference("src/a.ts", [])).toBe("src/a.ts");
    expect(formatDiffReference(null, lines)).toBeNull();
  });

  it("keeps markup, blank lines and indentation in diff code but removes secrets", () => {
    const lines = parseUnifiedDiffLines({
      diffStr: [
        "@@ -1,1 +1,6 @@",
        "   <button onClick={go}>Go</button>",
        "+",
        "+",
        "+",
        "+const fence = '```';",
        "+const key = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';",
      ].join("\n"),
    });
    expect(buildDiffExcerpt("src/a.tsx", lines)).toBe(
      [
        "`src/a.tsx:1-6`",
        "",
        "````diff",
        "   <button onClick={go}>Go</button>",
        "+",
        "+",
        "+",
        "+const fence = '```';",
        "+const key = '[secret removed]';",
        "````",
      ].join("\n"),
    );
    expect(buildDiffExcerpt("src/a.tsx", lines.slice(0, 1))).toBeNull();
  });

  it("cuts a long hunk at a line end and still closes the fence", () => {
    const lines = parseUnifiedDiffLines({ newStr: Array(900).fill("x".repeat(20)).join("\n") });
    const excerpt = buildDiffExcerpt("src/big.ts", lines)!;
    expect(excerpt.split("\n")[0]).toBe("`src/big.ts:1-272`");
    expect(excerpt.split("\n").filter((line) => line.startsWith("+"))).toHaveLength(272);
    expect(excerpt.length).toBeLessThan(6_100);
    expect(excerpt.endsWith(`\n+${"x".repeat(20)}\n…\n\`\`\``)).toBe(true);
  });
});
