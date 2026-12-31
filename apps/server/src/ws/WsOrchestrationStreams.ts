import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Stream from "effect/Stream";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadWatchStore from "../orchestration-v2/ThreadWatchStore.ts";
import * as SubagentActivityHub from "../orchestration-v2/SubagentActivityHub.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SqlClient from "effect/sql/SqlClient";
import {
  decodeDelegatedTaskLifecycle,
  isDelegatedTaskLifecyclePaused,
  observeDelegatedTaskLifecycle,
} from "@hobotnica/shared/delegatedTaskLifecycle";
import { rpcInitialItems } from "../rpcInitialItems.ts";
import {
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2GetThreadProjectionError,
  SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
  SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
  SUBAGENT_LATEST_SNIPPET_MAX_CHARS,
  SUBAGENT_SUMMARY_PREVIEW_MAX_CHARS,
  type OrchestrationProjectShell,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentSummary,
  type OrchestrationV2SubscribeShellInput,
  type OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type SubagentActivityPhase,
  type SubagentTelemetryEntry,
  type ApplicationStoredEvent,
} from "@hobotnica/contracts";
import { PersistenceDecodeError } from "../persistence/Errors.ts";
import { extractEffortFromModelSelection } from "../orchestration-v2/subagentDiagnostics.ts";
import {
  bufferShellLiveStream,
  coalesceShellApplicationEvents,
  composeShellStreamWithEnrichment,
  dedupeShellEnrichment,
  shellStreamItemFromEnrichmentRefresh,
  shellStreamItemFromThreadShell,
  shellStreamItemsFromInitialSnapshot,
  shellWatchRefreshes,
  loadSubscriberShellSnapshot,
  canResumeShellFrom,
  resumeIdentityRoots,
  shellStreamItemsFromResumeSnapshot,
  shouldPublishShellApplicationEvent,
  skipUnchangedThreadShells,
  toShellApplicationEvent,
  type ShellApplicationEvent,
} from "../orchestration-v2/ShellStream.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "../orchestration-v2/ProjectionStore.ts";
import {
  coalesceLiveUpdatedEvents,
  coalesceThreadLiveStream,
} from "../orchestration-v2/ThreadLiveEventCoalescer.ts";
import {
  buildBoundedThreadStreamSnapshot,
  decideThreadResume,
  isThreadReplayRawPayloadSafe,
  threadReplayEncodedBytes,
  THREAD_RESUME_MAX_REPLAY_EVENTS,
} from "../orchestration-v2/ThreadStream.ts";
import {
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "../orchestration-v2/threadHistoryPaging.ts";
import {
  makeLiveBodyDeduper,
  isClientThreadEvent,
  projectDomainEventForWire,
  projectThreadProjectionForWire,
  threadStreamEventItem,
} from "../orchestration-v2/WireProjection.ts";
import { dedupeSnapshotBodies } from "@hobotnica/shared/orchestrationV2DedupedBodies";

function truncateSummaryText(text: string | null | undefined, maxChars: number): string | null {
  if (text == null) return null;
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length === 0) return null;
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

function phaseFromSubagentStatus(
  status: OrchestrationV2Subagent["status"],
  origin?: OrchestrationV2Subagent["origin"],
): SubagentActivityPhase {
  switch (status) {
    case "idle":
      return origin === "provider_native" ? "completed" : "starting";
    case "pending":
      return "starting";
    case "running":
    case "waiting":
      return "thinking";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
    case "interrupted":
      return "interrupted";
  }
}

export function summarizeSubagentWithOverlay(
  subagent: ProjectionStore.ThreadSubagentPageRow,
  overlay: SubagentTelemetryEntry | undefined,
): OrchestrationV2SubagentSummary {
  const lifecycle = decodeDelegatedTaskLifecycle(subagent);
  const updatedAtMs = DateTime.toEpochMillis(subagent.updatedAt);
  const observation =
    subagent.origin === "app_owned"
      ? observeDelegatedTaskLifecycle(lifecycle, updatedAtMs)
      : undefined;
  const raw = lifecycle._tag === "Unrecognized" ? lifecycle.raw : undefined;
  const isPaused = isDelegatedTaskLifecyclePaused(lifecycle) || raw?.workState === "paused";
  const pause =
    lifecycle._tag === "Paused"
      ? lifecycle.pause
      : lifecycle._tag === "Cancelling"
        ? lifecycle.lastPause
        : raw?.pause;
  const cancellationReason =
    lifecycle._tag === "StoppingForTimeout"
      ? "execution_timeout"
      : lifecycle._tag === "Settled"
        ? lifecycle.cancellationReason
        : raw?.cancellationReason;
  const promptPreview =
    truncateSummaryText(subagent.prompt, SUBAGENT_SUMMARY_PREVIEW_MAX_CHARS) ?? "";
  const resultPreview = truncateSummaryText(
    isPaused ? (pause?.partialSummary ?? null) : subagent.result,
    SUBAGENT_SUMMARY_PREVIEW_MAX_CHARS,
  );
  const effort =
    overlay?.effort ??
    extractEffortFromModelSelection(subagent.modelSelection) ??
    subagent.effort ??
    null;
  const toolCallCount =
    overlay?.toolCallCount === undefined && subagent.toolCallCount === undefined
      ? undefined
      : Math.max(overlay?.toolCallCount ?? 0, subagent.toolCallCount ?? 0);
  const failureSummary =
    overlay?.failureSummary ??
    (subagent.status === "failed"
      ? (subagent.failureSummary ??
        truncateSummaryText(
          subagent.result ?? subagent.progress,
          SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
        ))
      : null);
  const failureClass =
    overlay?.failureClass ??
    (subagent.status === "failed" ? (subagent.failureClass ?? null) : null);
  const planProgress = overlay?.planProgress ?? subagent.planProgress ?? null;
  const tokenUsage = overlay?.tokenUsage ?? subagent.tokenUsage ?? null;
  const phase = isPaused
    ? "interrupted"
    : (overlay?.phase ?? phaseFromSubagentStatus(subagent.status, subagent.origin));
  const awaitingAdmission =
    !isPaused &&
    subagent.completedAt === null &&
    phase === "starting" &&
    overlay?.awaitingAdmission === true;
  return {
    key:
      overlay?.key ??
      subagent.childThreadId ??
      SubagentActivityHub.nativeSubagentEntryKey(subagent.threadId, subagent.id),
    subagentId: subagent.id,
    threadId: subagent.threadId,
    runId: subagent.runId,
    origin: subagent.origin,
    driver: subagent.driver,
    providerInstanceId: subagent.providerInstanceId,
    childThreadId: overlay?.childThreadId ?? subagent.childThreadId,
    waveId:
      subagent.seatIndex === undefined ? (overlay?.waveId ?? subagent.waveId) : subagent.waveId,
    ...(subagent.rosterName === undefined ? {} : { rosterName: subagent.rosterName }),
    ...(subagent.seatIndex === undefined ? {} : { seatIndex: subagent.seatIndex }),
    role: overlay?.role ?? subagent.title ?? null,
    title: overlay?.title ?? subagent.title,
    model:
      overlay?.model ??
      subagent.executedModel ??
      subagent.model ??
      subagent.modelSelection?.model ??
      null,
    effort,
    status: subagent.status,
    phase,
    ...(awaitingAdmission ? { awaitingAdmission: true as const } : {}),
    ...(observation === undefined ? {} : { lifecycle: observation }),
    ...(isPaused && pause != null ? { workState: "paused" as const, pause } : {}),
    ...(cancellationReason == null ? {} : { cancellationReason }),
    ...(subagent.executionTimeoutMs === undefined
      ? {}
      : { executionTimeoutMs: subagent.executionTimeoutMs }),
    promptPreview,
    resultPreview,
    activeToolName: isPaused ? null : (overlay?.activeToolName ?? null),
    currentActivityLabel:
      overlay?.currentActivityLabel ??
      truncateSummaryText(subagent.progress ?? subagent.title, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS),
    latestSnippet:
      overlay?.latestSnippet ??
      truncateSummaryText(subagent.result ?? subagent.progress, SUBAGENT_LATEST_SNIPPET_MAX_CHARS),
    ...(toolCallCount === undefined ? {} : { toolCallCount }),
    failureSummary,
    failureClass,
    planProgress,
    tokenUsage,
    pendingActionCount:
      overlay?.pendingActions.filter((action) => action.audience !== "parent").length ?? 0,
    startedAtMs:
      overlay?.startedAtMs ??
      (subagent.startedAt === null ? null : DateTime.toEpochMillis(subagent.startedAt)),
    updatedAtMs: Math.max(updatedAtMs, overlay?.updatedAtMs ?? 0),
    completedAtMs:
      observation === undefined && overlay?.completedAtMs != null
        ? overlay.completedAtMs
        : subagent.completedAt === null
          ? null
          : DateTime.toEpochMillis(subagent.completedAt),
  };
}

function shouldUseBoundedThreadSnapshot(input: {
  readonly acceptBoundedSnapshot?: boolean;
  readonly acceptDeferredWork?: boolean;
}): boolean {
  return input.acceptBoundedSnapshot === true;
}

const enrichProjectShells = Effect.fn("ws.orchestrationV2.enrichProjectShells")(
  (projects: ReadonlyArray<OrchestrationProjectShell>) =>
    Effect.flatMap(ProjectEnrichmentService.ProjectEnrichmentService, (projectEnrichment) =>
      Effect.forEach(
        projects,
        (project) =>
          projectEnrichment.getAvailable(project.workspaceRoot).pipe(
            Effect.map((enrichment) => ({
              project: {
                ...project,
                repositoryIdentity: enrichment.repositoryIdentity,
                ...(enrichment.fileDefaultInteractionMode === undefined
                  ? {}
                  : { fileDefaultInteractionMode: enrichment.fileDefaultInteractionMode }),
                ...(enrichment.fileDefaultThreadEnvMode === undefined
                  ? {}
                  : { fileDefaultThreadEnvMode: enrichment.fileDefaultThreadEnvMode }),
                ...(enrichment.voiceDictionary === undefined
                  ? {}
                  : { voiceDictionary: enrichment.voiceDictionary }),
                ...(enrichment.repoTeamRosters === undefined
                  ? {}
                  : { repoTeamRosters: enrichment.repoTeamRosters }),
              },
              repositoryIdentityResolved: enrichment.repositoryIdentityResolved,
            })),
          ),
        { concurrency: 16 },
      ).pipe(
        Effect.map((enriched) => ({
          projects: enriched.map((entry) => entry.project),
          resolvedRepositoryIdentityRoots: enriched
            .filter((entry) => entry.repositoryIdentityResolved)
            .map((entry) => entry.project.workspaceRoot),
        })),
      ),
    ),
);

const isPersistenceDecodeError = Schema.is(PersistenceDecodeError);
const isPrunedBoundaryCrossed = Schema.is(EventStore.PrunedBoundaryCrossed);
const isProjectionStoreThreadNotFoundError = Schema.is(
  ProjectionStore.ProjectionStoreThreadNotFoundError,
);

function findErrorCause<A>(error: unknown, matches: (value: unknown) => value is A): A | undefined {
  for (let depth = 0; depth < 16; depth += 1) {
    if (matches(error)) return error;
    if (!Predicate.hasProperty(error, "cause")) break;
    error = error.cause;
  }
  return undefined;
}

/** Why stored events cannot continue a client's stream, when a fresh snapshot can. */
const catchUpGap = (cause: unknown) =>
  findErrorCause(cause, isPersistenceDecodeError) ?? findErrorCause(cause, isPrunedBoundaryCrossed);

export const displayShellOptions = { isolateUnreadable: true } as const;

export const subscribeOrchestrationV2Thread = Effect.fn("ws.orchestrationV2.subscribeThread")(
  function* (input: OrchestrationV2SubscribeThreadInput) {
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const dedupeBodies = input.acceptDedupedBodies === true;
    // Replay, snapshot, and live tail share one deduper: it must see every delivered record.
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;

    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
    });

    // Passing the thread id selects its live route in the event sink.
    const threadEventsFrom = (afterSequence: number) =>
      threadManagement
        .streamStoredEventsFrom({
          threadId: input.threadId,
          afterSequence,
        })
        .pipe(
          Stream.provideService(EventStore.FailOnPrunedCatchUp, true),
          Stream.filter(isClientThreadEvent),
          Stream.map(threadStreamEventItem),
          coalesceThreadLiveStream,
        );

    const loadReplayThrough = (afterSequence: number, throughSequence: number) =>
      applicationEvents
        .readAgentEvents({
          threadId: input.threadId,
          afterSequence,
          throughSequence,
          limit: THREAD_RESUME_MAX_REPLAY_EVENTS + 1,
          // Downgrades can leave unknown rows; skip them and resume live from highWater so later events survive.
          skipUnknownEventTypes: true,
        })
        .pipe(
          Stream.filter(isClientThreadEvent),
          Stream.map((stored) => ({
            kind: "event" as const,
            sequence: stored.sequence,
            event: projectDomainEventForWire(stored.event),
          })),
          Stream.runCollect,
          Effect.map((items) => Array.from(items)),
          Effect.catchTags({
            PersistenceDecodeError: (cause) =>
              Effect.logWarning("Replacing unreadable thread replay with a snapshot", {
                threadId: input.threadId,
                afterSequence,
                throughSequence,
                error: cause.message,
              }).pipe(Effect.as(null)),
          }),
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed while replaying orchestration V2 thread ${input.threadId}`,
                cause,
              }),
          ),
        );

    const completionMarker =
      input.requestCompletionMarker === true
        ? Stream.make({ kind: "synchronized" as const })
        : Stream.empty;

    const snapshotThenLive = Effect.fn("ws.orchestrationV2.threadSnapshotThenLive")(
      function* (): Effect.fn.Return<
        Stream.Stream<OrchestrationV2ThreadStreamItem, OrchestrationV2GetThreadProjectionError>,
        OrchestrationV2GetThreadProjectionError
      > {
        const useBoundedSnapshot = shouldUseBoundedThreadSnapshot(input);
        const snapshot = yield* (
          useBoundedSnapshot
            ? threadManagement.getThreadSnapshotWindow(input.threadId, {
                rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
                deferWork: input.acceptDeferredWork === true,
                userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
              })
            : threadManagement.getThreadSnapshot(input.threadId)
        ).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed to load orchestration V2 thread ${input.threadId}`,
                ...(findErrorCause(cause, isProjectionStoreThreadNotFoundError) === undefined
                  ? {}
                  : { reason: "not_found" as const }),
                cause,
              }),
          ),
        );
        const { snapshotSequence } = snapshot;
        const snapshotItem = useBoundedSnapshot
          ? buildBoundedThreadStreamSnapshot({
              ...snapshot,
              compactTurnItems: input.acceptCompactTurnItems === true,
              dedupeBodies,
              compactIds: input.acceptCompactIds === true,
            })
          : (() => {
              const projection = projectThreadProjectionForWire(snapshot.projection);
              return {
                kind: "snapshot" as const,
                snapshotSequence,
                projection: dedupeBodies ? dedupeSnapshotBodies(projection) : projection,
              };
            })();
        return rpcInitialItems([snapshotItem]).pipe(
          Stream.concat(completionMarker),
          Stream.concat(
            liveWithSnapshotRecovery(snapshotSequence, runLedgerItem(snapshot.projection)),
          ),
        );
      },
    );

    const runLedgerItem = ({
      runLedger,
      waveRunLedgers,
    }: Pick<Partial<OrchestrationV2ThreadProjection>, "runLedger" | "waveRunLedgers">) =>
      runLedger === undefined || waveRunLedgers === undefined
        ? undefined
        : { kind: "run-ledger" as const, runLedger, waveRunLedgers };

    // `held` is the ledger the snapshot delivered; a resumed client's is unknown, so it gets one.
    const ledgerUpdates = (held: ReturnType<typeof runLedgerItem>) =>
      input.acceptRunLedgerUpdates === true
        ? threadManagement.streamRunLedgerChanges(input.threadId).pipe(
            Stream.mapEffect(() =>
              threadManagement
                .getThreadRecords(input.threadId, ["runLedger", "waveRunLedgers"])
                .pipe(
                  Effect.map(runLedgerItem),
                  Effect.catch((cause) =>
                    Effect.logWarning("Unable to refresh thread run ledger", {
                      threadId: input.threadId,
                      cause,
                    }).pipe(Effect.as(undefined)),
                  ),
                ),
            ),
            Stream.filter((item) => item !== undefined),
            (updates) => (held === undefined ? updates : Stream.concat(Stream.make(held), updates)),
            Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
            Stream.drop(held === undefined ? 0 : 1),
          )
        : Stream.empty;

    const liveWithSnapshotRecovery = (
      afterSequence: number,
      heldLedger?: ReturnType<typeof runLedgerItem>,
    ) =>
      threadEventsFrom(afterSequence).pipe(
        (live) =>
          input.acceptRunLedgerUpdates === true
            ? Stream.merge(live, ledgerUpdates(heldLedger))
            : live,
        Stream.catch((cause) => {
          const gap = catchUpGap(cause);
          if (gap === undefined) {
            return Stream.fail(
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed while streaming orchestration V2 thread ${input.threadId}`,
                cause,
              }),
            );
          }
          return Stream.unwrap(
            Effect.logWarning("Replacing incomplete thread catch-up with a snapshot", {
              threadId: input.threadId,
              afterSequence,
              error: gap.message,
            }).pipe(Effect.andThen(snapshotThenLive())),
          );
        }),
      );

    const stream = yield* Effect.gen(function* () {
      // The live tail reads stored events from the cursor the replay ends at, so nothing published in between is lost.
      if (input.afterSequence !== undefined) {
        const highWater = yield* applicationEvents.latestAgentSequence(input.threadId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed to prepare orchestration V2 thread ${input.threadId} replay`,
                cause,
              }),
          ),
        );
        // An idle thread's cursor sits at its own high-water: nothing was missed, so skip replay reads.
        if (input.afterSequence === highWater) {
          return Stream.concat(completionMarker, liveWithSnapshotRecovery(highWater));
        }
        if (input.afterSequence > highWater) {
          return yield* snapshotThenLive();
        }
        const prunedThrough = yield* applicationEvents.prunedThroughSequence.pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed to prepare orchestration V2 thread ${input.threadId} replay`,
                cause,
              }),
          ),
        );
        if (input.afterSequence < prunedThrough) {
          return yield* snapshotThenLive();
        }
        const stats = yield* applicationEvents
          .getAgentReplayStats({
            threadId: input.threadId,
            afterSequence: input.afterSequence,
            throughSequence: highWater,
            maxEvents: THREAD_RESUME_MAX_REPLAY_EVENTS,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadProjectionError({
                  threadId: input.threadId,
                  message: `Failed to measure orchestration V2 thread ${input.threadId} replay`,
                  cause,
                }),
            ),
          );
        // Bound stored and projected payload bytes separately; neither bounds process memory.
        if (
          stats.eventCount > THREAD_RESUME_MAX_REPLAY_EVENTS ||
          !isThreadReplayRawPayloadSafe(stats.rawPayloadBytes)
        ) {
          return yield* snapshotThenLive();
        }
        if (stats.hasCreateEvent) {
          const shell = yield* threadManagement.getThreadShell(input.threadId).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadProjectionError({
                  threadId: input.threadId,
                  message: `Failed to locate recreated orchestration V2 thread ${input.threadId}`,
                  cause,
                }),
            ),
          );
          // Retained creation events may describe deleted threads; replace replay only if a snapshot exists.
          if (shell !== null) return yield* snapshotThenLive();
        }
        const replayed = yield* loadReplayThrough(input.afterSequence, highWater);
        if (replayed === null) return yield* snapshotThenLive();
        // Pruning publishes its boundary before deleting, so a pass during the read shows up here.
        if (
          input.afterSequence < highWater &&
          input.afterSequence <
            (yield* applicationEvents.prunedThroughSequence.pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationV2GetThreadProjectionError({
                    threadId: input.threadId,
                    message: `Failed to prepare orchestration V2 thread ${input.threadId} replay`,
                    cause,
                  }),
              ),
            ))
        ) {
          return yield* snapshotThenLive();
        }
        // A deleted thread reads as gone: its replay starts at the deletion.
        const deletion = replayed.findLastIndex((item) => item.event.type === "thread.deleted");
        const replay = coalesceLiveUpdatedEvents(
          deletion === -1 ? replayed : replayed.slice(deletion),
        );
        const plan = decideThreadResume({
          afterSequence: input.afterSequence,
          highWater,
          replayEventCount: replay.length,
          replayEncodedBytes: threadReplayEncodedBytes(replay),
        });
        if (plan.mode === "snapshot") {
          return yield* snapshotThenLive();
        }
        return rpcInitialItems(replay).pipe(
          Stream.concat(completionMarker),
          Stream.concat(liveWithSnapshotRecovery(highWater)),
        );
      }

      return yield* snapshotThenLive();
    });
    return dedupeBodies ? Stream.suspend(() => Stream.map(stream, makeLiveBodyDeduper())) : stream;
  },
);

export const subscribeOrchestrationV2Shell = Effect.fn("ws.orchestrationV2.subscribeShell")(
  function* (input: OrchestrationV2SubscribeShellInput) {
    const sql = yield* SqlClient.SqlClient;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectService = yield* ProjectService.ProjectService;
    const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
    let subagentThreadIds = new Set<string>();
    const filterSubagentTranscript = (stored: ApplicationStoredEvent) =>
      shouldPublishShellApplicationEvent(stored, subagentThreadIds);

    const enrichmentChanges = yield* projectEnrichment.subscribeChanges;
    const watches = Option.getOrUndefined(
      yield* Effect.serviceOption(ThreadWatchStore.ThreadWatchStore),
    );
    // Acquire before the snapshot. A lazy subscription would miss changes until the first live pull.
    const watchBatches =
      watches === undefined
        ? undefined
        : Stream.fromSubscription(yield* watches.subscribeChanges).pipe(
            Stream.groupedWithin(64, Duration.millis(25)),
            Stream.map(shellWatchRefreshes),
          );
    const loadProjectMetadataSnapshot = Effect.fn("ws.orchestrationV2.loadProjectMetadataSnapshot")(
      function* (snapshotSequence: number) {
        const enriched = yield* enrichProjectShells(yield* projects.listShells());
        return {
          snapshot: {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence,
            projects: enriched.projects,
            threads: [],
            archivedThreads: [],
          } as OrchestrationV2ShellSnapshot,
          resolvedRepositoryIdentityRoots: enriched.resolvedRepositoryIdentityRoots,
        };
      },
    );
    const loadSnapshot = Effect.fn("ws.orchestrationV2.loadShellSnapshot")(function* () {
      const forSubscriber = yield* loadSubscriberShellSnapshot({
        sql,
        listShellIndex: threadManagement.listActiveShellIndex(),
        readThreads: (threadIds) =>
          threadManagement.readShellSnapshot({
            ...displayShellOptions,
            location: "active",
            ...(threadIds === undefined ? {} : { threadIds }),
          }),
        listProjects: projects.listShells(),
        latestSequence: applicationEvents.latestApplicationSequence,
        options: {
          omitIdleSubagents: input.omitIdleSubagents === true,
          omitOlderSettled: input.omitOlderSettled === true,
        },
      });
      subagentThreadIds = forSubscriber.subagentThreadIds;
      const enriched = yield* enrichProjectShells(forSubscriber.snapshot.projects);
      return {
        snapshot: {
          ...forSubscriber.snapshot,
          projects: enriched.projects,
        } as OrchestrationV2ShellSnapshot,
        resolvedRepositoryIdentityRoots: enriched.resolvedRepositoryIdentityRoots,
      };
    });
    const projectItem = Effect.fn("ws.orchestrationV2.projectShellItem")(function* (
      stored: Extract<ShellApplicationEvent, { readonly aggregateKind: "project" }>,
    ) {
      if (stored.type === "project.deleted") {
        return {
          kind: "project.removed" as const,
          sequence: stored.sequence,
          projectId: stored.aggregateId,
        };
      }
      const project = yield* projectService.getShell(stored.aggregateId);
      return Option.match(project, {
        onNone: () => ({
          kind: "project.removed" as const,
          sequence: stored.sequence,
          projectId: stored.aggregateId,
        }),
        onSome: (value) => ({
          kind: "project.updated" as const,
          sequence: stored.sequence,
          project: value,
        }),
      });
    });

    const projectShellItems = Effect.fn("ws.orchestrationV2.projectShellItems")(function* (
      events: ReadonlyArray<ShellApplicationEvent>,
    ) {
      const coalesced = coalesceShellApplicationEvents(events);
      const threadIds = coalesced.flatMap((stored) =>
        "aggregateKind" in stored ? [] : [stored.event.threadId],
      );
      // A failed batch can't name its thread, so the scalar reads below report which one is bad.
      const batch =
        threadIds.length > 1
          ? yield* threadManagement
              .getShellSnapshot({ ...displayShellOptions, threadIds })
              .pipe(Effect.orElseSucceed(() => null))
          : null;
      const batchedShells =
        batch === null
          ? null
          : new Map(
              [...batch.threads, ...batch.archivedThreads].map(
                (shell) => [shell.id, shell] as const,
              ),
            );
      return yield* Effect.forEach(
        coalesced,
        (stored) =>
          Effect.gen(function* () {
            if ("aggregateKind" in stored) {
              return yield* projectItem(stored);
            }
            const threadId = stored.event.threadId;
            const shell =
              batchedShells === null
                ? yield* threadManagement.getThreadShell(threadId)
                : (batchedShells.get(threadId) ?? null);
            return shellStreamItemFromThreadShell({ stored, shell });
          }),
        { concurrency: 8 },
      );
    });

    const toShellStream = <E, R>(
      batches: Stream.Stream<ReadonlyArray<ShellApplicationEvent>, E, R>,
    ) =>
      batches.pipe(
        Stream.mapEffect(projectShellItems),
        Stream.flatMap(Stream.fromIterable),
        skipUnchangedThreadShells,
      );

    const readLive = (afterSequence: number) => {
      const eventBatches = applicationEvents
        .streamProjectedApplicationEvents({
          afterSequence,
          project: toShellApplicationEvent,
          filter: filterSubagentTranscript,
          failOnPruned: true,
        })
        .pipe(Stream.groupedWithin(512, Duration.millis(50)));
      // Merge before reading shells so a slower event read cannot overwrite a newer watch refresh.
      return bufferShellLiveStream(
        toShellStream(
          watchBatches === undefined ? eventBatches : Stream.merge(eventBatches, watchBatches),
        ),
      );
    };

    const enrichmentRefreshes = Stream.fromSubscription(enrichmentChanges).pipe(
      Stream.filter((change) => change.repositoryIdentityResolved),
      Stream.groupedWithin(64, Duration.millis(25)),
      Stream.mapEffect((changes) =>
        Effect.gen(function* () {
          const roots = new Set(Array.from(changes, (change) => change.workspaceRoot));
          const snapshotSequence = yield* applicationEvents.latestApplicationSequence;
          const changedProjects = (yield* enrichProjectShells(
            (yield* projects.listShells()).filter((project) => roots.has(project.workspaceRoot)),
          )).projects;
          return shellStreamItemFromEnrichmentRefresh({
            snapshot: {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence,
              projects: changedProjects,
              threads: [],
              archivedThreads: [],
            } as OrchestrationV2ShellSnapshot,
            changes: Array.from(changes),
          });
        }),
      ),
    );

    // Subscribe before loading for racing enrichments; initial refresh covers pre-subscription completions and cold HTTP snapshots.
    const completionMarker = (throughSequence?: number) =>
      input.requestCompletionMarker === true
        ? Stream.make({
            kind: "synchronized" as const,
            ...(throughSequence === undefined ? {} : { throughSequence }),
          })
        : Stream.empty;
    const initialSnapshotItems = (loaded: {
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
    }) =>
      rpcInitialItems(
        shellStreamItemsFromInitialSnapshot({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
        }),
      );
    const initialEnrichmentItems = (loaded: {
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
    }) =>
      rpcInitialItems(
        shellStreamItemsFromResumeSnapshot({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
        }),
      );
    const snapshotRequired = Stream.make({ kind: "snapshot-required" as const });
    const liveFrom = (
      afterSequence: number,
    ): Stream.Stream<
      OrchestrationV2ShellStreamItem,
      Stream.Error<ReturnType<typeof readLive>> | Effect.Error<ReturnType<typeof loadSnapshot>>,
      | Stream.Services<ReturnType<typeof readLive>>
      | Effect.Services<ReturnType<typeof loadSnapshot>>
    > =>
      readLive(afterSequence).pipe(
        Stream.catch((cause) => {
          const gap = catchUpGap(cause);
          if (gap === undefined) return Stream.fail(cause);
          return Stream.unwrap(
            Effect.logWarning("Replacing incomplete shell catch-up with a snapshot", {
              afterSequence,
              error: gap.message,
            }).pipe(
              Effect.andThen(
                input.httpSnapshotFallback === true
                  ? Effect.succeed(snapshotRequired)
                  : loadSnapshot().pipe(
                      Effect.map((loaded) =>
                        Stream.concat(initialSnapshotItems(loaded), snapshotTail(loaded)),
                      ),
                    ),
              ),
            ),
          );
        }),
      );
    const snapshotTail = (loaded: Effect.Success<ReturnType<typeof loadSnapshot>>) =>
      Stream.concat(completionMarker(), liveFrom(loaded.snapshot.snapshotSequence));
    // Drain initial frames before merging enrichment with live events so marked refreshes cannot precede the initial frame.
    const snapshotThenLive = Effect.fn("ws.orchestrationV2.shellSnapshotThenLive")(function* () {
      const loaded = yield* loadSnapshot();
      return composeShellStreamWithEnrichment({
        initial: initialSnapshotItems(loaded),
        tail: snapshotTail(loaded),
        enrichment: enrichmentRefreshes,
      });
    });
    const fromSnapshot =
      input.httpSnapshotFallback === true ? Effect.succeed(snapshotRequired) : snapshotThenLive();

    const stream = yield* Effect.gen(function* () {
      if (input.afterSequence === undefined) {
        return yield* snapshotThenLive();
      }

      const highWater = yield* applicationEvents.latestApplicationSequence;
      if (!(yield* canResumeShellFrom(applicationEvents, input.afterSequence, highWater))) {
        return yield* fromSnapshot;
      }

      subagentThreadIds = new Set(yield* threadManagement.listActiveSubagentThreadIds());

      const loaded = yield* loadProjectMetadataSnapshot(highWater);
      // Read before replying: the range is budgeted above, and a prune pass during the read
      // publishes its boundary first, so the recheck below catches deleted rows.
      const replayed = yield* applicationEvents
        .readApplicationEvents({
          afterSequence: input.afterSequence,
          throughSequence: highWater,
          // A row a newer build wrote (e.g. after a downgrade) must not fail
          // every shell resubscribe. The live tail below resumes from
          // highWater, so a dropped row never hides later events.
          skipUnknownEventTypes: true,
        })
        .pipe(
          Stream.filter(filterSubagentTranscript),
          Stream.runCollect,
          Effect.catchTags({
            PersistenceDecodeError: (cause) =>
              Effect.logWarning("Replacing unreadable shell replay with a snapshot", {
                afterSequence: input.afterSequence,
                throughSequence: highWater,
                error: cause.message,
              }).pipe(Effect.as(null)),
          }),
        );
      if (replayed === null) return yield* fromSnapshot;
      if (
        input.afterSequence < highWater &&
        input.afterSequence < (yield* applicationEvents.prunedThroughSequence)
      ) {
        return yield* fromSnapshot;
      }
      const watcherIds =
        watches === undefined ? [] : yield* watches.listWatcherThreadIds(input.afterSequence);
      const replay = toShellStream(
        Stream.concat(
          Stream.fromIterable(replayed).pipe(Stream.grouped(512)),
          Stream.fromIterable(watcherIds).pipe(Stream.grouped(64), Stream.map(shellWatchRefreshes)),
        ),
      );
      return composeShellStreamWithEnrichment({
        initial: initialEnrichmentItems({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: resumeIdentityRoots({
            projects: loaded.snapshot.projects,
            resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
            knownProjectIdentities: input.knownProjectIdentities,
          }),
        }),
        // Only this path read the whole range unpruned, so only it may certify the high-water.
        tail: Stream.concat(
          Stream.concat(replay, completionMarker(highWater)),
          liveFrom(highWater),
        ),
        enrichment: enrichmentRefreshes,
      });
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationV2GetShellSnapshotError({
            message: "Failed to prepare the application shell stream",
            cause,
          }),
      ),
    );

    return dedupeShellEnrichment(stream).pipe(
      Stream.takeUntil((item) => item.kind === "snapshot-required"),
      Stream.mapError(
        (cause) =>
          new OrchestrationV2GetShellSnapshotError({
            message: "Failed while streaming the application shell",
            cause,
          }),
      ),
    );
  },
);
