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
  delegatedVerdict,
  delegatedWakeDetail,
  longestExcerpt,
  outputRequestProblem,
  rejectionText,
  REVIEW_OUTPUT_SCHEMA,
  verdictHandle,
  WAVE_PAGE_HINT,
  WAVE_POINTER_LABEL_BYTES,
  WAVE_POINTER_REASON_UNITS,
} from "./runOutput.ts";
import { waveSeatCommandId } from "./WaveCoordinator.ts";
import { runFixture } from "./testkit/OrchestrationBuilders.ts";

const open = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
const closed = { ...open, additionalProperties: false };

// A finding at the schema's string limits (printable ASCII; escapes or multibyte text encode wider).
const reviewFinding = {
  priority: "blocker",
  issue: "i".repeat(240),
  file: "f".repeat(200),
  line: 1,
  fix: "x".repeat(400),
};
type ReviewVerdict = "approve" | "changes";
const reviewValue = (findings: number, verdict: ReviewVerdict = "changes") => ({
  verdict,
  summary: "s".repeat(1_500),
  blockersCount: 0,
  majorsCount: 2,
  minorsCount: 3,
  findings: Array.from({ length: findings }, () => reviewFinding),
});
const reviewVerdict = (verdict: ReviewVerdict = "changes") => ({
  verdict,
  blockersCount: 0,
  majorsCount: 2,
  minorsCount: 3,
});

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

it("accepts the built-in review schema as an output request", () => {
  assert.isNull(outputRequestProblem(REVIEW_OUTPUT_SCHEMA, { text: "Review the changes" }));
});

it.effect("checks a review result against the built-in schema", () =>
  Effect.gen(function* () {
    const twelve = yield* checkOutput(REVIEW_OUTPUT_SCHEMA, JSON.stringify(reviewValue(12)));
    assert.isTrue(Result.isSuccess(twelve));
    if (Result.isSuccess(twelve)) assert.isFalse(delegatedOutputTooLarge(twelve.success));
    for (const rejected of [
      JSON.stringify(reviewValue(13)),
      JSON.stringify({ ...reviewValue(1), note: "a key the schema does not name" }),
      JSON.stringify({
        ...reviewValue(1),
        findings: [{ priority: "minor", issue: "i".repeat(241) }],
      }),
    ]) {
      assert.isTrue(Result.isFailure(yield* checkOutput(REVIEW_OUTPUT_SCHEMA, rejected)));
    }
  }),
);

it.effect("reads an accepted review result as a verdict without its findings", () =>
  Effect.gen(function* () {
    const checked = yield* checkOutput(REVIEW_OUTPUT_SCHEMA, JSON.stringify(reviewValue(12)));
    assert.isTrue(Result.isSuccess(checked));
    if (!Result.isSuccess(checked)) return;
    const result = {
      status: "accepted" as const,
      sourceRunId: RunId.make("run:review"),
      value: checked.success,
    };
    assert.deepEqual(delegatedVerdict(result), {
      structuredVerdict: { ...reviewVerdict(), summary: "s".repeat(1_500) },
    });
    assert.deepEqual(verdictHandle(result), reviewVerdict());
    assert.isUndefined(verdictHandle({ status: "missing", sourceRunId: null }));
    assert.isUndefined(
      verdictHandle({ status: "accepted", sourceRunId: result.sourceRunId, value: "a string" }),
    );
  }),
);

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
      runFixture({
        id: RunId.make("rewound-result-run"),
        threadId: ThreadId.make("delegate"),
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "test" },
        userMessageId: MessageId.make("delegate-input"),
        status: "rolled_back",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        delegatedTaskId: taskId,
        outputSchema: open,
      }),
    ]),
    { status: "not_requested", sourceRunId: null },
  );
});

const wakeLines = (text: string) =>
  text
    .split("\n")
    .slice(1)
    .map((line) => JSON.parse(line));

it("shares wake summary bytes evenly so later seats are not starved", () => {
  const seats = Array.from({ length: 20 }, (_, index) => ({
    taskId: `task-${index}`,
    childThreadId: ThreadId.make(`thread-child-${index}`),
    label: `Seat ${index}`,
    status: "completed",
    summary: index < 10 ? `short ${index}` : `long ${index} ${"z".repeat(4_000)}`,
  }));
  const { text, summaryTruncated } = delegatedWakeDetail("Delegated tasks settled.", seats);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  assert.isTrue(summaryTruncated);
  assert.include(text, "Use task_status with taskId for full results.");
  const lines = wakeLines(text);
  assert.deepEqual(
    lines.slice(0, 10).map(({ summary }) => summary),
    seats.slice(0, 10).map(({ summary }) => summary),
  );
  const long = lines.slice(10).map(({ summary }) => summary as string);
  for (const [offset, summary] of long.entries()) {
    assert.isTrue(summary.startsWith(`long ${offset + 10} `));
  }
  const sizes = long.map((summary) => summary.length);
  assert.isAtLeast(Math.min(...sizes), 256);
  assert.isAtMost(Math.max(...sizes) - Math.min(...sizes), 2);
});

it("lists only pointers and counts when a wide wave leaves no useful excerpt", () => {
  const waveId = "wave:command:wide";
  const seats = Array.from({ length: 100 }, (_, index) => ({
    seatIndex: index,
    taskId: `task-${index}`,
    childThreadId: ThreadId.make(`thread-child-${index}`),
    label: `Reviewer ${index + 1}`,
    status: index % 10 === 0 ? ("failed" as const) : ("completed" as const),
    summary: `Finding ${index}: ${"y".repeat(2_000)}`,
  }));
  const { text, summaryTruncated } = delegatedWakeDetail("Wave settled.", seats, { waveId });
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  assert.isTrue(summaryTruncated);
  const [heading, counts, ...lines] = text.split("\n");
  assert.equal(heading, `Wave settled. ${WAVE_PAGE_HINT}`);
  assert.deepEqual(JSON.parse(counts!), {
    waveId,
    counts: { total: 100, failed: 10, completed: 90 },
  });
  assert.deepEqual(
    lines.map((line) => JSON.parse(line)),
    seats.map(({ seatIndex, label, taskId, status }, index) =>
      status === "completed"
        ? { seatIndex, label, status }
        : {
            seatIndex,
            label,
            taskId,
            status,
            reason: `Finding ${index}: ${"y".repeat(WAVE_POINTER_REASON_UNITS - `Finding ${index}: `.length)}`,
          },
    ),
  );
  assert.deepEqual(Object.keys(JSON.parse(lines[0]!)), [
    "seatIndex",
    "label",
    "taskId",
    "status",
    "reason",
  ]);
});

it("gives every failed seat a one-line reason ahead of any task id", () => {
  const seats = Array.from({ length: 100 }, (_, index) => ({
    seatIndex: index,
    taskId: `node:delegated-task:command%3Awave%3Acommand%3Amcp%3Awave%3Athread-e68b8fa2-dd78-485a-b790-9df0920a10b2%3Av035-impl-round-1%3A${index}`,
    childThreadId: null,
    label: "界".repeat(512),
    status: index < 93 ? ("completed" as const) : ("failed" as const),
    summary:
      index < 93
        ? `Finding ${index}: ${"y".repeat(2_000)}`
        : `Usage limit reached. Resets at 14:00.\n\nLast assistant message before the run failed:\n\n${"z".repeat(2_000)}`,
  }));
  const { text, summaryTruncated } = delegatedWakeDetail("Wave settled.", seats, {
    waveId: "wave:reasons",
  });
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  assert.isTrue(summaryTruncated);
  assert.notInclude(text, "more seats");
  const [heading, counts, ...lines] = text.split("\n");
  assert.equal(heading, `Wave settled. ${WAVE_PAGE_HINT}`);
  assert.deepEqual(JSON.parse(counts!), {
    waveId: "wave:reasons",
    counts: { total: 100, failed: 7, completed: 93 },
  });
  const rows = lines.map((line) => JSON.parse(line));
  assert.deepEqual(
    rows.map(({ seatIndex }) => seatIndex),
    Array.from({ length: 100 }, (_, index) => index),
  );
  for (const row of rows) {
    assert.equal(row.label, `${"界".repeat(15)}…`);
    if (row.status !== "failed") {
      assert.notProperty(row, "taskId");
      continue;
    }
    assert.isNotEmpty(row.reason);
    assert.equal(row.reason, "Usage limit reached. Resets at 14:00.");
    assert.isFalse(row.reason.includes("\n"));
  }
});

it.each([60, 90])(
  "shares reason bytes evenly across %i failed rows of a wide labelled wave",
  (failedSeats) => {
    const seats = Array.from({ length: 100 }, (_, index) => ({
      seatIndex: index,
      taskId: `task-${index}`,
      childThreadId: null,
      label: "界".repeat(WAVE_POINTER_LABEL_BYTES),
      status: index < failedSeats ? ("failed" as const) : ("completed" as const),
      summary: `Finding ${index}: ${"y".repeat(2_000)}`,
    }));
    const { text, summaryTruncated } = delegatedWakeDetail("Wave settled.", seats, {
      waveId: "wave:even-reasons",
    });
    assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
    assert.isTrue(summaryTruncated);
    const [heading, counts, ...lines] = text.split("\n");
    assert.equal(heading, `Wave settled. ${WAVE_PAGE_HINT}`);
    assert.deepEqual(JSON.parse(counts!), {
      waveId: "wave:even-reasons",
      counts: { total: 100, failed: failedSeats, completed: 100 - failedSeats },
    });
    const rows = lines.map((line) => JSON.parse(line));
    assert.deepEqual(
      rows.map(({ status }) => status),
      seats.map(({ status }) => status),
    );
    const reasons = rows
      .filter(({ status }) => status === "failed")
      .map(({ reason }) => reason as string);
    assert.lengthOf(reasons, failedSeats);
    for (const reason of reasons) {
      assert.include(reason, "Finding ");
      assert.isFalse(reason.includes("\n"));
    }
    const lengths = reasons.map((reason) => reason.length);
    assert.isAtMost(Math.max(...lengths) - Math.min(...lengths), 2);
  },
);

it("leaves labels out of an unlabelled wave and keeps task ids on its failed rows", () => {
  const seats = Array.from({ length: 100 }, (_, index) => ({
    seatIndex: index,
    taskId: `task-${index}`,
    childThreadId: null,
    status: index < 3 ? ("failed" as const) : ("completed" as const),
    summary: index < 3 ? `Finding ${index}: rejected` : `Finding ${index}: ${"y".repeat(2_000)}`,
  }));
  const { text } = delegatedWakeDetail("Wave settled.", seats, { waveId: "wave:unlabelled" });
  const [heading, counts, ...lines] = text.split("\n");
  assert.equal(heading, `Wave settled. ${WAVE_PAGE_HINT}`);
  assert.deepEqual(JSON.parse(counts!), {
    waveId: "wave:unlabelled",
    counts: { total: 100, failed: 3, completed: 97 },
  });
  assert.notMatch(text, /"label":"Seat \d+"/);
  const rows = lines.map((line) => JSON.parse(line));
  assert.deepEqual(
    rows
      .slice(0, 3)
      .map(({ seatIndex, taskId, status, reason }) => [seatIndex, taskId, status, reason]),
    seats
      .slice(0, 3)
      .map(({ seatIndex, taskId, status, summary }) => [seatIndex, taskId, status, summary]),
  );
  for (const [index, row] of rows.entries()) {
    assert.deepEqual(
      Object.keys(row),
      index < 3 ? ["seatIndex", "taskId", "status", "reason"] : ["seatIndex", "status"],
    );
  }
});

it("keeps the heading and counts when the rows of a wide wave overflow the budget", () => {
  const seats = Array.from({ length: 100 }, (_, index) => ({
    seatIndex: index,
    taskId: `node:delegated-task:command%3Awave%3Acommand%3Amcp%3Awave%3Athread-e68b8fa2-dd78-485a-b790-9df0920a10b2%3Av035-impl-round-1%3A${index}`,
    childThreadId: null,
    label: "界".repeat(WAVE_POINTER_LABEL_BYTES),
    status: "cancelled" as const,
    cancellationReason: "execution_timeout" as const,
    workspace: {
      status: "ready" as const,
      branch: "main",
      worktreePath: `/worktrees/seat-${index}`,
      baseCommitSha: "a".repeat(40),
      headCommitSha: "b".repeat(40),
      commitCount: 1,
      dirtyFileCount: 0,
      diffStat: "x".repeat(1024),
    },
  }));
  const { text, summaryTruncated } = delegatedWakeDetail("Wave settled.", seats, {
    waveId: "wave:overflow",
  });
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  assert.isTrue(summaryTruncated);
  const [heading, counts, ...lines] = text.split("\n");
  assert.equal(
    heading,
    `Wave settled. 100 settled seats still hold worktrees. Land their branches, then call hobotnica_worktree_cleanup({ waveId: "wave:overflow" }) to remove the merged, clean ones. ${WAVE_PAGE_HINT}`,
  );
  assert.deepEqual(JSON.parse(counts!), {
    waveId: "wave:overflow",
    counts: { total: 100, cancelled: 100 },
  });
  const more = lines.pop()!;
  const rows = lines.map((line) => JSON.parse(line));
  assert.equal(more, `...and ${100 - rows.length} more seats`);
  assert.isAbove(100 - rows.length, 0);
  assert.deepEqual(
    rows.map(({ seatIndex }) => seatIndex),
    Array.from({ length: rows.length }, (_, index) => index),
  );
  assert.equal(rows.length, 92);
  assert.equal(rows.filter((row) => row.taskId !== undefined).length, 0);
  for (const [index, row] of rows.entries()) {
    assert.deepEqual(row, {
      seatIndex: index,
      label: `${"界".repeat(15)}…`,
      status: "cancelled",
      cancellationReason: "execution_timeout",
      workspace: { status: "ready" },
      ...(row.taskId === undefined ? {} : { taskId: seats[index]!.taskId }),
    });
  }
});

it("keeps excerpts and omits the counts line for a wave that fits", () => {
  const seats = Array.from({ length: 3 }, (_, index) => ({
    seatIndex: index,
    taskId: `task-${index}`,
    childThreadId: null,
    status: "completed",
    summary: `Finding ${index}`,
  }));
  const { text, summaryTruncated } = delegatedWakeDetail("Wave settled.", seats, {
    waveId: "wave:small",
  });
  assert.isFalse(summaryTruncated);
  assert.notInclude(text, WAVE_PAGE_HINT);
  assert.deepEqual(
    wakeLines(text).map(({ seatIndex, summary }) => [seatIndex, summary]),
    seats.map(({ seatIndex, summary }) => [seatIndex, summary]),
  );
});

const readyWorkspace = (index: number) => ({
  status: "ready" as const,
  branch: `hbt/child/seat-${index}`,
  worktreePath: `/worktrees/seat-${index}`,
  baseCommitSha: "a".repeat(40),
  headCommitSha: "b".repeat(40),
  commitCount: 1,
  dirtyFileCount: 0,
  diffStat: "x".repeat(1024),
});

it("ends the heading with a cleanup hint when settled seats still hold worktrees", () => {
  const seats = Array.from({ length: 2 }, (_, index) => ({
    seatIndex: index,
    taskId: `task-${index}`,
    childThreadId: null,
    status: "completed",
    summary: `Finding ${index}`,
    workspace: readyWorkspace(index),
  }));
  const hint =
    ' 2 settled seats still hold worktrees. Land their branches, then call hobotnica_worktree_cleanup({ waveId: "wave:small" }) to remove the merged, clean ones.';
  const { text } = delegatedWakeDetail("Wave settled.", seats, { waveId: "wave:small" });
  assert.equal(text.split("\n")[0], `Wave settled.${hint}`);
  assert.notInclude(delegatedWakeDetail("Wave settled.", seats).text, "settled seats still hold");
  const unavailable = seats.map(({ workspace: _workspace, ...rest }) => ({
    ...rest,
    workspace: { status: "unavailable" as const, reason: "Test finalization completed." },
  }));
  assert.notInclude(
    delegatedWakeDetail("Wave settled.", unavailable, { waveId: "wave:small" }).text,
    "settled seats still hold",
  );
});

it("carries the cleanup hint ahead of the page hint when a wide wave leaves no useful excerpt", () => {
  const waveId = "wave:command:wide-ready";
  const seats = Array.from({ length: 100 }, (_, index) => ({
    seatIndex: index,
    taskId: `task-${index}`,
    childThreadId: ThreadId.make(`thread-child-${index}`),
    label: `Reviewer ${index + 1}`,
    status: index % 10 === 0 ? ("failed" as const) : ("completed" as const),
    summary: `Finding ${index}: ${"y".repeat(2_000)}`,
    workspace: readyWorkspace(index),
  }));
  const { text, summaryTruncated } = delegatedWakeDetail("Wave settled.", seats, { waveId });
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  assert.isTrue(summaryTruncated);
  const [heading, counts, ...lines] = text.split("\n");
  assert.include(heading!, "100 settled seats still hold worktrees.");
  assert.include(heading!, WAVE_PAGE_HINT);
  assert.isBelow(heading!.indexOf("settled seats still hold"), heading!.indexOf(WAVE_PAGE_HINT));
  assert.deepEqual(JSON.parse(counts!), {
    waveId,
    counts: { total: 100, failed: 10, completed: 90 },
  });
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).seatIndex),
    Array.from({ length: 100 }, (_, index) => index),
  );
});

it("names the wave read and the one-seat read in the page hint", () => {
  assert.equal(
    WAVE_PAGE_HINT,
    "Page outcomes with task_status({ waveId }); read one seat in full with task_status({ waveId, seatIndex }).",
  );
});

const titleCutWaveId = "wave:title-cut";
const titleCutHints = ` 100 settled seats still hold worktrees. Land their branches, then call hobotnica_worktree_cleanup({ waveId: "${titleCutWaveId}" }) to remove the merged, clean ones. Page outcomes with task_status({ waveId }); read one seat in full with task_status({ waveId, seatIndex }).`;
const fullWorktreeWave = () =>
  Array.from({ length: 100 }, (_, index) => ({
    seatIndex: index,
    taskId: `task-${index}`,
    childThreadId: null,
    label: "L".repeat(WAVE_POINTER_LABEL_BYTES),
    status: index % 10 === 0 ? ("failed" as const) : ("completed" as const),
    summary:
      index % 10 === 0
        ? `Finding ${index}: ${"y".repeat(2_000)}`
        : `Report ${index}: ${"p".repeat(2_000)}`,
    ...(index % 10 === 0
      ? {}
      : {
          structuredResult: {
            status: "accepted" as const,
            sourceRunId: RunId.make(`run:review-${index}`),
            value: reviewValue(1, index % 2 === 0 ? "approve" : "changes"),
          },
        }),
    workspace: readyWorkspace(index),
  }));
/** The rows of `fullWorktreeWave` as serialised, with `reasonYs` characters of each failed seat's reason. */
const fullWorktreeWaveLines = (reasonYs: ReadonlyArray<number>) =>
  Array.from({ length: 100 }, (_, index) =>
    JSON.stringify(
      index % 10 === 0
        ? {
            seatIndex: index,
            label: "L".repeat(WAVE_POINTER_LABEL_BYTES),
            status: "failed",
            workspace: { status: "ready" },
            reason: `Finding ${index}: ${"y".repeat(reasonYs[index / 10]!)}`,
          }
        : {
            seatIndex: index,
            label: "L".repeat(WAVE_POINTER_LABEL_BYTES),
            status: "completed",
            verdict: index % 2 === 0 ? "approve" : "changes",
            workspace: { status: "ready" },
          },
    ),
  );

it("keeps both hints and every failure reason when a full wake cuts a long title", () => {
  const { text, summaryTruncated } = delegatedWakeDetail(
    `Wave ${"界".repeat(512)} settled (100 members).`,
    fullWorktreeWave(),
    { waveId: titleCutWaveId },
  );
  assert.isTrue(summaryTruncated);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  const [heading, counts, ...lines] = text.split("\n");
  // The title floor is 96 bytes, which holds "Wave " and 30 three-byte characters.
  assert.equal(heading, `Wave ${"界".repeat(30)}${titleCutHints}`);
  assert.deepEqual(JSON.parse(counts!), {
    waveId: titleCutWaveId,
    counts: { total: 100, failed: 10, completed: 90 },
  });
  assert.equal(lines.filter((line) => JSON.parse(line).reason !== undefined).length, 10);
  assert.deepEqual(lines, fullWorktreeWaveLines([76, 75, 76, 76, 76, 76, 76, 76, 76, 76]));
});

it("leaves a short title whole and gives the rows' leftover bytes to the failure reasons", () => {
  const { text, summaryTruncated } = delegatedWakeDetail(
    "Wave settled (100 members).",
    fullWorktreeWave(),
    {
      waveId: titleCutWaveId,
    },
  );
  assert.isTrue(summaryTruncated);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  const [heading, counts, ...lines] = text.split("\n");
  assert.equal(heading, `Wave settled (100 members).${titleCutHints}`);
  assert.deepEqual(JSON.parse(counts!), {
    waveId: titleCutWaveId,
    counts: { total: 100, failed: 10, completed: 90 },
  });
  assert.deepEqual(lines, fullWorktreeWaveLines([83, 82, 82, 82, 83, 83, 83, 83, 83, 83]));
});

it("cuts a long title on a code-point boundary", () => {
  const { text } = delegatedWakeDetail(
    `Wave ${"𠮷".repeat(512)} settled (100 members).`,
    fullWorktreeWave(),
    { waveId: titleCutWaveId },
  );
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  assert.isTrue(text.isWellFormed());
  const [heading, , ...lines] = text.split("\n");
  // The 96-byte floor stops short of a 23rd four-byte character rather than splitting it.
  assert.equal(heading, `Wave ${"𠮷".repeat(22)}${titleCutHints}`);
  assert.deepEqual(lines, fullWorktreeWaveLines([77, 76, 76, 76, 76, 76, 76, 76, 76, 76]));
});

it("keeps the task_status hint when a long title yields to detail rows", () => {
  const seats = Array.from({ length: 20 }, (_, index) => ({
    seatIndex: index,
    taskId: `task-${index}-${"t".repeat(700)}`,
    childThreadId: null,
    status: "completed" as const,
  }));
  const { text, summaryTruncated } = delegatedWakeDetail(
    `Wave ${"界".repeat(512)} settled (20 members).`,
    seats,
    { waveId: "wave:long-title" },
  );
  assert.isTrue(summaryTruncated);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  const [heading, ...lines] = text.split("\n");
  assert.equal(heading, `Wave ${"界".repeat(32)} Use task_status with taskId for full results.`);
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).taskId),
    seats.map(({ taskId }) => taskId),
  );
});

it("keeps a whole emoji when an excerpt has room for it", () => {
  assert.equal(
    longestExcerpt("🙂", 1_500, () => true),
    "🙂",
  );
  assert.equal(
    longestExcerpt("a🙂b", 2, () => true),
    "a",
  );
  assert.equal(
    longestExcerpt("🙂🙂🙂", 1_500, (excerpt) => excerpt.length <= 4),
    "🙂🙂",
  );
  assert.isUndefined(longestExcerpt("🙂", 1_500, () => false));
});

it("shares emoji summaries on code points in a wake", () => {
  const seats = Array.from({ length: 20 }, (_, index) => ({
    taskId: `task-${index}`,
    childThreadId: null,
    status: "completed",
    summary: "🙂".repeat(2_000),
  }));
  const { text } = delegatedWakeDetail("Delegated tasks settled.", seats);
  assert.isTrue(text.isWellFormed());
  for (const { summary } of wakeLines(text)) {
    assert.isTrue(summary.length > 0 && summary.isWellFormed());
  }
});

it("keeps accepted verdicts inline before sharing summaries", () => {
  const seats = Array.from({ length: 20 }, (_, index) => ({
    taskId: `task-${index}`,
    childThreadId: ThreadId.make(`thread-child-${index}`),
    label: `Reviewer ${index}`,
    status: "completed",
    summary: "s".repeat(3_000),
    structuredResult: {
      status: "accepted" as const,
      sourceRunId: RunId.make(`run:review-${index}`),
      value: { verdict: "approve", summary: "v".repeat(200) },
    },
  }));
  const { text } = delegatedWakeDetail("Delegated tasks settled.", seats);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  for (const [index, line] of wakeLines(text).entries()) {
    assert.deepEqual(line.structuredResult, seats[index]!.structuredResult);
    assert.isAbove(line.summary.length, 100);
  }
});

it("keeps sibling summaries whole when one seat returns a large structured value", () => {
  const seats = Array.from({ length: 6 }, (_, index) => ({
    taskId: `task-${index}`,
    childThreadId: ThreadId.make(`thread-child-${index}`),
    label: `Reviewer ${index}`,
    status: "completed",
    summary: `${index}${"s".repeat(1_399)}`,
    ...(index === 0
      ? {
          structuredResult: {
            status: "accepted" as const,
            sourceRunId: RunId.make("run:review-0"),
            value: { report: "r".repeat(13_000) },
          },
        }
      : {}),
  }));
  const { text } = delegatedWakeDetail("Delegated tasks settled.", seats);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  const lines = wakeLines(text);
  assert.deepEqual(
    lines.map(({ summary }) => summary),
    seats.map(({ summary }) => summary),
  );
  assert.deepEqual(lines[0]!.structuredResult, {
    status: "accepted",
    sourceRunId: "run:review-0",
    valueOmitted: true,
  });
});

it("keeps the verdict on wake handles that omit a large review value", () => {
  // Long summaries take their even share first, so neither value fits after them.
  const seats = [0, 1].map((index) => ({
    taskId: `task-${index}`,
    childThreadId: ThreadId.make(`thread-child-${index}`),
    label: `Reviewer ${index + 1}`,
    status: "completed",
    summary: `Report ${index}: ${"p".repeat(3_000)}`,
    structuredResult: {
      status: "accepted" as const,
      sourceRunId: RunId.make(`run:review-${index}`),
      value: reviewValue(12, index === 0 ? "approve" : "changes"),
    },
  }));
  for (const { structuredResult } of seats)
    assert.isAbove(Buffer.byteLength(JSON.stringify(structuredResult.value)), 12_000);
  const { text, summaryTruncated } = delegatedWakeDetail("Delegated tasks settled.", seats);
  assert.isTrue(summaryTruncated);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  for (const verdict of ["approve", "changes"] as const) {
    assert.include(text, `"valueOmitted":true,"verdict":${JSON.stringify(reviewVerdict(verdict))}`);
  }
  assert.notInclude(text, '"value":{');
  const lines = wakeLines(text);
  assert.deepEqual(
    lines.map(({ structuredResult }) => structuredResult),
    seats.map(({ structuredResult }) => ({
      status: "accepted",
      sourceRunId: structuredResult.sourceRunId,
      valueOmitted: true,
      verdict: reviewVerdict(structuredResult.value.verdict),
    })),
  );
  for (const [index, { summary }] of lines.entries())
    assert.isTrue(summary.startsWith(`Report ${index}: `));
});

it("puts the verdict right after status on accepted pointer rows only", () => {
  const waveId = "wave:verdicts";
  const seats = Array.from({ length: 100 }, (_, index) => ({
    seatIndex: index,
    taskId: `task-${index}`,
    childThreadId: null,
    label: `Reviewer ${index + 1}`,
    status: index % 10 === 0 ? ("failed" as const) : ("completed" as const),
    summary: `Finding ${index}: ${"y".repeat(2_000)}`,
    ...(index % 3 === 0 && index % 10 !== 0
      ? {
          structuredResult: {
            status: "accepted" as const,
            sourceRunId: RunId.make(`run:review-${index}`),
            value: reviewValue(1, index % 2 === 0 ? "approve" : "changes"),
          },
        }
      : {}),
  }));
  const { text, summaryTruncated } = delegatedWakeDetail("Wave settled.", seats, { waveId });
  assert.isTrue(summaryTruncated);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  const [heading, counts, ...lines] = text.split("\n");
  assert.equal(heading, `Wave settled. ${WAVE_PAGE_HINT}`);
  assert.deepEqual(JSON.parse(counts!), {
    waveId,
    counts: { total: 100, failed: 10, completed: 90 },
  });
  const rows = lines.filter((line) => line.startsWith("{"));
  assert.isNotEmpty(rows);
  for (const [line, seat] of rows.map((line, index) => [line, seats[index]!] as const)) {
    const { structuredResult } = seat;
    assert.equal(Object.hasOwn(JSON.parse(line), "verdict"), structuredResult !== undefined);
    if (structuredResult !== undefined)
      assert.equal(
        line,
        JSON.stringify({
          seatIndex: seat.seatIndex,
          label: seat.label,
          status: "completed",
          verdict: structuredResult.value.verdict,
        }),
      );
  }
});

it("keeps a 100-seat pointer-mode review wave within budget with its counts line", () => {
  const waveId = "wave:review-verdicts";
  const seats = Array.from({ length: 100 }, (_, index) => ({
    seatIndex: index,
    taskId: `task-${index}`,
    childThreadId: null,
    label: "R".repeat(WAVE_POINTER_LABEL_BYTES),
    status: "cancelled" as const,
    cancellationReason: "execution_timeout" as const,
    summary: `Finding ${index}: ${"y".repeat(2_000)}`,
    structuredResult: {
      status: "accepted" as const,
      sourceRunId: RunId.make(`run:review-${index}`),
      value: reviewValue(1),
    },
    workspace: {
      status: "ready" as const,
      branch: "main",
      worktreePath: `/worktrees/seat-${index}`,
      baseCommitSha: "a".repeat(40),
      headCommitSha: "b".repeat(40),
      commitCount: 1,
      dirtyFileCount: 0,
      diffStat: "",
    },
  }));
  const { text, summaryTruncated } = delegatedWakeDetail("Wave settled.", seats, { waveId });
  assert.isTrue(summaryTruncated);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  const [heading, counts, ...lines] = text.split("\n");
  assert.isTrue(heading!.startsWith("Wave settled. 100 settled seats still hold worktrees."));
  assert.isTrue(heading!.endsWith(WAVE_PAGE_HINT));
  assert.deepEqual(JSON.parse(counts!), { waveId, counts: { total: 100, cancelled: 100 } });
  // The verdict is part of each row's measured size, so the rows overflow instead of the text.
  const more = lines.pop()!;
  assert.equal(more, `...and ${100 - lines.length} more seats`);
  assert.isAbove(100 - lines.length, 0);
  assert.isNotEmpty(lines);
  // Leftover bytes go to task ids, front rows first; the verdict keeps its place after status.
  assert.lengthOf(lines, 82);
  for (const [index, line] of lines.entries())
    assert.equal(
      line,
      JSON.stringify({
        seatIndex: index,
        label: "R".repeat(WAVE_POINTER_LABEL_BYTES),
        ...(index < 7 ? { taskId: `task-${index}` } : {}),
        status: "cancelled",
        verdict: "changes",
        cancellationReason: "execution_timeout",
        workspace: { status: "ready" },
      }),
    );
});

it("spends wave bytes on excerpts before long display labels", () => {
  const seats = Array.from({ length: 32 }, (_, index) => ({
    seatIndex: index,
    taskId: `task-${index}`,
    childThreadId: ThreadId.make(`thread-child-${index}`),
    label: `${index}`.padEnd(96, "L"),
    status: "completed",
    summary: `${index}`.padEnd(240, "f"),
  }));
  const { text } = delegatedWakeDetail("Wave settled.", seats, { waveId: "wave:labels" });
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 16_000);
  assert.notInclude(text, WAVE_PAGE_HINT);
  assert.deepEqual(
    wakeLines(text).map(({ seatIndex, summary }) => [seatIndex, summary]),
    seats.map(({ seatIndex, summary }) => [seatIndex, summary]),
  );
});
