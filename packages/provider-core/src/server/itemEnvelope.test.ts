import {
  NodeId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { derive } from "./IdAllocator.ts";
import {
  assistantMessageArtifacts,
  providerItemEnvelope,
  providerItemIds,
  strongNativeRef,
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
