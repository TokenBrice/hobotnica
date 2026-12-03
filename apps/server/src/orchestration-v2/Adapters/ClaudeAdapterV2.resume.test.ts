// @effect-diagnostics nodeBuiltinImport:off -- workflow fixtures use files and the fake Claude CLI uses Node streams
import * as NodePath from "node:path";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  MessageId,
  NodeId,
  OrchestrationV2ProviderThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { formatClaudeResumeCompactionQuestion } from "@hobotnica/shared/claudeCompaction";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import {
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQueryOptions,
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkSessionForkInput,
  claudeHistoryEndsOnFailedRequest,
  claudeResumeSessionAt,
  layerQueryRunner,
} from "./claudeQueryRunner.ts";
import { CLAUDE_DEFAULT_INSTANCE_ID, CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeConversationNotFoundError,
} from "./claudeQueryErrors.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { providerThreadFixture, threadFixture } from "../testkit/OrchestrationBuilders.ts";
import {
  DEFAULT_CLAUDE_SETTINGS,
  CLAUDE_TEST_MODEL_SELECTION,
  CLAUDE_TEST_RUNTIME_POLICY,
  makeClaudeTestTurnInput,
  WAKE_NATIVE_SESSION,
  WAKE_ASSISTANT_TEXT,
  claudeSdkFrame,
  wakeTaskStarted,
  makeAssistantTextFrame,
  makeAssistantErrorFrame,
  makeResultFrame,
  turnOneResult,
  wakeAssistant,
  wakeTurnInit,
  wakeResult,
  makeChangeSignal,
  makeWakeHarnessWithOptions,
  makeWakeHarness,
  lastProviderTurn,
  usageSnapshotFrame,
  zeroUsage,
  providerThreadRosterEvents,
  scheduleWakeupFrames,
  openAdapterWhoseFirstQueryEndsBeforeItsFirstFrame,
} from "./ClaudeAdapterV2.testkit.ts";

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

describe("ClaudeAdapterV2 native resume history", () => {
  const entry = (uuid: string, type: string, content: unknown) => ({
    uuid,
    type,
    message: { content },
  });
  const prompt = entry("prompt", "user", "Run the task");
  const completed = entry("completed-tool", "user", [
    { type: "tool_result", tool_use_id: "done", content: "Saved", is_error: false },
  ]);
  const call = entry("call", "assistant", [
    { type: "tool_use", id: "pending", name: "Bash", input: {} },
  ]);
  const interrupted = entry("stopped-tool", "user", [
    {
      type: "tool_result",
      tool_use_id: "pending",
      content: "The user doesn't want to proceed with this tool use. STOP",
      is_error: true,
    },
  ]);
  it.each([
    {
      name: "an interrupted reply",
      messages: [
        prompt,
        entry("reply", "assistant", "Partial response"),
        entry("stop", "user", [{ type: "text", text: "[Request interrupted by user]" }]),
      ],
      head: "reply",
    },
    {
      name: "an interrupted tool after completed work",
      messages: [
        prompt,
        completed,
        call,
        interrupted,
        entry("stop", "user", "[Request interrupted by user for tool use]"),
      ],
      head: "call",
    },
    {
      name: "an interrupted request before any reply",
      messages: [prompt, entry("stop", "user", "[Request interrupted by user]")],
      head: "prompt",
    },
    {
      name: "completed tool results",
      messages: [prompt, completed, entry("stop", "user", "[Request interrupted by user]")],
      head: "completed-tool",
    },
    { name: "an explicit refusal", messages: [prompt, call, interrupted], head: undefined },
    {
      name: "ordinary conversation text",
      messages: [prompt, entry("reply", "assistant", "Continue where you left off.")],
      head: undefined,
    },
  ])("selects the native history head for $name", ({ messages, head }) => {
    assert.equal(claudeResumeSessionAt(messages), head);
  });

  it("recognizes history that ends on a failed request", () => {
    const failed = {
      uuid: "failed",
      type: "assistant",
      message: { content: "API Error: Request rejected (429)", model: "<synthetic>" },
    };
    assert.isTrue(claudeHistoryEndsOnFailedRequest([prompt, failed]));
    assert.isFalse(
      claudeHistoryEndsOnFailedRequest([
        prompt,
        entry("stop", "user", "[Request interrupted by user]"),
      ]),
    );
    assert.isFalse(claudeHistoryEndsOnFailedRequest([prompt, entry("reply", "assistant", "Done")]));
  });
});

describe("ClaudeAdapterV2 resumeThread", () => {
  it.effect("fails for a transcript without messages so a fresh session replaces it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-empty-session-",
        });
        const projectDir = path.join(configDir, "projects", "-workspace");
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(projectDir, "native-thread-empty.jsonl"),
          [
            `{"type":"last-prompt","lastPrompt":"hello","sessionId":"native-thread-empty"}`,
            `{"type":"atis-latch","atis":"","sessionId":"native-thread-empty"}`,
            `{"type":"cost-state","sessionId":"native-thread-empty","totalCostUSD":0}`,
            "",
          ].join("\n"),
        );
        yield* fileSystem.writeFileString(
          path.join(projectDir, "native-thread-saved.jsonl"),
          `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"native-thread-saved"}\n`,
        );
        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: { CLAUDE_CONFIG_DIR: configDir },
          attachmentsDir: configDir,
          fileSystem,
          path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          queryRunner: {
            allocateSessionId: Effect.succeed("native-thread-empty"),
            open: () => Effect.die("unused"),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const threadId = ThreadId.make("thread-claude-empty-session");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-empty-session"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });

        const error = yield* Effect.flip(runtime.resumeThread({ providerThread }));
        assert.equal(error._tag, "ProviderAdapterResumeThreadError");

        const saved = yield* runtime.resumeThread({
          providerThread: {
            ...providerThread,
            nativeThreadRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: "native-thread-saved",
              strength: "strong",
            },
          },
        });
        assert.equal(saved.nativeThreadRef?.nativeId, "native-thread-saved");

        const missing = yield* runtime.resumeThread({
          providerThread: {
            ...providerThread,
            nativeThreadRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: "native-thread-missing",
              strength: "strong",
            },
          },
        });
        assert.equal(missing.nativeThreadRef?.nativeId, "native-thread-missing");

        // An imported session's history lives only in its transcript.
        const missingImport = yield* Effect.flip(
          runtime.resumeThread({
            providerThread: { ...missing, id: providerThread.id },
            importedNativeSession: true,
          }),
        );
        assert.equal(missingImport._tag, "ProviderAdapterResumeThreadError");
      }),
    ).pipe(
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

describe("ClaudeAdapterV2 resume compaction", () => {
  it.effect("resolves and cancels the SDK resume dialog through structured runtime input", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-resume-",
      });
      let openedOptions: ClaudeAgentSdkQueryOptions | undefined;
      const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CLAUDE_SETTINGS,
        environment: {},
        attachmentsDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator,
        queryRunner: {
          allocateSessionId: Effect.succeed("native-thread-claude-resume"),
          open: (input) =>
            Effect.sync(() => {
              openedOptions = input.options;
              return {
                messages: Stream.never,
                offer: () => Effect.void,
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                renameSession: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                mcpServerStatus: Effect.succeed([]),
                readMcpResource: () => Effect.die("unexpected MCP resource read"),
                callMcpTool: () => Effect.die("unexpected MCP tool call"),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                listPermissionRules: Effect.die("unexpected permission rules read"),
                stopTask: () => Effect.void,
                interrupt: Effect.void,
                close: Effect.void,
              };
            }),
          forkSession: () => Effect.die("unused"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const threadId = ThreadId.make("thread-claude-resume");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-resume"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-resume"),
          text: "continue",
          attachments: [],
        }),
      );
      const callback = openedOptions?.onUserDialog;
      assert.isFunction(callback);
      const canUseTool = openedOptions?.canUseTool;
      assert.isFunction(canUseTool);
      const shellSafetyReason =
        "Dangerous rm operation not ruled out — the shell may read this command differently than it was parsed";
      for (const [safetyIndex, { askRule, reason }] of [
        { askRule: false, reason: shellSafetyReason },
        { askRule: true, reason: shellSafetyReason },
        {
          askRule: false,
          reason:
            "Dangerous rm operation on possibly-empty variable path: $TARGET\nUse a literal absolute path instead.",
        },
        { askRule: false, reason: "This shell -c script runs rm and could not be checked" },
        { askRule: false, reason: "A permission rule denies a command in this shell -c script" },
        {
          askRule: false,
          reason:
            "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal. Read the command, and don't go ahead if you can't tell what it does.",
        },
      ].entries()) {
        const safetyRequest = yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "runtime_request.updated"),
          Stream.runHead,
          Effect.forkScoped,
        );
        const safetySignal = yield* Effect.abortSignal;
        const safetyDecision = yield* Effect.promise(() =>
          canUseTool!(
            "Bash",
            { command: "for pair in a b; do echo $pair; done" },
            {
              signal: safetySignal,
              toolUseID: `tool-shell-safety-${safetyIndex}`,
              requestId: `request-shell-safety-${safetyIndex}`,
              decisionReason: `\u001b[33m${reason}\u001b[39m`,
              suppressAlwaysAllowRule: true,
              ...(askRule
                ? {
                    matchedAskRule: {
                      source: "userSettings" as const,
                      toolName: "Bash",
                      ruleContent: "*",
                    },
                  }
                : {}),
            },
          ),
        ).pipe(Effect.forkScoped);
        const safety = yield* Effect.raceFirst(
          Fiber.join(safetyDecision).pipe(
            Effect.map((result) => ({ type: "decision", result }) as const),
          ),
          Fiber.join(safetyRequest).pipe(
            Effect.map((event) => ({ type: "approval", event }) as const),
          ),
        );
        assert.equal(safety.type, askRule ? "approval" : "decision");
        if (safety.type === "decision") {
          assert.equal(safety.result?.behavior, "deny");
          if (safety.result?.behavior === "deny") {
            assert.include(safety.result.message, reason);
            assert.notInclude(safety.result.message, "\u001b[");
          }
        } else if (
          Option.isSome(safety.event) &&
          safety.event.value.type === "runtime_request.updated"
        ) {
          yield* runtime.respondToRuntimeRequest({
            requestId: safety.event.value.runtimeRequest.id,
            decision: "decline",
          });
          assert.equal((yield* Fiber.join(safetyDecision))?.behavior, "deny");
        }
        yield* Fiber.interrupt(safetyRequest);
      }
      const longQuestion = `Choose a deployment target: ${"region ".repeat(80)}`;
      const questionRequestEvent = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "runtime_request.updated"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const questionResult = yield* Effect.promise(() =>
        canUseTool!(
          "AskUserQuestion",
          {
            questions: [
              {
                header: "Target",
                question: longQuestion,
                options: [
                  { label: "Production", description: "Deploy to production." },
                  { label: "Staging", description: "Deploy to staging." },
                ],
                multiSelect: true,
              },
            ],
          },
          {
            signal: new AbortController().signal,
            toolUseID: "tool-question-full-access",
            requestId: "request-question-full-access",
          },
        ),
      ).pipe(Effect.forkScoped);
      const questionEvent = yield* Fiber.join(questionRequestEvent);
      assert.isTrue(Option.isSome(questionEvent));
      if (Option.isNone(questionEvent) || questionEvent.value.type !== "runtime_request.updated") {
        return;
      }
      yield* runtime.respondToRuntimeRequest({
        requestId: questionEvent.value.runtimeRequest.id,
        answers: { [longQuestion]: ["Production", "Staging"] },
      });
      assert.deepEqual(yield* Fiber.join(questionResult), {
        behavior: "allow",
        updatedInput: {
          questions: [
            {
              header: "Target",
              question: longQuestion,
              options: [
                { label: "Production", description: "Deploy to production." },
                { label: "Staging", description: "Deploy to staging." },
              ],
              multiSelect: true,
            },
          ],
          answers: { [longQuestion]: "Production, Staging" },
        },
        toolUseID: "tool-question-full-access",
      });
      const longPlan = `# Deployment plan\n\n${"Validate every region before promotion.\n".repeat(120)}`;
      const proposedPlanEvent = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "plan.updated"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const exitPlanResult = yield* Effect.promise(() =>
        canUseTool!(
          "ExitPlanMode",
          { plan: longPlan },
          {
            signal: new AbortController().signal,
            toolUseID: "tool-exit-plan-full-access",
            requestId: "request-exit-plan-full-access",
          },
        ),
      );
      assert.deepEqual(exitPlanResult, {
        behavior: "deny",
        message:
          "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
        toolUseID: "tool-exit-plan-full-access",
      });
      const planEvent = yield* Fiber.join(proposedPlanEvent);
      assert.isTrue(Option.isSome(planEvent));
      if (Option.isSome(planEvent) && planEvent.value.type === "plan.updated") {
        assert.equal(planEvent.value.plan.kind, "proposed_plan");
        if (planEvent.value.plan.kind === "proposed_plan") {
          assert.equal(planEvent.value.plan.markdown, longPlan.trim());
        }
      }
      const requestEvent = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "runtime_request.updated"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const signal = yield* Effect.abortSignal;
      const dialog = yield* Effect.promise(() =>
        callback!(
          {
            dialogKind: "resume_return",
            payload: { sessionAgeMinutes: 90, estimatedTokens: 120000 },
          },
          { signal, requestId: "dialog-resume-1" },
        ),
      ).pipe(Effect.forkScoped);
      const event = yield* Fiber.join(requestEvent);
      assert.isTrue(Option.isSome(event));
      if (Option.isNone(event) || event.value.type !== "runtime_request.updated") return;
      const question = formatClaudeResumeCompactionQuestion({
        ageMinutes: 90,
        estimatedTokens: 120000,
      });
      yield* runtime.respondToRuntimeRequest({
        requestId: event.value.runtimeRequest.id,
        answers: { [question]: "Compact and continue" },
      });
      assert.deepEqual(yield* Fiber.join(dialog), { behavior: "completed", result: "compact" });

      assert.deepEqual(
        yield* Effect.promise(() =>
          callback!(
            {
              dialogKind: "resume_return",
              payload: { sessionAgeMinutes: 90, estimatedTokens: 120000 },
            },
            { signal: AbortSignal.abort(), requestId: "dialog-resume-2" },
          ),
        ),
        { behavior: "cancelled" },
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
});

describe("ClaudeAdapterV2 native fork", () => {
  it.effect("forks a session from its original directory after the workspace root changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-v2-fork-attachments-",
      });
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-root-change-",
      });
      const sourceSessionId = "11111111-1111-4111-8111-111111111111";
      const sourceCursor = "aaaaaaaa-0000-4000-8000-000000000002";
      const projectDir = NodePath.join(configDir, "projects", "-old-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const entry = (uuid: string, parentUuid: string | null, message: unknown) => ({
        type: parentUuid === null ? "user" : "assistant",
        uuid,
        parentUuid,
        sessionId: sourceSessionId,
        cwd: "/old-workspace",
        isSidechain: false,
        timestamp: "2026-10-01T00:00:00.000Z",
        message,
      });
      yield* fileSystem.writeFileString(
        NodePath.join(projectDir, `${sourceSessionId}.jsonl`),
        [
          entry("aaaaaaaa-0000-4000-8000-000000000001", null, { role: "user", content: "hello" }),
          entry(sourceCursor, "aaaaaaaa-0000-4000-8000-000000000001", {
            role: "assistant",
            content: [{ type: "text", text: "inherited answer" }],
          }),
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
      );
      const realRunner = yield* ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          layerQueryRunner.pipe(
            Layer.provide(
              Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, {
                native: undefined,
                canonical: undefined,
              }),
            ),
          ),
        ),
      );
      const openedQueries: Array<ClaudeAgentSdkQueryOpenInput> = [];
      const forkCalls: Array<ClaudeAgentSdkSessionForkInput> = [];
      const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CLAUDE_SETTINGS,
        environment: { CLAUDE_CONFIG_DIR: configDir },
        attachmentsDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator,
        queryRunner: {
          allocateSessionId: Effect.succeed(sourceSessionId),
          open: (input) =>
            Effect.sync(() => {
              openedQueries.push(input);
              return {
                messages: Stream.never,
                offer: () => Effect.void,
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                renameSession: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                mcpServerStatus: Effect.succeed([]),
                readMcpResource: () => Effect.die("unexpected MCP resource read"),
                callMcpTool: () => Effect.die("unexpected MCP tool call"),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                listPermissionRules: Effect.die("unexpected permission rules read"),
                stopTask: () => Effect.void,
                interrupt: Effect.void,
                close: Effect.void,
              };
            }),
          forkSession: (input) =>
            Effect.gen(function* () {
              forkCalls.push(input);
              return yield* realRunner.forkSession(input);
            }),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const providerSessionId = ProviderSessionId.make("provider-session-claude-fork");
      const sourceThreadId = ThreadId.make("thread-claude-fork-source");
      const targetThreadId = ThreadId.make("thread-claude-fork-target");
      const runtime = yield* adapter.openSession({
        threadId: sourceThreadId,
        providerSessionId,
        modelSelection: {
          instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
          model: "claude-sonnet-4-6",
        },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
        }),
      });
      const sourceProviderThread = yield* runtime.ensureThread({
        threadId: sourceThreadId,
        modelSelection: {
          instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
          model: "claude-sonnet-4-6",
        },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
        }),
      });
      const now = yield* DateTime.now;
      const providerTurnId = ProviderTurnId.make("provider-turn-claude-source");
      const forkedProviderThread = yield* runtime.forkThread({
        sourceProviderThread,
        sourceProviderTurns: [
          {
            id: providerTurnId,
            providerThreadId: sourceProviderThread.id,
            nodeId: NodeId.make("node-claude-source"),
            runAttemptId: RunAttemptId.make("run-attempt-claude-source"),
            nativeTurnRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: sourceCursor,
              strength: "weak",
            },
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        ],
        providerTurnId,
        targetThreadId,
      });

      assert.deepEqual(forkCalls, [
        {
          sessionId: sourceSessionId,
          options: {
            upToMessageId: sourceCursor,
          },
          environment: { CLAUDE_CONFIG_DIR: configDir },
          threadId: targetThreadId,
          providerSessionId,
        },
      ]);
      const forkedSessionId = forkedProviderThread.nativeThreadRef?.nativeId;
      assert.isString(forkedSessionId);
      assert.notEqual(forkedSessionId, sourceSessionId);
      const forkedTranscript = yield* fileSystem.readFileString(
        NodePath.join(projectDir, `${forkedSessionId}.jsonl`),
      );
      assert.include(forkedTranscript, "inherited answer");
      assert.equal(forkedProviderThread.forkedFrom?.providerThreadId, sourceProviderThread.id);
      assert.equal(forkedProviderThread.forkedFrom?.providerTurnId, providerTurnId);

      yield* runtime.startTurn({
        appThread: threadFixture({
          id: targetThreadId,
          projectId: ProjectId.make("project-claude-fork-target"),
          title: "Claude fork target",
          providerInstanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
          modelSelection: {
            instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
            model: "claude-sonnet-4-6",
          },
          activeProviderThreadId: forkedProviderThread.id,
          lineage: {
            parentThreadId: sourceThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          createdAt: now,
        }),
        threadId: targetThreadId,
        runId: RunId.make("run-claude-fork-target"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("run-attempt-claude-fork-target"),
        rootNodeId: NodeId.make("node-claude-fork-target-root"),
        providerThread: forkedProviderThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-claude-fork-target"),
          text: "Respond with fork ok",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
          model: "claude-sonnet-4-6",
        },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
        }),
      });

      assert.equal(openedQueries[0]?.options.resume, forkedSessionId);
      assert.equal(openedQueries[0]?.options.sessionId, undefined);
      assert.equal(openedQueries[0]?.options.cwd, NodePath.resolve("/workspace"));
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
});

describe("ClaudeAdapterV2 native session identity", () => {
  const openTurnWithOrdinal = (
    providerTurnOrdinal: number,
    nativeThreadHasTurns?: boolean,
    importedNativeThreadId?: string,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-v2-session-identity-",
        });
        if (importedNativeThreadId !== undefined) {
          // An unreadable copy in another project must not hide the readable one.
          yield* fileSystem.makeDirectory(
            path.join(attachmentsDir, "projects", "-other", `${importedNativeThreadId}.jsonl`),
            { recursive: true },
          );
          const projectDir = path.join(attachmentsDir, "projects", "-workspace");
          yield* fileSystem.makeDirectory(projectDir, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(projectDir, `${importedNativeThreadId}.jsonl`),
            `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${importedNativeThreadId}"}\n`,
          );
        }
        const openedQueries: Array<ClaudeAgentSdkQueryOpenInput> = [];
        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: { CLAUDE_CONFIG_DIR: attachmentsDir },
          attachmentsDir,
          fileSystem,
          path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          queryRunner: {
            allocateSessionId: Effect.succeed("native-session-identity"),
            open: (input) =>
              Effect.sync(() => {
                openedQueries.push(input);
                return {
                  messages: Stream.never,
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
            forkSession: () => Effect.die("unused forkSession"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const threadId = ThreadId.make("thread-claude-session-identity");
        const providerSessionId = ProviderSessionId.make("provider-session-claude-identity");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const now = yield* DateTime.now;
        // Mirrors the provider thread a session import records: a strong native
        // ref with no conversation head and no provider turns.
        const providerThread =
          importedNativeThreadId === undefined
            ? yield* runtime.ensureThread({
                threadId,
                modelSelection: CLAUDE_TEST_MODEL_SELECTION,
                runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
              })
            : yield* runtime.resumeThread({
                threadId,
                modelSelection: CLAUDE_TEST_MODEL_SELECTION,
                runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
                providerThread: providerThreadFixture({
                  id: idAllocator.derive.providerThread({
                    driver: CLAUDE_PROVIDER,
                    providerInstanceId: CLAUDE_DEFAULT_INSTANCE_ID,
                    nativeThreadId: importedNativeThreadId,
                  }),
                  driver: CLAUDE_PROVIDER,
                  providerInstanceId: CLAUDE_DEFAULT_INSTANCE_ID,
                  appThreadId: threadId,
                  nativeThreadRef: {
                    driver: CLAUDE_PROVIDER,
                    nativeId: importedNativeThreadId,
                    strength: "strong",
                  },
                  status: "not_loaded",
                  contextUsage: null,
                  nativeMetadata: null,
                  goal: null,
                  createdAt: now,
                }),
              });
        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: RunAttemptId.make("run-attempt-claude-session-identity"),
            text: "Respond with identity ok",
            attachments: [],
            providerTurnOrdinal,
            ...(nativeThreadHasTurns === undefined ? {} : { nativeThreadHasTurns }),
          }),
        );
        return openedQueries;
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

  it.effect(
    "resumes the native session on a fresh session instance when prior provider turns exist",
    () =>
      Effect.gen(function* () {
        const openedQueries = yield* openTurnWithOrdinal(2);
        assert.equal(openedQueries.length, 1);
        assert.equal(openedQueries[0]?.options.resume, "native-session-identity");
        assert.equal(openedQueries[0]?.options.sessionId, undefined);
        assert.equal(openedQueries[0]?.options.title, "Claude attachment test");
      }),
  );

  it.effect("creates a fresh native session despite earlier provider-thread turns", () =>
    Effect.gen(function* () {
      const openedQueries = yield* openTurnWithOrdinal(4, false);
      assert.equal(openedQueries[0]?.options.sessionId, "native-session-identity");
      assert.equal(openedQueries[0]?.options.resume, undefined);
      assert.equal(openedQueries[0]?.options.title, "Claude attachment test");
    }),
  );

  it.effect("resumes an imported native session on its first T3 turn", () =>
    Effect.gen(function* () {
      const openedQueries = yield* openTurnWithOrdinal(1, false, "imported-native-session");
      assert.equal(openedQueries.length, 1);
      assert.equal(openedQueries[0]?.options.resume, "imported-native-session");
      assert.equal(openedQueries[0]?.options.sessionId, undefined);
    }),
  );
});

describe("ClaudeAdapterV2 background wake turns", () => {
  describe("ClaudeAdapterV2 session title sync", () => {
    type TitleSyncHarness = Effect.Success<ReturnType<typeof makeWakeHarnessWithOptions>>;
    const startTurn = Effect.fnUntraced(function* (
      harness: TitleSyncHarness,
      title: string,
      ordinal: number,
      nativeThreadHasTurns?: boolean,
      runtimeOverride?: TitleSyncHarness["runtime"],
      providerThreadOverride?: OrchestrationV2ProviderThread,
    ) {
      const runtime = runtimeOverride ?? harness.runtime;
      const providerThread = providerThreadOverride ?? harness.providerThread;
      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-title-sync-${ordinal}`),
          providerTurnOrdinal: ordinal,
          title,
          text: "What is the sentinel?",
          attachments: [],
          ...(nativeThreadHasTurns === undefined ? {} : { nativeThreadHasTurns }),
        }),
      );
    });
    const finishTurn = Effect.fnUntraced(function* (harness: TitleSyncHarness, ordinal: number) {
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: `title-result-${ordinal}`, result: "Done." }),
      );
      yield* Queue.take(harness.terminalReceipts);
    });

    it.effect("renames the native session only when the thread title changed", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions();
        yield* startTurn(harness, "First title", 1);
        assert.deepEqual(harness.renameCalls, []);
        yield* finishTurn(harness, 1);

        yield* startTurn(harness, "First title", 2);
        assert.deepEqual(harness.renameCalls, []);
        yield* finishTurn(harness, 2);

        yield* startTurn(harness, "Renamed title", 3);
        assert.deepEqual(harness.renameCalls, ["Renamed title"]);
        yield* finishTurn(harness, 3);

        yield* startTurn(harness, "Renamed title", 4);
        assert.deepEqual(harness.renameCalls, ["Renamed title"]);
        yield* finishTurn(harness, 4);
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

    it.effect("a native /rename retitles the thread without renaming it back", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions();
        yield* startTurn(harness, "First title", 1);
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "session_title_changed",
            title: "Native title",
            uuid: "title-changed-1",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* harness.offerAndWait({
          ...makeResultFrame({
            uuid: "title-result-1",
            result: "Session renamed to: Native title",
            numTurns: 0,
          }),
          local_command: "rename",
        } as SDKMessage);
        yield* Queue.take(harness.terminalReceipts);
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "app_thread.created" ? [event.appThread.title] : [],
          ),
          ["Native title"],
        );

        yield* startTurn(harness, "Native title", 2);
        assert.deepEqual(harness.renameCalls, []);
        yield* finishTurn(harness, 2);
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

    it.effect("renames a resumed session whose stored title is stale", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions();
        yield* startTurn(harness, "First title", 1, true);
        assert.deepEqual(harness.renameCalls, ["First title"]);
        yield* finishTurn(harness, 1);

        yield* startTurn(harness, "First title", 2, true);
        assert.deepEqual(harness.renameCalls, ["First title"]);
        yield* finishTurn(harness, 2);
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

    it.effect(
      "a rename blocked past the deadline still offers the prompt and retries next turn",
      () =>
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          let attempts = 0;
          const harness = yield* makeWakeHarnessWithOptions({
            renameSession: () =>
              ++attempts === 1
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
          });
          const firstTurn = yield* Effect.forkScoped(startTurn(harness, "First title", 1, true));
          yield* Deferred.await(entered);
          yield* TestClock.adjust("10 seconds");
          yield* Fiber.join(firstTurn);
          assert.deepEqual(harness.renameCalls, ["First title"]);
          assert.equal(harness.offeredMessages.length, 1);
          assert.equal(attempts, 1);

          yield* finishTurn(harness, 1);
          assert.deepEqual(harness.renameCalls, ["First title"]);

          yield* startTurn(harness, "First title", 2, true);
          assert.deepEqual(harness.renameCalls, ["First title", "First title"]);
          assert.equal(attempts, 2);
          yield* finishTurn(harness, 2);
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

    it.effect("renames when reverting to an earlier title after a failed or timed out update", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          renameSession: (title) =>
            title === "Title B"
              ? Effect.fail(
                  new ClaudeAgentSdkQueryRunnerError({
                    method: "renameSession",
                    cause: new Error("timed out or refused"),
                  }),
                )
              : Effect.void,
        });
        yield* startTurn(harness, "Title A", 1, true);
        yield* finishTurn(harness, 1);
        assert.deepEqual(harness.renameCalls, ["Title A"]);

        yield* startTurn(harness, "Title B", 2, true);
        yield* finishTurn(harness, 2);
        assert.deepEqual(harness.renameCalls, ["Title A", "Title B"]);

        yield* startTurn(harness, "Title A", 3, true);
        yield* finishTurn(harness, 3);
        assert.deepEqual(harness.renameCalls, ["Title A", "Title B", "Title A"]);

        yield* startTurn(harness, "Title A", 4, true);
        yield* finishTurn(harness, 4);
        assert.deepEqual(harness.renameCalls, ["Title A", "Title B", "Title A"]);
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

    it.effect(
      "preserves the last-applied title across provider-session recreation so a native /rename survives",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeWakeHarnessWithOptions({ freshQueueOnReopen: true });
          yield* startTurn(harness, "First title", 1);
          assert.deepEqual(harness.renameCalls, []);
          yield* finishTurn(harness, 1);

          const lastEvent = harness.events.findLast(
            (
              e,
            ): e is Extract<
              ProviderAdapter.ProviderAdapterV2Event,
              { type: "provider_thread.updated" }
            > => e.type === "provider_thread.updated",
          );
          assert.equal(lastEvent?.providerThread.nativeMetadata?.title, "First title");
          const threadAfterTurn1 = lastEvent!.providerThread;

          const runtime2 = yield* harness.adapter.openSession({
            threadId: harness.threadId,
            providerSessionId: ProviderSessionId.make("provider-session-claude-wake-2"),
            modelSelection: CLAUDE_TEST_MODEL_SELECTION,
            runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
          });
          yield* runtime2.events.pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                harness.events.push(event);
                if (event.type === "turn.terminal") {
                  yield* Queue.offer(harness.terminalReceipts, event);
                }
              }),
            ),
            Effect.forkScoped,
          );
          const resumedThread = yield* runtime2.resumeThread({
            providerThread: threadAfterTurn1,
          });
          assert.equal(resumedThread.nativeMetadata?.title, "First title");

          yield* startTurn(harness, "First title", 2, true, runtime2, resumedThread);
          assert.deepEqual(harness.renameCalls, []);
          yield* finishTurn(harness, 2);

          yield* startTurn(harness, "Second title", 3, true, runtime2, resumedThread);
          assert.deepEqual(harness.renameCalls, ["Second title"]);
          yield* finishTurn(harness, 3);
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
  });

  it.effect.each([false, true])(
    "resumes a stopped query with empty SDK content and a fresh native process, buffered: %s",
    (buffered) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          freshQueueOnReopen: true,
          close: (queue) => Queue.shutdown(queue),
        });
        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: DateTime.makeUnsafe(0),
          attemptId: RunAttemptId.make("native-resume"),
          text: "Initial task",
          attachments: [],
          providerTurnOrdinal: 1,
        });
        yield* harness.runtime.startTurn(input);
        yield* harness.offerAndWait(turnOneResult);
        yield* Queue.take(harness.terminalReceipts);
        if (buffered) {
          yield* harness.offerAndWait(wakeAssistant);
          yield* harness.offerAndWait(wakeResult);
        }
        const { message, ...turn } = input;
        yield* harness.runtime.resumeTurn!({
          ...turn,
          providerTurnOrdinal: 2,
          messageId: message.messageId,
        });
        assert.equal(harness.processQueues.length, 2);
        assert.equal(
          harness.getOpenedOptions()?.resume,
          harness.providerThread.nativeThreadRef?.nativeId,
        );
        if (buffered) {
          assert.equal(harness.offeredMessages.length, 1);
        } else {
          assert.deepEqual(harness.offeredMessages.at(-1)?.message.content, []);
          yield* harness.offerAndWait(turnOneResult);
        }
        yield* Queue.take(harness.terminalReceipts);
        assert.equal(harness.terminalEvents().length, 2);
        if (buffered) {
          assert.isTrue(
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.text === WAKE_ASSISTANT_TEXT,
            ),
          );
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

  it.effect("resumes the session a /clear selected after the Claude process is replaced", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        freshQueueOnReopen: true,
        close: (queue) => Queue.shutdown(queue),
      });
      const turn = (ordinal: number, providerThread: OrchestrationV2ProviderThread) =>
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread,
          now: DateTime.makeUnsafe(0),
          attemptId: RunAttemptId.make(`clear-session-${ordinal}`),
          text: ordinal === 1 ? "/clear" : "Continue the cleared conversation",
          attachments: [],
          providerTurnOrdinal: ordinal,
        });
      yield* harness.runtime.startTurn(turn(1, harness.providerThread));
      // Claude Code reports the session /clear started in its next init frame.
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "init",
          session_id: "cleared-native-session",
          uuid: "00000000-0000-4000-8000-000000000501",
        }),
      );
      yield* harness.offerAndWait(turnOneResult);
      yield* Queue.take(harness.terminalReceipts);
      const latest = (): OrchestrationV2ProviderThread => {
        const event = harness.events.findLast(
          (candidate) => candidate.type === "provider_thread.updated",
        );
        return event?.type === "provider_thread.updated"
          ? event.providerThread
          : harness.providerThread;
      };
      assert.equal(latest().nativeThreadRef?.nativeId, "cleared-native-session");
      yield* harness.runtime.interruptTurn({
        providerThread: latest(),
        providerTurnId: lastProviderTurn(harness.events).id,
        requestRuntimeRestart: true,
      });
      yield* harness.runtime.startTurn(turn(2, latest()));
      assert.equal(harness.processQueues.length, 2);
      assert.equal(harness.getOpenedOptions()?.resume, "cleared-native-session");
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

  it.effect("completes a turn after the resume dialog without a failed tool row", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-resume-dialog"),
          text: "continue",
          attachments: [],
        }),
      );
      const dialog = yield* Effect.promise(() =>
        harness.getOpenedOptions()!.onUserDialog!(
          {
            dialogKind: "resume_return",
            payload: { sessionAgeMinutes: 90, estimatedTokens: 120000 },
          },
          { signal: new AbortController().signal, requestId: "dialog-resume" },
        ),
      ).pipe(Effect.forkScoped);
      const request = yield* Queue.take(harness.runtimeRequestReceipts);
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "node.updated" && event.node.id === request.runtimeRequest.nodeId
            ? [event.node.parentNodeId]
            : [],
        ),
        [NodeId.make("node-attempt-resume-dialog")],
      );
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        answers: {
          [formatClaudeResumeCompactionQuestion({ ageMinutes: 90, estimatedTokens: 120000 })]:
            "Keep full history",
        },
      });
      assert.deepEqual(yield* Fiber.join(dialog), { behavior: "completed", result: "continue" });
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "result-resume-dialog", result: "Done" }),
      );
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "dialog-resume"
            ? [event.turnItem.status]
            : [],
        ),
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

  const makeRollbackHarness = makeWakeHarnessWithOptions({
    close: (sdkMessages) => Queue.shutdown(sdkMessages),
  });

  it.effect.each([
    { kind: "fork with inherited head", fork: true, headMessageId: "remapped-inherited-head" },
    { kind: "fork without recorded head", fork: true, headMessageId: undefined },
    { kind: "ordinary thread", fork: false, headMessageId: undefined },
  ])("rolls back the first run of a $kind", ({ fork, headMessageId }) =>
    Effect.gen(function* () {
      let allocations = 0;
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
        freshQueueOnReopen: true,
        allocateSessionId: Effect.sync(() =>
          allocations++ === 0 ? WAKE_NATIVE_SESSION : "fresh-native-session",
        ),
        forkSession: () =>
          Effect.succeed({
            sessionId: WAKE_NATIVE_SESSION,
            ...(headMessageId === undefined ? {} : { headMessageId }),
          }),
      });
      const providerThread = fork
        ? yield* harness.runtime.forkThread({
            sourceProviderThread: {
              ...harness.providerThread,
              nativeThreadRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: "source-native-session",
                strength: "strong",
              },
            },
            targetThreadId: harness.threadId,
          })
        : harness.providerThread;
      const turnInput = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("first-run"),
        text: "This run will be rolled back.",
        attachments: [],
        nativeThreadHasTurns: false,
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* harness.offerAndWait(
        makeAssistantTextFrame({ uuid: "own-run-message", text: "Discard this answer." }),
      );
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "own-run-result", result: "Discard this answer." }),
      );
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      const completed = harness.events.findLast(
        (event) => event.type === "provider_thread.updated",
      );
      assert.equal(completed?.type, "provider_thread.updated");
      if (completed?.type !== "provider_thread.updated") return;
      assert.equal(completed.providerThread.firstRunOrdinal, 1);

      const rollbackInput = {
        providerThread: completed.providerThread,
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-before-first-run"),
          appRunOrdinal: 0,
        },
        providerThreadTurns: [lastProviderTurn(harness.events)],
      } as const;
      const checkpoint = yield* harness.runtime.prepareRollback!({
        ...rollbackInput,
        firstRemovedTurn: "own-run-message",
        expectedOriginalHead: "own-run-message",
      });
      const first = yield* harness.runtime.rollbackThread({
        ...rollbackInput,
        boundary: checkpoint,
      });
      const rolledBack = yield* harness.runtime.rollbackThread({
        ...rollbackInput,
        boundary: checkpoint,
      });
      assert.equal(
        rolledBack.providerThread.nativeThreadRef?.nativeId,
        first.providerThread.nativeThreadRef?.nativeId,
      );
      assert.equal(allocations, headMessageId === undefined ? 2 : 1);
      assert.equal(
        rolledBack.providerThread.forkedFrom?.providerThreadId,
        providerThread.forkedFrom?.providerThreadId,
      );
      yield* harness.runtime.startTurn({
        ...turnInput,
        attemptId: RunAttemptId.make("after-rollback"),
        providerThread: rolledBack.providerThread,
        providerTurnOrdinal: 2,
        nativeThreadHasTurns: false,
      });
      const options = harness.getOpenedOptions();
      assert.equal(harness.processQueues.length, 2);
      if (headMessageId !== undefined) {
        assert.equal(rolledBack.providerThread.nativeThreadRef?.nativeId, WAKE_NATIVE_SESSION);
        assert.equal(rolledBack.providerThread.nativeConversationHeadRef?.nativeId, headMessageId);
        assert.equal(options?.resume, WAKE_NATIVE_SESSION);
        assert.equal(options?.resumeSessionAt, headMessageId);
        assert.isUndefined(options?.sessionId);
      } else {
        assert.equal(rolledBack.providerThread.nativeThreadRef?.nativeId, "fresh-native-session");
        assert.isNull(rolledBack.providerThread.nativeConversationHeadRef);
        assert.equal(options?.sessionId, "fresh-native-session");
        assert.isUndefined(options?.resume);
        assert.isUndefined(options?.resumeSessionAt);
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

  it.effect(
    "rolls back to the main-thread assistant message when a subagent frame comes last",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeRollbackHarness;
        const now = yield* DateTime.now;
        const mainUuid = "00000000-0000-4000-8000-000000000641";
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-cursor-main"),
            text: "Continue.",
            attachments: [],
          }),
        );
        yield* Queue.offerAll(harness.sdkMessages, [
          // Claude reports the model it ran, which can differ from the one requested.
          makeAssistantTextFrame({
            uuid: mainUuid,
            text: "Delegating.",
            model: "claude-opus-4-5-20251101",
          }),
          makeAssistantErrorFrame({
            uuid: "00000000-0000-4000-8000-000000000642",
            error: undefined,
            parentToolUseId: "toolu_subagent",
          }),
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000643", result: "Done." }),
        ]);
        yield* Queue.take(harness.terminalReceipts);

        const providerTurn = lastProviderTurn(harness.events);
        assert.equal(providerTurn.nativeTurnRef?.nativeId, mainUuid);
        assert.equal(providerTurn.model, "claude-opus-4-5");
        const rolledBack = yield* harness.runtime.rollbackThread({
          providerThread: harness.providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint-claude-cursor-main"),
            appRunOrdinal: 1,
            providerTurn,
          },
          providerThreadTurns: [
            providerTurn,
            {
              ...providerTurn,
              id: ProviderTurnId.make("provider-turn-claude-cursor-next"),
              ordinal: 2,
            },
          ],
        });
        assert.equal(rolledBack.providerThread.nativeConversationHeadRef?.nativeId, mainUuid);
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

  it.effect("an interrupted turn after a rollback stops resuming at the rolled-back head", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
        freshQueueOnReopen: true,
      });
      const now = yield* DateTime.now;
      const pinnedHead = "00000000-0000-4000-8000-000000025510";
      const pinnedThread = {
        ...harness.providerThread,
        nativeConversationHeadRef: {
          driver: CLAUDE_PROVIDER,
          nativeId: pinnedHead,
          strength: "weak" as const,
        },
      };
      const interruptedInput = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: pinnedThread,
        now,
        attemptId: RunAttemptId.make("attempt-claude-interrupt-after-rollback"),
        text: "The secret word is apricot-25510. Then run sleep 60.",
        attachments: [],
        providerTurnOrdinal: 2,
        nativeThreadHasTurns: true,
      });
      yield* harness.runtime.startTurn(interruptedInput);
      assert.equal(harness.getOpenedOptions()?.resumeSessionAt, pinnedHead);
      yield* harness.offerAndWait(
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000025511",
          text: "Noted apricot-25510. Running sleep.",
        }),
      );
      yield* harness.runtime.interruptTurn({
        providerThread: pinnedThread,
        providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CLAUDE_PROVIDER,
          nativeTurnId: `turn:${interruptedInput.attemptId}`,
        }),
      });
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      const afterInterrupt = harness.events.findLast(
        (event) => event.type === "provider_thread.updated",
      )?.providerThread;
      assert.isDefined(afterInterrupt);
      assert.isNull(afterInterrupt.nativeConversationHeadRef);

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: afterInterrupt,
          now,
          attemptId: RunAttemptId.make("attempt-claude-after-interrupt"),
          text: "What is the secret word?",
          attachments: [],
          providerTurnOrdinal: 3,
          nativeThreadHasTurns: true,
        }),
      );
      assert.equal(harness.processQueues.length, 2);
      assert.isUndefined(harness.getOpenedOptions()?.resumeSessionAt);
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

  it.effect("an interrupted turn with no assistant output keeps the rolled-back head", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
        freshQueueOnReopen: true,
      });
      const now = yield* DateTime.now;
      const pinnedHead = "00000000-0000-4000-8000-000000025510";
      const pinnedThread = {
        ...harness.providerThread,
        nativeConversationHeadRef: {
          driver: CLAUDE_PROVIDER,
          nativeId: pinnedHead,
          strength: "weak" as const,
        },
      };
      const interruptedInput = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: pinnedThread,
        now,
        attemptId: RunAttemptId.make("attempt-claude-silent-interrupt-after-rollback"),
        text: "The secret word is apricot-25510. Then run sleep 60.",
        attachments: [],
        providerTurnOrdinal: 2,
        nativeThreadHasTurns: true,
      });
      yield* harness.runtime.startTurn(interruptedInput);
      assert.equal(harness.getOpenedOptions()?.resumeSessionAt, pinnedHead);
      yield* harness.runtime.interruptTurn({
        providerThread: pinnedThread,
        providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CLAUDE_PROVIDER,
          nativeTurnId: `turn:${interruptedInput.attemptId}`,
        }),
      });
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      const afterInterrupt = harness.events.findLast(
        (event) => event.type === "provider_thread.updated",
      )?.providerThread;
      assert.isDefined(afterInterrupt);
      assert.equal(afterInterrupt.nativeConversationHeadRef?.nativeId, pinnedHead);

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: afterInterrupt,
          now,
          attemptId: RunAttemptId.make("attempt-claude-after-silent-interrupt"),
          text: "What is the secret word?",
          attachments: [],
          providerTurnOrdinal: 3,
          nativeThreadHasTurns: true,
        }),
      );
      assert.equal(harness.processQueues.length, 2);
      assert.equal(harness.getOpenedOptions()?.resumeSessionAt, pinnedHead);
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

  it.effect("never records a subagent uuid for a turn with no main-thread assistant message", () =>
    Effect.gen(function* () {
      const forkCalls: Array<ClaudeAgentSdkSessionForkInput> = [];
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
        freshQueueOnReopen: true,
        forkSession: (input) =>
          Effect.sync(() => {
            forkCalls.push(input);
            return { sessionId: "forked-after-compact-rollback" };
          }),
      });
      const now = yield* DateTime.now;
      const subagentUuid = "00000000-0000-4000-8000-000000000644";
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-cursor-subagent-only"),
          text: "Background task completed.",
          attachments: [],
        }),
      );
      yield* Queue.offerAll(harness.sdkMessages, [
        makeAssistantErrorFrame({
          uuid: subagentUuid,
          error: undefined,
          parentToolUseId: "toolu_subagent",
        }),
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000645", result: "Done." }),
      ]);
      yield* Queue.take(harness.terminalReceipts);

      const providerTurn = lastProviderTurn(harness.events);
      assert.notEqual(providerTurn.nativeTurnRef?.nativeId, subagentUuid);
      const rollbackTo = (
        providerThreadTurns: ReadonlyArray<typeof providerTurn>,
        text = "Background task completed.",
        targetTurn = providerTurn,
      ) =>
        harness.runtime.rollbackThread({
          providerThread: harness.providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint-claude-cursor-subagent-only"),
            appRunOrdinal: 1,
            providerTurn: targetTurn,
            message: { role: "user", text, attachments: [] },
          },
          providerThreadTurns,
        });

      const latest = yield* rollbackTo([providerTurn]);
      assert.isNull(latest.providerThread.nativeConversationHeadRef);
      const error = yield* rollbackTo([
        providerTurn,
        {
          ...providerTurn,
          id: ProviderTurnId.make("provider-turn-claude-cursor-next"),
          ordinal: 2,
        },
      ]).pipe(Effect.flip);
      assert.instanceOf(error, ProviderAdapter.ProviderAdapterRollbackThreadError);
      assert.include(String(error.cause), "no SDK assistant message cursor");
      const earlierCursor = "00000000-0000-4000-8000-000000000648";
      const turnsAcrossSilent = [
        {
          ...providerTurn,
          id: ProviderTurnId.make("provider-turn-claude-cursor-earlier"),
          ordinal: providerTurn.ordinal - 1,
          nativeTurnRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: earlierCursor,
            strength: "weak",
          },
        },
        providerTurn,
        {
          ...providerTurn,
          id: ProviderTurnId.make("provider-turn-claude-cursor-next"),
          ordinal: providerTurn.ordinal + 1,
        },
      ] satisfies ReadonlyArray<typeof providerTurn>;
      const semanticError = yield* rollbackTo(turnsAcrossSilent).pipe(Effect.flip);
      assert.instanceOf(semanticError, ProviderAdapter.ProviderAdapterRollbackThreadError);
      const pastSilentTurn = yield* rollbackTo(turnsAcrossSilent, "/compact");
      assert.equal(
        pastSilentTurn.providerThread.nativeConversationHeadRef?.nativeId,
        earlierCursor,
      );
      // Forks omit rolled-back turns, which Claude's transcript still holds past the pinned head.
      yield* harness.runtime.forkThread({
        sourceProviderThread: pastSilentTurn.providerThread,
        sourceProviderTurns: turnsAcrossSilent.slice(0, 2),
        providerTurnId: providerTurn.id,
        targetThreadId: ThreadId.make("thread-claude-fork-after-compact-rollback"),
      });
      assert.equal(forkCalls[0]?.options.upToMessageId, earlierCursor);
      // A running later turn writes past the head, so the head cannot bound a fork.
      const busyForkError = yield* harness.runtime
        .forkThread({
          sourceProviderThread: pastSilentTurn.providerThread,
          sourceProviderTurns: [
            ...turnsAcrossSilent.slice(0, 2),
            { ...turnsAcrossSilent[2]!, status: "running", completedAt: null },
          ],
          providerTurnId: providerTurn.id,
          targetThreadId: ThreadId.make("thread-claude-fork-while-source-runs"),
        })
        .pipe(Effect.flip);
      assert.instanceOf(busyForkError, ProviderAdapter.ProviderAdapterForkThreadError);
      assert.equal(forkCalls.length, 1);
      const interruptedBeforeCompact = yield* rollbackTo(
        [
          {
            ...providerTurn,
            id: ProviderTurnId.make("provider-turn-claude-cursor-earlier"),
            ordinal: 1,
            nativeTurnRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: earlierCursor,
              strength: "weak",
            },
          },
          {
            ...providerTurn,
            id: ProviderTurnId.make("provider-turn-claude-interrupted-before-compact"),
            ordinal: 2,
            status: "interrupted",
          },
          { ...providerTurn, ordinal: 3 },
          {
            ...providerTurn,
            id: ProviderTurnId.make("provider-turn-claude-cursor-next"),
            ordinal: 4,
          },
        ],
        "/compact",
        { ...providerTurn, ordinal: 3 },
      ).pipe(Effect.flip);
      assert.instanceOf(
        interruptedBeforeCompact,
        ProviderAdapter.ProviderAdapterRollbackThreadError,
      );

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: latest.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-cursor-subagent-only-next"),
          text: "Continue.",
          attachments: [],
          providerTurnOrdinal: 2,
        }),
      );
      const reopenedQueue = harness.processQueues[1];
      assert.isDefined(reopenedQueue);
      if (reopenedQueue === undefined) return;
      yield* Queue.offerAll(reopenedQueue, [
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000000646",
          text: "Continuing.",
        }),
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000647", result: "Done." }),
      ]);
      const next = yield* Queue.take(harness.terminalReceipts);
      assert.equal(next.status, "completed");
      assert.isUndefined(harness.getOpenedOptions()?.resumeSessionAt);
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

  it.effect("reports an empty context when /clear resets the conversation", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-before-clear"),
          text: "Continue.",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        usageSnapshotFrame("msg_before_clear", "00000000-0000-4000-8000-000000000800", {
          ...zeroUsage,
          input_tokens: 166_000,
          output_tokens: 100,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000801", result: "Done." }),
      );
      yield* Queue.take(harness.terminalReceipts);

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-clear"),
          text: "/clear",
          attachments: [],
        }),
      );
      // Claude CLI 2.1.304 answers /clear with these frames and makes no API request.
      const frames = [
        claudeSdkFrame({
          type: "conversation_reset",
          trigger: "clear",
          new_conversation_id: "00000000-0000-4000-8000-000000000802",
          uuid: "00000000-0000-4000-8000-000000000803",
          session_id: WAKE_NATIVE_SESSION,
        }),
        claudeSdkFrame({
          type: "system",
          subtype: "init",
          uuid: "00000000-0000-4000-8000-000000000804",
          session_id: WAKE_NATIVE_SESSION,
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000805",
          result: "",
          numTurns: 0,
          usage: zeroUsage,
        }),
      ];
      for (const frame of frames) yield* Queue.offer(harness.sdkMessages, frame);
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "completed");

      const contextReports = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
          ? [{ runAttemptId: event.providerTurn.runAttemptId, ...event.providerTurn.tokenUsage }]
          : [],
      );
      const latest = contextReports.at(-1);
      assert.deepEqual(
        { runAttemptId: latest?.runAttemptId, usedTokens: latest?.usedTokens },
        { runAttemptId: RunAttemptId.make("attempt-clear"), usedTokens: 0 },
        "the newest context report after /clear must be the cleared turn's empty context",
      );
      assert.equal(latest?.maxTokens, contextReports[0]?.maxTokens);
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

  it.effect("reports the settings directory of a reused Claude query", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
      const first = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-first-" });
      const second = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-second-" });
      for (const [directory, window] of [
        [first, 150_000],
        [second, 180_000],
      ] as const) {
        yield* fileSystem.makeDirectory(path.join(directory, ".claude"));
        yield* fileSystem.writeFileString(
          path.join(directory, ".claude", "settings.json"),
          JSON.stringify({ autoCompactWindow: window }),
        );
      }
      const harness = yield* makeWakeHarnessWithOptions({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: home },
      });
      let firstOptions: ReturnType<typeof harness.getOpenedOptions>;
      for (const [ordinal, cwd] of [
        [1, first],
        [2, second],
      ] as const) {
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-compact-cwd-${ordinal}`),
            providerTurnOrdinal: ordinal,
            text: "Continue.",
            attachments: [],
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              ...CLAUDE_TEST_RUNTIME_POLICY,
              cwd,
            }),
          }),
        );
        if (ordinal === 1) firstOptions = harness.getOpenedOptions();
        else assert.strictEqual(harness.getOpenedOptions(), firstOptions);
        yield* Queue.offer(
          harness.sdkMessages,
          usageSnapshotFrame(
            `msg_cwd_${ordinal}`,
            `00000000-0000-4000-8000-00000000080${ordinal}`,
            {
              ...zeroUsage,
              input_tokens: 1_000,
              output_tokens: 10,
            },
          ),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: `00000000-0000-4000-8000-00000000081${ordinal}`,
            result: "Done.",
          }),
        );
        assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      }
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
            ? [event.providerTurn.tokenUsage.autoCompactThreshold]
            : [],
        ),
        [117_000, 117_000],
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

  describe("warm process after the session changed outside T3", () => {
    const firstReply = "00000000-0000-4000-8000-000000000c01";
    const secondReply = "00000000-0000-4000-8000-000000000c02";
    const terminalPrompt = "00000000-0000-4000-8000-000000000c03";
    const terminalReply = "00000000-0000-4000-8000-000000000c04";
    const line = (entry: object) =>
      `${JSON.stringify({ isSidechain: false, sessionId: WAKE_NATIVE_SESSION, ...entry })}\n`;
    const entry = (
      type: "user" | "assistant",
      uuid: string,
      parentUuid: string | null,
      content: unknown,
      extra?: object,
    ) => line({ type, uuid, parentUuid, message: { role: type, content }, ...extra });
    const t3Turn = (promptUuid: string) =>
      entry("user", promptUuid, null, "Request 1") +
      entry("assistant", firstReply, promptUuid, [{ type: "text", text: "Working." }]) +
      entry("assistant", secondReply, firstReply, [{ type: "text", text: "Done." }]);
    const terminalExchange =
      entry("user", terminalPrompt, secondReply, "Typed in the terminal") +
      entry("assistant", terminalReply, terminalPrompt, [{ type: "text", text: "Answered." }]);

    // Streams one T3 turn of two reply blocks, writes the transcript, then starts the next turn.
    const nextTurnAfter = Effect.fnUntraced(function* (input: {
      readonly transcript: ((promptUuid: string) => string) | null;
      readonly backgroundShell?: boolean;
      readonly scheduledWakeup?: boolean;
      readonly wakeFiresDuringRead?: boolean;
      readonly pinnedHead?: string;
    }) {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-stale-" });
      const projectDir = path.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const transcriptOpened = yield* Deferred.make<void>();
      const releaseTranscript = yield* Deferred.make<void>();
      const heldFileSystem: FileSystem.FileSystem = {
        ...fileSystem,
        open: (filePath, options) =>
          filePath.endsWith(".jsonl")
            ? Deferred.succeed(transcriptOpened, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTranscript)),
                Effect.andThen(fileSystem.open(filePath, options)),
              )
            : fileSystem.open(filePath, options),
      };
      const harness = yield* makeWakeHarnessWithOptions({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        freshQueueOnReopen: true,
      }).pipe(
        input.wakeFiresDuringRead === true
          ? Effect.provideService(FileSystem.FileSystem, heldFileSystem)
          : (effect) => effect,
      );
      const providerThread =
        input.pinnedHead === undefined
          ? harness.providerThread
          : {
              ...harness.providerThread,
              nativeConversationHeadRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: input.pinnedHead,
                strength: "weak" as const,
              },
            };
      const now = yield* DateTime.now;
      const turn = (ordinal: number) =>
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make(`attempt-stale-process:${ordinal}`),
          text: `Request ${ordinal}`,
          attachments: [],
          providerTurnOrdinal: ordinal,
        });
      yield* harness.runtime.startTurn(turn(1));
      if (input.backgroundShell === true) yield* harness.offerAndWait(wakeTaskStarted);
      if (input.scheduledWakeup === true || input.wakeFiresDuringRead === true) {
        for (const frame of scheduleWakeupFrames({
          toolUseId: "toolu_stale_process_wakeup",
          uuids: ["00000000-0000-4000-8000-000000000c05", "00000000-0000-4000-8000-000000000c06"],
          toolInput: { delaySeconds: 3600, prompt: "check", reason: "wake", noop: false },
          scheduledFor: DateTime.toEpochMillis(now) + 3_600_000,
        })) {
          yield* harness.offerAndWait(frame);
        }
      }
      yield* harness.offerAndWait(makeAssistantTextFrame({ uuid: firstReply, text: "Working." }));
      yield* harness.offerAndWait(makeAssistantTextFrame({ uuid: secondReply, text: "Done." }));
      yield* harness.offerAndWait(turnOneResult);
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      if (input.transcript !== null) {
        yield* fileSystem.writeFileString(
          path.join(projectDir, `${WAKE_NATIVE_SESSION}.jsonl`),
          input.transcript(harness.promptUuid(0)),
        );
      }
      if (input.wakeFiresDuringRead !== true) {
        yield* harness.runtime.startTurn(turn(2));
        return harness;
      }
      yield* TestClock.adjust("1 hour");
      const nextTurn = yield* Effect.forkChild(harness.runtime.startTurn(turn(2)));
      yield* Deferred.await(transcriptOpened);
      yield* harness.offerAndWait(wakeTurnInit);
      yield* Deferred.succeed(releaseTranscript, undefined);
      yield* Fiber.join(nextTurn);
      return harness;
    });
    const layer = Layer.mergeAll(
      IdAllocator.layer,
      McpProviderSessions.layer,
      NodeServices.layer,
      NodeCrypto.layer,
    );

    it.effect.each([
      {
        name: "the session transcript gained messages outside T3",
        transcript: (promptUuid: string) => t3Turn(promptUuid) + terminalExchange,
      },
      {
        // The terminal's rows alone are longer than the tail T3 reads first.
        name: "a long terminal exchange followed its last message",
        transcript: (promptUuid: string) =>
          t3Turn(promptUuid) +
          entry("user", terminalPrompt, secondReply, "x".repeat(1_200_000)) +
          entry("assistant", terminalReply, terminalPrompt, [
            { type: "text", text: "y".repeat(1_200_000) },
          ]),
      },
    ])("replaces a warm process when $name", (row) =>
      Effect.gen(function* () {
        const harness = yield* nextTurnAfter(row);
        assert.lengthOf(harness.processQueues, 2, "the next turn must open a fresh process");
        assert.equal(harness.getOpenedOptions()?.resume, WAKE_NATIVE_SESSION);
        assert.isUndefined(harness.getOpenedOptions()?.resumeSessionAt);
      }).pipe(Effect.provide(layer)),
    );

    it.effect.each([
      {
        name: "the file lags the stream",
        transcript: (promptUuid: string) =>
          entry("user", promptUuid, null, "Request 1") +
          entry("assistant", firstReply, promptUuid, [{ type: "text", text: "Working." }]),
      },
      {
        name: "only bookkeeping follows T3's reply",
        transcript: (promptUuid: string) =>
          t3Turn(promptUuid) +
          line({
            type: "system",
            subtype: "turn_duration",
            uuid: "sys-1",
            parentUuid: secondReply,
          }) +
          line({ type: "last-prompt", leafUuid: secondReply }) +
          entry("assistant", "side-1", secondReply, [{ type: "text", text: "x" }], {
            isSidechain: true,
          }) +
          entry("user", "meta-1", secondReply, "Caveat", { isMeta: true }) +
          entry("user", "stop-1", secondReply, "[Request interrupted by user]") +
          JSON.stringify({ type: "user", uuid: "half-written", parentUuid: secondReply }).slice(
            0,
            30,
          ),
      },
      { name: "there is no transcript", transcript: null },
      {
        name: "a pinned head decides where to resume",
        transcript: (promptUuid: string) => t3Turn(promptUuid) + terminalExchange,
        pinnedHead: firstReply,
      },
      {
        name: "replacing it would end background work",
        transcript: (promptUuid: string) => t3Turn(promptUuid) + terminalExchange,
        backgroundShell: true,
      },
      {
        name: "replacing it would cancel a scheduled wakeup",
        transcript: (promptUuid: string) => t3Turn(promptUuid) + terminalExchange,
        scheduledWakeup: true,
      },
      {
        name: "its scheduled wakeup fires while the transcript is read",
        transcript: (promptUuid: string) => t3Turn(promptUuid) + terminalExchange,
        wakeFiresDuringRead: true,
      },
      {
        // Longer than the tail T3 reads, and the process's own messages are not written yet.
        name: "a long transcript's tail holds none of its messages",
        transcript: () =>
          entry("user", "old-1", null, "x".repeat(1_200_000)) +
          entry("assistant", "old-2", "old-1", [{ type: "text", text: "y".repeat(1_200_000) }]),
      },
    ])("keeps the warm process when $name", (row) =>
      Effect.gen(function* () {
        const harness = yield* nextTurnAfter(row);
        assert.lengthOf(harness.processQueues, 1);
        assert.lengthOf(harness.offeredMessages, 2);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("resumes in a fresh session after Claude Code reports its conversation gone", () =>
    Effect.gen(function* () {
      const harness = yield* openAdapterWhoseFirstQueryEndsBeforeItsFirstFrame(
        "claude-query-conversation-missing",
        Stream.fail(
          new ClaudeAgentSdkQueryRunnerError({
            method: "fromAsyncIterable",
            cause: new ClaudeConversationNotFoundError({
              cause: new Error("Claude Code process exited with code 1"),
            }),
          }),
        ),
      );
      const turnInput = harness.turnInput("a", 1);
      const started = yield* harness.runtime.startTurn(turnInput).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(started));
      if (Exit.isFailure(started)) {
        assert.include(
          makeProviderFailure({ cause: started.cause, class: "transport_error" }).message,
          "could not find this conversation",
        );
      }
      // A failed resume is what sends the next turn to a fresh native session.
      const resumed = yield* harness.runtime
        .resumeThread({
          providerThread: turnInput.providerThread,
          threadId: turnInput.threadId,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(resumed));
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

  it.effect(
    "clears the replaced sibling native thread roster when openQuery switches processes",
    () =>
      Effect.gen(function* () {
        const changes = yield* makeChangeSignal;
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-v2-sibling-replace-",
        });
        const nativeIds = ["native-thread-roster-a", "native-thread-roster-b"] as const;
        let allocateIndex = 0;
        // A shared queue would hide sibling process death on replacement.
        const processQueues: Array<{
          readonly nativeThreadId: string;
          readonly queue: Queue.Queue<SDKMessage>;
        }> = [];
        const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir,
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          continuationRequests: {
            offer: () => Effect.void,
          },
          queryRunner: {
            allocateSessionId: Effect.sync(() => {
              const next =
                nativeIds[allocateIndex] ?? `native-thread-roster-extra-${allocateIndex}`;
              allocateIndex += 1;
              return next;
            }),
            open: (openInput) =>
              Effect.gen(function* () {
                const nativeThreadId = openInput.options.sessionId ?? openInput.options.resume;
                if (typeof nativeThreadId !== "string" || nativeThreadId.length === 0) {
                  return yield* Effect.die("openQuery must supply a native session id");
                }
                const queue = yield* Queue.unbounded<SDKMessage>();
                processQueues.push({ nativeThreadId, queue });
                return {
                  messages: Stream.fromQueue(queue),
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Queue.shutdown(queue),
                };
              }),
            forkSession: () => Effect.die("unused forkSession"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const appThreadA = ThreadId.make("thread-claude-roster-a");
        const appThreadB = ThreadId.make("thread-claude-roster-b");
        const runtime = yield* adapter.openSession({
          threadId: appThreadA,
          providerSessionId: ProviderSessionId.make("provider-session-claude-sibling-replace"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const providerThreadA = yield* runtime.ensureThread({
          threadId: appThreadA,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const providerThreadB = yield* runtime.ensureThread({
          threadId: appThreadB,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        assert.notEqual(
          providerThreadA.nativeThreadRef?.nativeId,
          providerThreadB.nativeThreadRef?.nativeId,
        );
        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              events.push(event);
            }).pipe(Effect.andThen(changes.notify)),
          ),
          Effect.forkScoped,
        );
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die("Claude adapter runtime must expose hasPendingBackgroundWork.");
        }
        if (runtime.hasPendingBackgroundWorkForThread === undefined) {
          return yield* Effect.die(
            "Claude adapter runtime must expose hasPendingBackgroundWorkForThread.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const hasPendingBackgroundWorkForThread = runtime.hasPendingBackgroundWorkForThread;
        const now = yield* DateTime.now;
        const taskA = "task-roster-a";
        const taskB = "task-roster-b";

        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: appThreadA,
            providerThread: providerThreadA,
            now,
            attemptId: RunAttemptId.make("attempt-roster-iso-a"),
            text: "Background work on A.",
            attachments: [],
          }),
        );
        assert.equal(processQueues.length, 1);
        const processA = processQueues[0]!;
        yield* Queue.offer(
          processA.queue,
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: taskA,
            tool_use_id: "toolu-roster-a",
            description: "work on A",
            is_backgrounded: true,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000301",
            session_id: nativeIds[0],
          }),
        );
        yield* Queue.offer(
          processA.queue,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000302",
            result: "A settled with background work.",
          }),
        );
        yield* changes.until(() =>
          events.some(
            (event) =>
              event.type === "turn.terminal" &&
              event.providerThreadId === providerThreadA.id &&
              event.status === "completed",
          ),
        );
        const rosterAAfterSettle = providerThreadRosterEvents(events).findLast(
          (event) => event.providerThread.id === providerThreadA.id,
        )?.providerThread.pendingBackgroundTasks;
        assert.deepEqual(rosterAAfterSettle ?? [], [
          {
            taskId: taskA,
            description: "work on A",
            kind: "command",
            nativeItemId: "toolu-roster-a",
          },
        ]);
        assert.isTrue(yield* hasPendingBackgroundWork);
        assert.isTrue(yield* hasPendingBackgroundWorkForThread(providerThreadA));
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadB));

        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: appThreadB,
            providerThread: { ...providerThreadB, status: "active" },
            now,
            attemptId: RunAttemptId.make("attempt-roster-iso-b"),
            text: "Background work on B.",
            attachments: [],
          }),
        );
        assert.equal(processQueues.length, 2);
        yield* changes.until(() =>
          providerThreadRosterEvents(events).some(
            (event) =>
              event.providerThread.id === providerThreadA.id &&
              event.providerThread.status === "idle" &&
              (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
          ),
        );
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadA));

        const processB = processQueues[1]!;
        yield* Queue.offer(
          processB.queue,
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: taskB,
            tool_use_id: "toolu-roster-b",
            description: "work on B",
            is_backgrounded: true,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000303",
            session_id: nativeIds[1],
          }),
        );
        yield* changes.until(() =>
          providerThreadRosterEvents(events).some(
            (event) =>
              event.providerThread.id === providerThreadB.id &&
              (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
          ),
        );
        assert.isTrue(yield* hasPendingBackgroundWorkForThread(providerThreadB));
        assert.isTrue(yield* hasPendingBackgroundWork);
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadA));

        yield* Queue.offer(
          processB.queue,
          claudeSdkFrame({
            type: "result",
            subtype: "error_during_execution",
            duration_ms: 10,
            duration_api_ms: 10,
            is_error: true,
            num_turns: 1,
            result: "B failed",
            stop_reason: "end_turn",
            total_cost_usd: 0,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
            modelUsage: {},
            permission_denials: [],
            errors: ["B failed"],
            terminal_reason: "model_error",
            uuid: "00000000-0000-4000-8000-000000000304",
            session_id: nativeIds[1],
          }),
        );
        yield* changes.until(() =>
          events.some(
            (event) =>
              event.type === "turn.terminal" &&
              event.providerThreadId === providerThreadB.id &&
              event.status === "failed",
          ),
        );

        const rosterBAfterFail = providerThreadRosterEvents(events).findLast(
          (event) => event.providerThread.id === providerThreadB.id,
        )?.providerThread.pendingBackgroundTasks;
        assert.deepEqual(rosterBAfterFail ?? [], [
          {
            taskId: taskB,
            description: "work on B",
            kind: "command",
            nativeItemId: "toolu-roster-b",
          },
        ]);
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadA));
        assert.isTrue(yield* hasPendingBackgroundWorkForThread(providerThreadB));
        assert.isTrue(yield* hasPendingBackgroundWork);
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
});
