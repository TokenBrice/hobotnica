import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { GitCommandError, VcsUnsupportedOperationError } from "@hobotnica/contracts";
import { fromLenientJson } from "@hobotnica/shared/schemaJson";
import { isWithinRoot } from "../workspace/pathContainment.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  gitCommandContext,
  isMissingGitCwdError,
  isMissingGitExecutableError,
} from "./GitVcsDriverCore.failures.ts";
import type { GitVcsDriverCoreOps, GitVcsDriverCoreSession } from "./GitVcsDriverCore.session.ts";

type DriverService = GitVcsDriver.GitVcsDriver["Service"];

const ExplicitVcsConfig = Schema.Struct({
  vcs: Schema.optional(
    Schema.Struct({
      kind: Schema.optional(Schema.String),
    }),
  ),
  vcsKind: Schema.optional(Schema.String),
});
const decodeExplicitVcsConfig = Schema.decodeUnknownEffect(fromLenientJson(ExplicitVcsConfig));

const DETECTION_CACHE_CAPACITY = 2_048;
// Cached hits still stat disk, so the TTL bounds only changes the disk does not show.
const DETECTION_CACHE_TTL = Duration.minutes(5);

const DETECT_OPERATION = "GitVcsDriver.detectRepository";
/** Operation of the error raised when Git cannot say whether a cwd is a work tree. */
const WORK_TREE_PROBE_OPERATION = "GitVcsDriver.probeWorkTree";

// Trace output and deprecation warnings can precede Git's own message, so check every line.
const hasStderrLine = (stderr: string, prefixes: ReadonlyArray<string>) =>
  stderr.split("\n").some((line) => prefixes.some((prefix) => line.startsWith(prefix)));

function parseGitRemoteVerboseOutput(
  output: string,
): Map<string, { url?: string; pushUrl?: string }> {
  const remotes = new Map<string, { url?: string; pushUrl?: string }>();
  for (const line of output.split(/\r?\n/)) {
    // Git uses a tab before the URL and one space before the direction; both can occur in URLs.
    // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
    const match = /^(\S+)\t(.+) \((fetch|push)\)(?:\s+\[[^\]]+\])?$/.exec(line);
    if (!match) {
      continue;
    }

    const name = match[1];
    const url = match[2];
    const direction = match[3];
    if (!name || !url || !direction) {
      continue;
    }
    const remote = remotes.get(name) ?? {};
    if (direction === "fetch") {
      remote.url = url;
    } else {
      remote.pushUrl = url;
    }
    remotes.set(name, remote);
  }
  return remotes;
}

/** Finds the repository a cwd belongs to, caching the answer per cwd. */
export const makeDetection = Effect.fnUntraced(function* ({ ctx, ops }: GitVcsDriverCoreSession) {
  const { fileSystem, path } = ctx;

  // Refuse colocated non-Git checkouts that explicitly select another VCS in `.hobotnica/vcs.json`.
  const refuseOtherVcs = Effect.fn("GitVcsDriver.refuseOtherVcs")(function* (
    operation: string,
    cwd: string,
  ) {
    let current = path.resolve(cwd);
    while (true) {
      const candidate = path.join(current, ".hobotnica", "vcs.json");
      const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
      if (exists) {
        const raw = yield* fileSystem
          .readFileString(candidate)
          .pipe(Effect.orElseSucceed(() => null));
        if (raw === null) return;
        const parsed = yield* decodeExplicitVcsConfig(raw).pipe(Effect.orElseSucceed(() => null));
        const configuredKind = parsed?.vcs?.kind ?? parsed?.vcsKind;
        if (configuredKind !== undefined && configuredKind !== "git") {
          const detail = `Unsupported VCS kind "${configuredKind}" configured in ${candidate}; Hobotnica supports only git.`;
          return yield* new GitCommandError({
            operation,
            command: "git",
            cwd,
            detail,
            cause: new VcsUnsupportedOperationError({ operation, kind: "git", detail }),
          });
        }
        return;
      }
      const parent = path.dirname(current);
      if (parent === current) return;
      current = parent;
    }
  });

  // Returns stdout, or null when there is no work tree. A non-repository exits 128 like a broken
  // one, so only Git's message (pinned to the C locale) or a missing cwd tells them apart.
  const probeWorkTree = Effect.fn("GitVcsDriver.probeWorkTree")(function* (cwd: string) {
    // One spawn answers all three; outside a work tree it exits non-zero or prints "false".
    const args = ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-common-dir"];
    const result = yield* ops
      .executeGit(DETECT_OPERATION, cwd, args, {
        env: { LC_ALL: "C" },
        allowNonZeroExit: true,
        timeoutMs: 5_000,
        maxOutputBytes: 16_384,
      })
      .pipe(
        Effect.catchIf(
          (error) => isMissingGitExecutableError(error) || isMissingGitCwdError(error),
          () => Effect.succeed(null),
        ),
      );
    if (result === null) return null;
    if (result.exitCode === 0) return result.stdout;
    // Git before 2.38 answers "false" for a bare repo, then fails on --show-toplevel.
    // Match line prefixes only: a path inside a diagnostic may contain the same words.
    if (
      result.stdout.startsWith("false") ||
      hasStderrLine(result.stderr, [
        "fatal: not a git repository",
        "fatal: cannot use bare repository",
      ])
    ) {
      return null;
    }
    return yield* new GitCommandError({
      ...gitCommandContext({ operation: WORK_TREE_PROBE_OPERATION, cwd, args }),
      exitCode: result.exitCode,
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
      detail: "Git could not read the repository.",
    });
  });

  const detectRepository: DriverService["detectRepository"] = Effect.fn(DETECT_OPERATION)(
    function* (cwd) {
      const stdout = yield* probeWorkTree(cwd);
      if (stdout === null) return null;
      const lines = stdout.replace(/\n$/, "").split("\n");
      if (lines[0]?.trim() !== "true") return null;
      // A newline inside a path breaks the line framing; ask for each path on its own.
      if (lines.length !== 3) {
        const root = yield* ops.executeGit(DETECT_OPERATION, cwd, ["rev-parse", "--show-toplevel"]);
        const commonDir = yield* ops
          .executeGit(DETECT_OPERATION, cwd, ["rev-parse", "--git-common-dir"])
          .pipe(Effect.orElseSucceed(() => null));
        return {
          rootPath: root.stdout.replace(/\n$/, ""),
          metadataPath: commonDir?.stdout.replace(/\n$/, "") || null,
        };
      }
      return { rootPath: lines[1]!, metadataPath: lines[2] || null };
    },
  );

  // Symlinks can put cwd outside root; then inspect cwd alone.
  const foldersBelowRoot = (cwd: string, rootPath: string) => {
    const resolvedRoot = path.resolve(rootPath);
    const resolvedCwd = path.resolve(cwd);
    if (!isWithinRoot(path, resolvedCwd, resolvedRoot)) {
      return [cwd];
    }
    const relative = path.relative(resolvedRoot, resolvedCwd);
    return Array.from({ length: relative.split(path.sep).length }, (_, levelsUp) =>
      path.resolve(cwd, ...Array<string>(levelsUp).fill("..")),
    );
  };

  const readDiskState = (cwd: string, repository: GitVcsDriver.GitRepositoryLocation) =>
    Effect.all({
      gitEntries: Effect.forEach(foldersBelowRoot(cwd, repository.rootPath), (folder) =>
        fileSystem.exists(path.join(folder, ".git")),
      ),
      repositoryOnDisk: Effect.forEach(
        repository.metadataPath === null
          ? [cwd]
          : [cwd, path.resolve(cwd, repository.metadataPath)],
        (target) => fileSystem.exists(target),
      ).pipe(Effect.map((results) => results.every(Boolean))),
    }).pipe(Effect.orElseSucceed(() => null));

  const detectionCache = yield* Cache.makeWith(
    (cwd: string) =>
      Effect.gen(function* () {
        // Status, review and source control show a repository Git cannot read as none at all.
        // Callers that need the failure use `detectRepository`.
        const repository = yield* detectRepository(cwd).pipe(
          Effect.catchIf(
            (error) => error.operation === WORK_TREE_PROBE_OPERATION,
            () => Effect.succeed(null),
          ),
        );
        if (repository === null) return null;
        const disk = yield* readDiskState(cwd, repository);
        return { repository, gitEntries: disk?.gitEntries ?? [] };
      }),
    {
      capacity: DETECTION_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (detected) => (detected === null ? Duration.zero : DETECTION_CACHE_TTL),
        onFailure: () => Duration.zero,
      }),
    },
  );

  const repositoryRoot: DriverService["repositoryRoot"] = Effect.fn("GitVcsDriver.repositoryRoot")(
    function* (cwd) {
      yield* refuseOtherVcs("GitVcsDriver.repositoryRoot", cwd);
      const cached = yield* Cache.get(detectionCache, cwd);
      if (cached === null) return null;
      const disk = yield* readDiskState(cwd, cached.repository);
      if (
        disk?.repositoryOnDisk &&
        disk.gitEntries.length === cached.gitEntries.length &&
        disk.gitEntries.every((exists, index) => exists === cached.gitEntries[index])
      ) {
        return cached.repository.rootPath;
      }
      yield* Cache.invalidate(detectionCache, cwd);
      return (yield* Cache.get(detectionCache, cwd))?.repository.rootPath ?? null;
    },
  );

  const listRemotes: DriverService["listRemotes"] = Effect.fn("GitVcsDriver.listRemotes")(
    function* (cwd) {
      yield* refuseOtherVcs("GitVcsDriver.listRemotes", cwd);
      const { stdout } = yield* ops.executeGitWithStableDiagnostics(
        "GitVcsDriver.listRemotes",
        cwd,
        ["remote", "-v"],
        { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 },
      );
      const remotes = Array.from(parseGitRemoteVerboseOutput(stdout)).flatMap(([name, remote]) =>
        remote.url
          ? [
              {
                name,
                url: remote.url,
                pushUrl: Option.fromUndefinedOr(remote.pushUrl || undefined),
                isPrimary: name === "origin",
              },
            ]
          : [],
      );
      return {
        remotes,
        freshness: {
          source: "live-local" as const,
          observedAt: yield* DateTime.now,
          expiresAt: Option.none(),
        },
      };
    },
  );

  return { refuseOtherVcs, detectRepository, repositoryRoot, listRemotes } satisfies Pick<
    GitVcsDriverCoreOps,
    "refuseOtherVcs" | "detectRepository" | "repositoryRoot" | "listRemotes"
  >;
});
