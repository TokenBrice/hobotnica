// @effect-diagnostics nodeBuiltinImport:off -- readdir with file types drives the cleanup scan
import * as NodeFSP from "node:fs/promises";
import {
  GitCommandError,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
  StorageCleanupReportEntry,
  ThreadId,
} from "@hobotnica/contracts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type {
  GitManagerServiceError,
  OrchestrationV2ThreadShell,
  ProjectId,
  ServerSettings,
  ServerSettingsError,
  WorktreeCleanupRules,
} from "@hobotnica/contracts";
import { writeFileStringAtomically } from "@hobotnica/shared/atomicWrite";
import { withLogRotationLock } from "@hobotnica/shared/logging";
import { resolveProjectSettings, resolveWorktreeCleanup } from "@hobotnica/shared/projectSettings";
import { resolveWorktreeHobotnicaHome } from "@hobotnica/shared/devHome";
import { makeDrainableWorker } from "./lib/DrainableWorker.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type { PlatformError } from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { parse as parseYaml } from "yaml";

import { isBrowserArtifactThreadDirectoryName } from "./assets/browserArtifactPaths.ts";
import * as ServerConfig from "./config.ts";
import { makePatchFiles } from "./pullRequest/PullRequestPatchFiles.ts";
import * as GitManager from "./git/GitManager.ts";
import { DELETION_CLEANUP_EFFECT_TYPES } from "./orchestration-v2/EffectOutbox.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as WorktreeSetupRunner from "./project/WorktreeSetupRunner.ts";
import { scratchFolderRoot } from "./project/ManagedProjectFolders.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import { threadHasQueuedTurnStart } from "./orchestration-v2/ThreadSettlementService.ts";
import { MAX_OVERDUE_ARM_MS } from "./orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as WorktreeBranchSync from "./orchestration-v2/WorktreeBranchSync.ts";
import { forkParked } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import { isFilesystemRoot, managedWorktreesDirectories } from "./worktreesDirectory.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { NON_INTERACTIVE_GIT_ENV } from "./vcs/GitVcsDriverCore.fetch.ts";
import { isNonRepositoryGitStderr, worktreeOperationMarkers } from "./vcs/GitVcsDriverCore.ts";
import { isLinkedWorktree, removeLinkedWorktree } from "./vcs/worktreeRemoval.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { makePruneWorktreePackages } from "./workspace/pruneWorktreePackages.ts";
import {
  canonicalWorkspacePath,
  taskFolderWorkspaceRoots,
  withWorkspaceCleanupReservation,
  withWorkspaceLease,
  workspaceRootsOverlap,
} from "./workspace/workspaceLease.ts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as NodeSqliteClient from "./lib/nodeSqliteClient.ts";
import { isNetworkPath } from "@hobotnica/shared/path";

const decodeCleanupThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeCleanupSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);
const decodeWorktreePath = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ worktreePath: Schema.NullOr(Schema.String) })),
);
const WorktreeAdmin = Schema.Struct({
  adminDir: Schema.String,
  identity: Schema.optional(Schema.String),
});
const WorktreeLeftover = Schema.Struct({
  ...WorktreeAdmin.fields,
  entry: StorageCleanupReportEntry,
});
const decodeWorktreeLeftovers = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(WorktreeLeftover)),
);
// pnpm 11 writes this file as JSON, older versions as YAML.
const decodePnpmModulesManifest = Schema.decodeUnknownEffect(
  Schema.Struct({
    storeDir: Schema.String,
    virtualStoreDir: Schema.optional(Schema.String),
  }),
);

class PnpmModulesManifestParseError extends Schema.TaggedError<PnpmModulesManifestParseError>()(
  "PnpmModulesManifestParseError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not parse the pnpm modules manifest.";
  }
}

class WorktreeDirectoryReadError extends Schema.TaggedError<WorktreeDirectoryReadError>()(
  "WorktreeDirectoryReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read a worktree directory.";
  }
}

class ArtifactFolderRemoveError extends Schema.TaggedError<ArtifactFolderRemoveError>()(
  "ArtifactFolderRemoveError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not remove an empty browser artifact folder.";
  }
}

class CleanupRowDecodeError extends Schema.TaggedError<CleanupRowDecodeError>()(
  "CleanupRowDecodeError",
  { record: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The saved record of ${this.record} could not be read.`;
  }
}

const DAY_MS = 86_400_000;
// A client can still replay a cleanup request shortly after its thread is deleted.
const CLEANUP_RECEIPT_RETENTION_MS = 7 * DAY_MS;
const DEFAULT_PACKAGE_IDLE_DAYS = 7;
// Give settle scripts time to open terminals that protect the worktree.
const SETTLE_SCRIPT_GRACE_MS = 60_000;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const isGitCommandError = Schema.is(GitCommandError);
const errorCode = (error: PlatformError) =>
  error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined;

function cleanupFailureReason(error: { readonly message: string }) {
  return isGitCommandError(error)
    ? `${error.command}: ${error.detail.split(/\r?\n/)[0]}${error.reason ? ` (${error.reason})` : ""}`
    : (error.message.split(/\r?\n/)[0] ?? error.message);
}

const worktreeCleanupEnabled = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeOnMerge ||
  rules.worktreeOnDelete ||
  rules.worktreeUnchanged;

const worktreePolicyScopes = (settings: ServerSettings): ReadonlyArray<ProjectId | null> => [
  null,
  ...(Object.keys(settings.projectSettingsOverrides) as ProjectId[]),
];

const anyWorktreePolicy = (
  settings: ServerSettings,
  predicate: (rules: WorktreeCleanupRules) => boolean,
): boolean =>
  worktreePolicyScopes(settings).some((projectId) =>
    predicate(resolveWorktreeCleanup(settings, projectId)),
  );

/** An unset policy still prunes idle packages, so only explicit ones turn a sweep off. */
const worktreeCleanupOff = (settings: ServerSettings): boolean =>
  worktreePolicyScopes(settings).every(
    (projectId) =>
      resolveProjectSettings(settings, projectId).settings.worktreeCleanup !== null &&
      !worktreeCleanupEnabled(resolveWorktreeCleanup(settings, projectId)),
  );

function sameProjectWorktreePolicies(left: ServerSettings, right: ServerSettings): boolean {
  return [
    ...new Set([
      ...Object.keys(left.projectSettingsOverrides),
      ...Object.keys(right.projectSettingsOverrides),
    ]),
  ].every((projectId) =>
    Equal.equals(
      left.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
      right.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
    ),
  );
}

type LimitRecoverySettings = Pick<ServerSettings, "autoResumeLimitedThreads">;

export function storageCleanupThreadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return thread.worktreePath !== null && threadIdle(thread, now, settings);
}

function threadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return (
    thread.worktreeCleanupState === undefined &&
    thread.activeRunId === null &&
    (thread.status === "idle" ||
      thread.status === "completed" ||
      thread.status === "interrupted" ||
      thread.status === "failed" ||
      thread.status === "cancelled" ||
      thread.status === "rolled_back") &&
    (thread.pendingBackgroundTasks?.length ?? 0) === 0 &&
    thread.pendingRuntimeRequest === null &&
    !threadHasQueuedTurnStart(thread, now) &&
    !heldForLimitRecovery(thread, now, settings)
  );
}

// A run held for its usage-limit reset has its work still ahead of it, and a
// fresh worktree would otherwise look unchanged and be removed before it runs.
function heldForLimitRecovery(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled"
  )
    return false;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  const recovery = thread.limitRecovery;
  if (recovery?.runId === thread.latestRunId && recovery.resetAt === thread.usageLimitResetAt)
    // An auto-resume holds until its continuation replaces the failed run.
    return recovery.autoResume;
  // The recovery worker arms this failure on a later tick; hold it until then.
  // Like the worker, skip a reset that had already passed when the run ended
  // or that is too overdue to arm.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) ||
    now - resetMs > MAX_OVERDUE_ARM_MS
  )
    return false;
  return settings.autoResumeLimitedThreads;
}

/** PR metadata refreshes must not reset the inactivity clock. */
export function storageCleanupActivityAt(
  thread:
    | OrchestrationV2ThreadShell
    | (Pick<OrchestrationV2ThreadShell, "createdAt"> &
        Partial<
          Pick<
            OrchestrationV2ThreadShell,
            | "latestUserMessageAt"
            | "latestRunRequestedAt"
            | "latestRunStartedAt"
            | "latestRunCompletedAt"
          >
        >),
): number {
  return Math.max(
    ...[
      thread.createdAt,
      thread.latestUserMessageAt,
      thread.latestRunRequestedAt,
      thread.latestRunStartedAt,
      thread.latestRunCompletedAt,
    ].flatMap((value) => (value == null ? [] : [DateTime.toEpochMillis(value)])),
  );
}

/** Only a complete subagent or side chat chain within this worktree shares ownership. */
function worktreeOwner<T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">>(
  threads: ReadonlyArray<T>,
) {
  if (threads.length === 1) return threads[0];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const tops = threads.filter((thread) => !byId.has(thread.lineage.parentThreadId!));
  if (tops.length !== 1) return undefined;
  const owner = tops[0]!;
  for (const thread of threads) {
    let current = thread;
    const seen = new Set<string>();
    while (current.id !== owner.id) {
      if (
        seen.has(current.id) ||
        (current.lineage.relationshipToParent !== "subagent" &&
          current.lineage.sideChat !== true) ||
        current.lineage.rootThreadId !== owner.lineage.rootThreadId
      )
        return undefined;
      seen.add(current.id);
      const parent = byId.get(current.lineage.parentThreadId!);
      if (parent === undefined) return undefined;
      current = parent;
    }
  }
  return owner;
}

function worktreeSettlementChain(
  thread: OrchestrationV2ThreadShell,
  byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  now: number,
  settings: LimitRecoverySettings,
) {
  const chain = [thread];
  let current = thread;
  while (current.settledAt === null) {
    if (current.lineage.relationshipToParent !== "subagent" || current.settledOverride === "active")
      return [];
    const parent = byId.get(current.lineage.parentThreadId!);
    if (
      parent === undefined ||
      chain.some((member) => member.id === parent.id) ||
      parent.projectId !== thread.projectId ||
      parent.lineage.rootThreadId !== thread.lineage.rootThreadId ||
      !threadIdle(parent, now, settings)
    )
      return [];
    chain.push(parent);
    current = parent;
  }
  return chain;
}

/** Squash/rebase merges require the merged PR to name this exact head commit. */
export function storageCleanupPullRequestMerged(
  pullRequest: Pick<
    GitManager.GitBranchPullRequest,
    "state" | "headRef" | "baseRef" | "headSha"
  > | null,
  worktree: {
    readonly branch: string;
    readonly defaultBranch: string;
    readonly headSha: string;
    readonly integrated: boolean;
  },
): boolean {
  return (
    pullRequest?.state === "merged" &&
    (worktree.integrated ||
      (pullRequest.headRef === worktree.branch &&
        pullRequest.baseRef === worktree.defaultBranch &&
        pullRequest.headSha === worktree.headSha))
  );
}

export class StorageCleanup extends Context.Service<
  StorageCleanup,
  {
    readonly drain: Effect.Effect<void>;
  }
>()("hobotnica/storageCleanup") {}

interface SweepResult {
  readonly entries: ReadonlyArray<StorageCleanupReportEntry>;
  readonly counts: Record<StorageCleanupReportEntry["outcome"], number>;
  readonly bytesFreed: number;
}

/** The layer's constructor; tests also read its sweeps' decisions. */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sql = yield* SqlClient.SqlClient;
  const scripts = Option.getOrUndefined(
    yield* Effect.serviceOption(WorktreeSetupRunner.WorktreeSetupRunner),
  );
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const patches = yield* makePatchFiles(config.stateDir);
  const reconcileBranch = yield* WorktreeBranchSync.makeReconcile;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const withRemovalLease = <A, E, R>(
    cwd: string,
    effect: Effect.Effect<A, E, R>,
    roots: string | ReadonlyArray<string> = cwd,
  ) =>
    canonicalWorkspacePath(fs, path, path.resolve(cwd)).pipe(
      Effect.flatMap((directory) =>
        withWorkspaceCleanupReservation(fs, path, roots, withWorkspaceLease(directory, effect)),
      ),
    );
  const taskFolders = yield* TaskFolders.TaskFolders;
  const prunePackages = yield* makePruneWorktreePackages;

  const isWindows = yield* HostProcess.isWindows;
  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const inside = (root: string, target: string) => {
    const relative = path.relative(pathKey(root), pathKey(target));
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  // pnpm imports packages by clone or reflink when its store shares a device
  // with the worktree. Those files have one link but share blocks with the
  // store, so removing them frees almost nothing. A store on another device
  // forces real copies, which still count.
  const sharedPnpmVirtualStore = Effect.fnUntraced(
    function* (root: string) {
      const nodeModules = path.join(root, "node_modules");
      const manifestPath = path.join(nodeModules, ".modules.yaml");
      if ((yield* fs.lstat(manifestPath)).type !== "File") return null;
      const text = yield* fs.readFileString(manifestPath);
      const manifest = yield* decodePnpmModulesManifest(
        yield* Effect.try({
          try: () => parseYaml(text),
          catch: (cause) => new PnpmModulesManifestParseError({ cause }),
        }),
      );
      // An agent can write this manifest, and statting a network path makes
      // Windows sign in to its host with the user's NTLM credentials.
      if (isNetworkPath(manifest.storeDir) || isNetworkPath(manifest.virtualStoreDir ?? "")) {
        return null;
      }
      const virtualStore = path.resolve(nodeModules, manifest.virtualStoreDir ?? ".pnpm");
      const [store, virtual] = yield* Effect.all([
        fs.stat(manifest.storeDir),
        fs.stat(virtualStore),
      ]);
      return store.dev === virtual.dev ? virtualStore : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const measureWorktree = Effect.fn("storageCleanup.measureWorktree")(
    function* (
      worktreePath: string,
      inspectRepositories: boolean | "plain-folder" | "markers-only" = false,
      packages?: { folders: string[]; cutoff: number },
    ) {
      const root = yield* fs.realPath(worktreePath);
      const markersOnly = inspectRepositories === "markers-only";
      const device = packages ? (yield* fs.lstat(root)).dev : undefined;
      const skipped =
        markersOnly || (packages && !packages.folders.includes(path.join(root, "node_modules")))
          ? null
          : yield* sharedPnpmVirtualStore(root);
      const incomplete = { bytes: null, reason: "worktree could not be fully inspected" };
      // A plain folder is not a checkout, so a repository at its root counts like one below it.
      const repositories = new Set(inspectRepositories === "plain-folder" ? [] : [pathKey(root)]);
      const moduleStores: string[] = [];
      if (
        !packages &&
        (inspectRepositories === true || markersOnly) &&
        (yield* fs.exists(path.join(root, ".gitmodules")))
      ) {
        const submodules = yield* git.execute({
          operation: "StorageCleanup.nestedRepositories",
          cwd: root,
          args: [
            "submodule",
            "foreach",
            "--recursive",
            "--quiet",
            'printf "%s\\0" "$toplevel/$sm_path"',
          ],
          maxOutputBytes: 64 * 1024,
        });
        if (submodules.stdoutTruncated || submodules.stderrTruncated) return incomplete;
        for (const submodule of submodules.stdout.split("\0").filter(Boolean)) {
          repositories.add(pathKey(path.resolve(submodule)));
          repositories.add(pathKey(path.resolve(submodule, ".git")));
          moduleStores.push(pathKey(path.resolve(submodule, ".git", "modules")));
        }
      }
      // Git status omits ignored repositories, and worktree remove deletes them.
      // Registered submodules have their own recursive safety checks.
      const isNestedRepository = (target: string, names: ReadonlyArray<string>) => {
        const key = pathKey(target);
        if (
          repositories.has(key) ||
          moduleStores.some((store) => key === store || inside(store, key))
        )
          return false;
        const markers = new Set(names.map((name) => name.toLowerCase()));
        return (
          markers.has(".git") ||
          (markers.has("head") && markers.has("objects") && markers.has("refs"))
        );
      };
      // A gitfile whose target is missing holds no repository data. An unreadable one counts.
      // Parsed and joined as Git does: only trailing CR/LF is stripped, and `..` is left to the
      // kernel so a symlinked parent resolves the same way.
      const isDanglingGitfile = Effect.fn("storageCleanup.isDanglingGitfile")(
        function* (directory: string, name: string) {
          const gitPath = path.join(directory, name);
          if ((yield* fs.lstat(gitPath)).type !== "File") return false;
          const contents = (yield* fs.readFileString(gitPath)).replace(/[\r\n]+$/u, "");
          if (!contents.startsWith("gitdir: ") || contents.length === 8) return false;
          const gitDir = contents.slice(8);
          // Statting a network path makes Windows sign in to its host with the user's credentials.
          if (isNetworkPath(gitDir)) return false;
          return !(yield* fs.exists(path.isAbsolute(gitDir) ? gitDir : `${directory}/${gitDir}`));
        },
        Effect.orElseSucceed(() => false),
      );
      const pending = [...(packages?.folders ?? [root])];
      let entries = 1;
      let bytes = 0;
      while (pending.length > 0) {
        const inspected = yield* Effect.forEach(
          pending.splice(-8),
          // Untraced: this runs once per entry, and a worktree can hold millions.
          Effect.fnUntraced(function* (target) {
            const empty = { target, bytes: 0, names: [], children: [] };
            const inStore = skipped !== null && (target === skipped || inside(skipped, target));
            if (inStore && !inspectRepositories) return empty;
            // The final pass only queues directories from readdir, avoiding a second stat per file.
            const stat = markersOnly && !packages ? null : yield* fs.lstat(target);
            if (stat?.type === "SymbolicLink") return empty;
            if (
              packages &&
              stat &&
              (stat.dev !== device ||
                !Option.exists(stat.mtime, (mtime) => mtime.getTime() < packages.cutoff))
            )
              return null;
            if ((yield* fs.realPath(target)) !== target) return null;
            if (stat === null || stat.type === "Directory") {
              if (!inStore && !markersOnly) {
                const names = yield* fs.readDirectory(target);
                return { target, bytes: 0, names, children: names };
              }
              const dirents = yield* Effect.tryPromise({
                try: () => NodeFSP.readdir(target, { withFileTypes: true }),
                catch: (cause) => new WorktreeDirectoryReadError({ cause }),
              });
              return {
                target,
                bytes: 0,
                names: dirents.map((entry) => entry.name),
                children: dirents.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
              };
            }
            // Removing a shared hardlink leaves its blocks allocated.
            if (stat.type !== "File" || Option.getOrElse(stat.nlink, () => 1n) !== 1n) return empty;
            const bytes = Option.match(stat.blocks, {
              onNone: () => Number(stat.size),
              onSome: (blocks) => Number(blocks * 512n),
            });
            return { ...empty, bytes };
          }),
          { concurrency: "unbounded" },
        );
        for (const result of inspected) {
          if (result === null) return incomplete;
          if (inspectRepositories && isNestedRepository(result.target, result.names)) {
            const names = yield* Effect.filter(result.names, (name) =>
              !packages && name.toLowerCase() === ".git"
                ? Effect.map(isDanglingGitfile(result.target, name), (dangling) => !dangling)
                : Effect.succeed(true),
            );
            if (isNestedRepository(result.target, names))
              return { bytes: null, reason: "contains a nested Git repository" };
          }
          bytes += result.bytes;
          entries += result.names.length;
          if (entries > 2_000_000) return incomplete;
          for (const name of result.children) {
            const child = path.join(result.target, name);
            if (!inside(root, child)) return incomplete;
            pending.push(child);
          }
        }
      }
      return { bytes, reason: null };
    },
    // No time limit: the entry cap bounds the walk, and a removal that timed out would
    // repeat the whole walk on every sweep without ever deleting the worktree.
    Effect.orElseSucceed(() => ({ bytes: null, reason: "worktree could not be fully inspected" })),
  );
  // Bound full size measurements under a workspace lease, which provider startup waits on.
  const measureWorktreeBounded = (...args: Parameters<typeof measureWorktree>) =>
    measureWorktree(...args).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.succeed({ bytes: null, reason: "worktree could not be fully inspected" }),
      }),
    );

  const containsProjectRoot = Effect.fn("StorageCleanup.containsProjectRoot")(function* (
    worktreePaths: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
  ) {
    const contains = (projectPath: string) =>
      worktreePaths.some(
        (worktreePath) =>
          pathKey(projectPath) === pathKey(worktreePath) || inside(worktreePath, projectPath),
      );
    for (const project of projects) {
      const projectPath = path.resolve(project.workspaceRoot);
      if (contains(projectPath)) return true;
      const realPath = yield* fs
        .realPath(projectPath)
        .pipe(Effect.orElseSucceed(() => projectPath));
      if (contains(realPath)) return true;
    }
    return false;
  });

  // Small Git reads avoid the diffs and counts statusDetailsLocal computes for every worktree.
  const branchChanged = Effect.fn("StorageCleanup.branchChanged")(function* (
    cwd: string,
    branch: string | null,
  ) {
    const failure = (detail: string) =>
      new GitCommandError({
        operation: "StorageCleanup.branchChanged",
        command: "git",
        cwd,
        detail,
      });
    // Return null for missing/non-repository cwd; force untranslated git diagnostics for matching.
    const read = Effect.fnUntraced(function* (args: string[], allowedExitCode?: number) {
      const result = yield* git
        .execute({
          operation: "StorageCleanup.branchChanged",
          cwd,
          args,
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.flatMap(fs.exists(cwd), (exists) =>
              exists ? Effect.fail(error) : Effect.succeed(null),
            ),
          ),
        );
      if (result === null) return null;
      if (result.exitCode === 0 || result.exitCode === allowedExitCode) return result;
      if (isNonRepositoryGitStderr(result.stderr)) return null;
      return yield* failure(
        result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      );
    });
    const state = yield* read([
      "rev-parse",
      "--git-path",
      "index",
      ...worktreeOperationMarkers.flatMap((marker) => ["--git-path", marker]),
    ]);
    if (state === null) return true;
    const [index, ...operations] = state.stdout.trimEnd().split(/\r?\n/);
    if (index === undefined || operations.length !== worktreeOperationMarkers.length) return true;
    if (yield* fs.exists(`${path.resolve(cwd, index)}.lock`))
      return yield* failure(
        "Git index is locked. Status will resume when the index lock is removed.",
      );
    // A paused operation can have clean porcelain status and still hold an autostash.
    for (const operation of operations) {
      if (yield* fs.exists(path.resolve(cwd, operation))) return true;
    }
    // Detached HEAD exits 1; full refs avoid shortening when a tag shares the branch name.
    const head = yield* read(["symbolic-ref", "--quiet", "HEAD"], 1);
    if (head === null) return true;
    // Removal keeps branches but drops a detached HEAD, so only commits held elsewhere are safe.
    if (head.exitCode !== 0) {
      const unreachable = yield* read([
        "rev-list",
        "--max-count=1",
        "HEAD",
        "--not",
        "--branches",
        "--remotes",
      ]);
      return unreachable === null || unreachable.stdout.trim() !== "";
    }
    const ref = head.stdout.trim();
    const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length).trim() : null;
    return name !== branch;
  });

  // Nothing watches an idle worktree, so its threads still record the branch it left.
  // Record the checked-out one so the next sweep can apply the rules to it.
  const followBranch = Effect.fn("StorageCleanup.followBranch")(
    function* (worktreePath: string) {
      const cwd = yield* fs.realPath(worktreePath);
      yield* reconcileBranch({ cwd, refName: yield* git.currentBranch(cwd) });
    },
    (effect, worktreePath) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to reconcile worktree branch", { cwd: worktreePath, cause }),
        ),
      ),
  );

  // Git status and non-forced worktree removal both skip assume-unchanged and skip-worktree files.
  const hiddenTrackedChange = Effect.fn("StorageCleanup.hiddenTrackedChange")(function* (
    cwd: string,
  ) {
    const inspect = (args: string[], stdin?: string) =>
      git.execute({
        operation: "StorageCleanup.hiddenTrackedChanges",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
        maxOutputBytes: 1024 * 1024,
      });
    const sparse = yield* inspect([
      "config",
      "--type=bool",
      "--default=false",
      "core.sparseCheckout",
    ]);
    // Sparse checkouts flag every file outside the cone; Git 2.37+ unflags those it finds on disk.
    const hiddenTag = sparse.stdout.trim() === "true" ? /^[a-z]$/ : /^(?:S|[a-z])$/;
    const flagged: Array<{ readonly mode: string; readonly id: string; readonly file: string }> =
      [];
    let overflow = false;
    yield* git.execute({
      operation: "StorageCleanup.hiddenTrackedChanges",
      cwd,
      args: ["-c", "core.quotePath=false", "ls-files", "-s", "-v"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
      keepLineCallbacksAfterTruncation: true,
      progress: {
        onStdoutLine: (line) =>
          Effect.sync(() => {
            const match = /^(\S) (\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line);
            if (match === null || !hiddenTag.test(match[1]!) || match[2] === "160000") return;
            if (flagged.length < 10_000)
              flagged.push({ mode: match[2]!, id: match[3]!, file: match[4]! });
            else overflow = true;
          }),
      },
    });
    if (overflow) return "hidden tracked files exceed the inspection limit";
    const reason = (file: string) => `has uncommitted changes hidden from git status (${file})`;
    // Quoted names (control characters, quotes, backslashes) and names that are not valid UTF-8
    // decode to text that is not the path on disk.
    const unreadable = flagged.find(({ file }) => file.startsWith('"') || file.includes("\uFFFD"));
    if (unreadable !== undefined) return reason(unreadable.file);
    const onDisk = yield* Effect.forEach(
      flagged,
      (entry) => {
        const file = path.join(cwd, entry.file);
        return fs.readLink(file).pipe(
          Effect.map((target) => ({ ...entry, type: "SymbolicLink", target })),
          Effect.catchIf(
            (error) => errorCode(error) === "EINVAL",
            () => fs.stat(file).pipe(Effect.map((info) => ({ ...entry, type: info.type }))),
          ),
          Effect.catchIf(
            (error) => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR",
            () => Effect.succeed(null),
          ),
        );
      },
      { concurrency: 16 },
    );
    const files: Array<{ readonly id: string; readonly file: string }> = [];
    // Without core.symlinks a tracked link is a regular file holding its target, compared unfiltered.
    const linkFiles: typeof files = [];
    for (const entry of onDisk) {
      if (entry === null) continue;
      if (entry.type === "File") (entry.mode === "120000" ? linkFiles : files).push(entry);
      else if (!("target" in entry) || entry.mode !== "120000") return reason(entry.file);
      // Hashing a link's path would hash the file it points to.
      else if (
        (yield* inspect(["hash-object", "--stdin"], entry.target)).stdout.trim() !== entry.id
      )
        return reason(entry.file);
    }
    const hashPaths = (entries: ReadonlyArray<{ readonly file: string }>, flags: string[]) =>
      entries.length === 0
        ? Effect.succeed([])
        : inspect(
            ["hash-object", ...flags, "--stdin-paths"],
            entries.map(({ file }) => `${file}\n`).join(""),
          ).pipe(Effect.map((result) => result.stdout.split("\n")));
    const worktreeIds = yield* hashPaths(files, []);
    const linkIds = yield* hashPaths(linkFiles, ["--no-filters"]);
    const changed =
      files.find(({ id }, i) => worktreeIds[i] !== id) ??
      linkFiles.find(({ id }, i) => linkIds[i] !== id);
    return changed === undefined ? null : reason(changed.file);
  });

  // A worktree can outlive its project moving to another clone. Git removes a
  // worktree through the repository that registered it, not through the
  // project's current checkout, so resolve the owning repository first.
  const worktreeRepository = Effect.fn("StorageCleanup.worktreeRepository")(function* (
    worktreePath: string,
  ) {
    const commonDir = yield* git.execute({
      operation: "StorageCleanup.worktreeRepository",
      cwd: worktreePath,
      args: ["rev-parse", "--git-common-dir"],
    });
    const resolved = path.resolve(worktreePath, commonDir.stdout.trim());
    return path.basename(resolved) === ".git" ? path.dirname(resolved) : resolved;
  });

  const localChangesReason = Effect.fn("StorageCleanup.localChangesReason")(function* (
    cwd: string,
    rules: WorktreeCleanupRules,
  ) {
    const status = yield* git.execute({
      operation: "StorageCleanup.localChanges",
      cwd,
      args: [
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=none",
        rules.worktreeKeepWhen === "tracked-changes"
          ? "--untracked-files=no"
          : "--untracked-files=all",
      ],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (status.stdoutTruncated) return "local changes exceed the inspection limit";
    const records = status.stdout.split("\0").filter(Boolean);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      count++;
      if (/^[RC]|^.[RC]/.test(records[i]!)) i++;
    }
    if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
    const hidden = yield* hiddenTrackedChange(cwd);
    if (hidden !== null) return hidden;
    if (rules.worktreeKeepWhen !== "any-local-files") return null;
    const ignored = yield* git.execute({
      operation: "StorageCleanup.ignoredFiles",
      cwd,
      args: ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (ignored.stdoutTruncated) return "ignored files exceed the inspection limit";
    const file = ignored.stdout
      .split("\0")
      .find((entry) => entry !== "" && !/(^|\/)node_modules\/$/.test(entry));
    return file === undefined ? null : `has ignored files (${file})`;
  });

  const submoduleRemoval = Effect.fn("StorageCleanup.submoduleRemoval")(
    function* (cwd: string, rules: WorktreeCleanupRules) {
      const inspect = (args: string[], maxOutputBytes = 64 * 1024) =>
        git.execute({
          operation: "StorageCleanup.submodules",
          cwd,
          args,
          maxOutputBytes,
        });
      const admin = yield* inspect(["rev-parse", "--absolute-git-dir"]);
      if (admin.stdoutTruncated || admin.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const modules = path.join(admin.stdout.replace(/\n$/, ""), "modules");
      const stored = yield* fs.exists(modules);
      if (!stored && !(yield* fs.exists(path.join(cwd, ".gitmodules"))))
        return { force: false, reason: null };
      const populated = yield* inspect([
        "submodule",
        "foreach",
        "--recursive",
        "--quiet",
        'printf "%s\\0" "$toplevel/$sm_path"',
      ]);
      if (populated.stdoutTruncated || populated.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const paths = populated.stdout.split("\0").filter(Boolean);
      const pending = [modules];
      for (const submodule of paths) {
        const directory = yield* inspect(["-C", submodule, "rev-parse", "--absolute-git-dir"]);
        if (directory.stdoutTruncated || directory.stderrTruncated)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        pending.push(directory.stdout.replace(/\n$/, ""));
      }
      const visited = new Set<string>();
      while (pending.length > 0) {
        const directory = pending.pop()!;
        if (!(yield* fs.exists(directory))) continue;
        const canonical = yield* fs.realPath(directory);
        if (visited.has(canonical)) continue;
        visited.add(canonical);
        if (visited.size > 10_000)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        if ((yield* fs.stat(directory)).type !== "Directory")
          return { force: false, reason: "submodule repository could not be inspected" };
        if (yield* fs.exists(path.join(directory, "HEAD"))) {
          const unpushed = yield* inspect([
            "--git-dir",
            directory,
            "--work-tree",
            cwd,
            "rev-list",
            "--max-count=1",
            "HEAD",
            // Checkpoint refs hold workspace snapshots, not commits a user could lose.
            "--exclude=refs/t3/*",
            "--all",
            "--reflog",
            "--not",
            "--remotes",
          ]);
          if (unpushed.stdoutTruncated || unpushed.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          if (unpushed.stdout.trim() !== "")
            return { force: false, reason: "submodule has commits not on a remote-tracking ref" };
          pending.push(path.join(directory, "modules"));
        } else {
          for (const name of yield* fs.readDirectory(directory))
            pending.push(path.join(directory, name));
        }
      }
      // Check files after walking stored history to shorten the gap before forced removal.
      for (const submodule of paths) {
        const changes = yield* localChangesReason(submodule, rules);
        if (changes !== null) return { force: false, reason: `submodule ${changes}` };
      }
      const force = stored || paths.length > 0;
      if (force && rules.worktreeKeepWhen !== "tracked-changes") {
        const root = yield* fs.realPath(cwd);
        // Git status and foreach omit files inside deinitialized gitlink directories.
        const populatedPaths = new Set(paths.map(pathKey));
        const unchecked: string[] = [];
        for (const repository of [root, ...paths]) {
          const index = yield* inspect(
            ["-C", repository, "ls-files", "--stage", "-z"],
            16 * 1024 * 1024,
          );
          if (index.stdoutTruncated || index.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          for (const entry of index.stdout.split("\0")) {
            if (!entry.startsWith("160000 ")) continue;
            const submodule = path.resolve(repository, entry.slice(entry.indexOf("\t") + 1));
            if (!inside(root, submodule))
              return { force: false, reason: "submodules could not be inspected" };
            if (!populatedPaths.has(pathKey(submodule)) && (yield* fs.exists(submodule)))
              unchecked.push(submodule);
          }
        }
        let inspected = unchecked.length;
        while (unchecked.length > 0) {
          if (inspected > 10_000)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          const target = unchecked.pop()!;
          if (
            (yield* fs.realPath(target)) !== path.resolve(target) ||
            (yield* fs.stat(target)).type !== "Directory"
          )
            return { force: false, reason: "submodule has local files" };
          if (path.basename(target) === "node_modules") continue;
          const names = yield* fs.readDirectory(target);
          inspected += names.length;
          for (const name of names) unchecked.push(path.join(target, name));
        }
      }
      return { force, reason: null };
    },
    Effect.orElseSucceed(() => ({ force: false, reason: "submodules could not be inspected" })),
  );

  const cleanupGit = Effect.fn("StorageCleanup.cleanupGit")(function* (
    cwd: string,
    args: string[],
    command: string,
  ) {
    const result = yield* git.execute({
      operation: "StorageCleanup.cleanupGit",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: 300_000,
    });
    if (result.exitCode !== 0)
      return yield* new GitCommandError({
        operation: "StorageCleanup.cleanupGit",
        command,
        cwd,
        detail: result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      });
  });

  // Git deletes a checkout before its metadata under `<repository>/.git/worktrees`. When the
  // metadata then cannot be deleted, no checkout is left for a sweep to find and Git may no longer
  // list the worktree, so the leftover is written down here and retried until it is gone.
  const leftoversPath = path.join(config.stateDir, "storage-cleanup-leftovers.json");
  // Only a missing file is empty: an unreadable one may hold records a write would replace.
  const readLeftovers = fs.readFileString(leftoversPath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")),
    Effect.flatMap(decodeWorktreeLeftovers),
  );
  const writeLeftovers = (leftovers: ReadonlyArray<typeof WorktreeLeftover.Type>) =>
    leftovers.length === 0
      ? fs.remove(leftoversPath, { force: true })
      : writeFileStringAtomically({
          filePath: leftoversPath,
          contents: `${JSON.stringify(leftovers, null, 2)}\n`,
        });
  const worktreeAdminDir = Effect.fn("StorageCleanup.worktreeAdminDir")(function* (
    worktreePath: string,
  ) {
    const gitDir = yield* git.execute({
      operation: "StorageCleanup.worktreeAdminDir",
      cwd: worktreePath,
      args: ["rev-parse", "--absolute-git-dir"],
    });
    return gitDir.stdout.trim();
  });
  const metadataExists = (target: string) =>
    fs.lstat(target).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    );
  // An inode can be recycled as soon as Git prunes a worktree.
  const adminIdentity = (info: FileSystem.File.Info) =>
    info.type === "Directory" && Option.isSome(info.ino) && info.ino.value !== 0n
      ? `${info.dev}:${info.ino.value}:${Option.getOrNull(info.birthtime)?.getTime() ?? ""}`
      : undefined;
  const inspectWorktreeLock = Effect.fn("StorageCleanup.inspectWorktreeLock")(
    function* (worktreePath: string) {
      const adminDir = yield* worktreeAdminDir(worktreePath);
      if (yield* metadataExists(path.join(adminDir, "locked")))
        return { keep: "Git worktree is locked", admin: null };
      const identity = adminIdentity(yield* fs.lstat(adminDir));
      return { keep: null, admin: { adminDir, identity } };
    },
    Effect.catch((error) => Effect.succeed({ keep: cleanupFailureReason(error), admin: null })),
  );
  const noteLeftover = Effect.fn("StorageCleanup.noteLeftover")(
    function* (admin: typeof WorktreeAdmin.Type, entry: StorageCleanupReportEntry) {
      const { adminDir } = admin;
      if (entry.path === null || path.basename(path.dirname(adminDir)) !== "worktrees") return;
      // A removal Git refused keeps its checkout, and the next sweep looks at it again.
      if (yield* fs.exists(entry.path).pipe(Effect.orElseSucceed(() => true))) return;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) return;
      const others = (yield* readLeftovers).filter((leftover) => leftover.adminDir !== adminDir);
      yield* writeLeftovers([...others, { ...admin, entry }]);
    },
    Effect.catch((error) =>
      Effect.logWarning("storage cleanup could not record leftover git metadata", { error }),
    ),
  );
  const removeLeftover = Effect.fn("StorageCleanup.removeLeftover")(function* ({
    adminDir,
    identity,
  }: typeof WorktreeAdmin.Type) {
    // Legacy records cannot prove ownership. Pruning by hand can also free the name for reuse.
    if (identity === undefined) return false;
    const initial = yield* fs
      .lstat(adminDir)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (initial === null || adminIdentity(initial) !== identity) return false;
    const gitFile = yield* fs.readFileString(path.join(adminDir, "gitdir")).pipe(
      Effect.map((gitdir) => path.resolve(adminDir, gitdir.trimEnd())),
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    );
    if (Option.isSome(gitFile) && (yield* metadataExists(gitFile.value))) {
      const current = yield* worktreeAdminDir(path.dirname(gitFile.value));
      if ((yield* fs.realPath(current)) === (yield* fs.realPath(adminDir))) return false;
    }
    const refuse = (detail: string) =>
      new GitCommandError({
        operation: "StorageCleanup.removeLeftover",
        command: "git worktree remove",
        cwd: adminDir,
        detail,
      });
    const markers = Option.isNone(gitFile)
      ? ["locked", "HEAD", "index", "index.lock", ...worktreeOperationMarkers]
      : ["locked"];
    for (const marker of markers) {
      if (yield* metadataExists(path.join(adminDir, marker)))
        return yield* refuse(`Git metadata still contains ${marker}.`);
    }
    const current = yield* fs.lstat(adminDir);
    if (adminIdentity(current) !== identity) return false;
    yield* fs.remove(adminDir, { recursive: true });
    return true;
  });
  const retryLeftovers = Effect.fn("StorageCleanup.retryLeftovers")(function* (
    entries: StorageCleanupReportEntry[],
  ) {
    const leftovers = yield* readLeftovers;
    const remaining: Array<(typeof leftovers)[number]> = [];
    for (const leftover of leftovers) {
      const { adminDir, entry } = leftover;
      const failure = yield* removeLeftover(leftover).pipe(
        Effect.map((removed) => {
          if (removed)
            entries.push({
              ...entry,
              outcome: "removed",
              reason: "Deleted git metadata an earlier cleanup left behind",
            });
          return null;
        }),
        Effect.catch((error) => Effect.succeed(error)),
      );
      if (failure === null) continue;
      remaining.push(leftover);
      entries.push({
        ...entry,
        outcome: "failed",
        reason: `Git metadata at ${adminDir} could not be deleted: ${cleanupFailureReason(failure)}`,
      });
      yield* Effect.logWarning("storage cleanup failed for leftover git metadata", {
        threadId: entry.threadId,
        error: failure,
      });
    }
    if (remaining.length !== leftovers.length)
      yield* writeLeftovers(remaining).pipe(
        Effect.catch((error) =>
          Effect.logWarning("storage cleanup could not update leftover git metadata", { error }),
        ),
      );
  });

  const hasPendingOrActiveSettleScript = Effect.fnUntraced(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    if (threadIds.length === 0) return false;
    // The outbox protects the launch until the runner takes over the detached process.
    const pending = yield* sql`
      SELECT 1 FROM orchestration_v2_effect_outbox
      WHERE thread_id IN ${sql.in(threadIds)}
        AND effect_type = 'thread.settle-cleanup' AND status IN ('pending', 'running')
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    if (pending.length > 0) return true;
    if (scripts?.isActive === undefined) return false;
    for (const id of threadIds) {
      if (yield* scripts.isActive(id, "settle")) return true;
    }
    return false;
  });

  const cleanWorktrees = Effect.fn("StorageCleanup.cleanWorktrees")(function* (
    serverSettings: ServerSettings,
    now: number,
    entries: StorageCleanupReportEntry[],
  ) {
    let waiting = false;
    const kept: string[] = [];
    if (worktreeCleanupOff(serverSettings)) return { waiting, kept };
    const roots: Array<string> = [];
    // A git worktree's dev home is seeded from real data, so its threads and any
    // copied settings can point at the developer's real worktrees.
    const isWorktreeDevHome =
      (yield* resolveWorktreeHobotnicaHome(config.baseDir)) === path.resolve(config.baseDir);
    for (const directory of isWorktreeDevHome
      ? [config.worktreesDir]
      : managedWorktreesDirectories(
          serverSettings,
          config.worktreesDir,
          path,
          yield* HostProcess.HomeDirectory,
        )) {
      const root = yield* fs.exists(directory).pipe(
        Effect.flatMap((exists) => (exists ? fs.realPath(directory) : Effect.succeed(null))),
        Effect.orElseSucceed(() => null),
      );
      if (root !== null && !isFilesystemRoot(root, path)) roots.push(root);
    }
    const releaseRoot = path.join(
      yield* fs
        .realPath(config.baseDir)
        .pipe(Effect.orElseSucceed(() => path.resolve(config.baseDir))),
      "releases",
    );
    const overlapsRelease = (folder: string) =>
      pathKey(folder) === pathKey(releaseRoot) ||
      inside(releaseRoot, folder) ||
      inside(folder, releaseRoot);
    const scratchRoot = yield* fs
      .realPath(scratchFolderRoot(config.baseDir, path))
      .pipe(Effect.orElseSucceed(() => null));
    // Nothing can bring a scratch folder's files back, so these hold whatever the retention says.
    const scratchKeepReason = Effect.fn("StorageCleanup.scratchKeepReason")(function* (
      folder: string,
      threadIds: ReadonlyArray<string>,
      rules: WorktreeCleanupRules,
    ) {
      const realParent = yield* fs.realPath(path.dirname(folder));
      if ((yield* fs.realPath(folder)) !== path.join(realParent, path.basename(folder)))
        return "folder is a symbolic link";
      // Every file here is untracked, and only "tracked-changes" lets cleanup delete those.
      if (rules.worktreeKeepWhen !== "tracked-changes") {
        const file = (yield* fs.readDirectory(folder)).find((name) => name !== "node_modules");
        if (file !== undefined) return `has local files (${file})`;
      }
      return null;
    });
    const worktreePathReason = Effect.fn("StorageCleanup.worktreePathReason")(function* (
      worktreePath: string,
    ) {
      // Allow symlinked parents, never a symlinked worktree directory.
      const realPath = yield* fs.realPath(worktreePath);
      const realParent = yield* fs.realPath(path.dirname(worktreePath));
      if (realPath !== path.join(realParent, path.basename(worktreePath)))
        return "worktree is a symbolic link";
      if (overlapsRelease(realPath)) return "overlaps the local release directory";
      if (!roots.some((root) => inside(root, realPath)))
        return "outside the managed worktree folder";
      const linked = yield* isLinkedWorktree(worktreePath).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      );
      if (!linked) return "not a linked worktree";
      return null;
    });
    // The checks a single worktree passes before removal, for one checkout of a task folder.
    const inspectCheckout = Effect.fn("StorageCleanup.inspectCheckout")(
      function* (
        checkoutPath: string,
        branch: string | null,
        rules: WorktreeCleanupRules,
        settingsChanged: Effect.Effect<boolean, ServerSettingsError>,
      ) {
        const reason =
          (yield* worktreePathReason(checkoutPath)) ??
          ((yield* branchChanged(checkoutPath, branch)) ? "repository or branch changed" : null);
        if (reason !== null) return { keep: reason, force: false, bytes: null };
        const head = yield* git.resolveCommit({ cwd: checkoutPath, revision: "HEAD" });
        const changes = yield* localChangesReason(checkoutPath, rules);
        if (changes !== null)
          return { keep: changes, force: false, bytes: null, pruneAt: head.commitSha };
        const { bytes, reason: measureReason } = yield* measureWorktreeBounded(checkoutPath, true);
        if (measureReason !== null) return { keep: measureReason, force: false, bytes };
        // Measuring takes time, and what follows deletes ignored files under these rules.
        if (yield* settingsChanged)
          return { keep: "settings changed since check", force: false, bytes };
        // Before anything is deleted: a submodule may be the reason this checkout stays whole.
        const submodules = yield* submoduleRemoval(checkoutPath, rules);
        if (submodules.reason !== null)
          return { keep: submodules.reason, force: submodules.force, bytes };
        const lock = yield* inspectWorktreeLock(checkoutPath);
        if (lock.admin === null) return { keep: lock.keep, force: false, bytes };
        if (submodules.force) {
          const changes = yield* localChangesReason(checkoutPath, rules);
          if (changes !== null) return { keep: changes, force: false, bytes };
        }
        if (yield* branchChanged(checkoutPath, branch))
          return { keep: "repository or branch changed since check", force: false, bytes };
        if (
          (yield* git.resolveCommit({ cwd: checkoutPath, revision: "HEAD" })).commitSha !==
          head.commitSha
        )
          return { keep: "commit changed since check", force: false, bytes };
        if (rules.worktreeKeepWhen === "tracked-changes" && !submodules.force)
          yield* cleanupGit(checkoutPath, ["clean", "-ffdx"], "git clean");
        return {
          keep: null,
          force: submodules.force,
          bytes,
          admin: lock.admin,
        };
      },
      Effect.catch((error) =>
        Effect.succeed({
          keep: cleanupFailureReason(error),
          force: false,
          bytes: null,
          admin: undefined,
        }),
      ),
    );
    // Rows without a readable worktree path stay in, since their checkout is unknown.
    const deletedRows = yield* sql<{
      threadId: string;
      projectId: string;
      payload_json: string;
      workspaceRoot: string;
    }>`
          SELECT t.thread_id AS "threadId", t.project_id AS "projectId",
            t.payload_json, p.workspace_root AS "workspaceRoot"
          FROM orchestration_v2_projection_threads t
          JOIN projection_projects p ON p.project_id = t.project_id
          WHERE t.deleted_at IS NOT NULL
            AND CASE WHEN json_valid(t.payload_json)
              THEN COALESCE(json_type(t.payload_json, '$.worktreePath'), '') <> 'null'
              ELSE 1 END
        `.pipe(NodeSqliteClient.readOnly);
    const deletedThreads: Array<
      Effect.Success<ReturnType<typeof decodeCleanupThread>> & { readonly workspaceRoot: string }
    > = [];
    const unreadableThreads: Array<{
      readonly threadId: string;
      readonly projectId: string;
      readonly worktreePath: string | null;
    }> = [];
    for (const row of deletedRows) {
      const decoded = yield* Effect.exit(decodeCleanupThread(row.payload_json));
      if (Exit.isSuccess(decoded)) {
        const thread = decoded.value;
        if (thread.worktreePath !== null && thread.branch !== null)
          deletedThreads.push({ ...thread, workspaceRoot: row.workspaceRoot });
        continue;
      }
      const { threadId, projectId } = row;
      const worktreePath = Option.getOrNull(decodeWorktreePath(row.payload_json))?.worktreePath;
      const error = new CleanupRowDecodeError({
        record: `deleted thread ${threadId}`,
        cause: Cause.squash(decoded.cause),
      });
      unreadableThreads.push({ threadId, projectId, worktreePath: worktreePath ?? null });
      entries.push({
        kind: "worktree",
        outcome: "failed",
        reason: error.message,
        path: worktreePath ?? null,
        projectPath: row.workspaceRoot,
        threadId: ThreadId.make(threadId),
        threadTitle: null,
        bytes: null,
        files: null,
      });
      yield* Effect.logWarning("storage cleanup could not read a deleted thread", {
        threadId,
        error,
      });
    }
    // Large snapshots take seconds; use the reader worker instead of blocking the event loop.
    const shellSnapshot = yield* projections.getShellSnapshot().pipe(NodeSqliteClient.readOnly);
    const projects = yield* projectStore.listShells();
    const threads = [...shellSnapshot.threads, ...shellSnapshot.archivedThreads];
    const threadsById = new Map(threads.map((thread) => [thread.id, thread]));
    // Failures are cached too, so one broken repository costs one fetch per sweep.
    const refreshedDefaultRefs = new Map<string, Map<string, Exit.Exit<void, GitCommandError>>>();
    const defaultBranches = new Map<string, string | null>();
    // Subagents share parent branches, and each refresh asks the host.
    const branchPullRequests = new Map<
      string,
      Exit.Exit<GitManager.GitBranchPullRequest | null, GitManagerServiceError>
    >();
    const branchPullRequest = Effect.fnUntraced(function* (worktreePath: string, branch: string) {
      const key = `${yield* worktreeRepository(worktreePath)}\0${branch}`;
      let lookup = branchPullRequests.get(key);
      if (lookup === undefined) {
        lookup = yield* Effect.exit(
          gitManager.branchPullRequest(
            { cwd: worktreePath, branch },
            { refresh: true, includeHeadRepository: true },
          ),
        );
        branchPullRequests.set(key, lookup);
      }
      return yield* lookup;
    });
    // Threads may store one checkout through different symlinked spellings; compare real paths.
    // Keys are only compared, never opened, so they take pathKey's Windows case folding.
    const canonicalPaths = new Map<string, string>();
    const canonical = Effect.fnUntraced(function* (target: string) {
      const resolved = path.resolve(target);
      const cached = canonicalPaths.get(resolved);
      if (cached !== undefined) return cached;
      const realPath = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
      const key = pathKey(realPath);
      canonicalPaths.set(resolved, key);
      return key;
    });
    // A cwd in a deleted folder cannot be resolved, so stored spellings are compared too.
    const occupies = Effect.fnUntraced(function* (
      worktreePaths: ReadonlyArray<string>,
      target: string,
    ) {
      const targets = [path.resolve(target), yield* canonical(target)];
      return worktreePaths.some((worktree) =>
        targets.some((cwd) => pathKey(cwd) === pathKey(worktree) || inside(worktree, cwd)),
      );
    });
    const liveThreads = threads.filter((thread) => thread.worktreePath !== null);
    const liveKeys = yield* Effect.forEach(liveThreads, (thread) =>
      canonical(thread.worktreePath!),
    );
    const groups = Map.groupBy(liveThreads, (_thread, index) => liveKeys[index]!);
    const deletedKeys = yield* Effect.forEach(deletedThreads, (thread) =>
      canonical(thread.worktreePath!),
    );
    const deletedByPath = Map.groupBy(deletedThreads, (_thread, index) => deletedKeys[index]!);
    const candidates = [
      ...[...groups].map(
        ([worktreeKey, group]) =>
          // A deleted thread still owns the worktree its remaining subagents share,
          // but only deletion cleanup acts on it; otherwise the live rules apply.
          deletedByPath
            .get(worktreeKey)
            ?.find(
              (deleted) =>
                resolveWorktreeCleanup(serverSettings, deleted.projectId).worktreeOnDelete &&
                worktreeOwner([deleted, ...group]) === deleted,
            ) ??
          worktreeOwner(group) ??
          group[0]!,
      ),
      ...deletedThreads.filter((_thread, index) => !groups.has(deletedKeys[index]!)),
    ];
    for (const thread of candidates) {
      const settings = resolveWorktreeCleanup(serverSettings, thread.projectId);
      // Default package retention never enables removal of a checkout. An explicit off still wins.
      const packagesOnly = !worktreeCleanupEnabled(settings);
      const policy = resolveProjectSettings(serverSettings, thread.projectId).settings
        .worktreeCleanup;
      const cutoff = now - (settings.worktreeAfterDays ?? DEFAULT_PACKAGE_IDLE_DAYS) * DAY_MS;
      if (
        packagesOnly &&
        (policy !== null ||
          "workspaceRoot" in thread ||
          thread.branch === null ||
          storageCleanupActivityAt(thread) >= cutoff)
      )
        continue;
      const worktreePath = path.resolve(thread.worktreePath!);
      const worktreeKey = yield* canonical(worktreePath);
      if (overlapsRelease(worktreeKey)) continue;
      const worktreePaths = [worktreePath, worktreeKey];
      const group = groups.get(worktreeKey) ?? [];
      // No project threads have no branch; their folders sit directly in the scratch root.
      const scratch =
        thread.branch === null &&
        scratchRoot !== null &&
        pathKey(path.dirname(worktreeKey)) === pathKey(scratchRoot);
      const activityAt = Math.max(...group.map(storageCleanupActivityAt));
      const deleted = "workspaceRoot" in thread;
      const settlementChain = deleted
        ? []
        : worktreeSettlementChain(thread, threadsById, now, serverSettings);
      const settledThread = settlementChain.at(-1);
      const members = deleted ? [thread, ...group] : group;
      const project = deleted
        ? { workspaceRoot: thread.workspaceRoot }
        : projects.find((entry) => entry.id === thread.projectId);
      const entry: StorageCleanupReportEntry = {
        kind: "worktree",
        outcome: "kept",
        reason: "",
        path: worktreePath,
        projectPath: project?.workspaceRoot ?? null,
        threadId: thread.id,
        threadTitle: thread.title,
        bytes: null,
        files: null,
      };
      const keep = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
        entries.push({ ...entry, reason: sentence(reason) });
      };
      // Reasons a provider session stop or finished deletion work can clear.
      const waitForStop = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) waiting = true;
        return reason;
      };
      yield* Effect.gen(function* () {
        const taskFolder = yield* taskFolders.find(worktreePath);
        // Terminals, sessions and project folders anywhere in a task folder protect all of it.
        const guardedPath = taskFolder?.root ?? worktreePath;
        const guardedPaths =
          taskFolder === null ? worktreePaths : [guardedPath, yield* canonical(guardedPath)];
        const exists = yield* fs.exists(guardedPath).pipe(
          // A stored path under a regular file cannot exist, but access() fails with ENOTDIR.
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              error.cause.code === "ENOTDIR",
            () => Effect.succeed(false),
          ),
        );
        if (!exists) return;
        if (deleted && !settings.worktreeOnDelete) return keep("no rules apply");
        for (const unreadable of unreadableThreads) {
          // Without a path, the thread may own any checkout of its project.
          if (
            unreadable.worktreePath === null
              ? unreadable.projectId === thread.projectId
              : workspaceRootsOverlap(path, guardedPaths, [
                  path.resolve(unreadable.worktreePath),
                  yield* canonical(unreadable.worktreePath),
                ])
          )
            return keep(`may belong to deleted thread ${unreadable.threadId}, which is unreadable`);
        }
        if (members.length > 1 && worktreeOwner(members) === undefined)
          return keep(`shared by ${members.length} threads`);
        if (project === undefined) return keep("project is unavailable");
        if (!group.every((member) => storageCleanupThreadIdle(member, now, serverSettings)))
          return keep(waitForStop("thread is running or has pending work"));
        if (thread.branch === null && !scratch) return keep("thread has no branch");
        if (group.some((member) => member.branch !== thread.branch))
          return keep("a subagent thread's branch differs from this worktree's branch");
        const ancestors = settlementChain.slice(1);
        if (
          yield* hasPendingOrActiveSettleScript(
            [...members, ...ancestors].map((member) => member.id),
          )
        )
          return keep(waitForStop("settle script is queued or running"));
        if (
          [...group, ...ancestors].some(
            (member) =>
              member.settledAt !== null &&
              now - Math.max(DateTime.toEpochMillis(member.updatedAt), activityAt) <
                SETTLE_SCRIPT_GRACE_MS,
          )
        )
          return keep(waitForStop("settled moments ago"));
        const old =
          !deleted &&
          settings.worktreeAfterDays !== null &&
          activityAt < now - settings.worktreeAfterDays * DAY_MS;
        const settledFor =
          settledThread?.settledAt == null
            ? null
            : now - Math.max(DateTime.toEpochMillis(settledThread.settledAt), activityAt);
        const settledDays = settledFor === null ? null : Math.floor(settledFor / DAY_MS);
        const settled =
          settledFor !== null &&
          settings.worktreeSettledAfterDays !== null &&
          settledFor >= settings.worktreeSettledAfterDays * DAY_MS;
        // A worktree is unchanged before its first commit, so only finished threads qualify.
        const unchangedApplies =
          settings.worktreeUnchanged && (settledThread !== undefined || thread.archivedAt !== null);
        let eligible = deleted || old || settled;
        let removalReason = deleted
          ? "thread was deleted"
          : old
            ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} days`
            : `settled for ${settledDays} days`;
        const notDueReason =
          !deleted && settings.worktreeAfterDays !== null
            ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} of ${settings.worktreeAfterDays} days`
            : settings.worktreeSettledAfterDays !== null
              ? settledFor === null
                ? "not settled"
                : `settled for ${settledDays} of ${settings.worktreeSettledAfterDays} days`
              : settings.worktreeOnMerge
                ? "not merged"
                : unchangedApplies
                  ? "has commits beyond the default branch"
                  : settings.worktreeUnchanged
                    ? "not settled"
                    : "no rules apply";
        // The merge and unchanged rules read Git, which a scratch folder does not have.
        if (scratch && !eligible)
          return keep(
            settings.worktreeAfterDays !== null || settings.worktreeSettledAfterDays !== null
              ? notDueReason
              : "no rules apply",
          );
        // Only Git-based rules can make a not-yet-due worktree eligible, so skip Git otherwise.
        if (!packagesOnly && !eligible && !unchangedApplies && !settings.worktreeOnMerge)
          return keep(notDueReason);
        // Re-read this path's threads and sessions so new activity cancels removal; full per-worktree snapshots take seconds.
        const blockedSinceCheck = Effect.fnUntraced(function* (pruning = false) {
          const latestProjects = yield* projectStore.listShells();
          if (yield* containsProjectRoot(guardedPaths, [project, ...latestProjects]))
            return "contains a project checkout";
          const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
          const bindingKeys = yield* Effect.forEach(bindings, (binding) =>
            canonical(binding.worktreePath),
          );
          if (pruning) {
            if (
              bindings.some(
                (binding, index) =>
                  binding.threadId !== thread.id &&
                  workspaceRootsOverlap(path, guardedPaths, [
                    binding.worktreePath,
                    bindingKeys[index]!,
                  ]),
              )
            )
              return "another thread uses this workspace";
            if (scripts?.isActive && (yield* scripts.isActive(thread.id, "setup")))
              return "setup script is running";
          }
          const latest = bindings.filter((_binding, index) => bindingKeys[index] === worktreeKey);
          if (deleted) {
            if (
              !resolveWorktreeCleanup(yield* settingsService.getSettings, thread.projectId)
                .worktreeOnDelete
            )
              return "thread or cleanup settings changed since check";
            // Durable deletion cleanup must succeed or be explicitly cancelled before removing its checkout.
            // Effects that failed before the deletion, or that it never enqueued, say nothing about it.
            const deletedAt = thread.deletedAt === null ? "" : DateTime.formatIso(thread.deletedAt);
            const pendingCleanup = yield* sql<{ status: string }>`
              SELECT status FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${thread.id} AND (
                status IN ('pending', 'running')
                OR (
                  status = 'failed'
                  AND created_at >= ${deletedAt}
                  AND effect_type IN ${sql.in(DELETION_CLEANUP_EFFECT_TYPES)}
                )
              )
            `.pipe(NodeSqliteClient.readOnly);
            // Failed effects never retry, so only running work can finish and free the path.
            if (pendingCleanup.some((row) => row.status !== "failed"))
              return waitForStop("thread deletion is still pending");
            if (pendingCleanup.length > 0) return "thread deletion is still pending";
          }
          // Load the union of bound threads and settlement ancestors through one strict filtered snapshot.
          const requestedIds = [
            ...new Set([
              ...latest.map((entry) => entry.threadId),
              ...ancestors.map((ancestor) => ancestor.id),
            ]),
          ];
          const latestShellsById =
            requestedIds.length === 0
              ? new Map<ThreadId, OrchestrationV2ThreadShell>()
              : yield* projections.getShellSnapshot({ threadIds: requestedIds }).pipe(
                  NodeSqliteClient.readOnly,
                  Effect.map(
                    (revalidated) =>
                      new Map(
                        [...revalidated.threads, ...revalidated.archivedThreads].map(
                          (shell) => [shell.id, shell] as const,
                        ),
                      ),
                  ),
                );
          const latestGroup = latest.flatMap((entry) => {
            const shell = latestShellsById.get(entry.threadId);
            return shell === undefined ? [] : [shell];
          });
          const latestKeys = yield* Effect.forEach(latestGroup, (shell) =>
            shell.worktreePath === null ? Effect.succeed(null) : canonical(shell.worktreePath),
          );
          const latestOwner = worktreeOwner(deleted ? [thread, ...latestGroup] : latestGroup);
          if (
            latestGroup.length !== group.length ||
            latestOwner?.id !== thread.id ||
            latestOwner?.branch !== thread.branch ||
            latestGroup.some((shell, index) => {
              const previous = group.find((member) => member.id === shell.id);
              return (
                previous === undefined ||
                shell.branch !== thread.branch ||
                !Equal.equals(shell.settledAt, previous.settledAt) ||
                (pruning && !Equal.equals(shell.lastVisitedAt, previous.lastVisitedAt)) ||
                (shell.settledAt !== null && !Equal.equals(shell.updatedAt, previous.updatedAt)) ||
                !storageCleanupThreadIdle(shell, now, serverSettings) ||
                latestKeys[index] !== worktreeKey ||
                storageCleanupActivityAt(shell) !== storageCleanupActivityAt(previous)
              );
            })
          )
            return waitForStop("thread activity or shared worktree changed since check");
          if (settlementChain.length > 1) {
            const latestSettlement = worktreeSettlementChain(
              latestGroup.find((shell) => shell.id === thread.id)!,
              latestShellsById,
              now,
              serverSettings,
            ).at(-1);
            if (
              latestSettlement?.id !== settledThread?.id ||
              !Equal.equals(latestSettlement?.settledAt, settledThread?.settledAt) ||
              !Equal.equals(latestSettlement?.updatedAt, settledThread?.updatedAt)
            )
              return "parent settlement changed since check";
          }
          // Sessions can outlive their run and can be shared across app threads.
          const sessionRows = yield* sql<{ sessionId: string; payload_json: string }>`
            SELECT provider_session_id AS "sessionId", payload_json
            FROM orchestration_v2_projection_provider_sessions
            WHERE status != 'stopped'
          `.pipe(NodeSqliteClient.readOnly);
          const sessions = yield* Effect.forEach(sessionRows, (row) =>
            decodeCleanupSession(row.payload_json).pipe(
              Effect.mapError(
                (cause) =>
                  new CleanupRowDecodeError({
                    record: `provider session ${row.sessionId}`,
                    cause,
                  }),
              ),
            ),
          );
          // Ready persisted sessions may have released their runtime; only live sessions protect the path.
          for (const session of sessions) {
            if (
              (yield* occupies(guardedPaths, session.cwd)) &&
              (yield* providerSessions.isLive(session.id))
            )
              return waitForStop("provider session is still open");
          }
          if (
            yield* hasPendingOrActiveSettleScript(
              deleted ? [thread.id, ...requestedIds] : requestedIds,
            )
          )
            return waitForStop("settle script is queued or running");
          return null;
        });
        const settingsChangedSinceCheck = Effect.gen(function* () {
          const currentSettings = yield* settingsService.getSettings;
          const current = resolveWorktreeCleanup(currentSettings, thread.projectId);
          return (
            currentSettings.autoResumeLimitedThreads !== serverSettings.autoResumeLimitedThreads ||
            Object.keys(settings).some(
              (key) =>
                current[key as keyof typeof settings] !== settings[key as keyof typeof settings],
            )
          );
        });
        const prune = Effect.fnUntraced(function* (
          checkout: string,
          repository: string,
          checkedHead?: string,
        ) {
          const branch = thread.branch;
          if (
            branch === null ||
            members.length !== 1 ||
            storageCleanupActivityAt(thread) >= cutoff ||
            (thread.lastVisitedAt != null &&
              DateTime.toEpochMillis(thread.lastVisitedAt) >= cutoff) ||
            (yield* worktreePathReason(checkout)) !== null
          )
            return 0;
          return yield* prunePackages({
            checkout,
            repository,
            workspace: guardedPath,
            branch,
            cutoff,
            roots: taskFolder === null ? worktreePaths : taskFolderWorkspaceRoots(taskFolder),
            ...(checkedHead === undefined ? {} : { checkedHead }),
            blocked: Effect.gen(function* () {
              canonicalPaths.clear();
              const latest = yield* settingsService.getSettings;
              return (
                (yield* blockedSinceCheck(true)) !== null ||
                (yield* settingsChangedSinceCheck) ||
                !Equal.equals(
                  resolveProjectSettings(latest, thread.projectId).settings.worktreeCleanup,
                  policy,
                ) ||
                latest.worktreesDirectory !== serverSettings.worktreesDirectory ||
                !Equal.equals(
                  latest.previousWorktreesDirectories,
                  serverSettings.previousWorktreesDirectories,
                ) ||
                (yield* worktreePathReason(checkout)) !== null ||
                (yield* branchChanged(checkout, branch))
              );
            }).pipe(Effect.orElseSucceed(() => true)),
            inspect: (folders, final) =>
              measureWorktree(checkout, final ? "markers-only" : "plain-folder", {
                folders,
                cutoff,
              }).pipe(Effect.map(({ bytes, reason }) => (reason === null ? bytes : null))),
          });
        });
        const prunedReason = "Deleted ignored node_modules to free disk space";
        if (packagesOnly) {
          if (taskFolder !== null && !taskFolder.projectIsWorktree) return;
          const bytes = yield* prune(worktreePath, project.workspaceRoot);
          if (bytes > 0) entries.push({ ...entry, reason: prunedReason, bytes });
          return;
        }
        if (scratch) {
          const threadIds = group.map((member) => member.id);
          const blocked =
            (yield* scratchKeepReason(worktreePath, threadIds, settings)) ??
            (yield* blockedSinceCheck());
          if (blocked !== null) return keep(blocked);
          const inspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
          if (inspection.reason !== null) return keep(inspection.reason);
          return yield* withRemovalLease(
            worktreePath,
            Effect.gen(function* () {
              // Walked again under the lease: a repository deleted with the folder is gone for good.
              const finalInspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
              if (finalInspection.reason !== null) return keep(finalInspection.reason);
              // The walk takes time, so the cheap checks run last, right before removal.
              const blockedWhileMeasuring =
                (yield* scratchKeepReason(worktreePath, threadIds, settings)) ??
                (yield* blockedSinceCheck());
              if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
              yield* fs.remove(worktreePath, { recursive: true });
              entries.push({
                ...entry,
                outcome: "removed",
                reason: sentence(removalReason),
                bytes: inspection.bytes,
              });
              // The stored path stays so the next turn recreates the folder, empty.
              yield* Effect.logInfo("storage cleanup removed scratch folder", {
                threadId: thread.id,
              });
            }),
          );
        }
        if (taskFolder !== null) {
          // Merged and unchanged compare one branch with one default branch; a task folder has
          // a repository per folder, so only age, settling and deletion remove it.
          if (!eligible) return keep(notDueReason);
          // Nothing lays out a linked plain project folder any more, so a live thread whose folder
          // was pruned could never send again. Only deleting the thread removes it.
          if (!deleted && !taskFolder.projectIsWorktree)
            return keep("links a plain project folder that cannot be restored");
          const blockedTaskFolder = yield* blockedSinceCheck();
          if (blockedTaskFolder !== null) return keep(blockedTaskFolder);
          const pruneCandidates = new Map<string, { repository: string; head: string }>();
          const changed: { path: string; reason: string }[] = [];
          yield* withRemovalLease(
            worktreePath,
            Effect.gen(function* () {
              const blockedSinceLease = yield* blockedSinceCheck();
              if (blockedSinceLease !== null) return keep(blockedSinceLease);
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
              const checkoutBytes = new Map<string, number | null>();
              const admins = new Map<string, typeof WorktreeAdmin.Type>();
              // Each checkout passes the checks a single worktree does, or it stays.
              const result = yield* taskFolders.remove({
                root: taskFolder.root,
                force: false,
                forget: deleted,
                inspect: (checkout) =>
                  inspectCheckout(
                    checkout.worktreePath,
                    thread.branch,
                    settings,
                    settingsChangedSinceCheck,
                  ).pipe(
                    Effect.tap((inspected) =>
                      Effect.sync(() => {
                        const { bytes, admin } = inspected;
                        if ("pruneAt" in inspected && inspected.pruneAt !== undefined)
                          pruneCandidates.set(checkout.worktreePath, {
                            repository: checkout.repositoryPath,
                            head: inspected.pruneAt,
                          });
                        checkoutBytes.set(checkout.worktreePath, bytes);
                        if (admin !== undefined) admins.set(checkout.worktreePath, admin);
                      }),
                    ),
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(Path.Path, path),
                  ),
              });
              for (const removedPath of result.removed)
                entries.push({
                  ...entry,
                  path: removedPath,
                  outcome: "removed",
                  reason: sentence(removalReason),
                  bytes: checkoutBytes.get(removedPath) ?? null,
                });
              for (const keptCheckout of result.kept) {
                if (pruneCandidates.has(keptCheckout.path)) {
                  changed.push(keptCheckout);
                  continue;
                }
                entries.push({
                  ...entry,
                  path: keptCheckout.path,
                  reason: sentence(keptCheckout.reason),
                });
                const admin = admins.get(keptCheckout.path);
                if (admin !== undefined)
                  yield* noteLeftover(admin, { ...entry, path: keptCheckout.path });
              }
              if (result.kept.length > 0 && deleted && settings.worktreeOnDelete)
                kept.push(worktreePath);
              yield* gitManager.invalidateStatus(project.workspaceRoot);
              yield* Effect.logInfo("storage cleanup removed task folder", {
                threadId: thread.id,
                removed: result.removed.length,
                kept: result.kept.length,
              });
            }),
            [worktreePath, ...taskFolderWorkspaceRoots(taskFolder)],
          );
          // Package measurement can be slow. Release the task-folder lease and recheck before pruning.
          for (const checkout of changed) {
            const { repository, head } = pruneCandidates.get(checkout.path)!;
            const bytes = yield* prune(checkout.path, repository, head);
            entries.push({
              ...entry,
              path: checkout.path,
              bytes: bytes || null,
              reason: sentence(checkout.reason) + (bytes ? ". " + prunedReason : ""),
            });
          }
          return;
        }
        const pathReason = yield* worktreePathReason(worktreePath);
        if (pathReason !== null) return keep(pathReason);
        if (yield* containsProjectRoot(worktreePaths, [project, ...projects]))
          return keep("contains a project checkout");
        if (yield* branchChanged(worktreePath, thread.branch)) {
          // A deleted owner cannot follow, so its remaining subagents stay on its branch.
          if (!deleted) yield* followBranch(worktreePath);
          return keep("repository or branch changed");
        }
        const head = yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" });
        if (!eligible) {
          const repositoryCwd = path.resolve(project.workspaceRoot);
          const remotes = yield* git.execute({
            operation: "StorageCleanup.listRemotes",
            cwd: repositoryCwd,
            args: ["remote"],
          });
          const remote =
            remotes.stdout.trim() === ""
              ? null
              : yield* git.resolvePrimaryRemoteName(repositoryCwd);
          let branch: string | null | undefined;
          let defaultRef: string;
          if (remote === null) {
            if (!unchangedApplies)
              return keep(
                settings.worktreeUnchanged
                  ? notDueReason
                  : "no remote is configured for merged-worktree cleanup",
              );
            const projectHead = yield* git.execute({
              operation: "StorageCleanup.resolveProjectBranch",
              cwd: repositoryCwd,
              args: ["symbolic-ref", "--quiet", "HEAD"],
              allowNonZeroExit: true,
            });
            if (projectHead.exitCode !== 0) return keep("project branch is unavailable");
            defaultRef = projectHead.stdout.trim();
            branch = defaultRef.slice("refs/heads/".length);
          } else {
            const defaultBranchKey = `${repositoryCwd}\0${remote}`;
            branch = defaultBranches.get(defaultBranchKey);
            if (branch === undefined) {
              branch = yield* git.resolveDefaultBranchName(repositoryCwd, remote);
              // Without a local HEAD ref, only the remote can identify its default;
              // a conventional name may be a feature branch.
              if (branch === null) {
                branch = yield* git
                  .execute({
                    operation: "StorageCleanup.resolveDefaultBranch",
                    cwd: repositoryCwd,
                    args: ["ls-remote", "--symref", "--", remote, "HEAD"],
                    env: NON_INTERACTIVE_GIT_ENV,
                    timeoutMs: 20_000,
                  })
                  .pipe(
                    Effect.map(
                      (result) =>
                        /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(result.stdout)?.[1] ?? null,
                    ),
                    Effect.orElseSucceed(() => null),
                  );
              }
              defaultBranches.set(defaultBranchKey, branch);
            }
            if (branch === null) return keep("default branch is unavailable");
            defaultRef = `refs/remotes/${remote}/${branch}`;
            const refreshed =
              refreshedDefaultRefs.get(repositoryCwd) ??
              new Map<string, Exit.Exit<void, GitCommandError>>();
            let refresh = refreshed.get(defaultRef);
            if (refresh === undefined) {
              refresh = yield* Effect.exit(
                git.fetchRemoteTrackingBranch({
                  cwd: repositoryCwd,
                  remoteName: remote,
                  remoteBranch: branch,
                }),
              );
              refreshed.set(defaultRef, refresh);
              refreshedDefaultRefs.set(repositoryCwd, refreshed);
            }
            yield* refresh;
          }
          const base = yield* git.resolveCommit({
            cwd: worktreePath,
            revision: defaultRef,
          });
          const ancestor = yield* git.execute({
            operation: "StorageCleanup.integratedBranch",
            cwd: worktreePath,
            args: ["merge-base", "--is-ancestor", head.commitSha, base.commitSha],
            allowNonZeroExit: true,
          });
          const integrated = ancestor.exitCode === 0;
          eligible = integrated && unchangedApplies;
          if (eligible)
            removalReason =
              remote === null
                ? "no commits beyond the project branch"
                : "no commits beyond the default branch";
          // A subagent's isolated branch ships through its parent's pull request or a direct
          // merge, never a pull request of its own, so a finished one counts once on the default.
          const subagentFinished =
            settings.worktreeOnMerge &&
            thread.lineage.relationshipToParent === "subagent" &&
            settledThread !== undefined;
          if (!eligible && integrated && remote !== null && subagentFinished) {
            eligible = true;
            removalReason = "work is on the default branch";
          }
          if (!eligible && remote !== null && settings.worktreeOnMerge && thread.branch !== null) {
            const pullRequest = yield* branchPullRequest(worktreePath, thread.branch);
            eligible = storageCleanupPullRequestMerged(pullRequest, {
              branch: thread.branch,
              defaultBranch: branch,
              headSha: head.commitSha,
              integrated,
            });
            if (eligible) removalReason = "pull request was merged";
          }
          // Squash and rebase merges leave a subagent's commits off the default branch, so
          // its work counts as shipped when a parent's merged pull request head contains it.
          if (!eligible && subagentFinished && remote !== null) {
            const seen = new Set<string>([thread.id]);
            let child: Pick<OrchestrationV2ThreadShell, "lineage"> = thread;
            while (!eligible && child.lineage.relationshipToParent === "subagent") {
              const parent = threadsById.get(child.lineage.parentThreadId!);
              if (parent === undefined || seen.has(parent.id)) break;
              seen.add(parent.id);
              child = parent;
              if (parent.branch === null || parent.branch === thread.branch) continue;
              const pullRequest = yield* branchPullRequest(worktreePath, parent.branch);
              const headSha = pullRequest?.headSha;
              if (
                pullRequest?.state !== "merged" ||
                pullRequest.baseRef !== branch ||
                typeof headSha !== "string" ||
                !/^[0-9a-f]{40,64}$/i.test(headSha)
              )
                continue;
              const shipped = yield* git.execute({
                operation: "StorageCleanup.shippedThroughParent",
                cwd: worktreePath,
                args: ["merge-base", "--is-ancestor", head.commitSha, headSha],
                allowNonZeroExit: true,
              });
              eligible = shipped.exitCode === 0;
              if (eligible) removalReason = "parent's pull request was merged";
            }
          }
          if (!eligible && remote === null)
            return keep(integrated ? notDueReason : "has commits beyond the project branch");
        }
        if (!eligible) return keep(notDueReason);
        // A full status walks the whole checkout, so only a removable worktree pays for it.
        const changes = yield* localChangesReason(worktreePath, settings);
        if (changes !== null) {
          const bytes = yield* prune(worktreePath, project.workspaceRoot, head.commitSha);
          if (bytes === 0) return keep(changes);
          if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
          entries.push({ ...entry, reason: sentence(changes) + ". " + prunedReason, bytes });
          return;
        }
        const blocked = yield* blockedSinceCheck();
        if (blocked !== null) return keep(blocked);
        // Keep the full size measurement outside the lease so provider startup need not wait for it.
        const inspection = yield* measureWorktree(worktreePath, true);
        if (inspection.reason !== null) return keep(inspection.reason);
        const bytes = inspection.bytes;
        yield* withRemovalLease(
          worktreePath,
          Effect.gen(function* () {
            const finalInspection = yield* measureWorktree(worktreePath, "markers-only");
            if (finalInspection.reason !== null) return keep(finalInspection.reason);
            const pathReason = yield* worktreePathReason(worktreePath);
            if (pathReason !== null) return keep(pathReason);
            const blockedWhileMeasuring = yield* blockedSinceCheck();
            if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
            if (yield* branchChanged(worktreePath, thread.branch))
              return keep("repository or branch changed since check");
            if (
              (yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" })).commitSha !==
              head.commitSha
            )
              return keep("commit changed since check");
            const finalChanges = yield* localChangesReason(worktreePath, settings);
            if (finalChanges !== null) return keep(finalChanges);
            if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
            const submodules = yield* submoduleRemoval(worktreePath, settings);
            if (submodules.reason !== null) return keep(submodules.reason);
            if (submodules.force) {
              const changes = yield* localChangesReason(worktreePath, settings);
              if (changes !== null) return keep(changes);
            }
            const repository = yield* worktreeRepository(worktreePath);
            const lock = yield* inspectWorktreeLock(worktreePath);
            if (lock.admin === null) return keep(lock.keep);
            // Forced removal already discards local files; do not widen its final-check window.
            if (settings.worktreeKeepWhen === "tracked-changes" && !submodules.force)
              yield* cleanupGit(worktreePath, ["clean", "-ffdx"], "git clean");
            yield* removeLinkedWorktree({
              operation: "StorageCleanup.cleanupGit",
              cwd: repository,
              worktreePath,
              // Git requires force for submodules; recursive checks above cannot make removal atomic.
              force: submodules.force,
              execute: git.execute,
              run: (args) => cleanupGit(repository, [...args], "git worktree remove"),
            }).pipe(Effect.tapError(() => noteLeftover(lock.admin, entry)));
            entries.push({ ...entry, outcome: "removed", reason: sentence(removalReason), bytes });
            yield* gitManager.invalidateStatus(project.workspaceRoot);
            // Preserve branch/path so ProviderTurnStartService can recreate the checkout on resume.
            yield* Effect.logInfo("storage cleanup removed worktree", { threadId: thread.id });
          }),
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (error._tag === "WorkspaceBusyError") return keep(error.message);
            entries.push({
              ...entry,
              outcome: "failed",
              reason: cleanupFailureReason(error),
            });
            if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
            yield* Effect.logWarning("storage cleanup failed for worktree", {
              threadId: thread.id,
              error,
            });
          }),
        ),
      );
    }
    return { waiting, kept };
  });

  const removeRotatedLog = Effect.fn("StorageCleanup.removeRotatedLog")(
    function* (target: string, expected: FileSystem.File.Info) {
      if (Option.isNone(expected.ino) || expected.ino.value === 0n) return false;
      if ((yield* fs.realPath(target)) !== target) return false;
      const current = yield* fs.lstat(target);
      if (
        current.type !== "File" ||
        current.dev !== expected.dev ||
        Option.getOrNull(current.ino) !== expected.ino.value ||
        Option.getOrNull(current.mtime)?.getTime() !== Option.getOrNull(expected.mtime)?.getTime()
      )
        return false;
      yield* fs.remove(target);
      return true;
    },
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    Effect.uninterruptible,
    withLogRotationLock,
  );

  // Agents and log rotation delete files while a sweep walks them.
  const unlessMissing = <A>(effect: Effect.Effect<A, PlatformError>) =>
    effect.pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));

  const cleanFiles = Effect.fn("StorageCleanup.cleanFiles")(function* (
    root: string,
    days: number | null,
    now: number,
    rotatedLogs: boolean,
    removed: { files: number; bytes: number },
  ) {
    if (days === null || !(yield* fs.exists(root))) return removed;
    // A symlinked parent (a linked T3 home) is fine; a symlinked folder is not.
    const realRoot = yield* fs.realPath(root);
    const realParent = yield* fs.realPath(path.dirname(root));
    if (realRoot !== path.join(realParent, path.basename(root))) return removed;
    const cutoff = now - days * DAY_MS;
    const modifiedBefore = (stat: FileSystem.File.Info) =>
      Option.exists(stat.mtime, (mtime) => mtime.getTime() < cutoff);
    const retentionChanged = settingsService.getSettings.pipe(
      Effect.map(
        ({ storageCleanup }) =>
          (rotatedLogs
            ? storageCleanup.logsAfterDays
            : storageCleanup.browserArtifactsAfterDays) !== days,
      ),
    );
    /** Returns false once the retention changed, which ends the whole scan. */
    const visit = Effect.fn("StorageCleanup.visitFiles")(function* (
      directory: string,
    ): Effect.fn.Return<boolean, PlatformError | ServerSettingsError> {
      for (const name of (yield* unlessMissing(fs.readDirectory(directory))) ?? []) {
        const target = path.join(directory, name);
        if (!inside(realRoot, target)) continue;
        const stat = yield* unlessMissing(fs.lstat(target));
        if (stat === null || stat.type === "SymbolicLink") continue;
        // For logs the canonical path is checked under the rotation lock.
        if (
          (!rotatedLogs || stat.type === "Directory") &&
          (yield* unlessMissing(fs.realPath(target))) !== target
        )
          continue;
        if (
          stat.type === "Directory" &&
          (rotatedLogs || (directory === realRoot && isBrowserArtifactThreadDirectoryName(name)))
        ) {
          const removedBefore = removed.files;
          if (!(yield* visit(target))) return false;
          // A new empty folder may be waiting for the capture it was just created for.
          if (rotatedLogs || (removed.files === removedBefore && !modifiedBefore(stat))) continue;
          if ((yield* unlessMissing(fs.readDirectory(target)))?.length !== 0) continue;
          if (yield* retentionChanged) return false;
          // Unlike a recursive remove, rmdir refuses a folder that gained a file meanwhile.
          yield* Effect.tryPromise({
            try: () => NodeFSP.rmdir(target),
            catch: (cause) => new ArtifactFolderRemoveError({ cause }),
          }).pipe(Effect.ignore({ log: true }));
        } else if (stat.type === "File" && (!rotatedLogs || /\.(?:log|ndjson)\.\d+$/.test(name))) {
          if (!modifiedBefore(stat)) continue;
          if (yield* retentionChanged) return false;
          const deleted = rotatedLogs
            ? yield* removeRotatedLog(target, stat)
            : (yield* unlessMissing(fs.remove(target).pipe(Effect.as(true)))) !== null;
          if (!deleted) continue;
          removed.files++;
          removed.bytes += Number(stat.size);
        }
      }
      return true;
    });
    yield* visit(realRoot);
    return removed;
  });

  // Receipts have no timestamp, so they expire with the threads that can replay or repeat them.
  const pruneCleanupReceipts = Effect.fn("StorageCleanup.pruneCleanupReceipts")(function* (
    now: number,
  ) {
    const cutoff = DateTime.formatIso(DateTime.makeUnsafe(now - CLEANUP_RECEIPT_RETENTION_MS));
    yield* sql`
      DELETE FROM worktree_cleanup_requests
      WHERE EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads AS thread
        WHERE thread.thread_id IN (
          worktree_cleanup_requests.caller_thread_id, worktree_cleanup_requests.target_thread_id
        )
          AND thread.deleted_at < ${cutoff}
      )
    `;
  });

  // Only deleted threads' worktrees wait on session stops: any stop while one waits, or a stop inside one kept for another reason.
  // A deletion stays pending until a sweep that started after it finishes.
  let deletedWorktreeWaits = true;
  let keptDeletedWorktrees: ReadonlyArray<string> = [];
  let deletions = 0;
  let sweptDeletions = 0;
  const sweptRef = yield* SubscriptionRef.make<SweepResult | null>(null);
  const sweep = Effect.fn("StorageCleanup.sweep")(function* () {
    const deletionsAtStart = deletions;
    const now = yield* Clock.currentTimeMillis;
    yield* patches.cleanup(now).pipe(Effect.ignore({ log: true }));
    yield* pruneCleanupReceipts(now).pipe(Effect.ignore({ log: true }));
    const serverSettings = yield* settingsService.getSettings;
    const settings = serverSettings.storageCleanup;
    const entries: StorageCleanupReportEntry[] = [];
    yield* retryLeftovers(entries).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          entries.push({
            kind: "worktree",
            outcome: "failed",
            reason: `Could not read the record of leftover git metadata: ${cleanupFailureReason(error)}`,
            path: leftoversPath,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          yield* Effect.logWarning("storage cleanup could not read leftover git metadata", {
            error,
          });
        }),
      ),
    );
    const deletedWorktrees = yield* cleanWorktrees(serverSettings, now, entries).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          entries.push({
            kind: "worktree",
            outcome: "failed",
            reason: cleanupFailureReason(error),
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          yield* Effect.logWarning("worktree cleanup failed", { error });
          return { waiting: true, kept: [] };
        }),
      ),
    );
    deletedWorktreeWaits = deletedWorktrees.waiting;
    keptDeletedWorktrees = deletedWorktrees.kept;
    sweptDeletions = deletionsAtStart;
    for (const category of [
      {
        kind: "browser-artifacts" as const,
        root: config.browserArtifactsDir,
        days: settings.browserArtifactsAfterDays,
        label: "browser artifacts",
      },
      {
        kind: "logs" as const,
        root: config.logsDir,
        days: settings.logsAfterDays,
        label: "rotated logs",
      },
    ]) {
      if (category.days === null) continue;
      const removed = { files: 0, bytes: 0 };
      yield* cleanFiles(category.root, category.days, now, category.kind === "logs", removed).pipe(
        Effect.map(({ files, bytes }) =>
          entries.push({
            kind: category.kind,
            outcome: files > 0 ? "removed" : "kept",
            reason: files === 0 ? "No expired files" : `Removed ${files} ${category.label}`,
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: files > 0 ? bytes : null,
            files: files > 0 ? files : null,
          }),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              kind: category.kind,
              outcome: "failed",
              reason: cleanupFailureReason(error),
              path: null,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: removed.files > 0 ? removed.bytes : null,
              files: removed.files > 0 ? removed.files : null,
            });
            yield* Effect.logWarning("storage file cleanup failed", { kind: category.kind, error });
          }),
        ),
      );
    }
    const counts = { removed: 0, kept: 0, failed: 0 };
    let bytesFreed = 0;
    for (const entry of entries) {
      counts[entry.outcome]++;
      // For a kept checkout, only bytes actually reclaimed from packages are reported.
      bytesFreed += entry.bytes ?? 0;
    }
    if (counts.removed > 0 || counts.failed > 0 || bytesFreed > 0) {
      yield* Effect.logInfo("storage cleanup finished", { ...counts, bytesFreed });
    }
    const result: SweepResult = { entries, counts, bytesFreed };
    yield* SubscriptionRef.set(sweptRef, result);
    return result;
  });
  const automaticSweepQueued = yield* Ref.make(false);
  const worker = yield* makeDrainableWorker(
    (completion: Deferred.Deferred<SweepResult, ServerSettingsError> | undefined) =>
      (completion === undefined ? Ref.set(automaticSweepQueued, false) : Effect.void).pipe(
        Effect.andThen(sweep()),
        Effect.exit,
        Effect.flatMap((exit) =>
          completion === undefined
            ? exit.pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("storage cleanup failed", { cause }),
                ),
              )
            : Deferred.done(completion, exit).pipe(Effect.asVoid),
        ),
      ),
  );
  const requestSweep = Ref.getAndSet(automaticSweepQueued, true).pipe(
    Effect.flatMap((queued) => (queued ? Effect.void : worker.enqueue(undefined))),
  );

  const start = Effect.fn("StorageCleanup.start")(function* () {
    const changes = yield* settingsService.subscribeChanges;
    const events = engine.streamReactorEvents("lifecycle");
    let lastSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    yield* forkParked(
      requestSweep.pipe(
        Effect.andThen(worker.drain),
        Effect.repeat(Schedule.spaced("1 hour")),
        Effect.asVoid,
      ),
    );
    yield* forkParked(
      Stream.runForEach(changes, (settings) => {
        if (
          Equal.equals(settings.storageCleanup, lastSettings.storageCleanup) &&
          Equal.equals(settings.worktreeCleanup, lastSettings.worktreeCleanup) &&
          sameProjectWorktreePolicies(settings, lastSettings)
        )
          return Effect.void;
        lastSettings = settings;
        return requestSweep;
      }),
    );
    yield* forkParked(
      Stream.runForEach(events, (event) => {
        if (event.type === "thread.deleted") deletions++;
        else if (
          event.type !== "provider-session.updated" ||
          (event.payload.status !== "stopped" && event.payload.status !== "error")
        )
          return Effect.void;
        else if (!deletedWorktreeWaits && deletions === sweptDeletions) {
          const cwd = pathKey(event.payload.cwd);
          if (
            !keptDeletedWorktrees.some(
              (worktreePath) => pathKey(worktreePath) === cwd || inside(worktreePath, cwd),
            )
          )
            return Effect.void;
        }
        if (!anyWorktreePolicy(lastSettings, (rules) => rules.worktreeOnDelete)) return Effect.void;
        return event.type === "provider-session.updated" && event.payload.status === "error"
          ? providerSessions
              .isLive(event.payload.id)
              .pipe(Effect.flatMap((live) => (live ? Effect.void : requestSweep)))
          : requestSweep;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Storage cleanup event stream failed", { cause }),
        ),
      ),
    );
  });
  yield* start();
  return {
    drain: worker.drain,
    /** Tests only: one sweep queued behind any running one, with its decisions. */
    sweepNow: Effect.gen(function* () {
      const completion = yield* Deferred.make<SweepResult, ServerSettingsError>();
      yield* worker.enqueue(completion);
      return yield* Deferred.await(completion);
    }),
    /** Tests only: each finished sweep's decisions, starting with the latest. */
    sweeps: SubscriptionRef.changes(sweptRef),
  };
});

export const layer = Layer.effect(
  StorageCleanup,
  make.pipe(Effect.map(({ drain }) => StorageCleanup.of({ drain }))),
);
