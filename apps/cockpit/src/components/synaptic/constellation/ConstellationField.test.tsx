import { Activity, act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../../../state/cockpitStore.ts";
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

function makeSystems(withActiveOrbit = true) {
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
      threadsById: { t1, t2 },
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

    // 1. Solo idle orchestrators -> 0 moving satellites -> 0 RAF frames scheduled.
    renderField({ systems: makeSystems(false) });
    expect(raf).not.toHaveBeenCalled();

    // 2. Active orbiting satellite -> schedules exactly 1 RAF frame.
    const activeSystems = makeSystems(true);
    const props = renderField({ systems: activeSystems });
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

    // 6. Switching HUD intensity to stealth cancels RAF and falls back to SVG.
    act(() => {
      useCockpitStore.setState({ hudIntensity: "stealth" });
    });
    expect(queue.size).toBe(0);
    expect(
      container.querySelector<HTMLElement>('[data-slot="constellation-field"]')?.dataset.renderTier,
    ).toBe("svg");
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
});
