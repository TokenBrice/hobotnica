import type {
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2ThreadProjection,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef, Profiler } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  makeActiveRun,
  makeCodexProjection,
  makeNavThread,
  makeProject,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { NavRail } from "./NavRail.tsx";
import { selectNavPlanReadoutOrEmpty } from "./navThreadPlan.ts";

const A = "thread-plan-a";
const B = "thread-plan-b";
const C = "thread-plan-c";
const D = "thread-plan-d";

function steps(...statuses: ReadonlyArray<WireOrchestrationV2PlanStep["status"]>) {
  return statuses.map((status, index) => ({ id: `s${index}`, text: `Step ${index}`, status }));
}

function planProjection(
  threadId: string,
  planSteps: ReadonlyArray<WireOrchestrationV2PlanStep>,
  runId: string | null = "run-1",
): WireOrchestrationV2ThreadProjection {
  return makeCodexProjection(threadId, {
    runs: runId === null ? [] : [makeActiveRun(threadId, runId)],
    plans: [
      {
        id: `plan-${threadId}`,
        threadId,
        runId,
        nodeId: "node-1",
        status: "active",
        kind: "todo_list",
        steps: planSteps,
      },
    ],
  });
}

function session(projection: WireOrchestrationV2ThreadProjection) {
  return { ...createInitialActiveThreadState(), threadId: projection.thread.id, projection };
}

function seedShell() {
  useCockpitStore.setState({
    shell: {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject({ title: "Nightrunner" }) },
      threadsById: Object.fromEntries(
        [A, B, C, D].map((id) => [id, makeNavThread(id, "proj-1", { title: `Title ${id}` })]),
      ),
    },
    workspace: { order: [A, B, C], recent: [A, B, C], count: 3, focus: false, replacement: null },
  });
}

function card(container: HTMLElement, id: string): HTMLElement {
  return container.querySelector<HTMLElement>(`[data-thread-card="${id}"]`)!;
}

function planText(container: HTMLElement, id: string): string | null {
  const chip = card(container, id).querySelector<HTMLElement>("[data-thread-plan]");
  return chip === null ? null : `${chip.dataset.planState}:${chip.textContent}`;
}

describe("NavRail plan readout", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  it("tracks every mounted pane root through advance, selection switch, completion, and dismissal", () => {
    seedShell();
    let projectionA = planProjection(A, steps("completed", "running", "pending"));
    const projectionB = planProjection(B, steps("completed", "completed"), null);
    useCockpitStore.setState({
      activeThreadId: A,
      activeThread: session(projectionA),
      rootThreadsById: {
        [B]: session(projectionB),
        [C]: session(makeCodexProjection(C)),
      },
    });

    act(() => root.render(<NavRail searchInputRef={createRef()} onStartDraft={vi.fn()} />));

    expect(planText(container, A)).toBe("running:Plan1/3");
    expect(planText(container, B)).toBe("completed:Plan2/2");
    // Mounted without a plan and not mounted at all both report nothing.
    expect(planText(container, C)).toBeNull();
    expect(planText(container, D)).toBeNull();
    expect(card(container, D).querySelector("[data-plan-trace]")).toBeNull();
    const traceA = card(container, A).querySelector<HTMLElement>("[data-plan-trace]")!;
    expect(traceA.style.getPropertyValue("--nav-plan-steps")).toBe("3");
    expect(card(container, A).querySelector("[data-thread-plan]")?.getAttribute("aria-label")).toBe(
      "Plan 1 of 3 steps, plan running",
    );

    // Pane locator: compact 01/ slot prefix matching the pane slot; unopened rows keep an aligned spacer.
    const locatorA = card(container, A).querySelector<HTMLElement>("[data-open-pane]")!;
    const locatorB = card(container, B).querySelector<HTMLElement>("[data-open-pane]")!;
    const locatorC = card(container, C).querySelector<HTMLElement>("[data-open-pane]")!;
    expect(locatorA.dataset.openPane).toBe("1");
    expect(locatorB.dataset.openPane).toBe("2");
    expect(locatorB.dataset.paneNumber).toBe("2");
    expect(card(container, B).dataset.paneNumber).toBe("2");
    expect(locatorC.dataset.openPane).toBe("3");
    expect(locatorA.textContent).toContain("01/");
    expect(locatorB.textContent).toContain("02/");
    expect(locatorC.textContent).toContain("03/");
    expect(card(container, D).querySelector("[data-pane-locator-spacer]")).not.toBeNull();

    // Advance the foreground plan.
    projectionA = planProjection(A, steps("completed", "completed", "running"));
    act(() => useCockpitStore.setState({ activeThread: session(projectionA) }));
    expect(planText(container, A)).toBe("running:Plan2/3");

    // Switch selection: A moves to a background root, B becomes the foreground slot.
    act(() =>
      useCockpitStore.setState({
        activeThreadId: B,
        activeThread: session(projectionB),
        rootThreadsById: { [A]: session(projectionA), [C]: session(makeCodexProjection(C)) },
      }),
    );
    expect(card(container, B).dataset.selected).toBe("true");
    expect(card(container, A).dataset.selected).toBeUndefined();
    expect(planText(container, A)).toBe("running:Plan2/3");
    expect(planText(container, B)).toBe("completed:Plan2/2");

    // Complete A while it runs in the background pane.
    act(() =>
      useCockpitStore.setState((state) => ({
        rootThreadsById: {
          ...state.rootThreadsById,
          [A]: session(planProjection(A, steps("completed", "completed", "completed"))),
        },
      })),
    );
    expect(planText(container, A)).toBe("completed:Plan3/3");

    // Dismissal uses the same key as SynapticPlanStrip.
    act(() => useCockpitStore.getState().dismissCompletedPlan(B, `plan-${B}`));
    expect(planText(container, B)).toBeNull();
    expect(card(container, B).querySelector("[data-plan-trace]")).toBeNull();
    // A plan from the active run is never hidden by a dismissal.
    act(() => useCockpitStore.getState().dismissCompletedPlan(A, `plan-${A}`));
    expect(planText(container, A)).toBe("completed:Plan3/3");
  });

  it("does not rerender the rail while streaming leaves plans and runs untouched", () => {
    seedShell();
    const projection = planProjection(A, steps("completed", "running"));
    useCockpitStore.setState({ activeThreadId: A, activeThread: session(projection) });
    const onRender = vi.fn();
    act(() =>
      root.render(
        <Profiler id="rail" onRender={onRender}>
          <NavRail searchInputRef={createRef()} onStartDraft={vi.fn()} />
        </Profiler>,
      ),
    );
    const commits = onRender.mock.calls.length;

    act(() =>
      useCockpitStore.setState({
        activeThread: session({ ...projection, updatedAt: "2026-12-13T00:00:01.000Z" }),
      }),
    );
    act(() =>
      useCockpitStore.setState({
        activeThread: session({ ...projection, runs: [...projection.runs] }),
      }),
    );
    expect(onRender.mock.calls.length).toBe(commits);
    expect(planText(container, A)).toBe("running:Plan1/2");
  });

  it("caches readouts by plans and runs and ignores projections for another thread", () => {
    const projection = planProjection(A, steps("completed", "pending"));
    const state = {
      activeThread: session(projection),
      rootThreadsById: {},
      dismissedCompletedPlanKeyByThreadId: {},
    };
    const first = selectNavPlanReadoutOrEmpty(state, A);
    expect(first).toMatchObject({ completed: 1, total: 2, state: "pending" });
    const streamed = { ...state, activeThread: session({ ...projection, turnItems: [] }) };
    expect(selectNavPlanReadoutOrEmpty(streamed, A)).toBe(first);
    expect(selectNavPlanReadoutOrEmpty(state, B).total).toBe(0);
  });
});
