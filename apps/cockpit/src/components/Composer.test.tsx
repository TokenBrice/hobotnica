import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  WireProviderStatus,
  WireOrchestrationProjectShell,
  WireServerSettings,
  WireRunLedgerRollup,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { Composer, type ComposerSubmitPayload } from "./Composer.tsx";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { NewThreadDraft } from "./NewThreadDraft.tsx";
import { SettingsModal } from "./SettingsModal.tsx";
import {
  findButton,
  makeActiveRun,
  makeRunningTurn,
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
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    const planIndicator = () =>
      container.querySelector<HTMLElement>('[data-plan-indicator="true"]');
    expect(
      container.querySelector(
        'button[aria-label="Plan mode active, click to switch to Default"], button[aria-label="Plan mode"]',
      ),
    ).toBeNull();
    const initiallyPlan = planIndicator() !== null;
    if (options.toggle) {
      act(() => {
        setNativeValue(textarea, initiallyPlan ? "/default" : "/plan");
      });
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
    }
    const planPill = planIndicator();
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
      initiallyPlan,
      planPill,
      payload: launchThread.mock.calls[0]![0] as Record<string, unknown>,
    };
  }

  it("shows the global default and leaves project-file resolution to the server", async () => {
    const { planPill, payload } = await launchFromDraft({ defaultInteractionMode: "plan" });
    expect(planPill?.textContent).toBe("Plan");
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
    expect(filePlan.planPill?.textContent).toBe("Plan");
    expect("interactionMode" in filePlan.payload).toBe(false);
  });

  it("sends an explicit Plan pick even when the global default is already Plan", async () => {
    const { initiallyPlan, planPill, payload } = await launchFromDraft(
      { defaultInteractionMode: "plan" },
      { project: { fileDefaultInteractionMode: "default" }, toggle: true },
    );
    expect(initiallyPlan).toBe(false);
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

  it("renders a clickable Plan beacon in Plan mode while keeping /plan and ModelPicker interaction mode", async () => {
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
    expect(container.querySelector('[data-plan-indicator="true"]')).toBeNull();
    expect(
      container.querySelector('[data-chip="mdl"]')?.getAttribute("data-interaction-mode"),
    ).toBe("default");

    // /plan slash command still switches to Plan mode.
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => {
      setNativeValue(textarea, "/plan");
    });
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(onChangeInteractionMode).toHaveBeenCalledWith("plan");

    // Active Plan mode shows an interactive button beacon inside the model bay, localized in sr-Cyrl.
    renderComposer("plan");
    const beacon = container.querySelector<HTMLButtonElement>(
      '[data-chip="mdl"][data-interaction-mode="plan"] button[data-plan-indicator="true"]',
    )!;
    expect(beacon).not.toBeNull();
    expect(beacon.tagName).toBe("BUTTON");
    expect(beacon.type).toBe("button");
    expect(beacon.getAttribute("aria-pressed")).toBe("true");
    expect(beacon.textContent).toBe("Plan");
    expect(beacon.closest("[class*='@container/composer']")).not.toBeNull();

    // Clicking the Plan beacon directly toggles Plan mode back to Default.
    act(() => {
      beacon.click();
    });
    expect(onChangeInteractionMode).toHaveBeenLastCalledWith("default");

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    expect(beacon.textContent).toBe("План");
    await act(async () => {
      await setLanguage("en");
    });

    // ModelPicker still hosts the Interaction mode selector and switches back to Default.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-trigger="true"]')!.click();
      await import("./ModelPickerPopover.tsx");
      await Promise.resolve();
    });
    const modeGroup = container.querySelector<HTMLElement>(
      '[role="group"][aria-label="Interaction mode"]',
    )!;
    expect(modeGroup).not.toBeNull();
    act(() => {
      findButton(modeGroup, "Default")!.click();
    });
    expect(onChangeInteractionMode).toHaveBeenCalledWith("default");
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

  function renderComposer(onChangeRuntimeMode?: () => void) {
    act(() => {
      root.render(
        <Composer
          draftKey="thread-hud"
          threadId="thread-hud"
          providers={[quotaProvider]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          runtimeMode="auto"
          onChangeRuntimeMode={onChangeRuntimeMode}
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

  it("uploads files and large pastes without inserting them over existing draft text", async () => {
    seedThread(20_000);
    const uploadAttachment = vi.fn(
      async (
        _threadId: string,
        file: File,
        options?: { readonly source?: { readonly _tag: "pasted-text" } },
      ) => ({
        type: "file" as const,
        name: file.name,
        sizeBytes: file.size,
        mimeType: file.type,
        id: file.name + file.size,
        ...(options?.source === undefined ? {} : { source: options.source }),
      }),
    );
    useCockpitStore.setState({ uploadAttachment });
    renderComposer();
    const textarea = container.querySelector("textarea")!;
    expect(container.querySelector('input[type="file"]')?.hasAttribute("accept")).toBe(false);
    act(() => setNativeValue(textarea, "keep"));
    const paste = (text: string, file?: File) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          items: file ? [{ kind: "file", getAsFile: () => file }] : [],
          getData: () => text,
        },
      });
      textarea.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const pdf = new File(["pdf"], "report.pdf", { type: "application/pdf" });
    await act(async () => {
      expect(paste("x".repeat(15_999))).toBe(false);
      expect(paste("x\r\n".repeat(248))).toBe(false);
      expect(paste("x".repeat(16_000))).toBe(true);
      expect(paste("x\r\n".repeat(249))).toBe(true);
      expect(paste("x".repeat(16_000), pdf)).toBe(true);
    });
    expect(uploadAttachment).toHaveBeenCalledTimes(3);
    const files = uploadAttachment.mock.calls.map(([, file]) => file);
    expect(files[0]).toMatchObject({
      name: expect.stringMatching(/^pasted-text-\d+\.txt$/u),
      type: "text/plain",
      size: 16_000,
    });
    expect(uploadAttachment.mock.calls[0]?.[2]).toEqual({ source: { _tag: "pasted-text" } });
    expect(files[1]?.size).toBe(249 * 3);
    expect(uploadAttachment.mock.calls[1]?.[2]).toEqual({ source: { _tag: "pasted-text" } });
    expect(files[2]).toBe(pdf);
    expect(uploadAttachment.mock.calls[2]).toHaveLength(2);
    expect(textarea.value).toBe("keep");
    const chip = container.querySelector('[data-attachment-status="ready"]:last-child')!;
    expect(chip.textContent).toContain("report.pdf");
    expect(chip.textContent).toContain("3 B");
    expect(chip.querySelector('[data-attachment-thumb="fallback"]')).not.toBeNull();
    act(() => chip.querySelector("button")!.click());
    expect(container.textContent).not.toContain("report.pdf");

    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: { files: [new File([], "folder"), pdf] },
    });
    await act(async () => {
      textarea.dispatchEvent(event);
    });
    expect(uploadAttachment).toHaveBeenCalledTimes(4);
    expect(uploadAttachment).toHaveBeenLastCalledWith("thread-hud", pdf);
    expect(container.textContent).toContain("Skipped folders");

    // Linux browsers report dropped folders with non-zero directory size (e.g. 4096 B).
    const linuxDirFile = new File([new Uint8Array(4096)], "src");
    const linuxDrop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(linuxDrop, "dataTransfer", {
      value: {
        files: [linuxDirFile, pdf],
        items: [
          {
            kind: "file",
            webkitGetAsEntry: () => ({ isDirectory: true }),
            getAsFile: () => linuxDirFile,
          },
          {
            kind: "file",
            webkitGetAsEntry: () => ({ isDirectory: false }),
            getAsFile: () => pdf,
          },
        ],
      },
    });
    await act(async () => {
      textarea.dispatchEvent(linuxDrop);
    });
    expect(uploadAttachment).toHaveBeenCalledTimes(5);
    expect(uploadAttachment).toHaveBeenLastCalledWith("thread-hud", pdf);
    expect(container.textContent).toContain("Skipped folders");
  });

  it("offers native resume only for an empty draft and the stopped provider instance", async () => {
    const threadId = "thread-hud";
    const run = {
      ...makeActiveRun(threadId, "stopped"),
      status: "interrupted" as const,
      providerInstanceId: provider.instanceId,
    };
    const projection = makeProjection(
      threadId,
      makeRunningTurn(run, { supportsNativeResume: true }),
    );
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    const activeThread = { ...createInitialActiveThreadState(), threadId, projection };
    useCockpitStore.setState({ activeThread, providers: [provider], dispatchCommand });
    renderComposer();
    const resume = () => container.querySelector<HTMLButtonElement>('[data-hud-cta="resume"]');
    const textarea = container.querySelector("textarea")!;
    expect(resume()).not.toBeNull();
    act(() => setNativeValue(textarea, "> quote"));
    expect(resume()).toBeNull();
    act(() => setNativeValue(textarea, ""));
    await act(async () => {
      resume()!.click();
      resume()!.click();
    });
    expect(dispatchCommand).toHaveBeenCalledOnce();
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ threadId, manualContinuationOfRunId: run.id }),
    );
    act(() =>
      useCockpitStore.setState({
        activeThread: {
          ...activeThread,
          projection: { ...projection, runs: [{ ...run, providerInstanceId: "other" }] },
        },
      }),
    );
    expect(resume()).toBeNull();
  });

  it("keeps the permissions menu above the scroll clip and tracks its button without moving focus", () => {
    seedThread(20_000);
    renderComposer(vi.fn());
    const trigger = container.querySelector<HTMLButtonElement>("button.hud-perm")!;
    const shell = trigger.closest<HTMLElement>("[data-composer-shell]")!;
    shell.dataset.composerScroll = "true";
    const show = vi.fn();
    const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "showPopover");
    Object.defineProperty(HTMLElement.prototype, "showPopover", {
      configurable: true,
      value: show,
    });
    let top = 428;
    vi.spyOn(shell, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(500, 378, 470, 120),
    );
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(574, top, 94, 34),
    );
    try {
      act(() => trigger.click());
      const menu = container.querySelector<HTMLElement>(".hud-perm-menu")!;
      expect(show.mock.contexts).toEqual([menu]);
      expect(menu.getAttribute("popover")).toBe("manual");
      expect(menu.style.left).toBe("574px");
      expect(menu.style.bottom).toBe(`${window.innerHeight - top + 8}px`);
      expect(document.activeElement?.getAttribute("data-option-mode")).toBe("auto");
      top = 460;
      act(() => {
        shell.dispatchEvent(new Event("scroll"));
      });
      expect(menu.style.bottom).toBe(`${window.innerHeight - top + 8}px`);
      act(() => {
        menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(document.activeElement).toBe(trigger);
      expect(menu.isConnected).toBe(false);
    } finally {
      if (previous) Object.defineProperty(HTMLElement.prototype, "showPopover", previous);
      else Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
    }
  });

  it("frames the card, keys the footer chips, omits provider quota meters, and styles custom attach feedback", () => {
    seedThread(20_000);
    renderComposer();

    const card = container.querySelector<HTMLElement>('[data-composer-card="true"]')!;
    expect(card.className).toContain("hud-composer");
    expect(card.className).toContain("hud-rim-dual");
    expect(card.querySelector("textarea")?.className).toContain("overflow-x-hidden");

    const deck = card.querySelector<HTMLElement>('[data-cmd-deck="true"]')!;
    expect(deck).not.toBeNull();
    expect(
      Array.from(deck.querySelectorAll(":scope > [data-deck-seg]")).map((el) =>
        el.getAttribute("data-deck-seg"),
      ),
    ).toEqual(["attach", "perm", "model", "action"]);
    expect(card.querySelector('[data-composer-telemetry="true"]')).not.toBeNull();

    const chipKeys = Array.from(card.querySelectorAll(".hud-chip-key")).map((el) => el.textContent);
    expect(chipKeys).toEqual(["WT"]);
    expect(card.querySelector('[data-chip="wt"]')?.textContent).toContain("feat/hud");
    expect(
      deck.querySelector('[data-chip="mdl"] [aria-label="Select provider and model"]'),
    ).not.toBeNull();

    // Provider limits (5h/7d) are excluded from the composer bar even when warning windows exist.
    expect(card.querySelector("[data-quota-window]")).toBeNull();
    expect(card.textContent).not.toContain("5h");
    expect(card.textContent).not.toContain("7d");
    expect(card.querySelector("[data-context-alert]")).toBeNull();

    const attach = card.querySelector<HTMLButtonElement>('button[aria-label="Attach files"]')!;
    expect(attach.className).toContain("hud-attach");
    expect(attach.getAttribute("data-attach-state")).toBe("idle");
    expect(attach.querySelector('[data-attach-glyph="true"]')).not.toBeNull();

    const transmit = card.querySelector<HTMLButtonElement>(
      'button[aria-label="Send message (Enter)"]',
    )!;
    expect(transmit.getAttribute("data-hud-cta")).toBe("transmit");
    expect(transmit.className).toBe("hud-cta");
    expect(transmit.textContent).toBe("Transmit");
    expect(transmit.disabled).toBe(true);
  });

  it("supports keyboard navigation, security cues, and mode glyphs across all permissions modes", () => {
    seedThread(20_000);
    const onChangeRuntimeMode = vi.fn();
    const renderWithMode = (
      runtimeMode: "full-access" | "auto" | "auto-accept-edits" | "approval-required",
      editable = true,
    ) =>
      act(() => {
        root.render(
          <Composer
            draftKey="thread-hud"
            threadId="thread-hud"
            providers={[quotaProvider]}
            modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
            runtimeMode={runtimeMode}
            interactionMode="default"
            hasActiveRun={false}
            textareaRef={createRef<HTMLTextAreaElement>()}
            onChangeModelSelection={vi.fn()}
            onChangeRuntimeMode={editable ? onChangeRuntimeMode : undefined}
            onChangeInteractionMode={vi.fn()}
            onSubmitMessage={vi.fn()}
          />,
        );
      });

    renderWithMode("auto");
    const trigger = () => container.querySelector<HTMLButtonElement>("button.hud-perm")!;
    expect(trigger().getAttribute("data-runtime-mode")).toBe("auto");
    expect(trigger().getAttribute("data-security")).toBe("balanced");
    expect(trigger().querySelector('[data-perm-glyph="auto"]')).not.toBeNull();

    // ArrowDown on trigger opens the menu with focus on the active mode.
    act(() => {
      trigger().dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    const menu = () =>
      container.querySelector<HTMLElement>('[role="menu"][aria-label="Permissions mode"]');
    expect(menu()).not.toBeNull();
    expect(trigger().getAttribute("aria-controls")).toBe(menu()!.id);
    expect(document.activeElement?.getAttribute("data-option-mode")).toBe("auto");
    expect(container.querySelector('[data-perm-warning="full-access"]')).toBeNull();

    // ArrowDown -> Accept Edits, End -> Ask Always, Home -> Full Access, Enter selects.
    act(() => {
      menu()!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement?.getAttribute("data-option-mode")).toBe("auto-accept-edits");

    act(() => {
      menu()!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement?.getAttribute("data-option-mode")).toBe("approval-required");

    act(() => {
      menu()!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement?.getAttribute("data-option-mode")).toBe("full-access");

    act(() => {
      menu()!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(onChangeRuntimeMode).toHaveBeenCalledWith("full-access");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());

    // Elevated full-access displays its security posture, glyph, deck amber coupling, and menu caution banner.
    renderWithMode("full-access");
    expect(
      container.querySelector<HTMLElement>('[data-cmd-deck="true"]')?.getAttribute("data-security"),
    ).toBe("elevated");
    expect(trigger().getAttribute("data-security")).toBe("elevated");
    expect(trigger().getAttribute("data-permissions-compact")).toBeNull();
    expect(trigger().querySelector('[data-perm-glyph="full-access"]')).not.toBeNull();
    act(() => {
      trigger().dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement?.getAttribute("data-option-mode")).toBe("approval-required");
    expect(container.querySelector('[data-perm-warning="full-access"]')?.textContent).toContain(
      "without approval prompts",
    );

    // Tab closes the menu without trapping focus.
    act(() => {
      menu()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });
    expect(menu()).toBeNull();

    // Scoped, strict, and read-only states render distinct security cues and glyphs.
    renderWithMode("auto-accept-edits");
    expect(trigger().getAttribute("data-security")).toBe("scoped");
    expect(trigger().querySelector('[data-perm-glyph="auto-accept-edits"]')).not.toBeNull();

    renderWithMode("approval-required", false);
    const readonlyBadge = container.querySelector<HTMLElement>("span.hud-perm")!;
    expect(readonlyBadge.getAttribute("data-security")).toBe("strict");
    expect(readonlyBadge.querySelector('[data-perm-glyph="approval-required"]')).not.toBeNull();

    // When full-access matches the configured default, mark it calm default-full instead of elevated amber.
    act(() => {
      useCockpitStore.setState({
        settings: { defaultRuntimeMode: "full-access" } as unknown as WireServerSettings,
      });
    });
    renderWithMode("full-access");
    expect(
      container.querySelector<HTMLElement>('[data-cmd-deck="true"]')?.getAttribute("data-security"),
    ).toBe("default-full");
    expect(trigger().getAttribute("data-security")).toBe("default-full");
  });

  it("tints ultrathink from the active provider token and highlights leading /slash and @roster syntax", () => {
    seedThread(20_000);
    const geminiProvider: WireProviderStatus = {
      ...quotaProvider,
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      models: [
        {
          slug: "gemini-3-pro",
          name: "Gemini 3 Pro",
          shortName: "Gemini 3 Pro",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ],
    };
    useCockpitStore.setState({
      providers: [geminiProvider],
      draftsByThreadId: {
        "thread-hud": {
          text: "/plan review with @council team",
          attachments: [],
          ultrathink: true,
        },
      },
    });
    act(() => {
      root.render(
        <Composer
          draftKey="thread-hud"
          threadId="thread-hud"
          providers={[geminiProvider]}
          modelSelection={{ instanceId: "antigravity", model: "gemini-3-pro" }}
          runtimeMode="auto"
          interactionMode="default"
          hasActiveRun={false}
          textareaRef={createRef<HTMLTextAreaElement>()}
          onChangeModelSelection={vi.fn()}
          onSubmitMessage={vi.fn()}
        />,
      );
    });

    const card = container.querySelector<HTMLElement>('[data-composer-card="true"]')!;
    expect(card.getAttribute("data-ultrathink")).toBe("true");
    expect(card.style.getPropertyValue("--hud-ultrathink-c")).toBe("var(--provider-gemini)");

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(textarea.getAttribute("data-syntax-active")).toBe("true");
    const slashTokens = container.querySelectorAll('[data-highlight-token="slash"]');
    const rosterTokens = container.querySelectorAll('[data-highlight-token="roster"]');
    expect(Array.from(slashTokens, (el) => el.textContent)).toEqual(["/plan"]);
    expect(Array.from(rosterTokens, (el) => el.textContent)).toEqual(["@council"]);

    // Plain prose unmounts the mirror so normal editing stays untouched.
    act(() => {
      setNativeValue(textarea, "Just regular text without tokens");
    });
    expect(container.querySelector('[data-composer-highlight="true"]')).toBeNull();
    expect(textarea.getAttribute("data-syntax-active")).toBeNull();
  });

  it("reflects staged, uploading, and error attachment feedback on the custom attach button", () => {
    seedThread(20_000);
    useCockpitStore.setState({
      draftsByThreadId: {
        "thread-hud": {
          text: "",
          attachments: [
            {
              type: "image",
              id: "att-1",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 1024,
            },
          ],
        },
      },
    });
    renderComposer();

    const attach = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Attach files"]')!;
    expect(attach().getAttribute("data-attach-state")).toBe("ready");
    expect(attach().getAttribute("data-attach-count")).toBe("1");
    expect(attach().querySelector(".hud-attach-badge")?.textContent).toBe("1");

    act(() => {
      useCockpitStore.setState({
        pendingUploadsByDraftKey: {
          "thread-hud": [
            {
              id: "up-1",
              name: "next.png",
              mimeType: "image/png",
              file: new File(["x"], "next.png", { type: "image/png" }),
              status: "uploading",
            },
          ],
        },
      });
    });
    expect(attach().getAttribute("data-attach-state")).toBe("uploading");
    expect(attach().querySelector(".hud-attach-badge")?.textContent).toBe("+1");

    act(() => {
      useCockpitStore.setState({
        pendingUploadsByDraftKey: {
          "thread-hud": [
            {
              id: "up-1",
              name: "next.png",
              mimeType: "image/png",
              file: new File(["x"], "next.png", { type: "image/png" }),
              status: "failed",
              error: "Upload failed",
            },
          ],
        },
      });
    });
    expect(attach().getAttribute("data-attach-state")).toBe("error");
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

    // A restart-only provider still names the interruption, even when a narrow pane
    // uses the compact label to leave room for the selected model.
    act(() => {
      const run = makeActiveRun("thread-hud", "run-restart");
      useCockpitStore.setState((state) => ({
        activeThreadId: "thread-hud",
        activeThread: {
          ...state.activeThread,
          projection: makeProjection(
            "thread-hud",
            makeRunningTurn(run, {
              supportsActiveSteering: false,
              supportsSteeringByInterruptRestart: true,
            }),
          ),
        },
      }));
    });
    const restart = container.querySelector<HTMLButtonElement>('[data-hud-cta="steer"]')!;
    expect(restart.getAttribute("aria-label")).toContain("Interrupt & restart");
    expect(restart.querySelector(".hud-restart-compact")?.textContent).toBe("Restart");
    expect(container.querySelector('[data-hud-cta="queue"]')).toBe(queue);
  });
});

describe("tactical composer CTA stylesheet", () => {
  const STYLES = NodePath.resolve(import.meta.dirname, "../styles");
  const workspaceCss = NodeFS.readFileSync(NodePath.join(STYLES, "hud-workspace.css"), "utf8");

  function ruleBody(css: string, selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s*");
    // Skip matches on the last line of a grouped selector list ("a,\\nb {").
    const match = new RegExp(`(?:^|(?<!,)\\n)${escaped}\\s*\\{([^}]*)\\}`, "u").exec(css);
    expect(match, `missing rule ${selector}`).not.toBeNull();
    return match![1]!;
  }

  function tokenHex(css: string, token: string): string {
    const match = new RegExp(`${token}:\\s*(#[0-9a-f]{6})\\s*;`, "iu").exec(css);
    expect(match, `missing ${token}`).not.toBeNull();
    return match![1]!;
  }

  function contrastOnWhite(hex: string, brightness = 1): number {
    const channel = (offset: number) => {
      const value = Math.min(
        1,
        (Number.parseInt(hex.slice(offset, offset + 2), 16) / 255) * brightness,
      );
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
    return 1.05 / (luminance + 0.05);
  }

  it("clips only the ::before paint layer so the outset focus ring is never cut at the chamfer", () => {
    const base = ruleBody(workspaceCss, ".hud-cta, .hud-cta-ghost, .hud-stop");
    expect(base).not.toMatch(/clip-path/u);
    expect(base).toMatch(/isolation:\s*isolate;/u);
    const layer = ruleBody(
      workspaceCss,
      ".hud-cta::before, .hud-cta-ghost::before, .hud-stop::before",
    );
    expect(layer).toMatch(/clip-path:\s*polygon\(/u);
    expect(layer).toMatch(/z-index:\s*-1;/u);

    const focus = ruleBody(
      workspaceCss,
      ".hud-cta:focus-visible, .hud-cta-ghost:focus-visible, .hud-stop:focus-visible",
    );
    expect(focus).toMatch(/outline:\s*2px solid var\(--ring-focus\);/u);
    expect(focus).toMatch(/outline-offset:\s*2px;/u);

    // No other CTA rule may clip the button box itself.
    for (const [, selector, body] of workspaceCss.matchAll(/([^{}]+)\{([^}]*)\}/gu)) {
      if (!/\.hud-(?:cta|cta-ghost|stop)\b/u.test(selector!) || !/clip-path/u.test(body!)) continue;
      expect(selector!.trim()).toMatch(/::before$/u);
    }
  });

  it("keeps white stop ink at AA contrast on every theme's failed-solid fill, hovered or not", () => {
    const stop = ruleBody(workspaceCss, ".hud-stop");
    expect(stop).toMatch(/color:\s*#ffffff;/u);
    expect(ruleBody(workspaceCss, ".hud-stop::before")).toMatch(
      /background-color:\s*var\(--status-failed-solid\);/u,
    );
    const hover = ruleBody(workspaceCss, ".hud-stop:hover:not(:disabled)::before");
    expect(hover).not.toMatch(/background-color|--status-failed\b/u);
    const brightness = Number(/filter:\s*brightness\(([\d.]+)\);/u.exec(hover)?.[1]);
    expect(brightness).toBeGreaterThan(0);

    const caelestiaSource = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../../../server/src/bridge/ThemeSyncService.ts"),
      "utf8",
    );
    const fills = {
      nightrunner: tokenHex(
        NodeFS.readFileSync(NodePath.join(STYLES, "tokens.css"), "utf8"),
        "--status-failed-solid",
      ),
      obsidian: tokenHex(
        NodeFS.readFileSync(NodePath.join(STYLES, "theme-obsidian.css"), "utf8"),
        "--status-failed-solid",
      ),
      caelestia: /const stop = "(#[0-9a-f]{6})";/iu.exec(caelestiaSource)?.[1] ?? "",
    };
    for (const [theme, fill] of Object.entries(fills)) {
      expect(fill, theme).toMatch(/^#[0-9a-f]{6}$/iu);
      expect(contrastOnWhite(fill), theme).toBeGreaterThanOrEqual(4.5);
      expect(contrastOnWhite(fill, brightness), `${theme} hover`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps chamfer clipping off interactive composer controls and supports stealth, focus, reduced-motion, and forced-colors", () => {
    const composerCss = NodeFS.readFileSync(NodePath.join(STYLES, "hud-composer.css"), "utf8");
    for (const [, selector, body] of composerCss.matchAll(/([^{}]+)\{([^}]*)\}/gu)) {
      if (
        !/\.hud-(?:cmd-deck|attach|perm|cta|cta-ghost|stop)\b/u.test(selector!) ||
        !/clip-path/u.test(body!)
      )
        continue;
      for (const part of selector!.split(",")) {
        expect(part.trim()).toMatch(/::(?:before|after)$/u);
      }
    }
    expect(composerCss).toMatch(/\.hud-perm\[data-security="elevated"\][^}]*--status-needs-you/su);
    expect(composerCss).toContain('.hud-perm[data-security="default-full"]');
    expect(composerCss).toMatch(
      /\.hud-cmd-deck\[data-security="elevated"\][^}]*--status-needs-you/su,
    );
    expect(workspaceCss).toContain("--hud-ultrathink-c");
    expect(composerCss).toContain(".hud-cmd-deck .hud-deck-model [data-model-trigger]");
    expect(composerCss).toContain(".hud-plan-beacon");
    expect(composerCss).toContain('[data-hud="stealth"]');
    expect(composerCss).toContain("[data-chat-focus]");
    expect(composerCss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(composerCss).toContain("@media (forced-colors: active)");
    expect(workspaceCss).not.toContain(".hud-quota");

    // Secondary inactive split panes outline only enabled Send and Queue (never Stop/Restart/Full Access).
    expect(composerCss).toMatch(
      /\[data-chat-pane\]\[data-split\]:not\(\[data-pane-active="true"\]\)\s*\.hud-cmd-deck\s*\.hud-cta:is\(\[data-hud-cta="transmit"\],\s*\[data-hud-cta="queue"\]\):not\(:disabled\)::before/su,
    );
    expect(composerCss).not.toMatch(
      /\[data-chat-pane\]\[data-split\]:not\(\[data-pane-active="true"\]\)[^}]*\.hud-stop/su,
    );
    // Focus preserves the amber Full Access rail (does not strip .hud-perm-rail under [data-chat-focus]).
    expect(composerCss).not.toMatch(
      /\[data-chat-focus\]\s*\.hud-perm\[data-security="elevated"\]\s*\.hud-perm-rail[^}]*background-image:\s*none/su,
    );
    expect(composerCss).not.toContain(".hud-composer-feedback");
    expect(composerCss).toContain("--pane-signal");
    // Short-pane height safety: shrinkable composer shell, bounded attachments, reserved bar, scroll fallback.
    expect(composerCss).toContain(".hud-composer-shell");
    expect(composerCss).toContain('.hud-composer-shell[data-composer-scroll="true"]');
    expect(composerCss).toContain(".hud-composer-attachments");
    expect(composerCss).toContain("--hud-composer-input-max");
  });
});
