import type {
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import {
  selectConstellationSystems,
  type ConstellationSourceState,
} from "../../../state/constellationSelectors.ts";
import { createInitialShellState } from "../../../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../../../state/threadSync.ts";
import {
  T0,
  T0_MS,
  makeClaudeProvider,
  makeProject,
  makeProvider,
  makeTelemetryEntry,
  makeThreadShell,
} from "../../../testUtils/cockpitDataFixtures.ts";
import {
  DENSE_LABEL_THRESHOLD,
  MAX_DENSE_URGENT_LABELS,
  advanceOrbitalOffsets,
  buildConstellationScene,
  computeFitCamera,
  defaultSeatBudget,
  evaluateOrbitalFrame,
  hitTestConstellation,
  hoveredEnvelopeThreadId,
  orbitalRingKey,
  rankUrgentSatellites,
  rebaseOrbitalOffsets,
  resolveMarkAnchor,
  resolveSelectedMarkId,
  shellAngularSpeed,
  shouldShowSatelliteLabel,
} from "./constellationScene.ts";
import {
  commandSightlines,
  computeStarPlatePlacement,
  screenToWorld,
  worldToScreen,
  type StarCamera,
} from "./constellationPainter.ts";

function buildSystems(
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
  seats: ReadonlyArray<WireSubagentTelemetryEntry> = [],
) {
  const source: ConstellationSourceState = {
    shell: {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-a": makeProject({ id: "proj-a", title: "fire-sharker" }),
        "proj-b": makeProject({ id: "proj-b", title: "hobotnica" }),
        "proj-c": makeProject({ id: "proj-c", title: "pharosville" }),
      },
      threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
    },
    activeThread: createInitialActiveThreadState(),
    subagentTelemetryByKey: Object.fromEntries(seats.map((seat) => [seat.key, seat])),
    threadSubagentsByThreadId: {},
    providers: [makeClaudeProvider(), makeProvider()],
  };
  return selectConstellationSystems(source);
}

function seat(
  owningThreadId: string,
  subagentId: string,
  overrides: Partial<Omit<WireSubagentTelemetryEntry, "supersedes">> = {},
): WireSubagentTelemetryEntry {
  return makeTelemetryEntry({
    key: `${owningThreadId}:${subagentId}`,
    owningThreadId,
    subagentId,
    childThreadId: null,
    ...overrides,
  });
}

describe("constellationScene", () => {
  it("places a centered apex, balanced project band, nested launch groups and unattached roots in order", () => {
    const threads = [
      makeThreadShell("head", { projectId: "proj-c", chiefOfStaffScope: "global" }),
      makeThreadShell("alpha", {
        projectId: "proj-a",
        chiefOfStaffScope: "project",
        launchedByThreadId: "head",
      }),
      makeThreadShell("beta", { projectId: "proj-b", chiefOfStaffScope: "project" }),
      makeThreadShell("a1", { projectId: "proj-a", launchedByThreadId: "alpha" }),
      makeThreadShell("a2", { projectId: "proj-a", launchedByThreadId: "alpha" }),
      makeThreadShell("a3", { projectId: "proj-a", launchedByThreadId: "a1" }),
      makeThreadShell("solo", { projectId: "proj-b", launchedByThreadId: "missing" }),
      makeThreadShell("solo-child", { projectId: "proj-c", launchedByThreadId: "solo" }),
    ];
    const options = { width: 1440, height: 900 };
    const scene = buildConstellationScene(buildSystems(threads), options);
    const mark = (id: string) => scene.systems.find((sys) => sys.threadId === id)!;
    const point = (id: string) => mark(id).center;
    expect(mark("alpha")).toMatchObject({
      chiefOfStaffScope: "project",
      launchedByThreadId: "head",
      launchedThreadIds: ["a1", "a2"],
    });
    expect(point("head").x).toBe(720);
    expect(scene.focusOrder.slice(0, 3).map((item) => item.threadId)).toEqual([
      "head",
      "alpha",
      "beta",
    ]);
    expect(scene.focusOrder[0]!.label).toContain("Global Chief of Staff");
    expect(point("head").y).toBeLessThan(point("alpha").y);
    expect(point("alpha").y).toBe(point("beta").y);
    expect((point("alpha").x + point("beta").x) / 2).toBeCloseTo(720);
    expect(point("a1").y).toBeGreaterThan(point("alpha").y);
    expect(point("a1").y).toBe(point("a2").y);
    expect((point("a1").x + point("a2").x) / 2).toBeCloseTo(point("alpha").x, 1);
    expect(point("a3").x).toBe(point("a1").x);
    expect(point("a3").y).toBeGreaterThan(point("a1").y);
    expect(point("solo").y).toBeGreaterThan(point("a3").y);
    expect(point("solo-child").y).toBeGreaterThan(point("solo").y);
    expect(
      scene.commandLinks.map((link) => [link.kind, link.fromThreadId, link.toThreadId]),
    ).toEqual(
      expect.arrayContaining([
        ["launched", "head", "alpha"],
        ["tier", "head", "beta"],
        ["launched", "alpha", "a1"],
        ["launched", "alpha", "a2"],
        ["launched", "a1", "a3"],
        ["launched", "solo", "solo-child"],
      ]),
    );
    expect(scene.commandLinks).toHaveLength(6);
    for (const link of scene.commandLinks) {
      expect(link.from).toBe(point(link.fromThreadId));
      expect(link.to).toBe(point(link.toThreadId));
      expect(
        scene.repoLinks.some(
          (repo) =>
            [repo.fromThreadId, repo.toThreadId].includes(link.fromThreadId) &&
            [repo.fromThreadId, repo.toThreadId].includes(link.toThreadId),
        ),
      ).toBe(false);
    }
    expect(scene.repoLinks.some((repo) => repo.projectId === "proj-b")).toBe(true);
    const same = buildConstellationScene(buildSystems(threads.toReversed()), options);
    expect(same.commandLinks).toBe(scene.commandLinks);
    expect(same.systems.map((sys) => sys.center)).toEqual(scene.systems.map((sys) => sys.center));
  });

  it("reserves room for sibling clusters under adjacent project chiefs", () => {
    const branches = ["a", "b"].flatMap((id) => [
      makeThreadShell(id, { projectId: id, chiefOfStaffScope: "project" }),
      makeThreadShell(id + "1", { projectId: id, launchedByThreadId: id }),
      makeThreadShell(id + "2", { projectId: id, launchedByThreadId: id }),
    ]);
    const scene = buildConstellationScene(buildSystems(branches), { width: 1280, height: 720 });
    for (const chief of scene.systems.filter((sys) => sys.chiefOfStaffScope === "project")) {
      const [first, second] = scene.systems.filter(
        (sys) => sys.launchedByThreadId === chief.threadId,
      );
      expect((first!.center.x + second!.center.x) / 2).toBeCloseTo(chief.center.x, 1);
      expect(first!.center.y).toBeGreaterThan(chief.center.y);
    }
  });

  it("invalidates placement for changed roles and launchers, restoring the ordinary preset when roles clear", () => {
    const options = { width: 1280, height: 760 };
    const a = makeThreadShell("a", { projectId: "proj-a" });
    const b = makeThreadShell("b", { projectId: "proj-a" });
    const c = makeThreadShell("c", { projectId: "proj-a" });
    const build = (...threads: WireOrchestrationV2ThreadShell[]) =>
      buildConstellationScene(buildSystems(threads), options);
    const plain = build(a, b, c);
    const project = { ...b, chiefOfStaffScope: "project" as const };
    const apex = { ...a, chiefOfStaffScope: "global" as const };
    const tier = build(apex, project, c);
    expect(tier.commandLinks).toMatchObject([{ kind: "tier", fromThreadId: "a", toThreadId: "b" }]);
    const explicit = build(apex, { ...project, launchedByThreadId: "a" }, c);
    expect(explicit.commandLinks).toMatchObject([
      { kind: "launched", fromThreadId: "a", toThreadId: "b" },
    ]);
    const otherLauncher = build(apex, { ...project, launchedByThreadId: "c" }, c);
    expect(otherLauncher.commandLinks).toMatchObject([
      { kind: "launched", fromThreadId: "c", toThreadId: "b" },
      { kind: "tier", fromThreadId: "a", toThreadId: "b" },
    ]);
    expect(otherLauncher.commandLinks[0]!.id).not.toBe(explicit.commandLinks[0]!.id);
    const projectOnly = build(a, project, { ...c, launchedByThreadId: "b" });
    expect(projectOnly.commandLinks).toHaveLength(1);
    const [unattached, chief, launched] = projectOnly.systems;
    expect(chief!.center.y).toBeLessThan(launched!.center.y);
    expect(launched!.center.y).toBeLessThan(unattached!.center.y);
    const ordinary = build(a, b, { ...c, launchedByThreadId: "b" });
    expect(ordinary.commandLinks).toMatchObject([
      { kind: "launched", fromThreadId: "b", toThreadId: "c" },
    ]);
    expect(ordinary.systems.map((sys) => sys.center)).toEqual(
      plain.systems.map((sys) => sys.center),
    );
    expect(build(a, b, c).commandLinks).toHaveLength(0);
  });

  it("upgrades launches and tiers in place and groups standalone watches without stale cached details", () => {
    const head = makeThreadShell("head", { projectId: "proj-a", chiefOfStaffScope: "global" });
    const threads = [
      makeThreadShell("project", { projectId: "proj-b", chiefOfStaffScope: "project" }),
      makeThreadShell("child", { projectId: "proj-c", launchedByThreadId: "head" }),
      makeThreadShell("peer", { projectId: "proj-a" }),
      makeThreadShell("other", { projectId: "proj-b" }),
    ];
    const build = (activeThreadWatches: NonNullable<typeof head.activeThreadWatches> = []) =>
      buildConstellationScene(buildSystems([{ ...head, activeThreadWatches }, ...threads]), {
        width: 1440,
        height: 900,
      });
    const quiet = build();
    expect(quiet.commandLinks).toMatchObject([
      { kind: "launched", activeWatch: false, watchCount: 0, wakeGroups: [] },
      { kind: "tier", activeWatch: false },
    ]);
    expect(quiet.repoLinks.some((link) => link.projectId === "proj-a")).toBe(true);
    const watches = [
      { watchId: "1", targetThreadId: "project" },
      { watchId: "2", targetThreadId: "child", wakeGroup: "review" },
      { watchId: "3", targetThreadId: "child", wakeGroup: "build" },
      { watchId: "4", targetThreadId: "peer", wakeGroup: "batch" },
      { watchId: "5", targetThreadId: "absent" },
      { watchId: "6", targetThreadId: "head" },
    ];
    const active = build(watches);
    expect(active.commandLinks).toMatchObject([
      {
        id: quiet.commandLinks[0]!.id,
        kind: "launched",
        activeWatch: true,
        toThreadId: "child",
        watchCount: 2,
        wakeGroups: ["build", "review"],
      },
      {
        id: quiet.commandLinks[1]!.id,
        kind: "tier",
        activeWatch: true,
        toThreadId: "project",
        watchCount: 1,
        wakeGroups: [],
      },
      {
        kind: "watch",
        activeWatch: true,
        fromThreadId: "head",
        toThreadId: "peer",
        watchCount: 1,
        wakeGroups: ["batch"],
      },
    ]);
    expect(active.repoLinks.some((link) => link.projectId === "proj-a")).toBe(false);
    const mark = (id: string) => active.systems.find((sys) => sys.threadId === id)!;
    expect(mark("head").activeWatches).toEqual(watches);
    expect(mark("peer").watchedByThreadIds).toEqual(["head"]);
    expect(mark("peer").center.y).toBe(mark("child").center.y);
    expect(mark("peer").center.y).toBeLessThan(mark("other").center.y);
    expect(build(watches.toReversed()).commandLinks).toBe(active.commandLinks);
    const changed = build(
      watches.map((w) => (w.watchId === "2" ? { ...w, wakeGroup: "test" } : w)),
    );
    expect(changed.commandLinks[0]!.wakeGroups).toEqual(["build", "test"]);
    expect(build(watches.filter((w) => w.watchId !== "3")).commandLinks[0]!.watchCount).toBe(1);
    const cleared = build();
    expect(cleared.commandLinks).toEqual(quiet.commandLinks);
    expect(cleared.repoLinks).toEqual(quiet.repoLinks);
  });

  it("bounds bends for 99 Global launches and reuses routes across pan and proportional zoom", () => {
    const systems = buildSystems([
      makeThreadShell("head", { chiefOfStaffScope: "global" }),
      ...Array.from({ length: 99 }, (_, i) =>
        makeThreadShell(`child-${i}`, { projectId: `p-${i}`, launchedByThreadId: "head" }),
      ),
    ]);
    const scene = buildConstellationScene(systems, { width: 1280, height: 760 });
    function route(camera: StarCamera, cached: boolean) {
      const plates = scene.systems.map((sys) => {
        const p = computeStarPlatePlacement(sys, camera, scene.width, scene.height);
        return { x: p.x, y: p.y, w: p.width, h: 132 * p.scale };
      });
      const stats = { obstacleChecks: 0 };
      const routes = commandSightlines(scene, camera, plates, stats);
      if (cached) {
        expect(stats.obstacleChecks).toBe(0);
      } else {
        // All bows and detours together should cost less than two full scans per link.
        expect(stats.obstacleChecks).toBeGreaterThan(0);
        expect(stats.obstacleChecks).toBeLessThan(
          scene.commandLinks.length * scene.systems.length * 4,
        );
      }
      expect(routes).toHaveLength(99);
      expect(routes.map(({ link }) => link)).toEqual(scene.commandLinks);
      expect(routes.every(({ arcs, arrow }) => arcs.length <= 7 && arrow !== null)).toBe(true);
      return routes;
    }
    const fit = route({ zoom: 0.42, panX: 0, panY: 0 }, false);
    const zoomed = { zoom: 0.85, panX: 80, panY: -225 };
    // The field initially paints estimates before the DOM measures the taller cards.
    expect(commandSightlines(scene, zoomed)).not.toBe(fit);
    expect(route(zoomed, true)).toBe(fit);
    const larger = route({ zoom: 1.2, panX: 0, panY: 0 }, false);
    expect(larger).not.toBe(fit);
    expect(route({ zoom: 1.2, panX: -900, panY: 1200 }, true)).toBe(larger);
  });

  it("keeps clipped launch and watch arrows when a measured card blocks every exit", () => {
    const systems = buildSystems([
      makeThreadShell("head", {
        chiefOfStaffScope: "global",
        activeThreadWatches: [{ watchId: "1", targetThreadId: "peer" }],
      }),
      makeThreadShell("peer"),
      makeThreadShell("child", { launchedByThreadId: "head" }),
    ]);
    const scene = buildConstellationScene(systems, { width: 1280, height: 760 });
    const routes = commandSightlines(scene, { zoom: 1, panX: 0, panY: 0 }, [
      { x: -2000, y: -2000, w: 5000, h: 5000 },
    ]);
    expect(routes.map(({ link }) => link.kind)).toEqual(["launched", "watch"]);
    for (const { link, arrow, pointAt } of routes) {
      const target = scene.systems.find((sys) => sys.threadId === link.toThreadId)!;
      expect(arrow?.[1]).toEqual(pointAt(1));
      const tip = arrow![1];
      expect(Math.hypot(tip.x - link.to.x, tip.y - link.to.y)).toBeGreaterThan(target.coreRadius);
    }
  });

  it("preserves both watch directions and explicit provenance between ordinary roots", () => {
    const a = makeThreadShell("a", {
      activeThreadWatches: [{ watchId: "1", targetThreadId: "b" }],
    });
    const b = makeThreadShell("b", {
      launchedByThreadId: "a",
      activeThreadWatches: [{ watchId: "2", targetThreadId: "a" }],
    });
    const scene = buildConstellationScene(buildSystems([b, a]), { width: 1280, height: 760 });
    expect(scene.commandLinks).toMatchObject([
      { kind: "launched", fromThreadId: "a", toThreadId: "b", activeWatch: true },
      { kind: "watch", fromThreadId: "b", toThreadId: "a", activeWatch: true },
    ]);
    expect(scene.repoLinks).toHaveLength(0);
    const routes = commandSightlines(scene, computeFitCamera(scene, 1280, 760));
    expect(routes).toHaveLength(2);
    expect(routes[0]!.pointAt(0.5)).not.toEqual(routes[1]!.pointAt(0.5));
  });

  it("keeps only the launch vector when a project chief's launch becomes global chief", () => {
    for (const [global, project] of [
      ["a", "b"],
      ["b", "a"],
    ] as const) {
      const scene = buildConstellationScene(
        buildSystems([
          makeThreadShell(global, {
            projectId: "proj-a",
            chiefOfStaffScope: "global",
            launchedByThreadId: project,
          }),
          makeThreadShell(project, { projectId: "proj-a", chiefOfStaffScope: "project" }),
        ]),
        { width: 1280, height: 760 },
      );
      expect(scene.commandLinks).toMatchObject([
        { kind: "launched", fromThreadId: project, toThreadId: global },
      ]);
      expect(scene.repoLinks).toHaveLength(0);
    }
  });

  it("builds orchestrator star-systems with same-repo MST sightlines and no project hub nodes", () => {
    const t1 = makeThreadShell("t1", {
      projectId: "proj-a",
      title: "Refactor auth",
      status: "running",
      createdAt: "2026-11-27T10:00:00.000Z",
    });
    const t2 = makeThreadShell("t2", {
      projectId: "proj-b",
      title: "Constellation redesign",
      status: "running",
      createdAt: "2026-11-27T10:01:00.000Z",
    });
    const t3 = makeThreadShell("t3", {
      projectId: "proj-b",
      title: "Fix SQLite WAL lock",
      status: "running",
      createdAt: "2026-11-27T10:02:00.000Z",
    });
    const t4 = makeThreadShell("t4", {
      projectId: "proj-c",
      title: "Audit benchmarks",
      status: "running",
      createdAt: "2026-11-27T10:03:00.000Z",
    });

    const systems = buildSystems(
      [t1, t2, t3, t4],
      [
        seat("t1", "sub-1", {
          title: "auth-impl",
          phase: "tool_running",
          workingSet: [{ path: "src/auth.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
        seat("t1", "sub-2", {
          title: "test-suite",
          phase: "thinking",
          providerDriver: "codex",
          providerInstanceId: "codex",
          workingSet: [{ path: "src/auth.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
        seat("t2", "sub-3", {
          title: "security-audit",
          phase: "awaiting_approval",
          pendingActions: [
            {
              kind: "approval",
              requestId: "req-1",
              targetThreadId: "t2",
              summary: "Approve migration",
              audience: "operator",
              awaitingSinceMs: T0_MS,
            },
          ],
        }),
      ],
    );

    const scene = buildConstellationScene(systems, { width: 1440, height: 820 });
    expect(scene.systems).toHaveLength(4);
    expect(scene.hasMovingSatellites).toBe(true);
    expect(scene.severity).toBe("attention");

    // Only proj-b (hobotnica) has 2 threads, so there is exactly 1 same-repo MST sightline.
    expect(scene.repoLinks).toHaveLength(1);
    expect(scene.repoLinks[0]!.projectTitle).toBe("hobotnica");

    // Solo system t4 has 0 orbital shells but keeps an intentional corona.
    const solo = scene.systems.find((mark) => mark.threadId === "t4")!;
    expect(solo.shellRadii).toEqual([]);
    expect(solo.coronaRadius).toBeGreaterThan(solo.coreRadius);

    // System t1 has 2 orbiting satellites and 1 shared-edit collision chord.
    const authSystem = scene.systems.find((mark) => mark.threadId === "t1")!;
    expect(authSystem.satellites).toHaveLength(2);
    expect(authSystem.satellites.every((item) => item.angularSpeedRadPerSec > 0)).toBe(true);
    expect(authSystem.collisions).toHaveLength(1);

    // System t2's awaiting_approval seat is halted (speed = 0, wake = 0).
    const redesign = scene.systems.find((mark) => mark.threadId === "t2")!;
    expect(redesign.satellites[0]!.state).toBe("needs_you");
    expect(redesign.satellites[0]!.angularSpeedRadPerSec).toBe(0);
    expect(redesign.satellites[0]!.wakeSpanRad).toBe(0);
  });

  it("keeps star centers stable across status transitions and eliminates overlaps for dense fleets", () => {
    const threads = Array.from({ length: 9 }, (_, i) =>
      makeThreadShell(`t-${i}`, {
        projectId: i % 3 === 0 ? "proj-a" : i % 3 === 1 ? "proj-b" : "proj-c",
        title: `Orchestrator ${i}`,
        status: "running",
        createdAt: `2026-11-27T10:0${i}:00.000Z`,
      }),
    );

    const first = buildConstellationScene(buildSystems(threads), { width: 1280, height: 720 });
    // Flip t-4 to failed and t-2 to needs-you; layout positions must not jump.
    const mutated = threads.map((thread) =>
      thread.id === "t-4"
        ? { ...thread, status: "failed" as const }
        : thread.id === "t-2"
          ? { ...thread, pendingOperatorActionCount: 1 }
          : thread,
    );
    const second = buildConstellationScene(buildSystems(mutated), { width: 1280, height: 720 });

    const pos = (scene: typeof first) =>
      new Map(scene.systems.map((mark) => [mark.threadId, mark.center]));
    expect(pos(second)).toEqual(pos(first));

    // Check pairwise non-overlap across all 9 stars.
    for (let i = 0; i < first.systems.length; i += 1) {
      for (let j = i + 1; j < first.systems.length; j += 1) {
        const a = first.systems[i]!;
        const b = first.systems[j]!;
        const dist = Math.hypot(a.center.x - b.center.x, a.center.y - b.center.y);
        expect(dist).toBeGreaterThanOrEqual(a.envelopeRadius + b.envelopeRadius - 2);
      }
    }

    // 3 projects × 3 threads each → 2 MST links per project = 6 links total.
    expect(first.repoLinks).toHaveLength(6);
  });

  it("splits 6+ seats across concentric shells, emits +N overflow, and attaches nested sub-moons", () => {
    const root = makeThreadShell("root", { projectId: "proj-a", status: "running" });
    const delegateChild = makeThreadShell("child-delegate", {
      projectId: "proj-a",
      status: "running",
      lineage: {
        parentThreadId: "root",
        relationshipToParent: "subagent",
        rootThreadId: "root",
      },
    });
    const seats = [
      seat("root", "lead", {
        title: "Lead",
        phase: "tool_running",
        childThreadId: "child-delegate",
      }),
      ...Array.from({ length: 7 }, (_, i) =>
        seat("root", `w-${i}`, {
          title: `Worker ${i}`,
          phase: i === 6 ? "awaiting_approval" : "tool_running",
          pendingActions:
            i === 6
              ? [
                  {
                    kind: "approval",
                    requestId: "req-w6",
                    targetThreadId: "root",
                    summary: "Approve write",
                    audience: "operator",
                    awaitingSinceMs: T0_MS,
                  },
                ]
              : [],
        }),
      ),
      seat("child-delegate", "nested-1", {
        title: "Sub-researcher",
        phase: "tool_running",
        parentThreadId: "child-delegate",
      }),
    ];

    const systems = buildSystems([root, delegateChild], seats);
    // Budget 7 keeps lead + nested moon + attention + 4 workers, overflowing the remaining 2.
    const scene = buildConstellationScene(systems, {
      width: 1440,
      height: 820,
      seatBudgetPerSystem: 7,
    });
    const mark = scene.systems[0]!;
    // 5 moving workers fill the inner moving shell + 1 separate halted lane for the approval beacon.
    expect(mark.shellRadii).toHaveLength(2);
    expect(mark.overflow).not.toBeNull();
    expect(mark.overflow!.count).toBe(2);
    const moon = mark.satellites.find((item) => item.node.agent.subagentId === "nested-1");
    expect(moon?.parentSeatId).toBe("seat:root/lead");
    expect(moon?.shellIndex).toBe(-1);

    const frame = evaluateOrbitalFrame(scene, new Map());
    const parentPos = frame.satelliteById.get("seat:root/lead")!.point;
    const moonPos = frame.satelliteById.get(moon!.id)!.point;
    expect(Math.hypot(moonPos.x - parentPos.x, moonPos.y - parentPos.y)).toBeCloseTo(
      moon!.orbitRadius,
      1,
    );
  });

  it("advances active orbits continuously, respects per-system hover braking, and hit-tests cleanly", () => {
    const t1 = makeThreadShell("t1", { projectId: "proj-a", status: "running", createdAt: T0 });
    const t2 = makeThreadShell("t2", {
      projectId: "proj-b",
      status: "running",
      createdAt: "2026-11-27T10:01:00.000Z",
    });
    const systems = buildSystems(
      [t1, t2],
      [seat("t1", "a", { phase: "tool_running" }), seat("t2", "b", { phase: "tool_running" })],
    );
    const scene = buildConstellationScene(systems, { width: 1200, height: 760 });
    const satA = scene.systems.find((s) => s.threadId === "t1")!.satellites[0]!;
    const satB = scene.systems.find((s) => s.threadId === "t2")!.satellites[0]!;

    // Step 1: neither braked → both shells advance counterclockwise (negative delta).
    const keyA = orbitalRingKey(satA);
    const keyB = orbitalRingKey(satB);
    const offsets1 = advanceOrbitalOffsets(scene, new Map(), new Map(), 0.1);
    expect(offsets1.get(keyA)!).toBeLessThan(0);
    expect(offsets1.get(keyB)!).toBeLessThan(0);

    // Step 2: fully brake t1 → satA's shell holds its exact angle without snapping back, satB keeps moving.
    const offsets2 = advanceOrbitalOffsets(scene, offsets1, new Map([["t1", 1]]), 0.1);
    expect(offsets2.get(keyA)).toBe(offsets1.get(keyA));
    expect(offsets2.get(keyB)!).toBeLessThan(offsets1.get(keyB)!);

    // Hit-test live satellite, star core, and hover envelope.
    const frame = evaluateOrbitalFrame(scene, offsets2);
    const liveA = frame.satelliteById.get(satA.id)!;
    expect(hitTestConstellation(scene, frame, liveA.point)?.kind).toBe("seat");
    const sys1 = scene.systems.find((s) => s.threadId === "t1")!;
    expect(hitTestConstellation(scene, frame, sys1.center)?.kind).toBe("thread");
    expect(hoveredEnvelopeThreadId(scene, liveA.point)).toBe("t1");
    expect(resolveMarkAnchor(scene, frame, satA.id, 1)?.point).toEqual(liveA.point);
  });

  it("fits 30 same-project solo roots and 16 multi-seat systems on-screen without overlap and guarantees every core hits itself", () => {
    const soloThreads = Array.from({ length: 30 }, (_, i) =>
      makeThreadShell(`solo-${String(i).padStart(2, "0")}`, {
        projectId: "proj-a",
        title: `Solo ${i}`,
        status: "running",
        createdAt: `2026-11-27T10:${String(i).padStart(2, "0")}:00.000Z`,
      }),
    );
    const soloScene = buildConstellationScene(buildSystems(soloThreads), {
      width: 1280,
      height: 720,
    });
    expect(soloScene.systems).toHaveLength(30);
    // Single-project MST for 30 systems has exactly 29 edges and connects all 30 nodes.
    expect(soloScene.repoLinks).toHaveLength(29);
    const adj = new Map<string, string[]>();
    for (const link of soloScene.repoLinks) {
      adj.set(link.fromThreadId, [...(adj.get(link.fromThreadId) ?? []), link.toThreadId]);
      adj.set(link.toThreadId, [...(adj.get(link.toThreadId) ?? []), link.fromThreadId]);
    }
    const visited = new Set<string>();
    const stack = [soloScene.systems[0]!.threadId];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of adj.get(cur) ?? []) stack.push(next);
    }
    expect(visited.size).toBe(30);
    // Selection-only rebuild reuses memoized placement & repo links verbatim.
    const selectedAgain = buildConstellationScene(buildSystems(soloThreads), {
      width: 1280,
      height: 720,
      selection: { kind: "thread", threadId: "solo-00" },
    });
    expect(selectedAgain.repoLinks).toBe(soloScene.repoLinks);
    const soloFit = computeFitCamera(soloScene, 1280, 720);
    const soloFrame = evaluateOrbitalFrame(soloScene, new Map());
    for (let i = 0; i < soloScene.systems.length; i += 1) {
      const a = soloScene.systems[i]!;
      const screenPos = worldToScreen(a.center, soloFit);
      expect(screenPos.x).toBeGreaterThanOrEqual(0);
      expect(screenPos.x).toBeLessThanOrEqual(1280);
      expect(screenPos.y).toBeGreaterThanOrEqual(0);
      expect(screenPos.y).toBeLessThanOrEqual(720);
      for (const zoom of [0.55, 1, 2.2]) {
        const hit = hitTestConstellation(soloScene, soloFrame, a.center, zoom);
        expect(hit).toMatchObject({ kind: "thread", mark: { threadId: a.threadId } });
      }
      for (let j = i + 1; j < soloScene.systems.length; j += 1) {
        const b = soloScene.systems[j]!;
        expect(Math.hypot(a.center.x - b.center.x, a.center.y - b.center.y)).toBeGreaterThanOrEqual(
          a.envelopeRadius + b.envelopeRadius - 1,
        );
      }
    }

    const denseThreads = Array.from({ length: 16 }, (_, i) =>
      makeThreadShell(`dense-${String(i).padStart(2, "0")}`, {
        projectId: i % 2 === 0 ? "proj-a" : "proj-b",
        title: `System ${i}`,
        status: "running",
        createdAt: `2026-11-27T11:${String(i).padStart(2, "0")}:00.000Z`,
      }),
    );
    const denseSeats = denseThreads.flatMap((thread) =>
      Array.from({ length: 6 }, (_, s) =>
        seat(thread.id, `w-${s}`, { title: `Worker ${s}`, phase: "tool_running" }),
      ),
    );
    const denseScene = buildConstellationScene(buildSystems(denseThreads, denseSeats), {
      width: 1280,
      height: 720,
    });
    const denseFit = computeFitCamera(denseScene, 1280, 720);
    const denseFrame = evaluateOrbitalFrame(denseScene, new Map());
    for (let i = 0; i < denseScene.systems.length; i += 1) {
      const a = denseScene.systems[i]!;
      const screenPos = worldToScreen(a.center, denseFit);
      expect(screenPos.x).toBeGreaterThanOrEqual(0);
      expect(screenPos.x).toBeLessThanOrEqual(1280);
      expect(screenPos.y).toBeGreaterThanOrEqual(0);
      expect(screenPos.y).toBeLessThanOrEqual(720);
      const hit = hitTestConstellation(denseScene, denseFrame, a.center, denseFit.zoom);
      expect(hit).toMatchObject({ kind: "thread", mark: { threadId: a.threadId } });
      for (let j = i + 1; j < denseScene.systems.length; j += 1) {
        const b = denseScene.systems[j]!;
        expect(Math.hypot(a.center.x - b.center.x, a.center.y - b.center.y)).toBeGreaterThanOrEqual(
          a.envelopeRadius + b.envelopeRadius - 1,
        );
      }
    }
  });

  it("chains depth-2 nested sub-moons in parent-first order even with reversed IDs and overflow", () => {
    const root = makeThreadShell("root", { projectId: "proj-a", status: "running" });
    const level1 = makeThreadShell("child-l1", {
      projectId: "proj-a",
      status: "running",
      lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" },
    });
    const level2 = makeThreadShell("child-l2", {
      projectId: "proj-a",
      status: "running",
      lineage: {
        parentThreadId: "child-l1",
        relationshipToParent: "subagent",
        rootThreadId: "root",
      },
    });
    // Deliberately reverse lexicographic order so leaf sorts before mid and root lead.
    const seats = [
      seat("child-l2", "a-leaf", {
        title: "Leaf researcher",
        phase: "tool_running",
        parentThreadId: "child-l2",
      }),
      seat("child-l1", "m-mid", {
        title: "Mid coordinator",
        phase: "tool_running",
        childThreadId: "child-l2",
        parentThreadId: "child-l1",
      }),
      seat("root", "z-lead", {
        title: "Top delegate",
        phase: "tool_running",
        childThreadId: "child-l1",
      }),
      ...Array.from({ length: 8 }, (_, i) =>
        seat("root", `b-worker-${i}`, { title: `Worker ${i}`, phase: "tool_running" }),
      ),
    ];

    const systems = buildSystems([root, level1, level2], seats);
    // Selecting the depth-2 leaf under tight budget promotes its parent (m-mid) and grandparent (z-lead).
    const scene = buildConstellationScene(systems, {
      width: 1280,
      height: 720,
      seatBudgetPerSystem: 6,
      selection: { kind: "seat", threadId: "root", taskId: "root/a-leaf" },
    });
    const sys = scene.systems[0]!;
    const lead = sys.satellites.find((s) => s.node.agent.subagentId === "z-lead")!;
    const mid = sys.satellites.find((s) => s.node.agent.subagentId === "m-mid")!;
    const leaf = sys.satellites.find((s) => s.node.agent.subagentId === "a-leaf")!;
    expect(lead).toBeDefined();
    expect(mid.parentSeatId).toBe(lead.id);
    expect(leaf.parentSeatId).toBe(mid.id);

    const frame = evaluateOrbitalFrame(scene, new Map());
    const midPt = frame.satelliteById.get(mid.id)!.point;
    const leafPt = frame.satelliteById.get(leaf.id)!.point;
    expect(Math.hypot(leafPt.x - midPt.x, leafPt.y - midPt.y)).toBeCloseTo(leaf.orbitRadius, 1);

    // Even WITHOUT selection, an urgent depth-2 leaf pulls its ancestor chain into budget cleanly.
    const urgentSeats = seats.map((entry) =>
      entry.subagentId === "a-leaf"
        ? {
            ...entry,
            phase: "awaiting_approval" as const,
            pendingActions: [
              {
                kind: "approval" as const,
                requestId: "req-leaf",
                targetThreadId: "root",
                summary: "Approve",
                audience: "operator" as const,
                awaitingSinceMs: T0_MS,
              },
            ],
          }
        : entry,
    );
    const urgentScene = buildConstellationScene(buildSystems([root, level1, level2], urgentSeats), {
      width: 1280,
      height: 720,
      seatBudgetPerSystem: 6,
    });
    const urgentSys = urgentScene.systems[0]!;
    expect(urgentSys.satellites.some((s) => s.node.agent.subagentId === "z-lead")).toBe(true);
    expect(urgentSys.satellites.some((s) => s.node.agent.subagentId === "m-mid")).toBe(true);
    expect(urgentSys.satellites.some((s) => s.node.agent.subagentId === "a-leaf")).toBe(true);
  });

  it("routes diametrically opposite shared-edit collisions clear of the star core and chains 3 editors", () => {
    const t1 = makeThreadShell("t1", { projectId: "proj-a", title: "Core", status: "running" });
    const oppositeSystems = buildSystems(
      [t1],
      [
        seat("t1", "e1", {
          title: "Editor 1",
          phase: "tool_running",
          workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
        seat("t1", "e2", {
          title: "Editor 2",
          phase: "tool_running",
          workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
      ],
    );
    const oppScene = buildConstellationScene(oppositeSystems, { width: 1280, height: 720 });
    const oppFrame = evaluateOrbitalFrame(oppScene, new Map());
    const oppSys = oppScene.systems[0]!;
    const oppChord = oppFrame.systems[0]!.collisions[0]!;
    expect(oppChord.segments).toHaveLength(1);
    expect(
      Math.hypot(oppChord.mid.x - oppSys.center.x, oppChord.mid.y - oppSys.center.y),
    ).toBeGreaterThan(oppSys.coreRadius + 14);
    for (const zoom of [0.55, 1, 2.2]) {
      expect(hitTestConstellation(oppScene, oppFrame, oppSys.center, zoom)?.kind).toBe("thread");
      expect(hitTestConstellation(oppScene, oppFrame, oppChord.mid, zoom)?.kind).toBe("path");
    }

    const trioSystems = buildSystems(
      [t1],
      [
        seat("t1", "e1", {
          title: "Editor 1",
          phase: "tool_running",
          workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
        seat("t1", "e2", {
          title: "Editor 2",
          phase: "tool_running",
          workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
        seat("t1", "e3", {
          title: "Editor 3",
          phase: "tool_running",
          workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
      ],
    );
    const trioScene = buildConstellationScene(trioSystems, { width: 1280, height: 720 });
    const trioFrame = evaluateOrbitalFrame(trioScene, new Map());
    expect(trioFrame.systems[0]!.collisions[0]!.segments).toHaveLength(2);
  });

  it("separates moving and halted lanes across a full orbit, keeps +N off-track with top hit priority, and formats screen-reader labels", () => {
    const t1 = makeThreadShell("t1", {
      projectId: "proj-a",
      title: "Refactor auth",
      status: "running",
    });
    const seats = [
      ...Array.from({ length: 12 }, (_, i) =>
        seat("t1", `w-${i}`, { title: `Worker ${i}`, phase: "tool_running" }),
      ),
      seat("t1", "gate", {
        title: "Approval gate",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "approval",
            requestId: "req-1",
            targetThreadId: "t1",
            summary: "Approve",
            audience: "operator",
            awaitingSinceMs: T0_MS,
          },
        ],
      }),
    ];
    const scene = buildConstellationScene(buildSystems([t1], seats), {
      width: 1280,
      height: 720,
      seatBudgetPerSystem: 12,
    });
    const sys = scene.systems[0]!;
    expect(sys.overflow).not.toBeNull();
    const outerShell = Math.max(...sys.shellRadii);
    expect(
      Math.hypot(sys.overflow!.point.x - sys.center.x, sys.overflow!.point.y - sys.center.y),
    ).toBeGreaterThan(outerShell + 12);

    let offsets: ReadonlyMap<string, number> = new Map();
    let minGap = Number.POSITIVE_INFINITY;
    for (let step = 0; step < 150; step += 1) {
      offsets = advanceOrbitalOffsets(scene, offsets, new Map(), 0.1);
      const frame = evaluateOrbitalFrame(scene, offsets);
      const liveSys = frame.systems[0]!;
      const beacon = liveSys.satellites.find((s) => s.mark.state === "needs_you")!;
      for (const sat of liveSys.satellites) {
        if (sat.mark.id === beacon.mark.id) continue;
        minGap = Math.min(
          minGap,
          Math.hypot(sat.point.x - beacon.point.x, sat.point.y - beacon.point.y),
        );
      }
      // Clicking the +N overflow chip center must always resolve to "seats", never a worker.
      expect(hitTestConstellation(scene, frame, sys.overflow!.point, 1)?.kind).toBe("seats");
    }
    expect(minGap).toBeGreaterThanOrEqual(18);

    // Rich accessible focusOrder labels carry state, subagent count, and overflow wording.
    const threadFocus = scene.focusOrder.find((item) => item.kind === "thread")!;
    expect(threadFocus.label).toContain("Refactor auth");
    expect(threadFocus.label).toContain("13 subagents");
    expect(threadFocus.label).toContain("fire-sharker");
    const beaconFocus = scene.focusOrder.find((item) => item.id === "seat:t1/gate")!;
    expect(beaconFocus.label).toBe("reviewer · Approval gate, Needs you, in Refactor auth");
    const overflowFocus = scene.focusOrder.find((item) => item.kind === "seats")!;
    expect(overflowFocus.label).toBe(`+${sys.overflow!.count} more subagents`);
  });

  it("emits a core-level overflow collision badge when colliding writers exceed the satellite cap", () => {
    const t1 = makeThreadShell("t1", {
      projectId: "proj-a",
      title: "Dense collisions",
      status: "running",
    });
    // 2 failed seats outrank colliding active seats under budget=2, pushing both colliding writers into overflow.
    const seats = [
      seat("t1", "fail-1", {
        title: "Fail 1",
        phase: "failed",
        completedAtMs: T0_MS + 100,
      }),
      seat("t1", "fail-2", {
        title: "Fail 2",
        phase: "failed",
        completedAtMs: T0_MS + 200,
      }),
      seat("t1", "w-1", {
        title: "Hidden Writer 1",
        phase: "tool_running",
        workingSet: [{ path: "src/secret.ts", op: "edit", at: T0_MS, source: "push" }],
      }),
      seat("t1", "w-2", {
        title: "Hidden Writer 2",
        phase: "tool_running",
        workingSet: [{ path: "src/secret.ts", op: "edit", at: T0_MS, source: "push" }],
      }),
    ];

    const scene = buildConstellationScene(buildSystems([t1], seats), {
      width: 1280,
      height: 720,
      seatBudgetPerSystem: 2,
    });
    const sys = scene.systems[0]!;
    expect(sys.collisions).toHaveLength(0);
    expect(sys.overflow).not.toBeNull();
    expect(sys.overflowCollision).not.toBeNull();
    expect(sys.overflowCollision!.id).toBe("overflow-collisions:t1");
    expect(sys.overflowCollision!.collisionCount).toBe(1);
    expect(sys.overflowCollision!.hiddenWriterCount).toBe(2);
    expect(sys.overflowCollision!.primaryPath).toBe("src/secret.ts");

    // Overflow collision badge gets its own distinct interactive focusOrder entry.
    const overflowFocus = scene.focusOrder.find((item) => item.id === "overflow-collisions:t1");
    expect(overflowFocus).toBeDefined();
    expect(overflowFocus!.kind).toBe("overflow-collisions");
    expect(overflowFocus!.selection).toEqual({ kind: "overflow-collisions", threadId: "t1" });
    expect(
      resolveSelectedMarkId(scene, { kind: "path", threadId: "t1", path: "src/secret.ts" }),
    ).toBe("overflow-collisions:t1");

    const frame = evaluateOrbitalFrame(scene, new Map());
    expect(resolveMarkAnchor(scene, frame, "overflow-collisions:t1", 1)?.point).toEqual(
      sys.overflowCollision!.point,
    );
    expect(resolveMarkAnchor(scene, frame, "path:t1:src/secret.ts", 1)?.point).toEqual(
      sys.overflowCollision!.point,
    );

    // Hit-testing badge hits overflow-collision while core center still always resolves to thread at every zoom.
    for (const zoom of [0.55, 1, 2.2]) {
      expect(hitTestConstellation(scene, frame, sys.overflowCollision!.point, zoom)?.kind).toBe(
        "overflow-collision",
      );
      expect(hitTestConstellation(scene, frame, sys.center, zoom)?.kind).toBe("thread");
    }
  });

  it("exposes a distinct overflow collision focus target alongside visible chords and lists every hidden path", () => {
    const t1 = makeThreadShell("t1", {
      projectId: "proj-a",
      title: "Mixed visible and overflow collisions",
      status: "running",
    });
    // Budget=2 keeps w-0 and w-1 visible (forming a visible chord on src/shared.ts) while w-2 and w-3 overflow.
    const seats = [
      seat("t1", "a-vis-1", {
        title: "Visible 1",
        phase: "tool_running",
        workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" }],
      }),
      seat("t1", "b-vis-2", {
        title: "Visible 2",
        phase: "tool_running",
        workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" }],
      }),
      seat("t1", "c-hid-1", {
        title: "Hidden 1",
        phase: "tool_running",
        workingSet: [
          { path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" },
          { path: "src/hidden-a.ts", op: "edit", at: T0_MS, source: "push" },
          { path: "src/hidden-b.ts", op: "edit", at: T0_MS, source: "push" },
        ],
      }),
      seat("t1", "d-hid-2", {
        title: "Hidden 2",
        phase: "tool_running",
        workingSet: [
          { path: "src/hidden-a.ts", op: "edit", at: T0_MS, source: "push" },
          { path: "src/hidden-b.ts", op: "edit", at: T0_MS, source: "push" },
        ],
      }),
    ];

    const scene = buildConstellationScene(buildSystems([t1], seats), {
      width: 1280,
      height: 720,
      seatBudgetPerSystem: 2,
    });
    const sys = scene.systems[0]!;
    expect(sys.collisions.map((c) => c.path)).toEqual(["src/shared.ts"]);
    expect(sys.overflowCollision).not.toBeNull();
    expect(sys.overflowCollision!.id).toBe("overflow-collisions:t1");
    expect(sys.overflowCollision!.collisionCount).toBe(3);
    expect(sys.overflowCollision!.collisions.map((c) => c.path)).toEqual([
      "src/hidden-a.ts",
      "src/hidden-b.ts",
      "src/shared.ts",
    ]);

    // BOTH the visible collision chord AND the core overflow collision badge exist as distinct focusOrder targets.
    expect(scene.focusOrder.some((item) => item.id === "path:t1:src/shared.ts")).toBe(true);
    expect(scene.focusOrder.some((item) => item.id === "overflow-collisions:t1")).toBe(true);
  });

  it("hit-tests shifted collision-pill screen rects accurately instead of only the unshifted midpoint", () => {
    const t1 = makeThreadShell("t1", {
      projectId: "proj-a",
      title: "Shifted pill",
      status: "running",
    });
    const scene = buildConstellationScene(
      buildSystems(
        [t1],
        [
          seat("t1", "e1", {
            title: "Editor 1",
            phase: "tool_running",
            workingSet: [{ path: "src/shifted.ts", op: "edit", at: T0_MS, source: "push" }],
          }),
          seat("t1", "e2", {
            title: "Editor 2",
            phase: "tool_running",
            workingSet: [{ path: "src/shifted.ts", op: "edit", at: T0_MS, source: "push" }],
          }),
        ],
      ),
      { width: 1280, height: 720 },
    );
    const frame = evaluateOrbitalFrame(scene, new Map());
    const chord = frame.systems[0]!.collisions[0]!;
    const camera = { panX: 0, panY: 0, zoom: 1 };
    const midScreen = worldToScreen(chord.mid, camera);
    const shiftedRect = { x: midScreen.x - 50, y: midScreen.y - 49, w: 100, h: 26 };
    const shiftedCenter = {
      x: shiftedRect.x + shiftedRect.w / 2,
      y: shiftedRect.y + shiftedRect.h / 2,
    };

    const hit = hitTestConstellation(scene, frame, screenToWorld(shiftedCenter, camera), 1, {
      screenPoint: shiftedCenter,
      collisionPillRects: [
        {
          mark: chord.mark,
          rect: shiftedRect,
          centerWorld: screenToWorld(shiftedCenter, camera),
        },
      ],
    });
    expect(hit).toMatchObject({ kind: "path", mark: { id: "path:t1:src/shifted.ts" } });
  });

  it("renders a 39-agent and 100-agent swarm across dynamic concentric shells with zero overflow and zero same-ring overlap", () => {
    expect(defaultSeatBudget(1)).toBe(128);
    expect(defaultSeatBudget(2)).toBe(128);
    expect(defaultSeatBudget(4)).toBe(96);
    expect(defaultSeatBudget(8)).toBe(64);
    expect(defaultSeatBudget(9)).toBe(48);

    // Staggered shell angular speeds slow smoothly on outer concentric shells.
    expect(shellAngularSpeed(0, false)).toBeGreaterThan(shellAngularSpeed(1, false));
    expect(shellAngularSpeed(1, false)).toBeGreaterThan(shellAngularSpeed(2, false));
    expect(shellAngularSpeed(2, false)).toBeGreaterThan(shellAngularSpeed(3, false));
    expect(shellAngularSpeed(3, false)).toBeGreaterThan(shellAngularSpeed(4, false));

    const t1 = makeThreadShell("swarm-39", {
      projectId: "proj-a",
      title: "Dyson Swarm",
      status: "running",
    });
    const seats39 = Array.from({ length: 39 }, (_, i) =>
      seat("swarm-39", `agent-${String(i).padStart(2, "0")}`, {
        title: `Agent ${i}`,
        phase: "tool_running",
      }),
    );

    const scene39 = buildConstellationScene(buildSystems([t1], seats39), {
      width: 1440,
      height: 820,
    });
    const sys39 = scene39.systems[0]!;
    expect(sys39.overflow).toBeNull();
    expect(sys39.satellites).toHaveLength(39);
    expect(sys39.shellRadii.length).toBeGreaterThanOrEqual(3);

    const frame39 = evaluateOrbitalFrame(scene39, new Map());
    const byShell = new Map<number, Array<{ x: number; y: number }>>();
    for (const liveSat of frame39.systems[0]!.satellites) {
      const list = byShell.get(liveSat.mark.shellIndex) ?? [];
      list.push(liveSat.point);
      byShell.set(liveSat.mark.shellIndex, list);
    }
    expect(byShell.size).toBe(sys39.shellRadii.length);
    for (const points of byShell.values()) {
      for (let i = 0; i < points.length; i += 1) {
        for (let j = i + 1; j < points.length; j += 1) {
          const dist = Math.hypot(points[i]!.x - points[j]!.x, points[i]!.y - points[j]!.y);
          expect(dist).toBeGreaterThanOrEqual(20);
        }
      }
    }

    // Envelope radius & fit camera frame the entire 39-agent swarm cleanly on-screen.
    const outerRadius = sys39.shellRadii.at(-1)!;
    expect(sys39.envelopeRadius).toBeGreaterThan(outerRadius + 20);
    const fit39 = computeFitCamera(scene39, 1440, 820);
    for (const liveSat of frame39.systems[0]!.satellites) {
      const screen = worldToScreen(liveSat.point, fit39);
      expect(screen.x).toBeGreaterThanOrEqual(0);
      expect(screen.x).toBeLessThanOrEqual(1440);
      expect(screen.y).toBeGreaterThanOrEqual(0);
      expect(screen.y).toBeLessThanOrEqual(820);
    }

    // 100-agent swarm also renders every agent across 4+ rings with zero overflow and zero overlap.
    const seats100 = Array.from({ length: 100 }, (_, i) =>
      seat("swarm-39", `mega-${String(i).padStart(3, "0")}`, {
        title: `Mega ${i}`,
        phase: "tool_running",
      }),
    );
    const scene100 = buildConstellationScene(buildSystems([t1], seats100), {
      width: 1440,
      height: 820,
    });
    const sys100 = scene100.systems[0]!;
    expect(sys100.overflow).toBeNull();
    expect(sys100.satellites).toHaveLength(100);
    expect(sys100.shellRadii.length).toBeGreaterThanOrEqual(4);
  });

  it("suppresses routine ambient labels above DENSE_LABEL_THRESHOLD while revealing interactive and bounded urgent labels", () => {
    expect(DENSE_LABEL_THRESHOLD).toBe(8);
    expect(
      shouldShowSatelliteLabel({
        systemSatelliteCount: 8,
        systemUrgentCount: 0,
        isSelected: false,
        isHovered: false,
        isFocused: false,
        isUrgent: false,
        showAmbientLabels: true,
      }),
    ).toBe(true);
    expect(
      shouldShowSatelliteLabel({
        systemSatelliteCount: 9,
        systemUrgentCount: 0,
        isSelected: false,
        isHovered: false,
        isFocused: false,
        isUrgent: false,
        showAmbientLabels: true,
      }),
    ).toBe(false);
    // Hovered, focused, or selected always reveals immediately in dense systems.
    for (const key of ["isSelected", "isHovered", "isFocused"] as const) {
      expect(
        shouldShowSatelliteLabel({
          systemSatelliteCount: 39,
          systemUrgentCount: 10,
          isSelected: key === "isSelected",
          isHovered: key === "isHovered",
          isFocused: key === "isFocused",
          isUrgent: false,
          showAmbientLabels: false,
        }),
      ).toBe(true);
    }
    // Urgent callouts keep the top MAX_DENSE_URGENT_LABELS (4) even during a failure storm (>4 urgent), never cliffing to zero.
    for (let rank = 0; rank < MAX_DENSE_URGENT_LABELS; rank += 1) {
      expect(
        shouldShowSatelliteLabel({
          systemSatelliteCount: 39,
          systemUrgentCount: 6,
          urgentRank: rank,
          isSelected: false,
          isHovered: false,
          isFocused: false,
          isUrgent: true,
          showAmbientLabels: false,
        }),
      ).toBe(true);
    }
    expect(
      shouldShowSatelliteLabel({
        systemSatelliteCount: 39,
        systemUrgentCount: 6,
        urgentRank: MAX_DENSE_URGENT_LABELS,
        isSelected: false,
        isHovered: false,
        isFocused: false,
        isUrgent: true,
        showAmbientLabels: false,
      }),
    ).toBe(false);
  });

  it("ranks urgent seats failed > needs_you > paused (then recency) and exposes remaining urgent count during a 6-urgent 39-agent storm", () => {
    const t1 = makeThreadShell("storm-39", {
      projectId: "proj-a",
      title: "Failure storm",
      status: "running",
    });
    const seats = [
      // 2 paused (older & newer)
      seat("storm-39", "p-old", {
        title: "Paused old",
        phase: "interrupted",
        workState: "paused",
        pause: {
          reason: "turn_limit",
          sourceRunId: "run-1",
          requiredNativeSessionId: null,
          canContinueInSession: true,
          partialSummary: null,
          remainingContinuations: 1,
        },
        updatedAtMs: T0_MS + 100,
      }),
      seat("storm-39", "p-new", {
        title: "Paused new",
        phase: "interrupted",
        workState: "paused",
        pause: {
          reason: "turn_limit",
          sourceRunId: "run-1",
          requiredNativeSessionId: null,
          canContinueInSession: true,
          partialSummary: null,
          remainingContinuations: 1,
        },
        updatedAtMs: T0_MS + 500,
      }),
      // 2 needs_you (older & newer)
      seat("storm-39", "n-old", {
        title: "Needs old",
        phase: "awaiting_approval",
        updatedAtMs: T0_MS + 200,
      }),
      seat("storm-39", "n-new", {
        title: "Needs new",
        phase: "awaiting_approval",
        updatedAtMs: T0_MS + 600,
      }),
      // 2 failed (older & newer)
      seat("storm-39", "f-old", {
        title: "Failed old",
        phase: "failed",
        updatedAtMs: T0_MS + 300,
        completedAtMs: T0_MS + 300,
      }),
      seat("storm-39", "f-new", {
        title: "Failed new",
        phase: "failed",
        updatedAtMs: T0_MS + 700,
        completedAtMs: T0_MS + 700,
      }),
      // 33 routine workers
      ...Array.from({ length: 33 }, (_, i) =>
        seat("storm-39", `w-${String(i).padStart(2, "0")}`, {
          title: `Worker ${i}`,
          phase: "tool_running",
        }),
      ),
    ];

    const scene = buildConstellationScene(buildSystems([t1], seats), {
      width: 1440,
      height: 820,
    });
    const sys = scene.systems[0]!;
    expect(sys.satellites).toHaveLength(39);
    expect(sys.urgentCount).toBe(6);
    expect(sys.hiddenUrgentLabelCount).toBe(2);

    const ranking = rankUrgentSatellites(sys.satellites);
    expect(ranking.totalUrgent).toBe(6);
    expect(ranking.hiddenUrgentCount).toBe(2);
    expect(ranking.rankById.get("seat:storm-39/f-new")).toBe(0);
    expect(ranking.rankById.get("seat:storm-39/f-old")).toBe(1);
    expect(ranking.rankById.get("seat:storm-39/n-new")).toBe(2);
    expect(ranking.rankById.get("seat:storm-39/n-old")).toBe(3);
    expect(ranking.rankById.get("seat:storm-39/p-new")).toBe(4);
    expect(ranking.rankById.get("seat:storm-39/p-old")).toBe(5);
  });

  it("maintains uniform per-shell angular separation when adding seat 39 after advancing 38 seats by 2.8s", () => {
    const t1 = makeThreadShell("regroup-39", {
      projectId: "proj-a",
      title: "Regroup swarm",
      status: "running",
    });
    const makeSeats = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        seat("regroup-39", `agent-${String(i).padStart(2, "0")}`, {
          title: `Agent ${i}`,
          phase: "tool_running",
        }),
      );

    const scene38 = buildConstellationScene(buildSystems([t1], makeSeats(38)), {
      width: 1440,
      height: 820,
    });
    // Advance 2.8s (28 steps of 0.1s) on the 38-seat swarm.
    let offsets: ReadonlyMap<string, number> = new Map();
    for (let step = 0; step < 28; step += 1) {
      offsets = advanceOrbitalOffsets(scene38, offsets, new Map(), 0.1);
    }

    // Add seat 39, triggering shell regrouping across concentric rings.
    const scene39 = buildConstellationScene(buildSystems([t1], makeSeats(39)), {
      width: 1440,
      height: 820,
    });
    const rebased = rebaseOrbitalOffsets(scene39, offsets);
    const frame39 = evaluateOrbitalFrame(scene39, rebased);
    const liveSats = frame39.systems[0]!.satellites;
    expect(liveSats).toHaveLength(39);

    // Every pair of satellites across all 39 seats must maintain wide separation (no 0.15px collisions).
    let minPairDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < liveSats.length; i += 1) {
      for (let j = i + 1; j < liveSats.length; j += 1) {
        const d = Math.hypot(
          liveSats[i]!.point.x - liveSats[j]!.point.x,
          liveSats[i]!.point.y - liveSats[j]!.point.y,
        );
        if (d < minPairDist) minPairDist = d;
      }
    }
    expect(minPairDist).toBeGreaterThanOrEqual(20);

    // Within every shell, angular gaps between consecutive sorted angles must be strictly uniform (TAU / N).
    const byShell = new Map<number, number[]>();
    for (const sat of liveSats) {
      const normalized = ((sat.angleRad % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
      const list = byShell.get(sat.mark.shellIndex) ?? [];
      list.push(normalized);
      byShell.set(sat.mark.shellIndex, list);
    }
    for (const angles of byShell.values()) {
      angles.sort((a, b) => a - b);
      const expectedStep = (Math.PI * 2) / angles.length;
      for (let i = 0; i < angles.length; i += 1) {
        const next = i + 1 < angles.length ? angles[i + 1]! : angles[0]! + Math.PI * 2;
        expect(next - angles[i]!).toBeCloseTo(expectedStep, 5);
      }
    }
  });

  it("promotes overflowing 38 nested delegates onto primary concentric rings so dots never pile up at 4px spacing", () => {
    const root = makeThreadShell("nest-root", {
      projectId: "proj-a",
      title: "Nested orchestrator",
      status: "running",
    });
    const childThread = makeThreadShell("nest-lead-thread", {
      projectId: "proj-a",
      title: "Lead thread",
      status: "running",
      lineage: {
        parentThreadId: "nest-root",
        relationshipToParent: "subagent",
        rootThreadId: "nest-root",
      },
    });
    const lead = seat("nest-root", "lead", {
      childThreadId: "nest-lead-thread",
      title: "Lead coordinator",
      phase: "tool_running",
    });
    const delegates38 = Array.from({ length: 38 }, (_, i) =>
      seat("nest-lead-thread", `del-${String(i).padStart(2, "0")}`, {
        title: `Delegate ${i}`,
        phase: "tool_running",
      }),
    );

    const scene = buildConstellationScene(
      buildSystems([root, childThread], [lead, ...delegates38]),
      { width: 1440, height: 820 },
    );
    const sys = scene.systems.find((entry) => entry.threadId === "nest-root")!;
    expect(sys.overflow).toBeNull();
    expect(sys.satellites).toHaveLength(39);
    expect(sys.shellRadii.length).toBeGreaterThanOrEqual(3);

    // Every nested delegate keeps nested=true metadata even when promoted to primary concentric rings.
    const nestedMarks = sys.satellites.filter((sat) =>
      sat.node.agent.subagentId.startsWith("del-"),
    );
    expect(nestedMarks).toHaveLength(38);
    expect(nestedMarks.every((sat) => sat.nested)).toBe(true);

    const frame = evaluateOrbitalFrame(scene, new Map());
    const liveSats = frame.systems.find((entry) => entry.mark.threadId === "nest-root")!.satellites;
    let minPairDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < liveSats.length; i += 1) {
      for (let j = i + 1; j < liveSats.length; j += 1) {
        const d = Math.hypot(
          liveSats[i]!.point.x - liveSats[j]!.point.x,
          liveSats[i]!.point.y - liveSats[j]!.point.y,
        );
        if (d < minPairDist) minPairDist = d;
      }
    }
    expect(minPairDist).toBeGreaterThanOrEqual(20);
  });

  it("prioritizes visible star cores and bounds satellite hit radii across 9 systems x 48 seats at 740x440", () => {
    const threads = Array.from({ length: 9 }, (_, sysIdx) =>
      makeThreadShell(`sys-${sysIdx}`, {
        projectId: `proj-${sysIdx % 3}`,
        title: `Orchestrator ${sysIdx}`,
        status: "running",
        createdAt: `2026-11-27T10:0${sysIdx}:00.000Z`,
      }),
    );
    const seats = threads.flatMap((thread, sysIdx) =>
      Array.from({ length: 48 }, (_, seatIdx) =>
        seat(thread.id, `s-${sysIdx}-${String(seatIdx).padStart(2, "0")}`, {
          title: `Seat ${seatIdx}`,
          phase: "tool_running",
        }),
      ),
    );

    const scene = buildConstellationScene(buildSystems(threads, seats), {
      width: 740,
      height: 440,
    });
    const fit = computeFitCamera(scene, 740, 440);
    const frame = evaluateOrbitalFrame(scene, new Map());

    expect(scene.systems).toHaveLength(9);
    for (const liveSys of frame.systems) {
      const sys = liveSys.mark;
      expect(sys.satellites).toHaveLength(48);

      // Clicking the star core center and points inside coreRadius must ALWAYS hit the star core, never a seat.
      const centerHit = hitTestConstellation(scene, frame, sys.center, fit.zoom);
      expect(centerHit?.kind).toBe("thread");
      expect(centerHit?.mark.id).toBe(sys.id);

      const insideCorePt = { x: sys.center.x + sys.coreRadius * 0.75, y: sys.center.y };
      const insideCoreHit = hitTestConstellation(scene, frame, insideCorePt, fit.zoom);
      expect(insideCoreHit?.kind).toBe("thread");
      expect(insideCoreHit?.mark.id).toBe(sys.id);

      // Every satellite center still resolves accurately to its own seat.
      for (const liveSat of liveSys.satellites) {
        const satHit = hitTestConstellation(scene, frame, liveSat.point, fit.zoom);
        expect(satHit?.kind).toBe("seat");
        expect(satHit?.mark.id).toBe(liveSat.mark.id);
      }
    }
  });

  it("keeps thread nameplates clear of neighboring orbital visualizations and plates across mixed fleets, viewports, and zooms", () => {
    const TALL_CARD_UNSCALED_HEIGHT = 132;
    const rectCircleClearance = (
      rect: { x: number; y: number; w: number; h: number },
      cx: number,
      cy: number,
      r: number,
    ): number => {
      const qx = Math.max(rect.x, Math.min(rect.x + rect.w, cx));
      const qy = Math.max(rect.y, Math.min(rect.y + rect.h, cy));
      return Math.hypot(cx - qx, cy - qy) - r;
    };
    const rectsDisjoint = (
      a: { x: number; y: number; w: number; h: number },
      b: { x: number; y: number; w: number; h: number },
    ): boolean => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;

    const assertNoPlateOverlaps = (
      scene: ReturnType<typeof buildConstellationScene>,
      camera: StarCamera,
      width: number,
      height: number,
      minOrbitClearancePx = 0,
    ) => {
      const plates = scene.systems.map((sys) => {
        const placement = computeStarPlatePlacement(sys, camera, width, height);
        const tallH = TALL_CARD_UNSCALED_HEIGHT * placement.scale;
        const rect = {
          x: placement.x,
          y: placement.above ? placement.anchorY - tallH : placement.anchorY,
          w: placement.width,
          h: tallH,
        };
        return { sys, placement, rect };
      });

      for (let i = 0; i < plates.length; i += 1) {
        const plateA = plates[i]!;
        for (let j = 0; j < plates.length; j += 1) {
          if (i === j) continue;
          const other = plates[j]!;
          const otherCenter = worldToScreen(other.sys.center, camera);
          const otherOrbitR = other.sys.envelopeRadius * camera.zoom;
          expect(
            rectCircleClearance(plateA.rect, otherCenter.x, otherCenter.y, otherOrbitR),
          ).toBeGreaterThanOrEqual(minOrbitClearancePx);
          if (j > i) {
            expect(rectsDisjoint(plateA.rect, other.rect)).toBe(true);
          }
        }
      }
    };

    const chiefs = [
      makeThreadShell("head", { chiefOfStaffScope: "global" }),
      ...Array.from({ length: 12 }, (_, i) =>
        makeThreadShell(`chief-${i}`, { projectId: `p-${i}`, chiefOfStaffScope: "project" }),
      ),
    ];
    for (const threads of [
      chiefs,
      [...chiefs, makeThreadShell("launch", { launchedByThreadId: "chief-9" })],
    ]) {
      const scene = buildConstellationScene(buildSystems(threads), { width: 1280, height: 720 });
      const camera = computeFitCamera(scene, 1280, 720);
      const projects = scene.systems.filter((s) => s.chiefOfStaffScope === "project");
      expect(new Set(projects.map((p) => p.center.y)).size).toBe(2);
      const lastRow = Math.max(...projects.map((p) => p.center.y));
      for (const system of scene.systems) {
        if (system.threadId === "launch") expect(system.center.y).toBeGreaterThan(lastRow);
        const plate = computeStarPlatePlacement(system, camera, 1280, 720);
        expect(plate.x).toBeGreaterThanOrEqual(0);
        expect(plate.x + plate.width).toBeLessThanOrEqual(1280);
        expect(plate.y + plate.height).toBeLessThanOrEqual(720);
      }
      assertNoPlateOverlaps(scene, camera, 1280, 720, 4);
    }

    // 1. Reproduce the 5-system mixed constellation (3 same-repo threads with solo above orbiting, plus 6-agent and solo neighbors).
    const fiveThreads = [
      makeThreadShell("hbt-voice", {
        projectId: "proj-b",
        title: "HOBOTNICA-VOICE",
        status: "running",
        createdAt: "2026-11-27T10:00:00.000Z",
      }),
      makeThreadShell("hbt-v043", {
        projectId: "proj-b",
        title: "HOBOTNICA.V.0.4.3",
        status: "running",
        createdAt: "2026-11-27T10:01:00.000Z",
      }),
      makeThreadShell("hbt-quick", {
        projectId: "proj-b",
        title: "HOBOTNICA-QUICK-WINS",
        status: "waiting",
        createdAt: "2026-11-27T10:02:00.000Z",
      }),
      makeThreadShell("pharos-perf", {
        projectId: "proj-c",
        title: "PHAROS-PERF",
        status: "waiting",
        createdAt: "2026-11-27T10:03:00.000Z",
      }),
      makeThreadShell("claude-perf", {
        projectId: "proj-a",
        title: "CLAUDEVILLE-PERF",
        status: "running",
        createdAt: "2026-11-27T10:04:00.000Z",
      }),
    ];
    const fiveSeats = [
      seat("hbt-quick", "t12", { title: "Implement T1.2", phase: "tool_running" }),
      seat("hbt-quick", "t17", { title: "Implement T1.7", phase: "tool_running" }),
      seat("hbt-quick", "t11", { title: "Implement T1.1", phase: "tool_running" }),
      ...Array.from({ length: 6 }, (_, idx) =>
        seat("pharos-perf", `rev-${idx}`, {
          title: `REV-0${idx + 1}`,
          phase: idx === 0 ? "awaiting_approval" : "tool_running",
        }),
      ),
    ];
    const fiveSystems = buildSystems(fiveThreads, fiveSeats);
    for (const [width, height] of [
      [2038, 1000],
      [1440, 820],
      [1280, 720],
      [720, 900],
    ] as const) {
      const scene = buildConstellationScene(fiveSystems, { width, height });
      const fit = computeFitCamera(scene, width, height);
      assertNoPlateOverlaps(scene, fit, width, height, 6);
      // On the fit camera, no card is forced to flip above its star and collide upward.
      for (const sys of scene.systems) {
        expect(computeStarPlatePlacement(sys, fit, width, height).above).toBe(false);
      }
      // Unclamped world-centered zoom sweep from MIN_ZOOM (0.42) to MAX_ZOOM (2.2) keeps strict clearance.
      for (const zoom of [0.42, 0.55, 0.85, 1, 2.2]) {
        const bigViewport = 10_000;
        const zoomCam: StarCamera = { panX: 5000, panY: 5000, zoom };
        assertNoPlateOverlaps(scene, zoomCam, bigViewport, bigViewport, 6);
      }
    }

    // 2. Sweep fleet sizes 2..16 + 30 across landscape & portrait viewports with mixed solo and orbiting systems.
    for (const count of [2, 3, 4, 6, 8, 9, 12, 16, 30]) {
      const threads = Array.from({ length: count }, (_, idx) =>
        makeThreadShell(`fleet-${count}-${String(idx).padStart(2, "0")}`, {
          projectId: idx % 3 === 0 ? "proj-a" : idx % 3 === 1 ? "proj-b" : "proj-c",
          title: `Thread ${idx}`,
          status: "running",
          createdAt: `2026-11-27T10:${String(idx).padStart(2, "0")}:00.000Z`,
        }),
      );
      const seats =
        count <= 16
          ? threads.flatMap((thread, idx) =>
              idx % 2 === 1
                ? Array.from({ length: idx % 4 === 3 ? 6 : 3 }, (_, s) =>
                    seat(thread.id, `w-${s}`, { title: `Worker ${s}`, phase: "tool_running" }),
                  )
                : [],
            )
          : [];
      const systems = buildSystems(threads, seats);
      const commandSystems = buildSystems(
        threads.map((thread, i) =>
          i === 0
            ? {
                ...thread,
                chiefOfStaffScope: "global",
                activeThreadWatches: threads
                  .filter((_, idx) => idx % 8 === 4)
                  .map(({ id }) => ({ watchId: id, targetThreadId: id })),
              }
            : i <= 2
              ? { ...thread, chiefOfStaffScope: "project" }
              : i % 4 === 0
                ? thread
                : { ...thread, launchedByThreadId: threads[i % 3]!.id },
        ),
        seats,
      );
      const viewports: ReadonlyArray<readonly [number, number]> =
        count <= 9
          ? [
              [1280, 720],
              [640, 880],
            ]
          : [[1280, 720]];
      for (const [width, height] of viewports) {
        const scene = buildConstellationScene(systems, { width, height });
        const fit = computeFitCamera(scene, width, height);
        assertNoPlateOverlaps(scene, fit, width, height, 4);
        const command = buildConstellationScene(commandSystems, { width, height });
        const camera = computeFitCamera(command, width, height);
        assertNoPlateOverlaps(command, camera, width, height, 4);
        for (const zoom of [0.42, 0.85, 1, 2.2]) {
          assertNoPlateOverlaps(command, { ...camera, panX: -75, zoom }, width, height, 4);
        }
        for (const [i, a] of command.systems.entries()) {
          for (const b of command.systems.slice(i + 1)) {
            expect(
              Math.hypot(a.center.x - b.center.x, a.center.y - b.center.y),
            ).toBeGreaterThanOrEqual(a.envelopeRadius + b.envelopeRadius);
          }
        }
      }
    }
  });
});
