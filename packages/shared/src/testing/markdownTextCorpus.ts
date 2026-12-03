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
  { name: "soft break", text: "line one\nline two\nline three" },
  { name: "cr soft break", text: "First\rsecond\r\nthird" },
  { name: "hard breaks", text: "trailing spaces  \nnext\\\nlast" },
  { name: "emphasis", text: "Some *em*, **strong**, ***both*** and _under_ __score__ words." },
  { name: "emphasis edge", text: "snake_case_name and 2*3*4 and **unclosed and *a **b** c*" },
  { name: "intraword underscore", text: "foo_bar_baz __init__.py *a*b" },
  { name: "strikethrough", text: "~~gone~~ and ~single~ and ~~~three~~~" },
  { name: "tilde paths", text: "Install as ~/a/x, then read (~/a/guide.md)." },
  { name: "escapes", text: "\\*not em\\* and \\_x\\_ and \\[x\\] and \\\\ and \\a" },
  {
    name: "entities",
    text: "AT&amp;T &lt;tag&gt; &copy; &#65;&#x42; &nbsp;x &bogus; &quot;q&quot;",
  },
  {
    name: "headings",
    text: "# Title\n\n## Sub *title*\n\n### Third ###\n\nSetext\n===\n\nOther\n---",
  },
  { name: "thematic break", text: "above\n\n---\n\nbelow\n\n***\n\n___" },
  { name: "inline code", text: "Use `npm install` and ``code with ` tick`` and ` spaced `." },
  {
    name: "inline code path",
    text: "See `/tmp/inline-example.ts:42` and `src/main.ts` and `npm run`.",
  },
  {
    name: "fenced code",
    text: `Intro\n\n${fence}ts\nconst x = 1;\n/tmp/file.ts:42\n${fence}\n\nOutro`,
  },
  { name: "fenced tilde", text: "~~~\ncode ~~~ here\n~~~~\nafter" },
  { name: "fence longer closer", text: "````md\n```\ninner\n```\n````\ntext" },
  { name: "unclosed fence", text: "before\n\n```js\nconsole.log(1)\nmore" },
  { name: "indented code", text: "para\n\n    indented code\n    more\n\nafter" },
  { name: "indented after para", text: "para\n    not code" },
  { name: "blockquote", text: "> quoted *text*\n> more\n\nafter" },
  { name: "nested blockquote", text: "> outer\n> > inner\n> back" },
  { name: "lazy blockquote", text: "> quote\nlazy continuation\n\nnew" },
  { name: "alert", text: "> [!NOTE]\n> Useful info here." },
  { name: "alert inline", text: "> [!WARNING] Be careful\n> really" },
  { name: "alert cr", text: "> [!NOTE]\r> hi" },
  { name: "bullet list", text: "- one\n- two\n- three" },
  { name: "loose list", text: "- one\n\n- two\n\n- three" },
  { name: "ordered list", text: "1. first\n2. second\n3. third" },
  { name: "ordered start", text: "3. three\n5. five" },
  { name: "nested list", text: "- a\n  - b\n    - c\n- d" },
  { name: "list with para", text: "1. item\n\n   continued para\n\n2. next" },
  { name: "list with code", text: `- step\n\n  ${fence}sh\n  run it\n  ${fence}\n- done` },
  { name: "task list", text: "- [ ] todo\n- [x] done\n- [X] Done" },
  { name: "list star plus", text: "* star\n+ plus\n- dash" },
  { name: "list interrupt", text: "Text\n- item\n\nText\n2. not list" },
  { name: "list over-indented", text: "-     code-ish item\n- normal" },
  { name: "table", text: "| a | b |\n|---|:-:|\n| 1 | `x|y` |\n| 2 | **bold** |" },
  { name: "table escaped pipe", text: "| a | b |\n| - | - |\n| c \\| d | e |" },
  { name: "table no outer pipes", text: "a | b\n--|--\nc | d\n\nafter" },
  { name: "table after para", text: "para\n| a |\n| - |\n| b |" },
  { name: "link", text: "See [the docs](https://example.com/docs) for more." },
  { name: "link title", text: "[x](https://a.com \"Title\") [y](<b c.md> 't') [z](c.md (paren))" },
  {
    name: "reference link",
    text: "See [docs][ref] and [Ref] and [ref][].\n\n[ref]: https://example.com",
  },
  { name: "reference image", text: "![alt][img]\n\n[img]: ./pic.png" },
  {
    name: "file link label",
    text: "[important description](/tmp/actual.ts). `/tmp/inline-example.ts:42`",
  },
  { name: "file link cwd", text: "[label](src/main.ts#L3C2)", cwd: "/workspace/repo" },
  {
    name: "file link same label",
    text: "[src/main.ts](src/main.ts) and [main.ts](./main.ts:4)",
    cwd: "/workspace/repo",
  },
  {
    name: "file links parens",
    text: "[a](/repo/app/(a)/page.tsx) and [b](/repo/app/(b)/page.tsx)",
    cwd: "/repo",
  },
  {
    name: "file links escaped parens",
    text: "[a](/repo/app/\\(a\\)/page.tsx) and [b](/repo/app/\\(b\\)/page.tsx)",
    cwd: "/repo",
  },
  {
    name: "windows link",
    text: "[a](C:\\repo\\.a\\page.tsx) and [b](C:\\repo\\.b\\page.tsx)",
    cwd: "C:\\repo",
  },
  {
    name: "windows prose path",
    text: "Open C:\\repo\\.config\\a.txt and \\*this\\*",
    cwd: "C:\\repo",
  },
  {
    name: "angle destination",
    text: "[a](</repo/a&b)/page.tsx>) and [b](</repo/c&d)/page.tsx>)",
    cwd: "/repo",
  },
  {
    name: "entity destination",
    text: "[a](/repo/a&amp;b/page.tsx) and [b](/repo/c&amp;d/page.tsx)",
    cwd: "/repo",
  },
  {
    name: "nested image link",
    text: "[![a](https://example.com/a.png)](src/index.ts) [![b](https://example.com/b.png)](lib/index.ts)",
    cwd: "/workspace/repo",
  },
  { name: "link in link", text: "[outer [inner](a.md) text](b.md)" },
  { name: "bracket text", text: "array[0] and [not a link] and [x]: y" },
  {
    name: "autolinks",
    text: "<https://example.com/path> and <mailto:me@example.com> and <me@example.com>",
  },
  { name: "bare urls", text: "Visit https://example.com/a_b_ or www.example.com. Thanks" },
  {
    name: "prose absolute path",
    text: "Edited /tmp/project/src/app.ts and (/home/me/notes.md) today.",
  },
  { name: "prose route", text: "Call /api/users.json then /tmp/x.ts:12" },
  { name: "markdown image", text: "Screenshot:\n\n![shot](/tmp/shot.png)" },
  { name: "image with title", text: '![a](./img/a.png "Title") ![b](<./img/b c.png>)' },
  { name: "image inline caption", text: "**Palette**\n![palette](./palette.png)\nmore text" },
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
    name: "image non-ascii",
    text: "![x](/tmp/ünï code.png) ![y](</tmp/sp ace.png>) ![z](/tmp/a%20b.png)",
  },
  {
    name: "image in code",
    text: "`![a](/tmp/in-span.png)`\n\n```\n![b](/tmp/in-fence.png)\n```\n\n    ![c](/tmp/indented.png)",
  },
  {
    name: "image in html comment",
    text: "<!-- ![a](/tmp/commented.png) -->\n\nafter ![b](/tmp/shown.png)",
  },
  {
    name: "html img",
    text: '<img src="/tmp/html.png" alt="x">\n\n<p><img src=\'/tmp/p.png\'></p>',
  },
  {
    name: "html img themes",
    text: '<img src="/tmp/fallback.png" data-dark-src="/tmp/dark.png" data-light-src="/tmp/light.png">',
  },
  {
    name: "picture sources",
    text: '<picture>\n<source media="(prefers-color-scheme: dark)" srcset="/tmp/d.png 2x">\n<source media="(prefers-color-scheme: light)" srcset="/tmp/l.png">\n<img src="/tmp/f.png">\n</picture>',
  },
  {
    name: "html inline img",
    text: 'Text <img src="/tmp/inline.png"> more and `<img src="/tmp/code.png">`',
  },
  {
    name: "html script",
    text: '<script>\nconst s = "![x](/tmp/script.png)";\n</script>\n\nvisible',
  },
  {
    name: "html details",
    text: "<details><summary>Outer</summary><p>first</p><details><summary>Inner</summary><p>second</p></details></details>",
  },
  {
    name: "html details markdown",
    text: "<details>\n<summary>Click</summary>\n\n**Body** text\n\n</details>\n\nafter",
  },
  {
    name: "html inline tags",
    text: 'Press <kbd>Ctrl</kbd>+<kbd>C</kbd> and <span style="x">styled</span>.',
  },
  { name: "html div block", text: '<div align="center">\n  <b>centered</b>\n</div>\n\ntext' },
  { name: "html br", text: "one<br>two<br/>three" },
  { name: "html style", text: "<style>\n.a { color: red }\n</style>\n\nbody" },
  { name: "bare anchor", text: "Use <a> as placeholder" },
  { name: "html anchor", text: 'See <a href="/tmp/anchor.ts">the anchor</a> here' },
  { name: "html unknown", text: "<custom-tag>inner</custom-tag> and <section>sec</section>" },
  {
    name: "review comment",
    text: 'Before **review**\n<review_comment sectionId="turn:2" sectionTitle="Turn 2" filePath="hidden.ts" startIndex="3" endIndex="14" rangeLabel="L4">\nKeep **this literal** comment.\n</review_comment>\nAfter review',
  },
  {
    name: "codex citation",
    text: 'See :codex-file-citation{path="/tmp/cited.ts" line_range_start=12} for details.',
  },
  { name: "codex citation in code", text: '`:codex-file-citation{path="/tmp/cited.ts"}`' },
  { name: "codex followup", text: 'Try :codex-followup[Run tests]{prompt="run the tests"} next.' },
  {
    name: "codex artifact",
    text: 'Here:\n\n::artifact-template{artifact_kind="document" display_name="My Doc" skill_directory="/skills/doc" skill_name="doc"}\n\nDone.',
  },
  {
    name: "codex artifact valid",
    text: 'Intro\n::artifact-template{artifact_kind="presentation" display_name="Deck" skill_directory="/skills/deck" skill_name="artifact-template-deck"}\n\n`::artifact-template{x}`',
  },
  {
    name: "codex citation in link",
    text: '[see :codex-file-citation{path="/tmp/x.ts"}](https://a.com) and :codex-file-citation[label]{path="/tmp/y.ts" line_range_start=3}',
  },
  { name: "codex artifact invalid", text: '::artifact-template{artifact_kind="nope"}\n\nDone.' },
  { name: "skills", text: "Use $test-t3-app to check and $unknown-skill here." },
  { name: "insight", text: "★ Insight ─────\nVisible body.\n─────" },
  { name: "insight backticked", text: "`★ Insight ─────`\nfirst line\nsecond line\n`─────`" },
  { name: "insight prose", text: "`★ Insight ─────` opens a callout.\nfirst line\nsecond line" },
  {
    name: "insight in fence",
    text: `${fence}text\n★ Insight ─────\nVisible body.\n─────\n${fence}`,
  },
  {
    name: "insight with list",
    text: "Intro\n\n★ Insight ─────\n- point one\n- point two\n─────\n\nOutro",
  },
  { name: "context chip", text: "before[hidden label](t3-context://v1/terminal/terminal_1)after" },
  {
    name: "context fence",
    text: `${fence}\n[x](t3-context://v1/terminal/terminal_1)\n${fence}\n[y](t3-context://v1/terminal/terminal_2)`,
  },
  {
    name: "context in list fence",
    text: `- item\n  ${fence}\n  [x](t3-context://v1/terminal/terminal_1)\n  ${fence}\n[y](t3-context://v1/terminal/terminal_2)`,
  },
  { name: "context in unclosed fence", text: `${fence}\n[x](t3-context://v1/terminal/terminal_1)` },
  { name: "leading whitespace", text: "Plan\n   Step one\n\tDetail" },
  { name: "task continuation", text: "- [ ] task\n    detail" },
  { name: "footnote", text: "Text with note[^1].\n\n[^1]: The note." },
  { name: "math-ish", text: "Inline $x^2$ and $$y$$ math" },
  { name: "cjk url", text: "访问https://example.com/路径，然后继续。" },
  {
    name: "long mixed",
    text: `# Summary\n\nI updated **three** files:\n\n1. \`src/a.ts\`: fixed the *parser*\n2. [b.ts](src/b.ts#L10): added tests\n3. /tmp/c.md: notes\n\n> [!TIP]\n> Run \`vp test\` after.\n\n| File | Change |\n| --- | --- |\n| a.ts | +10 |\n\n${fence}diff\n- old\n+ new\n${fence}\n\n![diagram](./docs/diagram.png)\n\nThanks!`,
    cwd: "/workspace/repo",
  },
  { name: "empty", text: "" },
  { name: "whitespace only", text: "   \n\n  " },
  {
    name: "html block unclosed comment",
    text: "text\n\n<!-- never closed\n\n![x](/tmp/after-comment.png)",
  },
  { name: "html pre unclosed", text: "text\n\n<pre>\n![x](/tmp/in-pre.png)" },
  { name: "nested emphasis link", text: "**[bold link](https://x.com)** and *[em](./a.md)*" },
  { name: "image in link title", text: '[x](./a.md "![t](/tmp/t.png)")' },
  {
    name: "image alt with brackets",
    text: "![a [b] c](/tmp/brackets.png) ![](/tmp/empty-alt.png)",
  },
  { name: "unicode heading", text: "## Ünïcödé · 标题 🚀\n\ntext" },
  { name: "numbered paren", text: "1) one\n2) two" },
  { name: "deep indent code in list", text: "1. item\n\n       code in item\n\n2. next" },
  { name: "blockquote code", text: "> ```\n> quoted code ![q](/tmp/quoted.png)\n> ```\n> after" },
  { name: "blockquote image", text: "> ![q](/tmp/quote-image.png)" },
  { name: "list image", text: "- ![li](/tmp/list-image.png)\n- text" },
  { name: "table image", text: "| img |\n| --- |\n| ![t](/tmp/table-image.png) |" },
  { name: "link definitions only", text: '[a]: /tmp/a.png\n[b]: </tmp/b c.png> "T"' },
  { name: "emphasis around code", text: "**`code`** and _`x`_" },
  { name: "html entity in code", text: "`&amp;` and ```&lt;```" },
  { name: "backslash in code", text: "`C:\\path\\to` and `a\\*b`" },
  { name: "heading closing hashes", text: "# Heading #\n#NotHeading\n####### seven" },
  { name: "setext multi", text: "Line one\nLine two\n---" },
  { name: "mixed line endings", text: "a\r\nb\rc\nd\r\n\r\ne" },
  {
    name: "url emphasis chars",
    text: "See https://a.com/*x* and https://x.com/dimasike_ next and **https://b.com/path**.",
  },
  {
    name: "url boundaries",
    text: "See https://example.com/a_(b)_, http://example.com/name__! and www.example.com/name~_ next (https://example.com/x) and HTTPS://example.com/name_.",
  },
  {
    name: "url trailing entity",
    text: "Go to https://example.com/a&amp; then https://example.com/q?x=1&y=2.",
  },
  { name: "url skill", text: "Use https://example.com/$test-t3-app and $test-t3-app." },
  {
    name: "windows prose escapes",
    text: "Saved to C:\\Users\\me\\.t3\\_build and (C:\\.scratch) and C:/work\\.config.\n\nEscaped C:\\\\Users\\\\me\n\nSee C:\\x and \\*this\\* and Note:\\*that\\*.\n\n`C:\\me\\.t3` and C:\\me\\.t3",
  },
  {
    name: "image label lines",
    text: "**Palette**\n![Palette](/tmp/palette.png)\n**Hero** (dark)\n![Hero](/tmp/hero.png)\n\nBuilt [![CI](/ci.svg)](/ci)\nand wrapped\n\n**Dialog** (native) ![a](/a.png) ![b](/b.png)\n\nHard-wrapped\nprose",
  },
  {
    name: "prose paths",
    text: 'Saved to /tmp/claude-1000/-home-user--t3-worktrees-app-t3-abc123/session/scratchpad/notes.md and /tmp/other.txt.\n\nSee (/tmp/x/notes.md:12).\n\nSee /tmp/report(1).txt. and /tmp/app/[id]/page.tsx.\n\n(see /tmp/claude-1000/...). and /tmp/claude-1000/….\n\nServed at /index.html; GET /api/users.json; see /tmp/x.md:3.\n\n<a title="</a>" href="https://example.com">/tmp/notes.md</a> and **<a href="x">/tmp/a.md</a>**\n\nConfig lives in /Users/me/Library/Application Support/Acme App/settings.json now.\n\n/chat/settings and https://example.com/tmp/x/notes.md',
  },
  {
    name: "thread link",
    text: "[thread](hobotnica-thread://thread/abc) and [ed](vscode://file/tmp/a.ts:3) and [bad](javascript:alert(1)) and [Up](HTTP://x.com)",
  },
  {
    name: "sandbox link",
    text: "[file](sandbox:/mnt/data/report.csv) and [bad](sandbox:relative) and [SB](SANDBOX:/mnt/x.txt)",
  },
  { name: "ordered list gap", text: "1. one\n1. two\n\n3. three\n7. seven" },
  {
    name: "html comment inline image",
    text: "Before <!-- ![x](/tmp/hidden-inline.png) --> after ![y](/tmp/shown-inline.png)",
  },
  {
    name: "html nested picture",
    text: '<p align="center">\n  <picture>\n    <source media="(prefers-color-scheme: dark)" srcset="C:\\shots\\dark.png">\n    <img src="./light.png" alt="logo">\n  </picture>\n</p>',
  },
  {
    name: "html img attributes",
    text: '<img src="javascript:alert(1)" data-dark-src="FILE:///tmp/d.png" data-light-src="t3-context://v1/image/abc"> <img SRC=\'/tmp/upper.png\'> <img src=/tmp/unquoted.png>',
  },
  { name: "html img local src", text: '<img src="x.png" data-local-src="/tmp/secret.png">' },
  {
    name: "image reference case",
    text: "![Logo][LOGO] ![logo]\n\n[logo]: </tmp/logo file.png> 'Logo'",
  },
  {
    name: "image in heading table quote",
    text: "# Title ![h](/tmp/h.png)\n\n> > ![q](/tmp/q.png)\n\n| a |\n|---|\n| ![c](/tmp/c.png) |",
  },
  {
    name: "image escaped",
    text: "\\![not](/tmp/not.png) and !\\[no](/tmp/no.png) and ![yes](/tmp/yes\\).png)",
  },
  {
    name: "image in code span multi",
    text: "`` ![a](/tmp/a.png) `` and `unclosed ![b](/tmp/b.png)",
  },
  {
    name: "image in tilde fence list",
    text: "- item\n\n  ~~~\n  ![a](/tmp/fenced-item.png)\n  ~~~\n- ![b](/tmp/item-b.png)",
  },
  { name: "image after unclosed fence", text: "```\ncode\n\n![a](/tmp/after-unclosed.png)" },
  { name: "image after indented fence", text: "    ```\n![a](/tmp/after-indented.png)" },
  {
    name: "image html block 7",
    text: "<custom>\n![md](/tmp/in-html-block.png)\n</custom>\n\n![out](/tmp/out.png)",
  },
  {
    name: "image textarea",
    text: "<textarea>\n![x](/tmp/textarea.png)\n</textarea>\n\n<style>img{background:url(/tmp/style.png)}</style>",
  },
  {
    name: "image data uri",
    text: "![d](data:image/png;base64,iVBORw0KGgo=) ![b](blob:https://x/y)",
  },
  { name: "image autolink in alt", text: "![see https://x.com/a.png](/tmp/alt-url.png)" },
  {
    name: "image tab indent",
    text: "\t![tab](/tmp/tab-indented.png)\n\n  \t![mixed](/tmp/mixed.png)",
  },
  {
    name: "image list over indent",
    text: "-     ![code](/tmp/over-indented.png)\n-    ![four](/tmp/four.png)",
  },
  {
    name: "image crlf",
    text: "Caption\r\n![crlf](/tmp/crlf.png)\r\n\r\n```\r\n![x](/tmp/crlf-code.png)\r\n```",
  },
  {
    name: "link nested image deep",
    text: "[![a ![b](/tmp/inner.png)](/tmp/outer.png)](https://x.com)",
  },
  {
    name: "html entity src",
    text: '<img src="/tmp/a&amp;b.png"> ![e](/tmp/c&amp;d.png) ![f](/tmp/%E2%9C%93.png)',
  },
  {
    name: "codex citation variants",
    text: ':codex-file-citation{path="C:\\Users\\test\\[draft]\\report.md" line_range_start="7"} :codex-file-citation{path="/tmp/a&amp;copy;.txt"} \\:codex-file-citation{path="/tmp/esc.ts"} :codex-file-citation-extra{path="x"} :codex-followup[ ]{prompt="p"} :codex-followup[Review **document**]{prompt="Review it."} Meeting at 10:30',
  },
  {
    name: "directive fence",
    text: ":::note\ncontent\n:::\n\n::artifact-template{bad\n\n::artifact-template",
  },
  {
    name: "emphasis rule of three",
    text: "*foo**bar**baz* and **foo*bar*baz** and *foo**bar* and ***a** b*",
  },
  { name: "emphasis punctuation", text: '*(*foo*)* and _(_bar_)_ and **"quoted"** and *$*x' },
  { name: "strikethrough mixed", text: "~~a ~b~ c~~ and ~~~x~~~ and a~b~c and ~~ spaced ~~" },
  {
    name: "lists mixed",
    text: "- a\n- b\n\n\n- c\n1. one\n2. two\n* star\n\n  para in star\n\n    code in star",
  },
  {
    name: "blockquote list lazy",
    text: "> - item\ncontinued lazily\n> - next\n\n>     quoted code\n> not code",
  },
  {
    name: "heading variants",
    text: "#\n\n## \n\n### ### \n\n#5 bolt\n\n  ## indented ##\n\nFoo *bar*\n=========\n\nFoo\n    ---",
  },
  {
    name: "html blocks various",
    text: "<?php echo 1; ?>\n\n<!DOCTYPE html>\n\n<![CDATA[\n![c](/tmp/cdata.png)\n]]>\n\n<div>\n*not em*\n\n*em*\n</div>",
  },
  {
    name: "html inline in heading",
    text: "# Title <small>v2</small>\n\nText <b>bold\n\nnext</b> para",
  },
  { name: "html p close", text: "Para <div>block</div> tail\n\nnext" },
  { name: "html li close", text: "<ul><li>one<li>two</ul>" },
  {
    name: "table edge",
    text: "| a | b |\n|---|---|\n| only one |\n| 1 | 2 | 3 |\n|\n\n|x|\n|-|\n|`a|b`|",
  },
  { name: "table in list", text: "- | h |\n  | - |\n  | c |" },
  {
    name: "footnote multi",
    text: "A[^a] and B[^b] and A again[^a] and missing[^c].\n\n[^b]: Bee *note*.\n[^a]: Ay note\n    continued.",
  },
  {
    name: "reference definitions edge",
    text: "[foo]: /url \"title\"\n\n[foo]\n\n[bar]: /bar\n'not a title' junk\n\n[bar] [Foo] [FOO][] [ foo ][]",
  },
  { name: "entity edge", text: "&nbsp;&amp;&#0;&#x110000;&#9;&unknown; &AMP; &frac12; &hellip;" },
  {
    name: "autolink edge",
    text: "<http://a.com/b c> <https://a.com/<x>> <MAILTO:X@Y.Z> <a@b> <ftp://x.y/z>",
  },
  {
    name: "leading whitespace list",
    text: "1. step\n     indented more\n   aligned\n\n> quote\n>    spaced quote",
  },
  { name: "user tabs", text: "\tTabbed start\n  \tmixed\n\n    code block for user?" },
  {
    name: "insight variants",
    text: "  ★ Insight ─────\n  - in insight\n  ─────\n\n> ★ Insight ─────\n> quoted\n> ─────\n\n★ Insight ───\nunclosed insight body",
  },
  {
    name: "codex followup in code",
    text: '`:codex-followup[x]{prompt="y"}` and ```\n:codex-followup[z]{prompt="w"}\n```',
  },
];
