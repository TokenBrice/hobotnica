import { OrchestratorMcpFailure } from "@hobotnica/contracts";
import * as Option from "effect/Option";
import * as Project from "../../../project/ProjectService.ts";
import { readCaller, readThread, unavailable } from "../../threadAccess.ts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import { VerificationOracleService } from "../../../vcs/VerificationOracleService.ts";
import { TurnCheckpointService } from "../../../orchestration-v2/TurnCheckpointService.ts";
import { WorktreeToolkit } from "./tools.ts";

const handlers = {
  hobotnica_worktree_cleanup: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return yield* (yield* WorktreeMcpService.WorktreeMcpService).cleanup(scope, input);
    }),
  ),
  hobotnica_worktree_add_repo: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return yield* (yield* WorktreeMcpService.WorktreeMcpService).addRepository(scope, input);
    }),
  ),
  hobotnica_checkpoint_diff: McpToolAccess.readsAsCaller(({ target, ...input }) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      if (caller === undefined) return yield* unavailable();
      if (
        input.path !== undefined &&
        (input.path.includes("\0") ||
          input.path.includes("\\") ||
          input.path.split("/").some((part) => part === "" || part === "." || part === ".."))
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Use a repository-relative file path.",
        });
      }
      const selection = { ...input, threadId: caller.id };
      if (target === "turn") return yield* (yield* TurnCheckpointService).agentDiff(selection);
      const diff = yield* (yield* VerificationOracleService).agentDiff(selection);
      const paths = new Map(
        diff.stats.map(({ path, additions, deletions }) => [path, { path, additions, deletions }]),
      );
      return {
        patch: diff.diff,
        files: diff.changedFiles.map(
          (path) => paths.get(path) ?? { path, additions: null, deletions: null },
        ),
        truncated: diff.truncated,
      };
    }),
  ),
  hobotnica_verify_gate_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      if (caller === undefined) return yield* unavailable();
      const service = yield* VerificationOracleService;
      return yield* service.list(caller, McpToolAccess.checkVerificationWrite, input);
    }),
  ),
  hobotnica_verify_gate: McpToolAccess.writesEnvironment(({ gate }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "Verification");
      const service = yield* VerificationOracleService;
      return yield* service.run(thread.threadId, gate, McpToolAccess.checkVerificationWrite);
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
