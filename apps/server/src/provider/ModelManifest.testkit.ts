import * as Layer from "effect/Layer";

import * as ModelManifest from "./ModelManifest.ts";

export const layerTest = Layer.suspend(() =>
  ModelManifest.layerModelCatalog.pipe(Layer.provideMerge(ModelManifest.layerBundledOnly)),
);
