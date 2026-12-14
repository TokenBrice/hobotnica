import * as Layer from "effect/Layer";

import * as RuntimeLayer from "./runtimeLayer.ts";

const worker = RuntimeLayer.makeWorkerLayer(RuntimeLayer.layerEffectExecutorProvided);

export const layer = Layer.mergeAll(
  RuntimeLayer.coreLayer,
  worker,
  RuntimeLayer.makeRecoveryLayer(worker),
);
