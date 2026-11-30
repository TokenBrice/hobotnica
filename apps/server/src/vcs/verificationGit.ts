import { VerifyGateGitOid } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@hobotnica/shared/HostProcess";

import { splitNullSeparatedGitStdoutPaths } from "./GitVcsDriverCore.ts";
import { VcsDriver } from "./VcsDriver.ts";

export class VerificationGitError extends Schema.TaggedError<VerificationGitError>()(
  "VerificationGitError",
  { reason: Schema.Literals(["workspace_snapshot_unavailable", "submodule_snapshot_unavailable"]) },
) {}

interface RepositorySnapshot {
  readonly commitOid: string;
  readonly treeOid: string;
}

export interface WorkspaceSnapshot extends RepositorySnapshot {
  readonly submoduleOids: Readonly<Record<string, RepositorySnapshot>>;
}

const isOid = Schema.is(VerifyGateGitOid);
const unavailable = new VerificationGitError({ reason: "workspace_snapshot_unavailable" });
const submoduleUnavailable = new VerificationGitError({ reason: "submodule_snapshot_unavailable" });
const diffLimit = 256 * 1024;
const fileListLimit = 64 * 1024;
const indexListLimit = 16 * 1024 * 1024;

export const make = Effect.fn("verificationGit.make")(function* () {
  const git = yield* VcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnv = yield* HostProcess.Environment;
  const env = {
    ...Object.fromEntries(
      Object.keys(hostEnv)
        .filter((key) => /^GIT_/i.test(key))
        .map((key) => [key, undefined]),
    ),
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const run = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: Omit<Parameters<typeof git.execute>[0], "operation" | "cwd" | "args"> = {},
  ) =>
    git.execute({
      ...options,
      operation: "verificationGit",
      cwd,
      args: ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
      env: { ...env, ...options.env },
    });
  const read = (cwd: string, args: ReadonlyArray<string>, options?: Parameters<typeof run>[2]) =>
    run(cwd, args, options).pipe(
      Effect.flatMap((result) =>
        result.stdoutTruncated || result.stdoutInvalidUtf8
          ? Effect.fail(unavailable)
          : Effect.succeed(result.stdout),
      ),
    );

  const head = Effect.fn("verificationGit.head")(function* (cwd: string) {
    const root = (yield* read(cwd, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
    if ((yield* fs.realPath(root)) !== cwd) return yield* unavailable;
    const oid = (yield* read(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    if (!isOid(oid)) return yield* unavailable;
    return oid;
  });

  const readTracked = (cwd: string) =>
    read(cwd, ["ls-files", "--stage", "-z"], { maxOutputBytes: indexListLimit });
  const readTree = (cwd: string, tree: string, options?: Parameters<typeof run>[2]) =>
    read(cwd, ["ls-tree", "-rz", tree], { ...options, maxOutputBytes: indexListLimit });
  const readObjectsPath = Effect.fn("verificationGit.readObjectsPath")(function* (cwd: string) {
    const objects = (yield* read(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "objects",
    ])).replace(/\n$/, "");
    if (!path.isAbsolute(objects) || objects.includes("\n")) return yield* unavailable;
    return objects;
  });

  const disableFilters = Effect.fn("verificationGit.disableFilters")(function* (cwd: string) {
    const filters = yield* read(
      cwd,
      ["config", "--null", "--name-only", "--get-regexp", "^filter\\."],
      {
        allowNonZeroExit: true,
      },
    );
    return filters
      .split("\0")
      .filter(Boolean)
      .flatMap((key) => ["-c", key + "="]);
  });

  const scratchIndex = Effect.fn("verificationGit.scratchIndex")(function* (
    cwd: string,
    temporary: string,
    tracked: string,
    baseTree?: string,
    isolateObjects = baseTree !== undefined,
  ) {
    const scratch = yield* fs.makeTempDirectoryScoped({ directory: temporary });
    const indexEnv = { GIT_INDEX_FILE: path.join(scratch, "index"), TMPDIR: temporary };
    const index = [
      "-c",
      "core.sparseCheckout=false",
      "-c",
      "core.splitIndex=false",
      "-c",
      "core.safecrlf=false",
      ...(yield* disableFilters(cwd)),
    ];
    const objects = isolateObjects ? path.join(scratch, "objects") : undefined;
    if (objects !== undefined) {
      yield* fs.makeDirectory(path.join(objects, "info"), { recursive: true });
      yield* fs.writeFileString(
        path.join(objects, "info", "alternates"),
        (yield* readObjectsPath(cwd)) + "\n",
      );
    }
    const gitOptions = { env: { ...indexEnv, GIT_OBJECT_DIRECTORY: objects } };
    if (baseTree !== undefined) {
      yield* run(cwd, [...index, "read-tree", baseTree], gitOptions);
    }
    yield* run(cwd, [...index, "update-index", "-z", "--index-info"], {
      ...gitOptions,
      stdin: tracked,
    });
    yield* run(cwd, [...index, "add", "-A", "--", "."], gitOptions);
    const treeOid = (yield* read(cwd, [...index, "write-tree"], gitOptions)).trim();
    if (!isOid(treeOid)) return yield* unavailable;
    return { treeOid, gitOptions };
  });

  const gitlinks = (entries: string) =>
    entries
      .split("\0")
      .flatMap((entry) =>
        entry.startsWith("160000 ") && entry.includes("\t")
          ? [entry.slice(entry.indexOf("\t") + 1)]
          : [],
      );

  const snapshot = Effect.fn("verificationGit.snapshot")(function* (
    root: string,
    temporary: string,
    isolateObjects = false,
  ) {
    const modules = new Map<string, RepositorySnapshot>();
    const capture = Effect.fn("verificationGit.capture")(function* (
      cwd: string,
      depth: number,
    ): Effect.fn.Return<RepositorySnapshot, VerificationGitError> {
      return yield* Effect.gen(function* () {
        const commitOid = yield* head(cwd);
        const tracked = yield* readTracked(cwd);
        const commitTree = yield* readTree(cwd, commitOid);
        const inspectModules = Effect.fn("verificationGit.inspectModules")(
          function* (paths: Iterable<string>) {
            for (const entry of new Set(paths)) {
              const child = path.join(cwd, entry);
              const relative = path.relative(root, child).split(path.sep).join("/");
              if (modules.has(relative)) continue;
              const childRelative = path.relative(cwd, child);
              if (
                !entry ||
                childRelative === ".." ||
                childRelative.startsWith(".." + path.sep) ||
                path.isAbsolute(childRelative) ||
                childRelative !== entry.split("/").join(path.sep)
              ) {
                return yield* submoduleUnavailable;
              }
              if (!(yield* fs.exists(child))) continue;
              if ((yield* fs.stat(child)).type !== "Directory") continue;
              if ((yield* fs.realPath(child)) !== child) return yield* submoduleUnavailable;
              if (!(yield* fs.exists(path.join(child, ".git")))) {
                if ((yield* fs.readDirectory(child)).length === 0) continue;
                return yield* submoduleUnavailable;
              }
              if (modules.size >= 128 || depth >= 16) return yield* submoduleUnavailable;
              modules.set(relative, yield* capture(child, depth + 1));
            }
          },
          Effect.mapError(() => submoduleUnavailable),
        );

        yield* inspectModules([...gitlinks(tracked), ...gitlinks(commitTree)]);

        // A fresh index retains staged-only paths without copying flags or cached file stats.
        const { treeOid, gitOptions } = yield* scratchIndex(
          cwd,
          temporary,
          tracked,
          undefined,
          isolateObjects,
        );
        yield* inspectModules(gitlinks(yield* readTree(cwd, treeOid, gitOptions)));
        if ((yield* head(cwd)) !== commitOid) return yield* unavailable;
        return { commitOid, treeOid };
      }).pipe(
        Effect.scoped,
        Effect.mapError((error) => (error._tag === "VerificationGitError" ? error : unavailable)),
      );
    });

    const repository = yield* capture(root, 0);
    return {
      ...repository,
      submoduleOids: Object.fromEntries(
        [...modules.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
      ),
    } satisfies WorkspaceSnapshot;
  });

  const pin = Effect.fn("verificationGit.pin")(function* (cwd: string, snap: WorkspaceSnapshot) {
    const commitOid = (yield* read(
      cwd,
      [
        "-c",
        "commit.gpgsign=false",
        "commit-tree",
        snap.treeOid,
        "-p",
        snap.commitOid,
        "-m",
        "Hobotnica verification snapshot",
      ],
      {
        env: {
          GIT_AUTHOR_NAME: "Hobotnica",
          GIT_AUTHOR_EMAIL: "verification@hobotnica.local",
          GIT_COMMITTER_NAME: "Hobotnica",
          GIT_COMMITTER_EMAIL: "verification@hobotnica.local",
        },
      },
    )).trim();
    if (!isOid(commitOid)) return yield* unavailable;
    yield* run(cwd, ["update-ref", "refs/hobotnica/verify/" + commitOid, commitOid]);
    return commitOid;
  });

  const commonDirectory = Effect.fn("verificationGit.commonDirectory")(function* (cwd: string) {
    const directory = (yield* read(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])).replace(/\n$/, "");
    if (!path.isAbsolute(directory) || directory.includes("\n")) return yield* unavailable;
    return yield* fs.realPath(directory);
  });

  const commitTree = Effect.fn("verificationGit.commitTree")(function* (cwd: string, oid: string) {
    if (!isOid(oid)) return yield* unavailable;
    const tree = (yield* read(cwd, ["rev-parse", "--verify", oid + "^{tree}"])).trim();
    if (!isOid(tree)) return yield* unavailable;
    return tree;
  });

  const matchesCommit = Effect.fn("verificationGit.matchesCommit")(function* (
    cwd: string,
    snapshot: WorkspaceSnapshot,
  ) {
    if (snapshot.treeOid !== (yield* commitTree(cwd, snapshot.commitOid))) return false;
    const repositories = Object.entries(snapshot.submoduleOids);
    for (const [relative, module] of repositories) {
      const parent = repositories.findLast(([prefix]) => relative.startsWith(prefix + "/"));
      const parentCwd = parent === undefined ? cwd : path.join(cwd, parent[0]);
      const parentOid = parent?.[1].commitOid ?? snapshot.commitOid;
      const modulePath = parent === undefined ? relative : relative.slice(parent[0].length + 1);
      const link = yield* read(parentCwd, [
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        parentOid,
        "--",
        modulePath,
      ]);
      if (
        link !== `160000 commit ${module.commitOid}\t${modulePath}\0` ||
        module.treeOid !== (yield* commitTree(path.join(cwd, relative), module.commitOid))
      ) {
        return false;
      }
    }
    return true;
  });

  const exportSnapshot = Effect.fn("verificationGit.exportSnapshot")(function* (
    source: string,
    destination: string,
    snap: WorkspaceSnapshot,
  ) {
    const entries: ReadonlyArray<readonly [string, RepositorySnapshot]> = [
      [".", snap],
      ...Object.entries(snap.submoduleOids),
    ];
    for (const [relative, repo] of entries) {
      const cwd = path.join(destination, relative);
      const sourceCwd = path.join(source, relative);
      yield* fs.makeDirectory(cwd, { recursive: true });
      if ((yield* fs.realPath(cwd)) !== cwd) return yield* unavailable;
      const objectsPath = yield* readObjectsPath(sourceCwd);
      const objectFormat = (yield* read(sourceCwd, ["rev-parse", "--show-object-format"])).trim();
      if (objectFormat !== "sha1" && objectFormat !== "sha256") return yield* unavailable;
      yield* run(cwd, ["init", "--quiet", "--template=", `--object-format=${objectFormat}`]);
      yield* fs.writeFileString(
        path.join(cwd, ".git", "objects", "info", "alternates"),
        objectsPath + "\n",
      );
      yield* run(cwd, ["update-ref", "HEAD", repo.commitOid]);
      yield* run(cwd, ["read-tree", repo.treeOid]);
      yield* run(cwd, [...(yield* disableFilters(cwd)), "checkout-index", "--all"]);
    }
  });

  const diff = Effect.fn("verificationGit.diff")(function* (
    cwd: string,
    temporary: string,
    treeOid: string,
    recordedModules: WorkspaceSnapshot["submoduleOids"],
  ) {
    const { commitOid: headSha, submoduleOids: currentModules } = yield* snapshot(
      cwd,
      temporary,
      true,
    );
    // Git's ordinary worktree diff omits untracked files. Keep the index and new objects private.
    const tracked = yield* readTracked(cwd);
    const { treeOid: currentTree, gitOptions } = yield* scratchIndex(
      cwd,
      temporary,
      tracked,
      treeOid,
    );
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
    const [patch, names] = yield* Effect.all([
      run(cwd, [...args, treeOid, currentTree, "--"], {
        ...gitOptions,
        maxOutputBytes: diffLimit,
        outputMode: "truncate",
      }),
      run(cwd, [...args, "--name-only", "-z", treeOid, currentTree, "--"], {
        ...gitOptions,
        maxOutputBytes: fileListLimit,
        outputMode: "truncate",
      }),
    ]);
    const modulesChanged = [
      ...new Set([...Object.keys(recordedModules), ...Object.keys(currentModules)]),
    ].filter((relative) => {
      const before = recordedModules[relative];
      const after = currentModules[relative];
      return before?.commitOid !== after?.commitOid || before?.treeOid !== after?.treeOid;
    });
    const summary = modulesChanged
      .map((relative) => {
        const before = recordedModules[relative];
        const after = currentModules[relative];
        const describe = (repo: RepositorySnapshot | undefined) =>
          repo === undefined
            ? "unpopulated"
            : `HEAD ${repo.commitOid}, working tree ${repo.treeOid}`;
        return `Submodule ${JSON.stringify(relative)}
- ${describe(before)}
+ ${describe(after)}
`;
      })
      .join("\n");
    const changedFiles = [
      ...new Set([...modulesChanged, ...splitNullSeparatedGitStdoutPaths(names)]),
    ];
    const summaryBytes = Buffer.from(summary, "utf8");
    const patchBytes = Buffer.from(patch.stdout, "utf8");
    const patchLimit = Math.max(0, diffLimit - summaryBytes.length - (summary ? 1 : 0));
    const utf8 = new TextDecoder();
    const rendered = utf8.decode(patchBytes.subarray(0, patchLimit), { stream: true });
    const renderedSummary = new TextDecoder().decode(summaryBytes.subarray(0, diffLimit), {
      stream: true,
    });
    return {
      diff:
        rendered && renderedSummary
          ? `${rendered}\n${renderedSummary}`
          : rendered + renderedSummary,
      truncated:
        patch.stdoutTruncated ||
        patchBytes.length > patchLimit ||
        summaryBytes.length > diffLimit ||
        names.stdoutTruncated ||
        names.stdoutInvalidUtf8 === true ||
        changedFiles.length > 1024,
      treeOid,
      headSha,
      changedFiles: changedFiles.slice(0, 1024),
    };
  }, Effect.scoped);

  return { snapshot, pin, exportSnapshot, diff, commonDirectory, matchesCommit };
});
