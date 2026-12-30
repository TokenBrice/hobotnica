import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireServerBuildInfo,
  WireServerConfig,
  WireServerDrainState,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef, Profiler } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { App } from "../App.tsx";
import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import type { PendingLaunch } from "../state/store/types.ts";
import { createInitialServerConfigState } from "../state/serverConfigReducer.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { AppStatusBanner, resolveAppStatus } from "./AppStatusBanner.tsx";
import { Composer, type ComposerSubmitPayload } from "./Composer.tsx";
import { NeedsYouTray } from "./NeedsYouTray.tsx";
import { QueueTray } from "./QueueTray.tsx";
import { makeProjection, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

const T0 = "2026-11-29T10:00:00.000Z";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const buildInfo: WireServerBuildInfo = {
  commitSha: SHA_A,
  artifactId: "artifact-a",
  serviceManaged: true,
};

const drainState: WireServerDrainState = {
  draining: true,
  requestedAt: T0,
  deadlineAt: "2026-11-29T10:05:00.000Z",
  stagedRelease: SHA_B,
  activeCount: 2,
  blockers: [
    { threadId: "thread-1", kind: "active_run" },
    { threadId: "thread-unknown", kind: "pending_request" },
  ],
  reason: null,
};

const project: WireOrchestrationProjectShell = {
  id: "proj-1",
  title: "Hobotnica",
  workspaceRoot: "/workspace/hobotnica",
  defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
  scripts: [],
  createdAt: T0,
  updatedAt: T0,
};

const threadShell: WireOrchestrationV2ThreadShell = {
  createdBy: "user",
  creationSource: "web",
  id: "thread-1",
  projectId: "proj-1",
  title: "Blocking Thread",
  providerInstanceId: "claudeAgent",
  modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
  runtimeMode: "auto",
  interactionMode: "default",
  branch: "main",
  worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: T0,
  updatedAt: T0,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
};

function makeBlockingProjection(
  overrides: Partial<WireOrchestrationV2ThreadProjection> = {},
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    "thread-1",
    { updatedAt: T0, ...overrides },
    {
      title: "Blocking Thread",
      runtimeMode: "auto",
      branch: "main",
      createdAt: T0,
      updatedAt: T0,
    },
  );
}

const provider: WireProviderStatus = {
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

function withConfig(config: Partial<WireServerConfig>) {
  return {
    ...createInitialServerConfigState(),
    config: config as WireServerConfig,
  };
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.trim() === text,
  );
}

describe("resolveAppStatus precedence", () => {
  const staged = { ...buildInfo, stagedCommitSha: SHA_B };

  it("ranks Disconnected over Draining over New build ready", () => {
    const base = {
      buildInfo: staged,
      drainState,
      bundleBuildInfo: buildInfo,
      chunkReload: { reloadedRecently: false },
    };
    expect(resolveAppStatus({ ...base, connectionState: "reconnecting" })?.kind).toBe(
      "disconnected",
    );
    expect(resolveAppStatus({ ...base, connectionState: "connected" })?.kind).toBe("draining");
    expect(
      resolveAppStatus({
        ...base,
        connectionState: "connected",
        drainState: { ...drainState, draining: false },
      })?.kind,
    ).toBe("build_ready");
  });

  it("detects staged releases, stale bundles and chunk failures independently", () => {
    const connected = { connectionState: "connected" as const, drainState: undefined };
    expect(
      resolveAppStatus({ ...connected, buildInfo, bundleBuildInfo: buildInfo, chunkReload: null }),
    ).toBeNull();
    expect(
      resolveAppStatus({
        ...connected,
        buildInfo: { ...buildInfo, stagedCommitSha: SHA_A },
        bundleBuildInfo: buildInfo,
        chunkReload: null,
      }),
    ).toBeNull();
    expect(
      resolveAppStatus({
        ...connected,
        buildInfo: staged,
        bundleBuildInfo: null,
        chunkReload: null,
      }),
    ).toMatchObject({ kind: "build_ready", staged, bundleStale: false });
    expect(
      resolveAppStatus({
        ...connected,
        buildInfo: { ...buildInfo, artifactId: "artifact-new" },
        bundleBuildInfo: buildInfo,
        chunkReload: null,
      }),
    ).toMatchObject({ kind: "build_ready", staged: null, bundleStale: true });
    expect(
      resolveAppStatus({
        ...connected,
        buildInfo: undefined,
        bundleBuildInfo: null,
        chunkReload: { reloadedRecently: false },
      }),
    ).toMatchObject({ kind: "build_ready", chunkReload: { reloadedRecently: false } });
  });
});

describe("App-level status banner", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  beforeEach(() => {
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize: vi.fn().mockResolvedValue({ authenticated: true }),
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": project },
        threadsById: { "thread-1": threadShell },
      },
      activeThreadId: null,
      serverConfig: withConfig({ buildInfo, drainState }),
    });
  });

  async function renderApp() {
    await Promise.all([
      import("./ChatPane.tsx"),
      import("./NewThreadDraft.tsx"),
      import("./NavRail.tsx"),
      import("./CouncilCompare.tsx"),
    ]);
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
  }

  const banner = () => container.querySelector("main [data-app-status]");

  it.each([
    [
      "loaded thread",
      () => ({
        activeThreadId: "thread-1",
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-1",
          projection: makeBlockingProjection(),
        },
      }),
    ],
    [
      "loading thread",
      () => ({
        activeThreadId: "thread-1",
        activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1" },
      }),
    ],
    ["new thread", () => ({ activeThreadId: null })],
  ])("renders the draining banner in the %s layout branch", async (_label, state) => {
    useCockpitStore.setState(state());
    await renderApp();
    expect(banner()?.getAttribute("data-app-status")).toBe("draining");
  });

  it("shows Disconnected instead of Draining while the socket is down in every branch", async () => {
    useCockpitStore.setState({ connectionState: "reconnecting" });
    await renderApp();
    expect(banner()?.getAttribute("data-app-status")).toBe("disconnected");
    expect(banner()?.getAttribute("data-hazard-rail")).toBe("rose");
    expect(banner()?.querySelector('[data-status-stamp="offline"]')?.textContent).toBe("OFFLINE");
    expect(banner()?.textContent).toContain("Connection reconnecting");
    expect(container.querySelectorAll("[data-app-status]")).toHaveLength(1);
  });

  it("offers Reconnect on closed connection and maps all 3 states onto unified rose/amber/cyan hazard rails", async () => {
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    useCockpitStore.setState({ connectionState: "closed", initialize });
    await renderApp();
    expect(banner()?.getAttribute("data-hazard-rail")).toBe("rose");
    expect(banner()?.querySelector('[data-status-stamp="offline"]')?.textContent).toBe("OFFLINE");
    const reconnectBtn = findButton(banner()!, "Reconnect");
    expect(reconnectBtn).toBeDefined();
    initialize.mockClear();
    await act(async () => {
      reconnectBtn!.click();
      await Promise.resolve();
    });
    expect(initialize).toHaveBeenCalledTimes(1);

    act(() => {
      useCockpitStore.setState({ connectionState: "connected" });
    });
    expect(banner()?.getAttribute("data-app-status")).toBe("draining");
    expect(banner()?.getAttribute("data-hazard-rail")).toBe("amber");
    expect(banner()?.querySelector('[data-status-stamp="draining"]')?.textContent).toBe("DRAINING");

    act(() => {
      useCockpitStore.setState({
        bundleBuildInfo: buildInfo,
        serverConfig: withConfig({
          buildInfo: { ...buildInfo, artifactId: "artifact-new" },
          drainState: { ...drainState, draining: false },
        }),
      });
    });
    expect(banner()?.getAttribute("data-app-status")).toBe("build-ready");
    expect(banner()?.getAttribute("data-hazard-rail")).toBe("cyan");
    expect(banner()?.querySelector('[data-status-stamp="update-ready"]')?.textContent).toBe(
      "UPDATE READY",
    );
  });

  it("lists every blocker with a readable kind, jumps to the thread, and cancels the drain", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-11-29T10:03:30.000Z"));
    const cancelDrain = vi.fn().mockResolvedValue({ ...drainState, draining: false });
    const selectThread = vi.fn();
    useCockpitStore.setState({ cancelDrain, selectThread });
    await renderApp();

    const status = banner()!;
    expect(status.textContent).toContain("2 active");
    expect(status.textContent).toContain("Deadline in 1:30");
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(status.textContent).toContain("Deadline in 1:00");

    const blockers = status.querySelectorAll('[aria-label="Drain blockers"] button');
    expect(Array.from(blockers, (button) => button.textContent)).toEqual([
      "Blocking Thread · Active run",
      "thread-unknown · Pending request",
    ]);
    act(() => {
      (blockers[0] as HTMLButtonElement).click();
    });
    expect(selectThread).toHaveBeenCalledWith("thread-1");

    await act(async () => {
      findButton(status, "Cancel drain")!.click();
      await Promise.resolve();
    });
    expect(cancelDrain).toHaveBeenCalledTimes(1);
  });

  it("keeps blockers and Cancel drain visible after a missed deadline", async () => {
    useCockpitStore.setState({
      serverConfig: withConfig({
        buildInfo,
        drainState: { ...drainState, reason: "deadline", deadlineAt: T0 },
      }),
    });
    await renderApp();
    const status = banner()!;
    expect(status.textContent).toContain("Drain deadline reached");
    expect(status.querySelectorAll('[aria-label="Drain blockers"] li')).toHaveLength(2);
    expect(findButton(status, "Cancel drain")).toBeDefined();
  });

  it("offers Drain & Restart for a staged service-managed release", async () => {
    const requestDrainAndRestart = vi.fn().mockResolvedValue(drainState);
    useCockpitStore.setState({
      requestDrainAndRestart,
      bundleBuildInfo: buildInfo,
      serverConfig: withConfig({ buildInfo: { ...buildInfo, stagedCommitSha: SHA_B } }),
    });
    await renderApp();
    const status = banner()!;
    expect(status.getAttribute("data-app-status")).toBe("build-ready");
    expect(status.textContent).toContain("New build ready: bbbbbbb");
    expect(findButton(status, "Reload UI")).toBeUndefined();
    await act(async () => {
      findButton(status, "Drain & Restart when idle")!.click();
      await Promise.resolve();
    });
    expect(requestDrainAndRestart).toHaveBeenCalledWith({ stagedRelease: SHA_B });
  });

  it("explains the CLI path when the server is not service-managed", async () => {
    useCockpitStore.setState({
      serverConfig: withConfig({
        buildInfo: { ...buildInfo, serviceManaged: false, stagedCommitSha: SHA_B },
      }),
    });
    await renderApp();
    expect(findButton(banner()!, "Drain & Restart when idle")).toBeUndefined();
    expect(banner()!.textContent).toContain("hobotnica update activate");
  });

  it("offers Reload UI when the running build no longer matches the loaded bundle", async () => {
    const reloadUi = vi.fn();
    useCockpitStore.setState({
      reloadUi,
      bundleBuildInfo: buildInfo,
      serverConfig: withConfig({ buildInfo: { ...buildInfo, artifactId: "artifact-new" } }),
    });
    await renderApp();
    expect(banner()!.textContent).toContain("A new Hobotnica build is running");
    act(() => {
      findButton(banner()!, "Reload UI")!.click();
    });
    expect(reloadUi).toHaveBeenCalledTimes(1);
  });

  it("surfaces a lazy-chunk failure as a reload prompt", async () => {
    useCockpitStore.setState({
      serverConfig: withConfig({ buildInfo }),
      bundleBuildInfo: buildInfo,
      chunkReloadRequired: { reloadedRecently: false },
    });
    await renderApp();
    expect(banner()!.textContent).toContain("App updated on server. Reload to open this panel.");
    expect(findButton(banner()!, "Reload UI")).toBeDefined();
  });

  it("renders draining and reload banners cleanly inside full-screen Council Compare preset", async () => {
    const cancelDrain = vi.fn().mockResolvedValue({ ...drainState, draining: false });
    const reloadUi = vi.fn();
    useCockpitStore.setState({
      cancelDrain,
      reloadUi,
      activeThreadId: "thread-1",
      compareOpen: true,
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection: makeBlockingProjection(),
      },
    });
    await renderApp();

    expect(
      container.querySelector("[data-spatial-preset]")?.getAttribute("data-spatial-preset"),
    ).toBe("compare");
    expect(container.querySelectorAll("[data-app-status]")).toHaveLength(1);
    const drainingBanner = banner()!;
    expect(drainingBanner.getAttribute("data-app-status")).toBe("draining");
    expect(drainingBanner.getAttribute("role")).toBe("region");
    expect(drainingBanner.getAttribute("aria-label")).toBe("Server drain status");
    const statusText = drainingBanner.querySelector('[role="status"]')!;
    expect(statusText.textContent).toContain("Draining for restart");
    expect(statusText.querySelectorAll("button")).toHaveLength(0);

    await act(async () => {
      findButton(drainingBanner, "Cancel drain")!.click();
      await Promise.resolve();
    });
    expect(cancelDrain).toHaveBeenCalledTimes(1);

    act(() => {
      useCockpitStore.setState({
        bundleBuildInfo: buildInfo,
        serverConfig: withConfig({
          buildInfo: { ...buildInfo, artifactId: "artifact-new" },
          drainState: { ...drainState, draining: false },
        }),
      });
    });
    expect(container.querySelectorAll("[data-app-status]")).toHaveLength(1);
    const buildBanner = banner()!;
    expect(buildBanner.getAttribute("data-app-status")).toBe("build-ready");
    expect(buildBanner.getAttribute("role")).toBe("region");
    expect(buildBanner.getAttribute("aria-label")).toBe("Build update status");
    const buildStatusText = buildBanner.querySelector('[role="status"]')!;
    expect(buildStatusText.textContent).toContain("A new Hobotnica build is running");
    expect(buildStatusText.querySelectorAll("button")).toHaveLength(0);

    act(() => {
      findButton(buildBanner, "Reload UI")!.click();
    });
    expect(reloadUi).toHaveBeenCalledTimes(1);
  });

  it("displays Restarting server... when drain reason is restart", async () => {
    useCockpitStore.setState({
      serverConfig: withConfig({
        buildInfo,
        drainState: { ...drainState, deadlineAt: null, reason: "restart" },
      }),
    });
    await renderApp();
    const status = banner()!;
    expect(status.textContent).toContain("Restarting server...");
    expect(status.textContent).not.toContain("Restarts when idle");
  });

  it("displays Restart failed and stops the countdown when drain reason holds a restart error", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-11-29T10:03:30.000Z"));
    useCockpitStore.setState({
      serverConfig: withConfig({
        buildInfo,
        drainState: {
          ...drainState,
          activeCount: 0,
          blockers: [],
          reason: "systemctl exited with status 1.",
        },
      }),
    });
    await renderApp();
    const status = banner()!;
    expect(status.textContent).toContain("Restart failed: systemctl exited with status 1.");
    expect(status.textContent).not.toContain("Deadline in");
    expect(status.textContent).not.toContain("Drain deadline reached");
    expect(findButton(status, "Cancel drain")).toBeDefined();
    act(() => {
      vi.advanceTimersByTime(300_000);
    });
    expect(status.textContent).toContain("Restart failed: systemctl exited with status 1.");
    expect(status.textContent).not.toContain("Drain deadline reached");
  });

  it("renders Pending launch failed banner with Retry and Discard wired to store actions and sr-Cyrl copy", async () => {
    const retryFailedLaunch = vi.fn().mockResolvedValue(undefined);
    const discardFailedLaunch = vi.fn();
    const failedLaunch: PendingLaunch = {
      input: {
        commandId: "cmd-fail-1",
        threadId: "thread-fail-1",
        creationSource: "web",
        projectId: "proj-1",
        title: "Investigate timeout",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
        runtimeMode: "auto",
        workspaceStrategy: { type: "root" },
      },
      fingerprint: "fp-1",
      mayHaveCommitted: true,
      rejection: "Worktree base ref missing",
    };

    useCockpitStore.setState({
      serverConfig: withConfig({ buildInfo }),
      failedLaunches: [failedLaunch],
      retryFailedLaunch,
      discardFailedLaunch,
    });

    act(() => {
      root.render(<AppStatusBanner />);
    });

    const launchBanner = container.querySelector<HTMLElement>('[data-failed-launch="proj-1"]');
    expect(launchBanner).not.toBeNull();
    expect(launchBanner?.textContent).toContain("Pending launch failed");
    expect(launchBanner?.textContent).toContain("Hobotnica");
    expect(launchBanner?.textContent).toContain("Worktree base ref missing");

    const retryBtn = findButton(launchBanner!, "Retry")!;
    const discardBtn = findButton(launchBanner!, "Discard")!;
    expect(retryBtn.disabled).toBe(false);
    expect(discardBtn.disabled).toBe(false);

    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
    });
    expect(retryFailedLaunch).toHaveBeenCalledWith("proj-1");

    act(() => {
      discardBtn.click();
    });
    expect(discardFailedLaunch).toHaveBeenCalledWith("proj-1");

    // Retry is disabled while disconnected so users cannot fire guaranteed-failing retries offline.
    act(() => {
      useCockpitStore.setState({ connectionState: "reconnecting" });
    });
    expect(
      findButton(container.querySelector('[data-failed-launch="proj-1"]')!, "Retry")?.disabled,
    ).toBe(true);

    // Serbian localization covers stamp, copy, and both action buttons.
    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    try {
      const srBanner = container.querySelector('[data-failed-launch="proj-1"]')!;
      expect(srBanner.textContent).toContain("Покретање на чекању није успело");
      expect(findButton(srBanner, "Покушај поново")).toBeDefined();
      expect(findButton(srBanner, "Одбаци")).toBeDefined();
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
  });

  it("commits 0 times across 200 streaming shell updates when connected with no active status", () => {
    useCockpitStore.setState({
      connectionState: "connected",
      serverConfig: withConfig({ buildInfo }),
      bundleBuildInfo: buildInfo,
      chunkReloadRequired: null,
      failedLaunches: [],
    });

    const onRender = vi.fn();
    act(() => {
      root.render(
        <Profiler id="AppStatusBanner" onRender={onRender}>
          <AppStatusBanner />
        </Profiler>,
      );
    });
    expect(onRender).toHaveBeenCalledTimes(1);
    onRender.mockClear();

    act(() => {
      for (let idx = 0; idx < 200; idx += 1) {
        const current = useCockpitStore.getState().shell;
        useCockpitStore.setState({
          shell: {
            ...current,
            threadsById: {
              ...current.threadsById,
              "thread-1": {
                ...threadShell,
                itemCount: idx + 1,
                updatedAt: `2026-11-29T10:00:${String(idx % 60).padStart(2, "0")}.000Z`,
              },
            },
          },
        });
      }
    });
    expect(onRender).toHaveBeenCalledTimes(0);
  });
});

describe("operator surfaces while draining", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    useCockpitStore.setState({
      connectionState: "connected",
      serverConfig: withConfig({ buildInfo, drainState }),
    });
  });

  function renderComposer(onSubmitMessage: (payload: ComposerSubmitPayload) => Promise<void>) {
    useCockpitStore.setState({
      providers: [provider],
      draftsByThreadId: { "thread-1": { text: "ship it after restart", attachments: [] } },
    });
    act(() => {
      root.render(
        <Composer
          draftKey="thread-1"
          threadId="thread-1"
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
  }

  it("keeps sending enabled with a queued-for-restart hint and clears the draft only on success", async () => {
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
      .mockResolvedValue(undefined);
    renderComposer(onSubmitMessage);
    expect(container.querySelector('[data-drain-hint="true"]')?.textContent).toContain(
      "queued for after restart",
    );
    const send = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Send message (Enter)"]',
    )!;
    expect(send.disabled).toBe(false);
    await act(async () => {
      send.click();
      await Promise.resolve();
    });
    expect(onSubmitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "ship it after restart", intent: "send" }),
    );
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.text ?? "").toBe("");
  });

  it("keeps the draft text when a drain-time send is rejected", async () => {
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
      .mockRejectedValue(new Error("Server restarting"));
    renderComposer(onSubmitMessage);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Send message (Enter)"]')!
        .click();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.text).toBe(
      "ship it after restart",
    );
    expect(container.querySelector("textarea")?.value).toBe("ship it after restart");
  });

  it("labels drain-held queued runs and hides the manual Resume Queue control", () => {
    const run: WireOrchestrationV2Run = {
      id: "run-q-1",
      threadId: "thread-1",
      ordinal: 2,
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: "msg-q-1",
      rootNodeId: null,
      activeAttemptId: null,
      status: "queued",
      queuePosition: 0,
      queueHeld: true,
      drainHeld: true,
      requestedAt: T0,
      startedAt: null,
      completedAt: null,
      contextHandoffId: null,
    };
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection: makeBlockingProjection({
          runs: [run],
          messages: [
            {
              id: "msg-q-1",
              threadId: "thread-1",
              runId: run.id,
              nodeId: null,
              createdBy: "user",
              creationSource: "web",
              role: "user",
              text: "After restart please",
              attachments: [],
              streaming: false,
              createdAt: T0,
              updatedAt: T0,
            },
          ],
        }),
      },
    });
    act(() => {
      root.render(<QueueTray threadId="thread-1" />);
    });
    expect(container.querySelector('[data-drain-held="true"]')?.textContent).toBe(
      "Queued for after restart",
    );
    expect(container.textContent).not.toContain("Resume Queue");
  });

  it("keeps pending questions answerable so operators can unblock the drain", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    useCockpitStore.setState({
      dispatchCommand,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection: makeBlockingProjection({
          runtimeRequests: [
            {
              id: "req-q-1",
              nodeId: "node-1",
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: "sess-1" },
              createdAt: T0,
              resolvedAt: null,
            },
          ],
          turnItems: [
            {
              id: "item-q-1",
              type: "user_input_request",
              threadId: "thread-1",
              runId: "run-1",
              nodeId: "node-1",
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "waiting",
              title: "Pick a rollout",
              startedAt: T0,
              completedAt: null,
              updatedAt: T0,
              requestId: "req-q-1",
              questions: [
                {
                  id: "plan",
                  header: "Plan",
                  question: "Ship now?",
                  options: [{ label: "Yes", value: "yes", description: "Ship it" }],
                },
              ],
            },
          ],
        }),
      },
    });
    act(() => {
      root.render(<NeedsYouTray threadId="thread-1" />);
    });
    const option = Array.from(container.querySelectorAll("label")).find((label) =>
      label.textContent?.includes("Yes"),
    )!;
    act(() => {
      option.click();
    });
    const submit = findButton(container, "Submit")!;
    expect(submit.disabled).toBe(false);
    await act(async () => {
      submit.click();
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "runtime-request.respond", requestId: "req-q-1" }),
    );
  });
});
