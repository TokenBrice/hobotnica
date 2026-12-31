import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  CommandId,
  EventId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  RawEventId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import { MAX_WAVE_MEMBERS, WaveSynthesisStartPolicy, WaveWakePolicy } from "./settings.ts";
import { DelegatedExecutionTimeoutMs } from "./subagentTelemetry.ts";
import { ThreadPullRequestLink } from "./threadPullRequest.ts";
import {
  OrchestrationV2ContextTransfer,
  OrchestrationV2WorkspaceAccess,
  WorktreeCleanupState,
} from "./orchestrationV2Core.ts";
import {
  ContextForkSource,
  DedupedBodyMarker,
  OrchestrationV2LastTitleRegeneration,
  TruncatedBodyMarker,
  type TurnItemDateTimeSchema,
} from "./orchestrationV2Internal.ts";
import {
  ChildWorkspaceArtifact,
  DelegatedWakeGroup,
  MaxAutoContinuations,
  OrchestrationV2AppThread,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderSessionDetached,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RunBackgroundWorkCancelled,
  OrchestrationV2RunOutputSubmitted,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ThreadVisit,
} from "./orchestrationV2Entities.ts";
import { makeOrchestrationV2TurnItem } from "./orchestrationV2TurnItemInternal.ts";

export const OrchestrationV2TurnItem = makeOrchestrationV2TurnItem(Schema.DateTimeUtc, {
  /** Same as the text of message `messageId`. */
  message: { textOmitted: DedupedBodyMarker },
  /** Same as the prompt and result of subagent `subagentId`. */
  subagent: {
    promptOmitted: DedupedBodyMarker,
    resultOmitted: DedupedBodyMarker,
    resultTruncated: TruncatedBodyMarker,
  },
});
export type OrchestrationV2TurnItem = typeof OrchestrationV2TurnItem.Type;

export const OrchestrationV2ProjectedTurnItem = Schema.Struct({
  position: NonNegativeInt,
  visibility: Schema.Literals(["local", "inherited", "synthetic"]),
  sourceThreadId: ThreadId,
  sourceItemId: TurnItemId,
  item: OrchestrationV2TurnItem,
});
export type OrchestrationV2ProjectedTurnItem = typeof OrchestrationV2ProjectedTurnItem.Type;

// Turn checkpoints and rewind were removed; these shapes only decode historical events.
const TurnCheckpointSummary = Schema.Struct({
  state: Schema.Literals(["pending", "ready", "partial", "unavailable"]),
  repositoryCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  changedRepositoryCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sharedCheckoutOverlap: Schema.optional(Schema.Boolean),
  postRestart: Schema.optional(Schema.Boolean),
  reasonCode: Schema.optional(
    Schema.Literals([
      "no_repository",
      "capture_failed",
      "deadline",
      "baseline_lost",
      "finalization_failed",
      "skipped_read_only",
    ]),
  ),
});

const CheckpointPhase = Schema.Literals([
  "requested",
  "prepared",
  "provider_in_flight",
  "provider_applied",
  "restoring",
  "completed",
  "failed",
  "repair_required",
]);

const CheckpointOperation = Schema.Struct({
  requestId: Schema.String,
  // `restore_green` only appears in replayed events from removed verify gates.
  kind: Schema.Literals(["rollback", "restore", "rewind", "fork", "restore_green"]),
  phase: Schema.Union([CheckpointPhase, Schema.Literals(["pending", "running"])]),
  targetId: Schema.String,
  failureCode: Schema.optional(
    Schema.Literals(["unavailable", "conflict", "failed", "fork_available"]),
  ),
  detail: Schema.optional(Schema.String),
});

const RunCheckpointUpdated = Schema.Struct({ runId: RunId, checkpoint: TurnCheckpointSummary });
const ThreadCheckpointOperationUpdated = Schema.Struct({
  checkpointOperation: Schema.NullOr(CheckpointOperation),
});
const DelegatedContextPin = Schema.Struct({
  ...ContextForkSource.fields,
  runIds: Schema.Array(RunId),
});

const WorktreeCleanupUpdated = Schema.Struct({ worktreeCleanupState: WorktreeCleanupState });

const WakeGroupUpdate = Schema.Struct({
  parentRunId: RunId,
  wakeGroup: DelegatedWakeGroup,
  state: Schema.Literals(["settled_notice_owed", "settled_delivered", "disposed"]),
  settledNoticeId: Schema.optionalKey(Schema.String),
});

const RunWorkspaceArtifactUpdated = Schema.Struct({
  runId: RunId,
  workspace: ChildWorkspaceArtifact,
});

type PureSchema = Schema.Top & {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
};

const briefEncoder = new TextEncoder();
export const waveBriefBytes = (seats: ReadonlyArray<{ readonly brief: string }>): number =>
  seats.reduce((total, seat) => total + briefEncoder.encode(seat.brief).byteLength, 0);

export const OrchestrationV2WaveSeat = Schema.Struct({
  contextForkPin: Schema.optionalKey(Schema.NullOr(DelegatedContextPin)),
  executionTimeoutMs: Schema.optionalKey(DelegatedExecutionTimeoutMs),
  outputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  maxAutoContinuations: Schema.optionalKey(MaxAutoContinuations),
  label: Schema.optional(TrimmedNonEmptyString),
  brief: TrimmedNonEmptyString,
  workspaceReservationDirectory: Schema.optionalKey(TrimmedNonEmptyString),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
  /** Requested read-only access; applied only where the target declares read-only delegates. */
  workspaceAccess: Schema.optionalKey(OrchestrationV2WorkspaceAccess),
});
export type OrchestrationV2WaveSeat = typeof OrchestrationV2WaveSeat.Type;

const WaveMemberOutcome = Schema.Literals(["completed", "failed", "cancelled", "interrupted"]);
/** Synthesis seats were removed; these literals only decode waves and events recorded before. */
const LegacyWaveSynthesisSkipReason = Schema.Literals(["primary_unsuccessful", "parent_stopped"]);

const WaveCreatedPayload = Schema.Struct({
  waveId: Schema.String,
  clientRequestId: TrimmedNonEmptyString,
  fingerprint: Schema.String,
  rosterId: Schema.optional(Schema.String),
  rosterName: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  maxParallel: PositiveInt,
  wakePolicy: WaveWakePolicy,
  parentNodeId: NodeId,
  /** Set only on waves admitted with a synthesis seat before that seat was removed. */
  synthesisStartPolicy: Schema.optionalKey(WaveSynthesisStartPolicy),
  contextForkPin: Schema.optionalKey(Schema.NullOr(DelegatedContextPin)),
  members: Schema.Array(
    Schema.Struct({ ...OrchestrationV2WaveSeat.fields, seatId: Schema.String }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_WAVE_MEMBERS)),
});

const waveEventPayloads = {
  "wave.created": WaveCreatedPayload,
  // Replay-only: the server no longer emits this event.
  "wave.synthesis.updated": Schema.Union([
    Schema.Struct({
      waveId: Schema.String,
      seatIndex: NonNegativeInt,
      status: Schema.Literal("scheduled"),
    }),
    Schema.Struct({
      waveId: Schema.String,
      seatIndex: NonNegativeInt,
      status: Schema.Literal("skipped"),
      reason: LegacyWaveSynthesisSkipReason,
    }),
  ]),
  "wave.member.launched": Schema.Struct({
    waveId: Schema.String,
    seatIndex: NonNegativeInt,
    taskId: NodeId,
    childThreadId: ThreadId,
  }),
  "wave.member.settled": Schema.Struct({
    waveId: Schema.String,
    seatIndex: NonNegativeInt,
    status: WaveMemberOutcome,
    /** Why a seat failed before it had a task. */
    launchFailureReason: Schema.optional(Schema.String),
    nextSeatIndex: Schema.optional(NonNegativeInt),
    earlyFailureNotified: Schema.optional(Schema.Literal(true)),
  }),
  "wave.settled": Schema.Struct({ waveId: Schema.String }),
} as const;

const OrchestrationV2EventBase = Schema.Struct({
  id: EventId,
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  nodeId: Schema.optional(NodeId),
  driver: Schema.optional(ProviderDriverKind),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  rawEventId: Schema.optional(RawEventId),
  occurredAt: Schema.DateTimeUtc,
});

type DomainEventPayload =
  | "thread"
  | "threadVisit"
  | "run"
  | "runAttempt"
  | "node"
  | "subagent"
  | "providerSession"
  | "providerSessionDetached"
  | "providerThread"
  | "providerTurn"
  | "runtimeRequest"
  | "message"
  | "turnItem"
  | "checkpointScope"
  | "contextHandoff"
  | "contextTransfer";

const makeOrchestrationV2DomainEvent = <
  DateTimeSchema extends TurnItemDateTimeSchema,
  Payloads extends Readonly<Record<DomainEventPayload, PureSchema>>,
>(
  occurredAt: DateTimeSchema,
  payloads: Payloads,
) => {
  const baseFields = {
    ...OrchestrationV2EventBase.fields,
    occurredAt,
  } as const;
  // Reading a generic parameter's property directly widens it to its constraint.
  const payload: { readonly [K in DomainEventPayload]: Payloads[K] } = payloads;
  return Schema.Union([
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("wave.created"),
      runId: RunId,
      payload: waveEventPayloads["wave.created"],
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("wave.synthesis.updated"),
      payload: waveEventPayloads["wave.synthesis.updated"],
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("wave.member.launched"),
      payload: waveEventPayloads["wave.member.launched"],
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("wave.member.settled"),
      payload: waveEventPayloads["wave.member.settled"],
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("wave.settled"),
      payload: waveEventPayloads["wave.settled"],
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("wave.stopping"),
      payload: waveEventPayloads["wave.settled"],
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("thread.created"),
      forkSourceRunIds: Schema.optional(Schema.Array(RunId)),
      payload: payload.thread,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literals([
        "thread.deleted",
        "thread.settled",
        "thread.unsettled",
        // Snooze and pin events predate their removal; they replay as plain thread snapshots.
        "thread.snoozed",
        "thread.unsnoozed",
        "thread.pinned",
        "thread.auto-settle-set",
        "thread.chief-of-staff-updated",
        "thread.unpinned",
        "thread.pin-reordered",
        "thread.active-reordered",
        "thread.tags-updated",
        "thread.visited",
        "thread.marked-unread",
        "thread.metadata-updated",
        "thread.pull-request-synced",
        "thread.issue-synced",
        "thread.runtime-mode-updated",
        "thread.interaction-mode-updated",
        "thread.model-selection-updated",
        "thread.provider-switched",
        "thread.guest-share-updated",
      ]),
      payload: payload.thread,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("thread.pull-request-link-updated"),
      payload: ThreadPullRequestLink,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("thread.visit-recorded"),
      payload: payload.threadVisit,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("run.created"),
      payload: payload.run,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("run.updated"),
      payload: payload.run,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("run.checkpoint.updated"),
      payload: RunCheckpointUpdated,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("run.workspace-artifact.updated"),
      payload: RunWorkspaceArtifactUpdated,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("thread.worktree-cleanup.updated"),
      payload: WorktreeCleanupUpdated,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("thread.checkpoint-operation.updated"),
      payload: ThreadCheckpointOperationUpdated,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("run.background-work-cancelled"),
      payload: OrchestrationV2RunBackgroundWorkCancelled,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("run.output-submitted"),
      payload: OrchestrationV2RunOutputSubmitted,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("run-attempt.created"),
      payload: payload.runAttempt,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("run-attempt.updated"),
      payload: payload.runAttempt,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("node.updated"),
      payload: payload.node,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("subagent.updated"),
      payload: payload.subagent,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("wake-group.updated"),
      payload: WakeGroupUpdate,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("delegated_task.paused"),
      payload: payload.subagent,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literals(["provider-session.attached", "provider-session.updated"]),
      payload: payload.providerSession,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("provider-session.detached"),
      payload: payload.providerSessionDetached,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("provider-thread.updated"),
      payload: payload.providerThread,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("provider-turn.updated"),
      payload: payload.providerTurn,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("runtime-request.updated"),
      payload: payload.runtimeRequest,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("message.updated"),
      payload: payload.message,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("turn-item.updated"),
      payload: payload.turnItem,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("plan.updated"),
      payload: OrchestrationV2PlanArtifact,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("checkpoint-scope.created"),
      payload: payload.checkpointScope,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("context-handoff.updated"),
      payload: payload.contextHandoff,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("context-transfer.created"),
      payload: payload.contextTransfer,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("context-transfer.updated"),
      payload: payload.contextTransfer,
    }),
  ]);
};

export const OrchestrationV2DomainEvent = makeOrchestrationV2DomainEvent(Schema.DateTimeUtc, {
  thread: OrchestrationV2AppThread,
  threadVisit: OrchestrationV2ThreadVisit,
  run: OrchestrationV2Run,
  runAttempt: OrchestrationV2RunAttempt,
  node: OrchestrationV2ExecutionNode,
  subagent: OrchestrationV2Subagent,
  providerSession: OrchestrationV2ProviderSession,
  providerSessionDetached: OrchestrationV2ProviderSessionDetached,
  providerThread: OrchestrationV2ProviderThread,
  providerTurn: OrchestrationV2ProviderTurn,
  runtimeRequest: OrchestrationV2RuntimeRequest,
  message: OrchestrationV2ConversationMessage,
  turnItem: OrchestrationV2TurnItem,
  checkpointScope: OrchestrationV2CheckpointScope,
  contextHandoff: OrchestrationV2ContextHandoff,
  contextTransfer: OrchestrationV2ContextTransfer,
});
export type OrchestrationV2DomainEvent = typeof OrchestrationV2DomainEvent.Type;

export const OrchestrationV2StoredEvent = Schema.Struct({
  sequence: NonNegativeInt,
  commandId: Schema.NullOr(CommandId),
  event: OrchestrationV2DomainEvent,
});
export type OrchestrationV2StoredEvent = typeof OrchestrationV2StoredEvent.Type;

// Stored payloads write dates as ISO strings and keep every other field as declared. Do not derive
// them with `Schema.toCodecJson`: it writes an explicit `undefined` as null, which older builds
// refuse to decode and the projection's `json_type(...) IS NULL` checks read as a present key.
const StoredDate = Schema.DateTimeUtcFromString;
const NullableStoredDate = Schema.NullOr(StoredDate);
const OptionalStoredDate = Schema.optional(NullableStoredDate);
const StoredDateOrNullDefault = NullableStoredDate.pipe(
  Schema.withDecodingDefault(Effect.succeed(null)),
);
const storedTimestamps = { createdAt: StoredDate, updatedAt: StoredDate } as const;
const storedLifetime = {
  startedAt: NullableStoredDate,
  completedAt: NullableStoredDate,
} as const;

export const OrchestrationV2AppThreadJson = OrchestrationV2AppThread.mapFields(
  Struct.assign({
    ...storedTimestamps,
    archivedAt: NullableStoredDate,
    settledAt: StoredDateOrNullDefault,
    unsettledAt: OptionalStoredDate,
    autoSettleDisabledAt: OptionalStoredDate,
    lastVisitedAt: StoredDateOrNullDefault,
    titleRegeneration: Schema.optional(
      Schema.NullOr(Schema.Struct({ requestId: CommandId, startedAt: StoredDate })),
    ),
    lastTitleRegeneration: Schema.optional(
      Schema.NullOr(
        OrchestrationV2LastTitleRegeneration.mapFields(Struct.assign({ completedAt: StoredDate })),
      ),
    ),
    deletedAt: NullableStoredDate,
  }),
);

export const OrchestrationV2RunJson = OrchestrationV2Run.mapFields(
  Struct.assign({
    ...storedLifetime,
    rolledBackAt: Schema.optional(StoredDate),
    requestedAt: StoredDate,
    workStartedAt: Schema.optional(StoredDate),
  }),
);

export const OrchestrationV2RunAttemptJson = OrchestrationV2RunAttempt.mapFields(
  Struct.assign(storedLifetime),
);

export const OrchestrationV2ExecutionNodeJson = OrchestrationV2ExecutionNode.mapFields(
  Struct.assign(storedLifetime),
);

// Dedupe markers mean something only next to the previous record on a stream; a stored one would
// read as a missing body.
const StoredOrchestrationV2Subagent = OrchestrationV2Subagent.mapFields(
  Struct.omit(["promptOmitted", "resultOmitted", "resultTruncated"]),
);

export const OrchestrationV2SubagentJson = StoredOrchestrationV2Subagent.mapFields(
  Struct.assign({ ...storedLifetime, updatedAt: StoredDate }),
);

export const OrchestrationV2CheckpointScopeJson = OrchestrationV2CheckpointScope.mapFields(
  Struct.assign({ createdAt: StoredDate }),
);

export const OrchestrationV2ProviderSessionJson = OrchestrationV2ProviderSession.mapFields(
  Struct.assign(storedTimestamps),
);

export const OrchestrationV2ProviderThreadJson = OrchestrationV2ProviderThread.mapFields(
  Struct.assign(storedTimestamps),
);

export const OrchestrationV2ContextHandoffJson = OrchestrationV2ContextHandoff.mapFields(
  Struct.assign(storedTimestamps),
);

export const OrchestrationV2ContextTransferJson = OrchestrationV2ContextTransfer.mapFields(
  Struct.assign({ ...storedTimestamps, consumedAt: NullableStoredDate }),
);

export const OrchestrationV2ProviderTurnJson = OrchestrationV2ProviderTurn.mapFields(
  Struct.assign(storedLifetime),
);

export const OrchestrationV2RuntimeRequestJson = OrchestrationV2RuntimeRequest.mapFields(
  Struct.assign({ createdAt: StoredDate, resolvedAt: NullableStoredDate }),
);

export const OrchestrationV2ConversationMessageJson = OrchestrationV2ConversationMessage.mapFields(
  Struct.assign(storedTimestamps),
);

/** Turn items without the wire-only dedupe markers, for the same reason as subagents. */
const StoredOrchestrationV2TurnItem = makeOrchestrationV2TurnItem(StoredDate, {
  message: {},
  subagent: {},
});
export const OrchestrationV2TurnItemJson = StoredOrchestrationV2TurnItem;

export const OrchestrationV2DomainEventJson = makeOrchestrationV2DomainEvent(StoredDate, {
  thread: OrchestrationV2AppThreadJson,
  threadVisit: OrchestrationV2AppThreadJson.mapFields(Struct.pick(["lastVisitedAt", "opens"])),
  run: OrchestrationV2RunJson,
  runAttempt: OrchestrationV2RunAttemptJson,
  node: OrchestrationV2ExecutionNodeJson,
  subagent: OrchestrationV2SubagentJson,
  providerSession: OrchestrationV2ProviderSessionJson,
  providerSessionDetached: OrchestrationV2ProviderSessionDetached.mapFields(
    Struct.assign({ detachedAt: StoredDate }),
  ),
  providerThread: OrchestrationV2ProviderThreadJson,
  providerTurn: OrchestrationV2ProviderTurnJson,
  runtimeRequest: OrchestrationV2RuntimeRequestJson,
  message: OrchestrationV2ConversationMessageJson,
  turnItem: OrchestrationV2TurnItemJson,
  checkpointScope: OrchestrationV2CheckpointScopeJson,
  contextHandoff: OrchestrationV2ContextHandoffJson,
  contextTransfer: OrchestrationV2ContextTransferJson,
});

const knownDomainEventTypes: ReadonlySet<string> = new Set(
  OrchestrationV2DomainEvent.members.flatMap((member) => {
    const type = member.fields.type;
    return "literals" in type ? type.literals : [type.literal];
  }),
);

export function isKnownOrchestrationV2EventType(type: string): boolean {
  return knownDomainEventTypes.has(type);
}
