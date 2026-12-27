import type {
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2TurnItem,
  WireProviderStatus,
  WireWorktreeSetupSnapshot,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  findButton,
  makeActiveRun,
  makeClaudeProvider,
  makeLocalTurnItems,
  makeProject,
  makeProjection,
  makeThreadShell,
  refsResult,
  T0,
  T1,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { Composer } from "./Composer.tsx";
import { ContextBreakdownPopover } from "./ContextBreakdownPopover.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { ModelPickerPopover } from "./ModelPickerPopover.tsx";
import { NewThreadDraft } from "./NewThreadDraft.tsx";
import { QueueTray } from "./QueueTray.tsx";
import { SynapticPlanStrip } from "./synaptic/SynapticPlanStrip.tsx";
import { WorktreeSetupStrip } from "./WorktreeSetupStrip.tsx";

async function switchLanguage(next: "en" | "sr-Cyrl") {
  await act(async () => {
    await setLanguage(next);
  });
}

describe("Composer domain Serbian Cyrillic localization", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  afterEach(async () => {
    await switchLanguage("en");
  });

  it("localizes open background task details and preserves provider descriptions", async () => {
    const threadId = "waiting";
    const shell = makeThreadShell(threadId, {
      pendingBackgroundTasks: [
        { kind: "command", taskId: "build", command: "vp build", awaited: true },
        { kind: "subagent", taskId: "review", description: "Review PR", needsUserAction: true },
      ],
    });
    useCockpitStore.setState({
      shell: { ...useCockpitStore.getState().shell, threadsById: { [threadId]: shell } },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeProjection(threadId, {
          runs: [{ ...makeActiveRun(threadId, "run"), status: "waiting" }],
        }),
      },
    });
    act(() =>
      root.render(
        <Composer
          draftKey={threadId}
          threadId={threadId}
          providers={[]}
          modelSelection={null}
          interactionMode="default"
          hasActiveRun
          textareaRef={createRef<HTMLTextAreaElement>()}
          onChangeModelSelection={vi.fn()}
          onSubmitMessage={vi.fn()}
        />,
      ),
    );
    const details = container.querySelector("details")!;
    act(() => details.querySelector("summary")!.click());
    expect(details.textContent).toContain("Needs your input");
    await switchLanguage("sr-Cyrl");
    expect(details.open).toBe(true);
    expect(details.textContent).toContain("Позадински задаци · 2");
    expect(details.textContent).toContain("Потребан је ваш унос");
    expect(details.textContent).toContain("Чека се завршетак");
    expect(details.textContent).toContain("Review PR");
    expect(details.textContent).toContain("vp build");
  });

  it("live-switches Composer labels, permissions pill, slash commands, and active run status while preserving IDs and server text", async () => {
    const provider = makeClaudeProvider({
      slashCommands: [
        { name: "deploy", description: "Custom server deploy command" },
        { name: "lint" },
      ],
    });
    const run = makeActiveRun("thread-1", "run-1");
    const reasoningItem: WireOrchestrationV2TurnItem = {
      id: "item-1",
      threadId: "thread-1",
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      ordinal: 1,
      type: "reasoning",
      status: "running",
      title: null,
      text: "Thinking through the plan",
      startedAt: T0,
      updatedAt: T0,
      completedAt: null,
      streaming: true,
      nativeItemRef: null,
      parentItemId: null,
    };
    const projection: WireOrchestrationV2ThreadProjection = makeProjection("thread-1", {
      runs: [run],
      turnItems: [reasoningItem],
      visibleTurnItems: makeLocalTurnItems([reasoningItem]),
    });
    useCockpitStore.setState({
      activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1", projection },
      draftsByThreadId: { "thread-1": { text: "/", attachments: [] } },
    });

    const onChangeRuntimeMode = vi.fn();
    const textareaRef = createRef<HTMLTextAreaElement>();
    act(() => {
      root.render(
        <Composer
          draftKey="thread-1"
          threadId="thread-1"
          providers={[provider]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          runtimeMode="full-access"
          interactionMode="default"
          hasActiveRun={true}
          showPermissionsPill={true}
          textareaRef={textareaRef}
          onChangeModelSelection={vi.fn()}
          onChangeRuntimeMode={onChangeRuntimeMode}
          onChangeInteractionMode={vi.fn()}
          onSubmitMessage={vi.fn(async () => undefined)}
          onStopActiveRun={vi.fn()}
        />,
      );
    });

    // Open permissions menu in English first.
    const permTrigger = container.querySelector<HTMLButtonElement>(
      'button[data-runtime-mode="full-access"]',
    );
    expect(permTrigger?.textContent).toContain("Full Access");
    act(() => permTrigger!.click());
    expect(container.textContent).toContain("Thinking...");
    expect(container.textContent).toContain("/clear");
    expect(container.textContent).toContain("Start the next turn with fresh context.");
    expect(container.textContent).toContain("Custom server deploy command");

    // Live-switch while mounted to Serbian Cyrillic.
    await switchLanguage("sr-Cyrl");
    expect(permTrigger?.textContent).toContain("Пун приступ");
    expect(container.textContent).toContain("Прихвати измене");
    expect(container.textContent).toContain("Увек питај");
    expect(container.textContent).toContain(
      "Агент може да извршава команде у терминалу и мења датотеке без ваше потврде.",
    );
    expect(container.textContent).toContain("Размишља...");
    expect(container.textContent).toContain("/clear");
    expect(container.textContent).toContain("Покрените следећи потез са свежим контекстом.");
    expect(container.textContent).toContain("Команда провајдера.");
    // Provider-supplied custom description stays intact.
    expect(container.textContent).toContain("Custom server deploy command");

    // Clicking a translated runtime mode still dispatches the exact wire mode ID.
    const acceptEditsOption = container.querySelector<HTMLButtonElement>(
      'button[data-option-mode="auto-accept-edits"]',
    );
    expect(acceptEditsOption).not.toBeNull();
    act(() => acceptEditsOption!.click());
    expect(onChangeRuntimeMode).toHaveBeenCalledWith("auto-accept-edits");

    // Switching back to English restores original strings cleanly (including WeakMap-backed run activity).
    await switchLanguage("en");
    expect(container.textContent).toContain("Thinking...");
    expect(container.textContent).toContain("Start the next turn with fresh context.");
  });

  it("translates ModelPicker and ModelPickerPopover built-in options while preserving model names, provider names, and payloads", async () => {
    const claude: WireProviderStatus = makeClaudeProvider({
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          shortName: "Opus 4.6",
          isCustom: false,
          badge: "new",
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Reasoning",
                type: "select",
                role: "reasoning",
                currentValue: "high",
                promptInjectedValues: ["ultrathink"],
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High", isDefault: true },
                  { id: "custom-tier", label: "Vendor Turbo" },
                ],
              },
              {
                id: "fastMode",
                label: "Fast Mode",
                type: "boolean",
                role: "mode",
                currentValue: false,
              },
            ],
          },
        },
      ],
    });

    const onSelectModel = vi.fn();
    const onChangeInteractionMode = vi.fn();
    act(() => {
      root.render(
        <div>
          <ModelPicker
            providers={[claude]}
            modelSelection={{
              instanceId: "claudeAgent",
              model: "claude-opus-4-6",
              options: [{ id: "effort", value: "high" }],
            }}
            interactionMode="default"
          />
          <ModelPickerPopover
            providers={[claude]}
            modelSelection={{
              instanceId: "claudeAgent",
              model: "claude-opus-4-6",
              options: [{ id: "effort", value: "high" }],
            }}
            interactionMode="default"
            align="left"
            placement="bottom"
            onSelectModel={onSelectModel}
            onChangeInteractionMode={onChangeInteractionMode}
            onClose={vi.fn()}
          />
        </div>,
      );
    });

    expect(container.querySelector('[data-model-effort="true"]')?.textContent).toBe("High");

    await switchLanguage("sr-Cyrl");
    expect(container.querySelector('[data-model-effort="true"]')?.textContent).toBe("Високо");
    expect(
      container.querySelector('button[data-model-trigger="true"]')?.getAttribute("aria-label"),
    ).toBe("Изабери провајдера и модел");
    expect(container.textContent).toContain("Claude Opus 4.6");
    expect(container.textContent).toContain("Ново");
    expect(container.textContent).toContain("Расуђивање");
    expect(container.textContent).toContain("Ниско");
    expect(container.textContent).toContain("Брзи режим");
    expect(container.textContent).toContain("Ultrathink");
    expect(container.textContent).toContain("Подразумевано");
    expect(container.textContent).toContain("План");
    // Server-provided custom choice label stays verbatim.
    expect(container.textContent).toContain("Vendor Turbo");

    // Selecting translated option still sends raw option ID and value.
    const lowButton = findButton(container, "Ниско");
    expect(lowButton).toBeDefined();
    act(() => lowButton!.click());
    expect(onSelectModel).toHaveBeenCalledWith({
      instanceId: "claudeAgent",
      model: "claude-opus-4-6",
      options: [{ id: "effort", value: "low" }],
    });

    const planButton = findButton(container, "План");
    expect(planButton).toBeDefined();
    act(() => planButton!.click());
    expect(onChangeInteractionMode).toHaveBeenCalledWith("plan");
  });

  it("localizes the worktree selector while keeping branch and project names intact", async () => {
    const project = makeProject({ id: "proj-1", title: "Hobotnica", workspaceRoot: "/repo/app" });
    const recentThread = makeThreadShell("thread-recent", {
      projectId: "proj-1",
      title: "",
      updatedAt: T1,
    });
    const listVcsRefs = vi.fn(async () =>
      refsResult({
        refs: [
          { name: "main", current: true, isDefault: true, isRemote: false, worktreePath: null },
        ],
      }),
    );
    useCockpitStore.setState({
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: { "proj-1": project },
        threadsById: { "thread-recent": recentThread },
      },
      providers: [makeClaudeProvider()],
      settings: {
        defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
        defaultRuntimeMode: "auto",
        defaultInteractionMode: "default",
        defaultThreadEnvMode: "local",
        newWorktreesStartFromOrigin: false,
      } as never,
      listVcsRefs,
    });

    const textareaRef = createRef<HTMLTextAreaElement>();
    act(() => {
      root.render(
        <NewThreadDraft
          preferredProjectId="proj-1"
          composerTextareaRef={textareaRef}
          showNavToggle={true}
        />,
      );
    });

    await switchLanguage("sr-Cyrl");
    expect(container.textContent).toContain("Шта градимо у");
    expect(container.textContent).toContain("Hobotnica");
    expect(container.textContent).toContain("Корен пројекта");
    expect(container.textContent).toContain("Недавно у Hobotnica");
    expect(container.textContent).toContain("Нит без наслова");

    const wsBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Корен пројекта"),
    );
    await act(async () => {
      wsBtn!.click();
      await Promise.resolve();
    });
    const newWorktreeBtn = findButton(container, "Ново радно стабло");
    expect(newWorktreeBtn).toBeDefined();
    act(() => newWorktreeBtn!.click());

    const trigger = container.querySelector<HTMLButtonElement>('#draft-base-ref[role="combobox"]')!;
    expect(trigger.textContent).toContain("main (подразумевано)");
    expect(trigger.closest(".hud-select")?.querySelector("select")?.value).toBe("main");
    act(() => trigger.click());
    expect(container.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain(
      "main (подразумевано)",
    );
    const escape = () =>
      act(() =>
        trigger.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        ),
      );
    escape();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.isConnected).toBe(true);
    expect(document.activeElement).toBe(trigger);
    escape();
    expect(trigger.isConnected).toBe(false);
  });

  it("localizes ContextBreakdownPopover, QueueTray, SynapticPlanStrip, and WorktreeSetupStrip with Serbian plural forms", async () => {
    // 1. ContextBreakdownPopover with 2 runs + 2 paused + cold cache
    act(() => {
      root.render(
        <ContextBreakdownPopover
          usage={{
            usedTokens: 50_000,
            maxTokens: 100_000,
            percent: 50,
            inputTokens: 40_000,
            cachedInputTokens: 20_000,
            outputTokens: 10_000,
            autoCompactThreshold: 80_000,
            lastTurnDurationMs: 4_000,
            cost: 0.125,
            promptCacheExpiresAt: "2020-01-01T00:00:00.000Z",
          }}
          runLedger={{
            runs: 2,
            turnCount: 2,
            wallMs: 12_000,
            inputTokens: 1_500,
            cachedInputTokens: 500,
            outputTokens: 500,
            usageStatus: "partial",
            pausedCount: 2,
            ackRuns: 0,
          }}
          onClose={vi.fn()}
        />,
      );
    });

    await switchLanguage("sr-Cyrl");
    expect(container.textContent).toContain("Прозор контекста");
    expect(container.textContent).toContain("Попуњеност");
    expect(container.textContent).toContain("Преостало");
    expect(container.textContent).toContain("ХЛАДАН КЕШ");
    expect(container.textContent).toContain("2 покретања");
    expect(container.textContent).toContain("2 паузирана");
    expect(container.textContent).toContain("/clear");

    // 2. QueueTray with 7 queued items (5 hidden -> "other" plural form) and held state
    const queuedRuns: ReadonlyArray<WireOrchestrationV2Run> = Array.from({ length: 7 }, (_, i) => ({
      ...makeActiveRun("thread-q", `q-${i}`),
      ordinal: i + 1,
      status: "queued",
      userMessageId: `msg-${i}`,
      activeAttemptId: null,
      queuePosition: i + 1,
      startedAt: null,
      queueHeld: i === 0,
    }));
    const messages: WireOrchestrationV2ThreadProjection["messages"] = queuedRuns.map((run, i) => ({
      id: run.userMessageId!,
      threadId: "thread-q",
      runId: run.id,
      nodeId: "node-1",
      role: "user" as const,
      text: i === 0 ? "Keep user prompt intact" : `Prompt ${i}`,
      createdAt: T0,
      updatedAt: T0,
      createdBy: "user" as const,
      creationSource: "web" as const,
      streaming: false,
      attachments: [],
    }));
    const queueProjection = makeProjection("thread-q", {
      runs: queuedRuns,
      messages,
    });
    useCockpitStore.setState({
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-q",
        projection: queueProjection,
      },
    });

    act(() => {
      root.render(<QueueTray threadId="thread-q" />);
    });
    expect(container.textContent).toContain("Ред је паузиран");
    expect(container.textContent).toContain("Настави ред");
    expect(container.textContent).toContain("Keep user prompt intact");
    expect(container.textContent).toContain("Прикажи још 5 порука у реду");

    // 3. SynapticPlanStrip with active step and expanded mission drawer
    const activePlanRun = makeActiveRun("thread-plan", "run-p");
    const plan: WireOrchestrationV2ThreadProjection["plans"][number] = {
      id: "plan-1",
      threadId: "thread-plan",
      runId: "run-p",
      nodeId: "node-1",
      kind: "todo_list",
      status: "active",
      steps: [
        { id: "s1", text: "Compile shaders", status: "completed", durationAnchorAt: T0 },
        { id: "s2", text: "Run tests", status: "running", durationAnchorAt: T0 },
        { id: "s3", text: "Verify build", status: "running", durationAnchorAt: T0 },
      ],
    };
    const planProjection = makeProjection("thread-plan", {
      runs: [activePlanRun],
      plans: [plan],
    });
    act(() => {
      useCockpitStore.setState({
        runControlBarExpandedByThreadId: { "thread-plan": true },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-plan",
          projection: planProjection,
        },
      });
      root.render(<SynapticPlanStrip threadId="thread-plan" />);
    });
    expect(container.querySelector("section")?.getAttribute("aria-label")).toBe("План мисије");
    expect(container.textContent).toContain("Run tests");
    expect(container.textContent).toContain("+1 у току");
    expect(container.textContent).toContain("1 завршен");
    expect(container.textContent).toContain("2 активна");

    // 4. WorktreeSetupStrip with 2 log lines ("few") and custom unknown stage
    const snapshot: WireWorktreeSetupSnapshot = {
      threadId: "thread-wt",
      phase: "running",
      branch: "feat/demo",
      baseRef: "origin/main",
      worktreePath: "/repo/wt",
      startedAt: T0,
      endedAt: null,
      sequence: 1,
      error: null,
      setupScript: null,
      stages: [
        {
          id: "fetch",
          status: "done",
          percent: 100,
          detail: null,
          startedAt: T0,
          endedAt: T0,
          tail: [],
        },
        {
          id: "checkout",
          status: "running",
          percent: 50,
          detail: null,
          startedAt: T0,
          endedAt: null,
          tail: ["line one", "line two"],
        },
        {
          id: "custom-hook" as WireWorktreeSetupSnapshot["stages"][number]["id"],
          status: "pending",
          percent: null,
          detail: null,
          startedAt: null,
          endedAt: null,
          tail: [],
        },
      ],
    };

    act(() => {
      root.render(
        <WorktreeSetupStrip threadId="thread-wt" snapshot={snapshot} retryableRun={null} />,
      );
    });
    expect(container.textContent).toContain("Припрема радног стабла");
    expect(container.textContent).toContain("feat/demo");
    expect(container.textContent).toContain("из origin/main");
    expect(container.textContent).toContain("Преузимање");
    expect(container.textContent).toContain("Пребацивање");
    expect(container.textContent).toContain("Custom Hook");
    expect(container.textContent).toContain("Записници (2 реда)");

    // Switch back to English and verify original English text returns live.
    await switchLanguage("en");
    expect(container.textContent).toContain("Setting up worktree");
    expect(container.textContent).toContain("Logs (2 lines)");
  });
});
