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
} from "../../../testUtils/cockpitFixtures.ts";
import {
  createStarPalette,
  paintConstellationLive,
  paintStarfieldBackdrop,
  parseCssColor,
  resolveBackingScale,
  screenToWorld,
  worldToScreen,
  type StarCamera,
} from "./constellationPainter.ts";

const IDENTITY_CAMERA: StarCamera = { panX: 0, panY: 0, zoom: 1 };
import { buildConstellationScene, evaluateOrbitalFrame } from "./constellationScene.ts";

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
    clearRect: vi.fn(() => calls.push("clearRect")),
    fillRect: vi.fn(() => calls.push("fillRect")),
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
      paneSlots: { t1: 1 },
      inspectorPort: { x: 920, y: 260 },
      labels: {
        sharedEdit: "shared edit",
        needsYou: "NEEDS YOU",
        paused: "PAUSED",
        failed: "FAILED",
      },
    });

    const drawnTexts = (liveMock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls.map(
      (args) => args[0],
    );
    expect(drawnTexts).toContain("Refactor auth");
    expect(drawnTexts).toContain("[fire-sharker]");
    expect(drawnTexts).toContain("shared edit");
    expect(drawnTexts).toContain("01");
  });

  it("places star title plates clear of satellites and preserves urgent Serbian callouts across zoom limits", () => {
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
    const sat = scene.systems[0]!.satellites[0]!;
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
        paneSlots: {},
        inspectorPort: null,
        labels: {
          sharedEdit: "заједничка измена",
          needsYou: "ЧЕКА НА ВАС",
          paused: "ПАУЗИРАНО",
          failed: "НЕУСПЕХ",
        },
      });

      const fillCalls = (liveMock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls as Array<
        [string, number, number]
      >;
      const titleCall = fillCalls.find(([text]) => text.startsWith("Very long"));
      const calloutCall = fillCalls.find(([text]) => text.includes("ЧЕКА НА ВАС"));
      expect(titleCall).toBeDefined();
      expect(calloutCall).toBeDefined();

      // Title plate must stay locked below the orbit and never cover the satellite's projected center.
      const satScreen = worldToScreen(satWorld, camera);
      const [titleText, tx, ty] = titleCall!;
      const titleW = titleText.length * 6.5;
      const overlapsSat =
        satScreen.x >= tx - 6 &&
        satScreen.x <= tx + titleW + 6 &&
        satScreen.y >= ty - 14 &&
        satScreen.y <= ty + 20;
      expect(overlapsSat).toBe(false);
    }

    // Sweeping the satellite across a full 360-degree orbit must never move the session title plate.
    const positions = new Set<string>();
    const sys = scene.systems[0]!;
    const centerScreen = worldToScreen(sys.center, IDENTITY_CAMERA);
    const outerRingBottom = centerScreen.y + sys.shellRadii[0]!;
    for (let step = 0; step < 12; step += 1) {
      const angleOffset = (step / 12) * Math.PI * 2;
      const sweptFrame = evaluateOrbitalFrame(scene, new Map([[sat.id, angleOffset]]));
      const mock = makeMockCanvasContext();
      paintConstellationLive(mock.ctx, 1280, 720, scene, sweptFrame, {
        palette,
        rich: false,
        camera: IDENTITY_CAMERA,
        selectedId: null,
        selectedThreadId: null,
        focusedId: null,
        hoveredId: null,
        hoveredThreadId: null,
        paneSlots: {},
        inspectorPort: null,
        labels: {
          sharedEdit: "shared edit",
          needsYou: "NEEDS YOU",
          paused: "PAUSED",
          failed: "FAILED",
        },
      });
      const fillCalls = (mock.ctx.fillText as ReturnType<typeof vi.fn>).mock.calls as Array<
        [string, number, number]
      >;
      const titleCall = fillCalls.find(([text]) => text.startsWith("Very long"))!;
      expect(titleCall[2]).toBeGreaterThan(outerRingBottom);
      positions.add(`${titleCall[1]}:${titleCall[2]}`);
    }
    expect(positions.size).toBe(1);
  });
});
