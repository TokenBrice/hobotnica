import * as NodeServices from "@effect/platform-node/NodeServices";
import { SourceControlProviderKind } from "@hobotnica/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  GitManagerError,
  ProjectId,
  EventId,
  ProviderInstanceId,
  MessageId,
  RunId,
  type OrchestrationV2Run,
  ThreadId,
  TurnItemId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  type PullRequestSummary,
  type ServerSettings as ContractServerSettings,
  type ServerSettingsPatch,
} from "@hobotnica/contracts";
import { applyServerSettingsPatch } from "@hobotnica/shared/serverSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as WorktreeSetupRunner from "../project/WorktreeSetupRunner.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";
import { tryWorkspaceCleanupReservation } from "../workspace/workspaceLease.ts";
import {
  commands as testCommands,
  events,
  runFixture,
  threadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    ...overrides,
  };
}

function persistedLink(
  state: "open" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A pull request watch whose checks finished holds nothing, yet still keeps the thread.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("settles a thread that still carries a pin or snooze from before their removal", () => {
    const legacy = {
      ...shell(),
      pinnedAt: at(-DAY_MS),
      pinOrderKey: "m",
      snoozedUntil: at(DAY_MS),
      snoozedAt: at(-60 * 60 * 1_000),
    };
    expect(ThreadSettlementService.isAutoSettlementCandidate(legacy, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: legacy,
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: 7,
        autoSettleOnMerge: false,
      }),
    ).toEqual(at(-30 * DAY_MS));
  });
});

describe.each(["project", "global"] as const)("a %s Chief of Staff thread", (scope) => {
  it("is never an automatic settlement candidate", () => {
    expect(ThreadSettlementService.isAutoSettlementCandidate(shell(), NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({ chiefOfStaffScope: scope }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it.each([
    { reason: "inactivity", pullRequest: null, autoSettleAfterDays: 2, autoSettleOnMerge: false },
    {
      reason: "a pull request merge",
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    },
  ])("does not settle after $reason", ({ reason: _reason, ...settings }) => {
    const thread = shell({ latestUserMessageAt: at(-4 * DAY_MS) });
    const input = { ...settings, thread, nowMs: NOW_MS };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, chiefOfStaffScope: scope },
      }),
    ).toBeNull();
  });
});

describe("resolveAutoSettlementAt", () => {
  it("keeps threads with a PR from inactivity settlement only when asked", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("settles an idle thread with an open persisted link only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink("open", at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // The open link outranks a merged lookup, so only inactivity can settle it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("keeps an idle thread whose persisted link was never synced", () => {
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: shell({
          latestUserMessageAt: at(-4 * DAY_MS),
          pullRequests: [persistedLink(null, at(-5 * DAY_MS))],
        }),
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: 3,
        autoSettleOnMerge: true,
        autoSettleKeepPullRequests: false,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: false,
      }),
    ).toEqual(shell().createdAt);
  });

  it("settles on merge after automatic agent wakes, but not after the thread is resumed", () => {
    const woken = shell({
      latestUserMessageAt: at(-30 * 60 * 1_000),
      latestResumingMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunRequestedAt: at(-30 * 60 * 1_000),
      latestRunCompletedAt: at(-29 * 60 * 1_000),
    });
    const input = {
      thread: woken,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-29 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...woken, latestResumingMessageAt: at(-30 * 60 * 1_000) },
      }),
    ).toBeNull();
  });

  it("does not settle on pull requests that were already merged when linked", () => {
    const link = (number: number, linkedAt: DateTime.Utc, mergedAt: DateTime.Utc) => ({
      host: "example.test",
      repository: "owner/repository",
      number,
      url: `https://example.test/owner/repository/pull/${number}`,
      source: "agent" as const,
      linkedAt: DateTime.formatIso(linkedAt),
      snapshot: {
        state: "merged" as const,
        title: "Pull request",
        headBranch: `feature-${number}`,
        baseBranch: "main",
        isDraft: false,
        updatedAt: DateTime.formatIso(mergedAt),
        syncedAt: DateTime.formatIso(linkedAt),
        mergedAt: DateTime.formatIso(mergedAt),
      },
      stack: null,
    });
    const recorded = link(1, at(-50 * 60 * 1_000), at(-55 * 60 * 1_000));
    const input = {
      thread: shell({
        latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
        latestRunCompletedAt: at(-45 * 60 * 1_000),
        pullRequests: [recorded],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: {
          ...input.thread,
          pullRequests: [recorded, link(2, at(-90 * 60 * 1_000), at(-40 * 60 * 1_000))],
        },
      }),
    ).toEqual(at(-45 * 60 * 1_000));
  });
});

const NOW = "2026-08-28T12:00:00.000Z";
const PROJECT_ID = ProjectId.make("settlement-project");

describe("autoSettlementSettingsKey", () => {
  it("distinguishes a project that inherits the threshold from one that disables it", () => {
    const inherits = ThreadSettlementService.autoSettlementSettingsKey({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: { [PROJECT_ID]: { sidebarAutoSettleOnMerge: true } },
    });
    const never = ThreadSettlementService.autoSettlementSettingsKey({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [PROJECT_ID]: { sidebarAutoSettleOnMerge: true, sidebarAutoSettleAfterDays: null },
      },
    });
    assert.notStrictEqual(inherits, never);
  });
});

type AutoSettleCommand = Extract<
  Parameters<Orchestrator.OrchestratorV2Shape["dispatch"]>[0],
  { readonly type: "thread.auto-settle" }
>;

const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

function makeProject(
  id: ProjectId = PROJECT_ID,
  workspaceRoot = "/workspace/project",
): OrchestrationProjectShell {
  return {
    id,
    title: `Project ${id}`,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: NOW,
  };
}

function makeThread(id: string, overrides: Partial<SettlementShell> = {}): SettlementShell {
  return shell({
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    latestUserMessageAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    ...overrides,
  });
}

type SettlementSnapshot = Omit<OrchestrationV2ShellSnapshot, "threads"> & {
  readonly threads: ReadonlyArray<SettlementShell>;
};

function makeSnapshot(
  threads: ReadonlyArray<SettlementShell>,
  projects: ReadonlyArray<OrchestrationProjectShell> = [makeProject()],
): SettlementSnapshot {
  return {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects,
    threads,
    archivedThreads: [],
  };
}

function makePullRequestSummary(input: {
  readonly projectId: ProjectId;
  readonly repository: string;
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt?: string;
}): PullRequestSummary {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: input.projectId,
    repository: input.repository,
    number: input.number,
    title: "Pull request",
    url: `https://example.test/${input.repository}/pull/${input.number}`,
    state: input.state,
    headBranch: "feature",
    baseBranch: "main",
    updatedAt: input.updatedAt ?? NOW,
  };
}

function makeBranchPullRequest(state: "open" | "closed" | "merged") {
  return {
    number: 42,
    title: "Pull request",
    url: "https://example.test/owner/repository/pull/42",
    baseRef: "main",
    headRef: "feature",
    state,
    repositoryKey: "example.test/owner/repository",
    updatedAt: NOW,
    closedAt: state === "closed" ? NOW : null,
    mergedAt: state === "merged" ? NOW : null,
  } satisfies GitManager.GitBranchPullRequest;
}

// GitManager rereads git state on request, and by default whenever its
// remembered answer is merged or closed.
function readsFreshGitState(
  options: Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1],
): boolean {
  return (
    options?.refresh === true ||
    options?.freshGitState === true ||
    options?.confirmTerminal !== false
  );
}

interface HarnessOptions {
  readonly snapshot: SettlementSnapshot;
  readonly settings?: ContractServerSettings;
  readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
  readonly pullRequestSummary?: PullRequestService.PullRequestService["Service"]["summary"];
  readonly realPath?: FileSystem.FileSystem["realPath"];
  readonly existingWorktreePaths?: ReadonlyArray<string>;
  readonly unreadablePaths?: ReadonlyArray<string>;
  readonly onDispatch?: (command: AutoSettleCommand) => Effect.Effect<void>;
  readonly onStopOnSettle?: (threadId: string) => Effect.Effect<void>;
  readonly runForThread?: WorktreeSetupRunner.WorktreeSetupRunner["Service"]["runForThread"];
  readonly isActiveScript?: (
    threadId: string,
    trigger?: "setup" | "settle",
  ) => Effect.Effect<boolean>;
  readonly currentThreads?: ReadonlyArray<OrchestrationV2AppThread>;
  readonly projections?: ProjectionStore.ProjectionStoreV2Shape;
}

const makeHarness = Effect.fn("makeThreadSettlementHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshots = yield* Ref.make(options.snapshot);
  const snapshotReadCount = yield* Ref.make(0);
  const snapshotReads = yield* Queue.unbounded<number>();
  const candidateReads = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
  const settings = yield* Ref.make(options.settings ?? DEFAULT_SERVER_SETTINGS);
  const settingsReadCount = yield* Ref.make(0);
  const settingsChanges = yield* PubSub.unbounded<ContractServerSettings>();
  const mergedPullRequests = yield* PubSub.unbounded<PullRequestService.PullRequestMergeEvent>();
  const pullRequestRefreshes = yield* PubSub.unbounded<number>();
  const commands = yield* Ref.make<ReadonlyArray<AutoSettleCommand>>([]);
  const branchCalls = yield* Ref.make<
    ReadonlyArray<{ readonly cwd: string; readonly branch: string }>
  >([]);
  const summaryCalls = yield* Ref.make<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly repository: string;
      readonly number: number;
    }>
  >([]);
  const summaryRecovery = yield* Ref.make<ReadonlyArray<boolean | undefined>>([]);
  const invalidatedCwds = yield* Ref.make<ReadonlyArray<string>>([]);
  const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const observedEvents = yield* Queue.unbounded<EventId>();
  const stoppedOnSettle = yield* Queue.unbounded<{ readonly threadId: string }>();
  const scriptRuns = yield* Queue.unbounded<WorktreeSetupRunner.WorktreeSetupRunnerInput>();

  const updateSettings = (patch: ServerSettingsPatch) =>
    Effect.gen(function* () {
      const next = applyServerSettingsPatch(yield* Ref.get(settings), patch);
      yield* Ref.set(settings, next);
      yield* PubSub.publish(settingsChanges, next);
      return next;
    });

  const branchPullRequest: GitManager.GitManager["Service"]["branchPullRequest"] = (
    input,
    lookupOptions,
  ) =>
    Ref.update(branchCalls, (calls) => [...calls, input]).pipe(
      Effect.andThen(options.branchPullRequest?.(input, lookupOptions) ?? Effect.succeed(null)),
    );
  const pullRequestSummary: PullRequestService.PullRequestService["Service"]["summary"] = (
    input,
    readOptions,
  ) =>
    Effect.gen(function* () {
      yield* Ref.update(summaryCalls, (calls) => [...calls, input]);
      yield* Ref.update(summaryRecovery, (values) => [
        ...values,
        readOptions?.recoverTransientFailure,
      ]);
      return yield* (
        options.pullRequestSummary?.(input, readOptions) ??
        Effect.succeed(
          makePullRequestSummary({
            ...input,
            state: "open",
          }),
        )
      );
    });

  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) => {
    if (command.type !== "thread.auto-settle") {
      return Effect.die(new Error(`Unexpected command: ${command.type}`));
    }
    return Ref.update(commands, (recorded) => [...recorded, command]).pipe(
      Effect.andThen(options.onDispatch?.(command) ?? Effect.void),
      Effect.as({ sequence: 1, storedEvents: [] }),
    );
  };

  const serverSettings = ServerSettings.ServerSettingsService.of({
    start: Effect.void,
    ready: Effect.void,
    getSettings: Ref.update(settingsReadCount, (count) => count + 1).pipe(
      Effect.andThen(Ref.get(settings)),
    ),
    getSourceControlSettings: Ref.get(settings),
    updateSettings,
    mutateSettings: () => Effect.die("Unexpected settings mutation"),
    updateProviderInstance: () => Effect.die("Unexpected provider mutation"),
    withSettingsSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
    streamChanges: Stream.fromPubSub(settingsChanges),
    subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
  });

  const layerDependencies = Layer.mergeAll(
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () => Ref.get(snapshots).pipe(Effect.map((snapshot) => snapshot.projects)),
      getShell: (projectId) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            Option.fromNullishOr(snapshot.projects.find((project) => project.id === projectId)),
          ),
        ),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadsWithPullRequests: (_threadId, readOptions) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            snapshot.threads
              .filter(
                (thread) => readOptions?.includeArchived === true || thread.archivedAt === null,
              )
              .map((thread) => ({ ...thread, pullRequests: thread.pullRequests ?? [] })),
          ),
        ),
      getThreadWorktreePaths: (input) =>
        Effect.succeed(
          (options.currentThreads ?? []).flatMap((thread) =>
            thread.deletedAt === null &&
            (input?.includeArchived || thread.archivedAt === null) &&
            thread.worktreePath !== null
              ? [{ threadId: thread.id, worktreePath: thread.worktreePath }]
              : [],
          ),
        ),
      findThread: (id) =>
        Effect.succeed(options.currentThreads?.find((thread) => thread.id === id) ?? null),
      ...options.projections,
      getSettlementCandidates: (threadId) =>
        Ref.update(candidateReads, (reads) => [...reads, threadId]).pipe(
          Effect.andThen(Ref.updateAndGet(snapshotReadCount, (count) => count + 1)),
          Effect.tap((count) => Queue.offer(snapshotReads, count)),
          Effect.andThen(
            options.projections?.getSettlementCandidates(threadId) ??
              Ref.get(snapshots).pipe(
                Effect.map((snapshot) =>
                  threadId === undefined
                    ? snapshot.threads
                    : snapshot.threads.filter((thread) => thread.id === threadId),
                ),
              ),
          ),
        ),
      getThread: (threadId) => {
        if (options.projections) return options.projections.getThread(threadId);
        const thread = options.currentThreads?.find((candidate) => candidate.id === threadId);
        return thread
          ? Effect.succeed(thread)
          : Effect.die(new Error(`Unexpected thread read: ${threadId}`));
      },
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamReactorEvents: () =>
        Stream.fromPubSub(domainEvents).pipe(
          Stream.tap((event) => Queue.offer(observedEvents, event.id)),
        ),
      dispatch,
      latestThreadEventSequence: Effect.succeed(13),
    }),
    Layer.mock(WorktreeSetupRunner.WorktreeSetupRunner)({
      runForThread: (input) =>
        Queue.offer(scriptRuns, input).pipe(
          Effect.andThen(
            options.runForThread?.(input) ?? Effect.succeed({ status: "no-script" } as const),
          ),
        ),
      isActive: (threadId, trigger) =>
        options.isActiveScript?.(threadId, trigger) ?? Effect.succeed(false),
      stopOnSettle: (threadId) =>
        Queue.offer(stoppedOnSettle, { threadId }).pipe(
          Effect.andThen(options.onStopOnSettle?.(threadId) ?? Effect.void),
        ),
    }),
    Layer.mock(GitManager.GitManager)({
      branchPullRequest,
      invalidateStatus: (cwd) => Ref.update(invalidatedCwds, (cwds) => [...cwds, cwd]),
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      summary: pullRequestSummary,
      subscribeMerges: PubSub.subscribe(mergedPullRequests).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      ),
      subscribeRefreshes: Stream.fromPubSub(pullRequestRefreshes),
    }),
    Layer.succeed(ServerSettings.ServerSettingsService, serverSettings),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    FileSystem.layerNoop({
      realPath: options.realPath ?? ((path) => Effect.succeed(path)),
      exists: (path) =>
        options.unreadablePaths?.includes(path)
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "exists",
                pathOrDescriptor: path,
              }),
            )
          : Effect.succeed(options.existingWorktreePaths?.includes(path) ?? false),
    }),
    Path.layer,
  );

  return {
    activation,
    settings,
    snapshots,
    snapshotReadCount,
    settingsReadCount,
    snapshotReads,
    candidateReads,
    commands,
    branchCalls,
    summaryCalls,
    summaryRecovery,
    invalidatedCwds,
    stoppedOnSettle,
    scriptRuns,
    observedEvents,
    publishEvent: (event: OrchestrationV2DomainEvent) => PubSub.publish(domainEvents, event),
    updateSettings,
    publishRefresh: PubSub.publish(pullRequestRefreshes, 1),
    publishMerge: PubSub.publish(mergedPullRequests, {
      projectId: PROJECT_ID,
      repository: "owner/repository",
      number: 42,
      mergedAt: NOW,
    }),
    layerCleanup: ThreadSettlementService.layerCleanup.pipe(
      Layer.provide(
        Layer.mock(SecretRequests.SecretRequests)({ revokeThreadSecrets: () => Effect.void }),
      ),
      Layer.provide(layerDependencies),
      Layer.provideMerge(EffectOutbox.layer.pipe(Layer.provide(SqliteTestkit.layerMemory))),
    ),
    layer: Layer.effect(
      ThreadSettlementService.ThreadSettlementServiceV2,
      ThreadSettlementService.make,
    ).pipe(Layer.provide(layerDependencies)),
  };
});

const startHarness = Effect.fn("startThreadSettlementHarness")(function* (
  reactor: ThreadSettlementService.ThreadSettlementServiceV2["Service"],
  activation: Deferred.Deferred<void>,
  snapshotReads: Queue.Queue<number>,
) {
  yield* reactor.start();
  yield* Deferred.succeed(activation, undefined);
  yield* Queue.take(snapshotReads);
  yield* reactor.drain;
});

const projectionStoreSql = ProjectionStore.layer.pipe(
  Layer.provideMerge(SqliteTestkit.layerMemory),
);

const appThread = (
  id: string,
  settledOverride: OrchestrationV2AppThread["settledOverride"],
  worktreePath: string | null = null,
): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  return threadFixture({
    id: threadId,
    projectId: PROJECT_ID,
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    worktreePath,
    createdAt: DateTime.makeUnsafe(NOW),
    settledOverride,
    settledAt: settledOverride === "settled" ? DateTime.makeUnsafe(NOW) : null,
  });
};
const settledEvent = (thread: OrchestrationV2AppThread): OrchestrationV2DomainEvent => ({
  type: "thread.settled",
  id: EventId.make(`event:settled:${thread.id}`),
  threadId: thread.id,
  occurredAt: DateTime.makeUnsafe(NOW),
  payload: thread,
});

const runSettlementCleanup = Effect.fn("runSettlementCleanup")(function* (
  thread: OrchestrationV2AppThread,
) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const cleanup = yield* ThreadSettlementService.ThreadSettlementCleanup;
  const workerId = "settle-test-worker";
  const effectId = `effect:${thread.id}`;
  const settledAtMs = DateTime.toEpochMillis(thread.settledAt!);
  yield* outbox.enqueue([
    {
      id: effectId,
      threadId: thread.id,
      commandId: CommandId.make(`command:${thread.id}`),
      request: { type: "thread.settle-cleanup", settledAtMs },
    },
  ]);
  assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, effectId);
  yield* cleanup.cleanUpSettledThread({ threadId: thread.id, settledAtMs, effectId, workerId });
  assert.isTrue(yield* outbox.succeed({ effectId, workerId }));
});

const createSettlementThread = (thread: OrchestrationV2AppThread) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch(
      testCommands.threadCreate({
        commandId: CommandId.make(`create:${thread.id}`),
        threadId: thread.id,
        projectId: thread.projectId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
      }),
    ),
  );

const makeSettlementReplayLayer = (
  options?: Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2],
) =>
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-settlement" },
    ProviderAdapterRegistryTestkit.layerFromAdapters([]),
    { ...options, runEffectWorker: false },
  );

it.effect(
  "rejects settlement when a same-ms reorder advanced the sequence without touching updatedAt",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = appThread("settlement-reorder-race", null);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* createSettlementThread(thread);
      const observedSequence = yield* orchestrator.latestThreadEventSequence;
      const snapshot = yield* orchestrator.getThreadProjection(thread.id);
      yield* orchestrator.dispatch({
        type: "thread.active.reorder",
        commandId: CommandId.make("reorder-race"),
        threadId: thread.id,
        orderKey: "m",
      });
      const result = yield* orchestrator
        .dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("settle-race"),
          threadId: thread.id,
          snapshotAt: snapshot.thread.updatedAt,
          observedSequence,
        })
        .pipe(Effect.exit);
      const current = (yield* orchestrator.getThreadProjection(thread.id)).thread;
      assert.isTrue(Exit.isFailure(result));
      assert.deepEqual(current.updatedAt, snapshot.thread.updatedAt);
      assert.equal(current.activeOrderKey, "m");
      assert.isNull(current.settledAt);
    }).pipe(Effect.provide(makeSettlementReplayLayer())),
);

it.effect(
  "drains settlement cleanup after reopening SQLite and warns about an interrupted launch",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreePath = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-settlement-" });
      const database = SqlitePersistence.layerFromPath(
        path.join(worktreePath, "state.sqlite"),
      ).pipe(Layer.provide(NodeServices.layer));
      const thread = appThread("durable-settlement", null, worktreePath);
      const settle = {
        type: "thread.settle",
        commandId: CommandId.make("settle-durable"),
        threadId: thread.id,
      } as const;
      const actions = yield* Ref.make<readonly string[]>([]);
      const attempts = yield* Ref.make(0);
      const launched = yield* Deferred.make<void>();
      const warnings: unknown[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      });
      const scripts = Layer.mock(WorktreeSetupRunner.WorktreeSetupRunner)({
        stopOnSettle: (threadId) =>
          Ref.update(actions, (entries) => [...entries, `stop:${threadId}`]),
        runForThread: (input) =>
          Effect.gen(function* () {
            assert.equal(input.threadId, thread.id);
            assert.equal(input.worktreePath, worktreePath);
            if ((yield* Ref.updateAndGet(attempts, (count) => count + 1)) === 1) {
              return yield* new WorktreeSetupRunner.WorktreeSetupOperationError({
                threadId: thread.id,
                worktreePath,
                operation: "spawn",
                cause: "simulated launch failure",
              });
            }
            yield* Ref.update(actions, (entries) => [...entries, input.trigger!]);
            yield* Deferred.succeed(launched, undefined);
            return yield* Effect.never;
          }),
      });
      const replayLayer = makeSettlementReplayLayer({ databaseLayer: database });
      const cleanup = ThreadSettlementService.layerCleanup.pipe(
        Layer.provide(
          Layer.mergeAll(
            EffectOutbox.layer,
            ProjectionStore.layer,
            ProjectStore.layer,
            ServerSettings.layerTest(),
            Layer.mock(SecretRequests.SecretRequests)({ revokeThreadSecrets: () => Effect.void }),
            scripts,
          ).pipe(Layer.provide(database)),
        ),
        Layer.provide(NodeServices.layer),
      );
      const workerLayer = replayLayer.pipe(Layer.provide(cleanup), Layer.provideMerge(database));

      const effectId = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* createSettlementThread(thread);
        const receipt = yield* orchestrator.dispatch(settle);
        assert.isTrue(receipt.storedEvents.some(({ event }) => event.type === "thread.settled"));
        const [effect] = yield* outbox.listByCommandId(settle.commandId);
        assert.equal(effect?.request.type, "thread.settle-cleanup");
        assert.equal(effect?.status, "pending");
        assert.equal(
          Option.getOrThrow(yield* outbox.claimNext({ workerId: "exited" })).id,
          effect?.id,
        );
        return effect!.id;
      }).pipe(Effect.provide(replayLayer));
      assert.deepEqual(yield* Ref.get(actions), []);

      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        assert.deepEqual(yield* outbox.reconcileAfterProcessLoss(), { requeued: 1, cancelled: 0 });
        assert.equal(yield* worker.drain(), 1);
        assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "pending");
        yield* TestClock.adjust("200 millis");
        const running = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(launched);
        yield* Fiber.interrupt(running);
        const effect = Option.getOrThrow(yield* outbox.get(effectId));
        assert.equal(effect.status, "running");
        assert.deepInclude(effect.request, { scriptClaimed: true });
      }).pipe(Effect.provide(workerLayer));

      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        assert.deepEqual(yield* outbox.reconcileAfterProcessLoss(), { requeued: 1, cancelled: 0 });
        yield* orchestrator.dispatch({
          ...settle,
          commandId: CommandId.make("settle-durable-repeat"),
        });
        assert.equal(yield* worker.drain(), 1);
        assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "succeeded");
      }).pipe(
        Effect.provide(
          workerLayer.pipe(
            Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
          ),
        ),
      );
      assert.equal(yield* Ref.get(attempts), 2);
      assert.deepEqual(yield* Ref.get(actions), [
        `stop:${thread.id}`,
        `stop:${thread.id}`,
        "settle",
      ]);
      assert.deepEqual(warnings, [
        [
          "Settle script launch skipped after an interrupted claim with an uncertain outcome",
          { threadId: thread.id, effectId, settledAtMs: Date.parse(NOW) },
        ],
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("enqueues cleanup when a thread re-settles at the same time", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const thread = appThread("re-settle-cleanup", null);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* createSettlementThread(thread);
    const settle = {
      type: "thread.settle",
      commandId: CommandId.make("settle-first"),
      threadId: thread.id,
      settledAt: DateTime.makeUnsafe(NOW),
    } as const;
    yield* orchestrator.dispatch(settle);
    const workerId = "resettle-test";
    const first = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
    assert.isTrue(yield* outbox.succeed({ effectId: first.id, workerId }));
    yield* orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make("unsettle"),
      threadId: thread.id,
      reason: "user",
    });
    const resettle = { ...settle, commandId: CommandId.make("settle-again") };
    yield* orchestrator.dispatch(resettle);
    yield* orchestrator.dispatch(resettle);
    const effects = yield* outbox.listByCommandId(resettle.commandId);
    assert.lengthOf(effects, 1);
    const second = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
    assert.equal(second.id, effects[0]?.id);
    assert.notEqual(second.id, first.id);
    assert.deepEqual(second.request, first.request);
  }).pipe(Effect.provide(makeSettlementReplayLayer())),
);

describe("ThreadSettlementServiceV2 worker", () => {
  it.effect("skips settings and PR decisions for recent branchless threads", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const threads = Array.from({ length: 32 }, (_, index) =>
        makeThread(`recent-${index}`, {
          updatedAt: DateTime.makeUnsafe(NOW),
          latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS),
        }),
      );
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(threads),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        assert.deepEqual(yield* Ref.get(fixture.commands), []);
        assert.deepEqual(yield* Ref.get(fixture.branchCalls), []);
        assert.equal(yield* Ref.get(fixture.settingsReadCount), 2);
        yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 1 });
        yield* Queue.take(fixture.snapshotReads);
        yield* service.drain;
        assert.deepEqual(
          new Set((yield* Ref.get(fixture.commands)).map((command) => command.threadId)),
          new Set(threads.map((thread) => thread.id)),
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect("settles a merged pull request stored only in the thread links", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("merged-link", {
        pullRequests: [
          {
            host: "example.test",
            repository: "owner/repository",
            number: 42,
            url: "https://example.test/owner/repository/pull/42",
            source: "manual",
            linkedAt: "2026-08-20T00:00:00.000Z",
            snapshot: {
              state: "merged",
              title: "Pull request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: NOW,
              syncedAt: NOW,
              mergedAt: NOW,
            },
            stack: null,
          },
        ],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("sweeps past idle and merged Chief of Staff threads", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const linkedAt = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");
      const link = persistedLink("open", linkedAt);
      const mergedLink = {
        ...link,
        snapshot: { ...link.snapshot!, state: "merged" as const, mergedAt: NOW },
      };
      const recent = DateTime.makeUnsafe("2026-08-27T00:00:00.000Z");
      const threads = ([undefined, "project", "global"] as const).flatMap((scope) => {
        const role = scope === undefined ? {} : { chiefOfStaffScope: scope };
        return [
          makeThread(`idle-${scope ?? "plain"}`, role),
          // Too recent for inactivity, so only its merged pull request can settle it.
          makeThread(`merged-${scope ?? "plain"}`, {
            ...role,
            latestUserMessageAt: recent,
            pullRequests: [mergedLink],
          }),
        ];
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(threads),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleOnMerge: true,
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
        ).toEqual(["idle-plain", "merged-plain"]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles an idle thread with an open persisted link on the inactivity sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("open-link", {
        pullRequests: [persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"))],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: false,
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("keeps idle unlinked branch threads with an open PR under retention", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const earlier = "2026-08-19T00:00:00.000Z";
      const openPr = makeThread("idle-open", {
        branch: "open",
        latestUserMessageAt: DateTime.makeUnsafe(earlier),
      });
      const reused = makeThread("idle-reused", { branch: "reused" });
      const link = persistedLink("open", DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"));
      const reusedOwner = makeThread("archived-reused-owner", {
        branch: "reused",
        archivedAt: DateTime.makeUnsafe("2026-07-02T00:00:00.000Z"),
        pullRequests: [
          {
            ...link,
            snapshot: { ...link.snapshot!, state: "merged", mergedAt: "2026-07-01T00:00:00.000Z" },
          },
        ],
      });
      const noPr = makeThread("idle-none", { branch: "none" });
      const merged = makeThread("idle-merged", { branch: "merged" });
      const failed = makeThread("idle-failed", { branch: "failed" });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([openPr, reused, reusedOwner, noPr, merged, failed]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: true,
        },
        branchPullRequest: ({ branch, cwd }, options) =>
          branch === "open"
            ? Effect.succeed(makeBranchPullRequest("open"))
            : branch === "reused"
              ? Effect.succeed(
                  options?.freshGitState === true
                    ? { ...makeBranchPullRequest("open"), number: 43 }
                    : { ...makeBranchPullRequest("merged"), mergedAt: "2026-07-01T00:00:00.000Z" },
                )
              : branch === "merged"
                ? Effect.succeed({ ...makeBranchPullRequest("merged"), mergedAt: earlier })
                : branch === "failed"
                  ? Effect.fail(
                      new GitManagerError({
                        operation: "branchPullRequest",
                        cwd,
                        detail: "failed",
                      }),
                    )
                  : Effect.succeed(null),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
        ).toEqual([failed.id, merged.id, noPr.id]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles only the project opted in while environment settlement is disabled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("project-opt-in", {
        latestRunCompletedAt: DateTime.makeUnsafe("2026-08-25T00:00:00.000Z"),
      });
      const other = makeThread("environment-off", { projectId: ProjectId.make("other-project") });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread, other]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          projectSettingsOverrides: { [PROJECT_ID]: { sidebarAutoSettleAfterDays: 2 } },
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const commands = yield* Ref.get(fixture.commands);
        expect(commands.map((command) => command.threadId)).toEqual([thread.id]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("stops settling the rest of a sweep once auto-settlement is turned off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      // Sweeps settle 8 threads at a time, so the ninth starts after a dispatch turned it off.
      const threads = Array.from({ length: 9 }, (_, index) => makeThread(`idle-${index}`));
      let disable: Effect.Effect<unknown> = Effect.void;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(threads),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
        onDispatch: () => disable,
      });
      disable = fixture.updateSettings({ sidebarAutoSettleAfterDays: null });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const settled = (yield* Ref.get(fixture.commands)).map((command) => command.threadId);
        expect(settled).not.toContain(threads[8]!.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "drains idle subagents of a settled parent and retries busy children without PR lookups",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("subagent-parent", "settled");
        const child = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) => ({
          ...appThread(id, null),
          branch: "feature",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
          ...overrides,
        });
        const empty = child("empty");
        const recent = child("recent");
        const busy = child("busy");
        // A child pinned before pinning was removed settles like any other idle child.
        const legacyPinned = { ...child("legacy-pinned"), pinnedAt: DateTime.makeUnsafe(NOW) };
        for (const thread of [
          parent,
          empty,
          recent,
          busy,
          legacyPinned,
          child("opted-out", { autoSettleDisabledAt: DateTime.makeUnsafe(NOW) }),
        ]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const run = (threadId: ThreadId, status: "running" | "completed"): OrchestrationV2Run =>
          runFixture({
            id: RunId.make(`run:${threadId}`),
            threadId,
            providerInstanceId: parent.providerInstanceId,
            modelSelection: parent.modelSelection,
            userMessageId: MessageId.make(`message:${threadId}`),
            status,
            requestedAt: DateTime.makeUnsafe(NOW),
            startedAt: DateTime.makeUnsafe(NOW),
            completedAt: status === "completed" ? DateTime.makeUnsafe(NOW) : null,
          });
        for (const payload of [run(recent.id, "completed"), run(busy.id, "running")]) {
          yield* store.apply({
            type: "run.created",
            id: EventId.make(`created:${payload.id}`),
            threadId: payload.threadId,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
          onDispatch: (command) =>
            store.getThread(command.threadId).pipe(
              Effect.flatMap((thread) =>
                store.apply(
                  settledEvent({
                    ...thread,
                    settledOverride: "settled",
                    settledAt: DateTime.makeUnsafe(NOW),
                  }),
                ),
              ),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          const commands = yield* Ref.get(fixture.commands);
          expect(commands.map((command) => command.threadId).toSorted()).toEqual([
            empty.id,
            legacyPinned.id,
            recent.id,
          ]);
          for (const command of commands) {
            expect(command.snapshotAt).toEqual(DateTime.makeUnsafe(NOW));
            expect(command.observedSequence).toBe(13);
            expect(command.settledAt).toBeUndefined();
          }
          const finished: OrchestrationV2DomainEvent = events.runUpdated({
            id: "busy:completed",
            threadId: busy.id,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: run(busy.id, "completed"),
          });
          yield* store.apply(finished);
          yield* fixture.publishEvent(finished);
          yield* Queue.take(fixture.snapshotReads);
          yield* service.drain;
          const settled = (yield* Ref.get(fixture.commands)).map((command) => command.threadId);
          expect(settled.at(-1)).toBe(busy.id);
          expect(settled.toSorted()).toEqual(
            [empty.id, legacyPinned.id, recent.id, busy.id].toSorted(),
          );
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("settles a finished subagent whose active parent never settles", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const parent = appThread("active-parent", null);
      const child = {
        ...appThread("finished-child", null),
        lineage: {
          rootThreadId: parent.id,
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
        },
      };
      for (const thread of [parent, child]) {
        yield* store.apply({
          type: "thread.created",
          id: EventId.make(`created:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        });
      }
      const run: OrchestrationV2Run = runFixture({
        id: RunId.make(`run:${child.id}`),
        threadId: child.id,
        providerInstanceId: parent.providerInstanceId,
        modelSelection: parent.modelSelection,
        userMessageId: MessageId.make(`message:${child.id}`),
        status: "completed",
        requestedAt: DateTime.makeUnsafe(NOW),
        startedAt: DateTime.makeUnsafe(NOW),
        completedAt: DateTime.makeUnsafe(NOW),
      });
      yield* store.apply({
        type: "run.created",
        id: EventId.make(`created:${run.id}`),
        threadId: child.id,
        occurredAt: DateTime.makeUnsafe(NOW),
        payload: run,
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        projections: store,
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* service.drain;
        expect(yield* Ref.get(fixture.commands)).toEqual([
          expect.objectContaining({ type: "thread.auto-settle", threadId: child.id }),
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "manual parent settlement drains hidden children with automatic settlement disabled",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("manual-parent", null);
        const child = {
          ...appThread("manual-child", null),
          branch: "feature",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
        };
        for (const thread of [parent, child]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
          onDispatch: (command) =>
            store.getThread(command.threadId).pipe(
              Effect.flatMap((thread) =>
                store.apply(
                  settledEvent({
                    ...thread,
                    settledOverride: "settled",
                    settledAt: DateTime.makeUnsafe(NOW),
                  }),
                ),
              ),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(yield* Ref.get(fixture.commands)).toEqual([]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          // Avoid a settings-change sweep: the parent event must trigger the child dispatch.
          yield* Ref.set(fixture.settings, {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: false,
          });
          const event = settledEvent({
            ...parent,
            settledOverride: "settled",
            settledAt: DateTime.makeUnsafe(NOW),
          });
          yield* store.apply(event);
          yield* fixture.publishEvent(event);
          yield* Queue.take(fixture.snapshotReads);
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([
            expect.objectContaining({
              type: "thread.auto-settle",
              threadId: child.id,
              snapshotAt: child.updatedAt,
            }),
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "settles a finished task delegated from a linked environment, which has no parent here",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const delegated: OrchestrationV2AppThread = {
          ...appThread("delegated-here", null),
          branch: "feature",
          delegatedFrom: {
            environmentId: EnvironmentId.make("environment-elsewhere"),
            threadId: ThreadId.make("parent-elsewhere"),
            title: "Parent",
          },
        };
        const ordinary = { ...appThread("ordinary", null), branch: "feature" };
        for (const thread of [delegated, ordinary]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: false,
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([
            expect.objectContaining({
              type: "thread.auto-settle",
              threadId: delegated.id,
              snapshotAt: delegated.updatedAt,
            }),
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "coalesces bulk cleanup wakes and still drains children discovered during a sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sweepStarted = yield* Deferred.make<void>();
        const releaseSweep = yield* Deferred.make<void>();
        const childSettled = yield* Deferred.make<void>();
        const parent = appThread("bulk-parent", null);
        const child = {
          ...appThread("bulk-child", null),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
        };
        const marker = appThread("bulk-marker", "settled");
        const parents = [
          parent,
          ...Array.from({ length: 233 }, (_, i) => appThread(`bulk-parent-${i}`, null)),
        ];
        for (const thread of [...parents, child, marker]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        let blockNextSweep = false;
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: false,
          },
          projections: {
            ...store,
            getSettlementCandidates: (threadId) =>
              Effect.gen(function* () {
                const candidates = yield* store.getSettlementCandidates(threadId);
                if (blockNextSweep) {
                  blockNextSweep = false;
                  yield* Deferred.succeed(sweepStarted, undefined);
                  yield* Deferred.await(releaseSweep);
                }
                return candidates;
              }),
          },
          onDispatch: (command): Effect.Effect<void> =>
            Effect.gen(function* () {
              const thread = yield* store.getThread(command.threadId);
              const event = settledEvent({
                ...thread,
                settledOverride: "settled",
                settledAt: DateTime.makeUnsafe(NOW),
              });
              yield* store.apply(event);
              yield* fixture.publishEvent(event);
              yield* Deferred.succeed(childSettled, undefined);
            }).pipe(Effect.orDie),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* Ref.set(fixture.candidateReads, []);
          blockNextSweep = true;
          yield* fixture.publishEvent(settledEvent(marker));
          yield* Deferred.await(sweepStarted);

          for (const [i, thread] of parents.entries()) {
            const type = (["thread.settled", "thread.deleted"] as const)[i % 2]!;
            const event: OrchestrationV2DomainEvent = {
              type,
              id: EventId.make(`bulk:${thread.id}`),
              threadId: thread.id,
              occurredAt: DateTime.makeUnsafe(NOW),
              payload: {
                ...thread,
                ...(type === "thread.settled"
                  ? { settledOverride: "settled" as const, settledAt: DateTime.makeUnsafe(NOW) }
                  : { deletedAt: DateTime.makeUnsafe(NOW) }),
              },
            };
            yield* store.apply(event);
            yield* fixture.publishEvent(event);
          }
          const markDelivery = (id: string) =>
            fixture
              .publishEvent({
                type: "thread.created",
                id: EventId.make(id),
                threadId: marker.id,
                occurredAt: marker.createdAt,
                payload: marker,
              })
              .pipe(
                // The next event is observed only after the previous handler has finished enqueueing.
                Effect.andThen(
                  Queue.take(fixture.observedEvents).pipe(
                    Effect.repeat({ until: (seen) => seen === id }),
                  ),
                ),
              );
          yield* markDelivery("bulk-delivered");
          yield* Deferred.succeed(releaseSweep, undefined);
          yield* Deferred.await(childSettled);
          yield* markDelivery("child-delivered");
          yield* service.drain;

          expect(yield* Ref.get(fixture.candidateReads)).toEqual([undefined, undefined, undefined]);
          expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
            child.id,
          ]);
          expect((yield* store.getThread(child.id)).settledOverride).toBe("settled");
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("looks up a branch in its worktree only while the worktree has .git", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("linked-worktree", {
            branch: "linked",
            worktreePath: "/worktrees/linked",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          }),
          // A folder that outlived its .git makes git fail with not_a_repository.
          makeThread("emptied-worktree", {
            branch: "emptied",
            worktreePath: "/worktrees/emptied",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          }),
        ]),
        existingWorktreePaths: [
          "/worktrees/linked",
          "/worktrees/linked/.git",
          "/worktrees/emptied",
        ],
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        const cwdByBranch = Object.fromEntries(
          (yield* Ref.get(fixture.branchCalls)).map((call) => [call.branch, call.cwd]),
        );
        expect(cwdByBranch).toEqual({
          linked: "/worktrees/linked",
          emptied: "/workspace/project",
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("does not settle a thread whose worktree cannot be checked", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(
          [
            makeThread("unreadable-worktree", {
              branch: "unreadable",
              worktreePath: "/worktrees/unreadable",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
            // A merged linked pull request still needs the branch recheck before settling.
            makeThread("unreadable-linked-worktree", {
              branch: "feature",
              worktreePath: "/worktrees/unreadable-linked",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
              linkedPullRequest: {
                projectId: PROJECT_ID,
                repository: "owner/repository",
                number: 41,
                url: "https://example.test/owner/repository/pull/41",
              },
            }),
            makeThread("readable-worktree", {
              branch: "readable",
              worktreePath: "/worktrees/readable",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
          ],
          [
            {
              ...makeProject(),
              repositoryIdentity: {
                canonicalKey: "example.test/owner/repository",
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: "https://example.test/owner/repository.git",
                },
                provider: SourceControlProviderKind.make("github"),
                owner: "owner",
                name: "repository",
              },
            },
          ],
        ),
        existingWorktreePaths: ["/worktrees/readable", "/worktrees/readable/.git"],
        unreadablePaths: ["/worktrees/unreadable/.git", "/worktrees/unreadable-linked/.git"],
        pullRequestSummary: (input) =>
          Effect.succeed({
            ...makePullRequestSummary({ ...input, state: "merged" }),
            mergedAt: NOW,
          }),
        branchPullRequest: (input) =>
          input.cwd.startsWith("/worktrees/unreadable")
            ? Effect.die(new Error("git: permission denied"))
            : Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          ThreadId.make("readable-worktree"),
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reevaluates immediately after a pull request merge", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const periodicLookupStarted = yield* Deferred.make<void>();
      const releasePeriodicLookup = yield* Deferred.make<void>();
      const mergedThreadSettled = yield* Deferred.make<void>();
      const branchLookupCount = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged-in-app", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "Owner/Repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
          makeThread("slow-periodic-lookup", {
            branch: "another-feature",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          }),
        ]),
        branchPullRequest: () =>
          Ref.updateAndGet(branchLookupCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(periodicLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releasePeriodicLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  ),
            ),
          ),
        onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 4 });
        yield* Deferred.await(periodicLookupStarted);

        yield* fixture.publishMerge;
        yield* Deferred.await(mergedThreadSettled);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-in-app")],
        );
        yield* Deferred.succeed(releasePeriodicLookup, undefined);
        yield* reactor.drain;
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles a merged thread when its background work ends, during a slow full sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const periodicLookupStarted = yield* Deferred.make<void>();
      const releasePeriodicLookup = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<void>();
      const branchLookupCount = yield* Ref.make(0);
      const mergedLink: NonNullable<SettlementShell["pullRequests"]>[number] = {
        ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")),
        snapshot: {
          state: "merged",
          title: "Pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: NOW,
          syncedAt: NOW,
          mergedAt: NOW,
        },
      };
      const waiting = makeThread("waiting-on-subagent", {
        pullRequests: [mergedLink],
        pendingBackgroundTasks: [{ taskId: "child", kind: "subagent", description: "Review" }],
      });
      const slow = makeThread("slow-periodic-lookup", {
        branch: "another-feature",
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([waiting, slow]),
        branchPullRequest: () =>
          Ref.updateAndGet(branchLookupCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(periodicLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releasePeriodicLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  ),
            ),
          ),
        onDispatch: () => Deferred.succeed(settled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
        yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 4 });
        yield* Deferred.await(periodicLookupStarted);

        yield* Ref.set(
          fixture.snapshots,
          makeSnapshot([{ ...waiting, pendingBackgroundTasks: [] }, slow]),
        );
        yield* fixture.publishEvent({
          type: "run.background-work-cancelled",
          id: EventId.make("event:background-ended"),
          threadId: waiting.id,
          occurredAt: DateTime.makeUnsafe(NOW),
          payload: { runId: RunId.make("run:waiting"), restartCancelledBackgroundWork: [] },
        });
        yield* Deferred.await(settled);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [waiting.id],
        );
        yield* Deferred.succeed(releasePeriodicLookup, undefined);
        yield* reactor.drain;
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles a stopped thread while another thread's lookup is slow", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const slowLookupStarted = yield* Deferred.make<void>();
      const releaseSlowLookup = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<void>();
      const branchLookupCount = yield* Ref.make(0);
      const recent = DateTime.makeUnsafe("2026-08-27T00:00:00.000Z");
      const slow = makeThread("slow-lookup", { branch: "feature", latestUserMessageAt: recent });
      const merged = makeThread("merged", {
        latestUserMessageAt: recent,
        pullRequests: [
          {
            ...persistedLink("open", recent),
            snapshot: {
              state: "merged",
              title: "Pull request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: NOW,
              syncedAt: NOW,
              mergedAt: NOW,
            },
          },
        ],
        pendingBackgroundTasks: [{ taskId: "child", kind: "subagent", description: "Review" }],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([slow, merged]),
        branchPullRequest: () =>
          Ref.updateAndGet(branchLookupCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(slowLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseSlowLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  ),
            ),
          ),
        onDispatch: () => Deferred.succeed(settled, undefined),
      });
      const backgroundEnded = (threadId: ThreadId): OrchestrationV2DomainEvent => ({
        type: "run.background-work-cancelled",
        id: EventId.make(`event:background-ended:${threadId}`),
        threadId,
        occurredAt: DateTime.makeUnsafe(NOW),
        payload: { runId: RunId.make(`run:${threadId}`), restartCancelledBackgroundWork: [] },
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(backgroundEnded(slow.id));
        yield* Deferred.await(slowLookupStarted);
        // More events for the slow thread coalesce into one more pass, not more sweeps.
        for (let index = 0; index < 9; index++) {
          yield* fixture.publishEvent(backgroundEnded(slow.id));
        }

        yield* Ref.set(
          fixture.snapshots,
          makeSnapshot([slow, { ...merged, pendingBackgroundTasks: [] }]),
        );
        yield* fixture.publishEvent(backgroundEnded(merged.id));
        yield* Deferred.await(settled);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [merged.id],
        );
        yield* Deferred.succeed(releaseSlowLookup, undefined);
        yield* reactor.drain;
        // The startup sweep, the first per-thread sweep, and one coalesced rerun.
        assert.strictEqual(yield* Ref.get(branchLookupCount), 3);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([
    { kind: "an unlinked", linked: false },
    { kind: "a quiet linked", linked: true },
  ])("settles $kind branch thread its agent merged from a shell, past the cache", ({ linked }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("shell-merged", {
        branch: "saved-feature",
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        ...(linked
          ? {
              branchPullRequest: {
                projectId: PROJECT_ID,
                repository: "owner/repository",
                number: 42,
                url: "https://example.test/owner/repository/pull/42",
              },
            }
          : {}),
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        // The host already merged it; only a fresh read sees that past the cached open lookup.
        branchPullRequest: (_input, lookupOptions) =>
          Effect.succeed(makeBranchPullRequest(lookupOptions?.refresh ? "merged" : "open")),
        pullRequestSummary: (input, readOptions) =>
          Effect.succeed({
            ...makePullRequestSummary({
              ...input,
              state: readOptions?.bypassCache ? "merged" : "open",
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
            }),
            ...(readOptions?.bypassCache ? { mergedAt: NOW } : {}),
          }),
      });
      const at = DateTime.makeUnsafe(NOW);
      const runId = RunId.make("run:shell-merged");
      const runEnded: OrchestrationV2DomainEvent = {
        type: "run.background-work-cancelled",
        id: EventId.make("event:shell-merged:run-ended"),
        threadId: thread.id,
        occurredAt: at,
        payload: { runId, restartCancelledBackgroundWork: [] },
      };

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(runEnded);
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* fixture.publishEvent({
          type: "turn-item.updated",
          id: EventId.make("event:shell-merged:command"),
          threadId: thread.id,
          runId,
          occurredAt: at,
          payload: turnItemFixture({
            id: TurnItemId.make("item:shell-merged:command"),
            threadId: thread.id,
            runId,
            nodeId: null,
            ordinal: 1,
            status: "completed",
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            type: "command_execution",
            input: "gh pr merge 42 --squash",
          }),
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [thread.id],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "settles branch threads on a pull request merge without waiting for the next sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const state = yield* Ref.make<"open" | "merged">("open");
        const mergedThreadSettled = yield* Deferred.make<void>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("branch-thread", {
              branch: "saved-feature",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
          ]),
          branchPullRequest: () => Ref.get(state).pipe(Effect.map(makeBranchPullRequest)),
          onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
          assert.deepStrictEqual(yield* Ref.get(fixture.invalidatedCwds), []);

          yield* Ref.set(state, "merged");
          yield* fixture.publishMerge;
          yield* Deferred.await(mergedThreadSettled);

          assert.deepStrictEqual(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
            [ThreadId.make("branch-thread")],
          );
          assert.deepStrictEqual(yield* Ref.get(fixture.invalidatedCwds), ["/workspace/project"]);
          yield* reactor.drain;
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("reads a quiet open branch pull request every 5 minutes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("active-branch", {
            branch: "feature",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            branchPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
        ]),
        pullRequestSummary: (input) =>
          Effect.succeed(
            makePullRequestSummary({
              ...input,
              state: "open",
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

        for (let minute = 0; minute < 4; minute++) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);

        // An app merge the host completes later sends only a refresh; reads stay on the minute
        // cadence while the pull request still reads open.
        yield* fixture.publishRefresh;
        for (const expected of [3, 4]) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, expected);
        }
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([
    { when: "after", mergeDuringRead: false },
    { when: "during", mergeDuringRead: true },
  ])(
    "a merge $when a quiet pull request's read, while its thread is not a candidate, rereads it next sweep",
    ({ mergeDuringRead }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("busy-branch", {
          branch: "feature",
          latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          branchPullRequest: {
            projectId: PROJECT_ID,
            repository: "owner/repository",
            number: 42,
            url: "https://example.test/owner/repository/pull/42",
          },
        });
        const readStarted = yield* Deferred.make<void>();
        const releaseRead = yield* Deferred.make<void>();
        if (!mergeDuringRead) yield* Deferred.succeed(releaseRead, undefined);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          pullRequestSummary: (input) =>
            Deferred.succeed(readStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRead)),
              Effect.as(
                makePullRequestSummary({
                  ...input,
                  state: "open",
                  updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
                }),
              ),
            ),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* reactor.start();
          yield* Deferred.succeed(fixture.activation, undefined);
          yield* Queue.take(fixture.snapshotReads);
          yield* Deferred.await(readStarted);
          if (!mergeDuringRead) yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

          yield* Ref.set(fixture.snapshots, makeSnapshot([]));
          yield* fixture.publishMerge;
          yield* Queue.take(fixture.snapshotReads);
          yield* Deferred.succeed(releaseRead, undefined);
          yield* reactor.drain;

          yield* Ref.set(fixture.snapshots, makeSnapshot([thread]));
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("rereads a branch without a pull request less often the longer its thread idles", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const recent = makeThread("recent-branch", {
        branch: "recent-feature",
        latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 30 * 60 * 1_000),
      });
      const old = makeThread("old-branch", {
        branch: "old-feature",
        latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS),
      });
      const fixture = yield* makeHarness({ snapshot: makeSnapshot([recent, old]) });
      const branches = Ref.get(fixture.branchCalls).pipe(
        Effect.map((calls) => calls.map((call) => call.branch).sort()),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        for (let minute = 1; minute <= 29; minute += 1) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.deepStrictEqual(yield* branches, ["old-feature", "recent-feature"]);

        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* branches, [
          "old-feature",
          "recent-feature",
          "recent-feature",
        ]);

        // Work ending in the thread reads its branch at once.
        yield* fixture.publishEvent({
          type: "run.background-work-cancelled",
          id: EventId.make("event:old-branch:run-ended"),
          threadId: old.id,
          occurredAt: DateTime.makeUnsafe(NOW),
          payload: { runId: RunId.make("run:old-branch"), restartCancelledBackgroundWork: [] },
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* branches, [
          "old-feature",
          "old-feature",
          "recent-feature",
          "recent-feature",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a sweep looks up a few branches without a pull request, not every one", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const threads = Array.from({ length: 10 }, (_, index) =>
        makeThread(`idle-${index}`, {
          branch: `idle-${index}`,
          latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - (index + 10) * 60 * 1_000),
        }),
      );
      const fixture = yield* makeHarness({ snapshot: makeSnapshot(threads) });
      const branches = Ref.get(fixture.branchCalls).pipe(
        Effect.map((calls) => calls.map((call) => call.branch).sort()),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        // The most recently active first, then the rest in turn, each once.
        assert.deepStrictEqual(yield* branches, ["idle-0", "idle-1", "idle-2", "idle-3"]);
        for (let minute = 1; minute <= 5; minute += 1) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.deepStrictEqual(
          yield* branches,
          threads.map((thread) => thread.branch),
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merged branch PR that cannot settle its thread rereads no git state", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const freshReads = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("worked-after-merge", {
            branch: "merged-feature",
            latestResumingMessageAt: DateTime.makeUnsafe("2026-08-28T06:00:00.000Z"),
          }),
        ]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        branchPullRequest: (_input, lookupOptions) =>
          Ref.update(
            freshReads,
            (count) => count + (readsFreshGitState(lookupOptions) ? 1 : 0),
          ).pipe(
            Effect.as({
              ...makeBranchPullRequest("merged"),
              mergedAt: "2026-08-27T00:00:00.000Z",
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.strictEqual((yield* Ref.get(fixture.branchCalls)).length, 2);
        assert.strictEqual(yield* Ref.get(freshReads), 0);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a remembered merged branch PR settles only after fresh git state agrees", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const freshState = yield* Ref.make<"open" | "merged">("open");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("merged-branch", { branch: "merged-feature" })]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        branchPullRequest: (_input, lookupOptions) =>
          readsFreshGitState(lookupOptions)
            ? Ref.get(freshState).pipe(Effect.map(makeBranchPullRequest))
            : Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* Ref.set(freshState, "merged");
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-branch")],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merge does not settle threads linked to an unrelated pull request", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const mergedThreadSettled = yield* Deferred.make<void>();
      const mergeLookupStarted = yield* Deferred.make<void>();
      const releaseMergeLookup = yield* Deferred.make<void>();
      const lookupCount = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged-in-app", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
          makeThread("unrelated-linked", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 99,
              url: "https://example.test/owner/repository/pull/99",
            },
          }),
        ]),
        pullRequestSummary: (input) =>
          Ref.updateAndGet(lookupCount, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 3 ? Deferred.succeed(mergeLookupStarted, undefined) : Effect.void,
            ),
            Effect.tap((count) => (count === 3 ? Deferred.await(releaseMergeLookup) : Effect.void)),
            Effect.map(() => makePullRequestSummary({ ...input, state: "open" })),
          ),
        onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* fixture.publishMerge;
        yield* Deferred.await(mergeLookupStarted);
        yield* Deferred.await(mergedThreadSettled);
        yield* Deferred.succeed(releaseMergeLookup, undefined);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-in-app")],
        );
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls))
            .map((call) => call.number)
            .toSorted((left, right) => left - right),
          [42, 99, 99],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merge does not settle a local thread on the branch of another thread's PR", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const mergedLink = {
        ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")),
        snapshot: {
          ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")).snapshot!,
          state: "merged" as const,
          mergedAt: NOW,
        },
      };
      const owner = makeThread("pr-owner", { branch: "feature", pullRequests: [mergedLink] });
      const sibling = makeThread("local-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const cachedSibling = makeThread("cached-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        branchPullRequest: {
          projectId: PROJECT_ID,
          repository: "owner/repository",
          number: 42,
          url: "https://example.test/owner/repository/pull/42",
        },
      });
      const legacyOwner = makeThread("legacy-owner", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        linkedPullRequest: cachedSibling.branchPullRequest,
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([owner, sibling, legacyOwner, cachedSibling]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: null,
        },
        branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishMerge;
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        expect(
          [
            ...new Set((yield* Ref.get(fixture.commands)).map((command) => command.threadId)),
          ].toSorted(),
        ).toEqual([legacyOwner.id, owner.id].toSorted());
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect("an archived thread's pull request does not settle a local thread on its branch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const link = persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
      const owner = makeThread("archived-owner", {
        branch: "feature",
        archivedAt: DateTime.makeUnsafe("2026-08-29T00:00:00.000Z"),
        pullRequests: [
          { ...link, snapshot: { ...link.snapshot!, state: "merged", mergedAt: NOW } },
        ],
      });
      const sibling = makeThread("local-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([owner, sibling]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: null,
        },
        branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishMerge;
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        expect(yield* Ref.get(fixture.commands)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
});

describe("ThreadSettlementServiceV2 terminals", () => {
  it.effect.each(["re-engaged", "deleted"] as const)(
    "skips settlement actions for a thread %s before the event ran",
    (state) =>
      Effect.gen(function* () {
        const settled = appThread("stale-thread", "settled", "/worktrees/stale");
        const current =
          state === "re-engaged"
            ? { ...settled, settledOverride: "active" as const }
            : { ...settled, deletedAt: DateTime.makeUnsafe(NOW) };
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [current],
          existingWorktreePaths: ["/worktrees/stale"],
        });

        yield* Effect.gen(function* () {
          yield* runSettlementCleanup(settled);
          assert.strictEqual(yield* Queue.size(fixture.stoppedOnSettle), 0);
          assert.strictEqual(yield* Queue.size(fixture.scriptRuns), 0);
        }).pipe(Effect.provide(fixture.layerCleanup));
      }),
  );

  it.effect("runs the settle script in the thread's own worktree", () =>
    Effect.gen(function* () {
      const warnings: string[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(JSON.stringify(message));
      });
      const shared = appThread("shared-checkout-thread", "settled");
      const missing = appThread("removed-worktree-thread", "settled", "/worktrees/removed");
      const worktree = appThread("worktree-thread", "settled", "/worktrees/thread");
      const scriptless = makeProject(ProjectId.make("scriptless-project"));
      const missingScriptless = {
        ...appThread("removed-worktree-scriptless-thread", "settled", "/worktrees/scriptless"),
        projectId: scriptless.id,
      };
      const teardown = {
        id: "teardown",
        name: "Teardown",
        command: "docker compose down",
        icon: "configure",
        runOnWorktreeCreate: false,
        runOnSettle: true,
      } as const;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([], [{ ...makeProject(), scripts: [teardown] }, scriptless]),
        currentThreads: [shared, missing, missingScriptless, worktree],
        existingWorktreePaths: ["/worktrees/thread"],
      });

      yield* Effect.gen(function* () {
        yield* runSettlementCleanup(shared);
        yield* runSettlementCleanup(missing);
        yield* runSettlementCleanup(missingScriptless);
        yield* runSettlementCleanup(worktree);
        const run = yield* Queue.take(fixture.scriptRuns);
        assert.strictEqual(run.threadId, worktree.id);
        assert.strictEqual(run.worktreePath, "/worktrees/thread");
        assert.strictEqual(run.trigger, "settle");
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const effect = Option.getOrThrow(yield* outbox.get(`effect:${worktree.id}`));
        assert.deepInclude(effect.request, { scriptClaimed: false });
        // A removed worktree skips a configured settle script; the log is its only trace.
        assert.strictEqual(warnings.length, 1);
        assert.include(warnings[0], missing.id);
        assert.include(warnings[0], "/worktrees/removed");
      }).pipe(
        Effect.provide(
          fixture.layerCleanup.pipe(
            Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
          ),
        ),
      );
    }),
  );

  it.effect.each(["re-engaged", "deleted"] as const)(
    "skips the settle script for a thread %s while its shells close",
    (state) =>
      Effect.gen(function* () {
        const settled = appThread("stale-thread", "settled", "/worktrees/stale");
        const currentThreads = [settled];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads,
          existingWorktreePaths: ["/worktrees/stale"],
          onStopOnSettle: () =>
            Effect.sync(() => {
              currentThreads[0] =
                state === "re-engaged"
                  ? { ...settled, settledOverride: "active" }
                  : { ...settled, deletedAt: DateTime.makeUnsafe(NOW) };
            }),
        });

        yield* Effect.gen(function* () {
          yield* runSettlementCleanup(settled);
          assert.strictEqual(yield* Queue.size(fixture.stoppedOnSettle), 1);
          assert.strictEqual(yield* Queue.size(fixture.scriptRuns), 0);
        }).pipe(Effect.provide(fixture.layerCleanup));
      }),
  );

  it.effect(
    "runs the settle script for the last live user of a shared canonical worktree and ignores archived or deleted threads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "settlement-shared-" });
        const worktree = `${root}/worktree`;
        const alias = `${root}/alias`;
        yield* fs.makeDirectory(worktree);
        yield* fs.symlink(worktree, alias);
        const first = appThread("first", "settled", worktree);
        const liveOther = appThread("live-other", null, alias);
        const archivedUnsettled = {
          ...appThread("archived-unsettled", null, alias),
          archivedAt: DateTime.makeUnsafe(NOW),
        };
        const deleted = {
          ...appThread("deleted", null, worktree),
          deletedAt: DateTime.makeUnsafe(NOW),
        };
        const currentThreads = [first, liveOther, archivedUnsettled, deleted];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads,
          existingWorktreePaths: [worktree, alias],
          realPath: fs.realPath,
        });
        yield* Effect.gen(function* () {
          yield* runSettlementCleanup(first);
          assert.equal(yield* Queue.size(fixture.scriptRuns), 0);
          const last = {
            ...liveOther,
            settledOverride: "settled" as const,
            settledAt: yield* DateTime.now,
          };
          currentThreads[1] = last;
          yield* runSettlementCleanup(last);
          assert.equal(yield* Queue.size(fixture.scriptRuns), 1);
          assert.equal((yield* Queue.take(fixture.scriptRuns)).threadId, liveOther.id);
        }).pipe(Effect.provide(fixture.layerCleanup));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "runs the settle script exactly once when co-users on a shared worktree clean up concurrently or an active settle script is running",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const worktree = "/worktrees/concurrent-shared";
        const first = appThread("concurrent-a", "settled", worktree);
        const second = {
          ...appThread("concurrent-b", "settled", worktree),
          // Backdated settledAt simulates auto-settlement with an earlier timestamp.
          settledAt: DateTime.makeUnsafe(Date.parse(NOW) - 60_000),
        };
        const activeScripts = new Set<string>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [first, second],
          existingWorktreePaths: [worktree],
          isActiveScript: (threadId, trigger) =>
            Effect.succeed(trigger === "settle" && activeScripts.has(threadId)),
          runForThread: (input) =>
            Effect.succeed({
              status: "started" as const,
              scriptId: "teardown",
              scriptName: "Teardown",
              scriptCommand: "echo bye",
              terminalId: `term:${input.threadId}`,
              cwd: input.worktreePath,
              async: false,
            }),
        });

        yield* Effect.gen(function* () {
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const cleanup = yield* ThreadSettlementService.ThreadSettlementCleanup;
          const firstMs = DateTime.toEpochMillis(first.settledAt!);
          const secondMs = DateTime.toEpochMillis(second.settledAt!);
          yield* outbox.enqueue([
            {
              id: `effect:${first.id}`,
              threadId: first.id,
              commandId: CommandId.make(`command:${first.id}`),
              request: { type: "thread.settle-cleanup", settledAtMs: firstMs },
            },
          ]);
          yield* TestClock.adjust("1 second");
          yield* outbox.enqueue([
            {
              id: `effect:${second.id}`,
              threadId: second.id,
              commandId: CommandId.make(`command:${second.id}`),
              request: { type: "thread.settle-cleanup", settledAtMs: secondMs },
            },
          ]);
          const leaseFirst = Option.getOrThrow(yield* outbox.claimNext({ workerId: "worker-1" }));
          const leaseSecond = Option.getOrThrow(yield* outbox.claimNext({ workerId: "worker-2" }));
          assert.equal(leaseFirst.id, `effect:${first.id}`);
          assert.equal(leaseSecond.id, `effect:${second.id}`);

          yield* Effect.all(
            [
              cleanup.cleanUpSettledThread({
                threadId: first.id,
                settledAtMs: firstMs,
                effectId: leaseFirst.id,
                workerId: "worker-1",
              }),
              cleanup.cleanUpSettledThread({
                threadId: second.id,
                settledAtMs: secondMs,
                effectId: leaseSecond.id,
                workerId: "worker-2",
              }),
            ],
            { concurrency: "unbounded" },
          );
          assert.isTrue(yield* outbox.succeed({ effectId: leaseFirst.id, workerId: "worker-1" }));
          assert.isTrue(yield* outbox.succeed({ effectId: leaseSecond.id, workerId: "worker-2" }));
          assert.equal(yield* Queue.size(fixture.scriptRuns), 1);
          assert.equal((yield* Queue.take(fixture.scriptRuns)).threadId, second.id);
        }).pipe(Effect.provide(fixture.layerCleanup));

        // A third settled co-user skips while another co-user's settle script is still active.
        activeScripts.add(second.id);
        yield* TestClock.adjust("1 minute");
        const thirdSettled = {
          ...appThread("concurrent-c", "settled", worktree),
          settledAt: yield* DateTime.now,
        };
        const activeFixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [first, second, thirdSettled],
          existingWorktreePaths: [worktree],
          isActiveScript: (threadId, trigger) =>
            Effect.succeed(trigger === "settle" && activeScripts.has(threadId)),
        });
        yield* Effect.gen(function* () {
          yield* runSettlementCleanup(thirdSettled);
          assert.equal(yield* Queue.size(activeFixture.scriptRuns), 0);
        }).pipe(Effect.provide(activeFixture.layerCleanup));
      }),
  );

  it.effect(
    "leaves the settle script unclaimed for retry when a shared thread cannot be read",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const worktree = "/worktrees/shared";
        const thread = appThread("settled", "settled", worktree);
        yield* store.apply({
          type: "thread.created",
          id: EventId.make("created:settled"),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        });
        // The binding is readable, but its thread payload cannot be decoded.
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, created_at, updated_at, payload_json)
        VALUES ('broken', ${thread.projectId}, 'Broken', ${NOW}, ${NOW}, json_object('worktreePath', ${worktree}))
      `;
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          existingWorktreePaths: [worktree],
        });
        yield* Effect.gen(function* () {
          const error = yield* Effect.flip(runSettlementCleanup(thread));
          assert.equal(error._tag, "ProjectionStoreReadError");
          assert.equal(yield* Queue.size(fixture.scriptRuns), 0);
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const effect = Option.getOrThrow(yield* outbox.get(`effect:${thread.id}`));
          assert.notProperty(effect.request, "scriptClaimed");
        }).pipe(Effect.provide(fixture.layerCleanup));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("skips the settle script for a subagent in its unsettled parent's worktree", () =>
    Effect.gen(function* () {
      const parent = appThread("subagent-parent", null, "/worktrees/parent");
      const subagent = (id: string, worktreePath: string) => ({
        ...appThread(id, "settled", worktreePath),
        lineage: {
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
          rootThreadId: parent.id,
        },
      });
      const shared = subagent("subagent-shared", "/worktrees/parent");
      const own = subagent("subagent-own", "/worktrees/own");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [parent, shared, own],
        existingWorktreePaths: ["/worktrees/parent", "/worktrees/own"],
      });

      yield* Effect.gen(function* () {
        yield* runSettlementCleanup(shared);
        yield* runSettlementCleanup(own);
        assert.deepStrictEqual(yield* Queue.take(fixture.stoppedOnSettle), { threadId: shared.id });
        assert.deepStrictEqual(yield* Queue.take(fixture.stoppedOnSettle), { threadId: own.id });
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, own.id);
      }).pipe(Effect.provide(fixture.layerCleanup));
    }),
  );

  it.effect("interrupts pending settle script completion observers when cleanup scope closes", () =>
    Effect.gen(function* () {
      const own = appThread("scoped-completion", "settled", "/worktrees/scoped");
      const completionStarted = yield* Deferred.make<void>();
      const completionInterrupted = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [own],
        existingWorktreePaths: ["/worktrees/scoped"],
        runForThread: (input) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "teardown",
            scriptName: "Teardown",
            scriptCommand: "echo bye",
            terminalId: `term:${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
            completion: Deferred.succeed(completionStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(completionInterrupted, undefined)),
            ),
          }),
      });

      yield* Effect.gen(function* () {
        yield* runSettlementCleanup(own);
        yield* Deferred.await(completionStarted);
      }).pipe(Effect.provide(fixture.layerCleanup));

      yield* Deferred.await(completionInterrupted);
    }),
  );

  it.effect(
    "clears threadSweepStates via ensuring so a thread can re-sweep after an interrupted sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("interrupted-sweep");
        const sweepCalls = yield* Ref.make(0);
        const secondSweep = yield* Deferred.make<void>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          projections: {
            getSettlementCandidates: (threadId?: ThreadId) =>
              threadId === undefined
                ? Effect.succeed([])
                : Ref.updateAndGet(sweepCalls, (count) => count + 1).pipe(
                    Effect.flatMap((count) =>
                      count === 1
                        ? Effect.interrupt
                        : Deferred.succeed(secondSweep, undefined).pipe(Effect.as([])),
                    ),
                  ),
          } as unknown as ProjectionStore.ProjectionStoreV2Shape,
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          const event = (id: string) =>
            ({
              id: EventId.make(id),
              type: "run.background-work-cancelled",
              threadId: thread.id,
              occurredAt: DateTime.makeUnsafe(NOW),
              payload: {},
            }) as unknown as OrchestrationV2DomainEvent;
          yield* fixture.publishEvent(event("evt:sweep-1"));
          yield* reactor.drain;
          assert.equal(yield* Ref.get(sweepCalls), 1);

          // Because threadSweepStates was cleared in ensuring, a second event still sweeps this thread.
          yield* fixture.publishEvent(event("evt:sweep-2"));
          yield* Deferred.await(secondSweep);
          yield* reactor.drain;
          assert.equal(yield* Ref.get(sweepCalls), 2);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("runs a follow-up sweep when an event arrives right after the sweep decision", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const threads = Array.from({ length: 30 }, (_, index) =>
        makeThread(`coalesce-decision-window-${index}`),
      );
      const sweepCounts = new Map<ThreadId, number>();
      const firstReadStarted = new Map<ThreadId, Deferred.Deferred<void>>();
      for (const thread of threads) {
        firstReadStarted.set(thread.id, yield* Deferred.make<void>());
      }
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(threads),
        projections: {
          getSettlementCandidates: (threadId?: ThreadId) =>
            Effect.gen(function* () {
              if (threadId === undefined) return [];
              const count = (sweepCounts.get(threadId) ?? 0) + 1;
              sweepCounts.set(threadId, count);
              if (count === 1) {
                const index = threads.findIndex((candidate) => candidate.id === threadId);
                yield* Deferred.succeed(firstReadStarted.get(threadId)!, undefined);
                for (let step = 0; step < index; step++) yield* Effect.yieldNow;
              }
              return [];
            }),
        } as unknown as ProjectionStore.ProjectionStoreV2Shape,
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        for (const [index, thread] of threads.entries()) {
          const initialId = EventId.make(`evt:initial:${index}`);
          const followUpId = EventId.make(`evt:follow-up:${index}`);
          yield* fixture.publishEvent({
            id: initialId,
            type: "run.background-work-cancelled",
            threadId: thread.id,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: {},
          } as unknown as OrchestrationV2DomainEvent);
          yield* Deferred.await(firstReadStarted.get(thread.id)!);
          yield* fixture.publishEvent({
            id: followUpId,
            type: "run.background-work-cancelled",
            threadId: thread.id,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: {},
          } as unknown as OrchestrationV2DomainEvent);
          // Wait until the event loop has observed the follow-up event before draining sweeps.
          while ((yield* Queue.take(fixture.observedEvents)) !== followUpId) {
            // Consume earlier event IDs.
          }
          // Let processEvent finish enqueuing before draining threadSweeps.
          for (let step = 0; step < 8; step++) yield* Effect.yieldNow;
          yield* reactor.drain;
          assert.equal(
            sweepCounts.get(thread.id),
            2,
            `follow-up sweep was dropped at yield offset ${index}`,
          );
        }
      }).pipe(Effect.provide(fixture.layer), Effect.provideService(Scheduler.MaxOpsBeforeYield, 1));
    }),
  );

  it.effect(
    "skips settle scripts on fenced threads or co-users and waits on cleanup reservations",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const worktreePath = "/worktrees/fenced-settle";
        const fence = {
          status: "completed" as const,
          root: worktreePath,
          deleteBranch: true,
          checkouts: [],
          branches: [],
        };
        const fencedSelf = {
          ...appThread("fenced-self", "settled", worktreePath),
          worktreeCleanupState: fence,
        };
        const selfFixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [fencedSelf],
          existingWorktreePaths: [worktreePath],
        });
        yield* runSettlementCleanup(fencedSelf).pipe(Effect.provide(selfFixture.layerCleanup));
        assert.equal(yield* Queue.size(selfFixture.scriptRuns), 0);

        const peer = appThread("fenced-peer", "settled", worktreePath);
        const fencedCoUser = {
          ...appThread("fenced-co-user", "settled", worktreePath),
          worktreeCleanupState: fence,
        };
        const coUserFixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [peer, fencedCoUser],
          existingWorktreePaths: [worktreePath],
        });
        yield* runSettlementCleanup(peer).pipe(Effect.provide(coUserFixture.layerCleanup));
        assert.equal(yield* Queue.size(coUserFixture.scriptRuns), 0);

        // Hold a cleanup reservation while settle cleanup starts, then fence the thread before releasing.
        let current = appThread("reserved-settle", "settled", worktreePath);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const reservedFixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [current],
          existingWorktreePaths: [worktreePath],
          projections: {
            getThread: () => Effect.sync(() => current),
            getThreadWorktreePaths: () => Effect.succeed([]),
            findThread: () => Effect.sync(() => current),
            getSettlementCandidates: () => Effect.succeed([]),
          } as unknown as ProjectionStore.ProjectionStoreV2Shape,
        });
        const fs = FileSystem.makeNoop({ realPath: (p) => Effect.succeed(p) });
        const path = yield* Path.Path;
        const holder = yield* tryWorkspaceCleanupReservation(
          fs,
          path,
          worktreePath,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const settleFiber = yield* runSettlementCleanup(current).pipe(
          Effect.provide(reservedFixture.layerCleanup),
          Effect.forkChild,
        );
        // Settle cleanup stays blocked on the reservation until cleanup finishes and fences the thread.
        yield* Queue.take(reservedFixture.stoppedOnSettle);
        assert.isUndefined(settleFiber.pollUnsafe());
        assert.equal(yield* Queue.size(reservedFixture.scriptRuns), 0);
        current = { ...current, worktreeCleanupState: fence };
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        yield* Fiber.join(settleFiber);
        assert.equal(yield* Queue.size(reservedFixture.scriptRuns), 0);
      }).pipe(Effect.provide(Path.layer)),
  );
});
