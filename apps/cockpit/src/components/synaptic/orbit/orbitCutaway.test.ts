import type {
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import {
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
  DEFAULT_INSPECTOR_EXIT_Y,
  buildSeatChainPath,
  computeSectorCavities,
  paneSlotsFromOrder,
  resolveOrbitDensity,
  resolveOrbitHighlight,
} from "./orbitCutaway.ts";
import {
  ORBIT_CX,
  ORBIT_CY,
  ORBIT_LIFT,
  ORBIT_W,
  buildOrbitScene,
  resolveSceneMarkId,
  traceIds,
  type OrbitScene,
  type OrbitSelection,
} from "./orbitScene.ts";

function makeScene(
  projectIds: ReadonlyArray<string>,
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
  telemetry: ReadonlyArray<WireSubagentTelemetryEntry>,
  selection: OrbitSelection | null = null,
  seatBudget = 24,
): OrbitScene {
  const projects = projectIds.map((id) =>
    makeProject({ id, title: id.toUpperCase(), workspaceRoot: `/repo/${id}` }),
  );
  const source: ConstellationSourceState = {
    shell: {
      ...createInitialShellState(),
      projectsById: Object.fromEntries(projects.map((project) => [project.id, project])),
      threadsById: Object.fromEntries(threads.map((node) => [node.id, node])),
    },
    activeThread: createInitialActiveThreadState(),
    subagentTelemetryByKey: Object.fromEntries(telemetry.map((entry) => [entry.key, entry])),
    threadSubagentsByThreadId: {},
    providers: [],
  };
  const clusters = selectConstellationClusters(source, {});
  return buildOrbitScene(clusters, { seatBudget, scale: 1, selection });
}

function runningThread(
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

function activeSeat(
  key: string,
  owningThreadId: string,
  overrides: Partial<Omit<WireSubagentTelemetryEntry, "supersedes">> = {},
) {
  return makeTelemetryEntry(
    { key, subagentId: key, owningThreadId, phase: "tool_running", ...overrides },
    T0_MS,
  );
}

describe("orbitCutaway", () => {
  it("resolves sparse (3 projects / 1 seat) and crowded (20 projects / 100 seats) density tiers", () => {
    const sparse = makeScene(
      ["p1", "p2", "p3"],
      [runningThread("t1", "p1"), runningThread("t2", "p2"), runningThread("t3", "p3")],
      [activeSeat("s1", "t1")],
    );
    expect(resolveOrbitDensity(sparse)).toBe("sparse");
    const cavities = computeSectorCavities(sparse);
    expect(cavities).toHaveLength(3);
    expect(cavities.filter((sector) => sector.empty)).toHaveLength(2);

    const projectIds = Array.from({ length: 20 }, (_, i) => `p${String(i).padStart(2, "0")}`);
    const threads = projectIds.map((id) => runningThread(`t-${id}`, id));
    const telemetry = Array.from({ length: 100 }, (_, i) =>
      activeSeat(`s${i}`, `t-${projectIds[i % 20]!}`),
    );
    const crowded = makeScene(projectIds, threads, telemetry);
    expect(resolveOrbitDensity(crowded)).toBe("crowded");
    expect(crowded.totals.projects).toBe(20);
    expect(crowded.totals.seats).toBe(100);
  });

  it("traces a selected seat through its real thread and project to the right edge", () => {
    const selection: OrbitSelection = { kind: "seat", threadId: "t1", taskId: "t1/s1" };
    const scene = makeScene(
      ["p1", "p2", "p3"],
      [runningThread("t1", "p1"), runningThread("t2", "p2"), runningThread("t3", "p3")],
      [activeSeat("s1", "t1"), activeSeat("s2", "t2")],
      selection,
    );
    const selectedId = resolveSceneMarkId(scene, selection);
    const trace = traceIds(scene, selectedId);
    const highlight = resolveOrbitHighlight(scene, selectedId, trace, {
      paneSlots: paneSlotsFromOrder(["t2", "t1"]),
    });

    expect(highlight.resolved).toBe(true);
    expect(highlight.kind).toBe("seat");
    expect(highlight.thread?.threadId).toBe("t1");
    expect(highlight.project?.projectId).toBe("p1");
    expect(highlight.paneSlot).toBe(2);
    expect(highlight.cutaway?.depth).toBe("seat");
    expect(highlight.filamentKind).toBe("seat");
    expect(highlight.filamentPoints[0]).toEqual(highlight.project?.point);
    expect(highlight.filamentPoints.at(-1)).toEqual({ x: ORBIT_W, y: DEFAULT_INSPECTOR_EXIT_Y });
    const chainPath = buildSeatChainPath(highlight);
    expect(chainPath).toContain(`L ${ORBIT_W} ${DEFAULT_INSPECTOR_EXIT_Y}`);
  });

  it("keeps left-side right-edge filaments clear of the suspended central crest", () => {
    const crestY = ORBIT_CY - 8 - ORBIT_LIFT;
    const base = makeScene(["p1"], [runningThread("t1", "p1")], []);
    const left = { ...base.projects[0]!, point: { x: 200, y: 330 } };
    const scene = { ...base, projects: [left] };
    const points = resolveOrbitHighlight(scene, left.id, traceIds(scene, left.id), {
      exitY: 256,
    }).filamentPoints;
    expect(points[0]).toEqual({ x: 200, y: 330 });
    expect(points.at(-1)).toEqual({ x: ORBIT_W, y: 256 });
    // No horizontal segment crosses through the central crest disc (x=500 +/- 90, y=crestY +/- 90).
    for (let index = 1; index < points.length; index += 1) {
      const prev = points[index - 1]!;
      const curr = points[index]!;
      const crossesCenterX =
        Math.min(prev.x, curr.x) <= ORBIT_CX && Math.max(prev.x, curr.x) >= ORBIT_CX;
      if (crossesCenterX) {
        const t = (ORBIT_CX - prev.x) / Math.max(1e-6, curr.x - prev.x);
        const yAtCenter = prev.y + (curr.y - prev.y) * t;
        expect(Math.abs(yAtCenter - crestY)).toBeGreaterThan(100);
      }
    }
  });

  it("retains the direct visible delegate owner for a nested seat", () => {
    const rootThread = runningThread("root-a", "p1");
    const delegateThread = makeNavThread("child-a", "p1", {
      title: "Delegate A",
      status: "running",
      activityRunStatus: "running",
      lineage: {
        parentThreadId: "root-a",
        relationshipToParent: "subagent",
        rootThreadId: "root-a",
      },
    });
    const lead = activeSeat("lead", "root-a", { childThreadId: "child-a" });
    const nested = activeSeat("nested", "child-a");
    const selection: OrbitSelection = {
      kind: "seat",
      threadId: "root-a",
      taskId: "root-a/nested",
    };
    const scene = makeScene(["p1"], [rootThread, delegateThread], [lead, nested], selection);
    const selectedId = resolveSceneMarkId(scene, selection);
    const trace = traceIds(scene, selectedId);
    const highlight = resolveOrbitHighlight(scene, selectedId, trace);

    expect(highlight.resolved).toBe(true);
    expect(highlight.seat?.node.depth).toBe(1);
    expect(highlight.parentSeats.map((mark) => mark.node.agent.subagentId)).toEqual(["lead"]);
    expect(highlight.exploredIds.has("seat:root-a/lead")).toBe(true);
    expect(buildSeatChainPath(highlight)).toContain(
      `L ${highlight.parentSeats[0]!.point.x} ${highlight.parentSeats[0]!.point.y}`,
    );
  });

  it("draws no route, cutaway or filament when ownership is unresolved", () => {
    const base = makeScene(["p1"], [runningThread("t1", "p1")], [activeSeat("s1", "t1")]);
    const orphaned: OrbitScene = { ...base, threads: [] };
    const seatId = base.seats[0]!.id;
    const highlight = resolveOrbitHighlight(orphaned, seatId, new Set([seatId]));

    expect(highlight.resolved).toBe(false);
    expect(highlight.cutaway).toBeNull();
    expect(highlight.filamentPoints).toEqual([]);
    expect(buildSeatChainPath(highlight)).toBeNull();
  });

  it("brings a selected project's threads and a selected thread's seats forward while never inventing pane numbers", () => {
    const scene = makeScene(
      ["p1", "p2"],
      [runningThread("t1", "p1"), runningThread("t2", "p1"), runningThread("t3", "p2")],
      [activeSeat("s1", "t1"), activeSeat("s2", "t1"), activeSeat("s3", "t3")],
    );

    const projectHighlight = resolveOrbitHighlight(
      scene,
      "project:p1",
      traceIds(scene, "project:p1"),
      { paneSlots: paneSlotsFromOrder([null]) },
    );
    expect(projectHighlight.paneSlot).toBeNull();
    expect(projectHighlight.exploredIds.has("thread:t1")).toBe(true);
    expect(projectHighlight.exploredIds.has("thread:t2")).toBe(true);
    expect(projectHighlight.exploredIds.has("thread:t3")).toBe(false);

    const threadHighlight = resolveOrbitHighlight(
      scene,
      "thread:t1",
      traceIds(scene, "thread:t1"),
      { paneSlots: paneSlotsFromOrder(["t3", "t1"]) },
    );
    expect(threadHighlight.paneSlot).toBe(2);
    expect(threadHighlight.exploredIds.has("seat:t1/s1")).toBe(true);
    expect(threadHighlight.exploredIds.has("seat:t1/s2")).toBe(true);
    expect(threadHighlight.exploredIds.has("seat:t3/s3")).toBe(false);
  });
});
