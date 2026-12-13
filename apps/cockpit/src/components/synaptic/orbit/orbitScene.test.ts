import type {
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { setLanguage } from "../../../i18n/index.ts";
import {
  type ConstellationCluster,
  type ConstellationSourceState,
  selectConstellationClusters,
} from "../../../state/constellationSelectors.ts";
import { createInitialShellState } from "../../../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../../../state/threadSync.ts";
import {
  T0_MS,
  makeNavThread,
  makeProject,
  makeTelemetryEntry,
} from "../../../testUtils/cockpitFixtures.ts";
import {
  ORBIT_H,
  ORBIT_W,
  type OrbitScene,
  type OrbitSceneOptions,
  allocateOrbitVisibility,
  buildOrbitScene,
  directOwnerThreadId,
  orbitPaintKey,
  resolveSceneMarkId,
  seatBudgetForPlotWidth,
  seatSelection,
  seatStateLabel,
  severityUrgency,
  threadSeverity,
  threadStatusLabel,
  traceIds,
} from "./orbitScene.ts";

const PROJECTS = ["proj-a", "proj-b", "proj-c"].map((id, index) =>
  makeProject({ id, title: `Project ${"ABC"[index]}`, workspaceRoot: `/repo/${id}` }),
);

function running(
  id: string,
  projectId: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
) {
  return makeNavThread(id, projectId, {
    title: id,
    status: "running",
    activityRunStatus: "running",
    activeRunId: `run-${id}`,
    ...overrides,
  });
}

function seat(
  key: string,
  owningThreadId: string,
  overrides: Partial<Omit<WireSubagentTelemetryEntry, "supersedes">> = {},
) {
  return makeTelemetryEntry(
    { key, subagentId: key, owningThreadId, phase: "tool_running", ...overrides },
    T0_MS,
  );
}

function request(key: string, owningThreadId: string) {
  return seat(key, owningThreadId, {
    phase: "awaiting_approval",
    pendingActions: [
      {
        kind: "approval",
        summary: "Approve write",
        targetThreadId: key,
        audience: "operator",
        awaitingSinceMs: T0_MS,
        requestId: `req-${key}`,
      },
    ],
  });
}

function clustersOf(
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
  telemetry: ReadonlyArray<WireSubagentTelemetryEntry>,
): ReadonlyArray<ConstellationCluster> {
  const source: ConstellationSourceState = {
    shell: {
      ...createInitialShellState(),
      projectsById: Object.fromEntries(PROJECTS.map((project) => [project.id, project])),
      threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
    },
    activeThread: createInitialActiveThreadState(),
    subagentTelemetryByKey: Object.fromEntries(telemetry.map((entry) => [entry.key, entry])),
    threadSubagentsByThreadId: {},
    providers: [],
  };
  return selectConstellationClusters(source, {});
}

function scene(
  clusters: ReadonlyArray<ConstellationCluster>,
  options: Partial<OrbitSceneOptions> = {},
) {
  return buildOrbitScene(clusters, {
    seatBudget: 24,
    scale: 1,
    selection: null,
    ...options,
  });
}

/** Task IDs drawn as marks, and task IDs folded into a labeled aggregate. */
function representation(built: OrbitScene, clusters: ReadonlyArray<ConstellationCluster>) {
  const drawn = built.seats.map((mark) => mark.node.taskId);
  const folded = [
    ...built.threads.flatMap((thread) => thread.hiddenSeats?.taskIds ?? []),
    ...built.threadAggregates.flatMap((aggregate) =>
      clusters
        .flatMap((cluster) => cluster.agents)
        .filter((node) => aggregate.threadIds.includes(node.owningThreadId))
        .map((node) => node.taskId),
    ),
  ];
  return { drawn, folded, all: [...drawn, ...folded] };
}

function expectEverySeatOnce(built: OrbitScene, clusters: ReadonlyArray<ConstellationCluster>) {
  const expected = clusters.flatMap((cluster) => cluster.agents.map((node) => node.taskId));
  const { all } = representation(built, clusters);
  expect(all.toSorted()).toEqual(expected.toSorted());
  expect(new Set(all).size).toBe(all.length);
  expect(built.totals.visibleSeats + built.totals.aggregatedSeats).toBe(expected.length);
}

/** Every seat link starts at the thread that owns the seat. */
function expectOwnedLinks(built: OrbitScene) {
  const ownerBySeat = new Map(
    built.seats.map((mark) => [mark.id, `thread:${mark.node.owningThreadId}`]),
  );
  for (const mark of built.seats) expect(mark.threadId).toBe(mark.node.owningThreadId);
  const seatLinks = built.links.filter((link) => link.kind === "seat");
  expect(seatLinks).toHaveLength(built.seats.length);
  for (const link of seatLinks) expect(link.to).toBe(ownerBySeat.get(link.from));
}

function fiveOwners() {
  const threads = ["t1", "t2", "t3", "t4", "t5"].map((id) => running(id, "proj-a"));
  const telemetry = threads.flatMap((thread) =>
    [1, 2, 3].map((index) =>
      thread.id === "t5" && index === 3
        ? request(`${thread.id}-s${index}`, thread.id)
        : seat(`${thread.id}-s${index}`, thread.id),
    ),
  );
  return clustersOf(threads, telemetry);
}

/** Live clusters carry only active seats; a reviewed wave also brings failed ones. */
function withFailed(
  clusters: ReadonlyArray<ConstellationCluster>,
  keys: ReadonlySet<string>,
): ReadonlyArray<ConstellationCluster> {
  return clusters.map((cluster) => ({
    ...cluster,
    agents: cluster.agents.map((node) =>
      keys.has(node.agent.key)
        ? {
            ...node,
            agent: { ...node.agent, isActive: false, isFailed: true, phase: "failed" as const },
          }
        : node,
    ),
  }));
}

function fortyFour(failedInA = 0) {
  const threads = [running("a-run", "proj-a"), running("b-run", "proj-b")];
  const keyA = (index: number) => `a-${String(index).padStart(2, "0")}`;
  const telemetry = [
    ...Array.from({ length: 40 }, (_, index) => seat(keyA(index), "a-run")),
    ...Array.from({ length: 4 }, (_, index) => seat(`b-${index}`, "b-run")),
  ];
  const failed = new Set(Array.from({ length: failedInA }, (_, index) => keyA(index)));
  return withFailed(clustersOf(threads, telemetry), failed);
}

function crowd(seats: number) {
  const threads = [
    running("a-1", "proj-a"),
    running("a-2", "proj-a"),
    running("b-1", "proj-b"),
    running("c-1", "proj-c"),
  ];
  const telemetry = Array.from({ length: seats }, (_, index) =>
    seat(`seat-${String(index).padStart(3, "0")}`, threads[index % threads.length]!.id),
  );
  return clustersOf(threads, telemetry);
}

/** Rewrites matching seats' agents, keeping their task identity. */
function mapAgents(
  clusters: ReadonlyArray<ConstellationCluster>,
  update: (
    agent: ConstellationCluster["agents"][number]["agent"],
    taskId: string,
  ) => ConstellationCluster["agents"][number]["agent"],
): ReadonlyArray<ConstellationCluster> {
  return clusters.map((cluster) => ({
    ...cluster,
    agents: cluster.agents.map((node) => ({ ...node, agent: update(node.agent, node.taskId) })),
  }));
}

function geometry(built: OrbitScene) {
  return {
    projects: built.projects.map((mark) => [mark.id, mark.start, mark.end, mark.label]),
    threads: built.threads.map((mark) => [mark.id, mark.point]),
    aggregates: built.threadAggregates.map((mark) => [mark.id, mark.point, mark.threadIds]),
    seats: built.seats.map((mark) => [mark.id, mark.point, mark.link]),
    focus: built.focusOrder,
  };
}

function paintKeyOf(built: OrbitScene) {
  return orbitPaintKey(built, null, new Set());
}

describe("buildOrbitScene", () => {
  it("keeps five owners distinct with three seats each and the request on the fifth", () => {
    const clusters = fiveOwners();
    expect(clusters[0]?.agents).toHaveLength(15);

    for (const seatBudget of [24, 12, 6]) {
      const built = scene(clusters, { seatBudget });
      expectEverySeatOnce(built, clusters);
      expectOwnedLinks(built);
      // The request is never the seat dropped, and its owner is the thread drawn for it.
      const asking = built.seats.find((mark) => mark.node.agent.key === "t5-s3");
      expect(asking?.state).toBe("needs_you");
      expect(asking?.threadId).toBe("t5");
      expect(built.threads.some((thread) => thread.threadId === "t5")).toBe(true);
      expect(built.projects[0]?.severity).toBe("attention");
    }
    // With room for every seat, nothing is aggregated.
    expect(representation(scene(clusters), clusters).folded).toEqual([]);
  });

  it("represents all 44 seats when forty sit in one project and four in another", () => {
    const clusters = fortyFour();
    for (const seatBudget of [24, 12, 6]) {
      const built = scene(clusters, { seatBudget });
      expectEverySeatOnce(built, clusters);
      expectOwnedLinks(built);
      const drawnIn = (projectId: string) =>
        built.seats.filter((mark) => mark.projectId === projectId).length;
      // The small project keeps a visible route instead of losing every seat to the large one.
      expect(drawnIn("proj-b")).toBeGreaterThan(0);
      expect(drawnIn("proj-a")).toBeGreaterThan(0);
      expect(built.totals.seats).toBe(44);
      const aggregate = built.threads.find((thread) => thread.threadId === "a-run")?.hiddenSeats;
      expect(aggregate?.taskIds.length).toBe(40 - drawnIn("proj-a"));
    }
  });

  it("raises a project's alert from an urgent seat that is only counted in an aggregate", () => {
    const clusters = fortyFour(10);
    const built = scene(clusters, { seatBudget: 6 });
    expectEverySeatOnce(built, clusters);
    const hidden = built.threads.find((thread) => thread.threadId === "a-run")?.hiddenSeats;
    expect(hidden?.counts.failed).toBeGreaterThan(0);
    expect(hidden?.severity).toBe("failed");
    expect(built.projects.find((project) => project.projectId === "proj-a")?.severity).toBe(
      "failed",
    );
    expect(built.severity).toBe("failed");
    expect(built.projects.find((project) => project.projectId === "proj-b")?.severity).toBe(
      "active",
    );
  });

  it("allocates seats round-robin across projects within the budget", () => {
    const clusters = crowd(100);
    const built = scene(clusters, { seatBudget: 12 });
    expect(built.seats).toHaveLength(12);
    const perProject = new Map<string, number>();
    for (const mark of built.seats)
      perProject.set(mark.projectId, (perProject.get(mark.projectId) ?? 0) + 1);
    expect([...perProject].toSorted(([left], [right]) => left.localeCompare(right))).toEqual([
      ["proj-a", 4],
      ["proj-b", 4],
      ["proj-c", 4],
    ]);
  });

  it.each([0, 1, 4, 16, 44, 100])("places %i seats identically on every build", (count) => {
    const clusters = crowd(count);
    const first = scene(clusters, { seatBudget: seatBudgetForPlotWidth(1100) });
    const second = scene(crowd(count), { seatBudget: seatBudgetForPlotWidth(1100) });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expectEverySeatOnce(first, clusters);
    expectOwnedLinks(first);
    for (const mark of [...first.projects, ...first.threads, ...first.seats]) {
      expect(mark.point.x).toBeGreaterThanOrEqual(0);
      expect(mark.point.x).toBeLessThanOrEqual(ORBIT_W);
      expect(mark.point.y).toBeGreaterThanOrEqual(0);
      expect(mark.point.y).toBeLessThanOrEqual(ORBIT_H);
    }
    // Hit targets on one plane never share a centre.
    const centres = first.seats.map(
      (mark) => `${mark.point.x.toFixed(1)},${mark.point.y.toFixed(1)}`,
    );
    expect(new Set(centres).size).toBe(centres.length);
  });

  it("keeps sectors and slots when a seat changes state", () => {
    const threads = [running("a-1", "proj-a"), running("b-1", "proj-b")];
    const calm = [seat("s-1", "a-1"), seat("s-2", "a-1"), seat("s-3", "b-1")];
    const before = scene(clustersOf(threads, calm));
    const after = scene(
      withFailed(
        clustersOf(threads, [calm[0]!, request("s-2", "a-1"), calm[2]!]),
        new Set(["s-3"]),
      ),
    );
    const geometry = (built: OrbitScene) => ({
      projects: built.projects.map((mark) => [mark.id, mark.start, mark.end]),
      threads: built.threads.map((mark) => [mark.id, mark.point]),
      seats: built.seats.map((mark) => [mark.id, mark.point]),
    });
    expect(geometry(after)).toEqual(geometry(before));
    expect(after.seats.find((mark) => mark.node.agent.key === "s-2")?.state).toBe("needs_you");
    expect(after.seats.find((mark) => mark.node.agent.key === "s-3")?.state).toBe("failed");
  });

  it("keeps the dial still when a visible seat is selected with a full budget", () => {
    const clusters = crowd(100);
    const layout = (view: OrbitScene) => view.seats.map(({ id, point }) => [id, point]);
    const before = scene(clusters, { seatBudget: 12 });
    for (const seat of before.seats) {
      const after = scene(clusters, { seatBudget: 12, selection: seat.selection });
      expect(layout(after)).toEqual(layout(before));
    }
  });

  it("reserves the selected seat even when the budget is spent elsewhere", () => {
    const clusters = fortyFour(10);
    const selection = { kind: "seat", threadId: "a-run", taskId: "a-run/a-39" } as const;
    const built = scene(clusters, { seatBudget: 6, selection });
    expect(built.seats.some((mark) => mark.node.agent.key === "a-39")).toBe(true);
    expect(resolveSceneMarkId(built, selection)).toBe("seat:a-run/a-39");
    expectEverySeatOnce(built, clusters);

    // An unselected hidden seat resolves to the aggregate that counts it, never another seat.
    const elsewhere = scene(clusters, { seatBudget: 6 });
    const hiddenTask = elsewhere.threads.find((thread) => thread.threadId === "a-run")?.hiddenSeats
      ?.taskIds[0];
    expect(hiddenTask).toBeDefined();
    expect(
      resolveSceneMarkId(elsewhere, { kind: "seat", threadId: "a-run", taskId: hiddenTask! }),
    ).toBe("seats:a-run");
  });

  it("keeps two projects' seats apart when their runtime keys collide", () => {
    const threads = [running("a-run", "proj-a"), running("b-run", "proj-b")];
    const clusters = mapAgents(
      withFailed(
        clustersOf(threads, [seat("a-s", "a-run"), seat("b-s", "b-run")]),
        new Set(["b-s"]),
      ),
      (agent) => ({ ...agent, key: "shared-key" }),
    );
    for (const seatBudget of [24, 1]) {
      const built = scene(clusters, { seatBudget });
      expectEverySeatOnce(built, clusters);
      expectOwnedLinks(built);
      expect(built.totals.seats).toBe(2);
      expect(built.totals.seatCounts).toEqual({ failed: 1, attention: 0, active: 1, quiet: 0 });
      const severityOf = (projectId: string) =>
        built.projects.find((mark) => mark.projectId === projectId)?.severity;
      expect(severityOf("proj-a")).toBe("active");
      expect(severityOf("proj-b")).toBe("failed");
    }
    const both = scene(clusters);
    expect(both.seats.map((mark) => mark.id).toSorted()).toEqual([
      "seat:a-run/a-s",
      "seat:b-run/b-s",
    ]);
    const selection = { kind: "seat", threadId: "b-run", taskId: "b-run/b-s" } as const;
    expect(resolveSceneMarkId(both, selection)).toBe("seat:b-run/b-s");
    expect([...traceIds(both, "seat:b-run/b-s")].toSorted()).toEqual([
      "project:proj-b",
      "seat:b-run/b-s",
      "thread:b-run",
    ]);
  });

  it("keeps a selected seat, its mark and its paint when its runtime key is refreshed", () => {
    const clusters = fortyFour();
    const target = clusters
      .flatMap((cluster) => cluster.agents)
      .find((node) => node.agent.subagentId === "a-39")!;
    const selection = seatSelection(target);
    const before = scene(clusters, { seatBudget: 6, selection });
    const refreshed = mapAgents(clusters, (agent) => ({ ...agent, key: `${agent.key}#runtime-2` }));
    const after = scene(refreshed, { seatBudget: 6, selection });
    expect(resolveSceneMarkId(after, selection)).toBe("seat:a-run/a-39");
    expect(resolveSceneMarkId(after, selection)).toBe(resolveSceneMarkId(before, selection));
    expect(after.seats.find((mark) => mark.id === "seat:a-run/a-39")?.node.agent.key).toBe(
      "a-39#runtime-2",
    );
    expect(geometry(after)).toEqual(geometry(before));
    expect(paintKeyOf(after)).toBe(paintKeyOf(before));
    expectEverySeatOnce(after, refreshed);
  });

  it("represents 100 unevenly spread seats once each with every project still drawn", () => {
    const threads = [
      running("a-1", "proj-a"),
      running("a-2", "proj-a"),
      running("a-3", "proj-a"),
      running("b-1", "proj-b"),
      running("c-1", "proj-c"),
    ];
    const owners = (index: number) =>
      index < 90 ? threads[index % 3]!.id : index < 97 ? "b-1" : "c-1";
    const telemetry = Array.from({ length: 100 }, (_, index) =>
      seat(`u-${String(index).padStart(3, "0")}`, owners(index)),
    );
    const clusters = clustersOf(threads, telemetry);
    expect(clusters.flatMap((cluster) => cluster.agents)).toHaveLength(100);
    // The crowded sector caps at its slot capacity; the small projects are never starved.
    for (const [seatBudget, drawn] of [
      [24, [8, 7, 3]],
      [12, [5, 4, 3]],
      [6, [2, 2, 2]],
    ] as const) {
      const built = scene(clusters, { seatBudget });
      expectEverySeatOnce(built, clusters);
      expectOwnedLinks(built);
      const perProject = ["proj-a", "proj-b", "proj-c"].map(
        (projectId) => built.seats.filter((mark) => mark.projectId === projectId).length,
      );
      expect(perProject).toEqual(drawn);
      expect(built.totals.aggregatedSeats).toBe(100 - built.seats.length);
    }
  });

  it("draws a selected seat's owner even when its thread would be folded", () => {
    const threads = Array.from({ length: 30 }, (_, index) =>
      running(`t-${String(index).padStart(2, "0")}`, "proj-a"),
    );
    const clusters = clustersOf(
      threads,
      threads.map((thread) => seat(`${thread.id}-seat`, thread.id)),
    );
    const unselected = scene(clusters);
    const folded = unselected.threadAggregates[0]!.threadIds.at(-1)!;
    const target = clusters[0]!.agents.find((node) => node.owningThreadId === folded)!;
    const selection = seatSelection(target);
    const built = scene(clusters, { selection });
    const mark = built.seats.find((entry) => entry.node.taskId === target.taskId);
    expect(mark?.threadId).toBe(folded);
    expect(built.threads.some((thread) => thread.threadId === folded)).toBe(true);
    expect(resolveSceneMarkId(built, selection)).toBe(mark?.id);
    expect(traceIds(built, mark!.id).has(`thread:${folded}`)).toBe(true);
    expectEverySeatOnce(built, clusters);
    expectOwnedLinks(built);
  });

  it("holds hit geometry and paint across activity-only updates", () => {
    const threads = Array.from({ length: 30 }, (_, index) =>
      running(`t-${String(index).padStart(2, "0")}`, "proj-a"),
    );
    const clusters = clustersOf(
      threads,
      threads.map((thread) => seat(`${thread.id}-seat`, thread.id)),
    );
    const before = scene(clusters);
    // Labels, tokens and the working-or-idle split are activity, not structure.
    const ticked = mapAgents(clusters, (agent, taskId) => ({
      ...agent,
      currentActivityLabel: `Reading ${taskId}`,
      activeToolName: "read",
      ...(taskId.endsWith("t-29-seat") ? {} : { phase: "interrupted" as const }),
    }));
    const after = scene(ticked);
    expect(after.seats.some((mark) => mark.state === "idle")).toBe(true);
    expect(geometry(after)).toEqual(geometry(before));
    expect(after.threadAggregates[0]?.threadIds).toEqual(before.threadAggregates[0]?.threadIds);

    const labelsOnly = scene(
      mapAgents(clusters, (agent) => ({
        ...agent,
        currentActivityLabel: "Writing",
        title: "Renamed",
      })),
    );
    expect(paintKeyOf(labelsOnly)).toBe(paintKeyOf(before));
    // A state change that alters a drawn mark does repaint.
    expect(paintKeyOf(after)).not.toBe(paintKeyOf(before));
  });

  it("folds overflow threads into a labeled aggregate instead of attaching their seats elsewhere", () => {
    const threads = Array.from({ length: 30 }, (_, index) =>
      running(`t-${String(index).padStart(2, "0")}`, "proj-a"),
    );
    const telemetry = threads.map((thread) => seat(`${thread.id}-seat`, thread.id));
    const clusters = clustersOf(threads, telemetry);
    const built = scene(clusters);
    expect(built.threadAggregates).toHaveLength(1);
    const aggregate = built.threadAggregates[0]!;
    expect(aggregate.threadIds.length + built.threads.length).toBe(30);
    expect(aggregate.seatCount).toBe(aggregate.threadIds.length);
    expectEverySeatOnce(built, clusters);
    expectOwnedLinks(built);
    const aggregateLinks = built.links.filter((link) => link.kind === "aggregate");
    expect(aggregateLinks.map((link) => [link.from, link.to])).toEqual([
      [aggregate.id, "project:proj-a"],
    ]);
  });

  it("draws shared edit paths only between seats of the same thread", () => {
    const threads = [running("a-1", "proj-a"), running("a-2", "proj-a")];
    const edit = (path: string) => [
      { path, op: "edit" as const, at: T0_MS, source: "push" as const },
    ];
    const telemetry = [
      seat("s-1", "a-1", { workingSet: edit("src/app.ts") }),
      seat("s-2", "a-1", { workingSet: edit("src/app.ts") }),
      seat("s-3", "a-2", { workingSet: edit("src/app.ts") }),
    ];
    const clusters = clustersOf(threads, telemetry);
    const built = scene(clusters);
    expect(built.paths.map((mark) => mark.id)).toEqual(["path:a-1:src/app.ts"]);
    const pathLinks = built.links.filter((link) => link.kind === "path");
    expect(pathLinks.map((link) => link.from).toSorted()).toEqual(["seat:a-1/s-1", "seat:a-1/s-2"]);
    expect(pathLinks.every((link) => link.to === "path:a-1:src/app.ts")).toBe(true);
    expect(traceIds(built, "path:a-1:src/app.ts").has("seat:a-2/s-3")).toBe(false);
  });

  it("lays project labels out in side gutters without overlap", () => {
    const threads = PROJECTS.map((project) => running(`${project.id}-run`, project.id));
    const built = scene(clustersOf(threads, []));
    const shown = built.projects.filter((mark) => mark.label.shown);
    expect(shown).toHaveLength(3);
    for (const side of ["left", "right"] as const) {
      const ys = shown
        .filter((mark) => mark.label.side === side)
        .map((mark) => mark.label.y)
        .toSorted((left, right) => left - right);
      for (let index = 1; index < ys.length; index += 1) {
        expect(ys[index]! - ys[index - 1]!).toBeGreaterThanOrEqual(46);
      }
    }
  });

  it("keeps dense 20-project leader lines ordered with their hexagons without crossing", () => {
    const names = [
      ...Array.from({ length: 19 }, (_, index) => ({
        id: `proj-${String(index + 1).padStart(2, "0")}`,
        title: `Project ${index + 1}`,
      })),
      { id: "pharosville", title: "Pharosville" },
    ];
    const projects = names.map(({ id, title }) =>
      makeProject({ id, title, workspaceRoot: `/repo/${id}` }),
    );
    const threads = projects.map((project) => running(`${project.id}-run`, project.id));
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        projectsById: Object.fromEntries(projects.map((project) => [project.id, project])),
        threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {},
      threadSubagentsByThreadId: {},
      providers: [],
    };
    const clusters = selectConstellationClusters(source, {});

    type Point = { readonly x: number; readonly y: number };
    const cross = (a: Point, b: Point, c: Point) =>
      (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const onSegment = (a: Point, b: Point, p: Point) =>
      p.x >= Math.min(a.x, b.x) - 1e-6 &&
      p.x <= Math.max(a.x, b.x) + 1e-6 &&
      p.y >= Math.min(a.y, b.y) - 1e-6 &&
      p.y <= Math.max(a.y, b.y) + 1e-6;
    const segmentsIntersect = (a1: Point, a2: Point, b1: Point, b2: Point) => {
      const d1 = cross(b1, b2, a1);
      const d2 = cross(b1, b2, a2);
      const d3 = cross(a1, a2, b1);
      const d4 = cross(a1, a2, b2);
      if (
        ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
        ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
      ) {
        return true;
      }
      return (
        (Math.abs(d1) < 1e-6 && onSegment(b1, b2, a1)) ||
        (Math.abs(d2) < 1e-6 && onSegment(b1, b2, a2)) ||
        (Math.abs(d3) < 1e-6 && onSegment(a1, a2, b1)) ||
        (Math.abs(d4) < 1e-6 && onSegment(a1, a2, b2))
      );
    };

    for (const width of [610, 764, 816, 1000, 1107]) {
      const scale = width / ORBIT_W;
      const built = scene(clusters, { scale, seatBudget: seatBudgetForPlotWidth(width) });
      const shown = built.projects.filter((mark) => mark.label.shown);
      for (const side of ["left", "right"] as const) {
        const byHex = shown
          .filter((mark) => mark.label.side === side)
          .toSorted((left, right) => left.point.y - right.point.y);
        for (let index = 1; index < byHex.length; index += 1) {
          expect(
            byHex[index]!.label.y,
            `${side} label order inverted at ${width}px between ${byHex[index - 1]!.title} and ${byHex[index]!.title}`,
          ).toBeGreaterThan(byHex[index - 1]!.label.y);
        }
      }
      for (let i = 0; i < shown.length; i += 1) {
        for (let j = i + 1; j < shown.length; j += 1) {
          const left = shown[i]!.label.leader;
          const right = shown[j]!.label.leader;
          for (let a = 1; a < left.length; a += 1) {
            for (let b = 1; b < right.length; b += 1) {
              expect(
                segmentsIntersect(left[a - 1]!, left[a]!, right[b - 1]!, right[b]!),
                `Leaders crossed at ${width}px between ${shown[i]!.title} and ${shown[j]!.title}`,
              ).toBe(false);
            }
          }
        }
      }
    }
  });

  it("keeps every hit centre reachable across projected planes on a dense dial", () => {
    const threads = Array.from({ length: 20 }, (_, i) => running("t" + i, "p" + i));
    const telemetry = Array.from({ length: 100 }, (_, i) =>
      seat("s" + i, "t" + (i < 55 ? 0 : 1 + (i % 19)), {
        workingSet: i < 3 ? [{ path: "src/App.tsx", op: "edit", at: T0_MS, source: "push" }] : [],
      }),
    );
    const clusters = clustersOf(threads, telemetry);
    for (const width of [610, 764, 816, 1107]) {
      const scale = width / ORBIT_W;
      const built = scene(clusters, { scale, seatBudget: seatBudgetForPlotWidth(width) });
      expectEverySeatOnce(built, clusters);
      expectOwnedLinks(built);
      const hits = [
        ...built.projects.map((m) => ({ ...m, radius: 18 })),
        ...built.threads.map((m) => ({ ...m, radius: 16 })),
        ...built.seats.map((m) => ({ ...m, radius: 14 })),
        ...built.paths.map((m) => ({ ...m, radius: 12 })),
        ...built.threads.flatMap((m) => (m.hiddenSeats ? [{ ...m.hiddenSeats, radius: 16 }] : [])),
      ];
      const covered = hits.flatMap((a, i) =>
        hits
          .slice(i + 1)
          .filter(
            (b) =>
              Math.hypot(a.point.x - b.point.x, a.point.y - b.point.y) * scale <
              Math.max(a.radius, b.radius) + 3,
          )
          .map((b) => [a.id, b.id]),
      );
      expect(covered, "Overlapping mark centres at " + width + "px").toEqual([]);
    }
  });

  it("makes a selected shared path visible even when no editor fit the ordinary seat budget", () => {
    const threads = [running("a", "proj-a")];
    const telemetry = Array.from({ length: 26 }, (_, i) =>
      seat("s" + i, "a", {
        workingSet: i >= 24 ? [{ path: "hidden.ts", op: "edit", at: T0_MS, source: "push" }] : [],
      }),
    );
    const clusters = clustersOf(threads, telemetry);
    const selection = { kind: "path" as const, threadId: "a", path: "hidden.ts" };
    const built = scene(clusters, { selection, seatBudget: 6 });
    expect(resolveSceneMarkId(built, selection)).toBe("path:a:hidden.ts");
    expect(built.paths[0]?.visibleSeatIds).toEqual(["seat:a/s24", "seat:a/s25"]);
    expectEverySeatOnce(built, clusters);
    expectOwnedLinks(built);
  });

  it("orders keyboard focus by level with each child pointing at its parent", () => {
    const built = scene(fiveOwners());
    const ids = new Set(built.focusOrder.map((item) => item.id));
    expect(built.focusOrder[0]?.level).toBe(0);
    for (const item of built.focusOrder) {
      if (item.level === 0) expect(item.parentId).toBeNull();
      else expect(ids.has(item.parentId!)).toBe(true);
    }
    const levels = built.focusOrder.map((item) => item.level);
    expect(levels).toEqual(levels.toSorted());
    expect(
      built.focusOrder
        .filter((item) => item.level === 2)
        .map((item) => item.id)
        .toSorted(),
    ).toEqual(
      built.seats
        .map((mark) => mark.id)
        .concat(built.paths.map((mark) => mark.id))
        .toSorted(),
    );
  });

  it("traces a seat back through its thread to its project", () => {
    const built = scene(fiveOwners());
    const trace = traceIds(built, "seat:t5/t5-s3");
    expect([...trace].toSorted()).toEqual(["project:proj-a", "seat:t5/t5-s3", "thread:t5"]);
  });

  it("derives thread severity from the thread and its own seats only", () => {
    const threads = [
      makeNavThread("quiet", "proj-a", { title: "Quiet" }),
      running("waiting", "proj-a"),
      running("failing", "proj-a"),
      makeNavThread("thread-failed", "proj-a", {
        title: "Failed thread",
        status: "failed",
      }),
    ];
    const clusters = withFailed(
      clustersOf(threads, [
        request("wait-seat", "waiting"),
        seat("fail-seat", "failing"),
        seat("work-seat", "quiet"),
      ]),
      new Set(["fail-seat"]),
    );
    const cluster = clusters[0]!;
    const nodeOf = (id: string) => cluster.threads.find((node) => node.thread.id === id)!;
    const quietNode = { ...nodeOf("quiet"), tone: "idle" as const };
    const failedThreadNode = { ...nodeOf("thread-failed"), tone: "failed" as const };

    // Even if all cluster agents are passed, only seats owned by each thread contribute.
    expect(threadSeverity(quietNode, [])).toBe("quiet");
    expect(threadSeverity(quietNode, cluster.agents)).toBe("active");
    expect(threadSeverity(nodeOf("waiting"), cluster.agents)).toBe("attention");
    expect(threadSeverity(nodeOf("failing"), cluster.agents)).toBe("failed");
    expect(threadSeverity(failedThreadNode, cluster.agents)).toBe("failed");
    expect(
      threadSeverity(failedThreadNode, [
        { ...cluster.agents[0]!, owningThreadId: "thread-failed" },
      ]),
    ).toBe("failed");
    expect(severityUrgency("failed")).toBeLessThan(severityUrgency("attention"));
    expect(severityUrgency("attention")).toBeLessThan(severityUrgency("active"));
    expect(severityUrgency("active")).toBe(severityUrgency("quiet"));
  });

  it("matches buildOrbitScene omitted seats and threads via allocateOrbitVisibility across budgets and densities", () => {
    const denseThreads = Array.from({ length: 20 }, (_, i) => running("t" + i, "p" + i));
    const denseTelemetry = Array.from({ length: 100 }, (_, i) =>
      seat("s" + i, "t" + (i < 55 ? 0 : 1 + (i % 19))),
    );
    const denseClusters = clustersOf(denseThreads, denseTelemetry);
    for (const width of [500, 720, 1100]) {
      const options: OrbitSceneOptions = {
        seatBudget: seatBudgetForPlotWidth(width),
        scale: width / ORBIT_W,
        selection: null,
      };
      const built = buildOrbitScene(denseClusters, options);
      const allocated = allocateOrbitVisibility(denseClusters, options);
      for (const thread of built.threads) {
        expect(allocated.hiddenSeatTaskIdsByThread.get(thread.threadId) ?? []).toEqual(
          thread.hiddenSeats?.taskIds ?? [],
        );
      }
      for (const aggregate of built.threadAggregates) {
        expect(allocated.hiddenThreadIdsByProject.get(aggregate.projectId) ?? []).toEqual(
          aggregate.threadIds,
        );
      }
    }

    // Sparse density: 3 projects and 1 agent keeps all 3 project sectors and 0 omitted seats.
    const sparseClusters = clustersOf(
      [running("a-1", "proj-a"), running("b-1", "proj-b"), running("c-1", "proj-c")],
      [seat("only-seat", "a-1")],
    );
    const sparseBuilt = scene(sparseClusters, { seatBudget: 6 });
    const sparseAllocated = allocateOrbitVisibility(sparseClusters, {
      seatBudget: 6,
      scale: 1,
      selection: null,
    });
    expect(sparseBuilt.projects).toHaveLength(3);
    expect(sparseBuilt.seats).toHaveLength(1);
    expect(sparseAllocated.hiddenSeatTaskIdsByThread.size).toBe(0);
    expect(sparseAllocated.hiddenThreadIdsByProject.size).toBe(0);
  });

  it("preserves direct reporting owner separately from root owningThreadId", () => {
    const clusters = clustersOf([running("root-a", "proj-a")], [seat("child-1", "root-a")]);
    const direct = clusters[0]!.agents[0]!;
    expect(directOwnerThreadId(direct)).toBe("root-a");
    const nested = {
      ...direct,
      depth: 1,
      agent: { ...direct.agent, owningThreadId: "delegate-a" },
    };
    expect(directOwnerThreadId(nested)).toBe("delegate-a");
  });
});

describe("seatBudgetForPlotWidth", () => {
  it.each([
    [1200, 24],
    [900, 24],
    [720, 12],
    [600, 12],
    [420, 6],
  ])("gives a %ipx plot %i seat marks", (width, budget) => {
    expect(seatBudgetForPlotWidth(width)).toBe(budget);
  });
});

describe("orbit display helpers localization", () => {
  it("translates known status labels in Serbian Cyrillic and leaves unknown text untouched", async () => {
    const clusters = clustersOf([running("a", "proj-a")], [seat("s1", "a")]);
    const threadNode = clusters[0]!.threads[0]!;
    try {
      await setLanguage("sr-Cyrl");
      expect(seatStateLabel("thinking")).toBe("Размишља");
      expect(seatStateLabel("needs_you")).toBe("Чека на вас");
      expect(threadStatusLabel(threadNode)).toBe("Ради");
      await setLanguage("en");
      expect(seatStateLabel("thinking")).toBe("Thinking");
      expect(threadStatusLabel(threadNode)).toBe(threadNode.status.label);
    } finally {
      await setLanguage("en");
    }
  });
});
