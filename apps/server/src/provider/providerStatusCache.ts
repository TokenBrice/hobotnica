import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  ServerProvider as ServerProviderSchema,
} from "@hobotnica/contracts";
import { causeErrorTag } from "@hobotnica/shared/observability";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { isExcludedDeepSeekModel } from "@hobotnica/provider-deepseek/server/modelFilter";
import { writeFileStringAtomically } from "@hobotnica/shared/atomicWrite";
import { isAntigravityGoogleModel } from "./acp/antigravityModelFilter.ts";

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const DEEPSEEK_DRIVER = ProviderDriverKind.make("deepseek");

const decodeProviderStatusCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ServerProviderSchema),
);

const mergeCachedProviderModels = (
  fallbackModels: ReadonlyArray<ServerProvider["models"][number]>,
  cachedModels: ReadonlyArray<ServerProvider["models"][number]>,
): ReadonlyArray<ServerProvider["models"][number]> => {
  const fallbackSlugs = new Set(fallbackModels.map((model) => model.slug));
  // Settings already supply current custom models; cached rows could resurrect removed ones.
  return [
    ...fallbackModels,
    ...cachedModels.filter((model) => !model.isCustom && !fallbackSlugs.has(model.slug)),
  ];
};

/** Settings display order, not `BUILT_IN_DRIVERS` order. Drivers left out sort last by name. */
export const PROVIDER_DISPLAY_ORDER: ReadonlyArray<string> = [
  "codex",
  "claudeAgent",
  "grok",
  "deepseek",
  "antigravity",
];

const driverRank = (driver: string): number => {
  const index = PROVIDER_DISPLAY_ORDER.indexOf(driver);
  return index === -1 ? PROVIDER_DISPLAY_ORDER.length : index;
};

export const orderProviderSnapshots = (
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> =>
  [...providers].toSorted(
    (left, right) =>
      driverRank(left.driver) - driverRank(right.driver) ||
      left.driver.localeCompare(right.driver) ||
      (left.displayName ?? "").localeCompare(right.displayName ?? "") ||
      left.instanceId.localeCompare(right.instanceId),
  );

export const isCachedProviderCorrelated = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
}): boolean =>
  input.cachedProvider.instanceId === input.fallbackProvider.instanceId &&
  input.cachedProvider.driver === input.fallbackProvider.driver;

export const hydrateCachedProvider = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
}): ServerProvider => {
  if (!isCachedProviderCorrelated(input)) {
    return input.fallbackProvider;
  }

  if (
    !input.fallbackProvider.enabled ||
    input.cachedProvider.enabled !== input.fallbackProvider.enabled
  ) {
    return input.fallbackProvider;
  }

  const { message: _fallbackMessage, ...fallbackWithoutMessage } = input.fallbackProvider;
  const cachedModels =
    input.fallbackProvider.driver === ANTIGRAVITY_DRIVER
      ? input.cachedProvider.models.filter((model) => isAntigravityGoogleModel(model.slug))
      : input.fallbackProvider.driver === DEEPSEEK_DRIVER
        ? input.cachedProvider.models.filter((model) => !isExcludedDeepSeekModel(model.slug))
        : input.cachedProvider.models;
  const mergedModels = mergeCachedProviderModels(input.fallbackProvider.models, cachedModels);
  const models =
    input.fallbackProvider.driver === ANTIGRAVITY_DRIVER &&
    mergedModels.length > 0 &&
    !mergedModels.some((model) => model.isDefault === true)
      ? mergedModels.map((model, index) =>
          index === 0
            ? {
                ...model,
                isDefault: true,
                aliases: [...new Set([...(model.aliases ?? []), ANTIGRAVITY_DEFAULT_MODEL])],
              }
            : model,
        )
      : mergedModels;
  const hydratedProvider: ServerProvider = {
    ...fallbackWithoutMessage,
    models,
    installed: input.cachedProvider.installed,
    version: input.cachedProvider.version,
    status: input.cachedProvider.status,
    auth: input.cachedProvider.auth,
    checkedAt: input.cachedProvider.checkedAt,
    slashCommands: input.cachedProvider.slashCommands,
    skills: input.cachedProvider.skills,
  };

  return input.cachedProvider.message
    ? { ...hydratedProvider, message: input.cachedProvider.message }
    : hydratedProvider;
};

/** Require matching instanceId and driver before hydration; filenames alone cannot authorize routing. */
export const resolveProviderStatusCachePath = Effect.fn("resolveProviderStatusCachePath")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
  }): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    return path.join(input.cacheDir, `${input.instanceId}.json`);
  },
);

export const readProviderStatusCache = Effect.fn("providerStatusCache.readProviderStatusCache")(
  function* (filePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return undefined;
    }

    const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return undefined;
    }

    return yield* decodeProviderStatusCache(trimmed).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) =>
          Effect.logWarning("failed to parse provider status cache, ignoring", {
            path: filePath,
            errorTag: causeErrorTag(cause),
          }).pipe(Effect.as(undefined)),
        onSuccess: Effect.succeed,
      }),
    );
  },
);

export const writeProviderStatusCache = (input: {
  readonly filePath: string;
  readonly provider: ServerProvider;
}) => {
  const { updateState: _updateState, ...cacheableProvider } = input.provider;
  return writeFileStringAtomically({
    filePath: input.filePath,
    contents: `${JSON.stringify(cacheableProvider, null, 2)}\n`,
  });
};
