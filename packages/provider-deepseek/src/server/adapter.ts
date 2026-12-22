import type {
  OrchestrationV2ProviderCapabilities,
  ProviderApprovalOption,
  ProviderInstanceId,
} from "@hobotnica/contracts";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import * as AcpSharedProcessPool from "@hobotnica/provider-acp/server/AcpSharedProcessPool";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
} from "@hobotnica/provider-acp/server/adapter";
import { acpPermissionDisposition } from "@hobotnica/provider-acp/server/clientPolicy";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { MCP_SERVER_ID } from "@hobotnica/shared/mcpIdentity";
import { MCP_TOOL_EXPOSURE_HEADER } from "@hobotnica/shared/mcpApp";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as AcpV1 from "effect-acp/schema-v1";
import { AcpRequestError } from "effect-acp/errors";
import { deepseekClient } from "../client.ts";
import {
  applyDeepSeekModelSelection,
  DEEPSEEK_API_KEY,
  DEEPSEEK_REASONING_EFFORT,
} from "./acpSupport.ts";
import { deepSeekAdmission } from "./admission.ts";
import { deepSeekPolicy, materializeDeepSeekOverlay, type DeepSeekPolicy } from "./overlays.ts";
import { deepSeekPromptFailure } from "./promptFailure.ts";

const isAcpRequestError = Schema.is(AcpRequestError);
const isHttpMcpServer = Schema.is(AcpV1.McpServerHttp);
const isMcpStartupDetail = Schema.is(
  Schema.Struct({
    details: Schema.Literal(
      `mcp-client(${MCP_SERVER_ID}): initial connection or tool synchronization failed`,
    ),
  }),
);
const MAX_PROCESSES_PER_KEY = 8;
const driver = deepseekClient.driverKind;
const DeepSeekProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: { ...AcpProviderCapabilitiesV2.sessions, supportsModelSwitchInSession: true },
  turns: {
    ...AcpProviderCapabilitiesV2.turns,
    supportsNativeResume: true,
    supportsSteeringByInterruptRestart: false,
  },
  runtimePolicy: { enforcement: "native" },
} satisfies OrchestrationV2ProviderCapabilities;

function poolPolicy(policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy): DeepSeekPolicy {
  if (policy.workspaceAccess === "read_only") return "read_only";
  return policy.runtimeMode === "full-access" &&
    (policy.maxRuntimeMode === undefined || policy.maxRuntimeMode === "full-access") &&
    policy.approvalPolicy === undefined &&
    policy.sandboxPolicy === undefined
    ? "full"
    : "supervised";
}

// Add exact realpath and version pairs only after a two-session live MCP reload smoke.
const deferredMcpCertificates: ReadonlyMap<string, ReadonlySet<string>> = new Map();

export const makeDeepSeekAdapter = Effect.fn("DeepSeek.makeAdapter")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly command: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly location: { readonly home: string; readonly cwd: string } | undefined;
  readonly maxSessionsPerProcess: number;
  readonly enableUsagePatchPlugin: boolean;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly onSessionConfigurationUpdate: NonNullable<
    AcpAdapterV2Flavor["onSessionConfigurationUpdate"]
  >;
  readonly probedExecutable: Effect.Effect<
    { readonly realpath: string; readonly version: string } | undefined
  >;
  readonly contextWindow: (model: string) => number | undefined;
}) {
  const pool = yield* AcpSharedProcessPool.make(input.instanceId, {
    maxSessionsPerProcess: input.maxSessionsPerProcess,
    maxProcessesPerKey: MAX_PROCESSES_PER_KEY,
  });
  const location = input.location;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const selfInvocation = yield* resolveSelfInvocation();
  const materialize = Effect.fnUntraced(function* (policy: DeepSeekPolicy) {
    const overlay =
      location === undefined
        ? undefined
        : yield* materializeDeepSeekOverlay(location.home, policy, input.enableUsagePatchPlugin);
    return {
      pool,
      key: {
        command: input.command,
        args: overlay === undefined ? [] : ["--profile", "acp", "--patch", overlay.overlayPath],
        neutralSpawnCwd: location?.cwd ?? "",
        stateHome: location?.home ?? "",
        instanceOnlyEnv: {
          ...input.environment,
          DSH_HOME: location?.home,
          DSH_PERMISSION_MODE: deepSeekPolicy(policy).sandbox,
        },
        credentialsGeneration: 0,
        permissionPolicyKey: policy,
        overlayHash: overlay?.hash ?? "",
        sideband: deepSeekAdmission(policy, input.enableUsagePatchPlugin),
      },
    } satisfies AcpSharedProcessPool.AcpSharedPoolConnection;
  });
  const connections = {
    supervised: yield* materialize("supervised"),
    full: yield* materialize("full"),
    read_only: yield* materialize("read_only"),
  };
  const apiKey = input.environment[DEEPSEEK_API_KEY];
  const failureOptions = {
    homeDirectory: yield* HostProcess.HomeDirectory,
    sensitiveValues: apiKey === undefined ? [] : [apiKey],
  };
  const adapter = yield* makeAcpAdapterV2({
    instanceId: input.instanceId,
    selfInvocation,
    ...(input.nativeLogging === undefined ? {} : { nativeLogging: input.nativeLogging }),
    flavor: {
      driver,
      runtimeHarness: "DeepSeek",
      capabilities: DeepSeekProviderCapabilitiesV2,
      mcpOverHttp: true,
      promptFailure: (cause) => deepSeekPromptFailure(cause, failureOptions),
      promptInactivityTimeout: "15 minutes",
      sharedPool: (policy) => connections[poolPolicy(policy)],
      restartRuntimeAfterInterrupt: false,
      terminateRuntimeProcessGroupOnInterrupt: false,
      retryWithoutHttpMcpOnStartupError: (error) =>
        isAcpRequestError(error) &&
        (error.method === "session/new" || error.method === "session/resume") &&
        error.code === -32603 &&
        isMcpStartupDetail(error.data),
      approvalOptions: ({ options }) =>
        options.flatMap((option): ReadonlyArray<ProviderApprovalOption> => {
          switch (option.kind) {
            case "allow_once":
              return [{ decision: "accept", label: option.name }];
            case "reject_once":
              return [{ decision: "decline", label: option.name }];
            default:
              return [];
          }
        }),
      applyModelSelection: applyDeepSeekModelSelection,
      ownedModelOptionIds: ["model", DEEPSEEK_REASONING_EFFORT],
      onSessionConfigurationUpdate: input.onSessionConfigurationUpdate,
      getModelContextWindow: (selection, _session, reported) =>
        reported ?? input.contextWindow(selection.model),
      permissionDisposition: (policy, request) =>
        poolPolicy(policy) !== "supervised" || acpPermissionDisposition(policy, request) === "deny"
          ? "deny"
          : "ask",
      makeRuntime: Effect.fn("DeepSeek.makeRuntime")(function* (runtime) {
        const sharedPool = runtime.sharedPool;
        if (sharedPool === undefined || location === undefined) {
          return yield* AcpRequestError.invalidParams("DeepSeek is disabled.");
        }
        const verified = yield* input.probedExecutable;
        const deferred =
          verified !== undefined &&
          deferredMcpCertificates.get(verified.realpath)?.has(verified.version) === true &&
          path.isAbsolute(sharedPool.key.command) &&
          (yield* fs
            .realPath(sharedPool.key.command)
            .pipe(Effect.orElseSucceed(() => undefined))) === verified.realpath;
        const httpMcpServers = deferred
          ? runtime.httpMcpServers?.map((server) =>
              isHttpMcpServer(server)
                ? {
                    ...server,
                    headers: [
                      ...(server.headers ?? []),
                      { name: MCP_TOOL_EXPOSURE_HEADER, value: "deferred" },
                    ],
                  }
                : server,
            )
          : runtime.httpMcpServers;
        return yield* AcpSessionRuntime.make({
          ...runtime,
          sharedPool,
          ...(httpMcpServers === undefined ? {} : { httpMcpServers }),
          processGroupPlatform: platform,
        });
      }),
    },
  });
  return ProviderAdapter.ProviderAdapterV2.of({
    ...adapter,
    maxConcurrentDelegatedSessions: Math.min(
      128,
      MAX_PROCESSES_PER_KEY * input.maxSessionsPerProcess,
    ),
    defaultReadOnlyForResearchDelegates: true,
    openSession: Effect.fn("DeepSeek.openSession")(function* (session) {
      if ((session.runtimePolicy.workspace?.extraRoots.length ?? 0) > 0) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail:
            "DeepSeek ACP supports a single working directory. Remove the extra workspace folders before starting a session.",
        });
      }
      if (!input.environment[DEEPSEEK_API_KEY]?.trim()) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail: "Set DEEPSEEK_API_KEY in this DeepSeek instance's environment.",
        });
      }
      return yield* adapter.openSession(session).pipe(
        Effect.mapError((error) => {
          const cause = error._tag === "ProviderAdapterOpenSessionError" ? error.cause : undefined;
          if (isAcpRequestError(cause) && cause.method === "session/resume") {
            if (cause.message.startsWith("session cwd does not match:")) {
              return new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: "DeepSeek session history belongs to a different working directory.",
                cause,
              });
            }
            if (cause.message.startsWith("session is not resumable:")) {
              return new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: "DeepSeek session history is missing or cannot be resumed.",
                cause,
              });
            }
          }
          return error;
        }),
      );
    }),
  });
});
