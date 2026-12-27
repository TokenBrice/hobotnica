import { assert, describe, it } from "@effect/vitest";
import {
  acpToolCallDiffPatch,
  acpToolCallSnippetEdit,
  withoutStandingProxyGrant,
} from "./acpToolProjection.ts";

describe("withoutStandingProxyGrant", () => {
  it("drops allow_always from tool_call requests that can be approved once", () => {
    const always = { optionId: "always", name: "Always", kind: "allow_always" } as const;
    const once = { optionId: "once", name: "Once", kind: "allow_once" } as const;
    const kinds = (title: string, options: ReadonlyArray<typeof always | typeof once>) =>
      withoutStandingProxyGrant({
        sessionId: "session",
        toolCall: { toolCallId: "call", title },
        options: [...options],
      }).options.map(({ kind }) => kind);
    assert.deepEqual(kinds("mcp__hobotnica__tool_call", [always, once]), ["allow_once"]);
    assert.deepEqual(kinds("mcp__hobotnica__tool_call", [always]), ["allow_always"]);
    assert.deepEqual(kinds("mcp__hobotnica__ci_logs", [always, once]), [
      "allow_always",
      "allow_once",
    ]);
  });
});

describe("acpToolCallDiffPatch", () => {
  it("keeps an unplaced snippet as recorded text instead of numbering it from line 1", () => {
    const content = [
      {
        type: "diff",
        path: "/repo/a.ts",
        oldText: "const target = 10;",
        newText: "const target = 100;",
        patch: { format: "snippet", text: "@@ -1,1 +1,1 @@ snippet, line unknown\n" },
      },
    ];
    assert.isUndefined(acpToolCallDiffPatch(content));
    // An omitted preview is not re-diffed from the bare snippets either.
    assert.isUndefined(acpToolCallDiffPatch([{ ...content[0], patch: { format: "omitted" } }]));
    // A status block beside the snippet must not hide it.
    for (const blocks of [
      content,
      [{ type: "content", content: { type: "text", text: "Edited." } }, ...content],
    ]) {
      assert.isUndefined(acpToolCallDiffPatch(blocks));
      assert.deepEqual(acpToolCallSnippetEdit(blocks), {
        oldStr: "const target = 10;",
        newStr: "const target = 100;",
      });
    }
    // Beside another diff, the snippet is neither a patch nor a placed edit.
    const twoDiffs = [
      ...content,
      {
        type: "diff",
        path: "/repo/b.ts",
        oldText: "b\n",
        newText: "B\n",
        patch: { text: "@@ -1 +1 @@\n-b\n+B\n" },
      },
    ];
    assert.isUndefined(acpToolCallDiffPatch(twoDiffs));
    assert.isUndefined(acpToolCallSnippetEdit(twoDiffs));
  });

  it("builds per-file patches from ACP hunks and recorded old/new text", () => {
    for (const operation of ["add", "delete"]) {
      const text = operation === "add" ? "@@ -0,0 +1 @@\n+content\n" : "@@ -1 +0,0 @@\n-content\n";
      assert.equal(
        acpToolCallDiffPatch([
          {
            type: "diff",
            changes: [{ operation, path: "/repo/a.ts" }],
            patch: { format: "git_patch", text },
          },
        ]),
        [
          'diff --git "a//repo/a.ts" "b//repo/a.ts"',
          operation === "add" ? "--- /dev/null" : '--- "a//repo/a.ts"',
          operation === "delete" ? "+++ /dev/null" : '+++ "b//repo/a.ts"',
          text,
        ].join("\n"),
      );
    }
    assert.equal(
      acpToolCallDiffPatch([
        { type: "diff", path: "/repo/new.txt", oldText: null, newText: "hello\n" },
        { type: "diff", path: "/repo/a.ts", oldText: "a\nb\nc\n", newText: "a\nB\nc\n" },
        { type: "diff", path: "/repo/same.ts", oldText: "x\n", newText: "x\n" },
      ]),
      [
        "--- /dev/null",
        "+++ /repo/new.txt",
        "@@ -0,0 +1,1 @@",
        "+hello",
        "",
        "--- /repo/a.ts",
        "+++ /repo/a.ts",
        "@@ -1,3 +1,3 @@",
        " a",
        "-b",
        "+B",
        " c",
        "",
      ].join("\n"),
    );
    assert.equal(
      acpToolCallDiffPatch([
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/repo/a.ts" }],
          patch: {
            format: "git_patch",
            text: "diff --git a/repo/a.ts b/repo/a.ts\n@@ -1 +1 @@\n-a\n+A\n",
          },
        },
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/repo/b.ts" }],
          patch: {
            format: "git_patch",
            text: "diff --git a/repo/b.ts b/repo/b.ts\n@@ -1 +1 @@\n-b\n+B\n",
          },
        },
        { type: "diff", path: "/repo/c.ts", oldText: "c\n", newText: "C\n" },
      ]),
      [
        "diff --git a/repo/a.ts b/repo/a.ts",
        "@@ -1 +1 @@",
        "-a",
        "+A",
        "",
        "diff --git a/repo/b.ts b/repo/b.ts",
        "@@ -1 +1 @@",
        "-b",
        "+B",
        "",
        'diff --git "a//repo/c.ts" "b//repo/c.ts"',
        "--- /repo/c.ts",
        "+++ /repo/c.ts",
        "@@ -1,1 +1,1 @@",
        "-c",
        "+C",
        "",
      ].join("\n"),
    );
    assert.equal(
      acpToolCallDiffPatch([
        { type: "diff", path: "/repo/new.txt", oldText: null, newText: "hello\n" },
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/repo/a.ts" }],
          patch: { format: "git_patch", text: "@@ -1 +1 @@\n-a\n+A\n" },
        },
      ]),
      [
        'diff --git "a//repo/new.txt" "b//repo/new.txt"',
        "--- /dev/null",
        "+++ /repo/new.txt",
        "@@ -0,0 +1,1 @@",
        "+hello",
        "",
        'diff --git "a//repo/a.ts" "b//repo/a.ts"',
        '--- "a//repo/a.ts"',
        '+++ "b//repo/a.ts"',
        "@@ -1 +1 @@",
        "-a",
        "+A",
        "",
      ].join("\n"),
    );
  });
});
