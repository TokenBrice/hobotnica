import {
  type CanUseTool,
  type HookCallback,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type Settings as ClaudeSdkSettings,
} from "@anthropic-ai/claude-agent-sdk";
import { parseCliArgs } from "@hobotnica/shared/cliArgs";
import { MCP_SERVER_ID } from "@hobotnica/shared/mcpIdentity";
import {
  ClaudeSettings,
  type ModelSelection,
  type OrchestrationV2ChiefOfStaffScope,
  type RuntimeMode,
} from "@hobotnica/contracts";
import {
  claudeLaunchArgDirectories,
  claudeLaunchArgParseOptions,
  claudeLaunchArgPluginDirectories,
} from "../../provider/Drivers/ClaudeSkills.ts";
import { compileClaudeModelSelection } from "../../claudeModelOptions.ts";
import { type ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import {
  HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS,
  HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS,
  HOBOTNICA_ORCHESTRATION_INSTRUCTIONS,
  chiefOfStaffOrchestrationSection,
} from "@hobotnica/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@hobotnica/provider-core/server/runtimeInstructions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  type ClaudeAgentSdkThreadIdentity,
  type ClaudeAgentSdkQueryOptions,
} from "./claudeQueryRunner.ts";
import {
  sandboxPolicyKindForClaudeRuntimePolicy,
  type ClaudeAgentSdkQueryToolList,
  type ClaudeAgentSdkQueryTools,
  type ClaudeBypassAvailability,
} from "./claudeRuntimePolicy.ts";

export const CLAUDE_CODE_PRESET_TOOLS = {
  type: "preset",
  preset: "claude_code",
} satisfies NonNullable<ClaudeQueryOptions["tools"]>;

// These MCP bridges run their own jobs outside Fleet. Their wait, list and stop tools can still manage existing jobs.
const EXTERNAL_AGENT_LAUNCH_TOOLS = ["codex", "glm", "deepseek"].flatMap((server) =>
  ["ask", "start", "continue"].map((tool) => `mcp__${server}__${tool}`),
);

function claudeAgentSdkQueryToolsForSdk(
  tools: ClaudeAgentSdkQueryTools,
): NonNullable<ClaudeQueryOptions["tools"]> {
  if (isClaudeAgentSdkQueryToolList(tools)) {
    return [...tools];
  }
  return { type: tools.type, preset: tools.preset };
}

function isClaudeAgentSdkQueryToolList(
  tools: ClaudeAgentSdkQueryTools,
): tools is ClaudeAgentSdkQueryToolList {
  return Array.isArray(tools);
}

// hobotnica_background_wait is loaded up front (DIRECT_TOOLS), but the agent only reaches for it
// when the system prompt says when to.
const CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS = `

### Waiting

Before ending your turn, call \`hobotnica_background_wait\` for background command or Monitor IDs you await. Use needsUserAction=true for sign-in. Skip PRs and work left running.
`;

// Claude Code words every `Query.backgroundTasks` move as the user's, and only Hobotnica calls it.
const CLAUDE_BACKGROUND_MOVE_INSTRUCTIONS = `

"Manually backgrounded by user": Hobotnica moved it to deliver a message, not the user.`;

// Claude 5.1+ returns text written before a tool call as a progress update, which the API
// returns only as a summary.
const CLAUDE_SEND_TO_USER_INSTRUCTIONS = `
### Mid-turn text

Text before a tool call may reach the user only as a one-line summary. When the user must read something in full before your turn ends, such as a draft, code block, or what your next question refers to, send it with \`send_to_user\`. Put the rest in your final reply.
`;

const CLAUDE_PERMISSION_MODES: ReadonlySet<string> = new Set<PermissionMode>([
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "dontAsk",
  "auto",
]);

const CLAUDE_PERMISSION_MODE_RANK: Readonly<Record<PermissionMode, number>> = {
  plan: 0,
  dontAsk: 0,
  default: 0,
  acceptEdits: 1,
  auto: 2,
  bypassPermissions: 3,
};

const CLAUDE_CEILING_PERMISSION_MODE: Readonly<Record<RuntimeMode, PermissionMode>> = {
  "approval-required": "default",
  "auto-accept-edits": "acceptEdits",
  auto: "auto",
  "full-access": "bypassPermissions",
};

// Launch arguments that approve tools or answer approvals without the thread.
const CLAUDE_PERMISSION_GRANT_FLAGS: ReadonlySet<string> = new Set([
  "allow-dangerously-skip-permissions",
  "allowedTools",
  "allowed-tools",
  "permission-prompt-tool",
]);

/** What limits the permissions a person's launch arguments may ask for. */
export interface ClaudeLaunchArgPermissionLimits {
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  /** Modes Claude's own settings turn off; undefined when nothing asks for one of them. */
  readonly availability?: ClaudeBypassAvailability | undefined;
}

export interface ClaudeLaunchArgPermissions {
  readonly permissionMode: PermissionMode;
  /** Permission flags the limits rule out, which must not reach the CLI. */
  readonly droppedFlags: ReadonlyArray<string>;
}

/** The permission mode the launch arguments ask for, before any limit applies. */
export function claudeLaunchArgPermissionMode(launchArgs: string): string | undefined {
  const flags = parseCliArgs(launchArgs, claudeLaunchArgParseOptions).flags;
  const skip = flags["dangerously-skip-permissions"];
  return (
    flags["permission-mode"] ?? (skip === null || skip === "true" ? "bypassPermissions" : undefined)
  );
}

/**
 * Launch arguments may choose any mode for an unrestricted thread. A plan thread or a read-only
 * sandbox keeps its own mode, and a managed ceiling or a mode Claude's settings disable lowers the
 * requested one.
 */
export function claudeLaunchArgPermissions(input: {
  readonly launchArgs: string;
  readonly permissionMode: PermissionMode;
  readonly limits?: ClaudeLaunchArgPermissionLimits | undefined;
}): ClaudeLaunchArgPermissions {
  const requested = claudeLaunchArgPermissionMode(input.launchArgs) as PermissionMode | undefined;
  if (input.limits === undefined) {
    return { permissionMode: requested ?? input.permissionMode, droppedFlags: [] };
  }
  const { runtimePolicy, availability } = input.limits;
  const ceiling = runtimePolicy.maxRuntimeMode;
  const readOnly = sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy) === "readOnly";
  const keepsOwnMode = runtimePolicy.interactionMode === "plan" || readOnly;
  const restricted =
    keepsOwnMode ||
    (ceiling !== undefined && ceiling !== "full-access") ||
    availability?.bypassDisabled === true;
  const droppedFlags = restricted
    ? Object.keys(parseCliArgs(input.launchArgs, claudeLaunchArgParseOptions).flags).filter(
        // The read-only sandbox is the thread's own tool list.
        (flag) => CLAUDE_PERMISSION_GRANT_FLAGS.has(flag) || (readOnly && flag === "tools"),
      )
    : [];
  if (requested === undefined || keepsOwnMode) {
    return { permissionMode: input.permissionMode, droppedFlags };
  }
  // A mode this version does not know could grant anything, so only an unrestricted thread sends it.
  if (!CLAUDE_PERMISSION_MODES.has(requested)) {
    return { permissionMode: restricted ? input.permissionMode : requested, droppedFlags };
  }
  const highest = CLAUDE_CEILING_PERMISSION_MODE[ceiling ?? "full-access"];
  let permissionMode =
    CLAUDE_PERMISSION_MODE_RANK[requested] > CLAUDE_PERMISSION_MODE_RANK[highest]
      ? highest
      : requested;
  if (permissionMode === "bypassPermissions" && availability?.bypassDisabled === true) {
    permissionMode = "auto";
  }
  if (permissionMode === "auto" && availability?.autoDisabled === true) permissionMode = "default";
  return { permissionMode, droppedFlags };
}

export function makeClaudeQueryOptions(input: {
  readonly modelSelection: ModelSelection;
  readonly modelCatalog?: ClaudeModelCatalog;
  readonly nativeThreadId: string;
  readonly title?: string;
  readonly resume: boolean;
  readonly resumeSessionAt?: string;
  readonly cwd: string | null;
  /** The thread's other folders: listed in the system prompt and granted as directories. */
  readonly workspace?: ProviderAdapter.ProviderAdapterV2RuntimePolicy["workspace"];
  readonly workspaceContext?: ProviderAdapter.ProviderAdapterV2RuntimePolicy["workspaceContext"];
  readonly attachmentsDir?: string;
  readonly settings?: ClaudeSettings;
  readonly sdkSettings?: string | ClaudeSdkSettings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
  readonly browserToolsAvailable?: boolean;
  readonly forge?: boolean;
  readonly subagent?: boolean;
  /** Ignored for a subagent. The caller leaves it out of a read-only turn. */
  readonly chiefOfStaffScope?: OrchestrationV2ChiefOfStaffScope | undefined;
  readonly tools?: ClaudeAgentSdkQueryTools;
  readonly allowedTools?: ReadonlyArray<string>;
  readonly disallowedTools?: ReadonlyArray<string>;
  readonly permissionMode?: PermissionMode;
  readonly launchArgPermissionLimits?: ClaudeLaunchArgPermissionLimits;
  readonly canUseTool?: CanUseTool;
  readonly onUserDialog?: ClaudeQueryOptions["onUserDialog"];
  readonly onElicitation?: ClaudeQueryOptions["onElicitation"];
  readonly onStop?: HookCallback;
  readonly supportedDialogKinds?: ClaudeQueryOptions["supportedDialogKinds"];
  readonly allowDangerouslySkipPermissions?: boolean;
  readonly appendSystemPromptFileText?: string;
  // Flag settings, because a user's settings.json env beats the process env in Claude Code.
  readonly toolSearchOverride?: "true";
}): ClaudeAgentSdkQueryOptions {
  const compiledSelection = compileClaudeModelSelection(input.modelSelection, input.modelCatalog);
  const {
    // claudeLaunchArgDirectories reads every --add-dir into additionalDirectories.
    "add-dir": _launchArgAddDir,
    // claudeLaunchArgPluginDirectories reads every --plugin-dir into plugins.
    "plugin-dir": launchArgPluginDir,
    // claudeLaunchArgPermissions reads both into permissionMode.
    "permission-mode": _launchArgPermissionMode,
    "dangerously-skip-permissions": _launchArgSkipPermissions,
    "append-system-prompt": launchArgAppendSystemPrompt,
    "append-system-prompt-file": _launchArgAppendSystemPromptFile,
    // The SDK replaces this flag with options.settings, so it arrives read as sdkSettings.
    settings: _launchArgSettings,
    ...extraArgs
  } = input.settings === undefined
    ? {}
    : parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags;
  const launchPermissions = claudeLaunchArgPermissions({
    launchArgs: input.settings?.launchArgs ?? "",
    permissionMode: input.permissionMode ?? "default",
    limits: input.launchArgPermissionLimits,
  });
  for (const flag of launchPermissions.droppedFlags) delete extraArgs[flag];
  // Claude Code overwrites its CLI append text with the SDK's initialize
  // appendSystemPrompt, so launch-argument text has to travel in that value.
  // The CLI puts file text before inline text and trims one trailing newline.
  const launchAppendSystemPrompt = [
    input.appendSystemPromptFileText?.replace(/\r?\n$/, ""),
    launchArgAppendSystemPrompt,
  ].filter((text): text is string => typeof text === "string" && text.length > 0);
  const requestThinkingSummaries =
    compiledSelection.settings.alwaysThinkingEnabled !== false &&
    extraArgs["thinking-display"] !== "omitted";
  if (requestThinkingSummaries && extraArgs["thinking-display"] === undefined) {
    extraArgs["thinking-display"] = "summarized";
  }
  const pluginDirectories =
    input.settings === undefined ? [] : claudeLaunchArgPluginDirectories(input.settings.launchArgs);
  // A bare --plugin-dir still reaches Claude, which reports the missing path.
  if (launchArgPluginDir === null) extraArgs["plugin-dir"] = null;
  const threadIdentity: ClaudeAgentSdkThreadIdentity = input.resume
    ? { resume: input.nativeThreadId }
    : { sessionId: input.nativeThreadId };
  const selectedTools = input.tools ?? CLAUDE_CODE_PRESET_TOOLS;
  const hasFleet = input.mcpServers?.[MCP_SERVER_ID] !== undefined;
  const disallowedTools = hasFleet
    ? [...(input.disallowedTools ?? []), ...EXTERNAL_AGENT_LAUNCH_TOOLS]
    : input.disallowedTools;
  const selectionSettings =
    Object.keys(compiledSelection.settings).length === 0
      ? undefined
      : (compiledSelection.settings as ClaudeSdkSettings);
  const querySettings =
    selectionSettings === undefined
      ? input.sdkSettings
      : typeof input.sdkSettings === "object" && input.sdkSettings !== null
        ? ({ ...input.sdkSettings, ...selectionSettings } as ClaudeSdkSettings)
        : selectionSettings;
  const autoCompactWindow =
    input.settings?.autoCompactWindow === undefined || input.settings.autoCompactWindow.length === 0
      ? undefined
      : input.settings.autoCompactWindow;
  const compactQuerySettings =
    autoCompactWindow === undefined
      ? querySettings
      : ({
          ...(typeof querySettings === "object" && querySettings !== null ? querySettings : {}),
          autoCompactWindow: Number(autoCompactWindow),
        } as ClaudeSdkSettings);
  // Claude Code expands a bare alias to its own model, so a custom model with an alias's name
  // pins the alias to itself.
  const aliasOverrideEnv =
    compiledSelection.pinnedAlias === undefined
      ? undefined
      : {
          [`ANTHROPIC_DEFAULT_${compiledSelection.pinnedAlias.toUpperCase()}_MODEL`]:
            compiledSelection.pinnedAlias,
        };
  // A settings file path cannot take extra keys, so it goes through unchanged.
  const effectiveQuerySettings =
    (input.toolSearchOverride === undefined &&
      aliasOverrideEnv === undefined &&
      autoCompactWindow === undefined) ||
    typeof compactQuerySettings === "string"
      ? compactQuerySettings
      : ({
          ...compactQuerySettings,
          env: {
            ...compactQuerySettings?.env,
            ...aliasOverrideEnv,
            // Claude Code ranks this env var above the autoCompactWindow setting.
            ...(autoCompactWindow === undefined
              ? {}
              : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: autoCompactWindow }),
            ...(input.toolSearchOverride === undefined
              ? {}
              : { ENABLE_TOOL_SEARCH: input.toolSearchOverride }),
          },
        } as ClaudeSdkSettings);
  const options: ClaudeAgentSdkQueryOptions = {
    model: compiledSelection.apiModelId,
    // Hobotnica names threads; a supplied title skips Claude's redundant naming request.
    ...(input.title === undefined ? {} : { title: input.title }),
    tools: claudeAgentSdkQueryToolsForSdk(selectedTools),
    permissionMode: launchPermissions.permissionMode,
    includePartialMessages: true,
    ...(compiledSelection.effort === undefined
      ? {}
      : {
          effort: compiledSelection.effort as NonNullable<ClaudeQueryOptions["effort"]>,
        }),
    ...threadIdentity,
    ...(input.resumeSessionAt === undefined ? {} : { resumeSessionAt: input.resumeSessionAt }),
    ...(input.allowedTools === undefined ? {} : { allowedTools: [...input.allowedTools] }),
    ...(disallowedTools === undefined ? {} : { disallowedTools: [...disallowedTools] }),
    ...(input.canUseTool === undefined ? {} : { canUseTool: input.canUseTool }),
    ...(input.allowDangerouslySkipPermissions === true
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    ...(requestThinkingSummaries
      ? {
          thinking: { type: "adaptive" as const, display: "summarized" as const },
          settings:
            typeof effectiveQuerySettings === "string"
              ? effectiveQuerySettings
              : {
                  ...effectiveQuerySettings,
                  showThinkingSummaries: true,
                },
        }
      : effectiveQuerySettings === undefined
        ? {}
        : { settings: effectiveQuerySettings }),
    ...(input.onUserDialog === undefined ? {} : { onUserDialog: input.onUserDialog }),
    ...(input.onElicitation === undefined ? {} : { onElicitation: input.onElicitation }),
    ...(input.supportedDialogKinds === undefined
      ? {}
      : { supportedDialogKinds: input.supportedDialogKinds }),
    ...(input.settings?.binaryPath
      ? { pathToClaudeCodeExecutable: input.settings.binaryPath }
      : {}),
    ...(input.environment === undefined ? {} : { env: input.environment }),
    ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
    systemPrompt: {
      type: "preset" as const,
      preset: "claude_code" as const,
      append: [
        buildRuntimeInstructions({
          harness: "Claude Code",
          forge: input.forge,
          subagent: input.subagent,
          pullRequestLinking: hasFleet,
          runtimePolicy: {
            cwd: input.cwd,
            workspace: input.workspace,
            ...(input.workspaceContext === undefined
              ? {}
              : { workspaceContext: input.workspaceContext }),
          },
        }) +
          CLAUDE_BACKGROUND_MOVE_INSTRUCTIONS +
          (hasFleet
            ? (input.subagent === true
                ? HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS
                : HOBOTNICA_ORCHESTRATION_INSTRUCTIONS +
                  "\nUse delegate_task for cross-provider or background jobs and delegate_wave for batches. Native Agent: run_in_background:false.\n" +
                  (input.chiefOfStaffScope === undefined
                    ? ""
                    : `\n${chiefOfStaffOrchestrationSection(input.chiefOfStaffScope)}\n`)) +
              (input.browserToolsAvailable === true ? HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS : "") +
              CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS +
              CLAUDE_SEND_TO_USER_INSTRUCTIONS
            : ""),
        ...launchAppendSystemPrompt,
      ].join("\n\n"),
    },
    ...(input.onStop !== undefined
      ? {
          hooks: {
            Stop: [{ hooks: [input.onStop] }],
          },
        }
      : {}),
    ...(pluginDirectories.length === 0
      ? {}
      : { plugins: pluginDirectories.map((path) => ({ type: "local" as const, path })) }),
    ...(Object.keys(extraArgs).length === 0 ? {} : { extraArgs }),
  };
  const additionalDirectories = [
    ...(input.cwd === null ? [] : [input.cwd]),
    ...(input.workspace?.extraRoots ?? []),
    ...(input.attachmentsDir === undefined ? [] : [input.attachmentsDir]),
    ...claudeLaunchArgDirectories(input.settings?.launchArgs),
  ];
  const withDirectories =
    additionalDirectories.length === 0 ? options : { ...options, additionalDirectories };
  return input.cwd === null ? withDirectories : { ...withDirectories, cwd: input.cwd };
}
