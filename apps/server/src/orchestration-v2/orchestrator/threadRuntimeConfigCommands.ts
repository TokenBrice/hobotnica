import {
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  CommandId,
  type RunId,
  type ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
} from "@hobotnica/contracts";
import { modelSelectionsEqual } from "@hobotnica/shared/model";
import {
  latestRootProviderFailure,
  usageLimitBlockedRun,
} from "@hobotnica/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { isActiveRun } from "../CommandPolicy.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { ProjectionStoreThreadNotFoundError } from "../ProjectionStore.ts";
import { QUOTA_SWITCH_COOLDOWN_MS } from "../QuotaRoutingService.ts";
import { worktreePathsOverlapLexical } from "../worktreeSharers.ts";
import type { OrchestratorServices, ReceiptDispatch } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import {
  OrchestratorProjectionError,
  OrchestratorProviderAdapterError,
  OrchestratorProviderSelectionBusyError,
  type DispatchRejectionReason,
  reject,
} from "./errors.ts";
import {
  pendingThreadTitleGenerationEffect,
  threadHasUnfinishedWork,
  metadataUpdateContinuation,
  withoutChiefOfStaffScope,
} from "./helpers.ts";
import type { MessageDispatch } from "./messageDispatch.ts";
import type { SubagentFollowup } from "./subagentFollowup.ts";
import type {
  ThreadMetadataMutation,
  ThreadMetadataUpdate,
  ThreadMutationDispatch,
  ThreadProviderMutation,
  ThreadQuotaCommands,
  ThreadRuntimeConfigMutation,
} from "./threadMutationTypes.ts";
import { replaceLegacyPullRequestLink } from "./threadPrIssueCommands.ts";

type ProviderSessions = OrchestrationV2ThreadProjection["providerSessions"];

export const liveProviderSessions = (sessions: ProviderSessions): ProviderSessions =>
  sessions.filter((session) => session.status !== "stopped" && session.status !== "error");

const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);

function autoQuotaSwitchCommandId(runId: RunId, target: ModelSelection) {
  const options = target.options?.map(({ id, value }) => [id, value]).toSorted() ?? [];
  return CommandId.make(
    `limit-switch:${runId}:${JSON.stringify([target.instanceId, target.model, options])}`,
  );
}

export interface ThreadRuntimeConfigCommandsDeps
  extends
    Pick<
      OrchestratorServices,
      | "projectionStore"
      | "projects"
      | "providerAdapters"
      | "providerSessions"
      | "providerSwitchService"
      | "threadDispatch"
    >,
    Pick<ReceiptDispatch, "dispatchWithReceiptEffect">,
    Pick<
      OrchestratorCore,
      | "emit"
      | "loadProjectionForCommand"
      | "mapDispatchError"
      | "sessionHasBackgroundWork"
      | "stopReachedRun"
      | "withSubagentParentLock"
    >,
    Pick<
      MessageDispatch,
      | "dispatchMessage"
      | "limitRecoveryParentIsOpen"
      | "quotaSwitchCandidates"
      | "refuseNativeSubagentMessage"
    >,
    Pick<SubagentFollowup, "recordSubagentFollowup">,
    Pick<ThreadMutationDispatch, "dispatchThreadMutation"> {}

/** Thread metadata, workspace, modes, model selection and the quota switches that change it. */
export const makeThreadRuntimeConfigCommands = (ctx: ThreadRuntimeConfigCommandsDeps) => {
  const {
    dispatchMessage,
    dispatchThreadMutation,
    dispatchWithReceiptEffect,
    emit,
    limitRecoveryParentIsOpen,
    loadProjectionForCommand,
    mapDispatchError,
    projectionStore,
    projects,
    providerAdapters,
    providerSessions,
    providerSwitchService,
    quotaSwitchCandidates,
    recordSubagentFollowup,
    refuseNativeSubagentMessage,
    sessionHasBackgroundWork,
    stopReachedRun,
    threadDispatch,
    withSubagentParentLock,
  } = ctx;

  const refuseBusySessions = Effect.fnUntraced(function* (
    command: ThreadRuntimeConfigMutation,
    liveSessions: ProviderSessions,
  ) {
    if (liveSessions.length === 0) return;
    // The provider context holds only the active and target provider threads; a session kept
    // busy by an earlier queued hand-off owns neither, so probe every thread of this one.
    const { providerThreads } = yield* projectionStore
      .getThreadRecords(command.threadId, ["providerThreads"], {
        omitSettledSubagentRecords: true,
      })
      .pipe(mapDispatchError(command));
    for (const session of liveSessions) {
      if (yield* sessionHasBackgroundWork(session, providerThreads)) {
        return yield* reject(
          command,
          "busy",
          "The current session is still running background agents or commands, and this change would end them. Wait for them to finish, or press Stop, then try again.",
        );
      }
    }
  });

  const detachProviderSessions = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand & { readonly threadId: ThreadId },
    liveSessions: ProviderSessions,
    reason: string,
    now: DateTime.Utc,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    yield* Effect.forEach(
      liveSessions,
      (session) =>
        Effect.gen(function* () {
          yield* emit(
            events,
            command,
          )({
            type: "provider-session.detached",
            threadId: command.threadId,
            driver: session.driver,
            providerInstanceId: session.providerInstanceId,
            occurredAt: now,
            payload: {
              providerSessionId: session.id,
              detachedAt: now,
              reason,
            },
          });
          const pendingEffect = {
            id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "provider-session.detach",
              providerSessionId: session.id,
              detail: reason,
            },
          } satisfies PendingOrchestrationEffectV2;
          yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
        }),
      { concurrency: 1, discard: true },
    );
  });

  const mutateThreadMetadata = Effect.fnUntraced(function* (
    command: ThreadMetadataMutation,
    thread: OrchestrationV2AppThread,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    if (
      command.type === "thread.metadata.update" &&
      thread.worktreeCleanupState !== undefined &&
      (command.worktreePath !== undefined || command.branch !== undefined)
    ) {
      return yield* reject(command, "busy", "This thread's worktree is fenced for cleanup.");
    }
    if (
      command.type === "thread.metadata.update" &&
      command.worktreePath !== undefined &&
      command.worktreePath !== null &&
      command.worktreePath !== thread.worktreePath
    ) {
      const bindings = yield* projectionStore
        .getThreadWorktreePaths({ includeArchived: true })
        .pipe(mapDispatchError(command));
      for (const binding of bindings) {
        if (
          binding.threadId === thread.id ||
          !worktreePathsOverlapLexical(command.worktreePath, binding.worktreePath)
        )
          continue;
        const other = yield* projectionStore
          .getThreadShell(binding.threadId)
          .pipe(mapDispatchError(command));
        if (other?.worktreeCleanupState?.status === "pending")
          return yield* reject(command, "busy", "This worktree is fenced for cleanup.");
      }
    }
    if (
      command.type === "thread.metadata.update" &&
      command.expectedWorktreePath !== undefined &&
      command.expectedWorktreePath !== thread.worktreePath
    ) {
      return yield* reject(
        command,
        "conflict",
        `Thread ${command.threadId} worktree changed before the metadata update could be applied.`,
      );
    }
    if (
      command.type === "thread.metadata.update" &&
      command.expectedBranch !== undefined &&
      command.expectedBranch !== thread.branch
    ) {
      return yield* reject(
        command,
        "conflict",
        `Thread ${command.threadId} branch changed before the metadata update could be applied.`,
      );
    }
    if (command.type === "thread.metadata.update" && command.expectedEmpty === true) {
      const records = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(mapDispatchError(command));
      const messageCount = yield* projectionStore
        .getMessageCount(command.threadId)
        .pipe(mapDispatchError(command));
      if (messageCount > 0 || records.runs.length > 0)
        return yield* reject(command, "invalid", `Thread ${command.threadId} is no longer empty.`);
    }

    const providerContext =
      command.type === "thread.metadata.update" &&
      command.worktreePath !== undefined &&
      command.worktreePath !== thread.worktreePath
        ? yield* projectionStore
            .getThreadProviderContext(command.threadId)
            .pipe(mapDispatchError(command))
        : null;
    const liveSessions = liveProviderSessions(providerContext?.providerSessions ?? []);
    yield* refuseBusySessions(command, liveSessions);

    const now = yield* DateTime.now;
    if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "turnItems"],
        { turnItemTypes: ["error"] },
      );
      const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
      const failure = latestRootProviderFailure(run, projection.turnItems);
      const resetMs = Date.parse(command.limitRecovery.resetAt);
      if (thread.settledOverride === "settled") {
        return yield* reject(
          command,
          "invalid",
          "The thread is settled. Un-settle it to resume at the reset.",
        );
      }
      if (
        !Number.isFinite(resetMs) ||
        thread.archivedAt !== null ||
        run?.id !== command.limitRecovery.runId ||
        failure?.class !== "usage_limit" ||
        failure.resetAt !== command.limitRecovery.resetAt ||
        resetMs <= DateTime.toEpochMillis(run.completedAt ?? run.requestedAt) ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* reject(
          command,
          "conflict",
          "The provider limit changed before recovery could be configured.",
        );
      }
    }
    const updatedThread: OrchestrationV2AppThread = (() => {
      switch (command.type) {
        case "thread.metadata.update": {
          const limitRecovery =
            command.limitRecovery === undefined
              ? thread.limitRecovery
              : command.limitRecovery === null
                ? null
                : { ...command.limitRecovery, requestId: command.commandId };
          return {
            ...thread,
            ...(command.title === undefined ? {} : { title: command.title, titleRenamed: true }),
            ...(command.limitRecovery === undefined ? {} : { limitRecovery }),
            ...(command.branch === undefined ? {} : { branch: command.branch }),
            ...(command.worktreePath === undefined ? {} : { worktreePath: command.worktreePath }),
            ...replaceLegacyPullRequestLink(thread, command.linkedPullRequest, now),
            ...(command.regenerateTitle === true
              ? { titleRegeneration: { requestId: command.commandId, startedAt: now } }
              : command.regenerateTitle === false || command.title !== undefined
                ? { titleRegeneration: null }
                : {}),
            updatedAt: now,
          };
        }
        case "thread.title.regeneration.complete":
          return thread.titleRegeneration?.requestId === command.requestId
            ? {
                ...thread,
                ...(command.title === undefined
                  ? {}
                  : { title: command.title, titleRenamed: false }),
                ...(command.outcome === undefined
                  ? {}
                  : {
                      lastTitleRegeneration: {
                        ...command.outcome,
                        requestId: command.requestId,
                        completedAt: now,
                      },
                    }),
                titleRegeneration: null,
                updatedAt: now,
              }
            : thread;
      }
    })();
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: command.threadId,
      providerInstanceId: updatedThread.providerInstanceId,
      occurredAt: now,
      payload: updatedThread,
    });

    // Queued even while no session is live: it runs after any in-flight turn start publishes one.
    if (updatedThread.title !== thread.title) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-session.apply-thread-title`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "provider-session.apply-thread-title", title: updatedThread.title },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }

    if (command.type === "thread.metadata.update" && command.regenerateTitle === true) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
          type: "regenerate",
        }),
      ]);
    }

    yield* detachProviderSessions(
      command,
      liveSessions,
      "Workspace changed.",
      now,
      events,
      effects,
    );
  });

  const mutateThreadProvider = Effect.fnUntraced(function* (
    command: ThreadProviderMutation,
    thread: OrchestrationV2AppThread,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const providerContext =
      command.type === "thread.interaction-mode.set"
        ? null
        : yield* projectionStore
            .getThreadProviderContext(
              command.threadId,
              command.type === "thread.model-selection.set" || command.type === "provider.switch"
                ? command.modelSelection.instanceId
                : undefined,
            )
            .pipe(mapDispatchError(command));
    const providerSwitchPlan =
      command.type === "thread.model-selection.set" || command.type === "provider.switch"
        ? yield* Effect.gen(function* () {
            yield* providerAdapters.get(command.modelSelection.instanceId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProviderAdapterError({
                    commandId: command.commandId,
                    providerInstanceId: command.modelSelection.instanceId,
                    cause,
                  }),
              ),
            );
            const plan = yield* providerSwitchService
              .plan({
                projection: providerContext!,
                targetModelSelection: command.modelSelection,
              })
              .pipe(mapDispatchError(command));
            if (plan.instanceChanged || plan.releaseProviderSessionIds.length > 0) {
              const projection = yield* loadProjectionForCommand(command, ["runs"], {
                turnItemTypes: [],
              });
              if (projection.runs.some(isActiveRun)) {
                return yield* new OrchestratorProviderSelectionBusyError({
                  commandId: command.commandId,
                  threadId: command.threadId,
                });
              }
            }
            return plan;
          })
        : null;

    const detachSessionIds = new Set(
      command.type === "thread.runtime-mode.set"
        ? (providerContext?.providerSessions ?? [])
            .filter((session) => !session.capabilities.sessions.supportsRuntimeModeSwitchInSession)
            .map((session) => session.id)
        : (providerSwitchPlan?.releaseProviderSessionIds ?? []),
    );
    const liveSessions = liveProviderSessions(
      (providerContext?.providerSessions ?? []).filter((session) =>
        detachSessionIds.has(session.id),
      ),
    );
    yield* refuseBusySessions(command, liveSessions);

    const now = yield* DateTime.now;
    const updatedThread: OrchestrationV2AppThread = (() => {
      switch (command.type) {
        case "thread.runtime-mode.set":
          return { ...thread, runtimeMode: command.runtimeMode, updatedAt: now };
        case "thread.interaction-mode.set":
          return { ...thread, interactionMode: command.interactionMode, updatedAt: now };
        case "thread.model-selection.set":
        case "provider.switch":
          return {
            ...thread,
            providerInstanceId: command.modelSelection.instanceId,
            modelSelection: command.modelSelection,
            updatedAt: now,
          };
      }
    })();
    const eventType = (() => {
      switch (command.type) {
        case "thread.runtime-mode.set":
          return "thread.runtime-mode-updated" as const;
        case "thread.interaction-mode.set":
          return "thread.interaction-mode-updated" as const;
        case "thread.model-selection.set":
          return thread.providerInstanceId === command.modelSelection.instanceId
            ? ("thread.model-selection-updated" as const)
            : ("thread.provider-switched" as const);
        case "provider.switch":
          return "thread.provider-switched" as const;
      }
    })();
    yield* emit(
      events,
      command,
    )({
      type: eventType,
      threadId: command.threadId,
      providerInstanceId: updatedThread.providerInstanceId,
      occurredAt: now,
      payload: updatedThread,
    });

    if (
      command.type === "thread.model-selection.set" &&
      providerSwitchPlan !== null &&
      !providerSwitchPlan.instanceChanged &&
      providerSwitchPlan.releaseProviderSessionIds.length === 0
    ) {
      const { providerThread, providerTurn } = yield* projectionStore
        .getRunningTurnContext(command.threadId)
        .pipe(mapDispatchError(command));
      const providerSessionId = providerThread?.providerSessionId;
      if (providerThread !== undefined && providerTurn !== undefined && providerSessionId) {
        const session = yield* providerSessions
          .get(providerSessionId)
          .pipe(mapDispatchError(command));
        if (Option.isSome(session) && session.value.applyModelSelection !== undefined) {
          yield* Ref.update(effects, (existing) => [
            ...existing,
            {
              id: `effect:${command.commandId}:provider-session.apply-model-selection`,
              commandId: command.commandId,
              threadId: command.threadId,
              request: {
                type: "provider-session.apply-model-selection",
                providerSessionId,
                providerThreadId: providerThread.id,
                modelSelection: command.modelSelection,
              },
            } satisfies PendingOrchestrationEffectV2,
          ]);
        }
      }
    }

    yield* detachProviderSessions(
      command,
      liveSessions,
      command.type === "thread.runtime-mode.set"
        ? "Runtime mode changed."
        : "Provider or model selection changed.",
      now,
      events,
      effects,
    );
  });

  /** `thread` is the row `dispatchThreadMutation` read for this command. */
  const mutateThreadRuntimeConfig = (
    command: ThreadRuntimeConfigMutation,
    thread: OrchestrationV2AppThread,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) =>
    command.type === "thread.metadata.update" ||
    command.type === "thread.title.regeneration.complete"
      ? mutateThreadMetadata(command, thread, events, effects)
      : mutateThreadProvider(command, thread, events, effects);

  /** A worktree handoff can queue the message that continues the run in the new workspace. */
  const dispatchThreadMetadataUpdate = Effect.fnUntraced(function* (
    command: ThreadMetadataUpdate,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    let continuation = metadataUpdateContinuation(command);
    if (command.continuation !== undefined) {
      yield* refuseNativeSubagentMessage(command);
      const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
        runStatuses: ["preparing", "starting", "running", "waiting"],
      });
      const run = runs[0];
      // A late workspace change would detach the replacement run's session.
      if (run !== undefined && run.id !== command.continuation.resumeRunId) {
        return yield* reject(
          command,
          "conflict",
          "Another run took over the thread during the worktree handoff.",
        );
      }
      if (
        run?.status !== "running" ||
        run.providerThreadId === null ||
        (yield* stopReachedRun(command, command.threadId, run.id))
      ) {
        continuation = undefined;
      } else if (continuation !== undefined) {
        continuation = {
          ...continuation,
          modelSelection: run.modelSelection,
          ...(run.outputSchema === undefined ? {} : { outputSchema: run.outputSchema }),
        };
      }
    }
    yield* dispatchThreadMutation(command, events, effects);
    if (continuation === undefined) return undefined;
    const cancelUnsettledEffects = yield* dispatchMessage(continuation, events, effects);
    yield* recordSubagentFollowup(continuation, events).pipe(mapDispatchError(command));
    return cancelUnsettledEffects;
  });

  const dispatchProviderSessionDetach = Effect.fn("orchestrationV2.dispatch.providerSessionDetach")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "provider-session.detach" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["providerSessions"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const session = projection.providerSessions.find(
        (candidate) => candidate.id === command.providerSessionId,
      );
      if (session === undefined) {
        return yield* reject(
          command,
          "invalid",
          `Provider session ${command.providerSessionId} does not belong to thread ${command.threadId}.`,
        );
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "provider-session.detached",
        threadId: command.threadId,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: {
          providerSessionId: session.id,
          detachedAt: now,
          ...(command.reason === undefined ? {} : { reason: command.reason }),
        },
      });
      const pendingEffect = {
        id: `effect:${command.commandId}:provider-session.detach:${command.providerSessionId}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-session.detach",
          providerSessionId: command.providerSessionId,
          ...(command.reason === undefined ? {} : { detail: command.reason }),
        },
      } satisfies PendingOrchestrationEffectV2;
      yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
    },
  );

  const dispatchThreadProjectAdoptFolder = Effect.fn(
    "orchestrationV2.dispatch.threadProjectAdoptFolder",
  )(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.project.adopt-folder" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const refuse = (reason: DispatchRejectionReason, cause: string) =>
      reject(command, reason, `Thread ${command.threadId} ${cause}`);
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs", "runtimeRequests"], { turnItemTypes: [] })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const thread = projection.thread;
    if (thread.deletedAt !== null) return yield* refuse("not_found", "is deleted.");
    if (threadHasUnfinishedWork(projection)) {
      return yield* refuse("busy", "still has work in progress. Finish or stop it first.");
    }
    const current = yield* projects.get(thread.projectId).pipe(mapDispatchError(command));
    const target = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
    if (Option.isNone(target) || target.value.deletedAt !== null) {
      return yield* refuse("not_found", `cannot move to missing project ${command.projectId}.`);
    }
    // The thread always lands in the project root, so the move must not change its cwd.
    const cwd = thread.worktreePath ?? Option.getOrUndefined(current)?.workspaceRoot;
    if (cwd !== target.value.workspaceRoot) {
      return yield* refuse("invalid", `does not work in ${target.value.workspaceRoot}.`);
    }
    // The role belongs to the old project; the new one may already have its own holder.
    const moved =
      thread.chiefOfStaffScope === "project" && command.projectId !== thread.projectId
        ? withoutChiefOfStaffScope(thread)
        : thread;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: { ...moved, projectId: command.projectId, worktreePath: null, updatedAt: now },
    });
  });

  const dispatchThreadQuotaSwitch = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "thread.quota.switch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const context = yield* quotaSwitchCandidates(command.threadId, command);
    const candidate = context?.eligible[0];
    if (context === null || candidate === undefined) return;
    const { run, now, requiredPolicy } = context;
    const recovery = run.quotaRecovery;
    yield* dispatchMessage(
      {
        type: "message.dispatch",
        commandId: command.commandId,
        threadId: command.threadId,
        messageId: MessageId.make(`quota-switch:${command.commandId}`),
        usageLimitContinuationOfRunId: run.id,
        text: "Continue where you left off.",
        modelSelection: candidate.selection,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
        quotaSwitch: {
          recovery: {
            originalFailedRunId: recovery?.originalFailedRunId ?? run.id,
            visitedSelections: [
              ...(recovery?.visitedSelections ?? [run.modelSelection]),
              candidate.selection,
            ],
            visitedBuckets: [
              ...new Set([
                ...(recovery?.visitedBuckets ?? []),
                ...(candidate.sourceBucket === undefined ? [] : [candidate.sourceBucket]),
                candidate.bucket,
              ]),
            ],
            nextEligibleSwitchAt: now + QUOTA_SWITCH_COOLDOWN_MS,
          },
          ...(requiredPolicy === undefined ? {} : { requiredPolicy }),
        },
      },
      events,
      effects,
    );
  });

  const getQuotaSwitchOffer: ThreadQuotaCommands["getQuotaSwitchOffer"] = Effect.fn(
    "OrchestratorV2.getQuotaSwitchOffer",
  )(function* (threadId) {
    const context = yield* quotaSwitchCandidates(threadId);
    if (context === null || context.eligible.length === 0) return null;
    return {
      expectedRunId: context.run.id,
      sourceSelection: context.run.modelSelection,
      targets: context.eligible.map(({ selection, quota }) => ({
        selection,
        quota: quota === "available" ? ("confirmed" as const) : ("unknown" as const),
      })),
    };
  });

  const switchQuotaAndContinue: ThreadQuotaCommands["switchQuotaAndContinue"] = Effect.fn(
    "OrchestratorV2.switchQuotaAndContinue",
  )(function* (input) {
    const result = yield* withSubagentParentLock(
      input.threadId,
      threadDispatch.withLock(
        input.threadId,
        dispatchWithReceiptEffect({
          ...input,
          type: "thread.quota.switch",
        }),
      ),
    ).pipe(
      Effect.catchTags({
        OrchestratorProjectionError: (error) =>
          isProjectionStoreThreadNotFoundError(error.cause)
            ? Effect.succeed(null)
            : Effect.fail(error),
      }),
    );
    const accepted = result?.storedEvents.some(
      ({ event }) =>
        event.type === "run.created" &&
        event.payload.quotaSwitch === true &&
        event.payload.usageLimitContinuationOfRunId === input.expectedRunId &&
        modelSelectionsEqual(event.payload.modelSelection, input.target),
    );
    return { status: accepted ? "accepted" : "stale-offer" };
  });

  const autoSwitchLimitRecovery: ThreadQuotaCommands["autoSwitchLimitRecovery"] = Effect.fn(
    "OrchestratorV2.autoSwitchLimitRecovery",
  )(function* (thread) {
    if (thread.latestRunId === null || thread.modelSelection === undefined) return false;
    const observed = {
      expectedRunId: thread.latestRunId,
      observedSourceSelection: thread.modelSelection,
      ...(thread.limitRecovery?.requestId === undefined
        ? {}
        : { recoveryGeneration: thread.limitRecovery.requestId }),
      ...(thread.selectionRevision === undefined
        ? {}
        : { selectionRevision: thread.selectionRevision }),
    };
    const context = yield* quotaSwitchCandidates(thread.id, observed);
    const candidate = context?.eligible[0];
    if (candidate === undefined) return false;
    const result = yield* switchQuotaAndContinue({
      ...observed,
      commandId: autoQuotaSwitchCommandId(thread.latestRunId, candidate.selection),
      threadId: thread.id,
      target: candidate.selection,
    });
    return result.status === "accepted";
  });

  const autoArmLimitRecovery: ThreadQuotaCommands["autoArmLimitRecovery"] = Effect.fn(
    "OrchestratorV2.autoArmLimitRecovery",
  )(function (input) {
    return withSubagentParentLock(
      input.threadId,
      threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const thread = yield* projectionStore
            .getThread(input.threadId)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
              ),
            );
          // Stop or an explicit recovery choice can commit after the sweep reads its candidate.
          if (
            (thread.limitRecovery?.runId === input.limitRecovery.runId &&
              thread.limitRecovery.resetAt === input.limitRecovery.resetAt) ||
            !(yield* limitRecoveryParentIsOpen(thread))
          )
            return;
          const command = { type: "thread.metadata.update", ...input } as const;
          // A Stop that reached the run before its limit failure landed had nothing to disarm.
          const stopped = yield* stopReachedRun(command, input.threadId, input.limitRecovery.runId);
          yield* dispatchWithReceiptEffect(
            stopped
              ? {
                  ...command,
                  limitRecovery: { ...input.limitRecovery, autoResume: false },
                }
              : command,
          );
        }),
      ),
    );
  });

  return {
    detachProviderSessions,
    mutateThreadRuntimeConfig,
    dispatchThreadMetadataUpdate,
    dispatchProviderSessionDetach,
    dispatchThreadProjectAdoptFolder,
    dispatchThreadQuotaSwitch,
    getQuotaSwitchOffer,
    switchQuotaAndContinue,
    autoSwitchLimitRecovery,
    autoArmLimitRecovery,
  };
};

export type ThreadRuntimeConfigCommands = ReturnType<typeof makeThreadRuntimeConfigCommands>;
