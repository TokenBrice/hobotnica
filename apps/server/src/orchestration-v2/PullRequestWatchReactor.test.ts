import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2InternalCommand,
  type PullRequestCheck,
  type PullRequestDetail,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { TestClock } from "effect/testing";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";
import * as EventSink from "./EventSink.ts";
import * as EventSinkTestkit from "./EventSink.testkit.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  MAX_FINISHED_COMMAND_IDS,
  make as makeWatchReactor,
  subscribeWatchBaselines,
} from "./PullRequestWatchReactor.ts";
import { events, messageFixture, threadFixture } from "./testkit/OrchestrationBuilders.ts";

it.effect("queues only distinct PRs during a transcript burst", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const baselines = yield* subscribeWatchBaselines(sink, () => false);
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    const link = (number: number): ThreadPullRequestLink => ({
      host: "github.com",
      repository: "owner/repo",
      number,
      url: `https://github.com/owner/repo/pull/${number}`,
      source: "agent",
      linkedAt: at,
      snapshot: null,
      stack: null,
      watch: {
        startedAt: at,
        headSha: null,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: at,
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      },
    });
    const thread = (threadId: ThreadId): OrchestrationV2AppThread =>
      threadFixture({
        id: threadId,
        projectId: ProjectId.make("project:council"),
        title: threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        createdAt: now,
      });
    const a = ThreadId.make("thread:council-a");
    const b = ThreadId.make("thread:council-b");
    const first = link(12);
    const second = link(13);
    const watched = (threadId: ThreadId, index: number): OrchestrationV2DomainEvent => ({
      id: EventId.make(`event:pr:${index}`),
      type: "thread.pull-request-synced",
      threadId,
      occurredAt: now,
      payload: { ...thread(threadId), pullRequests: threadId === a ? [first] : [first, second] },
    });
    yield* sink.write({
      events: [a, b].map((threadId) =>
        events.threadCreated({
          id: `event:created:${threadId}`,
          threadId,
          occurredAt: now,
          payload: thread(threadId),
        }),
      ),
    });
    yield* sink.write({
      events: Array.from({ length: 100 }, (_, index) =>
        events.messageUpdated({
          id: `event:delta:${index}`,
          occurredAt: now,
          payload: messageFixture({
            id: MessageId.make("message:council"),
            threadId: a,
            role: "assistant",
            text: `delta ${index}`,
            streaming: true,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: now,
          }),
        }),
      ),
    });
    assert.equal(yield* baselines.size, 0);
    yield* sink.write({ events: [watched(a, 1), watched(a, 2), watched(b, 3)] });
    assert.equal(yield* baselines.size, 2);
    assert.equal(yield* baselines.take, threadPullRequestKeyOf(first));
    yield* sink.write({ events: [watched(a, 4)] });
    assert.equal(yield* baselines.take, threadPullRequestKeyOf(second));
    assert.equal(yield* baselines.take, threadPullRequestKeyOf(first));
  }).pipe(
    Effect.provide(
      EventSinkTestkit.layer.pipe(
        Layer.provide(Layer.merge(EventStoreTestkit.layer, ProjectionStore.layer)),
        Layer.provide(SqliteTestkit.layerMemory),
      ),
    ),
  ),
);

const AT = "2026-10-02T12:00:00.000Z";
const settledWatch: ThreadPullRequestWatch = {
  startedAt: AT,
  headSha: "abc123",
  failedChecks: [],
  passed: true,
  passedChecks: ["B", "A"],
  owedChecks: [],
  awaitingApproval: [],
  remarksThrough: AT,
  remarkIds: [],
  conflicting: false,
  mergeQueueRemovalId: null,
  wakes: 0,
  checksAwaitedSince: null,
};

const watchedLink = (watch: ThreadPullRequestWatch): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "owner/repo",
  number: 30,
  url: "https://github.com/owner/repo/pull/30",
  source: "agent",
  linkedAt: AT,
  snapshot: null,
  stack: null,
  watch,
});

type WatchSync = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "thread.pull-request-watch.sync" }
>;

const passed = (name: string, id = name.toLowerCase()): PullRequestCheck => ({
  name,
  status: "success",
  observationId: id,
  required: true,
  description: null,
  url: null,
});

const gapDetail = (overrides: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: false,
    checksAlwaysReport: true,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: true,
    verdicts: [],
    requestReviewers: false,
  },
  projectId: ProjectId.make("project:gap"),
  projectTitle: "Gap",
  workspaceRoot: "/workspace/gap",
  repository: "owner/repo",
  number: 30,
  title: "Gap",
  body: "",
  url: "https://github.com/owner/repo/pull/30",
  author: { login: "agent-user", name: null, avatarUrl: null },
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  headSha: "abc123",
  baseBranch: "main",
  createdAt: AT,
  updatedAt: AT,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [passed("A"), passed("B")],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewer: "agent-user",
  ...overrides,
});

interface Harness {
  readonly reactor: Effect.Success<typeof makeWatchReactor>;
  readonly syncs: Ref.Ref<ReadonlyArray<WatchSync>>;
  readonly detailReads: Ref.Ref<number>;
  readonly watch: Ref.Ref<ThreadPullRequestWatch>;
  readonly detail: Ref.Ref<PullRequestDetail>;
  readonly fingerprint: Ref.Ref<{ readonly status: string; readonly remarks: string }>;
}

/** One watched pull request whose host state the test changes between sweeps. */
const reactorWith = (options: {
  readonly watch: ThreadPullRequestWatch;
  readonly detail?: Partial<PullRequestDetail>;
  readonly discussionTruncated?: () => boolean;
  readonly threadsUnavailable?: () => boolean;
}) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:gap");
    const projectId = ProjectId.make("project:gap");
    const watch = yield* Ref.make<ThreadPullRequestWatch>(options.watch);
    const detail = yield* Ref.make<PullRequestDetail>(gapDetail(options.detail));
    const syncs = yield* Ref.make<ReadonlyArray<WatchSync>>([]);
    const detailReads = yield* Ref.make(0);
    const fingerprint = yield* Ref.make({ status: "pending", remarks: "remarks-1" });
    const reactor = yield* makeWatchReactor.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(EventSink.EventSinkV2)({}),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadsWithPullRequests: () =>
              Ref.get(watch).pipe(
                Effect.map((current) => [
                  {
                    id: threadId,
                    projectId,
                    lineage: {
                      rootThreadId: threadId,
                      parentThreadId: null,
                      relationshipToParent: null,
                    },
                    settledOverride: null,
                    settledAt: null,
                    pullRequests: [watchedLink(current)],
                  },
                ]),
              ),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            dispatch: (command) =>
              Ref.update(syncs, (recorded) =>
                command.type === "thread.pull-request-watch.sync"
                  ? [...recorded, command]
                  : recorded,
              ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
          }),
          Layer.mock(PullRequestService.PullRequestService)({
            detail: () =>
              Ref.update(detailReads, (count) => count + 1).pipe(
                Effect.flatMap(() => Ref.get(detail)),
              ),
            activity: () =>
              Effect.succeed({
                comments:
                  options.discussionTruncated || options.threadsUnavailable
                    ? [
                        {
                          id: "new",
                          kind: "issue-comment" as const,
                          author: null,
                          body: "later",
                          createdAt: "2026-10-03T12:00:00.000Z",
                          url: null,
                          path: null,
                          reviewState: null,
                        },
                      ]
                    : [],
                commentCount: options.discussionTruncated ? 1 : 0,
                commentsTruncated: options.discussionTruncated?.() ?? false,
                reviewThreadsTruncated: false,
                ...(options.threadsUnavailable?.() ? { reviewThreadsUnavailable: true } : {}),
                reviewThreads: [],
                commits: [],
              }),
            watchFingerprint: () => Ref.get(fingerprint),
            invalidate: () => Effect.void,
          }),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(7)),
          ),
        ),
      ),
    );
    return { reactor, syncs, detailReads, watch, detail, fingerprint } satisfies Harness;
  });

it.effect(
  "holds the remark watermark when a truncated discussion has no recoverable thread tails",
  () =>
    Effect.gen(function* () {
      let truncated = true;
      const { reactor, syncs } = yield* reactorWith({
        watch: { ...settledWatch, passedCheckIds: { A: "a", B: "b" }, checksPending: false },
        discussionTruncated: () => truncated,
      });
      yield* reactor.sweep;
      const first = yield* Ref.get(syncs);
      assert.equal(first[0]?.watch?.remarksThrough, AT);
      assert.isUndefined(first[0]?.wake);
      truncated = false;
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      const recorded = yield* Ref.get(syncs);
      assert.lengthOf(recorded, 2);
      assert.equal(recorded[1]?.watch?.remarksThrough, "2026-10-03T12:00:00.000Z");
    }),
);

it.effect("treats unavailable review threads as a failed read and reads them again", () =>
  Effect.gen(function* () {
    let unavailable = true;
    const { reactor, syncs } = yield* reactorWith({
      watch: { ...settledWatch, passedCheckIds: { A: "a", B: "b" }, checksPending: false },
      threadsUnavailable: () => unavailable,
    });
    yield* reactor.sweep;
    // The conversation comment is readable, but advancing past it would hide later thread remarks.
    for (const sync of yield* Ref.get(syncs)) {
      assert.equal(sync.watch?.remarksThrough, AT);
      assert.isUndefined(sync.wake);
    }
    unavailable = false;
    yield* TestClock.adjust("2 minutes");
    yield* reactor.sweep;
    assert.equal((yield* Ref.get(syncs)).at(-1)?.watch?.remarksThrough, "2026-10-03T12:00:00.000Z");
  }),
);

it.effect(
  "reads again next sweep while a suite runs between jobs, and records backfilled gate identities and a changed owed wake",
  () =>
    Effect.gen(function* () {
      // The last sweep already saved that checks were running, so only the host's own activity
      // can make the next sweep read again.
      const { reactor, syncs, detailReads, watch, detail, fingerprint } = yield* reactorWith({
        watch: { ...settledWatch, passedCheckIds: { A: "a", B: "b" }, checksPending: true },
        detail: { checksInProgress: true },
      });
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 1);
      assert.deepEqual(yield* Ref.get(syncs), []);
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 2);

      // The read that finds the suite done records that, and is the last one until the host
      // reports a change.
      yield* Ref.set(detail, gapDetail());
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 3);
      const [settled, ...extra] = yield* Ref.get(syncs);
      assert.lengthOf(extra, 0);
      assert.equal(settled?.threadId, ThreadId.make("thread:gap"));
      assert.deepEqual(
        { host: settled?.host, repository: settled?.repository, number: settled?.number },
        { host: "github.com", repository: "owner/repo", number: 30 },
      );
      assert.isUndefined(settled?.wake);
      assert.isFalse(settled?.watch?.checksPending);

      // A watch saved before gate identities learns them from the read, without a wake.
      yield* Ref.set(watch, settledWatch);
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 4);
      const [, backfill, ...more] = yield* Ref.get(syncs);
      assert.lengthOf(more, 0);
      assert.isUndefined(backfill?.wake);
      const recorded = backfill?.watch;
      assert.isDefined(recorded);
      if (recorded === undefined || recorded === null) return;
      assert.deepEqual(recorded.passedCheckIds, { A: "a", B: "b" });

      // Only the identities differ from what the watch holds, and alone they are worth a
      // silent sync.
      const { passedCheckIds: _learnt, ...withoutIdentities } = recorded;
      yield* Ref.set(watch, withoutIdentities);
      yield* Ref.set(fingerprint, { status: "passing", remarks: "remarks-1" });
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 5);
      const identities = (yield* Ref.get(syncs))[2];
      assert.isUndefined(identities?.wake);
      assert.deepEqual(identities?.watch, recorded);
      assert.lengthOf(yield* Ref.get(syncs), 3);

      // The same identities in another key order are no change; a wake owed is.
      yield* Ref.set(watch, { ...recorded, passedCheckIds: { B: "b", A: "a" } });
      yield* Ref.set(fingerprint, { status: "reordered", remarks: "remarks-1" });
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 6);
      assert.lengthOf(yield* Ref.get(syncs), 3);

      yield* Ref.set(watch, { ...recorded, completionOwed: true });
      yield* Ref.set(fingerprint, { status: "settled", remarks: "remarks-1" });
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 7);
      const owed = (yield* Ref.get(syncs))[3];
      assert.equal(owed?.wake?.notification.summary, "#30: checks passed");
      assert.isUndefined(owed?.watch?.completionOwed);
    }),
);

// regression: a watch whose failed gate settled kept `completionOwed` through silent syncs, so
// `watchesEqual` never saw the field it alone changes
it.effect(
  "records a completion wake discharged alone, and compares a `__proto__` identity by its own entry",
  () =>
    Effect.gen(function* () {
      const failing = { ...passed("lint"), status: "failure" as const };
      const known: ThreadPullRequestWatch = {
        ...settledWatch,
        passed: false,
        passedChecks: [],
        failedChecks: ["lint"],
        passedCheckIds: { A: "a", B: "b" },
        checksPending: false,
        completionOwed: true,
      };
      const { reactor, syncs, detailReads, watch, detail, fingerprint } = yield* reactorWith({
        watch: known,
        detail: { checks: [passed("A"), passed("B"), failing] },
      });
      // The failure had settled with nothing running, so the completion is discharged silently.
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 1);
      const [discharged, ...extra] = yield* Ref.get(syncs);
      assert.lengthOf(extra, 0);
      assert.isUndefined(discharged?.wake);
      const after = discharged?.watch;
      assert.isUndefined(after?.completionOwed);
      assert.isFalse(after?.passed);
      assert.isFalse(after?.checksPending);
      assert.deepEqual(after?.failedChecks, ["lint"]);
      assert.deepEqual(after?.passedCheckIds, { A: "a", B: "b" });
      assert.deepEqual(after?.owedChecks, []);

      // A check named `__proto__` is recorded as its own entry, which the next read sees as told.
      const proto = passed("__proto__", "p");
      yield* Ref.set(watch, { ...settledWatch, passedChecks: [], checksPending: false });
      yield* Ref.set(detail, gapDetail({ checks: [proto] }));
      yield* Ref.set(fingerprint, { status: "proto", remarks: "remarks-1" });
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 2);
      const learnt = (yield* Ref.get(syncs))[1]?.watch;
      assert.isDefined(learnt);
      if (learnt === undefined || learnt === null) return;
      assert.deepEqual(Object.entries(learnt.passedCheckIds ?? {}), [["__proto__", "p"]]);
      yield* Ref.set(watch, learnt);
      yield* Ref.set(fingerprint, { status: "proto-again", remarks: "remarks-1" });
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 3);
      // Nothing woke, and the identity the watch already holds is no change to record.
      assert.lengthOf(yield* Ref.get(syncs), 2);
    }),
);

// regression: a watch's failed identities were never compared, so a change in them alone
// was not recorded
it.effect("records changed failed identities alone, and ignores their key order", () =>
  Effect.gen(function* () {
    const failing = (name: string, id: string): PullRequestCheck => ({
      ...passed(name, id),
      status: "failure",
      required: false,
    });
    const known: ThreadPullRequestWatch = {
      ...settledWatch,
      passedChecks: ["A", "B"],
      failedChecks: ["lint", "test"],
      passedCheckIds: { A: "a", B: "b" },
      checksPending: false,
    };
    const { reactor, syncs, detailReads, watch, fingerprint } = yield* reactorWith({
      watch: known,
      detail: { checks: [passed("A"), passed("B"), failing("lint", "l1"), failing("test", "t1")] },
    });
    // The failures are the ones the watch knows by name; their identities alone are new.
    yield* reactor.sweep;
    assert.equal(yield* Ref.get(detailReads), 1);
    const [recorded, ...extra] = yield* Ref.get(syncs);
    assert.lengthOf(extra, 0);
    assert.isUndefined(recorded?.wake);
    assert.deepEqual(recorded?.watch?.failedCheckIds, { lint: "l1", test: "t1" });
    assert.equal(recorded?.watch?.passedChecks.join(), "A,B");
    // The same identities in another key order are no change.
    const recordedWatch = recorded?.watch;
    assert.isDefined(recordedWatch);
    if (recordedWatch === undefined || recordedWatch === null) return;
    yield* Ref.set(watch, { ...recordedWatch, failedCheckIds: { test: "t1", lint: "l1" } });
    yield* Ref.set(fingerprint, { status: "reordered", remarks: "remarks-1" });
    yield* TestClock.adjust("2 minutes");
    yield* reactor.sweep;
    assert.equal(yield* Ref.get(detailReads), 2);
    assert.lengthOf(yield* Ref.get(syncs), 1);
  }),
);

// regression: a truncated check list kept every sweep reading again, even once the host showed
// nothing running
it.effect(
  "rereads a running suite every sweep, but not a truncated list with nothing running",
  () =>
    Effect.gen(function* () {
      const { reactor, syncs, detailReads, detail, fingerprint } = yield* reactorWith({
        watch: { ...settledWatch, passedCheckIds: { A: "a", B: "b" }, checksPending: false },
        detail: { checksTruncated: true },
      });
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 1);
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 1);
      assert.deepEqual(yield* Ref.get(syncs), []);

      // A suite between jobs is still running, so each sweep reads again until it is done.
      yield* Ref.set(detail, gapDetail({ checksInProgress: true }));
      yield* Ref.set(fingerprint, { status: "running", remarks: "remarks-1" });
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 2);
      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.equal(yield* Ref.get(detailReads), 3);
      assert.isTrue((yield* Ref.get(syncs)).every((sync) => sync.wake === undefined));
    }),
);

it.effect("caps the finished close-command set at MAX_FINISHED_COMMAND_IDS", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:bounded-finished");
    const listeners = new Map<string, (event: OrchestrationV2DomainEvent) => void>();
    const watchReads = yield* Ref.make(0);
    const filled = yield* Deferred.make<void>();
    const reaccepted = yield* Deferred.make<void>();
    const reactor = yield* makeWatchReactor.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(EventSink.EventSinkV2)({
            listen: (type, handler) =>
              Effect.sync(() => {
                listeners.set(type, handler as (event: OrchestrationV2DomainEvent) => void);
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadsWithPullRequests: () =>
              Ref.updateAndGet(watchReads, (count) => count + 1).pipe(
                Effect.tap((count) =>
                  count === MAX_FINISHED_COMMAND_IDS + 1
                    ? Deferred.succeed(filled, undefined)
                    : count === MAX_FINISHED_COMMAND_IDS + 2
                      ? Deferred.succeed(reaccepted, undefined)
                      : Effect.void,
                ),
                Effect.as([]),
              ),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({}),
          Layer.mock(PullRequestService.PullRequestService)({}),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(7)),
          ),
        ),
      ),
    );
    yield* reactor.start();
    const emitTurnItem = listeners.get("turn-item.updated")!;
    assert.isDefined(emitTurnItem);
    const emitClose = (id: string) =>
      emitTurnItem({
        id: EventId.make(`evt:${id}`),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id,
          type: "command_execution",
          status: "completed",
          input: "gh pr merge 42",
          output: "",
        },
      } as unknown as OrchestrationV2DomainEvent);

    // Emit MAX_FINISHED_COMMAND_IDS + 1 distinct completed close commands.
    for (let index = 0; index <= MAX_FINISHED_COMMAND_IDS; index += 1) {
      emitClose(`cmd:${index}`);
    }
    yield* Deferred.await(filled);
    const readsAfterFill = yield* Ref.get(watchReads);
    assert.equal(readsAfterFill, MAX_FINISHED_COMMAND_IDS + 1);

    // The newest ID is still deduplicated, while the evicted oldest ID (cmd:0) is accepted again.
    emitClose(`cmd:${MAX_FINISHED_COMMAND_IDS}`);
    emitClose("cmd:0");
    yield* Deferred.await(reaccepted);
    assert.equal(yield* Ref.get(watchReads), readsAfterFill + 1);
  }),
);
