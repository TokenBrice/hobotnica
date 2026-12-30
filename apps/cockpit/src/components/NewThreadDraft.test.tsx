import type {
  WireOrchestrationV2ThreadLaunchResult,
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireProjectEnsureScratchResult,
  WireServerSettings,
  WireTeamRoster,
  WireVcsListRefsResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Suspense, act, createRef, lazy } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import type { CockpitStoreState } from "../state/store/types.ts";
import type { NewThreadDraftProps } from "./NewThreadDraft.tsx";
import {
  findButtonByText,
  makeClaudeProvider,
  makeProject as makeProjectShell,
  makeThreadShell,
  setNativeValue,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";

const makeProject = (id: string, title: string, workspaceRoot: string) =>
  makeProjectShell({ id, title, workspaceRoot, defaultModelSelection: null });

const T0 = "2026-11-27T10:00:00.000Z";

function draftSource(text: string) {
  return { draft: { text, attachmentIds: [] } };
}

function makeProjectThread(
  id: string,
  projectId: string,
  title: string,
  updatedAt: string,
): WireOrchestrationV2ThreadShell {
  return makeThreadShell(id, {
    title: title,
    projectId,
    runtimeMode: "auto",
    branch: "main",
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: updatedAt,
    updatedAt,
  });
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
      globalNeedsYouCount: 1,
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
    expect(useCockpitStore.getState().activeLens).toBe("triage");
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

  it("renders Mission Launchpad hero, live git telemetry, and recent missions with Open beside without roster selection cards", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
    const listVcsRefs = vi.fn();
    const openThreadBeside = vi.fn();
    const selectThread = vi.fn();

    const councilRoster: WireTeamRoster = {
      id: "heavy-council",
      name: "Heavy Council",
      keywords: ["heavy council"],
      seats: [{ id: "s1", count: 3, target: { providerInstanceId: "claudeAgent" } }],
    };

    const threadA = makeThreadShell("t-a", {
      title: "Council V2 Observatory refactor",
      projectId: "proj-a",
      branch: "main",
      worktreePath: "/tmp/wt-a",
      updatedAt: "2026-11-27T10:05:00.000Z",
    });
    const threadB = makeThreadShell("t-b", {
      title: "Neural Grid capacity blades",
      projectId: "proj-a",
      branch: "feat/grid",
      worktreePath: "/tmp/wt-b",
      updatedAt: "2026-11-27T10:04:00.000Z",
    });

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        projectsById: {
          "proj-a": makeProject("proj-a", "Hobotnica", "/home/dev/hobotnica"),
        },
        threadsById: {
          "t-a": threadA,
          "t-b": threadB,
        },
      },
      providers: [makeClaudeProvider()],
      settings: {
        defaultRuntimeMode: "auto",
        teamRosters: [councilRoster],
      } as unknown as WireServerSettings,
      draftsByThreadId: { __draft__: { text: "heavy council Audit F2 tokens", attachments: [] } },
      listVcsRefs,
      openThreadBeside,
      selectThread,
    });

    act(() => {
      root.render(<NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={createRef()} />);
    });

    // Zero backend RPCs triggered for git telemetry in root mode.
    expect(listVcsRefs).not.toHaveBeenCalled();

    // Unbounded hero header + live git telemetry strip (no unverified worktree branch fallback).
    const title = container.querySelector(".hud-launchpad-title")!;
    expect(title.textContent).toContain("NEW MISSION");
    expect(title.textContent).toContain("Hobotnica");
    expect(container.querySelector("[data-launchpad-branch]")).toBeNull();
    expect(container.querySelector('[data-launchpad-worktree-count="2"]')?.textContent).toContain(
      "2 active worktrees",
    );

    // Team roster launch cards and armed launchpad badge are omitted from the New Mission screen.
    expect(container.querySelector("[data-launchpad-rosters]")).toBeNull();
    expect(container.querySelector("[data-roster-card]")).toBeNull();
    expect(container.querySelector("[data-launchpad-armed-badge]")).toBeNull();

    // Recent missions strip supports click-to-open and Open beside split-open.
    const recentRow = container.querySelector<HTMLElement>('[data-recent-mission="t-a"]')!;
    act(() => recentRow.querySelector<HTMLButtonElement>(".hud-launchpad-recent-open")!.click());
    expect(selectThread).toHaveBeenCalledWith("t-a");

    const openBesideBtn = container.querySelector<HTMLButtonElement>(
      'button[data-recent-open-beside="t-b"]',
    )!;
    expect(openBesideBtn.getAttribute("aria-label")).toBe(
      "Open Neural Grid capacity blades beside",
    );
    expect(openBesideBtn.getAttribute("title")).toBe("Open Neural Grid capacity blades beside");
    act(() => openBesideBtn.click());
    expect(openThreadBeside).toHaveBeenCalledWith("t-b");

    // Serbian Cyrillic localization renders cleanly on hero and recent missions.
    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(title.textContent).toContain("НОВА МИСИЈА");
      expect(container.querySelector(".hud-launchpad-recent-label")?.textContent).toBe(
        "НЕДАВНЕ МИСИЈЕ",
      );
      expect(openBesideBtn.getAttribute("aria-label")).toBe(
        "Отвори Neural Grid capacity blades поред",
      );
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
  });

  it("shows the current branch chip only from verified live VCS refs and provides accessible Recent Missions status text and forced-colors styling", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
    const listVcsRefs = vi
      .fn<CockpitStoreState["listVcsRefs"]>()
      .mockResolvedValueOnce({
        refs: [
          {
            name: "main",
            isDefault: true,
            current: false,
            isRemote: false,
            worktreePath: null,
          },
        ],
        isRepo: true,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 1,
      } as unknown as WireVcsListRefsResult)
      .mockResolvedValueOnce({
        refs: [
          {
            name: "main",
            isDefault: true,
            current: false,
            isRemote: false,
            worktreePath: null,
          },
          {
            name: "release/v2",
            isDefault: false,
            current: true,
            isRemote: false,
            worktreePath: "/home/dev/hobotnica",
          },
        ],
        isRepo: true,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 2,
      } as unknown as WireVcsListRefsResult);

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-a": makeProject("proj-a", "Hobotnica", "/home/dev/hobotnica") },
        threadsById: {
          "t-approval": makeThreadShell("t-approval", {
            title: "Approve deploy",
            projectId: "proj-a",
            branch: "feat/other-worktree",
            worktreePath: "/tmp/wt-other",
            status: "running",
            pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: T0 },
            updatedAt: "2026-11-27T10:05:00.000Z",
          }),
          "t-untitled": makeThreadShell("t-untitled", {
            title: "",
            projectId: "proj-a",
            branch: "feat/another-wt",
            worktreePath: "/tmp/wt-another",
            updatedAt: "2026-11-27T10:04:00.000Z",
          }),
        },
      },
      providers: [makeClaudeProvider()],
      settings: { defaultRuntimeMode: "auto" } as unknown as WireServerSettings,
      listVcsRefs,
    });

    act(() => {
      root.render(<NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={createRef()} />);
    });

    // Before refs load, another worktree's recent branch must NEVER appear as the current root branch.
    expect(container.querySelector("[data-launchpad-branch]")).toBeNull();

    // Open workspace menu -> refs load without a verified `current: true` ref -> still no current branch chip.
    const workspaceTrigger = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button"),
    ).find((btn) => btn.textContent?.includes("Project root"))!;
    await act(async () => {
      workspaceTrigger.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listVcsRefs).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-launchpad-branch]")).toBeNull();

    // Reopen workspace menu -> refs load WITH `current: true` -> verified current branch chip renders.
    act(() => workspaceTrigger.click());
    await act(async () => {
      workspaceTrigger.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listVcsRefs).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-launchpad-branch="release/v2"]')?.textContent).toContain(
      "release/v2",
    );

    // Recent Missions rows expose unique Open beside labels, sr-only status text, and forced-colors dot classes.
    const approvalRow = container.querySelector<HTMLElement>('[data-recent-mission="t-approval"]')!;
    const untitledRow = container.querySelector<HTMLElement>('[data-recent-mission="t-untitled"]')!;
    expect(
      approvalRow
        .querySelector<HTMLButtonElement>('[data-recent-open-beside="t-approval"]')
        ?.getAttribute("aria-label"),
    ).toBe("Open Approve deploy beside");
    expect(
      untitledRow
        .querySelector<HTMLButtonElement>('[data-recent-open-beside="t-untitled"]')
        ?.getAttribute("aria-label"),
    ).toBe("Open Untitled thread beside");

    expect(approvalRow.querySelector(".sr-only")?.textContent?.trim()).toBe("Approval:");
    expect(untitledRow.querySelector(".sr-only")?.textContent?.trim()).toBe("Idle:");

    const statusDot = approvalRow.querySelector<HTMLElement>(".hud-launchpad-recent-dot")!;
    expect(statusDot.className).toContain("forced-colors:forced-color-adjust-none");
    expect(statusDot.className).toContain("forced-colors:border");
    expect(statusDot.className).toContain("forced-colors:border-[CanvasText]");

    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(approvalRow.querySelector(".sr-only")?.textContent?.trim()).toBe("Одобрење:");
      expect(untitledRow.querySelector(".sr-only")?.textContent?.trim()).toBe("Мирује:");
      expect(
        untitledRow
          .querySelector<HTMLButtonElement>('[data-recent-open-beside="t-untitled"]')
          ?.getAttribute("aria-label"),
      ).toBe("Отвори Нит без наслова поред");
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
  });

  it("respects late-arriving settings.defaultRuntimeMode = 'approval-required' in both displayed mode and launchThread payload", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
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
      root.render(<NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={textareaRef} />);
    });

    // Default before settings arrive must be "auto" AND launch must be blocked while hydrating settings.
    const permBefore = container.querySelector("[data-runtime-mode]");
    expect(permBefore?.getAttribute("data-runtime-mode")).toBe("auto");
    expect(container.textContent).toContain("Loading workspace settings...");

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => {
      setNativeValue(textarea, "Audit permissions before writing");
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
      draftSource("Audit permissions before writing"),
    );
  });

  it("switches target project immediately when preferredProjectId changes from Project A to Project B and never revives stale C on A->C->B->A", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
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
      setNativeValue(textarea, "Work on Alpha");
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
      draftSource("Work on Alpha"),
    );
  });

  it("applies defaultThreadEnvMode='worktree' and newWorktreesStartFromOrigin=false to untouched drafts and falls back when project default provider is disabled", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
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
      setNativeValue(textarea, "Launch in default worktree");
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
      draftSource("Launch in default worktree"),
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
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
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
      root.render(<NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={textareaRef} />);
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
      setNativeValue(textarea, "Should be blocked without worktree path");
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

  it("keeps launch blocked while settings === null even if user re-selects Auto in Permissions", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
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
      root.render(<NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={textareaRef} />);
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
      setNativeValue(textarea, "Attempt launch before settings hydrate");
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

  it("resolves untouched worktree default baseRef to trunk without opening the workspace menu", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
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
      setNativeValue(textarea, "Launch untouched worktree on trunk");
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
      draftSource("Launch untouched worktree on trunk"),
    );
  });

  it("derives local trunk baseRef when refs arrive before settings hydrate with newWorktreesStartFromOrigin=false", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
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
      setNativeValue(textarea, "Launch local trunk after settings hydrate");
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
      draftSource("Launch local trunk after settings hydrate"),
    );
  });

  it("renders editorial NewThreadDraft hero with inline ProjectSwitcher favicon and below-composer ContextStrip without repeating project chrome", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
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
      root.render(<NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={textareaRef} />);
    });

    expect(container.textContent).toContain("What should we build in");
    expect(container.textContent).not.toContain("New thread");
    expect(container.querySelector('[data-slot="project-favicon"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Project: Hobotnica"]')).not.toBeNull();
    expect(container.querySelector('[data-runtime-mode="auto"]')).not.toBeNull();
  });

  it("NewThreadDraft sets loadingRefs while listVcsRefs is pending and clears it in finally", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
    let resolveRefs:
      | ((value: {
          readonly refs: ReadonlyArray<never>;
          readonly isRepo: boolean;
          readonly hasPrimaryRemote: boolean;
          readonly nextCursor: number | null;
          readonly totalCount: number;
        }) => void)
      | null = null;
    const listVcsRefs = vi.fn(
      () =>
        new Promise<{
          readonly refs: ReadonlyArray<never>;
          readonly isRepo: boolean;
          readonly hasPrimaryRemote: boolean;
          readonly nextCursor: number | null;
          readonly totalCount: number;
        }>((resolve) => {
          resolveRefs = resolve;
        }),
    );
    const textareaRef = createRef<HTMLTextAreaElement>();

    const shell = {
      ...createInitialShellState(),
      projectsById: {
        "proj-1": {
          id: "proj-1",
          title: "Hobotnica",
          workspaceRoot: "/workspace/hobotnica",
          defaultModelSelection: null,
          scripts: [],
          createdAt: T0,
          updatedAt: T0,
        },
      },
    };

    useCockpitStore.setState({ shell, listVcsRefs });

    act(() => {
      root.render(<NewThreadDraft preferredProjectId="proj-1" composerTextareaRef={textareaRef} />);
    });

    const workspaceBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Project root"),
    )!;
    act(() => {
      workspaceBtn.click();
    });

    const newWorktreeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("New worktree"),
    )!;
    act(() => {
      newWorktreeBtn.click();
    });

    expect(container.textContent).toContain("(loading...)");

    await act(async () => {
      resolveRefs!({
        refs: [],
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: 0,
      });
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain("(loading...)");
  });

  it("honors checked-in hobotnica.json fileDefaultThreadEnvMode while letting server default, project override, or explicit draft pick win", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
    const launchThread = vi.fn().mockResolvedValue({
      threadId: "thread-launched",
      resumed: false,
      preparing: false,
    });
    const listVcsRefs = vi.fn().mockResolvedValue({
      refs: [
        {
          name: "origin/main",
          isDefault: true,
          isRemote: true,
          current: false,
          worktreePath: null,
        },
        { name: "main", isDefault: true, isRemote: false, current: true, worktreePath: null },
      ],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 2,
    });
    const readyProvider = {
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
    const fileWorktreeProject = {
      ...makeProject("proj-wt", "Worktree Repo", "/workspace/wt-repo"),
      fileDefaultThreadEnvMode: "worktree" as const,
    };

    const mountDraft = async (
      settingsOverrides: Partial<WireServerSettings> = {},
      draftText = "Launch task",
    ) => {
      launchThread.mockClear();
      const textareaRef = createRef<HTMLTextAreaElement>();
      await act(async () => {
        useCockpitStore.setState({
          shell: {
            ...createInitialShellState(),
            synchronized: true,
            projectsById: { "proj-wt": fileWorktreeProject },
            threadsById: {},
          },
          providers: [readyProvider as never],
          settings: {
            defaultRuntimeMode: "auto",
            defaultThreadEnvMode: null,
            newWorktreesStartFromOrigin: true,
            projectSettingsOverrides: {},
            ...settingsOverrides,
          } as unknown as WireServerSettings,
          draftsByThreadId: {},
          launchThread,
          listVcsRefs,
        });
        root.render(
          <NewThreadDraft preferredProjectId="proj-wt" composerTextareaRef={textareaRef} />,
        );
        await Promise.resolve();
      });
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeValue(textarea, draftText);
      });
    };

    const submit = async () => {
      const sendBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Send message (Enter)"]',
      )!;
      await act(async () => {
        sendBtn.click();
        await Promise.resolve();
      });
    };

    // 1. Checked-in fileDefaultThreadEnvMode: "worktree" launches a worktree when server/project overrides are unset.
    await mountDraft({ defaultThreadEnvMode: null });
    expect(container.querySelector('[data-launchpad-mode="worktree"]')).not.toBeNull();
    await submit();
    expect(launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-wt",
        workspaceStrategy: expect.objectContaining({ type: "worktree", baseRef: "origin/main" }),
      }),
      expect.anything(),
    );

    // 2. Explicit server default "local" overrides fileDefaultThreadEnvMode: "worktree".
    await mountDraft({ defaultThreadEnvMode: "local" });
    expect(container.querySelector('[data-launchpad-mode="root"]')).not.toBeNull();
    await submit();
    expect(launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceStrategy: { type: "root" },
      }),
      expect.anything(),
    );

    // 3. Explicit project override "local" overrides fileDefaultThreadEnvMode: "worktree".
    await mountDraft({
      defaultThreadEnvMode: null,
      projectSettingsOverrides: { "proj-wt": { defaultThreadEnvMode: "local" } },
    });
    expect(container.querySelector('[data-launchpad-mode="root"]')).not.toBeNull();
    await submit();
    expect(launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceStrategy: { type: "root" },
      }),
      expect.anything(),
    );

    // 4. Explicit user choice in the draft menu overrides fileDefaultThreadEnvMode: "worktree".
    await mountDraft({ defaultThreadEnvMode: null });
    const workspaceBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Worktree ·"),
    )!;
    act(() => workspaceBtn.click());
    const rootChoiceBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Project root"),
    )!;
    act(() => rootChoiceBtn.click());
    expect(container.querySelector('[data-launchpad-mode="root"]')).not.toBeNull();
    await submit();
    expect(launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceStrategy: { type: "root" },
      }),
      expect.anything(),
    );
  });
});
