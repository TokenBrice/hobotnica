import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { closeContextMenu } from "../state/contextMenu.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  makeProject,
  makeProjection,
  makeTelemetryEntry,
  makeThreadShell,
  setNativeValue,
  T0,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { ChatPane } from "./ChatPane.tsx";
import { NavRail } from "./NavRail.tsx";
import { PaneSwitcher, ReplacePaneDialog } from "./PaneSwitcher.tsx";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";
import { StreamColumn } from "./StreamColumn.tsx";
import { StreamHeader } from "./StreamHeader.tsx";
import { PaneHeading } from "./synaptic/PaneHeading.tsx";

describe("Navigation Serbian Cyrillic localization", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  afterEach(async () => {
    closeContextMenu();
    await act(async () => {
      await setLanguage("en");
    });
  });

  it("localizes Chief of Staff stamps, mission counts, and lineage while keeping thread titles", async () => {
    const project = makeProject({ id: "proj-acme", title: "Acme Repo" });
    const mission = (id: string) =>
      makeThreadShell(id, {
        projectId: project.id,
        launchedByThreadId: "chief",
        status: "running",
        activityRunStatus: "running",
      });
    const threads = [
      makeThreadShell("chief", {
        projectId: project.id,
        title: "Fleet command",
        chiefOfStaffScope: "global",
        activeThreadWatches: [{ watchId: "watch-1", targetThreadId: "manual" }],
      }),
      makeThreadShell("project-chief", {
        projectId: project.id,
        title: "Acme lead",
        chiefOfStaffScope: "project",
      }),
      makeThreadShell("settled-chief", {
        projectId: project.id,
        title: "Retired command",
        chiefOfStaffScope: "global",
        settledAt: T0,
      }),
      makeThreadShell("manual", { projectId: project.id }),
      mission("m-1"),
      mission("m-2"),
    ];
    useCockpitStore.setState({
      uiPrefs: {
        ...useCockpitStore.getState().uiPrefs,
        settledShelfExpanded: true,
      },
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { [project.id]: project },
        threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
      },
    });
    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    const renderRail = (collapsed: boolean) =>
      act(async () => {
        root.render(
          <NavRail collapsed={collapsed} searchInputRef={createRef()} onStartDraft={vi.fn()} />,
        );
      });
    await renderRail(false);
    expect(
      container.querySelector('[data-nav-section-header="chief-of-staff"] > span')?.textContent,
    ).toBe("Шеф кабинета");
    expect(
      container.querySelector('[data-nav-section-header="sessions"] > span')?.textContent,
    ).toBe("Сесије");
    expect(
      container.querySelector('[data-thread-card="chief"] [data-chief-of-staff-badge]')
        ?.textContent,
    ).toBe("Глобални");
    expect(
      container.querySelector('[data-thread-card="project-chief"] [data-chief-of-staff-badge]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-settled-thread-row="settled-chief"] [data-chief-of-staff-badge]',
      )?.textContent,
    ).toBe("ГЛОБАЛНИ ШК");
    // Grouping by project restores the inline Serbian "ШК" badge on Project CoS inside its sector.
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-nav-group-toggle="true"]')!.click(),
    );
    expect(
      container.querySelector('[data-thread-card="project-chief"] [data-chief-of-staff-badge]')
        ?.textContent,
    ).toBe("ШК");
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-nav-group-toggle="true"]')!.click(),
    );
    const pill = container.querySelector<HTMLButtonElement>("[data-mission-pill]")!;
    expect(pill.textContent).toBe("2 АКТИВНЕ · 1 ПРАЋЕНА");
    const origin = (link: string) =>
      container.querySelector(`[data-mission-origin="${link}"]`)?.getAttribute("aria-label");
    expect(origin("launched")).toBe("Покренула нит Fleet command");
    expect(origin("watched")).toBe("Под праћењем нити Fleet command");
    act(() => pill.click());
    expect(container.querySelector("[data-active-mission-filter-chip]")?.textContent).toBe(
      "Мисије нити Fleet command",
    );
    act(() =>
      useCockpitStore.setState(({ shell }) => ({
        selectedProjectFilterId: "proj-other",
        shell: {
          ...shell,
          projectsById: {
            ...shell.projectsById,
            "proj-other": makeProject({ id: "proj-other", title: "Other Repo" }),
          },
        },
      })),
    );
    expect(container.textContent).toContain("Нема мисија у пројекту Other Repo");
    act(() => useCockpitStore.setState({ selectedProjectFilterId: null }));
    await renderRail(true);
    expect(container.querySelector("[data-spine-chief-pip]")?.textContent).toBe("Г");
  });

  it("switches NavRail labels, status badges, plurals, and hotkeys while keeping project/thread/branch data intact", async () => {
    const project = makeProject({
      id: "proj-acme",
      title: "Acme Repo",
      workspaceRoot: "/workspace/acme",
    });
    const approvalThread = makeThreadShell("thread-approval", {
      projectId: project.id,
      title: "Fix Settings crash",
      branch: "fix/settings-crash",
      pendingOperatorActionCount: 2,
      pendingRuntimeRequest: {
        id: "req-1",
        kind: "command",
        createdAt: T0,
      },
      activeSubagentCount: 2,
    });
    const activeThread = makeThreadShell("thread-working", {
      projectId: project.id,
      title: "",
      status: "running",
      activityRunStatus: "running",
      activeSubagentCount: 5,
    });

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { [project.id]: project },
        threadsById: {
          [approvalThread.id]: approvalThread,
          [activeThread.id]: activeThread,
        },
      },
      activeThreadId: approvalThread.id,
      workspace: {
        count: 2,
        focus: false,
        order: [approvalThread.id, activeThread.id],
        recent: [],
        replacement: null,
      },
      globalNeedsYouCount: 2,
    });

    const searchRef = createRef<HTMLInputElement>();
    await act(async () => {
      root.render(
        <NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} onOpenBeside={vi.fn()} />,
      );
    });

    expect(container.querySelector("aside")?.getAttribute("aria-label")).toBe(
      "Workspace navigation",
    );
    expect(container.querySelector('[data-thread-attention=""]')?.getAttribute("aria-label")).toBe(
      "Review Approval for Fix Settings crash",
    );
    expect(container.querySelector('[aria-label="2 active subagents"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="5 active subagents"]')).not.toBeNull();

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });

    expect(container.querySelector("aside")?.getAttribute("aria-label")).toBe(
      "Навигација радног простора",
    );
    expect(container.querySelector("input")?.getAttribute("placeholder")).toBe("Претражи");
    expect(container.querySelector("input")?.getAttribute("aria-label")).toBe("Претражи нити");
    expect(container.querySelector('[data-thread-attention=""]')?.getAttribute("aria-label")).toBe(
      "Прегледај одобрење за Fix Settings crash",
    );
    expect(container.textContent).toContain("Одобрење · 2");
    expect(container.textContent).toContain("Нит без наслова");
    expect(container.textContent).toContain("Ради");
    expect(container.textContent).toContain("Завршено");
    expect(container.querySelector('[data-open-pane="1"]')?.getAttribute("title")).toBe(
      "Отворено у окну 1",
    );
    expect(container.querySelector('[aria-label="2 активна подагента"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="5 активних подагената"]')).not.toBeNull();

    // User and repository data remain untouched.
    expect(container.textContent).toContain("Acme Repo");
    expect(container.textContent).toContain("Fix Settings crash");
    expect(container.textContent).toContain("fix/settings-crash");

    await act(async () => {
      await setLanguage("en");
    });

    expect(container.querySelector("aside")?.getAttribute("aria-label")).toBe(
      "Workspace navigation",
    );
    expect(container.textContent).toContain("Approval · 2");
    expect(container.textContent).toContain("Untitled thread");
  });

  it("switches StreamHeader labels while preserving accelerators, branch names, and thread titles", async () => {
    const project = makeProject({
      id: "proj-hobotnica",
      title: "Hobotnica",
      workspaceRoot: "/workspace/hobotnica",
    });
    const thread = makeThreadShell("thread-1", {
      projectId: project.id,
      title: "Refactor router",
      branch: "feat/router-v2",
      settledAt: T0,
    });
    const otherThread = makeThreadShell("thread-2", {
      projectId: project.id,
      title: "Open",
    });
    const projection = makeProjection(
      thread.id,
      {
        providerThreads: [
          {
            id: "pt-1",
            driver: "claudeAgent",
            providerInstanceId: "claudeAgent",
            providerSessionId: null,
            appThreadId: thread.id,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            forkedFrom: null,
            handoffIds: [],
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            createdAt: T0,
            updatedAt: T0,
            contextUsage: {
              usedTokens: 12_000,
              maxTokens: 200_000,
              inputTokens: 10_000,
              outputTokens: 2_000,
              cachedInputTokens: 2_000,
              autoCompactThreshold: 180_000,
            },
          },
        ],
      },
      {
        projectId: project.id,
        title: "Refactor router",
        branch: "feat/router-v2",
        settledAt: T0,
        activeProviderThreadId: "pt-1",
      },
    );

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { [project.id]: project },
        threadsById: { [thread.id]: thread, [otherThread.id]: otherThread },
      },
      activeThreadId: thread.id,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: thread.id,
        synchronized: true,
        projection,
      },
      attentionReturnPoint: {
        threadId: otherThread.id,
        draftKey: otherThread.id,
        scroll: null,
        inspector: null,
        compare: null,
        halfTileMode: "orchestrate",
        fleetOpen: undefined,
      },
      subagentTelemetryByKey: {
        "sub-1": makeTelemetryEntry({
          key: "sub-1",
          subagentId: "sub-1",
          owningThreadId: thread.id,
          phase: "thinking",
        }),
      },
    });

    await act(async () => {
      root.render(<StreamHeader threadId={thread.id} showNavToggle={true} onOpenNav={vi.fn()} />);
    });

    expect(container.querySelector('[aria-label="Open navigation"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Toggle Fleet Rail (Ctrl+D)"]')).not.toBeNull();
    expect(container.querySelector('[title="Return to Open (Ctrl+Shift+S)"]')).not.toBeNull();

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });

    expect(container.querySelector('[aria-label="Отвори навигацију"]')).not.toBeNull();
    expect(
      container.querySelector('[aria-label="Прикажи или сакриј траку Флоте (Ctrl+D)"]'),
    ).not.toBeNull();
    expect(container.querySelector('[title="Повратак на Open (Ctrl+Shift+S)"]')).not.toBeNull();
    expect(container.querySelector('[data-settled-chip="true"]')?.textContent).toBe("Завршено");
    expect(container.querySelector('[aria-label="Радње над нити"]')).not.toBeNull();
    expect(
      container.querySelector("[data-context-instrument-tone]")?.getAttribute("title"),
    ).toContain("Контекст:");
    expect(container.textContent).toContain("Флота");

    // Thread title and project favicon tooltip stay untouched; project name text and branch chip are omitted.
    expect(
      container.querySelector('[data-header-project-detail="favicon"]')?.getAttribute("title"),
    ).toContain("Hobotnica");
    expect(container.querySelector('[data-header-project-detail="title"]')).toBeNull();
    expect(container.querySelector("[data-thread-checkout]")).toBeNull();
    expect(container.textContent).toContain("Refactor router");
  });

  it("localizes PaneSwitcher, ReplacePaneDialog, and PaneHeading while keeping canonical data-state", async () => {
    const project = makeProject({
      id: "proj-1",
      title: "Core",
      workspaceRoot: "/workspace/core",
    });
    const threadA = makeThreadShell("thread-a", {
      projectId: project.id,
      title: "Investigate timeout",
    });
    const threadB = makeThreadShell("thread-b", {
      projectId: "missing-proj",
      title: "",
    });
    const workspace = {
      count: 2 as const,
      focus: false,
      order: [threadA.id, threadB.id, null] as readonly (string | null)[],
      recent: [] as readonly (string | null)[],
      replacement: { threadId: threadB.id },
    };

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { [project.id]: project },
        threadsById: { [threadA.id]: threadA, [threadB.id]: threadB },
      },
      activeThreadId: threadA.id,
      workspace,
      rootThreadsById: {
        [threadA.id]: {
          ...createInitialActiveThreadState(),
          threadId: threadA.id,
          synchronized: true,
        },
      },
    });

    await act(async () => {
      root.render(
        <>
          <PaneHeading
            threadId={threadA.id}
            projectId={project.id}
            slot={1}
            working={false}
            attention={true}
          />
          <PaneSwitcher
            workspace={workspace}
            activeId={threadA.id}
            visible={[threadA.id, threadB.id]}
            onCount={vi.fn()}
            onFocus={vi.fn()}
          />
          <ReplacePaneDialog workspace={workspace} />
        </>,
      );
    });

    const stateBadge = container.querySelector(".night-state");
    expect(stateBadge?.getAttribute("data-state")).toBe("Needs you");
    expect(stateBadge?.textContent).toBe("Needs you");

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });

    // Canonical data-state stays English for CSS styling; visible text switches to Serbian.
    expect(stateBadge?.getAttribute("data-state")).toBe("Needs you");
    expect(stateBadge?.textContent).toBe("Чека на вас");
    expect(container.querySelector('[aria-label="Затвори окно 1"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Распоред разговора"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Изаберите окно за замену"]')).not.toBeNull();
    expect(container.textContent).toContain("Привремени / Без наслова");
    expect(container.textContent).toContain("Нова нит");
    expect(container.textContent).toContain("Core / Investigate timeout");
    expect(container.textContent).toContain(
      "Отворите Привремени / Без наслова. Остала покретања и нацрти остају нетакнути.",
    );
  });

  it("localizes ChatPane status, ProjectSwitcher, and StreamColumn live seat plurals without translating server errors", async () => {
    const project = makeProject({
      id: "proj-1",
      title: "Hobotnica",
      workspaceRoot: "/home/user/hobotnica",
    });
    const thread = makeThreadShell("thread-1", { projectId: project.id, title: "Demo" });
    const serverError = "Upstream RPC failed: ECONNRESET";

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { [project.id]: project },
        threadsById: { [thread.id]: thread },
      },
      activeThreadId: thread.id,
      workspace: {
        count: 2,
        focus: false,
        order: [thread.id, "thread-missing"],
        recent: [],
        replacement: null,
      },
      rootThreadsById: {
        "thread-missing": {
          ...createInitialActiveThreadState(),
          threadId: "thread-missing",
          unavailable: true,
          error: serverError,
        },
      },
      subagentTelemetryByKey: {
        s1: makeTelemetryEntry({
          key: "s1",
          subagentId: "s1",
          owningThreadId: thread.id,
          title: "Reviewer Alpha",
          phase: "thinking",
          activeToolName: null,
          currentActivityLabel: null,
        }),
        s2: makeTelemetryEntry({
          key: "s2",
          subagentId: "s2",
          owningThreadId: thread.id,
          title: "Builder Beta",
          phase: "tool_running",
          activeToolName: "bash",
          currentActivityLabel: null,
        }),
      },
    });

    const composerProps = {
      providers: [],
      modelSelection: null,
      interactionMode: "default" as const,
      hasActiveRun: false,
      textareaRef: createRef<HTMLTextAreaElement>(),
      onChangeModelSelection: vi.fn(),
      onSubmitMessage: vi.fn().mockResolvedValue(undefined),
    };

    await act(async () => {
      root.render(
        <>
          <ChatPane
            active={false}
            activeRef={createRef<HTMLTextAreaElement>()}
            focusComposer={vi.fn()}
            modelPickerOpenNonce={0}
            threadId="thread-missing"
            header={{}}
            errorBanner={null}
            fleetVisible={false}
            pendingComposerFocusRef={createRef<string>()}
            onOpenImage={vi.fn()}
          />
          <ProjectSwitcher
            projects={[project]}
            selectedProjectId={null}
            onSelectProject={vi.fn()}
            onAddProject={vi.fn()}
            mode="filter"
          />
          <StreamColumn
            threadId={thread.id}
            header={{}}
            errorBanner={null}
            hasNeedsYou={false}
            fleetVisible={false}
            pendingComposerFocusRef={createRef<string>()}
            composer={composerProps}
            onOpenCompactStage={vi.fn()}
            onOpenImage={vi.fn()}
          />
        </>,
      );
    });

    expect(container.textContent).toContain("2 LIVE SEATS");
    expect(container.textContent).toContain(serverError);

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });

    // Server error stays untouched while buttons localize.
    expect(container.textContent).toContain(serverError);
    expect(container.textContent).toContain("Затвори окно");
    expect(container.textContent).toContain("Покушај поново");

    // Compact live monitor uses Serbian plural "few" for 2 seats and keeps tool/agent names verbatim.
    expect(container.textContent).toContain("2 АКТИВНА МЕСТА");
    expect(container.textContent).toContain("Reviewer Alpha");
    expect(container.textContent).toContain("размишља");
    expect(container.textContent).toContain("Builder Beta");
    expect(container.textContent).toContain("bash");
    expect(container.textContent).toContain("Отвори сцену");

    // ProjectSwitcher trigger and search match localized Serbian label.
    const switcherTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Филтрирај по пројекту: Сви пројекти"]',
    );
    expect(switcherTrigger).not.toBeNull();
    await act(async () => {
      switcherTrigger?.click();
    });
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Претражи пројекте"]',
    );
    expect(searchInput?.placeholder).toBe("Претражи пројекте...");
    await act(async () => {
      if (searchInput) setNativeValue(searchInput, "сви");
    });
    expect(container.textContent).toContain("Сви пројекти");
    expect(container.textContent).toContain("Додај пројекат");
  });
});
