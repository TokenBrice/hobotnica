import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeMaxConcurrentDelegatedSessionsSetting,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const GrokSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  binaryPath: makeBinaryPathSetting("grok").pipe(
    Schema.annotateKey({
      title: "Binary path",
      description: "Path to the Grok CLI binary.",
    }),
  ),
  maxConcurrentDelegatedSessions: makeMaxConcurrentDelegatedSessionsSetting(),
  customModels: Schema.Array(CustomModelSetting).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type GrokSettings = typeof GrokSettings.Type;
