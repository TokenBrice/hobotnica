import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { vi } from "vite-plus/test";

import * as HostProcess from "./HostProcess.ts";
import { ensurePrivateDirectory, writePrivateFileAtomically } from "./privateFile.ts";

it.layer(NodeServices.layer)("privateFile", (it) => {
  it.effect("creates an owner-only directory and rejects symlink destinations", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-private-dir-" });
      const dir = path.join(root, "secrets");

      const resolved = yield* ensurePrivateDirectory(dir, undefined);
      assert.strictEqual(resolved, NodeFS.realpathSync(dir));
      if (HostProcess.Platform.defaultValue() !== "win32") {
        assert.strictEqual(NodeFS.statSync(dir).mode & 0o777, 0o700);
      }

      const symlinkPath = path.join(root, "linked-secrets");
      yield* fs.symlink(dir, symlinkPath);
      const symlinkExit = yield* Effect.exit(ensurePrivateDirectory(symlinkPath, undefined));
      assert.isTrue(Exit.isFailure(symlinkExit));
    }),
  );

  it.effect(
    "writes private files atomically, fsyncs parent dir when sync is true, and rejects symlinks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-private-file-" });
        const target = path.join(root, "sessions.json");

        const openSpy = vi.spyOn(NodeFS.promises, "open");
        try {
          yield* writePrivateFileAtomically(target, '{"ok":true}', { sync: true }).pipe(
            Effect.provide(SecureRandom.layerWebCrypto),
          );
          assert.strictEqual(yield* fs.readFileString(target), '{"ok":true}');
          if (HostProcess.Platform.defaultValue() !== "win32") {
            assert.strictEqual(NodeFS.statSync(target).mode & 0o777, 0o600);
            assert.isTrue(
              openSpy.mock.calls.some(([openedPath]) => openedPath === NodePath.dirname(target)),
            );
          }
        } finally {
          openSpy.mockRestore();
        }

        const linkTarget = path.join(root, "real.json");
        const linkPath = path.join(root, "link.json");
        yield* fs.writeFileString(linkTarget, "keep");
        yield* fs.symlink(linkTarget, linkPath);
        const exit = yield* Effect.exit(
          writePrivateFileAtomically(linkPath, "overwrite").pipe(
            Effect.provide(SecureRandom.layerWebCrypto),
          ),
        );
        assert.isTrue(Exit.isFailure(exit));
        assert.strictEqual(yield* fs.readFileString(linkTarget), "keep");
      }),
  );
});
