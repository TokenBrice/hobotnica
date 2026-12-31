import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CodexSettings,
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderSession,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderSetupError,
  RunAttemptId,
  RunId,
  type ServerProviderUsageLimits,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/testing/replay";
import * as CodexError from "effect-codex-app-server/errors";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as PlatformError from "effect/PlatformError";
import { TestClock } from "effect/testing";
import { ChildProcessSpawner } from "effect/process";
import * as Scope from "effect/Scope";
import { AgentScope } from "@hobotnica/shared/AgentScope";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { applyUsageLimitsUpdate } from "@hobotnica/provider-core/server/usageLimits";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { chiefOfStaffOrchestrationSection } from "@hobotnica/provider-core/server/orchestrationInstructions";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { usageHeadroom } from "../../lib/usageLimits.ts";
import { codexRateLimitsToLimits } from "../../provider/codexUsageLimits.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../../provider/CodexDeveloperInstructions.testkit.ts";
import { resolveProviderCompatibility } from "../../provider/providerCompatibility.ts";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";
import { type CodexAdapterV2Options } from "./CodexAdapterV2.types.ts";
import { codexProviderTurnTokenUsage } from "./codexTurnOutcome.ts";
import {
  CodexAppServerClientFactory,
  layerAppServerClientFactoryWithSpawn,
  makeCodexAppServerProtocolLogger,
  makeCodexAppServerSpawnCommand,
} from "./codexAppServer.ts";
import { CODEX_THREAD_CONFIG, buildCodexTurnStartParams } from "./codexTurnStart.ts";
import { CODEX_DRIVER_KIND } from "./codexIdentity.ts";
import { CODEX_DEFAULT_INSTANCE_ID } from "./CodexAdapterV2.testkit.ts";
import * as CodexAdapterV2Testkit from "./CodexAdapterV2.testkit.ts";
import {
  encodeReplayTranscriptJson,
  decodeReplayTranscriptJson,
  encodeStringJson,
  DEFAULT_CODEX_SETTINGS,
  CODEX_TEST_MODEL_SELECTION,
  CODEX_TEST_RUNTIME_POLICY,
  CODEX_TEST_THREAD_TITLE,
  makeCodexTestTurnInput,
  makeCodexReplayTurn,
  codexReplayPreamble,
  withConfigReadBeforeTurnStart,
  withConfigReads,
  makeCodexReplayTranscript,
  withReplayRequestId,
  makeCodexReplayHarness,
} from "./CodexAdapterV2.testkit.ts";
import { provideAdapterTestServices } from "./adapterTestServices.testkit.ts";

const decodeRecordedEntry = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ frame: Schema.Unknown })),
);
const isProviderAdapterEventStreamError = Schema.is(
  ProviderAdapter.ProviderAdapterEventStreamError,
);

describe("CodexAdapterV2 context usage", () => {
  it("uses the current context rather than cumulative processed tokens", () => {
    const usage = codexProviderTurnTokenUsage(
      {
        total: {
          totalTokens: 180_000,
          inputTokens: 160_000,
          cachedInputTokens: 20_000,
          outputTokens: 20_000,
          reasoningOutputTokens: 5_000,
        },
        last: {
          totalTokens: 50_000,
          inputTokens: 45_000,
          cachedInputTokens: 10_000,
          outputTokens: 5_000,
          reasoningOutputTokens: 1_000,
        },
        modelContextWindow: 200_000,
      },
      "2026-08-29T00:00:00.000Z",
    );

    assert.deepEqual(usage, {
      usedTokens: 50_000,
      maxTokens: 200_000,
      inputTokens: 45_000,
      cachedInputTokens: 10_000,
      outputTokens: 5_000,
      reasoningOutputTokens: 1_000,
      updatedAt: "2026-08-29T00:00:00.000Z",
    });
  });
});

describe("CodexAdapterV2 runtime policy", () => {
  it.effect.each([undefined, false, true])(
    "selects native collaboration modes without prompt overrides with hasHobotnicaMcp=%s",
    (hasHobotnicaMcp) =>
      Effect.gen(function* () {
        for (const interactionMode of ["plan", "default"] as const) {
          for (const reasoningEffort of [undefined, "high"] as const) {
            const params = yield* buildCodexTurnStartParams({
              nativeThreadId: "native-mode-switch",
              codexInput: [{ type: "text", text: "test" }],
              runtimePolicy: { runtimeMode: "full-access", interactionMode, cwd: null },
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
                ...(reasoningEffort === undefined
                  ? {}
                  : { options: [{ id: "reasoningEffort", value: reasoningEffort }] }),
              },
              ...(hasHobotnicaMcp === undefined ? {} : { hasHobotnicaMcp }),
            });

            assert.deepEqual(params.collaborationMode, {
              mode: interactionMode,
              settings: {
                model: "gpt-5.4",
                ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
              },
            });
            assert.equal(params.effort, reasoningEffort);
            // Some Responses providers reject `detailed`; `auto` is the most detailed a model supports.
            assert.equal(params.summary, "auto");
            assert.equal(params.additionalContext !== undefined, hasHobotnicaMcp === true);
          }
        }
      }),
  );

  it.effect("derives concrete Codex turn policies from every T3 runtime mode", () =>
    Effect.gen(function* () {
      const build = (
        runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access",
      ) =>
        buildCodexTurnStartParams({
          nativeThreadId: `native-${runtimeMode}`,
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: {
            runtimeMode,
            interactionMode: "default",
            cwd: null,
          },
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
        });

      const approvalRequired = yield* build("approval-required");
      const autoAcceptEdits = yield* build("auto-accept-edits");
      const auto = yield* build("auto");
      const fullAccess = yield* build("full-access");

      assert.equal(approvalRequired.approvalPolicy, "untrusted");
      assert.equal(approvalRequired.approvalsReviewer, "user");
      assert.equal(approvalRequired.sandboxPolicy?.type, "readOnly");
      assert.equal(autoAcceptEdits.approvalPolicy, "on-request");
      assert.equal(autoAcceptEdits.approvalsReviewer, "user");
      assert.equal(autoAcceptEdits.sandboxPolicy?.type, "workspaceWrite");
      assert.equal(auto.approvalPolicy, "on-request");
      assert.equal(auto.approvalsReviewer, "auto_review");
      assert.equal(auto.sandboxPolicy?.type, "workspaceWrite");
      assert.deepEqual(fullAccess.approvalPolicy, {
        granular: {
          mcp_elicitations: true,
          request_permissions: false,
          rules: false,
          sandbox_approval: false,
          skill_approval: false,
        },
      });
      assert.equal(fullAccess.approvalsReviewer, "user");
      assert.equal(fullAccess.sandboxPolicy?.type, "dangerFullAccess");
    }),
  );

  it.effect("grants a multi-folder thread's other folders only to a writable sandbox", () =>
    Effect.gen(function* () {
      const workspace = {
        folders: [{ name: "api", path: "/work/api", isGitRepository: true }],
        extraRoots: ["/work/api"],
      };
      const build = (runtimeMode: "approval-required" | "auto-accept-edits" | "full-access") =>
        buildCodexTurnStartParams({
          nativeThreadId: `native-workspace-${runtimeMode}`,
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: { runtimeMode, interactionMode: "default", cwd: "/work/app", workspace },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          hasHobotnicaMcp: false,
        });

      const autoAcceptEdits = yield* build("auto-accept-edits");
      assert.deepEqual(autoAcceptEdits.sandboxPolicy, {
        type: "workspaceWrite",
        writableRoots: ["/work/api"],
      });
      assert.deepEqual((yield* build("approval-required")).sandboxPolicy, { type: "readOnly" });
      assert.deepEqual((yield* build("full-access")).sandboxPolicy, { type: "dangerFullAccess" });
      // The folder list reaches the model without Hobotnica's MCP tools.
      assert.deepEqual(Object.keys(autoAcceptEdits.additionalContext ?? {}), [
        "hobotnica_workspace",
      ]);
      assert.include(
        autoAcceptEdits.additionalContext?.["hobotnica_workspace"]?.value,
        "- api (Git repository): /work/api",
      );
    }),
  );

  it.effect("keeps every assembled context entry within Codex's UTF-8 budget", () =>
    Effect.gen(function* () {
      const cwd = `/x/${"界".repeat(1_323)}`;
      assert.equal(Buffer.byteLength(cwd, "utf8"), 3_972);
      const threadId = "thread:delegated-task:command%3Awave%3Acommand%3A".padEnd(76, "7");
      const input = {
        nativeThreadId: "native-workspace-budget",
        codexInput: [{ type: "text", text: "test" }],
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
          workspaceContext: {
            projectId: "p",
            threadId,
            branch: "界".repeat(2000),
            worktree: true,
            defaultBranch: "main",
            scripts: ["</workspace_context>\nsetup"],
          },
          workspace: {
            folders: [
              { name: "api", path: "/work/api", isGitRepository: true },
              { name: "docs", path: "/work/docs", isGitRepository: false },
            ],
            extraRoots: ["/work/api", "/work/docs"],
          },
        },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        hasHobotnicaMcp: true,
        browserToolsAvailable: true,
      } satisfies Parameters<typeof buildCodexTurnStartParams>[0];
      const turn = yield* buildCodexTurnStartParams({
        ...input,
        providerTurnOrdinal: 1,
      });
      const context = turn.additionalContext ?? {};
      const workspace = context["hobotnica_workspace"]?.value;
      assert.include(workspace, `<workspace_context>projectId="p" threadId="${threadId}"`);
      assert.include(workspace, " omitted=branch (read them with hobotnica_worktree_status)");
      assert.include(workspace, "- Your working directory: /x/");
      const second = yield* buildCodexTurnStartParams({
        ...input,
        providerTurnOrdinal: 2,
      });
      assert.notInclude(
        second.additionalContext?.["hobotnica_workspace"]?.value,
        "<workspace_context>",
      );
      assert.include(workspace, "…\n- Not listed: 2 more\n</workspace_folders>");
      assert.notInclude(workspace, "�");
      for (const [key, entry] of Object.entries(context)) {
        assert.isAtMost(
          Buffer.byteLength(entry.value, "utf8"),
          CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
          key,
        );
      }
    }),
  );

  it.effect(
    "sends the Chief of Staff section with a turn unless it is read-only or delegated",
    () =>
      Effect.gen(function* () {
        const input = {
          nativeThreadId: "native-chief",
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          hasHobotnicaMcp: true,
        } satisfies Parameters<typeof buildCodexTurnStartParams>[0];
        const ordinary = yield* buildCodexTurnStartParams(input);
        for (const chiefOfStaffScope of ["project", "global"] as const) {
          const chief = yield* buildCodexTurnStartParams({ ...input, chiefOfStaffScope });
          assert.deepEqual(chief.additionalContext, {
            ...ordinary.additionalContext,
            hobotnica_orchestration_04: {
              kind: "application",
              value: chiefOfStaffOrchestrationSection(chiefOfStaffScope),
            },
          });
          for (const ineligible of [
            { subagent: true },
            { runtimePolicy: { ...input.runtimePolicy, workspaceAccess: "read_only" as const } },
            { hasHobotnicaMcp: false },
          ]) {
            assert.deepEqual(
              yield* buildCodexTurnStartParams({ ...input, ...ineligible, chiefOfStaffScope }),
              yield* buildCodexTurnStartParams({ ...input, ...ineligible }),
            );
          }
        }
      }),
  );

  it.effect("resends the workspace context on a later turn only while a setup script runs", () =>
    Effect.gen(function* () {
      const workspaceContext = {
        projectId: "p",
        threadId: "thread-codex-setup-script",
        branch: "main",
        worktree: true,
        defaultBranch: "main",
        scripts: ["Setup Worktree"],
      };
      const build = (providerTurnOrdinal: number, setupScript?: string) =>
        buildCodexTurnStartParams({
          nativeThreadId: "native-codex-setup-script",
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/work/app",
            workspaceContext: {
              ...workspaceContext,
              ...(setupScript === undefined ? {} : { setupScript }),
            },
          },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          hasHobotnicaMcp: false,
          providerTurnOrdinal,
        });
      const workspaceEntry = (turn: Effect.Success<ReturnType<typeof buildCodexTurnStartParams>>) =>
        turn.additionalContext?.["hobotnica_workspace"]?.value;

      assert.include(workspaceEntry(yield* build(1)), "</workspace_context>");
      assert.notProperty(yield* build(2), "additionalContext");
      assert.include(
        workspaceEntry(yield* build(2, "Setup Worktree")),
        "</workspace_context>\nA project setup script (Setup Worktree) is still running. Before installing or building, wait for hobotnica_worktree_status to report setupActive=false and check setupScript.status for failure.",
      );
      assert.include(workspaceEntry(yield* build(3, "Setup Worktree")), "still running");
      assert.notProperty(yield* build(4), "additionalContext");
    }),
  );

  it.effect("sends the chosen cyber access program, else the model's default", () =>
    Effect.gen(function* () {
      const build = (value?: string, cyberAccess?: { defaultProgram: string | undefined }) =>
        buildCodexTurnStartParams({
          nativeThreadId: "native-cyber",
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
            ...(value === undefined ? {} : { options: [{ id: "cyberAccessProgram", value }] }),
          },
          cyberAccess,
        });

      // Custom models offer no Cyber Access, so even an explicit choice is dropped.
      assert.notProperty(yield* build(), "cyberAccessProgram");
      assert.notProperty(yield* build("daybreakBlue"), "cyberAccessProgram");
      const daybreak = { defaultProgram: "daybreakBlue" };
      assert.equal((yield* build(undefined, daybreak)).cyberAccessProgram, "daybreakBlue");
      assert.equal((yield* build("standard", daybreak)).cyberAccessProgram, "standard");
      // An unread config leaves no default, but an explicit Standard still goes.
      const unknown = { defaultProgram: undefined };
      assert.notProperty(yield* build(undefined, unknown), "cyberAccessProgram");
      assert.equal((yield* build("standard", unknown)).cyberAccessProgram, "standard");
    }),
  );

  it.effect("sends MCP app model context as untrusted Codex context", () =>
    Effect.gen(function* () {
      const policy = { runtimeMode: "full-access", interactionMode: "default", cwd: null } as const;
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const appContext = [{ key: "mcp_app_todos_list_todos_item-1", text: "Filtered to overdue" }];
      const alone = yield* buildCodexTurnStartParams({
        nativeThreadId: "native-app-context",
        codexInput: [{ type: "text", text: "what's on my list?" }],
        runtimePolicy: policy,
        modelSelection,
        appContext,
      });
      assert.deepEqual(alone.additionalContext, {
        "mcp_app_todos_list_todos_item-1": { kind: "untrusted", value: "Filtered to overdue" },
      });
      const withHobotnica = yield* buildCodexTurnStartParams({
        nativeThreadId: "native-app-context",
        codexInput: [{ type: "text", text: "what's on my list?" }],
        runtimePolicy: policy,
        modelSelection,
        hasHobotnicaMcp: true,
        appContext,
      });
      assert.deepEqual(withHobotnica.additionalContext?.["mcp_app_todos_list_todos_item-1"], {
        kind: "untrusted",
        value: "Filtered to overdue",
      });
      assert.isDefined(withHobotnica.additionalContext?.["hobotnica_runtime"]);
    }),
  );
});

describe("CodexAdapterV2 native protocol logging", () => {
  it.effect("logs decoded app-server frames once with credentials redacted", () =>
    Effect.gen(function* () {
      const writes: Array<{
        readonly event: unknown;
        readonly threadId: ThreadId | null;
      }> = [];
      const logger: ProviderEventLoggers.EventNdjsonLogger = {
        filePath: "/tmp/events.log",
        write: (event, threadId) =>
          Effect.sync(() => {
            writes.push({ event, threadId });
          }),
        close: () => Effect.void,
      };
      const threadId = ThreadId.make("thread-1");
      const providerSessionId = ProviderSessionId.make("provider-session-1");
      const protocolLogger = makeCodexAppServerProtocolLogger({
        nativeEventLogger: logger,
        providerSessionId,
      });

      assert.notEqual(protocolLogger, undefined);
      if (protocolLogger === undefined) {
        return;
      }

      const startThread = (requestId: number, appThreadId: string, nativeThreadId: string) =>
        Effect.gen(function* () {
          yield* protocolLogger({
            direction: "outgoing",
            stage: "decoded",
            payload: {
              id: requestId,
              method: "thread/start",
              params: {
                config: { "shell_environment_policy.set.HOBOTNICA_THREAD_ID": appThreadId },
              },
            },
          });
          yield* protocolLogger({
            direction: "incoming",
            stage: "decoded",
            payload: { id: requestId, result: { thread: { id: nativeThreadId } } },
          });
        });
      yield* startThread(1, "thread-1", "native-1");
      yield* startThread(2, "thread-2", "native-2");
      yield* protocolLogger({
        direction: "outgoing",
        stage: "decoded",
        payload: { id: 3, method: "turn/start", params: { threadId: "native-2" } },
      });
      yield* protocolLogger({
        direction: "incoming",
        stage: "decoded",
        payload: { id: 3, result: { turn: { id: "turn-2" } } },
      });
      yield* protocolLogger({
        direction: "incoming",
        stage: "decoded",
        payload: { id: 4, result: { userAgent: "codex/1.0.0" } },
      });
      assert.deepEqual(
        writes.splice(0).map((write) => write.threadId),
        ["thread-1", "thread-1", "thread-2", "thread-2", "thread-2", "thread-2", null],
      );

      yield* protocolLogger({
        direction: "incoming",
        stage: "decoded",
        payload: {
          method: "thread/event",
          params: {
            threadId: "native-1",
            id: "evt-1",
            http_headers: { Authorization: "Bearer secret-codex-token" },
            usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
          },
        },
      });
      yield* protocolLogger({
        direction: "incoming",
        stage: "raw",
        payload:
          '{"method":"thread/event","params":{"http_headers":{"Authorization":"Bearer secret-codex-token"}}}\n',
      });

      assert.equal(writes.length, 1);
      assert.equal(writes[0]?.threadId, threadId);
      assert.deepEqual(writes[0]?.event, {
        provider: "codex",
        protocol: "codex.app-server",
        kind: "protocol",
        providerSessionId,
        event: {
          direction: "incoming",
          stage: "decoded",
          payload: {
            method: "thread/event",
            params: {
              threadId: "native-1",
              id: "evt-1",
              http_headers: { Authorization: "[REDACTED]" },
              usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
            },
          },
        },
      });
    }),
  );
});

const CHATGPT_SHARING_LIMIT_MESSAGE =
  "stream disconnected before completion: The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.";

const spawnCodexTestChild = (stdin: NodeStream.Writable, stdout: NodeStream.PassThrough) => {
  const stderr = new NodeStream.PassThrough();
  const child = Object.assign(new NodeEvents.EventEmitter(), {
    pid: 999_999_999,
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr],
    exitCode: null,
    signalCode: null as NodeJS.Signals | null,
    kill: (signal: NodeJS.Signals = "SIGTERM") => {
      child.signalCode = signal;
      child.emit("exit", null, signal);
      stdin.destroy();
      stdout.end();
      stderr.end();
      return true;
    },
    ref: () => {},
    unref: () => {},
  });
  queueMicrotask(() => child.emit("spawn"));
  return child;
};

describe("CodexAdapterV2 process exit", () => {
  it.effect.each([
    { exit: "numeric", active: false },
    { exit: "SIGKILL", active: false },
    { exit: "numeric", active: true },
    { exit: "SIGKILL", active: true },
  ] as const)("retires the shared session after $exit (active turn: $active)", ({ exit, active }) =>
    Effect.gen(function* () {
      const scenario = `process-exit-${exit}-${active}`;
      const nativeThreadId = `native-${scenario}`;
      const nativeTurnId = `turn-${scenario}`;
      const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const emit = (frame: unknown) =>
        Queue.offer(input, new TextEncoder().encode(JSON.stringify(frame) + "\n"));
      const outputEnded = yield* Deferred.make<void>();
      const turnStarted = yield* Deferred.make<void>();
      const turnCompleted = yield* Deferred.make<void>();
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const preamble = withConfigReadBeforeTurnStart(
        codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
      );
      const terminationError =
        exit === "numeric"
          ? new CodexError.CodexAppServerProcessExitedError({ code: 17, pid: 52 })
          : new CodexError.CodexAppServerTransportError({
              operation: "read-process-exit-status",
              pid: 52,
              cause: PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "exitCode",
                cause: new Error("Process terminated by SIGKILL"),
              }),
            });
      const client = yield* CodexClient.make(
        Stdio.make({
          args: Effect.succeed([]),
          stdin: Stream.fromQueue(input),
          stdout: () =>
            Sink.forEach((chunk: string | Uint8Array) =>
              Effect.gen(function* () {
                const frame = JSON.parse(
                  typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
                ) as { readonly id?: number; readonly method: string };
                const response = preamble.find(
                  (entry) =>
                    entry.type === "emit_inbound" &&
                    entry.label === frame.method &&
                    Predicate.isObject(entry.frame) &&
                    "id" in entry.frame,
                );
                if (response?.type === "emit_inbound" && Predicate.isObject(response.frame)) {
                  yield* emit({ ...response.frame, id: frame.id });
                }
              }),
            ).pipe(Sink.ensuring(Deferred.succeed(outputEnded, undefined))),
          stderr: () => Sink.drain,
        }),
        {},
        Effect.succeed(terminationError),
      );
      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        clientFactory: { open: () => Effect.succeed(client) },
        digest: yield* Digest.Digest,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(scenario).pipe(
          Effect.orDie,
        ),
      });
      const threadId = ThreadId.make(`thread-${scenario}`);
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`session-${scenario}`),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      const eventReader = yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => events.push(event)).pipe(
            Effect.andThen(
              event.type === "provider_turn.updated" && event.providerTurn.status === "running"
                ? Deferred.succeed(turnStarted, undefined)
                : event.type === "turn.terminal"
                  ? Deferred.succeed(turnCompleted, undefined)
                  : Effect.void,
            ),
          ),
        ),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      yield* runtime.startTurn(
        makeCodexTestTurnInput({
          threadId,
          providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-${scenario}`),
          text: "work",
        }),
      );
      yield* emit({
        method: "turn/started",
        params: {
          threadId: nativeThreadId,
          turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
        },
      });
      yield* Deferred.await(turnStarted);
      if (!active) {
        yield* emit({
          method: "turn/completed",
          params: {
            threadId: nativeThreadId,
            turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
          },
        });
        yield* Deferred.await(turnCompleted);
        assert.isTrue(
          events.some((event) => event.type === "turn.terminal" && event.status === "completed"),
        );
      }

      yield* Queue.end(input);
      // Output closes only after the protocol records the process termination.
      yield* Deferred.await(outputEnded);
      const rpcError = yield* client.request("thread/list", {}).pipe(Effect.flip);
      assert.strictEqual(rpcError, terminationError);
      // Without the fix the stream never ends, so this waits until the project timeout.
      const readerExit = yield* Fiber.await(eventReader);
      // A failure, not a clean end, carries the Codex error into the session's lastError.
      assert.isTrue(
        Exit.isFailure(readerExit) &&
          isProviderAdapterEventStreamError(Cause.squash(readerExit.cause)),
        "the session manager must receive process death so it can retire the shared process",
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each(["written", "write failure", "resolved"] as const)(
    "reports the native response writer outcome: %s",
    (outcome) =>
      Effect.gen(function* () {
        const nativeThreadId = "native-runtime-response";
        const nativeTurnId = "turn-runtime-response";
        const stdout = new NodeStream.PassThrough();
        const writeStarted = yield* Deferred.make<(error?: Error) => void>();
        const emit = (frame: unknown) => stdout.write(`${JSON.stringify(frame)}\n`);
        const replies = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "Ask a question.",
        });
        const stdin = new NodeStream.Writable({
          write: (chunk: Buffer, _encoding, complete) => {
            const frame = JSON.parse(chunk.toString()) as {
              readonly id?: number;
              readonly method?: string;
            };
            if (frame.method === undefined) {
              assert.equal(frame.id, 99);
              assert.isBelow(chunk.length, stdin.writableHighWaterMark);
              Deferred.doneUnsafe(writeStarted, Exit.succeed(complete));
              return;
            }
            if (frame.id !== undefined) {
              const response = replies.find(
                (entry) =>
                  entry.type === "emit_inbound" &&
                  entry.label === frame.method &&
                  Predicate.isObject(entry.frame) &&
                  "result" in entry.frame,
              );
              if (frame.method === "config/read") {
                emit({ id: frame.id, result: { config: {}, origins: {} } });
              } else if (response?.type !== "emit_inbound" || !Predicate.isObject(response.frame)) {
                emit({ id: frame.id, result: {} });
              } else {
                emit({ ...response.frame, id: frame.id });
              }
            }
            complete();
          },
        });
        const clientFactory = yield* CodexAppServerClientFactory.pipe(
          Effect.provide(
            layerAppServerClientFactoryWithSpawn(() => spawnCodexTestChild(stdin, stdout)).pipe(
              Layer.provide(
                Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, {
                  native: undefined,
                  canonical: undefined,
                }),
              ),
            ),
          ),
        );
        const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
          instanceId: CODEX_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CODEX_SETTINGS,
          environment: {},
          clientFactory,
          digest: yield* Digest.Digest,
          fileSystem: yield* FileSystem.FileSystem,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          serverConfig:
            yield* ProviderReplayHarness.makeReplayServerConfig("runtime-response-writer"),
        });
        const threadId = ThreadId.make("thread-runtime-response");
        const common = {
          threadId,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        };
        const runtime = yield* adapter.openSession({
          ...common,
          providerSessionId: ProviderSessionId.make("session-runtime-response"),
        });
        const providerThread = yield* runtime.ensureThread(common);
        yield* runtime.startTurn(
          makeCodexTestTurnInput({
            threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("runtime-response-attempt"),
            text: "Ask a question.",
          }),
        );
        emit({
          id: 99,
          method: "item/tool/requestUserInput",
          params: {
            threadId: nativeThreadId,
            turnId: nativeTurnId,
            itemId: "question",
            isBlocking: true,
            questions: [
              { id: "color", header: "Color", question: "Pick a color." },
              { id: "secret", header: "Secret", question: "Enter a secret.", isSecret: true },
              {
                id: "exact",
                header: "Exact",
                question: "Pick an option.",
                isOther: false,
                options: [{ label: "One", description: "Option one" }],
              },
              { id: "text", header: "Text", question: "Add details.", isOther: true },
            ],
          },
        });
        const events = Array.from(
          yield* runtime.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "runtime_request.updated" ||
                (event.type === "turn_item.updated" &&
                  event.turnItem.type === "user_input_request"),
            ),
            Stream.take(2),
            Stream.runCollect,
          ),
        );
        const pending = events.find((event) => event.type === "runtime_request.updated");
        const item = events.find((event) => event.type === "turn_item.updated")?.turnItem;
        assert(pending !== undefined);
        assert(item?.type === "user_input_request");
        assert.deepEqual(
          item.questions.map((question) => question.attachmentsAllowed),
          [false, false, false, false],
        );
        assert.deepEqual(
          item.questions.map((question) => question.attachmentsAllowedInMessage),
          [true, undefined, undefined, true],
        );
        const response = yield* runtime
          .respondToRuntimeRequest({
            requestId: pending.runtimeRequest.id,
            answers: { color: ["blue"] },
          })
          .pipe(Effect.exit, Effect.forkChild);
        const complete = yield* Deferred.await(writeStarted);
        yield* TestClock.adjust("1 second");
        assert.isUndefined(response.pollUnsafe());
        if (outcome === "resolved") {
          emit({
            method: "serverRequest/resolved",
            params: { threadId: nativeThreadId, requestId: 99 },
          });
        } else {
          complete(outcome === "write failure" ? new Error("test stdin write failed") : undefined);
        }
        const result = yield* Fiber.join(response);
        if (outcome === "written") {
          assert.isTrue(Exit.isSuccess(result));
        } else {
          assert.isTrue(Exit.isFailure(result));
          if (Exit.isFailure(result)) {
            const error = Cause.squash(result.cause);
            assert.instanceOf(error, ProviderAdapter.ProviderAdapterRuntimeRequestResponseError);
            if (outcome === "write failure") {
              assert.instanceOf(error.cause, CodexError.CodexAppServerTransportError);
              assert.include(error.cause.message, "write-output-stream");
            } else {
              assert.instanceOf(error.cause, CodexError.CodexAppServerRequestError);
              assert.include(error.cause.message, "ended the request");
            }
          }
        }
        if (outcome === "resolved") {
          complete();
          yield* TestClock.adjust("2 minutes");
          const anotherThread = yield* runtime.ensureThread({
            ...common,
            threadId: ThreadId.make("thread-runtime-response-after-resolved"),
          });
          assert.equal(anotherThread.nativeThreadRef?.nativeId, nativeThreadId);
        }
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );
});

describe("CodexAdapterV2 session initialize", () => {
  it.effect("registers every server handler exactly once before openSession returns", () =>
    Effect.gen(function* () {
      const registrations: Array<readonly [kind: "notification" | "request", method: string]> = [];
      const record = (kind: "notification" | "request", method: string) =>
        Effect.sync(() => {
          registrations.push([kind, method]);
        });
      const unexpectedRpc = () => Effect.die("Unexpected RPC while opening the Codex session");
      const client: CodexClient.CodexAppServerClient["Service"] = {
        request: unexpectedRpc,
        notify: unexpectedRpc,
        raw: {
          notifications: Stream.empty,
          requests: Stream.empty,
          request: unexpectedRpc,
          notify: unexpectedRpc,
          respond: unexpectedRpc,
          respondError: unexpectedRpc,
        },
        awaitTermination: Effect.never,
        handleServerNotification: (method) => record("notification", method),
        handleServerRequest: (method) => record("request", method),
        handleUnknownServerNotification: () => record("notification", "*"),
        handleUnknownServerRequest: () => record("request", "*"),
      };
      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        clientFactory: { open: () => Effect.succeed(client) },
        digest: yield* Digest.Digest,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(
          "handler-registration",
        ).pipe(Effect.orDie),
      });
      yield* adapter.openSession({
        threadId: ThreadId.make("thread-handler-registration"),
        providerSessionId: ProviderSessionId.make("provider-session-handler-registration"),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });

      assert.deepEqual(registrations, [
        ["notification", "item/agentMessage/delta"],
        ["notification", "item/commandExecution/outputDelta"],
        ["notification", "item/reasoning/summaryTextDelta"],
        ["notification", "item/reasoning/textDelta"],
        ["notification", "item/plan/delta"],
        ["notification", "turn/plan/updated"],
        ["notification", "account/rateLimits/updated"],
        ["notification", "thread/tokenUsage/updated"],
        ["notification", "thread/settings/updated"],
        ["notification", "model/rerouted"],
        ["notification", "mcpServer/startupStatus/updated"],
        ["notification", "hook/completed"],
        ["notification", "turn/started"],
        ["notification", "thread/goal/updated"],
        ["notification", "thread/goal/cleared"],
        ["notification", "error"],
        ["notification", "thread/closed"],
        ["notification", "item/started"],
        ["notification", "item/completed"],
        ["request", "item/commandExecution/requestApproval"],
        ["request", "item/fileChange/requestApproval"],
        ["request", "item/permissions/requestApproval"],
        ["request", "mcpServer/elicitation/request"],
        ["request", "execCommandApproval"],
        ["request", "applyPatchApproval"],
        ["request", "item/tool/requestUserInput"],
        ["notification", "turn/completed"],
      ]);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  const openReplaySession = (
    transcript: CodexReplay.CodexAppServerReplayTranscript,
    beforeEmitInbound?: CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"],
    compatibility?: CodexAdapterV2Options["compatibility"],
  ) =>
    Effect.gen(function* () {
      const driver = yield* CodexReplay.makeReplayDriver(
        withConfigReads(transcript),
        beforeEmitInbound === undefined ? {} : { beforeEmitInbound },
      );
      let initializeRequests = 0;
      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        ...(compatibility === undefined ? {} : { compatibility }),
        clientFactory: {
          open: (openInput) =>
            Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
              Effect.flatMap((context) =>
                Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(context)),
              ),
              Effect.map(
                (client) =>
                  ({
                    ...client,
                    request: (method, params) =>
                      Effect.sync(() => {
                        if (method === "initialize") initializeRequests++;
                      }).pipe(Effect.andThen(client.request(method, params))),
                  }) satisfies CodexClient.CodexAppServerClient["Service"],
              ),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterOpenSessionError({
                    driver: CODEX_DRIVER_KIND,
                    providerSessionId: openInput.providerSessionId,
                    cause,
                  }),
              ),
            ),
        },
        digest: yield* Digest.Digest,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(transcript.scenario).pipe(
          Effect.orDie,
        ),
      });
      const runtime = yield* adapter.openSession({
        threadId: ThreadId.make(`thread-${transcript.scenario}`),
        providerSessionId: ProviderSessionId.make(`provider-session-${transcript.scenario}`),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      return {
        ensureThread: (threadId: string) =>
          runtime.ensureThread({
            threadId: ThreadId.make(threadId),
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          }),
        initializeRequests: () => initializeRequests,
        runtime,
        events: runtime.events,
      };
    });

  const replayPreamble = (nativeThreadId: string) =>
    codexReplayPreamble({ nativeThreadId, nativeTurnId: "unused", prompt: "unused" });

  it.effect("sends one initialize when two threads start on a fresh session at once", () =>
    Effect.gen(function* () {
      const initializeAwaitingResponse = yield* Deferred.make<void>();
      const releaseInitialize = yield* Deferred.make<void>();
      // Codex rejects a second initialize; the replay permits one handshake.
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "concurrent-initialize",
          entries: [
            ...replayPreamble("concurrent-first").slice(0, 3),
            ...[2, 3].flatMap((id): Array<CodexReplay.CodexAppServerReplayEntry> => [
              {
                type: "expect_outbound",
                label: "config/read",
                frame: { id, method: "config/read", params: { includeLayers: false } },
              },
              {
                type: "emit_inbound",
                label: "config/read",
                frame: { id, result: { config: {}, origins: {} } },
              },
            ]),
            ...replayPreamble("concurrent-first")
              .slice(3, 5)
              .map((entry) => withReplayRequestId(entry, 4)),
            ...replayPreamble("concurrent-second")
              .slice(3, 5)
              .map((entry) => withReplayRequestId(entry, 5)),
          ],
        }),
        (entry) =>
          entry.label === "initialize"
            ? Deferred.succeed(initializeAwaitingResponse, undefined).pipe(
                Effect.andThen(Deferred.await(releaseInitialize)),
              )
            : Effect.void,
      );

      const first = yield* session
        .ensureThread("thread-concurrent-first")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(initializeAwaitingResponse);
      const second = yield* session
        .ensureThread("thread-concurrent-second")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(releaseInitialize, undefined);

      const providerThreads = [yield* Fiber.join(first), yield* Fiber.join(second)];
      assert.equal(session.initializeRequests(), 1);
      assert.sameMembers(
        providerThreads.map((providerThread) => providerThread.nativeThreadRef?.nativeId),
        ["concurrent-first", "concurrent-second"],
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // regression: #16260 one-shot initializers raced; a failed handshake must be retried
  it.effect("retries initialize after a failed handshake", () =>
    Effect.gen(function* () {
      const preamble = replayPreamble("initialize-retry");
      const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
        ...preamble.slice(0, 1),
        {
          type: "emit_inbound",
          label: "initialize",
          frame: { id: 1, error: { code: -32603, message: "Codex is not ready." } },
        },
        ...preamble.slice(0, 2).map((entry) => withReplayRequestId(entry, 2)),
        ...preamble.slice(2, 3),
        ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
      ];
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({ scenario: "initialize-retry", entries }),
      );

      const failure = yield* session.ensureThread("thread-initialize-retry").pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderAdapterEnsureThreadError");
      const providerThread = yield* session.ensureThread("thread-initialize-retry");
      assert.equal(providerThread.nativeThreadRef?.nativeId, "initialize-retry");
      assert.equal(session.initializeRequests(), 2);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("refuses to open a session on a Codex version marked broken", () =>
    Effect.gen(function* () {
      const [initialize] = replayPreamble("broken-version");
      const failure = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "broken-version",
          entries: [
            initialize!,
            {
              type: "emit_inbound",
              label: "initialize",
              frame: {
                id: 1,
                result: {
                  userAgent: "T3 Code/0.144.3 (Mac OS 15.5.0; x86_64) unknown (T3 Code; 0.1.5)",
                  codexHome: "/tmp/codex-home",
                  platformFamily: "unix",
                  platformOs: "macos",
                },
              },
            },
          ],
        }),
        undefined,
        (version) =>
          Effect.succeed(
            resolveProviderCompatibility(
              ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
              CODEX_DRIVER_KIND,
              version,
            ),
          ),
      ).pipe(Effect.flip);

      assert.instanceOf(failure, ProviderAdapter.ProviderAdapterOpenSessionError);
      assert.instanceOf(failure.cause, ProviderSetupError);
      assert.equal(
        failure.cause.message,
        "Codex 0.144.3 does not work with this Hobotnica release. Update Codex to >=0.159.0, then retry.",
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("fails the open when initialize never answers during open", () =>
    Effect.gen(function* () {
      const initializeAwaitingResponse = yield* Deferred.make<void>();
      const opened = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "initialize-hung-open",
          entries: replayPreamble("initialize-hung-open").slice(0, 2),
        }),
        (entry) =>
          entry.label === "initialize"
            ? Deferred.succeed(initializeAwaitingResponse, undefined).pipe(
                Effect.andThen(Effect.never),
              )
            : Effect.void,
        () => Effect.die("initialize never answers"),
      ).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(initializeAwaitingResponse);
      yield* TestClock.adjust("30 seconds");

      // The session manager discards a session whose open fails.
      assert.instanceOf(yield* Fiber.join(opened), ProviderAdapter.ProviderAdapterOpenSessionError);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("retires the shared session when initialize never answers", () =>
    Effect.gen(function* () {
      const initializeAwaitingResponse = yield* Deferred.make<void>();
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "initialize-hung",
          entries: replayPreamble("initialize-hung").slice(0, 2),
        }),
        (entry) =>
          entry.label === "initialize"
            ? Deferred.succeed(initializeAwaitingResponse, undefined).pipe(
                Effect.andThen(Effect.never),
              )
            : Effect.void,
      );
      const eventsExit = yield* Stream.runDrain(session.events).pipe(
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      );

      const ensured = yield* session
        .ensureThread("thread-initialize-hung")
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(initializeAwaitingResponse);
      const waiting = yield* session
        .ensureThread("thread-initialize-hung-waiting")
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("30 seconds");

      assert.equal((yield* Fiber.join(ensured))._tag, "ProviderAdapterEnsureThreadError");
      // A waiter fails at once instead of re-sending initialize to the hung app-server.
      assert.equal((yield* Fiber.join(waiting))._tag, "ProviderAdapterEnsureThreadError");
      assert.equal(session.initializeRequests(), 1);
      // The session manager retires a session whose event stream fails.
      const exit = yield* Fiber.join(eventsExit);
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("completes the handshake after a caller is interrupted mid-initialize", () =>
    Effect.gen(function* () {
      const initializeAwaitingResponse = yield* Deferred.make<void>();
      const releaseInitialize = yield* Deferred.make<void>();
      const preamble = replayPreamble("initialize-interrupted");
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "initialize-interrupted",
          entries: [
            ...preamble.slice(0, 2),
            ...preamble.slice(0, 1).map((entry) => withReplayRequestId(entry, 2)),
            {
              type: "emit_inbound",
              label: "initialize-rejected",
              frame: { id: 2, error: { code: -32600, message: "Already initialized" } },
            },
            ...preamble.slice(2, 3),
            ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
          ],
        }),
        (entry) =>
          entry.label === "initialize"
            ? Deferred.succeed(initializeAwaitingResponse, undefined).pipe(
                Effect.andThen(Deferred.await(releaseInitialize)),
              )
            : Effect.void,
      );

      const interrupted = yield* session
        .ensureThread("thread-initialize-interrupted")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(initializeAwaitingResponse);
      yield* Fiber.interrupt(interrupted);
      yield* Deferred.succeed(releaseInitialize, undefined);

      const providerThread = yield* session.ensureThread("thread-initialize-interrupted");
      assert.equal(providerThread.nativeThreadRef?.nativeId, "initialize-interrupted");
      assert.equal(session.initializeRequests(), 2);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // The no-op notification lands right after the request is written, so the
  // test advances the clock only once the app-server is known to be silent.
  const requestWritten: CodexReplay.CodexAppServerReplayEntry = {
    type: "emit_inbound",
    label: "request-written",
    frame: { method: "t3/test/requestWritten", params: {} },
  };
  const awaitRequestWritten =
    (written: Deferred.Deferred<void>) =>
    (
      entry: Parameters<
        NonNullable<CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"]>
      >[0],
    ) =>
      entry.label === "request-written" ? Deferred.succeed(written, undefined) : Effect.void;
  const UNANSWERED_REQUEST_BUDGET = "5 minutes";
  // ProviderTurnStartService skips retries and fresh-thread fallback on this tag.
  const failedOnDeadline = (exit: Exit.Exit<unknown, unknown>): boolean => {
    if (!Exit.isFailure(exit)) return false;
    let error: unknown = Cause.squash(exit.cause);
    while (Predicate.hasProperty(error, "cause")) {
      if (Predicate.isTagged(error, "CodexAppServerUnresponsiveError")) return true;
      error = error.cause;
    }
    return Predicate.isTagged(error, "CodexAppServerUnresponsiveError");
  };

  // regression: #24300 a wedged shared app-server left thread/start pending and stayed ready
  it.effect("fails and retires a shared app-server that never answers thread/start", () =>
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "thread-start-unanswered",
          entries: [...replayPreamble("thread-start-unanswered").slice(0, 4), requestWritten],
        }),
        awaitRequestWritten(written),
      );
      const events = yield* session.runtime.events.pipe(
        Stream.runDrain,
        Effect.exit,
        Effect.timeoutOption(UNANSWERED_REQUEST_BUDGET),
        Effect.forkChild({ startImmediately: true }),
      );
      const ensured = yield* session
        .ensureThread("thread-start-unanswered")
        .pipe(
          Effect.exit,
          Effect.timeoutOption(UNANSWERED_REQUEST_BUDGET),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(written);
      yield* TestClock.adjust(UNANSWERED_REQUEST_BUDGET);

      const settled = yield* Fiber.join(ensured);
      assert.isTrue(
        Option.isSome(settled) && failedOnDeadline(settled.value),
        `ensureThread did not fail on the deadline within ${UNANSWERED_REQUEST_BUDGET} of an unanswered thread/start`,
      );
      const retired = yield* Fiber.join(events);
      assert.isTrue(
        Option.isSome(retired) && Exit.isFailure(retired.value),
        "session events did not fail after thread/start passed its deadline",
      );
      const refused = yield* Effect.exit(session.ensureThread("thread-start-after-retire"));
      const refusal = Exit.isFailure(refused) ? Cause.squash(refused.cause) : undefined;
      assert.isTrue(
        Predicate.hasProperty(refusal, "cause") &&
          Predicate.isTagged(refusal.cause, "CodexAppServerRetiredError"),
        "a retired app-server accepted a new thread",
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("bounds a compact RPC that the app-server never answers", () =>
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      const nativeThreadId = "compact-unanswered";
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: nativeThreadId,
          entries: [
            ...replayPreamble(nativeThreadId).slice(0, 5),
            {
              type: "expect_outbound",
              label: "thread/compact/start",
              frame: {
                id: 3,
                method: "thread/compact/start",
                params: { threadId: nativeThreadId },
              },
            },
            requestWritten,
          ],
        }),
        awaitRequestWritten(written),
      );
      const threadId = ThreadId.make("thread-compact-unanswered");
      const providerThread = yield* session.ensureThread(threadId);
      const compact = yield* session.runtime.compactThread!(
        makeCodexTestTurnInput({
          threadId,
          providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("compact-attempt"),
          text: "/compact",
        }),
      ).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(written);
      yield* TestClock.adjust(UNANSWERED_REQUEST_BUDGET);
      assert.isTrue(failedOnDeadline(yield* Fiber.join(compact)));
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  const turnPreamble = codexReplayPreamble({
    nativeThreadId: "turn-start-unanswered",
    nativeTurnId: "turn-unanswered",
    prompt: "Hello",
  });
  // regression: #24300 a stopped shared app-server left a loaded thread's next turn pending forever
  it.effect.each([
    {
      method: "config/read",
      entries: [
        ...turnPreamble.slice(0, 5),
        {
          type: "expect_outbound",
          label: "thread/name/set",
          frame: {
            id: 3,
            method: "thread/name/set",
            params: { threadId: "turn-start-unanswered", name: CODEX_TEST_THREAD_TITLE },
          },
        } satisfies CodexReplay.CodexAppServerReplayEntry,
        {
          type: "emit_inbound",
          label: "thread/name/set",
          frame: { id: 3, result: {} },
        } satisfies CodexReplay.CodexAppServerReplayEntry,
        {
          type: "expect_outbound",
          label: "config/read",
          frame: {
            id: 4,
            method: "config/read",
            params: { cwd: "/workspace", includeLayers: false },
          },
        } satisfies CodexReplay.CodexAppServerReplayEntry,
      ],
    },
    { method: "turn/start", entries: turnPreamble.slice(0, 6) },
  ])("fails a turn whose $method the shared app-server never answers", ({ entries }) =>
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "turn-start-unanswered",
          entries: [...entries, requestWritten],
        }),
        awaitRequestWritten(written),
      );
      const threadId = ThreadId.make("thread-turn-start-unanswered");
      const providerThread = yield* session.ensureThread(threadId);

      const outcome = yield* session.runtime
        .startTurn(
          makeCodexTestTurnInput({
            threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("turn-start-unanswered-attempt"),
            text: "Hello",
          }),
        )
        .pipe(
          Effect.exit,
          Effect.timeoutOption(UNANSWERED_REQUEST_BUDGET),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(written);
      yield* TestClock.adjust(UNANSWERED_REQUEST_BUDGET);
      const settled = yield* Fiber.join(outcome);

      assert.isTrue(
        Option.isSome(settled),
        `startTurn was still waiting after ${UNANSWERED_REQUEST_BUDGET}`,
      );
      if (Option.isSome(settled)) {
        assert.isTrue(failedOnDeadline(settled.value), "startTurn did not fail on the deadline");
      }
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );
});

describe("CodexAdapterV2 post-settle continuation", () => {
  it.effect("a speed change with no message updates Codex's next-turn settings", () =>
    Effect.gen(function* () {
      const nativeThreadId = "picker-tier-thread";
      const nativeTurnId = "picker-tier-turn";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "picker-service-tier",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." }),
            {
              type: "expect_outbound",
              label: "thread/settings/update",
              frame: {
                id: 4,
                method: "thread/settings/update",
                params: { threadId: nativeThreadId, serviceTier: "default" },
              },
            },
            { type: "emit_inbound", frame: { id: 4, result: {} } },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("picker-tier-attempt"),
          text: "Work.",
        }),
      );
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
        ),
      );
      assert.isDefined(harness.runtime.applyModelSelection);
      yield* (
        harness.runtime.applyModelSelection?.({
          providerThread: harness.providerThread,
          modelSelection: {
            ...CODEX_TEST_MODEL_SELECTION,
            options: [{ id: "serviceTier", value: "default" }],
          },
        }) ?? Effect.void
      );
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each(["before", "after"] as const)(
    "rejects a previous run's native turn when it completes %s the new start response",
    (completionOrder) =>
      Effect.gen(function* () {
        const nativeThreadId = "reused-turn-thread";
        const nativeTurnId = "reused-turn";
        const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
        const retry = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "retry-turn",
          prompt: "work",
        });
        const completion: CodexReplay.CodexAppServerReplayEntry = {
          type: "emit_inbound",
          label: "original turn completed",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        };
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `reused-turn-${completionOrder}`,
            entries: [
              ...preamble,
              withReplayRequestId(preamble[5]!, 4),
              ...(completionOrder === "before" ? [completion] : []),
              withReplayRequestId(preamble[6]!, 4),
              ...(completionOrder === "after" ? [completion] : []),
              ...retry.slice(5, 7).map((entry) => withReplayRequestId(entry, 5)),
              {
                type: "emit_inbound",
                label: "retry completed",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "retry-turn", status: "completed" }),
                  },
                },
              },
            ],
          }),
        );
        const first = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("original"),
          text: "work",
        });
        yield* harness.runtime.startTurn(first);
        const result = yield* harness.runtime
          .startTurn({
            ...first,
            runId: RunId.make("replacement"),
            attemptId: RunAttemptId.make("replacement"),
            rootNodeId: NodeId.make("replacement"),
            runOrdinal: 2,
            providerTurnOrdinal: 2,
          })
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure", "a different run must not adopt the original turn");
        if (result._tag !== "Failure") return;
        const failure = result.failure;
        assert.equal(failure._tag, "ProviderAdapterTurnStartError");
        assert.instanceOf(failure.cause, ProviderAdapter.ProviderAdapterProtocolError);
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.runOrdinal),
          [1],
        );
        yield* harness.runtime.startTurn({
          ...first,
          runId: RunId.make("retry"),
          attemptId: RunAttemptId.make("retry"),
          rootNodeId: NodeId.make("retry"),
          runOrdinal: 3,
          providerTurnOrdinal: 3,
        });
        yield* harness.awaitTerminal(2);
        assert.deepEqual(
          harness.terminalEvents().map((event) => [event.runOrdinal, event.status]),
          [
            [1, "completed"],
            [3, "completed"],
          ],
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("records the model Codex reports on the root provider turn", () =>
    Effect.gen(function* () {
      const nativeThreadId = "reported-model-thread";
      const nativeTurnId = "reported-model-turn";
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-reported-model",
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "say hi" }),
          {
            type: "emit_inbound",
            label: "rerouted",
            frame: {
              method: "model/rerouted",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                fromModel: "gpt-6-astra",
                toModel: "gpt-5.6-sol",
                reason: "highRiskCyberActivity",
              },
            },
          },
          {
            type: "emit_inbound",
            label: "complete",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("reported-model-attempt"),
          text: "say hi",
        }),
      );
      yield* harness.firstTerminal;
      const completed = harness.events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(completed?.type, "provider_turn.updated");
      if (completed?.type !== "provider_turn.updated") return;
      assert.deepEqual(completed.providerTurn.turnTokenUsage?.models, ["gpt-5.6-sol"]);
      assert.equal(completed.providerTurn.model, "gpt-5.6-sol");
    }).pipe(provideAdapterTestServices),
  );

  it.effect("names the native thread after the T3 title and retries a failed rename", () =>
    Effect.gen(function* () {
      const nativeThreadId = "thread-name-thread";
      const nameSet = (
        id: number,
        name: string,
        response: "result" | "error",
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "expect_outbound",
          label: "thread/name/set",
          frame: { id, method: "thread/name/set", params: { threadId: nativeThreadId, name } },
        },
        {
          type: "emit_inbound",
          label: "thread/name/set",
          frame:
            response === "result"
              ? { id, result: {} }
              : { id, error: { code: -32601, message: "Method not found" } },
        },
      ];
      const turn = (
        id: number,
        nativeTurnId: string,
      ): Array<CodexReplay.CodexAppServerReplayEntry> => {
        const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
        return [
          withReplayRequestId(entries[5]!, id),
          withReplayRequestId(entries[6]!, id),
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ];
      };
      const names: Array<unknown> = [];
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-thread-name",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused",
              prompt: "work",
            }).slice(0, 5),
            ...nameSet(3, CODEX_TEST_THREAD_TITLE, "error"),
            ...turn(4, "thread-name-turn-1"),
            ...nameSet(5, CODEX_TEST_THREAD_TITLE, "result"),
            ...turn(6, "thread-name-turn-2"),
            ...turn(7, "thread-name-turn-3"),
            ...nameSet(8, "Renamed", "result"),
          ],
        }),
        () => Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/name/set") names.push(params);
          }),
      );
      const now = yield* DateTime.now;
      for (const ordinal of [1, 2, 3]) {
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make(`thread-name-${ordinal}`),
            text: "work",
          }),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
        });
        yield* harness.awaitTerminal(ordinal);
      }
      const applyThreadTitle = harness.runtime.applyThreadTitle;
      assert.isDefined(applyThreadTitle);
      for (const title of ["Renamed", "Renamed"]) {
        yield* applyThreadTitle({ providerThread: harness.providerThread, title });
      }

      assert.deepEqual(names, [
        { threadId: nativeThreadId, name: CODEX_TEST_THREAD_TITLE },
        { threadId: nativeThreadId, name: CODEX_TEST_THREAD_TITLE },
        { threadId: nativeThreadId, name: "Renamed" },
      ]);
      assert.deepEqual(
        harness.terminalEvents().map((event) => event.status),
        ["completed", "completed", "completed"],
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("reports MCP servers starting only until the thread's turn opens", () =>
    Effect.gen(function* () {
      const nativeThreadId = "mcp-startup-phase-thread";
      const nativeTurnId = "mcp-startup-phase-turn";
      const status = (name: string, value: "starting" | "ready" | "failed") =>
        ({
          type: "emit_inbound",
          label: `mcp-${name}-${value}`,
          frame: {
            method: "mcpServer/startupStatus/updated",
            params: {
              threadId: nativeThreadId,
              name,
              status: value,
              error: value === "failed" ? "boom" : null,
              failureReason: null,
            },
          },
        }) satisfies CodexReplay.CodexAppServerReplayEntry;
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId,
        prompt: "use the tools",
      });
      // Recorded Codex reports `starting` while turn/start is in flight and `ready` after the turn runs.
      const turnStart =
        preamble.findIndex(
          (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
        ) + 1;
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-mcp-startup-phase",
        entries: [
          ...preamble.slice(0, turnStart),
          status("docs", "starting"),
          status("search", "starting"),
          ...preamble.slice(turnStart),
          // Codex may answer without these, so once the turn is open they are not startup.
          status("late", "starting"),
          status("docs", "ready"),
          status("search", "failed"),
          {
            type: "emit_inbound",
            label: "complete",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      let runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;
      // Turn start republishes the session record, so it must carry the phase until the turn opens.
      const reported = yield* Deferred.make<void>();
      let republished: OrchestrationV2ProviderSession | undefined;
      const harness = yield* makeCodexReplayHarness(
        transcript,
        (event) =>
          event.type === "provider_session.updated" &&
          event.providerSession.startupPhase !== undefined
            ? Deferred.succeed(reported, undefined)
            : Effect.void,
        undefined,
        undefined,
        (entry) =>
          entry.label === "turn/start"
            ? Deferred.await(reported).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    republished = runtime?.providerSession;
                  }),
                ),
              )
            : Effect.void,
      );
      runtime = harness.runtime;
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("mcp-startup-phase-attempt"),
          text: "use the tools",
        }),
      );
      yield* harness.firstTerminal;
      const updates = harness.events.flatMap((event) =>
        event.type === "provider_session.updated"
          ? [
              event.providerSession.startupPhase === undefined
                ? null
                : `${event.providerSession.startupPhase} for ${event.providerSession.startupPhaseThreadId}`,
            ]
          : event.type === "provider_turn.updated" && event.providerTurn.status === "running"
            ? ["turn running"]
            : [],
      );
      assert.deepEqual(updates, [`mcp for ${harness.threadId}`, null, "turn running"]);
      assert.equal(republished?.startupPhase, "mcp");
      assert.equal(republished?.startupPhaseThreadId, harness.threadId);
      assert.isUndefined(harness.runtime.providerSession.startupPhase);
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    "recover",
    "completion-only",
    "exhaust",
    "stop",
    "stop-continued",
    "stop-starting",
    "started-first",
    "completed-first",
    "new-run",
    "steer",
    "start-fails",
    "keep-changed-tier",
  ] as const)("handles terminal Codex capacity failures when retries %s", (outcome) =>
    Effect.gen(function* () {
      const scenario = `capacity-${outcome}`;
      const nativeThreadId = `native-${scenario}`;
      const nativeTurnId = (attempt: number) => `${nativeThreadId}-${attempt}`;
      const prompt = "Continue the task.";
      const capacityError = {
        message: "Selected model is at capacity. Please try a different model.",
        codexErrorInfo: "serverOverloaded",
      };
      const failureEntries = (attempt: number): Array<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "emit_inbound",
          frame: {
            method: "error",
            params: {
              threadId: nativeThreadId,
              turnId: nativeTurnId(attempt),
              willRetry: false,
              error: capacityError,
            },
          },
        },
        {
          type: "emit_inbound",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: {
                ...makeCodexReplayTurn({ id: nativeTurnId(attempt), status: "failed" }),
                error: capacityError,
              },
            },
          },
        },
      ];
      const entries = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: nativeTurnId(0),
        prompt,
      });
      // A speed picked while the first attempt runs; the retry must not send the old one.
      const changedTier = outcome === "keep-changed-tier" ? "fast" : undefined;
      if (changedTier !== undefined) {
        entries.push(
          {
            type: "expect_outbound",
            label: "thread/settings/update",
            frame: {
              id: 4,
              method: "thread/settings/update",
              params: { threadId: nativeThreadId, serviceTier: changedTier },
            },
          },
          { type: "emit_inbound", frame: { id: 4, result: {} } },
        );
      }
      entries.push(
        ...(outcome === "completion-only" ? failureEntries(0).slice(1) : failureEntries(0)),
      );
      if (outcome === "completion-only") entries.push(...failureEntries(0).slice(1));
      // A live rename between attempts must not be undone by the retry.
      const renamedBeforeRetry = outcome === "started-first";
      if (renamedBeforeRetry) {
        entries.push(
          {
            type: "expect_outbound",
            frame: {
              id: 4,
              method: "thread/name/set",
              params: { threadId: nativeThreadId, name: "Renamed" },
            },
          },
          { type: "emit_inbound", frame: { id: 4, result: {} } },
        );
      }
      const retries = outcome === "exhaust" ? 5 : outcome === "stop" ? 0 : 1;
      const steeredText = "Use the smaller change.";
      for (let attempt = 1; attempt <= retries; attempt++) {
        const startId = 3 + attempt + (renamedBeforeRetry || changedTier !== undefined ? 1 : 0);
        const start = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: nativeTurnId(attempt),
          prompt,
        }).slice(-3);
        if (
          outcome === "started-first" ||
          outcome === "stop-starting" ||
          outcome === "completed-first" ||
          outcome === "new-run"
        ) {
          start.splice(1, 0, ...start.splice(2, 1));
        }
        for (const entry of start) {
          if (entry.type === "expect_outbound") {
            entries.push({
              ...entry,
              frame: {
                id: startId,
                method: "turn/start",
                params: {
                  threadId: nativeThreadId,
                  input: [],
                  cwd: "/workspace",
                  model: "gpt-5.4",
                  approvalPolicy: "never",
                  approvalsReviewer: "user",
                  sandboxPolicy: { type: "dangerFullAccess" },
                  summary: "auto",
                  collaborationMode: { mode: "default", settings: { model: "gpt-5.4" } },
                  ...(changedTier === undefined ? {} : { serviceTier: changedTier }),
                },
              },
            });
          } else if (entry.type === "emit_inbound" && entry.label === "turn/start") {
            if (outcome === "completed-first" || outcome === "new-run")
              entries.push({
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId(attempt), status: "completed" }),
                  },
                },
              });
            if (outcome === "new-run") {
              entries.push(
                ...codexReplayPreamble({
                  nativeThreadId,
                  nativeTurnId: nativeTurnId(2),
                  prompt: "Next task.",
                })
                  .slice(-3)
                  .map((next, index) => (index < 2 ? withReplayRequestId(next, 5) : next)),
                ...failureEntries(2),
              );
            }
            entries.push(
              outcome === "start-fails"
                ? {
                    type: "emit_inbound",
                    frame: {
                      id: startId,
                      error: { code: -32603, message: "Start failed" },
                    },
                  }
                : withReplayRequestId(entry, startId),
            );
          } else if (outcome !== "start-fails") {
            entries.push(
              outcome === "stop-starting" && entry.type === "emit_inbound"
                ? { ...entry, afterMs: 1_000 }
                : entry,
            );
            if (outcome === "stop-starting") {
              entries.push(
                {
                  type: "expect_outbound",
                  frame: {
                    id: 5,
                    method: "turn/interrupt",
                    params: { threadId: nativeThreadId, turnId: nativeTurnId(attempt) },
                  },
                },
                { type: "emit_inbound", frame: { id: 5, result: {} } },
              );
            }
          }
        }
        if (outcome === "exhaust") entries.push(...failureEntries(attempt));
        if (
          outcome === "recover" ||
          outcome === "keep-changed-tier" ||
          outcome === "completion-only" ||
          outcome === "started-first" ||
          outcome === "stop-starting"
        ) {
          entries.push({
            type: "emit_inbound",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({
                  id: nativeTurnId(attempt),
                  status: outcome === "stop-starting" ? "interrupted" : "completed",
                }),
              },
            },
          });
        }
        if (outcome === "stop-continued" || outcome === "steer") {
          const steering = outcome === "steer";
          entries.push(
            {
              type: "expect_outbound",
              frame: {
                id: 5,
                method: steering ? "turn/steer" : "turn/interrupt",
                params: steering
                  ? {
                      threadId: nativeThreadId,
                      clientUserMessageId: "message-capacity-steer",
                      expectedTurnId: nativeTurnId(attempt),
                      input: [{ type: "text", text: steeredText }],
                    }
                  : { threadId: nativeThreadId, turnId: nativeTurnId(attempt) },
              },
            },
            {
              type: "emit_inbound",
              frame: { id: 5, result: steering ? { turnId: nativeTurnId(attempt) } : {} },
            },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({
                    id: nativeTurnId(attempt),
                    status: steering ? "completed" : "interrupted",
                  }),
                },
              },
            },
          );
        }
      }
      const milestones = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const starts: Array<unknown> = [];
      const retryStarted = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({ scenario, entries }),
        (event) =>
          event.type === "turn.terminal" ||
          (event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "running")
            ? Queue.offer(milestones, event)
            : Effect.void,
        (method, params) =>
          Effect.gen(function* () {
            if (method === "turn/start") {
              starts.push(params);
              if (starts.length === 2) yield* Deferred.succeed(retryStarted, undefined);
            }
          }),
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make(scenario),
        text: prompt,
      });
      yield* harness.runtime.startTurn(turnInput);
      if (changedTier !== undefined) {
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId(0),
          ),
        );
        yield* (
          harness.runtime.applyModelSelection?.({
            providerThread: harness.providerThread,
            modelSelection: {
              ...CODEX_TEST_MODEL_SELECTION,
              options: [{ id: "serviceTier", value: changedTier }],
            },
          }) ?? Effect.void
        );
      }
      for (let attempt = 1; attempt <= Math.max(retries, 1); attempt++) {
        const milestone = yield* Queue.take(milestones);
        assert.equal(milestone.type, "turn_item.updated");
        if (milestone.type !== "turn_item.updated" || milestone.turnItem.type !== "error") return;
        const providerTurnId = milestone.turnItem.providerTurnId;
        assert.isNotNull(providerTurnId);
        if (providerTurnId === null) return;
        assert.deepEqual(milestone.turnItem.retry, {
          attempt,
          maxAttempts: 5,
          retryDelayMs: Math.min(2_000 * 2 ** (attempt - 1), 30_000),
        });
        assert.isEmpty(harness.terminalEvents());
        if (outcome === "stop") {
          yield* harness.runtime.interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId,
          });
        }
        const steering =
          outcome === "steer"
            ? yield* harness.runtime
                .steerTurn({
                  ...turnInput,
                  providerTurnId,
                  message: { ...turnInput.message, text: steeredText },
                })
                .pipe(Effect.forkScoped)
            : undefined;
        if (renamedBeforeRetry) {
          yield* harness.runtime.applyThreadTitle!({
            providerThread: harness.providerThread,
            title: "Renamed",
          });
        }
        yield* TestClock.adjust(Math.min(2_000 * 2 ** (attempt - 1), 30_000));
        if (outcome === "stop-starting") {
          yield* Deferred.await(retryStarted);
          const stopping = yield* harness.runtime
            .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
            .pipe(Effect.forkScoped);
          yield* TestClock.adjust("1 second");
          yield* Fiber.join(stopping);
        }
        if (steering !== undefined) yield* Fiber.join(steering);
        if (outcome === "stop-continued") {
          yield* harness.until(() =>
            harness.events.some(
              (event) =>
                event.type === "provider_turn.updated" &&
                event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId(1),
            ),
          );
          yield* harness.runtime.interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId,
          });
        }
      }
      yield* harness.awaitTerminal(1);
      if (outcome === "new-run") {
        assert.equal((yield* Queue.take(milestones)).type, "turn.terminal");
        yield* harness.runtime.startTurn({
          ...turnInput,
          attemptId: RunAttemptId.make("capacity-next-task"),
          message: { ...turnInput.message, text: "Next task." },
        });
        const nextRetry = yield* Queue.take(milestones);
        assert.equal(nextRetry.type, "turn_item.updated");
        if (nextRetry.type !== "turn_item.updated" || nextRetry.turnItem.type !== "error") return;
        assert.equal(nextRetry.turnItem.retry?.attempt, 1);
        return;
      }
      const terminal = harness.terminalEvents()[0];
      assert.equal(
        terminal?.status,
        outcome === "recover" ||
          outcome === "keep-changed-tier" ||
          outcome === "completion-only" ||
          outcome === "steer" ||
          outcome === "started-first" ||
          outcome === "completed-first"
          ? "completed"
          : outcome === "stop" || outcome === "stop-continued" || outcome === "stop-starting"
            ? "interrupted"
            : "failed",
      );
      assert.lengthOf(starts, 1 + retries);
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.lengthOf(
        harness.events.filter(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        ),
        outcome === "start-fails" ? 1 : 1 + retries,
      );
      const retryItems = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "error"
          ? [event.turnItem]
          : [],
      );
      assert.isTrue(
        ["completed", "failed", "interrupted"].includes(retryItems.at(-1)?.status ?? ""),
      );
      assert.lengthOf(new Set(retryItems.map((item) => item.id)), 1);

      if (outcome === "recover") {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capacity-retry-" });
        const localTranscript = yield* decodeReplayTranscriptJson(
          (yield* encodeReplayTranscriptJson(
            makeCodexReplayTranscript({ scenario, entries }),
          )).replaceAll(yield* encodeStringJson("/workspace"), yield* encodeStringJson(cwd)),
        );
        const driver = yield* CodexReplay.makeReplayDriver(
          withConfigReads(localTranscript, "Capacity retry"),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:capacity-retry");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-capacity-retry"),
            threadId,
            projectId: ProjectId.make("project:capacity-retry"),
            title: "Capacity retry",
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const retrying = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "error" &&
                event.payload.retry != null &&
                event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-capacity-retry"),
            threadId,
            messageId: MessageId.make("message:capacity-retry"),
            text: prompt,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* worker.drain();
          yield* Fiber.join(retrying);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "running",
          );
          const completed = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) => event.type === "run.updated" && event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("2 seconds");
          yield* Fiber.join(completed);
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(projection.runs.at(-1)?.status, "completed");
          assert.deepEqual(
            projection.providerTurns.map((turn) => turn.status),
            ["failed", "completed"],
          );
          assert.lengthOf(
            projection.messages.filter((message) => message.role === "user"),
            1,
          );
          assert.isNull((yield* Ref.get(driver.state)).failure);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "codex-capacity-retry", runtimePolicyOverride: { cwd } },
              CodexAdapterV2Testkit.layer({ transcript: localTranscript, driver }),
              { runEffectWorker: false },
            ),
          ),
        );
      }
    }).pipe(provideAdapterTestServices),
  );

  it.effect("reports a thread another Codex client is writing to as in use", () =>
    Effect.gen(function* () {
      const nativeThreadId = "thread-open-elsewhere";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-resume-active-writer",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused-turn",
              prompt: "unused-prompt",
            }).slice(0, 5),
            {
              type: "expect_outbound",
              label: "thread/resume",
              frame: {
                id: 3,
                method: "thread/resume",
                params: {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
                  model: CODEX_TEST_MODEL_SELECTION.model,
                  config: CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "active writer",
              frame: {
                id: 3,
                error: {
                  code: -32600,
                  message: `thread ${nativeThreadId} already has an active writer`,
                },
              },
            },
          ],
        }),
      );

      const error = yield* Effect.flip(
        harness.runtime.resumeThread({
          providerThread: harness.providerThread,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        }),
      );

      assert.equal(error._tag, "ProviderAdapterThreadInUseError");
      assert.nestedPropertyVal(error, "providerThreadId", harness.providerThread.id);
      assert.include(error.message, "open in another Codex client");
      assert.nestedPropertyVal(
        error,
        "cause.errorMessage",
        `thread ${nativeThreadId} already has an active writer`,
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("resolves retryable app-server errors on resumed provider activity", () =>
    Effect.gen(function* () {
      const scenario = "codex-provider-api-retry";
      const nativeThreadId = `native-${scenario}-thread`;
      const nativeTurnId = `native-${scenario}-turn`;
      const transcript = makeCodexReplayTranscript({
        scenario,
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId,
            prompt: "Open github.com.",
          }),
          {
            type: "emit_inbound",
            label: "error/retry",
            frame: {
              method: "error",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                willRetry: true,
                error: {
                  message: "Reconnecting... 2/5",
                  additionalDetails: "The response stream disconnected.",
                  codexErrorInfo: {
                    responseStreamDisconnected: { httpStatusCode: 529 },
                  },
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "error/retry/waiting-for-network",
            frame: {
              method: "error",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                willRetry: true,
                error: {
                  message: "Reconnecting... waiting for network",
                  additionalDetails: "Connection failed: error sending request",
                  codexErrorInfo: {
                    responseStreamDisconnected: { httpStatusCode: null },
                  },
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "item/started/after-retry",
            frame: {
              method: "item/started",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                startedAtMs: 1782622445000,
                item: {
                  type: "commandExecution",
                  id: "command-after-provider-retry",
                  command: "pwd",
                  cwd: "/workspace",
                  processId: "42",
                  source: "unifiedExecStartup",
                  status: "inProgress",
                  commandActions: [{ type: "unknown", command: "pwd" }],
                  aggregatedOutput: null,
                  exitCode: null,
                  durationMs: null,
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "item/completed/after-retry",
            frame: {
              method: "item/completed",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                completedAtMs: 1782622445010,
                item: {
                  type: "commandExecution",
                  id: "command-after-provider-retry",
                  command: "pwd",
                  cwd: "/workspace",
                  processId: "42",
                  source: "unifiedExecStartup",
                  status: "completed",
                  commandActions: [{ type: "unknown", command: "pwd" }],
                  aggregatedOutput: "/workspace\n",
                  exitCode: 0,
                  durationMs: 10,
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-provider-api-retry"),
          text: "Open github.com.",
        }),
      );
      yield* harness.awaitTerminal(1);

      const retryItems = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "error" &&
        event.turnItem.retry !== undefined
          ? [event.turnItem]
          : [],
      );
      assert.lengthOf(retryItems, 3);
      assert.equal(retryItems[0]?.status, "running");
      assert.equal(retryItems[0]?.failure.code, "responseStreamDisconnected");
      assert.deepEqual(retryItems[0]?.retry, {
        attempt: 2,
        maxAttempts: 5,
        retryDelayMs: null,
      });
      assert.deepEqual(retryItems[1]?.retry, {
        attempt: 3,
        maxAttempts: null,
        retryDelayMs: null,
      });
      assert.equal(retryItems[2]?.id, retryItems[0]?.id);
      assert.equal(retryItems[2]?.status, "completed");
      assert.equal(retryItems[2]?.title, "Provider recovered");

      const recoveredIndex = harness.events.findIndex(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.status === "completed",
      );
      const resumedCommandIndex = harness.events.findIndex(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.input === "pwd",
      );
      const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");
      assert.isAtLeast(recoveredIndex, 0);
      assert.isAbove(resumedCommandIndex, recoveredIndex);
      assert.isAbove(terminalIndex, resumedCommandIndex);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("fails a stalled 429 provider retry as a usage limit and stops the Codex turn", () =>
    Effect.gen(function* () {
      const scenario = "codex-provider-retry-stall";
      const nativeThreadId = `native-${scenario}-thread`;
      const nativeTurnId = `native-${scenario}-turn`;
      const retryNotice = (attempt: number) => ({
        type: "emit_inbound" as const,
        label: `error/retry-${attempt}`,
        frame: {
          method: "error",
          params: {
            threadId: nativeThreadId,
            turnId: nativeTurnId,
            willRetry: true,
            error: {
              message: `Reconnecting... ${attempt}/5`,
              additionalDetails: "exceeded retry limit, last status: 429 Too Many Requests",
              codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } },
            },
          },
        },
      });
      const transcript = makeCodexReplayTranscript({
        scenario,
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
          retryNotice(1),
          // A later notice in the same retry window must not push the deadline back.
          { ...retryNotice(2), afterMs: 5 * 60 * 1000 },
          {
            type: "expect_outbound",
            label: "turn/interrupt",
            frame: {
              id: 4,
              method: "turn/interrupt",
              params: { threadId: nativeThreadId, turnId: nativeTurnId },
            },
          },
          { type: "emit_inbound", label: "turn/interrupt", frame: { id: 4, result: {} } },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
              },
            },
          },
        ],
      });
      const retryShown = yield* Deferred.make<void>();
      const interruptSent = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "error"
            ? Deferred.succeed(retryShown, undefined)
            : Effect.void,
        (method) =>
          method === "turn/interrupt" ? Deferred.succeed(interruptSent, undefined) : Effect.void,
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          text: "Continue.",
          attemptId: RunAttemptId.make(`attempt-${scenario}`),
        }),
      );
      yield* Deferred.await(retryShown);
      yield* TestClock.adjust("9 minutes");
      assert.isEmpty(harness.terminalEvents());
      yield* TestClock.adjust("1 minute");
      yield* harness.firstTerminal;
      yield* Deferred.await(interruptSent);
      const terminal = harness.terminalEvents()[0];
      assert.equal(terminal?.status, "failed");
      if (terminal?.status !== "failed") return;
      assert.equal(terminal.failure.class, "usage_limit");
      assert.equal(terminal.failure.code, "responseStreamDisconnected");
      assert.equal(
        terminal.failure.message,
        "exceeded retry limit, last status: 429 Too Many Requests",
      );
      assert.equal(terminal.retry?.attempt, 2);
      assert.equal(terminal.threadDisposition, "reusable");
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    // regression: #27773 a first-request 429 only notifies the reset-less premium limit
    {
      name: "first-request-reset",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "newer-reset-during-read",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "replacement",
      code: "usageLimitExceeded",
      notification: true,
      expectedClass: "provider_error",
    },
    {
      name: "late-reset",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "matching-details",
      code: "usageLimitExceeded",
      notification: true,
      expectedClass: "usage_limit",
    },
    {
      name: "deferred-reset",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    { name: "retry", code: "usageLimitExceeded", notification: true, expectedClass: "usage_limit" },
    // A proxy such as CLIProxyAPI strips the snapshot, so only the error text carries the reset.
    {
      name: "message-reset",
      code: "usageLimitExceeded",
      message:
        "You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Nov 11th, 2033 3:37 PM.",
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "exhausted-429",
      code: "responseTooManyFailedAttempts",
      errorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "exhausted-500",
      code: "responseTooManyFailedAttempts",
      errorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 500 } },
      notification: false,
      expectedClass: "provider_error",
    },
    ...([false, true] as const).map(
      (notification) =>
        ({
          name: `disconnected-${notification ? "notification" : "completion"}`,
          code: "responseStreamDisconnected",
          errorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
          notification,
          expectedClass: "transport_error",
        }) as const,
    ),
    {
      name: "connection-failed",
      code: "responseStreamConnectionFailed",
      errorInfo: { responseStreamConnectionFailed: { httpStatusCode: null } },
      notification: false,
      expectedClass: "transport_error",
    },
    {
      name: "http-connection-failed",
      code: "httpConnectionFailed",
      errorInfo: { httpConnectionFailed: { httpStatusCode: null } },
      notification: false,
      expectedClass: "transport_error",
    },
    {
      name: "http-provider-failure",
      code: "httpConnectionFailed",
      errorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
      notification: false,
      expectedClass: "provider_error",
    },
    {
      name: "chatgpt-workspace-limit",
      code: "other",
      details: "subscription_sharing_workplace_individual_usage_limit_exceeded",
      notification: true,
      usedBefore: 100,
      expectedClass: "usage_limit",
      expectedCode: "subscription_sharing_workplace_individual_usage_limit_exceeded",
      expectedMessage: "workspace admin",
    },
    // regression: #25333 ChatGPT sharing limit prose classifies as a usage limit
    {
      name: "chatgpt-sharing-prose-retry",
      code: "responseStreamDisconnected",
      errorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      message: CHATGPT_SHARING_LIMIT_MESSAGE,
      notification: true,
      willRetry: true,
      usedBefore: 100,
      expectedClass: "usage_limit",
      expectedCode: "subscription_sharing_usage_limit_exceeded",
      expectedMessage: "Usage settings",
    },
    {
      name: "chatgpt-sharing-prose",
      code: "responseStreamDisconnected",
      errorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      message: CHATGPT_SHARING_LIMIT_MESSAGE,
      notification: false,
      resetAfter: true,
      expectedClass: "usage_limit",
      expectedCode: "subscription_sharing_usage_limit_exceeded",
      expectedMessage: "Usage settings",
    },
    {
      name: "invalid-encrypted-history",
      code: "other",
      message: JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "invalid_encrypted_content",
          message: "Encrypted content could not be decrypted or parsed.",
        },
        headers: { "x-codex-turn-state": "dummy-sensitive" },
        status: 400,
      }),
      notification: true,
      expectedClass: "provider_error",
      expectedCode: "invalid_encrypted_content",
      expectedMessage: "encrypted conversation history",
    },
    {
      name: "terminal-disconnection",
      code: "responseStreamDisconnected",
      notification: false,
      terminalMessage: "Connection lost.",
      terminalErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      expectedClass: "transport_error",
    },
    {
      name: "sharing-code-mention-retry",
      code: "responseStreamDisconnected",
      errorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      message: "Transport unavailable; this is not subscription_sharing_usage_limit_exceeded.",
      notification: true,
      willRetry: true,
      expectedClass: "transport_error",
    },
    ...(
      [
        {
          name: "generic-disconnection",
          status: null,
          terminalMessage: "Connection lost.",
          expectedClass: "transport_error",
        },
        {
          name: "generic-replacement",
          status: null,
          terminalMessage: "A different failure.",
          expectedClass: "provider_error",
        },
        {
          name: "generic-http-status",
          status: 503,
          terminalMessage: "Connection lost.",
          expectedClass: "provider_error",
        },
        {
          name: "generic-truncated-replacement",
          status: null,
          details: `${"Connection lost. ".repeat(300)}Network cause.`,
          terminalMessage: `${"Connection lost. ".repeat(300)}Different cause.`,
          expectedClass: "provider_error",
        },
        {
          name: "generic-terminal-status",
          status: null,
          terminalMessage: "Connection lost.",
          terminalErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
          expectedClass: "provider_error",
        },
        {
          name: "generic-exhaustion",
          status: null,
          terminalMessage: "Connection lost.",
          terminalErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: null } },
          completionErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: null } },
          expectedClass: "transport_error",
        },
        {
          name: "generic-blank-details",
          status: null,
          details: " ",
          terminalMessage: "Provider stopped this request.",
          expectedClass: "transport_error",
        },
        {
          name: "generic-exhaustion-status",
          status: null,
          terminalMessage: "Connection lost.",
          terminalErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 503 } },
          completionErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: null } },
          expectedClass: "provider_error",
        },
      ] as const
    ).map((scenario) => ({
      ...scenario,
      code: "responseStreamDisconnected" as const,
      errorInfo: { responseStreamDisconnected: { httpStatusCode: scenario.status } },
      notification: true,
      details: "details" in scenario ? scenario.details : "Connection lost.",
    })),
  ] as const)("classifies Codex terminal failures from $name evidence", (scenario) =>
    Effect.gen(function* () {
      const nativeThreadId = `native-limit-${scenario.name}`;
      const nativeTurnId = `turn-limit-${scenario.name}`;
      const message = "message" in scenario ? scenario.message : "Provider stopped this request.";
      const errorInfo = "errorInfo" in scenario ? scenario.errorInfo : scenario.code;
      const resetAt = "2033-05-19T07:20:00.000Z";
      const snapshot = {
        type: "emit_inbound" as const,
        label: "account/rateLimits/updated",
        frame: {
          method: "account/rateLimits/updated",
          params: {
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 100, resetsAt: 2000100000, windowDurationMins: 300 },
            },
          },
        },
      };
      const readsReset =
        scenario.name === "first-request-reset" || scenario.name === "newer-reset-during-read";
      // Usage limits with no known reset read the account before publishing their terminal.
      const readsAccount =
        scenario.expectedClass === "usage_limit" &&
        !("expectedCode" in scenario) &&
        scenario.name !== "deferred-reset";
      const premium = {
        ...snapshot,
        frame: {
          method: "account/rateLimits/updated",
          params: { rateLimits: { limitId: "premium", primary: null, secondary: null } },
        },
      };
      const newerSnapshot = {
        ...snapshot,
        frame: {
          method: "account/rateLimits/updated",
          params: {
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 100, resetsAt: 2000200000, windowDurationMins: 300 },
            },
          },
        },
      };
      const readRequest = {
        type: "expect_outbound" as const,
        label: "account/rateLimits/read",
        frame: { id: 4, method: "account/rateLimits/read", params: null },
      };
      const transcript = makeCodexReplayTranscript({
        scenario: `codex-limit-${scenario.name}`,
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
          ...("usedBefore" in scenario
            ? [
                {
                  ...snapshot,
                  frame: {
                    method: "account/rateLimits/updated",
                    params: {
                      rateLimits: {
                        limitId: "codex",
                        primary: {
                          usedPercent: scenario.usedBefore,
                          resetsAt: 2000100000,
                          windowDurationMins: 300,
                        },
                      },
                    },
                  },
                },
              ]
            : []),
          ...(readsReset ? [premium] : []),
          ...(scenario.name === "deferred-reset" ? [snapshot] : []),
          ...(scenario.name === "deferred-reset"
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "item/completed/subAgentActivity-started",
                  frame: {
                    method: "item/completed",
                    params: {
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      item: {
                        type: "subAgentActivity",
                        id: "limit-child-spawn",
                        kind: "started",
                        agentThreadId: "native-limit-child",
                        agentPath: "/root/limit_child",
                      },
                    },
                  },
                },
                {
                  type: "emit_inbound" as const,
                  label: "turn/started/child",
                  frame: {
                    method: "turn/started",
                    params: {
                      threadId: "native-limit-child",
                      turn: makeCodexReplayTurn({
                        id: "limit-child-turn",
                        status: "inProgress",
                      }),
                    },
                  },
                },
              ]
            : []),
          ...(scenario.notification
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "error",
                  frame: {
                    method: "error",
                    params: {
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      willRetry:
                        scenario.name === "retry" ||
                        "willRetry" in scenario ||
                        "terminalMessage" in scenario,
                      error: {
                        message,
                        codexErrorInfo: errorInfo,
                        additionalDetails:
                          "details" in scenario
                            ? scenario.details
                            : scenario.name === "matching-details"
                              ? "Detailed provider allowance explanation."
                              : null,
                      },
                    },
                  },
                },
              ]
            : []),
          ...("terminalMessage" in scenario
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "error/terminal",
                  frame: {
                    method: "error",
                    params: {
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      willRetry: false,
                      error: {
                        message: scenario.terminalMessage,
                        codexErrorInfo:
                          "terminalErrorInfo" in scenario ? scenario.terminalErrorInfo : "other",
                      },
                    },
                  },
                },
              ]
            : []),
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                  error: {
                    message:
                      "terminalMessage" in scenario
                        ? scenario.terminalMessage
                        : scenario.name === "replacement"
                          ? "A different failure."
                          : message,
                    ...("terminalMessage" in scenario
                      ? {
                          codexErrorInfo:
                            "completionErrorInfo" in scenario
                              ? scenario.completionErrorInfo
                              : "other",
                        }
                      : scenario.notification &&
                          scenario.name !== "matching-details" &&
                          !("details" in scenario)
                        ? {}
                        : { codexErrorInfo: errorInfo }),
                  },
                },
              },
            },
          },
          ...(readsAccount ? [readRequest] : []),
          ...(scenario.name === "newer-reset-during-read" ? [newerSnapshot] : []),
          ...(readsReset
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "account/rateLimits/read",
                  frame: {
                    id: 4,
                    result: {
                      ...premium.frame.params,
                      rateLimitsByLimitId: { codex: snapshot.frame.params.rateLimits },
                    },
                  },
                },
              ]
            : []),
          ...(readsAccount && !readsReset
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "account/rateLimits/read",
                  frame: { id: 4, error: { code: -32600, message: "Not signed in." } },
                },
              ]
            : []),
          ...(scenario.name === "late-reset"
            ? [{ ...snapshot, label: "account/rateLimits/updated/late" }]
            : []),
          ...("resetAfter" in scenario ? [snapshot] : []),
          ...(scenario.name === "deferred-reset"
            ? [
                {
                  ...snapshot,
                  frame: {
                    method: "account/rateLimits/updated",
                    params: {
                      rateLimits: {
                        limitId: "codex",
                        primary: {
                          usedPercent: 100,
                          resetsAt: 2000200000,
                          windowDurationMins: 300,
                        },
                      },
                    },
                  },
                },
                {
                  type: "emit_inbound" as const,
                  label: "turn/completed/child",
                  frame: {
                    method: "turn/completed",
                    params: {
                      threadId: "native-limit-child",
                      turn: makeCodexReplayTurn({
                        id: "limit-child-turn",
                        status: "completed",
                      }),
                    },
                  },
                },
              ]
            : []),
        ],
      });
      const resetReceipt = yield* Deferred.make<void>();
      const snapshotReceipt = yield* Deferred.make<void>();
      const terminalReceipt = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        (event) =>
          event.type === "turn.terminal"
            ? Deferred.succeed(terminalReceipt, undefined)
            : event.type === "turn_item.updated" &&
                event.turnItem.type === "error" &&
                event.turnItem.failure.resetAt === resetAt
              ? Deferred.succeed(resetReceipt, undefined)
              : Effect.void,
        undefined,
        undefined,
        // The late reset must land after the terminal its failed read released.
        (entry) =>
          entry.label === "account/rateLimits/updated/late"
            ? Deferred.await(terminalReceipt)
            : Effect.void,
        () => Deferred.succeed(snapshotReceipt, undefined),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          text: "Continue.",
          attemptId: RunAttemptId.make(`attempt-limit-${scenario.name}`),
        }),
      );
      yield* harness.firstTerminal;
      const terminal = harness.terminalEvents()[0];
      assert.equal(terminal?.status, "failed");
      if (terminal?.status !== "failed") return;
      assert.equal(terminal.failure.class, scenario.expectedClass);
      assert.notInclude(terminal.failure.message, "dummy-sensitive");
      assert.equal(terminal.threadDisposition, "reusable");
      if (scenario.name === "message-reset")
        assert.equal(
          terminal.failure.resetAt,
          DateTime.formatIso(
            DateTime.makeZonedUnsafe(
              { year: 2033, month: 11, day: 11, hour: 15, minute: 38 },
              { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
            ),
          ),
        );
      if (scenario.name === "deferred-reset" || scenario.name === "first-request-reset")
        assert.equal(terminal.failure.resetAt, resetAt);
      if (scenario.name === "newer-reset-during-read")
        assert.equal(terminal.failure.resetAt, "2033-05-20T11:06:40.000Z");
      if (scenario.name === "matching-details")
        assert.equal(terminal.failure.message, "Detailed provider allowance explanation.");
      if ("resetAfter" in scenario) {
        yield* Deferred.await(snapshotReceipt);
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "error" &&
              event.turnItem.failure.resetAt != null,
          ),
        );
      }
      if (scenario.name === "late-reset") {
        yield* Deferred.await(resetReceipt);
        const item = harness.events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.failure.resetAt === resetAt,
        );
        assert.isDefined(item);
      }
      if (scenario.name === "retry" || "willRetry" in scenario)
        assert.equal(terminal.retry?.attempt, 1);
      if ("expectedCode" in scenario && "expectedMessage" in scenario) {
        assert.equal(terminal.failure.code, scenario.expectedCode);
        assert.include(terminal.failure.message, scenario.expectedMessage);
        assert.equal(terminal.failure.resetAt, null);
      }
    }).pipe(provideAdapterTestServices),
  );

  // regression: #17501 Codex 429 retry exhaustion classifies as a usage limit
  it.effect.each([
    {
      code: "responseTooManyFailedAttempts",
      notificationStatus: 500,
      completionStatus: 429,
      willRetry: false,
      expectedClass: "usage_limit",
    },
    {
      code: "responseTooManyFailedAttempts",
      notificationStatus: 429,
      completionStatus: 500,
      willRetry: true,
      expectedClass: "provider_error",
    },
    {
      code: "responseTooManyFailedAttempts",
      notificationStatus: 429,
      completionStatus: null,
      willRetry: false,
      expectedClass: "usage_limit",
    },
    {
      code: "responseTooManyFailedAttempts",
      notificationStatus: 429,
      completionStatus: null,
      willRetry: true,
      expectedClass: "usage_limit",
    },
    {
      code: "responseStreamDisconnected",
      notificationStatus: null,
      completionStatus: 503,
      willRetry: false,
      expectedClass: "provider_error",
    },
    {
      code: "responseStreamDisconnected",
      notificationStatus: 503,
      completionStatus: null,
      willRetry: false,
      expectedClass: "transport_error",
    },
    {
      code: "responseStreamDisconnected",
      notificationStatus: null,
      completionStatus: 503,
      willRetry: true,
      expectedClass: "provider_error",
    },
    {
      code: "responseStreamDisconnected",
      notificationStatus: null,
      completionStatus: null,
      willRetry: false,
      expectedClass: "transport_error",
    },
  ] as const)(
    "honors $code completion HTTP status from $notificationStatus to $completionStatus (retry: $willRetry)",
    ({ code, notificationStatus, completionStatus, expectedClass, willRetry }) =>
      Effect.gen(function* () {
        const name = `${code}-${notificationStatus}-${completionStatus}-${willRetry}`;
        const nativeThreadId = `native-exhaustion-status-${name}`;
        const nativeTurnId = `turn-exhaustion-status-${name}`;
        const message = "Provider stopped this request.";
        const additionalDetails = "Detailed notification evidence.";
        const transcript = makeCodexReplayTranscript({
          scenario: `codex-exhaustion-status-${name}`,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
            {
              type: "emit_inbound",
              label: "error",
              frame: {
                method: "error",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  willRetry,
                  error: {
                    message,
                    codexErrorInfo: {
                      [code]: { httpStatusCode: notificationStatus },
                    },
                    additionalDetails,
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: {
                    ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                    error: {
                      message,
                      codexErrorInfo: {
                        [code]: { httpStatusCode: completionStatus },
                      },
                    },
                  },
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            text: "Continue.",
            attemptId: RunAttemptId.make(`attempt-exhaustion-status-${name}`),
          }),
        );
        yield* harness.firstTerminal;
        const terminal = harness.terminalEvents()[0];
        assert.equal(terminal?.status, "failed");
        if (terminal?.status !== "failed") return;
        assert.equal(terminal.failure.class, expectedClass);
        assert.equal(terminal.failure.code, code);
        assert.equal(terminal.threadDisposition, "reusable");
        const notificationClass =
          code === "responseTooManyFailedAttempts"
            ? notificationStatus === 429
              ? "usage_limit"
              : "provider_error"
            : notificationStatus === null
              ? "transport_error"
              : "provider_error";
        assert.equal(
          terminal.failure.message,
          expectedClass === notificationClass ? additionalDetails : message,
        );
        if (willRetry) assert.equal(terminal.retry?.attempt, 1);
      }).pipe(provideAdapterTestServices),
  );

  // regression: #28032 an unlisted codexErrorInfo dropped the failed turn/completed
  it.effect("fails the turn when Codex reports an error info the schema does not list", () =>
    Effect.gen(function* () {
      const nativeThreadId = "native-unlisted-error-info";
      const nativeTurnId = "turn-unlisted-error-info";
      const message =
        "The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account.";
      const error = { message, codexErrorInfo: "modelNotFound", additionalDetails: null };
      const usage = {
        totalTokens: 1,
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
      };
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-unlisted-error-info",
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "say hi" }),
          {
            type: "emit_inbound",
            label: "error",
            frame: {
              method: "error",
              params: { threadId: nativeThreadId, turnId: nativeTurnId, willRetry: false, error },
            },
          },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: { ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }), error },
              },
            },
          },
          // Notifications dispatch in order, so this marks turn/completed as handled.
          {
            type: "emit_inbound",
            label: "usage",
            frame: {
              method: "thread/tokenUsage/updated",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                tokenUsage: { total: usage, last: usage, modelContextWindow: 200_000 },
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          text: "say hi",
          attemptId: RunAttemptId.make("attempt-unlisted-error-info"),
        }),
      );
      yield* harness.until(
        () =>
          harness.terminalEvents().length > 0 ||
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.tokenUsage != null,
          ),
      );
      const terminal = harness.terminalEvents()[0];
      assert.equal(terminal?.status, "failed");
      if (terminal?.status !== "failed") return;
      assert.equal(terminal.failure.message, message);
    }).pipe(provideAdapterTestServices),
  );
});

describe("CodexAdapterV2 app-server process", () => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "reaps the shared scope once, after the app-server exits",
    () => {
      const events: Array<string> = [];
      // A real process: the spawner does not signal a child whose process group does not exist.
      const factoryLayer = layerAppServerClientFactoryWithSpawn((_command, _args, options) => {
        const child = NodeChildProcess.spawn("/bin/cat", [], options);
        child.once("exit", () => events.push("exit"));
        return child;
      }).pipe(
        Layer.provide(
          Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, {
            native: undefined,
            canonical: undefined,
          }),
        ),
        Layer.provide(NodeServices.layer),
      );
      return Effect.gen(function* () {
        const factory = yield* CodexAppServerClientFactory;
        yield* Effect.scoped(
          factory.open({
            instanceId: CODEX_DEFAULT_INSTANCE_ID,
            threadId: ThreadId.make("thread-codex-scope"),
            providerSessionId: ProviderSessionId.make("session-codex-scope"),
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
            settings: DEFAULT_CODEX_SETTINGS,
            environment: {},
          }),
        );
        assert.deepStrictEqual(events, ["exit", "hobotnica-codex-test.scope"]);
      }).pipe(
        Effect.provide(factoryLayer),
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args, shared }) =>
            Effect.succeed({
              command,
              args,
              unit: shared ? "hobotnica-codex-test.scope" : undefined,
            }),
          stop: (unit) => Effect.sync(() => void events.push(unit)),
        }),
      );
    },
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "stops an app-server that ignores SIGTERM within its kill deadline",
    () =>
      Effect.gen(function* () {
        const { command } = yield* makeCodexAppServerSpawnCommand({
          command: "/bin/sh",
          args: ["-c", "trap '' TERM; echo ready; while :; do sleep 1; done"],
        });
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const scope = yield* Scope.make();
        const child = yield* spawner.spawn(command).pipe(Scope.provide(scope));
        const pid = Number(child.pid);
        const killGroup = () => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {}
        };
        yield* Effect.addFinalizer(() => Effect.sync(killGroup));
        // Stop it only once its SIGTERM trap is set; an early exit would pass without testing it.
        const firstLine = yield* child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runHead,
        );
        assert.deepStrictEqual(firstLine, Option.some("ready"));
        // Scope.close cannot be interrupted, so a regression is ended by this rescue instead of
        // hanging the test; the deadline under test must make it unnecessary.
        let rescued = false;
        // oxlint-disable-next-line hobotnica/no-real-time-wait-in-tests -- a watchdog for a hung child, not a wait for a milestone; it must never fire.
        const rescue = yield* Effect.sleep("10 seconds").pipe(
          Effect.andThen(
            Effect.sync(() => {
              rescued = true;
              killGroup();
            }),
          ),
          Effect.forkChild,
        );
        yield* Scope.close(scope, Exit.void);
        yield* Fiber.interrupt(rescue);
        assert.isFalse(rescued, "the app-server was stopped by its own kill deadline");
        assert.isFalse(yield* child.isRunning.pipe(Effect.orElseSucceed(() => true)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("CodexAdapterV2 maxConcurrentDelegatedSessions", () => {
  const decodeSettings = Schema.decodeUnknownExit(CodexSettings);

  it("omits the override by default and enforces the 1-64 integer range", () => {
    const base = decodeSettings({});
    assert.isTrue(Exit.isSuccess(base));
    if (Exit.isSuccess(base)) {
      assert.isFalse(Object.hasOwn(base.value, "maxConcurrentDelegatedSessions"));
    }
    for (const valid of [1, 32, 64]) {
      const decoded = decodeSettings({ maxConcurrentDelegatedSessions: valid });
      assert.isTrue(Exit.isSuccess(decoded));
      if (Exit.isSuccess(decoded)) {
        assert.equal(decoded.value.maxConcurrentDelegatedSessions, valid);
      }
    }
    for (const invalid of [0, -1, 65, 1.5]) {
      assert.isTrue(Exit.isFailure(decodeSettings({ maxConcurrentDelegatedSessions: invalid })));
    }
  });

  it.effect("defaults adapter admission to 32 and honors a configured override", () =>
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig(
        "codex-admission-limit",
      ).pipe(Effect.orDie);
      const makeAdapter = (maxConcurrentDelegatedSessions?: number) =>
        CodexAdapterV2.makeCodexAdapterV2({
          instanceId: CODEX_DEFAULT_INSTANCE_ID,
          settings: {
            ...DEFAULT_CODEX_SETTINGS,
            ...(maxConcurrentDelegatedSessions === undefined
              ? {}
              : { maxConcurrentDelegatedSessions }),
          },
          environment: {},
          clientFactory: { open: () => Effect.die("unused") },
          digest,
          fileSystem,
          idAllocator,
          serverConfig,
        });

      assert.equal((yield* makeAdapter()).maxConcurrentDelegatedSessions, 32);
      assert.equal((yield* makeAdapter(64)).maxConcurrentDelegatedSessions, 64);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );
});

describe("CodexAdapterV2 quota updates, retry budgets, deadlines and eviction", () => {
  it.effect(
    "publishes named quota windows and removedWindowIds across clears, Free/Go sparse ticks, and non-codex limits",
    () =>
      Effect.gen(function* () {
        const nativeThreadId = "quota-updates-thread";
        const nativeTurnId = "quota-updates-turn";
        const updates: Array<Parameters<NonNullable<CodexAdapterV2Options["onUsageLimits"]>>[0]> =
          [];
        let published: ReturnType<typeof applyUsageLimitsUpdate> = undefined;
        const readPublished = () => published;
        const rateLimit = (rateLimits: Record<string, unknown>) => ({
          type: "emit_inbound" as const,
          frame: {
            method: "account/rateLimits/updated",
            params: { rateLimits },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-quota-updates-merged-and-cleared",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "check limits" }),
              // 1. Exhausted primary + 11% secondary on Free plan (monthly primary)
              rateLimit({
                limitId: "codex",
                planType: "free",
                primary: { usedPercent: 100 },
                secondary: { usedPercent: 11 },
              }),
              // 2. Sparse tick omitting planType with unchanged primary -> must NOT overwrite 43200m with 300m
              rateLimit({
                primary: { usedPercent: 100 },
              }),
              // 3. Non-codex limitId -> ignored completely
              rateLimit({
                limitId: "codex_bengalfox",
                primary: null,
                secondary: { usedPercent: 99 },
              }),
              // 4. Clear exhausted primary + bump secondary -> removes primary & updates secondary
              rateLimit({
                primary: null,
                secondary: { usedPercent: 12 },
              }),
              // 5. Lone null window -> unavailable metadata, not a clear
              rateLimit({
                secondary: null,
              }),
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          undefined,
          undefined,
          undefined,
          undefined,
          (update) =>
            Effect.sync(() => {
              updates.push(update);
              published = applyUsageLimitsUpdate({
                previous: published,
                update,
                checkedAt: update.checkedAt,
              });
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("quota-updates-attempt"),
            text: "check limits",
          }),
        );
        yield* harness.firstTerminal;

        // Exactly 2 updates: initial (1), clear primary + bump secondary (4).
        assert.equal(updates.length, 2);
        const firstPrimary = updates[0]?.windows.find((window) => window.id === "primary");
        assert.equal(firstPrimary?.kind, "monthly");
        assert.equal(firstPrimary?.windowDurationMins, 43_200);
        assert.deepEqual(updates[1]?.removedWindowIds, ["primary"]);
        assert.deepEqual(
          updates[1]?.windows.map((window) => [window.id, window.usedPercent]),
          [["secondary", 12]],
        );
        assert.deepEqual(
          readPublished()?.windows.map((window) => [window.id, window.usedPercent]),
          [["secondary", 12]],
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  const quotaCheckedAt = "2026-07-18T10:00:00.000Z";
  // Replays rate-limit frames over the published account quota. `probeAfterUpdate` is an account
  // probe that lands once the session's first update has been published.
  const replayQuotaFrames = Effect.fn("replayQuotaFrames")(function* (input: {
    readonly scenario: string;
    readonly published?: ServerProviderUsageLimits;
    readonly probeAfterUpdate?: ServerProviderUsageLimits;
    readonly frames: ReadonlyArray<unknown>;
  }) {
    const nativeThreadId = `${input.scenario}-thread`;
    const nativeTurnId = `${input.scenario}-turn`;
    let published = input.published;
    const updates: Array<Parameters<NonNullable<CodexAdapterV2Options["onUsageLimits"]>>[0]> = [];
    const harness = yield* makeCodexReplayHarness(
      makeCodexReplayTranscript({
        scenario: input.scenario,
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "check limits" }),
          ...input.frames.map((frame) => ({ type: "emit_inbound" as const, frame })),
          {
            type: "emit_inbound",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      }),
      undefined,
      undefined,
      undefined,
      undefined,
      (update) =>
        Effect.sync(() => {
          updates.push(update);
          published = applyUsageLimitsUpdate({
            previous: published,
            update,
            checkedAt: update.checkedAt,
          });
          if (updates.length === 1 && input.probeAfterUpdate !== undefined) {
            published = input.probeAfterUpdate;
          }
        }),
    );
    yield* harness.runtime.startTurn(
      makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make(`${input.scenario}-attempt`),
        text: "check limits",
      }),
    );
    yield* harness.firstTerminal;
    return { published, updates };
  });

  it.effect("keeps the published quota when Codex sends its recorded all-null frame", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const recorded = yield* fileSystem.readFileString(
        `${import.meta.dirname}/../testkit/fixtures/command_output_streaming/codex_transcript.ndjson`,
      );
      const frames = recorded
        .split("\n")
        .filter((line) => line.includes('"method":"account/rateLimits/updated"'))
        .map((line) => decodeRecordedEntry(line).frame);
      assert.equal(frames.length, 2);
      const published = codexRateLimitsToLimits({
        checkedAt: quotaCheckedAt,
        snapshot: {
          limitId: "codex",
          planType: "plus",
          primary: { usedPercent: 100, windowDurationMins: 300 },
          secondary: { usedPercent: 40, windowDurationMins: 10_080 },
          individualLimit: { remainingPercent: 50, resetsAt: 1_800_000_000 },
        },
      });
      const result = yield* replayQuotaFrames({ scenario: "quota-all-null", published, frames });
      assert.deepEqual(result.updates, []);
      assert.deepEqual(result.published, published);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("does not replay a cached exhausted primary over a newer account probe", () =>
    Effect.gen(function* () {
      const frame = (rateLimits: Record<string, unknown>) => ({
        method: "account/rateLimits/updated",
        params: { rateLimits },
      });
      const result = yield* replayQuotaFrames({
        scenario: "quota-interleaved-probe",
        probeAfterUpdate: codexRateLimitsToLimits({
          checkedAt: quotaCheckedAt,
          snapshot: {
            limitId: "codex",
            planType: "free",
            primary: { usedPercent: 12 },
            secondary: { usedPercent: 20 },
          },
        }),
        frames: [
          frame({ primary: { usedPercent: 100 }, secondary: { usedPercent: 20 } }),
          frame({ planType: "free", secondary: { usedPercent: 21 } }),
        ],
      });
      assert.deepEqual(
        result.updates.map((update) => update.windows.map((window) => window.id)),
        [["primary", "secondary"], ["secondary"]],
      );
      assert.deepEqual(
        result.published?.windows.map(({ id, kind, usedPercent }) => [id, kind, usedPercent]),
        [
          ["secondary", "weekly", 21],
          ["primary", "monthly", 12],
        ],
      );
      assert.equal(
        usageHeadroom(
          {
            instanceId: CODEX_DEFAULT_INSTANCE_ID,
            driver: CODEX_DRIVER_KIND,
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: quotaCheckedAt,
            models: [],
            slashCommands: [],
            skills: [],
            ...(result.published === undefined ? {} : { usageLimits: result.published }),
          },
          Date.parse(quotaCheckedAt),
          "gpt-6.1-sol",
        ),
        "available",
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect(
    "cancels retry budget watch fibers on replacement and recovery without firing after completion",
    () =>
      Effect.gen(function* () {
        const nativeThreadId = "retry-fiber-cleanup-thread";
        const nativeTurnId = "retry-fiber-cleanup-turn";
        const retryNotices = Array.from({ length: 20 }, (_, index) => ({
          type: "emit_inbound" as const,
          frame: {
            method: "error",
            params: {
              threadId: nativeThreadId,
              turnId: nativeTurnId,
              willRetry: true,
              error: {
                message: `Reconnecting... ${index + 1}/20`,
                codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
              },
            },
          },
        }));
        const interrupts: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "retry-fiber-cleanup",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "recover" }),
              ...retryNotices,
              {
                type: "emit_inbound",
                frame: {
                  method: "item/agentMessage/delta",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    itemId: "msg-recovered",
                    delta: "Recovered.",
                  },
                },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "item/completed",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    completedAtMs: 1_782_622_445_000,
                    item: {
                      type: "agentMessage",
                      id: "msg-recovered",
                      text: "Recovered.",
                      phase: "final_answer",
                      memoryCitation: null,
                    },
                  },
                },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          undefined,
          (method) =>
            method === "turn/interrupt"
              ? Effect.sync(() => void interrupts.push(method))
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("retry-fiber-cleanup"),
            text: "recover",
          }),
        );
        yield* harness.firstTerminal;
        yield* TestClock.adjust("15 minutes");
        assert.deepEqual(interrupts, []);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each([
    {
      name: "responseStreamDisconnected 429",
      errorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } },
      expectedClass: "usage_limit",
    },
    {
      name: "responseStreamConnectionFailed 429",
      errorInfo: { responseStreamConnectionFailed: { httpStatusCode: 429 } },
      expectedClass: "usage_limit",
    },
    {
      name: "httpConnectionFailed 429",
      errorInfo: { httpConnectionFailed: { httpStatusCode: 429 } },
      expectedClass: "usage_limit",
    },
  ] as const)(
    "classifies terminal HTTP 429 transport errors as usage_limit ($name)",
    ({ name, errorInfo, expectedClass }) =>
      Effect.gen(function* () {
        const nativeThreadId = `terminal-429-${name.replace(/\s+/g, "-")}`;
        const nativeTurnId = `turn-429-${name.replace(/\s+/g, "-")}`;
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: nativeThreadId,
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "fail 429" }),
              {
                type: "emit_inbound",
                frame: {
                  method: "error",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    willRetry: false,
                    error: {
                      message: "Too Many Requests",
                      codexErrorInfo: errorInfo,
                    },
                  },
                },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: {
                      ...makeCodexReplayTurn({
                        id: nativeTurnId,
                        status: "failed",
                      }),
                      error: {
                        message: "Too Many Requests",
                        codexErrorInfo: errorInfo,
                      },
                    },
                  },
                },
              },
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(nativeThreadId),
            text: "fail 429",
          }),
        );
        yield* harness.firstTerminal;
        const terminal = harness.terminalEvents()[0];
        assert.equal(terminal?.status, "failed");
        if (terminal?.status === "failed") {
          assert.equal(terminal.failure.class, expectedClass);
        }
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("applies app-server deadline to hung thread/archive", () =>
    Effect.gen(function* () {
      const nativeThreadId = "archive-deadline-thread";
      const archiveSent = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "archive-deadline",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused",
              prompt: "unused",
            }).slice(0, 5),
            {
              type: "expect_outbound",
              frame: { id: 3, method: "thread/archive", params: { threadId: nativeThreadId } },
            },
          ],
        }),
        undefined,
        (method) =>
          method === "thread/archive" ? Deferred.succeed(archiveSent, undefined) : Effect.void,
      );
      const fiber = yield* harness.runtime.unloadThread!({
        providerThread: harness.providerThread,
        archive: true,
      }).pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(archiveSent);
      yield* TestClock.adjust("2 minutes");
      const exit = yield* Fiber.join(fiber);
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("evicts protocol thread routing on thread/closed", () =>
    Effect.gen(function* () {
      const routed: Array<ThreadId | null> = [];
      const logger = makeCodexAppServerProtocolLogger({
        nativeEventLogger: {
          filePath: "/tmp/codex-route-evict.ndjson",
          write: (_entry, threadId) => Effect.sync(() => void routed.push(threadId ?? null)),
          close: () => Effect.void,
        },
        providerSessionId: ProviderSessionId.make("session-route-evict"),
      });
      assert.isDefined(logger);
      if (logger === undefined) return;
      const appThread = ThreadId.make("thread-route-evict");
      yield* logger({
        stage: "decoded",
        direction: "outgoing",
        payload: {
          id: 1,
          method: "thread/start",
          params: { config: { "shell_environment_policy.set.HOBOTNICA_THREAD_ID": appThread } },
        },
      });
      yield* logger({
        stage: "decoded",
        direction: "incoming",
        payload: { id: 1, result: { thread: { id: "native-evict-1" } } },
      });
      yield* logger({
        stage: "decoded",
        direction: "incoming",
        payload: { method: "thread/closed", params: { threadId: "native-evict-1" } },
      });
      yield* logger({
        stage: "decoded",
        direction: "incoming",
        payload: { method: "turn/started", params: { threadId: "native-evict-1" } },
      });
      assert.deepEqual(routed, [appThread, appThread, appThread, null]);
    }),
  );

  it.effect(
    "rejects compactThread, injectHistory, steerTurn, unloadThread, and forkThread when retired",
    () =>
      Effect.gen(function* () {
        const nativeThreadId = "retired-fast-fail-thread";
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "retired-fast-fail",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId,
                nativeTurnId: "unused",
                prompt: "unused",
              }).slice(0, 5),
              {
                type: "expect_outbound",
                frame: { id: 3, method: "thread/archive", params: { threadId: nativeThreadId } },
              },
            ],
          }),
        );
        // Trigger retirement via an unresponsive thread/archive deadline.
        const archiveFiber = yield* harness.runtime.unloadThread!({
          providerThread: harness.providerThread,
          archive: true,
        }).pipe(Effect.exit, Effect.forkScoped);
        yield* TestClock.adjust("2 minutes");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(archiveFiber)));

        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("retired-attempt"),
          text: "after retire",
        });
        assert.isTrue(
          Exit.isFailure(yield* harness.runtime.compactThread!(turnInput).pipe(Effect.exit)),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* harness.runtime.injectHistory!({
              providerThread: harness.providerThread,
              messages: [],
              context: "Retired",
            }).pipe(Effect.exit),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* harness.runtime
              .steerTurn({
                ...turnInput,
                providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
                  driver: CODEX_DRIVER_KIND,
                  nativeTurnId: "unused",
                }),
              })
              .pipe(Effect.exit),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* harness.runtime.unloadThread!({ providerThread: harness.providerThread }).pipe(
              Effect.exit,
            ),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* harness.runtime
              .forkThread({
                sourceProviderThread: harness.providerThread,
                targetThreadId: ThreadId.make("fork-after-retire"),
              })
              .pipe(Effect.exit),
          ),
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );
});
