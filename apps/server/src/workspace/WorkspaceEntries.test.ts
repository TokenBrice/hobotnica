import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(WorkspaceEntries.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.fn(function* (opts?: { prefix?: string }) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: opts?.prefix ?? "t3code-workspace-entries-",
  });
});

function writeTextFile(
  cwd: string,
  relativePath: string,
  contents = "",
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const absolutePath = path.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
    yield* fileSystem.writeFileString(absolutePath, contents);
  });
}

const appendSeparator = (input: string) =>
  Effect.map(HostProcess.Platform, (platform) =>
    input.endsWith("/") || input.endsWith("\\")
      ? input
      : `${input}${platform === "win32" ? "\\" : "/"}`,
  );

it.layer(layerTest, { excludeTestServices: true })("WorkspaceEntries", (it) => {
  describe("browse", () => {
    it.effect(
      "hides dot directories by default and reveals them with showHidden or a dot prefix",
      () =>
        Effect.gen(function* () {
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-hidden-" });
          yield* writeTextFile(cwd, ".config/settings.json", "{}");
          yield* writeTextFile(cwd, ".t3/state.txt", "");
          yield* writeTextFile(cwd, "config/settings.json", "{}");
          yield* writeTextFile(cwd, "projects/readme.md", "");
          const cwdWithSeparator = yield* appendSeparator(cwd);

          const directoryResult = yield* workspaceEntries.browse({
            partialPath: cwdWithSeparator,
          });
          const explicitFalseResult = yield* workspaceEntries.browse({
            partialPath: cwdWithSeparator,
            showHidden: false,
          });
          const showHiddenResult = yield* workspaceEntries.browse({
            partialPath: cwdWithSeparator,
            showHidden: true,
          });
          const hiddenPrefixResult = yield* workspaceEntries.browse({
            partialPath: `${cwdWithSeparator}.c`,
          });
          const hiddenPrefixFalseResult = yield* workspaceEntries.browse({
            partialPath: `${cwdWithSeparator}.c`,
            showHidden: false,
          });
          const dotOnlyResult = yield* workspaceEntries.browse({
            partialPath: `${cwdWithSeparator}.`,
          });

          expect(directoryResult.entries.map((entry) => entry.name)).toEqual([
            "config",
            "projects",
          ]);
          expect(directoryResult.truncated).toBeUndefined();
          expect(explicitFalseResult.entries.map((entry) => entry.name)).toEqual([
            "config",
            "projects",
          ]);
          expect(showHiddenResult.entries.map((entry) => entry.name)).toEqual([
            ".config",
            ".t3",
            "config",
            "projects",
          ]);
          expect(hiddenPrefixResult).toEqual({
            parentPath: cwd,
            entries: [{ name: ".config", fullPath: path.join(cwd, ".config") }],
          });
          expect(hiddenPrefixFalseResult).toEqual(hiddenPrefixResult);
          expect(dotOnlyResult).toEqual({
            parentPath: cwd,
            entries: [
              { name: ".config", fullPath: path.join(cwd, ".config") },
              { name: ".t3", fullPath: path.join(cwd, ".t3") },
            ],
          });

          const homeResults = yield* Effect.all({
            tilde: workspaceEntries.browse({ partialPath: "~" }),
            tildeSlash: workspaceEntries.browse({ partialPath: "~/" }),
            tildeHidden: workspaceEntries.browse({ partialPath: "~/", showHidden: true }),
            tildeDot: workspaceEntries.browse({ partialPath: "~/." }),
            tildeDotPrefix: workspaceEntries.browse({ partialPath: "~/.c" }),
          }).pipe(Effect.provideService(HostProcess.HomeDirectory, cwd));

          expect(homeResults.tilde.entries.map((entry) => entry.name)).toEqual([
            "config",
            "projects",
          ]);
          expect(homeResults.tildeSlash.entries.map((entry) => entry.name)).toEqual([
            "config",
            "projects",
          ]);
          expect(homeResults.tildeHidden.entries.map((entry) => entry.name)).toEqual([
            ".config",
            ".t3",
            "config",
            "projects",
          ]);
          expect(homeResults.tildeDot.entries.map((entry) => entry.name)).toEqual([
            ".config",
            ".t3",
          ]);
          expect(homeResults.tildeDotPrefix.entries.map((entry) => entry.name)).toEqual([
            ".config",
          ]);
        }),
    );

    it.effect("caps returned entries at 500 after sorting and marks truncated", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-cap-" });
        yield* Effect.forEach(
          Array.from({ length: 505 }, (_, index) => `dir-${String(index).padStart(3, "0")}`),
          (name) => fileSystem.makeDirectory(path.join(cwd, name)),
          { concurrency: 16, discard: true },
        );
        const cwdWithSeparator = yield* appendSeparator(cwd);

        const capped = yield* workspaceEntries.browse({
          partialPath: cwdWithSeparator,
        });
        const filtered = yield* workspaceEntries.browse({
          partialPath: `${cwdWithSeparator}dir-50`,
        });

        expect(capped.entries).toHaveLength(500);
        expect(capped.entries[0]?.name).toBe("dir-000");
        expect(capped.entries[499]?.name).toBe("dir-499");
        expect(capped.truncated).toBe(true);
        expect(filtered.entries).toHaveLength(5);
        expect(filtered.truncated).toBeUndefined();
      }),
    );

    it.effect("marks only a missing directory as missing when browsing fails", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-missing-" });
        yield* writeTextFile(cwd, "file.txt", "");

        const missing = yield* workspaceEntries
          .browse({ partialPath: `${path.join(cwd, "absent", "nested")}${path.sep}` })
          .pipe(Effect.flip);
        const underFile = yield* workspaceEntries
          .browse({ partialPath: `${path.join(cwd, "file.txt")}${path.sep}` })
          .pipe(Effect.flip);

        expect(missing).toMatchObject({
          _tag: "WorkspaceEntriesReadDirectoryError",
          pathMissing: true,
        });
        expect(underFile).toMatchObject({
          _tag: "WorkspaceEntriesReadDirectoryError",
          pathMissing: false,
        });
      }),
    );

    it.effect("lists symlinks to directories under their link path", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-symlink-" });
        const externalTarget = yield* makeTempDir({
          prefix: "t3code-workspace-browse-symlink-target-",
        });
        yield* writeTextFile(cwd, "real-dir/readme.md", "hi");
        yield* writeTextFile(cwd, "plain.txt", "hi");

        yield* fileSystem.symlink(externalTarget, path.join(cwd, "personal"));
        yield* fileSystem.symlink(path.join(cwd, "plain.txt"), path.join(cwd, "file-link"));
        yield* fileSystem.symlink(path.join(cwd, "does-not-exist"), path.join(cwd, "broken-link"));

        const result = yield* workspaceEntries.browse({
          partialPath: yield* appendSeparator(cwd),
        });

        expect(result.entries).toEqual([
          { name: "personal", fullPath: path.join(cwd, "personal") },
          { name: "real-dir", fullPath: path.join(cwd, "real-dir") },
        ]);
      }),
    );

    it.effect("refresh is a clean no-op without fff-node", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-refresh-" });
        yield* workspaceEntries.refresh(cwd);
      }),
    );
  });
});
