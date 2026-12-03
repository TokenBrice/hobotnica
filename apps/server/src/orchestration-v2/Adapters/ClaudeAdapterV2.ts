import * as Effect from "effect/Effect";
import type { ClaudeAdapterV2Options } from "./ClaudeAdapterV2.types.ts";
import {
  makeClaudeSessionAdapter,
  makeClaudeOps,
  makeClaudeSessionState,
  makeClaudeSessionEvents,
  makeProviderThread,
} from "./ClaudeAdapterV2.session.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CLAUDE_PROVIDER, ClaudeProviderCapabilitiesV2 } from "./claudeIdentity.ts";
import { turnScopedSelectionTransition } from "@hobotnica/provider-core/server/selectionTransition";
import type { ClaudeSessionContext } from "./ClaudeAdapterV2.session.ts";
import {
  makeClaudeTaskOutput,
  makeClaudeToolArtifacts,
  makeClaudePlanProjection,
  makeClaudeToolStarts,
  makeClaudeToolSettlement,
  makeClaudeToolShutdown,
} from "./ClaudeAdapterV2.toolCalls.ts";
import {
  makeClaudePermissionPolicy,
  makeClaudeRequestArtifacts,
  makeClaudePermissionCallbacks,
} from "./ClaudeAdapterV2.permissions.ts";
import {
  makeClaudeWakeReports,
  makeClaudeWakeSignals,
  makeClaudeWakeState,
  makeClaudeWakeBuffer,
} from "./ClaudeAdapterV2.wake.ts";
import {
  makeClaudeTurnWatches,
  makeClaudeTurnText,
  makeClaudeTurnFinalization,
} from "./ClaudeAdapterV2.finalize.ts";
import {
  makeClaudeRoster,
  makeClaudeRosterReset,
  makeClaudeRosterFrames,
} from "./ClaudeAdapterV2.roster.ts";
import {
  makeClaudeSubagentIdentity,
  makeClaudeSubagentProjection,
  makeClaudeSubagentLookup,
  makeClaudeSubagentTranscripts,
  makeClaudeIdleWorkflows,
  makeClaudeSettledSubagentRoute,
  makeClaudeSubagentBackgrounding,
} from "./ClaudeAdapterV2.subagents.ts";
import {
  makeClaudeMcpSession,
  claudeMcpToolForApps,
  claudeRulesMayCoverMcpTools,
  claudeMcpCallToolResult,
} from "./ClaudeAdapterV2.mcp.ts";
import { makeClaudeFrames } from "./ClaudeAdapterV2.frames.ts";
import {
  makeClaudeQuery,
  makeClaudeQueryShutdown,
  makeClaudeTranscriptState,
} from "./ClaudeAdapterV2.query.ts";
import { makeClaudeTurnControl, makeClaudeSteering } from "./ClaudeAdapterV2.turns.ts";
import * as Stream from "effect/Stream";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as DateTime from "effect/DateTime";
import { normalizeClaudeSessionTitle } from "./ClaudeAdapterV2.turn.ts";
import type { OrchestrationV2ProviderThread } from "@hobotnica/contracts";
import { claudeMcpToolName } from "@hobotnica/shared/mcpApp";
import { compileClaudeModelSelection } from "../../claudeModelOptions.ts";
import { canApplyClaudeSelectionLive } from "./ClaudeAdapterV2.launch.ts";
import { ProviderMcpSignInError, ClaudeSettings } from "@hobotnica/contracts";
import { pastedUrl } from "@hobotnica/shared/oauthCallback";
import * as Deferred from "effect/Deferred";
import {
  getNativeThreadId,
  resolveClaudeRollbackResumeSessionAt,
  resolveClaudeForkUpToMessageId,
} from "./ClaudeAdapterV2.transcript.ts";
import { isProviderAdapterRollbackThreadError } from "./ClaudeAdapterV2.failures.ts";
import type { ForkSessionOptions } from "@anthropic-ai/claude-agent-sdk";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { ClaudeAgentSdkQueryRunner } from "./claudeQueryRunner.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as Path from "effect/Path";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ServerConfig from "../../config.ts";
import type { ProviderAdapterDriverCreateInput } from "@hobotnica/provider-core/server/adapterDriver";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import {
  mergeClaudeProcessEnvironment,
  makeClaudeEnvironment,
} from "../../provider/Drivers/ClaudeHome.ts";
import { resolveClaudeSdkExecutablePath } from "../../provider/Drivers/ClaudeExecutable.ts";
import { expandHomePath } from "@hobotnica/provider-core/server/pathExpansion";
import { ProviderAdapterDriverCreateError } from "@hobotnica/provider-core/server/adapterDriver";

export {
  claudeQueryEnvironment,
  claudeToolSearchOverride,
  isClaudePromptUuid,
  claudeAutoModeUnavailableNotice,
} from "./ClaudeAdapterV2.launch.ts";

export type { ClaudeAdapterV2Options } from "./ClaudeAdapterV2.types.ts";

export {
  CLAUDE_HOBOTNICA_MCP_TOOL_WILDCARD,
  CLAUDE_READ_ONLY_HOBOTNICA_MCP_ALLOWED_TOOLS,
  CLAUDE_HOBOTNICA_MCP_TOOL_TIMEOUT_MS,
  claudeMcpQueryOverrides,
} from "./ClaudeAdapterV2.mcp.ts";

export { makeClaudeUserMessage } from "./claudeUserMessage.ts";

export { makeClaudeQueryOptions } from "./claudeQueryOptions.ts";

export { type ClaudeAgentSdkQueryTools } from "./claudeRuntimePolicy.ts";

export {
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQueryOptions,
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkQuerySession,
  type ClaudeAgentSdkSessionForkInput,
  type ClaudeAgentSdkSubagentLookupInput,
} from "./claudeQueryRunner.ts";

export { CLAUDE_DEFAULT_INSTANCE_ID, CLAUDE_PROVIDER } from "./claudeIdentity.ts";

export { ClaudeAgentSdkQueryRunnerError } from "./claudeQueryErrors.ts";

export { CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL } from "./ClaudeAdapterV2.failures.ts";

export { awaitClaudeApprovalDecision } from "./ClaudeAdapterV2.permissions.ts";

export const makeClaudeAdapterV2 = Effect.fn("makeClaudeAdapterV2")(function* (
  adapterOptions: ClaudeAdapterV2Options,
) {
  const adapter = yield* makeClaudeSessionAdapter(adapterOptions);
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: adapterOptions.instanceId,
    driver: CLAUDE_PROVIDER,
    getCapabilities: Effect.fn("ClaudeAdapterV2.getCapabilities")(function () {
      return Effect.succeed(ClaudeProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("ClaudeAdapterV2.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("ClaudeAdapterV2.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) {
        const { ops, registerOps } = makeClaudeOps();
        const ctx: ClaudeSessionContext = {
          adapter,
          input,
          state: yield* makeClaudeSessionState(adapter, input),
          cell: { bypassCache: null, reportedStartupPhase: undefined, connectingTurn: undefined },
          ops,
        };
        const { claudeContextWindow, queryRunner, idAllocator } = ctx.adapter;
        const {
          session,
          events,
          scheduledWakeupsByNativeThread,
          pendingBackgroundTasksByNativeThread,
          sessionSubagentsByTaskId,
          wakeBuffers,
          queryContext,
          appliedSessionTitles,
          missingNativeThreads,
          openedNativeThreads,
          workflowStopRequestedAt,
          awaitedBackgroundTasksByNativeThread,
          activeTurn,
          sdkMessageLock,
          subagentStopOutcomes,
          pendingRuntimeRequests,
          deliveredAppContext,
        } = ctx.state;

        registerOps(makeClaudeTaskOutput(ctx));
        registerOps(makeClaudePermissionPolicy(ctx));
        registerOps(makeClaudeWakeReports(ctx));
        registerOps(makeClaudeWakeSignals(ctx));
        registerOps(makeClaudeSessionEvents(ctx));
        registerOps(makeClaudeTurnWatches(ctx));
        registerOps(makeClaudeRoster(ctx));
        registerOps(makeClaudeWakeState(ctx));
        registerOps(makeClaudeRosterReset(ctx));
        registerOps(makeClaudeSubagentIdentity(ctx));
        registerOps(makeClaudeToolArtifacts(ctx));
        registerOps(makeClaudeSubagentProjection(ctx));
        registerOps(makeClaudePlanProjection(ctx));
        registerOps(makeClaudeSubagentLookup(ctx));
        registerOps(makeClaudeToolStarts(ctx));
        registerOps(makeClaudeMcpSession(ctx));
        registerOps(makeClaudeToolSettlement(ctx));
        registerOps(makeClaudeSubagentTranscripts(ctx));
        registerOps(makeClaudeRequestArtifacts(ctx));
        registerOps(yield* makeClaudeTurnText(ctx));
        registerOps(makeClaudeToolShutdown(ctx));
        registerOps(makeClaudeTurnFinalization(ctx));
        registerOps(makeClaudeIdleWorkflows(ctx));
        registerOps(makeClaudeWakeBuffer(ctx));
        registerOps(makeClaudeRosterFrames(ctx));
        registerOps(makeClaudeSettledSubagentRoute(ctx));
        registerOps(makeClaudeFrames(ctx));
        registerOps(makeClaudePermissionCallbacks(ctx));
        registerOps(makeClaudeQuery(ctx));
        registerOps(makeClaudeTurnControl(ctx));
        registerOps(makeClaudeSubagentBackgrounding(ctx));
        registerOps(makeClaudeSteering(ctx));
        registerOps(makeClaudeQueryShutdown(ctx));

        yield* Effect.addFinalizer(() => ctx.ops.closeSession());

        registerOps(makeClaudeTranscriptState(ctx));

        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: adapterOptions.instanceId,
          driver: CLAUDE_PROVIDER,
          providerSessionId: input.providerSessionId,
          providerSession: session,
          getModelContextWindow: (selection) => claudeContextWindow(selection) ?? undefined,
          events: Stream.fromEffectRepeat(Queue.take(events)),
          backgroundTasksEndWithProcess: true,
          hasPendingBackgroundWork: Effect.gen(function* () {
            // A wakeup can be up to an hour out, past the idle timeout, and dies with the process.
            if (scheduledWakeupsByNativeThread.size > 0) {
              return true;
            }
            for (const roster of (yield* Ref.get(pendingBackgroundTasksByNativeThread)).values()) {
              if (roster.size > 0) {
                return true;
              }
            }
            for (const subagent of (yield* Ref.get(sessionSubagentsByTaskId)).values()) {
              if (subagent.task.status === "running") {
                return true;
              }
            }
            const buffers = yield* Ref.get(wakeBuffers);
            for (const entry of buffers.values()) {
              if (
                entry.messages.some(
                  (message) =>
                    message.type === "user" ||
                    message.type === "assistant" ||
                    message.type === "result",
                )
              ) {
                return true;
              }
            }
            return false;
          }),
          // Untraced: the run's event stream calls this once per provider event.
          hasPendingBackgroundWorkForThread: Effect.fnUntraced(function* (providerThread, options) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (nativeThreadId === undefined || nativeThreadId === null) {
              return false;
            }
            if (options?.includeSubagents) {
              const live = yield* Ref.get(queryContext);
              if (
                live?.nativeThreadId === nativeThreadId &&
                !live.stopping &&
                (yield* ctx.ops.liveProcessRunsBackgroundWork(live))
              )
                return true;
            }
            return (
              ctx.ops.rosterForNativeThread(
                yield* Ref.get(pendingBackgroundTasksByNativeThread),
                nativeThreadId,
              ).size > 0
            );
          }),
          ensureThread: Effect.fn("ClaudeAdapterV2.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput) {
              const createdAt = yield* DateTime.now;
              const nativeThreadId = yield* queryRunner.allocateSessionId;
              if (threadInput.title !== undefined) {
                appliedSessionTitles.set(nativeThreadId, threadInput.title);
              }
              const providerThread = makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: threadInput.threadId,
                providerSessionId: input.providerSessionId,
                nativeThreadId,
                ...(threadInput.title !== undefined
                  ? { nativeMetadata: { title: normalizeClaudeSessionTitle(threadInput.title) } }
                  : {}),
                now: createdAt,
              });
              yield* ctx.ops.rememberProviderThread(providerThread);
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: CLAUDE_PROVIDER,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("ClaudeAdapterV2.resumeThread")(
            function* (threadInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly importedNativeSession?: boolean;
              readonly requireExistingNativeThread?: boolean;
            }) {
              const nativeThreadId = threadInput.providerThread.nativeThreadRef?.nativeId;
              if (nativeThreadId !== undefined && nativeThreadId !== null) {
                const recordedTitle = threadInput.providerThread.nativeMetadata?.title;
                if (recordedTitle !== undefined && recordedTitle !== null) {
                  appliedSessionTitles.set(nativeThreadId, recordedTitle);
                }
              }
              if (
                nativeThreadId !== undefined &&
                nativeThreadId !== null &&
                // A live process holds the conversation even before saving it.
                (yield* Ref.get(queryContext))?.nativeThreadId !== nativeThreadId
              ) {
                if (missingNativeThreads.has(nativeThreadId)) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude Code has no conversation ${nativeThreadId} to resume.`,
                  });
                }
                // An unreadable transcript leaves the resume to the CLI.
                const transcript = yield* ctx.ops
                  .claudeTranscriptState(nativeThreadId)
                  .pipe(Effect.orElseSucceed(() => "missing" as const));
                // Opening a missing imported session would start an empty one under its id.
                if (
                  transcript === "empty" ||
                  (transcript === "missing" &&
                    (threadInput.importedNativeSession === true ||
                      threadInput.requireExistingNativeThread === true))
                ) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude session ${nativeThreadId} has no conversation to resume.`,
                  });
                }
                // A session imported from the terminal has history but no T3
                // provider turns; opening it with sessionId fails "already in use".
                if (transcript === "conversation") {
                  yield* Ref.update(openedNativeThreads, (current) =>
                    current.has(nativeThreadId) ? current : new Set(current).add(nativeThreadId),
                  );
                }
              }
              const updatedAt = yield* DateTime.now;
              const appliedTitle =
                nativeThreadId !== undefined && nativeThreadId !== null
                  ? appliedSessionTitles.get(nativeThreadId)
                  : undefined;
              const providerThread: OrchestrationV2ProviderThread = {
                ...threadInput.providerThread,
                providerSessionId: input.providerSessionId,
                status: "idle" as const,
                ...(appliedTitle !== undefined
                  ? {
                      nativeMetadata: {
                        ...threadInput.providerThread.nativeMetadata,
                        title: normalizeClaudeSessionTitle(appliedTitle),
                      },
                    }
                  : {}),
                updatedAt,
              };
              yield* ctx.ops.rememberProviderThread(providerThread);
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          resumeTurn: (input) => ctx.ops.startTurn(ProviderAdapter.resumeTurnInput(input)),
          startTurn: ctx.ops.startTurn,
          compactThread: (turnInput) =>
            ctx.ops.startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compact" },
            }),
          steerTurn: ctx.ops.steerTurn,
          mcpApps: {
            listTools: Effect.fn("ClaudeAdapterV2.listMcpTools")(function* ({
              providerThread,
              server,
            }) {
              const { liveQuery, statuses } = yield* ctx.ops.mcpAppServerStatuses(
                providerThread,
                server,
              );
              const status = statuses.find((candidate) => candidate.name === server);
              const rules = yield* liveQuery.query.listPermissionRules.pipe(
                Effect.orElseSucceed(() => null),
              );
              return (status?.tools ?? []).map((tool) => claudeMcpToolForApps(tool, rules));
            }),
            callTool: Effect.fn("ClaudeAdapterV2.callMcpTool")(function* (call) {
              const { liveQuery, statuses } = yield* ctx.ops.mcpAppServerStatuses(
                call.providerThread,
                call.server,
              );
              const tool = claudeMcpToolName(call.server, call.tool);
              const sameName = (
                statuses.find((status) => status.name === call.server)?.tools ?? []
              ).filter((candidate) => claudeMcpToolName(call.server, candidate.name) === tool);
              // `refresh.weather` and `refresh_weather` reach Claude as one name, so the checked tool may not be the one run.
              if (sameName.length > 1) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "Another tool on this MCP server has the same Claude tool name.",
                });
              }
              // mcp_call skips Claude's permission check, so its deny rules are applied here.
              const rules = yield* liveQuery.query.listPermissionRules.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: CLAUDE_PROVIDER,
                      detail: `Claude's permission rules could not be read, so ${tool} was not called.`,
                      cause,
                    }),
                ),
              );
              if (claudeRulesMayCoverMcpTools(rules, ["deny"])) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `A Claude deny rule may cover ${tool}, so it was not called.`,
                });
              }
              return claudeMcpCallToolResult(
                yield* liveQuery.query
                  .callMcpTool({
                    tool,
                    arguments: call.arguments,
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterProtocolError({
                          driver: CLAUDE_PROVIDER,
                          detail: "Claude MCP tool call failed.",
                          cause,
                        }),
                    ),
                  ),
              );
            }),
            readResource: Effect.fn("ClaudeAdapterV2.readMcpResource")(function* (read) {
              const { liveQuery } = yield* ctx.ops.mcpAppServerStatuses(
                read.providerThread,
                read.server,
              );
              return yield* liveQuery.query
                .readMcpResource({ server: read.server, uri: read.uri })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CLAUDE_PROVIDER,
                        detail: "Claude MCP resource read failed.",
                        cause,
                      }),
                  ),
                );
            }),
          },
          applyModelSelection: Effect.fn("ClaudeAdapterV2.applyModelSelection")(function* ({
            providerThread,
            modelSelection,
          }) {
            const live = yield* Ref.get(queryContext);
            if (
              live === null ||
              live.stopping ||
              live.nativeThreadId !== providerThread.nativeThreadRef?.nativeId
            ) {
              return;
            }
            const selection = compileClaudeModelSelection(
              modelSelection,
              yield* ctx.ops.routedCatalogFor(live),
            );
            // A model change still waits for the next turn, which checks it against the turn's permission mode.
            if (
              live.selection.queryIdentity === selection.queryIdentity ||
              live.selection.apiModelId !== selection.apiModelId ||
              !canApplyClaudeSelectionLive(live.selection, selection)
            ) {
              return;
            }
            // A failed update clears the live identity, so the next turn applies the selection again.
            yield* ctx.ops
              .applySelectionLive(live, selection)
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("orchestration-v2.claude-live-selection-failed", { cause }),
                ),
              );
          }),
          applyThreadTitle: Effect.fn("ClaudeAdapterV2.applyThreadTitle")(function* ({
            providerThread,
            title,
          }) {
            const live = yield* Ref.get(queryContext);
            if (
              live === null ||
              live.stopping ||
              live.nativeThreadId !== providerThread.nativeThreadRef?.nativeId
            ) {
              return;
            }
            yield* ctx.ops.applySessionTitle(live.query, live.nativeThreadId, title);
          }),
          mcpSignIn: {
            start: Effect.fn("ClaudeAdapterV2.mcpSignIn.start")(function* ({
              providerThread,
              server,
            }) {
              const liveQuery = yield* ctx.ops.liveQueryForThread(providerThread);
              const authorizationUrl = yield* liveQuery.query.mcpAuthenticate(server).pipe(
                Effect.mapError(
                  () =>
                    new ProviderMcpSignInError({
                      server,
                      detail: `Claude couldn't start the sign-in to ${server}.`,
                    }),
                ),
              );
              return { authorizationUrl };
            }),
            complete: Effect.fn("ClaudeAdapterV2.mcpSignIn.complete")(function* ({
              providerThread,
              server,
              callbackUrl,
            }) {
              const fail = (detail: string) => new ProviderMcpSignInError({ server, detail });
              const liveQuery = yield* ctx.ops.liveQueryForThread(providerThread);
              const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
                Effect.mapError(() => fail(`Claude couldn't finish the sign-in to ${server}.`)),
              );
              // A browser on this machine may already have finished it on Claude's own page.
              if (statuses.find((status) => status.name === server)?.status === "connected") return;
              const pasted = yield* Effect.try({
                try: () => pastedUrl(callbackUrl).toString(),
                catch: () =>
                  fail("That isn't an address. Paste the whole address from your browser."),
              });
              yield* liveQuery.query
                .mcpSubmitOAuthCallbackUrl({ server, callbackUrl: pasted })
                .pipe(
                  Effect.mapError(() =>
                    fail(
                      "Claude didn't accept that address. Paste the address your browser went to after you approved, or start again.",
                    ),
                  ),
                );
              // The CLI reconnects after its own callback page, but not after a pasted address.
              yield* liveQuery.query
                .reconnectMcpServer(server)
                .pipe(
                  Effect.mapError(() =>
                    fail(
                      `Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`,
                    ),
                  ),
                );
            }),
          },
          stopTask: Effect.fn("ClaudeAdapterV2.stopTask")(function* ({ providerThread, taskId }) {
            const liveQuery = yield* Ref.get(queryContext);
            const task = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
            if (
              liveQuery === null ||
              liveQuery.stopping ||
              liveQuery.nativeThreadId !== providerThread.nativeThreadRef?.nativeId ||
              task === undefined ||
              task.task.threadId !== providerThread.appThreadId ||
              task.task.workflow === undefined ||
              task.task.status !== "running" ||
              liveQuery.subagentsFromEarlierProcesses.has(task)
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "No running workflow task belongs to this provider thread",
              });
            }
            workflowStopRequestedAt.set(taskId, DateTime.toEpochMillis(yield* DateTime.now));
            yield* liveQuery.query.stopTask(taskId).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Workflow stop request failed",
                    cause,
                  }),
              ),
              Effect.onError(() => Effect.sync(() => workflowStopRequestedAt.delete(taskId))),
            );
          }),
          awaitBackgroundTasks: Effect.fn("ClaudeAdapterV2.awaitBackgroundTasks")(
            function* ({ providerThread, taskIds, awaited }) {
              const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
              if (nativeThreadId == null) return { matched: [] };
              const roster = ctx.ops.rosterForNativeThread(
                yield* Ref.get(pendingBackgroundTasksByNativeThread),
                nativeThreadId,
              );
              const matched = [...new Set(taskIds)].filter((taskId) => roster.has(taskId));
              if (matched.length === 0) return { matched };
              if (awaited) {
                yield* ctx.ops.addTaskIdsToNativeThreadSet(
                  awaitedBackgroundTasksByNativeThread,
                  nativeThreadId,
                  matched,
                );
              } else {
                for (const taskId of matched) {
                  yield* ctx.ops.clearTaskIdFromNativeThreadSet(
                    awaitedBackgroundTasksByNativeThread,
                    nativeThreadId,
                    taskId,
                  );
                }
              }
              const active = yield* Ref.get(activeTurn);
              yield* ctx.ops.emitRosterUpdate(
                nativeThreadId,
                active?.nativeThreadId === nativeThreadId ? active : null,
              );
              return { matched };
            },
            (effect) => sdkMessageLock.withPermits(1)(effect),
          ),
          interruptTurn: ctx.ops.interruptTurn,
          stopSubagent: Effect.fn("ClaudeAdapterV2.stopSubagent")(function* (input) {
            const existing = yield* Ref.get(queryContext);
            const nativeThreadId = input.providerThread.nativeThreadRef?.nativeId;
            const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (subagent?.task.threadId !== input.providerThread.appThreadId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no known owning task to confirm its outcome.",
              });
            }
            if (
              input.requestedAt !== undefined &&
              subagent.task.startedAt !== null &&
              DateTime.toEpochMillis(subagent.task.startedAt) >
                DateTime.toEpochMillis(input.requestedAt)
            )
              return;
            const confirmed = subagent.confirmedOutcome;
            if (confirmed !== undefined) return confirmed;
            if (
              existing === null ||
              existing.nativeThreadId !== nativeThreadId ||
              existing.subagentsFromEarlierProcesses.has(subagent)
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no live owning query with task stopping support.",
              });
            }
            const outcome =
              subagentStopOutcomes.get(input.nativeTaskId) ??
              (yield* Deferred.make<ProviderAdapter.ProviderAdapterV2SubagentOutcome>());
            subagentStopOutcomes.set(input.nativeTaskId, outcome);
            const recorded = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (
              recorded?.task.startedAt === subagent.task.startedAt &&
              recorded.confirmedOutcome !== undefined
            ) {
              if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                subagentStopOutcomes.delete(input.nativeTaskId);
              return recorded.confirmedOutcome;
            }
            const confirmedOutcome = yield* existing.query.stopTask(input.nativeTaskId).pipe(
              Effect.andThen(Deferred.await(outcome)),
              Effect.timeout("2 seconds"),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Claude subagent Stop was not confirmed by a native outcome.",
                    cause,
                  }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                    subagentStopOutcomes.delete(input.nativeTaskId);
                }),
              ),
            );
            const current = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            return current?.task.startedAt === subagent.task.startedAt
              ? confirmedOutcome
              : undefined;
          }),
          respondToRuntimeRequest: Effect.fn("ClaudeAdapterV2.respondToRuntimeRequest")(
            function* (requestInput) {
              const pending = yield* pendingRuntimeRequests.get(String(requestInput.requestId));
              if (pending === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CLAUDE_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `No pending Claude runtime request ${requestInput.requestId}.`,
                  }),
                });
              }
              if (pending.type === "user_input") {
                yield* Deferred.succeed(pending.answers, requestInput.answers ?? {});
                return;
              }
              if (requestInput.decision === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CLAUDE_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude ${pending.requestKind} request ${requestInput.requestId} requires an approval decision.`,
                  }),
                });
              }
              yield* Deferred.succeed(pending.decision, {
                decision: requestInput.decision,
                ...(requestInput.feedback === undefined ? {} : { feedback: requestInput.feedback }),
              });
            },
            (effect, requestInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  ProviderAdapter.isProviderAdapterRuntimeRequestResponseError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                        driver: CLAUDE_PROVIDER,
                        requestId: requestInput.requestId,
                        cause,
                      }),
                ),
              ),
          ),
          readThreadSnapshot: (snapshotInput) =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: snapshotInput.providerThread.id,
                cause: "Claude V2 adapter does not implement snapshots.",
              }),
            ),
          prepareRollback: Effect.fn("ClaudeAdapterV2.prepareRollback")(
            function* (rollbackInput) {
              const nativeThreadId = yield* getNativeThreadId(rollbackInput.providerThread);
              const expectedRetainedHead =
                yield* resolveClaudeRollbackResumeSessionAt(rollbackInput);
              if (rollbackInput.target.type === "provider_turn" && expectedRetainedHead === null) {
                return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: rollbackInput.providerThread.id,
                  cause: "The retained Claude turn has no saved resume marker.",
                });
              }
              return {
                checkpointId: rollbackInput.target.checkpointId,
                nativeThreadId,
                originalHead: rollbackInput.expectedOriginalHead,
                firstRemovedTurn: rollbackInput.firstRemovedTurn,
                expectedRetainedHead,
                ...(rollbackInput.target.type === "thread_start" && expectedRetainedHead === null
                  ? { replacementSessionId: yield* queryRunner.allocateSessionId }
                  : {}),
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: rollbackInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          rollbackThread: Effect.fn("ClaudeAdapterV2.rollbackThread")(
            function* (rollbackInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot roll back Claude provider thread ${rollbackInput.providerThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const nativeThreadId = yield* getNativeThreadId(rollbackInput.providerThread);
              yield* ctx.ops.closeLiveQueryForNativeThread(nativeThreadId);
              // The rewound history may no longer hold the turns that carried app notes.
              deliveredAppContext.set(nativeThreadId, new Map());
              const now = yield* DateTime.now;
              const boundary = rollbackInput.boundary;
              if (
                boundary !== undefined &&
                (boundary.nativeThreadId !== nativeThreadId ||
                  boundary.checkpointId !== rollbackInput.target.checkpointId)
              ) {
                return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: rollbackInput.providerThread.id,
                  cause: "The saved Claude rollback boundary is invalid.",
                });
              }
              const resumeSessionAt =
                boundary === undefined
                  ? yield* resolveClaudeRollbackResumeSessionAt(rollbackInput)
                  : boundary.expectedRetainedHead;

              if (rollbackInput.target.type === "thread_start" && resumeSessionAt === null) {
                const resetNativeThreadId =
                  boundary?.replacementSessionId ?? (yield* queryRunner.allocateSessionId);
                return {
                  providerThread: {
                    ...makeProviderThread({
                      idAllocator,
                      providerInstanceId: adapterOptions.instanceId,
                      appThreadId: rollbackInput.providerThread.appThreadId,
                      ...(rollbackInput.providerThread.ownerNodeId === null
                        ? {}
                        : { ownerNodeId: rollbackInput.providerThread.ownerNodeId }),
                      providerSessionId: input.providerSessionId,
                      nativeThreadId: resetNativeThreadId,
                      ...(rollbackInput.providerThread.forkedFrom === null
                        ? {}
                        : { forkedFrom: rollbackInput.providerThread.forkedFrom }),
                      now,
                    }),
                    handoffIds: rollbackInput.providerThread.handoffIds,
                  },
                  messages: [],
                  runtimeRequests: [],
                };
              }

              const { claudeDeliveredAppContext: _delivered, ...nativeMetadata } =
                rollbackInput.providerThread.nativeMetadata ?? {};
              return {
                providerThread: {
                  ...rollbackInput.providerThread,
                  ...(rollbackInput.providerThread.nativeMetadata === null
                    ? {}
                    : { nativeMetadata }),
                  providerSessionId: input.providerSessionId,
                  nativeConversationHeadRef:
                    resumeSessionAt === null
                      ? null
                      : {
                          driver: CLAUDE_PROVIDER,
                          nativeId: resumeSessionAt,
                          strength: "weak" as const,
                        },
                  status: "idle" as const,
                  lastRunOrdinal: rollbackInput.target.appRunOrdinal || null,
                  ...(rollbackInput.target.type === "thread_start"
                    ? { firstRunOrdinal: null }
                    : {}),
                  updatedAt: now,
                },
                messages: [],
                runtimeRequests: [],
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProviderAdapterRollbackThreadError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRollbackThreadError({
                        driver: CLAUDE_PROVIDER,
                        providerThreadId: rollbackInput.providerThread.id,
                        cause,
                      }),
                ),
              ),
          ),
          forkThread: Effect.fn("ClaudeAdapterV2.forkThread")(
            function* (forkInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot fork Claude provider thread ${forkInput.sourceProviderThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const sourceNativeThreadId = yield* getNativeThreadId(forkInput.sourceProviderThread);
              yield* ctx.ops.closeLiveQueryForNativeThread(sourceNativeThreadId);
              const upToMessageId = yield* resolveClaudeForkUpToMessageId(forkInput);
              // A moved project still has its transcript under the original cwd.
              // Let the SDK find the session by ID within this Claude home.
              const forkOptions: ForkSessionOptions =
                upToMessageId === undefined ? {} : { upToMessageId };
              const forked = yield* queryRunner.forkSession({
                sessionId: sourceNativeThreadId,
                options: forkOptions,
                environment: adapterOptions.environment,
                threadId: forkInput.targetThreadId,
                providerSessionId: input.providerSessionId,
              });
              yield* Ref.update(openedNativeThreads, (current) => {
                const updated = new Set(current);
                updated.add(forked.sessionId);
                return updated;
              });
              const now = yield* DateTime.now;
              // Native forks retain document/image history. Inherit full current
              // usage even at an earlier fork point; this is conservative.
              const claudeAttachmentBudget =
                forkInput.sourceProviderThread.nativeMetadata?.claudeAttachmentBudget;
              return makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: forkInput.targetThreadId,
                ownerNodeId: forkInput.ownerNodeId ?? null,
                providerSessionId: input.providerSessionId,
                nativeThreadId: forked.sessionId,
                forkedFrom: {
                  providerThreadId: forkInput.sourceProviderThread.id,
                  ...(forkInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: forkInput.providerTurnId }),
                },
                ...(forked.headMessageId === undefined && claudeAttachmentBudget === undefined
                  ? {}
                  : {
                      nativeMetadata: {
                        ...(forked.headMessageId === undefined
                          ? {}
                          : { forkHeadMessageId: forked.headMessageId }),
                        ...(claudeAttachmentBudget === undefined ? {} : { claudeAttachmentBudget }),
                      },
                    }),
                now,
              });
            },
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: forkInput.sourceProviderThread.id,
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
                driver: CLAUDE_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});

export type ClaudeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | ClaudeAgentSdkQueryRunner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ProviderInstallationGate.ProviderInstallationGate
  | ServerConfig.ServerConfig;

export const createClaudeAdapterV2 = Effect.fn("ClaudeAdapterV2Driver.create")(
  function* (
    input: ProviderAdapterDriverCreateInput<ClaudeSettings>,
    hooks: Pick<
      ClaudeAdapterV2Options,
      "scopedLimitNames" | "onUsageLimits" | "onSessionInit" | "modelCatalog" | "routeModelCatalog"
    > = {},
  ) {
    const { instanceId, environment, enabled, config } = input;
    const fileSystem = yield* FileSystem.FileSystem;
    const hostEnvironment = yield* HostProcess.Environment;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const queryRunner = yield* ClaudeAgentSdkQueryRunner;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const baseEnvironment = yield* mergeClaudeProcessEnvironment(
      config,
      environment,
      hostEnvironment,
    );
    const claudeEnvironment = yield* makeClaudeEnvironment(config, baseEnvironment);
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const binaryPath = yield* resolveClaudeSdkExecutablePath(
      expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      claudeEnvironment,
    );
    return yield* makeClaudeAdapterV2({
      instanceId,
      settings: { ...config, enabled, binaryPath },
      environment: claudeEnvironment,
      attachmentsDir: serverConfig.attachmentsDir,
      fileSystem,
      path,
      random,
      idAllocator,
      queryRunner,
      continuationRequests,
      installationGate,
      ...hooks,
    });
  },
  (effect, input, _hooks) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: CLAUDE_PROVIDER,
            instanceId: input.instanceId,
            detail: "Failed to create Claude Agent SDK adapter.",
            cause,
          }),
      ),
    ),
);
