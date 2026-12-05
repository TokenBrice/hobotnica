import { defaultInstanceIdForDriver, ProviderDriverKind } from "@hobotnica/contracts";
import { readCustomModelEntries } from "@hobotnica/shared/model";
import { AcpRegistrySettings } from "../settings.ts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import {
  acpRegistryLiveCatalogKey,
  normalizeAcpRegistryCommands,
  normalizeAcpRegistryLiveConfiguration,
  normalizeAcpRegistryWebUrl,
} from "./probe.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import {
  acpErrorDataDetail,
  acpRegistryLocalExecutableName,
  acpRegistryMaxConcurrentDelegatedSessions,
  classifyAcpProviderErrorText,
  GLM_NATIVE_PERMISSION_MODE,
  GLM_OWNED_OPTION_IDS,
  glmUnfinishedStopMessage,
  glmUnsolicitedCancelFailure,
  isGenericAcpErrorMessage,
  isGlmAcpRegistrySettings,
  isGlmHttpMcpStartupError,
  isTransientRateLimitFailure,
  resolveAcpRegistryProcessEnvironment,
} from "./glmFlavor.ts";
import { sanitizeAcpStderrExcerpt } from "@hobotnica/provider-acp/server/stderr";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import { makeAcpNativeLoggerFactory } from "@hobotnica/provider-acp/server/nativeLogging";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@hobotnica/provider-core/server/adapterDriver";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@hobotnica/provider-acp/server/adapter";

export const ACP_REGISTRY_PROVIDER = ProviderDriverKind.make("acpRegistry");
export const ACP_REGISTRY_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(ACP_REGISTRY_PROVIDER);

const DEFAULT_ACP_REGISTRY_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({});
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export interface AcpRegistryAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: AcpRegistrySettings;
  readonly environment: NodeJS.ProcessEnv;
  /** Literal secrets redacted from the agent's stderr excerpts. */
  readonly sensitiveValues?: ReadonlyArray<string>;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
}

export interface AcpRegistryPromptFailureOptions {
  readonly glm?: boolean;
  /** Literal secrets redacted from the agent's error text. */
  readonly sensitiveValues?: ReadonlyArray<string>;
  readonly homeDirectory?: string;
}

/**
 * An agent's SDK can answer a thrown error with JSON-RPC's generic "Internal error" and the real
 * text in `data`; that text is surfaced, redacted, and classified. GLM text is also read for
 * Z.AI codes and wording, from `data` too when the message itself is not generic; other agents
 * classify only a leading HTTP status in that `data` text.
 */
export function acpRegistryPromptFailure(
  cause: unknown,
  options: AcpRegistryPromptFailureOptions = {},
) {
  if (!isAcpRequestError(cause)) {
    return makeProviderFailure({ cause, class: "provider_error" });
  }
  const redact = (text: string) =>
    sanitizeAcpStderrExcerpt(text, options.homeDirectory ?? "", {}, options.sensitiveValues);
  const glm = options.glm === true;
  const generic = isGenericAcpErrorMessage(cause.errorMessage);
  const dataDetail = generic || glm ? acpErrorDataDetail(cause.data, redact) : undefined;
  const detail = generic ? dataDetail : undefined;
  const message = detail ?? redact(cause.errorMessage);
  const classified =
    glm || detail !== undefined
      ? classifyAcpProviderErrorText(message, glm, generic ? undefined : dataDetail)
      : undefined;
  return makeProviderFailure({
    cause,
    message: message.length > 0 ? message : cause.errorMessage,
    code: classified?.code ?? String(cause.code),
    class: classified?.class ?? "provider_error",
    ...(classified === undefined
      ? {}
      : { retryable: classified.retryable, resetAt: classified.resetAt ?? null }),
  });
}

/** A `stopReason: "error"` response's error, as the request error `promptFailure` reads. */
export function acpRegistryPromptResponseError(error: EffectAcpSchema.PromptResponse["error"]) {
  return new EffectAcpErrors.AcpRequestError({
    code: error?.code ?? -32603,
    errorMessage: error?.message ?? "Provider turn failed.",
    ...(error?.data === undefined ? {} : { data: error.data }),
  });
}

function makeAcpRegistryRuntime(
  options: AcpRegistryAdapterV2Options,
  catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"],
) {
  return (
    input: AcpAdapterV2RuntimeInput,
  ): Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  > =>
    Effect.gen(function* () {
      const { processEnvironment, ...runtimeInput } = input;
      const resolved = yield* catalog
        .resolve(options.settings, input.cwd, options.environment)
        .pipe(
          Effect.mapError(
            (cause) =>
              new EffectAcpErrors.AcpSpawnError({
                command:
                  options.settings.commandPath || options.settings.agentId || ACP_REGISTRY_PROVIDER,
                cause,
              }),
          ),
        );
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          spawn:
            processEnvironment === undefined
              ? resolved.spawn
              : {
                  ...resolved.spawn,
                  env: { ...resolved.spawn.env, ...processEnvironment },
                },
          ...(options.settings.authMethodId ? { authMethodId: options.settings.authMethodId } : {}),
          ...(options.sensitiveValues === undefined
            ? {}
            : { sensitiveValues: options.sensitiveValues }),
          customModels: readCustomModelEntries(options.settings.customModels).map(
            (entry) => entry.slug,
          ),
        }),
      );
      return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
    });
}

export const makeAcpRegistryAdapterV2 = Effect.fn("makeAcpRegistryAdapterV2")(function* (
  options: AcpRegistryAdapterV2Options,
) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const runtimeCoordinator = Option.getOrUndefined(
    yield* Effect.serviceOption(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator),
  );
  const startupKey =
    options.settings.source === "local" ? `local:${options.instanceId}` : options.settings.agentId;
  const localExecutableName = acpRegistryLocalExecutableName(options.settings);
  const isGlm = isGlmAcpRegistrySettings(options.settings);
  if (localExecutableName.length > 0 && !isGlm) {
    yield* Effect.logWarning(
      "Local ACP executable name does not match GLM detection (expected glm or glm-acp-agent); per-turn prompt usage reporting and GLM permission mode ownership are disabled.",
      {
        instanceId: options.instanceId,
        commandPath: options.settings.commandPath,
        executableName: localExecutableName,
      },
    );
  }
  // GLM's permission modes are Hobotnica's; never publish them into the snapshot.
  const liveConfiguration: typeof normalizeAcpRegistryLiveConfiguration = (
    configOptions,
    modeState,
    modelState,
    normalizeOptions,
  ) =>
    isGlm
      ? normalizeAcpRegistryLiveConfiguration(
          configOptions.filter(
            (option) => option.category !== "mode" && !GLM_OWNED_OPTION_IDS.includes(option.id),
          ),
          undefined,
          modelState,
          normalizeOptions,
        )
      : normalizeAcpRegistryLiveConfiguration(
          configOptions,
          modeState,
          modelState,
          normalizeOptions,
        );
  const failureOptions: AcpRegistryPromptFailureOptions = {
    glm: isGlm,
    homeDirectory: yield* HostProcess.HomeDirectory,
    ...(options.sensitiveValues === undefined ? {} : { sensitiveValues: options.sensitiveValues }),
  };
  const promptFailure = (cause: unknown) => acpRegistryPromptFailure(cause, failureOptions);
  const makeRuntime = options.makeRuntime ?? makeAcpRegistryRuntime(options, catalog);
  // An in-memory, per-instance pause after a GLM 429. glm-acp-agent already retries its HTTP
  // calls and keeps a failed prompt's user message, so the prompt itself is never resent.
  const rateLimitCooldown = isGlm ? runtimeCoordinator : undefined;
  const flavor: AcpAdapterV2Flavor = {
    driver: ACP_REGISTRY_PROVIDER,
    capabilities: AcpProviderCapabilitiesV2,
    customModels: readCustomModelEntries(options.settings.customModels).map((entry) => entry.slug),
    compactViaAdvertisedCommand: true,
    promptFailure,
    // glm-acp-agent is the one agent whose per-turn usage a live probe has verified.
    ...(isGlm
      ? {
          reportsPerTurnPromptUsage: true,
          displayName: "GLM",
          ownedModelOptionIds: GLM_OWNED_OPTION_IDS,
          sessionModeForPolicy: () => GLM_NATIVE_PERMISSION_MODE,
          unfinishedStopMessage: glmUnfinishedStopMessage,
          unsolicitedCancelFailure: glmUnsolicitedCancelFailure,
          // Longer than glm-acp-agent's own 300 second stream idle timeout.
          promptInactivityTimeout: "15 minutes",
          // glm-acp-agent advertises HTTP MCP; an unreachable endpoint falls back to stdio.
          mcpOverHttp: true,
          retryWithoutHttpMcpOnStartupError: isGlmHttpMcpStartupError,
        }
      : {}),
    ...(rateLimitCooldown === undefined
      ? { makeRuntime }
      : {
          awaitPromptAdmission: rateLimitCooldown.awaitRateLimitCooldown(options.instanceId),
          makeRuntime: (input) =>
            makeRuntime(input).pipe(
              Effect.map((runtime) => ({
                ...runtime,
                prompt: (payload, promptOptions) =>
                  rateLimitCooldown.rateLimitEpoch(options.instanceId).pipe(
                    Effect.flatMap((admittedEpoch) => {
                      const recordIfRateLimited = (cause: unknown) =>
                        isTransientRateLimitFailure(promptFailure(cause))
                          ? rateLimitCooldown.recordRateLimit(options.instanceId, admittedEpoch)
                          : Effect.void;
                      return runtime.prompt(payload, promptOptions).pipe(
                        Effect.tap((result) => {
                          switch (result.stopReason) {
                            // ACP v2 reports a failed idle prompt as a response, not an error.
                            case "error":
                              return recordIfRateLimited(
                                acpRegistryPromptResponseError(result.error),
                              );
                            case "end_turn":
                            case "max_tokens":
                            case "max_turn_requests":
                              return rateLimitCooldown.clearRateLimit(
                                options.instanceId,
                                admittedEpoch,
                              );
                            default:
                              return Effect.void;
                          }
                        }),
                        Effect.tapError(recordIfRateLimited),
                      );
                    }),
                  ),
              })),
            ),
        }),
    ...(runtimeCoordinator === undefined
      ? {}
      : {
          onAvailableCommandsUpdate: (commands) =>
            runtimeCoordinator.publishAvailableCommands(
              options.instanceId,
              normalizeAcpRegistryCommands(commands),
            ),
          onSessionConfigurationUpdate: (configOptions, modeState, modelState, updateOptions) => {
            const normalized = liveConfiguration(configOptions, modeState, modelState);
            const catalogKey = acpRegistryLiveCatalogKey(normalized);
            const includeCatalog =
              catalogKey.length > 0 && catalogKey !== updateOptions?.lastCatalogKey;
            const published = includeCatalog
              ? normalized
              : liveConfiguration(configOptions, modeState, modelState, {
                  includeCatalog: false,
                });
            return runtimeCoordinator
              .publishLiveConfiguration(options.instanceId, published)
              .pipe(Effect.as(catalogKey.length > 0 ? catalogKey : null));
          },
          onUrlElicitation: ({ elicitationId, url, message }) => {
            const normalizedUrl = normalizeAcpRegistryWebUrl(url);
            if (normalizedUrl === undefined || elicitationId.trim().length === 0) {
              return Effect.succeed(false);
            }
            return runtimeCoordinator.requestUrlAuthentication(options.instanceId, {
              elicitationId: elicitationId.trim().slice(0, 256),
              url: normalizedUrl,
              message: message.trim().slice(0, 1_024),
            });
          },
          withRuntimeStartup: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            runtimeCoordinator.withForegroundStartup(startupKey, effect),
        }),
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
  const adapter = yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor,
    selfInvocation: options.selfInvocation,
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
  });
  const maxConcurrentDelegatedSessions = acpRegistryMaxConcurrentDelegatedSessions(
    options.settings,
  );
  return maxConcurrentDelegatedSessions === undefined
    ? adapter
    : ProviderAdapter.ProviderAdapterV2.of({ ...adapter, maxConcurrentDelegatedSessions });
});

export type AcpRegistryAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | AcpRegistrySupport.AcpRegistryCatalog
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const AcpRegistryAdapterV2Driver: ProviderAdapterDriver<
  AcpRegistrySettings,
  AcpRegistryAdapterV2DriverEnv
> = {
  driverKind: ACP_REGISTRY_PROVIDER,
  configSchema: AcpRegistrySettings,
  defaultConfig: (): AcpRegistrySettings => DEFAULT_ACP_REGISTRY_SETTINGS,
  create: Effect.fn("AcpRegistryAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<AcpRegistrySettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const nativeLogging = yield* makeAcpNativeLoggerFactory(
        ACP_REGISTRY_PROVIDER,
        providerEventLoggers.native,
      );
      const settings = { ...input.config, enabled: input.enabled };
      const { environment, sensitiveValues } = yield* resolveAcpRegistryProcessEnvironment({
        settings,
        instanceEnvironment: input.environment,
        hostEnvironment,
      });
      return yield* makeAcpRegistryAdapterV2({
        instanceId: input.instanceId,
        settings,
        environment,
        sensitiveValues,
        selfInvocation,
        continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
        nativeLogging,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: ACP_REGISTRY_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create ACP Registry adapter.",
              cause,
            }),
        ),
      ),
  ),
};
