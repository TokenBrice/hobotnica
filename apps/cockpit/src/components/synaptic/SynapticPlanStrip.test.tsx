import type {
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2ThreadProjection,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../../state/threadSync.ts";
import {
  makeActiveRun,
  makeCodexProjection,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { SynapticPlanStrip } from "./SynapticPlanStrip.tsx";

const THREAD_A = "thread-plan-a";
const THREAD_B = "thread-plan-b";

function makePlanProjection(
  threadId: string,
  steps: ReadonlyArray<WireOrchestrationV2PlanStep>,
  options: {
    readonly runId?: string | null;
    readonly planId?: string;
    readonly explanation?: string;
  } = {},
): WireOrchestrationV2ThreadProjection {
  const runId = options.runId === undefined ? "run-1" : options.runId;
  return makeCodexProjection(
    threadId,
    {
      runs: runId === null ? [] : [makeActiveRun(threadId, runId)],
      plans: [
        {
          id: options.planId ?? `plan-${threadId}`,
          threadId,
          runId,
          nodeId: "node-1",
          status: "active",
          kind: "todo_list",
          steps,
          ...(options.explanation !== undefined ? { explanation: options.explanation } : {}),
        },
      ],
    },
    { title: `Thread ${threadId}` },
  );
}

function seedSingleThread(projection: WireOrchestrationV2ThreadProjection) {
  useCockpitStore.setState({
    activeThreadId: projection.thread.id,
    activeThread: {
      ...createInitialActiveThreadState(),
      threadId: projection.thread.id,
      projection,
    },
    rootThreadsById: {},
  });
}

function seedTwoPanes(
  primary: WireOrchestrationV2ThreadProjection,
  secondary: WireOrchestrationV2ThreadProjection,
) {
  useCockpitStore.setState({
    activeThreadId: primary.thread.id,
    activeThread: {
      ...createInitialActiveThreadState(),
      threadId: primary.thread.id,
      projection: primary,
    },
    rootThreadsById: {
      [secondary.thread.id]: {
        ...createInitialActiveThreadState(),
        threadId: secondary.thread.id,
        projection: secondary,
      },
    },
  });
}

describe("SynapticPlanStrip", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  it("makes the entire compact bar one native toggle button and keeps dismiss independent", () => {
    seedSingleThread(
      makePlanProjection(
        THREAD_A,
        [
          { id: "s1", text: "Audit shaders", status: "completed" },
          { id: "s2", text: "Ship mission log", status: "completed" },
        ],
        { runId: null },
      ),
    );
    act(() => root.render(<SynapticPlanStrip threadId={THREAD_A} />));

    const strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    const toggles = strip.querySelectorAll<HTMLButtonElement>("button[aria-expanded]");
    expect(toggles).toHaveLength(1);
    const toggle = toggles[0]!;
    const dismiss = strip.querySelector<HTMLButtonElement>("button[data-plan-dismiss]")!;
    expect(dismiss).not.toBeNull();
    expect(toggle.contains(dismiss)).toBe(false);

    // Clicking any compact bar readout expands through the single native toggle.
    act(() => {
      strip.querySelector<HTMLElement>("[data-plan-active]")!.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(strip.dataset.expanded).toBe("true");
    expect(useCockpitStore.getState().runControlBarExpandedByThreadId[THREAD_A]).toBe(true);

    // Clicking the progress count collapses again.
    act(() => {
      strip.querySelector<HTMLElement>("[data-plan-count]")!.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(strip.dataset.expanded).toBe("false");
    expect(useCockpitStore.getState().runControlBarExpandedByThreadId[THREAD_A]).toBe(false);

    // Dismissing while collapsed never toggles expansion.
    act(() => dismiss.click());
    expect(useCockpitStore.getState().dismissedCompletedPlanKeyByThreadId[THREAD_A]).toBe(
      `plan-${THREAD_A}`,
    );
    expect(useCockpitStore.getState().runControlBarExpandedByThreadId[THREAD_A]).toBe(false);
    expect(container.querySelector("[data-synaptic-plan-strip]")).toBeNull();
  });

  it("renders numbered steps, matching progress trace seams, current objective, and real timing only", () => {
    const steps: ReadonlyArray<WireOrchestrationV2PlanStep> = [
      {
        id: "s1",
        text: "Audit existing Nightrunner surfaces",
        status: "completed",
        durationMs: 14_000,
      },
      { id: "s2", text: "Refine topbar posture", status: "completed", durationMs: 8_000 },
      { id: "s3", text: "Tune composer chrome", status: "completed" },
      { id: "s4", text: "Stabilize wave rail", status: "completed" },
      { id: "s5", text: "Verify orbit focus", status: "completed", durationMs: 65_000 },
      { id: "s6", text: "Validate Wave 3 with review gate", status: "running" },
      { id: "s7", text: "Run cockpit typecheck and tests", status: "pending" },
      { id: "s8", text: "Commit isolated slice", status: "pending" },
    ];
    seedSingleThread(
      makePlanProjection(THREAD_A, steps, {
        runId: "run-1",
        explanation: "Nightrunner mission log verification",
      }),
    );
    useCockpitStore.getState().setRunControlBarExpanded(THREAD_A, true);
    act(() => root.render(<SynapticPlanStrip threadId={THREAD_A} />));

    const strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    expect(strip.querySelector("[data-plan-dismiss]")).toBeNull();
    expect(strip.querySelector("[data-plan-status-stamp]")?.textContent).toBe("Active");
    expect(strip.querySelector("[data-plan-summary]")?.textContent).toContain("5 done");
    expect(strip.querySelector("[data-plan-summary]")?.textContent).toContain("1 active");
    expect(strip.querySelector("[data-plan-summary]")?.textContent).toContain("2 queued");
    expect(strip.querySelector("[data-plan-explanation]")?.textContent).toBe(
      "Nightrunner mission log verification",
    );

    const objective = strip.querySelector<HTMLElement>("[data-plan-objective]")!;
    expect(objective.dataset.tone).toBe("running");
    expect(objective.textContent).toContain("Current objective");
    expect(objective.textContent).toContain("Step 06/08");
    expect(objective.textContent).toContain("Validate Wave 3 with review gate");

    const rows = Array.from(strip.querySelectorAll<HTMLElement>("li[data-plan-step]"));
    expect(rows).toHaveLength(8);
    expect(rows.map((row) => row.querySelector("[data-plan-step-index]")?.textContent)).toEqual([
      "01",
      "02",
      "03",
      "04",
      "05",
      "06",
      "07",
      "08",
    ]);

    // First and last rows cap the trace cleanly; every adjacent pair matches at the seam.
    expect(rows[0]!.dataset.traceIn).toBeUndefined();
    expect(rows[7]!.dataset.traceOut).toBeUndefined();
    for (let i = 0; i < rows.length - 1; i += 1) {
      expect(rows[i]!.dataset.traceOut).toBe(rows[i + 1]!.dataset.traceIn);
    }
    expect(rows[4]!.dataset.traceOut).toBe("running");
    expect(rows[5]!.dataset.traceIn).toBe("running");
    expect(rows[5]!.dataset.traceOut).toBe("pending");
    expect(rows[5]!.querySelector('[data-plan-step-badge="running"]')?.textContent).toBe("Active");

    // Real durations display when supplied; unmeasured steps show no fake timing.
    expect(rows[0]!.querySelector(".syn-plan-step-time")?.textContent).toBe("14s");
    expect(rows[2]!.querySelector(".syn-plan-step-time")).toBeNull();
    expect(rows[4]!.querySelector(".syn-plan-step-time")?.textContent).toBe("1m");
  });

  it("distinguishes failed, skipped, paused, and completed states without decorative filler", () => {
    seedSingleThread(
      makePlanProjection(
        THREAD_A,
        [
          { id: "s1", text: "Prepare snapshot", status: "completed" },
          { id: "s2", text: "Skip legacy migration", status: "skipped" },
          { id: "s3", text: "Run contract check", status: "failed", durationMs: 4_000 },
          { id: "s4", text: "Publish bundle", status: "pending" },
        ],
        { runId: null },
      ),
    );
    useCockpitStore.getState().setRunControlBarExpanded(THREAD_A, true);
    act(() => root.render(<SynapticPlanStrip threadId={THREAD_A} />));

    let strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    expect(strip.querySelector("[data-plan-explanation]")).toBeNull();
    expect(strip.querySelector("[data-plan-status-stamp]")?.textContent).toBe("Failed");
    expect(strip.querySelector("[data-plan-objective]")?.getAttribute("data-tone")).toBe("failed");
    expect(strip.querySelector("[data-plan-objective]")?.textContent).toContain("Step 03/04");
    expect(
      strip.querySelector('[data-plan-step="s2"] [data-plan-step-badge="skipped"]')?.textContent,
    ).toBe("Skipped");
    expect(strip.querySelector('[data-plan-step="s2"]')?.getAttribute("data-trace-in")).toBe(
      "skipped",
    );
    expect(
      strip.querySelector('[data-plan-step="s3"] [data-plan-step-badge="failed"]')?.textContent,
    ).toBe("Failed");
    expect(strip.querySelector('[data-plan-step="s3"] .syn-plan-step-time')?.textContent).toBe(
      "4s",
    );

    // Paused plan (no active run, pending step next) highlights the next step in amber paused tone.
    act(() => {
      seedSingleThread(
        makePlanProjection(
          THREAD_A,
          [
            { id: "s1", text: "Stage changes", status: "completed" },
            { id: "s2", text: "Await operator review", status: "pending" },
          ],
          { runId: null },
        ),
      );
    });
    strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    expect(strip.dataset.state).toBe("paused");
    expect(strip.querySelector("[data-plan-status-stamp]")?.textContent).toBe("Paused");
    expect(strip.querySelector("[data-plan-objective]")?.getAttribute("data-tone")).toBe("paused");
    expect(strip.querySelector("[data-plan-objective]")?.textContent).toContain(
      "Paused before step",
    );

    // Completed plan omits the redundant objective callout.
    act(() => {
      seedSingleThread(
        makePlanProjection(
          THREAD_A,
          [
            { id: "s1", text: "Build", status: "completed" },
            { id: "s2", text: "Verify", status: "completed" },
          ],
          { runId: null },
        ),
      );
    });
    strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    expect(strip.querySelector("[data-plan-status-stamp]")?.textContent).toBe("Complete");
    expect(strip.querySelector("[data-plan-objective]")).toBeNull();
  });

  it("keeps long plans keyboard-scrollable while aggregating the compact LED strip", () => {
    const longSteps: ReadonlyArray<WireOrchestrationV2PlanStep> = Array.from(
      { length: 16 },
      (_, index) => ({
        id: `step-${index + 1}`,
        text: `Mission step ${index + 1}`,
        status: index < 6 ? "completed" : index === 6 ? "running" : "pending",
      }),
    );
    seedSingleThread(makePlanProjection(THREAD_A, longSteps, { runId: "run-1" }));
    useCockpitStore.getState().setRunControlBarExpanded(THREAD_A, true);
    act(() => root.render(<SynapticPlanStrip threadId={THREAD_A} />));

    const strip = container.querySelector<HTMLElement>("[data-synaptic-plan-strip]")!;
    expect(strip.querySelectorAll(".syn-plan-bar [data-segment]")).toHaveLength(12);
    const list = strip.querySelector<HTMLOListElement>("ol.syn-plan-list")!;
    expect(list.tabIndex).toBe(0);
    expect(list.querySelectorAll("li[data-plan-step]")).toHaveLength(16);
    expect(strip.querySelector("[data-plan-objective]")?.textContent).toContain("Step 07/16");
  });

  it("isolates toggle, Escape collapse, focus restoration, and dismiss per pane", () => {
    seedTwoPanes(
      makePlanProjection(
        THREAD_A,
        [
          { id: "a1", text: "Pane A step 1", status: "completed" },
          { id: "a2", text: "Pane A step 2", status: "completed" },
        ],
        { runId: null, planId: "plan-a" },
      ),
      makePlanProjection(
        THREAD_B,
        [
          { id: "b1", text: "Pane B step 1", status: "completed" },
          { id: "b2", text: "Pane B step 2", status: "running" },
        ],
        { runId: "run-b", planId: "plan-b" },
      ),
    );
    act(() =>
      root.render(
        <div>
          <div data-pane="a">
            <SynapticPlanStrip threadId={THREAD_A} />
          </div>
          <div data-pane="b">
            <SynapticPlanStrip threadId={THREAD_B} />
          </div>
        </div>,
      ),
    );

    const paneA = container.querySelector<HTMLElement>(
      '[data-pane="a"] [data-synaptic-plan-strip]',
    )!;
    const paneB = container.querySelector<HTMLElement>(
      '[data-pane="b"] [data-synaptic-plan-strip]',
    )!;
    const toggleA = paneA.querySelector<HTMLButtonElement>("button[data-plan-toggle]")!;
    const toggleB = paneB.querySelector<HTMLButtonElement>("button[data-plan-toggle]")!;

    // Expand both panes independently and confirm distinct aria-controls IDs.
    act(() => toggleA.click());
    expect(toggleA.getAttribute("aria-expanded")).toBe("true");
    expect(toggleB.getAttribute("aria-expanded")).toBe("false");

    act(() => toggleB.click());
    expect(toggleB.getAttribute("aria-expanded")).toBe("true");
    const listA = paneA.querySelector<HTMLOListElement>("ol")!;
    const listB = paneB.querySelector<HTMLOListElement>("ol")!;
    expect(toggleA.getAttribute("aria-controls")).toBe(listA.id);
    expect(toggleB.getAttribute("aria-controls")).toBe(listB.id);
    expect(listA.id).not.toBe(listB.id);

    // Modified Escape does not collapse pane A.
    listA.focus();
    act(() => {
      listA.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(toggleA.getAttribute("aria-expanded")).toBe("true");

    // Plain Escape from pane A's list collapses ONLY pane A and restores focus to pane A's toggle.
    const escEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      listA.dispatchEvent(escEvent);
    });
    expect(escEvent.defaultPrevented).toBe(true);
    expect(toggleA.getAttribute("aria-expanded")).toBe("false");
    expect(toggleB.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(toggleA);

    // Re-expand pane A, focus its dismiss button, press Escape: collapses without dismissing.
    act(() => toggleA.click());
    const dismissA = paneA.querySelector<HTMLButtonElement>("button[data-plan-dismiss]")!;
    dismissA.focus();
    act(() => {
      dismissA.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(toggleA.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggleA);
    expect(
      useCockpitStore.getState().dismissedCompletedPlanKeyByThreadId[THREAD_A],
    ).toBeUndefined();

    // Re-expand pane A and click dismiss: removes pane A without toggling pane A or affecting pane B.
    act(() => toggleA.click());
    act(() => paneA.querySelector<HTMLButtonElement>("button[data-plan-dismiss]")!.click());
    expect(container.querySelector('[data-pane="a"] [data-synaptic-plan-strip]')).toBeNull();
    expect(useCockpitStore.getState().runControlBarExpandedByThreadId[THREAD_A]).toBe(true);
    expect(toggleB.getAttribute("aria-expanded")).toBe("true");
  });

  it("correlates subagent waves to matching plan steps, opens inspector on click, and hides on fleet-only runs", () => {
    const T0 = "2026-12-01T10:00:00.000Z";
    const T1 = "2026-12-01T10:00:10.000Z";
    const T2 = "2026-12-01T10:00:30.000Z";
    const inspectSubagent = vi.fn();
    const requestFocusNeedsYou = vi.fn();

    seedSingleThread(
      makePlanProjection(
        THREAD_A,
        [
          {
            id: "s1",
            text: "Audit codebase",
            status: "completed",
            durationAnchorAt: T0,
            durationMs: 20_000,
          },
          {
            id: "s2",
            text: "Implement changes",
            status: "running",
            durationAnchorAt: T2,
          },
          { id: "s3", text: "Run checks", status: "pending" },
        ],
        { runId: "run-1" },
      ),
    );

    useCockpitStore.setState({
      inspectSubagent,
      requestFocusNeedsYou,
      runControlBarExpandedByThreadId: { [THREAD_A]: true },
      subagentTelemetryByKey: {
        "child-audit": {
          key: "child-audit",
          subagentId: "sub-audit",
          owningThreadId: THREAD_A,
          parentThreadId: THREAD_A,
          childThreadId: "child-audit",
          origin: "app_owned",
          waveId: "run-1:wave-0",
          role: "research",
          title: "Code Auditor",
          providerDriver: "codex",
          providerInstanceId: "codex",
          model: "gpt-5.4",
          nativeSessionId: null,
          cwd: "/repo",
          projectName: "Repo",
          phase: "completed",
          activeToolName: null,
          currentActivityLabel: "Done",
          latestSnippet: null,
          workingSet: [],
          planProgress: null,
          tokenUsage: null,
          pendingActions: [],
          startedAtMs: Date.parse(T1),
          updatedAtMs: Date.parse(T1) + 4_000,
          completedAtMs: Date.parse(T1) + 4_000,
        },
        "child-impl": {
          key: "child-impl",
          subagentId: "sub-impl",
          owningThreadId: THREAD_A,
          parentThreadId: THREAD_A,
          childThreadId: "child-impl",
          origin: "app_owned",
          waveId: "run-1:wave-1",
          role: "implementer",
          title: "Seat Builder",
          providerDriver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          model: "claude-opus-4-6",
          nativeSessionId: null,
          cwd: "/repo",
          projectName: "Repo",
          phase: "thinking",
          activeToolName: null,
          currentActivityLabel: "Thinking",
          latestSnippet: null,
          workingSet: [],
          planProgress: null,
          tokenUsage: null,
          pendingActions: [],
          startedAtMs: Date.parse(T2) + 5_000,
          updatedAtMs: Date.parse(T2) + 8_000,
          completedAtMs: null,
        },
      },
    });

    act(() => root.render(<SynapticPlanStrip threadId={THREAD_A} />));

    const step1Agents = container.querySelector(
      '[data-plan-step="s1"] [data-plan-step-waves="s1"]',
    );
    const step2Agents = container.querySelector(
      '[data-plan-step="s2"] [data-plan-step-waves="s2"]',
    );
    const step3Agents = container.querySelector(
      '[data-plan-step="s3"] [data-plan-step-waves="s3"]',
    );
    expect(step1Agents?.textContent).toContain("Code Auditor");
    expect(step2Agents?.textContent).toContain("Seat Builder");
    expect(step3Agents).toBeNull();

    // Clicking a correlated subagent inspects it and collapses the mission drawer.
    const builderBtn = container.querySelector<HTMLButtonElement>(
      '[data-plan-step-agent="child-impl"] button.syn-plan-agent-btn',
    )!;
    act(() => builderBtn.click());
    expect(inspectSubagent).toHaveBeenCalledWith({
      key: "child-impl",
      owningThreadId: THREAD_A,
      subagentId: "sub-impl",
      childThreadId: "child-impl",
      origin: "app_owned",
    });
    expect(useCockpitStore.getState().runControlBarExpandedByThreadId[THREAD_A]).toBe(false);

    // Fleet-only threads without a todo plan render nothing.
    act(() => {
      seedSingleThread(makeCodexProjection(THREAD_A, { runs: [makeActiveRun(THREAD_A, "run-1")] }));
    });
    expect(container.querySelector("[data-synaptic-plan-strip]")).toBeNull();
  });

  it("assigns a wave starting on an exact shared step boundary to the newly started step", () => {
    const T0 = "2026-12-01T10:00:00.000Z";
    const TBoundary = "2026-12-01T10:00:20.000Z";

    seedSingleThread(
      makePlanProjection(
        THREAD_A,
        [
          {
            id: "s1",
            text: "Step one",
            status: "completed",
            durationAnchorAt: T0,
            durationMs: 20_000,
          },
          {
            id: "s2",
            text: "Step two",
            status: "running",
            durationAnchorAt: TBoundary,
          },
        ],
        { runId: "run-1" },
      ),
    );

    useCockpitStore.setState({
      runControlBarExpandedByThreadId: { [THREAD_A]: true },
      subagentTelemetryByKey: {
        "child-boundary": {
          key: "child-boundary",
          subagentId: "sub-boundary",
          owningThreadId: THREAD_A,
          parentThreadId: THREAD_A,
          childThreadId: "child-boundary",
          origin: "app_owned",
          waveId: "run-1:wave-boundary",
          role: "implementer",
          title: "Boundary Builder",
          providerDriver: "codex",
          providerInstanceId: "codex",
          model: "gpt-5.4",
          nativeSessionId: null,
          cwd: "/repo",
          projectName: "Repo",
          phase: "thinking",
          activeToolName: null,
          currentActivityLabel: "Thinking",
          latestSnippet: null,
          workingSet: [],
          planProgress: null,
          tokenUsage: null,
          pendingActions: [],
          startedAtMs: Date.parse(TBoundary),
          updatedAtMs: Date.parse(TBoundary) + 2_000,
          completedAtMs: null,
        },
      },
    });

    act(() => root.render(<SynapticPlanStrip threadId={THREAD_A} />));
    expect(container.querySelector('[data-plan-step="s1"] [data-plan-step-waves="s1"]')).toBeNull();
    expect(
      container.querySelector('[data-plan-step="s2"] [data-plan-step-waves="s2"]')?.textContent,
    ).toContain("Boundary Builder");
  });
});
