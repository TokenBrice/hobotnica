import type {
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../../i18n/index.ts";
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
import { OrbitInspector, type OrbitInspectorProps } from "./OrbitPanels.tsx";
import { buildOrbitScene } from "./orbitScene.ts";

const PROJECTS = [
  makeProject({ id: "proj-a", title: "Project Alpha", workspaceRoot: "/repo/proj-a" }),
  makeProject({ id: "proj-b", title: "Project Beta", workspaceRoot: "/repo/proj-b" }),
];

function threadShell(
  id: string,
  projectId: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
) {
  return makeNavThread(id, projectId, {
    title: `Thread ${id}`,
    status: "running",
    activityRunStatus: "running",
    activeRunId: `run-${id}`,
    ...overrides,
  });
}

function seatEntry(
  key: string,
  owningThreadId: string,
  overrides: Partial<Omit<WireSubagentTelemetryEntry, "supersedes">> = {},
) {
  return makeTelemetryEntry(
    { key, subagentId: key, owningThreadId, phase: "tool_running", ...overrides },
    T0_MS,
  );
}

function waitingSeat(key: string, owningThreadId: string) {
  return seatEntry(key, owningThreadId, {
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
}

function buildClusters(
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
  telemetry: ReadonlyArray<WireSubagentTelemetryEntry>,
): ReadonlyArray<ConstellationCluster> {
  const source: ConstellationSourceState = {
    shell: {
      ...createInitialShellState(),
      projectsById: Object.fromEntries(PROJECTS.map((project) => [project.id, project])),
      threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
    },
    activeThread: createInitialActiveThreadState(),
    subagentTelemetryByKey: Object.fromEntries(telemetry.map((entry) => [entry.key, entry])),
    threadSubagentsByThreadId: {},
    providers: [],
  };
  return selectConstellationClusters(source, {});
}

function withFailedSeat(
  clusters: ReadonlyArray<ConstellationCluster>,
  keys: ReadonlySet<string>,
): ReadonlyArray<ConstellationCluster> {
  return clusters.map((cluster) => ({
    ...cluster,
    agents: cluster.agents.map((node) =>
      keys.has(node.agent.key)
        ? {
            ...node,
            agent: { ...node.agent, isActive: false, isFailed: true, phase: "failed" as const },
          }
        : node,
    ),
  }));
}

describe("OrbitInspector", () => {
  let container!: HTMLDivElement;
  let root!: Root;
  useCockpitTestRoot((view) => {
    container = view.container;
    root = view.root;
  });

  function renderInspector(overrides: Partial<OrbitInspectorProps> = {}) {
    const props: OrbitInspectorProps = {
      clusters: [],
      selection: null,
      onSelect: vi.fn(),
      attentionRows: [],
      onLocateWave: vi.fn(),
      onFilterProject: vi.fn(),
      canLocateWave: () => false,
      onOpenProvider: vi.fn(),
      onStartDraft: vi.fn(),
      overview: { projects: 0, threads: 0, seats: 0, needsYou: 0, failed: 0 },
      ...overrides,
    };
    act(() => root.render(<OrbitInspector {...props} />));
    return props;
  }

  const threadRows = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("[data-thread-row]"));

  it("surfaces thread #13 and #14 above the 12-row project cap when only their seats are waiting or failed", () => {
    const pad = (index: number) => String(index + 1).padStart(2, "0");
    const threadsA = Array.from({ length: 14 }, (_, index) =>
      threadShell(`a-${pad(index)}`, "proj-a", { title: `Alpha ${pad(index)}` }),
    );
    const threadB = threadShell("b-01", "proj-b", { title: "Beta 01" });
    const clusters = withFailedSeat(
      buildClusters(
        [...threadsA, threadB],
        [
          seatEntry("s-01", "a-01"),
          waitingSeat("s-13-wait", "a-13"),
          seatEntry("s-14-fail", "a-14"),
          seatEntry("s-b-fail", "b-01"),
        ],
      ),
      new Set(["s-14-fail", "s-b-fail"]),
    );
    const orbitScene = buildOrbitScene(clusters, {
      seatBudget: 24,
      scale: 1,
      selection: null,
    });
    const onSelect = vi.fn();

    renderInspector({
      clusters,
      selection: { kind: "project", projectId: "proj-a" },
      onSelect,
    });

    const visible = threadRows();
    expect(visible).toHaveLength(12);
    expect(visible[0]?.dataset.threadRow).toBe("a-14");
    expect(visible[0]?.dataset.severity).toBe("failed");
    expect(visible[1]?.dataset.threadRow).toBe("a-13");
    expect(visible[1]?.dataset.severity).toBe("attention");
    expect(visible[2]?.dataset.threadRow).toBe("a-01");
    expect(visible[2]?.dataset.severity).toBe("active");

    // Row severities match the orbital ring marks for the same threads.
    for (const threadId of ["a-14", "a-13", "a-01"]) {
      const ringSeverity = orbitScene.threads.find((mark) => mark.threadId === threadId)?.severity;
      const rowSeverity = visible.find((row) => row.dataset.threadRow === threadId)?.dataset
        .severity;
      expect(rowSeverity).toBe(ringSeverity);
    }

    // Overflow still expands to expose the remaining non-urgent threads and collapses back.
    const more = container.querySelector<HTMLButtonElement>(".syn-orbit-more")!;
    expect(more.textContent).toBe("Show all 14 threads");
    act(() => more.click());
    expect(threadRows()).toHaveLength(14);
    expect(threadRows().at(-1)?.dataset.threadRow).toBe("a-12");

    // Clicking the surfaced thread selects it; its thread detail reflects the same severity and seat.
    act(() => container.querySelector<HTMLButtonElement>('[data-thread-row="a-13"]')!.click());
    expect(onSelect).toHaveBeenCalledWith({ kind: "thread", threadId: "a-13" });

    renderInspector({
      clusters,
      selection: { kind: "thread", threadId: "a-13" },
      onSelect,
    });
    expect(container.querySelector<HTMLElement>(".syn-orbit-status")?.dataset.severity).toBe(
      "attention",
    );
    expect(container.querySelector<HTMLElement>("[data-seat-row]")?.dataset.seatRow).toBe(
      "a-13/s-13-wait",
    );
  });

  it("keeps project and thread scopes isolated and preserves non-urgent order across working/idle churn", () => {
    const pad = (index: number) => String(index + 1).padStart(2, "0");
    const idleThreadsA = Array.from({ length: 13 }, (_, index) =>
      makeNavThread(`a-${pad(index)}`, "proj-a", { title: `Alpha ${pad(index)}` }),
    );
    const threadB = threadShell("b-01", "proj-b", { title: "Beta 01" });
    const clusters = withFailedSeat(
      buildClusters(
        [...idleThreadsA, threadB],
        [seatEntry("s-13-work", "a-13"), seatEntry("s-b-fail", "b-01")],
      ),
      new Set(["s-b-fail"]),
    );

    renderInspector({
      clusters,
      selection: { kind: "project", projectId: "proj-a" },
    });

    // Project B's failed seat never leaks into Project A, and an active seat never reorders idle rows.
    const visible = threadRows();
    expect(visible).toHaveLength(12);
    expect(visible.map((row) => row.dataset.threadRow)).toEqual(
      idleThreadsA.slice(0, 12).map((thread) => thread.id),
    );
    expect(visible.every((row) => row.dataset.severity === "quiet")).toBe(true);

    // Expanding shows thread #13 styled as active from its working seat, without bleeding onto siblings.
    act(() => container.querySelector<HTMLButtonElement>(".syn-orbit-more")!.click());
    const row13 = container.querySelector<HTMLButtonElement>('[data-thread-row="a-13"]')!;
    expect(row13.dataset.severity).toBe("active");
    expect(
      container.querySelector<HTMLButtonElement>('[data-thread-row="a-01"]')?.dataset.severity,
    ).toBe("quiet");
  });

  it("keeps overflow threads reachable in both threads-aggregate selection and >12 urgent rows with live locale switching", async () => {
    const pad = (index: number) => String(index + 1).padStart(2, "0");
    const threadsA = Array.from({ length: 14 }, (_, index) =>
      threadShell(`a-${pad(index)}`, "proj-a", { title: `Alpha ${pad(index)}` }),
    );
    const telemetry = threadsA.map((thread) => waitingSeat(`wait-${thread.id}`, thread.id));
    const clusters = withFailedSeat(buildClusters(threadsA, telemetry), new Set(["wait-a-14"]));

    // Aggregate selection (`+N` threads) opens expanded with failed before attention.
    renderInspector({
      clusters,
      selection: { kind: "threads", projectId: "proj-a" },
    });
    expect(threadRows()).toHaveLength(14);
    expect(threadRows()[0]?.dataset.threadRow).toBe("a-14");
    expect(threadRows()[0]?.dataset.severity).toBe("failed");
    expect(threadRows()[1]?.dataset.threadRow).toBe("a-01");
    expect(threadRows()[1]?.dataset.severity).toBe("attention");

    // Project selection caps at 12 and lets the user expand to reach the remaining urgent threads.
    renderInspector({
      clusters,
      selection: { kind: "project", projectId: "proj-a" },
    });
    expect(threadRows()).toHaveLength(12);
    expect(threadRows()[0]?.dataset.threadRow).toBe("a-14");
    try {
      await act(async () => setLanguage("sr-Cyrl"));
      const more = container.querySelector<HTMLButtonElement>(".syn-orbit-more")!;
      expect(more.textContent).toContain("14");
      expect(threadRows()[0]?.textContent).toContain("Alpha 14");
      act(() => more.click());
      expect(threadRows()).toHaveLength(14);
      expect(container.querySelector('[data-thread-row="a-13"]')).not.toBeNull();
    } finally {
      await act(async () => setLanguage("en"));
    }
  });
});
