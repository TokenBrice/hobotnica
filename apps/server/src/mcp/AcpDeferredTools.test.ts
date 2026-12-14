import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@hobotnica/contracts";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import { makeAcpMcpOverAcpBridge } from "@hobotnica/provider-acp/server/mcpOverAcpBridge";
import { makeAcpSessionRuntimeWithCertifiedTransport } from "@hobotnica/provider-acp/testing";
import { MCP_TOOL_EXPOSURE_HEADER } from "@hobotnica/shared/mcpApp";
import {
  ACP_MCP_AUTHORIZATION_ENV,
  ACP_MCP_ENDPOINT_ENV,
  ACP_MCP_TOOL_EXPOSURE_ENV,
} from "@hobotnica/shared/mcpIdentity";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpServer, Tool, Toolkit } from "effect/ai";
import { HttpRouter } from "effect/http";
import { AcpRequestError } from "effect-acp/errors";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("deferred-acp");
const providerInstanceId = ProviderInstanceId.make("acp");
const direct = [
  "delegate_task",
  "delegate_wave",
  "hobotnica_thread_wait",
  "orchestrator_capabilities",
  "request_secret",
  "send_to_user",
  "task_status",
] as const;
const probeTool = <Name extends string>(name: Name) =>
  Tool.make(name, {
    description: name,
    parameters: Schema.Struct({ text: Schema.String }),
    success: Schema.Struct({ text: Schema.String }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  });
const tools = Toolkit.make(
  ...direct.map(probeTool),
  probeTool("echo"),
  probeTool("hobotnica_thread_list"),
  probeTool("summarize"),
);
const registrySchema = Schema.Struct({
  tools: Schema.Array(Schema.Struct({ name: Schema.String, inputSchema: Schema.Json })),
  listChanged: Schema.Number,
});

const makeRegistry = McpSessionRegistry.make().pipe(
  Effect.provideService(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.die("unused"),
  }),
);

const serveTools = Effect.fn("AcpDeferredTools.serve")(function* (synchronizeSearches = false) {
  const registry = yield* makeRegistry;
  const bothSearchesAdmitted = yield* Deferred.make<void>();
  let searchesAdmitted = 0;
  const barrier = McpServer.middleware<{ provides: never }>()(
    Effect.succeed((effect, { method, target }) =>
      Effect.suspend(() => {
        if (
          synchronizeSearches &&
          method === "tools/call" &&
          target === "tool_search" &&
          ++searchesAdmitted <= 2
        ) {
          if (searchesAdmitted === 2) Deferred.doneUnsafe(bothSearchesAdmitted, Effect.void);
          return Deferred.await(bothSearchesAdmitted).pipe(Effect.andThen(effect));
        }
        return effect;
      }),
    ),
    { global: true },
  );
  const echo = McpToolAccess.reads(({ text }: { text: string }) => Effect.succeed({ text }));
  const registration = McpHttpServer.toolkitRegistration(
    tools,
    McpToolAccess.toLayer(tools, {
      delegate_task: echo,
      delegate_wave: echo,
      hobotnica_thread_list: echo,
      hobotnica_thread_wait: echo,
      orchestrator_capabilities: echo,
      request_secret: echo,
      send_to_user: echo,
      task_status: echo,
      echo,
      summarize: echo,
    }),
  );
  yield* HttpRouter.serve(
    McpHttpServer.layerMcpTransport(
      Layer.mergeAll(registration, McpHttpServer.layerToolSearch, barrier),
    ).pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);
  return registry;
});

type Credential = Awaited<
  Effect.Success<ReturnType<McpSessionRegistry.McpSessionRegistry["Service"]["issue"]>>
>["config"];

type Transport = "stdio" | "http" | "acp";

function descriptors(credential: Credential, stdioPath: string, rawDeferred: boolean) {
  return {
    mcpServers: [
      {
        name: "hobotnica",
        command: process.execPath,
        args: [stdioPath, "acp-mcp-bridge"],
        env: [
          { name: ACP_MCP_AUTHORIZATION_ENV, value: credential.authorizationHeader },
          { name: ACP_MCP_ENDPOINT_ENV, value: credential.endpoint },
          { name: ACP_MCP_TOOL_EXPOSURE_ENV, value: rawDeferred ? "deferred" : "eager" },
        ],
      },
    ],
    httpMcpServers: [
      {
        type: "http" as const,
        name: "hobotnica",
        url: credential.endpoint,
        headers: [
          { name: "Authorization", value: credential.authorizationHeader },
          ...(rawDeferred
            ? [
                { name: MCP_TOOL_EXPOSURE_HEADER.toUpperCase(), value: "deferred" },
                { name: "t3-tool-exposure", value: "deferred" },
              ]
            : []),
        ],
      },
    ],
    acpMcpServers: [
      {
        type: "acp" as const,
        name: "hobotnica",
        serverId: `hobotnica:${credential.providerSessionId}`,
      },
    ],
  };
}

const openAgent = Effect.fn("AcpDeferredTools.openAgent")(function* (
  credential: Credential,
  transport: Transport,
  {
    mode = "reload",
    certified,
    rawDeferred = false,
  }: {
    mode?: "reload" | "cache-only";
    certified?: Transport;
    rawDeferred?: boolean;
  } = {},
) {
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const script = yield* path.fromFileUrl(
    new URL("../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const stdio = yield* path.fromFileUrl(new URL("../bin.ts", import.meta.url));
  const options: AcpSessionRuntime.AcpSessionRuntimeOptions = {
    ...descriptors(credential, stdio, rawDeferred),
    spawn: {
      command: process.execPath,
      args: [script],
      shell: false,
      env: {
        T3_ACP_MCP_REGISTRY: mode,
        T3_ACP_MCP_HTTP: transport === "stdio" ? "0" : "1",
        T3_ACP_MCP_ACP: transport === "acp" ? "1" : "0",
        T3_ACP_SESSION_LIFECYCLE: "1",
      },
    },
    cwd: process.cwd(),
    clientInfo: { name: "acp-test", version: "1" },
  };
  const runtime = yield* certified === undefined
    ? AcpSessionRuntime.make(options)
    : makeAcpSessionRuntimeWithCertifiedTransport(options, process.execPath, certified);
  const bridge = yield* makeAcpMcpOverAcpBridge({ allocateConnectionId: random.uuidV4() });
  const activate = (next: Credential) =>
    bridge
      .registerServer(
        next.threadId,
        `hobotnica:${next.providerSessionId}`,
        Effect.succeed({ endpoint: next.endpoint, authorization: next.authorizationHeader }),
      )
      .pipe(Effect.as(descriptors(next, stdio, rawDeferred)));
  yield* activate(credential);
  yield* Effect.addFinalizer(() => bridge.dispose);
  const mapError = Effect.mapError((cause: Error) => AcpRequestError.internalError(cause.message));
  yield* runtime.handleMcpConnect((request) =>
    Effect.flatMap(runtime.nativeMcpToolExposure ?? Effect.undefined, (toolExposure) =>
      bridge.connect(request, {
        toolExposure,
        notify: (message) => runtime.notify("mcp/message", message),
      }),
    ).pipe(mapError),
  );
  yield* runtime.handleMcpMessage((request) => bridge.message(request).pipe(mapError));
  yield* runtime.handleMcpNotification((request) => bridge.notification(request).pipe(mapError));
  yield* runtime.handleMcpDisconnect((request) => bridge.disconnect(request).pipe(mapError));
  const { sessionId } = yield* runtime.start();
  const replySchema = Schema.Struct({ _meta: Schema.Struct({ mockMcpResult: Schema.Unknown }) });
  const request = (method: string, params?: object, session = sessionId) =>
    runtime
      .request("session/prompt", {
        sessionId: session,
        prompt: [{ type: "text", text: JSON.stringify({ method, params }) }],
      })
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(replySchema)),
        Effect.map(({ _meta }) => _meta.mockMcpResult),
      );
  return {
    sessionId,
    runtime,
    registry: (session?: string) =>
      request("registry", undefined, session).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(registrySchema)),
      ),
    call: (name: string, args: object) => request("call", { name, arguments: args }),
    search: (query: string) => request("call", { name: "tool_search", arguments: { query } }),
    disconnect: request("disconnect"),
    activation: activate,
  };
});

const issue = (registry: McpSessionRegistry.McpSessionRegistry["Service"], thread: string) =>
  registry
    .issue({ threadId: ThreadId.make(thread), providerInstanceId })
    .pipe(Effect.map(({ config }) => config));

const layerTest = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpServer.layerTest);
const initialNames = [...direct, "tool_search"];
const names = (registry: typeof registrySchema.Type) =>
  registry.tools.map(({ name }) => name).sort();

it.live.each(["stdio", "http", "acp"] as const)(
  "reloads the model registry over %s and invokes the newly listed tool",
  (transport) =>
    Effect.gen(function* () {
      const registry = yield* serveTools();
      const credential = yield* issue(registry, "thread-1");
      const agent = yield* openAgent(credential, transport, { certified: transport });
      expect(names(yield* agent.registry())).toEqual(initialNames);
      expect(yield* agent.search("echo")).toMatchObject({
        structuredContent: { tools: [{ name: "echo" }] },
      });
      const relisted = yield* agent.registry();
      expect(relisted.listChanged).toBe(1);
      expect(relisted.tools.find(({ name }) => name === "echo")?.inputSchema).toMatchObject({
        properties: { text: { type: "string" } },
        required: ["text"],
      });
      expect(yield* agent.call("echo", { text: "same session" })).toMatchObject({
        structuredContent: { text: "same session" },
      });
      yield* agent.search("echo");
      yield* agent.search("quux");
      yield* agent.search("request_secret");
      expect((yield* agent.registry()).listChanged).toBe(1);
      expect(yield* agent.search("hobotnica_thread_list")).toMatchObject({
        structuredContent: {
          tools: expect.arrayContaining([
            expect.objectContaining({ name: "hobotnica_thread_list" }),
          ]),
        },
      });
      expect(names(yield* agent.registry())).toContain("hobotnica_thread_list");

      yield* agent.runtime.resumeSession(agent.sessionId, yield* agent.activation(credential));
      expect(yield* agent.registry()).toMatchObject({ listChanged: 0 });
      expect(names(yield* agent.registry())).toContain("echo");
      yield* agent.disconnect;
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("isolates simultaneous searches, credential rotation and a fork", () =>
  Effect.gen(function* () {
    const registry = yield* serveTools(true);
    const firstCredential = yield* issue(registry, "thread-1");
    const secondCredential = yield* issue(registry, "thread-2");
    const [first, second] = yield* Effect.all(
      [
        openAgent(firstCredential, "acp", { certified: "acp" }),
        openAgent(secondCredential, "acp", { certified: "acp", mode: "cache-only" }),
      ],
      { concurrency: "unbounded" },
    );
    yield* Effect.all([first.search("echo"), second.search("summarize")], {
      concurrency: "unbounded",
    });
    expect(names(yield* first.registry())).toContain("echo");
    expect(names(yield* first.registry())).not.toContain("summarize");
    expect(yield* second.registry()).toMatchObject({ listChanged: 1 });
    expect(names(yield* second.registry())).toEqual(initialNames);
    expect(yield* second.call("summarize", { text: "missing" }).pipe(Effect.result)).toMatchObject({
      _tag: "Failure",
    });
    expect((yield* first.registry()).listChanged).toBe(1);
    yield* second.runtime.resumeSession(
      second.sessionId,
      yield* second.activation(secondCredential),
    );
    expect(names(yield* second.registry())).toContain("summarize");
    expect(names(yield* second.registry())).not.toContain("echo");

    const forkCredential = yield* issue(registry, "thread-1-fork");
    const fork = yield* first.runtime.forkSession(
      first.sessionId,
      yield* first.activation(forkCredential),
    );
    expect(names(yield* first.registry(fork.sessionId))).toEqual(initialNames);

    const firstToken = firstCredential.authorizationHeader.slice("Bearer ".length);
    const revokedScope = yield* registry.resolve(firstToken);
    yield* registry.revokeProviderSession(firstCredential.providerSessionId);
    expect(revokedScope?.toolExposure?.revoked).toBe(true);
    expect(revokedScope?.toolExposure?.activated.size).toBe(0);
    const rotated = yield* issue(registry, "thread-1");
    yield* first.runtime.loadSession(first.sessionId, yield* first.activation(rotated));
    expect(names(yield* first.registry())).toEqual(initialNames);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.each(["stdio", "http", "acp"] as const)(
  "keeps the same binary eager on uncertified %s even with raw deferred descriptors",
  (transport) =>
    Effect.gen(function* () {
      const registry = yield* serveTools();
      const credential = yield* issue(registry, "thread-eager");
      const agent = yield* openAgent(credential, transport, {
        certified: transport === "acp" ? "http" : "acp",
        rawDeferred: true,
      });
      expect(names(yield* agent.registry())).toEqual(
        [...direct, "echo", "hobotnica_thread_list", "summarize"].sort(),
      );
      expect(yield* agent.runtime.nativeMcpToolExposure ?? Effect.undefined).toBeUndefined();
      yield* agent.disconnect;
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("renegotiates an ordinary credential after the server restarts", () =>
  Effect.gen(function* () {
    const serve = (scope: Scope.Scope) =>
      Layer.buildWithScope(NodeHttpServer.layerTest, scope).pipe(
        Effect.flatMap((context) =>
          serveTools().pipe(
            Effect.provideContext(context),
            Effect.provideService(Scope.Scope, scope),
          ),
        ),
      );
    const scope = yield* Effect.scope;
    const serverScope = yield* Scope.fork(scope);
    const registry = yield* serve(serverScope);
    const credential = yield* issue(registry, "thread-restart");
    const agent = yield* openAgent(credential, "http", { certified: "http" });
    yield* agent.search("echo");
    expect((yield* agent.registry()).listChanged).toBe(1);
    yield* agent.disconnect;
    yield* Scope.close(serverScope, Exit.void);

    const restarted = yield* serve(scope);
    const token = credential.authorizationHeader.slice("Bearer ".length);
    expect(yield* restarted.resolve(token)).toBeUndefined();
    const next = yield* issue(restarted, "thread-restart");
    yield* agent.runtime.resumeSession(agent.sessionId, yield* agent.activation(next));
    expect(names(yield* agent.registry())).toEqual(initialNames);
    yield* agent.search("echo");
    expect((yield* agent.registry()).listChanged).toBe(1);
    yield* agent.disconnect;
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
