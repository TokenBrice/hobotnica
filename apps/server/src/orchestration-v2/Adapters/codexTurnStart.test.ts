import { CommandId, ThreadId } from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { assert, describe, it } from "@effect/vitest";
import { codexThreadRuntimeParams } from "./codexTurnStart.ts";

const delegatedThreadId = IdAllocator.derive.delegatedTaskThread({
  commandId: CommandId.make("mcp:context-window:delegate-task:child"),
});

const contextWindow = (input: {
  readonly threadId: ThreadId | null;
  readonly delegatedContextWindow?: number;
}) => codexThreadRuntimeParams({ mcpSession: undefined, ...input }).config["model_context_window"];

describe("codexThreadRuntimeParams", () => {
  it("caps the context window of delegate_task children only", () => {
    assert.strictEqual(
      contextWindow({ threadId: delegatedThreadId, delegatedContextWindow: 272_000 }),
      272_000,
    );
    assert.isUndefined(
      contextWindow({ threadId: ThreadId.make("thread-user"), delegatedContextWindow: 272_000 }),
    );
    assert.isUndefined(contextWindow({ threadId: null, delegatedContextWindow: 272_000 }));
    assert.isUndefined(contextWindow({ threadId: delegatedThreadId }));
  });
});
