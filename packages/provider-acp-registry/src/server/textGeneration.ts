import { TextGenerationError } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { readCustomModelEntries } from "@hobotnica/shared/model";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ProviderTextGeneration } from "@hobotnica/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@hobotnica/provider-core/server/textGenerationOperations";
import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import { findModelConfigOption } from "@hobotnica/provider-acp/server/runtimeModel";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_SESSION_MODE_OPTION_ID,
  flattenSelectChoices,
} from "@hobotnica/provider-acp/server/sessionConfig";
import * as EffectAcpErrors from "effect-acp/errors";

import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  acpRegistryPromptFailure,
  acpRegistryPromptResponseError,
  withGlmRateLimitAccounting,
  type AcpRegistryPromptFailureOptions,
} from "./adapter.ts";
import { AcpRegistryRuntimeCoordinator } from "./AcpRegistryRuntimeCoordinator.ts";
import { isGlmAcpRegistrySettings } from "./glmFlavor.ts";
import {
  makeAcpRegistryManagementRuntime,
  type AcpRegistryConfigurationProbeInput,
} from "./probe.ts";

const TIMEOUT = "3 minutes";
const isTextGenerationError = Schema.is(TextGenerationError);
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
/** A hidden session keeps the agent's default mode, whether or not the option has a category. */
const MODE_OPTION_IDS: ReadonlyArray<string> = ["mode", ACP_SESSION_MODE_OPTION_ID];
/** Model ids that keep the session's current model, as the session configuration treats them. */
const DEFAULT_MODEL_SENTINELS: ReadonlyArray<string> = ["", "default", "auto"];

/**
 * Opens the requested model, failing rather than answering with another one, then applies the
 * advertised model options. Mode options never apply: a hidden session keeps its default mode.
 */
const applyModelSelection = Effect.fn("AcpRegistryTextGeneration.applyModelSelection")(function* (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  request: Pick<TextGenerationOperations.Request<Schema.Top>, "operation" | "modelSelection">,
  customModels: ReadonlyArray<string>,
) {
  const unavailable = (detail: string) =>
    new TextGenerationError({ operation: request.operation, detail });
  const model = request.modelSelection.model;
  const modelOption = findModelConfigOption(yield* runtime.getConfigOptions);
  const modelState = started.sessionSetupResult.models;
  const currentModel = modelOption?.currentValue ?? modelState?.currentModelId;
  if (!DEFAULT_MODEL_SENTINELS.includes(model) && currentModel !== model) {
    const isCustomModel = customModels.includes(model);
    if (modelOption !== undefined) {
      if (
        !isCustomModel &&
        !flattenSelectChoices(modelOption.options).some((choice) => choice.value === model)
      ) {
        return yield* unavailable(`The ACP agent does not offer the model '${model}'.`);
      }
      yield* runtime.setConfigOption(modelOption.id, model, {
        allowUnlistedValue: isCustomModel,
      });
    } else if (modelState != null) {
      if (
        !isCustomModel &&
        !modelState.availableModels.some((choice) => choice.modelId === model)
      ) {
        return yield* unavailable(`The ACP agent does not offer the model '${model}'.`);
      }
      yield* runtime.setSessionModel(model);
    } else {
      return yield* unavailable(`The ACP agent cannot switch to the model '${model}'.`);
    }
  }
  const selections = request.modelSelection.options ?? [];
  if (selections.length === 0) return;
  const configOptions = yield* runtime.getConfigOptions;
  for (const selection of selections) {
    if (MODE_OPTION_IDS.includes(selection.id)) continue;
    const option = configOptions.find((candidate) => candidate.id === selection.id);
    // Model options union every model's; skip one this model does not advertise.
    if (option === undefined || option.category === "mode" || option.category === "model") {
      continue;
    }
    const value = selection.value === ACP_EMPTY_OPTION_VALUE ? "" : selection.value;
    if (
      option.type === "select" &&
      (typeof value !== "string" ||
        !flattenSelectChoices(option.options).some((choice) => choice.value === value))
    ) {
      continue;
    }
    if (option.currentValue === value) continue;
    yield* runtime.setConfigOption(option.id, value).pipe(
      Effect.catchIf(
        (error) => isAcpRequestError(error) && error.code === -32602,
        () => Effect.void,
      ),
    );
  }
});

export const runHiddenPrompt = Effect.fn("AcpRegistryTextGeneration.runHiddenPrompt")(
  function* (input: {
    readonly request: Pick<
      TextGenerationOperations.Request<Schema.Top>,
      "operation" | "responseTimeout" | "prompt"
    >;
    readonly runtime: Pick<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      "handleSessionUpdate" | "prompt"
    >;
    readonly coordinator: AcpRegistryRuntimeCoordinator["Service"] | undefined;
    readonly instanceId: AcpRegistryConfigurationProbeInput["instanceId"];
    readonly failureOptions: AcpRegistryPromptFailureOptions;
    readonly sessionId: string;
  }) {
    const { coordinator, instanceId, runtime } = input;
    if (coordinator !== undefined) yield* coordinator.awaitRateLimitCooldown(instanceId);
    let collecting = false;
    let output = "";
    yield* runtime.handleSessionUpdate(({ sessionId, update }) =>
      Effect.sync(() => {
        if (!collecting || sessionId !== input.sessionId) return;
        if (update.sessionUpdate === "agent_message" && update.content != null) {
          output = update.content
            .map((block) => (block.type === "text" ? block.text : ""))
            .join("");
        } else if (
          update.sessionUpdate === "agent_message_chunk" &&
          update.content.type === "text"
        ) {
          output += update.content.text;
        }
      }),
    );
    const collect: typeof runtime.prompt = (payload) => {
      collecting = true;
      return runtime.prompt(payload).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            collecting = false;
          }),
        ),
      );
    };
    const prompt =
      coordinator === undefined
        ? collect
        : withGlmRateLimitAccounting(coordinator, instanceId, input.failureOptions, collect);
    const response = yield* prompt({ prompt: [{ type: "text", text: input.request.prompt }] }).pipe(
      TextGenerationOperations.timeoutResponse(input.request),
    );
    return { response, text: output.trim() };
  },
);

export const makeAcpRegistryTextGeneration = Effect.fn("AcpRegistryTextGeneration.make")(function* (
  input: Omit<AcpRegistryConfigurationProbeInput, "cwd">,
) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const glm = isGlmAcpRegistrySettings(input.settings);
  const coordinator = glm
    ? Option.getOrUndefined(yield* Effect.serviceOption(AcpRegistryRuntimeCoordinator))
    : undefined;
  const failureOptions = {
    glm,
    homeDirectory,
    ...(input.sensitiveValues === undefined ? {} : { sensitiveValues: input.sensitiveValues }),
  };
  const run: TextGenerationOperations.Runner = Effect.fn("AcpRegistryTextGeneration.run")(
    function* (request) {
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-acp-text-" });
      const runtime = yield* makeAcpRegistryManagementRuntime({ ...input, cwd });
      // A hidden session must never act on the checkout.
      yield* runtime.handleRequestPermission(() =>
        Effect.succeed({ outcome: { outcome: "cancelled" } } as const),
      );
      const started = yield* runtime.start();
      yield* Effect.addFinalizer(() =>
        runtime
          .deleteSession(started.sessionId)
          .pipe(Effect.interruptible, Effect.timeout("5 seconds"), Effect.ignore),
      );
      yield* applyModelSelection(
        runtime,
        started,
        request,
        readCustomModelEntries(input.settings.customModels).map((entry) => entry.slug),
      );
      const { response, text } = yield* runHiddenPrompt({
        runtime,
        coordinator,
        instanceId: input.instanceId,
        failureOptions,
        sessionId: started.sessionId,
        request,
      });
      if (response.stopReason === "error") {
        const failure = acpRegistryPromptFailure(
          acpRegistryPromptResponseError(response.error),
          failureOptions,
        );
        return yield* new TextGenerationError({
          operation: request.operation,
          detail: `The ACP agent failed: ${failure.message}`,
          cause: failure,
        });
      }
      if (response.stopReason !== "end_turn") {
        return yield* new TextGenerationError({
          operation: request.operation,
          detail: `The ACP agent stopped before finishing its reply (${response.stopReason}).`,
        });
      }
      if (text.length === 0) {
        return yield* new TextGenerationError({
          operation: request.operation,
          detail: "The ACP agent returned no text.",
        });
      }
      return yield* TextGenerationOperations.decodeJsonReply(request, "ACP agent", text);
    },
    (effect, request) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: TIMEOUT,
          orElse: () =>
            Effect.fail(
              new TextGenerationError({
                operation: request.operation,
                detail: "The ACP agent did not answer in time.",
              }),
            ),
        }),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation: request.operation,
                detail: "The ACP text generation request failed.",
                cause,
              }),
        ),
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.provideService(FileSystem.FileSystem, fs),
      ),
  );
  return TextGenerationOperations.fromRunner("AcpRegistryTextGeneration", run, {
    timesResponse: true,
  }) satisfies ProviderTextGeneration;
});
