import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { cleanupFixture, NOW_MS, runCleanupTest } from "../storageCleanup.testkit.ts";
import { makePruneWorktreePackages } from "./pruneWorktreePackages.ts";

const LARGE = 64 * 1024 * 1024;
const SMALL = 1024;

// The host clock stamps real files, so a cutoff beyond any of them makes every folder idle.
const CUTOFF = Number.MAX_SAFE_INTEGER;

const pruneFixture = Effect.gen(function* () {
  const { fs, repo, worktree, command } = yield* cleanupFixture();
  const inspections: Array<{ folders: string[]; final: boolean }> = [];
  let bytes: number | null = LARGE;
  let onMeasure: Effect.Effect<void> = Effect.void;
  let onFinalInspect: Effect.Effect<boolean> = Effect.succeed(true);
  let processCwd: string | undefined;
  const prune = yield* makePruneWorktreePackages.pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      readDirectory: (target, options) =>
        target === "/proc"
          ? Effect.succeed(processCwd === undefined ? [] : ["42"])
          : fs.readDirectory(target, options),
      stat: (target) =>
        target === "/proc/42"
          ? fs.stat(repo).pipe(Effect.map((info) => ({ ...info, uid: Option.some(123) })))
          : fs.stat(target),
      readLink: (target) =>
        target === "/proc/42/cwd" && processCwd !== undefined
          ? Effect.succeed(processCwd)
          : fs.readLink(target),
    }),
  );
  const install = Effect.fnUntraced(function* (folder: string) {
    yield* fs.makeDirectory(`${folder}/node_modules/pkg`, { recursive: true });
    yield* fs.writeFileString(`${folder}/node_modules/pkg/index.js`, "installed");
  });
  yield* install(worktree);
  return {
    fs,
    repo,
    worktree,
    command,
    install,
    inspections,
    run: prune({
      checkout: worktree,
      repository: repo,
      workspace: worktree,
      roots: [worktree],
      branch: "feature",
      cutoff: CUTOFF,
      blocked: Effect.succeed(false),
      inspect: (folders, final) =>
        Effect.gen(function* () {
          inspections.push({ folders, final });
          if (!final) yield* onMeasure;
          return final && !(yield* onFinalInspect) ? null : bytes;
        }),
    }).pipe(Effect.provideService(HostProcess.UserId, 123)),
    asides: (folder = worktree) =>
      Effect.map(fs.readDirectory(folder), (names) =>
        names.filter((name) => name.startsWith(".hobotnica-prune-")),
      ),
    /** What Git would stage, which is also what blocks removing the worktree. */
    visible: Effect.map(command(worktree, ["status", "--porcelain", "-uall"]), (r) => r.stdout),
    setBytes: (next: number | null) => {
      bytes = next;
    },
    setProcessCwd: (cwd: string | undefined) => {
      processCwd = cwd;
    },
    onMeasure: (effect: Effect.Effect<void>) => {
      onMeasure = effect;
    },
    onFinalInspect: (effect: Effect.Effect<boolean>) => {
      onFinalInspect = effect;
    },
  };
});

describe("stranded prune folders", () => {
  it.effect("keeps a failed removal ignored by Git, then sweeps it on a later prune", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, command, run, asides, visible } = yield* pruneFixture;
        // Only the aside's own ignore file can hide the leftovers under a rule anchored to the root.
        yield* fs.writeFileString(`${worktree}/.gitignore`, "/node_modules/\n");
        yield* command(worktree, ["commit", "-am", "anchor"]);
        const stuck = `${worktree}/node_modules/stuck`;
        yield* fs.makeDirectory(stuck);
        yield* fs.writeFileString(`${stuck}/file`, "x");
        yield* fs.chmod(stuck, 0o555);

        expect((yield* Effect.exit(run))._tag).toBe("Failure");
        const [aside] = yield* asides();
        const leftover = `${worktree}/${aside}/node_modules/stuck`;
        yield* Effect.addFinalizer(() => fs.chmod(leftover, 0o755).pipe(Effect.ignore));
        expect(yield* fs.exists(`${leftover}/file`)).toBe(true);
        expect(yield* visible).toBe("");
        yield* command(worktree, ["add", "-A"]);
        expect(yield* visible).toBe("");

        // A sweep that fails again keeps the leftovers ignored too.
        expect(yield* run).toBe(0);
        expect(yield* asides()).toEqual([aside]);
        expect(yield* visible).toBe("");

        yield* fs.chmod(leftover, 0o755);
        expect(yield* run).toBe(0);
        expect(yield* asides()).toEqual([]);
      }),
    ),
  );

  it.effect("sweeps nested and unignored leftovers, then still prunes the install", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, command, install, run, asides, visible } = yield* pruneFixture;
        yield* fs.makeDirectory(`${worktree}/packages/a`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/packages/a/tracked.txt`, "tracked");
        yield* command(worktree, ["add", "."]);
        yield* command(worktree, ["commit", "-m", "package"]);
        yield* install(`${worktree}/packages/a/.hobotnica-prune-nested`);
        yield* fs.writeFileString(
          `${worktree}/packages/a/.hobotnica-prune-nested/.gitignore`,
          "*\n",
        );
        // Killed between creating the ignore file and writing it.
        yield* fs.makeDirectory(`${worktree}/.hobotnica-prune-killed`);
        yield* fs.writeFileString(`${worktree}/.hobotnica-prune-killed/.gitignore`, "");

        expect(yield* run).toBe(LARGE);
        expect(yield* asides()).toEqual([]);
        expect(yield* asides(`${worktree}/packages/a`)).toEqual([]);
        expect(yield* fs.exists(`${worktree}/node_modules`)).toBe(false);
        expect(yield* visible).toBe("");
      }),
    ),
  );

  it.effect("never sweeps a symlink, a folder with tracked files, or a nested repository", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, repo, worktree, command, run, asides, onFinalInspect } = yield* pruneFixture;
        yield* fs.remove(`${worktree}/node_modules`, { recursive: true });
        yield* fs.makeDirectory(`${repo}/outside`);
        yield* fs.writeFileString(`${repo}/outside/file`, "keep");
        yield* fs.symlink(`${repo}/outside`, `${worktree}/.hobotnica-prune-link`);
        yield* fs.makeDirectory(`${worktree}/.hobotnica-prune-tracked`);
        yield* fs.writeFileString(`${worktree}/.hobotnica-prune-tracked/file`, "keep");
        yield* command(worktree, ["add", ".hobotnica-prune-tracked"]);
        yield* fs.writeFileString(`${worktree}/.hobotnica-prune-tracked/.gitignore`, "*\n");
        yield* run;
        expect((yield* asides()).toSorted()).toEqual([
          ".hobotnica-prune-link",
          ".hobotnica-prune-tracked",
        ]);
        expect(yield* fs.readFileString(`${repo}/outside/file`)).toBe("keep");
        expect(yield* fs.readFileString(`${worktree}/.hobotnica-prune-tracked/file`)).toBe("keep");

        yield* fs.makeDirectory(`${worktree}/.hobotnica-prune-nested`);
        yield* fs.writeFileString(`${worktree}/.hobotnica-prune-nested/.gitignore`, "*\n");
        // The inspection refuses, as it does for a nested repository.
        onFinalInspect(Effect.succeed(false));
        yield* run;
        expect(yield* asides()).toContain(".hobotnica-prune-nested");
      }),
    ),
  );

  it.effect("leaves the moved install ignored and sweepable when a new install appeared", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, install, run, asides, visible, onFinalInspect, setBytes } =
          yield* pruneFixture;
        onFinalInspect(
          install(worktree).pipe(
            Effect.andThen(fs.writeFileString(`${worktree}/node_modules/new`, "new")),
            Effect.as(false),
            Effect.orDie,
          ),
        );
        expect(yield* run).toBe(0);
        const [aside] = yield* asides();
        expect(yield* fs.exists(`${worktree}/${aside}/node_modules/pkg/index.js`)).toBe(true);
        expect(yield* fs.readFileString(`${worktree}/node_modules/new`)).toBe("new");
        expect(yield* visible).toBe("");

        onFinalInspect(Effect.succeed(true));
        setBytes(SMALL);
        expect(yield* run).toBe(0);
        expect(yield* asides()).toEqual([]);
        expect(yield* fs.readFileString(`${worktree}/node_modules/new`)).toBe("new");
      }),
    ),
  );

  it.effect("restores the install and removes the aside when the final check refuses", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, run, asides, onFinalInspect } = yield* pruneFixture;
        onFinalInspect(Effect.succeed(false));
        expect(yield* run).toBe(0);
        expect(yield* fs.readFileString(`${worktree}/node_modules/pkg/index.js`)).toBe("installed");
        expect(yield* asides()).toEqual([]);
      }),
    ),
  );
});

describe("prune measurement", () => {
  it.effect("does not measure or sweep while a process is in the worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, run, inspections, asides, setProcessCwd } = yield* pruneFixture;
        yield* fs.makeDirectory(`${worktree}/.hobotnica-prune-old`);
        setProcessCwd(worktree);
        expect(yield* run).toBe(0);
        expect(inspections).toEqual([]);
        expect(yield* asides()).toEqual([".hobotnica-prune-old"]);
        setProcessCwd(undefined);
        expect(yield* run).toBe(LARGE);
        expect(inspections.length).toBeGreaterThan(0);
      }),
    ),
  );

  it.effect.each(["measurement", "move"] as const)(
    "keeps the install when a process appears after the %s",
    (stage) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pruneFixture;
          const { fs, worktree, run, inspections, asides, setProcessCwd } = fixture;
          const appear = Effect.sync(() => setProcessCwd(worktree));
          if (stage === "measurement") fixture.onMeasure(appear);
          else fixture.onFinalInspect(Effect.as(appear, true));
          expect(yield* run).toBe(0);
          expect(inspections.map(({ final }) => final)).toEqual(
            stage === "measurement" ? [false] : [false, true],
          );
          expect(yield* fs.exists(`${worktree}/node_modules/pkg/index.js`)).toBe(true);
          expect(yield* asides()).toEqual([]);
        }),
      ),
  );

  it.effect("measures an unchanged small install once, and again after it changes", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, install, run, inspections, setBytes } = yield* pruneFixture;
        const folder = `${worktree}/node_modules`;
        const old = DateTime.toDateUtc(DateTime.makeUnsafe(NOW_MS));
        const newer = DateTime.toDateUtc(DateTime.makeUnsafe(NOW_MS + 1_000));
        yield* fs.utimes(folder, old, old);
        setBytes(SMALL);
        yield* run;
        yield* run;
        expect(inspections).toEqual([{ folders: [folder], final: false }]);

        yield* fs.utimes(folder, newer, newer);
        yield* run;
        yield* run;
        expect(inspections).toHaveLength(2);

        // Same path and mtime, another inode: the old folder stays alive so its inode is not reused.
        yield* fs.rename(folder, `${worktree}/dist`);
        yield* install(worktree);
        yield* fs.utimes(folder, newer, newer);
        setBytes(LARGE);
        expect(yield* run).toBe(LARGE);
        expect(yield* fs.exists(folder)).toBe(false);
      }),
    ),
  );

  it.effect("measures again when the earlier measurement was refused", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { run, inspections, setBytes } = yield* pruneFixture;
        setBytes(null);
        yield* run;
        yield* run;
        expect(inspections).toHaveLength(2);
      }),
    ),
  );
});
