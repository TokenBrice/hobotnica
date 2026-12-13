import type {
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../../i18n/index.ts";
import { useCockpitStore } from "../../../state/cockpitStore.ts";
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
  useCockpitTestRoot,
} from "../../../testUtils/cockpitFixtures.ts";
import { HOBOTNICA_GLYPH } from "./hobotnicaGlyph.ts";
import { OrbitalInstrument, type OrbitalInstrumentProps } from "./OrbitalInstrument.tsx";
import {
  paintOrbitCrestLayer,
  paintOrbitFleet,
  paintOrbitLive,
  paintOrbitShell,
} from "./orbitPainter.ts";
import { buildOrbitScene, type OrbitSelection } from "./orbitScene.ts";

vi.mock("./orbitPainter.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./orbitPainter.ts")>();
  return {
    ...actual,
    paintOrbitShell: vi.fn(actual.paintOrbitShell),
    paintOrbitLive: vi.fn(actual.paintOrbitLive),
    paintOrbitFleet: vi.fn(actual.paintOrbitFleet),
    paintOrbitCrestLayer: vi.fn(actual.paintOrbitCrestLayer),
  };
});

const PROJECTS = ["proj-a", "proj-b"].map((id, index) =>
  makeProject({ id, title: `Project ${"AB"[index]}`, workspaceRoot: `/repo/${id}` }),
);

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

const awaiting = (key: string, owningThreadId: string) =>
  seat(key, owningThreadId, {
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

function thread(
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

/** Rebuilt from scratch on every call, like a telemetry tick that changes nothing drawn. */
function fleet(
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell> = [
    thread("alpha", "proj-a"),
    thread("beta", "proj-b"),
  ],
  telemetry: ReadonlyArray<WireSubagentTelemetryEntry> = [seat("s1", "alpha"), seat("s2", "beta")],
): ReadonlyArray<ConstellationCluster> {
  const source: ConstellationSourceState = {
    shell: {
      ...createInitialShellState(),
      projectsById: Object.fromEntries(PROJECTS.map((project) => [project.id, project])),
      threadsById: Object.fromEntries(threads.map((node) => [node.id, node])),
    },
    activeThread: createInitialActiveThreadState(),
    subagentTelemetryByKey: Object.fromEntries(telemetry.map((entry) => [entry.key, entry])),
    threadSubagentsByThreadId: {},
    providers: [],
  };
  return selectConstellationClusters(source, {});
}

/* Deterministic stand-ins for the browser surfaces the material tier needs. */
const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 1;
const tokens = new Map<string, string>();
const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();

function fakeContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const existing = contexts.get(canvas);
  if (existing !== undefined) return existing;
  const state: Record<string, unknown> = { canvas };
  const noop = () => {};
  const gradient = () => ({ addColorStop: noop });
  const ctx = new Proxy(state, {
    get: (target, key) =>
      typeof key === "string" && key in target
        ? target[key]
        : key === "createRadialGradient"
          ? gradient
          : noop,
    set: (target, key, value) => {
      target[key as string] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  contexts.set(canvas, ctx);
  return ctx;
}

function flushFrames() {
  act(() => {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
  });
}

/** MutationObserver records arrive as microtasks. */
async function flushObservers() {
  await act(async () => {
    await Promise.resolve();
  });
}

const surfaces = (view: HTMLElement) =>
  Array.from(view.querySelectorAll<HTMLCanvasElement>("canvas.syn-orbit-canvas"));
const shellCanvasOf = (call: ReadonlyArray<unknown>) =>
  (call[0] as CanvasRenderingContext2D).canvas as HTMLCanvasElement;

describe("OrbitalInstrument", () => {
  let container!: HTMLDivElement;
  let root!: Root;
  useCockpitTestRoot((view) => {
    container = view.container;
    root = view.root;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    frames.clear();
    tokens.clear();
    tokens.set("--syn-cyan", "#2ef2ff");
    tokens.set("--accent-brand", "#c45aff");
    document.documentElement.removeAttribute("style");
    document.documentElement.removeAttribute("data-theme");
    // The material tier only checks that the 2D API exists.
    vi.stubGlobal("CanvasRenderingContext2D", function CanvasRenderingContext2D() {});
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe() {
          this.callback([], this as unknown as ResizeObserver);
        }
        disconnect() {}
      },
    );
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(740);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      return fakeContext(this);
    } as unknown as HTMLCanvasElement["getContext"]);
    const computed = globalThis.getComputedStyle;
    vi.spyOn(globalThis, "getComputedStyle").mockImplementation((element, pseudo) =>
      element.classList.contains("syn-orbit-plot")
        ? ({ getPropertyValue: (name: string) => tokens.get(name) ?? "" } as CSSStyleDeclaration)
        : computed(element, pseudo),
    );
    useCockpitStore.setState({ hudIntensity: "tactical" });
    return () => {
      vi.unstubAllGlobals();
      document.documentElement.removeAttribute("style");
      document.documentElement.removeAttribute("data-theme");
    };
  });

  const tokenReads = () =>
    vi
      .mocked(globalThis.getComputedStyle)
      .mock.calls.filter(([element]) => element.classList.contains("syn-orbit-plot")).length;

  function render(overrides: Partial<OrbitalInstrumentProps> = {}) {
    const props: OrbitalInstrumentProps = {
      clusters: fleet(),
      selection: null,
      onSelect: () => {},
      heading: "All projects / Live",
      title: "Fleet",
      ...overrides,
    };
    act(() => root.render(<OrbitalInstrument {...props} />));
    return props;
  }

  it("repaints the material on canvases remounted after Stealth", () => {
    const glyphCells = (kind?: string) =>
      container.querySelectorAll(
        `[data-slot="constellation-crest-glyph"] rect${kind === undefined ? "" : `[data-cell="${kind}"]`}`,
      ).length;
    render();
    flushFrames();
    // The canvas crest carries the glyph; the SVG tier only draws it when the canvas is gone.
    expect(glyphCells()).toBe(0);
    const [firstShell] = surfaces(container);
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(1);
    expect(shellCanvasOf(vi.mocked(paintOrbitShell).mock.calls[0]!)).toBe(firstShell);
    expect(firstShell!.width).toBe(1000);
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(1);

    act(() => useCockpitStore.setState({ hudIntensity: "stealth" }));
    flushFrames();
    expect(container.querySelector<HTMLElement>(".syn-orbit-plot")?.dataset.material).toBe("svg");
    expect(surfaces(container)).toEqual([]);
    expect(glyphCells()).toBe(HOBOTNICA_GLYPH.length);
    expect([glyphCells("eye"), glyphCells("cursor"), glyphCells("arm")]).toEqual([3, 3, 18]);

    act(() => useCockpitStore.setState({ hudIntensity: "tactical" }));
    flushFrames();
    const [shell, live] = surfaces(container);
    expect(shell).not.toBe(firstShell);
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(2);
    expect(shellCanvasOf(vi.mocked(paintOrbitShell).mock.calls[1]!)).toBe(shell);
    expect(shell!.width).toBe(1000);
    expect(shellCanvasOf(vi.mocked(paintOrbitLive).mock.calls.at(-1)!)).toBe(live);
    // The crest arrives as cached layers, never redrawn inline on the live surface.
    expect(vi.mocked(paintOrbitLive).mock.calls.at(-1)![2].crest?.layers).toHaveLength(3);
  });

  it("leaves material, crest and tokens alone on a telemetry tick", () => {
    const props = render();
    flushFrames();
    const reads = tokenReads();
    const crestPaints = vi.mocked(paintOrbitCrestLayer).mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    expect(crestPaints).toBe(3);

    act(() => root.render(<OrbitalInstrument {...props} clusters={fleet()} />));
    expect(frames.size).toBe(0);
    flushFrames();
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(paintOrbitCrestLayer)).toHaveBeenCalledTimes(crestPaints);
    expect(tokenReads()).toBe(reads);
  });

  it("folds a burst of selection changes into one pending frame with the latest marks", () => {
    const props = render();
    flushFrames();
    const projects: ReadonlyArray<OrbitSelection> = [
      { kind: "project", projectId: "proj-a" },
      { kind: "project", projectId: "proj-b" },
      { kind: "project", projectId: "proj-a" },
    ];
    for (const selection of projects) {
      act(() => root.render(<OrbitalInstrument {...props} selection={selection} />));
    }
    expect(frames.size).toBe(1);
    flushFrames();
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(paintOrbitLive).mock.calls.at(-1)![2].selectedId).toBe("project:proj-a");
    // Selection changes the highlights without repainting all unselected links.
    expect(vi.mocked(paintOrbitFleet)).toHaveBeenCalledTimes(1);
    const [firstPaint, selectedPaint] = vi.mocked(paintOrbitLive).mock.calls;
    expect(firstPaint![2].fleet).toBeDefined();
    expect(selectedPaint![2].fleet).toBe(firstPaint![2].fleet);
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(paintOrbitCrestLayer)).toHaveBeenCalledTimes(3);
  });

  it("reuses the projection buffer and repaints it on data changes", () => {
    const props = render();
    flushFrames();
    act(() =>
      root.render(
        <OrbitalInstrument
          {...props}
          clusters={fleet([thread("new", "proj-a")], [seat("fresh", "new")])}
        />,
      ),
    );
    flushFrames();
    const calls = vi.mocked(paintOrbitFleet).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]![0].canvas).toBe(calls[0]![0].canvas);
    expect(calls[1]![1].seats[0]?.node.agent.key).toBe("fresh");
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(1);
  });

  it("repaints on a same-length root token change", async () => {
    document.documentElement.style.setProperty("--syn-cyan", "#2ef2ff");
    render();
    flushFrames();
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(1);

    tokens.set("--syn-cyan", "#ff2e2e");
    document.documentElement.style.setProperty("--syn-cyan", "#ff2e2e");
    await flushObservers();
    flushFrames();
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(paintOrbitCrestLayer)).toHaveBeenCalledTimes(6);
  });

  it("repaints when a lazy theme stylesheet loads after the theme flips", async () => {
    render();
    flushFrames();
    act(() => document.documentElement.setAttribute("data-theme", "obsidian"));
    await flushObservers();
    flushFrames();
    const link = document.createElement("link");
    link.rel = "stylesheet";
    document.head.append(link);
    await flushObservers();
    flushFrames();
    // Neither signal changed a resolved token yet, so nothing repainted.
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(1);

    tokens.set("--accent-brand", "#a28ee8");
    act(() => {
      link.dispatchEvent(new Event("load"));
    });
    flushFrames();
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(2);
    link.remove();
  });

  it("makes a labeled project's hexagon a pointer alias of its label", () => {
    const onSelect = vi.fn();
    render({ onSelect });
    const label = container.querySelector<HTMLButtonElement>(
      '.syn-orbit-label[data-orbit-id="project:proj-a"]',
    );
    expect(label).not.toBeNull();
    expect(container.querySelectorAll('[data-orbit-id="project:proj-a"]')).toHaveLength(1);

    const beacon = container.querySelector<HTMLElement>('[data-orbit-beacon="project:proj-a"]')!;
    expect(beacon.tagName).toBe("SPAN");
    expect(beacon.getAttribute("aria-hidden")).toBe("true");
    expect(beacon.hasAttribute("tabindex")).toBe(false);
    const scene = buildOrbitScene(fleet(), {
      seatBudget: 24,
      scale: 1,
      selection: null,
    });
    const point = scene.projects.find((project) => project.id === "project:proj-a")!.point;
    expect(beacon.style.left).toBe(`${(point.x / 1000) * 100}%`);
    expect(beacon.style.top).toBe(`${(point.y / 740) * 100}%`);

    act(() => beacon.click());
    expect(onSelect).toHaveBeenCalledWith({ kind: "project", projectId: "proj-a" });
    expect(document.activeElement).toBe(label);
    expect(label!.tabIndex).toBe(0);
  });

  it("shows the supplied attention count and never double counts without one", () => {
    const clusters = fleet(
      [thread("alpha", "proj-a", { pendingOperatorActionCount: 1 }), thread("beta", "proj-b")],
      [awaiting("s1", "alpha"), seat("s2", "beta")],
    );
    const totals = buildOrbitScene(clusters, {
      seatBudget: 24,
      scale: 1,
      selection: null,
    }).totals;
    expect([totals.seatCounts.attention, totals.needsYouThreads]).toEqual([1, 1]);
    const attention = () =>
      container.querySelector('[data-slot="constellation-radar-legend"] [data-tone="attention"]')
        ?.textContent ?? null;

    render({ clusters });
    expect(attention()).toBe("△ 1 needs you");
    render({ clusters, attentionCount: 4 });
    expect(attention()).toBe("△ 4 needs you");
    render({ clusters, attentionCount: 0 });
    expect(attention()).toBeNull();
  });

  it("switches orbital labels, plural counts, and legend live while keeping project and thread titles intact", async () => {
    const clusters = fleet(
      [
        thread("alpha", "proj-a", { title: "Ship alpha" }),
        thread("beta", "proj-b", { title: "Fix beta" }),
      ],
      [
        awaiting("s1", "alpha"),
        seat("s2", "alpha", {
          workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
        seat("s3", "alpha", {
          workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS, source: "push" }],
        }),
        seat("s4", "beta"),
        seat("s5", "beta"),
      ],
    );
    render({ clusters, attentionCount: 1 });

    try {
      expect(container.querySelector('[data-slot="constellation-radar-tally"]')?.textContent).toBe(
        "02 projects02 threads05 seats",
      );

      await act(async () => setLanguage("sr-Cyrl"));

      expect(container.querySelector('[data-slot="constellation-radar-tally"]')?.textContent).toBe(
        "02 пројекта02 нити05 места",
      );
      expect(
        container.querySelector('[data-slot="constellation-crest"]')?.getAttribute("aria-label"),
      ).toBe("Преглед Флоте");
      const legend =
        container.querySelector('[data-slot="constellation-radar-legend"]')?.textContent ?? "";
      expect(legend).toContain("Место");
      expect(legend).toContain("Нит");
      expect(legend).toContain("Пројекат");
      expect(legend).toContain("Заједничка путања измене");
      expect(legend).toContain("△ 1 чека на вас");

      const projectLabel = container.querySelector<HTMLButtonElement>(
        '.syn-orbit-label[data-orbit-id="project:proj-a"]',
      );
      expect(projectLabel?.getAttribute("aria-label")).toContain("Project A");
      expect(projectLabel?.getAttribute("aria-label")).toContain("1 нит");
      expect(projectLabel?.getAttribute("aria-label")).toContain("3 места");
      expect(projectLabel?.getAttribute("aria-label")).toContain("чека на вас");

      const pathHit = container.querySelector<HTMLButtonElement>(
        '[data-orbit-id="path:alpha:src/shared.ts"]',
      );
      expect(pathHit?.getAttribute("aria-label")).toBe(
        "Заједничка путања измене src/shared.ts, 2 агента",
      );

      await act(async () => setLanguage("en"));
      expect(container.querySelector('[data-slot="constellation-radar-tally"]')?.textContent).toBe(
        "02 projects02 threads05 seats",
      );
      expect(pathHit?.getAttribute("aria-label")).toBe("Shared edit path src/shared.ts, 2 editors");
    } finally {
      await act(async () => setLanguage("en"));
    }
  });
});
