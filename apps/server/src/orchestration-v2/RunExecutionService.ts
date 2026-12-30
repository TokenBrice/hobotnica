import { makeAssistantStreamingFilter } from "./assistantStreaming.ts";
import { resolveProjectSettings } from "@hobotnica/shared/projectSettings";
import {
  isDelegatedAppThread,
  CommandId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  type ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunAttemptId,
  type ThreadId,
  type TurnItemId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import {
  backgroundCapableTurnItemTypes,
  canRouteRelatedSubagent,
  childTurnsContinue,
  isOpenExecutionNodeStatus,
  isSettledSubagentStatus,
  isSettledTurnItemStatus,
  isTerminalProviderTurnStatus,
  makeProviderEventRoutingState,
  routeProviderEvent,
  selectInheritedBackgroundTurnItems,
  streamedThreadId,
  type InheritedBackgroundTurnItemRoute,
  type ProviderEventRouteIdentity,
  type ProviderEventRoutingState,
  type ProviderTerminalEvent,
} from "./providerEventRouting.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import {
  cascadeTerminalizeRunOwnedSubagents,
  emptyOpenRunOwnedSubagentProjection,
  makeRunTerminalWriter,
  processBoundToolCallTypes,
  RunExecutionIngestError,
  USER_STOP_REASON,
  withLinkedChildThreadId,
  type UnsettledWork,
} from "./runTerminalWriter.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const INTERRUPTED_START_CONSUMER_GRACE_MS = 2 * 60 * 1_000;

export {
  canRouteRelatedSubagent,
  cascadeTerminalizeRunOwnedSubagents,
  INTERRUPTED_START_CONSUMER_GRACE_MS,
  makeProviderEventRoutingState,
  routeProviderEvent,
  RunExecutionIngestError,
  selectInheritedBackgroundTurnItems,
  USER_STOP_REASON,
  type InheritedBackgroundTurnItemRoute,
  type ProviderEventRouteIdentity,
  type ProviderEventRoutingState,
  type UnsettledWork,
};

export class RunExecutionStartError extends Schema.TaggedError<RunExecutionStartError>()(
  "RunExecutionStartError",
  {
    commandId: CommandId,
    runId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to start orchestration V2 run execution ${this.runId}.`;
  }
}

export const RunExecutionServiceV2Error = Schema.Union([
  RunExecutionStartError,
  RunExecutionIngestError,
]);
export type RunExecutionServiceV2Error = typeof RunExecutionServiceV2Error.Type;

export interface RunExecutionServiceV2StartRootRunInput {
  readonly commandId: CommandId;
  readonly appThread: OrchestrationV2AppThread;
  readonly providerSessionId: ProviderSessionId;
  readonly session: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly checkpointScope: OrchestrationV2CheckpointScope;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly attemptId: RunAttemptId;
  readonly providerTurnOrdinal: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly resume?: boolean;
  readonly loadInheritedBackgroundTurnItems?: () => Effect.Effect<
    ReadonlyArray<InheritedBackgroundTurnItemRoute>,
    unknown
  >;
  /** Work can end between the snapshot in `providerThread` and the turn's start. */
  readonly loadPendingBackgroundTasks?: () => Effect.Effect<
    OrchestrationV2ProviderThread["pendingBackgroundTasks"]
  >;
  readonly relatedThreadIds?: ReadonlyArray<ThreadId>;
  readonly relatedProviderThreadIds?: ReadonlyArray<ProviderThreadId>;
  readonly shouldStartProviderTurn?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly shouldFinalizeRun?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
  readonly loadRunInterruptReason?: () => Effect.Effect<string | undefined, never>;
  readonly hasWorkspaceMoved?: () => Effect.Effect<boolean, never>;
  /** Restores inline context handoffs if the provider drops this turn's prompt before persisting it. */
  readonly loadDroppedInlineHandoffs?: () => Effect.Effect<
    ReadonlyArray<OrchestrationV2ContextHandoff>,
    never
  >;
  /**
   * Stored rows of a thread's unsettled work. Work a dead runtime left is ended from these, since
   * Stop may have settled it after the snapshots this run holds.
   */
  readonly loadUnsettledWork?: (
    threadId: ThreadId,
    nodeIds: ReadonlyArray<NodeId>,
  ) => Effect.Effect<UnsettledWork, ProjectionStoreV2Error>;
  readonly message: ProviderAdapter.ProviderAdapterV2TurnMessage;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
}

export interface RunExecutionServiceV2Shape {
  readonly liveProviderWork: Effect.Effect<ReadonlyArray<ThreadId>>;
  readonly startRootRun: (
    input: RunExecutionServiceV2StartRootRunInput,
  ) => Effect.Effect<void, RunExecutionServiceV2Error>;
}

export class RunExecutionServiceV2 extends Context.Service<
  RunExecutionServiceV2,
  RunExecutionServiceV2Shape
>()("hobotnica/orchestration-v2/RunExecutionService/RunExecutionServiceV2") {}

export const layer: Layer.Layer<
  RunExecutionServiceV2,
  never,
  | EventSink.EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ServerSettings.ServerSettingsService
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  RunExecutionServiceV2,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const finalizationObserver = yield* RunFinalizationService.RunFinalizationObserver;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const mcpSessions = Option.getOrUndefined(
      yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry),
    );
    const { persistRunFailure, makeRootRunSettlement } = makeRunTerminalWriter({
      scope,
      eventSink,
      idAllocator,
    });

    const liveProviderWork = new Map<
      RunAttemptId,
      {
        readonly threadId: ThreadId;
        readonly terminalSeen: Ref.Ref<boolean>;
      }
    >();
    return RunExecutionServiceV2.of({
      liveProviderWork: Effect.sync(() => [
        ...new Set(
          Array.from(liveProviderWork.values()).flatMap(({ threadId, terminalSeen }) =>
            Ref.getUnsafe(terminalSeen) ? [threadId] : [],
          ),
        ),
      ]),
      startRootRun: Effect.fn("RunExecutionService.startRootRun")(function* (input) {
        // Startup failure and stream shutdown can report the same attempt.
        const refreshAfterTurn = yield* Effect.cached(
          finalizationObserver.refreshAfterTurn(input.appThread.projectId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to refresh pull requests after run termination", {
                threadId: input.run.threadId,
                runId: input.run.id,
                cause,
              }),
            ),
          ),
        );
        const failedProviderTurnId =
          input.attempt.providerTurnId ??
          idAllocator.derive.providerTurn({
            driver: input.providerThread.driver,
            nativeTurnId: `failed:${input.attempt.id}`,
          });
        const makeFailedTerminalEvent = (
          failure: OrchestrationV2ProviderFailure,
          failureItemOrdinal: number,
        ): ProviderTerminalEvent => ({
          type: "turn.terminal",
          driver: input.providerThread.driver,
          providerThreadId: input.providerThread.id,
          providerTurnId: failedProviderTurnId,
          runOrdinal: input.run.ordinal,
          failureItemOrdinal,
          status: "failed",
          failure,
          threadDisposition: "reusable",
        });
        const loadProviderThread = Effect.gen(function* () {
          if (input.loadPendingBackgroundTasks === undefined) return input.providerThread;
          const pendingBackgroundTasks = yield* input.loadPendingBackgroundTasks();
          return { ...input.providerThread, pendingBackgroundTasks };
        });
        const responseStreamingMode = yield* Effect.gen(function* () {
          const responseStreamingMode = yield* serverSettings.getSettings.pipe(
            Effect.map(
              (settings) =>
                resolveProjectSettings(settings, input.appThread.projectId).settings
                  .responseStreamingMode,
            ),
          );
          if (
            input.shouldStartProviderTurn !== undefined &&
            !(yield* input.shouldStartProviderTurn())
          ) {
            return null;
          }
          return responseStreamingMode;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) {
                return yield* Effect.failCause(cause);
              }
              yield* Effect.logError("orchestration V2 run preparation failed", {
                runId: input.run.id,
                cause,
              });
              yield* persistRunFailure({
                run: input.run,
                rootNode: input.rootNode,
                checkpointScope: input.checkpointScope,
                providerThread: yield* loadProviderThread,
                attempt: input.attempt,
                terminal: makeFailedTerminalEvent(
                  makeProviderFailure({
                    cause: Cause.squash(cause),
                    message: "Run preparation failed.",
                    class: "unknown",
                  }),
                  input.providerTurnOrdinal * 100 + 1,
                ),
                failureItemPersisted: false,
                refreshAfterTurn,
                writeIfRunCurrent: {
                  activeAttemptId: input.attemptId,
                  expectedStatus: "running",
                },
              });
              return null;
            }),
          ),
          Effect.mapError(
            (cause) =>
              new RunExecutionStartError({
                commandId: input.commandId,
                runId: input.run.id,
                cause,
              }),
          ),
        );
        if (responseStreamingMode === null) {
          return;
        }
        const terminalEvent = yield* Ref.make<ProviderTerminalEvent | null>(null);
        const latestTurnItemOrdinal = yield* Ref.make(input.providerTurnOrdinal * 100);
        const latestProviderThread = yield* Ref.make(input.providerThread);
        const latestRootProviderTurn = yield* Ref.make<OrchestrationV2ProviderTurn | null>(null);
        const routeIdentity: ProviderEventRouteIdentity = {
          threadId: input.run.threadId,
          runId: input.run.id,
          attemptId: input.attempt.id,
          providerThreadId: input.providerThread.id,
        };
        const eventSubscription =
          input.session.subscribeEvents === undefined
            ? { events: input.session.events, close: Effect.void }
            : yield* input.session.subscribeEvents;
        let eventSubscriptionClosed = false;
        const closeEventSubscription = Effect.suspend(() => {
          if (eventSubscriptionClosed) return Effect.void;
          eventSubscriptionClosed = true;
          return eventSubscription.close;
        });
        const inheritedBackgroundTurnItems = yield* (
          input.loadInheritedBackgroundTurnItems?.() ?? Effect.succeed([])
        ).pipe(
          Effect.onError(() => closeEventSubscription),
          Effect.mapError(
            (cause) =>
              new RunExecutionStartError({
                commandId: input.commandId,
                runId: input.run.id,
                cause,
              }),
          ),
        );
        const inheritedBackgroundTurnItemsById = new Map(
          inheritedBackgroundTurnItems.map((item) => [item.id, item.runId]),
        );
        const eventRouting = yield* Ref.make<ProviderEventRoutingState>(
          makeProviderEventRoutingState({
            identity: routeIdentity,
            inheritedBackgroundTurnItems,
            providerTurnId: input.attempt.providerTurnId,
            ...(input.relatedThreadIds === undefined
              ? {}
              : { relatedThreadIds: input.relatedThreadIds }),
            ...(input.relatedProviderThreadIds === undefined
              ? {}
              : { relatedProviderThreadIds: input.relatedProviderThreadIds }),
          }),
        );
        const rootTerminalSeen = yield* Ref.make(false);
        const rootRunFinalized = yield* Ref.make(false);
        const providerThreadOwnerLost = yield* Ref.make(false);
        const pendingBackgroundProviderTurns = new Set<ProviderTurnId>();
        const activeChildProviderTurns = yield* Ref.make<ReadonlySet<ProviderTurnId>>(new Set());
        const activeChildSubagents = yield* Ref.make<ReadonlyMap<NodeId, ThreadId>>(new Map());
        const activeBackgroundTurnItems = yield* Ref.make<
          ReadonlySet<OrchestrationV2TurnItem["id"]>
        >(new Set(inheritedBackgroundTurnItemsById.keys()));
        const openRunOwnedSubagents = yield* Ref.make(emptyOpenRunOwnedSubagentProjection());
        // Open tool calls on the root thread, to end from their stored rows if the runtime is lost.
        const openRootToolCalls = new Set<TurnItemId>();
        // The last stored root snapshot still reports background work, by flag or task roster.
        let rootSnapshotPendingWork = false;
        // Owned child threads whose last snapshot reported pending work, such as a queued native
        // continuation. Unlike the root's, these must hold the stream past owner loss.
        const childSnapshotPendingWork = new Set<ProviderThreadId>();
        let rootTurnOwnershipChecked = false;
        const assistantStreaming = makeAssistantStreamingFilter(responseStreamingMode);
        // Set when ingestion ends or finalization settles the run's open items, which a later
        // streaming snapshot must not reopen.
        let idleFlushClosed = false;
        const { finalizeRootRun, handleIngestionFailure } = makeRootRunSettlement({
          session: input.session,
          run: input.run,
          rootNode: input.rootNode,
          checkpointScope: input.checkpointScope,
          providerThread: input.providerThread,
          attempt: input.attempt,
          failedProviderTurnId,
          makeFailedTerminalEvent,
          refreshAfterTurn,
          ...(input.shouldFinalizeRun === undefined
            ? {}
            : { shouldFinalizeRun: input.shouldFinalizeRun }),
          ...(input.hasUnpairedRunInterruptRequest === undefined
            ? {}
            : { hasUnpairedRunInterruptRequest: input.hasUnpairedRunInterruptRequest }),
          ...(input.loadRunInterruptReason === undefined
            ? {}
            : { loadRunInterruptReason: input.loadRunInterruptReason }),
          ...(input.hasWorkspaceMoved === undefined
            ? {}
            : { hasWorkspaceMoved: input.hasWorkspaceMoved }),
          ...(input.loadDroppedInlineHandoffs === undefined
            ? {}
            : { loadDroppedInlineHandoffs: input.loadDroppedInlineHandoffs }),
          ...(input.loadUnsettledWork === undefined
            ? {}
            : { loadUnsettledWork: input.loadUnsettledWork }),
          terminalEvent,
          latestTurnItemOrdinal,
          latestProviderThread,
          latestRootProviderTurn,
          eventRouting,
          rootRunFinalized,
          openRunOwnedSubagents,
          openRootToolCalls,
          onSubagentsTerminalized: () => {
            idleFlushClosed = true;
          },
        });
        // Runs for every provider event, including streamed text updates; avoid a per-event span.
        const trackChildLifecycle = Effect.fnUntraced(function* (
          event: ProviderAdapter.ProviderAdapterV2Event,
          deliverable: boolean,
        ) {
          const routing = yield* Ref.get(eventRouting);
          if (event.type === "provider_turn.updated") {
            const isRoot =
              event.providerTurn.runAttemptId === input.attempt.id ||
              event.providerTurn.id === routing.rootProviderTurnId;
            if (!isRoot) {
              yield* Ref.update(activeChildProviderTurns, (current) => {
                const next = new Set(current);
                if (isTerminalProviderTurnStatus(event.providerTurn.status)) {
                  next.delete(event.providerTurn.id);
                } else {
                  next.add(event.providerTurn.id);
                }
                return next;
              });
            }
          }
          if (event.type === "subagent.updated") {
            const belongsToRootRun = event.subagent.runId === input.run.id;
            const belongsToOwnedChildThread =
              event.subagent.threadId !== input.run.threadId &&
              routing.ownedThreadIds.has(event.subagent.threadId);
            if (belongsToRootRun || belongsToOwnedChildThread) {
              yield* Ref.update(activeChildSubagents, (current) => {
                const next = new Map(current);
                if (isSettledSubagentStatus(event.subagent.status)) {
                  next.delete(event.subagent.id);
                } else {
                  next.set(event.subagent.id, event.subagent.threadId);
                }
                return next;
              });
            }
            // Preserve childThreadId linkage for the root-run lifetime even after the subagent
            // row terminalizes, so open child-thread nodes can still be proven linked on a
            // later root interrupt. A provider records nested native subagents on the child
            // thread, runless; they die with this run too.
            if (
              belongsToRootRun ||
              (belongsToOwnedChildThread &&
                event.subagent.runId === null &&
                event.subagent.origin === "provider_native")
            ) {
              yield* Ref.update(openRunOwnedSubagents, (current) => {
                const withLink = withLinkedChildThreadId(current, event.subagent.childThreadId);
                const subagents = new Map(withLink.subagents);
                if (isSettledSubagentStatus(event.subagent.status)) {
                  subagents.delete(event.subagent.id);
                } else {
                  subagents.set(event.subagent.id, event.subagent);
                }
                return { ...withLink, subagents };
              });
            }
          }
          if (event.type === "node.updated") {
            const belongsToRootSubagent =
              event.node.kind === "subagent" && event.node.runId === input.run.id;
            const belongsToOwnedChildThread =
              event.node.threadId !== input.run.threadId &&
              routing.ownedThreadIds.has(event.node.threadId);
            if (
              !belongsToRootSubagent &&
              !(
                belongsToOwnedChildThread &&
                (event.node.runId === null || event.node.runId === input.run.id)
              )
            ) {
              return;
            }
            yield* Ref.update(openRunOwnedSubagents, (current) => {
              const nodes = new Map(current.nodes);
              if (isOpenExecutionNodeStatus(event.node.status)) {
                nodes.set(event.node.id, event.node);
              } else {
                nodes.delete(event.node.id);
              }
              return { ...current, nodes };
            });
          }
          if (event.type === "turn_item.updated") {
            const belongsToRootRun = event.turnItem.runId === input.run.id;
            const belongsToOwnedChildThread =
              event.turnItem.threadId !== input.run.threadId &&
              routing.ownedThreadIds.has(event.turnItem.threadId);
            const belongsToInheritedBackgroundItem =
              event.turnItem.threadId === input.run.threadId &&
              event.turnItem.runId !== null &&
              inheritedBackgroundTurnItemsById.get(event.turnItem.id) === event.turnItem.runId;
            if (
              backgroundCapableTurnItemTypes.has(event.turnItem.type) &&
              (belongsToRootRun || belongsToOwnedChildThread || belongsToInheritedBackgroundItem)
            ) {
              yield* Ref.update(activeBackgroundTurnItems, (current) => {
                const next = new Set(current);
                if (isSettledTurnItemStatus(event.turnItem.status)) {
                  next.delete(event.turnItem.id);
                } else {
                  next.add(event.turnItem.id);
                }
                return next;
              });
              if (
                event.turnItem.threadId === input.run.threadId &&
                processBoundToolCallTypes.has(event.turnItem.type)
              ) {
                if (isSettledTurnItemStatus(event.turnItem.status)) {
                  openRootToolCalls.delete(event.turnItem.id);
                } else {
                  openRootToolCalls.add(event.turnItem.id);
                }
              }
            }
            if (
              belongsToOwnedChildThread &&
              (event.turnItem.runId === null || belongsToRootRun) &&
              deliverable
            ) {
              yield* Ref.update(openRunOwnedSubagents, (current) => {
                const childTurnItems = new Map(current.childTurnItems);
                if (isSettledTurnItemStatus(event.turnItem.status)) {
                  childTurnItems.delete(event.turnItem.id);
                } else {
                  childTurnItems.set(event.turnItem.id, event.turnItem);
                }
                return { ...current, childTurnItems };
              });
            }
            if (belongsToRootRun && event.turnItem.type === "subagent") {
              const subagentItem = event.turnItem;
              yield* Ref.update(openRunOwnedSubagents, (current) => {
                const withLink = withLinkedChildThreadId(current, subagentItem.childThreadId);
                const turnItems = new Map(withLink.turnItems);
                if (isSettledTurnItemStatus(subagentItem.status)) {
                  turnItems.delete(subagentItem.subagentId);
                } else {
                  turnItems.set(subagentItem.subagentId, subagentItem);
                }
                return { ...withLink, turnItems };
              });
            }
          }
        });
        const agentTurnsSettled = Effect.gen(function* () {
          if (!(yield* Ref.get(rootTerminalSeen))) {
            return false;
          }
          const terminal = yield* Ref.get(terminalEvent);
          if (
            terminal !== null &&
            terminal.status !== "completed" &&
            !childTurnsContinue(terminal)
          ) {
            return true;
          }
          if (pendingBackgroundProviderTurns.size > 0) {
            return false;
          }
          const childProviderTurns = yield* Ref.get(activeChildProviderTurns);
          if (childProviderTurns.size > 0) {
            return false;
          }
          const childSubagents = yield* Ref.get(activeChildSubagents);
          return childSubagents.size === 0;
        });
        // Claude background Bash has no turn-item projection. Use only the
        // thread-scoped probe: session-wide pending work (siblings, wake
        // buffers, session subagents) must not pin this root subscription.
        const threadHasPendingBackgroundWork = Effect.gen(function* () {
          // The live probe reads adapter state, which can be ahead of the events consumed here.
          if (rootSnapshotPendingWork) {
            return true;
          }
          if (input.session.hasPendingBackgroundWorkForThread === undefined) {
            return false;
          }
          return yield* input.session
            .hasPendingBackgroundWorkForThread(yield* Ref.get(latestProviderThread))
            .pipe(Effect.catchCause(() => Effect.succeed(false)));
        });
        const shouldStopProviderEventIngestion = Effect.gen(function* () {
          if (!(yield* agentTurnsSettled)) {
            return false;
          }
          const terminal = yield* Ref.get(terminalEvent);
          if (
            terminal !== null &&
            terminal.status !== "completed" &&
            !childTurnsContinue(terminal)
          ) {
            // A failed turn can leave background work running in a live provider process.
            return (
              terminal.status !== "failed" ||
              (yield* Ref.get(providerThreadOwnerLost)) ||
              !(yield* threadHasPendingBackgroundWork)
            );
          }
          // Newly owned items depend on adapters emitting a non-terminal event before the root
          // terminal. Owner loss (a newer run claimed lastRunOrdinal) must not close this stream
          // while these sets are non-empty: turn_item.updated writes are not ownership-gated, so
          // late completions still land.
          const backgroundItems = yield* Ref.get(activeBackgroundTurnItems);
          if (backgroundItems.size > 0 || childSnapshotPendingWork.size > 0) {
            return false;
          }
          if (yield* Ref.get(providerThreadOwnerLost)) {
            return true;
          }
          return !(yield* threadHasPendingBackgroundWork);
        });
        // Held text writes nothing, so its item would take a position only
        // when finally written, behind every item that began after it.
        const reservedHeldTurnItemIds = new Set<TurnItemId>();
        // Per-event routing and lifecycle bookkeeping share the run's tracing boundary.
        const routeEvent = Effect.fnUntraced(function* (
          event: ProviderAdapter.ProviderAdapterV2Event,
        ) {
          const previous = yield* Ref.get(eventRouting);
          const [accepted, routing] = routeProviderEvent(event, routeIdentity, previous);
          yield* Ref.set(eventRouting, routing);
          if (
            event.type === "subagent.updated" &&
            event.subagent.childThreadId !== null &&
            previous.ownedThreadIds.has(event.subagent.childThreadId) &&
            !routing.ownedThreadIds.has(event.subagent.childThreadId)
          ) {
            const moved = event.subagent;
            const detached = yield* Ref.modify(openRunOwnedSubagents, (current) => {
              const subagentIds = new Set([moved.id]);
              for (const subagent of current.subagents.values()) {
                if (subagent.threadId === moved.childThreadId) subagentIds.add(subagent.id);
              }
              const childTurnItems = new Map(
                [...current.childTurnItems].filter(
                  ([, item]) => item.threadId !== moved.childThreadId,
                ),
              );
              const turnItems = new Map(current.turnItems);
              turnItems.delete(moved.id);
              const detachedItems = new Set(
                [...current.childTurnItems.values(), ...current.turnItems.values()]
                  .filter(
                    (item) => item.threadId === moved.childThreadId || item.nodeId === moved.id,
                  )
                  .map((item) => item.id),
              );
              return [
                { itemIds: detachedItems, subagentIds },
                {
                  subagents: new Map([...current.subagents].filter(([id]) => !subagentIds.has(id))),
                  turnItems,
                  childTurnItems,
                  nodes: new Map(
                    [...current.nodes].filter(
                      ([id, node]) => id !== moved.id && node.threadId !== moved.childThreadId,
                    ),
                  ),
                  linkedChildThreadIds: new Set(
                    [...current.linkedChildThreadIds].filter((id) => id !== moved.childThreadId),
                  ),
                },
              ];
            });
            yield* Ref.update(
              activeChildSubagents,
              (current) =>
                new Map(
                  [...current].filter(
                    ([id, threadId]) =>
                      !detached.subagentIds.has(id) && threadId !== moved.childThreadId,
                  ),
                ),
            );
            yield* Ref.update(
              activeChildProviderTurns,
              (current) => new Set([...current].filter((id) => routing.ownedProviderTurns.has(id))),
            );
            for (const id of pendingBackgroundProviderTurns) {
              if (!routing.ownedProviderTurns.has(id)) {
                pendingBackgroundProviderTurns.delete(id);
              }
            }
            // Routing now rejects the moved thread's snapshots, so none would clear its entry.
            for (const id of childSnapshotPendingWork) {
              if (!routing.ownedProviderThreadIds.has(id)) childSnapshotPendingWork.delete(id);
            }
            yield* Ref.update(
              activeBackgroundTurnItems,
              (current) => new Set([...current].filter((id) => !detached.itemIds.has(id))),
            );
          }
          return { event, accepted };
        });
        // Per-event ingestion avoids adding a span for every provider snapshot.
        const ingestDelivered = Effect.fnUntraced(function* (
          event: ProviderAdapter.ProviderAdapterV2Event,
          deliveredEvent: ProviderAdapter.ProviderAdapterV2Event,
        ) {
          const rootTerminalAlreadySeen = yield* Ref.get(rootTerminalSeen);
          const isRootProviderThreadUpdate =
            event.type === "provider_thread.updated" &&
            event.providerThread.id === input.providerThread.id;
          const storedEvents = yield* providerEventIngestor.ingestNormalized({
            providerSessionId: input.providerSessionId,
            providerInstanceId: input.run.providerInstanceId,
            threadId: input.run.threadId,
            runId: input.run.id,
            nodeId: input.rootNode.id,
            event: deliveredEvent,
            ...(isRootProviderThreadUpdate
              ? rootTerminalAlreadySeen
                ? {
                    writeIfProviderThreadOwner: {
                      providerThreadId: input.providerThread.id,
                      runId: input.run.id,
                      activeAttemptId: input.attempt.id,
                      expectedLastRunOrdinal: input.run.ordinal,
                    },
                  }
                : {
                    writeIfRunCurrent: {
                      runId: input.run.id,
                      activeAttemptId: input.attempt.id,
                      expectedStatus: "running" as const,
                    },
                  }
              : {}),
          });
          if (isRootProviderThreadUpdate && rootTerminalAlreadySeen && storedEvents.length === 0) {
            yield* Ref.set(providerThreadOwnerLost, true);
          }
          return storedEvents.length;
        });
        // The timer only wakes ingestion. The flush runs as an ingestion step outside any provider
        // batch, so it stays ordered with routing and snapshots, and a write has committed when
        // it returns.
        const idleFlushTicks = yield* Queue.dropping<{
          readonly type: "idle_flush";
          readonly at: number;
        }>(1);
        let idleFlushWake: { readonly at: number; readonly fiber: Fiber.Fiber<void> } | undefined;
        const scheduleIdleFlush = Effect.suspend(() => {
          const at = assistantStreaming.nextIdleFlushAt();
          if (
            idleFlushClosed ||
            at === null ||
            (idleFlushWake !== undefined && idleFlushWake.at <= at)
          )
            return Effect.void;
          const previous = idleFlushWake?.fiber;
          return Effect.gen(function* () {
            if (previous !== undefined) yield* Fiber.interrupt(previous);
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            const fiber = yield* Effect.sleep(Duration.millis(Math.max(0, at - now))).pipe(
              Effect.andThen(Queue.offer(idleFlushTicks, { type: "idle_flush", at })),
              Effect.asVoid,
              Effect.forkIn(scope),
            );
            idleFlushWake = { at, fiber };
          });
        });
        const closeIdleFlush = Effect.suspend(() => {
          idleFlushClosed = true;
          const wake = idleFlushWake;
          idleFlushWake = undefined;
          return wake === undefined ? Effect.void : Fiber.interrupt(wake.fiber);
        });
        // Per-tick ingestion avoids adding a span for every idle wake.
        const flushIdleAssistantText = Effect.fnUntraced(function* (wokeAt: number) {
          // A tick means its timer slept until `wokeAt`, but the wall clock can still read up
          // to a millisecond earlier; trusting it would keep the finished wake and never re-arm.
          const now = Math.max(DateTime.toEpochMillis(yield* DateTime.now), wokeAt);
          // A wake due by now has fired; a later deadline needs a new one.
          if (idleFlushWake !== undefined && idleFlushWake.at <= now) idleFlushWake = undefined;
          if (idleFlushClosed) return;
          const rootSettled = yield* Ref.get(rootRunFinalized);
          for (const event of assistantStreaming.takeIdleFlushes(now)) {
            // Settling the root run closed its messages; only children may still stream.
            if (rootSettled && streamedThreadId(event) === input.run.threadId) continue;
            // The held text's child may have been handed to another run since it arrived.
            if (!routeProviderEvent(event, routeIdentity, yield* Ref.get(eventRouting))[0])
              continue;
            // A failed write fails ingestion like any provider write.
            yield* ingestDelivered(event, event);
            yield* trackChildLifecycle(event, true);
          }
          yield* scheduleIdleFlush;
        });
        const ingestEvent = Effect.fnUntraced(function* ({
          event,
          accepted,
        }: {
          event: ProviderAdapter.ProviderAdapterV2Event;
          accepted: boolean;
        }) {
          if (!accepted) return;
          if (
            event.type === "provider_turn.updated" &&
            event.providerTurn.runAttemptId === input.attempt.id &&
            event.providerTurn.providerThreadId === input.providerThread.id
          ) {
            yield* Ref.set(latestRootProviderTurn, event.providerTurn);
          }
          let storedEventCount = 0;
          const deliveredEvent = assistantStreaming.filter(
            event,
            DateTime.toEpochMillis(yield* DateTime.now),
          );
          const startedRootTurn =
            event.type === "provider_turn.updated" &&
            event.providerTurn.runAttemptId === input.attempt.id &&
            event.providerTurn.providerThreadId === input.providerThread.id &&
            !isTerminalProviderTurnStatus(event.providerTurn.status) &&
            !rootTurnOwnershipChecked
              ? event.providerTurn
              : undefined;
          const shouldStartProviderTurn = input.shouldStartProviderTurn;
          if (deliveredEvent && startedRootTurn !== undefined && shouldStartProviderTurn) {
            rootTurnOwnershipChecked = true;
            // Stop plans under this lock from stored turns. Storing the first turn and rechecking
            // the attempt under it means Stop either saw the turn or already settled the run. A read
            // that keeps failing fails ingestion, but only once the turn is stored: the next start
            // finds the turn by its row and waits for it to stop.
            const [stored, ownership] = yield* threadCommands.withLock(
              input.run.threadId,
              Effect.all([
                ingestDelivered(event, deliveredEvent),
                shouldStartProviderTurn().pipe(Effect.retry({ times: 2 }), Effect.exit),
              ]),
            );
            storedEventCount = stored;
            if (!(yield* ownership)) {
              yield* Ref.get(latestProviderThread).pipe(
                Effect.flatMap((providerThread) =>
                  input.session.interruptTurn({
                    providerThread,
                    providerTurnId: startedRootTurn.id,
                  }),
                ),
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.logWarning(
                      "orchestration V2 failed to interrupt a provider turn that started after Stop",
                      { runId: input.run.id, cause },
                    ),
                ),
                Effect.forkIn(scope),
              );
            }
          } else if (deliveredEvent) {
            storedEventCount = yield* ingestDelivered(event, deliveredEvent);
          } else if (
            event.type === "turn_item.updated" &&
            (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning") &&
            event.turnItem.streaming &&
            !reservedHeldTurnItemIds.has(event.turnItem.id)
          ) {
            yield* turnItemPositions.allocate({
              threadId: event.turnItem.threadId,
              turnItemId: event.turnItem.id,
              runId: event.turnItem.runId,
            });
            reservedHeldTurnItemIds.add(event.turnItem.id);
          }
          if (event.type === "provider_thread.updated") {
            if (event.providerThread.id === input.providerThread.id && storedEventCount > 0) {
              yield* Ref.set(latestProviderThread, event.providerThread);
              rootSnapshotPendingWork =
                event.pendingBackgroundWork === true ||
                (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0;
            } else if (event.providerThread.id !== input.providerThread.id) {
              if (event.pendingBackgroundWork === true) {
                childSnapshotPendingWork.add(event.providerThread.id);
              } else if (event.pendingBackgroundWork === false) {
                childSnapshotPendingWork.delete(event.providerThread.id);
              }
            }
          }
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.providerTurnId === (yield* Ref.get(eventRouting)).rootProviderTurnId
          ) {
            yield* Ref.update(latestTurnItemOrdinal, (current) =>
              Math.max(current, event.turnItem.ordinal),
            );
          }
          if (event.type === "turn.terminal") {
            yield* Ref.set(terminalEvent, event);
            yield* Ref.set(rootTerminalSeen, true);
            yield* finalizeRootRun(event);
          }
          if (event.type === "background_work.updated") {
            if (event.pending) {
              pendingBackgroundProviderTurns.add(event.providerTurnId);
            } else {
              pendingBackgroundProviderTurns.delete(event.providerTurnId);
            }
          }
          yield* trackChildLifecycle(event, deliveredEvent !== null);
          yield* scheduleIdleFlush;
        });
        // The subscription outlives root completion while the adapter still owns background work.
        const providerEventFiber = yield* eventSink
          .consumeProviderEvents(
            eventSubscription.events.pipe(
              Stream.merge(Stream.fromQueue(idleFlushTicks), { haltStrategy: "left" }),
            ),
            (event) =>
              event.type === "idle_flush"
                ? flushIdleAssistantText(event.at)
                : event.type === "output.flushed"
                  ? event.acknowledge
                  : Effect.gen(function* () {
                      yield* ingestEvent(yield* routeEvent(event));
                    }),
            shouldStopProviderEventIngestion,
            Ref.get(rootTerminalSeen).pipe(Effect.map((seen) => !seen)),
            {
              threadId: input.run.threadId,
              delegated: isDelegatedAppThread(input.appThread),
              ownsSnapshot: (threadId, runId) =>
                Ref.get(eventRouting).pipe(
                  Effect.map(
                    (state) =>
                      runId === input.run.id ||
                      (state.ownedThreadIds as ReadonlySet<string>).has(threadId),
                  ),
                ),
            },
          )
          .pipe(
            Effect.ensuring(closeIdleFlush),
            Effect.mapError((cause) => new RunExecutionIngestError({ runId: input.run.id, cause })),
            Effect.flatMap(() =>
              Effect.gen(function* () {
                const terminal = yield* Ref.get(terminalEvent);
                if (terminal === null) {
                  // A session release interrupts or fails the stream; a clean
                  // end without a terminal means the run would never settle.
                  return yield* new RunExecutionIngestError({
                    runId: input.run.id,
                    cause: new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver: input.providerThread.driver,
                      providerSessionId: input.providerSessionId,
                      raisedByT3: true,
                      cause: "Provider event stream ended without a root terminal.",
                    }),
                  });
                }
                yield* finalizeRootRun(terminal);
              }),
            ),
            // Server shutdown interrupts the subscription and leaves the run to
            // restart recovery; every other failure fails the run.
            Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), handleIngestionFailure),
            Effect.ensuring(closeEventSubscription),
            (consume) =>
              Effect.sync(() => {
                liveProviderWork.set(input.attempt.id, {
                  threadId: input.run.threadId,
                  terminalSeen: rootTerminalSeen,
                });
              }).pipe(
                Effect.andThen(consume),
                Effect.ensuring(
                  Effect.sync(() => {
                    liveProviderWork.delete(input.attempt.id);
                  }),
                ),
              ),
            Effect.forkIn(scope),
          );

        let startPhase: "before_start" | "starting" | "handed_off" = "before_start";
        const interruptProviderEventConsumer = Fiber.interrupt(providerEventFiber).pipe(
          Effect.ensuring(closeEventSubscription),
        );

        // A provider turn is a sign that the session is still alive. Keep
        // its already-issued MCP credential valid even when the agent goes
        // a long time between browser-tool calls.
        const touchMcpCredential = (mcpSessions?.touch(input.run.threadId) ?? Effect.void).pipe(
          Effect.ignoreCause({
            log: true,
            message: "Failed to refresh MCP credential liveness.",
          }),
        );
        yield* Effect.gen(function* () {
          yield* touchMcpCredential;
          const providerThread = yield* loadProviderThread;
          // A snapshot this run already ingested is newer than the reloaded roster.
          yield* Ref.update(latestProviderThread, (latest) =>
            latest === input.providerThread ? providerThread : latest,
          );
          const turnInput = {
            appThread: input.appThread,
            threadId: input.run.threadId,
            runId: input.run.id,
            runOrdinal: input.run.ordinal,
            providerTurnOrdinal: input.providerTurnOrdinal,
            ...(input.nativeThreadHasTurns === undefined
              ? {}
              : { nativeThreadHasTurns: input.nativeThreadHasTurns }),
            ...(input.run.restartContinuationOfRunId === undefined
              ? {}
              : {
                  restartContinuationOfRunId: input.run.restartContinuationOfRunId,
                }),
            attemptId: input.attemptId,
            rootNodeId: input.rootNode.id,
            providerThread,
            message: input.message,
            modelSelection: input.modelSelection,
            runtimePolicy: input.runtimePolicy,
          };
          // Check after the roster read: ingestion or a Stop can settle the run while
          // it awaits. A failed ownership read fails the start below.
          const shouldStart =
            input.shouldStartProviderTurn === undefined
              ? Exit.succeed(true)
              : yield* Effect.exit(input.shouldStartProviderTurn());
          if (Exit.isSuccess(shouldStart) && !shouldStart.value) {
            yield* interruptProviderEventConsumer;
            return;
          }

          const compact =
            input.message.attachments.length === 0 &&
            input.message.text.trim().toLowerCase() === "/compact";
          const { message: _message, ...resumeInput } = turnInput;
          const startTurn = Effect.suspend(() => {
            startPhase = "starting";
            return input.resume === true
              ? (input.session.resumeTurn?.({
                  ...resumeInput,
                  messageId: input.message.messageId,
                }) ??
                  Effect.fail(
                    new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: input.session.driver,
                      threadId: input.run.threadId,
                      providerThreadId: input.providerThread.id,
                      runId: input.run.id,
                      cause: new ProviderAdapter.ProviderResumeUnsupportedError({
                        driver: input.session.driver,
                        providerThreadId: input.providerThread.id,
                      }),
                    }),
                  ))
              : compact
                ? (input.session.compactThread?.({
                    ...turnInput,
                    ...(input.run.maintenanceExpiresAt === undefined
                      ? {}
                      : { maintenanceExpiresAt: input.run.maintenanceExpiresAt }),
                  }) ??
                  Effect.fail(
                    new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: input.session.driver,
                      threadId: input.run.threadId,
                      providerThreadId: input.providerThread.id,
                      runId: input.run.id,
                      cause: new ProviderAdapter.ProviderCompactionUnsupportedError({
                        driver: input.session.driver,
                        providerThreadId: input.providerThread.id,
                      }),
                    }),
                  ))
                : input.session.startTurn(turnInput);
          });
          yield* Effect.andThen(shouldStart, startTurn).pipe(
            // Wait for acceptance so abandoned startup cannot leave a refresher
            // on the already-detached ingestion fiber.
            Effect.tap(() =>
              Effect.sync(() => {
                startPhase = "handed_off";
              }).pipe(
                Effect.andThen(
                  Fiber.await(providerEventFiber).pipe(
                    Effect.raceFirst(
                      touchMcpCredential.pipe(Effect.delay("1 hour"), Effect.forever),
                    ),
                    Effect.forkIn(scope),
                  ),
                ),
              ),
            ),
            Effect.catchCause((cause) =>
              Effect.logError("orchestration V2 provider turn start failed", {
                runId: input.run.id,
                cause,
              }).pipe(
                Effect.andThen(interruptProviderEventConsumer),
                Effect.andThen(Ref.get(latestProviderThread)),
                Effect.flatMap((providerThread) =>
                  Ref.get(latestTurnItemOrdinal).pipe(
                    Effect.flatMap((latestItemOrdinal) =>
                      Ref.get(openRunOwnedSubagents).pipe(
                        Effect.flatMap((openSubagents) =>
                          persistRunFailure({
                            run: input.run,
                            rootNode: input.rootNode,
                            checkpointScope: input.checkpointScope,
                            providerThread,
                            attempt: input.attempt,
                            writeIfRunCurrent: {
                              activeAttemptId: input.attempt.id,
                              expectedStatus: "running",
                            },
                            openRunOwnedSubagents: openSubagents,
                            terminal: makeFailedTerminalEvent(
                              makeProviderFailure({
                                cause: Cause.squash(cause),
                                class: Exit.isFailure(shouldStart) ? "unknown" : "provider_error",
                              }),
                              latestItemOrdinal + 1,
                            ),
                            failureItemPersisted: false,
                            refreshAfterTurn,
                          }),
                        ),
                      ),
                    ),
                  ),
                ),
                Effect.mapError(
                  (writeCause) =>
                    new RunExecutionStartError({
                      commandId: input.commandId,
                      runId: input.run.id,
                      cause: { start: cause, write: writeCause },
                    }),
                ),
              ),
            ),
          );
        }).pipe(
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit) || startPhase === "handed_off") return Effect.void;
            if (!Cause.hasInterruptsOnly(exit.cause) || startPhase === "before_start") {
              return interruptProviderEventConsumer;
            }
            // Keep the consumer alive for a bounded grace period when Stop interrupts an
            // in-flight startTurn so a late-starting turn can still be caught and interrupted.
            return Effect.interruptible(
              Fiber.await(providerEventFiber).pipe(
                Effect.raceFirst(
                  Effect.sleep(Duration.millis(INTERRUPTED_START_CONSUMER_GRACE_MS)).pipe(
                    Effect.andThen(interruptProviderEventConsumer),
                  ),
                ),
                Effect.asVoid,
              ),
            ).pipe(Effect.ensuring(closeEventSubscription), Effect.forkIn(scope), Effect.asVoid);
          }),
        );
      }),
    } satisfies RunExecutionServiceV2Shape);
  }),
);
