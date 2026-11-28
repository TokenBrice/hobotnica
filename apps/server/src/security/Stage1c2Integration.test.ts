// @effect-diagnostics nodeBuiltinImport:off -- Verifies 0600 file permissions directly on disk.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { WebSocket } from "@effect/platform-node/NodeWS";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentHttpApi,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as NetAddress from "effect/net/NetAddress";

import { issueAssetUrl } from "../assets/AssetAccess.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import { issueAttachmentUploadUrl } from "../assets/AttachmentUpload.ts";
import * as NativeAppIconResolver from "../assets/NativeAppIconResolver.ts";
import * as WorkspacePreviewRevisions from "../assets/WorkspacePreviewRevisions.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as LocalAuthHttp from "./localAuthHttp.ts";
import * as LoopbackGuard from "./LoopbackGuard.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { SESSION_COOKIE_NAME, sessionCookieName } from "./utils.ts";

class IntegrationAuthApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const CallerIdentityToolkit = Toolkit.make(
  Tool.make("whoami_thread", {
    description: "Returns the authenticated MCP thread identity.",
    success: Schema.Struct({
      threadId: Schema.String,
      providerSessionId: Schema.String,
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

describe("Stage 1c-2 integrated security round-trips", () => {
  it.live(
    "isolates concurrent MCP threads with selective revocation, persists 0600 secrets, and serves signed assets and attachment uploads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const environmentId = EnvironmentId.make("env-stage1c2-integration");
          const layerConfig = ServerConfig.layerTest(process.cwd(), {
            prefix: "hobotnica-stage1c2-",
          }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
          const layerSecrets = ServerSecretStore.layer.pipe(Layer.provideMerge(layerConfig));
          const layerEnv = Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
          });
          const layerHttpServer = NodeHttpServer.layer(NodeHttp.createServer, {
            host: "127.0.0.1",
            port: 0,
          });
          const layerAuth = LocalAuth.layer.pipe(
            Layer.provideMerge(layerSecrets),
            Layer.provideMerge(layerEnv),
            Layer.provideMerge(layerHttpServer),
          );
          const layerAssets = Layer.mergeAll(
            AssetSigner.layer,
            WorkspacePreviewRevisions.layer,
            WorkspacePaths.layer,
            DocumentText.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({}),
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.succeed(BuiltInDrivers.SourceControlDrivers, []),
            Layer.mock(NativeAppIconResolver.NativeAppIconResolver)({}),
            Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
            FetchHttpClient.layer,
          ).pipe(Layer.provideMerge(layerAuth));
          const layerMcpRegistry = McpSessionRegistry.layer.pipe(
            Layer.provideMerge(layerEnv),
            Layer.provideMerge(layerAssets),
          );

          const layerWsSessionRoute = HttpRouter.add(
            "GET",
            "/ws",
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const auth = yield* LocalAuth.LocalAuth;
              const session = yield* auth.authenticateWebSocket(request).pipe(
                Effect.catchTags({
                  LocalAuthCredentialError: () => Effect.fail("unauth" as const),
                }),
              );
              const upgraded = request.upgrade.pipe(
                Effect.flatMap((socket) =>
                  Effect.scoped(socket.reader.pipe(Effect.andThen(Effect.never))),
                ),
                Effect.as(HttpServerResponse.empty()),
              );
              return yield* Effect.raceFirst(
                upgraded,
                auth
                  .awaitSessionInvalidation(session)
                  .pipe(Effect.as(HttpServerResponse.empty({ status: 401 }))),
              );
            }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 401 }))),
          );

          const layerRoutes = Layer.mergeAll(
            HttpApiBuilder.layer(IntegrationAuthApi).pipe(
              Layer.provide(LocalAuthHttp.layer),
              Layer.provide(LocalAuthHttp.layerAuthenticatedAuth),
            ),
            layerWsSessionRoute,
            ServerHttp.layerAssetRoute,
            ServerHttp.layerAttachmentUploadRoute,
            McpHttpServer.layerMcpTransport(
              McpHttpServer.toolkitRegistration(
                CallerIdentityToolkit,
                McpToolAccess.toLayer(CallerIdentityToolkit, {
                  whoami_thread: McpToolAccess.reads(() =>
                    McpInvocationContext.McpInvocationContext.pipe(
                      Effect.map((scope) => ({
                        threadId: String(scope.thread?.threadId ?? ""),
                        providerSessionId: scope.thread?.providerSessionId ?? "",
                      })),
                    ),
                  ),
                }),
              ),
            ).pipe(
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
            ),
          ).pipe(Layer.provide(ServerHttp.layerBrowserApiCors), Layer.provide(LoopbackGuard.layer));

          const context = yield* Layer.build(
            HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
              Layer.provideMerge(layerMcpRegistry),
            ),
          );

          const server = Context.get(context, HttpServer.HttpServer);
          if (!NetAddress.isInetAddress(server.address)) {
            throw new Error("Expected TCP server address");
          }
          const port = server.address.port;
          const baseUrl = `http://127.0.0.1:${port}`;
          const httpClient = Context.get(context, HttpClient.HttpClient);
          const registry = Context.get(context, McpSessionRegistry.McpSessionRegistry);
          const secretStore = Context.get(context, ServerSecretStore.ServerSecretStore);
          const localAuth = Context.get(context, LocalAuth.LocalAuth);
          const serverConfig = Context.get(context, ServerConfig.ServerConfig);

          // 1. Two concurrent threads call MCP via McpSessionRegistry; revoking one keeps the other working.
          const threadA = ThreadId.make("thread-concurrent-a");
          const threadB = ThreadId.make("thread-concurrent-b");
          const credA = yield* registry.issue({
            threadId: threadA,
            providerInstanceId: ProviderInstanceId.make("codex"),
          });
          const credB = yield* registry.issue({
            threadId: threadB,
            providerInstanceId: ProviderInstanceId.make("codex"),
          });

          const callWhoami = (authorization: string) =>
            Effect.gen(function* () {
              const init = yield* httpClient.post(`${baseUrl}/mcp`, {
                headers: {
                  accept: "application/json, text/event-stream",
                  authorization,
                },
                body: HttpBody.jsonUnsafe({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "stage1c2-test", version: "1.0.0" },
                  },
                }),
              });
              if (init.status !== 200) {
                return { status: init.status, structuredContent: undefined };
              }
              const sessionId = init.headers["mcp-session-id"]!;
              const call = yield* httpClient.post(`${baseUrl}/mcp`, {
                headers: {
                  accept: "application/json, text/event-stream",
                  authorization,
                  "mcp-session-id": sessionId,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.jsonUnsafe({
                  jsonrpc: "2.0",
                  id: 2,
                  method: "tools/call",
                  params: { name: "whoami_thread", arguments: {} },
                }),
              });
              const body = (yield* call.json) as {
                readonly result: { readonly structuredContent: Record<string, string> };
              };
              return { status: call.status, structuredContent: body.result.structuredContent };
            });

          const [resA, resB] = yield* Effect.all(
            [
              callWhoami(credA.config.authorizationHeader),
              callWhoami(credB.config.authorizationHeader),
            ],
            { concurrency: "unbounded" },
          );
          expect(resA).toEqual({
            status: 200,
            structuredContent: {
              threadId: threadA,
              providerSessionId: credA.config.providerSessionId,
            },
          });
          expect(resB).toEqual({
            status: 200,
            structuredContent: {
              threadId: threadB,
              providerSessionId: credB.config.providerSessionId,
            },
          });

          // Revoke thread A: thread A is rejected with 401 while thread B still works.
          yield* registry.revokeThread(threadA);
          const [afterRevokeA, afterRevokeB] = yield* Effect.all(
            [
              callWhoami(credA.config.authorizationHeader),
              callWhoami(credB.config.authorizationHeader),
            ],
            { concurrency: "unbounded" },
          );
          expect(afterRevokeA.status).toBe(401);
          expect(afterRevokeB.status).toBe(200);
          expect(afterRevokeB.structuredContent?.threadId).toBe(threadB);

          // Durable local CLI owner bearer authenticates on /mcp (200), unscoped to any thread.
          const ownerToken = yield* LocalAuth.readOwnerToken().pipe(
            Effect.provide(Layer.succeedContext(context)),
          );
          const ownerMcp = yield* callWhoami(`Bearer ${ownerToken}`);
          expect(ownerMcp).toEqual({
            status: 200,
            structuredContent: {
              threadId: "",
              providerSessionId: "",
            },
          });

          // Invalid bearer gets 401 on /mcp.
          expect((yield* callWhoami("Bearer not-a-valid-token")).status).toBe(401);

          // Browser session cookies (both port-scoped and legacy) and Origin headers are rejected on /mcp with 403.
          const browserSession = yield* localAuth.createSession();
          const portCookiePair = `${sessionCookieName(port)}=${browserSession.sessionToken}`;
          const cookieMcp = yield* httpClient.post(`${baseUrl}/mcp`, {
            headers: {
              cookie: portCookiePair,
            },
            body: HttpBody.jsonUnsafe({}),
          });
          expect(cookieMcp.status).toBe(403);

          const legacyCookieMcp = yield* httpClient.post(`${baseUrl}/mcp`, {
            headers: {
              cookie: `${SESSION_COOKIE_NAME}=${browserSession.sessionToken}`,
            },
            body: HttpBody.jsonUnsafe({}),
          });
          expect(legacyCookieMcp.status).toBe(403);

          const originMcp = yield* httpClient.post(`${baseUrl}/mcp`, {
            headers: {
              origin: baseUrl,
              authorization: `Bearer ${ownerToken}`,
            },
            body: HttpBody.jsonUnsafe({}),
          });
          expect(originMcp.status).toBe(403);

          // 1b. Live WebSocket authenticated with port-scoped browser cookie terminates promptly on DELETE /api/auth/session.
          const wsUrl = `ws://127.0.0.1:${port}/ws`;
          const wsOpened = yield* Deferred.make<void, string>();
          const wsClosed = yield* Deferred.make<void, string>();
          const ws = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const socket = new WebSocket(wsUrl, {
                origin: baseUrl,
                headers: { cookie: portCookiePair },
              });
              socket.once("open", () => {
                Deferred.doneUnsafe(wsOpened, Exit.succeed(undefined));
              });
              socket.once("error", (err) => {
                Deferred.doneUnsafe(wsOpened, Exit.fail(err.message));
                Deferred.doneUnsafe(wsClosed, Exit.fail(err.message));
              });
              socket.once("close", () => {
                Deferred.doneUnsafe(wsClosed, Exit.succeed(undefined));
              });
              return socket;
            }),
            (socket) => Effect.sync(() => socket.terminate()),
          );
          yield* Deferred.await(wsOpened);
          expect(ws.readyState).toBe(WebSocket.OPEN);
          const logoutRes = yield* httpClient.del(`${baseUrl}/api/auth/session`, {
            headers: {
              origin: baseUrl,
              cookie: portCookiePair,
            },
          });
          expect(logoutRes.status).toBe(200);
          yield* Deferred.await(wsClosed).pipe(Effect.timeout("5 seconds"));

          // 2. Saved credential round-trip via ServerSecretStore (0600 on disk).
          const secretBytes = new TextEncoder().encode("saved-provider-api-key-v1");
          yield* secretStore.set("integration-credential", secretBytes);
          const loadedSecret = yield* secretStore.get("integration-credential");
          expect(Option.isSome(loadedSecret)).toBe(true);
          expect(new TextDecoder().decode(Option.getOrThrow(loadedSecret))).toBe(
            "saved-provider-api-key-v1",
          );
          const credStat = NodeFS.statSync(
            NodePath.join(serverConfig.secretsDir, "integration-credential.bin"),
          );
          expect(credStat.mode & 0o777).toBe(0o600);

          // 3. Attachment upload round-trip (POST /api/attachments/upload/:token -> 204).
          const uploadPayload = new TextEncoder().encode("hello-stage-1c2-upload");
          const uploadInfo = yield* issueAttachmentUploadUrl({
            type: "file",
            name: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: uploadPayload.byteLength,
          }).pipe(Effect.provide(Layer.succeedContext(context)));
          const uploadRes = yield* httpClient.post(`${baseUrl}${uploadInfo.relativeUrl}`, {
            body: HttpBody.uint8Array(uploadPayload, "text/plain"),
          });
          expect(uploadRes.status).toBe(204);

          // 4. Signed asset URL round-trip for the uploaded attachment (GET /api/assets/:token/:fileName -> 200 with exact bytes).
          const signedAsset = yield* issueAssetUrl({
            resource: {
              _tag: "attachment",
              attachmentId: uploadInfo.attachmentId,
              mimeType: "text/plain",
              fileName: "notes.txt",
            },
          }).pipe(Effect.provide(Layer.succeedContext(context)));

          const assetRes = yield* httpClient.get(`${baseUrl}${signedAsset.relativeUrl}`);
          expect(assetRes.status).toBe(200);
          expect(yield* assetRes.text).toBe("hello-stage-1c2-upload");

          const tamperedUrl = signedAsset.relativeUrl.replace(
            "/api/assets/",
            "/api/assets/tampered",
          );
          const tamperedRes = yield* httpClient.get(`${baseUrl}${tamperedUrl}`);
          expect(tamperedRes.status).toBe(404);

          // 5. LoopbackGuard blocks cross-origin preflights, Origin: null, and DNS-rebinding Host headers even with CORS middleware mounted.
          const evilPreflight = yield* httpClient.options(`${baseUrl}/api/auth/session`, {
            headers: {
              origin: "http://evil.test",
              "access-control-request-method": "POST",
            },
          });
          expect(evilPreflight.status).toBe(403);

          const nullOriginRes = yield* httpClient.get(`${baseUrl}/api/auth/session`, {
            headers: { origin: "null" },
          });
          expect(nullOriginRes.status).toBe(403);

          const rebindStatus = yield* Effect.promise(
            () =>
              new Promise<number>((resolve, reject) => {
                const req = NodeHttp.request(
                  {
                    host: "127.0.0.1",
                    port,
                    path: "/api/auth/session",
                    method: "GET",
                    headers: { Host: "evil.test:3873" },
                  },
                  (res) => {
                    res.resume();
                    resolve(res.statusCode ?? 0);
                  },
                );
                req.on("error", reject);
                req.end();
              }),
          );
          expect(rebindStatus).toBe(421);
        }),
      ),
  );
});
