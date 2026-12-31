import type {
  WireChatAttachment,
  WireOrchestrationV2Notification,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { selectQueueHeadAction } from "../state/composerDispatch.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  findButtonByText,
  makeActiveRun,
  makeProjection,
  makeRunningTurn,
  makeThreadShell,
  setNativeValue,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { Composer } from "./Composer.tsx";
import { QueueTray } from "./QueueTray.tsx";

const T0 = "2026-11-27T10:00:00.000Z";

function makeBaseProjection(threadId = "thread-1"): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    threadId,
    {},
    { title: "Root Thread", projectId: "proj-a", runtimeMode: "auto", branch: "main" },
  );
}

function makeQueue(ids: ReadonlyArray<string>) {
  const runs = ids.map((id, queuePosition) => ({
    ...makeActiveRun("thread-1", id),
    status: "queued" as const,
    startedAt: null,
    queuePosition,
    userMessageId: id,
  }));
  const messages = runs.map(({ id }) => ({
    id,
    threadId: "thread-1",
    runId: id,
    nodeId: null,
    createdBy: "user" as const,
    creationSource: "web" as const,
    role: "user" as const,
    text: id,
    attachments: [],
    streaming: false,
    createdAt: T0,
    updatedAt: T0,
  }));
  return { ...makeBaseProjection(), runs, messages };
}

describe("QueueTray", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("QueueTray renders held-queue banner and dispatches resume and promote-to-steer", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 3 });
    const active = makeRunningTurn({
      ...makeActiveRun("thread-1", "run-active"),
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    });
    const projection: WireOrchestrationV2ThreadProjection = {
      ...makeBaseProjection(),
      ...active,
      runs: [
        ...active.runs,
        {
          id: "run-queued-1",
          threadId: "thread-1",
          ordinal: 2,
          providerInstanceId: "claudeAgent",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          providerThreadId: null,
          userMessageId: "msg-2",
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          queuePosition: 0,
          queueHeld: true,
          requestedAt: T0,
          startedAt: null,
          completedAt: null,
          contextHandoffId: null,
        },
      ],
      messages: [
        {
          id: "msg-2",
          threadId: "thread-1",
          runId: "run-queued-1",
          nodeId: null,
          createdBy: "user",
          creationSource: "web",
          role: "user",
          text: "Follow up on tests",
          attachments: [],
          streaming: false,
          createdAt: T0,
          updatedAt: T0,
        },
      ],
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection,
      },
      dispatchCommand,
    });

    act(() => {
      root.render(<QueueTray threadId="thread-1" />);
    });

    expect(container.textContent).toContain("Queue paused");
    expect(container.querySelector("kbd")?.textContent).toBe("Ctrl+↵");
    expect(container.textContent).toContain("Follow up on tests");

    const resumeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Resume Queue"),
    );
    const steerBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Promote queued message to steer"]',
    );

    await act(async () => {
      resumeBtn?.click();
      steerBtn?.click();
      await Promise.resolve();
    });

    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "queue.resume", threadId: "thread-1" }),
    );
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "queued-message.promote-to-steer",
        threadId: "thread-1",
        queuedRunId: "run-queued-1",
        targetRunId: "run-active",
      }),
    );

    for (const constraints of [{ freshContext: true }, { outputSchema: { type: "object" } }]) {
      act(() =>
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            projection: {
              ...projection,
              runs: [...active.runs, { ...projection.runs[1]!, ...constraints }],
            },
          },
        })),
      );
      expect(container.querySelector('[aria-label="Promote queued message to steer"]')).toBeNull();
      expect(container.querySelector('[aria-label="Start queued message now"]')).toBeNull();
    }
  });

  function renderQueue(ids: ReadonlyArray<string>) {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    useCockpitStore.setState({
      dispatchCommand,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeQueue(ids),
        synchronized: true,
      },
    });
    act(() => root.render(<QueueTray threadId="thread-1" />));
    return dispatchCommand;
  }
  const patchThread = (
    patch: Partial<ReturnType<typeof useCockpitStore.getState>["activeThread"]>,
  ) => useCockpitStore.setState((state) => ({ activeThread: { ...state.activeThread, ...patch } }));
  const startButtons = () =>
    container.querySelectorAll<HTMLButtonElement>('[aria-label="Start queued message now"]');

  it("offers and sends nothing from a warm queue until it has caught up", async () => {
    const dispatchCommand = renderQueue(["a", "b"]);

    // The store turns stale before React removes the button.
    await act(async () => {
      const start = startButtons()[0]!;
      patchThread({ synchronized: false, warming: true });
      start.click();
    });
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(startButtons()).toHaveLength(0);
    expect(container.querySelector("kbd")).toBeNull();

    // Another client had moved b first.
    act(() =>
      patchThread({ synchronized: true, warming: false, projection: makeQueue(["b", "a"]) }),
    );
    await act(async () => startButtons()[0]!.click());
    expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "queued-run.start", runId: "b" }),
    );
  });

  it("opens the thread a queued message or notice came from", () => {
    const queue = makeQueue(["sent", "notice", "typed", "linked"]);
    const [sent, notice, typed, linked] = queue.messages;
    const projection = {
      ...queue,
      messages: [
        { ...sent!, createdBy: "agent" as const, senderThreadId: "sender" },
        {
          ...notice!,
          createdBy: "agent" as const,
          senderThreadId: "sender",
          notification: {
            source: { kind: "subagent" as const, childThreadId: "child" },
            outcome: "completed" as const,
            summary: 'Subagent "Audit" finished',
          },
        },
        typed!,
        {
          ...linked!,
          createdBy: "agent" as const,
          linkedSender: { environmentId: "laptop", threadId: "far", title: "Far thread" },
        },
      ],
    };
    const selectThread = vi.fn();
    useCockpitStore.setState((state) => ({
      activeThreadId: "thread-1",
      activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1", projection },
      shell: {
        ...state.shell,
        threadsById: {
          sender: { ...projection.thread, id: "sender", title: "Release lead" },
          child: { ...projection.thread, id: "child", title: "Audit" },
        } as unknown as typeof state.shell.threadsById,
      },
      selectThread,
    }));
    act(() => root.render(<QueueTray threadId="thread-1" />));
    act(() => findButtonByText(container, "Show 2 more queued")!.click());

    const links = Array.from(container.querySelectorAll<HTMLButtonElement>("li button")).filter(
      (button) => button.title.startsWith("Click to open "),
    );
    expect(links.map((link) => [link.textContent, link.ariaLabel, link.title])).toEqual([
      [
        "from Release lead",
        "From Release lead, open thread",
        "Click to open Release lead, Shift+click to open it beside this thread",
      ],
      [
        "Open thread",
        "Open thread Audit",
        "Click to open Audit, Shift+click to open it beside this thread",
      ],
    ]);
    act(() => links.forEach((link) => link.click()));
    expect(selectThread.mock.calls).toEqual([["sender"], ["child"]]);
    // Another environment's thread is named, but this cockpit cannot open it.
    expect(container.querySelectorAll("li")[3]!.textContent).toContain("from Far thread");
  });

  it("styles queued sender badges by tier including live and archived Chief of Staff threads and supports Shift+click open beside", () => {
    const queue = makeQueue(["global", "project-live", "project-archived", "agent", "linked"]);
    const [globalMsg, projectLiveMsg, projectArchivedMsg, agentMsg, linkedMsg] = queue.messages;
    const projection = {
      ...queue,
      messages: [
        { ...globalMsg!, createdBy: "agent" as const, senderThreadId: "cos-global" },
        { ...projectLiveMsg!, createdBy: "agent" as const, senderThreadId: "cos-project-live" },
        {
          ...projectArchivedMsg!,
          createdBy: "agent" as const,
          senderThreadId: "cos-project-archived",
        },
        { ...agentMsg!, createdBy: "agent" as const, senderThreadId: "peer-agent" },
        {
          ...linkedMsg!,
          createdBy: "agent" as const,
          linkedSender: { environmentId: "mac", threadId: "remote-1", title: "Release Runner" },
        },
      ],
    };
    const selectThread = vi.fn();
    const openThreadBeside = vi.fn();
    useCockpitStore.setState((state) => ({
      activeThreadId: "thread-1",
      activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1", projection },
      shell: {
        ...state.shell,
        threadsById: {
          "cos-global": makeThreadShell("cos-global", {
            title: "ROGER",
            chiefOfStaffScope: "global",
          }),
          "cos-project-live": makeThreadShell("cos-project-live", {
            title: "CoS-LIVE",
            chiefOfStaffScope: "project",
          }),
          "peer-agent": makeThreadShell("peer-agent", { title: "Orchestrator" }),
        },
        archivedThreadsById: {
          "cos-project-archived": makeThreadShell("cos-project-archived", {
            title: "CoS-PHAROS-WATCH",
            chiefOfStaffScope: "project",
            archivedAt: T0,
          }),
        },
      },
      selectThread,
      openThreadBeside,
    }));

    act(() => root.render(<QueueTray threadId="thread-1" />));
    act(() => findButtonByText(container, "Show 3 more queued")!.click());

    const rows = Array.from(container.querySelectorAll(".hud-queue-row"));
    const globalBtn = rows[0]!.querySelector<HTMLButtonElement>('[data-sender-tier="global-cos"]')!;
    const projectLiveBtn = rows[1]!.querySelector<HTMLButtonElement>(
      '[data-sender-tier="project-cos"]',
    )!;
    const projectArchivedBtn = rows[2]!.querySelector<HTMLButtonElement>(
      '[data-sender-tier="project-cos"]',
    )!;
    const agentBtn = rows[3]!.querySelector<HTMLButtonElement>('[data-sender-tier="agent"]')!;

    expect(globalBtn.dataset.tone).toBe("gold");
    expect(globalBtn.className).toContain("msg-sender-tag");
    expect(globalBtn.textContent).toContain("GLOBAL · ROGER");
    expect(globalBtn.getAttribute("aria-label")).toBe(
      "GLOBAL · ROGER, open Global Chief of Staff thread",
    );

    expect(projectLiveBtn.dataset.tone).toBe("brand");
    expect(projectLiveBtn.textContent).toContain("CoS · CoS-LIVE");
    expect(projectLiveBtn.getAttribute("aria-label")).toBe(
      "CoS · CoS-LIVE, open Project Chief of Staff thread",
    );

    expect(projectArchivedBtn.dataset.tone).toBe("brand");
    expect(projectArchivedBtn.textContent).toContain("CoS · CoS-PHAROS-WATCH");
    expect(projectArchivedBtn.getAttribute("aria-label")).toBe(
      "CoS · CoS-PHAROS-WATCH, open Project Chief of Staff thread",
    );

    expect(agentBtn.dataset.tone).toBe("muted");
    expect(agentBtn.className).toContain("msg-sender-tag");
    expect(agentBtn.textContent).toBe("from Orchestrator");
    expect(agentBtn.getAttribute("aria-label")).toBe("From Orchestrator, open thread");

    const linkedTag = rows[4]!.querySelector<HTMLElement>('[data-hud-tag="muted"]')!;
    expect(rows[4]!.querySelector("button[data-sender-tier]")).toBeNull();
    expect(linkedTag.className).toContain("msg-sender-tag");
    expect(linkedTag.textContent).toContain("from Release Runner");

    act(() => {
      globalBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
      projectArchivedBtn.click();
    });
    expect(openThreadBeside.mock.calls).toEqual([["cos-global"]]);
    expect(selectThread.mock.calls).toEqual([["cos-project-archived"]]);
  });

  it("tags queued thread watch wakes and links every thread of a wake group", () => {
    const wake = (
      eventKind: "blocked" | "settled",
      summary: string,
      extra: Partial<Extract<WireOrchestrationV2Notification["source"], { kind: "thread_watch" }>>,
      outcome: WireOrchestrationV2Notification["outcome"] = "completed",
    ): WireOrchestrationV2Notification => ({
      source: {
        kind: "thread_watch",
        watchId: "watch",
        targetThreadId: "alpha",
        eventKind,
        ...extra,
      },
      outcome,
      summary,
    });
    const wakes = [
      wake("blocked", 'Thread "Alpha" has a question', { requestKind: "user_input" }, "updated"),
      wake("blocked", 'Thread "Alpha" needs approval', { requestKind: "command" }, "updated"),
      wake("blocked", 'Thread "Alpha" needs sign-in', { requestKind: "auth_refresh" }, "updated"),
      wake("settled", 'Thread "Alpha" failed', {}, "failed"),
      wake("settled", 'Thread "Alpha" settled', {}),
      wake(
        "settled",
        "3 watched threads settled",
        { targetThreadIds: ["alpha", "thread:unloaded-1234abcd", "thread-1"] },
        "failed",
      ),
    ];
    const queue = makeQueue(wakes.map((_, index) => `wake-${index}`));
    const projection = {
      ...queue,
      messages: queue.messages.map((message, index) => ({
        ...message,
        createdBy: "agent" as const,
        notification: wakes[index]!,
      })),
    };
    const selectThread = vi.fn();
    const openThreadBeside = vi.fn();
    useCockpitStore.setState((state) => ({
      activeThreadId: "thread-1",
      activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1", projection },
      shell: {
        ...state.shell,
        threadsById: { alpha: makeThreadShell("alpha", { title: "Alpha" }) },
      },
      selectThread,
      openThreadBeside,
    }));
    act(() => root.render(<QueueTray threadId="thread-1" />));
    act(() => findButtonByText(container, "Show 4 more queued")!.click());

    const rows = Array.from(container.querySelectorAll(".hud-queue-row"));
    const tags = rows.map((row) =>
      Array.from(row.querySelectorAll<HTMLElement>("[data-hud-tag]"), (tag) => [
        tag.textContent,
        tag.dataset.tone,
      ]),
    );
    expect(tags).toEqual([
      [["Question", "input"]],
      [["Human approval", "warn"]],
      [["Sign-in", "warn"]],
      [["Failed", "fail"]],
      [["Settled", "success"]],
      [
        ["Wake group", "cyan"],
        ["Failed", "fail"],
      ],
    ]);

    const single = rows[0]!.querySelector<HTMLButtonElement>('[aria-label="Open thread Alpha"]')!;
    expect(single.textContent).toBe("Open thread");
    act(
      () => void single.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })),
    );
    expect(openThreadBeside.mock.calls).toEqual([["alpha"]]);

    // The queue's own thread is not a destination, and an unloaded thread shows its id's end.
    const chips = Array.from(rows[5]!.querySelectorAll<HTMLButtonElement>("[data-thread-jump]"));
    expect(chips.map((chip) => chip.textContent)).toEqual(["Alpha", "…1234abcd"]);
    act(() => chips.forEach((chip) => chip.click()));
    expect(selectThread.mock.calls).toEqual([["alpha"], ["thread:unloaded-1234abcd"]]);
  });

  it("names the wake group a queued thread watch wake belongs to", () => {
    const queue = makeQueue(["grouped", "lone"]);
    const wake = (wakeGroup?: string): WireOrchestrationV2Notification => ({
      source: {
        kind: "thread_watch",
        watchId: "watch",
        targetThreadId: "alpha",
        eventKind: "settled",
        ...(wakeGroup === undefined ? {} : { wakeGroup }),
      },
      outcome: "completed",
      summary: 'Thread "Alpha" completed',
    });
    const projection = {
      ...queue,
      messages: queue.messages.map((message, index) => ({
        ...message,
        createdBy: "agent" as const,
        notification: wake(index === 0 ? "phase-1" : undefined),
      })),
    };
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1", projection },
    });
    act(() => root.render(<QueueTray threadId="thread-1" />));
    const rows = Array.from(container.querySelectorAll(".hud-queue-row"));
    const wakeGroup = (row: Element) => row.querySelector<HTMLElement>("[data-watch-wake-group]");
    expect(wakeGroup(rows[0]!)?.dataset.watchWakeGroup).toBe("phase-1");
    expect(wakeGroup(rows[0]!)?.textContent).toBe("phase-1");
    expect(wakeGroup(rows[0]!)?.title).toBe('Wake group "phase-1"');
    expect(wakeGroup(rows[1]!)).toBeNull();
  });

  it("does not send a queued message that left the live queue before the click", async () => {
    const dispatchCommand = renderQueue(["a", "b"]);
    await act(async () => {
      const start = startButtons()[0]!;
      patchThread({ projection: makeQueue(["b"]) });
      start.click();
    });
    expect(dispatchCommand).not.toHaveBeenCalled();
  });

  it("frees the queue shortcut when the message being edited leaves the queue", () => {
    renderQueue(["a", "b"]);
    const blocked = () => container.querySelector("[data-queue-shortcut-blocked]");
    act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label="Edit queued message"]')!.click(),
    );
    expect(container.querySelector("textarea")).not.toBeNull();
    expect(blocked()).not.toBeNull();
    expect(container.querySelector("kbd")).toBeNull();

    act(() => patchThread({ projection: makeQueue(["b"]) }));
    expect(container.querySelector("textarea")).toBeNull();
    expect(blocked()).toBeNull();
    expect(container.querySelectorAll("kbd")).toHaveLength(1);
  });

  it("keeps typing and editor switches made during a pending save", async () => {
    const first = Promise.withResolvers<{ sequence: number }>();
    const second = Promise.withResolvers<{ sequence: number }>();
    const dispatchCommand = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    useCockpitStore.setState({
      dispatchCommand,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection: makeQueue(["a", "b"]),
      },
    });
    const textareaRef = createRef<HTMLTextAreaElement>();
    act(() =>
      root.render(
        <>
          <QueueTray threadId="thread-1" />
          <Composer
            draftKey="thread-1"
            threadId="thread-1"
            providers={[]}
            modelSelection={null}
            interactionMode="default"
            hasActiveRun={false}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onSubmitMessage={vi.fn()}
          />
        </>,
      ),
    );
    const promote = () =>
      act(() => {
        textareaRef.current!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
        );
      });
    expect(container.querySelectorAll("[data-queue-tray] kbd")).toHaveLength(1);
    const edit = () =>
      act(() =>
        container.querySelector<HTMLButtonElement>('[aria-label="Edit queued message"]')!.click(),
      );
    const save = () => act(() => findButtonByText(container, "Save")!.click());
    edit();
    promote();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(container.querySelector("[data-queue-tray] kbd")).toBeNull();
    save();
    promote();
    expect(dispatchCommand).toHaveBeenCalledTimes(1);
    const input = container.querySelector("textarea")!;
    act(() => setNativeValue(input, "new text"));
    await act(async () => first.resolve({ sequence: 1 }));
    expect(container.querySelector("textarea")?.value).toBe("new text");
    save();
    edit();
    await act(async () => second.resolve({ sequence: 2 }));
    expect(container.querySelector("textarea")?.value).toBe("b");
  });

  it("QueueTray ignores Escape during IME composition and closes inline editor on plain Escape", () => {
    const projection: WireOrchestrationV2ThreadProjection = {
      ...makeBaseProjection(),
      runs: [
        {
          id: "run-queued-ime",
          threadId: "thread-1",
          ordinal: 1,
          providerInstanceId: "claudeAgent",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          providerThreadId: null,
          userMessageId: "msg-ime",
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          queuePosition: 0,
          queueHeld: false,
          requestedAt: T0,
          startedAt: null,
          completedAt: null,
          contextHandoffId: null,
        },
      ],
      messages: [
        {
          id: "msg-ime",
          threadId: "thread-1",
          runId: "run-queued-ime",
          nodeId: null,
          createdBy: "user",
          creationSource: "web",
          role: "user",
          text: "Queued prompt",
          attachments: [],
          streaming: false,
          createdAt: T0,
          updatedAt: T0,
        },
      ],
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection,
      },
    });

    act(() => {
      root.render(<QueueTray threadId="thread-1" />);
    });

    const editBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit queued message"]',
    );
    expect(editBtn).not.toBeNull();
    act(() => {
      editBtn!.click();
    });

    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit queued prompt"]',
    );
    expect(textarea).not.toBeNull();

    // IME composing Escape must not close the inline editor.
    act(() => {
      textarea!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
      );
    });
    expect(container.querySelector('textarea[aria-label="Edit queued prompt"]')).not.toBeNull();

    // Legacy WebKitGTK/Chromium IME keyCode 229 must also keep the inline editor open.
    act(() => {
      const legacyImeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
      Object.defineProperty(legacyImeEvent, "keyCode", { value: 229 });
      textarea!.dispatchEvent(legacyImeEvent);
    });
    expect(container.querySelector('textarea[aria-label="Edit queued prompt"]')).not.toBeNull();

    // Plain Escape closes the inline editor.
    act(() => {
      textarea!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", isComposing: false, bubbles: true }),
      );
    });
    expect(container.querySelector('textarea[aria-label="Edit queued prompt"]')).toBeNull();
  });

  it("collapses 10 queued items past the first 2 behind 'Show 8 more queued' and expands cleanly", () => {
    const queuedRuns: WireOrchestrationV2Run[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `run-q-${idx + 1}`,
      threadId: "thread-1",
      ordinal: idx + 2,
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: `msg-q-${idx + 1}`,
      rootNodeId: null,
      activeAttemptId: null,
      status: "queued",
      queuePosition: idx,
      requestedAt: T0,
      startedAt: null,
      completedAt: null,
      contextHandoffId: null,
    }));

    const messages = queuedRuns.map((run, idx) => ({
      id: run.userMessageId!,
      threadId: "thread-1",
      runId: run.id,
      nodeId: null,
      createdBy: "user" as const,
      creationSource: "web" as const,
      role: "user" as const,
      text: `Queued task #${idx + 1}`,
      attachments: [],
      streaming: false,
      createdAt: T0,
      updatedAt: T0,
    }));

    const projection: WireOrchestrationV2ThreadProjection = {
      ...makeBaseProjection("thread-1"),
      runs: queuedRuns,
      messages,
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection,
      },
    });

    act(() => {
      root.render(<QueueTray threadId="thread-1" />);
    });

    const queue = container.querySelector("[data-queue-tray]")!;
    const edit = queue.querySelector<HTMLButtonElement>('[aria-label="Edit queued message"]')!;
    expect(edit.closest(".hidden,[hidden]")).toBeNull();
    act(() => edit.focus());
    expect(document.activeElement).toBe(edit);

    // Initially only the first 2 queued items are rendered.
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.textContent).toContain("Queued task #1");
    expect(container.textContent).toContain("Queued task #2");
    expect(container.textContent).not.toContain("Queued task #3");

    const toggleBtn = findButtonByText(container, "Show 8 more queued");
    expect(toggleBtn).toBeDefined();
    expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");

    // Expand -> all 10 items appear inside bounded scrollable list.
    act(() => {
      toggleBtn!.click();
    });

    const list = container.querySelector("ul")!;
    expect(list.className).toContain("max-h-48");
    expect(list.className).toContain("overflow-y-auto");
    expect(container.querySelectorAll("li")).toHaveLength(10);
    expect(container.textContent).toContain("Queued task #10");

    const collapseBtn = findButtonByText(container, "Hide extra queued");
    expect(collapseBtn).toBeDefined();
    expect(collapseBtn?.getAttribute("aria-expanded")).toBe("true");

    // Collapse again -> back to 2 items.
    act(() => {
      collapseBtn!.click();
    });
    expect(container.querySelectorAll("li")).toHaveLength(2);
  });

  it("labels blank queued messages accurately for 0 attachments, images, and non-image files and hardens QueueTray scrollbars", () => {
    const makeQueuedRun = (id: string, ordinal: number, msgId: string): WireOrchestrationV2Run => ({
      id,
      threadId: "thread-q-labels",
      ordinal,
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: msgId,
      rootNodeId: null,
      activeAttemptId: null,
      status: "queued",
      queuePosition: ordinal - 1,
      requestedAt: T0,
      startedAt: null,
      completedAt: null,
      contextHandoffId: null,
    });

    const runs = [
      makeQueuedRun("run-empty", 1, "msg-empty"),
      makeQueuedRun("run-img1", 2, "msg-img1"),
      makeQueuedRun("run-img2", 3, "msg-img2"),
      makeQueuedRun("run-file1", 4, "msg-file1"),
      makeQueuedRun("run-mixed", 5, "msg-mixed"),
    ];

    const makeUserMsg = (
      id: string,
      runId: string,
      attachments: ReadonlyArray<WireChatAttachment>,
    ) => ({
      id,
      threadId: "thread-q-labels",
      runId,
      nodeId: null,
      createdBy: "user" as const,
      creationSource: "web" as const,
      role: "user" as const,
      text: "   ",
      attachments,
      streaming: false,
      createdAt: T0,
      updatedAt: T0,
    });

    const imgA: WireChatAttachment = {
      type: "image",
      id: "img-a",
      name: "a.png",
      mimeType: "image/png",
      sizeBytes: 100,
    };
    const imgB: WireChatAttachment = {
      type: "image",
      id: "img-b",
      name: "b.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 200,
    };
    const pdfFile: WireChatAttachment = {
      type: "file",
      id: "file-a",
      name: "spec.pdf",
      mimeType: "application/pdf",
      sizeBytes: 512,
    };

    const projection: WireOrchestrationV2ThreadProjection = {
      ...makeBaseProjection("thread-q-labels"),
      runs,
      messages: [
        makeUserMsg("msg-empty", "run-empty", []),
        makeUserMsg("msg-img1", "run-img1", [imgA]),
        makeUserMsg("msg-img2", "run-img2", [imgA, imgB]),
        makeUserMsg("msg-file1", "run-file1", [pdfFile]),
        makeUserMsg("msg-mixed", "run-mixed", [imgA, pdfFile]),
      ],
    };

    useCockpitStore.setState({
      activeThreadId: "thread-q-labels",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-q-labels",
        projection,
      },
    });

    act(() => {
      root.render(<QueueTray threadId="thread-q-labels" />);
    });

    const showMore = findButtonByText(container, "Show 3 more queued")!;
    act(() => {
      showMore.click();
    });

    const list = container.querySelector("ul")!;
    expect(list.className).toContain("overflow-x-hidden");
    expect(list.className).toContain("overflow-y-auto");

    const items = Array.from(container.querySelectorAll("li")).map((li) => li.textContent ?? "");
    expect(items[0]).toContain("(queued message)");
    expect(items[0]).not.toContain("Image attachment");
    expect(items[1]).toContain("Image attachment");
    expect(items[2]).toContain("2 image attachments");
    expect(items[3]).toContain("Attachment");
    expect(items[3]).not.toContain("Image attachment");
    expect(items[4]).toContain("2 attachments");

    // Inline edit textarea carries overflow-x-hidden overflow-y-auto break-words min-w-0.
    const editBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit queued message"]',
    )!;
    act(() => {
      editBtn.click();
    });
    const editTextarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit queued prompt"]',
    )!;
    expect(editTextarea.className).toContain("min-w-0");
    expect(editTextarea.className).toContain("overflow-x-hidden");
    expect(editTextarea.className).toContain("overflow-y-auto");
    expect(editTextarea.className).toContain("break-words");
  });

  it("renders concise notification summary and hides reorder, edit, and steer actions for automatic PR notices", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 4 });
    const active = makeRunningTurn({
      ...makeActiveRun("thread-pr-q", "run-active"),
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    });
    const fullText =
      "Update on pull request #2775 (https://github.com/acme/repo/pull/2775), which Hobotnica is watching for you:\n- Checks failed on abc1234";
    const projection: WireOrchestrationV2ThreadProjection = {
      ...makeBaseProjection("thread-pr-q"),
      ...active,
      runs: [
        ...active.runs,
        {
          id: "run-pr-notice",
          threadId: "thread-pr-q",
          ordinal: 2,
          providerInstanceId: "claudeAgent",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          providerThreadId: null,
          userMessageId: "msg-pr-notice",
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          queuePosition: 1,
          requestedAt: T0,
          startedAt: null,
          completedAt: null,
          contextHandoffId: null,
        },
      ],
      messages: [
        {
          id: "msg-pr-notice",
          threadId: "thread-pr-q",
          runId: "run-pr-notice",
          nodeId: null,
          createdBy: "agent",
          creationSource: "server",
          role: "user",
          text: fullText,
          notification: {
            source: {
              kind: "monitor",
              pullRequest: {
                host: "github.com",
                repository: "acme/repo",
                number: 2775,
                watchStartedAt: T0,
                headSha: "abc1234",
              },
            },
            outcome: "failed",
            summary: "#2775: checks failed",
          },
          attachments: [],
          streaming: false,
          createdAt: T0,
          updatedAt: T0,
        },
      ],
    };

    useCockpitStore.setState({
      activeThreadId: "thread-pr-q",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-pr-q",
        projection,
      },
      dispatchCommand,
    });

    act(() => {
      root.render(<QueueTray threadId="thread-pr-q" />);
    });

    expect(selectQueueHeadAction(useCockpitStore.getState(), projection)).toBeNull();
    expect(container.textContent).toContain("#2775: checks failed");
    expect(container.querySelector("kbd")).toBeNull();
    expect(container.textContent).not.toContain("Update on pull request #2775");
    expect(container.querySelector(`span[title]`)?.getAttribute("title")).toBe(fullText);
    expect(container.querySelector('button[aria-label="Move queued message up"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Move queued message down"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Edit queued message"]')).toBeNull();
    expect(
      container.querySelector('button[aria-label="Promote queued message to steer"]'),
    ).toBeNull();

    const cancelBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Cancel queued message"]',
    );
    expect(cancelBtn).not.toBeNull();
    await act(async () => {
      cancelBtn!.click();
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "queued-run.cancel",
        threadId: "thread-pr-q",
        runId: "run-pr-notice",
      }),
    );

    // When no run is active (e.g. held queue after failure), Start is still hidden for automatic notices.
    act(() =>
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: {
            ...projection,
            runs: [projection.runs[1]!],
            providerTurns: [],
          },
        },
      })),
    );
    expect(container.querySelector('button[aria-label="Start queued message now"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Cancel queued message"]')).not.toBeNull();
  });

  it("keeps remaining busy rows locked and shortcut-blocked when overlapping cancels resolve out of order", async () => {
    let resolveA!: () => void;
    let resolveB!: () => void;
    const dispatchCommand = vi.fn(
      (cmd: Parameters<ReturnType<typeof useCockpitStore.getState>["dispatchCommand"]>[0]) =>
        new Promise<{
          readonly commandId: string;
          readonly status: "accepted";
          readonly sequence: number;
          readonly eventCount: number;
        }>((resolve) => {
          const receipt = {
            commandId: "cmd-q",
            status: "accepted" as const,
            sequence: 1,
            eventCount: 1,
          };
          if ("runId" in cmd && cmd.runId === "run-a") resolveA = () => resolve(receipt);
          else resolveB = () => resolve(receipt);
        }),
    );

    const makeRun = (id: string, ordinal: number, msgId: string): WireOrchestrationV2Run => ({
      id,
      threadId: "thread-q-race",
      ordinal,
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: msgId,
      rootNodeId: null,
      activeAttemptId: null,
      status: "queued",
      queuePosition: ordinal - 1,
      requestedAt: T0,
      startedAt: null,
      completedAt: null,
      contextHandoffId: null,
    });
    const makeMsg = (id: string, runId: string, text: string) => ({
      id,
      threadId: "thread-q-race",
      runId,
      nodeId: null,
      createdBy: "user" as const,
      creationSource: "web" as const,
      role: "user" as const,
      text,
      attachments: [],
      streaming: false,
      createdAt: T0,
      updatedAt: T0,
    });

    const projection = makeProjection("thread-q-race", {
      runs: [makeRun("run-a", 1, "m-a"), makeRun("run-b", 2, "m-b")],
      messages: [makeMsg("m-a", "run-a", "First queued"), makeMsg("m-b", "run-b", "Second queued")],
    });
    useCockpitStore.setState({
      dispatchCommand,
      activeThreadId: "thread-q-race",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-q-race",
        projection,
      },
    });

    act(() => {
      root.render(<QueueTray threadId="thread-q-race" />);
    });

    const cancelButtons = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-label="Cancel queued message"]'),
      );
    const tray = () => container.querySelector<HTMLElement>("[data-queue-tray]")!;

    act(() => {
      cancelButtons()[0]!.click();
      cancelButtons()[1]!.click();
    });
    expect(cancelButtons()[0]!.disabled).toBe(true);
    expect(cancelButtons()[1]!.disabled).toBe(true);
    expect(tray().getAttribute("data-queue-shortcut-blocked")).toBe("true");

    // First cancel settles while second is still pending: second row & shortcut block stay active.
    await act(async () => {
      resolveA();
      await Promise.resolve();
    });
    expect(cancelButtons()[0]!.disabled).toBe(false);
    expect(cancelButtons()[1]!.disabled).toBe(true);
    expect(tray().getAttribute("data-queue-shortcut-blocked")).toBe("true");

    await act(async () => {
      resolveB();
      await Promise.resolve();
    });
    expect(cancelButtons()[1]!.disabled).toBe(false);
    expect(tray().getAttribute("data-queue-shortcut-blocked")).toBeNull();
  });
});
