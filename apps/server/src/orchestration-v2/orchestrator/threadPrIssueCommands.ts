import {
  normalizeIssueKey,
  threadIssueKeysEqual,
  isProviderNativeSubagentThread,
  type OrchestrationV2ServerCommand,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
} from "@hobotnica/contracts";
import { latestExecutedRun } from "@hobotnica/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import {
  threadPullRequestsOf,
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
  threadPullRequestKeysEqual,
  legacyThreadPullRequestKey,
} from "../../sourceControl/threadPullRequests.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import type { OrchestratorServices } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import {
  OrchestratorProjectionError,
  OrchestratorSubagentThreadReadOnlyError,
  reject,
} from "./errors.ts";
import {
  currentPullRequestWatchWake,
  isStalePullRequestWatchWake,
  legacyPullRequestLink,
  pullRequestSnapshotEndsWatch,
  queuedRunCancellationEvents,
  syncedPullRequestWatch,
  threadPullRequestLinksEqual,
  withPullRequestWatch,
  withUntil,
  withoutChecksAnswer,
} from "./helpers.ts";
import type { MessageDispatch } from "./messageDispatch.ts";
import type { ThreadMutationDispatch } from "./threadCommands.ts";

export type ThreadPrIssueMutation = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type:
      | "thread.pull-request.link"
      | "thread.pull-request.unlink"
      | "thread.pull-request-link.sync"
      | "thread.issue.link"
      | "thread.issue.unlink"
      | "thread.pull-request.watch"
      | "thread.pull-request-watch.sync"
      | "thread.pull-request-watch.checks-reopen"
      | "thread.pull-request.sync";
  }
>;

export function replaceLegacyPullRequestLink(
  thread: OrchestrationV2AppThread,
  linkedPullRequest: OrchestrationV2AppThread["linkedPullRequest"],
  now: DateTime.Utc,
) {
  if (linkedPullRequest === undefined) return {};
  const previousKey =
    thread.linkedPullRequest == null ? null : legacyThreadPullRequestKey(thread.linkedPullRequest);
  const nextKey = linkedPullRequest === null ? null : legacyThreadPullRequestKey(linkedPullRequest);
  return {
    linkedPullRequest,
    pullRequests: [
      ...threadPullRequestsOf(thread).filter(
        (link) =>
          (previousKey === null || !threadPullRequestKeysEqual(link, previousKey)) &&
          (nextKey === null || !threadPullRequestKeysEqual(link, nextKey)),
      ),
      ...(linkedPullRequest === null
        ? []
        : [legacyPullRequestLink(thread, linkedPullRequest, now)]),
    ],
  };
}

export interface ThreadPrIssueCommandsDeps
  extends
    Pick<OrchestratorServices, "eventSink" | "projectionStore" | "projects">,
    Pick<
      OrchestratorCore,
      "emit" | "getProjectionWithPendingEvents" | "mapDispatchError" | "stopReachedRun"
    >,
    Pick<MessageDispatch, "dispatchMessage">,
    Pick<ThreadMutationDispatch, "dispatchThreadMutation"> {}

/** Pull request and issue links, and the pull request watches that wake a thread. */
export const makeThreadPrIssueCommands = (ctx: ThreadPrIssueCommandsDeps) => {
  const {
    dispatchMessage,
    dispatchThreadMutation,
    emit,
    eventSink,
    getProjectionWithPendingEvents,
    mapDispatchError,
    projectionStore,
    projects,
    stopReachedRun,
  } = ctx;

  /** Cancels or trims queued PR watch wakes made stale by a watch/link mutation. */
  const pruneStaleQueuedPullRequestWakes = Effect.fn(
    "orchestrationV2.pruneStaleQueuedPullRequestWakes",
  )(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      {
        readonly type:
          | "thread.pull-request.watch"
          | "thread.pull-request.unlink"
          | "thread.pull-request-link.sync"
          | "thread.pull-request-watch.sync";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    incomingStamps?: Parameters<typeof isStalePullRequestWatchWake>[2],
  ) {
    const { runs: storedQueued } = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"], { runStatuses: ["queued"] })
      .pipe(mapDispatchError(command));
    const pendingEvents = yield* Ref.get(events);
    const hasPendingQueuedRun = pendingEvents.some(
      (event) => event.type === "run.created" && event.payload.status === "queued",
    );
    if (storedQueued.length === 0 && !hasPendingQueuedRun) return;
    const projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    const queuedRuns = projection.runs.filter((run) => run.status === "queued");
    if (queuedRuns.length === 0) return;
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    for (const run of queuedRuns) {
      if (isStalePullRequestWatchWake(projection, run, incomingStamps)) {
        for (const event of queuedRunCancellationEvents(projection, run, now)) {
          yield* emitEvent(event);
        }
        continue;
      }
      const current = currentPullRequestWatchWake(projection, run, incomingStamps);
      if (current !== undefined) {
        yield* emitEvent({
          type: "message.updated",
          threadId: command.threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...current, updatedAt: now },
        });
      }
    }
  });

  // Recheck under the lock after reading the host. Record the watch first so wake events carry it.
  const dispatchPullRequestWatchSync = Effect.fn("orchestrationV2.dispatch.pullRequestWatchSync")(
    function* (
      command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "thread.pull-request-watch.sync" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const { others = [], wake, ...primary } = command;
      const entries = [
        { ...primary, includesRemarks: wake?.includesRemarks },
        ...others.map((other) => ({
          type: primary.type,
          commandId: primary.commandId,
          threadId: primary.threadId,
          ...other,
        })),
      ].map((entry) => {
        const key = normalizeThreadPullRequestKey(entry);
        const link = threadPullRequestsOf(thread).find(
          (candidate) =>
            candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, key),
        );
        return { entry, key, link };
      });
      const inactive =
        thread.archivedAt !== null ||
        thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        isProviderNativeSubagentThread(thread);
      // An idle thread dispatches immediately, bypassing queued-wake validation.
      const outdated = entries.map(
        ({ entry, link }) =>
          wake?.notification.source.kind === "monitor" &&
          entry.watch !== null &&
          pullRequestSnapshotEndsWatch(link?.snapshot ?? null, entry.startedAt),
      );
      if (
        entries.some(
          ({ entry, link }) =>
            link?.watch?.startedAt !== entry.startedAt ||
            (entry.generation !== undefined && link.watch.generation !== entry.generation),
        ) ||
        (wake && inactive) ||
        // One wake cannot drop the news of just some of its pull requests; the sender splits it.
        (entries.length > 1 && outdated.some(Boolean))
      ) {
        return yield* reject(
          command,
          "conflict",
          "The pull request watch ended or its thread settled while it was read.",
        );
      }
      for (const { entry } of entries) {
        const { includesRemarks: _, ...mutation } = entry;
        yield* dispatchThreadMutation(mutation, events, effects, {
          pruneQueuedPullRequestWakes: false,
        });
      }
      if (wake === undefined || outdated[0]) {
        yield* pruneStaleQueuedPullRequestWakes(command, events);
        return;
      }
      const { sections, ...wakeMessage } = wake;
      const stamps = entries.map(({ entry, key }, index) => ({
        ...key,
        watchStartedAt: entry.startedAt,
        headSha: entry.includesRemarks === true ? null : (entry.watch?.headSha ?? null),
        ...(entry.watch === null ? { watchEnded: true } : {}),
        ...(entries.length > 1 && sections?.[index] !== undefined
          ? { section: sections[index] }
          : {}),
      }));
      // Prune outdated queued wakes before dispatch, passing the upcoming stamps so final
      // notices (watchEnded) keep valid pre-end wakes while merged/closed snapshots still prune.
      yield* pruneStaleQueuedPullRequestWakes(command, events, stamps);
      yield* dispatchMessage(
        {
          type: "message.dispatch",
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: wakeMessage.messageId,
          text: wakeMessage.text,
          notification: {
            ...wakeMessage.notification,
            source:
              wake.notification.source.kind === "monitor"
                ? {
                    kind: "monitor",
                    pullRequest: stamps[0]!,
                    ...(stamps.length > 1 ? { otherPullRequests: stamps.slice(1) } : {}),
                  }
                : wake.notification.source,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
        events,
        effects,
      );
    },
  );

  /** `thread` is the row `dispatchThreadMutation` read for this command. */
  const mutateThreadLinks = Effect.fnUntraced(function* (
    command: ThreadPrIssueMutation,
    thread: OrchestrationV2AppThread,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    options?: { readonly pruneQueuedPullRequestWakes?: boolean },
  ) {
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      isProviderNativeSubagentThread(thread)
    ) {
      return yield* new OrchestratorSubagentThreadReadOnlyError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      (thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        thread.archivedAt !== null)
    ) {
      return yield* reject(
        command,
        "invalid",
        `Thread ${command.threadId} is settled or archived and cannot watch pull requests.`,
      );
    }
    // Child tasks report to their parent, which owns PR monitoring; child watches would cause unrelated wakes.
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      thread.lineage.relationshipToParent === "subagent"
    ) {
      return yield* reject(
        command,
        "invalid",
        `Thread ${command.threadId} is a subagent; its parent thread watches pull requests.`,
      );
    }
    // Agent watches use the latest executed run to catch calls racing Stop; users can still watch.
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      command.link?.source === "agent"
    ) {
      const { runs } = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(mapDispatchError(command));
      const latest = latestExecutedRun(runs);
      if (latest !== null && (yield* stopReachedRun(command, command.threadId, latest.id))) {
        return yield* reject(command, "invalid", `Thread ${command.threadId} was stopped.`);
      }
    }
    if (command.type === "thread.pull-request.sync" && thread.archivedAt !== null) {
      return yield* reject(command, "invalid", `Thread ${command.threadId} is archived.`);
    }
    if (command.type === "thread.pull-request.sync") {
      const project = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
      const currentSequence = yield* eventSink.latestSequence({ threadId: command.threadId }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.threadId,
              cause,
            }),
        ),
      );
      if (
        Option.isNone(project) ||
        project.value.deletedAt !== null ||
        project.value.workspaceRoot !== command.expected.workspaceRoot ||
        // A replacement rewrites pullRequests, which the expected fields do not capture.
        (command.linkedPullRequest !== undefined && currentSequence > command.snapshotSequence) ||
        thread.projectId !== command.projectId ||
        thread.branch !== command.expected.branch ||
        thread.worktreePath !== command.expected.worktreePath ||
        !threadPullRequestLinksEqual(
          thread.linkedPullRequest ?? null,
          command.expected.linkedPullRequest,
        ) ||
        !threadPullRequestLinksEqual(
          thread.branchPullRequest ?? null,
          command.expected.branchPullRequest,
        )
      ) {
        return yield* reject(
          command,
          "conflict",
          `Thread ${command.threadId} changed before pull request discovery.`,
        );
      }
    }

    const now = yield* DateTime.now;
    const updatedThread: OrchestrationV2AppThread = (() => {
      switch (command.type) {
        case "thread.pull-request.link":
        case "thread.pull-request.unlink":
        case "thread.pull-request-link.sync": {
          const key = normalizeThreadPullRequestKey(command);
          const links = threadPullRequestsOf(thread);
          const existing = links.find((link) => threadPullRequestKeysEqual(link, key));
          let pullRequests = links;
          if (command.type === "thread.pull-request.link") {
            const undismisses =
              existing?.source === "stack-dismissed" &&
              command.source !== "stack" &&
              command.source !== "stack-dismissed";
            if (existing && !undismisses) return thread;
            const link = existing
              ? {
                  ...existing,
                  source: command.source,
                  url: command.url,
                  ...(command.repositoryWebUrl !== undefined && {
                    repositoryWebUrl: command.repositoryWebUrl,
                  }),
                }
              : {
                  ...key,
                  url: command.url,
                  ...(command.repositoryWebUrl !== undefined && {
                    repositoryWebUrl: command.repositoryWebUrl,
                  }),
                  source: command.source,
                  linkedAt: DateTime.formatIso(now),
                  snapshot: null,
                  stack: null,
                };
            const branch = thread.branchPullRequest;
            const branchKey = branch ? legacyThreadPullRequestKey(branch) : null;
            // A link hides the branch pull request, so the first one keeps it: always when the
            // user links, and for one opened here when it is in another repository, such as a
            // tracked one.
            const keepsBranchPullRequest =
              command.source === "manual" ||
              (command.source === "created" &&
                branchKey !== null &&
                (branchKey.host !== key.host || branchKey.repository !== key.repository));
            pullRequests = [
              ...(keepsBranchPullRequest &&
              branch &&
              branchKey &&
              visibleThreadPullRequests(links).length === 0 &&
              !threadPullRequestKeysEqual(branchKey, key) &&
              !links.some((entry) => threadPullRequestKeysEqual(entry, branchKey))
                ? [
                    {
                      ...branchKey,
                      url: branch.url,
                      source: "manual" as const,
                      linkedAt: DateTime.formatIso(now),
                      snapshot: null,
                      stack: null,
                    },
                  ]
                : []),
              ...links.filter((entry) => !threadPullRequestKeysEqual(entry, key)),
              link,
            ];
          } else if (command.type === "thread.pull-request.unlink") {
            if (!existing) return thread;
            const belongsToStack =
              existing.source === "stack" ||
              existing.stack !== null ||
              links.some(
                (link) =>
                  link.host.toLowerCase() === key.host &&
                  link.repository.toLowerCase() === key.repository &&
                  link.stack?.layers.some((layer) => layer.number === key.number),
              );
            pullRequests = belongsToStack
              ? links.map((link) =>
                  link === existing
                    ? {
                        ...withPullRequestWatch(link, undefined),
                        source: "stack-dismissed" as const,
                      }
                    : link,
                )
              : links.filter((link) => link !== existing);
          } else {
            if (!existing) return thread;
            pullRequests = links.map((link) =>
              link === existing
                ? { ...link, snapshot: command.snapshot, stack: command.stack }
                : link,
            );
          }
          return {
            ...thread,
            pullRequests,
            linkedPullRequest:
              thread.linkedPullRequest &&
              pullRequests.some(
                (link) =>
                  link.source !== "stack-dismissed" &&
                  threadPullRequestKeysEqual(
                    link,
                    legacyThreadPullRequestKey(thread.linkedPullRequest!),
                  ),
              )
                ? thread.linkedPullRequest
                : null,
            updatedAt: command.type === "thread.pull-request-link.sync" ? thread.updatedAt : now,
          };
        }
        case "thread.issue.link":
        case "thread.issue.unlink": {
          const links = thread.issues ?? [];
          const existing = links.find((link) => threadIssueKeysEqual(link, command));
          if (command.type === "thread.issue.unlink") {
            if (!existing) return thread;
            // Legacy rows may hold the same issue as both `9` and `#9`; unlinking drops every alias.
            return {
              ...thread,
              issues: links.filter((link) => !threadIssueKeysEqual(link, command)),
              updatedAt: now,
            };
          }
          if (existing) return thread;
          return {
            ...thread,
            issues: [
              ...links,
              {
                tracker: command.tracker,
                host: command.host.trim().toLowerCase(),
                scope: command.scope.trim(),
                key: normalizeIssueKey(command.key),
                projectId: command.projectId,
                url: command.url,
                displayKey: command.displayKey,
                title: command.title,
                source: command.source,
                linkedAt: DateTime.formatIso(now),
              },
            ],
            updatedAt: now,
          };
        }
        case "thread.pull-request-watch.checks-reopen": {
          const linked = threadPullRequestsOf(thread);
          const target =
            command.pullRequest === undefined
              ? null
              : normalizeThreadPullRequestKey(command.pullRequest);
          const reopened = (
            link: ThreadPullRequestLink,
          ): link is ThreadPullRequestLink & { readonly watch: ThreadPullRequestWatch } =>
            link.watch?.checksPending !== undefined &&
            (target === null || threadPullRequestKeysEqual(link, target));
          if (!linked.some(reopened)) return thread;
          return {
            ...thread,
            pullRequests: linked.map((link) =>
              reopened(link) ? { ...link, watch: withoutChecksAnswer(link.watch) } : link,
            ),
          };
        }
        case "thread.pull-request.watch":
        case "thread.pull-request-watch.sync": {
          const key = normalizeThreadPullRequestKey(command);
          const startedAt = DateTime.formatIso(now);
          const linked = threadPullRequestsOf(thread);
          const visible = (link: ThreadPullRequestLink) =>
            link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, key);
          const dismissed = linked.find((link) => threadPullRequestKeysEqual(link, key));
          const links =
            command.type === "thread.pull-request.watch" &&
            command.watching &&
            command.link !== undefined &&
            !linked.some(visible)
              ? [
                  ...linked.filter((link) => !threadPullRequestKeysEqual(link, key)),
                  {
                    ...key,
                    url: command.link.url,
                    ...((command.link.repositoryWebUrl ?? dismissed?.repositoryWebUrl) !==
                      undefined && {
                      repositoryWebUrl:
                        command.link.repositoryWebUrl ?? dismissed?.repositoryWebUrl,
                    }),
                    source: command.link.source,
                    linkedAt: startedAt,
                    snapshot: null,
                    stack: null,
                    ...(dismissed?.endedWatch && { endedWatch: dismissed.endedWatch }),
                  },
                ]
              : linked;
          const existing = links.find(visible);
          if (existing === undefined) return thread;
          const watch =
            command.type === "thread.pull-request-watch.sync"
              ? existing.watch?.startedAt === command.startedAt &&
                (command.generation === undefined ||
                  existing.watch.generation === command.generation)
                ? syncedPullRequestWatch(existing.watch, command)
                : existing.watch
              : !command.watching
                ? undefined
                : withUntil(
                    existing.watch ?? {
                      startedAt,
                      generation: command.commandId,
                      headSha: null,
                      failedChecks: [],
                      passed: false,
                      passedChecks: [],
                      conflicting: false,
                      // Watching again must not repeat check or conflict news the last watch told.
                      ...(existing.endedWatch && {
                        headSha: existing.endedWatch.headSha,
                        failedChecks: existing.endedWatch.failedChecks,
                        passed: existing.endedWatch.passed,
                        passedChecks: existing.endedWatch.passedChecks,
                        conflicting: existing.endedWatch.conflicting,
                        rebaseRequired: existing.endedWatch.rebaseRequired,
                      }),
                      awaitingBaseline: existing.endedWatch
                        ? existing.endedWatch.awaitingBaseline
                        : "all",
                      ...(existing.endedWatch?.owedChecks !== undefined && {
                        owedChecks: existing.endedWatch.owedChecks,
                      }),
                      ...(existing.endedWatch?.passedCheckIds !== undefined && {
                        passedCheckIds: existing.endedWatch.passedCheckIds,
                      }),
                      ...(existing.endedWatch?.failedCheckIds !== undefined && {
                        failedCheckIds: existing.endedWatch.failedCheckIds,
                      }),
                      // A watch started while the host ran checks owes one wake when they settle,
                      // whatever check names its reads show: said by the caller, or by the last
                      // sync of a first watch's link. A quiet re-watch owes nothing, and a
                      // re-watch without an answer keeps what the last one owed.
                      ...(((command.type === "thread.pull-request.watch" &&
                        (command.checksPending === true ||
                          (command.checksPending === undefined &&
                            existing.endedWatch === undefined &&
                            existing.snapshot?.checksState === "pending"))) ||
                        (command.type === "thread.pull-request.watch" &&
                          command.checksPending === undefined &&
                          existing.endedWatch?.completionOwed === true)) && {
                        completionOwed: true,
                      }),
                      ...(existing.endedWatch?.awaitingApproval !== undefined && {
                        awaitingApproval: existing.endedWatch.awaitingApproval,
                      }),
                      ...(existing.endedWatch?.approvalAnnounced !== undefined && {
                        approvalAnnounced: existing.endedWatch.approvalAnnounced,
                      }),
                      // CI pending with no failure yet at the start may fail before the first
                      // read. A caller's fresh read beats the link's last sync; a finished-checks
                      // answer kept from the last watch may be an older head's.
                      ...((command.type === "thread.pull-request.watch" &&
                      command.checksPending !== undefined
                        ? command.checksPending
                        : existing.snapshot?.checksState === "pending" ||
                          existing.endedWatch?.checksPending === true) && { checksPending: true }),
                      ...(existing.endedWatch?.checksAwaitedSince !== undefined && {
                        checksAwaitedSince: existing.endedWatch.checksAwaitedSince,
                      }),
                      remarksThrough: startedAt,
                      remarkIds: [],
                      wakes: 0,
                    },
                    command.until,
                  );
          if (watch === existing.watch && links === linked) return thread;
          const final =
            command.type === "thread.pull-request-watch.sync" && watch === undefined
              ? command.endedWatch
              : undefined;
          return {
            ...thread,
            pullRequests: links.map((link) =>
              link === existing
                ? withPullRequestWatch(final ? { ...link, watch: final } : link, watch)
                : link,
            ),
            updatedAt: command.type === "thread.pull-request.watch" ? now : thread.updatedAt,
          };
        }
        case "thread.pull-request.sync":
          return {
            ...thread,
            branchPullRequest: command.branchPullRequest,
            ...replaceLegacyPullRequestLink(thread, command.linkedPullRequest, now),
            updatedAt: thread.updatedAt,
          };
      }
    })();
    if (command.type === "thread.pull-request-watch.checks-reopen") {
      if (updatedThread === thread) return;
      yield* emit(
        events,
        command,
      )({
        type: "thread.pull-request-synced",
        threadId: command.threadId,
        providerInstanceId: updatedThread.providerInstanceId,
        occurredAt: now,
        payload: updatedThread,
      });
      return;
    }
    if (
      command.type === "thread.pull-request-link.sync" ||
      command.type === "thread.pull-request-watch.sync"
    ) {
      if (updatedThread === thread) return;
      const link = threadPullRequestsOf(updatedThread).find((candidate) =>
        threadPullRequestKeysEqual(candidate, normalizeThreadPullRequestKey(command)),
      );
      if (link === undefined) return;
      yield* emit(
        events,
        command,
      )({
        type: "thread.pull-request-link-updated",
        threadId: command.threadId,
        providerInstanceId: updatedThread.providerInstanceId,
        occurredAt: now,
        payload: link,
      });
      if (options?.pruneQueuedPullRequestWakes !== false) {
        yield* pruneStaleQueuedPullRequestWakes(command, events);
      }
      return;
    }
    const eventType = (() => {
      switch (command.type) {
        case "thread.pull-request.link":
        case "thread.pull-request.unlink":
        case "thread.pull-request.watch":
        case "thread.pull-request.sync":
          return "thread.pull-request-synced" as const;
        case "thread.issue.link":
        case "thread.issue.unlink":
          return "thread.issue-synced" as const;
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
      options?.pruneQueuedPullRequestWakes !== false &&
      (command.type === "thread.pull-request.watch" ||
        command.type === "thread.pull-request.unlink")
    ) {
      yield* pruneStaleQueuedPullRequestWakes(command, events);
    }
  });

  return { dispatchPullRequestWatchSync, mutateThreadLinks };
};

export type ThreadPrIssueCommands = ReturnType<typeof makeThreadPrIssueCommands>;
