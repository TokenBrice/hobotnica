// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Playwright callbacks run outside the Effect runtime.
// --disable-gpu uses cheaper software compositing while preserving SwiftShader WebGL.
import { redactProviderFailureText } from "@hobotnica/provider-core/server/failure";
import {
  BUILT_IN_BROWSER_PROFILES,
  FILL_PREVIEW_VIEWPORT,
  findBrowserProfile,
  INCOGNITO_BROWSER_PROFILE_ID,
  type PreviewReportStatusInput,
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  type PreviewAutomationActionEvent,
  type PreviewAutomationClickInput,
  type PreviewAutomationDialogInput,
  type PreviewAutomationConsoleEntry,
  type PreviewAutomationDragInput,
  type PreviewAutomationEvaluateInput,
  type PreviewAutomationFillInput,
  type PreviewTabId,
  type PreviewAutomationHoverInput,
  type PreviewAutomationLoadError,
  type PreviewAutomationNavigateInput,
  type PreviewAutomationNetworkEntry,
  type PreviewAutomationOpenInput,
  type PreviewAutomationPressInput,
  type PreviewAutomationRequest,
  type PreviewAutomationResizeInput,
  type PreviewAutomationScrollInput,
  type PreviewAutomationSelectInput,
  type PreviewAutomationSetColorSchemeInput,
  type PreviewAutomationSnapshotInput,
  type PreviewAutomationStatus,
  type PreviewAutomationTypeInput,
  type PreviewAutomationUploadInput,
  type PreviewAutomationWaitForInput,
  type PreviewEvent,
  type PreviewNavStatus,
  type PreviewSessionSnapshot,
  type PreviewViewportSetting,
  ThreadId,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  type PreviewAppearancePreference,
} from "@hobotnica/contracts";
import { AgentScope, agentScopeLauncherScript } from "@hobotnica/shared/AgentScope";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { appLinkUrl } from "@hobotnica/shared/appLinks";
import { normalizePreviewUrl } from "@hobotnica/shared/preview";
import { resolvePreviewViewport } from "@hobotnica/shared/previewViewport";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { constVoid } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type {
  BrowserContext,
  CDPSession,
  Dialog,
  Download,
  FileChooser,
  Page,
  Response,
} from "playwright-core";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as PreviewManager from "./Manager.ts";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import { readPreviewUploads } from "./PreviewUpload.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import { pagePainting, presentAsChrome, ServerBrowserContexts } from "./ServerBrowserContexts.ts";
import { BrowserControlInterrupted, SessionControl } from "./SessionControl.ts";
import { installPdfDocumentNavigation, isPdfAssetUrl } from "./PdfDocumentNavigation.ts";

const SERVER_HOST_CLIENT_ID = SERVER_BROWSER_AUTOMATION_CLIENT_ID;
const RENDER_SCALE = 2;
const HOST_RECONNECT_DELAY = "1 second";
const UNATTACHED_FILL_VIEWPORT = { width: 1280, height: 800 } as const;
const NAVIGATION_TIMEOUT_MS = 15_000;
// Status reads run in the renderer; a busy page must not hold a status past the broker's grace.
const STATUS_READ_MS = 250;
const ACTION_TIMELINE_LIMIT = 50;

export class ServerBrowserTabNotFoundError extends Schema.TaggedError<ServerBrowserTabNotFoundError>()(
  "ServerBrowserTabNotFoundError",
  { threadId: Schema.String, tabId: Schema.String },
) {
  override get message(): string {
    return "The server preview tab does not exist.";
  }
}

const isTabNotFound = Schema.is(ServerBrowserTabNotFoundError);
const isHostSetupError = Schema.is(
  Schema.Union([
    PreviewBrowserHost.PreviewBrowserSandboxError,
    PreviewBrowserHost.PreviewBrowserLibrariesError,
    PreviewBrowserHost.PreviewBrowserRootError,
  ]),
);

class ServerBrowserStartupCleanupError extends Schema.TaggedError<ServerBrowserStartupCleanupError>()(
  "ServerBrowserStartupCleanupError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The server preview could not clear ${this.path} from an earlier run.`;
  }
}

export class ServerBrowserLaunchError extends Schema.TaggedError<ServerBrowserLaunchError>()(
  "ServerBrowserLaunchError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The server preview browser could not start.";
  }
}

export class ServerBrowser extends Context.Service<ServerBrowser, {}>()(
  "hobotnica/preview/ServerBrowser",
) {}

interface ServerTab {
  readonly threadId: ThreadId;
  readonly tabId: string;
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly createdAt: number;
  usedAt: number;
  /** Includes queued requests and metadata reads that do not need a painted page. */
  activeRequests: number;
  painting:
    | "active"
    | "checking"
    | { readonly resume: () => Promise<void>; restoring?: Promise<void> };
  neededAt: number;
  working: number;
  caughtUp: Promise<unknown>;
  lastSnapshot: {
    readonly console: ReadonlySet<PreviewAutomationConsoleEntry>;
    readonly network: ReadonlyMap<PreviewAutomationNetworkEntry, number>;
    readonly actions: ReadonlySet<PreviewAutomationActionEvent>;
  } | null;
  popup: Promise<PreviewTabId | undefined> | null;
  readonly consoleEntries: Array<PreviewAutomationConsoleEntry>;
  readonly networkEntries: Array<PreviewAutomationNetworkEntry>;
  readonly snippetRevisions: WeakMap<PreviewAutomationNetworkEntry, number>;
  readonly actionTimeline: Array<PreviewAutomationActionEvent>;
  readonly control: SessionControl;
  readonly isolatedContext: boolean;

  readonly profileId: string | undefined;
  readonly openerTabId: string | undefined;

  readonly downloads: Array<ServerDownload>;
  fileChooser: {
    readonly chooser: FileChooser;
    readonly accept: string;
  } | null;
  dialog: Dialog | null;
  setting: PreviewViewportSetting;
  colorScheme: PreviewAppearancePreference;
  zoomFactor: number;
  loading: boolean;
  loadError: PreviewAutomationLoadError | undefined;
  /** The renderer crash this page died of, or the one the page it replaced died of. */
  crash: PreviewAutomationLoadError | undefined;
  closing: boolean;
  initialNavigation: Promise<void> | null;
  navigationGeneration: number;
  /** The reported title a watch in the main document's isolated world waits to change from. */
  titleWatch: { readonly contextId: number; readonly title: string } | null;
  lastReport: PreviewReportStatusInput | null;

  abortedNavigation: {
    readonly url: string;
    readonly generation: number;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null;

  captureLock: Promise<void>;
}

interface ServerDownload {
  readonly fileName: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly completedAt: string;
}

/** Any agent may run these on any tab; evaluate needs ownership because scripts can mutate the page. */
const READ_OPERATIONS: ReadonlySet<PreviewAutomationRequest["operation"]> = new Set([
  "status",
  "snapshot",
  "waitFor",
]);

/** Of an action's or wait's deadline, the most left for the snapshot it asked for afterwards. */
const FOLLOW_UP_SNAPSHOT_RESERVE_MS = 2_500;

/** A short request splits its time evenly instead of leaving the action almost none. */
const followUpSnapshotReserveMs = (availableMs: number) =>
  Math.min(FOLLOW_UP_SNAPSHOT_RESERVE_MS, Math.max(0, Math.floor(availableMs / 2)));

/** Playwright reads a timeout of 0 as none, so an expired deadline still gets 1ms. */
const remainingMs = (deadlineMs: number) => Math.max(1, Math.floor(deadlineMs - performance.now()));

const navigationTimeoutMs = (deadlineMs = Infinity) =>
  Math.min(remainingMs(deadlineMs), NAVIGATION_TIMEOUT_MS);

const AGENT_TAB_LIMIT = 8;
const SERVER_TAB_LIMIT = 32;
const AGENT_TAB_IDLE_MS = 30 * 60 * 1000;
const IDLE_SWEEP_INTERVAL = "1 minute";
const UNWATCHED_PAINT_MS = 2 * 60_000;

const DOWNLOAD_LIMIT = 20;
const ABORTED_NAVIGATION_DOWNLOAD_WAIT_MS = 5_000;
const PAGE_CLOSE_GRACE_MS = 5_000;
const DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024;

const tabKey = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;

const pushBounded = <A>(
  buffer: Array<A>,
  entry: A,
  limit = ServerBrowserPage.DIAGNOSTIC_BUFFER_LIMIT,
  diagnostic?: (entry: A) => boolean,
) => {
  buffer.push(entry);
  if (buffer.length > limit) {
    const ordinary = diagnostic ? buffer.findIndex((candidate) => !diagnostic(candidate)) : 0;
    buffer.splice(Math.max(0, ordinary), 1);
  }
};

const consoleDiagnostic = (entry: PreviewAutomationConsoleEntry) =>
  ["warn", "warning", "error"].includes(entry.level);
const networkDiagnostic = (entry: PreviewAutomationNetworkEntry) =>
  entry.failed || (entry.status ?? 0) >= 400;

const responseSnippet = async (response: Response) => {
  const headers = response.headers();
  if (
    !/^(?:text\/plain|application\/json|[\w.+-]+\/[\w.+-]+\+json)(?:[;\s]|$)/i.test(
      headers["content-type"] ?? "",
    )
  )
    return undefined;
  if (headers["content-encoding"] && headers["content-encoding"] !== "identity") return undefined;
  const size = Number(
    headers["content-length"] ?? (await response.request().sizes()).responseBodySize,
  );
  if (!Number.isFinite(size) || size <= 0 || size > 65_536) return undefined;
  const body = await response.body();
  if (body.length > 65_536) return undefined;
  const snippet = new TextDecoder().decode(body);
  if (snippet.includes("\0") || snippet.includes("�")) return undefined;
  return redactProviderFailureText(ServerBrowserPage.withoutDiagnosticDataPayload(snippet))
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[REDACTED]")
    .slice(0, 500);
};

const viewportSettingsEqual = (left: PreviewViewportSetting, right: PreviewViewportSetting) =>
  left._tag === right._tag &&
  (left._tag === "fill" ||
    (right._tag !== "fill" && left.width === right.width && left.height === right.height));

const fixedViewportSize = (setting: PreviewViewportSetting) =>
  setting._tag === "fill" ? null : { width: setting.width, height: setting.height };

const TITLE_LIMIT = 512;
const TITLE_WORLD = "t3-preview-title";
// Observe root replacement without subscribing to body subtree mutations.
const titleChange = (reported: string) => `new Promise((resolve) => {
  const changed = () => document.title.slice(0, ${TITLE_LIMIT}) !== ${JSON.stringify(reported)};
  if (changed()) return resolve();
  let head;
  let root;
  let title;
  const observer = new MutationObserver(() => {
    if (changed()) {
      observer.disconnect();
      resolve();
    } else if (head !== document.head || root !== document.documentElement || title !== document.querySelector('title')) {
      observe();
    }
  });
  const observe = () => {
    observer.disconnect();
    observer.observe(document, { childList: true });
    root = document.documentElement;
    head = document.head;
    title = document.querySelector('title');
    if (root) observer.observe(root, { childList: true });
    if (head) observer.observe(head, { subtree: true, childList: true, characterData: true });
    if (title && !head?.contains(title)) {
      observer.observe(title, { subtree: true, childList: true, characterData: true });
      for (let ancestor = title.parentElement; ancestor; ancestor = ancestor.parentElement) {
        observer.observe(ancestor, { childList: true });
      }
    }
  };
  observe();
})`;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const host = { platform: yield* HostProcess.Platform, arch: yield* HostProcess.Architecture };
  const manager = yield* PreviewManager.PreviewManager;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const runPromise = Effect.runPromiseWith(
    yield* Effect.context<Effect.Services<ReturnType<typeof readPreviewUploads>>>(),
  );
  const { setupCommand, diagnose } = yield* PreviewBrowserHost.makeLaunchDiagnosis(config.baseDir);
  const agentScope = yield* AgentScope;
  const launchersDir = NodePath.join(config.stateDir, "server-browser", "launchers");

  const tabs = new Map<string, ServerTab>();
  const isolatedContexts = new WeakSet<BrowserContext>();
  const hasOtherTabInContext = (context: BrowserContext, excluding?: ServerTab) => {
    for (const candidate of tabs.values()) {
      if (candidate !== excluding && candidate.page.context() === context) return true;
    }
    for (const popup of adoptingPopups) {
      if (popup.context() === context) return true;
    }
    return false;
  };
  /** Dropped tabs whose page may still be running its unload handlers. */
  const unloadingPages = new Set<Page>();
  const closeUnusedContext = async (context: BrowserContext) => {
    if (!isolatedContexts.has(context) || hasOtherTabInContext(context)) return;
    for (const page of unloadingPages) if (page.context() === context) return;
    await context.close().catch(constVoid);
  };
  const pendingTabs = new Map<
    string,
    {
      readonly agentId: string | null;
      readonly deadlineMs?: number | undefined;
      promise?: Promise<ServerTab>;
    }
  >();

  const closedPendingTabs = new Set<string>();
  /** Popups from their event until they are in `tabs`: they share their opener's context. */
  const adoptingPopups = new Set<Page>();
  const adoptedPages = new Map<string, { readonly page: Page; readonly openerTabId: string }>();
  let hostConnectionId: string | null = null;

  const contexts = new ServerBrowserContexts({
    profilesDir: NodePath.join(config.stateDir, "server-browser", "profiles"),
    idleBrowserMs: 5 * 60_000,
    executable: () => runPromise(previewBrowser.executable),
    chrome: { platform: host.platform },
    // An agent scope keeps Chrome out of the server's memory protection and OOM score.
    launcher: async (executable) => {
      const launch = await runPromise(
        agentScope.wrap({ command: executable, args: [], name: "preview-browser" }),
      );
      if (launch.command === executable) return undefined;
      const { unit } = launch;
      const stop = () =>
        unit === undefined ? Promise.resolve() : runPromise(agentScope.stop(unit));
      const launcher = NodePath.join(launchersDir, NodeCrypto.randomUUID());
      const release = () => NodeFSP.rm(launcher, { force: true });
      try {
        await NodeFSP.mkdir(launchersDir, { recursive: true });
        await NodeFSP.writeFile(launcher, agentScopeLauncherScript(launch), { mode: 0o700 });
        return { path: launcher, release, stop };
      } catch (cause) {
        await Promise.allSettled([release(), stop()]);
        throw cause;
      }
    },
    diagnose: (executable, cause) =>
      runPromise(diagnose(executable, PreviewBrowserHost.playwrightLaunchOutput(cause) ?? "")),
    onContextClose: (context) => {
      for (const tab of tabs.values()) {
        if (tab.page.context() === context) dropTab(tab, true);
      }
    },
  });

  // Playwright cannot reload a crashed page, so a fresh page takes over its tab.
  const reopenCrashedTab = async (tab: ServerTab) => {
    const key = tabKey(tab.threadId, tab.tabId);
    if (tabs.get(key) !== tab) return;
    const crash = {
      url: ServerBrowserPage.withoutDataPayload(tab.page.url()).slice(0, 2048),
      code: -2,
      description: "Page crashed",
    };
    tab.crash = crash;
    const reopening = (async () => {
      // The session must name the crash before a new page reads it, or it would load the URL again.
      await runPromise(
        manager
          .reportStatus({
            threadId: tab.threadId,
            tabId: tab.tabId,
            serverControlled: true,
            navStatus: { _tag: "LoadFailed", title: "", ...crash },
            canGoBack: false,
            canGoForward: false,
          })
          .pipe(Effect.ignore),
      );
      dropTab(tab, false);
      // A context that is still closing would take the new page down with it.
      const context = tab.page.context();
      if (isolatedContexts.has(context) && !hasOtherTabInContext(context, tab)) {
        await context.close().catch(constVoid);
      }
      const { sessions } = await runPromise(manager.list({ threadId: tab.threadId }));
      const snapshot = sessions.find(
        (session) => session.tabId === tab.tabId && session.runtime === "server",
      );
      if (!snapshot) {
        throw new ServerBrowserTabNotFoundError({ threadId: tab.threadId, tabId: tab.tabId });
      }
      return createTab(snapshot);
    })().finally(() => {
      pendingTabs.delete(key);
      closedPendingTabs.delete(key);
    });
    // Reserved before the dead page leaves, so a lookup in between waits for its replacement.
    pendingTabs.set(key, { agentId: tab.control.agentId, promise: reopening });
    await reopening.catch(constVoid);
  };

  const dialogStatus = (tab: ServerTab) =>
    tab.dialog
      ? {
          type: tab.dialog.type(),
          message: tab.dialog.message().slice(0, 4000),
          defaultValue: tab.dialog.defaultValue().slice(0, 4000),
        }
      : null;

  const resolveDialog = async (tab: ServerTab, input: PreviewAutomationDialogInput) => {
    const dialog = tab.dialog;
    if (!dialog) throw new Error("No dialog is pending.");
    if (input.accept) await dialog.accept(input.promptText);
    else await dialog.dismiss();
    if (tab.dialog === dialog) tab.dialog = null;
    ServerBrowserPage.invalidateRefs(tab.page);
  };

  const report = (tab: ServerTab, navStatus: PreviewNavStatus) => {
    const generation = tab.navigationGeneration;
    const loadError = tab.loadError;
    void tab.cdp
      .send("Page.getNavigationHistory")
      .catch(() => null)
      .then((history) => {
        // A status the dead page still had in flight must not replace the crash.
        if (tab.crash) return;
        if (
          navStatus._tag === "Success" &&
          (tab.navigationGeneration !== generation || tab.loadError !== loadError)
        )
          return;
        const index = history?.currentIndex ?? 0;
        const count = history?.entries.length ?? 0;
        const input = {
          threadId: tab.threadId,
          tabId: tab.tabId,
          serverControlled: true,
          navStatus,
          canGoBack: index > 0,
          canGoForward: index < count - 1,
        };
        if (NodeUtil.isDeepStrictEqual(tab.lastReport, input)) return;
        tab.lastReport = input;
        runFork(manager.reportStatus(input).pipe(Effect.ignore));
      });
  };

  const reportLoaded = async (tab: ServerTab) => {
    const url = tab.page.url();
    // Chromium's error page loads after `requestfailed` and must not clear LoadFailed.
    if (url === "about:blank" || url.startsWith("chrome-error://")) return;
    // A navigation that starts and fails during the title read leaves the URL unchanged.
    const generation = tab.navigationGeneration;
    const loadError = tab.loadError;
    const title = (await tab.page.title().catch(() => "")).slice(0, TITLE_LIMIT);
    if (
      tab.navigationGeneration !== generation ||
      tab.loadError !== loadError ||
      tab.loading ||
      tab.page.url() !== url
    )
      return;
    report(tab, {
      _tag: "Success",
      url: ServerBrowserPage.withoutDataPayload(url).slice(0, 2048),
      title,
    });
    void watchTitle(tab, title);
  };

  // A title change fires no page event, so one watch per document reports the next one.
  const watchTitle = async (tab: ServerTab, title: string) => {
    // Chromium keeps one world per name and document, so a new document gets a new context.
    const world = await tab.cdp
      .send("Page.getFrameTree")
      .then(({ frameTree }) =>
        tab.cdp.send("Page.createIsolatedWorld", {
          frameId: frameTree.frame.id,
          worldName: TITLE_WORLD,
        }),
      )
      .catch(() => null);
    if (!world) return;
    const watch = { contextId: world.executionContextId, title };
    if (tab.titleWatch?.contextId === watch.contextId && tab.titleWatch.title === title) return;
    tab.titleWatch = watch;
    const changed = await tab.cdp
      .send("Runtime.evaluate", {
        contextId: watch.contextId,
        expression: titleChange(title),
        awaitPromise: true,
      })
      .then(
        ({ exceptionDetails }) => exceptionDetails === undefined,
        () => false,
      );
    if (tab.titleWatch !== watch) return;
    tab.titleWatch = null;
    // A dropped tab's page can still change its title while it unloads.
    if (changed && !tab.closing && !tab.loadError) await reportLoaded(tab);
  };

  const reportLiveTabs = () => {
    const connectionId = hostConnectionId;
    if (connectionId === null) return;
    runFork(
      environment.getEnvironmentId.pipe(
        Effect.flatMap((environmentId) =>
          broker.focusHost({
            clientId: SERVER_HOST_CLIENT_ID,
            environmentId,
            connectionId,
            focused: true,
            liveTabs: [...tabs.values()].map((tab) => ({
              threadId: tab.threadId,
              tabId: tab.tabId,
              visible: false,
            })),
          }),
        ),
      ),
    );
  };

  const layoutSize = async (tab: ServerTab) => {
    const size = tab.page.viewportSize();
    if (!size) return size;
    return {
      width: Math.max(1, Math.round(size.width / tab.zoomFactor)),
      height: Math.max(1, Math.round(size.height / tab.zoomFactor)),
    };
  };

  const applyZoom = async (tab: ServerTab) => {
    const size = tab.page.viewportSize();
    if (!size) return;
    if (tab.zoomFactor === 1) {
      await tab.page.setViewportSize(size);
      return;
    }
    const layout = (await layoutSize(tab))!;
    await tab.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: layout.width,
      height: layout.height,
      deviceScaleFactor: RENDER_SCALE * tab.zoomFactor,
      mobile: false,
    });
  };

  const applySetting = async (tab: ServerTab, setting: PreviewViewportSetting) => {
    tab.setting = setting;

    await tab.page.setViewportSize(fixedViewportSize(setting) ?? UNATTACHED_FILL_VIEWPORT);
    await applyZoom(tab);
  };

  const applyRendering = async (tab: ServerTab, snapshot: PreviewSessionSnapshot) => {
    const colorScheme = snapshot.colorScheme ?? "system";
    if (colorScheme !== tab.colorScheme) {
      tab.colorScheme = colorScheme;
      await tab.page.emulateMedia({ colorScheme: colorScheme === "system" ? null : colorScheme });
    }
    const zoomFactor = snapshot.zoomFactor ?? 1;
    if (zoomFactor !== tab.zoomFactor) {
      tab.zoomFactor = zoomFactor;
      await applyZoom(tab);
    }
  };

  yield* manager.registerBeforeClose((snapshots) =>
    Effect.promise(async () => {
      await Promise.all(
        snapshots.map((snapshot) => {
          const key = tabKey(snapshot.threadId, snapshot.tabId);
          const tab = tabs.get(key);
          if (!tab) {
            const opening = pendingTabs.get(key);
            if (!opening) return;
            closedPendingTabs.add(key);
            if (!opening.promise) return;
            const settled = Promise.withResolvers<void>();
            const timeout = setTimeout(settled.resolve, PAGE_CLOSE_GRACE_MS);
            void opening.promise.finally(settled.resolve).catch(constVoid);
            return settled.promise.finally(() => clearTimeout(timeout));
          }
          void tab.control.close().catch(constVoid);
        }),
      );
    }),
  );

  const dropTab = (tab: ServerTab, closeSession: boolean) => {
    const key = tabKey(tab.threadId, tab.tabId);
    if (tabs.get(key) !== tab) return;
    tabs.delete(key);
    tab.closing = true;
    clearAbortedNavigation(tab);
    void tab.control.close().catch(constVoid);
    const page = tab.page;
    // `runBeforeUnload` returns before the page closes, so closing an isolated context
    // must wait for it. A pending dialog would block `beforeunload` from running at all.
    const closed = page.isClosed()
      ? Promise.resolve()
      : new Promise<void>((resolve) => page.once("close", () => resolve()));
    // A renderer that never finishes unloading would outlive its tab, so force it closed.
    const forceClose = setTimeout(() => void page.close().catch(constVoid), PAGE_CLOSE_GRACE_MS);
    unloadingPages.add(page);
    void closed.then(() => {
      clearTimeout(forceClose);
      unloadingPages.delete(page);
      return closeUnusedContext(page.context());
    });
    void page
      // A crashed page never answers `beforeunload`, so that close would not finish.
      .close({ runBeforeUnload: tab.dialog === null && tab.crash === undefined })
      .catch(() => page.close())
      .catch(constVoid);
    void NodeFSP.rm(downloadDir(tab), { recursive: true, force: true }).catch(constVoid);
    reportLiveTabs();
    if (closeSession) {
      runFork(manager.close({ threadId: tab.threadId, tabId: tab.tabId }).pipe(Effect.ignore));
    }
  };

  const createTab = async (snapshot: PreviewSessionSnapshot): Promise<ServerTab> => {
    const opened: Array<() => Promise<void>> = [];
    try {
      return await setUpTab(snapshot, opened);
    } catch (cause) {
      // An unpublished tab is in no list, so nothing else would ever close it.
      for (const close of opened.reverse()) await close().catch(constVoid);
      throw cause;
    }
  };

  const setUpTab = async (
    snapshot: PreviewSessionSnapshot,
    opened: Array<() => Promise<void>>,
  ): Promise<ServerTab> => {
    const adopted = adoptedPages.get(tabKey(snapshot.threadId, snapshot.tabId));
    adoptedPages.delete(tabKey(snapshot.threadId, snapshot.tabId));
    await runPromise(
      manager
        .markHeadless({ threadId: ThreadId.make(snapshot.threadId), tabId: snapshot.tabId })
        .pipe(Effect.ignore),
    );
    const isolatedContext =
      adopted === undefined &&
      ((snapshot.automationOwner !== undefined && snapshot.profileId === undefined) ||
        snapshot.profileId === INCOGNITO_BROWSER_PROFILE_ID);
    const context =
      adopted?.page.context() ??
      (await contexts.contextFor(
        snapshot.profileId ?? "default",
        isolatedContext ? tabKey(snapshot.threadId, snapshot.tabId) : undefined,
      ));
    if (isolatedContext) {
      isolatedContexts.add(context);
      opened.push(() => context.close());
    }
    if (adopted?.page.isClosed()) throw new Error("The popup closed before it opened.");
    await prepareContext(context);
    const page = adopted?.page ?? (await context.newPage());
    opened.push(() => page.close());
    const cdp = await context.newCDPSession(page);
    await installPdfDocumentNavigation(cdp);
    // A popup's first request precedes this override, so its Sec-CH-UA brands still name HeadlessChrome.
    await presentAsChrome(cdp, host);
    page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    const control = new SessionControl(
      snapshot.automationOwner ?? null,
      () => ServerBrowserPage.invalidateRefs(page),
      (run, agent) => whilePainting(tab, run, agent),
    );
    let pendingFileChooserOffer = Promise.resolve();
    const tab: ServerTab = {
      threadId: ThreadId.make(snapshot.threadId),
      tabId: snapshot.tabId,
      page,
      cdp,
      createdAt: Date.now(),
      usedAt: Date.now(),
      activeRequests: 0,
      painting: "active",
      neededAt: Date.now(),
      working: 0,
      caughtUp: Promise.resolve(),
      lastSnapshot: null,
      snippetRevisions: new WeakMap(),
      popup: null,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      control,
      isolatedContext,
      profileId: snapshot.profileId,
      openerTabId: adopted?.openerTabId,
      downloads: [],
      fileChooser: null,
      dialog: null,
      setting: snapshot.viewport ?? FILL_PREVIEW_VIEWPORT,
      colorScheme: "system",
      zoomFactor: 1,
      loading: false,
      loadError: undefined,
      // The page a crash left behind is blank; the session still names what crashed.
      crash:
        !adopted && snapshot.navStatus._tag === "LoadFailed"
          ? {
              url: snapshot.navStatus.url,
              code: snapshot.navStatus.code,
              description: snapshot.navStatus.description,
            }
          : undefined,
      closing: false,
      initialNavigation: null,
      navigationGeneration: 0,
      titleWatch: null,
      lastReport: null,
      abortedNavigation: null,
      captureLock: Promise.resolve(),
    };
    await page.setViewportSize(fixedViewportSize(tab.setting) ?? UNATTACHED_FILL_VIEWPORT);
    await applyRendering(tab, snapshot);
    // Playwright's `request.frame()` throws for a request issued before its frame exists, and a
    // throw from a page listener is uncaught, so such a request is not a main-frame navigation.
    const isMainFrameNavigation = (request: {
      isNavigationRequest(): boolean;
      frame(): unknown;
    }) => {
      try {
        return request.isNavigationRequest() && request.frame() === page.mainFrame();
      } catch {
        return false;
      }
    };
    // Chromium aborts an app link's request and keeps the page, so it is no navigation.
    const isMainNavigation = (request: {
      isNavigationRequest(): boolean;
      url(): string;
      frame(): unknown;
    }) => appLinkUrl(request.url()) === null && isMainFrameNavigation(request);
    const navigationGenerations = new WeakMap<object, number>();
    page.on("request", (request) => {
      if (appLinkUrl(request.url()) !== null && isMainFrameNavigation(request)) {
        // A redirect into an app link ends the navigation that led there.
        const redirectedFrom = request.redirectedFrom();
        const generation = redirectedFrom && navigationGenerations.get(redirectedFrom);
        if (generation) settleAbortedNavigation(tab, generation, request.url(), undefined);
        return;
      }
      if (!isMainNavigation(request)) return;
      navigationGenerations.set(request, ++tab.navigationGeneration);
      clearAbortedNavigation(tab);
      tab.loading = true;
      tab.loadError = undefined;
      tab.crash = undefined;
      report(tab, {
        _tag: "Loading",
        url: ServerBrowserPage.withoutDataPayload(request.url()).slice(0, 2048),
        title: "",
      });
    });
    page.on("load", () => {
      tab.loading = false;
      void reportLoaded(tab);
    });
    page.on("framenavigated", (frame) => {
      const open = tab.fileChooser;
      if (open) {
        void isFileChooserCurrent(open.chooser).then((current) => {
          if (!current && tab.fileChooser?.chooser === open.chooser) tab.fileChooser = null;
        });
      }
      // Same-document navigations (SPA routes) fire no load event.
      if (frame === page.mainFrame() && !tab.loading) void reportLoaded(tab);
    });
    page.on("requestfailed", (request) => {
      const errorText = request.failure()?.errorText ?? "";
      pushBounded(
        tab.networkEntries,
        {
          url: ServerBrowserPage.withoutDataPayload(request.url()),
          method: request.method(),
          resourceType: request.resourceType?.(),
          status: null,
          failed: true,
          errorText,
          timestamp: new Date().toISOString(),
        },
        ServerBrowserPage.DIAGNOSTIC_BUFFER_LIMIT,
        networkDiagnostic,
      );
      if (!isMainNavigation(request)) return;
      // Newer navigations own status; untracked initial popup requests yield to any tracked navigation.
      const generation = navigationGenerations.get(request) ?? 0;
      if (generation !== tab.navigationGeneration) return;
      // An aborted navigation is usually a download; its `download` event settles the status.
      if (errorText.includes("ERR_ABORTED")) {
        const url = request.url();
        const navigationGeneration = tab.navigationGeneration;
        clearAbortedNavigation(tab);
        tab.abortedNavigation = {
          url,
          generation: navigationGeneration,
          timer: setTimeout(() => {
            if (tab.abortedNavigation?.generation !== navigationGeneration) return;
            tab.abortedNavigation = null;
            if (!tab.closing) settleAbortedNavigation(tab, navigationGeneration, url, undefined);
          }, ABORTED_NAVIGATION_DOWNLOAD_WAIT_MS),
        };
        return;
      }
      tab.loading = false;
      const { code, description } = ServerBrowserPage.parseNetError(errorText);
      const url = ServerBrowserPage.withoutDataPayload(request.url()).slice(0, 2048);
      tab.loadError = { url, code, description };
      report(tab, { _tag: "LoadFailed", url, title: "", code, description });
    });
    page.on("response", (response) => {
      const entry = {
        url: ServerBrowserPage.withoutDataPayload(response.url()),
        method: response.request().method(),
        resourceType: response.request().resourceType?.(),
        status: response.status(),
        failed: false,
        timestamp: new Date().toISOString(),
        responseSnippet: undefined as string | undefined,
      };
      pushBounded(
        tab.networkEntries,
        entry,
        ServerBrowserPage.DIAGNOSTIC_BUFFER_LIMIT,
        networkDiagnostic,
      );
      if (entry.status >= 400) {
        void responseSnippet(response)
          .then((snippet) => {
            if (snippet === undefined || snippet === "") return;
            entry.responseSnippet = snippet;
            tab.snippetRevisions.set(entry, (tab.snippetRevisions.get(entry) ?? 0) + 1);
          })
          .catch(constVoid);
      }
    });
    page.on("console", (message) => {
      const location = message.location();
      pushBounded(
        tab.consoleEntries,
        {
          level: message.type(),
          text: ServerBrowserPage.consoleText(message).slice(0, 2_000),
          timestamp: new Date().toISOString(),
          ...(location.url
            ? {
                source: `${ServerBrowserPage.withoutDataPayload(location.url)}:${location.lineNumber + 1}:${location.columnNumber + 1}`,
              }
            : {}),
        },
        ServerBrowserPage.DIAGNOSTIC_BUFFER_LIMIT,
        consoleDiagnostic,
      );
    });
    page.on("pageerror", (error) => {
      pushBounded(
        tab.consoleEntries,
        {
          level: "error",
          text: ServerBrowserPage.withoutDiagnosticDataPayload(error.message).slice(0, 2_000),
          ...(error.stack
            ? { stack: ServerBrowserPage.withoutDiagnosticDataPayload(error.stack).slice(0, 2_000) }
            : {}),
          timestamp: new Date().toISOString(),
        },
        ServerBrowserPage.DIAGNOSTIC_BUFFER_LIMIT,
        consoleDiagnostic,
      );
    });
    page.on("dialog", (dialog) => {
      // Closing is already decided, so an unsaved-changes guard must not keep the page open.
      if (tab.closing && dialog.type() === "beforeunload") {
        void dialog.accept().catch(constVoid);
        return;
      }
      tab.dialog = dialog;
    });
    page.on("download", (download) => void saveDownload(tab, download));
    page.on("filechooser", (chooser) => {
      pendingFileChooserOffer = pendingFileChooserOffer
        .then(() => offerFileChooser(tab, chooser))
        .catch(constVoid);
      return pendingFileChooserOffer;
    });
    // Popups become tabs and keep `window.opener`, so sign-in popups can report back.
    page.on("popup", (popup) => {
      tab.popup = adoptPopup(tab, popup);
    });
    const key = tabKey(tab.threadId, tab.tabId);
    if (closedPendingTabs.delete(key)) {
      await control.close().catch(constVoid);
      throw new ServerBrowserTabNotFoundError({ threadId: tab.threadId, tabId: tab.tabId });
    }
    page.on("close", () => dropTab(tab, true));
    page.on("crash", () => reopenCrashedTab(tab));
    tabs.set(key, tab);
    adoptingPopups.delete(page);
    reportLiveTabs();
    // An adopted popup PDF can start loading before interception attaches.
    if (
      snapshot.navStatus._tag === "Loading" &&
      (!adopted || isPdfAssetUrl(snapshot.navStatus.url))
    ) {
      tab.loading = true;
      const timeout = navigationTimeoutMs(pendingTabs.get(key)?.deadlineMs);
      const options = { waitUntil: "commit", timeout } as const;
      tab.initialNavigation = (
        adopted && page.url() === snapshot.navStatus.url
          ? page.reload(options)
          : page.goto(snapshot.navStatus.url, options)
      ).then(constVoid, (cause: unknown) => {
        throw ServerBrowserPage.toOperationError(cause, timeout);
      });

      if (tab.control.agentId !== null) tab.control.track(tab.initialNavigation);
      else void tab.initialNavigation.catch(constVoid);
    }
    return tab;
  };

  const downloadsRoot = NodePath.join(config.stateDir, "server-browser", "downloads");
  // Saved downloads are indexed in memory, and a launcher outlives its Chrome only when a run
  // ended abruptly, so earlier runs' files there have no live owner.
  yield* Effect.forEach(
    [downloadsRoot, launchersDir],
    (path) =>
      Effect.tryPromise({
        try: () => NodeFSP.rm(path, { recursive: true, force: true }),
        catch: (cause) => new ServerBrowserStartupCleanupError({ path, cause }),
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("server preview could not clear an earlier run's files", { cause }),
        ),
      ),
    { discard: true },
  );
  // Tab ids are opaque server strings; hashing keeps them out of the path.
  const downloadDir = (tab: ServerTab) =>
    NodePath.join(
      downloadsRoot,
      NodeCrypto.createHash("sha256").update(tabKey(tab.threadId, tab.tabId)).digest("hex"),
    );

  const clearAbortedNavigation = (tab: ServerTab) => {
    if (tab.abortedNavigation !== null) clearTimeout(tab.abortedNavigation.timer);
    tab.abortedNavigation = null;
  };

  const settleAbortedNavigation = (
    tab: ServerTab,
    generation: number,
    url: string,
    offered: { readonly id: string; readonly fileName: string } | undefined,
  ) => {
    if (tab.navigationGeneration !== generation) return;
    tab.loading = false;
    if (tab.page.url() !== "about:blank") {
      void reportLoaded(tab);
      return;
    }
    report(tab, {
      _tag: "LoadFailed",
      url: ServerBrowserPage.withoutDataPayload(url).slice(0, 2048),
      title: "",
      code: -3,
      description: "ERR_ABORTED",
      ...(offered === undefined ? {} : { download: offered }),
    });
  };

  const saveDownload = async (tab: ServerTab, download: Download) => {
    const id = NodeCrypto.randomUUID();
    // Clients infer the viewer from the path. Keep only a short extension from the page.
    const suggested = download.suggestedFilename();
    const extension = NodePath.extname(suggested).toLowerCase();
    const path = NodePath.join(
      downloadDir(tab),
      /^\.[a-z0-9]{1,10}$/.test(extension) ? `${id}${extension}` : id,
    );
    const navigation =
      download.url() === tab.abortedNavigation?.url ? tab.abortedNavigation.generation : null;
    if (navigation !== null) clearAbortedNavigation(tab);
    let offered: { readonly id: string; readonly fileName: string } | undefined;
    try {
      if (await download.failure()) return;
      const artifact = await download.path();
      if (tab.closing || (await NodeFSP.stat(artifact)).size > DOWNLOAD_MAX_BYTES) return;
      await NodeFSP.mkdir(downloadDir(tab), { recursive: true, mode: 0o700 });
      // mkdir leaves the mode of a folder that already exists, such as one an older build made.
      await NodeFSP.chmod(downloadDir(tab), 0o700);
      await download.saveAs(path);
      // saveAs copies with the process umask; a download should stay readable by its owner only.
      await NodeFSP.chmod(path, 0o600);
      const { size } = await NodeFSP.stat(path);
      if (tab.closing || size > DOWNLOAD_MAX_BYTES) {
        await NodeFSP.rm(path, { force: true });
        return;
      }
      const saved: ServerDownload = {
        fileName: suggested.slice(0, 255) || "download",
        path,
        sizeBytes: size,
        url: ServerBrowserPage.withoutDataPayload(download.url()).slice(0, 2048),
        completedAt: new Date().toISOString(),
      };
      tab.downloads.push(saved);
      for (const evicted of tab.downloads.splice(0, tab.downloads.length - DOWNLOAD_LIMIT)) {
        await NodeFSP.rm(evicted.path, { force: true }).catch(constVoid);
      }
      offered = { id, fileName: saved.fileName };
    } catch (cause) {
      await NodeFSP.rm(path, { force: true }).catch(constVoid);
      runFork(Effect.logWarning("server preview download failed", { cause }));
    } finally {
      if (navigation !== null && !tab.closing) {
        settleAbortedNavigation(tab, navigation, download.url(), offered);
      }
      // saveAs copies the artifact; cached profile contexts otherwise retain the original.
      await download.delete().catch(constVoid);
    }
  };

  // Not isConnected: upload helpers often click an input never added to the page. The handle's
  // context is destroyed with its document, so a replaced document rejects.
  const isFileChooserCurrent = (chooser: FileChooser) =>
    chooser
      .element()
      .evaluate(
        (element) =>
          element.ownerDocument === (globalThis as unknown as { document: unknown }).document,
      )
      .catch(() => false);

  const offerFileChooser = async (tab: ServerTab, chooser: FileChooser) => {
    const accept =
      (await chooser
        .element()
        .getAttribute("accept")
        .catch(() => null)) ?? "";
    if (!(await isFileChooserCurrent(chooser))) return;
    tab.fileChooser = {
      chooser,
      accept: accept.slice(0, 1024),
    };
  };

  const uploadFiles = async (
    tab: ServerTab,
    { paths, ...target }: PreviewAutomationUploadInput,
    deadlineMs: number,
  ) => {
    const relative = paths.find((path) => !NodePath.isAbsolute(path));
    if (relative !== undefined)
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: `Upload paths must be absolute: ${relative}`,
      });
    const open = tab.fileChooser;
    const generation = tab.control.generation;
    const files = await runPromise(readPreviewUploads(tab.threadId, paths));
    if (generation !== tab.control.generation) throw new BrowserControlInterrupted();
    if (performance.now() >= deadlineMs)
      throw new DOMException("Upload expired while reading files.", "TimeoutError");
    const timeout = remainingMs(deadlineMs);
    if (await ServerBrowserPage.setInputFiles(tab.page, { ...target, timeoutMs: timeout }, files))
      return undefined;
    if (!open || tab.fileChooser !== open)
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message:
          "The file picker is missing or changed. Click the upload control again, or pass the file input's locator.",
      });
    if (files.length > 1 && !open.chooser.isMultiple())
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: "This file picker accepts one file.",
      });
    if (files.length > 0) await open.chooser.setFiles(files, { timeout });
    if (tab.fileChooser === open) tab.fileChooser = null;
    return undefined;
  };

  const preparedContexts = new WeakSet<BrowserContext>();
  const prepareContext = async (context: BrowserContext) => {
    if (preparedContexts.has(context)) return;
    preparedContexts.add(context);
    await context.grantPermissions(["clipboard-write"]);
  };

  const adoptPopup = async (opener: ServerTab, popup: Page) => {
    if (opener.closing) {
      await popup.close().catch(constVoid);
      return;
    }
    const url = popup.url();
    adoptingPopups.add(popup);
    let adoptedKey: string | undefined;

    return runPromise(
      openTab({
        threadId: opener.threadId,
        ...(/^https?:/i.test(url) ? { url } : {}),
        runtime: "server",
        ...(opener.profileId === undefined ? {} : { profileId: opener.profileId }),
        colorScheme: opener.colorScheme,
        ...(opener.control.agentId === null
          ? {}
          : { automationOwner: opener.control.agentId, reveal: false }),
        beforePublish: (snapshot) => {
          adoptedKey = tabKey(snapshot.threadId, snapshot.tabId);
          adoptedPages.set(adoptedKey, { page: popup, openerTabId: opener.tabId });
        },
      }),
    ).then(
      (tab) => tab.tabId,
      async () => {
        await popup.close().catch(constVoid);
        adoptingPopups.delete(popup);
        if (adoptedKey !== undefined) adoptedPages.delete(adoptedKey);
        await closeUnusedContext(popup.context());
        return undefined;
      },
    );
  };

  const ensureTab = (snapshot: PreviewSessionSnapshot): Promise<ServerTab> => {
    const key = tabKey(snapshot.threadId, snapshot.tabId);
    const pending = pendingTabs.get(key);
    if (pending?.promise) return pending.promise;
    const existing = tabs.get(key);
    if (existing) return Promise.resolve(existing);
    const opening = createTab(snapshot)
      .catch((cause: unknown) => {
        runFork(
          Effect.logWarning(
            isHostSetupError(cause) ? cause.message : "server preview tab failed to start",
            { cause },
          ),
        );
        throw cause;
      })
      .finally(() => {
        pendingTabs.delete(key);
        closedPendingTabs.delete(key);
      });
    pendingTabs.set(key, {
      agentId: snapshot.automationOwner ?? null,
      deadlineMs: pending?.deadlineMs,
      promise: opening,
    });
    return opening;
  };

  const findTab = Effect.fn("ServerBrowser.findTab")(function* (threadId: string, tabId: string) {
    const existing = tabs.get(tabKey(threadId, tabId));
    if (existing) return existing;
    const { sessions } = yield* manager.list({ threadId: ThreadId.make(threadId) });
    const snapshot = sessions.find(
      (session) => session.tabId === tabId && session.runtime === "server",
    );
    if (!snapshot) return yield* new ServerBrowserTabNotFoundError({ threadId, tabId });
    return yield* Effect.tryPromise({
      try: () => ensureTab(snapshot),
      catch: (cause) => (isTabNotFound(cause) ? cause : new ServerBrowserLaunchError({ cause })),
    });
  });

  const openingReservations = () =>
    [...pendingTabs.entries()].filter(([key]) => !tabs.has(key)).map(([, pending]) => pending);
  const serverAtTabLimit = () => tabs.size + openingReservations().length >= SERVER_TAB_LIMIT;
  const agentAtTabLimit = (agentSessionId: string) =>
    [...tabs.values()].filter((tab) => tab.control.agentId === agentSessionId).length +
      openingReservations().filter((pending) => pending.agentId === agentSessionId).length >=
    AGENT_TAB_LIMIT;
  const atTabLimit = (agentSessionId: string) =>
    serverAtTabLimit() || agentAtTabLimit(agentSessionId);

  const assertTabCapacity = (agentSessionId: string) => {
    if (atTabLimit(agentSessionId))
      throw new BrowserControlInterrupted({
        message: `Too many server browser tabs are open (${AGENT_TAB_LIMIT} per agent session, ${SERVER_TAB_LIMIT} per server). Close one with hobotnica_preview_close or reuse one from preview_status tabs.`,
        reason: "tabLimit",
      });
  };

  const reclaimingTabs = new Set<ServerTab>();
  const idleAgentTabs = () => {
    const cutoff = Date.now() - AGENT_TAB_IDLE_MS;
    return [...tabs.values()].filter(
      (tab) =>
        tab.control.agentId !== null &&
        tab.activeRequests === 0 &&
        tab.working === 0 &&
        !reclaimingTabs.has(tab) &&
        tab.usedAt < cutoff,
    );
  };

  // Reclaim the longest idle tab only when an agent needs a slot and has room for it.
  const freeIdleAgentSlot = async (agentSessionId: string) => {
    if (!serverAtTabLimit() || agentAtTabLimit(agentSessionId)) return;
    const longestIdle = idleAgentTabs().sort((left, right) => left.usedAt - right.usedAt)[0];
    if (longestIdle) {
      reclaimingTabs.add(longestIdle);
      try {
        await runPromise(
          manager.close({ threadId: longestIdle.threadId, tabId: longestIdle.tabId }),
        );
        dropTab(longestIdle, false);
      } finally {
        reclaimingTabs.delete(longestIdle);
      }
    }
  };

  // A Playwright launch must settle before its capacity can be released.
  const openTab = Effect.fn("ServerBrowser.openTab")(function* (
    input: Parameters<typeof manager.open>[0],
    options: { readonly reclaimIdleSlot?: boolean; readonly deadlineMs?: number } = {},
  ) {
    let key: string = NodeCrypto.randomUUID();
    const reservation = {
      agentId: input.automationOwner ?? null,
      deadlineMs: options.deadlineMs,
    };
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          if (input.automationOwner !== undefined) {
            while (
              options.reclaimIdleSlot &&
              serverAtTabLimit() &&
              !agentAtTabLimit(input.automationOwner) &&
              idleAgentTabs().length > 0
            ) {
              await freeIdleAgentSlot(input.automationOwner);
            }
            assertTabCapacity(input.automationOwner);
          }
          pendingTabs.set(key, reservation);
        },
        catch: ServerBrowserPage.toOperationError,
      }),
      () =>
        manager
          .open({
            ...input,
            beforePublish: (snapshot) => {
              pendingTabs.delete(key);
              key = tabKey(snapshot.threadId, snapshot.tabId);
              pendingTabs.set(key, reservation);
              input.beforePublish?.(snapshot);
            },
          })
          .pipe(
            Effect.flatMap((snapshot) =>
              Effect.tryPromise({
                try: () => ensureTab(snapshot),
                catch: ServerBrowserPage.toOperationError,
              }).pipe(
                Effect.onError(() =>
                  manager
                    .close({ threadId: ThreadId.make(snapshot.threadId), tabId: snapshot.tabId })
                    .pipe(Effect.ignore),
                ),
              ),
            ),
          ),
      () =>
        Effect.sync(() => {
          pendingTabs.delete(key);
        }),
    );
  }, Effect.uninterruptible);

  const closeIdleAgentTabs = () => {
    for (const tab of idleAgentTabs()) dropTab(tab, true);
  };

  const stopUnwatchedTabs = () => {
    if (host.platform !== "linux") return;
    const cutoff = Date.now() - UNWATCHED_PAINT_MS;
    for (const tab of tabs.values()) {
      if (tab.working > 0 || tab.neededAt > cutoff || tab.painting !== "active") continue;
      tab.painting = "checking";
      void pagePainting(tab.page)
        .catch(constVoid)
        .then((setPainting) => {
          // An action can start and finish during the CDP window lookup.
          if (tab.closing) return;
          if (!setPainting || tab.working > 0 || tab.neededAt > cutoff) {
            tab.painting = "active";
            return;
          }
          void setPainting(false).catch(constVoid);
          tab.painting = { resume: () => setPainting(true) };
        });
    }
  };

  const whilePainting = async <A>(
    tab: ServerTab,
    run: () => Promise<A>,
    agent: boolean,
  ): Promise<A> => {
    tab.working++;
    tab.neededAt = Date.now();
    if (agent) tab.usedAt = tab.neededAt;
    try {
      const paused = tab.painting;
      if (typeof paused === "object") {
        // Observers can enter during an action. Share restoration and start catch-up once.
        paused.restoring ??= paused
          .resume()
          .then(() => {
            tab.painting = "active";
            if (!tab.dialog) tab.caughtUp = ServerBrowserPage.catchUp(tab.page, tab.cdp);
          })
          .finally(() => {
            delete paused.restoring;
          });
        await paused.restoring;
      }
      if (agent && !tab.dialog) await tab.caughtUp;
      return await run();
    } finally {
      tab.working--;
      tab.neededAt = Date.now();
    }
  };

  const latestThreadTab = (threadId: string, agentSessionId?: string) => {
    const threadTabs = [...tabs.values()].filter((tab) => tab.threadId === threadId);
    return (
      threadTabs
        .filter((tab) => tab.control.agentId === agentSessionId)
        .sort((left, right) => right.createdAt - left.createdAt)[0] ??
      threadTabs.sort((left, right) => right.usedAt - left.usedAt)[0]
    );
  };

  const profileStatus = () => ({
    profiles: BUILT_IN_BROWSER_PROFILES.map((profile) => ({
      id: profile.id,
      name: profile.name,
      ...(profile.kind === "incognito" ? { incognito: true } : {}),
    })),
  });

  const resolveOpenProfile = (requested: string | undefined): string | undefined => {
    if (requested === undefined) return undefined;
    const profiles = BUILT_IN_BROWSER_PROFILES;
    const wanted = requested.toLowerCase();
    const match =
      findBrowserProfile(profiles, requested) ??
      profiles.find((profile) => profile.name.toLowerCase() === wanted);
    if (match) return match.id;
    throw new ServerBrowserPage.ServerBrowserOperationError({
      tag: "PreviewAutomationUnknownProfileError",
      message: `No browser profile is named "${requested}". Use one of: ${profiles
        .map((profile) => `${profile.name} (id ${profile.id})`)
        .join(", ")}.`,
    });
  };

  const loadErrorOf = (tab: ServerTab): PreviewAutomationLoadError | undefined => {
    if (tab.crash) return tab.crash;
    if (!tab.page.url().startsWith("chrome-error://")) return undefined;
    return tab.loadError;
  };

  const assertNavigationSucceeded = (tab: ServerTab) => {
    const failure = loadErrorOf(tab);
    if (failure) {
      const diagnosticUrl = URL.parse(failure.url);
      if (diagnosticUrl) {
        diagnosticUrl.username = "";
        diagnosticUrl.password = "";
        diagnosticUrl.search = "";
        diagnosticUrl.hash = "";
      }
      const url = diagnosticUrl
        ? ServerBrowserPage.withoutDataPayload(diagnosticUrl.href)
        : "the requested page";
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        // The code leads: the broker cuts error text at 500 characters, and URLs run long.
        message: `${failure.description}: navigation to ${url} failed.`,
        detail: { ...failure, url },
      });
    }
  };

  const withinStatusDeadline = <A>(read: Promise<A>, late: () => A): Promise<A> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<A>((resolve) => {
      timer = setTimeout(() => resolve(late()), STATUS_READ_MS);
    });
    return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
  };

  const statusUrlOf = (tab: ServerTab, loadError = loadErrorOf(tab)): string | null => {
    const url = ServerBrowserPage.withoutDataPayload(tab.page.url());
    return loadError?.url ?? (url === "about:blank" ? null : url);
  };

  const statusTab = (candidate: ServerTab, agentSessionId?: string) => ({
    tabId: candidate.tabId,
    url: statusUrlOf(candidate),
    ...(candidate.openerTabId === undefined ? {} : { openerTabId: candidate.openerTabId }),
    runtime: "server" as const,
    owner: candidate.control.agentId === null ? ("unclaimed" as const) : ("agent" as const),
    ownedByCaller: candidate.control.agentId === agentSessionId,
    visible: false,
    ...(candidate.profileId === undefined ? {} : { profileId: candidate.profileId }),
  });

  const statusWithTitle = async (
    tab: ServerTab | undefined,
    agentSessionId?: string,
  ): Promise<PreviewAutomationStatus> => {
    if (!tab) {
      return {
        available: true,
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
        ...profileStatus(),
      };
    }
    const loadError = loadErrorOf(tab);
    const statusUrl = statusUrlOf(tab, loadError);
    const viewport = tab.page.viewportSize();
    const title =
      statusUrl === null || tab.dialog
        ? null
        : await withinStatusDeadline(
            tab.page.title().catch(() => ""),
            () => "",
          ).then((title) => title || null);
    return {
      available: true,
      visible: false,
      tabId: tab.tabId,
      url: statusUrl,
      title,
      loading: tab.loading,
      ...(loadError ? { loadError } : {}),
      control: {
        owner: tab.control.agentId === null ? "unclaimed" : "agent",
        ownedByCaller: tab.control.agentId === agentSessionId,
        generation: tab.control.generation,
      },
      dialog: dialogStatus(tab),
      fileChooser: tab.fileChooser
        ? { multiple: tab.fileChooser.chooser.isMultiple(), accept: tab.fileChooser.accept }
        : null,
      viewportSetting: tab.setting,
      ...(viewport ? { viewport } : {}),
      tabs: [...tabs.values()]
        .filter((candidate) => candidate.threadId === tab.threadId)
        .map((candidate) => statusTab(candidate, agentSessionId)),
      ...profileStatus(),
      downloads: tab.downloads.map(({ fileName, path, sizeBytes, url, completedAt }) => ({
        fileName,
        path,
        sizeBytes,
        url,
        completedAt,
      })),
    };
  };

  const resolveNavigationUrl = (input: Pick<PreviewAutomationNavigateInput, "url" | "target">) => {
    if (input.url !== undefined) return normalizePreviewUrl(input.url);
    const target = input.target!;
    if (target.kind === "url") return normalizePreviewUrl(target.url);

    const path = target.path ?? "";
    return `${target.protocol ?? "http"}://localhost:${target.port}${path.startsWith("/") || path === "" ? path : `/${path}`}`;
  };

  /** A pending dialog also leaves the probe unanswered, but its script is waiting, not stuck. */
  const leaveBusyPage = (tab: ServerTab, cdp: CDPSession, budgetMs?: number) =>
    tab.dialog
      ? Promise.resolve()
      : ServerBrowserPage.stopUnresponsiveScript(tab.page, cdp, budgetMs);

  const navigate = async (
    tab: ServerTab,
    url: string,
    readiness: "load" | "domContentLoaded" | "none",
    timeout: number,
  ) => {
    const startedAt = performance.now();
    const remaining = () => Math.max(1, timeout - (performance.now() - startedAt));
    await leaveBusyPage(tab, tab.cdp, timeout / 2);
    if (tab.dialog) throw ServerBrowserPage.dialogPending();
    if (performance.now() - startedAt >= timeout)
      throw new DOMException("This navigation expired before it could start.", "TimeoutError");
    const navigation = () => tab.page.goto(url, { timeout: remaining(), waitUntil: "commit" });
    if (readiness === "none") {
      tab.control.track(navigation());
      return;
    }
    // Once the target commits, a stalled subresource only delays readiness; report the loading tab.
    const ready = () =>
      tab.page
        .waitForLoadState(readiness === "domContentLoaded" ? "domcontentloaded" : "load", {
          timeout: remaining(),
        })
        .catch((cause: unknown) => {
          if (!(cause instanceof Error && cause.name === "TimeoutError")) throw cause;
        });
    const loaded = () =>
      navigation()
        .then(ready)
        .catch((cause: unknown) => {
          const message = cause instanceof Error ? cause.message : String(cause);
          if (message.includes("Download is starting")) {
            throw new ServerBrowserPage.ServerBrowserOperationError({
              tag: "PreviewAutomationExecutionError",
              message: `${url} is a file this browser cannot show, so it was downloaded instead. preview_status lists it under downloads.`,
            });
          }
          if (/ERR_[A-Z_]+/.test(message)) {
            throw new ServerBrowserPage.ServerBrowserOperationError({
              tag: "PreviewAutomationExecutionError",
              message: `${ServerBrowserPage.parseNetError(message).description}: navigation to ${url} failed.`,
            });
          }
          throw ServerBrowserPage.toOperationError(cause, timeout);
        });
    await ServerBrowserPage.orDialog(tab.page, loaded, constVoid, tab.control);
    assertNavigationSucceeded(tab);
  };

  const withCaptureLock = <A>(
    tab: ServerTab,
    deadlineMs: number,
    operation: () => Promise<A>,
  ): Promise<A> => {
    const expiredError = () =>
      new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationTimeoutError",
        message:
          "The request's deadline passed while its snapshot waited for another capture. Take another snapshot.",
      });
    const remaining = deadlineMs - performance.now();
    if (remaining <= 0) return Promise.reject(expiredError());
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const acquired = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(expiredError());
      }, remaining);
      void tab.captureLock.then(() => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (!timedOut) resolve();
      });
    });
    const queued = tab.captureLock.then(() => {
      if (timedOut) return undefined;
      if (tab.closing) throw new Error("The preview tab closed.");
      if (performance.now() >= deadlineMs) throw expiredError();
      return operation();
    });
    tab.captureLock = queued.then(constVoid, constVoid);
    return acquired.then(() => queued as Promise<A>);
  };

  const recordAction = <A>(tab: ServerTab, action: string, run: () => Promise<A>): Promise<A> => {
    const event: {
      -readonly [K in keyof PreviewAutomationActionEvent]: PreviewAutomationActionEvent[K];
    } = {
      id: NodeCrypto.randomUUID(),
      action,
      status: "running",
      startedAt: new Date().toISOString(),
    };
    pushBounded(tab.actionTimeline, event, ACTION_TIMELINE_LIMIT);
    return run().then(
      (result) => {
        event.status = "succeeded";
        event.completedAt = new Date().toISOString();
        return result;
      },
      (cause: unknown) => {
        event.status = "failed";
        event.completedAt = new Date().toISOString();
        event.error = cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
        throw cause;
      },
    );
  };

  const requireTab = async (request: PreviewAutomationRequest) => {
    if (!request.agentSessionId)
      throw new BrowserControlInterrupted({
        message: "The agent session is missing. Reconnect the provider.",
      });
    const owned = [...tabs.values()].filter(
      (tab) => tab.threadId === request.threadId && tab.control.agentId === request.agentSessionId,
    );
    if (!request.tabIdExplicit && owned.length > 1)
      throw new BrowserControlInterrupted({
        message:
          "Multiple tabs belong to this agent session. Pass a tabId from preview_open or preview_status tabs.",
        reason: "tabRequired",
      });
    const tab =
      request.tabId === undefined
        ? latestThreadTab(request.threadId, request.agentSessionId)
        : await runPromise(
            findTab(request.threadId, request.tabId).pipe(Effect.orElseSucceed(constVoid)),
          );
    if (!tab) {
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationTabNotFoundError",
        message: "No server preview tab is open for this thread. Call preview_open first.",
      });
    }
    if (!READ_OPERATIONS.has(request.operation) && !tab.control.agentMayAct(request.agentSessionId))
      throw new BrowserControlInterrupted({
        message:
          "This tab belongs to another agent session. You can read it, but open your own tab to act.",
        reason: "agentMismatch",
      });
    return tab;
  };

  const runOperation = async (
    request: PreviewAutomationRequest,
    deadlineMs: number,
    onTarget: (tab: ServerTab) => void,
  ): Promise<unknown> => {
    const input = request.input;
    switch (request.operation) {
      case "status": {
        const tab =
          request.tabId === undefined
            ? latestThreadTab(request.threadId, request.agentSessionId)
            : tabs.get(tabKey(request.threadId, request.tabId));
        if (tab) onTarget(tab);
        const status = await statusWithTitle(tab, request.agentSessionId);
        const { sessions } = await runPromise(manager.list({ threadId: request.threadId }));
        const live = new Map(
          [...tabs.values()]
            .filter((entry) => entry.threadId === request.threadId)
            .map((entry) => [entry.tabId, statusTab(entry, request.agentSessionId)] as const),
        );
        const entries = sessions.map(
          (session) =>
            live.get(session.tabId) ?? {
              tabId: session.tabId,
              runtime: session.runtime ?? ("server" as const),
              url: "url" in session.navStatus ? session.navStatus.url : null,
              visible: false,
              ownedByCaller:
                session.automationOwner !== undefined &&
                session.automationOwner === request.agentSessionId,
              ...(session.profileId === undefined ? {} : { profileId: session.profileId }),
            },
        );
        const selected = tab
          ? undefined
          : request.tabId === undefined
            ? sessions.at(-1)
            : sessions.find((session) => session.tabId === request.tabId);
        return {
          ...status,
          ...(selected
            ? {
                available: true,
                tabId: selected.tabId,
                url: "url" in selected.navStatus ? selected.navStatus.url : null,
                title: "title" in selected.navStatus ? selected.navStatus.title : null,
                loading: selected.navStatus._tag === "Loading",
              }
            : {}),
          tabs: entries,
        };
      }
      case "open": {
        if (!request.agentSessionId)
          throw new BrowserControlInterrupted({
            message: "The agent session is missing. Reconnect the provider.",
          });
        const open = input as PreviewAutomationOpenInput;
        const url =
          open.target === undefined && open.url === undefined
            ? undefined
            : resolveNavigationUrl(open);
        const reuse = open.reuseExistingTab ?? true;
        if (
          reuse &&
          !request.tabIdExplicit &&
          [...tabs.values()].filter(
            (tab) =>
              tab.threadId === request.threadId && tab.control.agentId === request.agentSessionId,
          ).length > 1
        )
          throw new BrowserControlInterrupted({
            message: "Multiple tabs are open. Pass tabId or reuseExistingTab=false.",
            reason: "tabRequired",
          });

        const found =
          reuse && request.tabId !== undefined
            ? await runPromise(
                findTab(request.threadId, request.tabId).pipe(
                  Effect.catchTags({
                    ServerBrowserTabNotFoundError: () => Effect.void,
                  }),
                ),
              )
            : undefined;
        if (reuse && request.tabIdExplicit && !found) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationTabNotFoundError",
            message: "The requested server preview tab does not exist.",
          });
        }
        // Reusing another session's tab requires explicit tabId; reading it grants no implicit takeover.
        const existing =
          found && (request.tabIdExplicit || found.control.agentId === request.agentSessionId)
            ? found
            : undefined;
        const profileId = existing ? undefined : resolveOpenProfile(open.profileId);
        if (!existing) closeIdleAgentTabs();
        const tab =
          existing ??
          (await runPromise(
            openTab(
              {
                threadId: request.threadId,
                ...(url ? { url } : {}),
                ...(profileId === undefined ? {} : { profileId }),
                runtime: "server",
                reveal: false,
                automationOwner: request.agentSessionId,
              },
              { reclaimIdleSlot: true, deadlineMs },
            ),
          ));
        onTarget(tab);
        if (existing?.dialog) throw ServerBrowserPage.dialogPending();
        // A failed open returns no tabId; a leftover hidden tab would block later reuse.
        const closeUnreturned = async () => {
          await runPromise(manager.close({ threadId: tab.threadId, tabId: tab.tabId }));
          dropTab(tab, false);
        };
        let admitted = false;
        const opened = tab.control.agent(
          request.agentSessionId,
          async () => {
            admitted = true;
            if (existing && tab.dialog) throw ServerBrowserPage.dialogPending();
            // Time spent queued or launching counts against the caller's deadline.
            if (existing) {
              if (url) await navigate(tab, url, "load", navigationTimeoutMs(deadlineMs));
            } else {
              try {
                const initial = tab.initialNavigation;
                if (initial && !tab.dialog) {
                  await ServerBrowserPage.orDialog(tab.page, () => initial, constVoid);
                }
                if (url && !tab.dialog) {
                  await ServerBrowserPage.orDialog(
                    tab.page,
                    () =>
                      tab.page.waitForLoadState("load", {
                        timeout: navigationTimeoutMs(deadlineMs),
                      }),
                    constVoid,
                  ).catch(constVoid);
                }
                assertNavigationSucceeded(tab);
              } catch (cause) {
                // Playwright rejects downloads too; their tab must survive to save the file.
                if (cause instanceof Error && cause.message.includes("Download is starting")) {
                  throw cause;
                }
                await closeUnreturned();
                throw cause;
              }
            }
            const reveal = open.open ?? open.show;
            if (reveal !== false) {
              await runPromise(
                manager.requestReveal({
                  threadId: tab.threadId,
                  tabId: tab.tabId,
                  force: reveal === true,
                }),
              );
            }
            return statusWithTitle(tab, request.agentSessionId);
          },
          deadlineMs,
        );
        return opened.catch(async (cause: unknown) => {
          // Other refusals mean the tab is closed already.
          if (!existing && !admitted && cause instanceof DOMException) await closeUnreturned();
          throw cause;
        });
      }
    }
    const tab = await requireTab(request);
    onTarget(tab);
    // Closing must unblock an action waiting on a dialog, without queueing behind it.
    if (request.operation === "close") {
      if (tab.control.agentId === null)
        throw new BrowserControlInterrupted({
          message: "This tab has no agent owner. It closes with its thread.",
          reason: "unclaimedTab",
        });
      await runPromise(manager.close({ threadId: tab.threadId, tabId: tab.tabId }));
      dropTab(tab, false);
      return {};
    }
    // Resolve dialogs outside the queue, with ownership checked, to unblock waiting clicks.
    if (request.operation === "dialog") {
      await resolveDialog(tab, input as PreviewAutomationDialogInput);
      return statusWithTitle(tab, request.agentSessionId);
    }
    const agentSessionId = request.agentSessionId!;

    if (READ_OPERATIONS.has(request.operation) && !tab.control.agentMayAct(agentSessionId)) {
      return tab.control.observe(async () => {
        if (tab.dialog)
          throw new BrowserControlInterrupted({
            message: "A browser dialog is pending. Read preview_status.",
            reason: "dialogPending",
          });
        return executeWithFollowUp(tab, request, deadlineMs);
      }, deadlineMs);
    }
    if (tab.dialog) throw ServerBrowserPage.dialogPending();
    return tab.control.agent(
      agentSessionId,
      async () => {
        if (tab.dialog) throw ServerBrowserPage.dialogPending();
        const generation = tab.control.generation;
        try {
          const popup = tab.popup;
          const result = await executeWithFollowUp(tab, request, deadlineMs);
          const pageUrl = ServerBrowserPage.withoutDataPayload(tab.page.url());
          if (
            request.operation === "evaluate" ||
            request.operation === "navigate" ||
            request.operation === "snapshot"
          )
            return result;
          const newPopupTabId = tab.popup !== popup ? await tab.popup : undefined;
          return {
            ...(typeof result === "object" && result !== null ? result : {}),
            pageUrl,
            ...(newPopupTabId === undefined ? {} : { newPopupTabId }),
          };
        } finally {
          if (generation !== tab.control.generation) ServerBrowserPage.invalidateRefs(tab.page);
        }
      },
      deadlineMs,
    );
  };

  // An action or wait that asks for a snapshot takes it under the same control and deadline, so
  // nobody acts in between; the action stops early enough to leave the snapshot its reserve.
  const executeWithFollowUp = async (
    tab: ServerTab,
    request: PreviewAutomationRequest,
    deadlineMs: number,
  ) => {
    const { snapshot, ...input } = (request.input ?? {}) as {
      readonly snapshot?: PreviewAutomationSnapshotInput;
      readonly timeoutMs?: number;
    };
    if (snapshot === undefined || request.operation === "snapshot")
      return executeTabOperation(tab, request, deadlineMs);
    const actionDeadlineMs = deadlineMs - followUpSnapshotReserveMs(deadlineMs - performance.now());
    const actionMs = remainingMs(actionDeadlineMs);
    const result = await executeTabOperation(
      tab,
      {
        ...request,
        input:
          request.operation === "waitFor"
            ? { ...input, timeoutMs: Math.min(input.timeoutMs ?? actionMs, actionMs) }
            : input,
      },
      actionDeadlineMs,
    );
    const fields = typeof result === "object" && result !== null ? result : {};
    // The action already happened: report a failed look separately so a retry cannot repeat it.
    try {
      if (tab.dialog) throw ServerBrowserPage.dialogPending();
      const observed = await executeTabOperation(
        tab,
        { ...request, operation: "snapshot", input: snapshot },
        deadlineMs,
      );
      return { ...fields, snapshot: observed };
    } catch (cause) {
      return { ...fields, snapshotError: ServerBrowserPage.toOperationError(cause).message };
    }
  };

  const executeTabOperation = async (
    tab: ServerTab,
    request: PreviewAutomationRequest,
    deadlineMs: number,
  ) => {
    const input = request.input;
    switch (request.operation) {
      case "navigate": {
        const navigateInput = input as PreviewAutomationNavigateInput;
        await recordAction(tab, "navigate", () =>
          navigate(
            tab,
            resolveNavigationUrl(navigateInput),
            navigateInput.readiness ?? "load",
            Math.min(navigateInput.timeoutMs ?? Infinity, remainingMs(deadlineMs)),
          ),
        );
        return statusWithTitle(tab, request.agentSessionId);
      }
      case "resize": {
        const setting = resolvePreviewViewport(input as PreviewAutomationResizeInput);
        await runPromise(
          manager.resize({ threadId: tab.threadId, tabId: tab.tabId, viewport: setting }),
        );
        await applySetting(tab, setting);
        return {
          tabId: tab.tabId,
          setting,
          viewport: tab.page.viewportSize() ?? UNATTACHED_FILL_VIEWPORT,
        };
      }
      case "setColorScheme": {
        const { colorScheme } = input as PreviewAutomationSetColorSchemeInput;
        const snapshot = await runPromise(
          manager.adjust({ threadId: tab.threadId, tabId: tab.tabId, colorScheme }),
        );
        await applyRendering(tab, snapshot);
        return { tabId: tab.tabId, colorScheme };
      }
      case "snapshot": {
        const snapshotInput = input as PreviewAutomationSnapshotInput | undefined;
        return withCaptureLock(tab, deadlineMs, async () => {
          const previous = tab.lastSnapshot;
          const console = new Set(tab.consoleEntries);
          const network = new Map(
            tab.networkEntries.map((entry) => [entry, tab.snippetRevisions.get(entry) ?? 0]),
          );
          const actions = new Set(tab.actionTimeline);
          const rendering = {
            ...tab,
            deadline: Date.now() + (deadlineMs - performance.now()),
            renderScale: RENDER_SCALE,
            exactViewportSize: tab.zoomFactor === 1 && tab.page.viewportSize() !== null,
            ...snapshotInput,
            consoleEntries: [...console].filter(
              (entry) => !snapshotInput?.sinceLastSnapshot || !previous?.console.has(entry),
            ),
            networkEntries: [...network].flatMap(([entry, revision]) =>
              !snapshotInput?.sinceLastSnapshot || previous?.network.get(entry) !== revision
                ? [{ ...entry }]
                : [],
            ),
            actionTimeline: [...actions].filter(
              (entry) => !snapshotInput?.sinceLastSnapshot || !previous?.actions.has(entry),
            ),
          } as const;
          const snapshot = await (snapshotInput?.pixelsRequired === false
            ? ServerBrowserPage.snapshotMetadata(rendering)
            : ServerBrowserPage.snapshot(rendering));
          const includes = (
            section: NonNullable<PreviewAutomationSnapshotInput["sections"]>[number],
          ) => snapshotInput?.sections === undefined || snapshotInput.sections.includes(section);
          tab.lastSnapshot = {
            console: includes("consoleEntries") ? console : (previous?.console ?? new Set()),
            network: includes("networkEntries") ? network : (previous?.network ?? new Map()),
            actions: includes("actionTimeline") ? actions : (previous?.actions ?? new Set()),
          };
          const loadError = loadErrorOf(tab);
          return loadError ? { ...snapshot, url: loadError.url, loadError } : snapshot;
        });
      }
      case "click": {
        // Time spent queued behind other work on this tab counts against the broker's deadline.
        const clickInput = {
          ...(input as PreviewAutomationClickInput),
          timeoutMs: remainingMs(deadlineMs),
        };
        await recordAction(tab, "click", () =>
          ServerBrowserPage.click(tab.page, clickInput, undefined, tab.control),
        );
        return undefined;
      }
      // Like click, every timed action stops at the deadline its caller was given.
      case "hover":
        return recordAction(tab, "hover", () =>
          ServerBrowserPage.hover(tab.page, {
            ...(input as PreviewAutomationHoverInput),
            timeoutMs: remainingMs(deadlineMs),
          }),
        );
      case "select":
        return recordAction(tab, "select", () =>
          ServerBrowserPage.select(
            tab.page,
            {
              ...(input as PreviewAutomationSelectInput),
              timeoutMs: remainingMs(deadlineMs),
            },
            tab.control,
          ),
        );
      case "drag":
        return recordAction(tab, "drag", () =>
          ServerBrowserPage.drag(tab.page, {
            ...(input as PreviewAutomationDragInput),
            timeoutMs: remainingMs(deadlineMs),
          }),
        );
      case "upload":
        return recordAction(tab, "upload", () =>
          uploadFiles(tab, input as PreviewAutomationUploadInput, deadlineMs),
        );
      case "fill": {
        const fillInput = input as PreviewAutomationFillInput;
        return recordAction(tab, "fill", () =>
          ServerBrowserPage.fill(
            tab.page,
            {
              ...fillInput,
              timeoutMs: remainingMs(deadlineMs),
            },
            tab.control,
          ),
        );
      }
      case "type": {
        // As for click: typing stops at the broker's deadline instead of running on after the reply.
        const typeInput = {
          ...(input as PreviewAutomationTypeInput),
          timeoutMs: remainingMs(deadlineMs),
        };
        return recordAction(tab, "type", () =>
          ServerBrowserPage.type(tab.page, typeInput, tab.control),
        );
      }
      case "press":
        return recordAction(tab, "press", () =>
          ServerBrowserPage.press(
            tab.page,
            input as PreviewAutomationPressInput,
            remainingMs(deadlineMs),
            tab.control,
          ),
        );
      case "scroll":
        return recordAction(tab, "scroll", () =>
          ServerBrowserPage.scroll(
            tab.page,
            input as PreviewAutomationScrollInput,
            remainingMs(deadlineMs),
          ),
        );
      case "evaluate":
        return ServerBrowserPage.evaluate(
          tab.page,
          tab.cdp,
          input as PreviewAutomationEvaluateInput,
          remainingMs(deadlineMs),
          tab.control,
        );
      case "waitFor": {
        const waitInput = input as PreviewAutomationWaitForInput;
        return ServerBrowserPage.waitFor(tab.page, {
          ...waitInput,
          timeoutMs: Math.min(waitInput.timeoutMs ?? Infinity, remainingMs(deadlineMs)),
        });
      }
    }
  };

  const runAndMarkUsed = async (request: PreviewAutomationRequest) => {
    let target: ServerTab | undefined;
    try {
      return await runOperation(request, performance.now() + request.timeoutMs, (tab) => {
        target = tab;
        tab.activeRequests++;
        tab.usedAt = Date.now();
      });
    } finally {
      if (target) {
        target.activeRequests--;
        target.usedAt = Date.now();
      }
    }
  };

  const handleRequest = (connectionId: string, request: PreviewAutomationRequest) =>
    Effect.tryPromise({
      try: () => runAndMarkUsed(request),
      catch: ServerBrowserPage.toOperationError,
    }).pipe(
      Effect.match({
        onSuccess: (result) => ({ ok: true as const, result }),
        onFailure: (error) => ({
          ok: false as const,
          error: {
            _tag: error.tag,
            message: error.message,
            ...(error.detail === undefined ? {} : { detail: error.detail }),
          },
        }),
      }),
      Effect.flatMap((outcome) =>
        broker.respond({
          clientId: SERVER_HOST_CLIENT_ID,
          connectionId,
          requestId: request.requestId,
          ...outcome,
        }),
      ),
      Effect.ignore,
    );

  const applyManagerEvent = async (event: PreviewEvent) => {
    if (event.type === "opened" && event.snapshot.runtime === "server") {
      const key = tabKey(event.snapshot.threadId, event.snapshot.tabId);
      if (event.snapshot.automationOwner === undefined || pendingTabs.has(key) || tabs.has(key))
        await ensureTab(event.snapshot).catch(constVoid);
      return;
    }
    const key = tabKey(event.threadId, event.tabId);
    const tab = tabs.get(key);
    if (event.type === "closed" && !tab && pendingTabs.has(key)) closedPendingTabs.add(key);
    if (!tab) return;
    if (event.type === "closed") {
      dropTab(tab, false);
      return;
    }
    if (event.type === "resized") {
      await tab.control
        .system(async () => {
          if (
            !viewportSettingsEqual(event.snapshot.viewport ?? FILL_PREVIEW_VIEWPORT, tab.setting)
          ) {
            await applySetting(tab, event.snapshot.viewport ?? FILL_PREVIEW_VIEWPORT);
          }
          await applyRendering(tab, event.snapshot);
          const request = event.request;
          if (request?.clear === "cookies") await tab.cdp.send("Network.clearBrowserCookies");
          if (request?.clear === "cache") await tab.cdp.send("Network.clearBrowserCache");
          if (request?.hardReload) {
            await leaveBusyPage(tab, tab.cdp);
            await tab.cdp.send("Page.reload", { ignoreCache: true });
          }
        })
        .catch((cause: unknown) =>
          runFork(Effect.logWarning("server preview could not apply a tab setting", { cause })),
        );
    }
  };

  // Events apply in order per tab, so a wedged tab delays only its own. A close skips the wait:
  // dropping the tab is what ends the work that wedged it.
  const mirroring = new Map<string, Promise<void>>();
  const mirrorManagerEvent = (event: PreviewEvent) =>
    Effect.sync(() => {
      const key = tabKey(event.threadId, event.tabId);
      const previous = event.type === "closed" ? undefined : mirroring.get(key);
      const applied = (
        previous ? previous.then(() => applyManagerEvent(event)) : applyManagerEvent(event)
      )
        .catch((cause: unknown) =>
          runFork(Effect.logWarning("server preview could not follow a tab event", { cause })),
        )
        .then(() => {
          if (mirroring.get(key) === applied) mirroring.delete(key);
        });
      if (event.type !== "closed") mirroring.set(key, applied);
    });

  // Subscribe before forking: a forked stream subscribes only once it runs, so a tab opened
  // right after startup would publish its `opened` event to no one and never load.
  const managerEvents = yield* manager.subscribeEvents;
  yield* Stream.fromSubscription(managerEvents).pipe(
    Stream.runForEach(mirrorManagerEvent),
    Effect.forkScoped,
  );
  if (
    !PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment) &&
    (yield* PreviewBrowserHost.sandboxBlocked)
  ) {
    yield* Effect.logWarning(
      `This host blocks the sandbox Hobotnica's browser runs in, so browser tabs and HTML previews will not start. Run \`${setupCommand}\` once to allow it.`,
    );
  }

  yield* Effect.sync(() => {
    closeIdleAgentTabs();
    stopUnwatchedTabs();
  }).pipe(Effect.repeat(Schedule.spaced(IDLE_SWEEP_INTERVAL)), Effect.forkScoped);
  const environmentId = yield* environment.getEnvironmentId;
  const hostSession = broker
    .connect(
      {
        clientId: SERVER_HOST_CLIENT_ID,
        environmentId,
        supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
      },
      { preferred: true },
    )
    .pipe(
      Effect.flatMap((events) =>
        events.pipe(
          Stream.runForEach((event) => {
            if (event.type === "connected") {
              hostConnectionId = event.connectionId;
              return Effect.sync(reportLiveTabs);
            }
            return handleRequest(event.connectionId, event.request).pipe(
              Effect.forkScoped,
              Effect.asVoid,
            );
          }),
        ),
      ),
    );
  // The broker never evicts this host on a timeout, but its stream can still end. Reconnect.
  yield* hostSession.pipe(
    Effect.exit,
    Effect.andThen(Effect.sleep(HOST_RECONNECT_DELAY)),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await contexts.close();
    }),
  );

  return ServerBrowser.of({});
});

export const layer = Layer.effect(ServerBrowser, make);
