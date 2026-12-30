import type {
  WireChatAttachment,
  WireProviderStatus,
  WireOrchestrationProjectShell,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireServerSettings,
  WireRunLedgerRollup,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { Composer, type ComposerProps, type ComposerSubmitPayload } from "./Composer.tsx";
import * as voiceBridge from "../state/voiceBridge.ts";
import * as providerOptions from "../state/providerOptions.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { NewThreadDraft } from "./NewThreadDraft.tsx";
import { SettingsModal } from "./SettingsModal.tsx";
import {
  findButton,
  findButtonByText,
  flushMicrotasks,
  makeActiveRun,
  makeClaudeProvider,
  makeLocalTurnItems,
  makeRunningTurn,
  makeProjection,
  makeProvider,
  makeRepoProject,
  makeThreadShell,
  setNativeValue,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { CockpitRpcClient } from "../wire/rpcClient.ts";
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

const T0 = "2026-11-27T10:00:00.000Z";

function makeBaseProjection(threadId = "thread-1"): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    threadId,
    {},
    { title: "Root Thread", projectId: "proj-a", runtimeMode: "auto", branch: "main" },
  );
}

function makeClaudeProviderWithUsageLimits(): WireProviderStatus {
  const { shortName: _shortName, ...opus } = makeClaudeProvider().models[0]!;
  return makeClaudeProvider({
    models: [opus],
    slashCommands: [{ name: "review", description: "Review code changes" }],
    usageLimits: {
      checkedAt: T0,
      windows: [
        {
          id: "5h",
          kind: "session",
          label: "5h session",
          usedPercent: 88,
          resetsAt: "2026-11-27T12:00:00.000Z",
        },
      ],
    },
  });
}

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
    let nextUploadId = 0;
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
        id: `upload-${++nextUploadId}-${file.name}`,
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

describe("Composer upload guards, status instruments, and draft races", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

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

    useCockpitStore.setState({
      providers,
      uploadAttachment,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-upload",
        projection: makeProjection(
          "thread-upload",
          makeRunningTurn({
            ...makeActiveRun("thread-upload", "run-live"),
            providerInstanceId: "claudeAgent",
            modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          }),
        ),
      },
    });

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
      setNativeValue(textarea, "Inspect this screenshot");
    });

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["img-bytes"], "diagram.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    act(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(container.textContent).toContain("Uploading file...");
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

    expect(container.textContent).not.toContain("Uploading file...");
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
      setNativeValue(textareaBefore, "Check after compare round-trip");
    });

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["png-bytes"], "roundtrip.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    act(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(container.textContent).toContain("Uploading file...");

    // Unmount Composer (e.g. switch to Compare or quarter-tile Inspector) while upload is in flight.
    act(() => {
      root.render(<div>Compare panel open</div>);
    });
    expect(container.querySelector("textarea")).toBeNull();

    // Remount Composer -> upload chip, status, and submit guard MUST still be active!
    act(() => {
      root.render(renderComposer());
    });

    expect(container.textContent).toContain("Uploading file...");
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

    expect(container.textContent).not.toContain("Uploading file...");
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
      setNativeValue(textarea, "Should wait for failed upload resolution");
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
      ...makeRunningTurn(runningRun),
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
    expect(compactPermBtn?.textContent?.trim()).toBe("Auto");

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
      setNativeValue(textarea, "Follow up check");
    });

    expect(readActivityItemType).not.toHaveBeenCalled();
    expect(container.querySelector("[data-quota-window]")).toBeNull();
    expect(container.textContent).not.toContain("7d 14%");
    const fullAccessPermBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Permissions: Full Access"]',
    );
    expect(fullAccessPermBtn).not.toBeNull();
    expect(fullAccessPermBtn?.getAttribute("data-permissions-compact")).toBeNull();
    expect(fullAccessPermBtn?.getAttribute("data-security")).toBe("elevated");
    expect(fullAccessPermBtn?.className).toContain("hud-perm");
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

    const makeAgentEntry = (key: string, subagentId: string, phase: "thinking" | "completed") => ({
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
      setNativeValue(textarea, "/");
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
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:first");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const file = new File([new Uint8Array(2048)], "dropped.png", { type: "image/png" });
    act(() => {
      const enterEvent = new Event("dragenter", { bubbles: true, cancelable: true });
      Object.defineProperty(enterEvent, "dataTransfer", {
        value: { types: ["Files"], files: [file] },
      });
      card.dispatchEvent(enterEvent);
    });
    expect(card.getAttribute("data-drag-over")).toBe("true");
    expect(container.textContent).toContain("Drop files to attach");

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
    expect(readyChip.querySelector("img")?.getAttribute("src")).toBe("blob:first");
    expect(create).toHaveBeenCalledWith(file);
    act(() =>
      useCockpitStore.getState().updateThreadDraft("thread-wait", (draft) => ({
        ...draft,
        attachments: [{ ...uploadedAttachment }],
      })),
    );
    expect(readyChip.querySelector("img")?.getAttribute("src")).toBe("blob:first");
    act(() =>
      useCockpitStore.getState().updateThreadDraft("thread-wait", (draft) => ({
        ...draft,
        attachments: [{ ...uploadedAttachment, id: "different-id" }],
      })),
    );
    expect(container.querySelector('[data-attachment-status="ready"] img')).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:first");
  });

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
      setNativeValue(textarea, "/");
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
      setNativeValue(textarea, "");
    });
    expect(textarea.style.height).toBe("");
  });

  it("Composer resets non-sticky ultrathink after sending, routes Enter vs Ctrl+Enter, and avoids draft clobbering during upload/send", async () => {
    let resolveSubmit: (() => void) | null = null;
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSubmit = resolve;
          }),
      );
    const onChangeModelSelection = vi.fn();
    const onChangeInteractionMode = vi.fn();
    const textareaRef = createRef<HTMLTextAreaElement>();

    let resolveUpload: ((attachment: WireChatAttachment) => void) | null = null;
    const uploadAttachment = vi.fn(
      () =>
        new Promise<WireChatAttachment>((resolve) => {
          resolveUpload = resolve;
        }),
    );

    useCockpitStore.setState({
      providers: [makeClaudeProviderWithUsageLimits()],
      uploadAttachment,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection(
          "thread-1",
          makeRunningTurn({
            ...makeActiveRun("thread-1", "run-live"),
            providerInstanceId: "claudeAgent",
            modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          }),
        ),
      },
      draftsByThreadId: { "thread-1": { text: "", attachments: [], ultrathink: true } },
    });

    act(() => {
      root.render(
        <Composer
          draftKey="thread-1"
          threadId="thread-1"
          providers={[makeClaudeProviderWithUsageLimits()]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          interactionMode="default"
          hasActiveRun={true}
          textareaRef={textareaRef}
          onChangeModelSelection={onChangeModelSelection}
          onChangeInteractionMode={onChangeInteractionMode}
          onSubmitMessage={onSubmitMessage}
        />,
      );
    });

    const ultrathinkBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Ultrathink"),
    );
    expect(ultrathinkBtn).toBeDefined();
    expect(ultrathinkBtn?.getAttribute("aria-pressed")).toBe("true");
    act(() => {
      ultrathinkBtn!.click();
    });
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.ultrathink).toBe(false);
    act(() => {
      useCockpitStore
        .getState()
        .updateThreadDraft("thread-1", (prev) => ({ ...prev, ultrathink: true }));
    });
    expect(
      Array.from(container.querySelectorAll("button"))
        .find((btn) => btn.textContent?.includes("Ultrathink"))
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => {
      setNativeValue(textarea, "Steer with deep reasoning");
    });

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });

    expect(onSubmitMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Steer with deep reasoning",
        intent: "steer",
        modelSelection: expect.objectContaining({
          options: expect.arrayContaining([{ id: "effort", value: "ultrathink" }]),
        }),
      }),
    );
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]).toBeUndefined();

    // Plain Enter while active run exists routes to queue.
    act(() => {
      setNativeValue(textarea, "Queue next check");
    });
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(onSubmitMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: "Queue next check",
        intent: "queue",
      }),
    );

    // Upload race: start upload, type text while upload is in flight, resolve upload -> text stays intact!
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const mockFile = new File(["png"], "shot.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [mockFile], configurable: true });
    act(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    act(() => {
      setNativeValue(textarea, "Typed while uploading");
    });
    await act(async () => {
      resolveUpload!({
        type: "image",
        id: "att-shot-1",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
      });
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.text).toBe(
      "Typed while uploading",
    );
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.attachments).toHaveLength(1);

    // Send race: submit, type new text while submit promise is in flight -> newly typed text is preserved!
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    act(() => {
      setNativeValue(textarea, "Next follow-up typed mid-send");
    });
    await act(async () => {
      resolveSubmit!();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.text).toBe(
      "Next follow-up typed mid-send",
    );
  });
});

describe("Composer slash commands and layout", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));

  const onSubmitMessage = vi.fn().mockResolvedValue(undefined);
  const onStopActiveRun = vi.fn();
  const onChangeInteractionMode = vi.fn();
  const render = (props: Partial<ComposerProps> = {}) => {
    act(() =>
      root.render(
        <Composer
          draftKey="slash"
          threadId="slash"
          providers={[provider]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          interactionMode="default"
          hasActiveRun={false}
          textareaRef={textareaRef}
          onChangeModelSelection={vi.fn()}
          onChangeInteractionMode={onChangeInteractionMode}
          onSubmitMessage={onSubmitMessage}
          onStopActiveRun={onStopActiveRun}
          {...props}
        />,
      ),
    );
  };
  const textareaRef = createRef<HTMLTextAreaElement>();
  const type = (text: string) => act(() => setNativeValue(textareaRef.current!, text));
  const press = async (init: KeyboardEventInit, timeStamp?: number) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    if (timeStamp !== undefined) Object.defineProperty(event, "timeStamp", { value: timeStamp });
    await act(async () => {
      textareaRef.current!.dispatchEvent(event);
      await Promise.resolve();
    });
    return event;
  };
  const draftText = () => useCockpitStore.getState().draftsByThreadId.slash?.text;
  const menu = () => container.querySelector('[role="listbox"]');

  beforeEach(() => {
    onSubmitMessage.mockClear();
    onStopActiveRun.mockClear();
    onChangeInteractionMode.mockClear();
  });

  it("marks only active IME composition on the voice textarea", () => {
    render();
    const textarea = textareaRef.current!;
    expect(textarea.hasAttribute("data-composing")).toBe(false);
    act(
      () =>
        void textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })),
    );
    expect(textarea.dataset.composing).toBe("true");
    act(
      () => void textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })),
    );
    expect(textarea.hasAttribute("data-composing")).toBe(false);
  });

  it.each([
    ["steer", "A", "B"],
    ["restart", "A", "B"],
    ["send", null, "B"],
    ["steer", "A", "A"],
    ["send", null, null],
  ] as const)(
    "checks the queued voice %s against the live run (%s to %s)",
    async (intent, before, after) => {
      const queue = vi
        .spyOn(voiceBridge, "queueSubmitAfterVoice")
        .mockImplementation(() => undefined);
      const session = (id: string | null) => ({
        ...createInitialActiveThreadState(),
        threadId: "slash",
        projection: makeProjection(
          "slash",
          id
            ? makeRunningTurn(makeActiveRun("slash", id), {
                supportsActiveSteering: intent === "steer",
                supportsSteeringByInterruptRestart: intent === "restart",
              })
            : {},
        ),
      });
      useCockpitStore.setState({
        activeThreadId: "slash",
        activeThread: session(before),
        voiceBusyDraftKey: "slash",
      });
      render({
        hasActiveRun: before !== null,
        modelSelection: makeActiveRun("slash", "A").modelSelection,
      });
      type("partial");
      await press({ key: "Enter", ctrlKey: true });
      expect(queue).toHaveBeenCalledExactlyOnceWith("slash", intent, expect.any(Function));
      type("final transcript");
      act(() =>
        useCockpitStore.setState({ activeThread: session(after), voiceBusyDraftKey: null }),
      );
      await act(async () => queue.mock.calls[0]![2](intent));
      if (before === after) {
        expect(onSubmitMessage).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ text: "final transcript", intent }),
        );
      } else {
        expect(onSubmitMessage).not.toHaveBeenCalled();
        expect(draftText()).toBe("final transcript");
      }
    },
  );

  it("applies a mode command and keeps its text, and refuses text after /stop", async () => {
    render();
    type("/plan build the cockpit");
    await press({ key: "Enter" });
    expect(onChangeInteractionMode).toHaveBeenCalledWith("plan");
    expect(draftText()).toBe("build the cockpit");

    type("/stop right now");
    await press({ key: "Enter" });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "/stop does not take a message",
    );
    expect(draftText()).toBe("/stop right now");
    expect(onStopActiveRun).not.toHaveBeenCalled();
    expect(onSubmitMessage).not.toHaveBeenCalled();
  });

  it("leaves Shift+Enter to the textarea while the slash menu is open", async () => {
    render();
    type("/stop");
    expect(menu()).not.toBeNull();
    expect((await press({ key: "Enter", shiftKey: true })).defaultPrevented).toBe(false);
    expect(onStopActiveRun).not.toHaveBeenCalled();
    await press({ key: "Enter" });
    expect(onStopActiveRun).toHaveBeenCalledTimes(1);
  });

  it("closes the slash menu on an outside press but not on one in the textarea", () => {
    render();
    type("/");
    const pressOn = (target: EventTarget) =>
      act(() => void target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    pressOn(textareaRef.current!);
    expect(menu()).not.toBeNull();
    pressOn(document.body);
    expect(menu()).toBeNull();
    expect(draftText()).toBe("/");
  });

  it("starts the idle queue head only for an unclaimed Ctrl+Enter in an empty composer", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 4 });
    const queued = {
      ...makeActiveRun("slash", "queued"),
      status: "queued" as const,
      startedAt: null,
    };
    const projection = makeProjection("slash", {
      runs: [queued],
      messages: [
        {
          id: queued.userMessageId,
          threadId: "slash",
          runId: queued.id,
          nodeId: null,
          createdBy: "user",
          creationSource: "web",
          role: "user",
          text: "Next",
          attachments: [],
          streaming: false,
          createdAt: T0,
          updatedAt: T0,
        },
      ],
    });
    useCockpitStore.setState({
      activeThreadId: "slash",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "slash",
        projection,
        synchronized: true,
      },
      dispatchCommand,
    });
    render();
    const chord = { key: "Enter", ctrlKey: true };
    for (const init of [
      { ctrlKey: false },
      { repeat: true },
      { shiftKey: true },
      { altKey: true },
      { metaKey: true },
      { isComposing: true },
      { keyCode: 229 },
    ]) {
      await press({ ...chord, ...init });
    }
    act(() => useCockpitStore.setState({ settingsModalOpen: true }));
    await press(chord);
    act(() => useCockpitStore.setState({ settingsModalOpen: false }));
    const picker = container.querySelector<HTMLButtonElement>("[data-model-trigger]")!;
    act(() => picker.click());
    await press(chord);
    act(() => picker.click());
    act(() => useCockpitStore.setState({ voiceBusyDraftKey: "other" }));
    await press(chord);
    act(() =>
      useCockpitStore.setState({
        voiceBusyDraftKey: null,
        pendingUploadsByDraftKey: {
          slash: [
            {
              id: "up",
              file: new File(["x"], "x.png"),
              name: "x.png",
              mimeType: "image/png",
              status: "uploading",
            },
          ],
        },
      }),
    );
    await press(chord);
    act(() => useCockpitStore.setState({ pendingUploadsByDraftKey: {} }));
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect((await press(chord)).defaultPrevented).toBe(true);
    expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "queued-run.start", threadId: "slash", runId: queued.id }),
    );
    expect(onSubmitMessage).not.toHaveBeenCalled();
  });

  it("ignores Ctrl+Enter on an emptied composer for 500 ms after any submission", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 4 });
    const runs = ["a", "b", "c"].map((id, queuePosition) => ({
      ...makeActiveRun("slash", id),
      status: "queued" as const,
      startedAt: null,
      userMessageId: id,
      queuePosition,
    }));
    const projection = makeProjection("slash", {
      runs,
      messages: runs.map(({ id }) => ({
        id,
        threadId: "slash",
        runId: id,
        nodeId: null,
        createdBy: "user",
        creationSource: "web",
        role: "user",
        text: id,
        attachments: [],
        streaming: false,
        createdAt: T0,
        updatedAt: T0,
      })),
    });
    const showQueueFrom = (index: number) =>
      useCockpitStore.setState({
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "slash",
          projection: { ...projection, runs: runs.slice(index) },
          synchronized: true,
        },
      });
    useCockpitStore.setState({ activeThreadId: "slash", dispatchCommand });
    showQueueFrom(0);
    render();
    const chord = { key: "Enter", ctrlKey: true };
    const started = () => dispatchCommand.mock.calls.map(([command]) => command.runId);

    await press(chord, 1000);
    expect(started()).toEqual(["a"]);
    act(() => showQueueFrom(1));
    await press(chord, 1499);
    expect(started()).toEqual(["a"]);
    await press(chord, 1500);
    expect(started()).toEqual(["a", "b"]);
    act(() => showQueueFrom(2));

    type("Typed message");
    await press(chord, 3000);
    expect(onSubmitMessage).toHaveBeenCalledTimes(1);
    expect(draftText() ?? "").toBe("");
    await press(chord, 3200);
    expect(started()).toEqual(["a", "b"]);
    await press(chord, 3500);
    expect(started()).toEqual(["a", "b", "c"]);
    expect(onSubmitMessage).toHaveBeenCalledTimes(1);
  });

  it("never sends a populated draft from a held Enter", async () => {
    useCockpitStore.setState({
      activeThreadId: "slash",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "slash",
        projection: makeProjection("slash", makeRunningTurn(makeActiveRun("slash", "run"))),
        synchronized: true,
      },
    });
    for (const hasActiveRun of [true, false]) {
      if (!hasActiveRun) {
        act(() =>
          useCockpitStore.setState((state) => ({
            activeThread: { ...state.activeThread, projection: makeProjection("slash") },
          })),
        );
      }
      render({ hasActiveRun });
      type("> Quoted reply\n\n");
      for (const ctrlKey of [false, true]) {
        const held = await press({ key: "Enter", repeat: true, ctrlKey });
        expect(held.defaultPrevented).toBe(true);
      }
      expect(onSubmitMessage).not.toHaveBeenCalled();
      expect(draftText()).toBe("> Quoted reply\n\n");
    }
    await press({ key: "Enter" });
    expect(onSubmitMessage).toHaveBeenCalledTimes(1);
  });

  it("discloses the five highest-priority background tasks only on a waiting root", () => {
    const thread = makeThreadShell("slash", {
      pendingBackgroundTasks: [
        { kind: "command", taskId: "1", command: "vp test" },
        { kind: "monitor", taskId: "2", description: "Watch builds" },
        { kind: "background_task", taskId: "fallback" },
        { kind: "command", taskId: "4", command: "hidden command" },
        { kind: "subagent", taskId: "5", description: "Review changes", awaited: true },
        {
          kind: "subagent",
          taskId: "6",
          description: "Approve build",
          awaited: true,
          needsUserAction: true,
        },
      ],
    });
    const update = (shellThread = thread, status: "waiting" | "running" = "waiting") => {
      act(() => {
        useCockpitStore.setState({
          activeThreadId: "slash",
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId: "slash",
            projection: makeProjection("slash", {
              runs: [{ ...makeActiveRun("slash", "run"), status }],
            }),
          },
          shell: { ...createInitialShellState(), threadsById: { slash: shellThread } },
        });
      });
    };
    update();
    render({ hasActiveRun: true });
    const details = container.querySelector("details")!;
    const summary = details.querySelector("summary")!;
    expect(container.textContent).toContain("Waiting for input...");
    expect(container.textContent).not.toContain("Waiting on background tasks...");
    expect(details.open).toBe(false);
    expect(summary.textContent).toBe("Background tasks · 6 Needs your input");
    expect(summary.querySelector("span")?.className).toContain("var(--status-needs-you)");
    act(() => details.querySelector("summary")!.click());
    expect(details.open).toBe(true);
    expect(Array.from(details.querySelectorAll("li [title]"), (row) => row.textContent)).toEqual([
      "Approve build",
      "Review changes",
      "vp test",
      "Watch builds",
      "fallback",
    ]);
    expect(details.textContent).toContain("1 more");
    expect(details.textContent).not.toContain("hidden command");
    update({ ...thread, pendingBackgroundTasks: thread.pendingBackgroundTasks!.slice(0, 5) });
    expect(container.textContent).toContain("Waiting on background tasks...");
    expect(summary.textContent).toBe("Background tasks · 5");
    update({ ...thread, pendingBackgroundTasks: [] });
    expect(container.querySelector("details")).toBeNull();
    expect(container.textContent).toContain("Waiting for input...");
    update({
      ...thread,
      lineage: {
        parentThreadId: "parent",
        rootThreadId: "parent",
        relationshipToParent: "subagent",
      },
    });
    expect(container.querySelector("details")).toBeNull();
    update(thread, "running");
    expect(container.querySelector("details")).toBeNull();
  });

  it("updates tool activity without rendering Composer for tool or unrelated shell updates", () => {
    const run = makeActiveRun("slash", "run");
    const projection = makeProjection("slash", { runs: [run] });
    const activeThread = { ...createInitialActiveThreadState(), threadId: "slash", projection };
    const shell = {
      ...createInitialShellState(),
      threadsById: { slash: makeThreadShell("slash") },
    };
    useCockpitStore.setState({ activeThreadId: "slash", activeThread, shell });
    // Composer resolves the provider's visual identity on every render.
    const renders = vi.spyOn(providerOptions, "resolveProviderIdentityMeta");
    try {
      render({ hasActiveRun: true });
      expect(renders).toHaveBeenCalled();
      renders.mockClear();
      act(() => {
        useCockpitStore.setState({
          shell: {
            ...shell,
            threadsById: {
              slash: { ...shell.threadsById.slash, itemCount: 2 },
              other: makeThreadShell("other"),
            },
          },
        });
      });
      expect(renders).not.toHaveBeenCalled();

      for (const status of ["running", "completed"] as const) {
        const item = {
          id: "command",
          threadId: "slash",
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "command_execution" as const,
          status,
          title: "Checking files",
          input: "ls",
          startedAt: T0,
          completedAt: status === "completed" ? T0 : null,
          updatedAt: T0,
        };
        act(() => {
          useCockpitStore.setState({
            activeThread: {
              ...activeThread,
              projection: {
                ...projection,
                runs: [{ ...run }],
                turnItems: [item],
                visibleTurnItems: makeLocalTurnItems([item]),
              },
            },
          });
        });
        expect(container.textContent).toContain(
          status === "running" ? "Checking files" : "Working...",
        );
        expect(renders).not.toHaveBeenCalled();
      }
      type("draft");
      expect(renders).toHaveBeenCalled();
    } finally {
      renders.mockRestore();
    }
  });

  it("measures its layout for draft changes, not for unrelated renders", () => {
    render();
    const measure = vi.spyOn(HTMLTextAreaElement.prototype, "offsetWidth", "get");
    try {
      render({ onSubmitMessage: vi.fn() });
      expect(measure).not.toHaveBeenCalled();
      type("/plan ");
      expect(measure).toHaveBeenCalled();
    } finally {
      measure.mockRestore();
    }
  });

  it("requests the workspace's commands once per cwd and lists them", () => {
    const refreshProviders = vi.fn().mockResolvedValue([]);
    useCockpitStore.setState({ refreshProviders });
    render({ cwd: "/repo/a" });
    render({ cwd: "/repo/a", hasActiveRun: false });
    expect(refreshProviders).toHaveBeenCalledExactlyOnceWith({
      instanceId: "claudeAgent",
      cwd: "/repo/a",
      workspaceSnapshotsOnDemand: true,
    });
    const scanned: WireProviderStatus = {
      ...provider,
      workspaceSnapshots: [
        { cwd: "/repo/b", checkedAt: T0, slashCommands: [{ name: "deploy-b" }], skills: [] },
      ],
    };
    render({ cwd: "/repo/b", providers: [scanned] });
    expect(refreshProviders).toHaveBeenCalledTimes(1);
    type("/deploy");
    expect(menu()?.textContent).toContain("/deploy-b");
  });

  it("scans the workspace for a provider that reports no models", () => {
    const refreshProviders = vi.fn().mockResolvedValue([]);
    useCockpitStore.setState({ refreshProviders });
    render({ cwd: "/repo/a", providers: [{ ...provider, models: [] }] });
    expect(refreshProviders).toHaveBeenCalledTimes(1);
    render({ cwd: "/repo/a", providers: [{ ...provider, models: [], enabled: false }] });
    expect(refreshProviders).toHaveBeenCalledTimes(1);
  });

  it("retries a failed workspace scan on reconnect and when the slash menu toggles, never by itself", async () => {
    const refreshProviders = vi.fn().mockRejectedValue(new Error("Socket closed"));
    useCockpitStore.setState({ refreshProviders, connectionState: "reconnecting" });
    render({ cwd: "/repo/a" });
    await flushMicrotasks();
    render({ cwd: "/repo/a", hasActiveRun: true });
    type("/");
    await flushMicrotasks();
    expect(refreshProviders).toHaveBeenCalledTimes(1);

    // Still failing after the reconnect: one more try, then it waits for the slash menu.
    act(() => useCockpitStore.setState({ connectionState: "connected" }));
    await flushMicrotasks();
    render({ cwd: "/repo/a" });
    await flushMicrotasks();
    expect(refreshProviders).toHaveBeenCalledTimes(2);

    refreshProviders.mockResolvedValue([]);
    type("hello");
    await flushMicrotasks();
    expect(refreshProviders).toHaveBeenCalledTimes(3);
    type("/");
    await flushMicrotasks();
    expect(refreshProviders).toHaveBeenCalledTimes(3);
  });

  it("ignores Shift+Tab, Ctrl+Tab, and repeated Enter on /stop, /fork, /settle and completes only on unmodified Tab", () => {
    const onStopActiveRun = vi.fn();
    const onForkThread = vi.fn();
    const onSettleThread = vi.fn();
    render({
      onStopActiveRun,
      onForkThread,
      onSettleThread,
    });
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;

    for (const [prefix, full, spy] of [
      ["/sto", "/stop", onStopActiveRun],
      ["/for", "/fork", onForkThread],
      ["/set", "/settle", onSettleThread],
    ] as const) {
      type(prefix);
      expect(menu()).not.toBeNull();

      const shiftTab = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        textarea.dispatchEvent(shiftTab);
      });
      expect(shiftTab.defaultPrevented).toBe(false);
      expect(spy).not.toHaveBeenCalled();
      expect(useCockpitStore.getState().draftsByThreadId.slash?.text).toBe(prefix);

      const ctrlTab = new KeyboardEvent("keydown", {
        key: "Tab",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        textarea.dispatchEvent(ctrlTab);
      });
      expect(ctrlTab.defaultPrevented).toBe(false);
      expect(spy).not.toHaveBeenCalled();

      const repeatedEnter = new KeyboardEvent("keydown", {
        key: "Enter",
        repeat: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        textarea.dispatchEvent(repeatedEnter);
      });
      expect(repeatedEnter.defaultPrevented).toBe(true);
      expect(spy).not.toHaveBeenCalled();
      expect(useCockpitStore.getState().draftsByThreadId.slash?.text).toBe(prefix);

      // Unmodified Tab completes the command text without executing side-effecting builtins.
      const plainTab = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        textarea.dispatchEvent(plainTab);
      });
      expect(plainTab.defaultPrevented).toBe(true);
      expect(spy).not.toHaveBeenCalled();
      expect(useCockpitStore.getState().draftsByThreadId.slash?.text).toBe(full);
    }

    // Mode builtins also complete text only on Tab and execute on Enter.
    const onChangeInteractionMode = vi.fn();
    render({
      onStopActiveRun,
      onForkThread,
      onSettleThread,
      onChangeInteractionMode,
    });
    const nextTextarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    type("/pl");
    expect(menu()).not.toBeNull();
    const tabPlan = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      nextTextarea.dispatchEvent(tabPlan);
    });
    expect(tabPlan.defaultPrevented).toBe(true);
    expect(onChangeInteractionMode).not.toHaveBeenCalled();
    expect(useCockpitStore.getState().draftsByThreadId.slash?.text).toBe("/plan ");

    type("/sto");
    expect(menu()).not.toBeNull();
    act(() => {
      nextTextarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(onStopActiveRun).toHaveBeenCalledTimes(1);
    expect(useCockpitStore.getState().draftsByThreadId.slash?.text).toBe("");
  });

  it("does not revert a concurrent model switch when an ultrathink send resolves", async () => {
    let resolveSubmit!: () => void;
    const onSubmitMessage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const onChangeModelSelection = vi.fn();
    const claudeProvider = makeClaudeProviderWithUsageLimits();
    const modelA = { instanceId: "claudeAgent", model: "claude-opus-4-6" };
    const modelB = { instanceId: "claudeAgent", model: "claude-sonnet-4-6" };

    useCockpitStore.setState({
      providers: [claudeProvider],
      draftsByThreadId: {
        slash: { text: "Deep check", attachments: [], ultrathink: true },
      },
    });
    render({
      providers: [claudeProvider],
      modelSelection: modelA,
      onChangeModelSelection,
      onSubmitMessage,
    });

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(onSubmitMessage).toHaveBeenCalledTimes(1);

    // Operator switches to modelB while the ultrathink send is still in flight.
    render({
      providers: [claudeProvider],
      modelSelection: modelB,
      onChangeModelSelection,
      onSubmitMessage,
    });

    await act(async () => {
      resolveSubmit();
      await flushMicrotasks();
    });
    expect(onChangeModelSelection).not.toHaveBeenCalled();
  });
});

describe("Composer voice feedback", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  const remote = {
    type: "voiceStateChanged",
    source: "voice_control",
    phase: "recording",
    targetThreadId: null,
    captureId: "cli",
    startedAtMs: Date.parse(T0),
  } as const;
  const notify = (command: Partial<Parameters<typeof voiceBridge.notifyRemoteVoiceState>[0]>) =>
    act(() => voiceBridge.notifyRemoteVoiceState({ ...remote, ...command }, "a"));
  const pane = (key: string) => container.querySelector<HTMLElement>(`[data-pane="${key}"]`)!;
  const button = (label: string) =>
    pane("a").querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

  async function render(voice: Partial<NonNullable<WireServerSettings["voice"]>> = {}) {
    vi.useFakeTimers({
      toFake: [
        "Date",
        "setInterval",
        "clearInterval",
        "requestAnimationFrame",
        "cancelAnimationFrame",
      ],
    });
    vi.setSystemTime(T0);
    const settings = { voice: { enabled: true, language: "auto", ...voice } };
    useCockpitStore.setState({ settings: settings as WireServerSettings });
    act(() =>
      root.render(
        ["a", "b"].map((key) => (
          <div key={key} data-pane={key}>
            <Composer
              draftKey={key}
              threadId={key}
              projectId="project"
              providers={[]}
              modelSelection={null}
              hasActiveRun={false}
              interactionMode="default"
              textareaRef={createRef<HTMLTextAreaElement>()}
              onChangeModelSelection={vi.fn()}
              onSubmitMessage={vi.fn()}
            />
          </div>
        )),
      ),
    );
    await act(() => vi.dynamicImportSettled());
  }

  it("marks live words in the owning composer until the final arrives", async () => {
    await render();
    notify({ partialText: "hello world" });
    act(() => vi.advanceTimersToNextFrame());
    const tokens = (key: string) =>
      Array.from(
        pane(key).querySelectorAll(".hud-composer-tok-voice-partial"),
        (token) => token.textContent,
      );
    expect(tokens("a")).toEqual(["hello world"]);
    expect(tokens("b")).toEqual([]);
    expect(pane("a").querySelector("textarea")!.dataset.syntaxActive).toBe("true");
    act(() =>
      voiceBridge.deliverRemoteDictation("a", {
        text: "Hello world.",
        mode: "append",
        captureId: "cli",
      }),
    );
    expect(pane("a").querySelector("textarea")!.value).toBe("Hello world.");
    expect(pane("a").querySelector(".hud-composer-highlight")).toBeNull();
  });

  it("shows the meter, hints, transport and a persistent limit notice for CLI captures", async () => {
    await render();
    notify({});
    const level = (atMs: number, rms: number, peak: number) =>
      act(() => {
        vi.setSystemTime(Date.parse(T0) + atMs);
        voiceBridge.notifyRemoteVoiceLevel({
          type: "voiceLevel",
          source: "voice_control",
          captureId: "cli",
          rms,
          peak,
        });
      });
    expect(pane("a").querySelectorAll('svg[width="72"] rect')).toHaveLength(24);
    level(0, 0, 0);
    expect(pane("a").textContent).not.toContain("No sound detected");
    level(2000, 0, 0);
    expect(pane("a").textContent).toContain("No sound detected");
    level(2100, 0.5, 1);
    expect(pane("a").textContent).not.toContain("No sound detected");
    expect(pane("a").textContent).toContain("Clipping");
    notify({ phase: "transcribing", truncatedByCap: true, transport: "batch" });
    expect(pane("a").textContent).toContain("Transcribing...Batch");
    act(() =>
      voiceBridge.deliverRemoteDictation("a", { text: "Hi", mode: "append", captureId: "cli" }),
    );
    expect(pane("a").textContent).toContain("Recording limit reached");
    expect(pane("b").textContent).not.toContain("Recording limit reached");
    act(() => button("Dismiss notice")!.click());
    expect(pane("a").textContent).not.toContain("Recording limit reached");
  });

  it("counts down the last 15 seconds and names the final pass", async () => {
    await render();
    const client = new CockpitRpcClient();
    const subscribe = vi
      .spyOn(client, "subscribe")
      .mockReturnValue({ requestId: "1", unsubscribe: vi.fn() });
    useCockpitStore.setState({ getVoiceRuntime: () => ({ epoch: 1, client }) });
    act(() => button("Start recording")!.click());
    const { onValue } = subscribe.mock.calls[0]![2];
    act(() =>
      onValue({
        type: "ready",
        captureId: "app",
        startedAtMs: Date.parse(T0),
        maxDurationMs: 60_000,
      }),
    );
    const countdown = () => pane("a").querySelector('[title="Time remaining"]')?.textContent;
    act(() => vi.advanceTimersByTime(44_000));
    expect(countdown()).toBeUndefined();
    act(() => vi.advanceTimersByTime(1_000));
    expect(countdown()).toBe("0:15");
    act(() => vi.advanceTimersByTime(17_000));
    expect(countdown()).toBe("0:00");
    act(() =>
      onValue({
        type: "transcribing",
        captureId: "app",
        durationMs: 60_000,
        truncatedByCap: true,
        transport: "dual_pass",
      }),
    );
    expect(pane("a").textContent).toContain("Final pass...");
  });

  it("names the shortcut on the microphone and cycles the dictation language", async () => {
    const modifiers = { altKey: true, ctrlKey: false, shiftKey: false, metaKey: false };
    await render({ shortcut: { code: "KeyV", key: "v", ...modifiers } });
    expect(button("Start recording (Alt+V)")!.title).toBe("Start recording (Alt+V)");
    const setVoice = (patch: object) =>
      useCockpitStore.setState(({ settings }) => ({
        settings: { ...settings!, voice: { ...settings!.voice!, ...patch } },
      }));
    act(() => setVoice({ shortcut: { code: "F13", key: "F13", ...modifiers, altKey: false } }));
    expect(button("Start recording (F13)")).not.toBeNull();

    const updateSettings = vi.fn(async ({ patch }: { patch: { voice?: object } }) => {
      setVoice(patch.voice!);
      return useCockpitStore.getState().settings!;
    });
    useCockpitStore.setState({ updateSettings });
    for (const [label, language] of [
      ["Auto", "en"],
      ["EN", "fr"],
      ["FR", "auto"],
    ]) {
      const toggle = button(`Dictation language: ${label}`)!;
      expect(toggle.textContent).toBe(label);
      await act(async () => toggle.click());
      expect(updateSettings).toHaveBeenLastCalledWith({ patch: { voice: { language } } });
    }
    updateSettings.mockRejectedValueOnce(new Error("offline"));
    await act(async () => button("Dictation language: Auto")!.click());
    expect(useCockpitStore.getState().lastError).toBe("offline");
    expect(button("Dictation language: Auto")!.disabled).toBe(false);
  });
});
