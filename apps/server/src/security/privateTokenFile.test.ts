import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { assert } from "vite-plus/test";

import { layerNodePlatform } from "../testUtils/layers.ts";
import { createPrivateTokenFile } from "./privateTokenFile.ts";

it.layer(layerNodePlatform)("createPrivateTokenFile", (it) => {
  it.effect("creates a 0600 token file and cleans up its temp file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "private-token-create-" });
      const tokenPath = NodePath.join(dir, "bridge-token");

      const created = yield* createPrivateTokenFile(tokenPath, "fresh-token-value");
      assert.equal(created, "fresh-token-value");
      assert.equal(NodeFS.readFileSync(tokenPath, "utf8"), "fresh-token-value\n");
      assert.equal(NodeFS.statSync(tokenPath).mode & 0o777, 0o600);
      assert.deepEqual(NodeFS.readdirSync(dir), ["bridge-token"]);
    }),
  );

  it.effect("adopts a valid token file created concurrently before link (EEXIST)", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "private-token-race-valid-" });
      const tokenPath = NodePath.join(dir, "bridge-token");

      const racingFs: FileSystem.FileSystem = {
        ...realFs,
        link: (existingPath, newPath) =>
          Effect.sync(() => {
            if (newPath === tokenPath && !NodeFS.existsSync(tokenPath)) {
              NodeFS.writeFileSync(tokenPath, "concurrent-winner-token\n", { mode: 0o600 });
              NodeFS.chmodSync(tokenPath, 0o600);
            }
          }).pipe(Effect.andThen(realFs.link(existingPath, newPath))),
      };

      const adopted = yield* createPrivateTokenFile(tokenPath, "loser-token").pipe(
        Effect.provideService(FileSystem.FileSystem, racingFs),
      );
      assert.equal(adopted, "concurrent-winner-token");
      assert.equal(NodeFS.readFileSync(tokenPath, "utf8"), "concurrent-winner-token\n");
      assert.deepEqual(NodeFS.readdirSync(dir), ["bridge-token"]);
    }),
  );

  it.effect("fails closed on EEXIST when the existing file is unsafe", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "private-token-race-unsafe-" });

      // Loose 0644 permissions
      const loosePath = NodePath.join(dir, "loose-token");
      NodeFS.writeFileSync(loosePath, "loose-token-value\n", { mode: 0o644 });
      NodeFS.chmodSync(loosePath, 0o644);
      const looseFailure = yield* Effect.flip(createPrivateTokenFile(loosePath, "new-token"));
      assert.equal(looseFailure.reason._tag, "AlreadyExists");

      // Symlink to a valid 0600 file
      const symlinkTarget = NodePath.join(dir, "symlink-target");
      NodeFS.writeFileSync(symlinkTarget, "symlink-token-value\n", { mode: 0o600 });
      NodeFS.chmodSync(symlinkTarget, 0o600);
      const symlinkPath = NodePath.join(dir, "symlink-token");
      NodeFS.symlinkSync(symlinkTarget, symlinkPath);
      const symlinkFailure = yield* Effect.flip(createPrivateTokenFile(symlinkPath, "new-token"));
      assert.equal(symlinkFailure.reason._tag, "AlreadyExists");

      // Empty 0600 file
      const emptyPath = NodePath.join(dir, "empty-token");
      NodeFS.writeFileSync(emptyPath, "", { mode: 0o600 });
      NodeFS.chmodSync(emptyPath, 0o600);
      const emptyFailure = yield* Effect.flip(createPrivateTokenFile(emptyPath, "new-token"));
      assert.equal(emptyFailure.reason._tag, "AlreadyExists");

      // Directory at target path
      const dirPath = NodePath.join(dir, "dir-token");
      NodeFS.mkdirSync(dirPath, { mode: 0o700 });
      const dirFailure = yield* Effect.flip(createPrivateTokenFile(dirPath, "new-token"));
      assert.equal(dirFailure.reason._tag, "AlreadyExists");

      // No leftover .tmp files
      assert.deepEqual(
        NodeFS.readdirSync(dir).filter((entry) => entry.endsWith(".tmp")),
        [],
      );
    }),
  );
});
