import { describe, expect, it } from "vite-plus/test";

import {
  createOrbitPalette,
  orbitCrestFrame,
  orbitCrestLayers,
  paintOrbitCrestLayer,
  paintOrbitLive,
  type OrbitCrestImage,
  type OrbitPaintOptions,
} from "./orbitPainter.ts";
import { buildOrbitScene, type OrbitSeverity, type OrbitVariant } from "./orbitScene.ts";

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
const emptyScene = (variant: OrbitVariant, severity: OrbitSeverity) => ({
  ...buildOrbitScene([], { variant, seatBudget: 24, scale: 1, selection: null }),
  severity,
});
const options = (variant: OrbitVariant, rich: boolean, pixelScale = 1): OrbitPaintOptions => ({
  variant,
  palette,
  pixelScale,
  rich,
});

describe("orbit crest layers", () => {
  const cases: ReadonlyArray<[OrbitVariant, boolean, OrbitSeverity]> = [
    ["holo", false, "attention"],
    ["holo", true, "failed"],
    ["flat", false, "quiet"],
    ["flat", true, "active"],
  ];

  it.each(cases)(
    "%s (rich %s) layers repeat the inline crest stroke for stroke",
    (variant, rich, severity) => {
      const inline = recordingContext(1000, 740);
      paintOrbitLive(inline.ctx, emptyScene(variant, severity), {
        ...options(variant, rich),
        selectedId: null,
        trace: new Set(),
      });
      const layered: Array<unknown> = [];
      for (const { layer } of orbitCrestLayers(variant)) {
        const frame = orbitCrestFrame(1);
        const surface = recordingContext(frame.width, frame.height);
        paintOrbitCrestLayer(surface.ctx, layer, severity, options(variant, rich));
        layered.push(...surface.ops);
      }
      expect(inline.ops.length).toBeGreaterThan(500);
      expect(layered).toEqual(inline.ops);
    },
  );

  it.each([
    ["holo", 1],
    ["holo", 1.7],
    ["flat", 1],
    ["flat", 2],
  ] as const)("%s crest at scale %s stays inside its integral frame", (variant, pixelScale) => {
    const frame = orbitCrestFrame(pixelScale);
    expect([frame.x, frame.y, frame.width, frame.height].every(Number.isInteger)).toBe(true);
    for (const { layer } of orbitCrestLayers(variant)) {
      const surface = recordingContext(frame.width, frame.height);
      paintOrbitCrestLayer(surface.ctx, layer, "attention", options(variant, true, pixelScale));
      expect(surface.extents.length).toBeGreaterThan(0);
      for (const extent of surface.extents) {
        expect(extent.minX).toBeGreaterThanOrEqual(0);
        expect(extent.minY).toBeGreaterThanOrEqual(0);
        expect(extent.maxX).toBeLessThanOrEqual(frame.width);
        expect(extent.maxY).toBeLessThanOrEqual(frame.height);
      }
    }
  });

  it("only the holo dial carries additive layers around the body", () => {
    expect(orbitCrestLayers("holo").map((spec) => [spec.layer, spec.composite])).toEqual([
      ["under", "lighter"],
      ["body", "source-over"],
      ["over", "lighter"],
    ]);
    expect(orbitCrestLayers("flat").map((spec) => spec.layer)).toEqual(["body"]);
  });

  it("a live repaint blits cached layers 1:1 instead of redrawing the crest", () => {
    const frame = orbitCrestFrame(1.25);
    const crest: OrbitCrestImage = {
      frame,
      layers: orbitCrestLayers("holo").map(({ layer, composite }) => ({
        image: { layer } as unknown as CanvasImageSource,
        composite,
      })),
    };
    const live = recordingContext(1250, 925);
    paintOrbitLive(live.ctx, emptyScene("holo", "active"), {
      ...options("holo", false, 1.25),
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
