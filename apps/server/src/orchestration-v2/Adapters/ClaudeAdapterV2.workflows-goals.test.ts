// @effect-diagnostics nodeBuiltinImport:off -- workflow fixtures use files and the fake Claude CLI uses Node streams
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import type {
  TaskCreateInput,
  TaskCreateOutput,
  TaskListOutput,
  TaskUpdateInput,
  TaskUpdateOutput,
} from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ProviderReplayTranscript,
  RunAttemptId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { WorkflowAgentTranscriptReadObserver } from "../workflowAgentTranscript.ts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { makeClaudeUserMessage } from "./claudeUserMessage.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import { ClaudeAgentSdkQueryRunnerError } from "./claudeQueryErrors.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import {
  ClaudeOrchestratorReplayHarness,
  CLAUDE_TEST_RUNTIME_POLICY,
  makeClaudeTestTurnInput,
  WAKE_NATIVE_SESSION,
  claudeSdkFrame,
  makeAssistantTextFrame,
  makeAssistantErrorFrame,
  makeResultFrame,
  wakeTurnInit,
  makeWakeHarnessWithOptions,
  makeWakeHarness,
  makeSubagentTaskStartedFrame,
  makeSubagentNotificationFrame,
} from "./ClaudeAdapterV2.testkit.ts";
import { provideDeterministicTestRuntime } from "../testkit/DeterministicRuntime.ts";
import { runOrchestratorV2Scenario } from "../testkit/OrchestratorScenario.ts";
import { layerProviderReplay } from "../testkit/ProviderReplayHarness.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  CLAUDE_MODEL_SELECTION,
  materializeFixtureInput,
  projectionFor,
} from "../testkit/fixtures/shared.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof ClaudeSdk>();
  return { ...sdk, query: vi.fn(sdk.query), resolveSettings: vi.fn() };
});

beforeEach(() => {
  vi.mocked(ClaudeSdk.resolveSettings).mockReset().mockResolvedValue({
    effective: {},
    provenance: {},
    sources: [],
  });
});

describe("ClaudeAdapterV2 background wake turns", () => {
  // regression: #29750 Claude sets a goal only from a prompt that opens with /goal
  it("keeps a /goal that mentions a skill as one native goal command", () => {
    const message = makeClaudeUserMessage({
      text: "/goal fix all the gaps.\ndecompile target.ipa into ./target/\n$review",
      skills: new Map([["review", { path: "/home/me/.claude/skills/review/SKILL.md" }]]),
    });
    const content = message.message.content;
    assert.isString(content);
    assert.match(
      content as string,
      /^\/goal fix all the gaps\.\ndecompile target\.ipa into \.\/target\/\n/,
    );
  });

  it.effect("preserves typed Claude plans and todos through generic tool completion", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      const assistantTools = (
        uuid: string,
        tools: ReadonlyArray<Record<string, unknown>>,
        parentToolUseId: string | null = null,
      ) =>
        claudeSdkFrame({
          type: "assistant",
          message: {
            model: "claude-sonnet-4-6",
            id: `msg_${uuid}`,
            type: "message",
            role: "assistant",
            content: tools.map((tool) => ({ type: "tool_use", ...tool })),
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
          parent_tool_use_id: parentToolUseId,
          uuid,
          session_id: WAKE_NATIVE_SESSION,
        });
      const toolResults = (uuid: string, toolUseIds: ReadonlyArray<string>) =>
        claudeSdkFrame({
          type: "user",
          message: {
            role: "user",
            content: toolUseIds.map((toolUseId) => ({
              type: "tool_result",
              tool_use_id: toolUseId,
              content: "ok",
            })),
          },
          parent_tool_use_id: null,
          uuid,
          session_id: WAKE_NATIVE_SESSION,
        });

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-plan-lifecycle-1"),
          text: "Plan the work.",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        assistantTools("00000000-0000-4000-8000-000000000501", [
          {
            id: "tool-todo-1",
            name: "TodoWrite",
            input: { todos: [{ content: "Inspect", status: "in_progress" }] },
          },
        ]),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        assistantTools("00000000-0000-4000-8000-000000000501", [
          {
            id: "tool-todo-1",
            name: "TodoWrite",
            input: { todos: [{ content: "Inspect", status: "in_progress" }] },
          },
        ]),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        toolResults("00000000-0000-4000-8000-000000000502", ["tool-todo-1"]),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({ ...wakeTurnInit, permissionMode: "bypassPermissions" }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: null,
          permissionMode: "plan",
          uuid: "00000000-0000-4000-8000-000000000508",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...wakeTurnInit,
          uuid: "00000000-0000-4000-8000-000000000509",
          permissionMode: "plan",
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000503",
          result: "Todo recorded.",
        }),
      );
      yield* Queue.take(harness.terminalReceipts);

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-plan-lifecycle-2"),
          providerTurnOrdinal: 2,
          text: "Finish the plan.",
          attachments: [],
        }),
      );
      const canUseTool = harness.getOpenedOptions()?.canUseTool;
      assert.isFunction(canUseTool);
      const planMarkdown = "# Ready to implement\n\n1. Ship it.";
      yield* Effect.promise(() =>
        canUseTool!(
          "ExitPlanMode",
          { plan: planMarkdown },
          {
            signal: new AbortController().signal,
            toolUseID: "tool-exit-plan-1",
            requestId: "request-exit-plan-1",
          },
        ),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        assistantTools("00000000-0000-4000-8000-000000000504", [
          {
            id: "tool-todo-2",
            name: "TodoWrite",
            input: { todos: [{ content: "Inspect", status: "completed" }] },
          },
          { id: "tool-exit-plan-1", name: "ExitPlanMode", input: { plan: planMarkdown } },
        ]),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        assistantTools(
          "00000000-0000-4000-8000-000000000507",
          [
            {
              id: "tool-subagent-todo",
              name: "TodoWrite",
              input: { todos: [{ content: "Child-only work", status: "in_progress" }] },
            },
          ],
          "tool-parent-agent",
        ),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        toolResults("00000000-0000-4000-8000-000000000505", ["tool-todo-2", "tool-exit-plan-1"]),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        assistantTools("00000000-0000-4000-8000-000000000509", [
          {
            id: "tool-todo-3",
            name: "TodoWrite",
            input: { todos: [{ content: "Implement", status: "pending" }] },
          },
        ]),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        toolResults("00000000-0000-4000-8000-000000000510", ["tool-todo-3"]),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000506",
          result: "Plan captured.",
        }),
      );
      yield* Queue.take(harness.terminalReceipts);

      const items = new Map(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" ? [[String(event.turnItem.id), event.turnItem]] : [],
        ),
      );
      const plans = new Map(
        harness.events.flatMap((event) =>
          event.type === "plan.updated" ? [[String(event.plan.id), event.plan]] : [],
        ),
      );
      const todoItems = [...items.values()].filter((item) => item.type === "todo_list");
      const proposedItems = [...items.values()].filter((item) => item.type === "proposed_plan");
      assert.lengthOf(todoItems, 3);
      assert.equal(todoItems[1]?.status, "completed");
      assert.deepEqual(todoItems[1]?.steps, [
        { id: "todo-0", text: "Inspect", status: "completed" },
      ]);
      assert.deepEqual(todoItems[2]?.steps, [
        { id: "todo-0", text: "Implement", status: "pending" },
      ]);
      assert.equal(todoItems[1]?.runId, todoItems[2]?.runId);
      assert.lengthOf(proposedItems, 1);
      assert.equal(
        proposedItems[0]?.type === "proposed_plan" && proposedItems[0].markdown,
        planMarkdown,
      );
      assert.isTrue(
        [...items.values()].some(
          (item) => item.type === "dynamic_tool" && item.nativeItemRef?.nativeId === "tool-todo-2",
        ),
      );
      assert.isTrue(
        [...items.values()].some(
          (item) =>
            item.type === "dynamic_tool" && item.nativeItemRef?.nativeId === "tool-exit-plan-1",
        ),
      );
      const proposedPlan = [...plans.values()].find((plan) => plan.kind === "proposed_plan");
      assert.equal(proposedPlan?.status, "active");
      assert.deepEqual(harness.permissionModeChanges, ["bypassPermissions"]);
      assert.deepEqual(
        [...plans.values()].filter((plan) => plan.kind === "todo_list").map((plan) => plan.status),
        ["superseded", "superseded", "active"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  type TaskToolCall =
    | { name: "TaskCreate"; input: TaskCreateInput; output: TaskCreateOutput }
    | { name: "TaskUpdate"; input: TaskUpdateInput; output: TaskUpdateOutput }
    | { name: "TaskList"; input: Record<string, never>; output: TaskListOutput };

  function taskToolFrames(
    tool: TaskToolCall,
    nextUuid: () => string,
    options?: {
      parentToolUseId?: string;
      isError?: boolean;
      extraToolResult?: boolean;
      nonExecutionKind?: string;
    },
  ): ReadonlyArray<SDKMessage> {
    const uuid = nextUuid();
    const toolUseId = `tool-${uuid}`;
    const parentToolUseId = options?.parentToolUseId ?? null;
    return [
      claudeSdkFrame({
        type: "assistant",
        message: {
          id: `msg_${uuid}`,
          model: "claude-sonnet-4-6",
          type: "message",
          role: "assistant",
          content: [{ type: "tool_use", id: toolUseId, name: tool.name, input: tool.input }],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
        parent_tool_use_id: parentToolUseId,
        uuid,
        session_id: WAKE_NATIVE_SESSION,
      }),
      claudeSdkFrame({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolUseId,
              content:
                parentToolUseId !== null && tool.name === "TaskCreate"
                  ? `Task #${tool.output.task.id} created successfully: ${tool.output.task.subject}`
                  : parentToolUseId !== null && tool.name === "TaskUpdate"
                    ? tool.output.success
                      ? `Updated task #${tool.output.taskId} ${tool.output.updatedFields.join(", ")}`
                      : tool.output.error
                    : "Task tool finished.",
              ...(options?.isError === undefined ? {} : { is_error: options.isError }),
            },
            ...(options?.extraToolResult
              ? [{ type: "tool_result", tool_use_id: "unrelated-tool", content: "ok" }]
              : []),
          ],
        },
        // Like real Claude, subagent results carry only the text, no `tool_use_result`.
        ...(parentToolUseId === null ? { tool_use_result: tool.output } : {}),
        ...(options?.nonExecutionKind === undefined
          ? {}
          : {
              tool_result_meta: [{ id: toolUseId, non_execution_kind: options.nonExecutionKind }],
            }),
        parent_tool_use_id: parentToolUseId,
        uuid: nextUuid(),
        session_id: WAKE_NATIVE_SESSION,
      }),
    ];
  }

  const makeTaskToolHarnessWithOptions = (environment: NodeJS.ProcessEnv = {}) =>
    Effect.gen(function* () {
      const configDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-claude-tasks-",
      });
      const path = yield* Path.Path;
      const harness = yield* makeWakeHarnessWithOptions({
        environment: {
          CLAUDE_CONFIG_DIR: path.relative(CLAUDE_TEST_RUNTIME_POLICY.cwd ?? ".", configDir),
          ...environment,
        },
      });
      let sequence = 600;
      let turn = 0;
      const nextUuid = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
      const startTurn = Effect.fnUntraced(function* () {
        turn++;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-claude-task-tools-${turn}`),
            providerTurnOrdinal: turn,
            text: "Update the task list.",
            attachments: [],
          }),
        );
      });
      const call = Effect.fnUntraced(function* (
        tool: TaskToolCall,
        options?: Parameters<typeof taskToolFrames>[2],
      ) {
        for (const frame of taskToolFrames(tool, nextUuid, options)) {
          yield* harness.offerAndWait(frame);
        }
      });
      const finishTurn = Effect.fnUntraced(function* () {
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: nextUuid(), result: "Task list updated." }),
        );
        return yield* Queue.take(harness.terminalReceipts);
      });
      const plans = () =>
        harness.events.flatMap((event) =>
          event.type === "plan.updated" && event.plan.kind === "todo_list" ? [event.plan] : [],
        );
      // Registers a running subagent so frames carrying its tool_use_id as
      // parent_tool_use_id are processed instead of held for an unknown owner.
      const launchSubagent = (toolUseId: string) =>
        harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: `task-${toolUseId}`,
            tool_use_id: toolUseId,
            description: "Work on tasks",
            task_type: "local_agent",
            uuid: nextUuid(),
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      return { configDir, startTurn, call, launchSubagent, finishTurn, plans };
    });

  const makeTaskToolHarness = makeTaskToolHarnessWithOptions();

  const createTask = (id: string, subject: string): TaskToolCall => ({
    name: "TaskCreate",
    input: { subject: `Requested ${subject}`, description: `Work on ${subject}.` },
    output: { task: { id, subject } },
  });

  const updateTask = (input: TaskUpdateInput, success = true): TaskToolCall => ({
    name: "TaskUpdate",
    input,
    output: { success, taskId: input.taskId, updatedFields: ["status"] },
  });

  it.effect("persists a todo_list from inline Claude task-tool frames", () =>
    Effect.gen(function* () {
      let sequence = 700;
      const nextUuid = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
      const prompt = "Track a synthetic task.";
      const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript({
        provider: "claudeAgent",
        protocol: "claude-agent-sdk.query",
        version: "1",
        scenario: "claude_task_tools_inline",
        metadata: { nativeSessionId: WAKE_NATIVE_SESSION },
        entries: [
          {
            type: "expect_outbound",
            frame: {
              type: "query.open",
              options: {
                model: "claude-sonnet-4-6",
                tools: { type: "preset", preset: "claude_code" },
                permissionMode: "bypassPermissions",
                allowDangerouslySkipPermissions: true,
                settings: { showThinkingSummaries: true },
                sessionId: WAKE_NATIVE_SESSION,
              },
            },
          },
          {
            type: "expect_outbound",
            frame: {
              type: "prompt.offer",
              message: {
                type: "user",
                message: { role: "user", content: prompt },
                parent_tool_use_id: null,
              },
            },
          },
          ...[
            ...taskToolFrames(createTask("1", "Inspect"), nextUuid),
            ...taskToolFrames(updateTask({ taskId: "1", status: "in_progress" }), nextUuid),
            makeResultFrame({ uuid: nextUuid(), result: "Task recorded." }),
          ].map((frame) => ({ type: "emit_inbound" as const, frame })),
        ],
      } satisfies ProviderReplayTranscript);
      const materialized = yield* materializeFixtureInput({
        scenario: transcript.scenario,
        fixtureInput: { steps: [{ type: "message", text: prompt }] },
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: CLAUDE_MODEL_SELECTION,
      }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
      const scenario = { name: transcript.scenario, transcript, ...materialized };
      yield* Effect.gen(function* () {
        const result = yield* runOrchestratorV2Scenario(scenario);
        assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
        const projection = projectionFor(result, transcript.scenario);
        assertSemanticProjectionIntegrity(projection);
        const plans = projection.plans.filter((plan) => plan.kind === "todo_list");
        assert.lengthOf(plans, 1);
        assert.deepEqual(
          plans[0]?.steps.map(({ id, text, status }) => ({ id, text, status })),
          [{ id: "task-1", text: "Inspect", status: "running" }],
        );
        assert.lengthOf(
          projection.turnItems.filter((item) => item.type === "todo_list"),
          1,
        );
      }).pipe(
        Effect.provide(layerProviderReplay(scenario, ClaudeOrchestratorReplayHarness)),
        provideDeterministicTestRuntime,
        Effect.scoped,
      );
    }),
  );

  it.effect(
    "projects TaskCreate and TaskUpdate into one plan per turn and supersedes it later",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeTaskToolHarness;
        yield* harness.startTurn();
        yield* harness.call(createTask("1", "Inspect"));
        yield* harness.call(createTask("2", "Implement"));
        yield* harness.call(updateTask({ taskId: "1", status: "in_progress" }));
        yield* harness.finishTurn();

        const firstTurnPlans = harness.plans();
        assert.lengthOf(firstTurnPlans, 3);
        assert.equal(new Set(firstTurnPlans.map((plan) => plan.id)).size, 1);
        assert.deepEqual(firstTurnPlans.at(-1)?.steps, [
          { id: "task-1", text: "Inspect", status: "running" },
          { id: "task-2", text: "Implement", status: "pending" },
        ]);
        const firstPlan = firstTurnPlans.at(-1)!;

        yield* harness.startTurn();
        yield* harness.call(updateTask({ taskId: "1", status: "completed", subject: "Inspected" }));
        yield* harness.finishTurn();

        const laterPlans = harness.plans().slice(firstTurnPlans.length);
        assert.lengthOf(laterPlans, 2);
        assert.equal(laterPlans[0]?.id, firstPlan.id);
        assert.equal(laterPlans[0]?.status, "superseded");
        const newPlan = laterPlans[1]!;
        assert.notEqual(newPlan.id, firstPlan.id);
        assert.notEqual(newPlan.runId, firstPlan.runId);
        assert.deepEqual(newPlan.steps, [
          { id: "task-1", text: "Inspected", status: "completed" },
          { id: "task-2", text: "Implement", status: "pending" },
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("removes deleted tasks without resurrecting them on later updates or turns", () =>
    Effect.gen(function* () {
      const harness = yield* makeTaskToolHarness;
      yield* harness.startTurn();
      yield* harness.call(createTask("1", "Discard"));
      yield* harness.call(createTask("2", "Keep"));
      yield* harness.call(updateTask({ taskId: "1", status: "deleted" }));
      yield* harness.call(updateTask({ taskId: "1", status: "pending" }));
      yield* harness.finishTurn();
      assert.lengthOf(harness.plans(), 3);
      assert.deepEqual(harness.plans().at(-1)?.steps, [
        { id: "task-2", text: "Keep", status: "pending" },
      ]);

      yield* harness.startTurn();
      yield* harness.call(updateTask({ taskId: "2", status: "in_progress" }));
      yield* harness.finishTurn();
      assert.deepEqual(harness.plans().at(-1)?.steps, [
        { id: "task-2", text: "Keep", status: "running" },
      ]);
      for (const plan of harness.plans().slice(2)) {
        assert.isFalse(plan.steps.some((step) => step.id === "task-1"));
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    {
      tool: updateTask({ taskId: "2", status: "completed" }),
      listId: undefined,
      directory: WAKE_NATIVE_SESSION,
      status: "completed",
    },
    {
      tool: createTask("2", "Implement"),
      listId: " list/ID ",
      directory: "list-ID",
      status: "pending",
    },
  ] as const)(
    "recovers persisted tasks on the first $tool.name after restart",
    ({ tool, listId, directory, status }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const harness = yield* makeTaskToolHarnessWithOptions({ CLAUDE_CODE_TASK_LIST_ID: listId });
        const tasksDir = `${harness.configDir}/tasks/${directory}`;
        yield* fs.makeDirectory(tasksDir, { recursive: true });
        // The native tool has already written its result before emitting the SDK frame.
        for (const task of [
          { id: "1", subject: "Inspect", status: "completed" },
          { id: "2", subject: "Implement", status },
          { id: "3", subject: "Internal", status: "pending", metadata: { _internal: true } },
        ]) {
          yield* fs.writeFileString(
            `${tasksDir}/${task.id}.json`,
            JSON.stringify({ description: "", blocks: [], blockedBy: [], ...task }),
          );
        }
        yield* fs.writeFileString(`${tasksDir}/4.json`, "{");
        yield* fs.makeDirectory(`${tasksDir}/5.json`);

        yield* harness.startTurn();
        yield* harness.call(tool);
        assert.equal((yield* harness.finishTurn()).status, "completed");
        assert.deepEqual(
          harness.plans().map((plan) => plan.steps),
          [
            [
              { id: "task-1", text: "Inspect", status: "completed" },
              { id: "task-2", text: "Implement", status },
            ],
          ],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect(
    "publishes an empty task list when the first TaskUpdate after restart deletes the last task",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const harness = yield* makeTaskToolHarness;
        const tasksDir = `${harness.configDir}/tasks/${WAKE_NATIVE_SESSION}`;
        // Claude has removed the task file before emitting the SDK frame.
        yield* fs.makeDirectory(tasksDir, { recursive: true });
        yield* fs.writeFileString(`${tasksDir}/.highwatermark`, "1");

        yield* harness.startTurn();
        yield* harness.call(updateTask({ taskId: "1", status: "deleted" }));
        assert.equal((yield* harness.finishTurn()).status, "completed");
        assert.deepEqual(
          harness.plans().map((plan) => plan.steps),
          [[]],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("replaces task state with TaskList, including an empty list", () =>
    Effect.gen(function* () {
      const harness = yield* makeTaskToolHarness;
      yield* harness.startTurn();
      yield* harness.call(createTask("1", "Stale"));
      yield* harness.call({
        name: "TaskList",
        input: {},
        output: {
          tasks: [
            { id: "2", subject: "Queued", status: "pending", blockedBy: [] },
            { id: "3", subject: "Working", status: "in_progress", blockedBy: [] },
            { id: "4", subject: "Done", status: "completed", blockedBy: [] },
          ],
        },
      });
      yield* harness.call(updateTask({ taskId: "1", status: "in_progress" }));
      yield* harness.call(updateTask({ taskId: "2", status: "in_progress" }));
      yield* harness.call({ name: "TaskList", input: {}, output: { tasks: [] } });
      yield* harness.call(updateTask({ taskId: "2", status: "pending" }));
      yield* harness.finishTurn();
      const plans = harness.plans();
      assert.lengthOf(plans, 4);
      assert.deepEqual(plans[1]?.steps, [
        { id: "task-2", text: "Queued", status: "pending" },
        { id: "task-3", text: "Working", status: "running" },
        { id: "task-4", text: "Done", status: "completed" },
      ]);
      assert.deepEqual(plans[2]?.steps, [
        { id: "task-2", text: "Queued", status: "running" },
        { id: "task-3", text: "Working", status: "running" },
        { id: "task-4", text: "Done", status: "completed" },
      ]);
      assert.deepEqual(plans[3]?.steps, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("applies subagent task tools to the parent turn's shared task list", () =>
    Effect.gen(function* () {
      const harness = yield* makeTaskToolHarness;
      yield* harness.startTurn();
      yield* harness.call(createTask("1", "Main task"));
      yield* harness.launchSubagent("tool-parent-agent");
      const child = { parentToolUseId: "tool-parent-agent" };
      yield* harness.call(updateTask({ taskId: "1", status: "completed" }), child);
      yield* harness.call(createTask("2", "Child task"), child);
      yield* harness.call(
        {
          name: "TaskUpdate",
          input: { taskId: "2", status: "completed" },
          output: {
            success: false,
            taskId: "2",
            updatedFields: [],
            error: "Tests must pass before completing.",
          },
        },
        child,
      );
      yield* harness.call(updateTask({ taskId: "2", status: "in_progress" }), {
        ...child,
        isError: true,
      });
      // A cancelled call never ran, even without `is_error`.
      yield* harness.call(updateTask({ taskId: "2", status: "completed" }), {
        ...child,
        nonExecutionKind: "cancelled",
      });
      yield* harness.finishTurn();
      const plans = harness.plans();
      assert.lengthOf(plans, 3);
      assert.equal(new Set(plans.map((plan) => plan.id)).size, 1);
      assert.deepEqual(plans.at(-1)?.steps, [
        { id: "task-1", text: "Main task", status: "completed" },
        { id: "task-2", text: "Child task", status: "pending" },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("recovers persisted tasks when a subagent's TaskList comes first", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const harness = yield* makeTaskToolHarness;
      const tasksDir = `${harness.configDir}/tasks/${WAKE_NATIVE_SESSION}`;
      yield* fs.makeDirectory(tasksDir, { recursive: true });
      yield* fs.writeFileString(
        `${tasksDir}/1.json`,
        JSON.stringify({ id: "1", subject: "Inspect", status: "pending", blockedBy: [] }),
      );

      yield* harness.startTurn();
      yield* harness.launchSubagent("tool-parent-agent");
      yield* harness.call(
        { name: "TaskList", input: {}, output: { tasks: [] } },
        { parentToolUseId: "tool-parent-agent" },
      );
      yield* harness.call(updateTask({ taskId: "1", status: "completed" }));
      yield* harness.finishTurn();
      assert.deepEqual(harness.plans().at(-1)?.steps, [
        { id: "task-1", text: "Inspect", status: "completed" },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  // regression: #14964 structured task output attaches to exactly one tool result
  it.effect("does not associate structured task output with multiple tool results", () =>
    Effect.gen(function* () {
      const harness = yield* makeTaskToolHarness;
      yield* harness.startTurn();
      yield* harness.call(createTask("1", "Ambiguous"), { extraToolResult: true });
      yield* harness.finishTurn();
      assert.deepEqual(harness.plans(), []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const WORKFLOW_TASK_ID = "task-workflow-run";

  const WORKFLOW_TOOL_USE_ID = "toolu-workflow-run";

  const makeWorkflowHarnessWithOptions = (
    options?: Parameters<typeof makeWakeHarnessWithOptions>[0],
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-wf-" });
      const transcriptDir = NodePath.join(configDir, "projects", "workflow");
      yield* fileSystem.makeDirectory(transcriptDir, { recursive: true });
      yield* fileSystem.writeFileString(
        NodePath.join(transcriptDir, "agent-a1.jsonl"),
        `{"type":"assistant","effort":"xhigh","uuid":"wf-line-1-${options?.nativeSessionId ?? "default"}","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_a1","usage":{"speed":"standard"},"content":[{"type":"text","text":"A1 from the transcript"}]}}\n`,
      );
      const harness = yield* makeWakeHarnessWithOptions({
        ...options,
        environment: { ...options?.environment, CLAUDE_CONFIG_DIR: configDir },
      });
      return { ...harness, transcriptDir };
    });

  const makeWorkflowHarness = makeWorkflowHarnessWithOptions();

  const workflowToolUse = claudeSdkFrame({
    type: "assistant",
    message: {
      model: "claude-sonnet-4-6",
      content: [
        {
          type: "tool_use",
          id: WORKFLOW_TOOL_USE_ID,
          name: "Workflow",
          input: { script: "alpha.js" },
        },
      ],
    },
    parent_tool_use_id: null,
    uuid: "00000000-0000-4000-8000-000000001001",
    session_id: WAKE_NATIVE_SESSION,
  });

  const workflowTaskStarted = claudeSdkFrame({
    type: "system",
    subtype: "task_started",
    task_id: WORKFLOW_TASK_ID,
    tool_use_id: WORKFLOW_TOOL_USE_ID,
    description: "Run the alpha workflow",
    task_type: "local_workflow",
    workflow_name: "probe-wf",
    uuid: "00000000-0000-4000-8000-000000001002",
    session_id: WAKE_NATIVE_SESSION,
  });

  const workflowLaunchAck = (transcriptDir: string) =>
    claudeSdkFrame({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: WORKFLOW_TOOL_USE_ID,
            content: [{ type: "text", text: "Workflow launched." }],
          },
        ],
      },
      parent_tool_use_id: null,
      uuid: "00000000-0000-4000-8000-000000001003",
      session_id: WAKE_NATIVE_SESSION,
      tool_use_result: {
        taskType: "local_workflow",
        runId: "wf_probe",
        transcriptDir,
      },
    });

  const workflowSnapshot = (input: {
    readonly uuid: string;
    readonly state: "queued" | "start" | "done" | "error";
    readonly secondState?: "queued" | "start" | "done" | "error";
    readonly startedAt?: number;
    readonly lastProgressAt?: number;
    readonly durationMs?: number;
    readonly label?: string;
    readonly prompt?: string;
    readonly model?: string;
    readonly attempt?: number;
    readonly omitResult?: boolean;
  }) =>
    claudeSdkFrame({
      type: "system",
      subtype: "task_progress",
      task_id: WORKFLOW_TASK_ID,
      tool_use_id: WORKFLOW_TOOL_USE_ID,
      description: "Alpha: alpha:one",
      workflow_progress: [
        { type: "workflow_phase", index: 1, title: "Alpha" },
        {
          type: "workflow_agent",
          index: 1,
          label: input.label ?? "alpha:one",
          agentId: "a1",
          state: input.state,
          phaseIndex: 1,
          phaseTitle: "Alpha",
          model: input.model ?? "claude-opus-5[1m]",
          promptPreview: input.prompt ?? "Reply with exactly: A1",
          // Claude reports a scheduled member as `start` and only sets startedAt once it runs.
          ...(input.startedAt === undefined && input.state !== "start"
            ? {}
            : { startedAt: input.startedAt ?? 0 }),
          ...(input.lastProgressAt === undefined ? {} : { lastProgressAt: input.lastProgressAt }),
          ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
          ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
          ...(input.state === "done" && input.omitResult !== true
            ? { resultPreview: "A1 excerpt" }
            : {}),
        },
        {
          type: "workflow_agent",
          index: 2,
          label: "alpha:two",
          agentId: "a2",
          state: input.secondState ?? input.state,
          phaseIndex: 1,
          phaseTitle: "Alpha",
          promptPreview: "Reply with exactly: A2",
          ...((input.secondState ?? input.state) === "start" ? { startedAt: 0 } : {}),
          ...(input.state === "done" ? { resultPreview: "A2 excerpt" } : {}),
        },
      ],
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });

  const workflowNotification = (input: {
    readonly uuid: string;
    readonly status: "completed" | "failed" | "stopped";
  }) =>
    claudeSdkFrame({
      type: "system",
      subtype: "task_notification",
      task_id: WORKFLOW_TASK_ID,
      tool_use_id: WORKFLOW_TOOL_USE_ID,
      status: input.status,
      summary: "Workflow finished.",
      output_file: "/tmp/workflow.output",
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });

  const workflowCoordinatorEvents = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
  ) =>
    events.filter(
      (
        event,
      ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "subagent.updated" }> =>
        event.type === "subagent.updated" &&
        event.subagent.nativeTaskRef?.nativeId === WORKFLOW_TASK_ID,
    );

  const workflowMemberEvents = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
    index: number,
  ) =>
    events.filter(
      (
        event,
      ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "subagent.updated" }> =>
        event.type === "subagent.updated" &&
        event.subagent.nativeTaskRef?.nativeId?.endsWith(`:agent:${index}`) === true,
    );

  const threadMessages = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
    threadId: ThreadId | null | undefined,
  ) =>
    events.filter(
      (
        event,
      ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "message.updated" }> =>
        event.type === "message.updated" && event.message.threadId === threadId,
    );

  const launchWorkflow = Effect.fnUntraced(function* (input: {
    readonly harness: Effect.Success<typeof makeWorkflowHarness>;
    readonly snapshotUuid: string;
    readonly state?: "queued" | "start";
  }) {
    yield* input.harness.offerAndWait(workflowToolUse);
    yield* input.harness.offerAndWait(workflowTaskStarted);
    yield* input.harness.offerAndWait(workflowLaunchAck(input.harness.transcriptDir));
    yield* input.harness.offerAndWait(
      workflowSnapshot({ uuid: input.snapshotUuid, state: input.state ?? "start" }),
    );
    yield* input.harness.until(() => workflowMemberEvents(input.harness.events, 2).length === 1);
  });

  it.effect.each(["Agent", "Workflow"] as const)(
    "keeps a workflow running after its %s launch reply without an async flag",
    (toolName) =>
      Effect.gen(function* () {
        const harness = yield* makeWorkflowHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-workflow-launch-${toolName}`),
            text: "Run the workflow.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...workflowToolUse,
            message: {
              model: "claude-sonnet-4-6",
              content: [{ type: "tool_use", id: WORKFLOW_TOOL_USE_ID, name: toolName, input: {} }],
            },
          }),
        );
        yield* harness.offerAndWait(workflowTaskStarted);
        yield* harness.offerAndWait(workflowLaunchAck(harness.transcriptDir));
        yield* harness.offerAndWait(
          workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000001200", state: "start" }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000001201", result: "Launched." }),
        );
        yield* Queue.take(harness.terminalReceipts);
        assert.equal(workflowCoordinatorEvents(harness.events).at(-1)?.subagent.status, "running");
        assert.equal(workflowMemberEvents(harness.events, 1).at(-1)?.subagent.status, "running");
        assert.isTrue(yield* harness.hasPendingBackgroundWork);
        const toolItems = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === WORKFLOW_TOOL_USE_ID
            ? [event.turnItem.status]
            : [],
        );
        assert.deepEqual(toolItems, toolName === "Workflow" ? ["running", "completed"] : []);
        yield* harness.offerAndWait(
          workflowNotification({
            uuid: "00000000-0000-4000-8000-000000001202",
            status: "completed",
          }),
        );
        yield* Queue.take(harness.continuationReceipts);
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-workflow-complete-${toolName}`),
            text: "Workflow finished.",
            attachments: [],
            providerTurnOrdinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000001205", result: "Finished." }),
        );
        yield* Queue.take(harness.terminalReceipts);
        assert.equal(
          workflowCoordinatorEvents(harness.events).at(-1)?.subagent.status,
          "completed",
        );
        assert.equal(workflowMemberEvents(harness.events, 1).at(-1)?.subagent.status, "completed");
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("marks a workflow coordinator's script prompt and leaves a subagent brief plain", () =>
    Effect.gen(function* () {
      const harness = yield* makeWorkflowHarness;
      const script =
        'export const meta = { name: "probe-wf", description: "Run the alpha workflow" };';
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-workflow-script-prompt"),
          text: "Run the workflow and an auditor.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(workflowToolUse);
      yield* harness.offerAndWait(claudeSdkFrame({ ...workflowTaskStarted, prompt: script }));
      yield* harness.offerAndWait(workflowLaunchAck(harness.transcriptDir));
      yield* harness.offerAndWait(
        workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000001289", state: "start" }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "task_started",
          task_id: "task-plain-auditor",
          description: "Audit recent commits",
          task_type: "local_agent",
          prompt: "Audit the last five commits.",
          uuid: "00000000-0000-4000-8000-000000001290",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const subagentPrompt = (nativeTaskId: string) => {
        const subagent = harness.events.flatMap((event) =>
          event.type === "subagent.updated" &&
          event.subagent.nativeTaskRef?.nativeId === nativeTaskId
            ? [event.subagent]
            : [],
        )[0];
        const message = threadMessages(harness.events, subagent?.childThreadId).find(
          (event) => event.message.role === "user",
        )?.message;
        const turnItem = harness.events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "user_message" &&
            event.turnItem.messageId === message?.id,
        );
        return {
          text: message?.text,
          messageMark: message?.workflowScript,
          itemMark:
            turnItem?.type === "turn_item.updated" && turnItem.turnItem.type === "user_message"
              ? turnItem.turnItem.workflowScript
              : undefined,
        };
      };
      // The user message item lands after the subagent node, so wait on the item itself.
      yield* harness.until(
        () =>
          workflowCoordinatorEvents(harness.events).length > 0 &&
          subagentPrompt(WORKFLOW_TASK_ID).itemMark !== undefined &&
          subagentPrompt("task-plain-auditor").itemMark !== undefined,
      );
      assert.deepEqual(subagentPrompt(WORKFLOW_TASK_ID), {
        text: script,
        messageMark: true,
        itemMark: true,
      });
      assert.deepEqual(subagentPrompt("task-plain-auditor"), {
        text: "Audit the last five commits.",
        messageMark: false,
        itemMark: false,
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("stops only a live workflow task and waits for its stopped notification", () =>
    Effect.gen(function* () {
      const stoppedTasks: Array<string> = [];
      let interrupted = false;
      let closed = false;
      const harness = yield* makeWorkflowHarnessWithOptions({
        stopTask: (taskId) =>
          Effect.sync(() => {
            stoppedTasks.push(taskId);
          }),
        interrupt: Effect.sync(() => {
          interrupted = true;
        }),
        close: () =>
          Effect.sync(() => {
            closed = true;
          }),
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-workflow-stop"),
          text: "Run the workflow.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(workflowToolUse);
      yield* harness.offerAndWait(workflowTaskStarted);
      yield* harness.offerAndWait(workflowLaunchAck(harness.transcriptDir));
      yield* harness.offerAndWait(
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001100",
          state: "start",
        }),
      );
      let member = yield* Queue.take(harness.subagentReceipts);
      while (!member.subagent.nativeTaskRef?.nativeId?.endsWith(":agent:2")) {
        member = yield* Queue.take(harness.subagentReceipts);
      }
      const stopTask = harness.runtime.stopTask!;
      for (const taskId of ["missing-task", `${WORKFLOW_TASK_ID}:agent:1`]) {
        const exit = yield* stopTask({ providerThread: harness.providerThread, taskId }).pipe(
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(exit));
      }
      const wrongThread = {
        ...harness.providerThread,
        nativeThreadRef: {
          driver: harness.providerThread.driver,
          nativeId: "wrong-session",
          strength: "strong" as const,
        },
      };
      assert.isTrue(
        Exit.isFailure(
          yield* stopTask({
            providerThread: wrongThread,
            taskId: WORKFLOW_TASK_ID,
          }).pipe(Effect.exit),
        ),
      );
      assert.deepEqual(stoppedTasks, []);
      yield* stopTask({ providerThread: harness.providerThread, taskId: WORKFLOW_TASK_ID });
      assert.deepEqual(stoppedTasks, [WORKFLOW_TASK_ID]);
      assert.isFalse(interrupted);
      assert.isFalse(closed);
      assert.equal(workflowCoordinatorEvents(harness.events).at(-1)?.subagent.status, "running");
      yield* harness.offerAndWait(
        workflowNotification({
          uuid: "00000000-0000-4000-8000-000000001101",
          status: "stopped",
        }),
      );
      member = yield* Queue.take(harness.subagentReceipts);
      while (!member.subagent.nativeTaskRef?.nativeId?.endsWith(":agent:2")) {
        member = yield* Queue.take(harness.subagentReceipts);
      }
      assert.equal(workflowCoordinatorEvents(harness.events).at(-1)?.subagent.status, "cancelled");
      for (const index of [1, 2]) {
        assert.equal(
          workflowMemberEvents(harness.events, index).at(-1)?.subagent.status,
          "cancelled",
        );
      }
      assert.isTrue(
        Exit.isFailure(
          yield* stopTask({
            providerThread: harness.providerThread,
            taskId: WORKFLOW_TASK_ID,
          }).pipe(Effect.exit),
        ),
      );
      assert.deepEqual(stoppedTasks, [WORKFLOW_TASK_ID]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("projects each workflow member as its own subagent thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeWorkflowHarness;
      const now = yield* DateTime.now;
      const coordinatorTurnItems = () =>
        harness.events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.nativeItemRef?.nativeId === WORKFLOW_TASK_ID,
        );

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-workflow-members"),
          text: "Run the alpha workflow.",
          attachments: [],
        }),
      );
      yield* launchWorkflow({
        harness,
        snapshotUuid: "00000000-0000-4000-8000-000000001004",
        state: "queued",
      });

      const coordinator = workflowCoordinatorEvents(harness.events).at(-1)?.subagent;
      const first = workflowMemberEvents(harness.events, 1).at(-1)?.subagent;
      const second = workflowMemberEvents(harness.events, 2).at(-1)?.subagent;
      assert.equal(first?.status, "pending");
      assert.isNull(first?.startedAt);
      assert.equal(second?.status, "pending");
      assert.isNull(second?.startedAt);
      const coordinatorThread = harness.events.find(
        (event) =>
          event.type === "app_thread.created" && event.appThread.id === coordinator?.childThreadId,
      );
      assert.equal(
        coordinatorThread?.type === "app_thread.created" ? coordinatorThread.appThread.title : null,
        "Workflow · probe-wf",
      );
      assert.equal(first?.title, "alpha:one");
      assert.equal(first?.prompt, "Reply with exactly: A1");
      assert.equal(first?.model, "claude-opus-5[1m]");
      assert.equal(first?.threadId, coordinator?.childThreadId);
      assert.equal(second?.threadId, coordinator?.childThreadId);
      assert.notEqual(first?.childThreadId, second?.childThreadId);

      assert.equal(
        harness.events.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "app_thread.created" }
          > => event.type === "app_thread.created" && event.appThread.id === first?.childThreadId,
        )?.appThread.title,
        "alpha:one",
      );
      const memberNodes = harness.events.filter(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "node.updated" }> =>
          event.type === "node.updated" &&
          event.node.nativeItemRef?.nativeId === first?.nativeTaskRef?.nativeId,
      );
      assert.deepEqual(
        memberNodes.map((event) => event.node.kind),
        ["subagent", "root_turn"],
      );
      assert.deepEqual(
        memberNodes.map((event) => [event.node.status, event.node.startedAt]),
        [
          ["pending", null],
          ["pending", null],
        ],
      );
      assert.deepEqual(
        threadMessages(harness.events, first?.childThreadId).map((event) => event.message.text),
        ["Reply with exactly: A1"],
      );
      assert.deepEqual(
        threadMessages(harness.events, second?.childThreadId).map((event) => event.message.text),
        ["Reply with exactly: A2"],
      );

      yield* TestClock.adjust("60 seconds");
      const memberStartedAt = DateTime.add(now, { seconds: 30 });
      yield* harness.offerAndWait(
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001007",
          state: "start",
          secondState: "queued",
          startedAt: DateTime.toEpochMillis(memberStartedAt),
        }),
      );
      let started = yield* Queue.take(harness.subagentReceipts);
      while (started.subagent.id !== first?.id || started.subagent.status !== "running") {
        started = yield* Queue.take(harness.subagentReceipts);
      }
      assert.deepEqual(started.subagent.startedAt, memberStartedAt);
      const startedRoot = harness.events.findLast(
        (event) => event.type === "node.updated" && event.node.threadId === first?.childThreadId,
      );
      assert.equal(
        startedRoot?.type === "node.updated" ? startedRoot.node.status : null,
        "running",
      );
      assert.deepEqual(
        startedRoot?.type === "node.updated" ? startedRoot.node.startedAt : null,
        memberStartedAt,
      );

      const turnItemsBeforeRepeat = coordinatorTurnItems().length;
      yield* Queue.offer(
        harness.sdkMessages,
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001005",
          state: "start",
          secondState: "queued",
          startedAt: DateTime.toEpochMillis(memberStartedAt),
        }),
      );
      yield* harness.until(() => coordinatorTurnItems().length > turnItemsBeforeRepeat);
      assert.lengthOf(workflowMemberEvents(harness.events, 1), 2);
      assert.lengthOf(workflowMemberEvents(harness.events, 2), 1);

      const firstThreadId = first?.childThreadId;
      const firstThreadEvents = () =>
        harness.events.filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "app_thread.created" }
          > => event.type === "app_thread.created" && event.appThread.id === firstThreadId,
        );
      const turnItemsBeforeMetadata = coordinatorTurnItems().length;
      yield* Queue.offer(
        harness.sdkMessages,
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001017",
          state: "start",
          secondState: "queued",
          startedAt: DateTime.toEpochMillis(memberStartedAt),
          label: "alpha:review",
          prompt: "Review the change",
          model: "claude-sonnet-4-6",
        }),
      );
      // The member's node and app thread pick up the metadata after the coordinator item.
      yield* harness.until(
        () =>
          coordinatorTurnItems().length > turnItemsBeforeMetadata &&
          workflowMemberEvents(harness.events, 1).at(-1)?.subagent.title === "alpha:review" &&
          firstThreadEvents().at(-1)?.appThread.title === "alpha:review",
      );
      assert.equal(workflowMemberEvents(harness.events, 1).at(-1)?.subagent.title, "alpha:review");
      assert.equal(
        workflowMemberEvents(harness.events, 1).at(-1)?.subagent.prompt,
        "Review the change",
      );
      assert.equal(
        workflowMemberEvents(harness.events, 1).at(-1)?.subagent.model,
        "claude-sonnet-4-6",
      );
      assert.equal(firstThreadEvents().at(-1)?.appThread.title, "alpha:review");
      assert.equal(firstThreadEvents().at(-1)?.appThread.modelSelection.model, "claude-sonnet-4-6");
      assert.deepEqual(
        firstThreadEvents().at(-1)?.appThread.createdAt,
        firstThreadEvents()[0]?.appThread.createdAt,
      );
      assert.equal(
        threadMessages(harness.events, firstThreadId).at(-1)?.message.text,
        "Review the change",
      );

      yield* TestClock.adjust("10 seconds");
      yield* harness.offerAndWait(
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001018",
          state: "done",
          secondState: "queued",
          omitResult: true,
        }),
      );
      let finished = yield* Queue.take(harness.subagentReceipts);
      while (finished.subagent.id !== first?.id || finished.subagent.status !== "completed") {
        finished = yield* Queue.take(harness.subagentReceipts);
      }
      const completedAt = finished.subagent.completedAt;
      assert.deepEqual(completedAt, DateTime.add(now, { seconds: 70 }));
      yield* TestClock.adjust("60 seconds");
      yield* harness.offerAndWait(
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001019",
          state: "done",
          secondState: "queued",
        }),
      );
      let excerpt = yield* Queue.take(harness.subagentReceipts);
      while (excerpt.subagent.id !== first?.id || excerpt.subagent.result !== "A1 excerpt") {
        excerpt = yield* Queue.take(harness.subagentReceipts);
      }
      assert.deepEqual(excerpt.subagent.completedAt, completedAt);
      const finishedRoot = harness.events.findLast(
        (event) => event.type === "node.updated" && event.node.threadId === firstThreadId,
      );
      assert.deepEqual(
        finishedRoot?.type === "node.updated" ? finishedRoot.node.completedAt : undefined,
        completedAt,
      );

      yield* harness.offerAndWait(
        workflowNotification({ uuid: "00000000-0000-4000-8000-000000001008", status: "stopped" }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000001006",
          result: "Launched the workflow.",
        }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const stopped = workflowMemberEvents(harness.events, 2).at(-1)?.subagent;
      assert.equal(stopped?.status, "cancelled");
      assert.isNull(stopped?.startedAt);
      const stoppedRoot = harness.events.findLast(
        (event) => event.type === "node.updated" && event.node.threadId === second?.childThreadId,
      );
      assert.equal(
        stoppedRoot?.type === "node.updated" ? stoppedRoot.node.status : null,
        "cancelled",
      );
      assert.isNull(stoppedRoot?.type === "node.updated" ? stoppedRoot.node.startedAt : undefined);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("projects workflow member threads after resuming a restarted session", () =>
    Effect.gen(function* () {
      const harness = yield* makeWorkflowHarnessWithOptions({
        subagentLaunchToolUseId: WORKFLOW_TOOL_USE_ID,
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-workflow-resume"),
          text: "Continue the workflow.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...workflowToolUse,
          message: {
            model: "claude-sonnet-4-6",
            content: [
              { type: "tool_use", id: "toolu-resume-workflow", name: "SendMessage", input: {} },
            ],
          },
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...workflowTaskStarted,
          tool_use_id: "toolu-resume-workflow",
          prompt: "Continue the workflow.",
        }),
      );
      yield* harness.offerAndWait(workflowLaunchAck(harness.transcriptDir));
      yield* harness.offerAndWait(
        workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000001040", state: "start" }),
      );
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000001041", result: "Resumed." }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const member = workflowMemberEvents(harness.events, 1).at(-1)?.subagent;
      const coordinator = workflowCoordinatorEvents(harness.events).at(-1)?.subagent;
      assert.isDefined(member);
      assert.equal(member?.status, "running");
      assert.isTrue(
        harness.events.some(
          (event) =>
            event.type === "app_thread.created" && event.appThread.id === member?.childThreadId,
        ),
      );
      assert.deepEqual(
        threadMessages(harness.events, member?.childThreadId).map((event) => event.message.text),
        ["Reply with exactly: A1", "A1 from the transcript"],
      );
      assert.isDefined(coordinator?.childThreadId);
      const recoveredThreads = harness.events.filter(
        (event) =>
          event.type === "app_thread.created" && event.appThread.id === coordinator?.childThreadId,
      );
      assert.lengthOf(recoveredThreads, 1);
      const recovered = recoveredThreads[0];
      assert.equal(recovered?.type, "app_thread.created");
      if (recovered?.type !== "app_thread.created") throw new Error("Expected recovered thread");
      assert.isTrue(recovered.createOnly);
      assert.deepEqual(recovered.appThread.lineage, {
        parentThreadId: harness.threadId,
        relationshipToParent: "subagent",
        rootThreadId: harness.threadId,
      });
      assert.equal(recovered.appThread.createdBy, "agent");
      assert.equal(recovered.appThread.creationSource, "provider");
      assert.isBelow(
        harness.events.indexOf(recovered),
        harness.events.findIndex(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.childThreadId === coordinator?.childThreadId,
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    "root result",
    "resume after root result",
    "completion before buffered start",
  ] as const)("orders %s arriving during workflow transcript replay", (arrival) =>
    Effect.gen(function* () {
      const digestStarted = yield* Deferred.make<void>();
      const releaseDigest = yield* Deferred.make<void>();
      const liveFrameOffered = yield* Deferred.make<void>();
      let pauseDigest = false;
      yield* Effect.gen(function* () {
        const harness = yield* makeWorkflowHarnessWithOptions({ close: Queue.shutdown });
        const taskId = "task-resumed-during-workflow-replay";
        const taskStart = (toolUseId: string, prompt: string, uuid: string) =>
          claudeSdkFrame({
            ...workflowTaskStarted,
            task_id: taskId,
            task_type: "local_agent",
            is_backgrounded: true,
            subagent_type: "general-purpose",
            spawn_depth: 1,
            workflow_name: undefined,
            tool_use_id: toolUseId,
            prompt,
            uuid,
          });
        const taskFinished = (toolUseId: string, summary: string, uuid: string) =>
          claudeSdkFrame({
            ...workflowNotification({ uuid, status: "completed" }),
            task_id: taskId,
            tool_use_id: toolUseId,
            summary,
          });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-workflow-replay-launch"),
            text: "Run the workflow and a background subagent.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(workflowToolUse);
        yield* harness.offerAndWait(workflowTaskStarted);
        yield* harness.offerAndWait(workflowLaunchAck(harness.transcriptDir));
        yield* harness.offerAndWait(
          workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000003001", state: "start" }),
        );
        if (arrival !== "completion before buffered start") {
          yield* harness.offerAndWait(
            taskStart("toolu-initial", "Initial work.", "00000000-0000-4000-8000-000000003002"),
          );
        }
        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000003003",
            result: "Launched both tasks.",
          }),
        );
        yield* Queue.take(harness.terminalReceipts);
        yield* harness.offerAndWait(
          workflowNotification({
            uuid: "00000000-0000-4000-8000-000000003004",
            status: "completed",
          }),
        );
        yield* Queue.take(harness.continuationReceipts);
        if (arrival === "completion before buffered start") {
          yield* harness.offerAndWait(
            taskStart("toolu-initial", "Initial work.", "00000000-0000-4000-8000-000000003005"),
          );
        } else {
          yield* harness.offerAndWait(
            taskFinished(
              "toolu-initial",
              "Initial result.",
              "00000000-0000-4000-8000-000000003005",
            ),
          );
        }
        if (arrival === "root result") {
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "init",
              session_id: WAKE_NATIVE_SESSION,
              uuid: "00000000-0000-4000-8000-000000003006",
            }),
          );
        }
        pauseDigest = true;
        const replay = yield* harness.runtime
          .startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-workflow-replay-continuation"),
              providerTurnOrdinal: 2,
              text: "Continue.",
              attachments: [],
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(digestStarted);
        const liveFrames = yield* Effect.gen(function* () {
          if (arrival === "completion before buffered start") {
            yield* harness.offerAndWait(
              taskFinished(
                "toolu-initial",
                "Initial result.",
                "00000000-0000-4000-8000-000000003007",
              ),
              liveFrameOffered,
            );
            return;
          }
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...makeResultFrame({
                uuid: "00000000-0000-4000-8000-000000003008",
                result: "Native wake turn finished.",
              }),
              origin: { kind: "task-notification" },
              num_turns: 1,
            }),
            liveFrameOffered,
          );
          if (arrival === "resume after root result") {
            yield* harness.offerAndWait(
              claudeSdkFrame({
                type: "system",
                subtype: "init",
                session_id: WAKE_NATIVE_SESSION,
                uuid: "00000000-0000-4000-8000-000000003009",
              }),
            );
            yield* harness.offerAndWait(
              taskStart(
                "toolu-latest",
                "Latest live resume.",
                "00000000-0000-4000-8000-000000003010",
              ),
            );
          }
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(liveFrameOffered);
        yield* Deferred.succeed(releaseDigest, undefined);
        yield* Fiber.join(replay);
        yield* Fiber.join(liveFrames);
        if (arrival === "resume after root result") {
          yield* Queue.take(harness.terminalReceipts);
          yield* Queue.take(harness.continuationReceipts);
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-workflow-replay-resume-continuation"),
              providerTurnOrdinal: 3,
              text: "Continue.",
              attachments: [],
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
            }),
          );
        }
        if (arrival !== "root result") {
          yield* harness.offerAndWait(
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-000000003011",
              result: "Workflow answer delivered.",
            }),
          );
        }
        yield* Queue.take(harness.terminalReceipts);
        const latest = harness.events
          .flatMap((event) =>
            event.type === "subagent.updated" && event.subagent.nativeTaskRef?.nativeId === taskId
              ? [event.subagent]
              : [],
          )
          .at(-1);
        if (arrival === "resume after root result") {
          assert.equal(latest?.status, "running");
          assert.equal(latest?.prompt, "Latest live resume.");
          assert.isNull(latest?.result);
          assert.isTrue(yield* harness.hasPendingBackgroundWork);
        } else {
          assert.equal(latest?.status, "completed");
          assert.equal(latest?.result, "Initial result.");
          assert.isFalse(yield* harness.hasPendingBackgroundWork);
          assert.lengthOf(harness.continuationRequests, 1);
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-workflow-replay-next-user"),
              providerTurnOrdinal: 3,
              text: "Next task.",
              attachments: [],
            }),
          );
        }
      }).pipe(
        Effect.provideService(WorkflowAgentTranscriptReadObserver, () =>
          Effect.gen(function* () {
            if (pauseDigest) {
              pauseDigest = false;
              yield* Deferred.succeed(digestStarted, undefined);
              yield* Deferred.await(releaseDigest);
            }
          }),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("preserves buffered workflow outcomes when interrupted during replay", () =>
    Effect.gen(function* () {
      const digestStarted = yield* Deferred.make<void>();
      const releaseDigest = yield* Deferred.make<void>();
      let pauseDigest = false;
      yield* Effect.gen(function* () {
        const harness = yield* makeWorkflowHarnessWithOptions({ close: Queue.shutdown });
        const secondTaskId = "task-workflow-buffered-completion";
        const secondToolUseId = "toolu-workflow-buffered-completion";
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-workflow-buffered-launch"),
            text: "Run both workflows.",
            attachments: [],
          }),
        );
        yield* launchWorkflow({
          harness,
          snapshotUuid: "00000000-0000-4000-8000-000000003100",
        });
        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...workflowTaskStarted,
            task_id: secondTaskId,
            tool_use_id: secondToolUseId,
            uuid: "00000000-0000-4000-8000-000000003101",
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...workflowSnapshot({
              uuid: "00000000-0000-4000-8000-000000003102",
              state: "start",
            }),
            task_id: secondTaskId,
            tool_use_id: secondToolUseId,
          }),
        );
        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000003103",
            result: "Launched both workflows.",
          }),
        );
        yield* Queue.take(harness.terminalReceipts);
        yield* harness.offerAndWait(
          workflowNotification({
            uuid: "00000000-0000-4000-8000-000000003104",
            status: "completed",
          }),
        );
        yield* Queue.take(harness.continuationReceipts);
        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...workflowNotification({
              uuid: "00000000-0000-4000-8000-000000003105",
              status: "completed",
            }),
            task_id: secondTaskId,
            tool_use_id: secondToolUseId,
          }),
        );
        const continuationInput = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-workflow-buffered-replay"),
          providerTurnOrdinal: 2,
          text: "Continue.",
          attachments: [],
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
        });
        pauseDigest = true;
        const replay = yield* harness.runtime.startTurn(continuationInput).pipe(Effect.forkScoped);
        yield* Deferred.await(digestStarted);
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${continuationInput.attemptId}`,
          }),
        });
        yield* Deferred.succeed(releaseDigest, undefined);
        yield* Fiber.join(replay);
        const second = harness.events
          .flatMap((event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === secondTaskId
              ? [event.subagent]
              : [],
          )
          .at(-1);
        assert.equal(second?.status, "completed");
        assert.equal(second?.result, "Workflow finished.");
      }).pipe(
        Effect.provideService(WorkflowAgentTranscriptReadObserver, () =>
          Effect.gen(function* () {
            if (pauseDigest) {
              pauseDigest = false;
              yield* Deferred.succeed(digestStarted, undefined);
              yield* Deferred.await(releaseDigest);
            }
          }),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    ["api_error", false, false],
    ["aborted_streaming", false, false],
    ["api_error", true, false],
    ["api_error", false, true],
    ["aborted_streaming", false, true],
  ] as const)(
    "stops the run's live workflow after root result %s, continuation=%s, pending Stop=%s",
    ([terminalReason, continuation, pendingStop]) =>
      Effect.gen(function* () {
        const stoppedTasks: Array<string> = [];
        const stopRequested = yield* Deferred.make<void>();
        const harness = yield* makeWorkflowHarnessWithOptions({
          stopTask: (taskId) =>
            Effect.sync(() => void stoppedTasks.push(taskId)).pipe(
              Effect.andThen(Deferred.succeed(stopRequested, undefined)),
              Effect.asVoid,
            ),
        });
        const now = yield* DateTime.now;
        const turnInput = {
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-workflow-root-failure"),
          text: "Run the workflow.",
          attachments: [],
        };
        yield* harness.runtime.startTurn(makeClaudeTestTurnInput(turnInput));
        yield* launchWorkflow({ harness, snapshotUuid: "00000000-0000-4000-8000-000000001050" });
        const stopping = pendingStop
          ? yield* harness.runtime.stopSubagent!({
              providerThread: harness.providerThread,
              nativeTaskId: WORKFLOW_TASK_ID,
            }).pipe(Effect.exit, Effect.forkScoped)
          : undefined;
        if (pendingStop) yield* Deferred.await(stopRequested);
        if (continuation) {
          yield* harness.offerAndWait(
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-000000001051",
              result: "Launched.",
            }),
          );
          yield* Queue.take(harness.terminalReceipts);
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...workflowTaskStarted,
              uuid: "00000000-0000-4000-8000-000000001052",
            }),
          );
        }
        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000001053",
            result: "Root turn ended.",
            terminalReason,
            isError: terminalReason === "api_error",
          }),
        );
        if (continuation) {
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              ...turnInput,
              attemptId: RunAttemptId.make("attempt-claude-workflow-root-failure-wake"),
              providerTurnOrdinal: 2,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
            }),
          );
        }
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, terminalReason === "api_error" ? "failed" : "interrupted");
        assert.equal(terminal.threadDisposition, "reusable");
        const settled = terminalReason === "api_error" ? "failed" : "cancelled";
        assert.deepEqual(
          stoppedTasks,
          pendingStop ? [WORKFLOW_TASK_ID, WORKFLOW_TASK_ID] : [WORKFLOW_TASK_ID],
        );
        if (stopping !== undefined) {
          yield* TestClock.adjust("2 seconds");
          assert.isTrue(Exit.isFailure(yield* Fiber.join(stopping)));
          const retry = yield* harness.runtime.stopSubagent!({
            providerThread: harness.providerThread,
            nativeTaskId: WORKFLOW_TASK_ID,
          }).pipe(Effect.exit, Effect.forkScoped);
          yield* TestClock.adjust("2 seconds");
          assert.isTrue(Exit.isFailure(yield* Fiber.join(retry)));
        }
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.equal(workflowCoordinatorEvents(harness.events).at(-1)?.subagent.status, settled);
        for (const index of [1, 2]) {
          assert.equal(
            workflowMemberEvents(harness.events, index).at(-1)?.subagent.status,
            settled,
          );
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("clears workflow member metadata only after a successful transcript read", () =>
    Effect.gen(function* () {
      const harness = yield* makeWorkflowHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-workflow-metadata"),
          text: "Run the alpha workflow in the background.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(workflowToolUse);
      yield* harness.offerAndWait(workflowTaskStarted);
      yield* harness.offerAndWait(workflowLaunchAck(harness.transcriptDir));
      yield* harness.offerAndWait(
        workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000001040", state: "done" }),
      );
      yield* harness.until(
        () =>
          workflowCoordinatorEvents(harness.events).at(-1)?.subagent.workflow?.agents[0]?.effort ===
          "xhigh",
      );
      let coordinator = workflowCoordinatorEvents(harness.events).at(-1)!.subagent;
      assert.equal(coordinator.workflow?.agents[0]?.speed, "standard");

      const transcriptPath = NodePath.join(harness.transcriptDir, "agent-a1.jsonl");
      NodeFS.renameSync(transcriptPath, `${transcriptPath}.saved`);
      yield* harness.offerAndWait(
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001041",
          state: "done",
          label: "alpha:unreadable",
        }),
      );
      yield* harness.until(
        () =>
          workflowCoordinatorEvents(harness.events).at(-1)?.subagent.workflow?.agents[0]?.label ===
          "alpha:unreadable",
      );
      coordinator = workflowCoordinatorEvents(harness.events).at(-1)!.subagent;
      assert.equal(coordinator.workflow?.agents[0]?.effort, "xhigh");
      assert.equal(coordinator.workflow?.agents[0]?.speed, "standard");

      NodeFS.renameSync(`${transcriptPath}.saved`, transcriptPath);
      NodeFS.appendFileSync(
        transcriptPath,
        '{"type":"assistant","uuid":"wf-metadata-cleared","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_new","content":[{"type":"text","text":"New answer without metadata"}]}}\n',
      );
      yield* harness.offerAndWait(
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001042",
          state: "done",
          label: "alpha:new-response",
        }),
      );
      yield* harness.until(() => {
        const member = workflowCoordinatorEvents(harness.events).at(-1)?.subagent.workflow
          ?.agents[0];
        return (
          member?.label === "alpha:new-response" &&
          member.effort === undefined &&
          member.speed === undefined
        );
      });
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000001043", result: "Done." }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const member = workflowCoordinatorEvents(harness.events).at(-1)?.subagent.workflow?.agents[0];
      assert.isUndefined(member?.effort);
      assert.isUndefined(member?.speed);
      const childThreadId = member?.childThreadId;
      assert.deepEqual(
        threadMessages(harness.events, childThreadId)
          .filter((event) => event.message.role === "assistant")
          .map((event) => event.message.text),
        ["A1 from the transcript", "New answer without metadata"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("answers settled workflow members from a transcript, or the snapshot excerpt", () =>
    Effect.gen(function* () {
      const harness = yield* makeWorkflowHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-workflow-settled"),
          text: "Run the alpha workflow in the background.",
          attachments: [],
        }),
      );
      yield* launchWorkflow({ harness, snapshotUuid: "00000000-0000-4000-8000-000000001007" });
      const firstThreadId = workflowMemberEvents(harness.events, 1)[0]?.subagent.childThreadId;
      const secondThreadId = workflowMemberEvents(harness.events, 2)[0]?.subagent.childThreadId;
      const currentAssistantAnswers = () => [
        ...new Map(
          threadMessages(harness.events, firstThreadId)
            .filter((event) => event.message.role === "assistant")
            .map((event) => [event.message.id, event.message.text]),
        ).values(),
      ];
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000001008",
          result: "Launched the workflow.",
        }),
      );
      yield* Queue.take(harness.terminalReceipts);
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-unrelated-failure"),
          text: "Do another task.",
          attachments: [],
          providerTurnOrdinal: 2,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000001014",
          result: "Another task failed.",
          terminalReason: "api_error",
          isError: true,
        }),
      );
      yield* Queue.take(harness.terminalReceipts);
      assert.equal(workflowCoordinatorEvents(harness.events).at(-1)?.subagent.status, "running");
      assert.equal(workflowMemberEvents(harness.events, 1).at(-1)?.subagent.status, "running");

      yield* Queue.offer(
        harness.sdkMessages,
        workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000001009", state: "done" }),
      );
      yield* harness.until(() => threadMessages(harness.events, secondThreadId).length === 2);

      yield* harness.until(
        () =>
          workflowCoordinatorEvents(harness.events).at(-1)?.subagent.workflow?.agents[0]?.effort ===
          "xhigh",
      );
      const coordinator = workflowCoordinatorEvents(harness.events).at(-1)!.subagent;
      assert.deepEqual(
        coordinator.workflow?.agents.map((member) => member.state),
        ["completed", "completed"],
      );
      assert.equal(coordinator.workflow?.agents[0]?.speed, "standard");
      assert.isUndefined(coordinator.workflow?.agents[1]?.effort);
      assert.isUndefined(coordinator.workflow?.agents[1]?.speed);
      assert.equal(workflowMemberEvents(harness.events, 1).at(-1)?.subagent.status, "completed");
      assert.equal(workflowMemberEvents(harness.events, 2).at(-1)?.subagent.status, "completed");
      assert.deepEqual(
        workflowMemberEvents(harness.events, 1).at(-1)?.subagent.completedAt,
        yield* DateTime.now,
      );
      assert.deepEqual(
        threadMessages(harness.events, firstThreadId).map((event) => event.message.text),
        ["Reply with exactly: A1", "A1 from the transcript"],
      );
      assert.deepEqual(
        threadMessages(harness.events, secondThreadId).map((event) => event.message.text),
        ["Reply with exactly: A2", "Partial answer from workflow progress:\n\nA2 excerpt"],
      );
      const coordinatorEventsBeforeRepeat = workflowCoordinatorEvents(harness.events).length;
      const memberEventsBeforeRepeat = workflowMemberEvents(harness.events, 2).length;
      NodeFS.appendFileSync(
        NodePath.join(harness.transcriptDir, "agent-a1.jsonl"),
        '{"type":"assistant","uuid":"wf-line-4","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_a1","content":[{"type":"text","text":"A1 continued"}]}}\n',
      );
      yield* harness.offerAndWait(
        workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000001015", state: "done" }),
      );
      yield* harness.until(
        () => workflowCoordinatorEvents(harness.events).length > coordinatorEventsBeforeRepeat,
      );
      yield* harness.until(
        () => threadMessages(harness.events, firstThreadId).at(-1)?.message.text === "A1 continued",
      );
      assert.lengthOf(workflowMemberEvents(harness.events, 2), memberEventsBeforeRepeat);
      assert.lengthOf(threadMessages(harness.events, secondThreadId), 2);
      assert.deepEqual(currentAssistantAnswers(), ["A1 from the transcript", "A1 continued"]);
      NodeFS.writeFileSync(
        NodePath.join(harness.transcriptDir, "agent-a2.jsonl"),
        '{"type":"assistant","uuid":"wf-line-5","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_a2","content":[{"type":"text","text":"A2 from the transcript"}]}}\n',
      );
      yield* harness.offerAndWait(
        workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000001016", state: "done" }),
      );
      yield* harness.until(() => threadMessages(harness.events, secondThreadId).length === 3);
      assert.lengthOf(workflowMemberEvents(harness.events, 2), memberEventsBeforeRepeat);
      assert.equal(
        threadMessages(harness.events, secondThreadId).at(-1)?.message.text,
        "A2 from the transcript",
      );
      const previousStartedAt = workflowMemberEvents(harness.events, 1).at(-1)?.subagent.startedAt;
      yield* TestClock.adjust(1_000);
      NodeFS.writeFileSync(
        NodePath.join(harness.transcriptDir, "agent-a1.jsonl"),
        [
          '{"type":"assistant","uuid":"wf-line-6","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_first","content":[{"type":"text","text":"First answer"}]}}',
          '{"type":"assistant","uuid":"wf-line-7","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_second","content":[{"type":"text","text":"Second answer"}]}}',
        ].join("\n") + "\n",
      );
      yield* harness.offerAndWait(
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001018",
          state: "done",
          attempt: 2,
          startedAt: 1000,
          durationMs: 500,
          lastProgressAt: 4432,
        }),
      );
      yield* harness.until(() => currentAssistantAnswers().join("\n\n").includes("Second answer"));
      assert.deepEqual(currentAssistantAnswers().slice(-2), ["First answer", "Second answer"]);
      const completedMember = workflowMemberEvents(harness.events, 1).at(-1)?.subagent;
      assert.equal(
        completedMember?.completedAt && DateTime.toEpochMillis(completedMember.completedAt),
        4432,
      );
      assert.isUndefined(
        workflowCoordinatorEvents(harness.events).at(-1)?.subagent.workflow?.agents[0]?.effort,
      );
      assert.isUndefined(
        workflowCoordinatorEvents(harness.events).at(-1)?.subagent.workflow?.agents[0]?.speed,
      );
      assert.notDeepEqual(
        workflowMemberEvents(harness.events, 1).at(-1)?.subagent.startedAt,
        previousStartedAt,
      );
      yield* harness.offerAndWait(
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001019",
          state: "start",
          attempt: 3,
        }),
      );
      assert.equal(workflowMemberEvents(harness.events, 1).at(-1)?.subagent.status, "running");
      assert.isNull(workflowMemberEvents(harness.events, 1).at(-1)?.subagent.completedAt);
      yield* Queue.offer(
        harness.sdkMessages,
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001020",
          state: "start",
          attempt: 3,
        }),
      );
      NodeFS.writeFileSync(
        NodePath.join(harness.transcriptDir, "agent-a1.jsonl"),
        '{"type":"assistant","uuid":"wf-line-8","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_retry","content":[{"type":"text","text":"A1 retry answer"}]}}\n',
      );
      yield* Queue.offer(
        harness.sdkMessages,
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001021",
          state: "done",
          attempt: 3,
        }),
      );
      yield* harness.until(
        () =>
          threadMessages(harness.events, firstThreadId).at(-1)?.message.text === "A1 retry answer",
      );
      assert.equal(currentAssistantAnswers().at(-1), "A1 retry answer");
      NodeFS.rmSync(NodePath.join(harness.transcriptDir, "agent-a1.jsonl"));
      yield* Queue.offer(
        harness.sdkMessages,
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001022",
          state: "start",
          attempt: 4,
        }),
      );
      yield* harness.until(
        () =>
          workflowCoordinatorEvents(harness.events).at(-1)?.subagent.workflow?.agents[0]
            ?.attempt === 4,
      );
      const answersBeforeEmptyAttempt = currentAssistantAnswers();
      yield* harness.offerAndWait(
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001023",
          state: "done",
          attempt: 4,
          omitResult: true,
        }),
      );
      assert.equal(workflowMemberEvents(harness.events, 1).at(-1)?.subagent.status, "completed");
      assert.deepEqual(
        currentAssistantAnswers(),
        answersBeforeEmptyAttempt,
        "an attempt with no transcript and no excerpt adds nothing",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const transcriptLine = (entry: Record<string, unknown>) =>
    `${JSON.stringify({ isSidechain: true, agentId: "a1", timestamp: "2026-10-17T05:08:07.524Z", ...entry })}\n`;

  const memberAssistantLine = (
    uuid: string,
    messageId: string,
    content: unknown,
    stopReason?: "tool_use" | "end_turn",
  ) =>
    transcriptLine({
      type: "assistant",
      uuid,
      message: {
        model: "claude-opus-5-5",
        id: messageId,
        type: "message",
        role: "assistant",
        content,
        ...(stopReason === undefined ? {} : { stop_reason: stopReason }),
      },
    });

  const memberToolResultLine = (uuid: string, toolUseId: string, output: string) =>
    transcriptLine({
      type: "user",
      uuid,
      message: {
        role: "user",
        content: [{ tool_use_id: toolUseId, type: "tool_result", content: output }],
      },
    });

  const memberTranscript = [
    transcriptLine({
      type: "user",
      uuid: "line-prompt",
      message: { role: "user", content: "Reply with exactly: A1" },
    }),
    transcriptLine({
      type: "attachment",
      uuid: "line-attachment",
      attachment: { type: "skill_listing", content: "- adhd" },
    }),
    transcriptLine({
      type: "user",
      uuid: "line-meta",
      isMeta: true,
      message: { role: "user", content: "<system-reminder>context</system-reminder>" },
    }),
    memberAssistantLine("line-thinking", "msg_a1", [
      { type: "thinking", thinking: "List the files first.", signature: "sig" },
    ]),
    memberAssistantLine("line-bash", "msg_a1", [
      { type: "tool_use", id: "toolu_a1_ls", name: "Bash", input: { command: "ls" } },
    ]),
    memberToolResultLine("line-ls-result", "toolu_a1_ls", "README.md"),
    memberAssistantLine("line-reply", "msg_a1_reply", [
      { type: "text", text: "A1 found README.md" },
    ]),
  ].join("");

  const memberThreadItems = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
    threadId: ThreadId | null | undefined,
  ) =>
    events.flatMap((event) =>
      event.type === "turn_item.updated" && event.turnItem.threadId === threadId
        ? [event.turnItem]
        : [],
    );

  const latestMemberThreadItems = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
    threadId: ThreadId | null | undefined,
  ) =>
    [
      ...new Map(memberThreadItems(events, threadId).map((item) => [item.id, item])).values(),
    ].toSorted((left, right) => left.ordinal - right.ordinal);

  const describeItem = (item: ReturnType<typeof memberThreadItems>[number]) =>
    item.type === "reasoning"
      ? `reasoning: ${item.text}`
      : item.type === "command_execution"
        ? `command ${item.status}: ${item.output ?? ""}`
        : item.type === "assistant_message" || item.type === "user_message"
          ? `${item.type}`
          : `${item.type} ${item.status}`;

  it.effect("streams a running workflow member's conversation from its transcript", () =>
    Effect.gen(function* () {
      const reads: Array<{
        readonly startOffset: number;
        readonly endOffset: number;
        readonly lineCount: number;
      }> = [];
      yield* Effect.gen(function* () {
        const harness = yield* makeWorkflowHarness;
        const transcriptPath = NodePath.join(harness.transcriptDir, "agent-a1.jsonl");
        NodeFS.writeFileSync(transcriptPath, memberTranscript);
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-workflow-live-stream"),
            text: "Run the alpha workflow.",
            attachments: [],
          }),
        );
        yield* launchWorkflow({ harness, snapshotUuid: "00000000-0000-4000-8000-000000001360" });
        const threadId = workflowMemberEvents(harness.events, 1)[0]?.subagent.childThreadId;
        const running = (uuid: string) => workflowSnapshot({ uuid, state: "start" });

        assert.deepEqual(latestMemberThreadItems(harness.events, threadId).map(describeItem), [
          "user_message",
          "reasoning: List the files first.",
          "command completed: README.md",
          "assistant_message",
        ]);
        assert.deepEqual(
          threadMessages(harness.events, threadId).map((event) => event.message.text),
          ["Reply with exactly: A1", "A1 found README.md"],
        );
        assert.deepEqual(reads.at(-1), {
          startOffset: 0,
          endOffset: Buffer.byteLength(memberTranscript),
          lineCount: 5,
        });

        const itemsBefore = memberThreadItems(harness.events, threadId).length;
        const more = memberAssistantLine("line-more", "msg_a1_more", [
          {
            type: "tool_use",
            id: "toolu_a1_cat",
            name: "Bash",
            input: { command: "cat README.md" },
          },
        ]);
        const half = memberToolResultLine("line-cat-result", "toolu_a1_cat", "hello");
        NodeFS.appendFileSync(transcriptPath, more + half.slice(0, 40));
        yield* harness.offerAndWait(running("00000000-0000-4000-8000-000000001361"));
        assert.deepEqual(reads.at(-1), {
          startOffset: Buffer.byteLength(memberTranscript),
          endOffset: Buffer.byteLength(memberTranscript + more),
          lineCount: 1,
        });
        assert.deepEqual(
          memberThreadItems(harness.events, threadId).slice(itemsBefore).map(describeItem),
          ["command running: "],
          "only the new line is projected; the half-written one waits",
        );

        NodeFS.appendFileSync(transcriptPath, half.slice(40));
        yield* harness.offerAndWait(running("00000000-0000-4000-8000-000000001362"));
        assert.deepEqual(reads.at(-1), {
          startOffset: Buffer.byteLength(memberTranscript + more),
          endOffset: Buffer.byteLength(memberTranscript + more + half),
          lineCount: 1,
        });
        assert.deepEqual(
          memberThreadItems(harness.events, threadId).slice(itemsBefore).map(describeItem),
          ["command running: ", "command completed: hello"],
        );

        const itemsBeforeIdle = memberThreadItems(harness.events, threadId).length;
        yield* harness.offerAndWait(running("00000000-0000-4000-8000-000000001363"));
        assert.equal(reads.at(-1)?.lineCount, 0);
        assert.lengthOf(memberThreadItems(harness.events, threadId), itemsBeforeIdle);

        yield* harness.offerAndWait(
          workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000001364", state: "done" }),
        );
        assert.equal(workflowMemberEvents(harness.events, 1).at(-1)?.subagent.status, "completed");
        assert.deepEqual(
          threadMessages(harness.events, threadId).map((event) => event.message.text),
          ["Reply with exactly: A1", "A1 found README.md"],
          "the settled member adds no second copy of its answer",
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000001365", result: "Done." }),
        );
        yield* Queue.take(harness.terminalReceipts);
      }).pipe(
        Effect.provideService(WorkflowAgentTranscriptReadObserver, (read) =>
          Effect.sync(() => {
            if (read.agentId === "a1") {
              reads.push({
                startOffset: read.startOffset,
                endOffset: read.endOffset,
                lineCount: read.lineCount,
              });
            }
          }),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("interrupts the open tool calls of a workflow member that failed", () =>
    Effect.gen(function* () {
      const harness = yield* makeWorkflowHarness;
      NodeFS.writeFileSync(
        NodePath.join(harness.transcriptDir, "agent-a1.jsonl"),
        memberAssistantLine("line-bash", "msg_a1", [
          { type: "tool_use", id: "toolu_a1_ls", name: "Bash", input: { command: "ls" } },
        ]),
      );
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-workflow-member-fails"),
          text: "Run the alpha workflow.",
          attachments: [],
        }),
      );
      yield* launchWorkflow({ harness, snapshotUuid: "00000000-0000-4000-8000-000000001370" });
      const threadId = workflowMemberEvents(harness.events, 1)[0]?.subagent.childThreadId;
      assert.deepEqual(latestMemberThreadItems(harness.events, threadId).map(describeItem), [
        "user_message",
        "command running: ",
      ]);
      yield* harness.offerAndWait(
        workflowNotification({ uuid: "00000000-0000-4000-8000-000000001371", status: "failed" }),
      );
      assert.equal(workflowMemberEvents(harness.events, 1).at(-1)?.subagent.status, "failed");
      assert.deepEqual(latestMemberThreadItems(harness.events, threadId).map(describeItem), [
        "user_message",
        "command interrupted: ",
      ]);
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000001372", result: "Done." }),
      );
      yield* Queue.take(harness.terminalReceipts);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("shows a workflow member's tool as stopped when Stop cancels the workflow", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeWorkflowHarness;
        const transcriptPath = NodePath.join(harness.transcriptDir, "agent-a1.jsonl");
        NodeFS.writeFileSync(
          transcriptPath,
          memberAssistantLine("line-bash", "msg_a1", [
            { type: "tool_use", id: "toolu_a1_ping", name: "Bash", input: { command: "ping" } },
          ]),
        );
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-workflow-member-stopped"),
            text: "Run the alpha workflow.",
            attachments: [],
          }),
        );
        yield* launchWorkflow({ harness, snapshotUuid: "00000000-0000-4000-8000-000000001375" });
        const threadId = workflowMemberEvents(harness.events, 1)[0]?.subagent.childThreadId;
        const errorLine = (uuid: string, toolUseId: string, output: string, denial?: object) =>
          transcriptLine({
            type: "user",
            uuid,
            message: {
              role: "user",
              content: [
                { tool_use_id: toolUseId, type: "tool_result", content: output, is_error: true },
              ],
            },
            ...denial,
          });
        const denial = {
          toolUseResult: "User rejected tool use",
          toolDenialKind: "user-rejected",
        };
        NodeFS.appendFileSync(
          transcriptPath,
          errorLine("line-ping-failed", "toolu_a1_ping", "Exit code 1"),
        );
        yield* harness.offerAndWait(
          workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000001378", state: "start" }),
        );
        // A declined approval written before Stop but first read after it stays a failure.
        NodeFS.appendFileSync(
          transcriptPath,
          memberAssistantLine("line-rm", "msg_a1_rm", [
            { type: "tool_use", id: "toolu_a1_rm", name: "Bash", input: { command: "rm" } },
          ]) +
            errorLine("line-rm-declined", "toolu_a1_rm", "Declined", denial) +
            memberAssistantLine("line-sleep", "msg_a1_sleep", [
              { type: "tool_use", id: "toolu_a1_sleep", name: "Bash", input: { command: "sleep" } },
            ]),
        );
        yield* TestClock.setTime(Date.parse("2026-10-17T06:00:00.000Z"));
        yield* harness.runtime.stopTask!({
          providerThread: harness.providerThread,
          taskId: WORKFLOW_TASK_ID,
        });
        // Claude writes the Stop rejection while the member still reads as running, then reports it as an error.
        NodeFS.appendFileSync(
          transcriptPath,
          errorLine("line-sleep-stopped", "toolu_a1_sleep", "Rejected", {
            ...denial,
            timestamp: "2026-10-17T06:00:01.000Z",
          }),
        );
        yield* harness.offerAndWait(
          workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000001379", state: "start" }),
        );
        yield* harness.offerAndWait(
          workflowSnapshot({
            uuid: "00000000-0000-4000-8000-000000001380",
            state: "error",
            // Claude's last progress tick for a member blocked in one tool predates the Stop.
            lastProgressAt: Date.parse("2026-10-17T05:59:00.000Z"),
          }),
        );
        yield* harness.offerAndWait(
          workflowNotification({ uuid: "00000000-0000-4000-8000-000000001376", status: "stopped" }),
        );
        assert.equal(workflowMemberEvents(harness.events, 1).at(-1)?.subagent.status, "cancelled");
        assert.deepEqual(latestMemberThreadItems(harness.events, threadId).map(describeItem), [
          "user_message",
          "command failed: Exit code 1",
          "command failed: Declined",
          "command interrupted: Rejected",
        ]);
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000001377", result: "Done." }),
        );
        yield* Queue.take(harness.terminalReceipts);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
  );

  it.effect("keeps genuine member failures failed around a workflow Stop", () =>
    Effect.gen(function* () {
      let stopCalls = 0;
      const harness = yield* makeWorkflowHarnessWithOptions({
        stopTask: () =>
          ++stopCalls === 1
            ? Effect.fail(
                new ClaudeAgentSdkQueryRunnerError({
                  method: "stopTask",
                  cause: new Error("rejected"),
                }),
              )
            : Effect.void,
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-workflow-stop-failures"),
          text: "Run the alpha workflow.",
          attachments: [],
        }),
      );
      yield* launchWorkflow({ harness, snapshotUuid: "00000000-0000-4000-8000-000000001390" });
      const memberStatus = (index: number) =>
        workflowMemberEvents(harness.events, index).at(-1)?.subagent.status;
      const stop = harness.runtime.stopTask!({
        providerThread: harness.providerThread,
        taskId: WORKFLOW_TASK_ID,
      }).pipe(Effect.exit);
      yield* harness.offerAndWait(
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001391",
          state: "error",
          secondState: "start",
        }),
      );
      assert.equal(memberStatus(1), "failed");
      assert.isTrue(Exit.isFailure(yield* stop));
      yield* harness.offerAndWait(
        workflowSnapshot({
          uuid: "00000000-0000-4000-8000-000000001392",
          state: "error",
          secondState: "error",
        }),
      );
      assert.equal(memberStatus(2), "failed");
      assert.isTrue(Exit.isSuccess(yield* stop));
      yield* harness.offerAndWait(
        workflowSnapshot({ uuid: "00000000-0000-4000-8000-000000001393", state: "error" }),
      );
      assert.deepEqual([memberStatus(1), memberStatus(2)], ["failed", "failed"]);
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000001394", result: "Done." }),
      );
      yield* Queue.take(harness.terminalReceipts);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("reads a settled workflow member's transcript to its end past the read cap", () =>
    Effect.gen(function* () {
      const harness = yield* makeWorkflowHarness;
      // Exceeds the launch and settle reads combined, at 512 KB each.
      const filler = "x".repeat(16 * 1024);
      NodeFS.writeFileSync(
        NodePath.join(harness.transcriptDir, "agent-a1.jsonl"),
        Array.from({ length: 80 }, (_, index) =>
          memberAssistantLine(`line-early-${index}`, `msg_early_${index}`, [
            { type: "text", text: `${index} ${filler}` },
          ]),
        ).join("") +
          memberAssistantLine("line-final", "msg_final", [{ type: "text", text: "FINAL ANSWER" }]),
      );
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-workflow-member-long-transcript"),
          text: "Run the alpha workflow.",
          attachments: [],
        }),
      );
      yield* launchWorkflow({ harness, snapshotUuid: "00000000-0000-4000-8000-000000001390" });
      const threadId = workflowMemberEvents(harness.events, 1)[0]?.subagent.childThreadId;
      yield* harness.offerAndWait(
        workflowNotification({
          uuid: "00000000-0000-4000-8000-000000001391",
          status: "completed",
        }),
      );
      const texts = threadMessages(harness.events, threadId)
        .filter((event) => event.message.role === "assistant")
        .map((event) => event.message.text);
      assert.lengthOf(texts, 81);
      assert.equal(texts.at(-1), "FINAL ANSWER", "the answer past the first read is shown");
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000001392", result: "Done." }),
      );
      yield* Queue.take(harness.terminalReceipts);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("re-reads a workflow member's transcript after a restart without new items", () =>
    Effect.gen(function* () {
      const runOnce = Effect.fnUntraced(function* (attemptId: string) {
        const harness = yield* makeWorkflowHarness;
        NodeFS.writeFileSync(
          NodePath.join(harness.transcriptDir, "agent-a1.jsonl"),
          memberTranscript,
        );
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(attemptId),
            text: "Run the alpha workflow.",
            attachments: [],
          }),
        );
        yield* launchWorkflow({ harness, snapshotUuid: "00000000-0000-4000-8000-000000001380" });
        const threadId = workflowMemberEvents(harness.events, 1)[0]?.subagent.childThreadId;
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000001381", result: "Done." }),
        );
        yield* Queue.take(harness.terminalReceipts);
        assert.deepEqual(latestMemberThreadItems(harness.events, threadId).map(describeItem), [
          "user_message",
          "reasoning: List the files first.",
          "command completed: README.md",
          "assistant_message",
        ]);
        return new Set(memberThreadItems(harness.events, threadId).map((item) => item.id));
      });
      const before = yield* runOnce("attempt-claude-workflow-before-restart");
      const after = yield* runOnce("attempt-claude-workflow-after-restart");
      assert.isAtLeast(before.size, 4);
      assert.deepEqual(
        [...after].filter((id) => !before.has(id)),
        [],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  describe("native goals", () => {
    const syntheticFrame = (uuid: string, text: string) =>
      claudeSdkFrame({
        type: "assistant",
        message: {
          model: "<synthetic>",
          id: uuid,
          type: "message",
          role: "assistant",
          content: [{ type: "text", text }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
        parent_tool_use_id: null,
        uuid,
        session_id: WAKE_NATIVE_SESSION,
      });
    const stopHookFeedback = (uuid: string, condition: string, reason: string) =>
      claudeSdkFrame({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: `Stop hook feedback:\n[${condition}]: ${reason}` }],
        },
        parent_tool_use_id: null,
        isSynthetic: true,
        uuid,
        session_id: WAKE_NATIVE_SESSION,
      });
    const goalStatuses = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((event) =>
        event.type === "provider_thread.updated" && event.providerThread.goal != null
          ? [event.providerThread.goal]
          : [],
      );

    it.effect("tracks a /goal through unmet checks until Claude stops on its own", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const condition = "all tests pass";
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-attempt"),
            text: `/goal ${condition}`,
            attachments: [],
          }),
        );
        for (const frame of [
          syntheticFrame("goal-set", `Goal set: ${condition}`),
          makeAssistantTextFrame({ uuid: "goal-work-1", text: "Fixing the first test." }),
          stopHookFeedback("goal-check-1", condition, "One test still fails."),
          makeAssistantTextFrame({ uuid: "goal-work-2", text: "All tests pass now." }),
          makeResultFrame({ uuid: "goal-result", result: "All tests pass now." }),
        ]) {
          yield* Queue.offer(harness.sdkMessages, frame);
        }
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "completed");
        assert.deepEqual(goalStatuses(harness.events), [
          { objective: condition, status: "active", checks: 0 },
          {
            objective: condition,
            status: "active",
            checks: 1,
            lastCheck: "One test still fails.",
          },
          { objective: condition, status: "complete", checks: 1 },
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("ends a goal check without re-prompting while T3 work will wake the thread", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment-goal-wake"),
          threadId: harness.threadId,
          providerSessionId: "mcp-session-goal-wake",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer secret-claude-token",
          browserToolsAvailable: true,
          hasPendingWake: Effect.succeed(true),
        });
        const stop = Effect.promise(() =>
          Promise.all(
            (harness.getOpenedOptions()?.hooks?.Stop ?? []).flatMap((matcher) =>
              matcher.hooks.map((hook) =>
                hook(
                  {
                    hook_event_name: "Stop",
                    stop_hook_active: true,
                    session_id: WAKE_NATIVE_SESSION,
                    transcript_path: "/transcript.jsonl",
                    cwd: "/workspace",
                  },
                  undefined,
                  { signal: new AbortController().signal },
                ),
              ),
            ),
          ),
        );
        const condition = "the delegated review is addressed";
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-wake-attempt"),
            text: `/goal ${condition}`,
            attachments: [],
          }),
        );
        // Without a goal, Stop keeps Claude Code's own behavior.
        assert.deepEqual(yield* stop, [{}]);
        yield* harness.offerAndWait(syntheticFrame("goal-wake-set", `Goal set: ${condition}`));
        assert.deepEqual(yield* stop, [{ continue: false }]);
        // The turn ends without an error and the goal waits for the wake.
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "goal-wake-result",
            result: "Waiting for the review.",
            terminalReason: "stop_hook_prevented",
          }),
        );
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "completed");
        assert.equal(goalStatuses(harness.events).at(-1)?.status, "active");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect(
      "defers goal completion until an ambient subagent finishes and Claude checks again",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeWakeHarness;
          const condition = "the review finds no bugs";
          const taskId = "task-goal-review";
          const toolUseId = "toolu-goal-review";
          const now = yield* DateTime.now;
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("goal-background-attempt"),
              text: `/goal ${condition}`,
              attachments: [],
            }),
          );
          for (const frame of [
            syntheticFrame("goal-background-set", `Goal set: ${condition}`),
            claudeSdkFrame({
              ...makeSubagentTaskStartedFrame({ taskId, toolUseId, uuid: "goal-review-start" }),
              ambient: true,
              skip_transcript: true,
            }),
            makeAssistantTextFrame({
              uuid: "goal-background-wait",
              text: "Waiting for the review.",
            }),
            makeResultFrame({ uuid: "goal-background-result", result: "Waiting for the review." }),
          ]) {
            yield* Queue.offer(harness.sdkMessages, frame);
          }
          assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
          assert.deepEqual(goalStatuses(harness.events).at(-1), {
            objective: condition,
            status: "active",
            checks: 0,
          });

          yield* harness.offerAndWait(
            makeSubagentNotificationFrame({
              taskId,
              toolUseId,
              summary: "No bugs found.",
              uuid: "goal-review-done",
            }),
          );
          yield* harness.offerAndWait(wakeTurnInit);
          yield* Queue.take(harness.continuationReceipts);
          assert.equal(goalStatuses(harness.events).at(-1)?.status, "active");
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("goal-background-wake"),
              text: "Background task completed.",
              attachments: [],
              providerTurnOrdinal: 2,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
            }),
          );
          yield* harness.offerAndWait(
            makeAssistantTextFrame({ uuid: "goal-background-wake-work", text: "No bugs found." }),
          );
          yield* harness.offerAndWait(
            makeResultFrame({
              uuid: "goal-background-wake-result",
              result: "No bugs found.",
              origin: { kind: "task-notification" },
            }),
          );
          assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
          assert.deepEqual(goalStatuses(harness.events).at(-1), {
            objective: condition,
            status: "complete",
            checks: 0,
          });
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              McpProviderSessions.layer,
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        ),
    );

    it.effect.each([
      { taskType: "mcp_task", status: "complete" },
      { taskType: undefined, status: "active" },
    ] as const)("leaves the goal $status with a running $taskType task", ({ taskType, status }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const condition = "the docs build";
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-task-type-attempt"),
            text: `/goal ${condition}`,
            attachments: [],
          }),
        );
        for (const frame of [
          syntheticFrame("goal-task-type-set", `Goal set: ${condition}`),
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: "task-goal-docs",
            description: "Watch the docs",
            ...(taskType === undefined ? {} : { task_type: taskType }),
            uuid: "goal-task-type-start",
            session_id: WAKE_NATIVE_SESSION,
          }),
          makeAssistantTextFrame({ uuid: "goal-task-type-work", text: "The docs build." }),
          makeResultFrame({ uuid: "goal-task-type-result", result: "The docs build." }),
        ]) {
          yield* Queue.offer(harness.sdkMessages, frame);
        }
        assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
        assert.equal(goalStatuses(harness.events).at(-1)?.status, status);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("keeps a goal active after a command turn with no model output", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const condition = "the build is green";
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: {
              ...harness.providerThread,
              goal: { objective: condition, status: "active", checks: 2 },
            },
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-show-attempt"),
            text: "/goal",
            attachments: [],
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          syntheticFrame("goal-show", `Goal active: ${condition} (2 turns)`),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({ uuid: "goal-show-result", result: "", numTurns: 0 }),
        );
        yield* Queue.take(harness.terminalReceipts);
        assert.deepEqual(goalStatuses(harness.events).at(-1), {
          objective: condition,
          status: "active",
          checks: 2,
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("keeps the CLI's goal confirmation out of the conversation", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const condition = "all tests pass";
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: {
              ...harness.providerThread,
              goal: { objective: condition, status: "active", checks: 1 },
            },
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-clear-attempt"),
            text: "/goal clear",
            attachments: [],
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          syntheticFrame("goal-clear", `Goal cleared: ${condition}`),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "goal-clear-result",
            result: `Goal cleared: ${condition}\n`,
            numTurns: 0,
          }),
        );
        yield* Queue.take(harness.terminalReceipts);
        assert.isTrue(
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" && event.providerThread.goal === null,
          ),
        );
        assert.isFalse(
          harness.events.some(
            (event) => event.type === "message.updated" && event.message.role === "assistant",
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("drops a goal the CLI clears after an unrecoverable error", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const condition = "all tests pass";
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: {
              ...harness.providerThread,
              goal: { objective: condition, status: "active", checks: 1 },
            },
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-error-clear-attempt"),
            text: "Continue.",
            attachments: [],
          }),
        );
        yield* Queue.offerAll(harness.sdkMessages, [
          makeAssistantErrorFrame({
            uuid: "goal-error-clear-api-error",
            error: "invalid_request",
            text: "Prompt is too long",
          }),
          claudeSdkFrame({
            type: "system",
            subtype: "informational",
            content: `Goal cleared after an unrecoverable error (context limit reached): "${condition}". Run /goal again to continue.`,
            level: "warning",
            session_id: WAKE_NATIVE_SESSION,
            uuid: "goal-error-clear-notice",
          }),
          makeResultFrame({
            uuid: "goal-error-clear-result",
            result: "Prompt is too long",
            isError: true,
            terminalReason: "prompt_too_long",
          }),
        ]);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        assert.isNull(
          harness.events.findLast((event) => event.type === "provider_thread.updated")
            ?.providerThread.goal,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );
  });
});
