import {
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { derive } from "./IdAllocator.ts";
import {
  assistantMessageArtifacts,
  emitItemArtifacts,
  planArtifacts,
  providerItemEnvelope,
  providerItemIds,
  runtimeRequestArtifacts,
  strongNativeRef,
  systemNoticeTurnItem,
} from "./itemEnvelope.ts";

const placement = {
  threadId: ThreadId.make("thread-1"),
  runId: null,
  parentNodeId: NodeId.make("root-node"),
  rootNodeId: NodeId.make("root-node"),
  providerThreadId: ProviderThreadId.make("provider-thread-1"),
  providerTurnId: ProviderTurnId.make("provider-turn-1"),
};
const startedAt = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");
const updatedAt = DateTime.makeUnsafe("2026-12-01T10:00:05.000Z");

describe("providerItemIds", () => {
  it("derives byte-identical ids to the allocator for every built-in adapter family", () => {
    for (const driver of ["claudeAgent", "codex", "acpRegistry", "antigravity"]) {
      const input = { driver: ProviderDriverKind.make(driver), nativeItemId: "native:item/1" };
      assert.deepStrictEqual(providerItemIds(derive, input), {
        nodeId: derive.nodeFromProviderItem(input),
        turnItemId: derive.turnItemFromProviderItem(input),
        messageId: derive.messageFromProviderItem(input),
      });
    }
  });
});

describe("providerItemEnvelope", () => {
  it("shares placement, timing, and native ref between the node and its turn item", () => {
    const nativeItemRef = strongNativeRef(ProviderDriverKind.make("codex"), "item-1");
    const { node, turnItemFields } = providerItemEnvelope({
      placement,
      nodeId: NodeId.make("node-1"),
      turnItemId: derive.turnItemFromProviderItem({
        driver: ProviderDriverKind.make("codex"),
        nativeItemId: "item-1",
      }),
      kind: "tool_call",
      status: "failed",
      nodeStatus: "interrupted",
      countsForRun: true,
      nativeItemRef,
      ordinal: 3,
      startedAt,
      completedAt: updatedAt,
      updatedAt,
    });
    assert.deepStrictEqual(node, {
      id: NodeId.make("node-1"),
      ...placement,
      kind: "tool_call",
      status: "interrupted",
      countsForRun: true,
      nativeItemRef,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt,
      completedAt: updatedAt,
    });
    assert.strictEqual(turnItemFields.nodeId, node.id);
    assert.strictEqual(turnItemFields.status, "failed");
    assert.strictEqual(turnItemFields.parentItemId, null);
    assert.strictEqual(turnItemFields.title, null);
    assert.strictEqual(turnItemFields.updatedAt, updatedAt);
  });

  it("leaves a streaming assistant message open and settles it with its final text", () => {
    const driver = ProviderDriverKind.make("claudeAgent");
    const ids = providerItemIds(derive, { driver, nativeItemId: "msg-1" });
    const base = {
      placement,
      ids,
      nativeItemRef: strongNativeRef(driver, "msg-1"),
      ordinal: 1,
      startedAt,
      updatedAt,
      createdAt: startedAt,
    };
    const streaming = assistantMessageArtifacts({ ...base, text: "Hel", status: "running" });
    assert.strictEqual(streaming.node.completedAt, null);
    assert.strictEqual(streaming.turnItem.streaming, true);
    assert.strictEqual(streaming.message.streaming, true);
    assert.isFalse("phase" in streaming.turnItem);

    const settled = assistantMessageArtifacts({
      ...base,
      text: "Hello",
      status: "completed",
      phase: "final_answer",
    });
    assert.strictEqual(settled.node.completedAt, updatedAt);
    assert.strictEqual(settled.turnItem.phase, "final_answer");
    assert.strictEqual(settled.turnItem.messageId, ids.messageId);
    assert.strictEqual(settled.message.nodeId, ids.nodeId);
    assert.strictEqual(settled.message.createdAt, startedAt);
  });
});

describe("runtimeRequestArtifacts", () => {
  it("links a waiting node, a pending request, and the turn item fields", () => {
    const codex = ProviderDriverKind.make("codex");
    const requestId = RuntimeRequestId.make("request-1");
    const nodeId = NodeId.make("approval-node");
    const { node, request, turnItemFields } = runtimeRequestArtifacts({
      placement,
      requestId,
      nodeId,
      turnItemId: derive.approvalTurnItem({ requestId }),
      nodeKind: "approval_request",
      requestKind: "command",
      nativeItemRef: strongNativeRef(codex, "item-1"),
      nativeRequestRef: strongNativeRef(codex, "approval-1"),
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("session-1"),
      },
      ordinal: 4,
      createdAt: startedAt,
    });
    assert.include(node, { status: "waiting", runtimeRequestId: requestId, completedAt: null });
    assert.include(request, { status: "pending", nodeId, kind: "command", resolvedAt: null });
    assert.include(turnItemFields, { status: "waiting", nodeId, ordinal: 4, completedAt: null });
    assert.deepStrictEqual(request.nativeRequestRef, strongNativeRef(codex, "approval-1"));
    assert.deepStrictEqual(turnItemFields.nativeItemRef, strongNativeRef(codex, "item-1"));
  });
});

describe("systemNoticeTurnItem", () => {
  it("hangs a finished notice under the given node with the requested ref strength", () => {
    const driver = ProviderDriverKind.make("claudeAgent");
    const notice = systemNoticeTurnItem(derive, {
      driver,
      placement,
      nodeId: placement.rootNodeId,
      nativeItemId: "notice-1",
      strength: "weak",
      ordinal: 2,
      title: "Title",
      message: "Message",
      at: updatedAt,
    });
    assert.include(notice, {
      id: derive.turnItemFromProviderItem({ driver, nativeItemId: "notice-1" }),
      nodeId: placement.rootNodeId,
      status: "completed",
      startedAt: updatedAt,
      completedAt: updatedAt,
    });
    assert.strictEqual(notice.nativeItemRef?.strength, "weak");
  });
});

describe("planArtifacts", () => {
  const driver = ProviderDriverKind.make("codex");
  const build = (content: Parameters<typeof planArtifacts>[0]["content"], completed: boolean) =>
    planArtifacts({
      placement,
      ids: providerItemIds(derive, { driver, nativeItemId: "plan-1" }),
      planId: PlanId.make("plan-1"),
      planStatus: "active",
      content,
      completed,
      nativeItemRef: strongNativeRef(driver, "plan-1"),
      ordinal: 1,
      startedAt,
      updatedAt,
    });

  it("keeps a streaming proposal's node running and its plan active", () => {
    const { node, plan, turnItem } = build({ kind: "proposed_plan", markdown: "# Plan" }, false);
    assert.include(node, { kind: "plan", status: "running", completedAt: null });
    assert.include(plan, { kind: "proposed_plan", status: "active" });
    assert.include(turnItem, { type: "proposed_plan", markdown: "# Plan", streaming: true });
  });

  it("copies a todo list's steps and leaves out a missing explanation", () => {
    const steps = [{ id: "step-1", text: "Do it", status: "running" as const }];
    const { node, plan, turnItem } = build(
      { kind: "todo_list", steps, explanation: undefined },
      true,
    );
    assert.include(node, { kind: "todo_list", status: "completed", completedAt: updatedAt });
    assert.deepInclude(plan, { kind: "todo_list", steps });
    assert.deepInclude(turnItem, { type: "todo_list", steps });
    assert.notProperty(plan, "explanation");
    assert.notProperty(turnItem, "explanation");
  });

  it.effect("emits the node, then the plan, then the turn item", () =>
    Effect.gen(function* () {
      const types: Array<string> = [];
      yield* emitItemArtifacts(
        (event) => Effect.sync(() => void types.push(event.type)),
        driver,
        build({ kind: "proposed_plan", markdown: "# Plan" }, true),
      );
      assert.deepStrictEqual(types, ["node.updated", "plan.updated", "turn_item.updated"]);
    }),
  );
});
