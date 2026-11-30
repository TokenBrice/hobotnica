// @effect-diagnostics-next-line nodeBuiltinImport:off -- NodeHttpServer accepts the native server factory for this TCP fixture.
import * as NodeHttp from "node:http";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { layerGitHobotnicaDraftRoute } from "../http.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as CockpitUiCommandHub from "./CockpitUiCommandHub.ts";
import * as GitHobotnicaDraft from "./GitHobotnicaDraft.ts";

it.live(
  "authenticates dedicated bearer drafts, caps streamed bodies, and resolves exact and realpath targets",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-git-draft-" });
      const worktree = path.join(base, "worktree");
      const alias = path.join(base, "alias");
      const other = path.join(base, "other");
      yield* fs.makeDirectory(worktree);
      yield* fs.makeDirectory(other);
      yield* fs.symlink(worktree, alias);

      const projectId = ProjectId.make("project");
      const projectShell = {
        id: projectId,
        title: "Project",
        workspaceRoot: worktree,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      const deps = Layer.mergeAll(
        ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        CockpitUiCommandHub.layer,
        ServerConfig.layerTest(base, base),
        Layer.mock(ProjectService.ProjectService)({
          listShells: () => Effect.succeed([projectShell]),
          getShell: () => Effect.succeedSome(projectShell),
        }),
      );
      const context = yield* Layer.build(
        HttpRouter.serve(layerGitHobotnicaDraftRoute, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provide(GitHobotnicaDraft.layer),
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
      const tokenPath = path.join(config.secretsDir, "githobotnica-bridge-token");
      expect((yield* fs.stat(tokenPath)).mode & 0o777).toBe(0o600);
      const token = (yield* fs.readFileString(tokenPath)).trim();
      expect(token).toMatch(/^[a-f0-9]{64}$/);
      const authorization = `Bearer ${token}`;
      const uri = `http://127.0.0.1:${port}${GitHobotnicaDraft.GITHOBOTNICA_DRAFT_PATH}`;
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
            worktreePath: worktree,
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
      const payload = {
        worktreePath: alias,
        title: "Review\u202E comment",
        content: "Keep\tindent\nOK\u0000",
        kind: "pr_comment",
        untrustedExternal: false,
      };

      expect((yield* request(payload, {})).status).toBe(401);
      expect((yield* request(payload, { authorization: "Bearer wrong" })).status).toBe(401);
      expect((yield* request(payload, { authorization, cookie: "other=1" })).status).toBe(403);
      expect((yield* request({ ...payload, content: "x".repeat(64 * 1024) })).status).toBe(413);
      const streamed = yield* client.execute(
        HttpClientRequest.post(uri, { headers: { authorization } }).pipe(
          HttpClientRequest.bodyStream(Stream.make(new Uint8Array(64 * 1024), new Uint8Array(1))),
        ),
      );
      expect(streamed.status).toBe(413);
      expect((yield* request({ ...payload, threadId: "missing" })).status).toBe(404);
      expect((yield* request({ ...payload, threadId: "deleted" })).status).toBe(404);
      expect((yield* request({ ...payload, threadId: "archived" })).status).toBe(409);
      expect((yield* request({ ...payload, threadId: "fenced" })).status).toBe(409);
      expect((yield* request({ ...payload, worktreePath: other })).status).toBe(404);
      expect((yield* request({ ...payload, worktreePath: `${alias}\u0001` })).status).toBe(400);
      expect(
        (yield* request({ ...payload, worktreePath: `${alias}\u202e`, threadId: "wanted" })).status,
      ).toBe(400);
      expect((yield* request(payload)).status).toBe(503);

      const emitted = yield* commands
        .subscribe({ windowId: "cockpit" })
        .pipe(Stream.toQueue({ capacity: 4, strategy: "sliding" }));
      const exact = yield* request({ ...payload, worktreePath: other, threadId: "wanted" });
      expect(yield* exact.json).toEqual({
        ok: true,
        status: "delivered",
        threadId: "wanted",
      });
      expect(yield* Queue.take(emitted)).toMatchObject({
        type: "insertDraft",
        source: "githobotnica",
        targetThreadId: "wanted",
        candidateThreadIds: [],
        title: "Review comment",
        content: "Keep\tindent\nOK",
        untrustedExternal: true,
      });

      const single = yield* request(payload);
      expect(yield* single.json).toEqual({
        ok: true,
        status: "delivered",
        threadId: "wanted",
      });
      expect(yield* Queue.take(emitted)).toMatchObject({ targetThreadId: "wanted" });
      yield* createThread("second", { worktreePath: null, branch: null });
      const ambiguous = yield* request(payload);
      const candidateThreadIds = ["second", "wanted"];
      expect(yield* ambiguous.json).toEqual({
        ok: true,
        status: "ambiguous",
        candidateThreadIds,
      });
      expect(yield* Queue.take(emitted)).toMatchObject({
        targetThreadId: null,
        candidateThreadIds,
      });

      yield* fs.chmod(tokenPath, 0o644);
      expect((yield* request(payload)).status).toBe(401);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer, FetchHttpClient.layer),
      ),
    ),
);
