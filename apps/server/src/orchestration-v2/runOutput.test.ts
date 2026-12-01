import { assert, it } from "@effect/vitest";
import { MessageId, NodeId, ProviderInstanceId, RunId, ThreadId } from "@hobotnica/contracts";
import { derive } from "@hobotnica/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  checkOutput,
  delegatedOutputTooLarge,
  delegatedStructuredResult,
  delegatedWakeDetail,
  outputRequestProblem,
  rejectionText,
} from "./runOutput.ts";
import { waveSeatCommandId } from "./WaveCoordinator.ts";

const open = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
const closed = { ...open, additionalProperties: false };

it.effect("a closed schema turns down a key it does not name, and an open one keeps it", () =>
  Effect.gen(function* () {
    const extra = '{"verdict":"merge","note":"kept"}';
    assert.deepStrictEqual(yield* checkOutput(open, extra), Result.succeed(JSON.parse(extra)));
    const rejected = yield* checkOutput(closed, extra);
    assert.isTrue(Result.isFailure(rejected));
    assert.isTrue(Result.isSuccess(yield* checkOutput(closed, '{"verdict":"merge"}')));
  }),
);

it.effect("a long rejection is cut without splitting an emoji", () =>
  Effect.gen(function* () {
    const rejected = yield* checkOutput(closed, `{"verdict":"merge","${"😀".repeat(1100)}":1}`);
    assert.isTrue(Result.isFailure(rejected));
    if (Result.isFailure(rejected)) {
      const text = rejectionText(rejected.failure);
      assert.isTrue(text.isWellFormed());
      assert.isTrue(text.endsWith("😀"));
    }
  }),
);

it("a command its provider runs itself cannot be asked for a result", () => {
  for (const text of ["/compact", "/goal Review the changes"]) {
    assert.include(outputRequestProblem(open, { text }) ?? "", "command");
  }
  assert.isNull(outputRequestProblem(open, { text: "Review the changes" }));
});

it("rejects output schemas with invalid keywords or unusable references", () => {
  for (const schema of [{ type: "invalid" }, { $ref: "#/$defs/missing" }] as const) {
    assert.equal(
      outputRequestProblem(schema, { text: "Review the changes" }),
      "The output schema is not a usable JSON Schema.",
    );
  }
});

it("keeps all twenty task handles when multibyte seat labels exceed the wake budget", () => {
  const seats = Array.from({ length: 20 }, (_, index) => ({
    taskId: `task-${index}`,
    childThreadId: ThreadId.make(`child-${index}`),
    label: "界".repeat(512),
    status: "completed",
  }));
  const { text: formatted, summaryTruncated } = delegatedWakeDetail("Wave settled", seats);
  assert.isAtMost(Buffer.byteLength(formatted, "utf8"), 16_000);
  assert.isTrue(summaryTruncated);
  assert.include(formatted, "Use task_status with taskId for full results.");
  for (const { taskId } of seats) assert.include(formatted, `"taskId":"${taskId}"`);
});

it("reserves every worktree seat in the first wake before spending bytes on diffs", () => {
  const seats = Array.from({ length: 20 }, (_, index) => ({
    taskId: `task-${index}`,
    childThreadId: ThreadId.make(`thread-child-${index}`),
    label: `Seat ${index}`,
    status: "completed",
    summary: "Implemented the change.",
    workspace: {
      status: "ready" as const,
      branch: `hbt/child/seat-${index}`,
      worktreePath: `/worktrees/seat-${index}`,
      baseCommitSha: "a".repeat(40),
      headCommitSha: "b".repeat(40),
      commitCount: 1,
      dirtyFileCount: 0,
      diffStat: "x".repeat(1024),
    },
  }));
  const { text, summaryTruncated } = delegatedWakeDetail("Wave settled", seats);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  assert.isTrue(summaryTruncated);
  const lines = text
    .split("\n")
    .slice(1)
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    lines.map(({ taskId }) => taskId),
    seats.map(({ taskId }) => taskId),
  );
  assert.deepEqual(
    lines.map(({ label, status, workspace }) => [
      label,
      status,
      workspace.status,
      workspace.branch,
    ]),
    seats.map(({ label, status, workspace }) => [
      label,
      status,
      workspace.status,
      workspace.branch,
    ]),
  );
  assert.isTrue(lines.some(({ workspace }) => workspace.diffStat?.length === 1024));
});

it("keeps twenty completed worktree seats with long wave IDs and accepted results", () => {
  const clientRequestId = "w".repeat(80);
  const parent = "mcp:6e4ba634-2034-4c16-9474-ea88797a8822";
  const waveId = `wave:command:mcp:wave:${encodeURIComponent(parent)}:${clientRequestId}`;
  const seats = Array.from({ length: 20 }, (_, index) => {
    const commandId = waveSeatCommandId(waveId, index);
    const childThreadId = derive.delegatedTaskThread({ commandId });
    return {
      taskId: derive.delegatedTaskNode({ commandId }),
      childThreadId,
      label: `Seat ${index} ${"x".repeat(100)}`,
      status: "completed",
      structuredResult: {
        status: "accepted" as const,
        sourceRunId: derive.run({ threadId: childThreadId, ordinal: 1 }),
        value: { summary: "Implemented the change.".repeat(100) },
      },
      workspace: {
        status: "ready" as const,
        branch: `hbt/child/seat-${index}-${clientRequestId}`,
        worktreePath: `/worktrees/seat-${index}`,
        baseCommitSha: "a".repeat(40),
        headCommitSha: "b".repeat(40),
        commitCount: 1,
        dirtyFileCount: 0,
        diffStat: "x".repeat(1024),
      },
    };
  });
  const { text, summaryTruncated } = delegatedWakeDetail(`Wave ${waveId} settled.`, seats);
  assert.isAtMost(Buffer.byteLength(text), 16_000);
  assert.isTrue(summaryTruncated);
  assert.notInclude(text, "more seats");
  assert.deepEqual(
    text
      .split("\n")
      .slice(1)
      .map((line) => JSON.parse(line).taskId),
    seats.map(({ taskId }) => taskId),
  );
});

it("reports overflow when the task handles alone exceed the wake budget", () => {
  const seats = Array.from({ length: 20 }, (_, index) => ({
    taskId: `task-${index}-${"界".repeat(512)}`,
    childThreadId: null,
    status: "completed",
  }));
  const { text: formatted, summaryTruncated } = delegatedWakeDetail("Wave settled", seats);
  const lines = formatted.split("\n");
  assert.isAtMost(Buffer.byteLength(formatted, "utf8"), 16_000);
  assert.isTrue(summaryTruncated);
  assert.include(formatted, "Use task_status with taskId for full results.");
  assert.equal(lines.at(-1), `...and ${seats.length - (lines.length - 2)} more seats`);
  assert.deepEqual(
    lines.slice(1, -1).map((line) => JSON.parse(line).taskId),
    seats.slice(0, lines.length - 2).map(({ taskId }) => taskId),
  );
});

it("only suggests a full status read when a wake omits result detail", () => {
  const hint = "Use task_status with taskId for full results.";
  const seat = { taskId: "task", childThreadId: null, status: "completed" };
  const full = delegatedWakeDetail("Wave settled", [{ ...seat, summary: "Done" }]);
  assert.isFalse(full.summaryTruncated);
  assert.notInclude(full.text, hint);
  const excerpt = delegatedWakeDetail("Wave settled", [{ ...seat, summary: "𠮷".repeat(751) }]);
  assert.isTrue(excerpt.summaryTruncated);
  assert.include(excerpt.text, hint);
  const omitted = delegatedWakeDetail("Wave settled", [
    {
      ...seat,
      structuredResult: {
        status: "accepted",
        sourceRunId: RunId.make("run:output"),
        value: "a".repeat(15_998),
      },
    },
  ]);
  assert.isTrue(omitted.summaryTruncated);
  assert.include(omitted.text, hint);
  assert.include(omitted.text, '"valueOmitted":true');
  assert.isFalse(delegatedOutputTooLarge("a".repeat(15_998)));
  assert.isTrue(delegatedOutputTooLarge("a".repeat(15_999)));
});

it("ignores the output request of a rolled-back delegate run", () => {
  const taskId = NodeId.make("structured-task");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const now = DateTime.makeUnsafe(0);
  assert.deepEqual(
    delegatedStructuredResult(taskId, [
      {
        id: RunId.make("rewound-result-run"),
        threadId: ThreadId.make("delegate"),
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "test" },
        userMessageId: MessageId.make("delegate-input"),
        ordinal: 1,
        providerThreadId: null,
        rootNodeId: null,
        activeAttemptId: null,
        status: "rolled_back",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        contextHandoffId: null,
        delegatedTaskId: taskId,
        outputSchema: open,
      },
    ]),
    { status: "not_requested", sourceRunId: null },
  );
});
