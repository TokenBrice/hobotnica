import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class ProviderLatestVersions extends Context.Service<
  ProviderLatestVersions,
  {
    readonly cached: <E, R>(
      key: string,
      lookup: Effect.Effect<string | null, E, R>,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<string | null, E, R>;
    readonly invalidate: (key: string) => Effect.Effect<void>;
    readonly invalidateAll: Effect.Effect<void>;
  }
>()("@hobotnica/provider-core/server/ProviderLatestVersions") {}

const OfflineProviderLatestVersions: ProviderLatestVersions["Service"] = {
  cached: () => Effect.succeed(null),
  invalidate: () => Effect.void,
  invalidateAll: Effect.void,
};

export const make = (
  _seed: Iterable<readonly [key: string, version: string | null]> = [],
): Effect.Effect<ProviderLatestVersions["Service"]> =>
  Effect.succeed(ProviderLatestVersions.of(OfflineProviderLatestVersions));

export const layer = Layer.succeed(ProviderLatestVersions, OfflineProviderLatestVersions);
