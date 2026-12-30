import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import {
  type ClaudeSettings,
  type ModelSelection,
  TextGenerationError,
} from "@hobotnica/contracts";
import { resolveSpawnCommand } from "@hobotnica/shared/shell";

import * as TextGenerationOperations from "@hobotnica/provider-core/server/textGenerationOperations";
import {
  normalizeCliError,
  toJsonSchemaObject,
} from "@hobotnica/provider-core/server/textGenerationUtils";
import { compileClaudeModelSelection } from "../claudeModelOptions.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  type ClaudeModelCatalog,
  scopeClaudeModelCatalog,
} from "../provider/ClaudeModelCatalog.ts";
import {
  hasClaudeManagedMcpConfig,
  makeClaudeEnvironment,
} from "../provider/Drivers/ClaudeHome.ts";
import { readClaudeLaunchArgSettings } from "../orchestration-v2/Adapters/claudeRuntimePolicy.ts";
import { collectCliDiagnostic, collectCliOutput, diagnosticTail } from "./cliOutput.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";

const CLAUDE_TIMEOUT_MS = 180_000;

const NO_SESSION_PERSISTENCE = "--no-session-persistence";
// Claude Code before 2.0.63 exits with this on stderr; those runs retry without the flag.
const NO_SESSION_PERSISTENCE_REJECTED = `error: unknown option '${NO_SESSION_PERSISTENCE}'`;
// Only a rejection of images as such marks a model text-only, not a size or count limit.
const IMAGE_WORD = /image/i;
const UNSUPPORTED_WORD = /(?:not support|unsupported)/i;
const TRANSIENT_OR_AUTH_FAILURE =
  /\b(?:http\s*|status(?:\s+code)?\s*[:=]?\s*|api\s+error\s*[:=]?\s*|error\s+)(?:401|403|429|500|502|503|504|529)\b|\b(?:authentication_error|permission_error|rate_limit_error|overloaded_error|too many requests|rate limit(?:ed| exceeded)?|invalid x-api-key|invalid api key|unauthorized|service unavailable|internal server error|bad gateway|gateway timeout)\b/i;

export function isImagesUnsupportedFailure(stdout: string, stderr: string): boolean {
  const detail = `${claudeErrorResult(stdout) ?? diagnosticTail(stdout)}\n${diagnosticTail(stderr)}`;
  return detail.split(/\r?\n/).some((line) => IMAGE_WORD.test(line) && UNSUPPORTED_WORD.test(line));
}

export function shouldSkipNoImageRetry(stdout: string, stderr: string): boolean {
  const detail = `${claudeErrorResult(stdout) ?? diagnosticTail(stdout)}\n${diagnosticTail(stderr)}`;
  return TRANSIENT_OR_AUTH_FAILURE.test(detail);
}

const ClaudeOutputEnvelope = Schema.Struct({
  structured_output: Schema.Unknown,
});
const ClaudeOutputMessage = Schema.Struct({
  type: Schema.String,
  structured_output: Schema.optionalKey(Schema.Unknown),
});
const isClaudeOutputEnvelope = Schema.is(ClaudeOutputEnvelope);

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeOutput = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([ClaudeOutputEnvelope, Schema.Array(ClaudeOutputMessage)])),
);

// Only `success` results carry `result`; error subtypes such as
// error_max_structured_output_retries report through `errors` instead.
const ClaudeErrorResult = Schema.Struct({
  is_error: Schema.Literal(true),
  result: Schema.optionalKey(Schema.String),
  errors: Schema.optionalKey(Schema.Array(Schema.String)),
});
const isClaudeErrorResult = Schema.is(ClaudeErrorResult);
const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

// Claude reports JSON errors on stdout; stderr may contain only wrapper notices.
export function claudeErrorResult(stdout: string): string | undefined {
  const output = Option.getOrUndefined(decodeJsonOption(stdout));
  const messages: ReadonlyArray<unknown> = Array.isArray(output) ? output : [output];
  return messages
    .filter(isClaudeErrorResult)
    .map((message) =>
      (
        message.result ??
        // error_during_execution mixes CLI telemetry into the list.
        message.errors?.filter((error) => !error.startsWith("[ede_diagnostic]")).join("\n") ??
        ""
      ).trim(),
    )
    .findLast((result) => result.length > 0);
}

export const claudeCliFailureDetail = (
  stdout: string,
  stderr: string,
  exitCode: number,
): string => {
  const stderrDetail = stderr.trim();
  const stdoutDetail = stdout.trim();
  const detail =
    claudeErrorResult(stdoutDetail) ?? (stderrDetail.length > 0 ? stderrDetail : stdoutDetail);
  return detail.length > 0
    ? `Claude CLI command failed: ${diagnosticTail(detail)}`
    : `Claude CLI command failed with code ${exitCode}.`;
};

const CLAUDE_REASONING_OPTIONS: ReadonlySet<string> = new Set(["effort", "thinking", "ultracode"]);

export const planClaudeTextGeneration = (input: {
  readonly operation?: TextGenerationOperations.Operation;
  readonly catalog: ClaudeModelCatalog;
  readonly modelSelection: ModelSelection;
  readonly launchArgSettings: ClaudeSdkSettings | undefined;
}) => {
  const options = input.modelSelection.options ?? [];
  // Someone is waiting on the cleaned dictation, and light edits gain nothing from thinking.
  const skipReasoning =
    input.operation === "cleanTranscript" &&
    !options.some(({ id }) => CLAUDE_REASONING_OPTIONS.has(id));
  const compiled = compileClaudeModelSelection(
    skipReasoning
      ? { ...input.modelSelection, options: [...options, { id: "effort", value: "low" }] }
      : input.modelSelection,
    input.catalog,
  );
  const settings = {
    ...input.launchArgSettings,
    disableAllHooks: true,
    ...compiled.settings,
    ...(skipReasoning ? { alwaysThinkingEnabled: false } : {}),
  };
  return {
    apiModelId: compiled.apiModelId,
    cliEffort: compiled.effort,
    settings,
    pinnedAlias: compiled.pinnedAlias,
  };
};

export const claudeTextGenerationArgs = (input: {
  readonly streamJson: boolean;
  readonly jsonSchema: string;
  readonly apiModelId: string;
  readonly cliEffort: string | undefined;
  readonly settingsJson: string;
  readonly noSessionPersistence: boolean;
  readonly managedMcpConfig: boolean;
}): ReadonlyArray<string> => [
  "-p",
  ...(input.streamJson
    ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
    : ["--output-format", "json"]),
  "--json-schema",
  input.jsonSchema,
  "--model",
  input.apiModelId,
  ...(input.cliEffort ? ["--effort", input.cliEffort] : []),
  "--settings",
  input.settingsJson,
  "--tools",
  "",
  "--disable-slash-commands",
  ...(input.noSessionPersistence ? [NO_SESSION_PERSISTENCE] : []),
  // managed-mcp.json already isolates servers and makes Claude reject this flag.
  ...(input.managedMcpConfig ? [] : ["--strict-mcp-config"]),
  "--permission-mode",
  "dontAsk",
];

export const decodeClaudeTextGenerationOutput = Effect.fn("decodeClaudeTextGenerationOutput")(
  function* <S extends Schema.Top>(input: {
    readonly operation: TextGenerationOperations.Operation;
    readonly outputSchema: S;
    readonly rawStdout: string;
  }): Effect.fn.Return<S["Type"], TextGenerationError, S["DecodingServices"]> {
    const output = yield* decodeClaudeOutput(input.rawStdout).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: "Claude CLI returned unexpected output format.",
              cause,
            }),
          ),
      }),
    );
    const envelope = isClaudeOutputEnvelope(output)
      ? output
      : output.findLast((message) => message.type === "result");
    const decodeOutput = Schema.decodeEffect(input.outputSchema);
    return yield* decodeOutput(envelope?.structured_output).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: "Claude returned invalid structured output.",
              cause,
            }),
          ),
      }),
    );
  },
);

export const makeClaudeTextGeneration = Effect.fn("makeClaudeTextGeneration")(function* (
  claudeSettings: ClaudeSettings,
  environment?: NodeJS.ProcessEnv,
  modelCatalog: Effect.Effect<ClaudeModelCatalog> = Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
  routeModelCatalog: (
    catalog: ClaudeModelCatalog,
    cwd: string,
    launchSettings?: ClaudeSdkSettings,
  ) => Effect.Effect<ClaudeModelCatalog> = Effect.succeed,
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const scopedModelCatalog = modelCatalog.pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, claudeSettings.customModels)),
  );
  // Models that failed with images and then succeeded without them; later runs skip the image attempt.
  const textOnlyModels = new Set<string>();

  const encodeJsonForOperation = (
    operation: TextGenerationOperations.Operation,
    value: unknown,
    detail: string,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail,
            cause,
          }),
      ),
    );

  const readImageBlocks = Effect.fn("readImageBlocks")(function* (
    attachments: TextGenerationOperations.Request<Schema.Top>["attachments"],
  ) {
    const blocks: Array<{
      type: "image";
      source: { type: "base64"; media_type: string; data: string };
    }> = [];
    for (const attachment of attachments ?? []) {
      if (attachment.type !== "image") continue;
      const attachmentPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment,
      });
      if (!attachmentPath) continue;
      const bytes = yield* fileSystem
        .readFile(attachmentPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (!bytes) continue;
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: attachment.mimeType,
          data: Buffer.from(bytes).toString("base64"),
        },
      });
    }
    return blocks;
  });

  const runClaudeJson = Effect.fn("runClaudeJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchema: outputSchemaJson,
    modelSelection,
    attachments,
  }: TextGenerationOperations.Request<S>): Effect.fn.Return<
    S["Type"],
    TextGenerationError,
    S["DecodingServices"] | Scope.Scope
  > {
    const workingDirectory =
      operation === "generateThreadTitle" || operation === "cleanTranscript"
        ? yield* fileSystem
            .makeTempDirectoryScoped({ prefix: "hobotnica-claude-title-" })
            .pipe(
              Effect.mapError((cause) =>
                normalizeCliError(
                  "claude",
                  operation,
                  cause,
                  "Failed to create an isolated working directory",
                ),
              ),
            )
        : cwd;
    const jsonSchemaStr = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
      "Failed to encode structured output schema.",
    );
    const launchArgSettings = yield* readClaudeLaunchArgSettings({
      settings: claudeSettings,
      cwd: operation === "cleanTranscript" ? workingDirectory : cwd,
      fileSystem,
      path,
    }).pipe(
      Effect.mapError(
        (cause) => new TextGenerationError({ operation, detail: cause.message, cause }),
      ),
    );
    const catalog = yield* routeModelCatalog(
      yield* scopedModelCatalog,
      workingDirectory,
      launchArgSettings,
    );
    const { apiModelId, cliEffort, settings, pinnedAlias } = planClaudeTextGeneration({
      operation,
      catalog,
      modelSelection,
      launchArgSettings,
    });
    const commandEnvironment: NodeJS.ProcessEnv =
      pinnedAlias === undefined
        ? claudeEnvironment
        : {
            ...claudeEnvironment,
            [`ANTHROPIC_DEFAULT_${pinnedAlias.toUpperCase()}_MODEL`]: pinnedAlias,
          };
    const settingsJson = yield* encodeJsonForOperation(
      operation,
      settings,
      "Failed to encode Claude CLI settings.",
    );

    // `claude -p` accepts images only as content blocks of a stream-json user message.
    const imageBlocks = textOnlyModels.has(apiModelId) ? [] : yield* readImageBlocks(attachments);
    const imageStdin =
      imageBlocks.length > 0
        ? `${yield* encodeJsonForOperation(
            operation,
            {
              type: "user",
              message: { role: "user", content: [{ type: "text", text: prompt }, ...imageBlocks] },
            },
            "Failed to encode Claude CLI input.",
          )}\n`
        : undefined;

    const runClaudeCommand = Effect.fn("runClaudeJson.runClaudeCommand")(function* (
      noSessionPersistence: boolean,
      withImages: boolean,
    ) {
      const streamJson = withImages && imageStdin !== undefined;
      const stdin = streamJson ? imageStdin : prompt;
      const managedMcpConfig = yield* hasClaudeManagedMcpConfig();
      const spawnCommand = yield* resolveSpawnCommand(
        claudeSettings.binaryPath || "claude",
        claudeTextGenerationArgs({
          streamJson,
          jsonSchema: jsonSchemaStr,
          apiModelId,
          cliEffort,
          settingsJson,
          noSessionPersistence,
          managedMcpConfig,
        }),
        { env: claudeEnvironment },
      );
      const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: commandEnvironment,
        cwd: workingDirectory,
        shell: spawnCommand.shell,
        stdin: {
          stream: Stream.encodeText(Stream.make(stdin)),
        },
        forceKillAfter: "1 second",
      });

      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("claude", operation, cause, "Failed to spawn Claude CLI process"),
          ),
        );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectCliOutput(operation, child.stdout, "Claude CLI output"),
          collectCliDiagnostic("claude", operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("claude", operation, cause, "Failed to read Claude CLI exit code"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      // stream-json prints one message per line and ends with the result message.
      return {
        stdout: streamJson ? (stdout.trim().split("\n").at(-1) ?? "") : stdout,
        stderr,
        exitCode,
      };
    });

    const runClaudeAttempt = (withImages: boolean) =>
      runClaudeCommand(true, withImages).pipe(
        Effect.filterOrElse(
          (result) =>
            result.exitCode === 0 || !result.stderr.includes(NO_SESSION_PERSISTENCE_REJECTED),
          () => runClaudeCommand(false, withImages),
        ),
      );

    const rawStdout = yield* runClaudeAttempt(true).pipe(
      // Text-only models (custom models behind Anthropic-compatible endpoints) reject image blocks.
      // Skip retrying without images on recognized auth, rate-limit, or upstream outage errors.
      Effect.filterOrElse(
        (result) =>
          result.exitCode === 0 ||
          imageStdin === undefined ||
          shouldSkipNoImageRetry(result.stdout, result.stderr),
        (imageResult) =>
          runClaudeAttempt(false).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                if (
                  result.exitCode === 0 &&
                  isImagesUnsupportedFailure(imageResult.stdout, imageResult.stderr)
                ) {
                  textOnlyModels.add(apiModelId);
                }
              }),
            ),
          ),
      ),
      Effect.flatMap(({ stdout, stderr, exitCode }) => {
        if (exitCode === 0) return Effect.succeed(stdout);
        return Effect.fail(
          new TextGenerationError({
            operation,
            detail: claudeCliFailureDetail(stdout, stderr, exitCode),
          }),
        );
      }),
      Effect.scoped,
      Effect.timeoutOption(CLAUDE_TIMEOUT_MS),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({ operation, detail: "Claude CLI request timed out." }),
            ),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
    );

    return yield* decodeClaudeTextGenerationOutput({
      operation,
      outputSchema: outputSchemaJson,
      rawStdout,
    });
  });

  return TextGenerationOperations.fromRunner(
    "ClaudeTextGeneration",
    <S extends Schema.Top>(request: TextGenerationOperations.Request<S>) =>
      Effect.scoped(runClaudeJson(request)),
  );
});
