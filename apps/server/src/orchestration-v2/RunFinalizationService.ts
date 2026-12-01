import {
  CheckpointScopeId,
  EventId,
  ProjectId,
  RunId,
  ThreadId,
  type ChildWorkspaceArtifact,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as TurnCheckpointService from "./TurnCheckpointService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { VerificationOracleService } from "../vcs/VerificationOracleService.ts";
import * as EventSink from "./EventSink.ts";
import { truncateUtf8Head } from "./storageCaps.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export class RunFinalizationError extends Schema.TaggedError<RunFinalizationError>()(
  "RunFinalizationError",
  {
    threadId: ThreadId,
    runId: RunId,
    scopeId: CheckpointScopeId,
    operation: Schema.Literals(["refresh-workspace", "capture-checkpoint", "capture-workspace"]),
    cause: Schema.Defect(),
  },
) {}

export class RunFinalizationRefreshError extends Schema.TaggedError<RunFinalizationRefreshError>()(
  "RunFinalizationRefreshError",
  { cwd: Schema.String, cause: Schema.Defect() },
) {}

export class RunFinalizationObserver extends Context.Reference<{
  readonly refreshAfterTurn: (projectId: ProjectId) => Effect.Effect<void>;
  readonly refresh: (input: {
    readonly cwd: string;
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<void, RunFinalizationRefreshError>;
}>("t3/orchestration-v2/RunFinalizationObserver", {
  defaultValue: () => ({
    refresh: () => Effect.void,
    refreshAfterTurn: () => Effect.void,
  }),
}) {}

export class RunFinalizationService extends Context.Service<
  RunFinalizationService,
  {
    readonly finalize: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly scopeId: CheckpointScopeId;
    }) => Effect.Effect<void, RunFinalizationError>;
  }
>()("hobotnica/orchestration-v2/RunFinalizationService") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const checkpoints = Option.getOrUndefined(
    yield* Effect.serviceOption(TurnCheckpointService.TurnCheckpointService),
  );
  const sink = Option.getOrUndefined(yield* Effect.serviceOption(EventSink.EventSinkV2));
  const git = Option.getOrUndefined(yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver));
  const verification = Option.getOrUndefined(
    yield* Effect.serviceOption(VerificationOracleService),
  );
  const observer = yield* RunFinalizationObserver;
  const refreshes = yield* FiberSet.make<void>();

  const captureWorkspace = Effect.fn("RunFinalizationService.captureWorkspace")(function* (
    input: Parameters<RunFinalizationService["Service"]["finalize"]>[0],
  ) {
    if (sink === undefined) return;
    const thread = yield* projections.getThread(input.threadId);
    if (thread.lineage.relationshipToParent !== "subagent") return;
    const { runs } = yield* projections.getThreadRecords(input.threadId, ["runs"]);
    const prep = runs.find(
      (run) => run.workspacePreparation?.type === "worktree",
    )?.workspacePreparation;
    if (prep?.type !== "worktree" || runs.find((run) => run.id === input.runId)?.workspace) return;
    const { branch, worktreePath } = thread;
    const baseCommitSha = prep.baseCommitSha;
    const workspace: ChildWorkspaceArtifact = yield* Effect.gen(function* () {
      if (
        git === undefined ||
        branch === null ||
        worktreePath === null ||
        baseCommitSha === undefined
      ) {
        return {
          status: "unavailable",
          reason: "The worktree or its pinned base is unavailable.",
        } as const;
      }
      const execute = (args: ReadonlyArray<string>, maxOutputBytes?: number) =>
        git.execute({
          operation: "RunFinalizationService.captureWorkspace",
          cwd: worktreePath,
          args,
          ...(maxOutputBytes === undefined ? {} : { maxOutputBytes, appendTruncationMarker: true }),
        });
      const [root, currentBranch] = yield* Effect.all([
        execute(["rev-parse", "--show-prefix"]),
        execute(["symbolic-ref", "--short", "HEAD"]),
      ]);
      if (root.stdout.trim() !== "" || currentBranch.stdout.trim() !== branch) {
        return {
          status: "unavailable",
          reason: "The worktree is no longer on the recorded branch.",
        } as const;
      }
      const { commitSha: headCommitSha } = yield* git.resolveCommit({
        cwd: worktreePath,
        revision: "HEAD",
      });
      const [count, dirty, diff] = yield* Effect.all([
        execute(["rev-list", "--count", `${baseCommitSha}..${headCommitSha}`]),
        execute([
          "--no-optional-locks",
          "status",
          "--porcelain=v1",
          "-z",
          "--no-renames",
          "--untracked-files=all",
          "--ignore-submodules=none",
        ]),
        execute(["diff", "--no-ext-diff", "--no-textconv", "--stat", baseCommitSha, "--"], 1024),
      ]);
      if (dirty.stdoutTruncated)
        return {
          status: "unavailable",
          reason: "The worktree status exceeded the capture limit.",
        } as const;
      const dirtyFileCount = dirty.stdout.split("\0").filter(Boolean).length;
      const verified =
        dirtyFileCount === 0 &&
        (yield* (
          verification?.matchesFinalWorkspace(input.threadId, worktreePath, headCommitSha) ??
          Effect.succeed(false)
        ));
      return {
        status: "ready",
        branch,
        worktreePath,
        baseCommitSha,
        headCommitSha,
        commitCount: Number(count.stdout.trim()),
        dirtyFileCount,
        ...(verified ? { verifyGateStatus: "green" as const } : {}),
        diffStat: truncateUtf8Head(diff.stdout.trimEnd(), 1024, ""),
      } as const;
    }).pipe(
      Effect.orElseSucceed(() => ({
        status: "unavailable" as const,
        reason: "Git could not capture the worktree result.",
      })),
    );
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:workspace-artifact:${input.runId}`),
          type: "run.workspace-artifact.updated",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: yield* DateTime.now,
          payload: { runId: input.runId, workspace },
        },
      ],
    });
  });

  const finalize: RunFinalizationService["Service"]["finalize"] = Effect.fn(
    "RunFinalizationService.finalize",
  )(function* (input) {
    yield* (
      checkpoints
        ?.after(input)
        .pipe(
          Effect.mapError(
            (cause) =>
              new RunFinalizationError({ ...input, operation: "capture-checkpoint", cause }),
          ),
        ) ?? Effect.void
    );
    yield* captureWorkspace(input).pipe(
      Effect.mapError(
        (cause) => new RunFinalizationError({ ...input, operation: "capture-workspace", cause }),
      ),
    );
    const projection = yield* projections
      .getThreadRecords(input.threadId, ["checkpointScopes"])
      .pipe(
        Effect.mapError(
          (cause) => new RunFinalizationError({ ...input, operation: "refresh-workspace", cause }),
        ),
      );
    const cwd = projection.checkpointScopes.find((scope) => scope.id === input.scopeId)?.cwd;
    if (cwd !== undefined) {
      // The refresh only updates the display, so the thread's next turn must not wait for it.
      // Never replaced by a newer one: back-to-back turns would interrupt each before it publishes.
      yield* observer.refresh({ cwd, threadId: input.threadId, runId: input.runId }).pipe(
        Effect.catchTags({
          RunFinalizationRefreshError: (cause) =>
            Effect.logWarning("Failed to refresh workspace after run completion", {
              ...input,
              cause,
            }),
        }),
        FiberSet.run(refreshes),
      );
    }
  });
  return RunFinalizationService.of({ finalize });
});

export const layer = Layer.effect(RunFinalizationService, make);

export const layerObserver = Layer.effect(
  RunFinalizationObserver,
  Effect.gen(function* () {
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    const vcsStatus = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const pullRequests = yield* PullRequestService.PullRequestService;
    const projects = yield* ProjectService.ProjectService;
    const enrichment = yield* ProjectEnrichment.ProjectEnrichmentService;
    const pullRequestLookups = yield* FiberMap.make<string>();
    const identityRefreshes = yield* FiberMap.make<ProjectId>();
    // A turn can add the first remote (`git remote add`, `gh repo create --push`), which the
    // enrichment and resolver caches would otherwise keep reporting as missing for a minute.
    const refreshMissingRepositoryIdentity = Effect.fn(
      "RunFinalizationService.refreshMissingRepositoryIdentity",
    )(
      function* (projectId: ProjectId) {
        const project = yield* projects.getById(projectId);
        if (Option.isNone(project)) return;
        const { workspaceRoot } = project.value;
        if ((yield* enrichment.readRepositoryIdentity(workspaceRoot)) !== null) return;
        yield* enrichment.refreshRepositoryIdentity(workspaceRoot);
      },
      (effect, projectId) =>
        effect.pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to refresh repository identity after run completion", {
              projectId,
              detail: error.message,
            }),
          ),
        ),
    );
    return {
      refreshAfterTurn: pullRequests.refreshAfterTurn,
      refresh: Effect.fn("RunFinalizationService.refresh")(
        function* ({ cwd, threadId, runId }) {
          const [, local] = yield* Effect.all(
            [workspaceEntries.refresh(cwd), vcsStatus.refreshLocalStatus(cwd)],
            { concurrency: "unbounded" },
          );
          const thread = yield* projections.getThreadShell(threadId);
          if (!thread) return;
          // Forge discovery probes can take seconds; like the PR lookup, the next turn must not wait.
          yield* refreshMissingRepositoryIdentity(thread.projectId).pipe(
            FiberMap.run(identityRefreshes, thread.projectId),
          );
          if (local.refName === null || local.isDefaultRef) return;
          if (thread.branch !== local.refName) return;
          if (thread.activeRunId !== null && thread.activeRunId !== runId) return;
          // The forge CLI can take minutes, so the next turn must not wait for it. A newer
          // turn's lookup replaces a running one instead of queueing behind the cwd's lock.
          yield* vcsStatus.refreshPullRequestStatus(cwd).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to refresh pull request status after run completion", {
                threadId,
                cwd,
                detail: error.message,
              }),
            ),
            FiberMap.run(pullRequestLookups, cwd),
          );
        },
        (effect, { cwd }) =>
          effect.pipe(Effect.mapError((cause) => new RunFinalizationRefreshError({ cwd, cause }))),
      ),
    };
  }),
);
