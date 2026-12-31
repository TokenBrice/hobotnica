import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import type { ClaudeLiveQueryContext } from "./ClaudeAdapterV2.types.ts";
import * as Ref from "effect/Ref";
import {
  CLAUDE_GOAL_DEFERRING_TASK_TYPES,
  defersClaudeGoalCheck,
  isClaudeNonSubagentTask,
} from "./ClaudeAdapterV2.background.ts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Option from "effect/Option";
import {
  claudeAbsorbedSteerUuids,
  claudeTranscriptHasUnseenMessages,
  getNativeConversationHeadId,
  isClaudeConversationLine,
} from "./ClaudeAdapterV2.transcript.ts";
import type { CompiledClaudeModelSelection } from "../../claudeModelOptions.ts";
import {
  claudeLiveSelectionFlagSettings,
  canApplyClaudeSelectionLive,
  readClaudeAppendSystemPromptFile,
  claudeSdkLaunchArgSettings,
  claudeQueryEnvironment,
} from "./ClaudeAdapterV2.launch.ts";
import {
  queryRunnerError,
  ClaudeBackgroundWorkBlocksQueryReplacementError,
} from "./claudeQueryErrors.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { claudeMcpQueryOverrides } from "./ClaudeAdapterV2.mcp.ts";
import {
  sandboxPolicyKindForClaudeRuntimePolicy,
  readClaudeLaunchArgSettings,
  claudeEffectiveQueryPolicyKey,
} from "./claudeRuntimePolicy.ts";
import { isClaudeProviderContinuationTurn } from "./ClaudeAdapterV2.turn.ts";
import { compileClaudeModelSelection } from "../../claudeModelOptions.ts";
import { resolveClaudeCatalogContextWindowTokens } from "../../provider/ClaudeModelCatalog.ts";
import { claudeProgramWasReplaced } from "../../provider/Drivers/ClaudeExecutable.ts";
import {
  claudeLaunchArgPermissions,
  makeClaudeQueryOptions,
  CLAUDE_CODE_PRESET_TOOLS,
} from "./claudeQueryOptions.ts";
import { isDelegatedAppThread } from "@hobotnica/contracts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import {
  CLAUDE_STALE_CHECK_TAIL_BYTES,
  CLAUDE_STALE_CHECK_WIDE_TAIL_BYTES,
  claudeConfigDir,
  claudeProjectFileCandidates,
  readClaudeFileTail,
} from "./claudeTranscriptFiles.ts";
import { claudeTaskOutputRoot } from "./ClaudeTaskOutputTail.ts";
import * as Stream from "effect/Stream";
import {
  claudeModelLedger,
  claudeLedgerDelta,
  claudeReportedContextWindows,
} from "../../provider/ClaudeTurnTokenUsage.ts";
import type { ClaudeQueryStreamExit } from "./ClaudeAdapterV2.failures.ts";
import { isClaudeConversationNotFound } from "./ClaudeAdapterV2.failures.ts";

const CLAUDE_LIVE_SELECTION_TIMEOUT = "30 seconds";

export function makeClaudeQuery(ctx: ClaudeSessionContext) {
  const {
    adapterOptions,
    path,
    fileSystem,
    routeModelCatalog,
    mcpSessions,
    resolveToolSearchOverride,
    reportedContextWindows,
    attachmentsDir,
    resolveSubagentPromptCacheTtl,
    queryRunner,
    hostPlatform,
    announcedMcpSignIns,
    mcpSignInKey,
    missingNativeThreads,
  } = ctx.adapter;
  const {
    pendingBackgroundTasksByNativeThread,
    wakeBuffers,
    sessionSubagentsByTaskId,
    session,
    runPromise,
    goalsByNativeThread,
    queryContext,
    scheduledWakeupsByNativeThread,
    readProgram,
    clearedNativeSessions,
    openedNativeThreads,
    appliedSessionTitles,
    sdkMessageLock,
    resultLedgerUsage,
    resultSources,
    resultsReportingNewContextWindow,
    activeTurn,
    foregroundLaunchedSubagentTaskIds,
    sessionScope,
  } = ctx.state;
  const { input } = ctx;

  const liveProcessRunsBackgroundWork = Effect.fnUntraced(function* (
    live: ClaudeLiveQueryContext,
    options?: { readonly forGoalCheck?: boolean },
  ) {
    const roster = ctx.ops.rosterForNativeThread(
      yield* Ref.get(pendingBackgroundTasksByNativeThread),
      live.nativeThreadId,
    );
    if (
      options?.forGoalCheck === true
        ? [...roster.values()].some(defersClaudeGoalCheck)
        : roster.size > 0
    ) {
      return true;
    }
    const buffered = (yield* Ref.get(wakeBuffers)).get(live.nativeThreadId)?.messages ?? [];
    for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
      if (
        subagent.task.status === "running" &&
        !live.subagentsFromEarlierProcesses.has(subagent) &&
        (options?.forGoalCheck !== true ||
          subagent.nativeTaskType === undefined ||
          CLAUDE_GOAL_DEFERRING_TASK_TYPES.has(subagent.nativeTaskType)) &&
        !buffered.some(
          (message) =>
            message.type === "system" &&
            message.subtype === "task_notification" &&
            message.task_id === taskId,
        )
      ) {
        return true;
      }
    }
    return false;
  });

  const claudeTranscriptCandidates = Effect.fnUntraced(function* (nativeThreadId: string) {
    return yield* claudeProjectFileCandidates({
      fileSystem,
      path,
      configDir: yield* claudeConfigDir(path, adapterOptions.environment, session.cwd),
      segments: [`${nativeThreadId}.jsonl`],
    });
  });

  const locateClaudeTranscript = Effect.fnUntraced(function* (nativeThreadId: string) {
    let newest: { readonly path: string; readonly mtime: number } | undefined;
    for (const candidate of yield* claudeTranscriptCandidates(nativeThreadId)) {
      const info = yield* fileSystem.stat(candidate).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "File") continue;
      const mtime = Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0;
      if (newest === undefined || mtime > newest.mtime) newest = { path: candidate, mtime };
    }
    return newest?.path;
  });

  const readTail = Effect.fnUntraced(function* (transcriptPath: string, maxBytes: number) {
    const { text, wholeFile } = yield* readClaudeFileTail(transcriptPath, maxBytes).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
    const lines = text.split("\n");
    // The last piece is empty or a line Claude is still writing.
    lines.pop();
    return { lines, wholeFile };
  });

  const recordedSteersAtStop = Effect.fnUntraced(
    function* (nativeThreadId: string) {
      const transcriptPath = yield* locateClaudeTranscript(nativeThreadId);
      if (transcriptPath === undefined) return [];
      const { lines } = yield* readTail(transcriptPath, CLAUDE_STALE_CHECK_TAIL_BYTES);
      return claudeAbsorbedSteerUuids(lines);
    },
    // Opening a file can be uninterruptible. Bound the join, not the read's cleanup, so a stalled
    // mount cannot hold Stop or the next turn open.
    (lookup) =>
      lookup.pipe(
        Effect.forkDetach,
        Effect.flatMap((read) =>
          Fiber.join(read).pipe(
            Effect.onInterrupt(() => Effect.asVoid(Effect.forkDetach(Fiber.interrupt(read)))),
            Effect.timeout("500 millis"),
          ),
        ),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      ),
  );

  // A failed read keeps the process: replacing it is only right when the file proves a miss.
  const liveProcessMissedTranscriptMessages = Effect.fn(
    "ClaudeAdapterV2.liveProcessMissedTranscriptMessages",
  )(
    function* (live: ClaudeLiveQueryContext) {
      if (live.emittedMessageUuids.size === 0) return false;
      live.transcriptPath ??= yield* locateClaudeTranscript(live.nativeThreadId);
      const transcriptPath = live.transcriptPath;
      if (transcriptPath === undefined) return false;
      for (const maxBytes of [CLAUDE_STALE_CHECK_TAIL_BYTES, CLAUDE_STALE_CHECK_WIDE_TAIL_BYTES]) {
        const tail = yield* readTail(transcriptPath, maxBytes);
        const missed = claudeTranscriptHasUnseenMessages(tail.lines, live.emittedMessageUuids);
        if (missed !== undefined) return missed;
        if (tail.wholeFile) break;
      }
      return false;
    },
    Effect.orElseSucceed(() => false),
  );

  const routedCatalogFor = (live: ClaudeLiveQueryContext) =>
    routeModelCatalog(ctx.adapter.modelCatalog, live.settingsCwd, live.launchArgSettings);

  const applySelectionLive = Effect.fnUntraced(function* (
    live: ClaudeLiveQueryContext,
    selection: CompiledClaudeModelSelection,
  ) {
    // Preserve launcher-selected models unless the model changed or a failed update left it unknown.
    yield* (
      live.selection.queryIdentity === "" || live.selection.apiModelId !== selection.apiModelId
        ? live.query.setModel(selection.apiModelId)
        : Effect.void
    ).pipe(
      Effect.andThen(live.query.applyFlagSettings(claudeLiveSelectionFlagSettings(selection))),
      Effect.timeout(CLAUDE_LIVE_SELECTION_TIMEOUT),
      Effect.mapError((cause) =>
        cause._tag === "TimeoutError" ? queryRunnerError(cause, "applySelectionLive") : cause,
      ),
      Effect.tapError(() =>
        Effect.sync(() => {
          live.selection = { ...live.selection, queryIdentity: "" };
        }),
      ),
    );
    live.selection = selection;
  });

  // For a turn settled outside the message stream, so no frame or callback changes it meanwhile.
  const settleExclusively = <A, E>(settle: Effect.Effect<A, E>) =>
    Effect.suspend(() => (ctx.cell.replaying ? settle : sdkMessageLock.withPermits(1)(settle)));

  const openQuery = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    nativeThreadId: string,
    queryPolicy: Effect.Success<ReturnType<typeof ctx.ops.queryPolicyForTurn>>,
  ) {
    const mcpSession = yield* mcpSessions.read(turnInput.threadId);
    // Claude Code defers its goal Stop hook only for its own background tasks, so a goal
    // re-prompts in a loop while T3 work that will wake this thread is still running.
    const onStop: HookCallback = () =>
      runPromise(
        Effect.gen(function* () {
          if (goalsByNativeThread.get(nativeThreadId)?.status !== "active") return {};
          const pendingWake = (yield* mcpSessions.read(turnInput.threadId))?.hasPendingWake;
          return pendingWake !== undefined && (yield* pendingWake) ? { continue: false } : {};
        }),
      );
    const mcpOverrides = claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox:
        sandboxPolicyKindForClaudeRuntimePolicy(turnInput.runtimePolicy) === "readOnly",
      ...(queryPolicy.allowedTools === undefined ? {} : { allowedTools: queryPolicy.allowedTools }),
    });
    const resumeSessionAt = yield* getNativeConversationHeadId(turnInput.providerThread);
    const existing = yield* Ref.get(queryContext);
    // Continuations drain existing output without prompting; retain the live process regardless of selection.
    if (
      existing !== null &&
      existing.nativeThreadId === nativeThreadId &&
      !existing.stopping &&
      isClaudeProviderContinuationTurn(turnInput)
    ) {
      return existing;
    }
    const launchSettings = yield* readClaudeLaunchArgSettings({
      settings: adapterOptions.settings,
      cwd: turnInput.runtimePolicy.cwd,
      fileSystem,
      path,
    }).pipe(Effect.result);
    if (
      launchSettings._tag === "Failure" &&
      (existing === null || existing.nativeThreadId !== nativeThreadId || existing.stopping)
    ) {
      return yield* launchSettings.failure;
    }
    // A live process can still use its parsed settings if the launch file was removed.
    const launchArgSettings =
      launchSettings._tag === "Success" ? launchSettings.success : existing?.launchArgSettings;
    const catalog = yield* routeModelCatalog(
      ctx.adapter.modelCatalog,
      turnInput.runtimePolicy.cwd,
      launchArgSettings,
    );
    const compiledSelection = compileClaudeModelSelection(turnInput.modelSelection, catalog);
    const toolSearchOverride = yield* resolveToolSearchOverride(
      turnInput.runtimePolicy.cwd,
      launchArgSettings,
      resolveClaudeCatalogContextWindowTokens(catalog, turnInput.modelSelection) ??
        reportedContextWindows.get(compiledSelection.apiModelId) ??
        null,
    );
    const launchArgPermissionLimits = yield* ctx.ops.launchArgPermissionLimits(
      turnInput,
      queryPolicy,
    );
    const launchPermissions = claudeLaunchArgPermissions({
      launchArgs: adapterOptions.settings.launchArgs,
      permissionMode: queryPolicy.permissionMode,
      limits: launchArgPermissionLimits,
    });
    const subagent = isDelegatedAppThread(turnInput.appThread);
    const chiefOfStaffScope =
      subagent || turnInput.runtimePolicy.workspaceAccess === "read_only"
        ? undefined
        : turnInput.appThread.chiefOfStaffScope;
    // A new ceiling can lower what the launch arguments grant without changing the thread's policy.
    const queryPolicyKey = [
      claudeEffectiveQueryPolicyKey(queryPolicy, mcpOverrides, turnInput.runtimePolicy.workspace, {
        forge: mcpSession?.forge !== false,
        toolSearchOverride,
      }),
      launchPermissions.permissionMode,
      // The system prompt is fixed when a query starts, so a changed role needs a new one.
      chiefOfStaffScope ?? null,
      ...launchPermissions.droppedFlags,
    ].join("\n");
    let replaceStaleProcess = false;
    if (
      !turnInput.resume &&
      existing !== null &&
      existing.nativeThreadId === nativeThreadId &&
      existing.queryPolicyKey === queryPolicyKey &&
      !existing.stopping &&
      // A pinned head already decides where a fresh process resumes.
      resumeSessionAt === undefined
    ) {
      // Decided before the transcript read: with no pending wakeup then, none can fire during it.
      const keepsWork =
        (yield* liveProcessRunsBackgroundWork(existing)) ||
        scheduledWakeupsByNativeThread.has(nativeThreadId) ||
        (yield* ctx.ops.holdsBufferedWake(
          nativeThreadId,
          (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [],
        ));
      if (yield* liveProcessMissedTranscriptMessages(existing)) {
        if (keepsWork) {
          yield* Effect.logWarning(
            "orchestration-v2.claude-stale-process-kept-for-background-work",
            { threadId: turnInput.threadId, nativeThreadId },
          );
        } else {
          replaceStaleProcess = true;
        }
      }
    }
    // Once an update replaces the running CLI, a model other than the one
    // it started with moves to the new CLI unless background work is active.
    const startsUpdatedProgram =
      !turnInput.resume &&
      existing !== null &&
      existing.nativeThreadId === nativeThreadId &&
      existing.queryPolicyKey === queryPolicyKey &&
      !existing.stopping &&
      existing.startedWithApiModelId !== compiledSelection.apiModelId &&
      claudeProgramWasReplaced(existing.program, yield* readProgram) &&
      !(yield* liveProcessRunsBackgroundWork(existing));
    if (
      !startsUpdatedProgram &&
      !turnInput.resume &&
      existing !== null &&
      existing.nativeThreadId === nativeThreadId &&
      existing.queryPolicyKey === queryPolicyKey &&
      !existing.stopping &&
      !replaceStaleProcess &&
      existing.selection.queryIdentity !== compiledSelection.queryIdentity &&
      canApplyClaudeSelectionLive(existing.selection, compiledSelection) &&
      (existing.selection.apiModelId === compiledSelection.apiModelId ||
        existing.openedPermissionMode === queryPolicy.permissionMode)
    ) {
      yield* applySelectionLive(existing, compiledSelection);
    }
    if (
      !startsUpdatedProgram &&
      !turnInput.resume &&
      existing !== null &&
      existing.nativeThreadId === nativeThreadId &&
      existing.queryPolicyKey === queryPolicyKey &&
      !existing.stopping &&
      !replaceStaleProcess &&
      existing.selection.queryIdentity === compiledSelection.queryIdentity
    ) {
      // A denied ExitPlanMode leaves Claude in plan mode. Restore only from plan:
      // Auto/default may reflect a policy restriction that forbids restoring bypass.
      if (existing.permissionMode === "plan" && existing.openedPermissionMode !== "plan") {
        existing.permissionMode = yield* existing.query
          .setPermissionMode(existing.openedPermissionMode)
          .pipe(
            Effect.as(existing.openedPermissionMode),
            Effect.catchTags({
              ClaudeAgentSdkQueryRunnerError: (error) =>
                existing.openedPermissionMode === "bypassPermissions"
                  ? existing.query.setPermissionMode("default").pipe(Effect.as("default" as const))
                  : Effect.fail(error),
            }),
          );
      }
      return existing;
    }

    // Replacing this thread's process kills its background work, even with a new native identity.
    if (
      existing !== null &&
      (existing.nativeThreadId === nativeThreadId ||
        existing.lastTurn?.input.threadId === turnInput.threadId) &&
      !existing.stopping &&
      (yield* liveProcessRunsBackgroundWork(existing))
    ) {
      return yield* new ClaudeBackgroundWorkBlocksQueryReplacementError();
    }

    if (launchSettings._tag === "Failure") return yield* launchSettings.failure;
    // Read before closing the live process so a bad path leaves it running.
    const appendSystemPromptFileText = yield* readClaudeAppendSystemPromptFile({
      settings: adapterOptions.settings,
      cwd: turnInput.runtimePolicy.cwd,
      fileSystem,
      path,
    });
    const closedExistingNativeThreadId = existing !== null ? existing.nativeThreadId : null;
    clearedNativeSessions.delete(nativeThreadId);
    if (existing !== null) {
      existing.stopping = true;
      yield* existing.query.close.pipe(Effect.ignore);
      if (existing.nativeThreadId !== nativeThreadId) {
        yield* ctx.ops.clearWakeStateForNativeThread(existing.nativeThreadId);
        yield* ctx.ops.resetBackgroundTaskStateForNativeThreadProcess(existing.nativeThreadId, {
          status: "idle",
        });
      }
    }

    const openedWithResume = (yield* Ref.get(openedNativeThreads)).has(nativeThreadId);
    // Idle release loses openedNativeThreads; persisted turns still require resume to avoid "already in use".
    const hasPersistedProviderTurn =
      turnInput.nativeThreadHasTurns ?? turnInput.providerTurnOrdinal > 1;
    const shouldResume =
      resumeSessionAt !== undefined || openedWithResume || hasPersistedProviderTurn;
    const queryOptions = makeClaudeQueryOptions({
      browserToolsAvailable: mcpSession?.browserToolsAvailable === true,
      ...(mcpSession?.forge === undefined ? {} : { forge: mcpSession.forge }),
      subagent,
      chiefOfStaffScope,
      modelSelection: turnInput.modelSelection,
      modelCatalog: catalog,
      nativeThreadId,
      title: turnInput.appThread.title,
      resume: shouldResume,
      ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
      cwd: turnInput.runtimePolicy.cwd,
      ...(turnInput.runtimePolicy.workspace === undefined
        ? {}
        : { workspace: turnInput.runtimePolicy.workspace }),
      ...((turnInput.providerTurnOrdinal === 1 ||
        turnInput.runtimePolicy.workspaceContext?.setupScript !== undefined) &&
      turnInput.runtimePolicy.workspaceContext !== undefined
        ? { workspaceContext: turnInput.runtimePolicy.workspaceContext }
        : {}),
      attachmentsDir,
      settings: adapterOptions.settings,
      ...(launchArgSettings === undefined
        ? {}
        : { sdkSettings: claudeSdkLaunchArgSettings(launchArgSettings) }),
      environment: claudeQueryEnvironment(
        adapterOptions.environment,
        turnInput.appThread,
        turnInput.appThread.lineage.relationshipToParent === "subagent"
          ? yield* resolveSubagentPromptCacheTtl(turnInput.runtimePolicy.cwd)
          : undefined,
        shouldResume,
      ),
      tools: queryPolicy.tools ?? CLAUDE_CODE_PRESET_TOOLS,
      ...(mcpOverrides.allowedTools === undefined
        ? {}
        : { allowedTools: mcpOverrides.allowedTools }),
      ...(mcpOverrides.mcpServers === undefined ? {} : { mcpServers: mcpOverrides.mcpServers }),
      permissionMode: queryPolicy.permissionMode,
      launchArgPermissionLimits,
      ...(queryPolicy.allowDangerouslySkipPermissions === undefined
        ? {}
        : {
            allowDangerouslySkipPermissions: queryPolicy.allowDangerouslySkipPermissions,
          }),
      canUseTool: ctx.ops.canUseTool,
      onUserDialog: ctx.ops.onUserDialog,
      onElicitation: ctx.ops.onElicitation,
      onStop,
      supportedDialogKinds: ["resume_return"],
      ...(appendSystemPromptFileText === undefined ? {} : { appendSystemPromptFileText }),
      ...(toolSearchOverride === undefined ? {} : { toolSearchOverride }),
    });
    const resolvedTurnCwd = yield* fileSystem
      .realPath(turnInput.runtimePolicy.cwd ?? ".")
      .pipe(Effect.orElseSucceed(() => turnInput.runtimePolicy.cwd));
    // Read right before opening so an update during startup counts too.
    const openQueryRuntime = readProgram.pipe(
      Effect.flatMap((program) =>
        queryRunner
          .open({
            threadId: turnInput.threadId,
            providerSessionId: input.providerSessionId,
            options: queryOptions,
            ...(turnInput.resume ? { resume: true } : {}),
            onStartupPhase: ctx.ops.reportStartupPhase,
          })
          .pipe(
            Effect.map((querySession) => ({ program, querySession })),
            Effect.ensuring(Effect.suspend(() => ctx.ops.reportStartupPhase(undefined))),
          ),
      ),
    );
    // The SDK spawns the CLI when a query opens, so only the open waits for a provider update.
    const { program, querySession } = yield* (
      adapterOptions.installationGate === undefined
        ? openQueryRuntime
        : adapterOptions.installationGate.execute(adapterOptions.instanceId, openQueryRuntime)
    ).pipe(
      Effect.onError(() =>
        closedExistingNativeThreadId === nativeThreadId
          ? Effect.gen(function* () {
              yield* ctx.ops.clearWakeStateForNativeThread(nativeThreadId);
              yield* ctx.ops.resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                status: "idle",
              });
            })
          : Effect.void,
      ),
    );
    // Mark only successful opens; retries must not resume sessions that failed to create.
    yield* Ref.update(openedNativeThreads, (current) => {
      if (current.has(nativeThreadId)) {
        return current;
      }
      const updated = new Set(current);
      updated.add(nativeThreadId);
      return updated;
    });
    // A new session's spawn applied this turn's title. A resume keeps the session's stored
    // title, so the last applied one stays authoritative until a turn compares again.
    if (!shouldResume) {
      appliedSessionTitles.set(nativeThreadId, turnInput.appThread.title);
    }
    yield* ctx.ops.resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
      status: "active",
    });
    const closed = yield* Deferred.make<void, never>();
    const context: ClaudeLiveQueryContext = {
      queryPolicy,
      nativeThreadId,
      settingsCwd: turnInput.runtimePolicy.cwd,
      launchArgSettings,
      query: querySession,
      queryPolicyKey,
      toolSearchOverride,
      selection: compiledSelection,
      program,
      startedWithApiModelId: compiledSelection.apiModelId,
      closed,
      lastTurn: null,
      promptEchoMode: "unknown",
      requestedPermissionMode: queryOptions.permissionMode,
      openedPermissionMode: queryOptions.permissionMode,
      openedPermissionModeReported: false,
      receivedInit: false,
      checkMcpSignIns: false,
      claudeCodeVersion: undefined,
      permissionMode: queryOptions.permissionMode,
      stopping: false,
      exitCause: undefined,
      streamEnded: false,
      handedOffSubagents: new Set(),
      subagentsFromEarlierProcesses: new Set(
        [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].filter(
          (subagent) => subagent.task.status === "running",
        ),
      ),
      modelLedger: new Map(),
      taskOutputRoot: claudeTaskOutputRoot(
        adapterOptions.environment,
        path,
        resolvedTurnCwd,
        hostPlatform,
        yield* HostProcess.UserId,
      ),
      emittedMessageUuids: new Set(),
      transcriptPath: undefined,
      forkedSkills: {
        toolUseIdsByTaskId: new Map(),
        heldNotifications: new Map(),
        transcripts: new Map(),
      },
      settledTranscripts: { efforts: new Map(), flushedWorkflows: new Set() },
    };
    // One step, so the replaced process cannot exit between the install and the handoff.
    yield* Ref.update(queryContext, (replaced) => {
      if (replaced !== null) {
        replaced.handedOffSubagents = new Set(
          [...context.subagentsFromEarlierProcesses].filter(
            (subagent) => !replaced.subagentsFromEarlierProcesses.has(subagent),
          ),
        );
      }
      return context;
    });
    const settleQueryExit = Effect.fnUntraced(function* (exit: ClaudeQueryStreamExit) {
      const heldContext = yield* Ref.get(activeTurn);
      if (
        (yield* Ref.get(queryContext))?.query === querySession &&
        heldContext !== null &&
        heldContext.heldRootFrames.length > 0
      ) {
        yield* ctx.ops.releaseHeldRootFrames(heldContext);
      }
      const ownsLiveQuery = yield* Ref.modify(queryContext, (current) =>
        current?.query === querySession ? [true, null] : [false, current],
      );
      if (ownsLiveQuery) {
        yield* ctx.ops.finalizeActiveTurnAfterQueryExit(
          context,
          exit._tag === "Failure" ? exit.cause : undefined,
        );
        yield* ctx.ops.endSubagentCallsOfClosedQuery(
          context.nativeThreadId,
          context.stopping ? "interrupted" : "failed",
        );
      } else {
        yield* ctx.ops.endSubagentsOfReplacedQuery(context);
      }
    });
    const newestTaskRuns = new Map<string, string>();
    yield* querySession.messages.pipe(
      Stream.tap((message) => ctx.ops.settleTranscripts(context, message)),
      Stream.runForEach((message) =>
        sdkMessageLock.withPermits(1)(
          Effect.suspend(() => {
            if (
              message.type === "system" &&
              (message.subtype === "task_started" ||
                message.subtype === "task_progress" ||
                message.subtype === "task_notification") &&
              message.run_id !== undefined
            ) {
              // Run ids of one task sort in the order its runs opened, so an older one is late.
              if (message.run_id < (newestTaskRuns.get(message.task_id) ?? "")) return Effect.void;
              newestTaskRuns.set(message.task_id, message.run_id);
            }
            let firstInit = false;
            if (
              (message.type === "assistant" || message.type === "user") &&
              message.parent_tool_use_id === null &&
              message.uuid !== undefined
            ) {
              context.emittedMessageUuids.add(message.uuid);
            }
            // Tracked as frames arrive: handling can hold a start back, or replay an old one.
            if (message.type === "system" && message.subtype === "task_started") {
              if (message.is_backgrounded === false && !isClaudeNonSubagentTask(message)) {
                foregroundLaunchedSubagentTaskIds.add(message.task_id);
              } else {
                foregroundLaunchedSubagentTaskIds.delete(message.task_id);
              }
            } else if (message.type === "system" && message.subtype === "task_notification") {
              foregroundLaunchedSubagentTaskIds.delete(message.task_id);
            }
            if (message.type === "system" && message.subtype === "init" && !context.receivedInit) {
              firstInit = true;
              context.openedPermissionMode = message.permissionMode ?? context.openedPermissionMode;
              context.openedPermissionModeReported = message.permissionMode !== undefined;
              context.receivedInit = true;
              context.claudeCodeVersion = message.claude_code_version;
            }
            if (message.type === "system" && message.subtype === "init") {
              for (const server of message.mcp_servers ?? []) {
                if (server.status === "connected") {
                  announcedMcpSignIns.delete(mcpSignInKey(context.nativeThreadId, server.name));
                }
              }
              // Recorded frames from older CLIs can omit the list.
              context.checkMcpSignIns = (message.mcp_servers ?? []).some(
                (server) =>
                  (server.status === "pending" || server.status === "needs-auth") &&
                  // claude.ai connectors the user never connected need a sign-in too.
                  !server.name.startsWith("claude.ai "),
              );
            }
            if (
              message.type === "system" &&
              message.subtype === "init" &&
              message.session_id.length > 0 &&
              message.session_id !== context.nativeThreadId
            ) {
              clearedNativeSessions.set(context.nativeThreadId, message.session_id);
            }
            if (
              message.type === "system" &&
              (message.subtype === "init" || message.subtype === "status") &&
              message.permissionMode !== undefined
            ) {
              context.permissionMode = message.permissionMode;
              if (context.lastTurn !== null) ctx.ops.observeQuotaPolicy(context.lastTurn, context);
            }
            if (message.type === "result") {
              resultSources.set(message, querySession);
              const ledger = claudeModelLedger(message.modelUsage);
              const growth = claudeLedgerDelta(context.modelLedger, ledger);
              if (growth !== undefined) resultLedgerUsage.set(message, growth);
              // A ledger that went backwards cannot anchor the next turn's growth.
              context.modelLedger =
                growth === undefined && context.modelLedger !== undefined ? undefined : ledger;
              for (const [model, window] of claudeReportedContextWindows(message.modelUsage)) {
                if (reportedContextWindows.get(model) === window) continue;
                reportedContextWindows.set(model, window);
                resultsReportingNewContextWindow.add(message);
              }
            }
            const isInit = message.type === "system" && message.subtype === "init";
            const handled = ctx.ops
              .handleSdkMessage({ query: querySession, message })
              .pipe(
                Effect.andThen(
                  isInit
                    ? Ref.get(activeTurn).pipe(
                        Effect.flatMap((turn) =>
                          turn === null ? Effect.void : ctx.ops.announceAutoFallback(turn, context),
                        ),
                      )
                    : Effect.void,
                ),
              );
            const reportedCwd = turnInput.runtimePolicy.cwd;
            if (!firstInit || reportedCwd === null || !adapterOptions.onSessionInit) {
              return handled;
            }
            return adapterOptions.onSessionInit(reportedCwd).pipe(Effect.andThen(handled));
          }),
        ),
      ),
      Effect.exit,
      Effect.tap(() => Effect.sync(() => (context.streamEnded = true))),
      Effect.flatMap(
        Effect.fnUntraced(function* (exit: ClaudeQueryStreamExit) {
          if (exit._tag === "Failure") {
            context.exitCause = exit.cause;
            if (isClaudeConversationNotFound(exit.cause)) {
              missingNativeThreads.add(context.nativeThreadId);
            }
          }
          yield* ctx.ops.settleExclusively(settleQueryExit(exit));
        }),
      ),
      Effect.ensuring(Deferred.succeed(closed, undefined)),
      Effect.forkIn(sessionScope),
    );
    return context;
  });

  return {
    liveProcessRunsBackgroundWork,
    claudeTranscriptCandidates,
    recordedSteersAtStop,
    routedCatalogFor,
    applySelectionLive,
    settleExclusively,
    openQuery,
  } satisfies Pick<
    ClaudeOps,
    | "liveProcessRunsBackgroundWork"
    | "claudeTranscriptCandidates"
    | "recordedSteersAtStop"
    | "routedCatalogFor"
    | "applySelectionLive"
    | "settleExclusively"
    | "openQuery"
  >;
}

export function makeClaudeQueryShutdown(ctx: ClaudeSessionContext) {
  const { queryRunner } = ctx.adapter;
  const { queryContext, clearedNativeSessions } = ctx.state;
  const { input } = ctx;

  const closeSession = Effect.fnUntraced(function* () {
    const existing = yield* Ref.get(queryContext);
    if (existing !== null) {
      // Marked first so a concurrent Stop skips or tolerates writes to the closing CLI;
      // the scope interrupts the stream fiber, so it may never mark its query closed.
      yield* Deferred.succeed(existing.closed, undefined);
      yield* existing.query.close.pipe(Effect.ignore);
    }
    yield* Effect.yieldNow;
    yield* queryRunner.assertComplete.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.claude-query-runner-incomplete", {
          providerSessionId: input.providerSessionId,
          cause,
        }),
      ),
    );
  });

  const closeLiveQueryForNativeThread = Effect.fnUntraced(function* (nativeThreadId: string) {
    const existing = yield* Ref.get(queryContext);
    if (
      existing === null ||
      (existing.nativeThreadId !== nativeThreadId &&
        clearedNativeSessions.get(existing.nativeThreadId) !== nativeThreadId)
    ) {
      return;
    }

    existing.stopping = true;
    yield* existing.query.close.pipe(Effect.ignore);
    const closed = yield* Deferred.await(existing.closed).pipe(Effect.timeoutOption("10 seconds"));
    if (Option.isSome(closed)) {
      return;
    }

    yield* Effect.logWarning("orchestration-v2.claude-query-close-timeout-before-fork", {
      providerSessionId: input.providerSessionId,
      nativeThreadId,
    });
    const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
      current?.query === existing.query ? [true, null] : [false, current],
    );
    if (ownedLiveQuery) {
      yield* ctx.ops.finalizeActiveTurnAfterQueryExit(existing);
      yield* ctx.ops.endSubagentCallsOfClosedQuery(existing.nativeThreadId, "interrupted");
    } else {
      yield* ctx.ops.endSubagentsOfReplacedQuery(existing);
    }
    yield* Deferred.succeed(existing.closed, undefined);
  });

  return { closeSession, closeLiveQueryForNativeThread } satisfies Pick<
    ClaudeOps,
    "closeSession" | "closeLiveQueryForNativeThread"
  >;
}

export function makeClaudeTranscriptState(ctx: ClaudeSessionContext) {
  const { fileSystem } = ctx.adapter;

  // Metadata-only transcripts cannot be resumed or recreated; fail resumeThread to trigger a fresh session and handoff.
  const claudeTranscriptState = Effect.fn("ClaudeAdapterV2.claudeTranscriptState")(function* (
    nativeThreadId: string,
  ) {
    // Any message in any transcript copy means Claude may still resume it.
    let found = false;
    let unreadable = false;
    for (const transcriptPath of yield* ctx.ops.claudeTranscriptCandidates(nativeThreadId)) {
      // Stray files beside the project dirs fail with ENOTDIR.
      if (!(yield* fileSystem.exists(transcriptPath).pipe(Effect.orElseSucceed(() => false)))) {
        continue;
      }
      const conversationLine = yield* fileSystem
        .stream(transcriptPath)
        .pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.filter(isClaudeConversationLine),
          Stream.runHead,
          Effect.option,
        );
      if (Option.isNone(conversationLine)) {
        unreadable = true;
        continue;
      }
      if (Option.isSome(conversationLine.value)) {
        return "conversation" as const;
      }
      found = true;
    }
    return found && !unreadable ? ("empty" as const) : ("missing" as const);
  });

  return { claudeTranscriptState } satisfies Pick<ClaudeOps, "claudeTranscriptState">;
}
