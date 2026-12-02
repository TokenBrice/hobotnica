import { GitObjectId, type GitCommandError, type VcsError } from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { makeManagedGit } from "./managedGit.ts";

import type { VcsDriver } from "./VcsDriver.ts";
import { canonicalWorkspacePath, withWorkspaceLease } from "../workspace/workspaceLease.ts";

// Removes pins left behind by the removed verify gates feature. Nothing creates them anymore.
export class LegacyVerificationRefsError extends Schema.TaggedError<LegacyVerificationRefsError>()(
  "LegacyVerificationRefsError",
  { reason: Schema.Literal("repository_unavailable") },
) {}

const isOid = Schema.is(GitObjectId);
const unavailable = new LegacyVerificationRefsError({ reason: "repository_unavailable" });
const listLimit = 16 * 1024 * 1024;

const verificationRefPrefix = "refs/hobotnica/verify/";
const moduleStore = "hobotnica-verify-modules";
const author = "Hobotnica";
const email = "verification@hobotnica.local";
const subject = "Hobotnica verification snapshot";
const graceMs = 7 * 24 * 60 * 60 * 1_000;

type ExecuteGit = VcsDriver["Service"]["execute"];

export const make = Effect.fn("legacyVerificationRefs.make")(function* (git: {
  readonly execute: (
    input: Parameters<ExecuteGit>[0],
  ) => Effect.Effect<Effect.Success<ReturnType<ExecuteGit>>, VcsError | GitCommandError>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { run } = yield* makeManagedGit(git.execute, "legacyVerificationRefs", true);
  const read = (cwd: string, args: ReadonlyArray<string>, options?: Parameters<typeof run>[2]) =>
    run(cwd, args, options).pipe(
      Effect.flatMap((result) =>
        result.stdoutTruncated || result.stdoutInvalidUtf8
          ? Effect.fail(unavailable)
          : Effect.succeed(result.stdout),
      ),
    );
  const repositoryArgs = (directory: string, args: ReadonlyArray<string>) => [
    `--git-dir=${directory}`,
    ...args,
  ];

  const commonDirectory = Effect.fn("legacyVerificationRefs.commonDirectory")(function* (
    cwd: string,
  ) {
    const directory = (yield* read(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])).replace(/\n$/, "");
    if (!path.isAbsolute(directory) || directory.includes("\n")) return yield* unavailable;
    return yield* fs.realPath(directory);
  });

  const gitlinks = (entries: string) =>
    entries
      .split("\0")
      .flatMap((entry) =>
        entry.startsWith("160000 ") && entry.includes("\t")
          ? [entry.slice(entry.indexOf("\t") + 1)]
          : [],
      );

  const findOrphanCandidates = Effect.fn("legacyVerificationRefs.findOrphanCandidates")(function* (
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
      { maxOutputBytes: listLimit },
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

  const deletePin = Effect.fn("legacyVerificationRefs.deletePin")(function* (
    directory: string,
    oid: string,
  ) {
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

  const prune = Effect.fn("legacyVerificationRefs.prune")(function* (
    directory: string,
    now: number,
  ) {
    const initial = yield* findOrphanCandidates(directory, now);
    if (initial.length === 0) return [];
    return yield* withWorkspaceLease(
      yield* canonicalWorkspacePath(fs, path, directory),
      Effect.gen(function* () {
        const removed: string[] = [];
        for (const oid of yield* findOrphanCandidates(directory, now)) {
          if (yield* deletePin(directory, oid)) removed.push(verificationRefPrefix + oid);
        }
        return removed;
      }),
    );
  });

  const repositoryDirectories = Effect.fn("legacyVerificationRefs.repositoryDirectories")(
    function* (cwd: string) {
      const root = yield* commonDirectory(cwd);
      const found = new Set([root]);
      const directoryEntries = (directory: string) =>
        fs
          .readDirectory(directory)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
      const metadata = Effect.fn("legacyVerificationRefs.moduleMetadata")(function* (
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

      const populated = Effect.fn("legacyVerificationRefs.populatedRepositories")(function* (
        checkout: string,
        depth: number,
      ): Effect.fn.Return<void, LegacyVerificationRefsError> {
        if (depth >= 16 || found.size >= 512) return;
        yield* Effect.gen(function* () {
          const tracked = yield* read(checkout, ["ls-files", "--stage", "-z"], {
            maxOutputBytes: listLimit,
          });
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
        }).pipe(Effect.mapError(() => unavailable));
      });
      // A bare project has no checkout index.
      if ((yield* read(cwd, ["rev-parse", "--is-inside-work-tree"])).trim() === "true") {
        const checkout = (yield* read(cwd, ["rev-parse", "--show-toplevel"])).trimEnd();
        if (path.isAbsolute(checkout)) yield* populated(yield* fs.realPath(checkout), 0);
      }
      return [...found];
    },
  );

  return { repositoryDirectories, prune };
});
