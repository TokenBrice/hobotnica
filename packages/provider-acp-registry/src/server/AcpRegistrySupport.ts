import {
  AcpRegistryOperationError,
  AcpRegistryOperationErrorReason,
  type AcpRegistryDistribution as AcpRegistryDistributionKind,
  type AcpRegistryManagedBinaryUninstallInput,
  type AcpRegistryManagedBinaryUninstallResult,
  type AcpRegistryPrepareInput,
  type AcpRegistryPrepareResult,
  type AcpRegistrySearchInput,
  type AcpRegistrySearchResult,
} from "@hobotnica/contracts";
import type { AcpRegistrySettings } from "../settings.ts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { SpawnExecutableResolution } from "@hobotnica/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";

export interface AcpRegistryAgent {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly icon?: string;
  readonly distribution: Readonly<Record<string, unknown>>;
}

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

export const acpRegistryManagedBinaryDirectories = Effect.fn("acpRegistryManagedBinaryDirectories")(
  function* (_input: {
    readonly cacheDir: string;
    readonly toolsDir: string;
    readonly platform: NodeJS.Platform;
    readonly architecture: NodeJS.Architecture;
  }): Effect.fn.Return<ReadonlyArray<string>> {
    return [];
  },
);

export interface ResolvedAcpRegistryAgent {
  readonly agent?: AcpRegistryAgent;
  readonly distribution: AcpRegistryDistributionKind | "local";
  readonly spawn: AcpSessionRuntime.AcpSpawnInput;
}

export type AcpRegistryInspection =
  | { readonly status: "unconfigured" }
  | { readonly status: "not_found"; readonly agentId: string }
  | {
      readonly status: "unsupported";
      readonly agentId: string;
      readonly version: string;
    }
  | {
      readonly status: "missing_runner";
      readonly agentId: string;
      readonly version: string;
      readonly distribution: AcpRegistryDistributionKind;
      readonly runner: string;
    }
  | {
      readonly status: "missing_runner";
      readonly version: null;
      readonly distribution: "local";
    }
  | {
      readonly status: "unprepared";
      readonly agentId: string;
      readonly version: string;
      readonly distribution: "binary";
    }
  | {
      readonly status: "ready";
      readonly agentId: string;
      readonly version: string | null;
      readonly distribution: AcpRegistryDistributionKind | "local";
      readonly launchIdentity?: string;
      readonly documentationUrl?: string;
    };

export class AcpRegistryCatalog extends Context.Service<
  AcpRegistryCatalog,
  {
    readonly search: (
      input: AcpRegistrySearchInput,
    ) => Effect.Effect<AcpRegistrySearchResult, AcpRegistryError>;
    readonly prepare: (
      input: AcpRegistryPrepareInput,
    ) => Effect.Effect<AcpRegistryPrepareResult, AcpRegistryError>;
    readonly refreshIndex: (options?: {
      readonly maxAgeMs?: number;
      readonly failureBackoffMs?: number;
    }) => Effect.Effect<boolean, AcpRegistryError>;
    readonly invalidateIndex: () => Effect.Effect<void>;
    readonly inspect: (
      settings: AcpRegistrySettings,
      environment?: NodeJS.ProcessEnv,
    ) => Effect.Effect<AcpRegistryInspection, AcpRegistryError>;
    readonly resolve: (
      settings: AcpRegistrySettings,
      cwd: string,
      environment?: NodeJS.ProcessEnv,
    ) => Effect.Effect<ResolvedAcpRegistryAgent, AcpRegistryError, Scope.Scope>;
    readonly uninstallManagedBinary: (
      input: AcpRegistryManagedBinaryUninstallInput,
    ) => Effect.Effect<AcpRegistryManagedBinaryUninstallResult, AcpRegistryError>;
  }
>()("@hobotnica/provider-acp-registry/server/AcpRegistrySupport/AcpRegistryCatalog") {}

export interface AcpRegistryCatalogOptions {
  readonly cacheDir?: string;
  readonly toolsDir?: string;
}

const OFFLINE_REGISTRY_DETAIL =
  'Online ACP Registry downloads are disabled. Configure a local ACP executable (source: "local") instead.';

function resolveEffectiveSource(settings: AcpRegistrySettings): "local" | "registry" {
  return settings.source === "local" || settings.commandPath.trim().length > 0
    ? "local"
    : "registry";
}

export const makeAcpRegistryCatalog = Effect.fn("AcpRegistryCatalog.make")(function* (
  _input: AcpRegistryCatalogOptions = {},
): Effect.fn.Return<AcpRegistryCatalog["Service"], never, Path.Path> {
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

  const validateLocalExecutable = (command: string) =>
    platform === "win32" && /\.(?:cmd|bat)$/iu.test(command)
      ? Effect.fail(
          new AcpRegistryError({
            reason: "runner_unavailable",
            detail:
              "Local ACP commands launch without a shell. For a Windows batch wrapper, configure the underlying executable (for example node.exe) and pass the script path as an argument.",
          }),
        )
      : Effect.void;

  const search: AcpRegistryCatalog["Service"]["search"] = () => Effect.succeed({ agents: [] });

  const prepare: AcpRegistryCatalog["Service"]["prepare"] = () =>
    Effect.fail(
      new AcpRegistryError({
        reason: "registry_unavailable",
        detail: OFFLINE_REGISTRY_DETAIL,
      }),
    );

  const refreshIndex: AcpRegistryCatalog["Service"]["refreshIndex"] = () => Effect.succeed(false);

  const invalidateIndex: AcpRegistryCatalog["Service"]["invalidateIndex"] = () => Effect.void;

  const inspect: AcpRegistryCatalog["Service"]["inspect"] = Effect.fn("AcpRegistryCatalog.inspect")(
    function* (settings, environment) {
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
            distribution: "local",
          } as const)
        : ({
            status: "ready",
            agentId: settings.agentId.trim() || command,
            version: null,
            distribution: "local",
          } as const);
    },
  );

  const resolve: AcpRegistryCatalog["Service"]["resolve"] = Effect.fn("AcpRegistryCatalog.resolve")(
    function* (settings, cwd, environment) {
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
        distribution: "local",
        spawn: {
          command: absoluteCommand,
          args: settings.commandArgs,
          cwd,
          env,
          shell: false,
        },
      } satisfies ResolvedAcpRegistryAgent;
    },
  );

  const uninstallManagedBinary: AcpRegistryCatalog["Service"]["uninstallManagedBinary"] = (input) =>
    Effect.succeed({ agentId: input.agentId, removed: false });

  return {
    search,
    prepare,
    refreshIndex,
    invalidateIndex,
    inspect,
    resolve,
    uninstallManagedBinary,
  };
});

export const layerFromHost = Layer.merge(
  Layer.effect(AcpRegistryCatalog, makeAcpRegistryCatalog()),
  AcpRegistryRuntimeCoordinator.layer,
);
