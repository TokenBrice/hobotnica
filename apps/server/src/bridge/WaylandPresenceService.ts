// @effect-diagnostics-next-line nodeBuiltinImport:off -- notify-send runs with a bounded native execFile and no shell.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- instance IDs use the existing Node SHA-256 implementation.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- directory ownership must be checked via lstat before using it.
import * as NodeFS from "node:fs";

import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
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
      pausedCount: Schema.Number,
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
const defaultExecFile: HyprlandExecFile = (command, args, options, complete) => {
  NodeChildProcess.execFile(command, [...args], options, (error) => complete?.(error));
};

export const sendAttentionNotification = Effect.fn("WaylandPresence.notify")(function* (
  summary: string,
  body: string,
  runNotify: HyprlandExecFile = defaultExecFile,
  runHyprctl?: HyprlandExecFile,
) {
  if (yield* isHobotnicaWindowFocused(runHyprctl)) return true;
  return yield* Effect.callback<boolean>((resume) => {
    try {
      runNotify(
        "notify-send",
        [
          "--",
          escapePango(sanitizeExternalText(summary, 120)),
          escapePango(sanitizeExternalText(body, 240)),
        ],
        { timeout: 1500, windowsHide: true },
        (error) => resume(Effect.succeed(!error)),
      );
    } catch {
      resume(Effect.succeed(false));
    }
  }).pipe(Effect.timeoutOrElse({ duration: "1500 millis", orElse: () => Effect.succeed(false) }));
});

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
    const { activeCount, needsYouCount, pausedCount, hasNonPausedAction, draining } = counts;
    const statusClass = draining
      ? "draining"
      : hasNonPausedAction
        ? "needs-you"
        : pausedCount > 0
          ? "paused"
          : activeCount > 0
            ? "working"
            : "idle";
    const text = `Hobotnica ${activeCount}${needsYouCount > 0 ? ` / ${needsYouCount}!` : ""}`;
    const tooltip = `${activeCount} active, ${needsYouCount} need you, ${pausedCount} paused${draining ? ", draining" : ""}`;
    const serialized = yield* encodePresence({
      version: 1,
      instanceId,
      activeCount,
      needsYouCount,
      pausedCount,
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
  readonly pausedCount: number;
  readonly hasNonPausedAction: boolean;
  readonly draining: boolean;
}

function relevantEvent(event: OrchestrationV2DomainEvent) {
  switch (event.type) {
    case "run.created":
    case "run.updated":
    case "wave.settled":
    case "runtime-request.updated":
    case "delegated_task.paused":
    case "subagent.updated":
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
  runNotify?: HyprlandExecFile,
  runHyprctl?: HyprlandExecFile,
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

  const present = Effect.fn("WaylandPresence.run")(function* () {
    const status =
      env.XDG_RUNTIME_DIR && uid !== undefined
        ? yield* openPresenceFile({
            runtimeDir: env.XDG_RUNTIME_DIR,
            stateDir: config.stateDir,
            uid,
            serviceManaged: config.devUrl === undefined && env.HOBOTNICA_SERVICE_MANAGED === "1",
          })
        : null;
    if (status === null)
      yield* Effect.logWarning("Wayland presence status requires a private XDG runtime directory.");

    const initialSequence = yield* events.latestSequence();
    const threads = new Map<ThreadId, OrchestrationV2ThreadShell>();
    let pending = new Set<string>();
    const notifiedTerminal = new Set<string>();
    let lastCounts: PresenceCounts | undefined;
    let loggedNotifyFailure = false;

    const notify = Effect.fn("WaylandPresence.notifyOnce")(function* (
      summary: string,
      body: string,
    ) {
      const sent = yield* sendAttentionNotification(summary, body, runNotify, runHyprctl);
      if (!sent && !loggedNotifyFailure) {
        loggedNotifyFailure = true;
        yield* Effect.logWarning(
          "Wayland presence could not reach notify-send or the notification daemon.",
        );
      }
    });

    const setThread = (threadId: ThreadId, thread: OrchestrationV2ThreadShell | null) => {
      if (
        thread !== null &&
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        (thread.activityRunStatus != null ||
          thread.activeRunId !== null ||
          (thread.activeSubagentCount ?? 0) > 0 ||
          (thread.pendingOperatorActionCount ?? 0) > 0)
      ) {
        threads.set(threadId, thread);
      } else {
        threads.delete(threadId);
      }
    };

    const refreshStatus = Effect.fn("WaylandPresence.refreshStatus")(function* () {
      const draining = (yield* drain.snapshot).draining;
      let activeCount = 0;
      for (const thread of threads.values()) {
        if (
          thread.activityRunStatus != null ||
          thread.activeRunId !== null ||
          (thread.activeSubagentCount ?? 0) > 0
        )
          activeCount++;
      }
      const actions = yield* projections.listPendingOperatorActions([...threads.keys()]);
      const needsYou = new Set<ThreadId>();
      const paused = new Set<ThreadId>();
      const nextPending = new Set<string>();
      const alerts = actions.filter((action) => {
        needsYou.add(action.threadId);
        if (action.kind === "paused_task") paused.add(action.threadId);
        const key = JSON.stringify([action.threadId, action.kind, action.id, action.createdAt]);
        nextPending.add(key);
        return !pending.has(key);
      });
      pending = nextPending;
      const needsYouCount = needsYou.size;
      const pausedCount = paused.size;
      const hasNonPausedAction = actions.some((action) => action.kind !== "paused_task");
      const counts = { activeCount, needsYouCount, pausedCount, hasNonPausedAction, draining };
      if (
        status !== null &&
        (lastCounts === undefined ||
          activeCount !== lastCounts.activeCount ||
          needsYouCount !== lastCounts.needsYouCount ||
          pausedCount !== lastCounts.pausedCount ||
          hasNonPausedAction !== lastCounts.hasNonPausedAction ||
          draining !== lastCounts.draining)
      ) {
        const result = yield* status.write(counts).pipe(Effect.result);
        if (result._tag === "Success") lastCounts = counts;
        else yield* Effect.logWarning("Wayland presence could not write its status file.");
      }
      const [first] = alerts;
      if (alerts.length > 1) {
        const secrets = alerts.filter((action) => action.kind === "secret").length;
        yield* notify(
          "Hobotnica needs attention",
          `${alerts.length} new operator requests${secrets > 0 ? ` (${secrets} secret)` : ""}`,
        );
      } else if (first !== undefined) {
        const summary = {
          paused_task: "Hobotnica task paused",
          secret: "Hobotnica needs a secret",
          question: "Hobotnica has a question",
          approval: "Hobotnica needs approval",
        }[first.kind];
        yield* notify(summary, threads.get(first.threadId)?.title ?? "");
      }
    });

    const initial = yield* projections.getShellSnapshot({
      location: "active",
      isolateUnreadable: true,
    });
    for (const thread of initial.threads) setThread(thread.id, thread);

    const notificationQueue = yield* Queue.sliding<void>(1);
    const completions = new Map<
      string,
      { readonly threadId: ThreadId; readonly kind: "run" | "wave"; readonly summary: string }
    >();
    const dirtyThreads = new Set<ThreadId>();
    const refreshQueue = yield* Queue.sliding<void>(1);
    const collectEvents = events.stream({ afterSequence: initialSequence }).pipe(
      Stream.map(({ event }) => event),
      Stream.filter(relevantEvent),
      Stream.runForEach((event) =>
        Effect.sync(() => {
          dirtyThreads.add(event.threadId);
          Queue.offerUnsafe(refreshQueue, undefined);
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

    const terminalAlerts = Stream.fromQueue(notificationQueue).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const batch = [...completions];
          completions.clear();
          for (const [key] of batch) notifiedTerminal.add(key);
          const titles = new Map<ThreadId, string | null>();
          let runs = 0;
          let waves = 0;
          let first: { readonly summary: string; readonly title: string } | undefined;
          for (const [, completion] of batch) {
            let title = titles.get(completion.threadId);
            if (title === undefined) {
              const thread = (yield* projections
                .getThreadShell(completion.threadId)
                .pipe(Effect.option)).valueOrUndefined;
              title =
                thread?.archivedAt === null && thread.deletedAt === null ? thread.title : null;
              titles.set(completion.threadId, title);
            }
            if (title === null) continue;
            first ??= { summary: completion.summary, title };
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
      Stream.tick("2 seconds"),
    ).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const ids = [...dirtyThreads];
          dirtyThreads.clear();
          for (const id of ids) {
            const result = yield* projections.getThreadShell(id).pipe(Effect.result);
            if (result._tag === "Success") setThread(id, result.success);
            else dirtyThreads.add(id);
          }
          yield* refreshStatus();
        }).pipe(Effect.ignore({ log: true })),
      ),
    );

    yield* Effect.all([collectEvents, terminalAlerts, refresh], {
      concurrency: "unbounded",
      discard: true,
    });
  }, Effect.scoped);

  yield* forkParked(
    Effect.gen(function* () {
      const enabledByEnv = env.HOBOTNICA_WAYLAND_PRESENCE === "1";
      const changes = yield* settings.subscribeChanges;
      const initial = yield* settings.getSettings;
      yield* Stream.concat(Stream.succeed(initial), changes).pipe(
        Stream.map((value) => enabledByEnv || value.waylandPresence),
        Stream.changes,
        Stream.switchMap((enabled) =>
          enabled ? Stream.fromEffect(present().pipe(Effect.ignore({ log: true }))) : Stream.empty,
        ),
        Stream.runDrain,
      );
    }).pipe(Effect.scoped, Effect.ignore({ log: true })),
  );
});

export const layer = Layer.effectDiscard(make());
