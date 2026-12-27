import { CommandId, ThreadId } from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { assert, describe, it } from "@effect/vitest";
import { codexSelectionTransition, codexThreadRuntimeParams } from "./codexTurnStart.ts";

const delegatedThreadId = IdAllocator.derive.delegatedTaskThread({
  commandId: CommandId.make("mcp:context-window:delegate-task:child"),
});
const userThreadId = ThreadId.make("thread-user");
const astra = { model: "gpt-6.3-astra" };

const contextWindow = (input: Omit<Parameters<typeof codexThreadRuntimeParams>[0], "mcpSession">) =>
  codexThreadRuntimeParams({ mcpSession: undefined, ...input }).config["model_context_window"];

it("reloads Codex only when a model switch changes the context window policy", () => {
  const other = "gpt-6.2-astra";
  assert.equal(codexSelectionTransition(other, astra.model).type, "restart_session");
  assert.equal(codexSelectionTransition(astra.model, other).type, "restart_session");
  assert.equal(codexSelectionTransition(astra.model, astra.model).type, "apply_on_next_turn");
  assert.equal(codexSelectionTransition(other, "gpt-6-luna").type, "apply_on_next_turn");
});

describe("codexThreadRuntimeParams", () => {
  it("gives Astra 6.3 orchestrators 750K usable tokens and delegates 500K after Codex's reserve", () => {
    assert.strictEqual(contextWindow({ threadId: userThreadId, modelSelection: astra }), 789_474);
    assert.strictEqual(
      contextWindow({ threadId: delegatedThreadId, modelSelection: astra }),
      526_316,
    );
    assert.strictEqual(
      contextWindow({
        threadId: ThreadId.make("thread-linked"),
        runtimePolicy: {
          subagent: true,
          cwd: null,
          runtimeMode: "auto",
          interactionMode: "default",
        },
        modelSelection: { model: "openai.gpt-6.3-astra" },
      }),
      526_316,
    );
  });

  it("leaves other models and unbound threads on Codex's own defaults", () => {
    const modelSelection = { model: "gpt-6.2-astra" };
    assert.isUndefined(contextWindow({ threadId: userThreadId, modelSelection }));
    assert.isUndefined(contextWindow({ threadId: delegatedThreadId, modelSelection }));
    assert.isUndefined(contextWindow({ threadId: null, modelSelection: astra }));
  });

  it("passes an explicit delegated window through unchanged for children only", () => {
    const overrides = { modelSelection: astra, delegatedContextWindow: 272_000 };
    assert.strictEqual(contextWindow({ threadId: delegatedThreadId, ...overrides }), 272_000);
    assert.strictEqual(contextWindow({ threadId: userThreadId, ...overrides }), 789_474);
    assert.strictEqual(
      contextWindow({ threadId: delegatedThreadId, delegatedContextWindow: 272_000 }),
      272_000,
    );
    assert.isUndefined(contextWindow({ threadId: userThreadId, delegatedContextWindow: 272_000 }));
    assert.isUndefined(contextWindow({ threadId: null, delegatedContextWindow: 272_000 }));
    assert.isUndefined(contextWindow({ threadId: delegatedThreadId }));
  });
});
