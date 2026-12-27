import { expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { AssetSigner } from "../../../assets/AssetSigner.ts";
import { createPendingAttachmentId } from "../../../attachmentStore.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import { DocumentText } from "../../../provider/DocumentText.ts";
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
      sendToThread: () =>
        Effect.succeed({ run: { id: RunId.make("run"), status: "running" } } as never),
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
