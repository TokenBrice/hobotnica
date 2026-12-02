import type {
  WireChatAttachment,
  WireOrchestrationProjectShell,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { Composer, type ComposerSubmitPayload } from "./Composer.tsx";
import { NeedsYouTray } from "./NeedsYouTray.tsx";
import { NewThreadDraft } from "./NewThreadDraft.tsx";
import { QueueTray } from "./QueueTray.tsx";

const T0 = "2026-11-27T10:00:00.000Z";

function makeClaudeProvider(): WireProviderStatus {
  return {
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "2.1.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: T0,
    models: [
      {
        slug: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        shortName: "Opus 4.6",
        isDefault: true,
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
): WireOrchestrationProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
  };
}

function makeBaseProjection(threadId = "thread-1"): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "proj-a",
      title: "Root Thread",
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      runtimeMode: "auto",
      interactionMode: "default",
      branch: "main",
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: T0,
      updatedAt: T0,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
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
    turnItems: [],
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: T0,
  };
}

function makeRootShellThread(threadId: string): WireOrchestrationV2ThreadShell {
  return {
    ...makeChildPendingThread(threadId, "Root thread", "unused", T0),
    createdBy: "user",
    creationSource: "web",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    pendingRuntimeRequest: null,
    status: "running",
  };
}

function makeChildPendingThread(
  childThreadId: string,
  title: string,
  requestId: string,
  createdAt: string,
): WireOrchestrationV2ThreadShell {
  return {
    createdBy: "agent",
    creationSource: "provider",
    id: childThreadId,
    projectId: "proj-a",
    title,
    providerInstanceId: "claudeAgent",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    lineage: {
      parentThreadId: "thread-1",
      relationshipToParent: "subagent",
      rootThreadId: "thread-1",
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: `run-${childThreadId}`,
    activeRunId: `run-${childThreadId}`,
    status: "waiting",
    pendingRuntimeRequest: {
      id: requestId,
      kind: "command",
      createdAt,
    },
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  };
}

function makeProjectThread(
  id: string,
  projectId: string,
  title: string,
  updatedAt: string,
): WireOrchestrationV2ThreadShell {
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId,
    title,
    providerInstanceId: "claudeAgent",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    runtimeMode: "auto",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: updatedAt,
    updatedAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  };
}

function setNativeInputValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButtonByText(root: ParentNode, substring: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
    button.textContent?.includes(substring),
  );
}

describe("Wave 4A: Composer, QueueTray, NewThreadDraft, NeedsYouTray", () => {
  const originalStoreState = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    localStorage.clear();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    vi.restoreAllMocks();
  });

  describe("Composer upload-in-flight guard and docked ModelPicker", () => {
    it("blocks Send, Queue, Steer, and Enter while uploadAttachment is pending, then submits once with the attachment after resolution", async () => {
      let resolveUpload: ((attachment: WireChatAttachment) => void) | null = null;
      const uploadAttachment = vi.fn(
        () =>
          new Promise<WireChatAttachment>((resolve) => {
            resolveUpload = resolve;
          }),
      );
      const onSubmitMessage = vi
        .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
        .mockResolvedValue(undefined);
      const providers = [makeClaudeProvider()];
      const textareaRef = createRef<HTMLTextAreaElement>();

      useCockpitStore.setState({ providers, uploadAttachment });

      act(() => {
        root.render(
          <Composer
            draftKey="thread-upload"
            threadId="thread-upload"
            providers={providers}
            modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
            runtimeMode="auto"
            interactionMode="default"
            hasActiveRun={true}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onChangeRuntimeMode={vi.fn()}
            onChangeInteractionMode={vi.fn()}
            onSubmitMessage={onSubmitMessage}
          />,
        );
      });

      // Docked ModelPicker replaces noisy select dropdowns in the composer toolbar.
      expect(container.querySelector('button[aria-haspopup="dialog"]')).not.toBeNull();
      expect(container.querySelectorAll("select")).toHaveLength(0);

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "Inspect this screenshot");
      });

      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const file = new File(["img-bytes"], "diagram.png", { type: "image/png" });
      Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
      act(() => {
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      });

      expect(container.textContent).toContain("Uploading image...");
      expect(container.querySelector('[data-attachment-status="uploading"]')).not.toBeNull();

      const queueBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Queue message (Enter)"]',
      )!;
      const steerBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Steer active run (Ctrl+Enter)"]',
      )!;
      expect(queueBtn.disabled).toBe(true);
      expect(steerBtn.disabled).toBe(true);

      // Enter, Ctrl+Enter, and button clicks must NOT submit while upload is in flight.
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        queueBtn.click();
        steerBtn.click();
        await Promise.resolve();
      });
      expect(onSubmitMessage).not.toHaveBeenCalled();

      // Resolve upload -> chip transitions to ready and status clears.
      const uploadedAttachment: WireChatAttachment = {
        type: "image",
        id: "att-diagram-1",
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 9,
      };
      await act(async () => {
        resolveUpload!(uploadedAttachment);
        await Promise.resolve();
      });

      expect(container.textContent).not.toContain("Uploading image...");
      expect(container.querySelector('[data-attachment-status="ready"]')).not.toBeNull();
      expect(queueBtn.disabled).toBe(false);

      // Pressing Enter now submits exactly once WITH the attachment.
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });

      expect(onSubmitMessage).toHaveBeenCalledTimes(1);
      expect(onSubmitMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "Inspect this screenshot",
          intent: "queue",
          attachments: [uploadedAttachment],
        }),
      );
    });

    it("shows Retry and Remove on a failed upload and Retry succeeds using the preserved File", async () => {
      const uploadedAttachment: WireChatAttachment = {
        type: "image",
        id: "att-retry-1",
        name: "error-trace.png",
        mimeType: "image/png",
        sizeBytes: 12,
      };
      const uploadAttachment = vi
        .fn<(threadId: string, file: File) => Promise<WireChatAttachment>>()
        .mockRejectedValueOnce(new Error("Network dropped"))
        .mockResolvedValueOnce(uploadedAttachment);
      const onSubmitMessage = vi
        .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
        .mockResolvedValue(undefined);
      const providers = [makeClaudeProvider()];
      const textareaRef = createRef<HTMLTextAreaElement>();

      useCockpitStore.setState({ providers, uploadAttachment });

      act(() => {
        root.render(
          <Composer
            draftKey="thread-retry"
            threadId="thread-retry"
            providers={providers}
            modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
            runtimeMode="auto"
            interactionMode="default"
            hasActiveRun={false}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onChangeInteractionMode={vi.fn()}
            onSubmitMessage={onSubmitMessage}
          />,
        );
      });

      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const file = new File(["trace-bytes!"], "error-trace.png", { type: "image/png" });
      Object.defineProperty(fileInput, "files", { value: [file], configurable: true });

      await act(async () => {
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
      });

      const failedChip = container.querySelector('[data-attachment-status="failed"]');
      expect(failedChip).not.toBeNull();
      const retryBtn = findButtonByText(failedChip!, "Retry");
      const removeBtn = findButtonByText(failedChip!, "Remove");
      expect(retryBtn).toBeDefined();
      expect(removeBtn).toBeDefined();

      // Click Retry -> re-uploads the exact original File and moves it into draft attachments.
      await act(async () => {
        retryBtn!.click();
        await Promise.resolve();
      });

      expect(uploadAttachment).toHaveBeenCalledTimes(2);
      expect(uploadAttachment).toHaveBeenLastCalledWith("thread-retry", file);
      expect(container.querySelector('[data-attachment-status="failed"]')).toBeNull();
      expect(container.querySelector('[data-attachment-status="ready"]')).not.toBeNull();

      const sendBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Send message (Enter)"]',
      )!;
      expect(sendBtn.disabled).toBe(false);
      await act(async () => {
        sendBtn.click();
        await Promise.resolve();
      });

      expect(onSubmitMessage).toHaveBeenCalledTimes(1);
      expect(onSubmitMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          attachments: [uploadedAttachment],
        }),
      );
    });

    it("persists pending and failed uploads in cockpitStore across unmount/remount and keeps Enter/Send blocked until settled", async () => {
      let resolveUpload: ((attachment: WireChatAttachment) => void) | null = null;
      const uploadAttachment = vi.fn(
        () =>
          new Promise<WireChatAttachment>((resolve) => {
            resolveUpload = resolve;
          }),
      );
      const onSubmitMessage = vi
        .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
        .mockResolvedValue(undefined);
      const providers = [makeClaudeProvider()];
      const textareaRef = createRef<HTMLTextAreaElement>();

      useCockpitStore.setState({ providers, uploadAttachment });

      const renderComposer = () => (
        <Composer
          draftKey="thread-unmount-upload"
          threadId="thread-unmount-upload"
          providers={providers}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          runtimeMode="auto"
          interactionMode="default"
          hasActiveRun={false}
          textareaRef={textareaRef}
          onChangeModelSelection={vi.fn()}
          onChangeInteractionMode={vi.fn()}
          onSubmitMessage={onSubmitMessage}
        />
      );

      act(() => {
        root.render(renderComposer());
      });

      const textareaBefore = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textareaBefore, "Check after compare round-trip");
      });

      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const file = new File(["png-bytes"], "roundtrip.png", { type: "image/png" });
      Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
      act(() => {
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      });

      expect(container.textContent).toContain("Uploading image...");

      // Unmount Composer (e.g. switch to Compare or quarter-tile Inspector) while upload is in flight.
      act(() => {
        root.render(<div>Compare panel open</div>);
      });
      expect(container.querySelector("textarea")).toBeNull();

      // Remount Composer -> upload chip, status, and submit guard MUST still be active!
      act(() => {
        root.render(renderComposer());
      });

      expect(container.textContent).toContain("Uploading image...");
      expect(container.querySelector('[data-attachment-status="uploading"]')).not.toBeNull();
      const sendBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Send message (Enter)"]',
      )!;
      expect(sendBtn.disabled).toBe(true);

      const textareaAfter = container.querySelector<HTMLTextAreaElement>("textarea")!;
      await act(async () => {
        textareaAfter.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        sendBtn.click();
        await Promise.resolve();
      });
      expect(onSubmitMessage).not.toHaveBeenCalled();

      const uploadedAttachment: WireChatAttachment = {
        type: "image",
        id: "att-roundtrip-1",
        name: "roundtrip.png",
        mimeType: "image/png",
        sizeBytes: 9,
      };
      await act(async () => {
        resolveUpload!(uploadedAttachment);
        await Promise.resolve();
      });

      expect(container.textContent).not.toContain("Uploading image...");
      expect(container.querySelector('[data-attachment-status="ready"]')).not.toBeNull();
      expect(sendBtn.disabled).toBe(false);

      await act(async () => {
        textareaAfter.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });

      expect(onSubmitMessage).toHaveBeenCalledTimes(1);
      expect(onSubmitMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "Check after compare round-trip",
          attachments: [uploadedAttachment],
        }),
      );
    });
  });

  describe("QueueTray bounded collapsible queue", () => {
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
          threadId: "thread-1",
          projection,
        },
      });

      act(() => {
        root.render(<QueueTray threadId="thread-1" />);
      });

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
  });

  describe("NewThreadDraft defaults, A->B project switching, and existing_worktree guard", () => {
    it("respects late-arriving settings.defaultRuntimeMode = 'approval-required' in both displayed mode and launchThread payload", async () => {
      const launchThread = vi.fn().mockResolvedValue({
        sequence: 1,
        threadId: "thread-new",
        runId: "run-1",
      });
      const providers = [makeClaudeProvider()];
      const shell = {
        ...createInitialShellState(),
        projectsById: {
          "proj-a": makeProject("proj-a", "Alpha Repo", "/home/dev/alpha"),
        },
      };
      const textareaRef = createRef<HTMLTextAreaElement>();

      // Start with settings = null (late-arriving server settings).
      useCockpitStore.setState({
        shell,
        providers,
        settings: null,
        launchThread,
      });

      act(() => {
        root.render(
          <NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={textareaRef} />,
        );
      });

      // Default before settings arrive must be "auto" AND launch must be blocked while hydrating settings.
      const permBefore = container.querySelector("[data-runtime-mode]");
      expect(permBefore?.getAttribute("data-runtime-mode")).toBe("auto");
      expect(container.textContent).toContain("Loading workspace settings...");

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "Audit permissions before writing");
      });
      const sendBeforeHydration = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Send message (Enter)"]',
      )!;
      expect(sendBeforeHydration.disabled).toBe(true);
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        sendBeforeHydration.click();
        await Promise.resolve();
      });
      expect(launchThread).not.toHaveBeenCalled();

      // Late-arriving settings set machine "full-access" but project override "approval-required" MUST win.
      act(() => {
        useCockpitStore.setState({
          settings: {
            defaultRuntimeMode: "full-access",
            projectSettingsOverrides: {
              "proj-a": {
                defaultRuntimeMode: "approval-required",
              },
            },
          } as unknown as WireServerSettings,
        });
      });

      expect(container.textContent).not.toContain("Loading workspace settings...");
      const permAfter = container.querySelector("[data-runtime-mode]");
      expect(permAfter?.getAttribute("data-runtime-mode")).toBe("approval-required");
      expect(permAfter?.textContent).toContain("Ask Always");

      // Launch thread -> payload uses project "approval-required" (never machine "full-access").
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });

      expect(launchThread).toHaveBeenCalledTimes(1);
      expect(launchThread).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-a",
          runtimeMode: "approval-required",
        }),
      );
    });

    it("switches target project immediately when preferredProjectId changes from Project A to Project B and never revives stale C on A->C->B->A", async () => {
      const launchThread = vi.fn().mockResolvedValue({
        sequence: 1,
        threadId: "thread-a-return",
        runId: "run-1",
      });
      const openAddProjectModal = vi.fn();
      const onOpenNav = vi.fn();
      const selectThread = vi.fn();
      const providers = [makeClaudeProvider()];
      const shell = {
        ...createInitialShellState(),
        projectsById: {
          "proj-a": makeProject("proj-a", "Project Alpha", "/home/dev/alpha"),
          "proj-b": makeProject("proj-b", "Project Beta", "/home/dev/beta"),
          "proj-c": makeProject("proj-c", "Project Gamma", "/home/dev/gamma"),
        },
        threadsById: {
          "t-b1": makeProjectThread("t-b1", "proj-b", "Beta Thread One", "2026-11-27T11:00:00Z"),
          "t-b2": makeProjectThread("t-b2", "proj-b", "Beta Thread Two", "2026-11-27T10:30:00Z"),
        },
      };
      const textareaRef = createRef<HTMLTextAreaElement>();

      useCockpitStore.setState({
        shell,
        providers,
        settings: { defaultRuntimeMode: "auto" } as unknown as WireServerSettings,
        launchThread,
        openAddProjectModal,
        selectThread,
      });

      act(() => {
        root.render(
          <NewThreadDraft
            preferredProjectId="proj-a"
            preferredProjectNonce={0}
            composerTextareaRef={textareaRef}
            showNavToggle={true}
            onOpenNav={onOpenNav}
          />,
        );
      });

      // Nav toggle button renders when showNavToggle is true.
      const navToggle = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open navigation"]',
      );
      expect(navToggle).not.toBeNull();
      act(() => {
        navToggle!.click();
      });
      expect(onOpenNav).toHaveBeenCalledTimes(1);

      // User manually picks Project Gamma via ProjectSwitcher while preferredProjectId is proj-a.
      const switcherTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Project:"]',
      )!;
      expect(switcherTrigger.textContent).toContain("Project Alpha");
      act(() => {
        switcherTrigger.click();
      });
      const gammaOption = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
      ).find((btn) => btn.textContent?.includes("Project Gamma"))!;
      act(() => {
        gammaOption.click();
      });
      expect(switcherTrigger.textContent).toContain("Project Gamma");

      // Now preferredProjectId switches to Project Beta (nonce 1) -> must NOT stay stuck on Alpha or Gamma!
      act(() => {
        root.render(
          <NewThreadDraft
            preferredProjectId="proj-b"
            preferredProjectNonce={1}
            composerTextareaRef={textareaRef}
            showNavToggle={true}
            onOpenNav={onOpenNav}
          />,
        );
      });

      const updatedTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Project:"]',
      )!;
      expect(updatedTrigger.textContent).toContain("Project Beta");
      expect(container.textContent).toContain("Beta Thread One");
      expect(container.textContent).toContain("Beta Thread Two");

      // Returning to Project Alpha (nonce 2) MUST launch in Alpha, NEVER reviving stale Gamma!
      act(() => {
        root.render(
          <NewThreadDraft
            preferredProjectId="proj-a"
            preferredProjectNonce={2}
            composerTextareaRef={textareaRef}
            showNavToggle={true}
            onOpenNav={onOpenNav}
          />,
        );
      });

      const returnedTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Project:"]',
      )!;
      expect(returnedTrigger.textContent).toContain("Project Alpha");

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "Work on Alpha");
      });
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });

      expect(launchThread).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-a",
        }),
      );
    });

    it("applies defaultThreadEnvMode='worktree' and newWorktreesStartFromOrigin=false to untouched drafts and falls back when project default provider is disabled", async () => {
      const launchThread = vi.fn().mockResolvedValue({
        sequence: 1,
        threadId: "thread-wt",
        runId: "run-1",
      });
      const disabledAntigravity: WireProviderStatus = {
        instanceId: "antigravity",
        driver: "antigravity",
        displayName: "Gemini",
        enabled: false,
        installed: true,
        version: "1.0.0",
        status: "disabled",
        auth: { status: "authenticated" },
        checkedAt: T0,
        models: [
          {
            slug: "gemini-3.5-pro",
            name: "Gemini 3.5 Pro",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      };
      const providers = [disabledAntigravity, makeClaudeProvider()];
      const shell = {
        ...createInitialShellState(),
        projectsById: {
          "proj-wt": {
            ...makeProject("proj-wt", "Worktree Repo", "/home/dev/wt"),
            defaultModelSelection: { instanceId: "antigravity", model: "gemini-3.5-pro" },
          },
          "proj-local": {
            ...makeProject("proj-local", "Local Repo", "/home/dev/local"),
            defaultThreadEnvMode: "local" as const,
          },
        },
      };
      const textareaRef = createRef<HTMLTextAreaElement>();

      useCockpitStore.setState({
        shell,
        providers,
        settings: {
          defaultRuntimeMode: "auto",
          defaultThreadEnvMode: "worktree",
          newWorktreesStartFromOrigin: false,
        } as unknown as WireServerSettings,
        launchThread,
      });

      act(() => {
        root.render(
          <NewThreadDraft preferredProjectId="proj-wt" composerTextareaRef={textareaRef} />,
        );
      });

      expect(findButtonByText(container, "Worktree ·")).toBeDefined();

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "Launch in default worktree");
      });
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });

      expect(launchThread).toHaveBeenCalledTimes(1);
      expect(launchThread).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-wt",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          workspaceStrategy: expect.objectContaining({
            type: "worktree",
            startFromOrigin: false,
          }),
        }),
      );

      // Switching to a project with defaultThreadEnvMode="local" resets strategy to Project root.
      act(() => {
        root.render(
          <NewThreadDraft
            preferredProjectId="proj-local"
            preferredProjectNonce={1}
            composerTextareaRef={textareaRef}
          />,
        );
      });
      expect(findButtonByText(container, "Project root")).toBeDefined();
    });

    it("blocks launch and shows inline hint when 'existing_worktree' is selected with no worktree path", async () => {
      const launchThread = vi.fn().mockResolvedValue({
        sequence: 1,
        threadId: "thread-x",
        runId: "run-1",
      });
      const listVcsRefs = vi.fn().mockResolvedValue({
        refs: [
          {
            name: "main",
            isDefault: true,
            isRemote: false,
            remoteName: null,
            worktreePath: null,
          },
        ],
        isRepo: true,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 1,
      });
      const providers = [makeClaudeProvider()];
      const shell = {
        ...createInitialShellState(),
        projectsById: {
          "proj-a": makeProject("proj-a", "Alpha Repo", "/home/dev/alpha"),
        },
      };
      const textareaRef = createRef<HTMLTextAreaElement>();

      useCockpitStore.setState({
        shell,
        providers,
        settings: { defaultRuntimeMode: "auto" } as unknown as WireServerSettings,
        launchThread,
        listVcsRefs,
      });

      act(() => {
        root.render(
          <NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={textareaRef} />,
        );
      });

      const workspaceBtn = findButtonByText(container, "Project root")!;
      await act(async () => {
        workspaceBtn.click();
        await Promise.resolve();
      });

      const existingBtn = findButtonByText(container, "Existing")!;
      act(() => {
        existingBtn.click();
      });

      expect(container.textContent).toContain(
        "Select an existing worktree or switch workspace strategy.",
      );

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "Should be blocked without worktree path");
      });

      const sendBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Send message (Enter)"]',
      )!;
      expect(sendBtn.disabled).toBe(true);

      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        sendBtn.click();
        await Promise.resolve();
      });

      expect(launchThread).not.toHaveBeenCalled();
    });
  });

  describe("NeedsYouTray targeted request focus", () => {
    it("focuses the exact targeted child request card (request 2, not request 1) and scrolls it into view", async () => {
      const getTurnItem = vi.fn().mockImplementation(async (targetThreadId: string) => ({
        item: {
          id: `turn-item:runtime-request:req-${targetThreadId}`,
          type: "approval_request" as const,
          threadId: targetThreadId,
          runId: `run-${targetThreadId}`,
          nodeId: `node-${targetThreadId}`,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting" as const,
          title: `Approve action for ${targetThreadId}`,
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId:
            targetThreadId === "child-1"
              ? "req-1"
              : targetThreadId === "child-2"
                ? "req-2"
                : "req-3",
          requestKind: "command" as const,
          prompt: `echo ${targetThreadId}`,
        },
      }));

      const shell = {
        ...createInitialShellState(),
        threadsById: {
          "thread-1": makeRootShellThread("thread-1"),
          "child-1": makeChildPendingThread("child-1", "Worker 1", "req-1", "2026-11-27T10:00:01Z"),
          "child-2": makeChildPendingThread("child-2", "Worker 2", "req-2", "2026-11-27T10:00:02Z"),
          "child-3": makeChildPendingThread("child-3", "Worker 3", "req-3", "2026-11-27T10:00:03Z"),
        },
      };

      useCockpitStore.setState({
        activeThreadId: "thread-1",
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-1",
          projection: makeBaseProjection("thread-1"),
        },
        shell,
        getTurnItem,
      });

      await act(async () => {
        root.render(<NeedsYouTray threadId="thread-1" />);
        await Promise.resolve();
        await Promise.resolve();
      });

      const cards = Array.from(
        container.querySelectorAll<HTMLElement>('[data-needs-you-card="true"]'),
      );
      expect(cards).toHaveLength(3);

      const card1 = container.querySelector<HTMLElement>('[data-request-id="req-1"]')!;
      const card2 = container.querySelector<HTMLElement>('[data-request-id="req-2"]')!;
      const card3 = container.querySelector<HTMLElement>('[data-request-id="req-3"]')!;
      const scrollSpy2 = vi.fn();
      card2.scrollIntoView = scrollSpy2;

      // Collapse the tray first to verify targeted focus auto-expands AND focuses request 2.
      const collapseBtn = container.querySelector<HTMLButtonElement>(
        'button[data-tray-collapse="true"]',
      )!;
      act(() => {
        collapseBtn.click();
      });
      expect(collapseBtn.getAttribute("aria-expanded")).toBe("false");

      // Re-attach scrollIntoView spy via HTMLElement prototype to observe newly-mounted card 2.
      const protoScrollSpy = vi.fn();
      const origScrollIntoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = protoScrollSpy;
      try {
        act(() => {
          useCockpitStore.getState().requestFocusNeedsYou({
            childKey: "child-2",
            requestId: "req-2",
          });
        });

        expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");
        const expandedCard1 = container.querySelector<HTMLElement>('[data-request-id="req-1"]')!;
        const expandedCard2 = container.querySelector<HTMLElement>('[data-request-id="req-2"]')!;
        const expandedCard3 = container.querySelector<HTMLElement>('[data-request-id="req-3"]')!;

        expect(expandedCard2.contains(document.activeElement)).toBe(true);
        expect(expandedCard1.contains(document.activeElement)).toBe(false);
        expect(expandedCard3.contains(document.activeElement)).toBe(false);
        expect(document.activeElement).toBe(expandedCard2);
        expect(protoScrollSpy).toHaveBeenCalled();

        // Now target request 3 by childKey only (requestId: null) while already expanded.
        act(() => {
          useCockpitStore.getState().requestFocusNeedsYou({
            childKey: "child-3",
            requestId: null,
          });
        });

        expect(expandedCard3.contains(document.activeElement)).toBe(true);
        expect(expandedCard1.contains(document.activeElement)).toBe(false);
        expect(expandedCard2.contains(document.activeElement)).toBe(false);
      } finally {
        Element.prototype.scrollIntoView = origScrollIntoView;
      }

      // Silence unused local assertions check.
      expect(card1).toBeDefined();
      expect(card3).toBeDefined();
      expect(scrollSpy2).not.toHaveBeenCalled();
    });
  });

  describe("Final Council polish: hydration gate, failed upload send lock, and trunk worktree baseRef", () => {
    it("keeps launch blocked while settings === null even if user re-selects Auto in Permissions", async () => {
      const launchThread = vi.fn().mockResolvedValue({ threadId: "thread-blocked" });
      const providers = [makeClaudeProvider()];
      const shell = {
        ...createInitialShellState(),
        projectsById: {
          "proj-a": makeProject("proj-a", "Alpha Repo", "/home/dev/alpha"),
        },
      };
      const textareaRef = createRef<HTMLTextAreaElement>();

      useCockpitStore.setState({
        shell,
        providers,
        settings: null,
        launchThread,
      });

      act(() => {
        root.render(
          <NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={textareaRef} />,
        );
      });

      const permBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Permissions:"]',
      )!;
      act(() => {
        permBtn.click();
      });
      const autoOption = findButtonByText(container, "Auto")!;
      act(() => {
        autoOption.click();
      });

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "Attempt launch before settings hydrate");
      });
      const sendBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Send message (Enter)"]',
      )!;
      expect(sendBtn.disabled).toBe(true);

      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        sendBtn.click();
        await Promise.resolve();
      });
      expect(launchThread).not.toHaveBeenCalled();
    });

    it("keeps Send and Enter blocked after unmount/remount while a failed upload chip remains unresolved", async () => {
      const uploadAttachment = vi.fn().mockRejectedValue(new Error("Upload failed"));
      const onSubmitMessage = vi.fn().mockResolvedValue(undefined);
      const textareaRef = createRef<HTMLTextAreaElement>();

      useCockpitStore.setState({ uploadAttachment });

      act(() => {
        root.render(
          <Composer
            draftKey="thread-failed-upload"
            threadId="thread-failed-upload"
            providers={[]}
            modelSelection={null}
            interactionMode="default"
            hasActiveRun={false}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onSubmitMessage={onSubmitMessage}
          />,
        );
      });

      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const file = new File(["png"], "broken.png", { type: "image/png" });
      await act(async () => {
        Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });

      // Unmount and remount Composer (e.g. Compare or Inspector switch).
      act(() => {
        root.render(<div />);
      });
      act(() => {
        root.render(
          <Composer
            draftKey="thread-failed-upload"
            threadId="thread-failed-upload"
            providers={[]}
            modelSelection={null}
            interactionMode="default"
            hasActiveRun={false}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onSubmitMessage={onSubmitMessage}
          />,
        );
      });

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "Should wait for failed upload resolution");
      });

      const sendBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Send message (Enter)"]',
      )!;
      expect(sendBtn.disabled).toBe(true);
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        sendBtn.click();
        await Promise.resolve();
      });
      expect(onSubmitMessage).not.toHaveBeenCalled();

      // Removing the failed chip unblocks submission.
      const removeBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove failed upload broken.png"]',
      )!;
      act(() => {
        removeBtn.click();
      });
      expect(sendBtn.disabled).toBe(false);
    });

    it("resolves untouched worktree default baseRef to trunk without opening the workspace menu", async () => {
      const launchThread = vi.fn().mockResolvedValue({ threadId: "thread-trunk" });
      const listVcsRefs = vi.fn().mockResolvedValue({
        refs: [
          {
            name: "trunk",
            isDefault: true,
            isCurrent: true,
            isRemote: false,
            worktreePath: null,
          },
        ],
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 1,
      });
      const providers = [makeClaudeProvider()];
      const shell = {
        ...createInitialShellState(),
        projectsById: {
          "proj-trunk": makeProject("proj-trunk", "Trunk Repo", "/home/dev/trunk-repo"),
        },
      };
      const textareaRef = createRef<HTMLTextAreaElement>();

      useCockpitStore.setState({
        shell,
        providers,
        settings: {
          defaultRuntimeMode: "auto",
          defaultThreadEnvMode: "worktree",
          newWorktreesStartFromOrigin: false,
        } as unknown as WireServerSettings,
        launchThread,
        listVcsRefs,
      });

      await act(async () => {
        root.render(
          <NewThreadDraft preferredProjectId="proj-trunk" composerTextareaRef={textareaRef} />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "Launch untouched worktree on trunk");
      });
      const sendBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Send message (Enter)"]',
      )!;
      await act(async () => {
        sendBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(launchThread).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceStrategy: expect.objectContaining({
            type: "worktree",
            baseRef: "trunk",
            startFromOrigin: false,
          }),
        }),
      );
    });

    it("derives local trunk baseRef when refs arrive before settings hydrate with newWorktreesStartFromOrigin=false", async () => {
      const launchThread = vi.fn().mockResolvedValue({ threadId: "thread-trunk-late-settings" });
      const listVcsRefs = vi.fn().mockResolvedValue({
        refs: [
          {
            name: "origin/trunk",
            isDefault: true,
            isCurrent: false,
            isRemote: true,
            remoteName: "origin",
            worktreePath: null,
          },
          {
            name: "trunk",
            isDefault: true,
            isCurrent: true,
            isRemote: false,
            remoteName: null,
            worktreePath: null,
          },
        ],
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: 2,
      });
      const providers = [makeClaudeProvider()];
      const shell = {
        ...createInitialShellState(),
        projectsById: {
          "proj-trunk-late": {
            ...makeProject("proj-trunk-late", "Trunk Late Repo", "/home/dev/trunk-late"),
            defaultThreadEnvMode: "worktree" as const,
          },
        },
      };
      const textareaRef = createRef<HTMLTextAreaElement>();

      // Start with settings === null so refs hydrate BEFORE settings arrive.
      useCockpitStore.setState({
        shell,
        providers,
        settings: null,
        launchThread,
        listVcsRefs,
      });

      await act(async () => {
        root.render(
          <NewThreadDraft preferredProjectId="proj-trunk-late" composerTextareaRef={textareaRef} />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listVcsRefs).toHaveBeenCalledTimes(1);

      // Now settings hydrate with newWorktreesStartFromOrigin: false.
      await act(async () => {
        useCockpitStore.setState({
          settings: {
            defaultRuntimeMode: "auto",
            defaultThreadEnvMode: "worktree",
            newWorktreesStartFromOrigin: false,
          } as unknown as WireServerSettings,
        });
        await Promise.resolve();
      });

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "Launch local trunk after settings hydrate");
      });
      const sendBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Send message (Enter)"]',
      )!;
      await act(async () => {
        sendBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(launchThread).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceStrategy: expect.objectContaining({
            type: "worktree",
            baseRef: "trunk",
            startFromOrigin: false,
          }),
        }),
      );
    });
  });

  describe("v1.2 Floating Composer, Quota Whisper, and Editorial NewThreadDraft", () => {
    it("shows above-composer active status strip, circular Stop CTA when empty, Steer+Queue when typing, warning-only quota whisper, and hides default PermissionsPill on active threads", () => {
      const onStopActiveRun = vi.fn();
      const healthyClaude: WireProviderStatus = {
        ...makeClaudeProvider(),
        usageLimits: {
          checkedAt: T0,
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 30,
              resetsAt: "2026-11-30T10:00:00.000Z",
              windowDurationMins: 10080,
            },
          ],
        },
      };
      const warningClaude: WireProviderStatus = {
        ...makeClaudeProvider(),
        usageLimits: {
          checkedAt: T0,
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 86,
              resetsAt: "2026-12-03T10:00:00.000Z",
              windowDurationMins: 10080,
            },
          ],
        },
      };

      const runningRun: WireOrchestrationV2Run = {
        id: "run-live-1",
        threadId: "thread-live",
        ordinal: 1,
        providerInstanceId: "claudeAgent",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
        providerThreadId: null,
        userMessageId: "msg-live-1",
        rootNodeId: "node-live-1",
        activeAttemptId: "att-live-1",
        status: "running",
        requestedAt: T0,
        startedAt: T0,
        completedAt: null,
        contextHandoffId: null,
      };
      const readActivityItemType = vi.fn(() => "command_execution" as const);
      const projection: WireOrchestrationV2ThreadProjection = {
        ...makeBaseProjection("thread-live"),
        runs: [runningRun],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: "thread-live",
            sourceItemId: "item-cmd-1",
            item: {
              id: "item-cmd-1",
              threadId: "thread-live",
              runId: "run-live-1",
              nodeId: "node-live-1",
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              get type() {
                return readActivityItemType();
              },
              status: "running",
              title: "Running unit tests",
              input: "vp test run",
              startedAt: T0,
              completedAt: null,
              updatedAt: T0,
            },
          },
        ],
      };

      useCockpitStore.setState({
        providers: [healthyClaude],
        settings: { defaultRuntimeMode: "auto" } as unknown as WireServerSettings,
        activeThreadId: "thread-live",
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-live",
          projection,
        },
      });

      const textareaRef = createRef<HTMLTextAreaElement>();
      act(() => {
        root.render(
          <Composer
            draftKey="thread-live"
            threadId="thread-live"
            providers={[healthyClaude]}
            modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
            runtimeMode="auto"
            interactionMode="default"
            hasActiveRun={true}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onChangeRuntimeMode={vi.fn()}
            onChangeInteractionMode={vi.fn()}
            onSubmitMessage={vi.fn().mockResolvedValue(undefined)}
            onStopActiveRun={onStopActiveRun}
          />,
        );
      });

      // Above-composer status strip displays latest activity and circular red Stop CTA when draft is empty.
      expect(container.textContent).toContain("Running unit tests");
      expect(readActivityItemType).toHaveBeenCalled();
      readActivityItemType.mockClear();
      const stopBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop active run"]',
      );
      expect(stopBtn).not.toBeNull();
      expect(container.querySelector('button[aria-label="Queue message (Enter)"]')).toBeNull();
      // Healthy quota does NOT whisper in composer toolbar; default runtimeMode renders compact Shield icon trigger.
      expect(container.textContent).not.toContain("7d 70%");
      const compactPermBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Permissions: Auto"]',
      );
      expect(compactPermBtn).not.toBeNull();
      expect(compactPermBtn?.getAttribute("data-permissions-compact")).toBe("true");
      expect(compactPermBtn?.textContent?.trim()).toBe("");

      act(() => {
        stopBtn!.click();
      });
      expect(onStopActiveRun).toHaveBeenCalledTimes(1);

      // Typing switches bottom CTA to Steer + Queue and moves quiet Stop to status strip; warning quota whispers; overridden runtimeMode shows PermissionsPill.
      act(() => {
        root.render(
          <Composer
            draftKey="thread-live"
            threadId="thread-live"
            providers={[warningClaude]}
            modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
            runtimeMode="full-access"
            interactionMode="default"
            hasActiveRun={true}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onChangeRuntimeMode={vi.fn()}
            onChangeInteractionMode={vi.fn()}
            onSubmitMessage={vi.fn().mockResolvedValue(undefined)}
            onStopActiveRun={onStopActiveRun}
          />,
        );
      });
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "Follow up check");
      });

      expect(readActivityItemType).not.toHaveBeenCalled();
      expect(container.textContent).toContain("7d 14%");
      const fullAccessPermBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Permissions: Full Access"]',
      );
      expect(fullAccessPermBtn).not.toBeNull();
      expect(fullAccessPermBtn?.getAttribute("data-permissions-compact")).toBeNull();
      expect(fullAccessPermBtn?.className).toContain("bg-[var(--status-needs-you-surface)]");
      expect(
        container.querySelector('button[aria-label="Steer active run (Ctrl+Enter)"]'),
      ).not.toBeNull();
      const queueBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Queue message (Enter)"]',
      );
      expect(queueBtn).not.toBeNull();
      expect(queueBtn?.textContent).toContain("Queue");
      expect(container.querySelector('button[aria-label="Stop active run"]')).not.toBeNull();
    });

    it("renders subagent-aware waiting label without a duplicate Fleet chip, filters unavailable built-in slash commands, and supports drag-and-drop image upload with thumbnails", async () => {
      const setFleetRailOpen = vi.fn();
      const inspectSubagent = vi.fn();
      const uploadedAttachment: WireChatAttachment = {
        type: "image",
        id: "att-drop-1",
        name: "dropped.png",
        mimeType: "image/png",
        sizeBytes: 2048,
      };
      const uploadAttachment = vi.fn().mockResolvedValue(uploadedAttachment);
      const providers: WireProviderStatus[] = [
        {
          ...makeClaudeProvider(),
          slashCommands: [{ name: "review", description: "Review diff", input: { hint: "<pr>" } }],
        },
      ];

      const waitingRun: WireOrchestrationV2Run = {
        id: "run-wait-1",
        threadId: "thread-wait",
        ordinal: 1,
        providerInstanceId: "claudeAgent",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
        providerThreadId: null,
        userMessageId: "msg-1",
        rootNodeId: "node-1",
        activeAttemptId: "att-1",
        status: "waiting",
        requestedAt: T0,
        startedAt: T0,
        completedAt: null,
        contextHandoffId: null,
      };

      const makeAgentEntry = (
        key: string,
        subagentId: string,
        phase: "thinking" | "completed",
      ) => ({
        key,
        subagentId,
        owningThreadId: "thread-wait",
        parentThreadId: "thread-wait",
        childThreadId: key,
        origin: "app_owned" as const,
        waveId: "run-wait-1:wave-0",
        role: "worker",
        title: `Worker ${subagentId}`,
        providerDriver: "codex",
        providerInstanceId: "codex",
        model: "gpt-5.4",
        nativeSessionId: null,
        cwd: "/workspace/hobotnica",
        projectName: "Hobotnica",
        phase,
        activeToolName: null,
        currentActivityLabel: null,
        latestSnippet: null,
        workingSet: [],
        planProgress: null,
        tokenUsage: null,
        pendingActions: [],
        startedAtMs: Date.parse(T0),
        updatedAtMs: Date.parse(T0) + 1_000,
        completedAtMs: phase === "completed" ? Date.parse(T0) + 2_000 : null,
      });

      useCockpitStore.setState({
        providers,
        activeThreadId: "thread-wait",
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-wait",
          projection: { ...makeBaseProjection("thread-wait"), runs: [waitingRun] },
        },
        subagentTelemetryByKey: {
          "c-1": makeAgentEntry("c-1", "s-1", "thinking"),
          "c-2": makeAgentEntry("c-2", "s-2", "thinking"),
          "c-3": makeAgentEntry("c-3", "s-3", "completed"),
        },
        setFleetRailOpen,
        inspectSubagent,
        uploadAttachment,
      });

      const textareaRef = createRef<HTMLTextAreaElement>();
      act(() => {
        root.render(
          <Composer
            draftKey="thread-wait"
            threadId="thread-wait"
            providers={providers}
            modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
            runtimeMode="auto"
            interactionMode="default"
            hasActiveRun={true}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onSubmitMessage={vi.fn().mockResolvedValue(undefined)}
          />,
        );
      });

      expect(container.textContent).toContain("Waiting on 2 agents · 1 done");
      expect(container.textContent).not.toContain("Waiting for input...");
      // StreamHeader owns the subagent count, so the Composer status strip carries no duplicate chip.
      expect(container.querySelector('[data-composer-fleet-chip="true"]')).toBeNull();
      expect(container.textContent).not.toContain("2 subagents");
      expect(inspectSubagent).not.toHaveBeenCalled();
      expect(setFleetRailOpen).not.toHaveBeenCalled();

      // Slash menu hides /stop, /fork, /settle when handlers are undefined, and displays inputHint.
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "/");
      });
      const options = Array.from(container.querySelectorAll('[role="option"]')).map(
        (el) => el.textContent ?? "",
      );
      expect(options.some((text) => text.includes("/stop"))).toBe(false);
      expect(options.some((text) => text.includes("/fork"))).toBe(false);
      expect(options.some((text) => text.includes("/settle"))).toBe(false);
      expect(options.some((text) => text.includes("/review") && text.includes("<pr>"))).toBe(true);

      // Drag-and-drop image upload highlights card and attaches with thumbnail + formatted size.
      const card = container.querySelector<HTMLDivElement>('[data-composer-card="true"]')!;
      const file = new File([new Uint8Array(2048)], "dropped.png", { type: "image/png" });
      act(() => {
        const enterEvent = new Event("dragenter", { bubbles: true, cancelable: true });
        Object.defineProperty(enterEvent, "dataTransfer", {
          value: { types: ["Files"], files: [file] },
        });
        card.dispatchEvent(enterEvent);
      });
      expect(card.getAttribute("data-drag-over")).toBe("true");
      expect(container.textContent).toContain("Drop images to attach");

      await act(async () => {
        const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperty(dropEvent, "dataTransfer", {
          value: { types: ["Files"], files: [file] },
        });
        card.dispatchEvent(dropEvent);
        await Promise.resolve();
      });
      expect(uploadAttachment).toHaveBeenCalledWith("thread-wait", file);
      const readyChip = container.querySelector('[data-attachment-status="ready"]')!;
      expect(readyChip).not.toBeNull();
      expect(readyChip.textContent).toContain("2 KB");
      expect(readyChip.querySelector("[data-attachment-thumb]")).not.toBeNull();
    });

    it("renders editorial NewThreadDraft hero with inline ProjectSwitcher favicon and below-composer ContextStrip without repeating project chrome", () => {
      const providers = [makeClaudeProvider()];
      const shell = {
        ...createInitialShellState(),
        projectsById: {
          "proj-a": makeProject("proj-a", "Hobotnica", "/home/dev/git/hobotnica"),
        },
      };
      useCockpitStore.setState({
        shell,
        providers,
        settings: {
          defaultRuntimeMode: "auto",
          defaultThreadEnvMode: "local",
        } as unknown as WireServerSettings,
      });

      const textareaRef = createRef<HTMLTextAreaElement>();
      act(() => {
        root.render(
          <NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={textareaRef} />,
        );
      });

      expect(container.textContent).toContain("What should we build in");
      expect(container.textContent).not.toContain("New thread");
      expect(container.querySelector('[data-slot="project-favicon"]')).not.toBeNull();
      expect(container.querySelector('button[aria-label="Project: Hobotnica"]')).not.toBeNull();
      expect(container.querySelector('[data-runtime-mode="auto"]')).not.toBeNull();
    });
  });

  describe("Wave 3C zoom scrollbar hardening, QueueTray blank-text labels, and NeedsYouTray stepper keyboard navigation", () => {
    it("hardens Composer textarea and slash menu against phantom horizontal scrollbars and resets inline height on clear", () => {
      const providers = [makeClaudeProvider()];
      const textareaRef = createRef<HTMLTextAreaElement>();
      useCockpitStore.setState({ providers });

      act(() => {
        root.render(
          <Composer
            draftKey="thread-zoom"
            threadId="thread-zoom"
            providers={providers}
            modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
            runtimeMode="auto"
            interactionMode="default"
            hasActiveRun={false}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onSubmitMessage={vi.fn().mockResolvedValue(undefined)}
          />,
        );
      });

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      expect(textarea.className).toContain("min-w-0");
      expect(textarea.className).toContain("overflow-x-hidden");
      expect(textarea.className).toContain("overflow-y-auto");
      expect(textarea.className).toContain("break-words");

      act(() => {
        setNativeInputValue(textarea, "/");
      });
      const slashMenu = container.querySelector<HTMLDivElement>(
        '[role="listbox"][aria-label="Slash commands"]',
      )!;
      expect(slashMenu).not.toBeNull();
      expect(slashMenu.className).toContain("overflow-x-hidden");
      expect(slashMenu.className).toContain("overflow-y-auto");

      // Clearing draft resets any inline height set by fallback sizing.
      textarea.style.height = "140px";
      act(() => {
        setNativeInputValue(textarea, "");
      });
      expect(textarea.style.height).toBe("");
    });

    it("labels blank queued messages accurately for 0 attachments, images, and non-image files and hardens QueueTray scrollbars", () => {
      const makeQueuedRun = (
        id: string,
        ordinal: number,
        msgId: string,
      ): WireOrchestrationV2Run => ({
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

    it("supports ArrowRight, ArrowLeft, Home, and End keyboard navigation with roving tabIndex on NeedsYouTray stepper tablist", async () => {
      const projection: WireOrchestrationV2ThreadProjection = {
        ...makeBaseProjection("thread-1"),
        runtimeRequests: [
          {
            id: "req-root-1",
            nodeId: "node-1",
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "live", providerSessionId: "sess-1" },
            createdAt: T0,
            resolvedAt: null,
          },
        ],
        turnItems: [
          {
            id: "item-root-1",
            type: "approval_request",
            threadId: "thread-1",
            runId: "run-1",
            nodeId: "node-1",
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "waiting",
            title: "Root build command",
            startedAt: T0,
            completedAt: null,
            updatedAt: T0,
            requestId: "req-root-1",
            requestKind: "command",
            prompt: "vp test run",
          },
        ],
      };

      const shell = {
        ...createInitialShellState(),
        threadsById: {
          "thread-1": makeRootShellThread("thread-1"),
          "child-a": makeChildPendingThread("child-a", "Worker Alpha", "req-child-a", T0),
          "child-b": makeChildPendingThread("child-b", "Worker Beta", "req-child-b", T0),
        },
      };

      useCockpitStore.setState({
        shell,
        activeThreadId: "thread-1",
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-1",
          projection,
        },
        getTurnItem: vi.fn().mockResolvedValue({ item: null }),
      });

      await act(async () => {
        root.render(<NeedsYouTray threadId="thread-1" />);
        await Promise.resolve();
      });

      const tablist = container.querySelector<HTMLDivElement>(
        '[role="tablist"][aria-label="Pending actions"]',
      )!;
      expect(tablist).not.toBeNull();
      expect(tablist.className).toContain("overflow-x-auto");
      expect(tablist.className).toContain("overflow-y-hidden");

      const promptPre = container.querySelector("pre")!;
      expect(promptPre.className).toContain("overflow-x-hidden");
      expect(promptPre.className).toContain("overflow-y-auto");
      expect(promptPre.className).toContain("break-words");

      const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      expect(tabs).toHaveLength(3);
      expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
      expect(tabs[0]!.tabIndex).toBe(0);
      expect(tabs[1]!.tabIndex).toBe(-1);
      expect(tabs[2]!.tabIndex).toBe(-1);

      tabs[0]!.focus();
      act(() => {
        tabs[0]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
        );
      });
      expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
      expect(tabs[1]!.tabIndex).toBe(0);
      expect(tabs[0]!.tabIndex).toBe(-1);
      expect(document.activeElement).toBe(tabs[1]);

      act(() => {
        tabs[1]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
        );
      });
      expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs[2]);

      act(() => {
        tabs[2]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }),
        );
      });
      expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs[0]);

      act(() => {
        tabs[0]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
        );
      });
      expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs[2]);
    });
  });
});
