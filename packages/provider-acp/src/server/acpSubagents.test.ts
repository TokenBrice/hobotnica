import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2Subagent } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { acpSubagentStatusBlocksTurnSettlement } from "./acpAdapterHelpers.ts";
import type { AcpSessionContext } from "./acpSession.ts";
import { makeAcpSubagentCarryoverOps } from "./acpSubagents.ts";

const carryover = Effect.fnUntraced(function* (status: OrchestrationV2Subagent["status"]) {
  const subagent = {
    task: { id: "node-child", nativeTaskRef: { nativeId: "native-child" }, status },
    childSessionId: "session-child",
    terminalStatusProjected: false,
  };
  const ops = makeAcpSubagentCarryoverOps({
    adapter: { flavor: {}, options: {} },
    state: {
      carryoverSubagents: yield* Ref.make({ subagents: [subagent] }),
      activeTurn: yield* Ref.make(null),
      activeSessionId: yield* Ref.make(null),
    },
    cell: {},
    ops: {},
  } as unknown as AcpSessionContext);
  return { subagent, ops };
});

describe("ACP carried-over subagents", () => {
  it.effect.each(["pending", "running", "waiting"] as const)(
    "settles a carried-over %s subagent",
    (status) =>
      Effect.gen(function* () {
        assert.isTrue(acpSubagentStatusBlocksTurnSettlement(status));
        const { subagent, ops } = yield* carryover(status);
        const updated = yield* ops.updateCarryoverSubagentStatus(
          "session-child",
          "completed",
          null,
          { project: false },
        );
        assert.isTrue(updated);
        assert.equal(subagent.task.status, "completed");
      }),
  );

  it.effect("leaves a carried-over subagent that already ended", () =>
    Effect.gen(function* () {
      const { subagent, ops } = yield* carryover("failed");
      const updated = yield* ops.updateCarryoverSubagentStatus("native-child", "completed", null, {
        project: false,
      });
      assert.isFalse(updated);
      assert.equal(subagent.task.status, "failed");
    }),
  );
});
