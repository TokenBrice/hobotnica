import type {
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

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
  buildOrbitScene,
  resolveSceneMarkId,
  seatBudgetForPlotWidth,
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
    variant: "holo",
    seatBudget: 24,
    scale: 1,
    selection: null,
    ...options,
  });
}

/** Seat keys drawn as marks, and seat keys folded into a labeled aggregate. */
function representation(built: OrbitScene, clusters: ReadonlyArray<ConstellationCluster>) {
  const drawn = built.seats.map((mark) => mark.node.agent.key);
  const folded = [
    ...built.threads.flatMap((thread) => thread.hiddenSeats?.seatKeys ?? []),
    ...built.threadAggregates.flatMap((aggregate) =>
      clusters
        .flatMap((cluster) => cluster.agents)
        .filter((node) => aggregate.threadIds.includes(node.owningThreadId))
        .map((node) => node.agent.key),
    ),
  ];
  return { drawn, folded, all: [...drawn, ...folded] };
}

function expectEverySeatOnce(built: OrbitScene, clusters: ReadonlyArray<ConstellationCluster>) {
  const expected = clusters.flatMap((cluster) => cluster.agents.map((node) => node.agent.key));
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
      expect(aggregate?.seatKeys.length).toBe(40 - drawnIn("proj-a"));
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

  it("reserves the selected seat even when the budget is spent elsewhere", () => {
    const clusters = fortyFour(10);
    const selection = { kind: "seat", threadId: "a-run", seatKey: "a-39" } as const;
    const built = scene(clusters, { seatBudget: 6, selection });
    expect(built.seats.some((mark) => mark.node.agent.key === "a-39")).toBe(true);
    expect(resolveSceneMarkId(built, selection)).toBe("seat:a-run:a-39");
    expectEverySeatOnce(built, clusters);

    // An unselected hidden seat resolves to the aggregate that counts it, never another seat.
    const elsewhere = scene(clusters, { seatBudget: 6 });
    const hiddenKey = elsewhere.threads.find((thread) => thread.threadId === "a-run")?.hiddenSeats
      ?.seatKeys[0];
    expect(hiddenKey).toBeDefined();
    expect(
      resolveSceneMarkId(elsewhere, { kind: "seat", threadId: "a-run", seatKey: hiddenKey! }),
    ).toBe("seats:a-run");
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
    expect(pathLinks.map((link) => link.from).toSorted()).toEqual(["seat:a-1:s-1", "seat:a-1:s-2"]);
    expect(pathLinks.every((link) => link.to === "path:a-1:src/app.ts")).toBe(true);
    expect(traceIds(built, "path:a-1:src/app.ts").has("seat:a-2:s-3")).toBe(false);
  });

  it("lays project labels out in side gutters without overlap", () => {
    const threads = PROJECTS.map((project) => running(`${project.id}-run`, project.id));
    const clusters = clustersOf(threads, []);
    for (const variant of ["holo", "flat"] as const) {
      const built = scene(clusters, { variant });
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
    }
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
    const trace = traceIds(built, "seat:t5:t5-s3");
    expect([...trace].toSorted()).toEqual(["project:proj-a", "seat:t5:t5-s3", "thread:t5"]);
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
