import { assert, describe, it } from "@effect/vitest";

import { diffFileSection, parseDiffFilePaths } from "./diffFileRevisions.ts";

function patchOf(...lines: ReadonlyArray<string>): string {
  return `${lines.join("\n")}\n`;
}

describe("parseDiffFilePaths", () => {
  it("reads both paths of a changed file", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        "diff --git a/src/a.ts b/src/a.ts",
        "index 7f2aa0ab6..b4a2a7c9a 100644",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1 +1 @@",
        "-a",
        "+b",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "src/a.ts", newPath: "src/a.ts" }]);
  });

  it("names a deletion by its old path", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        "diff --git a/gone.ts b/gone.ts",
        "deleted file mode 100644",
        "index 1111111..0000000",
        "--- a/gone.ts",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-x",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "gone.ts", newPath: null }]);
  });

  it("reads both paths of a modified rename", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        "diff --git a/old.ts b/new.ts",
        "similarity index 90%",
        "rename from old.ts",
        "rename to new.ts",
        "index 2222222..3333333 100644",
        "--- a/old.ts",
        "+++ b/new.ts",
        "@@ -1 +1 @@",
        "-a",
        "+b",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "old.ts", newPath: "new.ts" }]);
  });

  it("reads both paths of a rename without file headers", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        "diff --git a/old.ts b/new.ts",
        "similarity index 100%",
        "rename from old.ts",
        "rename to new.ts",
        "index 2222222..2222222 100644",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "old.ts", newPath: "new.ts" }]);
  });

  it("keeps a leading U+FEFF in a quoted rename's path", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        'diff --git a/old.txt "b/\\357\\273\\277note.txt"',
        "similarity index 100%",
        "rename from old.txt",
        'rename to "\\357\\273\\277note.txt"',
        "index 2222222..2222222 100644",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "old.txt", newPath: "\uFEFFnote.txt" }]);
  });

  it("reads paths even when an entry has no index line", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        "diff --git a/package.json b/package.json",
        "index 7f2aa0ab6..b4a2a7c9a 100644",
        "--- a/package.json",
        "+++ b/package.json",
        "@@ -1 +1 @@",
        '-  "x": "1"',
        '+  "x": "2"',
        "diff --git a/yarn.lock b/yarn.lock",
        'File excluded by pattern "yarn.lock"',
      ),
    );

    assert.deepStrictEqual(paths, [
      { oldPath: "package.json", newPath: "package.json" },
      { oldPath: "yarn.lock", newPath: "yarn.lock" },
    ]);
  });

  it("stops reading headers at the first hunk, so content cannot pose as one", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        "diff --git a/notes.md b/notes.md",
        "index aaaaaaa..bbbbbbb 100644",
        "--- a/notes.md",
        "+++ b/notes.md",
        "@@ -1,2 +1,2 @@",
        "--- a/decoy.ts",
        "+++ b/decoy.ts",
        "+index ccccccc..ddddddd 100644",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "notes.md", newPath: "notes.md" }]);
  });

  it("splits a header whose paths contain the separator, by the sides agreeing", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        "diff --git a/one b/two.ts b/one b/two.ts",
        "index eeeeeee..fffffff 100644",
        "@@ -1 +1 @@",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "one b/two.ts", newPath: "one b/two.ts" }]);
  });

  it("reads a name git had to quote, here one holding a tab", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        'diff --git "a/we\\tird.ts" "b/we\\tird.ts"',
        "index 4444444..5555555 100644",
        '--- "a/we\\tird.ts"',
        '+++ "b/we\\tird.ts"',
        "@@ -1 +1 @@",
        "-a",
        "+b",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "we\tird.ts", newPath: "we\tird.ts" }]);
  });

  it("rejoins the octal bytes git writes for a name outside ASCII", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        'diff --git "a/caf\\303\\251/r\\303\\251sum\\303\\251.ts" "b/caf\\303\\251/r\\303\\251sum\\303\\251.ts"',
        "index 6666666..7777777 100644",
        "@@ -1 +1 @@",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "café/résumé.ts", newPath: "café/résumé.ts" }]);
  });

  it("splits a rename header where git quoted only the side that needed it", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        'diff --git a/old.ts "b/new\\tname.ts"',
        "similarity index 90%",
        "rename from old.ts",
        'rename to "new\\tname.ts"',
        "index 8888888..9999999 100644",
        "--- a/old.ts",
        '+++ "b/new\\tname.ts"',
        "@@ -1 +1 @@",
        "-a",
        "+b",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "old.ts", newPath: "new\tname.ts" }]);
  });

  it("keeps a character from outside the basic plane that git left unescaped", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        'diff --git "a/we\\tird-\u{1f680}.ts" "b/we\\tird-\u{1f680}.ts"',
        "index aaaaaaa..bbbbbbb 100644",
        "@@ -1 +1 @@",
      ),
    );

    assert.deepStrictEqual(paths, [
      { oldPath: "we\tird-\u{1f680}.ts", newPath: "we\tird-\u{1f680}.ts" },
    ]);
  });

  it("drops the tab git ends a name holding a space with", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        "diff --git a/with space.txt b/with space.txt",
        "index 1111111..6178079 100644",
        "--- a/with space.txt\t",
        "+++ b/with space.txt\t",
        "@@ -1 +1 @@",
        "-a",
        "+b",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "with space.txt", newPath: "with space.txt" }]);
  });

  it("drops the timestamp other producers of the format write past that tab", () => {
    const paths = parseDiffFilePaths(
      patchOf(
        "diff --git a/stamped.ts b/stamped.ts",
        "index 4444444..5555555 100644",
        "--- a/stamped.ts\t2024-01-01 00:00:00.000000000 +0000",
        "+++ b/stamped.ts\t2024-01-02 00:00:00.000000000 +0000",
        "@@ -1 +1 @@",
        "-a",
        "+b",
      ),
    );

    assert.deepStrictEqual(paths, [{ oldPath: "stamped.ts", newPath: "stamped.ts" }]);
  });

  it("names both sides of each file, with no side for an added or deleted one", () => {
    const paths = parseDiffFilePaths(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1 +1 @@",
        "--- a/not/a/header.ts",
        "diff --git a/added.md b/added.md",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/added.md",
        "diff --git a/gone.md b/gone.md",
        "deleted file mode 100644",
        "--- a/gone.md",
        "+++ /dev/null",
        'diff --git "a/tab\\tname" b/moved.ts',
        'rename from "tab\\tname"',
        "rename to moved.ts",
        "",
      ].join("\n"),
    );

    assert.deepStrictEqual(paths, [
      { oldPath: "src/a.ts", newPath: "src/a.ts" },
      { oldPath: null, newPath: "added.md" },
      { oldPath: "gone.md", newPath: null },
      { oldPath: "tab\tname", newPath: "moved.ts" },
    ]);
  });
});

describe("diffFileSection", () => {
  it("picks a file by where it ends up, so a swapped rename is not read as its partner", () => {
    const aToB = patchOf("diff --git a/a.ts b/b.ts", "rename from a.ts", "rename to b.ts");
    const bToA = patchOf("diff --git a/b.ts b/a.ts", "rename from b.ts", "rename to a.ts");
    const gone = patchOf(
      "diff --git a/gone.ts b/gone.ts",
      "deleted file mode 100644",
      "--- a/gone.ts",
      "+++ /dev/null",
    );
    const patch = `${aToB}${bToA}${gone}`;
    assert.strictEqual(diffFileSection(patch, "a.ts"), bToA);
    assert.strictEqual(diffFileSection(patch, "gone.ts"), gone);
  });
});
