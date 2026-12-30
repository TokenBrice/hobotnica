import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { AgentScope } from "@hobotnica/shared/AgentScope";
import * as KeyedLock from "../lib/KeyedLock.ts";
import {
  type OrchestrationV2ProviderThread,
  ProviderSessionId,
  type ThreadId,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { providerSessionsTotal, withMetrics } from "../observability/Metrics.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as EventSink from "./EventSink.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as SubagentActivityHub from "./SubagentActivityHub.ts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { makeMcpCredentials } from "./providerSession/mcpCredentials.ts";
import { makeSubscribers } from "./providerSession/subscribers.ts";
import { makeReleaseRecords } from "./providerSession/releaseRecords.ts";
import {
  cancelIdleFiber,
  logReleaseFailure,
  makeSessionLifetime,
  UNLOAD_THREAD_TIMEOUT_MS,
  withActivityError,
} from "./providerSession/sessionLifetime.ts";
import { makeSessionRuntime } from "./providerSession/sessionRuntime.ts";
import { makeSessionEventPump } from "./providerSession/sessionEventPump.ts";
import {
  ProviderSessionCloseError,
  ProviderSessionLookupError,
  ProviderSessionOpenError,
  ProviderSessionReleaseError,
  providerThreadLoadKey,
  sessionKey,
  threadAttachmentKey,
  type LiveSessionEntry,
  type ProviderSessionEventSignal,
  type ProviderSessionManagerV2LayerOptions,
  type ProviderSessionManagerV2Shape,
} from "./providerSession/sessionTypes.ts";
export { ProviderSessionManagerV2Error } from "./providerSession/sessionTypes.ts";

const WORKING_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export class ProviderSessionManagerV2 extends Context.Service<
  ProviderSessionManagerV2,
  ProviderSessionManagerV2Shape
>()("hobotnica/orchestration-v2/ProviderSessionManager/ProviderSessionManagerV2") {}

export const layerWithOptions = (
  options: ProviderSessionManagerV2LayerOptions = {},
): Layer.Layer<
  ProviderSessionManagerV2,
  never,
  | CommandOutputHub.CommandOutputHub
  | EventSink.EventSinkV2
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | McpSessionRegistry.McpSessionRegistry
  | ProjectionStore.ProjectionStoreV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProviderInstallationGate.ProviderInstallationGate
> =>
  Layer.effect(
    ProviderSessionManagerV2,
    Effect.gen(function* () {
      const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      /** Unreadable settings must preserve explicit browser-access opt-outs. */
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
      const eventSink = yield* EventSink.EventSinkV2;
      const commandOutput = yield* CommandOutputHub.CommandOutputHub;
      const subagentActivityHub = Option.getOrUndefined(
        yield* Effect.serviceOption(SubagentActivityHub.SubagentActivityHub),
      );
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const pullRequests = yield* Effect.serviceOption(PullRequestService);
      const agentScope = yield* AgentScope;
      const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
      const layerScope = yield* Effect.scope;
      const shutdownSignal = { received: false };
      const onShutdownSignal = () => {
        shutdownSignal.received = true;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGINT", onShutdownSignal);
          process.on("SIGTERM", onShutdownSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGINT", onShutdownSignal);
            process.off("SIGTERM", onShutdownSignal);
          }),
      );
      const sessions = yield* Ref.make(new Map<string, LiveSessionEntry>());
      // Retry per released entry; reusing ids must not lose cleanup for earlier threads.
      const releaseRecordRetries = yield* FiberSet.make();
      const sessionOpen = yield* KeyedLock.make<ProviderSessionId>();
      const statusLock = yield* KeyedLock.make<ProviderSessionId>();
      const threadAttachment = yield* KeyedLock.make<string>();
      const credentials = yield* makeMcpCredentials({
        options,
        registry,
        mcpSessionRegistry,
        mcpSessions,
        serverSettings,
        projectService,
        projectionStore,
        pullRequests,
      });
      const subscribers = yield* makeSubscribers;
      const records = makeReleaseRecords({
        eventSink,
        idAllocator,
        projectionStore,
        sessions,
        sessionOpen,
        statusLock,
        releaseRecordRetries,
      });
      const lifetime = makeSessionLifetime({
        options,
        projectionStore,
        sessions,
        layerScope,
        threadAttachment,
        credentials,
        subscribers,
        records,
      });
      const { ensureThreadAttached, decorateRuntime } = makeSessionRuntime({
        sessions,
        threadAttachment,
        credentials,
        subscribers,
        records,
        lifetime,
      });
      const { startEventPump } = makeSessionEventPump({
        commandOutput,
        subagentActivityHub,
        providerEventIngestor,
        projectionStore,
        layerScope,
        sessions,
        shutdownSignal,
        subscribers,
        records,
        lifetime,
      });
      const { prepareMcpSession, dropMcpCredentialReservation, clearMcpSession } = credentials;
      const { writeProviderSessionEvents } = records;
      const {
        closeScopeWithin,
        releaseEntry,
        flushOutput,
        releaseUnlessBusy,
        scheduleIdleRelease,
        touchActivity,
      } = lifetime;

      // Shutdown must fit the launcher's 5 s deadline with up to 15 sessions.
      const sessionScopes = yield* Scope.make("parallel");
      const shutdown = Effect.gen(function* () {
        const activeSessions = [...(yield* Ref.get(sessions)).values()];
        yield* Effect.forEach(
          activeSessions,
          (entry) =>
            releaseEntry({
              providerSessionId: entry.runtime.providerSessionId,
              reason: "server_shutdown",
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.shutdown-release-failed", {
                  providerSessionId: entry.runtime.providerSessionId,
                  cause,
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.withSpan("ProviderSessionManager.shutdown"));
      yield* Effect.addFinalizer(() =>
        shutdown.pipe(
          Effect.ensuring(closeScopeWithin(sessionScopes, { reason: "server_shutdown" })),
        ),
      );

      return ProviderSessionManagerV2.of({
        shutdown,
        open: (input) =>
          sessionOpen.withLock(
            input.providerSessionId,
            Effect.gen(function* () {
              const cwd = input.runtimePolicy.cwd;
              if (cwd !== null) {
                const workspaceIsDirectory = yield* fileSystem.stat(cwd).pipe(
                  Effect.map((stat) => stat.type === "Directory"),
                  Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
                );
                if (!workspaceIsDirectory) {
                  return yield* new ProviderWorkspaceMissingError({
                    threadId: input.threadId,
                    cwd,
                  });
                }
              }
              const key = sessionKey(input.providerSessionId);
              const reusable = (yield* Ref.get(sessions)).get(key);
              if (
                reusable !== undefined &&
                !reusable.supportsMultipleProviderThreads &&
                reusable.openedWorkspaceAccess !== input.runtimePolicy.workspaceAccess
              ) {
                // A turn must never run under the other access, so this fails rather than reuse.
                const stillWorking =
                  reusable.busyTurns.size > 0 ||
                  (reusable.runtime.hasPendingBackgroundWork === undefined
                    ? false
                    : yield* reusable.runtime.hasPendingBackgroundWork.pipe(
                        Effect.catchCause(() => Effect.succeed(true)),
                      ));
                if (stillWorking) {
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: input.providerSessionId,
                    cause:
                      "The read-only session is still working. Wait for its background work to finish, then send again.",
                  });
                }
                yield* releaseEntry({
                  providerSessionId: input.providerSessionId,
                  reason: "idle_timeout",
                  detail: "Workspace access changed; reopening the provider session.",
                }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderSessionOpenError({
                        instanceId: input.modelSelection.instanceId,
                        providerSessionId: input.providerSessionId,
                        cause,
                      }),
                  ),
                );
              }
              const existing = (yield* Ref.get(sessions)).get(key);
              if (existing !== undefined) {
                const attached = existing.attachedThreadIds.has(input.threadId);
                if (!attached && !existing.supportsMultipleProviderThreads) {
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: input.providerSessionId,
                    cause: `Provider ${existing.runtime.driver} does not support attaching multiple app threads to one session.`,
                  });
                }
                if (!attached) yield* agentScope.clear(input.threadId);
                yield* ensureThreadAttached({
                  providerSessionId: input.providerSessionId,
                  threadId: input.threadId,
                  providerInstanceId: existing.runtime.instanceId,
                });
                yield* touchActivity(input.providerSessionId);
                const live = (yield* Ref.get(sessions)).get(key);
                if (live?.runtime === existing.runtime) return existing.exposedRuntime;
                // The session was released before the attachment could hold it. Reopen below.
              }

              const adapter = yield* registry.get(input.modelSelection.instanceId).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause,
                    }),
                ),
              );
              const prepared = yield* prepareMcpSession(
                input.threadId,
                input.modelSelection.instanceId,
                input.runtimePolicy.workspaceAccess,
              );
              const mcpCredentialId = prepared.mcpCredentialId;
              let reservationDropped = mcpCredentialId === undefined;
              const dropReservation = Effect.sync(() => {
                if (!reservationDropped && mcpCredentialId !== undefined) {
                  reservationDropped = true;
                  dropMcpCredentialReservation(input.threadId, mcpCredentialId);
                }
              });
              let committed = false;
              let sessionScope: Scope.Closeable | undefined;
              const { runtime, exposedRuntime, entry, sessionClosed } = yield* Effect.gen(
                function* () {
                  const scope = yield* Scope.fork(sessionScopes);
                  sessionScope = scope;
                  // Added before the adapter's finalizers so it runs after them: the pump drains shutdown events first.
                  const sessionClosed = yield* Deferred.make<void>();
                  yield* Scope.addFinalizer(scope, Deferred.done(sessionClosed, Exit.void));
                  yield* agentScope.clear(input.threadId);
                  const runtime = yield* installationGate
                    .execute(
                      input.modelSelection.instanceId,
                      adapter.openSession({
                        threadId: input.threadId,
                        providerSessionId: input.providerSessionId,
                        modelSelection: input.modelSelection,
                        runtimePolicy: input.runtimePolicy,
                        ...(input.resumeFromSession === undefined
                          ? {}
                          : { resumeFromSession: input.resumeFromSession }),
                        ...(input.initialNativeThreadId === undefined
                          ? {}
                          : { initialNativeThreadId: input.initialNativeThreadId }),
                        ...(input.requireInitialNativeThread === true
                          ? { requireInitialNativeThread: true }
                          : {}),
                        ...(input.initialProviderItemIdentityVersion === undefined
                          ? {}
                          : {
                              initialProviderItemIdentityVersion:
                                input.initialProviderItemIdentityVersion,
                            }),
                      }),
                    )
                    .pipe(
                      Effect.provideService(Scope.Scope, scope),
                      Effect.mapError(
                        (cause) =>
                          new ProviderSessionOpenError({
                            instanceId: input.modelSelection.instanceId,
                            providerSessionId: input.providerSessionId,
                            cause,
                          }),
                      ),
                      withMetrics({
                        counter: providerSessionsTotal,
                        attributes: { provider: adapter.driver, operation: "open" },
                      }),
                    );
                  const eventSubscribers = yield* Ref.make<
                    ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
                  >(new Map());
                  const exposedRuntime = decorateRuntime(runtime, eventSubscribers);
                  const entry: LiveSessionEntry = {
                    attachedThreadIds: new Set([input.threadId]),
                    loadedProviderThreadKeyByThread: new Map(),
                    openedWorkspaceAccess: input.runtimePolicy.workspaceAccess,
                    mcpCredentialIdByThread:
                      mcpCredentialId === undefined
                        ? new Map()
                        : new Map([[input.threadId, mcpCredentialId]]),
                    supportsMultipleProviderThreads:
                      runtime.providerSession.capabilities.sessions
                        .supportsMultipleProviderThreadsPerSession,
                    runtime,
                    exposedRuntime,
                    eventSubscribers,
                    requestEventPermit: yield* Semaphore.make(1),
                    scope,
                    idleGeneration: 0,
                    busyTurns: new Set(),
                    idleFiber: null,
                    pinnedSinceMs: null,
                    idleThreadUnloads: new Map(),
                  };
                  yield* Effect.uninterruptible(
                    Ref.update(sessions, (current) => {
                      const updated = new Map(current);
                      updated.set(key, entry);
                      return updated;
                    }).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          committed = true;
                        }),
                      ),
                    ),
                  );
                  return { runtime, exposedRuntime, entry, sessionClosed };
                },
              ).pipe(
                // Always release the reservation on exit, and bound scope close on uncommitted failure.
                Effect.ensuring(
                  dropReservation.pipe(
                    Effect.andThen(
                      Effect.suspend(() => {
                        if (committed) return Effect.void;
                        const cleanupScope = sessionScope;
                        return (
                          prepared.issued
                            ? clearMcpSession(input.threadId, mcpCredentialId)
                            : Effect.void
                        ).pipe(
                          Effect.ensuring(
                            cleanupScope === undefined
                              ? Effect.void
                              : closeScopeWithin(cleanupScope, {
                                  providerSessionId: input.providerSessionId,
                                  reason: "open_failed",
                                }),
                          ),
                        );
                      }),
                    ),
                  ),
                ),
              );
              yield* withActivityError(
                input.providerSessionId,
                writeProviderSessionEvents({
                  runtime,
                  threadIds: [input.threadId],
                  type: "provider-session.attached",
                  payload: runtime.providerSession,
                }),
              ).pipe(
                // Release on interruption too; no event pump or idle timer exists to clean up yet.
                Effect.onError((cause) =>
                  releaseEntry(
                    Cause.hasInterruptsOnly(cause)
                      ? {
                          providerSessionId: input.providerSessionId,
                          reason: "manual_shutdown",
                          detail: "The provider session start was interrupted.",
                        }
                      : {
                          providerSessionId: input.providerSessionId,
                          reason: "runtime_error",
                          detail: "Failed to persist the provider-session attachment.",
                        },
                  ).pipe(logReleaseFailure(input.providerSessionId)),
                ),
              );
              yield* startEventPump(entry, sessionClosed);
              yield* scheduleIdleRelease(input.providerSessionId);
              return exposedRuntime;
            }),
          ),
        isLive: (providerSessionId) =>
          Ref.get(sessions).pipe(
            Effect.map((current) => current.has(sessionKey(providerSessionId))),
          ),
        get: Effect.fn("ProviderSessionManager.get")(
          function* (providerSessionId) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (entry === undefined) {
              return Option.none<ProviderAdapter.ProviderAdapterV2SessionRuntime>();
            }
            yield* touchActivity(providerSessionId);
            return Option.some(entry.exposedRuntime);
          },
          (effect, providerSessionId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionLookupError({
                    providerSessionId,
                    cause,
                  }),
              ),
            ),
        ),
        close: (providerSessionId) =>
          releaseEntry({ providerSessionId, reason: "manual_shutdown" }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionCloseError({
                  providerSessionId,
                  cause,
                }),
            ),
          ),
        release: releaseEntry,
        flushOutput,
        releaseUnlessBusy,
        otherWorkingThreads: Effect.fn("ProviderSessionManager.otherWorkingThreads")(
          function* (input) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            if (entry === undefined || !entry.supportsMultipleProviderThreads) return [];
            return yield* Effect.filter(
              [...entry.attachedThreadIds].filter((threadId) => threadId !== input.threadId),
              (threadId) =>
                // Runs, not the shell's activeRunId: the shell omits silent runs such as idle
                // compaction. Background work outlives its run and still needs the process.
                Effect.zipWith(
                  projectionStore.getThreadRecords(threadId, ["runs"]),
                  projectionStore.getThreadShell(threadId),
                  ({ runs }, shell) =>
                    runs.some((run) => WORKING_RUN_STATUSES.has(run.status)) ||
                    (shell?.pendingBackgroundTasks?.length ?? 0) > 0,
                ).pipe(
                  // An unreadable thread may still be working; never kill it unseen.
                  Effect.orElseSucceed(() => true),
                ),
            );
          },
        ),
        detach: Effect.fn("ProviderSessionManager.detach")(
          function* (input) {
            type DetachRemovalResult =
              | { readonly kind: "absent" | "mode_mismatch" | "not_attached" }
              | {
                  readonly kind: "detached";
                  readonly entry: LiveSessionEntry;
                  readonly idleUnloadFibers: ReadonlyArray<Fiber.Fiber<void, never>>;
                };
            const key = sessionKey(input.providerSessionId);
            const removeThreadFromSession = (expectMultipleProviderThreads: boolean) =>
              Ref.modify(
                sessions,
                (current): readonly [DetachRemovalResult, Map<string, LiveSessionEntry>] => {
                  const entry = current.get(key);
                  if (entry === undefined) {
                    return [{ kind: "absent" }, current] as const;
                  }
                  if (entry.supportsMultipleProviderThreads !== expectMultipleProviderThreads) {
                    return [{ kind: "mode_mismatch" }, current] as const;
                  }
                  if (!entry.attachedThreadIds.has(input.threadId)) {
                    return [{ kind: "not_attached" }, current] as const;
                  }
                  const attachedThreadIds = new Set(entry.attachedThreadIds);
                  attachedThreadIds.delete(input.threadId);
                  const loadedProviderThreadKeyByThread = new Map(
                    entry.loadedProviderThreadKeyByThread,
                  );
                  loadedProviderThreadKeyByThread.delete(input.threadId);
                  const mcpCredentialIdByThread =
                    input.revokeMcpCredential === true
                      ? (() => {
                          const pruned = new Map(entry.mcpCredentialIdByThread);
                          pruned.delete(input.threadId);
                          return pruned;
                        })()
                      : entry.mcpCredentialIdByThread;
                  const idleThreadUnloads = new Map(entry.idleThreadUnloads);
                  const idleUnloadFibers: Array<Fiber.Fiber<void, never>> = [];
                  for (const [providerThreadId, pending] of entry.idleThreadUnloads) {
                    if (pending.threadId !== input.threadId) continue;
                    idleThreadUnloads.delete(providerThreadId);
                    if (pending.fiber !== null) idleUnloadFibers.push(pending.fiber);
                  }
                  const updatedEntry = {
                    ...entry,
                    attachedThreadIds,
                    loadedProviderThreadKeyByThread,
                    mcpCredentialIdByThread,
                    idleThreadUnloads,
                  };
                  const updated = new Map(current);
                  updated.set(key, updatedEntry);
                  return [
                    {
                      kind: "detached",
                      entry: updatedEntry,
                      idleUnloadFibers,
                    },
                    updated,
                  ] as const;
                },
              );

            const unloadProviderThread = Effect.fnUntraced(function* (
              detachedEntry: LiveSessionEntry,
              providerThread: OrchestrationV2ProviderThread,
              ownerThreadId: ThreadId,
            ) {
              const unloadThread = detachedEntry.exposedRuntime.unloadThread;
              if (unloadThread === undefined) return;
              const entry = (yield* Ref.get(sessions)).get(key);
              if (
                entry?.runtime !== detachedEntry.runtime ||
                entry.attachedThreadIds.has(ownerThreadId)
              ) {
                return;
              }
              yield* unloadThread({ providerThread }).pipe(
                Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.detach-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: ownerThreadId,
                    providerThreadId: providerThread.id,
                    cause,
                  }),
                ),
              );
            });

            const detachSingleThread = () =>
              sessionOpen.withLock(
                input.providerSessionId,
                Effect.gen(function* () {
                  const result = yield* removeThreadFromSession(false);
                  if (result.kind === "mode_mismatch") return "retry_multi" as const;
                  if (result.kind === "detached") {
                    yield* Effect.forEach(result.idleUnloadFibers, cancelIdleFiber, {
                      discard: true,
                    });
                  }
                  // Plain detaches preserve credentials held by live shared providers across workspace handoffs.
                  if (input.revokeMcpCredential === true) {
                    yield* clearMcpSession(input.threadId);
                  }
                  if (result.kind !== "detached") {
                    return "done" as const;
                  }
                  if (result.entry.attachedThreadIds.size === 0) {
                    yield* releaseEntry({
                      providerSessionId: input.providerSessionId,
                      reason: "manual_shutdown",
                      ...(input.detail === undefined ? {} : { detail: input.detail }),
                      detachedThreadId: input.threadId,
                    });
                    return "done" as const;
                  }
                  yield* scheduleIdleRelease(input.providerSessionId);
                  return "done" as const;
                }),
              );

            const detachMultiThread = Effect.fnUntraced(function* () {
              const currentEntry = (yield* Ref.get(sessions)).get(key);
              if (currentEntry === undefined || !currentEntry.supportsMultipleProviderThreads) {
                return "retry_single" as const;
              }
              let detachedProviderThreads: ReadonlyArray<OrchestrationV2ProviderThread> = [];
              const projection = yield* Effect.option(
                projectionStore.getThreadRecords(
                  input.threadId,
                  ["providerThreads", "providerTurns"],
                  { runningProviderTurnsOnly: true },
                ),
              );
              if (Option.isSome(projection)) {
                const providerThreads = new Map(
                  projection.value.providerThreads
                    .filter((thread) => thread.providerSessionId === input.providerSessionId)
                    .map((thread) => [thread.id, thread] as const),
                );
                detachedProviderThreads = [...providerThreads.values()];
                const activeTurns = projection.value.providerTurns.filter(
                  (turn) => turn.status === "running" && providerThreads.has(turn.providerThreadId),
                );
                yield* Effect.forEach(
                  activeTurns,
                  (turn) =>
                    currentEntry.exposedRuntime
                      .interruptTurn({
                        providerThread: providerThreads.get(turn.providerThreadId)!,
                        providerTurnId: turn.id,
                      })
                      .pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning(
                            "orchestration-v2.driver-session.detach-interrupt-failed",
                            {
                              providerSessionId: input.providerSessionId,
                              threadId: input.threadId,
                              providerTurnId: turn.id,
                              cause,
                            },
                          ),
                        ),
                      ),
                  { concurrency: 1, discard: true },
                );
              }

              // Serialize removal, credential clearing, and self-thread unload with ensureThreadAttached.
              const outcome = yield* threadAttachment.withLock(
                threadAttachmentKey({
                  providerSessionId: input.providerSessionId,
                  threadId: input.threadId,
                }),
                Effect.gen(function* () {
                  const result = yield* removeThreadFromSession(true);
                  if (result.kind === "mode_mismatch") return { kind: "retry_single" as const };
                  if (result.kind === "detached") {
                    yield* Effect.forEach(result.idleUnloadFibers, cancelIdleFiber, {
                      discard: true,
                    });
                  }
                  // Plain detaches preserve credentials held by live shared providers across workspace handoffs.
                  if (input.revokeMcpCredential === true) {
                    yield* clearMcpSession(input.threadId);
                  }
                  if (result.kind !== "detached") {
                    return { kind: "done" as const };
                  }
                  for (const providerThread of detachedProviderThreads) {
                    if (providerThread.nativeThreadRef === null) continue;
                    const ownerThreadId = providerThread.appThreadId ?? input.threadId;
                    if (ownerThreadId !== input.threadId) continue;
                    yield* unloadProviderThread(result.entry, providerThread, ownerThreadId);
                  }
                  return { kind: "detached" as const, entry: result.entry };
                }),
              );

              if (outcome.kind === "retry_single") return "retry_single" as const;
              if (outcome.kind === "done") return "done" as const;

              // The projection includes native children owned by other app threads;
              // lock each owner so an attached child stays loaded and later attaches wait.
              for (const providerThread of detachedProviderThreads) {
                if (providerThread.nativeThreadRef === null) continue;
                const ownerThreadId = providerThread.appThreadId ?? input.threadId;
                if (ownerThreadId === input.threadId) continue;
                yield* threadAttachment.withLock(
                  threadAttachmentKey({
                    providerSessionId: input.providerSessionId,
                    threadId: ownerThreadId,
                  }),
                  unloadProviderThread(outcome.entry, providerThread, ownerThreadId),
                );
              }
              yield* scheduleIdleRelease(input.providerSessionId);
              return "done" as const;
            });

            const initialEntry = (yield* Ref.get(sessions)).get(key);
            if (initialEntry?.supportsMultipleProviderThreads === true) {
              const first = yield* detachMultiThread();
              if (first === "retry_single") {
                yield* detachSingleThread();
              }
            } else {
              const first = yield* detachSingleThread();
              if (first === "retry_multi") {
                yield* detachMultiThread();
              }
            }
          },
          (effect, input) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.fail(
                  new ProviderSessionReleaseError({
                    providerSessionId: input.providerSessionId,
                    reason: "manual_shutdown",
                    cause,
                  }),
                ),
              ),
            ),
        ),
        forgetLoadedProviderThread: (input) =>
          Ref.update(sessions, (current) => {
            const key = sessionKey(input.providerSessionId);
            const entry = current.get(key);
            // Only the matching load: a different key belongs to a later load of this thread.
            if (
              entry === undefined ||
              entry.loadedProviderThreadKeyByThread.get(input.threadId) !==
                providerThreadLoadKey({ ...input, runtime: entry.runtime })
            ) {
              return current;
            }
            const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
            loadedProviderThreadKeyByThread.delete(input.threadId);
            return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
          }),
      } satisfies ProviderSessionManagerV2Shape);
    }),
  );

export const layer = layerWithOptions();
