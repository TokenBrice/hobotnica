// @effect-diagnostics-next-line nodeBuiltinImport:off -- notify-send runs with a bounded native execFile and no shell.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- instance IDs use the existing Node SHA-256 implementation.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- directory ownership must be checked via lstat before using it.
import * as NodeFS from "node:fs";

import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as DrainService from "../orchestration-v2/DrainService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  findLocalCockpitLauncher,
  launchLocalCockpitThread,
} from "../process/localCockpitLauncher.ts";
import { writePrivateFileAtomically } from "../security/privateFile.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { escapePango, sanitizeExternalText } from "./externalText.ts";
import { isHobotnicaWindowFocused, type HyprlandExecFile } from "./HyprlandFocus.ts";

const encodePresence = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      instanceId: Schema.String,
      activeCount: Schema.Number,
      needsYouCount: Schema.Number,
      needsYouThreadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
      pausedCount: Schema.Number,
      failedCount: Schema.Number,
      draining: Schema.Boolean,
      statusClass: Schema.String,
      text: Schema.String,
      tooltip: Schema.String,
    }),
  ),
);

const runTerminalStatuses = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);
type NotificationExecFile = (
  file: string,
  args: ReadonlyArray<string>,
  options: { readonly timeout: number; readonly env?: NodeJS.ProcessEnv },
  complete: (error?: Error | null, stdout?: string) => void,
) => Effect.Effect<void> | void;

const defaultExecFile: NotificationExecFile = (file, args, options, complete) => {
  const child = NodeChildProcess.execFile(
    file,
    [...args],
    {
      ...options,
      windowsHide: true,
      killSignal: "SIGKILL",
      maxBuffer: 4096,
    },
    (error, stdout) => {
      void closed.then(() => complete(error, stdout));
    },
  );
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  return Effect.promise(async () => {
    child.kill("SIGKILL");
    await closed;
  });
};

const runNotificationCommand = Effect.fn("WaylandPresence.runNotificationCommand")(function* (
  run: NotificationExecFile,
  file: string,
  args: ReadonlyArray<string>,
  timeout: number,
  env?: NodeJS.ProcessEnv,
) {
  return yield* Effect.callback<string | null>((resume) => {
    try {
      return run(file, args, { timeout, ...(env === undefined ? {} : { env }) }, (error, stdout) =>
        resume(Effect.succeed(error || (stdout?.length ?? 0) > 4096 ? null : (stdout ?? ""))),
      );
    } catch {
      resume(Effect.succeed(null));
    }
  }).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(null) }));
});

export const resolveNotificationIcon = Effect.fn("WaylandPresence.resolveNotificationIcon")(
  function* (config: Pick<ServerConfig.ServerConfig["Service"], "staticDir" | "devUrl">) {
    const env = yield* HostProcess.Environment;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const dataHome =
      env.XDG_DATA_HOME ||
      path.join(env.HOME || (yield* HostProcess.HomeDirectory), ".local/share");
    const theme = path.join(dataHome, "icons/hicolor");
    const staticDir =
      config.staticDir ??
      (yield* ServerConfig.resolveStaticDir()) ??
      (config.devUrl && path.resolve(import.meta.dirname, "../../../cockpit/public"));
    for (const icon of [
      path.join(theme, "128x128/apps/hobotnica.png"),
      staticDir && path.join(staticDir, "hobotnica-128.png"),
      path.join(theme, "scalable/apps/hobotnica.svg"),
      staticDir && path.join(staticDir, "favicon.svg"),
    ]) {
      if (!icon) continue;
      const safeIcon = (yield* assertNotStockT3Home(icon).pipe(Effect.option)).valueOrUndefined;
      if (
        safeIcon &&
        (yield* fs.stat(safeIcon).pipe(Effect.option)).valueOrUndefined?.type === "File"
      ) {
        return safeIcon;
      }
    }
    return "hobotnica";
  },
);

export const sendAttentionNotification = Effect.fn("WaylandPresence.notify")(function* (
  summary: string,
  body: string,
  runNotify: NotificationExecFile = defaultExecFile,
  runHyprctl?: HyprlandExecFile,
  actionable = false,
  icon = "hobotnica",
) {
  if (yield* isHobotnicaWindowFocused(runHyprctl)) return "";
  return yield* runNotificationCommand(
    runNotify,
    "notify-send",
    [
      "--app-name=Hobotnica",
      `--icon=${icon}`,
      "--hint=string:desktop-entry:hobotnica",
      ...(actionable ? ["--action=open=Open Hobotnica", "--expire-time=15000"] : []),
      "--",
      escapePango(sanitizeExternalText(summary, 120)),
      escapePango(sanitizeExternalText(body, 240)),
    ],
    actionable ? 17_000 : 1500,
  );
});

type PendingAction = Effect.Success<
  ReturnType<ProjectionStore.ProjectionStoreV2["Service"]["listPendingOperatorActions"]>
>[number];

const actionKey = (action: PendingAction) =>
  JSON.stringify([action.threadId, action.kind, action.id, action.createdAt]);

function isOwnedPrivateDirectory(
  stat: Awaited<ReturnType<typeof NodeFS.promises.lstat>>,
  uid: number,
) {
  return stat.isDirectory() && stat.uid === uid && (Number(stat.mode) & 0o7777) === 0o700;
}

export const openPresenceFile = Effect.fn("WaylandPresence.openStatusFile")(function* (input: {
  readonly runtimeDir: string;
  readonly stateDir: string;
  readonly uid: number;
  readonly serviceManaged: boolean;
}) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  if (!path.isAbsolute(input.runtimeDir)) return null;
  const directory = path.join(input.runtimeDir, "hobotnica");
  const isPrivate = (entry: string) =>
    Effect.promise(async () => {
      const stat = await NodeFS.promises.lstat(entry).catch(() => null);
      return stat !== null && isOwnedPrivateDirectory(stat, input.uid);
    });
  if (!(yield* isPrivate(input.runtimeDir))) return null;
  const canonicalStateDir = yield* fs
    .realPath(input.stateDir)
    .pipe(Effect.orElseSucceed(() => path.resolve(input.stateDir)));
  const instanceId = NodeCrypto.createHash("sha256")
    .update(canonicalStateDir)
    .digest("hex")
    .slice(0, 24);
  const fileName = `status-${instanceId}.json`;
  const statusFile = path.join(directory, fileName);
  const stableLink = path.join(directory, "status.json");
  const guardPaths = Effect.all([
    assertNotStockT3Home(directory),
    assertNotStockT3Home(statusFile),
    ...(input.serviceManaged ? [assertNotStockT3Home(stableLink)] : []),
  ]).pipe(Effect.asVoid);
  if ((yield* guardPaths.pipe(Effect.result))._tag === "Failure") return null;
  yield* fs.makeDirectory(directory, { mode: 0o700 }).pipe(Effect.ignore);
  if (!(yield* isPrivate(directory))) return null;
  let wroteFile = false;

  const ownSymlink = fs.readLink(stableLink).pipe(
    Effect.map((target) => target === fileName),
    Effect.orElseSucceed(() => false),
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (!wroteFile || !(yield* isPrivate(directory))) return;
      if ((yield* guardPaths.pipe(Effect.result))._tag === "Failure") return;
      if (input.serviceManaged && (yield* ownSymlink)) {
        yield* fs.remove(stableLink, { force: true }).pipe(Effect.ignore({ log: true }));
      }
      yield* fs.remove(statusFile, { force: true }).pipe(Effect.ignore({ log: true }));
    }),
  );

  const write = Effect.fn("WaylandPresence.writeStatus")(function* (counts: PresenceCounts) {
    if (!(yield* isPrivate(directory))) {
      yield* Effect.logWarning("Wayland presence directory is no longer private.");
      return;
    }
    yield* guardPaths;
    const {
      activeCount,
      needsYouCount,
      needsYouThreadId,
      pausedCount,
      failedCount = 0,
      hasNonPausedAction,
      draining,
    } = counts;
    const statusClass = draining
      ? "draining"
      : failedCount > 0
        ? "failed"
        : hasNonPausedAction
          ? "needs-you"
          : pausedCount > 0
            ? "paused"
            : activeCount > 0
              ? "working"
              : "idle";
    const text = `Hobotnica ${activeCount}${needsYouCount > 0 ? ` / ${needsYouCount}!` : ""}`;
    const tooltip = `${activeCount} active, ${needsYouCount} need you, ${pausedCount} paused${failedCount > 0 ? `, ${failedCount} failed` : ""}${draining ? ", draining" : ""}`;
    const serialized = yield* encodePresence({
      version: 1,
      instanceId,
      activeCount,
      needsYouCount,
      needsYouThreadId,
      pausedCount,
      failedCount,
      draining,
      statusClass,
      text: escapePango(text),
      tooltip: escapePango(tooltip),
    });
    yield* writePrivateFileAtomically(statusFile, `${serialized}\n`);
    wroteFile = true;
    if (input.serviceManaged && !(yield* ownSymlink)) {
      const temp = `${stableLink}.${yield* random.uuidV4()}.tmp`;
      yield* fs.symlink(fileName, temp);
      yield* fs
        .rename(temp, stableLink)
        .pipe(Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)));
    }
  }, Effect.uninterruptible);
  return { write };
});

interface PresenceCounts {
  readonly activeCount: number;
  readonly needsYouCount: number;
  readonly needsYouThreadId: ThreadId | null;
  readonly pausedCount: number;
  readonly failedCount?: number;
  readonly hasNonPausedAction: boolean;
  readonly draining: boolean;
}

function isThreadSettled(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): boolean {
  if (thread.settledOverride === "settled") return true;
  if (thread.settledOverride === "active") return false;
  return thread.settledAt !== null;
}

function isUnsettledFailedRootThread(thread: OrchestrationV2ThreadShell): boolean {
  return (
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    !isThreadSettled(thread) &&
    !isDelegatedAppThread(thread) &&
    isListedThreadLineage(thread.lineage) &&
    thread.status === "failed"
  );
}

function relevantEvent(event: OrchestrationV2DomainEvent) {
  switch (event.type) {
    case "run.created":
    case "run.updated":
    case "wave.settled":
    case "runtime-request.updated":
    case "delegated_task.paused":
    case "subagent.updated":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.metadata-updated":
    case "thread.deleted":
      return true;
    case "turn-item.updated":
      return (
        event.payload.type === "secret_request" ||
        event.payload.type === "approval_request" ||
        event.payload.type === "user_input_request"
      );
    default:
      return false;
  }
}

export const make = Effect.fn("WaylandPresence.make")(function* (
  runNotify: NotificationExecFile = defaultExecFile,
  runHyprctl?: HyprlandExecFile,
  launchThread: typeof launchLocalCockpitThread = launchLocalCockpitThread,
) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") return;
  const env = yield* HostProcess.Environment;
  const uid = yield* HostProcess.UserId;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const events = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const drain = yield* DrainService.DrainService;

  type NotificationMode = Effect.Success<typeof settings.getSettings>["desktopNotifications"];

  const present = Effect.fn("WaylandPresence.run")(function* (input: {
    readonly statusEnabled: boolean;
    readonly getNotificationMode: () => NotificationMode;
    readonly modeListeners: Set<(mode: NotificationMode) => void>;
  }) {
    const { statusEnabled, getNotificationMode, modeListeners } = input;
    let resolvedIcon: string | undefined;
    const getNotificationIcon = Effect.fn("WaylandPresence.getNotificationIcon")(function* () {
      resolvedIcon ??= yield* resolveNotificationIcon(config);
      return resolvedIcon;
    });
    const status =
      statusEnabled && env.XDG_RUNTIME_DIR && uid !== undefined
        ? yield* openPresenceFile({
            runtimeDir: env.XDG_RUNTIME_DIR,
            stateDir: config.stateDir,
            uid,
            serviceManaged: config.devUrl === undefined && env.HOBOTNICA_SERVICE_MANAGED === "1",
          })
        : null;
    if (statusEnabled && status === null)
      yield* Effect.logWarning("Wayland presence status requires a private XDG runtime directory.");

    const initialSequence = yield* events.latestSequence();
    const threads = new Map<ThreadId, OrchestrationV2ThreadShell>();
    let pending = new Set<string>();
    const notifiedTerminal = new Set<string>();
    let lastCounts: PresenceCounts | undefined;
    let loggedNotifyFailure = false;

    const notificationQueue = yield* Queue.sliding<void>(1);
    const pendingAttention = new Set<string>();
    const completions = new Map<
      string,
      { readonly threadId: ThreadId; readonly kind: "run" | "wave"; readonly summary: string }
    >();
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (mode: NotificationMode) => {
          if (mode !== "all") completions.clear();
          if (mode === "off") pendingAttention.clear();
        };
        modeListeners.add(listener);
        return listener;
      }),
      (listener) => Effect.sync(() => void modeListeners.delete(listener)),
    );
    let capability: { readonly supported: boolean; readonly expires: number } | undefined;
    const supportsActions = Effect.fn("WaylandPresence.supportsActions")(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (capability !== undefined && now < capability.expires) return capability.supported;
      const probeEnv = { ...env, LC_ALL: "C" };
      const help = yield* runNotificationCommand(
        runNotify,
        "notify-send",
        ["--help"],
        1500,
        probeEnv,
      );
      const daemon = help?.includes("--action")
        ? yield* runNotificationCommand(
            runNotify,
            "gdbus",
            [
              "call",
              "--session",
              "--dest",
              "org.freedesktop.Notifications",
              "--object-path",
              "/org/freedesktop/Notifications",
              "--method",
              "org.freedesktop.Notifications.GetCapabilities",
            ],
            1500,
            probeEnv,
          )
        : null;
      const supported = daemon !== null && /['"]actions['"]/.test(daemon);
      capability = {
        supported,
        expires: (yield* Clock.currentTimeMillis) + (supported ? 30_000 : 5_000),
      };
      return supported;
    });

    const readAttention = Effect.fn("WaylandPresence.readAttention")(function* () {
      return (yield* ProjectionStore.listActivePendingOperatorActions).toSorted(
        (a, b) =>
          Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
          a.threadId.localeCompare(b.threadId) ||
          a.kind.localeCompare(b.kind) ||
          a.id.localeCompare(b.id),
      );
    });

    const notify = Effect.fn("WaylandPresence.notifyOnce")(
      function* (summary: string, body: string, alerts?: readonly PendingAction[]) {
        if (getNotificationMode() === "off") return;
        const icon = yield* getNotificationIcon();
        const launcher =
          alerts !== undefined && (yield* supportsActions())
            ? yield* findLocalCockpitLauncher().pipe(Effect.orElseSucceed(() => null))
            : null;
        if (getNotificationMode() === "off") return;
        const result = yield* sendAttentionNotification(
          summary,
          body,
          runNotify,
          runHyprctl,
          launcher !== null,
          icon,
        );
        if (result === null && !loggedNotifyFailure) {
          loggedNotifyFailure = true;
          yield* Effect.logWarning(
            "Wayland presence could not reach notify-send or the notification daemon.",
          );
        }
        if (launcher === null || alerts === undefined || (result !== "open" && result !== "open\n"))
          return;
        const advertised = new Set(alerts.map(actionKey));
        const action = (yield* readAttention()).find((candidate) =>
          advertised.has(actionKey(candidate)),
        );
        if (action === undefined) return;
        const host = config.host === "::1" ? "[::1]" : "127.0.0.1";
        const origin = config.devUrl ?? new URL(`http://${host}:${config.port}`);
        yield* launchThread(launcher, action.threadId, config.baseDir, origin, config.devUrl);
      },
      (effect) => effect.pipe(Effect.ignore({ log: true })),
    );

    const setThread = (threadId: ThreadId, thread: OrchestrationV2ThreadShell | null) => {
      if (
        thread !== null &&
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        (thread.activityRunStatus != null ||
          thread.activeRunId !== null ||
          (thread.activeSubagentCount ?? 0) > 0 ||
          (thread.pendingOperatorActionCount ?? 0) > 0 ||
          isUnsettledFailedRootThread(thread))
      ) {
        threads.set(threadId, thread);
      } else {
        threads.delete(threadId);
      }
    };

    const refreshStatus = Effect.fn("WaylandPresence.refreshStatus")(function* () {
      const notificationModeAtScan = getNotificationMode();
      const actions = yield* readAttention();
      const notifyNew = notificationModeAtScan !== "off" && getNotificationMode() !== "off";
      const needsYouThreadId = actions[0]?.threadId ?? null;
      const needsYou = new Set<ThreadId>();
      const paused = new Set<ThreadId>();
      const nextPending = new Set<string>();
      for (const action of actions) {
        needsYou.add(action.threadId);
        if (action.kind === "paused_task") paused.add(action.threadId);
        const key = actionKey(action);
        nextPending.add(key);
        if (notifyNew && !pending.has(key)) pendingAttention.add(key);
      }
      pending = nextPending;
      for (const key of pendingAttention) {
        if (!pending.has(key)) pendingAttention.delete(key);
      }
      if (status !== null) {
        const draining = (yield* drain.snapshot).draining;
        let activeCount = 0;
        let failedCount = 0;
        for (const thread of threads.values()) {
          if (
            thread.activityRunStatus != null ||
            thread.activeRunId !== null ||
            (thread.activeSubagentCount ?? 0) > 0
          )
            activeCount++;
          if (isUnsettledFailedRootThread(thread)) failedCount++;
        }
        const needsYouCount = needsYou.size;
        const pausedCount = paused.size;
        const hasNonPausedAction = actions.some((action) => action.kind !== "paused_task");
        const counts = {
          activeCount,
          needsYouCount,
          needsYouThreadId,
          pausedCount,
          failedCount,
          hasNonPausedAction,
          draining,
        };
        if (
          lastCounts === undefined ||
          activeCount !== lastCounts.activeCount ||
          needsYouCount !== lastCounts.needsYouCount ||
          needsYouThreadId !== lastCounts.needsYouThreadId ||
          pausedCount !== lastCounts.pausedCount ||
          failedCount !== lastCounts.failedCount ||
          hasNonPausedAction !== lastCounts.hasNonPausedAction ||
          draining !== lastCounts.draining
        ) {
          const result = yield* status.write(counts).pipe(Effect.result);
          if (result._tag === "Success") lastCounts = counts;
          else yield* Effect.logWarning("Wayland presence could not write its status file.");
        }
      }
      if (pendingAttention.size > 0) Queue.offerUnsafe(notificationQueue, undefined);
    });

    const notifyPending = Effect.fn("WaylandPresence.notifyPending")(function* () {
      const actions = yield* readAttention();
      const pendingAlerts = actions.filter((action) => pendingAttention.delete(actionKey(action)));
      const titles = new Map<ThreadId, string>();
      for (const id of new Set(pendingAlerts.map((action) => action.threadId))) {
        const thread = yield* projections.findThread(id).pipe(Effect.orElseSucceed(() => null));
        if (thread?.archivedAt === null && thread.deletedAt === null) titles.set(id, thread.title);
      }
      const alerts = pendingAlerts.filter((action) => titles.has(action.threadId));
      const [first] = alerts;
      if (first === undefined) return;
      if (alerts.length > 1) {
        const secrets = alerts.filter((action) => action.kind === "secret").length;
        yield* notify(
          "Hobotnica needs attention",
          `${alerts.length} new operator requests${secrets > 0 ? ` (${secrets} secret)` : ""}`,
          alerts,
        );
      } else {
        const summary = {
          paused_task: "Hobotnica task paused",
          secret: "Hobotnica needs a secret",
          question: "Hobotnica has a question",
          approval: "Hobotnica needs approval",
        }[first.kind];
        yield* notify(summary, titles.get(first.threadId) ?? "", alerts);
      }
    });

    if (status !== null) {
      const initial = yield* projections.getShellSnapshot({
        location: "active",
        isolateUnreadable: true,
      });
      for (const thread of initial.threads) setThread(thread.id, thread);
    }

    const dirtyThreads = new Set<ThreadId>();
    const refreshQueue = yield* Queue.sliding<void>(1);
    const collectEvents = events.stream({ afterSequence: initialSequence }).pipe(
      Stream.map(({ event }) => event),
      Stream.filter(relevantEvent),
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (status !== null) dirtyThreads.add(event.threadId);
          Queue.offerUnsafe(refreshQueue, undefined);
          if (getNotificationMode() !== "all") return;
          const completion =
            event.type === "wave.settled"
              ? {
                  key: `wave:${event.payload.waveId}`,
                  kind: "wave" as const,
                  summary: "Hobotnica wave finished",
                }
              : event.type === "run.updated" && runTerminalStatuses.has(event.payload.status)
                ? {
                    key: `run:${event.payload.id}`,
                    kind: "run" as const,
                    summary: `Hobotnica run ${event.payload.status}`,
                  }
                : null;
          if (completion === null || notifiedTerminal.has(completion.key)) return;
          const { key, ...alert } = completion;
          if (completions.has(key)) return;
          completions.set(key, { ...alert, threadId: event.threadId });
          Queue.offerUnsafe(notificationQueue, undefined);
        }),
      ),
    );

    const notificationWorker = Stream.fromQueue(notificationQueue).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          if (getNotificationMode() === "off") {
            pendingAttention.clear();
            completions.clear();
            return;
          }
          if (pendingAttention.size > 0) {
            yield* notifyPending().pipe(Effect.ignore({ log: true }));
          }
          if (getNotificationMode() !== "all") {
            completions.clear();
            return;
          }
          const batch = [...completions];
          completions.clear();
          for (const [key] of batch) notifiedTerminal.add(key);
          const threadInfo = new Map<ThreadId, { title: string | null; isDelegated: boolean }>();
          let runs = 0;
          let waves = 0;
          let first: { readonly summary: string; readonly title: string } | undefined;
          for (const [, completion] of batch) {
            let info = threadInfo.get(completion.threadId);
            if (info === undefined) {
              const thread = (yield* projections
                .getThreadShell(completion.threadId)
                .pipe(Effect.option)).valueOrUndefined;
              info = {
                title:
                  thread?.archivedAt === null && thread.deletedAt === null ? thread.title : null,
                isDelegated: thread != null && isDelegatedAppThread(thread),
              };
              threadInfo.set(completion.threadId, info);
            }
            if (info.title === null || (completion.kind === "run" && info.isDelegated)) continue;
            first ??= { summary: completion.summary, title: info.title };
            if (completion.kind === "run") runs++;
            else waves++;
          }
          if (runs + waves > 1) {
            const counts = [
              runs === 0 ? "" : `${runs} ${runs === 1 ? "run" : "runs"}`,
              waves === 0 ? "" : `${waves} ${waves === 1 ? "wave" : "waves"}`,
            ].filter(Boolean);
            yield* notify("Hobotnica completions", `${counts.join(" and ")} finished`);
          } else if (first !== undefined) {
            yield* notify(first.summary, first.title);
          }
          for (const key of notifiedTerminal) {
            if (notifiedTerminal.size <= 1024) break;
            notifiedTerminal.delete(key);
          }
        }),
      ),
    );

    const refresh = Stream.merge(
      Stream.fromQueue(refreshQueue).pipe(Stream.debounce("150 millis")),
      Stream.tick("30 seconds"),
    ).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          if (status !== null) {
            const ids = [...dirtyThreads];
            dirtyThreads.clear();
            for (const id of ids) {
              const result = yield* projections.getThreadShell(id).pipe(Effect.result);
              if (result._tag === "Success") setThread(id, result.success);
              else dirtyThreads.add(id);
            }
          }
          yield* refreshStatus();
        }).pipe(Effect.ignore({ log: true })),
      ),
    );

    yield* Effect.all([collectEvents, notificationWorker, refresh], {
      concurrency: "unbounded",
      discard: true,
    });
  }, Effect.scoped);

  yield* forkParked(
    Effect.gen(function* () {
      const enabledByEnv = env.HOBOTNICA_WAYLAND_PRESENCE === "1";
      const changes = yield* settings.subscribeChanges;
      const initial = yield* settings.getSettings;
      let notificationMode: NotificationMode = initial.desktopNotifications;
      const modeListeners = new Set<(mode: NotificationMode) => void>();
      yield* Stream.concat(Stream.succeed(initial), changes).pipe(
        Stream.tap((value) =>
          Effect.sync(() => {
            if (value.desktopNotifications !== notificationMode) {
              notificationMode = value.desktopNotifications;
              for (const listener of modeListeners) listener(notificationMode);
            }
          }),
        ),
        Stream.map((value) => {
          const statusEnabled = enabledByEnv || value.waylandPresence;
          if (statusEnabled) return "status" as const;
          return value.desktopNotifications !== "off"
            ? ("notify-only" as const)
            : ("disabled" as const);
        }),
        Stream.changes,
        Stream.switchMap((state) =>
          state === "disabled"
            ? Stream.empty
            : Stream.fromEffect(
                present({
                  statusEnabled: state === "status",
                  getNotificationMode: () => notificationMode,
                  modeListeners,
                }).pipe(Effect.ignore({ log: true })),
              ),
        ),
        Stream.runDrain,
      );
    }).pipe(Effect.scoped, Effect.ignore({ log: true })),
  );
});

export const layer = Layer.effectDiscard(make());
