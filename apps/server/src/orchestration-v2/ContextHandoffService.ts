import {
  type OrchestrationV2AppThread,
  OrchestrationV2ContextHandoff,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffCoverage,
  historicalMessage,
  limitCommandOutput,
  DEFAULT_HANDOFF_BYTE_CAP,
  renderHistory,
  selectHistory,
} from "@hobotnica/provider-core/server/handoffBudget";
import { redactProviderFailureText } from "@hobotnica/provider-core/server/failure";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { createOrchestrationV2TurnItemVisibility } from "@hobotnica/shared/orchestrationV2Timeline";
import { contextBoundaryOrdinal, turnItemsSinceContextBoundary } from "./contextBoundary.ts";
import type { HandoffHistoryItem, ProjectionStoreV2Shape } from "./ProjectionStore.ts";

export class ContextHandoffPrepareError extends Schema.TaggedError<ContextHandoffPrepareError>()(
  "ContextHandoffPrepareError",
  {
    threadId: ThreadId,
    targetRunId: RunId,
    fromProviderThreadIds: Schema.Array(ProviderThreadId),
    toProviderThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to prepare context handoff for run ${this.targetRunId} in thread ${this.threadId}.`;
  }
}

export const ContextHandoffServiceV2Error = Schema.Union([ContextHandoffPrepareError]);
export type ContextHandoffServiceV2Error = typeof ContextHandoffServiceV2Error.Type;

export interface ContextHandoffServiceV2Shape {
  readonly prepareProviderHandoff: (input: {
    readonly threadId: ThreadId;
    /** Thread the items came from, when it is not `threadId` (a fork's source). */
    readonly sourceThreadId?: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly strategy: Extract<
      OrchestrationV2ContextHandoff["strategy"],
      "delta_since_target_last_seen" | "full_thread_summary"
    >;
    readonly items: ReadonlyArray<HandoffHistoryItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  /** Parent activity after the fork point, prepended to a side chat's first provider turn. */
  readonly prepareSideChatContext: (input: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: NonNullable<OrchestrationV2ContextHandoff["transferId"]>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly parentItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
}

export class ContextHandoffServiceV2 extends Context.Service<
  ContextHandoffServiceV2,
  ContextHandoffServiceV2Shape
>()("hobotnica/orchestration-v2/ContextHandoffService/ContextHandoffServiceV2") {}

function compactText(text: string, maxLength = 240): string {
  const compacted = text.replace(/\s+/g, " ").trim();
  if (compacted.length <= maxLength) {
    return compacted;
  }
  const end = maxLength - 3;
  const last = compacted.charCodeAt(end - 1);
  return `${compacted.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)}...`;
}

export function visibleDeltaRunOrdinals(
  projection: { readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal">> },
  items: ReadonlyArray<Pick<OrchestrationV2TurnItem, "runId">>,
): OrchestrationV2ContextHandoff["coveredRunOrdinals"] {
  const ordinalByRunId = new Map(projection.runs.map((run) => [run.id, run.ordinal]));
  let from = Infinity;
  let to = -Infinity;
  for (const item of items) {
    const ordinal = item.runId === null ? undefined : ordinalByRunId.get(item.runId);
    if (ordinal === undefined) continue;
    from = Math.min(from, ordinal);
    to = Math.max(to, ordinal);
  }
  return from === Infinity ? { from: 1, to: 1 } : { from, to };
}

/** Drops rolled-back runs and cancelled queued messages, which are not part of the conversation. */
export function visibleConversationItems(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts">,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const visible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items,
  });
  return items.filter(visible);
}

type ForkHistorySource = Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "attempts">;

type ForkHistoryStore = Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getForkSourceRunIds">;
type ForkItemsStore = ForkHistoryStore & Pick<ProjectionStoreV2Shape, "getBoundedHandoffItems">;

export const DELEGATED_FORK_EMPTY =
  "No stable parent history is available. Using the task brief only.";

export function pendingDelegatedFork(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "contextTransfers" | "contextHandoffs"
  >,
) {
  return projection.contextTransfers.find(
    (transfer) =>
      transfer.mode === "delegated_portable" &&
      transfer.targetThreadId === projection.thread.id &&
      (transfer.status === "pending" ||
        (transfer.status === "consumed" &&
          transfer.resolution?.strategy === "portable_context" &&
          projection.contextHandoffs.some(
            (handoff) =>
              handoff.transferId === transfer.id &&
              handoff.status === "ready" &&
              (handoff.delivery === undefined ||
                projection.runs.some(
                  (run) => run.id === handoff.targetRunId && run.status === "failed",
                )),
          ))),
  );
}

const delegatedItemTypes = [
  "user_message",
  "assistant_message",
  "proposed_plan",
  "file_change",
] as const;

const redactDelegatedText = (text: string) =>
  redactProviderFailureText(
    text
      .replace(/secret-ref:[0-9a-f]{32}/gi, "[redacted]")
      .replace(
        /(?:[^\s"'\x60<>()[\]{}]+\/)?secrets\/files\/[0-9a-f]{32}(?:\.partial)?/gi,
        "[redacted]",
      ),
  );

export function sanitizeDelegatedItem(
  item: OrchestrationV2TurnItem,
): OrchestrationV2TurnItem | null {
  if (item.status !== "completed") return null;
  const base = {
    id: item.id,
    threadId: item.threadId,
    runId: item.runId,
    ordinal: item.ordinal,
    status: item.status,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    startedAt: item.startedAt,
    completedAt: item.completedAt,
    updatedAt: item.updatedAt,
  };
  switch (item.type) {
    case "user_message":
      return {
        ...base,
        type: item.type,
        messageId: item.messageId,
        createdBy: item.createdBy,
        creationSource: item.creationSource,
        inputIntent: item.inputIntent,
        text: redactDelegatedText(item.text),
        attachments: [],
      };
    case "assistant_message":
      return item.streaming || item.phase === "partial_answer"
        ? null
        : {
            ...base,
            type: item.type,
            messageId: item.messageId,
            text: redactDelegatedText(item.text),
            streaming: false,
          };
    case "proposed_plan":
      return item.streaming
        ? null
        : {
            ...base,
            type: item.type,
            planId: item.planId,
            markdown: redactDelegatedText(item.markdown),
            streaming: false,
          };
    case "file_change": {
      const paths = (item.changes?.length ? item.changes.map(({ path }) => path) : [item.fileName])
        .map(redactDelegatedText)
        .filter(Boolean);
      return paths.length === 0
        ? null
        : {
            ...base,
            type: item.type,
            fileName: paths.join(", "),
          };
    }
    default:
      return null;
  }
}

const liveContextBoundary = Effect.fn("ContextHandoff.liveContextBoundary")(function* (
  store: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
) {
  const freshRuns = runs.filter((run) => run.freshContext && run.status !== "queued");
  if (freshRuns.length === 0) return 0;
  const { turnItems } = yield* store.getThreadRecords(threadId, ["turnItems"], {
    turnItemTypes: ["user_message"],
    turnItemRunIds: freshRuns.map((run) => run.id),
  });
  return contextBoundaryOrdinal({ runs: freshRuns, turnItems });
});

export const pinDelegatedFork = Effect.fn("ContextHandoff.pinDelegatedFork")(function* (
  store: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  requestingOrdinal: number,
) {
  const { runs } = yield* store.getThreadRecords(threadId, ["runs"]);
  const boundary = yield* liveContextBoundary(store, threadId, runs);
  const eligible = runs.filter(
    (run) =>
      run.status === "completed" && run.ordinal >= boundary && run.ordinal < requestingOrdinal,
  );
  const last = eligible.at(-1);
  return last === undefined
    ? null
    : { threadId, runId: last.id, runIds: eligible.map(({ id }) => id) };
});

export const readDelegatedForkSegments = Effect.fn("ContextHandoff.readDelegatedForkSegments")(
  function* (
    store: ForkHistoryStore,
    thread: OrchestrationV2AppThread,
    readBoundary: typeof liveContextBoundary = liveContextBoundary,
  ) {
    const segments: Array<{
      threadId: ThreadId;
      runs: ReadonlyArray<OrchestrationV2Run>;
      direct: boolean;
    }> = [];
    const seen = new Set([thread.id]);
    let current = thread;
    for (;;) {
      const fork =
        current.contextForkSource ??
        (current.forkedFrom?.type === "run" && current.lineage.sideChat !== true
          ? current.forkedFrom
          : null);
      if (fork === null || seen.has(fork.threadId)) break;
      seen.add(fork.threadId);
      const source = yield* store
        .getThreadRecords(fork.threadId, ["runs"])
        .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
      const through = source?.runs.find((run) => run.id === fork.runId);
      if (source === null || source.thread.deletedAt !== null || through === undefined) break;
      const boundary = yield* readBoundary(store, fork.threadId, source.runs);
      const pinned = new Set(yield* store.getForkSourceRunIds(current.id));
      const runs = source.runs.filter(
        (run) =>
          pinned.has(run.id) &&
          run.status === "completed" &&
          run.ordinal >= boundary &&
          run.ordinal <= through.ordinal,
      );
      if (runs.length > 0)
        segments.unshift({ threadId: fork.threadId, runs, direct: current === thread });
      if (boundary > 0) break;
      current = source.thread;
    }
    seen.delete(thread.id);
    return { segments, sourceThreadIds: [...seen] };
  },
);

export const readDelegatedForkHistory = Effect.fn("ContextHandoff.readDelegatedForkHistory")(
  function* (store: ForkHistoryStore, thread: OrchestrationV2AppThread) {
    const { segments, sourceThreadIds } = yield* readDelegatedForkSegments(store, thread);
    return { ...(yield* readDelegatedForkItems(store, segments)), sourceThreadIds };
  },
);

/** Sanitized items of the given fork segments; the same pinned segments always read the same. */
export const readDelegatedForkItems = Effect.fn("ContextHandoff.readDelegatedForkItems")(function* (
  store: ForkHistoryStore,
  segments: Effect.Success<ReturnType<typeof readDelegatedForkSegments>>["segments"],
) {
  const items: OrchestrationV2TurnItem[] = [];
  let coveredRunOrdinals = { from: 1, to: 1 };
  for (const { threadId, runs, direct } of segments) {
    const { turnItems } = yield* store.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: delegatedItemTypes,
      turnItemStatuses: ["completed"],
      turnItemRunIds: runs.map(({ id }) => id),
    });
    const sanitized = turnItems.flatMap((item) => sanitizeDelegatedItem(item) ?? []);
    items.push(...sanitized);
    if (direct) coveredRunOrdinals = visibleDeltaRunOrdinals({ runs }, sanitized);
  }
  return { items, coveredRunOrdinals };
});

/** Visible rows of `source`'s own runs through `throughRun` since its latest `/clear` boundary. */
const readOwnHistoryItems = Effect.fn("orchestrationV2.contextHandoff.readOwnHistoryItems")(
  function* (
    projectionStore: ForkItemsStore,
    source: ForkHistorySource,
    throughRun: Pick<OrchestrationV2Run, "ordinal">,
    fork: OrchestrationV2AppThread,
  ) {
    const inheritedRunIds = fork.lineage.sideChat
      ? null
      : new Set(yield* projectionStore.getForkSourceRunIds(fork.id));
    const throughRuns = source.runs
      .filter(
        (run) =>
          inheritedRunIds?.has(run.id) ??
          (run.ordinal <= throughRun.ordinal && run.status !== "rolled_back"),
      )
      .map((run) =>
        run.status === "rolled_back" && inheritedRunIds !== null
          ? {
              ...run,
              status: run.startedAt === null ? ("cancelled" as const) : ("completed" as const),
            }
          : run,
      );
    const items = yield* projectionStore.getBoundedHandoffItems(
      source.thread.id,
      throughRuns.map((run) => run.id),
    );
    const { boundary, turnItems } = turnItemsSinceContextBoundary({
      runs: throughRuns,
      turnItems: items.flatMap((item) => ("unread" in item ? [] : [item])),
    });
    const visible = new Set<HandoffHistoryItem>(
      visibleConversationItems({ runs: throughRuns, attempts: source.attempts }, turnItems),
    );
    const clearedRunIds = new Set(
      throughRuns.filter((run) => run.ordinal < boundary).map((run) => run.id),
    );
    return {
      // An unread tool row is hidden only with its run, and no run here is rolled back.
      items: items.filter((item) =>
        "unread" in item
          ? item.runId !== null && !clearedRunIds.has(item.runId)
          : visible.has(item),
      ),
      cleared: boundary > 0,
    };
  },
);

/** History `thread` shows from its fork ancestors, oldest first. Side chats inherit no rows. */
export const readInheritedHandoffItems = Effect.fn(
  "orchestrationV2.contextHandoff.readInheritedHandoffItems",
)(function* (projectionStore: ForkItemsStore, thread: OrchestrationV2AppThread) {
  const segments: Array<ReadonlyArray<HandoffHistoryItem>> = [];
  const seen = new Set([thread.id]);
  let current = thread;
  while (
    current.forkedFrom?.type === "run" &&
    current.lineage.sideChat !== true &&
    !seen.has(current.forkedFrom.threadId)
  ) {
    const { threadId, runId } = current.forkedFrom;
    seen.add(threadId);
    const source = yield* projectionStore
      .getThreadRecords(threadId, ["runs", "attempts"])
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
    const forkRun = source?.runs.find((run) => run.id === runId);
    if (source === null || forkRun === undefined) break;
    const own = yield* readOwnHistoryItems(projectionStore, source, forkRun, current);
    segments.unshift(own.items);
    if (own.cleared) break;
    current = source.thread;
  }
  if (current.contextForkSource != null) {
    const { items } = yield* readDelegatedForkHistory(projectionStore, current);
    segments.unshift(items);
  }
  return segments.flat();
});

/** What a portable fork from `throughRun` of `source` carries: inherited rows, then its own. */
export const readForkHistoryItems = Effect.fn(
  "orchestrationV2.contextHandoff.readForkHistoryItems",
)(function* (
  projectionStore: ForkItemsStore,
  source: ForkHistorySource,
  throughRun: Pick<OrchestrationV2Run, "ordinal">,
  fork: OrchestrationV2AppThread,
) {
  const own = yield* readOwnHistoryItems(projectionStore, source, throughRun, fork);
  if (own.cleared) return own.items;
  return [...(yield* readInheritedHandoffItems(projectionStore, source.thread)), ...own.items];
});

function summarizeDeltaItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
      return `- User: ${compactText(item.text)}`;
    case "assistant_message":
      return `- Assistant: ${compactText(item.text)}`;
    case "command_execution":
      return `- Command: ${compactText(item.input)}`;
    case "file_change":
      return `- File change: ${compactText(item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName)}`;
    case "handoff":
      return `- Handoff: ${compactText(item.summary ?? item.strategy)}`;
    default:
      return null;
  }
}

export function makeParentDigest(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "turnItems">,
): string {
  const { turnItems } = turnItemsSinceContextBoundary(projection);
  const allowed = visibleConversationItems(projection, turnItems).flatMap(
    (item) => sanitizeDelegatedItem(item) ?? [],
  );
  return allowed
    .slice(-16)
    .flatMap((item) => {
      if (item.type === "proposed_plan") return [`- Plan: ${compactText(item.markdown)}`];
      return summarizeDeltaItem(item) ?? [];
    })
    .join("\n");
}

const SIDE_CHAT_CONTEXT_MAX_CHARS = 8_000;

/** Oldest first; raw parent items are summarized only until the context cap is reached. */
export function makeSideChatContext(input: {
  readonly parentThreadId: ThreadId;
  readonly digest: ReadonlyArray<string | OrchestrationV2TurnItem>;
}): string {
  const framing =
    "You are in a side chat beside the main thread. The main thread may still be running in the same worktree. Answer the user's questions; do not continue or redo the main thread's task.";
  const header = "Main thread activity since this side chat's starting point:";
  const truncated = "- Earlier items truncated.";
  const footer = `Use hobotnica_thread_read on thread ${input.parentThreadId} to see the main thread's live state.`;
  const kept: Array<string> = [];
  let omitted = false;
  // The cap covers the whole block, so the fixed lines are reserved before any digest line.
  let remaining =
    SIDE_CHAT_CONTEXT_MAX_CHARS - [framing, "", header, truncated, "", footer].join("\n").length;
  for (let index = input.digest.length - 1; index >= 0; index--) {
    const item = input.digest[index]!;
    const line = typeof item === "string" ? item : summarizeDeltaItem(item);
    if (line === null) continue;
    if (line.length + 1 > remaining) {
      omitted = true;
      break;
    }
    kept.unshift(line);
    remaining -= line.length + 1;
  }
  return [
    framing,
    ...(kept.length === 0 ? [] : ["", header, ...(omitted ? [truncated] : []), ...kept]),
    "",
    footer,
  ].join("\n");
}

/** Side chat context is prepended to the provider prompt, never replayed as budgeted history. */
export const isSideChatContextHandoff = (handoff: OrchestrationV2ContextHandoff): boolean =>
  handoff.strategy === "manual_context" && handoff.transferId != null;

const makeContextHandoffService = Effect.fn("orchestrationV2.ContextHandoffService.layer")(
  function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const tokenCap = yield* handoffTokenCapConfig.pipe(
      Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
    );

    // Seats of one wave hand off the same pinned history (one cached items array), so the
    // portable selection and its rendered summary are built once per array.
    type PortableBody = {
      readonly coverage: string;
      readonly selected: ReturnType<typeof selectHistory>;
      readonly summaryText: string;
    };
    const HANDOFF_THREAD_PLACEHOLDER = "<hobotnica-handoff-thread>";
    const portableBodies = new WeakMap<
      ReadonlyArray<HandoffHistoryItem>,
      Map<string, PortableBody>
    >();
    const prepareProviderHandoff = Effect.fn(
      "orchestrationV2.contextHandoff.prepareProviderHandoff",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly sourceThreadId?: ThreadId;
      readonly targetRunId: RunId;
      readonly transferId: OrchestrationV2ContextHandoff["transferId"];
      readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
      readonly toProviderThreadId: ProviderThreadId;
      readonly fromProviderInstanceId: ProviderInstanceId;
      readonly toProviderInstanceId: ProviderInstanceId;
      readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
      readonly runs?: ReadonlyArray<OrchestrationV2Run>;
      readonly strategy: Extract<
        OrchestrationV2ContextHandoff["strategy"],
        "delta_since_target_last_seen" | "full_thread_summary"
      >;
      readonly items: ReadonlyArray<HandoffHistoryItem>;
      readonly createdAt: DateTime.Utc;
    }) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      const runsById = new Map(input.runs?.map((run) => [run.id, run]));
      const sourceThreadId = input.sourceThreadId ?? input.threadId;
      // Each seat's recovery instructions name its own thread, so the shared body is built with
      // a placeholder at least as long as the id (keeping the byte budget honest) and each seat
      // writes its own id in afterwards.
      const placeholder = HANDOFF_THREAD_PLACEHOLDER.padEnd(
        Math.ceil(Math.max(sourceThreadId.length, 1) / 16) * 16,
        "~",
      );
      const bodyKey = [
        placeholder,
        input.coveredRunOrdinals.from,
        input.coveredRunOrdinals.to,
        ...(input.runs ?? []).flatMap((run) => [
          run.id,
          run.status,
          run.usageLimitContinuationOfRunId === undefined ? "" : run.userMessageId,
        ]),
      ].join("\n");
      const unread = input.items.flatMap((item) => ("unread" in item ? [item] : []));
      // Items come oldest first, so a run's last unread row sets how far its coverage reaches.
      const omittedRuns = new Map(
        unread.flatMap((item) =>
          item.runId === null ? [] : [[item.runId, item.ordinal] as const],
        ),
      );
      const bodies = portableBodies.get(input.items) ?? new Map<string, PortableBody>();
      const body =
        bodies.get(bodyKey) ??
        (() => {
          const coverage = handoffCoverage({ ...input, threadId: placeholder });
          const selected = selectHistory({
            messages: input.items.flatMap((item) => {
              if ("unread" in item) return [];
              const message = historicalMessage(limitCommandOutput(item));
              if (message === null) return [];
              const run = item.runId === null ? undefined : runsById.get(item.runId);
              if (run === undefined) return [message];
              const usageLimitResume =
                run.usageLimitContinuationOfRunId !== undefined &&
                item.type === "user_message" &&
                item.messageId === run.userMessageId;
              return [
                {
                  ...message,
                  runStatus: run.status,
                  ...(usageLimitResume ? { usageLimitResume: true } : {}),
                },
              ];
            }),
            coverage,
            omittedItems: unread.length,
            budget: { tokens: tokenCap, bytes: DEFAULT_HANDOFF_BYTE_CAP },
          });
          return {
            coverage,
            selected,
            summaryText: renderHistory(selected.messages, selected.context),
          };
        })();
      bodies.set(bodyKey, body);
      portableBodies.set(input.items, bodies);
      const { selected } = body;
      const coverage = body.coverage.replaceAll(placeholder, sourceThreadId);
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: input.strategy,
        status: "ready",
        summaryMessageId: null,
        summaryText: body.summaryText.replaceAll(placeholder, sourceThreadId),
        history: {
          messages: selected.messages,
          coverage,
          omittedItems: selected.omittedItems,
          omittedItemIds: selected.omittedItemIds,
          ...(omittedRuns.size === 0
            ? {}
            : {
                omittedRuns: Array.from(omittedRuns, ([runId, throughOrdinal]) => ({
                  runId,
                  throughOrdinal,
                })),
              }),
        },
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    const prepareSideChatContext = Effect.fn(
      "orchestrationV2.contextHandoff.prepareSideChatContext",
    )(function* (input: Parameters<ContextHandoffServiceV2Shape["prepareSideChatContext"]>[0]) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: [],
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: [],
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: "manual_context",
        status: "ready",
        summaryMessageId: null,
        summaryText: makeSideChatContext({
          parentThreadId: input.parentThreadId,
          digest: input.parentItems,
        }),
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    return ContextHandoffServiceV2.of({
      prepareProviderHandoff,
      prepareSideChatContext,
    });
  },
);

export const layer: Layer.Layer<ContextHandoffServiceV2, never, IdAllocator.IdAllocatorV2> =
  Layer.effect(ContextHandoffServiceV2, makeContextHandoffService());
