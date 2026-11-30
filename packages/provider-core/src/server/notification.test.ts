import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";

import { backgroundWorkNotification, notificationTurnItem } from "./notification.ts";

const childThreadId = ThreadId.make("thread:child");

describe("backgroundWorkNotification", () => {
  it("names one piece of work and the thread of a subagent", () => {
    assert.deepEqual(
      backgroundWorkNotification([
        {
          kind: "subagent",
          label: "Review src/math.ts",
          outcome: "completed",
          childThreadId,
        },
      ]),
      {
        source: { kind: "subagent", childThreadId },
        outcome: "completed",
        summary: 'Subagent "Review src/math.ts" finished',
      },
    );
    assert.equal(
      backgroundWorkNotification([
        { kind: "command", label: "npm test\nnpm run lint", outcome: "failed", exitCode: 1 },
      ]).summary,
      'Command "npm test" failed (exit 1)',
    );
    assert.equal(
      backgroundWorkNotification([{ kind: "monitor", label: "Three ticks", outcome: "updated" }])
        .summary,
      'Monitor "Three ticks" reported new output',
    );
    assert.equal(
      backgroundWorkNotification([
        { kind: "command", label: `${"a".repeat(78)}😀 and more`, outcome: "completed" },
      ]).summary,
      `Command "${"a".repeat(78)}…" finished`,
    );
  });

  it("names every piece of work that ended together, without opening one of them", () => {
    const notification = backgroundWorkNotification([
      { kind: "subagent", label: "Agent B", outcome: "cancelled", childThreadId },
      { kind: "command", label: "Sleep 60 seconds", outcome: "cancelled" },
    ]);
    assert.deepEqual(notification, {
      source: { kind: "background_task" },
      outcome: "cancelled",
      summary: 'Subagent "Agent B" and command "Sleep 60 seconds" were stopped',
    });
    assert.deepInclude(
      backgroundWorkNotification([
        { kind: "command", label: "npm test", outcome: "completed", exitCode: 0 },
        { kind: "command", label: "npm run lint", outcome: "failed", exitCode: 1 },
      ]),
      {
        outcome: "failed",
        summary: 'Command "npm test" finished (exit 0) and command "npm run lint" failed (exit 1)',
      },
    );
  });

  it("counts work it cannot list", () => {
    const reports = ["a", "b", "c", "d"].map((label) => ({
      kind: "subagent" as const,
      label,
      outcome: "completed" as const,
    }));
    assert.deepEqual(backgroundWorkNotification(reports), {
      source: { kind: "subagent" },
      outcome: "completed",
      summary: "4 subagents finished",
    });
    assert.deepEqual(
      backgroundWorkNotification(
        reports.map((report, index) =>
          index === 0 ? { ...report, outcome: "failed" as const } : report,
        ),
      ),
      {
        source: { kind: "subagent" },
        outcome: "failed",
        summary: "1 subagent failed and 3 finished",
      },
    );
  });
});

describe("notificationTurnItem", () => {
  const now = DateTime.makeUnsafe("2026-09-27T00:00:00.000Z");
  const threadId = ThreadId.make("thread:parent");
  const parentRunId = RunId.make("run:parent");
  const userMessage: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item:delivery"),
    threadId,
    runId: RunId.make("run:delivery"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "user_message",
    messageId: MessageId.make("message:delivery"),
    inputIntent: "turn_start",
    text: "Delegated tasks reached terminal states.",
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
  };
  const task = (id: string, title: string, status: OrchestrationV2Subagent["status"]) =>
    ({
      id: NodeId.make(id),
      runId: parentRunId,
      origin: "app_owned",
      title,
      prompt: `${title} prompt`,
      status,
      childThreadId: ThreadId.make(`thread:${id}`),
    }) as OrchestrationV2Subagent;
  const delivery = (taskIds: ReadonlyArray<string>) => ({
    delegatedCompletion: {
      parentRunId,
      generation: 1,
      taskIds: taskIds.map((taskId) => NodeId.make(taskId)),
    },
  });
  const tasks = [
    task("a", "Review src/math.ts", "completed"),
    task("b", "Write tests", "completed"),
    task("c", "Update docs", "running"),
  ];

  it("opens the child thread of a single delegated task", () => {
    const item = notificationTurnItem(userMessage, delivery(["a"]), tasks);
    assert.deepInclude(item, {
      type: "notification",
      summary: 'Delegated task "Review src/math.ts" finished',
      source: {
        kind: "delegated_task",
        taskIds: [NodeId.make("a")],
        childThreadId: ThreadId.make("thread:a"),
      },
    });
  });

  it("summarizes a settled wave notice using its wave subagents instead of 0 of N", () => {
    const waveId = "wave:command:mcp:wave:parent:review-1";
    const waveTasks = [
      { ...task("seat-1", "Cockpit Roster UI & UX Review", "completed"), waveId, seatIndex: 1 },
      { ...task("seat-0", "Server & MCP Contracts Review", "completed"), waveId, seatIndex: 0 },
    ];
    const waveDelivery = {
      delegatedCompletion: {
        parentRunId,
        generation: 1,
        taskIds: [],
        waveNoticeId: `${waveId}:final`,
      },
    };
    const item = notificationTurnItem(
      {
        ...userMessage,
        text: "Wave Light Council settled (2 members):\nServer & MCP Contracts Review: completed\n\nCockpit Roster UI & UX Review: completed",
      },
      waveDelivery,
      waveTasks,
    );
    assert.deepInclude(item, {
      type: "notification",
      outcome: "completed",
      summary:
        "2 delegated tasks finished: Server & MCP Contracts Review, Cockpit Roster UI & UX Review",
      source: {
        kind: "delegated_task",
        taskIds: [NodeId.make("seat-0"), NodeId.make("seat-1")],
      },
    });

    const unrelatedWaveItem = notificationTurnItem(
      {
        ...userMessage,
        text: "Wave Light Council settled (2 members):\nServer & MCP Contracts Review: completed\n\nCockpit Roster UI & UX Review: completed",
      },
      waveDelivery,
      [
        ...waveTasks,
        {
          ...task("other-0", "Other Wave 1", "completed"),
          waveId: "wave:other",
          seatIndex: 0,
        },
        {
          ...task("other-1", "Other Wave 2", "completed"),
          waveId: "wave:other",
          seatIndex: 1,
        },
      ],
    );
    assert.deepInclude(unrelatedWaveItem, {
      type: "notification",
      outcome: "completed",
      summary:
        "2 delegated tasks finished: Server & MCP Contracts Review, Cockpit Roster UI & UX Review",
    });

    const mixedOutcomeItem = notificationTurnItem(
      {
        ...userMessage,
        text: "Wave Light Council settled (2 members):\nServer & MCP Contracts Review: completed\n\nCockpit Roster UI & UX Review: failed",
      },
      waveDelivery,
      [
        { ...task("seat-0", "Server & MCP Contracts Review", "completed"), waveId, seatIndex: 0 },
        { ...task("seat-1", "Cockpit Roster UI & UX Review", "failed"), waveId, seatIndex: 1 },
      ],
    );
    assert.deepInclude(mixedOutcomeItem, {
      type: "notification",
      outcome: "failed",
      summary: "1 delegated task failed and 1 finished",
    });

    const perSeatItem = notificationTurnItem(
      {
        ...userMessage,
        text: "Wave Light Council reported its first failure:\nServer & MCP Contracts Review: failed",
      },
      {
        delegatedCompletion: {
          parentRunId,
          generation: 1,
          taskIds: [],
          waveNoticeId: `${waveId}:0`,
        },
      },
      [
        { ...task("seat-0", "Server & MCP Contracts Review", "failed"), waveId, seatIndex: 0 },
        { ...task("seat-1", "Cockpit Roster UI & UX Review", "running"), waveId, seatIndex: 1 },
      ],
    );
    assert.deepInclude(perSeatItem, {
      type: "notification",
      outcome: "failed",
      summary: 'Delegated task "Server & MCP Contracts Review" failed',
      source: {
        kind: "delegated_task",
        taskIds: [NodeId.make("seat-0")],
        childThreadId: ThreadId.make("thread:seat-0"),
      },
    });
  });

  it("falls back to the wave notice header when seats failed before launching subagents", () => {
    const waveId = "wave:command:mcp:wave:parent:refused";
    const launched = {
      ...task("seat-0", "Seat 1", "completed"),
      waveId,
      seatIndex: 0,
    };
    const item = notificationTurnItem(
      {
        ...userMessage,
        text: "Wave Review Council settled (2 members):\nSeat 1: completed\n\nSeat 2: failed",
      },
      {
        delegatedCompletion: {
          parentRunId,
          generation: 1,
          taskIds: [],
          waveNoticeId: `${waveId}:final`,
        },
      },
      [launched],
    );
    assert.deepInclude(item, {
      type: "notification",
      outcome: "failed",
      summary: "Wave Review Council settled (2 members)",
      source: {
        kind: "delegated_task",
        taskIds: [NodeId.make("seat-0")],
      },
    });

    const unlaunchedEarlyFailure = notificationTurnItem(
      {
        ...userMessage,
        text: "Wave Review Council reported its first failure:\nSeat 1: failed",
      },
      {
        delegatedCompletion: {
          parentRunId,
          generation: 1,
          taskIds: [],
          waveNoticeId: `${waveId}:0`,
        },
      },
      [],
    );
    assert.deepInclude(unlaunchedEarlyFailure, {
      type: "notification",
      outcome: "failed",
      summary: "Wave Review Council reported its first failure",
      source: {
        kind: "delegated_task",
        taskIds: [],
      },
    });

    const multilineFailedLaunch = notificationTurnItem(
      {
        ...userMessage,
        text: "Wave Multi\nLine Council settled (2 members):\nSeat 1 (<hobotnica-thread://v1/thread:seat-0>): completed\nAll good\n\nFailed\nSeat 2: failed",
      },
      {
        delegatedCompletion: {
          parentRunId,
          generation: 1,
          taskIds: [],
          waveNoticeId: `${waveId}:final`,
        },
      },
      [launched],
    );
    assert.deepInclude(multilineFailedLaunch, {
      type: "notification",
      outcome: "failed",
      summary: "Wave Multi Line Council settled (2 members)",
      source: {
        kind: "delegated_task",
        taskIds: [NodeId.make("seat-0")],
      },
    });
  });
});
