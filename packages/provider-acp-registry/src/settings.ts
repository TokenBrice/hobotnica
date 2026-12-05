import { CustomModelSetting, TrimmedString } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const AcpRegistryDistributionPreference = Schema.Literals(["auto", "binary", "npx", "uvx"]);
export type AcpRegistryDistributionPreference = typeof AcpRegistryDistributionPreference.Type;

export const AcpRegistrySettings = Schema.Struct({
  source: Schema.Literals(["registry", "local"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("local")),
    Schema.annotateKey({
      title: "ACP source",
    }),
  ),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  agentId: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      title: "Registry agent ID",
      description: "Agent identifier from the official ACP Registry, for example 'devin'.",
    }),
  ),
  commandPath: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      title: "Executable path",
      description:
        "Local ACP executable on this environment. When set, launches this local executable directly.",
    }),
  ),
  commandArgs: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
    Schema.annotateKey({
      title: "Command arguments",
      description: "Optional arguments passed to the local ACP executable.",
    }),
  ),
  authMethodId: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      title: "Authentication method",
      description:
        "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
    }),
  ),
  distribution: AcpRegistryDistributionPreference.pipe(
    Schema.withDecodingDefault(Effect.succeed("auto")),
  ),
  customModels: Schema.Array(CustomModelSetting).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  maxConcurrentDelegatedSessions: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  ).pipe(
    Schema.annotateKey({
      title: "Max concurrent subagents",
      description:
        "Delegated sessions this instance runs at once. GLM defaults to 3; other agents to 12.",
    }),
  ),
});
export type AcpRegistrySettings = typeof AcpRegistrySettings.Type;
