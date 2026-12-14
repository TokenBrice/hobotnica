import { type ModelSelection, type ThreadId, isRuntimeModeAbove } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { findModelConfigOption } from "./runtimeModel.ts";
import { acpSessionDispatch } from "./acpCapabilities.ts";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_SESSION_MODE_OPTION_ID,
  flattenSelectChoices,
} from "./sessionConfig.ts";
import type * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { readNegotiatedFlag, isAcpPlanModeId } from "./acpAdapterHelpers.ts";
import type { AcpOps, AcpSessionContext } from "./acpSession.ts";

/**
 * Raised when an agent does not accept the session's model selection: the
 * session's model option does not offer it, or the agent answers the write
 * with invalid params. `makeProviderFailure` shows its message to the user;
 * the agent's reply stays on `cause`.
 */
export class AcpModelSelectionError extends Schema.TaggedError<AcpModelSelectionError>()(
  "AcpModelSelectionError",
  {
    model: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The agent did not accept the model "${this.model}". Choose another model for this provider, then retry.`;
  }
}

export const isAcpModelSelectionError = Schema.is(AcpModelSelectionError);

export function makeAcpSessionSetupOps(ctx: AcpSessionContext) {
  const { flavor, continuationRequests } = ctx.adapter;
  const {
    lastPublishedCatalogKey,
    sessionConfigurationPublishPermit,
    activeSessionSetup,
    agentRequests,
  } = ctx.state;

  const resetPublishedCatalogKey = Ref.update(lastPublishedCatalogKey, (current) => ({
    epoch: current.epoch + 1,
    key: null,
  }));
  // Per-update session config publication shares the enclosing session update/config span.
  const publishSessionConfiguration = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) {
    const onSessionConfigurationUpdate = flavor.onSessionConfigurationUpdate;
    if (onSessionConfigurationUpdate === undefined) return;
    yield* sessionConfigurationPublishPermit.withPermit(
      Effect.gen(function* () {
        const { epoch, key } = yield* Ref.get(lastPublishedCatalogKey);
        const configOptions = yield* targetRuntime.getConfigOptions;
        const modeState = yield* targetRuntime.getModeState;
        const modelState = (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models;
        const nextKey = yield* onSessionConfigurationUpdate(configOptions, modeState, modelState, {
          lastCatalogKey: key,
        });
        if (nextKey === null || typeof nextKey === "string") {
          yield* Ref.update(lastPublishedCatalogKey, (current) =>
            current.epoch === epoch ? { epoch, key: nextKey } : current,
          );
        }
      }),
    );
  });
  const setActiveSessionSetup = Effect.fnUntraced(function* (
    setup: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  ) {
    ctx.cell.postSettleContinuationEnabled =
      continuationRequests !== undefined &&
      readNegotiatedFlag(flavor.enablePostSettleContinuation, setup.initializeResult);
    ctx.cell.defersFinalizeForBackgroundWork = readNegotiatedFlag(
      flavor.deferFinalizeForBackgroundWork,
      setup.initializeResult,
    );
    ctx.cell.rootForegroundWork = undefined;
    ctx.cell.sessionModelWriteUnconfirmed = false;
    agentRequests.clear();
    yield* Ref.set(activeSessionSetup, setup);
    yield* resetPublishedCatalogKey;
    yield* ctx.cell.renegotiateSession(setup);
  });
  const readModes = Effect.gen(function* () {
    const modes = new Map<string, string>();
    for (const option of yield* ctx.cell.runtime.getConfigOptions) {
      if (
        option.type === "select" &&
        (option.category === "mode" || option.category === "collaboration_mode")
      ) {
        modes.set(option.id, option.currentValue);
      }
    }
    const modeId = (yield* ctx.cell.runtime.getModeState)?.currentModeId;
    if (modeId !== undefined && !modes.has(ACP_SESSION_MODE_OPTION_ID)) {
      modes.set(ACP_SESSION_MODE_OPTION_ID, modeId);
    }
    return modes;
  });
  return {
    resetPublishedCatalogKey,
    publishSessionConfiguration,
    setActiveSessionSetup,
    readModes,
  } satisfies Pick<
    AcpOps,
    | "resetPublishedCatalogKey"
    | "publishSessionConfiguration"
    | "setActiveSessionSetup"
    | "readModes"
  >;
}

export function makeAcpSessionConfigurationOps(ctx: AcpSessionContext) {
  const { readMcpContext, driver, pooled, flavor } = ctx.adapter;
  const {
    initialSessionActivationFailure,
    activeSessionId,
    loadingSessionId,
    activeSessionSetup,
    activeSelection,
    nativeBuildConfigurationBySessionId,
    configuredModes,
    configuredRuntimeMode,
  } = ctx.state;

  const activateSession = Effect.fnUntraced(function* (
    sessionId: string,
    threadId: ThreadId | null,
  ) {
    const initialFailure = yield* Ref.modify(initialSessionActivationFailure, (failure) =>
      failure?.sessionId === sessionId ? [failure.error, null] : [undefined, failure],
    );
    if (initialFailure !== undefined) {
      return yield* initialFailure;
    }
    ctx.ops.prepareTerminalEnvironment(yield* readMcpContext(threadId), sessionId);
    // A runtime with no active session (a restart's) has not started; its own session setup
    // attached HTTP MCP, so a stdio retry needs a fresh one.
    const respawnRuntime = (yield* Ref.get(activeSessionId)) === null;
    yield* Ref.set(loadingSessionId, sessionId);
    // A restart's fresh runtime negotiates its own capabilities; the published ones belong to
    // the runtime that set up the active session and change only once this setup is adopted.
    const dispatch = Effect.suspend(
      (): Effect.Effect<
        { readonly canLoadSession: boolean; readonly canResumeSession: boolean },
        EffectAcpErrors.AcpError
      > =>
        respawnRuntime
          ? Effect.map(ctx.cell.runtime.initialize(), (initializeResult) =>
              acpSessionDispatch(initializeResult, pooled),
            )
          : Effect.succeed(ctx.cell.negotiated),
    );
    const cannotReopen = new ProviderAdapter.ProviderAdapterProtocolError({
      driver,
      detail: `ACP driver cannot load or resume session ${sessionId}`,
    });
    const activated = yield* Effect.gen(function* () {
      const { canLoadSession, canResumeSession } = yield* dispatch;
      if (!canLoadSession && !canResumeSession) return yield* cannotReopen;
      yield* ctx.cell.reportStartupPhase("resume");
      if (pooled) return yield* ctx.ops.startAcpRuntime(threadId, sessionId);
      const reopened = yield* ctx.ops.withHttpMcpFallback(
        threadId,
        (mcpContext) =>
          Effect.gen(function* () {
            const activationOptions = yield* ctx.ops.activateMcpContext(mcpContext);
            // An HTTP MCP fallback may have spawned yet another runtime.
            const current = yield* dispatch;
            if (current.canLoadSession) {
              return yield* ctx.cell.runtime.loadSession(sessionId, activationOptions);
            }
            if (!current.canResumeSession) return null;
            return yield* ctx.cell.runtime.resumeSession(sessionId, activationOptions);
          }),
        { respawnRuntime },
      );
      if (reopened === null) return yield* cannotReopen;
      return reopened;
    }).pipe(
      Effect.onError(() => Ref.set(loadingSessionId, null)),
      Effect.ensuring(Effect.suspend(() => ctx.cell.reportStartupPhase(undefined))),
    );
    ctx.ops.rememberTerminalEnvironment(activated.sessionId, yield* readMcpContext(threadId));
    return activated;
  });

  /** The native mode the policy needs, as the agent will report it once written. */
  const resolvePolicySessionMode = Effect.fnUntraced(function* (
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ) {
    const policyMode = flavor.sessionModeForPolicy?.(runtimePolicy);
    if (policyMode === undefined || flavor.nativeSessionMode === undefined) return policyMode;
    return flavor.nativeSessionMode(policyMode, yield* ctx.cell.runtime.getModeState);
  });

  // Both the legacy mode state and every mode option must report the mode.
  const liveModeIds = Effect.gen(function* () {
    const modeIds = new Set<string>();
    const state = yield* ctx.cell.runtime.getModeState;
    if (state !== undefined) modeIds.add(state.currentModeId);
    for (const option of yield* ctx.cell.runtime.getConfigOptions) {
      if (option.type === "select" && option.category === "mode") {
        modeIds.add(option.currentValue);
      }
    }
    return [...modeIds];
  });

  // Modes known to be permission levels are also bounded by the thread's runtime mode.
  const runtimeModeCeiling = (runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy) =>
    flavor.runtimeModeForSessionMode === undefined ||
    (runtimePolicy.maxRuntimeMode !== undefined &&
      isRuntimeModeAbove(runtimePolicy.runtimeMode, runtimePolicy.maxRuntimeMode))
      ? runtimePolicy.maxRuntimeMode
      : runtimePolicy.runtimeMode;

  /** Refuses to prompt while either live mode representation is broader than the policy. */
  const assertPolicyModePermitted = Effect.fnUntraced(function* (
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ) {
    const policyMode = yield* resolvePolicySessionMode(runtimePolicy);
    if (policyMode === undefined) return;
    const ceiling = runtimeModeCeiling(runtimePolicy);
    const permitted = (modeId: string) => {
      if (modeId === policyMode) return true;
      if (runtimePolicy.interactionMode === "plan" && isAcpPlanModeId(modeId)) return true;
      const granted = flavor.runtimeModeForSessionMode?.(modeId);
      return (
        granted !== undefined && (ceiling === undefined || !isRuntimeModeAbove(granted, ceiling))
      );
    };
    const broader = (yield* liveModeIds).find((modeId) => !permitted(modeId));
    if (broader !== undefined) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver,
        detail: `The agent reported the ${broader} mode, which its permission policy does not allow.`,
      });
    }
  });

  const validateModelSelection = Effect.fn("AcpAdapterV2.validateModelSelection")(function* (
    modelSelection: ModelSelection,
  ) {
    const model = flavor.resolveModelId?.(modelSelection) ?? modelSelection.model;
    if (
      flavor.applyModelSelection !== undefined ||
      model.length === 0 ||
      model === "default" ||
      model === "auto" ||
      flavor.customModels?.includes(model) === true
    )
      return;
    const option = findModelConfigOption(yield* ctx.cell.runtime.getConfigOptions);
    const models = (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models;
    const available =
      option?.type === "select"
        ? flattenSelectChoices(option.options).some((choice) => choice.value === model)
        : models?.availableModels.some((choice) => choice.modelId === model);
    if (available === false) {
      return yield* new AcpModelSelectionError({
        model: modelSelection.model,
        cause: EffectAcpErrors.AcpRequestError.invalidParams(
          "The requested model is not available in this session.",
        ),
      });
    }
  });

  const configureSession = Effect.fnUntraced(function* (
    startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    modelSelection: ModelSelection,
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ) {
    yield* Ref.set(activeSelection, null);
    yield* validateModelSelection(modelSelection);
    const requestedModel = flavor.resolveModelId?.(modelSelection) ?? modelSelection.model;
    // Invalid params is the agent refusing the value, and the runtime
    // raises the same code when the session's model option does not offer
    // it. Other failures, such as sign-in or a lost connection, keep their
    // own error.
    const rejectedModel = (error: EffectAcpErrors.AcpError) =>
      error._tag === "AcpRequestError" && error.code === -32602
        ? new AcpModelSelectionError({ model: modelSelection.model, cause: error })
        : error;
    let appliedModel: string | undefined;
    if (flavor.applyModelSelection !== undefined) {
      appliedModel = yield* flavor
        .applyModelSelection({
          runtime: ctx.cell.runtime,
          startResult,
          modelSelection,
          modelWriteUnconfirmed: ctx.cell.sessionModelWriteUnconfirmed,
        })
        .pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              ctx.cell.sessionModelWriteUnconfirmed = true;
            }),
          ),
          Effect.mapError(rejectedModel),
        );
      ctx.cell.sessionModelWriteUnconfirmed = false;
    } else if (requestedModel.length > 0) {
      // Stored catalog choices can expire; explicitly configured custom IDs
      // are validated by the agent instead.
      const isCustomModel = flavor.customModels?.includes(requestedModel) === true;
      const modelOption = findModelConfigOption(yield* ctx.cell.runtime.getConfigOptions);
      const modelState = startResult.sessionSetupResult.models;
      if (modelOption?.type === "select") {
        if (
          isCustomModel ||
          flattenSelectChoices(modelOption.options).some(
            (choice) => choice.value === requestedModel,
          )
        ) {
          yield* ctx.cell.runtime
            .setConfigOption(modelOption.id, requestedModel)
            .pipe(Effect.mapError(rejectedModel));
          appliedModel = requestedModel;
        }
      } else if (
        modelState != null &&
        (isCustomModel ||
          modelState.availableModels.some((model) => model.modelId === requestedModel))
      ) {
        if (ctx.cell.sessionModelWriteUnconfirmed || modelState.currentModelId !== requestedModel) {
          yield* ctx.cell.runtime.setSessionModel(requestedModel).pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                ctx.cell.sessionModelWriteUnconfirmed = true;
              }),
            ),
            Effect.mapError(rejectedModel),
          );
          ctx.cell.sessionModelWriteUnconfirmed = false;
        }
        appliedModel = requestedModel;
      }
    }
    if (appliedModel !== undefined) {
      const applied = appliedModel;
      yield* Ref.update(activeSessionSetup, (setup) => {
        if (setup === null) {
          return setup;
        }
        const models = setup.sessionSetupResult.models;
        if (models == null || models.currentModelId === applied) {
          return setup;
        }
        return {
          ...setup,
          sessionSetupResult: {
            ...setup.sessionSetupResult,
            models: { ...models, currentModelId: applied },
          },
        };
      });
    }
    const configOptions = yield* ctx.cell.runtime.getConfigOptions;
    // A picked mode applies only when the flavor places it within the bound; an unknown mode
    // could be the agent's own skip-approval mode, and model options cannot widen the bound.
    const ceiling = runtimeModeCeiling(runtimePolicy);
    const isModeChoice = (id: string) =>
      id === ACP_SESSION_MODE_OPTION_ID ||
      configOptions.some(
        (option) =>
          option.id === id &&
          (option.category === "mode" || option.category === "collaboration_mode"),
      );
    const withinCeiling = (selection: { readonly id: string; readonly value: unknown }) => {
      if (ceiling === undefined || ceiling === "full-access" || !isModeChoice(selection.id)) {
        return true;
      }
      const granted =
        typeof selection.value === "string"
          ? flavor.runtimeModeForSessionMode?.(selection.value)
          : undefined;
      return granted !== undefined && !isRuntimeModeAbove(granted, ceiling);
    };
    const optionSelections = (modelSelection.options ?? []).flatMap((selection) => {
      if (flavor.ownedModelOptionIds?.includes(selection.id) === true) return [];
      if (!withinCeiling(selection)) return [];
      return [selection.value === ACP_EMPTY_OPTION_VALUE ? { ...selection, value: "" } : selection];
    });
    const availableConfigIds = new Set(configOptions.map((option) => option.id));
    const hasNativeConfigWithSyntheticModeId = availableConfigIds.has(ACP_SESSION_MODE_OPTION_ID);
    const modeSelection = hasNativeConfigWithSyntheticModeId
      ? undefined
      : optionSelections.find((selection) => selection.id === ACP_SESSION_MODE_OPTION_ID);
    const configSelections = hasNativeConfigWithSyntheticModeId
      ? optionSelections
      : optionSelections.filter((selection) => selection.id !== ACP_SESSION_MODE_OPTION_ID);
    // Probe descriptors union models; skip options absent from the live session and use agent defaults.
    const unsupportedConfigIds = configSelections
      .map((selection) => selection.id)
      .filter((id) => !availableConfigIds.has(id));
    if (unsupportedConfigIds.length > 0) {
      yield* Effect.logWarning("ACP session does not expose requested configuration option(s)", {
        driver,
        sessionId: startResult.sessionId,
        optionIds: unsupportedConfigIds,
      });
    }
    for (const selection of configSelections) {
      if (!availableConfigIds.has(selection.id)) continue;
      // Advertised values union models; skip per-model rejections instead of failing session open.
      const option = configOptions.find((candidate) => candidate.id === selection.id);
      if (option !== undefined && option.type === "select" && typeof selection.value === "string") {
        const advertisedValues = option.options.flatMap((entry) =>
          "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
        );
        if (!advertisedValues.includes(selection.value)) continue;
      }
      yield* ctx.cell.runtime.setConfigOption(selection.id, selection.value).pipe(
        Effect.catchTags({
          AcpRequestError: (error) =>
            error.code === -32602
              ? Effect.logWarning("ACP session rejected a configuration option value", {
                  optionId: selection.id,
                  value: selection.value,
                  detail: error.message,
                })
              : Effect.fail(error),
        }),
      );
    }
    const policyMode = yield* resolvePolicySessionMode(runtimePolicy);
    if (policyMode !== undefined) {
      const policyModeHolds = Effect.map(liveModeIds, (modeIds) =>
        modeIds.every((modeId) => modeId === policyMode),
      );
      // A mode update the agent sent during the write outranks its reply; reapply once, then
      // refuse to prompt in a mode the policy does not own.
      yield* ctx.cell.runtime.setMode(policyMode);
      if (!(yield* policyModeHolds)) yield* ctx.cell.runtime.setMode(policyMode);
      if (!(yield* policyModeHolds)) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail: `The agent left the ${policyMode} mode its permission policy requires.`,
        });
      }
    }
    // The runtime skips a mode that is already applied, and resends one whose last write
    // failed and may have landed late.
    const modeState = yield* ctx.cell.runtime.getModeState;
    if (
      modeSelection !== undefined &&
      typeof modeSelection.value === "string" &&
      modeState?.availableModes.some((mode) => mode.id === modeSelection.value) === true
    ) {
      yield* ctx.cell.runtime.setMode(modeSelection.value);
    }
    const effectiveModeState = yield* ctx.cell.runtime.getModeState;
    const effectiveConfigOptions = yield* ctx.cell.runtime.getConfigOptions;
    const planSensitiveOptions = effectiveConfigOptions.filter(
      (
        option,
      ): option is Extract<EffectAcpSchema.SessionConfigOption, { readonly type: "select" }> =>
        option.type === "select" &&
        (option.category === "mode" || option.category === "collaboration_mode"),
    );
    if (runtimePolicy.interactionMode === "plan") {
      if (!nativeBuildConfigurationBySessionId.has(startResult.sessionId)) {
        nativeBuildConfigurationBySessionId.set(startResult.sessionId, {
          ...(effectiveModeState === undefined ? {} : { modeId: effectiveModeState.currentModeId }),
          configOptions: planSensitiveOptions.map((option) => ({
            id: option.id,
            value: option.currentValue,
          })),
        });
      }
      const planMode = effectiveModeState?.availableModes.find((mode) => isAcpPlanModeId(mode.id));
      if (planMode !== undefined) {
        yield* ctx.cell.runtime.setMode(planMode.id);
      }
      for (const option of planSensitiveOptions) {
        const choices = option.options.flatMap((entry) =>
          "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
        );
        const requested = choices.find(isAcpPlanModeId);
        if (requested !== undefined && option.currentValue !== requested) {
          yield* ctx.cell.runtime.setConfigOption(option.id, requested);
        }
      }
    } else {
      const nativeBuild = nativeBuildConfigurationBySessionId.get(startResult.sessionId);
      if (nativeBuild !== undefined) {
        if (
          policyMode === undefined &&
          nativeBuild.modeId !== undefined &&
          effectiveModeState?.availableModes.some((mode) => mode.id === nativeBuild.modeId) === true
        ) {
          yield* ctx.cell.runtime.setMode(nativeBuild.modeId);
        }
        for (const saved of nativeBuild.configOptions) {
          const option = effectiveConfigOptions.find(
            (candidate) => candidate.type === "select" && candidate.id === saved.id,
          );
          if (
            option === undefined ||
            option.type !== "select" ||
            (policyMode !== undefined && option.category === "mode")
          )
            continue;
          const choices = option.options.flatMap((entry) =>
            "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
          );
          if (option.currentValue !== saved.value && choices.includes(saved.value)) {
            yield* ctx.cell.runtime.setConfigOption(option.id, saved.value);
          }
        }
        nativeBuildConfigurationBySessionId.delete(startResult.sessionId);
      }
    }
    // Plan entry and option writes can race a mode update too; never prompt in a broader mode.
    yield* assertPolicyModePermitted(runtimePolicy);
    yield* validateModelSelection(modelSelection);
    yield* Ref.set(configuredModes, yield* ctx.ops.readModes);
    yield* Ref.set(configuredRuntimeMode, runtimePolicy.runtimeMode);
    yield* ctx.ops.publishSessionConfiguration(ctx.cell.runtime);
  });
  return {
    activateSession,
    validateModelSelection,
    configureSession,
    resolvePolicySessionMode,
    assertPolicyModePermitted,
  } satisfies Pick<
    AcpOps,
    | "activateSession"
    | "validateModelSelection"
    | "configureSession"
    | "resolvePolicySessionMode"
    | "assertPolicyModePermitted"
  >;
}
