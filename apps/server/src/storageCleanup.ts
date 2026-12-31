import {
  GitCommandError,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
  ThreadId,
} from "@hobotnica/contracts";
import type {
  OrchestrationV2ThreadShell,
  ServerSettings,
  ServerSettingsError,
  StorageCleanupReportEntry,
  WorktreeCleanupRules,
} from "@hobotnica/contracts";
import { resolveWorktreeHobotnicaHome } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { resolveProjectSettings, resolveWorktreeCleanup } from "@hobotnica/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import { makeDrainableWorker } from "./lib/DrainableWorker.ts";
import * as NodeSqliteClient from "./lib/nodeSqliteClient.ts";
import { DELETION_CLEANUP_EFFECT_TYPES } from "./orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as WorktreeBranchSync from "./orchestration-v2/WorktreeBranchSync.ts";
import { scratchFolderRoot } from "./project/ManagedProjectFolders.ts";
import * as WorktreeSetupRunner from "./project/WorktreeSetupRunner.ts";
import { makePatchFiles } from "./pullRequest/PullRequestPatchFiles.ts";
import { forkParked } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import { makeFileSweep } from "./storageCleanup/fileSweep.ts";
import { makeWorktreeLeftovers, type WorktreeAdmin } from "./storageCleanup/leftovers.ts";
import {
  anyWorktreePolicy,
  CLEANUP_RECEIPT_RETENTION_MS,
  cleanupFailureReason,
  DAY_MS,
  DEFAULT_PACKAGE_IDLE_DAYS,
  evaluateWorktreeEligibility,
  makePathHelpers,
  sameProjectWorktreePolicies,
  sentence,
  SETTLE_SCRIPT_GRACE_MS,
  storageCleanupActivityAt as computeStorageCleanupActivityAt,
  storageCleanupPullRequestMerged as isStorageCleanupPullRequestMerged,
  storageCleanupThreadIdle as isStorageCleanupThreadIdle,
  worktreeCleanupEnabled,
  worktreeCleanupOff,
  deletedFencedWorktreeOwner,
  worktreeOwner,
  worktreeSettlementChain,
} from "./storageCleanup/policies.ts";
import { makeWorktreeInspector } from "./storageCleanup/worktreeInspect.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { isLinkedWorktree, removeLinkedWorktree } from "./vcs/worktreeRemoval.ts";
import { makePruneWorktreePackages } from "./workspace/pruneWorktreePackages.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import {
  canonicalWorkspacePath,
  taskFolderWorkspaceRoots,
  withWorkspaceCleanupReservation,
  withWorkspaceLease,
  workspaceRootsOverlap,
} from "./workspace/workspaceLease.ts";
import { isFilesystemRoot, managedWorktreesDirectories } from "./worktreesDirectory.ts";

export const storageCleanupThreadIdle = isStorageCleanupThreadIdle;
export const storageCleanupActivityAt = computeStorageCleanupActivityAt;
export const storageCleanupPullRequestMerged = isStorageCleanupPullRequestMerged;

const decodeCleanupThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeCleanupSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);
const decodeWorktreePath = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ worktreePath: Schema.NullOr(Schema.String) })),
);

class CleanupRowDecodeError extends Schema.TaggedError<CleanupRowDecodeError>()(
  "CleanupRowDecodeError",
  { record: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The saved record of ${this.record} could not be read.`;
  }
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
  const { pathKey, inside } = makePathHelpers(path, isWindows);
  const {
    measureWorktree,
    measureWorktreeBounded,
    containsProjectRoot,
    branchChanged,
    worktreeRepository,
    localChangesReason,
    submoduleRemoval,
    makeSweepMergeChecker,
  } = makeWorktreeInspector({
    git,
    gitManager,
    fs,
    path,
    pathKey,
    inside,
    pullRequestMerged: storageCleanupPullRequestMerged,
  });
  const { leftoversPath, inspectWorktreeLock, noteLeftover, retryLeftovers } =
    makeWorktreeLeftovers({ stateDir: config.stateDir, git, fs, path });
  const { sweepFiles } = makeFileSweep({
    browserArtifactsDir: config.browserArtifactsDir,
    logsDir: config.logsDir,
    settingsService,
    fs,
    path,
    inside,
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
    if (scripts === undefined) return false;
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
      _threadIds: ReadonlyArray<string>,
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
    const checkMergeEligibility = makeSweepMergeChecker();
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
    const deletedById = new Map(deletedThreads.map((thread) => [thread.id, thread] as const));
    const allKnownById = new Map<ThreadId, Pick<OrchestrationV2ThreadShell, "id" | "lineage">>([
      ...threadsById,
      ...deletedById,
    ]);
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
                (worktreeOwner([deleted, ...group]) === deleted ||
                  deletedFencedWorktreeOwner(deleted, group, allKnownById) !== null),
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
        const fencedAncestors = deleted
          ? deletedFencedWorktreeOwner(thread, group, allKnownById)
          : null;
        if (members.length > 1 && worktreeOwner(members) === undefined && fencedAncestors === null)
          return keep(`shared by ${members.length} threads`);
        if (project === undefined) return keep("project is unavailable");
        if (
          !group.every((member) =>
            storageCleanupThreadIdle(member, now, serverSettings, {
              allowCompletedCleanupFence: deleted,
            }),
          )
        )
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
        const initialEligibility = evaluateWorktreeEligibility({
          deleted,
          settings,
          activityAt,
          now,
          settledThread,
          archivedAt: thread.archivedAt,
        });
        const { unchangedApplies, notDueReason } = initialEligibility;
        let { eligible, removalReason } = initialEligibility;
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
            if (scripts !== undefined && (yield* scripts.isActive(thread.id, "setup")))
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
              ...(fencedAncestors?.filter((ancestorId) => !deletedById.has(ancestorId)) ?? []),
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
          const latestKnownById = new Map<
            ThreadId,
            Pick<OrchestrationV2ThreadShell, "id" | "lineage">
          >([...latestShellsById, ...deletedById]);
          const latestOwner =
            worktreeOwner(deleted ? [thread, ...latestGroup] : latestGroup) ??
            (deleted && deletedFencedWorktreeOwner(thread, latestGroup, latestKnownById) !== null
              ? thread
              : undefined);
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
                !storageCleanupThreadIdle(shell, now, serverSettings, {
                  allowCompletedCleanupFence: deleted,
                }) ||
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
              const admins = new Map<string, WorktreeAdmin>();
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
          const mergeEligibility = yield* checkMergeEligibility({
            worktreePath,
            projectWorkspaceRoot: project.workspaceRoot,
            headCommitSha: head.commitSha,
            thread,
            threadsById,
            settledThread,
            settings,
            unchangedApplies,
            notDueReason,
          });
          if (!mergeEligibility.eligible) return keep(mergeEligibility.keepReason);
          eligible = true;
          removalReason = mergeEligibility.removalReason;
        }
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
    yield* sweepFiles(settings, now, entries);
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
