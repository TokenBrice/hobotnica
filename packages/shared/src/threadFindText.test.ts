import { EnvironmentId, MessageId, ThreadId } from "@hobotnica/contracts";
import { expect, it, describe } from "vite-plus/test";
import { serializeAssistantCitation } from "./testing/assistantCitations.ts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "./composerContextReferences.ts";
import {
  searchableMessageSegments,
  searchablePlanSegments,
  formatProviderSkillDisplayName,
  matchInlineSkills,
} from "./threadFindText.ts";

it("excludes review attachments rendered as context chips", () => {
  const text = [
    "Before **review**",
    '<review_comment sectionId="turn:2" sectionTitle="Turn 2" filePath="hidden.ts" startIndex="3" endIndex="14" rangeLabel="L4">',
    "Keep **this literal** comment.",
    "```diff",
    "+ hidden patch content",
    "```",
    "</review_comment>",
    "After review",
  ].join("\n");
  expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual([
    "Before review",
    " After review",
  ]);
});

it("indexes single tildes in user paths as typed", () => {
  const text = "Install as ~/a/x, then read (~/a/guide.md).";
  expect(searchableMessageSegments({ role: "user", text, streaming: false })?.join("")).toBe(text);
  expect(
    searchableMessageSegments({ role: "user", text: "Drop ~~old~~", streaming: false })?.join(""),
  ).toBe("Drop old");
});

it("indexes the spaces typed at the start of a user's lines, as the bubble shows them", () => {
  const text = "Plan\n   Step one\n\tDetail";
  // Each line ending reads as one space, as the text after a rendered line break does.
  expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual([
    "Plan",
    "    Step one",
    " \tDetail",
  ]);
  const indexed = (text: string) =>
    searchableMessageSegments({ role: "user", text, streaming: false });
  // A task's checkbox does not move where its continuation lines start.
  expect(indexed("- [ ] task\n    detail")).toEqual([" task", "   detail"]);
  // A space or tab written as a character reference is dropped there, as without the indentation.
  expect(indexed("a\n &#32;b")).toEqual(["a", "  b"]);
  expect(indexed("a  \n\t&Tab;b")).toEqual(["a", " \tb"]);
});

it("excludes structured context chips without joining text across them", () => {
  expect(
    searchableMessageSegments({
      role: "user",
      streaming: false,
      text: "before[hidden label](t3-context://v1/terminal/terminal_1)after",
      context: { version: 1, records: [] },
    }),
  ).toEqual(["before", "after"]);
});

it("excludes the hidden prompt of an attachment-only message", () => {
  expect(
    searchableMessageSegments({
      role: "user",
      streaming: false,
      text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
    }),
  ).toEqual([]);
});

it("does not upgrade literal legacy tags in messages with structured context", () => {
  const text =
    "<terminal_context>\n- Terminal 1 line 12:\n  12 | visible output\n</terminal_context>";
  expect(
    searchableMessageSegments({
      role: "user",
      streaming: false,
      text,
      context: { version: 1, records: [] },
    })?.join("\n"),
  ).toContain("visible output");
  expect(searchableMessageSegments({ role: "user", streaming: false, text })).toEqual([]);
});

it("excludes repeated legacy attachments containing literal context tags", () => {
  const context =
    "<terminal_context>\n- Terminal 1 line 12:\n  12 | <terminal_context>literal</terminal_context>\n</terminal_context>";
  expect(
    searchableMessageSegments({
      role: "user",
      streaming: false,
      text: `Fix this\n\n${context}\n\n${context}`,
    }),
  ).toEqual(["Fix this"]);
});

const assistantSegments = (text: string, cwd?: string) =>
  searchableMessageSegments({ role: "assistant", text, streaming: false }, cwd);

it("searches displayed prose and file-chip labels without hidden paths", () => {
  expect(
    assistantSegments("[important description](/tmp/actual.ts). `/tmp/inline-example.ts:42`"),
  ).toEqual(["important description actual.ts. inline-example.ts · L42"]);
  expect(assistantSegments("[label](src/main.ts#L3C2)", "/workspace/repo")).toEqual([
    "label main.ts · L3:C2",
  ]);
  expect(assistantSegments("[label](src/main.ts#L3C2)")).toEqual(["label"]);
  expect(
    assistantSegments(
      "[![a](https://example.com/a.png)](src/index.ts) [![b](https://example.com/b.png)](lib/index.ts)",
      "/workspace/repo",
    ),
  ).toEqual(["index.ts · repo/src index.ts · repo/lib"]);
  for (const text of [
    "[a](/repo/app/(a)/page.tsx) and [b](/repo/app/(b)/page.tsx)",
    String.raw`[a](/repo/app/\(a\)/page.tsx) and [b](/repo/app/\(b\)/page.tsx)`,
  ]) {
    expect(assistantSegments(text, "/repo")).toEqual([
      "a page.tsx · app/(a) and b page.tsx · app/(b)",
    ]);
  }
  expect(
    assistantSegments(
      String.raw`[a](C:\repo\.a\page.tsx) and [b](C:\repo\.b\page.tsx)`,
      String.raw`C:\repo`,
    ),
  ).toEqual(["a page.tsx · repo/.a and b page.tsx · repo/.b"]);
  expect(
    assistantSegments(
      String.raw`[a](C:\repo\.a\x&amp;y\page.tsx) and [b](C:\repo\.b\x&amp;y\page.tsx)`,
      String.raw`C:\repo`,
    ),
  ).toEqual(["a page.tsx · .a/x&y and b page.tsx · .b/x&y"]);
  expect(
    assistantSegments("[a](/repo/a&amp;b/page.tsx) and [b](/repo/c&amp;d/page.tsx)", "/repo"),
  ).toEqual(["a page.tsx · repo/a&b and b page.tsx · repo/c&d"]);
  expect(
    assistantSegments("[a](</repo/a&b)/page.tsx>) and [b](</repo/c&d)/page.tsx>)", "/repo"),
  ).toEqual(["a page.tsx · repo/a&b) and b page.tsx · repo/c&d)"]);
  expect(
    assistantSegments("[a](/repo/a&b>c/page.tsx) and [b](/repo/c&d>e/page.tsx)", "/repo"),
  ).toEqual(["a page.tsx · repo/a&b>c and b page.tsx · repo/c&d>e"]);
  expect(
    assistantSegments(
      String.raw`[a](</repo/a\<b &amp;c/page.tsx>) and [b](</repo/d\<e &amp;f/page.tsx>)`,
      "/repo",
    ),
  ).toEqual(["a page.tsx · repo/a<b &c and b page.tsx · repo/d<e &f"]);
});

it("keeps fence paths literal and indexes file-chip labels in user messages", () => {
  expect(assistantSegments("```text\n/tmp/file.ts:42\n```")).toEqual(["/tmp/file.ts:42\n"]);
  expect(
    searchableMessageSegments({ role: "user", text: "`/tmp/file.ts:42`", streaming: false }),
  ).toEqual(["file.ts · L42"]);
});

it.each([
  {
    source: "user",
    cwd: "/workspace/repo",
    text: "See [src/notes.ts](src/notes.ts#L42-L64) and [src/notes.ts](src/notes.ts#L42-L70)",
    expected: ["See notes.ts · L42–64 and notes.ts · L42–70"],
  },
  {
    source: "assistant",
    cwd: "/workspace/repo",
    text: "[Read notes](src/notes.ts:42-64) and `test/notes.ts:42-64`",
    expected: ["Read notes notes.ts · repo/src · L42–64 and notes.ts · repo/test · L42–64"],
  },
  {
    source: "assistant",
    cwd: undefined,
    text: [
      "[notes.ts](file:///tmp/notes.ts#L42-64) [relative](src/notes.ts#L42-L64)",
      "[web](https://example.com/notes.ts#L42-L64) [reverse](/tmp/notes.ts#L64-L42)",
      "`port:42-64`",
      "\n```text\n/tmp/notes.ts:42-64\n```",
    ].join(" "),
    expected: [
      "notes.ts · L42–64 relative web reverse notes.ts · L64 port:42-64",
      "/tmp/notes.ts:42-64\n",
    ],
  },
  {
    source: "plan",
    cwd: String.raw`\\server\share\repo`,
    text: "[notes.ts](file://server/share/repo/notes.ts#L42-L64) [other](file://other/share/notes.ts#L42-L64)",
    expected: ["Proposed plan", "notes.ts · L42–64 other"],
  },
] as const)(
  "indexes the displayed file range in $source text",
  ({ source, cwd, text, expected }) => {
    const segments =
      source === "plan"
        ? searchablePlanSegments(text, cwd)
        : searchableMessageSegments({ role: source, text, streaming: false }, cwd);
    expect(segments).toEqual(expected);
  },
);

it("indexes nested disclosure summaries and bodies in rendered order", () => {
  expect(
    assistantSegments(
      "<details><summary>Outer</summary><p>first</p><details><summary>Inner</summary><p>second</p></details></details>",
    ),
  ).toEqual(["Outer", "first", "Inner", "second"]);
});

it("indexes a citation by its comment, not its quote or link text", () => {
  const citation = {
    version: 1 as const,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    text: "cited   needle",
    start: 0,
    end: 14,
    prefix: "",
    suffix: "",
  };
  const text = `Please fix ${serializeAssistantCitation(citation)} thanks`;
  expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual([
    "Please fix ",
    " thanks",
  ]);
  const commented = serializeAssistantCitation({ ...citation, comment: "my\nnote" });
  expect(
    searchableMessageSegments({ role: "user", text: `fix ${commented} thanks`, streaming: false }),
  ).toEqual(["fix ", "my note thanks"]);
});

it("indexes insight bodies without hidden fences and keeps user and plan text literal", () => {
  const text = "★ Insight ─────\nVisible body.\n─────";
  expect(assistantSegments(text)).toEqual(["Visible body."]);
  expect(searchableMessageSegments({ role: "user", text, streaming: false })?.join("\n")).toContain(
    "★ Insight",
  );
  expect(searchablePlanSegments(text).join("\n")).toContain("★ Insight");
  expect(assistantSegments(`\`\`\`text\n${text}\n\`\`\``)?.join("\n")).toContain("★ Insight");
});

it("does not index the hidden marker of an alert written with CR-only line endings", () => {
  expect(assistantSegments("> [!NOTE]\r> hi")).toEqual(["hi"]);
});

it("keeps insight line breaks for backticked openers on their own line, not in prose", () => {
  expect(assistantSegments("`★ Insight ─────`\nfirst line\nsecond line\n`─────`")).toEqual([
    "first line",
    " second line",
  ]);
  expect(assistantSegments("`★ Insight ─────` opens a callout.\nfirst line\nsecond line")).toEqual([
    "★ Insight ───── opens a callout. first line second line",
  ]);
  expect(
    assistantSegments("`★ Insight ─────`\u2028opens a callout.\nfirst line\nsecond line"),
  ).toEqual(["★ Insight ─────\u2028opens a callout. first line second line"]);
});

it("indexes image destinations rendered as file chips", () => {
  expect(
    assistantSegments(
      "![note](src/notes.ts#L42-L64) ![screenshot](src/screenshot.png#L42-L64)",
      "/workspace/repo",
    ),
  ).toEqual(["notes.ts · L42–64 "]);
});

it("projects carriage-return soft line breaks to a space outside code blocks", () => {
  expect(assistantSegments("First\rsecond")).toEqual(["First second"]);
  expect(assistantSegments("```text\nFirst\rsecond\n```")).toEqual(["First\rsecond\n"]);
});

const userSegments = (text: string) =>
  searchableMessageSegments({ role: "user", text, streaming: false });

it.each([
  ["", [], ["(empty response)"]],
  [
    "\nFirst line\nSecond line\n\n\nNext paragraph: 10:30\n",
    ["First line", " Second line", "Next paragraph: 10:30"],
    ["First line Second line", "Next paragraph: 10:30"],
  ],
  [
    "\r\nFirst line\r\nSecond line\r\n\r\n\r\nNext paragraph: 10:30\r\n",
    ["First line", " Second line", "Next paragraph: 10:30"],
    ["First line Second line", "Next paragraph: 10:30"],
  ],
  ["First\n\t\nSecond\n\n1.\tItem", ["First", "Second", "Item"], ["First", "Second", "Item"]],
  ["Read `x` then\n`y_z` too", ["Read x then", " y_z too"], ["Read x then y_z too"]],
  ["Use `a``b` here", ["Use a``b here"], ["Use a``b here"]],
  ["`a`_b_`c`", ["abc"], ["abc"]],
  ["Setext\r\n---\r\nbody", ["Setext", "body"], ["Setext", "body"]],
])("splits %j into the lines and paragraphs chat shows", (text, user, assistant) => {
  expect(userSegments(text)).toEqual(user);
  expect(assistantSegments(text)).toEqual(assistant);
});

it("indexes plain text exactly as the Markdown parse does", () => {
  const fragments = [
    "alpha",
    "Beta",
    "snake_case",
    "_x",
    "x_",
    "`code`",
    "`a.ts`",
    "`",
    "``",
    "10:30",
    "1.",
    "2)",
    "3.5",
    "v1.2",
    "é",
    "\u00a0",
    "\u2028",
    "\u3000",
    "...",
    ",",
    ";",
    "!",
    "?",
    "(",
    ")",
    '"',
    "'",
    "%",
    "^",
    "-",
    "+",
    "#",
    ":",
    ":-",
    "=",
    "www",
    "www.a.b",
    "a:b",
    "app.ts",
    "app.ts:12",
    "\r",
    "\r\n",
    "\r\n\r\n",
    "\n",
    "\n\n",
    "\n\n\n",
    " ",
    " ",
    " ",
    "  ",
    "\n    ",
    "$design",
  ];
  let seed = 1;
  const pick = (count: number) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (seed >>> 8) % count;
  };
  // An empty comment renders nothing, but `<` sends the message through the full parse. User
  // messages show raw HTML, so theirs carries an entity for a character that is then removed.
  const parsedAssistant = (text: string) => assistantSegments(`<!-- -->\n\n${text}`);
  const parsedUser = (text: string) =>
    userSegments(`&#9731;\n\n${text}`)?.filter((segment) => segment !== "☃");
  for (let run = 0; run < 2_000; run++) {
    const text = Array.from({ length: 1 + pick(9) }, () => fragments[pick(fragments.length)]).join(
      "",
    );
    if (text === "") continue;
    expect(assistantSegments(text), JSON.stringify(text)).toEqual(parsedAssistant(text));
    expect(userSegments(text), JSON.stringify(text)).toEqual(parsedUser(text));
  }
});

it("derives file disambiguation suffixes from parsed tree links rather than code blocks", () => {
  expect(
    assistantSegments("```ts\n[fake](/a/index.ts)\n`/b/index.ts`\n```\n\n[real](/c/index.ts)"),
  ).toEqual(["[fake](/a/index.ts)\n`/b/index.ts`\n", "real index.ts"]);
  expect(
    assistantSegments("[one][r1] and [two][r2]\n\n[r1]: /a/index.ts\n[r2]: /b/index.ts"),
  ).toEqual(["one index.ts · a and two index.ts · b"]);
});

describe("formatProviderSkillDisplayName", () => {
  it.each([
    ["mca_lab_status", "mca_lab_status"],
    ["frontend-design:frontend-design", "frontend-design:frontend-design"],
    ["superpowers:brainstorming", "superpowers:brainstorming"],
    ["DesignSync", "DesignSync"],
  ])("shows %s as its skill name when the provider sets no display name", (name, label) => {
    expect(formatProviderSkillDisplayName({ name })).toBe(label);
  });

  it("prefers the provider display name", () => {
    expect(formatProviderSkillDisplayName({ name: "gh-fix-ci", displayName: " Fix CI " })).toBe(
      "Fix CI",
    );
  });
});

describe("matchInlineSkills", () => {
  it("preserves offsets, skill identity, first-name precedence, and unknown tokens", () => {
    const first = { name: "design", displayName: "Design" };
    const duplicate = { name: "design", displayName: "Other design" };
    const namespaced = { name: "pdf:pdf" };
    const matches = [
      ...matchInlineSkills("Use $design then $missing and $pdf:pdf, $pdf:pdf $design", [
        first,
        duplicate,
        namespaced,
      ]),
    ];
    expect(matches).toEqual([
      { start: 4, end: 11, skill: first, rawText: "$design" },
      { start: 40, end: 48, skill: namespaced, rawText: "$pdf:pdf" },
      { start: 49, end: 56, skill: first, rawText: "$design" },
    ]);
    expect(matches[0]?.skill).toBe(first);
    expect(matches[1]?.skill).toBe(namespaced);
    expect(matches[2]?.skill).toBe(first);
  });
});
