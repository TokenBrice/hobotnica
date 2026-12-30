import {
  type ChatAttachment,
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2RunStatus,
  type OrchestrationV2TurnItem,
  type ProviderInteractionMode,
  type ProviderDriverKind,
  type ProviderReplayTranscript,
  type ProviderUserInputAnswers,
  type RuntimeMode,
} from "@hobotnica/contracts";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type {
  OrchestratorV2ScenarioResult,
  OrchestratorV2ScenarioStep,
} from "../OrchestratorScenario.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type { RuntimePolicyV2Override } from "../../RuntimePolicy.ts";

export type OrchestratorFixtureInputStep =
  | {
      readonly type: "message";
      readonly text: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
    }
  | {
      /** Forks the thread at a run into a second thread, then sends `text` there. */
      readonly type: "fork";
      readonly fromRunIndex: number;
      readonly text: string;
    }
  | {
      readonly type: "queue_message";
      readonly text: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly createdBy?: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" }
      >["createdBy"];
      readonly creationSource?: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" }
      >["creationSource"];
    }
  | {
      readonly type: "cancel_queued_run";
      readonly targetRunIndex: number;
    }
  | {
      readonly type: "await_run_status";
      readonly targetRunIndex: number;
      readonly status: OrchestrationV2RunStatus;
      readonly waitForTurnItemType?: OrchestrationV2TurnItem["type"];
      readonly waitForSubagentAssistantText?: string;
    }
  | {
      readonly type: "capture_shell_snapshot";
      readonly key: string;
    }
  | {
      readonly type: "release_replay_gate";
      readonly label: string;
    }
  | {
      readonly type: "steer";
      readonly text: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly targetRunIndex: number;
    }
  | {
      readonly type: "restart";
      readonly text: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly targetRunIndex: number;
    }
  | {
      readonly type: "interrupt";
      readonly targetRunIndex: number;
      readonly waitForTurnItemType?: OrchestrationV2TurnItem["type"];
      /** With waitForTurnItemType: wait until that item has this status. */
      readonly waitForTurnItemStatus?: OrchestrationV2TurnItem["status"];
      /** With waitForTurnItemType: wait for it in one of the run's subagent threads. */
      readonly inSubagentThread?: boolean;
    }
  | {
      readonly type: "stop_background_work";
      readonly targetRunIndex: number;
    }
  | {
      readonly type: "approve_next_runtime_request";
      readonly decision?: Extract<
        OrchestrationV2Command,
        { readonly type: "runtime-request.respond" }
      >["decision"];
      readonly shellSnapshotKeyWhilePending?: string;
    }
  | {
      readonly type: "answer_next_user_input_request";
      readonly answers: ProviderUserInputAnswers;
    }
  | {
      readonly type: "advance_clock";
      readonly duration: Duration.Input;
      /** The jump idle-releases the provider session; later steps wait for that release. */
      readonly releasesProviderSession?: boolean;
    }
  | {
      /** Picks another model of the same provider instance; later messages use it. */
      readonly type: "set_model";
      readonly model: string;
    };

export interface OrchestratorFixtureInput {
  readonly interactionMode?: ProviderInteractionMode;
  readonly runtimeMode?: RuntimeMode;
  /** Files committed before replay, keyed by relative path; seed the same files when recording so workspace reads match. */
  readonly workspaceFiles?: Readonly<Record<string, string>>;
  readonly steps: ReadonlyArray<OrchestratorFixtureInputStep>;
}

export interface ProviderOrchestratorReplayVariant {
  readonly driver: ProviderDriverKind;
  readonly transcriptFile: URL;
  readonly recordedScenario?: string;
  readonly transcriptEntriesThroughLabel?: string;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicyOverride?: RuntimePolicyV2Override;
  readonly runContinuationWorker?: boolean;
  readonly expectedAbsentWorkspacePaths?: ReadonlyArray<string>;
  readonly assertOutput: (
    result: OrchestratorV2ScenarioResult,
    transcript: ProviderReplayTranscript,
  ) => void;
}

export interface OrchestratorReplayFixture {
  readonly name: string;
  readonly buildInput: () => OrchestratorFixtureInput;
  readonly providers: ReadonlyArray<ProviderOrchestratorReplayVariant>;
}

export interface MaterializedOrchestratorFixtureInput {
  readonly commands: ReadonlyArray<OrchestrationV2Command>;
  readonly steps: ReadonlyArray<OrchestratorV2ScenarioStep>;
  readonly projectionThreadIds: ReadonlyArray<ThreadId>;
}

export interface FixtureIds {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
}

function createThreadCommand(input: {
  readonly commandId: CommandId;
  readonly ids: FixtureIds;
  readonly scenario: string;
  readonly modelSelection: ModelSelection;
  readonly interactionMode?: ProviderInteractionMode;
  readonly runtimeMode?: RuntimeMode;
}): OrchestrationV2Command {
  return {
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: input.commandId,
    threadId: input.ids.threadId,
    projectId: input.ids.projectId,
    title: `Replay fixture: ${input.scenario}`,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: input.interactionMode ?? "default",
    branch: null,
    worktreePath: null,
  };
}

function dispatchMessageCommand(input: {
  readonly commandId: CommandId;
  readonly ids: FixtureIds;
  readonly modelSelection: ModelSelection;
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly createdBy?: Extract<
    OrchestrationV2Command,
    { readonly type: "message.dispatch" }
  >["createdBy"];
  readonly creationSource?: Extract<
    OrchestrationV2Command,
    { readonly type: "message.dispatch" }
  >["creationSource"];
  readonly dispatchMode?: Extract<
    OrchestrationV2Command,
    { readonly type: "message.dispatch" }
  >["dispatchMode"];
}): OrchestrationV2Command {
  return {
    type: "message.dispatch",
    createdBy: input.createdBy ?? "user",
    creationSource: input.creationSource ?? "web",
    commandId: input.commandId,
    threadId: input.ids.threadId,
    messageId: input.messageId,
    text: input.text,
    attachments: [...(input.attachments ?? [])],
    modelSelection: input.modelSelection,
    dispatchMode: input.dispatchMode ?? { type: "start_immediately" },
  };
}

export function materializeFixtureInput(input: {
  readonly scenario: string;
  readonly fixtureInput: OrchestratorFixtureInput;
  readonly driver: ProviderDriverKind;
  readonly modelSelection: ModelSelection;
}): Effect.Effect<
  MaterializedOrchestratorFixtureInput,
  IdAllocator.IdAllocatorV2Error,
  IdAllocator.IdAllocatorV2
> {
  return Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projectId = yield* idAllocator.allocate.project({ fixtureName: input.scenario });
    const threadId = yield* idAllocator.allocate.thread({
      fixtureName: input.scenario,
      projectId,
    });
    const ids = { threadId, projectId } satisfies FixtureIds;
    const commands: Array<OrchestrationV2Command> = [];
    const steps: Array<OrchestratorV2ScenarioStep> = [];
    let messageIndex = 0;
    let runIndex = 0;
    let forkThreadId: ThreadId | undefined;
    const activeRunDispatchKeys = new Set<string>();

    const runIdFor = (runOrdinal: number) =>
      idAllocator.derive.run({ threadId: ids.threadId, ordinal: runOrdinal });

    // A `set_model` step changes the selection every later message carries.
    let modelSelection = input.modelSelection;
    const pushDispatch = (
      command: OrchestrationV2Command,
      options: {
        readonly await?: boolean;
        readonly key?: string;
        readonly advanceClockAfter?: boolean;
      } = {},
    ) => {
      commands.push(command);
      steps.push({
        type: "dispatch",
        command,
        await: options.await ?? true,
        ...(options.key === undefined ? {} : { key: options.key }),
      });
      if (options.advanceClockAfter ?? true) {
        steps.push({ type: "advance_clock", duration: "1 millis" });
      }
    };

    pushDispatch(
      createThreadCommand({
        commandId: yield* idAllocator.allocate.command({
          fixtureName: input.scenario,
          commandName: "thread-create",
        }),
        ids,
        scenario: input.scenario,
        modelSelection,
        ...(input.fixtureInput.interactionMode === undefined
          ? {}
          : { interactionMode: input.fixtureInput.interactionMode }),
        ...(input.fixtureInput.runtimeMode === undefined
          ? {}
          : { runtimeMode: input.fixtureInput.runtimeMode }),
      }),
    );

    // Multiple requests keep runs busy between answers; wait for each request, not thread idle.
    const answersNext = (stepIndex: number) => {
      const next = input.fixtureInput.steps[stepIndex + 1]?.type;
      return next === "approve_next_runtime_request" || next === "answer_next_user_input_request";
    };
    for (const [stepIndex, step] of input.fixtureInput.steps.entries()) {
      switch (step.type) {
        case "message":
          messageIndex += 1;
          runIndex += 1;
          {
            const nextStep = input.fixtureInput.steps[stepIndex + 1];
            const shouldRunInBackground =
              (nextStep !== undefined &&
                ((nextStep.type === "interrupt" && nextStep.targetRunIndex === runIndex) ||
                  nextStep.type === "queue_message" ||
                  (nextStep.type === "restart" && nextStep.targetRunIndex === runIndex) ||
                  // Continuations start while busy; waiting for idle would deadlock.
                  (nextStep.type === "await_run_status" && nextStep.targetRunIndex > runIndex))) ||
              nextStep?.type === "approve_next_runtime_request" ||
              nextStep?.type === "answer_next_user_input_request";
            const key = `run:${runIndex}`;
            pushDispatch(
              dispatchMessageCommand({
                commandId: yield* idAllocator.allocate.command({
                  fixtureName: input.scenario,
                  commandName: `message-${messageIndex}`,
                }),
                ids,
                modelSelection,
                messageId: yield* idAllocator.allocate.message({
                  threadId: ids.threadId,
                  ordinal: messageIndex,
                }),
                text: step.text,
                ...(step.attachments === undefined ? {} : { attachments: step.attachments }),
              }),
              shouldRunInBackground ? { await: false, key } : undefined,
            );
            if (shouldRunInBackground) {
              activeRunDispatchKeys.add(key);
            } else if (
              !(
                nextStep !== undefined &&
                (nextStep.type === "steer" || nextStep.type === "restart") &&
                nextStep.targetRunIndex === runIndex
              )
            ) {
              steps.push({ type: "await_thread_idle", threadId: ids.threadId });
            }
          }
          break;
        case "queue_message": {
          messageIndex += 1;
          runIndex += 1;
          const nextStep = input.fixtureInput.steps[stepIndex + 1];
          pushDispatch(
            dispatchMessageCommand({
              commandId: yield* idAllocator.allocate.command({
                fixtureName: input.scenario,
                commandName: `queue-message-${messageIndex}`,
              }),
              ids,
              modelSelection,
              messageId: yield* idAllocator.allocate.message({
                threadId: ids.threadId,
                ordinal: messageIndex,
              }),
              text: step.text,
              ...(step.createdBy === undefined ? {} : { createdBy: step.createdBy }),
              ...(step.creationSource === undefined ? {} : { creationSource: step.creationSource }),
              ...(step.attachments === undefined ? {} : { attachments: step.attachments }),
              dispatchMode: { type: "queue_after_active" },
            }),
          );
          const shouldSkipQueueBarrier =
            nextStep?.type === "queue_message" ||
            (nextStep?.type === "cancel_queued_run" && nextStep.targetRunIndex === runIndex);
          if (!shouldSkipQueueBarrier) {
            const queueBarrierKey =
              Array.from(activeRunDispatchKeys).at(-1) ?? `run:${runIndex - 1}`;
            activeRunDispatchKeys.delete(queueBarrierKey);
            steps.push({ type: "await", key: queueBarrierKey });
            steps.push({ type: "await_thread_idle", threadId: ids.threadId });
          }
          break;
        }
        case "cancel_queued_run":
          pushDispatch({
            type: "queued-run.cancel",
            commandId: yield* idAllocator.allocate.command({
              fixtureName: input.scenario,
              commandName: `cancel-queued-run-${step.targetRunIndex}`,
            }),
            threadId: ids.threadId,
            runId: runIdFor(step.targetRunIndex),
          });
          break;
        case "await_run_status":
          steps.push({
            type: "await_run_status",
            threadId: ids.threadId,
            runId: runIdFor(step.targetRunIndex),
            status: step.status,
          });
          if (step.waitForTurnItemType !== undefined) {
            steps.push({
              type: "await_run_turn_item",
              threadId: ids.threadId,
              runId: runIdFor(step.targetRunIndex),
              itemType: step.waitForTurnItemType,
            });
          }
          if (step.waitForSubagentAssistantText !== undefined) {
            steps.push({
              type: "await_run_turn_item",
              threadId: ids.threadId,
              runId: runIdFor(step.targetRunIndex),
              itemType: "assistant_message",
              inSubagentThreads: true,
              textIncludes: step.waitForSubagentAssistantText,
            });
          }
          break;
        case "capture_shell_snapshot":
          steps.push({ type: "capture_shell_snapshot", key: step.key });
          break;
        case "release_replay_gate":
          steps.push({ type: "release_replay_gate", label: step.label });
          break;
        case "answer_next_user_input_request":
          pushDispatch(
            {
              type: "runtime-request.respond",
              commandId: yield* idAllocator.allocate.command({
                fixtureName: input.scenario,
                commandName: `answer-user-input-request-${messageIndex}`,
              }),
              threadId: ids.threadId,
              requestId: yield* idAllocator.allocate.runtimeRequest({
                driver: input.driver,
                nativeRequestId: `fixture-placeholder-${messageIndex}`,
              }),
              answers: step.answers,
            },
            { advanceClockAfter: false },
          );
          steps[steps.length - 1] = {
            type: "respond_to_next_runtime_request",
            threadId: ids.threadId,
            commandId: commands.at(-1)!.commandId,
            answers: step.answers,
          };
          steps.push({ type: "advance_clock", duration: "1 millis" });
          if (!answersNext(stepIndex)) {
            steps.push({ type: "await_thread_idle", threadId: ids.threadId });
          }
          break;
        case "approve_next_runtime_request":
          pushDispatch(
            {
              type: "runtime-request.respond",
              commandId: yield* idAllocator.allocate.command({
                fixtureName: input.scenario,
                commandName: `approve-runtime-request-${messageIndex}`,
              }),
              threadId: ids.threadId,
              requestId: yield* idAllocator.allocate.runtimeRequest({
                driver: input.driver,
                nativeRequestId: `fixture-placeholder-${messageIndex}`,
              }),
              decision: step.decision ?? "accept",
            },
            { advanceClockAfter: false },
          );
          steps[steps.length - 1] = {
            type: "respond_to_next_runtime_request",
            threadId: ids.threadId,
            commandId: commands.at(-1)!.commandId,
            decision: step.decision ?? "accept",
            ...(step.shellSnapshotKeyWhilePending === undefined
              ? {}
              : { shellSnapshotKeyWhilePending: step.shellSnapshotKeyWhilePending }),
          };
          steps.push({ type: "advance_clock", duration: "1 millis" });
          if (!answersNext(stepIndex)) {
            steps.push({ type: "await_thread_idle", threadId: ids.threadId });
          }
          break;
        case "steer":
          messageIndex += 1;
          steps.push({
            type: "await_run_steerable",
            threadId: ids.threadId,
            runId: runIdFor(step.targetRunIndex),
          });
          pushDispatch(
            dispatchMessageCommand({
              commandId: yield* idAllocator.allocate.command({
                fixtureName: input.scenario,
                commandName: `steer-${messageIndex}`,
              }),
              ids,
              modelSelection,
              messageId: yield* idAllocator.allocate.message({
                threadId: ids.threadId,
                ordinal: messageIndex,
              }),
              text: step.text,
              ...(step.attachments === undefined ? {} : { attachments: step.attachments }),
              dispatchMode: {
                type: "steer_active",
                targetRunId: runIdFor(step.targetRunIndex),
              },
            }),
          );
          {
            const nextStepType = input.fixtureInput.steps[stepIndex + 1]?.type;
            if (
              nextStepType !== "approve_next_runtime_request" &&
              nextStepType !== "answer_next_user_input_request"
            ) {
              if (activeRunDispatchKeys.delete(`run:${step.targetRunIndex}`)) {
                steps.push({ type: "await", key: `run:${step.targetRunIndex}` });
              }
              steps.push({ type: "await_thread_idle", threadId: ids.threadId });
            }
          }
          break;
        case "restart":
          messageIndex += 1;
          steps.push({
            type: "await_run_steerable",
            threadId: ids.threadId,
            runId: runIdFor(step.targetRunIndex),
          });
          pushDispatch(
            dispatchMessageCommand({
              commandId: yield* idAllocator.allocate.command({
                fixtureName: input.scenario,
                commandName: `restart-${messageIndex}`,
              }),
              ids,
              modelSelection,
              messageId: yield* idAllocator.allocate.message({
                threadId: ids.threadId,
                ordinal: messageIndex,
              }),
              text: step.text,
              ...(step.attachments === undefined ? {} : { attachments: step.attachments }),
              dispatchMode: {
                type: "restart_active",
                targetRunId: runIdFor(step.targetRunIndex),
              },
            }),
          );
          {
            const nextStepType = input.fixtureInput.steps[stepIndex + 1]?.type;
            if (
              nextStepType !== "approve_next_runtime_request" &&
              nextStepType !== "answer_next_user_input_request"
            ) {
              if (activeRunDispatchKeys.delete(`run:${step.targetRunIndex}`)) {
                steps.push({ type: "await", key: `run:${step.targetRunIndex}` });
              }
              steps.push({ type: "await_thread_idle", threadId: ids.threadId });
            }
          }
          break;
        case "interrupt":
          steps.push({
            type: "await_run_steerable",
            threadId: ids.threadId,
            runId: runIdFor(step.targetRunIndex),
          });
          if (step.waitForTurnItemType !== undefined) {
            steps.push({
              type: "await_run_turn_item",
              threadId: ids.threadId,
              runId: runIdFor(step.targetRunIndex),
              itemType: step.waitForTurnItemType,
              ...(step.waitForTurnItemStatus === undefined
                ? {}
                : { itemStatus: step.waitForTurnItemStatus }),
              ...(step.inSubagentThread === true ? { inSubagentThreads: true } : {}),
            });
          }
          pushDispatch(
            {
              type: "run.interrupt",
              commandId: yield* idAllocator.allocate.command({
                fixtureName: input.scenario,
                commandName: `interrupt-${step.targetRunIndex}`,
              }),
              threadId: ids.threadId,
              runId: runIdFor(step.targetRunIndex),
            },
            { advanceClockAfter: false },
          );
          if (activeRunDispatchKeys.delete(`run:${step.targetRunIndex}`)) {
            steps.push({ type: "await", key: `run:${step.targetRunIndex}` });
          }
          steps.push({ type: "advance_clock", duration: "1 millis" });
          steps.push({ type: "await_thread_idle", threadId: ids.threadId });
          break;
        case "stop_background_work":
          steps.push({ type: "await_thread_idle", threadId: ids.threadId });
          steps.push({ type: "capture_shell_snapshot", key: "before-stop" });
          pushDispatch(
            {
              type: "run.interrupt",
              commandId: yield* idAllocator.allocate.command({
                fixtureName: input.scenario,
                commandName: `stop-background-work-${step.targetRunIndex}`,
              }),
              threadId: ids.threadId,
              runId: runIdFor(step.targetRunIndex),
              holdQueue: true,
            },
            { advanceClockAfter: false },
          );
          steps.push({ type: "await_no_background_work", threadId: ids.threadId });
          break;
        case "advance_clock":
          steps.push({
            type: "advance_clock",
            duration: step.duration,
            ...(step.releasesProviderSession === true
              ? { awaitProviderSessionRelease: ids.threadId }
              : {}),
          });
          break;
        case "set_model":
          modelSelection = { ...input.modelSelection, model: step.model };
          pushDispatch({
            type: "thread.model-selection.set",
            commandId: yield* idAllocator.allocate.command({
              fixtureName: input.scenario,
              commandName: `set-model-${step.model}`,
            }),
            threadId: ids.threadId,
            modelSelection,
          });
          break;
        case "fork":
          {
            const targetThreadId = yield* idAllocator.allocate.thread({
              fixtureName: `${input.scenario}-fork`,
              projectId: ids.projectId,
            });
            forkThreadId = targetThreadId;
            pushDispatch({
              type: "thread.fork",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* idAllocator.allocate.command({
                fixtureName: input.scenario,
                commandName: "thread-fork",
              }),
              sourceThreadId: ids.threadId,
              targetThreadId,
              sourcePoint: { type: "run", runId: runIdFor(step.fromRunIndex) },
              title: "Forked thread",
            });
            pushDispatch(
              dispatchMessageCommand({
                commandId: yield* idAllocator.allocate.command({
                  fixtureName: input.scenario,
                  commandName: "fork-message",
                }),
                ids: { ...ids, threadId: targetThreadId },
                modelSelection,
                messageId: yield* idAllocator.allocate.message({
                  threadId: targetThreadId,
                  ordinal: 1,
                }),
                text: step.text,
              }),
            );
            steps.push({ type: "await_thread_idle", threadId: targetThreadId });
          }
          break;
      }
    }

    if (activeRunDispatchKeys.size > 0) {
      steps.push({ type: "await_all" });
      steps.push({ type: "await_thread_idle", threadId: ids.threadId });
    }

    return {
      commands,
      steps,
      projectionThreadIds:
        forkThreadId === undefined ? [ids.threadId] : [ids.threadId, forkThreadId],
    };
  });
}
