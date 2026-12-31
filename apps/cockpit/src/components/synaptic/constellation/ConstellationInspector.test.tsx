import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { deriveAttentionInbox } from "../../../state/attentionInbox.ts";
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
  makeClaudeProvider,
  makeProject,
  makeProvider,
  makeTelemetryEntry,
  makeThreadShell,
  useCockpitTestRoot,
} from "../../../testUtils/cockpitFixtures.ts";
import {
  ConstellationInspector,
  type ConstellationInspectorProps,
} from "./ConstellationInspector.tsx";

function buildFixtureSystems(command = false) {
  const t1 = makeThreadShell("t1", {
    projectId: "proj-a",
    title: "Refactor auth middleware",
    status: "running",
    branch: "feat/auth-v2",
    worktreePath: "/wt/auth-v2",
    createdAt: T0,
  });
  const source: ConstellationSourceState = {
    shell: {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-a": makeProject({ id: "proj-a", title: "fire-sharker" }) },
      threadsById: command
        ? {
            t1: { ...t1, chiefOfStaffScope: "project", launchedByThreadId: "global" },
            global: makeThreadShell("global", {
              title: "Ops lead",
              chiefOfStaffScope: "global",
              activeThreadWatches: [
                { watchId: "1", targetThreadId: "t1", wakeGroup: "build" },
                { watchId: "2", targetThreadId: "peer", wakeGroup: "release" },
                { watchId: "3", targetThreadId: "peer", wakeGroup: "verify" },
                { watchId: "4", targetThreadId: "settled" },
              ],
            }),
            peer: makeThreadShell("peer", {
              title: "Tools lead",
              projectId: "proj-b",
              chiefOfStaffScope: "project",
            }),
            worker: makeThreadShell("worker", {
              title: "Review",
              launchedByThreadId: "t1",
              pendingOperatorActionCount: 1,
            }),
            settled: makeThreadShell("settled", {
              title: "Migration",
              launchedByThreadId: "t1",
              settledAt: T0,
            }),
          }
        : { t1 },
    },
    activeThread: createInitialActiveThreadState(),
    subagentTelemetryByKey: {
      s1: makeTelemetryEntry({
        key: "s1",
        owningThreadId: "t1",
        subagentId: "s1",
        childThreadId: null,
        title: "auth-impl",
        role: "implementer",
        phase: "tool_running",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        cwd: "/wt/auth-v2",
        currentActivityLabel: "Editing src/auth.ts",
        workingSet: [{ path: "src/auth.ts", op: "edit", at: T0_MS, source: "push" }],
        tokenUsage: { totalTokens: 4_200 },
      }),
      s2: makeTelemetryEntry({
        key: "s2",
        owningThreadId: "t1",
        subagentId: "s2",
        childThreadId: null,
        title: "test-suite",
        role: "tester",
        phase: "thinking",
        providerDriver: "codex",
        providerInstanceId: "codex",
        cwd: "/wt/auth-v2",
        workingSet: [{ path: "src/auth.ts", op: "edit", at: T0_MS, source: "push" }],
      }),
    },
    threadSubagentsByThreadId: {},
    providers: [makeClaudeProvider(), makeProvider()],
  };
  return selectConstellationSystems(source);
}

describe("ConstellationInspector", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  function renderInspector(overrides: Partial<ConstellationInspectorProps> = {}) {
    const props: ConstellationInspectorProps = {
      systems: buildFixtureSystems(),
      selection: null,
      onSelect: vi.fn(),
      attentionRows: [],
      onLocateWave: vi.fn(),
      canLocateWave: () => true,
      onOpenProvider: vi.fn(),
      onOpenBeside: vi.fn(),
      ...overrides,
    };
    act(() => {
      root.render(<ConstellationInspector {...props} />);
    });
    return props;
  }

  it("navigates between command tiers, selects live launches and opens hidden children or adjacent panes", () => {
    const systems = buildFixtureSystems(true);
    const selectThread = vi.fn();
    useCockpitStore.setState({ selectThread });
    const props = renderInspector({ systems, selection: { kind: "thread", threadId: "t1" } });
    expect(container.textContent).toContain("Project Chief of Staff");
    const origin = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-launcher"]',
    )!;
    expect(origin.textContent).toBe("Launched by Ops lead");
    act(() => origin.click());
    expect(props.onSelect).toHaveBeenCalledWith({ kind: "thread", threadId: "global" });
    const shiftClick = (element: HTMLElement) =>
      act(() => {
        element.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
      });
    shiftClick(origin);
    expect(props.onOpenBeside).toHaveBeenCalledWith("global");
    const launches = container.querySelector('[data-slot="constellation-launches"]')!;
    expect(launches.textContent).toContain("Launched Orchestrators");
    const worker = launches.querySelector('[data-thread-id="worker"]')!;
    expect(worker.querySelector('[data-severity="attention"]')).not.toBeNull();
    const workerName = worker.querySelector<HTMLButtonElement>(".syn-const-owner-link")!;
    act(() => workerName.click());
    expect(props.onSelect).toHaveBeenCalledWith({ kind: "thread", threadId: "worker" });
    expect(selectThread).not.toHaveBeenCalled();
    const open = worker.querySelector<HTMLButtonElement>('[aria-label="Open Review"]')!;
    act(() => open.click());
    expect(selectThread).toHaveBeenCalledWith("worker");
    shiftClick(open);
    expect(props.onOpenBeside).toHaveBeenCalledWith("worker");
    act(() =>
      launches.querySelector<HTMLButtonElement>('[data-thread-id="settled"] button')!.click(),
    );
    expect(selectThread).toHaveBeenCalledWith("settled");
    renderInspector({ systems, selection: { kind: "thread", threadId: "global" } });
    expect(container.textContent).toContain("Global Chief of Staff");
    renderInspector({
      systems: systems.filter((sys) => sys.chiefOfStaffScope !== "global"),
      selection: { kind: "thread", threadId: "t1" },
    });
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-slot="constellation-launcher"]')!.click(),
    );
    expect(selectThread).toHaveBeenCalledWith("global");
  });

  it("reveals watches and their origins independently of launches and opens beside on Shift+click", () => {
    const systems = buildFixtureSystems(true);
    const selectThread = vi.fn();
    useCockpitStore.setState({ selectThread });
    const onRevealThread = vi.fn();
    const props = renderInspector({
      systems,
      selection: { kind: "thread", threadId: "global" },
      onRevealThread,
    });
    const roster = container.querySelector('[data-slot="constellation-active-watches"]')!;
    expect(roster.querySelectorAll("button")).toHaveLength(3);
    const peer = roster.querySelector<HTMLButtonElement>('[data-thread-id="peer"]')!;
    expect(peer.textContent).toContain("Tools lead");
    expect(
      Array.from(peer.querySelectorAll(".syn-const-wake-group"), (el) => el.textContent),
    ).toEqual(["release", "verify"]);
    expect(
      container.querySelector('[data-slot="constellation-launches"] [data-thread-id="peer"]'),
    ).toBeNull();
    const shiftClick = (element: HTMLButtonElement) =>
      act(() => {
        element.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
      });
    shiftClick(peer);
    expect(props.onOpenBeside).toHaveBeenCalledWith("peer");
    expect(onRevealThread).not.toHaveBeenCalled();
    act(() => peer.click());
    expect(props.onSelect).toHaveBeenCalledWith({ kind: "thread", threadId: "peer" });
    expect(onRevealThread).toHaveBeenCalledWith("peer");
    expect(selectThread).not.toHaveBeenCalled();
    act(() => roster.querySelector<HTMLButtonElement>('[data-thread-id="settled"]')!.click());
    expect(selectThread).toHaveBeenCalledWith("settled");

    renderInspector({ ...props, selection: { kind: "thread", threadId: "t1" } });
    const watcher = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-watcher"]',
    )!;
    expect(watcher.textContent).toContain("Watched by Ops lead");
    expect(watcher.querySelector(".syn-const-wake-group")?.textContent).toBe("build");
    expect(container.querySelector('[data-slot="constellation-launcher"]')).not.toBeNull();
    shiftClick(watcher);
    expect(props.onOpenBeside).toHaveBeenCalledWith("global");
    act(() => watcher.click());
    expect(props.onSelect).toHaveBeenCalledWith({ kind: "thread", threadId: "global" });
    expect(onRevealThread).toHaveBeenCalledWith("global");
  });

  it("renders nothing when no star, seat, collision, or unowned item is selected", () => {
    renderInspector({ selection: null });
    expect(container.querySelector('[data-slot="constellation-inspector"]')).toBeNull();
  });

  it("renders orchestrator detail with actions, provider navigation, seat drill-down, and close button", () => {
    const onSelect = vi.fn();
    const onOpenProvider = vi.fn();
    const onOpenBeside = vi.fn();
    const onLocateWave = vi.fn();

    renderInspector({
      selection: { kind: "thread", threadId: "t1" },
      onSelect,
      onOpenProvider,
      onOpenBeside,
      onLocateWave,
    });

    const card = container.querySelector<HTMLElement>('[data-slot="constellation-inspector"]')!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain("fire-sharker");
    expect(card.textContent).toContain("Refactor auth middleware");
    expect(card.textContent).toContain("feat/auth-v2");
    expect(card.querySelector('[data-slot="constellation-inspector-port"]')).not.toBeNull();

    // Clicking provider routes to Neural Grid.
    act(() => {
      card.querySelector<HTMLButtonElement>('[data-provider="claudeAgent"]')!.click();
    });
    expect(onOpenProvider).toHaveBeenCalledWith("claudeAgent");

    // Clicking Open beside invokes callback.
    act(() => {
      card.querySelector<HTMLButtonElement>('[data-slot="constellation-open-beside"]')!.click();
    });
    expect(onOpenBeside).toHaveBeenCalledWith("t1");

    // Clicking a seat row drills into seat selection.
    act(() => {
      card.querySelector<HTMLButtonElement>('[data-seat-row="t1/s1"]')!.click();
    });
    expect(onSelect).toHaveBeenCalledWith({ kind: "seat", threadId: "t1", taskId: "t1/s1" });

    // Close button dismisses back to full-screen.
    act(() => {
      card.querySelector<HTMLButtonElement>('[data-slot="constellation-inspector-close"]')!.click();
    });
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it("renders seat detail, shared-edit collision detail, and missing-selection recovery", () => {
    const selectThread = vi.fn();
    const inspectSubagent = vi.fn();
    const setFleetRailOpen = vi.fn();
    useCockpitStore.setState({ selectThread, inspectSubagent, setFleetRailOpen });

    renderInspector({ selection: { kind: "seat", threadId: "t1", taskId: "t1/s1" } });
    const card = container.querySelector<HTMLElement>('[data-slot="constellation-inspector"]')!;
    expect(card.textContent).toContain("implementer · auth-impl");
    expect(card.textContent).toContain("Editing src/auth.ts");
    expect(card.textContent).toContain("4.2k tok");

    const inspectBtn = Array.from(card.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Inspect",
    )!;
    act(() => inspectBtn.click());
    expect(selectThread).toHaveBeenCalledWith("t1");
    expect(inspectSubagent).toHaveBeenCalledTimes(1);

    // Shared-edit path detail.
    renderInspector({ selection: { kind: "path", threadId: "t1", path: "src/auth.ts" } });
    expect(container.textContent).toContain("Shared edit path");
    expect(container.textContent).toContain("Same working directory");

    // Completed-seat detour recovery.
    const onRevealMissingOwner = vi.fn();
    renderInspector({
      selection: { kind: "seat", threadId: "t1", taskId: "t1/gone" },
      missingContext: {
        kind: "seat_completed",
        state: "done",
        seatTitle: "Finished seat",
        ownerThreadId: "t1",
        rootThreadId: "t1",
        ownerTitle: "Refactor auth middleware",
        rootTitle: "Refactor auth middleware",
        nested: false,
        waveId: "run-1:wave-0",
        waveLabel: "Wave 1",
        canRevealOwner: true,
        canRevealWave: true,
      },
      onRevealMissingOwner,
    });
    expect(container.textContent).toContain("Seat completed");
    const revealBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Reveal owner",
    )!;
    act(() => revealBtn.click());
    expect(onRevealMissingOwner).toHaveBeenCalledWith("t1");
  });

  it("anchors the inspector tether port to the left edge on desktop and top edge on <=720px viewports", () => {
    renderInspector({ selection: { kind: "thread", threadId: "t1" } });
    const desktopPort = container.querySelector<HTMLElement>(
      '[data-slot="constellation-inspector-port"]',
    )!;
    expect(desktopPort.dataset.portEdge).toBe("left");

    const prevWidth = window.innerWidth;
    try {
      Object.defineProperty(window, "innerWidth", { value: 680, configurable: true });
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      const narrowPort = container.querySelector<HTMLElement>(
        '[data-slot="constellation-inspector-port"]',
      )!;
      expect(narrowPort.dataset.portEdge).toBe("top");
    } finally {
      Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true });
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
    }
  });

  it("exposes every overflow collision path in the inspector and drills into any selected path", () => {
    const onSelect = vi.fn();
    renderInspector({
      selection: { kind: "overflow-collisions", threadId: "t1" },
      onSelect,
      overflowCollisionsByThread: new Map([
        [
          "t1",
          [
            {
              threadId: "t1",
              path: "src/hidden-a.ts",
              seatKeys: ["s1", "s2"],
              taskIds: ["t1/s1", "t1/s2"],
              seatTitles: ["auth-impl", "test-suite"],
              workingDirectories: ["/wt/auth-v2"],
              directoryRelation: "same" as const,
            },
            {
              threadId: "t1",
              path: "src/hidden-b.ts",
              seatKeys: ["s1", "s2"],
              taskIds: ["t1/s1", "t1/s2"],
              seatTitles: ["auth-impl", "test-suite"],
              workingDirectories: ["/wt/auth-v2"],
              directoryRelation: "same" as const,
            },
          ],
        ],
      ]),
    });

    const list = container.querySelector('[data-slot="constellation-overflow-collisions"]')!;
    expect(list).not.toBeNull();
    const pathButtons = list.querySelectorAll<HTMLButtonElement>("[data-overflow-collision-path]");
    expect(Array.from(pathButtons).map((btn) => btn.dataset.overflowCollisionPath)).toEqual([
      "src/hidden-a.ts",
      "src/hidden-b.ts",
    ]);

    act(() => pathButtons[1]!.click());
    expect(onSelect).toHaveBeenCalledWith({
      kind: "path",
      threadId: "t1",
      path: "src/hidden-b.ts",
    });
  });

  it("matches child background user-action waits on the owning root star", () => {
    const rootThread = makeThreadShell("t1", { projectId: "proj-a", title: "Root" });
    const childThread = makeThreadShell("child-bg", {
      projectId: "proj-a",
      title: "Child worker",
      status: "waiting",
      lineage: {
        parentThreadId: "t1",
        rootThreadId: "t1",
        relationshipToParent: "subagent",
      },
      pendingBackgroundTasks: [
        {
          taskId: "bg-1",
          kind: "background_task",
          description: "Approve MFA login",
          needsUserAction: true,
          needsUserActionAt: T0,
        },
      ],
    });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      threadsById: { t1: rootThread, "child-bg": childThread },
    };
    const jumpToAttention = vi.fn();
    useCockpitStore.setState({ shell, jumpToAttention });
    const attentionRows = deriveAttentionInbox(shell);

    renderInspector({
      selection: { kind: "thread", threadId: "t1" },
      attentionRows,
    });
    const reviewButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Review request"),
    );
    expect(reviewButton).not.toBeUndefined();
    act(() => reviewButton!.click());
    expect(jumpToAttention).toHaveBeenCalledWith("child-bg", undefined);
  });
});
