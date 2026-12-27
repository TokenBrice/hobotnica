import { resolveSettings as resolveClaudeSettings } from "@anthropic-ai/claude-agent-sdk";
import type {
  EffortLevel,
  Settings as ClaudeSdkSettings,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { parseCliArgs } from "@hobotnica/shared/cliArgs";
import { fromLenientJson } from "@hobotnica/shared/schemaJson";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import {
  type ClaudeSettings,
  isDelegatedAppThread,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type ProviderRuntimeModeLimitReason,
} from "@hobotnica/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest inside the pure note filter.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  claudeLaunchArgParseOptions,
  customClaudeApiEndpointHost,
} from "../../provider/Drivers/ClaudeSkills.ts";
import {
  compileClaudeModelSelection,
  type CompiledClaudeModelSelection,
} from "../../claudeModelOptions.ts";
import { claudeLocalSettingsDirectory } from "../../provider/Drivers/ClaudeHome.ts";
import { expandHomePath } from "@hobotnica/provider-core/server/pathExpansion";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  ClaudeAppendSystemPromptFileError,
  ClaudeAppendSystemPromptMissingValueError,
  queryRunnerError,
} from "./claudeQueryErrors.ts";
import { encodeClaudeJson, type ClaudeFlagSettings } from "./claudeQueryRunner.ts";
import { ClaudeBypassSettings, claudeSdkBypassSettings } from "./claudeRuntimePolicy.ts";
import { reserveClaudePdfBudget } from "./claudeUserMessage.ts";

// Claude Code's isEnvTruthy.
function isClaudeEnvTruthy(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/** Thinking requires a new process. Clearing effort also requires one to reload user settings instead of model defaults. */
export function canApplyClaudeSelectionLive(
  live: CompiledClaudeModelSelection,
  next: CompiledClaudeModelSelection,
): boolean {
  return (
    live.settings.alwaysThinkingEnabled === next.settings.alwaysThinkingEnabled &&
    (next.effort !== undefined || live.effort === undefined) &&
    live.pinnedAlias === next.pinnedAlias
  );
}

export function claudeLiveSelectionFlagSettings(
  selection: CompiledClaudeModelSelection,
): ClaudeFlagSettings {
  return {
    ...(selection.effort === undefined ? {} : { effortLevel: selection.effort as EffortLevel }),
    fastMode: selection.settings.fastMode ?? null,
    ultracode: selection.settings.ultracode ?? null,
  };
}

// A delegated child is its own SDK session, so Claude Code gives it the main-conversation cache
// TTL. When the user sets Claude's subagentPromptCacheTtl, the child follows it like a native
// subagent would. A resumed session's first request otherwise goes out before its MCP servers
// connect, and Claude Code tells the agent they disconnected. Explicit instance values still win.
export function claudeQueryEnvironment(
  environment: NodeJS.ProcessEnv,
  appThread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">,
  subagentPromptCacheTtl: "5m" | "1h" | undefined,
  resume = false,
): NodeJS.ProcessEnv {
  const promptCacheTtl =
    appThread.lineage.relationshipToParent === "subagent" &&
    subagentPromptCacheTtl !== undefined &&
    environment.CLAUDE_CODE_PROMPT_CACHE_TTL === undefined
      ? subagentPromptCacheTtl
      : undefined;
  const blockingMcpConnect = resume && environment.MCP_CONNECTION_NONBLOCKING === undefined;
  // The Artifact tools cost a child about 8k tokens per request, and its parent can publish for it.
  const withoutArtifacts =
    isDelegatedAppThread(appThread) && environment.CLAUDE_CODE_ARTIFACT === undefined;
  if (promptCacheTtl === undefined && !blockingMcpConnect && !withoutArtifacts) {
    return environment;
  }
  return {
    ...environment,
    ...(promptCacheTtl === undefined ? {} : { CLAUDE_CODE_PROMPT_CACHE_TTL: promptCacheTtl }),
    ...(blockingMcpConnect ? { MCP_CONNECTION_NONBLOCKING: "0" } : {}),
    ...(withoutArtifacts ? { CLAUDE_CODE_ARTIFACT: "0" } : {}),
  };
}

// Claude Code's auto tool search sends every MCP schema in full while they fit under a share of the
// context window, which Hobotnica's tools do on 1M models. auto:0 already means on and auto:100 off.
export function claudeToolSearchOverride(
  value: string | undefined,
  baseUrl?: string,
  contextWindow?: number | null,
): "true" | undefined {
  if (value === undefined) {
    return customClaudeApiEndpointHost(baseUrl) === undefined && (contextWindow ?? 0) >= 1_000_000
      ? "true"
      : undefined;
  }
  if (value === "auto") return "true";
  if (!value.startsWith("auto:")) return undefined;
  const percent = parseClaudeInteger(value.slice("auto:".length));
  // Claude Code treats an unparsable auto:N as auto, and clamps N to 0..100.
  if (Number.isNaN(percent)) return "true";
  const clamped = Math.min(100, Math.max(0, percent));
  return clamped > 0 && clamped < 100 ? "true" : undefined;
}

// Claude Code 2.1.310's integer parsing for auto:N. Scientific notation counts only when it is an
// integer, grouped digits (1_000, 1,000, or 1 000) are joined, and anything else uses parseInt.
const CLAUDE_SCIENTIFIC_INTEGER = /^[+-]?(\d+(\.\d*)?|\.\d+)[eE][+-]?\d+$/;
const CLAUDE_GROUPED_INTEGER = /^[+-]?\d{1,3}([_,\u00A0\u202F ])\d{3}(?:\1\d{3})*$/;
function parseClaudeInteger(text: string): number {
  const value = text.trim();
  if (value.length <= 32 && CLAUDE_SCIENTIFIC_INTEGER.test(value)) {
    const number = Number(value);
    return Number.isInteger(number) ? number : Number.NaN;
  }
  if (value.length <= 32 && CLAUDE_GROUPED_INTEGER.test(value)) {
    return Number.parseInt(value.replace(/[_,\u00A0\u202F ]/g, ""), 10);
  }
  return Number.parseInt(value, 10);
}

/**
 * Checks the append launch arguments the way the Claude CLI would and reads the
 * file (leading ~ expanded) relative to the thread's cwd. makeClaudeQueryOptions
 * folds these flags out of extraArgs, so a value the CLI would have rejected has
 * to be rejected here or it silently disappears.
 */
export const readClaudeAppendSystemPromptFile = Effect.fnUntraced(function* (input: {
  readonly settings: ClaudeSettings | undefined;
  readonly cwd: string | null;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  if (input.settings === undefined) return undefined;
  const flags = parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags;
  // parseCliArgs gives null for a flag with no following value. An explicit
  // `--append-system-prompt ""` is a value the CLI accepts, so it stays.
  if (flags["append-system-prompt"] === null) {
    return yield* new ClaudeAppendSystemPromptMissingValueError({
      flag: "--append-system-prompt",
    });
  }
  const file = flags["append-system-prompt-file"];
  if (file === undefined) return undefined;
  // `--append-system-prompt-file=` is "" and names no file either.
  if (file === null || file === "") {
    return yield* new ClaudeAppendSystemPromptMissingValueError({
      flag: "--append-system-prompt-file",
    });
  }
  const filePath = input.path.resolve(
    input.cwd ?? ".",
    expandHomePath(file, yield* HostProcess.HomeDirectory),
  );
  return yield* input.fileSystem
    .readFileString(filePath)
    .pipe(
      Effect.mapError((cause) => new ClaudeAppendSystemPromptFileError({ path: filePath, cause })),
    );
});

type ClaudeAppContext = NonNullable<ProviderAdapter.ProviderAdapterV2TurnInput["appContext"]>;

// Digests keep the persisted record of delivered notes small; notes can be 16 KiB each.
export const claudeAppContextDigests = (
  appContext: ClaudeAppContext,
): ReadonlyMap<string, string> =>
  new Map(
    appContext.map((entry) => [
      entry.key,
      NodeCrypto.createHash("sha256").update(entry.text).digest("base64url"),
    ]),
  );

export const unseenClaudeAppContext = (
  appContext: ClaudeAppContext,
  seen: ReadonlyMap<string, string> | undefined,
): ClaudeAppContext => {
  const digests = claudeAppContextDigests(appContext);
  return appContext.filter((entry) => seen?.get(entry.key) !== digests.get(entry.key));
};

// MCP app notes are app-written, so they go as quoted user input like Codex's untrusted context.
// A slash command runs only when it opens a plain-text prompt; its note waits for the next turn.
// Returns `message` itself when it adds nothing.
export const withClaudeAppContext = (
  message: SDKUserMessage,
  appContext: ClaudeAppContext,
  reservation: Effect.Success<ReturnType<typeof reserveClaudePdfBudget>>,
): SDKUserMessage => {
  const content = message.message.content;
  if (appContext.length === 0 || (typeof content === "string" && content.startsWith("/"))) {
    return message;
  }
  const contextBlocks = appContext.map((entry) => ({
    type: "text" as const,
    text: ProviderAdapter.formatExternalAppContextBlock(entry),
  }));
  const bytes = Buffer.byteLength(encodeClaudeJson(contextBlocks));
  reservation.budget.pending.bytes += bytes;
  reservation.bytes += bytes;
  return {
    ...message,
    message: {
      ...message.message,
      content: [
        ...contextBlocks,
        ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content),
      ],
    },
  };
};

export function isClaudePromptUuid(value: string): value is NonNullable<SDKUserMessage["uuid"]> {
  return /^[^-]+-[^-]+-[^-]+-[^-]+-[^-]+$/.test(value);
}

// --settings travels to the SDK as options.settings, whose type only allows "disable".
// Shapes the schema rejects keep their current pass-through; resolveBypassAvailability
// already treats them as a bypass failure.
const decodeClaudeLaunchArgBypassSettingsOption = Schema.decodeUnknownOption(ClaudeBypassSettings);
export function claudeSdkLaunchArgSettings(settings: ClaudeSdkSettings): ClaudeSdkSettings {
  const decoded = decodeClaudeLaunchArgBypassSettingsOption(settings);
  return Option.isNone(decoded)
    ? settings
    : (claudeSdkBypassSettings(decoded.value) as ClaudeSdkSettings);
}

const ClaudePromptCacheTtl = Schema.Literals(["5m", "1h"]);
const decodeClaudePromptCacheTtl = Schema.decodeUnknownOption(ClaudePromptCacheTtl);
const decodeClaudeSubagentCacheSettings = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({ subagentPromptCacheTtl: Schema.optionalKey(ClaudePromptCacheTtl) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);
const decodeClaudeCompactSettings = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      autoCompactEnabled: Schema.optionalKey(Schema.Unknown),
      autoCompactWindow: Schema.optionalKey(Schema.Unknown),
      modelSettings: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);
const decodeClaudeCompactWindow = Schema.decodeUnknownOption(Schema.Int);
const decodeClaudeEnvSettings = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({ env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

/**
 * What a thread shows when it was asked for Auto and Claude is not running in it. The row shows
 * one line, so the consequence and the reason come first.
 */
export function claudeAutoModeUnavailableNotice(
  reason: ProviderRuntimeModeLimitReason | undefined,
): string {
  const switchMode = "Switch this thread to Supervised or Auto-accept edits";
  switch (reason) {
    case "managed-settings":
      return `Asking about each action: your organization's Claude settings turn auto mode off. ${switchMode}.`;
    case "user-settings":
      return `Asking about each action: your Claude settings turn auto mode off. ${switchMode}, or change the setting.`;
    case "project-settings":
      return `Asking about each action: this project's Claude settings turn auto mode off. ${switchMode}, or change the setting.`;
    case "settings":
      return `Asking about each action: Claude's settings turn auto mode off. ${switchMode}, or change the setting.`;
    case undefined:
      return `Asking about each action: Claude's auto mode is unavailable here, and Claude did not say why. Some models have none. ${switchMode}, or try another model.`;
  }
}

export function makeClaudeLaunchSettings({
  environment,
  settings,
  customHome,
  homePath,
  fileSystem,
  path,
}: {
  readonly environment: NodeJS.ProcessEnv;
  readonly settings: ClaudeSettings;
  readonly customHome: boolean;
  readonly homePath: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  // Claude Code's own subagent TTL setting, in its precedence order. Unset or unreadable means
  // Anthropic's default applies.
  const resolveSubagentPromptCacheTtl = Effect.fn("ClaudeAdapterV2.resolveSubagentPromptCacheTtl")(
    function* (cwd: string | null) {
      const fromEnvironment = decodeClaudePromptCacheTtl(
        environment.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL,
      );
      if (Option.isSome(fromEnvironment)) return fromEnvironment.value;
      const resolved = yield* Effect.tryPromise({
        try: () =>
          resolveClaudeSettings({
            ...(cwd === null ? {} : { cwd }),
            settingSources: customHome ? ["project", "local"] : ["user", "project", "local"],
          }),
        catch: (cause) => queryRunnerError(cause, "resolveSettings"),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const home = customHome
        ? yield* fileSystem.readFileString(path.join(homePath, "settings.json")).pipe(
            Effect.flatMap(decodeClaudeSubagentCacheSettings),
            Effect.orElseSucceed(() => ({ subagentPromptCacheTtl: undefined })),
          )
        : undefined;
      return resolved?.effective.subagentPromptCacheTtl ?? home?.subagentPromptCacheTtl;
    },
  );

  const readSettingsEnv = (filePath: string, name: string) =>
    fileSystem.readFileString(filePath).pipe(
      Effect.flatMap(decodeClaudeEnvSettings),
      Effect.map((settings) => {
        const value = settings.env?.[name];
        return typeof value === "string" ? value : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
    );
  const settingsFilesByPrecedence = Effect.fn("ClaudeAdapterV2.settingsFilesByPrecedence")(
    function* (cwd: string | null) {
      const localDirectory =
        cwd === null
          ? null
          : yield* claudeLocalSettingsDirectory(cwd).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
      return [
        ...(cwd === null || localDirectory === null
          ? []
          : [
              path.join(localDirectory, ".claude", "settings.local.json"),
              ...(localDirectory === cwd ? [] : [path.join(cwd, ".claude", "settings.local.json")]),
              path.join(cwd, ".claude", "settings.json"),
            ]),
        path.join(homePath, "settings.json"),
      ];
    },
  );
  // Settings env beats the process env, --settings over local over project over user, and a local
  // file an older Claude Code left in cwd applies under the root one. resolveSettings reads local
  // from cwd only.
  const resolveClaudeEnv = Effect.fn("ClaudeAdapterV2.resolveClaudeEnv")(function* (
    cwd: string | null,
    launchArgSettings: ClaudeSdkSettings | undefined,
    name: string,
  ) {
    const launchValue = launchArgSettings?.env?.[name];
    if (typeof launchValue === "string") return launchValue;
    for (const settingsFile of yield* settingsFilesByPrecedence(cwd)) {
      const value = yield* readSettingsEnv(settingsFile, name);
      if (value !== undefined) return value;
    }
    return environment[name];
  });
  const resolveToolSearchOverride = Effect.fn("ClaudeAdapterV2.resolveToolSearchOverride")(
    function* (
      cwd: string | null,
      launchArgSettings: ClaudeSdkSettings | undefined,
      contextWindow: number | null,
    ) {
      const value = yield* resolveClaudeEnv(cwd, launchArgSettings, "ENABLE_TOOL_SEARCH");
      const baseUrl =
        value === undefined
          ? yield* resolveClaudeEnv(cwd, launchArgSettings, "ANTHROPIC_BASE_URL")
          : undefined;
      return claudeToolSearchOverride(value, baseUrl, contextWindow);
    },
  );

  const resolveAutoCompactWindow = Effect.fn("ClaudeAdapterV2.resolveAutoCompactWindow")(function* (
    cwd: string | null,
    modelSelection: ModelSelection,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) {
    // With auto-compaction off Claude never compacts, so there is no threshold to report.
    for (const name of ["DISABLE_COMPACT", "DISABLE_AUTO_COMPACT"]) {
      const value = yield* resolveClaudeEnv(cwd, launchArgSettings, name);
      if (isClaudeEnvTruthy(value)) return "";
    }
    const launchEnabled = launchArgSettings?.autoCompactEnabled;
    let autoCompactEnabled = typeof launchEnabled === "boolean" ? launchEnabled : undefined;
    for (const settingsFile of yield* settingsFilesByPrecedence(cwd)) {
      if (autoCompactEnabled !== undefined) break;
      const settings = yield* fileSystem.readFileString(settingsFile).pipe(
        Effect.flatMap(decodeClaudeCompactSettings),
        Effect.orElseSucceed(() => undefined),
      );
      if (typeof settings?.autoCompactEnabled === "boolean") {
        autoCompactEnabled = settings.autoCompactEnabled;
      }
    }
    if (autoCompactEnabled === false) return "";
    if (settings.autoCompactWindow !== "") return settings.autoCompactWindow;
    const validWindow = (value: unknown) => {
      const selected = Option.getOrUndefined(decodeClaudeCompactWindow(value));
      return typeof selected === "number" && selected >= 100_000 && selected <= 1_000_000
        ? String(selected)
        : undefined;
    };
    // Claude gives CLAUDE_CODE_AUTO_COMPACT_WINDOW precedence over the autoCompactWindow keys.
    const envValue = yield* resolveClaudeEnv(
      cwd,
      launchArgSettings,
      "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
    );
    const envWindow = envValue === undefined ? undefined : validWindow(Number(envValue));
    if (envWindow !== undefined) return envWindow;
    const model = compileClaudeModelSelection(modelSelection).apiModelId.replace(/\[1m\]$/i, "");
    const windowFrom = (settings: unknown) => {
      if (typeof settings !== "object" || settings === null) return undefined;
      const models = Reflect.get(settings, "modelSettings");
      const modelSetting =
        typeof models === "object" && models !== null ? Reflect.get(models, model) : undefined;
      const modelWindow =
        typeof modelSetting === "object" && modelSetting !== null
          ? Reflect.get(modelSetting, "autoCompactWindow")
          : undefined;
      return modelWindow === "auto"
        ? ""
        : (validWindow(modelWindow) ?? validWindow(Reflect.get(settings, "autoCompactWindow")));
    };
    const launchWindow = windowFrom(launchArgSettings);
    if (launchWindow !== undefined) return launchWindow;
    for (const settingsFile of yield* settingsFilesByPrecedence(cwd)) {
      const settings = yield* fileSystem.readFileString(settingsFile).pipe(
        Effect.flatMap(decodeClaudeCompactSettings),
        Effect.orElseSucceed(() => undefined),
      );
      const value = windowFrom(settings);
      if (value !== undefined) return value;
    }
    return "";
  });

  return { resolveSubagentPromptCacheTtl, resolveToolSearchOverride, resolveAutoCompactWindow };
}
