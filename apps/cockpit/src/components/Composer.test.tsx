import type {
  WireProviderStatus,
  WireOrchestrationProjectShell,
  WireServerSettings,
  WireRunLedgerRollup,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { Composer, type ComposerSubmitPayload } from "./Composer.tsx";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { NewThreadDraft } from "./NewThreadDraft.tsx";
import { SettingsModal } from "./SettingsModal.tsx";
import {
  findButton,
  makeProjection,
  makeProvider,
  makeRepoProject,
  makeThreadShell,
  setNativeValue,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { formatRunLedger } from "../state/subagentFormat.ts";
import { ContextBreakdownPopover } from "./ContextBreakdownPopover.tsx";

const provider: WireProviderStatus = {
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: "2.1.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-29T10:00:00.000Z",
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

describe("Composer unsupported draft attachments", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("marks a restored unsupported attachment, blocks Send and Enter until it is removed, then sends", async () => {
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
      .mockResolvedValue(undefined);
    useCockpitStore.setState({
      providers: [provider],
      draftsByThreadId: {
        "thread-restored": {
          text: "Summarize these",
          attachments: [
            {
              type: "image",
              id: "att-image",
              name: "diagram.png",
              mimeType: "image/png",
              sizeBytes: 9,
            },
            {
              type: "audio",
              id: "att-audio",
              name: "memo.m4a",
              mimeType: "audio/mp4",
              sizeBytes: 2048,
            },
          ],
        },
      },
    });

    act(() => {
      root.render(
        <Composer
          draftKey="thread-restored"
          threadId="thread-restored"
          providers={[provider]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          runtimeMode="auto"
          interactionMode="default"
          hasActiveRun={false}
          textareaRef={createRef<HTMLTextAreaElement>()}
          onChangeModelSelection={vi.fn()}
          onSubmitMessage={onSubmitMessage}
        />,
      );
    });

    const unsupported = container.querySelector('[data-attachment-status="unsupported"]')!;
    expect(unsupported.textContent).toContain("memo.m4a");
    expect(unsupported.textContent).toContain("Unsupported");
    expect(unsupported.className).toContain("status-needs-you");
    expect(container.querySelectorAll('[data-attachment-status="ready"]')).toHaveLength(1);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Remove the unsupported attachment to send.",
    );

    const sendButton = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Send message (Enter)"]')!;
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(sendButton().disabled).toBe(true);

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      sendButton().click();
      await Promise.resolve();
    });
    expect(onSubmitMessage).not.toHaveBeenCalled();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Remove attachment memo.m4a"]')!
        .click();
    });

    expect(container.querySelector('[data-attachment-status="unsupported"]')).toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(sendButton().disabled).toBe(false);

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(onSubmitMessage).toHaveBeenCalledTimes(1);
    expect(onSubmitMessage.mock.calls[0]![0]).toMatchObject({
      text: "Summarize these",
      attachments: [{ type: "image", id: "att-image" }],
      intent: "send",
    });
  });
});

describe("default interaction mode", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
    currentRoot: () => root,
  });

  async function launchFromDraft(
    settings: Partial<WireServerSettings>,
    options: {
      readonly toggle?: boolean;
      readonly project?: Partial<WireOrchestrationProjectShell>;
    } = {},
  ) {
    const launchThread = vi.fn().mockResolvedValue({ sequence: 1, threadId: "t", runId: "r" });
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeRepoProject(options.project) },
      },
      providers: [makeProvider()],
      settings: { defaultRuntimeMode: "auto", ...settings } as unknown as WireServerSettings,
      launchThread,
    });
    const textareaRef = createRef<HTMLTextAreaElement>();
    act(() => {
      root.render(<NewThreadDraft preferredProjectId="proj-1" composerTextareaRef={textareaRef} />);
    });
    const planToggle = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Plan mode active, click to switch to Default"], button[aria-label="Plan mode"]',
      );
    const initiallyPressed = planToggle()?.getAttribute("aria-pressed") === "true";
    if (options.toggle) {
      act(() => {
        planToggle()!.click();
      });
    }
    const planPill = container.querySelector(
      'button[aria-label="Plan mode active, click to switch to Default"]',
    );
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => {
      setNativeValue(textarea, "Plan the migration");
    });
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(launchThread).toHaveBeenCalledTimes(1);
    return {
      initiallyPressed,
      planPill,
      payload: launchThread.mock.calls[0]![0] as Record<string, unknown>,
    };
  }

  it("shows the global default and leaves project-file resolution to the server", async () => {
    const { planPill, payload } = await launchFromDraft({ defaultInteractionMode: "plan" });
    expect(planPill?.getAttribute("aria-pressed")).toBe("true");
    expect("interactionMode" in payload).toBe(false);
  });

  it("shows a project-file default over a conflicting global default", async () => {
    const fileDefault = await launchFromDraft(
      { defaultInteractionMode: "plan" },
      { project: { fileDefaultInteractionMode: "default" } },
    );
    expect(fileDefault.planPill).toBeNull();
    expect("interactionMode" in fileDefault.payload).toBe(false);

    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    const filePlan = await launchFromDraft(
      { defaultInteractionMode: "default" },
      { project: { fileDefaultInteractionMode: "plan" } },
    );
    expect(filePlan.planPill?.getAttribute("aria-pressed")).toBe("true");
    expect("interactionMode" in filePlan.payload).toBe(false);
  });

  it("sends an explicit Plan pick even when the global default is already Plan", async () => {
    const { initiallyPressed, planPill, payload } = await launchFromDraft(
      { defaultInteractionMode: "plan" },
      { project: { fileDefaultInteractionMode: "default" }, toggle: true },
    );
    expect(initiallyPressed).toBe(false);
    expect(planPill).not.toBeNull();
    expect(payload.interactionMode).toBe("plan");
  });

  it("lets a saved project override beat the project-file and global defaults", async () => {
    const { planPill, payload } = await launchFromDraft(
      {
        defaultInteractionMode: "default",
        projectSettingsOverrides: { "proj-1": { defaultInteractionMode: "plan" } },
      },
      { project: { fileDefaultInteractionMode: "default" } },
    );
    expect(planPill).not.toBeNull();
    expect(payload.interactionMode).toBe("plan");
  });

  it("keeps an explicit pick over every default", async () => {
    const { planPill, payload } = await launchFromDraft(
      {
        defaultInteractionMode: "plan",
        projectSettingsOverrides: { "proj-1": { defaultInteractionMode: "plan" } },
      },
      { project: { fileDefaultInteractionMode: "plan" }, toggle: true },
    );
    expect(planPill).toBeNull();
    expect(payload.interactionMode).toBe("default");
  });

  it("renders an icon-only ghost Plan toggle when Plan mode is off and the Plan pill when on", () => {
    const onChangeInteractionMode = vi.fn();
    const textareaRef = createRef<HTMLTextAreaElement>();
    const renderComposer = (interactionMode: "default" | "plan") =>
      act(() => {
        root.render(
          <Composer
            draftKey="thread-1"
            threadId="thread-1"
            providers={[makeProvider()]}
            modelSelection={{ instanceId: "codex", model: "gpt-6.2-astra" }}
            interactionMode={interactionMode}
            hasActiveRun={false}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onChangeInteractionMode={onChangeInteractionMode}
            onSubmitMessage={vi.fn()}
          />,
        );
      });

    renderComposer("default");
    const ghost = container.querySelector<HTMLButtonElement>('button[aria-label="Plan mode"]')!;
    expect(ghost.getAttribute("aria-pressed")).toBe("false");
    expect(ghost.getAttribute("title")).toBe("Plan mode");
    expect(ghost.textContent).toBe("");
    expect(ghost.closest("[class*='@container/composer']")).not.toBeNull();
    act(() => {
      ghost.click();
    });
    expect(onChangeInteractionMode).toHaveBeenCalledWith("plan");

    renderComposer("plan");
    expect(container.querySelector('button[aria-label="Plan mode"]')).toBeNull();
    const pill = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Plan mode active, click to switch to Default"]',
    )!;
    expect(pill.getAttribute("aria-pressed")).toBe("true");
    expect(pill.textContent).toBe("Plan");
  });

  it("saves Default interaction mode from Settings General", async () => {
    const updateSettings = vi.fn().mockResolvedValue({});
    useCockpitStore.setState({
      settings: { defaultInteractionMode: "default" } as unknown as WireServerSettings,
      updateSettings,
    });
    act(() => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    expect(container.textContent).toContain("Default interaction mode");
    expect(findButton(container, "Default")?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      findButton(container, "Plan")!.click();
      await Promise.resolve();
    });
    expect(updateSettings).toHaveBeenCalledWith({ patch: { defaultInteractionMode: "plan" } });
  });
});

describe("run ledger metadata", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  const base: WireRunLedgerRollup = {
    runs: 1,
    wallMs: 9_400,
    turnCount: null,
    inputTokens: 800,
    cachedInputTokens: null,
    outputTokens: 100,
    usageStatus: "complete",
    pausedCount: 0,
    ackRuns: 0,
  };

  it("formats complete, partial and unknown usage without em-dashes", () => {
    expect(formatRunLedger(base)).toBe("1 run · 9s · 900 tok");
    expect(formatRunLedger({ ...base, runs: 3, usageStatus: "partial" })).toBe(
      "3 runs · 9s · 900 tok (partial)",
    );
    expect(formatRunLedger({ ...base, usageStatus: "unknown" })).toBe("1 run · 9s");
    expect(formatRunLedger({ ...base, inputTokens: null, outputTokens: null })).toBe("1 run · 9s");
    expect(formatRunLedger({ ...base, runs: 0 })).toBeNull();
    expect(formatRunLedger(undefined)).toBeNull();
  });

  it("ContextBreakdownPopover shows the thread run ledger only when present", () => {
    const usage = { usedTokens: 1_000, maxTokens: 10_000, percent: 10 };
    act(() => {
      root.render(
        <ContextBreakdownPopover
          usage={usage}
          runLedger={{ ...base, usageStatus: "partial", pausedCount: 2 }}
          onClose={vi.fn()}
        />,
      );
    });
    expect(container.querySelector("[data-run-ledger]")?.textContent).toBe(
      "1 run · 9s · 900 tok (partial) · 2 paused",
    );
    act(() => {
      root.render(<ContextBreakdownPopover usage={usage} onClose={vi.fn()} />);
    });
    expect(container.querySelector("[data-run-ledger]")).toBeNull();
  });
});

describe("tactical composer instruments", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  const quotaProvider: WireProviderStatus = {
    ...provider,
    usageLimits: {
      checkedAt: "2026-11-29T10:00:00.000Z",
      windows: [
        {
          id: "5h",
          kind: "session",
          label: "5h session",
          usedPercent: 40,
          resetsAt: "2026-11-29T12:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 86,
          resetsAt: "2026-12-03T10:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
  };

  function seedThread(usedTokens: number) {
    const projection = makeProjection(
      "thread-hud",
      {
        providerThreads: [
          {
            id: "pt-1",
            driver: "claudeAgent",
            providerInstanceId: "claudeAgent",
            providerSessionId: null,
            appThreadId: "thread-hud",
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: "2026-11-29T10:00:00.000Z",
            updatedAt: "2026-11-29T10:00:00.000Z",
            contextUsage: { usedTokens, maxTokens: 100_000, autoCompactThreshold: 90_000 },
          },
        ],
      },
      { activeProviderThreadId: "pt-1" },
    );
    useCockpitStore.setState({
      providers: [quotaProvider],
      shell: {
        ...createInitialShellState(),
        threadsById: {
          "thread-hud": makeThreadShell("thread-hud", {
            branch: "feat/hud",
            worktreePath: "/work/hud",
          }),
        },
      },
      activeThread: { ...createInitialActiveThreadState(), threadId: "thread-hud", projection },
    });
  }

  function renderComposer() {
    act(() => {
      root.render(
        <Composer
          draftKey="thread-hud"
          threadId="thread-hud"
          providers={[quotaProvider]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          runtimeMode="auto"
          interactionMode="default"
          hasActiveRun={false}
          textareaRef={createRef<HTMLTextAreaElement>()}
          onChangeModelSelection={vi.fn()}
          onChangeInteractionMode={vi.fn()}
          onSubmitMessage={vi.fn()}
        />,
      );
    });
  }

  it("frames the card, keys the footer chips, and lights 5H/7D quota LEDs with a warning-only percent", () => {
    seedThread(20_000);
    renderComposer();

    const card = container.querySelector<HTMLElement>('[data-composer-card="true"]')!;
    expect(card.className).toContain("hud-composer");
    expect(card.className).toContain("hud-rim-dual");
    expect(card.querySelector("textarea")?.className).toContain("overflow-x-hidden");

    const chipKeys = Array.from(card.querySelectorAll(".hud-chip-key")).map((el) => el.textContent);
    expect(chipKeys).toEqual(["WT", "MODE", "MDL"]);
    expect(card.querySelector('[data-chip="wt"]')?.textContent).toContain("feat/hud");
    expect(
      card.querySelector('[data-chip="mdl"] [aria-label="Select provider and model"]'),
    ).not.toBeNull();

    const session = card.querySelector<HTMLElement>('[data-quota-window="session"]')!;
    expect(session.getAttribute("aria-label")).toBe("5h session: 60% remaining");
    expect(session.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe("40");
    expect(session.textContent).toBe("5h ");
    const weekly = card.querySelector<HTMLElement>('[data-quota-window="weekly"]')!;
    expect(weekly.getAttribute("data-tone")).toBe("warn");
    expect(weekly.textContent).toBe("7d 14%");
    expect(card.querySelector("[data-context-alert]")).toBeNull();

    const transmit = card.querySelector<HTMLButtonElement>(
      'button[aria-label="Send message (Enter)"]',
    )!;
    expect(transmit.getAttribute("data-hud-cta")).toBe("transmit");
    expect(transmit.className).toBe("hud-cta");
    expect(transmit.textContent).toBe("Transmit");
    expect(transmit.disabled).toBe(true);
  });

  it("warns with a 10-segment context LED and compact-soon pill once usage enters the warning band", () => {
    seedThread(89_000);
    renderComposer();

    const alert = container.querySelector<HTMLElement>("[data-context-alert]")!;
    expect(alert.getAttribute("data-context-alert")).toBe("warn");
    expect(alert.getAttribute("role")).toBe("status");
    expect(alert.textContent).toBe("89% · compact soon");
    const meter = alert.querySelector('[role="meter"]')!;
    expect(meter.querySelectorAll('[data-cell="lit"]')).toHaveLength(9);
    expect(meter.querySelector("[data-threshold]")?.getAttribute("data-threshold")).toBe("90");

    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: {
            ...state.activeThread.projection!,
            providerThreads: state.activeThread.projection!.providerThreads.map((thread) => ({
              ...thread,
              contextUsage: { usedTokens: 95_000, maxTokens: 100_000 },
            })),
          },
        },
      }));
    });
    expect(container.querySelector("[data-context-alert]")?.getAttribute("data-tone")).toBe(
      "critical",
    );
    expect(container.querySelector("[data-context-alert]")?.textContent).toBe("95% · compact soon");
  });

  it("swaps Transmit for a hazard Stop block on an idle active run and keeps Steer distinct from Queue", () => {
    seedThread(20_000);
    const onStopActiveRun = vi.fn();
    const render = () =>
      act(() => {
        root.render(
          <Composer
            draftKey="thread-hud"
            threadId="thread-hud"
            providers={[quotaProvider]}
            modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
            interactionMode="default"
            hasActiveRun={true}
            textareaRef={createRef<HTMLTextAreaElement>()}
            onChangeModelSelection={vi.fn()}
            onSubmitMessage={vi.fn()}
            onStopActiveRun={onStopActiveRun}
          />,
        );
      });
    render();
    const stop = container.querySelector<HTMLButtonElement>('button[data-hud-cta="stop"]')!;
    expect(stop.getAttribute("aria-label")).toBe("Stop active run");
    expect(stop.className).toBe("hud-stop");
    expect(stop.textContent).toBe("Stop");
    expect(container.querySelector('[data-hud-cta="transmit"]')).toBeNull();
    act(() => stop.click());
    expect(onStopActiveRun).toHaveBeenCalledTimes(1);

    act(() => {
      setNativeValue(container.querySelector<HTMLTextAreaElement>("textarea")!, "follow up");
    });
    const queue = container.querySelector<HTMLButtonElement>('[data-hud-cta="queue"]')!;
    expect(queue.className).toBe("hud-cta");
    expect(queue.getAttribute("aria-label")).toMatch(/^Queue message \(Enter/u);
    expect(container.querySelector('[data-hud-cta="stop"]')).toBeNull();
  });
});
