import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeRecentSet } from "./ClaudeAdapterV2.session.ts";
import { isSafeClaudeFileId, readClaudeFileTail } from "./claudeTranscriptFiles.ts";

const TEXT = "first line\nsecond line\nthird line\n";

/** Reads at most `chunk` bytes at a time, and nothing past `available`. */
const shortReads = (fileSystem: FileSystem.FileSystem, chunk: number, available = Infinity) => {
  let served = 0;
  return FileSystem.FileSystem.of({
    ...fileSystem,
    open: (path, options) =>
      fileSystem.open(path, options).pipe(
        Effect.map((handle): FileSystem.File => ({
          ...handle,
          stat: handle.stat,
          seek: (offset, from) => handle.seek(offset, from),
          read: (buffer: Uint8Array) =>
            handle.read(buffer.subarray(0, Math.min(chunk, available - served))).pipe(
              Effect.tap((read) =>
                Effect.sync(() => {
                  served += Number(read);
                }),
              ),
            ),
        })),
      ),
  });
};

describe("readClaudeFileTail", () => {
  const writeFile = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-file-tail-" });
    const file = (yield* Path.Path).join(directory, "session.jsonl");
    yield* fileSystem.writeFileString(file, TEXT);
    return { fileSystem, file };
  });

  it.effect.each([
    { name: "the whole file", maxBytes: 1_024, text: TEXT, wholeFile: true },
    {
      name: "a window that opens inside a line",
      maxBytes: 15,
      text: "third line\n",
      wholeFile: false,
    },
    {
      name: "a window that opens on a line",
      maxBytes: 23,
      text: "second line\nthird line\n",
      wholeFile: false,
    },
  ])("reads $name in full from short reads", ({ maxBytes, text, wholeFile }) =>
    Effect.gen(function* () {
      const { fileSystem, file } = yield* writeFile;
      const tail = yield* readClaudeFileTail(file, maxBytes).pipe(
        Effect.provideService(FileSystem.FileSystem, shortReads(fileSystem, 4)),
      );
      assert.deepEqual(tail, { text, wholeFile });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not call a file that shrank while it was read whole", () =>
    Effect.gen(function* () {
      const { fileSystem, file } = yield* writeFile;
      const tail = yield* readClaudeFileTail(file, 1_024).pipe(
        Effect.provideService(FileSystem.FileSystem, shortReads(fileSystem, 4, 11)),
      );
      assert.deepEqual(tail, { text: "first line\n", wholeFile: false });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("isSafeClaudeFileId", () => {
  it.each(["bk6xreeye", "0c91bb28-9e89-4889-bd22-3de9880233d3"])("accepts %s", (id) => {
    assert.isTrue(isSafeClaudeFileId(id));
  });

  it.each(["", "..", "../other", "a/b", "a\\b", "a\0b", "a".repeat(129)])("rejects %j", (id) => {
    assert.isFalse(isSafeClaudeFileId(id));
  });
});

describe("makeRecentSet", () => {
  it("forgets its oldest entries past the limit", () => {
    const recent = makeRecentSet<string>(2);
    for (const entry of ["a", "b", "b", "c"]) recent.add(entry);
    assert.deepEqual(["a", "b", "c"].map(recent.has), [false, true, true]);
    recent.delete("c");
    assert.isFalse(recent.has("c"));
  });
});
