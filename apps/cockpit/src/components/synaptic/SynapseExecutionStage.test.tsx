import type {
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2ThreadProjection,
  WirePublicMessageDispatchCommand,
  WireSubagentTelemetryEntry,
  WireSubagentWorkingSetEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, useMemo, useState } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { runSessionTeardown } from "../../state/store/sessionTeardown.ts";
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
  makeNavThread,
  makeSubagentSummary,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { mockResizeObserver } from "../../testUtils/mockResizeObserver.ts";
import { CockpitRpcError } from "../../wire/rpcClient.ts";
import { buildWaveReport } from "./StageWaveReport.tsx";
import { SynapseExecutionStage } from "./SynapseExecutionStage.tsx";
import { SynapticPlanStrip } from "./SynapticPlanStrip.tsx";
import { SynapticWaveGraph, useBlockerCursor } from "./SynapticWaveGraph.tsx";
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

/** Child shells keyed by thread id; a null run id is a seat whose run has settled. */
function setChildRuns(runs: Readonly<Record<string, string | null>>) {
  useCockpitStore.setState((state) => ({
    shell: {
      ...state.shell,
      threadsById: Object.fromEntries(
        Object.entries(runs).map(([childThreadId, activeRunId]) => [
          childThreadId,
          makeNavThread(childThreadId, "proj-1", { activeRunId }),
        ]),
      ),
    },
  }));
}

function typeSteer(bar: HTMLElement, text: string): HTMLInputElement {
  const input = bar.querySelector<HTMLInputElement>('input[aria-label="Wave steer message"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

function steerCalls(
  dispatchCommand: ReturnType<typeof vi.fn>,
): ReadonlyArray<WirePublicMessageDispatchCommand> {
  return dispatchCommand.mock.calls.map((call) => call[0] as WirePublicMessageDispatchCommand);
}

function selectWave(select: HTMLSelectElement, value: string) {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("forgets the last blocker jump when the session ends", () => {
  useBlockerCursor.setState({ seatId: "thread-synapse/seat-1" });
  useCockpitStore.setState({ activeThreadId: THREAD_ID });
  expect(useBlockerCursor.getState().seatId).toBe("thread-synapse/seat-1");
  runSessionTeardown();
  expect(useBlockerCursor.getState().seatId).toBeNull();
});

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

  it("caps LED cells at twelve and aggregates longer plans into a twelve-cell bar", () => {
    const steps = (count: number): ReadonlyArray<WireOrchestrationV2PlanStep> =>
      Array.from({ length: count }, (_, index) => ({
        id: `s${index}`,
        text: `Step ${index}`,
        status: index < 3 ? "completed" : index === 3 ? "running" : "pending",
      }));

    seedStore([], planProjection(steps(12), "run-1"));
    act(() => root.render(<SynapticPlanStrip threadId={THREAD_ID} />));
    let strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    expect(strip.classList.contains("syn-plan")).toBe(true);
    const cells = strip.querySelectorAll<SVGGElement>("[data-plan-dot]");
    expect(cells).toHaveLength(12);
    // Skewed parallelogram LEDs: each cell is a four-point polygon.
    expect(cells[0]!.querySelector("polygon")?.getAttribute("points")?.split(" ")).toHaveLength(4);
    // Only the running step carries the dual top/bottom reticle ticks.
    expect(cells[3]!.querySelectorAll(".syn-plan-led-tick")).toHaveLength(2);
    expect(cells[0]!.querySelectorAll(".syn-plan-led-tick")).toHaveLength(0);
    expect(strip.querySelector(".syn-plan-bar")).toBeNull();
    expect(strip.querySelector(".syn-plan-eyebrow")?.textContent).toBe("Mission plan");

    act(() => {
      seedStore([], planProjection(steps(13), "run-1"));
      root.render(<SynapticPlanStrip threadId={THREAD_ID} />);
    });
    strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    expect(strip.querySelectorAll("[data-plan-dot]")).toHaveLength(0);
    const bar = strip.querySelector<HTMLElement>('.syn-plan-bar[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuemax")).toBe("13");
    const segments = Array.from(bar.querySelectorAll<SVGElement>("[data-segment]")).map(
      (segment) => segment.dataset.segment,
    );
    expect(segments).toHaveLength(12);
    expect(segments.filter((status) => status === "completed")).toHaveLength(3);
    expect(segments.filter((status) => status === "running")).toHaveLength(1);
    expect(segments.slice(4).every((status) => status === "pending")).toBe(true);
    expect(strip.querySelector("[data-plan-count]")?.textContent).toBe("3/13 steps");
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
    expect(liveCard.querySelector("[data-seat-status]")?.textContent).toBe("THINKING");
    expect(liveCard.dataset.phaseTone).toBe("thinking");
    expect(
      graph.querySelector('li[data-seat-key="done-gemini"] [data-seat-status]')?.textContent,
    ).toBe("DONE");

    act(() => graph.querySelector<HTMLButtonElement>('[data-seat-select="done-gemini"]')!.click());
    expect(onSelectSeat).toHaveBeenCalledTimes(1);
    expect(onSelectSeat.mock.calls[0]![0].key).toBe("done-gemini");
  });

  it("encodes live telemetry on fibers, phase stamps, pips and the wave frame", () => {
    seedStore([
      seat("tooler", {
        phase: "tool_running",
        activeToolName: "grep",
        toolCallCount: 7,
        tokenUsage: { totalTokens: 120_000 },
      }),
      seat("gated", {
        startedAtMs: T0_MS + 60_001,
        phase: "awaiting_approval",
        tokenUsage: { totalTokens: 60_000 },
      }),
      seat("broken", {
        startedAtMs: T0_MS + 60_002,
        phase: "failed",
        completedAtMs: T0_MS + 70_000,
        tokenUsage: { totalTokens: 4_000 },
      }),
    ]);
    act(() => root.render(<GraphHarness inspectedKey={null} onSelectSeat={vi.fn()} />));
    const graph = container.querySelector<HTMLElement>("[data-synaptic-wave-graph]")!;

    expect(graph.querySelector("[data-wave-total-tokens]")?.textContent).toBe("Σ 184k tok");
    const frame = graph.querySelector<HTMLElement>("[data-graph-frame]")!;
    expect(frame.dataset.graphFrame).toBe("live");
    expect(frame.classList.contains("hud-chamfer-sm")).toBe(true);
    expect(frame.classList.contains("hud-rim-dual")).toBe(true);

    const fiber = (key: string) =>
      graph.querySelector<SVGGElement>(`svg[data-wave-fibers] g[data-fiber="${key}"]`)!;
    expect(fiber("tooler").dataset.phase).toBe("tool");
    expect(fiber("tooler").dataset.strokeWidth).toBe("3.2");
    expect(fiber("tooler").querySelectorAll("[data-fiber-packets] polygon")).toHaveLength(3);
    expect(fiber("gated").dataset.phase).toBe("gate");
    expect(fiber("gated").querySelector("[data-fiber-gate]")).not.toBeNull();
    expect(fiber("broken").dataset.phase).toBe("failed");
    expect(fiber("broken").querySelectorAll("[data-fiber-fault] line")).toHaveLength(2);
    // Glyphs are polygons and lines, so each fiber keeps exactly its glow and core paths.
    expect(fiber("tooler").querySelectorAll("path")).toHaveLength(2);

    const card = (key: string) => graph.querySelector<HTMLElement>(`li[data-seat-key="${key}"]`)!;
    expect(card("tooler").querySelector("[data-seat-status]")?.textContent).toBe("TOOL · grep");
    expect(card("tooler").querySelector("[data-phase-pips]")?.getAttribute("data-phase-pips")).toBe(
      "TOOL",
    );
    expect(
      Array.from(card("tooler").querySelectorAll<SVGRectElement>("[data-pip]")).map(
        (pip) => pip.dataset.lit ?? "",
      ),
    ).toEqual(["passed", "passed", "current", "", ""]);
    expect(card("gated").querySelector("[data-seat-status]")?.textContent).toMatch(/^GATE/u);
    expect(card("gated").dataset.phaseTone).toBe("gate");
    // A failed seat is a FAULT; FLATLINE is reserved for the shared silent-seat verdict.
    expect(card("broken").querySelector("[data-seat-status]")?.textContent).toBe("FAULT");
    expect(card("broken").dataset.seatWait).toBeUndefined();
  });

  it("flatlines a seat only past the shared 5-minute silence and spares tool runs, background tasks and thread waits", () => {
    const NOW = T0_MS + 30 * 60_000;
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(NOW);
    const silentFor = (ms: number) => ({ lastTurnActivityAtMs: NOW - ms });
    seedStore([
      seat("quiet", silentFor(290_000)),
      seat("tool", {
        startedAtMs: T0_MS + 60_000,
        phase: "tool_running",
        activeToolName: "command_execution",
        ...silentFor(10 * 60_000),
      }),
      seat("bg", {
        startedAtMs: T0_MS + 60_001,
        childThreadId: "child-bg",
        ...silentFor(10 * 60_000),
      }),
      seat("waiting", {
        startedAtMs: T0_MS + 60_002,
        childThreadId: "child-wait",
        ...silentFor(10 * 60_000),
      }),
      seat("gated", {
        startedAtMs: T0_MS + 60_003,
        phase: "awaiting_approval",
        ...silentFor(10 * 60_000),
      }),
    ]);
    useCockpitStore.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: {
          "child-bg": makeNavThread("child-bg", "proj-1", {
            activeRunId: "run-bg",
            pendingBackgroundTasks: [{ kind: "background_task", taskId: "bg-0" }],
          }),
          "child-wait": makeNavThread("child-wait", "proj-1", {
            activeRunId: "run-wait",
            blockedOnThreadWait: true,
          }),
        },
      },
    }));
    act(() => root.render(<GraphHarness inspectedKey={null} onSelectSeat={vi.fn()} />));
    // App-owned seats with a child thread are keyed by that thread.
    const card = (key: string) =>
      container.querySelector<HTMLElement>(`li[data-seat-key="${key}"]`)!;
    const stamp = (key: string) => card(key).querySelector<HTMLElement>("[data-seat-status]")!;

    // 290s of thinking silence is under the shared 5-minute threshold.
    expect(stamp("quiet").textContent).toBe("THINKING");
    expect(card("quiet").dataset.seatWait).toBeUndefined();
    // Ten silent minutes during a running tool stay calm under the 15-minute tool threshold.
    expect(stamp("tool").textContent).toMatch(/^TOOL/u);
    expect(card("tool").dataset.seatWait).toBeUndefined();
    // Ten silent minutes explained by a background task or a thread wait are not a flatline.
    expect(stamp("child-bg").textContent).toBe("THINKING");
    expect(card("child-bg").dataset.seatWait).toBe("background");
    expect(stamp("child-bg").title).toContain("⧗ WAITING · 1 BG TASK");
    expect(stamp("child-wait").textContent).toBe("THINKING");
    expect(card("child-wait").dataset.seatWait).toBe("thread_wait");
    // A gated seat already sits in the approval queue.
    expect(stamp("gated").textContent).toMatch(/^GATE/u);
    expect(card("gated").dataset.seatWait).toBeUndefined();

    // One clock tick later the quiet seat crosses 300s and flatlines like the triage deck.
    act(() => vi.advanceTimersByTime(15_000));
    expect(stamp("quiet").textContent).toBe("FLATLINE 5m");
    expect(card("quiet").dataset.seatWait).toBe("flatline");
    expect(card("quiet").dataset.phaseTone).toBe("failed");
    expect(card("quiet").querySelector("svg[data-stalled]")?.getAttribute("data-stalled")).toBe(
      "true",
    );
    expect(stamp("tool").textContent).toMatch(/^TOOL/u);
    expect(stamp("child-bg").textContent).toBe("THINKING");
    expect(stamp("child-wait").textContent).toBe("THINKING");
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
    // The stage header owns Compare (Ctrl+3); the graph toolbar must not duplicate it.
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

  it("counts collisions past the file cap and expands to show them", () => {
    const shared = Array.from({ length: 10 }, (_, index) => edit(`src/shared-${index}.ts`));
    seedStore([seat("alpha", { workingSet: shared }), seat("beta", { workingSet: shared })]);
    act(() =>
      root.render(<WorkingSetMatrix agents={fleet()} inspectedKey={null} onSelectSeat={vi.fn()} />),
    );
    const more = container.querySelector<HTMLButtonElement>("[data-matrix-more]")!;
    expect(more.textContent).toBe("+2 more files · 2 collisions");
    act(() => more.click());
    expect(container.querySelectorAll('tr[data-collision="true"]')).toHaveLength(10);
    expect(more.textContent).toBe("Show fewer");
  });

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

    act(() => container.querySelector<HTMLButtonElement>("[data-matrix-more]")!.click());
    expect(container.querySelectorAll("tr[data-matrix-file]")).toHaveLength(11);
    act(() => container.querySelector<HTMLButtonElement>("[data-matrix-more]")!.click());
    expect(container.querySelectorAll("tr[data-matrix-file]")).toHaveLength(8);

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

  it("aggregates every op per seat into churn sparkbars, recency fades and glyphs", () => {
    seedStore([
      seat("alpha", {
        workingSet: [
          edit("src/app.ts", T0_MS + 1_000),
          read("src/app.ts", T0_MS + 2_000),
          edit("src/app.ts", T0_MS + 9_000),
          read("docs/old.md", T0_MS),
        ],
      }),
      seat("beta", {
        startedAtMs: T0_MS + 60_001,
        workingSet: [edit("src/app.ts", T0_MS + 5_000)],
      }),
      seat("gamma", {
        startedAtMs: T0_MS + 60_002,
        phase: "completed",
        completedAtMs: T0_MS + 90_000,
        workingSet: [edit("src/done.ts", T0_MS + 4_500)],
      }),
    ]);
    act(() =>
      root.render(<WorkingSetMatrix agents={fleet()} inspectedKey={null} onSelectSeat={vi.fn()} />),
    );

    const row = (path: string) =>
      container.querySelector<HTMLElement>(`tr[data-matrix-file="${path}"]`)!;
    const sparkbar = row("src/app.ts").querySelector<SVGSVGElement>("[data-churn-sparkbar]")!;
    expect(sparkbar.getAttribute("data-churn-sparkbar")).toBe("4");
    expect(sparkbar.getAttribute("width")).toBe("44");
    expect(sparkbar.getAttribute("height")).toBe("10");
    expect(
      Array.from(sparkbar.querySelectorAll<SVGRectElement>("[data-churn-op]")).map((bar) => [
        bar.dataset.churnSeat,
        bar.dataset.churnOp,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["alpha", "write"],
        ["alpha", "read"],
        ["beta", "write"],
      ]),
    );

    const dot = (id: string) => container.querySelector<HTMLElement>(`[data-matrix-dot="${id}"]`)!;
    expect(dot("alpha:src/app.ts").dataset.glyph).toBe("collision");
    expect(dot("alpha:src/app.ts").getAttribute("aria-label")).toContain("edited src/app.ts");
    expect(dot("alpha:docs/old.md").dataset.glyph).toBe("read");
    expect(dot("alpha:docs/old.md").dataset.op).toBe("read");
    expect(dot("gamma:src/done.ts").dataset.glyph).toBe("earlier-write");
    expect(
      dot("alpha:src/app.ts").querySelector("svg[data-glyph-svg]")?.getAttribute("width"),
    ).toBe("14");
    // Recency fades from 1.0 at the newest touch down to 0.45 at the oldest; no clock involved.
    expect(dot("alpha:src/app.ts").dataset.recency).toBe("1");
    expect(dot("alpha:docs/old.md").dataset.recency).toBe("0.45");
    const mid = Number(dot("beta:src/app.ts").dataset.recency);
    expect(mid).toBeGreaterThan(0.45);
    expect(mid).toBeLessThan(1);
    expect(dot("beta:src/app.ts").style.getPropertyValue("--syn-matrix-recency")).toBe(String(mid));
  });

  it("shows a compact empty state before any file is touched", () => {
    seedStore([seat("idle")]);
    act(() =>
      root.render(<WorkingSetMatrix agents={fleet()} inspectedKey={null} onSelectSeat={vi.fn()} />),
    );
    expect(container.querySelector("[data-working-set-empty]")?.textContent).toBe(
      "No file touches recorded in this wave yet",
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
    expect(deck.querySelector("[data-stage-seat-picker]")).toBeNull();
    const row = deck.querySelector<HTMLButtonElement>('[data-report-seat="worker"]')!;
    expect(row.getAttribute("aria-label")).toContain("Inspect Seat worker");

    await act(async () => row.click());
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
    expect(useCockpitStore.getState().compareSeatKeysByThreadId[THREAD_ID]).toEqual([
      "lead",
      "worker",
    ]);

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
    expect(stage.querySelector("[data-stage-wave-done]")?.textContent).toBe("1 of 1 done");
    expect(stage.querySelector("[data-stage-thread-total]")?.textContent).toBe("3 total in thread");
    expect(
      stage.querySelector("[data-stage-wave-report]")?.getAttribute("data-stage-wave-report"),
    ).toBe(WAVE_OLD);
  });

  it("persists the selected wave per thread and compares exactly that wave's seats", () => {
    seedStore([
      seat("old-1", {
        waveId: WAVE_OLD,
        startedAtMs: T0_MS,
        phase: "completed",
        completedAtMs: T0_MS + 2_000,
      }),
      seat("old-2", {
        waveId: WAVE_OLD,
        startedAtMs: T0_MS + 1,
        phase: "completed",
        completedAtMs: T0_MS + 2_000,
      }),
      seat("alpha"),
      seat("beta", { startedAtMs: T0_MS + 60_001 }),
    ]);
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const stage = () => container.querySelector<HTMLElement>("[data-synapse-execution-stage]")!;
    const graph = () => stage().querySelector<HTMLElement>("[data-synaptic-wave-graph]")!;
    const compare = () => stage().querySelector<HTMLButtonElement>("[data-stage-compare]")!;

    selectWave(
      graph().querySelector<HTMLSelectElement>('select[aria-label="Select wave"]')!,
      WAVE_OLD,
    );
    expect(useCockpitStore.getState().selectedWaveIdByThreadId[THREAD_ID]).toBe(WAVE_OLD);
    expect(compare().getAttribute("aria-label")).toContain("seats (Ctrl+3)");

    // A remount (lens switch) restores the persisted wave rather than the newest one.
    act(() => root.render(<div />));
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    expect(graph().dataset.waveId).toBe(WAVE_OLD);

    act(() => compare().click());
    expect(useCockpitStore.getState().compareOpen).toBe(true);
    expect(useCockpitStore.getState().compareSeatKeysByThreadId[THREAD_ID]).toEqual([
      "old-1",
      "old-2",
    ]);
  });

  it("fans a STEER WAVE message out as steer_active to every live app-owned seat", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue(undefined);
    seedStore([
      seat("alpha", { childThreadId: "child-alpha" }),
      seat("beta", { startedAtMs: T0_MS + 60_001, childThreadId: "child-beta" }),
      seat("native", { startedAtMs: T0_MS + 60_002, origin: "provider_native" }),
      seat("done", {
        startedAtMs: T0_MS + 60_003,
        childThreadId: "child-done",
        phase: "completed",
        completedAtMs: T0_MS + 70_000,
      }),
    ]);
    useCockpitStore.setState({ dispatchCommand });
    setChildRuns({ "child-alpha": "run-alpha", "child-beta": "run-beta" });
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const bar = container.querySelector<HTMLFormElement>("[data-stage-wave-steer]")!;
    expect(bar.dataset.stageWaveSteer).toBe(WAVE_NEW);
    expect(bar.textContent).toContain("STEER WAVE ▸");
    expect(bar.textContent).toContain("1 native skipped");
    const send = bar.querySelector<HTMLButtonElement>("[data-stage-wave-steer-send]")!;
    expect(send.disabled).toBe(true);
    expect(send.textContent).toBe("Steer 2");

    const input = typeSteer(bar, "  Focus on the failing test  ");
    expect(send.disabled).toBe(false);
    await act(async () => send.click());
    await flushMicrotasks();

    expect(
      steerCalls(dispatchCommand).map((command) => [
        command.threadId,
        command.text,
        command.dispatchMode,
      ]),
    ).toEqual([
      [
        "child-alpha",
        "Focus on the failing test",
        { type: "steer_active", targetRunId: "run-alpha" },
      ],
      [
        "child-beta",
        "Focus on the failing test",
        { type: "steer_active", targetRunId: "run-beta" },
      ],
    ]);
    expect(bar.querySelector('[data-steer-outcome="ok"]')?.textContent).toBe("Steered 2 seats");
    expect(input.value).toBe("");
  });

  it("skips a seat that settled between selection and dispatch instead of starting a run", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue(undefined);
    seedStore([
      seat("alpha", { childThreadId: "child-alpha" }),
      seat("beta", { startedAtMs: T0_MS + 60_001, childThreadId: "child-beta" }),
    ]);
    useCockpitStore.setState({ dispatchCommand });
    setChildRuns({ "child-alpha": "run-alpha", "child-beta": "run-beta" });
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const bar = container.querySelector<HTMLFormElement>("[data-stage-wave-steer]")!;
    typeSteer(bar, "Rebase first");
    const send = bar.querySelector<HTMLButtonElement>("[data-stage-wave-steer-send]")!;
    // Both seats were live when the operator picked the wave.
    expect(send.textContent).toBe("Steer 2");

    // Beta's run ends before Send; its telemetry still reads live, so it stays in the fan-out.
    act(() => {
      setChildRuns({ "child-alpha": "run-alpha", "child-beta": null });
    });
    expect(send.textContent).toBe("Steer 2");
    await act(async () => send.click());
    await flushMicrotasks();

    const commands = steerCalls(dispatchCommand);
    expect(commands.map((command) => [command.threadId, command.dispatchMode])).toEqual([
      ["child-alpha", { type: "steer_active", targetRunId: "run-alpha" }],
    ]);
    expect(commands.some((command) => command.dispatchMode.type === "start_immediately")).toBe(
      false,
    );
    const outcome = bar.querySelector<HTMLElement>("[data-steer-outcome]")!;
    expect(outcome.dataset.steerOutcome).toBe("partial");
    expect(outcome.getAttribute("role")).toBe("status");
    expect(outcome.textContent).toBe("Steered 1 of 2 · skipped Seat beta (settled)");
    // Nothing failed, so nothing is left to retry and the draft clears.
    expect(bar.querySelector("[data-stage-wave-steer-retry]")).toBeNull();
    expect(bar.querySelector<HTMLInputElement>("input")!.value).toBe("");
  });

  it("retries only the failed seats and never re-sends to a seat that already took the steer", async () => {
    const attempts = new Map<string, number>();
    const dispatchCommand = vi.fn();
    dispatchCommand.mockImplementation(async (command: WirePublicMessageDispatchCommand) => {
      const attempt = (attempts.get(command.threadId) ?? 0) + 1;
      attempts.set(command.threadId, attempt);
      if (attempt > 1 || command.threadId === "child-alpha") return undefined;
      throw command.threadId === "child-beta"
        ? new CockpitRpcError({ kind: "timeout", message: "socket timed out" })
        : new CockpitRpcError({ kind: "fail", message: "thread busy" });
    });
    seedStore([
      seat("alpha", { childThreadId: "child-alpha" }),
      seat("beta", { startedAtMs: T0_MS + 60_001, childThreadId: "child-beta" }),
      seat("gamma", { startedAtMs: T0_MS + 60_002, childThreadId: "child-gamma" }),
    ]);
    useCockpitStore.setState({ dispatchCommand });
    setChildRuns({ "child-alpha": "run-a", "child-beta": "run-b", "child-gamma": "run-g" });
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const bar = container.querySelector<HTMLFormElement>("[data-stage-wave-steer]")!;
    const input = typeSteer(bar, "Rebase first");
    await act(async () => bar.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    await flushMicrotasks();

    const first = steerCalls(dispatchCommand);
    expect(first.map((command) => command.threadId)).toEqual([
      "child-alpha",
      "child-beta",
      "child-gamma",
    ]);
    const outcome = bar.querySelector<HTMLElement>("[data-steer-outcome]")!;
    expect(outcome.dataset.steerOutcome).toBe("partial");
    expect(outcome.getAttribute("role")).toBe("alert");
    expect(outcome.textContent).toBe(
      "Steered 1 of 3 · failed Seat beta, Seat gamma (socket timed out)",
    );
    // The message is pinned so a retry sends exactly what alpha already received.
    expect(bar.dataset.steerLocked).toBe("true");
    expect(input.readOnly).toBe(true);
    expect(input.value).toBe("Rebase first");
    expect(bar.querySelector("[data-stage-wave-steer-send]")).toBeNull();
    const retry = bar.querySelector<HTMLButtonElement>("[data-stage-wave-steer-retry]")!;
    expect(retry.textContent).toBe("Retry failed (2)");
    expect(retry.getAttribute("aria-label")).toBe("Retry the steer on Seat beta, Seat gamma");

    await act(async () => retry.click());
    await flushMicrotasks();

    const retried = steerCalls(dispatchCommand).slice(3);
    expect(
      retried.map((command) => [command.threadId, command.text, command.dispatchMode]),
    ).toEqual([
      ["child-beta", "Rebase first", { type: "steer_active", targetRunId: "run-b" }],
      ["child-gamma", "Rebase first", { type: "steer_active", targetRunId: "run-g" }],
    ]);
    expect(attempts.get("child-alpha")).toBe(1);
    // Beta's timeout may have landed, so its retry reuses the ids and the server dedupes it.
    expect([retried[0]!.commandId, retried[0]!.messageId]).toEqual([
      first[1]!.commandId,
      first[1]!.messageId,
    ]);
    // Gamma was definitively rejected; that receipt would replay, so it gets a fresh id.
    expect(retried[1]!.commandId).not.toBe(first[2]!.commandId);
    expect(new Set(steerCalls(dispatchCommand).map((command) => command.commandId)).size).toBe(4);

    expect(bar.querySelector('[data-steer-outcome="ok"]')?.textContent).toBe("Steered 3 seats");
    expect(bar.dataset.steerLocked).toBeUndefined();
    expect(input.readOnly).toBe(false);
    expect(input.value).toBe("");
  });

  it("skips a retry whose seat settled, discards a failed steer, and hides the bar on settled waves", async () => {
    const dispatchCommand = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new CockpitRpcError({ kind: "disconnected", message: "offline" }));
    seedStore([
      seat("alpha", { childThreadId: "child-alpha" }),
      seat("beta", { startedAtMs: T0_MS + 60_001, childThreadId: "child-beta" }),
    ]);
    useCockpitStore.setState({ dispatchCommand });
    setChildRuns({ "child-alpha": "run-a", "child-beta": "run-b" });
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const bar = container.querySelector<HTMLFormElement>("[data-stage-wave-steer]")!;
    typeSteer(bar, "Rebase first");
    await act(async () => bar.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    await flushMicrotasks();
    expect(bar.querySelector("[data-steer-outcome]")?.textContent).toBe(
      "Steered 1 of 2 · failed Seat beta (offline)",
    );

    // Beta's run ends before the retry: the retry never reaches a settled seat.
    act(() => {
      setChildRuns({ "child-alpha": "run-a", "child-beta": null });
    });
    await act(async () =>
      bar.querySelector<HTMLButtonElement>("[data-stage-wave-steer-retry]")!.click(),
    );
    await flushMicrotasks();
    expect(dispatchCommand).toHaveBeenCalledTimes(2);
    const outcome = bar.querySelector<HTMLElement>("[data-steer-outcome]")!;
    expect(outcome.textContent).toBe("Steered 1 of 2 · skipped Seat beta (settled)");
    expect(outcome.getAttribute("role")).toBe("status");
    expect(bar.querySelector("[data-stage-wave-steer-retry]")).toBeNull();

    // A failed steer can be discarded instead, which unpins the draft.
    dispatchCommand.mockRejectedValueOnce(new CockpitRpcError({ kind: "fail", message: "nope" }));
    dispatchCommand.mockRejectedValueOnce(new CockpitRpcError({ kind: "fail", message: "nope" }));
    act(() => {
      setChildRuns({ "child-alpha": "run-a", "child-beta": "run-b" });
    });
    typeSteer(bar, "Second try");
    await act(async () => bar.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    await flushMicrotasks();
    expect(bar.querySelector("[data-steer-outcome]")?.getAttribute("data-steer-outcome")).toBe(
      "fail",
    );
    act(() => bar.querySelector<HTMLButtonElement>("[data-stage-wave-steer-discard]")!.click());
    expect(bar.dataset.steerLocked).toBeUndefined();
    expect(bar.querySelector("[data-steer-outcome]")).toBeNull();
    expect(bar.querySelector<HTMLInputElement>("input")!.value).toBe("Second try");

    act(() => root.render(<div />));
    seedStore([
      seat("old-1", { phase: "completed", completedAtMs: T0_MS + 70_000 }),
      seat("old-2", {
        startedAtMs: T0_MS + 60_001,
        phase: "completed",
        completedAtMs: T0_MS + 70_000,
      }),
    ]);
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    expect(container.querySelector("[data-stage-wave-steer]")).toBeNull();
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

  function seedFinishedWave() {
    const done = (key: string, index: number, workingSet: WireSubagentWorkingSetEntry[] = []) =>
      seat(key, {
        startedAtMs: T0_MS + 60_000 + index,
        phase: "completed",
        completedAtMs: T0_MS + 90_000,
        workingSet,
      });
    seedStore([
      seat("old-1", {
        waveId: WAVE_OLD,
        startedAtMs: T0_MS,
        phase: "completed",
        completedAtMs: T0_MS + 1,
      }),
      seat("old-2", {
        waveId: WAVE_OLD,
        startedAtMs: T0_MS + 1,
        phase: "completed",
        completedAtMs: T0_MS + 2,
      }),
      done("layout", 0, [edit("src/Orbit.tsx"), read("src/Index.tsx")]),
      done("routing", 1, [edit("src/route.ts"), edit("src/Orbit.tsx", T0_MS + 5)]),
      done("labels", 2),
      done("access", 3),
    ]);
    const summary = (key: string, resultPreview: string | null) =>
      makeSubagentSummary({
        key,
        subagentId: key,
        threadId: THREAD_ID,
        waveId: WAVE_NEW,
        title: `Seat ${key}`,
        resultPreview,
      });
    useCockpitStore.setState({
      threadSubagentsByThreadId: {
        [THREAD_ID]: {
          entries: [
            summary("layout", "Slots stay stable.\nMore detail"),
            summary("routing", "Owner link missing."),
            summary("labels", "Labels are clear."),
            summary("access", null),
          ],
          nextCursor: null,
          loading: false,
          loaded: true,
        },
      },
    });
  }

  it("turns the idle deck into a finished wave report scoped to exactly that wave", async () => {
    const getTurnItem = vi.fn();
    const onLocateWave = vi.fn();
    seedFinishedWave();
    useCockpitStore.setState({ getTurnItem });
    act(() =>
      root.render(
        <SynapseExecutionStage
          threadId={THREAD_ID}
          onClose={vi.fn()}
          onLocateWave={onLocateWave}
        />,
      ),
    );
    const stage = container.querySelector<HTMLElement>("[data-synapse-execution-stage]")!;
    expect(stage.querySelector("[data-stage-wave-done]")?.textContent).toBe("4 of 4 done");
    expect(stage.querySelector("[data-stage-thread-total]")?.textContent).toBe("6 total in thread");

    const report = stage.querySelector<HTMLElement>(`[data-stage-wave-report="${WAVE_NEW}"]`)!;
    expect(report.dataset.reportState).toBe("finished");
    expect(report.querySelector("[data-report-tally]")?.textContent).toBe("4 of 4 done");
    expect(report.querySelectorAll(".syn-report-bars > i")).toHaveLength(4);
    expect(report.querySelector("[data-report-summary]")?.textContent).toBe(
      "All 4 seats returned · 1 without a report.",
    );
    const rows = Array.from(report.querySelectorAll<HTMLElement>("[data-report-seat]"));
    expect(rows.map((row) => row.dataset.reportSeat)).toEqual([
      "layout",
      "routing",
      "labels",
      "access",
    ]);
    expect(rows[0]!.querySelector("[data-report-outcome]")?.textContent).toBe("Slots stay stable.");
    expect(rows[3]!.querySelector('[data-report-outcome="missing"]')?.textContent).toBe(
      "No report yet",
    );
    // Reads stay out of the changed paths; the scope unions every seat's edits once.
    expect(rows[0]!.querySelector("[data-report-paths]")?.textContent).toBe("src/Orbit.tsx");
    expect(
      Array.from(report.querySelectorAll(".syn-report-scope-list > li")).map(
        (li) => li.textContent,
      ),
    ).toEqual(["src/Orbit.tsx", "src/route.ts"]);
    // The report only reads projected previews; it never fetches raw reports.
    expect(getTurnItem).not.toHaveBeenCalled();

    const compare = stage.querySelector<HTMLButtonElement>("[data-stage-compare]")!;
    expect(compare.textContent).toContain("Compare 4");
    expect(stage.querySelectorAll("[data-stage-compare]")).toHaveLength(1);
    expect(report.querySelector("[data-stage-compare-pinned]")).toBeNull();

    act(() => report.querySelector<HTMLButtonElement>("[data-stage-locate-wave]")!.click());
    expect(onLocateWave).toHaveBeenCalledExactlyOnceWith(THREAD_ID, WAVE_NEW);

    act(() => report.querySelector<HTMLButtonElement>("[data-stage-save-roster]")!.click());
    expect(useCockpitStore.getState().saveRosterTarget).toMatchObject({
      threadId: THREAD_ID,
      waveId: WAVE_NEW,
    });

    // A row click swaps the report for the inspector; closing restores the same wave report.
    await act(async () => rows[1]!.click());
    await flushMicrotasks();
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("routing");
    expect(stage.querySelector("[data-stage-wave-report]")).toBeNull();
    await act(async () => useCockpitStore.getState().inspectSubagent(null));
    await flushMicrotasks();
    expect(
      stage.querySelector("[data-stage-wave-report]")?.getAttribute("data-stage-wave-report"),
    ).toBe(WAVE_NEW);

    act(() => compare.click());
    expect(useCockpitStore.getState().compareSeatKeysByThreadId[THREAD_ID]).toEqual([
      "layout",
      "routing",
      "labels",
      "access",
    ]);
  });

  it("hides Locate wave without a handler", () => {
    seedFinishedWave();
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    expect(container.querySelector("[data-stage-locate-wave]")).toBeNull();
  });

  it("offers Compare pinned with the exact pins beside the wave compare and discloses stale pins", () => {
    seedFinishedWave();
    useCockpitStore.setState({
      pinnedCompareKeysByThreadId: { [THREAD_ID]: ["old-1", "old-2", "gone"] },
    });
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const pinned = container.querySelector<HTMLButtonElement>("[data-stage-compare-pinned]")!;
    expect(pinned.textContent).toContain("Compare pinned 2");
    expect(pinned.querySelector("[data-stale-pins]")?.textContent).toContain("1 stale");
    expect(pinned.getAttribute("aria-label")).toBe("Compare 2 pinned seats, 1 stale pin ignored");
    act(() => pinned.click());
    expect(useCockpitStore.getState().compareSeatKeysByThreadId[THREAD_ID]).toEqual([
      "old-1",
      "old-2",
    ]);

    act(() => container.querySelector<HTMLButtonElement>("[data-stage-compare]")!.click());
    expect(useCockpitStore.getState().compareSeatKeysByThreadId[THREAD_ID]).toEqual([
      "layout",
      "routing",
      "labels",
      "access",
    ]);
  });

  it("keeps stable seat order while marking blockers with activity and the latest event", () => {
    seedStore([
      seat("runner", {
        currentActivityLabel: "Editing src/Orbit.tsx",
        latestSnippet: "Angles fixed.\nChecking a fifth thread.",
        workingSet: [edit("src/Orbit.tsx")],
      }),
      seat("gated", {
        startedAtMs: T0_MS + 60_001,
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "child-gated",
            requestId: "req-1",
            audience: "operator",
            summary: "Run migration",
            awaitingSinceMs: T0_MS + 61_000,
          },
        ],
      }),
      seat("broken", {
        startedAtMs: T0_MS + 60_002,
        phase: "failed",
        completedAtMs: T0_MS + 70_000,
        failureSummary: "Tests exploded",
      }),
    ]);
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const report = container.querySelector<HTMLElement>("[data-stage-wave-report]")!;
    expect(report.dataset.reportState).toBe("live");
    const rows = Array.from(report.querySelectorAll<HTMLElement>("[data-report-seat]"));
    expect(rows.map((row) => [row.dataset.reportSeat, row.dataset.blocking])).toEqual([
      ["runner", undefined],
      ["gated", "true"],
      ["broken", "true"],
    ]);
    expect(rows[0]!.querySelector("[data-report-activity]")?.textContent).toBe(
      "Editing src/Orbit.tsx",
    );
    expect(rows[0]!.querySelector("[data-report-latest]")?.textContent).toBe("Angles fixed.");
    expect(rows[1]!.dataset.exception).toBe("needs-you");
    expect(rows[2]!.dataset.exception).toBe("failed");
    expect(rows[2]!.querySelector("[data-report-outcome]")?.textContent).toBe("Tests exploded");
    expect(report.querySelector("[data-report-summary]")?.textContent).toBe(
      "1 need you · 1 failed · 1 running.",
    );
    // Saving a roster waits for the wave to settle; steer stays available above.
    expect(report.querySelector("[data-stage-save-roster]")).toBeNull();
    expect(container.querySelector("[data-stage-wave-steer]")).not.toBeNull();
  });

  it("re-renders the memoized report in Serbian while mounted and keeps agent text as data", async () => {
    seedStore([
      seat("runner", { currentActivityLabel: "Editing src/Orbit.tsx" }),
      seat("gated", {
        startedAtMs: T0_MS + 60_001,
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "child-gated",
            requestId: "req-1",
            audience: "operator",
            summary: "Run migration",
            awaitingSinceMs: T0_MS + 61_000,
          },
        ],
      }),
      seat("broken", {
        startedAtMs: T0_MS + 60_002,
        phase: "failed",
        completedAtMs: T0_MS + 70_000,
        failureSummary: "Tests exploded",
      }),
    ]);
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const summary = () => container.querySelector("[data-report-summary]")?.textContent;
    const rows = () => Array.from(container.querySelectorAll<HTMLElement>("[data-report-seat]"));
    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(summary()).toBe("1 чека на вас · 1 неуспео · 1 у току.");
      expect(rows().map((row) => [row.dataset.reportSeat, row.dataset.tone])).toEqual([
        ["runner", "working"],
        ["gated", "needs"],
        ["broken", "failed"],
      ]);
      expect(rows()[0]!.querySelector("[data-report-activity]")?.textContent).toBe(
        "Editing src/Orbit.tsx",
      );
      expect(rows()[1]!.querySelector("[data-report-status]")?.textContent).toBe(
        "Потребно одобрење",
      );
      expect(rows()[2]!.querySelector("[data-report-outcome]")?.textContent).toBe("Tests exploded");
      expect(container.querySelector("[data-stage-thread-total]")?.textContent).toBe(
        "укупно у нити: 3",
      );
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
    expect(summary()).toBe("1 need you · 1 failed · 1 running.");
    expect(rows()[1]!.querySelector("[data-report-status]")?.textContent).toBe("Needs approval");
  });

  it("counts verdicts in stable order, renders per-seat marks up to 48, and aggregates larger waves", () => {
    seedStore(
      Array.from({ length: 50 }, (_, index) =>
        seat(`s${index}`, {
          startedAtMs: T0_MS + 60_000 + index,
          phase: "completed",
          completedAtMs: T0_MS + 90_000,
        }),
      ),
    );
    const [wave] = groupFleetAgentsByWave(fleet(), "all");
    const agents = wave!.agents.map((agent, index) =>
      index === 3
        ? {
            ...agent,
            structuredVerdict: {
              verdict: "block" as const,
              summary: "Owner missing",
              blockersCount: 2,
            },
          }
        : agent,
    );
    const report = buildWaveReport({ ...wave!, agents });
    // Exception priority never re-sorts the report list; seat 3 stays at position 3.
    expect(report.seats[3]!.agent.key).toBe(agents[3]!.key);
    expect(report.seats[3]!.outcome).toBe("Owner missing");
    expect(report.seats[3]!.exception).toBe("blocking_verdict");
    expect(report.blockingVerdicts).toBe(1);
    expect(report.missingReports).toBe(49);
    expect(report.summary).toBe(
      "All 50 seats returned · 1 blocking verdict · 49 without a report.",
    );

    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));
    const bars = container.querySelector<HTMLElement>(".syn-report-bars")!;
    expect(bars.dataset.aggregated).toBe("true");
    expect(bars.querySelectorAll("i")).toHaveLength(1);
  });

  it("keeps durable zero-based seatIndex, distinct exception shapes, and direct blocker jumps in a 40-seat wave", async () => {
    const verdicts: Readonly<Record<number, { title: string; summary: string }>> = {
      22: { title: "Portrait cache", summary: "Duplicate aliases win" },
      31: { title: "Importer", summary: "Missing metadata" },
      38: { title: "Release archive", summary: "Checksum mismatch" },
    };
    const telemetry = Array.from({ length: 40 }, (_, index) =>
      seat(`seat-${String(index).padStart(2, "0")}`, {
        seatIndex: index,
        title: verdicts[index]?.title ?? `Reviewer ${index}`,
        startedAtMs: T0_MS + 60_000 + index,
        phase: index === 39 ? "thinking" : "completed",
        completedAtMs: index === 39 ? null : T0_MS + 90_000,
      }),
    );
    const turnItems = Array.from({ length: 40 }, (_, index) => ({
      id: `item-${index}`,
      threadId: THREAD_ID,
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index + 1,
      type: "subagent" as const,
      subagentId: `seat-${String(index).padStart(2, "0")}`,
      childThreadId: null,
      origin: "app_owned" as const,
      driver: "codex" as const,
      providerInstanceId: "codex",
      title: verdicts[index]?.title ?? `Reviewer ${index}`,
      prompt: "Review",
      result: index === 39 ? null : verdicts[index] ? verdicts[index]!.summary : "Clean review.",
      status: index === 39 ? ("running" as const) : ("completed" as const),
      startedAt: "2026-11-27T10:01:00.000Z",
      updatedAt: "2026-11-27T10:01:30.000Z",
      completedAt: index === 39 ? null : "2026-11-27T10:01:30.000Z",
      ...(verdicts[index]
        ? {
            structuredVerdict: {
              verdict: "block" as const,
              summary: verdicts[index]!.summary,
              blockersCount: 1,
            },
          }
        : {}),
    }));
    seedStore(telemetry, makeThreadProjection({ turnItems }));
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));

    const stage = container.querySelector<HTMLElement>("[data-synapse-execution-stage]")!;
    expect(stage.querySelector("[data-stage-blocking-verdicts]")?.textContent).toBe(
      "3 blocking verdicts",
    );

    // Report header draws one mark per seat for all 40 seats: chevrons for blockers, hollow for pending, ticks for completed.
    const marks = Array.from(stage.querySelectorAll<HTMLElement>("[data-report-mark]"));
    expect(marks).toHaveLength(40);
    expect(marks[0]!.dataset.seatIndex).toBe("0");
    expect(marks[0]!.dataset.markShape).toBe("tick");
    expect(marks[22]!.dataset.seatIndex).toBe("22");
    expect(marks[22]!.dataset.markShape).toBe("chevron");
    expect(marks[31]!.dataset.markShape).toBe("chevron");
    expect(marks[38]!.dataset.markShape).toBe("chevron");
    expect(marks[39]!.dataset.markShape).toBe("hollow");

    // Capped graph (12) and capped report (16) include blockers 22, 31, 38 via exception priority without re-sorting.
    const graphSeats = () =>
      Array.from(stage.querySelectorAll<HTMLElement>("li[data-seat-key]")).map(
        (li) => li.dataset.seatIndex,
      );
    expect(graphSeats()).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "22", "31", "38", "39"]);
    expect(stage.querySelector('li[data-seat-index="0"] [data-seat-badge]')?.textContent).toBe(
      "00",
    );
    expect(stage.querySelector('li[data-seat-index="22"] [data-seat-status]')?.textContent).toBe(
      "BLOCKING",
    );
    expect(
      stage.querySelector('li[data-seat-index="22"] [data-exception-shape="chevron"]'),
    ).not.toBeNull();
    expect(stage.querySelector('g[data-seat-index="22"] [data-fiber-blocker]')).not.toBeNull();

    const reportRows = Array.from(stage.querySelectorAll<HTMLElement>("[data-report-seat]"));
    expect(reportRows.map((row) => row.dataset.seatIndex)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "10",
      "11",
      "12",
      "22",
      "31",
      "38",
    ]);
    expect(reportRows[0]!.querySelector("[data-seat-badge]")?.textContent).toBe("00");
    expect(reportRows[13]!.querySelector("[data-seat-badge]")?.textContent).toBe("22");
    expect(reportRows[13]!.dataset.exception).toBe("blocking-verdict");
    expect(reportRows[13]!.querySelector("[data-report-verdict]")?.textContent).toContain(
      "Blocking verdict",
    );

    // First/Next blocker steps directly through 22 -> 31 -> 38 -> 22 even while inspecting.
    const reportBlockerBtn = stage.querySelector<HTMLButtonElement>("[data-report-next-blocker]")!;
    expect(reportBlockerBtn.textContent).toContain("First blocker");
    await act(async () => reportBlockerBtn.click());
    await flushMicrotasks();
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("seat-22");

    const graphBlockerBtn = () =>
      stage.querySelector<HTMLButtonElement>("[data-graph-next-blocker]")!;
    expect(graphBlockerBtn().textContent).toContain("Next blocker");
    await act(async () => graphBlockerBtn().click());
    await flushMicrotasks();
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("seat-31");

    await act(async () => graphBlockerBtn().click());
    await flushMicrotasks();
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("seat-38");

    // Back on the report, both buttons continue from the last jump: 38 wraps to 22.
    await act(async () => useCockpitStore.getState().inspectSubagent(null));
    const labels = ["[data-report-next-blocker]", "[data-graph-next-blocker]"].map((selector) =>
      stage.querySelector(selector)!.getAttribute("aria-label"),
    );
    expect(labels[0]).toBe(labels[1]);
    expect(labels[0]).toContain("Seat 22");
    await act(async () =>
      stage.querySelector<HTMLButtonElement>("[data-report-next-blocker]")!.click(),
    );
    await flushMicrotasks();
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("seat-22");

    // Serbian Cyrillic translates blocker labels while preserving dynamic reviewer titles verbatim.
    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(graphBlockerBtn().textContent).toContain("Следећи блокатор");
      expect(stage.querySelector('li[data-seat-index="22"] .syn-seat-title')?.textContent).toBe(
        "Portrait cache",
      );
      expect(stage.querySelector('li[data-seat-index="22"] [data-seat-status]')?.textContent).toBe(
        "БЛОКИРА",
      );
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
  });

  it("reveals an omitted blocker below the 12-seat graph cap when stepping Next blocker and never renumbers on late verdicts", async () => {
    // 14 failed seats (0..13) fill the 12-seat graph cap; blocking verdicts sit at 22, 31, 38.
    const telemetry = Array.from({ length: 40 }, (_, index) =>
      seat(`seat-${String(index).padStart(2, "0")}`, {
        seatIndex: index,
        title: `Seat ${index}`,
        startedAtMs: T0_MS + 60_000 + index,
        phase: index < 14 ? "failed" : "completed",
        completedAtMs: T0_MS + 90_000,
      }),
    );
    const turnItems = [22, 31, 38].map((index, position) => ({
      id: `item-${index}`,
      threadId: THREAD_ID,
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: position + 1,
      type: "subagent" as const,
      subagentId: `seat-${String(index).padStart(2, "0")}`,
      childThreadId: null,
      origin: "app_owned" as const,
      driver: "codex" as const,
      providerInstanceId: "codex",
      title: `Seat ${index}`,
      prompt: "Review",
      result: `Finding on ${index}`,
      status: "completed" as const,
      startedAt: "2026-11-27T10:01:00.000Z",
      updatedAt: "2026-11-27T10:01:30.000Z",
      completedAt: "2026-11-27T10:01:30.000Z",
      structuredVerdict: {
        verdict: "block" as const,
        summary: `Blocker ${index}`,
        blockersCount: 1,
      },
    }));
    seedStore(telemetry, makeThreadProjection({ turnItems }));
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));

    const stage = container.querySelector<HTMLElement>("[data-synapse-execution-stage]")!;
    // Initially seat 22 is omitted under the 12-seat cap because 0..13 failed first.
    expect(stage.querySelector('li[data-seat-index="22"]')).toBeNull();

    // Jump straight from seat 13 to seat 22 via Next blocker: seat 22 is revealed in place without renumbering.
    act(() =>
      useCockpitStore.getState().inspectSubagent({
        key: "seat-13",
        owningThreadId: THREAD_ID,
        subagentId: "seat-13",
        childThreadId: null,
        origin: "app_owned",
      }),
    );
    const nextBtn = () => stage.querySelector<HTMLButtonElement>("[data-graph-next-blocker]")!;
    expect(nextBtn().getAttribute("aria-label")).toContain("Seat 22");
    await act(async () => nextBtn().click());
    await flushMicrotasks();
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("seat-22");
    expect(stage.querySelector('li[data-seat-index="22"]')).not.toBeNull();
    expect(stage.querySelector('li[data-seat-index="0"] [data-seat-badge]')?.textContent).toBe(
      "00",
    );
    expect(stage.querySelector('li[data-seat-index="22"] [data-seat-badge]')?.textContent).toBe(
      "22",
    );
  });

  it("folds repetitive healthy running activity in Focus while keeping exceptions, outcomes, and changed files accessible", () => {
    seedStore([
      seat("healthy-1", {
        seatIndex: 0,
        title: "Healthy worker A",
        currentActivityLabel: "Running grep",
        workingSet: [edit("src/alpha.ts")],
      }),
      seat("healthy-2", {
        seatIndex: 1,
        title: "Healthy worker B",
        startedAtMs: T0_MS + 60_001,
        currentActivityLabel: "Reading docs",
      }),
      seat("done-outcome", {
        seatIndex: 2,
        title: "Finished reviewer",
        startedAtMs: T0_MS + 60_002,
        phase: "completed",
        completedAtMs: T0_MS + 70_000,
      }),
      seat("broken", {
        seatIndex: 3,
        title: "Broken check",
        startedAtMs: T0_MS + 60_003,
        phase: "failed",
        completedAtMs: T0_MS + 70_000,
        failureSummary: "Lint failed",
      }),
    ]);
    useCockpitStore.setState((state) => ({
      workspace: { ...state.workspace, focus: true },
      threadSubagentsByThreadId: {
        [THREAD_ID]: {
          entries: [
            makeSubagentSummary({
              key: "done-outcome",
              subagentId: "done-outcome",
              threadId: THREAD_ID,
              waveId: WAVE_NEW,
              title: "Finished reviewer",
              resultPreview: "All routes verified.",
            }),
          ],
          nextCursor: null,
          loading: false,
          loaded: true,
        },
      },
    }));
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));

    const stage = container.querySelector<HTMLElement>("[data-synapse-execution-stage]")!;
    expect(stage.dataset.focusMode).toBe("true");
    expect(stage.querySelector<HTMLElement>("[data-stage-top-layer]")?.dataset.compact).toBe(
      "true",
    );

    const report = stage.querySelector<HTMLElement>("[data-stage-wave-report]")!;
    const visibleKeys = () =>
      Array.from(report.querySelectorAll<HTMLElement>("[data-report-seat]")).map(
        (row) => row.dataset.reportSeat,
      );
    // Healthy running seats are folded out of the report; outcomes, changed files, and exceptions stay visible.
    expect(visibleKeys()).toEqual(["done-outcome", "broken"]);
    expect(report.querySelector("[data-report-scope]")?.textContent).toContain("src/alpha.ts");

    const foldToggle = report.querySelector<HTMLButtonElement>("[data-report-folded-healthy]")!;
    expect(foldToggle.dataset.reportFoldedHealthy).toBe("2");
    expect(foldToggle.getAttribute("aria-expanded")).toBe("false");
    expect(foldToggle.textContent).toContain("2 healthy seats folded");

    act(() => foldToggle.click());
    expect(foldToggle.getAttribute("aria-expanded")).toBe("true");
    // Unfolding restores them in their original stable wave order.
    expect(visibleKeys()).toEqual(["healthy-1", "healthy-2", "done-outcome", "broken"]);
  });

  it("keeps unnumbered older seats free of fabricated indices and avoids identity collisions on follow-up seats", () => {
    seedStore([
      seat("follow-1", {
        subagentId: "task-1",
        childThreadId: "child-shared",
        title: "First pass",
        startedAtMs: T0_MS + 60_000,
        phase: "completed",
        completedAtMs: T0_MS + 70_000,
      }),
      seat("follow-2", {
        subagentId: "task-2",
        childThreadId: "child-shared",
        title: "Follow-up pass",
        startedAtMs: T0_MS + 60_001,
        phase: "thinking",
      }),
    ]);
    act(() => root.render(<SynapseExecutionStage threadId={THREAD_ID} onClose={vi.fn()} />));

    const stage = container.querySelector<HTMLElement>("[data-synapse-execution-stage]")!;
    const reportRows = Array.from(stage.querySelectorAll<HTMLElement>("[data-report-seat]"));
    expect(reportRows).toHaveLength(2);
    expect(reportRows[0]!.dataset.seatIndex).toBeUndefined();
    expect(reportRows[1]!.dataset.seatIndex).toBeUndefined();
    expect(reportRows[0]!.querySelector('[data-seat-badge="unnumbered"]')).not.toBeNull();
    expect(reportRows[0]!.dataset.seatIdentity).not.toBe(reportRows[1]!.dataset.seatIdentity);

    // Inspecting task-1 selects only task-1 even though task-2 shares childThreadId.
    act(() =>
      useCockpitStore.getState().inspectSubagent({
        key: "child-shared",
        owningThreadId: THREAD_ID,
        subagentId: "task-1",
        childThreadId: "child-shared",
        origin: "app_owned",
      }),
    );
    const cards = Array.from(stage.querySelectorAll<HTMLElement>("li[data-seat-key]"));
    expect(cards.map((card) => card.dataset.selected)).toEqual(["true", undefined]);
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
