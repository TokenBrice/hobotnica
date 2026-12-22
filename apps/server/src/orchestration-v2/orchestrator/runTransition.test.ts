import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import {
  handoffTurnItem,
  providerTurnInterruptEffect,
  sessionDetachment,
  threadSelectionEvent,
  unloadedProviderThread,
  unstartedRunEndEvents,
  workspacePreparationTurnItem,
} from "./runTransition.ts";

const now = DateTime.makeUnsafe("2026-12-22T10:00:00.000Z");
const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");
const commandId = CommandId.make("command-1");
const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claude");
const scope = {
  threadId,
  runId,
  nodeId: NodeId.make("node-1"),
  providerInstanceId: codex,
  occurredAt: now,
};
const owner = { ...scope, providerThreadId: ProviderThreadId.make("provider-thread-1") };
const selection = (instanceId: ProviderInstanceId, model: string) => ({ instanceId, model });
const appThread = {
  id: threadId,
  providerInstanceId: codex,
  modelSelection: selection(codex, "gpt-a"),
} as OrchestrationV2AppThread;

describe("run transition records", () => {
  it.effect("lists each covered provider and model once in a handoff divider", () =>
    Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const coveredRuns = ["gpt-a", "gpt-a", "gpt-b"].map(
        (model) =>
          ({
            providerInstanceId: codex,
            modelSelection: selection(codex, model),
          }) as OrchestrationV2Run,
      );
      const item = handoffTurnItem({
        idAllocator,
        owner,
        handoff: {
          id: "handoff-1",
          fromProviderThreadIds: [owner.providerThreadId],
          toProviderThreadId: owner.providerThreadId,
          strategy: "delta_context",
          summaryText: "Summary",
        } as unknown as OrchestrationV2ContextHandoff,
        coveredRuns,
        target: selection(claude, "opus"),
        title: "Provider handoff",
        ordinal: 199,
        now,
      });
      expect(item).toMatchObject({
        type: "handoff",
        ordinal: 199,
        fromProviderInstanceIds: [codex],
        fromModelSelections: [selection(codex, "gpt-a"), selection(codex, "gpt-b")],
        toProviderInstanceId: claude,
        toModel: "opus",
        completedAt: now,
      });
    }).pipe(Effect.provide(IdAllocator.layer)),
  );

  it.effect("reserves an unloaded provider thread and a running preparation item", () =>
    Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const driver = ProviderDriverKind.make("codex");
      const thread = unloadedProviderThread({
        idAllocator,
        driver,
        reservation: runId,
        providerInstanceId: codex,
        providerSessionId: null,
        threadId,
        runOrdinal: null,
        now,
      });
      expect(thread).toMatchObject({
        id: idAllocator.derive.providerThread({ driver, nativeThreadId: "pending:run-1" }),
        status: "not_loaded",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        forkedFrom: null,
      });
      expect(
        workspacePreparationTurnItem({ idAllocator, driver, owner, ordinal: 3, now }),
      ).toMatchObject({ status: "running", startedAt: now, completedAt: null, ordinal: 3 });
    }).pipe(Effect.provide(IdAllocator.layer)),
  );

  it("names a selection change by whether the provider instance moved", () => {
    const event = (modelSelection: ReturnType<typeof selection>, switched?: boolean) =>
      threadSelectionEvent({
        thread: appThread,
        modelSelection,
        ...(switched === undefined ? {} : { switched }),
        now,
      }).type;
    expect(event(selection(codex, "gpt-b"))).toBe("thread.model-selection-updated");
    expect(event(selection(claude, "opus"))).toBe("thread.provider-switched");
    // A steer compares with the running turn, even when the picker already moved the thread.
    expect(event(selection(codex, "gpt-a"), true)).toBe("thread.provider-switched");
  });

  it("pairs a session detach event with its outbox effect", () => {
    const session = {
      id: ProviderSessionId.make("session-1"),
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: codex,
    } as OrchestrationV2ProviderSession;
    const { event, effect } = sessionDetachment({
      commandId,
      threadId,
      session,
      reason: "Started a fresh session.",
      now,
    });
    expect(event.payload).toEqual({
      providerSessionId: session.id,
      detachedAt: now,
      reason: "Started a fresh session.",
    });
    expect(effect).toMatchObject({
      id: "effect:command-1:provider-session.detach:session-1",
      request: { providerSessionId: session.id, detail: "Started a fresh session." },
    });
  });

  it("keeps the restart target on an interrupt effect", () => {
    const restart = {
      runId,
      attemptId: "attempt-2" as OrchestrationV2RunAttempt["id"],
      interruptedAttemptId: "attempt-1" as OrchestrationV2RunAttempt["id"],
    };
    const effect = providerTurnInterruptEffect(
      { commandId, threadId },
      {
        providerSessionId: ProviderSessionId.make("session-1"),
        providerThreadId: owner.providerThreadId,
        providerTurnId: ProviderTurnId.make("turn-1"),
        restart,
      },
    );
    expect(effect.id).toBe("effect:command-1:provider-turn.interrupt:turn-1");
    expect(effect.request).toMatchObject({ type: "provider-turn.interrupt", restart });
  });

  it("ends the attempt before its root node, and only the node without an attempt", () => {
    const attempt = { id: "attempt-1", status: "pending" } as OrchestrationV2RunAttempt;
    const rootNode = { id: scope.nodeId, status: "pending" } as OrchestrationV2ExecutionNode;
    const events = unstartedRunEndEvents(scope, { attempt, rootNode }, "interrupted");
    expect(events.map(({ type }) => type)).toEqual(["run-attempt.updated", "node.updated"]);
    for (const { payload } of events) {
      expect(payload).toMatchObject({ status: "interrupted", completedAt: now });
    }
    expect(
      unstartedRunEndEvents(scope, { attempt: undefined, rootNode }, "failed").map(
        ({ type }) => type,
      ),
    ).toEqual(["node.updated"]);
  });
});
