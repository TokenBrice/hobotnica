import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ProviderSessionId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  type ServerSettings,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as DrainService from "../orchestration-v2/DrainService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Settings from "../serverSettings.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import type { launchLocalCockpitThread } from "../process/localCockpitLauncher.ts";
import type { HyprlandExecFile } from "./HyprlandFocus.ts";
import {
  make,
  openPresenceFile,
  resolveNotificationIcon,
  sendAttentionNotification,
} from "./WaylandPresenceService.ts";
import { runFixture, threadFixture } from "../orchestration-v2/testkit/OrchestrationBuilders.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";

it.effect("suppresses focused alerts, escapes external text, and tolerates a missing daemon", () =>
  Effect.gen(function* () {
    let windowClass = "custom-cockpit";
    const runHyprctl: HyprlandExecFile = (_file, _args, _options, complete) =>
      complete?.(null, JSON.stringify({ class: windowClass }));
    const notifications: Array<ReadonlyArray<string>> = [];
    const failedNotify: NonNullable<Parameters<typeof make>[0]> = (
      file,
      args,
      _options,
      complete,
    ) => {
      expect(file).toBe("notify-send");
      notifications.push(args);
      complete?.(new Error("no notification daemon"));
    };

    expect(yield* sendAttentionNotification("ignored", "ignored", failedNotify, runHyprctl)).toBe(
      "",
    );
    expect(notifications).toEqual([]);
    windowClass = "other-window";
    expect(
      yield* sendAttentionNotification("--<Q&>\u0000", "A\u202e<B>\n&", failedNotify, runHyprctl),
    ).toBeNull();
    expect(notifications).toEqual([
      [
        "--app-name=Hobotnica",
        "--icon=hobotnica",
        "--hint=string:desktop-entry:hobotnica",
        "--",
        "--&lt;Q&amp;&gt;",
        "A&lt;B&gt;&amp;",
      ],
    ]);
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Environment, {
      HOBOTNICA_HYPRLAND_WINDOW_CLASS: "custom-cockpit",
    }),
  ),
);

it.effect("prefers installed and static icons in order, with a theme-name fallback", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-icons-" });
    const staticDir = path.join(home, "client");
    const theme = path.join(home, ".local/share/icons/hicolor");
    const icons = [
      path.join(theme, "128x128/apps/hobotnica.png"),
      path.join(staticDir, "hobotnica-128.png"),
      path.join(theme, "scalable/apps/hobotnica.svg"),
      path.join(staticDir, "favicon.svg"),
    ];
    const resolve = resolveNotificationIcon({ staticDir, devUrl: undefined }).pipe(
      Effect.provideService(HostProcess.Environment, { HOME: home, XDG_DATA_HOME: "" }),
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
    for (const icon of icons) {
      yield* fs.makeDirectory(path.dirname(icon), { recursive: true });
      yield* fs.writeFileString(icon, "");
    }
    for (const icon of icons) {
      expect(yield* resolve).toBe(icon);
      yield* fs.remove(icon);
      yield* fs.makeDirectory(icon);
    }
    expect(yield* resolve).toBe("hobotnica");
    const excluded = path.join(home, ".t3/icon.png");
    yield* fs.makeDirectory(path.dirname(excluded));
    yield* fs.writeFileString(excluded, "");
    for (const icon of icons) {
      yield* fs.remove(icon, { recursive: true });
      yield* fs.symlink(excluded, icon);
    }
    expect(yield* resolve).toBe("hobotnica");
    yield* fs.remove(icons[3]!);
    yield* fs.writeFileString(icons[3]!, "");
    expect(yield* resolve).toBe(icons[3]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("uses source public icons in clean Vite dev", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-dev-icons-" });
    const source = path.resolve(import.meta.dirname, "../../../cockpit/public");
    const png = path.join(source, "hobotnica-128.png");
    const resolve = resolveNotificationIcon({
      staticDir: undefined,
      devUrl: new URL("http://localhost:5833"),
    }).pipe(Effect.provideService(HostProcess.Environment, { XDG_DATA_HOME: home }));
    const cleanFs = { ...fs, exists: () => Effect.succeed(false) };
    expect(yield* resolve.pipe(Effect.provideService(FileSystem.FileSystem, cleanFs))).toBe(png);
    expect(
      yield* resolve.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...cleanFs,
          stat: (entry) => fs.stat(entry === png ? path.join(home, "missing.png") : entry),
        }),
      ),
    ).toBe(path.join(source, "favicon.svg"));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "uses a private per-instance file and preserves the managed symlink across dev presence",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uid = (yield* HostProcess.UserId)!;
      const runtimeDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-presence-" });
      const directory = path.join(runtimeDir, "hobotnica");
      const link = path.join(directory, "status.json");
      const counts = {
        activeCount: 3,
        needsYouCount: 2,
        needsYouThreadId: ThreadId.make("oldest"),
        pausedCount: 1,
        draining: false,
      };

      yield* Effect.scoped(
        Effect.gen(function* () {
          const managed = yield* openPresenceFile({
            runtimeDir,
            uid,
            stateDir: path.join(runtimeDir, "prod"),
            serviceManaged: true,
          });
          yield* managed!.write({ ...counts, hasNonPausedAction: true });
          const target = yield* fs.readLink(link);
          expect(target).toMatch(/^status-[a-f0-9]{24}\.json$/);
          const managedFile = path.join(directory, target);
          expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700);
          expect((yield* fs.stat(managedFile)).mode & 0o777).toBe(0o600);
          expect(JSON.parse(yield* fs.readFileString(managedFile))).toEqual({
            version: 1,
            instanceId: target.slice(7, -5),
            ...counts,
            failedCount: 0,
            statusClass: "needs-you",
            text: "Hobotnica 3 / 2!",
            tooltip: "3 active, 2 need you, 1 paused",
          });

          yield* managed!.write({ ...counts, failedCount: 2, hasNonPausedAction: true });
          expect(JSON.parse(yield* fs.readFileString(managedFile))).toMatchObject({
            failedCount: 2,
            statusClass: "failed",
            tooltip: "3 active, 2 need you, 1 paused, 2 failed",
          });

          yield* managed!.write({
            ...counts,
            failedCount: 2,
            draining: true,
            hasNonPausedAction: true,
          });
          expect(JSON.parse(yield* fs.readFileString(managedFile))).toMatchObject({
            failedCount: 2,
            draining: true,
            statusClass: "draining",
            tooltip: "3 active, 2 need you, 1 paused, 2 failed, draining",
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const dev = yield* openPresenceFile({
                runtimeDir,
                uid,
                stateDir: path.join(runtimeDir, "dev"),
                serviceManaged: false,
              });
              yield* dev!.write({ ...counts, activeCount: 9, hasNonPausedAction: true });
              expect(yield* fs.readLink(link)).toBe(target);
              expect(yield* fs.readDirectory(directory)).toHaveLength(3);
            }),
          );
          expect((yield* fs.readDirectory(directory)).toSorted()).toEqual(
            [target, "status.json"].toSorted(),
          );
        }),
      );
      expect(yield* fs.readDirectory(directory)).toEqual([]);
      yield* fs.chmod(directory, 0o755);
      expect(
        yield* openPresenceFile({ runtimeDir, uid, stateDir: runtimeDir, serviceManaged: true }),
      ).toBeNull();
      yield* fs.remove(directory, { recursive: true });
      const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-presence-link-" });
      yield* fs.symlink(elsewhere, directory);
      expect(
        yield* openPresenceFile({ runtimeDir, uid, stateDir: runtimeDir, serviceManaged: true }),
      ).toBeNull();
    }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect("rejects a runtime directory inside stock T3 before creating a presence directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-presence-home-" });
    const runtimeDir = path.join(fakeHome, ".t3", "runtime");
    yield* fs.makeDirectory(runtimeDir, { recursive: true, mode: 0o700 });
    const uid = (yield* HostProcess.UserId)!;
    expect(
      yield* openPresenceFile({ runtimeDir, uid, stateDir: fakeHome, serviceManaged: true }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, fakeHome),
      ),
    ).toBeNull();
    expect(yield* fs.readDirectory(runtimeDir)).toEqual([]);
  }).pipe(Effect.provide(layerNodePlatform)),
);

const threadId = ThreadId.make("thread");
const now = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const shell = {
  createdBy: "user",
  creationSource: "web",
  id: threadId,
  projectId: ProjectId.make("project"),
  title: "Test thread",
  providerInstanceId,
  modelSelection,
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  latestUserAuthoredMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledAt: null,
  settledOverride: null,
  lastVisitedAt: null,
  deletedAt: null,
} satisfies OrchestrationV2ThreadShell;

type ReadPendingActions =
  ProjectionStore.ProjectionStoreV2["Service"]["listPendingOperatorActions"];

const startPresence = Effect.fn("test.startPresence")(function* (
  getShell: () => OrchestrationV2ThreadShell,
  readActions: ReadPendingActions,
  runNotify: NonNullable<Parameters<typeof make>[0]>,
  options?: {
    readonly active?: () => readonly OrchestrationV2ThreadShell[];
    readonly launch?: typeof launchLocalCockpitThread;
    readonly settings?: Partial<ServerSettings>;
    readonly env?: NodeJS.ProcessEnv;
    readonly runHyprctl?: HyprlandExecFile;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtimeDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-presence-" });
  const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
  const settingsChanges = yield* Queue.unbounded<ServerSettings>();
  let currentSettings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    waylandPresence: true,
    desktopNotifications: "all",
    ...options?.settings,
  };
  const launcher = path.join(runtimeDir, "hobotnica-open");
  yield* fs.writeFileString(launcher, "", { mode: 0o700 });
  const icon = path.join(runtimeDir, "icons/hicolor/128x128/apps/hobotnica.png");
  yield* fs.makeDirectory(path.dirname(icon), { recursive: true });
  yield* fs.writeFileString(icon, "");
  const statusPath = path.join(runtimeDir, "hobotnica", "status.json");
  const statusLinked = yield* Queue.unbounded<void>();
  const statusRemoved = yield* Queue.unbounded<void>();
  let statusLinkCount = 0;
  let statusRemoveCount = 0;
  const trackedFs: FileSystem.FileSystem = {
    ...fs,
    rename: (oldPath, newPath) =>
      fs.rename(oldPath, newPath).pipe(
        Effect.tap(() =>
          newPath === statusPath
            ? Effect.sync(() => {
                statusLinkCount++;
                Queue.offerUnsafe(statusLinked, undefined);
              })
            : Effect.void,
        ),
      ),
    remove: (targetPath, removeOptions) =>
      fs.remove(targetPath, removeOptions).pipe(
        Effect.tap(() =>
          targetPath === statusPath
            ? Effect.sync(() => {
                statusRemoveCount++;
                Queue.offerUnsafe(statusRemoved, undefined);
              })
            : Effect.void,
        ),
      ),
  };
  const lookup = (id: ThreadId) =>
    options?.active ? (options.active().find((thread) => thread.id === id) ?? null) : getShell();
  yield* make(
    runNotify,
    options?.runHyprctl ?? ((_file, _args, _options, complete) => complete?.(null, "{}")),
    options?.launch,
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(runtimeDir, runtimeDir),
        Layer.mock(Settings.ServerSettingsService)({
          getSettings: Effect.sync(() => currentSettings),
          subscribeChanges: Effect.succeed(Stream.fromQueue(settingsChanges)),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          latestSequence: () => Effect.succeed(0),
          stream: () => Stream.fromQueue(events),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (id) => Effect.sync(() => lookup(id)),
          findThread: (id) =>
            Effect.sync(() => {
              const thread = lookup(id);
              return (
                thread &&
                threadFixture({
                  id,
                  projectId: thread.projectId,
                  title: thread.title,
                  createdAt: now,
                  modelSelection,
                  archivedAt: thread.archivedAt,
                  deletedAt: thread.deletedAt,
                })
              );
            }),
          getShellSnapshot: () =>
            Effect.sync(() => ({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: [...(options?.active?.() ?? [getShell()])],
              archivedThreads: [],
            })),
          listPendingOperatorActions: readActions,
        }),
        Layer.mock(DrainService.DrainService)({
          snapshot: Effect.succeed({
            draining: false,
            requestedAt: null,
            deadlineAt: null,
            stagedRelease: null,
            activeCount: 0,
            blockers: [],
            reason: null,
          }),
        }),
      ),
    ),
    Effect.provide(yield* Layer.build(SqliteTestkit.layerMemory)),
    Effect.provideService(FileSystem.FileSystem, trackedFs),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Environment, {
      XDG_DATA_HOME: runtimeDir,
      XDG_RUNTIME_DIR: runtimeDir,
      HOBOTNICA_SERVICE_MANAGED: "1",
      HOBOTNICA_OPEN_BIN: launcher,
      ...options?.env,
    }),
  );
  let sequence = 0;
  return {
    emit: (event: OrchestrationV2DomainEvent) =>
      Queue.offer(events, { sequence: ++sequence, commandId: null, event }),
    setSettings: (patch: Partial<ServerSettings>) =>
      Effect.suspend(() => {
        currentSettings = { ...currentSettings, ...patch };
        return Queue.offer(settingsChanges, currentSettings).pipe(Effect.asVoid);
      }),
    launcher,
    icon,
    directory: path.join(runtimeDir, "hobotnica"),
    statusPath,
    statusLinked,
    statusRemoved,
    getStatusCounts: () => ({ linked: statusLinkCount, removed: statusRemoveCount }),
    status: fs.readFileString(statusPath),
  };
});

const attentionEvent = (index: number): OrchestrationV2DomainEvent => ({
  type: "runtime-request.updated",
  id: EventId.make(`request-event-${index}`),
  threadId,
  runId: RunId.make("run"),
  occurredAt: now,
  payload: {
    id: RuntimeRequestId.make(`request-${index}`),
    nodeId: NodeId.make("node"),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status: "pending",
    responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
    createdAt: now,
    resolvedAt: null,
  },
});

it.effect("restricts pending actions to unarchived, undeleted threads", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES ('active','p','A','a','a',NULL,NULL,'{}'),
             ('archived','p','B','a','a','a',NULL,'{}'),
             ('deleted','p','C','a','a',NULL,'a','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      SELECT thread_id, thread_id, 'n', 'command', 'pending', 'a', '{}' FROM orchestration_v2_projection_threads`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, created_at, updated_at, payload_json)
      VALUES ('paused','p','D','a','a','{}'), ('secret','p','E','a','a','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (thread_id, subagent_id, parent_node_id, provider, origin, status, updated_at, payload_json)
      VALUES ('paused','task','n','codex','app_owned','paused','a','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('run','secret',1,'codex','waiting','a','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (thread_id, turn_item_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('secret','item','run',1,'secret_request','waiting','a','{"secretStatus":"pending"}')`;
    expect(
      (yield* ProjectionStore.listActivePendingOperatorActions).toSorted((a, b) =>
        a.threadId.localeCompare(b.threadId),
      ),
    ).toEqual([
      { threadId: "active", id: "active", kind: "approval", createdAt: "a" },
      { threadId: "paused", id: "task", kind: "paused_task", createdAt: "a" },
      { threadId: "secret", id: "item", kind: "secret", createdAt: "a" },
    ]);
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory))),
  ),
);

it.effect("notification-only mode skips idle thread reads and refreshes on events", () =>
  Effect.gen(function* () {
    let reads = 0;
    let titles = 0;
    const scanned = yield* Queue.unbounded<void>();
    const presence = yield* startPresence(
      () => {
        titles++;
        return shell;
      },
      () =>
        Effect.sync(() => {
          reads++;
          Queue.offerUnsafe(scanned, undefined);
          return [];
        }),
      (_file, _args, _options, complete) => complete(null, ""),
      { settings: { waylandPresence: false, desktopNotifications: "needs-you" } },
    );
    yield* Queue.take(scanned);
    yield* TestClock.adjust("20 seconds");
    expect(reads).toBe(1);
    yield* presence.emit(attentionEvent(20));
    yield* TestClock.adjust("150 millis");
    yield* Queue.take(scanned);
    expect(reads).toBe(2);
    expect(titles).toBe(0);
  }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect("announces the active request when the first thread in a batch was archived", () =>
  Effect.gen(function* () {
    const notifications = yield* Queue.unbounded<ReadonlyArray<string>>();
    const archived = {
      ...shell,
      id: ThreadId.make("archived"),
      title: "Old thread",
      archivedAt: now,
    };
    const actions = [archived, shell].map(({ id }) => ({
      threadId: id,
      id,
      kind: "approval" as const,
      createdAt: DateTime.formatIso(now),
    }));
    yield* startPresence(
      () => shell,
      () => Effect.succeed(actions),
      (_file, args, _options, complete) => {
        if (args[0] !== "--help") Queue.offerUnsafe(notifications, args);
        complete(null, "");
      },
      { active: () => [archived, shell] },
    );
    expect((yield* Queue.take(notifications)).slice(-2)).toEqual([
      "Hobotnica needs approval",
      shell.title,
    ]);
  }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect("announces a secret behind nine approvals and keeps IDs outside the shell cap", () =>
  Effect.gen(function* () {
    const notifications = yield* Queue.unbounded<ReadonlyArray<string>>();
    const approval = (id: string) => ({
      threadId,
      id,
      kind: "approval" as const,
      createdAt: DateTime.formatIso(now),
    });
    const approvals = Array.from({ length: 9 }, (_, i) => approval(`approval-${i}`));
    const secret = { ...approval("secret"), kind: "secret" as const };
    const paused = { ...approval("paused"), kind: "paused_task" as const };
    let actions = [...approvals, paused] as ReadonlyArray<
      Effect.Success<ReturnType<ReadPendingActions>>[number]
    >;
    const presence = yield* startPresence(
      () => ({
        ...shell,
        lineage: {
          ...shell.lineage,
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
        },
        pendingOperatorActionCount: actions.length,
        pendingOperatorActions: actions
          .slice(0, 8)
          .map((action) => ({ ...action, summary: action.kind })),
      }),
      () => Effect.sync(() => actions),
      (_file, args, _options, complete) => {
        if (args[0] === "--help") return complete(null, "No options");
        Queue.offerUnsafe(notifications, args);
        complete?.();
      },
    );
    expect((yield* Queue.take(notifications)).slice(3)).toEqual([
      "--",
      "Hobotnica needs attention",
      "10 new operator requests",
    ]);
    expect(JSON.parse(yield* presence.status)).toMatchObject({
      statusClass: "needs-you",
      needsYouCount: 1,
      pausedCount: 1,
    });

    actions = [...actions, secret];
    yield* TestClock.adjust("30 seconds");
    expect((yield* Queue.take(notifications)).slice(3)).toEqual([
      "--",
      "Hobotnica needs a secret",
      "Test thread",
    ]);

    const before = actions;
    actions = [...Array.from({ length: 8 }, (_, i) => approval(`earlier-${i}`)), ...before];
    yield* TestClock.adjust("30 seconds");
    expect((yield* Queue.take(notifications)).slice(3)).toEqual([
      "--",
      "Hobotnica needs attention",
      "8 new operator requests",
    ]);
    actions = before;
    yield* TestClock.adjust("30 seconds");
    expect(yield* Queue.size(notifications)).toBe(0);
  }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect("summarizes queued runs and waves while suppressing delegated run toasts", () =>
  Effect.gen(function* () {
    const notifications = yield* Queue.unbounded<{
      args: ReadonlyArray<string>;
      complete: () => void;
    }>();
    const child = {
      ...shell,
      id: ThreadId.make("child"),
      lineage: { ...shell.lineage, parentThreadId: threadId, relationshipToParent: "subagent" },
    } as const;
    const fork = {
      ...shell,
      id: ThreadId.make("fork"),
      lineage: { ...child.lineage, relationshipToParent: "fork" },
    } as const;
    const sideChat = {
      ...fork,
      id: ThreadId.make("side-chat"),
      lineage: { ...fork.lineage, sideChat: true },
    };
    const workflowStep = {
      ...shell,
      id: ThreadId.make("workflow-step"),
      lineage: { ...shell.lineage, workflowStep: true },
    };
    const { emit } = yield* startPresence(
      () => shell,
      () => Effect.succeed([]),
      (_file, args, _options, complete) =>
        void Queue.offerUnsafe(notifications, { args, complete: () => complete?.() }),
      { active: () => [shell, child, fork, sideChat, workflowStep] },
    );
    const wave = (index: number, threadId = shell.id) => ({
      id: EventId.make(`event-wave-${index}`),
      type: "wave.settled" as const,
      threadId,
      occurredAt: now,
      payload: { waveId: `wave-${index}` },
    });
    const run = (index: number, threadId = shell.id) => {
      const runId = RunId.make(`run-${index}`);
      return {
        id: EventId.make(`event-run-${index}`),
        type: "run.updated" as const,
        threadId,
        runId,
        occurredAt: now,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        payload: runFixture({
          id: runId,
          threadId,
          ordinal: index + 1,
          providerInstanceId,
          modelSelection,
          userMessageId: MessageId.make(`message-${index}`),
          rootNodeId: NodeId.make(`node-${index}`),
          status: "completed" as const,
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      };
    };
    yield* emit(wave(0));
    const first = yield* Queue.take(notifications);
    expect(first.args.slice(3)).toEqual(["--", "Hobotnica wave finished", "Test thread"]);
    for (let index = 1; index <= 36; index++) {
      yield* emit(run(index, index === 1 ? sideChat.id : index === 2 ? workflowStep.id : fork.id));
      if (index <= 7) {
        yield* emit(run(index + 36, child.id));
        yield* emit(wave(index, child.id));
      }
    }
    yield* emit(run(1, sideChat.id));
    yield* emit(wave(1));
    yield* TestClock.adjust("150 millis");
    first.complete();

    const next = yield* Queue.take(notifications);
    expect(next.args.slice(3)).toEqual([
      "--",
      "Hobotnica completions",
      "36 runs and 7 waves finished",
    ]);
    next.complete();
    yield* TestClock.adjust("150 millis");
    expect(yield* Queue.size(notifications)).toBe(0);
  }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect(
  "tracks equal-count target changes and coalesces actionable alerts until timeout or shutdown",
  () =>
    Effect.gen(function* () {
      const cancelled = yield* Queue.unbounded<ReadonlyArray<string>>();
      const notifications = yield* Queue.unbounded<{
        args: ReadonlyArray<string>;
        complete: (stdout: string) => void;
      }>();
      const launched = yield* Deferred.make<{ launcher: string; threadId: string }>();
      let capabilities = "(['body'],)";
      let probes = 0;
      const first = { ...shell, id: ThreadId.make("first"), title: "First" };
      const second = {
        ...shell,
        id: ThreadId.make("second"),
        title: "Second",
        lineage: { ...shell.lineage, parentThreadId: first.id, relationshipToParent: "subagent" },
      } as const;
      const third = { ...shell, id: ThreadId.make("third"), title: "Third" };
      const fourth = { ...shell, id: ThreadId.make("fourth"), title: "Fourth" };
      const approve = (id: ThreadId, actionId = id as string) => ({
        threadId: id,
        kind: "approval" as const,
        id: actionId,
        createdAt: DateTime.formatIso(now),
      });
      let actions = [approve(first.id)];
      const scoped = Effect.gen(function* () {
        const presence = yield* startPresence(
          () => first,
          () => Effect.sync(() => actions),
          (file, args, options, complete) => {
            if (args[0] === "--help") {
              expect(options.env?.LC_ALL).toBe("C");
              return complete(null, "--action");
            }
            if (file === "gdbus") {
              probes++;
              return complete(null, capabilities);
            }
            Queue.offerUnsafe(notifications, {
              args,
              complete: (stdout) => complete(null, stdout),
            });
            return Queue.offer(cancelled, args).pipe(Effect.asVoid);
          },
          {
            active: () => [first, second, third, fourth],
            launch: (launcher, threadId) =>
              Deferred.succeed(launched, { launcher, threadId }).pipe(Effect.asVoid),
          },
        );
        const plain = yield* Queue.take(notifications);
        expect(plain.args.slice(3)).toEqual(["--", "Hobotnica needs approval", "First"]);
        expect(JSON.parse(yield* presence.status)).toMatchObject({
          needsYouCount: 1,
          needsYouThreadId: first.id,
        });
        plain.complete("");
        const writes = yield* Queue.unbounded<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.watch(presence.directory, (_event, name) => {
              if (name && /^status-[a-f0-9]{24}\.json$/.test(name))
                Queue.offerUnsafe(writes, undefined);
            }),
          ),
          (watcher) => Effect.sync(() => watcher.close()),
        );

        capabilities = "(['actions'],)";
        yield* TestClock.adjust("6 seconds");
        actions = [approve(second.id)];
        yield* presence.emit(attentionEvent(21));
        yield* TestClock.adjust("150 millis");
        const clickable = yield* Queue.take(notifications);
        yield* Queue.take(writes);
        expect(clickable.args).toEqual([
          "--app-name=Hobotnica",
          `--icon=${presence.icon}`,
          "--hint=string:desktop-entry:hobotnica",
          "--action=open=Open Hobotnica",
          "--expire-time=15000",
          "--",
          "Hobotnica needs approval",
          "Second",
        ]);
        expect(JSON.parse(yield* presence.status)).toMatchObject({
          needsYouCount: 1,
          needsYouThreadId: second.id,
        });
        expect(probes).toBe(2);

        const older = { ...approve(third.id), createdAt: "2020-01-01T00:00:00.000Z" };
        actions = [older];
        yield* presence.emit(attentionEvent(22));
        yield* TestClock.adjust("150 millis");
        yield* Queue.take(writes);
        const oldest = { ...approve(first.id), createdAt: "2019-01-01T00:00:00.000Z" };
        actions = [approve(fourth.id), older, oldest, approve(second.id, "new")];
        yield* presence.emit(attentionEvent(23));
        yield* TestClock.adjust("150 millis");
        yield* Queue.take(writes);
        expect(yield* Queue.size(notifications)).toBe(0);
        expect(JSON.parse(yield* presence.status)).toMatchObject({
          needsYouCount: 4,
          needsYouThreadId: first.id,
        });

        // One queued request resolves between scans while the first alert is still open.
        actions = [approve(fourth.id), older, oldest];
        clickable.complete("open\n");
        const batch = yield* Queue.take(notifications);
        expect(batch.args.slice(-2)).toEqual([
          "Hobotnica needs attention",
          "3 new operator requests",
        ]);
        expect(yield* Deferred.isDone(launched)).toBe(false);
        // The oldest member resolves before the click. Only the advertised batch is eligible.
        actions = [approve(fourth.id), older, { ...oldest, id: "replacement" }];
        batch.complete("open\n");
        expect(yield* Deferred.await(launched)).toEqual({
          launcher: presence.launcher,
          threadId: third.id,
        });

        actions = [approve(first.id, "again")];
        yield* presence.emit(attentionEvent(24));
        yield* TestClock.adjust("150 millis");
        const timedOut = yield* Queue.take(notifications);
        yield* TestClock.adjust("17 seconds");
        expect(yield* Queue.take(cancelled)).toEqual(timedOut.args);

        actions = [approve(second.id, "shutdown")];
        yield* presence.emit(attentionEvent(25));
        yield* TestClock.adjust("150 millis");
        return (yield* Queue.take(notifications)).args;
      });
      const onShutdown = yield* Effect.scoped(scoped);
      expect(yield* Queue.take(cancelled)).toEqual(onShutdown);
    }).pipe(Effect.provide(layerNodePlatform)),
);

const terminalRunEvent = (index: number, targetThreadId = threadId): OrchestrationV2DomainEvent => {
  const runId = RunId.make(`mode-run-${index}`);
  return {
    id: EventId.make(`mode-event-run-${index}`),
    type: "run.updated",
    threadId: targetThreadId,
    runId,
    occurredAt: now,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId,
    payload: runFixture({
      id: runId,
      threadId: targetThreadId,
      ordinal: index + 1,
      providerInstanceId,
      modelSelection,
      userMessageId: MessageId.make(`mode-message-${index}`),
      rootNodeId: NodeId.make(`mode-node-${index}`),
      status: "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
    }),
  };
};

const waveSettledEvent = (
  index: number,
  targetThreadId = threadId,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`mode-event-wave-${index}`),
  type: "wave.settled",
  threadId: targetThreadId,
  occurredAt: now,
  payload: { waveId: `mode-wave-${index}` },
});

it.effect(
  "keeps desktop alerts silent by default while Wayland presence status remains active",
  () =>
    Effect.gen(function* () {
      const notifyCalls: Array<{ readonly file: string; readonly args: ReadonlyArray<string> }> =
        [];
      let hyprctlCalls = 0;
      const approval = {
        threadId,
        id: "approval-default-off",
        kind: "approval" as const,
        createdAt: DateTime.formatIso(now),
      };
      const presence = yield* startPresence(
        () => shell,
        () => Effect.succeed([approval]),
        (file, args, _options, complete) => {
          notifyCalls.push({ file, args });
          complete?.(null, "");
        },
        {
          settings: {
            waylandPresence: false,
            desktopNotifications: DEFAULT_SERVER_SETTINGS.desktopNotifications,
          },
          env: { HOBOTNICA_WAYLAND_PRESENCE: "1" },
          runHyprctl: (_file, _args, _options, complete) => {
            hyprctlCalls++;
            complete?.(null, "{}");
          },
        },
      );
      expect(DEFAULT_SERVER_SETTINGS.desktopNotifications).toBe("off");
      yield* Queue.take(presence.statusLinked);
      yield* presence.emit(terminalRunEvent(1));
      yield* presence.emit(waveSettledEvent(1));
      yield* TestClock.adjust("2 seconds");
      expect(JSON.parse(yield* presence.status)).toMatchObject({
        statusClass: "needs-you",
        needsYouCount: 1,
        needsYouThreadId: threadId,
      });
      expect(notifyCalls).toEqual([]);
      expect(hyprctlCalls).toBe(0);
    }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect(
  "supports needs-you notifications without Wayland presence status and skips run/wave toasts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const notifications = yield* Queue.unbounded<ReadonlyArray<string>>();
      const approval = {
        threadId,
        id: "approval-needs-you",
        kind: "approval" as const,
        createdAt: DateTime.formatIso(now),
      };
      const presence = yield* startPresence(
        () => shell,
        () => Effect.succeed([approval]),
        (_file, args, _options, complete) => {
          if (args[0] === "--help") return complete(null, "No options");
          Queue.offerUnsafe(notifications, args);
          complete?.(null, "");
        },
        {
          settings: {
            waylandPresence: false,
            desktopNotifications: "needs-you",
          },
        },
      );
      expect((yield* Queue.take(notifications)).slice(3)).toEqual([
        "--",
        "Hobotnica needs approval",
        "Test thread",
      ]);
      expect(yield* fs.exists(presence.statusPath)).toBe(false);

      yield* presence.emit(terminalRunEvent(2));
      yield* presence.emit(waveSettledEvent(2));
      yield* TestClock.adjust("2 seconds");
      expect(yield* Queue.size(notifications)).toBe(0);
      expect(yield* fs.exists(presence.statusPath)).toBe(false);
    }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect("switches desktop notification modes live without recreating the status file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const notifications = yield* Queue.unbounded<ReadonlyArray<string>>();
    const makeApproval = (id: string) => ({
      threadId,
      id,
      kind: "approval" as const,
      createdAt: DateTime.formatIso(now),
    });
    let actions = [makeApproval("initial-approval")];
    const presence = yield* startPresence(
      () => shell,
      () => Effect.sync(() => actions),
      (_file, args, _options, complete) => {
        if (args[0] === "--help") return complete(null, "No options");
        Queue.offerUnsafe(notifications, args);
        complete?.(null, "");
      },
      {
        settings: {
          waylandPresence: true,
          desktopNotifications: "off",
        },
      },
    );

    yield* Queue.take(presence.statusLinked);
    expect(JSON.parse(yield* presence.status)).toMatchObject({
      statusClass: "needs-you",
      needsYouCount: 1,
    });
    expect(yield* Queue.size(notifications)).toBe(0);

    const writes = yield* Queue.unbounded<void>();
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeFS.watch(presence.directory, (_event, name) => {
          if (name && /^status-[a-f0-9]{24}\.json$/.test(name))
            Queue.offerUnsafe(writes, undefined);
        }),
      ),
      (watcher) => Effect.sync(() => watcher.close()),
    );

    // Switching off -> needs-you keeps status.json and only notifies for new operator actions.
    yield* presence.setSettings({ desktopNotifications: "needs-you" });
    yield* Effect.yieldNow;
    yield* presence.emit(terminalRunEvent(10));
    yield* TestClock.adjust("2 seconds");
    expect(yield* Queue.size(notifications)).toBe(0);

    actions = [...actions, makeApproval("new-approval")];
    yield* presence.emit(attentionEvent(13));
    yield* TestClock.adjust("2 seconds");
    expect((yield* Queue.take(notifications)).slice(3)).toEqual([
      "--",
      "Hobotnica needs approval",
      "Test thread",
    ]);

    // Switching needs-you -> all enables run and wave completion alerts.
    yield* presence.setSettings({ desktopNotifications: "all" });
    yield* Effect.yieldNow;
    yield* presence.emit(terminalRunEvent(11));
    expect((yield* Queue.take(notifications)).slice(3)).toEqual([
      "--",
      "Hobotnica run completed",
      "Test thread",
    ]);

    // Switching back to off silences both operator actions and completions while status keeps updating.
    yield* presence.setSettings({ desktopNotifications: "off" });
    yield* Effect.yieldNow;
    actions = [];
    yield* presence.emit(terminalRunEvent(12));
    yield* TestClock.adjust("2 seconds");
    yield* Queue.take(writes);
    expect(yield* Queue.size(notifications)).toBe(0);
    expect(JSON.parse(yield* presence.status)).toMatchObject({
      statusClass: "idle",
      needsYouCount: 0,
    });
    expect(presence.getStatusCounts()).toEqual({ linked: 1, removed: 0 });

    // Disabling Wayland presence removes status.json.
    yield* presence.setSettings({ waylandPresence: false });
    yield* Queue.take(presence.statusRemoved);
    expect(yield* fs.exists(presence.statusPath)).toBe(false);
    expect(presence.getStatusCounts()).toEqual({ linked: 1, removed: 1 });
  }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect(
  "counts only unsettled active failed root threads in failedCount and clears on settlement",
  () =>
    Effect.gen(function* () {
      const failedRoot = {
        ...shell,
        id: ThreadId.make("failed-root"),
        title: "Failed root",
        status: "failed" as const,
      };
      const failedSettled = {
        ...shell,
        id: ThreadId.make("failed-settled"),
        status: "failed" as const,
        settledAt: now,
      };
      const failedOverrideSettled = {
        ...shell,
        id: ThreadId.make("failed-override-settled"),
        status: "failed" as const,
        settledOverride: "settled" as const,
      };
      const failedSubagent = {
        ...shell,
        id: ThreadId.make("failed-subagent"),
        status: "failed" as const,
        lineage: {
          ...shell.lineage,
          parentThreadId: failedRoot.id,
          relationshipToParent: "subagent" as const,
        },
      };
      const failedSideChat = {
        ...shell,
        id: ThreadId.make("failed-sidechat"),
        status: "failed" as const,
        lineage: { ...shell.lineage, sideChat: true },
      };
      const failedWorkflowStep = {
        ...shell,
        id: ThreadId.make("failed-workflow"),
        status: "failed" as const,
        lineage: { ...shell.lineage, workflowStep: true },
      };
      const failedArchived = {
        ...shell,
        id: ThreadId.make("failed-archived"),
        status: "failed" as const,
        archivedAt: now,
      };

      let activeThreads: ReadonlyArray<OrchestrationV2ThreadShell> = [
        failedRoot,
        failedSettled,
        failedOverrideSettled,
        failedSubagent,
        failedSideChat,
        failedWorkflowStep,
        failedArchived,
      ];

      const presence = yield* startPresence(
        () => failedRoot,
        () => Effect.succeed([]),
        (_file, _args, _options, complete) => complete?.(null, ""),
        {
          active: () => activeThreads,
          settings: { waylandPresence: true, desktopNotifications: "off" },
        },
      );

      yield* Queue.take(presence.statusLinked);
      expect(JSON.parse(yield* presence.status)).toMatchObject({
        activeCount: 0,
        needsYouCount: 0,
        failedCount: 1,
        statusClass: "failed",
        tooltip: "0 active, 0 need you, 0 paused, 1 failed",
      });

      const writes = yield* Queue.unbounded<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.watch(presence.directory, (_event, name) => {
            if (name && /^status-[a-f0-9]{24}\.json$/.test(name))
              Queue.offerUnsafe(writes, undefined);
          }),
        ),
        (watcher) => Effect.sync(() => watcher.close()),
      );

      const settledRoot: OrchestrationV2ThreadShell = {
        ...failedRoot,
        settledAt: now,
        settledOverride: "settled",
      };
      activeThreads = [settledRoot, ...activeThreads.slice(1)];
      yield* presence.emit({
        id: EventId.make("event-settled"),
        type: "thread.settled",
        threadId: failedRoot.id,
        occurredAt: now,
        payload: {
          ...settledRoot,
          settledAt: now,
          settledOverride: "settled",
          providerSessionId: null,
          pendingUserInput: null,
          lastTurnError: null,
        } as unknown as Extract<OrchestrationV2DomainEvent, { type: "thread.settled" }>["payload"],
      });
      yield* TestClock.adjust("150 millis");
      yield* Queue.take(writes);
      expect(JSON.parse(yield* presence.status)).toMatchObject({
        activeCount: 0,
        needsYouCount: 0,
        failedCount: 0,
        statusClass: "idle",
        tooltip: "0 active, 0 need you, 0 paused",
      });
    }).pipe(Effect.provide(layerNodePlatform)),
);
