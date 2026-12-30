import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { buildAcpAgentBundles } from "./globalSetupAcpAgents.ts";

vi.mock("node:fs/promises", { spy: true });

const LONG_UNUSED = DateTime.toDateUtc(DateTime.makeUnsafe("2020-01-01T00:00:00Z"));

const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "acp-bundle-cache-" });
  const cacheRoot = path.join(root, "cache");
  const source = path.join(root, "agent.ts");
  yield* fs.writeFileString(source, "v1");
  const compiled: Array<string> = [];
  /** Stands in for Vite: each bundle holds the source text it was compiled from. */
  const build = (duringCompile: () => Promise<void> = () => Promise.resolve()) =>
    Effect.promise(() =>
      buildAcpAgentBundles(cacheRoot, async (directory, onInput) => {
        await onInput(source);
        const text = await NodeFSP.readFile(source, "utf8");
        compiled.push(text);
        await NodeFSP.writeFile(path.join(directory, "mock.mjs"), text);
        await NodeFSP.writeFile(path.join(directory, "replay.mjs"), text);
        await duringCompile();
      }),
    );
  return { fs, path, cacheRoot, source, compiled, build };
});

describe("ACP agent bundle cache", () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it.effect("tracks the tsconfig chain of every bundled workspace", () =>
    Effect.gen(function* () {
      const { fs, path, build } = yield* makeFixture;
      const { directory } = yield* build();
      const inputs = Object.keys(
        JSON.parse(yield* fs.readFileString(path.join(directory, "inputs.json"))),
      );
      for (const file of [
        "/tsconfig.base.json",
        "/tsconfig.effect.json",
        "/apps/server/tsconfig.json",
        "/packages/effect-acp/tsconfig.json",
        "/packages/shared/tsconfig.json",
      ]) {
        assert.isTrue(
          inputs.some((input) => input.endsWith(file)),
          file,
        );
      }
      assert.isFalse(yield* fs.exists(path.join(directory, "inputs.json.tmp")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("discards a build whose source changed while it compiled", () =>
    Effect.gen(function* () {
      const { fs, cacheRoot, source, compiled, build } = yield* makeFixture;
      const bundles = yield* build(() => NodeFSP.writeFile(source, "v2"));
      assert.deepEqual(compiled, ["v1", "v2"]);
      assert.equal(yield* fs.readFileString(bundles.mock), "v2");
      assert.lengthOf(yield* fs.readDirectory(cacheRoot), 1);

      let edit = 2;
      yield* fs.writeFileString(source, "edited again");
      const exit = yield* Effect.exit(build(() => NodeFSP.writeFile(source, `v${++edit}`)));
      assert.isTrue(Exit.isFailure(exit));
      assert.lengthOf(yield* fs.readDirectory(cacheRoot), 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rebuilds when a cached bundle or its manifest is empty", () =>
    Effect.gen(function* () {
      const { fs, path, compiled, build } = yield* makeFixture;
      for (const file of ["mock.mjs", "replay.mjs", "inputs.json"]) {
        const cached = yield* build();
        assert.deepEqual(yield* build(), cached);
        compiled.length = 0;
        yield* fs.writeFileString(path.join(cached.directory, file), "");
        assert.notEqual((yield* build()).directory, cached.directory, file);
        assert.lengthOf(compiled, 1);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { holds: "null", manifest: "null" },
    { holds: "an array", manifest: '["agent.ts"]' },
    { holds: "a record of non-strings", manifest: '{"agent.ts":1}' },
  ])("rebuilds when a cached manifest holds $holds", ({ manifest }) =>
    Effect.gen(function* () {
      const { fs, path, build } = yield* makeFixture;
      const cached = yield* build();
      yield* fs.writeFileString(path.join(cached.directory, "inputs.json"), manifest);
      assert.notEqual((yield* build()).directory, cached.directory);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("evicts expired entries when it reuses another one", () =>
    Effect.gen(function* () {
      const { fs, path, cacheRoot, source, compiled, build } = yield* makeFixture;
      const expired = yield* build();
      yield* fs.writeFileString(source, "v2");
      const current = yield* build();
      yield* fs.utimes(expired.directory, LONG_UNUSED, LONG_UNUSED);
      // The reused entry is old too: picking it must refresh it before the sweep.
      yield* fs.utimes(current.directory, LONG_UNUSED, LONG_UNUSED);

      assert.deepEqual(yield* build(), current);
      assert.deepEqual(compiled, ["v1", "v2"]);
      assert.deepEqual(yield* fs.readDirectory(cacheRoot), [path.basename(current.directory)]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("checks the newest entry first and reads each input once per lookup", () =>
    Effect.gen(function* () {
      const { fs, path, source, build } = yield* makeFixture;
      const directories: Array<string> = [];
      for (const version of ["v1", "v2", "v3"]) {
        yield* fs.writeFileString(source, version);
        directories.push((yield* build()).directory);
      }
      const now = DateTime.nowUnsafe();
      for (const [age, directory] of directories.toReversed().entries()) {
        const stamp = DateTime.toDateUtc(DateTime.subtract(now, { minutes: 10 * (age + 1) }));
        yield* fs.utimes(directory, stamp, stamp);
      }
      // Only the oldest entry matches, so the lookup walks past the other two.
      yield* fs.writeFileString(source, "v1");
      vi.mocked(NodeFSP.readFile).mockClear();
      assert.equal((yield* build()).directory, directories[0]);

      const reads = vi.mocked(NodeFSP.readFile).mock.calls.map(([file]) => String(file));
      assert.deepEqual(
        reads.filter((file) => file.endsWith("inputs.json")).map((file) => path.dirname(file)),
        directories.toReversed(),
      );
      assert.lengthOf(reads, new Set(reads).size);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rebuilds when another run evicts the entry it just checked", () =>
    Effect.gen(function* () {
      const { fs, build } = yield* makeFixture;
      const cached = yield* build();
      vi.mocked(NodeFSP.utimes).mockImplementationOnce(async (entry) => {
        await NodeFSP.rm(entry as string, { recursive: true });
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      });
      const rebuilt = yield* build();
      assert.notEqual(rebuilt.directory, cached.directory);
      assert.isTrue(yield* fs.exists(rebuilt.mock));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("evicts expired entries out of reach of other runs", () =>
    Effect.gen(function* () {
      const { fs, path, cacheRoot, source, build } = yield* makeFixture;
      const expired = yield* build();
      yield* fs.writeFileString(source, "v2");
      yield* fs.utimes(expired.directory, LONG_UNUSED, LONG_UNUSED);
      const removed: Array<string> = [];
      vi.mocked(NodeFSP.rm).mockImplementationOnce((entry) => {
        removed.push(path.basename(entry as string));
        return Promise.reject(new Error("the run stopped here"));
      });

      const current = yield* build();
      assert.lengthOf(removed, 1);
      assert.match(removed[0]!, /^\.evict-/);
      assert.isFalse(yield* fs.exists(expired.directory));

      // The half-evicted entry matches the sources again, but must never be selected.
      yield* fs.writeFileString(source, "v1");
      const rebuilt = yield* build();
      assert.sameMembers(yield* fs.readDirectory(cacheRoot), [
        path.basename(current.directory),
        path.basename(rebuilt.directory),
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("gives back an entry another run picked just before the eviction", () =>
    Effect.gen(function* () {
      const { fs, source, build } = yield* makeFixture;
      const picked = yield* build();
      yield* fs.writeFileString(source, "v2");
      yield* fs.utimes(picked.directory, LONG_UNUSED, LONG_UNUSED);
      const now = DateTime.toDateUtc(DateTime.nowUnsafe());
      const { rename } = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      vi.mocked(NodeFSP.rename).mockImplementationOnce(async (from, to) => {
        await NodeFSP.utimes(from, now, now);
        await rename(from, to);
      });
      yield* build();
      assert.equal(yield* fs.readFileString(picked.mock), "v1");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
