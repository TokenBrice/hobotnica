import * as NodeHttp from "node:http";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  HttpServer,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Option from "effect/Option";
import { VoiceSessionService } from "../voice/VoiceSessionService.ts";
import {
  DICTATION_CONTROL_PATH,
  layerDictationControlRoute,
  layerDictationDraftRoute,
} from "../http.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as CockpitUiCommandHub from "./CockpitUiCommandHub.ts";
import * as DictationDraft from "./DictationDraft.ts";

const enabled = {
  voice: { ...DEFAULT_SERVER_SETTINGS.voice, externalDictationBridgeEnabled: true },
};
const platform = Layer.mergeAll(
  NodeServices.layer,
  PlatformNodeCrypto.layer,
  FetchHttpClient.layer,
);

it.effect("creates the private token on live opt-in without waiting for a request", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "dictation-toggle-" });
    const changed = yield* Deferred.make<void>();
    const processed = yield* Deferred.make<void>();
    const settings = Effect.gen(function* () {
      return (yield* Deferred.isDone(changed))
        ? { ...DEFAULT_SERVER_SETTINGS, ...enabled }
        : DEFAULT_SERVER_SETTINGS;
    });
    const changes = Stream.fromEffect(Deferred.await(changed).pipe(Effect.andThen(settings))).pipe(
      Stream.concat(Stream.fromEffect(Deferred.succeed(processed, undefined)).pipe(Stream.drain)),
    );
    const context = yield* Layer.build(
      DictationDraft.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            ServerConfig.layerTest(base, base),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
            CockpitUiCommandHub.layer,
            Layer.mock(ServerSettingsService)({
              getSettings: settings,
              subscribeChanges: Effect.succeed(changes),
            }),
          ),
        ),
      ),
    );
    const bridge = Context.get(context, DictationDraft.DictationDraft);
    const config = Context.get(context, ServerConfig.ServerConfig);
    const file = path.join(config.secretsDir, "dictation-bridge-token");
    expect(yield* bridge.isEnabled).toBe(false);
    expect(yield* bridge.verifyToken("wrong")).toBe(false);
    expect(yield* fs.exists(file)).toBe(false);
    yield* Deferred.succeed(changed, undefined);
    yield* Deferred.await(processed);
    expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
    const token = (yield* fs.readFileString(file)).trim();
    expect(yield* bridge.verifyToken(token)).toBe(true);
    yield* fs.remove(file);
    expect(yield* bridge.verifyToken(token)).toBe(false);
    expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live(
  "authenticates loopback drafts, validates targets and delivers only to visible owners",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "dictation-http-" });
      const projectId = ProjectId.make("project");
      const deps = Layer.mergeAll(
        ProjectionStore.layer.pipe(Layer.provide(SqliteTestkit.layerMemory)),
        CockpitUiCommandHub.layer,
        ServerConfig.layerTest(base, base),
        ServerSettingsService.layerTest(enabled),
      );
      const context = yield* Layer.build(
        HttpRouter.serve(layerDictationDraftRoute, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provide(DictationDraft.layer),
          Layer.provideMerge(deps),
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
          ),
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      if (!NetAddress.isInetAddress(server.address)) throw new Error("Expected TCP test server.");
      const port = server.address.port;
      const config = Context.get(context, ServerConfig.ServerConfig);
      const projections = Context.get(context, ProjectionStore.ProjectionStoreV2);
      const commands = Context.get(context, CockpitUiCommandHub.CockpitUiCommandHub);
      const tokenPath = path.join(config.secretsDir, "dictation-bridge-token");
      expect((yield* fs.stat(tokenPath)).mode & 0o777).toBe(0o600);
      const token = (yield* fs.readFileString(tokenPath)).trim();
      expect(token).toMatch(/^[a-f0-9]{64}$/);
      const authorization = `Bearer ${token}`;
      const uri = `http://127.0.0.1:${port}${DictationDraft.DICTATION_DRAFT_PATH}`;
      const client = yield* HttpClient.HttpClient;
      const request = (payload: object, headers: Record<string, string> = { authorization }) =>
        client.execute(
          HttpClientRequest.post(uri, { headers }).pipe(HttpClientRequest.bodyJsonUnsafe(payload)),
        );
      const provider = ProviderInstanceId.make("codex");
      const now = yield* DateTime.now;

      const createThread = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) => {
        const threadId = ThreadId.make(id);
        return projections.apply({
          id: EventId.make(`created:${id}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId,
            title: id,
            providerInstanceId: provider,
            modelSelection: { instanceId: provider, model: "test" },
            createdBy: "user",
            creationSource: "web",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "main",
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledAt: null,
            settledOverride: null,
            lastVisitedAt: null,
            deletedAt: null,
            ...overrides,
          },
        });
      };
      yield* createThread("wanted");
      yield* createThread("archived", { archivedAt: now });
      yield* createThread("deleted", { deletedAt: now });
      yield* createThread("fenced", {
        linkOrigin: { sessionId: "linked", label: "Linked", access: "auto" },
      });

      const payload = { text: "Здраво\u202e\tсвете!\nЋао\u0000\u0085" };
      const reject = Effect.fnUntraced(function* (
        body: object,
        status: number,
        error: string,
        headers?: Record<string, string>,
      ) {
        const response = yield* request(body, headers);
        expect(response.status).toBe(status);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(yield* response.json).toMatchObject({ error });
      });
      yield* reject(payload, 401, "unauthorized", {});
      yield* reject(payload, 401, "unauthorized", { authorization: "Bearer wrong" });
      yield* reject(payload, 403, "cookies_forbidden", { authorization, cookie: "other=1" });
      const settings = Context.get(context, ServerSettingsService);
      yield* settings.updateSettings({ voice: { externalDictationBridgeEnabled: false } });
      yield* reject(payload, 403, "bridge_disabled");
      yield* settings.updateSettings(enabled);
      yield* reject({ text: "Ћ".repeat(16 * 1024) }, 413, "body_too_large");
      const streamed = yield* client.execute(
        HttpClientRequest.post(uri, { headers: { authorization } }).pipe(
          HttpClientRequest.bodyStream(Stream.make(new Uint8Array(32 * 1024), new Uint8Array(1))),
        ),
      );
      expect(streamed.status).toBe(413);
      yield* reject({ text: "" }, 400, "invalid_request");
      yield* reject({ text: " \n\t\u0000" }, 400, "invalid_request");
      yield* reject({ ...payload, mode: "send" }, 400, "invalid_request");
      for (const threadId of ["missing", "deleted", " wanted", "wanted\u202e"]) {
        yield* reject({ ...payload, threadId }, 404, "thread_not_found");
      }
      for (const threadId of ["archived", "fenced"]) {
        yield* reject({ ...payload, threadId }, 409, "thread_unavailable");
      }

      yield* commands
        .subscribe({ visible: true, focused: true })
        .pipe(Stream.toQueue({ capacity: 4 }));
      yield* commands
        .subscribe({ ownerConnection: Symbol(), visible: false })
        .pipe(Stream.toQueue({ capacity: 4 }));
      yield* reject(payload, 503, "cockpit_unavailable");
      const emitted = yield* commands
        .subscribe({ ownerConnection: Symbol(), visible: true })
        .pipe(Stream.toQueue({ capacity: 4 }));
      const active = yield* request(payload);
      expect(active.headers["cache-control"]).toBe("no-store");
      expect(yield* active.json).toEqual({
        ok: true,
        status: "delivered",
        threadId: null,
        mode: "append",
      });
      expect(yield* Queue.take(emitted)).toMatchObject({
        type: "insertDictation",
        source: "external_dictation",
        targetThreadId: null,
        mode: "append",
        text: "Здраво\tсвете!\nЋао",
      });
      const targeted = yield* request({ ...payload, threadId: "wanted", mode: "replace" });
      expect(yield* targeted.json).toEqual({
        ok: true,
        status: "delivered",
        threadId: "wanted",
        mode: "replace",
      });
      expect(yield* Queue.take(emitted)).toMatchObject({
        targetThreadId: "wanted",
        mode: "replace",
      });
      yield* fs.chmod(tokenPath, 0o644);
      yield* reject(payload, 401, "unauthorized");
    }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect(
  "voice control has a separate opt-in, private bearer, loopback checks and 8 KiB cap",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped();
      const actions: string[] = [];
      const context = yield* Layer.build(
        DictationDraft.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
              CockpitUiCommandHub.layer,
              ServerConfig.layerTest(base, base),
              ServerSettingsService.layerTest({ voice: { enabled: true } }),
              Layer.mock(VoiceSessionService)({
                control: ({ action }) =>
                  Effect.sync(() => {
                    actions.push(action);
                    return { ok: true, status: "recording", captureId: "1" } as const;
                  }),
              }),
            ),
          ),
        ),
      );
      const bridge = Context.get(context, DictationDraft.DictationDraft);
      const config = Context.get(context, ServerConfig.ServerConfig);
      const settings = Context.get(context, ServerSettingsService);
      expect(yield* bridge.isEnabled).toBe(false);
      const file = path.join(config.secretsDir, "dictation-bridge-token");
      expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
      const authorization = "Bearer " + (yield* fs.readFileString(file)).trim();
      const http = yield* HttpRouter.toHttpEffect(layerDictationControlRoute).pipe(
        Effect.provide(
          context.pipe(Context.add(ServerConfig.ServerConfig, { ...config, port: 15222 })),
        ),
      );
      const host = "127.0.0.1:15222";
      const check = Effect.fnUntraced(function* (
        status: number,
        expected: object,
        body: object = { action: "start" },
        headers: Record<string, string> = { authorization },
        peer = "127.0.0.1",
      ) {
        const request = HttpServerRequest.fromWeb(
          new Request("http://" + host + DICTATION_CONTROL_PATH, {
            method: "POST",
            headers: { host, ...headers },
            body: JSON.stringify(body),
          }),
        ).modify({ remoteAddress: Option.some(peer) });
        const response = yield* http.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        );
        expect(response.status).toBe(status);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(
          yield* Effect.promise(() => HttpServerResponse.toWeb(response).json()),
        ).toMatchObject(expected);
      });
      yield* check(403, { error: "non_loopback_peer" }, {}, { authorization }, "192.0.2.1");
      yield* check(401, { error: "unauthorized" }, {}, {});
      yield* check(401, { error: "unauthorized" }, {}, { authorization: "Bearer invalid" });
      yield* check(403, { error: "cookies_forbidden" }, {}, { authorization, cookie: "id=x" });
      yield* settings.updateSettings({
        voice: { enabled: false, externalDictationBridgeEnabled: true },
      });
      yield* check(403, { error: "voice_disabled" });
      yield* settings.updateSettings({
        voice: { enabled: true, externalDictationBridgeEnabled: false },
      });
      yield* check(
        413,
        { error: "body_too_large" },
        { action: "start", threadId: "x".repeat(8192) },
      );
      yield* check(400, { error: "invalid_request" }, { action: "send" });
      for (const action of ["start", "stop", "toggle", "cancel"])
        yield* check(200, { ok: true }, { action });
      expect(actions).toEqual(["start", "stop", "toggle", "cancel"]);
      yield* fs.chmod(file, 0o644);
      yield* check(401, { error: "unauthorized" });
    }).pipe(Effect.provide(platform)),
);
