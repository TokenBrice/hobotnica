import * as NodeBuffer from "node:buffer";
import {
  TURN_DIFF_FILE_LIMIT,
  TURN_DIFF_PATCH_BYTES,
  VerifyGateGitOid,
  VcsCheckpointStorageError,
} from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as Effect from "effect/Effect";
import { parseReviewNumstat } from "./GitVcsDriverCore.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { canonicalWorkspacePath } from "../workspace/workspaceLease.ts";
import * as CheckpointCaptureIndex from "./checkpointCaptureIndex.ts";
import { makeManagedGit } from "./managedGit.ts";
import type { VcsDriver, VcsTurnCheckpointOps, VcsTurnRepository } from "./VcsDriver.ts";

const isOid = Schema.is(VerifyGateGitOid);
const indexBytes = 16 * 1024 * 1024;
const operation = "turnCheckpointGit";
const isTurnSlot = (ref: string) =>
  /^refs\/hobotnica\/checkpoints\/t-[\da-f]+\/(?:r|o)-[\da-f]+\/repository-\d+\/(?:before|after)$/.test(
    ref,
  );
const diffArgs = [
  "diff-tree",
  "-r",
  "--no-commit-id",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--ignore-submodules=none",
  "--submodule=short",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

export const make = Effect.fn("turnCheckpointGit.make")(function* (
  execute: VcsDriver["Service"]["execute"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));
  const {
    run,
    hostEnv,
    config: readConfig,
    disableFilters,
  } = yield* makeManagedGit(execute, operation);
  const cache = CheckpointCaptureIndex.make(
    ({ cwd, args, operation: _, ...options }) => run(cwd, args, options),
    fs,
    path,
  );
  const read = (cwd: string, args: ReadonlyArray<string>, options?: Parameters<typeof run>[2]) =>
    run(cwd, args, { outputMode: "error", ...options }).pipe(Effect.map((result) => result.stdout));
  const unavailable = (cwd: string, cause: unknown) =>
    new VcsCheckpointStorageError({ operation, cwd, stage: "isolate", cause });
  const assertSafePath = Effect.fn("turnCheckpointGit.assertSafePath")(function* (
    directory: string,
  ) {
    const resolved = yield* assertNotStockT3Home(directory).pipe(
      Effect.mapError((cause) => unavailable(directory, cause)),
    );
    if (
      config !== undefined &&
      isWithinRoot(path, resolved, yield* canonicalWorkspacePath(fs, path, config.stateDir))
    ) {
      return yield* unavailable(directory, "Checkout overlaps server state");
    }
  });
  const assertSafeRepository = (checkout: VcsTurnRepository) =>
    Effect.forEach(new Set([checkout.cwd, checkout.gitDir, checkout.commonDir]), assertSafePath, {
      discard: true,
    });
  const oid = (cwd: string, raw: string) => {
    const value = raw.trim();
    return isOid(value) ? Effect.succeed(value) : Effect.fail(unavailable(cwd, "Invalid tree OID"));
  };

  const repository: VcsTurnCheckpointOps["repository"] = Effect.fn("turnCheckpointGit.repository")(
    function* (cwd) {
      const probe = yield* run(cwd, ["rev-parse", "--show-toplevel"], {
        allowNonZeroExit: true,
        env: { LC_ALL: "C" },
      });
      if (probe.exitCode !== 0) {
        if (probe.stderr.startsWith("fatal: not a git repository")) return null;
        return yield* unavailable(cwd, "Could not resolve checkout");
      }
      const root = yield* fs.realPath(probe.stdout.replace(/\n$/, ""));
      const relative = path.relative(root, yield* fs.realPath(cwd));
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return yield* unavailable(cwd, "Git worktree is redirected");
      }
      const resolve = (arg: string) =>
        read(root, ["rev-parse", "--path-format=absolute", arg]).pipe(
          Effect.flatMap((result) => fs.realPath(result.replace(/\n$/, ""))),
        );
      const [gitDir, commonDir] = yield* Effect.all([
        resolve("--git-dir"),
        resolve("--git-common-dir"),
      ]);
      return { cwd: root, gitDir, commonDir };
    },
    (effect, cwd) => effect.pipe(Effect.mapError((cause) => unavailable(cwd, cause))),
  );

  const requireRepository = Effect.fn("turnCheckpointGit.requireRepository")(function* (
    recorded: VcsTurnRepository,
  ) {
    yield* assertSafeRepository(recorded);
    const current = yield* repository(recorded.cwd);
    if (
      current?.cwd !== recorded.cwd ||
      current.gitDir !== recorded.gitDir ||
      current.commonDir !== recorded.commonDir
    ) {
      return yield* unavailable(recorded.cwd, "Checkout identity changed");
    }
  });

  const submodules: VcsTurnCheckpointOps["submodules"] = Effect.fn("turnCheckpointGit.submodules")(
    function* (cwd) {
      const options = { maxOutputBytes: indexBytes };
      const tracked = yield* read(cwd, ["ls-files", "--stage", "-z"], options);
      const head = yield* run(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], {
        allowNonZeroExit: true,
      });
      const committed =
        head.exitCode === 0
          ? yield* read(cwd, ["ls-tree", "-rz", yield* oid(cwd, head.stdout)], options)
          : "";
      const entries = new Set(
        (tracked + committed)
          .split("\0")
          .flatMap((entry) =>
            entry.startsWith("160000 ") && entry.includes("\t")
              ? [entry.slice(entry.indexOf("\t") + 1)]
              : [],
          ),
      );
      const populated: string[] = [];
      for (const entry of entries) {
        const child = path.join(cwd, entry);
        if (path.relative(cwd, child) !== entry || entry.split("/").includes("..")) {
          return yield* unavailable(cwd, "Invalid submodule path");
        }
        if (!(yield* fs.exists(path.join(child, ".git")))) continue;
        if ((yield* fs.realPath(child)) !== child) {
          return yield* unavailable(cwd, "Submodule path is redirected");
        }
        populated.push(child);
      }
      return populated;
    },
    (effect, cwd) => effect.pipe(Effect.mapError((cause) => unavailable(cwd, cause))),
  );

  const pinSnapshot: VcsTurnCheckpointOps["pinSnapshot"] = Effect.fn(
    "turnCheckpointGit.pinSnapshot",
  )(function* (checkout, ref, snapshot) {
    const { cwd } = checkout;
    if (
      !isTurnSlot(ref) ||
      !isOid(snapshot.indexTreeOid) ||
      !isOid(snapshot.worktreeTreeOid) ||
      (snapshot.headOid !== null && !isOid(snapshot.headOid))
    ) {
      return yield* unavailable(cwd, "Invalid checkpoint pin");
    }
    yield* requireRepository(checkout);
    yield* run(
      cwd,
      ["-c", "core.fsync=loose-object,reference", "update-ref", "--no-deref", "--stdin"],
      {
        stdin:
          `create ${ref}/index ${snapshot.indexTreeOid}\ncreate ${ref}/worktree ${snapshot.worktreeTreeOid}\n` +
          (snapshot.headOid === null ? "" : `create ${ref}/head ${snapshot.headOid}\n`),
      },
    );
  });

  const capture: VcsTurnCheckpointOps["capture"] = Effect.fn("turnCheckpointGit.capture")(
    function* ({ repository: checkout, ref, cacheRef, excludePaths }) {
      const { cwd, gitDir, commonDir } = checkout;
      if (ref !== undefined && !isTurnSlot(ref))
        return yield* unavailable(cwd, "Invalid turn checkpoint ref");
      yield* requireRepository(checkout);
      const scratch = yield* fs.makeTempDirectoryScoped({
        directory: gitDir,
        prefix: "hobotnica-turn-",
      });
      const indexFile = path.join(scratch, "index");
      const env = { GIT_INDEX_FILE: indexFile };
      const readHead = (args: ReadonlyArray<string>) =>
        run(cwd, args, { allowNonZeroExit: true }).pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
        );
      const headRef = yield* readHead(["symbolic-ref", "--quiet", "HEAD"]);
      const headValue = yield* readHead(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
      const headOid = headValue === null ? null : yield* oid(cwd, headValue);
      if (
        headOid === null &&
        (headRef === null ||
          (yield* readHead(["rev-parse", "--verify", "--quiet", "HEAD"])) !== null)
      ) {
        return yield* unavailable(cwd, "Missing HEAD");
      }

      const config = yield* readConfig(cwd, [
        "--get-regexp",
        "^core\\.(sparsecheckout|autocrlf|eol|filemode|symlinks|ignorecase|precomposeunicode|checkstat|trustctime|ignorestat|attributesfile|checkroundtripencoding)$",
      ]);
      const indexConfig = [
        "-c",
        "core.splitIndex=false",
        "-c",
        "core.safecrlf=false",
        "-c",
        "core.fsync=loose-object,reference",
        ...(yield* disableFilters(cwd)),
      ];
      const index = path.join(gitDir, "index");
      if (yield* fs.exists(index)) yield* fs.copyFile(index, indexFile);
      const writeTree = () =>
        read(cwd, [...indexConfig, "write-tree"], { env }).pipe(
          Effect.flatMap((raw) => oid(cwd, raw)),
        );
      const indexTreeOid = yield* writeTree();
      yield* fs.remove(indexFile, { force: true });

      // A fresh index avoids trusting file stats recorded with the repository's clean filters.
      const excludes = excludePaths.map((file) => `:(top,literal,exclude)${file}`);
      const stage = Effect.gen(function* () {
        yield* run(cwd, [...indexConfig, "add", "-A", "--", ".", ...excludes], { env });
        if (excludePaths.length === 0) return;
        const tracked = yield* read(
          cwd,
          ["--literal-pathspecs", ...indexConfig, "ls-files", "-z", "--", ...excludePaths],
          { env, maxOutputBytes: indexBytes },
        );
        if (tracked !== "") {
          yield* run(cwd, [...indexConfig, "update-index", "--force-remove", "-z", "--stdin"], {
            env,
            stdin: tracked,
          });
        }
      });
      const sparseConfig = CheckpointCaptureIndex.lastConfigValue(config, "core.sparsecheckout");
      const sparse = sparseConfig !== undefined && CheckpointCaptureIndex.gitBool(sparseConfig);
      const skipped = sparse
        ? (yield* read(cwd, ["ls-files", "-t", "-z"], { maxOutputBytes: indexBytes }))
            .split("\0")
            .flatMap((entry) => (entry.startsWith("S ") ? [entry.slice(2)] : []))
        : [];
      const location = cache.locate({ gitCommonDir: commonDir, checkpointRef: cacheRef, cwd });
      const fingerprint = yield* cache
        .fingerprint({
          cwd,
          config,
          gitCommonDir: commonDir,
          topLevel: cwd,
          prefix: "",
          hostEnv,
        })
        .pipe(Effect.map((value) => JSON.stringify([value, excludePaths])));
      const previousTree =
        ref !== undefined && !sparse
          ? yield* cache.claim({
              location,
              fingerprint,
              topLevel: cwd,
              prefix: "",
              excludePaths,
              head: indexTreeOid,
              indexFile,
              env,
              indexConfig,
            })
          : undefined;
      const rebuild = Effect.gen(function* () {
        yield* fs.remove(indexFile, { force: true });
        yield* run(cwd, [...indexConfig, "read-tree", indexTreeOid], { env });
        if (skipped.length > 0) {
          yield* run(cwd, [...indexConfig, "update-index", "--skip-worktree", "-z", "--stdin"], {
            env,
            stdin: skipped.join("\0") + "\0",
          });
        }
        yield* stage;
        return yield* writeTree();
      });
      let worktreeTreeOid =
        previousTree === undefined
          ? yield* rebuild
          : yield* stage.pipe(
              Effect.andThen(writeTree()),
              Effect.catch(() => rebuild),
            );
      if (
        previousTree !== undefined &&
        (yield* cache.attributesChanged({
          cwd,
          previousTree,
          tree: worktreeTreeOid,
          env,
        }))
      ) {
        worktreeTreeOid = yield* rebuild;
      }
      if (
        (yield* readHead(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])) !== headOid ||
        (yield* readHead(["symbolic-ref", "--quiet", "HEAD"])) !== headRef
      ) {
        return yield* unavailable(cwd, "HEAD moved during capture");
      }
      const snapshot = { indexTreeOid, worktreeTreeOid, headOid, headRef };
      if (ref !== undefined) yield* pinSnapshot(checkout, ref, snapshot);
      if (ref !== undefined && !sparse) {
        yield* cache
          .save({ location, indexFile, tree: worktreeTreeOid, fingerprint })
          .pipe(Effect.ignore);
      }
      return snapshot;
    },
    (effect, { repository }) =>
      effect.pipe(
        Effect.scoped,
        Effect.mapError((cause) => unavailable(repository.cwd, cause)),
      ),
  );

  const runRecorded = Effect.fn("turnCheckpointGit.runRecorded")(function* (
    checkout: VcsTurnRepository,
    args: ReadonlyArray<string>,
    options?: Parameters<typeof run>[2],
  ) {
    const cwd = checkout.commonDir;
    yield* assertSafeRepository(checkout);
    const real = yield* fs.realPath(cwd).pipe(Effect.mapError((cause) => unavailable(cwd, cause)));
    if (real !== cwd) return yield* unavailable(cwd, "Git object store is redirected");
    return yield* run(cwd, [`--git-dir=${cwd}`, ...args], options);
  });

  const removeUnsealed: VcsTurnCheckpointOps["removeUnsealed"] = Effect.fn(
    "turnCheckpointGit.removeUnsealed",
  )(function* (checkout, ref) {
    if (!isTurnSlot(ref)) return yield* unavailable(checkout.cwd, "Invalid turn checkpoint ref");
    yield* runRecorded(checkout, ["update-ref", "--no-deref", "--stdin"], {
      stdin: ["index", "worktree", "head"].map((slot) => `delete ${ref}/${slot}\n`).join(""),
    });
  });

  const removePin: VcsTurnCheckpointOps["removePin"] = Effect.fn("turnCheckpointGit.removePin")(
    function* (checkout, ref, snapshot) {
      if (!isTurnSlot(ref)) return yield* unavailable(checkout.cwd, "Invalid turn checkpoint ref");
      for (const [name, expected] of [
        ["index", snapshot.indexTreeOid],
        ["worktree", snapshot.worktreeTreeOid],
        ["head", snapshot.headOid],
      ] as const) {
        if (expected === null) continue;
        const pin = `${ref}/${name}`;
        const result = yield* runRecorded(checkout, ["symbolic-ref", "-q", pin], {
          allowNonZeroExit: true,
        });
        if (result.exitCode === 0) continue;
        const value = yield* runRecorded(checkout, ["show-ref", "--verify", "--hash", pin], {
          allowNonZeroExit: true,
        });
        if (value.exitCode === 0 && value.stdout.trim() === expected) {
          yield* runRecorded(checkout, ["update-ref", "--no-deref", "-d", pin, expected]);
        }
      }
    },
  );

  const forkWorktree: VcsTurnCheckpointOps["forkWorktree"] = Effect.fn(
    "turnCheckpointGit.forkWorktree",
  )(
    function* (source, cwd, commit) {
      if (!isOid(commit)) return yield* unavailable(cwd, "Invalid fork commit");
      yield* assertSafePath(cwd);
      const present = yield* fs.exists(path.join(cwd, ".git"));
      if (!present) {
        yield* runRecorded(source, [
          "worktree",
          "add",
          "--detach",
          "--no-checkout",
          "--",
          cwd,
          commit,
        ]);
      }
      const checkout = yield* repository(cwd);
      if (
        checkout?.cwd !== cwd ||
        checkout.commonDir !== source.commonDir ||
        checkout.gitDir === checkout.commonDir ||
        checkout.gitDir === source.gitDir
      ) {
        return yield* unavailable(cwd, "Fork checkout identity does not match the operation");
      }
      return checkout;
    },
    (effect, _, cwd) => effect.pipe(Effect.mapError((cause) => unavailable(cwd, cause))),
  );

  const removeForkWorktree: VcsTurnCheckpointOps["removeForkWorktree"] = Effect.fn(
    "turnCheckpointGit.removeForkWorktree",
  )(
    function* (source, cwd, commit) {
      if (!(yield* fs.exists(path.join(cwd, ".git")))) return;
      const checkout = yield* repository(cwd);
      if (
        checkout?.cwd !== cwd ||
        checkout.commonDir !== source.commonDir ||
        checkout.gitDir === checkout.commonDir ||
        checkout.gitDir === source.gitDir ||
        (yield* read(cwd, ["rev-parse", "--verify", "HEAD"])).trim() !== commit ||
        (yield* run(cwd, ["symbolic-ref", "-q", "HEAD"], { allowNonZeroExit: true })).exitCode !== 1
      ) {
        return yield* unavailable(cwd, "Fork checkout ownership could not be verified");
      }
      yield* runRecorded(source, ["worktree", "remove", "--force", "--", cwd]);
    },
    (effect, _, cwd) => effect.pipe(Effect.mapError((cause) => unavailable(cwd, cause))),
  );

  const restore: VcsTurnCheckpointOps["restore"] = Effect.fn("turnCheckpointGit.restore")(
    function* ({ repository: checkout, preimage, target, checkOnly }) {
      const { cwd } = checkout;
      yield* requireRepository(checkout);
      const options = { maxOutputBytes: indexBytes, outputMode: "error" as const };
      const config = [
        "-c",
        "core.splitIndex=false",
        "-c",
        "core.sparseCheckout=false",
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.fsync=loose-object,index",
        ...(yield* disableFilters(cwd)),
      ];
      if (
        (yield* readConfig(cwd, ["--bool", "--get", "core.sparseCheckout"])).trim() === "true\0"
      ) {
        return yield* unavailable(cwd, "Sparse checkouts cannot be restored safely");
      }
      for (const tree of [target.indexTreeOid, target.worktreeTreeOid]) {
        if (!isOid(tree) || (yield* read(cwd, ["cat-file", "-t", tree])).trim() !== "tree") {
          return yield* unavailable(cwd, "Recorded checkpoint tree is missing");
        }
      }
      if (preimage.worktreeTreeOid !== target.worktreeTreeOid) {
        const raw = yield* run(
          cwd,
          [
            ...config,
            ...diffArgs,
            "--raw",
            "-z",
            "--no-abbrev",
            preimage.worktreeTreeOid,
            target.worktreeTreeOid,
            "--",
          ],
          options,
        );
        if (raw.stdoutInvalidUtf8)
          return yield* unavailable(cwd, "Restore contains an unsupported path");
        const entries = raw.stdout.split("\0").slice(0, -1);
        for (let i = 0; i < entries.length; i += 2) {
          const [mode, newMode, expected] = entries[i]!.slice(1).split(" ");
          const file = entries[i + 1];
          if (
            file === undefined ||
            path.isAbsolute(file) ||
            file
              .split("/")
              .some(
                (part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git",
              ) ||
            mode === "160000" ||
            newMode === "160000"
          ) {
            return yield* unavailable(
              cwd,
              "Restore contains an unsupported path or submodule change",
            );
          }
          const absolute = path.join(cwd, file);
          if (mode === "000000") continue;
          if ((yield* fs.realPath(path.dirname(absolute))) !== path.dirname(absolute)) {
            return yield* unavailable(cwd, "Restore path is redirected");
          }
          const stat = yield* fs.lstat(absolute);
          const fileMode =
            stat.type === "SymbolicLink"
              ? "120000"
              : stat.type === "File"
                ? (stat.mode & 0o100) === 0
                  ? "100644"
                  : "100755"
                : null;
          if (fileMode !== mode) return yield* unavailable(cwd, "Restore file type changed");
          const hash =
            fileMode === "120000"
              ? yield* read(cwd, ["hash-object", "--stdin"], {
                  stdin: yield* fs.readLink(absolute),
                })
              : yield* read(cwd, ["hash-object", "--no-filters", "--", file]);
          if (hash.trim() !== expected)
            return yield* unavailable(cwd, "Restore file contents changed");
        }
        const patch = yield* run(
          cwd,
          [
            ...config,
            ...diffArgs,
            "--binary",
            "--full-index",
            "--patch",
            preimage.worktreeTreeOid,
            target.worktreeTreeOid,
            "--",
          ],
          options,
        );
        if (patch.stdoutInvalidUtf8) return yield* unavailable(cwd, "Restore patch is not UTF-8");
        const apply = [...config, "apply", "--binary", "--whitespace=nowarn"];
        yield* run(cwd, [...apply, "--check", "-"], { stdin: patch.stdout });
        if (!checkOnly) yield* run(cwd, [...apply, "-"], { stdin: patch.stdout });
      }
      if (!checkOnly && preimage.indexTreeOid !== target.indexTreeOid) {
        yield* run(cwd, [...config, "read-tree", "--reset", target.indexTreeOid]);
      }
    },
    (effect, { repository }) =>
      effect.pipe(Effect.mapError((cause) => unavailable(repository.cwd, cause))),
  );

  const files: VcsTurnCheckpointOps["files"] = Effect.fn("turnCheckpointGit.files")(function* ({
    repository: checkout,
    before,
    after,
    stats,
  }) {
    const result = yield* runRecorded(
      checkout,
      [...diffArgs, stats ? "--numstat" : "--name-only", "-z", before, after, "--"],
      {
        maxOutputBytes: TURN_DIFF_PATCH_BYTES,
        outputMode: "truncate",
        appendTruncationMarker: false,
      },
    );
    const complete = result.stdout.slice(0, result.stdout.lastIndexOf("\0") + 1);
    const statsByPath = stats
      ? new Map(
          parseReviewNumstat(complete).map(({ path, additions, deletions }) => [
            path,
            { path, additions, deletions },
          ]),
        )
      : undefined;
    const paths =
      statsByPath === undefined ? complete.split("\0").slice(0, -1) : [...statsByPath.keys()];
    const selected = paths.filter(
      (file) => file.length <= 4096 && (!result.stdoutInvalidUtf8 || !file.includes("�")),
    );
    return {
      files: selected.slice(0, TURN_DIFF_FILE_LIMIT),
      ...(statsByPath === undefined
        ? {}
        : {
            stats: selected.slice(0, TURN_DIFF_FILE_LIMIT).map((file) => statsByPath.get(file)!),
          }),
      truncated:
        result.stdoutTruncated ||
        selected.length !== paths.length ||
        selected.length > TURN_DIFF_FILE_LIMIT,
    };
  });

  const patch: VcsTurnCheckpointOps["patch"] = Effect.fn("turnCheckpointGit.patch")(function* ({
    repository: checkout,
    before,
    after,
    filePath,
  }) {
    const result = yield* runRecorded(
      checkout,
      [
        "--literal-pathspecs",
        ...diffArgs,
        "--patch",
        before,
        after,
        "--",
        ...(filePath === undefined ? [] : [filePath]),
      ],
      {
        maxOutputBytes: TURN_DIFF_PATCH_BYTES,
        outputMode: "truncate",
        appendTruncationMarker: false,
      },
    );
    const patch = result.stdout
      .replace(/^index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?(?:\n|$)/gm, "")
      .replace(/^([+-]Subproject commit) [0-9a-f]+$/gm, "$1");
    const bytes = NodeBuffer.Buffer.from(patch);
    if (bytes.length <= TURN_DIFF_PATCH_BYTES) return { patch, truncated: result.stdoutTruncated };
    return {
      patch: new TextDecoder().decode(bytes.subarray(0, TURN_DIFF_PATCH_BYTES), { stream: true }),
      truncated: true,
    };
  });

  return {
    repository,
    submodules,
    capture,
    removeUnsealed,
    pinSnapshot,
    removePin,
    forkWorktree,
    removeForkWorktree,
    restore,
    files,
    patch,
  };
});
