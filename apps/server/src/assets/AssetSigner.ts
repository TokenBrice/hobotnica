import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import * as PayloadSigner from "../security/PayloadSigner.ts";
import type * as ServerSecretStore from "../security/ServerSecretStore.ts";

/** Signs asset and attachment-upload URLs; both share one key. */
export class AssetSigner extends Context.Service<
  AssetSigner,
  PayloadSigner.PayloadSigner<ServerSecretStore.SecretStoreError>
>()("hobotnica/assets/AssetSigner") {}

export const layer = Layer.effect(AssetSigner, PayloadSigner.make("asset-access-signing-key"));
