import type {
  MessageId,
  NodeId,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  ThreadPullRequestLink,
  TurnItemId,
} from "@hobotnica/contracts";
import { describe, expect, it } from "vite-plus/test";

import rawGoldenFixture from "../../../../packages/contracts/src/__fixtures__/orchestrationV2.golden.json" with { type: "json" };
import {
  applyOrchestrationV2ProjectionEvent,
  getProjectionArrayReplacementIndex,
} from "./orchestrationV2Projection.ts";

interface GoldenFixture {
  readonly threadStream: {
    readonly snapshotFull: { readonly projection: OrchestrationV2ThreadProjection };
    readonly snapshotBounded: {
      readonly latestLocalTurnOrdinal: number | null;
      readonly projection: OrchestrationV2ThreadProjection;
    };
    readonly events: ReadonlyArray<{ readonly event: OrchestrationV2DomainEvent }>;
  };
}

const goldenFixture = rawGoldenFixture as unknown as GoldenFixture;

type ProjectionTimestamp = OrchestrationV2ThreadProjection["updatedAt"];

const asTimestamp = (iso: string) => iso as unknown as ProjectionTimestamp;
const nowIso = "2026-06-20T00:00:00.000Z";
const now = asTimestamp(nowIso);
const later = asTimestamp("2026-06-20T00:05:00.000Z");
const threadId = "thread-reducer" as ThreadId;
const runId = "run-reducer" as RunId;
const providerInstanceId = "codex" as ProviderInstanceId;
const providerDriver = "codex" as ProviderDriverKind;

const run: OrchestrationV2Run = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: "message-reducer" as MessageId,
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  contextHandoffId: null,
};

function commandItem(id: string, output = "done", ordinal = 1): OrchestrationV2TurnItem {
  return {
    id: id as TurnItemId,
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "command_execution",
    input: "pwd",
    output,
    exitCode: 0,
  };
}

const emptyProjection: OrchestrationV2ThreadProjection = {
  thread: {
    id: threadId,
    projectId: "project-reducer" as ProjectId,
    title: "Reducer",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: now,
};

describe("applyOrchestrationV2ProjectionEvent", () => {
  it("keeps its projection when a newer server sends an unknown event", () => {
    const event = {
      id: "future-event",
      type: "thread.future-event",
      threadId,
      occurredAt: later,
      payload: {},
    } as unknown as OrchestrationV2DomainEvent;
    expect(applyOrchestrationV2ProjectionEvent(emptyProjection, event)).toBe(emptyProjection);
  });

  it("applies a compact PR sync without replacing other links or thread metadata", () => {
    const link = (number: number): ThreadPullRequestLink => ({
      host: "github.com",
      repository: "pingdotgg/t3code",
      number,
      url: `https://github.com/pingdotgg/t3code/pull/${number}`,
      source: "manual",
      linkedAt: nowIso,
      snapshot: null,
      stack: null,
    });
    const links = [link(1), link(2)];
    const projection = {
      ...emptyProjection,
      thread: { ...emptyProjection.thread, pullRequests: links },
    };
    const updated = { ...links[1]!, source: "agent" as const };
    const next = applyOrchestrationV2ProjectionEvent(projection, {
      id: "compact-sync" as OrchestrationV2DomainEvent["id"],
      type: "thread.pull-request-link-updated",
      threadId,
      occurredAt: now,
      payload: updated,
    });
    expect(next?.thread).toEqual({ ...projection.thread, pullRequests: [links[0], updated] });
    expect(next?.thread.pullRequests?.[0]).toBe(links[0]);
  });

  it("keeps live token usage when the terminal provider turn omits it", () => {
    const providerTurnId = "provider-turn-reducer" as ProviderTurnId;
    const running = {
      id: providerTurnId,
      providerThreadId: "provider-thread-reducer" as ProviderThreadId,
      nodeId: "provider-node-reducer" as NodeId,
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: now,
      completedAt: null,
      tokenUsage: {
        usedTokens: 50_000,
        maxTokens: 200_000,
        updatedAt: "2026-08-29T00:00:00.000Z",
      },
    };
    const projection = { ...emptyProjection, providerTurns: [running] };
    const { tokenUsage: _omitted, ...runningWithoutTokenUsage } = running;
    const event = {
      id: "event-provider-turn-terminal",
      type: "provider-turn.updated",
      threadId,
      driver: providerDriver,
      occurredAt: now,
      payload: {
        ...runningWithoutTokenUsage,
        status: "completed",
        completedAt: now,
      },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);

    expect(next?.providerTurns[0]?.status).toBe("completed");
    expect(next?.providerTurns[0]?.tokenUsage).toEqual(running.tokenUsage);
  });

  it("applies thread lifecycle payloads instead of leaving stale metadata", () => {
    const settledAt = asTimestamp("2026-06-20T01:00:00.000Z");
    const event = {
      id: "event-settle",
      type: "thread.settled",
      threadId,
      occurredAt: settledAt,
      payload: { ...emptyProjection.thread, settledAt, updatedAt: settledAt },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(emptyProjection, event);
    expect(next?.thread.settledAt).toEqual(settledAt);
    expect(next?.updatedAt).toEqual(settledAt);
  });

  it("preserves visible row identity when run updates do not change membership", () => {
    const item = commandItem("item-stable");
    const visibleTurnItems = [
      {
        position: 0,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      },
    ];
    const expectedOutput = {
      value: { summary: "kept" },
      submittedAt: nowIso,
    };
    const projection = {
      ...emptyProjection,
      runs: [{ ...run, status: "running" as const, output: expectedOutput }],
      turnItems: [item],
      visibleTurnItems,
    };
    const event = {
      id: "event-run-update",
      type: "run.updated",
      threadId,
      runId,
      occurredAt: later,
      payload: { ...run, status: "completed" },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.runs[0]?.output).toEqual(expectedOutput);
    expect(next?.visibleTurnItems).toBe(visibleTurnItems);
    expect(next?.visibleTurnItems[0]).toBe(visibleTurnItems[0]);
  });

  it("replaces only the updated visible item, records replacement index, and retains its deferred work cursor", () => {
    const deferredWork = { cursor: "remaining-work", itemCount: 100, lastOrdinal: 101 };
    const first = { ...commandItem("item-first", "first"), deferredWork };
    const second = commandItem("item-second", "second");
    const firstRow = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: first.id,
      item: first,
    };
    const secondRow = {
      position: 1,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: second.id,
      item: second,
    };
    const updated = commandItem("item-first", "streamed output");
    const projection = {
      ...emptyProjection,
      runs: [run],
      turnItems: [first, second],
      visibleTurnItems: [firstRow, secondRow],
    };
    const event = {
      id: "event-item-update",
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: updated,
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.visibleTurnItems[0]?.item.deferredWork).toEqual(deferredWork);
    expect(next?.visibleTurnItems).not.toBe(projection.visibleTurnItems);
    expect(next?.visibleTurnItems[0]).not.toBe(firstRow);
    expect(next?.visibleTurnItems[0]?.item).toEqual({ ...updated, deferredWork });
    expect(next?.visibleTurnItems[1]).toBe(secondRow);
    expect(getProjectionArrayReplacementIndex(projection.turnItems, next!.turnItems)).toBe(0);
    expect(
      getProjectionArrayReplacementIndex(projection.visibleTurnItems, next!.visibleTurnItems),
    ).toBe(0);
  });

  it("inserts live turn items by authoritative ordinal", () => {
    const queuedFuture = commandItem("item-queued-future", "queued", 300);
    const activeAssistant = commandItem("item-active-assistant", "done", 201);
    const queuedRow = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: queuedFuture.id,
      item: queuedFuture,
    };
    const projection = {
      ...emptyProjection,
      runs: [run],
      turnItems: [queuedFuture],
      visibleTurnItems: [queuedRow],
    };
    const event = {
      id: "event-active-assistant",
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: activeAssistant,
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.visibleTurnItems.map((row) => row.item.id)).toEqual([
      activeAssistant.id,
      queuedFuture.id,
    ]);
    expect(next?.visibleTurnItems.map((row) => row.position)).toEqual([0, 1]);
  });

  it("moves an updated item to its new ordinal and renumbers the rows it passes", () => {
    const inherited = {
      ...commandItem("item-inherited", "parent", 0),
      threadId: "parent" as ThreadId,
    };
    const items = [
      commandItem("item-a", "a", 1),
      commandItem("item-b", "b", 2),
      commandItem("item-c", "c", 2),
    ];
    const rows = [
      {
        position: 0,
        visibility: "inherited" as const,
        sourceThreadId: inherited.threadId,
        sourceItemId: inherited.id,
        item: inherited,
      },
      ...items.map((item, index) => ({
        position: index + 1,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      })),
    ];
    const moved = commandItem("item-a", "moved", 2);
    const next = applyOrchestrationV2ProjectionEvent(
      { ...emptyProjection, runs: [run], turnItems: items, visibleTurnItems: rows },
      {
        id: "event-move",
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: moved,
      } as OrchestrationV2DomainEvent,
    );

    // Equal ordinals order by id, so item-a stays ahead of item-b.
    expect(next?.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
      ["item-inherited", 0],
      ["item-a", 1],
      ["item-b", 2],
      ["item-c", 3],
    ]);
    expect(next?.visibleTurnItems[0]).toBe(rows[0]);
    expect(next?.visibleTurnItems[1]?.item).toBe(moved);
    expect(next?.turnItems.map((item) => item.id)).toEqual(["item-a", "item-b", "item-c"]);

    const movedLater = commandItem("item-a", "later", 3);
    const last = applyOrchestrationV2ProjectionEvent(next, {
      id: "event-move-later",
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: movedLater,
    } as OrchestrationV2DomainEvent);
    expect(last?.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
      ["item-inherited", 0],
      ["item-b", 1],
      ["item-c", 2],
      ["item-a", 3],
    ]);
    expect(last?.turnItems.at(0)).toBe(movedLater);
  });

  describe("partial timeline", () => {
    const queuedRunId = "run-queued" as RunId;
    const steerRunId = "run-steer" as RunId;
    const queuedRun = { ...run, id: queuedRunId, ordinal: 2, status: "queued" } as const;
    const steerRun = { ...run, id: steerRunId, ordinal: 3, status: "completed" } as const;
    const runItem = (id: string, itemRunId: RunId, ordinal: number) => ({
      ...commandItem(id, id, ordinal),
      runId: itemRunId,
    });
    const windowOf = (
      runs: ReadonlyArray<OrchestrationV2Run>,
      items: ReadonlyArray<OrchestrationV2TurnItem>,
    ): OrchestrationV2ThreadProjection => ({
      ...emptyProjection,
      runs,
      turnItems: items,
      visibleTurnItems: items.map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      })),
    });
    const itemEvent = (payload: OrchestrationV2TurnItem) =>
      ({
        id: `event-${payload.id}`,
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload,
      }) as OrchestrationV2DomainEvent;
    const runEvent = (payload: OrchestrationV2Run) =>
      ({
        id: `event-${payload.id}-${payload.status}`,
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload,
      }) as OrchestrationV2DomainEvent;

    it("shows a queued run that starts after a newer steer raised the watermark", () => {
      const steerItems = [
        runItem("item-steer-user", steerRunId, 3_000_001),
        runItem("item-steer-reply", steerRunId, 3_000_002),
      ];
      let projection: OrchestrationV2ThreadProjection | null = windowOf(
        [run, queuedRun, steerRun],
        steerItems,
      );
      let latestLocalTurnOrdinal = 3_000_002;
      const queuedUser = runItem("item-queued-user", queuedRunId, 2_000_001);
      const queuedReply = runItem("item-queued-reply", queuedRunId, 2_000_002);
      for (const event of [
        itemEvent(queuedUser),
        runEvent({ ...queuedRun, status: "running" }),
        itemEvent(queuedReply),
        runEvent({ ...queuedRun, status: "completed" }),
      ]) {
        projection = applyOrchestrationV2ProjectionEvent(projection, event, {
          partialTimeline: true,
          latestLocalTurnOrdinal,
        });
        if (event.type === "turn-item.updated") {
          latestLocalTurnOrdinal = Math.max(latestLocalTurnOrdinal, event.payload.ordinal);
        }
      }

      expect(projection?.visibleTurnItems.map((row) => row.item.id)).toEqual([
        queuedUser.id,
        queuedReply.id,
        ...steerItems.map((item) => item.id),
      ]);
      expect(projection?.turnItems.map((item) => item.id)).toContain(queuedReply.id);
    });

    it("keeps a running run's item when the window starts after its earlier items", () => {
      const runningRun = { ...queuedRun, status: "running" } as const;
      const steerItems = [
        runItem("item-steer-user", steerRunId, 3_000_001),
        runItem("item-steer-reply", steerRunId, 3_000_002),
      ];
      const projection = windowOf([run, runningRun, steerRun], steerItems);
      const reply = runItem("item-running-reply", queuedRunId, 2_000_003);

      const next = applyOrchestrationV2ProjectionEvent(projection, itemEvent(reply), {
        partialTimeline: true,
        latestLocalTurnOrdinal: 3_000_002,
      });

      expect(next?.visibleTurnItems.map((row) => row.item.id)).toEqual([
        reply.id,
        ...steerItems.map((item) => item.id),
      ]);
    });

    it.each([
      { name: "keeps an item of a run already in the window", itemRunId: steerRunId, kept: true },
      { name: "drops an item of a finished run outside the window", itemRunId: runId, kept: false },
    ])("$name that arrives below the watermark", ({ itemRunId, kept }) => {
      const first = runItem("item-first", steerRunId, 3_000_001);
      const laterItem = runItem("item-later", steerRunId, 3_000_003);
      const late = runItem("item-late", itemRunId, 3_000_002);
      const projection = windowOf([run, steerRun], [first, laterItem]);

      const next = applyOrchestrationV2ProjectionEvent(projection, itemEvent(late), {
        partialTimeline: true,
        latestLocalTurnOrdinal: laterItem.ordinal,
      });
      if (kept) {
        expect(next?.visibleTurnItems.map((row) => row.item.id)).toEqual([
          first.id,
          late.id,
          laterItem.id,
        ]);
      } else {
        expect(next).toBe(projection);
      }
    });
  });

  it("hides a steer that fell back to the queue until its run starts", () => {
    const queuedRunId = "run-requeued-steer" as RunId;
    const queuedRun = {
      ...run,
      id: queuedRunId,
      ordinal: 2,
      status: "queued",
      startedAt: null,
    } as const;
    const reply = commandItem("item-reply", "reply", 102);
    const steer: OrchestrationV2TurnItem = {
      id: "item-steer" as TurnItemId,
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 101,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message",
      messageId: "message-steer" as MessageId,
      inputIntent: "steer",
      text: "steer",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    };
    const event = (type: "run.updated" | "turn-item.updated", payload: unknown) =>
      ({
        id: `event-${type}`,
        type,
        threadId,
        occurredAt: now,
        payload,
      }) as OrchestrationV2DomainEvent;
    const apply = (
      projection: OrchestrationV2ThreadProjection | null,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      options?: Parameters<typeof applyOrchestrationV2ProjectionEvent>[2],
    ) =>
      events.reduce(
        (next, item) => applyOrchestrationV2ProjectionEvent(next, item, options),
        projection,
      );
    const visibleIds = (projection: OrchestrationV2ThreadProjection | null) =>
      projection?.visibleTurnItems.map((row) => row.item.id);

    const accepted = apply(emptyProjection, [
      event("run.updated", { ...run, status: "running" }),
      event("turn-item.updated", steer),
      event("turn-item.updated", reply),
    ]);
    expect(visibleIds(accepted)).toEqual([steer.id, reply.id]);

    const queuedSteer = event("turn-item.updated", {
      ...steer,
      runId: queuedRunId,
      inputIntent: "queued_turn",
      status: "pending",
      startedAt: null,
      completedAt: null,
    });
    const requeued = apply(accepted, [event("run.updated", queuedRun), queuedSteer]);
    expect(visibleIds(requeued)).toEqual([reply.id]);

    // Servers publish the start's user item and run update in either order.
    const starting = event("run.updated", { ...queuedRun, status: "starting" });
    const dispatchedSteer = event("turn-item.updated", {
      ...steer,
      runId: queuedRunId,
      inputIntent: "queued_turn",
    });
    expect(visibleIds(apply(requeued, [dispatchedSteer, starting]))).toEqual([steer.id, reply.id]);
    expect(visibleIds(apply(requeued, [starting, dispatchedSteer]))).toEqual([steer.id, reply.id]);
    const cancelled = event("run.updated", { ...queuedRun, status: "cancelled" });
    expect(visibleIds(apply(requeued, [cancelled]))).toEqual([reply.id]);

    // A bounded snapshot taken while queued omits the hidden item, and the
    // newer reply puts it below the watermark.
    const bounded = {
      ...requeued!,
      turnItems: requeued!.turnItems.filter((item) => item.id !== steer.id),
    };
    const partial = { partialTimeline: true, latestLocalTurnOrdinal: reply.ordinal };
    const failed = event("run.updated", { ...queuedRun, status: "failed" });
    const failedSteer = event("turn-item.updated", {
      ...steer,
      runId: queuedRunId,
      inputIntent: "queued_turn",
      status: "failed",
      startedAt: null,
    });
    const retained = apply(bounded, [failedSteer], partial);
    expect(visibleIds(retained)).toEqual([reply.id]);
    expect(visibleIds(apply(retained, [failed], partial))).toEqual([steer.id, reply.id]);
    expect(visibleIds(apply(bounded, [failed], partial))).toEqual([reply.id]);
  });

  it("removes only hidden local items while preserving inherited rows", () => {
    const inherited = commandItem("item-inherited");
    const local = commandItem("item-local");
    const inheritedRow = {
      position: 0,
      visibility: "inherited" as const,
      sourceThreadId: "thread-source" as ThreadId,
      sourceItemId: inherited.id,
      item: inherited,
    };
    const localRow = {
      position: 1,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: local.id,
      item: local,
    };
    const projection = {
      ...emptyProjection,
      runs: [run],
      turnItems: [local],
      visibleTurnItems: [inheritedRow, localRow],
    };
    const event = {
      id: "event-run-rollback",
      type: "run.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: { ...run, status: "rolled_back" },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.visibleTurnItems).toEqual([inheritedRow]);
    expect(next?.visibleTurnItems[0]).toBe(inheritedRow);
  });

  it("folds the Stage 0.4 golden JSON wire snapshot and live events cleanly", () => {
    const snapshot = goldenFixture.threadStream.snapshotFull.projection;
    const events = goldenFixture.threadStream.events.map((item) => item.event);

    const folded = events.reduce<OrchestrationV2ThreadProjection | null>(
      (current, event) => applyOrchestrationV2ProjectionEvent(current, event),
      snapshot,
    );

    expect(folded).not.toBeNull();
    expect(folded!.thread.title).toBe("Cockpit wire fixture verification (run 2)");
    expect(folded!.thread.pullRequests?.[0]?.source).toBe("agent");
    expect(folded!.thread.activeProviderThreadId).toBe("pthread-claude-2");
    expect(folded!.runs.map((entry) => [entry.id, entry.status])).toEqual([
      ["run-1", "completed"],
      ["run-2", "completed"],
    ]);
    expect(folded!.runs[1]?.output).toEqual({
      value: { status: "captured" },
      submittedAt: "2026-06-20T12:04:00.000Z",
    });

    const appSubagent = folded!.subagents.find((sub) => sub.id === "node-subagent-app");
    expect(appSubagent).toMatchObject({
      origin: "app_owned",
      status: "completed",
      prompt: "Audit every schema field and report discrepancies.",
      result: "All 15 kept turn-item variants verified.",
    });
    const nativeSubagent = folded!.subagents.find((sub) => sub.id === "node-subagent-native");
    expect(nativeSubagent).toMatchObject({
      origin: "provider_native",
      status: "completed",
    });

    const turn2 = folded!.providerTurns.find((turn) => turn.id === "pturn-2");
    expect(turn2?.status).toBe("completed");
    expect(turn2?.tokenUsage?.usedTokens).toBe(21_400);

    const assistantItems = folded!.visibleTurnItems.filter(
      (row) => row.sourceItemId === "item-r2-assistant",
    );
    expect(assistantItems).toHaveLength(1);
    expect(assistantItems[0]?.item).toMatchObject({
      type: "assistant_message",
      streaming: false,
      text: "All 15 kept OrchestrationV2TurnItem variants and auxiliary wire payloads are captured.",
    });

    const visibleTypes = new Set(folded!.visibleTurnItems.map((row) => row.item.type));
    for (const expectedType of [
      "user_message",
      "assistant_message",
      "reasoning",
      "command_execution",
      "file_change",
      "dynamic_tool",
      "web_search",
      "subagent",
      "todo_list",
      "proposed_plan",
      "user_input_request",
      "secret_request",
      "notification",
      "system_notice",
      "error",
    ] as const) {
      expect(visibleTypes.has(expectedType)).toBe(true);
    }

    const bounded = goldenFixture.threadStream.snapshotBounded;
    const boundedFolded = events.reduce<OrchestrationV2ThreadProjection | null>(
      (current, event) =>
        applyOrchestrationV2ProjectionEvent(current, event, {
          partialTimeline: true,
          latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
        }),
      bounded.projection,
    );
    expect(boundedFolded?.visibleTurnItems.length).toBe(folded!.visibleTurnItems.length);
  });
});

it("does not scan every row against every run for a streaming item update", () => {
  let runReads = 0;
  const runs = Array.from({ length: 100 }, (_, index) => ({
    ...run,
    get id() {
      runReads++;
      return `run-${index}` as RunId;
    },
  }));
  const items = Array.from({ length: 1000 }, (_, index) =>
    commandItem(`item-${index}`, "before", index),
  );
  const projection = {
    ...emptyProjection,
    runs,
    turnItems: items,
    visibleTurnItems: items.map((item, position) => ({
      item,
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
    })),
  };
  const payload = commandItem("item-999", "after", 999);
  const next = applyOrchestrationV2ProjectionEvent(projection, {
    id: "stream-update",
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload,
  } as OrchestrationV2DomainEvent);
  expect(next?.visibleTurnItems.at(-1)?.item).toBe(payload);
  expect(next?.visibleTurnItems[0]).toBe(projection.visibleTurnItems[0]);
  expect(runReads).toBeLessThanOrEqual(100);
});

it("does not scan ordering or positions for a streamed replacement", () => {
  const size = 100;
  let ordinalReads = 0;
  let positionReads = 0;
  const items = Array.from({ length: size }, (_, index) => ({
    ...commandItem(`item-${index}`, "before", index),
    get ordinal() {
      ordinalReads++;
      return index;
    },
  }));
  const rows = items.map((item, index) => ({
    item,
    get position() {
      positionReads++;
      return index;
    },
    visibility: "local" as const,
    sourceThreadId: threadId,
    sourceItemId: item.id,
  }));
  const payload = commandItem(`item-${size - 1}`, "after", size - 1);
  const next = applyOrchestrationV2ProjectionEvent(
    { ...emptyProjection, runs: [run], turnItems: items, visibleTurnItems: rows },
    {
      id: "stable-replacement",
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload,
    } as OrchestrationV2DomainEvent,
  );

  expect(ordinalReads).toBeLessThanOrEqual(2);
  expect(positionReads).toBeLessThanOrEqual(2);
  expect(next?.visibleTurnItems.at(-1)).toMatchObject({ item: payload, position: size - 1 });
  expect(next?.visibleTurnItems[0]).toBe(rows[0]);
  expect(items.at(-1)).toMatchObject({ output: "before" });
  expect(rows.at(-1)?.item).toBe(items.at(-1));
});

it("rechecks visibility when an existing item changes runs without changing ordinal", () => {
  const first = commandItem("item-first", "first", 1);
  const second = commandItem("item-second", "second", 2);
  const rolledBackRun = { ...run, id: "rolled-back" as RunId, status: "rolled_back" as const };
  const projection = {
    ...emptyProjection,
    runs: [run, rolledBackRun],
    turnItems: [first, second],
    visibleTurnItems: [first, second].map((item, position) => ({
      item,
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
    })),
  };
  const update = (payload: OrchestrationV2TurnItem) =>
    ({
      id: "visibility-update",
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload,
    }) as OrchestrationV2DomainEvent;
  const hidden = applyOrchestrationV2ProjectionEvent(
    projection,
    update({
      ...first,
      runId: rolledBackRun.id,
    }),
  );
  expect(hidden?.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [second.id, 0],
  ]);
  const restored = applyOrchestrationV2ProjectionEvent(hidden, update(first));
  expect(restored?.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [first.id, 0],
    [second.id, 1],
  ]);
  expect(projection.visibleTurnItems[0]?.item).toBe(first);
});

it("restores deduped bodies from the records it already holds, also in a partial timeline", () => {
  const messageId = "message-deduped" as MessageId;
  const subagentId = "node-deduped" as NodeId;
  const reply = {
    ...commandItem("item-reply", "", 400),
    type: "assistant_message",
    messageId,
    text: "the full reply",
    streaming: false,
  } as unknown as OrchestrationV2TurnItem;
  const subagent = {
    id: subagentId,
    threadId,
    runId,
    parentNodeId: "node-root" as NodeId,
    origin: "app_owned",
    createdBy: "agent",
    driver: providerDriver,
    providerInstanceId,
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "the task brief",
    title: null,
    model: null,
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  } as OrchestrationV2ThreadProjection["subagents"][number];
  const projection = {
    ...emptyProjection,
    runs: [run],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "assistant",
        text: "the full reply",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: now,
        updatedAt: now,
      },
    ],
    subagents: [subagent],
  } as OrchestrationV2ThreadProjection;
  const event = (type: string, payload: unknown) =>
    ({
      id: `event-${type}`,
      type,
      threadId,
      runId,
      occurredAt: now,
      payload,
    }) as OrchestrationV2DomainEvent;

  for (const options of [undefined, { partialTimeline: true, latestLocalTurnOrdinal: 300 }]) {
    const withReply = applyOrchestrationV2ProjectionEvent(
      projection,
      event("turn-item.updated", { ...reply, text: "", textOmitted: true }),
      options,
    );
    expect(withReply?.turnItems).toEqual([reply]);
    expect(withReply?.visibleTurnItems.map((row) => row.item)).toEqual([reply]);
  }
  const progressed = applyOrchestrationV2ProjectionEvent(
    projection,
    event("subagent.updated", { ...subagent, prompt: "", promptOmitted: true, progress: "step 2" }),
  );
  expect(progressed?.subagents).toEqual([{ ...subagent, progress: "step 2" }]);
});

describe("provider-thread.updated", () => {
  const providerThread = (
    id: string,
    overrides: Partial<OrchestrationV2ProviderThread> = {},
  ): OrchestrationV2ProviderThread =>
    ({
      id: id as ProviderThreadId,
      driver: providerDriver,
      providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    }) as OrchestrationV2ProviderThread;
  const apply = (payload: unknown) =>
    applyOrchestrationV2ProjectionEvent(emptyProjection, {
      id: "event-provider-thread",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload,
    } as OrchestrationV2DomainEvent);

  it("moves the thread's active provider thread to the new one", () => {
    const projection = applyOrchestrationV2ProjectionEvent(emptyProjection, {
      id: "event-previous-thread",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread("provider-thread-previous"),
    } as OrchestrationV2DomainEvent);
    expect(projection?.thread.activeProviderThreadId).toBe("provider-thread-previous");

    const next = applyOrchestrationV2ProjectionEvent(projection, {
      id: "event-next-thread",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread("provider-thread-next"),
    } as OrchestrationV2DomainEvent);
    expect(next?.thread.activeProviderThreadId).toBe("provider-thread-next");
  });

  it("keeps the active provider thread for queued placeholders and other threads", () => {
    const queued = apply(
      providerThread("provider-thread-queued", {
        status: "not_loaded",
        firstRunOrdinal: null,
        providerSessionId: null,
      }),
    );
    expect(queued?.thread.activeProviderThreadId).toBeNull();

    const foreign = apply(
      providerThread("provider-thread-foreign", { appThreadId: "other-thread" as ThreadId }),
    );
    expect(foreign?.thread.activeProviderThreadId).toBeNull();
    expect(foreign?.providerThreads.map((thread) => thread.id)).toEqual([
      "provider-thread-foreign",
    ]);
  });
});
