import type {
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Activity, act } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../../i18n/index.ts";
import { soloWorkspace } from "../../../state/chatWorkspace.ts";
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
  paintOrbitField,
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
    paintOrbitField: vi.fn(actual.paintOrbitField),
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
const observers = new Set<{ readonly callback: ResizeObserverCallback }>();

function resizeTo(width: number, height: number) {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(width);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(height);
  act(() => {
    for (const observer of observers) observer.callback([], observer as unknown as ResizeObserver);
  });
}

function setDocumentVisibility(state: DocumentVisibilityState) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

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
        : key === "createRadialGradient" || key === "createLinearGradient"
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
    observers.clear();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe() {
          observers.add(this);
          this.callback([], this as unknown as ResizeObserver);
        }
        disconnect() {
          observers.delete(this);
        }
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
    useCockpitStore.setState({ hudIntensity: "tactical", workspace: soloWorkspace(null) });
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

  function renderInLens(
    mode: "visible" | "hidden",
    overrides: Partial<OrbitalInstrumentProps> = {},
  ) {
    const props: OrbitalInstrumentProps = {
      clusters: fleet(),
      selection: null,
      onSelect: () => {},
      heading: "All projects / Live",
      title: "Fleet",
      ...overrides,
    };
    act(() =>
      root.render(
        <Activity mode={mode}>
          <OrbitalInstrument {...props} />
        </Activity>,
      ),
    );
  }

  const plot = () => container.querySelector<HTMLElement>(".syn-orbit-plot")!;

  it("paints the first material before any frame, never leaving a blank plot", () => {
    render();
    expect(frames.size).toBe(0);
    expect(plot().style.width).toBe("1000px");
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(1);
    expect(shellCanvasOf(vi.mocked(paintOrbitShell).mock.calls[0]!)).toBe(surfaces(container)[0]);
  });

  it("repaints both canvases the moment a hidden Activity is revealed", () => {
    renderInLens("visible");
    flushFrames();
    const [shell, live] = surfaces(container);
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(1);

    renderInLens("hidden");
    renderInLens("visible");
    // WebKitGTK can purge the backing store of a canvas under display: none, so the
    // same elements must be redrawn in the reveal commit, not on a later frame.
    expect(surfaces(container)).toEqual([shell, live]);
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(2);
    expect(shellCanvasOf(vi.mocked(paintOrbitShell).mock.calls[1]!)).toBe(shell);
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(2);
    expect(shellCanvasOf(vi.mocked(paintOrbitLive).mock.calls[1]!)).toBe(live);
    expect(frames.size).toBe(0);
    // Nothing keeps working once the reveal is drawn.
    flushFrames();
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(2);
    expect(frames.size).toBe(0);
  });

  it("drops a frame pending at hide and draws the latest marks on reveal", () => {
    renderInLens("visible");
    flushFrames();
    renderInLens("visible", { selection: { kind: "project", projectId: "proj-b" } });
    expect(frames.size).toBe(1);

    renderInLens("hidden", { selection: { kind: "project", projectId: "proj-b" } });
    expect(frames.size).toBe(0);
    renderInLens("visible", { selection: { kind: "project", projectId: "proj-a" } });
    expect(frames.size).toBe(0);
    expect(vi.mocked(paintOrbitLive).mock.calls.at(-1)![2].selectedId).toBe("project:proj-a");
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(2);
  });

  it("measures and repaints at the new size when the pane resized while hidden", () => {
    renderInLens("visible");
    flushFrames();
    renderInLens("hidden");
    // display: none reads as 0x0 before the observer disconnects; that is not a real size.
    resizeTo(0, 0);
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(740);
    renderInLens("visible");
    const [shell, live] = surfaces(container);
    expect(plot().style.width).toBe("800px");
    expect(shell!.width).toBe(800);
    expect(live!.width).toBe(800);
    expect(shellCanvasOf(vi.mocked(paintOrbitShell).mock.calls.at(-1)!)).toBe(shell);
    expect(frames.size).toBe(0);
  });

  it("keeps the measured plot when an observer reports a collapsed stage", () => {
    render();
    resizeTo(0, 0);
    expect(plot().style.width).toBe("1000px");
    expect(plot().dataset.material).toBe("canvas");
    expect(surfaces(container)[0]!.width).toBe(1000);
  });

  it("redraws on return from a hidden document and does no work while hidden", () => {
    render();
    flushFrames();
    setDocumentVisibility("hidden");
    render({ selection: { kind: "project", projectId: "proj-a" } });
    flushFrames();
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(1);

    setDocumentVisibility("visible");
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(paintOrbitLive).mock.calls.at(-1)![2].selectedId).toBe("project:proj-a");
    expect(frames.size).toBe(0);
  });

  it("falls back to the SVG map when the context is lost with a frame pending", () => {
    const props = render();
    flushFrames();
    act(() =>
      root.render(
        <OrbitalInstrument {...props} selection={{ kind: "project", projectId: "proj-a" }} />,
      ),
    );
    expect(frames.size).toBe(1);
    const [shell] = surfaces(container);
    act(() => {
      shell!.dispatchEvent(new Event("contextlost"));
    });
    expect(plot().dataset.material).toBe("svg");
    expect(surfaces(container)).toEqual([]);
    expect(container.querySelectorAll(".syn-orbit-fallback .syn-orbit-ring")).toHaveLength(3);
    flushFrames();
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(1);
  });

  it("shows the SVG map in the first commit when no 2D context is available", () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
    render();
    expect(plot().dataset.material).toBe("svg");
    expect(container.querySelectorAll(".syn-orbit-fallback .syn-orbit-ring")).toHaveLength(3);
    expect(vi.mocked(paintOrbitShell)).not.toHaveBeenCalled();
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

  it("caches the full field through selection changes and repaints it on a stage-only resize", () => {
    const props = render();
    const field = container.querySelector<HTMLCanvasElement>(".syn-orbit-field")!;
    expect(field.width).toBe(1000);
    expect(field.height).toBe(740);
    expect(vi.mocked(paintOrbitField)).toHaveBeenCalledTimes(1);
    act(() =>
      root.render(
        <OrbitalInstrument {...props} selection={{ kind: "project", projectId: "proj-b" }} />,
      ),
    );
    flushFrames();
    expect(vi.mocked(paintOrbitField)).toHaveBeenCalledTimes(1);
    resizeTo(1800, 740);
    flushFrames();
    expect(field.width).toBe(1800);
    expect(vi.mocked(paintOrbitField)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(1);
    resizeTo(3700, 1600);
    flushFrames();
    expect(field.width * field.height).toBeLessThanOrEqual(4_000_000);
    act(() => {
      field.dispatchEvent(new Event("contextlost"));
    });
    expect(plot().dataset.material).toBe("svg");
    expect(container.querySelector(".syn-orbit-field")).toBeNull();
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
    expect(vi.mocked(paintOrbitField)).toHaveBeenCalledTimes(2);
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

  it("labels a single project, thread and seat in the radar tally", async () => {
    render({ clusters: fleet([thread("alpha", "proj-a")], [seat("s1", "alpha")]) });
    const totals = () =>
      container.querySelector('[data-slot="constellation-radar-tally"]')?.textContent;
    expect(totals()).toBe("01 project01 thread01 seat");
    try {
      await act(async () => setLanguage("sr-Cyrl"));
      expect(totals()).toBe("01 пројекат01 нит01 место");
    } finally {
      await act(async () => setLanguage("en"));
    }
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

  it("keeps hit target geometry fixed across normal project, thread and seat selection while linking the right edge", () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1280);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(740);
    const snapshotPositions = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-orbit-id]")).map((el) => [
        el.dataset.orbitId,
        el.style.left,
        el.style.top,
      ]);

    const props = render();
    const initial = snapshotPositions();
    expect(plot().dataset.cutaway).toBe("closed");

    render({ ...props, selection: { kind: "project", projectId: "proj-a" } });
    expect(snapshotPositions()).toEqual(initial);
    expect(plot().dataset.cutaway).toBe("open");
    expect(
      container.querySelector('[data-orbit-id="thread:alpha"]')?.getAttribute("data-explored"),
    ).toBe("true");
    expect(
      container.querySelector('[data-orbit-id="thread:beta"]')?.getAttribute("data-explored"),
    ).toBe("false");

    render({ ...props, selection: { kind: "thread", threadId: "alpha" } });
    expect(snapshotPositions()).toEqual(initial);
    expect(
      container.querySelector('[data-orbit-id="seat:alpha/s1"]')?.getAttribute("data-explored"),
    ).toBe("true");
    expect(
      container.querySelector('[data-orbit-id="seat:beta/s2"]')?.getAttribute("data-explored"),
    ).toBe("false");

    render({
      ...props,
      selection: { kind: "seat", threadId: "alpha", taskId: "alpha/s1" },
      inspectorAnchorY: 222,
    });
    expect(snapshotPositions()).toEqual(initial);
    const filament = container.querySelector<SVGPathElement>(
      'path[data-segment="inspector"][data-filament-kind="seat"]',
    );
    expect(filament).not.toBeNull();
    expect(filament?.getAttribute("d")).toContain("L 1000 222");
    expect(container.querySelector('[data-slot="constellation-stage-filament"]')).not.toBeNull();
    // No workspace chat is open, so no pane number badge may be assigned.
    expect(container.querySelector("[data-orbit-pane-chip]")).toBeNull();
  });

  it("shows a pane number and matching ticks only when the selected destination is open in a workspace pane", () => {
    const selection: OrbitSelection = { kind: "seat", threadId: "alpha", taskId: "alpha/s1" };
    render({ selection });
    expect(container.querySelector("[data-orbit-pane-chip]")).toBeNull();

    act(() =>
      useCockpitStore.setState({
        workspace: {
          order: ["beta", "alpha"],
          recent: ["alpha", "beta"],
          count: 2,
          focus: false,
          replacement: null,
        },
      }),
    );
    flushFrames();
    const chip = container.querySelector<HTMLElement>('[data-orbit-pane-chip="2"]');
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toBe("02");
    expect(chip?.querySelectorAll(".syn-orbit-pane-ticks i")).toHaveLength(2);
  });

  it("switches immediately to the SVG cutaway fallback under forced-colors and cancels pending frames", () => {
    const listeners = new Map<string, Set<() => void>>();
    const mediaState = new Map<string, boolean>([
      ["(forced-colors: active)", false],
      ["(prefers-reduced-motion: reduce)", false],
    ]);
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() {
        return mediaState.get(query) ?? false;
      },
      media: query,
      addEventListener: (_type: string, cb: () => void) => {
        const set = listeners.get(query) ?? new Set();
        set.add(cb);
        listeners.set(query, set);
      },
      removeEventListener: (_type: string, cb: () => void) => {
        listeners.get(query)?.delete(cb);
      },
    }));
    const animateSpy = vi.fn(() => ({ cancel: vi.fn() }));
    SVGElement.prototype.animate = animateSpy as unknown as SVGElement["animate"];

    const props = render();
    flushFrames();
    render({ ...props, selection: { kind: "seat", threadId: "alpha", taskId: "alpha/s1" } });
    expect(frames.size).toBe(1);

    mediaState.set("(forced-colors: active)", true);
    act(() => {
      for (const cb of listeners.get("(forced-colors: active)") ?? []) cb();
    });
    expect(plot().dataset.material).toBe("svg");
    expect(frames.size).toBe(0);
    expect(container.querySelectorAll(".syn-orbit-sector-lip")).toHaveLength(2);
    expect(container.querySelectorAll(".syn-orbit-cutaway-edge")).toHaveLength(3);
    expect(
      container.querySelector('path[data-segment="inspector"][data-filament-kind="seat"]'),
    ).not.toBeNull();
    expect(animateSpy).not.toHaveBeenCalled();
  });

  it("recovers complete frames across Holo -> Cards -> Holo, Activity hide/reveal and theme flip with zero idle frames", async () => {
    const selection: OrbitSelection = { kind: "seat", threadId: "alpha", taskId: "alpha/s1" };
    renderInLens("visible", { selection });
    expect(frames.size).toBe(0);
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(1);

    // Simulate switching Holo -> Cards -> Holo (unmount and remount).
    act(() => root.render(<div data-cards="true" />));
    expect(frames.size).toBe(0);
    renderInLens("visible", { selection });
    expect(frames.size).toBe(0);
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(paintOrbitLive).mock.calls.at(-1)![2].selectedId).toBe("seat:alpha/s1");

    // Hide via Activity, change theme tokens and data while hidden, then reveal.
    renderInLens("hidden", { selection });
    tokens.set("--syn-cyan", "#6db0f4");
    tokens.set("--accent-brand", "#a28ee8");
    act(() => document.documentElement.setAttribute("data-theme", "obsidian"));
    await flushObservers();
    const updatedClusters = fleet(
      [thread("alpha", "proj-a"), thread("beta", "proj-b")],
      [awaiting("s1", "alpha"), seat("s2", "beta"), seat("s3", "beta")],
    );
    renderInLens("visible", { clusters: updatedClusters, selection });
    // Complete first frame painted synchronously on reveal; idle painter schedules no frames.
    expect(frames.size).toBe(0);
    expect(vi.mocked(paintOrbitShell)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(paintOrbitLive)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(paintOrbitLive).mock.calls.at(-1)![2].selectedId).toBe("seat:alpha/s1");
    expect(
      container.querySelector('[data-orbit-id="seat:alpha/s1"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("supports keyboard-only selection and +N overflow across sparse (3/1) and crowded (20/100) densities", () => {
    const makeFleet = (
      projectCount: number,
      seatCount: number,
    ): ReadonlyArray<ConstellationCluster> => {
      const projects = Array.from({ length: projectCount }, (_, index) =>
        makeProject({
          id: `p${String(index).padStart(2, "0")}`,
          title: `Project ${index}`,
          workspaceRoot: `/repo/p${index}`,
        }),
      );
      const threads = projects.map((project) =>
        thread(`t-${project.id}`, project.id, { title: `Thread ${project.id}` }),
      );
      const telemetry = Array.from({ length: seatCount }, (_, index) =>
        index === 0
          ? awaiting(`s-${index}`, threads[0]!.id)
          : seat(`s-${index}`, threads[index % threads.length]!.id),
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
      return selectConstellationClusters(source, {});
    };

    const onSelect = vi.fn();
    render({ clusters: makeFleet(3, 1), onSelect });
    expect(plot().dataset.density).toBe("sparse");
    const group = container.querySelector<HTMLElement>(".syn-orbit-marks")!;
    const first = container.querySelector<HTMLButtonElement>('[tabindex="0"]')!;
    act(() => first.focus());
    act(() => {
      group.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).not.toBe(first);
    act(() => {
      group.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect((document.activeElement as HTMLElement | null)?.dataset.kind).toBe("thread");

    onSelect.mockClear();
    render({ clusters: makeFleet(20, 100), onSelect });
    flushFrames();
    expect(plot().dataset.density).toBe("crowded");
    expect(container.querySelectorAll('[data-kind="seat"]').length).toBeLessThanOrEqual(24);
    const overflowBadge = container.querySelector<HTMLButtonElement>(
      '.syn-orbit-badge[data-kind="seats"]',
    );
    expect(overflowBadge).not.toBeNull();
    act(() => overflowBadge!.click());
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ kind: "seats" }));
    expect(frames.size).toBe(0);
  });
});
