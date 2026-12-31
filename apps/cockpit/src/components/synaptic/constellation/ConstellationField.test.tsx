import { Activity, act } from "react";
import type { Root } from "react-dom/client";
import { PROJECT_FAVICON_FALLBACK_MARKER } from "@hobotnica/shared/wireConstants";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../../i18n/index.ts";
import { resetClaudeVillePortraitCacheForTest } from "../../../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../../../state/cockpitStore.ts";
import { resetProjectFaviconCacheForTest } from "../../../state/projectFaviconCache.ts";
import {
  selectConstellationSystems,
  type ConstellationSourceState,
} from "../../../state/constellationSelectors.ts";
import { createInitialShellState } from "../../../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../../../state/threadSync.ts";
import {
  T0,
  T0_MS,
  makeActiveRun,
  makeClaudeProvider,
  makeCodexProjection,
  makeProject,
  makeProvider,
  makeTelemetryEntry,
  makeThreadShell,
  useCockpitTestRoot,
} from "../../../testUtils/cockpitFixtures.ts";
import { ConstellationField, type ConstellationFieldProps } from "./ConstellationField.tsx";
import { computeCollisionPillLayout, worldToScreen } from "./constellationPainter.ts";
import {
  buildConstellationScene,
  computeFitCamera,
  evaluateOrbitalFrame,
} from "./constellationScene.ts";

function makeSystems(withActiveOrbit = true, command?: "quiet" | "watch") {
  const t1 = makeThreadShell("t1", {
    projectId: "proj-a",
    title: "Refactor auth",
    status: "running",
    createdAt: T0,
  });
  const t2 = makeThreadShell("t2", {
    projectId: "proj-a",
    title: "Session store",
    status: "running",
    createdAt: "2026-11-27T10:02:00.000Z",
  });
  const source: ConstellationSourceState = {
    shell: {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-a": makeProject({ id: "proj-a", title: "fire-sharker" }) },
      threadsById: command
        ? {
            t1: {
              ...t1,
              chiefOfStaffScope: "global",
              activeThreadWatches:
                command === "watch"
                  ? [
                      { watchId: "1", targetThreadId: "t2" },
                      { watchId: "2", targetThreadId: "t3" },
                    ]
                  : [],
            },
            t2: { ...t2, chiefOfStaffScope: "project", pendingOperatorActionCount: 1 },
            t3: makeThreadShell("t3", {
              projectId: "proj-b",
              launchedByThreadId: "t1",
              activeThreadWatches:
                command === "watch" ? [{ watchId: "3", targetThreadId: "t2" }] : [],
            }),
            t4: makeThreadShell("t4", { projectId: "proj-c", chiefOfStaffScope: "project" }),
          }
        : { t1, t2 },
    },
    activeThread: createInitialActiveThreadState(),
    subagentTelemetryByKey: withActiveOrbit
      ? {
          s1: makeTelemetryEntry({
            key: "s1",
            owningThreadId: "t1",
            subagentId: "s1",
            childThreadId: null,
            title: "auth-impl",
            phase: "tool_running",
          }),
        }
      : {},
    threadSubagentsByThreadId: {},
    providers: [makeClaudeProvider(), makeProvider()],
  };
  return selectConstellationSystems(source);
}

describe("ConstellationField", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  afterEach(() => {
    resetProjectFaviconCacheForTest();
    resetClaudeVillePortraitCacheForTest();
    vi.unstubAllGlobals();
  });

  function renderField(overrides: Partial<ConstellationFieldProps> = {}) {
    const props: ConstellationFieldProps = {
      systems: makeSystems(true),
      selection: null,
      onSelect: vi.fn(),
      onDismiss: vi.fn(),
      onOpenThread: vi.fn(),
      onInspectSeat: vi.fn(),
      paneSlots: {},
      inspectorPort: null,
      ...overrides,
    };
    act(() => {
      root.render(<ConstellationField {...props} />);
    });
    return props;
  }

  function panOutOfView() {
    const stage = container.querySelector<HTMLElement>('[data-slot="constellation-field"]')!;
    act(() => {
      for (const type of ["pointerdown", "pointermove", "pointerup"]) {
        stage.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            button: 0,
            pointerId: 1,
            clientX: type === "pointerdown" ? 10 : 5000,
            clientY: 10,
          }),
        );
      }
    });
    return () =>
      act(() => {
        stage.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true }));
      });
  }

  function captureHoverFrame() {
    const request = vi.fn((_cb: FrameRequestCallback) => 1);
    vi.stubGlobal("requestAnimationFrame", request);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    return () =>
      act(() => {
        request.mock.calls.at(-1)?.[0](16);
      });
  }

  it("renders command rings, status, link styles, emphasis and legend on the static SVG map", () => {
    const systems = makeSystems(false, "quiet");
    renderField({ systems });
    const legend = container.querySelector('[data-slot="constellation-legend"]')!;
    expect(legend.textContent).toContain("Command link");
    expect(legend.textContent).toContain("Tier link");
    expect(legend.textContent).toContain("Same repo");
    expect(legend.textContent).not.toContain("Active watch");
    expect(container.querySelector(".syn-star-svg-repo-link")).toBeNull();
    const global = container.querySelector('.syn-star-svg-bezel[data-scope="global"]')!;
    const project = container.querySelector('.syn-star-svg-bezel[data-scope="project"]')!;
    expect(global.querySelectorAll("circle")).toHaveLength(2);
    expect(project.querySelectorAll("circle")).toHaveLength(1);
    expect(global.querySelectorAll("polyline")).toHaveLength(4);
    expect(project.querySelectorAll("polyline")).toHaveLength(4);
    expect(project.parentElement?.getAttribute("data-severity")).toBe("attention");
    const tier = container.querySelector('.syn-star-svg-command[data-kind="tier"]')!;
    expect(tier.querySelector("polyline")).toBeNull();
    expect(tier.querySelector("path")?.getAttribute("stroke-dasharray")).toBe("10 7");
    const launch = container.querySelector('.syn-star-svg-command[data-kind="launched"]')!;
    expect(launch.querySelector("polyline")).not.toBeNull();
    expect(launch.querySelector("path")?.getAttribute("stroke-dasharray")).toBeNull();
    const bends = launch.querySelector("path")!.getAttribute("d")!.match(/Q/g);
    expect(bends!.length).toBeGreaterThan(1);
    const alpha = Number(launch.getAttribute("opacity"));
    renderField({ systems, selection: { kind: "thread", threadId: "t3" } });
    expect(Number(launch.getAttribute("opacity"))).toBeGreaterThan(alpha);
    expect(tier.getAttribute("data-dimmed")).toBe("true");
    expect(launch.hasAttribute("data-dimmed")).toBe(false);
    const watched = makeSystems(false, "watch");
    renderField({ systems: watched, selection: { kind: "thread", threadId: "t3" } });
    expect(legend.textContent).toContain("Active watch");
    const active = container.querySelectorAll<SVGGElement>(
      '.syn-star-svg-command[data-active-watch="true"]',
    );
    expect(Array.from(active, (g) => g.dataset.kind).sort()).toEqual(["launched", "tier", "watch"]);
    for (const g of active) {
      const path = g.querySelector(":scope > path")!;
      expect(path.hasAttribute("stroke-dasharray")).toBe(false);
      expect(g.querySelector(".syn-star-svg-watch-halo path")?.getAttribute("d")).toBe(
        path.getAttribute("d"),
      );
      expect(g.querySelector(":scope > polyline")).not.toBeNull();
      expect(g.hasAttribute("data-dimmed")).toBe(g.dataset.kind === "tier");
    }
    expect(container.querySelectorAll(".syn-star-svg-command path[stroke-dasharray]")).toHaveLength(
      1,
    );
    expect(container.querySelector(".syn-star-svg-repo-link")).toBeNull();
    renderField({ systems });
    expect(legend.textContent).not.toContain("Active watch");
    expect(container.querySelector(".syn-star-svg-watch-halo")).toBeNull();
    renderField({ systems: makeSystems(false) });
    expect(legend.textContent).not.toContain("Command link");
    expect(container.querySelector(".syn-star-svg-bezel")).toBeNull();
  });

  it("renders the SVG fallback star-chart with orchestrators, orbiting seats, same-repo link, and keyboard navigation", () => {
    const onSelect = vi.fn();
    const onOpenThread = vi.fn();
    const onInspectSeat = vi.fn();
    const onSelectUnowned = vi.fn();

    renderField({
      onSelect,
      onOpenThread,
      onInspectSeat,
      unownedCount: 2,
      onSelectUnowned,
    });

    const stage = container.querySelector<HTMLElement>('[data-slot="constellation-field"]')!;
    expect(stage.dataset.renderTier).toBe("svg");
    expect(container.querySelector('[data-slot="constellation-svg-fallback"]')).not.toBeNull();
    expect(container.querySelectorAll(".syn-star-svg-repo-link")).toHaveLength(1);

    const star1 = container.querySelector<HTMLButtonElement>('[data-star-id="thread:t1"]')!;
    const star2 = container.querySelector<HTMLButtonElement>('[data-star-id="thread:t2"]')!;
    const seat1 = container.querySelector<HTMLButtonElement>('[data-star-id="seat:t1/s1"]')!;
    expect(star1).not.toBeNull();
    expect(star2).not.toBeNull();
    expect(seat1).not.toBeNull();

    // Single click selects; double click jumps directly.
    act(() => star1.click());
    expect(onSelect).toHaveBeenCalledWith({ kind: "thread", threadId: "t1" });

    act(() => {
      star1.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(onOpenThread).toHaveBeenCalledWith("t1");

    act(() => {
      seat1.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(onInspectSeat).toHaveBeenCalledTimes(1);

    // Arrow keys step across stars (Right) and down into satellites (Down) then back up (Up).
    act(() => star1.focus());
    act(() => {
      stage.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(star2);

    act(() => {
      stage.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(document.activeElement).toBe(star1);

    act(() => {
      stage.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(seat1);

    act(() => {
      stage.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(star1);

    const unownedBtn = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-unowned-pill"]',
    )!;
    act(() => unownedBtn.click());
    expect(onSelectUnowned).toHaveBeenCalledTimes(1);
  });

  it("renders SVG +N overflow chip, failed markers, selection bracket, shared-edit label, and supports SVG pan/zoom/dismiss", () => {
    const t1 = makeThreadShell("t1", { projectId: "proj-a", title: "Dense", status: "running" });
    const seats = [
      ...Array.from({ length: 12 }, (_, i) =>
        makeTelemetryEntry({
          key: `w-${i}`,
          owningThreadId: "t1",
          subagentId: `w-${i}`,
          childThreadId: null,
          title: `Worker ${i}`,
          phase: "tool_running",
          workingSet:
            i < 2 ? [{ path: "src/app.ts", op: "edit" as const, at: T0_MS, source: "push" }] : [],
        }),
      ),
      makeTelemetryEntry({
        key: "failed-1",
        owningThreadId: "t1",
        subagentId: "failed-1",
        childThreadId: null,
        title: "Broken build",
        phase: "failed",
        completedAtMs: T0_MS + 1000,
      }),
    ];
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }) },
        threadsById: { t1 },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: Object.fromEntries(seats.map((s) => [s.key, s])),
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    const onDismiss = vi.fn();
    renderField({
      systems: selectConstellationSystems(source),
      selection: { kind: "thread", threadId: "t1" },
      onDismiss,
      seatBudgetPerSystem: 12,
    });

    expect(container.querySelector('[data-slot="constellation-svg-overflow"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="constellation-svg-bracket"]')).not.toBeNull();
    expect(container.querySelector(".syn-star-svg-collision-label")?.textContent).toBe(
      "shared edit",
    );
    const failedSat = container.querySelector('.syn-star-svg-sat[data-state="failed"]');
    expect(failedSat).not.toBeNull();
    expect(failedSat!.querySelector(".syn-star-svg-failed-ring")).not.toBeNull();
    expect(failedSat!.querySelector(".syn-star-svg-failed-x")).not.toBeNull();

    const stage = container.querySelector<HTMLElement>('[data-slot="constellation-field"]')!;
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1200,
      height: 720,
      right: 1200,
      bottom: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Unmoved empty-sky click in SVG tier dismisses open inspector.
    act(() => {
      stage.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: 40,
          clientY: 40,
        }),
      );
      stage.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: 40,
          clientY: 40,
        }),
      );
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Drag pan + wheel zoom work in SVG tier and do not trigger onDismiss; pressing 0 resets view.
    act(() => {
      stage.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 2,
          clientX: 100,
          clientY: 100,
        }),
      );
      stage.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          button: 0,
          pointerId: 2,
          clientX: 140,
          clientY: 125,
        }),
      );
      stage.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 0,
          pointerId: 2,
          clientX: 140,
          clientY: 125,
        }),
      );
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-slot="constellation-reset-view"]')).not.toBeNull();

    act(() => {
      stage.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true }));
    });
    expect(container.querySelector('[data-slot="constellation-reset-view"]')).toBeNull();
  });

  it("stops RAF once braked systems settle, restarts cleanly on release, paints live focus brackets, and repaints on Activity reveal", () => {
    const queue = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const raf = vi.fn((cb: FrameRequestCallback) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    });
    const caf = vi.fn((id: number) => {
      queue.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", raf);
    vi.stubGlobal("cancelAnimationFrame", caf);

    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      globalAlpha: 1,
      font: "",
      textBaseline: "alphabetic",
      save: vi.fn(),
      restore: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      setTransform: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn(() => ({ width: 40 })),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    };
    vi.stubGlobal("CanvasRenderingContext2D", function () {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      mockCtx as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(720);

    const flushFrame = (nowMs: number) => {
      const entries = [...queue.entries()];
      queue.clear();
      for (const [, cb] of entries) cb(nowMs);
    };

    const media = new Map<string, EventTarget>();
    vi.stubGlobal("devicePixelRatio", 1);
    vi.stubGlobal("matchMedia", (query: string) => {
      const target = media.get(query) ?? Object.assign(new EventTarget(), { matches: false });
      media.set(query, target);
      return target;
    });
    // 1. Solo idle orchestrators -> 0 moving satellites -> 0 RAF frames scheduled.
    renderField({ systems: makeSystems(false) });
    expect(raf).not.toHaveBeenCalled();

    const canvasWidths = () =>
      Array.from(container.querySelectorAll("canvas"), (canvas) => canvas.width);
    expect(canvasWidths()).toEqual([1200, 1200]);
    const changeScale = (from: number, to: number) => {
      vi.stubGlobal("devicePixelRatio", to);
      act(() => {
        media.get(`(resolution: ${from}dppx)`)?.dispatchEvent(new Event("change"));
      });
    };
    changeScale(1, 2);
    expect(canvasWidths()).toEqual([2400, 2400]);
    changeScale(2, 1);
    expect(canvasWidths()).toEqual([1200, 1200]);
    expect(queue.size).toBe(0);

    // 2. Active orbiting satellite -> schedules exactly 1 RAF frame.
    const activeSystems = makeSystems(true);
    const props = renderField({ systems: activeSystems });
    expect(queue.size).toBe(1);

    const reset = panOutOfView();
    expect(queue.size).toBe(0);
    reset();
    expect(queue.size).toBe(1);

    // Advance orbit a couple of frames so the satellite moves away from its starting angle.
    act(() => flushFrame(100));
    act(() => flushFrame(150));
    expect(queue.size).toBe(1);

    // 3. Selecting the orbiting seat engages hover/selection brake; once settled at brake=1, RAF stops completely.
    renderField({
      ...props,
      systems: activeSystems,
      selection: { kind: "seat", threadId: "t1", taskId: "t1/s1" },
    });
    for (let t = 200; t <= 700; t += 50) {
      if (queue.size === 0) break;
      act(() => flushFrame(t));
    }
    expect(queue.size).toBe(0);

    // Focusing the moving seat button paints dashed focus brackets on canvas without scrolling.
    const setLineDashBefore = mockCtx.setLineDash.mock.calls.length;
    const seatBtn = container.querySelector<HTMLButtonElement>('[data-star-id="seat:t1/s1"]')!;
    act(() => seatBtn.focus());
    expect(mockCtx.setLineDash.mock.calls.length).toBeGreaterThan(setLineDashBefore);

    // 4. Releasing selection & blur restarts the motion loop without creating duplicate loops.
    act(() => seatBtn.blur());
    renderField({ ...props, systems: activeSystems, selection: null });
    expect(queue.size).toBe(1);

    // 5. Activity hide cancels RAF; reveal synchronously repaints canvas and restarts loop.
    const clearCallsBeforeHide = mockCtx.clearRect.mock.calls.length;
    act(() => {
      root.render(
        <Activity mode="hidden">
          <ConstellationField {...props} systems={activeSystems} selection={null} />
        </Activity>,
      );
    });
    expect(queue.size).toBe(0);

    act(() => {
      root.render(
        <Activity mode="visible">
          <ConstellationField {...props} systems={activeSystems} selection={null} />
        </Activity>,
      );
    });
    expect(mockCtx.clearRect.mock.calls.length).toBeGreaterThan(clearCallsBeforeHide);
    expect(queue.size).toBe(1);

    const resolution = media.get("(resolution: 1dppx)")!;
    const remove = vi.spyOn(resolution, "removeEventListener");
    // 6. Switching HUD intensity to stealth cancels RAF and falls back to SVG.
    act(() => {
      useCockpitStore.setState({ hudIntensity: "stealth" });
    });
    expect(queue.size).toBe(0);
    expect(
      container.querySelector<HTMLElement>('[data-slot="constellation-field"]')?.dataset.renderTier,
    ).toBe("svg");
    act(() => root.render(null));
    expect(remove).toHaveBeenCalledWith("change", expect.any(Function));
  });

  it("reuses the sidebar thread card under each star with plan progress, agents, branch, PR, pane cuts, and click actions", () => {
    const t1 = makeThreadShell("t1", {
      projectId: "proj-a",
      title: "HOBOTNICA-V0.4.2",
      status: "running",
      branch: "feat/star-cards",
      activeSubagentCount: 3,
      pullRequests: [
        {
          host: "github.com",
          repository: "org/hobotnica",
          number: 42,
          url: "https://github.com/org/hobotnica/pull/42",
          stack: null,
          source: "created",
          linkedAt: T0,
          snapshot: {
            state: "open",
            isDraft: false,
            title: "Star cards",
            headBranch: "feat/star-cards",
            baseBranch: "main",
            checksState: "passing",
            updatedAt: T0,
            syncedAt: T0,
          },
        },
      ],
      createdAt: T0,
    });
    const t2 = makeThreadShell("t2", {
      projectId: "proj-b",
      title: "PHAROSVILLE-UPGRADE",
      status: "waiting",
      branch: "main",
      createdAt: "2026-11-27T10:02:00.000Z",
    });
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }),
          "proj-b": makeProject({ id: "proj-b", title: "pharosville" }),
        },
        threadsById: { t1, t2 },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {
        s1: makeTelemetryEntry({
          key: "s1",
          owningThreadId: "t1",
          subagentId: "s1",
          childThreadId: null,
          title: "worker-1",
          phase: "tool_running",
        }),
      },
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider(), makeProvider()],
    };
    const projection = makeCodexProjection("t1", {
      runs: [makeActiveRun("t1", "run-1")],
      plans: [
        {
          id: "plan-t1",
          threadId: "t1",
          runId: "run-1",
          nodeId: "node-1",
          status: "active",
          kind: "todo_list",
          steps: [
            { id: "s1", text: "Extract card", status: "completed" },
            { id: "s2", text: "Wire map", status: "running" },
            { id: "s3", text: "Verify", status: "pending" },
          ],
        },
      ],
    });
    useCockpitStore.setState({
      providers: [makeClaudeProvider(), makeProvider()],
      activeThreadId: "t1",
      activeThread: { ...createInitialActiveThreadState(), threadId: "t1", projection },
    });

    const onSelect = vi.fn();
    const onOpenThread = vi.fn();
    const onDismiss = vi.fn();
    renderField({
      systems: selectConstellationSystems(source),
      selection: { kind: "thread", threadId: "t1" },
      paneSlots: { t1: 1, t2: 2 },
      onSelect,
      onOpenThread,
      onDismiss,
    });

    const plate1 = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-plate"][data-thread-id="t1"]',
    )!;
    const plate2 = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-plate"][data-thread-id="t2"]',
    )!;
    expect(plate1).not.toBeNull();
    expect(plate2).not.toBeNull();

    // Sidebar card content: pane cuts, project name, title, plan chip + trace, agents, PR, branch.
    expect(plate1.classList.contains("nav-thread")).toBe(true);
    expect(plate1.dataset.selected).toBe("true");
    expect(plate1.dataset.paneNumber).toBe("1");
    expect(plate1.querySelector('[data-open-pane="1"]')).not.toBeNull();
    expect(plate1.querySelector('[data-thread-project="true"]')?.textContent).toBe("hobotnica");
    expect(plate1.querySelector('[data-thread-title="true"]')?.textContent).toBe(
      "HOBOTNICA-V0.4.2",
    );
    expect(plate1.querySelector('[data-thread-plan="plan-t1"]')?.textContent).toContain("1/3");
    expect(plate1.querySelector('[data-plan-trace="running"]')).not.toBeNull();
    expect(plate1.querySelector(".nav-agent-chip")?.textContent).toContain("3");
    expect(plate1.textContent).toContain("#42");
    expect(plate1.querySelector('[data-thread-branch="true"]')?.textContent).toContain(
      "feat/star-cards",
    );

    // Unselected star card dims while selected card stays elevated.
    expect(plate1.parentElement?.dataset.elevated).toBe("true");
    expect(plate1.parentElement?.dataset.dimmed).toBeUndefined();
    expect(plate2.parentElement?.dataset.dimmed).toBe("true");
    expect(plate2.dataset.paneNumber).toBe("2");

    // Clicking a plate selects its orchestrator without triggering empty-sky dismiss; double-click opens thread.
    act(() => {
      plate2.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 9 }),
      );
      plate2.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 9 }),
      );
      plate2.click();
    });
    expect(onDismiss).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledWith({ kind: "thread", threadId: "t2" });

    act(() => {
      plate2.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(onOpenThread).toHaveBeenCalledWith("t2");
  });

  it("renders a project logo in SVG and Canvas star cores when available and keeps the generic star otherwise", async () => {
    const logoUrl = "/api/assets/tok-logo/hobotnica-favicon.svg";
    const missingUrl = `/api/assets/tok-miss/${PROJECT_FAVICON_FALLBACK_MARKER}`;
    const createdImages: Array<{
      src: string;
      decoding: string;
      complete: boolean;
      naturalWidth: number;
      naturalHeight: number;
      width: number;
      height: number;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];

    class FakeImage {
      src = "";
      decoding = "";
      complete = false;
      naturalWidth = 64;
      naturalHeight = 64;
      width = 64;
      height = 64;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        createdImages.push(this);
      }
    }
    vi.stubGlobal("Image", FakeImage);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(720);

    const mintAssetUrl = vi.fn().mockImplementation(({ resource }: { resource: { cwd: string } }) =>
      Promise.resolve({
        relativeUrl: resource.cwd === "/workspace/hobotnica" ? logoUrl : missingUrl,
        expiresAt: Date.now() + 60 * 60_000,
      }),
    );
    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    const tWithLogo = makeThreadShell("t-logo", {
      projectId: "proj-logo",
      title: "Hobotnica run",
      status: "running",
      createdAt: T0,
    });
    const tNoLogo = makeThreadShell("t-nologo", {
      projectId: "proj-nologo",
      title: "Plain run",
      status: "idle",
      createdAt: "2026-11-27T10:02:00.000Z",
    });
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-logo": makeProject({
            id: "proj-logo",
            title: "hobotnica",
            workspaceRoot: "/workspace/hobotnica",
          }),
          "proj-nologo": makeProject({
            id: "proj-nologo",
            title: "plain",
            workspaceRoot: "/workspace/plain",
          }),
        },
        threadsById: { "t-logo": tWithLogo, "t-nologo": tNoLogo },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {},
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    const systems = selectConstellationSystems(source);

    // 1. SVG tier: initially falls back to generic star until Image onload fires, then swaps only proj-logo.
    await act(async () => {
      root.render(
        <ConstellationField
          systems={systems}
          selection={null}
          onSelect={vi.fn()}
          onDismiss={vi.fn()}
          onOpenThread={vi.fn()}
          onInspectSeat={vi.fn()}
          paneSlots={{}}
          inspectorPort={null}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelectorAll('[data-slot="constellation-svg-logo"]')).toHaveLength(0);
    expect(container.querySelectorAll(".syn-star-svg-emblem")).toHaveLength(2);
    const loadedImg = createdImages.find((img) => img.src === logoUrl);
    expect(loadedImg).toBeDefined();

    await act(async () => {
      loadedImg!.complete = true;
      loadedImg!.onload?.();
      await Promise.resolve();
    });

    const svgLogos = container.querySelectorAll('[data-slot="constellation-svg-logo"]');
    expect(svgLogos).toHaveLength(1);
    expect(svgLogos[0]?.getAttribute("href")).toBe(logoUrl);
    expect(svgLogos[0]?.getAttribute("clip-path")).toMatch(/^url\(#.+-star-logo-\d+\)$/u);
    expect(container.querySelectorAll(".syn-star-svg-emblem")).toHaveLength(1);

    // 2. Canvas tier: draws the ready logo via ctx.drawImage on the live canvas.
    const drawImage = vi.fn();
    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      globalAlpha: 1,
      font: "",
      textBaseline: "alphabetic",
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "low",
      save: vi.fn(),
      restore: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      clip: vi.fn(),
      drawImage,
      translate: vi.fn(),
      scale: vi.fn(),
      setTransform: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn(() => ({ width: 40 })),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    };
    vi.stubGlobal("CanvasRenderingContext2D", function () {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      mockCtx as unknown as CanvasRenderingContext2D,
    );

    await act(async () => {
      root.render(
        <ConstellationField
          systems={[...systems]}
          selection={null}
          onSelect={vi.fn()}
          onDismiss={vi.fn()}
          onOpenThread={vi.fn()}
          onInspectSeat={vi.fn()}
          paneSlots={{}}
          inspectorPort={null}
        />,
      );
      await Promise.resolve();
    });

    expect(drawImage).toHaveBeenCalledWith(
      loadedImg,
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
    );
  });

  it("renders Stealth SVG blueprint patterns, hierarchical ring tiers, curved repo chevrons, double-stroked collisions, overflow collision badge, and routed SVG tether", () => {
    const t1 = makeThreadShell("t1", {
      projectId: "proj-a",
      title: "Blueprint alpha",
      status: "running",
      createdAt: T0,
    });
    const t2 = makeThreadShell("t2", {
      projectId: "proj-a",
      title: "Blueprint beta",
      status: "running",
      createdAt: "2026-11-27T10:02:00.000Z",
    });
    const seats = Array.from({ length: 13 }, (_, i) =>
      makeTelemetryEntry({
        key: `w-${i}`,
        owningThreadId: "t1",
        subagentId: `w-${i}`,
        childThreadId: null,
        title: `Worker ${i}`,
        phase: i === 0 ? "awaiting_approval" : "tool_running",
        pendingActions:
          i === 0
            ? [
                {
                  kind: "approval",
                  requestId: "req-bp",
                  targetThreadId: "t1",
                  summary: "Approve",
                  audience: "operator",
                  awaitingSinceMs: T0_MS,
                },
              ]
            : [],
        // 13 writers editing src/blueprint.ts guarantees visible chord AND overflow writers beyond cap!
        workingSet: [{ path: "src/blueprint.ts", op: "edit", at: T0_MS, source: "push" }],
      }),
    );
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }) },
        threadsById: { t1, t2 },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: Object.fromEntries(seats.map((entry) => [entry.key, entry])),
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };

    const onSelect = vi.fn();
    renderField({
      systems: selectConstellationSystems(source),
      selection: { kind: "thread", threadId: "t1" },
      onSelect,
      inspectorPort: { x: 1020, y: 240 },
      seatBudgetPerSystem: 12,
    });

    // Blueprint grid + diagonal collision hatch <pattern> defs.
    expect(
      container.querySelector('[data-slot="constellation-svg-blueprint-pattern"]'),
    ).not.toBeNull();
    const hatchPattern = container.querySelector('[data-slot="constellation-svg-collision-hatch"]');
    expect(hatchPattern).not.toBeNull();

    // Curved quadratic repo sightline (<path d="M... Q...">) + midpoint directional chevron.
    const repoLink = container.querySelector<SVGPathElement>(".syn-star-svg-repo-link")!;
    expect(repoLink.tagName.toLowerCase()).toBe("path");
    expect(repoLink.getAttribute("d")).toMatch(/^M .+ Q .+$/u);
    expect(container.querySelectorAll(".syn-star-svg-repo-chevron")).toHaveLength(1);

    // Hierarchical ring stroke tiers (inner vs outer) + core & target crosshairs.
    expect(container.querySelector('.syn-star-svg-orbit[data-ring-tier="inner"]')).not.toBeNull();
    expect(container.querySelector('.syn-star-svg-orbit[data-ring-tier="outer"]')).not.toBeNull();
    expect(container.querySelectorAll(".syn-star-svg-crosshair").length).toBeGreaterThanOrEqual(2);
    expect(
      container.querySelector('[data-slot="constellation-svg-target-crosshair"]'),
    ).not.toBeNull();

    // Double-stroked collision band + chamfered hatched <polygon> file-path pill + core overflow collision badge.
    expect(container.querySelectorAll(".syn-star-svg-collision-outer").length).toBeGreaterThan(0);
    expect(container.querySelectorAll(".syn-star-svg-collision").length).toBeGreaterThan(0);
    const collisionPill = container.querySelector<SVGPolygonElement>(
      '[data-slot="constellation-svg-collision-pill"]',
    )!;
    expect(collisionPill.tagName.toLowerCase()).toBe("polygon");
    expect(collisionPill.getAttribute("fill")).toBe(`url(#${hatchPattern!.id})`);
    expect(container.querySelector(".syn-star-svg-collision-path")?.textContent).toBe(
      "src/blueprint.ts",
    );

    const overflowCollisionBadge = container.querySelector<SVGGElement>(
      '[data-slot="constellation-svg-overflow-collision"]',
    )!;
    expect(overflowCollisionBadge).not.toBeNull();
    expect(overflowCollisionBadge.dataset.collisionCount).toBe("1");
    expect(overflowCollisionBadge.textContent).toBe("!1");

    // Even with a visible chord on src/blueprint.ts, the overflow badge gets its own distinct SVG hit button.
    const visibleChordBtn = container.querySelector<HTMLButtonElement>(
      '[data-star-id="path:t1:src/blueprint.ts"]',
    )!;
    const overflowBadgeBtn = container.querySelector<HTMLButtonElement>(
      '[data-star-id="overflow-collisions:t1"]',
    )!;
    expect(visibleChordBtn).not.toBeNull();
    expect(visibleChordBtn.dataset.hitBox).toBe("rect");
    expect(overflowBadgeBtn).not.toBeNull();
    act(() => overflowBadgeBtn.click());
    expect(onSelect).toHaveBeenCalledWith({ kind: "overflow-collisions", threadId: "t1" });

    // Routed Inspector sightline tether parity in SVG fallback.
    const tether = container.querySelector<SVGGElement>('[data-slot="constellation-svg-tether"]')!;
    expect(tether).not.toBeNull();
    expect(tether.dataset.anchorEdge).toBe("left");
    expect(tether.querySelector(".syn-star-svg-tether")?.getAttribute("d")).toMatch(/^M /u);
    expect(tether.querySelector(".syn-star-svg-tether-port")?.getAttribute("cx")).toBe("1020");

    // Narrow 680px stage inside a wide 1440px window keeps left-edge tether aligned with CSS inspector.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(680);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(720);
    act(() => {
      root.render(
        <ConstellationField
          key="narrow-stage-wide-window"
          systems={selectConstellationSystems(source)}
          selection={{ kind: "thread", threadId: "t1" }}
          onSelect={vi.fn()}
          onDismiss={vi.fn()}
          onOpenThread={vi.fn()}
          onInspectSeat={vi.fn()}
          paneSlots={{}}
          inspectorPort={{ x: 380, y: 240 }}
          seatBudgetPerSystem={12}
        />,
      );
    });
    const narrowStageTether = container.querySelector<SVGGElement>(
      '[data-slot="constellation-svg-tether"]',
    )!;
    expect(narrowStageTether.dataset.anchorEdge).toBe("left");

    // Narrow <=720px viewport switches SVG tether anchor to top edge of the CSS bottom sheet.
    Object.defineProperty(window, "innerWidth", { value: 640, configurable: true, writable: true });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    const narrowViewportTether = container.querySelector<SVGGElement>(
      '[data-slot="constellation-svg-tether"]',
    )!;
    expect(narrowViewportTether.dataset.anchorEdge).toBe("top");
  });

  it("performs zero per-frame getBoundingClientRect layout reads during RAF orbital ticks", () => {
    const queue = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: FrameRequestCallback) => {
        const id = nextId++;
        queue.set(id, cb);
        return id;
      }),
    );
    vi.stubGlobal(
      "cancelAnimationFrame",
      vi.fn((id: number) => {
        queue.delete(id);
      }),
    );

    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      globalAlpha: 1,
      font: "",
      textBaseline: "alphabetic",
      save: vi.fn(),
      restore: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      setTransform: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn(() => ({ width: 40 })),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    };
    vi.stubGlobal("CanvasRenderingContext2D", function () {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      mockCtx as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(720);

    renderField({
      systems: makeSystems(true),
      selection: { kind: "thread", threadId: "t1" },
      inspectorPort: { x: 960, y: 240 },
    });
    expect(queue.size).toBe(1);

    // Spy on getBoundingClientRect AFTER initial mount/measurement; RAF frames must never force layout reads.
    const layoutReadSpy = vi.spyOn(Element.prototype, "getBoundingClientRect");
    for (let frameIdx = 1; frameIdx <= 8; frameIdx += 1) {
      const entries = [...queue.entries()];
      queue.clear();
      act(() => {
        for (const [, cb] of entries) cb(frameIdx * 16);
      });
    }
    expect(layoutReadSpy).not.toHaveBeenCalled();
  });

  it("activates shifted collision pills in Canvas click/hover and aligns SVG button rects without panning", () => {
    const t1 = makeThreadShell("t1", {
      projectId: "proj-a",
      title: "Collision core",
      status: "running",
    });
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
      },
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    const systems = selectConstellationSystems(source);
    const scene = buildConstellationScene(systems, { width: 1200, height: 720 });
    const frame = evaluateOrbitalFrame(scene, new Map());
    const chord = frame.systems[0]!.collisions[0]!;
    const midScreen = worldToScreen(chord.mid, { panX: 0, panY: 0, zoom: 1 });
    // Place the star's measured DOM plate directly across midScreen to force a vertical pill shift >= 30px.
    const blockingPlateRect = {
      x: midScreen.x - 120,
      y: midScreen.y - 16,
      w: 240,
      h: 32,
    };

    const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly targets = new Set<Element>();
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
          observers.push(this);
        }
        observe(target: Element) {
          this.targets.add(target);
        }
        unobserve(target: Element) {
          this.targets.delete(target);
        }
        disconnect() {
          this.targets.clear();
        }
      },
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(720);

    const mockRect = (x: number, y: number, w: number, h: number): DOMRect => ({
      left: x,
      top: y,
      width: w,
      height: h,
      right: x + w,
      bottom: y + h,
      x,
      y,
      toJSON: () => ({}),
    });

    // 1. SVG tier: button rect matches the exact shifted SVG collision pill rect.
    const onSelectSvg = vi.fn();
    renderField({ systems, onSelect: onSelectSvg });
    const stageSvg = container.querySelector<HTMLElement>('[data-slot="constellation-field"]')!;
    const plateAnchorSvg = container.querySelector<HTMLElement>(".syn-star-plate-anchor")!;
    vi.spyOn(stageSvg, "getBoundingClientRect").mockReturnValue(mockRect(0, 0, 1200, 720));
    vi.spyOn(plateAnchorSvg, "getBoundingClientRect").mockReturnValue(
      mockRect(blockingPlateRect.x, blockingPlateRect.y, blockingPlateRect.w, blockingPlateRect.h),
    );
    act(() => {
      for (const obs of observers) {
        if (obs.targets.has(plateAnchorSvg)) obs.callback([], obs as unknown as ResizeObserver);
      }
    });

    const expectedSvgLayout = computeCollisionPillLayout(
      frame,
      { panX: 0, panY: 0, zoom: 1 },
      1200,
      720,
      "shared edit",
      [blockingPlateRect],
    );
    const expectedSvgPill = expectedSvgLayout.pills[0]!;
    expect(
      Math.abs(expectedSvgPill.rect.y + expectedSvgPill.rect.h / 2 - midScreen.y),
    ).toBeGreaterThanOrEqual(30);

    const svgPathBtn = container.querySelector<HTMLButtonElement>(
      '[data-star-id="path:t1:src/auth.ts"]',
    )!;
    expect(svgPathBtn.dataset.hitBox).toBe("rect");
    expect(Number.parseFloat(svgPathBtn.style.left)).toBeCloseTo(expectedSvgPill.rect.x, 1);
    expect(Number.parseFloat(svgPathBtn.style.top)).toBeCloseTo(expectedSvgPill.rect.y, 1);
    expect(Number.parseFloat(svgPathBtn.style.width)).toBeCloseTo(expectedSvgPill.rect.w, 1);
    expect(Number.parseFloat(svgPathBtn.style.height)).toBeCloseTo(expectedSvgPill.rect.h, 1);
    act(() => svgPathBtn.click());
    expect(onSelectSvg).toHaveBeenCalledWith({ kind: "path", threadId: "t1", path: "src/auth.ts" });

    // 2. Canvas tier: clicking & hovering the shifted pill rect activates the collision instead of panning.
    const flushHover = captureHoverFrame();
    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      globalAlpha: 1,
      font: "",
      textBaseline: "alphabetic",
      save: vi.fn(),
      restore: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      setTransform: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn((text: string) => ({ width: text.length * 6 })),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    };
    vi.stubGlobal("CanvasRenderingContext2D", function () {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      mockCtx as unknown as CanvasRenderingContext2D,
    );

    const onSelectCanvas = vi.fn();
    const onDismissCanvas = vi.fn();
    act(() => {
      root.render(
        <ConstellationField
          key="canvas-shifted-pill"
          systems={systems}
          selection={null}
          onSelect={onSelectCanvas}
          onDismiss={onDismissCanvas}
          onOpenThread={vi.fn()}
          onInspectSeat={vi.fn()}
          paneSlots={{}}
          inspectorPort={null}
        />,
      );
    });
    const stageCanvas = container.querySelector<HTMLElement>('[data-slot="constellation-field"]')!;
    const plateAnchorCanvas = container.querySelector<HTMLElement>(".syn-star-plate-anchor")!;
    vi.spyOn(stageCanvas, "getBoundingClientRect").mockReturnValue(mockRect(0, 0, 1200, 720));
    vi.spyOn(plateAnchorCanvas, "getBoundingClientRect").mockReturnValue(
      mockRect(blockingPlateRect.x, blockingPlateRect.y, blockingPlateRect.w, blockingPlateRect.h),
    );
    act(() => {
      for (const obs of observers) {
        if (obs.targets.has(plateAnchorCanvas)) obs.callback([], obs as unknown as ResizeObserver);
      }
    });

    const expectedCanvasLayout = computeCollisionPillLayout(
      frame,
      { panX: 0, panY: 0, zoom: 1 },
      1200,
      720,
      "shared edit",
      [blockingPlateRect],
      (text) => text.length * 6,
    );
    const shiftedPill = expectedCanvasLayout.pills[0]!;
    const clickX = shiftedPill.rect.x + shiftedPill.rect.w / 2;
    const clickY = shiftedPill.rect.y + shiftedPill.rect.h / 2;
    expect(Math.abs(clickY - midScreen.y)).toBeGreaterThanOrEqual(30);

    // Only the last pointer sample should cause a layout read.
    const read = vi.mocked(stageCanvas.getBoundingClientRect);
    read.mockClear();
    act(() => {
      stageCanvas.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: 1, clientY: 1 }),
      );
    });
    act(() => {
      stageCanvas.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: clickX,
          clientY: clickY,
        }),
      );
    });
    expect(read).not.toHaveBeenCalled();
    flushHover();
    expect(read).toHaveBeenCalledTimes(1);
    expect(stageCanvas.dataset.hoveredKind).toBe("path");
    expect(container.querySelector('[data-slot="constellation-tooltip"]')?.textContent).toContain(
      "src/auth.ts",
    );

    // Clicking the shifted pill selects the collision instead of starting a pan drag.
    act(() => {
      stageCanvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 7,
          clientX: clickX,
          clientY: clickY,
        }),
      );
      stageCanvas.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          button: 0,
          pointerId: 7,
          clientX: clickX + 25,
          clientY: clickY + 25,
        }),
      );
      stageCanvas.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 0,
          pointerId: 7,
          clientX: clickX + 25,
          clientY: clickY + 25,
        }),
      );
    });
    expect(onSelectCanvas).toHaveBeenCalledWith({
      kind: "path",
      threadId: "t1",
      path: "src/auth.ts",
    });
    expect(onDismissCanvas).not.toHaveBeenCalled();
    expect(container.querySelector('[data-slot="constellation-reset-view"]')).toBeNull();
  });

  it("renders all 39 satellites across 3+ SVG rings with dense-mode label suppression and instant hover/focus/select reveal", () => {
    const t1 = makeThreadShell("t-swarm", {
      projectId: "proj-a",
      title: "Swarm 39",
      status: "running",
    });
    const makeSwarmSystems = (count: number) => {
      const source: ConstellationSourceState = {
        shell: {
          ...createInitialShellState(),
          synchronized: true,
          projectsById: { "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }) },
          threadsById: { "t-swarm": t1 },
        },
        activeThread: createInitialActiveThreadState(),
        subagentTelemetryByKey: Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            `a-${i}`,
            makeTelemetryEntry({
              key: `a-${i}`,
              owningThreadId: "t-swarm",
              subagentId: `a-${i}`,
              childThreadId: null,
              role: `worker-${String(i).padStart(2, "0")}`,
              title: `Task ${i}`,
              phase: "tool_running",
            }),
          ]),
        ),
        threadSubagentsByThreadId: {},
        providers: [makeClaudeProvider()],
      };
      return selectConstellationSystems(source);
    };

    // 1. Small system (<=8 satellites) keeps ambient SVG satellite labels.
    renderField({ systems: makeSwarmSystems(6) });
    expect(
      container.querySelectorAll('[data-slot="constellation-svg-sat-label"]').length,
    ).toBeGreaterThan(0);

    // 2. 39-agent swarm renders all 39 satellites across >=3 concentric rings with ZERO +N overflow and ZERO ambient labels.
    const swarm39 = makeSwarmSystems(39);
    renderField({ systems: swarm39 });
    expect(container.querySelectorAll(".syn-star-svg-sat")).toHaveLength(39);
    expect(container.querySelectorAll(".syn-star-svg-orbit").length).toBeGreaterThanOrEqual(3);
    expect(container.querySelector('[data-slot="constellation-svg-overflow"]')).toBeNull();
    expect(container.querySelectorAll('[data-slot="constellation-svg-sat-label"]')).toHaveLength(0);

    // Compact jewel-like 4.5px dot radius on dense swarms.
    const firstCircle = container.querySelector<SVGCircleElement>(".syn-star-svg-sat circle")!;
    expect(firstCircle.getAttribute("r")).toBe("4.5");

    // 3. Hovering a satellite via SVG nearest-mark pointer routing reveals its full SVG callout label; leaving hides it.
    const stageEl = container.querySelector<HTMLElement>('[data-slot="constellation-field"]')!;
    vi.spyOn(stageEl, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1200,
      height: 720,
      right: 1200,
      bottom: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const satBtn = container.querySelector<HTMLButtonElement>(
      '[data-star-id="seat:t-swarm/a-12"]',
    )!;
    const flushHover = captureHoverFrame();
    const satX = Number.parseFloat(satBtn.style.left);
    const satY = Number.parseFloat(satBtn.style.top);
    act(() => {
      stageEl.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: satX, clientY: satY }),
      );
    });
    flushHover();
    const hoveredLabels = container.querySelectorAll('[data-slot="constellation-svg-sat-label"]');
    expect(hoveredLabels).toHaveLength(1);
    expect(hoveredLabels[0]?.getAttribute("data-sat-id")).toBe("seat:t-swarm/a-12");
    expect(hoveredLabels[0]?.textContent).toContain("worker-12 · Task 12");

    act(() => {
      stageEl.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
    });
    expect(container.querySelectorAll('[data-slot="constellation-svg-sat-label"]')).toHaveLength(0);

    // 4. Keyboard-focusing a satellite immediately reveals its full SVG callout label; blur hides it.
    act(() => satBtn.focus());
    expect(container.querySelectorAll('[data-slot="constellation-svg-sat-label"]')).toHaveLength(1);
    expect(
      container.querySelector('[data-slot="constellation-svg-sat-label"]')?.textContent,
    ).toContain("worker-12 · Task 12");

    act(() => satBtn.blur());
    expect(container.querySelectorAll('[data-slot="constellation-svg-sat-label"]')).toHaveLength(0);

    // 5. Selecting a satellite immediately renders its full SVG callout label.
    renderField({
      systems: swarm39,
      selection: { kind: "seat", threadId: "t-swarm", taskId: "t-swarm/a-25" },
    });
    const selectedLabels = container.querySelectorAll('[data-slot="constellation-svg-sat-label"]');
    expect(selectedLabels).toHaveLength(1);
    expect(selectedLabels[0]?.getAttribute("data-sat-id")).toBe("seat:t-swarm/a-25");
    expect(selectedLabels[0]?.textContent).toContain("worker-25 · Task 25");
  });

  it("routes 4x96 SVG pointer hover and clicks through nearest-mark hit testing with full mark.label while keeping keyboard buttons intact", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(720);
    const threads = Array.from({ length: 4 }, (_, sysIdx) =>
      makeThreadShell(`svg-sys-${sysIdx}`, {
        projectId: `proj-${sysIdx % 2}`,
        title: `Cluster ${sysIdx}`,
        status: "running",
        createdAt: `2026-11-27T10:0${sysIdx}:00.000Z`,
      }),
    );
    const entries: Record<string, ReturnType<typeof makeTelemetryEntry>> = {};
    for (let sysIdx = 0; sysIdx < threads.length; sysIdx += 1) {
      const tid = threads[sysIdx]!.id;
      for (let i = 0; i < 96; i += 1) {
        const sid = `s-${sysIdx}-${String(i).padStart(2, "0")}`;
        entries[sid] = makeTelemetryEntry({
          key: sid,
          owningThreadId: tid,
          subagentId: sid,
          childThreadId: null,
          role: "reviewer",
          title: `Cluster ${sysIdx} Task ${i}`,
          phase: "tool_running",
        });
      }
    }
    const source: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-0": makeProject({ id: "proj-0", title: "alpha" }),
          "proj-1": makeProject({ id: "proj-1", title: "beta" }),
        },
        threadsById: Object.fromEntries(threads.map((th) => [th.id, th])),
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: entries,
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    const systems = selectConstellationSystems(source);
    const onSelect = vi.fn();
    renderField({ systems, onSelect });

    const stage = container.querySelector<HTMLElement>('[data-slot="constellation-field"]')!;
    expect(stage.dataset.renderTier).toBe("svg");
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1200,
      height: 720,
      right: 1200,
      bottom: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // A11y layer stays in DOM with all 4 cores + 384 seat buttons for keyboard accessibility, while pointer routing uses stage hit-testing.
    const a11yLayer = container.querySelector<HTMLElement>(".syn-star-a11y-layer")!;
    expect(a11yLayer.dataset.pointerMode).toBe("svg");
    const seatButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.syn-star-hit[data-star-kind="seat"]'),
    );
    expect(seatButtons).toHaveLength(384);

    // Find an earlier satellite button whose center lies inside a later button's 34x34px bounding box (<=17px away).
    const scene = buildConstellationScene(systems, { width: 1200, height: 720 });
    const fit = computeFitCamera(scene, 1200, 720);
    const frame = evaluateOrbitalFrame(scene, new Map());
    let earlierPair: {
      readonly earlierId: string;
      readonly earlierThreadId: string;
      readonly earlierTaskId: string;
      readonly earlierLabel: string;
      readonly screenPt: { x: number; y: number };
    } | null = null;
    for (const liveSys of frame.systems) {
      const sats = liveSys.satellites;
      for (let i = 0; i < sats.length && earlierPair === null; i += 1) {
        const ptA = worldToScreen(sats[i]!.point, fit);
        for (let j = i + 1; j < sats.length; j += 1) {
          const ptB = worldToScreen(sats[j]!.point, fit);
          if (Math.abs(ptA.x - ptB.x) <= 16 && Math.abs(ptA.y - ptB.y) <= 16) {
            earlierPair = {
              earlierId: sats[i]!.mark.id,
              earlierThreadId: sats[i]!.mark.threadId,
              earlierTaskId: sats[i]!.mark.taskId,
              earlierLabel: sats[i]!.mark.label,
              screenPt: ptA,
            };
            break;
          }
        }
      }
    }
    expect(earlierPair).not.toBeNull();

    const flushHover = captureHoverFrame();
    // Pointer hover at the earlier dot's center hits the earlier dot (NOT the later overlapping button) and renders full mark.label.
    act(() => {
      stage.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: earlierPair!.screenPt.x,
          clientY: earlierPair!.screenPt.y,
        }),
      );
    });
    flushHover();
    const hoveredLabel = container.querySelector('[data-slot="constellation-svg-sat-label"]');
    expect(hoveredLabel?.getAttribute("data-sat-id")).toBe(earlierPair!.earlierId);
    expect(hoveredLabel?.textContent).toContain(earlierPair!.earlierLabel);

    // Pointer click at the earlier dot's center selects the exact earlier dot.
    act(() => {
      stage.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 11,
          clientX: earlierPair!.screenPt.x,
          clientY: earlierPair!.screenPt.y,
        }),
      );
    });
    expect(onSelect).toHaveBeenCalledWith({
      kind: "seat",
      threadId: earlierPair!.earlierThreadId,
      taskId: earlierPair!.earlierTaskId,
    });

    // Keyboard focus on a seat button still works and reveals full mark.label.
    const focusedBtn = container.querySelector<HTMLButtonElement>(
      `[data-star-id="${earlierPair!.earlierId}"]`,
    )!;
    act(() => {
      stage.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
      focusedBtn.focus();
    });
    expect(
      container.querySelector('[data-slot="constellation-svg-sat-label"]')?.textContent,
    ).toContain(earlierPair!.earlierLabel);
  });

  it("renders top 4 urgent SVG callouts and +2 urgent badge in a 6-urgent 39-agent failure storm, and rebases Canvas shells smoothly when adding seat 39 after 2.8s", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1440);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(820);

    // 1. SVG failure storm: 6 urgent seats in a 39-agent system keep top 4 labeled + "+2 urgent" badge.
    const tStorm = makeThreadShell("svg-storm", {
      projectId: "proj-a",
      title: "SVG Storm",
      status: "running",
    });
    const stormEntries: Record<string, ReturnType<typeof makeTelemetryEntry>> = {};
    for (let i = 0; i < 39; i += 1) {
      stormEntries[`st-${i}`] = makeTelemetryEntry({
        key: `st-${i}`,
        owningThreadId: "svg-storm",
        subagentId: `st-${i}`,
        childThreadId: null,
        role: `seat-${String(i).padStart(2, "0")}`,
        title: `Task ${i}`,
        phase:
          i < 2 ? "failed" : i < 4 ? "awaiting_approval" : i < 6 ? "interrupted" : "tool_running",
        ...(i < 2
          ? { completedAtMs: T0_MS + 300 - i * 10, updatedAtMs: T0_MS + 300 - i * 10 }
          : {}),
        ...(i >= 4 && i < 6
          ? {
              workState: "paused" as const,
              pause: {
                reason: "turn_limit" as const,
                sourceRunId: "run-1",
                requiredNativeSessionId: null,
                canContinueInSession: true,
                partialSummary: null,
                remainingContinuations: 1,
              },
              updatedAtMs: T0_MS + 100,
            }
          : {}),
      });
    }
    const stormSource: ConstellationSourceState = {
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }) },
        threadsById: { "svg-storm": tStorm },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: stormEntries,
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    };
    renderField({ systems: selectConstellationSystems(stormSource) });
    expect(container.querySelectorAll('[data-slot="constellation-svg-sat-label"]')).toHaveLength(4);
    const urgentOverflow = container.querySelector<SVGGElement>(
      '[data-slot="constellation-svg-urgent-overflow"]',
    );
    expect(urgentOverflow).not.toBeNull();
    expect(urgentOverflow?.dataset.hiddenUrgentCount).toBe("2");
    expect(urgentOverflow?.textContent).toBe("+2 urgent");
    await act(() => setLanguage("sr-Cyrl"));
    expect(
      container.querySelector('[data-slot="constellation-svg-urgent-overflow"]')?.textContent,
    ).toBe("+2 хитна");
    await act(() => setLanguage("en"));

    // 2. Canvas live orbit sharing: advance 38 moving seats by 2.8s via RAF, add seat 39, verify zero collisions.
    const queue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        queue.set(id, cb);
        return id;
      }),
    );
    vi.stubGlobal(
      "cancelAnimationFrame",
      vi.fn((id: number) => {
        queue.delete(id);
      }),
    );
    const arcCalls: Array<[number, number, number, number, number]> = [];
    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      globalAlpha: 1,
      font: "",
      textBaseline: "alphabetic",
      save: vi.fn(),
      restore: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn((x: number, y: number, r: number, start: number, end: number) => {
        arcCalls.push([x, y, r, start, end]);
      }),
      fill: vi.fn(),
      stroke: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      setTransform: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn((text: string) => ({ width: text.length * 6 })),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    };
    vi.stubGlobal("CanvasRenderingContext2D", function () {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      mockCtx as unknown as CanvasRenderingContext2D,
    );

    const makeCanvasSwarm = (count: number) => {
      const tSwarm = makeThreadShell("canvas-39", {
        projectId: "proj-a",
        title: "Live Swarm",
        status: "running",
      });
      const source: ConstellationSourceState = {
        shell: {
          ...createInitialShellState(),
          synchronized: true,
          projectsById: { "proj-a": makeProject({ id: "proj-a", title: "hobotnica" }) },
          threadsById: { "canvas-39": tSwarm },
        },
        activeThread: createInitialActiveThreadState(),
        subagentTelemetryByKey: Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            `c-${String(i).padStart(2, "0")}`,
            makeTelemetryEntry({
              key: `c-${String(i).padStart(2, "0")}`,
              owningThreadId: "canvas-39",
              subagentId: `c-${String(i).padStart(2, "0")}`,
              childThreadId: null,
              role: `worker-${i}`,
              title: `Live ${i}`,
              phase: "tool_running",
            }),
          ]),
        ),
        threadSubagentsByThreadId: {},
        providers: [makeClaudeProvider()],
      };
      return selectConstellationSystems(source);
    };

    renderField({ systems: makeCanvasSwarm(38) });
    // Advance 2.8s in 50ms steps (56 frames).
    for (let step = 1; step <= 56; step += 1) {
      const callbacks = [...queue.values()];
      queue.clear();
      act(() => {
        for (const cb of callbacks) cb(step * 50);
      });
    }

    // Clear recorded arcs, then add seat 39 so ConstellationField rebases shells and paints immediately.
    arcCalls.length = 0;
    act(() => {
      root.render(
        <ConstellationField
          systems={makeCanvasSwarm(39)}
          selection={null}
          onSelect={vi.fn()}
          onDismiss={vi.fn()}
          onOpenThread={vi.fn()}
          onInspectSeat={vi.fn()}
          paneSlots={{}}
          inspectorPort={null}
        />,
      );
    });

    // Dense active jewel dots paint outer casing radius 4.5 + 1.5 = 6.0 (one per satellite).
    const paintedDots = arcCalls.filter(([, , r]) => Math.abs(r - 6) < 0.05);
    expect(paintedDots).toHaveLength(39);
    let minDotGap = Number.POSITIVE_INFINITY;
    for (let i = 0; i < paintedDots.length; i += 1) {
      for (let j = i + 1; j < paintedDots.length; j += 1) {
        const d = Math.hypot(
          paintedDots[i]![0] - paintedDots[j]![0],
          paintedDots[i]![1] - paintedDots[j]![1],
        );
        if (d < minDotGap) minDotGap = d;
      }
    }
    expect(minDotGap).toBeGreaterThanOrEqual(20);
  });

  it("stays idle at 0 RAF in Overdrive without active orbits, links, or alert beacons", () => {
    const queue = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const raf = vi.fn((cb: FrameRequestCallback) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    });
    const caf = vi.fn((id: number) => {
      queue.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", raf);
    vi.stubGlobal("cancelAnimationFrame", caf);

    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      globalAlpha: 1,
      font: "",
      textBaseline: "alphabetic",
      save: vi.fn(),
      restore: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      setTransform: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn(() => ({ width: 40 })),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    };
    vi.stubGlobal("CanvasRenderingContext2D", function () {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      mockCtx as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(720);

    act(() => {
      useCockpitStore.setState({ hudIntensity: "overdrive" });
    });

    const media = new Map<string, EventTarget & { matches: boolean }>();
    vi.stubGlobal("matchMedia", (query: string) => {
      const target = media.get(query) ?? Object.assign(new EventTarget(), { matches: false });
      media.set(query, target);
      return target;
    });
    const soloIdle = selectConstellationSystems({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-solo": makeProject({ id: "proj-solo", title: "solo-repo" }) },
        threadsById: {
          t1: makeThreadShell("t1", {
            projectId: "proj-solo",
            title: "Quiet orchestrator",
            status: "idle",
          }),
        },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {},
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    });
    renderField({ systems: soloIdle });
    expect(raf).not.toHaveBeenCalled();

    const quiet = makeSystems(false, "quiet");
    const watched = makeSystems(false, "watch");
    renderField({ systems: quiet });
    expect(queue.size).toBe(0);
    renderField({ systems: watched });
    expect(container.querySelector('[data-render-tier="canvas"]')).not.toBeNull();
    expect(queue.size).toBe(1);
    const resetWatch = panOutOfView();
    expect(queue.size).toBe(0);
    resetWatch();
    expect(queue.size).toBe(1);
    renderField({ systems: quiet });
    expect(queue.size).toBe(0);

    const reduce = "(prefers-reduced-motion: reduce)";
    const forced = "(forced-colors: active)";
    renderField({ systems: watched });
    const setMedia = (query: string, matches: boolean) => {
      const target = media.get(query)!;
      target.matches = matches;
      act(() => {
        target.dispatchEvent(new Event("change"));
      });
    };
    setMedia(reduce, true);
    expect(queue.size).toBe(0);
    setMedia(reduce, false);
    expect(queue.size).toBe(1);
    setMedia(forced, true);
    expect(queue.size).toBe(0);
    expect(
      container.querySelectorAll('.syn-star-svg-command[data-active-watch="true"]'),
    ).toHaveLength(3);
    setMedia(forced, false);
    expect(queue.size).toBe(1);

    const soloWithAlert = selectConstellationSystems({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-solo": makeProject({ id: "proj-solo", title: "solo-repo" }) },
        threadsById: {
          t1: makeThreadShell("t1", {
            projectId: "proj-solo",
            title: "Alert orchestrator",
            status: "running",
            activeRunId: "run-1",
          }),
        },
      },
      activeThread: createInitialActiveThreadState(),
      subagentTelemetryByKey: {
        s1: makeTelemetryEntry({
          key: "s1",
          owningThreadId: "t1",
          subagentId: "s1",
          childThreadId: null,
          title: "approval-seat",
          phase: "awaiting_approval",
        }),
      },
      threadSubagentsByThreadId: {},
      providers: [makeClaudeProvider()],
    });
    renderField({ systems: soloWithAlert });
    expect(queue.size).toBe(1);
    const reset = panOutOfView();
    expect(queue.size).toBe(0);
    renderField({ systems: makeSystems(false) });
    expect(queue.size).toBe(0);
    reset();
    expect(queue.size).toBe(1);
  });

  describe("stage lifecycle", () => {
    const stage = () => container.querySelector<HTMLElement>('[data-slot="constellation-field"]')!;
    const tooltip = () =>
      container.querySelector<HTMLElement>('[data-slot="constellation-tooltip"]');
    const markAt = (id: string) => {
      const { style } = container.querySelector<HTMLElement>(`[data-star-id="${id}"]`)!;
      return { x: Number.parseFloat(style.left), y: Number.parseFloat(style.top) };
    };
    /** Screen distance between the two stars, which scales with the camera zoom. */
    const starGap = () => {
      const [a, b] = [markAt("thread:t1"), markAt("thread:t2")];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };
    const pointer = (type: string, clientX = 10, clientY = 10) =>
      act(() => {
        stage().dispatchEvent(
          new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX, clientY }),
        );
      });
    const wheel = (init: WheelEventInit) => {
      act(() => {
        stage().dispatchEvent(new WheelEvent("wheel", { bubbles: true, ...init }));
      });
      const gap = starGap();
      act(() => {
        stage().dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true }));
      });
      return gap;
    };

    /** Canvas tier with recorded arcs and a frame queue the test advances by hand. */
    function stubCanvasStage() {
      const queue = new Map<number, FrameRequestCallback>();
      let nextId = 1;
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
        queue.set(nextId, callback);
        return nextId++;
      });
      vi.stubGlobal("cancelAnimationFrame", (id: number) => queue.delete(id));
      const arc = vi.fn();
      const context = new Proxy<Record<string, unknown>>(
        {
          arc,
          measureText: () => ({ width: 40 }),
          createRadialGradient: () => ({ addColorStop: () => {} }),
          createLinearGradient: () => ({ addColorStop: () => {} }),
        },
        { get: (target, name) => target[String(name)] ?? (() => {}) },
      );
      vi.stubGlobal("CanvasRenderingContext2D", function () {});
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
        context as unknown as CanvasRenderingContext2D,
      );
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(720);
      const advance = (frames: number, startMs: number) => {
        for (let frame = 0; frame < frames; frame += 1) {
          arc.mockClear();
          const callbacks = [...queue.values()];
          queue.clear();
          act(() => {
            for (const callback of callbacks) callback(startMs + frame * 50);
          });
        }
      };
      return { arc, advance };
    }

    it("pans a focused seat into view from the drawn SVG frame after canvas motion", () => {
      const { advance } = stubCanvasStage();
      renderField();
      advance(80, 1000);
      act(() => useCockpitStore.setState({ hudIntensity: "stealth" }));
      expect(stage().dataset.renderTier).toBe("svg");

      pointer("pointerdown");
      pointer("pointermove", 20 - markAt("seat:t1/s1").x);
      pointer("pointerup", 20 - markAt("seat:t1/s1").x);
      expect(markAt("seat:t1/s1").x).toBeLessThan(64);
      act(() => {
        stage().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      });
      expect(markAt("seat:t1/s1").x).toBeCloseTo(64, 1);
    });

    it.each(["pointercancel", "lostpointercapture"])("ends an aborted drag on %s", (type) => {
      const { onDismiss } = renderField();
      pointer("pointerdown");
      pointer("pointermove", 60, 40);
      expect(stage().dataset.dragging).toBe("true");
      const dragged = markAt("thread:t1");

      pointer(type, 60, 40);
      expect(stage().dataset.dragging).toBeUndefined();
      pointer("pointermove", 300, 300);
      expect(markAt("thread:t1")).toEqual(dragged);
      expect(onDismiss).not.toHaveBeenCalled();
    });

    it("scales wheel zoom with the delta, within one step, and ignores horizontal scroll", () => {
      renderField();
      const fit = starGap();
      expect(wheel({ deltaX: 30, deltaY: 0 })).toBe(fit);

      const nudge = wheel({ deltaY: -4 });
      const notch = wheel({ deltaY: -100 });
      expect(nudge).toBeGreaterThan(fit);
      expect(nudge).toBeLessThan(notch);
      expect(notch / fit).toBeCloseTo(1.12, 3);
      expect(wheel({ deltaY: -5000 }) / fit).toBeCloseTo(1.12, 3);
      expect(wheel({ deltaY: 5000 }) / fit).toBeCloseTo(0.89, 3);
      // Three lines are more than one 100 px notch; a pinch reports small Ctrl+wheel deltas.
      expect(wheel({ deltaY: -3, deltaMode: 1 }) / fit).toBeCloseTo(1.12, 3);
      expect(wheel({ deltaY: -4, ctrlKey: true })).toBeGreaterThan(nudge);
    });

    it("drops a removed system's brake so it orbits at full speed when it returns", () => {
      const { arc, advance } = stubCanvasStage();
      const systems = makeSystems(true);
      renderField({ systems });
      advance(4, 1000);
      const freshFrame = structuredClone(arc.mock.calls);
      expect(freshFrame.length).toBeGreaterThan(0);
      act(() => root.render(null));

      const seat = { kind: "seat", threadId: "t1", taskId: "t1/s1" } as const;
      renderField({ systems, selection: seat });
      advance(12, 2000);
      renderField({ systems: systems.filter((system) => system.thread.thread.id !== "t1") });
      renderField({ systems });
      advance(4, 4000);
      expect(arc.mock.calls).toEqual(freshFrame);
    });

    it("keeps a hover tooltip on a still mark and clears it when the mark moves or leaves", () => {
      const flushHover = captureHoverFrame();
      const hoverSeat = () => {
        const { x, y } = markAt("seat:t1/s1");
        pointer("pointermove", x, y);
        flushHover();
        expect(tooltip()?.textContent).toContain("auth-impl");
      };
      renderField();
      hoverSeat();
      expect(stage().dataset.hoveredKind).toBe("seat");

      // A telemetry tick rebuilds the scene without moving anything.
      renderField({ systems: makeSystems(true) });
      expect(tooltip()?.textContent).toContain("auth-impl");

      act(() => {
        stage().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 }));
      });
      expect(tooltip()).toBeNull();
      expect(stage().dataset.hoveredKind).toBe("seat");

      hoverSeat();
      renderField({ systems: makeSystems(false) });
      expect(tooltip()).toBeNull();
      expect(stage().dataset.hoveredKind).toBeUndefined();
    });

    it("releases decoded logos once their project leaves the map", async () => {
      const images: Array<{ src: string; onload: (() => void) | null }> = [];
      vi.stubGlobal(
        "Image",
        class {
          src = "";
          complete = false;
          naturalWidth = 64;
          naturalHeight = 64;
          onload: (() => void) | null = null;
          constructor() {
            images.push(this);
          }
        },
      );
      useCockpitStore.setState({
        connectionState: "connected",
        mintAssetUrl: vi.fn(async () => ({
          relativeUrl: "/api/assets/tok/logo.svg",
          expiresAt: Date.now() + 60 * 60_000,
        })),
      });
      const logos = () => container.querySelectorAll('[data-slot="constellation-svg-logo"]');
      const systems = makeSystems(false);
      renderField({ systems });
      await act(async () => {});
      act(() => images[0]!.onload?.());
      expect(logos().length).toBeGreaterThan(0);

      renderField({ systems: [] });
      renderField({ systems });
      expect(logos()).toHaveLength(0);
      act(() => images.at(-1)!.onload?.());
      expect(logos().length).toBeGreaterThan(0);
    });

    it("loads ClaudeVille portraits strictly for Tier 1 & Tier 2 CoS stars when enabled, keeps Tier 3 favicons, and falls back when OFF or on error", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ available: true, assetVersion: "v21" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const images: Array<{
        src: string;
        complete: boolean;
        naturalWidth: number;
        naturalHeight: number;
        listeners: Map<string, Set<() => void>>;
        addEventListener: (
          type: string,
          cb: () => void,
          options?: { signal?: AbortSignal },
        ) => void;
        trigger: (type: "load" | "error") => void;
      }> = [];
      vi.stubGlobal(
        "Image",
        class {
          src = "";
          decoding = "";
          complete = false;
          naturalWidth = 64;
          naturalHeight = 64;
          listeners = new Map<string, Set<() => void>>();
          constructor() {
            images.push(this);
          }
          addEventListener(type: string, cb: () => void, options?: { signal?: AbortSignal }) {
            let set = this.listeners.get(type);
            if (!set) {
              set = new Set();
              this.listeners.set(type, set);
            }
            set.add(cb);
            options?.signal?.addEventListener("abort", () => set.delete(cb));
          }
          trigger(type: "load" | "error") {
            const set = this.listeners.get(type);
            if (set === undefined) return;
            for (const cb of Array.from(set)) cb();
          }
        },
      );

      const makeTierSystems = (
        globalScope: "global" | null = "global",
        options?: {
          readonly includeProjectCos?: boolean;
          readonly rogerProviderThreadId?: string | null;
        },
      ) => {
        const includeProjectCos = options?.includeProjectCos ?? true;
        const rogerPtId =
          options && "rogerProviderThreadId" in options
            ? options.rogerProviderThreadId
            : "provider-thread:provider:antigravity:roger";
        const source: ConstellationSourceState = {
          shell: {
            ...createInitialShellState(),
            synchronized: true,
            projectsById: {
              "proj-hq": makeProject({
                id: "proj-hq",
                title: "hq",
                workspaceRoot: "/home/user/git/hq",
                faviconPath: null,
              }),
              "proj-cv": makeProject({
                id: "proj-cv",
                title: "claude-ville",
                workspaceRoot: "/home/user/git/claude-ville",
                faviconPath: "/home/user/git/claude-ville/icon.png",
              }),
              "proj-hbt": makeProject({
                id: "proj-hbt",
                title: "hobotnica",
                workspaceRoot: "/home/user/git/hobotnica",
                faviconPath: "/home/user/git/hobotnica/icon.png",
              }),
            },
            threadsById: {
              "t-roger": makeThreadShell("t-roger", {
                projectId: "proj-hq",
                title: "ROGER",
                ...(globalScope === null ? {} : { chiefOfStaffScope: globalScope }),
                providerInstanceId: "antigravity",
                modelSelection: {
                  instanceId: "antigravity",
                  model: "gemini-4-neon",
                  options: [{ id: "thought_level", value: "xhigh" }],
                },
                activeProviderThreadId: rogerPtId ?? null,
                status: "running",
                createdAt: T0,
              }),
              "t-cos-cv": makeThreadShell("t-cos-cv", {
                projectId: "proj-cv",
                title: "CoS-CLAUDEVILLE",
                ...(includeProjectCos ? { chiefOfStaffScope: "project" as const } : {}),
                providerInstanceId: "antigravity",
                modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
                activeProviderThreadId: "provider-thread:provider:antigravity:cos-cv",
                status: "running",
                createdAt: "2026-11-27T10:01:00.000Z",
              }),
              "t-worker": makeThreadShell("t-worker", {
                projectId: "proj-hbt",
                title: "Regular Orchestrator",
                providerInstanceId: "antigravity",
                modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
                activeProviderThreadId: "provider-thread:provider:antigravity:worker",
                status: "running",
                createdAt: "2026-11-27T10:02:00.000Z",
              }),
            },
          },
          activeThread: createInitialActiveThreadState(),
          subagentTelemetryByKey: {},
          threadSubagentsByThreadId: {},
          providers: [makeProvider({ instanceId: "antigravity", driver: "antigravity" })],
        };
        return selectConstellationSystems(source);
      };

      useCockpitStore.setState({
        connectionState: "connected",
        mintAssetUrl: vi.fn(async (input) => {
          const cwd = input.resource._tag === "project-favicon" ? input.resource.cwd : "";
          if (cwd === "/home/user/git/hq") {
            throw new Error("no favicon");
          }
          const slug = cwd.split("/").at(-1) ?? "repo";
          return {
            relativeUrl: `/api/assets/tok-${slug}/icon.png`,
            expiresAt: Date.now() + 60 * 60_000,
          };
        }),
      });

      // 1. With ClaudeVille portraits OFF, ZERO status or portrait fetches occur; Tier 1 keeps compass star and Tier 2/3 keep favicons.
      useCockpitStore.getState().setShowClaudeVillePortraits(false);
      const systems = makeTierSystems("global");
      renderField({ systems });
      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(images.filter((img) => img.src.includes("/api/claudeville/portrait"))).toHaveLength(0);
      // Finish loading project favicons.
      act(() => {
        for (const img of images) img.trigger("load");
      });
      expect(container.querySelectorAll('[data-slot="constellation-svg-portrait"]')).toHaveLength(
        0,
      );
      expect(container.querySelectorAll('[data-slot="constellation-svg-logo"]')).toHaveLength(2);
      expect(container.querySelectorAll(".syn-star-svg-emblem")).toHaveLength(1);

      // 2. Enabling ClaudeVille portraits probes status and decodes portraits ONLY for Tier 1 + Tier 2 (NOT Tier 3).
      act(() => {
        useCockpitStore.getState().setShowClaudeVillePortraits(true);
      });
      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledWith("/api/claudeville/status", {
        credentials: "same-origin",
      });
      const portraitImgs = images.filter((img) => img.src.includes("/api/claudeville/portrait"));
      expect(portraitImgs).toHaveLength(2);

      // While still loading, fallback compass star & favicons remain visible (zero blank cores).
      expect(container.querySelectorAll('[data-slot="constellation-svg-portrait"]')).toHaveLength(
        0,
      );
      expect(container.querySelectorAll('[data-slot="constellation-svg-logo"]')).toHaveLength(2);
      expect(container.querySelectorAll(".syn-star-svg-emblem")).toHaveLength(1);

      const parsedUrls = portraitImgs.map((img) => new URL(img.src, "http://127.0.0.1"));
      const rogerUrl = parsedUrls.find((u) => u.searchParams.get("threadId") === "t-roger")!;
      const cosCvUrl = parsedUrls.find((u) => u.searchParams.get("threadId") === "t-cos-cv")!;
      expect(rogerUrl.searchParams.get("chiefOfStaffScope")).toBe("global");
      expect(rogerUrl.searchParams.get("project")).toBe("hq");
      expect(rogerUrl.searchParams.get("size")).toBe("64");
      expect(rogerUrl.searchParams.get("v")).toBe("v21");
      expect(rogerUrl.searchParams.get("nativeSessionId")).toBeNull();
      expect(cosCvUrl.searchParams.get("chiefOfStaffScope")).toBe("project");
      expect(cosCvUrl.searchParams.get("project")).toBe("claude-ville");
      expect(cosCvUrl.searchParams.get("nativeSessionId")).toBeNull();

      // Once decoded, Tier 1 & Tier 2 display circular pixel-art portraits while Tier 3 stays on its repo favicon.
      act(() => {
        for (const img of portraitImgs) img.trigger("load");
      });
      expect(container.querySelectorAll('[data-slot="constellation-svg-portrait"]')).toHaveLength(
        2,
      );
      expect(container.querySelectorAll('[data-slot="constellation-svg-logo"]')).toHaveLength(1);
      expect(container.querySelectorAll(".syn-star-svg-emblem")).toHaveLength(0);

      // 3. Rendered SVG <image> error AFTER successful preload immediately restores its project favicon.
      const cosCvSvgImage = Array.from(
        container.querySelectorAll<SVGImageElement>('[data-slot="constellation-svg-portrait"]'),
      ).find((el) => (el.getAttribute("href") ?? "").includes("threadId=t-cos-cv"))!;
      expect(cosCvSvgImage).toBeDefined();
      act(() => {
        cosCvSvgImage.dispatchEvent(new Event("error"));
      });
      expect(container.querySelectorAll('[data-slot="constellation-svg-portrait"]')).toHaveLength(
        1,
      );
      expect(container.querySelectorAll('[data-slot="constellation-svg-logo"]')).toHaveLength(2);

      // 4. Replacing Tier 1's activeProviderThreadId with unchanged model/mood/scope/project
      // triggers an immediate fresh portrait decode with a distinct opaque r= revision param.
      const firstRogerRev = rogerUrl.searchParams.get("r");
      expect(firstRogerRev).toMatch(/^[0-9a-f]{8}$/u);
      renderField({
        systems: makeTierSystems("global", {
          rogerProviderThreadId: "provider-thread:provider:antigravity:roger-rebound",
        }),
      });
      const reboundImg = images.filter((img) => img.src.includes("threadId=t-roger")).at(-1)!;
      const reboundUrl = new URL(reboundImg.src, "http://127.0.0.1");
      expect(reboundUrl.searchParams.get("r")).toMatch(/^[0-9a-f]{8}$/u);
      expect(reboundUrl.searchParams.get("r")).not.toBe(firstRogerRev);
      expect(reboundImg.src).not.toContain("roger-rebound");
      act(() => {
        reboundImg.trigger("load");
      });

      // 5. Demoting Tier 1 immediately drops its portrait and restores the compass star emblem.
      renderField({ systems: makeTierSystems(null) });
      expect(container.querySelectorAll('[data-slot="constellation-svg-portrait"]')).toHaveLength(
        0,
      );
      expect(container.querySelectorAll(".syn-star-svg-emblem")).toHaveLength(1);
    });

    it("skips status probing on Tier 3-only maps, handles 0x0 images and bounded retries on transient errors, and caps persistent failures", async () => {
      vi.useFakeTimers();
      try {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
          async () =>
            new Response(JSON.stringify({ available: true, assetVersion: "v30" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        );
        const images: Array<{
          src: string;
          complete: boolean;
          naturalWidth: number;
          naturalHeight: number;
          listeners: Map<string, Set<() => void>>;
          addEventListener: (
            type: string,
            cb: () => void,
            options?: { signal?: AbortSignal },
          ) => void;
          trigger: (type: "load" | "error") => void;
        }> = [];
        vi.stubGlobal(
          "Image",
          class {
            src = "";
            decoding = "";
            complete = false;
            naturalWidth = 64;
            naturalHeight = 64;
            listeners = new Map<string, Set<() => void>>();
            constructor() {
              images.push(this);
            }
            addEventListener(type: string, cb: () => void, options?: { signal?: AbortSignal }) {
              let set = this.listeners.get(type);
              if (!set) {
                set = new Set();
                this.listeners.set(type, set);
              }
              set.add(cb);
              options?.signal?.addEventListener("abort", () => set.delete(cb));
            }
            trigger(type: "load" | "error") {
              const set = this.listeners.get(type);
              if (set === undefined) return;
              for (const cb of Array.from(set)) cb();
            }
          },
        );

        const makeSoloSystems = (scope: "global" | "project" | null) => {
          const source: ConstellationSourceState = {
            shell: {
              ...createInitialShellState(),
              synchronized: true,
              projectsById: {
                "proj-hq": makeProject({
                  id: "proj-hq",
                  title: "hq",
                  workspaceRoot: "/home/user/git/hq",
                  faviconPath: null,
                }),
              },
              threadsById: {
                "t-solo": makeThreadShell("t-solo", {
                  projectId: "proj-hq",
                  title: "SOLO",
                  ...(scope === null ? {} : { chiefOfStaffScope: scope }),
                  providerInstanceId: "antigravity",
                  modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
                  activeProviderThreadId: null,
                  status: "running",
                  createdAt: T0,
                }),
              },
            },
            activeThread: createInitialActiveThreadState(),
            subagentTelemetryByKey: {},
            threadSubagentsByThreadId: {},
            providers: [makeProvider({ instanceId: "antigravity", driver: "antigravity" })],
          };
          return selectConstellationSystems(source);
        };

        useCockpitStore.getState().setShowClaudeVillePortraits(true);

        // 1. Cold Tier 3-only mount must NOT probe /api/claudeville/status or decode any portrait.
        renderField({ systems: makeSoloSystems(null) });
        await act(async () => {
          for (let i = 0; i < 6; i += 1) await Promise.resolve();
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(images.filter((img) => img.src.includes("/api/claudeville/portrait"))).toHaveLength(
          0,
        );

        // 2. Promoting the sole star to Global CoS triggers status probe and decodes a portrait.
        renderField({ systems: makeSoloSystems("global") });
        await act(async () => {
          for (let i = 0; i < 6; i += 1) await Promise.resolve();
        });
        expect(fetchSpy).toHaveBeenCalledWith("/api/claudeville/status", {
          credentials: "same-origin",
        });
        const portraitImages = () =>
          images.filter((img) => img.src.includes("/api/claudeville/portrait"));
        expect(portraitImages()).toHaveLength(1);

        // 3. A 0x0 image load routes through error fallback -> healthy re-probe triggers 1 bounded retry -> succeeds!
        const firstAttempt = portraitImages()[0]!;
        firstAttempt.naturalWidth = 0;
        firstAttempt.naturalHeight = 0;
        act(() => {
          firstAttempt.trigger("load");
        });
        expect(container.querySelectorAll('[data-slot="constellation-svg-portrait"]')).toHaveLength(
          0,
        );
        expect(container.querySelectorAll(".syn-star-svg-emblem")).toHaveLength(1);

        await act(async () => {
          vi.advanceTimersByTime(10_000);
          for (let i = 0; i < 8; i += 1) await Promise.resolve();
        });
        expect(portraitImages()).toHaveLength(2);
        act(() => {
          portraitImages()[1]!.trigger("load");
        });
        expect(container.querySelectorAll('[data-slot="constellation-svg-portrait"]')).toHaveLength(
          1,
        );

        // 4. Switch role (new identityKey -> resets retry cap), then fail twice persistently -> stops after 1 bounded retry!
        renderField({ systems: makeSoloSystems("project") });
        await act(async () => {
          for (let i = 0; i < 6; i += 1) await Promise.resolve();
        });
        expect(portraitImages()).toHaveLength(3);
        act(() => {
          portraitImages()[2]!.trigger("error");
        });
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          for (let i = 0; i < 8; i += 1) await Promise.resolve();
        });
        // Bounded retry attempt #2 ran.
        expect(portraitImages()).toHaveLength(4);
        act(() => {
          portraitImages()[3]!.trigger("error");
        });
        // Even after another error cooldown + healthy re-probe, persistent failure must NOT retry again.
        await act(async () => {
          vi.advanceTimersByTime(15_000);
          for (let i = 0; i < 8; i += 1) await Promise.resolve();
        });
        expect(portraitImages()).toHaveLength(4);
        expect(container.querySelectorAll('[data-slot="constellation-svg-portrait"]')).toHaveLength(
          0,
        );

        // 5. Demoting back to Tier 3-only tears down chief portrait subscription cleanly.
        renderField({ systems: makeSoloSystems(null) });
        expect(container.querySelectorAll('[data-slot="constellation-svg-portrait"]')).toHaveLength(
          0,
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
