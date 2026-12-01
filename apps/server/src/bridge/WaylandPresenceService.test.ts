// @effect-diagnostics-next-line nodeBuiltinImport:off -- Watches atomic presence file renames to synchronize the lifecycle test.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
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
import type { launchLocalCockpitThread } from "../process/localCockpitLauncher.ts";
import type { HyprlandExecFile } from "./HyprlandFocus.ts";
import {
  make,
  openPresenceFile,
  resolveNotificationIcon,
  sendAttentionNotification,
} from "./WaylandPresenceService.ts";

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
            statusClass: "needs-you",
            text: "Hobotnica 3 / 2!",
            tooltip: "3 active, 2 need you, 1 paused",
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
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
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
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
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
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtimeDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-presence-" });
  const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
  const launcher = path.join(runtimeDir, "hobotnica-open");
  yield* fs.writeFileString(launcher, "", { mode: 0o700 });
  const icon = path.join(runtimeDir, "icons/hicolor/128x128/apps/hobotnica.png");
  yield* fs.makeDirectory(path.dirname(icon), { recursive: true });
  yield* fs.writeFileString(icon, "");
  yield* make(
    runNotify,
    (_file, _args, _options, complete) => complete?.(null, "{}"),
    options?.launch,
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(runtimeDir, runtimeDir),
        Settings.layerTest({ waylandPresence: true }),
        Layer.mock(EventSink.EventSinkV2)({
          latestSequence: () => Effect.succeed(0),
          stream: () => Stream.fromQueue(events),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (id) =>
            Effect.sync(() =>
              options?.active
                ? (options.active().find((thread) => thread.id === id) ?? null)
                : getShell(),
            ),
          listActiveThreads: () => Effect.sync(() => options?.active?.() ?? [getShell()]),
          getShellSnapshot: () =>
            Effect.sync(() => ({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: [getShell()],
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
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Environment, {
      XDG_DATA_HOME: runtimeDir,
      XDG_RUNTIME_DIR: runtimeDir,
      HOBOTNICA_SERVICE_MANAGED: "1",
      HOBOTNICA_OPEN_BIN: launcher,
    }),
  );
  let sequence = 0;
  return {
    emit: (event: OrchestrationV2DomainEvent) =>
      Queue.offer(events, { sequence: ++sequence, commandId: null, event }),
    launcher,
    icon,
    directory: path.join(runtimeDir, "hobotnica"),
    status: fs.readFileString(path.join(runtimeDir, "hobotnica", "status.json")),
  };
});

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
      (ids) => Effect.sync(() => actions.filter((action) => ids.includes(action.threadId))),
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
    yield* TestClock.adjust("2 seconds");
    expect((yield* Queue.take(notifications)).slice(3)).toEqual([
      "--",
      "Hobotnica needs a secret",
      "Test thread",
    ]);

    const before = actions;
    actions = [...Array.from({ length: 8 }, (_, i) => approval(`earlier-${i}`)), ...before];
    yield* TestClock.adjust("2 seconds");
    expect((yield* Queue.take(notifications)).slice(3)).toEqual([
      "--",
      "Hobotnica needs attention",
      "8 new operator requests",
    ]);
    actions = before;
    yield* TestClock.adjust("2 seconds");
    expect(yield* Queue.size(notifications)).toBe(0);
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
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
        payload: {
          id: runId,
          threadId,
          ordinal: index + 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message-${index}`),
          rootNodeId: NodeId.make(`node-${index}`),
          activeAttemptId: null,
          status: "completed" as const,
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          contextHandoffId: null,
        },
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
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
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
          (ids) => Effect.sync(() => actions.filter((action) => ids.includes(action.threadId))),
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
        yield* TestClock.adjust("2 seconds");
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

        actions = [approve(third.id)];
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(writes);
        actions = [approve(fourth.id)];
        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(writes);
        expect(yield* Queue.size(notifications)).toBe(0);
        expect(JSON.parse(yield* presence.status)).toMatchObject({
          needsYouCount: 1,
          needsYouThreadId: fourth.id,
        });
        clickable.complete("open\n");
        const slid = yield* Queue.take(notifications);
        expect(slid.args.at(-1)).toBe("Fourth");
        expect(yield* Deferred.isDone(launched)).toBe(false);
        slid.complete("open\n");
        expect(yield* Deferred.await(launched)).toEqual({
          launcher: presence.launcher,
          threadId: fourth.id,
        });

        actions = [approve(first.id, "again")];
        yield* TestClock.adjust("2 seconds");
        const timedOut = yield* Queue.take(notifications);
        yield* TestClock.adjust("17 seconds");
        expect(yield* Queue.take(cancelled)).toEqual(timedOut.args);

        actions = [approve(second.id, "shutdown")];
        yield* TestClock.adjust("2 seconds");
        return (yield* Queue.take(notifications)).args;
      });
      const onShutdown = yield* Effect.scoped(scoped);
      expect(yield* Queue.take(cancelled)).toEqual(onShutdown);
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
