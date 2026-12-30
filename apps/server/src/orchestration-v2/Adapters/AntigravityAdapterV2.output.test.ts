import * as NodeSqlite from "node:sqlite";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Option from "effect/Option";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { resolveHobotnicaMcpToolDefinition } from "@hobotnica/shared/hobotnicaMcpToolPresentation";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  previewRecordingIdFromToolItem,
  sentMessageFromToolItem,
} from "@hobotnica/shared/toolOutput";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import { bundledMockAgentPath, toMockAgentEnv } from "../../testUtils/bundledAcpAgents.ts";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { plannerStep } from "../../provider/acp/AntigravityChildWork.testkit.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import { makeAntigravityAdapterV2 } from "./AntigravityAdapterV2.ts";
import { threadFixture } from "../testkit/OrchestrationBuilders.ts";
import { layerSession, openSessionWithRunningCommand } from "./AntigravityAdapterV2.testkit.ts";

describe("AntigravityAdapterV2 silent prompts", () => {
  // regression: #44286 agy finished the reply but never answered session/prompt
  const reply = "The README describes Hobotnica.";
  it.effect.each([
    { kind: "final reply", payload: plannerStep([], reply), streamed: true, status: "completed" },
    {
      kind: "tool calls only",
      payload: plannerStep(["call_read"]),
      streamed: false,
      status: "failed",
    },
    {
      kind: "text with outstanding calls",
      payload: plannerStep(["call_read"], reply),
      streamed: true,
      status: "failed",
    },
    {
      kind: "mismatched reply",
      payload: plannerStep([], "Different reply."),
      streamed: true,
      status: "failed",
    },
    {
      kind: "unstreamed final reply",
      payload: plannerStep([], reply),
      streamed: false,
      status: "failed",
    },
  ] as const)("treats DONE $kind as $status", ({ payload, streamed, status }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* bundledMockAgentPath;
      const command = yield* HostProcess.ExecutablePath;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-silent-",
      });
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const appendStep = (type: number, stepStatus: number, body: Uint8Array) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, "mock-session-1.db"));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER DEFAULT 0, step_payload BLOB)",
          );
          database
            .prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)")
            .run(type, stepStatus, body);
        } finally {
          database.close();
        }
      };
      // USER_INPUT before the prompt, so the outcome check reads only this turn's steps.
      appendStep(14, 3, Buffer.from("Summarize the README."));
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const replied = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("antigravity-silent-reply-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        profileDirectory,
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: toMockAgentEnv({ antigravity: true, hangPromptForever: true }),
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // The log records a DONE step but session/prompt never answers.
              prompt: (request, promptOptions) =>
                Effect.gen(function* () {
                  const fiber = yield* runtime
                    .prompt(request, promptOptions)
                    .pipe(Effect.forkChild);
                  yield* Deferred.await(promptOptions!.dispatched!);
                  if (streamed) {
                    yield* sessionUpdate!(
                      normalizeAntigravitySessionUpdate({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: reply },
                        },
                      }),
                    );
                  }
                  appendStep(15, 3, payload);
                  yield* Deferred.succeed(replied, undefined);
                  return yield* Fiber.join(fiber);
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: yield* HostProcess.WorkingDirectory,
      });
      const threadId = ThreadId.make("thread-antigravity-silent-reply");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-silent-reply"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const terminal = yield* session.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      yield* session
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(replied);
      // Exactly the deadline: a longer jump would also fire the outcome check's own timeout.
      yield* TestClock.adjust("15 minutes");
      const ended = Option.getOrUndefined(yield* Fiber.join(terminal));
      assert.equal(
        ended?.type === "turn.terminal" && ended.status,
        status,
        ended?.type === "turn.terminal" ? ended.failure?.message : undefined,
      );
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 html_render pages", () => {
  it.effect("shows the page html_render published when the agent reports only a summary", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const crypto = yield* SecureRandom.SecureRandom;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-html-render-test");
      const threadId = ThreadId.make("thread-antigravity-html-render");
      const page = (name: string) => ({
        attachmentId: `${threadId}-${name}-html`,
        title: "Revenue",
        height: 240,
      });
      // Long enough that Antigravity bounds the html the adapter sees.
      const rows = Array.from({ length: 500 }, (_, row) => `<tr><td>Row ${row}</td></tr>`);
      const report = { html: `<table>${rows.join("")}</table>`, title: "Revenue", height: 240 };
      const failed = { ...report, html: "<p>Revenue</p>" };
      const errored = { ...report, html: "<p>Revenue error</p>" };
      const telemetry = {
        html: `<ul>${rows.join("").replaceAll("tr", "li")}</ul>`,
        title: "Telemetry",
        height: 411,
      };
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: toMockAgentEnv({ antigravity: true }),
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // agy_acp_server 1.3/1.4 without a permission prompt: the call is
              // titled "Running <tool>" and completes with the step's summary
              // in place of the MCP result.
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    sessionUpdate === undefined
                      ? Effect.die("the adapter must handle session updates")
                      : sessionUpdate(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );
                  const calls = [
                    ["published", report],
                    ["unpublished", { ...report, html: "<p>Costs</p>" }],
                    ["failed", failed],
                    ["error", errored],
                  ] as const;
                  for (const [toolCallId, rawInput] of calls) {
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("report"));
                  yield* mcpSessions.recordHtmlRender(threadId, failed, page("failed"));
                  yield* mcpSessions.recordHtmlRender(threadId, errored, page("error"));
                  for (const [toolCallId, status] of [
                    ["unpublished", "completed"],
                    ["failed", "failed"],
                    ["published", "completed"],
                    ["published", "completed"],
                  ] as const) {
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status,
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "error",
                    status: "completed",
                    rawOutput: { result: { isError: true, content: [] } },
                  });
                  for (const [name, rawInput] of [
                    ["failed", failed],
                    ["error", errored],
                  ] as const) {
                    const toolCallId = `${name}-retry`;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                    yield* mcpSessions.recordHtmlRender(threadId, rawInput, page(toolCallId));
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: name,
                      status: name === "failed" ? "failed" : "completed",
                      rawOutput:
                        name === "failed"
                          ? "Summary of failed"
                          : { result: { isError: true, content: [] } },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "completed",
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("replacement"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: { htmlRender: page("replacement") },
                  });
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: "Summary of published",
                  });
                  // agy 1.5.8 titles the call with its MCP name and completes without any output.
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "agy-1.5.8",
                    title: "Run mcp_hobotnica_html_render",
                    kind: "other",
                    status: "in_progress",
                    rawInput: { ...telemetry, toolSummary: "Render telemetry" },
                  });
                  yield* mcpSessions.recordHtmlRender(threadId, telemetry, page("agy-1.5.8"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "agy-1.5.8",
                    status: "completed",
                  });
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: threadFixture({
          id: threadId,
          projectId: ProjectId.make("project-antigravity-html-render"),
          title: "Antigravity html_render",
          providerInstanceId: instanceId,
          modelSelection,
          worktreePath: process.cwd(),
          activeProviderThreadId: providerThread.id,
          createdAt: now,
        }),
        threadId,
        runId: RunId.make("run-antigravity-html-render"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-html-render"),
        rootNodeId: NodeId.make("node-antigravity-html-render"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-html-render"),
          text: "chart the revenue",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const tool = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        if (event?.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool") {
          return undefined;
        }
        const item = event.turnItem;
        return {
          status: item.status,
          toolName: item.toolName,
          page: htmlRenderFromToolItem(item),
          output: item.output,
        };
      };

      assert.deepEqual(tool("published"), {
        status: "completed",
        toolName: "hobotnica.html_render",
        page: page("replacement"),
        output: { htmlRender: page("replacement") },
      });
      assert.deepEqual(tool("unpublished"), {
        status: "completed",
        toolName: "hobotnica.html_render",
        page: undefined,
        output: "Summary of unpublished",
      });
      assert.deepEqual(tool("failed"), {
        status: "failed",
        toolName: "hobotnica.html_render",
        page: undefined,
        output: "Summary of failed",
      });
      assert.deepEqual(tool("error"), {
        status: "completed",
        toolName: "hobotnica.html_render",
        page: undefined,
        output: [],
      });
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "published" &&
          event.turnItem.status === "completed"
            ? [htmlRenderFromToolItem(event.turnItem)]
            : [],
        ),
        [page("report"), page("report"), page("replacement"), page("replacement")],
      );
      for (const name of ["failed-retry", "error-retry", "agy-1.5.8"]) {
        assert.deepEqual(tool(name), {
          status: "completed",
          toolName: "hobotnica.html_render",
          page: page(name),
          output: { htmlRender: page(name) },
        });
      }
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, report), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, failed), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, errored), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, telemetry), undefined);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "recovers T3 MCP tool results across omitted outputs, replays, errors, and turn boundaries",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* SecureRandom.SecureRandom;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const mockAgentPath = yield* bundledMockAgentPath;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let promptIndex = 0;
        let turn1Epoch = 0;
        const instanceId = ProviderInstanceId.make("antigravity-mcp-result-test");
        const threadId = ThreadId.make("thread-antigravity-mcp-result");
        const statusUpdate = "### Current Status\n\nAll checks are passing.";
        const inProgressText = "Streamed while running.";
        const lateText = "Confirmed on a later completion.";
        const lateErrorText = "Late explicit error.";
        const unfinishedText = "Still running when turn ended.";
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: toMockAgentEnv({ antigravity: true }),
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () =>
                  Effect.gen(function* () {
                    promptIndex += 1;
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      sessionUpdate === undefined
                        ? Effect.die("the adapter must handle session updates")
                        : sessionUpdate(
                            normalizeAntigravitySessionUpdate({
                              sessionId: "mock-session-1",
                              update,
                            }),
                          );
                    const startTool = (
                      toolCallId: string,
                      toolName: string,
                      rawInput: Record<string, unknown>,
                    ) =>
                      send({
                        sessionUpdate: "tool_call",
                        toolCallId,
                        title: `Run mcp_hobotnica_${toolName}`,
                        kind: "other",
                        status: "in_progress",
                        rawInput,
                      });
                    const updateTool = (
                      toolCallId: string,
                      status: "in_progress" | "completed" | "failed",
                      rawOutput?: unknown,
                    ) =>
                      send({
                        sessionUpdate: "tool_call_update",
                        toolCallId,
                        status,
                        ...(rawOutput === undefined ? {} : { rawOutput }),
                      });
                    const recordSend = (message: string) =>
                      mcpSessions.recordToolResult(
                        threadId,
                        "send_to_user",
                        { message },
                        { sentMessage: message },
                      );

                    if (promptIndex === 2) {
                      // A Turn 1 handler finishing after Turn 1 closed must be rejected by epoch.
                      yield* mcpSessions.recordToolResult(
                        threadId,
                        "send_to_user",
                        { message: unfinishedText },
                        { sentMessage: unfinishedText },
                        { epoch: turn1Epoch },
                      );
                      yield* startTool("turn2-leaked-check", "send_to_user", {
                        message: unfinishedText,
                      });
                      yield* updateTool("turn2-leaked-check", "completed", "Summary of turn 2");
                      return { stopReason: "end_turn" as const };
                    }

                    turn1Epoch = yield* mcpSessions.toolResultEpoch(threadId);

                    // agy 1.5.x adds toolSummary and omits output on completion, then may replay.
                    yield* startTool("send-empty", "send_to_user", {
                      message: statusUpdate,
                      toolSummary: "Send status update",
                    });
                    yield* recordSend(statusUpdate);
                    yield* updateTool("send-empty", "completed");
                    yield* updateTool("send-empty", "in_progress");
                    yield* updateTool("send-empty", "completed", "Summary replay");

                    // Streaming output during in_progress still drains on completion.
                    yield* startTool("send-streaming", "send_to_user", { message: inProgressText });
                    yield* recordSend(inProgressText);
                    yield* updateTool("send-streaming", "in_progress", {
                      sentMessage: inProgressText,
                    });
                    yield* updateTool("send-streaming", "completed", {
                      sentMessage: inProgressText,
                    });
                    yield* startTool("send-streaming-unpublished", "send_to_user", {
                      message: inProgressText,
                    });
                    yield* updateTool("send-streaming-unpublished", "completed");

                    // Explicit MCP error preserves diagnostic content across summary replays.
                    yield* startTool("send-errored", "send_to_user", { message: "Denied" });
                    yield* updateTool("send-errored", "completed", {
                      result: {
                        isError: true,
                        structuredContent: { sentMessage: "Denied" },
                        content: [{ type: "text", text: "Denied by policy" }],
                      },
                    });
                    yield* updateTool("send-errored", "completed", "Summary of denied");

                    // Initial miss -> late explicit success or error still drains its new record.
                    yield* startTool("send-late", "send_to_user", { message: lateText });
                    yield* updateTool("send-late", "completed");
                    yield* recordSend(lateText);
                    yield* updateTool("send-late", "completed", { sentMessage: lateText });
                    yield* startTool("send-late-unpublished", "send_to_user", {
                      message: lateText,
                    });
                    yield* updateTool("send-late-unpublished", "completed");

                    yield* startTool("send-late-error", "send_to_user", { message: lateErrorText });
                    yield* updateTool("send-late-error", "completed");
                    yield* mcpSessions.recordToolResult(
                      threadId,
                      "send_to_user",
                      { message: lateErrorText },
                      { isError: true },
                    );
                    yield* updateTool("send-late-error", "completed", {
                      result: { isError: true, content: [{ type: "text", text: "Denied late" }] },
                    });
                    yield* startTool("send-late-error-sibling", "send_to_user", {
                      message: lateErrorText,
                    });
                    yield* updateTool("send-late-error-sibling", "completed");

                    // Empty-input completion that misses still recovers once a later completion brings arguments,
                    // and replacing arguments on the same call ID re-matches against the new arguments.
                    yield* startTool("send-late-args", "send_to_user", {});
                    yield* recordSend("First args");
                    yield* updateTool("send-late-args", "completed");
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "send-late-args",
                      status: "completed",
                      rawInput: { message: "First args" },
                    });
                    yield* recordSend("Second args");
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "send-late-args",
                      status: "completed",
                      rawInput: { message: "Second args" },
                      rawOutput: "Summary of second",
                    });

                    // Bare failure without reported output must not consume a sibling call's cached result.
                    yield* startTool("send-bare-fail", "send_to_user", { message: "Shared ready" });
                    yield* startTool("send-bare-fail-sibling", "send_to_user", {
                      message: "Shared ready",
                    });
                    yield* recordSend("Shared ready");
                    yield* updateTool("send-bare-fail", "failed");
                    yield* updateTool("send-bare-fail-sibling", "completed");

                    // Unfinished call projected at turn end must not claim or leak to Turn 2.
                    yield* startTool("send-unfinished", "send_to_user", {
                      message: unfinishedText,
                    });
                    yield* recordSend(unfinishedText);

                    return { stopReason: "end_turn" as const };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-mcp-result"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const runTurn = (ordinal: number) =>
          Effect.gen(function* () {
            yield* session.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now,
                ordinal,
                modelSelection,
              }),
            );
            return Array.from(
              yield* session.events.pipe(
                Stream.takeUntil((event) => event.type === "turn.terminal"),
                Stream.runCollect,
              ),
            );
          });
        const turn1Events = yield* runTurn(1);
        const turn2Events = yield* runTurn(2);
        const toolIn = (events: ReadonlyArray<(typeof turn1Events)[number]>, nativeId: string) => {
          const event = events.findLast(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === nativeId,
          );
          return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
            ? event.turnItem
            : undefined;
        };
        const tool = (nativeId: string) => toolIn(turn1Events, nativeId);

        const sendEmptyUpdates = turn1Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "send-empty" &&
          event.turnItem.status === "completed"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          sendEmptyUpdates.map((update) => sentMessageFromToolItem(update)),
          [statusUpdate, statusUpdate],
        );
        assert.strictEqual(sentMessageFromToolItem(tool("send-streaming")!), inProgressText);
        assert.strictEqual(sentMessageFromToolItem(tool("send-streaming-unpublished")!), undefined);
        const erroredUpdates = turn1Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "send-errored" &&
          event.turnItem.status === "completed"
            ? [event.turnItem]
            : [],
        );
        assert.strictEqual(erroredUpdates.length, 2);
        for (const update of erroredUpdates) {
          assert.strictEqual(compactDynamicToolOutput(update.output)?.isError, true);
          assert.include(JSON.stringify(update.output), "Denied by policy");
          assert.strictEqual(sentMessageFromToolItem(update), undefined);
        }
        assert.strictEqual(sentMessageFromToolItem(tool("send-late")!), lateText);
        assert.strictEqual(sentMessageFromToolItem(tool("send-late-unpublished")!), undefined);
        const lateErrorSibling = tool("send-late-error-sibling");
        assert.isDefined(lateErrorSibling);
        assert.strictEqual(lateErrorSibling.status, "completed");
        assert.strictEqual(lateErrorSibling.output, undefined);
        assert.strictEqual(sentMessageFromToolItem(tool("send-late-args")!), "Second args");
        assert.strictEqual(
          sentMessageFromToolItem(tool("send-bare-fail-sibling")!),
          "Shared ready",
        );
        assert.strictEqual(sentMessageFromToolItem(tool("send-unfinished")!), undefined);
        assert.strictEqual(
          sentMessageFromToolItem(toolIn(turn2Events, "turn2-leaked-check")!),
          undefined,
        );
        // preview_recording is no longer offered; its historical rows still resolve.
        const historical = {
          toolName: "hobotnica.preview_recording_stop",
          output: { id: `${threadId}-rec-1` },
        };
        assert.strictEqual(previewRecordingIdFromToolItem(historical), `${threadId}-rec-1`);
        assert.strictEqual(
          resolveHobotnicaMcpToolDefinition(historical.toolName)?.labels[2],
          "Stopped",
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 update_steps checklist", () => {
  it.effect("shows agy's update_steps calls as the thread's task list, not tool rows", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-update-steps-test");
      const threadId = ThreadId.make("thread-antigravity-update-steps");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: toMockAgentEnv({ antigravity: true }),
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // agy 1.5.15/1.5.16 report the checklist only as tool calls, never as ACP `plan`.
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    sessionUpdate === undefined
                      ? Effect.die("the adapter must handle session updates")
                      : sessionUpdate(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );
                  const calls = [
                    [
                      { title: "Create a.txt", status: "in_progress" },
                      { title: "Create b.txt", status: "pending" },
                      { title: "Skip c.txt", status: "skipped" },
                      { title: "Check d.txt", status: "failed" },
                    ],
                    [
                      { title: "Create a.txt", status: "done" },
                      { title: "Create b.txt", status: "in_progress" },
                      { title: "Skip c.txt", status: "skipped" },
                      { title: "Check d.txt", status: "failed" },
                    ],
                  ];
                  for (const [index, steps] of calls.entries()) {
                    const toolCallId = `update-steps-${index + 1}`;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Run update_steps",
                      kind: "other",
                      status: "in_progress",
                      rawInput: { steps },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "completed",
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-update-steps"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: threadFixture({
          id: threadId,
          projectId: ProjectId.make("project-antigravity-update-steps"),
          title: "Antigravity update_steps",
          providerInstanceId: instanceId,
          modelSelection,
          worktreePath: process.cwd(),
          activeProviderThreadId: providerThread.id,
          createdAt: now,
        }),
        threadId,
        runId: RunId.make("run-antigravity-update-steps"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-update-steps"),
        rootNodeId: NodeId.make("node-antigravity-update-steps"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-update-steps"),
          text: "create a.txt and b.txt",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );

      const toolRows = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? [event.turnItem.toolName]
          : [],
      );
      assert.deepEqual(toolRows, []);
      const plans = events.flatMap((event) =>
        event.type === "plan.updated" && event.plan.kind === "todo_list"
          ? [event.plan.steps.map((step) => [step.text, step.status])]
          : [],
      );
      assert.deepEqual(plans.at(-1), [
        ["Create a.txt", "completed"],
        ["Create b.txt", "running"],
        ["Skip c.txt", "skipped"],
        ["Check d.txt", "failed"],
      ]);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 failed edits", () => {
  // Frames as agy 1.5.21 sent them for an `edit_file` whose Target was not in the file.
  it.effect.each([false, true])(
    "keeps the error on a failed edit with repeated content %s",
    (repeated) =>
      Effect.gen(function* () {
        const error =
          "target content not found in the file; the Target must exactly match existing file text, including whitespace";
        const edit = {
          toolCallId: "call_failed_edit",
          kind: "edit",
          title: "File example.py",
          locations: [{ path: "/project/example.py" }],
          rawInput: {
            Path: "/project/example.py",
            Replacement: 'return "bye"',
            Target: 'return "goodbye"',
          },
        } as const;
        const { usage, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...edit, status: "in_progress" },
              {
                sessionUpdate: "tool_call_update",
                ...edit,
                status: "failed",
                rawOutput: error,
                ...(repeated
                  ? {
                      content: [
                        { type: "content", content: { type: "text", text: error } },
                      ] as const,
                    }
                  : {}),
              },
            ],
          });
        yield* startTurn(1, false);
        const events = [...(yield* throughPromptSettled)];
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        events.push(...(yield* until((event) => event.type === "turn.terminal")));
        const failedEdit = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call_failed_edit",
        );
        assert.isTrue(failedEdit?.type === "turn_item.updated");
        const item = failedEdit?.type === "turn_item.updated" ? failedEdit.turnItem : undefined;
        assert.equal(item?.type, "file_change");
        assert.equal(item?.status, "failed");
        assert.equal(item?.type === "file_change" ? item.diffStr : undefined, error);
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 command exits", () => {
  it.effect("records a completed run_command with a nonzero exit code as failed", () =>
    Effect.gen(function* () {
      const shell = {
        toolCallId: "call_nonzero_cmd",
        kind: "execute",
        title: "Running vp test",
        rawInput: { CommandLine: "vp test" },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...shell, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...shell,
              status: "completed",
              rawOutput: { output: "1 test failed", exit_code: 1 },
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));

      const lastNode = events.findLast(
        (event) =>
          event.type === "node.updated" && event.node.nativeItemRef?.nativeId === shell.toolCallId,
      );
      assert.equal(lastNode?.type === "node.updated" ? lastNode.node.status : undefined, "failed");

      const lastItem = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === shell.toolCallId,
      );
      assert.isTrue(lastItem?.type === "turn_item.updated");
      const item = lastItem?.type === "turn_item.updated" ? lastItem.turnItem : undefined;
      assert.equal(item?.type, "command_execution");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "command_execution" ? item.exitCode : undefined, 1);

      const terminal = events.findLast((event) => event.type === "turn.terminal");
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
    }).pipe(Effect.provide(layerSession)),
  );
});
