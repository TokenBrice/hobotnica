import {
  VerifyGateGitOid,
  type VerifyGateSubmodulePins,
  type VerifyGateResult,
  type GitCommandError,
  type VcsError,
} from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as Clock from "effect/Clock";
import * as Hex from "effect/encoding/Hex";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { makeManagedGit } from "./managedGit.ts";

import { parseReviewNumstat, splitNullSeparatedGitStdoutPaths } from "./GitVcsDriverCore.ts";
import type { VcsDriver } from "./VcsDriver.ts";
import { canonicalWorkspacePath, withWorkspaceLease } from "../workspace/workspaceLease.ts";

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

const verificationRefPrefix = "refs/hobotnica/verify/";
const moduleStore = "hobotnica-verify-modules";
const author = "Hobotnica";
const email = "verification@hobotnica.local";
const subject = "Hobotnica verification snapshot";
const graceMs = 7 * 24 * 60 * 60 * 1_000;

type ExecuteGit = VcsDriver["Service"]["execute"];

export const make = Effect.fn("verificationGit.make")(function* (git: {
  readonly execute: (
    input: Parameters<ExecuteGit>[0],
  ) => Effect.Effect<Effect.Success<ReturnType<ExecuteGit>>, VcsError | GitCommandError>;
}) {
  const digest = yield* Digest.Digest;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { run, disableFilters } = yield* makeManagedGit(git.execute, "verificationGit", true);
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

  const commonDirectory = Effect.fn("verificationGit.commonDirectory")(function* (cwd: string) {
    const directory = (yield* read(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])).replace(/\n$/, "");
    if (!path.isAbsolute(directory) || directory.includes("\n")) return yield* unavailable;
    return yield* fs.realPath(directory);
  });

  const repositoryArgs = (directory: string, args: ReadonlyArray<string>) => [
    `--git-dir=${directory}`,
    ...args,
  ];

  const readPinCommit = Effect.fn("verificationGit.readPinCommit")(function* (
    directory: string,
    snapshot: RepositorySnapshot,
    date: string,
  ) {
    const commitOid = (yield* read(
      directory,
      repositoryArgs(directory, [
        "-c",
        "commit.gpgsign=false",
        "commit-tree",
        snapshot.treeOid,
        "-p",
        snapshot.commitOid,
        "-m",
        subject,
      ]),
      {
        env: {
          GIT_AUTHOR_NAME: author,
          GIT_AUTHOR_EMAIL: email,
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_NAME: author,
          GIT_COMMITTER_EMAIL: email,
          GIT_COMMITTER_DATE: date,
        },
      },
    )).trim();
    if (!isOid(commitOid)) return yield* unavailable;
    yield* run(
      directory,
      repositoryArgs(directory, [
        "update-ref",
        "--no-deref",
        verificationRefPrefix + commitOid,
        commitOid,
      ]),
    );
    return commitOid;
  });

  const moduleDirectoryHash = (directory: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(directory)).pipe(Effect.map(Hex.encode));

  const withRepositories = <A, E, R>(
    directories: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ) =>
    Effect.forEach(directories, (directory) => canonicalWorkspacePath(fs, path, directory)).pipe(
      Effect.flatMap((canonical) =>
        [...new Set(canonical)]
          .sort()
          .reduceRight((work, directory) => withWorkspaceLease(directory, work), effect),
      ),
    );

  const pin = Effect.fn("verificationGit.pin")(function* <A, E, R>(
    cwd: string,
    snap: WorkspaceSnapshot,
    publish: (pins: {
      readonly commitOid: string;
      readonly submodulePins: VerifyGateSubmodulePins;
    }) => Effect.Effect<A, E, R>,
  ) {
    const root = yield* commonDirectory(cwd);
    yield* assertNotStockT3Home(root);
    const modules = yield* Effect.forEach(
      Object.entries(snap.submoduleOids),
      ([relative, snapshot]) =>
        Effect.gen(function* () {
          const directory = yield* commonDirectory(path.join(cwd, relative));
          yield* assertNotStockT3Home(directory);
          const commonDirHash = yield* moduleDirectoryHash(directory);
          return {
            relative,
            snapshot,
            directory,
            commonDirHash,
            retained: path.join(root, moduleStore, commonDirHash),
          };
        }),
    );
    return yield* withRepositories(
      [root, ...modules.flatMap(({ directory, retained }) => [directory, retained])],
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const date = `@${Math.floor(now / 1000)} +0000`;
        const commitOid = yield* readPinCommit(root, snap, date);
        const submodulePins = yield* Effect.forEach(
          modules,
          ({ relative, snapshot, directory, commonDirHash, retained }) =>
            Effect.gen(function* () {
              const pinCommitOid = yield* readPinCommit(directory, snapshot, date);
              // A linked checkout's private submodule Git directory disappears with the checkout.
              yield* assertNotStockT3Home(retained);
              const parent = path.dirname(retained);
              yield* fs.makeDirectory(parent, { recursive: true });
              if ((yield* fs.realPath(parent)) !== parent) return yield* submoduleUnavailable;
              yield* fs.makeDirectory(retained, { recursive: true });
              if ((yield* fs.realPath(retained)) !== retained) return yield* submoduleUnavailable;
              const format = pinCommitOid.length === 64 ? "sha256" : "sha1";
              yield* run(retained, [
                "init",
                "--quiet",
                "--bare",
                "--template=",
                `--object-format=${format}`,
              ]);
              const ref = verificationRefPrefix + pinCommitOid;
              yield* run(
                retained,
                repositoryArgs(retained, [
                  "-c",
                  "protocol.allow=never",
                  "-c",
                  "protocol.file.allow=always",
                  "-c",
                  "uploadpack.packObjectsHook=",
                  "fetch",
                  "--no-tags",
                  "--no-recurse-submodules",
                  "--no-write-fetch-head",
                  "--no-auto-maintenance",
                  "--",
                  directory,
                  `${ref}:${ref}`,
                ]),
                { timeoutMs: 120_000 },
              );
              return [relative, { pinCommitOid, commonDirHash }] as const;
            }).pipe(Effect.mapError(() => submoduleUnavailable)),
        );
        return yield* publish({
          commitOid,
          submodulePins: Object.fromEntries(submodulePins),
        });
      }),
    );
  });

  const resolveSubmodulePin = Effect.fn("verificationGit.resolveSubmodulePin")(function* (
    cwd: string,
    pin: VerifyGateSubmodulePins[string],
  ) {
    const root = yield* commonDirectory(cwd);
    if (!/^[0-9a-f]{64}$/.test(pin.commonDirHash) || !isOid(pin.pinCommitOid))
      return yield* submoduleUnavailable;
    const directory = path.join(root, moduleStore, pin.commonDirHash);
    if ((yield* fs.realPath(directory)) !== directory) return yield* submoduleUnavailable;
    const oid = (yield* read(
      directory,
      repositoryArgs(directory, [
        "rev-parse",
        "--verify",
        verificationRefPrefix + pin.pinCommitOid,
      ]),
    )).trim();
    if (oid !== pin.pinCommitOid) return yield* submoduleUnavailable;
    return directory;
  });

  const findOrphanCandidates = Effect.fn("verificationGit.findOrphanCandidates")(function* (
    directory: string,
    now: number,
  ) {
    const fields = [
      "refname",
      "objectname",
      "objecttype",
      "symref",
      "committerdate:unix",
      "committername",
      "committeremail",
      "authorname",
      "authoremail",
      "subject",
      "parent",
    ];
    const refs = yield* read(
      directory,
      repositoryArgs(directory, [
        "for-each-ref",
        "--format=" + fields.map((field) => `%(${field})`).join("%00"),
        verificationRefPrefix,
      ]),
      { maxOutputBytes: indexListLimit },
    );
    return refs.split("\n").flatMap((line) => {
      const [
        ref,
        oid,
        type,
        symref,
        time,
        committer,
        commitEmail,
        authorName,
        authorEmail,
        title,
        parent,
      ] = line.split("\0");
      return oid !== undefined &&
        isOid(oid) &&
        ref === verificationRefPrefix + oid &&
        type === "commit" &&
        symref === "" &&
        time !== undefined &&
        /^[0-9]+$/.test(time) &&
        now - Number(time) * 1000 > graceMs &&
        title === subject &&
        committer === author &&
        authorName === author &&
        commitEmail === `<${email}>` &&
        authorEmail === commitEmail &&
        isOid(parent)
        ? [oid]
        : [];
    });
  });

  const deletePin = Effect.fn("verificationGit.deletePin")(function* (
    directory: string,
    oid: string,
  ) {
    if (!isOid(oid)) return false;
    yield* assertNotStockT3Home(directory);
    const result = yield* run(
      directory,
      repositoryArgs(directory, [
        "update-ref",
        "-d",
        "--no-deref",
        verificationRefPrefix + oid,
        oid,
      ]),
      { allowNonZeroExit: true },
    );
    return result.exitCode === 0;
  });

  const prune = Effect.fn("verificationGit.prune")(function* <E, R>(
    directory: string,
    now: number,
    retain: Effect.Effect<ReadonlySet<string> | null, E, R>,
  ) {
    const initial = yield* findOrphanCandidates(directory, now);
    if (initial.length === 0) return [];
    return yield* withWorkspaceLease(
      yield* canonicalWorkspacePath(fs, path, directory),
      Effect.gen(function* () {
        const protectedOids = yield* retain;
        if (protectedOids === null) return [];
        const removed: string[] = [];
        for (const oid of yield* findOrphanCandidates(directory, now)) {
          if (!protectedOids.has(oid) && (yield* deletePin(directory, oid)))
            removed.push(verificationRefPrefix + oid);
        }
        return removed;
      }),
    );
  });

  const repositoryDirectories = Effect.fn("verificationGit.repositoryDirectories")(function* (
    cwd: string,
  ) {
    const root = yield* commonDirectory(cwd);
    const found = new Set([root]);
    const directoryEntries = (directory: string) =>
      fs
        .readDirectory(directory)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
    const metadata = Effect.fn("verificationGit.moduleMetadata")(function* (
      directory: string,
      depth: number,
    ): Effect.fn.Return<void, Effect.Error<ReturnType<typeof fs.realPath>>> {
      if (depth >= 32 || found.size >= 512) return;
      for (const name of yield* directoryEntries(directory)) {
        if (found.size >= 512) return;
        const entry = path.join(directory, name);
        const type = yield* fs.stat(entry);
        if (type.type !== "Directory" || (yield* fs.realPath(entry)) !== entry) continue;
        if (
          (yield* fs.exists(path.join(entry, "HEAD"))) &&
          (yield* fs.exists(path.join(entry, "objects")))
        ) {
          found.add(entry);
          yield* metadata(path.join(entry, "modules"), depth + 1);
        } else {
          yield* metadata(entry, depth + 1);
        }
      }
    });
    const admin = (yield* read(cwd, ["rev-parse", "--absolute-git-dir"])).trimEnd();
    yield* metadata(path.join(root, "modules"), 0);
    if (path.isAbsolute(admin) && admin !== root) yield* metadata(path.join(admin, "modules"), 0);
    yield* metadata(path.join(root, moduleStore), 0);

    const populated = Effect.fn("verificationGit.populatedRepositories")(function* (
      checkout: string,
      depth: number,
    ): Effect.fn.Return<void, VerificationGitError> {
      if (depth >= 16 || found.size >= 512) return;
      yield* Effect.gen(function* () {
        const tracked = yield* readTracked(checkout);
        for (const relative of new Set(gitlinks(tracked))) {
          if (found.size >= 512) return;
          const child = path.join(checkout, relative);
          if (
            path.relative(checkout, child) !== relative.split("/").join(path.sep) ||
            !(yield* fs.exists(path.join(child, ".git"))) ||
            (yield* fs.realPath(child)) !== child
          )
            continue;
          found.add(yield* commonDirectory(child));
          yield* populated(child, depth + 1);
        }
      }).pipe(Effect.mapError(() => submoduleUnavailable));
    });
    // A bare project has no checkout index.
    if ((yield* read(cwd, ["rev-parse", "--is-inside-work-tree"])).trim() === "true") {
      const checkout = (yield* read(cwd, ["rev-parse", "--show-toplevel"])).trimEnd();
      if (path.isAbsolute(checkout)) yield* populated(yield* fs.realPath(checkout), 0);
    }
    return [...found];
  });

  const commitTree = Effect.fn("verificationGit.commitTree")(function* (cwd: string, oid: string) {
    if (!isOid(oid)) return yield* unavailable;
    const tree = (yield* read(cwd, ["rev-parse", "--verify", oid + "^{tree}"])).trim();
    if (!isOid(tree)) return yield* unavailable;
    return tree;
  });

  const restorePinDirectories = (commonDir: string, pins: VerifyGateSubmodulePins) =>
    Object.values(pins).map(({ commonDirHash }) =>
      path.join(commonDir, moduleStore, commonDirHash),
    );

  const restoreHead = Effect.fn("verificationGit.restoreHead")(function* (
    cwd: string,
    recordedHead: string,
  ) {
    const headOid = yield* head(cwd);
    const ref = yield* run(cwd, ["symbolic-ref", "--quiet", "HEAD"], { allowNonZeroExit: true });
    if (ref.exitCode > 1) return yield* unavailable;
    return {
      headOid,
      headRef: ref.exitCode === 0 ? ref.stdout.trim() : null,
      indexTreeOid: yield* commitTree(cwd, recordedHead),
    };
  });

  const checkRestorePin = Effect.fn("verificationGit.checkRestorePin")(function* (
    directory: string,
    pin: string,
    expected: RepositorySnapshot,
  ) {
    if (!isOid(pin) || (yield* fs.realPath(directory)) !== directory) return yield* unavailable;
    const ref = verificationRefPrefix + pin;
    const gitDir = (args: ReadonlyArray<string>) => repositoryArgs(directory, args);
    const symref = yield* run(directory, gitDir(["symbolic-ref", "-q", ref]), {
      allowNonZeroExit: true,
    });
    if (
      symref.exitCode !== 1 ||
      (yield* read(directory, gitDir(["show-ref", "--verify", "--hash", ref]))).trim() !== pin ||
      (yield* read(directory, gitDir(["cat-file", "-t", pin]))).trim() !== "commit" ||
      (yield* read(directory, gitDir(["rev-list", "--parents", "-n1", pin]))).trim() !==
        `${pin} ${expected.commitOid}` ||
      (yield* read(directory, gitDir(["rev-parse", "--verify", pin + "^{tree}"]))).trim() !==
        expected.treeOid
    ) {
      return yield* unavailable;
    }
  });

  const verifyRestoreSubmodule = Effect.fn("verificationGit.verifyRestoreSubmodule")(function* (
    root: string,
    commonDir: string,
    pin: VerifyGateSubmodulePins[string],
    expected: RepositorySnapshot,
  ) {
    if ((yield* moduleDirectoryHash(commonDir)) !== pin.commonDirHash)
      return yield* submoduleUnavailable;
    const retained = path.join(root, moduleStore, pin.commonDirHash);
    yield* checkRestorePin(retained, pin.pinCommitOid, expected);
    const localTree = (yield* read(
      commonDir,
      repositoryArgs(commonDir, ["rev-parse", "--verify", pin.pinCommitOid + "^{tree}"]),
    )).trim();
    if (localTree !== expected.treeOid) return yield* submoduleUnavailable;
  });

  const restoreTree = Effect.fn("verificationGit.restoreTree")(function* (
    cwd: string,
    gitDir: string,
    tree: string,
    exclusions: ReadonlyArray<string>,
  ) {
    if (exclusions.length === 0) return tree;
    const scratch = yield* fs.makeTempDirectoryScoped({
      directory: gitDir,
      prefix: "hobotnica-green-",
    });
    const options = { env: { GIT_INDEX_FILE: path.join(scratch, "index") } };
    const entries = yield* readTree(cwd, tree);
    const modules = new Set(gitlinks(entries));
    const direct = exclusions.filter((entry) => modules.has(entry));
    for (const entry of exclusions) {
      if (!modules.has(entry) && !direct.some((parent) => entry.startsWith(parent + "/"))) {
        return yield* submoduleUnavailable;
      }
    }
    yield* run(cwd, ["-c", "core.sparseCheckout=false", "read-tree", tree], options);
    yield* run(cwd, ["update-index", "--force-remove", "-z", "--stdin"], {
      ...options,
      stdin: direct.join("\0") + "\0",
    });
    const result = (yield* read(cwd, ["write-tree"], options)).trim();
    if (!isOid(result)) return yield* unavailable;
    return result;
  }, Effect.scoped);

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

  const readDiff = Effect.fn("verificationGit.diff")(function* (
    cwd: string,
    temporary: string,
    treeOid: string,
    recordedModules: WorkspaceSnapshot["submoduleOids"],
    filePath?: string,
    includeStats = false,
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
    const args = ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-color"];
    const pathspec = filePath === undefined ? [] : [filePath];
    const [patch, names] = yield* Effect.all([
      run(cwd, [...args, treeOid, currentTree, "--", ...pathspec], {
        ...gitOptions,
        maxOutputBytes: diffLimit,
        outputMode: "truncate",
      }),
      run(
        cwd,
        [
          ...args,
          includeStats ? "--numstat" : "--name-only",
          "-z",
          treeOid,
          currentTree,
          "--",
          ...pathspec,
        ],
        {
          ...gitOptions,
          maxOutputBytes: fileListLimit,
          outputMode: "truncate",
        },
      ),
    ]);
    const modulesChanged = [
      ...new Set([...Object.keys(recordedModules), ...Object.keys(currentModules)]),
    ].filter((relative) => {
      if (filePath !== undefined && relative !== filePath) return false;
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
    const stats = includeStats
      ? parseReviewNumstat(names.stdout.slice(0, names.stdout.lastIndexOf("\0") + 1))
      : [];
    const changedFiles = [
      ...new Set([
        ...modulesChanged,
        ...(includeStats ? stats.map(({ path }) => path) : splitNullSeparatedGitStdoutPaths(names)),
      ]),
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
      stats: stats.slice(0, 1024),
    };
  }, Effect.scoped);

  const mutation = Effect.fn("verificationGit.mutation")(function* (
    cwd: string,
    before: WorkspaceSnapshot,
    after: WorkspaceSnapshot,
  ): Effect.fn.Return<Required<Pick<VerifyGateResult, "mutationDetail" | "mutatedFiles">>> {
    const modules = [
      ...new Set([...Object.keys(before.submoduleOids), ...Object.keys(after.submoduleOids)]),
    ].filter((relative) => {
      const previous = before.submoduleOids[relative];
      const current = after.submoduleOids[relative];
      return previous?.commitOid !== current?.commitOid || previous?.treeOid !== current?.treeOid;
    });
    const names =
      before.treeOid === after.treeOid
        ? []
        : yield* run(
            cwd,
            [
              "diff",
              "--no-ext-diff",
              "--no-textconv",
              "--name-only",
              "-z",
              before.treeOid,
              after.treeOid,
              "--",
            ],
            { maxOutputBytes: fileListLimit, outputMode: "truncate" },
          ).pipe(
            Effect.map(splitNullSeparatedGitStdoutPaths),
            Effect.orElseSucceed(() => []),
          );
    return {
      mutatedFiles: [...new Set([...modules, ...names])].slice(0, 50),
      mutationDetail: modules.some(
        (relative) =>
          before.submoduleOids[relative]?.commitOid === after.submoduleOids[relative]?.commitOid,
      )
        ? "dirty_submodules"
        : before.treeOid === after.treeOid && modules.length === 0
          ? "commit_only"
          : "working_tree_changed",
    };
  });

  const diff = (...args: Parameters<typeof readDiff>) =>
    commonDirectory(args[0]).pipe(
      Effect.flatMap((directory) => withWorkspaceLease(directory, readDiff(...args))),
    );

  return {
    snapshot,
    mutation,
    pin,
    exportSnapshot,
    diff,
    commonDirectory,
    matchesCommit,
    repositoryDirectories,
    prune,
    resolveSubmodulePin,
    restorePinDirectories,
    restoreHead,
    verifyRestoreRoot: checkRestorePin,
    verifyRestoreSubmodule,
    restoreTree,
  };
});
