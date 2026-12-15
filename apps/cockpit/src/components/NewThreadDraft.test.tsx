import type {
  WireOrchestrationV2ThreadLaunchResult,
  WireOrchestrationV2ThreadShell,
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
  makeClaudeProvider,
  makeProject as makeProjectShell,
  makeProvider,
  makeThreadShell,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";

const makeProject = (id: string, title: string, workspaceRoot: string) =>
  makeProjectShell({ id, title, workspaceRoot, defaultModelSelection: null });

const T0 = "2026-11-27T10:00:00.000Z";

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

  it("renders Mission Launchpad hero, live git telemetry, 1-click roster cards with fit badges, and recent missions with Open beside", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
    const listVcsRefs = vi.fn();
    const openThreadBeside = vi.fn();
    const selectThread = vi.fn();

    const readyRoster: WireTeamRoster = {
      id: "heavy-council",
      name: "Heavy Council",
      keywords: ["heavy council"],
      seats: [
        { id: "s1", count: 2, target: { providerInstanceId: "claudeAgent" } },
        { id: "s2", count: 1, target: { providerInstanceId: "codex" } },
      ],
    };
    const tightRoster: WireTeamRoster = {
      id: "tight-squad",
      name: "Tight Squad",
      keywords: ["tight squad"],
      seats: [{ id: "s1", count: 2, target: { providerInstanceId: "gemini-tight" } }],
    };
    const blockedRoster: WireTeamRoster = {
      id: "blocked-team",
      name: "Blocked Team",
      keywords: ["blocked team"],
      seats: [{ id: "s1", count: 1, target: { providerInstanceId: "missing-provider" } }],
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
      providers: [
        makeClaudeProvider(),
        makeProvider({ instanceId: "codex", driver: "codex", displayName: "Codex" }),
        makeProvider({
          instanceId: "gemini-tight",
          driver: "gemini",
          displayName: "Gemini",
          usageLimits: {
            checkedAt: T0,
            windows: [{ kind: "session", id: "session", label: "5h", usedPercent: 90 }],
          },
        }),
      ],
      settings: {
        defaultRuntimeMode: "auto",
        teamRosters: [readyRoster, tightRoster, blockedRoster],
      } as unknown as WireServerSettings,
      draftsByThreadId: { __draft__: { text: "Audit F2 tokens", attachments: [] } },
      listVcsRefs,
      openThreadBeside,
      selectThread,
    });

    act(() => {
      root.render(<NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={createRef()} />);
    });

    // Zero backend RPCs triggered for roster fit evaluation or git telemetry in root mode.
    expect(listVcsRefs).not.toHaveBeenCalled();

    // Unbounded hero header + live git telemetry strip (no unverified worktree branch fallback).
    const title = container.querySelector(".hud-launchpad-title")!;
    expect(title.textContent).toContain("NEW MISSION");
    expect(title.textContent).toContain("Hobotnica");
    expect(container.querySelector("[data-launchpad-branch]")).toBeNull();
    expect(container.querySelector('[data-launchpad-worktree-count="2"]')?.textContent).toContain(
      "2 active worktrees",
    );

    // 1-click Team Roster Launch Cards with provider pips and live fit badges.
    const readyCard = container.querySelector<HTMLButtonElement>(
      '[data-roster-card="heavy-council"]',
    )!;
    const tightCard = container.querySelector<HTMLButtonElement>(
      '[data-roster-card="tight-squad"]',
    )!;
    const blockedCard = container.querySelector<HTMLButtonElement>(
      '[data-roster-card="blocked-team"]',
    )!;
    expect(readyCard.dataset.rosterFit).toBe("ready");
    expect(readyCard.querySelector('[data-roster-fit-badge="ready"]')?.textContent).toBe("[READY]");
    expect(readyCard.querySelectorAll('[data-roster-pip="true"]')).toHaveLength(3);
    expect(tightCard.dataset.rosterFit).toBe("tight");
    expect(tightCard.querySelector('[data-roster-fit-badge="tight"]')?.textContent).toBe("[TIGHT]");
    expect(blockedCard.dataset.rosterFit).toBe("blocked");
    expect(blockedCard.querySelector('[data-roster-fit-badge="blocked"]')?.textContent).toBe(
      "[BLOCKED]",
    );

    // Clicking a roster card seeds its keyword without losing existing draft text and arms the deck.
    act(() => readyCard.click());
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.text).toBe(
      "heavy council Audit F2 tokens",
    );
    expect(readyCard.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-launchpad-armed-badge="true"]')?.textContent).toContain(
      "ROSTER ×3 ARMED",
    );

    // Clicking the armed card again cleanly removes the seeded keyword while preserving user text.
    act(() => readyCard.click());
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.text).toBe("Audit F2 tokens");
    expect(readyCard.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector('[data-launchpad-armed-badge="true"]')).toBeNull();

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

    // Serbian Cyrillic localization renders cleanly on hero, roster badges, and recent missions.
    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(title.textContent).toContain("НОВА МИСИЈА");
      expect(readyCard.querySelector('[data-roster-fit-badge="ready"]')?.textContent).toBe(
        "[СПРЕМНО]",
      );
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

  it("tracks exact card-inserted roster prefixes, preserves leading whitespace, suppresses user-authored keywords without deleting text, and clears repeated matches on disarm", async () => {
    const { NewThreadDraft } = await import("./NewThreadDraft.tsx");
    const reviewRoster: WireTeamRoster = {
      id: "review",
      name: "Code Review",
      keywords: ["review"],
      seats: [{ id: "s1", count: 2, target: { providerInstanceId: "claudeAgent" } }],
    };
    const heavyRoster: WireTeamRoster = {
      id: "heavy-council",
      name: "Heavy Council",
      keywords: ["heavy council"],
      seats: [{ id: "s1", count: 3, target: { providerInstanceId: "claudeAgent" } }],
    };

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-a": makeProject("proj-a", "Hobotnica", "/home/dev/hobotnica") },
      },
      providers: [makeClaudeProvider()],
      settings: {
        defaultRuntimeMode: "auto",
        teamRosters: [reviewRoster, heavyRoster],
      } as unknown as WireServerSettings,
      draftsByThreadId: { __draft__: { text: "Review my code", attachments: [] } },
    });

    act(() => {
      root.render(<NewThreadDraft preferredProjectId="proj-a" composerTextareaRef={createRef()} />);
    });

    const reviewCard = container.querySelector<HTMLButtonElement>('[data-roster-card="review"]')!;
    const heavyCard = container.querySelector<HTMLButtonElement>(
      '[data-roster-card="heavy-council"]',
    )!;
    expect(reviewCard.getAttribute("aria-pressed")).toBe("true");

    // Disarming a user-authored leading keyword NEVER deletes the user's own first word.
    act(() => reviewCard.click());
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.text).toBe("Review my code");
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.suppressedRosterIds).toEqual([
      "review",
    ]);
    expect(reviewCard.getAttribute("aria-pressed")).toBe("false");

    // Re-arming unsuppresses without prepending a duplicate keyword.
    act(() => reviewCard.click());
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.text).toBe("Review my code");
    expect(reviewCard.getAttribute("aria-pressed")).toBe("true");

    // Arming and disarming preserves authored leading whitespace/indentation verbatim.
    act(() => {
      useCockpitStore.getState().updateThreadDraft("__draft__", () => ({
        text: "  \tAudit F2 tokens",
        attachments: [],
        suppressedRosterIds: [],
      }));
    });
    act(() => heavyCard.click());
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.text).toBe(
      "  \theavy council Audit F2 tokens",
    );
    expect(heavyCard.getAttribute("aria-pressed")).toBe("true");

    act(() => heavyCard.click());
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.text).toBe("  \tAudit F2 tokens");
    expect(heavyCard.getAttribute("aria-pressed")).toBe("false");

    // Repeated keyword matches: disarm strips only the card-inserted prefix and suppresses the repeat.
    act(() => heavyCard.click());
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.text).toBe(
      "  \theavy council Audit F2 tokens",
    );
    act(() => {
      useCockpitStore.getState().updateThreadDraft("__draft__", (prev) => ({
        ...prev,
        text: `${prev.text} with heavy council`,
      }));
    });
    act(() => heavyCard.click());
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.text).toBe(
      "  \tAudit F2 tokens with heavy council",
    );
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.suppressedRosterIds).toContain(
      "heavy-council",
    );
    expect(heavyCard.getAttribute("aria-pressed")).toBe("false");

    // Clearing the draft drops stale tracked prefixes so subsequent user typing is never stripped.
    act(() => {
      useCockpitStore.getState().updateThreadDraft("__draft__", () => ({
        text: "",
        attachments: [],
        suppressedRosterIds: [],
      }));
    });
    act(() => reviewCard.click());
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.text).toBe("review ");
    act(() => {
      useCockpitStore.getState().updateThreadDraft("__draft__", () => ({
        text: "",
        attachments: [],
        suppressedRosterIds: [],
      }));
    });
    act(() => {
      useCockpitStore.getState().updateThreadDraft("__draft__", () => ({
        text: "review my code",
        attachments: [],
        suppressedRosterIds: [],
      }));
    });
    expect(reviewCard.getAttribute("aria-pressed")).toBe("true");
    act(() => reviewCard.click());
    expect(useCockpitStore.getState().draftsByThreadId.__draft__?.text).toBe("review my code");
    expect(reviewCard.getAttribute("aria-pressed")).toBe("false");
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
});
