import * as HostProcess from "@hobotnica/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@hobotnica/shared/nodeRuntime";
import {
  NonNegativeInt,
  type OrchestrationV2ProviderCapabilities,
  type RuntimeMode,
  type ThreadTokenUsageSnapshot,
} from "@hobotnica/contracts";
import { grokClient } from "../client.ts";
import { GrokSettings } from "../settings.ts";
import type * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { getModelSelectionStringOptionValue } from "@hobotnica/shared/model";

import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import { makeAcpNativeLoggerFactory } from "@hobotnica/provider-acp/server/nativeLogging";
import {
  applyGrokAcpModelSelection,
  currentGrokModelIdFromSessionSetup,
  grokApprovalOptions,
  grokAnswerablePermissionOptions,
  grokSensitiveValues,
  grokTargetModelId,
  makeGrokAcpRuntime,
  mergeGrokInstanceEnvironment,
  resolveGrokAcpBaseModelId,
} from "./acpSupport.ts";
import { grokReasoningOptionsFromModel } from "./status.ts";
import {
  grokPromptFailure,
  grokSteering,
  isXAiTaskCompletedWakeNotification,
  extractGrokPlanMarkdownFromToolCallData,
  extractXAiAcpBackgroundToolMutation,
  extractXAiAcpSubagentEndNotice,
  extractXAiAcpSubagentUpdate,
  extractXAiAskUserQuestionIdentity,
  extractXAiAskUserQuestions,
  extractXAiBackgroundTaskCompletion,
  extractXAiKilledBackgroundTasks,
  extractXAiMonitorTaskId,
  xAiBackgroundShellTaskId,
  isXAiPersistentMonitor,
  extractXAiExitPlanMarkdown,
  registerXAiSubagentFinished,
  makeXAiAskUserQuestionCancelledResponse,
  makeXAiAskUserQuestionResponse,
  makeXAiExitPlanModeCapturedResponse,
  normalizeXAiAcpToolCallState,
  registerXAiBackgroundTaskTracking,
  XAiAskUserQuestionRequest,
  XAiExitPlanModeRequest,
} from "./xaiAcpExtension.ts";
import { acpPermissionDisposition } from "@hobotnica/provider-acp/server/clientPolicy";
import {
  findModelConfigOption,
  sessionModelStateFromInitialize,
} from "@hobotnica/provider-acp/server/runtimeModel";
import { flattenSelectChoices } from "@hobotnica/provider-acp/server/sessionConfig";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@hobotnica/provider-core/server/adapterDriver";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@hobotnica/provider-acp/server/adapter";

const GROK_PROVIDER = grokClient.driverKind;
const GROK_DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS = 32;
const DEFAULT_GROK_SETTINGS = Schema.decodeSync(GrokSettings)({});

const GrokProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: false,
  },
  threads: {
    ...AcpProviderCapabilitiesV2.threads,
    canForkThread: false,
    canForkFromTurn: false,
  },
  turns: {
    ...AcpProviderCapabilitiesV2.turns,
    // `_x.ai/interject` lets the running tool finish; the model reads the message at its next step.
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    // Cancelling a Grok prompt kills its running foreground tool.
    supportsSteeringByInterruptRestart: false,
  },
} satisfies OrchestrationV2ProviderCapabilities;

interface GrokAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: GrokSettings;
  readonly environment: NodeJS.ProcessEnv;
  /** Literal secrets redacted from Grok's stderr and prompt errors. */
  readonly sensitiveValues?: ReadonlyArray<string>;
  readonly baseCwd: string;
  readonly hostPlatform: NodeJS.Platform;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
}

const registerGrokAcpExtensions: NonNullable<AcpAdapterV2Flavor["registerExtensions"]> = ({
  runtime,
  requestUserInput,
  applyBackgroundTaskMutation,
  finishSubagent,
  captureProposedPlan,
  lastProposedPlanMarkdown,
}) =>
  registerXAiBackgroundTaskTracking(runtime, applyBackgroundTaskMutation).pipe(
    Effect.andThen(registerXAiSubagentFinished(runtime, finishSubagent)),
    Effect.andThen(registerGrokAskUserQuestionExtensions({ runtime, requestUserInput })),
    Effect.andThen(
      registerGrokExitPlanModeExtensions({
        runtime,
        captureProposedPlan,
        lastProposedPlanMarkdown,
      }),
    ),
  );

// Capture the reverse-requested plan, then abandon the native gate to finish the turn.
const registerGrokExitPlanModeExtensions = ({
  runtime,
  captureProposedPlan,
  lastProposedPlanMarkdown,
}: Pick<
  AcpAdapterV2ExtensionContext,
  "runtime" | "captureProposedPlan" | "lastProposedPlanMarkdown"
>) =>
  Effect.forEach(
    ["x.ai/exit_plan_mode", "_x.ai/exit_plan_mode"] as const,
    (method) =>
      runtime.handleExtRequest(method, XAiExitPlanModeRequest, (params) =>
        Effect.gen(function* () {
          const fallback = yield* lastProposedPlanMarkdown;
          yield* captureProposedPlan({
            planMarkdown: extractXAiExitPlanMarkdown(params, fallback),
          });
          return makeXAiExitPlanModeCapturedResponse();
        }),
      ),
    { discard: true },
  );

const registerGrokAskUserQuestionExtensions = ({
  runtime,
  requestUserInput,
}: Pick<AcpAdapterV2ExtensionContext, "runtime" | "requestUserInput">) =>
  Effect.forEach(
    ["x.ai/ask_user_question", "_x.ai/ask_user_question"] as const,
    (method) =>
      runtime.handleExtRequest(method, XAiAskUserQuestionRequest, (params, requestContext) => {
        const identity = extractXAiAskUserQuestionIdentity(params);
        const questions = extractXAiAskUserQuestions(params).map((question) => ({
          ...question,
          options: [...question.options],
        }));
        return requestUserInput(
          {
            nativeItemId: `${identity.sessionId}:xai-question:${identity.toolCallId}`,
            nativeRequestId: identity.toolCallId,
            questions,
          },
          requestContext,
        ).pipe(
          Effect.flatMap(({ acknowledgeNativeResponse, answers }) =>
            Effect.succeed(
              answers === null
                ? makeXAiAskUserQuestionCancelledResponse()
                : makeXAiAskUserQuestionResponse(params, answers),
            ).pipe(Effect.tap(() => acknowledgeNativeResponse)),
          ),
        );
      }),
    { discard: true },
  );

/** Explicit policy overrides launch in ask mode so Grok cannot bypass Hobotnica approval checks. */
function grokLaunchRuntimeMode(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): RuntimeMode {
  return runtimePolicy.approvalPolicy === undefined && runtimePolicy.sandboxPolicy === undefined
    ? runtimePolicy.runtimeMode
    : "approval-required";
}

/** The capability id the composer stores Grok's reasoning effort under. */
const GROK_REASONING_EFFORT_OPTION_ID = "reasoningEffort";
const decodeGrokContextMetadata = Schema.decodeUnknownOption(
  Schema.Struct({ totalTokens: NonNegativeInt }),
);

function extractGrokContextUsage(
  notification: EffectAcpSchema.SessionNotification,
): ThreadTokenUsageSnapshot | undefined {
  const metadata = Option.getOrUndefined(decodeGrokContextMetadata(notification._meta));
  return metadata === undefined ? undefined : { usedTokens: metadata.totalTokens };
}

function isRejectedGrokEffort(error: EffectAcpErrors.AcpRequestError): boolean {
  return (
    error.code === -32602 ||
    (error.code !== -32000 &&
      error.code !== -32003 &&
      /^(?:invalid|unsupported|unknown) (?:params\b|(?:reasoning )?effort\b|(?:config )?option\b)/i.test(
        error.message.trim(),
      ))
  );
}

// Protocol 1 sends the effort as `session/set_model` metadata on every call: that response
// carries no config options, so there is no live effort to compare against. Newer protocols
// write the `thought_level` config option after the model switch. An effort the model does
// not offer, or that Grok refuses, is skipped with a warning and Grok's default applies.
const applyGrokSessionModelSelection: NonNullable<AcpAdapterV2Flavor["applyModelSelection"]> =
  Effect.fn("GrokAdapter.applyModelSelection")(function* ({
    runtime,
    startResult,
    modelSelection,
    modelWriteUnconfirmed,
  }) {
    const requestedModelId = modelSelection.model;
    const availableModels =
      startResult.sessionSetupResult.models?.availableModels ??
      sessionModelStateFromInitialize(startResult.initializeResult)?.availableModels;
    const availableModelIds = availableModels?.map((model) => model.modelId.trim());
    const requestedEffort = getModelSelectionStringOptionValue(
      modelSelection,
      GROK_REASONING_EFFORT_OPTION_ID,
    );
    const skipEffort = (detail: string) =>
      Effect.logWarning("Grok session skipped the requested reasoning effort", {
        sessionId: startResult.sessionId,
        reasoningEffort: requestedEffort,
        detail,
      });

    if (startResult.initializeResult.protocolVersion === 1) {
      const setup = startResult.sessionSetupResult;
      const currentModelId = currentGrokModelIdFromSessionSetup(setup);
      const targetModelId = grokTargetModelId(requestedModelId, currentModelId, availableModelIds);
      const targetModel = availableModels?.find((model) => model.modelId.trim() === targetModelId);
      const offeredEfforts =
        targetModel === undefined
          ? []
          : grokReasoningOptionsFromModel(targetModel).options.map((option) => option.value);
      const effort =
        requestedEffort !== undefined &&
        (offeredEfforts.length === 0 || offeredEfforts.includes(requestedEffort))
          ? requestedEffort
          : undefined;
      if (requestedEffort !== undefined && effort === undefined) {
        yield* skipEffort(`${targetModelId} does not offer it`);
      }
      const apply = (requestedReasoningEffort: string | undefined) =>
        applyGrokAcpModelSelection({
          runtime,
          currentModelId,
          requestedModelId,
          availableModelIds,
          requestedReasoningEffort,
          modelWriteUnconfirmed,
          mapError: (cause) => cause,
        });
      return yield* effort === undefined
        ? apply(undefined)
        : apply(effort).pipe(
            Effect.catchTags({
              AcpRequestError: (error) =>
                isRejectedGrokEffort(error)
                  ? skipEffort(error.message).pipe(Effect.andThen(apply(undefined)))
                  : Effect.fail(error),
            }),
          );
    }

    const modelConfigOption = findModelConfigOption(yield* runtime.getConfigOptions);
    const liveAvailableModelIds =
      modelConfigOption !== undefined
        ? flattenSelectChoices(modelConfigOption.options).map((option) => option.value.trim())
        : [];
    const mergedAvailableModelIds = [...(availableModelIds ?? []), ...liveAvailableModelIds];
    const appliedModelId = yield* applyGrokAcpModelSelection({
      runtime: { setSessionModel: (model) => runtime.setModel(model).pipe(Effect.as({})) },
      currentModelId: modelConfigOption?.currentValue,
      requestedModelId,
      availableModelIds: mergedAvailableModelIds.length > 0 ? mergedAvailableModelIds : undefined,
      modelWriteUnconfirmed,
      mapError: (cause) => cause,
    });
    if (requestedEffort === undefined) {
      return appliedModelId;
    }
    // Read after the model switch: the effort choices belong to the new model.
    const effortOption = (yield* runtime.getConfigOptions).find(
      (option) => option.type === "select" && option.category === "thought_level",
    );
    if (effortOption === undefined) {
      yield* skipEffort("the session has no reasoning effort option");
      return appliedModelId;
    }
    // setConfigOption rejects a value the option does not offer and skips the current one.
    yield* runtime.setConfigOption(effortOption.id, requestedEffort).pipe(
      Effect.catchTags({
        AcpRequestError: (error) =>
          isRejectedGrokEffort(error) ? skipEffort(error.message) : Effect.fail(error),
      }),
    );
    return appliedModelId;
  });

function makeGrokAcpAdapterFlavor(
  options: GrokAdapterV2Options,
  homeDirectory: string,
  binaryResolutionContext: Context.Context<FileSystem.FileSystem | Path.Path>,
): AcpAdapterV2Flavor {
  return {
    driver: GROK_PROVIDER,
    runtimeHarness: "Grok",
    capabilities: GrokProviderCapabilitiesV2,
    interruptPromptOnCancel: false,
    // User Stop restarts the process group; steering cancels softly to preserve background work.
    restartRuntimeAfterInterrupt: true,
    terminateRuntimeProcessGroupOnInterrupt: true,
    // Settled Grok sessions accept concurrent prompts; skip cancel to preserve background subagents.
    preserveRuntimeOnSettledInterrupt: true,
    // Grok accepts image blocks despite advertising promptCapabilities.image:false.
    supportsImagePrompts: true,
    supportsCompaction: true,
    steering: grokSteering,
    extractContextUsage: extractGrokContextUsage,
    resolveModelId: (selection) => resolveGrokAcpBaseModelId(selection.model),
    getModelContextWindow: (selection, session) => {
      if (selection.instanceId !== options.instanceId) return undefined;
      const modelId = resolveGrokAcpBaseModelId(selection.model);
      const models =
        session.sessionSetupResult.models ??
        sessionModelStateFromInitialize(session.initializeResult);
      const window = models?.availableModels.find((model) => model.modelId === modelId)?._meta
        ?.totalContextTokens;
      // contextWindows includes selectable larger windows; totalContextTokens is the default.
      return typeof window === "number" && Number.isSafeInteger(window) && window > 0
        ? window
        : undefined;
    },
    applyModelSelection: applyGrokSessionModelSelection,
    ownedModelOptionIds: [GROK_REASONING_EFFORT_OPTION_ID],
    makeRuntime:
      options.makeRuntime ??
      (({ runtimePolicy, processEnvironment, ...input }) =>
        makeGrokAcpRuntime({
          ...input,
          interruptPromptOnCancel: input.interruptPromptOnCancel ?? false,
          grokSettings: options.settings,
          environment: { ...options.environment, ...processEnvironment },
          ...(options.sensitiveValues === undefined
            ? {}
            : { sensitiveValues: options.sensitiveValues }),
          baseCwd: options.baseCwd,
          runtimeMode: grokLaunchRuntimeMode(runtimePolicy),
        }).pipe(Effect.provide(binaryResolutionContext))),
    // Auto prompts represent classifier refusals and must reach the user.
    permissionDisposition: (policy, request) =>
      grokLaunchRuntimeMode(policy) === "auto" ? "ask" : acpPermissionDisposition(policy, request),
    approvalOptions: grokApprovalOptions,
    answerablePermissionOptions: grokAnswerablePermissionOptions,
    promptFailure: (cause) => grokPromptFailure(cause, options.sensitiveValues),
    promptInactivityTimeout: "15 minutes",
    unfinishedStopMessage: (reason) =>
      reason === "context_window_exceeded"
        ? "Grok reached its context window limit. Compact the conversation or start a new thread, then retry."
        : undefined,
    registerExtensions: registerGrokAcpExtensions,
    extractSubagentUpdate: extractXAiAcpSubagentUpdate,
    extractSubagentEndNotice: extractXAiAcpSubagentEndNotice,
    normalizeToolCall: normalizeXAiAcpToolCallState,
    extractProposedPlanMarkdown: (toolCall) =>
      extractGrokPlanMarkdownFromToolCallData(toolCall.data, {
        platform: options.hostPlatform,
        environment: options.environment,
        homeDirectory,
      }),
    extractBackgroundTaskId: extractXAiMonitorTaskId,
    isBackgroundCommandTool: (toolCall) => xAiBackgroundShellTaskId(toolCall) !== undefined,
    extractBackgroundToolMutation: extractXAiAcpBackgroundToolMutation,
    extractBackgroundTaskCompletion: (toolCall) => [
      ...extractXAiBackgroundTaskCompletion(toolCall),
      ...extractXAiKilledBackgroundTasks(toolCall),
    ],
    isPersistentBackgroundTool: isXAiPersistentMonitor,
    isProviderWakeNotification: isXAiTaskCompletedWakeNotification,
    deferFinalizeForBackgroundWork: true,
    enablePostSettleContinuation: true,
  };
}

export const makeGrokAdapterV2 = Effect.fn("makeGrokAdapterV2")(function* (
  options: GrokAdapterV2Options,
) {
  const adapter = yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeGrokAcpAdapterFlavor(
      options,
      yield* HostProcess.HomeDirectory,
      yield* Effect.context<FileSystem.FileSystem | Path.Path>(),
    ),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
  return ProviderAdapter.ProviderAdapterV2.of({
    ...adapter,
    maxConcurrentDelegatedSessions:
      options.settings.maxConcurrentDelegatedSessions ??
      GROK_DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS,
  });
});

export type GrokAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const GrokAdapterV2Driver: ProviderAdapterDriver<GrokSettings, GrokAdapterV2DriverEnv> = {
  driverKind: GROK_PROVIDER,
  configSchema: GrokSettings,
  defaultConfig: (): GrokSettings => DEFAULT_GROK_SETTINGS,
  create: Effect.fn("GrokAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<GrokSettings>) {
      const { paths } = yield* ProviderHost.ProviderHost;
      const hostPlatform = yield* HostProcess.Platform;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const nativeLogging = yield* makeAcpNativeLoggerFactory(
        GROK_PROVIDER,
        providerEventLoggers.native,
      );
      const environment = yield* mergeGrokInstanceEnvironment(input.environment, {
        instanceId: input.instanceId,
        stateDir: paths.stateDir,
      });
      return yield* makeGrokAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment,
        sensitiveValues: grokSensitiveValues(input.environment, environment),
        baseCwd: paths.cwd,
        hostPlatform,
        selfInvocation,
        continuationRequests,
        nativeLogging,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: GROK_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Grok ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
};
