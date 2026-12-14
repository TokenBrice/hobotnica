import * as Layer from "effect/Layer";

import * as ServerSecretStore from "./ServerSecretStore.ts";

export const layerAt = (directory: string) =>
  Layer.effect(ServerSecretStore.ServerSecretStore, ServerSecretStore.makeAt(directory));
