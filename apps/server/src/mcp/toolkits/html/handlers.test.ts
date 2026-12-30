import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@hobotnica/contracts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { McpSchema, McpServer } from "effect/ai";

import { resolveAttachmentPathById } from "../../../attachmentStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PreviewBrowser from "../../../preview/PreviewBrowser.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import { layerInProcessMcpServer } from "../../McpHttpServer.testkit.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { configTest, layerNodePlatform } from "../../../testUtils/layers.ts";

const threadId = ThreadId.make("thread:html-image-permission");
const providerThreadId = ProviderThreadId.make("provider-thread:html-image-permission");
const providerSessionId = ProviderSessionId.make("provider-session:html-image-permission");
const shell = {
  ...liveThreadShell(threadId, { runtimeMode: "approval-required" }),
  activeProviderThreadId: providerThreadId,
};
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("html-image-permission"),
  capabilities: new Set(["preview", "orchestration"]),
  issuedAt: 0,
  requestNamespace: "html-image-permission",
  thread: {
    threadId,
    providerInstanceId: shell.providerInstanceId,
    providerSessionId: "credential:html-image-permission",
  },
  client: undefined,
};
const clientInfo = { name: "html-image-permission", version: "1" };
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo,
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  getClient: Effect.die("No client requests expected."),
});
const browserUnavailable = new PreviewBrowser.PreviewBrowserInstallError({
  detail: "test browser sentinel",
});
const layer = McpHttpServer.layerHtmlToolkit.pipe(
  Layer.provide(ServerSettings.layerTest()),
  Layer.provideMerge(layerInProcessMcpServer),
  Layer.provide(
    Layer.mock(PreviewBrowser.PreviewBrowser)({
      executable: Effect.fail(browserUnavailable),
      installed: Effect.succeedNone,
    }),
  ),
  Layer.provide(McpProviderSessions.layer),
);

it.effect("only inlines workspace images for supervised HTML tool callers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const directory = yield* fs.makeTempDirectoryScoped();
    const workspace = path.join(directory, "workspace");
    yield* fs.makeDirectory(workspace);
    const inside = path.join(workspace, "inside.svg");
    const outside = path.join(directory, "outside.svg");
    yield* fs.writeFileString(inside, "<svg><title>inside fixture</title></svg>");
    yield* fs.writeFileString(outside, "<svg><title>outside fixture</title></svg>");
    let caller = shell;
    const registration = layer.pipe(
      Layer.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.sync(() => caller),
          getThreadRecords: () =>
            Effect.sync(() => ({
              ...idleThreadProjection(caller),
              providerThreads: [
                {
                  id: providerThreadId,
                  providerSessionId,
                  appThreadId: threadId,
                  providerInstanceId: caller.providerInstanceId,
                } as OrchestrationV2ProviderThread,
              ],
              providerSessions: [
                { id: providerSessionId, cwd: workspace } as OrchestrationV2ProviderSession,
              ],
            })),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (
        name: "html_preview" | "html_render",
        image: string,
        caller: McpInvocationContext.McpInvocationScope = scope,
      ) =>
        server
          .callTool({
            name,
            arguments: {
              html: `<img src="${image}">`,
              ...(name === "html_render" ? { title: "Image test", height: 240 } : {}),
            },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      for (const name of ["html_preview", "html_render"] as const) {
        const rejected = yield* call(name, outside);
        expect(rejected.isError).toBe(true);
        expect(JSON.stringify(rejected.content)).toContain("inside the calling thread");
      }
      const checkAllowed = Effect.fnUntraced(function* (image: string) {
        const preview = yield* call("html_preview", image);
        expect(JSON.stringify(preview.content)).toContain("test browser sentinel");
        const result = yield* call("html_render", image);
        expect(result.isError).toBeFalsy();
        const attachmentId = (result.structuredContent as { htmlRender: { attachmentId: string } })
          .htmlRender.attachmentId;
        const attachment = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId,
        });
        expect(attachment).not.toBeNull();
        const rendered = yield* fs.readFileString(attachment!);
        const bytes = yield* fs.readFile(image);
        expect(rendered).toContain(
          `data:image/svg+xml;base64,${Buffer.from(bytes).toString("base64")}`,
        );
      });
      yield* checkAllowed(inside);
      caller = { ...caller, runtimeMode: "full-access" };
      yield* checkAllowed(outside);
      // It writes the reply's attachment, not the checkout.
      const readOnly = yield* call("html_render", inside, {
        ...scope,
        workspaceAccess: "read_only",
      });
      expect(readOnly.isError, JSON.stringify(readOnly.content)).toBeFalsy();
    }).pipe(Effect.provide(registration));
  }).pipe(
    Effect.provide(configTest("t3-mcp-html-scope-").pipe(Layer.provideMerge(layerNodePlatform))),
  ),
);
