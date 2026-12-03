// @effect-diagnostics nodeBuiltinImport:off -- workflow fixtures use files and the fake Claude CLI uses Node streams
import * as NodePath from "node:path";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  OrchestrationV2ProviderThread,
  ProviderInstanceId,
  type ResolvedProviderInstanceEnvironment,
  ProviderSessionId,
  RunAttemptId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { SpawnExecutableResolution } from "@hobotnica/shared/shell";
import * as ServerConfig from "../../config.ts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { ClaudeExecutableFileCheck } from "../../provider/Drivers/ClaudeExecutable.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import {
  CLAUDE_HOBOTNICA_MCP_TOOL_TIMEOUT_MS,
  CLAUDE_HOBOTNICA_MCP_TOOL_WILDCARD,
  claudeMcpQueryOverrides,
} from "./ClaudeAdapterV2.mcp.ts";
import { makeClaudeQueryOptions } from "./claudeQueryOptions.ts";
import {
  type ClaudeAgentSdkQueryOptions,
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkQuerySession,
  loggedClaudeQueryOptions,
  withoutClaudeCanUseToolShadowedWarning,
} from "./claudeQueryRunner.ts";
import { CLAUDE_DEFAULT_INSTANCE_ID } from "./claudeIdentity.ts";
import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeAppendSystemPromptFileError,
  ClaudeAppendSystemPromptMissingValueError,
  ClaudeCodeRootRefusalError,
  ClaudeSettingsLaunchArgError,
} from "./claudeQueryErrors.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import {
  DEFAULT_CLAUDE_SETTINGS,
  CLAUDE_TEST_MODEL_SELECTION,
  CLAUDE_TEST_RESTART_MODEL_SELECTION,
  CLAUDE_TEST_RUNTIME_POLICY,
  makeClaudeTestTurnInput,
  WAKE_NATIVE_SESSION,
  claudeSdkFrame,
  makeAssistantTextFrame,
  makeResultFrame,
  turnOneResult,
  wakeTurnInit,
  makeChangeSignal,
  makeWakeHarnessWithOptions,
  lastProviderTurn,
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

describe("ClaudeAdapterV2 SDK warnings", () => {
  it("drops only the SDK's canUseTool shadowing warning while opening a query", async () => {
    using emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    for (const options of [
      {
        permissionMode: "default",
        allowedTools: [CLAUDE_HOBOTNICA_MCP_TOOL_WILDCARD],
      },
      { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true },
    ] satisfies ReadonlyArray<ClaudeSdk.Options>) {
      const query = withoutClaudeCanUseToolShadowedWarning(() =>
        ClaudeSdk.query({
          prompt: "",
          options: {
            ...options,
            canUseTool: async (_toolName, input) => ({ behavior: "allow", updatedInput: input }),
            pathToClaudeCodeExecutable: "/nonexistent/claude",
          },
        }),
      );
      await query.next().catch(() => undefined);
    }
    withoutClaudeCanUseToolShadowedWarning(() =>
      process.emitWarning("unrelated", { code: "UNRELATED_WARNING" }),
    );

    assert.deepEqual(
      emitWarning.mock.calls.map(([, options]) =>
        typeof options === "object" ? options.code : options,
      ),
      ["UNRELATED_WARNING"],
    );
    assert.strictEqual<unknown>(process.emitWarning, emitWarning);
  });
});

describe("ClaudeAdapterV2 native protocol logging", () => {
  it("injects thread-scoped MCP configuration without logging the credential", () => {
    const threadId = ThreadId.make("thread-claude-mcp");
    const mcpSession = {
      environmentId: EnvironmentId.make("environment-claude-mcp"),
      threadId,
      providerSessionId: "mcp-session-claude",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-claude-token",
      browserToolsAvailable: true,
    };

    const overrides = claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: false,
      allowedTools: ["Read"],
    });
    assert.deepEqual(overrides, {
      allowedTools: ["Read", "mcp__hobotnica__*"],
      mcpServers: {
        hobotnica: {
          type: "http",
          url: "http://127.0.0.1:43123/mcp",
          headers: {
            Authorization: "Bearer secret-claude-token",
          },
          timeout: CLAUDE_HOBOTNICA_MCP_TOOL_TIMEOUT_MS,
        },
      },
    });

    const options = makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      nativeThreadId: "native-thread-claude-mcp",
      resume: false,
      cwd: "/workspace",
      allowedTools: overrides.allowedTools ?? [],
      mcpServers: overrides.mcpServers ?? {},
      environment: {},
    });
    assert.isObject(options.systemPrompt);
    const systemPrompt = options.systemPrompt as {
      readonly type: string;
      readonly preset: string;
      readonly append?: string;
    };
    assert.equal(systemPrompt.type, "preset");
    assert.equal(systemPrompt.preset, "claude_code");
    assert.include(systemPrompt.append ?? "", "Use `delegate_task`");
    assert.include(systemPrompt.append ?? "", "call `hobotnica_background_wait`");
    assert.notInclude(systemPrompt.append ?? "", "device_open");
    const logged = loggedClaudeQueryOptions(options);
    assert.equal(logged.hasMcpServers, true);
    assert.notInclude(JSON.stringify(logged), "secret-claude-token");
  });

  it("logs --settings key names without their values", () => {
    const options = makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-thread-claude-settings-log",
      resume: false,
      cwd: "/workspace",
      sdkSettings: { env: { ANTHROPIC_API_KEY: "secret-settings-key" } },
    });
    const logged = loggedClaudeQueryOptions(options);
    assert.deepEqual(logged.settingKeys, ["env", "showThinkingSummaries"]);
    assert.notInclude(JSON.stringify(logged), "secret-settings-key");
  });
});

describe("ClaudeAdapterV2 append-system-prompt-file launch argument", () => {
  const startTurnWithLaunchArgs = Effect.fnUntraced(function* (launchArgs: string, cwd: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const opened: Array<ClaudeAgentSdkQueryOptions> = [];
    const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
      instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
      settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs },
      environment: {},
      attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-append-" }),
      fileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed("native-thread-claude-append-file"),
        open: (input) =>
          Effect.sync(() => {
            opened.push(input.options);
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
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd,
    });
    const threadId = ThreadId.make("thread-claude-append-file");
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-claude-append-file"),
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      runtimePolicy,
    });
    const exit = yield* runtime
      .startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-append-file"),
          text: "What is the sentinel?",
          attachments: [],
          runtimePolicy,
        }),
      )
      .pipe(Effect.exit);
    return { exit, opened };
  });

  const appendSystemPrompt = (options: ClaudeAgentSdkQueryOptions | undefined) =>
    (options?.systemPrompt as { readonly append?: string } | undefined)?.append;

  // regression: #35594 append text starting with "--" was read as a missing value
  it.effect("sends append launch text that starts with two hyphens to Claude", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-append-cwd-" });
        const plain = yield* startTurnWithLaunchArgs("", cwd);
        const { exit, opened } = yield* startTurnWithLaunchArgs(
          '--append-system-prompt "-- Always answer in English"',
          cwd,
        );
        assert.isTrue(Exit.isSuccess(exit));
        assert.lengthOf(opened, 1);
        assert.equal(
          appendSystemPrompt(opened[0]),
          `${appendSystemPrompt(plain.opened[0])}\n\n-- Always answer in English`,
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
    ),
  );

  it.effect("sends append launch arguments to Claude after the T3 instructions", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-append-cwd-" });
      yield* fileSystem.writeFileString(NodePath.join(cwd, "rules.md"), "File sentinel\n");
      const plain = yield* startTurnWithLaunchArgs("", cwd);
      const { exit, opened } = yield* startTurnWithLaunchArgs(
        '--append-system-prompt "Inline sentinel" --append-system-prompt-file rules.md --system-prompt Replacement',
        cwd,
      );
      assert.isTrue(Exit.isSuccess(exit));
      assert.lengthOf(opened, 1);
      assert.equal(
        appendSystemPrompt(opened[0]),
        `${appendSystemPrompt(plain.opened[0])}\n\nFile sentinel\n\nInline sentinel`,
      );
      assert.isUndefined(opened[0]!.extraArgs?.["append-system-prompt"]);
      assert.isUndefined(opened[0]!.extraArgs?.["append-system-prompt-file"]);
      assert.equal(opened[0]!.extraArgs?.["system-prompt"], "Replacement");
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

  // regression: #15073 the SDK replaced the --settings launch argument with T3's settings
  it.effect.each([
    `--settings '{"skillOverrides":{"lint":"off"},"showThinkingSummaries":false}'`,
    "--settings user-settings.json",
  ])("merges %s beneath T3's settings", (launchArgs) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-settings-" });
      yield* fileSystem.writeFileString(
        NodePath.join(cwd, "user-settings.json"),
        '{"skillOverrides":{"lint":"off"},"showThinkingSummaries":false}',
      );
      const { exit, opened } = yield* startTurnWithLaunchArgs(launchArgs, cwd);
      assert.isTrue(Exit.isSuccess(exit));
      assert.deepInclude(opened[0]!.settings, {
        skillOverrides: { lint: "off" },
        showThinkingSummaries: true,
      });
      assert.isUndefined(opened[0]!.extraArgs?.["settings"]);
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

  // regression: #26631 `~/` launch argument paths resolved under the project cwd
  it.effect.each([
    [
      "--settings ~/.claude/settings.json",
      (options: ClaudeAgentSdkQueryOptions) =>
        assert.deepInclude(options.settings, { skillOverrides: { lint: "off" } }),
    ],
    [
      "--append-system-prompt-file ~/.claude/settings.json",
      (options: ClaudeAgentSdkQueryOptions) =>
        assert.include(appendSystemPrompt(options), '{"skillOverrides":{"lint":"off"}}'),
    ],
  ] as const)("reads %s from the home directory", ([launchArgs, assertOptions]) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-cwd-" });
      yield* fileSystem.makeDirectory(NodePath.join(home, ".claude"));
      yield* fileSystem.writeFileString(
        NodePath.join(home, ".claude", "settings.json"),
        '{"skillOverrides":{"lint":"off"}}',
      );
      const { exit, opened } = yield* startTurnWithLaunchArgs(launchArgs, cwd).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
      if (Exit.isFailure(exit)) {
        assert.fail(makeProviderFailure({ cause: exit.cause, class: "provider_error" }).message);
      }
      assert.lengthOf(opened, 1);
      assertOptions(opened[0]!);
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

  // regression: #20413 malformed append-system-prompt launch args fail before a query opens
  it.effect.each([
    [
      "--append-system-prompt-file missing.md",
      (cwd: string) =>
        new ClaudeAppendSystemPromptFileError({
          path: NodePath.join(cwd, "missing.md"),
        }).message,
    ],
    [
      "--append-system-prompt-file",
      () =>
        new ClaudeAppendSystemPromptMissingValueError({
          flag: "--append-system-prompt-file",
        }).message,
    ],
    [
      "--append-system-prompt-file=",
      () =>
        new ClaudeAppendSystemPromptMissingValueError({
          flag: "--append-system-prompt-file",
        }).message,
    ],
    [
      "--append-system-prompt",
      () =>
        new ClaudeAppendSystemPromptMissingValueError({
          flag: "--append-system-prompt",
        }).message,
    ],
    [
      "--settings missing.json",
      (cwd: string) =>
        new ClaudeSettingsLaunchArgError({
          path: NodePath.join(cwd, "missing.json"),
        }).message,
    ],
    ["--settings '{not json}'", () => new ClaudeSettingsLaunchArgError({}).message],
    // Without a closing brace this must not become a file path that echoes the secret.
    [
      `--settings '{"env":{"ANTHROPIC_API_KEY":"secret-settings-key"},'`,
      () => new ClaudeSettingsLaunchArgError({}).message,
    ],
  ] as const)("fails the turn before opening Claude for %s", ([launchArgs, expectedMessage]) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-append-cwd-" });
      const { exit, opened } = yield* startTurnWithLaunchArgs(launchArgs, cwd);
      assert.lengthOf(opened, 0);
      assert.isTrue(Exit.isFailure(exit));
      if (!Exit.isFailure(exit)) return;
      assert.equal(
        makeProviderFailure({ cause: exit.cause, class: "provider_error" }).message,
        expectedMessage(cwd),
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

describe("ClaudeAdapterV2 provider installation gate", () => {
  it.effect("opens each turn's Claude process inside the installation gate", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const log: Array<string> = [];
      const instanceId = CLAUDE_DEFAULT_INSTANCE_ID;
      const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId,
        settings: DEFAULT_CLAUDE_SETTINGS,
        environment: {},
        attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-gate-" }),
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        installationGate: ProviderInstallationGate.ProviderInstallationGate.of({
          execute: (gatedInstanceId, effect) =>
            Effect.sync(() => log.push(`enter ${gatedInstanceId}`)).pipe(
              Effect.andThen(effect),
              Effect.ensuring(Effect.sync(() => log.push("exit"))),
            ),
          update: () => Effect.die("unused"),
        }),
        queryRunner: {
          allocateSessionId: Effect.succeed("native-thread-claude-gate"),
          open: (input) =>
            Effect.gen(function* () {
              log.push("open query");
              if (input.onStartupPhase !== undefined) yield* input.onStartupPhase("mcp");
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
              } satisfies ClaudeAgentSdkQuerySession;
            }),
          forkSession: () => Effect.die("unused"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-gate-cwd-" }),
      });
      const threadId = ThreadId.make("thread-claude-gate");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-gate"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
      assert.deepStrictEqual(log, []);

      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-gate"),
          text: "Hello",
          attachments: [],
          runtimePolicy,
        }),
      );

      assert.deepStrictEqual(log, [`enter ${instanceId}`, "open query", "exit"]);
      // The step reported while the process opens is cleared before the turn runs.
      const startup = yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider_session.updated" || event.type === "provider_turn.updated",
        ),
        Stream.take(3),
        Stream.runCollect,
      );
      assert.deepStrictEqual(
        Array.from(startup, (event) =>
          event.type === "provider_session.updated"
            ? (event.providerSession.startupPhase ?? null)
            : event.type === "provider_turn.updated"
              ? event.providerTurn.status
              : null,
        ),
        ["mcp", null, "running"],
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

const captureSdkExecutablePaths = Effect.fn("captureSdkExecutablePaths")(function* (
  binaryPath: string,
  environment: ResolvedProviderInstanceEnvironment = [],
) {
  const executablePaths: Array<string | undefined> = [];
  const taskToolEnvironment: Array<string | undefined> = [];
  const adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
    {
      instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
      displayName: undefined,
      environment,
      enabled: true,
      config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath },
    },
    {},
  ).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-claude-binary-path-",
      }),
    ),
    Effect.provideService(ClaudeAgentSdkQueryRunner, {
      allocateSessionId: Effect.succeed("native-thread-claude-binary-path"),
      open: (input) =>
        Effect.sync(() => {
          executablePaths.push(input.options.pathToClaudeCodeExecutable);
          taskToolEnvironment.push(input.options.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS);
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
    }),
  );
  const threadId = ThreadId.make("thread-claude-binary-path");
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-claude-binary-path"),
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
    runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
    runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
  });
  yield* runtime.startTurn(
    makeClaudeTestTurnInput({
      threadId,
      providerThread,
      now: yield* DateTime.now,
      attemptId: RunAttemptId.make("attempt-claude-binary-path"),
      text: "hello",
      attachments: [],
    }),
  );
  return { executablePaths, taskToolEnvironment };
});

describe("ClaudeAdapterV2 executable path", () => {
  it.effect("follows a bare claude on Windows to the npm package executable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const npmDir = "C:\\Users\\dev\\AppData\\Roaming\\npm";
        const packageExe = `${npmDir}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
        const { executablePaths } = yield* captureSdkExecutablePaths("claude").pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(SpawnExecutableResolution, () => `${npmDir}\\claude.cmd`),
          Effect.provideService(ClaudeExecutableFileCheck, (filePath) => filePath === packageExe),
        );

        assert.deepEqual(executablePaths, [packageExe]);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          ProviderInstallationGate.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );
});

describe("ClaudeAdapterV2 background wake turns", () => {
  it.effect("reports the session cwd on each process's first init, not on repeated inits", () =>
    Effect.gen(function* () {
      const initCwds: Array<string> = [];
      const harness = yield* makeWakeHarnessWithOptions({
        freshQueueOnReopen: true,
        close: (queue) => Queue.shutdown(queue),
        onSessionInit: (cwd) =>
          Effect.sync(() => {
            initCwds.push(cwd);
          }),
      });
      // The CLI may report a resolved path, not the cwd clients key their snapshots on.
      const init = (uuid: string) =>
        claudeSdkFrame({
          type: "system",
          subtype: "init",
          cwd: "/private/workspace",
          session_id: WAKE_NATIVE_SESSION,
          uuid,
        });
      const latest = (): OrchestrationV2ProviderThread => {
        const event = harness.events.findLast(
          (candidate) => candidate.type === "provider_thread.updated",
        );
        return event?.type === "provider_thread.updated"
          ? event.providerThread
          : harness.providerThread;
      };
      const turn = (ordinal: number) =>
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: latest(),
          now: DateTime.makeUnsafe(0),
          attemptId: RunAttemptId.make(`session-init-${ordinal}`),
          text: `Turn ${ordinal}`,
          attachments: [],
          providerTurnOrdinal: ordinal,
        });
      yield* harness.runtime.startTurn(turn(1));
      assert.deepEqual(initCwds, []);
      yield* harness.offerAndWait(init("00000000-0000-4000-8000-000000000701"));
      assert.deepEqual(initCwds, ["/workspace"]);
      yield* harness.offerAndWait(turnOneResult);
      yield* Queue.take(harness.terminalReceipts);
      // The CLI repeats init on every turn of one process; its startup hooks ran once.
      yield* harness.runtime.startTurn(turn(2));
      yield* harness.offerAndWait(init("00000000-0000-4000-8000-000000000702"));
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000703", result: "Two." }),
      );
      yield* Queue.take(harness.terminalReceipts);
      assert.deepEqual(initCwds, ["/workspace"]);
      yield* harness.runtime.interruptTurn({
        providerThread: latest(),
        providerTurnId: lastProviderTurn(harness.events).id,
        requestRuntimeRestart: true,
      });
      yield* harness.runtime.startTurn(turn(3));
      assert.equal(harness.processQueues.length, 2);
      yield* harness.offerAndWait(init("00000000-0000-4000-8000-000000000704"));
      assert.deepEqual(initCwds, ["/workspace", "/workspace"]);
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

  it.effect("reports connecting while a process's first API request is unanswered", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        freshQueueOnReopen: true,
        close: (queue) => Queue.shutdown(queue),
      });
      const status = (uuid: string) =>
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: "requesting",
          uuid,
          session_id: WAKE_NATIVE_SESSION,
        });
      const latest = (): OrchestrationV2ProviderThread => {
        const event = harness.events.findLast(
          (candidate) => candidate.type === "provider_thread.updated",
        );
        return event?.type === "provider_thread.updated"
          ? event.providerThread
          : harness.providerThread;
      };
      const turn = (ordinal: number) =>
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: latest(),
          now: DateTime.makeUnsafe(0),
          attemptId: RunAttemptId.make(`connecting-phase-${ordinal}`),
          text: `Turn ${ordinal}`,
          attachments: [],
          providerTurnOrdinal: ordinal,
        });
      const phases = () =>
        harness.events.flatMap((event) =>
          event.type === "provider_session.updated"
            ? [event.providerSession.startupPhase ?? null]
            : [],
        );
      yield* harness.runtime.startTurn(turn(1));
      // Init lands before the request and must not count as its answer.
      yield* harness.offerAndWait(wakeTurnInit);
      yield* harness.offerAndWait(status("00000000-0000-4000-8000-000000000901"));
      yield* harness.offerAndWait(
        makeAssistantTextFrame({ uuid: "00000000-0000-4000-8000-000000000902", text: "Hi." }),
      );
      // A later request in the same turn is the model working, not startup.
      yield* harness.offerAndWait(status("00000000-0000-4000-8000-000000000903"));
      yield* harness.offerAndWait(turnOneResult);
      yield* Queue.take(harness.terminalReceipts);
      assert.deepEqual(phases(), ["connecting", null]);
      // The next turn reuses the running process, so its request is not startup either.
      yield* harness.runtime.startTurn(turn(2));
      yield* harness.offerAndWait(status("00000000-0000-4000-8000-000000000904"));
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000905", result: "Two." }),
      );
      yield* Queue.take(harness.terminalReceipts);
      assert.equal(harness.processQueues.length, 1);
      assert.deepEqual(phases(), ["connecting", null]);
      yield* harness.runtime.interruptTurn({
        providerThread: latest(),
        providerTurnId: lastProviderTurn(harness.events).id,
        requestRuntimeRestart: true,
      });
      yield* harness.runtime.startTurn(turn(3));
      assert.equal(harness.processQueues.length, 2);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "init",
          cwd: "/workspace",
          session_id: WAKE_NATIVE_SESSION,
          uuid: "00000000-0000-4000-8000-000000000906",
        }),
      );
      yield* harness.offerAndWait(status("00000000-0000-4000-8000-000000000907"));
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000908", result: "Three." }),
      );
      yield* Queue.take(harness.terminalReceipts);
      assert.deepEqual(phases(), ["connecting", null, "connecting", null]);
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

  it.effect("shows Claude's root refusal when its query exits before the turn starts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* openAdapterWhoseFirstQueryEndsBeforeItsFirstFrame(
          "claude-query-refuses-root-before-frame",
          Stream.fail(
            new ClaudeAgentSdkQueryRunnerError({
              method: "fromAsyncIterable",
              cause: new ClaudeCodeRootRefusalError({
                cause: new Error("Claude Code process exited with code 1"),
              }),
            }),
          ),
        );
        const started = yield* harness.runtime
          .startTurn(harness.turnInput("a", 1))
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(started));
        if (Exit.isFailure(started)) {
          assert.strictEqual(
            makeProviderFailure({ cause: started.cause, class: "transport_error" }).message,
            "Claude Code exited before it started: --dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons",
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
    ),
  );

  it.effect("fails a turn whose Claude query ends before its first frame", () =>
    Effect.gen(function* () {
      const harness = yield* openAdapterWhoseFirstQueryEndsBeforeItsFirstFrame(
        "claude-query-dies-before-frame",
      );
      const started = yield* harness.runtime.startTurn(harness.turnInput("a", 1)).pipe(Effect.exit);
      assert.isTrue(
        Exit.isFailure(started),
        "a turn whose Claude query ended before its first frame started running on the dead query",
      );
      if (Exit.isFailure(started)) {
        assert.include(
          Cause.pretty(started.cause),
          "Claude provider query ended before the turn could start.",
        );
      }
      const followUp = yield* harness.runtime
        .startTurn(harness.turnInput("b", 2))
        .pipe(Effect.exit);
      assert.isTrue(
        Exit.isSuccess(followUp),
        `the turn whose query ended before its first frame is still active: ${
          Exit.isFailure(followUp) ? Cause.pretty(followUp.cause) : ""
        }`,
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

  // regression: #20413 an unreadable append file must not tear down the running process
  it.effect("keeps the live process when its replacement cannot read the append file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-append-replacement-",
      });
      const appendFile = NodePath.join(cwd, "rules.md");
      yield* fileSystem.writeFileString(appendFile, "File sentinel\n");
      const processQueues: Array<Queue.Queue<SDKMessage>> = [];
      let closes = 0;
      const firstTurnTerminal = yield* Deferred.make<void>();
      const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        settings: {
          ...DEFAULT_CLAUDE_SETTINGS,
          launchArgs: "--append-system-prompt-file rules.md",
        },
        environment: {},
        attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-append-replacement-attachments-",
        }),
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        continuationRequests: { offer: () => Effect.void },
        queryRunner: {
          allocateSessionId: Effect.succeed(WAKE_NATIVE_SESSION),
          open: () =>
            Effect.gen(function* () {
              const sdkMessages = yield* Queue.unbounded<SDKMessage>();
              processQueues.push(sdkMessages);
              return {
                messages: Stream.fromQueue(sdkMessages),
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
                close: Effect.sync(() => {
                  closes += 1;
                }).pipe(Effect.andThen(Queue.shutdown(sdkMessages))),
              };
            }),
          forkSession: () => Effect.die("unused forkSession"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd,
      });
      const threadId = ThreadId.make("thread-claude-append-replacement");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-append-replacement"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          event.type === "turn.terminal"
            ? Deferred.succeed(firstTurnTerminal, undefined)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;

      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-append-replacement-a"),
          text: "What is the sentinel?",
          attachments: [],
          runtimePolicy,
        }),
      );
      yield* Queue.offer(
        processQueues[0]!,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000a01",
          result: "File sentinel",
        }),
      );
      yield* Deferred.await(firstTurnTerminal);

      yield* fileSystem.remove(appendFile);
      // A thinking change cannot apply live, so this turn must replace the process.
      const refused = yield* runtime
        .startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread: { ...providerThread, status: "active" },
            now,
            attemptId: RunAttemptId.make("attempt-claude-append-replacement-b"),
            text: "Switch model.",
            attachments: [],
            providerTurnOrdinal: 2,
            modelSelection: CLAUDE_TEST_RESTART_MODEL_SELECTION,
            runtimePolicy,
          }),
        )
        .pipe(Effect.flip);
      assert.equal(
        makeProviderFailure({ cause: refused, class: "provider_error" }).message,
        new ClaudeAppendSystemPromptFileError({ path: appendFile }).message,
      );
      assert.lengthOf(processQueues, 1);
      assert.equal(closes, 0);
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

  // regression: #26082 a killed Claude process names its signal on the failed turn
  it.effect("names the signal that killed the Claude process on the failed turn", () =>
    Effect.gen(function* () {
      const changes = yield* makeChangeSignal;
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-v2-process-signal-",
      });
      const sdkMessages = yield* Queue.unbounded<SDKMessage, ClaudeAgentSdkQueryRunnerError>();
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
        queryRunner: {
          allocateSessionId: Effect.succeed(WAKE_NATIVE_SESSION),
          open: () =>
            Effect.succeed({
              messages: Stream.fromQueue(sdkMessages),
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
              close: Queue.shutdown(sdkMessages),
            }),
          forkSession: () => Effect.die("unused forkSession"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const threadId = ThreadId.make("thread-claude-process-signal");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-process-signal"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event);
          }).pipe(Effect.andThen(changes.notify)),
        ),
        Effect.forkScoped,
      );
      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-process-signal"),
          text: "Write a long reply.",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        sdkMessages,
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000026082",
          text: "Here is the first part",
        }),
      );
      // Mirrors ProcessTransport.getProcessExitError in @anthropic-ai/claude-agent-sdk.
      const processExit = Object.assign(
        new Error(
          "Claude Code process terminated by signal SIGABRT. stderr: fork failed: Resource temporarily unavailable",
        ),
        {
          telemetryMessage: "Claude Code process terminated by signal SIGABRT",
          errorClass: "process_killed_by_signal",
          signal: "SIGABRT",
        },
      );
      yield* Queue.fail(
        sdkMessages,
        new ClaudeAgentSdkQueryRunnerError({
          method: "messages",
          cause: processExit,
        }),
      );

      yield* changes.until(() => events.some((event) => event.type === "turn.terminal"));
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.status, "failed");
      if (terminal?.status !== "failed") return;
      assert.include(terminal.failure.message, "Claude Code process terminated by signal SIGABRT");
      assert.notInclude(terminal.failure.message, "stderr");
      assert.equal(terminal.failure.code, "process_killed_by_signal");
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
