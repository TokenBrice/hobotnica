import type {
  WireChildWorkspaceArtifact,
  WireOrchestrationV2AssistantMessageTurnItem,
  WireOrchestrationV2CommandExecutionTurnItem,
  WireOrchestrationV2NativeChildWork,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { mockResizeObserver } from "../testUtils/mockResizeObserver.ts";
import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { useContextMenuState } from "../state/contextMenu.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { ContextMenu } from "./ContextMenu.tsx";
import {
  ChildForceStopConfirmationRequiredError,
  resolveFocusTarget,
} from "../state/store/subagentsSlice.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { LiveChildInspector } from "./LiveChildInspector.tsx";
import {
  T0,
  T0_MS,
  findButtonByText,
  flushMarkdownRender,
  makeActiveRun,
  makeChildShell,
  makeCodexProjection,
  makeFleetTelemetry,
  makeSubagentRecord,
  setNativeValue,
  makeRunningTurn,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import type { Root } from "react-dom/client";

function ContextMenuHost() {
  const menu = useContextMenuState();
  return menu ? <ContextMenu key={menu.id} menu={menu} /> : null;
}

describe("LiveChildInspector", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  it.each(["running", "paused"] as const)(
    "uses the %s follow-up task when two tasks share a child thread",
    async (phase) => {
      const owningThreadId = "parent";
      const childThreadId = "shared-child";
      const stopSubagent = vi.fn().mockResolvedValue(undefined);
      const original = makeSubagentRecord({
        id: "original",
        threadId: owningThreadId,
        childThreadId,
        runId: "original-parent-run",
        title: "Original task",
      });
      const at = new Date(T0_MS + 10_000).toISOString();
      const followUp = makeSubagentRecord({
        id: "follow-up",
        threadId: owningThreadId,
        childThreadId,
        runId: "follow-up-parent-run",
        title: "Follow-up task",
        status: phase === "paused" ? "waiting" : "running",
        startedAt: at,
        updatedAt: at,
        completedAt: null,
        ...(phase === "paused"
          ? {
              workState: "paused",
              pause: {
                reason: "execution_timeout",
                sourceRunId: "follow-up-child-run",
                partialSummary: "Follow-up progress",
                canContinueInSession: true,
                remainingContinuations: 1,
                requiredNativeSessionId: null,
              },
            }
          : {}),
      });
      useCockpitStore.setState({
        activeThreadId: owningThreadId,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: owningThreadId,
          projection: makeCodexProjection(owningThreadId, { subagents: [original, followUp] }),
        },
        stopSubagent,
      });
      const state = useCockpitStore.getState();
      const { target, resolved } = resolveFocusTarget(
        state,
        owningThreadId,
        followUp.id,
        childThreadId,
      );
      expect(resolved).toBe(true);
      expect(target.key).toBe("follow-up");
      expect(resolveFocusTarget(state, owningThreadId, null, childThreadId).target).toEqual(target);
      useCockpitStore.setState({
        inspectedChild: {
          ...state.inspectedChild,
          target: {
            ...target,
            key: childThreadId,
            ...(phase === "paused" ? { subagentId: childThreadId } : {}),
          },
        },
      });
      act(() => root.render(<LiveChildInspector />));

      const status = container.querySelector("[data-inspector-status-pill]");
      const banner = container.querySelector("[data-inspector-paused-banner]");
      expect(status?.textContent).toBe(phase === "paused" ? "Paused" : "Thinking");
      if (phase === "paused") {
        expect(banner?.textContent).toContain("Paused · Timed out");
        expect(banner?.textContent).toContain("Follow-up progress");
      } else {
        expect(banner).toBeNull();
      }
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="Stop agent"]')!.click();
      });
      expect(stopSubagent).toHaveBeenCalledWith(owningThreadId, {
        subagentId: followUp.id,
        childThreadId,
        runId: followUp.runId,
      });
    },
  );

  it("LiveChildInspector renders app_owned tabs + Direct Steer dispatch AND provider_native snapshot refresh without extra thread subscriptions", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 22 });
    const refreshNativeChildWork = vi.fn().mockResolvedValue(undefined);
    const inspectSubagentSpy = vi.fn();

    const commandItem: WireOrchestrationV2CommandExecutionTurnItem = {
      type: "command_execution",
      id: "item-cmd-1",
      threadId: "child-1",
      runId: "child-run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      input: "vp test run src/state/fleetReducer.test.ts",
      title: "Run fleet tests",
      output: "All tests passed",
      exitCode: 0,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    };

    const assistantItem: WireOrchestrationV2AssistantMessageTurnItem = {
      type: "assistant_message",
      id: "item-asst-1",
      threadId: "child-1",
      runId: "child-run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: null,
      messageId: "msg-asst-1",
      text: "## Summary\nAll checks are green.",
      streaming: false,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    };

    const childProjection = makeCodexProjection("child-1", {
      ...makeRunningTurn(makeActiveRun("child-1", "child-run-1")),
      turnItems: [commandItem, assistantItem],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: "child-1",
          sourceItemId: commandItem.id,
          item: commandItem,
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: "child-1",
          sourceItemId: assistantItem.id,
          item: assistantItem,
        },
      ],
    });

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      subagentTelemetryByKey: {
        "child-1": makeFleetTelemetry({
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: "thread-1",
          childThreadId: "child-1",
          waveId: "run-1:wave-0",
          title: "App-Owned Worker",
          providerDriver: "codex",
          providerInstanceId: "codex",
          model: "gpt-6.2-astra",
          phase: "tool_running",
        }),
      },
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-1",
          synchronized: true,
          projection: childProjection,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      dispatchCommand,
      refreshNativeChildWork,
      inspectSubagent: inspectSubagentSpy,
    });

    act(() => {
      root.render(<LiveChildInspector />);
    });
    await flushMarkdownRender();

    expect(container.textContent).toContain("App-Owned Worker");
    expect(container.querySelector('[data-inspector-status-pill="true"]')?.textContent).toBe(
      "Running tool",
    );
    expect(container.textContent).not.toContain("live stream");
    expect(container.textContent).toContain("Run fleet tests");
    expect(container.textContent).toContain("All checks are green.");

    // Switch to Tools tab -> shows command item, hides assistant prose.
    const toolsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (tab) => tab.textContent?.includes("Tools"),
    );
    act(() => {
      toolsTab!.click();
    });
    expect(container.textContent).toContain("Run fleet tests");
    expect(container.textContent).not.toContain("All checks are green.");

    // Switch to Latest message tab (active child) -> shows assistant markdown.
    const finalTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (tab) => tab.textContent?.includes("Latest message"),
    );
    expect(finalTab).toBeDefined();
    act(() => {
      finalTab!.click();
    });
    await flushMarkdownRender();
    expect(container.textContent).toContain("All checks are green.");

    // Direct Steer footer: Ctrl+Enter steers active run; Enter queues after active run.
    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    );
    expect(textarea).not.toBeNull();

    act(() => {
      setNativeValue(textarea!, "Focus on the auth edge case");
    });
    await act(async () => {
      textarea!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: "child-1",
        text: "Focus on the auth edge case",
        dispatchMode: { type: "steer_active", targetRunId: "child-run-1" },
      }),
    );

    act(() => {
      setNativeValue(textarea!, "Then run typecheck");
    });
    await act(async () => {
      textarea!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: "child-1",
        text: "Then run typecheck",
        explicitQueue: true,
        dispatchMode: { type: "queue_after_active" },
      }),
    );

    // Switch to provider_native snapshot mode.
    const nativeWork: WireOrchestrationV2NativeChildWork = {
      conversationId: "native-conv-9",
      role: "auditor",
      prompt: "Audit SQL queries",
      steps: [
        {
          index: 0,
          type: "assistant",
          status: "completed",
          text: "Checked parameterized bindings.",
          toolCalls: [{ name: "grep_search", input: '{"pattern":"SELECT"}' }],
        },
      ],
      truncated: false,
    };

    act(() => {
      useCockpitStore.setState({
        inspectorTab: "all",
        subagentTelemetryByKey: {
          "native-sub-9": makeFleetTelemetry({
            key: "native-sub-9",
            subagentId: "native-sub-9",
            owningThreadId: "thread-1",
            childThreadId: null,
            origin: "provider_native",
            nativeSessionId: "native-conv-9",
            title: "Native Auditor",
            providerDriver: "claudeAgent",
            providerInstanceId: "claudeAgent",
            model: "opus-5.5",
            phase: "completed",
            completedAtMs: T0_MS + 9_000,
          }),
        },
        inspectedChild: {
          target: {
            key: "native-sub-9",
            owningThreadId: "thread-1",
            subagentId: "native-sub-9",
            childThreadId: null,
            origin: "provider_native",
          },
          activeThread: createInitialActiveThreadState(),
          nativeWork,
          nativeLoading: false,
          nativeError: null,
          nativeRefreshedAtMs: T0_MS + 9_000,
        },
      });
    });
    await flushMarkdownRender();

    expect(container.textContent).toContain("Native Auditor");
    expect(container.querySelector('[data-inspector-status-pill="true"]')?.textContent).toBe(
      "Completed",
    );
    expect(container.textContent).toContain("Snapshot");
    expect(container.textContent).not.toContain("Snapshot · provider_native");
    expect(container.textContent).toContain("Checked parameterized bindings.");
    expect(container.textContent).toContain("grep_search");
    expect(container.textContent).toContain(
      "Provider-native subagent · managed by parent session (read-only)",
    );
    // Completed child labels Tab 3 "Result".
    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).some((tab) =>
        tab.textContent?.includes("Result"),
      ),
    ).toBe(true);
    // No Direct Steer composer for provider_native children.
    expect(
      container.querySelector('textarea[aria-label="Direct steer or follow-up message"]'),
    ).toBeNull();

    const refreshButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh native child snapshot"]',
    );
    expect(refreshButton).not.toBeNull();
    await act(async () => {
      refreshButton!.click();
      await Promise.resolve();
    });
    expect(refreshNativeChildWork).toHaveBeenCalledTimes(1);
    expect(inspectSubagentSpy).not.toHaveBeenCalled();
  });

  it("LiveChildInspector routes Stop through unified stopSubagent, preserves steer draft across late childThreadId key resolution, and renders live timeline for provider_native with childThreadId without Direct Steer", async () => {
    const stopSubagent = vi.fn().mockResolvedValue(undefined);
    const nativeCmdItem: WireOrchestrationV2CommandExecutionTurnItem = {
      type: "command_execution",
      id: "item-native-cmd-1",
      threadId: "child-native-1",
      runId: "run-native-1",
      nodeId: "node-n1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      input: "rg sanitizeDiagramSvg",
      title: "Search sanitizer",
      output: "found",
      exitCode: 0,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    };

    const nativeChildProjection = makeCodexProjection("child-native-1", {
      runs: [makeActiveRun("child-native-1", "run-native-1")],
      turnItems: [nativeCmdItem],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: "child-native-1",
          sourceItemId: nativeCmdItem.id,
          item: nativeCmdItem,
        },
      ],
    });

    // 1. Start inspecting an app_owned child whose key updates on late childThreadId resolution.
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      subagentTelemetryByKey: {
        "sub-late-1": makeFleetTelemetry({
          key: "sub-late-1",
          subagentId: "sub-late-1",
          owningThreadId: "thread-1",
          childThreadId: "child-late-1",
          waveId: "run-9:wave-0",
          title: "Late Bound Worker",
          phase: "thinking",
        }),
      },
      inspectedChild: {
        target: {
          key: "sub-late-1",
          owningThreadId: "thread-1",
          subagentId: "sub-late-1",
          childThreadId: "child-late-1",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-late-1",
          synchronized: true,
          projection: makeCodexProjection("child-late-1"),
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      stopSubagent,
    });

    act(() => {
      root.render(<LiveChildInspector />);
    });

    const steerBox = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    act(() => {
      setNativeValue(steerBox, "Keep this draft intact");
    });
    expect(steerBox.value).toBe("Keep this draft intact");

    // Simulate late key transition from subagentId -> childThreadId while subagentId stays unchanged.
    act(() => {
      useCockpitStore.setState((state) => ({
        inspectedChild: {
          ...state.inspectedChild,
          target: {
            ...state.inspectedChild.target!,
            key: "child-late-1",
          },
        },
      }));
    });
    const steerBoxAfter = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    expect(steerBoxAfter.value).toBe("Keep this draft intact");

    // Stop button invokes unified stopSubagent.
    const stopBtn = findButtonByText(container, "Stop")!;
    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });
    expect(stopSubagent).toHaveBeenCalledWith("thread-1", {
      subagentId: "sub-late-1",
      childThreadId: "child-late-1",
      runId: "run-9",
    });

    // 2. Claude/Codex provider_native child WITH childThreadId renders live timeline WITHOUT Direct Steer.
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          "child-native-1": makeFleetTelemetry({
            key: "child-native-1",
            subagentId: "sub-native-live",
            owningThreadId: "thread-1",
            childThreadId: "child-native-1",
            origin: "provider_native",
            title: "Claude Native Live Child",
            providerDriver: "claudeAgent",
            providerInstanceId: "claudeAgent",
            phase: "tool_running",
          }),
        },
        inspectedChild: {
          target: {
            key: "child-native-1",
            owningThreadId: "thread-1",
            subagentId: "sub-native-live",
            childThreadId: "child-native-1",
            origin: "provider_native",
          },
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId: "child-native-1",
            synchronized: true,
            projection: nativeChildProjection,
          },
          nativeWork: null,
          nativeLoading: false,
          nativeError: null,
          nativeRefreshedAtMs: null,
        },
      });
    });

    expect(container.textContent).toContain("Claude Native Live Child");
    expect(container.querySelector('[data-inspector-status-pill="true"]')?.textContent).toBe(
      "Running tool",
    );
    expect(container.textContent).not.toContain("live stream");
    expect(container.textContent).not.toContain("Snapshot");
    expect(container.textContent).toContain("Search sanitizer");
    expect(container.textContent).toContain(
      "Provider-native subagent · managed by parent session (read-only)",
    );
    expect(
      container.querySelector('textarea[aria-label="Direct steer or follow-up message"]'),
    ).toBeNull();
  });

  it("LiveChildInspector persists steer drafts across child A -> child B -> child A, targets Review in Needs You with { childKey, requestId }, and exposes quarter-tile Nav Rail + Back controls", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 900,
      configurable: true,
      writable: true,
    });
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 31 });
    const childProjectionA = makeCodexProjection("child-a", {
      ...makeRunningTurn(makeActiveRun("child-a", "run-child-a")),
      runtimeRequests: [
        {
          id: "req-child-a",
          nodeId: "node-a",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-a" },
          createdAt: T0,
          resolvedAt: null,
        },
      ],
    });
    const childProjectionB = makeCodexProjection("child-b", {
      runs: [makeActiveRun("child-b", "run-child-b")],
    });

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      halfTileMode: "inspect",
      subagentTelemetryByKey: {
        "child-a": makeFleetTelemetry({
          key: "child-a",
          subagentId: "sub-a",
          owningThreadId: "thread-1",
          childThreadId: "child-a",
          title: "Worker Alpha",
          providerDriver: "codex",
          providerInstanceId: "codex",
          phase: "awaiting_approval",
          pendingActions: [
            {
              kind: "approval",
              targetThreadId: "child-a",
              requestId: "req-child-a",
              audience: "operator",
              summary: "Approve command",
              awaitingSinceMs: T0_MS + 1_000,
            },
          ],
        }),
        "child-b": makeFleetTelemetry({
          key: "child-b",
          subagentId: "sub-b",
          owningThreadId: "thread-1",
          childThreadId: "child-b",
          title: "Worker Beta",
          providerDriver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          phase: "thinking",
        }),
      },
      inspectedChild: {
        target: {
          key: "child-a",
          owningThreadId: "thread-1",
          subagentId: "sub-a",
          childThreadId: "child-a",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-a",
          synchronized: true,
          projection: childProjectionA,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      dispatchCommand,
    });

    act(() => {
      root.render(<LiveChildInspector />);
    });

    // Quarter-tile Nav Rail button + Back button appear in narrow inspector header.
    const navToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open navigation rail (Ctrl+F)"]',
    );
    expect(navToggle).not.toBeNull();
    act(() => {
      navToggle!.click();
    });
    expect(useCockpitStore.getState().navOverlayOpen).toBe(true);

    // Type steer draft on Child A.
    const textareaA = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    act(() => {
      setNativeValue(textareaA, "Keep auth tokens scoped");
    });
    expect(useCockpitStore.getState().inspectorSteerDraftsByChildKey["child-a"]).toBe(
      "Keep auth tokens scoped",
    );

    // Switch to Child B -> starts empty, type separate draft.
    act(() => {
      useCockpitStore.setState({
        inspectedChild: {
          target: {
            key: "child-b",
            owningThreadId: "thread-1",
            subagentId: "sub-b",
            childThreadId: "child-b",
            origin: "app_owned",
          },
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId: "child-b",
            synchronized: true,
            projection: childProjectionB,
          },
          nativeWork: null,
          nativeLoading: false,
          nativeError: null,
          nativeRefreshedAtMs: null,
        },
      });
    });

    const textareaB = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    expect(textareaB.value).toBe("");
    act(() => {
      setNativeValue(textareaB, "Check migration indexes");
    });

    // Switch back to Child A -> draft survives intact!
    act(() => {
      useCockpitStore.setState({
        inspectedChild: {
          target: {
            key: "child-a",
            owningThreadId: "thread-1",
            subagentId: "sub-a",
            childThreadId: "child-a",
            origin: "app_owned",
          },
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId: "child-a",
            synchronized: true,
            projection: childProjectionA,
          },
          nativeWork: null,
          nativeLoading: false,
          nativeError: null,
          nativeRefreshedAtMs: null,
        },
      });
    });

    const textareaAAgain = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    expect(textareaAAgain.value).toBe("Keep auth tokens scoped");

    // Successful steer clears Child A's draft while preserving Child B's draft.
    const steerBtn = findButtonByText(container, "Steer")!;
    await act(async () => {
      steerBtn.click();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().inspectorSteerDraftsByChildKey["child-a"]).toBeUndefined();
    expect(useCockpitStore.getState().inspectorSteerDraftsByChildKey["child-b"]).toBe(
      "Check migration indexes",
    );

    // "Review in Needs You" targets { childKey, requestId } and switches quarter-tile mode back to orchestrate.
    const reviewInNeedsYouBtn = findButtonByText(container, "Review in Needs You");
    expect(reviewInNeedsYouBtn).toBeDefined();
    const prevNonce = useCockpitStore.getState().focusNeedsYouNonce;
    act(() => {
      reviewInNeedsYouBtn!.click();
    });
    expect(useCockpitStore.getState().focusNeedsYouTarget).toEqual({
      nonce: prevNonce + 1,
      childKey: "child-a",
      requestId: "req-child-a",
    });
    expect(useCockpitStore.getState().halfTileMode).toBe("orchestrate");
  });

  it("LiveChildInspector renders sibling switcher, pinned child plan, clickable working set chips, collapsed brief, grouped tools in All tab, and More menu", async () => {
    const inspectSubagent = vi.fn();
    const selectThread = vi.fn();
    const openInEditor = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const longBrief = `${"Detailed specification line.\n".repeat(6)}${"x".repeat(220)}`;
    const briefItem = {
      type: "user_message" as const,
      id: "item-user-1",
      threadId: "child-1",
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      messageId: "msg-brief",
      inputIntent: "turn_start" as const,
      text: longBrief,
      attachments: [],
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    };
    const makeCmd = (id: string, ordinal: number, title: string) => ({
      type: "command_execution" as const,
      id,
      threadId: "child-1",
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      input: `echo ${ordinal}`,
      title,
      output: "ok",
      exitCode: 0,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    });
    const cmd1 = makeCmd("cmd-1", 2, "Check lint");
    const cmd2 = makeCmd("cmd-2", 3, "Run tests");

    const childProjection = makeCodexProjection("child-1", {
      turnItems: [briefItem, cmd1, cmd2],
      visibleTurnItems: [briefItem, cmd1, cmd2].map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: "child-1",
        sourceItemId: item.id,
        item,
      })),
    });

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      subagentTelemetryByKey: {
        "child-1": makeFleetTelemetry({
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: "thread-1",
          childThreadId: "child-1",
          title: "Seat One",
          phase: "completed",
          completedAtMs: T0_MS + 10_000,
          tokenUsage: { totalTokens: 9_200 },
          toolCallCount: 2,
          planProgress: {
            completed: 1,
            total: 2,
            currentStep: "Verify output",
            steps: [
              { text: "Inspect code", status: "completed" },
              { text: "Verify output", status: "running" },
            ],
          },
          workingSet: [{ path: "src/app.ts", op: "edit", at: T0_MS + 3_000, source: "push" }],
        }),
        "child-2": makeFleetTelemetry({
          key: "child-2",
          subagentId: "sub-2",
          owningThreadId: "thread-1",
          childThreadId: "child-2",
          title: "Seat Two",
          phase: "thinking",
          startedAtMs: T0_MS + 1_000,
        }),
      },
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-1",
          synchronized: true,
          projection: childProjection,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      inspectSubagent,
      selectThread,
      openInEditor,
    });

    act(() => {
      root.render(
        <>
          <LiveChildInspector onBack={vi.fn()} backLabel="Fleet" />
          <ContextMenuHost />
        </>,
      );
    });

    // Accurate Completed pill + token telemetry + compact Sibling switcher (1/2) in 2 header bars.
    expect(container.querySelector('[data-inspector-status-pill="true"]')?.textContent).toBe(
      "Completed",
    );
    expect(container.textContent).toContain("9.2k tok");
    const header = container.querySelector("aside > header")!;
    expect(header.children).toHaveLength(2);
    const switcher = header.querySelector('[data-inspector-sibling-switcher="true"]')!;
    expect(switcher.textContent).toBe("1/2");
    expect(header.querySelector('[role="tablist"]')).not.toBeNull();
    expect(header.querySelector('[data-inspector-status-pill="true"]')).not.toBeNull();
    // Plan and working set scroll inside the stream body instead of pinning extra header bars.
    const scroller = container.querySelector("[data-inspector-scroller]")!;
    expect(scroller.querySelector('[data-inspector-plan-bar="true"]')).not.toBeNull();
    expect(scroller.querySelector('[data-inspector-working-set="true"]')).not.toBeNull();
    expect(header.querySelector('[data-inspector-plan-bar="true"]')).toBeNull();

    // Long initial brief collapses behind "Brief · Show full prompt".
    expect(container.querySelector('[data-delegation-brief-card="true"]')?.textContent).toContain(
      "Brief · Show full prompt",
    );

    // Consecutive completed tool rows group into "Ran 2 actions" in All tab, ungrouped in Tools tab.
    expect(container.querySelector('[data-inspector-tool-group="true"]')?.textContent).toContain(
      "Ran 2 actions",
    );
    const toolsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (tab) => tab.textContent?.includes("Tools"),
    )!;
    act(() => {
      toolsTab.click();
    });
    expect(container.textContent).toContain("Check lint");
    expect(container.textContent).toContain("Run tests");

    // Pinned child plan expands checklist; Working set expands file chip and calls openInEditor.
    const planBarBtn = container.querySelector<HTMLButtonElement>(
      '[data-inspector-plan-bar="true"] button',
    )!;
    act(() => {
      planBarBtn.click();
    });
    expect(container.textContent).toContain("Inspect code");

    const wsBtn = container.querySelector<HTMLButtonElement>(
      '[data-inspector-working-set="true"] button',
    )!;
    act(() => {
      wsBtn.click();
    });
    const fileChip = findButtonByText(
      container.querySelector('[data-inspector-working-set="true"]')!,
      "src/app.ts",
    )!;
    act(() => {
      fileChip.click();
    });
    expect(openInEditor).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo/src/app.ts" }));

    // More menu exposes Open as full thread + Copy subagent ID.
    const moreBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Inspector actions"]',
    )!;
    act(() => {
      moreBtn.click();
    });
    const openFullThread = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).find((btn) => (btn.textContent ?? "").includes("Open as full thread"))!;
    act(() => {
      openFullThread.click();
    });
    expect(selectThread).toHaveBeenCalledWith("child-1");

    // Pressing j on inspector cycles to next sibling.
    const aside = container.querySelector("aside")!;
    act(() => {
      aside.focus();
      aside.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    expect(inspectSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ key: "child-2", subagentId: "sub-2" }),
    );
  });

  it("LiveChildInspector wires tabs to a tabpanel, anchors Load earlier prepends, and stops following when an inline section expands", async () => {
    const observer = mockResizeObserver();

    const makeRow = (id: string, ordinal: number) => {
      const item = {
        type: "assistant_message" as const,
        id,
        threadId: "child-1",
        runId: "run-1",
        nodeId: "node-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        messageId: `msg-${id}`,
        text: `Reply ${id}`,
        streaming: false,
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
      } satisfies WireOrchestrationV2AssistantMessageTurnItem;
      return {
        position: ordinal,
        visibility: "local" as const,
        sourceThreadId: "child-1",
        sourceItemId: id,
        item,
      };
    };
    const projectionWith = (rows: ReadonlyArray<ReturnType<typeof makeRow>>) =>
      makeCodexProjection("child-1", {
        turnItems: rows.map((row) => row.item),
        visibleTurnItems: rows,
      });
    const initialRows = [makeRow("a-10", 10), makeRow("a-11", 11)];

    let currentScrollHeight = 300;
    let currentScrollTop = 0;
    const loadInspectedChildOlderHistory = vi.fn(async () => {
      await Promise.resolve();
      currentScrollHeight = 1450;
      useCockpitStore.setState((state) => ({
        inspectedChild: {
          ...state.inspectedChild,
          activeThread: {
            ...state.inspectedChild.activeThread,
            hasMoreHistory: false,
            projection: projectionWith([makeRow("a-8", 8), makeRow("a-9", 9), ...initialRows]),
          },
        },
      }));
    });

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      subagentTelemetryByKey: {
        "child-1": makeFleetTelemetry({
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: "thread-1",
          childThreadId: "child-1",
          planProgress: {
            completed: 1,
            total: 2,
            currentStep: "Verify output",
            steps: [
              { text: "Inspect code", status: "completed" },
              { text: "Verify output", status: "running" },
            ],
          },
        }),
      },
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-1",
          synchronized: true,
          hasMoreHistory: true,
          projection: projectionWith(initialRows),
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      loadInspectedChildOlderHistory,
    });

    try {
      act(() => {
        root.render(<LiveChildInspector onBack={vi.fn()} backLabel="Fleet" />);
      });

      const scroller = container.querySelector<HTMLDivElement>("[data-inspector-scroller]")!;
      const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      expect(scroller.getAttribute("role")).toBe("tabpanel");
      expect(scroller.id).not.toBe("");
      for (const tab of tabs) {
        expect(tab.getAttribute("aria-controls")).toBe(scroller.id);
      }
      expect(scroller.getAttribute("aria-labelledby")).toBe(tabs[0]!.id);
      act(() => tabs[1]!.click());
      expect(scroller.getAttribute("aria-labelledby")).toBe(tabs[1]!.id);
      act(() => tabs[0]!.click());

      Object.defineProperty(scroller, "scrollHeight", {
        get: () => currentScrollHeight,
        configurable: true,
      });
      Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
      Object.defineProperty(scroller, "scrollTop", {
        get: () => currentScrollTop,
        set: (value: number) => {
          currentScrollTop = value;
        },
        configurable: true,
      });

      // Expanding the inline plan while following must not pin the expanded checklist out of view.
      act(() => {
        container
          .querySelector<HTMLButtonElement>('[data-inspector-plan-bar="true"] button')!
          .click();
      });
      expect(container.textContent).toContain("Inspect code");
      currentScrollHeight = 900;
      act(() => observer.resizeCallback!());
      expect(scroller.scrollTop).toBe(0);

      // Load earlier keeps the rows under the viewport in place after older rows land above them.
      act(() => {
        scroller.scrollTop = 120;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      const loadEarlier = findButtonByText(container, "Load earlier")!;
      await act(async () => {
        loadEarlier.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(loadInspectedChildOlderHistory).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Reply a-8");
      expect(scroller.scrollTop).toBe(120 + (1450 - 900));
    } finally {
      observer.restore();
    }
  });
});

describe("LiveChildInspector diff ledger and seat signals", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  const NOW = T0_MS + 30 * 60_000;
  const READY_WORKSPACE: WireChildWorkspaceArtifact = {
    status: "ready",
    branch: "seat/one",
    worktreePath: "/repo/.worktrees/seat-one",
    baseCommitSha: "abc1234",
    headCommitSha: "def5678",
    commitCount: 3,
    dirtyFileCount: 2,
    diffStat: " 7 files changed, 412 insertions(+), 88 deletions(-)",
  };

  function renderSeat({
    workspace = READY_WORKSPACE,
    lastTurnActivityAtMs = NOW - 5 * 60_000,
    backgroundTasks = 0,
    phase = "thinking",
    activeToolName = null,
  }: {
    readonly workspace?: WireChildWorkspaceArtifact;
    readonly lastTurnActivityAtMs?: number;
    readonly backgroundTasks?: number;
    readonly phase?: WireSubagentTelemetryEntry["phase"];
    readonly activeToolName?: string | null;
  } = {}) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const openInEditor = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: {
          "child-1": makeChildShell("child-1", {
            pendingBackgroundTasks: Array.from({ length: backgroundTasks }, (_, index) => ({
              kind: "background_task" as const,
              taskId: `bg-${index}`,
            })),
          }),
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeCodexProjection("thread-1", {
          subagents: [
            makeSubagentRecord({
              id: "sub-1",
              threadId: "thread-1",
              childThreadId: "child-1",
              runId: "run-1",
              waveId: "run-1:wave-0",
              status: "running",
              completedAt: null,
              workspace,
            }),
          ],
        }),
      },
      subagentTelemetryByKey: {
        "child-1": makeFleetTelemetry({
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: "thread-1",
          childThreadId: "child-1",
          title: "Seat One",
          phase,
          activeToolName,
          startedAtMs: NOW - 10 * 60_000,
          updatedAtMs: NOW,
          lastTurnActivityAtMs,
          workingSet: [
            { path: "src/read.ts", op: "read", at: NOW - 50_000, source: "push" },
            { path: "src/edit.ts", op: "edit", at: NOW - 40_000, source: "push" },
            { path: "src/write.ts", op: "write", at: NOW - 30_000, source: "push" },
            { path: "scripts/run.sh", op: "exec", at: NOW - 10_000, source: "push" },
            { path: "src/search.ts", op: "search", at: NOW - 20_000, source: "push" },
          ],
        }),
      },
      neuralTapeBySeatKey: {
        "child-1": [
          { kind: "tool", intensity: 0.6, atMs: NOW - 6 * 60_000 },
          { kind: "edit", intensity: 0.8, atMs: NOW - 5 * 60_000 },
        ],
      },
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-1",
          synchronized: true,
          projection: makeCodexProjection("child-1"),
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      openInEditor,
    });
    act(() => {
      root.render(<LiveChildInspector onBack={vi.fn()} backLabel="Fleet" />);
    });
    return { openInEditor, writeText };
  }

  it("shows the worktree diff ledger and opens or copies the seat diff", async () => {
    const { openInEditor, writeText } = renderSeat();
    const ledger = container.querySelector('[data-inspector-diff-ledger="true"]')!;
    expect(ledger.getAttribute("aria-label")).toBe("Worktree diff ledger");
    expect(ledger.querySelector('[data-slot="diff-tape"]')?.getAttribute("aria-label")).toBe(
      "+412 -88, 3c, 2 dirty",
    );

    act(() => {
      ledger.querySelector<HTMLButtonElement>('[aria-label="Open worktree in editor"]')?.click();
    });
    expect(openInEditor).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: "/repo/.worktrees/seat-one",
        projectRoot: "/repo/.worktrees/seat-one",
      }),
    );

    await act(async () => {
      ledger.querySelector<HTMLButtonElement>('[aria-label="Copy diff command"]')?.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("git diff abc1234..def5678");
    expect(container.querySelector('[role="status"].hud-cv-stamp')?.textContent).toBe(
      "Copied diff",
    );
  });

  it("hides the ledger when the seat workspace is unavailable", () => {
    renderSeat({ workspace: { status: "unavailable", reason: "No worktree" } });
    expect(container.querySelector('[data-inspector-diff-ledger="true"]')).toBeNull();
    expect(container.querySelector('[data-slot="diff-tape"]')).toBeNull();
  });

  it("tails the three latest working set paths with op glyphs", () => {
    renderSeat();
    const tail = container.querySelector('[data-inspector-working-set-tail="true"]')!;
    expect(
      [...tail.querySelectorAll(".hud-op-glyph")].map((glyph) => [
        glyph.getAttribute("data-op"),
        glyph.textContent,
      ]),
    ).toEqual([
      ["exec", "X"],
      ["search", "S"],
      ["write", "W"],
    ]);
    expect(tail.textContent).toContain("run.sh");
    expect(tail.textContent).not.toContain("read.ts");
  });

  it("stamps a flatlined seat and shows its stalled neural tape in the header", () => {
    renderSeat();
    const header = container.querySelector("aside > header")!;
    const stamp = header.querySelector("[data-inspector-seat-wait]");
    expect(stamp?.getAttribute("data-inspector-seat-wait")).toBe("flatline");
    expect(stamp?.textContent).toBe("FLATLINE 5m");
    const spark = header.querySelector('svg[aria-label="Seat One activity tape, stalled"]');
    expect(spark?.getAttribute("data-stalled")).toBe("true");
  });

  it("keeps a seat waiting on background tasks calm instead of flatlined", () => {
    renderSeat({ backgroundTasks: 1 });
    const stamp = container.querySelector("aside > header [data-inspector-seat-wait]");
    expect(stamp?.getAttribute("data-inspector-seat-wait")).toBe("background");
    expect(stamp?.textContent).toBe("⧗ WAITING · 1 BG TASK");
    expect(
      container.querySelector('aside > header svg[aria-label="Seat One activity tape"]'),
    ).not.toBeNull();
  });

  it("keeps a seat running a long command calm under the 15-minute tool threshold", () => {
    renderSeat({
      phase: "tool_running",
      activeToolName: "command_execution",
      lastTurnActivityAtMs: NOW - 8 * 60_000,
    });
    expect(container.querySelector("aside > header [data-inspector-seat-wait]")).toBeNull();
    expect(
      container.querySelector('aside > header svg[aria-label="Seat One activity tape"]'),
    ).not.toBeNull();
  });

  it("prevents duplicate child sends across inspector switches, ignores repeated Enter, renders Result local media, and retries failed structuredResult", async () => {
    let resolveFirst!: () => void;
    const dispatchCommand = vi.fn(
      () =>
        new Promise<{
          readonly commandId: string;
          readonly status: "accepted";
          readonly sequence: number;
          readonly eventCount: number;
        }>((resolve) => {
          const receipt = {
            commandId: "cmd-1",
            status: "accepted" as const,
            sequence: 1,
            eventCount: 1,
          };
          if (dispatchCommand.mock.calls.length === 1) {
            resolveFirst = () => resolve(receipt);
          } else {
            resolve(receipt);
          }
        }),
    );
    const getTurnItem = vi
      .fn()
      .mockRejectedValueOnce(new Error("RPC failed"))
      .mockResolvedValueOnce({
        item: null,
        structuredResult: { status: "accepted", value: { verdict: "pass" } },
      });
    const mintMarkdownMediaUrls = vi.fn().mockResolvedValue([
      {
        path: "/tmp/plot.png",
        relativeUrl: "/api/assets/tok/result-shot.png",
        expiresAt: 1_900_000_000_000,
      },
    ]);

    const targetA = {
      key: "task-a",
      owningThreadId: "parent",
      subagentId: "task-a",
      childThreadId: "child-a",
      origin: "app_owned" as const,
    };
    const targetB = {
      key: "task-b",
      owningThreadId: "parent",
      subagentId: "task-b",
      childThreadId: "child-b",
      origin: "app_owned" as const,
    };
    const msgA: WireOrchestrationV2AssistantMessageTurnItem = {
      id: "item-a",
      type: "assistant_message",
      threadId: "child-a",
      runId: "run-a",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: T0,
      completedAt: T0,
      messageId: "msg-a",
      text: "Here is the plot:\n\n![Result plot](/tmp/plot.png)",
      streaming: false,
      attachments: [],
      updatedAt: T0,
    };
    const projA = makeCodexProjection("child-a", {
      turnItems: [msgA],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: "child-a",
          sourceItemId: msgA.id,
          item: msgA,
        },
      ],
    });
    const projB = makeCodexProjection("child-b");
    const parentSubagentItem = {
      id: "turn-item-a",
      type: "subagent" as const,
      threadId: "parent",
      runId: "parent-run",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: "Seat A",
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
      subagentId: "task-a",
      childThreadId: "child-a",
      origin: "app_owned" as const,
      providerInstanceId: "codex",
      driver: "codex",
      prompt: "Check edge case",
      result: "Done",
    };
    const parentProj = makeCodexProjection("parent", {
      turnItems: [parentSubagentItem],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: "parent",
          sourceItemId: parentSubagentItem.id,
          item: parentSubagentItem,
        },
      ],
    });

    useCockpitStore.setState({
      connectionState: "connected",
      dispatchCommand,
      getTurnItem,
      mintMarkdownMediaUrls,
      inspectorTab: "all",
      activeThreadId: "parent",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "parent",
        projection: parentProj,
      },
      subagentTelemetryByKey: {
        "task-a": makeFleetTelemetry({
          key: "task-a",
          owningThreadId: "parent",
          subagentId: "task-a",
          childThreadId: "child-a",
          title: "Seat A",
          phase: "completed",
        }),
        "task-b": makeFleetTelemetry({
          key: "task-b",
          owningThreadId: "parent",
          subagentId: "task-b",
          childThreadId: "child-b",
          title: "Seat B",
          phase: "completed",
        }),
      },
      inspectorSteerDraftsByChildKey: {
        "task-a": "Check edge case",
        "task-b": "Ping B",
      },
      inspectedChild: {
        target: targetA,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-a",
          projection: projA,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
    });

    act(() => {
      root.render(<LiveChildInspector />);
    });

    const textareaA = () => container.querySelector<HTMLTextAreaElement>("textarea")!;

    // Key repeat on Enter must be ignored.
    act(() => {
      textareaA().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(dispatchCommand).not.toHaveBeenCalled();

    // Send on A (stays pending).
    act(() => {
      textareaA().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(dispatchCommand).toHaveBeenCalledTimes(1);

    // Switch to B: B remains sendable even while A's dispatch is pending.
    act(() => {
      useCockpitStore.setState((state) => ({
        inspectedChild: {
          ...state.inspectedChild,
          target: targetB,
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId: "child-b",
            projection: projB,
          },
        },
      }));
    });
    await act(async () => {
      container
        .querySelector<HTMLTextAreaElement>("textarea")!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenCalledTimes(2);

    // Switch back to A: body remounts, but A's in-flight send lock must still block duplicate Enter!
    act(() => {
      useCockpitStore.setState((state) => ({
        inspectedChild: {
          ...state.inspectedChild,
          target: targetA,
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId: "child-a",
            projection: projA,
          },
        },
      }));
    });
    act(() => {
      textareaA().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(dispatchCommand).toHaveBeenCalledTimes(2);

    // Edit draft while pending, then resolve A: newer edit must survive and lock releases.
    act(() => {
      setNativeValue(textareaA(), "Newer draft edit");
    });
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().inspectorSteerDraftsByChildKey["task-a"]).toBe(
      "Newer draft edit",
    );

    // Open Result tab: failed structuredResult shows Retry, retry loads JSON, and local media renders.
    await act(async () => {
      useCockpitStore.setState({ inspectorTab: "final" });
      await flushMarkdownRender();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("RPC failed");
    const retryBtn = findButtonByText(container, "Retry");
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
      await flushMarkdownRender();
    });
    expect(container.querySelector('[aria-label="Structured result"]')?.textContent).toContain(
      '"verdict": "pass"',
    );
    expect(mintMarkdownMediaUrls).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "child-a",
        messageId: "msg-a",
        paths: ["/tmp/plot.png"],
      }),
    );
  });

  it("requires explicit confirmation before thread-wide forceStopThread when child active runId is unknown", async () => {
    const stopSubagent = vi
      .fn()
      .mockRejectedValue(new ChildForceStopConfirmationRequiredError("child-unknown", "sub-u"));
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 2 });
    const forceStopThread = vi
      .fn()
      .mockResolvedValue({ outcome: "killed", sharedWithThreadIds: [] });
    const target = {
      key: "child-unknown",
      owningThreadId: "thread-1",
      subagentId: "sub-u",
      childThreadId: "child-unknown",
      origin: "app_owned" as const,
    };
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      stopSubagent,
      dispatchCommand,
      forceStopThread,
      subagentTelemetryByKey: {
        "child-unknown": makeFleetTelemetry({
          key: "child-unknown",
          subagentId: "sub-u",
          owningThreadId: "thread-1",
          childThreadId: "child-unknown",
          waveId: "run-parent-1:wave-0",
          phase: "thinking",
        }),
      },
      inspectedChild: {
        ...useCockpitStore.getState().inspectedChild,
        target,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-unknown",
          projection: makeCodexProjection("child-unknown"),
        },
      },
    });

    act(() => {
      root.render(<LiveChildInspector />);
    });

    const stopBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Stop agent"]')!;
    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });
    expect(stopSubagent).toHaveBeenCalledTimes(1);
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(forceStopThread).not.toHaveBeenCalled();
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).not.toBeNull();

    // Cancel dismisses without force-stopping.
    await act(async () => {
      findButtonByText(container, "Cancel")!.click();
    });
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(forceStopThread).not.toHaveBeenCalled();

    // Re-arm and confirm dispatches parent subagent.stop alongside thread-wide forceStopThread.
    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });
    await act(async () => {
      findButtonByText(container, "Force stop thread")!.click();
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "subagent.stop",
        threadId: "thread-1",
        runId: "run-parent-1",
        subagentId: "sub-u",
      }),
    );
    expect(forceStopThread).toHaveBeenCalledTimes(1);
    expect(forceStopThread).toHaveBeenCalledWith("child-unknown");
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
  });

  it("dismisses child force-stop confirmation on Escape with focus return, guards target changes, and suppresses stale resurface", async () => {
    const stopSubagent = vi
      .fn()
      .mockRejectedValue(new ChildForceStopConfirmationRequiredError("child-unknown", "sub-u"));
    const target = {
      key: "child-unknown",
      owningThreadId: "thread-1",
      subagentId: "sub-u",
      childThreadId: "child-unknown",
      origin: "app_owned" as const,
    };
    const makeSeat = (phase: "thinking" | "completed") =>
      makeFleetTelemetry({
        key: "child-unknown",
        subagentId: "sub-u",
        owningThreadId: "thread-1",
        childThreadId: "child-unknown",
        phase,
        completedAtMs: phase === "completed" ? 2_000 : null,
      });

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      stopSubagent,
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: {
          "child-unknown": makeChildShell("child-unknown", { activeRunId: null }),
        },
      },
      subagentTelemetryByKey: {
        "child-unknown": makeSeat("thinking"),
      },
      inspectedChild: {
        ...useCockpitStore.getState().inspectedChild,
        target,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-unknown",
          projection: makeCodexProjection("child-unknown"),
        },
      },
    });

    act(() => {
      root.render(<LiveChildInspector />);
    });

    const arm = async () => {
      const btn = container.querySelector<HTMLButtonElement>('button[aria-label="Stop agent"]')!;
      await act(async () => {
        btn.click();
        await Promise.resolve();
      });
      expect(container.querySelector('[data-confirm-force-stop-child="true"]')).not.toBeNull();
      return btn;
    };

    // 1. Escape dismisses confirmation and returns focus to the Stop button.
    const stopBtn = await arm();
    const cancelBtn = findButtonByText(container, "Cancel")!;
    cancelBtn.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      cancelBtn.dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
    expect(document.activeElement).toBe(stopBtn);

    // 2. Arriving childActiveRunId clears confirmation and does not resurface on a later run.
    await arm();
    act(() => {
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: {
            ...state.shell.threadsById,
            "child-unknown": makeChildShell("child-unknown", { activeRunId: "child-run-9" }),
          },
        },
      }));
    });
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
    act(() => {
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: {
            ...state.shell.threadsById,
            "child-unknown": makeChildShell("child-unknown", { activeRunId: null }),
          },
        },
      }));
    });
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();

    // 3. Settling clears confirmation and does not resurface when a follow-up run starts.
    await arm();
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: { "child-unknown": makeSeat("completed") },
      });
    });
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: { "child-unknown": makeSeat("thinking") },
      });
    });
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();

    // 4. Switching owningThreadId with the same subagentId remounts body and clears confirmation.
    await arm();
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          "child-other": makeFleetTelemetry({
            key: "child-other",
            subagentId: "sub-u",
            owningThreadId: "thread-2",
            childThreadId: "child-other",
            phase: "thinking",
          }),
        },
        inspectedChild: {
          ...useCockpitStore.getState().inspectedChild,
          target: {
            key: "child-other",
            owningThreadId: "thread-2",
            subagentId: "sub-u",
            childThreadId: "child-other",
            origin: "app_owned",
          },
        },
      });
    });
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
  });
});
