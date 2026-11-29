// @effect-diagnostics-next-line nodeBuiltinImport:off -- The broker fixture returns the raw HMAC used by the Rust peer.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- NodeHttpServer accepts the native server factory for this TCP fixture.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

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
import * as HostProcess from "@hobotnica/shared/HostProcess";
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
import * as ServerSettings from "../serverSettings.ts";
import * as ClaudeVilleBridge from "./ClaudeVilleBridge.ts";
import * as IntegrationFollow from "./IntegrationFollow.ts";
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

      const stateHome = path.join(base, "xdg-state");
      const gitState = path.join(stateHome, "githobotnica");
      const descriptorPath = path.join(gitState, "browser-instance.json");
      yield* fs.makeDirectory(gitState, { recursive: true, mode: 0o700 });
      const followed: Array<unknown> = [];
      const followContext = yield* Layer.build(
        IntegrationFollow.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                claudeVilleFollowThread: true,
                gitHobotnicaFollowRepo: true,
              }),
              Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
              Layer.succeed(ServerConfig.ServerConfig, config),
              Layer.succeed(
                ProjectService.ProjectService,
                Context.get(context, ProjectService.ProjectService),
              ),
              Layer.mock(ClaudeVilleBridge.ClaudeVilleBridge)({
                baseUrl: ClaudeVilleBridge.DEFAULT_CLAUDEVILLE_BASE_URL,
                tokenPath,
                instanceId: "test-instance",
                bootId: "test-boot",
                mode: "dev",
                focus: (input) =>
                  Effect.sync(() => {
                    followed.push(input);
                    return { ok: true, status: "focused" as const };
                  }),
              }),
              Layer.succeed(HostProcess.Platform, "linux"),
            ),
          ),
        ),
      );
      const follow = Context.get(followContext, IntegrationFollow.IntegrationFollow);
      const runFollow = (thread: string) =>
        follow
          .followThread(ThreadId.make(thread))
          .pipe(Effect.provideService(HostProcess.Environment, { XDG_STATE_HOME: stateHome }));
      expect(yield* runFollow("fenced")).toEqual({
        claudeVille: "rejected",
        gitHobotnica: "rejected",
      });
      expect(yield* runFollow("wanted")).toEqual({
        claudeVille: "focused",
        gitHobotnica: "unreachable",
      });
      expect(followed).toEqual([{ threadId: "wanted", mode: "follow" }]);

      const messages: Array<string> = [];
      const challenges: Buffer[] = [];
      const brokerToken = "1234567890abcdef1234567890abcdef";
      let proofKey = brokerToken;
      let ack = "ok\n";
      const listener = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeNet.Server>((resolve) => {
              const peer = NodeNet.createServer((socket) => {
                let challenge = Buffer.alloc(0);
                let message = "";
                socket.on("data", (chunk: Buffer) => {
                  if (challenge.length < 16) {
                    challenge = Buffer.concat([challenge, chunk]);
                    if (challenge.length < 16) return;
                    challenges.push(challenge);
                    const proof = NodeCrypto.createHmac("sha256", proofKey)
                      .update("browser-instance-server-v2")
                      .update(challenge)
                      .digest();
                    socket.write(proof.subarray(0, 11));
                    socket.write(proof.subarray(11));
                    return;
                  }
                  message += chunk.toString();
                  if (message.endsWith("\n")) {
                    messages.push(message);
                    socket.write(ack.slice(0, 1));
                    socket.end(ack.slice(1));
                  }
                });
              });
              peer.listen(0, "127.0.0.1", () => resolve(peer));
            }),
        ),
        (peer) => Effect.promise(() => new Promise<void>((resolve) => peer.close(() => resolve()))),
      );
      const address = listener.address();
      if (address === null || typeof address === "string")
        throw new Error("Missing broker address");
      const descriptor = {
        version: 2,
        port: address.port,
        token: brokerToken,
        pid: 123,
        product: "githobotnica",
      };

      yield* fs.writeFileString(descriptorPath, JSON.stringify(descriptor));
      expect((yield* runFollow("wanted")).gitHobotnica).toBe("unreachable");
      expect(challenges).toHaveLength(0);
      const capableDescriptor = JSON.stringify({
        ...descriptor,
        capabilities: ["handoff_v1", "no_focus"],
      });
      const descriptorTarget = path.join(base, "descriptor-target");
      yield* fs.writeFileString(descriptorTarget, capableDescriptor);
      yield* fs.remove(descriptorPath);
      yield* fs.symlink(descriptorTarget, descriptorPath);
      expect((yield* runFollow("wanted")).gitHobotnica).toBe("unreachable");
      expect(challenges).toHaveLength(0);
      yield* fs.remove(descriptorPath);
      yield* fs.writeFileString(descriptorPath, capableDescriptor, { mode: 0o600 });

      expect(yield* runFollow("wanted")).toEqual({
        claudeVille: "focused",
        gitHobotnica: "followed",
      });
      expect((yield* runFollow("second")).gitHobotnica).toBe("followed");
      const requestPrefix = {
        version: 2,
        token: brokerToken,
        product: "githobotnica",
        path: { encoding: "unix_bytes", value: [...Buffer.from(worktree)] },
        target: "existing_window",
      };
      const requestSuffix = { hobotnica_state_dir: config.stateDir, no_focus: true };
      expect(messages).toEqual([
        JSON.stringify({
          ...requestPrefix,
          branch: "main",
          thread_id: "wanted",
          ...requestSuffix,
        }) + "\n",
        JSON.stringify({ ...requestPrefix, thread_id: "second", ...requestSuffix }) + "\n",
      ]);
      expect(challenges.map((challenge) => challenge.length)).toEqual([16, 16]);

      proofKey = "wrong-key";
      expect((yield* runFollow("wanted")).gitHobotnica).toBe("rejected");
      expect(messages).toHaveLength(2);
      proofKey = brokerToken;
      ack = "rejected\n";
      expect((yield* runFollow("wanted")).gitHobotnica).toBe("rejected");
      yield* Effect.promise(() => new Promise<void>((resolve) => listener.close(() => resolve())));
      expect((yield* runFollow("wanted")).gitHobotnica).toBe("unreachable");

      yield* fs.chmod(tokenPath, 0o644);
      expect((yield* request(payload)).status).toBe(401);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer, FetchHttpClient.layer),
      ),
    ),
);
