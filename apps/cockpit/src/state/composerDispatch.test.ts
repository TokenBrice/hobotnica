import { describe, expect, it } from "vite-plus/test";
import type { WireOrchestrationV2TurnItem } from "@hobotnica/contracts/cockpitWireTypes";

import {
  makeActiveRun,
  makeCodexProjection,
  makeRunningTurn,
  makeProvider,
  T0,
} from "../testUtils/cockpitDataFixtures.ts";
import {
  activeMessageAction,
  deliveryReceipt,
  resolveResumableRunId,
  selectQueueHeadAction,
} from "./composerDispatch.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import { createInitialActiveThreadState } from "./threadSync.ts";
import { buildMessageDispatch } from "./cockpitHelpers.ts";

describe("queue head", () => {
  const queue = (ids: ReadonlyArray<string>) =>
    makeCodexProjection("thread", {
      runs: ids.map((id, queuePosition) => ({
        ...makeActiveRun("thread", id),
        status: "queued" as const,
        startedAt: null,
        userMessageId: id,
        queuePosition,
      })),
      messages: ids.map((id) => ({
        id,
        threadId: "thread",
        runId: id,
        nodeId: null,
        createdBy: "user" as const,
        creationSource: "web" as const,
        role: "user" as const,
        text: id,
        attachments: [],
        streaming: false,
        createdAt: T0,
        updatedAt: T0,
      })),
    });

  it("waits for a warm reopen to catch up with a reorder made by another client", () => {
    const head = (
      ids: ReadonlyArray<string>,
      sync: { readonly synchronized: boolean; readonly warming?: boolean },
    ) => {
      const projection = queue(ids);
      const activeThread = {
        ...createInitialActiveThreadState(),
        threadId: "thread",
        projection,
        ...sync,
      };
      return selectQueueHeadAction({ ...useCockpitStore.getState(), activeThread }, projection);
    };

    expect(head(["a", "b"], { synchronized: false, warming: true })).toBeNull();
    expect(head(["b", "a"], { synchronized: false })).toBeNull();
    expect(head(["b", "a"], { synchronized: true, warming: true })).toBeNull();
    expect(head(["b", "a"], { synchronized: true })).toEqual({
      type: "queued-run.start",
      threadId: "thread",
      runId: "b",
    });
  });
});

describe("active message policy", () => {
  const run = makeActiveRun("thread", "run");
  const draft = { text: "follow up", attachments: [], modelSelection: run.modelSelection };
  const restart = { supportsSteeringByInterruptRestart: true };
  const textOnly = { activeSteeringAcceptsAttachments: false };
  const attachment = { attachments: [{}] };
  const switchProvider = { modelSelection: { instanceId: "other", model: "other" } };
  it.each([
    [restart, {}, "steer"],
    [{ ...restart, supportsActiveSteering: false }, {}, "restart"],
    [{ ...restart, supportsActiveSteering: false, supportsInterrupt: false }, {}, "queue"],
    [{ supportsActiveSteering: false }, {}, "queue"],
    [textOnly, attachment, "queue"],
    [{ ...textOnly, ...restart }, attachment, "restart"],
    [restart, switchProvider, "restart"],
    [{}, switchProvider, "queue"],
    [restart, { text: "/compact" }, "queue"],
    [restart, { text: "/src/a.ts" }, "steer"],
    [restart, { freshContext: true }, "queue"],
    [restart, { outputSchema: {} }, "queue"],
  ] as const)("uses %j with draft %j for %s", (turns, change, expected) => {
    const projection = makeCodexProjection(run.threadId, makeRunningTurn(run, turns));
    expect(activeMessageAction(projection, projection.runs[0]!, { ...draft, ...change })).toBe(
      expected,
    );
  });

  it("requires native support, an idle open thread and the most recently executed run", () => {
    const provider = makeProvider();
    const stopped = { ...run, status: "interrupted" as const, completedAt: T0 };
    const turn = makeRunningTurn(stopped, { supportsNativeResume: true });
    const projection = makeCodexProjection(run.threadId, turn);
    const resolve = (patch: Partial<typeof projection>) =>
      resolveResumableRunId({ ...projection, ...patch }, provider, run.modelSelection);
    const older = {
      ...run,
      id: "older",
      ordinal: 2,
      status: "completed" as const,
      completedAt: "2026-01-01T00:00:00Z",
    };
    expect(
      resolve({
        runs: [...turn.runs, older, { ...older, status: "queued", id: "queued", ordinal: 3 }],
      }),
    ).toBe(run.id);
    expect(resolve({ runs: [...turn.runs, { ...older, completedAt: T0 }] })).toBeNull();
    expect(
      resolve({ runs: [...turn.runs, { ...run, id: "active", status: "preparing" }] }),
    ).toBeNull();
    expect(resolve({ thread: { ...projection.thread, archivedAt: T0 } })).toBeNull();
    expect(resolve({ thread: { ...projection.thread, deletedAt: T0 } })).toBeNull();
    expect(resolve({ providerSessions: makeRunningTurn(stopped).providerSessions })).toBeNull();
    expect(
      resolve({
        runtimeRequests: [
          {
            id: "approval",
            kind: "command",
            nodeId: "root",
            nativeRequestRef: null,
            providerTurnId: null,
            createdAt: T0,
            resolvedAt: null,
            status: "pending",
            responseCapability: { type: "live", providerSessionId: "session" },
          },
        ],
      }),
    ).toBeNull();
    expect(resolveResumableRunId(projection, provider, switchProvider.modelSelection)).toBeNull();
  });

  it("falls back to an explicit queue for unknown capabilities, missing turns and schema requests", () => {
    const projection = makeCodexProjection(run.threadId, makeRunningTurn(run));
    for (const missing of [
      { providerSessions: [] },
      { providerTurns: [] },
      { providerThreads: [] },
    ]) {
      expect(activeMessageAction({ ...projection, ...missing }, projection.runs[0]!, draft)).toBe(
        "queue",
      );
    }
    expect(
      buildMessageDispatch(run.threadId, run.id, {
        ...draft,
        freshContext: false,
        intent: "restart",
        outputSchema: { type: "object" },
      }),
    ).toMatchObject({
      outputSchema: { type: "object" },
      explicitQueue: true,
      dispatchMode: { type: "queue_after_active" },
    });
  });

  it("keeps a turn_start receipt starting until the run starts, and reports startup failure cleanly", () => {
    const messageId = "msg-steer-converted";
    const turnItem: WireOrchestrationV2TurnItem = {
      id: "item-turn-start",
      threadId: run.threadId,
      runId: "run-new",
      nodeId: "node-new",
      providerThreadId: "provider-thread",
      providerTurnId: null,
      ordinal: 200,
      type: "user_message",
      status: "completed",
      title: null,
      text: "converted steer",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      messageId,
      inputIntent: "turn_start",
      startedAt: T0,
      updatedAt: T0,
      completedAt: T0,
      nativeItemRef: null,
      parentItemId: null,
    };

    const startingRun = {
      ...makeActiveRun(run.threadId, "run-new"),
      userMessageId: messageId,
      status: "starting" as const,
      startedAt: null,
    };
    const startingProjection = makeCodexProjection(run.threadId, {
      runs: [startingRun],
      turnItems: [turnItem],
    });
    expect(deliveryReceipt(startingProjection, messageId)).toBe("Starting as a new turn");

    const preparingProjection = makeCodexProjection(run.threadId, {
      runs: [{ ...startingRun, status: "preparing" as const }],
      turnItems: [turnItem],
    });
    expect(deliveryReceipt(preparingProjection, messageId)).toBe("Starting as a new turn");

    const failedBeforeStartProjection = makeCodexProjection(run.threadId, {
      runs: [{ ...startingRun, status: "failed" as const, startedAt: null }],
      turnItems: [turnItem],
    });
    expect(deliveryReceipt(failedBeforeStartProjection, messageId)).toBe(
      "Run failed before it started",
    );

    const runningProjection = makeCodexProjection(run.threadId, {
      runs: [{ ...startingRun, status: "running" as const, startedAt: T0 }],
      turnItems: [turnItem],
    });
    expect(deliveryReceipt(runningProjection, messageId)).toBe("Sent as a new turn");
  });
});
