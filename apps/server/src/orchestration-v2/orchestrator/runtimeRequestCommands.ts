import {
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type ProviderUserInputAnswers,
  type OrchestrationV2RuntimeRequest,
  resolveProjectProviderInstanceEnabled,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { isActiveRun } from "../CommandPolicy.ts";
import { DispatchModeLimit } from "../DispatchModeLimit.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import type { OrchestratorServices } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import { OrchestratorCommandRejectedError, OrchestratorProjectionError, reject } from "./errors.ts";
import {
  RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE,
  type RuntimeResponseCommand,
  INVALID_USER_INPUT_ANSWERS_MESSAGE,
  normalizeUserInputAnswers,
  isMessageQuestionAnswer,
  providerTurnForRun,
} from "./helpers.ts";
import type { MessageDispatch } from "./messageDispatch.ts";
import type { RunControl } from "./runControl.ts";
import type { SubagentFollowup } from "./subagentFollowup.ts";

const noneSelected = (question: OrchestrationV2UserInputQuestion, answer: unknown) =>
  question.multiSelect === true &&
  question.required !== true &&
  Array.isArray(answer) &&
  answer.length === 0;

export function questionAnswerProblem(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  answers: ProviderUserInputAnswers,
  mode: OrchestrationV2RuntimeRequest["responseCapability"]["type"],
  attachmentAnswerIds?: ReadonlySet<string>,
) {
  const ids = new Set(questions.map(({ id }) => id));
  if (Object.keys(answers).some((id) => !ids.has(id))) {
    return "Use only question IDs from this request.";
  }
  for (const question of questions) {
    const answer = answers[question.id];
    if (
      question.required !== false &&
      !isMessageQuestionAnswer(answer) &&
      !attachmentAnswerIds?.has(question.id) &&
      !(mode === "message" && noneSelected(question, answer))
    )
      return "Answer each required question before sending.";
  }
  return undefined;
}

export interface RuntimeRequestCommandsDeps
  extends
    Pick<
      OrchestratorServices,
      "idAllocator" | "projectionStore" | "providerSessions" | "serverSettings"
    >,
    Pick<OrchestratorCore, "emit" | "mapDispatchError" | "nextTurnItemOrdinal">,
    Pick<RunControl, "refuseAboveDispatchModeLimit">,
    Pick<MessageDispatch, "dispatchMessage" | "turnStartedModes">,
    Pick<SubagentFollowup, "recordSubagentFollowup"> {}

/** Answers to approvals, questions and secret cards. */
export const makeRuntimeRequestCommands = (ctx: RuntimeRequestCommandsDeps) => {
  const {
    dispatchMessage,
    emit,
    idAllocator,
    mapDispatchError,
    nextTurnItemOrdinal,
    projectionStore,
    providerSessions,
    recordSubagentFollowup,
    refuseAboveDispatchModeLimit,
    serverSettings,
    turnStartedModes,
  } = ctx;

  const validateQuestionAttachments = Effect.fn("Orchestrator.validateQuestionAttachments")(
    function* (
      command: RuntimeResponseCommand,
      {
        request,
        item,
      }: Effect.Success<ReturnType<typeof projectionStore.getRuntimeResponseContext>>,
    ) {
      if (command.attachmentsByQuestionId === undefined) return;
      const questionIds = Object.keys(command.attachmentsByQuestionId);
      if (questionIds.length === 0) return;
      if (
        request?.kind !== "user_input" ||
        request.status !== "pending" ||
        request.responseCapability.type === "not_resumable" ||
        item?.type !== "user_input_request" ||
        command.decision === "cancel" ||
        command.decision === "decline" ||
        questionIds.some(
          (id) =>
            !item.questions.some(
              (question) =>
                question.id === id &&
                (request.responseCapability.type === "message"
                  ? question.attachmentsAllowedInMessage === true
                  : question.attachmentsAllowed === true),
            ),
        )
      ) {
        return yield* new OrchestratorCommandRejectedError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Attachments require an eligible pending question and an answer.",
        });
      }
    },
  );

  const dispatchRuntimeRequestRespond = Effect.fn("Orchestrator.dispatchRuntimeRequestRespond")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "runtime-request.respond" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const context = yield* projectionStore
        .getRuntimeResponseContext(command.threadId, command.requestId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      yield* validateQuestionAttachments(command, context);
      const runtimeRequest = context.request;
      if (runtimeRequest === undefined) {
        return yield* reject(
          command,
          "not_found",
          `Runtime request ${command.requestId} was not found.`,
        );
      }
      if (runtimeRequest.status !== "pending") {
        return yield* reject(
          command,
          "invalid",
          `Runtime request ${command.requestId} is ${runtimeRequest.status}.`,
        );
      }
      if (runtimeRequest.responseCapability.type === "not_resumable") {
        return yield* reject(command, "invalid", runtimeRequest.responseCapability.reason);
      }
      if (
        command.feedback !== undefined &&
        (runtimeRequest.responseCapability.type !== "live" ||
          !runtimeRequest.responseCapability.supportsFeedback ||
          runtimeRequest.kind === "user_input" ||
          command.decision !== "decline" ||
          !command.feedback.trim())
      ) {
        return yield* reject(
          command,
          "invalid",
          "Feedback requires a live approval that supports it and a decline decision.",
        );
      }
      const providerSessionId =
        runtimeRequest.responseCapability.type === "live"
          ? runtimeRequest.responseCapability.providerSessionId
          : null;
      if (providerSessionId !== null && (yield* DispatchModeLimit) !== undefined) {
        // The answer goes into the turn that asked, which keeps the modes it started with.
        const live = yield* projectionStore
          .getThreadRecords(command.threadId, ["runs", "attempts"])
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        yield* refuseAboveDispatchModeLimit(
          command,
          command.threadId,
          turnStartedModes(
            live.attempts,
            live.runs.find((run) => run.id === context.node?.runId),
          ),
        );
      }
      const providerSession = context.session;
      if (providerSessionId !== null && providerSession === undefined) {
        return yield* reject(
          command,
          "not_found",
          `Provider session ${providerSessionId} was not found.`,
        );
      }
      const attachmentsByQuestionId = Object.values(command.attachmentsByQuestionId ?? {}).some(
        (attachments) => attachments.length > 0,
      )
        ? command.attachmentsByQuestionId
        : undefined;
      let answers = command.answers ?? (attachmentsByQuestionId === undefined ? undefined : {});
      if (runtimeRequest.kind === "user_input" && answers !== undefined) {
        answers = yield* normalizeUserInputAnswers(answers).pipe(
          Effect.catch(() => reject(command, "invalid", INVALID_USER_INPUT_ANSWERS_MESSAGE)),
        );
      }

      const approvalTurnItem = context.item;
      const resolvedNodeStatus =
        command.decision === "decline" || command.decision === "cancel"
          ? ("cancelled" as const)
          : ("completed" as const);
      const attachmentAnswerIds = new Set(
        Object.entries(attachmentsByQuestionId ?? {}).flatMap(([id, files]) =>
          files.length > 0 ? [id] : [],
        ),
      );
      const replies: string[] = [];
      const answering = resolvedNodeStatus !== "cancelled";
      if (
        answering &&
        (runtimeRequest.kind === "user_input" ||
          runtimeRequest.responseCapability.type === "message")
      ) {
        if (approvalTurnItem?.type !== "user_input_request") {
          return yield* reject(
            command,
            "not_found",
            "The question for this request was not found.",
          );
        }
        const problem = questionAnswerProblem(
          approvalTurnItem.questions,
          answers ?? {},
          runtimeRequest.responseCapability.type,
          attachmentAnswerIds,
        );
        if (problem !== undefined) return yield* reject(command, "invalid", problem);
      }
      if (
        answering &&
        runtimeRequest.responseCapability.type === "message" &&
        approvalTurnItem?.type === "user_input_request"
      ) {
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(mapDispatchError(command));
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        if (
          !resolveProjectProviderInstanceEnabled(
            settings,
            thread.projectId,
            thread.providerInstanceId,
          )
        ) {
          return yield* reject(command, "invalid", "The provider for this project is disabled.");
        }
        for (const question of approvalTurnItem.questions) {
          const answer = answers?.[question.id];
          if (noneSelected(question, answer) && !attachmentAnswerIds.has(question.id)) {
            replies.push(`${question.question}\nNone selected`);
            continue;
          }
          const answered = isMessageQuestionAnswer(answer);
          // Clients send "" for a skipped optional question or an attachment-only answer.
          if (!answered && !attachmentAnswerIds.has(question.id)) continue;
          if (!answered) {
            replies.push(question.question);
            continue;
          }
          const text = typeof answer === "string" ? answer : answer.join(", ");
          replies.push(`${question.question}\n${text.trim()}`);
        }
        if (replies.length === 0) {
          return yield* reject(command, "invalid", "Enter an answer before sending.");
        }
      }

      const now = yield* DateTime.now;
      const resolvedRequest = {
        ...runtimeRequest,
        status: "resolved" as const,
        resolvedAt: now,
        ...(command.decision === undefined ? {} : { decision: command.decision }),
        ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
        ...(answers === undefined ? {} : { answers }),
      };
      const emitEvent = emit(events, command);
      const requestNode = context.node;
      if (command.feedback !== undefined) {
        const messageId = MessageId.make(`approval-feedback:${command.requestId}`);
        // Record the reply for every client without dispatching a prompt to the parent agent.
        yield* emitEvent({
          type: "message.updated",
          threadId: command.threadId,
          ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
          nodeId: runtimeRequest.nodeId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId: command.threadId,
            runId: requestNode?.runId ?? null,
            nodeId: runtimeRequest.nodeId,
            role: "user",
            text: command.feedback,
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
          nodeId: runtimeRequest.nodeId,
          occurredAt: now,
          payload: {
            id: idAllocator.derive.userTurnItem({ messageId }),
            threadId: command.threadId,
            runId: requestNode?.runId ?? null,
            nodeId: runtimeRequest.nodeId,
            providerThreadId:
              context.item?.providerThreadId ?? requestNode?.providerThreadId ?? null,
            providerTurnId: runtimeRequest.providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: yield* projectionStore
              .getNextTurnItemOrdinal(command.threadId)
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
                ),
              ),
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId,
            inputIntent: "steer",
            text: command.feedback,
            attachments: [],
            createdBy: "user",
            creationSource: "server",
          },
        });
      }
      yield* emitEvent({
        type: "runtime-request.updated",
        threadId: command.threadId,
        ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
        nodeId: runtimeRequest.nodeId,
        ...(providerSession === undefined
          ? {}
          : {
              driver: providerSession.driver,
              providerInstanceId: providerSession.providerInstanceId,
            }),
        occurredAt: now,
        payload: resolvedRequest,
      });
      if (requestNode !== undefined) {
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
          nodeId: requestNode.id,
          ...(providerSession === undefined
            ? {}
            : {
                driver: providerSession.driver,
                providerInstanceId: providerSession.providerInstanceId,
              }),
          occurredAt: now,
          payload: {
            ...requestNode,
            status: resolvedNodeStatus,
            completedAt: now,
          },
        });
      }

      if (approvalTurnItem !== undefined) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          ...(approvalTurnItem.runId === null ? {} : { runId: approvalTurnItem.runId }),
          ...(approvalTurnItem.nodeId === null ? {} : { nodeId: approvalTurnItem.nodeId }),
          ...(providerSession === undefined
            ? {}
            : {
                driver: providerSession.driver,
                providerInstanceId: providerSession.providerInstanceId,
              }),
          occurredAt: now,
          payload: {
            ...approvalTurnItem,
            ...(approvalTurnItem.type === "user_input_request" && answers !== undefined
              ? {
                  questionAnswer: {
                    requestId: command.requestId,
                    answers,
                    attachmentsByQuestionId: command.attachmentsByQuestionId ?? {},
                    questionTextById: Object.fromEntries(
                      approvalTurnItem.questions.map((question) => [
                        question.id,
                        question.question,
                      ]),
                    ),
                  },
                }
              : {}),
            status: resolvedNodeStatus,
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      if (runtimeRequest.responseCapability.type === "message") {
        if (resolvedNodeStatus === "cancelled") return;
        let dispatchMode: Extract<
          OrchestrationV2Command,
          { type: "message.dispatch" }
        >["dispatchMode"] = {
          type: "queue_after_active",
        };
        const {
          run: activeRun,
          providerThread: activeProviderThread,
          providerTurn: activeProviderTurn,
        } = yield* projectionStore
          .getRunningTurnContext(command.threadId)
          .pipe(mapDispatchError(command));
        if (activeRun && activeProviderTurn && activeProviderThread?.providerSessionId) {
          const activeSession = yield* providerSessions
            .get(activeProviderThread.providerSessionId)
            .pipe(mapDispatchError(command));
          if (
            Option.isSome(activeSession) &&
            activeSession.value.providerSession.capabilities.turns.supportsActiveSteering
          ) {
            dispatchMode = { type: "steer_active", targetRunId: activeRun.id };
          }
        }
        const answer = {
          type: "message.dispatch" as const,
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: MessageId.make(`async-answer:${command.requestId}`),
          text: replies.join("\n\n"),
          attachments: Object.values(command.attachmentsByQuestionId ?? {}).flat(),
          createdBy: "user" as const,
          creationSource: "server" as const,
          dispatchMode,
        };
        yield* dispatchMessage(
          answer,
          events,
          effects,
          undefined,
          requestNode?.runId ?? approvalTurnItem?.runId ?? undefined,
        );
        return yield* recordSubagentFollowup(answer, events).pipe(mapDispatchError(answer));
      }
      if (providerSessionId === null) return;
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:runtime-request.respond:${command.requestId}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "runtime-request.respond",
            providerSessionId,
            requestId: command.requestId,
            ...(command.decision === undefined ? {} : { decision: command.decision }),
            ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
            ...(answers === undefined ? {} : { answers }),
            ...(attachmentsByQuestionId === undefined ? {} : { attachmentsByQuestionId }),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    },
  );

  /**
   * Respond resolves the request before delivery, and a failed delivery cannot
   * tell whether the provider is still waiting, so the answer stays recorded and
   * the timeline shows the failure instead of a run spinning with no question.
   */
  const dispatchRuntimeRequestDeliveryFail = Effect.fn(
    "Orchestrator.dispatchRuntimeRequestDeliveryFail",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "runtime-request.delivery.fail" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(mapDispatchError(command));
    if (thread.deletedAt !== null) return;
    const node = (yield* projectionStore
      .getRuntimeResponseContext(command.threadId, command.requestId)
      .pipe(mapDispatchError(command))).node;
    if (node === undefined) return;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: command.threadId,
      ...(node.runId === null ? {} : { runId: node.runId }),
      nodeId: node.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`turn-item:runtime-request-delivery-failure:${command.requestId}`),
        threadId: command.threadId,
        runId: node.runId,
        nodeId: node.id,
        providerThreadId: node.providerThreadId,
        providerTurnId: node.providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal({ thread }),
        status: "failed",
        title: "Answer delivery not confirmed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error",
        failure: {
          class: "transport_error",
          message: RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE,
          code: null,
          retryable: null,
        },
      },
    });
  });

  const dispatchThreadUserInputDismiss = Effect.fn("Orchestrator.dispatchThreadUserInputDismiss")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.user-input.dismiss" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const request = yield* projectionStore
        .getRuntimeRequest(command.threadId, command.requestId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      if (request === undefined || request.status !== "pending") {
        return yield* reject(command, "invalid", "This question has already been answered.");
      }
      if (request.kind !== "user_input" || request.responseCapability.type !== "message") {
        return yield* reject(
          command,
          "invalid",
          "This question needs an answer. Answer it or stop the turn.",
        );
      }
      yield* dispatchRuntimeRequestRespond(
        {
          type: "runtime-request.respond",
          commandId: command.commandId,
          threadId: command.threadId,
          requestId: command.requestId,
          decision: "cancel",
        },
        events,
        effects,
      );
    },
  );

  const dispatchSecretRequestRecord = Effect.fn("orchestrationV2.dispatch.secretRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "secret_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getRunCardRecords(command.threadId, command.runId, command.nodeId, "secret_request")
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined) {
        return yield* reject(command, "not_found", `Run ${command.runId} was not found.`);
      }
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      if (existing !== undefined && existing.type !== "secret_request") {
        return yield* reject(command, "invalid", "The turn item is not a secret request.");
      }
      if (existing !== undefined && existing.runId !== command.runId) {
        return yield* reject(command, "invalid", "The secret request belongs to another run.");
      }
      if (existing !== undefined && existing.secretStatus !== "pending") return;
      const pending = command.secretStatus === "pending";
      if (command.secretStatus === "cancelled") {
        if (existing === undefined) return;
      } else if (
        run.rootNodeId !== command.nodeId ||
        (existing !== undefined && existing.nodeId !== command.nodeId)
      ) {
        return yield* reject(
          command,
          "invalid",
          `Node ${command.nodeId} is not the root of run ${command.runId} that owns the secret request.`,
        );
      } else if (
        !isActiveRun(run) ||
        projection.thread.archivedAt != null ||
        projection.thread.deletedAt != null ||
        projection.thread.settledOverride === "settled"
      ) {
        return yield* reject(
          command,
          "invalid",
          "The run that asked for the secret is no longer active.",
        );
      }
      const generation = existing?.answerGeneration;
      if (pending && command.answerGeneration === undefined && existing !== undefined) return;
      if (
        (pending &&
          command.answerGeneration !== undefined &&
          (existing?.fields === undefined || command.answerGeneration !== (generation ?? 0) + 1)) ||
        (command.secretStatus === "saved" &&
          (existing === undefined || command.answerGeneration !== generation))
      ) {
        return yield* reject(
          command,
          "conflict",
          "The secret answer generation is no longer current.",
        );
      }
      const answerGeneration = pending ? command.answerGeneration : generation;
      const nodeId = existing?.nodeId ?? command.nodeId;
      const { label, reason, url, placeholder, delivery, referenceDelivery, fields } =
        existing ?? command;
      const now = yield* DateTime.now;
      const turnItem: OrchestrationV2TurnItem = {
        id: command.turnItemId,
        threadId: command.threadId,
        runId: command.runId,
        nodeId,
        // An update keeps where the card was asked, even after a restart.
        ...(existing === undefined
          ? {
              providerThreadId: run.providerThreadId,
              providerTurnId: providerTurnForRun(projection, run)?.id ?? null,
            }
          : {
              providerThreadId: existing.providerThreadId,
              providerTurnId: existing.providerTurnId,
            }),
        nativeItemRef: null,
        parentItemId: null,
        ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
        status: pending ? "waiting" : command.secretStatus === "saved" ? "completed" : "cancelled",
        title: label,
        startedAt: existing?.startedAt ?? now,
        completedAt: pending ? null : now,
        updatedAt: now,
        type: "secret_request",
        label,
        reason,
        ...(url === undefined ? {} : { url }),
        ...(placeholder === undefined ? {} : { placeholder }),
        ...(delivery === undefined ? {} : { delivery }),
        ...(referenceDelivery === undefined ? {} : { referenceDelivery }),
        ...(fields === undefined ? {} : { fields }),
        secretStatus: command.secretStatus,
        ...(answerGeneration === undefined ? {} : { answerGeneration }),
      };
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
    },
  );

  return {
    validateQuestionAttachments,
    dispatchRuntimeRequestRespond,
    dispatchRuntimeRequestDeliveryFail,
    dispatchThreadUserInputDismiss,
    dispatchSecretRequestRecord,
  };
};

export type RuntimeRequestCommands = ReturnType<typeof makeRuntimeRequestCommands>;
