import {
  ProviderOptionDescriptor,
  type ProviderInstanceId,
  type SelectProviderOptionDescriptor,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
} from "@hobotnica/contracts";
import { createModelCapabilities } from "@hobotnica/shared/model";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "@hobotnica/shared/atomicWrite";
import type { AcpRegistrySettings } from "../settings.ts";
import { resolveEffectiveSource } from "./AcpRegistrySupport.ts";
import type { AcpRegistryLiveConfiguration } from "./probe.ts";

/** The options an ACP agent reports for one model only (thought_level, model_config), by model. */
export type AcpRegistryLearnedModelOptions = ReadonlyMap<
  string,
  ReadonlyArray<ProviderOptionDescriptor>
>;

const LearnedSource = Schema.Literals(["live", "discovered"]);
type LearnedSource = typeof LearnedSource.Type;
// Bumped when the stored shape or meaning changes, so older files no longer match the binding.
const LEARNED_FORMAT_VERSION = 2;

const decodeStored = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      binding: Schema.String,
      version: Schema.NullOr(Schema.String),
      models: Schema.Record(Schema.String, Schema.Array(ProviderOptionDescriptor)),
      sources: Schema.Record(Schema.String, LearnedSource),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const hash = Effect.fn("AcpRegistryLearnedModelOptions.hash")(function* (value: unknown) {
  const crypto = yield* Digest.Digest;
  const json = yield* encodeJson(value).pipe(Effect.orDie);
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(json))
    .pipe(Effect.orDie);
  return Hex.encode(digest);
});

interface LearnedEntries {
  readonly models: AcpRegistryLearnedModelOptions;
  readonly sources: ReadonlyMap<string, LearnedSource>;
}

interface LearnedState extends LearnedEntries {
  readonly version: string | null;
  readonly saved: (LearnedEntries & { readonly version: string | null }) | undefined;
}

function alignChoiceDefaults(
  choices: SelectProviderOptionDescriptor["options"],
  value: string,
): SelectProviderOptionDescriptor["options"] {
  if (!choices.some((choice) => choice.isDefault !== undefined)) return choices;
  return choices.map((choice) => {
    const { isDefault: _isDefault, ...rest } = choice;
    return choice.id === value ? { ...rest, isDefault: true } : rest;
  });
}

/**
 * Takes the incoming descriptors (ids, labels, choices) but keeps each base option's
 * `currentValue` while the incoming choices still offer it, so a session's active
 * level never becomes the default offered to new threads.
 */
export function mergePreservingOptionDefaults(
  base: ReadonlyArray<ProviderOptionDescriptor>,
  incoming: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionDescriptor> {
  let changed = false;
  const merged = incoming.map((option): ProviderOptionDescriptor => {
    const previous = base.find(({ id }) => id === option.id);
    if (previous === undefined || previous.currentValue === option.currentValue) return option;
    if (option.type === "boolean") {
      if (previous.type !== "boolean" || previous.currentValue === undefined) return option;
      changed = true;
      return { ...option, currentValue: previous.currentValue };
    }
    if (previous.type !== "select" || previous.currentValue === undefined) return option;
    const kept = previous.currentValue;
    if (!option.options.some((choice) => choice.id === kept)) return option;
    changed = true;
    return { ...option, currentValue: kept, options: alignChoiceDefaults(option.options, kept) };
  });
  return changed ? merged : incoming;
}

/** Records one model's options; a live report keeps the values already learned for it. */
function learnEntry(
  entries: LearnedEntries,
  modelId: string,
  options: ReadonlyArray<ProviderOptionDescriptor>,
  source: LearnedSource,
): LearnedEntries {
  const existing = entries.models.get(modelId);
  const existingSource = entries.sources.get(modelId) ?? "live";
  // A live session's values are its own choices; only discovery reports clean defaults.
  const keepExisting = existing !== undefined && source === "live";
  const next = keepExisting ? mergePreservingOptionDefaults(existing, options) : options;
  const nextSource = keepExisting ? existingSource : source;
  if (existing !== undefined && existingSource === nextSource && Equal.equals(existing, next)) {
    return entries;
  }
  return {
    models: new Map(entries.models).set(modelId, next),
    sources: new Map(entries.sources).set(modelId, nextSource),
  };
}

/**
 * Per-model options kept on disk, trusted only for the agent version they were read from.
 * Live sessions update an entry's choices but keep its default values; discovery reports
 * the agent's clean defaults, so it replaces values a live session left.
 */
export const makeAcpRegistryLearnedModelOptionsStore = Effect.fn(
  "makeAcpRegistryLearnedModelOptionsStore",
)(function* (input: {
  readonly cacheDir: string;
  readonly instanceId: ProviderInstanceId;
  readonly settings: AcpRegistrySettings;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(
    input.cacheDir,
    `acp-model-options-${yield* hash(input.instanceId)}.json`,
  );
  const binding = yield* hash({
    formatVersion: LEARNED_FORMAT_VERSION,
    source: resolveEffectiveSource(input.settings),
    agentId: input.settings.agentId,
    commandPath: input.settings.commandPath,
    commandArgs: input.settings.commandArgs,
    distribution: input.settings.distribution,
  });
  const saved = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeStored),
    Effect.orElseSucceed(() => undefined),
  );
  const state = yield* Ref.make<LearnedState>({
    version: null,
    models: new Map(),
    sources: new Map(),
    saved:
      saved?.binding === binding
        ? {
            version: saved.version,
            models: new Map(Object.entries(saved.models)),
            sources: new Map(Object.entries(saved.sources)),
          }
        : undefined,
  });
  const lock = yield* Semaphore.make(1);
  const persist = (current: LearnedState) =>
    writeFileStringAtomically({
      filePath,
      contents: JSON.stringify({
        binding,
        version: current.version,
        models: Object.fromEntries(current.models),
        sources: Object.fromEntries(current.sources),
      }),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tapError(() => Effect.logWarning("Could not save ACP model options.")),
      Effect.ignore,
    );
  const update = (next: (current: LearnedState) => LearnedState) =>
    lock.withPermit(
      Ref.modify(state, (current) => {
        const updated = next(current);
        return [updated === current ? undefined : updated, updated] as const;
      }).pipe(
        Effect.flatMap((updated) => (updated === undefined ? Effect.void : persist(updated))),
      ),
    );

  return {
    get: Ref.get(state).pipe(Effect.map((current) => current.models)),
    /** Models whose options came from discovery's clean session rather than a live one. */
    getDiscovered: Ref.get(state).pipe(
      Effect.map(
        (current): ReadonlySet<string> =>
          new Set(
            [...current.sources].flatMap(([slug, source]) =>
              source === "discovered" ? [slug] : [],
            ),
          ),
      ),
    ),
    setVersion: (version: string | null) =>
      update((current) => {
        if (version === null || version === current.version) return current;
        let entries: LearnedEntries =
          current.saved?.version === version
            ? current.saved
            : { models: new Map(), sources: new Map() };
        // Options learned before the version was known came from this same binary.
        if (current.version === null) {
          for (const [modelId, options] of current.models) {
            entries = learnEntry(entries, modelId, options, current.sources.get(modelId) ?? "live");
          }
        }
        return { models: entries.models, sources: entries.sources, version, saved: undefined };
      }),
    learn: (
      modelId: string,
      options: ReadonlyArray<ProviderOptionDescriptor>,
      source: LearnedSource,
    ) =>
      update((current) => {
        const next = learnEntry(current, modelId, options, source);
        return next === current ? current : { ...current, ...next };
      }),
    clear: update((current) => ({
      ...current,
      models: new Map(),
      sources: new Map(),
      saved: undefined,
    })),
  };
});

/** The model-specific options a session reported for its current model. */
export function acpRegistryCurrentModelOptions(
  configuration: AcpRegistryLiveConfiguration,
):
  | { readonly modelId: string; readonly options: ReadonlyArray<ProviderOptionDescriptor> }
  | undefined {
  // An empty report without a model select is a placeholder, not a statement about the model.
  if (
    configuration.currentModelId === null ||
    (configuration.configOptions.length === 0 && configuration.modelsFromModelSelect !== true)
  ) {
    return undefined;
  }
  const modelOptionIds = new Set(configuration.modelOptionIds ?? []);
  return {
    modelId: configuration.currentModelId,
    options: configuration.configOptions.filter((option) => modelOptionIds.has(option.id)),
  };
}

/** Adds learned options to models that are not the session's own and lack them. */
export function withAcpRegistryLearnedModelOptions(
  provider: ServerProvider,
  learned: AcpRegistryLearnedModelOptions,
): ServerProvider {
  if (learned.size === 0) return provider;
  let changed = false;
  const models = provider.models.map((model): ServerProviderModel => {
    const options = learned.get(model.slug);
    if (model.isCustom || model.isDefault === true || options === undefined) return model;
    const current = model.capabilities?.optionDescriptors ?? [];
    // Levels the model advertises itself (`_meta`) keep their place.
    const missing = options.filter((option) => !current.some(({ id }) => id === option.id));
    if (missing.length === 0) return model;
    changed = true;
    return {
      ...model,
      capabilities: createModelCapabilities({ optionDescriptors: [...current, ...missing] }),
    };
  });
  return changed ? { ...provider, models } : provider;
}

/**
 * Visible models whose clean defaults discovery has not read yet: favorites first, then the
 * user's model order, then the agent's. Models that advertise their levels are skipped. A
 * model only a live session reported is still listed, since its values are that session's.
 */
export function acpRegistryModelsToDiscover(input: {
  readonly provider: Pick<ServerProvider, "instanceId" | "models">;
  readonly settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">;
  readonly discovered: ReadonlySet<string>;
}): ReadonlyArray<string> {
  const { provider, settings, discovered } = input;
  const preferences = settings.providerModelPreferences?.[provider.instanceId];
  const hidden = new Set(preferences?.hiddenModels ?? []);
  const rank = (slugs: ReadonlyArray<string>) =>
    new Map(slugs.map((slug, index) => [slug, index] as const));
  const favoriteRank = rank(
    (settings.favorites ?? [])
      .filter((favorite) => favorite.provider === provider.instanceId)
      .map((favorite) => favorite.model),
  );
  const orderRank = rank(preferences?.modelOrder ?? []);
  const catalogRank = rank(provider.models.map((model) => model.slug));
  const ranked = (ranks: ReadonlyMap<string, number>, slug: string) =>
    ranks.get(slug) ?? Number.POSITIVE_INFINITY;
  return provider.models
    .filter(
      (model) =>
        !model.isCustom &&
        model.isDefault !== true &&
        !hidden.has(model.slug) &&
        !discovered.has(model.slug) &&
        !(model.capabilities?.optionDescriptors ?? []).some(
          (option) => option.type === "select" && option.role === "reasoning",
        ),
    )
    .map((model) => model.slug)
    .toSorted(
      (a, b) =>
        ranked(favoriteRank, a) - ranked(favoriteRank, b) ||
        ranked(orderRank, a) - ranked(orderRank, b) ||
        ranked(catalogRank, a) - ranked(catalogRank, b),
    );
}
