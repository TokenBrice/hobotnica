import { OrchestratorMcpFailure } from "@hobotnica/contracts";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";

import { readCaller } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";

const withOrchestrator =
  <P, A>(
    method: (
      service: OrchestratorMcpService.OrchestratorMcpServiceShape,
    ) => (
      scope: McpInvocationContext.McpInvocationScope,
      input: P,
    ) => Effect.Effect<A, OrchestratorMcpFailure>,
  ) =>
  (input: P) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* method(service)(scope, input);
    });

const handlers = {
  orchestrator_capabilities: McpToolAccess.reads(
    withOrchestrator((service) => service.capabilities),
  ),
  delegate_wave: McpToolAccess.actsAsCaller(withOrchestrator((service) => service.delegateWave)),
  delegate_task: McpToolAccess.actsAsCaller(withOrchestrator((service) => service.delegateTask)),
  task_status: McpToolAccess.actsAsCaller(withOrchestrator((service) => service.taskStatus)),
  task_resume: McpToolAccess.writesThreads(
    () => [],
    withOrchestrator((service) => service.resumeTask),
  ),
  task_cancel: McpToolAccess.writesThreads(
    () => [],
    withOrchestrator((service) => service.cancelTask),
  ),
  // Claude can start a turn by itself before Hobotnica starts its run, so a live-run check would refuse the mark.
  hobotnica_background_wait: McpToolAccess.readsAsCaller(
    (input) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("background-wait");
        const { scope, threads } = yield* readCaller();
        const caller = yield* McpInvocationContext.requireThreadScope(
          scope,
          "hobotnica_background_wait",
        );
        return yield* threads
          .awaitBackgroundTasks({
            threadId: caller.thread.threadId,
            taskIds: input.taskIds ?? (input.taskId === undefined ? [] : [input.taskId]),
            awaited: input.waiting ?? true,
            needsUserAction: input.needsUserAction === true,
          })
          .pipe(
            Effect.mapError((cause) =>
              cause.reason === "unsupported" ||
              cause.reason === "user_action_unsupported" ||
              cause.reason === "unmatched"
                ? new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message })
                : new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: cause.message,
                    retryable: true,
                  }),
            ),
          );
      }),
    { capability: "background-wait" },
  ),
  request_secret: McpToolAccess.actsAsCaller(withOrchestrator((service) => service.requestSecret)),
  hobotnica_thread_list: McpToolAccess.readsHistory(
    withOrchestrator((service) => service.listThreads),
  ),
  hobotnica_thread_read: McpToolAccess.readsHistory(
    withOrchestrator((service) => service.readThread),
  ),
  hobotnica_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    withOrchestrator((service) => service.updateThread),
  ),
  hobotnica_thread_send: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    withOrchestrator((service) => service.sendToThread),
  ),
  hobotnica_thread_wait: McpToolAccess.reads(withOrchestrator((service) => service.waitForThread)),
  hobotnica_thread_interrupt: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    withOrchestrator((service) => service.interruptThread),
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);
