import { OrchestratorMcpFailure } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { ToolCallToolkit, ToolSearchToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ToolSearchToolkit, {
  tool_search: McpToolAccess.readsAsCaller(({ query }) =>
    Effect.gen(function* () {
      yield* McpInvocationContext.McpInvocationContext.pipe(
        Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "tool_search")),
      );
      const exposure = yield* McpToolExposure.McpToolExposure;
      return yield* exposure.search(query);
    }),
  ),
});

/** A read itself: the named tool's own declaration then decides what the call may do. */
export const layerToolCall = McpToolAccess.toLayer(ToolCallToolkit, {
  tool_call: McpToolAccess.readsAsCaller((call) =>
    call.name === McpToolExposure.TOOL_CALL || call.name === McpToolExposure.TOOL_SEARCH
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Call ${call.name} directly, not through tool_call.`,
          }),
        )
      : Effect.succeed(call),
  ),
});
