import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as DefectReporter from "./observability/DefectReporter.ts";
import * as LocalAuth from "./security/LocalAuth.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as SqlClient from "effect/sql/SqlClient";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  CLIENT_CAPABILITIES_QUERY_PARAM,
  SETTINGS_SECRET_REFERENCES_CAPABILITY,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@hobotnica/contracts";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { withOutputWindow } from "./rpc/OutputWindow.ts";
import { withSocketHeartbeat } from "./socketHeartbeat.ts";
import { rpcInstrumentationLayer } from "./observability/RpcInstrumentation.ts";
import { failEnvironmentAuthInvalid } from "./security/localAuthHttp.ts";
import { requestUrl } from "./requestUrl.ts";
import { ServerWsRpcGroup, makeLayerWsRpc, resolveWsOptionalServices } from "./ws/WsRpcHandlers.ts";

/** @public */
export { withLateConfigDiscovery, resolveOpenDiscoveryForConfig } from "./ws/WsConfigStream.ts";
/** @public */
export {
  subscribeOrchestrationV2Thread,
  subscribeOrchestrationV2Shell,
} from "./ws/WsOrchestrationStreams.ts";
/** @public */
export { ServerWsRpcGroup, layerWsRpc } from "./ws/WsRpcHandlers.ts";

function hasCompatibleOrchestrationProtocol(url: URL): boolean {
  return (
    url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM) ===
    String(ORCHESTRATION_PROTOCOL_VERSION)
  );
}

function readSettingsClient(url: URL) {
  const capabilities = url.searchParams.get(CLIENT_CAPABILITIES_QUERY_PARAM)?.split(",") ?? [];
  return {
    secretReferences: capabilities.includes(SETTINGS_SECRET_REFERENCES_CAPABILITY),
  };
}

// Default socket-level Defect frames end every pending client request.
export const WS_RPC_SERVER_OPTIONS = {
  disableTracing: true,
  disableFatalDefects: true,
} as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const pullRequests = yield* PullRequestService.PullRequestService;
    const sql = yield* SqlClient.SqlClient;
    const optionalServices = yield* resolveWsOptionalServices;
    return HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = requestUrl(request);
        if (Option.isNone(url) || !hasCompatibleOrchestrationProtocol(url.value)) {
          return HttpServerResponse.jsonUnsafe(
            {
              code: "orchestration_protocol_incompatible",
              message: `Update this client to one that supports orchestration protocol ${ORCHESTRATION_PROTOCOL_VERSION}.`,
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            },
            { status: 426 },
          );
        }
        const serverAuth = yield* LocalAuth.LocalAuth;
        const session = yield* serverAuth.authenticateWebSocket(request).pipe(
          Effect.catchTags({
            LocalAuthCredentialError: (error) => failEnvironmentAuthInvalid(error.reason),
          }),
        );
        const rpcWebSocketHttpEffect = yield* Effect.gen(function* () {
          const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
          yield* RpcServer.make(ServerWsRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
            Effect.provideService(RpcServer.Protocol, withOutputWindow(protocol)),
            Effect.provide(rpcInstrumentationLayer),
            Effect.forkScoped,
          );
          return httpEffect;
        }).pipe(
          Effect.provide(
            makeLayerWsRpc(session, readSettingsClient(url.value), optionalServices).pipe(
              Layer.provideMerge(RpcSerialization.layerJson),
              // Handler-context reporters see only request defects, not server-wide defects.
              Layer.provide(DefectReporter.layer),
              Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
              // Share server-lifetime PR caches across WS handlers and MCP tools.
              Layer.provide(Layer.succeed(PullRequestService.PullRequestService, pullRequests)),
            ),
          ),
        );
        const framedRpcWebSocketHttpEffect = rpcWebSocketHttpEffect.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            // The RPC server upgrades the request itself, so its socket is
            // wrapped through the request it reads.
            Object.create(request, {
              upgrade: {
                value: Effect.map(request.upgrade, (socket) => withSocketHeartbeat(socket)),
              },
            }),
          ),
        );
        return yield* Effect.raceFirst(
          framedRpcWebSocketHttpEffect,
          serverAuth
            .awaitSessionInvalidation(session)
            .pipe(Effect.as(HttpServerResponse.empty({ status: 401 }))),
        );
      }).pipe(
        Effect.catchTags({
          EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        }),
      ),
    );
  }),
);
