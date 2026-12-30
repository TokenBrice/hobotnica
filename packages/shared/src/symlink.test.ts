import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveSymlinkTarget } from "./symlink.ts";

it.layer(NodeServices.layer)("resolveSymlinkTarget", (it) => {
  it.effect("returns the resolved path for regular files, missing files, and symlink chains", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-symlink-" });
      const regular = path.join(root, "regular.json");
      yield* fs.writeFileString(regular, "ok");

      assert.strictEqual(yield* resolveSymlinkTarget(regular), path.resolve(regular));
      const missing = path.join(root, "missing.json");
      assert.strictEqual(yield* resolveSymlinkTarget(missing), path.resolve(missing));

      const linkA = path.join(root, "a.json");
      const linkB = path.join(root, "b.json");
      yield* fs.symlink("regular.json", linkB);
      yield* fs.symlink("b.json", linkA);
      assert.strictEqual(yield* resolveSymlinkTarget(linkA), yield* fs.realPath(regular));

      const dangling = path.join(root, "dangling.json");
      yield* fs.symlink("target-does-not-exist.json", dangling);
      assert.strictEqual(
        yield* resolveSymlinkTarget(dangling),
        path.join(yield* fs.realPath(root), "target-does-not-exist.json"),
      );
    }),
  );

  it.effect("fails on symlink cycles", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-symlink-cycle-" });
      const first = path.join(root, "first");
      const second = path.join(root, "second");
      yield* fs.symlink(second, first);
      yield* fs.symlink(first, second);

      const exit = yield* Effect.exit(resolveSymlinkTarget(first));
      assert.isTrue(Exit.isFailure(exit));
    }),
  );
});
