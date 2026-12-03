import { CustomModelSetting, TrimmedString } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DeepSeekSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  binaryPath: Schema.optionalKey(TrimmedString).pipe(
    Schema.annotateKey({
      title: "Binary path",
      description: "Path to the DeepSeek CLI binary.",
    }),
  ),
  dshHomePath: Schema.optionalKey(TrimmedString).pipe(
    Schema.annotateKey({
      title: "DeepSeek home",
      description:
        "Private directory for this instance’s DeepSeek configuration and session history.",
    }),
  ),
  maxSessionsPerProcess: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 128 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(32)),
  ),
  enableUsagePatchPlugin: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  customModels: Schema.Array(CustomModelSetting).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type DeepSeekSettings = typeof DeepSeekSettings.Type;
