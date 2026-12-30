/** Inputs for the golden markdown corpus; the locked outputs live in markdownText.golden.json. */
export interface MarkdownCorpusCase {
  readonly name: string;
  readonly text: string;
  readonly cwd?: string;
}

const fence = "```";

export const MARKDOWN_CORPUS: ReadonlyArray<MarkdownCorpusCase> = [
  { name: "plain paragraph", text: "Hello world, this is a reply." },
  { name: "two paragraphs", text: "First paragraph.\n\nSecond paragraph." },
  { name: "soft and hard breaks", text: "line one\nline two\rthird  \nnext\\\nlast" },
  {
    name: "emphasis and strikethrough",
    text: "Some *em*, **strong**, ***both***, _under_, snake_case_name, ~~gone~~ and ~single~.",
  },
  { name: "tilde paths", text: "Install as ~/a/x, then read (~/a/guide.md)." },
  { name: "escapes", text: "\\*not em\\* and \\_x\\_ and \\[x\\] and \\\\ and \\a" },
  {
    name: "entities",
    text: "AT&amp;T &lt;tag&gt; &copy; &#65;&#x42; &nbsp;x &bogus; &#0;&#x110000; &quot;q&quot;",
  },
  {
    name: "headings and hr",
    text: "# Title #\n\n## Sub *title*\n\nSetext\n===\n\nOther\n---\n\n---\n\n### ###",
  },
  {
    name: "inline code and paths",
    text: "Use `npm install`, ``code with ` tick``, `/tmp/inline-example.ts:42` and `src/main.ts`.",
  },
  {
    name: "fenced code",
    text: `Intro\n\n${fence}ts\nconst x = 1;\n/tmp/file.ts:42\n${fence}\n\n~~~\ncode ~~~ here\n~~~~\nafter`,
  },
  { name: "unclosed fence", text: "before\n\n```js\nconsole.log(1)\nmore" },
  { name: "indented code", text: "para\n\n    indented code\n    more\n\nafter" },
  {
    name: "blockquotes and alerts",
    text: "> outer\n> > inner\n> back\n\n> [!NOTE]\n> Useful info here.\n\n> [!WARNING] Be careful\n> really",
  },
  {
    name: "lists and tasks",
    text: "- one\n  - nested\n- [ ] todo\n- [x] done\n\n3. three\n5. five",
  },
  {
    name: "table",
    text: "| a | b |\n|---|:-:|\n| 1 | `x|y` |\n| c \\| d | **bold** |",
  },
  {
    name: "links and references",
    text: "See [the docs](https://example.com/docs) and [docs][ref] and [Ref].\n\n[ref]: https://example.com",
  },
  {
    name: "file link labels",
    text: "[important description](/tmp/actual.ts). [label](src/main.ts#L3C2) [src/main.ts](src/main.ts)",
    cwd: "/workspace/repo",
  },
  {
    name: "file links parens and entities",
    text: "[a](/repo/app/(a)/page.tsx) and [b](/repo/app/\\(b\\)/page.tsx) and [c](/repo/a&amp;b/page.tsx) and [d](</repo/c&d)/page.tsx>)",
    cwd: "/repo",
  },
  {
    name: "windows links and prose",
    text: "[a](C:\\repo\\.a\\page.tsx) and [b](C:\\repo\\.b\\page.tsx) and Open C:\\repo\\.config\\a.txt and \\*this\\*",
    cwd: "C:\\repo",
  },
  {
    name: "nested image link",
    text: "[![a](https://example.com/a.png)](src/index.ts) [![b](https://example.com/b.png)](lib/index.ts)",
    cwd: "/workspace/repo",
  },
  {
    name: "autolinks and bare urls",
    text: "<https://example.com/path> <me@example.com> Visit https://example.com/a_b_ or www.example.com. Thanks",
  },
  {
    name: "prose absolute paths",
    text: 'Edited /tmp/project/src/app.ts, (/home/me/notes.md), /api/users.json and <a href="x">/tmp/a.md</a>.',
  },
  {
    name: "markdown and reference images",
    text: "![shot](/tmp/shot.png) ![alt][img] ![y](</tmp/sp ace.png>)\n\n[img]: ./pic.png",
  },
  {
    name: "image file chip",
    text: "![note](src/notes.ts#L42-L64) ![screenshot](src/screenshot.png#L42-L64)",
    cwd: "/workspace/repo",
  },
  {
    name: "image protocols",
    text: "![a](javascript:alert(1)) ![b](HTTPS://x.com/a.png) ![c](data:image/png;base64,AA) ![d](//cdn/x.png) ![e](file:///tmp/e.png) ![f](FILE:///tmp/f.png)",
  },
  {
    name: "image windows",
    text: "![w](C:\\Users\\me\\.t3\\shot.png) ![u](\\\\server\\share\\x.png)",
  },
  {
    name: "image exclusions",
    text: "`![a](/tmp/in-span.png)`\n\n```\n![b](/tmp/in-fence.png)\n```\n\n    ![c](/tmp/indented.png)\n\n<!-- ![d](/tmp/commented.png) -->\n\n\\![e](/tmp/escaped.png)\n\n![shown](/tmp/shown.png)",
  },
  {
    name: "html img and picture sources",
    text: '<img src="/tmp/html.png" alt="x">\n\n<picture>\n<source media="(prefers-color-scheme: dark)" srcset="/tmp/d.png 2x">\n<source media="(prefers-color-scheme: light)" srcset="/tmp/l.png">\n<img src="/tmp/f.png">\n</picture>',
  },
  {
    name: "html nested picture windows",
    text: '<p align="center">\n  <picture>\n    <source media="(prefers-color-scheme: dark)" srcset="C:\\shots\\dark.png">\n    <img src="./light.png" alt="logo">\n  </picture>\n</p>',
  },
  {
    name: "html img authored data attrs rejected",
    text: '<img src="x.png" data-local-src="/tmp/secret.png" data-dark-src="/tmp/dark.png" data-light-src="/tmp/light.png">',
  },
  {
    name: "html script template style textarea",
    text: '<script>\nconst s = "![x](/tmp/script.png)";\n</script>\n\n<template><img src="/tmp/t.png">hidden</template>\n\n<textarea>\n![x](/tmp/textarea.png)\n</textarea>\n\nvisible',
  },
  {
    name: "html details and inline tags",
    text: '<details><summary>Outer</summary><p>first</p></details>\n\nPress <kbd>Ctrl</kbd>+<kbd>C</kbd>, one<br>two, Use <a> as placeholder and <a href="/tmp/anchor.ts">the anchor</a>.',
  },
  {
    name: "html blocks and p close",
    text: "<?php echo 1; ?>\n\n<![CDATA[\n![c](/tmp/cdata.png)\n]]>\n\nPara <div>block</div> tail",
  },
  {
    name: "html unclosed comment and pre",
    text: "text\n\n<!-- never closed\n\n![x](/tmp/after-comment.png)",
  },
  {
    name: "review comment",
    text: 'Before **review**\n<review_comment sectionId="turn:2" sectionTitle="Turn 2" filePath="hidden.ts" startIndex="3" endIndex="14" rangeLabel="L4">\nKeep **this literal** comment.\n</review_comment>\nAfter review',
  },
  {
    name: "codex citation",
    text: 'See :codex-file-citation{path="/tmp/cited.ts" line_range_start=12} and `:codex-file-citation{path="/tmp/code.ts"}` and [see :codex-file-citation{path="/tmp/x.ts"}](https://a.com).',
  },
  {
    name: "codex artifact valid and invalid",
    text: 'Intro\n::artifact-template{artifact_kind="presentation" display_name="Deck" skill_directory="/skills/deck" skill_name="artifact-template-deck"}\n\n::artifact-template{artifact_kind="nope"}\n\nDone.',
  },
  {
    name: "context chips and fences",
    text: `before[hidden label](t3-context://v1/terminal/terminal_1)after\n\n${fence}\n[x](t3-context://v1/terminal/terminal_1)\n${fence}\n[y](t3-context://v1/terminal/terminal_2)`,
  },
  {
    name: "footnotes",
    text: "A[^a] and B[^b] and A again[^a] and missing[^c].\n\n[^b]: Bee *note*.\n[^a]: Ay note\n    continued.",
  },
  {
    name: "thread and sandbox links",
    text: "[thread](hobotnica-thread://thread/abc) [ed](vscode://file/tmp/a.ts:3) [file](sandbox:/mnt/data/report.csv) [bad](javascript:alert(1))",
  },
  { name: "cjk url", text: "访问https://example.com/路径，然后继续。" },
  {
    name: "long mixed",
    text: `# Summary\n\nI updated **three** files:\n\n1. \`src/a.ts\`: fixed the *parser*\n2. [b.ts](src/b.ts#L10): added tests\n3. /tmp/c.md: notes\n\n> [!TIP]\n> Run \`vp test\` after.\n\n| File | Change |\n| --- | --- |\n| a.ts | +10 |\n\n${fence}diff\n- old\n+ new\n${fence}\n\n![diagram](./docs/diagram.png)\n\nThanks!`,
    cwd: "/workspace/repo",
  },
  { name: "empty and whitespace", text: "   \n\n  " },
];
