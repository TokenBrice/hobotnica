import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadLaunchResult,
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Suspense, act, createRef, lazy } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import type { NewThreadDraftProps } from "./NewThreadDraft.tsx";

const T0 = "2026-11-27T10:00:00.000Z";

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

describe("NewThreadDraft delayed lazy mount focus", () => {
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

  it("focuses the composer textarea once a delayed lazy NewThreadDraft chunk resolves with preferredProjectNonce > 0", async () => {
    const shell = {
      ...createInitialShellState(),
      projectsById: {
        "proj-a": makeProject("proj-a", "Alpha Repo", "/home/dev/alpha"),
        "proj-b": makeProject("proj-b", "Beta Repo", "/home/dev/beta"),
      },
    };
    useCockpitStore.setState({
      shell,
      providers: [makeClaudeProvider()],
      settings: { defaultRuntimeMode: "auto" } as unknown as WireServerSettings,
    });

    const otherButton = document.createElement("button");
    otherButton.textContent = "External trigger";
    document.body.appendChild(otherButton);
    otherButton.focus();
    expect(document.activeElement).toBe(otherButton);

    let resolveChunk!: (mod: {
      default: (props: NewThreadDraftProps) => React.JSX.Element;
    }) => void;
    const DelayedNewThreadDraft = lazy(
      () =>
        new Promise<{ default: (props: NewThreadDraftProps) => React.JSX.Element }>((resolve) => {
          resolveChunk = resolve;
        }),
    );

    const textareaRef = createRef<HTMLTextAreaElement>();

    try {
      // Mount while chunk is still pending: fallback renders and focus remains on the trigger.
      act(() => {
        root.render(
          <Suspense fallback={<div data-loading="true">Loading draft...</div>}>
            <DelayedNewThreadDraft
              preferredProjectId="proj-a"
              preferredProjectNonce={1}
              composerTextareaRef={textareaRef}
            />
          </Suspense>,
        );
      });
      expect(container.querySelector('[data-loading="true"]')).not.toBeNull();
      expect(container.querySelector("textarea")).toBeNull();
      expect(document.activeElement).toBe(otherButton);

      // Resolve the delayed lazy chunk -> NewThreadDraft mounts and focuses the composer textarea.
      const mod = await import("./NewThreadDraft.tsx");
      await act(async () => {
        resolveChunk({ default: mod.NewThreadDraft });
        await Promise.resolve();
        await Promise.resolve();
      });

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
      expect(textarea).not.toBeNull();
      expect(document.activeElement).toBe(textarea);

      // Re-rendering with the same nonce does NOT steal focus away from another focused control.
      otherButton.focus();
      expect(document.activeElement).toBe(otherButton);
      act(() => {
        root.render(
          <Suspense fallback={null}>
            <DelayedNewThreadDraft
              preferredProjectId="proj-a"
              preferredProjectNonce={1}
              composerTextareaRef={textareaRef}
            />
          </Suspense>,
        );
      });
      expect(document.activeElement).toBe(otherButton);

      // Incrementing preferredProjectNonce (e.g. clicking New Thread on Project B) focuses the textarea again.
      act(() => {
        root.render(
          <Suspense fallback={null}>
            <DelayedNewThreadDraft
              preferredProjectId="proj-b"
              preferredProjectNonce={2}
              composerTextareaRef={textareaRef}
            />
          </Suspense>,
        );
      });
      expect(document.activeElement).toBe(textarea);
    } finally {
      otherButton.remove();
    }
  });

  it("blocks a second launch on double-click and while the store is replaying a launch", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
    const launchResult = Promise.withResolvers<WireOrchestrationV2ThreadLaunchResult>();
    const launchThread = vi.fn(() => {
      useCockpitStore.setState({ launchingThreadId: "pending-thread" });
      return launchResult.promise;
    });
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-a": makeProject("proj-a", "Alpha Repo", "/home/dev/alpha") },
      },
      draftsByThreadId: { __draft__: { text: "Build launch recovery", attachments: [] } },
      providers: [makeClaudeProvider()],
      settings: { defaultRuntimeMode: "auto" } as unknown as WireServerSettings,
      launchingThreadId: "replayed-thread",
      launchThread,
    });
    const textareaRef = createRef<HTMLTextAreaElement>();
    act(() => {
      root.render(<NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={textareaRef} />);
    });
    const send = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Send message (Enter)"]',
    )!;
    expect(send.disabled).toBe(true);

    act(() => useCockpitStore.setState({ launchingThreadId: null }));
    expect(send.disabled).toBe(false);
    act(() => {
      send.click();
      send.click();
    });
    expect(launchThread).toHaveBeenCalledTimes(1);
    expect(send.disabled).toBe(true);
    await act(async () => {
      launchResult.reject(new Error("Reply lost"));
      useCockpitStore.setState({ launchingThreadId: null });
    });
    expect(send.disabled).toBe(false);
  });

  it("aligns topbar to --topbar-height with collapsed Needs-You badge, avoids duplicate PermissionsPill, shows no-provider settings banner, renders status dots on recent chips, and closes workspace popover on capture-phase Escape", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
    const openSettingsModal = vi.fn();
    const selectThread = vi.fn();
    const requestFocusNeedsYou = vi.fn();

    const recentWorkingThread: WireOrchestrationV2ThreadShell = {
      createdBy: "user",
      creationSource: "web",
      id: "t-working",
      projectId: "proj-a",
      title: "Build context popover",
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      runtimeMode: "auto",
      interactionMode: "default",
      branch: "main",
      worktreePath: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "t-working" },
      forkedFrom: null,
      activeProviderThreadId: null,
      latestRunId: "run-1",
      activeRunId: "run-1",
      status: "running",
      pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: T0 },
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 1,
      visibleItemCount: 1,
      createdAt: T0,
      updatedAt: T0,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    };

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        projectsById: {
          "proj-a": makeProject("proj-a", "Alpha Repo", "/home/dev/alpha"),
        },
        threadsById: {
          "t-working": recentWorkingThread,
        },
      },
      providers: [],
      settings: { defaultRuntimeMode: "auto" } as unknown as WireServerSettings,
      openSettingsModal,
      selectThread,
      requestFocusNeedsYou,
    });

    const textareaRef = createRef<HTMLTextAreaElement>();
    act(() => {
      root.render(
        <NewThreadDraft
          preferredProjectId="proj-a"
          composerTextareaRef={textareaRef}
          showNavToggle={true}
          isSidebarCollapsed={true}
          onOpenNav={vi.fn()}
        />,
      );
    });

    // Topbar height aligns to --topbar-height and renders collapsed Needs-You badge.
    const header = container.querySelector("header");
    expect(header?.className).toContain("h-[var(--topbar-height)]");
    const needsYouBadge = container.querySelector<HTMLButtonElement>(
      '[data-collapsed-needs-you-badge="true"]',
    );
    expect(needsYouBadge).not.toBeNull();
    act(() => {
      needsYouBadge!.click();
    });
    expect(selectThread).toHaveBeenCalledWith("t-working");
    expect(requestFocusNeedsYou).toHaveBeenCalledTimes(1);

    // Exactly ONE PermissionsPill (inside Composer, no duplicate below Composer).
    expect(container.querySelectorAll("[data-runtime-mode]")).toHaveLength(1);

    // Inline banner when no provider is configured opens Settings -> providers tab.
    const banner = container.querySelector('[data-no-provider-banner="true"]');
    expect(banner).not.toBeNull();
    const configureBtn = Array.from(banner!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Configure Provider in Settings"),
    )!;
    expect(configureBtn).toBeDefined();
    act(() => {
      configureBtn.click();
    });
    expect(openSettingsModal).toHaveBeenCalledWith("providers");

    // Recent thread chip displays 6px static status dot.
    expect(container.querySelector('[data-thread-status="approval"]')).not.toBeNull();

    // Workspace strategy popover closes on capture-phase Escape, stopping propagation & restoring trigger focus.
    const workspaceTrigger = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button"),
    ).find((btn) => btn.textContent?.includes("Project root"))!;
    act(() => {
      workspaceTrigger.click();
    });
    expect(
      container.querySelector('[role="dialog"][aria-label="Workspace strategy"]'),
    ).not.toBeNull();

    const bubbleSpy = vi.fn();
    window.addEventListener("keydown", bubbleSpy);
    try {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(
        container.querySelector('[role="dialog"][aria-label="Workspace strategy"]'),
      ).toBeNull();
      expect(document.activeElement).toBe(workspaceTrigger);
      expect(bubbleSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", bubbleSpy);
    }
  });
});
