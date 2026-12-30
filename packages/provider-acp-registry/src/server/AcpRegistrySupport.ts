import { AcpRegistryOperationError, AcpRegistryOperationErrorReason } from "@hobotnica/contracts";
import type { AcpRegistrySettings } from "../settings.ts";
import { assertNotStockT3Home, type StockT3HomeForbiddenError } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { SpawnExecutableResolution } from "@hobotnica/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";

export const AcpRegistryErrorReason = AcpRegistryOperationErrorReason;
export type AcpRegistryErrorReason = typeof AcpRegistryErrorReason.Type;

export class AcpRegistryError extends Schema.TaggedError<AcpRegistryError>()("AcpRegistryError", {
  reason: AcpRegistryErrorReason,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export function toAcpRegistryOperationError(error: AcpRegistryError): AcpRegistryOperationError {
  return new AcpRegistryOperationError({
    reason: error.reason,
    message: error.detail,
    cause: error,
  });
}

export interface ResolvedAcpRegistryAgent {
  readonly spawn: AcpSessionRuntime.AcpSpawnInput;
}

export type AcpRegistryInspection =
  | { readonly status: "unconfigured" }
  | { readonly status: "missing_runner"; readonly version: null }
  | { readonly status: "ready"; readonly agentId: string; readonly version: string | null };

export class AcpRegistryCatalog extends Context.Service<
  AcpRegistryCatalog,
  {
    readonly inspect: (
      settings: AcpRegistrySettings,
      environment?: NodeJS.ProcessEnv,
    ) => Effect.Effect<AcpRegistryInspection, AcpRegistryError>;
    readonly resolve: (
      settings: AcpRegistrySettings,
      cwd: string,
      environment?: NodeJS.ProcessEnv,
    ) => Effect.Effect<ResolvedAcpRegistryAgent, AcpRegistryError, Scope.Scope>;
  }
>()("@hobotnica/provider-acp-registry/server/AcpRegistrySupport/AcpRegistryCatalog") {}

const OFFLINE_REGISTRY_DETAIL =
  'Online ACP Registry downloads are disabled. Configure a local ACP executable (source: "local") instead.';

// Hydration rewrites `source: "registry"` rows with a commandPath to `local`; a row saved after boot
// still resolves the same way.
export function resolveEffectiveSource(settings: AcpRegistrySettings): "local" | "registry" {
  return settings.source === "local" || settings.commandPath.trim().length > 0
    ? "local"
    : "registry";
}

export const makeAcpRegistryCatalog = Effect.fn("AcpRegistryCatalog.make")(
  function* (): Effect.fn.Return<AcpRegistryCatalog["Service"], never, Path.Path> {
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const hostEnvironment = yield* HostProcess.Environment;
    const executableResolver = yield* SpawnExecutableResolution;

    const resolveExecutable = Effect.fn("AcpRegistryCatalog.resolveExecutable")(function* (
      command: string,
      environment: NodeJS.ProcessEnv,
    ) {
      return yield* Effect.promise(async () => executableResolver(command, platform, environment));
    });

    // Optional so path-only callers (Windows wrapper checks) need no filesystem.
    const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const refuseStockHome = Effect.mapError(
      (error: StockT3HomeForbiddenError) =>
        new AcpRegistryError({ reason: "runner_unavailable", detail: error.message }),
    );
    const isWindowsBatchWrapper = (command: string) =>
      platform === "win32" && /\.(?:cmd|bat)$/iu.test(command);
    const batchWrapperError = new AcpRegistryError({
      reason: "runner_unavailable",
      detail:
        "Local ACP commands launch without a shell. For a Windows batch wrapper, configure the underlying executable (for example node.exe) and pass the script path as an argument.",
    });

    // Checked right before every spawn: a launcher outside ~/.t3 may still link into it,
    // and a Windows launcher may still link to a batch wrapper.
    const validateLocalExecutable = Effect.fnUntraced(function* (command: string) {
      if (isWindowsBatchWrapper(command)) return yield* batchWrapperError;
      yield* assertNotStockT3Home(command).pipe(refuseStockHome);
      if (Option.isNone(fileSystem)) return;
      const realPath = yield* fileSystem.value.realPath(command).pipe(Effect.option);
      if (Option.isNone(realPath) || realPath.value === command) return;
      if (isWindowsBatchWrapper(realPath.value)) return yield* batchWrapperError;
      yield* assertNotStockT3Home(realPath.value).pipe(refuseStockHome);
    });

    const inspect: AcpRegistryCatalog["Service"]["inspect"] = Effect.fn(
      "AcpRegistryCatalog.inspect",
    )(function* (settings, environment) {
      if (resolveEffectiveSource(settings) !== "local") {
        if (settings.agentId.trim().length === 0) return { status: "unconfigured" } as const;
        return yield* new AcpRegistryError({
          reason: "registry_unavailable",
          detail: OFFLINE_REGISTRY_DETAIL,
        });
      }
      const command = settings.commandPath.trim();
      if (!command) return { status: "unconfigured" } as const;
      const executable = yield* resolveExecutable(command, environment ?? hostEnvironment);
      if (executable !== undefined) yield* validateLocalExecutable(executable);
      return executable === undefined
        ? ({
            status: "missing_runner",
            version: null,
          } as const)
        : ({
            status: "ready",
            agentId: settings.agentId.trim() || command,
            version: null,
          } as const);
    });

    const resolve: AcpRegistryCatalog["Service"]["resolve"] = Effect.fn(
      "AcpRegistryCatalog.resolve",
    )(function* (settings, cwd, environment) {
      if (resolveEffectiveSource(settings) !== "local") {
        return yield* new AcpRegistryError({
          reason: "registry_unavailable",
          detail: OFFLINE_REGISTRY_DETAIL,
        });
      }
      const executable = settings.commandPath.trim();
      if (!executable) {
        return yield* new AcpRegistryError({
          reason: "agent_not_configured",
          detail: "Local ACP provider requires an executable.",
        });
      }
      const env = environment ?? hostEnvironment;
      const command = yield* resolveExecutable(executable, env);
      if (command === undefined) {
        return yield* new AcpRegistryError({
          reason: "runner_unavailable",
          detail: "Local ACP executable is not available on this environment's PATH.",
        });
      }
      yield* validateLocalExecutable(command);
      const root = path.parse(command).root;
      // Resolve only the base so symlink/.. segments keep filesystem semantics.
      const absoluteCommand = path.isAbsolute(command)
        ? command
        : `${path.resolve(root)}${path.sep}${command.slice(root.length)}`;
      return {
        spawn: {
          command: absoluteCommand,
          args: settings.commandArgs,
          cwd,
          env,
          shell: false,
        },
      } satisfies ResolvedAcpRegistryAgent;
    });

    return { inspect, resolve };
  },
);

export const layerFromHost = Layer.merge(
  Layer.effect(AcpRegistryCatalog, makeAcpRegistryCatalog()),
  AcpRegistryRuntimeCoordinator.layer,
);
