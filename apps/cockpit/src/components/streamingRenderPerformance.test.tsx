import type {
  WireOrchestrationV2AssistantMessageTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, Profiler, type ComponentType } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  CODEX_SOL_THREAD,
  makeLocalTurnItems,
  makeProjection,
  makeThreadShell,
  useCockpitTestRoot,
  setWindowWidth,
} from "../testUtils/cockpitFixtures.ts";
import { App } from "../App.tsx";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { selectThreadFleet } from "../state/fleetReducer.ts";
import { applyShellStreamItem, createInitialShellState } from "../state/shellReducer.ts";
import {
  applyThreadStreamItem,
  createInitialActiveThreadState,
  hasPendingOperatorActions,
  type ActiveThreadState,
} from "../state/threadSync.ts";

const { navCommit } = vi.hoisted(() => ({ navCommit: vi.fn() }));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    memo(Component: ComponentType<object>, compare?: (left: object, right: object) => boolean) {
      if (
        Component.name !== "NavRail" &&
        Component.name !== "ThreadCard" &&
        Component.name !== "Timeline"
      ) {
        return react.memo(Component, compare);
      }
      // Profile inside the memo boundary so a skipped render cannot count as a commit.
      return react.memo(
        (props: object) => (
          <react.Profiler
            id={
              Component.name === "Timeline" && "threadId" in props
                ? `Timeline:${String(props.threadId)}`
                : Component.name === "ThreadCard" && "summary" in props
                  ? `ThreadCard:${(props.summary as { thread: { id: string } }).thread.id}`
                  : Component.name
            }
            onRender={navCommit}
          >
            <Component {...props} />
          </react.Profiler>
        ),
        compare,
      );
    },
  };
});

const NOW = "2026-11-28T00:00:00.000Z";

function makeThread(id: string): WireOrchestrationV2ThreadShell {
  return makeThreadShell(id, {
    projectId: "project",
    ...CODEX_SOL_THREAD,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function makeStreamingProjection(
  thread: WireOrchestrationV2ThreadShell,
  turnItems: WireOrchestrationV2ThreadProjection["turnItems"] = [],
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    thread.id,
    { turnItems, visibleTurnItems: makeLocalTurnItems(turnItems), updatedAt: NOW },
    thread,
  );
}

function makeAssistantItem(threadId: string): WireOrchestrationV2AssistantMessageTurnItem {
  return {
    type: "assistant_message",
    id: "answer",
    messageId: "message",
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "running",
    title: null,
    startedAt: NOW,
    completedAt: null,
    updatedAt: NOW,
    text: "",
    streaming: true,
  };
}

describe("streaming render performance", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  it("commits only the receiving timeline during interleaved multi-project streaming", async () => {
    setWindowWidth(2006);
    const ids = ["lead", "second", "third"];
    const threads = ids.map(makeThread);
    const sessions = threads.map((thread) => ({
      ...createInitialActiveThreadState(),
      threadId: thread.id,
      projection: makeStreamingProjection(thread),
    }));
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize: async () => ({ authenticated: true, mode: "local" }),
      activeThreadId: "lead",
      activeThread: sessions[0]!,
      rootThreadsById: { second: sessions[1]!, third: sessions[2]! },
      workspace: { order: ids, recent: ids, count: 3, focus: false, replacement: null },
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
      },
    });
    await Promise.all([
      import("./ChatPane.tsx"),
      import("./NavRail.tsx"),
      import("./ProjectSwitcher.tsx"),
    ]);
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    expect(container.querySelectorAll("[data-chat-pane]")).toHaveLength(3);
    for (const id of ids)
      expect(navCommit.mock.calls.some(([key]) => key === "Timeline:" + id)).toBe(true);
    navCommit.mockClear();
    for (let frame = 1; frame <= 100; frame++) {
      const id = frame % 2 ? "second" : "third";
      act(() =>
        useCockpitStore.setState((state) => ({
          rootThreadsById: {
            ...state.rootThreadsById,
            [id]: applyThreadStreamItem(state.rootThreadsById[id]!, id, {
              kind: "event",
              sequence: frame + 1,
              event: {
                type: "turn-item.updated",
                id: "event-" + frame,
                threadId: id,
                occurredAt: NOW,
                payload: { ...makeAssistantItem(id), text: id + " token " + frame },
              },
            }),
          },
        })),
      );
    }
    expect(container.querySelector('[data-chat-pane="second"]')?.textContent).toContain(
      "second token 99",
    );
    expect(container.querySelector('[data-chat-pane="third"]')?.textContent).toContain(
      "third token 100",
    );
    expect(navCommit.mock.calls.filter(([key]) => key === "Timeline:lead")).toHaveLength(0);
    expect(navCommit.mock.calls.filter(([key]) => key === "Timeline:second")).toHaveLength(50);
    expect(navCommit.mock.calls.filter(([key]) => key === "Timeline:third")).toHaveLength(50);
    navCommit.mockClear();
  });

  it("streams 200 assistant frames without navigation commits or fleet re-derivation", async () => {
    navCommit.mockClear();
    vi.useFakeTimers();
    const thread = makeThread("active");
    const projection = makeStreamingProjection(thread);
    const item = makeAssistantItem(thread.id);
    const workingSet: WireSubagentTelemetryEntry["workingSet"] = [];
    const readWorkingSet = vi.fn(() => workingSet);
    const child: WireSubagentTelemetryEntry = {
      key: "child",
      owningThreadId: thread.id,
      parentThreadId: thread.id,
      childThreadId: null,
      subagentId: "sub",
      origin: "provider_native",
      waveId: "wave",
      role: null,
      title: "Reviewer",
      providerDriver: "codex",
      providerInstanceId: "codex",
      model: null,
      nativeSessionId: null,
      cwd: null,
      projectName: null,
      phase: "thinking",
      activeToolName: null,
      currentActivityLabel: null,
      latestSnippet: null,
      get workingSet() {
        return readWorkingSet();
      },
      planProgress: null,
      tokenUsage: null,
      pendingActions: [],
      startedAtMs: 1,
      updatedAtMs: 1,
      completedAtMs: null,
    };
    const shell = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 1,
        projects: [
          {
            id: "project",
            title: "Project",
            workspaceRoot: "/workspace",
            defaultModelSelection: thread.modelSelection,
            scripts: [],
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        threads: [thread, makeThread("second"), makeThread("third")],
        archivedThreads: [],
      },
    });

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize: async () => ({ authenticated: true, mode: "local" }),
      activeThreadId: thread.id,
      activeThread: { ...createInitialActiveThreadState(), threadId: thread.id, projection },
      shell: { ...shell, synchronized: true },
      subagentTelemetryByKey: { child },
      fleetOpenByThreadId: { [thread.id]: false },
    });

    const workspaceCommit = vi.fn();
    try {
      await act(async () => {
        await Promise.all([
          import("./ChatPane.tsx"),
          import("./NavRail.tsx"),
          import("./ProjectSwitcher.tsx"),
        ]);
        root.render(
          <Profiler id="workspace" onRender={workspaceCommit}>
            <App />
          </Profiler>,
        );
        await vi.dynamicImportSettled();
      });
      expect(
        navCommit.mock.calls.filter(([id, phase]) => id === "NavRail" && phase === "mount"),
      ).toHaveLength(1);
      expect(
        navCommit.mock.calls.filter(
          ([id, phase]) => id.startsWith("ThreadCard:") && phase === "mount",
        ),
      ).toHaveLength(3);
      expect(readWorkingSet).toHaveBeenCalledTimes(1);
      navCommit.mockClear();
      readWorkingSet.mockClear();
      workspaceCommit.mockClear();

      for (let frame = 1; frame <= 200; frame += 1) {
        act(() => {
          useCockpitStore.setState((state) => ({
            activeThread: applyThreadStreamItem(state.activeThread, thread.id, {
              kind: "event",
              sequence: frame + 1,
              event: {
                type: "turn-item.updated",
                id: `event-${frame}`,
                threadId: thread.id,
                occurredAt: NOW,
                payload: { ...item, text: `Assistant token ${frame}` },
              },
            }),
          }));
        });
      }

      expect(container.textContent).toContain("Assistant token 200");
      expect(workspaceCommit.mock.calls.length).toBeGreaterThanOrEqual(200);
      expect(navCommit.mock.calls.filter(([key]) => !key.startsWith("Timeline:"))).toHaveLength(0);
      expect(readWorkingSet).not.toHaveBeenCalled();

      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-thread-card="second"] button[aria-label="Delete thread"]',
          )!
          .click();
      });
      expect(navCommit.mock.calls.map(([id]) => id)).toContain("ThreadCard:second");
      expect(navCommit.mock.calls.map(([id]) => id)).not.toContain("ThreadCard:active");
      expect(navCommit.mock.calls.map(([id]) => id)).not.toContain("ThreadCard:third");

      const completedChild: WireSubagentTelemetryEntry = {
        ...child,
        phase: "completed",
        get workingSet() {
          return readWorkingSet();
        },
      };
      readWorkingSet.mockClear();
      act(() => useCockpitStore.setState({ subagentTelemetryByKey: { child: completedChild } }));
      expect(readWorkingSet).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("does not read historical item types when selecting Fleet or pending actions through 200 tail updates", () => {
  const thread = makeThread("long-history");
  const tail = { ...makeAssistantItem(thread.id), ordinal: 250 };
  let historicalTypeReads = 0;
  const history = Array.from({ length: 250 }, (_, ordinal) => ({
    ...tail,
    id: `history-${ordinal}`,
    ordinal,
    status: "completed" as const,
    streaming: false,
    get type() {
      historicalTypeReads += 1;
      return "assistant_message" as const;
    },
  }));
  let activeThread: ActiveThreadState = {
    ...createInitialActiveThreadState(),
    threadId: thread.id,
    projection: makeStreamingProjection(thread, [...history, tail]),
  };
  const fleetState = { subagentTelemetryByKey: {}, threadSubagentsByThreadId: {} };
  const fleet = selectThreadFleet({ ...fleetState, activeThread }, thread.id);
  expect(hasPendingOperatorActions(activeThread.projection)).toBe(false);
  expect(historicalTypeReads).toBeGreaterThan(0);
  historicalTypeReads = 0;

  for (let frame = 1; frame <= 200; frame += 1) {
    activeThread = applyThreadStreamItem(activeThread, thread.id, {
      kind: "event",
      sequence: frame,
      event: {
        type: "turn-item.updated",
        id: `long-event-${frame}`,
        threadId: thread.id,
        occurredAt: NOW,
        payload: { ...tail, text: `Assistant token ${frame}` },
      },
    });
    // A chunk can apply multiple events before a selector reads the new projection.
    if (frame % 2 !== 0) continue;
    expect(selectThreadFleet({ ...fleetState, activeThread }, thread.id)).toBe(fleet);
    expect(hasPendingOperatorActions(activeThread.projection)).toBe(false);
  }

  expect(activeThread.projection?.turnItems.at(-1)).toMatchObject({ text: "Assistant token 200" });
  expect(historicalTypeReads).toBe(0);
});
