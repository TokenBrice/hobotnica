import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as ServerConfig from "../config.ts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ModelSelection, ProjectId, ProviderInstanceId } from "@hobotnica/contracts";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import { exhaustedUsageWindow } from "../lib/usageLimits.ts";
import { fallbackTextGenerationModelSelection } from "@hobotnica/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type { ProviderTextGeneration } from "@hobotnica/provider-core/server/textGeneration";
import { TextGenerationError } from "@hobotnica/contracts";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@hobotnica/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@hobotnica/provider-core/server/textGenerationOperations";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "hobotnica/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "cleanTranscript"
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
  settingsError?: { readonly detail: string },
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail:
                settingsError?.detail ?? `No provider instance registered for id '${instanceId}'.`,
              ...(settingsError === undefined ? {} : { cause: settingsError }),
            }),
          ),
    ),
  );

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cleanupDirectory = Effect.gen(function* () {
    const directory = Option.isSome(config)
      ? path.join(config.value.stateDir, "voice-cleanup")
      : undefined;
    if (directory) {
      yield* assertNotStockT3Home(directory);
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      if (
        (yield* fs.realPath(directory)) !==
        path.join(yield* fs.realPath(path.dirname(directory)), "voice-cleanup")
      ) {
        return yield* new TextGenerationError({
          operation: "cleanTranscript",
          detail: "Unsafe cleanup directory.",
        });
      }
      yield* fs.chmod(directory, 0o700);
    }
    // Isolate concurrent requests and discard any files a runner leaves behind.
    const cwd = yield* fs.makeTempDirectoryScoped({ directory, prefix: "voice-" });
    yield* fs.chmod(cwd, 0o700);
    return cwd;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: "cleanTranscript",
          detail: "Could not prepare the transcript cleanup directory.",
          cause,
        }),
    ),
  );
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    const textGeneratorResult = yield* Effect.result(textGenerators.runner(selection.instanceId));
    if (Result.isSuccess(textGeneratorResult) && textGeneratorResult.success !== undefined) {
      return yield* invoke(
        TextGenerationOperations.fromRunner("TextGenerator", textGeneratorResult.success),
        selection,
      );
    }
    const textGeneratorSettingsError = Result.isFailure(textGeneratorResult)
      ? textGeneratorResult.failure
      : undefined;
    if (operation === "cleanTranscript") {
      // Consent covers only this exact instance and model. Never consult fallback routing.
      return yield* installationGate.execute(
        selection.instanceId,
        Effect.gen(function* () {
          const instance = yield* registry.getInstance(selection.instanceId);
          const selected = instance ? yield* instance.snapshot.getSnapshot : undefined;
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  operation,
                  detail: "Could not read provider settings.",
                  cause,
                }),
            ),
          );
          if (
            !instance?.enabled ||
            !selected?.enabled ||
            selected.instanceId !== selection.instanceId ||
            !selected.installed ||
            selected.status === "error" ||
            selected.status === "disabled" ||
            selected.auth.status === "unauthenticated" ||
            !isProviderAvailable(selected) ||
            !resolveProjectProviderInstanceEnabled(
              settings,
              projectId ?? null,
              selection.instanceId,
            ) ||
            !isProviderTextGenerationCapable(selected) ||
            selected.models.find((model) => model.slug === selection.model)
              ?.supportsTextGeneration === false ||
            exhaustedUsageWindow(
              selected,
              DateTime.toEpochMillis(yield* DateTime.now),
              selection.model,
            )
          ) {
            return yield* new TextGenerationError({
              operation,
              detail: "The selected transcript cleanup provider is unavailable.",
            });
          }
          return yield* invoke(instance.textGeneration, selection);
        }),
      );
    }
    const snapshots = yield* registry.listInstances.pipe(
      Effect.flatMap((instances) =>
        Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot),
      ),
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
    const selectedDisabled = selected?.enabled === false;
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      selectedDisabled ||
      (selected?.enabled === true &&
        (!isProviderTextGenerationCapable(selected) ||
          selected.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated"))));
    if (unusable || exhaustedUsageWindow(selected, now, selection.model)) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read fallback model settings.",
              cause,
            }),
        ),
      );
      const rejected = selection;
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, _driver, model) => {
            const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              (sameInstance ? model !== rejected.model : instanceId !== rejected.instanceId) &&
              provider?.enabled === true &&
              resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.status !== "error" &&
              isProviderAvailable(provider) &&
              isProviderTextGenerationCapable(provider) &&
              provider.models.find((candidate) => candidate.slug === model)
                ?.supportsTextGeneration !== false &&
              !exhaustedUsageWindow(provider, now, model)
            );
          },
          { defaultModelSelection: settings.defaultModelSelection },
        );
      // Another instance first; the rejected instance's other models only when none qualifies.
      selection = fallbackWhere(false) ?? fallbackWhere(true) ?? selection;
    }
    if (selectedDisabled && selection.instanceId === selected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers & Auth.",
      });
    }
    return yield* installationGate.execute(
      selection.instanceId,
      resolveInstance(registry, operation, selection.instanceId, textGeneratorSettingsError).pipe(
        Effect.flatMap((service) => invoke(service, selection)),
      ),
    );
  });
  return TextGeneration.of({
    cleanTranscript: Effect.fn("TextGeneration.cleanTranscript")(function (input) {
      return generate("cleanTranscript", input.modelSelection, input.projectId, (service) =>
        cleanupDirectory.pipe(
          Effect.flatMap((cwd) => service.cleanTranscript({ ...input, cwd })),
          Effect.scoped,
        ),
      );
    }),
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function* (input) {
      // The provider starts its own limit only once the installation gate lets the call in, so the
      // wait for a provider update needs one too.
      const admitted = yield* Deferred.make<void>();
      const admissionTimeout = Deferred.await(admitted).pipe(
        TextGenerationOperations.timeoutResponse({
          operation: "generateBranchName",
          responseTimeout: input.responseTimeout,
        }),
        Effect.andThen(Effect.never),
      );
      return yield* generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          Deferred.succeed(admitted, undefined).pipe(
            Effect.andThen(service.generateBranchName({ ...input, modelSelection })),
          ),
      ).pipe(Effect.raceFirst(admissionTimeout));
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        (textGeneration, modelSelection) =>
          Effect.gen(function* () {
            const linkedContext =
              input.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({
              ...input,
              linkedContext,
              modelSelection,
            });
          }),
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
