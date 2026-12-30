import type { ServerProviderModel } from "@hobotnica/contracts";
import { acpProviderOptionDescriptors } from "@hobotnica/provider-acp/server/sessionConfig";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ProviderProbeResult,
} from "@hobotnica/provider-core/server/snapshotProbe";
import {
  catalogServerModel,
  type ProviderCatalog,
} from "@hobotnica/provider-core/server/ModelCatalog";
import { resolveSpawnCommand } from "@hobotnica/shared/shell";
import type * as Wire from "effect-acp/compat";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import { deepseekClient } from "../client.ts";
import type { DeepSeekSettings } from "../settings.ts";
import {
  DEEPSEEK_API_KEY,
  DEEPSEEK_REASONING_EFFORT,
  DEEPSEEK_SUPPORTED_RUNTIME_MODES,
  deepSeekModelChoices,
  deepSeekSelectOption,
} from "./acpSupport.ts";
import { isExcludedDeepSeekModel } from "./modelFilter.ts";

export const deepSeekOfflineModels = (catalog: ProviderCatalog | undefined) =>
  catalog?.models
    .filter((entry) => !isExcludedDeepSeekModel(entry.slug))
    .map((entry) => catalogServerModel(catalog, entry)) ?? [];

export function deepSeekLiveModels(
  options: ReadonlyArray<Wire.SessionConfigOption>,
  previous: ReadonlyArray<ServerProviderModel>,
  offline: ReadonlyArray<ServerProviderModel>,
) {
  const model = deepSeekSelectOption(options, "model");
  if (model === undefined) return previous;
  const efforts = acpProviderOptionDescriptors({
    configOptions: options.filter(({ id }) => id === DEEPSEEK_REASONING_EFFORT),
    modeState: undefined,
  });
  const choices = deepSeekModelChoices(model).filter(
    (choice) => !isExcludedDeepSeekModel(choice.model),
  );
  // One default, kept stable while sessions switch models: the bundled one, DSH's own default
  // entry, the last known one, then the session's current model.
  const defaultSlug = [
    offline.find(({ isDefault }) => isDefault)?.slug,
    choices.find(({ value }) => value === "")?.slug,
    previous.find(({ isDefault }) => isDefault)?.slug,
    choices.find(({ value }) => value === model.currentValue)?.slug,
    choices[0]?.slug,
  ].find((slug) => slug !== undefined && choices.some((choice) => choice.slug === slug));
  const models = new Map<string, ServerProviderModel>();
  for (const choice of choices) {
    const bundled = offline.find(({ slug }) => slug === choice.slug);
    const known = previous.find(({ slug }) => slug === choice.slug);
    models.set(choice.slug, {
      slug: choice.slug,
      name: choice.name,
      ...(choice.group === undefined ? {} : { subProvider: choice.group }),
      isCustom: false,
      ...(choice.slug === defaultSlug ? { isDefault: true } : {}),
      capabilities:
        choice.value === model.currentValue
          ? { optionDescriptors: efforts }
          : (known?.capabilities ?? bundled?.capabilities ?? null),
    });
  }
  const fallback = previous.filter((entry) => !isExcludedDeepSeekModel(entry.slug));
  return models.size === 0 ? fallback : [...models.values()];
}

export const deepSeekSnapshot = Effect.fn("DeepSeek.snapshot")(function* (
  settings: DeepSeekSettings,
  models: ReadonlyArray<ServerProviderModel>,
  probe: ProviderProbeResult = {
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled ? "Checking DeepSeek CLI availability..." : "DeepSeek is disabled.",
  },
) {
  return {
    ...buildServerProvider({
      enabled: settings.enabled,
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      presentation: {
        displayName: deepseekClient.label,
        showInteractionModeToggle: false,
        supportsConversationRollback: false,
        reportsContextWindow: true,
        supportedRuntimeModes: DEEPSEEK_SUPPORTED_RUNTIME_MODES,
      },
      models: providerModelsFromSettings(
        models.filter((entry) => !isExcludedDeepSeekModel(entry.slug)),
        settings.customModels.filter(
          (entry) => !isExcludedDeepSeekModel(typeof entry === "string" ? entry : entry.slug),
        ),
        null,
      ),
      probe,
    }),
    supportsTextGeneration: false,
  };
});

export const probeDeepSeek = Effect.fn("DeepSeek.probe")(function* (
  command: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  ProviderProbeResult,
  never,
  import("effect/process/ChildProcessSpawner").ChildProcessSpawner
> {
  const probeEnv = providerProbeEnvironment(environment);
  delete probeEnv[DEEPSEEK_API_KEY];
  const spawnCommand = yield* resolveSpawnCommand(command, ["--version"], { env: probeEnv });
  const result = yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      cwd,
      env: probeEnv,
      extendEnv: false,
      shell: spawnCommand.shell,
      stdin: "ignore",
    }),
  ).pipe(
    Effect.scoped,
    Effect.timeoutOption(resolveProviderProbeTimeoutMs("deepseek", 10_000, environment)),
    Effect.result,
  );
  if (Result.isFailure(result)) {
    const installed = !isCommandMissingCause(result.failure);
    return {
      installed,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: installed
        ? "The DeepSeek CLI version check failed."
        : "DeepSeek CLI (dsh) was not found. Set Binary path or add dsh to PATH.",
    };
  }
  if (result.success._tag === "None" || result.success.value.code !== 0) {
    return {
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "The DeepSeek CLI did not complete its version check.",
    };
  }
  const version = parseCliVersionResult(
    result.success.value,
    (output) =>
      /(?:^|\s)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?=\s|$)/.exec(
        output,
      )?.[1] ?? null,
  );
  const hasKey = Boolean(environment[DEEPSEEK_API_KEY]?.trim());
  return {
    installed: true,
    version,
    status: hasKey ? "ready" : "error",
    auth: hasKey ? { status: "authenticated", type: "api-key" } : { status: "unauthenticated" },
    ...(hasKey ? {} : { message: "Set DEEPSEEK_API_KEY in this DeepSeek instance's environment." }),
  };
});
