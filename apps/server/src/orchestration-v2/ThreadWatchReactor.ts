// @effect-diagnostics-next-line nodeBuiltinImport:off - a synchronous digest of a few watch ids.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2UserInputQuestion,
  type ProviderThreadId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
  type TurnItemId,
} from "@hobotnica/contracts";
import {
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentHoldsCompletion,
  subagentResultForRun,
  subagentStopNotice,
} from "@hobotnica/provider-core/server/subagentProjection";
import {
  backgroundWorkHoldsCompletion,
  pullRequestWatchTasks,
  withoutPullRequestWatchTasks,
} from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@hobotnica/shared/orchestrationV2ThreadError";
import { formatThreadLink } from "@hobotnica/shared/threadLinks";
import { ACTIVE_RUN_STATUSES } from "@hobotnica/shared/wireConstants";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as KeyedLock from "../lib/KeyedLock.ts";
import { forkParked } from "../serverActivation.ts";
import { visibleThreadPullRequests } from "../sourceControl/threadPullRequests.ts";
import { isTerminalRunStatus, runContinuationParentId } from "./CommandPolicy.ts";
import { contextBoundaryOrdinal } from "./contextBoundary.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { monitorPullRequestStamps } from "./pullRequestWatchHelpers.ts";
import {
  defaultOperatorActionSummary,
  operatorActionSummaryForTurnItem,
} from "./projection/shellProjection.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";
import { truncateUtf8Head } from "./storageCaps.ts";
import * as ThreadWatchStore from "./ThreadWatchStore.ts";

export class ThreadWatchReactor extends Context.Service<
  ThreadWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Delivers whatever the watch owes now: its settlement, or its pending blockers. */
    readonly evaluateWatch: (watch: ThreadWatchStore.ThreadWatchRow) => Effect.Effect<void>;
  }
>()("hobotnica/orchestration-v2/ThreadWatchReactor") {}

const MAX_WAKE_BYTES = 4096;
const MAX_TITLE_BYTES = 160;
const MAX_PULL_REQUEST_BYTES = 1024;
const MIN_BODY_BYTES = 48;
const STREAM_RETRY_MIN_MS = 250;
const STREAM_RETRY_MAX_MS = 30_000;

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

const epochOf = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

/** When the watch stopped following its target; only an open one can take on more of its work. */
const endedAtOf = (watch: ThreadWatchStore.ThreadWatchRow) =>
  watch.state === "active" ? Infinity : epochOf(watch.updatedAt);

const wasRunning = (run: OrchestrationV2Run, at: number) =>
  run.startedAt !== null &&
  DateTime.toEpochMillis(run.startedAt) <= at &&
  (run.completedAt === null || at <= DateTime.toEpochMillis(run.completedAt));

/** Whether the run's wave or wake group has yet to settle, or to wake it with its notice. */
const owesWaveNotice = (
  { id, delegatedCompletion }: OrchestrationV2Run,
  barriers: ReadonlySet<string>,
) =>
  barriers.has(id) ||
  (delegatedCompletion?.disposition === "open" &&
    (delegatedCompletion.delivery?.waveNotice !== undefined ||
      (delegatedCompletion.pendingWaveNotices?.length ?? 0) > 0));

const titleOf = (thread: Pick<OrchestrationV2AppThread, "title"> | null) =>
  truncateUtf8Head(
    thread?.title.replace(/\s+/g, " ").trim() || "Untitled thread",
    MAX_TITLE_BYTES,
    "…",
  );

const outputText = (output: NonNullable<OrchestrationV2Run["output"]>) =>
  `Structured output: ${JSON.stringify(output.value)}`;

type SettledStatus = "completed" | "failed" | "interrupted" | "cancelled";

interface Settlement {
  readonly watch: ThreadWatchStore.ThreadWatchRow;
  /** The run whose outcome this reports: the watched one, or the last its own work woke. */
  readonly resultRunId: RunId;
  readonly title: string;
  readonly link: string;
  readonly status: SettledStatus;
  readonly pullRequests: ReadonlyArray<string>;
  /** What the thread returned, or why it has nothing to return. */
  readonly body: string | undefined;
  /** The turn item that holds the whole of a `body` the thread said. */
  readonly bodyItemId?: TurnItemId | undefined;
  /** The run whose structured output `body` shows. */
  readonly outputRunId?: RunId | undefined;
  /** Questions a settled thread can still be answered. */
  readonly openQuestionIds: ReadonlySet<RuntimeRequestId>;
}

type SettleOutcome =
  | "working"
  /** Settled, but its wake waits for the rest of its group or for the watcher's turn to end. */
  | "held"
  | "delivered";

const settledStatus = (status: OrchestrationV2Run["status"]): SettledStatus =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";

const notificationOutcome = (
  statuses: ReadonlyArray<SettledStatus>,
): OrchestrationV2Notification["outcome"] =>
  statuses.includes("failed")
    ? "failed"
    : statuses.every((status) => status === "completed")
      ? "completed"
      : "cancelled";

function pullRequestText(pullRequests: ReadonlyArray<string>, maxBytes: number): string {
  if (pullRequests.length === 0) return "";
  const render = (count: number) => {
    const omitted = pullRequests.length - count;
    const listed = pullRequests.slice(0, count).join(", ");
    return ` Pull requests: ${listed}${omitted === 0 ? "" : `${count === 0 ? "" : ", "}${omitted} more`}.`;
  };
  let count = pullRequests.length;
  while (count > 0 && byteLength(render(count)) > maxBytes) count -= 1;
  return byteLength(render(count)) > maxBytes ? "" : render(count);
}

/** Two watches can name one run, such as a launch and a message steered into it. */
function distinctResults(settlements: ReadonlyArray<Settlement>): ReadonlyArray<Settlement> {
  const seen = new Set<RunId>();
  return settlements.filter(({ resultRunId }) => {
    if (seen.has(resultRunId)) return false;
    seen.add(resultRunId);
    return true;
  });
}

/** The thread's name and pull requests in `render`, cut down until they fit in `maxBytes`. */
function fitHead(
  { link, title, pullRequests }: Pick<Settlement, "link" | "title" | "pullRequests">,
  maxBytes: number,
  render: (thread: string) => string,
): string {
  for (const thread of [link, `"${title}"`]) {
    const head = render(thread);
    const room = maxBytes - byteLength(head);
    if (room < 0) continue;
    return head + pullRequestText(pullRequests, Math.min(MAX_PULL_REQUEST_BYTES, room / 2));
  }
  return truncateUtf8Head(render(`"${title}"`), maxBytes, "…");
}

function settledText(results: ReadonlyArray<Settlement>): string {
  const settlement = results[0]!;
  if (results.length > 1) {
    return resultLines({
      heading: (maxBytes) => {
        const tail = ` Read more with hobotnica_thread_read, threadId ${settlement.watch.targetThreadId}.`;
        const head = fitHead(
          settlement,
          maxBytes - byteLength(tail),
          (thread) => `Watched thread ${thread} settled after ${results.length} watched runs.`,
        );
        return `${head}${tail}`;
      },
      overflow: (count) => `...and ${count} more runs.`,
      lines: results.map((result) => ({
        ...result,
        label: `Run ${result.watch.targetRunId}`,
        pullRequests: [],
      })),
    });
  }
  return resultText(settlement);
}

function groupText(wakeGroup: string, results: ReadonlyArray<Settlement>): string {
  const name = truncateUtf8Head(wakeGroup, 96, "…");
  const first = results[0]!;
  if (results.length === 1) return resultText(first, ` in wake group "${name}"`);
  const threads = new Set(results.map(({ watch }) => watch.targetThreadId)).size;
  return resultLines({
    heading: (maxBytes) => {
      if (threads > 1)
        return `All ${threads} watched threads in wake group "${name}" settled. Read more of one with hobotnica_thread_read.`;
      const tail = ` Read more with hobotnica_thread_read, threadId ${first.watch.targetThreadId}.`;
      const head = fitHead(
        { ...first, pullRequests: [] },
        maxBytes - byteLength(tail),
        (thread) => `Watched thread ${thread} in wake group "${name}" settled.`,
      );
      return `${head}${tail}`;
    },
    overflow: (count) => `...and ${count} more; find them with hobotnica_thread_list.`,
    lines: results.map((result) => ({
      ...result,
      label: threads === 1 ? `Run ${result.watch.targetRunId}` : result.link,
    })),
  });
}

/** One result with its Markdown intact, and the ids that read all of it in one call. */
function resultText(settlement: Settlement, group = ""): string {
  const { watch, title, status, body, bodyItemId, outputRunId } = settlement;
  const render = (thread: string) =>
    `Watched thread ${thread}${group} settled with status ${status}.`;
  // Only `hobotnica_thread_wait` returns a run's structured output.
  const [tool, part] =
    outputRunId !== undefined
      ? ["hobotnica_thread_wait", `, runId ${outputRunId}`]
      : ["hobotnica_thread_read", bodyItemId === undefined ? "" : `, itemId ${bodyItemId}`];
  const read = `Read more with ${tool}, threadId ${watch.targetThreadId}`;
  const kept = body === undefined ? 0 : Math.min(byteLength(body), MIN_BODY_BYTES) + 2;
  const headRoom = (tail: string) => MAX_WAKE_BYTES - byteLength(tail) - 2 - kept;
  // An id cut short finds nothing, and the thread's alone still leads to the result.
  const tail =
    byteLength(render(`"${title}"`)) <= headRoom(`${read}${part}.`)
      ? `${read}${part}.`
      : `${read}.`;
  const head = fitHead(settlement, headRoom(tail), render);
  const room = MAX_WAKE_BYTES - byteLength(head) - byteLength(tail) - 4;
  const said = body === undefined ? [] : [truncateUtf8Head(body, room)];
  return truncateUtf8Head([head, ...said, tail].join("\n\n"), MAX_WAKE_BYTES);
}

/** One line per result, each with an equal share of the wake's bytes. */
function resultLines(input: {
  readonly heading: (maxBytes: number) => string;
  readonly overflow: (count: number) => string;
  readonly lines: ReadonlyArray<
    Pick<Settlement, "status" | "pullRequests" | "body"> & { readonly label: string }
  >;
}): string {
  const { overflow } = input;
  let remaining = MAX_WAKE_BYTES - byteLength(overflow(input.lines.length)) - 2;
  const heading = truncateUtf8Head(input.heading(remaining), remaining, "…");
  remaining -= byteLength(heading);
  const share = Math.floor(remaining / input.lines.length) - 1;
  const lines: Array<string> = [];
  for (const { label, status, pullRequests, body } of input.lines) {
    let line = `- ${label}: ${status}.`;
    line += pullRequestText(pullRequests, Math.floor((share - byteLength(line)) / 2));
    const room = share - byteLength(line) - 1;
    if (body !== undefined && room >= MIN_BODY_BYTES) {
      line += ` ${truncateUtf8Head(body.replace(/\s+/g, " "), room, "…")}`;
    }
    if (byteLength(line) + 1 > remaining) break;
    remaining -= byteLength(line) + 1;
    lines.push(line);
  }
  const omitted = input.lines.length - lines.length;
  return [heading, ...lines, ...(omitted === 0 ? [] : [overflow(omitted)])].join("\n");
}

function inlineQuestions(
  input: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  maxBytes: number,
): { readonly text: string; readonly complete: boolean } {
  let complete = input.length > 0;
  const cut = (text: string, maxChars: number) => {
    if (text.length > maxChars) complete = false;
    return text.slice(0, maxChars);
  };
  const questions = input.map((question) => {
    if (question.initialAnswer !== undefined) complete = false;
    return {
      id: question.id,
      prompt: cut(question.question, 448),
      ...(question.multiSelect === true ? { multiSelect: true } : {}),
      ...(question.allowCustomAnswer === false ? { allowCustomAnswer: false } : {}),
      ...(question.required === false ? { required: false } : {}),
      options: question.options.map((option) => {
        if (option.preview !== undefined) complete = false;
        return {
          label: cut(option.label, 96),
          description: cut(option.description, 128),
          ...(option.value === undefined ? {} : { value: option.value }),
        };
      }),
    };
  });
  const serialize = () => JSON.stringify({ questions });
  while (questions.length > 0 && byteLength(serialize()) > maxBytes) {
    complete = false;
    const last = questions.at(-1)!;
    if (last.options.length > 0) last.options.pop();
    else questions.pop();
  }
  return { text: serialize(), complete };
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* ThreadWatchStore.ThreadWatchStore;
  const sink = yield* EventSink.EventSinkV2;
  const wakeGroups = yield* projections.wakeGroups;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  // Every wake of a watcher is decided and sent under its key, so a wake group settles once and a
  // blocker's wake stays ahead of its cancel.
  const watchers = yield* KeyedLock.make<ThreadId>();
  const continuations = yield* FiberMap.make<string>();

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const linkTo = (threadId: ThreadId, title: string) =>
    Effect.map(environment.getEnvironmentId, (environmentId) =>
      formatThreadLink({ environmentId, threadId }, title),
    );

  const wake = Effect.fnUntraced(function* (input: {
    readonly watcherThreadId: ThreadId;
    readonly key: string;
    readonly text: string;
    readonly notification: OrchestrationV2Notification;
  }) {
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:thread-watch:${input.key}`),
      threadId: input.watcherThreadId,
      messageId: MessageId.make(`message:thread-watch:${input.key}`),
      text: input.text,
      notification: input.notification,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  // Keyed by watcher, not watch: however many watches reach a request, its watcher hears of it once.
  const blockerKey = (watcherThreadId: ThreadId, requestId: string) =>
    `blocked:${watcherThreadId}:${requestId}`;

  /** Blocker wakes the watcher has not started reading. */
  const queuedBlockerWakes = Effect.fnUntraced(function* (watcherThreadId: ThreadId) {
    const { runs } = yield* projections.getThreadRecords(watcherThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const prefix = `message:thread-watch:${blockerKey(watcherThreadId, "")}`;
    return runs.flatMap((run) =>
      run.userMessageId.startsWith(prefix)
        ? [{ run, requestId: run.userMessageId.slice(prefix.length) }]
        : [],
    );
  });

  const cancelBlockerWakes = Effect.fnUntraced(function* (
    wakes: Effect.Success<ReturnType<typeof queuedBlockerWakes>>,
  ) {
    for (const { run, requestId } of wakes) {
      yield* engine
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(
            `server:thread-watch-cancel:${blockerKey(run.threadId, requestId)}`,
          ),
          threadId: run.threadId,
          runId: run.id,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("cancelling a thread watch blocker wake failed", {
              watcherThreadId: run.threadId,
              requestId,
              cause,
            }),
          ),
        );
    }
  });

  /**
   * Cancels the unread blocker wakes about the watch's target that neither `open` nor another watch
   * on that thread still names: each watch only knows its own mission's blockers. Reads the queue
   * rather than `notifiedBlockerIds`, which misses a wake sent right before a crash.
   */
  const cancelStaleBlockerWakes = Effect.fnUntraced(function* (
    watch: ThreadWatchStore.ThreadWatchRow,
    open: ReadonlySet<string>,
  ) {
    const stale = (yield* queuedBlockerWakes(watch.watcherThreadId)).filter(
      ({ requestId }) => !open.has(requestId),
    );
    if (stale.length === 0) return;
    const messages = yield* projections.getMessagesById(
      watch.watcherThreadId,
      stale.map(({ run }) => run.userMessageId),
    );
    const aboutTarget = stale.filter(({ run }) => {
      const source = messages.get(run.userMessageId)?.notification?.source;
      return source?.kind === "thread_watch" && source.targetThreadId === watch.targetThreadId;
    });
    if (aboutTarget.length === 0) return;
    const openElsewhere = new Set<string>();
    for (const other of yield* store.listActiveByWatcher(watch.watcherThreadId)) {
      if (
        other.watchId === watch.watchId ||
        other.targetThreadId !== watch.targetThreadId ||
        !other.notifyOnBlocked
      )
        continue;
      const settlement = yield* settlementOf(other);
      const requestIds =
        settlement?.openQuestionIds ??
        (yield* pendingRequests(other)).map(({ requestId }) => requestId);
      for (const requestId of requestIds) openElsewhere.add(requestId);
    }
    yield* cancelBlockerWakes(aboutTarget.filter(({ requestId }) => !openElsewhere.has(requestId)));
  });

  // Mirrors ThreadManagementService's owed output: a run that ended without its result still owes
  // it until a newer run is asked for one or the conversation starts afresh.
  const owesOutput = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    if (
      run.outputSchema === undefined ||
      run.delegatedTaskId !== undefined ||
      run.status !== "completed" ||
      run.output !== undefined
    ) {
      return false;
    }
    const later = runs.filter((candidate) => candidate.ordinal > run.ordinal);
    if (
      later.some(
        (candidate) =>
          candidate.outputSchema !== undefined &&
          candidate.delegatedTaskId === undefined &&
          candidate.status !== "queued" &&
          !cancelledBeforeStart(candidate),
      )
    ) {
      return false;
    }
    return (yield* nextContextBoundary(run, runs)) === undefined;
  });

  /** Ordinal of the first run after `run` that started the conversation afresh. */
  const nextContextBoundary = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const fresh = runs
      .filter((candidate) => candidate.ordinal > run.ordinal && candidate.freshContext === true)
      .toSorted((left, right) => left.ordinal - right.ordinal);
    if (fresh.length === 0) return undefined;
    const { turnItems } = yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
      turnItemRunIds: fresh.map((candidate) => candidate.id),
    });
    return fresh.find((candidate) => contextBoundaryOrdinal({ runs: [candidate], turnItems }) > 0)
      ?.ordinal;
  });

  /** Ordinal of the run that started the conversation `run` belongs to, or 0 for the thread's first. */
  const previousContextBoundary = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    // A scheduled run opens a side conversation that nothing before it belongs to.
    if (run.freshContext === true) return run.ordinal;
    const fresh = runs.filter(
      (candidate) => candidate.ordinal < run.ordinal && candidate.freshContext === true,
    );
    if (fresh.length === 0) return 0;
    const { turnItems } = yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
      turnItemRunIds: fresh.map((candidate) => candidate.id),
    });
    return contextBoundaryOrdinal({ runs: fresh, turnItems });
  });

  /**
   * The runs that carry on the watched one: its continuations, its watcher's unwatched addenda, and
   * the wakes from work it started or, for `predecessors`, took over unfinished. The thread may run
   * other missions before, between and after them, up to the next conversation at `boundary`.
   */
  const missionRuns = Effect.fnUntraced(function* (input: {
    readonly watch: ThreadWatchStore.ThreadWatchRow;
    readonly chain: ReadonlyArray<OrchestrationV2Run>;
    readonly records: {
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
      readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
    };
    readonly predecessors: ReadonlySet<RunId>;
    readonly boundary: number;
    readonly inConversation: (run: OrchestrationV2Run) => boolean;
    readonly madeBy: (at: number, made: (run: OrchestrationV2Run) => boolean) => boolean;
  }) {
    const { chain, records, predecessors, boundary, inConversation, madeBy } = input;
    const { watcherThreadId } = input.watch;
    const mission = new Set(chain.map((run) => run.id));
    const first = chain[0]!;
    const later = records.runs
      .filter((run) => run.ordinal > first.ordinal && run.ordinal < boundary)
      .toSorted((left, right) => left.ordinal - right.ordinal);
    const beganAt = DateTime.toEpochMillis(first.requestedAt);
    // A pull request watch names no run either.
    const startedInMission = (at: number) =>
      madeBy(at, (run) => mission.has(run.id) || predecessors.has(run.id));
    // Watches and sent messages name no run, so when they were made tells which one made them.
    const madeAt = (at: number) => {
      const makers = records.runs.filter((run) => wasRunning(run, at));
      return makers.length === 0 ? at >= beganAt : makers.some((run) => mission.has(run.id));
    };
    const ownWatches = yield* Effect.cached(store.listByWatcher(first.threadId));
    const sentTo = new Map<ThreadId, ReadonlyArray<number>>();
    const messagesSentTo = Effect.fnUntraced(function* (threadId: ThreadId) {
      const known = sentTo.get(threadId);
      if (known !== undefined) return known;
      const { messages } = yield* projections
        .getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] })
        .pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed({ messages: [] }),
          }),
        );
      const sent = messages.flatMap((message) =>
        message.senderThreadId === first.threadId
          ? [DateTime.toEpochMillis(message.createdAt)]
          : [],
      );
      sentTo.set(threadId, sent);
      return sent;
    });
    /**
     * Whether the mission made the watch, or took it over by giving more work to a thread this one
     * already watched: that watch then reports the mission's work too.
     */
    const madeWatch = Effect.fnUntraced(function* (watch: ThreadWatchStore.ThreadWatchRow) {
      const createdAt = epochOf(watch.createdAt);
      if (madeAt(createdAt)) return true;
      const endedAt = endedAtOf(watch);
      if (endedAt < beganAt || !madeBy(createdAt, inConversation)) return false;
      const gaveWork = (at: number) => at >= createdAt && at <= endedAt && madeAt(at);
      return (
        (yield* ownWatches).some(
          (other) =>
            other.targetThreadId === watch.targetThreadId && gaveWork(epochOf(other.createdAt)),
        ) || (yield* messagesSentTo(watch.targetThreadId)).some(gaveWork)
      );
    });
    /** Whether a wake from this thread's watches reports one the mission has a part in. */
    const ownsWatchWake = Effect.fnUntraced(function* (
      source: Extract<OrchestrationV2Notification["source"], { readonly kind: "thread_watch" }>,
    ) {
      const watches = yield* ownWatches;
      const named = watches.find((watch) => watch.watchId === source.watchId);
      if (named === undefined) return false;
      if (yield* madeWatch(named)) return true;
      if (source.eventKind !== "settled") return false;
      // A wake for a group, or for a thread's ungrouped watches, names one of the watches it
      // reports, and they all left `active` in the same write.
      for (const member of watches) {
        if (
          member.wakeGroup === named.wakeGroup &&
          (named.wakeGroup !== null || member.targetThreadId === named.targetThreadId) &&
          member.state === named.state &&
          member.updatedAt === named.updatedAt &&
          (yield* madeWatch(member))
        )
          return true;
      }
      return false;
    });
    const watcherWatches = yield* Effect.cached(
      Effect.map(store.listByWatcher(watcherThreadId), (watches) =>
        watches.flatMap((other) => {
          if (other.targetThreadId !== first.threadId) return [];
          const target = records.runs.find((run) => run.id === other.targetRunId);
          // A queued message steered into another run took its watch along.
          const heldBy = records.messages.find((message) => message.id === target?.userMessageId);
          const run = records.runs.find((candidate) => candidate.id === heldBy?.runId) ?? target;
          return run === undefined ? [] : [{ run, endedAt: endedAtOf(other) }];
        }),
      ),
    );
    /**
     * Whether the watcher sent the run without a watch of its own, so that this one reports it. A
     * watch the watcher made on a later run reports whatever was sent while that one was open.
     */
    const isAddendum = Effect.fnUntraced(function* (
      run: OrchestrationV2Run,
      prompt: OrchestrationV2ConversationMessage | undefined,
    ) {
      if (prompt?.senderThreadId !== watcherThreadId || !inConversation(run)) return false;
      const requestedAt = DateTime.toEpochMillis(run.requestedAt);
      return !(yield* watcherWatches).some(
        (other) =>
          other.run.id === run.id ||
          (!mission.has(other.run.id) &&
            other.run.ordinal > first.ordinal &&
            other.run.ordinal < run.ordinal &&
            other.endedAt >= requestedAt),
      );
    });
    const addenda: Array<OrchestrationV2Run> = [];
    // A background task's wake names no run either; it belongs to the last turn that was no wake.
    let lastTurnOnMission = true;
    for (const run of later) {
      if (mission.has(run.id)) continue;
      const messages = records.messages.filter((message) => message.runId === run.id);
      let owned = false;
      const continued = runContinuationParentId(run);
      if (continued !== undefined) {
        owned = mission.has(continued);
      } else {
        const prompt = messages.find((message) => message.id === run.userMessageId);
        for (const { notification, delegatedCompletion } of messages) {
          const pullRequests = monitorPullRequestStamps(notification?.source);
          owned ||=
            delegatedCompletion !== undefined
              ? mission.has(delegatedCompletion.parentRunId) ||
                predecessors.has(delegatedCompletion.parentRunId)
              : notification?.source.kind === "thread_watch"
                ? yield* ownsWatchWake(notification.source)
                : pullRequests.length > 0
                  ? pullRequests.some((stamp) => startedInMission(epochOf(stamp.watchStartedAt)))
                  : notification !== undefined && lastTurnOnMission;
        }
        if (prompt?.notification === undefined && prompt?.delegatedCompletion === undefined) {
          if (yield* isAddendum(run, prompt)) {
            owned = true;
            addenda.push(run);
          }
          lastTurnOnMission = owned;
        }
      }
      if (owned) mission.add(run.id);
    }
    return { runIds: mission, addenda, madeWatch, startedInMission };
  });

  /**
   * The watched run and its restart continuations, in order. Steering a queued message into another
   * run cancels its own run and moves the message, so the run that holds it now is the watched one.
   */
  const watchedChain = Effect.fnUntraced(function* (watch: ThreadWatchStore.ThreadWatchRow) {
    const { targetThreadId } = watch;
    const seen = new Set<RunId>();
    let runId = watch.targetRunId;
    while (true) {
      const { runs } = yield* projections.getThreadRecords(targetThreadId, ["runs"], {
        runIds: [runId],
        includeRestartContinuations: true,
      });
      const run = runs.at(-1);
      if (run?.status !== "cancelled") return runs;
      seen.add(runId).add(run.id);
      const message = (yield* projections.getMessagesById(targetThreadId, [run.userMessageId])).get(
        run.userMessageId,
      );
      if (message === undefined || message.runId === null || seen.has(message.runId)) return runs;
      runId = message.runId;
    }
  });

  /**
   * The thread's records that belong to the watched runs' mission, up to the next conversation, and
   * in `others` the rest. A message sent into unfinished work joins it, so what earlier runs of the
   * same conversation left open when the mission began is its work too, though never its result.
   */
  const readMission = Effect.fnUntraced(function* (
    watch: ThreadWatchStore.ThreadWatchRow,
    chain: ReadonlyArray<OrchestrationV2Run>,
    barriers: ReadonlySet<string>,
  ) {
    const { targetThreadId } = watch;
    const thread = yield* projections.getThreadRecords(
      targetThreadId,
      ["runs", "messages", "subagents", "providerThreads", "runtimeRequests"],
      { messageRoles: ["user"], runtimeRequestStatuses: ["pending"] },
    );
    const first = chain[0]!;
    const start = yield* previousContextBoundary(first, thread.runs);
    const boundary = (yield* nextContextBoundary(chain.at(-1)!, thread.runs)) ?? Infinity;
    const boundaryAt = (ordinal: number, otherwise: number) => {
      const run = thread.runs.find((candidate) => candidate.ordinal === ordinal);
      return run === undefined
        ? otherwise
        : DateTime.toEpochMillis(run.startedAt ?? run.requestedAt);
    };
    const inConversation = (run: OrchestrationV2Run) =>
      run.ordinal >= start &&
      run.ordinal < boundary &&
      // Any other fresh run in between held a side conversation.
      (run.freshContext !== true || run.ordinal === start);
    /** Whether `made` accepts a run active at that time or, between runs, the conversation was on. */
    const madeBy = (at: number, made: (run: OrchestrationV2Run) => boolean) => {
      const makers = thread.runs.filter((run) => wasRunning(run, at));
      return makers.length === 0
        ? at >= boundaryAt(start, -Infinity) && at < boundaryAt(boundary, Infinity)
        : makers.some(made);
    };
    const awaitedPullRequests = (thread.thread.pullRequests ?? []).flatMap((link) =>
      pullRequestWatchTasks([link]).flatMap((task) =>
        task.awaited === true && link.watch !== undefined
          ? [{ task, startedAt: epochOf(link.watch.startedAt) }]
          : [],
      ),
    );
    const laterRunIds = new Set(
      thread.runs.flatMap(({ id, ordinal }) =>
        ordinal > first.ordinal && ordinal < boundary ? [id] : [],
      ),
    );
    const laterMessages = thread.messages.filter(
      ({ runId }) => runId !== null && laterRunIds.has(runId),
    );
    const wokenLater = new Set(
      laterMessages.flatMap(({ delegatedCompletion }) =>
        delegatedCompletion === undefined ? [] : [delegatedCompletion.parentRunId],
      ),
    );
    // Once its checks finish, only the wake still tells that a pull request was awaited.
    const pullRequestsStartedAt = [
      ...awaitedPullRequests.map(({ startedAt }) => startedAt),
      ...laterMessages.flatMap(({ notification }) =>
        monitorPullRequestStamps(notification?.source).map((stamp) =>
          epochOf(stamp.watchStartedAt),
        ),
      ),
    ];
    const beganAt = DateTime.toEpochMillis(first.requestedAt);
    const leftWork = (run: OrchestrationV2Run) =>
      owesWaveNotice(run, barriers) ||
      wokenLater.has(run.id) ||
      thread.subagents.some(
        (task) =>
          task.runId === run.id &&
          (subagentHoldsCompletion(task) ||
            (task.completedAt !== null && DateTime.toEpochMillis(task.completedAt) >= beganAt)),
      ) ||
      thread.providerThreads.some(({ pendingBackgroundTasks }) =>
        backgroundWorkHoldsCompletion(
          pendingBackgroundTasks?.filter((task) => task.runId === run.id) ?? [],
        ),
      ) ||
      pullRequestsStartedAt.some((startedAt) => wasRunning(run, startedAt));
    const predecessors = new Set(
      thread.runs.flatMap((run) =>
        inConversation(run) &&
        run.ordinal < first.ordinal &&
        run.status !== "rolled_back" &&
        leftWork(run)
          ? [run.id]
          : [],
      ),
    );
    const { runIds, addenda, madeWatch, startedInMission } = yield* missionRuns({
      watch,
      chain,
      records: thread,
      predecessors,
      boundary,
      inConversation,
      madeBy,
    });
    const workRunIds = new Set([...runIds, ...predecessors]);
    // Records that name no run could be this mission's, so they stay.
    const inMission = (runId: RunId | null | undefined) => runId == null || workRunIds.has(runId);
    const { nodes } =
      thread.runtimeRequests.length === 0
        ? { nodes: [] }
        : yield* projections.getThreadRecords(targetThreadId, ["nodes"], {
            nodeIds: thread.runtimeRequests.map(({ nodeId }) => nodeId),
          });
    const nodeRunIds = new Map(nodes.map((node) => [node.id, node.runId]));
    const servesMission = (providerThreadId: ProviderThreadId) => {
      const users = [...thread.runs, ...thread.subagents].filter(
        (user) => user.providerThreadId === providerThreadId,
      );
      return (
        users.length === 0 ||
        users.some((user) => inMission("ordinal" in user ? user.id : user.runId))
      );
    };
    const recordsOf = (
      ours: boolean,
      providerThreads: ReadonlyArray<(typeof thread.providerThreads)[number]>,
    ) => ({
      messages: thread.messages,
      subagents: thread.subagents.filter((task) => inMission(task.runId) === ours),
      providerThreads: providerThreads.map(({ id, pendingBackgroundTasks }) => {
        const serves = servesMission(id);
        return {
          pendingBackgroundTasks: pendingBackgroundTasks?.filter(
            (task) => (serves && inMission(task.runId)) === ours,
          ),
        };
      }),
    });
    const own = recordsOf(true, thread.providerThreads);
    return {
      ...own,
      providerThreads: [
        ...own.providerThreads,
        {
          pendingBackgroundTasks: awaitedPullRequests.flatMap(({ task, startedAt }) =>
            startedInMission(startedAt) ? [task] : [],
          ),
        },
      ],
      /** The watched run and what carried it on: only these can hold the mission's result. */
      runs: thread.runs.filter(({ id }) => runIds.has(id)),
      /** Those, and the earlier runs whose unfinished work the mission waits for. */
      workRuns: thread.runs.filter(({ id }) => workRunIds.has(id)),
      others: {
        // `delegatedTaskResultPending` leaves pull request watches out, so they explain nothing.
        ...recordsOf(false, withoutPullRequestWatchTasks(thread.providerThreads)),
        runs: thread.runs.filter(({ id }) => !workRunIds.has(id)),
      },
      /** Every run of the thread, whichever mission it belongs to. */
      threadRuns: thread.runs,
      /** The runs of the watcher's own later messages, in order. */
      addenda,
      madeWatch,
      /** Pending ones only. */
      runtimeRequests: thread.runtimeRequests.filter(({ nodeId }) =>
        inMission(nodeRunIds.get(nodeId)),
      ),
    };
  });

  /** Runs of the thread that started a wave or wake group which has not settled yet. */
  const barrierRunIds = Effect.fnUntraced(function* (threadId: ThreadId) {
    const waves = yield* sink.waves?.active(threadId) ?? Effect.succeed([]);
    const groups = yield* wakeGroups.outstanding(threadId);
    return new Set<string>([...waves, ...groups].map((barrier) => barrier.parent_run_id));
  });

  /** The watches the thread made that still run, except any that leads back to its own watcher. */
  const outgoingWatches = Effect.fnUntraced(function* (watch: ThreadWatchStore.ThreadWatchRow) {
    const outgoing = yield* store.listActiveByWatcher(watch.targetThreadId);
    if (outgoing.length === 0) return [];
    const active = yield* store.listActive();
    // Threads that watch each other, however indirectly, must not wait for one another.
    return outgoing.filter((own) => {
      const reached = new Set<ThreadId>([own.targetThreadId]);
      for (const threadId of reached) {
        for (const next of active) {
          if (next.watcherThreadId === threadId) reached.add(next.targetThreadId);
        }
      }
      return !reached.has(watch.watcherThreadId);
    });
  });

  // Declining a restart continuation emits no event, so its watch is rechecked from here.
  const recheckAfterContinuation = (
    watch: ThreadWatchStore.ThreadWatchRow,
    run: OrchestrationV2Run,
  ) =>
    FiberMap.run(continuations, `${watch.watchId}:${run.id}`, { onlyIfMissing: true })(
      engine
        .awaitRestartContinuation(run)
        .pipe(Effect.andThen(Effect.suspend(() => evaluateWatch(watch)))),
    ).pipe(Effect.asVoid);

  /** What the target came to, or undefined while it still has work. */
  const settlementOf = Effect.fn("ThreadWatchReactor.settlementOf")(function* (
    watch: ThreadWatchStore.ThreadWatchRow,
  ) {
    const { targetThreadId } = watch;
    const target = yield* projections.findThread(targetThreadId);
    const title = titleOf(target);
    const base = {
      watch,
      resultRunId: watch.targetRunId,
      title,
      link: yield* linkTo(targetThreadId, title),
      pullRequests: visibleThreadPullRequests(target?.pullRequests ?? []).map(
        (link) => `${link.url} (${link.snapshot?.state ?? "state unknown"})`,
      ),
      openQuestionIds: new Set<RuntimeRequestId>(),
    };
    const cancelled = (body: string): Settlement => ({ ...base, status: "cancelled", body });
    if (target === null || target.deletedAt !== null) {
      return cancelled("Target thread was deleted.");
    }

    const chain = yield* watchedChain(watch);
    const run = chain.at(-1);
    if (run === undefined) return cancelled("The watched run is no longer in the thread.");
    if (!isTerminalRunStatus(run.status)) return undefined;
    if (yield* engine.restartContinuationPending(run)) {
      yield* recheckAfterContinuation(watch, run);
      return undefined;
    }

    // Read before the records: whatever ends in between has left its wake in them.
    const outgoing = yield* outgoingWatches(watch);
    const barriers = yield* barrierRunIds(targetThreadId);
    // Read after the continuation check: a continuation commits its run before its effect settles.
    const mission = yield* readMission(watch, chain, barriers);
    // A continuation that started since the first read brings its own events.
    if (mission.threadRuns.some((candidate) => candidate.restartContinuationOfRunId === run.id)) {
      return undefined;
    }
    for (const own of outgoing) {
      if (yield* mission.madeWatch(own)) return undefined;
    }
    for (const asked of [run, ...mission.addenda]) {
      if (yield* owesOutput(asked, mission.threadRuns)) return undefined;
    }
    const progress = delegatedTaskProgress(mission);
    const rolledBack =
      progress.resultRun === undefined &&
      mission.runs.every((candidate) => isTerminalRunStatus(candidate.status));
    if (!rolledBack && progress.state !== "result_available") return undefined;
    let undecided: OrchestrationV2Run | undefined;
    if (
      yield* engine.delegatedTaskResultPending(targetThreadId, undefined, (pending) => {
        undecided = pending;
      })
    ) {
      // That answer covers the whole thread, so work another mission still has explains it.
      const owesNotice = (candidate: OrchestrationV2Run) => owesWaveNotice(candidate, barriers);
      const { others } = mission;
      const othersWork =
        others.runs.some((other) => other.id === undecided?.id || owesNotice(other)) ||
        (others.runs.length > 0 && delegatedTaskProgress(others).state !== "result_available");
      if (!othersWork || mission.workRuns.some(owesNotice)) {
        if (undecided !== undefined) yield* recheckAfterContinuation(watch, undecided);
        return undefined;
      }
    }

    const monitorRunIds = monitorUpdateRunIds(mission.messages);
    const resultRun = mission.runs
      .filter(
        (candidate) =>
          candidate.startedAt !== null &&
          candidate.status !== "rolled_back" &&
          !monitorRunIds.has(candidate.id) &&
          runRanAfter(candidate, run),
      )
      .reduce((latest, candidate) => (runRanAfter(candidate, latest) ? candidate : latest), run);
    if (resultRun !== run && (yield* engine.restartContinuationPending(resultRun))) {
      yield* recheckAfterContinuation(watch, resultRun);
      return undefined;
    }
    // The wake answers the watcher's last message, so a result submitted before that one is stale.
    const askedAt = mission.addenda.reduce(
      (latest, { startedAt, status }) =>
        startedAt === null || status === "rolled_back"
          ? latest
          : Math.max(latest, DateTime.toEpochMillis(startedAt)),
      -Infinity,
    );
    const outputRun = [...mission.addenda.toReversed(), run, resultRun].find(
      ({ output }) => output !== undefined && epochOf(output.submittedAt) >= askedAt,
    );
    const output = outputRun?.output;
    const reportRunIds = [
      resultRun.id,
      ...delegatedTaskReportRuns(mission, resultRun).map((report) => report.id),
    ];
    const reports =
      output === undefined
        ? yield* projections.getThreadRecords(targetThreadId, ["messages", "turnItems"], {
            messageRoles: ["assistant"],
            messageRunIds: reportRunIds,
            turnItemRunIds: reportRunIds,
            turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
          })
        : undefined;
    let body: string | undefined;
    let bodyItemId: TurnItemId | undefined;
    if (output !== undefined) {
      body = outputText(output);
    } else if (reports !== undefined) {
      const result = subagentResultForRun(
        {
          runs: mission.runs,
          messages: [...mission.messages, ...reports.messages],
          turnItems: reports.turnItems,
          providerTurns: [],
        },
        resultRun,
      );
      if (
        result.messageId !== null ||
        result.turnItemId !== null ||
        subagentStopNotice(reports, resultRun) !== undefined
      ) {
        body = `Final message: ${result.text}`;
        bodyItemId = result.turnItemId ?? undefined;
      }
    }
    return {
      ...base,
      resultRunId: resultRun.id,
      status: settledStatus(resultRun.status),
      body,
      bodyItemId,
      outputRunId: outputRun?.id,
      openQuestionIds: new Set(
        mission.runtimeRequests.flatMap((request) =>
          request.responseCapability.type === "message" ? [request.id] : [],
        ),
      ),
    } satisfies Settlement;
  });

  const deliverSettled = Effect.fnUntraced(function* (settlements: ReadonlyArray<Settlement>) {
    const { watch, title } = settlements[0]!;
    const results = distinctResults(settlements);
    const statuses = results.map(({ status }) => status);
    yield* wake({
      watcherThreadId: watch.watcherThreadId,
      key:
        settlements.length === 1
          ? `settled:${watch.watchId}`
          : `settled:${watch.watcherThreadId}:${membersKey(settlements)}`,
      text: settledText(results),
      notification: {
        source: {
          kind: "thread_watch",
          watchId: watch.watchId,
          targetThreadId: watch.targetThreadId,
          eventKind: "settled",
        },
        outcome: notificationOutcome(statuses),
        summary: `Thread "${title}" ${new Set(statuses).size === 1 ? statuses[0]! : "settled"}`,
      },
    });
    yield* store.markManyDelivered(
      settlements.map((settlement) => settlement.watch.watchId),
      yield* nowIso,
    );
  });

  const membersKey = (settlements: ReadonlyArray<Settlement>) =>
    NodeCrypto.createHash("sha256")
      .update(
        settlements
          .map(({ watch }) => watch.watchId)
          .toSorted()
          .join("\n"),
      )
      .digest("hex")
      .slice(0, 16);

  const deliverGroup = Effect.fnUntraced(function* (
    wakeGroup: string,
    settlements: ReadonlyArray<Settlement>,
  ) {
    const first = settlements[0]!.watch;
    const results = distinctResults(settlements);
    const statuses = results.map(({ status }) => status);
    const targetThreadIds = [...new Set(settlements.map(({ watch }) => watch.targetThreadId))];
    yield* wake({
      watcherThreadId: first.watcherThreadId,
      key: `group:${first.watcherThreadId}:${wakeGroup}:${membersKey(settlements)}`,
      text: groupText(wakeGroup, results),
      notification: {
        source: {
          kind: "thread_watch",
          watchId: first.watchId,
          wakeGroup,
          targetThreadId: first.targetThreadId,
          eventKind: "settled",
          targetThreadIds,
        },
        outcome: notificationOutcome(statuses),
        summary:
          targetThreadIds.length === 1
            ? `Thread "${results[0]!.title}" ${new Set(statuses).size === 1 ? statuses[0]! : "settled"}`
            : `${targetThreadIds.length} watched threads settled`,
      },
    });
    yield* store.markGroupSettledDelivered(
      first.watcherThreadId,
      wakeGroup,
      settlements.map(({ watch }) => watch.watchId),
      yield* nowIso,
    );
  });

  /**
   * The settlement, with the watcher's queue brought up to date for it. This runs before any wake
   * is sent: sending one can start queued work, and that must not be a blocker that is gone.
   */
  const settledMember = Effect.fnUntraced(function* (watch: ThreadWatchStore.ThreadWatchRow) {
    const settlement = yield* settlementOf(watch);
    if (settlement === undefined) return undefined;
    yield* cancelStaleBlockerWakes(watch, settlement.openQuestionIds);
    for (const requestId of settlement.openQuestionIds) {
      yield* notifyBlocker(watch, watch.targetThreadId, requestId);
    }
    return settlement;
  });

  const canWake = Effect.fnUntraced(function* (watcherThreadId: ThreadId) {
    const watcher = yield* projections.findThread(watcherThreadId);
    return watcher !== null && watcher.deletedAt === null && watcher.archivedAt === null;
  });

  const settle = Effect.fnUntraced(function* (
    watch: ThreadWatchStore.ThreadWatchRow,
  ): Effect.fn.Return<SettleOutcome, Effect.Error<ReturnType<typeof settledMember>>> {
    const settlement = yield* settledMember(watch);
    if (settlement === undefined) return "working";
    const { watcherThreadId, targetThreadId, wakeGroup } = watch;
    if (wakeGroup === null) {
      const settlements = [settlement];
      for (const other of yield* store.listActiveByWatcher(watcherThreadId)) {
        if (
          other.watchId === watch.watchId ||
          other.targetThreadId !== targetThreadId ||
          other.wakeGroup !== null
        )
          continue;
        const settled = yield* settledMember(other);
        if (settled !== undefined) settlements.push(settled);
      }
      if (!(yield* canWake(watcherThreadId))) return "held";
      yield* deliverSettled(settlements);
      return "delivered";
    }
    // The watcher's turn may still be adding members; `handle` returns here once it ends.
    const { runs } = yield* projections.getThreadRecords(watcherThreadId, ["runs"], {
      runStatuses: ACTIVE_RUN_STATUSES,
    });
    if (runs.length > 0) return "held";
    const settlements: Array<Settlement> = [];
    for (const member of yield* store.listByWatcherGroup(watcherThreadId, wakeGroup)) {
      if (member.state !== "active") continue;
      const settled = member.watchId === watch.watchId ? settlement : yield* settledMember(member);
      if (settled === undefined) return "held";
      settlements.push(settled);
    }
    // Dispatch accepts a message to a deleted thread, and reading a large group takes a while.
    if (settlements.length === 0 || !(yield* canWake(watcherThreadId))) return "held";
    yield* deliverGroup(wakeGroup, settlements);
    return "delivered";
  });

  const notifyBlocker = Effect.fnUntraced(function* (
    watch: ThreadWatchStore.ThreadWatchRow,
    sourceThreadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    if (!watch.notifyOnBlocked) return;
    const request = yield* projections.getRuntimeRequest(sourceThreadId, requestId);
    if (request?.status !== "pending") return;
    const isTarget = sourceThreadId === watch.targetThreadId;
    // The delegating thread is already woken for its own task's question, and only one may answer.
    if (!isTarget && request.kind === "user_input") return;
    const alike = (yield* store.listActiveByWatcher(watch.watcherThreadId)).filter(
      (other) => other.targetThreadId === watch.targetThreadId && other.notifyOnBlocked,
    );
    const untold = alike.filter((other) => !other.notifiedBlockerIds.includes(requestId));
    if (untold.length === 0) return;
    if (untold.length === alike.length) {
      const target = yield* projections.findThread(watch.targetThreadId);
      if (target === null || target.deletedAt !== null) return;
      const title = titleOf(target);
      const targetLink = yield* linkTo(target.id, title);
      const source = isTarget ? target : yield* projections.findThread(sourceThreadId);
      const text = yield* blockerText({
        request,
        sourceThreadId,
        subject: isTarget
          ? `Watched thread ${targetLink}`
          : `Subagent ${yield* linkTo(sourceThreadId, titleOf(source))} of watched thread ${targetLink}`,
      });
      yield* wake({
        watcherThreadId: watch.watcherThreadId,
        key: blockerKey(watch.watcherThreadId, request.id),
        text,
        notification: {
          source: {
            kind: "thread_watch",
            watchId: watch.watchId,
            ...(watch.wakeGroup !== null && watch.wakeGroup.trim().length > 0
              ? { wakeGroup: watch.wakeGroup }
              : {}),
            targetThreadId: watch.targetThreadId,
            eventKind: "blocked",
            requestId: request.id,
            requestKind: request.kind,
          },
          outcome: "updated",
          summary:
            request.kind === "user_input"
              ? `Thread "${title}" has a question`
              : `Thread "${title}" needs ${request.kind === "auth_refresh" ? "sign-in" : "approval"}`,
        },
      });
    }
    for (const other of untold) {
      yield* store.recordNotifiedBlocker(other.watchId, request.id, yield* nowIso);
    }
  });

  const blockerText = Effect.fnUntraced(function* (input: {
    readonly request: OrchestrationV2RuntimeRequest;
    readonly sourceThreadId: ThreadId;
    readonly subject: string;
  }) {
    const { request, sourceThreadId, subject } = input;
    const { turnItems } = yield* projections.getThreadRecords(sourceThreadId, ["turnItems"], {
      turnItemTypes: ["user_input_request", "approval_request"],
      turnItemNodeIds: [request.nodeId],
    });
    const item = turnItems.find(
      (candidate) =>
        (candidate.type === "user_input_request" || candidate.type === "approval_request") &&
        candidate.requestId === request.id,
    );
    const stale = "If it is no longer pending, it was answered or dismissed.";
    if (request.kind !== "user_input") {
      const need = request.kind === "auth_refresh" ? "a new sign-in" : "approval";
      const summary = operatorActionSummaryForTurnItem(
        item ?? null,
        defaultOperatorActionSummary("approval", request.kind),
      );
      return truncateUtf8Head(
        `${subject} is blocked until a person gives it ${need} (requestId ${request.id}, kind ${request.kind}): ${summary}\n\nThis requires human action in Cockpit or Triage. Never try to approve it yourself: tell the user what is waiting. ${stale}`,
        MAX_WAKE_BYTES,
      );
    }
    const situation =
      request.responseCapability.type === "message"
        ? "asked a question and is still working"
        : "is blocked on a question and cannot continue until it is answered";
    const lead = `${subject} ${situation} (requestId ${request.id}).`;
    const target = `threadId ${sourceThreadId}, requestId ${request.id}`;
    const answer = `Answer with hobotnica_pending_request action respond, ${target}, and answers mapping each question id to a string (or string[] for multiSelect) only when the user's instructions make the answer clear; otherwise ask the user, then answer it. ${stale}`;
    const readFirst = `The inline questions are incomplete. Read the full request first with hobotnica_pending_request action read, ${target}. `;
    const questions = inlineQuestions(
      item?.type === "user_input_request" ? item.questions : [],
      MAX_WAKE_BYTES - byteLength(lead) - byteLength(readFirst) - byteLength(answer) - 4,
    );
    return truncateUtf8Head(
      `${lead}\n\n${questions.text}\n\n${questions.complete ? "" : readFirst}${answer}`,
      MAX_WAKE_BYTES,
    );
  });

  /**
   * Runs `act` on the live watch under its watcher's lock; one watch's failure is only its own.
   * `act` returns whether it ended a watch, which can settle whoever watches this watcher.
   */
  const withWatch = <E>(
    { watchId, watcherThreadId }: ThreadWatchStore.ThreadWatchRow,
    act: (watch: ThreadWatchStore.ThreadWatchRow) => Effect.Effect<boolean, E>,
  ): Effect.Effect<void> =>
    watchers
      .withLock(
        watcherThreadId,
        Effect.gen(function* () {
          const watch = Option.getOrUndefined(yield* store.getById(watchId));
          if (watch?.state !== "active") return false;
          if (!(yield* canWake(watcherThreadId))) {
            return (yield* store.cancelByWatcher(watcherThreadId, yield* nowIso)) > 0;
          }
          return yield* act(watch);
        }),
      )
      .pipe(
        // After the lock: two threads can watch each other, and each recheck takes a watcher's lock.
        Effect.flatMap((ended) => (ended ? settleWatchesOn(watcherThreadId) : Effect.void)),
        Effect.catchCause((cause) =>
          Effect.logWarning("evaluating a thread watch failed", { watchId, cause }),
        ),
      );

  const settleWatch = (row: ThreadWatchStore.ThreadWatchRow) =>
    withWatch(row, (watch) => Effect.map(settle(watch), (outcome) => outcome === "delivered"));

  const settleWatchesOn = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* Effect.forEach(yield* store.listActiveByTarget(threadId), settleWatch, {
      discard: true,
    });
  });

  /** Requests nobody has answered on the mission's own runs or on a thread working for them. */
  const pendingRequests = Effect.fnUntraced(function* (watch: ThreadWatchStore.ThreadWatchRow) {
    const { targetThreadId } = watch;
    const chain = yield* watchedChain(watch);
    // A run still in the queue has asked nothing; whatever is open belongs to the work before it.
    if (chain.length === 0 || chain.at(-1)!.status === "queued") return [];
    const barriers = yield* barrierRunIds(targetThreadId);
    const mission = yield* readMission(watch, chain, barriers);
    const pending = mission.runtimeRequests.map((request) => ({
      threadId: targetThreadId,
      requestId: request.id,
    }));
    const seen = new Set<ThreadId>();
    for (const task of mission.subagents) {
      if (task.origin === "app_owned" && task.childThreadId !== null) seen.add(task.childThreadId);
    }
    // Grows as it is walked, so it reaches every descendant once.
    for (const threadId of seen) {
      const { runtimeRequests } = yield* projections.getThreadRecords(
        threadId,
        ["runtimeRequests"],
        { runtimeRequestStatuses: ["pending"] },
      );
      for (const request of runtimeRequests) pending.push({ threadId, requestId: request.id });
      for (const child of yield* engine.listAppOwnedChildThreadIds(threadId)) seen.add(child);
    }
    return pending;
  });

  const evaluateWatch: ThreadWatchReactor["Service"]["evaluateWatch"] = Effect.fn(
    "ThreadWatchReactor.evaluateWatch",
  )(
    function* (row) {
      yield* withWatch(
        row,
        Effect.fnUntraced(function* (watch) {
          const pending = watch.notifyOnBlocked ? yield* pendingRequests(watch) : [];
          yield* cancelStaleBlockerWakes(watch, new Set(pending.map(({ requestId }) => requestId)));
          const outcome = yield* settle(watch);
          if (outcome === "working") {
            for (const { threadId, requestId } of pending) {
              yield* notifyBlocker(watch, threadId, requestId);
            }
          }
          return outcome === "delivered";
        }),
      );
    },
    // A tool call evaluates its new watch inline, and its caller's mode limit is not the server's.
    Effect.provideService(DispatchModeLimit, undefined),
  );

  /** Active watches on the thread, or on a thread it works for as a subagent. */
  const watchesReaching = Effect.fnUntraced(function* (threadId: ThreadId) {
    // Read first: with nothing watched, which is the usual case, no thread is decoded.
    const active = yield* store.listActive();
    if (active.length === 0) return [];
    const targets = new Set<ThreadId>();
    let next: ThreadId | null = threadId;
    while (next !== null && !targets.has(next)) {
      targets.add(next);
      const thread: OrchestrationV2AppThread | null = yield* projections.findThread(next);
      next =
        thread?.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
    }
    return active.filter((watch) => targets.has(watch.targetThreadId));
  });

  const handle: ThreadWatchReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      switch (event.type) {
        case "thread.deleted": {
          yield* watchers.withLock(
            event.threadId,
            Effect.flatMap(nowIso, (now) => store.cancelByWatcher(event.threadId, now)),
          );
          yield* settleWatchesOn(event.threadId);
          return;
        }
        case "runtime-request.updated": {
          const { id: requestId, status } = event.payload;
          const watches = yield* watchesReaching(event.threadId);
          if (status === "pending") {
            yield* Effect.forEach(
              watches,
              (row) =>
                withWatch(
                  row,
                  Effect.fnUntraced(function* (watch) {
                    if (!watch.notifyOnBlocked) return false;
                    const pending = yield* pendingRequests(watch);
                    if (pending.some((request) => request.requestId === requestId)) {
                      yield* notifyBlocker(watch, event.threadId, requestId);
                    }
                    return false;
                  }),
                ),
              { discard: true },
            );
            return;
          }
          // A question can outlive its watch, so a settled watch's wake is still cancelled.
          const told = new Set([
            ...watches.map((watch) => watch.watcherThreadId),
            ...(yield* store.listWatchersNotifiedOf(requestId)),
          ]);
          yield* Effect.forEach(
            told,
            (watcherThreadId) =>
              watchers.withLock(
                watcherThreadId,
                Effect.flatMap(queuedBlockerWakes(watcherThreadId), (queued) =>
                  cancelBlockerWakes(
                    queued.filter((queuedWake) => queuedWake.requestId === requestId),
                  ),
                ),
              ),
            { discard: true },
          );
          return;
        }
        case "run.updated":
        case "run.output-submitted":
        case "subagent.updated":
        case "provider-thread.updated":
        // A stopped wave or wake group can close without another run on its thread.
        case "wave.settled":
        case "wake-group.updated":
        // A pull request watch can end, or stop holding its thread, without another run on it.
        case "thread.pull-request-synced":
        case "thread.pull-request-link-updated":
        case "thread.settled":
          yield* Effect.forEach(
            yield* watchesReaching(event.threadId),
            // A queued message steered into a run brings its watch that run's open blockers.
            (watch) =>
              event.type === "run.updated" &&
              event.payload.status === "cancelled" &&
              event.payload.id === watch.targetRunId
                ? evaluateWatch(watch)
                : settleWatch(watch),
            { discard: true },
          );
          if (event.type === "run.updated" && isTerminalRunStatus(event.payload.status)) {
            // One member stands for its group, which waited for this turn to end.
            const groups = new Map(
              (yield* store.listActiveByWatcher(event.threadId)).flatMap((watch) =>
                watch.wakeGroup === null ? [] : [[watch.wakeGroup, watch] as const],
              ),
            );
            yield* Effect.forEach(groups.values(), settleWatch, { discard: true });
          }
          return;
        default:
          return;
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reacting to a watched thread's event failed", {
            threadId: event.threadId,
            eventType: event.type,
            cause,
          }),
        ),
      ),
  );

  const start: ThreadWatchReactor["Service"]["start"] = Effect.fn("ThreadWatchReactor.start")(
    function* () {
      const reactions = yield* KeyedLock.makeRunner<ThreadId>();
      const recover = store.listActive().pipe(
        Effect.flatMap((watches) =>
          Effect.forEach(
            watches,
            (watch) => reactions.run(watch.targetThreadId, evaluateWatch(watch)),
            { discard: true },
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("recovering thread watches failed", { cause }),
        ),
      );
      // `engine.streamReactorEvents` picks its start only when first pulled. Fixing the start
      // here, before the sweep reads, replays whatever commits while it runs.
      const follow = Effect.gen(function* () {
        let afterSequence = yield* sink.latestSequence();
        yield* recover;
        let stalledFailures = 0;
        // Only a restart evaluates watches again, so a failed stream resumes after its last event.
        yield* Effect.suspend(() => {
          const from = afterSequence;
          return sink.stream({ afterSequence, reactor: "lifecycle" }).pipe(
            Stream.runForEach((stored) =>
              reactions.run(stored.event.threadId, handle(stored.event)).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    afterSequence = stored.sequence;
                  }),
                ),
              ),
            ),
            Effect.as(false),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              Effect.fnUntraced(function* (cause) {
                stalledFailures = afterSequence > from ? 0 : stalledFailures + 1;
                yield* Effect.logWarning("thread watch event stream failed; resubscribing", {
                  afterSequence,
                  stalledFailures,
                  cause,
                });
                yield* Effect.sleep(
                  Math.min(STREAM_RETRY_MIN_MS * 2 ** stalledFailures, STREAM_RETRY_MAX_MS),
                );
                return true;
              }),
            ),
          );
        }).pipe(Effect.repeat({ while: (failed) => failed }));
      });
      yield* forkParked(
        follow.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("following thread watches failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle, evaluateWatch } satisfies ThreadWatchReactor["Service"];
});

export const layer = Layer.effect(ThreadWatchReactor, make);
