import type {
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import {
  T0,
  T0_MS,
  makeClaudeProvider,
  makeNavThread,
  makeProject,
  makeProjection,
  makeProvider,
  makeSubagentRecord,
  makeSubagentSummary,
  makeTelemetryEntry,
  makeThreadShell,
} from "../testUtils/cockpitDataFixtures.ts";
import { selectConstellationTopbarSummary } from "./constellationTopbarSummary.ts";
import { selectConstellationSystems } from "./constellationSelectors.ts";
import {
  attributeProvider,
  selectFleetIndex,
  selectFleetScope,
  type FleetIndexSourceState,
} from "./fleetIndex.ts";
import { createInitialShellState } from "./shellReducer.ts";
import { groupSharedEditPaths } from "./subagentDetails.ts";
import { createInitialActiveThreadState, type ActiveThreadState } from "./threadSync.ts";

const CODEX = makeProvider();
const CODEX_WORK = makeProvider({ instanceId: "codex-work", displayName: "Codex work" });
const CLAUDE = makeClaudeProvider();

function buildSource(input: {
  readonly threads: ReadonlyArray<WireOrchestrationV2ThreadShell>;
  readonly telemetry?: ReadonlyArray<WireSubagentTelemetryEntry>;
  readonly summaries?: Readonly<Record<string, ReadonlyArray<WireOrchestrationV2SubagentSummary>>>;
  readonly providers?: ReadonlyArray<WireProviderStatus>;
  readonly rootThreadsById?: Readonly<Record<string, ActiveThreadState>>;
}): FleetIndexSourceState {
  return {
    shell: {
      ...createInitialShellState(),
      projectsById: {
        "proj-a": makeProject({ id: "proj-a", title: "Alpha", workspaceRoot: "/repo/alpha" }),
        "proj-b": makeProject({ id: "proj-b", title: "Beta", workspaceRoot: "/repo/beta" }),
      },
      threadsById: Object.fromEntries(input.threads.map((thread) => [thread.id, thread])),
    },
    activeThread: createInitialActiveThreadState(),
    subagentTelemetryByKey: Object.fromEntries(
      (input.telemetry ?? []).map((entry) => [entry.key, entry]),
    ),
    threadSubagentsByThreadId: Object.fromEntries(
      Object.entries(input.summaries ?? {}).map(([threadId, entries]) => [
        threadId,
        { entries, nextCursor: null, loading: false, loaded: true },
      ]),
    ),
    providers: input.providers ?? [],
    ...(input.rootThreadsById === undefined ? {} : { rootThreadsById: input.rootThreadsById }),
  };
}

function seat(
  key: string,
  owningThreadId: string,
  overrides: Partial<WireSubagentTelemetryEntry> = {},
): WireSubagentTelemetryEntry {
  return makeTelemetryEntry({ key, subagentId: key, owningThreadId, ...overrides });
}

function subagentShell(
  id: string,
  parentThreadId: string,
  rootThreadId: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return makeThreadShell(id, {
    projectId: "proj-a",
    lineage: { parentThreadId, relationshipToParent: "subagent", rootThreadId },
    ...overrides,
  });
}

describe("fleet index accounting", () => {
  it("represents a skewed 40 + 4 fleet exactly once per seat and keeps scopes additive", () => {
    const alpha = makeNavThread("alpha", "proj-a", { activeRunId: "run-a", status: "running" });
    const beta = makeNavThread("beta", "proj-b");
    const telemetry = [
      ...Array.from({ length: 40 }, (_, index) => seat(`a-${index}`, "alpha")),
      ...Array.from({ length: 3 }, (_, index) => seat(`b-${index}`, "beta")),
      seat("b-urgent", "beta", {
        pendingActions: [
          {
            kind: "approval",
            summary: "Approve deploy",
            targetThreadId: "b-urgent",
            audience: "operator",
            awaitingSinceMs: T0_MS,
          },
        ],
      }),
    ];
    const source = buildSource({ threads: [alpha, beta], telemetry, providers: [CODEX] });
    const index = selectFleetIndex(source);

    const global = selectFleetScope(index);
    const alphaScope = selectFleetScope(index, { projectId: "proj-a" });
    const betaScope = selectFleetScope(index, { projectId: "proj-b" });
    expect(global.counts.liveSeatCount).toBe(44);
    expect(alphaScope.counts.liveSeatCount).toBe(40);
    expect(betaScope.counts.liveSeatCount).toBe(4);
    expect(betaScope.counts.pendingSeatCount).toBe(1);
    expect(new Set(global.liveTasks.map((task) => task.taskId)).size).toBe(44);

    const systems = selectConstellationSystems(source);
    expect(systems.map((system) => [system.projectId, system.agents.length])).toEqual([
      ["proj-a", 40],
      ["proj-b", 4],
    ]);
    expect(
      systems.flatMap((system) =>
        system.agents.filter((node) => node.owningThreadId !== system.thread.thread.id),
      ),
    ).toEqual([]);
  });

  it("reports five running roots apart from fifteen child seats and buckets ambiguous drivers once", () => {
    const roots = Array.from({ length: 5 }, (_, index) =>
      makeNavThread(`root-${index}`, "proj-a", {
        activeRunId: `run-${index}`,
        status: "running",
        providerInstanceId: "claudeAgent",
      }),
    );
    const telemetry = [
      ...Array.from({ length: 13 }, (_, index) => seat(`exact-${index}`, `root-${index % 5}`)),
      // Two configured codex instances: a driver-only report cannot pick one.
      seat("ambiguous", "root-0", { providerInstanceId: null, providerDriver: "codex" }),
      // One configured claude instance: attribution is inferred, and labeled so.
      seat("inferred", "root-1", { providerInstanceId: null, providerDriver: "claudeAgent" }),
    ];
    const providers = [CODEX, CODEX_WORK, CLAUDE];
    const source = buildSource({ threads: roots, telemetry, providers });
    const scope = selectFleetScope(selectFleetIndex(source));

    expect(scope.counts).toMatchObject({
      rootCount: 5,
      runningRootCount: 5,
      liveSeatCount: 15,
      unknownProviderSeatCount: 1,
    });
    const load = (key: string) => scope.providerLoad.get(key);
    expect(load("codex")).toMatchObject({ liveSeatCount: 13, rootRunCount: 0 });
    expect(load("codex-work")).toBeUndefined();
    expect(load("claudeAgent")).toMatchObject({
      liveSeatCount: 1,
      inferredSeatCount: 1,
      rootRunCount: 5,
    });
    const unknown = [...scope.providerLoad.values()].filter((entry) =>
      entry.tasks.some((task) => task.provider.kind === "unknown"),
    );
    expect(unknown.map((entry) => entry.tasks.map((task) => task.agent.key))).toEqual([
      ["ambiguous"],
    ]);
    const allocated = [...scope.providerLoad.values()].reduce(
      (total, entry) => total + entry.liveSeatCount,
      0,
    );
    expect(allocated).toBe(scope.counts.liveSeatCount);
  });

  it("distinguishes exact, inferred, reported and unknown provider attribution", () => {
    const providers = [CODEX, CODEX_WORK, CLAUDE];
    expect(attributeProvider({ providerInstanceId: "codex-work" }, providers)).toEqual({
      kind: "exact",
      instanceId: "codex-work",
    });
    expect(
      attributeProvider({ providerInstanceId: "ghost", providerDriver: "codex" }, providers),
    ).toEqual({ kind: "reported", instanceId: "ghost" });
    expect(
      attributeProvider({ providerInstanceId: null, providerDriver: "claudeAgent" }, providers),
    ).toEqual({ kind: "inferred", instanceId: "claudeAgent", driver: "claudeAgent" });
    expect(
      attributeProvider({ providerInstanceId: null, providerDriver: "codex" }, providers),
    ).toEqual({ kind: "unknown", driver: "codex", candidateInstanceIds: ["codex", "codex-work"] });
    expect(
      attributeProvider({ providerInstanceId: null, providerDriver: "opencode" }, providers),
    ).toEqual({ kind: "unknown", driver: "opencode", candidateInstanceIds: [] });
    expect(
      attributeProvider({ providerInstanceId: null, providerDriver: null }, providers),
    ).toEqual({ kind: "unknown", driver: null, candidateInstanceIds: [] });
  });
});

describe("fleet index task identity", () => {
  const root = makeNavThread("root", "proj-a");
  const stale = makeSubagentSummary({
    key: "task-1",
    subagentId: "task-1",
    threadId: "root",
    childThreadId: "child-x",
    updatedAtMs: T0_MS + 10_000,
  });
  const followUp = makeSubagentSummary({
    key: "task-2",
    subagentId: "task-2",
    threadId: "root",
    childThreadId: "child-x",
    status: "running",
    phase: "thinking",
    completedAtMs: null,
    startedAtMs: T0_MS + 40_000,
    updatedAtMs: T0_MS + 50_000,
  });

  it("keeps follow-ups on one child thread as separate tasks with stable IDs", () => {
    const before = selectFleetIndex(
      buildSource({ threads: [root], summaries: { root: [stale] } }),
    ).rootsById.get("root")!;
    expect(before.tasks.map((task) => [task.taskId, task.agent.key])).toEqual([
      ["root/task-1", "child-x"],
    ]);

    const after = selectFleetIndex(
      buildSource({ threads: [root], summaries: { root: [stale, followUp] } }),
    );
    const slice = after.rootsById.get("root")!;
    // The runtime key moves off the shared child thread; the task ID does not.
    expect(slice.tasks.map((task) => [task.taskId, task.agent.key]).toSorted()).toEqual([
      ["root/task-1", "task-1"],
      ["root/task-2", "task-2"],
    ]);
    expect(slice.liveTasks.map((task) => task.taskId)).toEqual(["root/task-2"]);
    expect(selectFleetScope(after).counts).toMatchObject({ liveSeatCount: 1, loadedTaskCount: 2 });
  });

  it("reads a mounted root session projection instead of the active thread", () => {
    const other = makeNavThread("other", "proj-b");
    const projection = makeProjection("other", {
      subagents: [makeSubagentRecord({ id: "proj-seat", threadId: "other", status: "running" })],
    });
    const source = buildSource({
      threads: [root, other],
      rootThreadsById: {
        other: { ...createInitialActiveThreadState(), threadId: "other", projection },
      },
    });

    const slice = selectFleetIndex(source).rootsById.get("other")!;
    expect(slice.liveTasks.map((task) => task.taskId)).toEqual(["other/proj-seat"]);
    expect(
      selectFleetIndex({ ...source, rootThreadsById: {} }).rootsById.get("other")!.tasks,
    ).toEqual([]);
  });

  it("reads the foreground session and every mounted root together, foreground first", () => {
    const other = makeNavThread("other", "proj-b");
    const session = (threadId: string, seatId: string): ActiveThreadState => ({
      ...createInitialActiveThreadState(),
      threadId,
      projection: makeProjection(threadId, {
        subagents: [makeSubagentRecord({ id: seatId, threadId, status: "running" })],
      }),
    });
    const source: FleetIndexSourceState = {
      ...buildSource({
        threads: [root, other],
        // A stale copy of the foreground thread must not replace the live foreground slot.
        rootThreadsById: { other: session("other", "mounted"), root: session("root", "stale") },
      }),
      activeThread: session("root", "foreground"),
    };
    const index = selectFleetIndex(source);
    expect(index.rootsById.get("root")!.liveTasks.map((task) => task.taskId)).toEqual([
      "root/foreground",
    ]);
    expect(index.rootsById.get("other")!.liveTasks.map((task) => task.taskId)).toEqual([
      "other/mounted",
    ]);
    expect(selectFleetScope(index).counts.liveSeatCount).toBe(2);
  });

  it("reuses one index for repeated calls on unchanged inputs", () => {
    const source = buildSource({ threads: [root], summaries: { root: [stale] } });
    expect(selectFleetIndex({ ...source })).toBe(selectFleetIndex(source));
  });
});

describe("fleet index nested ownership", () => {
  const root = makeNavThread("root", "proj-a", { activeRunId: "run-r", status: "running" });
  const child = subagentShell("child", "root", "root");
  const grandchild = subagentShell("grandchild", "child", "root");
  const orphan = subagentShell("orphan", "missing-parent", "missing-parent", {
    projectId: "proj-b",
  });
  const archivedChild = subagentShell("archived-child", "root", "root", { archivedAt: T0 });
  const telemetry = [
    seat("direct", "root", { childThreadId: "child" }),
    seat("nested", "child"),
    seat("deep", "grandchild"),
    // Reported by the delegate but naming the root as parent: one task, not two.
    seat("dual", "child", { parentThreadId: "root" }),
    seat("orphaned", "orphan"),
    seat("unknown-owner", "never-synced"),
    seat("hidden", "archived-child"),
    seat("finished-unknown", "never-synced-2", { phase: "completed", completedAtMs: T0_MS }),
  ];
  const source = buildSource({
    threads: [root, child, grandchild, orphan, archivedChild],
    telemetry,
    providers: [CODEX],
  });

  it("attributes nested delegates to their listed root with depth and original owner", () => {
    const slice = selectFleetIndex(source).rootsById.get("root")!;
    expect(
      slice.liveTasks
        .map((task) => [task.agent.subagentId, task.depth, task.owningThreadId])
        .toSorted(),
    ).toEqual([
      ["deep", 2, "grandchild"],
      ["direct", 0, "root"],
      ["dual", 0, "root"],
      ["nested", 1, "child"],
    ]);
    const [system] = selectConstellationSystems(source);
    expect(system!.agents.every((node) => node.owningThreadId === "root")).toBe(true);
    expect(system!.thread.activeAgentCount).toBe(4);
  });

  it("keeps broken chains as unowned instead of attaching them to a convenient root", () => {
    const index = selectFleetIndex(source);
    expect(index.unowned.map((task) => [task.agent.key, task.projectId]).toSorted()).toEqual([
      ["orphaned", "proj-b"],
      ["unknown-owner", null],
    ]);
    expect(selectFleetScope(index).counts).toMatchObject({
      liveSeatCount: 6,
      unownedSeatCount: 2,
    });
    expect(selectFleetScope(index, { projectId: "proj-b" }).counts).toMatchObject({
      rootCount: 0,
      liveSeatCount: 1,
      unownedSeatCount: 1,
    });
    expect(selectFleetScope(index, { settledOnly: true }).unowned).toEqual([]);
  });
});

describe("fleet index root requests and coverage", () => {
  it("keeps paused tasks out of request counts and reports unloaded children apart", () => {
    const pausedOnly = makeNavThread("paused-only", "proj-a", {
      pendingOperatorActionCount: 1,
      pendingOperatorActions: [{ kind: "paused_task", id: "p1", summary: "Paused", createdAt: T0 }],
    });
    const asking = makeNavThread("asking", "proj-a", {
      pendingOperatorActionCount: 2,
      pendingOperatorActions: [
        { kind: "approval", id: "a1", summary: "Approve", createdAt: T0 },
        { kind: "paused_task", id: "p2", summary: "Paused", createdAt: T0 },
      ],
    });
    const partial = makeNavThread("partial", "proj-b", { activeSubagentCount: 3 });
    const source = buildSource({
      threads: [pausedOnly, asking, partial],
      telemetry: [seat("loaded", "partial")],
    });
    const index = selectFleetIndex(source);
    expect(["paused-only", "asking"].map((id) => index.rootsById.get(id)!.ownRequestCount)).toEqual(
      [0, 1],
    );
    expect(index.rootsById.get("partial")!.unreportedTaskCount).toBe(2);
    expect(selectFleetScope(index).counts).toMatchObject({
      pendingRootCount: 1,
      rootRequestCount: 1,
      liveSeatCount: 1,
      unreportedSeatCount: 2,
    });
  });
});

describe("fleet index shared edit paths", () => {
  const edit = (path: string, op: "edit" | "write" | "read" = "edit") => [
    { path, op, at: T0_MS, source: "push" as const },
  ];

  it("groups edit/write paths per root and labels the working directory relation", () => {
    const root = makeNavThread("root", "proj-a");
    const other = makeNavThread("other", "proj-a");
    const source = buildSource({
      threads: [root, other],
      telemetry: [
        seat("s1", "root", { cwd: "/wt/root/", workingSet: edit("src/a.ts") }),
        seat("s2", "root", { cwd: "/wt/root", workingSet: edit("./src/a.ts", "write") }),
        seat("s3", "root", { cwd: null, workingSet: edit("src/b.ts") }),
        seat("s4", "root", { cwd: "/wt/s4", workingSet: edit("src/b.ts") }),
        seat("reader", "root", { cwd: "/wt/root", workingSet: edit("src/c.ts", "read") }),
        seat("s5", "root", { cwd: "/wt/root", workingSet: edit("src/c.ts") }),
        // Same path in another root is not a shared edit.
        seat("o1", "other", { cwd: "/wt/root", workingSet: edit("src/a.ts") }),
      ],
    });
    const shared = selectFleetIndex(source).rootsById.get("root")!.sharedEditPaths;
    expect(shared.map((entry) => [entry.path, entry.seatKeys, entry.directoryRelation])).toEqual([
      ["src/a.ts", ["s1", "s2"], "same"],
      ["src/b.ts", ["s3", "s4"], "unknown"],
    ]);
    expect(selectFleetIndex(source).rootsById.get("other")!.sharedEditPaths).toEqual([]);
  });

  it("groups many editors of one path without per-peer lists", () => {
    const editors = Array.from({ length: 300 }, (_, index) => ({
      id: index,
      isActive: true,
      workingSet: edit("src/hot.ts"),
    }));
    const [group, ...rest] = groupSharedEditPaths(editors);
    expect(rest).toEqual([]);
    expect(group!.editors).toHaveLength(300);
    expect(group!.editors[0]).toBe(editors[0]);
  });
});

describe("streaming deltas", () => {
  it("keeps the index and topbar summary until the streaming thread's fleet changes", () => {
    const root = makeNavThread("root", "proj-a");
    const other = makeNavThread("other", "proj-a");
    const session = (threadId: string, seatId: string): ActiveThreadState => ({
      ...createInitialActiveThreadState(),
      threadId,
      projection: makeProjection(threadId, {
        turnItems: [],
        visibleTurnItems: [],
        subagents: [makeSubagentRecord({ id: seatId, threadId, status: "running" })],
      }),
    });
    const delta = (state: ActiveThreadState): ActiveThreadState => ({
      ...state,
      lastSequence: (state.lastSequence ?? 0) + 1,
      projection: { ...state.projection!, turnItems: [], visibleTurnItems: [] },
    });
    const source: FleetIndexSourceState = {
      ...buildSource({
        threads: [root, other],
        rootThreadsById: { other: session("other", "mounted") },
      }),
      activeThread: session("root", "seat"),
    };
    const index = selectFleetIndex(source);
    expect(selectConstellationTopbarSummary(source)).toBe("2:2");

    const streamed = {
      ...source,
      activeThread: delta(source.activeThread),
      rootThreadsById: { other: delta(source.rootThreadsById!.other!) },
    };
    expect(selectFleetIndex(streamed)).toBe(index);
    // An in-place shell edit is invisible to the memo, so a recomputation would read zero roots.
    const { threadsById } = source.shell;
    selectConstellationTopbarSummary(streamed);
    (source.shell as { threadsById: typeof threadsById }).threadsById = { ...threadsById };
    delete (source.shell.threadsById as Record<string, unknown>).other;
    expect(
      selectConstellationTopbarSummary({ ...streamed, activeThread: delta(streamed.activeThread) }),
    ).toBe("2:2");
    (source.shell as { threadsById: typeof threadsById }).threadsById = threadsById;

    const settled = { ...streamed, activeThread: { ...session("root", "seat") } };
    const changed = {
      ...settled,
      activeThread: {
        ...settled.activeThread,
        projection: { ...settled.activeThread.projection!, subagents: [] },
      },
    };
    expect(selectFleetIndex(changed).rootsById.get("root")!.tasks).toEqual([]);
    expect(selectConstellationTopbarSummary(changed)).toBe("2:1");
  });
});

describe("child attention index", () => {
  it("derives per-root request kinds once per shell version", () => {
    const root = makeNavThread("root", "proj-a");
    const quiet = makeNavThread("quiet", "proj-a");
    const asking = subagentShell("asking", "root", "root", {
      pendingOperatorActionCount: 2,
      pendingOperatorActions: [
        { kind: "question", id: "q-1", summary: "Which branch?", createdAt: T0 },
        { kind: "paused_task", id: "p-1", summary: "Paused", createdAt: T0 },
      ],
    });
    const source = buildSource({ threads: [root, quiet, asking] });
    const index = selectFleetIndex(source);

    expect(index.rootsById.get("root")!.attention).toEqual({
      childPendingCount: 2,
      childRequestCount: 1,
      childNeedsApproval: false,
      childNeedsInput: true,
      childHasPausedTask: true,
    });
    expect(index.rootsById.get("root")!.status.kind).toBe("input");
    expect(index.rootsById.get("quiet")!.attention.childPendingCount).toBe(0);
    // A new shell object with the same threads reuses the per-version attention index.
    const next = selectFleetIndex({ ...source, shell: { ...source.shell } });
    expect(next).not.toBe(index);
    expect(next.rootsById.get("root")!.attention).toBe(index.rootsById.get("root")!.attention);
    expect(selectFleetScope(selectFleetIndex(source)).counts.childRequestCount).toBe(1);
  });

  it("includes root and child background user-action waits without marking paused tasks", () => {
    const rootWithOwnWait = makeNavThread("root-own", "proj-a", {
      status: "waiting",
      pendingBackgroundTasks: [
        {
          taskId: "bg-own",
          kind: "background_task",
          description: "Complete browser SSO",
          needsUserAction: true,
          needsUserActionAt: T0,
        },
      ],
    });
    const rootWithChildWait = makeNavThread("root-child", "proj-a");
    const waitingChild = subagentShell("child-wait", "root-child", "root-child", {
      status: "waiting",
      pendingBackgroundTasks: [
        {
          taskId: "bg-child",
          kind: "background_task",
          description: "Sign in to staging",
          needsUserAction: true,
          needsUserActionAt: T0,
        },
      ],
    });
    const index = selectFleetIndex(
      buildSource({ threads: [rootWithOwnWait, rootWithChildWait, waitingChild] }),
    );

    expect(index.rootsById.get("root-own")!.ownRequestCount).toBe(1);
    expect(index.rootsById.get("root-own")!.status.kind).toBe("input");
    expect(index.rootsById.get("root-child")!.attention).toEqual({
      childPendingCount: 1,
      childRequestCount: 1,
      childNeedsApproval: false,
      childNeedsInput: true,
      childHasPausedTask: false,
    });
    expect(index.rootsById.get("root-child")!.status.kind).toBe("input");
    expect(selectFleetScope(index).counts).toMatchObject({
      pendingRootCount: 2,
      rootRequestCount: 1,
      childRequestCount: 1,
    });
  });
});
