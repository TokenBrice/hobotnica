import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import {
  CanonicalIsoDateTime,
  CommandId,
  ForwardCompatibleUnion,
  MessageId,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  hasUnknownUnionTag,
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";
import { withRecordIdTable } from "./orchestrationV2IdTable.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import {
  OrchestrationV2GetThreadSubagentsInput,
  OrchestrationV2GetThreadSubagentsResult,
  OrchestrationV2SubagentTelemetryFrame,
  OrchestrationV2SubscribeSubagentTelemetryInput,
} from "./subagentTelemetry.ts";
import {
  OrchestrationSearchThreadsInput,
  OrchestrationSearchThreadsResult,
} from "./threadSearch.ts";
import { OrchestrationV2CreationSource } from "./orchestrationV2Core.ts";
import {
  DelegatedStructuredResult,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "./orchestrationV2Entities.ts";
import {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
  projectedTurnItemArray,
} from "./orchestrationV2TurnItems.ts";
import {
  OrchestrationV2DomainEvent,
  isKnownOrchestrationV2EventType,
} from "./orchestrationV2Events.ts";
import {
  OrchestrationV2OlderSettledCount,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  RunLedgerRollup,
} from "./orchestrationV2Projection.ts";
import { PublicOrchestrationV2Command, QuotaSwitchInput } from "./orchestrationV2Commands.ts";

export const ORCHESTRATION_V2_WS_METHODS = {
  dispatchCommand: "orchestration.dispatchCommand",
  getQuotaSwitchOffer: "orchestration.getQuotaSwitchOffer",
  switchQuotaAndContinue: "orchestration.switchQuotaAndContinue",
  getQuotaPools: "orchestration.getQuotaPools",
  searchThreads: "orchestration.searchThreads",
  getOlderSettledThreads: "orchestration.getOlderSettledThreads",
  getNativeChildWork: "orchestration.getNativeChildWork",
  forceStopThread: "orchestration.forceStopThread",
  getTurnItem: "orchestration.getTurnItem",
  getThreadSubagents: "orchestration.getThreadSubagents",
  launchThread: "orchestration.launchThread",
  subscribeShell: "orchestration.subscribeShell",
  subscribeThread: "orchestration.subscribeThread",
  subscribeCommandOutput: "orchestration.subscribeCommandOutput",
  subscribeSubagentTelemetry: "orchestration.subscribeSubagentTelemetry",
} as const;

export const OrchestrationV2SubscribeCommandOutputInput = Schema.Struct({
  threadId: ThreadId,
  itemId: TurnItemId,
});
export type OrchestrationV2SubscribeCommandOutputInput =
  typeof OrchestrationV2SubscribeCommandOutputInput.Type;

/** Unpersisted stream for expanded rows: replace resets the bounded tail, append extends it, and running:false ends it.
 * Feed both through @hobotnica/shared/terminalOutput appendTerminalOutput to preserve cursor and style escapes. */
export const OrchestrationV2CommandOutputFrame = Schema.Struct({
  kind: Schema.Literals(["replace", "append"]),
  text: Schema.String,
  /** Earlier output was dropped to keep the tail bounded. */
  truncated: Schema.Boolean,
  /** Number of lines omitted ahead of the retained tail when truncated. */
  droppedLines: Schema.optionalKey(NonNegativeInt),
  running: Schema.Boolean,
});
export type OrchestrationV2CommandOutputFrame = typeof OrchestrationV2CommandOutputFrame.Type;

export class OrchestrationV2CommandOutputError extends Schema.TaggedError<OrchestrationV2CommandOutputError>()(
  "OrchestrationV2CommandOutputError",
  {
    threadId: ThreadId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const OrchestrationV2ThreadLaunchInput = Schema.Struct({
  /** Subscribe separately for the projection, including on launch replay. */
  compactReceipt: Schema.optionalKey(Schema.Literal(true)),
  commandId: CommandId,
  creationSource: Schema.optional(OrchestrationV2CreationSource),
  threadId: Schema.optional(ThreadId),
  reuseExistingThread: Schema.optional(Schema.Boolean),
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  generateTitle: Schema.optional(Schema.Boolean),
  modelSelection: ModelSelection,
  selectionSource: Schema.optional(Schema.Literals(["default", "explicit"])),
  runtimeMode: RuntimeMode,
  interactionMode: Schema.optional(ProviderInteractionMode),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  initialMessage: Schema.optional(
    Schema.Struct({
      messageId: Schema.optional(MessageId),
      text: Schema.String,
      context: Schema.optional(OrchestrationMessageContext),
      attachments: Schema.Array(ChatAttachment),
      suppressedRosterIds: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
});
export type OrchestrationV2ThreadLaunchInput = typeof OrchestrationV2ThreadLaunchInput.Type;

const launchReceiptFields = {
  threadId: ThreadId,
  resumed: Schema.Boolean,
  /** The initial message's commit sequence. Older servers omit it. */
  sequence: Schema.optionalKey(NonNegativeInt),
};
export const OrchestrationV2ThreadLaunchResult = Schema.Union([
  Schema.Struct({ ...launchReceiptFields, projection: OrchestrationV2ThreadProjection }),
  Schema.Struct({ ...launchReceiptFields, preparing: Schema.Boolean }),
]);
export type OrchestrationV2ThreadLaunchResult = typeof OrchestrationV2ThreadLaunchResult.Type;

export const OrchestrationV2DispatchCommandResult = Schema.Struct({
  sequence: NonNegativeInt,
});
export type OrchestrationV2DispatchCommandResult = typeof OrchestrationV2DispatchCommandResult.Type;

export const OrchestrationV2SubscribeShellInput = Schema.Struct({
  afterSequence: Schema.optionalKey(NonNegativeInt),
  /**
   * With `afterSequence`, a gap the server cannot replay answers `snapshot-required` instead of
   * a socket snapshot, which clients without transport compression download over gzip HTTP.
   */
  httpSnapshotFallback: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The `projectIdentities` of the HTTP snapshot whose cursor is `afterSequence`, when the client
   * changed nothing since. A resume that still has the same identities does not resend them.
   */
  knownProjectIdentities: Schema.optionalKey(Schema.String),
  requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
  /**
   * Snapshots leave out idle subagent children.
   */
  omitIdleSubagents: Schema.optionalKey(Schema.Boolean),
  /**
   * Snapshots leave out older settled threads and count them in `olderSettled`; read them with
   * `getOlderSettledThreads`. Send only to servers that advertise `shellOlderSettled`.
   */
  omitOlderSettled: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2SubscribeShellInput = typeof OrchestrationV2SubscribeShellInput.Type;

/**
 * The client's thread search. With `olderSettledBefore`, the result also carries the rows of the
 * best matching threads settled before it, which shells that omit older settled threads leave out:
 * title, branch, pull request and project matches (in `projectIds` when given), then message hits.
 * Send the extra keys only to servers that advertise `shellOlderSettled`.
 */
export const OrchestrationV2SearchThreadsInput = Schema.Struct({
  ...OrchestrationSearchThreadsInput.fields,
  olderSettledBefore: Schema.optionalKey(CanonicalIsoDateTime),
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  /** The client's name for this environment, which its own ranking also matches. */
  environmentLabel: Schema.optionalKey(Schema.String),
  /** Skips message search, for pickers that match titles only. */
  titlesOnly: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2SearchThreadsInput = typeof OrchestrationV2SearchThreadsInput.Type;

export const OrchestrationV2SearchThreadsResult = Schema.Struct({
  ...OrchestrationSearchThreadsResult.fields,
  snapshotSequence: Schema.optionalKey(NonNegativeInt),
  threads: Schema.optionalKey(Schema.Array(OrchestrationV2ThreadShell)),
});
export type OrchestrationV2SearchThreadsResult = typeof OrchestrationV2SearchThreadsResult.Type;

/** Where a page of older settled threads starts: below this settle time, then after this id. */
export const OrchestrationV2OlderSettledCursor = Schema.Struct({
  settledAt: CanonicalIsoDateTime,
  threadId: Schema.optionalKey(ThreadId),
});
export type OrchestrationV2OlderSettledCursor = typeof OrchestrationV2OlderSettledCursor.Type;

export const OrchestrationV2GetOlderSettledThreadsInput = Schema.Struct({
  before: OrchestrationV2OlderSettledCursor,
  /** Every project when absent. */
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  /** 0 reads only the counts. */
  limit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 50 })),
});
export type OrchestrationV2GetOlderSettledThreadsInput =
  typeof OrchestrationV2GetOlderSettledThreadsInput.Type;

/**
 * Older settled threads below the cursor, newest settle first (`settledAt` desc, then id asc). A
 * `limit: 0` read fills `counts` instead: the older settled threads below the cursor per project,
 * as `OrchestrationV2OlderSettledThreads.counts` count them. A cursor without an id is strict.
 */
export const OrchestrationV2OlderSettledThreadsPage = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  threads: Schema.Array(OrchestrationV2ThreadShell),
  counts: Schema.Array(OrchestrationV2OlderSettledCount),
  nextCursor: Schema.optionalKey(Schema.NullOr(OrchestrationV2OlderSettledCursor)),
});
export type OrchestrationV2OlderSettledThreadsPage =
  typeof OrchestrationV2OlderSettledThreadsPage.Type;

export const OrchestrationV2SubscribeThreadInput = Schema.Struct({
  threadId: ThreadId,
  afterSequence: Schema.optionalKey(NonNegativeInt),
  requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
  acceptBoundedSnapshot: Schema.optionalKey(Schema.Boolean),
  acceptDeferredWork: Schema.optionalKey(Schema.Boolean),
  acceptCompactTurnItems: Schema.optionalKey(Schema.Boolean),
  /** The client restores `*Omitted` bodies from records it already holds. */
  acceptDedupedBodies: Schema.optionalKey(Schema.Boolean),
  acceptCompactIds: Schema.optionalKey(Schema.Boolean),
  acceptRunLedgerUpdates: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2SubscribeThreadInput = typeof OrchestrationV2SubscribeThreadInput.Type;

/**
 * Server-side only: set it on a response for a client that opted in, and the
 * `withRecordIdTable` codec sends that response with an ID table.
 */
const IdTableMarker = Schema.optionalKey(Schema.Literal(true));

export const OrchestrationV2ThreadDetailSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projection: OrchestrationV2ThreadProjection,
  /** With hasMoreHistory/cursor, this projection is a bounded window, not a complete timeline. */
  historyCursor: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  hasMoreHistory: Schema.optionalKey(Schema.Boolean),
  latestLocalTurnOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
});
export type OrchestrationV2ThreadDetailSnapshot = typeof OrchestrationV2ThreadDetailSnapshot.Type;

/** Keep historyCursor opaque; resume events with afterSequence = snapshotSequence. */
export const OrchestrationV2ThreadBoundedSnapshot = withRecordIdTable(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    projection: OrchestrationV2ThreadProjection,
    historyCursor: Schema.NullOr(TrimmedNonEmptyString),
    hasMoreHistory: Schema.Boolean,
    latestLocalTurnOrdinal: Schema.NullOr(NonNegativeInt),
    /**
     * Set only for clients that opted in: `projection.turnItems` omits the items
     * of local visible rows, which lead the full list. Clients must prepend those
     * items from `projection.visibleTurnItems` before using the projection.
     */
    turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
    idTable: IdTableMarker,
  }),
  () => "projection",
);
export type OrchestrationV2ThreadBoundedSnapshot = typeof OrchestrationV2ThreadBoundedSnapshot.Type;

export const OrchestrationV2ThreadHistoryPage = withRecordIdTable(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    items: projectedTurnItemArray(
      OrchestrationV2ProjectedTurnItem,
      OrchestrationV2ProjectedTurnItem.mapFields((fields) => ({
        ...fields,
        item: ForwardCompatibleUnion(OrchestrationV2TurnItem.members, "type"),
      })),
    ),
    nextCursor: Schema.NullOr(TrimmedNonEmptyString),
    hasMoreHistory: Schema.Boolean,
    /** Records of the page's subagent items, which a bounded snapshot can omit. */
    subagents: Schema.optionalKey(Schema.Array(OrchestrationV2Subagent)),
    idTable: IdTableMarker,
  }),
  () => null,
);
export type OrchestrationV2ThreadHistoryPage = typeof OrchestrationV2ThreadHistoryPage.Type;

const isUnknownTurnItem = hasUnknownUnionTag(OrchestrationV2TurnItem.members, "type");

// Skip unknown event or turn-item types while advancing the resume cursor.
const OrchestrationV2UnknownThreadStreamEvent = Schema.Struct({
  kind: Schema.Literal("event"),
  sequence: NonNegativeInt,
  event: Schema.Struct({
    type: Schema.String,
    payload: Schema.optional(Schema.Unknown),
  }).check(
    Schema.makeFilter(
      (event) =>
        !isKnownOrchestrationV2EventType(event.type) ||
        (event.type === "turn-item.updated" && isUnknownTurnItem(event.payload)) ||
        "A known event type must decode in full.",
    ),
  ),
}).pipe(
  Schema.decodeTo(
    Schema.Struct({
      kind: Schema.Literal("unknown-event"),
      sequence: NonNegativeInt,
      eventType: Schema.String,
    }),
    {
      decode: SchemaGetter.transform((item) => ({
        kind: "unknown-event" as const,
        sequence: item.sequence,
        eventType: item.event.type,
      })),
      encode: SchemaGetter.forbidden(() => "Servers never send unknown thread events."),
    },
  ),
);

export const OrchestrationV2ThreadStreamItem = withRecordIdTable(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("synchronized"),
    }),
    Schema.Struct({
      kind: Schema.Literal("snapshot"),
      snapshotSequence: NonNegativeInt,
      projection: OrchestrationV2ThreadProjection,
      historyCursor: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
      hasMoreHistory: Schema.optionalKey(Schema.Boolean),
      latestLocalTurnOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
      turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
      idTable: IdTableMarker,
    }),
    Schema.Struct({
      kind: Schema.Literal("event"),
      sequence: NonNegativeInt,
      event: OrchestrationV2DomainEvent,
    }),
    Schema.Struct({
      kind: Schema.Literal("run-ledger"),
      runLedger: RunLedgerRollup,
      waveRunLedgers: Schema.Record(Schema.String, RunLedgerRollup),
    }),
    OrchestrationV2UnknownThreadStreamEvent,
  ]),
  (item) => (item.kind === "snapshot" ? "projection" : undefined),
);
export type OrchestrationV2ThreadStreamItem = typeof OrchestrationV2ThreadStreamItem.Type;

export class OrchestrationV2DispatchCommandError extends Schema.TaggedError<OrchestrationV2DispatchCommandError>()(
  "OrchestrationV2DispatchCommandError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    message: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationV2GetThreadProjectionError extends Schema.TaggedError<OrchestrationV2GetThreadProjectionError>()(
  "OrchestrationV2GetThreadProjectionError",
  {
    threadId: ThreadId,
    message: Schema.String,
    reason: Schema.optionalKey(Schema.Literals(["not_found"])),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationV2GetShellSnapshotError extends Schema.TaggedError<OrchestrationV2GetShellSnapshotError>()(
  "OrchestrationV2GetShellSnapshotError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationV2ThreadLaunchError extends Schema.TaggedError<OrchestrationV2ThreadLaunchError>()(
  "OrchestrationV2ThreadLaunchError",
  {
    commandId: CommandId,
    projectId: ProjectId,
    message: Schema.String,
    operation: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const OrchestrationV2ForceStopThreadInput = Schema.Struct({
  threadId: ThreadId,
  /** The run the user saw ignore Stop; Force stop refuses once a newer run has started. */
  runId: Schema.optionalKey(RunId),
});
export type OrchestrationV2ForceStopThreadInput = typeof OrchestrationV2ForceStopThreadInput.Type;

export const OrchestrationV2ForceStopThreadResult = Schema.Struct({
  /**
   * `killed`: its own agent processes were killed. `released`: its provider session was torn
   * down (killing the agent's process group) or handed to its newer run. `releasing`: teardown
   * continues on the server. `shared`: the agent process also works for `sharedWithThreadIds`,
   * so only this thread's turn was ended.
   */
  outcome: Schema.Literals(["killed", "released", "releasing", "shared"]),
  sharedWithThreadIds: Schema.Array(ThreadId),
});
export type OrchestrationV2ForceStopThreadResult = typeof OrchestrationV2ForceStopThreadResult.Type;

export class OrchestrationV2ForceStopThreadError extends Schema.TaggedError<OrchestrationV2ForceStopThreadError>()(
  "OrchestrationV2ForceStopThreadError",
  {
    threadId: ThreadId,
    /** `superseded`: a newer run started since the user asked; nothing was stopped. */
    reason: Schema.optional(Schema.Literal("superseded")),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "superseded"
      ? "A new turn started, so nothing was force stopped."
      : "Failed to force stop the agent.";
  }
}

/** Names a provider-native subagent's child thread. */
export const OrchestrationV2GetNativeChildWorkInput = Schema.Struct({
  threadId: ThreadId,
});
export type OrchestrationV2GetNativeChildWorkInput =
  typeof OrchestrationV2GetNativeChildWorkInput.Type;

export const OrchestrationV2NativeChildStep = Schema.Struct({
  index: NonNegativeInt,
  type: Schema.String,
  status: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  toolCalls: Schema.Array(Schema.Struct({ name: Schema.String, input: Schema.String })),
});
export type OrchestrationV2NativeChildStep = typeof OrchestrationV2NativeChildStep.Type;

/** Read-only: native children cannot take messages. */
export const OrchestrationV2NativeChildWork = Schema.Struct({
  conversationId: TrimmedNonEmptyString,
  role: Schema.String,
  prompt: Schema.String,
  /** Null when the provider has no readable transcript for this child. */
  steps: Schema.NullOr(Schema.Array(OrchestrationV2NativeChildStep)),
  /** Earlier steps were left out to keep the read bounded. */
  truncated: Schema.Boolean,
});
export type OrchestrationV2NativeChildWork = typeof OrchestrationV2NativeChildWork.Type;

/** Empty when the provider's records do not prove which children the subagent launched. */
export const OrchestrationV2GetNativeChildWorkResult = Schema.Struct({
  children: Schema.Array(OrchestrationV2NativeChildWork),
});
export type OrchestrationV2GetNativeChildWorkResult =
  typeof OrchestrationV2GetNativeChildWorkResult.Type;

export class OrchestrationV2GetNativeChildWorkError extends Schema.TaggedError<OrchestrationV2GetNativeChildWorkError>()(
  "OrchestrationV2GetNativeChildWorkError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed to read the subagent's work.";
  }
}

export const OrchestrationV2GetTurnItemInput = Schema.Struct({
  threadId: ThreadId,
  itemId: TurnItemId,
  revision: Schema.optional(Schema.String),
});
export type OrchestrationV2GetTurnItemInput = typeof OrchestrationV2GetTurnItemInput.Type;

export const OrchestrationV2GetTurnItemResult = Schema.Struct({
  structuredResult: Schema.optionalKey(DelegatedStructuredResult),
  item: Schema.NullOr(OrchestrationV2TurnItem),
});
export type OrchestrationV2GetTurnItemResult = typeof OrchestrationV2GetTurnItemResult.Type;

export const OrchestrationV2SearchThreadInput = Schema.Struct({
  threadId: ThreadId,
  theme: Schema.optionalKey(Schema.Literals(["dark", "light"])),
  skills: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String.check(Schema.isMaxLength(200)),
        displayName: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
      }),
    ).check(Schema.isMaxLength(1_000)),
  ),
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  index: Schema.optionalKey(NonNegativeInt),
  offset: Schema.optionalKey(Schema.Int),
  start: Schema.optionalKey(
    Schema.Struct({ entryId: TrimmedNonEmptyString, occurrence: NonNegativeInt }),
  ),
});
export type OrchestrationV2SearchThreadInput = typeof OrchestrationV2SearchThreadInput.Type;

export const OrchestrationV2ThreadFindMatch = Schema.Struct({
  entryId: TrimmedNonEmptyString,
  runId: Schema.NullOr(RunId),
  occurrence: NonNegativeInt,
});
export const OrchestrationV2SearchThreadResult = Schema.Struct({
  complete: Schema.optionalKey(Schema.Boolean),
  snapshotSequence: NonNegativeInt,
  totalMatches: NonNegativeInt,
  activeIndex: NonNegativeInt,
  match: Schema.NullOr(OrchestrationV2ThreadFindMatch),
  navigation: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        entryId: TrimmedNonEmptyString,
        runId: Schema.NullOr(RunId),
        startIndex: NonNegativeInt,
        count: NonNegativeInt,
      }),
    ).check(Schema.isMaxLength(17)),
  ),
});
export type OrchestrationV2SearchThreadResult = typeof OrchestrationV2SearchThreadResult.Type;

export const QuotaSwitchOffer = Schema.NullOr(
  Schema.Struct({
    expectedRunId: RunId,
    sourceSelection: QuotaSwitchInput.fields.target,
    targets: Schema.Array(
      Schema.Struct({
        selection: QuotaSwitchInput.fields.target,
        quota: Schema.Literals(["confirmed", "unknown"]),
      }),
    ),
  }),
);
export type QuotaSwitchOffer = typeof QuotaSwitchOffer.Type;

export const QuotaSwitchResult = Schema.Struct({
  status: Schema.Literals(["accepted", "stale-offer"]),
});
export type QuotaSwitchResult = typeof QuotaSwitchResult.Type;

export const QuotaPoolAggregates = Schema.Array(
  Schema.Struct({
    driver: Schema.String,
    reportingAccounts: Schema.Array(Schema.String),
    windows: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        label: Schema.String,
        remainingPercent: Schema.Finite,
        nextResetAt: Schema.NullOr(Schema.Finite),
      }),
    ),
  }),
);

export const OrchestrationV2RpcSchemas = {
  getQuotaSwitchOffer: { input: Schema.Struct({ threadId: ThreadId }), output: QuotaSwitchOffer },
  switchQuotaAndContinue: { input: QuotaSwitchInput, output: QuotaSwitchResult },
  getQuotaPools: { input: Schema.Struct({}), output: QuotaPoolAggregates },
  dispatchCommand: {
    input: PublicOrchestrationV2Command,
    output: OrchestrationV2DispatchCommandResult,
  },
  searchThreads: {
    input: OrchestrationV2SearchThreadsInput,
    output: OrchestrationV2SearchThreadsResult,
  },
  getOlderSettledThreads: {
    input: OrchestrationV2GetOlderSettledThreadsInput,
    output: OrchestrationV2OlderSettledThreadsPage,
  },
  forceStopThread: {
    input: OrchestrationV2ForceStopThreadInput,
    output: OrchestrationV2ForceStopThreadResult,
  },
  getNativeChildWork: {
    input: OrchestrationV2GetNativeChildWorkInput,
    output: OrchestrationV2GetNativeChildWorkResult,
  },
  getTurnItem: {
    input: OrchestrationV2GetTurnItemInput,
    output: OrchestrationV2GetTurnItemResult,
  },
  getThreadSubagents: {
    input: OrchestrationV2GetThreadSubagentsInput,
    output: OrchestrationV2GetThreadSubagentsResult,
  },
  launchThread: {
    input: OrchestrationV2ThreadLaunchInput,
    output: OrchestrationV2ThreadLaunchResult,
  },
  subscribeShell: {
    input: OrchestrationV2SubscribeShellInput,
    output: OrchestrationV2ShellStreamItem,
  },
  subscribeThread: {
    input: OrchestrationV2SubscribeThreadInput,
    output: OrchestrationV2ThreadStreamItem,
  },
  subscribeCommandOutput: {
    input: OrchestrationV2SubscribeCommandOutputInput,
    output: OrchestrationV2CommandOutputFrame,
  },
  subscribeSubagentTelemetry: {
    input: OrchestrationV2SubscribeSubagentTelemetryInput,
    output: OrchestrationV2SubagentTelemetryFrame,
  },
} as const;
