import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const ModelSelectionWire = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});

const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.String),
  instanceId: Schema.optional(Schema.String),
  model: Schema.String,
  options: Schema.optional(Schema.NullOr(Schema.toEncoded(ProviderOptionSelections))),
});

export const ModelSelection = ModelSelectionSource.pipe(
  Schema.decodeTo(
    ModelSelectionWire,
    SchemaTransformation.transformEffect({
      decode: (raw) =>
        Effect.succeed({
          instanceId: raw.instanceId ?? raw.provider ?? "",
          model: raw.model,
          ...(raw.options == null ? {} : { options: raw.options }),
        }),
      encode: (value) => Effect.succeed(value),
    }),
  ),
);
export type ModelSelection = typeof ModelSelection.Type;
