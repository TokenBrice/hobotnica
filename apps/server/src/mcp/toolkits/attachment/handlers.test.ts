import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { serializeAssistantCitation } from "@hobotnica/shared/testing/assistantCitations";
import { ServerConfig } from "../../../config.ts";
import * as SqliteTestkit from "../../../persistence/Sqlite.testkit.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import { OrchestrationEffectWorkerV2 } from "../../../orchestration-v2/EffectWorker.ts";
import * as ProviderAdapterRegistryTestkit from "../../../orchestration-v2/ProviderAdapterRegistry.testkit.ts";
import * as ThreadManagementServiceTestkit from "../../../orchestration-v2/ThreadManagementService.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../../../orchestration-v2/Adapters/codexIdentity.ts";
import { commands } from "../../../orchestration-v2/testkit/OrchestrationBuilders.ts";
import * as ProviderReplayHarness from "../../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  CODEX_DRIVER,
  makeTestAdapter,
  type CapturedTurn,
} from "../../../orchestration-v2/testkit/ProviderSwitch.integration.testkit.ts";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { AssetSigner } from "../../../assets/AssetSigner.ts";
import { createPendingAttachmentId } from "../../../attachmentStore.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import { DocumentText, layer as layerDocumentText } from "../../../provider/DocumentText.ts";
import { ServerSecretStore } from "../../../security/ServerSecretStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { configTest, layerNodePlatform } from "../../../testUtils/layers.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { HandlersLayer } from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { layer } from "./handlers.ts";
import { AttachmentToolkit } from "./tools.ts";

it.effect("reads destination messages only when a fresh send references stored files", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:test");
    let shell = liveThreadShell(threadId);
    let historyReads = 0;
    let replay = false;
    const threads = Layer.mock(ThreadManagementService)({
      getThreadShell: () => Effect.succeed(shell),
      getProjectThreadRecords: (_target, fields) => {
        if (fields.some((field) => field === "messages")) historyReads++;
        return Effect.succeed(idleThreadProjection(shell));
      },
      hasReceipt: () => Effect.succeed(replay),
      sendToThread: ({ messageId }) =>
        Effect.succeed({
          message: { id: messageId },
          run: { id: RunId.make("run"), status: "running" },
        } as never),
    });
    const toolkit = yield* AttachmentToolkit.pipe(Effect.provide(HandlersLayer.layer(layer)));
    const send = (
      params: Parameters<typeof toolkit.handle<"hobotnica_thread_send_attachments">>[1],
    ) =>
      toolkit.handle("hobotnica_thread_send_attachments", params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)!.result),
        Effect.provideService(McpInvocationContext, {
          environmentId: EnvironmentId.make("test"),
          requestNamespace: "test",
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 0,
          client: undefined,
          thread: {
            threadId,
            providerSessionId: "test",
            providerInstanceId: shell.providerInstanceId,
          },
        }),
        Effect.provide(threads),
      );
    const image = (id: string) => ({
      id,
      type: "image",
      name: "file.png",
      mimeType: "image/png",
      sizeBytes: 3,
    });
    expect(yield* send({ localPaths: ["relative.png"] })).toMatchObject({
      code: "invalid_request",
    });
    expect(yield* send({ attachments: [image(createPendingAttachmentId())] })).toMatchObject({
      code: "orchestration_error",
    });
    const attachments = [image("stored")];
    replay = true;
    expect(yield* send({ attachments, clientRequestId: "retry" })).toMatchObject({ runId: "run" });
    expect(historyReads).toBe(0);
    replay = false;
    expect(yield* send({ attachments })).toMatchObject({ code: "invalid_request" });
    expect(historyReads).toBe(1);
    const parentThreadId = ThreadId.make("thread:parent");
    shell = {
      ...shell,
      creationSource: "provider",
      lineage: { ...shell.lineage, parentThreadId, relationshipToParent: "subagent" },
    };
    expect(yield* send({ attachments, clientRequestId: "native" })).toMatchObject({
      code: "thread_not_sendable",
      message: expect.stringContaining(`message its parent thread ${parentThreadId}`),
    });
    expect(historyReads).toBe(1);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(AssetSigner)({}),
        Layer.mock(ServerSecretStore)({}),
        Layer.mock(ProjectService)({ getById: () => Effect.succeedNone }),
        ServerSettings.layerTest(),
        configTest("mcp-attachment-reads-"),
        Layer.mock(DocumentText)({}),
      ).pipe(Layer.provideMerge(layerNodePlatform)),
    ),
  ),
);

it.effect(
  "binds attachment retries to their request and replays rejection after upload cleanup",
  () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "test" };
      const adapter = makeTestAdapter({
        instanceId,
        driver: CODEX_DRIVER,
        capabilities: CodexProviderCapabilitiesV2,
        modelSelection,
        capturedTurns,
        responseByRunOrdinal: {},
        holdFirstTurn: yield* Deferred.make<void>(),
        heldRunningToolCall: { id: TurnItemId.make("tool"), toolName: "running" },
      });
      const databaseLayer = SqliteTestkit.layerMemory;
      const orchestration = ProviderReplayHarness.layerWithRegistry(
        { name: "attachment-retry" },
        ProviderAdapterRegistryTestkit.layerSingle(adapter),
        { databaseLayer, runEffectWorker: false },
      );
      const threadsLayer = ThreadManagementServiceTestkit.layer.pipe(
        Layer.provideMerge(orchestration),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(databaseLayer))),
      );
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService;
        const threadId = ThreadId.make("target");
        const otherId = ThreadId.make("other");
        const environmentId = EnvironmentId.make("test");
        for (const id of [threadId, otherId]) {
          yield* threads.dispatch(
            commands.threadCreate({
              commandId: CommandId.make(`create:${id}`),
              threadId: id,
              projectId: ProjectId.make("project"),
              title: "Test",
              modelSelection,
            }),
          );
        }
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { attachmentsDir } = yield* ServerConfig;
        const toolkit = yield* AttachmentToolkit.pipe(Effect.provide(HandlersLayer.layer(layer)));
        const send = (
          params: Parameters<typeof toolkit.handle<"hobotnica_thread_send_attachments">>[1],
          sessionId = "client",
        ) =>
          toolkit.handle("hobotnica_thread_send_attachments", params).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((results) => results.at(-1)!.result),
            Effect.provideService(McpInvocationContext, {
              environmentId,
              requestNamespace: `client:${sessionId}`,
              client: { sessionId, label: "Test", access: "full-access" },
              thread: undefined,
              capabilities: new Set(["orchestration"] as const),
              issuedAt: 0,
            }),
          );
        const upload = () =>
          Effect.gen(function* () {
            const id = createPendingAttachmentId();
            const file = path.join(attachmentsDir, `${id}.png`);
            yield* fs.writeFile(file, new Uint8Array(4));
            return {
              file,
              attachments: [
                { id, type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 4 },
              ],
            };
          });
        const first = yield* upload();
        const input = {
          threadId,
          clientRequestId: "retry",
          message: "Check",
          attachments: first.attachments,
        };
        const [sent, concurrent] = yield* Effect.all([send(input), send(input)], {
          concurrency: 2,
        });
        expect(sent).toMatchObject({
          threadId,
          messageId: expect.any(String),
          runId: expect.any(String),
        });
        expect(concurrent).toEqual(sent);
        yield* fs.remove(first.file);
        expect(yield* send(input)).toEqual(sent);
        for (const change of [
          { message: "Changed" },
          { threadId: otherId },
          { attachments: [{ ...input.attachments[0]!, name: "new.png" }] },
          { localPaths: ["/workspace/new.png"] },
        ]) {
          expect(yield* send({ ...input, ...change })).toMatchObject({
            code: "invalid_request",
            message: expect.stringContaining("clientRequestId"),
          });
        }
        const before = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
        expect(before.messages).toHaveLength(1);
        expect(before.runs).toHaveLength(1);
        expect(yield* fs.readDirectory(attachmentsDir)).toHaveLength(1);
        const worker = yield* OrchestrationEffectWorkerV2;
        yield* worker.drain();
        expect(yield* Ref.get(capturedTurns)).toHaveLength(1);
        const quote = serializeAssistantCitation({
          version: 1,
          environmentId,
          threadId,
          messageId: MessageId.make("quoted"),
          text: "\u0001".repeat(8000),
          start: 0,
          end: 8000,
          prefix: "",
          suffix: "",
        });
        const next = yield* upload();
        const rejectedInput = {
          ...input,
          clientRequestId: "too-long",
          message: "x".repeat(80_000) + quote,
          attachments: next.attachments,
        };
        const rejected = yield* send(rejectedInput);
        expect(rejected).toMatchObject({
          code: "orchestration_error",
          message: expect.stringContaining("after expanding quotes"),
        });
        expect(yield* send(rejectedInput)).toEqual(rejected);
        yield* fs.remove(next.file);
        expect(yield* send(rejectedInput)).toEqual(rejected);
        expect(yield* send({ ...rejectedInput, message: "different" })).toMatchObject({
          code: "invalid_request",
        });
        const stored = {
          threadId: otherId,
          attachments: (yield* upload()).attachments,
          clientRequestId: input.clientRequestId,
        };
        expect(yield* send(stored, "other")).toMatchObject({ threadId: otherId });

        // Claimed uploads are removed from uploadOwners after send succeeds.
        const prepared = yield* toolkit
          .handle("hobotnica_attachment_prepare_upload", {
            upload: { name: "claim.png", mimeType: "image/png", sizeBytes: 4 },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((rows) => rows.at(-1)!.result as { readonly attachmentId: string }),
            Effect.provideService(McpInvocationContext, {
              environmentId,
              requestNamespace: "client:owner",
              client: { sessionId: "owner", label: "Test", access: "full-access" },
              thread: undefined,
              capabilities: new Set(["orchestration"] as const),
              issuedAt: 0,
            }),
          );
        yield* fs.writeFile(
          path.join(attachmentsDir, `${prepared.attachmentId}.png`),
          new Uint8Array(4),
        );
        const claimedSend = yield* send(
          {
            threadId: otherId,
            attachments: [
              {
                id: prepared.attachmentId,
                type: "image",
                name: "claim.png",
                mimeType: "image/png",
                sizeBytes: 4,
              },
            ],
          },
          "owner",
        );
        expect(claimedSend).toMatchObject({ threadId: otherId });
        const discardAfterClaim = yield* toolkit
          .handle("hobotnica_attachment_discard", { attachmentId: prepared.attachmentId })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((rows) => rows.at(-1)!.result),
            Effect.provideService(McpInvocationContext, {
              environmentId,
              requestNamespace: "client:owner",
              client: { sessionId: "owner", label: "Test", access: "full-access" },
              thread: undefined,
              capabilities: new Set(["orchestration"] as const),
              issuedAt: 0,
            }),
          );
        expect(discardAfterClaim).toMatchObject({ code: "invalid_request" });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            threadsLayer,
            Layer.mock(AssetSigner)({
              sign: () => Effect.succeed("sig"),
            }),
            Layer.mock(ServerSecretStore)({}),
            Layer.mock(ProjectService)({}),
            configTest("mcp-attachment-retry-"),
            layerDocumentText,
          ).pipe(Layer.provideMerge(layerNodePlatform)),
        ),
      );
    }),
);
