import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import type { AskUserQuestionInput } from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ChiefOfStaffScope,
  type OrchestrationV2DelegatedFrom,
  OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderSessionId,
  RunAttemptId,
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
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { chiefOfStaffOrchestrationSection } from "@hobotnica/provider-core/server/orchestrationInstructions";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeModelCatalog,
  scopeClaudeModelCatalog,
  withClaudeCodeModelRoutes,
} from "../../provider/ClaudeModelCatalog.ts";
import {
  makeClaudeCodeModelRoutes,
  resolveClaudeModelSettingsKey,
} from "../../provider/ClaudeCodeModelRoutes.ts";
import { resolveProviderCatalog } from "../../provider/ModelManifest.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import {
  claudeAutoModeUnavailableNotice,
  claudeQueryEnvironment,
  claudeToolSearchOverride,
} from "./ClaudeAdapterV2.launch.ts";
import { claudeSdkUserInputAnswers, claudeUserInputQuestions } from "./claudeToolProjection.ts";
import { makeClaudeQueryOptions } from "./claudeQueryOptions.ts";
import {
  CLAUDE_READ_ONLY_ALLOWED_TOOLS,
  claudeRuntimeQueryPolicyForRuntimePolicy,
  resolveClaudeModeAvailability,
} from "./claudeRuntimePolicy.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import { CLAUDE_DEFAULT_INSTANCE_ID } from "./ClaudeAdapterV2.testkit.ts";
import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeBackgroundWorkBlocksQueryReplacementError,
} from "./claudeQueryErrors.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import {
  makeStubClaudeQueryRunner,
  makeStubClaudeQuery,
  DEFAULT_CLAUDE_SETTINGS,
  CUSTOM_MODEL_CLAUDE_SETTINGS,
  CLAUDE_TEST_MODEL_SELECTION,
  CLAUDE_TEST_RESTART_MODEL_SELECTION,
  CLAUDE_TEST_RUNTIME_POLICY,
  makeClaudeTestTurnInput,
  WAKE_NATIVE_SESSION,
  WAKE_TASK_ID,
  WAKE_SUMMARY,
  WAKE_RESULT_TEXT,
  claudeSdkFrame,
  wakeTaskStarted,
  makeResultFrame,
  turnOneResult,
  wakeNotification,
  wakeTurnInit,
  wakeResult,
  yieldTicks,
  makeWakeHarnessWithOptions,
  lastProviderTurn,
} from "./ClaudeAdapterV2.testkit.ts";
import { makeChangeSignal, provideAdapterTestServices } from "./adapterTestServices.testkit.ts";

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

const AUTO_COMPACT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({
  autoCompactWindow: "300000",
});

const ALIAS_CUSTOM_MODEL_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({
  customModels: ["haiku", "sonnet"],
});

const ULTRACODE_CUSTOM_MODEL_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({
  customModels: [
    {
      slug: "claude-custom-tuned",
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "high", label: "High", isDefault: true },
              { id: "ultracode", label: "Ultracode" },
            ],
          },
        ],
      },
    },
  ],
});

describe("ClaudeAdapterV2 runtime query policy", () => {
  it.each([
    "-- --thinking-display omitted",
    "--thinking-display summarized -- --thinking-display omitted",
  ])("does not treat operands after -- as SDK flags: %s", (launchArgs) => {
    const options = makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "thinking-thread",
      resume: false,
      cwd: "/workspace",
      settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs },
    });
    assert.deepEqual(options.thinking, { type: "adaptive", display: "summarized" });
    assert.equal(options.extraArgs?.["thinking-display"], "summarized");
  });

  it.each([
    ["--permission-mode acceptEdits", "acceptEdits"],
    ["--dangerously-skip-permissions", "bypassPermissions"],
    ["--dangerously-skip-permissions --permission-mode plan", "plan"],
  ])("folds %s into the SDK permission mode", (launchArgs, expected) => {
    const options = makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-permission-override",
      resume: false,
      cwd: "/workspace",
      permissionMode: "default",
      settings: { ...AUTO_COMPACT_CLAUDE_SETTINGS, launchArgs },
    });
    assert.equal(options.permissionMode, expected);
    assert.isUndefined(options.extraArgs?.["permission-mode"]);
    assert.isUndefined(options.extraArgs?.["dangerously-skip-permissions"]);
  });

  it("passes the thread's other folders and every --add-dir and --plugin-dir launch directory to Claude", () => {
    const options = makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-add-dir",
      resume: false,
      cwd: "/workspace",
      workspace: {
        folders: [{ name: "api", path: "/repos/api", isGitRepository: true }],
        extraRoots: ["/repos/api"],
      },
      attachmentsDir: "/attachments",
      settings: {
        ...AUTO_COMPACT_CLAUDE_SETTINGS,
        launchArgs:
          '--add-dir ../apps ../lib --verbose --add-dir=/shared --plugin-dir ./a --plugin-dir=./b.zip --append-system-prompt "--plugin-dir=./prompt"',
      },
    });
    assert.deepEqual(options.additionalDirectories, [
      "/workspace",
      "/repos/api",
      "/attachments",
      "../apps",
      "../lib",
      "/shared",
    ]);
    assert.isUndefined(options.extraArgs?.["add-dir"]);
    assert.include(
      (options.systemPrompt as { readonly append?: string }).append,
      "<workspace_folders>\nThis project spans several folders.",
    );
    assert.include(
      (options.systemPrompt as { readonly append?: string }).append,
      "- api (Git repository): /repos/api\n</workspace_folders>",
    );
    assert.deepEqual(options.plugins, [
      { type: "local", path: "./a" },
      { type: "local", path: "./b.zip" },
    ]);
    assert.isUndefined(options.extraArgs?.["plugin-dir"]);
    const bare = makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-bare-plugin-dir",
      resume: false,
      cwd: "/workspace",
      settings: { ...AUTO_COMPACT_CLAUDE_SETTINGS, launchArgs: "--plugin-dir --verbose" },
    });
    assert.isUndefined(bare.plugins);
    assert.isNull(bare.extraArgs?.["plugin-dir"]);
  });

  it("gives delegated children Claude's subagent prompt cache TTL", () => {
    const lineage = (relationshipToParent: "fork" | "subagent" | null) => ({
      lineage: {
        parentThreadId: null,
        relationshipToParent,
        rootThreadId: ThreadId.make("thread-root"),
      },
    });
    const env = { PATH: "/bin", CLAUDE_CODE_ARTIFACT: "1" };
    const ttl = (environment: NodeJS.ProcessEnv, ...args: Parameters<typeof lineage>) =>
      claudeQueryEnvironment(environment, lineage(...args), "5m").CLAUDE_CODE_PROMPT_CACHE_TTL;
    assert.equal(ttl(env, "subagent"), "5m");
    assert.isUndefined(ttl(env, null));
    assert.isUndefined(ttl(env, "fork"));
    assert.equal(ttl({ ...env, CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }, "subagent"), "1h");
    assert.strictEqual(claudeQueryEnvironment(env, lineage("subagent"), undefined), env);
  });

  it("starts only delegated Claude threads without Artifact tools, unless the environment sets them", () => {
    const thread = (
      relationshipToParent: "fork" | "subagent" | null,
      delegatedFrom?: OrchestrationV2DelegatedFrom,
    ) => ({
      lineage: {
        parentThreadId: null,
        relationshipToParent,
        rootThreadId: ThreadId.make("thread-root"),
      },
      ...(delegatedFrom === undefined ? {} : { delegatedFrom }),
    });
    const env = { PATH: "/bin" };
    for (const main of [thread(null), thread("fork")]) {
      assert.strictEqual(claudeQueryEnvironment(env, main, undefined), env);
    }
    const linkedParent = {
      environmentId: EnvironmentId.make("environment-linked"),
      threadId: ThreadId.make("thread-parent"),
      title: "Parent",
    };
    for (const child of [thread("subagent"), thread(null, linkedParent)]) {
      assert.deepEqual(claudeQueryEnvironment(env, child, undefined), {
        ...env,
        CLAUDE_CODE_ARTIFACT: "0",
      });
    }
    const kept = { ...env, CLAUDE_CODE_ARTIFACT: "1" };
    assert.strictEqual(claudeQueryEnvironment(kept, thread("subagent"), undefined), kept);
  });

  it("makes a resumed Claude session wait for its MCP servers before the first request", () => {
    const appThread = {
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("t"),
      },
    };
    const nonblocking = (environment: NodeJS.ProcessEnv, resume: boolean) =>
      claudeQueryEnvironment(environment, appThread, undefined, resume).MCP_CONNECTION_NONBLOCKING;
    assert.equal(nonblocking({}, true), "0");
    assert.isUndefined(nonblocking({}, false));
    assert.equal(nonblocking({ MCP_CONNECTION_NONBLOCKING: "1" }, true), "1");
  });

  it("pins Claude's auto tool search on through flag settings", () => {
    const override = claudeToolSearchOverride;
    for (const value of ["auto", "auto:10", "auto:99.5", "auto:x", "auto:Infinity"]) {
      assert.equal(override(value), "true", value);
    }
    for (const value of [
      undefined,
      "true",
      "false",
      "auto:0",
      "auto:-5",
      "auto:100",
      "auto:1e2",
      "auto:1_000",
      "auto:1,000",
      "AUTO",
    ]) {
      assert.isUndefined(override(value), String(value));
    }

    assert.equal(override(undefined, undefined, 1_000_000), "true");
    assert.isUndefined(override(undefined, undefined, 999_999));
    assert.isUndefined(override(undefined, "https://proxy.example", 1_000_000));
    assert.equal(override("auto", "https://proxy.example", 1_000_000), "true");
    assert.isUndefined(override("false", undefined, 1_000_000));

    const options = makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-tool-search",
      resume: false,
      cwd: "/workspace",
      sdkSettings: { env: { OTHER: "kept" } },
      toolSearchOverride: "true",
    });
    assert.deepEqual((options.settings as { env?: Record<string, string> }).env, {
      OTHER: "kept",
      ENABLE_TOOL_SEARCH: "true",
    });
  });

  it("sends the auto-compact window as the env var Claude Code prefers", () => {
    const options = makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-auto-compact",
      resume: false,
      cwd: "/workspace",
      settings: { ...DEFAULT_CLAUDE_SETTINGS, autoCompactWindow: "400000" },
    });
    assert.equal(
      (options.settings as { env?: Record<string, string> }).env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
      "400000",
    );
  });

  it("sends a custom model named like a Claude Code alias to the API unchanged", () => {
    const options = makeClaudeQueryOptions({
      modelSelection: { instanceId: CLAUDE_TEST_MODEL_SELECTION.instanceId, model: "opus" },
      modelCatalog: scopeClaudeModelCatalog(
        BUNDLED_CLAUDE_MODEL_CATALOG,
        CUSTOM_MODEL_CLAUDE_SETTINGS.customModels,
      ),
      nativeThreadId: "native-custom-alias",
      resume: false,
      cwd: "/workspace",
      settings: CUSTOM_MODEL_CLAUDE_SETTINGS,
    });
    // Claude Code expands a bare alias to its own model unless ANTHROPIC_DEFAULT_<ALIAS>_MODEL overrides it.
    const settingsEnv =
      typeof options.settings === "object" && options.settings !== null
        ? (options.settings as { env?: Record<string, string> }).env
        : undefined;
    const aliasOverride =
      settingsEnv?.ANTHROPIC_DEFAULT_OPUS_MODEL ?? options.env?.ANTHROPIC_DEFAULT_OPUS_MODEL;
    const requestedModel =
      options.model === "opus" ? (aliasOverride ?? "claude-opus-5-5") : options.model;
    assert.equal(requestedModel, "opus");
  });

  it("projects AskUserQuestion input with question text as the answer key", () => {
    const preview = "\n  **Proposed change**\n\n```ts\n\tconst enabled = true;\n```\n  ";
    assert.deepEqual(
      claudeUserInputQuestions({
        questions: [
          {
            header: "Approach",
            question: "Which approach?",
            options: [
              { label: "Simple", description: "Use fewer moving parts", preview },
              { label: "Safe", description: "Keep the current setup" },
            ],
            multiSelect: true,
          },
          {
            header: "Details",
            question: "What happened?",
            options: [
              { label: "Crash", description: "The app closed" },
              { label: "Hang", description: "The app stopped responding" },
            ],
          },
          {
            header: "Fixed",
            question: "Pick an option.",
            allowCustomAnswer: false,
            options: [{ label: "Continue", description: "Continue" }],
          },
        ],
      }),
      [
        {
          id: "Which approach?",
          header: "Approach",
          question: "Which approach?",
          options: [
            { label: "Simple", description: "Use fewer moving parts", preview },
            { label: "Safe", description: "Keep the current setup" },
          ],
          multiSelect: true,
          attachmentsAllowed: false,
        },
        {
          id: "What happened?",
          header: "Details",
          question: "What happened?",
          options: [
            { label: "Crash", description: "The app closed" },
            { label: "Hang", description: "The app stopped responding" },
          ],
          multiSelect: false,
          attachmentsAllowed: true,
          attachmentsAllowedInMessage: true,
        },
        {
          id: "Pick an option.",
          header: "Fixed",
          question: "Pick an option.",
          options: [{ label: "Continue", description: "Continue" }],
          multiSelect: false,
          allowCustomAnswer: false,
          attachmentsAllowed: false,
        },
      ],
    );
    const sdkAnswers: NonNullable<AskUserQuestionInput["answers"]> = claudeSdkUserInputAnswers({
      "Which approach?": ["Simple", "Safe"],
      "Deploy now?": "Yes",
    });
    assert.deepEqual(sdkAnswers, {
      "Which approach?": "Simple, Safe",
      "Deploy now?": "Yes",
    });
  });

  it("maps canonical read-only never policy to Claude dontAsk with read-only tools", () => {
    const queryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "readOnly",
          access: { type: "fullAccess" },
          networkAccess: false,
        },
      }),
    );

    assert.deepEqual(queryPolicy, {
      permissionMode: "dontAsk",
      tools: CLAUDE_READ_ONLY_ALLOWED_TOOLS,
      allowedTools: CLAUDE_READ_ONLY_ALLOWED_TOOLS,
      installPermissionCallback: false,
    });
  });

  it("does not auto-allow reads for canonical restricted read-only never policy", () => {
    const queryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "readOnly",
          access: {
            type: "restricted",
            includePlatformDefaults: false,
            readableRoots: [],
          },
          networkAccess: false,
        },
      }),
    );

    assert.deepEqual(queryPolicy, {
      permissionMode: "dontAsk",
      tools: CLAUDE_READ_ONLY_ALLOWED_TOOLS,
      installPermissionCallback: false,
    });
  });

  it("maps default full-access policy to Claude bypass permissions", () => {
    const queryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
      }),
    );

    assert.deepEqual(queryPolicy, {
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      installPermissionCallback: false,
    });
  });

  it("keeps approval checks when Full access must fall back to an allowed Claude mode", () => {
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/workspace",
      approvalPolicy: "never",
    });

    assert.deepEqual(
      claudeRuntimeQueryPolicyForRuntimePolicy(runtimePolicy, {
        bypassDisabled: true,
        autoDisabled: false,
      }),
      { permissionMode: "auto", installPermissionCallback: true },
    );
    assert.deepEqual(
      claudeRuntimeQueryPolicyForRuntimePolicy(runtimePolicy, {
        bypassDisabled: true,
        autoDisabled: true,
      }),
      { permissionMode: "default", installPermissionCallback: true },
    );
  });

  it("asks about tools Claude sends back in Auto", () => {
    assert.deepEqual(
      claudeRuntimeQueryPolicyForRuntimePolicy(
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "auto",
          interactionMode: "default",
          cwd: "/workspace",
        }),
      ),
      { permissionMode: "auto", installPermissionCallback: true },
    );
  });

  it("keeps approval-required mode interactive with danger-full-access sandboxing", () => {
    const queryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: "/workspace",
        sandboxPolicy: {
          type: "dangerFullAccess",
        },
      }),
    );

    assert.deepEqual(queryPolicy, {
      permissionMode: "default",
      installPermissionCallback: true,
    });
  });
});

describe("ClaudeAdapterV2 background wake turns", () => {
  describe("Claude settings restrictions", () => {
    it.effect("resolves cached managed policy from the configured home through the real SDK", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-remote-" });
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-remote-cwd-" });
        const remoteFile = path.join(home, "remote-settings.json");
        const sdk = yield* Effect.promise(() =>
          vi.importActual<typeof ClaudeSdk>("@anthropic-ai/claude-agent-sdk"),
        );
        vi.mocked(ClaudeSdk.resolveSettings).mockImplementation(sdk.resolveSettings);
        const openWith = (launchArgs: string) =>
          Effect.scoped(
            Effect.gen(function* () {
              const harness = yield* makeWakeHarnessWithOptions({
                settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: home, launchArgs },
              });
              yield* harness.runtime.startTurn(
                makeClaudeTestTurnInput({
                  threadId: harness.threadId,
                  providerThread: harness.providerThread,
                  now: yield* DateTime.now,
                  attemptId: RunAttemptId.make("attempt-cached-managed-policy"),
                  text: "Run git status.",
                  attachments: [],
                  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd,
                  }),
                }),
              );
              return harness.getOpenedOptions()!;
            }),
          );
        const open = openWith("");
        yield* fileSystem.writeFileString(
          remoteFile,
          JSON.stringify({
            permissions: { disableBypassPermissionsMode: "disable" },
            disableAutoMode: "disable",
            managedSourcesBehavior: "merge",
          }),
        );
        const restricted = yield* open;
        assert.equal(restricted.permissionMode, "default");
        assert.isUndefined(restricted.allowDangerouslySkipPermissions);
        yield* fileSystem.writeFileString(
          remoteFile,
          JSON.stringify({
            permissions: { disableBypassPermissionsMode: false, disableAutoMode: false },
            disableAutoMode: false,
            managedSourcesBehavior: "merge",
          }),
        );
        const unrestricted = yield* open;
        assert.equal(unrestricted.permissionMode, "bypassPermissions");
        assert.equal(unrestricted.allowDangerouslySkipPermissions, true);
        yield* fileSystem.writeFileString(
          remoteFile,
          JSON.stringify({
            permissions: { disableBypassPermissionsMode: "disable", disableAutoMode: "disable" },
            disableAutoMode: false,
          }),
        );
        const mixed = yield* open;
        assert.equal(mixed.permissionMode, "default");
        assert.isUndefined(mixed.allowDangerouslySkipPermissions);
        yield* fileSystem.writeFileString(
          remoteFile,
          JSON.stringify({ permissions: { disableBypassPermissionsMode: true } }),
        );
        assert.equal((yield* open).permissionMode, "auto");
        yield* fileSystem.remove(remoteFile);
        assert.equal((yield* open).permissionMode, "bypassPermissions");
        const launchRestricted = yield* openWith(
          `--settings '{"permissions":{"disableBypassPermissionsMode":"disable"}}'`,
        );
        assert.equal(launchRestricted.permissionMode, "auto");
        assert.isUndefined(launchRestricted.allowDangerouslySkipPermissions);
        yield* fileSystem.writeFileString(remoteFile, "{ invalid json");
        assert.equal((yield* open).permissionMode, "auto");
        yield* fileSystem.remove(remoteFile);
        yield* fileSystem.makeDirectory(remoteFile);
        assert.equal((yield* open).permissionMode, "auto");
      }).pipe(provideAdapterTestServices),
    );

    it.effect("drops false bypass switches from --settings before they reach the SDK", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-launch-" });
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-launch-cwd-" });
        const sdk = yield* Effect.promise(() =>
          vi.importActual<typeof ClaudeSdk>("@anthropic-ai/claude-agent-sdk"),
        );
        vi.mocked(ClaudeSdk.resolveSettings).mockImplementation(sdk.resolveSettings);
        const openWith = (settings: Record<string, unknown>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const harness = yield* makeWakeHarnessWithOptions({
                settings: {
                  ...DEFAULT_CLAUDE_SETTINGS,
                  homePath: home,
                  launchArgs: `--settings '${JSON.stringify(settings)}'`,
                },
              });
              yield* harness.runtime.startTurn(
                makeClaudeTestTurnInput({
                  threadId: harness.threadId,
                  providerThread: harness.providerThread,
                  now: yield* DateTime.now,
                  attemptId: RunAttemptId.make("attempt-launch-arg-settings"),
                  text: "Run git status.",
                  attachments: [],
                  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd,
                  }),
                }),
              );
              const options = harness.getOpenedOptions()!;
              return {
                permissionMode: options.permissionMode,
                settings: options.settings as {
                  disableAutoMode?: unknown;
                  permissions?: Record<string, unknown>;
                  env?: Record<string, unknown>;
                },
              };
            }),
          );
        const unrestricted = yield* openWith({
          disableAutoMode: false,
          permissions: { disableBypassPermissionsMode: false, disableAutoMode: false, allow: [] },
          env: { KEPT: "1" },
        });
        assert.equal(unrestricted.permissionMode, "bypassPermissions");
        assert.notProperty(unrestricted.settings, "disableAutoMode");
        assert.deepEqual(unrestricted.settings.permissions, { allow: [] });
        assert.equal(unrestricted.settings.env?.KEPT, "1");
        const restricted = yield* openWith({
          disableAutoMode: false,
          permissions: { disableBypassPermissionsMode: "disable", disableAutoMode: "disable" },
        });
        assert.equal(restricted.permissionMode, "default");
        assert.notProperty(restricted.settings, "disableAutoMode");
        assert.deepEqual(restricted.settings.permissions, {
          disableBypassPermissionsMode: "disable",
          disableAutoMode: "disable",
        });
      }).pipe(provideAdapterTestServices),
    );

    it.effect("names the settings that turn auto mode off, through the real SDK", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sdk = yield* Effect.promise(() =>
          vi.importActual<typeof ClaudeSdk>("@anthropic-ai/claude-agent-sdk"),
        );
        vi.mocked(ClaudeSdk.resolveSettings).mockImplementation(sdk.resolveSettings);
        const disabledBy = Effect.fnUntraced(function* (
          file: "project" | "local" | "home" | "remote" | null,
        ) {
          const home = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-auto-home-",
          });
          const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-auto-cwd-" });
          yield* fileSystem.makeDirectory(path.join(cwd, ".claude"));
          if (file !== null) {
            yield* fileSystem.writeFileString(
              {
                project: path.join(cwd, ".claude", "settings.json"),
                local: path.join(cwd, ".claude", "settings.local.json"),
                home: path.join(home, "settings.json"),
                remote: path.join(home, "remote-settings.json"),
              }[file],
              JSON.stringify(
                file === "local"
                  ? { permissions: { disableAutoMode: "disable" } }
                  : { disableAutoMode: "disable" },
              ),
            );
          }
          const availability = yield* resolveClaudeModeAvailability({
            settings: DEFAULT_CLAUDE_SETTINGS,
            homePath: home,
            customHome: true,
            cwd,
            fileSystem,
            path,
          });
          return [availability.autoDisabled, availability.autoDisabledBy];
        });
        assert.deepEqual(yield* disabledBy(null), [false, undefined]);
        assert.deepEqual(yield* disabledBy("project"), [true, "project-settings"]);
        assert.deepEqual(yield* disabledBy("local"), [true, "project-settings"]);
        assert.deepEqual(yield* disabledBy("home"), [true, "user-settings"]);
        assert.deepEqual(yield* disabledBy("remote"), [true, "managed-settings"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("asks before restricted Full access tools and follows policy across turns", () =>
      Effect.gen(function* () {
        const resolveSettings = vi
          .mocked(ClaudeSdk.resolveSettings)
          .mockImplementation(async (options) => ({
            effective:
              options?.cwd === "/unrestricted"
                ? {}
                : {
                    permissions: {
                      disableBypassPermissionsMode: "disable",
                      ...(options?.cwd === "/restricted-worktree"
                        ? { disableAutoMode: "disable" as const }
                        : {}),
                    },
                  },
            provenance: {},
            sources: [],
          }));
        const harness = yield* makeWakeHarnessWithOptions({
          close: Queue.shutdown,
          freshQueueOnReopen: true,
          setPermissionMode: (mode) =>
            mode === "bypassPermissions"
              ? Effect.fail(
                  new ClaudeAgentSdkQueryRunnerError({
                    method: "setPermissionMode",
                    cause: new Error(
                      "Cannot set permission mode to bypassPermissions because it is disabled by settings or configuration",
                    ),
                  }),
                )
              : Effect.void,
        });
        const now = yield* DateTime.now;
        let ordinal = 0;
        const start = (cwd: string, runtimeMode: "full-access" | "auto" = "full-access") =>
          harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make(`attempt-policy-${++ordinal}`),
              providerTurnOrdinal: ordinal,
              text: "Run git status.",
              attachments: [],
              runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode,
                interactionMode: "default",
                cwd,
              }),
            }),
          );
        const finish = Effect.gen(function* () {
          yield* harness.offerAndWait(
            makeResultFrame({ uuid: `policy-result-${ordinal}`, result: "Done." }),
          );
          yield* Queue.take(harness.terminalReceipts);
        });
        const notices = () =>
          harness.events.filter(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
          );

        yield* start("/restricted-worktree", "auto");
        assert.equal(harness.getOpenedOptions()?.permissionMode, "auto");
        yield* finish;
        assert.equal(notices().length, 0);
        assert.equal(resolveSettings.mock.calls.length, 0);

        yield* start("/restricted");
        const openedOptions = harness.getOpenedOptions()!;
        const decision = yield* Effect.promise(() =>
          openedOptions.canUseTool!(
            "Bash",
            { command: "git status" },
            {
              signal: new AbortController().signal,
              toolUseID: "policy-command",
              requestId: "request-policy-command",
            },
          ),
        ).pipe(Effect.forkScoped);
        const first = yield* Effect.raceFirst(
          Queue.take(harness.runtimeRequestReceipts).pipe(
            Effect.map((event) => ({ type: "request", event }) as const),
          ),
          Fiber.join(decision).pipe(
            Effect.map((result) => ({ type: "decision", result }) as const),
          ),
        );
        assert.equal(
          first.type,
          "request",
          "Full access must not auto-allow a policy-restricted command",
        );
        if (first.type !== "request") return;
        assert.equal(first.event.runtimeRequest.kind, "command");
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: first.event.runtimeRequest.id,
          decision: "decline",
        });
        assert.equal((yield* Fiber.join(decision))?.behavior, "deny");
        assert.equal(openedOptions.permissionMode, "auto");
        assert.isUndefined(openedOptions.allowDangerouslySkipPermissions);

        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: null,
            permissionMode: "plan",
            uuid: "policy-enter-plan",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* finish;
        assert.equal(notices().length, 1);
        yield* start("/restricted");
        assert.strictEqual(harness.getOpenedOptions(), openedOptions);
        assert.deepEqual(harness.permissionModeChanges, ["auto"]);
        assert.equal(resolveSettings.mock.calls.length, 1);
        yield* finish;

        yield* start("/restricted-worktree");
        assert.equal(harness.getOpenedOptions()?.permissionMode, "default");
        assert.isUndefined(harness.getOpenedOptions()?.allowDangerouslySkipPermissions);
        assert.equal(resolveSettings.mock.calls.length, 2);
        yield* finish;

        yield* start("/unrestricted");
        assert.equal(harness.getOpenedOptions()?.permissionMode, "bypassPermissions");
        assert.equal(harness.getOpenedOptions()?.allowDangerouslySkipPermissions, true);
        // Forwarded asks (including ask rules and settings fallback) still need a decision
        // before queued init/status frames arrive.
        for (const { phase, frame } of [
          {
            phase: "init",
            frame: claudeSdkFrame({
              type: "system",
              subtype: "init",
              permissionMode: "bypassPermissions",
              uuid: "policy-cli-init",
              session_id: WAKE_NATIVE_SESSION,
            }),
          },
          {
            phase: "status",
            frame: claudeSdkFrame({
              type: "system",
              subtype: "status",
              status: null,
              permissionMode: "default",
              uuid: "policy-cli-downgrade",
              session_id: WAKE_NATIVE_SESSION,
            }),
          },
        ]) {
          const forwardedDecision = yield* Effect.promise(() =>
            harness.getOpenedOptions()!.canUseTool!(
              "Bash",
              { command: "git status" },
              {
                signal: new AbortController().signal,
                toolUseID: `forwarded-before-${phase}`,
                requestId: `request-forwarded-before-${phase}`,
              },
            ),
          ).pipe(Effect.forkScoped);
          const forwardedFirst = yield* Effect.raceFirst(
            Queue.take(harness.runtimeRequestReceipts).pipe(
              Effect.map((event) => ({ type: "request", event }) as const),
            ),
            Fiber.join(forwardedDecision).pipe(
              Effect.map((result) => ({ type: "decision", result }) as const),
            ),
          );
          assert.equal(
            forwardedFirst.type,
            "request",
            `CLI-forwarded Bash must ask before the queued ${phase} frame reaches the adapter`,
          );
          if (forwardedFirst.type !== "request") return;
          assert.equal(forwardedFirst.event.runtimeRequest.kind, "command");
          yield* harness.runtime.respondToRuntimeRequest({
            requestId: forwardedFirst.event.runtimeRequest.id,
            decision: "decline",
          });
          assert.equal((yield* Fiber.join(forwardedDecision))?.behavior, "deny");
          yield* harness.offerAndWait(frame);
        }
        const fallbackDecision = yield* Effect.promise(() =>
          harness.getOpenedOptions()!.canUseTool!(
            "Bash",
            { command: "echo checked" },
            {
              signal: new AbortController().signal,
              toolUseID: "safety-check-after-downgrade",
              requestId: "request-safety-check-after-downgrade",
              decisionReason:
                "Dangerous rm operation not ruled out — the shell may read this command differently than it was parsed",
            },
          ),
        ).pipe(Effect.forkScoped);
        const fallbackFirst = yield* Effect.raceFirst(
          Queue.take(harness.runtimeRequestReceipts).pipe(
            Effect.map((event) => ({ type: "request", event }) as const),
          ),
          Fiber.join(fallbackDecision).pipe(Effect.map(() => ({ type: "decision" }) as const)),
        );
        assert.equal(fallbackFirst.type, "request");
        if (fallbackFirst.type !== "request") return;
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: fallbackFirst.event.runtimeRequest.id,
          decision: "decline",
        });
        assert.equal((yield* Fiber.join(fallbackDecision))?.behavior, "deny");
        yield* finish;
        const unrestrictedOptions = harness.getOpenedOptions();
        yield* start("/unrestricted");
        assert.strictEqual(harness.getOpenedOptions(), unrestrictedOptions);
        assert.deepEqual(
          harness.permissionModeChanges,
          ["auto"],
          "A CLI policy downgrade must not be restored to bypass on the next turn",
        );
        assert.equal(resolveSettings.mock.calls.length, 3);
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: null,
            permissionMode: "plan",
            uuid: "policy-restricted-enter-plan",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* finish;
        assert.equal(notices().length, 1);

        for (const phase of ["restore", "reuse"]) {
          const started = yield* start("/unrestricted").pipe(Effect.exit);
          assert.isTrue(
            Exit.isSuccess(started),
            `A rejected bypass restore must not fail the ${phase} turn`,
          );
          assert.strictEqual(harness.getOpenedOptions(), unrestrictedOptions);
          assert.deepEqual(harness.permissionModeChanges, ["auto", "bypassPermissions", "default"]);
          assert.equal(harness.offeredMessages.length, ordinal);
          const restoredDecision = yield* Effect.promise(() =>
            harness.getOpenedOptions()!.canUseTool!(
              "Bash",
              { command: "git status" },
              {
                signal: new AbortController().signal,
                toolUseID: `forwarded-after-plan-${phase}`,
                requestId: `request-after-plan-${phase}`,
              },
            ),
          ).pipe(Effect.forkScoped);
          const restoredFirst = yield* Effect.raceFirst(
            Queue.take(harness.runtimeRequestReceipts).pipe(
              Effect.map((event) => ({ type: "request", event }) as const),
            ),
            Fiber.join(restoredDecision).pipe(
              Effect.map((result) => ({ type: "decision", result }) as const),
            ),
          );
          assert.equal(restoredFirst.type, "request");
          if (restoredFirst.type !== "request") return;
          assert.equal(restoredFirst.event.runtimeRequest.kind, "command");
          yield* harness.runtime.respondToRuntimeRequest({
            requestId: restoredFirst.event.runtimeRequest.id,
            decision: "decline",
          });
          assert.equal((yield* Fiber.join(restoredDecision))?.behavior, "deny");
          yield* finish;
          assert.equal(harness.terminalEvents().at(-1)?.status, "completed");
        }
        assert.equal(notices().length, 1);
      }).pipe(provideAdapterTestServices),
    );

    // regression: #21806 bypass policy reads the custom home and project, never ambient ~/.claude
    it.effect(
      "combines a normalized custom home with project policy without reading the ambient user tier",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-policy-home-",
          });
          yield* fileSystem.makeDirectory(path.join(home, "profile"));
          yield* fileSystem.writeFileString(
            path.join(home, "profile", "settings.json"),
            `{
          // Claude accepts comments and trailing commas.
          "permissions": { "disableBypassPermissionsMode": "disable", },
        }`,
          );
          const resolveSettings = vi.mocked(ClaudeSdk.resolveSettings).mockResolvedValue({
            effective: { disableAutoMode: "disable" },
            provenance: {},
            sources: [{ source: "project", settings: { disableAutoMode: "disable" } }],
          });
          const harness = yield* makeWakeHarnessWithOptions({
            settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: " ~/profile " },
          }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-custom-home"),
              text: "Run git status.",
              attachments: [],
            }),
          );
          assert.equal(harness.getOpenedOptions()?.permissionMode, "default");
          assert.isUndefined(harness.getOpenedOptions()?.allowDangerouslySkipPermissions);
          assert.deepEqual(resolveSettings.mock.calls[0]?.[0]?.settingSources, [
            "project",
            "local",
          ]);
        }).pipe(provideAdapterTestServices),
    );

    // regression: #21806 only a missing custom settings file is benign; bad policy fails
    it.effect(
      "distinguishes missing custom settings from unreadable, malformed, or unresolved policy",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-policy-failure-",
          });
          const settingsFile = path.join(home, "settings.json");
          const open = Effect.scoped(
            Effect.gen(function* () {
              const harness = yield* makeWakeHarnessWithOptions({
                settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: home },
              });
              yield* harness.runtime.startTurn(
                makeClaudeTestTurnInput({
                  threadId: harness.threadId,
                  providerThread: harness.providerThread,
                  now: yield* DateTime.now,
                  attemptId: RunAttemptId.make("attempt-settings-failure"),
                  text: "Run git status.",
                  attachments: [],
                }),
              );
              return harness.getOpenedOptions()!;
            }),
          );
          assert.equal((yield* open).permissionMode, "bypassPermissions");
          yield* fileSystem.makeDirectory(settingsFile);
          const unreadable = yield* open;
          assert.equal(unreadable.permissionMode, "auto");
          assert.isUndefined(unreadable.allowDangerouslySkipPermissions);
          yield* fileSystem.remove(settingsFile, { recursive: true });
          yield* fileSystem.writeFileString(settingsFile, "{ invalid json");
          assert.equal((yield* open).permissionMode, "auto");
          yield* fileSystem.remove(settingsFile);
          const resolveSettings = vi
            .mocked(ClaudeSdk.resolveSettings)
            .mockClear()
            .mockRejectedValueOnce(new Error("Cannot resolve managed settings"))
            .mockResolvedValue({ effective: {}, provenance: {}, sources: [] });
          const harness = yield* makeWakeHarnessWithOptions({
            settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: home },
            close: Queue.shutdown,
            freshQueueOnReopen: true,
          });
          for (const ordinal of [1, 2]) {
            yield* harness.runtime.startTurn(
              makeClaudeTestTurnInput({
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make(`attempt-settings-recovery-${ordinal}`),
                providerTurnOrdinal: ordinal,
                text: "Run git status.",
                attachments: [],
              }),
            );
            const options = harness.getOpenedOptions()!;
            assert.equal(
              options.permissionMode,
              ordinal === 1 ? "auto" : "bypassPermissions",
              "A transient resolver failure must only downgrade the failing turn",
            );
            if (ordinal === 1) assert.isUndefined(options.allowDangerouslySkipPermissions);
            else assert.equal(options.allowDangerouslySkipPermissions, true);
            assert.equal(resolveSettings.mock.calls.length, ordinal);
            yield* harness.offerAndWait(
              makeResultFrame({ uuid: `settings-recovery-result-${ordinal}`, result: "Done." }),
            );
            assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
          }
          assert.equal(harness.offeredMessages.length, 2);
          assert.equal(
            resolveSettings.mock.calls[0]?.[0]?.cwd,
            resolveSettings.mock.calls[1]?.[0]?.cwd,
          );
        }).pipe(provideAdapterTestServices),
    );

    it.effect(
      "resolves explicit tool search settings and defaults to on for native 1M models",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-tool-search-",
          });
          const catalogEntry = BUNDLED_CLAUDE_MODEL_CATALOG.models[0]!;
          const modelCatalog = Effect.succeed({
            models: [
              ...BUNDLED_CLAUDE_MODEL_CATALOG.models,
              {
                ...catalogEntry,
                model: { ...catalogEntry.model, slug: "test-long-context" },
                runtime: { fixedContextWindowTokens: 1_000_000 },
              },
            ],
          });
          const openedToolSearch = (
            settingsJson: string,
            cwd = CLAUDE_TEST_RUNTIME_POLICY.cwd,
            environment?: NodeJS.ProcessEnv,
            launchArgs = "",
            model?: string,
          ) =>
            Effect.scoped(
              Effect.gen(function* () {
                yield* fileSystem.writeFileString(path.join(home, "settings.json"), settingsJson);
                const harness = yield* makeWakeHarnessWithOptions({
                  settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: home, launchArgs },
                  modelCatalog,
                  ...(environment === undefined ? {} : { environment }),
                });
                yield* harness.runtime.startTurn(
                  makeClaudeTestTurnInput({
                    threadId: harness.threadId,
                    providerThread: harness.providerThread,
                    now: yield* DateTime.now,
                    attemptId: RunAttemptId.make("attempt-tool-search"),
                    text: "Run git status.",
                    ...(model !== undefined
                      ? {
                          modelSelection: {
                            instanceId: CLAUDE_TEST_MODEL_SELECTION.instanceId,
                            model,
                          },
                        }
                      : {}),
                    attachments: [],
                    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                      ...CLAUDE_TEST_RUNTIME_POLICY,
                      cwd,
                    }),
                  }),
                );
                const settings = harness.getOpenedOptions()?.settings;
                return typeof settings === "object" ? settings.env?.ENABLE_TOOL_SEARCH : undefined;
              }),
            );
          assert.equal(yield* openedToolSearch('{"env":{"ENABLE_TOOL_SEARCH":"auto"}}'), "true");
          assert.isUndefined(yield* openedToolSearch('{"env":{"ENABLE_TOOL_SEARCH":"false"}}'));
          assert.isUndefined(yield* openedToolSearch("{}"));
          const cwd = CLAUDE_TEST_RUNTIME_POLICY.cwd;
          const gateway = '{"env":{"ANTHROPIC_BASE_URL":"https://gateway.example.test"}}';
          const explicit1m = "claude-opus-4-6[1m]";
          assert.equal(yield* openedToolSearch("{}", cwd, undefined, "", explicit1m), "true");
          assert.isUndefined(yield* openedToolSearch(gateway, cwd, undefined, "", explicit1m));
          assert.isUndefined(
            yield* openedToolSearch(
              '{"env":{"ENABLE_TOOL_SEARCH":"false"}}',
              cwd,
              undefined,
              "",
              explicit1m,
            ),
          );
          assert.equal(
            yield* openedToolSearch("{}", cwd, undefined, "", "test-long-context"),
            "true",
          );
          assert.equal(
            yield* openedToolSearch(
              gateway,
              cwd,
              undefined,
              `--settings '{"env":{"ANTHROPIC_BASE_URL":""}}'`,
              "test-long-context",
            ),
            "true",
          );
          // --settings beats local, project, and user settings.
          assert.equal(
            yield* openedToolSearch(
              '{"env":{"ENABLE_TOOL_SEARCH":"auto"}}',
              CLAUDE_TEST_RUNTIME_POLICY.cwd,
              undefined,
              `--settings '{"env":{"ENABLE_TOOL_SEARCH":"false"}}'`,
            ),
            "false",
          );

          // POSIX resolves local settings at the repository root; Windows uses cwd.
          // Local settings beat user settings wherever they are found.
          const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-repo-" });
          const worktree = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-wt-" });
          const worktreeGitDir = path.join(repo, ".git", "worktrees", "wt");
          yield* fileSystem.makeDirectory(worktreeGitDir, { recursive: true });
          yield* fileSystem.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");
          yield* fileSystem.writeFileString(
            path.join(worktree, ".git"),
            `gitdir: ${worktreeGitDir}\n`,
          );
          yield* fileSystem.makeDirectory(path.join(repo, ".claude"));
          yield* fileSystem.makeDirectory(path.join(repo, "packages", "app"), { recursive: true });
          const rootLocal = (value: string) =>
            fileSystem.writeFileString(
              path.join(repo, ".claude", "settings.local.json"),
              `{"env":{"ENABLE_TOOL_SEARCH":"${value}"}}`,
            );
          const userAuto = '{"env":{"ENABLE_TOOL_SEARCH":"auto"}}';
          const platform = yield* HostProcess.Platform;
          yield* rootLocal("auto");
          assert.equal(yield* openedToolSearch("{}", repo), "true");
          assert.equal(
            yield* openedToolSearch("{}", worktree),
            platform === "win32" ? undefined : "true",
          );
          yield* rootLocal("false");
          assert.isUndefined(yield* openedToolSearch(userAuto, repo));
          assert.equal(
            yield* openedToolSearch(userAuto, worktree),
            platform === "win32" ? "true" : undefined,
          );
          assert.equal(
            yield* openedToolSearch(userAuto, path.join(repo, "packages", "app")),
            platform === "win32" ? "true" : undefined,
          );

          // Project settings beat user settings, and the process env applies only when no file sets it.
          const project = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-project-",
          });
          yield* fileSystem.makeDirectory(path.join(project, ".claude"));
          yield* fileSystem.writeFileString(
            path.join(project, ".claude", "settings.json"),
            '{"env":{"ENABLE_TOOL_SEARCH":"auto"}}',
          );
          assert.equal(
            yield* openedToolSearch('{"env":{"ENABLE_TOOL_SEARCH":"false"}}', project),
            "true",
          );
          assert.equal(
            yield* openedToolSearch("{}", CLAUDE_TEST_RUNTIME_POLICY.cwd, {
              ENABLE_TOOL_SEARCH: "auto",
            }),
            "true",
          );
        }).pipe(provideAdapterTestServices),
    );
  });

  it.effect("reopens Claude when the incoming context window or forge availability changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-reuse-" });
      const harness = yield* makeWakeHarnessWithOptions({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: cwd },
        freshQueueOnReopen: true,
      });
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      for (const [index, [contextWindow, forge]] of (
        [
          ["200k", true],
          ["1m", true],
          ["200k", true],
          ["200k", false],
          ["200k", true],
        ] as const
      ).entries()) {
        yield* sessions.set({
          threadId: harness.threadId,
          environmentId: EnvironmentId.make("environment-claude-query-reuse"),
          providerSessionId: "claude-query-reuse",
          providerInstanceId: CLAUDE_TEST_MODEL_SELECTION.instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer claude-query-reuse-fixture",
          browserToolsAvailable: false,
          forge,
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-reuse-${index}`),
            providerTurnOrdinal: index + 1,
            text: "Continue.",
            attachments: [],
            modelSelection: {
              instanceId: CLAUDE_TEST_MODEL_SELECTION.instanceId,
              model: "claude-opus-4-6",
              options: [{ id: "contextWindow", value: contextWindow }],
            },
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              ...CLAUDE_TEST_RUNTIME_POLICY,
              cwd,
            }),
          }),
        );
        assert.lengthOf(harness.processQueues, index + 1);
        const options = harness.getOpenedOptions();
        const settings = options?.settings;
        assert.equal(
          typeof settings === "object" ? settings.env?.ENABLE_TOOL_SEARCH : undefined,
          contextWindow === "1m" ? "true" : undefined,
        );
        const prompt = options?.systemPrompt;
        assert.equal(
          typeof prompt === "object" &&
            "append" in prompt &&
            prompt.append?.includes("<pull_request_linking>"),
          forge,
        );
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: `reuse-result-${index}`, result: "Done." }),
        );
        assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      }
      assert.deepEqual(harness.liveSelectionChanges, []);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("reopens Claude with matching instructions when its Chief of Staff role changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-chief-" });
      const harness = yield* makeWakeHarnessWithOptions({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: cwd },
        freshQueueOnReopen: true,
      });
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        threadId: harness.threadId,
        environmentId: EnvironmentId.make("environment-claude-chief"),
        providerSessionId: "claude-chief",
        providerInstanceId: CLAUDE_TEST_MODEL_SELECTION.instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer claude-chief-fixture",
        browserToolsAvailable: false,
      });
      let ordinal = 0;
      const run = Effect.fnUntraced(function* (input: {
        readonly scope?: OrchestrationV2ChiefOfStaffScope;
        readonly readOnly?: true;
      }) {
        ordinal += 1;
        const turnInput = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-chief-${ordinal}`),
          providerTurnOrdinal: ordinal,
          text: "Continue.",
          attachments: [],
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            ...CLAUDE_TEST_RUNTIME_POLICY,
            cwd,
            ...(input.readOnly === true ? { workspaceAccess: "read_only" as const } : {}),
          }),
        });
        yield* harness.runtime.startTurn({
          ...turnInput,
          appThread: {
            ...turnInput.appThread,
            ...(input.scope === undefined ? {} : { chiefOfStaffScope: input.scope }),
          },
        });
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: `chief-result-${ordinal}`, result: "Done." }),
        );
        assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
        const prompt = harness.getOpenedOptions()?.systemPrompt;
        return {
          opened: harness.processQueues.length,
          append: (typeof prompt === "object" && "append" in prompt ? prompt.append : "") ?? "",
        };
      });
      const project = chiefOfStaffOrchestrationSection("project");
      const global = chiefOfStaffOrchestrationSection("global");

      const ordinary = yield* run({});
      assert.equal(ordinary.opened, 1);
      assert.notInclude(ordinary.append, "Chief of Staff");
      const promoted = yield* run({ scope: "project" });
      assert.equal(promoted.opened, 2);
      assert.include(promoted.append, project);
      assert.equal((yield* run({ scope: "project" })).opened, 2);
      const widened = yield* run({ scope: "global" });
      assert.equal(widened.opened, 3);
      assert.include(widened.append, global);
      assert.notInclude(widened.append, project);
      const readOnly = yield* run({ scope: "global", readOnly: true });
      assert.equal(readOnly.opened, 4);
      assert.equal(readOnly.append, ordinary.append);
      // An ordinary turn reuses that query, so the role left nothing in its key.
      const demoted = yield* run({});
      assert.equal(demoted.opened, 4);
      assert.equal(demoted.append, ordinary.append);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("keeps the workspace context on later turns only while a setup script runs", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-setup-script-" });
      const harness = yield* makeWakeHarnessWithOptions({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: cwd },
        freshQueueOnReopen: true,
      });
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const runtimePolicyFor = (setupScript?: string) =>
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          ...CLAUDE_TEST_RUNTIME_POLICY,
          cwd,
          workspaceContext: {
            projectId: "project",
            threadId: harness.threadId,
            branch: "main",
            worktree: true,
            defaultBranch: "main",
            scripts: ["Setup Worktree"],
            ...(setupScript === undefined ? {} : { setupScript }),
          },
        });
      // Each forge change opens a fresh Claude process, as a server restart does before a restored turn.
      // A reused Claude process keeps the system prompt it opened with, so the setup line neither
      // appears nor disappears mid-process; only a reopen picks up the current state.
      for (const [index, [setupScript, forge]] of (
        [
          [undefined, true],
          ["Setup Worktree", false],
          [undefined, true],
        ] as const
      ).entries()) {
        yield* sessions.set({
          threadId: harness.threadId,
          environmentId: EnvironmentId.make("environment-claude-setup-script"),
          providerSessionId: "claude-setup-script",
          providerInstanceId: CLAUDE_TEST_MODEL_SELECTION.instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer claude-setup-script-fixture",
          browserToolsAvailable: false,
          forge,
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-setup-script-${index}`),
            providerTurnOrdinal: index + 1,
            text: "Continue.",
            attachments: [],
            runtimePolicy: runtimePolicyFor(setupScript),
          }),
        );
        assert.lengthOf(harness.processQueues, index + 1);
        const prompt = harness.getOpenedOptions()?.systemPrompt;
        const append = typeof prompt === "object" && "append" in prompt ? prompt.append : "";
        const running = setupScript !== undefined;
        assert.equal(append.includes("</workspace_context>"), index === 0 || running);
        assert.equal(
          append.includes("A project setup script (Setup Worktree) is still running"),
          running,
        );
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: `setup-script-result-${index}`, result: "Done." }),
        );
        assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      }
    }).pipe(provideAdapterTestServices),
  );

  it.effect(
    "defers a steer model switch when the incoming context window changes ENABLE_TOOL_SEARCH",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-steer-1m-" });
        const harness = yield* makeWakeHarnessWithOptions({
          settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: cwd },
          freshQueueOnReopen: true,
        });
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selection200k = {
          instanceId: CLAUDE_TEST_MODEL_SELECTION.instanceId,
          model: "claude-opus-4-6",
          options: [{ id: "contextWindow", value: "200k" }],
        } satisfies ModelSelection;
        const selection1m = {
          instanceId: CLAUDE_TEST_MODEL_SELECTION.instanceId,
          model: "claude-opus-4-6",
          options: [{ id: "contextWindow", value: "1m" }],
        } satisfies ModelSelection;
        const turn1 = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-steer-200k-to-1m-1"),
          providerTurnOrdinal: 1,
          text: "Start work.",
          attachments: [],
          modelSelection: selection200k,
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            ...CLAUDE_TEST_RUNTIME_POLICY,
            cwd,
          }),
        });
        yield* harness.runtime.startTurn(turn1);
        const firstSettings = harness.getOpenedOptions()?.settings;
        assert.isUndefined(
          typeof firstSettings === "object" ? firstSettings.env?.ENABLE_TOOL_SEARCH : undefined,
        );
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: turn1.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${turn1.attemptId}`,
          }),
          modelSelection: selection1m,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("steer-200k-to-1m"),
            text: "Switch to 1M.",
            attachments: [],
          },
        });
        assert.deepEqual(harness.liveSelectionChanges, []);
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: "steer-1m-result-1", result: "Done." }),
        );
        assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-steer-200k-to-1m-2"),
            providerTurnOrdinal: 2,
            text: "Continue in 1M.",
            attachments: [],
            modelSelection: selection1m,
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              ...CLAUDE_TEST_RUNTIME_POLICY,
              cwd,
            }),
          }),
        );
        assert.lengthOf(harness.processQueues, 2);
        const secondSettings = harness.getOpenedOptions()?.settings;
        assert.equal(
          typeof secondSettings === "object" ? secondSettings.env?.ENABLE_TOOL_SEARCH : undefined,
          "true",
        );
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: "steer-1m-result-2", result: "Done." }),
        );
        assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      }).pipe(provideAdapterTestServices),
  );

  const autoModeNotices = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
    events.flatMap((event) =>
      event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
        ? [event.turnItem.message]
        : [],
    );

  const autoTurnInput = (
    harness: {
      readonly threadId: ThreadId;
      readonly providerThread: OrchestrationV2ProviderThread;
    },
    ordinal: number,
    providerThread = harness.providerThread,
  ) => {
    const input = makeClaudeTestTurnInput({
      threadId: harness.threadId,
      providerThread,
      now: DateTime.makeUnsafe(0),
      attemptId: RunAttemptId.make(`attempt-claude-auto-notice-${ordinal}`),
      text: "Run git status.",
      attachments: [],
      providerTurnOrdinal: ordinal,
      runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "auto",
        interactionMode: "default",
        cwd: "/workspace",
      }),
    });
    return { ...input, appThread: { ...input.appThread, runtimeMode: "auto" as const } };
  };

  it.effect("says nothing about Auto when launch arguments ask Claude for another mode", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        settings: {
          ...DEFAULT_CLAUDE_SETTINGS,
          launchArgs: "--permission-mode bypassPermissions",
        },
      });
      yield* harness.runtime.startTurn(autoTurnInput(harness, 1));
      assert.equal(harness.getOpenedOptions()?.permissionMode, "bypassPermissions");
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "init",
          permissionMode: "bypassPermissions",
          uuid: "auto-launch-arg-init",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      // Events arrive in order, so the terminal one follows any notice the init caused.
      yield* harness.offerAndWait(turnOneResult);
      yield* Queue.take(harness.terminalReceipts);
      assert.deepEqual(autoModeNotices(harness.events), []);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("tells a session Claude started under another id about Auto once", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        freshQueueOnReopen: true,
        close: (queue) => Queue.shutdown(queue),
      });
      const init = (uuid: string) =>
        claudeSdkFrame({
          type: "system",
          subtype: "init",
          permissionMode: "default",
          uuid,
          session_id: "adopted-native-session",
        });
      yield* harness.runtime.startTurn(autoTurnInput(harness, 1));
      // A start-up retry runs under a new id, which the adapter adopts from this init.
      yield* harness.offerAndWait(init("auto-adopted-init"));
      yield* harness.offerAndWait(turnOneResult);
      yield* Queue.take(harness.terminalReceipts);
      const adopted = harness.events.findLast((event) => event.type === "provider_thread.updated");
      assert.equal(adopted?.providerThread.nativeThreadRef?.nativeId, "adopted-native-session");
      yield* harness.runtime.interruptTurn({
        providerThread: adopted!.providerThread,
        providerTurnId: lastProviderTurn(harness.events).id,
        requestRuntimeRestart: true,
      });
      yield* harness.runtime.startTurn(autoTurnInput(harness, 2, adopted!.providerThread));
      assert.equal(harness.getOpenedOptions()?.resume, "adopted-native-session");
      yield* harness.offerAndWait(init("auto-adopted-init-resumed"));
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "auto-adopted-result-resumed", result: "Done." }),
      );
      yield* Queue.take(harness.terminalReceipts);
      assert.deepEqual(autoModeNotices(harness.events), [
        claudeAutoModeUnavailableNotice(undefined),
      ]);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("sends the model id Claude Code reported for the selected catalog model", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const modelCatalog = yield* Ref.make(BUNDLED_CLAUDE_MODEL_CATALOG);
        const harness = yield* makeWakeHarnessWithOptions({
          modelCatalog: Ref.get(modelCatalog),
          settings: ALIAS_CUSTOM_MODEL_CLAUDE_SETTINGS,
          close: Queue.shutdown,
          freshQueueOnReopen: true,
          // Bedrock with ANTHROPIC_DEFAULT_*_MODEL set, as the probe reports it.
          routeModelCatalog: (catalog) =>
            Effect.succeed(
              withClaudeCodeModelRoutes(catalog, [
                { value: "default", resolvedModel: "global.anthropic.claude-sonnet-6" },
                { value: "sonnet", resolvedModel: "global.anthropic.claude-sonnet-6" },
                { value: "haiku", resolvedModel: "global.anthropic.claude-haiku-6" },
              ]),
            ),
        });
        const now = yield* DateTime.now;
        const turn = (ordinal: number, model: string) =>
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make(`attempt-reported-model:${ordinal}`),
            text: `Request ${ordinal}`,
            attachments: [],
            providerTurnOrdinal: ordinal,
            modelSelection: { instanceId: CLAUDE_DEFAULT_INSTANCE_ID, model },
          });
        // Models the live manifest delivers after a release, so the bundled catalog lacks them.
        const manifestCatalog = resolveClaudeModelCatalog(
          resolveProviderCatalog(
            {
              version: 1,
              currentModels: {},
              providers: {
                claudeAgent: {
                  profiles: {},
                  models: [
                    { slug: "claude-haiku-6", name: "Claude Haiku 6", status: "current" },
                    { slug: "claude-sonnet-6", name: "Claude Sonnet 6", status: "current" },
                  ],
                },
              },
            },
            ProviderDriverKind.make("claudeAgent"),
          ) ?? undefined,
        );
        yield* Ref.set(modelCatalog, manifestCatalog);

        const openedPins = () => {
          const env = (
            harness.getOpenedOptions()?.settings as { env?: Record<string, string> } | undefined
          )?.env;
          return [env?.ANTHROPIC_DEFAULT_HAIKU_MODEL, env?.ANTHROPIC_DEFAULT_SONNET_MODEL];
        };
        yield* harness.runtime.startTurn(turn(1, "claude-haiku-6"));
        assert.equal(harness.getOpenedOptions()?.model, "haiku");
        // The user's ANTHROPIC_DEFAULT_HAIKU_MODEL maps the routed alias to the Bedrock id.
        assert.deepEqual(openedPins(), [undefined, undefined]);
        yield* harness.offerAndWait(turnOneResult);
        yield* Queue.take(harness.terminalReceipts);

        yield* harness.runtime.startTurn(turn(2, "claude-sonnet-6"));
        assert.deepEqual(harness.liveSelectionChanges[0], { model: "sonnet" });
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000b02", result: "Two." }),
        );
        yield* Queue.take(harness.terminalReceipts);

        // Custom models named like an alias pin it, so a change of pin reopens Claude Code.
        yield* harness.runtime.startTurn(turn(3, "haiku"));
        assert.deepEqual(openedPins(), ["haiku", undefined]);
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000b03", result: "Three." }),
        );
        yield* Queue.take(harness.terminalReceipts);
        yield* harness.runtime.startTurn(turn(4, "sonnet"));
        assert.deepEqual(openedPins(), [undefined, "sonnet"]);
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000b04", result: "Four." }),
        );
        yield* Queue.take(harness.terminalReceipts);
        yield* harness.runtime.startTurn(turn(5, "claude-haiku-6"));
        assert.deepEqual(openedPins(), [undefined, undefined]);
      }).pipe(provideAdapterTestServices),
    ),
  );

  it.effect("keeps the reported model id when a running turn is steered or changes effort", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          routeModelCatalog: (catalog) =>
            Effect.succeed(
              withClaudeCodeModelRoutes(catalog, [
                { value: "haiku", resolvedModel: "global.anthropic.claude-haiku-5-5" },
              ]),
            ),
        });
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const haiku = {
          instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
          model: "claude-haiku-5-5",
        } satisfies ModelSelection;
        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-reported-model-live-change"),
          text: "Run the slow build.",
          attachments: [],
          modelSelection: haiku,
        });
        yield* harness.runtime.startTurn(input);
        assert.equal(harness.getOpenedOptions()?.model, "haiku");

        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${input.attemptId}`,
          }),
          modelSelection: haiku,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("steer-reported-model"),
            text: "Also check the tests.",
            attachments: [],
          },
        });
        assert.deepEqual(harness.liveSelectionChanges, []);
        assert.lengthOf(harness.offeredMessages, 2);

        yield* harness.runtime.applyModelSelection!({
          providerThread: harness.providerThread,
          modelSelection: { ...haiku, options: [{ id: "effort", value: "high" }] },
        });
        assert.deepEqual(harness.liveSelectionChanges, [
          { effortLevel: "high", fastMode: null, ultracode: null },
        ]);
      }).pipe(provideAdapterTestServices),
    ),
  );

  it.effect(
    "sends Claude Code's reported model id only where the cwd resolves it as the probe did",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sdk = yield* Effect.promise(() =>
          vi.importActual<typeof ClaudeSdk>("@anthropic-ai/claude-agent-sdk"),
        );
        vi.mocked(ClaudeSdk.resolveSettings).mockImplementation(sdk.resolveSettings);
        const probeCwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-probe-" });
        const project = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-project-" });
        const overridden = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-local-",
        });
        yield* fileSystem.makeDirectory(path.join(overridden, ".claude"));
        yield* fileSystem.writeFileString(
          path.join(overridden, ".claude", "settings.local.json"),
          JSON.stringify({
            env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "global.anthropic.claude-sonnet-4-6" },
          }),
        );
        const routes = yield* makeClaudeCodeModelRoutes(
          (cwd) =>
            resolveClaudeModelSettingsKey(["project", "local"], cwd).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            ),
          probeCwd,
        );
        yield* routes.record([
          { value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
        ]);
        yield* routes.settle;
        const openedModel = (cwd: string, launchSettings?: Record<string, unknown>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const harness = yield* makeWakeHarnessWithOptions({
                routeModelCatalog: routes.route,
                settings: {
                  ...DEFAULT_CLAUDE_SETTINGS,
                  launchArgs:
                    launchSettings === undefined
                      ? ""
                      : `--settings '${JSON.stringify(launchSettings)}'`,
                },
              });
              yield* harness.runtime.startTurn(
                makeClaudeTestTurnInput({
                  threadId: harness.threadId,
                  providerThread: harness.providerThread,
                  now: yield* DateTime.now,
                  attemptId: RunAttemptId.make("attempt-reported-model-cwd"),
                  text: "Request",
                  attachments: [],
                  modelSelection: {
                    instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
                    model: "claude-haiku-4-5",
                  },
                  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd,
                  }),
                }),
              );
              return harness.getOpenedOptions()?.model;
            }),
          );

        assert.equal(yield* openedModel(project), "haiku");
        assert.equal(
          yield* openedModel(project, {
            env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "global.anthropic.claude-sonnet-4-6" },
          }),
          "claude-haiku-4-5",
        );
        assert.equal(yield* openedModel(project, { env: { FOO: "1" } }), "haiku");
        // Claude Code resolves `haiku` to Sonnet there, so the slug is the only safe id.
        assert.equal(yield* openedModel(overridden), "claude-haiku-4-5");

        // A linked worktree and a repository subdirectory read the main checkout's local file.
        const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-repo-" });
        const worktree = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-wt-" });
        const worktreeGitDir = path.join(repo, ".git", "worktrees", "wt");
        yield* fileSystem.makeDirectory(worktreeGitDir, { recursive: true });
        yield* fileSystem.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");
        yield* fileSystem.writeFileString(
          path.join(worktree, ".git"),
          `gitdir: ${worktreeGitDir}\n`,
        );
        yield* fileSystem.makeDirectory(path.join(repo, ".claude"));
        yield* fileSystem.makeDirectory(path.join(repo, "packages", "app"), { recursive: true });
        const rootLocal = (settings: object) =>
          fileSystem.writeFileString(
            path.join(repo, ".claude", "settings.local.json"),
            JSON.stringify(settings),
          );
        yield* rootLocal({
          env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "global.anthropic.claude-sonnet-4-6" },
        });
        assert.equal(
          yield* openedModel(worktree),
          (yield* HostProcess.Platform) === "win32" ? "haiku" : "claude-haiku-4-5",
        );
        assert.equal(
          yield* openedModel(path.join(repo, "packages", "app")),
          (yield* HostProcess.Platform) === "win32" ? "haiku" : "claude-haiku-4-5",
        );
        yield* rootLocal({ env: { FOO: "1" } });
        assert.equal(yield* openedModel(worktree), "haiku");
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect(
    "applies model, effort and Fast changes to a process running a background shell, but not thinking or a cleared effort",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          environment: { ENABLE_TOOL_SEARCH: "auto" },
        });
        const now = yield* DateTime.now;
        const normal = {
          instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
          model: "claude-opus-5-5",
        } satisfies ModelSelection;
        const turn = (ordinal: number, modelSelection: ModelSelection) =>
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make(`attempt-normal-background:${ordinal}`),
            text: `Request ${ordinal}`,
            attachments: [],
            providerTurnOrdinal: ordinal,
            modelSelection,
          });
        const settle = Effect.gen(function* () {
          yield* harness.offerAndWait(turnOneResult);
          yield* Queue.take(harness.terminalReceipts);
        });
        yield* harness.runtime.startTurn(turn(1, normal));
        const originalOptions = harness.getOpenedOptions();
        yield* harness.offerAndWait(wakeTaskStarted);
        yield* settle;
        assert.isTrue(yield* harness.hasPendingBackgroundWork);

        yield* harness.runtime.startTurn(
          turn(2, { ...normal, options: [{ id: "fastMode", value: false }] }),
        );
        yield* settle;
        assert.deepEqual(harness.liveSelectionChanges, []);

        yield* harness.runtime.startTurn(
          turn(3, {
            ...normal,
            options: [
              { id: "effort", value: "high" },
              { id: "ultracode", value: true },
              { id: "fastMode", value: true },
            ],
          }),
        );
        yield* settle;
        yield* harness.runtime.startTurn(turn(4, { ...normal, model: "claude-sonnet-4-6" }));
        yield* settle;
        assert.deepEqual(harness.liveSelectionChanges, [
          { effortLevel: "high", fastMode: true, ultracode: true },
          { model: "claude-sonnet-4-6" },
          { effortLevel: "high", fastMode: null, ultracode: null },
        ]);
        assert.strictEqual(harness.getOpenedOptions(), originalOptions);
        assert.lengthOf(harness.offeredMessages, 4);

        for (const [ordinal, selection] of [
          [5, CLAUDE_TEST_RESTART_MODEL_SELECTION],
          [6, { ...normal, model: "claude-haiku-4-5-20251001" }],
        ] as const) {
          const refused = yield* harness.runtime
            .startTurn(turn(ordinal, selection))
            .pipe(Effect.result);
          assert.equal(refused._tag, "Failure");
          if (refused._tag === "Failure") {
            assert.instanceOf(
              refused.failure.cause,
              ClaudeBackgroundWorkBlocksQueryReplacementError,
            );
          }
        }
        assert.strictEqual(harness.getOpenedOptions(), originalOptions);
        assert.lengthOf(harness.offeredMessages, 4);
        assert.lengthOf(harness.liveSelectionChanges, 3);
        assert.isTrue(yield* harness.hasPendingBackgroundWork);
      }).pipe(provideAdapterTestServices),
  );

  // regression: #34549 a model change sent with a steer was shown but never applied to the turn.
  it.effect("applies a model change sent with a steer to the running turn", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        environment: { ENABLE_TOOL_SEARCH: "auto" },
      });
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const opus = {
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        model: "claude-opus-5-5",
      } satisfies ModelSelection;
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("attempt-steer-model-change"),
        text: "Run the slow build.",
        attachments: [],
        modelSelection: opus,
      });
      yield* harness.runtime.startTurn(input);
      yield* harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: CLAUDE_PROVIDER,
          nativeTurnId: `turn:${input.attemptId}`,
        }),
        modelSelection: { ...opus, model: "claude-sonnet-4-6" },
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("steer-model-change"),
          text: "Which model are you?",
          attachments: [],
        },
      });
      assert.deepEqual(harness.liveSelectionChanges, [
        { model: "claude-sonnet-4-6" },
        { effortLevel: "high", fastMode: null, ultracode: null },
      ]);
      assert.lengthOf(harness.offeredMessages, 2);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("fails a model-changing steer when the turn ends during the selection change", () =>
    Effect.gen(function* () {
      let duringFlags: Effect.Effect<void> = Effect.void;
      const harness = yield* makeWakeHarnessWithOptions({
        environment: { ENABLE_TOOL_SEARCH: "auto" },
        applyFlagSettings: () => Effect.suspend(() => duringFlags),
      });
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const opus = {
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        model: "claude-opus-5-5",
      } satisfies ModelSelection;
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("attempt-steer-model-change-race"),
        text: "Run the slow build.",
        attachments: [],
        modelSelection: opus,
      });
      yield* harness.runtime.startTurn(input);
      duringFlags = harness
        .offerAndWait(turnOneResult)
        .pipe(Effect.andThen(Queue.take(harness.terminalReceipts)), Effect.asVoid);
      const steer = yield* harness.runtime
        .steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${input.attemptId}`,
          }),
          modelSelection: { ...opus, model: "claude-sonnet-4-6" },
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("steer-model-change-race"),
            text: "Which model are you?",
            attachments: [],
          },
        })
        .pipe(Effect.result);
      assert.equal(steer._tag, "Failure");
      assert.lengthOf(harness.offeredMessages, 1);
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each(["failure", "timeout"] as const)(
    "re-sends the model on the turn after a live selection $0",
    (outcome) =>
      Effect.gen(function* () {
        let failFlags = true;
        const applying = yield* Deferred.make<void>();
        const harness = yield* makeWakeHarnessWithOptions({
          environment: { ENABLE_TOOL_SEARCH: "auto" },
          applyFlagSettings: () =>
            Effect.suspend(() => {
              if (!failFlags) return Effect.void;
              failFlags = false;
              if (outcome === "timeout") {
                return Deferred.succeed(applying, undefined).pipe(Effect.andThen(Effect.never));
              }
              return Effect.fail(
                new ClaudeAgentSdkQueryRunnerError({
                  method: "applyFlagSettings",
                  cause: new Error("control request failed"),
                }),
              );
            }),
        });
        const now = yield* DateTime.now;
        const opus = {
          instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
          model: "claude-opus-5-5",
        } satisfies ModelSelection;
        const turn = (ordinal: number, modelSelection: ModelSelection) =>
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make(`attempt-failed-live-change:${ordinal}`),
            text: `Request ${ordinal}`,
            attachments: [],
            providerTurnOrdinal: ordinal,
            modelSelection,
          });
        yield* harness.runtime.startTurn(turn(1, opus));
        yield* harness.offerAndWait(turnOneResult);
        yield* Queue.take(harness.terminalReceipts);

        const failed = yield* harness.runtime
          .startTurn(turn(2, { ...opus, model: "claude-sonnet-4-6" }))
          .pipe(Effect.result, Effect.forkChild);
        if (outcome === "timeout") {
          yield* Deferred.await(applying);
          yield* TestClock.adjust("30 seconds");
        }
        assert.equal((yield* Fiber.join(failed))._tag, "Failure");

        // The process may now run Sonnet, so returning to Opus must send it.
        yield* harness.runtime.startTurn(turn(3, opus));
        assert.deepEqual(harness.liveSelectionChanges, [
          { model: "claude-sonnet-4-6" },
          { effortLevel: "high", fastMode: null, ultracode: null },
          { model: "claude-opus-5-5" },
          { effortLevel: "medium", fastMode: false, ultracode: null },
        ]);
      }).pipe(provideAdapterTestServices),
  );

  describe("a model change after a Claude Code update", () => {
    /** An install as the Claude installer lays it out: one file per version and a link. */
    const makeInstall = Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-program-" });
      const link = NodePath.join(root, "claude");
      const install = (version: string) => {
        const file = NodePath.join(root, version);
        NodeFS.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
        NodeFS.rmSync(link, { force: true });
        NodeFS.symlinkSync(file, link);
      };
      install("1.0.0");
      return {
        settings: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: link },
        update: () => install("1.0.1"),
      };
    });
    const opus = {
      instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
      model: "claude-opus-5-5",
    } satisfies ModelSelection;
    const sonnet = { ...opus, model: "claude-sonnet-4-6" } satisfies ModelSelection;

    it.effect("starts the new version, and only for the model change", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const install = yield* makeInstall;
          const harness = yield* makeWakeHarnessWithOptions({
            settings: install.settings,
            close: (messages) => Queue.shutdown(messages),
            freshQueueOnReopen: true,
          });
          const now = yield* DateTime.now;
          const turn = (ordinal: number, modelSelection: ModelSelection) =>
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make(`attempt-updated-cli:${ordinal}`),
              text: `Request ${ordinal}`,
              attachments: [],
              providerTurnOrdinal: ordinal,
              modelSelection,
            });
          const settle = Effect.gen(function* () {
            yield* harness.offerAndWait(turnOneResult);
            yield* Queue.take(harness.terminalReceipts);
          });
          yield* harness.runtime.startTurn(turn(1, opus));
          yield* settle;

          // The update alone restarts nothing.
          install.update();
          yield* harness.runtime.startTurn(turn(2, opus));
          yield* settle;
          assert.lengthOf(harness.processQueues, 1);

          yield* harness.runtime.startTurn(turn(3, sonnet));
          assert.lengthOf(harness.processQueues, 2);
          assert.equal(harness.getOpenedOptions()?.model, "claude-sonnet-4-6");
          assert.deepEqual(harness.liveSelectionChanges, []);
          assert.lengthOf(harness.offeredMessages, 3);
        }).pipe(provideAdapterTestServices),
      ),
    );

    it.effect("keeps a process that runs background work until that work ends", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const install = yield* makeInstall;
          const harness = yield* makeWakeHarnessWithOptions({
            settings: install.settings,
            environment: { ENABLE_TOOL_SEARCH: "auto" },
            close: (messages) => Queue.shutdown(messages),
            freshQueueOnReopen: true,
          });
          const now = yield* DateTime.now;
          const turn = (ordinal: number, modelSelection: ModelSelection) =>
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make(`attempt-updated-cli-background:${ordinal}`),
              text: `Request ${ordinal}`,
              attachments: [],
              providerTurnOrdinal: ordinal,
              modelSelection,
            });
          const settle = Effect.gen(function* () {
            yield* harness.offerAndWait(turnOneResult);
            yield* Queue.take(harness.terminalReceipts);
          });
          yield* harness.runtime.startTurn(turn(1, opus));
          const originalOptions = harness.getOpenedOptions();
          yield* harness.offerAndWait(wakeTaskStarted);
          yield* settle;
          assert.isTrue(yield* harness.hasPendingBackgroundWork);

          install.update();
          yield* harness.runtime.startTurn(turn(2, sonnet));
          yield* settle;
          assert.deepEqual(harness.liveSelectionChanges[0], { model: "claude-sonnet-4-6" });
          assert.strictEqual(harness.getOpenedOptions(), originalOptions);
          assert.lengthOf(harness.processQueues, 1);

          // The background shell ended: the next turn starts the new version.
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [],
              uuid: "00000000-0000-4000-8000-000000000520",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          assert.isFalse(yield* harness.hasPendingBackgroundWork);
          yield* harness.runtime.startTurn(turn(3, sonnet));
          assert.lengthOf(harness.processQueues, 2);
          assert.equal(harness.getOpenedOptions()?.model, "claude-sonnet-4-6");
          assert.lengthOf(harness.offeredMessages, 3);
        }).pipe(provideAdapterTestServices),
      ),
    );
  });

  it.effect.each(["claude-haiku-4-5-20251001", "claude-sonnet-4-6"])(
    "renegotiates auto only when switching API models after fallback to default: %s",
    (nextModel) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({ freshQueueOnReopen: true });
        const modelSelection = {
          instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
          model: "claude-haiku-4-5-20251001",
        };
        const turnInput = {
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attachments: [],
          modelSelection,
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            ...CLAUDE_TEST_RUNTIME_POLICY,
            runtimeMode: "auto",
          }),
        };
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            ...turnInput,
            attemptId: RunAttemptId.make("attempt-claude-auto-fallback-1"),
            text: "Hello.",
          }),
        );
        const openedOptions = harness.getOpenedOptions();
        assert.equal(openedOptions?.permissionMode, "auto");
        yield* harness.offerAndWait(claudeSdkFrame({ ...wakeTurnInit, permissionMode: "default" }));
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* Queue.take(harness.terminalReceipts);

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            ...turnInput,
            modelSelection: { ...modelSelection, model: nextModel },
            attemptId: RunAttemptId.make("attempt-claude-auto-fallback-2"),
            providerTurnOrdinal: 2,
            text: "Continue.",
          }),
        );
        if (nextModel === modelSelection.model) {
          assert.strictEqual(harness.getOpenedOptions(), openedOptions);
          assert.lengthOf(harness.processQueues, 1);
        } else {
          const resumedOptions = harness.getOpenedOptions();
          assert.notStrictEqual(resumedOptions, openedOptions);
          assert.equal(resumedOptions?.model, nextModel);
          assert.equal(resumedOptions?.resume, WAKE_NATIVE_SESSION);
          assert.isUndefined(resumedOptions?.sessionId);
          assert.equal(resumedOptions?.permissionMode, "auto");
          assert.lengthOf(harness.processQueues, 2);
        }
        assert.lengthOf(harness.offeredMessages, 2);
        assert.deepEqual(harness.permissionModeChanges, []);
        assert.deepEqual(harness.liveSelectionChanges, []);
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("does not count the echo of a live model switch as background work", () =>
    Effect.gen(function* () {
      const idleUserFrame = (uuid: string, content: string, isReplay: boolean) =>
        claudeSdkFrame({
          type: "user",
          message: { role: "user", content },
          parent_tool_use_id: null,
          ...(isReplay ? { isReplay } : {}),
          uuid,
          session_id: WAKE_NATIVE_SESSION,
        });
      // As the CLI does, answer setModel with its echo before the next turn attaches.
      const harness = yield* makeWakeHarnessWithOptions({
        environment: { ENABLE_TOOL_SEARCH: "auto" },
        setModel: (model, offerAndWait) =>
          offerAndWait(
            idleUserFrame(
              "00000000-0000-4000-8000-000000000b01",
              `<local-command-stdout>Set model to \`${model}\`</local-command-stdout>`,
              true,
            ),
          ),
      });
      const now = yield* DateTime.now;
      const turn = (ordinal: number, model: string) =>
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make(`attempt-claude-model-switch-echo:${ordinal}`),
          text: `Request ${ordinal}`,
          attachments: [],
          providerTurnOrdinal: ordinal,
          modelSelection: { instanceId: CLAUDE_DEFAULT_INSTANCE_ID, model },
        });
      const settle = Effect.gen(function* () {
        yield* harness.offerAndWait(turnOneResult);
        yield* Queue.take(harness.terminalReceipts);
      });
      yield* harness.runtime.startTurn(turn(1, "claude-opus-5-5"));
      yield* settle;
      yield* harness.runtime.startTurn(turn(2, "claude-sonnet-4-6"));
      yield* settle;

      assert.deepInclude(harness.liveSelectionChanges, { model: "claude-sonnet-4-6" });
      assert.lengthOf(harness.continuationRequests, 0);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);

      // A root user frame the CLI produced on its own still marks a wake.
      yield* harness.offerAndWait(
        idleUserFrame("00000000-0000-4000-8000-000000000b02", "A background task finished.", false),
      );
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    {
      source: "custom model",
      model: "claude-custom-tuned",
      harness: { settings: ULTRACODE_CUSTOM_MODEL_CLAUDE_SETTINGS },
    },
    {
      source: "downloaded catalog",
      model: "claude-sonnet-5",
      harness: {
        modelCatalog: Effect.succeed({
          models: BUNDLED_CLAUDE_MODEL_CATALOG.models.map((entry) =>
            entry.model.slug === "claude-sonnet-5"
              ? {
                  ...entry,
                  model: {
                    ...entry.model,
                    capabilities: {
                      optionDescriptors: [
                        ...(entry.model.capabilities?.optionDescriptors ?? []),
                        { id: "ultracode", label: "Ultracode", type: "boolean" as const },
                      ],
                    },
                  },
                }
              : entry,
          ),
        }),
      },
    },
  ])(
    "sends Ultracode with any effort on a model from the $source",
    ({ harness: harnessOptions, model }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions(harnessOptions);
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-custom-ultracode"),
            text: "Plan the work.",
            attachments: [],
            modelSelection: {
              instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
              model,
              options: [
                { id: "effort", value: "high" },
                { id: "ultracode", value: true },
              ],
            },
          }),
        );
        const options = harness.getOpenedOptions()!;
        assert.equal(options.effort, "high");
        assert.equal((options.settings as { ultracode?: boolean }).ultracode, true);
      }).pipe(provideAdapterTestServices),
  );

  it.effect(
    "preserves buffered local_bash notification classification across model/policy query replacement",
    () =>
      Effect.gen(function* () {
        const changes = yield* makeChangeSignal;
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-v2-buffer-replace-",
        });
        const processQueues: Array<Queue.Queue<SDKMessage>> = [];
        const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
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
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }).pipe(Effect.andThen(changes.notify)),
          },
          queryRunner: makeStubClaudeQueryRunner({
            allocateSessionId: Effect.succeed(WAKE_NATIVE_SESSION),
            open: () =>
              Effect.gen(function* () {
                const sdkMessages = yield* Queue.unbounded<SDKMessage>();
                processQueues.push(sdkMessages);
                return makeStubClaudeQuery({
                  messages: Stream.fromQueue(sdkMessages),
                  close: Queue.shutdown(sdkMessages),
                });
              }),
          }),
        });
        const threadId = ThreadId.make("thread-claude-buffer-replace");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-buffer-replace"),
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
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die("Claude adapter runtime must expose hasPendingBackgroundWork.");
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const now = yield* DateTime.now;

        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-buffer-replace-a"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        assert.equal(processQueues.length, 1);
        const firstProcess = processQueues[0]!;
        yield* Queue.offer(firstProcess, wakeTaskStarted);
        yield* Queue.offer(firstProcess, turnOneResult);
        yield* changes.until(() => events.some((event) => event.type === "turn.terminal"));
        assert.isTrue(yield* hasPendingBackgroundWork);

        yield* Queue.offer(firstProcess, wakeNotification);
        yield* yieldTicks(50);
        assert.lengthOf(continuationRequests, 0);

        const alternateModel = CLAUDE_TEST_RESTART_MODEL_SELECTION;
        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread: { ...providerThread, status: "active" },
            now,
            attemptId: RunAttemptId.make("attempt-claude-buffer-replace-user"),
            text: "Switch model while background work completes.",
            attachments: [],
            providerTurnOrdinal: 2,
            modelSelection: alternateModel,
          }),
        );
        assert.equal(processQueues.length, 2);
        const secondProcess = processQueues[1]!;
        yield* Queue.offer(
          secondProcess,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000701",
            result: "User turn finished after model switch.",
          }),
        );
        yield* changes.until(
          () => events.filter((event) => event.type === "turn.terminal").length === 2,
        );
        assert.isFalse(yield* hasPendingBackgroundWork);
        assert.lengthOf(continuationRequests, 0);

        yield* Queue.offer(secondProcess, wakeResult);
        yield* changes.until(() => continuationRequests.length === 1);
        assert.equal(continuationRequests[0]?.detail, WAKE_SUMMARY);
        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread: { ...providerThread, status: "active" },
            now,
            attemptId: RunAttemptId.make("attempt-claude-buffer-replace-cont"),
            text: "Background task completed.",
            attachments: [],
            providerTurnOrdinal: 3,
            modelSelection: alternateModel,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        yield* changes.until(
          () => events.filter((event) => event.type === "turn.terminal").length === 3,
        );
        assert.isTrue(
          events.some(
            (event) => event.type === "message.updated" && event.message.text === WAKE_RESULT_TEXT,
          ),
        );
        assert.isFalse(
          events.some(
            (event) =>
              event.type === "subagent.updated" ||
              (event.type === "node.updated" && event.node.kind === "subagent"),
          ),
        );
        assert.isFalse(
          events.some(
            (event) =>
              event.type !== "provider_thread.updated" &&
              JSON.stringify(event).includes(WAKE_TASK_ID),
          ),
        );
        assert.isFalse(yield* hasPendingBackgroundWork);
      }).pipe(provideAdapterTestServices),
  );

  it.effect("refuses a thinking change that would kill a running background subagent", () =>
    Effect.gen(function* () {
      const changes = yield* makeChangeSignal;
      const SUBAGENT_TASK_ID = "task-model-change-running-subagent";
      const SUBAGENT_TOOL_USE_ID = "toolu-model-change-running-subagent";
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-v2-model-change-running-subagent-",
      });
      const processQueues: Array<Queue.Queue<SDKMessage>> = [];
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
        continuationRequests: { offer: () => Effect.void },
        queryRunner: makeStubClaudeQueryRunner({
          allocateSessionId: Effect.succeed(WAKE_NATIVE_SESSION),
          open: () =>
            Effect.gen(function* () {
              const sdkMessages = yield* Queue.unbounded<SDKMessage>();
              processQueues.push(sdkMessages);
              return makeStubClaudeQuery({
                messages: Stream.fromQueue(sdkMessages),
                close: Queue.shutdown(sdkMessages),
              });
            }),
        }),
      });
      const threadId = ThreadId.make("thread-claude-model-change-running-subagent");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-claude-model-change-running-subagent",
        ),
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
      const terminals = () => events.filter((event) => event.type === "turn.terminal");
      const now = yield* DateTime.now;

      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-model-change-running-subagent-a"),
          text: "Spawn a background subagent and stop.",
          attachments: [],
        }),
      );
      const firstProcess = processQueues[0]!;
      yield* Queue.offer(
        firstProcess,
        claudeSdkFrame({
          type: "system",
          subtype: "task_started",
          task_id: SUBAGENT_TASK_ID,
          tool_use_id: SUBAGENT_TOOL_USE_ID,
          description: "Background research",
          subagent_type: "general-purpose",
          task_type: "local_agent",
          prompt: "Research, then report.",
          uuid: "00000000-0000-4000-8000-000000000901",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.offer(
        firstProcess,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000902",
          result: "Spawned the subagent in the background.",
        }),
      );
      yield* changes.until(() => terminals().length === 1);
      const settledTurn = terminals()[0]!;

      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
      assert.isTrue(
        yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
          includeSubagents: true,
        }),
      );
      assert.isFalse(
        yield* runtime.hasPendingBackgroundWorkForThread!(
          {
            ...providerThread,
            nativeThreadRef: {
              ...providerThread.nativeThreadRef!,
              nativeId: "sibling-native-session",
            },
          },
          { includeSubagents: true },
        ),
      );

      const alternateModel = CLAUDE_TEST_RESTART_MODEL_SELECTION;
      const switchTurn = (attempt: string) =>
        runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread: { ...providerThread, status: "active" },
            now,
            attemptId: RunAttemptId.make(attempt),
            text: "Switch model while the subagent runs.",
            attachments: [],
            providerTurnOrdinal: 2,
            modelSelection: alternateModel,
          }),
        );
      const refused = yield* switchTurn("attempt-claude-model-change-running-subagent-b").pipe(
        Effect.flip,
      );
      assert.equal(
        makeProviderFailure({ cause: refused, class: "provider_error" }).message,
        new ClaudeBackgroundWorkBlocksQueryReplacementError().message,
      );
      assert.lengthOf(processQueues, 1);

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: settledTurn.providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* switchTurn("attempt-claude-model-change-running-subagent-c");
      assert.lengthOf(processQueues, 2);

      yield* Queue.offer(
        processQueues[1]!,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000903",
          result: "Switched model.",
        }),
      );
      yield* changes.until(() => terminals().length === 2);
      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread: { ...providerThread, status: "active" },
          now,
          attemptId: RunAttemptId.make("attempt-claude-model-change-running-subagent-d"),
          text: "Switch back.",
          attachments: [],
          providerTurnOrdinal: 3,
        }),
      );
      assert.lengthOf(processQueues, 3);
    }).pipe(provideAdapterTestServices),
  );

  it.effect(
    "keeps the process and its roster when a model change meets a running background shell",
    () =>
      Effect.gen(function* () {
        const changes = yield* makeChangeSignal;
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-v2-replace-open-fail-",
        });
        let openCount = 0;
        const processQueues: Array<Queue.Queue<SDKMessage>> = [];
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
          queryRunner: makeStubClaudeQueryRunner({
            allocateSessionId: Effect.succeed(WAKE_NATIVE_SESSION),
            open: () => {
              openCount += 1;
              if (openCount === 2) {
                return Effect.fail(
                  new ClaudeAgentSdkQueryRunnerError({
                    method: "open",
                    cause: "forced replacement open failure",
                  }),
                );
              }
              return Effect.gen(function* () {
                const sdkMessages = yield* Queue.unbounded<SDKMessage>();
                processQueues.push(sdkMessages);
                return makeStubClaudeQuery({
                  messages: Stream.fromQueue(sdkMessages),
                  close: Queue.shutdown(sdkMessages),
                });
              });
            },
          }),
        });
        const threadId = ThreadId.make("thread-claude-replace-open-fail");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-replace-open-fail"),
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
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die("Claude adapter runtime must expose hasPendingBackgroundWork.");
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const now = yield* DateTime.now;

        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-replace-open-fail-a"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        assert.equal(processQueues.length, 1);
        yield* Queue.offer(processQueues[0]!, wakeTaskStarted);
        yield* Queue.offer(processQueues[0]!, turnOneResult);
        yield* changes.until(() => events.some((event) => event.type === "turn.terminal"));
        assert.isTrue(yield* hasPendingBackgroundWork);

        const alternateModel = CLAUDE_TEST_RESTART_MODEL_SELECTION;
        const failedStart = yield* runtime
          .startTurn(
            makeClaudeTestTurnInput({
              threadId,
              providerThread: { ...providerThread, status: "active" },
              now,
              attemptId: RunAttemptId.make("attempt-claude-replace-open-fail-b"),
              text: "Replace process but fail open.",
              attachments: [],
              providerTurnOrdinal: 2,
              modelSelection: alternateModel,
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(failedStart));
        assert.equal(openCount, 1);
        assert.isTrue(yield* hasPendingBackgroundWork);
      }).pipe(provideAdapterTestServices),
  );
});

describe("ClaudeAdapterV2 maxConcurrentDelegatedSessions", () => {
  const decodeSettings = Schema.decodeUnknownExit(ClaudeSettings);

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
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-v2-admission-limit-",
      });
      const makeAdapter = (maxConcurrentDelegatedSessions?: number) =>
        ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
          settings: {
            ...DEFAULT_CLAUDE_SETTINGS,
            ...(maxConcurrentDelegatedSessions === undefined
              ? {}
              : { maxConcurrentDelegatedSessions }),
          },
          environment: {},
          attachmentsDir,
          fileSystem,
          path,
          random,
          idAllocator,
          continuationRequests: { offer: () => Effect.void },
          queryRunner: makeStubClaudeQueryRunner({
            allocateSessionId: Effect.die("unused"),
            open: () => Effect.die("unused"),
          }),
        });

      assert.equal((yield* makeAdapter()).maxConcurrentDelegatedSessions, 32);
      assert.equal((yield* makeAdapter(64)).maxConcurrentDelegatedSessions, 64);
    }).pipe(provideAdapterTestServices),
  );
});

describe("ClaudeAdapterV2 launch argument permissions", () => {
  type PolicyInput = Parameters<typeof ProviderAdapter.ProviderAdapterV2RuntimePolicy.make>[0];
  const optionsWith = (
    launchArgs: string,
    policy: Partial<PolicyInput>,
    availability?: { readonly bypassDisabled: boolean; readonly autoDisabled: boolean },
  ) => {
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: "/workspace",
      ...policy,
    });
    const { permissionMode, tools, allowedTools } = claudeRuntimeQueryPolicyForRuntimePolicy(
      runtimePolicy,
      availability,
    );
    return makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-launch-permissions",
      resume: false,
      cwd: "/workspace",
      permissionMode,
      ...(tools === undefined ? {} : { tools }),
      ...(allowedTools === undefined ? {} : { allowedTools }),
      settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs },
      launchArgPermissionLimits: { runtimePolicy, availability },
    });
  };
  const readOnly = {
    type: "readOnly",
    access: { type: "fullAccess" },
    networkAccess: false,
  } as const;
  const bypass = "--dangerously-skip-permissions";

  it.each([
    [bypass, { maxRuntimeMode: "approval-required" }, "default"],
    ["--permission-mode bypassPermissions", { maxRuntimeMode: "approval-required" }, "default"],
    ["--permission-mode acceptEdits", { maxRuntimeMode: "approval-required" }, "default"],
    ["--permission-mode auto", { maxRuntimeMode: "auto-accept-edits" }, "acceptEdits"],
    [bypass, { maxRuntimeMode: "auto" }, "auto"],
    ["--permission-mode futureMode", { maxRuntimeMode: "auto" }, "default"],
    [bypass, { interactionMode: "plan" }, "plan"],
    ["--permission-mode acceptEdits", { interactionMode: "plan" }, "plan"],
    [bypass, { approvalPolicy: "never", sandboxPolicy: readOnly }, "dontAsk"],
    // Within the ceiling, a personal default keeps working.
    [bypass, {}, "bypassPermissions"],
    [bypass, { maxRuntimeMode: "full-access" }, "bypassPermissions"],
    ["--permission-mode acceptEdits", { maxRuntimeMode: "auto-accept-edits" }, "acceptEdits"],
    ["--permission-mode plan", { maxRuntimeMode: "approval-required" }, "plan"],
  ] as const)("runs %s under %o as %s", (launchArgs, policy, expected) => {
    const options = optionsWith(launchArgs, policy);
    assert.equal(options.permissionMode, expected);
    assert.notProperty(options.extraArgs ?? {}, "permission-mode");
    assert.notProperty(options.extraArgs ?? {}, "dangerously-skip-permissions");
  });

  it.each([
    [{ bypassDisabled: true, autoDisabled: false }, "auto"],
    [{ bypassDisabled: true, autoDisabled: true }, "default"],
  ] as const)("lowers a bypass Claude's settings turn off: %o", (availability, expected) => {
    assert.equal(optionsWith(bypass, {}, availability).permissionMode, expected);
  });

  it.each([
    ["--allowedTools Bash", "allowedTools"],
    ["--allowed-tools Bash", "allowed-tools"],
    ["--allow-dangerously-skip-permissions", "allow-dangerously-skip-permissions"],
    ["--permission-prompt-tool mcp__x__allow", "permission-prompt-tool"],
  ])("sends %s only from an unrestricted thread", (launchArgs, flag) => {
    assert.property(optionsWith(launchArgs, {}).extraArgs ?? {}, flag);
    for (const policy of [
      { maxRuntimeMode: "approval-required" },
      { interactionMode: "plan" },
      { sandboxPolicy: readOnly },
    ] as const) {
      const extraArgs = optionsWith(`${launchArgs} --verbose`, policy).extraArgs ?? {};
      assert.notProperty(extraArgs, flag);
      assert.property(extraArgs, "verbose");
    }
  });

  it.effect("replaces the live process when a new ceiling lowers its launch arguments", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        freshQueueOnReopen: true,
        settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs: "--permission-mode acceptEdits" },
      });
      const startTurn = Effect.fnUntraced(function* (
        ordinal: number,
        policy: Partial<PolicyInput>,
      ) {
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-launch-ceiling-${ordinal}`),
            text: "Edit the file.",
            attachments: [],
            providerTurnOrdinal: ordinal,
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
              ...policy,
            }),
          }),
        );
      });
      yield* startTurn(1, {});
      assert.equal(harness.getOpenedOptions()?.permissionMode, "acceptEdits");
      yield* harness.offerAndWait(turnOneResult);
      yield* Queue.take(harness.terminalReceipts);

      yield* startTurn(2, { maxRuntimeMode: "approval-required" });
      assert.lengthOf(harness.processQueues, 2);
      assert.equal(harness.getOpenedOptions()?.permissionMode, "default");
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );
});
