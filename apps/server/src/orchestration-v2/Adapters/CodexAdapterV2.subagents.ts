import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
} from "@hobotnica/contracts";
import { modelSelectionsEqual } from "@hobotnica/shared/model";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@hobotnica/provider-core/server/subagentProjection";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import type {
  ActiveCodexTurnContext,
  CodexSubagentThreadContext,
  PendingCodexSubagentTurnStarted,
  CodexCollabAgentToolCallItem,
  CodexSubAgentActivityItem,
} from "./CodexAdapterV2.types.ts";
import { getNativeThreadId } from "./CodexAdapterV2.protocol.ts";
import {
  decodeCodexChildThread,
  decodeCodexChildModel,
  type CodexChildSelection,
} from "./CodexAdapterV2.threads.ts";
import { codexNativeItemRef, codexUserMessageText } from "./CodexAdapterV2.items.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexSubagents = (ctx: CodexSessionContext) => {
  const { client, scope, adapterOptions } = ctx.adapter;
  const { idAllocator } = adapterOptions;
  const {
    terminalizedNonCompletedNativeTurns,
    activeTurns,
    subagentThreads,
    pendingSubagentTurns,
    subagentSelections,
  } = ctx.state;
  const { ops } = ctx;

  const emitSubagentTaskUpdate =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (input: {
      readonly subagent: CodexSubagentThreadContext;
      readonly status: OrchestrationV2Subagent["status"];
      readonly result?: string | null;
      readonly completedAt?: DateTime.Utc | null;
      readonly startedAt?: DateTime.Utc;
      readonly reopen?: boolean;
      readonly progress?: string;
    }) {
      const now = yield* DateTime.now;
      const prior = input.reopen
        ? (({ progress: _staleProgress, ...rest }) => rest)(input.subagent.task)
        : input.subagent.task;
      const settled = !isOrchestrationV2WorkActive(prior.status);
      // Late snapshots must not reopen completed children; only new turns may.
      if (settled && isOrchestrationV2WorkActive(input.status) && !input.reopen) return;
      const status = settled && !input.reopen ? prior.status : input.status;
      const completedAt = isOrchestrationV2WorkActive(status)
        ? null
        : (prior.completedAt ?? input.completedAt ?? now);
      const task = {
        ...prior,
        status,
        ...(input.reopen
          ? {
              runId: input.subagent.parentContext.projectionRunId,
              parentNodeId: input.subagent.parentContext.itemParentNodeId,
            }
          : {}),
        startedAt: input.startedAt ?? prior.startedAt,
        ...(input.progress === undefined ? {} : { progress: input.progress }),
        result: input.result === undefined ? input.subagent.task.result : input.result,
        completedAt,
        updatedAt: now,
      } satisfies OrchestrationV2Subagent;
      input.subagent.task = task;
      if (input.startedAt !== undefined) input.subagent.startedAt = input.startedAt;

      yield* ops.emitProviderEvent({
        type: "subagent.updated",
        driver: CODEX_PROVIDER,
        subagent: task,
      });
      yield* ops.emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: {
          id: input.subagent.turnItemId,
          threadId: task.threadId,
          runId: task.runId,
          nodeId: task.id,
          providerThreadId: task.providerThreadId,
          providerTurnId: input.subagent.parentContext.providerTurnId,
          nativeItemRef: task.nativeTaskRef,
          parentItemId: null,
          ordinal: input.subagent.turnItemOrdinal,
          status: task.status === "rolled_back" ? "interrupted" : task.status,
          title: task.title,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
          updatedAt: task.updatedAt,
          type: "subagent",
          subagentId: task.id,
          origin: task.origin,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          childThreadId: task.childThreadId,
          prompt: task.prompt,
          ...(task.progress === undefined ? {} : { progress: task.progress }),
          result: task.result,
        },
      });
    });

  // A native child's running item is the line its parent's subagent row shows.
  const reportSubagentProgress =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveCodexTurnContext, progress: string | null) {
      const subagent = context.subagent;
      const line = progress?.trim();
      if (subagent === null || !line) return;
      if (!isOrchestrationV2WorkActive(subagent.task.status)) return;
      if (subagent.task.progress === line) return;
      yield* emitSubagentTaskUpdate({
        subagent,
        status: subagent.task.status,
        progress: line,
      });
    });

  const emitSubagentProviderTurnStarted =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      subagent: CodexSubagentThreadContext,
      turn: PendingCodexSubagentTurnStarted,
    ) {
      if (subagent.nativeTurnIds.has(turn.nativeTurnId)) return;
      subagent.nativeTurnIds.add(turn.nativeTurnId);
      const parentNativeThreadId = yield* getNativeThreadId(subagent.parentContext.providerThread);
      const currentParent = yield* ops.findActiveTurnByNativeThreadId(parentNativeThreadId);
      if (currentParent !== undefined) subagent.parentContext = currentParent;
      const terminalizedNativeTurns = yield* Ref.get(terminalizedNonCompletedNativeTurns);
      let ancestor: ActiveCodexTurnContext | undefined = subagent.parentContext;
      while (ancestor !== undefined) {
        if (terminalizedNativeTurns.has(ancestor.nativeTurnId)) {
          const nativeThreadId = yield* getNativeThreadId(subagent.providerThread);
          // Fork requests off the notification reader so it can read their responses.
          yield* client
            .request("turn/interrupt", {
              threadId: nativeThreadId,
              turnId: turn.nativeTurnId,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.codex-late-subagent-interrupt-failed", {
                  nativeThreadId,
                  nativeTurnId: turn.nativeTurnId,
                  cause,
                }),
              ),
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: () =>
                  Effect.logWarning("orchestration-v2.codex-late-subagent-interrupt-timeout", {
                    nativeThreadId,
                    nativeTurnId: turn.nativeTurnId,
                  }),
              }),
              Effect.forkIn(scope),
            );
          return;
        }
        ancestor = ancestor.subagent?.parentContext;
      }
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_PROVIDER,
        nativeTurnId: turn.nativeTurnId,
      });
      const providerTurnOrdinal = yield* ops.nextProviderTurnOrdinal(subagent.providerThread.id, 1);
      const providerNodeId =
        providerTurnOrdinal === 1
          ? subagent.childRootNodeId
          : idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: `${turn.nativeTurnId}:thread-root`,
            });
      const activeContext: ActiveCodexTurnContext = {
        input: subagent.parentContext.input,
        projectionAppThread: subagent.childThread,
        projectionThreadId: subagent.childThreadId,
        projectionRunId: null,
        nativeTurnId: turn.nativeTurnId,
        providerThread: subagent.providerThread,
        providerTurnId,
        providerTurnOrdinal,
        providerNodeId,
        providerNodeStartedAt: turn.startedAt,
        itemParentNodeId: providerNodeId,
        rootNodeId: providerNodeId,
        subagent,
        startedAt: turn.startedAt,
        itemPositions: new Map(),
        fileChangeKindsByItem: new Map(),
        messagePhases: new Map(),
        asyncMessageIds: new Set(),
        runningCompactionItemIds: new Set(),
        runningWebSearchItems: new Map(),
      };
      ops.beginTurnTokenUsage(activeContext);
      ops.endSessionApprovalsOnModeChange(activeContext);
      yield* Ref.update(activeTurns, (current) => {
        const updated = new Map(current);
        updated.set(turn.nativeTurnId, activeContext);
        return updated;
      });
      yield* emitSubagentTaskUpdate({
        subagent,
        status: "running",
        startedAt: turn.startedAt,
        ...(providerTurnOrdinal > 1 ? { reopen: true, result: null } : {}),
      });
      const now = yield* DateTime.now;
      yield* ops.emitProviderEvent({
        type: "provider_thread.updated",
        driver: CODEX_PROVIDER,
        providerThread: {
          ...subagent.providerThread,
          status: "active",
          updatedAt: now,
        },
      });
      yield* ops.emitProviderEvent({
        type: "provider_turn.updated",
        driver: CODEX_PROVIDER,
        threadId: subagent.childThreadId,
        providerTurn: {
          id: providerTurnId,
          providerThreadId: subagent.providerThread.id,
          nodeId: providerNodeId,
          runAttemptId: null,
          nativeTurnRef: strongNativeRef(CODEX_PROVIDER, turn.nativeTurnId),
          ordinal: activeContext.providerTurnOrdinal,
          status: "running",
          startedAt: turn.startedAt,
          completedAt: null,
        },
      });
      yield* ops.emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: {
          id: providerNodeId,
          threadId: subagent.childThreadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: providerNodeId,
          kind: "root_turn",
          status: "running",
          countsForRun: false,
          providerThreadId: subagent.providerThread.id,
          providerTurnId,
          nativeItemRef: subagent.task.nativeTaskRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: turn.startedAt,
          completedAt: null,
        },
      });
      if (turn.terminal !== undefined) {
        yield* ops.finalizeCodexTurn({
          ...turn.terminal,
          context: activeContext,
          nativeTurnId: turn.nativeTurnId,
          replayingChild: true,
        });
      }
    });

  const rememberSubagentTurnStarted =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (input: {
      readonly nativeThreadId: string;
      readonly nativeTurnId: string;
      readonly startedAt: DateTime.Utc;
    }) {
      const subagent = (yield* Ref.get(subagentThreads)).get(input.nativeThreadId);
      if (subagent !== undefined) {
        yield* emitSubagentProviderTurnStarted(subagent, input);
        return;
      }
      yield* Ref.update(pendingSubagentTurns, (current) => {
        const updated = new Map(current);
        updated.set(input.nativeThreadId, [
          ...(updated.get(input.nativeThreadId) ?? []),
          { nativeTurnId: input.nativeTurnId, startedAt: input.startedAt },
        ]);
        return updated;
      });
    });

  const updateSubagentSelection = Effect.fnUntraced(function* (
    nativeThreadId: string,
    value: string | null,
    effort?: string | null,
    tier?: string | null,
  ) {
    const model = value?.trim();
    if (!model) return;
    const previous = subagentSelections.get(nativeThreadId);
    const previousOptions = previous?.options;
    const options =
      effort === undefined && tier === undefined
        ? previousOptions
        : [
            ...(previousOptions ?? []).filter(({ id }) =>
              id === "reasoningEffort"
                ? effort === undefined
                : id === "serviceTier" && tier === undefined,
            ),
            ...[
              { id: "reasoningEffort", value: effort },
              { id: "serviceTier", value: tier },
            ].flatMap(({ id, value }) => (value?.trim() ? [{ id, value: value.trim() }] : [])),
          ];
    const selection = {
      model,
      ...(options === undefined ? {} : { options }),
    };
    subagentSelections.set(nativeThreadId, selection);
    const subagent = (yield* Ref.get(subagentThreads)).get(nativeThreadId);
    if (subagent === undefined) return;
    const modelSelection = { instanceId: subagent.task.providerInstanceId, ...selection };
    if (
      subagent.task.modelSelection &&
      modelSelectionsEqual(subagent.task.modelSelection, modelSelection)
    )
      return;
    subagent.task = {
      ...subagent.task,
      model,
      modelSelection,
      updatedAt: yield* DateTime.now,
    };
    yield* ops.emitProviderEvent({
      type: "subagent.updated",
      driver: CODEX_PROVIDER,
      subagent: subagent.task,
    });
  });

  const registerSubagentThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly nativeThreadId: string;
      readonly nativeItemId: string;
      readonly nativeToolCallId: string;
      readonly prompt: string;
      readonly title: string | null;
      readonly model: string | null;
      readonly reasoningEffort?: string | null | undefined;
      readonly ordinal: number;
      readonly emitInitialPrompt: boolean;
    }) {
      const registeredSubagents = yield* Ref.get(subagentThreads);
      if (input.model && !subagentSelections.has(input.nativeThreadId)) {
        yield* updateSubagentSelection(input.nativeThreadId, input.model, input.reasoningEffort);
      }
      if (registeredSubagents.has(input.nativeThreadId)) {
        return;
      }

      const now = yield* DateTime.now;
      const subagentNodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: input.nativeItemId,
      });
      const childRootNodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: `${input.nativeItemId}:thread-root`,
      });
      const childThreadId = idAllocator.derive.subagentThread({
        driver: CODEX_PROVIDER,
        nativeThreadId: input.nativeThreadId,
      });
      const turnItemOrdinal = yield* ops.resolveItemOrdinal(input.context, input.nativeItemId);
      const providerThread = {
        id: idAllocator.derive.providerThread({
          driver: CODEX_PROVIDER,
          nativeThreadId: input.nativeThreadId,
        }),
        driver: CODEX_PROVIDER,
        providerInstanceId: input.context.input.modelSelection.instanceId,
        providerSessionId: input.context.providerThread.providerSessionId,
        appThreadId: childThreadId,
        ownerNodeId: null,
        nativeThreadRef: strongNativeRef(CODEX_PROVIDER, input.nativeThreadId),
        nativeConversationHeadRef: null,
        status: "idle" as const,
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: {
          providerThreadId: input.context.providerThread.id,
          providerTurnId: input.context.providerTurnId,
        },
        createdAt: now,
        updatedAt: now,
      } satisfies OrchestrationV2ProviderThread;
      const reportedSelection = subagentSelections.get(input.nativeThreadId);
      const task = {
        id: subagentNodeId,
        threadId: input.context.projectionThreadId,
        runId: input.context.projectionRunId,
        parentNodeId: input.context.itemParentNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver: CODEX_PROVIDER,
        providerInstanceId: input.context.input.modelSelection.instanceId,
        providerThreadId: providerThread.id,
        childThreadId,
        nativeTaskRef: codexNativeItemRef(input.nativeItemId),
        prompt: input.prompt,
        title: input.title,
        model: reportedSelection?.model ?? input.model,
        modelSelection: reportedSelection
          ? {
              instanceId: input.context.input.modelSelection.instanceId,
              ...reportedSelection,
            }
          : undefined,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      } satisfies OrchestrationV2Subagent;
      const childThread = makeSubagentChildThread({
        parentThread: input.context.projectionAppThread,
        childThreadId,
        parentNodeId: subagentNodeId,
        activeProviderThreadId: providerThread.id,
        providerInstanceId: input.context.input.modelSelection.instanceId,
        // A child's effort can differ from the parent's. Until Codex reports it, show none.
        modelSelection: task.modelSelection ?? {
          ...input.context.input.modelSelection,
          model: task.model ?? input.context.input.modelSelection.model,
          options: (input.context.input.modelSelection.options ?? []).filter(
            ({ id }) => id !== "reasoningEffort",
          ),
        },
        title: subagentThreadTitle({
          parentTitle: input.context.projectionAppThread.title,
          prompt: task.prompt,
          title: task.title,
          ordinal: input.ordinal,
        }),
        now,
        createdBy: "agent",
        creationSource: "provider",
      });
      const subagent = {
        parentContext: input.context,
        providerThread,
        childThread,
        subagentNodeId,
        childRootNodeId,
        childThreadId,
        nativeTurnIds: new Set<string>(),
        startedAt: now,
        turnItemId: idAllocator.derive.turnItemFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId: input.nativeItemId,
        }),
        turnItemOrdinal,
        task,
      } satisfies CodexSubagentThreadContext;

      yield* Ref.update(subagentThreads, (current) => {
        const updated = new Map(current);
        updated.set(input.nativeThreadId, subagent);
        return updated;
      });
      yield* ops.emitProviderEvent({
        type: "app_thread.created",
        driver: CODEX_PROVIDER,
        appThread: childThread,
      });
      yield* ops.emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: {
          id: subagentNodeId,
          threadId: input.context.projectionThreadId,
          runId: input.context.projectionRunId,
          parentNodeId: input.context.itemParentNodeId,
          rootNodeId: input.context.rootNodeId,
          kind: "subagent",
          status: "running",
          countsForRun: false,
          providerThreadId: providerThread.id,
          providerTurnId: input.context.providerTurnId,
          nativeItemRef: codexNativeItemRef(input.nativeToolCallId),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      });
      yield* ops.emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: {
          id: childRootNodeId,
          threadId: childThreadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: childRootNodeId,
          kind: "root_turn",
          status: "running",
          countsForRun: false,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: codexNativeItemRef(input.nativeItemId),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      });
      yield* ops.emitProviderEvent({
        type: "provider_thread.updated",
        driver: CODEX_PROVIDER,
        providerThread,
      });
      if (input.emitInitialPrompt && input.prompt.length > 0) {
        const promptNativeItemId = `${input.nativeItemId}:prompt`;
        const promptArtifacts = makeSubagentConversationArtifacts({
          senderThreadId: input.context.projectionThreadId,
          messageId: idAllocator.derive.messageFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: promptNativeItemId,
          }),
          turnItemId: idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: promptNativeItemId,
          }),
          threadId: childThreadId,
          rootNodeId: childRootNodeId,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: codexNativeItemRef(promptNativeItemId),
          role: "user",
          text: input.prompt,
          ordinal: 100,
          now,
        });
        yield* ops.emitProviderEvent({
          type: "message.updated",
          driver: CODEX_PROVIDER,
          message: promptArtifacts.message,
        });
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: promptArtifacts.turnItem,
        });
      }
      yield* emitSubagentTaskUpdate({
        subagent,
        status: "running",
      });

      const pendingTurns = yield* Ref.modify(pendingSubagentTurns, (current) => {
        const pending = current.get(input.nativeThreadId) ?? [];
        const updated = new Map(current);
        updated.delete(input.nativeThreadId);
        return [pending, updated];
      });
      for (const pendingTurn of pendingTurns) {
        yield* emitSubagentProviderTurnStarted(subagent, pendingTurn);
      }
      if (task.model === null) {
        yield* client.raw
          .request("thread/read", { threadId: input.nativeThreadId, includeTurns: false })
          .pipe(
            Effect.flatMap(decodeCodexChildThread),
            Effect.map((response): typeof CodexChildSelection.Type | null =>
              response.thread.id === input.nativeThreadId && response.thread.model?.trim()
                ? {
                    thread: response.thread,
                    model: response.thread.model,
                    reasoningEffort: response.thread.reasoningEffort,
                  }
                : null,
            ),
            Effect.orElseSucceed(() => null),
            Effect.filterOrElse(
              (response) => !(response === null),
              (_response) =>
                client.raw
                  .request("thread/resume", {
                    threadId: input.nativeThreadId,
                    excludeTurns: true,
                  })
                  .pipe(Effect.flatMap(decodeCodexChildModel)),
            ),
            Effect.timeout("5 seconds"),
            Effect.flatMap((response) =>
              response.thread.id === input.nativeThreadId &&
              !subagentSelections.has(input.nativeThreadId)
                ? updateSubagentSelection(
                    input.nativeThreadId,
                    response.model,
                    response.reasoningEffort,
                    response.serviceTier,
                  )
                : Effect.void,
            ),
            Effect.ignore,
            Effect.forkIn(scope),
          );
      }
    });

  const registerSubagentThreads =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly item: CodexCollabAgentToolCallItem;
    }) {
      if (input.item.tool !== "spawnAgent" || input.item.receiverThreadIds.length === 0) {
        return;
      }

      for (const [index, nativeThreadId] of input.item.receiverThreadIds.entries()) {
        const model =
          typeof input.item.model === "string" && input.item.model.length > 0
            ? input.item.model
            : null;
        yield* registerSubagentThread({
          context: input.context,
          nativeThreadId,
          nativeItemId: `${input.item.id}:${nativeThreadId}`,
          nativeToolCallId: input.item.id,
          prompt: input.item.prompt ?? "",
          title: null,
          model,
          reasoningEffort: input.item.reasoningEffort,
          ordinal: index + 1,
          emitInitialPrompt: true,
        });
      }
    });

  const registerSubagentActivity =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (input: {
      readonly context?: ActiveCodexTurnContext;
      readonly item: CodexSubAgentActivityItem;
    }) {
      if (input.item.kind === "started") {
        const context = input.context;
        if (context === undefined) return;
        const registeredSubagents = yield* Ref.get(subagentThreads);
        const ordinal =
          Array.from(registeredSubagents.values()).filter(
            (subagent) => subagent.parentContext.rootNodeId === context.rootNodeId,
          ).length + 1;
        yield* registerSubagentThread({
          context,
          nativeThreadId: input.item.agentThreadId,
          nativeItemId: `${input.item.id}:${input.item.agentThreadId}`,
          nativeToolCallId: input.item.id,
          prompt: "",
          title: input.item.agentPath,
          model: null,
          ordinal,
          emitInitialPrompt: false,
        });
        return;
      }

      const subagent = (yield* Ref.get(subagentThreads)).get(input.item.agentThreadId);
      if (subagent === undefined) {
        return;
      }

      if (input.item.kind === "interrupted" || input.item.kind === "completed") {
        yield* emitSubagentTaskUpdate({
          subagent,
          status: input.item.kind,
        });
      }
    });

  const updateSubagentStates =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (input: { readonly item: CodexCollabAgentToolCallItem }) {
      const subagents = yield* Ref.get(subagentThreads);
      for (const [nativeThreadId, state] of Object.entries(input.item.agentsStates)) {
        const subagent = subagents.get(nativeThreadId);
        if (subagent === undefined) {
          continue;
        }
        const statuses = {
          pendingInit: "pending",
          running: "running",
          interrupted: "interrupted",
          completed: "completed",
          errored: "failed",
          shutdown: "cancelled",
          notFound: "failed",
        } as const satisfies Record<
          CodexSchema.ServerNotification__CollabAgentStatus,
          OrchestrationV2Subagent["status"]
        >;
        const status = statuses[state.status];
        yield* emitSubagentTaskUpdate({
          subagent,
          status,
          ...(state.message === null ? {} : { result: state.message }),
        });
      }
    });

  const emitSubagentUserMessage =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      context: ActiveCodexTurnContext,
      item: Extract<
        | CodexSchema.V2ItemStartedNotification__ThreadItem
        | CodexSchema.V2ItemCompletedNotification__ThreadItem,
        { type: "userMessage" }
      >,
      nativeStartedAt?: DateTime.Utc,
    ) {
      if (context.subagent === null || context.providerTurnOrdinal === 1) {
        return false;
      }
      const text = codexUserMessageText(item.content);
      if (text.length === 0) {
        return false;
      }
      const { ordinal, startedAt } = yield* ops.resolveItemPosition(
        context,
        item.id,
        nativeStartedAt,
      );
      const artifacts = makeSubagentConversationArtifacts({
        senderThreadId: context.subagent.parentContext.projectionThreadId,
        messageId: idAllocator.derive.messageFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId: item.id,
        }),
        turnItemId: idAllocator.derive.turnItemFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId: item.id,
        }),
        threadId: context.projectionThreadId,
        rootNodeId: context.rootNodeId,
        providerThreadId: context.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: codexNativeItemRef(item.id),
        role: "user",
        text,
        ordinal,
        now: startedAt,
      });
      yield* ops.emitProviderEvent({
        type: "message.updated",
        driver: CODEX_PROVIDER,
        message: artifacts.message,
      });
      yield* ops.emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: artifacts.turnItem,
      });
      return true;
    });

  return {
    emitSubagentTaskUpdate,
    reportSubagentProgress,
    rememberSubagentTurnStarted,
    updateSubagentSelection,
    registerSubagentThreads,
    registerSubagentActivity,
    updateSubagentStates,
    emitSubagentUserMessage,
  } satisfies Pick<
    CodexOps,
    | "emitSubagentTaskUpdate"
    | "reportSubagentProgress"
    | "rememberSubagentTurnStarted"
    | "updateSubagentSelection"
    | "registerSubagentThreads"
    | "registerSubagentActivity"
    | "updateSubagentStates"
    | "emitSubagentUserMessage"
  >;
};
