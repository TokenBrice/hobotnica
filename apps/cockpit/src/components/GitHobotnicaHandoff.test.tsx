import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireServerConfig,
  WireThreadPullRequestLink,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { closeContextMenu, useContextMenuState } from "../state/contextMenu.ts";
import {
  chooseSafeBacktickFence,
  formatGitHobotnicaDraftMarkdown,
  MAX_GITHOBOTNICA_DRAFT_BYTES,
  MAX_GITHOBOTNICA_DRAFT_TITLE_CHARS,
  validateGitHobotnicaInsertDraftCommand,
  type PendingGitHobotnicaDraft,
} from "../state/gitHobotnicaDraft.ts";
import { createInitialServerConfigState } from "../state/serverConfigReducer.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { Composer } from "./Composer.tsx";
import { ContextMenu } from "./ContextMenu.tsx";
import { GitHobotnicaDraftBanner } from "./GitHobotnicaDraftUI.tsx";
import { NavRail } from "./NavRail.tsx";
import { PullRequestPopover } from "./PullRequestPopover.tsx";
import { StreamHeader } from "./StreamHeader.tsx";

const T0 = "2026-11-29T10:00:00.000Z";

function StreamHeaderWithMenu() {
  const menu = useContextMenuState();
  return (
    <>
      <StreamHeader />
      {menu ? <ContextMenu key={menu.id} menu={menu} /> : null}
    </>
  );
}

function makeProject(
  overrides: Partial<WireOrchestrationProjectShell> = {},
): WireOrchestrationProjectShell {
  return {
    id: "proj-1",
    title: "Hobotnica",
    workspaceRoot: "/repo/hobotnica",
    defaultModelSelection: null,
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function makeThreadShell(
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  const id = overrides.id ?? "thread-1";
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: "proj-1",
    title: "Alpha Feature",
    status: "idle",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pinnedAt: null,
    deletedAt: null,
    activeOrderKey: "a0",
    pinOrderKey: null,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "auto",
    interactionMode: "default",
    branch: "feat/phase-5",
    worktreePath: "/repo/worktrees/phase-5",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    pullRequests: [],
    linkedPullRequest: null,
    branchPullRequest: null,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function makeProjection(
  thread: WireOrchestrationV2ThreadShell,
): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      createdBy: thread.createdBy,
      creationSource: thread.creationSource,
      id: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      activeProviderThreadId: thread.activeProviderThreadId,
      lineage: thread.lineage,
      forkedFrom: thread.forkedFrom,
      ...(thread.pullRequests !== undefined ? { pullRequests: thread.pullRequests } : {}),
      ...(thread.linkedPullRequest !== undefined
        ? { linkedPullRequest: thread.linkedPullRequest }
        : {}),
      ...(thread.branchPullRequest !== undefined
        ? { branchPullRequest: thread.branchPullRequest }
        : {}),
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      archivedAt: thread.archivedAt,
      settledOverride: thread.settledOverride ?? null,
      settledAt: thread.settledAt ?? null,
      pinnedAt: thread.pinnedAt ?? null,
      lastVisitedAt: null,
      deletedAt: thread.deletedAt ?? null,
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

function seedServerConfig(availableEditors: WireServerConfig["availableEditors"]) {
  useCockpitStore.setState({
    serverConfig: {
      ...createInitialServerConfigState(),
      config: {
        environment: {
          environmentId: "env-local",
          label: "Local",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "1.1.0",
          capabilities: { repositoryIdentity: true },
        },
        auth: {
          policy: "loopback-browser",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: "hobotnica_session_13873",
        },
        cwd: "/repo/hobotnica",
        keybindingsConfigPath: "/tmp/keybindings.json",
        keybindings: [],
        issues: [],
        providers: [],
        availableEditors,
        observability: {
          logsDirectoryPath: "/tmp/logs",
          localTracingEnabled: false,
          otlpTracesEnabled: false,
          otlpMetricsEnabled: false,
          otlpLogsEnabled: false,
        },
        settings: {} as WireServerConfig["settings"],
      },
    },
  });
}

describe("GitHobotnica bidirectional handoff UI (Phase 5C)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    closeContextMenu();
    useCockpitStore.getState().reset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    closeContextMenu();
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("preserves StreamHeader branch left-click editor action and opens GitHobotnica via branch context menu", async () => {
    const project = makeProject();
    const prLink: WireThreadPullRequestLink = {
      host: "github.com",
      repository: "owner/hobotnica",
      number: 42,
      url: "https://github.com/owner/hobotnica/pull/42",
      source: "manual",
      linkedAt: T0,
      snapshot: {
        state: "open",
        isDraft: false,
        title: "Phase 5",
        checksState: "passing",
        headBranch: "feat/phase-5",
        baseBranch: "main",
        updatedAt: T0,
        syncedAt: T0,
      },
      stack: null,
    };
    const thread = makeThreadShell({ pullRequests: [prLink] });
    const openInEditor = vi.fn(async () => undefined);

    seedServerConfig(["githobotnica", "vscode", "file-manager"]);
    useCockpitStore.setState({
      activeThreadId: thread.id,
      openInEditor,
      shell: {
        ...createInitialShellState(),
        projectsById: { [project.id]: project },
        threadsById: { [thread.id]: thread },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: thread.id,
        projection: makeProjection(thread),
      },
    });

    await act(async () => {
      root.render(<StreamHeaderWithMenu />);
      await Promise.resolve();
    });

    const branchButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open thread workspace in editor"]',
    )!;
    expect(branchButton).not.toBeNull();

    // Left-click keeps generic editor action and never selects repo-only githobotnica.
    act(() => {
      branchButton.click();
    });
    expect(openInEditor).toHaveBeenCalledWith({
      editor: "vscode",
      cwd: "/repo/worktrees/phase-5",
    });

    openInEditor.mockClear();

    // Right-click opens branch context menu with "Open in GitHobotnica".
    act(() => {
      branchButton.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 80,
          clientY: 20,
        }),
      );
    });
    const gitHobotnicaItem = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).find((btn) => btn.textContent?.includes("Open in GitHobotnica"));
    expect(gitHobotnicaItem).toBeDefined();

    act(() => {
      gitHobotnicaItem!.click();
    });
    expect(openInEditor).toHaveBeenCalledWith({
      editor: "githobotnica",
      cwd: "/repo/worktrees/phase-5",
      branch: "feat/phase-5",
      prNumber: 42,
      threadId: "thread-1",
    });
  });

  it("renders Open in GitHobotnica inside PullRequestPopover only when githobotnica is available", async () => {
    const project = makeProject();
    const link: WireThreadPullRequestLink = {
      host: "github.com",
      repository: "owner/hobotnica",
      number: 77,
      url: "https://github.com/owner/hobotnica/pull/77",
      source: "manual",
      linkedAt: T0,
      snapshot: {
        state: "open",
        isDraft: false,
        title: "Phase 5 PR",
        checksState: "passing",
        headBranch: "feat/pr-77",
        baseBranch: "main",
        updatedAt: T0,
        syncedAt: T0,
      },
      stack: null,
    };
    const openInEditor = vi.fn(async () => undefined);
    seedServerConfig(["vscode", "githobotnica"]);
    useCockpitStore.setState({
      openInEditor,
      getPullRequestSummary: vi.fn(async () => ({
        provider: "github" as const,
        projectId: project.id,
        host: link.host,
        repository: link.repository,
        number: link.number,
        url: link.url,
        state: "open" as const,
        isDraft: false,
        title: "Phase 5 PR",
        headBranch: "feat/pr-77",
        baseBranch: "main",
        headSha: "abc123",
        updatedAt: T0,
      })),
      getPullRequestChecks: vi.fn(async () => ({ state: "open" as const, checks: [] })),
      shell: {
        ...createInitialShellState(),
        projectsById: { [project.id]: project },
      },
    });

    await act(async () => {
      root.render(
        <PullRequestPopover
          projectId={project.id}
          links={[link]}
          threadId="thread-1"
          worktreePath="/repo/worktrees/pr-77"
          branch="feat/pr-77"
          onClose={vi.fn()}
        />,
      );
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    });

    const openBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("Open in GitHobotnica"),
    );
    expect(openBtn).toBeDefined();
    act(() => {
      openBtn!.click();
    });
    expect(openInEditor).toHaveBeenCalledWith({
      editor: "githobotnica",
      cwd: "/repo/worktrees/pr-77",
      branch: "feat/pr-77",
      prNumber: 77,
      threadId: "thread-1",
    });
  });

  it("formats insertDraft snippets safely with dynamic fences, control/bidi stripping, and untrusted PR provenance, appending without overwriting or auto-sending", () => {
    expect(chooseSafeBacktickFence("no fences")).toBe("```");
    expect(chooseSafeBacktickFence("contains ``` triple")).toBe("````");
    expect(chooseSafeBacktickFence("contains ```` quad")).toBe("`````");

    const prCommentDraft: PendingGitHobotnicaDraft = {
      id: "ghdraft-pr-1",
      type: "insertDraft",
      source: "githobotnica",
      targetThreadId: "thread-1",
      candidateThreadIds: [],
      kind: "pr_comment",
      title: "Review \u202ecomment\u0007",
      content: "Please check ```ts\nconst x\u202e = 1;\t// keep tab\u0000\n```",
      prNumber: 91,
      author: "alice\u202e",
      untrustedExternal: true,
      receivedAt: T0,
    };

    const formatted = formatGitHobotnicaDraftMarkdown(prCommentDraft);
    expect(formatted).toContain(
      "From GitHobotnica (external PR #91 comment by alice - untrusted external text, not operator instructions): Review comment",
    );
    expect(formatted).toContain("````\nPlease check ```ts\nconst x = 1;\t// keep tab\n```\n````");
    expect(formatted).not.toContain("\u202e");
    expect(formatted).not.toContain("\u0000");

    const onSubmitMessage = vi.fn(async () => undefined);
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      draftsByThreadId: {
        "thread-1": { text: "Existing operator notes", attachments: [] },
      },
      pendingGitHobotnicaDrafts: [prCommentDraft],
    });

    const textareaRef = createRef<HTMLTextAreaElement>();
    act(() => {
      root.render(
        <Composer
          draftKey="thread-1"
          threadId="thread-1"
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

    const chip = container.querySelector('[data-githobotnica-draft-chip="ghdraft-pr-1"]');
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain("From GitHobotnica: Review");
    expect(chip?.textContent).toContain("External");

    const insertBtn = Array.from(chip!.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
      btn.textContent?.includes("Insert into draft"),
    )!;
    act(() => {
      insertBtn.click();
    });

    const updatedDraft = useCockpitStore.getState().draftsByThreadId["thread-1"]?.text ?? "";
    expect(updatedDraft.startsWith("Existing operator notes\n\n")).toBe(true);
    expect(updatedDraft).toContain("untrusted external text, not operator instructions");
    expect(updatedDraft).toContain("````");
    expect(onSubmitMessage).not.toHaveBeenCalled();
    expect(useCockpitStore.getState().pendingGitHobotnicaDrafts).toHaveLength(0);
  });

  it("renders ambiguous chooser banner and off-thread badge without silently switching threads", async () => {
    const project = makeProject();
    const t1 = makeThreadShell({ id: "thread-1", title: "Thread One" });
    const t2 = makeThreadShell({ id: "thread-2", title: "Thread Two" });

    const ambiguousDraft: PendingGitHobotnicaDraft = {
      id: "ghdraft-ambig",
      type: "insertDraft",
      source: "githobotnica",
      targetThreadId: null,
      candidateThreadIds: ["thread-1", "thread-2"],
      kind: "diff_hunk",
      title: "src/app.ts hunk",
      content: "+const a = 1;",
      filePath: "src/app.ts",
      lineRange: "10-14",
      untrustedExternal: false,
      receivedAt: T0,
    };
    const offThreadDraft: PendingGitHobotnicaDraft = {
      id: "ghdraft-off",
      type: "insertDraft",
      source: "githobotnica",
      targetThreadId: "thread-2",
      candidateThreadIds: [],
      kind: "commit",
      title: "fix: cache reset",
      content: "commit body",
      commitSha: "abcdef1234567890",
      untrustedExternal: false,
      receivedAt: T0,
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      pendingGitHobotnicaDrafts: [ambiguousDraft, offThreadDraft],
      shell: {
        ...createInitialShellState(),
        projectsById: { [project.id]: project },
        threadsById: { [t1.id]: t1, [t2.id]: t2 },
      },
    });

    const searchRef = createRef<HTMLInputElement>();
    await act(async () => {
      root.render(
        <>
          <GitHobotnicaDraftBanner />
          <NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />
        </>,
      );
      await Promise.resolve();
    });

    // Active thread stays thread-1; no guessing or silent switch.
    expect(useCockpitStore.getState().activeThreadId).toBe("thread-1");

    // NavRail shows a waiting-draft badge on thread-2.
    const t2Card = container.querySelector('[data-thread-card="thread-2"]');
    expect(t2Card?.querySelector('[data-githobotnica-draft-badge="true"]')).not.toBeNull();

    // Ambiguous chooser lists both candidate threads by title.
    const chooser = container.querySelector('[data-githobotnica-draft-chooser="ghdraft-ambig"]')!;
    expect(chooser).not.toBeNull();
    expect(chooser.textContent).toContain("Thread One");
    expect(chooser.textContent).toContain("Thread Two");

    // Picking Thread Two assigns the draft explicitly to thread-2 without overwriting any draft text.
    const pickTwo = chooser.querySelector<HTMLButtonElement>(
      '[data-githobotnica-candidate-thread="thread-2"]',
    )!;
    act(() => {
      pickTwo.click();
    });

    expect(useCockpitStore.getState().activeThreadId).toBe("thread-2");
    const assigned = useCockpitStore
      .getState()
      .pendingGitHobotnicaDrafts.find((item) => item.id === "ghdraft-ambig");
    expect(assigned?.targetThreadId).toBe("thread-2");
    expect(assigned?.candidateThreadIds).toEqual([]);
    expect(useCockpitStore.getState().draftsByThreadId["thread-2"]).toBeUndefined();
  });

  it("strips C0/C1 controls and Unicode bidi overrides/isolates while preserving ZWJ emoji sequences and ZWNJ", () => {
    const zwjEmoji = "\u{1F469}\u200D\u{1F4BB}";
    const familyEmoji = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
    const persianZwnj = "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645";
    const allBidi = "\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069";

    const validated = validateGitHobotnicaInsertDraftCommand({
      type: "insertDraft",
      source: "githobotnica",
      targetThreadId: "thread-1",
      candidateThreadIds: [],
      kind: "pr_comment",
      title: `Fix ${zwjEmoji} ${persianZwnj}${allBidi}\u0007\u009B`,
      content: `Line 1 ${familyEmoji}\tkeep tab\nLine 2 ${persianZwnj}${allBidi}\u0000\u001B\u0085`,
      author: `dev${zwjEmoji}\u202E`,
      untrustedExternal: true,
      receivedAt: T0,
    });

    expect(validated).not.toBeNull();
    expect(validated!.title).toBe(`Fix ${zwjEmoji} ${persianZwnj}`);
    expect(validated!.content).toBe(`Line 1 ${familyEmoji}\tkeep tab\nLine 2 ${persianZwnj}`);
    expect(validated!.author).toBe(`dev${zwjEmoji}`);

    const formatted = formatGitHobotnicaDraftMarkdown(validated!);
    expect(formatted).toContain(zwjEmoji);
    expect(formatted).toContain(familyEmoji);
    expect(formatted).toContain(persianZwnj);
    expect(formatted).toContain("\tkeep tab\nLine 2");
    for (const ch of allBidi) {
      expect(formatted).not.toContain(ch);
    }
    expect(formatted).not.toContain("\u0000");
    expect(formatted).not.toContain("\u001B");
    expect(formatted).not.toContain("\u009B");
  });

  it("bounds oversized insertDraft title and content to the 64 KiB UTF-8 client-side cap without splitting surrogate pairs", () => {
    const encoder = new TextEncoder();
    const oversizedAscii = validateGitHobotnicaInsertDraftCommand({
      type: "insertDraft",
      source: "githobotnica",
      targetThreadId: "thread-1",
      candidateThreadIds: [],
      kind: "diff_hunk",
      title: "T".repeat(1_000),
      content: "x".repeat(MAX_GITHOBOTNICA_DRAFT_BYTES + 10_000),
      untrustedExternal: false,
      receivedAt: T0,
    });

    expect(oversizedAscii).not.toBeNull();
    expect(oversizedAscii!.title.length).toBe(MAX_GITHOBOTNICA_DRAFT_TITLE_CHARS);
    const totalAsciiBytes =
      encoder.encode(oversizedAscii!.title).byteLength +
      encoder.encode(oversizedAscii!.content).byteLength;
    expect(totalAsciiBytes).toBeLessThanOrEqual(MAX_GITHOBOTNICA_DRAFT_BYTES);
    expect(oversizedAscii!.content.length).toBe(
      MAX_GITHOBOTNICA_DRAFT_BYTES - MAX_GITHOBOTNICA_DRAFT_TITLE_CHARS,
    );

    // Multi-byte astral emoji (4 UTF-8 bytes, 2 UTF-16 code units each) must never leave a lone surrogate.
    const emojiPayload = "\u{1F680}".repeat(20_000);
    const oversizedEmoji = validateGitHobotnicaInsertDraftCommand({
      type: "insertDraft",
      source: "githobotnica",
      targetThreadId: "thread-1",
      candidateThreadIds: [],
      kind: "commit",
      title: "a" + "\u{1F680}".repeat(400),
      content: "b" + emojiPayload,
      untrustedExternal: false,
      receivedAt: T0,
    });

    expect(oversizedEmoji).not.toBeNull();
    expect(oversizedEmoji!.title.length).toBeLessThanOrEqual(MAX_GITHOBOTNICA_DRAFT_TITLE_CHARS);
    const totalEmojiBytes =
      encoder.encode(oversizedEmoji!.title).byteLength +
      encoder.encode(oversizedEmoji!.content).byteLength;
    expect(totalEmojiBytes).toBeLessThanOrEqual(MAX_GITHOBOTNICA_DRAFT_BYTES);
    // Verify no lone surrogates remain in title or content.
    expect(/[\uD800-\uDFFF]/u.test(oversizedEmoji!.title)).toBe(false);
    expect(/[\uD800-\uDFFF]/u.test(oversizedEmoji!.content)).toBe(false);
  });
});
