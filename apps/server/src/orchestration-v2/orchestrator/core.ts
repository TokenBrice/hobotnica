import {
  type ChatAttachment,
  CommandId,
  type ContextTransferId,
  OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ChiefOfStaffScope,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  parseGoalCommand,
  type ProjectId,
  ProviderInstanceId,
  type ProviderThreadId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { pendingDelegatedFork, readInheritedHandoffItems } from "../ContextHandoffService.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { DispatchModeLimit } from "../DispatchModeLimit.ts";
import {
  applyToProjection,
  emptyProjection,
  type HandoffHistoryItem,
  type ProjectionRecordField,
  type ProjectionRecordFilter,
} from "../ProjectionStore.ts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorV2Error,
  reject,
} from "./errors.ts";
import {
  type OrchestratorDispatchCommand,
  type OrchestratorV2DispatchResult,
  commandThreadId,
  mayStartSubagentFollowup,
  metadataUpdateContinuation,
} from "./helpers.ts";
import { listWorktreeSharers } from "../worktreeSharers.ts";
import type { OrchestratorServices, ReceiptDispatch } from "./context.ts";

type CoreDeps = OrchestratorServices & ReceiptDispatch;

/** Event construction, projection reads and the thread locks every dispatch path shares. */
export const makeOrchestratorCore = (ctx: CoreDeps) => {
  const {
    commandReceipts,
    contextHandoffService,
    dispatchWithReceiptEffect,
    eventSink,
    idAllocator,
    messageIntake,
    projectionStore,
    providerAdapters,
    providerSessions,
    threadDispatch,
  } = ctx;
  // Taken before any thread lock.
  const chiefOfStaffSemaphore = Semaphore.makeUnsafe(1);

  const nextTurnItemOrdinal = (
    projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
      Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
  ) =>
    projectionStore.getNextTurnItemOrdinal(projection.thread.id).pipe(
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: projection.thread.id, cause }),
      ),
      Effect.map((next) =>
        (projection.turnItems ?? []).reduce(
          (ordinal, item) => Math.max(ordinal, item.ordinal + 1),
          next,
        ),
      ),
    );

  /** The driver when this provider runs `/goal` natively, else undefined. */
  const goalDriverFor = Effect.fn("Orchestrator.goalDriverFor")(function* (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    providerInstanceId: ProviderInstanceId,
  ) {
    const adapter = yield* providerAdapters.get(providerInstanceId).pipe(mapDispatchError(command));
    const { driver } = adapter;
    if (driver === "opencode" || driver === "antigravity") {
      const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
      return capabilities.turns.supportsNativeGoals === true ? driver : undefined;
    }
    return driver === "codex" || driver === "claudeAgent" ? driver : undefined;
  });

  /** Unsupported goal controls can become new objectives in native providers. */
  const ensureGoalCommandSupported = Effect.fn("Orchestrator.ensureGoalCommandSupported")(
    function* (
      command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
      message: { readonly text: string; readonly attachments: ReadonlyArray<ChatAttachment> },
      providerInstanceId: ProviderInstanceId,
    ) {
      const goalCommand = parseGoalCommand(message);
      if (goalCommand === null || goalCommand.type === "set") return;
      const driver = yield* goalDriverFor(command, providerInstanceId);
      if (driver === "antigravity") {
        return yield* reject(
          command,
          "invalid",
          "Antigravity accepts /goal followed by an objective. Interrupt the running turn, then ask Antigravity to stop the current goal.",
        );
      }
      if (goalCommand.type !== "pause" && goalCommand.type !== "resume") return;
      if (driver !== "claudeAgent") return;
      return yield* reject(
        command,
        "invalid",
        "Claude goals cannot be paused or resumed. Send /goal clear to remove the goal.",
      );
    },
  );

  const mapDispatchError =
    (command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, OrchestratorDispatchError, R> =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

  const mapDelegatedCompletionError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: CommandId.make("command:system:delegated-completion-delivery"),
            commandType: "delegated_task.completion-delivery",
            cause,
          }),
      ),
    );

  const providerSessionIdFor = (input: {
    readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
  }) =>
    input.adapter.getCapabilities().pipe(
      Effect.flatMap((capabilities) =>
        capabilities.sessions.supportsMultipleProviderThreadsPerSession
          ? Effect.succeed(
              idAllocator.derive.providerSession({
                providerInstanceId: input.providerInstanceId,
              }),
            )
          : idAllocator.allocate.providerSession({
              providerInstanceId: input.providerInstanceId,
              threadId: input.threadId,
            }),
      ),
    );

  const makeEvent =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* <Event extends OrchestrationV2DomainEvent>(
      command: OrchestrationV2ServerCommand,
      event: Omit<Event, "id">,
    ) {
      const eventId = yield* mapDispatchError(command)(
        idAllocator.allocate.event({
          threadId: event.threadId,
          commandId: command.commandId,
        }),
      );
      return {
        ...event,
        id: eventId,
      } as Event;
    });

  const emit =
    (events: Ref.Ref<Array<OrchestrationV2DomainEvent>>, command: OrchestrationV2ServerCommand) =>
    <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
      Effect.gen(function* () {
        const withId = yield* makeEvent(command, event);
        if (
          withId.type === "thread.provider-switched" ||
          withId.type === "thread.model-selection-updated"
        ) {
          Object.assign(withId, {
            payload: { ...withId.payload, quotaSelectionRevision: command.commandId },
          });
        }
        yield* Ref.update(events, (existing) => [...existing, withId]);
        return withId;
      });

  // Detaching kills background work running inside the provider process.
  // Probe even with an empty roster: Claude's native subagents never reach
  // pendingBackgroundTasks. Sessions shared across threads probe per thread.
  const sessionHasBackgroundWork = Effect.fn("Orchestrator.sessionHasBackgroundWork")(function* (
    detaching: OrchestrationV2ThreadProjection["providerSessions"][number],
    providerThreads: OrchestrationV2ThreadProjection["providerThreads"],
  ) {
    const session = yield* providerSessions
      .get(detaching.id)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(session)) return false;
    const runtime = session.value;
    const probes =
      !detaching.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
      runtime.hasPendingBackgroundWork !== undefined
        ? [runtime.hasPendingBackgroundWork]
        : providerThreads.flatMap((providerThread) =>
            providerThread.providerSessionId === detaching.id &&
            runtime.hasPendingBackgroundWorkForThread !== undefined
              ? [runtime.hasPendingBackgroundWorkForThread(providerThread)]
              : [],
          );
    for (const probe of probes) {
      // A failed probe cannot confirm that the work ended.
      if (yield* probe.pipe(Effect.catchCause(() => Effect.succeed(true)))) return true;
    }
    return false;
  });

  // Runs in every command transaction; avoid reading thousands of finished leaf nodes.
  const readCommandProjection = (
    threadId: ThreadId,
    recent?: ProjectionRecordFilter["sinceLastCompaction"],
  ) =>
    projectionStore
      .getThreadRecords(
        threadId,
        [
          "runs",
          "attempts",
          "nodes",
          "subagents",
          "providerSessions",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "messages",
          "turnItems",
          "checkpointScopes",
          "contextTransfers",
        ],
        {
          turnItemTypes: ["user_message", "notification", "error"],
          messageRoles: ["user"],
          omitSettledLeafNodes: true,
          // Commands here read only undelivered or active tasks; a dispatcher thread keeps
          // thousands of delivered ones, each carrying its full prompt.
          omitSettledSubagents: true,
          // No command reads a settled task's node or its child's provider thread.
          omitSettledSubagentRecords: true,
          // Commands act on pending transfers only; consumed ones stay unread.
          contextTransferStatuses: ["pending"],
          ...(recent === undefined ? {} : { sinceLastCompaction: recent }),
        },
      )
      .pipe(
        Effect.map((records): OrchestrationV2ThreadProjection => ({
          ...records,
          plans: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: records.thread.updatedAt,
        })),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );

  // Command reads omit settled tasks, but a completion notice counts its whole cohort.
  const notificationTasks = (
    threadId: ThreadId,
    message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion">,
    loaded: ReadonlyArray<OrchestrationV2Subagent>,
  ) =>
    message.delegatedCompletion === undefined
      ? Effect.succeed(loaded)
      : projectionStore
          .getThreadRecords(threadId, ["subagents"], {
            subagentRunIds: [message.delegatedCompletion.parentRunId],
          })
          .pipe(
            Effect.map((records) => records.subagents),
            Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
          );

  const readHandoffHistory = (threadId: ThreadId, runIds?: ReadonlyArray<RunId>) =>
    projectionStore
      .getTurnStartHistory(threadId, runIds)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const readInheritedItems = (thread: OrchestrationV2AppThread) =>
    readInheritedHandoffItems(projectionStore, thread).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: thread.id, cause })),
    );

  // A side chat digest shortens each item to a line, so it can hold more tool rows than a handoff.
  const readSideChatItems = (threadId: ThreadId, runIds: ReadonlyArray<RunId>) =>
    projectionStore
      .getHandoffItems(threadId, runIds)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const readInheritedSideChatItems = (thread: OrchestrationV2AppThread) =>
    readInheritedHandoffItems(
      {
        getThreadRecords: projectionStore.getThreadRecords,
        getForkSourceRunIds: projectionStore.getForkSourceRunIds,
        getBoundedHandoffItems: projectionStore.getHandoffItems,
      },
      thread,
    ).pipe(
      Effect.map((items) => items.flatMap((item) => ("unread" in item ? [] : [item]))),
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: thread.id, cause })),
    );

  const readSwitchHandoffItems = Effect.fnUntraced(function* (
    projection: Parameters<typeof pendingDelegatedFork>[0],
    input: {
      readonly coveredRuns: ReadonlyArray<OrchestrationV2Run>;
      readonly needsFullContext: boolean;
      readonly contextBoundary: number;
    },
  ) {
    return [
      ...(input.needsFullContext &&
      input.contextBoundary === 0 &&
      pendingDelegatedFork(projection) === undefined
        ? yield* readInheritedItems(projection.thread)
        : []),
      ...(yield* readHandoffHistory(
        projection.thread.id,
        input.coveredRuns.map((run) => run.id),
      )),
    ];
  });

  const prepareSwitchHandoff = (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: ContextTransferId;
    readonly sourceRun: OrchestrationV2Run;
    readonly targetProviderThreadId: ProviderThreadId;
    readonly targetProviderInstanceId: ProviderInstanceId;
    readonly coveredRuns: ReadonlyArray<OrchestrationV2Run>;
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly needsFullContext: boolean;
    readonly items: ReadonlyArray<HandoffHistoryItem>;
    readonly now: DateTime.Utc;
  }) =>
    contextHandoffService.prepareProviderHandoff({
      threadId: input.threadId,
      targetRunId: input.targetRunId,
      transferId: input.transferId,
      fromProviderThreadIds: Array.from(
        new Set(
          input.coveredRuns.flatMap((run) =>
            run.providerThreadId === null ? [] : [run.providerThreadId],
          ),
        ),
      ),
      toProviderThreadId: input.targetProviderThreadId,
      fromProviderInstanceId: input.sourceRun.providerInstanceId,
      toProviderInstanceId: input.targetProviderInstanceId,
      coveredRunOrdinals: {
        from: input.coveredRuns[0]!.ordinal,
        to: input.coveredRuns.at(-1)!.ordinal,
      },
      runs: input.runs,
      strategy: input.needsFullContext ? "full_thread_summary" : "delta_since_target_last_seen",
      items: input.items,
      createdAt: input.now,
    });

  /** Includes tombstones, which still reserve their id. */
  const findThread = (threadId: ThreadId) =>
    projectionStore
      .findThread(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  /** Side chats live inside their parent, so deleting or archiving the parent takes them too. */
  const liveSideChatIds = Effect.fn("Orchestrator.liveSideChatIds")(
    function* (threadId: ThreadId) {
      const { contextTransfers } = yield* projectionStore
        .getThreadRecords(threadId, ["contextTransfers"])
        .pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed({ contextTransfers: [] }),
          }),
        );
      const sideChatIds: Array<ThreadId> = [];
      for (const transfer of contextTransfers) {
        if (transfer.type !== "fork" || transfer.sourceThreadId !== threadId) continue;
        const child = yield* projectionStore.findThread(transfer.targetThreadId);
        if (child?.lineage.sideChat === true && child.deletedAt === null) {
          sideChatIds.push(child.id);
        }
      }
      return sideChatIds;
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const getProjectionWithPendingEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      threadId: ThreadId,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      recent?: ProjectionRecordFilter["sinceLastCompaction"],
    ) {
      const pending = (yield* Ref.get(events)).filter((event) => event.threadId === threadId);
      const created = pending.find(
        (
          event,
        ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }> =>
          event.type === "thread.created",
      );
      // A thread created here has no stored row: create and fork refuse used ids, delegation derives a fresh one.
      let projection: OrchestrationV2ThreadProjection;
      if (created === undefined) {
        projection = yield* readCommandProjection(threadId, recent);
      } else {
        projection = emptyProjection(created);
      }

      for (const event of pending) {
        if (event.type === "thread.created" && projection.thread.id === event.payload.id) {
          projection = { ...projection, thread: event.payload, updatedAt: event.occurredAt };
          continue;
        }
        projection = applyToProjection(projection, event);
      }
      return projection;
    });

  const makeSystemEvent =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* <Event extends OrchestrationV2DomainEvent>(
      event: Omit<Event, "id">,
    ) {
      const eventId = yield* idAllocator.allocate.event({
        threadId: event.threadId,
      });
      return {
        ...event,
        id: eventId,
      } as Event;
    });

  const writeSystemEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>,
      effects: ReadonlyArray<PendingOrchestrationEffectV2> = [],
      options: { readonly updateDelegatedCompletionOnly?: boolean } = {},
    ) {
      const withIds = yield* Effect.forEach(events, (event) => makeSystemEvent(event));
      yield* eventSink.writeWithEffects({ events: withIds, effects, ...options });
    });

  const subagentCount = (threadId: ThreadId) =>
    projectionStore
      .getSubagentCount(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const loadProjectionForCommand = <K extends ProjectionRecordField>(
    command: OrchestrationV2Command,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    projectionStore
      .getThreadRecords(commandThreadId(command), fields, filter)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: commandThreadId(command), cause }),
        ),
      );

  /** Late tool calls and restart continuations must not outlive Stop. */
  const stopReachedRun = (
    command: OrchestrationV2ServerCommand,
    threadId: ThreadId,
    runId: RunId,
  ) => projectionStore.hasRunInterruptRequest(threadId, runId).pipe(mapDispatchError(command));

  /**
   * Thread lineage and fork origin are immutable, so this
   * is safe to read without holding either thread's dispatch lock.
   */
  const appOwnedSubagentParentThreadId = Effect.fn("Orchestrator.appOwnedSubagentParentThreadId")(
    function* (childThreadId: ThreadId) {
      const childThread = yield* projectionStore.getThread(childThreadId);
      const lineage = childThread.lineage;
      return lineage.relationshipToParent === "subagent" &&
        lineage.parentThreadId !== null &&
        childThread.forkedFrom?.type === "node"
        ? lineage.parentThreadId
        : undefined;
    },
  );

  const resumeDelegatedTaskUnderParentLock = Effect.fn(
    "Orchestrator.resumeDelegatedTaskUnderParentLock",
  )(function* (
    command: Extract<OrchestratorDispatchCommand, { type: "thread.delegatedTask.resume" }>,
  ): Effect.fn.Return<OrchestratorV2DispatchResult, OrchestratorV2Error> {
    if (
      Option.isSome(
        yield* commandReceipts.getByCommandId(command.commandId).pipe(mapDispatchError(command)),
      )
    )
      return yield* dispatchWithReceiptEffect(command);
    const { subagents } = yield* projectionStore
      .getThreadRecords(command.threadId, ["subagents"], {
        subagentIds: [command.taskId],
      })
      .pipe(mapDispatchError(command));
    const childId = subagents.find((task) => task.id === command.taskId)?.childThreadId;
    const dispatch = dispatchWithReceiptEffect(command);
    return yield* childId == null || childId === command.threadId
      ? dispatch
      : threadDispatch.withLock(childId, dispatch);
  });

  // Follow-up intake and Stop serialize on the parent before taking the child lock.
  const withSubagentParentLock = <A, E, R>(threadId: ThreadId, dispatch: Effect.Effect<A, E, R>) =>
    appOwnedSubagentParentThreadId(threadId).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      Effect.flatMap((parentThreadId) =>
        parentThreadId === undefined ? dispatch : threadDispatch.withLock(parentThreadId, dispatch),
      ),
    );

  const lineageDepth = Effect.fnUntraced(function* (threadId: ThreadId) {
    const seen = new Set<ThreadId>();
    let current: ThreadId | null = threadId;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      const thread: OrchestrationV2AppThread | null = yield* findThread(current);
      current = thread?.lineage.parentThreadId ?? null;
    }
    return seen.size;
  });

  // Ordering by lineage depth keeps every parent ahead of its children, and the id settles the rest.
  const withOrderedLocks = Effect.fnUntraced(function* <A, E, R>(
    threadIds: ReadonlySet<ThreadId>,
    dispatch: Effect.Effect<A, E, R>,
  ) {
    const ordered = yield* Effect.forEach(threadIds, (threadId) =>
      Effect.map(lineageDepth(threadId), (depth) => ({ threadId, depth })),
    );
    ordered.sort((a, b) => a.depth - b.depth || (a.threadId < b.threadId ? -1 : 1));
    return yield* ordered.reduceRight(
      (locked, { threadId }) => threadDispatch.withLock(threadId, locked),
      dispatch,
    );
  });

  /** The live threads other than `threadId` that hold `scope`; `projectId` applies to "project". */
  const findOtherChiefOfStaffHolders = Effect.fn("Orchestrator.findOtherChiefOfStaffHolders")(
    function* (input: {
      readonly scope: OrchestrationV2ChiefOfStaffScope;
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
    }) {
      const holderIds = yield* projectionStore
        .listChiefOfStaffThreadIds(
          input.scope === "global"
            ? { scope: "global" }
            : { scope: "project", projectId: input.projectId },
        )
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
      return holderIds.filter((holderId) => holderId !== input.threadId);
    },
  );

  // Replacing holders writes to every one of them, so all stay locked with the target.
  const withChiefOfStaffLocks = <A, E, R>(
    command: Extract<OrchestrationV2Command, { type: "thread.chief-of-staff.set" }>,
    dispatch: Effect.Effect<A, E, R>,
  ) => {
    const { scope, threadId } = command;
    const readTarget = Effect.gen(function* () {
      const target = yield* findThread(threadId);
      const holderIds =
        target === null || scope === null
          ? []
          : yield* findOtherChiefOfStaffHolders({ scope, projectId: target.projectId, threadId });
      return { projectId: target?.projectId, holderIds };
    });
    const attempt = Effect.gen(function* () {
      const target = yield* readTarget;
      const locked = new Set([threadId, ...target.holderIds]);
      return yield* withOrderedLocks(
        locked,
        Effect.gen(function* () {
          // A folder move can commit before the locks, leaving a current holder unlocked.
          const live = yield* readTarget;
          return live.projectId === target.projectId &&
            live.holderIds.every((holderId) => locked.has(holderId))
            ? Option.some(yield* dispatch)
            : Option.none<A>();
        }),
      );
    });
    return chiefOfStaffSemaphore.withPermit(
      Effect.gen(function* () {
        while (true) {
          const result = yield* attempt;
          if (Option.isSome(result)) return result.value;
        }
      }),
    );
  };

  // Implementing a plan completes it on its own thread, so both threads stay locked.
  const withSourcePlanLocks = Effect.fnUntraced(function* <A, E, R>(
    message: Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
    planThreadId: ThreadId,
    dispatch: Effect.Effect<A, E, R>,
  ) {
    const parentThreadId = mayStartSubagentFollowup(message)
      ? yield* appOwnedSubagentParentThreadId(message.threadId).pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: message.threadId, cause }),
          ),
        )
      : undefined;
    const threadIds = new Set([message.threadId, planThreadId]);
    if (parentThreadId !== undefined) threadIds.add(parentThreadId);
    return yield* withOrderedLocks(threadIds, dispatch);
  });

  // dispatchWithReceiptEffect owns the dispatch span; this wrapper selects the thread locks.
  const dispatchWithReceipt = Effect.fnUntraced(function* (command: OrchestratorDispatchCommand) {
    const dispatch = threadDispatch.withLock(
      commandThreadId(command),
      dispatchWithReceiptEffect(command),
    );
    // A fork holds its source's lock, so a source deletion and its fork never interleave. A
    // parent's lock comes before its side chats' locks. A side chat fork from a side chat or a
    // fork onto an existing thread would invert that order; dispatch rejects both, so they skip it.
    if (command.type === "thread.fork" && command.sourceThreadId !== command.targetThreadId) {
      const source = yield* findThread(command.sourceThreadId);
      const target = yield* findThread(command.targetThreadId);
      const skipsSourceLock = source === null || target !== null;
      return yield* skipsSourceLock
        ? dispatch
        : threadDispatch.withLock(command.sourceThreadId, dispatch);
    }
    if (
      command.type === "thread.worktree-cleanup.record" &&
      command.parentThreadId !== command.threadId
    ) {
      const lockIds = new Set<ThreadId>([command.parentThreadId, command.threadId]);
      if (command.retireSharers === true) {
        // The fence retires every subagent sharing the checkout and reads each ancestor's task
        // rows and session state, so lock them together in lineage order.
        const { sharers } = yield* listWorktreeSharers(projectionStore, {
          id: command.threadId,
          worktreePath: command.expectedWorktreePath,
        }).pipe(mapDispatchError(command));
        for (const sharer of sharers) {
          lockIds.add(sharer.shell.id);
          for (const ancestorId of sharer.ancestors) lockIds.add(ancestorId);
        }
      }
      return yield* withOrderedLocks(lockIds, dispatchWithReceiptEffect(command));
    }
    if (command.type === "thread.chief-of-staff.set") {
      const setChiefOfStaff = dispatchWithReceiptEffect(command);
      // A replay writes nothing, so it must not depend on reading the current holders.
      const receipt = yield* commandReceipts
        .getByCommandId(command.commandId)
        .pipe(mapDispatchError(command));
      return yield* Option.isSome(receipt)
        ? setChiefOfStaff
        : withChiefOfStaffLocks(command, setChiefOfStaff);
    }
    if (command.type === "thread.delegatedTask.resume") {
      return yield* threadDispatch.withLock(
        command.threadId,
        resumeDelegatedTaskUnderParentLock(command),
      );
    }
    if (command.type === "subagent.stop" && (yield* DispatchModeLimit) !== undefined) {
      return yield* threadDispatch.withLock(
        command.threadId,
        Effect.gen(function* () {
          const { subagents } = yield* projectionStore
            .getThreadRecords(command.threadId, ["subagents"], {
              subagentIds: [command.subagentId],
            })
            .pipe(mapDispatchError(command));
          const childId = subagents[0]?.childThreadId;
          const stop = dispatchWithReceiptEffect(command);
          return yield* childId == null || childId === command.threadId
            ? stop
            : threadDispatch.withLock(childId, stop);
        }),
      );
    }
    if (command.type === "thread.delete") {
      const cascade = threadDispatch.withLock(
        command.threadId,
        liveSideChatIds(command.threadId).pipe(
          Effect.flatMap((sideChatIds) =>
            sideChatIds
              .toSorted()
              .reduceRight(
                (locked, sideChatId) => threadDispatch.withLock(sideChatId, locked),
                dispatchWithReceiptEffect(command, sideChatIds),
              ),
          ),
        ),
      );
      return yield* threadDispatch.withDeletionLock(cascade);
    }
    // Taken before the lineage read, so a message whose read yields keeps its
    // place ahead of later messages to the same thread.
    const message =
      command.type === "thread.metadata.update" ? metadataUpdateContinuation(command) : command;
    if (message?.type === "message.dispatch") {
      const planThreadId = message.sourcePlanRef?.threadId;
      return yield* messageIntake.withLock(
        message.threadId,
        planThreadId !== undefined && planThreadId !== message.threadId
          ? withSourcePlanLocks(message, planThreadId, dispatchWithReceiptEffect(command))
          : mayStartSubagentFollowup(message)
            ? withSubagentParentLock(message.threadId, dispatch)
            : dispatch,
      );
    }
    // Answering a message-mode question can also start a follow-up.
    return yield* command.type === "runtime-request.respond"
      ? withSubagentParentLock(command.threadId, dispatch)
      : dispatch;
  });

  return {
    nextTurnItemOrdinal,
    goalDriverFor,
    ensureGoalCommandSupported,
    mapDispatchError,
    mapDelegatedCompletionError,
    providerSessionIdFor,
    emit,
    sessionHasBackgroundWork,
    readCommandProjection,
    notificationTasks,
    readHandoffHistory,
    readSideChatItems,
    readInheritedSideChatItems,
    readSwitchHandoffItems,
    prepareSwitchHandoff,
    findOtherChiefOfStaffHolders,
    findThread,
    getProjectionWithPendingEvents,
    makeSystemEvent,
    writeSystemEvents,
    subagentCount,
    loadProjectionForCommand,
    stopReachedRun,
    appOwnedSubagentParentThreadId,
    resumeDelegatedTaskUnderParentLock,
    withSubagentParentLock,
    dispatchWithReceipt,
  };
};

export type OrchestratorCore = ReturnType<typeof makeOrchestratorCore>;
