import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ClaudeSettings, ProviderInstanceId } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { createModelSelection } from "@hobotnica/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { processProbeSource } from "../testUtils/processProbe.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_COLLIDING_ALIAS,
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import { makeClaudeCodeModelRoutes } from "../provider/ClaudeCodeModelRoutes.ts";
import { scopeClaudeModelCatalog } from "../provider/ClaudeModelCatalog.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { sanitizeThreadTitle } from "@hobotnica/provider-core/server/textGenerationUtils";
import {
  claudeCliFailureDetail,
  claudeTextGenerationArgs,
  decodeClaudeTextGenerationOutput,
  isImagesUnsupportedFailure,
  makeClaudeTextGeneration,
  planClaudeTextGeneration,
  shouldSkipNoImageRetry,
} from "./ClaudeTextGeneration.ts";
import { compileClaudeModelSelection } from "../claudeModelOptions.ts";
import { writeFakeCli } from "@hobotnica/provider-testing/fakeCli";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const claudeArgsText = (input: Partial<Parameters<typeof claudeTextGenerationArgs>[0]> = {}) =>
  claudeTextGenerationArgs({
    streamJson: false,
    jsonSchema: "{}",
    apiModelId: SYNTHETIC_CLAUDE_STANDARD_MODEL,
    cliEffort: undefined,
    settingsJson: "{}",
    noSessionPersistence: true,
    managedMcpConfig: false,
    ...input,
  }).join(" ");

const layerClaudeTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-claude-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

// The stub behaviour lives in Node so the same implementation runs on Windows,
// where a shebang file is not executable and would fall through to the real
// Claude CLI on PATH; `writeFakeCli` picks the launcher shape per host.
function makeFakeClaudeBinary(dir: string, lifecyclePort?: number) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const binDir = path.join(dir, "bin");
    const fixturePath = yield* path.fromFileUrl(
      new URL("./testing/ClaudeTextGeneration.fixture.mjs", import.meta.url),
    );
    const source = yield* fs.readFileString(fixturePath);
    writeFakeCli({
      directory: binDir,
      name: "claude",
      platform,
      source:
        lifecyclePort === undefined
          ? source
          : `process.on("SIGTERM", () => {}); ${processProbeSource(lifecyclePort)}`,
    });
    return binDir;
  });
}

function withFakeClaudeEnv<A, E, R>(
  input: {
    output: string;
    rejectsNoSessionPersistence?: boolean;
    lifecyclePort?: number;
    exitCode?: number;
    stderr?: string;
    argsMustContain?: string;
    argsMustNotContain?: string;
    stdinMustContain?: string;
    imageRejection?: string;
    imageAttemptLog?: string;
    configDirMustBe?: string;
    cwdMustNotBe?: string;
    claudeConfig?: Partial<ClaudeSettings>;
    cachedRoute?: string;
    padding?: number;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-text-" });
    const binDir = yield* makeFakeClaudeBinary(tempDir, input.lifecyclePort);
    const pathDelimiter = (yield* HostProcess.isWindows) ? ";" : ":";
    const hostEnv = yield* HostProcess.Environment;
    const fakeClaudeEnv: Record<string, string | undefined> = {
      T3_FAKE_CLAUDE_OUTPUT: input.output,
      T3_FAKE_CLAUDE_PADDING: String(input.padding ?? 0),
      T3_FAKE_CLAUDE_REJECTS_NO_SESSION_PERSISTENCE: input.rejectsNoSessionPersistence
        ? "1"
        : undefined,
      T3_FAKE_CLAUDE_EXIT_CODE: input.exitCode === undefined ? undefined : String(input.exitCode),
      T3_FAKE_CLAUDE_STDERR: input.stderr,
      T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN: input.argsMustContain,
      T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN: input.argsMustNotContain,
      T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN: input.stdinMustContain,
      T3_FAKE_CLAUDE_IMAGE_REJECTION: input.imageRejection,
      T3_FAKE_CLAUDE_IMAGE_ATTEMPT_LOG: input.imageAttemptLog,
      T3_FAKE_CLAUDE_CWD_MUST_NOT_BE: input.cwdMustNotBe,
      T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE: input.configDirMustBe,
    };
    const environment: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(hostEnv).filter(([name]) => !name.startsWith("T3_FAKE_CLAUDE_")),
      ),
      ...Object.fromEntries(
        Object.entries(fakeClaudeEnv).filter(([, value]) => value !== undefined),
      ),
      PATH: `${binDir}${pathDelimiter}${hostEnv.PATH ?? ""}`,
    };

    const config = decodeClaudeSettings(input.claudeConfig ?? {});
    const routes = yield* makeClaudeCodeModelRoutes(() => Effect.succeed("default"), tempDir);
    if (input.cachedRoute) {
      yield* routes.record([
        {
          value: input.cachedRoute,
          resolvedModel: `us.anthropic.${SYNTHETIC_CLAUDE_STANDARD_MODEL}-v1`,
        },
      ]);
    }
    yield* routes.settle;
    const textGeneration = yield* makeClaudeTextGeneration(
      config,
      environment,
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
      routes.route,
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

it.layer(layerClaudeTextGenerationTest)("ClaudeTextGeneration", (it) => {
  it.effect(
    "keeps canonical built-in capabilities when a custom model collides with its alias",
    () =>
      Effect.gen(function* () {
        const catalog = scopeClaudeModelCatalog(SYNTHETIC_CLAUDE_MODEL_CATALOG, [
          SYNTHETIC_CLAUDE_COLLIDING_ALIAS,
        ]);
        const planned = planClaudeTextGeneration({
          catalog,
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            SYNTHETIC_CLAUDE_CAPABLE_MODEL,
            [
              { id: "effort", value: "max" },
              { id: "fastMode", value: true },
            ],
          ),
          launchArgSettings: undefined,
        });
        const args = claudeArgsText({
          apiModelId: planned.apiModelId,
          cliEffort: planned.cliEffort,
          settingsJson: JSON.stringify(planned.settings),
        });
        expect(args).toContain(
          `--model ${SYNTHETIC_CLAUDE_CAPABLE_MODEL}[expanded] --effort max --settings {"disableAllHooks":true,"fastMode":true}`,
        );
        const generated = yield* decodeClaudeTextGenerationOutput({
          operation: "generatePrContent",
          outputSchema: Schema.Struct({ title: Schema.String, body: Schema.String }),
          rawStdout: JSON.stringify({
            structured_output: {
              title: "Improve orchestration flow",
              body: "Body",
            },
          }),
        });
        expect(generated.title).toBe("Improve orchestration flow");
      }),
  );

  it.effect(
    "generates thread titles outside the project with tools, skills, and hooks disabled",
    () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title:
                '  "Reconnect failures after restart because the session state does not recover"  ',
            },
          }),
          cwdMustNotBe: process.cwd(),
          stdinMustContain: "/call-script",
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "/call-script",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(
              sanitizeThreadTitle(
                '"Reconnect failures after restart because the session state does not recover"',
              ),
            );
          }),
      ),
  );

  it.effect("sends thread title instructions to the provider prompt", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Reconnect failures" } }),
        stdinMustContain: "Title instructions from the user:\nUse two to four words.",
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Investigate reconnect failures",
          instructions: "Use two to four words.",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
          },
        }),
    ),
  );

  it.effect("sends image attachments to Claude, not only their metadata", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { branch: "fix/login-button" } }),
        stdinMustContain: Buffer.from("hello").toString("base64"),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { attachmentsDir } = yield* ServerConfig.ServerConfig;
          const attachmentId = "thread-1-claude-attachment";
          const imagePath = path.join(attachmentsDir, `${attachmentId}.png`);
          yield* fs.makeDirectory(attachmentsDir, { recursive: true });
          yield* fs.writeFile(imagePath, Buffer.from("hello"));

          yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "fix this",
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "screen.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            })
            .pipe(Effect.ensuring(fs.remove(imagePath).pipe(Effect.ignore)));
        }),
    ),
  );

  it.effect.each([
    // A model that cannot take images is remembered, so later calls go straight to text only.
    { rejection: "Image inputs are not supported by this model", imageAttempts: 1 },
    // A rejection of this request's images says nothing about the model.
    {
      rejection:
        "At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels",
      imageAttempts: 2,
    },
  ])("still generates text when images are rejected: $rejection", ({ rejection, imageAttempts }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const logDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-image-log-" });
      const imageAttemptLog = path.join(logDir, "image-attempts.log");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { branch: "fix/login-button" } }),
          imageRejection: rejection,
          imageAttemptLog,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const { attachmentsDir } = yield* ServerConfig.ServerConfig;
            const attachmentId = "thread-1-claude-text-only-attachment";
            const imagePath = path.join(attachmentsDir, `${attachmentId}.png`);
            yield* fs.makeDirectory(attachmentsDir, { recursive: true });
            yield* fs.writeFile(imagePath, Buffer.from("hello"));
            const generate = textGeneration.generateBranchName({
              cwd: process.cwd(),
              message: "fix this",
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "screen.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            const [first, second] = yield* Effect.all([generate, generate]).pipe(
              Effect.ensuring(fs.remove(imagePath).pipe(Effect.ignore)),
            );

            expect(first.branch).toBe("fix/login-button");
            expect(second.branch).toBe("fix/login-button");
            const attempts = yield* fs.readFileString(imageAttemptLog);
            expect(attempts.trim().split("\n")).toHaveLength(imageAttempts);
          }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("runs Claude text generation with the configured CLAUDE_CONFIG_DIR", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeConfigDir = path.join(process.cwd(), ".claude-work-test");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Use Claude home",
            },
          }),
          configDirMustBe: claudeConfigDir,
          claudeConfig: { homePath: claudeConfigDir },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "thread title",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(sanitizeThreadTitle("Use Claude home"));
          }),
      );
    }),
  );

  it.effect("passes --settings from the instance launch args to Claude text generation", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Use instance settings" } }),
        cachedRoute: "cached-bedrock-alias",
        argsMustNotContain: "cached-bedrock-alias",
        claudeConfig: {
          launchArgs: `--settings '{"env":{"ANTHROPIC_VERTEX_PROJECT_ID":"vertex-project-a"}}'`,
        },
        argsMustContain: `"env":{"ANTHROPIC_VERTEX_PROJECT_ID":"vertex-project-a"}`,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Use instance settings",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe(sanitizeThreadTitle("Use instance settings"));
        }),
    ),
  );

  it.effect("rejects oversized Claude stdout even when it starts with valid JSON", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Too big" } }),
        padding: 8 * 1024 * 1024,
      },
      (generator) =>
        Effect.gen(function* () {
          const error = yield* generator
            .generateThreadTitle({
              cwd: ".",
              message: "Fix this",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            })
            .pipe(Effect.flip);
          expect(error.detail).toContain("exceeded");
        }),
    ),
  );

  it.effect("retries without --no-session-persistence when the Claude CLI rejects it", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Reconnect failures" } }),
        rejectsNoSessionPersistence: true,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Investigate reconnect failures",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("Reconnect failures");
        }),
    ),
  );

  it.effect.each([
    { verbose: false, label: "normal" },
    { verbose: true, label: "verbose" },
  ])("unwraps a JSON title in $label Claude output", ({ verbose }) => {
    const result = {
      type: "result",
      structured_output: { title: '{"title": "Refresh ev-stg APP ASG instances"}' },
    };
    return withFakeClaudeEnv(
      { output: JSON.stringify(verbose ? [result] : result) },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Refresh ev-stg APP ASG instances",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("Refresh ev-stg APP ASG instances");
        }),
    );
  });

  it.effect.each([
    { previousTitle: undefined, label: "generating" },
    { previousTitle: "Old thread title", label: "regenerating" },
  ])("reads the result from verbose Claude output when $label a title", ({ previousTitle }) =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify([
          { type: "system", subtype: "init" },
          { type: "assistant", message: { content: [] } },
          { type: "user", message: { content: [] } },
          { type: "rate_limit_event" },
          {
            type: "result",
            subtype: "success",
            result: '{"title":"Refresh ev-stg APP ASG Instances"}',
            structured_output: { title: "Refresh ev-stg APP ASG Instances" },
          },
        ]),
        ...(previousTitle !== undefined ? { stdinMustContain: previousTitle } : {}),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Refresh ev-stg APP ASG instances",
            previousTitle,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("Refresh ev-stg APP ASG Instances");
        }),
    ),
  );

  it.effect.each([
    ["empty message array", []],
    ["missing result", [{ type: "assistant", structured_output: { title: "Not a result" } }]],
    ["invalid title", [{ type: "result", structured_output: { title: 42 } }]],
    [
      "final result without structured output",
      [
        { type: "result", structured_output: { title: "Earlier result" } },
        { type: "result", subtype: "error_max_structured_output_retries" },
      ],
    ],
  ] as const)("rejects verbose Claude output with %s", ([, output]) =>
    Effect.gen(function* () {
      const error = yield* decodeClaudeTextGenerationOutput({
        operation: "generateThreadTitle",
        outputSchema: Schema.Struct({ title: Schema.String }),
        rawStdout: JSON.stringify(output),
      }).pipe(Effect.flip);
      expect(error._tag).toBe("TextGenerationError");
    }),
  );

  const apiError = "API Error: 400 Model blocked by guardrail: 4 endpoints excluded";
  const wrapperNotice = "Using the OpenRouter credential from the global credential file.";
  const structuredOutputError = "Failed to provide valid structured output after 5 attempts";
  const structuredOutputFailure = {
    type: "result",
    subtype: "error_max_structured_output_retries",
    is_error: true,
    errors: [structuredOutputError],
  };
  it.effect.each([
    [
      "the errors list of a result with no result text",
      JSON.stringify(structuredOutputFailure),
      structuredOutputError,
    ],
    [
      "the errors list from verbose output",
      JSON.stringify([{ type: "system", subtype: "init" }, structuredOutputFailure]),
      structuredOutputError,
    ],
    [
      "the errors list without CLI telemetry",
      JSON.stringify({
        ...structuredOutputFailure,
        subtype: "error_during_execution",
        errors: ["[ede_diagnostic] result_type=user last_content_type=n/a", apiError],
      }),
      apiError,
    ],
    [
      "the stdout error over a stderr notice",
      JSON.stringify({ is_error: true, api_error_status: 400, result: apiError }),
      apiError,
    ],
    [
      "the verbose stdout error over a stderr notice",
      JSON.stringify([
        { type: "system", subtype: "init" },
        { type: "result", is_error: true, result: apiError },
        { type: "result", is_error: true, result: " " },
      ]),
      apiError,
    ],
    ["stderr when stdout has no error", "not json", wrapperNotice],
    [
      "a stdout error naming --no-session-persistence without retrying",
      JSON.stringify({
        is_error: true,
        result: "error: unknown option '--no-session-persistence'",
      }),
      "error: unknown option '--no-session-persistence'",
    ],
  ] as const)("reports %s when the Claude CLI fails", ([, output, expected]) =>
    Effect.sync(() => {
      expect(claudeCliFailureDetail(output, wrapperNotice, 1)).toBe(
        `Claude CLI command failed: ${expected}`,
      );
    }),
  );

  it.effect("does not report the raw result JSON when a failed run writes nothing to stderr", () =>
    Effect.sync(() => {
      expect(claudeCliFailureDetail(JSON.stringify(structuredOutputFailure), "", 1)).toBe(
        `Claude CLI command failed: ${structuredOutputError}`,
      );
    }),
  );

  it.effect(
    "delegates planClaudeTextGeneration to compileClaudeModelSelection (fastMode: false, custom models, pinnedAlias)",
    () =>
      Effect.sync(() => {
        const catalog = scopeClaudeModelCatalog(SYNTHETIC_CLAUDE_MODEL_CATALOG, [
          { slug: "opus", name: "Custom Opus" },
        ]);
        const fastFalseSelection = createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          SYNTHETIC_CLAUDE_CAPABLE_MODEL,
          [{ id: "fastMode", value: false }],
        );
        const fastFalsePlanned = planClaudeTextGeneration({
          catalog,
          modelSelection: fastFalseSelection,
          launchArgSettings: { fastMode: true } as never,
        });
        expect(fastFalsePlanned.settings.fastMode).toBe(false);
        expect(fastFalsePlanned.apiModelId).toBe(
          compileClaudeModelSelection(fastFalseSelection, catalog).apiModelId,
        );

        const customSelection = createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "custom-gateway-model",
          [
            { id: "fastMode", value: true },
            { id: "thinking", value: false },
          ],
        );
        const customPlanned = planClaudeTextGeneration({
          catalog,
          modelSelection: customSelection,
          launchArgSettings: undefined,
        });
        expect(customPlanned.settings).toMatchObject({
          disableAllHooks: true,
          fastMode: true,
          alwaysThinkingEnabled: false,
        });

        const pinnedSelection = createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "opus",
          [],
        );
        const pinnedPlanned = planClaudeTextGeneration({
          catalog,
          modelSelection: pinnedSelection,
          launchArgSettings: undefined,
        });
        expect(pinnedPlanned.pinnedAlias).toBe("opus");
      }),
  );

  it.effect("cleans transcripts at low effort without thinking unless the user chose either", () =>
    Effect.sync(() => {
      const plan = (
        operation: "cleanTranscript" | "generateThreadTitle",
        options: NonNullable<Parameters<typeof createModelSelection>[2]>,
        model = SYNTHETIC_CLAUDE_CAPABLE_MODEL,
      ) => {
        const { cliEffort, settings } = planClaudeTextGeneration({
          operation,
          catalog: SYNTHETIC_CLAUDE_MODEL_CATALOG,
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            model,
            options,
          ),
          launchArgSettings: { alwaysThinkingEnabled: true },
        });
        return [cliEffort, settings.alwaysThinkingEnabled];
      };
      expect(plan("cleanTranscript", [])).toEqual(["low", false]);
      expect(plan("cleanTranscript", [{ id: "fastMode", value: true }])).toEqual(["low", false]);
      expect(plan("cleanTranscript", [], "custom-gateway-model")).toEqual(["low", false]);
      // A model without effort levels is not sent one.
      expect(plan("cleanTranscript", [], "claude-synthetic-thinking")).toEqual([undefined, false]);
      expect(plan("cleanTranscript", [{ id: "effort", value: "max" }])).toEqual(["max", true]);
      expect(
        plan("cleanTranscript", [{ id: "thinking", value: true }], "claude-synthetic-thinking"),
      ).toEqual([undefined, true]);
      expect(plan("generateThreadTitle", [])).toEqual(["high", true]);
    }),
  );

  it.effect("passes the low-effort cleanup defaults and full instructions to the Claude CLI", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { text: "Hello there." } }),
        argsMustContain:
          '--effort low --settings {"disableAllHooks":true,"alwaysThinkingEnabled":false}',
        stdinMustContain: "Edit the transcript only.",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const cleaned = yield* textGeneration.cleanTranscript({
            cwd: process.cwd(),
            transcript: "um hello there",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });
          expect(cleaned).toEqual({ text: "Hello there." });
        }),
    ),
  );

  it.effect("checks image-unsupported failures in linear time without ReDoS", () =>
    Effect.sync(() => {
      const longLine = "image ".repeat(40_000);
      expect(isImagesUnsupportedFailure(longLine, "")).toBe(false);
      expect(isImagesUnsupportedFailure("", "Model says image inputs are unsupported here")).toBe(
        true,
      );
      expect(shouldSkipNoImageRetry("", "API Error: 429 Too Many Requests")).toBe(true);
      expect(shouldSkipNoImageRetry("", "HTTP 401 unauthorized")).toBe(true);
      expect(shouldSkipNoImageRetry("", "API Error: 503 service unavailable")).toBe(true);
      expect(shouldSkipNoImageRetry("", "Image inputs are not supported by this model")).toBe(
        false,
      );
    }),
  );

  it.effect("skips no-image retry on recognized 429/401/5xx failures", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const logDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-skip-retry-" });
      const imageAttemptLog = path.join(logDir, "image-attempts.log");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { branch: "should-not-retry" } }),
          imageRejection: "API Error: 429 rate_limit_error",
          imageAttemptLog,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const { attachmentsDir } = yield* ServerConfig.ServerConfig;
            const attachmentId = "thread-1-claude-429-attachment";
            const imagePath = path.join(attachmentsDir, `${attachmentId}.png`);
            yield* fs.makeDirectory(attachmentsDir, { recursive: true });
            yield* fs.writeFile(imagePath, Buffer.from("hello"));
            const error = yield* textGeneration
              .generateBranchName({
                cwd: process.cwd(),
                message: "fix this",
                attachments: [
                  {
                    type: "image",
                    id: attachmentId,
                    name: "screen.png",
                    mimeType: "image/png",
                    sizeBytes: 5,
                  },
                ],
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
                },
              })
              .pipe(Effect.flip, Effect.ensuring(fs.remove(imagePath).pipe(Effect.ignore)));
            expect(error.detail).toContain("429");
            const attempts = yield* fs.readFileString(imageAttemptLog);
            expect(attempts.trim().split("\n")).toHaveLength(1);
          }),
      );
    }).pipe(Effect.scoped),
  );
});
