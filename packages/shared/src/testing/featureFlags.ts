import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { FeatureFlags, resolve, type FeatureFlagValues } from "../FeatureFlags.ts";

export const layerFeatureFlagsTest = (values: Partial<FeatureFlagValues> = {}) =>
  Layer.effect(
    FeatureFlags,
    Effect.map(resolve(undefined), (defaults) => ({ ...defaults, ...values })),
  );
