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
import { resolveOrbitHighlight } from "./orbitCutaway.ts";
import {
  ORBIT_CREST_LAYERS,
  createOrbitPalette,
  orbitCrestFrame,
  paintOrbitCrestLayer,
  paintOrbitFleet,
  paintOrbitLive,
  paintOrbitShell,
  type OrbitCrestImage,
  type OrbitPaintOptions,
} from "./orbitPainter.ts";
import {
  ORBIT_W,
  buildOrbitScene,
  resolveSceneMarkId,
  traceIds,
  type OrbitScene,
  type OrbitSelection,
  type OrbitSeverity,
} from "./orbitScene.ts";

type Matrix = [number, number, number, number, number, number];

interface Recording {
  readonly ctx: CanvasRenderingContext2D;
  /** Drawing calls in artboard units, each commit with the paint state it used. */
  readonly ops: Array<unknown>;
  /** Device-space extents of every committed stroke and fill, bloom included. */
  readonly extents: Array<{ minX: number; minY: number; maxX: number; maxY: number }>;
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** A 2D context stand-in that records calls and tracks the scale/translate transform. */
function recordingContext(width: number, height: number): Recording {
  const ops: Array<unknown> = [];
  const extents: Recording["extents"] = [];
  const stack: Array<Matrix> = [];
  let matrix: Matrix = [...IDENTITY];
  let depth = 0;
  let box: { minX: number; minY: number; maxX: number; maxY: number } | null = null;
  const state: Record<string, unknown> = {
    globalCompositeOperation: "source-over",
    globalAlpha: 1,
    shadowBlur: 0,
    lineWidth: 1,
    strokeStyle: "#000",
    fillStyle: "#000",
    canvas: { width, height },
  };
  const scaleOf = () => Math.abs(matrix[0]);
  const include = (x: number, y: number, rx = 0, ry = rx) => {
    const [a, b, c, d, e, f] = matrix;
    const px = a * x + c * y + e;
    const py = b * x + d * y + f;
    const sx = Math.abs(a * rx);
    const sy = Math.abs(d * ry);
    box ??= { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    box.minX = Math.min(box.minX, px - sx);
    box.maxX = Math.max(box.maxX, px + sx);
    box.minY = Math.min(box.minY, py - sy);
    box.maxY = Math.max(box.maxY, py + sy);
  };
  let lineDash = "[]";
  // Only the state a commit reads is compared; leftovers from earlier strokes cannot change pixels.
  const commit = (name: "stroke" | "fill" | "fillRect", pad: number) => {
    const fill = state.fillStyle;
    const blur = Number(state.shadowBlur);
    ops.push([
      name,
      state.globalCompositeOperation,
      state.globalAlpha,
      blur,
      blur > 0 ? state.shadowColor : null,
      ...(name === "stroke"
        ? [state.lineWidth, state.strokeStyle, lineDash]
        : [typeof fill === "string" ? fill : "gradient"]),
    ]);
    if (box !== null) {
      extents.push({
        minX: box.minX - pad - blur,
        minY: box.minY - pad - blur,
        maxX: box.maxX + pad + blur,
        maxY: box.maxY + pad + blur,
      });
    }
  };
  const methods: Record<string, (...args: Array<number>) => unknown> = {
    setTransform: (...m) => {
      matrix = [m[0]!, m[1]!, m[2]!, m[3]!, m[4]!, m[5]!];
    },
    save: () => {
      stack.push([...matrix]);
      depth += 1;
      ops.push(["save"]);
    },
    restore: () => {
      matrix = stack.pop() ?? [...IDENTITY];
      depth -= 1;
      ops.push(["restore"]);
    },
    translate: (x, y) => {
      matrix = [
        matrix[0],
        matrix[1],
        matrix[2],
        matrix[3],
        matrix[4] + matrix[0] * x! + matrix[2] * y!,
        matrix[5] + matrix[1] * x! + matrix[3] * y!,
      ];
      // The crest's lift is applied once per layer; nested translates are geometry.
      if (depth > 0) ops.push(["translate", x, y]);
    },
    scale: (x, y) => {
      matrix = [
        matrix[0] * x!,
        matrix[1] * x!,
        matrix[2] * y!,
        matrix[3] * y!,
        matrix[4],
        matrix[5],
      ];
      ops.push(["scale", x, y]);
    },
    beginPath: () => {
      box = null;
      ops.push(["beginPath"]);
    },
    moveTo: (x, y) => {
      include(x!, y!);
      ops.push(["moveTo", x, y]);
    },
    lineTo: (x, y) => {
      include(x!, y!);
      ops.push(["lineTo", x, y]);
    },
    closePath: () => ops.push(["closePath"]),
    quadraticCurveTo: (...p) => {
      include(p[0]!, p[1]!);
      include(p[2]!, p[3]!);
      ops.push(["quadraticCurveTo", ...p]);
    },
    bezierCurveTo: (...p) => {
      for (let index = 0; index < 6; index += 2) include(p[index]!, p[index + 1]!);
      ops.push(["bezierCurveTo", ...p]);
    },
    arc: (x, y, r, ...rest) => {
      include(x!, y!, r!);
      ops.push(["arc", x, y, r, ...rest]);
    },
    ellipse: (x, y, rx, ry, ...rest) => {
      include(x!, y!, rx!, ry!);
      ops.push(["ellipse", x, y, rx, ry, ...rest]);
    },
    stroke: () => commit("stroke", (Number(state.lineWidth) / 2) * scaleOf()),
    fill: () => commit("fill", 0),
    clip: () => ops.push(["clip"]),
    fillRect: (x, y, w, h) => {
      box = null;
      include(x!, y!);
      include(x! + w!, y! + h!);
      ops.push(["fillRect", x, y, w, h]);
      commit("fillRect", 0);
      box = null;
    },
    clearRect: () => {},
    setLineDash: (...args) => {
      lineDash = JSON.stringify(args);
    },
    fillText: () => {},
    drawImage: (...args) => {
      ops.push(["drawImage", state.globalCompositeOperation, [...matrix], args[1], args[2]]);
    },
    createLinearGradient: (...args) => {
      ops.push(["linear", ...args]);
      return { addColorStop: (offset: number, color: string) => ops.push(["stop", offset, color]) };
    },
    createRadialGradient: (...args) => {
      ops.push(["gradient", ...args]);
      return { addColorStop: (offset: number, color: string) => ops.push(["stop", offset, color]) };
    },
  };
  const ctx = new Proxy(state, {
    get: (target, key) =>
      typeof key === "string" && key in methods ? methods[key] : target[key as string],
    set: (target, key, value) => {
      target[key as string] = value;
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops, extents };
}

const palette = createOrbitPalette();
const emptyScene = (severity: OrbitSeverity) => ({
  ...buildOrbitScene([], { seatBudget: 24, scale: 1, selection: null }),
  severity,
});
const options = (rich: boolean, pixelScale = 1): OrbitPaintOptions => ({
  palette,
  pixelScale,
  rich,
});

it("feathers the static shell in both dimensions before the independent live layer", () => {
  const { ctx, ops } = recordingContext(1500, 1110);
  paintOrbitShell(ctx, options(false, 1.5));
  expect(ops.slice(-14)).toEqual([
    ["linear", 0, 0, 1500, 0],
    ["stop", 0, "transparent"],
    ["stop", 0.08, "black"],
    ["stop", 0.92, "black"],
    ["stop", 1, "transparent"],
    ["fillRect", 0, 0, 1500, 1110],
    ["fillRect", "destination-in", 1, 0, null, "gradient"],
    ["linear", 0, 0, 0, 1110],
    ["stop", 0, "transparent"],
    ["stop", 0.04, "black"],
    ["stop", 0.94, "black"],
    ["stop", 1, "transparent"],
    ["fillRect", 0, 0, 1500, 1110],
    ["fillRect", "destination-in", 1, 0, null, "gradient"],
  ]);
  expect(ctx.globalCompositeOperation).toBe("source-over");
});

describe("orbit crest layers", () => {
  const cases: ReadonlyArray<[boolean, OrbitSeverity]> = [
    [false, "attention"],
    [true, "failed"],
    [false, "quiet"],
    [true, "active"],
  ];

  it.each(cases)(
    "rich %s layers repeat the inline %s crest stroke for stroke",
    (rich, severity) => {
      const inline = recordingContext(1000, 740);
      paintOrbitLive(inline.ctx, emptyScene(severity), {
        ...options(rich),
        selectedId: null,
        trace: new Set(),
      });
      const layered: Array<unknown> = [];
      for (const { layer } of ORBIT_CREST_LAYERS) {
        const frame = orbitCrestFrame(1);
        const surface = recordingContext(frame.width, frame.height);
        paintOrbitCrestLayer(surface.ctx, layer, severity, options(rich));
        layered.push(...surface.ops);
      }
      expect(inline.ops.length).toBeGreaterThan(500);
      expect(layered).toEqual(inline.ops);
    },
  );

  it.each([1, 1.7, 2])("crest at scale %s stays inside its integral frame", (pixelScale) => {
    const frame = orbitCrestFrame(pixelScale);
    expect([frame.x, frame.y, frame.width, frame.height].every(Number.isInteger)).toBe(true);
    for (const { layer } of ORBIT_CREST_LAYERS) {
      const surface = recordingContext(frame.width, frame.height);
      paintOrbitCrestLayer(surface.ctx, layer, "attention", options(true, pixelScale));
      expect(surface.extents.length).toBeGreaterThan(0);
      for (const extent of surface.extents) {
        expect(extent.minX).toBeGreaterThanOrEqual(0);
        expect(extent.minY).toBeGreaterThanOrEqual(0);
        expect(extent.maxX).toBeLessThanOrEqual(frame.width);
        expect(extent.maxY).toBeLessThanOrEqual(frame.height);
      }
    }
  });

  it("a live repaint blits cached layers 1:1 instead of redrawing the crest", () => {
    const frame = orbitCrestFrame(1.25);
    const crest: OrbitCrestImage = {
      frame,
      layers: ORBIT_CREST_LAYERS.map(({ layer, composite }) => ({
        image: { layer } as unknown as CanvasImageSource,
        composite,
      })),
    };
    const live = recordingContext(1250, 925);
    paintOrbitLive(live.ctx, emptyScene("active"), {
      ...options(false, 1.25),
      selectedId: null,
      trace: new Set(),
      crest,
    });
    expect(live.ops.filter((op) => (op as Array<unknown>)[0] === "quadraticCurveTo")).toEqual([]);
    expect(live.ops.filter((op) => (op as Array<unknown>)[0] === "drawImage")).toEqual([
      ["drawImage", "lighter", IDENTITY, frame.x, frame.y],
      ["drawImage", "source-over", IDENTITY, frame.x, frame.y],
      ["drawImage", "lighter", IDENTITY, frame.x, frame.y],
    ]);
  });
});

function buildFleetScene(
  projectCount: number,
  seatCount: number,
  selection: OrbitSelection | null = null,
): OrbitScene {
  const projects = Array.from({ length: projectCount }, (_, index) =>
    makeProject({
      id: `proj-${String(index).padStart(2, "0")}`,
      title: `Project ${index}`,
      workspaceRoot: `/repo/p${index}`,
    }),
  );
  const threads = projects.map((project) =>
    makeNavThread(`thread-${project.id}`, project.id, {
      title: `Thread ${project.id}`,
      status: "running",
      activityRunStatus: "running",
      activeRunId: `run-${project.id}`,
    }),
  );
  const telemetry = Array.from({ length: seatCount }, (_, index) =>
    makeTelemetryEntry(
      {
        key: `seat-${index}`,
        subagentId: `seat-${index}`,
        owningThreadId: threads[index % threads.length]!.id,
        phase: index === 0 ? "awaiting_approval" : "tool_running",
      },
      T0_MS,
    ),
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
  return buildOrbitScene(selectConstellationClusters(source, {}), {
    seatBudget: 24,
    scale: 1,
    selection,
  });
}

describe("orbit cutaway, filament, density and theme painting", () => {
  it("paints the luminous cutaway and a crisp white filament terminating at the right edge for a selected seat", () => {
    const selection: OrbitSelection = {
      kind: "seat",
      threadId: "thread-proj-00",
      taskId: "thread-proj-00/seat-0",
    };
    const scene = buildFleetScene(3, 5, selection);
    const selectedId = resolveSceneMarkId(scene, selection);
    const trace = traceIds(scene, selectedId);
    const live = recordingContext(1000, 740);
    const crest: OrbitCrestImage = {
      frame: orbitCrestFrame(1),
      layers: ORBIT_CREST_LAYERS.map(({ layer, composite }) => ({
        image: { layer } as unknown as CanvasImageSource,
        composite,
      })),
    };

    paintOrbitLive(live.ctx, scene, {
      ...options(false),
      selectedId,
      trace,
      crest,
      paneSlots: { "thread-proj-00": 2 },
    });

    const whiteStrokes = live.ops.filter(
      (op) => Array.isArray(op) && op[0] === "stroke" && op[6] === "rgb(255,255,255)",
    );
    expect(whiteStrokes.length).toBeGreaterThanOrEqual(3);
    // Filament terminates cleanly at the right edge of the 1000-unit artboard.
    const maxX = Math.max(...live.extents.map((extent) => extent.maxX));
    expect(maxX).toBeGreaterThanOrEqual(ORBIT_W - 1);
  });

  it("draws no cutaway or right-edge filament when seat ownership is unresolved", () => {
    const base = buildFleetScene(2, 2);
    const seatId = base.seats[0]!.id;
    const orphaned: OrbitScene = { ...base, threads: [] };
    const highlight = resolveOrbitHighlight(orphaned, seatId, new Set([seatId]));
    const live = recordingContext(1000, 740);
    const crest: OrbitCrestImage = {
      frame: orbitCrestFrame(1),
      layers: ORBIT_CREST_LAYERS.map(({ layer, composite }) => ({
        image: { layer } as unknown as CanvasImageSource,
        composite,
      })),
    };

    paintOrbitLive(live.ctx, orphaned, {
      ...options(false),
      selectedId: seatId,
      trace: new Set([seatId]),
      highlight,
      crest,
    });

    const whiteStrokes = live.ops.filter(
      (op) => Array.isArray(op) && op[0] === "stroke" && op[6] === "rgb(255,255,255)",
    );
    expect(whiteStrokes).toEqual([]);
  });

  it("reduces decorative strokes in crowded 20-project / 100-seat fleets while keeping sector cavities in sparse fleets", () => {
    const sparse = buildFleetScene(3, 1);
    const sparseSurface = recordingContext(1000, 740);
    paintOrbitFleet(sparseSurface.ctx, sparse, options(false));
    expect(sparseSurface.ops.length).toBeGreaterThan(80);

    const crowded = buildFleetScene(20, 100);
    const crowdedNormal = recordingContext(1000, 740);
    const crowdedTrimmed = recordingContext(1000, 740);
    paintOrbitFleet(crowdedNormal.ctx, crowded, { ...options(false), density: "normal" });
    paintOrbitFleet(crowdedTrimmed.ctx, crowded, { ...options(false), density: "crowded" });
    expect(crowdedTrimmed.ops.length).toBeLessThan(crowdedNormal.ops.length);
  });

  it("re-tints cutaway and sector colors with active CSS theme tokens while keeping the seat trace white", () => {
    const selection: OrbitSelection = {
      kind: "seat",
      threadId: "thread-proj-00",
      taskId: "thread-proj-00/seat-0",
    };
    const scene = buildFleetScene(3, 3, selection);
    const selectedId = resolveSceneMarkId(scene, selection);
    const trace = traceIds(scene, selectedId);
    const crest: OrbitCrestImage = {
      frame: orbitCrestFrame(1),
      layers: ORBIT_CREST_LAYERS.map(({ layer, composite }) => ({
        image: { layer } as unknown as CanvasImageSource,
        composite,
      })),
    };

    const nightrunner = recordingContext(1000, 740);
    paintOrbitLive(nightrunner.ctx, scene, {
      palette: createOrbitPalette(),
      pixelScale: 1,
      rich: false,
      selectedId,
      trace,
      crest,
    });

    const obsidian = recordingContext(1000, 740);
    paintOrbitLive(obsidian.ctx, scene, {
      palette: createOrbitPalette({
        cyan: { r: 109, g: 176, b: 244 },
        brand: { r: 162, g: 142, b: 232 },
        amber: { r: 235, g: 179, b: 83 },
        rose: { r: 237, g: 116, b: 115 },
        mint: { r: 76, g: 201, b: 143 },
      }),
      pixelScale: 1,
      rich: false,
      selectedId,
      trace,
      crest,
    });

    expect(obsidian.ops).not.toEqual(nightrunner.ops);
    expect(
      obsidian.ops.some(
        (op) => Array.isArray(op) && op[0] === "stroke" && op[6] === "rgb(255,255,255)",
      ),
    ).toBe(true);
  });
});
