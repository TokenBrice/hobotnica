import { assert, describe, it } from "@effect/vitest";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  ContextTransferId,
  EnvironmentId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type OrchestrationV2RuntimeRequest,
  OrchestratorMcpTaskBatchStatusResult,
  OrchestratorMcpTaskStatusResult,
  OrchestratorMcpWaveStatusResult,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type DelegatedStructuredResult,
  type OrchestratorMcpCompactTaskResult,
  type OrchestratorMcpDelegateTaskResult,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { turnItemFixture } from "../../orchestration-v2/testkit/OrchestrationBuilders.ts";
import {
  makeScope,
  makeThreadProjection,
  makeThreadShell,
} from "../OrchestratorMcpService.testkit.ts";
import {
  WAVE_PAGE_NEXT_PAGE,
  WAVE_PAGE_NEXT_PAGE_DETAIL,
  WAVE_PAGE_NEXT_TRUNCATED,
  batchEnvelope,
  batchWake,
  compactTaskResult,
  compactWaveMemberWithin,
  jsonBytes,
  listItemFromShell,
  oversizedBatchTask,
  pausedTaskNext,
  threadDetail,
  threadListRowFor,
  timelineItemsWithinBudget,
  waveMemberWithin,
  toolResultBytes,
  wavePageUnlisted,
  type WaveStatusMember,
} from "./resultFormat.ts";

// The caps A7 fixes; the module keeps its own copies private.
const COMPACT_SUMMARY_BYTES = 600;
const runId = RunId.make("run:result-format");
const taskId = NodeId.make("node:result-format");
const childThreadId = ThreadId.make("thread:result-format");

type Accepted = Extract<DelegatedStructuredResult, { status: "accepted" }>;
const accepted = (value: Schema.Json): Accepted => ({
  status: "accepted",
  sourceRunId: runId,
  value,
});
const valueHandle = { status: "accepted", sourceRunId: runId, valueOmitted: true } as const;
const reviewValue = (summaryBytes: number) => ({
  verdict: "changes",
  summary: "s".repeat(summaryBytes),
  blockersCount: 0,
  majorsCount: 2,
  minorsCount: 3,
  findings: [],
});
const reviewHandle = {
  ...valueHandle,
  verdict: { verdict: "changes" as const, blockersCount: 0, majorsCount: 2, minorsCount: 3 },
};

const fullRecord = (
  overrides: Partial<OrchestratorMcpDelegateTaskResult> = {},
): OrchestratorMcpDelegateTaskResult => ({
  taskId,
  childThreadId,
  link: "hobotnica://thread/thread:result-format",
  childRunId: runId,
  childNodeId: taskId,
  status: "completed",
  workState: "result_available",
  hasPendingChildRuns: false,
  latestTerminalRunId: runId,
  latestTerminalStatus: "completed",
  latestTerminalSummary: null,
  latestTerminalResultContextTransferId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
  options: [],
  summary: "Done.",
  structuredResult: { status: "not_requested", sourceRunId: null },
  resultContextTransferId: ContextTransferId.make("transfer:result-format"),
  hasPendingQuestion: false,
  pendingApproval: null,
  waitTimedOut: false,
  ...overrides,
});

type Pause = NonNullable<OrchestratorMcpDelegateTaskResult["pause"]>;
const pause = (overrides: Partial<Pause> = {}): Pause => ({
  sourceRunId: runId,
  reason: "turn_limit",
  partialSummary: null,
  requiredNativeSessionId: null,
  canContinueInSession: true,
  remainingContinuations: 2,
  ...overrides,
});

const member = (task: WaveStatusMember["task"]): WaveStatusMember => ({
  seatIndex: 0,
  label: "Reviewer",
  status: "completed",
  task,
});

type Keys = Record<string, unknown>;
const encodeBatch = Schema.encodeUnknownSync(OrchestratorMcpTaskBatchStatusResult);
const encodeStatus = Schema.encodeUnknownSync(OrchestratorMcpTaskStatusResult);
const encodeWave = Schema.encodeUnknownSync(OrchestratorMcpWaveStatusResult);
const encodedTasks = (batch: unknown) => (batch as { tasks: Keys[] }).tasks;
const encodedTask = (page: unknown) =>
  (page as { members: Array<{ task: Keys }> }).members[0]!.task;
const wavePage = (entry: WaveStatusMember): OrchestratorMcpWaveStatusResult => ({
  waveId: "wave:result-format",
  status: "settled",
  members: [entry],
});

describe("compactTaskResult", () => {
  it("keeps the allowlisted keys and drops the rest of the full record", () => {
    assert.deepEqual(compactTaskResult(fullRecord({ next: "Completion wakes this thread." })), {
      taskId,
      childThreadId,
      link: "hobotnica://thread/thread:result-format",
      status: "completed",
      workState: "result_available",
      summary: "Done.",
    });
  });

  it("cuts a summary to 600 UTF-8 bytes without splitting a character and flags it", () => {
    const exact = "a".repeat(COMPACT_SUMMARY_BYTES);
    const kept = compactTaskResult(fullRecord({ summary: exact }));
    assert.equal(kept.summary, exact);
    assert.notProperty(kept, "summaryTruncated");

    const cut = compactTaskResult(fullRecord({ summary: "é".repeat(1_000) }));
    assert.isTrue(cut.summaryTruncated);
    assert.isAtMost(Buffer.byteLength(cut.summary ?? "", "utf8"), COMPACT_SUMMARY_BYTES);
    assert.isTrue(cut.summary?.endsWith("..."));

    const emoji = compactTaskResult(fullRecord({ summary: "😀".repeat(300) }));
    assert.isTrue(emoji.summary?.isWellFormed());
    assert.isTrue(emoji.summary?.endsWith("..."));
    assert.isAtMost(Buffer.byteLength(emoji.summary ?? "", "utf8"), COMPACT_SUMMARY_BYTES);
    assert.isAbove(Buffer.byteLength(emoji.summary ?? "", "utf8"), COMPACT_SUMMARY_BYTES - 4);
  });

  it("keeps an accepted value inline up to 1,500 bytes, then a handle", () => {
    const overhead = jsonBytes(accepted(""));
    const value = (bytes: number) => accepted("v".repeat(bytes - overhead));
    assert.equal(jsonBytes(value(1_500)), 1_500);
    const inline = compactTaskResult(fullRecord({ structuredResult: value(1_500) }));
    assert.deepEqual(inline.structuredResult, value(1_500));
    assert.notProperty(inline, "summaryTruncated");

    const omitted = compactTaskResult(fullRecord({ structuredResult: value(1_501) }));
    assert.deepEqual(omitted.structuredResult, valueHandle);
    assert.isTrue(omitted.summaryTruncated);

    assert.deepEqual(
      compactTaskResult(fullRecord({ structuredResult: { status: "missing", sourceRunId: null } }))
        .structuredResult,
      { status: "missing", sourceRunId: null },
    );
    assert.notProperty(compactTaskResult(fullRecord()), "structuredResult");
  });

  it("keeps a pause's resume handle and flags a dropped partial summary", () => {
    const resumeHandle = {
      sourceRunId: runId,
      reason: "turn_limit",
      canContinueInSession: true,
      remainingContinuations: 2,
    };
    const truncated = compactTaskResult(
      fullRecord({
        status: "paused",
        workState: "paused",
        summary: "Partial report",
        pause: pause({
          partialSummary: "Partial report",
          occurrenceRunId: RunId.make("run:occurrence"),
          requiredNativeSessionId: "native:session",
        }),
      }),
    );
    assert.deepEqual(truncated.pause, resumeHandle);
    assert.equal(truncated.summary, "Partial report");
    assert.isTrue(truncated.summaryTruncated);

    const uncut = compactTaskResult(fullRecord({ pause: pause() }));
    assert.deepEqual(uncut.pause, resumeHandle);
    assert.notProperty(uncut, "summaryTruncated");
  });

  it("shows the latest terminal status only on a task that is not terminal itself", () => {
    const resumed = compactTaskResult(
      fullRecord({ status: "running", workState: "working", latestTerminalStatus: "cancelled" }),
    );
    assert.equal(resumed.latestTerminalStatus, "cancelled");
    for (const record of [
      fullRecord(),
      fullRecord({ status: "running", latestTerminalStatus: null }),
    ]) {
      assert.notProperty(compactTaskResult(record), "latestTerminalStatus");
    }
  });

  it("keeps failure, usageLimit, workspace and a pending approval, and only a true question", () => {
    const pendingApproval = {
      requestId: RuntimeRequestId.make("request:result-format"),
      kind: "command",
      runId,
    } as const;
    const rich = compactTaskResult(
      fullRecord({
        status: "failed",
        failure: { class: "usage_limit", code: "1308", retryable: false },
        usageLimit: { limitedUntil: "2026-12-10T10:00:00.000Z" },
        workspace: {
          status: "ready",
          branch: "main",
          worktreePath: "/tmp/result-format",
          baseCommitSha: "a".repeat(40),
          headCommitSha: "b".repeat(40),
          commitCount: 1,
          dirtyFileCount: 0,
          diffStat: "1 file changed",
        },
        cancellationReason: "execution_timeout",
        remoteChild: {
          environmentId: EnvironmentId.make("environment:remote"),
          threadId: ThreadId.make("thread:remote"),
          label: "Remote child",
        },
        pendingApproval,
        hasPendingQuestion: true,
      }),
    );
    assert.deepEqual(rich.failure, { class: "usage_limit", code: "1308", retryable: false });
    assert.deepEqual(rich.usageLimit, { limitedUntil: "2026-12-10T10:00:00.000Z" });
    const compactWorkspace = {
      status: "ready" as const,
      branch: "main",
      worktreePath: "/tmp/result-format",
      headCommitSha: "b".repeat(40),
      commitCount: 1,
      dirtyFileCount: 0,
    };
    assert.deepEqual(rich.workspace, compactWorkspace);
    assert.deepEqual<unknown>(encodeBatch({ tasks: [rich] }).tasks[0]?.workspace, compactWorkspace);
    assert.deepEqual(
      compactTaskResult(
        fullRecord({ workspace: { status: "unavailable", reason: "No worktree." } }),
      ).workspace,
      { status: "unavailable", reason: "No worktree." },
    );
    assert.equal(rich.cancellationReason, "execution_timeout");
    assert.deepEqual(rich.remoteChild?.threadId, "thread:remote");
    assert.deepEqual(rich.pendingApproval, pendingApproval);
    assert.isTrue(rich.hasPendingQuestion);

    const plain = compactTaskResult(fullRecord());
    for (const key of [
      "failure",
      "usageLimit",
      "workspace",
      "pendingApproval",
      "hasPendingQuestion",
      "remoteChild",
    ]) {
      assert.notProperty(plain, key);
    }
  });

  it("flags a record the server already cut and never falls back to a partial summary", () => {
    assert.isTrue(compactTaskResult(fullRecord({ summaryTruncated: true })).summaryTruncated);
    assert.isNull(compactTaskResult(fullRecord({ summary: null, pause: pause() })).summary);
  });

  it("survives encoding through the batch result union", () => {
    const [encodedFull, encodedCompact] = encodedTasks(
      encodeBatch({
        tasks: [
          fullRecord({ next: "Completion wakes this thread." }),
          compactTaskResult(
            fullRecord({ summary: "s".repeat(900), structuredResult: accepted(null) }),
          ),
        ],
      }),
    );
    assert.equal(encodedFull!.childRunId, runId);
    assert.equal(encodedCompact!.childThreadId, childThreadId);
    assert.notProperty(encodedCompact!, "childRunId");
    assert.isTrue(encodedCompact!.summaryTruncated === true);
    assert.deepEqual(encodedCompact!.structuredResult, accepted(null));

    const omitted = encodeBatch({
      next: "Completion wakes this thread.",
      tasks: [compactTaskResult(fullRecord({ structuredResult: accepted("v".repeat(2_000)) }))],
    });
    assert.equal((omitted as Keys).next, "Completion wakes this thread.");
    const [handleRow] = encodedTasks(omitted);
    assert.deepEqual(handleRow!.structuredResult, valueHandle);
    assert.isTrue(handleRow!.summaryTruncated === true);
    assert.doesNotThrow(() => encodeStatus(omitted));
  });

  it("keeps the review handle when large metadata forces a minimal wave or batch row", () => {
    const record = fullRecord({
      structuredResult: accepted(reviewValue(1_900)),
      link: "L".repeat(30_000),
    });
    const minimal = {
      taskId,
      status: record.status,
      summaryTruncated: true as const,
      structuredResult: reviewHandle,
    };
    const wave = waveMemberWithin(member(record), toolResultBytes(member(minimal)));
    assert.deepEqual(encodedTask(encodeWave(wavePage(wave))), minimal);
    const batch = { ...minimal, childThreadId, workState: record.workState, summary: null };
    assert.deepEqual(oversizedBatchTask(record, true, toolResultBytes(batch)), batch);
  });

  it("keeps the verdict on the handle of a review value too large to inline", () => {
    const review = accepted(reviewValue(1_900));
    assert.isAbove(jsonBytes(review), 1_500);
    const omitted = encodeBatch({
      tasks: [compactTaskResult(fullRecord({ structuredResult: review }))],
    });
    const [handleRow] = encodedTasks(omitted);
    assert.isTrue(handleRow!.summaryTruncated === true);
    assert.deepEqual(handleRow!.structuredResult, reviewHandle);
    assert.doesNotThrow(() => encodeStatus(omitted));
    // A large value that is not a verdict keeps the handle without one.
    assert.deepEqual(
      compactTaskResult(fullRecord({ structuredResult: accepted("v".repeat(2_000)) }))
        .structuredResult,
      valueHandle,
    );
  });
});

describe("compactWaveMemberWithin", () => {
  const row = () =>
    compactTaskResult(
      fullRecord({
        status: "paused",
        workState: "paused",
        summary: "s".repeat(900),
        structuredResult: accepted("v".repeat(1_000)),
        pause: pause({ partialSummary: "Partial report" }),
      }),
    );
  const handle = { taskId, status: "paused" as const, summaryTruncated: true as const };

  it("returns a row that fits as is, and passes full records, handles and empty seats through", () => {
    const entry = member(row());
    assert.deepEqual(compactWaveMemberWithin(entry, toolResultBytes(entry)), entry);
    const full = member(fullRecord());
    assert.deepEqual(compactWaveMemberWithin(full, 1), full);
    const pointer = member(handle);
    assert.deepEqual(compactWaveMemberWithin(pointer, 1), pointer);
    assert.deepEqual(compactWaveMemberWithin(member(null), 1), member(null));
  });

  it("step 2 nulls the summary, replaces an inline accepted value and keeps the resume handle", () => {
    const source = row();
    const reduced: OrchestratorMcpCompactTaskResult = {
      ...source,
      structuredResult: valueHandle,
      summary: null,
      summaryTruncated: true,
    };
    assert.notDeepEqual(source.structuredResult, reduced.structuredResult);
    const entry = member(source);
    const fitted = compactWaveMemberWithin(entry, toolResultBytes({ ...entry, task: reduced }));
    assert.isAbove(toolResultBytes(entry), toolResultBytes(fitted));
    assert.deepEqual(fitted.task, reduced);
    // A truncated compact row must not collapse into the handle member of the union.
    const task = encodedTask(encodeWave(wavePage(fitted)));
    assert.equal(task.taskId, taskId);
    assert.equal(task.childThreadId, childThreadId);
    assert.equal(task.workState, "paused");
    assert.deepEqual(task.pause, reduced.pause);
    assert.isNull(task.summary);
    assert.isTrue(task.summaryTruncated === true);
    assert.deepEqual(task.structuredResult, valueHandle);
  });

  it("step 2 keeps the verdict on the handle that replaces an inline review value", () => {
    const review = accepted(reviewValue(880));
    assert.isBelow(jsonBytes(review), 1_500);
    const source = compactTaskResult(
      fullRecord({
        status: "paused",
        workState: "paused",
        summary: "s".repeat(900),
        structuredResult: review,
      }),
    );
    assert.deepEqual(source.structuredResult, review);
    const reduced: OrchestratorMcpCompactTaskResult = {
      ...source,
      structuredResult: reviewHandle,
      summary: null,
      summaryTruncated: true,
    };
    const entry = member(source);
    const fitted = compactWaveMemberWithin(entry, toolResultBytes({ ...entry, task: reduced }));
    assert.deepEqual(fitted.task, reduced);
    const task = encodedTask(encodeWave(wavePage(fitted)));
    assert.equal(task.taskId, taskId);
    assert.isNull(task.summary);
    assert.isTrue(task.summaryTruncated === true);
    assert.deepEqual(task.structuredResult, reviewHandle);
  });

  it("falls back to the handle, then an unlabeled handle, then no task", () => {
    const entry = member(row());
    const pointerBytes = toolResultBytes({ ...entry, task: handle });
    const pointer = compactWaveMemberWithin(entry, pointerBytes);
    assert.deepEqual(pointer.task, handle);
    assert.equal(pointer.label, "Reviewer");
    const unlabeled = compactWaveMemberWithin(entry, pointerBytes - 1);
    assert.isNull(unlabeled.label);
    assert.deepEqual(unlabeled.task, handle);
    const { label: _label, ...withoutLabel } = entry;
    const empty = { ...withoutLabel, label: null, task: null };
    assert.deepEqual(compactWaveMemberWithin(entry, toolResultBytes(empty)), empty);
  });

  it("cuts an oversized label and flags the row", () => {
    const entry = { ...member(row()), label: "界".repeat(300) };
    const fitted = compactWaveMemberWithin(entry, toolResultBytes(entry));
    assert.isAtMost(Buffer.byteLength(fitted.label ?? "", "utf8"), 96);
    assert.isTrue(fitted.label?.endsWith("…"));
    assert.isTrue((fitted.task as OrchestratorMcpCompactTaskResult).summaryTruncated);
  });
});

describe("wave page hints", () => {
  it("name both full reads", () => {
    assert.equal(
      WAVE_PAGE_NEXT_TRUNCATED,
      "Rows with summaryTruncated may omit structuredResult. Read one in full with task_status({ taskId }) or task_status({ waveId, seatIndex }).",
    );
    assert.equal(
      wavePageUnlisted(0),
      "seatIndex 0 has a task ID too long for any page, so its task is not listed.",
    );
  });

  it("keep the next page in the read mode that issued the cursor", () => {
    assert.equal(
      WAVE_PAGE_NEXT_PAGE,
      "More members remain: call task_status({ waveId, cursor: nextCursor }).",
    );
    assert.equal(
      WAVE_PAGE_NEXT_PAGE_DETAIL,
      "More members remain: call task_status({ waveId, cursor: nextCursor, detail: true }).",
    );
  });
});

describe("paused task hints", () => {
  const resumable = pause({ requiredNativeSessionId: "native-session" });
  const paused = (overrides: Partial<Pause>) =>
    fullRecord({ status: "paused", workState: "working", pause: { ...resumable, ...overrides } });

  it("recommend task_resume only for a pause its session can continue", () => {
    assert.equal(
      pausedTaskNext(paused({})),
      `Paused. Continue with task_resume({ taskId, expectedSourceRunId: "${runId}", clientRequestId }).`,
    );
    assert.isUndefined(pausedTaskNext(paused({ canContinueInSession: false })));
    assert.isUndefined(pausedTaskNext(paused({ requiredNativeSessionId: null })));
    assert.isUndefined(pausedTaskNext(paused({ remainingContinuations: 0 })));
    assert.isUndefined(pausedTaskNext(fullRecord({ pause: resumable })));
  });

  it("keep a task's resume hint off the batch page while the running hint rises to it", () => {
    const resume = pausedTaskNext(paused({}));
    assert.isUndefined(batchWake(resume));
    assert.deepEqual(batchEnvelope(undefined, false, batchWake(resume)), {});
    assert.equal(batchWake(ORCHESTRATOR_MCP_RUNNING_TASK_NEXT), ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
    assert.deepEqual(
      batchEnvelope(undefined, false, batchWake(ORCHESTRATOR_MCP_RUNNING_TASK_NEXT)),
      { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT },
    );
    // The compact row still names the pause it belongs to.
    assert.deepEqual(compactTaskResult(paused({})).pause, {
      sourceRunId: runId,
      reason: "turn_limit",
      canContinueInSession: true,
      remainingContinuations: 2,
    });
  });
});

describe("thread rows", () => {
  const threadId = ThreadId.make("thread:result-format:row");
  const at = DateTime.makeUnsafe(0);
  const threadScope = makeScope({
    environmentId: EnvironmentId.make("env"),
    requestNamespace: "provider-session:result-format",
    thread: {
      threadId: ThreadId.make("thread:result-format:caller"),
      providerSessionId: "session",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
  });

  it("mark only a provider-run subagent as read-only", () => {
    for (const creationSource of ["provider", "mcp"] as const) {
      const lineage = {
        rootThreadId: childThreadId,
        parentThreadId: childThreadId,
        relationshipToParent: "subagent",
      } as const;
      const shell = makeThreadShell({ id: threadId, creationSource, lineage });
      const projection = makeThreadProjection({
        thread: { id: threadId, creationSource, lineage },
      });
      const expected = creationSource === "provider" ? true : undefined;
      assert.equal(listItemFromShell(threadScope, shell).readOnly, expected);
      assert.equal(threadDetail(threadScope, projection, 0, 0, shell, true).readOnly, expected);
    }
  });

  it("leave out unset and default fields for an agent only", () => {
    const shell = makeThreadShell({ id: threadId });
    const item = listItemFromShell(threadScope, shell);
    const row = threadListRowFor(threadScope, item.projectId, item);
    for (const [key, value] of Object.entries(row)) {
      assert.isTrue(value !== null && value !== false && value !== undefined, key);
      assert.deepEqual(value, item[key as keyof typeof item]);
    }
    for (const kept of ["threadId", "title", "status", "model", "runtimeMode", "updatedAt"]) {
      assert.property(row, kept);
    }
    assert.notProperty(row, "projectId");
    assert.notProperty(row, "interactionMode");
    // A list of every project names no project, so its rows do.
    assert.equal(threadListRowFor(threadScope, null, item).projectId, item.projectId);
    const planned = { ...item, interactionMode: "plan", settled: true } as const;
    assert.deepInclude(threadListRowFor(threadScope, item.projectId, planned), {
      interactionMode: "plan",
      settled: true,
    });
    assert.strictEqual(threadListRowFor({ thread: undefined }, item.projectId, item), item);
  });

  it("say why the latest run failed and when its usage limit resets", () => {
    const failure = {
      lastErrorClass: "usage_limit",
      usageLimitResetAt: "2099-01-01T00:00:00.000Z",
    } as const;
    const detail = (shell: Partial<typeof failure>) =>
      threadDetail(
        threadScope,
        makeThreadProjection({ thread: { id: threadId } }),
        0,
        0,
        makeThreadShell({ id: threadId, ...shell }),
        true,
      );
    assert.deepInclude(detail(failure), failure);
    assert.notProperty(detail({}), "lastErrorClass");
    assert.notProperty(detail({}), "usageLimitResetAt");
  });

  it("show a question's answers first, with attachment metadata only", () => {
    const requestId = RuntimeRequestId.make("question");
    const questions = [{ id: "choice", header: "Choice", question: "Which color?", options: [] }];
    const file = {
      type: "file" as const,
      id: "attachment-1",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 12,
    };
    const textOf = (attachments?: ReadonlyArray<unknown>) => {
      const item = turnItemFixture({
        type: "user_input_request",
        id: TurnItemId.make("item"),
        threadId,
        nodeId: taskId,
        runId,
        ordinal: 1,
        status: "completed",
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        requestId,
        questions,
        ...(attachments === undefined
          ? {}
          : {
              questionAnswer: {
                requestId,
                answers: { choice: "blue" },
                attachmentsByQuestionId: { choice: attachments as never },
              },
            }),
      });
      const { items } = timelineItemsWithinBudget(
        { nextPosition: null, hasMore: false },
        [
          {
            row: {
              item,
              position: 0,
              visibility: "local",
              sourceThreadId: threadId,
              sourceItemId: item.id,
            },
            maxChars: 5_000,
            messagesOnly: false,
            messagesByThreadId: new Map(),
          },
        ],
        true,
        (read) => read,
      );
      return items[0]?.text;
    };
    assert.equal(textOf(), JSON.stringify(questions));
    assert.equal(textOf([]), JSON.stringify({ answers: { choice: "blue" }, questions }));
    assert.equal(
      textOf([{ ...file, source: { _tag: "pasted-text" } }]),
      JSON.stringify({
        answers: { choice: "blue" },
        attachmentsByQuestionId: { choice: [file] },
        questions,
      }),
    );
  });

  it("name the live questions the running turn waits on", () => {
    const running = ProviderTurnId.make("turn:running");
    const request = (
      id: string,
      overrides: Partial<OrchestrationV2RuntimeRequest> = {},
    ): OrchestrationV2RuntimeRequest => ({
      id: RuntimeRequestId.make(id),
      nodeId: taskId,
      providerTurnId: running,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
      createdAt: at,
      resolvedAt: null,
      ...overrides,
    });
    const detail = (runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>) =>
      threadDetail(
        threadScope,
        makeThreadProjection({
          thread: { id: threadId },
          providerTurns: [
            {
              id: running,
              providerThreadId: ProviderThreadId.make("provider-thread"),
              nodeId: taskId,
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: at,
              completedAt: null,
            },
          ],
          runtimeRequests,
        }),
        0,
        0,
        makeThreadShell({ id: threadId }),
        true,
      );
    const others = [
      request("answered", { status: "resolved" }),
      request("approval", { kind: "command" }),
      request("message", { responseCapability: { type: "message" } }),
      request("ended", { providerTurnId: ProviderTurnId.make("turn:ended") }),
      request("session", { providerTurnId: null }),
    ];
    assert.deepEqual(detail([...others, request("open")]).pendingQuestionRequestIds, [
      RuntimeRequestId.make("open"),
    ]);
    assert.isUndefined(detail(others).pendingQuestionRequestIds);
  });
});
