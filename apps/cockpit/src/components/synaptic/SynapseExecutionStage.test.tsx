import type {
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2ThreadProjection,
  WireSubagentTelemetryEntry,
  WireSubagentWorkingSetEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, useMemo, useState } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  groupFleetAgentsByWave,
  selectThreadFleet,
  type FleetAgentEntry,
} from "../../state/fleetReducer.ts";
import { createInitialActiveThreadState } from "../../state/threadSync.ts";
import {
  T0_MS,
  findButtonByText,
  flushMicrotasks,
  makeActiveRun,
  makeCodexProjection,
  makeFleetTelemetry,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { mockResizeObserver } from "../../testUtils/mockResizeObserver.ts";
import { SynapseExecutionStage } from "./SynapseExecutionStage.tsx";
import { SynapticPlanStrip } from "./SynapticPlanStrip.tsx";
import { SynapticWaveGraph } from "./SynapticWaveGraph.tsx";
import { WorkingSetMatrix } from "./WorkingSetMatrix.tsx";

const THREAD_ID = "thread-synapse";
const WAVE_OLD = "run-1:wave-0";
const WAVE_NEW = "run-1:wave-1";

function edit(path: string, at = T0_MS): WireSubagentWorkingSetEntry {
  return { path, op: "edit", at, source: "push" };
}

function read(path: string, at = T0_MS): WireSubagentWorkingSetEntry {
  return { path, op: "read", at, source: "push" };
}

function seat(
  key: string,
  overrides: Partial<WireSubagentTelemetryEntry> = {},
): WireSubagentTelemetryEntry {
  return makeFleetTelemetry({
    key,
    subagentId: key,
    owningThreadId: THREAD_ID,
    title: `Seat ${key}`,
    waveId: WAVE_NEW,
    startedAtMs: T0_MS + 60_000,
    updatedAtMs: T0_MS + 61_000,
    ...overrides,
  });
}

function makeThreadProjection(
  overrides: Partial<WireOrchestrationV2ThreadProjection> = {},
): WireOrchestrationV2ThreadProjection {
  return makeCodexProjection(
    THREAD_ID,
    { runs: [makeActiveRun(THREAD_ID, "run-1")], ...overrides },
    { title: "Synapse thread" },
  );
}

function seedStore(
  telemetry: ReadonlyArray<WireSubagentTelemetryEntry>,
  projection: WireOrchestrationV2ThreadProjection = makeThreadProjection(),
) {
  useCockpitStore.setState({
    activeThreadId: THREAD_ID,
    activeThread: {
      ...createInitialActiveThreadState(),
      threadId: THREAD_ID,
      projection,
    },
    subagentTelemetryByKey: Object.fromEntries(telemetry.map((entry) => [entry.key, entry])),
    threadSubagentsByThreadId: {
      [THREAD_ID]: { entries: [], nextCursor: null, loading: false, loaded: true },
    },
  });
}

function fleet(): ReadonlyArray<FleetAgentEntry> {
  return selectThreadFleet(useCockpitStore.getState(), THREAD_ID);
}

function planProjection(
  steps: ReadonlyArray<WireOrchestrationV2PlanStep>,
  runId: string | null,
): WireOrchestrationV2ThreadProjection {
  return makeThreadProjection({
    runs: runId === null ? [] : [makeActiveRun(THREAD_ID, runId)],
    plans: [
      {
        id: "plan-1",
        threadId: THREAD_ID,
        runId,
        nodeId: "node-1",
        status: "active",
        kind: "todo_list",
        steps,
      },
    ],
  });
}

function GraphHarness({
  inspectedKey,
  onSelectSeat,
}: {
  readonly inspectedKey: string | null;
  readonly onSelectSeat: (agent: FleetAgentEntry) => void;
}) {
  const agents = useCockpitStore((state) => selectThreadFleet(state, THREAD_ID));
  const waves = useMemo(() => groupFleetAgentsByWave(agents, "all"), [agents]);
  const [waveId, setWaveId] = useState<string | null>(null);
  return (
    <SynapticWaveGraph
      threadId={THREAD_ID}
      waves={waves}
      selectedWaveId={waveId}
      inspectedKey={inspectedKey}
      onSelectWave={setWaveId}
      onSelectSeat={onSelectSeat}
    />
  );
}

function selectWave(select: HTMLSelectElement, value: string) {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("SynapticPlanStrip", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  it("renders nothing without a visible plan", () => {
    seedStore([]);
    act(() => root.render(<SynapticPlanStrip threadId={THREAD_ID} />));
    expect(container.querySelector("[data-synaptic-plan-strip]")).toBeNull();
  });

  it("shows progress, the active step, glowing dots and an expandable checklist", () => {
    seedStore(
      [],
      planProjection(
        [
          { id: "s1", text: "Map the fleet selectors", status: "completed" },
          { id: "s2", text: "Draw the wave graph", status: "running" },
          { id: "s3", text: "Wire the inspector deck", status: "pending" },
        ],
        "run-1",
      ),
    );
    act(() => root.render(<SynapticPlanStrip threadId={THREAD_ID} />));

    const strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    expect(strip.dataset.state).toBe("running");
    expect(strip.querySelector("[data-plan-count]")?.textContent).toBe("1/3 steps");
    expect(strip.querySelector("[data-plan-active]")?.textContent).toBe("Draw the wave graph");
    expect(
      Array.from(strip.querySelectorAll<HTMLElement>("[data-plan-dot]")).map(
        (dot) => dot.dataset.status,
      ),
    ).toEqual(["completed", "running", "pending"]);
    const progress = strip.querySelector('[role="progressbar"]')!;
    expect(progress.getAttribute("aria-valuenow")).toBe("1");
    expect(progress.getAttribute("aria-valuemax")).toBe("3");
    expect(strip.querySelector('[aria-label="Dismiss completed mission plan"]')).toBeNull();

    const toggle = strip.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(strip.querySelector("ol")).toBeNull();
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const steps = Array.from(strip.querySelectorAll<HTMLElement>("li[data-plan-step]"));
    expect(steps.map((step) => [step.dataset.planStep, step.dataset.status])).toEqual([
      ["s1", "completed"],
      ["s2", "running"],
      ["s3", "pending"],
    ]);
    expect(toggle.getAttribute("aria-controls")).toBe(strip.querySelector("ol")!.id);

    act(() => {
      strip.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(strip.querySelector("ol")).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it("caps progress dots at eight and switches to a segmented bar above that", () => {
    const steps = (count: number): ReadonlyArray<WireOrchestrationV2PlanStep> =>
      Array.from({ length: count }, (_, index) => ({
        id: `s${index}`,
        text: `Step ${index}`,
        status: index < 3 ? "completed" : index === 3 ? "running" : "pending",
      }));

    seedStore([], planProjection(steps(8), "run-1"));
    act(() => root.render(<SynapticPlanStrip threadId={THREAD_ID} />));
    let strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    expect(strip.classList.contains("syn-plan")).toBe(true);
    expect(strip.querySelectorAll("[data-plan-dot]")).toHaveLength(8);
    expect(strip.querySelector(".syn-plan-bar")).toBeNull();
    expect(strip.querySelector(".syn-plan-eyebrow")?.textContent).toBe("Mission plan");

    seedStore([], planProjection(steps(9), "run-1"));
    act(() => root.render(<SynapticPlanStrip threadId={THREAD_ID} />));
    strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    expect(strip.querySelectorAll("[data-plan-dot]")).toHaveLength(0);
    const bar = strip.querySelector<HTMLElement>('.syn-plan-bar[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuemax")).toBe("9");
    expect(
      Array.from(bar.querySelectorAll<HTMLElement>("[data-segment]")).map((segment) => [
        segment.dataset.segment,
        segment.style.width,
      ]),
    ).toEqual([
      ["completed", `${(3 / 9) * 100}%`],
      ["running", `${(1 / 9) * 100}%`],
    ]);
    expect(strip.querySelector("[data-plan-count]")?.textContent).toBe("3/9 steps");
  });

  it("dismisses a completed plan from an earlier run", () => {
    seedStore(
      [],
      planProjection(
        [
          { id: "s1", text: "Ship it", status: "completed" },
          { id: "s2", text: "Verify", status: "completed" },
        ],
        null,
      ),
    );
    act(() => root.render(<SynapticPlanStrip threadId={THREAD_ID} />));

    const strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    expect(strip.dataset.state).toBe("completed");
    expect(strip.querySelector("[data-plan-count]")?.textContent).toBe("2/2 steps");
    expect(strip.querySelector("[data-plan-active]")?.textContent).toBe("All steps complete");

    act(() =>
      strip
        .querySelector<HTMLButtonElement>('[aria-label="Dismiss completed mission plan"]')!
        .click(),
    );
    expect(useCockpitStore.getState().dismissedCompletedPlanKeyByThreadId[THREAD_ID]).toBe(
      "plan-1",
    );
    expect(container.querySelector("[data-synaptic-plan-strip]")).toBeNull();
  });
});

describe("SynapticWaveGraph", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  function seedTwoWaves(stopSubagentWave = vi.fn()) {
    seedStore([
      seat("old-1", {
        waveId: WAVE_OLD,
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 1_000,
        providerDriver: "codex",
        phase: "completed",
        completedAtMs: T0_MS + 2_000,
      }),
      seat("live-claude", {
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        effort: "high",
        tokenUsage: { inputTokens: 12_000, outputTokens: 3_400 },
      }),
      seat("done-gemini", {
        providerDriver: "antigravity",
        providerInstanceId: "antigravity",
        startedAtMs: T0_MS + 60_001,
        phase: "completed",
        completedAtMs: T0_MS + 90_000,
      }),
    ]);
    useCockpitStore.setState({ stopSubagentWave });
  }

  it("draws provider-colored Bezier fibers from the orchestrator hub to each seat", () => {
    seedTwoWaves();
    const onSelectSeat = vi.fn();
    act(() => root.render(<GraphHarness inspectedKey="live-claude" onSelectSeat={onSelectSeat} />));

    const graph = container.querySelector<HTMLElement>("[data-synaptic-wave-graph]")!;
    expect(graph.dataset.waveId).toBe(WAVE_NEW);
    expect(graph.querySelector("[data-graph-hub]")?.textContent).toContain("Orchestrator");

    const fibers = Array.from(graph.querySelectorAll<SVGGElement>("svg[data-wave-fibers] g"));
    expect(fibers.map((fiber) => fiber.dataset.fiber)).toEqual(["live-claude", "done-gemini"]);
    for (const fiber of fibers) {
      const paths = fiber.querySelectorAll("path");
      expect(paths).toHaveLength(2);
      expect(paths[1]!.getAttribute("d")).toMatch(/^M 0 [\d.]+ C /u);
    }
    expect(fibers[0]!.style.color).toBe("var(--provider-claude)");
    expect(fibers[1]!.style.color).toBe("var(--provider-gemini)");
    expect(fibers[0]!.dataset.selected).toBe("true");
    expect(fibers[0]!.dataset.state).toBe("live");
    expect(fibers[1]!.dataset.state).toBe("idle");

    const liveCard = graph.querySelector<HTMLElement>('li[data-seat-key="live-claude"]')!;
    expect(liveCard.dataset.selected).toBe("true");
    expect(
      liveCard.querySelector("[data-provider-badge]")?.getAttribute("data-provider-badge"),
    ).toBe("claude");
    expect(liveCard.textContent).toContain("opus-5.5 · high");
    expect(liveCard.querySelector("[data-seat-tokens]")?.textContent).toBe("15.4k tok");
    expect(liveCard.querySelector("[data-seat-status]")?.textContent).toBe("Thinking");
    expect(
      graph.querySelector('li[data-seat-key="done-gemini"] [data-seat-status]')?.textContent,
    ).toBe("Done");

    act(() => graph.querySelector<HTMLButtonElement>('[data-seat-select="done-gemini"]')!.click());
    expect(onSelectSeat).toHaveBeenCalledTimes(1);
    expect(onSelectSeat.mock.calls[0]![0].key).toBe("done-gemini");
  });

  it("switches waves, filters seats and pins seats without a duplicate Compare button", () => {
    seedTwoWaves();
    act(() => root.render(<GraphHarness inspectedKey={null} onSelectSeat={vi.fn()} />));
    const graph = () => container.querySelector<HTMLElement>("[data-synaptic-wave-graph]")!;
    const seatKeys = () =>
      Array.from(graph().querySelectorAll<HTMLElement>("li[data-seat-key]")).map(
        (card) => card.dataset.seatKey,
      );

    act(() => findButtonByText(graph(), "Active")!.click());
    expect(seatKeys()).toEqual(["live-claude"]);
    act(() => findButtonByText(graph(), "All")!.click());
    expect(seatKeys()).toEqual(["live-claude", "done-gemini"]);

    const pin = graph().querySelector<HTMLButtonElement>(
      'li[data-seat-key="live-claude"] button[aria-pressed]',
    )!;
    act(() => pin.click());
    expect(useCockpitStore.getState().pinnedCompareKeysByThreadId[THREAD_ID]).toEqual([
      "live-claude",
    ]);
    expect(pin.getAttribute("aria-pressed")).toBe("true");
    // The stage header owns Compare (Alt+C); the graph toolbar must not duplicate it.
    expect(graph().querySelector("[data-graph-compare]")).toBeNull();
    expect(findButtonByText(graph(), "Compare")).toBeUndefined();

    selectWave(
      graph().querySelector<HTMLSelectElement>('select[aria-label="Select wave"]')!,
      WAVE_OLD,
    );
    expect(graph().dataset.waveId).toBe(WAVE_OLD);
    expect(seatKeys()).toEqual(["old-1"]);
    expect(graph().querySelectorAll("svg[data-wave-fibers] g")).toHaveLength(1);
    expect(graph().querySelector("[data-graph-stop-wave]")).toBeNull();
  });

  it("guards Stop Wave behind a confirmation", async () => {
    const stopSubagentWave = vi.fn().mockResolvedValue({ stopped: ["live-claude"], failed: [] });
    seedTwoWaves(stopSubagentWave);
    act(() => root.render(<GraphHarness inspectedKey={null} onSelectSeat={vi.fn()} />));
    const graph = container.querySelector<HTMLElement>("[data-synaptic-wave-graph]")!;

    const stop = graph.querySelector<HTMLButtonElement>("[data-graph-stop-wave]")!;
    act(() => stop.click());
    expect(stopSubagentWave).not.toHaveBeenCalled();
    act(() => findButtonByText(graph, "Cancel")!.click());
    expect(findButtonByText(graph, "Stop 1 agent")).toBeUndefined();
    expect(document.activeElement).toBe(stop);

    act(() => stop.click());
    await act(async () => findButtonByText(graph, "Stop 1 agent")!.click());
    expect(stopSubagentWave).toHaveBeenCalledWith(THREAD_ID, ["live-claude"]);
  });
});

describe("WorkingSetMatrix", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  it("flags live write collisions, caps files to eight and selects seats from dots and files", () => {
    const extraFiles = Array.from({ length: 9 }, (_, index) => read(`docs/note-${index}.md`));
    seedStore([
      seat("alpha", { workingSet: [edit("src/app.ts", T0_MS + 5), edit("src/alpha.ts")] }),
      seat("beta", {
        providerDriver: "claudeAgent",
        workingSet: [edit("./src/app.ts", T0_MS + 9), read("src/alpha.ts"), ...extraFiles],
      }),
      seat("gamma", {
        phase: "completed",
        completedAtMs: T0_MS + 90_000,
        workingSet: [edit("src/alpha.ts")],
      }),
    ]);
    const agents = fleet();
    const onSelectSeat = vi.fn();
    act(() =>
      root.render(
        <WorkingSetMatrix agents={agents} inspectedKey="alpha" onSelectSeat={onSelectSeat} />,
      ),
    );

    const rows = Array.from(container.querySelectorAll<HTMLElement>("tr[data-matrix-file]"));
    expect(rows).toHaveLength(8);
    expect(rows[0]!.dataset.matrixFile).toBe("src/app.ts");
    expect(rows[0]!.dataset.collision).toBe("true");
    expect(rows[0]!.textContent).toContain("COLLISION");
    // A completed seat's edit never counts as a live collision.
    expect(rows[1]!.dataset.matrixFile).toBe("src/alpha.ts");
    expect(rows[1]!.dataset.collision).toBeUndefined();
    expect(container.querySelector("[data-matrix-more]")?.textContent).toBe("+3 more files");

    const collidingDots = rows[0]!.querySelectorAll<HTMLElement>('[data-collision="true"]');
    expect(Array.from(collidingDots).map((dot) => dot.dataset.matrixDot)).toEqual([
      "alpha:src/app.ts",
      "beta:src/app.ts",
    ]);
    expect(
      container.querySelector<HTMLElement>('[data-matrix-dot="beta:src/alpha.ts"]')?.dataset.op,
    ).toBe("read");

    act(() => rows[0]!.querySelector<HTMLButtonElement>("th button")!.click());
    expect(onSelectSeat.mock.calls.at(-1)![0].key).toBe("beta");

    act(() =>
      container.querySelector<HTMLButtonElement>('[data-matrix-dot="gamma:src/alpha.ts"]')!.click(),
    );
    expect(onSelectSeat.mock.calls.at(-1)![0].key).toBe("gamma");
    expect(
      Array.from(container.querySelectorAll<HTMLElement>("[data-matrix-seat]")).map(
        (head) => head.dataset.matrixSeat,
      ),
    ).toEqual(["alpha", "beta", "gamma"]);
  });

  it("shows a compact empty state before any file is touched", () => {
    seedStore([seat("idle")]);
    act(() =>
      root.render(<WorkingSetMatrix agents={fleet()} inspectedKey={null} onSelectSeat={vi.fn()} />),
    );
    expect(container.querySelector("[data-working-set-empty]")?.textContent).toBe(
      "No file edits recorded in this wave yet",
    );
    expect(container.querySelector("table")).toBeNull();
  });
});

describe("SynapseExecutionStage", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    windowWidth: 1600,
    restoreWindowWidth: true,
  });

  it("mounts the graph and matrix above a live inspector deck driven by seat selection", async () => {
    await import("../LiveChildInspector.tsx");
    seedStore([
      seat("lead", { phase: "completed", completedAtMs: T0_MS + 70_000 }),
      seat("worker", {
        providerDriver: "claudeAgent",
        startedAtMs: T0_MS + 60_001,
        workingSet: [edit("src/stage.tsx")],
      }),
    ]);
    const onClose = vi.fn();
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={onClose} />));

    const stage = container.querySelector<HTMLElement>("[data-synapse-execution-stage]")!;
    expect(stage.querySelector("h2")?.textContent).toBe("Live Execution Stage");
    expect(stage.querySelector("[data-stage-counts]")?.textContent).toContain("1 running");
    const top = stage.querySelector("[data-stage-top-layer]")!;
    expect(top.querySelector("[data-synaptic-wave-graph]")).not.toBeNull();
    expect(top.querySelector("[data-working-set-matrix]")).not.toBeNull();

    const deck = stage.querySelector<HTMLElement>("[data-stage-inspector-deck]")!;
    expect(deck.querySelector('aside[aria-label="Live child inspector"]')).toBeNull();
    const cta = findButtonByText(deck, "Inspect Seat worker")!;
    expect(cta).toBeDefined();

    await act(async () => cta.click());
    await flushMicrotasks();
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("worker");
    expect(deck.querySelector('aside[aria-label="Live child inspector"]')).not.toBeNull();
    expect(stage.querySelector<HTMLElement>('li[data-seat-key="worker"]')?.dataset.selected).toBe(
      "true",
    );

    await act(async () =>
      stage.querySelector<HTMLButtonElement>('[data-seat-select="lead"]')!.click(),
    );
    await flushMicrotasks();
    expect(useCockpitStore.getState().inspectedChild.target).toMatchObject({
      key: "lead",
      owningThreadId: THREAD_ID,
      subagentId: "lead",
      childThreadId: null,
      origin: "app_owned",
    });
    expect(deck.querySelector('aside[aria-label="Live child inspector"]')).not.toBeNull();

    await act(async () =>
      stage.querySelector<HTMLButtonElement>('[data-matrix-dot="worker:src/stage.tsx"]')!.click(),
    );
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("worker");

    act(() => stage.querySelector<HTMLButtonElement>("[data-stage-compare]")!.click());
    expect(useCockpitStore.getState().compareOpen).toBe(true);

    act(() =>
      stage.querySelector<HTMLButtonElement>('[aria-label="Close execution stage"]')!.click(),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  function seedStageWaves() {
    seedStore([
      seat("old-1", {
        waveId: WAVE_OLD,
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 1_000,
        phase: "completed",
        completedAtMs: T0_MS + 2_000,
      }),
      seat("alpha", { workingSet: [edit("src/app.ts")] }),
      seat("beta", {
        providerDriver: "claudeAgent",
        startedAtMs: T0_MS + 60_001,
        workingSet: [edit("src/app.ts")],
      }),
    ]);
  }

  it("keeps the inspected wave selected after the inspector closes", async () => {
    seedStageWaves();
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const stage = container.querySelector<HTMLElement>("[data-synapse-execution-stage]")!;
    const graph = () => stage.querySelector<HTMLElement>("[data-synaptic-wave-graph]")!;
    expect(graph().dataset.waveId).toBe(WAVE_NEW);

    selectWave(
      graph().querySelector<HTMLSelectElement>('select[aria-label="Select wave"]')!,
      WAVE_OLD,
    );
    await act(async () =>
      graph().querySelector<HTMLButtonElement>('[data-seat-select="old-1"]')!.click(),
    );
    await flushMicrotasks();
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("old-1");
    expect(graph().dataset.waveId).toBe(WAVE_OLD);

    await act(async () => useCockpitStore.getState().inspectSubagent(null));
    await flushMicrotasks();
    expect(useCockpitStore.getState().inspectedChild.target).toBeNull();
    expect(graph().dataset.waveId).toBe(WAVE_OLD);
    expect(stage.querySelector("[data-stage-counts]")?.textContent).toContain("1 seats");
  });

  it("auto-compacts the top layer while inspecting unless the operator pins Expand", async () => {
    seedStageWaves();
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const stage = container.querySelector<HTMLElement>("[data-synapse-execution-stage]")!;
    const top = stage.querySelector<HTMLElement>("[data-stage-top-layer]")!;
    const toggle = () => stage.querySelector<HTMLButtonElement>("[data-stage-density-toggle]")!;

    expect(stage.dataset.inspecting).toBeUndefined();
    expect(stage.dataset.topDensity).toBeUndefined();
    expect(top.dataset.compact).toBeUndefined();
    expect(toggle().textContent).toBe("Compact");
    expect(top.querySelector(".syn-stage-top-bar")?.contains(toggle())).toBe(true);

    await act(async () =>
      stage.querySelector<HTMLButtonElement>('[data-seat-select="alpha"]')!.click(),
    );
    await flushMicrotasks();
    expect(stage.dataset.inspecting).toBe("true");
    expect(top.dataset.compact).toBe("true");
    expect(toggle().textContent).toBe("Expand");
    expect(toggle().getAttribute("aria-label")).toBe("Expand wave topology");

    act(() => toggle().click());
    expect(stage.dataset.inspecting).toBe("true");
    expect(stage.dataset.topDensity).toBe("expanded");
    expect(top.dataset.compact).toBeUndefined();
    expect(toggle().textContent).toBe("Compact");

    // The explicit Expand survives switching to another seat.
    await act(async () =>
      stage.querySelector<HTMLButtonElement>('[data-seat-select="beta"]')!.click(),
    );
    await flushMicrotasks();
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("beta");
    expect(top.dataset.compact).toBeUndefined();

    await act(async () => useCockpitStore.getState().inspectSubagent(null));
    await flushMicrotasks();
    expect(stage.dataset.inspecting).toBeUndefined();
    act(() => toggle().click());
    expect(stage.dataset.topDensity).toBe("compact");
    expect(top.dataset.compact).toBe("true");
    expect(toggle().textContent).toBe("Expand");
  });

  it("swaps the side-by-side columns for Wave Graph and Files tabs below 680px", () => {
    const observer = mockResizeObserver();
    let topWidth = 900;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const width = this.hasAttribute("data-stage-top-layer") ? topWidth : 0;
      return { top: 0, bottom: 0, left: 0, right: width, width, height: 0, x: 0, y: 0 } as DOMRect;
    });
    try {
      seedStageWaves();
      act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
      const stage = container.querySelector<HTMLElement>("[data-synapse-execution-stage]")!;
      const grid = () => stage.querySelector<HTMLElement>(".syn-stage-top-grid")!;
      const pane = (id: string) => stage.querySelector<HTMLElement>(`[data-stage-pane="${id}"]`)!;
      const tab = (id: string) =>
        stage.querySelector<HTMLButtonElement>(`[data-stage-tab="${id}"]`);

      expect(grid().dataset.layout).toBe("columns");
      expect(stage.querySelector('[role="tablist"][aria-label="Stage top layer"]')).toBeNull();
      expect(pane("graph").hidden).toBe(false);
      expect(pane("files").hidden).toBe(false);
      expect(pane("files").getAttribute("role")).toBeNull();

      topWidth = 600;
      act(() => observer.resizeCallback?.());
      expect(grid().dataset.layout).toBe("tabs");
      expect(tab("graph")!.getAttribute("aria-selected")).toBe("true");
      expect(tab("files")!.getAttribute("aria-selected")).toBe("false");
      expect(tab("files")!.querySelector("[data-stage-collision-badge]")?.textContent).toBe("1");
      expect(tab("files")!.getAttribute("aria-label")).toBe("Files, 1 collision");
      expect(pane("graph").getAttribute("role")).toBe("tabpanel");
      expect(pane("graph").getAttribute("aria-labelledby")).toBe(tab("graph")!.id);
      expect(tab("files")!.getAttribute("aria-controls")).toBe(pane("files").id);
      expect(pane("graph").hidden).toBe(false);
      expect(pane("files").hidden).toBe(true);
      // Both panes stay mounted so wave-graph state survives tab switches.
      expect(pane("files").querySelector("[data-working-set-matrix]")).not.toBeNull();

      act(() => tab("files")!.click());
      expect(tab("files")!.getAttribute("aria-selected")).toBe("true");
      expect(pane("graph").hidden).toBe(true);
      expect(pane("files").hidden).toBe(false);

      act(() => {
        tab("files")!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
        );
      });
      expect(tab("graph")!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tab("graph"));

      topWidth = 720;
      act(() => observer.resizeCallback?.());
      expect(grid().dataset.layout).toBe("columns");
      expect(tab("graph")).toBeNull();
      expect(pane("files").hidden).toBe(false);
    } finally {
      observer.restore();
    }
  });

  it("renders a quiet empty state when the thread has no subagents", () => {
    seedStore([]);
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const stage = container.querySelector<HTMLElement>("[data-synapse-execution-stage]")!;
    expect(stage.textContent).toContain("No subagents on this thread yet.");
    expect(stage.querySelector("[data-stage-top-layer]")).toBeNull();
    expect(stage.querySelector<HTMLButtonElement>("[data-stage-compare]")!.disabled).toBe(true);
  });
});
