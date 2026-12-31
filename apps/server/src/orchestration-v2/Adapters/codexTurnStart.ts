import { codexDefaultReasoningEffortOverride } from "../../provider/CodexProvider.ts";
import { ThreadId } from "@hobotnica/contracts";
import { codexModelFamily, getModelSelectionStringOptionValue } from "@hobotnica/shared/model";
import { MCP_DIRECT_SERVER_ID, MCP_SERVER_ID, THREAD_ID_ENV } from "@hobotnica/shared/mcpIdentity";
import type {
  ModelSelection,
  OrchestrationV2ChiefOfStaffScope,
  RuntimeMode,
} from "@hobotnica/contracts";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { getCodexServiceTierOptionValue } from "../../codexModelOptions.ts";
import { buildCodexAdditionalContext } from "../../provider/CodexDeveloperInstructions.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as McpProviderSession from "@hobotnica/provider-core/server/mcpSession";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { buildWorkspaceInstructions } from "@hobotnica/provider-core/server/runtimeInstructions";
import {
  turnScopedSelectionTransition,
  type ProviderSelectionTransitionPlan,
} from "@hobotnica/provider-core/server/selectionTransition";

const decodeTurnApprovalPolicy = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2TurnStartParams__AskForApproval, Schema.Null]),
);

const decodeTurnSandboxPolicy = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2TurnStartParams__SandboxPolicy, Schema.Null]),
);

const decodeTurnReasoningEffort = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2TurnStartParams__ReasoningEffort, Schema.Null]),
);

const decodeCodexTurnStartParams = Schema.decodeUnknownEffect(CodexClient.V2TurnStartParams);

function codexRuntimeModeTurnDefaults(runtimeMode: RuntimeMode): {
  readonly approvalPolicy: CodexSchema.V2TurnStartParams__AskForApproval;
  readonly approvalsReviewer: CodexSchema.V2TurnStartParams__ApprovalsReviewer;
  readonly sandboxPolicy: CodexSchema.V2TurnStartParams__SandboxPolicy;
} {
  switch (runtimeMode) {
    case "approval-required":
      return {
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "readOnly",
        },
      };
    case "auto-accept-edits":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "workspaceWrite",
        },
      };
    case "auto":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxPolicy: {
          type: "workspaceWrite",
        },
      };
    case "full-access":
      return {
        // `never` also rejects browser and app access prompts before the client sees them.
        approvalPolicy: {
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        },
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "dangerFullAccess",
        },
      };
  }
}

const isCodexCyberAccessProgram = Schema.is(CodexSchema.V2TurnStartParams__CyberAccessProgram);

export const buildCodexTurnStartParams = Effect.fn("CodexAdapterV2.buildCodexTurnStartParams")(
  function* (input: {
    readonly nativeThreadId: string;
    readonly providerTurnOrdinal?: number;
    readonly codexInput: ReadonlyArray<CodexSchema.V2TurnStartParams__UserInput>;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly modelSelection: ModelSelection;
    readonly hasHobotnicaMcp?: boolean;
    readonly browserToolsAvailable?: boolean;
    readonly forge?: boolean | undefined;
    readonly subagent?: boolean;
    readonly chiefOfStaffScope?: OrchestrationV2ChiefOfStaffScope | undefined;
    /** This native conversation already holds Chief of Staff instructions. */
    readonly heldChiefOfStaffInstructions?: boolean;
    /** ChatGPT token sharing does not accept service tiers. */
    readonly omitServiceTier?: boolean;
    readonly appContext?: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"];
    /** Set only for a model that offers Cyber Access; custom models never do. */
    readonly cyberAccess?: { readonly defaultProgram: string | undefined } | undefined;
    /** The user's `model_reasoning_summary` from the Codex config, when set. */
    readonly configuredReasoningSummary?: CodexSchema.V2TurnStartParams__ReasoningSummary;
  }) {
    const runtimeModeDefaults = codexRuntimeModeTurnDefaults(input.runtimePolicy.runtimeMode);
    const approvalPolicy =
      input.runtimePolicy.approvalPolicy === undefined
        ? runtimeModeDefaults.approvalPolicy
        : yield* decodeTurnApprovalPolicy(input.runtimePolicy.approvalPolicy);
    const baseSandboxPolicy =
      input.runtimePolicy.sandboxPolicy === undefined
        ? runtimeModeDefaults.sandboxPolicy
        : yield* decodeTurnSandboxPolicy(input.runtimePolicy.sandboxPolicy);
    const extraRoots = input.runtimePolicy.workspace?.extraRoots ?? [];
    const sandboxPolicy =
      baseSandboxPolicy?.type === "workspaceWrite" && extraRoots.length > 0
        ? {
            ...baseSandboxPolicy,
            writableRoots: [
              ...new Set([...(baseSandboxPolicy.writableRoots ?? []), ...extraRoots]),
            ],
          }
        : baseSandboxPolicy;
    const selectedEffort =
      getModelSelectionStringOptionValue(input.modelSelection, "reasoningEffort") ??
      codexDefaultReasoningEffortOverride(input.modelSelection.model);
    const effort =
      selectedEffort === undefined ? undefined : yield* decodeTurnReasoningEffort(selectedEffort);
    const serviceTier =
      input.omitServiceTier === true
        ? undefined
        : getCodexServiceTierOptionValue(input.modelSelection);
    // A chosen program goes as is, even one the model lacks, so Codex rejects it visibly.
    const cyberAccessProgram =
      input.cyberAccess === undefined
        ? undefined
        : [
            getModelSelectionStringOptionValue(input.modelSelection, "cyberAccessProgram"),
            input.cyberAccess.defaultProgram,
          ].find(isCodexCyberAccessProgram);
    // MCP-written app context must be quoted user input, not developer instructions.
    const appContext = Object.fromEntries(
      (input.appContext ?? []).map((entry) => [
        entry.key,
        { kind: "untrusted" as const, value: entry.text },
      ]),
    );
    const hobotnicaContext =
      input.hasHobotnicaMcp === true
        ? buildCodexAdditionalContext(
            {
              model: input.modelSelection.model,
              reasoningEffort: effort ?? undefined,
              forge: input.forge,
              subagent: input.subagent,
            },
            {
              browser: input.browserToolsAvailable === true,
            },
            input.chiefOfStaffScope === undefined
              ? input.heldChiefOfStaffInstructions === true
                ? "revoked"
                : undefined
              : input.runtimePolicy.workspaceAccess === "read_only"
                ? undefined
                : input.chiefOfStaffScope,
          )
        : undefined;
    // Its own entry, so the folder list reaches the model without Hobotnica's MCP tools too.
    const workspaceInstructions = buildWorkspaceInstructions({
      cwd: input.runtimePolicy.cwd,
      workspace: input.runtimePolicy.workspace,
      ...(((input.providerTurnOrdinal ?? 1) === 1 ||
        input.runtimePolicy.workspaceContext?.setupScript !== undefined) &&
      input.runtimePolicy.workspaceContext !== undefined
        ? { workspaceContext: input.runtimePolicy.workspaceContext }
        : {}),
    });
    const workspaceContext =
      workspaceInstructions === ""
        ? undefined
        : { hobotnica_workspace: { kind: "application" as const, value: workspaceInstructions } };
    const additionalContext =
      hobotnicaContext === undefined &&
      workspaceContext === undefined &&
      Object.keys(appContext).length === 0
        ? undefined
        : { ...hobotnicaContext, ...appContext, ...workspaceContext };
    return yield* decodeCodexTurnStartParams({
      threadId: input.nativeThreadId,
      input: input.codexInput,
      ...(additionalContext ? { additionalContext } : {}),
      cwd: input.runtimePolicy.cwd,
      model: input.modelSelection.model,
      // Catalogues can default summaries to "none", and turn/start overrides the user's config,
      // so pass theirs through or `auto`: some providers (Amazon Bedrock) reject `detailed`.
      summary: input.configuredReasoningSummary ?? "auto",
      // Omitting the reviewer on resume preserves the previous Auto reviewer.
      approvalsReviewer: runtimeModeDefaults.approvalsReviewer,
      ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
      ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
      ...(effort === undefined ? {} : { effort }),
      ...(serviceTier === undefined ? {} : { serviceTier }),
      // Codex keeps no per-thread choice for this, so every turn must carry it.
      ...(cyberAccessProgram === undefined ? {} : { cyberAccessProgram }),
      // Codex supplies its own mode instructions; send both modes to clear Plan on exit.
      collaborationMode: {
        mode: input.runtimePolicy.interactionMode,
        settings: {
          model: input.modelSelection.model,
          ...(effort === undefined ? {} : { reasoning_effort: effort }),
        },
      },
    });
  },
);

/** MCP startup grace in milliseconds; the 1 s default excludes cold npx/uvx servers from the first model request. */
export const CODEX_THREAD_CONFIG = {
  "tools.update_plan.enabled": true,
  mcp_optional_startup_grace_ms: 10_000,
  // Tool calls stop waiting on the detailed reasoning summary. Codex applies it only to its
  // built-in OpenAI provider and sends each summary section whole, not as token deltas.
  "features.concurrent_reasoning_summaries": true,
} as const;

// request_secret can wait an hour; keep Codex's MCP timeout above that.
const CODEX_HOBOTNICA_MCP_TOOL_TIMEOUT_SEC = 65 * 60;

export const CODEX_HOBOTNICA_MCP_SERVER = MCP_SERVER_ID;

// Holds Hobotnica tools Codex must call directly, never from Code Mode. Calls arrive as
// `hobotnica-direct.<tool>`; hobotnicaMcpToolPresentation.ts must keep resolving that form.
export const CODEX_HOBOTNICA_DIRECT_MCP_SERVER = MCP_DIRECT_SERVER_ID;

const CODEX_DIRECT_ONLY_HOBOTNICA_TOOLS = ["hobotnica_thread_wait", "delegate_task"];

const usesAstraContextWindow = (model: string) => codexModelFamily(model) === "gpt-6.3-astra";

export function codexSelectionTransition(
  current: string,
  target: string,
): ProviderSelectionTransitionPlan {
  // Codex ignores config on thread/resume while the native thread is still loaded.
  return usesAstraContextWindow(current) !== usesAstraContextWindow(target)
    ? { type: "restart_session" }
    : turnScopedSelectionTransition();
}

interface CodexThreadRuntimeInput {
  readonly threadId: ThreadId | null;
  readonly mcpSession: McpProviderSession.McpProviderSessionConfig | undefined;
  readonly stdioMcpServers?: ReadonlyArray<string>;
  readonly modelSelection?: { readonly model: string };
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly delegatedContextWindow?: number | undefined;
}

function codexContextWindow(input: CodexThreadRuntimeInput): number | undefined {
  if (input.threadId === null) return undefined;
  const delegated = IdAllocator.isDelegatedTaskThread(input.threadId);
  if (delegated && input.delegatedContextWindow !== undefined) return input.delegatedContextWindow;
  if (!input.modelSelection || !usesAstraContextWindow(input.modelSelection.model))
    return undefined;

  // Astra reports floor(95% of model_context_window) to the context meter.
  const usableTokens = delegated || input.runtimePolicy?.subagent ? 500_000 : 750_000;
  return Math.ceil(usableTokens / 0.95);
}

export function codexThreadRuntimeParams(input: CodexThreadRuntimeInput): {
  readonly cwd?: string;
  readonly model?: string;
  readonly config: Readonly<Record<string, Schema.Json>>;
} {
  const { mcpSession } = input;
  const contextWindow = codexContextWindow(input);
  const hobotnicaServer =
    mcpSession === undefined
      ? undefined
      : {
          url: mcpSession.endpoint,
          tool_timeout_sec: CODEX_HOBOTNICA_MCP_TOOL_TIMEOUT_SEC,
          http_headers: { Authorization: mcpSession.authorizationHeader },
        };
  return {
    ...(input.runtimePolicy?.cwd == null ? {} : { cwd: input.runtimePolicy.cwd }),
    ...(input.modelSelection === undefined ? {} : { model: input.modelSelection.model }),
    config: {
      ...CODEX_THREAD_CONFIG,
      ...(contextWindow === undefined ? {} : { model_context_window: contextWindow }),
      // One app-server serves many threads, so the id goes in per-thread shell config, not its env.
      ...(input.threadId === null
        ? {}
        : {
            [`shell_environment_policy.set.${THREAD_ID_ENV}`]: input.threadId,
            // Codex starts the user's stdio MCP servers per thread, outside the shell policy.
            ...Object.fromEntries(
              (input.stdioMcpServers ?? []).map((name) => [
                `mcp_servers.${name}.env.${THREAD_ID_ENV}`,
                input.threadId,
              ]),
            ),
          }),
      ...(hobotnicaServer === undefined
        ? {}
        : {
            // Override only Hobotnica's servers so launch-argument MCP servers survive.
            [`mcp_servers.${CODEX_HOBOTNICA_MCP_SERVER}`]: {
              ...hobotnicaServer,
              disabled_tools: CODEX_DIRECT_ONLY_HOBOTNICA_TOOLS,
            },
            // Code Mode runs a blocking wait or delegate wait as a nested call, and the model
            // keeps polling it. A second, direct-only registration makes it a plain tool call.
            [`mcp_servers.${CODEX_HOBOTNICA_DIRECT_MCP_SERVER}`]: {
              ...hobotnicaServer,
              enabled_tools: CODEX_DIRECT_ONLY_HOBOTNICA_TOOLS,
              omit_tools_from: ["code_mode", "deferred"],
            },
          }),
    },
  };
}
