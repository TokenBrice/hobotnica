import { OrchestratorMcpFailure } from "@hobotnica/contracts";
import * as Option from "effect/Option";
import * as Project from "../../../project/ProjectService.ts";
import { readCaller, readThread, unavailable, type Caller } from "../../threadAccess.ts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import { VerificationOracleService } from "../../../vcs/VerificationOracleService.ts";
import { WorktreeToolkit } from "./tools.ts";

const verifyAuthority = Effect.fn("mcp.verifyGateAuthority")(function* ({
  caller,
  scope,
  threads,
}: Caller) {
  const refusal = new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Verification requires a live local full-access thread in default interaction mode.",
  });
  if (
    caller === undefined ||
    !(yield* McpInvocationContext.hasVerificationAuthority(
      scope,
      caller,
      threads.getThreadShell,
    ).pipe(Effect.mapError(unavailable)))
  )
    return yield* refusal;
  return caller;
});

const handlers = {
  hobotnica_verify_gate_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      if (caller === undefined) return yield* unavailable();
      const service = yield* VerificationOracleService;
      return yield* service.list(
        caller,
        McpToolAccess.checkEnvironmentWrite().pipe(Effect.flatMap(verifyAuthority)),
      );
    }),
  ),
  hobotnica_verify_gate: McpToolAccess.writesEnvironment(({ gate }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "Verification");
      const service = yield* VerificationOracleService;
      return yield* service.run(thread.threadId, gate, check.pipe(Effect.flatMap(verifyAuthority)));
    }),
  ),
  hobotnica_worktree_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const context = yield* McpInvocationContext.McpInvocationContext;
      if (!context.capabilities.has("worktree"))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This credential cannot inspect worktrees.",
        });
      const { threadId, ...refs } = input;
      const {
        projection: { thread },
      } = yield* readThread(threadId);
      const projects = yield* Project.ProjectService;
      const project = yield* projects.getById(thread.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(project))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service
        .listRefs({
          ...refs,
          worktreePath: thread.worktreePath,
          workspaceRoot: project.value.workspaceRoot,
        })
        .pipe(Effect.mapError(unavailable));
    }),
  ),
  hobotnica_worktree_handoff: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.handoff(scope, input);
    }),
  ),
  hobotnica_worktree_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.status(scope);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof WorktreeToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorktreeToolkit, handlers);
