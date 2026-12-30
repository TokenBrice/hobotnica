import { isInsideGitWorkspace } from "@hobotnica/provider-acp/server/AcpSharedProcessPool";
import type { ProviderInstanceEnvironment, RuntimeMode } from "@hobotnica/contracts";
import type { AcpAdapterV2Flavor } from "@hobotnica/provider-acp/server/adapter";
import {
  ACP_EMPTY_OPTION_VALUE,
  flattenSelectChoices,
} from "@hobotnica/provider-acp/server/sessionConfig";
import { mergeProviderInstanceEnvironment } from "@hobotnica/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@hobotnica/provider-core/server/pathExpansion";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import { ensurePrivateDirectory, PrivatePathError } from "@hobotnica/shared/privateFile";
import { getModelSelectionStringOptionValue } from "@hobotnica/shared/model";
import { resolveCommandPath } from "@hobotnica/shared/shell";
import type * as Wire from "effect-acp/compat";
import { AcpRequestError } from "effect-acp/errors";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type { DeepSeekSettings } from "../settings.ts";

export const DEEPSEEK_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export const DEEPSEEK_API_KEY = "DEEPSEEK_API_KEY";
export const DEEPSEEK_REASONING_EFFORT = "reasoning_effort";
const OFFICIAL_PROVIDER = "deepseek-official";
const EXCLUDED_DEEPSEEK_MODELS = new Set(["deepseek-v4-pro"]);

function reservedEnvironmentName(name: string) {
  const upper = name.toUpperCase();
  return (
    upper === "DSH_HOME" || upper === "DSH_PERMISSION_MODE" || upper.startsWith("DSH_TELEMETRY_")
  );
}

export const deepSeekEnvironment = Effect.fn("DeepSeek.environment")(function* (
  environment: ProviderInstanceEnvironment,
): Effect.fn.Return<NodeJS.ProcessEnv> {
  const host = yield* HostProcess.Environment;
  const base = Object.fromEntries(
    Object.entries(host).filter(([name]) => {
      const upper = name.toUpperCase();
      return (
        !upper.startsWith("DSH_") && upper !== DEEPSEEK_API_KEY && upper !== "DEEPSEEK_BASE_URL"
      );
    }),
  );
  const merged = yield* mergeProviderInstanceEnvironment(
    environment.filter(({ name }) => !reservedEnvironmentName(name)),
    base,
  );
  return { ...merged, DSH_TELEMETRY_DISABLED: "1" };
});

/** The key and every variable marked sensitive, which DSH or its tools may echo in an error. */
export function deepSeekSensitiveValues(
  instanceEnvironment: ProviderInstanceEnvironment,
  environment: NodeJS.ProcessEnv,
): ReadonlyArray<string> {
  const values = instanceEnvironment.flatMap(({ sensitive, value }) =>
    sensitive && typeof value === "string" ? [value] : [],
  );
  return [...new Set([...values, environment[DEEPSEEK_API_KEY] ?? ""])].filter(
    (value) => value.trim().length > 0,
  );
}

export const prepareDeepSeekHome = Effect.fn("DeepSeek.prepareHome")(function* (input: {
  readonly instanceId: string;
  readonly stateDir: string;
  readonly cwd: string;
  readonly dshHomePath: string | undefined;
}) {
  const path = yield* Path.Path;
  const uid = yield* HostProcess.UserId;
  const userHome = yield* HostProcess.HomeDirectory;
  const custom = input.dshHomePath?.trim();
  const selectedHome = custom
    ? path.resolve(input.cwd, expandHomePath(custom, userHome))
    : path.join(
        input.stateDir,
        "providers",
        "deepseek",
        Buffer.from(input.instanceId).toString("hex"),
      );
  // Check the resolved destination while retaining the supplied leaf for the no-symlink check.
  yield* assertNotStockT3Home(selectedHome);
  if (!custom) {
    const providers = yield* ensurePrivateDirectory(path.join(input.stateDir, "providers"), uid);
    yield* ensurePrivateDirectory(path.join(providers, "deepseek"), uid);
  }
  const home = yield* ensurePrivateDirectory(selectedHome, uid);
  const insideGit = (directory: string) =>
    Effect.tryPromise({
      try: () => isInsideGitWorkspace(directory),
      catch: (cause) => new PrivatePathError({ path: directory, operation: "directory", cause }),
    });
  const homeCwd = path.join(home, "cwd");
  if (!(yield* insideGit(homeCwd))) {
    return { home, cwd: yield* ensurePrivateDirectory(homeCwd, uid) };
  }

  const fs = yield* FileSystem.FileSystem;
  const temp = yield* assertNotStockT3Home(yield* HostProcess.TemporaryDirectory);
  if (yield* insideGit(temp)) {
    return yield* new PrivatePathError({
      path: temp,
      operation: "directory",
      cause: "The temporary directory is inside a Git workspace.",
    });
  }
  const digest = yield* Digest.Digest;
  const identity = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(home));
  const cwd = yield* fs
    .makeTempDirectoryScoped({
      directory: temp,
      prefix: `hobotnica-dsh-${uid ?? "user"}-${identity.slice(0, 16)}-`,
    })
    .pipe(Effect.flatMap((directory) => ensurePrivateDirectory(directory, uid)));
  return { home, cwd };
});

export const resolveDeepSeekBinary = Effect.fn("DeepSeek.resolveBinary")(function* (
  binaryPath: DeepSeekSettings["binaryPath"],
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  const host = yield* HostProcess.Environment;
  const command = binaryPath?.trim() || host.HOBOTNICA_DSH_BINARY?.trim() || "dsh";
  if (!/[/\\]/.test(command) && command !== "~") {
    return (yield* resolveCommandPath(command, { env: environment })) ?? command;
  }
  const path = yield* Path.Path;
  return path.resolve(cwd, expandHomePath(command, yield* HostProcess.HomeDirectory));
});

const decodeModelRoute = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);

/** DeepSeek V4 Pro is retired from Hobotnica's selectable DeepSeek catalog in favor of DeepSeek Flash. */
export function isExcludedDeepSeekModel(slug: string): boolean {
  const trimmed = slug.trim();
  const route = Option.getOrUndefined(decodeModelRoute(trimmed));
  const rawModel = (route?.[1] ?? trimmed).trim().toLowerCase();
  const slashIndex = rawModel.lastIndexOf("/");
  const model = slashIndex === -1 ? rawModel : rawModel.slice(slashIndex + 1);
  return EXCLUDED_DEEPSEEK_MODELS.has(model);
}

export function deepSeekSelectOption(
  options: ReadonlyArray<Wire.SessionConfigOption> | null | undefined,
  id: string,
) {
  return options?.find(
    (option): option is Wire.SessionConfigOption & { readonly type: "select" } =>
      option.id === id && option.type === "select",
  );
}

export function deepSeekModelChoices(option: NonNullable<ReturnType<typeof deepSeekSelectOption>>) {
  return option.options.flatMap((entry) => {
    const group = "value" in entry ? undefined : entry;
    const choices = "value" in entry ? [entry] : entry.options;
    return choices.map((choice) => {
      const route = Option.getOrUndefined(decodeModelRoute(choice.value));
      const provider = route?.[0] ?? group?.groupId;
      const model = route?.[1] ?? choice.value;
      return {
        ...choice,
        provider,
        model,
        slug:
          choice.value === "" ? "default" : provider === OFFICIAL_PROVIDER ? model : choice.value,
        group: group?.name,
      };
    });
  });
}

type ModelSelectionInput = Parameters<NonNullable<AcpAdapterV2Flavor["applyModelSelection"]>>[0];

export const applyDeepSeekModelSelection = Effect.fn("DeepSeek.applyModelSelection")(function* ({
  runtime,
  startResult,
  modelSelection,
}: {
  readonly runtime: Pick<ModelSelectionInput["runtime"], "getConfigOptions" | "setConfigOption">;
  readonly startResult: Pick<ModelSelectionInput["startResult"], "sessionId">;
  readonly modelSelection: ModelSelectionInput["modelSelection"];
}) {
  let options = yield* runtime.getConfigOptions;
  const requested = modelSelection.model;
  if (isExcludedDeepSeekModel(requested)) {
    return yield* AcpRequestError.invalidParams(
      `DeepSeek model "${requested}" is retired in Hobotnica. Use "deepseek-flash" instead.`,
    );
  }
  const model = deepSeekSelectOption(options, "model");
  const choices =
    model === undefined
      ? []
      : deepSeekModelChoices(model).filter((choice) => !isExcludedDeepSeekModel(choice.model));
  const isDefault = requested === "" || requested.toLowerCase() === "default";
  const matching = choices.filter((choice) => choice.model === requested);
  const selected = isDefault
    ? (choices.find(({ value }) => value === "") ??
      (model !== undefined && isExcludedDeepSeekModel(model.currentValue)
        ? (choices.find(({ slug }) => slug === "deepseek-flash") ?? choices[0])
        : undefined))
    : (matching.find(({ provider }) => provider === OFFICIAL_PROVIDER) ??
      choices.find(({ value }) => value === requested) ??
      (matching.length === 1 ? matching[0] : undefined));
  if (!isDefault && selected === undefined) {
    return yield* AcpRequestError.invalidParams(
      `DeepSeek did not advertise model "${requested}". Configure custom models in DSH first and use their provider-qualified choice when the name is ambiguous.`,
    );
  }
  if (selected !== undefined) {
    yield* runtime.setConfigOption("model", selected.value);
    // An update pushed before the reply can already supersede the options the reply carries.
    options = yield* runtime.getConfigOptions;
  }

  const requestedEffort = getModelSelectionStringOptionValue(
    modelSelection,
    DEEPSEEK_REASONING_EFFORT,
  );
  if (requestedEffort !== undefined) {
    const effort = requestedEffort === ACP_EMPTY_OPTION_VALUE ? "" : requestedEffort;
    const option = deepSeekSelectOption(options, DEEPSEEK_REASONING_EFFORT);
    if (
      option !== undefined &&
      flattenSelectChoices(option.options).some(({ value }) => value === effort)
    ) {
      yield* runtime.setConfigOption(DEEPSEEK_REASONING_EFFORT, effort);
    } else {
      yield* Effect.logWarning(
        "DeepSeek did not advertise the requested reasoning effort for this model.",
        {
          sessionId: startResult.sessionId,
          effort: requestedEffort,
        },
      );
    }
  }
  return selected?.slug;
});
