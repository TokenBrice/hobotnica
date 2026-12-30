import * as Cause from "effect/Cause";
import {
  type NodeId,
  OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  isRuntimeModeAbove,
  resolveProjectProviderInstanceEnabled,
  RunId,
  ThreadId,
  MAX_WAVE_SEATS,
  MAX_WAVE_TOTAL_BRIEF_BYTES,
  waveBriefBytes,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { isActiveRun } from "../CommandPolicy.ts";
import { pinDelegatedFork } from "../ContextHandoffService.ts";
import * as WaveCoordinator from "../WaveCoordinator.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { DispatchModeLimit, checkDelegatedStopModes } from "../DispatchModeLimit.ts";
import { OrchestratorDispatchError, OrchestratorProviderAdapterError, reject } from "./errors.ts";
import { decodeDelegatedTaskRow } from "./delegatedTaskReducer.ts";
import { delegatedTasksStopEffect } from "./helpers.ts";
import type { OrchestratorServices } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import type { CompletionDelivery } from "./completionDelivery.ts";
import type { RunControl } from "./runControl.ts";
import type { MessageDispatch } from "./messageDispatch.ts";
import type { DelegatedTaskDispatch } from "./delegatedTaskDispatch.ts";

type WaveCommandsDeps = OrchestratorServices &
  OrchestratorCore &
  CompletionDelivery &
  RunControl &
  MessageDispatch;

const WAVE_LAUNCH_EXHAUSTED = "Every launch attempt failed. The server log has the cause.";
const isDispatchError = Schema.is(OrchestratorDispatchError);
const isProviderAdapterError = Schema.is(OrchestratorProviderAdapterError);

/** Only text written for callers: an infrastructure cause can hold SQL, paths or credentials. */
const waveLaunchFailureReason = (error: unknown) => {
  if (isDispatchError(error) && error.reason !== undefined && typeof error.cause === "string")
    return error.cause;
  return isProviderAdapterError(error)
    ? `Provider ${error.providerInstanceId} is unavailable.`
    : WAVE_LAUNCH_EXHAUSTED;
};

/** Wave admission, seat launches and the wave half of a Stop. */
export const makeWaveCommands = (
  ctx: WaveCommandsDeps,
  dispatchDelegatedTaskRequest: DelegatedTaskDispatch["dispatchDelegatedTaskRequest"],
) => {
  const {
    advanceDelegatedCompletionDelivery,
    backgroundSubagentOutlivesRun,
    commandReceipts,
    emit,
    emitQueuedRunCancellation,
    eventSink,
    loadProjectionForCommand,
    mapDispatchError,
    projectionStore,
    refuseAboveDispatchModeLimit,
    serverSettings,
    settleWaveMember,
    stopReachedRun,
  } = ctx;

  const dispatchWaveRequest = Effect.fn("Orchestrator.dispatchWaveRequest")(function* (
    command: Extract<OrchestrationV2ServerCommand, { type: "wave.request" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const manifest = command.manifest;
    if (manifest === undefined) return;
    const parent = yield* projectionStore
      .getRunProviderRecords(command.parentThreadId, manifest.parentRunId, manifest.parentNodeId)
      .pipe(mapDispatchError(command));
    const run = parent.runs.find((candidate) => candidate.id === manifest.parentRunId);
    if (
      parent.thread.deletedAt !== null ||
      parent.thread.archivedAt !== null ||
      run?.rootNodeId !== manifest.parentNodeId ||
      !(isActiveRun(run) || (yield* backgroundSubagentOutlivesRun(run))) ||
      (yield* stopReachedRun(command, command.parentThreadId, run.id))
    ) {
      return yield* reject(
        command,
        "invalid",
        "A wave requires an active parent run that is not stopping.",
      );
    }
    if (
      manifest.seats.some(
        (seat) =>
          isRuntimeModeAbove(seat.runtimeMode, parent.thread.runtimeMode) ||
          (parent.thread.interactionMode === "plan" && seat.interactionMode !== "plan"),
      )
    ) {
      return yield* reject(
        command,
        "invalid",
        "A wave seat exceeds the parent thread's current mode.",
      );
    }
    // `wave.created` stores every resolved brief, so one oversized roster cannot bloat the log.
    if (
      manifest.seats.length > MAX_WAVE_SEATS ||
      waveBriefBytes(manifest.seats) > MAX_WAVE_TOTAL_BRIEF_BYTES
    ) {
      return yield* reject(
        command,
        "invalid",
        `A wave can hold at most ${MAX_WAVE_SEATS} seats whose briefs total at most ${MAX_WAVE_TOTAL_BRIEF_BYTES} UTF-8 bytes.`,
      );
    }
    const { forkLatestStable, ...resolvedManifest } = manifest;
    const contextForkPin =
      forkLatestStable === true
        ? yield* pinDelegatedFork(projectionStore, command.parentThreadId, run.ordinal).pipe(
            mapDispatchError(command),
          )
        : undefined;
    const plan = WaveCoordinator.admit(
      command,
      {
        ...resolvedManifest,
        ...(contextForkPin === undefined ? {} : { contextForkPin }),
      },
      yield* DateTime.now,
    );
    yield* emit(events, command)(plan.event);
    yield* Ref.update(effects, (existing) => [...existing, ...plan.effects]);
  });

  const dispatchWaveSeat = Effect.fn("Orchestrator.dispatchWaveSeat")(function* (
    command: Extract<OrchestrationV2ServerCommand, { type: "wave.member.launch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const waves = eventSink.waves;
    if (waves === undefined) return;
    const wave = yield* mapDispatchError(command)(
      waves.find(command.parentThreadId, { waveId: command.waveId }),
    );
    if (wave?.status !== "running") return;
    const seat =
      command.launchFailed === true
        ? undefined
        : yield* mapDispatchError(command)(waves.seat(command.waveId, command.seatIndex));
    if (seat === undefined) {
      if (command.launchFailed !== true) return;
      const members = yield* mapDispatchError(command)(waves.members(command.waveId));
      if (members.find((member) => member.seat_index === command.seatIndex)?.status !== "scheduled")
        return;
    }
    const run = yield* mapDispatchError(command)(
      projectionStore.getRun(command.parentThreadId, wave.parent_run_id),
    );
    const stopping =
      run === undefined ||
      (run.delegatedCompletion !== undefined && run.delegatedCompletion.disposition !== "open") ||
      (yield* stopReachedRun(command, command.parentThreadId, run.id));
    // A synthesis seat scheduled before the upgrade settles instead of launching.
    const legacySynthesis = WaveCoordinator.isLegacySynthesisSeat(wave, command.seatIndex);
    const selection =
      stopping || seat === undefined || legacySynthesis
        ? undefined
        : yield* Effect.gen(function* () {
            const parent = yield* projectionStore
              .getThread(command.parentThreadId)
              .pipe(mapDispatchError(command));
            if (
              isRuntimeModeAbove(seat.target.runtimeMode, parent.runtimeMode) ||
              (parent.interactionMode === "plan" && seat.target.interactionMode !== "plan")
            )
              return { refusal: "A wave seat exceeds the parent thread's current mode." };
            const settings = yield* serverSettings.getSettings.pipe(mapDispatchError(command));
            const { modelSelection } = seat.target;
            if (
              !resolveProjectProviderInstanceEnabled(
                settings,
                parent.projectId,
                modelSelection.instanceId,
              )
            ) {
              return { refusal: "The provider for this project is disabled." };
            }
            return { modelSelection };
          });
    if (selection?.refusal !== undefined) {
      yield* Effect.logWarning("Wave seat refused at launch", {
        waveId: command.waveId,
        seatId: seat?.seatId,
        reason: selection.refusal,
      });
    }
    let failureReason = selection?.refusal;
    if (command.launchFailed === true) {
      const receipt = yield* mapDispatchError(command)(
        commandReceipts.getByCommandId(
          WaveCoordinator.waveSeatCommandId(command.waveId, command.seatIndex),
        ),
      );
      failureReason =
        (Option.isSome(receipt) && receipt.value.status === "rejected"
          ? receipt.value.error
          : null) ?? WAVE_LAUNCH_EXHAUSTED;
    }
    if (seat !== undefined && selection?.modelSelection !== undefined) {
      const seatEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const seatEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
      const { brief, label, contextForkPin, ...target } = seat.target;
      const result = yield* Effect.exit(
        dispatchDelegatedTaskRequest(
          {
            ...target,
            modelSelection: selection.modelSelection,
            type: "delegated_task.request",
            commandId: command.commandId,
            parentThreadId: command.parentThreadId,
            parentRunId: wave.parent_run_id,
            parentNodeId: wave.parent_node_id,
            createdBy: "agent",
            creationSource: "mcp",
            task: brief,
            ...(label === undefined ? {} : { title: label }),
          },
          seatEvents,
          seatEffects,
          {
            waveId: command.waveId,
            seatIndex: command.seatIndex,
            ...(contextForkPin === undefined ? {} : { contextForkPin }),
            ...(wave.roster_name === null ? {} : { rosterName: wave.roster_name }),
          },
        ),
      );
      if (Exit.isSuccess(result)) {
        const launched = yield* Ref.get(seatEvents);
        const launchEffects = yield* Ref.get(seatEffects);
        yield* Ref.update(events, (existing) => [...existing, ...launched]);
        yield* Ref.update(effects, (existing) => [...existing, ...launchEffects]);
        return;
      }
      if (command.finalAttempt !== true || Cause.hasInterruptsOnly(result.cause))
        return yield* Effect.failCause(result.cause);
      yield* Effect.logWarning("Wave seat could not launch", {
        waveId: command.waveId,
        seatId: seat.seatId,
        cause: result.cause,
      });
      failureReason = waveLaunchFailureReason(Cause.squash(result.cause));
    }
    const reason =
      failureReason === undefined || stopping || legacySynthesis
        ? null
        : WaveCoordinator.boundLaunchFailureReason(failureReason);
    const plan = yield* mapDispatchError(command)(
      settleWaveMember({
        threadId: command.parentThreadId,
        waveId: command.waveId,
        seatIndex: command.seatIndex,
        status: stopping || legacySynthesis ? "cancelled" : "failed",
        now: yield* DateTime.now,
        parentRun: run,
      }).pipe(
        Effect.provideService(
          WaveCoordinator.SettlingLaunchFailure,
          reason === null
            ? undefined
            : { waveId: command.waveId, seatIndex: command.seatIndex, reason },
        ),
      ),
    );
    if (plan === undefined) return;
    for (const event of plan.events)
      yield* emit(events, command)<OrchestrationV2DomainEvent>(event);
    yield* Ref.update(effects, (existing) => [...existing, ...plan.effects]);
  });

  const assertQueuedWaveSeatModes = Effect.fn("Orchestrator.assertQueuedWaveSeatModes")(function* (
    command: OrchestrationV2ServerCommand,
    threadId: ThreadId,
    waveId: string,
  ) {
    const coordinator = eventSink.waves;
    if (coordinator === undefined) return;
    const members = yield* coordinator.unlaunchedTargets(waveId).pipe(mapDispatchError(command));
    for (const member of members) {
      const target = yield* WaveCoordinator.decodeSeatTarget(member.resolved_target_json).pipe(
        mapDispatchError(command),
      );
      yield* refuseAboveDispatchModeLimit(command, threadId, target);
    }
  });

  /** An interrupt that leaves children running stops no paused seat, so it must stay resumable. */
  const hasPausedWaveMember = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2Command, { type: "run.interrupt" }>,
    waveId: string,
    members: ReadonlyArray<{ readonly task_id: NodeId | null }>,
  ) {
    const { subagents } = yield* loadProjectionForCommand(command, ["subagents"], {
      subagentIds: members.flatMap((member) => (member.task_id === null ? [] : [member.task_id])),
    });
    return subagents.some(
      (task) => task.waveId === waveId && decodeDelegatedTaskRow(task)._tag === "Paused",
    );
  });

  const cancelQueuedWaveSeats = Effect.fn("Orchestrator.cancelQueuedWaveSeats")(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { type: "thread.stop" | "run.interrupt" | "wave.stop" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const coordinator = eventSink.waves;
    if (coordinator === undefined) return;
    const target =
      command.type === "wave.stop"
        ? yield* coordinator
            .find(command.threadId, { waveId: command.waveId })
            .pipe(mapDispatchError(command))
        : undefined;
    const waves =
      command.type === "wave.stop"
        ? target === undefined
          ? []
          : [target]
        : yield* coordinator.active(command.threadId).pipe(mapDispatchError(command));
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    for (const wave of waves) {
      if (command.type === "run.interrupt" && wave.parent_run_id !== command.runId) continue;
      if (command.type === "wave.stop" && wave.status === "settled") {
        yield* discardWaveNotices(command, events, wave.parent_run_id, now);
        continue;
      }
      const members = yield* mapDispatchError(command)(coordinator.members(wave.wave_id));
      const limit = yield* DispatchModeLimit;
      if (limit !== undefined)
        yield* assertQueuedWaveSeatModes(command, command.threadId, wave.wave_id);
      if (command.type === "wave.stop") {
        if (limit !== undefined) {
          const { subagents } = yield* loadProjectionForCommand(command, ["subagents"]);
          const localChildren = (tasks: ReadonlyArray<OrchestrationV2Subagent>) => {
            if (tasks.some((task) => task.origin === "app_owned" && task.remoteChild !== undefined))
              return Effect.fail(
                reject(
                  command,
                  "invalid",
                  "Cannot verify stop authority over a delegated task in a linked environment.",
                ),
              );
            return Effect.succeed(
              tasks.flatMap((task) =>
                task.origin === "app_owned" && task.childThreadId !== null
                  ? [task.childThreadId]
                  : [],
              ),
            );
          };
          const children = yield* localChildren(
            subagents.filter((task) => task.waveId === wave.wave_id),
          );
          yield* checkDelegatedStopModes(
            children,
            (id) => projectionStore.getThreadShell(id).pipe(mapDispatchError(command)),
            (id) =>
              projectionStore.getThreadRecords(id, ["subagents"]).pipe(
                Effect.catchTags({
                  ProjectionStoreThreadNotFoundError: () => Effect.succeed({ subagents: [] }),
                }),
                mapDispatchError(command),
                Effect.flatMap(({ subagents }) => localChildren(subagents)),
              ),
            (id, modes) =>
              Effect.gen(function* () {
                yield* refuseAboveDispatchModeLimit(command, id, modes);
                const nested = yield* coordinator.active(id).pipe(mapDispatchError(command));
                for (const wave of nested) {
                  yield* assertQueuedWaveSeatModes(command, id, wave.wave_id);
                }
              }),
          );
        }
        yield* Ref.update(effects, (pending) => [
          ...pending,
          delegatedTasksStopEffect({
            ...command,
            ...(limit === undefined
              ? {}
              : {
                  modeLimit: {
                    runtimeMode: limit.runtimeMode,
                    interactionMode: limit.interactionMode,
                  },
                }),
          }),
        ]);
        if (wave.status === "stopping") continue;
        yield* emitEvent({
          type: "wave.stopping",
          threadId: command.threadId,
          runId: wave.parent_run_id,
          occurredAt: now,
          payload: { waveId: command.waveId },
        });
        yield* discardWaveNotices(command, events, wave.parent_run_id, now);
      }
      const queued = members.flatMap((member) =>
        member.status === "queued" || member.status === "scheduled"
          ? [{ seatIndex: member.seat_index, status: "cancelled" as const }]
          : [],
      );
      const plan = WaveCoordinator.settledMembers(
        wave,
        members,
        queued,
        now,
        [],
        command.commandId,
        true,
      );
      // Its launched seats end after this commit, so the wave must refuse their pauses until then.
      // The interrupt or stop itself disposes the cohort and the notices it still owed.
      if (
        command.type !== "wave.stop" &&
        wave.status === "running" &&
        !plan.events.some((event) => event.type === "wave.settled") &&
        !(
          command.type === "run.interrupt" &&
          command.holdQueue !== true &&
          (yield* hasPausedWaveMember(command, wave.wave_id, members))
        )
      ) {
        yield* emitEvent({
          type: "wave.stopping",
          threadId: command.threadId,
          runId: wave.parent_run_id,
          occurredAt: now,
          payload: { waveId: wave.wave_id },
        });
      }
      for (const event of plan.events) yield* emitEvent<OrchestrationV2DomainEvent>(event);
    }
  });

  const discardWaveNotices = Effect.fn("Orchestrator.discardWaveNotices")(function* (
    command: Extract<OrchestrationV2Command, { type: "wave.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    parentRunId: RunId,
    now: DateTime.Utc,
  ) {
    const parent = yield* projectionStore
      .getRun(command.threadId, parentRunId)
      .pipe(mapDispatchError(command));
    const cohort = parent?.delegatedCompletion;
    if (parent === undefined || cohort?.disposition !== "open") return;
    const belongs = (notice: { readonly id: string; readonly wakeGroup?: string }) =>
      notice.wakeGroup === undefined &&
      notice.id.slice(0, notice.id.lastIndexOf(":")) === command.waveId;
    const pending = cohort.pendingWaveNotices ?? [];
    const notices = pending.filter((notice) => !belongs(notice));
    const delivery = cohort.delivery;
    if (delivery?.waveNotice !== undefined && belongs(delivery.waveNotice)) {
      const projection = yield* loadProjectionForCommand(command, ["messages", "subagents"], {
        messageIds: [delivery.messageId],
        subagentRunIds: [parentRunId],
      });
      const deliveryRunId = projection.messages[0]?.runId;
      const deliveryRun =
        deliveryRunId == null
          ? undefined
          : yield* projectionStore
              .getRun(command.threadId, deliveryRunId)
              .pipe(mapDispatchError(command));
      if (deliveryRun?.status === "queued") {
        const records = yield* loadProjectionForCommand(command, ["nodes", "attempts"], {
          nodeIds: deliveryRun.rootNodeId === null ? [] : [deliveryRun.rootNodeId],
        });
        yield* emitQueuedRunCancellation({
          command,
          events,
          projection: records,
          run: deliveryRun,
          now,
        });
      }
      yield* advanceDelegatedCompletionDelivery({
        command,
        events,
        projection,
        now,
        parentRun: parent,
        cohort: { ...cohort, pendingWaveNotices: notices },
      }).pipe(mapDispatchError(command));
    } else if (notices.length !== pending.length) {
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: command.threadId,
        runId: parentRunId,
        occurredAt: now,
        payload: {
          ...parent,
          delegatedCompletion: { ...cohort, pendingWaveNotices: notices },
        },
      });
    }
  });

  return {
    dispatchWaveRequest,
    dispatchWaveSeat,
    cancelQueuedWaveSeats,
  };
};
