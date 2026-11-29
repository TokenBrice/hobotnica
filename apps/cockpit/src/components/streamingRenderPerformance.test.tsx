import type {
  WireOrchestrationV2AssistantMessageTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, Profiler, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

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
      if (Component.name !== "NavRail" && Component.name !== "ThreadCard") {
        return react.memo(Component, compare);
      }
      // Profile inside the memo boundary so a skipped render cannot count as a commit.
      return react.memo(
        (props: object) => (
          <react.Profiler
            id={
              Component.name === "ThreadCard" && "summary" in props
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
  return {
    id,
    title: `Thread ${id}`,
    projectId: "project",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pinnedAt: null,
    deletedAt: null,
  };
}

function makeProjection(
  thread: WireOrchestrationV2ThreadShell,
  turnItems: WireOrchestrationV2ThreadProjection["turnItems"] = [],
): WireOrchestrationV2ThreadProjection {
  return {
    thread: { ...thread, lastVisitedAt: null },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems,
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: turnItems.map((item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      item,
    })),
    updatedAt: NOW,
  };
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

it("streams 200 assistant frames without navigation commits or fleet re-derivation", async () => {
  const original = useCockpitStore.getState();
  const container = document.createElement("div");
  const root = createRoot(container);
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  document.body.appendChild(container);
  const thread = makeThread("active");
  const projection = makeProjection(thread);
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

  try {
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
    await act(async () => {
      await import("./StreamColumn.tsx");
      root.render(
        <Profiler id="workspace" onRender={workspaceCommit}>
          <App />
        </Profiler>,
      );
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
    expect(navCommit).not.toHaveBeenCalled();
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
    act(() => root.unmount());
    container.remove();
    useCockpitStore.setState(original, true);
    vi.useRealTimers();
    delete actEnvironment.IS_REACT_ACT_ENVIRONMENT;
  }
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
    projection: makeProjection(thread, [...history, tail]),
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
