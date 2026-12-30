import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2UserInputQuestion,
  type RuntimeRequestId,
  type ThreadId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { reportLabel } from "@hobotnica/provider-core/server/notification";
import * as KeyedLock from "../lib/KeyedLock.ts";

import { forkParked } from "../serverActivation.ts";
import {
  decodeDelegatedTaskRow,
  lifecycleHasActiveWork,
} from "./orchestrator/delegatedTaskReducer.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { delegatedTaskOwnsRun, resolveOwningDelegatedTask } from "./orchestrator/helpers.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export class DelegatedTaskQuestionReactor extends Context.Service<
  DelegatedTaskQuestionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("hobotnica/orchestration-v2/DelegatedTaskQuestionReactor") {}

function inlineQuestions(input: ReadonlyArray<OrchestrationV2UserInputQuestion>): {
  readonly text: string;
  readonly complete: boolean;
} {
  const encoder = new TextEncoder();
  const questions: Array<{
    id: string;
    prompt: string;
    multiSelect?: true;
    allowCustomAnswer?: false;
    required?: false;
    options: Array<{ label: string; description: string; value?: string }>;
  }> = [];
  let truncated = false;
  const serialize = () => JSON.stringify({ questions });
  const fits = () => encoder.encode(serialize()).byteLength <= 4096;
  for (const question of input) {
    if (question.question.length > 448 || question.initialAnswer !== undefined) {
      truncated = true;
    }
    const entry: (typeof questions)[number] = {
      id: question.id,
      prompt: question.question.slice(0, 448),
      ...(question.multiSelect === true ? { multiSelect: true } : {}),
      ...(question.allowCustomAnswer === false ? { allowCustomAnswer: false } : {}),
      ...(question.required === false ? { required: false } : {}),
      options: [],
    };
    questions.push(entry);
    if (!fits()) {
      questions.pop();
      truncated = true;
      break;
    }
    for (const option of question.options) {
      if (
        option.label.length > 96 ||
        option.description.length > 128 ||
        option.preview !== undefined
      ) {
        truncated = true;
      }
      entry.options.push({
        label: option.label.slice(0, 96),
        description: option.description.slice(0, 128),
        ...(option.value === undefined ? {} : { value: option.value }),
      });
      if (!fits()) {
        entry.options.pop();
        truncated = true;
        break;
      }
    }
  }
  return { text: serialize(), complete: input.length > 0 && !truncated };
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const wakeParent = Effect.fnUntraced(function* (
    task: OrchestrationV2Subagent,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (task.childThreadId === null) return;
    const key = `${task.threadId}:${request.id}`;
    const label = reportLabel(task.title?.trim() || task.prompt);
    const situation =
      request.responseCapability.type === "message"
        ? `Delegated task ${task.id} asked a question and is still working.`
        : `Delegated task ${task.id} is blocked on a question and cannot continue until it is answered.`;
    const { turnItems } = yield* projections.getThreadRecords(task.childThreadId, ["turnItems"], {
      turnItemTypes: ["user_input_request"],
      turnItemNodeIds: [request.nodeId],
    });
    const item = turnItems.find(
      (item) => item.type === "user_input_request" && item.requestId === request.id,
    );
    const inlined = inlineQuestions(item?.type === "user_input_request" ? item.questions : []);
    const guidance = inlined.complete
      ? `Answer with hobotnica_pending_request action respond, threadId ${task.childThreadId}, requestId ${request.id}, and answers mapping each question id to a string (or string[] for multiSelect) when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. Read the full request with hobotnica_pending_request action read, threadId ${task.childThreadId}, and requestId ${request.id} if needed.`
      : `Inline questions are incomplete or truncated. Read the full request first with hobotnica_pending_request action read, threadId ${task.childThreadId}, and requestId ${request.id}. Then answer with action respond and answers mapping each question id to a string (or string[] for multiSelect) when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it.`;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:delegated-task-question:${key}`),
      threadId: task.threadId,
      messageId: MessageId.make(`message:delegated-task-question:${key}`),
      text: `${situation} ${inlined.text} ${guidance} If it is no longer pending, it was answered or dismissed.`,
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId: task.childThreadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} has a question`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const cancelQueuedWakes = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    requestIds: ReadonlyArray<RuntimeRequestId>,
  ) {
    const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
    for (const requestId of requestIds) {
      const key = `${parentThreadId}:${requestId}`;
      const messageId = MessageId.make(`message:delegated-task-question:${key}`);
      const queued = parent.runs.find(
        (run) => run.status === "queued" && run.userMessageId === messageId,
      );
      if (queued === undefined) continue;
      yield* engine
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`server:delegated-task-question-cancel:${key}`),
          threadId: parentThreadId,
          runId: queued.id,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("cancelling a delegated task question wake failed", {
              threadId: parentThreadId,
              requestId,
              cause,
            }),
          ),
        );
    }
  });

  // Runs for every domain event; most events return before any work is needed.
  const handle: DelegatedTaskQuestionReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        if (!["completed", "failed", "waiting"].includes(event.payload.status)) return;
        const parent = yield* projections.getThreadRecords(event.threadId, ["subagents"], {
          subagentRunIds: [event.payload.id],
          omitSettledSubagents: true,
        });
        if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) return;
        for (const task of parent.subagents) {
          if (
            task.origin !== "app_owned" ||
            task.runId !== event.payload.id ||
            task.completionWake !== "settled_only" ||
            task.completionDelivery?.state === "disposed" ||
            task.childThreadId === null ||
            !lifecycleHasActiveWork(decodeDelegatedTaskRow(task))
          ) {
            continue;
          }
          const { runtimeRequests } = yield* projections.getThreadRecords(task.childThreadId, [
            "runtimeRequests",
          ]);
          const questions = runtimeRequests.filter(
            (request) =>
              request.kind === "user_input" &&
              request.status === "pending" &&
              request.responseCapability.type === "live",
          );
          if (questions.length === 0) continue;
          const child = yield* projections.getThreadRecords(task.childThreadId, ["runs", "nodes"]);
          for (const request of questions) {
            const node = child.nodes.find((candidate) => candidate.id === request.nodeId);
            const asking = child.runs.find((run) => run.id === node?.runId);
            // A question from the user's own follow-up in the child is theirs to answer.
            if (asking !== undefined && !delegatedTaskOwnsRun(task, asking, child.runs)) continue;
            yield* wakeParent(task, request).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("catching up a delegated task question failed", {
                  taskId: task.id,
                  requestId: request.id,
                  cause,
                }),
              ),
            );
          }
        }
        return;
      }
      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (
          task.origin !== "app_owned" ||
          task.childThreadId === null ||
          !["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(task.status)
        ) {
          return;
        }
        // A settled task can no longer use an answer to its still-pending questions.
        const { runtimeRequests } = yield* projections.getThreadRecords(task.childThreadId, [
          "runtimeRequests",
        ]);
        const questions = runtimeRequests.filter((request) => request.kind === "user_input");
        if (questions.length === 0) return;
        const child = yield* projections.getThreadRecords(task.childThreadId, ["runs", "nodes"]);
        const taskRunIds = new Set(
          child.runs
            .filter((run) => delegatedTaskOwnsRun(task, run, child.runs))
            .map((run) => run.id),
        );
        const taskNodeIds = new Set(
          child.nodes
            .filter((node) => node.runId !== null && taskRunIds.has(node.runId))
            .map((node) => node.id),
        );
        yield* cancelQueuedWakes(
          task.threadId,
          questions
            .filter((request) => taskNodeIds.has(request.nodeId))
            .map((request) => request.id),
        );
        return;
      }
      if (event.type !== "runtime-request.updated" || event.payload.kind !== "user_input") {
        return;
      }
      const child = yield* projections.getThread(event.threadId);
      const parentThreadId = child.lineage.parentThreadId;
      if (parentThreadId === null) return;
      const request = yield* projections.getRuntimeRequest(event.threadId, event.payload.id);
      if (event.payload.status !== "pending" || request?.status !== "pending") {
        yield* cancelQueuedWakes(parentThreadId, [event.payload.id]);
        return;
      }
      const { runs } = yield* projections.getThreadRecords(child.id, ["runs"]);
      const run =
        runs.find((run) => run.id === event.runId) ??
        runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
      const taskId =
        run === undefined ? undefined : resolveOwningDelegatedTask(run, { thread: child, runs });
      if (run === undefined || taskId === undefined) return;
      const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"], {
        subagentIds: [taskId],
      });
      const task = parent.subagents.find(
        (candidate) => candidate.origin === "app_owned" && candidate.id === taskId,
      );
      if (
        task === undefined ||
        task.completionDelivery?.state === "disposed" ||
        !lifecycleHasActiveWork(decodeDelegatedTaskRow(task)) ||
        !delegatedTaskOwnsRun(task, run, runs) ||
        parent.thread.archivedAt !== null ||
        parent.thread.deletedAt !== null
      ) {
        return;
      }
      // Only a blocking delegate_task wait delivers the question itself.
      if (
        task.completionWake === "settled_only" &&
        event.payload.responseCapability.type === "live" &&
        parent.runs.some(
          (run) =>
            run.id === task.runId &&
            (run.status === "preparing" || run.status === "starting" || run.status === "running"),
        )
      ) {
        return;
      }
      yield* wakeParent(task, request);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("waking the parent of a delegated task question failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // Every wake and cancel goes to the parent, so keying by it keeps a question's wake ahead of
  // its task's cancel while a busy parent's lock delays only that parent's reactions.
  const parentOf = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "run.updated":
        return Effect.succeed(event.threadId);
      case "subagent.updated":
        return Effect.succeed(event.payload.threadId);
      case "runtime-request.updated":
        return event.payload.kind === "user_input"
          ? projections
              .getThread(event.threadId)
              .pipe(Effect.map((child) => child.lineage.parentThreadId))
          : Effect.succeed(null);
      default:
        return Effect.succeed(null);
    }
  };

  const start: DelegatedTaskQuestionReactor["Service"]["start"] = Effect.fn(
    "DelegatedTaskQuestionReactor.start",
  )(function* () {
    const parentReactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
        parentOf(event).pipe(
          Effect.flatMap((parentThreadId) =>
            parentThreadId === null
              ? Effect.void
              : parentReactions.run(parentThreadId, handle(event)),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("finding the parent of a delegated task question failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated task question event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle } satisfies DelegatedTaskQuestionReactor["Service"];
});

export const layer = Layer.effect(DelegatedTaskQuestionReactor, make);
