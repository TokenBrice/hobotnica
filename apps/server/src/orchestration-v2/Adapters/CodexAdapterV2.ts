import { revertCodexThread } from "../../provider/CodexThreadRevert.ts";
import { historyResponseItems } from "@hobotnica/provider-core/server/handoffBudget";
import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import { codexTimeZone } from "../../provider/codexUsageLimits.ts";
import {
  parseGoalCommand,
  type CodexSettings,
  type ThreadId,
  type OrchestrationV2ProviderThread,
} from "@hobotnica/contracts";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import * as Option from "effect/Option";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SpawnWorker from "../../process/SpawnWorker.ts";
import { ServerConfig } from "../../config.ts";
import { expandHomePath } from "@hobotnica/provider-core/server/pathExpansion";
import {
  codexHomeLaunchArgs,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  type CodexHomeLayout,
} from "../../provider/Drivers/CodexHomeLayout.ts";
import { mergeProviderInstanceEnvironment } from "@hobotnica/provider-core/server/instanceEnvironment";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { ProviderAdapterDriverCreateError } from "@hobotnica/provider-core/server/adapterDriver";
import type { ProviderDriverCreateInput } from "@hobotnica/provider-core/server/driver";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  CODEX_DRIVER_KIND as CODEX_PROVIDER,
  CodexProviderCapabilitiesV2,
} from "./codexIdentity.ts";
import { codexSelectionTransition } from "./codexTurnStart.ts";
import {
  toProtocolError,
  CodexAppServerClientFactory,
  layerAppServerClientFactoryWithSpawn,
} from "./codexAppServer.ts";
import { resolveCodexForkBoundary, readCodexThreadHistoryMetadata } from "./codexRollback.ts";
import type {
  CodexAdapterV2Options,
  ActiveCodexTurnContext,
  CodexSteerUpdate,
} from "./CodexAdapterV2.types.ts";
import {
  CODEX_APP_SERVER_REQUEST_DEADLINE,
  isCodexActiveWriterError,
  CODEX_THREAD_IN_USE_MESSAGE,
} from "./CodexAdapterV2.failures.ts";
import { getNativeThreadId, decodeCodexResumeMetadata } from "./CodexAdapterV2.protocol.ts";
import { isDescendantCodexTurn } from "./CodexAdapterV2.items.ts";
import {
  makeCodexThreads,
  codexThreadLoadParams,
  canReuseCodexContextUsage,
  normalizeCodexThreadLoadModelSelection,
  providerThreadFromCodexThread,
  codexTimestamp,
  holdsChiefOfStaffInstructions,
  withChiefOfStaffInstructions,
} from "./CodexAdapterV2.threads.ts";
import {
  makeCodexOps,
  makeCodexStartupContext,
  makeCodexSessionState,
  type CodexSessionContext,
} from "./CodexAdapterV2.session.ts";
import { makeCodexStartup } from "./CodexAdapterV2.startup.ts";
import { makeCodexTurnRegistry } from "./CodexAdapterV2.turnRegistry.ts";
import { makeCodexSessionEvents } from "./CodexAdapterV2.sessionEvents.ts";
import { makeCodexInputArtifacts } from "./CodexAdapterV2.inputArtifacts.ts";
import { makeCodexUsage } from "./CodexAdapterV2.usage.ts";
import { makeCodexCommands } from "./CodexAdapterV2.commands.ts";
import { makeCodexSubagents } from "./CodexAdapterV2.subagents.ts";
import { makeCodexText } from "./CodexAdapterV2.text.ts";
import { makeCodexImages } from "./CodexAdapterV2.images.ts";
import { makeCodexItemArtifacts } from "./CodexAdapterV2.itemArtifacts.ts";
import { makeCodexPlans } from "./CodexAdapterV2.plans.ts";
import { makeCodexRequests } from "./CodexAdapterV2.requests.ts";
import { makeCodexRootHolds } from "./CodexAdapterV2.rootHolds.ts";
import { makeCodexFinalize } from "./CodexAdapterV2.finalize.ts";
import { makeCodexGoals } from "./CodexAdapterV2.goals.ts";
import { makeCodexRuntime } from "./CodexAdapterV2.runtime.ts";
import { makeCodexNotifications } from "./CodexAdapterV2.notifications.ts";

// Threads on a Codex instance share one native app-server process.
const CODEX_DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS = 32;

export const layerAppServerClientFactory = layerAppServerClientFactoryWithSpawn(
  (command, args, options) => {
    // The worker exposes the pipe and forwards the native write callback.
    const child = SpawnWorker.spawnPiped(command, args, options);
    child.killsTree = false; // The scoped spawner owns process-group cleanup.
    return child;
  },
);

export type CodexAdapterV2DriverEnv =
  | CodexAppServerClientFactory
  | Digest.Digest
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ServerConfig;

export const createCodexAdapterV2 = Effect.fn("CodexAdapterV2.createCodexAdapterV2")(function* (
  { instanceId, environment, enabled, config }: ProviderDriverCreateInput<CodexSettings>,
  hooks: Pick<
    CodexAdapterV2Options,
    "onUsageLimits" | "resolveRuntime" | "compatibility" | "models"
  > & {
    readonly preparedHome?: { readonly layout: CodexHomeLayout; readonly settings: CodexSettings };
  } = {},
) {
  const host = yield* Effect.serviceOption(ProviderHost.ProviderHost);
  const backgroundCompaction = Option.isNone(host)
    ? Effect.succeed(false)
    : host.value.settings.get.pipe(
        Effect.map((settings) => settings.backgroundCompactionEnabled === true),
        Effect.orElseSucceed(() => false),
      );
  const clientFactory = yield* CodexAppServerClientFactory;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostEnvironment = yield* HostProcess.Environment;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const serverConfig = yield* ServerConfig;
  const homeLayout = hooks.preparedHome?.layout ?? (yield* resolveCodexHomeLayout(config));
  if (hooks.preparedHome === undefined) {
    yield* materializeCodexShadowHome(homeLayout).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: CODEX_PROVIDER,
            instanceId,
            detail: "Failed to materialize the Codex shadow home.",
            cause,
          }),
      ),
    );
  }
  const settings =
    hooks.preparedHome?.settings ??
    ({
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      homePath: homeLayout.effectiveHomePath ?? "",
      launchArgs: codexHomeLaunchArgs(yield* Path.Path, homeLayout, config.launchArgs),
    } satisfies CodexSettings);

  const mergedEnvironment = yield* mergeProviderInstanceEnvironment(environment, hostEnvironment);
  return yield* makeCodexAdapterV2({
    instanceId,
    settings,
    environment: mergedEnvironment,
    clientFactory,
    digest,
    fileSystem,
    idAllocator,
    serverConfig,
    continuationRequests,
    backgroundCompaction,
    ...hooks,
  });
});

export const makeCodexAdapterV2 = Effect.fn("makeCodexAdapterV2")(function* (
  adapterOptions: CodexAdapterV2Options,
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  // The elicitation handler shows Hobotnica's own requests and passes on the person's answer to each.
  yield* mcpSessions.showsApprovalRequests(adapterOptions.instanceId);
  const readMcpSession = (threadId: ThreadId | null) =>
    threadId === null ? Effect.undefined : mcpSessions.read(threadId);
  const { clientFactory, idAllocator } = adapterOptions;

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: adapterOptions.instanceId,
    driver: CODEX_PROVIDER,
    checksVersionAtHandshake: adapterOptions.compatibility !== undefined,
    maxConcurrentDelegatedSessions:
      adapterOptions.settings.maxConcurrentDelegatedSessions ??
      CODEX_DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS,
    getCapabilities: Effect.fn("CodexAdapterV2.getCapabilities")(function () {
      return Effect.succeed(CodexProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("CodexAdapterV2.planSelectionTransition")(function ({
      current,
      target,
    }) {
      return Effect.succeed(codexSelectionTransition(current.model, target.model));
    }),
    openSession: Effect.fn("CodexAdapterV2.openSession")(
      function* (input) {
        const scope = yield* Scope.Scope;
        const resolvedRuntime =
          adapterOptions.resolveRuntime === undefined
            ? undefined
            : yield* adapterOptions.resolveRuntime.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterOpenSessionError({
                      driver: CODEX_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      cause,
                    }),
                ),
              );
        const client = yield* clientFactory.open({
          instanceId: adapterOptions.instanceId,
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
          runtimePolicy: input.runtimePolicy,
          settings: resolvedRuntime?.config ?? adapterOptions.settings,
          environment: resolvedRuntime?.environment ?? adapterOptions.environment,
        });
        const codexZone = codexTimeZone(resolvedRuntime?.environment ?? adapterOptions.environment);

        const adapter = { adapterOptions, client, codexZone, mcpSessions, readMcpSession, scope };
        const startup = yield* makeCodexStartupContext(adapter, input);
        const { ops, registerOps } = makeCodexOps();
        registerOps(makeCodexStartup(startup));

        // A failed open is discarded, so the next turn spawns the updated binary.
        if (adapterOptions.compatibility !== undefined) yield* ops.ensureInitialized;
        // LIFO cleanup interrupts the watcher before the scope closes the client.
        yield* client.awaitTermination.pipe(
          Effect.catch((cause) =>
            ops.retireAppServer(
              cause,
              adapterOptions.endEventsOnCleanExit === true &&
                cause._tag === "CodexAppServerProcessExitedError" &&
                cause.code === 0,
            ),
          ),
          Effect.forkScoped,
        );

        const state = yield* makeCodexSessionState(startup);
        const ctx: CodexSessionContext = {
          ...startup,
          state,
          ops,
        };
        registerOps(makeCodexInputArtifacts(ctx));
        registerOps(makeCodexUsage(ctx));
        registerOps(makeCodexThreads(ctx));
        registerOps(makeCodexImages(ctx));
        registerOps(makeCodexRootHolds(ctx));
        registerOps(makeCodexSessionEvents(ctx));
        registerOps(makeCodexTurnRegistry(ctx));
        registerOps(makeCodexCommands(ctx));
        registerOps(makeCodexSubagents(ctx));
        registerOps(yield* makeCodexText(ctx));
        registerOps(makeCodexItemArtifacts(ctx));
        registerOps(yield* makeCodexPlans(ctx));
        registerOps(makeCodexRequests(ctx));
        registerOps(makeCodexFinalize(ctx));
        registerOps(makeCodexGoals(ctx));
        registerOps(makeCodexRuntime(ctx));
        registerOps(makeCodexNotifications(ctx));

        // The app-server is live. Every handler's operations must exist before it can run.
        yield* client.handleServerNotification("item/agentMessage/delta", ops.onAgentMessageDelta);
        yield* client.handleServerNotification(
          "item/commandExecution/outputDelta",
          ops.onCommandOutputDelta,
        );
        yield* client.handleServerNotification(
          "item/reasoning/summaryTextDelta",
          ops.onReasoningSummaryDelta,
        );
        yield* client.handleServerNotification(
          "item/reasoning/textDelta",
          ops.onReasoningTextDelta,
        );
        yield* client.handleServerNotification("item/plan/delta", ops.onPlanDelta);
        yield* client.handleServerNotification("turn/plan/updated", ops.onPlanUpdated);
        yield* client.handleServerNotification(
          "account/rateLimits/updated",
          ops.onRateLimitsUpdated,
        );
        yield* client.handleServerNotification(
          "thread/tokenUsage/updated",
          ops.onTokenUsageUpdated,
        );
        yield* client.handleServerNotification(
          "thread/settings/updated",
          ops.onThreadSettingsUpdated,
        );
        yield* client.handleServerNotification("model/rerouted", ops.onModelRerouted);
        yield* client.handleServerNotification(
          "mcpServer/startupStatus/updated",
          ops.onMcpStartupStatusUpdated,
        );
        yield* client.handleServerNotification("hook/completed", ops.onHookCompleted);
        yield* client.handleServerNotification("turn/started", ops.onTurnStarted);
        yield* client.handleServerNotification("thread/goal/updated", ops.onGoalUpdated);
        yield* client.handleServerNotification("thread/goal/cleared", ops.onGoalCleared);
        yield* client.handleServerNotification("error", ops.onError);
        yield* client.handleServerNotification("thread/closed", ops.onThreadClosed);
        yield* client.handleServerNotification("item/started", ops.onItemStarted);
        yield* client.handleServerNotification("item/completed", ops.onItemCompleted);
        yield* client.handleServerRequest(
          "item/commandExecution/requestApproval",
          ops.onCommandApproval,
        );
        yield* client.handleServerRequest(
          "item/fileChange/requestApproval",
          ops.onFileChangeApproval,
        );
        yield* client.handleServerRequest(
          "item/permissions/requestApproval",
          ops.onPermissionsApproval,
        );
        yield* client.handleServerRequest("mcpServer/elicitation/request", ops.onMcpElicitation);
        yield* client.handleServerRequest("execCommandApproval", ops.onLegacyCommandApproval);
        yield* client.handleServerRequest("applyPatchApproval", ops.onLegacyPatchApproval);
        yield* client.handleServerRequest("item/tool/requestUserInput", ops.onUserInputRequest);
        yield* client.handleServerNotification("turn/completed", ops.onTurnCompleted);

        const {
          session,
          events,
          runningCommandItemsByTurn,
          runningDynamicToolsByTurn,
          imageTurns,
          subagentThreads,
          activeTurns,
          settledTurns,
          appThreadByNativeThread,
          rootProviderThreads,
          goalUpdatesHeld,
          goalsPausedForWake,
          goalsByNativeThread,
          capacityContinuations,
          additionalContextByThread,
          sessionApprovals,
          interruptingNativeTurns,
        } = state;
        const backgroundCompaction = adapterOptions.backgroundCompaction ?? Effect.succeed(false);
        const models = adapterOptions.models ?? Effect.succeed([]);
        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: adapterOptions.instanceId,
          driver: CODEX_PROVIDER,
          providerSessionId: input.providerSessionId,
          // Turn start republishes this record, so it carries the step MCP startup is still on.
          get providerSession() {
            return ops.withStartupPhase(session);
          },
          events: Stream.fromEffectRepeat(Queue.take(events)),
          canReuseContextUsage: canReuseCodexContextUsage,
          normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
          // Exec sessions, background terminals and subagents all live in the app-server process.
          backgroundTasksEndWithProcess: true,
          // Idle release can beat delayed subagent resumes: Codex reports them completed between turns with no resume-expected signal.
          hasPendingBackgroundWork: Effect.gen(function* () {
            for (const items of (yield* Ref.get(runningCommandItemsByTurn)).values()) {
              if (items.size > 0) {
                return true;
              }
            }
            for (const items of (yield* Ref.get(runningDynamicToolsByTurn)).values()) {
              if (items.size > 0) {
                return true;
              }
            }
            for (const state of imageTurns.values()) {
              if (state.running.size > 0 || state.saved.size > 0) return true;
            }
            for (const subagent of (yield* Ref.get(subagentThreads)).values()) {
              if (subagent.task.status === "running") {
                return true;
              }
            }
            return false;
          }),
          // Untraced: the run's event stream calls this once per provider event.
          hasPendingBackgroundWorkForThread: Effect.fnUntraced(function* (providerThread) {
            const contexts = [
              ...(yield* Ref.get(activeTurns)).values(),
              ...(yield* Ref.get(settledTurns)).values(),
            ];
            const roots = contexts.filter(
              (context) => context.providerThread.id === providerThread.id,
            );
            for (const context of contexts) {
              if (!roots.some((root) => context === root || isDescendantCodexTurn(context, root)))
                continue;
              if (yield* ops.turnHasRetainedBackgroundWork(context.nativeTurnId)) return true;
              if (
                context.subagent !== null &&
                (yield* Ref.get(activeTurns)).has(context.nativeTurnId)
              )
                return true;
            }
            return false;
          }),
          ensureThread: (threadInput) =>
            ops.rejectIfRetired.pipe(
              Effect.andThen(ops.ensureInitialized),
              Effect.andThen(
                Effect.all([
                  mcpSessions.read(threadInput.threadId),
                  ops.readThreadConfig(threadInput.runtimePolicy.cwd),
                  backgroundCompaction,
                  models,
                ]),
              ),
              Effect.flatMap(([mcpSession, config, enabled, catalog]) =>
                client
                  .request("thread/start", {
                    ...codexThreadLoadParams({
                      threadId: threadInput.threadId,
                      mcpSession,
                      config,
                      backgroundCompaction: enabled,
                      supportsCompactionThreshold: ctx.cell.supportsCompactionThreshold,
                      models: catalog,
                      modelSelection: threadInput.modelSelection,
                      runtimePolicy: threadInput.runtimePolicy,
                      delegatedContextWindow: adapterOptions.settings.delegatedContextWindow,
                    }),
                    // Codex tags the child's MCP calls with thread_source "subagent".
                    ...(IdAllocator.isDelegatedTaskThread(threadInput.threadId)
                      ? { threadSource: "subagent" }
                      : {}),
                  })
                  .pipe(
                    Effect.tap((response) =>
                      Effect.sync(() => {
                        state.loadedBackgroundCompaction.set(response.thread.id, enabled);
                      }),
                    ),
                  ),
              ),
              Effect.tap((response) => {
                appThreadByNativeThread.set(response.thread.id, threadInput.threadId);
                return ops.reportStartupPhase();
              }),
              Effect.map((response): OrchestrationV2ProviderThread =>
                providerThreadFromCodexThread({
                  appThreadId: threadInput.threadId,
                  idAllocator,
                  ownerNodeId: null,
                  providerSessionId: input.providerSessionId,
                  providerInstanceId: adapterOptions.instanceId,
                  thread: response.thread,
                }),
              ),
              ops.withAppServerDeadline("thread/start"),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver: CODEX_PROVIDER,
                    threadId: threadInput.threadId,
                    cause,
                  }),
              ),
            ),
          resumeThread: Effect.fn("CodexAdapterV2.resumeThread")(
            function* (threadInput) {
              yield* ops.rejectIfRetired;
              const nativeThreadId = yield* getNativeThreadId(threadInput.providerThread);
              const appThreadId = threadInput.threadId ?? threadInput.providerThread.appThreadId;
              if (appThreadId != null) appThreadByNativeThread.set(nativeThreadId, appThreadId);
              const enabled = yield* backgroundCompaction;
              const resume = ops.resumeNativeThread(nativeThreadId, {
                excludeTurns: true,
                ...codexThreadLoadParams({
                  threadId: appThreadId,
                  mcpSession: yield* readMcpSession(appThreadId),
                  config: yield* ops.readThreadConfig(threadInput.runtimePolicy?.cwd),
                  backgroundCompaction: enabled,
                  supportsCompactionThreshold: ctx.cell.supportsCompactionThreshold,
                  models: yield* models,
                  ...(threadInput.modelSelection === undefined
                    ? {}
                    : { modelSelection: threadInput.modelSelection }),
                  ...(threadInput.runtimePolicy === undefined
                    ? {}
                    : { runtimePolicy: threadInput.runtimePolicy }),
                  delegatedContextWindow: adapterOptions.settings.delegatedContextWindow,
                }),
              });
              // Codex resumes an active goal's turns right after the response; own them before it.
              const previousRoot = rootProviderThreads.get(nativeThreadId);
              rootProviderThreads.set(nativeThreadId, threadInput.providerThread);
              goalUpdatesHeld.add(nativeThreadId);
              const response = yield* ops.ensureInitialized.pipe(
                Effect.andThen(
                  appThreadId == null ? resume : ops.reportingResume(appThreadId, resume),
                ),
                ops.withAppServerDeadline("thread/resume"),
                Effect.flatMap(decodeCodexResumeMetadata),
                // Stay registered: a lost or undecodable response may still have resumed the thread.
                Effect.onError(() =>
                  Effect.suspend(() => {
                    if (previousRoot !== undefined) {
                      rootProviderThreads.set(nativeThreadId, previousRoot);
                    }
                    return ops.releaseGoalUpdates(nativeThreadId);
                  }),
                ),
              );
              // An in-place resume cannot change compaction on a loaded thread.
              const loadedCompaction = state.loadedBackgroundCompaction.get(nativeThreadId);
              if (loadedCompaction === undefined || loadedCompaction === "unloaded") {
                state.loadedBackgroundCompaction.set(nativeThreadId, enabled);
              }
              const resumed = {
                ...threadInput.providerThread,
                providerSessionId: input.providerSessionId,
                providerInstanceId: adapterOptions.instanceId,
                status: "idle",
                nativeThreadRef: strongNativeRef(CODEX_PROVIDER, response.thread.id),
                nativeConversationHeadRef: threadInput.providerThread.nativeConversationHeadRef,
                updatedAt: codexTimestamp(response.thread.updatedAt),
              } satisfies OrchestrationV2ProviderThread;
              rootProviderThreads.set(nativeThreadId, resumed);
              yield* ops.releaseGoalUpdates(nativeThreadId);
              return rootProviderThreads.get(nativeThreadId) ?? resumed;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isCodexActiveWriterError(cause)
                    ? new ProviderAdapter.ProviderAdapterThreadInUseError({
                        driver: CODEX_PROVIDER,
                        providerThreadId: threadInput.providerThread.id,
                        detail: CODEX_THREAD_IN_USE_MESSAGE,
                        cause,
                      })
                    : new ProviderAdapter.ProviderAdapterResumeThreadError({
                        driver: CODEX_PROVIDER,
                        providerSessionId: input.providerSessionId,
                        providerThreadId: threadInput.providerThread.id,
                        cause,
                      }),
                ),
              ),
          ),
          compactThread: Effect.fn("CodexAdapterV2.compactThread")(
            function* (turnInput) {
              yield* ops.rejectIfRetired;
              const threadId = yield* getNativeThreadId(turnInput.providerThread);
              const admitted = yield* Deferred.make<ActiveCodexTurnContext | undefined>();
              const pending = { turnInput, admitted, earlyEvents: [] };
              yield* Effect.acquireUseRelease(
                ops.reservePendingRootTurn(threadId, pending),
                () =>
                  client
                    .request("thread/compact/start", { threadId })
                    .pipe(
                      ops.withAppServerDeadline("thread/compact/start"),
                      Effect.andThen(
                        Deferred.await(admitted).pipe(
                          Effect.timeout(CODEX_APP_SERVER_REQUEST_DEADLINE),
                        ),
                      ),
                    ),
                () =>
                  ops
                    .clearPendingRootTurn(threadId, pending)
                    .pipe(Effect.andThen(Deferred.succeed(admitted, undefined))),
              );
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: CODEX_PROVIDER,
                      threadId: turnInput.threadId,
                      providerThreadId: turnInput.providerThread.id,
                      runId: turnInput.runId,
                      cause,
                    }),
                ),
              ),
          ),
          injectHistory: Effect.fn("CodexAdapterV2.injectHistory")(
            function* (input) {
              yield* ops.rejectIfRetired;
              const threadId = yield* getNativeThreadId(input.providerThread);
              return yield* client
                .request("thread/inject_items", {
                  threadId,
                  items: historyResponseItems(input.messages, input.context),
                })
                .pipe(
                  ops.withAppServerDeadline("thread/inject_items"),
                  Effect.as(true),
                  // Retry only unknown-method errors, which precede history mutation. Transport or payload errors leave delivery ambiguous.
                  Effect.catchTags({
                    CodexAppServerRequestError: (error) =>
                      error.code === -32601 ? Effect.succeed(false) : Effect.fail(error),
                  }),
                );
            },
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CODEX_PROVIDER,
                  detail: "Failed to inject historical context",
                  cause,
                }),
            ),
          ),
          resumeTurn: (input) => runtime.startTurn(ProviderAdapter.resumeTurnInput(input)),
          startTurn: (turnInput) => {
            const continuation =
              turnInput.restartContinuationOfRunId !== undefined || turnInput.resume === true;
            const goalCommand = !continuation ? parseGoalCommand(turnInput.message) : null;
            if (goalCommand !== null) return ops.runGoalCommand(turnInput, goalCommand);
            const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId;
            return Effect.gen(function* () {
              yield* ops.rejectIfRetired;
              if (
                !continuation &&
                nativeThreadId != null &&
                goalsPausedForWake.has(nativeThreadId) &&
                goalsByNativeThread.get(nativeThreadId)?.status === "paused"
              ) {
                return yield* ops.activateGoal(
                  turnInput,
                  nativeThreadId,
                  ops.toCodexInput(turnInput),
                );
              }
              // Not in startNativeTurn: a capacity retry would replay its captured, possibly stale title.
              if (nativeThreadId != null) {
                yield* ops.applyThreadName(nativeThreadId, turnInput.appThread.title);
              }
              yield* ops.startNativeTurn(
                turnInput,
                !continuation ? yield* ops.toCodexInput(turnInput) : [],
              );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CODEX_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            );
          },
          steerTurn: Effect.fn("CodexAdapterV2.steerTurn")(
            function* (turnInput) {
              yield* ops.rejectIfRetired;
              const threadId = yield* getNativeThreadId(turnInput.providerThread);
              const latestTurnId = ops.latestRunTurnId(turnInput.providerTurnId);
              const held = ops.heldGoalTurn(turnInput.providerThread, latestTurnId);
              const providerTurnId =
                held === undefined
                  ? latestTurnId
                  : ((yield* Deferred.await(held.hold.next))?.providerTurnId ?? latestTurnId);
              let activeTurn = Array.from((yield* Ref.get(activeTurns)).values()).find(
                (candidate) => candidate.providerTurnId === providerTurnId,
              );
              const startingRetry = capacityContinuations.get(threadId)?.context;
              if (activeTurn === undefined && startingRetry?.providerTurnId === providerTurnId) {
                activeTurn = startingRetry;
              }
              while (activeTurn?.capacityRetryPending !== undefined) {
                activeTurn = yield* Deferred.await(activeTurn.capacityRetryPending);
              }
              if (activeTurn === undefined) {
                return yield* toProtocolError(
                  `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
                );
              }

              yield* ops.applyServiceTier(threadId, turnInput.modelSelection);
              const codexInput = yield* ops.toCodexInput(turnInput);
              // turn/steer takes no additionalContext, so notes the thread has not been sent go
              // as quoted user input, the way restoreAdditionalContext resends them.
              const sentContext = (yield* Ref.get(additionalContextByThread)).get(threadId);
              const unsentNotes = (turnInput.appContext ?? []).filter(
                (entry) =>
                  sentContext?.[entry.key]?.value !== entry.text ||
                  sentContext?.[entry.key]?.updatedAt !== entry.updatedAt,
              );
              const messageId = turnInput.message.messageId;
              const pendingSteers =
                ctx.cell.echoesSteerClientId && activeTurn.subagent === null
                  ? (activeTurn.pendingSteers ??= new Map<string, CodexSteerUpdate>())
                  : undefined;
              const pending = {
                type: "steer.updated",
                driver: CODEX_PROVIDER,
                threadId: turnInput.threadId,
                runId: turnInput.runId,
                messageId,
                status: "pending",
              } satisfies CodexSteerUpdate;
              // The user message can arrive before the turn/steer response.
              if (pendingSteers) {
                pendingSteers.set(messageId, pending);
                yield* ops.emitProviderEvent(pending);
              }
              yield* client
                .request("turn/steer", {
                  ...(pendingSteers ? { clientUserMessageId: messageId } : {}),
                  expectedTurnId: activeTurn.nativeTurnId,
                  input: [
                    ...unsentNotes.map((entry) => ({
                      type: "text" as const,
                      text: ProviderAdapter.formatExternalAppContextBlock(entry),
                    })),
                    ...codexInput,
                  ],
                  threadId,
                })
                .pipe(
                  Effect.onError(() => {
                    // The caller handles a failed request. Do not also requeue it as unread.
                    if (pendingSteers === undefined || pendingSteers.get(messageId) !== pending)
                      return Effect.void;
                    pendingSteers.delete(messageId);
                    return ops.emitProviderEvent({ ...pending, status: "completed" });
                  }),
                  ops.withAppServerDeadline("turn/steer"),
                );
              if (unsentNotes.length > 0) {
                yield* Ref.update(additionalContextByThread, (current) => {
                  const next = new Map(current);
                  next.set(threadId, {
                    ...current.get(threadId),
                    ...Object.fromEntries(
                      unsentNotes.map((entry) => [
                        entry.key,
                        {
                          kind: "untrusted" as const,
                          value: entry.text,
                          ...(entry.updatedAt === undefined ? {} : { updatedAt: entry.updatedAt }),
                        },
                      ]),
                    ),
                  });
                  return next;
                });
              }
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      cause,
                    }),
                ),
              ),
          ),
          applyThreadTitle: Effect.fn("CodexAdapterV2.applyThreadTitle")(function* ({
            providerThread,
            title,
          }) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (nativeThreadId != null) yield* ops.applyThreadName(nativeThreadId, title);
          }),
          applyModelSelection: Effect.fn("CodexAdapterV2.applyModelSelection")(function* ({
            providerThread,
            modelSelection,
          }) {
            const threadId = providerThread.nativeThreadRef?.nativeId;
            if (threadId != null) yield* ops.applyServiceTier(threadId, modelSelection);
          }),
          // Dropping this connection's subscription lets the shared app-server
          // shut the native thread (and its MCP servers) down once it is idle.
          unloadThread: Effect.fn("CodexAdapterV2.unloadThread")(
            function* (unloadInput) {
              yield* ops.rejectIfRetired;
              const nativeThreadId = yield* getNativeThreadId(unloadInput.providerThread);
              sessionApprovals.delete(nativeThreadId);
              // Archive also unloads, inline and without thread/closed; resumeNativeThread
              // unarchives it on the next turn.
              if (unloadInput.archive === true) {
                yield* client
                  .request("thread/archive", { threadId: nativeThreadId })
                  .pipe(ops.withAppServerDeadline("thread/archive"));
                state.loadedBackgroundCompaction.delete(nativeThreadId);
                yield* ops.evictNativeThreadState(nativeThreadId);
              } else {
                yield* ops.unsubscribeNativeThread(nativeThreadId);
              }
              // No turn/completed arrives for an unloaded thread, so a Stop Codex never
              // confirmed would otherwise keep its turn open for the life of the session.
              const interrupting = yield* Ref.get(interruptingNativeTurns);
              const completedAt = yield* DateTime.now;
              for (const context of (yield* Ref.get(activeTurns)).values()) {
                if (
                  context.providerThread.id !== unloadInput.providerThread.id ||
                  !interrupting.has(context.nativeTurnId)
                )
                  continue;
                yield* ops.finalizeCodexTurn({
                  context,
                  nativeTurnId: context.nativeTurnId,
                  status: "interrupted",
                  completedAt,
                });
              }
            },
            (effect, unloadInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterProtocolError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CODEX_PROVIDER,
                        detail: `Failed to unload Codex thread for provider thread ${unloadInput.providerThread.id}`,
                        cause,
                      }),
                ),
              ),
          ),
          interruptTurn: ops.interruptTurn,
          respondToRuntimeRequest: ops.respondToRuntimeRequest,
          forkThread: Effect.fn("CodexAdapterV2.forkThread")(
            function* (threadInput) {
              yield* ops.rejectIfRetired;
              const threadId = yield* getNativeThreadId(threadInput.sourceProviderThread);
              const boundary = yield* resolveCodexForkBoundary(threadInput);
              const enabled = yield* backgroundCompaction;
              const fork = client.request("thread/fork", {
                threadId,
                excludeTurns: true,
                ...(boundary.lastTurnId === undefined ? {} : { lastTurnId: boundary.lastTurnId }),
                ...codexThreadLoadParams({
                  threadId: threadInput.targetThreadId,
                  mcpSession: yield* mcpSessions.read(threadInput.targetThreadId),
                  config: yield* ops.readThreadConfig(threadInput.runtimePolicy?.cwd),
                  backgroundCompaction: enabled,
                  supportsCompactionThreshold: ctx.cell.supportsCompactionThreshold,
                  models: yield* models,
                  ...(threadInput.modelSelection === undefined
                    ? {}
                    : { modelSelection: threadInput.modelSelection }),
                  ...(threadInput.runtimePolicy === undefined
                    ? {}
                    : { runtimePolicy: threadInput.runtimePolicy }),
                  delegatedContextWindow: adapterOptions.settings.delegatedContextWindow,
                }),
              });
              const response = yield* ops.ensureInitialized.pipe(
                Effect.andThen(
                  fork.pipe(
                    Effect.catchTags({
                      CodexAppServerRequestError: (cause) =>
                        /\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(cause.errorMessage)
                          ? client.raw
                              .request("thread/unarchive", { threadId })
                              .pipe(Effect.andThen(fork))
                          : Effect.fail(cause),
                    }),
                    ops.withAppServerDeadline("thread/fork"),
                  ),
                ),
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: threadInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              );
              state.loadedBackgroundCompaction.set(response.thread.id, enabled);
              let forkedThread = response.thread;
              if (boundary.rollbackTurnCount > 0) {
                const { historyMode } = yield* ops.ensureInitialized.pipe(
                  Effect.andThen(readCodexThreadHistoryMetadata(client.raw, response.thread.id)),
                  ops.withAppServerDeadline("thread/read"),
                );
                if (historyMode !== "paginated") {
                  return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver: CODEX_PROVIDER,
                    providerThreadId: threadInput.sourceProviderThread.id,
                    cause: `Cannot fork Codex thread ${threadId} at provider turn ${threadInput.providerTurnId}: the source turn has no native Codex turn reference, and the forked thread uses legacy history which Codex 0.156 cannot revert.`,
                  });
                }
                forkedThread = (yield* ops.ensureInitialized.pipe(
                  Effect.andThen(
                    revertCodexThread(client, response.thread.id, boundary.rollbackTurnCount),
                  ),
                  ops.withAppServerDeadline("thread/rollback"),
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterForkThreadError({
                        driver: CODEX_PROVIDER,
                        providerThreadId: threadInput.sourceProviderThread.id,
                        cause,
                      }),
                  ),
                )).thread;
              }
              const forked = providerThreadFromCodexThread({
                appThreadId: threadInput.targetThreadId,
                idAllocator,
                ownerNodeId: threadInput.ownerNodeId ?? null,
                providerSessionId: input.providerSessionId,
                providerInstanceId: adapterOptions.instanceId,
                thread: forkedThread,
                forkedFrom: {
                  providerThreadId: threadInput.sourceProviderThread.id,
                  ...(threadInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: threadInput.providerTurnId }),
                },
              });
              // The fork copies the conversation but not the role.
              return holdsChiefOfStaffInstructions(threadInput.sourceProviderThread)
                ? withChiefOfStaffInstructions(forked)
                : forked;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: threadInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };
        return runtime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CODEX_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});
