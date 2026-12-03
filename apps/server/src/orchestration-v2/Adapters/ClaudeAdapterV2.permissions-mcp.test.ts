// @effect-diagnostics nodeBuiltinImport:off -- workflow fixtures use files and the fake Claude CLI uses Node streams
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type {
  ElicitationRequest,
  ElicitationResult,
  SDKMessage,
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { toolOutputImages, mcpAppFromToolItem } from "@hobotnica/shared/toolOutput";
import {
  EnvironmentId,
  MessageId,
  OrchestrationV2ProviderThread,
  ProviderInstanceId,
  type ProviderApprovalDecision,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Tool } from "effect/ai";
import * as McpProviderSession from "@hobotnica/provider-core/server/mcpSession";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { PreviewStandardToolkit } from "../../mcp/toolkits/preview/tools.ts";
import { HtmlToolkit } from "../../mcp/toolkits/html/tools.ts";
import { MessageToolkit } from "../../mcp/toolkits/message/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { WorktreeToolkit } from "../../mcp/toolkits/worktree/tools.ts";
import { ThreadToolkit } from "../../mcp/toolkits/thread/tools.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { PROVIDER_RETRY_BUDGET_MS } from "@hobotnica/provider-core/server/failure";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import {
  claudeApprovalPresentation,
  claudeMcpElicitationAcceptance,
  permissionResultFromDecision,
} from "./claudeToolProjection.ts";
import { makeClaudeUserMessage } from "./claudeUserMessage.ts";
import { makeClaudeQueryOptions } from "./claudeQueryOptions.ts";
import {
  CLAUDE_READ_ONLY_ALLOWED_TOOLS,
  claudeEffectiveQueryPolicyKey,
  claudeRuntimeQueryPolicyForRuntimePolicy,
} from "./claudeRuntimePolicy.ts";
import {
  type ClaudeAgentSdkQueryOptions,
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkQuerySession,
  layerQueryRunner,
} from "./claudeQueryRunner.ts";
import { CLAUDE_DEFAULT_INSTANCE_ID, CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import { ClaudeAgentSdkQueryRunnerError } from "./claudeQueryErrors.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import {
  DEFAULT_CLAUDE_SETTINGS,
  CLAUDE_TEST_MODEL_SELECTION,
  CLAUDE_TEST_RUNTIME_POLICY,
  makeClaudeTestTurnInput,
  WAKE_NATIVE_SESSION,
  claudeSdkFrame,
  makeAssistantTextFrame,
  makeResultFrame,
  makeWakeHarnessWithOptions,
  makeWakeHarness,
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

describe("ClaudeAdapterV2 MCP query overrides", () => {
  const HOBOTNICA_MCP_SERVERS = {
    hobotnica: {
      type: "http",
      url: "http://127.0.0.1:43123/mcp",
      headers: {
        Authorization: "Bearer secret-claude-token",
      },
      timeout: ClaudeAdapterV2.CLAUDE_HOBOTNICA_MCP_TOOL_TIMEOUT_MS,
    },
  } as const;

  const mcpSessionFor = (
    threadId: ThreadId,
    authorizationHeader = "Bearer secret-claude-token",
  ): McpProviderSession.McpProviderSessionConfig => ({
    environmentId: EnvironmentId.make(`environment-${threadId}`),
    threadId,
    providerSessionId: `mcp-session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader,
    browserToolsAvailable: true,
  });

  it("pre-approves only read-only hobotnica tools in a read-only sandbox", () => {
    const threadId = ThreadId.make("thread-claude-mcp-read-only");
    const mcpSession = mcpSessionFor(threadId);
    const overrides = ClaudeAdapterV2.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: true,
      allowedTools: [...CLAUDE_READ_ONLY_ALLOWED_TOOLS],
    });

    assert.deepEqual(overrides, {
      allowedTools: [
        ...CLAUDE_READ_ONLY_ALLOWED_TOOLS,
        ...ClaudeAdapterV2.CLAUDE_READ_ONLY_HOBOTNICA_MCP_ALLOWED_TOOLS,
      ],
      mcpServers: HOBOTNICA_MCP_SERVERS,
    });
    assert.isFalse(
      overrides.allowedTools?.includes(ClaudeAdapterV2.CLAUDE_HOBOTNICA_MCP_TOOL_WILDCARD),
    );
  });

  it("invalidates live-query reuse when MCP credentials rotate or tracked folders change", () => {
    const threadId = ThreadId.make("thread-claude-mcp-credential-rotation");
    const mcpSession = mcpSessionFor(threadId);
    const queryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: "/workspace",
      }),
    );
    const initialKey = claudeEffectiveQueryPolicyKey(
      queryPolicy,
      ClaudeAdapterV2.claudeMcpQueryOverrides({ mcpSession, readOnlySandbox: false }),
    );

    const rotatedKey = claudeEffectiveQueryPolicyKey(
      queryPolicy,
      ClaudeAdapterV2.claudeMcpQueryOverrides({
        mcpSession: mcpSessionFor(threadId, "Bearer rotated-claude-token"),
        readOnlySandbox: false,
      }),
    );
    assert.notEqual(rotatedKey, initialKey);
    // A query fixes its directories at start, so a changed folder list needs a new one too.
    const overrides = ClaudeAdapterV2.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: false,
    });
    const workspace = (path: string) => ({
      folders: [{ name: "api", path, isGitRepository: true }],
      extraRoots: [path],
    });
    const keyFor = (path?: string) =>
      claudeEffectiveQueryPolicyKey(
        queryPolicy,
        overrides,
        path === undefined ? undefined : workspace(path),
      );
    assert.equal(keyFor(), initialKey);
    assert.notEqual(keyFor("/repos/api"), initialKey);
    assert.notEqual(keyFor("/repos/api"), keyFor("/repos/api-moved"));
    assert.equal(keyFor("/repos/api"), keyFor("/repos/api"));
  });

  it("matches the read-only allowlist to the orchestrator toolkit annotations", () => {
    const readOnlyToolNames = [
      ...Object.values(OrchestratorToolkit.tools),
      ...Object.values(ThreadToolkit.tools),
      ...Object.values(WorktreeToolkit.tools),
      ...Object.values(ProjectToolkit.tools),
      PreviewStandardToolkit.tools.preview_status,
      ...Object.values(HtmlToolkit.tools),
      ...Object.values(MessageToolkit.tools),
    ]
      .filter((tool) => Context.get(tool.annotations, Tool.Readonly))
      .map((tool) => `mcp__hobotnica__${tool.name}`)
      .sort();

    // regression: #32022 Claude Plan mode asks before every non-read-only MCP call
    assert.include(readOnlyToolNames, "mcp__hobotnica__hobotnica_background_wait");
    assert.deepEqual(
      [...ClaudeAdapterV2.CLAUDE_READ_ONLY_HOBOTNICA_MCP_ALLOWED_TOOLS].sort(),
      readOnlyToolNames,
    );
  });
});

describe("ClaudeAdapterV2 Hobotnica tool instructions", () => {
  const options = (input: {
    readonly mcp: boolean;
    readonly agentFeedback?: "off" | "on-request" | "auto";
  }) =>
    makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      },
      nativeThreadId: "native-thread-claude-tools",
      resume: false,
      cwd: "/workspace",
      ...(input.mcp
        ? { mcpServers: { hobotnica: { type: "http" as const, url: "http://127.0.0.1/mcp" } } }
        : {}),
      agentFeedback: input.agentFeedback ?? "off",
      environment: {},
    });
  const append = (input: Parameters<typeof options>[0]) =>
    (options(input).systemPrompt as { readonly append?: string }).append ?? "";

  it("attaches Hobotnica orchestration instructions only when MCP is enabled and never emits removed tool copy", () => {
    const withMcp = append({ mcp: true, agentFeedback: "auto" });
    assert.include(withMcp, "Use `delegate_task`");
    assert.include(withMcp, "hobotnica_background_wait");
    assert.notInclude(withMcp, "t3_feedback");
    assert.notInclude(withMcp, "device_open");

    const withoutMcp = append({ mcp: false, agentFeedback: "auto" });
    assert.notInclude(withoutMcp, "Use `delegate_task`");
    assert.notInclude(withoutMcp, "t3_feedback");
  });
});

describe("ClaudeAdapterV2 approval presentation", () => {
  it("marks asks that full access could not auto-allow and keeps the CLI's reason", () => {
    const presentation = claudeApprovalPresentation({
      permissionMode: "bypassPermissions",
      prompt: 'Claude wants to run rm -r -- "$rr/$h"',
      callbackOptions: {
        decisionReason: "\u001b[33mDangerous rm on a path built from a variable\u001b[39m",
        suppressAlwaysAllowRule: true,
      },
    });
    assert.deepEqual(presentation, {
      reason: "Dangerous rm on a path built from a variable",
      fullAccessOverride: "provider_check",
      options: [
        { decision: "decline", label: "Decline" },
        { decision: "accept", label: "Approve" },
      ],
    });
  });

  it("attributes a bypass ask to the user's ask rule when one matched", () => {
    const presentation = claudeApprovalPresentation({
      permissionMode: "bypassPermissions",
      prompt: "Claude wants to run git push",
      callbackOptions: {
        matchedAskRule: { source: "userSettings", toolName: "Bash", ruleContent: "git push:*" },
      },
    });
    assert.deepEqual(presentation, { fullAccessOverride: "ask_rule" });
  });

  it("adds nothing to ordinary approvals outside full access", () => {
    const presentation = claudeApprovalPresentation({
      permissionMode: "default",
      prompt: "Run make?",
      callbackOptions: { decisionReason: "Run make?" },
    });
    assert.deepEqual(presentation, {});
  });
});

describe("ClaudeAdapterV2 session permissions", () => {
  // regression: #15892 an explicit user refusal must stay user_reject, not a tool failure
  it("keeps explicit user refusals classified as user_reject", () => {
    const result = permissionResultFromDecision({
      toolName: "Bash",
      decision: "decline",
      toolInput: { command: "make" },
      toolUseID: "denied-build",
    });
    assert.equal(result.behavior, "deny");
    if (result.behavior !== "deny") return;
    assert.equal(result.decisionClassification, "user_reject");
    assert.equal(result.message, "User declined tool execution.");
    assert.equal(result.interrupt, undefined);

    // regression: #27854 bare feedback read to Claude as a tool error, not the user's words
    const withFeedback = permissionResultFromDecision({
      toolName: "Bash",
      decision: "decline",
      toolInput: { command: "make" },
      toolUseID: "denied-build",
      feedback: "  Use the dry-run flag first. ",
    });
    assert.equal(withFeedback.behavior, "deny");
    if (withFeedback.behavior !== "deny") return;
    assert.equal(withFeedback.decisionClassification, "user_reject");
    assert.equal(
      withFeedback.message,
      "The user declined this tool call and said:\nUse the dry-run flag first.",
    );
  });

  it("forces suggested permission updates to session scope", () => {
    const result = permissionResultFromDecision({
      toolName: "Bash",
      decision: "acceptForSession",
      toolInput: { command: "git status" },
      toolUseID: "tool-1",
      suggestions: [
        {
          type: "addRules",
          rules: [{ toolName: "Bash", ruleContent: "git status" }],
          behavior: "allow",
          destination: "localSettings",
        },
      ],
    });

    assert.equal(result.behavior, "allow");
    if (result.behavior !== "allow") {
      return;
    }
    assert.deepEqual(result.updatedPermissions, [
      {
        type: "addRules",
        rules: [{ toolName: "Bash", ruleContent: "git status" }],
        behavior: "allow",
        destination: "session",
      },
    ]);

    // Under an administrator's ceiling a suggested mode switch is dropped; the rule stays.
    const managed = permissionResultFromDecision({
      toolName: "Edit",
      decision: "acceptForSession",
      toolInput: {},
      toolUseID: "tool-2",
      managedCeiling: true,
      suggestions: [
        { type: "setMode", mode: "acceptEdits", destination: "session" },
        {
          type: "addRules",
          rules: [{ toolName: "Edit" }],
          behavior: "allow",
          destination: "session",
        },
      ],
    });
    assert.deepEqual(managed.behavior === "allow" ? managed.updatedPermissions : undefined, [
      {
        type: "addRules",
        rules: [{ toolName: "Edit" }],
        behavior: "allow",
        destination: "session",
      },
    ]);
  });

  it("adds a whole-tool session rule when Claude offers no suggestion", () => {
    const result = permissionResultFromDecision({
      toolName: "mcp__t3__custom_tool",
      decision: "acceptForSession",
      toolInput: {},
      toolUseID: "tool-2",
    });

    assert.equal(result.behavior, "allow");
    if (result.behavior !== "allow") {
      return;
    }
    assert.deepEqual(result.updatedPermissions, [
      {
        type: "addRules",
        rules: [{ toolName: "mcp__t3__custom_tool" }],
        behavior: "allow",
        destination: "session",
      },
    ]);
  });
});

describe("ClaudeAdapterV2 Auto-accept edits", () => {
  it.effect("asks before a command instead of allowing it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-accept-edits-",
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
          allocateSessionId: Effect.succeed("native-thread-claude-accept-edits"),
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
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        cwd: "/workspace",
      });
      const threadId = ThreadId.make("thread-claude-accept-edits");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-accept-edits"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-accept-edits"),
          text: "Run node.",
          attachments: [],
          runtimePolicy,
        }),
      );
      assert.equal(openedOptions?.permissionMode, "acceptEdits");
      const canUseTool = openedOptions?.canUseTool;
      assert.isFunction(canUseTool);

      const requestEvent = yield* runtime.events.pipe(
        Stream.takeUntil(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const command = { command: "node -e 'console.log(42)'" };
      const decision = yield* Effect.promise(() =>
        canUseTool!("Bash", command, {
          signal: new AbortController().signal,
          toolUseID: "tool-bash-accept-edits",
          requestId: "request-bash-accept-edits",
          description: "Check the Node runtime",
        }),
      ).pipe(Effect.forkScoped);
      const first = yield* Effect.raceFirst(
        Fiber.join(requestEvent).pipe(Effect.map((event) => ({ type: "request", event }) as const)),
        Fiber.join(decision).pipe(Effect.map((result) => ({ type: "decision", result }) as const)),
      );
      assert.equal(first.type, "request", "the command ran without asking");
      if (first.type !== "request") return;
      const event = first.event.find((event) => event.type === "runtime_request.updated");
      assert.equal(event?.runtimeRequest.kind, "command");
      const approval = first.event.findLast((event) => event.type === "turn_item.updated");
      assert.equal(
        approval?.turnItem.type === "approval_request" ? approval.turnItem.prompt : undefined,
        command.command,
      );

      yield* runtime.respondToRuntimeRequest({
        requestId: event!.runtimeRequest.id,
        decision: "accept",
      });
      assert.equal((yield* Fiber.join(decision))?.behavior, "allow");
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

  it.effect("keeps an MCP approval prompt on a code point boundary", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-approval-unicode-",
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
          allocateSessionId: Effect.succeed("native-thread-claude-approval-unicode"),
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
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        cwd: "/workspace",
      });
      const threadId = ThreadId.make("thread-claude-approval-unicode");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-approval-unicode"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-approval-unicode"),
          text: "Run the query.",
          attachments: [],
          runtimePolicy,
        }),
      );
      const canUseTool = openedOptions?.canUseTool;
      assert.isFunction(canUseTool);

      const requestEvent = yield* runtime.events.pipe(
        Stream.takeUntil(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      // With no command or path field the prompt is the serialized input cut at 397
      // code units, which lands between the rocket's two surrogates.
      const query = "x".repeat(386) + "\u{1F680}" + "y".repeat(20);
      const decision = yield* Effect.promise(() =>
        canUseTool!(
          "mcp__acme__query",
          { query },
          {
            signal: new AbortController().signal,
            toolUseID: "tool-mcp-unicode",
            requestId: "request-mcp-unicode",
          },
        ),
      ).pipe(Effect.forkScoped);
      const events = yield* Fiber.join(requestEvent);
      const approval = events.findLast(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
      );
      assert.equal(
        approval?.type === "turn_item.updated" && approval.turnItem.type === "approval_request"
          ? approval.turnItem.prompt
          : undefined,
        `mcp__acme__query: {"query":"${"x".repeat(386)}...`,
      );

      const request = events.find((event) => event.type === "runtime_request.updated");
      assert.equal(request?.runtimeRequest.kind, "command");
      yield* runtime.respondToRuntimeRequest({
        requestId: request!.runtimeRequest.id,
        decision: "accept",
      });
      assert.equal((yield* Fiber.join(decision))?.behavior, "allow");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Effect.scoped,
    ),
  );
});

describe("ClaudeAdapterV2 approval cancellation", () => {
  it.effect("observes an approval signal that was already aborted", () =>
    Effect.gen(function* () {
      const decision = yield* Deferred.make<{
        decision: ProviderApprovalDecision;
        feedback?: string;
      }>();
      const result = yield* ClaudeAdapterV2.awaitClaudeApprovalDecision(
        decision,
        AbortSignal.abort(),
      );

      assert.deepEqual(result, { decision: "cancel" });
    }),
  );
});

describe("ClaudeAdapterV2 MCP elicitation acceptance", () => {
  const form = (
    properties: Record<string, unknown>,
    required?: ReadonlyArray<string>,
  ): ElicitationRequest => ({
    serverName: "deploys",
    message: "Deploy web?",
    mode: "form",
    requestedSchema: { type: "object", properties, ...(required ? { required } : {}) },
  });

  it("answers an empty-properties form with empty content", () => {
    assert.deepEqual(claudeMcpElicitationAcceptance(form({})), {
      action: "accept",
      content: {},
    });
  });

  it("picks the one-time choice however the server spells it", () => {
    for (const choice of [
      "allow_once",
      "Allow",
      "accept_once",
      "Approve once",
      "allow_this_time",
      "allow_once_only",
    ]) {
      assert.deepEqual(
        claudeMcpElicitationAcceptance(
          form({ decision: { type: "string", enum: ["disallow", choice, "always"] } }, [
            "decision",
          ]),
        ),
        { action: "accept", content: { decision: choice } },
      );
    }
  });

  it("answers a persistence toggle with false", () => {
    assert.deepEqual(
      claudeMcpElicitationAcceptance(
        form({ remember: { type: "boolean", title: "Always allow" } }, ["remember"]),
      ),
      { action: "accept", content: { remember: false } },
    );
  });

  it("leaves out optional fields the card does not show", () => {
    assert.deepEqual(
      claudeMcpElicitationAcceptance(
        form({ scope: { type: "string", enum: ["once", "always"], default: "always" } }),
      ),
      { action: "accept", content: { scope: "once" } },
    );
    assert.deepEqual(
      claudeMcpElicitationAcceptance(form({ limit: { type: "number", default: 500 } })),
      { action: "accept", content: {} },
    );
  });

  it("has no answer for URL mode or a form asking for a value", () => {
    for (const request of [
      { serverName: "deploys", message: "Sign in", mode: "url", url: "https://example.com" },
      form({ reason: { type: "string" } }, ["reason"]),
      form({ grant: { type: "string", enum: ["always", "session"] } }, ["grant"]),
      form({ grant: { type: "string", enum: ["deny", "always"], default: "always" } }, ["grant"]),
      form({ limit: { type: "number", default: 500 } }, ["limit"]),
      { serverName: "deploys", message: "Deploy web?", mode: "form" },
    ] satisfies ReadonlyArray<ElicitationRequest>) {
      assert.isUndefined(claudeMcpElicitationAcceptance(request));
    }
  });
});

function makeFakeClaudeCli(answerSetServers = true) {
  const spawns: Array<SpawnOptions> = [];
  const controlRequests: Array<object> = [];
  const stdins: Array<NodeStream.PassThrough> = [];
  const spawn = (options: SpawnOptions): SpawnedProcess => {
    spawns.push(options);
    const stdin = new NodeStream.PassThrough();
    const stdout = new NodeStream.PassThrough();
    stdins.push(stdin);
    const child = Object.assign(new NodeEvents.EventEmitter(), {
      stdin,
      stdout,
      killed: false,
      exitCode: null as number | null,
      kill: () => {
        stdout.end();
        child.emit("exit", null, "SIGTERM");
        return true;
      },
    });
    let pending = "";
    stdin.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const frame = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (frame.type !== "control_request") continue;
        controlRequests.push(frame.request);
        const setServers = frame.request.subtype === "mcp_set_servers";
        if (setServers && !answerSetServers) continue;
        const response = {
          subtype: "success",
          request_id: frame.request_id,
          response: setServers ? { added: [], removed: [], errors: {} } : {},
        };
        stdout.write(`${JSON.stringify({ type: "control_response", response })}\n`);
      }
    });
    stdin.on("end", () => {
      stdout.end();
      child.emit("exit", 0, null);
    });
    return child;
  };
  const closed = () => stdins.length > 0 && stdins.every((stdin) => stdin.writableEnded);
  return { spawn, spawns, controlRequests, closed };
}

describe("ClaudeAdapterV2 MCP credential channel", () => {
  const t3McpServer = {
    type: "http" as const,
    url: "http://127.0.0.1:43123/mcp",
    headers: { Authorization: "Bearer dummy-mcp-credential" },
  };
  const openWith = (
    cli: ReturnType<typeof makeFakeClaudeCli>,
    native?: ProviderEventLoggers.EventNdjsonLogger,
  ) =>
    Effect.gen(function* () {
      const runner = yield* ClaudeAgentSdkQueryRunner;
      return yield* runner.open({
        threadId: ThreadId.make("thread-claude-mcp-channel"),
        providerSessionId: ProviderSessionId.make("provider-session-claude-mcp-channel"),
        options: {
          ...makeClaudeQueryOptions({
            modelSelection: CLAUDE_TEST_MODEL_SELECTION,
            nativeThreadId: "native-thread-claude-mcp-channel",
            title: "Existing T3 title",
            resume: false,
            cwd: null,
            environment: { PATH: "/usr/bin" },
            mcpServers: { hobotnica: t3McpServer },
          }),
          pathToClaudeCodeExecutable: "/opt/claude/cli.js",
          spawnClaudeCodeProcess: cli.spawn,
        },
      });
    }).pipe(
      Effect.provide(layerQueryRunner),
      Effect.provideService(ProviderEventLoggers.ProviderEventLoggers, {
        ...ProviderEventLoggers.NoOpProviderEventLoggers,
        native,
      }),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

  it.effect("bounds hung SDK disposal before retrying failed startup", () =>
    Effect.gen(function* () {
      const registering = Promise.withResolvers<void>();
      const disposing = Promise.withResolvers<void>();
      const pending = () => new Promise<never>(() => {});
      vi.mocked(ClaudeSdk.query).mockReturnValueOnce({
        initializationResult: () => Promise.resolve(),
        setMcpServers: () => {
          registering.resolve();
          return pending();
        },
        [Symbol.asyncDispose]: () => {
          disposing.resolve();
          return pending();
        },
      } as unknown as ReturnType<typeof ClaudeSdk.query>);
      const cli = makeFakeClaudeCli();
      const opening = yield* openWith(cli).pipe(Effect.forkChild);
      yield* Effect.promise(() => registering.promise);
      yield* TestClock.adjust("90 seconds");
      yield* Effect.promise(() => disposing.promise);
      assert.isUndefined(opening.pollUnsafe());
      yield* TestClock.adjust("10 seconds");
      const session = yield* Fiber.join(opening);
      assert.lengthOf(cli.spawns, 1);
      yield* session.close;
    }),
  );

  it.effect("commits queued delivery before interruptible protocol logging", () =>
    Effect.gen(function* () {
      const logging = yield* Deferred.make<void>();
      let committed = false;
      const cli = makeFakeClaudeCli();
      const session = yield* openWith(cli, {
        filePath: "/tmp/claude-queued-delivery.log",
        write: () =>
          committed
            ? Deferred.succeed(logging, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
        close: () => Effect.void,
      });
      const offering = yield* session
        .offer(makeClaudeUserMessage({ text: "Inspect the attachment." }), () => {
          committed = true;
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(logging);
      yield* Fiber.interrupt(offering);
      assert.isTrue(committed);
      committed = false;
      yield* session.close;
    }),
  );

  it.effect("sends MCP servers over stdin, not argv or the environment", () =>
    Effect.gen(function* () {
      const cli = makeFakeClaudeCli();
      const session = yield* openWith(cli);
      yield* session.close;

      assert.deepInclude(cli.controlRequests, {
        subtype: "mcp_set_servers",
        servers: { hobotnica: t3McpServer },
      });
      assert.deepInclude(
        cli.controlRequests.find((request) => Reflect.get(request, "subtype") === "initialize"),
        { title: "Existing T3 title" },
      );
      const spawned = JSON.stringify(cli.spawns);
      assert.notInclude(spawned, "--title");
      assert.notInclude(spawned, "--mcp-config");
      assert.notInclude(spawned, "dummy-mcp-credential");
    }),
  );
});

describe("ClaudeAdapterV2 background wake turns", () => {
  describe("Plan-mode tool approval", () => {
    const openPlanTurn = Effect.fn("openPlanTurn")(function* (
      runtimeMode: "auto" | "full-access",
      approvalPolicy?: "never",
    ) {
      const harness = yield* makeWakeHarness;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode,
        interactionMode: "plan",
        cwd: "/workspace",
        ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
      });
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("attempt-claude-plan-write"),
        text: "Investigate before implementing.",
        attachments: [],
        runtimePolicy,
      });
      yield* harness.runtime.startTurn({
        ...input,
        appThread: { ...input.appThread, runtimeMode, interactionMode: "plan" },
      });
      assert.equal(harness.getOpenedOptions()?.permissionMode, "plan");
      const canUseTool = harness.getOpenedOptions()?.canUseTool;
      assert.isDefined(canUseTool);
      return { ...harness, canUseTool: canUseTool! };
    });

    const requestWrite = Effect.fn("requestPlanWrite")(function* (
      turn: Effect.Success<ReturnType<typeof openPlanTurn>>,
      toolName: string,
      toolInput: Record<string, unknown>,
      options?: { toolUseID: string; agentID?: string },
    ) {
      const decision = yield* Effect.promise(() =>
        turn.canUseTool(toolName, toolInput, {
          signal: new AbortController().signal,
          toolUseID: options?.toolUseID ?? "tool-plan-write",
          requestId: "request-plan-write",
          ...(options?.agentID === undefined ? {} : { agentID: options.agentID }),
        }),
      ).pipe(Effect.forkScoped);
      const first = yield* Effect.raceFirst(
        Queue.take(turn.runtimeRequestReceipts).pipe(
          Effect.map((event) => ({ type: "request", event }) as const),
        ),
        Fiber.join(decision).pipe(Effect.map((result) => ({ type: "decision", result }) as const)),
      );
      return { first, decision };
    });

    it.effect.each([
      {
        runtimeMode: "auto",
        toolName: "Edit",
        toolInput: {
          file_path: "/workspace/target.txt",
          old_string: "before",
          new_string: "after",
        },
        kind: "file-change",
        decision: "accept",
        behavior: "allow",
      },
      {
        runtimeMode: "full-access",
        toolName: "Bash",
        toolInput: { command: "echo after > target.txt" },
        kind: "command",
        decision: "cancel",
        behavior: "deny",
      },
    ] as const)(
      "asks before $toolName in $runtimeMode Plan, then respects $decision",
      ({ runtimeMode, toolName, toolInput, kind, decision, behavior }) =>
        Effect.gen(function* () {
          const turn = yield* openPlanTurn(runtimeMode);
          const permission = yield* requestWrite(turn, toolName, toolInput);
          assert.equal(permission.first.type, "request", "the planned write bypassed approval");
          if (permission.first.type !== "request") return;
          const request = permission.first.event.runtimeRequest;
          assert.equal(request.status, "pending");
          assert.equal(request.kind, kind);
          yield* turn.runtime.respondToRuntimeRequest({ requestId: request.id, decision });
          const result = yield* Fiber.join(permission.decision);
          assert.equal(result?.behavior, behavior);
          if (result?.behavior === "allow") {
            assert.deepEqual(result.updatedInput, toolInput);
            assert.equal(result.toolUseID, "tool-plan-write");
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

    it.effect("denies Plan writes without asking when approvals are never allowed", () =>
      Effect.gen(function* () {
        const turn = yield* openPlanTurn("full-access", "never");
        const permission = yield* requestWrite(turn, "Bash", {
          command: "echo after > target.txt",
        });
        assert.equal(permission.first.type, "decision", "Never raised an approval request");
        if (permission.first.type !== "decision") return;
        assert.equal(permission.first.result?.behavior, "deny");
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
      "returns approval feedback to the requesting tool without sending a parent prompt",
      () =>
        Effect.gen(function* () {
          const turn = yield* openPlanTurn("full-access");
          const parentPermission = yield* requestWrite(
            turn,
            "Bash",
            { command: "git status" },
            { toolUseID: "parent-command" },
          );
          assert.equal(parentPermission.first.type, "request");
          if (parentPermission.first.type !== "request") return;
          const permission = yield* requestWrite(
            turn,
            "Bash",
            { command: "rm -f $W/*/*.obj" },
            { toolUseID: "child-command", agentID: "child-worker" },
          );
          assert.equal(permission.first.type, "request");
          if (permission.first.type !== "request") return;
          const request = permission.first.event.runtimeRequest;
          assert.equal(request.responseCapability.type, "live");
          assert.isTrue(
            request.responseCapability.type === "live" &&
              request.responseCapability.supportsFeedback,
          );
          yield* turn.runtime.respondToRuntimeRequest({
            requestId: request.id,
            decision: "decline",
            feedback: "Run it in a safer manner.",
          });
          const result = yield* Fiber.join(permission.decision);
          assert.equal(result?.behavior, "deny");
          if (result?.behavior === "deny") {
            assert.include(result.message, "Run it in a safer manner.");
            assert.notProperty(result, "interrupt");
          }
          assert.equal(turn.offeredMessages.length, 1);
          yield* turn.runtime.respondToRuntimeRequest({
            requestId: parentPermission.first.event.runtimeRequest.id,
            decision: "accept",
          });
          const parentResult = yield* Fiber.join(parentPermission.decision);
          assert.equal(parentResult?.behavior, "allow");
          if (parentResult?.behavior === "allow")
            assert.equal(parentResult.toolUseID, "parent-command");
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

    it.effect("still captures ExitPlanMode when Plan approvals are never allowed", () =>
      Effect.gen(function* () {
        const turn = yield* openPlanTurn("full-access", "never");
        const markdown = "# Proposed work\n\nFix the calculation after approval.";
        const result = yield* Effect.promise(() =>
          turn.canUseTool(
            "ExitPlanMode",
            { plan: markdown },
            {
              signal: new AbortController().signal,
              toolUseID: "tool-plan-capture",
              requestId: "request-plan-capture",
            },
          ),
        );
        assert.equal(result?.behavior, "deny");
        if (result?.behavior === "deny")
          assert.include(result.message, "captured your proposed plan");
        const event = yield* Queue.take(turn.planReceipts);
        assert.equal(event.plan.kind, "proposed_plan");
        assert.equal(event.plan.kind === "proposed_plan" ? event.plan.markdown : "", markdown);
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

  it.effect.each([
    { reported: "auto", when: "runs in Auto" },
    { reported: "default", when: "cannot run in Auto" },
  ] as const)("asks about a tool Claude sends back when the thread $when", ({ reported }) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("attempt-claude-auto-ask"),
        text: "Run git status.",
        attachments: [],
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "auto",
          interactionMode: "default",
          cwd: "/workspace",
        }),
      });
      yield* harness.runtime.startTurn({
        ...input,
        appThread: { ...input.appThread, runtimeMode: "auto" },
      });
      const opened = harness.getOpenedOptions()!;
      assert.equal(opened.permissionMode, "auto");
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "init",
          permissionMode: reported,
          uuid: "auto-ask-init",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const decision = yield* Effect.promise(() =>
        opened.canUseTool!(
          "Bash",
          { command: "git status" },
          {
            signal: new AbortController().signal,
            toolUseID: "auto-ask-command",
            requestId: "request-auto-ask-command",
          },
        ),
      ).pipe(Effect.forkScoped);
      const first = yield* Effect.raceFirst(
        Queue.take(harness.runtimeRequestReceipts).pipe(
          Effect.map((event) => ({ type: "request", event }) as const),
        ),
        Fiber.join(decision).pipe(Effect.map((result) => ({ type: "decision", result }) as const)),
      );
      assert.equal(first.type, "request", "Auto answered a tool request without asking");
      if (first.type !== "request") return;
      assert.equal(first.event.runtimeRequest.kind, "command");
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: first.event.runtimeRequest.id,
        decision: "decline",
      });
      assert.equal((yield* Fiber.join(decision))?.behavior, "deny");
      // A second init, as a resumed process sends, must not repeat the notice.
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "init",
          permissionMode: reported,
          uuid: "auto-ask-init-again",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [event.turnItem.message]
            : [],
        ),
        reported === "auto" ? [] : [ClaudeAdapterV2.claudeAutoModeUnavailableNotice(undefined)],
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

  // regression: #15475 MCP title arriving after the tool starts must survive to completion
  it.effect.each([
    { isError: false, title: "Check weather" },
    { isError: true, title: "Check weather" },
    { isError: false, title: undefined },
  ])("keeps late MCP display metadata with %j", ({ isError, title }) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("mcp-presentation"),
          text: "Check the weather",
          attachments: [],
        }),
      );
      const toolName = "mcp__weather__get_weather";
      const id = "weather-call";
      const permission = yield* Effect.promise(() =>
        harness.getOpenedOptions()!.canUseTool!(
          toolName,
          { city: "Berlin" },
          {
            signal: new AbortController().signal,
            toolUseID: id,
            requestId: "weather-request",
          },
        ),
      ).pipe(Effect.forkScoped);
      const request = yield* Queue.take(harness.runtimeRequestReceipts);
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        decision: "accept",
      });
      yield* Fiber.join(permission);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "assistant",
          uuid: "weather-assistant",
          session_id: WAKE_NATIVE_SESSION,
          parent_tool_use_id: null,
          message: {
            id: "weather-message",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "tool_use", id, name: toolName, input: { city: "Berlin" } }],
          },
          tool_use_meta: [
            {
              id,
              display_name: title,
              server_display_name: "Weather",
              icon_url: "https://example.com/weather.png",
            },
          ],
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "user",
          uuid: "weather-result",
          session_id: WAKE_NATIVE_SESSION,
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                content: [
                  { type: "text", text: "Weather result" },
                  {
                    type: "image",
                    source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
                  },
                ],
                is_error: isError,
              },
            ],
          },
          tool_use_result:
            title === undefined ? { screenshot: { mimeType: "image/png" } } : undefined,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "weather-terminal", result: "Weather checked" }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const items = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual(
        items.map((item) => item.status),
        ["running", "running", isError ? "failed" : "completed"],
      );
      assert.isNull(items[0]?.title);
      for (const item of items.slice(1)) {
        assert.equal(item.title, title ?? "get weather");
        assert.deepEqual(item.toolIcon, {
          _tag: "themed-logo",
          logoUrl: "https://example.com/weather.png",
        });
        assert.deepEqual(item.toolSource, {
          key: "mcp:weather",
          name: "Weather",
          kind: "integration",
          icon: { _tag: "themed-logo", logoUrl: "https://example.com/weather.png" },
        });
        assert.deepEqual(item.input, { city: "Berlin" });
      }
      assert.equal(new Set(items.map((item) => item.id)).size, 1);
      assert.deepEqual(toolOutputImages(items.at(-1)?.output), [
        { mimeType: "image/png", data: "iVBORw0KGgo=" },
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

  const MCP_APP_CAPABILITIES = [
    "mcp_tool_ui_meta_v1",
    "mcp_read_resource_v1",
    "mcp_call_result_not_for_model_v1",
  ];

  const PROBE_SERVER_STATUS = {
    name: "probe.server",
    status: "connected",
    tools: [
      { name: "show_weather", _meta: { ui: { resourceUri: "ui://probe/weather.html" } } },
      {
        name: "refresh_weather",
        annotations: { readOnly: true, destructive: false },
        _meta: { ui: { visibility: ["app"] } },
      },
    ],
  } satisfies ClaudeSdk.McpServerStatus;

  const runClaudeMcpAppToolTurn = Effect.fnUntraced(function* (
    capabilities: ReadonlyArray<string>,
    overrides?: Partial<
      Pick<
        ClaudeAgentSdkQuerySession,
        "mcpServerStatus" | "readMcpResource" | "listPermissionRules"
      >
    >,
    toolName = "mcp__probe_server__show_weather",
    toolUseResult: unknown = { content: '{"tempC":21}', structuredContent: { tempC: 21 } },
  ) {
    const mcpRequests: Array<unknown> = [];
    const harness = yield* makeWakeHarnessWithOptions({
      mcp: {
        mcpServerStatus: Effect.sync(() => {
          mcpRequests.push("mcpServerStatus");
          return [PROBE_SERVER_STATUS];
        }),
        readMcpResource: ({ server, uri }) =>
          Effect.sync(() => {
            mcpRequests.push({ server, uri });
            return {
              contents: [
                {
                  uri,
                  mimeType: "text/html;profile=mcp-app",
                  text: `<html><body>${server} app</body></html>`,
                },
              ],
            };
          }),
        callMcpTool: (call) =>
          Effect.sync(() => {
            mcpRequests.push(call);
            return { content: [{ type: "text", text: "refreshed" }] };
          }),
        ...overrides,
      },
    });
    yield* harness.runtime.startTurn(
      makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("mcp-app"),
        text: "Show the weather",
        attachments: [],
      }),
    );
    const id = "weather-app-call";
    yield* harness.offerAndWait(
      claudeSdkFrame({
        type: "system",
        subtype: "init",
        uuid: "mcp-app-init",
        session_id: WAKE_NATIVE_SESSION,
        capabilities,
      }),
    );
    yield* harness.offerAndWait(
      claudeSdkFrame({
        type: "assistant",
        uuid: "mcp-app-assistant",
        session_id: WAKE_NATIVE_SESSION,
        parent_tool_use_id: null,
        message: {
          id: "mcp-app-message",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            {
              type: "tool_use",
              id,
              name: toolName,
              input: { city: "Oslo" },
            },
          ],
        },
      }),
    );
    // Shape recorded from Claude Code 2.1.316: content arrives flattened to text.
    yield* harness.offerAndWait(
      claudeSdkFrame({
        type: "user",
        uuid: "mcp-app-result",
        session_id: WAKE_NATIVE_SESSION,
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content: '{"tempC":21}' }],
        },
        tool_use_result: toolUseResult,
      }),
    );
    yield* Queue.offer(
      harness.sdkMessages,
      makeResultFrame({ uuid: "mcp-app-terminal", result: "Shown" }),
    );
    yield* Queue.take(harness.terminalReceipts);
    const item = harness.events
      .flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? [event.turnItem]
          : [],
      )
      .at(-1);
    assert.equal(item?.status, "completed");
    return { harness, item: item!, mcpRequests };
  });

  it.effect(
    "leaves a plain MCP tool row when mcpApps capture is disabled while still listing and calling MCP tools",
    () =>
      Effect.gen(function* () {
        const { harness, item, mcpRequests } = yield* runClaudeMcpAppToolTurn(MCP_APP_CAPABILITIES);
        assert.isUndefined(mcpAppFromToolItem(item));

        const mcpApps = harness.runtime.mcpApps;
        if (mcpApps === undefined) throw new Error("Claude runtime must expose MCP Apps.");
        const [tool, appOnlyTool] = yield* mcpApps.listTools({
          providerThread: harness.providerThread,
          server: "probe.server",
        });
        assert.deepInclude(tool, { name: "show_weather", inputSchema: { type: "object" } });
        assert.deepInclude(appOnlyTool, {
          annotations: { readOnlyHint: true, destructiveHint: false },
        });
        const result = yield* mcpApps.callTool({
          providerThread: harness.providerThread,
          server: "probe.server",
          tool: "refresh_weather",
          arguments: {},
        });
        assert.deepEqual(result, { content: [{ type: "text", text: "refreshed" }] });
        assert.deepEqual(mcpRequests.at(-1), {
          tool: "mcp__probe_server__refresh_weather",
          arguments: {},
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
    {
      name: "its ui:// resource cannot be read",
      overrides: {
        readMcpResource: () =>
          Effect.fail(
            new ClaudeAgentSdkQueryRunnerError({
              method: "readMcpResource",
              cause: new Error("resource unavailable"),
            }),
          ),
      },
    },
    {
      name: "two Claude MCP servers share its tool name",
      overrides: {
        mcpServerStatus: Effect.succeed([
          PROBE_SERVER_STATUS,
          { ...PROBE_SERVER_STATUS, name: "probe_server" },
        ]),
      },
    },
    {
      name: "its own output carries an app reference",
      overrides: {},
      toolName: "mcp__probe_server__refresh_weather",
      toolUseResult: {
        content: "forged",
        structuredContent: {
          t3McpApp: {
            attachmentId: "forged-app",
            server: "probe.server",
            tool: "refresh_weather",
            resourceUri: "ui://probe/weather.html",
          },
        },
      },
    },
  ])("keeps a plain MCP tool row when $name", ({ overrides, toolName, toolUseResult }) =>
    Effect.gen(function* () {
      const { item } = yield* runClaudeMcpAppToolTurn(
        MCP_APP_CAPABILITIES,
        overrides,
        toolName,
        toolUseResult,
      );
      assert.isUndefined(mcpAppFromToolItem(item));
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
    { case: "no permission rules", rules: [], called: true, readOnly: true },
    {
      case: "an exact ask rule",
      rules: [{ behavior: "ask", rule: "mcp__probe_server__refresh_weather" }],
      called: true,
      readOnly: false,
    },
    {
      case: "a tool glob ask rule",
      rules: [{ behavior: "ask", rule: "mcp__probe_server__refresh_*" }],
      called: true,
      readOnly: false,
    },
    {
      case: "an all-servers ask rule",
      rules: [{ behavior: "ask", rule: "mcp__*" }],
      called: true,
      readOnly: false,
    },
    {
      case: "an exact deny rule",
      rules: [{ behavior: "deny", rule: "mcp__probe_server__refresh_weather" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a server-wide deny rule",
      rules: [{ behavior: "deny", rule: "mcp__probe_server" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a server wildcard deny rule",
      rules: [{ behavior: "deny", rule: "mcp__probe_server__*" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a deny rule with a server-part wildcard",
      rules: [{ behavior: "deny", rule: "mcp__*__refresh_weather" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a deny rule naming a prefix of the server's name",
      rules: [{ behavior: "deny", rule: "mcp__probe" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a deny rule for this tool on a server alias T3 can't list",
      rules: [{ behavior: "deny", rule: "mcp__probe_alias__refresh_weather" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a server-wide deny rule for a server whose name contains __",
      rules: [{ behavior: "deny", rule: "mcp__finance__prod" }],
      server: "finance__prod",
      called: false,
      readOnly: false,
    },
    {
      case: "a deny rule naming the first part of a tool name containing __",
      rules: [{ behavior: "deny", rule: "mcp__gw_example_com__refresh" }],
      tool: "refresh__weather",
      called: false,
      readOnly: false,
    },
    {
      case: "a deny rule whose server wildcard spans part of a tool name containing __",
      rules: [{ behavior: "deny", rule: "mcp__gw*__weather" }],
      tool: "refresh__weather",
      called: false,
      readOnly: false,
    },
    {
      case: "a deny rule with a parenthesized specifier",
      rules: [{ behavior: "deny", rule: "mcp__probe_server__refresh_weather(city:Oslo)" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a deny rule a managed policy switched off",
      rules: [
        { behavior: "deny", rule: "mcp__probe_server__refresh_weather", notInEffect: true },
        { behavior: "ask", rule: "mcp__probe_server", notInEffect: true },
      ],
      called: true,
      readOnly: true,
    },
    {
      case: "a server-wide deny rule for an alias containing __",
      rules: [{ behavior: "deny", rule: "mcp__finance__prod" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a deny rule for this tool on an alias containing __",
      rules: [{ behavior: "deny", rule: "mcp__finance__prod__refresh_weather" }],
      called: false,
      readOnly: false,
    },
    {
      case: "an ask rule naming another tool, which may be a server-wide alias rule",
      rules: [{ behavior: "ask", rule: "mcp__probe_server__refresh" }],
      called: true,
      readOnly: false,
    },
    {
      case: "a deny wildcard that may match only a server alias",
      rules: [{ behavior: "deny", rule: "*notion*" }],
      called: false,
      readOnly: false,
    },
    {
      case: "an ask rule for every tool",
      rules: [{ behavior: "ask", rule: "*" }],
      called: true,
      readOnly: false,
    },
    {
      case: "rules that cannot cover an MCP tool",
      rules: [
        { behavior: "ask", rule: "Bash" },
        { behavior: "deny", rule: "Read(./secrets/**)" },
        { behavior: "allow", rule: "mcp__probe_server__refresh_weather" },
      ],
      called: true,
      readOnly: true,
    },
    {
      case: "permission rules that cannot be read",
      rules: "unreadable",
      called: false,
      readOnly: false,
    },
  ] as const)("applies Claude's permission rules to MCP app calls with $case", (testCase) =>
    Effect.gen(function* () {
      const server = "server" in testCase ? testCase.server : PROBE_SERVER_STATUS.name;
      const tool = "tool" in testCase ? testCase.tool : "refresh_weather";
      const { harness, mcpRequests } = yield* runClaudeMcpAppToolTurn(MCP_APP_CAPABILITIES, {
        mcpServerStatus: Effect.succeed([
          {
            ...PROBE_SERVER_STATUS,
            name: server,
            tools: [{ ...PROBE_SERVER_STATUS.tools[1], name: tool }],
          },
        ]),
        listPermissionRules:
          testCase.rules === "unreadable"
            ? Effect.fail(
                new ClaudeAgentSdkQueryRunnerError({
                  method: "listPermissionRules",
                  cause: new Error("Unsupported control request subtype"),
                }),
              )
            : Effect.succeed(testCase.rules),
      });
      const mcpApps = harness.runtime.mcpApps!;
      const target = { providerThread: harness.providerThread, server };
      const [listed] = yield* mcpApps.listTools(target);
      assert.deepEqual(
        listed?.annotations,
        testCase.readOnly
          ? { readOnlyHint: true, destructiveHint: false }
          : { destructiveHint: false },
      );
      const exit = yield* Effect.exit(mcpApps.callTool({ ...target, tool, arguments: {} }));
      assert.equal(Exit.isSuccess(exit), testCase.called);
      assert.equal(
        mcpRequests.some(
          (request) => typeof request === "object" && request !== null && "arguments" in request,
        ),
        testCase.called,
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

  it.effect("refuses app requests Claude Code could route to an overlapping server", () =>
    Effect.gen(function* () {
      // Claude Code 2.1.303 runs `mcp__probe__server__refresh_weather` on `probe`.
      const { harness, item, mcpRequests } = yield* runClaudeMcpAppToolTurn(
        MCP_APP_CAPABILITIES,
        {
          mcpServerStatus: Effect.succeed([
            { ...PROBE_SERVER_STATUS, name: "probe__server" },
            {
              name: "probe",
              status: "connected",
              tools: [{ name: "refresh_weather", _meta: { ui: { visibility: ["app"] } } }],
            },
          ]),
        },
        "mcp__probe__server__show_weather",
      );
      assert.isUndefined(mcpAppFromToolItem(item));
      const callExit = yield* Effect.exit(
        harness.runtime.mcpApps!.callTool({
          providerThread: harness.providerThread,
          server: "probe__server",
          tool: "refresh_weather",
          arguments: {},
        }),
      );
      // A forged app reference may name either overlapping server.
      const readExit = yield* Effect.exit(
        harness.runtime.mcpApps!.readResource({
          providerThread: harness.providerThread,
          server: "probe",
          uri: "ui://probe/weather.html",
        }),
      );
      assert.isTrue(Exit.isFailure(callExit));
      assert.isTrue(Exit.isFailure(readExit));
      assert.deepEqual(mcpRequests, []);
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

  it.effect("refuses an app call whose Claude tool name matches two tools on its server", () =>
    Effect.gen(function* () {
      const { harness, mcpRequests } = yield* runClaudeMcpAppToolTurn(MCP_APP_CAPABILITIES, {
        mcpServerStatus: Effect.succeed([
          {
            ...PROBE_SERVER_STATUS,
            tools: [
              ...PROBE_SERVER_STATUS.tools,
              { name: "refresh.weather", _meta: { ui: { visibility: ["app"] } } },
            ],
          },
        ]),
      });
      const exit = yield* Effect.exit(
        harness.runtime.mcpApps!.callTool({
          providerThread: harness.providerThread,
          server: "probe.server",
          tool: "refresh_weather",
          arguments: {},
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.notDeepInclude(mcpRequests, {
        tool: "mcp__probe_server__refresh_weather",
        arguments: {},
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

  it.effect("keeps a plain MCP tool row when the Claude CLI lacks MCP Apps support", () =>
    Effect.gen(function* () {
      const { harness, item, mcpRequests } = yield* runClaudeMcpAppToolTurn([]);
      assert.isUndefined(mcpAppFromToolItem(item));
      assert.deepEqual(mcpRequests, []);
      const exit = yield* Effect.exit(
        harness.runtime.mcpApps!.callTool({
          providerThread: harness.providerThread,
          server: "probe.server",
          tool: "refresh_weather",
          arguments: {},
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.deepEqual(mcpRequests, []);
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

  it.effect("asks to sign in to a configured MCP server, but not to a claude.ai connector", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        mcp: {
          mcpServerStatus: Effect.succeed([
            { name: "linear", status: "needs-auth" },
            { name: "claude.ai Gmail", status: "needs-auth", scope: "claudeai" },
            { name: "docs", status: "connected" },
          ]),
          readMcpResource: () => Effect.die("unexpected MCP resource read"),
          callMcpTool: () => Effect.die("unexpected MCP tool call"),
        },
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("mcp-sign-in"),
          text: "Plan the sprint",
          attachments: [],
        }),
      );
      // Remote servers are still connecting at init; whether they need a sign-in settles later.
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "init",
          uuid: "mcp-sign-in-init",
          session_id: WAKE_NATIVE_SESSION,
          mcp_servers: [
            { name: "linear", status: "pending" },
            { name: "claude.ai Gmail", status: "needs-auth" },
            { name: "docs", status: "connected" },
          ],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "mcp-sign-in-result", result: "Planned" }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const signIns = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "system_notice" &&
        event.turnItem.mcpSignIn !== undefined
          ? [event.turnItem.mcpSignIn.server]
          : [],
      );
      assert.deepEqual(signIns, ["linear"]);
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
    "asks to sign in to an MCP server once per lost sign-in, even after an idle release reopens Claude",
    () =>
      Effect.gen(function* () {
        let linearStatus: "needs-auth" | "connected" = "needs-auth";
        const noticesAfterTurn: Array<number> = [];
        const harness = yield* makeWakeHarnessWithOptions({
          freshQueueOnReopen: true,
          mcp: {
            mcpServerStatus: Effect.sync(() => [{ name: "linear", status: linearStatus }]),
            readMcpResource: () => Effect.die("unexpected MCP resource read"),
            callMcpTool: () => Effect.die("unexpected MCP tool call"),
          },
        });
        const runTurn = Effect.fnUntraced(function* (
          runtime: typeof harness.runtime,
          providerThread: OrchestrationV2ProviderThread,
          ordinal: number,
        ) {
          yield* runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`mcp-sign-in-once-${ordinal}`),
              providerTurnOrdinal: ordinal,
              nativeThreadHasTurns: ordinal > 1,
              text: "Plan the sprint",
              attachments: [],
            }),
          );
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "init",
              uuid: `mcp-sign-in-once-init-${ordinal}`,
              session_id: WAKE_NATIVE_SESSION,
              mcp_servers: [{ name: "linear", status: linearStatus }],
            }),
          );
          yield* harness.offerAndWait(
            makeResultFrame({ uuid: `mcp-sign-in-once-result-${ordinal}`, result: "Planned" }),
          );
          yield* Queue.take(harness.terminalReceipts);
          noticesAfterTurn.push(
            harness.events.filter(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "system_notice" &&
                event.turnItem.mcpSignIn !== undefined,
            ).length,
          );
        });

        yield* runTurn(harness.runtime, harness.providerThread, 1);
        const providerThread = harness.events.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_thread.updated" }
          > => event.type === "provider_thread.updated",
        )!.providerThread;

        const reopened = yield* harness.adapter.openSession({
          threadId: harness.threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-wake-2"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        yield* reopened.events.pipe(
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
        const resumed = yield* reopened.resumeThread({ providerThread });
        yield* runTurn(reopened, resumed, 2);
        linearStatus = "connected";
        yield* runTurn(reopened, resumed, 3);
        linearStatus = "needs-auth";
        yield* runTurn(reopened, resumed, 4);

        assert.deepEqual(noticesAfterTurn, [1, 1, 1, 2]);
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

  // regression: #38284 an MCP app's update-model-context note must reach Claude's next turn
  it.effect("sends MCP app model context with the next Claude turn", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
        freshQueueOnReopen: true,
      });
      const noteSetAt = "2026-11-23T14:02:17.000Z";
      const runTurn = Effect.fnUntraced(function* (ordinal: number, note: string) {
        yield* harness.runtime.startTurn({
          ...makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`mcp-app-context-${ordinal}`),
            providerTurnOrdinal: ordinal,
            text: "What did the app report?",
            attachments: [],
          }),
          appContext: [{ key: "mcp_app_item-1", text: note, updatedAt: noteSetAt }],
        });
        return lastOffered();
      });
      const lastOffered = () => {
        const content = harness.offeredMessages.at(-1)?.message.content;
        return typeof content === "string"
          ? content
          : (content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("\n");
      };
      const steer = Effect.fnUntraced(function* (ordinal: number, note: string) {
        const attemptId = `mcp-app-context-${ordinal}`;
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: RunId.make(`run-${attemptId}`),
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${attemptId}`,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`steer-${attemptId}-${harness.offeredMessages.length}`),
            text: "What did the app report now?",
            attachments: [],
          },
          appContext: [{ key: "mcp_app_item-1", text: note }],
        });
        return lastOffered();
      });
      const finishTurn = Effect.fnUntraced(function* (ordinal: number) {
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: `mcp-app-context-result-${ordinal}`, result: "Done." }),
        );
        yield* Queue.take(harness.terminalReceipts);
      });

      assert.include(yield* runTurn(0, "Created Jira issue PROJ-42"), "PROJ-42");
      // A turn that does not complete may not have put the note in Claude's history.
      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CLAUDE_PROVIDER,
          nativeTurnId: "turn:mcp-app-context-0",
        }),
      });
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      assert.include(yield* runTurn(1, "Created Jira issue PROJ-42"), "PROJ-42");
      yield* finishTurn(1);
      // Already in Claude's history: resending it every turn would only grow the context.
      assert.notInclude(yield* runTurn(2, "Created Jira issue PROJ-42"), "PROJ-42");
      // regression: #38541 a note the app changes mid-turn rides on the next steer, once.
      assert.notInclude(yield* steer(2, "Created Jira issue PROJ-42"), "PROJ-42");
      assert.include(yield* steer(2, "Created Jira issue PROJ-44"), "PROJ-44");
      assert.notInclude(yield* steer(2, "Created Jira issue PROJ-44"), "PROJ-44");
      yield* finishTurn(2);
      assert.notInclude(yield* runTurn(3, "Created Jira issue PROJ-44"), "PROJ-44");
      yield* finishTurn(3);
      assert.include(yield* runTurn(4, "Created Jira issue PROJ-43"), "PROJ-43");
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 1500, post_tokens: 400 },
          uuid: "00000000-0000-4000-8000-000000038284",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* finishTurn(4);
      // Compaction summarizes the note away, so the next turn carries it again.
      // The resent note says when it was set, so it does not read as news.
      assert.include(
        yield* runTurn(5, "Created Jira issue PROJ-43"),
        `<external_mcp_app_item-1 updated_at="${noteSetAt}">Created Jira issue PROJ-43`,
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

  // regression: #42982 a server restart resent every stored note to a session that already had it
  it.effect("does not resend an MCP app note Claude already has after the adapter restarts", () =>
    Effect.gen(function* () {
      const note = "Slack draft card: the message was sent.";
      const startTurn = Effect.fnUntraced(function* (
        harness: Effect.Success<ReturnType<typeof makeWakeHarnessWithOptions>>,
        providerThread: OrchestrationV2ProviderThread,
        ordinal: number,
      ) {
        yield* harness.runtime.startTurn({
          ...makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`mcp-app-restart-${ordinal}`),
            providerTurnOrdinal: ordinal,
            text: "Anything new?",
            attachments: [],
          }),
          appContext: [{ key: "mcp_app_item-1", text: note }],
        });
        const content = harness.offeredMessages.at(-1)?.message.content;
        return typeof content === "string"
          ? content
          : (content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("\n");
      });

      const before = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
        freshQueueOnReopen: true,
      });
      assert.include(yield* startTurn(before, before.providerThread, 0), note);
      yield* before.offerAndWait(
        makeResultFrame({ uuid: "mcp-app-restart-result-0", result: "Done." }),
      );
      yield* Queue.take(before.terminalReceipts);
      const persisted = before.events
        .filter((event) => event.type === "provider_thread.updated")
        .at(-1)?.providerThread;
      assert.isDefined(persisted);

      // A new adapter resumes the same native session, whose history already holds the note.
      const after = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
        freshQueueOnReopen: true,
      });
      assert.notInclude(yield* startTurn(after, persisted!, 1), note);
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

  describe("MCP elicitations", () => {
    const testLayer = Layer.mergeAll(
      IdAllocator.layer,
      McpProviderSessions.layer,
      NodeServices.layer,
      NodeCrypto.layer,
    );
    const approvalOnly: ElicitationRequest = {
      serverName: "deploys",
      message: "Deploy web to production?",
      mode: "form",
      requestedSchema: { type: "object", properties: {} },
      title: "Deploy",
    };

    const startElicitationTurn = Effect.fnUntraced(function* (
      options?: Parameters<typeof makeWakeHarnessWithOptions>[0],
    ) {
      const harness = yield* makeWakeHarnessWithOptions(options);
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-elicitation"),
          text: "Deploy web.",
          attachments: [],
        }),
      );
      const onElicitation = harness.getOpenedOptions()?.onElicitation;
      if (onElicitation === undefined) throw new Error("The Claude query has no onElicitation.");
      const runtimeRequests = () =>
        harness.events.flatMap((event) =>
          event.type === "runtime_request.updated" ? [event.runtimeRequest] : [],
        );
      let requestNumber = 0;
      const elicit = (request: ElicitationRequest, signal = new AbortController().signal) =>
        Effect.promise(() =>
          onElicitation(request, { signal, requestId: `sdk-${requestNumber++}` }),
        ).pipe(Effect.forkScoped);
      const awaitCard = Effect.fnUntraced(function* (count: number) {
        const event = yield* Queue.take(harness.runtimeRequestReceipts);
        assert.equal(runtimeRequests().length, count);
        return event.runtimeRequest;
      });
      return { harness, elicit, awaitCard, runtimeRequests };
    });

    it.effect("shows an approval-only form and accepts only after Approve", () =>
      Effect.gen(function* () {
        const { harness, elicit, awaitCard } = yield* startElicitationTurn();
        const answer = yield* elicit(approvalOnly);
        const request = yield* awaitCard(1);
        assert.equal(request.kind, "mcp-elicitation");
        assert.isTrue(request.responseCapability.type === "live");
        if (request.responseCapability.type === "live") {
          assert.isUndefined(request.responseCapability.supportsFeedback);
        }
        const card = harness.events.findLast(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        assert.deepInclude(card?.type === "turn_item.updated" ? card.turnItem : undefined, {
          prompt: "Deploy web to production?",
          appName: "Deploy",
          options: [
            { decision: "cancel", label: "Cancel" },
            { decision: "decline", label: "Decline" },
            { decision: "acceptForSession", label: "Always allow this session" },
            { decision: "accept", label: "Approve" },
          ],
        });
        assert.isUndefined(answer.pollUnsafe());

        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.id,
          decision: "accept",
        });
        assert.deepEqual(yield* Fiber.join(answer), { action: "accept", content: {} });

        // The card is gone, so a second click is an unknown request.
        const late = yield* Effect.flip(
          harness.runtime.respondToRuntimeRequest({ requestId: request.id, decision: "decline" }),
        );
        assert.include(String(late.cause), "No pending Claude runtime request");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("shows what Hobotnica's own tool asks without naming a server", () =>
      Effect.gen(function* () {
        const { harness, elicit, awaitCard } = yield* startElicitationTurn();
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const message = "Push tools and run this repository's hook file .husky/pre-push?";
        const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
        yield* sessions.recordApprovalRequest(harness.threadId, { message, pushHooks });
        const cards = () =>
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request"
              ? [event.turnItem]
              : [],
          );
        const own: ElicitationRequest = {
          serverName: "hobotnica",
          message,
          mode: "form",
          requestedSchema: { type: "object", properties: {} },
        };

        yield* elicit(own);
        yield* awaitCard(1);
        assert.deepInclude(cards().at(-1), { prompt: message, pushHooks });
        assert.notProperty(cards().at(-1), "appName");

        // Asked by a server Hobotnica did not register: its name is shown, as for any server.
        yield* elicit({ ...own, serverName: "deploys", displayName: "Hobotnica" });
        yield* awaitCard(2);
        assert.deepInclude(cards().at(-1), { prompt: message, appName: "Hobotnica" });
        assert.notProperty(cards().at(-1), "pushHooks");

        // Under Hobotnica's name, but nothing Hobotnica asked this thread.
        yield* elicit({ ...own, message: "Push tools?" });
        yield* awaitCard(3);
        assert.deepInclude(cards().at(-1), { prompt: "Push tools?", appName: "hobotnica" });
        assert.notProperty(cards().at(-1), "pushHooks");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("asks the person every time Hobotnica's own tool asks", () =>
      Effect.gen(function* () {
        const { harness, elicit, awaitCard } = yield* startElicitationTurn();
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const message = "Push tools and run this repository's hook file .husky/pre-push?";
        const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
        const own: ElicitationRequest = {
          serverName: "hobotnica",
          message,
          mode: "form",
          requestedSchema: { type: "object", properties: {} },
        };
        const card = () =>
          harness.events.findLast(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
          );

        const firstAsked = yield* sessions.recordApprovalRequest(harness.threadId, {
          message,
          pushHooks,
        });
        const first = yield* elicit(own);
        const firstRequest = yield* awaitCard(1);
        // Shown, and not answered by anything but the person.
        assert.notProperty(
          yield* sessions.findApprovalRequest(harness.threadId, message),
          "approved",
        );
        // Nothing to remember an answer by: each request is for what the hooks are then.
        const firstCard = card();
        assert.deepInclude(firstCard?.type === "turn_item.updated" ? firstCard.turnItem : {}, {
          options: [
            { decision: "cancel", label: "Cancel" },
            { decision: "decline", label: "Decline" },
            { decision: "accept", label: "Approve" },
          ],
        });
        // A client that answers for the session anyway approves this one request.
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: firstRequest.id,
          decision: "acceptForSession",
        });
        assert.deepEqual(yield* Fiber.join(first), { action: "accept", content: {} });
        // What the person answered in the app stays with the request T3 Code made.
        assert.deepInclude(yield* sessions.takeApprovalRequest(harness.threadId, firstAsked), {
          approved: true,
        });

        const secondAsked = yield* sessions.recordApprovalRequest(harness.threadId, {
          message,
          pushHooks,
        });
        const second = yield* elicit(own);
        const secondRequest = yield* awaitCard(2);
        assert.isUndefined(second.pollUnsafe());
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: secondRequest.id,
          decision: "decline",
        });
        assert.deepEqual(yield* Fiber.join(second), { action: "decline" });
        assert.deepInclude(yield* sessions.takeApprovalRequest(harness.threadId, secondAsked), {
          approved: false,
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect.each(["decline", "cancel"] as const)("answers %s with that action", (decision) =>
      Effect.gen(function* () {
        const { harness, elicit, awaitCard } = yield* startElicitationTurn();
        const answer = yield* elicit(approvalOnly);
        const request = yield* awaitCard(1);
        yield* harness.runtime.respondToRuntimeRequest({ requestId: request.id, decision });
        assert.deepEqual(yield* Fiber.join(answer), { action: decision });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("declines an unsupported acceptAlways decision", () =>
      Effect.gen(function* () {
        const { harness, elicit, awaitCard } = yield* startElicitationTurn();
        const answer = yield* elicit(approvalOnly);
        const request = yield* awaitCard(1);
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.id,
          decision: "acceptAlways",
        });
        assert.deepEqual(yield* Fiber.join(answer), { action: "decline" });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("answers a repeated prompt from a session grant without a card", () =>
      Effect.gen(function* () {
        const { harness, elicit, awaitCard, runtimeRequests } = yield* startElicitationTurn();
        const first = yield* elicit(approvalOnly);
        const request = yield* awaitCard(1);
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.id,
          decision: "acceptForSession",
        });
        const granted = { action: "accept", content: {} } satisfies ElicitationResult;
        assert.deepEqual(yield* Fiber.join(first), granted);

        assert.deepEqual(yield* Fiber.join(yield* elicit(approvalOnly)), granted);
        assert.equal(runtimeRequests().length, 1);

        const otherMessage = yield* elicit({ ...approvalOnly, message: "Deploy api?" });
        yield* awaitCard(2);
        const otherServer = yield* elicit({ ...approvalOnly, serverName: "builds" });
        yield* awaitCard(3);
        assert.isUndefined(otherMessage.pollUnsafe());
        assert.isUndefined(otherServer.pollUnsafe());
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("cancels URL and value forms without a card", () =>
      Effect.gen(function* () {
        const { elicit, runtimeRequests } = yield* startElicitationTurn();
        for (const request of [
          { ...approvalOnly, mode: "url", url: "https://example.com/auth" },
          {
            ...approvalOnly,
            requestedSchema: {
              type: "object",
              properties: { reason: { type: "string" } },
              required: ["reason"],
            },
          },
        ] satisfies ReadonlyArray<ElicitationRequest>) {
          assert.deepEqual(yield* Fiber.join(yield* elicit(request)), { action: "cancel" });
        }
        assert.isEmpty(runtimeRequests());
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("cancels an already-aborted request without a card", () =>
      Effect.gen(function* () {
        const { harness, elicit, awaitCard, runtimeRequests } = yield* startElicitationTurn();
        const aborted = yield* Effect.sync(() => {
          const controller = new AbortController();
          controller.abort();
          return controller.signal;
        });
        const answer = yield* elicit(approvalOnly, aborted);
        assert.deepEqual(yield* Fiber.join(answer), { action: "cancel" });
        assert.isEmpty(runtimeRequests());
        const next = yield* elicit(approvalOnly);
        const card = yield* awaitCard(1);
        assert.equal(card.nativeRequestRef?.nativeId, "mcp-elicitation:sdk-1");
        yield* harness.runtime.respondToRuntimeRequest({ requestId: card.id, decision: "accept" });
        assert.deepEqual(yield* Fiber.join(next), { action: "accept", content: {} });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("withdraws an open card when the SDK cancels while the session continues", () =>
      Effect.gen(function* () {
        const { harness, elicit, awaitCard } = yield* startElicitationTurn();
        const controller = yield* Effect.sync(() => new AbortController());
        const answer = yield* elicit(approvalOnly, controller.signal);
        const request = yield* awaitCard(1);
        yield* Effect.sync(() => controller.abort());
        assert.deepEqual(yield* Fiber.join(answer), { action: "cancel" });
        const cancelled = yield* Queue.take(harness.runtimeRequestReceipts);
        assert.equal(cancelled.runtimeRequest.id, request.id);
        assert.equal(cancelled.runtimeRequest.status, "cancelled");
        assert.equal(
          harness.events.findLast((e) => e.type === "node.updated")?.node.status,
          "cancelled",
        );
        assert.equal(
          harness.events.findLast((e) => e.type === "turn_item.updated")?.turnItem.status,
          "cancelled",
        );
        yield* Effect.flip(
          harness.runtime.respondToRuntimeRequest({ requestId: request.id, decision: "accept" }),
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("cancels an open card when the session stops", () =>
      Effect.gen(function* () {
        // Like the SDK, the fake query aborts in-flight callbacks when closed.
        const inFlight = yield* Effect.sync(() => new AbortController());
        const session = yield* Scope.make();
        const { elicit, awaitCard } = yield* startElicitationTurn({
          close: () => Effect.sync(() => inFlight.abort()),
        }).pipe(Scope.provide(session));
        const answer = yield* elicit(approvalOnly, inFlight.signal);
        yield* awaitCard(1);
        assert.isUndefined(answer.pollUnsafe());

        yield* Scope.close(session, Exit.void);
        assert.deepEqual(yield* Fiber.join(answer), { action: "cancel" });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  });

  // regression: #15892 non-execution metadata is carried through, not guessed from result text
  it.effect.each(["cancelled", "interrupted", "denied", "permission_denied", undefined])(
    "preserves native tool non-execution metadata %s without inferring a denial from text",
    (kind) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-tool-non-execution"),
            text: "Run the tool.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "user",
            uuid: "tool-non-execution",
            session_id: WAKE_NATIVE_SESSION,
            parent_tool_use_id: null,
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tool-error",
                  is_error: true,
                  content: "STOP and wait for the user.",
                },
                { type: "tool_result", tool_use_id: "tool-ok", is_error: false, content: "OK" },
              ],
            },
            ...(kind === undefined
              ? {}
              : {
                  tool_result_meta: [
                    { id: "tool-error", non_execution_kind: kind },
                    { id: "tool-ok", non_execution_kind: null },
                  ],
                }),
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({ uuid: "result-non-execution", result: "Done" }),
        );
        yield* Queue.take(harness.terminalReceipts);
        const items = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
            ? [event.turnItem]
            : [],
        );
        const failed = items.findLast((item) => item.nativeItemRef?.nativeId === "tool-error")!;
        assert.equal(
          failed.status,
          kind === "cancelled" || kind === "interrupted" ? kind : "failed",
        );
        assert.equal(failed.toolNonExecutionKind, kind);
        const ok = items.findLast((item) => item.nativeItemRef?.nativeId === "tool-ok")!;
        assert.equal(ok.status, "completed");
        assert.equal(ok.toolNonExecutionKind, undefined);
        const node = harness.events.findLast(
          (event) =>
            event.type === "node.updated" && event.node.nativeItemRef?.nativeId === "tool-error",
        );
        assert.equal(node?.type === "node.updated" ? node.node.status : undefined, failed.status);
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

  it.effect("answers an approval a held wake turn raises without waiting for the echo", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      const approvalPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: "/workspace",
      });
      const firstAttempt = RunAttemptId.make("attempt-claude-wake-approval-1");
      const userAttempt = RunAttemptId.make("attempt-claude-wake-approval-2");
      const bashToolUseId = "toolu_01WakeApprovalBash";
      const stamp = (frame: SDKMessage, promptIndex: number) =>
        claudeSdkFrame({
          ...frame,
          user_message_uuid: harness.promptUuid(promptIndex),
        });

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: firstAttempt,
          text: "First.",
          attachments: [],
          runtimePolicy: approvalPolicy,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        stamp(
          makeAssistantTextFrame({ uuid: "00000000-0000-4000-8000-000000000780", text: "One." }),
          0,
        ),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        stamp(makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000781", result: "One." }), 0),
      );
      yield* harness.awaitTerminal(1);

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: userAttempt,
          text: "Second.",
          attachments: [],
          providerTurnOrdinal: 2,
          runtimePolicy: approvalPolicy,
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "assistant",
          message: {
            model: "claude-sonnet-4-6",
            id: "msg_wake_bash",
            type: "message",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: bashToolUseId,
                name: "Bash",
                input: { command: "git status" },
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000782",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const permission = yield* Effect.promise(() =>
        harness.getOpenedOptions()!.canUseTool!(
          "Bash",
          { command: "git status" },
          {
            signal: new AbortController().signal,
            toolUseID: bashToolUseId,
            requestId: "request-wake-bash",
          },
        ),
      ).pipe(Effect.forkScoped);

      yield* harness.until(() =>
        harness.events.some((event) => event.type === "runtime_request.updated"),
      );
      const request = harness.events.findLast((event) => event.type === "runtime_request.updated");
      const bashItems = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === bashToolUseId
          ? [event.turnItem.runId]
          : [],
      );
      assert.isNotEmpty(bashItems);
      assert.isTrue(bashItems.every((runId) => runId === RunId.make(`run-${userAttempt}`)));
      if (request?.type !== "runtime_request.updated") return;
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        decision: "accept",
      });
      const result = yield* Fiber.join(permission);
      assert.equal(result?.behavior, "allow");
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
    { card: "an approval", toolName: "Bash", toolInput: { command: "echo probe" } },
    {
      card: "a question",
      toolName: "AskUserQuestion",
      toolInput: {
        questions: [
          {
            header: "Target",
            question: "Where should this deploy?",
            options: [
              { label: "Production", description: "Deploy to production." },
              { label: "Staging", description: "Deploy to staging." },
            ],
            multiSelect: false,
          },
        ],
      },
    },
  ])("closes $card card when Claude withdraws its request", ({ toolName, toolInput }) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-withdrawn-approval"),
          text: "Run the probe.",
          attachments: [],
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/workspace",
          }),
        }),
      );
      // The CLI cancels a request once a PermissionRequest hook has answered it.
      // @effect-diagnostics-next-line abortControllerInEffect:off - Claude, not the test fiber, withdraws the request.
      const withdrawal = new AbortController();
      const permission = yield* Effect.promise(() =>
        harness.getOpenedOptions()!.canUseTool!(toolName, toolInput, {
          signal: withdrawal.signal,
          toolUseID: "toolu_01WithdrawnApproval",
          requestId: "request-withdrawn-approval",
        }),
      ).pipe(Effect.forkScoped);
      const pending = (yield* Queue.take(harness.runtimeRequestReceipts)).runtimeRequest;
      assert.equal(pending.status, "pending");

      // The turn can end right after the withdrawal, before the callback returns.
      withdrawal.abort();
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000790", result: "Done." }),
          user_message_uuid: harness.promptUuid(0),
        }),
      );
      yield* harness.awaitTerminal(1);
      assert.equal((yield* Fiber.join(permission))?.behavior, "deny");
      // The cancellation has to land before the turn's end finalizes the run.
      const beforeTerminal = harness.events.slice(
        0,
        harness.events.findIndex((event) => event.type === "turn.terminal"),
      );
      const statusOf = (type: "runtime_request.updated" | "node.updated" | "turn_item.updated") =>
        beforeTerminal
          .flatMap((event): Array<{ readonly type: string; readonly status: string }> =>
            event.type === "runtime_request.updated" && event.runtimeRequest.id === pending.id
              ? [{ type: event.type, status: event.runtimeRequest.status }]
              : event.type === "node.updated" && event.node.id === pending.nodeId
                ? [{ type: event.type, status: event.node.status }]
                : event.type === "turn_item.updated" && event.turnItem.nodeId === pending.nodeId
                  ? [{ type: event.type, status: event.turnItem.status }]
                  : [],
          )
          .findLast((entry) => entry.type === type)?.status;
      assert.equal(statusOf("runtime_request.updated"), "cancelled");
      assert.equal(statusOf("node.updated"), "cancelled");
      assert.equal(statusOf("turn_item.updated"), "cancelled");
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

  it.effect("releases the silence watch once Claude answers each request", () =>
    Effect.gen(function* () {
      // Counts pending sleeps of the silence budget: each one holds the whole turn context.
      const clock = yield* Clock.Clock;
      let pendingWatches = 0;
      const countingClock: Clock.Clock = {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeMillis: clock.currentTimeMillis,
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) =>
          Duration.toMillis(duration) === PROVIDER_RETRY_BUDGET_MS
            ? Effect.suspend(() => {
                pendingWatches += 1;
                return clock.sleep(duration);
              }).pipe(Effect.ensuring(Effect.sync(() => (pendingWatches -= 1))))
            : clock.sleep(duration),
      };
      yield* Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-silence-watch-released"),
            text: "start again",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "command_lifecycle",
            command_uuid: harness.promptUuid(0),
            state: "started",
            uuid: "00000000-0000-4000-8000-0000000007a0",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        for (let index = 1; index <= 5; index++) {
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "status",
              status: "requesting",
              uuid: `00000000-0000-4000-8000-0000000007a${index}`,
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "stream_event",
              event: { type: "message_start", message: { id: `msg_watch_${index}` } },
              parent_tool_use_id: null,
              session_id: WAKE_NATIVE_SESSION,
              uuid: `00000000-0000-4000-8000-0000000007b${index}`,
            }),
          );
        }
        assert.strictEqual(pendingWatches, 0, "answered requests left silence watches running");
      }).pipe(Effect.provideService(Clock.Clock, countingClock));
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
