import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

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
  arcPoint,
  commandBezel,
  commandSightlines,
  commandVector,
  computeCollisionPillLayout,
  computeInspectorTetherRoute,
  computeRepoSightlineArc,
  computeSatelliteCalloutLayout,
  computeStarPlatePlacement,
  createStarPalette,
  paintConstellationLive,
  paintStarfieldBackdrop,
  parseCssColor,
  placeCollisionPillRect,
  resolveBackingScale,
  screenToWorld,
  segmentIntersectsRect,
  worldToScreen,
  type StarCamera,
  type StarScreenRect,
} from "./constellationPainter.ts";

const IDENTITY_CAMERA: StarCamera = { panX: 0, panY: 0, zoom: 1 };
const moreUrgent = (count: number) => `+${count} urgent`;
import {
  buildConstellationScene,
  computeFitCamera,
  evaluateOrbitalFrame,
} from "./constellationScene.ts";
import { ConstellationSvgLayer } from "./ConstellationSvgLayer.tsx";

function makeMockCanvasContext() {
  const calls: string[] = [];
  const gradient = { addColorStop: vi.fn() };
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    globalAlpha: 1,
    font: "",
    textBaseline: "alphabetic",
    save: vi.fn(() => calls.push("save")),
    restore: vi.fn(() => calls.push("restore")),
    clip: vi.fn(() => calls.push("clip")),
    drawImage: vi.fn(() => calls.push("drawImage")),
    clearRect: vi.fn(() => calls.push("clearRect")),
    fillRect: vi.fn(() => calls.push("fillRect")),
    imageSmoothingEnabled: true,
    imageSmoothingQuality: "low" as ImageSmoothingQuality,
    beginPath: vi.fn(() => calls.push("beginPath")),
    closePath: vi.fn(() => calls.push("closePath")),
    moveTo: vi.fn(() => calls.push("moveTo")),
    lineTo: vi.fn(() => calls.push("lineTo")),
    quadraticCurveTo: vi.fn(() => calls.push("quadraticCurveTo")),
    arc: vi.fn(() => calls.push("arc")),
    fill: vi.fn(() => calls.push("fill")),
    stroke: vi.fn(() => calls.push("stroke")),
    translate: vi.fn(() => calls.push("translate")),
    scale: vi.fn(() => calls.push("scale")),
    setLineDash: vi.fn(() => calls.push("setLineDash")),
    fillText: vi.fn(() => calls.push("fillText")),
    measureText: vi.fn((text: string) => ({ width: text.length * 6.5 })),
    createRadialGradient: vi.fn(() => gradient),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

describe("constellationPainter", () => {
  it("draws the same watch in Canvas and SVG when offscreen cards flank a narrow map", () => {
    const threads = ["00", "01", "02", "03", "04"].map((id) =>
      makeThreadShell(id, {
        projectId: `p${id}`,
        activeThreadWatches: id === "00" ? [{ watchId: "1", targetThreadId: "01" }] : [],
      }),
    );
    const systems = selectConstellationSystems({
      shell: {
        ...createInitialShellState(),
        threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {},
      threadSubagentsByThreadId: {},
      providers: [],
    });
    const scene = buildConstellationScene(systems, { width: 440, height: 680 });
    const frame = evaluateOrbitalFrame(scene, new Map());
    const camera = IDENTITY_CAMERA;
    const plateRects = scene.systems.map((sys) => {
      const p = computeStarPlatePlacement(sys, camera, 440, 680);
      return { x: p.x, y: p.y, w: p.width, h: p.height };
    });
    const options = {
      camera,
      selectedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels: {
        sharedEdit: "edit",
        needsYou: "needs you",
        paused: "paused",
        failed: "failed",
        moreUrgent,
      },
      plateRects,
      collisionPillLayout: computeCollisionPillLayout(frame, camera, 440, 680, "edit", plateRects),
    };
    const { ctx } = makeMockCanvasContext();
    paintConstellationLive(ctx, 440, 680, scene, frame, {
      ...options,
      rich: false,
      palette: createStarPalette(),
      focusedId: null,
      selectedThreadId: null,
    });
    const svg = renderToStaticMarkup(
      createElement(ConstellationSvgLayer, {
        ...options,
        scene,
        frame,
        stageWidth: 440,
        stageHeight: 680,
        selectedThread: null,
        focusedMarkId: null,
        logoUrlsByProjectId: new Map(),
        inspectorPortEdge: "top",
      }),
    );
    const watch = new DOMParser()
      .parseFromString(svg, "text/html")
      .querySelector('.syn-star-svg-command[data-active-watch="true"]');
    const path = watch?.querySelector(":scope > path")?.getAttribute("d");
    expect(path).toContain("Q ");
    const curves = vi.mocked(ctx.quadraticCurveTo).mock.calls;
    expect(curves.length).toBeGreaterThan(0);
    for (const curve of curves) expect(path).toContain(`Q ${curve.join(" ")}`);
    const tip = watch!.querySelector(":scope > polyline")!.getAttribute("points")!.split(" ")[1]!;
    expect(ctx.lineTo).toHaveBeenCalledWith(...tip.split(",").map(Number));
    const source = scene.systems.find((sys) => sys.threadId === "00")!;
    const offscreen = plateRects[scene.systems.findIndex((sys) => sys.threadId === "02")]!;
    expect(offscreen.x + offscreen.w).toBeLessThan(source.center.x - source.coreRadius);
  });

  it.each([1, 12])(
    "routes watches, tiers and %i Global launches clear of project chiefs, siblings and their plates",
    (count) => {
      const threads = [
        makeThreadShell("head", {
          projectId: "control",
          chiefOfStaffScope: "global",
          activeThreadWatches: [
            { watchId: "1", targetThreadId: "a" },
            { watchId: "2", targetThreadId: "child-0" },
            { watchId: "3", targetThreadId: "peer" },
          ],
        }),
        makeThreadShell("peer", { projectId: "peer" }),
        ...["a", "b"].map((id) =>
          makeThreadShell(id, { projectId: id, chiefOfStaffScope: "project" }),
        ),
        ...Array.from({ length: count }, (_, i) =>
          makeThreadShell(`child-${i}`, { projectId: `p-${i}`, launchedByThreadId: "head" }),
        ),
      ];
      const systems = selectConstellationSystems({
        shell: {
          ...createInitialShellState(),
          threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
        },
        activeThread: createInitialActiveThreadState(),
        subagentTelemetryByKey: {},
        threadSubagentsByThreadId: {},
        providers: [],
      });
      const scene = buildConstellationScene(systems, { width: 1280, height: 760 });
      expect(scene.commandLinks).toHaveLength(count + 3);
      const camera = computeFitCamera(scene, 1280, 760);
      const measured = scene.systems.map((sys) => {
        const p = computeStarPlatePlacement(sys, camera, 1280, 760);
        return { x: p.x, y: p.y, w: p.width, h: 132 * p.scale };
      });
      const estimated = commandSightlines(scene, camera);
      const routes = commandSightlines(scene, camera, measured);
      expect(routes).not.toBe(estimated);
      expect(routes).toHaveLength(count + 3);
      expect(routes.filter(({ link }) => link.activeWatch)).toHaveLength(3);
      for (const { link, arcs, arrow } of routes) {
        expect(arrow !== null).toBe(link.activeWatch || link.kind === "launched");
        for (const [i, sys] of scene.systems.entries()) {
          if (sys.threadId === link.fromThreadId || sys.threadId === link.toThreadId) continue;
          const center = worldToScreen(sys.center, camera);
          const plate = measured[i]!;
          let gap = Infinity;
          for (const arc of arcs) {
            for (let step = 0; step <= 200; step++) {
              const point = worldToScreen(arcPoint(arc, step / 200), camera);
              const coreGap =
                Math.hypot(point.x - center.x, point.y - center.y) - sys.coronaRadius * camera.zoom;
              const plateGap = Math.max(
                plate.x - point.x,
                point.x - plate.x - plate.w,
                plate.y - point.y,
                point.y - plate.y - plate.h,
              );
              gap = Math.min(gap, coreGap, plateGap);
            }
          }
          expect(gap, `${link.id} near ${sys.threadId}`).toBeGreaterThan(2);
        }
      }
      const pan = { ...camera, panX: camera.panX + 42 };
      const moved = measured.map((p) => ({ ...p, x: p.x + 42 }));
      expect(commandSightlines(scene, pan, moved)).toBe(routes);
    },
  );

  it("paints directed watch halos and limits Overdrive photons to watches and running launches", () => {
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        threadsById: {
          apex: makeThreadShell("apex", {
            projectId: "p1",
            chiefOfStaffScope: "global",
            activeThreadWatches: [{ watchId: "1", targetThreadId: "watched" }],
          }),
          project: makeThreadShell("project", { projectId: "p2", chiefOfStaffScope: "project" }),
          child: makeThreadShell("child", {
            projectId: "p3",
            launchedByThreadId: "project",
            status: "running",
            activeRunId: "live",
          }),
          watched: makeThreadShell("watched", { projectId: "p4" }),
          idle: makeThreadShell("idle", { projectId: "p5", launchedByThreadId: "child" }),
        },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {},
      threadSubagentsByThreadId: {},
      providers: [],
    };
    const systems = selectConstellationSystems(source);
    const scene = buildConstellationScene(systems, { width: 1280, height: 760 });
    const palette = createStarPalette();
    const camera = computeFitCamera(scene, 1280, 760);
    function paint(
      rich: boolean,
      timeSec?: number,
      panX = camera.panX,
      selected: string | null = null,
    ) {
      const { ctx } = makeMockCanvasContext();
      const strokes: Array<[unknown, number]> = [];
      ctx.stroke = () => {
        strokes.push([ctx.strokeStyle, ctx.lineWidth]);
      };
      const visible = paintConstellationLive(
        ctx,
        1280,
        760,
        scene,
        evaluateOrbitalFrame(scene, new Map()),
        {
          rich,
          timeSec,
          palette,
          camera: { ...camera, panX },
          selectedId: null,
          selectedThreadId: selected,
          focusedId: null,
          hoveredId: null,
          hoveredThreadId: null,
          inspectorPort: null,
          labels: {
            sharedEdit: "shared edit",
            needsYou: "NEEDS YOU",
            paused: "PAUSED",
            failed: "FAILED",
            moreUrgent,
          },
        },
      );
      return { ctx, visible, strokes };
    }
    const { ctx, visible, strokes } = paint(true, 0);
    expect(visible).toBe(true);
    const [apex, project] = scene.systems;
    const crown = commandBezel(apex!);
    const ring = commandBezel(project!);
    expect(crown.radius).toBeGreaterThan(ring.radius);
    expect(crown.inner).not.toBeNull();
    expect(ring.inner).toBeNull();
    expect(ctx.arc).toHaveBeenCalledWith(
      apex!.center.x,
      apex!.center.y,
      crown.inner,
      0,
      Math.PI * 2,
    );
    expect(ctx.setLineDash).toHaveBeenCalledWith(crown.dash);
    expect(ctx.setLineDash).toHaveBeenCalledWith(ring.dash);
    expect(ctx.setLineDash).toHaveBeenCalledWith([10, 7]);
    const launch = scene.commandLinks.find((link) => link.toThreadId === "child")!;
    const vector = commandVector(launch, null, null);
    const { arcs, arrow } = commandSightlines(scene, camera).find(({ link }) => link === launch)!;
    const { start } = arcs[0]!;
    expect(strokes).toContainEqual([
      palette.rgba(palette.tokens.brand, vector.alpha),
      vector.width,
    ]);
    const highlighted = commandVector(launch, "child", null);
    expect(highlighted.width).toBeGreaterThan(vector.width);
    expect(paint(false, 0, camera.panX, "child").strokes).toContainEqual([
      palette.rgba(palette.tokens.brand),
      highlighted.width,
    ]);
    for (const { control, end } of arcs) {
      expect(ctx.quadraticCurveTo).toHaveBeenCalledWith(control.x, control.y, end.x, end.y);
    }
    expect(ctx.lineTo).toHaveBeenCalledWith(arrow![1].x, arrow![1].y);
    expect(ctx.lineTo).toHaveBeenCalledWith(arrow![2].x, arrow![2].y);
    expect(ctx.arc).toHaveBeenCalledWith(start.x, start.y, 2.3, 0, Math.PI * 2);
    const routes = commandSightlines(scene, camera);
    const idle = routes.find(({ link }) => link.toThreadId === "idle")!.pointAt(0);
    expect(ctx.arc).not.toHaveBeenCalledWith(idle.x, idle.y, 2.3, 0, Math.PI * 2);
    const watch = routes.find(({ link }) => link.activeWatch)!;
    const active = commandVector(watch.link, null, null);
    expect(active.dash).toEqual([]);
    expect(active.width).toBeGreaterThan(vector.width);
    expect(active.haloWidth).toBeGreaterThan(active.width);
    for (const painted of [strokes, paint(false).strokes]) {
      expect(painted).toContainEqual([
        palette.rgba(palette.tokens.brand, active.alpha * active.haloAlpha),
        active.haloWidth,
      ]);
      expect(painted).toContainEqual([
        palette.rgba(palette.tokens.cyan, active.alpha),
        active.width,
      ]);
    }
    const tip = watch.arrow![1];
    expect(ctx.lineTo).toHaveBeenCalledWith(tip.x, tip.y);
    const packet = watch.pointAt(0.44);
    expect(paint(true, 1).ctx.arc).toHaveBeenCalledWith(packet.x, packet.y, 2.3, 0, Math.PI * 2);
    const dimmed = commandVector(watch.link, "child", null);
    expect(dimmed.alpha).toBeLessThan(active.alpha);
    const unrelated = paint(true, 1, camera.panX, "child");
    expect(unrelated.strokes).toContainEqual([
      palette.rgba(palette.tokens.cyan, dimmed.alpha),
      dimmed.width,
    ]);
    expect(unrelated.ctx.arc).not.toHaveBeenCalledWith(packet.x, packet.y, 2.3, 0, Math.PI * 2);
    expect(paint(true, 1).ctx.arc).not.toHaveBeenCalledWith(start.x, start.y, 2.3, 0, Math.PI * 2);
    expect(paint(false, 1).visible).toBe(false);
    expect(paint(true).visible).toBe(false);
    expect(paint(true, 1, 5000).visible).toBe(false);
  });

  it("parses CSS color formats and caps backing DPR for ultra-wide viewports", () => {
    expect(parseCssColor("#2ef2ff")).toEqual({ r: 46, g: 242, b: 255 });
    expect(parseCssColor("#0af")).toEqual({ r: 0, g: 170, b: 255 });
    expect(parseCssColor("rgb(196, 90, 255)")).toEqual({ r: 196, g: 90, b: 255 });
    expect(parseCssColor("rgba(255 200 87 / 0.5)")).toEqual({ r: 255, g: 200, b: 87 });
    expect(parseCssColor("not-a-color")).toBeNull();

    expect(resolveBackingScale(1280, 720, 2)).toBe(2);
    // 4K canvas at DPR 2 would exceed 4.5M pixels, so scale is capped gracefully.
    expect(resolveBackingScale(3840, 2160, 2)).toBeLessThan(2);
    expect(resolveBackingScale(3840, 2160, 2)).toBeGreaterThanOrEqual(1);
  });

  it("round-trips screen and world camera projections", () => {
    const camera = { panX: 140, panY: -65, zoom: 1.4 };
    const world = { x: 420, y: 310 };
    const screen = worldToScreen(world, camera);
    const back = screenToWorld(screen, camera);
    expect(back.x).toBeCloseTo(world.x, 5);
    expect(back.y).toBeCloseTo(world.y, 5);
  });

  it("paints cached starfield backdrop and full live star-chart with wakes, beacons, collisions, and filament", () => {
    const t1 = makeThreadShell("t1", {
      projectId: "proj-a",
      title: "Refactor auth",
      status: "running",
      createdAt: T0,
    });
    const t2 = makeThreadShell("t2", {
      projectId: "proj-a",
      title: "Harden sessions",
      status: "running",
      createdAt: "2026-11-27T10:02:00.000Z",
    });
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-a": makeProject({ id: "proj-a", title: "fire-sharker" }) },
        threadsById: { t1, t2 },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {
        s1: makeTelemetryEntry({
          key: "s1",
          owningThreadId: "t1",
          subagentId: "s1",
          childThreadId: null,
          title: "auth-impl",
          phase: "tool_running",
          providerDriver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          workingSet: [{ path: "src/auth.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
        s2: makeTelemetryEntry({
          key: "s2",
          owningThreadId: "t1",
          subagentId: "s2",
          childThreadId: null,
          title: "security-audit",
          phase: "awaiting_approval",
          workingSet: [{ path: "src/auth.ts", op: "edit", at: T0_MS, source: "push" }],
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
      },
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider(), makeProvider()],
    };

    const systems = selectConstellationSystems(source);
    const scene = buildConstellationScene(systems, { width: 1280, height: 760 });
    const frame = evaluateOrbitalFrame(scene, new Map());
    const palette = createStarPalette();

    const backdropMock = makeMockCanvasContext();
    paintStarfieldBackdrop(backdropMock.ctx, 1280, 760, IDENTITY_CAMERA, { palette, rich: true });
    expect(backdropMock.ctx.fillRect).toHaveBeenCalled();
    expect(backdropMock.ctx.stroke).toHaveBeenCalled();

    const liveMock = makeMockCanvasContext();
    paintConstellationLive(liveMock.ctx, 1280, 760, scene, frame, {
      palette,
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: "thread:t1",
      selectedThreadId: "t1",
      focusedId: "seat:t1/s1",
      hoveredId: "seat:t1/s1",
      hoveredThreadId: "t1",
      inspectorPort: { x: 920, y: 260 },
      labels: {
        sharedEdit: "shared edit",
        needsYou: "NEEDS YOU",
        paused: "PAUSED",
        failed: "FAILED",
        moreUrgent,
      },
    });

    const drawnTexts = (liveMock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls.map(
      (args) => args[0],
    );
    expect(drawnTexts).toContain("shared edit");
    expect(drawnTexts.some((text) => typeof text === "string" && text.includes("NEEDS YOU"))).toBe(
      true,
    );
    // Orchestrator title cards are rendered in the DOM overlay layer rather than painted on canvas.
    expect(drawnTexts).not.toContain("[fire-sharker]");
  });

  it("places star card plates clear of satellites and preserves urgent Serbian callouts across zoom limits", () => {
    const t1 = makeThreadShell("t143", {
      projectId: "proj-a",
      title: "Very long orchestrator title that would collide with an orbiting beacon on the right",
      status: "running",
      createdAt: T0,
    });
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }) },
        threadsById: { t143: t1 },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {
        s1: makeTelemetryEntry({
          key: "s1",
          owningThreadId: "t143",
          subagentId: "s1",
          childThreadId: null,
          title: "approval-gate",
          phase: "awaiting_approval",
          pendingActions: [
            {
              kind: "approval",
              requestId: "req-1",
              targetThreadId: "t143",
              summary: "Approve",
              audience: "operator",
              awaitingSinceMs: T0_MS,
            },
          ],
        }),
      },
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };

    const scene = buildConstellationScene(selectConstellationSystems(source), {
      width: 1280,
      height: 720,
    });
    const sys = scene.systems[0]!;
    const sat = sys.satellites[0]!;
    // Offset the satellite directly to angle 0 (right of the core, where a naive right title plate would cover it).
    const frame = evaluateOrbitalFrame(scene, new Map([[sat.id, -sat.baseAngleRad]]));
    const satWorld = frame.satelliteById.get(sat.id)!.point;
    const palette = createStarPalette();

    for (const zoom of [0.55, 2.2]) {
      const camera = { panX: 640 * (1 - zoom), panY: 360 * (1 - zoom), zoom };
      const liveMock = makeMockCanvasContext();
      paintConstellationLive(liveMock.ctx, 1280, 720, scene, frame, {
        palette,
        rich: false,
        camera,
        selectedId: null,
        selectedThreadId: null,
        focusedId: null,
        hoveredId: null,
        hoveredThreadId: null,
        inspectorPort: null,
        labels: {
          sharedEdit: "заједничка измена",
          needsYou: "ЧЕКА НА ВАС",
          paused: "ПАУЗИРАНО",
          failed: "НЕУСПЕХ",
          moreUrgent,
        },
      });

      const fillCalls = (liveMock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls as Array<
        [string, number, number]
      >;
      const calloutCall = fillCalls.find(([text]) => text.includes("ЧЕКА НА ВАС"));
      expect(calloutCall).toBeDefined();

      // Sidebar card plate must stay clear of the satellite's projected center at every zoom level.
      const plate = computeStarPlatePlacement(sys, camera, 1280, 720);
      const satScreen = worldToScreen(satWorld, camera);
      const overlapsSat =
        satScreen.x >= plate.x - 6 &&
        satScreen.x <= plate.x + plate.width + 6 &&
        satScreen.y >= plate.y - 6 &&
        satScreen.y <= plate.y + plate.height + 6;
      expect(overlapsSat).toBe(false);
    }

    // Sweeping the satellite across a full 360-degree orbit never moves the locked card plate.
    const centerScreen = worldToScreen(sys.center, IDENTITY_CAMERA);
    const outerRingBottom = centerScreen.y + sys.shellRadii[0]!;
    const plate = computeStarPlatePlacement(sys, IDENTITY_CAMERA, 1280, 720);
    expect(plate.above).toBe(false);
    expect(plate.anchorY).toBeGreaterThan(outerRingBottom);

    // Near the bottom viewport edge, the plate flips cleanly above the orbital ring.
    const lowCamera: StarCamera = { panX: 0, panY: 340, zoom: 1 };
    const flipped = computeStarPlatePlacement(sys, lowCamera, 1280, 720);
    expect(flipped.above).toBe(true);
    expect(flipped.anchorY).toBeLessThan(
      worldToScreen(sys.center, lowCamera).y - sys.shellRadii[0]!,
    );
  });

  it("paints clipped aspect-preserving project logos in star cores and falls back to the generic star otherwise", () => {
    const tLogo = makeThreadShell("t-logo", {
      projectId: "proj-logo",
      title: "With logo",
      status: "running",
      createdAt: T0,
    });
    const tPlain = makeThreadShell("t-plain", {
      projectId: "proj-plain",
      title: "No logo",
      status: "idle",
      createdAt: "2026-11-27T10:02:00.000Z",
    });
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-logo": makeProject({ id: "proj-logo", title: "hobotnica" }),
          "proj-plain": makeProject({ id: "proj-plain", title: "plain-repo" }),
        },
        threadsById: { "t-logo": tLogo, "t-plain": tPlain },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {},
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    const systems = selectConstellationSystems(source);
    const scene = buildConstellationScene(systems, { width: 1280, height: 720 });
    const frame = evaluateOrbitalFrame(scene, new Map());
    const palette = createStarPalette();
    const logoSys = scene.systems.find((sys) => sys.projectId === "proj-logo")!;
    const mockImage = {} as CanvasImageSource;

    // 1. Wide 2:1 logo draws clipped and centered with preserved aspect ratio; plain project keeps the star.
    const liveWithLogo = makeMockCanvasContext();
    paintConstellationLive(liveWithLogo.ctx, 1280, 720, scene, frame, {
      palette,
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels: {
        sharedEdit: "shared edit",
        needsYou: "NEEDS YOU",
        paused: "PAUSED",
        failed: "FAILED",
        moreUrgent,
      },
      projectLogos: new Map([["proj-logo", { source: mockImage, width: 120, height: 60 }]]),
    });

    const drawImageCalls = (liveWithLogo.ctx.drawImage as ReturnType<typeof vi.fn>).mock
      .calls as Array<[CanvasImageSource, number, number, number, number]>;
    expect(drawImageCalls).toHaveLength(1);
    const [drawnSource, dx, dy, dw, dh] = drawImageCalls[0]!;
    expect(drawnSource).toBe(mockImage);
    expect(dw / dh).toBeCloseTo(2, 4);
    expect(dx + dw / 2).toBeCloseTo(logoSys.center.x, 4);
    expect(dy + dh / 2).toBeCloseTo(logoSys.center.y, 4);
    expect(liveWithLogo.calls).toContain("clip");
    // Only the plain system draws the 4-point star (1 star fill vs 2 when both lack logos).
    const liveNoLogo = makeMockCanvasContext();
    paintConstellationLive(liveNoLogo.ctx, 1280, 720, scene, frame, {
      palette,
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels: {
        sharedEdit: "shared edit",
        needsYou: "NEEDS YOU",
        paused: "PAUSED",
        failed: "FAILED",
        moreUrgent,
      },
    });
    expect(liveNoLogo.calls.filter((call) => call === "drawImage")).toHaveLength(0);
    // Skipping 1 generic star removes 2 fills (star polygon + center dot).
    expect(liveNoLogo.calls.filter((call) => call === "fill").length).toBe(
      liveWithLogo.calls.filter((call) => call === "fill").length + 2,
    );

    // 2. Zero-dimension or throwing drawImage gracefully falls back to the generic star and restores state.
    const liveThrowing = makeMockCanvasContext();
    (liveThrowing.ctx.drawImage as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error("broken bitmap");
    });
    paintConstellationLive(liveThrowing.ctx, 1280, 720, scene, frame, {
      palette,
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels: {
        sharedEdit: "shared edit",
        needsYou: "NEEDS YOU",
        paused: "PAUSED",
        failed: "FAILED",
        moreUrgent,
      },
      projectLogos: new Map([
        ["proj-logo", { source: mockImage, width: 64, height: 64 }],
        ["proj-plain", { source: mockImage, width: 0, height: 64 }],
      ]),
    });
    expect(liveThrowing.calls.filter((call) => call === "save").length).toBe(
      liveThrowing.calls.filter((call) => call === "restore").length,
    );
    expect(liveThrowing.calls.filter((call) => call === "fill").length).toBe(
      liveNoLogo.calls.filter((call) => call === "fill").length,
    );
  });

  it("renders a deterministic 0.35x midground star-dust parallax layer alongside 0.15x deep dust", () => {
    const palette = createStarPalette();
    const baseMock = makeMockCanvasContext();
    paintStarfieldBackdrop(
      baseMock.ctx,
      1000,
      600,
      { panX: 0, panY: 0, zoom: 1 },
      {
        palette,
        rich: false,
      },
    );
    const pannedMock = makeMockCanvasContext();
    paintStarfieldBackdrop(
      pannedMock.ctx,
      1000,
      600,
      { panX: 100, panY: 40, zoom: 1 },
      {
        palette,
        rich: false,
      },
    );

    const baseArcs = (baseMock.ctx.arc as ReturnType<typeof vi.fn>).mock.calls as Array<
      [number, number, number, number, number]
    >;
    const pannedArcs = (pannedMock.ctx.arc as ReturnType<typeof vi.fn>).mock.calls as Array<
      [number, number, number, number, number]
    >;
    // 1000*600/11000 = 55 deep stars + 1000*600/26000 = 24 midground stars = 79 deterministic stars.
    expect(baseArcs).toHaveLength(79);
    expect(pannedArcs).toHaveLength(79);

    // Deep dust (index 0..54) moves by 0.15x camera pan.
    const deepDx = (((pannedArcs[0]![0] - baseArcs[0]![0]) % 1000) + 1000) % 1000;
    const deepDy = (((pannedArcs[0]![1] - baseArcs[0]![1]) % 600) + 600) % 600;
    expect(deepDx).toBeCloseTo(15, 5);
    expect(deepDy).toBeCloseTo(6, 5);

    // Midground dust (index 55..78) moves by 0.35x camera pan and stays deterministic across redraws.
    const midDx = (((pannedArcs[55]![0] - baseArcs[55]![0]) % 1000) + 1000) % 1000;
    const midDy = (((pannedArcs[55]![1] - baseArcs[55]![1]) % 600) + 600) % 600;
    expect(midDx).toBeCloseTo(35, 5);
    expect(midDy).toBeCloseTo(14, 5);

    const repeatMock = makeMockCanvasContext();
    paintStarfieldBackdrop(
      repeatMock.ctx,
      1000,
      600,
      { panX: 100, panY: 40, zoom: 1 },
      {
        palette,
        rich: false,
      },
    );
    expect((repeatMock.ctx.arc as ReturnType<typeof vi.fn>).mock.calls).toEqual(pannedArcs);
  });

  it("computes curved quadratic repo sightlines with tangent-aligned midpoint chevrons and draws double-stroked collision bands + overflow badge", () => {
    const arc = computeRepoSightlineArc(
      { id: "repo:proj-a:t1:t2", from: { x: 200, y: 300 }, to: { x: 600, y: 300 } },
      24,
      24,
    );
    expect(arc).not.toBeNull();
    expect(arc!.arcPath).toMatch(/^M .+ Q .+$/u);
    expect(arc!.chevronPath).toMatch(/^M .+ L .+ L .+$/u);
    // Horizontal link from left to right has unit tangent (1, 0) at t=0.5 and curved control point off-axis.
    expect(arc!.tangent).toEqual({ x: 1, y: 0 });
    expect(Math.abs(arc!.control.y - 300)).toBeGreaterThanOrEqual(16);
    expect(arc!.chevronTip.x).toBeGreaterThan(arc!.chevronLeft.x);
    expect(arc!.chevronTip.x).toBeGreaterThan(arc!.chevronRight.x);

    const t1 = makeThreadShell("t1", { projectId: "proj-a", title: "Core", status: "running" });
    const t2 = makeThreadShell("t2", {
      projectId: "proj-a",
      title: "Sibling",
      status: "running",
      createdAt: "2026-11-27T10:02:00.000Z",
    });
    // 2 visible writers + 1 overflow writer on src/auth.ts under budget=2 triggers both chord + core overflow badge.
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }) },
        threadsById: { t1, t2 },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {
        s1: makeTelemetryEntry({
          key: "s1",
          owningThreadId: "t1",
          subagentId: "s1",
          childThreadId: null,
          title: "writer-1",
          phase: "tool_running",
          workingSet: [{ path: "src/auth.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
        s2: makeTelemetryEntry({
          key: "s2",
          owningThreadId: "t1",
          subagentId: "s2",
          childThreadId: null,
          title: "writer-2",
          phase: "tool_running",
          workingSet: [{ path: "src/auth.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
        s3: makeTelemetryEntry({
          key: "s3",
          owningThreadId: "t1",
          subagentId: "s3",
          childThreadId: null,
          title: "writer-3",
          phase: "tool_running",
          workingSet: [{ path: "src/auth.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
      },
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    const scene = buildConstellationScene(selectConstellationSystems(source), {
      width: 1280,
      height: 720,
      seatBudgetPerSystem: 2,
    });
    const frame = evaluateOrbitalFrame(scene, new Map());
    const liveMock = makeMockCanvasContext();
    const strokeRecords: Array<{ style: string; width: number }> = [];
    (liveMock.ctx.stroke as ReturnType<typeof vi.fn>).mockImplementation(() => {
      strokeRecords.push({
        style: String(liveMock.ctx.strokeStyle),
        width: liveMock.ctx.lineWidth,
      });
    });

    paintConstellationLive(liveMock.ctx, 1280, 720, scene, frame, {
      palette: createStarPalette(),
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels: {
        sharedEdit: "shared edit",
        needsYou: "NEEDS YOU",
        paused: "PAUSED",
        failed: "FAILED",
        moreUrgent,
      },
    });

    // Repo sightlines + double-stroked collision chord invoke quadraticCurveTo multiple times.
    expect(
      (liveMock.ctx.quadraticCurveTo as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThanOrEqual(3);
    // Double-stroked rose outer band (width ~4.2) + amber inner band (width ~1.7).
    expect(strokeRecords.some((rec) => rec.style.includes("255,59,107") && rec.width >= 4)).toBe(
      true,
    );
    expect(strokeRecords.some((rec) => rec.style.includes("255,200,87") && rec.width >= 1.6)).toBe(
      true,
    );
    const drawnTexts = (liveMock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls.map(
      (args) => args[0],
    );
    expect(drawnTexts).toContain("shared edit");
    expect(drawnTexts).toContain("src/auth.ts");
    expect(drawnTexts).toContain("!1");
  });

  it("routes Inspector sightline tether around measured DOM plates and anchors to top edge on <=720px viewports", () => {
    const blockingPlates: ReadonlyArray<StarScreenRect> = [
      { x: 380, y: 220, w: 240, h: 120 },
      { x: 660, y: 210, w: 200, h: 130 },
    ];
    const desktopRoute = computeInspectorTetherRoute(
      { x: 200, y: 280 },
      34,
      { x: 940, y: 260 },
      blockingPlates,
      1280,
      720,
    );
    expect(desktopRoute.anchorEdge).toBe("left");
    expect(desktopRoute.points.at(-1)).toEqual({ x: 940, y: 260 });
    for (let i = 0; i < desktopRoute.points.length - 1; i += 1) {
      for (const plate of blockingPlates) {
        expect(
          segmentIntersectsRect(desktopRoute.points[i]!, desktopRoute.points[i + 1]!, plate, 0),
        ).toBe(false);
      }
    }

    // Narrow <=720px viewport anchors vertically to top edge of bottom sheet and skirts around own plate.
    const ownPlate: ReadonlyArray<StarScreenRect> = [{ x: 180, y: 290, w: 240, h: 96 }];
    const mobileRoute = computeInspectorTetherRoute(
      { x: 300, y: 210 },
      30,
      { x: 340, y: 460 },
      ownPlate,
      680,
      720,
    );
    expect(mobileRoute.anchorEdge).toBe("top");
    expect(mobileRoute.points.at(-1)).toEqual({ x: 340, y: 460 });
    const prevToPort = mobileRoute.points.at(-2)!;
    expect(prevToPort.x).toBe(340);
    expect(prevToPort.y).toBeLessThan(460);
    for (let i = 0; i < mobileRoute.points.length - 1; i += 1) {
      expect(
        segmentIntersectsRect(mobileRoute.points[i]!, mobileRoute.points[i + 1]!, ownPlate[0]!, 0),
      ).toBe(false);
    }

    // Collision pill placement dodges a DOM plate occupying its default midpoint.
    const placed = placeCollisionPillRect({ x: 300, y: 330 }, 96, 26, [], ownPlate, 680, 720);
    const overlapsPlate =
      placed.x < ownPlate[0]!.x + ownPlate[0]!.w &&
      placed.x + placed.w > ownPlate[0]!.x &&
      placed.y < ownPlate[0]!.y + ownPlate[0]!.h &&
      placed.y + placed.h > ownPlate[0]!.y;
    expect(overlapsPlate).toBe(false);
  });

  it("short-circuits direct 2-point tether routing in O(n) across 40 non-blocking plates, caches identical routes, and respects explicit edgeOverride", () => {
    // 40 non-blocking plates placed below y=300 so the direct line from y=120 to y=140 is completely clear.
    const fortyPlates: ReadonlyArray<StarScreenRect> = Array.from({ length: 40 }, (_, i) => ({
      x: 40 + (i % 10) * 116,
      y: 320 + Math.floor(i / 10) * 96,
      w: 100,
      h: 72,
    }));

    const directRoute = computeInspectorTetherRoute(
      { x: 100, y: 120 },
      28,
      { x: 960, y: 140 },
      fortyPlates,
      1280,
      720,
      "left",
    );
    expect(directRoute.anchorEdge).toBe("left");
    // Direct 2-point segment returns immediately without generating corridor detour waypoints.
    expect(directRoute.points).toHaveLength(2);
    expect(directRoute.points[0]).toEqual({ x: 132, y: 120 });
    expect(directRoute.points[1]).toEqual({ x: 960, y: 140 });

    // Unchanged start, port, edge, and plate rects return the exact cached route object.
    const cachedSameRef = computeInspectorTetherRoute(
      { x: 100, y: 120 },
      28,
      { x: 960, y: 140 },
      fortyPlates,
      1280,
      720,
      "left",
    );
    expect(cachedSameRef).toBe(directRoute);

    // Fresh plate array with identical coordinates still hits the route cache.
    const cachedFreshCopy = computeInspectorTetherRoute(
      { x: 100, y: 120 },
      28,
      { x: 960, y: 140 },
      fortyPlates.map((rect) => ({ ...rect })),
      1280,
      720,
      "left",
    );
    expect(cachedFreshCopy).toBe(directRoute);

    // Narrow 680px stage inside a wide desktop window honors explicit edgeOverride="left".
    const narrowStageDesktopRoute = computeInspectorTetherRoute(
      { x: 140, y: 160 },
      24,
      { x: 380, y: 160 },
      [],
      680,
      720,
      "left",
    );
    expect(narrowStageDesktopRoute.anchorEdge).toBe("left");
    expect(narrowStageDesktopRoute.points).toHaveLength(2);

    // Adding a plate that intersects the direct line invalidates the cache and routes around it cleanly.
    const blockingPlates: ReadonlyArray<StarScreenRect> = [
      ...fortyPlates,
      { x: 420, y: 80, w: 220, h: 110 },
    ];
    const detoured = computeInspectorTetherRoute(
      { x: 100, y: 120 },
      28,
      { x: 960, y: 140 },
      blockingPlates,
      1280,
      720,
      "left",
    );
    expect(detoured).not.toBe(directRoute);
    expect(detoured.points.length).toBeGreaterThan(2);
    for (let i = 0; i < detoured.points.length - 1; i += 1) {
      for (const plate of blockingPlates) {
        expect(segmentIntersectsRect(detoured.points[i]!, detoured.points[i + 1]!, plate, 0)).toBe(
          false,
        );
      }
    }
  });

  it("shares final shifted collision-pill rects between computeCollisionPillLayout and Canvas drawing", () => {
    const t1 = makeThreadShell("t1", { projectId: "proj-a", title: "Core", status: "running" });
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }) },
        threadsById: { t1 },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {
        s1: makeTelemetryEntry({
          key: "s1",
          owningThreadId: "t1",
          subagentId: "s1",
          childThreadId: null,
          title: "writer-1",
          phase: "tool_running",
          workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
        s2: makeTelemetryEntry({
          key: "s2",
          owningThreadId: "t1",
          subagentId: "s2",
          childThreadId: null,
          title: "writer-2",
          phase: "tool_running",
          workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
      },
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    const scene = buildConstellationScene(selectConstellationSystems(source), {
      width: 1280,
      height: 720,
    });
    const frame = evaluateOrbitalFrame(scene, new Map());
    const chord = frame.systems[0]!.collisions[0]!;
    const midScreen = worldToScreen(chord.mid, IDENTITY_CAMERA);

    // Block the chord's unshifted midpoint with a measured plate rect to force a vertical de-overlap shift.
    const blockingPlate: ReadonlyArray<StarScreenRect> = [
      { x: midScreen.x - 100, y: midScreen.y - 16, w: 200, h: 32 },
    ];
    const layout = computeCollisionPillLayout(
      frame,
      IDENTITY_CAMERA,
      1280,
      720,
      "shared edit",
      blockingPlate,
    );
    expect(layout.pills).toHaveLength(1);
    const pill = layout.pills[0]!;
    expect(Math.abs(pill.rect.y + pill.rect.h / 2 - midScreen.y)).toBeGreaterThanOrEqual(30);

    const liveMock = makeMockCanvasContext();
    paintConstellationLive(liveMock.ctx, 1280, 720, scene, frame, {
      palette: createStarPalette(),
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels: {
        sharedEdit: "shared edit",
        needsYou: "NEEDS YOU",
        paused: "PAUSED",
        failed: "FAILED",
        moreUrgent,
      },
      plateRects: blockingPlate,
      collisionPillLayout: layout,
    });

    const fillCalls = (liveMock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls as Array<
      [string, number, number]
    >;
    const pathCall = fillCalls.find(([text]) => text === "src/shared.ts");
    expect(pathCall).toBeDefined();
    expect(pathCall![2]).toBeCloseTo(pill.rect.y + 19, 1);
  });

  it("suppresses routine ambient Canvas labels on dense (>8) systems and immediately reveals hovered, focused, or selected satellites", () => {
    const t1 = makeThreadShell("t-dense", {
      projectId: "proj-a",
      title: "Dense swarm",
      status: "running",
    });
    const makeSource = (count: number, urgentCount = 0): ConstellationSourceState => ({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }) },
        threadsById: { "t-dense": t1 },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          `s-${i}`,
          makeTelemetryEntry({
            key: `s-${i}`,
            owningThreadId: "t-dense",
            subagentId: `s-${i}`,
            childThreadId: null,
            role: `seat-${String(i).padStart(2, "0")}`,
            title: `Worker ${i}`,
            phase: i < urgentCount ? "failed" : "tool_running",
            ...(i < urgentCount ? { completedAtMs: T0_MS + 100 } : {}),
          }),
        ]),
      ),
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    });

    const labels = {
      sharedEdit: "shared edit",
      needsYou: "NEEDS YOU",
      paused: "PAUSED",
      failed: "FAILED",
      moreUrgent,
    };
    const palette = createStarPalette();

    // <=8 satellites keep normal ambient labels.
    const smallScene = buildConstellationScene(selectConstellationSystems(makeSource(8)), {
      width: 1440,
      height: 820,
    });
    const smallFrame = evaluateOrbitalFrame(smallScene, new Map());
    const smallMock = makeMockCanvasContext();
    paintConstellationLive(smallMock.ctx, 1440, 820, smallScene, smallFrame, {
      palette,
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels,
    });
    const smallTexts = (smallMock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls.map((args) =>
      String(args[0]),
    );
    expect(smallTexts.length).toBeGreaterThan(0);

    // 39 routine working satellites suppress ALL ambient labels even when the system itself is selected/hovered.
    const denseScene = buildConstellationScene(selectConstellationSystems(makeSource(39)), {
      width: 1440,
      height: 820,
    });
    const denseFrame = evaluateOrbitalFrame(denseScene, new Map());
    const suppressedMock = makeMockCanvasContext();
    paintConstellationLive(suppressedMock.ctx, 1440, 820, denseScene, denseFrame, {
      palette,
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: "thread:t-dense",
      selectedThreadId: "t-dense",
      focusedId: null,
      hoveredId: "thread:t-dense",
      hoveredThreadId: "t-dense",
      inspectorPort: null,
      labels,
    });
    expect((suppressedMock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);

    // Hovering, focusing, or selecting a specific satellite immediately draws ONLY its callout label.
    const targetSat = denseScene.systems[0]!.satellites[17]!;
    for (const mode of ["hovered", "focused", "selected"] as const) {
      const mock = makeMockCanvasContext();
      paintConstellationLive(mock.ctx, 1440, 820, denseScene, denseFrame, {
        palette,
        rich: false,
        camera: IDENTITY_CAMERA,
        selectedId: mode === "selected" ? targetSat.id : null,
        selectedThreadId: mode === "selected" ? "t-dense" : null,
        focusedId: mode === "focused" ? targetSat.id : null,
        hoveredId: mode === "hovered" ? targetSat.id : null,
        hoveredThreadId: mode === "hovered" ? "t-dense" : null,
        inspectorPort: null,
        labels,
      });
      const texts = (mock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls.map((args) =>
        String(args[0]),
      );
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain(targetSat.shortLabel);
    }

    // Compact urgent callouts stay visible when <=4 failed/needs_you exist on a dense system.
    const urgentDenseScene = buildConstellationScene(
      selectConstellationSystems(makeSource(15, 2)),
      { width: 1440, height: 820 },
    );
    const urgentDenseFrame = evaluateOrbitalFrame(urgentDenseScene, new Map());
    const urgentMock = makeMockCanvasContext();
    paintConstellationLive(urgentMock.ctx, 1440, 820, urgentDenseScene, urgentDenseFrame, {
      palette,
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels,
    });
    const urgentTexts = (urgentMock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls.map(
      (args) => String(args[0]),
    );
    expect(urgentTexts).toHaveLength(2);
    expect(urgentTexts.every((text) => text.includes("FAILED"))).toBe(true);
  });

  it("enhances Overdrive comet wakes with longer trails and multi-stop glow heads while scaling dense swarm dots compactly", () => {
    const t1 = makeThreadShell("t-trail", {
      projectId: "proj-a",
      title: "Trail polish",
      status: "running",
    });
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }) },
        threadsById: { "t-trail": t1 },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {
        s1: makeTelemetryEntry({
          key: "s1",
          owningThreadId: "t-trail",
          subagentId: "s1",
          childThreadId: null,
          title: "runner",
          phase: "tool_running",
        }),
      },
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    const scene = buildConstellationScene(selectConstellationSystems(source), {
      width: 1280,
      height: 720,
    });
    const frame = evaluateOrbitalFrame(scene, new Map());
    const labels = {
      sharedEdit: "shared edit",
      needsYou: "NEEDS YOU",
      paused: "PAUSED",
      failed: "FAILED",
      moreUrgent,
    };

    const tacticalMock = makeMockCanvasContext();
    paintConstellationLive(tacticalMock.ctx, 1280, 720, scene, frame, {
      palette: createStarPalette(),
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels,
    });

    const overdriveMock = makeMockCanvasContext();
    paintConstellationLive(overdriveMock.ctx, 1280, 720, scene, frame, {
      palette: createStarPalette(),
      rich: true,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels,
    });

    const sat = frame.systems[0]!.satellites[0]!;
    const wakeMaxEnd = (mock: ReturnType<typeof makeMockCanvasContext>) => {
      const arcs = (mock.ctx.arc as ReturnType<typeof vi.fn>).mock.calls as Array<
        [number, number, number, number, number]
      >;
      return Math.max(
        ...arcs
          .filter(
            ([, , radius, start, end]) =>
              Math.abs(radius - sat.mark.orbitRadius) < 0.1 && end - start < 1,
          )
          .map(([, , , , end]) => end - sat.angleRad),
      );
    };
    // Overdrive trail spans further along the orbit and adds outer ribbon + head filament arcs.
    expect(wakeMaxEnd(overdriveMock)).toBeGreaterThan(wakeMaxEnd(tacticalMock) * 1.2);
    expect((overdriveMock.ctx.arc as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(
      (tacticalMock.ctx.arc as ReturnType<typeof vi.fn>).mock.calls.length,
    );
    // Multi-stop glow head adds extra gradient color stops in Overdrive.
    const tacticalGradStops = (
      (tacticalMock.ctx.createRadialGradient as ReturnType<typeof vi.fn>).mock.results[0]!
        .value as {
        addColorStop: ReturnType<typeof vi.fn>;
      }
    ).addColorStop.mock.calls.length;
    const overdriveGradStops = (
      (overdriveMock.ctx.createRadialGradient as ReturnType<typeof vi.fn>).mock.results[0]!
        .value as {
        addColorStop: ReturnType<typeof vi.fn>;
      }
    ).addColorStop.mock.calls.length;
    expect(overdriveGradStops).toBeGreaterThan(tacticalGradStops);

    // Dense 39-agent swarm uses compact jewel-like ~4.5px dots instead of 6.4px.
    const denseSource: ConstellationSourceState = {
      ...source,
      subagentTelemetryByKey: Object.fromEntries(
        Array.from({ length: 39 }, (_, i) => [
          `d-${i}`,
          makeTelemetryEntry({
            key: `d-${i}`,
            owningThreadId: "t-trail",
            subagentId: `d-${i}`,
            childThreadId: null,
            title: `Swarm ${i}`,
            phase: "tool_running",
          }),
        ]),
      ),
    };
    const denseScene = buildConstellationScene(selectConstellationSystems(denseSource), {
      width: 1440,
      height: 820,
    });
    const denseFrame = evaluateOrbitalFrame(denseScene, new Map());
    const denseMock = makeMockCanvasContext();
    paintConstellationLive(denseMock.ctx, 1440, 820, denseScene, denseFrame, {
      palette: createStarPalette(),
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels,
    });
    const firstDensePt = denseFrame.systems[0]!.satellites[0]!.point;
    const dotRadii = (
      (denseMock.ctx.arc as ReturnType<typeof vi.fn>).mock.calls as Array<
        [number, number, number, number, number]
      >
    )
      .filter(
        ([x, y, r]) =>
          Math.abs(x - firstDensePt.x) < 0.1 && Math.abs(y - firstDensePt.y) < 0.1 && r < 10,
      )
      .map(([, , r]) => r);
    // Compact outer casing radius is 4.5 + 1.5 = 6.0 (vs 6.4 + 2 = 8.4 in non-dense mode).
    expect(Math.max(...dotRadii)).toBeCloseTo(6, 1);
  });

  it("paints top 4 urgent callouts (failed > needs_you > paused) plus +2 urgent badge during a 6-urgent 39-agent storm, and renders full mark.label on interaction", () => {
    const t1 = makeThreadShell("t-storm", {
      projectId: "proj-a",
      title: "Failure storm",
      status: "running",
    });
    const entries: Record<string, ReturnType<typeof makeTelemetryEntry>> = {
      "f-1": makeTelemetryEntry({
        key: "f-1",
        owningThreadId: "t-storm",
        subagentId: "f-1",
        childThreadId: null,
        role: "fail-alpha",
        title: "Alpha crash",
        phase: "failed",
        updatedAtMs: T0_MS + 400,
        completedAtMs: T0_MS + 400,
      }),
      "f-2": makeTelemetryEntry({
        key: "f-2",
        owningThreadId: "t-storm",
        subagentId: "f-2",
        childThreadId: null,
        role: "fail-beta",
        title: "Beta crash",
        phase: "failed",
        updatedAtMs: T0_MS + 300,
        completedAtMs: T0_MS + 300,
      }),
      "n-1": makeTelemetryEntry({
        key: "n-1",
        owningThreadId: "t-storm",
        subagentId: "n-1",
        childThreadId: null,
        role: "need-alpha",
        title: "Approve migration",
        phase: "awaiting_approval",
        updatedAtMs: T0_MS + 250,
      }),
      "n-2": makeTelemetryEntry({
        key: "n-2",
        owningThreadId: "t-storm",
        subagentId: "n-2",
        childThreadId: null,
        role: "need-beta",
        title: "Approve deploy",
        phase: "awaiting_approval",
        updatedAtMs: T0_MS + 200,
      }),
      "p-1": makeTelemetryEntry({
        key: "p-1",
        owningThreadId: "t-storm",
        subagentId: "p-1",
        childThreadId: null,
        role: "pause-alpha",
        title: "Paused one",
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
        updatedAtMs: T0_MS + 150,
      }),
      "p-2": makeTelemetryEntry({
        key: "p-2",
        owningThreadId: "t-storm",
        subagentId: "p-2",
        childThreadId: null,
        role: "pause-beta",
        title: "Paused two",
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
    };
    // 33 routine workers sharing identical "reviewer" role with distinct titles to test full mark.label on interaction.
    for (let i = 0; i < 33; i += 1) {
      entries[`w-${i}`] = makeTelemetryEntry({
        key: `w-${i}`,
        owningThreadId: "t-storm",
        subagentId: `w-${i}`,
        childThreadId: null,
        role: "reviewer",
        title: `Shard audit #${i}`,
        phase: "tool_running",
      });
    }
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }) },
        threadsById: { "t-storm": t1 },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: entries,
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    const scene = buildConstellationScene(selectConstellationSystems(source), {
      width: 1440,
      height: 820,
    });
    const frame = evaluateOrbitalFrame(scene, new Map());
    const labels = {
      sharedEdit: "shared edit",
      needsYou: "NEEDS YOU",
      paused: "PAUSED",
      failed: "FAILED",
      moreUrgent,
    };

    // 1. Ambient failure storm: top 4 urgent (2 failed + 2 needs_you) ALWAYS paint plus "+2 urgent" badge.
    const stormMock = makeMockCanvasContext();
    paintConstellationLive(stormMock.ctx, 1440, 820, scene, frame, {
      palette: createStarPalette(),
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels,
    });
    const stormTexts = (stormMock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls.map((args) =>
      String(args[0]),
    );
    expect(stormTexts).toHaveLength(5);
    expect(stormTexts.some((text) => text.includes("fail-alpha") && text.includes("FAILED"))).toBe(
      true,
    );
    expect(stormTexts.some((text) => text.includes("fail-beta") && text.includes("FAILED"))).toBe(
      true,
    );
    expect(
      stormTexts.some((text) => text.includes("need-alpha") && text.includes("NEEDS YOU")),
    ).toBe(true);
    expect(
      stormTexts.some((text) => text.includes("need-beta") && text.includes("NEEDS YOU")),
    ).toBe(true);
    expect(stormTexts.some((text) => text.includes("pause-"))).toBe(false);
    expect(stormTexts).toContain("+2 urgent");

    // 2. Hovering, keyboard-focusing, or selecting identical-role satellites renders FULL mark.label.
    const targetA = scene.systems[0]!.satellites.find((s) => s.node.agent.subagentId === "w-7")!;
    const targetB = scene.systems[0]!.satellites.find((s) => s.node.agent.subagentId === "w-19")!;
    expect(targetA.shortLabel).toBe("reviewer");
    expect(targetB.shortLabel).toBe("reviewer");
    expect(targetA.label).toBe("reviewer · Shard audit #7");
    expect(targetB.label).toBe("reviewer · Shard audit #19");

    for (const mode of ["hovered", "focused", "selected"] as const) {
      const mockA = makeMockCanvasContext();
      paintConstellationLive(mockA.ctx, 1440, 820, scene, frame, {
        palette: createStarPalette(),
        rich: false,
        camera: IDENTITY_CAMERA,
        selectedId: mode === "selected" ? targetA.id : null,
        selectedThreadId: mode === "selected" ? "t-storm" : null,
        focusedId: mode === "focused" ? targetA.id : null,
        hoveredId: mode === "hovered" ? targetA.id : null,
        hoveredThreadId: mode === "hovered" ? "t-storm" : null,
        inspectorPort: null,
        labels,
      });
      const textsA = (mockA.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls.map((args) =>
        String(args[0]),
      );
      expect(textsA.some((text) => text.includes(targetA.label))).toBe(true);

      const mockB = makeMockCanvasContext();
      paintConstellationLive(mockB.ctx, 1440, 820, scene, frame, {
        palette: createStarPalette(),
        rich: false,
        camera: IDENTITY_CAMERA,
        selectedId: mode === "selected" ? targetB.id : null,
        selectedThreadId: mode === "selected" ? "t-storm" : null,
        focusedId: mode === "focused" ? targetB.id : null,
        hoveredId: mode === "hovered" ? targetB.id : null,
        hoveredThreadId: mode === "hovered" ? "t-storm" : null,
        inspectorPort: null,
        labels,
      });
      const textsB = (mockB.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls.map((args) =>
        String(args[0]),
      );
      expect(textsB.some((text) => text.includes(targetB.label))).toBe(true);
    }
  });

  it("scales star plates proportionally across zoomed-out views and keeps northern plates clear of southern orbiting callouts", () => {
    const tNorth = makeThreadShell("hbt-v043", {
      projectId: "proj-b",
      title: "HOBOTNICA.V.0.4.3",
      status: "running",
      createdAt: T0,
    });
    const tSouth = makeThreadShell("hbt-quick", {
      projectId: "proj-b",
      title: "HOBOTNICA-QUICK-WINS",
      status: "waiting",
      createdAt: "2026-11-27T10:01:00.000Z",
    });
    const tVoice = makeThreadShell("hbt-voice", {
      projectId: "proj-b",
      title: "HOBOTNICA-VOICE",
      status: "running",
      createdAt: "2026-11-27T10:02:00.000Z",
    });
    const tPharos = makeThreadShell("pharos-perf", {
      projectId: "proj-c",
      title: "PHAROS-PERF",
      status: "waiting",
      createdAt: "2026-11-27T10:03:00.000Z",
    });
    const tClaude = makeThreadShell("claude-perf", {
      projectId: "proj-a",
      title: "CLAUDEVILLE-PERF",
      status: "running",
      createdAt: "2026-11-27T10:04:00.000Z",
    });
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-a": makeProject({ id: "proj-a", title: "claudeville" }),
          "proj-b": makeProject({ id: "proj-b", title: "hobotnica" }),
          "proj-c": makeProject({ id: "proj-c", title: "pharos" }),
        },
        threadsById: {
          "hbt-v043": tNorth,
          "hbt-quick": tSouth,
          "hbt-voice": tVoice,
          "pharos-perf": tPharos,
          "claude-perf": tClaude,
        },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {
        q1: makeTelemetryEntry({
          key: "q1",
          owningThreadId: "hbt-quick",
          subagentId: "t12",
          childThreadId: null,
          title: "Implement T1.2, T1.3, T1.4",
          phase: "tool_running",
        }),
        q2: makeTelemetryEntry({
          key: "q2",
          owningThreadId: "hbt-quick",
          subagentId: "t17",
          childThreadId: null,
          title: "Implement T1.7 background",
          phase: "tool_running",
        }),
        q3: makeTelemetryEntry({
          key: "q3",
          owningThreadId: "hbt-quick",
          subagentId: "t11",
          childThreadId: null,
          title: "Implement T1.1 SQLite",
          phase: "tool_running",
        }),
      },
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider(), makeProvider()],
    };

    const scene = buildConstellationScene(selectConstellationSystems(source), {
      width: 1440,
      height: 820,
    });
    const fit = computeFitCamera(scene, 1440, 820);

    // Rotate hbt-quick's ring so its first satellite sits straight north (12 o'clock, -PI/2).
    const quickSys = scene.systems.find((s) => s.threadId === "hbt-quick")!;
    const topSat = quickSys.satellites[0]!;
    const offsets = new Map([
      [`shell:hbt-quick:${topSat.shellIndex}`, -Math.PI / 2 - topSat.baseAngleRad],
    ]);
    const frame = evaluateOrbitalFrame(scene, offsets);

    const plateRects: StarScreenRect[] = scene.systems.map((sys) => {
      const p = computeStarPlatePlacement(sys, fit, 1440, 820);
      return { x: p.x, y: p.y, w: p.width, h: 120 * p.scale };
    });
    const pillLayout = computeCollisionPillLayout(frame, fit, 1440, 820, "shared edit", plateRects);
    const callouts = computeSatelliteCalloutLayout(scene, frame, fit, 1440, 820, pillLayout, {
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      labels: {
        needsYou: "NEEDS YOU",
        paused: "PAUSED",
        failed: "FAILED",
        moreUrgent,
      },
    });

    // Every satellite callout stays strictly disjoint from every orchestrator plate rect.
    expect(callouts.callouts.length).toBeGreaterThan(0);
    for (const callout of callouts.callouts) {
      for (const plate of plateRects) {
        const overlaps =
          callout.rect.x < plate.x + plate.w &&
          callout.rect.x + callout.rect.w > plate.x &&
          callout.rect.y < plate.y + plate.h &&
          callout.rect.y + callout.rect.h > plate.y;
        expect(overlaps).toBe(false);
      }
    }

    // Zoomed-out plate scaling remains proportional down to MIN_ZOOM (0.42) so world-footprint ratio stays bounded.
    const atOne = computeStarPlatePlacement(quickSys, { panX: 0, panY: 0, zoom: 1 }, 1440, 820);
    const atThreshold = computeStarPlatePlacement(
      quickSys,
      { panX: 0, panY: 0, zoom: 0.85 },
      1440,
      820,
    );
    const atMinZoom = computeStarPlatePlacement(
      quickSys,
      { panX: 0, panY: 0, zoom: 0.42 },
      1440,
      820,
    );
    expect(atOne.scale).toBe(1);
    expect(atThreshold.scale).toBe(1);
    expect(atMinZoom.scale / 0.42).toBeCloseTo(1 / 0.85, 4);
  });

  it("paints Overdrive attention shockwaves without a polar radar backdrop or sweeping wedge", () => {
    const palette = createStarPalette();
    const tacticalBg = makeMockCanvasContext();
    const overdriveBg = makeMockCanvasContext();
    paintStarfieldBackdrop(tacticalBg.ctx, 1280, 720, IDENTITY_CAMERA, { palette, rich: false });
    paintStarfieldBackdrop(overdriveBg.ctx, 1280, 720, IDENTITY_CAMERA, { palette, rich: true });

    expect((overdriveBg.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
    expect((tacticalBg.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
    expect((overdriveBg.ctx.arc as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(
      (tacticalBg.ctx.arc as ReturnType<typeof vi.fn>).mock.calls.length,
    );

    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "p-od": makeProject({ id: "p-od", title: "Hobotnica" }) },
        threadsById: {
          "t-od": makeThreadShell("t-od", {
            projectId: "p-od",
            title: "War room sweep",
            activeRunId: "run-od",
            status: "running",
          }),
        },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {
        "seat-attn": makeTelemetryEntry({
          key: "seat-attn",
          owningThreadId: "t-od",
          subagentId: "seat-attn",
          phase: "awaiting_approval",
        }),
      },
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    const scene = buildConstellationScene(selectConstellationSystems(source), {
      width: 1280,
      height: 720,
    });
    const frame = evaluateOrbitalFrame(scene, new Map());

    const tacLive = makeMockCanvasContext();
    const odLive = makeMockCanvasContext();
    const common = {
      palette,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels: {
        sharedEdit: "shared edit",
        needsYou: "NEEDS YOU",
        paused: "PAUSED",
        failed: "FAILED",
        moreUrgent,
      },
    };
    paintConstellationLive(tacLive.ctx, 1280, 720, scene, frame, { ...common, rich: false });
    paintConstellationLive(odLive.ctx, 1280, 720, scene, frame, {
      ...common,
      rich: true,
      timeSec: 1.25,
    });
    // Overdrive adds expanding attention shockwave rings + double orbital strokes, but no radar sweep wedge.
    const odArcCalls = (odLive.ctx.arc as ReturnType<typeof vi.fn>).mock.calls;
    const tacArcCalls = (tacLive.ctx.arc as ReturnType<typeof vi.fn>).mock.calls;
    expect(odArcCalls.length).toBeGreaterThan(tacArcCalls.length + 2);
    const sweepR = Math.min(1280, 720) * 0.43;
    const radarWedgeArcs = odArcCalls.filter(
      ([x, y, r]) =>
        Math.abs(x - 640) < 0.5 && Math.abs(y - 360) < 0.5 && Math.abs(r - sweepR) < 0.5,
    );
    expect(radarWedgeArcs).toHaveLength(0);
  });

  it("renders circularly clipped pixel-art CoS portraits on Tier 1 and Tier 2 star cores while keeping Tier 3 on favicons across Canvas and SVG", () => {
    const palette = createStarPalette();
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-hq": makeProject({
            id: "proj-hq",
            title: "hq",
            workspaceRoot: "/home/user/git/hq",
          }),
          "proj-cv": makeProject({
            id: "proj-cv",
            title: "claude-ville",
            workspaceRoot: "/home/user/git/claude-ville",
          }),
          "proj-reg": makeProject({
            id: "proj-reg",
            title: "hobotnica",
            workspaceRoot: "/home/user/git/hobotnica",
          }),
        },
        threadsById: {
          "t-global": makeThreadShell("t-global", {
            projectId: "proj-hq",
            title: "ROGER",
            chiefOfStaffScope: "global",
            status: "running",
          }),
          "t-project": makeThreadShell("t-project", {
            projectId: "proj-cv",
            title: "CoS-CLAUDEVILLE",
            chiefOfStaffScope: "project",
            status: "running",
          }),
          "t-regular": makeThreadShell("t-regular", {
            projectId: "proj-reg",
            title: "Regular Orchestrator",
            status: "running",
          }),
        },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {},
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    const scene = buildConstellationScene(selectConstellationSystems(source), {
      width: 1280,
      height: 720,
    });
    const frame = evaluateOrbitalFrame(scene, new Map());
    const globalSys = scene.systems.find((sys) => sys.threadId === "t-global")!;
    const projectSys = scene.systems.find((sys) => sys.threadId === "t-project")!;
    const regularSys = scene.systems.find((sys) => sys.threadId === "t-regular")!;

    const rogerPortrait = { tag: "roger" } as unknown as CanvasImageSource;
    const cosCvPortrait = { tag: "cos-cv" } as unknown as CanvasImageSource;
    const ignoredRegularPortrait = { tag: "ignored-regular" } as unknown as CanvasImageSource;
    const cvFavicon = { tag: "cv-favicon" } as unknown as CanvasImageSource;
    const regFavicon = { tag: "reg-favicon" } as unknown as CanvasImageSource;

    const live = makeMockCanvasContext();
    const smoothingAtDraw: Array<{
      readonly source: CanvasImageSource;
      readonly smoothing: boolean;
      readonly w: number;
      readonly h: number;
      readonly cx: number;
      readonly cy: number;
    }> = [];
    let smoothingStack: Array<boolean> = [];
    (live.ctx as unknown as { imageSmoothingEnabled: boolean }).imageSmoothingEnabled = true;
    const origSave = live.ctx.save;
    const origRestore = live.ctx.restore;
    live.ctx.save = vi.fn(() => {
      smoothingStack.push(live.ctx.imageSmoothingEnabled);
      origSave();
    });
    live.ctx.restore = vi.fn(() => {
      const prev = smoothingStack.pop();
      if (prev !== undefined) live.ctx.imageSmoothingEnabled = prev;
      origRestore();
    });
    live.ctx.drawImage = vi.fn((...args: ReadonlyArray<unknown>) => {
      const [img, dx, dy, dw, dh] = args as [CanvasImageSource, number, number, number, number];
      smoothingAtDraw.push({
        source: img,
        smoothing: live.ctx.imageSmoothingEnabled,
        w: dw,
        h: dh,
        cx: dx + dw / 2,
        cy: dy + dh / 2,
      });
    }) as unknown as CanvasRenderingContext2D["drawImage"];

    const common = {
      palette,
      rich: false,
      camera: IDENTITY_CAMERA,
      selectedId: null,
      selectedThreadId: null,
      focusedId: null,
      hoveredId: null,
      hoveredThreadId: null,
      inspectorPort: null,
      labels: {
        sharedEdit: "shared edit",
        needsYou: "NEEDS YOU",
        paused: "PAUSED",
        failed: "FAILED",
        moreUrgent,
      },
      projectLogos: new Map([
        ["proj-cv", { source: cvFavicon, width: 64, height: 64 }],
        ["proj-reg", { source: regFavicon, width: 64, height: 64 }],
      ]),
      threadPortraits: new Map([
        ["t-global", { source: rogerPortrait, width: 64, height: 64 }],
        ["t-project", { source: cosCvPortrait, width: 64, height: 64 }],
        // Tier 3 entry must be ignored even if supplied.
        ["t-regular", { source: ignoredRegularPortrait, width: 64, height: 64 }],
      ]),
    };

    paintConstellationLive(live.ctx, 1280, 720, scene, frame, common);

    expect(smoothingAtDraw).toHaveLength(3);
    const bySource = new Map(smoothingAtDraw.map((item) => [item.source, item]));
    const rogerDraw = bySource.get(rogerPortrait)!;
    const cosCvDraw = bySource.get(cosCvPortrait)!;
    const regFavDraw = bySource.get(regFavicon)!;
    expect(rogerDraw).toBeDefined();
    expect(cosCvDraw).toBeDefined();
    expect(regFavDraw).toBeDefined();
    expect(bySource.has(ignoredRegularPortrait)).toBe(false);
    expect(bySource.has(cvFavicon)).toBe(false);

    // Pixel-art portraits disable smoothing and fill the full circular clip; Tier 3 favicon keeps smoothing enabled.
    expect(rogerDraw.smoothing).toBe(false);
    expect(cosCvDraw.smoothing).toBe(false);
    expect(regFavDraw.smoothing).toBe(true);
    expect(live.ctx.imageSmoothingEnabled).toBe(true);
    expect(rogerDraw.w).toBeCloseTo((globalSys.coreRadius - 1.5) * 2, 4);
    expect(cosCvDraw.w).toBeCloseTo((projectSys.coreRadius - 1.5) * 2, 4);
    expect(rogerDraw.cx).toBeCloseTo(globalSys.center.x, 4);
    expect(rogerDraw.cy).toBeCloseTo(globalSys.center.y, 4);
    expect(regFavDraw.cx).toBeCloseTo(regularSys.center.x, 4);

    // Throwing portrait draw falls back cleanly to project favicon (Tier 2) or 4-point star (Tier 1) and restores context.
    smoothingStack = [];
    const fallbackLive = makeMockCanvasContext();
    (fallbackLive.ctx as unknown as { imageSmoothingEnabled: boolean }).imageSmoothingEnabled =
      true;
    const fbSave = fallbackLive.ctx.save;
    const fbRestore = fallbackLive.ctx.restore;
    fallbackLive.ctx.save = vi.fn(() => {
      smoothingStack.push(fallbackLive.ctx.imageSmoothingEnabled);
      fbSave();
    });
    fallbackLive.ctx.restore = vi.fn(() => {
      const prev = smoothingStack.pop();
      if (prev !== undefined) fallbackLive.ctx.imageSmoothingEnabled = prev;
      fbRestore();
    });
    const fallbackDrawn: Array<CanvasImageSource> = [];
    fallbackLive.ctx.drawImage = vi.fn((...args: ReadonlyArray<unknown>) => {
      const img = args[0] as CanvasImageSource;
      if (img === rogerPortrait || img === cosCvPortrait) {
        throw new Error("corrupt portrait");
      }
      fallbackDrawn.push(img);
    }) as unknown as CanvasRenderingContext2D["drawImage"];

    paintConstellationLive(fallbackLive.ctx, 1280, 720, scene, frame, common);
    expect(fallbackDrawn).toEqual([cvFavicon, regFavicon]);
    expect(fallbackLive.ctx.imageSmoothingEnabled).toBe(true);
    expect(smoothingStack).toHaveLength(0);

    // SVG tier renders exact parity: circularly clipped pixelated portraits on Tier 1 & 2, favicon on Tier 3.
    const svg = renderToStaticMarkup(
      createElement(ConstellationSvgLayer, {
        scene,
        frame,
        camera: IDENTITY_CAMERA,
        stageWidth: 1280,
        stageHeight: 720,
        selectedId: null,
        selectedThread: null,
        focusedMarkId: null,
        hoveredId: null,
        hoveredThreadId: null,
        labels: common.labels,
        logoUrlsByProjectId: new Map([
          ["proj-cv", "/api/assets/cv.png"],
          ["proj-reg", "/api/assets/reg.png"],
        ]),
        portraitUrlsByThreadId: new Map([
          ["t-global", "/api/claudeville/portrait?chiefOfStaffScope=global&project=hq&size=64"],
          [
            "t-project",
            "/api/claudeville/portrait?chiefOfStaffScope=project&project=claude-ville&size=64",
          ],
          ["t-regular", "/api/claudeville/portrait?threadId=t-regular&size=64"],
        ]),
        collisionPillLayout: computeCollisionPillLayout(
          frame,
          IDENTITY_CAMERA,
          1280,
          720,
          "shared edit",
          [],
        ),
        plateRects: [],
        inspectorPort: null,
        inspectorPortEdge: "left",
      }),
    );
    const doc = new DOMParser().parseFromString(svg, "text/html");
    const svgPortraits = Array.from(
      doc.querySelectorAll<SVGImageElement>('[data-slot="constellation-svg-portrait"]'),
    );
    const svgLogos = Array.from(
      doc.querySelectorAll<SVGImageElement>('[data-slot="constellation-svg-logo"]'),
    );
    expect(svgPortraits).toHaveLength(2);
    expect(svgPortraits.every((el) => el.getAttribute("class") === "syn-star-svg-portrait")).toBe(
      true,
    );
    expect(
      svgPortraits.every((el) => el.getAttribute("preserveAspectRatio") === "xMidYMid slice"),
    ).toBe(true);
    expect(svgPortraits.map((el) => el.getAttribute("href")).sort()).toEqual([
      "/api/claudeville/portrait?chiefOfStaffScope=global&project=hq&size=64",
      "/api/claudeville/portrait?chiefOfStaffScope=project&project=claude-ville&size=64",
    ]);
    // Tier 3 retains its repo favicon and never gets a portrait.
    expect(svgLogos).toHaveLength(1);
    expect(svgLogos[0]?.getAttribute("href")).toBe("/api/assets/reg.png");
    expect(doc.querySelectorAll(".syn-star-svg-emblem")).toHaveLength(0);
  });
});
