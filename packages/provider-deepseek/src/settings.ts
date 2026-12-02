import {
  CustomModelSetting,
  TrimmedString,
  makeProviderSettingsSchema,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DeepSeekSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: Schema.optionalKey(TrimmedString).pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the DeepSeek CLI binary.",
        providerSettingsForm: { placeholder: "dsh", clearWhenEmpty: "omit" },
      }),
    ),
    dshHomePath: Schema.optionalKey(TrimmedString).pipe(
      Schema.annotateKey({
        title: "DeepSeek home",
        description:
          "Private directory for this instance’s DeepSeek configuration and session history.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    maxSessionsPerProcess: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 128 })).pipe(
      Schema.withDecodingDefault(Effect.succeed(32)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    enableUsagePatchPlugin: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["binaryPath", "dshHomePath"] },
);
export type DeepSeekSettings = typeof DeepSeekSettings.Type;
