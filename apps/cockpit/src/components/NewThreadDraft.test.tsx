import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadLaunchResult,
  WireOrchestrationV2ThreadShell,
  WireProjectEnsureScratchResult,
  WireServerSettings,
  WireVcsListRefsResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Suspense, act, createRef, lazy } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import type { CockpitStoreState } from "../state/store/types.ts";
import type { NewThreadDraftProps } from "./NewThreadDraft.tsx";
import {
  makeClaudeProvider,
  useCockpitTestRoot,
  makeThreadShell,
} from "../testUtils/cockpitFixtures.ts";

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

describe("NewThreadDraft delayed lazy mount focus", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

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

  function clickSend() {
    const send = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Send message (Enter)"]',
    )!;
    expect(send.disabled).toBe(false);
    act(() => send.click());
  }

  function pickProject(label: string) {
    act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label^="Project:"]')!.click(),
    );
    const option = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((button) => button.textContent?.includes(label))!;
    act(() => option.click());
  }

  const launchSpy = () =>
    vi.fn<CockpitStoreState["launchThread"]>(
      async () => ({ threadId: "thread-new" }) as WireOrchestrationV2ThreadLaunchResult,
    );

  const submittedSource = { draft: { text: "Ship the fix", attachmentIds: [] } };

  it("binds the launch to the draft as submitted when it changes during a slow ref lookup", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
    const lookups: Array<(result: WireVcsListRefsResult) => void> = [];
    const listVcsRefs = vi.fn(
      () =>
        new Promise<WireVcsListRefsResult>((resolve) => {
          lookups.push(resolve);
        }),
    );
    const launchThread = launchSpy();
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-a": makeProject("proj-a", "Alpha Repo", "/home/dev/alpha") },
      },
      providers: [makeClaudeProvider()],
      settings: {
        defaultRuntimeMode: "auto",
        defaultThreadEnvMode: "worktree",
      } as unknown as WireServerSettings,
      listVcsRefs,
      launchThread,
    });
    useCockpitStore
      .getState()
      .updateThreadDraft("__draft__", () => ({ text: "  Ship the fix", attachments: [] }));
    act(() => {
      root.render(<NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={createRef()} />);
    });
    clickSend();
    // The mount lookup never settles, so the submit awaits its own lookup.
    expect(lookups).toHaveLength(2);
    act(() => {
      useCockpitStore
        .getState()
        .updateThreadDraft("__draft__", () => ({ text: "Next idea", attachments: [] }));
    });
    await act(async () => {
      lookups[1]!({
        refs: [
          { name: "main", isDefault: true, isRemote: false, remoteName: null, worktreePath: null },
        ],
        isRepo: true,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 1,
      } as unknown as WireVcsListRefsResult);
      await Promise.resolve();
    });
    expect(launchThread).toHaveBeenCalledTimes(1);
    expect(launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-a",
        initialMessage: expect.objectContaining({ text: "Ship the fix" }),
      }),
      { draft: { text: "  Ship the fix", attachmentIds: [] } },
    );
    expect(launchThread.mock.calls[0]![0]).not.toHaveProperty("draft");
    expect(useCockpitStore.getState().draftsByThreadId["__draft__"]?.text).toBe("Next idea");
  });

  it.each(["stays on Scratch", "picks Beta"])(
    "adopts a Scratch workspace created mid-launch only while the draft %s",
    async (choice) => {
      const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
      const scratch = Promise.withResolvers<WireProjectEnsureScratchResult>();
      const ensureScratchProject = vi.fn(() => scratch.promise);
      const launchThread = launchSpy();
      const register = vi.fn(useCockpitStore.getState().setNewThreadDraftProjectId);
      useCockpitStore.setState({
        shell: {
          ...createInitialShellState(),
          projectsById: { "proj-b": makeProject("proj-b", "Beta Repo", "/home/dev/beta") },
        },
        providers: [makeClaudeProvider()],
        settings: { defaultRuntimeMode: "auto" } as unknown as WireServerSettings,
        ensureScratchProject,
        launchThread,
        setNewThreadDraftProjectId: register,
      });
      useCockpitStore
        .getState()
        .updateThreadDraft("__draft__", () => ({ text: "Ship the fix", attachments: [] }));
      act(() => {
        root.render(
          <NewThreadDraft preferredProjectId="proj-b" composerTextareaRef={createRef()} />,
        );
      });
      pickProject("Scratch workspace");
      expect(register).toHaveBeenLastCalledWith(null);
      clickSend();
      expect(ensureScratchProject).toHaveBeenCalledTimes(1);
      if (choice === "picks Beta") pickProject("Beta Repo");
      await act(async () => {
        scratch.resolve({ projectId: "proj-scratch" });
        await Promise.resolve();
      });
      const trigger = container.querySelector('button[aria-label^="Project:"]')!;
      if (choice === "picks Beta") {
        expect(trigger.getAttribute("aria-label")).toContain("Beta Repo");
        expect(register).not.toHaveBeenCalledWith("proj-scratch");
        expect(register).toHaveBeenLastCalledWith("proj-b");
      } else {
        expect(trigger.getAttribute("aria-label")).not.toContain("Beta Repo");
        expect(register).toHaveBeenLastCalledWith("proj-scratch");
      }
      expect(launchThread).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "proj-scratch" }),
        submittedSource,
      );
    },
  );

  it("aligns topbar to --topbar-height with collapsed Needs-You badge, avoids duplicate PermissionsPill, shows no-provider settings banner, renders status dots on recent chips, and closes workspace popover on capture-phase Escape", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
    const openSettingsModal = vi.fn();

    const recentWorkingThread: WireOrchestrationV2ThreadShell = makeThreadShell("t-working", {
      title: "Build context popover",
      projectId: "proj-a",
      runtimeMode: "auto",
      branch: "main",
      latestRunId: "run-1",
      activeRunId: "run-1",
      status: "running",
      pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: T0 },
      itemCount: 1,
      visibleItemCount: 1,
    });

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
    expect(useCockpitStore.getState().attentionInboxOpen).toBe(true);
    expect(useCockpitStore.getState().activeThreadId).toBeNull();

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
