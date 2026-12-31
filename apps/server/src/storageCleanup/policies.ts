import {
  GitCommandError,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ServerSettings,
  type ThreadId,
  type WorktreeCleanupRules,
} from "@hobotnica/contracts";
import { resolveProjectSettings, resolveWorktreeCleanup } from "@hobotnica/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import type * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";

import type * as GitManager from "../git/GitManager.ts";
import { threadHasQueuedTurnStart } from "../orchestration-v2/ThreadSettlementService.ts";
import { MAX_OVERDUE_ARM_MS } from "../orchestration-v2/UsageLimitRecoveryWorker.ts";
import { isStrictChildOfRoot } from "../workspace/pathContainment.ts";

export const DAY_MS = 86_400_000;
// A client can still replay a cleanup request shortly after its thread is deleted.
export const CLEANUP_RECEIPT_RETENTION_MS = 7 * DAY_MS;
export const DEFAULT_PACKAGE_IDLE_DAYS = 7;
// Give settle scripts time to open terminals that protect the worktree.
export const SETTLE_SCRIPT_GRACE_MS = 60_000;

export const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const isGitCommandError = Schema.is(GitCommandError);

export const errorCode = (error: PlatformError) =>
  error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined;

export function cleanupFailureReason(error: { readonly message: string }) {
  return isGitCommandError(error)
    ? `${error.command}: ${error.detail.split(/\r?\n/)[0]}${error.reason ? ` (${error.reason})` : ""}`
    : (error.message.split(/\r?\n/)[0] ?? error.message);
}

export function makePathHelpers(path: Path.Path, isWindows: boolean) {
  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const inside = (root: string, target: string) =>
    isStrictChildOfRoot(path, pathKey(target), pathKey(root));
  return { pathKey, inside };
}

export const worktreeCleanupEnabled = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeOnMerge ||
  rules.worktreeOnDelete ||
  rules.worktreeUnchanged;

const worktreePolicyScopes = (settings: ServerSettings): ReadonlyArray<ProjectId | null> => [
  null,
  ...(Object.keys(settings.projectSettingsOverrides) as ProjectId[]),
];

export const anyWorktreePolicy = (
  settings: ServerSettings,
  predicate: (rules: WorktreeCleanupRules) => boolean,
): boolean =>
  worktreePolicyScopes(settings).some((projectId) =>
    predicate(resolveWorktreeCleanup(settings, projectId)),
  );

/** An unset policy still prunes idle packages, so only explicit ones turn a sweep off. */
export const worktreeCleanupOff = (settings: ServerSettings): boolean =>
  worktreePolicyScopes(settings).every(
    (projectId) =>
      resolveProjectSettings(settings, projectId).settings.worktreeCleanup !== null &&
      !worktreeCleanupEnabled(resolveWorktreeCleanup(settings, projectId)),
  );

export function sameProjectWorktreePolicies(left: ServerSettings, right: ServerSettings): boolean {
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
  options?: { readonly allowCompletedCleanupFence?: boolean },
): boolean {
  return thread.worktreePath !== null && threadIdle(thread, now, settings, options);
}

function threadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
  options?: { readonly allowCompletedCleanupFence?: boolean },
): boolean {
  return (
    (thread.worktreeCleanupState === undefined ||
      (options?.allowCompletedCleanupFence === true &&
        thread.worktreeCleanupState.status === "completed")) &&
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
export function worktreeOwner<T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">>(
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

/**
 * Whether `deleted` (with a cleanup fence) owns all `group` members as completed-fenced
 * subagent descendants, even when an intermediate subagent parent moved elsewhere or was deleted.
 */
export function deletedFencedWorktreeOwner(
  deleted: Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "worktreeCleanupState">,
  group: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "worktreeCleanupState">>,
  knownById: ReadonlyMap<ThreadId, Pick<OrchestrationV2ThreadShell, "id" | "lineage">>,
): ReadonlyArray<ThreadId> | null {
  if (deleted.worktreeCleanupState === undefined || group.length === 0) return null;
  const externalAncestors = new Set<ThreadId>();
  for (const member of group) {
    if (member.worktreeCleanupState?.status !== "completed") return null;
    let current: Pick<OrchestrationV2ThreadShell, "id" | "lineage"> = member;
    const seen = new Set<ThreadId>();
    while (current.id !== deleted.id) {
      if (seen.has(current.id) || current.lineage.relationshipToParent !== "subagent") return null;
      seen.add(current.id);
      const parentId = current.lineage.parentThreadId;
      if (parentId === null) return null;
      if (parentId === deleted.id) break;
      const parent = knownById.get(parentId);
      if (parent === undefined) return null;
      if (!group.some((entry) => entry.id === parentId)) externalAncestors.add(parentId);
      current = parent;
    }
  }
  return [...externalAncestors];
}

export function worktreeSettlementChain(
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

export function evaluateWorktreeEligibility(input: {
  readonly deleted: boolean;
  readonly settings: WorktreeCleanupRules;
  readonly activityAt: number;
  readonly now: number;
  readonly settledThread: Pick<OrchestrationV2ThreadShell, "settledAt"> | undefined;
  readonly archivedAt: OrchestrationV2ThreadShell["archivedAt"];
}) {
  const { deleted, settings, activityAt, now, settledThread, archivedAt } = input;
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
    settings.worktreeUnchanged && (settledThread !== undefined || archivedAt !== null);
  const eligible = deleted || old || settled;
  const removalReason = deleted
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
  return { unchangedApplies, eligible, removalReason, notDueReason };
}
