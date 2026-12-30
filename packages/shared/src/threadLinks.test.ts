import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@hobotnica/contracts";

import {
  formatThreadLink,
  hostedThreadLink,
  parseThreadLinkHref,
  threadLinkCandidates,
  threadLinkRefs,
} from "./threadLinks.ts";

const ref = (environmentId: string, threadId = "chat-1") => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});
const v1 = (threadId: string) => ({ environmentId: null, threadId: ThreadId.make(threadId) });
const local = EnvironmentId.make("local");
describe("thread link destinations", () => {
  it("names a v1 link's thread in the message's environment, as written and then decoded", () => {
    expect(threadLinkCandidates(v1("provider%3A1"), local)).toEqual([
      ref("local", "provider%3A1"),
      ref("local", "provider:1"),
    ]);
  });

  it("opens a v2 link only in its own environment", () => {
    const there = ref("there", "a%3A1");
    expect(threadLinkCandidates(there, local)).toEqual([there, ref("there", "a:1")]);
  });
});

describe("thread links", () => {
  it("takes the ids verbatim, percent escapes included", () => {
    expect(parseThreadLinkHref("hobotnica-thread://v1/mcp:1234")).toEqual(v1("mcp:1234"));
    expect(parseThreadLinkHref("hobotnica-thread://v1/thread:delegated-task:mcp%3A1")).toEqual(
      v1("thread:delegated-task:mcp%3A1"),
    );
    expect(parseThreadLinkHref("hobotnica-thread://v2/env-1/thread:a/b%3A1")).toEqual(
      ref("env-1", "thread:a/b%3A1"),
    );
  });

  it("rejects other links and an empty id", () => {
    expect(parseThreadLinkHref("https://t3.codes")).toBeNull();
    expect(parseThreadLinkHref("hobotnica-thread://v1/")).toBeNull();
    expect(parseThreadLinkHref("hobotnica-thread://v1/ ")).toBeNull();
    expect(parseThreadLinkHref("hobotnica-thread://v2/env-1")).toBeNull();
    expect(parseThreadLinkHref("hobotnica-thread://v2/env-1/")).toBeNull();
    expect(parseThreadLinkHref("hobotnica-thread://v2//chat-1")).toBeNull();
  });

  it("reads angle-bracketed destinations", () => {
    expect(threadLinkRefs("[a](<hobotnica-thread://v2/there/t2>)", local)).toEqual([
      ref("there", "t2"),
    ]);
    for (const threadId of ["mcp:launch:qa(1)", "mcp:launch:qa)"]) {
      const thread = ref("there", threadId);
      const link = formatThreadLink(thread, "Original");
      expect(link).toBe(`[Original](<hobotnica-thread://v2/there/${threadId}>)`);
      expect(threadLinkRefs(link, local)).toEqual([thread]);
    }
  });

  it("leaves links inside code spans and fences as written", () => {
    const markdown = [
      "Live [old](hobotnica-thread://v1/t1), literal `[old](hobotnica-thread://v1/in-code)`.",
      "```md",
      "<hobotnica-thread://v2/local/in-fence>",
      "```",
      "After <hobotnica-thread://v2/other/t2>",
    ].join("\n");
    expect(threadLinkRefs(markdown, local)).toEqual([ref("local", "t1"), ref("other", "t2")]);
    const indented = [
      "    <hobotnica-thread://v2/local/in-indented>",
      "    [x](hobotnica-thread://v1/in-indented-2)",
      "",
      "Live <hobotnica-thread://v2/other/t3>",
    ].join("\n");
    expect(threadLinkRefs(indented, local)).toEqual([ref("other", "t3")]);
    const nested = [
      "> > ```md",
      ">> <hobotnica-thread://v2/local/in-fence>",
      ">>```",
      "> > <hobotnica-thread://v2/local/t1>",
    ];
    expect(threadLinkRefs(nested.join("\n"), local)).toEqual([ref("local", "t1")]);
    expect(threadLinkRefs("[Label\u2028> > example](hobotnica-thread://v1/t1)", local)).toEqual([
      ref("local", "t1"),
    ]);
    for (const escaped of [
      "\\``<hobotnica-thread://v2/env-1/t1>`",
      "\\```<hobotnica-thread://v2/env-1/t1>``",
    ]) {
      expect(threadLinkRefs(escaped, local)).toEqual([]);
    }
  });

  it("ends code where CommonMark does, so a link after it stays live", () => {
    const after = "See <hobotnica-thread://v2/env-1/t1>";
    const hidden = "<hobotnica-thread://v2/local/in-code>";
    for (const markdown of [
      ["```ts", 'const fence = "```";', hidden, "```", after],
      ["> ```ts", '> const fence = "```";', `> ${hidden}`, "> ```", `> ${after}`],
      ["> ```", ` > ${hidden}`, "> ```", after],
      ["- ```bash", "  echo hi", "  ```", "", after],
      ["- > ```md", `  > ${hidden}`, "  > ```", "", after],
      [">> ```md", `> > ${hidden}`, ">> ```", `> ${after}`],
      ["> > ~~~", `>> ${hidden}`, ">> ~~~", after],
      ["1. Run:", "", "    ```bash", '    echo "```"', `    ${hidden}`, "    ```", "", after],
      ["````md", "```", hidden, "````", after],
      ["Use ~~~ to mark it.", after],
      ["```" + hidden + "``` then", after],
      ["Use ```example", hidden, "end``` then", after],
      ["Stray ` tick", "", after, "and `code`"],
      ["Stray ` tick", `# ${after}`, "and `code`"],
      ["Stray ` tick", `- ${after}`, "and `code`"],
      ["Stray ` tick", `> ${after} and \`code\``],
      ["> Stray ` tick", `> > ${after} and \`code\``],
      ["- Stray ` tick", `  > ${after} and \`code\``],
      ["> Use `example", `> ${hidden} end\``, `> ${after}`],
      ["> > Use `example", `> > ${hidden} end\``, `> > ${after}`],
      ["> Use `example", `${hidden} end\``, after],
      ["Use `example", `    > ${hidden} end\``, after],
      ["> Use `example", `>     > ${hidden} end\``, `> ${after}`],
      ["> Intro", "Use `example", `> ${hidden} end\``, `> ${after}`],
      ["> > Intro", "> Use `example", `> > ${hidden} end\``, `> > ${after}`],
      ["1. Stray ` tick", `    > ${after} and \`code\``],
      ["1. Intro", "", "    Stray ` tick", `    > ${after} and \`code\``],
      ["- Intro", "", "Use `example", `    > ${hidden} end\``, after],
      ...["- - -", "* \t* *", "___", "===", "-"].flatMap((boundary) => [
        ["Stray ` tick", boundary, `${after} and \`code\``],
        ["> Stray ` tick", `> ${boundary}`, `> ${after} and \`code\``],
      ]),
      ["Stray ` tick\r", "  ---\r", `${after} and \`code\``],
      ["> Stray ` tick", "---", `${after} and \`code\``],
      ["Use `example", "```" + hidden + "`", after],
      ["\\\\``" + after + "`"],
    ]) {
      const joined = markdown.join("\n");
      expect(threadLinkRefs(joined, local)).toEqual([ref("env-1", "t1")]);
    }
  });

  it("keeps multiline code literal when a line only resembles a block boundary", () => {
    for (const markdown of [
      ...["--- text", "== =", "-_*", "    ==="].map((line) => ["Use `example", line]),
      ["> Use `example", ">     ---"],
      ["> Use `example", "==="],
    ]) {
      const source = [...markdown, "<hobotnica-thread://v2/local/t1> end`"].join("\n");
      expect(threadLinkRefs(source, local)).toEqual([]);
    }
  });

  it("lists the threads a message's links can name, outside code", () => {
    expect(
      threadLinkRefs(
        "<hobotnica-thread://v2/there/t1> [a](hobotnica-thread://v1/t%3A2) `<hobotnica-thread://v2/code/t3>`",
        local,
      ),
    ).toEqual([ref("there", "t1"), ref("local", "t%3A2"), ref("local", "t:2")]);
  });

  it("lists a message's thread links on runtimes whose matchAll omits named groups, such as Hermes", () => {
    const matchAll = String.prototype.matchAll;
    using _hermes = vi.spyOn(String.prototype, "matchAll").mockImplementation(function (
      this: string,
      regexp: RegExp,
    ) {
      return matchAll.call(this, regexp).map((match) => {
        delete match.groups;
        return match;
      });
    });
    expect(
      threadLinkRefs("<hobotnica-thread://v2/local/t1> [a](hobotnica-thread://v2/there/t2)", local),
    ).toEqual([ref("local", "t1"), ref("there", "t2")]);
  });

  it("writes a titleless autolink that opens that exact thread", () => {
    const link = formatThreadLink(ref("env-1", "thread:delegated-task:mcp%3A1"));
    expect(link).toBe("<hobotnica-thread://v2/env-1/thread:delegated-task:mcp%3A1>");
    expect(parseThreadLinkHref(link.slice(1, -1))).toEqual(
      ref("env-1", "thread:delegated-task:mcp%3A1"),
    );
  });

  it("formats a label that would otherwise break the Markdown link", () => {
    expect(formatThreadLink(ref("e", "t1"), "Fix [ci] \\ build")).toBe(
      "[Fix ci build](hobotnica-thread://v2/e/t1)",
    );
    expect(formatThreadLink(ref("e", "t1"), " ] ")).toBe("<hobotnica-thread://v2/e/t1>");
  });
});

describe("hosted thread links", () => {
  it("escapes every id character a sentence or path could claim, and reads it back", () => {
    const thread = ref("env.1", "thread:delegated/mcp%3A1.");
    const link = hostedThreadLink(thread);
    expect(link).toBe(
      "https://app.hobotnica.local/threads/env%2E1/thread%3Adelegated%2Fmcp%253A1%2E",
    );
    expect(parseThreadLinkHref(link)).toEqual(thread);
    expect(hostedThreadLink(thread, "https://preview.t3.codes/")).toMatch(
      /^https:\/\/preview\.t3\.codes\/threads\//,
    );
  });

  it("reads only a bare thread path on the hosted app", () => {
    expect(parseThreadLinkHref("https://app.hobotnica.local/threads/env-1/thread-1")).toEqual(
      ref("env-1", "thread-1"),
    );
    expect(
      parseThreadLinkHref("https://app.hobotnica.local/threads/env-1/thread-1?prompt=go"),
    ).toBeNull();
    expect(
      parseThreadLinkHref("https://app.hobotnica.local/threads/env-1/thread-1/extra"),
    ).toBeNull();
    expect(parseThreadLinkHref("https://app.hobotnica.local/threads/env-1")).toBeNull();
    expect(parseThreadLinkHref("https://app.hobotnica.local/env-1/thread-1")).toBeNull();
    expect(parseThreadLinkHref("https://evil.test/threads/env-1/thread-1")).toBeNull();
  });

  it("reads hosted links in every Markdown form outside code", () => {
    const base = "https://app.hobotnica.local/threads/there";
    const markdown = [
      `See ${base}/t1.`,
      `[old](${base}/t2)`,
      `<${base}/t3>`,
      `\`${base}/literal\``,
      `${base}/with-query?prompt=go`,
    ].join("\n");
    expect(threadLinkRefs(markdown, local)).toEqual([
      ref("there", "t1"),
      ref("there", "t2"),
      ref("there", "t3"),
    ]);
    expect(threadLinkRefs(`Open ${base}/t%3A1`, local)).toEqual([ref("there", "t:1")]);
  });

  it("leaves a hosted link that is part of another link as written", () => {
    const hosted = "https://app.hobotnica.local/threads/there/t1";
    for (const text of [
      `https://example.com/?next=${hosted}`,
      `[Example](https://example.com/?next=${hosted})`,
      `[ ${hosted} ](https://example.com)`,
      `[${hosted}](<https://example.com/a b> "Title")`,
      "\\[old](hobotnica-thread://v2/there/t1) \\<hobotnica-thread://v2/there/t1>",
    ]) {
      expect(threadLinkRefs(text, local), text).toEqual([]);
    }
    for (const text of [
      `[a](https://example.com/x_(y)) ${hosted}`,
      `(${hosted}) **${hosted}**`,
      `[[[ [old](${hosted})`,
      `\\\\[old](${hosted})`,
      `\\\\\\\\[old](${hosted})`,
      `\\[old](${hosted})`,
      `\\[ ${hosted} ](https://example.com)`,
    ]) {
      expect(threadLinkRefs(text, local), text).toEqual([ref("there", "t1")]);
    }
  });
});
