import type {
  WireDelegatedTaskPause,
  WireOrchestrationProjectShell,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2ProviderCapabilities,
  WireOrchestrationV2Run,
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2TurnItem,
  WireProviderStatus,
  WireSubagentTelemetryEntry,
  WireVcsListRefsResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import { loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import type { StorageLike } from "../state/localPersistence.ts";

export const T0 = "2026-11-27T10:00:00.000Z";
export const T0_MS = Date.parse(T0);
export const T1 = "2026-11-27T10:05:00.000Z";

export interface DocumentRender {
  readonly container: HTMLDivElement;
  readonly root: Root;
  readonly unmount: () => void;
}

/** Mounts a React root on a fresh container in `document.body`; `unmount` tears both down. */
function renderIntoDocument(): DocumentRender {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    root,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

export interface CockpitTestRootOptions {
  /** Window width set before each test. */
  readonly windowWidth?: number;
  /** Hide ClaudeVille portraits and reset their cache around each test. */
  readonly hidePortraits?: boolean;
  /** Put `window.innerWidth` back to 1024 after each test. */
  readonly restoreWindowWidth?: boolean;
  /** The root to unmount when a test remounts its own; defaults to the mounted one. */
  readonly currentRoot?: () => Root;
}

/**
 * Mounts a fresh root before each test and resets the cockpit store, local storage, timers and
 * mocks around it. Register this before suite hooks so setup precedes fake timers and cleanup
 * runs after suite teardown.
 */
export function useCockpitTestRoot(
  assign: (view: DocumentRender) => void,
  options: CockpitTestRootOptions = {},
): void {
  const originalStoreState = useCockpitStore.getState();
  let view: DocumentRender | undefined;
  beforeEach(() => {
    if (options.windowWidth !== undefined) setWindowWidth(options.windowWidth);
    if (options.hidePortraits === true) resetClaudeVillePortraitCacheForTest();
    view = renderIntoDocument();
    assign(view);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    if (options.hidePortraits === true)
      useCockpitStore.getState().setShowClaudeVillePortraits(false);
    localStorage.clear();
  });
  afterEach(() => {
    if (view !== undefined) {
      const root = options.currentRoot?.() ?? view.root;
      act(() => root.unmount());
      view.container.remove();
    }
    if (options.restoreWindowWidth === true) {
      Object.defineProperty(window, "innerWidth", {
        value: 1024,
        configurable: true,
        writable: true,
      });
    }
    if (options.hidePortraits === true) resetClaudeVillePortraitCacheForTest();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
}

export function setWindowWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  window.dispatchEvent(new Event("resize"));
}

/** Sets an input or textarea value through the native setter so React sees the input event. */
export function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

export function findButtonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll("button")).find((button) =>
    (button.textContent ?? "").trim().includes(text),
  );
}

export async function flushMarkdownRender(): Promise<void> {
  await act(async () => {
    await loadWordsMarkdown();
    await Promise.resolve();
    await Promise.resolve();
  });
}

export async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

export function makeProject(
  overrides: Partial<WireOrchestrationProjectShell> = {},
): WireOrchestrationProjectShell {
  return {
    id: "proj-1",
    title: "Hobotnica",
    workspaceRoot: "/workspace/hobotnica",
    defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

/** A project named `id`, rooted at `/workspace/<id>`. */
export function makeNamedProject(
  id: string,
  title = id,
  overrides: Partial<WireOrchestrationProjectShell> = {},
): WireOrchestrationProjectShell {
  return makeProject({ id, title, workspaceRoot: `/workspace/${id}`, ...overrides });
}

/** An in-memory `localStorage`, with its map exposed for seeding and inspection. */
export function makeMemoryStorage(
  initial: Record<string, string> = {},
): StorageLike & { readonly data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get length() {
      return data.size;
    },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

export const CODEX_SOL_THREAD = {
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
  branch: "main",
} as const;

/** Thread fields for a Codex thread checked out on `main` in `/repo`. */
const CODEX_THREAD = {
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
  branch: "main",
  worktreePath: "/repo",
} as const;

/** A running Codex delegate of `thread-1`, created by an agent over MCP. */
export function makeChildShell(
  id: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return makeThreadShell(id, {
    ...CODEX_THREAD,
    createdBy: "agent",
    creationSource: "mcp",
    lineage: {
      parentThreadId: "thread-1",
      relationshipToParent: "subagent",
      rootThreadId: "thread-1",
    },
    status: "running",
    ...overrides,
  });
}

export function makeCodexProjection(
  threadId: string,
  overrides: Partial<WireOrchestrationV2ThreadProjection> = {},
  threadOverrides: Partial<WireOrchestrationV2ThreadProjection["thread"]> = {},
): WireOrchestrationV2ThreadProjection {
  return makeProjection(threadId, overrides, { ...CODEX_THREAD, ...threadOverrides });
}

export function makeActiveRun(threadId: string, runId: string): WireOrchestrationV2Run {
  return {
    id: runId,
    threadId,
    ordinal: 1,
    status: "running",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    providerThreadId: null,
    userMessageId: "msg-1",
    rootNodeId: "node-1",
    activeAttemptId: "att-1",
    queuePosition: null,
    requestedAt: T0,
    startedAt: T0,
    completedAt: null,
    contextHandoffId: null,
  };
}

export function makeRunningTurn(
  run: WireOrchestrationV2Run,
  turns: Partial<WireOrchestrationV2ProviderCapabilities["turns"]> = {},
): Pick<
  WireOrchestrationV2ThreadProjection,
  "runs" | "providerSessions" | "providerThreads" | "providerTurns"
> {
  const providerThreadId = "provider-thread";
  const providerSessionId = "provider-session";
  const provider = {
    providerInstanceId: run.providerInstanceId,
    driver: run.providerInstanceId,
    createdAt: T0,
    updatedAt: T0,
  };
  return {
    runs: [{ ...run, providerThreadId }],
    providerThreads: [
      {
        ...provider,
        id: providerThreadId,
        providerSessionId,
        appThreadId: run.threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
      },
    ],
    providerTurns: [
      {
        id: "provider-turn",
        providerThreadId,
        runAttemptId: run.activeAttemptId,
        nodeId: run.rootNodeId ?? "node",
        nativeTurnRef: null,
        status: "running",
        ordinal: 1,
        startedAt: T0,
        completedAt: null,
      },
    ],
    providerSessions: [
      {
        ...provider,
        id: providerSessionId,
        cwd: "/repo",
        status: "running",
        lastError: null,
        model: run.modelSelection.model,
        capabilities: {
          context: {
            acceptsSyntheticUserContext: true,
            canConsumeHandoffSummaries: true,
            supportsDeltaHandoff: true,
            supportsFullThreadHandoff: true,
          },
          threads: { canForkThread: true, canForkFromTurn: true },
          turns: {
            supportsInterrupt: true,
            supportsQueuedMessages: true,
            supportsActiveSteering: true,
            supportsSteeringByInterruptRestart: false,
            exposesNativeTurnId: true,
            ...turns,
          },
          sessions: {
            supportsMultipleProviderThreadsPerSession: true,
            supportsModelSwitchInSession: true,
            supportsRuntimeModeSwitchInSession: true,
          },
          tools: {},
          checkpointing: { providerCanRollbackConversation: false },
          identity: { nativeThreadIds: "strong" },
          runtimePolicy: { enforcement: "native" },
        },
      },
    ],
  };
}

type TelemetryIdentity = {
  readonly key: string;
  readonly subagentId: string;
  readonly owningThreadId: string;
};

/** A thinking Codex reviewer in wave `run-1:wave-0`, titled after its subagent. */
export function makeTelemetryEntry(
  overrides: Partial<Omit<WireSubagentTelemetryEntry, "supersedes">> & TelemetryIdentity,
  startedAtMs = T0_MS,
): WireSubagentTelemetryEntry {
  return {
    origin: "app_owned",
    childThreadId: overrides.subagentId,
    parentThreadId: overrides.owningThreadId,
    waveId: "run-1:wave-0",
    role: "reviewer",
    title: overrides.subagentId,
    providerInstanceId: "codex",
    providerDriver: "codex",
    model: "gpt-5.4",
    cwd: null,
    projectName: null,
    phase: "thinking",
    activeToolName: null,
    currentActivityLabel: "Reviewing diff",
    latestSnippet: "Analyzing architecture",
    planProgress: null,
    workingSet: [],
    tokenUsage: null,
    pendingActions: [],
    nativeSessionId: null,
    startedAtMs,
    updatedAtMs: startedAtMs + 10_000,
    completedAtMs: null,
    ...overrides,
  };
}

/** A Fleet reviewer with no child thread, working in `/repo`. */
export function makeFleetTelemetry(
  overrides: Partial<WireSubagentTelemetryEntry> & TelemetryIdentity,
): WireSubagentTelemetryEntry {
  return {
    parentThreadId: overrides.owningThreadId,
    childThreadId: null,
    origin: "app_owned",
    waveId: "run-1:wave-0",
    role: "reviewer",
    title: "Reviewer",
    providerDriver: "codex",
    providerInstanceId: "codex",
    model: "gpt-6.2-astra",
    nativeSessionId: null,
    cwd: "/repo",
    projectName: "Repo",
    phase: "thinking",
    activeToolName: null,
    currentActivityLabel: "Reviewing changes",
    latestSnippet: "Inspecting diff",
    workingSet: [],
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 1_000,
    completedAtMs: null,
    ...overrides,
  };
}

export function makeSubagentRecord(
  overrides: Partial<WireOrchestrationV2Subagent> & {
    readonly id: string;
    readonly threadId: string;
  },
): WireOrchestrationV2Subagent {
  return {
    runId: "run-2",
    parentNodeId: "node-root",
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex",
    providerInstanceId: "codex",
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    title: "Council Seat",
    model: "gpt-6.2-astra",
    modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    status: "completed",
    prompt: "Review the patch",
    result: null,
    startedAt: T0,
    updatedAt: T0,
    completedAt: T0,
    ...overrides,
  };
}

export function makeSubagentSummary(
  overrides: Partial<WireOrchestrationV2SubagentSummary> & {
    readonly key: string;
    readonly subagentId: string;
    readonly threadId: string;
  },
): WireOrchestrationV2SubagentSummary {
  return {
    runId: "run-2",
    origin: "app_owned",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: null,
    waveId: "run-2:wave-0",
    role: "reviewer",
    title: "Council Seat",
    model: "gpt-6.2-astra",
    status: "completed",
    phase: "completed",
    promptPreview: "Review the patch",
    resultPreview: null,
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    pendingActionCount: 0,
    startedAtMs: T0_MS + 20_000,
    updatedAtMs: T0_MS + 30_000,
    completedAtMs: T0_MS + 30_000,
    ...overrides,
  };
}

function makeThread(
  id: string,
): Omit<WireOrchestrationV2ThreadProjection["thread"], "lastVisitedAt"> {
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: "proj-1",
    title: `Thread ${id}`,
    providerInstanceId: "claudeAgent",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/cockpit",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: T0,
    updatedAt: T0,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  };
}

export function makeThreadShell(
  id: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return {
    ...makeThread(id),
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    ...overrides,
  };
}

export function makeNavThread(
  id: string,
  projectId: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  const timestamp = "2026-11-28T00:00:00.000Z";
  return makeThreadShell(id, {
    projectId,
    branch: "main",
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  });
}

export function makeProjection(
  threadId: string,
  overrides: Partial<WireOrchestrationV2ThreadProjection> = {},
  threadOverrides: Partial<WireOrchestrationV2ThreadProjection["thread"]> = {},
): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      ...makeThread(threadId),
      lastVisitedAt: null,
      ...threadOverrides,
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
    ...overrides,
  };
}

export function makeLocalTurnItems(
  items: ReadonlyArray<WireOrchestrationV2TurnItem>,
  sourceThreadId?: string,
): ReadonlyArray<WireOrchestrationV2ProjectedTurnItem> {
  return items.map((item, position) => ({
    position,
    visibility: "local",
    sourceThreadId: sourceThreadId ?? item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

export function makeProvider(overrides: Partial<WireProviderStatus> = {}): WireProviderStatus {
  return {
    instanceId: "codex",
    driver: "codex",
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.42.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: T0,
    models: [
      {
        slug: "gpt-6.2-astra",
        name: "GPT 6.2 Astra",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

export function makeClaudeProvider(
  overrides: Partial<WireProviderStatus> = {},
): WireProviderStatus {
  return makeProvider({
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    displayName: "Claude",
    version: "2.1.0",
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
    ...overrides,
  });
}

export const PARENT_THREAD_ID = "thread-parent";
export const PARENT_WAVE_ID = "run-1:wave-0";

export function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.trim() === text,
  );
}

/** A project rooted at `/repo` with no default model. */
export function makeRepoProject(overrides: Partial<WireOrchestrationProjectShell> = {}) {
  return makeProject({ workspaceRoot: "/repo", defaultModelSelection: null, ...overrides });
}

const LAUNCH_THREAD = {
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
  branch: "feat/launch",
} as const;

/** An idle Codex root thread on `feat/launch` with no worktree. */
export function makeLaunchShell(
  id: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return makeThreadShell(id, { ...LAUNCH_THREAD, ...overrides });
}

/** The `thread-parent` projection on `feat/launch`. */
export function makeParentProjection(
  overrides: Partial<WireOrchestrationV2ThreadProjection> = {},
  threadOverrides: Partial<WireOrchestrationV2ThreadProjection["thread"]> = {},
): WireOrchestrationV2ThreadProjection {
  return makeProjection(PARENT_THREAD_ID, overrides, {
    ...LAUNCH_THREAD,
    title: "Parent thread",
    ...threadOverrides,
  });
}

export function makePause(overrides: Partial<WireDelegatedTaskPause> = {}): WireDelegatedTaskPause {
  return {
    sourceRunId: "child-run-1",
    reason: "turn_limit",
    partialSummary: "Audited 4 of 6 handlers; remaining: ws.ts and http.ts.",
    requiredNativeSessionId: "native-1",
    canContinueInSession: true,
    remainingContinuations: 2,
    ...overrides,
  };
}

/** A completed Codex seat `key` of `thread-parent`'s wave, whose child thread is `key`. */
export function makeSeatTelemetry(
  key: string,
  overrides: Partial<WireSubagentTelemetryEntry> = {},
): WireSubagentTelemetryEntry {
  return {
    key,
    subagentId: `sub-${key}`,
    owningThreadId: PARENT_THREAD_ID,
    parentThreadId: PARENT_THREAD_ID,
    childThreadId: key,
    origin: "app_owned",
    waveId: PARENT_WAVE_ID,
    role: "reviewer",
    title: `Seat ${key}`,
    providerDriver: "codex",
    providerInstanceId: "codex",
    model: "gpt-6.2-astra",
    nativeSessionId: null,
    cwd: "/repo",
    projectName: "Hobotnica",
    phase: "completed",
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    workingSet: [],
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 60_000,
    completedAtMs: T0_MS + 60_000,
    ...overrides,
  };
}

export function makePausedTelemetry(key: string, pause: WireDelegatedTaskPause) {
  return makeSeatTelemetry(key, {
    phase: "interrupted",
    completedAtMs: null,
    workState: "paused",
    pause,
  });
}

export function refsResult(overrides: Partial<WireVcsListRefsResult>): WireVcsListRefsResult {
  return {
    refs: [],
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: 0,
    ...overrides,
  };
}

/** A thread shell in auto runtime mode with no pending operator actions. */
export const makeAutoShell = (
  id: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
) => makeThreadShell(id, { runtimeMode: "auto", pendingOperatorActionCount: 0, ...overrides });

export const makeAutoProjection = (
  threadId: string,
  overrides: Partial<WireOrchestrationV2ThreadProjection> = {},
) => makeProjection(threadId, overrides, { runtimeMode: "auto" });
