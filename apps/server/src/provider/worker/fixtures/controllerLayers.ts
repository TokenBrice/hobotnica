import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CodexSettings,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../../../config.ts";
import * as McpSessionRegistryTestkit from "../../../mcp/McpSessionRegistry.testkit.ts";
import * as CodexAdapter from "../../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import { layerWithRegistry } from "../../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as PortScanner from "../../../preview/PortScanner.ts";
import * as ServerSecretStore from "../../../security/ServerSecretStore.ts";
import { layerWithScope, WorkerRegistry } from "../Registry.ts";
import { WorkerScope } from "../Scope.ts";

export const nodeLayers = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const decodeSettings = Schema.decodeUnknownSync(CodexSettings);
const instanceId = ProviderInstanceId.make("codex");
export const threadId = ThreadId.make("thread:worker-pilot");
const modelSelection = { instanceId, model: "gpt-5.4" } as const;

export function controllerLayers(input: {
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly fakeCodex: string;
  readonly codexHome: string;
  readonly scopeController: WorkerScope["Service"];
}) {
  const configService = Layer.succeed(ServerConfig.ServerConfig, input.config);
  const registryLayer = layerWithScope.pipe(
    Layer.provide(Layer.succeed(WorkerScope, input.scopeController)),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(configService),
    Layer.provide(nodeLayers),
  );
  const adapterLayer = ProviderAdapterRegistry.layerFromAdaptersEffect(
    CodexAdapter.createCodexAdapterV2({
      instanceId,
      enabled: true,
      displayName: undefined,
      environment: [],
      config: decodeSettings({ binaryPath: input.fakeCodex, homePath: input.codexHome }),
    }).pipe(Effect.map((adapter) => [adapter])),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(CodexAdapter.CodexAppServerClientFactory)({}),
        registryLayer,
        PortScanner.layer,
        IdAllocator.layer,
        configService,
        nodeLayers,
      ),
    ),
  );
  const databaseLayer = Sqlite.layerFromPath(input.config.dbPath).pipe(Layer.provide(nodeLayers));
  const app = layerWithRegistry({ name: "worker-pilot" }, adapterLayer, {
    databaseLayer,
    runEffectWorker: false,
  });
  return Layer.mergeAll(app, registryLayer, McpSessionRegistryTestkit.layer);
}

export const startRun = Effect.fn("WorkerController.startRun")(function* (baseDir: string) {
  const registry = yield* WorkerRegistry;
  yield* registry.fenceLeftovers();
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-worker-pilot"),
    threadId,
    projectId: ProjectId.make("project:worker-pilot"),
    title: "Worker pilot",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: baseDir,
    createdBy: "user",
    creationSource: "web",
  });
  const turn = yield* orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
    ),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("start-worker-pilot"),
    threadId,
    messageId: MessageId.make("message:worker-pilot"),
    text: "Keep this turn alive.",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
  });
  yield* worker.drain();
  const view = yield* orchestrator.getThreadProjection(threadId);
  const run = view.runs[0];
  if (run?.status !== "running") return yield* Effect.die("Worker integration run did not start.");
  yield* Fiber.join(turn);
  const assistant = yield* orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.type === "turn-item.updated" &&
        event.payload.type === "assistant_message" &&
        event.payload.text === "before ",
    ),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );
  yield* fs.writeFileString(path.join(baseDir, "signal-before"), "");
  yield* Fiber.join(assistant);
  return run;
});
