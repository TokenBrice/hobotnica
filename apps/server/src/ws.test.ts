import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  EnvironmentId,
  EventId,
  VcsProcessSpawnError,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
  ProviderDriverKind,
  ProviderInstanceId,
  WS_METHODS,
  WsServerRefreshProvidersRpc,
  WsSubscribeServerConfigRpc,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  type OrchestrationProjectShell,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerDrainState,
  type ServerProvider,
} from "@hobotnica/contracts";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { Headers, HttpRouter, HttpServer } from "effect/http";
import * as Context from "effect/Context";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as Ws from "./ws.ts";
import { RpcGroup, RpcMessage, RpcServer } from "effect/rpc";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { vi } from "vite-plus/test";

import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as DashboardUsageCache from "./provider/DashboardUsageCache.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as LocalAuth from "./security/LocalAuth.ts";
import { mockGit } from "./testUtils/mockGit.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import {
  OrchestratorDomainEventStreamError,
  OrchestratorProjectionError,
} from "./orchestration-v2/orchestrator/errors.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as ServerSecretStore from "./security/ServerSecretStore.ts";
import * as ServerConfigModule from "./config.ts";
import { USAGE_LIMITS_COMMAND } from "./lib/usageLimits.ts";
import { layerFeatureFlagsTest } from "@hobotnica/shared/testing/featureFlags";
import * as ServerSettings from "./serverSettings.ts";
import * as VoiceSessionService from "./voice/VoiceSessionService.ts";

import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import { ProjectionStoreReadError } from "./orchestration-v2/projection/errors.ts";
import * as DrainService from "./orchestration-v2/DrainService.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as EventSinkTestkit from "./orchestration-v2/EventSink.testkit.ts";
import * as EventStoreTestkit from "./orchestration-v2/EventStore.testkit.ts";
import {
  events as testEvents,
  threadFixture,
} from "./orchestration-v2/testkit/OrchestrationBuilders.ts";
import { EventStoreReadEventsError } from "./orchestration-v2/EventStore.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { projectIdentitiesDigest } from "./orchestration-v2/ShellStream.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqliteTestkit from "./persistence/Sqlite.testkit.ts";
import { PersistenceDecodeError } from "./persistence/Errors.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import {
  layerWsRpc,
  resolveOpenDiscoveryForConfig,
  subscribeOrchestrationV2Shell,
  subscribeOrchestrationV2Thread,
  WS_RPC_SERVER_OPTIONS,
  withLateConfigDiscovery,
} from "./ws.ts";
import { layerNodePlatform } from "./testUtils/layers.ts";

const snapshotConfig = (fields: Partial<ServerConfig>) =>
  ({ availableEditors: [], settings: {}, ...fields }) as unknown as ServerConfig;

const settingsUpdated = (settings: object): ServerConfigStreamEvent => ({
  version: 1,
  type: "settingsUpdated",
  payload: { settings: settings as ServerConfig["settings"] },
});

it.effect("resends late editors without rolling back updates already sent", () =>
  Effect.gen(function* () {
    const settingsSent = yield* Deferred.make<void>();
    const events = yield* withLateConfigDiscovery(
      snapshotConfig({ settings: { continueThreadsAfterServerUpdate: true } as never }),
      Stream.make(settingsUpdated({ continueThreadsAfterServerUpdate: false })),
      {
        resolveAvailableEditors: () => Effect.succeed(["file-manager"]),
        resolveFileManagerRevealKind: () =>
          Deferred.await(settingsSent).pipe(Effect.as("file-explorer" as const)),
      },
    ).pipe(
      Stream.tap((event) =>
        event.type === "settingsUpdated" ? Deferred.succeed(settingsSent, undefined) : Effect.void,
      ),
      Stream.runCollect,
    );

    const [first, second] = Array.from(events);
    assert.equal(events.length, 2);
    assert.equal(first?.type, "settingsUpdated");
    assert.equal(second?.type, "snapshot");
    if (second?.type === "snapshot") {
      assert.deepEqual(second.config.availableEditors, ["file-manager"]);
      assert.equal(second.config.shellRevealInFileManagerKind, "file-explorer");
      assert.deepEqual(second.config.settings, {
        continueThreadsAfterServerUpdate: false,
      } as never);
    }
  }),
);

it.effect("publishes live themes in config snapshots without reverting the current settings", () =>
  Effect.gen(function* () {
    const settingsSent = yield* Deferred.make<void>();
    const theme = {
      active: "obsidian" as const,
      fallbackReason: "unsafe",
    };
    const events = yield* withLateConfigDiscovery(
      snapshotConfig({ theme: { active: "obsidian" } }),
      Stream.make(settingsUpdated({ themePreference: "caelestia" })),
      {
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
      },
      Stream.empty,
      Stream.fromEffect(Deferred.await(settingsSent).pipe(Effect.as(theme))),
    ).pipe(
      Stream.tap((event) =>
        event.type === "settingsUpdated" ? Deferred.succeed(settingsSent, undefined) : Effect.void,
      ),
      Stream.runCollect,
    );
    assert.deepEqual(
      Array.from(events).map((event) => event.type),
      ["settingsUpdated", "snapshot"],
    );
    const updated = Array.from(events)[1];
    assert(updated?.type === "snapshot");
    assert.deepEqual(updated.config.theme, theme);
    assert.equal(updated.config.settings.themePreference, "caelestia");
  }),
);

it.effect("resolves editors and reveal kind side by side", () =>
  Effect.gen(function* () {
    const editorsStarted = yield* Deferred.make<void>();
    const revealStarted = yield* Deferred.make<void>();
    const discovery = yield* resolveOpenDiscoveryForConfig({
      editors: Deferred.succeed(editorsStarted, undefined).pipe(
        Effect.andThen(Deferred.await(revealStarted)),
        Effect.as(["file-manager" as const]),
      ),
      fileManagerRevealKind: Deferred.succeed(revealStarted, undefined).pipe(
        Effect.andThen(Deferred.await(editorsStarted)),
        Effect.as("finder" as const),
      ),
    });

    assert.deepEqual(discovery, {
      availableEditors: ["file-manager"],
      shellRevealInFileManager: true,
      shellRevealInFileManagerKind: "finder",
    });
  }),
);

const ReplayTestLayer = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqliteTestkit.layerMemory),
);

const domainStreamError = (threadId: ThreadId, cause: unknown) =>
  new OrchestratorDomainEventStreamError({
    cause: new EventSink.EventSinkStreamError({
      threadId,
      cause: new EventStoreReadEventsError({ threadId, cause }),
    }),
  });

it.effect("marks missing thread snapshots without marking transient failures", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:missing");
    const missing = new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId });
    const transient = new Error("database busy");
    for (const [cause, reason] of [
      [missing, "not_found"],
      [transient, undefined],
    ] as const) {
      const error = yield* subscribeOrchestrationV2Thread({ threadId }).pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadSnapshot: () =>
              Effect.fail(
                new OrchestratorProjectionError({
                  threadId,
                  cause: new ProjectionStoreReadError({ threadId, cause }),
                }),
              ),
          }),
        ),
        Effect.flip,
      );
      assert.strictEqual(error.reason, reason);
    }
    const stream = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: 0 }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          streamStoredEventsFrom: () => Stream.fail(domainStreamError(threadId, transient)),
        }),
      ),
    );
    const error = yield* stream.pipe(Stream.runDrain, Effect.flip);
    assert.isUndefined(error.reason);
  }).pipe(Effect.provide(ReplayTestLayer)),
);

it.effect.each([
  ["thread", "resume"],
  ["thread", "catch-up"],
  ["shell", "resume"],
  ["shell", "catch-up"],
  ["shell", "catch-up", true],
] as const)(
  "%s %s recovers from undecodable persisted events (HTTP fallback: %s)",
  ([scope, stage, httpSnapshotFallback]) =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:unreadable-replay");
      const now = yield* DateTime.now;
      const providerInstanceId = ProviderInstanceId.make("codex");
      const [created] = yield* store.appendAgentEvents({
        events: [
          {
            id: EventId.make("event:unreadable-replay:created"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              id: threadId,
              projectId: ProjectId.make("project:unreadable-replay"),
              title: "Unreadable replay",
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
              forkedFrom: null,
              activeProviderThreadId: null,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          },
        ],
      });
      yield* projections.apply(created!.event);
      const insertUnreadable = (version: number) => sql<{ sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`event:unreadable-replay:bad:${version}`}, 'thread', ${threadId}, ${version},
        ${stage === "resume" ? "turn-item.updated" : "subagent.updated"}, ${DateTime.formatIso(now)},
        'server', ${stage === "resume" ? "{}" : "{broken"}, '{}', 2
      ) RETURNING sequence
    `;
      let unreadableSequence =
        stage === "resume" ? (yield* insertUnreadable(2))[0]!.sequence : undefined;
      let secondUnreadableSequence: number | undefined;
      const repeatRecovery =
        scope === "shell" && stage === "catch-up" && httpSnapshotFallback !== true;
      const subscription = {
        afterSequence: created!.sequence,
        requestCompletionMarker: true,
      };
      const collect = <A extends { readonly kind: string }, E, R>(stream: Stream.Stream<A, E, R>) =>
        stream.pipe(
          Stream.tap((item) =>
            repeatRecovery && item.kind === "snapshot" && secondUnreadableSequence === undefined
              ? insertUnreadable(3).pipe(
                  Effect.tap(([row]) =>
                    Effect.sync(() => {
                      secondUnreadableSequence = row!.sequence;
                    }),
                  ),
                )
              : Effect.void,
          ),
          Stream.take(stage === "resume" ? 2 : repeatRecovery ? 5 : 3),
          Stream.runCollect,
        );
      const items = yield* Effect.gen(function* () {
        if (scope === "thread") {
          const stream = yield* subscribeOrchestrationV2Thread({
            threadId,
            ...subscription,
            acceptBoundedSnapshot: stage === "resume",
          });
          if (stage === "catch-up") unreadableSequence = (yield* insertUnreadable(2))[0]!.sequence;
          return yield* collect(stream);
        }
        const stream = yield* subscribeOrchestrationV2Shell({
          ...subscription,
          ...(httpSnapshotFallback === true ? { httpSnapshotFallback } : {}),
        });
        if (stage === "catch-up") unreadableSequence = (yield* insertUnreadable(2))[0]!.sequence;
        return yield* httpSnapshotFallback === true ? Stream.runCollect(stream) : collect(stream);
      }).pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            listActiveSubagentThreadIds: () =>
              projections.listActiveSubagentThreadIds().pipe(Effect.orDie),
            readShellSnapshot: (options) =>
              projections.readShellSnapshot(options).pipe(
                Effect.map((decode) => decode.pipe(Effect.orDie)),
                Effect.orDie,
              ),
            getThreadSnapshot: (id) =>
              stage === "catch-up"
                ? projections.getThreadSnapshot(id).pipe(Effect.orDie)
                : Effect.die("Expected bounded snapshot"),
            getThreadSnapshotWindow: (id, options) =>
              stage === "resume"
                ? projections.getThreadSnapshotWindow(id, options).pipe(Effect.orDie)
                : Effect.die("Expected full snapshot"),
            streamStoredEventsFrom: (input) =>
              store
                .readAgentEvents({
                  threadId,
                  afterSequence: input?.afterSequence ?? 0,
                })
                .pipe(Stream.mapError((cause) => domainStreamError(threadId, cause))),
          }),
        ),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
      );
      if (httpSnapshotFallback === true) {
        assert.deepEqual(
          items.map((item) => item.kind),
          ["synchronized", "snapshot-required"],
        );
        return;
      }
      assert.deepEqual(
        items.map((item) => item.kind),
        stage === "resume"
          ? ["snapshot", "synchronized"]
          : repeatRecovery
            ? ["synchronized", "snapshot", "synchronized", "snapshot", "synchronized"]
            : ["synchronized", "snapshot", "synchronized"],
      );
      // Only the replay's marker certifies a sequence; one that follows a snapshot never does.
      assert.deepEqual(
        items.flatMap((item) =>
          item.kind === "synchronized"
            ? ["throughSequence" in item ? item.throughSequence : null]
            : [],
        ),
        stage === "resume"
          ? [null]
          : scope === "thread"
            ? [null, null]
            : [created!.sequence, null, null],
      );
      const snapshot = items.find((item) => item.kind === "snapshot")!;
      assert.strictEqual(
        "snapshotSequence" in snapshot
          ? snapshot.snapshotSequence
          : snapshot.snapshot.snapshotSequence,
        unreadableSequence,
      );
      if (repeatRecovery) {
        const recovered = items.filter((item) => item.kind === "snapshot").at(-1);
        assert.isDefined(secondUnreadableSequence);
        assert.strictEqual(
          recovered && "snapshot" in recovered ? recovered.snapshot.snapshotSequence : undefined,
          secondUnreadableSequence,
        );
      }
      const strict = yield* store
        .readAgentEvents({
          threadId,
          afterSequence: created!.sequence,
        })
        .pipe(Stream.runCollect, Effect.flip);
      assert.strictEqual(strict._tag, "PersistenceDecodeError");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(ReplayTestLayer, ProjectionStore.layer.pipe(Layer.provide(ReplayTestLayer))),
      ),
    ),
);

const resumeSkipsUnknownTypes = (scope: "thread" | "shell") =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-01-05T00:00:00.000Z";
    const threadId = ThreadId.make("thread:replay");
    const projectId = ProjectId.make("project:replay");
    const project = {
      id: projectId,
      title: "Replay",
      workspaceRoot: "/tmp/replay",
      defaultModelSelection: null,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    } satisfies OrchestrationProjectShell;
    const insert = (version: number, unknown = false) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`replay:${version}`}, ${scope === "thread" ? "thread" : "project"},
          ${scope === "thread" ? threadId : projectId}, ${version},
          ${unknown ? "future.event" : scope === "thread" ? "provider-session.detached" : "project.meta-updated"},
          ${now}, 'server', ${JSON.stringify(
            scope === "thread"
              ? { providerSessionId: "session:replay", detachedAt: now }
              : { projectId, updatedAt: now },
          )}, '{}', 2
        ) RETURNING sequence
      `;
    const [before] = yield* insert(0);
    yield* insert(1, true);
    const [after] = yield* insert(2);
    const [highWater] = yield* insert(3, true);
    const updates = yield* PubSub.unbounded();
    let liveSequence = 0;
    const consume = <A extends { readonly kind: string; readonly sequence?: number }, E, R>(
      stream: Stream.Stream<A, E, R>,
    ) =>
      stream.pipe(
        Stream.tap((item) =>
          Effect.gen(function* () {
            if (item.kind !== "synchronized") return;
            const [live] = yield* insert(4);
            liveSequence = live!.sequence;
            const events = yield* store
              .readApplicationEvents({
                afterSequence: highWater!.sequence,
                throughSequence: liveSequence,
              })
              .pipe(Stream.runCollect);
            yield* store.publishCommitted(events);
          }),
        ),
        Stream.takeUntil((item) => item.sequence === liveSequence),
        Stream.map((item) => ({
          kind: item.kind as string,
          sequence: item.sequence,
          ...("throughSequence" in item ? { throughSequence: item.throughSequence } : {}),
        })),
        Stream.runCollect,
      );
    const subscription = Effect.gen(function* () {
      return scope === "thread"
        ? yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume))
        : yield* subscribeOrchestrationV2Shell({
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume));
    });
    const items = yield* subscription.pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        getShellSnapshot: () => Effect.die("shell resume must not load a full snapshot"),
        listActiveSubagentThreadIds: () => Effect.succeed([]),
        streamStoredEventsFrom: (
          input: Parameters<
            ThreadManagement.ThreadManagementService["Service"]["streamStoredEventsFrom"]
          >[0],
        ) => {
          assert.equal(input?.afterSequence, highWater!.sequence);
          return store
            .streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 })
            .pipe(Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event));
        },
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectService.ProjectService, {
        getShell: () => Effect.succeedSome(project),
      } as unknown as ProjectService.ProjectService["Service"]),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(updates),
      } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      scope === "thread"
        ? ["event", "synchronized", "event"]
        : ["project.updated", "synchronized", "project.updated"],
    );
    assert.deepEqual(
      items.flatMap((item) => (item.sequence === undefined ? [] : [item.sequence])),
      [after!.sequence, liveSequence],
    );
    // The replay's own frames stop short of the high-water, so only the shell marker carries it.
    assert.deepEqual(
      items.flatMap((item) => ("throughSequence" in item ? [item.throughSequence] : [])),
      scope === "shell" ? [highWater!.sequence] : [],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer));

it.effect("thread resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("thread"),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live("shell resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("shell"),
);

it.effect("coalesces streaming replay before synchronization and the live tail", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:streaming-replay");
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (version: number, text: string, streaming: boolean) => sql<{
      sequence: number;
    }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`streaming-replay:${version}`}, 'thread', ${threadId}, ${version}, 'message.updated',
        ${now}, 'server', ${JSON.stringify({
          createdBy: "agent",
          creationSource: "web",
          id: "message:streaming-replay",
          threadId,
          runId: null,
          nodeId: null,
          role: "assistant",
          text,
          attachments: [],
          streaming,
          createdAt: now,
          updatedAt: now,
        })}, '{}', 2
      ) RETURNING sequence
    `;
    yield* insert(0, "H", true);
    yield* insert(1, "He", true);
    const [latest] = yield* insert(2, "Hello", true);
    const [completed] = yield* insert(3, "Hello!", false);
    const items = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap(Stream.runCollect),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        streamStoredEventsFrom: () =>
          Stream.unwrap(
            insert(4, "Next", false).pipe(
              Effect.map(() =>
                store.readAgentEvents({ threadId, afterSequence: completed!.sequence }),
              ),
            ),
          ),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    );
    assert.deepEqual(
      items.map((item) =>
        item.kind === "event"
          ? [item.sequence, item.event.type === "message.updated" ? item.event.payload.text : null]
          : [item.kind],
      ),
      [
        [latest!.sequence, "Hello"],
        [completed!.sequence, "Hello!"],
        ["synchronized"],
        [completed!.sequence + 1, "Next"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell groups read distinct threads once and keep each event's own sequence", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (aggregateKind: "thread" | "project", streamId: string, version: number) =>
      sql<{ sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`shell-group:${streamId}:${version}`}, ${aggregateKind}, ${streamId}, ${version},
        ${aggregateKind === "thread" ? "provider-session.detached" : "project.meta-updated"},
        ${now}, 'server', ${JSON.stringify(
          aggregateKind === "thread"
            ? { providerSessionId: "session:shell-group", detachedAt: now }
            : { projectId: streamId, updatedAt: now },
        )}, '{}', 2
      ) RETURNING sequence
    `.pipe(Effect.map(([row]) => row!.sequence));
    const shell = (id: string, archivedAt: string | null = null) =>
      ({ id: ThreadId.make(id), archivedAt }) as unknown as OrchestrationV2ThreadShell;
    const project = {
      id: ProjectId.make("project:group"),
    } as unknown as OrchestrationProjectShell;

    const after = yield* insert("project", "project:before", 0);
    yield* insert("thread", "thread:active", 0);
    const archived = yield* insert("thread", "thread:archived", 0);
    const projectUpdated = yield* insert("project", project.id, 0);
    const active = yield* insert("thread", "thread:active", 1);
    const missing = yield* insert("thread", "thread:missing", 0);

    const shellReads: Array<ReadonlyArray<string> | undefined> = [];
    let batchFails = false;
    const collect = (afterSequence: number) =>
      subscribeOrchestrationV2Shell({ afterSequence, requestCompletionMarker: true }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.runCollect,
          ),
        ),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          getShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<string> }) =>
            Effect.suspend(() => {
              shellReads.push(options?.threadIds);
              return batchFails
                ? Effect.fail("batch failed")
                : Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: Number.MAX_SAFE_INTEGER,
                    threads: [shell("thread:active")],
                    archivedThreads: [shell("thread:archived", now)],
                  });
            }),
          getThreadShell: (threadId: string) =>
            Effect.sync(() => {
              shellReads.push([`scalar:${threadId}`]);
              return threadId === "thread:missing"
                ? null
                : shell(threadId, threadId === "thread:archived" ? now : null);
            }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(ProjectService.ProjectService, {
          getShell: () => Effect.succeedSome(project),
        } as unknown as ProjectService.ProjectService["Service"]),
        Effect.provideServiceEffect(
          ProjectEnrichment.ProjectEnrichmentService,
          PubSub.unbounded().pipe(
            Effect.map(
              (changes) =>
                ({
                  subscribeChanges: PubSub.subscribe(changes),
                }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
            ),
          ),
        ),
      );

    const collectSummary = (afterSequence: number) =>
      collect(afterSequence).pipe(
        Effect.map((items) =>
          items.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
            item.kind === "thread.updated"
              ? [[item.kind, item.sequence, item.thread.id]]
              : item.kind === "thread.removed"
                ? [[item.kind, item.sequence, item.threadId]]
                : item.kind === "project.updated"
                  ? [[item.kind, item.sequence, item.project.id]]
                  : [],
          ),
        ),
      );
    const expectedGroup = [
      ["thread.removed", archived, "thread:archived"],
      ["project.updated", projectUpdated, project.id],
      ["thread.updated", active, "thread:active"],
      ["thread.removed", missing, "thread:missing"],
    ];

    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [["thread:archived", "thread:active", "thread:missing"]]);

    shellReads.length = 0;
    assert.deepEqual(yield* collectSummary(active), [
      ["thread.removed", missing, "thread:missing"],
    ]);
    assert.deepEqual(shellReads, [["scalar:thread:missing"]]);

    shellReads.length = 0;
    batchFails = true;
    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [
      ["thread:archived", "thread:active", "thread:missing"],
      ["scalar:thread:archived"],
      ["scalar:thread:active"],
      ["scalar:thread:missing"],
    ]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shares each live event item across subscribers and dedupes bodies per subscriber", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shared-live");
    const messageId = MessageId.make("message:shared-live");
    const at = DateTime.makeUnsafe("2026-10-31T00:00:00.000Z");
    const owner = { threadId, runId: null, nodeId: null, createdAt: at, updatedAt: at };
    // DateTime memoizes its formatted parts, so only the plain records are frozen.
    const freeze = <A>(value: A): A => {
      if (typeof value === "object" && value !== null && !DateTime.isDateTime(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    const live: ReadonlyArray<OrchestrationV2StoredEvent> = freeze([
      {
        sequence: 1,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:message"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: messageId,
            role: "assistant",
            text: "Done",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
          },
        },
      },
      {
        sequence: 2,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:reply"),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: TurnItemId.make("item:shared-live:reply"),
            type: "assistant_message",
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: null,
            status: "completed",
            messageId,
            text: "Done",
            streaming: false,
            startedAt: at,
            completedAt: at,
          },
        },
      },
    ] as ReadonlyArray<OrchestrationV2StoredEvent>);
    const stringify = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(JSON, "stringify")),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    // The EventSink hands every subscriber the same projected objects.
    const subscribe = (acceptDedupedBodies: boolean) =>
      subscribeOrchestrationV2Thread({ threadId, afterSequence: 0, acceptDedupedBodies }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          streamStoredEventsFrom: () => Stream.fromIterable(live),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      );
    const [deduped, first, second] = yield* Effect.forEach([true, false, false], subscribe);

    assert.lengthOf(first!, live.length);
    first!.forEach((item, index) => {
      assert.strictEqual(item, second![index]);
      assert.strictEqual(item.kind === "event" && item.event, live[index]!.event);
    });
    assert.strictEqual(deduped![0], first![0]);
    const reply = deduped![1];
    assert.deepInclude(reply?.kind === "event" ? reply.event.payload : undefined, {
      text: "",
      textOmitted: true,
    });
    // The live buffer sizes each shared item once, not once per subscriber.
    assert.lengthOf(
      stringify.mock.calls.filter(([value]) => value?.kind === "event"),
      live.length,
    );

    const providerInstanceId = ProviderInstanceId.make("codex");
    const projection = ProjectionStore.emptyProjection({
      id: EventId.make("event:shared-live:created"),
      type: "thread.created",
      threadId,
      occurredAt: at,
      payload: {
        id: threadId,
        projectId: ProjectId.make("project:shared-live"),
        title: "Recovery snapshot",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const decodeError = domainStreamError(
      threadId,
      new PersistenceDecodeError({ operation: "catch-up", issue: "Unreadable event" }),
    );
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const [replayed] = yield* store.appendAgentEvents({ events: [live[0]!.event] });
    const snapshotSequence = replayed!.sequence + 1;
    const recovered = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 0,
      acceptDedupedBodies: true,
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadSnapshot: () =>
            Effect.succeed({
              schemaVersion: ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence,
              projection,
            }),
          streamStoredEventsFrom: (input) =>
            input?.afterSequence === replayed!.sequence
              ? Stream.fail(decodeError)
              : Stream.make({ ...live[1]!, sequence: snapshotSequence + 1 }),
        }),
      ),
      Effect.flatMap(Stream.runCollect),
    );
    assert.deepEqual(
      recovered.map((item) => item.kind),
      ["event", "snapshot", "event"],
    );
    const recoveredReply = recovered[2];
    assert.deepEqual(recoveredReply?.kind === "event" && recoveredReply.event, live[1]!.event);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell snapshots omit idle children and older settled threads only on request", () =>
  Effect.gen(function* () {
    const shell = (
      id: string,
      parent: string | null,
      activityRunStatus: "running" | null,
      settledDaysAgo: number | null = null,
    ) =>
      ({
        id: ThreadId.make(id),
        projectId: "project",
        archivedAt: null,
        status: activityRunStatus ?? "completed",
        activityRunStatus,
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: [],
        settledOverride: settledDaysAgo === null ? null : "settled",
        settledAt:
          settledDaysAgo === null ? null : DateTime.makeUnsafe(-settledDaysAgo * 86_400_000),
        lineage: {
          parentThreadId: parent === null ? null : ThreadId.make(parent),
          relationshipToParent: parent === null ? null : "subagent",
          rootThreadId: ThreadId.make(parent ?? id),
        },
      }) as unknown as OrchestrationV2ThreadShell;
    const threads = [
      shell("parent", null, null),
      shell("idle", "parent", null),
      shell("live", "parent", "running"),
      ...Array.from({ length: 25 }, (_, index) => shell(`recent-${index}`, null, null, 1)),
      shell("old", null, null, 30),
      shell("remote-parent", null, null, 40),
      shell("remote-child-parent", "parent", null),
    ];
    const firstSnapshot = (input: {
      readonly omitIdleSubagents?: boolean;
      readonly omitOlderSettled?: boolean;
    }) =>
      subscribeOrchestrationV2Shell(input).pipe(
        Effect.flatMap((stream) => stream.pipe(Stream.take(1), Stream.runCollect)),
        Effect.map(([item]) => (item?.kind === "snapshot" ? item.snapshot : null)),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          listActiveShellIndex: () =>
            Effect.succeed(
              threads.map((thread) => ({
                ...thread,
                mayBeLive: thread.activityRunStatus !== null,
                hasRemoteTasks: thread.id.startsWith("remote-"),
              })),
            ),
          readShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<string> }) =>
            Effect.succeed(
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: threads.filter(
                  (thread) => options?.threadIds?.includes(thread.id) ?? true,
                ),
                archivedThreads: [],
              }),
            ),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(ProjectService.ProjectService, {
          getShell: () => Effect.succeedNone,
        } as unknown as ProjectService.ProjectService["Service"]),
        Effect.provideServiceEffect(
          ProjectEnrichment.ProjectEnrichmentService,
          PubSub.unbounded().pipe(
            Effect.map(
              (changes) =>
                ({
                  subscribeChanges: PubSub.subscribe(changes),
                }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
            ),
          ),
        ),
      );

    const recent = threads.slice(3, 28).map((thread) => thread.id);
    const full = yield* firstSnapshot({});
    assert.deepEqual(
      full?.threads.map((thread) => thread.id),
      threads.map((thread) => thread.id),
    );
    assert.isUndefined(full?.olderSettled);
    const withoutChildren = yield* firstSnapshot({ omitIdleSubagents: true });
    assert.deepEqual(
      withoutChildren?.threads.map((thread) => thread.id),
      ["parent", "live", ...recent, "old", "remote-parent", "remote-child-parent"],
    );
    // A linked environment's clients nest its task under its parent, so that parent stays: an
    // older settled thread or an idle subagent.
    const withoutOld = yield* firstSnapshot({ omitIdleSubagents: true, omitOlderSettled: true });
    assert.deepEqual(
      withoutOld?.threads.map((thread) => thread.id),
      ["parent", "live", ...recent, "remote-parent", "remote-child-parent"],
    );
    assert.deepEqual(withoutOld?.olderSettled?.counts, [
      { projectId: ProjectId.make("project"), count: 2 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// Build the production RPC layer; unrelated capabilities fail if this test calls them.
const layerUnusedConfigRpcServices = Layer.mergeAll(
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  ThreadViewers.layer,
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  mockGit({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(PullRequestService.PullRequestService)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
  Layer.mock(VoiceSessionService.VoiceSessionService)({}),
  layerFeatureFlagsTest(),
);

const layerConfigSources = Layer.mergeAll(
  AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  WorkspacePreviewRevisions.layer,
  ServerSettings.layer.pipe(Layer.provide(ServerSecretStore.layer)),
).pipe(
  Layer.provideMerge(Layer.fresh(SqliteTestkit.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(
      ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-config-subscription-test-" }),
    ),
  ),
  Layer.provideMerge(layerNodePlatform),
);

type MountedSession = Pick<LocalAuth.LocalAuthSession, "subject" | "method">;

/** A client socket on the mounted `/ws` route, where only `optionalServices` are present. */
const openMountedSocket = Effect.fnUntraced(function* (
  session: MountedSession,
  optionalServices: Layer.Layer<DrainService.DrainService> | Layer.Layer<never> = Layer.empty,
) {
  const services = Layer.mergeAll(
    layerUnusedConfigRpcServices,
    optionalServices,
    Layer.mock(LocalAuth.LocalAuth)({
      authenticateWebSocket: () =>
        Effect.succeed({ sessionId: AuthSessionId.make("mounted-test"), scopes: [], ...session }),
      awaitSessionInvalidation: () => Effect.never,
    }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: process.cwd(),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(VcsProcess.VcsProcess)({
      run: (input) =>
        Effect.fail(
          new VcsProcessSpawnError({
            operation: input.operation,
            command: input.command,
            cwd: input.cwd,
            cause: "No VCS commands in the mounted fixture",
          }),
        ),
    }),
    FetchHttpClient.layer,
  );
  const context = yield* Layer.build(
    HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, {
          host: "127.0.0.1",
          port: 0,
          websocket: { perMessageDeflate: true },
        }),
      ),
      Layer.provide(services),
      Layer.provide(layerConfigSources),
    ),
  );
  const server = Context.get(context, HttpServer.HttpServer);
  const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
  const socket = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new WebSocket(
          `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
          {
            origin: "t3code://app",
          },
        ),
    ),
    (socket) => Effect.sync(() => socket.terminate()),
  );
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      }),
  );
  return socket;
});

it.live.each([
  { subject: "local-owner", method: "bearer-access-token" },
  { subject: "local-browser", method: "browser-session-cookie" },
] as const)("negotiates compression for $subject sessions", (session) =>
  Effect.gen(function* () {
    const socket = yield* openMountedSocket(session);
    assert.equal(socket.extensions, "permessage-deflate");
  }).pipe(Effect.scoped),
);

it.live.each([{ present: true }, { present: false }])(
  "passes an optional service to the mounted handlers (present: $present)",
  ({ present }) =>
    Effect.gen(function* () {
      const cancelled: ServerDrainState = {
        draining: false,
        requestedAt: null,
        deadlineAt: null,
        stagedRelease: null,
        activeCount: 0,
        blockers: [],
        reason: null,
      };
      const socket = yield* openMountedSocket(
        { subject: "local-owner", method: "browser-session-cookie" },
        present
          ? Layer.mock(DrainService.DrainService)({ cancel: Effect.succeed(cancelled) })
          : Layer.empty,
      );
      const exit = yield* Effect.promise(
        () =>
          new Promise<unknown>((resolve, reject) => {
            socket.once("error", reject);
            socket.on("message", (data) => {
              const frames = [JSON.parse(String(data))].flat();
              const reply = frames.find((frame) => frame._tag === "Exit");
              if (reply !== undefined) resolve(reply.exit);
            });
            socket.send(
              JSON.stringify({
                _tag: "Request",
                id: "1",
                tag: WS_METHODS.systemCancelDrain,
                payload: {},
                headers: [],
              }),
            );
          }),
      );
      assert.deepNestedInclude(
        exit,
        present
          ? { _tag: "Success", value: cancelled }
          : { _tag: "Failure", "cause[0].error._tag": "ServerDrainError" },
      );
    }).pipe(Effect.scoped),
);

it.effect.each([false, true])("buffers config until ACK (overflow: %s)", (overflow) =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const settingsSubscribed = yield* Deferred.make<void>();
    const settingsChanges = settings.subscribeChanges.pipe(
      Effect.tap(() => Deferred.succeed(settingsSubscribed, undefined)),
    );
    const discoveryStarted = yield* Deferred.make<void>();
    const finishDiscovery = yield* Deferred.make<void>();
    const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
    const configRpcServices = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({
        resolveAvailableEditors: () =>
          Deferred.succeed(discoveryStarted, undefined).pipe(
            Effect.andThen(Deferred.await(finishDiscovery)),
            Effect.as([]),
          ),
        resolveFileManagerRevealKind: () => Effect.undefined,
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([]),
        subscribeChanges: Effect.succeed(Stream.never),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("config-test"),
          label: "Config test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: {},
        }),
      }),
      Layer.mock(LocalAuth.LocalAuth)({
        getDescriptor: () =>
          Effect.succeed({
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "config-test-session",
          }),
      }),
      // Signal subscription on either accessor so the test also fails, rather
      // than hangs, against a handler that subscribes after the snapshot.
      Layer.succeed(ServerSettings.ServerSettingsService, {
        ...settings,
        streamChanges: Stream.unwrap(settingsChanges),
        subscribeChanges: settingsChanges,
      }),
    );
    const server = yield* RpcServer.makeNoSerialization(RpcGroup.make(WsSubscribeServerConfigRpc), {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
              discard: true,
            })
          : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("config-test"),
            subject: "local-owner",
            method: "browser-session-cookie",
            scopes: [],
          },
          { secretReferences: true },
        ).pipe(Layer.provide(configRpcServices)),
      ),
    );
    const requestId = RpcMessage.RequestId("config");
    const acknowledge = server.write(0, { _tag: "Ack", requestId });
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeServerConfig,
      payload: {},
      headers: Headers.empty,
    });
    yield* Deferred.await(discoveryStarted);

    if (overflow) {
      for (let i = 0; i < ServerSettings.SETTINGS_CHANGE_CAPACITY; i++) {
        yield* settings.updateSettings({ delegationGuidance: `buffered ${i}` });
      }
    }
    const duringDiscovery = yield* settings.updateSettings({ defaultAutoPull: true });
    yield* Deferred.succeed(finishDiscovery, undefined);
    const snapshot = yield* Queue.take(responses);
    assert.equal(snapshot.type, "snapshot");
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.isFalse(snapshot.config.settings.defaultAutoPull);
    const duringAck = yield* settings.updateSettings({ defaultAutoPull: false });
    yield* acknowledge;
    yield* Deferred.await(settingsSubscribed);

    if (overflow) {
      const resync = yield* Queue.take(responses);
      if (resync.type !== "snapshot") return yield* Effect.die("Expected fresh snapshot");
      assert.deepEqual(
        resync.config.settings,
        ServerSettings.redactServerSettingsForClient(duringAck, { secretReferences: true }),
      );
      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
      return;
    }

    // Later updates expose a dropped buffered event as a value mismatch, not a timeout.
    const latestSettings = yield* settings.updateSettings({
      continueThreadsAfterServerUpdate: false,
    });
    const expectedSettings = [duringDiscovery, duringAck, latestSettings].map((value) =>
      ServerSettings.redactServerSettingsForClient(value, { secretReferences: true }),
    );
    for (let i = 0; i < 3; i++) {
      const event = yield* Queue.take(responses);
      assert.equal(event.type, "settingsUpdated");
      if (event.type !== "settingsUpdated") return yield* Effect.die("Unexpected config event");
      assert.deepEqual(event.payload.settings, expectedSettings.shift());
      yield* acknowledge;
    }
    assert.isEmpty(expectedSettings);
    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect("config clients hear a staged release and a drain without polling for them", () =>
  Effect.gen(function* () {
    const idle: ServerDrainState = {
      draining: false,
      requestedAt: null,
      deadlineAt: null,
      stagedRelease: null,
      activeCount: 0,
      blockers: [],
      reason: null,
    };
    const running = { commitSha: "a".repeat(40), artifactId: "running", serviceManaged: true };
    const status = yield* SubscriptionRef.make<DrainService.DrainStatus>({
      buildInfo: running,
      drainState: idle,
    });
    let reads = 0;
    const read = <Key extends "buildInfo" | "drainState">(key: Key) =>
      SubscriptionRef.get(status).pipe(
        Effect.map((current) => {
          reads++;
          return current[key]!;
        }),
      );
    const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
    const configRpcServices = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(DrainService.DrainService)({
        buildInfo: read("buildInfo"),
        snapshot: read("drainState"),
        changes: SubscriptionRef.changes(status),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([]),
        subscribeChanges: Effect.succeed(Stream.never),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("config-test"),
          label: "Config test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: {},
        }),
      }),
      Layer.mock(LocalAuth.LocalAuth)({
        getDescriptor: () =>
          Effect.succeed({
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "config-test-session",
          }),
      }),
    );
    const server = yield* RpcServer.makeNoSerialization(RpcGroup.make(WsSubscribeServerConfigRpc), {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
              discard: true,
            })
          : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("config-test"),
            subject: "local-owner",
            method: "browser-session-cookie",
            scopes: [],
          },
          { secretReferences: true },
        ).pipe(Layer.provide(configRpcServices)),
      ),
    );
    const requestId = RpcMessage.RequestId("config");
    const nextRelease = Effect.gen(function* () {
      const event = yield* Queue.take(responses);
      yield* server.write(0, { _tag: "Ack", requestId });
      if (event.type !== "snapshot") return yield* Effect.die("Expected a config snapshot");
      return { buildInfo: event.config.buildInfo, drainState: event.config.drainState };
    });
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeServerConfig,
      payload: {},
      headers: Headers.empty,
    });
    assert.deepEqual(yield* nextRelease, { buildInfo: running, drainState: idle });

    const initialReads = reads;
    yield* TestClock.adjust("1 minute");
    assert.equal(reads, initialReads);
    assert.equal(yield* Queue.size(responses), 0);

    // The clock never moves again: each change is pushed, not found by a later sample.
    const staged = { ...running, stagedCommitSha: "b".repeat(40), stagedArtifactId: "staged" };
    yield* SubscriptionRef.set(status, { buildInfo: staged, drainState: idle });
    assert.deepEqual(yield* nextRelease, { buildInfo: staged, drainState: idle });
    const draining = { ...idle, draining: true, requestedAt: "2026-12-30T00:00:00.000Z" };
    yield* SubscriptionRef.set(status, { buildInfo: staged, drainState: draining });
    assert.deepEqual(yield* nextRelease, { buildInfo: staged, drainState: draining });
    assert.equal(reads, initialReads);
    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect("on-demand clients get provider config without workspace snapshots", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const snapshotFor = (cwd: string, checkedAt: string) => ({
      cwd,
      checkedAt,
      slashCommands: [{ name: `${cwd.slice(1)}-command` }],
      skills: [],
    });
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-25T00:00:00.000Z",
      models: [],
      slashCommands: [{ name: "machine-command", description: "A machine command" }],
      skills: [
        {
          name: "machine-skill",
          description: "Machine skill",
          path: "/skills/machine-skill",
          enabled: true,
        },
      ],
      workspaceSnapshots: [
        snapshotFor("/a", "2026-10-25T00:00:00.000Z"),
        snapshotFor("/b", "2026-10-25T00:00:00.000Z"),
      ],
    };
    let scansCwd = true;
    let registryProviders: ReadonlyArray<ServerProvider> = [provider];
    const providerChanges = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
    const providerSubscribed = yield* Deferred.make<void>();
    const pulled = yield* Queue.unbounded<void>();
    const responses = yield* Queue.unbounded<unknown>();
    const configRpcServices = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.sync(() => registryProviders),
        subscribeChanges: PubSub.subscribe(providerChanges).pipe(
          Effect.tap(() => Deferred.succeed(providerSubscribed, undefined)),
          Effect.map((subscription) =>
            Stream.fromSubscription(subscription).pipe(
              Stream.tap(() => Queue.offer(pulled, undefined)),
            ),
          ),
        ),
        refresh: () => Effect.sync(() => registryProviders),
        refreshWorkspaceSnapshot: () => Effect.sync(() => registryProviders),
      }),
      Layer.mock(ProjectService.ProjectService)({
        workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.sync(() => [
          (scansCwd
            ? { instanceId, snapshotForCwd: () => Effect.die("unused") }
            : { instanceId }) as never,
        ]),
        getInstance: () =>
          Effect.sync(
            () =>
              (scansCwd
                ? { instanceId, snapshotForCwd: () => Effect.die("unused") }
                : { instanceId }) as never,
          ),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("config-test"),
          label: "Config test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: {},
        }),
      }),
      Layer.mock(LocalAuth.LocalAuth)({
        getDescriptor: () =>
          Effect.succeed({
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "config-test-session",
          }),
      }),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(WsSubscribeServerConfigRpc, WsServerRefreshProvidersRpc),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(response.values, (value) => Queue.offer(responses, value), {
                discard: true,
              })
            : response._tag === "Exit" && response.exit._tag === "Success"
              ? Queue.offer(responses, response.exit.value)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("config-test"),
            subject: "local-owner",
            method: "browser-session-cookie",
            scopes: [],
          },
          { secretReferences: true },
        ).pipe(Layer.provide(configRpcServices)),
      ),
    );
    const configRequest = RpcMessage.RequestId("config");
    yield* server.write(0, {
      _tag: "Request",
      id: configRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: { workspaceSnapshotsOnDemand: true, providerCatalogsOnDemand: true },
      headers: Headers.empty,
    });
    const snapshot = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.isUndefined(snapshot.config.providers[0]?.workspaceSnapshots);
    // The cwd snapshot the client fetches carries the catalog, so only command names are sent.
    assert.deepEqual(snapshot.config.providers[0]?.slashCommands, [{ name: "machine-command" }]);
    assert.deepEqual(snapshot.config.providers[0]?.skills, [
      { name: "machine-skill", path: "/skills/machine-skill", enabled: true },
    ]);
    assert.isTrue(yield* Deferred.isDone(providerSubscribed));
    registryProviders = [{ ...provider, status: "warning" }];
    yield* PubSub.publish(providerChanges, registryProviders);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const duringSnapshot = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (duringSnapshot.type !== "providerStatuses")
      return yield* Effect.die("Expected provider update");
    assert.equal(duringSnapshot.payload.providers[0]?.status, "warning");
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });

    // A rescan that only touches a snapshot sends nothing; the next real change does.
    yield* PubSub.publish(providerChanges, [
      {
        ...provider,
        status: "warning",
        workspaceSnapshots: [snapshotFor("/a", "2026-10-25T00:05:00.000Z")],
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    // Late /usage-limits discovery still reaches the client, so it refetches its cwd snapshot.
    yield* PubSub.publish(providerChanges, [
      {
        ...provider,
        status: "warning",
        slashCommands: [...provider.slashCommands, USAGE_LIMITS_COMMAND],
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const update = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (update.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.equal(update.payload.providers[0]?.status, "warning");
    assert.isUndefined(update.payload.providers[0]?.workspaceSnapshots);
    assert.deepEqual(update.payload.providers[0]?.slashCommands, [
      { name: "machine-command" },
      { name: USAGE_LIMITS_COMMAND.name },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });
    // A replacement that cannot scan a cwd sends its full machine catalog.
    scansCwd = false;
    yield* PubSub.publish(providerChanges, [{ ...provider, status: "warning" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const replaced = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (replaced.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.deepEqual(replaced.payload.providers[0]?.slashCommands, provider.slashCommands);
    assert.deepEqual(replaced.payload.providers[0]?.skills, provider.skills);

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: "/b", workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(
      refreshed.providers.map((entry) => [entry.workspaceSnapshots, entry.slashCommands]),
      [[[snapshotFor("/b", "2026-10-25T00:00:00.000Z")], []]],
    );
    // A failed scan still gives a client without the machine catalog its commands.
    scansCwd = true;
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-failed-scan"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/c",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
      },
      headers: Headers.empty,
    });
    const fallback = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(fallback.providers[0]?.workspaceSnapshots, [
      {
        cwd: "/c",
        checkedAt: provider.checkedAt,
        slashCommands: provider.slashCommands,
        slashCommandsPending: true,
        skills: provider.skills,
      },
    ]);
    yield* server.write(0, { _tag: "Interrupt", requestId: configRequest, interruptors: [] });

    // A client that takes digests and deltas, against a catalog of over 200 KB.
    const heavy: ServerProvider = {
      ...provider,
      usageLimits: { checkedAt: provider.checkedAt, windows: [] },
      slashCommands: Array.from({ length: 250 }, (_, index) => ({
        name: `command-${index}`,
        description: "d".repeat(400),
      })),
      skills: Array.from({ length: 200 }, (_, index) => ({
        name: `skill-${index}`,
        description: "d".repeat(500),
        path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
        enabled: true,
      })),
    };
    let serializations = 0;
    Object.defineProperty(heavy.skills, "toJSON", {
      value: () => {
        serializations++;
        return [...heavy.skills];
      },
    });
    registryProviders = [heavy];
    const lightRequest = RpcMessage.RequestId("light-config");
    yield* server.write(0, {
      _tag: "Request",
      id: lightRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: {
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        usageLimitsCommand: true,
        providerCatalogDigests: true,
        providerStatusDeltas: true,
      },
      headers: Headers.empty,
    });
    const light = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (light.type !== "snapshot") return yield* Effect.die("Missing light snapshot");
    const digest = light.config.providers[0]?.catalogDigest;
    assert.isString(digest);
    assert.deepEqual(
      [light.config.providers[0]?.slashCommands, light.config.providers[0]?.skills],
      [[], []],
    );
    // Budget for the first config a phone decodes: the catalog stays out of it.
    assert.isBelow(JSON.stringify(light.config.providers).length, 1024);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A health check sends the provider without the lists the client already holds.
    yield* PubSub.publish(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:10:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const delta = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    assert.equal(serializations, 1);
    if (delta.type !== "providerStatusDeltas") return yield* Effect.die("Expected provider deltas");
    assert.deepEqual(
      delta.payload.providers.map((entry) => [
        entry.checkedAt,
        entry.catalogDigest,
        entry.models,
        entry.slashCommands,
        entry.skills,
      ]),
      [["2026-10-25T00:10:00.000Z", digest, undefined, undefined, undefined]],
    );
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A changed description changes the digest, so the client loads the lists again.
    yield* PubSub.publish(providerChanges, [
      {
        ...heavy,
        checkedAt: "2026-10-25T00:20:00.000Z",
        skills: heavy.skills.map((skill, index) =>
          index === 0 ? { ...skill, description: "changed" } : skill,
        ),
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const redescribed = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (redescribed.type !== "providerStatusDeltas") {
      return yield* Effect.die("Expected provider deltas");
    }
    assert.notEqual(redescribed.payload.providers[0]?.catalogDigest, digest);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A caller that only waits for a machine refresh gets no provider list back.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-omitted"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { workspaceSnapshotsOnDemand: true, omitProviders: true },
      headers: Headers.empty,
    });
    assert.deepEqual(yield* Queue.take(responses), { providers: [] });

    // The cwd snapshot brings the lists the digest stands for, under the same digest.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-machine-catalog"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/b",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        omitProviders: true,
        usageLimitsCommand: true,
        machineCatalog: true,
      },
      headers: Headers.empty,
    });
    const loaded = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.equal(loaded.providers[0]?.catalogDigest, digest);
    assert.equal(loaded.providers[0]?.slashCommands.at(-1)?.name, USAGE_LIMITS_COMMAND.name);
    assert.equal(serializations, 1);
    assert.deepEqual(loaded.providers[0]?.slashCommands[0], { name: "command-0" });
    assert.deepEqual(loaded.providers[0]?.skills[0], {
      name: "skill-0",
      path: "/home/user/.claude/skills/skill-0/SKILL.md",
      enabled: true,
    });
    assert.lengthOf(loaded.providers[0]?.workspaceSnapshots ?? [], 1);
    yield* server.write(0, { _tag: "Interrupt", requestId: lightRequest, interruptors: [] });
  }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect("config snapshots, provider deltas, and refreshes carry dashboard readings", () =>
  Effect.gen(function* () {
    // A saved native DeepSeek instance is the only one that can own the dashboard's balance.
    yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
      providerInstances: {
        [ProviderInstanceId.make("deepseek")]: { driver: ProviderDriverKind.make("deepseek") },
      },
    });
    const providerRow = (instanceId: string, driver: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-13T17:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    });
    const reading = (usedPercent: number): DashboardUsageCache.DashboardUsageSnapshot => ({
      grok: {
        checkedAt: "2026-12-13T17:50:00.000Z",
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent }],
      },
      deepseek: {
        balance: usedPercent / 10,
        currency: "USD",
        checkedAt: "2026-12-13T17:50:00.000Z",
        spentToday: 0,
        since: "2026-12-12T23:00:00.000Z",
      },
    });
    const grok = providerRow("grok", "grok");
    const codex = providerRow("codex", "codex");
    const deepseek = providerRow("deepseek", "deepseek");
    let registryProviders: ReadonlyArray<ServerProvider> = [codex, grok, deepseek];
    let dashboard = reading(10);
    const providerChanges = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
    const dashboardChanges = yield* PubSub.unbounded<DashboardUsageCache.DashboardUsageSnapshot>();
    const pulled = yield* Queue.unbounded<void>();
    const responses = yield* Queue.unbounded<unknown>();
    const configRpcServices = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.sync(() => registryProviders),
        subscribeChanges: PubSub.subscribe(providerChanges).pipe(
          Effect.map((subscription) =>
            Stream.fromSubscription(subscription).pipe(
              Stream.tap(() => Queue.offer(pulled, undefined)),
            ),
          ),
        ),
        refresh: () => Effect.sync(() => registryProviders),
      }),
      Layer.mock(DashboardUsageCache.DashboardUsageCache)({
        read: Effect.sync(() => dashboard),
        subscribeChanges: PubSub.subscribe(dashboardChanges).pipe(
          Effect.map((subscription) =>
            Stream.fromSubscription(subscription).pipe(
              Stream.tap(() => Queue.offer(pulled, undefined)),
            ),
          ),
        ),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("config-test"),
          label: "Config test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: {},
        }),
      }),
      Layer.mock(LocalAuth.LocalAuth)({
        getDescriptor: () =>
          Effect.succeed({
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "config-test-session",
          }),
      }),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(WsSubscribeServerConfigRpc, WsServerRefreshProvidersRpc),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(response.values, (value) => Queue.offer(responses, value), {
                discard: true,
              })
            : response._tag === "Exit" && response.exit._tag === "Success"
              ? Queue.offer(responses, response.exit.value)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("config-test"),
            subject: "local-owner",
            method: "browser-session-cookie",
            scopes: [],
          },
          { secretReferences: true },
        ).pipe(Layer.provide(configRpcServices)),
      ),
    );
    const usedPercent = (providers: ReadonlyArray<{ readonly dashboardUsageLimits?: unknown }>) =>
      providers.map(
        (provider) =>
          (provider as Pick<ServerProvider, "dashboardUsageLimits">).dashboardUsageLimits
            ?.windows[0]?.usedPercent,
      );
    const balances = (providers: ReadonlyArray<{ readonly dashboardBalance?: unknown }>) =>
      providers.map((provider) => {
        const balance = (provider as Pick<ServerProvider, "dashboardBalance">).dashboardBalance;
        return balance === undefined ? undefined : [balance.balance, balance.spentToday];
      });
    const configRequest = RpcMessage.RequestId("dashboard-config");
    yield* server.write(0, {
      _tag: "Request",
      id: configRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: { providerStatusDeltas: true },
      headers: Headers.empty,
    });
    const snapshot = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.deepEqual(usedPercent(snapshot.config.providers), [undefined, 10, undefined]);
    assert.deepEqual(balances(snapshot.config.providers), [undefined, undefined, [1, 0]]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });

    // A dashboard change republishes the registry's rows with the new reading.
    yield* PubSub.publish(dashboardChanges, reading(25));
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const changed = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (changed.type !== "providerStatusDeltas") return yield* Effect.die("Expected deltas");
    assert.deepEqual(usedPercent(changed.payload.providers), [undefined, 25, undefined]);
    assert.deepEqual(balances(changed.payload.providers), [undefined, undefined, [2.5, 0]]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });

    // A provider check keeps the latest reading on its row.
    registryProviders = [codex, { ...grok, checkedAt: "2026-12-13T17:55:00.000Z" }, deepseek];
    yield* PubSub.publish(providerChanges, registryProviders);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const checked = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (checked.type !== "providerStatusDeltas") return yield* Effect.die("Expected deltas");
    assert.deepEqual(usedPercent(checked.payload.providers), [undefined, 25, undefined]);
    assert.deepEqual(balances(checked.payload.providers), [undefined, undefined, [2.5, 0]]);
    assert.equal(checked.payload.providers[1]?.checkedAt, "2026-12-13T17:55:00.000Z");

    // A manual refresh rereads the cache for its reply.
    dashboard = reading(40);
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("dashboard-refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {},
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(usedPercent(refreshed.providers), [undefined, 40, undefined]);
    assert.deepEqual(balances(refreshed.providers), [undefined, undefined, [4, 0]]);
    assert.isUndefined(refreshed.providers[1]?.usageLimits);
    assert.isUndefined(refreshed.providers[2]?.usageLimits);
    yield* server.write(0, { _tag: "Interrupt", requestId: configRequest, interruptors: [] });
  }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect("a missing thread worktree gets its project's skills in the cwd snapshot", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfigModule.ServerConfig;
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const projectId = ProjectId.make("project:skills");
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-missing-worktree-project-",
    });
    const skillPath = path.join(workspaceRoot, ".claude", "skills", "finalize", "SKILL.md");
    yield* fileSystem.makeDirectory(path.dirname(skillPath), { recursive: true });
    yield* fileSystem.writeFileString(skillPath, "---\nname: finalize\n---\n");
    // Removed with `git worktree remove`; only the next turn start recreates it.
    const worktreePath = path.join(serverConfig.worktreesDir, "proj", "t3-6f94fb95");
    const thread = {
      id: ThreadId.make("thread:worktree"),
      projectId,
      archivedAt: null,
      worktreePath,
      branch: "t3/reply-ok",
    } as unknown as OrchestrationV2ThreadShell;
    const project = {
      id: projectId,
      title: "proj",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-11-07T00:00:00.000Z",
      updatedAt: "2026-11-07T00:00:00.000Z",
    } satisfies OrchestrationProjectShell;
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-07T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    // Like Claude's probe: project skills come from the scanned cwd, and a missing cwd is final.
    const scan = (cwd: string) =>
      fileSystem.exists(path.join(cwd, ".claude", "skills", "finalize", "SKILL.md")).pipe(
        Effect.orDie,
        Effect.map((found) => ({
          cwd,
          checkedAt: "2026-11-07T00:00:00.000Z",
          slashCommands: [],
          slashCommandsPending: false,
          skills: found
            ? [{ name: "finalize", path: path.join(cwd, ".claude/skills/finalize"), enabled: true }]
            : [],
        })),
      );
    const responses = yield* Queue.unbounded<unknown>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([provider]),
        refreshWorkspaceSnapshot: (input) =>
          Effect.map(scan(input.scanCwd ?? input.cwd), (snapshot) => [
            { ...provider, workspaceSnapshots: [{ ...snapshot, cwd: input.cwd }] },
          ]),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.succeed([]),
        getInstance: () => Effect.succeed({ instanceId, snapshotForCwd: scan } as never),
      }),
      Layer.effect(ProjectService.ProjectService, ProjectService.make).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              readShellSnapshot: (options) =>
                Effect.succeed(
                  Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: 0,
                    threads: [thread].filter(
                      (candidate) =>
                        options?.worktreePath === undefined ||
                        candidate.worktreePath === options.worktreePath,
                    ),
                    archivedThreads: [],
                  } as never),
                ),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome(project as never),
            }),
            Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
            Layer.mock(WorkspacePaths.WorkspacePaths)({}),
            Layer.mock(EventSink.EventSinkV2)({}),
            IdAllocator.layer,
            Layer.mock(ThreadCommandExecutor.ThreadCommandExecutor)({}),
          ),
        ),
      ),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(LocalAuth.LocalAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(WsServerRefreshProvidersRpc),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Exit" && response.exit._tag === "Success"
            ? Queue.offer(responses, response.exit.value)
            : response._tag === "Exit"
              ? Queue.offer(responses, response.exit)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("worktree-skills-test"),
            subject: "local-owner",
            method: "browser-session-cookie",
            scopes: [],
          },
          { secretReferences: true },
        ).pipe(Layer.provide(services)),
      ),
    );

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: worktreePath, workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    const snapshot = refreshed.providers[0]?.workspaceSnapshots?.find(
      (candidate) => candidate.cwd === worktreePath,
    );
    assert.deepEqual(
      snapshot?.skills?.map((skill) => skill.name),
      ["finalize"],
      "the thread's removed worktree should list the project's skills",
    );
  }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

// Pruned history cannot be replayed: a cursor below the boundary must resync from a snapshot,
// or, for a shell client that loads it over HTTP, be told to without the server building one.
it.effect.each([
  { scope: "thread", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: true },
] as const)(
  "$scope resume from a cursor below the pruned boundary (HTTP fallback: $httpSnapshotFallback)",
  ({ scope, httpSnapshotFallback }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:pruned");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`pruned:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:pruned", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      const subscription = Effect.gen(function* () {
        const items: ReadonlyArray<unknown> =
          scope === "thread"
            ? yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence }),
              )
            : yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Shell({
                  afterSequence: first!.sequence,
                  ...(httpSnapshotFallback ? { httpSnapshotFallback: true as const } : {}),
                }),
              );
        return items;
      });
      const exit = yield* subscription.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.die("replay"),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
      );
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        httpSnapshotFallback ? [{ kind: "snapshot-required" }] : "snapshot",
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("thread resume replays a deleted thread's deletion and nothing recorded before it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-13T00:00:00.000Z";
    const threadId = ThreadId.make("thread:deleted-resume");
    const insert = (version: number, type: string, payload: object) => sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`deleted-resume:${version}`}, 'thread', ${threadId}, ${version}, ${type},
        ${now}, 'server', ${JSON.stringify(payload)}, '{}', 2
      )
    `;
    const detached = { providerSessionId: "session:deleted-resume", detachedAt: now };
    yield* insert(0, "provider-session.detached", detached);
    yield* insert(1, "provider-session.detached", detached);
    yield* insert(2, "thread.deleted", {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "project:deleted-resume",
      title: "Deleted",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "default" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: now,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    });

    const items = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: 0 }).pipe(
      Effect.flatMap(Stream.runCollect),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        streamStoredEventsFrom: () => Stream.empty,
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    );
    assert.deepEqual(
      Array.from(items).map((item) => item.kind === "event" && item.event.type),
      ["thread.deleted"],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A prune pass can delete replayed rows after the boundary check; the read must not be trusted.
it.effect.each(["thread", "shell"] as const)(
  "%s resume loads a snapshot when pruning advances during the replay read",
  (scope) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:prune-race");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`prune-race:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:race", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);

      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      let gated = false;
      const gateReplayRead: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        // The paged replay read (readApplicationRows), not the stats or high-water queries.
        if (!gated && /^\s*SELECT\s+sequence,\s+event_id,/.test(query)) {
          gated = true;
          return Deferred.succeed(readStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRead)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };
      const subscription = Effect.gen(function* () {
        const stream =
          scope === "thread"
            ? yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence })
            : yield* subscribeOrchestrationV2Shell({ afterSequence: first!.sequence });
        return stream;
      }).pipe(
        Effect.provideService(Statement.CurrentTransformer, gateReplayRead),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
        Effect.forkChild,
      );
      const fiber = yield* subscription;
      yield* Deferred.await(readStarted);
      // A pass publishes its boundary, then deletes the rows it covers.
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      yield* sql`DELETE FROM orchestration_events WHERE sequence = ${second!.sequence}`;
      yield* Deferred.succeed(releaseRead, undefined);
      const exit = yield* Fiber.join(fiber);
      assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, "snapshot");
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A cursor at the high-water missed nothing, even below the boundary; resuming must not resend
// a snapshot. The shell cases are a client that just loaded the HTTP snapshot of a pruned
// database: it gets the marker, and the project identities only when it does not name them.
it.effect.each([
  { scope: "thread", knowsIdentities: false, isRepository: true, kinds: ["synchronized"] },
  {
    scope: "shell",
    knowsIdentities: false,
    isRepository: true,
    kinds: ["snapshot", "synchronized"],
  },
  { scope: "shell", knowsIdentities: true, isRepository: true, kinds: ["synchronized"] },
  // The client keeps a cached identity over an absent one, so "resolved to none" still goes out.
  {
    scope: "shell",
    knowsIdentities: true,
    isRepository: false,
    kinds: ["snapshot", "synchronized"],
  },
] as const)(
  "$scope resume at its own high-water below the pruned boundary skips the snapshot (knows identities: $knowsIdentities, repository: $isRepository)",
  ({ scope, knowsIdentities, isRepository, kinds }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:idle");
      const [last] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'idle:0', 'thread', ${threadId}, 0, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:idle", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${last!.sequence + 10}, ${now})
      `;
      const identity = isRepository
        ? ({
            canonicalKey: "github.com/t3/idle",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:t3/idle",
            },
          } as const)
        : null;
      const project = {
        id: ProjectId.make("project:idle"),
        title: "Idle",
        workspaceRoot: "/tmp/idle",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
      } satisfies OrchestrationProjectShell;
      const threadSqlQueries: Array<string> = [];
      const recordThreadSql: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        threadSqlQueries.push(query);
        return Effect.succeed(statement);
      };
      const subscription = Effect.gen(function* () {
        if (scope === "thread") {
          const stream = yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: last!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.provideService(Statement.CurrentTransformer, recordThreadSql));
          return yield* stream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.map((item) => item.kind),
            Stream.runCollect,
          );
        }
        const stream = yield* subscribeOrchestrationV2Shell({
          afterSequence: last!.sequence,
          requestCompletionMarker: true,
          ...(knowsIdentities
            ? {
                knownProjectIdentities: projectIdentitiesDigest([
                  { ...project, repositoryIdentity: identity },
                ]),
              }
            : {}),
        });
        return yield* stream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.map((item) => item.kind),
          Stream.runCollect,
        );
      });
      const exit = yield* subscription.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          streamStoredEventsFrom: () => Stream.empty,
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([project]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
          getAvailable: () =>
            Effect.succeed({
              repositoryIdentity: identity,
              faviconPath: null,
              repositoryIdentityResolved: true,
            }),
        } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
      );
      // A snapshot load dies with "snapshot", so success means the resume replayed nothing.
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        kinds,
      );
      if (scope === "thread") {
        // Only latestAgentSequence runs; pruned-boundary, stats, and replay reads are all skipped.
        assert.equal(threadSqlQueries.length, 1);
      }
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// The tail reads on the client's first pull, which a stalled client can delay past retention. The
// pass can also land inside that pull, right before the shell tail subscribes.
it.effect.each([
  { scope: "thread", prunes: "before the pull", httpSnapshotFallback: false },
  { scope: "shell", prunes: "before the pull", httpSnapshotFallback: false },
  { scope: "shell", prunes: "before the pull", httpSnapshotFallback: true },
  { scope: "shell", prunes: "before subscribing", httpSnapshotFallback: false },
  { scope: "shell", prunes: "before subscribing", httpSnapshotFallback: true },
] as const)(
  "$scope tail resyncs when retention pruned what it had yet to read $prunes (HTTP fallback: $httpSnapshotFallback)",
  ({ scope, prunes, httpSnapshotFallback }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const eventSink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:pruned-tail");
      const write = (id: string, title: string) =>
        eventSink.write({
          events: [
            testEvents.threadCreated({
              id,
              occurredAt: now,
              payload: threadFixture({
                id: threadId,
                projectId: ProjectId.make("project:pruned-tail"),
                title,
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
                createdAt: now,
              }),
            }),
          ],
        });
      const [created] = yield* write("event:pruned-tail:0", "Before");
      const subscription = {
        afterSequence: created!.sequence,
        requestCompletionMarker: true,
      } as const;
      let keptSequence: number | undefined;
      const prune = Effect.gen(function* () {
        if (keptSequence !== undefined) return;
        const [missed] = yield* write("event:pruned-tail:1", "Missed");
        const [kept] = yield* write("event:pruned-tail:2", "Kept");
        keptSequence = kept!.sequence;
        yield* sql`
          INSERT INTO orchestration_v2_projection_metadata (
            projection_name, schema_version, last_sequence, updated_at
          ) VALUES (
            ${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${missed!.sequence},
            ${DateTime.formatIso(now)}
          )
        `;
        yield* sql`DELETE FROM orchestration_events WHERE sequence = ${missed!.sequence}`;
      });
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const collect = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
        Effect.gen(function* () {
          if (prunes === "before the pull") yield* prune;
          return Array.from(
            yield* stream.pipe(Stream.take(httpSnapshotFallback ? 2 : 3), Stream.runCollect),
          );
        });
      const items = yield* Effect.gen(function* () {
        return scope === "thread"
          ? yield* collect(yield* subscribeOrchestrationV2Thread({ threadId, ...subscription }))
          : yield* collect(
              yield* subscribeOrchestrationV2Shell({
                ...subscription,
                ...(httpSnapshotFallback ? { httpSnapshotFallback } : {}),
              }),
            );
      }).pipe(
        Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, {
          ...store,
          streamProjectedApplicationEvents: (input) =>
            Stream.unwrap(
              prune.pipe(Effect.orDie, Effect.as(store.streamProjectedApplicationEvents(input))),
            ),
        }),
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            listActiveSubagentThreadIds: () => Effect.succeed([]),
            listActiveShellIndex: () => Effect.succeed([]),
            readShellSnapshot: (options) =>
              projections.readShellSnapshot(options).pipe(
                Effect.map((decode) => decode.pipe(Effect.orDie)),
                Effect.orDie,
              ),
            getThreadSnapshot: (id) => projections.getThreadSnapshot(id).pipe(Effect.orDie),
            streamStoredEventsFrom: (input) =>
              eventSink
                .stream({ ...input, bounded: true })
                .pipe(
                  Stream.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
                ),
          }),
        ),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
      );
      assert.deepEqual(
        items.map((item) => item.kind),
        httpSnapshotFallback
          ? ["synchronized", "snapshot-required"]
          : ["synchronized", "snapshot", "synchronized"],
      );
      const snapshot = items.find((item) => item.kind === "snapshot");
      if (snapshot === undefined) return;
      assert.equal(
        "snapshot" in snapshot
          ? snapshot.snapshot.snapshotSequence
          : "snapshotSequence" in snapshot
            ? snapshot.snapshotSequence
            : undefined,
        keptSequence,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        EventSinkTestkit.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(EventStoreTestkit.layer, ProjectionStore.layer).pipe(
              Layer.provideMerge(ReplayTestLayer),
            ),
          ),
        ),
      ),
    ),
);

it.effect("shell snapshots carry the defaults a project's hobotnica.json sets", () =>
  Effect.gen(function* () {
    const now = "2026-12-30T00:00:00.000Z";
    const project = (id: string) =>
      ({
        id: ProjectId.make(id),
        title: id,
        workspaceRoot: `/tmp/${id}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
      }) satisfies OrchestrationProjectShell;
    const first = yield* subscribeOrchestrationV2Shell({}).pipe(
      Effect.flatMap(Stream.runHead),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        listActiveShellIndex: () => Effect.succeed([]),
        readShellSnapshot: () =>
          Effect.succeed(
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: [],
              archivedThreads: [],
            }),
          ),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([project("configured"), project("pending")]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(
        ProjectService.ProjectService,
        {} as ProjectService.ProjectService["Service"],
      ),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        getAvailable: (workspaceRoot: string) =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
            ...(workspaceRoot === "/tmp/configured"
              ? {
                  fileDefaultInteractionMode: "plan" as const,
                  fileDefaultThreadEnvMode: "worktree" as const,
                }
              : {}),
          }),
      } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    const item = Option.getOrThrow(first);
    if (item.kind !== "snapshot") return yield* Effect.die("Expected a shell snapshot");
    const [configured, pending] = item.snapshot.projects;
    assert.deepInclude(configured, {
      fileDefaultInteractionMode: "plan",
      fileDefaultThreadEnvMode: "worktree",
    });
    // Absent until the file was read, so the client can tell "not known yet" from "not set".
    assert.notProperty(pending, "fileDefaultThreadEnvMode");
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);
