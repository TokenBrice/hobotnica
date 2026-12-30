import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  type CodexSettings,
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
  type ModelSelection,
  type ServerProviderModel,
  TextGenerationError,
} from "@hobotnica/contracts";
import { resolveSpawnCommand } from "@hobotnica/shared/shell";

import { collectCliDiagnostic, collectCliOutput, MAX_CLI_OUTPUT_BYTES } from "./cliOutput.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { expandHomePath } from "@hobotnica/shared/pathExpansion";
import {
  codexExecLaunchArgs,
  codexMcpListLaunchArgs,
  resolveCodexLaunchArgs,
} from "../provider/codexLaunchArgs.ts";
import { codexAppServerEnvironment } from "../provider/CodexProvider.ts";
import * as TextGenerationOperations from "@hobotnica/provider-core/server/textGenerationOperations";
import {
  normalizeCliError,
  toJsonSchemaObject,
} from "@hobotnica/provider-core/server/textGenerationUtils";
import {
  codexModelFamily,
  getModelSelectionStringOptionValue,
  readCustomModelEntries,
} from "@hobotnica/shared/model";
import { getCodexServiceTierOptionValue } from "../codexModelOptions.ts";
import * as HostProcess from "@hobotnica/shared/HostProcess";

const CODEX_TIMEOUT_MS = 180_000;
const CODEX_MCP_LIST_TIMEOUT_MS = 10_000;
// Plugins/apps add MCP servers; use trailing config overrides because --disable loses to user -c flags.
// Codex also reads the legacy connectors key for apps.
const CODEX_NO_PLUGIN_ARGS = [
  "--config",
  "features.connectors=false",
  "--config",
  "features.plugins=false",
  "--config",
  "features.apps=false",
] as const;
const CodexMcpServers = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String, enabled: Schema.Boolean })),
);
const decodeCodexMcpServers = Schema.decodeEffect(CodexMcpServers);

// mcp_servers={} merges instead of replacing; disable named entries and quote dotted names.
export const codexMcpServersOff = (names: ReadonlyArray<string>): string | null =>
  names.length === 0
    ? null
    : `mcp_servers={${names.map((name) => `${JSON.stringify(name)}={enabled=false}`).join(",")}}`;
// Codex splits -c keys at the first "=" and on every dot, so only those names take a dotted flag.
export const codexMcpServerOffFlags = (names: ReadonlyArray<string>) =>
  names.flatMap((name) =>
    name.includes(".") || name.includes("=")
      ? []
      : ["--config", `mcp_servers.${name}.enabled=false`],
  );

export const codexTextGenerationEnvironment = (
  environment: NodeJS.ProcessEnv,
  codexHome?: string,
): NodeJS.ProcessEnv => ({
  ...codexAppServerEnvironment(environment),
  ...(codexHome ? { CODEX_HOME: codexHome } : {}),
});

export const resolveCodexTextGenerationModel = Effect.fn("resolveCodexTextGenerationModel")(
  function* (input: {
    readonly operation: TextGenerationOperations.Operation;
    readonly modelSelection: ModelSelection;
    readonly models: ReadonlyArray<ServerProviderModel>;
    readonly customModels: CodexSettings["customModels"] | undefined;
  }) {
    const requestedModel = input.modelSelection.model;
    const listed = input.models.filter((candidate) => !candidate.isCustom);
    const exactMatch =
      input.models.find((candidate) => candidate.slug === requestedModel)?.slug ??
      // Managed snapshots omit configured custom models; send those as requested.
      readCustomModelEntries(input.customModels).find((entry) => entry.slug === requestedModel)
        ?.slug;
    if (
      input.operation === "cleanTranscript" &&
      input.models.length > 0 &&
      exactMatch === undefined
    ) {
      return yield* new TextGenerationError({
        operation: input.operation,
        detail: `Pinned Codex model '${requestedModel}' is not available for transcript cleanup.`,
      });
    }
    // An unlisted slug is one this account can't run, e.g. gpt-6-luna on a ChatGPT login.
    const requestedFamily = codexModelFamily(requestedModel);
    const matchedModel =
      exactMatch ??
      listed.find((candidate) => codexModelFamily(candidate.slug) === requestedFamily)?.slug;
    const model =
      matchedModel ??
      listed.find((candidate) => candidate.isDefault)?.slug ??
      listed.find((candidate) => !candidate.isLegacy)?.slug ??
      listed[0]?.slug ??
      requestedModel;
    // The selection's options were chosen for the requested model and may not fit a fallback.
    const fellBack = matchedModel === undefined && model !== requestedModel;
    return { model, fellBack };
  },
);

export const codexTextGenerationReasoningEffort = (input: {
  readonly modelSelection: ModelSelection;
  readonly fellBack: boolean;
}) =>
  (input.fellBack
    ? undefined
    : getModelSelectionStringOptionValue(input.modelSelection, "reasoningEffort")) ??
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT;

export const codexTextGenerationServiceTier = (input: {
  readonly modelSelection: ModelSelection;
  readonly fellBack: boolean;
  readonly managedRuntime: boolean;
}) =>
  input.managedRuntime || input.fellBack
    ? undefined
    : getCodexServiceTierOptionValue(input.modelSelection);

export const codexTextGenerationExecArgs = (input: {
  readonly launchArgs: string | undefined;
  readonly enabledMcpServers: ReadonlyArray<string>;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly serviceTier?: string | undefined;
  readonly schemaPath: string;
  readonly outputPath: string;
  readonly imagePaths: ReadonlyArray<string>;
}): ReadonlyArray<string> => {
  const mcpServersOff = codexMcpServersOff(input.enabledMcpServers);
  const execLaunchArgs = codexExecLaunchArgs(input.launchArgs);
  // A launch-arg mcp_servers={...} table replaces ours and can re-enable dotted names.
  const launchArgsSetMcpTable = execLaunchArgs.some((arg) => /\bmcp_servers\s*=/.test(arg));
  return [
    "exec",
    // Before launch args: a later table would replace servers their -c flags define.
    ...(mcpServersOff ? ["--config", mcpServersOff] : []),
    ...execLaunchArgs,
    // A user's MCP server could act on the text-generation prompt.
    ...CODEX_NO_PLUGIN_ARGS,
    ...(mcpServersOff && launchArgsSetMcpTable ? ["--config", mcpServersOff] : []),
    // After launch args, so a launch arg's enabled=true cannot turn a server back on.
    ...codexMcpServerOffFlags(input.enabledMcpServers),
    "--ephemeral",
    "--skip-git-repo-check",
    "-s",
    "read-only",
    "--model",
    input.model,
    "--config",
    `model_reasoning_effort="${input.reasoningEffort}"`,
    // Current Codex gives hooks precedence over the historical codex_hooks alias.
    "--config",
    "features.codex_hooks=false",
    "--config",
    "features.hooks=false",
    ...(input.serviceTier ? ["--config", `service_tier="${input.serviceTier}"`] : []),
    "--output-schema",
    input.schemaPath,
    "--output-last-message",
    input.outputPath,
    ...input.imagePaths.flatMap((imagePath) => ["--image", imagePath]),
    "-",
  ];
};
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const makeCodexTextGeneration = Effect.fn("makeCodexTextGeneration")(function* (
  codexConfig: CodexSettings,
  environment?: NodeJS.ProcessEnv,
  getModels: Effect.Effect<ReadonlyArray<ServerProviderModel>> = Effect.succeed([]),
  resolveRuntime?: Effect.Effect<
    import("../provider/CodexManagedRuntime.ts").CodexEffectiveRuntime,
    import("@hobotnica/contracts").ProviderSetupError,
    Scope.Scope
  >,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* Effect.service(ServerConfig.ServerConfig);
  const resolvedEnvironment = environment ?? (yield* HostProcess.Environment);

  const encodeJsonForOperation = (
    operation: TextGenerationOperations.Operation,
    value: unknown,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Failed to encode structured output schema.",
            cause,
          }),
      ),
    );

  const materializeImageAttachments = Effect.fn("materializeImageAttachments")(function* (
    attachments: TextGenerationOperations.Request<Schema.Top>["attachments"],
  ) {
    if (!attachments || attachments.length === 0) {
      return [];
    }

    const imagePaths: string[] = [];
    for (const attachment of attachments) {
      if (attachment.type !== "image") {
        continue;
      }

      const resolvedPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment,
      });
      if (!resolvedPath || !path.isAbsolute(resolvedPath)) {
        continue;
      }
      const fileInfo = yield* fileSystem.stat(resolvedPath).pipe(Effect.orElseSucceed(() => null));
      if (!fileInfo || fileInfo.type !== "File") {
        continue;
      }
      imagePaths.push(resolvedPath);
    }
    return imagePaths;
  });

  /** An empty list means Codex has no servers on; a failure means nobody knows, so it never reads as empty. */
  const listEnabledMcpServers = Effect.fn("listEnabledMcpServers")(function* (input: {
    readonly operation: TextGenerationOperations.Operation;
    readonly binary: string;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly launchArgs: ReadonlyArray<string>;
  }) {
    const { operation } = input;
    const listingFailed = (reason: string, cause?: unknown) =>
      new TextGenerationError({
        operation,
        detail: `Codex could not list its MCP servers (${reason}), so nothing was generated. Check that \`codex mcp list --json\` works.`,
        ...(cause === undefined ? {} : { cause }),
      });
    const attempt = Effect.gen(function* () {
      const spawnCommand = yield* resolveSpawnCommand(
        input.binary,
        [...input.launchArgs, ...CODEX_NO_PLUGIN_ARGS, "mcp", "list", "--json"],
        { env: input.env },
      );
      const child = yield* commandSpawner
        .spawn(
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            env: input.env,
            cwd: input.cwd,
            shell: spawnCommand.shell,
            forceKillAfter: "1 second",
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError(
              "codex",
              operation,
              cause,
              listingFailed("the process did not start").detail,
            ),
          ),
        );
      const [stdout, , exitCode] = yield* Effect.all(
        [
          collectCliOutput(operation, child.stdout, "Codex MCP list"),
          child.stderr.pipe(Stream.runDrain),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.mapError((cause) => listingFailed("its output could not be read", cause)));
      if (exitCode !== 0) return yield* listingFailed(`exit code ${exitCode}`);
      const servers = yield* decodeCodexMcpServers(stdout).pipe(
        Effect.mapError((cause) => listingFailed("invalid JSON", cause)),
      );
      return servers.filter((server) => server.enabled).map((server) => server.name);
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: CODEX_MCP_LIST_TIMEOUT_MS,
        orElse: () => Effect.fail(listingFailed("timed out")),
      }),
      Effect.tapError(({ detail }) => Effect.logWarning("codex mcp list failed", { detail })),
    );
    return yield* attempt.pipe(Effect.retry({ times: 1 }));
  });

  const runCodexJson = Effect.fn("runCodexJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchema: outputSchemaJson,
    modelSelection,
    attachments,
  }: TextGenerationOperations.Request<S>): Effect.fn.Return<
    S["Type"],
    TextGenerationError,
    S["DecodingServices"]
  > {
    const imagePaths = yield* materializeImageAttachments(attachments);
    const schemaJson = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
    );

    const runCodexCommand = Effect.fn("runCodexJson.runCodexCommand")(function* (
      schemaPath: string,
      outputPath: string,
    ) {
      const resolved = resolveRuntime
        ? yield* resolveRuntime.pipe(
            Effect.mapError(
              (cause) => new TextGenerationError({ operation, detail: cause.detail }),
            ),
          )
        : undefined;
      const effectiveConfig = resolved?.config ?? codexConfig;
      const effectiveEnvironment = resolved?.environment ?? resolvedEnvironment;
      const models = yield* getModels;
      const { model, fellBack } = yield* resolveCodexTextGenerationModel({
        operation,
        modelSelection,
        models,
        customModels: effectiveConfig.customModels,
      });
      // The environment override is resolved once so exec and mcp list see the same flags.
      const launchArgs = resolveCodexLaunchArgs(effectiveConfig.launchArgs, effectiveEnvironment);
      const reasoningEffort = codexTextGenerationReasoningEffort({ modelSelection, fellBack });
      const serviceTier = codexTextGenerationServiceTier({
        modelSelection,
        fellBack,
        managedRuntime: resolved !== undefined,
      });
      const binary = effectiveConfig.binaryPath || "codex";
      const env = codexTextGenerationEnvironment(
        effectiveEnvironment,
        effectiveConfig.homePath
          ? expandHomePath(effectiveConfig.homePath, yield* HostProcess.HomeDirectory)
          : undefined,
      );
      const enabledMcpServers = yield* listEnabledMcpServers({
        operation,
        binary,
        cwd,
        env,
        launchArgs: codexMcpListLaunchArgs(launchArgs),
      });
      const spawnCommand = yield* resolveSpawnCommand(
        binary,
        codexTextGenerationExecArgs({
          launchArgs,
          enabledMcpServers,
          model,
          reasoningEffort,
          serviceTier,
          schemaPath,
          outputPath,
          imagePaths,
        }),
        { env: effectiveEnvironment },
      );
      const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env,
        cwd,
        shell: spawnCommand.shell,
        stdin: {
          stream: Stream.encodeText(Stream.make(prompt)),
        },
        forceKillAfter: "1 second",
      });

      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("codex", operation, cause, "Failed to spawn Codex CLI process"),
          ),
        );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectCliDiagnostic("codex", operation, child.stdout),
          collectCliDiagnostic("codex", operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("codex", operation, cause, "Failed to read Codex CLI exit code"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      if (exitCode !== 0) {
        const stderrDetail = stderr.trim();
        const stdoutDetail = stdout.trim();
        const detail = stderrDetail.length > 0 ? stderrDetail : stdoutDetail;
        return yield* new TextGenerationError({
          operation,
          detail:
            detail.length > 0
              ? `Codex CLI command failed: ${detail}`
              : `Codex CLI command failed with code ${exitCode}.`,
        });
      }
    });

    // Background fibers may inherit closed scopes that immediately reap temp dirs;
    // acquireUseRelease guarantees cleanup on completion, error, or interruption.
    return yield* Effect.acquireUseRelease(
      fileSystem.makeTempDirectory({ prefix: `hobotnica-codex-schema-${process.pid}-` }).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Failed to write temp file",
              cause,
            }),
        ),
      ),
      (tempDir) =>
        Effect.gen(function* () {
          const schemaPath = path.join(tempDir, "schema.json");
          const outputPath = path.join(tempDir, "output.txt");
          yield* fileSystem.writeFileString(schemaPath, schemaJson).pipe(
            Effect.andThen(fileSystem.writeFileString(outputPath, "")),
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  operation,
                  detail: "Failed to write temp file",
                  cause,
                }),
            ),
          );

          yield* runCodexCommand(schemaPath, outputPath).pipe(
            Effect.scoped,
            Effect.timeoutOption(CODEX_TIMEOUT_MS),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new TextGenerationError({ operation, detail: "Codex CLI request timed out." }),
                  ),
                onSome: () => Effect.void,
              }),
            ),
          );

          const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(outputSchemaJson));

          return yield* collectCliOutput(
            operation,
            fileSystem.stream(outputPath, { bytesToRead: MAX_CLI_OUTPUT_BYTES + 1 }),
            "Codex output file",
          ).pipe(
            Effect.flatMap(decodeOutput),
            Effect.catchTags({
              SchemaError: (cause) =>
                Effect.fail(
                  new TextGenerationError({
                    operation,
                    detail: "Codex returned invalid structured output.",
                    cause,
                  }),
                ),
            }),
          );
        }),
      (tempDir) => fileSystem.remove(tempDir, { recursive: true }).pipe(Effect.ignore),
    );
  });

  return TextGenerationOperations.fromRunner("CodexTextGeneration", runCodexJson);
});
