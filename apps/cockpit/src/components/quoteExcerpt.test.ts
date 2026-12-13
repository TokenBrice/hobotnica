import { matchRosters } from "@hobotnica/shared/rosterMatch";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { appendQuoteToDraft, buildQuoteBlock, collectQuoteExcerpts } from "./quoteExcerpt.ts";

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
