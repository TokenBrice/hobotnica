import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { syncClientDistAdditive } from "./syncClientDistAdditive.ts";

const hour = 60 * 60 * 1_000;
const upgradeTime = 1_800_000_000_000;

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const target = path.join(root, "dist", "client");

  const build = (name: string, manifest = true) =>
    Effect.gen(function* () {
      const source = path.join(root, name);
      const chunk = `assets/chunks/${name}.js`;
      const css = `assets/${name}.css`;
      const asset = `assets/${name}.woff2`;
      yield* fs.makeDirectory(path.join(source, "assets/chunks"), { recursive: true });
      for (const entry of ["index.html", "favicon.svg", chunk, `${chunk}.map`, css, asset]) {
        yield* fs.writeFileString(path.join(source, entry), name);
      }
      if (manifest) {
        yield* fs.makeDirectory(path.join(source, ".vite"));
        yield* fs.writeFileString(
          path.join(source, ".vite", "manifest.json"),
          JSON.stringify({ "src/lazy.ts": { file: chunk, css: [css], assets: [asset] } }),
        );
      }
      return { source, chunk, files: [chunk, `${chunk}.map`, css, asset] };
    });

  const mtime = (entry: string) =>
    fs
      .stat(path.join(target, entry))
      .pipe(Effect.map((info) => Option.getOrThrow(info.mtime).getTime()));
  return { fs, path, target, build, mtime };
});

it.layer(NodeServices.layer)("syncClientDistAdditive", (it) => {
  it.effect("keeps assets for 24 hours from retirement without extending it on rebuilds", () =>
    Effect.gen(function* () {
      const { fs, path, target, build, mtime } = yield* fixture;
      const first = yield* build("first");
      const second = yield* build("second");
      const third = yield* build("third");
      const fourth = yield* build("fourth");
      yield* syncClientDistAdditive(first.source, target);
      const publicationSeconds = (upgradeTime - 48 * hour) / 1_000;
      for (const entry of first.files) {
        yield* fs.utimes(path.join(target, entry), publicationSeconds, publicationSeconds);
      }

      yield* syncClientDistAdditive(second.source, target, { nowMs: upgradeTime });
      for (const entry of ["index.html", "favicon.svg", second.chunk]) {
        assert.strictEqual(yield* fs.readFileString(path.join(target, entry)), "second");
      }
      assert.strictEqual(
        yield* fs.readFileString(path.join(target, ".vite/manifest.json")),
        yield* fs.readFileString(path.join(second.source, ".vite/manifest.json")),
      );
      for (const entry of first.files) {
        assert.strictEqual(yield* fs.readFileString(path.join(target, entry)), "first");
        assert.strictEqual(yield* mtime(entry), upgradeTime);
      }

      yield* syncClientDistAdditive(third.source, target, { nowMs: upgradeTime + hour });
      for (const entry of first.files) {
        assert.strictEqual(yield* mtime(entry), upgradeTime);
      }
      assert.strictEqual(yield* mtime(second.chunk), upgradeTime + hour);

      yield* syncClientDistAdditive(fourth.source, target, { nowMs: upgradeTime + 25 * hour });
      for (const entry of first.files) {
        assert.isFalse(yield* fs.exists(path.join(target, entry)));
      }
      assert.strictEqual(yield* mtime(second.chunk), upgradeTime + hour);
      assert.strictEqual(yield* mtime(third.chunk), upgradeTime + 25 * hour);
      assert.isTrue(yield* fs.exists(path.join(target, fourth.chunk)));
      assert.deepStrictEqual(yield* fs.readDirectory(path.dirname(target)), ["client"]);
    }),
  );

  it.effect("starts retirement on the first upgrade from a build without a manifest", () =>
    Effect.gen(function* () {
      const { fs, path, target, build, mtime } = yield* fixture;
      const first = yield* build("first", false);
      const second = yield* build("second");
      yield* syncClientDistAdditive(first.source, target);
      const publicationSeconds = (upgradeTime - 48 * hour) / 1_000;
      yield* fs.utimes(path.join(target, first.chunk), publicationSeconds, publicationSeconds);

      yield* syncClientDistAdditive(second.source, target, { nowMs: upgradeTime });
      assert.strictEqual(yield* mtime(first.chunk), upgradeTime);
      yield* syncClientDistAdditive(second.source, target, { nowMs: upgradeTime + 25 * hour });
      assert.isFalse(yield* fs.exists(path.join(target, first.chunk)));
    }),
  );

  it.effect("removes newly and previously retired assets immediately in a clean build", () =>
    Effect.gen(function* () {
      const { fs, path, target, build } = yield* fixture;
      const first = yield* build("first");
      const second = yield* build("second");
      const third = yield* build("third");
      yield* syncClientDistAdditive(first.source, target);
      yield* syncClientDistAdditive(second.source, target, { nowMs: upgradeTime });
      yield* syncClientDistAdditive(third.source, target, {
        nowMs: upgradeTime,
        retentionMs: 0,
      });
      for (const entry of [...first.files, ...second.files]) {
        assert.isFalse(yield* fs.exists(path.join(target, entry)));
      }
      for (const entry of third.files) {
        assert.isTrue(yield* fs.exists(path.join(target, entry)));
      }
    }),
  );
});
