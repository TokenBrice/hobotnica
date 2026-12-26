import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpDelegateWaveInput,
  OrchestratorMcpDelegateWaveResult,
  OrchestratorMcpProviderCapability,
  OrchestratorMcpTaskStatusInput,
  OrchestratorMcpTaskCancelInput,
  OrchestratorMcpThreadWaitResult,
} from "./orchestratorMcp.ts";

const decodeDelegateTaskInput = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
const decodeDelegateTaskResult = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);
const decodeDelegateWaveInput = Schema.decodeUnknownSync(OrchestratorMcpDelegateWaveInput);
const decodeDelegateWaveResult = Schema.decodeUnknownSync(OrchestratorMcpDelegateWaveResult);
const encodeDelegateWaveResult = Schema.encodeSync(OrchestratorMcpDelegateWaveResult);
const decodeThreadWaitResult = Schema.decodeUnknownSync(OrchestratorMcpThreadWaitResult);

describe("orchestrator MCP contracts", () => {
  it("decodes cross-provider delegated task requests and durable results", () => {
    const request = decodeDelegateTaskInput({
      task: "Inspect the workspace and report the result.",
      target: {
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-4-6",
      },
      mode: "wait",
      timeoutMs: 5_000,
      clientRequestId: "delegate-1",
      runtimeMode: "inherit",
      interactionMode: "inherit",
    });
    const result = decodeDelegateTaskResult({
      taskId: "node-task-1",
      childThreadId: "thread-child-1",
      childRunId: "run-child-1",
      childNodeId: "node-task-1",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      summary: "Workspace inspected.",
      resultContextTransferId: "context-transfer-result-1",
      latestTerminalRunId: "run-child-1",
      latestTerminalStatus: "completed",
      latestTerminalSummary: "Workspace inspected.",
      latestTerminalResultContextTransferId: "context-transfer-result-1",
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    });

    expect(request.target?.providerInstanceId).toBe("claudeAgent");
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Workspace inspected.");
    expect(result.pendingApproval).toBeNull();
    const pendingApproval = {
      requestId: "request-approval-1",
      kind: "command",
      runId: "run-child-1",
    };
    expect(
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, input: { command: "private command" } },
      }).pendingApproval,
    ).toEqual(pendingApproval);
    expect(() =>
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, kind: "user_input" },
      }),
    ).toThrow();
  });

  it("requires exactly one selector and bounds the status batch", () => {
    const status = Schema.decodeUnknownSync(OrchestratorMcpTaskStatusInput);
    const cancel = Schema.decodeUnknownSync(OrchestratorMcpTaskCancelInput);
    for (const input of [{ taskId: "task" }, { waveId: "wave" }]) {
      expect(status(input)).toEqual(input);
      expect(cancel(input)).toEqual(input);
    }
    expect(status({ taskIds: ["task"] })).toEqual({ taskIds: ["task"] });
    const selected = { waveId: "wave", seatIndexes: [4, 0], cursor: "next" };
    expect(status(selected)).toEqual(selected);
    for (const seatIndexes of [[], [0, 0], [-1], [0.5], Array.from({ length: 9 }, (_, i) => i)]) {
      expect(() => status({ waveId: "wave", seatIndexes })).toThrow();
    }
    expect(() => status({ waveId: "wave", seatIndex: 0, seatIndexes: [1] })).toThrow();
    expect(() => status({ taskIds: ["task"], seatIndexes: [0] })).toThrow();
    expect(() => status({ taskIds: [] })).toThrow();
    expect(() => status({ taskIds: Array.from({ length: 21 }, () => "task") })).toThrow();
    expect(() => status({ taskId: "task", taskIds: ["task"] })).toThrow();
    expect(() => status({ waveId: "wave", taskIds: ["task"] })).toThrow();
    for (const input of [{}, { taskId: "task", waveId: "wave" }]) {
      expect(() => status(input)).toThrow();
      expect(() => cancel(input)).toThrow();
    }
  });

  it("rejects seatIndex misuse with one message and accepts it with waveId alone", () => {
    const status = Schema.decodeUnknownSync(OrchestratorMcpTaskStatusInput);
    const message = "Pass seatIndex only with waveId, and not with cursor.";
    for (const input of [
      { seatIndex: 0, waveId: "wave", cursor: "0.abcdef12" },
      { seatIndex: 0 },
    ]) {
      expect(() => status(input)).toThrow(message);
    }
    expect(status({ waveId: "wave", seatIndex: 0 })).toEqual({ waveId: "wave", seatIndex: 0 });
  });

  it("accepts outputSchema false on a task and a wave seat, and refuses true", () => {
    const seat = { task: "Review the diff.", role: "review" };
    expect(decodeDelegateTaskInput({ ...seat, outputSchema: false }).outputSchema).toBe(false);
    const wave = decodeDelegateWaveInput({
      clientRequestId: "wave-opt-out",
      tasks: [{ ...seat, outputSchema: false }],
    });
    expect(wave.tasks?.[0]?.outputSchema).toBe(false);
    expect(() => decodeDelegateTaskInput({ ...seat, outputSchema: true })).toThrow();
    expect(() =>
      decodeDelegateWaveInput({
        clientRequestId: "wave-true",
        tasks: [{ ...seat, outputSchema: true }],
      }),
    ).toThrow();
  });

  it("accepts top-level baseRef on delegate_wave for task waves and roster waves", () => {
    const taskWave = decodeDelegateWaveInput({
      baseRef: "origin/main",
      tasks: [{ task: "Fix issue", isolation: "worktree" }],
    });
    expect(taskWave.baseRef).toBe("origin/main");
    const rosterWave = decodeDelegateWaveInput({
      baseRef: "release/v2",
      roster: "council",
      brief: "Review the diff.",
    });
    expect(rosterWave.baseRef).toBe("release/v2");
  });

  it("bounds delegate_wave sharedContext at 32,000 characters", () => {
    expect(
      decodeDelegateWaveInput({
        clientRequestId: "wave",
        tasks: [{ task: "Inspect" }],
        sharedContext: "x".repeat(32_000),
      }).sharedContext,
    ).toBe("x".repeat(32_000));
    expect(() =>
      decodeDelegateWaveInput({
        clientRequestId: "wave",
        tasks: [{ task: "Inspect" }],
        sharedContext: "x".repeat(32_001),
      }),
    ).toThrow(/at most 32000/);
  });

  it("decodes delegate_wave results with members and still accepts the bare shape", () => {
    const full = decodeDelegateWaveResult({
      waveId: "wave-1",
      memberCount: 2,
      members: [
        {
          seatIndex: 0,
          label: "Auth review",
          status: "running",
          taskId: "node-1",
          childThreadId: "thread-1",
        },
        { seatIndex: 1, status: "queued" },
      ],
      membersOmitted: 1,
    });
    expect(full.members).toEqual([
      {
        seatIndex: 0,
        label: "Auth review",
        status: "running",
        taskId: "node-1",
        childThreadId: "thread-1",
      },
      { seatIndex: 1, status: "queued" },
    ]);
    expect(full.membersOmitted).toBe(1);
    expect(encodeDelegateWaveResult(full)).toEqual({
      waveId: "wave-1",
      memberCount: 2,
      members: [
        {
          seatIndex: 0,
          label: "Auth review",
          status: "running",
          taskId: "node-1",
          childThreadId: "thread-1",
        },
        { seatIndex: 1, status: "queued" },
      ],
      membersOmitted: 1,
    });
    expect(decodeDelegateWaveResult({ waveId: "wave-1", memberCount: 2 })).toEqual({
      waveId: "wave-1",
      memberCount: 2,
    });
  });

  it("decodes optional positive integer maxConcurrent on provider capabilities", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcpProviderCapability);
    const base = {
      providerInstanceId: "codex",
      driverKind: "codex",
      displayName: "Codex",
      models: [],
      canRunChildTask: true,
      constraints: [],
    };
    expect(Object.hasOwn(decode(base), "maxConcurrent")).toBe(false);
    expect(decode({ ...base, maxConcurrent: 32 }).maxConcurrent).toBe(32);
    for (const invalid of [0, -1, 1.5]) {
      expect(() => decode({ ...base, maxConcurrent: invalid })).toThrow();
    }
  });

  it("decodes a running-task next written by another version", () => {
    const next = "Completion wakes this thread, so end your turn. Do not wait on it or poll it.";
    expect(
      decodeThreadWaitResult({
        threadId: "thread-child-1",
        runId: "run-child-1",
        status: "running",
        timedOut: true,
        next,
      }).next,
    ).toBe(next);
  });
});
