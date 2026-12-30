#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { fromYaml } from "@hobotnica/shared/schemaYaml";

import { referenceRepos, type ReferenceRepo } from "./lib/reference-repos.ts";

export interface ReferenceRepoSyncOptions {
  readonly rootDir?: string | undefined;
  readonly repoId?: string | undefined;
  readonly latest?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  /** Replace a `.repos` symlink with a private directory before syncing. */
  readonly unlink?: boolean | undefined;
}

export interface ReferenceRepoSyncPlan {
  readonly repo: ReferenceRepo;
  readonly ref: string;
  /** `git clone` arguments, without the destination directory. */
  readonly cloneArgs: ReadonlyArray<string>;
}

export class ReferenceRepoSelectionError extends Schema.TaggedError<ReferenceRepoSelectionError>()(
  "ReferenceRepoSelectionError",
  {
    repoId: Schema.String,
    expectedRepoIds: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Unknown reference repo "${this.repoId}". Expected one of: ${this.expectedRepoIds.join(", ")}.`;
  }
}

export class ReferenceRepoVersionSourceError extends Schema.TaggedError<ReferenceRepoVersionSourceError>()(
  "ReferenceRepoVersionSourceError",
  {
    operation: Schema.Literals(["read", "parse"]),
    repoId: Schema.String,
    sourcePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Reference repo "${this.repoId}" version source operation "${this.operation}" failed for ${this.sourcePath}.`;
  }
}

export class ReferenceRepoVersionResolutionError extends Schema.TaggedError<ReferenceRepoVersionResolutionError>()(
  "ReferenceRepoVersionResolutionError",
  {
    repoId: Schema.String,
    sourcePath: Schema.String,
    packageVersionPath: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `No version was found for reference repo "${this.repoId}" at ${this.sourcePath}:${this.packageVersionPath.join(".")}.`;
  }
}

export class ReferenceRepoGitError extends Schema.TaggedError<ReferenceRepoGitError>()(
  "ReferenceRepoGitError",
  {
    operation: Schema.Literals(["spawn", "communicate", "exit"]),
    repoId: Schema.String,
    command: Schema.String,
    ref: Schema.String,
    cwd: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    stderr: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const detail = this.stderr ? `: ${this.stderr.trim()}` : "";
    return `git ${this.command} for reference repo "${this.repoId}" at ${this.ref} failed during "${this.operation}"${detail}`;
  }
}

export class ReferenceRepoFileSystemError extends Schema.TaggedError<ReferenceRepoFileSystemError>()(
  "ReferenceRepoFileSystemError",
  {
    repoId: Schema.String,
    prefix: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Replacing ${this.prefix} for reference repo "${this.repoId}" failed.`;
  }
}

export class ReferenceRepoSharedCheckoutError extends Schema.TaggedError<ReferenceRepoSharedCheckoutError>()(
  "ReferenceRepoSharedCheckoutError",
  {
    reposDir: Schema.String,
    linkTarget: Schema.String,
  },
) {
  override get message(): string {
    return `Refusing to sync reference repos: ${this.reposDir} is a symlink to ${this.linkTarget}, and syncing through it would change the files every checkout sharing that link sees. Sync in the checkout whose .repos is a real directory, or pass --unlink to replace the symlink with a private directory for this checkout.`;
  }
}

export type ReferenceRepoSyncError =
  | ReferenceRepoSelectionError
  | ReferenceRepoVersionSourceError
  | ReferenceRepoVersionResolutionError
  | ReferenceRepoGitError
  | ReferenceRepoFileSystemError
  | ReferenceRepoSharedCheckoutError;

const decodeJsonSource = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeYamlSource = Schema.decodeEffect(fromYaml(Schema.Unknown));

const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

function readNestedString(input: unknown, keys: ReadonlyArray<string>): string | undefined {
  let value = input;
  for (const key of keys) {
    if (typeof value !== "object" || value === null || !(key in value)) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function decodeVersionSource(
  repo: ReferenceRepo,
  sourcePath: string,
  content: string,
): Effect.Effect<unknown, ReferenceRepoSyncError> {
  const decode =
    repo.versionSourcePath.endsWith(".yaml") || repo.versionSourcePath.endsWith(".yml")
      ? decodeYamlSource
      : decodeJsonSource;
  return decode(content).pipe(
    Effect.mapError(
      (cause) =>
        new ReferenceRepoVersionSourceError({
          operation: "parse",
          repoId: repo.id,
          sourcePath,
          cause,
        }),
    ),
  );
}

function getSelectedRepos(
  repoId: string | undefined,
): Effect.Effect<ReadonlyArray<ReferenceRepo>, ReferenceRepoSyncError> {
  if (!repoId) {
    return Effect.succeed(referenceRepos);
  }

  const repo = referenceRepos.find((candidate) => candidate.id === repoId);
  return repo
    ? Effect.succeed([repo])
    : Effect.fail(
        new ReferenceRepoSelectionError({
          repoId,
          expectedRepoIds: referenceRepos.map((candidate) => candidate.id),
        }),
      );
}

export const resolveReferenceRepoRef = Effect.fn("resolveReferenceRepoRef")(function* (
  repo: ReferenceRepo,
  rootDir: string,
  latest: boolean,
) {
  if (latest) {
    return repo.latestRef;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const versionSourcePath = path.join(rootDir, repo.versionSourcePath);
  const versionSourceContent = yield* fs.readFileString(versionSourcePath).pipe(
    Effect.mapError(
      (cause) =>
        new ReferenceRepoVersionSourceError({
          operation: "read",
          repoId: repo.id,
          sourcePath: versionSourcePath,
          cause,
        }),
    ),
  );
  const versionSource = yield* decodeVersionSource(repo, versionSourcePath, versionSourceContent);
  const version = readNestedString(versionSource, repo.packageVersionPath);

  if (!version) {
    return yield* new ReferenceRepoVersionResolutionError({
      repoId: repo.id,
      sourcePath: versionSourcePath,
      packageVersionPath: repo.packageVersionPath,
    });
  }

  return `${repo.versionTagPrefix}${version}`;
});

/**
 * Shallow-clone the upstream ref into a temp dir and move its files into the ignored `.repos/<id>`.
 * Never fetch upstream into this repo: its tags and shallow boundaries break `git fetch`.
 */
export const planReferenceRepoSync = Effect.fn("planReferenceRepoSync")(function* (
  repo: ReferenceRepo,
  rootDir: string,
  latest: boolean,
) {
  const ref = yield* resolveReferenceRepoRef(repo, rootDir, latest);

  return {
    repo,
    ref,
    cloneArgs: [
      "clone",
      "--quiet",
      "--depth=1",
      "--no-tags",
      "--single-branch",
      `--branch=${ref}`,
      repo.repository,
    ],
  } satisfies ReferenceRepoSyncPlan;
});

const runGit = Effect.fn("runGit")(function* (
  plan: ReferenceRepoSyncPlan,
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const errorContext = {
    repoId: plan.repo.id,
    command: args[0] ?? "",
    ref: plan.ref,
    cwd,
  } as const;
  const child = yield* spawner
    .spawn(ChildProcess.make("git", [...args], { cwd }))
    .pipe(
      Effect.mapError(
        (cause) => new ReferenceRepoGitError({ ...errorContext, operation: "spawn", cause }),
      ),
    );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) => new ReferenceRepoGitError({ ...errorContext, operation: "communicate", cause }),
    ),
  );

  if (exitCode !== 0) {
    return yield* new ReferenceRepoGitError({
      ...errorContext,
      operation: "exit",
      exitCode,
      stderr,
    });
  }

  return stdout;
});

const readReposLink = Effect.fn("readReposLink")(function* (reposDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(reposDir).pipe(
    Effect.asSome,
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
  );
  return Option.isSome(info) && info.value.type === "SymbolicLink"
    ? Option.some(yield* fs.readLink(reposDir))
    : Option.none<string>();
});

/**
 * Worktree setup may link `.repos` to the project root's copy at any time, and writing through the
 * link would replace that checkout's files. A non-recursive create fails rather than following a
 * link that appeared since the last check.
 */
const claimPrivateReposDir = Effect.fn("claimPrivateReposDir")(function* (reposDir: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .makeDirectory(reposDir)
    .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void));
  return yield* readReposLink(reposDir);
});

const toFileSystemError = (repo: ReferenceRepo) => (cause: unknown) =>
  new ReferenceRepoFileSystemError({ repoId: repo.id, prefix: repo.prefix, cause });

const cloneInto = Effect.fn("cloneInto")(function* (
  rootDir: string,
  plan: ReferenceRepoSyncPlan,
  checkout: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* runGit(plan, rootDir, [...plan.cloneArgs, checkout]);
  const commit = (yield* runGit(plan, checkout, ["rev-parse", "HEAD"])).trim();
  yield* fs
    .remove(path.join(checkout, ".git"), { recursive: true })
    .pipe(Effect.mapError(toFileSystemError(plan.repo)));
  return commit;
});

export const replacePathAtomically = Effect.fn("sync-reference-repos.replacePathAtomically")(
  function* (source: string, target: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const exists = yield* fs.lstat(target).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    );
    if (!exists) {
      yield* fs.rename(source, target);
      return;
    }

    yield* Effect.scoped(
      Effect.gen(function* () {
        const backupDir = yield* fs.makeTempDirectoryScoped({
          directory: path.dirname(target),
          prefix: `.${path.basename(target)}-backup-`,
        });
        const backup = path.join(backupDir, path.basename(target));
        yield* fs.rename(target, backup);
        yield* fs
          .rename(source, target)
          .pipe(Effect.tapError(() => fs.rename(backup, target).pipe(Effect.ignore)));
        yield* fs.remove(backup, { recursive: true, force: true });
      }),
    );
  },
);

const applyReferenceRepoSync = Effect.fn("applyReferenceRepoSync")(function* (
  rootDir: string,
  plan: ReferenceRepoSyncPlan,
  unlink: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repo } = plan;
  const target = path.join(rootDir, repo.prefix);
  const reposDir = path.dirname(target);
  const mapFsError = Effect.mapError(toFileSystemError(repo));

  const link = yield* claimPrivateReposDir(reposDir).pipe(mapFsError);
  if (Option.isSome(link)) {
    if (!unlink) {
      return yield* new ReferenceRepoSharedCheckoutError({ reposDir, linkTarget: link.value });
    }
    // Stage the whole private `.repos` next to the link first, so a failed clone leaves the link intact.
    const stagingDir = yield* fs
      .makeTempDirectoryScoped({ directory: path.dirname(reposDir), prefix: ".repos-unlink-" })
      .pipe(mapFsError);
    const staged = path.join(stagingDir, path.basename(reposDir));
    const checkout = path.join(staged, path.relative(reposDir, target));
    yield* fs.makeDirectory(path.dirname(checkout), { recursive: true }).pipe(mapFsError);
    const commit = yield* cloneInto(rootDir, plan, checkout);
    yield* replacePathAtomically(staged, reposDir).pipe(mapFsError);
    yield* Console.log(
      `Replaced the ${reposDir} symlink to ${link.value} with a private directory.`,
    );
    yield* Console.log(`Synced ${repo.prefix} to ${plan.ref} (${commit.slice(0, 12)}).`);
    return;
  }

  // Clone next to the target so a rename moves it into place: same filesystem, and
  // relative symlinks stay relative (`fs.copy` rewrites them to absolute temp paths).
  const tempDir = yield* fs
    .makeTempDirectoryScoped({ directory: reposDir, prefix: `.sync-${repo.id}-` })
    .pipe(mapFsError);
  const checkout = path.join(tempDir, "checkout");
  const commit = yield* cloneInto(rootDir, plan, checkout);
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* replacePathAtomically(checkout, target);
  }).pipe(mapFsError);

  yield* Console.log(`Synced ${repo.prefix} to ${plan.ref} (${commit.slice(0, 12)}).`);
});

export const syncReferenceRepos = Effect.fn("syncReferenceRepos")(function* (
  options: ReferenceRepoSyncOptions = {},
) {
  const path = yield* Path.Path;
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const repos = yield* getSelectedRepos(options.repoId);
  const unlink = options.unlink ?? false;
  const dryRun = options.dryRun ?? false;

  // Refuse before planning so `--dry-run` fails exactly where the real run would.
  for (const repo of repos) {
    const reposDir = path.dirname(path.join(rootDir, repo.prefix));
    const link = yield* readReposLink(reposDir).pipe(Effect.mapError(toFileSystemError(repo)));
    if (Option.isNone(link)) continue;
    if (!unlink) {
      return yield* new ReferenceRepoSharedCheckoutError({ reposDir, linkTarget: link.value });
    }
    if (dryRun) {
      yield* Console.log(
        `Would replace the ${reposDir} symlink to ${link.value} with a private directory.`,
      );
    }
  }

  const plans: Array<ReferenceRepoSyncPlan> = [];
  for (const repo of repos) {
    const plan = yield* planReferenceRepoSync(repo, rootDir, options.latest ?? false);
    plans.push(plan);
    yield* Console.log(`Syncing ${repo.id} from ${plan.ref} (shallow clone, no history).`);
    if (!dryRun) {
      yield* applyReferenceRepoSync(rootDir, plan, unlink).pipe(Effect.scoped);
    }
  }

  return plans;
});

export const syncReferenceReposCommand = Command.make(
  "sync-reference-repos",
  {
    repo: Flag.String("repo").pipe(
      Flag.withDescription("Sync only the named reference repo. Defaults to all configured repos."),
      Flag.optional,
    ),
    latest: Flag.Boolean("latest").pipe(
      Flag.withDescription(
        "Sync each repo from its latest branch instead of the installed version.",
      ),
      Flag.withDefault(false),
    ),
    root: Flag.String("root").pipe(
      Flag.withDescription("Workspace root used to resolve versions and .repos/ prefixes."),
      Flag.optional,
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Print the planned syncs without cloning."),
      Flag.withDefault(false),
    ),
    unlink: Flag.Boolean("unlink").pipe(
      Flag.withDescription(
        "Replace a .repos symlink with a private directory for this checkout instead of refusing.",
      ),
      Flag.withDefault(false),
    ),
  },
  ({ repo, latest, root, dryRun, unlink }) =>
    syncReferenceRepos({
      repoId: Option.getOrUndefined(repo),
      rootDir: Option.getOrUndefined(root),
      latest,
      dryRun,
      unlink,
    }),
).pipe(Command.withDescription("Sync vendored reference repositories under .repos/."));

if (import.meta.main) {
  Command.run(syncReferenceReposCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
