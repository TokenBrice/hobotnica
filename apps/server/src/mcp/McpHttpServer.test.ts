import * as NodeHttp from "node:http";
import type { PreviewAutomationHost } from "@hobotnica/contracts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  IssueUnavailableError,
  OrchestratorMcpFailure,
  PreviewTabId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@hobotnica/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import {
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectFileLoader from "../project/ProjectFileLoader.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadWatchReactor from "../orchestration-v2/ThreadWatchReactor.ts";
import * as ThreadWatchStore from "../orchestration-v2/ThreadWatchStore.ts";
import * as WaveTestkit from "../orchestration-v2/WaveCoordinator.testkit.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as WorktreeSetupRunner from "../project/WorktreeSetupRunner.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as LocalAuth from "../security/LocalAuth.ts";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

import * as GitManager from "../git/GitManager.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as ServerSettings from "../serverSettings.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { withoutRoleAlwaysLoad, withToolListChanged } from "./mcpAuthMiddleware.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { SERVER_MCP_TOOLKITS, layerInProcessMcpServer } from "./McpHttpServer.testkit.ts";
import * as PreviewSnapshotBounds from "./previewSnapshotBounds.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as IssuesHandlers from "./toolkits/issues/handlers.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");
const threadId = ThreadId.make("thread-mcp-test");
const alternateTabId = PreviewTabId.make("tab-mcp-alternate");
const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const invocation = {
  environmentId,
  requestNamespace: "provider-session-mcp-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-mcp-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});
const layerTest = McpHttpServer.layerPreviewToolkit.pipe(
  Layer.provideMerge(layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(Layer.mock(PreviewManager.PreviewManager)({})),
  Layer.provideMerge(PreviewAutomationBroker.layer),
  Layer.provideMerge(configTest("t3-mcp-http-server-test-")),
  Layer.provideMerge(layerNodePlatform),
);
const layerPullRequestsTest = McpHttpServer.layerPullRequestsToolkit.pipe(
  Layer.provideMerge(layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(PullRequestService.PullRequestService)({}),
      Layer.mock(GitManager.GitManager)({}),
      Layer.mock(Orchestrator.OrchestratorV2)({}),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
      ServerSettings.layerTest(),
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  ),
);

const snapshotResult = {
  url: "http://example.test/",
  title: "Example",
  loading: false,
  visibleText: "Example",
  accessibilityTree: {},
  consoleEntries: [],
  networkEntries: [],
  actionTimeline: [],
  screenshot: {
    mimeType: "image/png",
    data: Buffer.from("png").toString("base64"),
    width: 10,
    height: 5,
  },
};

const serveSnapshots = (
  clientId: string,
  result: unknown,
  supportedOperations?: PreviewAutomationHost["supportedOperations"],
) =>
  Effect.gen(function* () {
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const inputs: Array<unknown> = [];
    const events = yield* broker.connect({
      clientId,
      environmentId,
      ...(supportedOperations === undefined ? {} : { supportedOperations }),
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      inputs.push(event.request.input);
      return broker.respond({
        clientId,
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    return inputs;
  });

/** Records every span and the order spans start and end in, by span ID. */
const recordSpans = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const order: Array<string> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      order.push(`start ${span.spanId}`);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        order.push(`end ${span.spanId}`);
      };
      return span;
    },
  });
  return { tracer, spans, order };
};

const callTool = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = invocation,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

const outsideClientInvocation: McpInvocationContext.McpInvocationScope = {
  ...invocation,
  thread: undefined,
  requestNamespace: "client:outside-test",
  client: { sessionId: "outside-test", label: "Hobotnica CLI", access: "full-access" },
  capabilities: new Set(["orchestration"]),
};

const callSnapshot = (args: Record<string, unknown>) => callTool("preview_snapshot", args);

it.effect("rejects a metadata-only response when the screenshot is saved", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* serveSnapshots("mcp-missing-pixels", {
        ...snapshotResult,
        screenshot: { width: 10, height: 5 },
      });
      const result = yield* callSnapshot({ save: true });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: expect.stringContaining("did not contain requested PNG pixels") },
      ]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

const layerRecordingTools = (calls: Array<unknown>) => {
  const RecordingToolkit = Toolkit.make(
    OrchestratorToolkit.tools.delegate_task,
    OrchestratorToolkit.tools.delegate_wave,
    OrchestratorToolkit.tools.hobotnica_thread_list,
    OrchestratorToolkit.tools.hobotnica_thread_read,
    OrchestratorToolkit.tools.hobotnica_thread_wait,
    ProjectToolkit.tools.hobotnica_project_list,
    ProjectToolkit.tools.hobotnica_project_update,
    ThreadToolkit.tools.hobotnica_queue,
    ProjectToolkit.tools.hobotnica_thread_launch,
  );
  const record = McpToolAccess.reads((params: unknown) =>
    Effect.sync(() => calls.push(params)).pipe(
      Effect.andThen(
        Effect.fail(new OrchestratorMcpFailure({ code: "thread_not_found", message: "Recorded." })),
      ),
    ),
  );
  return McpHttpServer.toolkitRegistration(
    RecordingToolkit,
    McpToolAccess.toLayer(RecordingToolkit, {
      delegate_task: record,
      delegate_wave: record,
      hobotnica_thread_list: record,
      hobotnica_thread_read: record,
      hobotnica_thread_wait: record,
      hobotnica_project_list: record,
      hobotnica_project_update: record,
      hobotnica_queue: record,
      hobotnica_thread_launch: record,
    }),
  ).pipe(
    Layer.provideMerge(layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ProjectFileLoader.ProjectFileLoader)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({}),
        Layer.mock(DocumentText.DocumentText)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        configTest("t3-mcp-http-server-test-"),
        NodeCrypto.layer,
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

it.effect.each([{}, { includeImage: false }])(
  "returns bounded structural preview snapshot failures %#",
  (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
        const events = yield* broker.connect({
          clientId: "mcp-failure-client",
          environmentId,
        });
        yield* Stream.runForEach(events, (event) =>
          event.type === "connected"
            ? Effect.void
            : broker.respond({
                clientId: "mcp-failure-client",
                connectionId: event.connectionId,
                requestId: event.request.requestId,
                ok: false,
                error: {
                  _tag: "PreviewAutomationExecutionError",
                  message: "sensitive renderer failure",
                  detail: { consoleOutput: "sensitive browser output" },
                },
              }),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        const snapshot = yield* server
          .callTool({ name: "preview_snapshot", arguments: input })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

        const message = "Preview automation snapshot failed on client mcp-failure-client.";
        expect(snapshot.isError).toBe(true);
        expect(snapshot.content).toEqual([
          { type: "text", text: `Preview snapshot failed: ${message}` },
        ]);
        expect(snapshot.structuredContent).toEqual({
          error: {
            _tag: "PreviewAutomationExecutionError",
            operation: "snapshot",
            failureCount: 1,
            message,
          },
        });
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { mode: "default", input: {}, images: false },
  { mode: "explicit image", input: { includeImage: true }, images: true },
  { mode: "text only", input: { includeImage: false }, images: false },
  {
    mode: "full page metadata",
    input: { fullPage: true, save: false, includeImage: false },
    images: false,
  },
])("returns fresh $mode snapshots on repeated MCP calls", ({ input, images }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const page = {
        url: "http://example.test/",
        loading: false,
        visibleText: "Save your changes",
        accessibilityTree: { role: "document", name: "Example" },
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      };
      const screenshot = { mimeType: "image/png", width: 1, height: 1 };
      let requests = 0;
      const events = yield* broker.connect({ clientId: "mcp-image-option-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        requests += 1;
        expect(event.request).toMatchObject({
          operation: "snapshot",
          tabId: alternateTabId,
          threadId,
        });
        expect(event.request.input).toEqual({
          sections: ["accessibilityTree", "consoleEntries", "networkEntries"],
          ...(images && requests !== 7 ? {} : { pixelsRequired: false }),
          ...("fullPage" in input && requests !== 7 ? { fullPage: true } : {}),
        });
        return broker.respond({
          clientId: "mcp-image-option-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            ...page,
            title: `Snapshot ${requests}`,
            screenshot:
              images || requests === 7 ? { ...screenshot, data: png } : { width: 1, height: 1 },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      for (const call of [1, 2, 3, 4, 5, 6]) {
        const snapshot = yield* server
          .callTool({
            name: "preview_snapshot",
            arguments: { ...input, tabId: alternateTabId },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        const metadata = { ...page, title: `Snapshot ${call}`, screenshot };
        const { accessibilityTree: _tree, ...boundedMetadata } = metadata;
        expect(snapshot.isError).toBe(false);
        expect(snapshot.structuredContent).toEqual({
          ...boundedMetadata,
          omitted: ["accessibilityTree (use preview_evaluate)"],
        });
        const [identity, text, ...rest] = snapshot.content;
        expect(identity?.type === "text" ? decodeJsonText(identity.text) : null).toEqual({
          url: page.url,
        });
        expect(text?.type === "text" ? decodeJsonText(text.text) : null).toEqual(boundedMetadata);
        expect(rest).toEqual([
          {
            type: "text",
            text: "Snapshot text was bounded. Omitted: accessibilityTree (use preview_evaluate).",
          },
          ...(images
            ? [
                {
                  type: "image",
                  mimeType: "image/png",
                  data: new Uint8Array(Buffer.from(png, "base64")),
                },
              ]
            : []),
        ]);
      }

      const nextDefault = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { tabId: alternateTabId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(nextDefault.content.map((content) => content.type)).toEqual(["text", "text", "text"]);
      expect(nextDefault.structuredContent).toMatchObject({ title: "Snapshot 7", screenshot });
      expect(nextDefault.structuredContent).not.toHaveProperty("accessibilityTree");
      expect(requests).toBe(7);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("saves the uncapped screenshot while the agent sees the capped one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const capped =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const full =
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAAAAABX3VL4AAAADklEQVR4nGNgYGBgYAAAAAYAAXKCmeoAAAAASUVORK5CYII=";
      const events = yield* broker.connect({ clientId: "mcp-save-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        expect(event.request.input).toEqual({
          sections: ["accessibilityTree", "consoleEntries", "networkEntries"],
          fullScreenshot: true,
        });
        return broker.respond({
          clientId: "mcp-save-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            ...snapshotResult,
            screenshot: { mimeType: "image/png", data: capped, width: 1, height: 1 },
            fullScreenshot: { data: full, width: 2, height: 2 },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      const snapshot = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { tabId: alternateTabId, save: true, includeImage: true },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const { screenshotPath } = snapshot.structuredContent as { readonly screenshotPath: string };
      const path = yield* Path.Path;
      expect(path.basename(path.dirname(screenshotPath))).toMatch(/^t-[a-f0-9]{64}$/);
      const saved = yield* (yield* FileSystem.FileSystem).readFile(screenshotPath);

      expect(Buffer.from(saved).toString("base64")).toBe(full);
      expect(snapshot.structuredContent).not.toHaveProperty("fullScreenshot");
      expect(snapshot.content.at(-1)).toEqual({
        type: "image",
        mimeType: "image/png",
        data: new Uint8Array(Buffer.from(capped, "base64")),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("names the screenshot destination when saving it fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      yield* (yield* FileSystem.FileSystem).writeFileString(config.browserArtifactsDir, "occupied");
      const inputs = yield* serveSnapshots("mcp-save-failure-client", snapshotResult);

      const snapshot = yield* callSnapshot({ tabId: alternateTabId, save: true });
      const text = snapshot.content[0]?.type === "text" ? snapshot.content[0].text : "";

      expect(inputs).toEqual([
        {
          sections: ["accessibilityTree", "consoleEntries", "networkEntries"],
          fullScreenshot: true,
        },
      ]);
      expect(snapshot.isError).toBe(true);
      expect(text).toMatch(/^Preview snapshot failed: Could not save preview screenshot to /);
      expect(text).toContain(config.browserArtifactsDir);
      expect(snapshot.structuredContent).toMatchObject({
        error: { _tag: "PreviewScreenshotSaveError", message: text.slice(25) },
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

const layerHtmlPreviewTest = McpHttpServer.layerHtmlToolkitRegistration.pipe(
  Layer.provideMerge(layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(
    Layer.mock(HtmlRender.HtmlRender)({
      preview: () =>
        Effect.succeed({
          png: snapshotResult.screenshot.data,
          width: 10,
          contentHeight: 5,
          capturedHeight: 5,
          consoleMessages: [],
        }),
    }),
  ),
  Layer.provideMerge(configTest("t3-mcp-http-server-html-test-")),
  Layer.provideMerge(layerNodePlatform),
);

it.effect("reports a crashed preview_snapshot as a tool error without its details", () =>
  Effect.gen(function* () {
    const crashed = yield* callSnapshot({});
    expect(crashed.isError).toBe(true);
    expect(JSON.stringify(crashed)).not.toContain("private broker detail");
  }).pipe(
    Effect.provide(
      McpHttpServer.layerPreviewToolkit.pipe(
        Layer.provideMerge(layerInProcessMcpServer),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provideMerge(Layer.mock(PreviewManager.PreviewManager)({})),
        Layer.provideMerge(
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
            invoke: () => Effect.die(new Error("private broker detail")),
          }),
        ),
        Layer.provideMerge(configTest("t3-mcp-http-server-snapshot-crash-test-")),
        Layer.provideMerge(layerNodePlatform),
      ),
    ),
  ),
);

it.effect("reports a crashed html_preview as a tool error without its details", () =>
  Effect.gen(function* () {
    const crashed = yield* callTool("html_preview", { html: "<p>hi</p>" });
    expect(crashed.isError).toBe(true);
    expect(JSON.stringify(crashed)).not.toContain("private renderer detail");
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkitRegistration.pipe(
        Layer.provideMerge(layerInProcessMcpServer),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provideMerge(
          Layer.mock(HtmlRender.HtmlRender)({
            preview: () => Effect.die(new Error("private renderer detail")),
          }),
        ),
        Layer.provideMerge(configTest("t3-mcp-http-server-html-crash-test-")),
        Layer.provideMerge(layerNodePlatform),
      ),
    ),
  ),
);

it.effect("html_preview looks for read-only callers and saves only for writable ones", () =>
  Effect.gen(function* () {
    const readOnly = { ...invocation, workspaceAccess: "read_only" as const };
    const look = yield* callTool("html_preview", { html: "<p>hi</p>" }, readOnly);
    expect(look.isError).toBe(false);
    expect(look.structuredContent).not.toHaveProperty("screenshotPath");

    const refused = yield* callTool("html_preview", { html: "<p>hi</p>", save: true }, readOnly);
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("read-only workspace access");
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    expect(yield* fileSystem.exists(config.browserArtifactsDir)).toBe(false);

    const path = yield* Path.Path;
    const saved = [];
    for (const page of ["../x.html", "/tmp/Ünïcödé page.html", "/tmp/页面.html"]) {
      const result = yield* callTool("html_preview", { path: page, save: true });
      expect(result.isError).toBe(false);
      const { screenshotPath } = result.structuredContent as { readonly screenshotPath: string };
      expect(path.dirname(path.dirname(screenshotPath))).toBe(
        yield* fileSystem.realPath(config.browserArtifactsDir),
      );
      expect(path.basename(path.dirname(screenshotPath))).toMatch(/^t-[a-f0-9]{64}$/);
      expect(Buffer.from(yield* fileSystem.readFile(screenshotPath)).toString("base64")).toBe(
        snapshotResult.screenshot.data,
      );
      saved.push(path.basename(screenshotPath));
    }
    expect(saved).toEqual([
      expect.stringMatching(/^html-preview-x-[a-z0-9]+-[a-f0-9]{8}\.png$/),
      expect.stringMatching(/^html-preview-n-c-d-page-[a-z0-9]+-[a-f0-9]{8}\.png$/),
      expect.stringMatching(/^html-preview-page-[a-z0-9]+-[a-f0-9]{8}\.png$/),
    ]);
  }).pipe(Effect.provide(layerHtmlPreviewTest)),
);

it.effect("preview_snapshot saves only for a live caller that may write", () =>
  Effect.gen(function* () {
    yield* serveSnapshots("mcp-snapshot-access", snapshotResult);
    const readOnly = { ...invocation, workspaceAccess: "read_only" as const };
    const look = yield* callTool("preview_snapshot", {}, readOnly);
    expect(look.isError).toBe(false);

    const refused = yield* callTool("preview_snapshot", { save: true }, readOnly);
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("read-only workspace access");

    // The thread now runs on another provider instance, so this credential is stale.
    const stale = {
      ...invocation,
      thread: { ...invocation.thread, providerInstanceId: ProviderInstanceId.make("claude") },
    };
    const inactive = yield* callTool("preview_snapshot", { save: true }, stale);
    expect(inactive.isError).toBe(true);
    expect(JSON.stringify(inactive.content)).toContain("no longer owns an active thread run");

    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    expect(yield* fileSystem.exists(config.browserArtifactsDir)).toBe(false);

    const saved = yield* callTool("preview_snapshot", { save: true });
    expect(saved.isError).toBe(false);
    expect(saved.structuredContent).toHaveProperty("screenshotPath");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses preview tools to a client outside a thread before they run", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const outside = {
      ...invocation,
      thread: undefined,
      requestNamespace: "client:session-1",
      client: { sessionId: "session-1", label: "Claude Code", access: "full-access" as const },
    };
    const click = yield* server
      .callTool({ name: "preview_act", arguments: { action: "click", locator: "text=Send" } })
      .pipe(
        Effect.flip,
        Effect.provideService(McpInvocationContext.McpInvocationContext, outside),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(click.message).toContain("Tool 'preview_act' not found");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("advertises the compact input schema and no output schema for every tool", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const tools: Record<string, Tool.Any> = PreviewToolkit.tools;

    expect(server.tools.length).toBe(Object.keys(tools).length);
    for (const { tool } of server.tools) {
      expect(tool.inputSchema, tool.name).toEqual(advertisedJsonSchema(tools[tool.name]!));
      expect(tool, tool.name).not.toHaveProperty("outputSchema");
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("checks each preview_act action against that action's own input", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inputs = yield* serveSnapshots("mcp-act-client", {});

      const missingKey = yield* callTool("preview_act", { action: "press" });
      expect(missingKey.isError).toBe(true);
      expect(inputs).toEqual([]);

      const click = yield* callTool("preview_act", {
        action: "click",
        locator: "text=Send",
        key: "Enter",
      });
      expect(click.isError).toBe(false);
      expect(inputs[0]).toEqual({ locator: "text=Send" });

      yield* callTool("preview_act", { action: "type", selector: "#name", text: "Ada" });
      expect(inputs.at(-1)).toEqual({ selector: "#name", text: "Ada" });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("validates preview configuration before touching the browser", () =>
  Effect.gen(function* () {
    const inputs = yield* serveSnapshots(
      "mcp-configure-client",
      { tabId: "tab-preview", colorScheme: "dark" },
      ["setColorScheme", "status"],
    );
    const badPreset = yield* callTool("preview_configure", { mode: "preset", preset: "invented" });
    expect(badPreset.isError).toBe(true);
    expect(badPreset.content[0]).toMatchObject({ text: expect.stringContaining("iphone-se") });
    const ambiguous = yield* callTool("preview_configure", { mode: "fill", colorScheme: "dark" });
    expect(ambiguous.isError).toBe(true);
    expect(inputs).toEqual([]);

    const appearance = yield* callTool("preview_configure", {
      colorScheme: "dark",
    });
    expect(appearance.structuredContent, JSON.stringify(appearance.content)).toEqual({
      tabId: "tab-preview",
      colorScheme: "dark",
    });
    expect(inputs[0]).toEqual({ colorScheme: "dark" });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects a hand-registered tool's undeclared argument before asking the browser", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inputs = yield* serveSnapshots("mcp-excess-argument-client", snapshotResult);

      const snapshot = yield* callSnapshot({ includeImages: true });

      expect(inputs).toEqual([]);
      expect(snapshot.isError).toBe(true);
      expect(snapshot.content).toEqual([
        { type: "text", text: expect.stringContaining('Unknown argument "includeImages"') },
      ]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("decodes null optional arguments the way it decodes omitted ones", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const thread = { threadId: "thread-null-arguments" };
    yield* callTool("hobotnica_thread_read", thread);
    yield* callTool("hobotnica_thread_read", { ...thread, afterPosition: null, view: null });
    yield* callTool("delegate_task", { task: "Inspect", target: {} });
    yield* callTool("delegate_task", { task: "Inspect", title: null, target: { model: null } });
    yield* callTool("hobotnica_project_update", {
      projectId: "project-1",
      defaultModelSelection: null,
    });

    expect(calls).toHaveLength(5);
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[3]).toEqual(calls[2]);
    expect(calls[4]).toStrictEqual({ projectId: "project-1", defaultModelSelection: null });
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("decodes outputSchema in direct and wave delegations", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["approve", "block"] } },
    };
    const task = { task: "Review", outputSchema };
    const wave = { clientRequestId: "review", tasks: [task] };
    yield* callTool("delegate_task", task);
    yield* callTool("delegate_wave", wave);
    const failure = yield* Effect.flip(callTool("delegate_task", { ...task, outputSchema: [] }));
    expect(failure).toBeInstanceOf(McpSchema.InvalidParams);
    expect(calls).toEqual([task, wave]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("decodes a JSON-stringified delegate target as the same object", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const task = "Inspect";
    const target = {
      providerInstanceId: "codex",
      model: "gpt-6.2-sol",
      options: { reasoningEffort: "medium" },
    };
    yield* callTool("delegate_task", { task, target });
    yield* callTool("delegate_task", { task, target: JSON.stringify(target) });

    for (const invalidTarget of ["{model:", '{"model":42}']) {
      const error = yield* Effect.flip(callTool("delegate_task", { task, target: invalidTarget }));
      expect(error).toBeInstanceOf(McpSchema.InvalidParams);
    }
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      task,
      target: {
        ...target,
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
    });
    expect(calls[1]).toEqual(calls[0]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect.each([
  { name: "object", encode: (target: Schema.Json) => target },
  { name: "JSON text", encode: (target: Schema.Json) => JSON.stringify(target) },
])("rejects unknown delegate target keys: $name", ({ encode }) => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const target = encode({ providerInstanceId: "codex", modelName: "gpt-6.2-sol" });
    const direct = yield* Effect.flip(callTool("delegate_task", { task: "Inspect", target }));
    expect(direct).toBeInstanceOf(McpSchema.InvalidParams);
    expect(direct.message).toContain('Unknown argument "target.modelName"');
    const wave = yield* Effect.flip(
      callTool("delegate_wave", { tasks: [{ task: "Inspect" }, { task: "Inspect", target }] }),
    );
    expect(wave.message).toContain('Unknown argument "tasks[1].target.modelName"');
    for (const { message } of [direct, wave]) {
      expect(message).toContain(
        "Accepted target keys: providerInstanceId, driverKind, model, options.",
      );
    }
    expect(calls).toEqual([]);
    // Option ids belong to the provider, so they stay open here.
    yield* callTool("delegate_task", {
      task: "Inspect",
      target: encode({ options: { any: "x" } }),
    });
    expect(calls).toHaveLength(1);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("rejects arguments a tool does not declare instead of dropping them", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const launch = yield* Effect.flip(
      callTool(
        "hobotnica_thread_launch",
        { title: "Repro", scratch: true, prompt: "say hi" },
        outsideClientInvocation,
      ),
    );
    const wait = yield* Effect.flip(
      callTool("hobotnica_thread_wait", { threadId: "thread-excess-arguments", timeout: 5_000 }),
    );

    expect(calls).toEqual([]);
    expect(launch.message).toContain('Unknown argument "prompt"');
    expect(wait.message).toContain('Unknown argument "timeout"');
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("accepts advertised workspace fields and a worktree with no explicit base", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    for (const workspaceStrategy of [{ type: "root", baseRef: "main" }, { type: "worktree" }]) {
      yield* Effect.exit(
        callTool(
          "hobotnica_thread_launch",
          { title: "Launch", projectId: "project-1", message: "say hi", workspaceStrategy },
          outsideClientInvocation,
        ),
      );
    }
    expect(calls).toMatchObject([
      { workspaceStrategy: { type: "root" } },
      { workspaceStrategy: { type: "worktree" } },
    ]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect(
  "clamps hobotnica_thread_read page sizes above their maximum instead of rejecting the call",
  () => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      const thread = { threadId: "thread-clamped-arguments" };
      // Codex never shows the model these bounds, so an over-large page must still read.
      yield* callTool("hobotnica_thread_read", {
        ...thread,
        limit: 150,
        runLimit: 80,
        maxCharsPerItem: 60_000,
      });
      yield* callTool("hobotnica_thread_read", {
        ...thread,
        limit: 100,
        runLimit: 50,
        maxCharsPerItem: 20_000,
      });
      yield* callTool("hobotnica_thread_read", {
        ...thread,
        limit: 7,
        runLimit: 1,
        maxCharsPerItem: 1,
      });

      expect(calls).toEqual([
        { ...thread, limit: 100, runLimit: 50, maxCharsPerItem: 20_000 },
        { ...thread, limit: 100, runLimit: 50, maxCharsPerItem: 20_000 },
        { ...thread, limit: 7, runLimit: 1, maxCharsPerItem: 1 },
      ]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

it.effect.each(["limit", "runLimit", "maxCharsPerItem"])(
  "still rejects a hobotnica_thread_read %s below its minimum",
  (field) => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      // Zero is a different request than one item, so it fails rather than answering another question.
      const rejected = yield* callTool("hobotnica_thread_read", {
        threadId: "thread-below-minimum",
        [field]: 0,
      }).pipe(Effect.flip);

      expect(String(rejected)).toContain("greater than or equal to 1");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

const clampedListLimits = [
  { tool: "hobotnica_thread_list", input: { allProjects: true }, maximum: 100 },
  { tool: "hobotnica_project_list", input: {}, maximum: 100 },
  { tool: "hobotnica_queue", input: { action: "list" }, maximum: 100 },
];

it.effect.each(clampedListLimits)(
  "clamps a $tool limit above its maximum instead of rejecting the call",
  ({ tool, input, maximum }) => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      yield* callTool(tool, { ...input, limit: maximum * 2 });
      yield* callTool(tool, { ...input, limit: 7 });

      expect(calls).toEqual([
        { ...input, limit: maximum },
        { ...input, limit: 7 },
      ]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

it("keeps cross-tool routing out of the delegate_task description", () => {
  const description = OrchestratorToolkit.tools.delegate_task.description ?? "";
  expect(description).toContain("Start one child agent with only `task`");
  // Review rounds, follow-ups, and polling are routed in the system text.
  expect(description).not.toContain("hobotnica_thread_send");
  expect(description).not.toContain("Do not poll");
  expect(description).not.toContain("Prefer native");
});

it.effect(
  "registers the pull request toolkit and surfaces a missing capability as a tool error",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "link_pull_request",
          "unlink_pull_request",
          "list_thread_pull_requests",
        ]),
      );
      const linkTool = server.tools.find(({ tool }) => tool.name === "link_pull_request");
      expect(linkTool?.tool.annotations?.idempotentHint).toBe(true);
      expect(linkTool?.tool.annotations?.openWorldHint).toBe(false);
      expect(linkTool?.tool.inputSchema.properties?.urls).toMatchObject({ type: "array" });

      const denied = yield* server
        .callTool({ name: "list_thread_pull_requests", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(denied.isError).toBe(true);
      expect(denied.content).toEqual([
        { type: "text", text: "MCP credential does not grant the pull-requests capability." },
      ]);
    }).pipe(Effect.provide(layerPullRequestsTest)),
);

it("keeps diagnostics before capping log count or trimming snapshot bytes", () => {
  const error = { url: "https://example.test/api", status: 500 };
  const warning = { level: "warning", text: "Failed to hydrate" };
  const result = PreviewSnapshotBounds.boundSnapshotMetadata({
    url: "https://example.test",
    title: "Page",
    visibleText: "界".repeat(8_000),
    accessibilityTree: "control ".repeat(2_500),
    consoleEntries: [
      warning,
      ...Array.from({ length: 40 }, (_, i) => ({ level: "log", text: String(i) })),
    ],
    networkEntries: [
      error,
      ...Array.from({ length: 40 }, (_, i) => ({ url: String(i), status: 200 })),
    ],
    actionTimeline: [],
  });
  expect(result.value.consoleEntries).toContainEqual(warning);
  expect(result.value.networkEntries).toContainEqual(error);
  expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(
    PreviewSnapshotBounds.MAX_SNAPSHOT_TEXT_BYTES,
  );
});

it.effect("bounds large ARIA trees without dropping every server locator", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const accessibilityTree = Array.from(
        { length: 2_000 },
        (_, index) => `- button "删除 ${index}" [ref=hobotnica-snapshot-e${index}]`,
      ).join("\n");
      const visibleText = Array.from({ length: 700 }, (_, index) => `Row ${index} value`).join(
        "\n",
      );
      yield* serveSnapshots("mcp-large-server-refs", {
        ...snapshotResult,
        visibleText,
        accessibilityTree,
      });
      const result = yield* callSnapshot({ includeImage: false });
      expect(result.isError).toBe(false);
      const metadata = result.structuredContent as {
        accessibilityTree: string;
        visibleText: string;
      };
      expect(metadata.visibleText.slice(0, 1_000)).toBe(visibleText.slice(0, 1_000));
      expect(metadata.accessibilityTree).toContain("[ref=hobotnica-snapshot-e0]");
      expect(metadata.accessibilityTree.length).toBeLessThan(accessibilityTree.length);
      const body = result.content[1];
      expect(Buffer.byteLength(body?.type === "text" ? body.text : "", "utf8")).toBeLessThanOrEqual(
        PreviewSnapshotBounds.MAX_SNAPSHOT_TEXT_BYTES,
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the snapshot text under the agent's output ceiling", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const pageText = "/Users/theo/Code/project\nClaude, Codex · 79 threads\n".repeat(600);
      const oversized = {
        ...snapshotResult,
        visibleText: pageText,
        accessibilityTree: { nodes: Array.from({ length: 2_000 }, (_, i) => ({ nodeId: `${i}` })) },
        consoleEntries: Array.from({ length: 100 }, (_, i) => ({
          level: "log",
          text: `entry ${i}`,
          timestamp: "t",
        })),
      };
      yield* serveSnapshots("mcp-bounded-client", oversized);

      const snapshot = yield* callSnapshot({ includeImage: false });

      expect(snapshot.isError).toBe(false);
      const [identity, text, notice] = snapshot.content;
      expect(identity?.type === "text" ? decodeJsonText(identity.text) : null).toEqual({
        url: oversized.url,
      });
      expect(text?.type).toBe("text");
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        PreviewSnapshotBounds.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly accessibilityTree?: unknown;
        readonly visibleText: string;
        readonly consoleEntries: ReadonlyArray<{ readonly text: string }>;
      };
      expect(parsed.accessibilityTree).toBeUndefined();
      expect(parsed.visibleText.length).toBeLessThanOrEqual(8_001);
      expect(parsed.consoleEntries).toHaveLength(40);
      expect(parsed.consoleEntries[0]?.text).toBe("entry 60");
      expect(notice?.type === "text" ? notice.text : "").toContain("accessibilityTree");
      expect(notice?.type === "text" ? notice.text : "").toContain("60 older console entries");
      expect(snapshot.structuredContent).toEqual({
        ...parsed,
        omitted: expect.arrayContaining(["60 older console entries"]),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

// regression: #10501 keep preview snapshots usable by the agent
it.effect("bounds the snapshot text even when nothing but logs and the title are large", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const oversized = {
        ...snapshotResult,
        title: `t${"😀".repeat(35_000)}`,
        consoleEntries: [{ level: "log", text: `x${"😀".repeat(35_000)}`, timestamp: "t" }],
      };
      yield* serveSnapshots("mcp-bounded-logs-client", oversized);

      const snapshot = yield* callSnapshot({ includeImage: false });

      const [, text] = snapshot.content;
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        PreviewSnapshotBounds.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly title: string;
        readonly consoleEntries: ReadonlyArray<{ readonly text: string }>;
      };
      expect(parsed.title.isWellFormed()).toBe(true);
      expect(parsed.title.length).toBe(2_048);
      expect(parsed.consoleEntries[0]?.text.isWellFormed()).toBe(true);
      expect(parsed.consoleEntries[0]?.text.length).toBe(500);
      const notice = snapshot.content[2];
      const noticeText = notice?.type === "text" ? notice.text : "";
      expect(noticeText).toContain("url or title after 2048 characters");
      expect(noticeText).toContain("console entries text after 500 characters");
    }),
  ).pipe(Effect.provide(layerTest)),
);

// regression: #13558 preview snapshots overflowed the agent's tool output
it.effect("bounds page text made of wide characters before dropping locators", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const accessibilityTree = Array.from(
        { length: 20 },
        (_, i) => `- button "Button ${i}" [ref=hobotnica-1-e${i}]`,
      ).join("\n");
      yield* serveSnapshots("mcp-wide-text-client", {
        ...snapshotResult,
        visibleText: "界".repeat(9_000),
        accessibilityTree,
      });

      const snapshot = yield* callSnapshot({ includeImage: false });

      const [, text, notice] = snapshot.content;
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        PreviewSnapshotBounds.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly visibleText: string;
        readonly accessibilityTree: string;
      };
      expect(parsed.visibleText).toMatch(/^界+…$/);
      expect(parsed.accessibilityTree).toBe(accessibilityTree);
      expect(notice?.type === "text" ? notice.text : "").toContain(
        "visibleText after 4000 characters",
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("terminates HTTP MCP sessions with DELETE", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "providerTokenWithoutDots";
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "provider-session",
        thread: {
          threadId: ThreadId.make("thread-provider"),
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const layerServer = McpHttpServer.layerMcpTransport(Layer.empty).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) =>
              Effect.succeed(
                presented === token
                  ? (scope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(layerServer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      );

      const initializeResponse = yield* httpClient.post("/mcp", {
        headers: { accept: "application/json, text/event-stream" },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const sessionId = initializeResponse.headers["mcp-session-id"];
      expect(initializeResponse.status).toBe(200);
      expect(sessionId).not.toBeNull();

      const missingSessionResponse = yield* httpClient.del("/mcp");
      expect(missingSessionResponse.status).toBe(400);

      const unknownSessionResponse = yield* httpClient.del("/mcp", {
        headers: { "mcp-session-id": "unknown-session" },
      });
      expect(unknownSessionResponse.status).toBe(404);

      const terminateResponse = yield* httpClient.del("/mcp", {
        headers: { "mcp-session-id": sessionId! },
      });
      expect(terminateResponse.status).toBe(204);

      const reusedSessionResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId!,
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}`,
          "application/json",
        ),
      });
      expect(reusedSessionResponse.status).toBe(404);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// glm-acp-agent aborts an MCP HTTP body after 30 seconds without a chunk once headers arrive.
it.effect(
  "answers a 45 second tool call over HTTP in one JSON body, sending no headers early",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const token = "providerTokenWithoutDots";
        const scope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "provider-session",
          thread: {
            threadId: ThreadId.make("thread-provider"),
            providerSessionId: "provider-session",
            providerInstanceId: ProviderInstanceId.make("glm-acp"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const SlowToolkit = Toolkit.make(
          Tool.make("slow", {
            description: "Answers after 45 seconds.",
            success: Schema.Struct({ ok: Schema.Boolean }),
          }),
        );
        const started = yield* Deferred.make<void>();
        const layerServer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            SlowToolkit,
            McpToolAccess.toLayer(SlowToolkit, {
              slow: McpToolAccess.reads(() =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.sleep("45 seconds")),
                  Effect.as({ ok: true }),
                ),
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (presented) =>
                Effect.succeed(
                  presented === token
                    ? (scope as McpInvocationContext.McpThreadInvocationScope)
                    : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(layerServer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.build);
        const httpClient = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
        );
        // The headers and 2025-06-18 session flow glm-acp-agent's HTTP MCP client sends.
        const post = (method: string, body: object, sessionId?: string, name?: string) =>
          httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              "mcp-protocol-version": "2025-06-18",
              "mcp-method": method,
              ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
              ...(name === undefined ? {} : { "mcp-name": name }),
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", method, ...body }),
              "application/json",
            ),
          });
        const initialized = yield* post("initialize", {
          id: 1,
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "glm-acp-agent", version: "1.0.0" },
          },
        });
        const sessionId = initialized.headers["mcp-session-id"];
        expect(initialized.status).toBe(200);
        expect(sessionId).toBeDefined();
        expect((yield* post("notifications/initialized", {}, sessionId)).status).toBe(202);

        const call = yield* post(
          "tools/call",
          { id: 2, params: { name: "slow", arguments: {} } },
          sessionId,
          "slow",
        ).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("30 seconds");
        // No response yet means no headers yet, so the client's body idle timer has not started.
        expect(call.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("15 seconds");
        const response = yield* Fiber.join(call);
        expect(response.status).toBe(200);
        // A buffered body: Effect streams SSE (sending headers at once) only for multi-message replies.
        expect(response.headers["content-type"]).toContain("application/json");
        expect(yield* response.json).toMatchObject({
          id: 2,
          result: { structuredContent: { ok: true } },
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "interrupts a tool whose HTTP client disconnected while a sibling call on the server completes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const token = "providerTokenWithoutDots";
        const scope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "provider-session",
          thread: {
            threadId: ThreadId.make("thread-provider"),
            providerSessionId: "provider-session",
            providerInstanceId: ProviderInstanceId.make("deepseek"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const LongToolkit = Toolkit.make(
          Tool.make("long", {
            description: "Blocks until interrupted.",
            success: Schema.Struct({ ok: Schema.Boolean }),
          }),
          Tool.make("held", {
            description: "Answers once released.",
            success: Schema.Struct({ ok: Schema.Boolean }),
          }),
        );
        const started = yield* Deferred.make<void>();
        const heldStarted = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const layerServer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            LongToolkit,
            McpToolAccess.toLayer(LongToolkit, {
              long: McpToolAccess.reads(() =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                ),
              ),
              held: McpToolAccess.reads(() =>
                Deferred.succeed(heldStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({ ok: true }),
                ),
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (presented) =>
                Effect.succeed(
                  presented === token
                    ? (scope as McpInvocationContext.McpThreadInvocationScope)
                    : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(layerServer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.build);
        const httpClient = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
        );
        const call = (name: "long" | "held") =>
          httpClient
            .post("/mcp", {
              headers: {
                accept: "application/json, text/event-stream",
                "mcp-method": "tools/call",
                "mcp-name": name,
                "mcp-protocol-version": "2026-07-28",
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: {
                    name,
                    arguments: {},
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": {},
                      "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
                    },
                  },
                }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((response) => response.json),
              Effect.map((body) => (body as { readonly result: Record<string, unknown> }).result),
            );

        const held = yield* call("held").pipe(Effect.forkChild);
        const long = yield* call("long").pipe(Effect.forkChild);
        yield* Deferred.await(heldStarted);
        yield* Deferred.await(started);
        // Interrupting the client aborts its socket; the server must stop that tool only.
        yield* Fiber.interrupt(long);
        yield* Deferred.await(interrupted);
        expect(held.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(held)).toMatchObject({ structuredContent: { ok: true } });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([{ client: "thread" }, { client: "outside" }] as const)(
  "only asks a sessionless $client client for approval when it can confirm consent",
  ({ client }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const token = "providerTokenWithoutDots";
        const scope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "provider-session",
          thread: {
            threadId: ThreadId.make("thread-provider"),
            providerSessionId: "provider-session",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const AskToolkit = Toolkit.make(
          Tool.make("ask", {
            description: "Asks for approval.",
            success: Schema.Struct({ answer: Schema.String }),
          }),
        );
        let runs = 0;
        const layerServer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            AskToolkit,
            McpToolAccess.toLayer(AskToolkit, {
              ask: McpToolAccess.reads(() =>
                Effect.sync(() => runs++).pipe(
                  Effect.andThen(
                    McpClientInput.askApproval({
                      key: "go",
                      state: "state-1",
                      message: "Run it?",
                    }),
                  ),
                  Effect.map((answer) => ({ answer })),
                ),
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(LocalAuth.LocalAuth)({
              verifyOwnerToken: (presented) => Effect.succeed(presented === "ownerToken"),
            }),
          ),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (presented) =>
                Effect.succeed(
                  presented === token
                    ? (scope as McpInvocationContext.McpThreadInvocationScope)
                    : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(layerServer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.build);
        const httpClient = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest(
            HttpClientRequest.bearerToken(client === "thread" ? token : "ownerToken"),
          ),
        );
        const call = (clientCapabilities: object, continuation: object = {}) =>
          httpClient
            .post("/mcp", {
              headers: {
                accept: "application/json, text/event-stream",
                "mcp-method": "tools/call",
                "mcp-name": "ask",
                "mcp-protocol-version": "2026-07-28",
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: {
                    name: "ask",
                    arguments: {},
                    ...continuation,
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
                      "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
                    },
                  },
                }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((response) => response.json),
              Effect.map((body) => (body as { readonly result: Record<string, unknown> }).result),
            );
        const canAsk = { elicitation: { form: {} } };

        const asked = yield* call(canAsk);
        if (client === "thread") {
          expect(asked).toMatchObject({ structuredContent: { answer: "unavailable" } });
          return;
        }
        expect(asked).toMatchObject({
          resultType: "input_required",
          requestState: "state-1",
          inputRequests: {
            go: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message: "Run it?",
                requestedSchema: { type: "object", properties: {} },
              },
            },
          },
        });
        const answer = (action: string, requestState: string) =>
          call(canAsk, { inputResponses: { go: { action } }, requestState });
        expect(yield* answer("accept", "state-1")).toMatchObject({
          structuredContent: { answer: "accepted" },
        });
        expect(yield* answer("decline", "state-1")).toMatchObject({
          structuredContent: { answer: "declined" },
        });
        // An answer given for another state is not an answer to this question.
        expect(yield* answer("accept", "state-0")).toMatchObject({ resultType: "input_required" });
        expect(yield* call({})).toMatchObject({ structuredContent: { answer: "unavailable" } });
        // A client that takes only URL requests cannot show this one.
        expect(yield* call({ elicitation: { url: {} } })).toMatchObject({
          structuredContent: { answer: "unavailable" },
        });
        expect(runs).toBe(6);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("answers 2026-07-28 discovery and keeps 2025-06-18 as the initialize fallback", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "providerTokenWithoutDots";
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "provider-session",
        thread: {
          threadId: ThreadId.make("thread-provider"),
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Reports success.",
          success: Schema.Struct({ ok: Schema.Boolean }),
        }),
      );
      const layerServer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) =>
              Effect.succeed(
                presented === token
                  ? (scope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(layerServer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      );

      const discoverResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-method": "server/discover",
          "mcp-protocol-version": "2026-07-28",
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"mcp-test","version":"1.0.0"}}}}`,
          "application/json",
        ),
      });
      expect(discoverResponse.status).toBe(200);
      const discovered = (yield* discoverResponse.json) as {
        result: { supportedVersions: ReadonlyArray<string> };
      };
      expect(discovered.result.supportedVersions).toEqual(
        expect.arrayContaining(["2026-07-28", "2025-06-18"]),
      );

      const toolsResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-method": "tools/list",
          "mcp-protocol-version": "2026-07-28",
        },
        body: HttpBody.text(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/list",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
              },
            },
          }),
          "application/json",
        ),
      });
      expect(toolsResponse.status).toBe(200);
      const tools = (yield* toolsResponse.json) as {
        error?: unknown;
        result: { tools: ReadonlyArray<{ name: string }> };
      };
      expect(tools.error).toBeUndefined();
      expect(tools.result.tools).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "probe" })]),
      );

      // The Go MCP SDK sends this without request metadata, though 2026-07-28 does not define it.
      const rootsChanged = (
        client: HttpClient.HttpClient,
        message: object = {},
        headers: Record<string, string> = {},
      ) =>
        client.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            "mcp-method": "notifications/roots/list_changed",
            "mcp-protocol-version": "2026-07-28",
            ...headers,
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/roots/list_changed",
              params: {},
              ...message,
            }),
            "application/json",
          ),
        });
      const acknowledged = yield* rootsChanged(httpClient);
      expect(acknowledged.status).toBe(202);
      expect(yield* acknowledged.text).toBe("");
      expect((yield* rootsChanged(yield* HttpClient.HttpClient)).status).toBe(401);
      expect((yield* rootsChanged(httpClient, { id: 7 })).status).toBe(400);
      expect((yield* rootsChanged(httpClient, {}, { origin: "https://example.com" })).status).toBe(
        403,
      );

      const initializeResponse = yield* httpClient.post("/mcp", {
        headers: { accept: "application/json, text/event-stream" },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2099-01-01","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      expect(initializeResponse.status).toBe(200);
      const initialized = (yield* initializeResponse.json) as {
        result: { protocolVersion: string };
      };
      expect(initialized.result.protocolVersion).toBe("2025-06-18");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "admits only McpSessionRegistry credentials and rejects cookies and browser Origins",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const providerToken = "providerTokenWithoutDots";
        const providerScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "provider-session",
          thread: {
            threadId: ThreadId.make("thread-provider"),
            providerSessionId: "provider-session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const seen: Array<McpInvocationContext.McpInvocationScope> = [];
        const ProbeToolkit = Toolkit.make(
          Tool.make("probe", {
            description: "Reports the caller.",
            success: Schema.Struct({ ok: Schema.Boolean }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
            dependencies: [McpInvocationContext.McpInvocationContext],
          }),
        );
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            ProbeToolkit,
            McpToolAccess.toLayer(ProbeToolkit, {
              probe: McpToolAccess.reads(() =>
                McpInvocationContext.McpInvocationContext.pipe(
                  Effect.tap((scope) => Effect.sync(() => seen.push(scope))),
                  Effect.as({ ok: true }),
                ),
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) =>
                Effect.succeed(token === providerToken ? providerScope : undefined),
            }),
          ),
          Layer.provide(ServerHttp.layerBrowserApiCors),
          Layer.provide(configTest("t3-mcp-origin-test-").pipe(Layer.provide(NodeServices.layer))),
        );
        const traced = recordSpans();
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
          Effect.withTracer(traced.tracer),
        );
        const httpClient = yield* HttpClient.HttpClient;
        const call = (token: string | undefined) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            if (initialize.status !== 200) return initialize;
            return yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"probe","arguments":{}}}`,
                "application/json",
              ),
            });
          });

        expect((yield* call(providerToken)).status).toBe(200);
        // The tool gets its own span, without its arguments, which starts once authentication has ended.
        const toolSpan = traced.spans.find((span) => span.name === "mcp.tool.probe");
        expect(Object.fromEntries(toolSpan?.attributes ?? [])).toEqual({
          "rpc.system": "mcp",
          "rpc.method": "tools/call",
          "mcp.tool.name": "probe",
        });
        const authSpan = traced.spans.find(
          (span) =>
            span.name === "McpHttpServer.authenticateRequest" && span.traceId === toolSpan?.traceId,
        );
        expect(authSpan).toBeDefined();
        expect(traced.order.slice(0, traced.order.indexOf(`start ${toolSpan?.spanId}`))).toContain(
          `end ${authSpan?.spanId}`,
        );
        expect(seen.map((scope) => scope.requestNamespace)).toEqual(["provider-session"]);

        const missing = yield* call(undefined);
        expect(missing.status).toBe(401);
        expect(missing.headers["www-authenticate"]).toBe("Bearer");

        const spansBeforeRejection = traced.spans.length;
        const deadProvider = yield* call("deadProviderToken");
        expect(deadProvider.status).toBe(401);
        expect(deadProvider.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
        // A rejected credential is recorded on the auth span, and nothing is handled.
        const rejectedSpans = traced.spans.slice(spansBeforeRejection);
        expect(
          rejectedSpans
            .filter((span) => span.name === "McpHttpServer.authenticateRequest")
            .map((span) => span.events.map(([name]) => name)),
        ).toEqual([[expect.stringContaining("unknown_or_expired_token")]]);
        expect(
          rejectedSpans.filter(
            (span) => span.name.startsWith("mcp.tool.") || span.name.startsWith("McpServer."),
          ),
        ).toEqual([]);

        // Session cookies are refused with 403 before evaluating credentials.
        const cookieRequest = yield* httpClient.post("/mcp", {
          headers: {
            cookie: "hobotnica_session=forged-cookie",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${providerToken}`,
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
            "application/json",
          ),
        });
        expect(cookieRequest.status).toBe(403);

        // A present, disallowed Origin is refused with 403 before credentials or CORS answer.
        const foreignOrigin = (method: "POST" | "OPTIONS", token: string | undefined) =>
          httpClient.execute(
            HttpClientRequest.make(method)("/mcp", {
              headers: {
                origin: "https://untrusted.invalid",
                accept: "application/json, text/event-stream",
                "access-control-request-method": "POST",
                ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
              },
              ...(method === "POST"
                ? {
                    body: HttpBody.text(
                      `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                      "application/json",
                    ),
                  }
                : {}),
            }),
          );
        expect((yield* foreignOrigin("POST", providerToken)).status).toBe(403);
        expect((yield* foreignOrigin("POST", undefined)).status).toBe(403);
        expect((yield* foreignOrigin("OPTIONS", undefined)).status).toBe(403);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "authenticates the local CLI durable owner bearer on /mcp while still rejecting cookies, invalid bearers, and Origins",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen: Array<McpInvocationContext.McpInvocationScope> = [];
        const ProbeToolkit = Toolkit.make(
          Tool.make("probe_cli", {
            description: "Reports the authenticated CLI caller.",
            success: Schema.Struct({ ok: Schema.Boolean }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
            dependencies: [McpInvocationContext.McpInvocationContext],
          }),
        );
        const layerConfig = ServerConfig.layerTest(process.cwd(), {
          prefix: "hobotnica-mcp-cli-owner-",
        }).pipe(Layer.provideMerge(layerNodePlatform));
        const layerEnv = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(environmentId),
        });
        const layerAuth = LocalAuth.layer.pipe(
          Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provideMerge(layerConfig))),
          Layer.provideMerge(layerEnv),
        );
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            ProbeToolkit,
            McpToolAccess.toLayer(ProbeToolkit, {
              probe_cli: McpToolAccess.reads(() =>
                McpInvocationContext.McpInvocationContext.pipe(
                  Effect.tap((scope) => Effect.sync(() => seen.push(scope))),
                  Effect.as({ ok: true }),
                ),
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: () => Effect.undefined,
            }),
          ),
          Layer.provide(layerAuth),
        );
        const context = yield* Layer.build(
          HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
            Layer.provideMerge(layerAuth),
          ),
        );
        const ownerToken = yield* LocalAuth.readOwnerToken().pipe(
          Effect.provide(Layer.succeedContext(context)),
        );
        const httpClient = yield* HttpClient.HttpClient;

        const initRes = yield* httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${ownerToken}`,
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"hobotnica-thread-cli","version":"1.0.0"}}}`,
            "application/json",
          ),
        });
        expect(initRes.status).toBe(200);
        const callRes = yield* httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${ownerToken}`,
            "mcp-session-id": initRes.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"probe_cli","arguments":{}}}`,
            "application/json",
          ),
        });
        expect(callRes.status).toBe(200);
        expect(seen).toHaveLength(1);
        expect(seen[0]?.thread).toBeUndefined();
        expect(seen[0]?.verifiedOwner).toBe(true);
        expect(seen[0]?.client).toEqual({
          sessionId: "local-owner-cli",
          label: "Hobotnica CLI",
          access: "full-access",
        });
        expect(seen[0]?.environmentId).toBe(environmentId);

        // Invalid bearer gets 401.
        expect(
          (yield* httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: "Bearer invalid-owner-token",
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          })).status,
        ).toBe(401);

        // Port-scoped browser session cookie gets 403 even with a valid owner bearer.
        expect(
          (yield* httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${ownerToken}`,
              cookie: "hobotnica_session_3873=session-cookie-value",
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          })).status,
        ).toBe(403);

        // Browser Origin header gets 403 even with a valid owner bearer.
        expect(
          (yield* httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${ownerToken}`,
              origin: "http://127.0.0.1:3873",
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          })).status,
        ).toBe(403);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("accepts case-insensitive MCP bearer schemes and diagnoses rejected credentials", () => {
  const messages: Array<unknown> = [];
  const logger = Logger.make(({ message }) => messages.push(message));
  const layerRegistry = McpSessionRegistry.layer.pipe(
    Layer.provideMerge(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(configTest("t3-mcp-auth-header-test-")),
    Layer.provideMerge(layerNodePlatform),
  );
  return Effect.scoped(
    Effect.gen(function* () {
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const providerToken = issued.config.authorizationHeader.slice("Bearer ".length);
      yield* HttpRouter.serve(
        McpHttpServer.layerMcpTransport(Layer.empty).pipe(
          Layer.provide(ServerSettings.layerTest()),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;
      const initialize = (authorization?: string) =>
        httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            ...(authorization === undefined ? {} : { authorization }),
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-header-test","version":"1.0.0"}}}`,
            "application/json",
          ),
        });

      for (const scheme of ["Bearer", "bearer", "bEaReR"]) {
        const response = yield* initialize(`${scheme} ${providerToken}`);
        expect.soft(response.status, `provider ${scheme}`).toBe(200);
      }
      messages.length = 0;
      for (const [authorization, reason] of [
        [undefined, "missing_authorization_header"],
        [`Basic ${providerToken}`, "unsupported_scheme"],
        ["Bearer", "missing_bearer_token"],
        ["bEaReR ", "missing_bearer_token"],
        [`bearer ${providerToken.toUpperCase()}`, "unknown_or_expired_token"],
      ] as const) {
        const response = yield* initialize(authorization);
        expect(response.status).toBe(401);
        expect
          .soft(messages.at(-1))
          .toEqual(["rejected MCP request with an unusable credential", { reason }]);
        const body = yield* response.text;
        expect(body).not.toContain(providerToken);
        expect(JSON.stringify(response.headers)).not.toContain(providerToken);
      }
      yield* registry.revokeThread(threadId);
      expect((yield* initialize(`bearer ${providerToken}`)).status).toBe(401);
      expect(JSON.stringify(messages)).not.toContain(providerToken);
      expect(JSON.stringify(messages)).not.toContain(providerToken.toUpperCase());
    }),
  ).pipe(
    Effect.provide(
      layerRegistry.pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
      ),
    ),
  );
});

it.effect.each([
  { peer: "127.0.0.1", path: "/mcp", status: 401 },
  { peer: "192.168.1.50", path: "/mcp", status: 403 },
  { peer: "192.168.1.50", path: "/MCP", status: 403 },
  { peer: "192.168.1.50", path: "//mcp", status: 403 },
  { peer: "192.168.1.50", path: "/%6dcp", status: 403 },
  { peer: "192.168.1.50", path: "/mcp;x", status: 403 },
])("answers $path from $peer with $status on its own, even with the LAN opt-in", (request) =>
  Effect.gen(function* () {
    // The global guard is not mounted: only the matched route can refuse the peer.
    yield* HttpRouter.serve(
      McpHttpServer.layerMcpTransport(Layer.empty).pipe(Layer.provide(ServerSettings.layerTest())),
      {
        disableListenLog: true,
        disableLogger: true,
        middleware: (app) =>
          Effect.updateService(app, HttpServerRequest.HttpServerRequest, (incoming) =>
            incoming.modify({ peerAddress: Option.some(request.peer) }),
          ),
      },
    ).pipe(Layer.build);
    const http = yield* HttpClient.HttpClient;
    const response = yield* http.post(request.path, { body: HttpBody.text("{}") });
    expect(response.status).toBe(request.status);
    if (request.status === 403) {
      expect(yield* response.json).toMatchObject({ error: "non_loopback_peer" });
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      McpSessionRegistry.layer.pipe(
        Layer.provideMerge(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
        Layer.provideMerge(configTest("t3-mcp-peer-test-")),
        Layer.provideMerge(layerNodePlatform),
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { HOBOTNICA_ALLOW_NON_LOOPBACK: "1" } }),
          ),
        ),
      ),
    ),
  ),
);

it.effect("gives external callers an upload URL on the origin their request reached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "owner-upload-token";
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerAttachmentToolkit.pipe(
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(LocalAuth.LocalAuth)({
            verifyOwnerToken: (presented) => Effect.succeed(presented === token),
          }),
        ),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () => Effect.undefined,
          }),
        ),
        Layer.provide(
          AssetSigner.layer.pipe(
            Layer.provideMerge(ServerSecretStore.layer),
            Layer.provideMerge(configTest("t3-mcp-upload-")),
            Layer.provideMerge(DocumentText.layer),
            Layer.provideMerge(layerNodePlatform),
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const prepareUpload = (proxyHeaders: Record<string, string>) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...proxyHeaders,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                  name: "hobotnica_attachment_prepare_upload",
                  arguments: {
                    upload: {
                      type: "image",
                      name: "shot.png",
                      mimeType: "image/png",
                      sizeBytes: 6,
                    },
                  },
                },
              }),
              "application/json",
            ),
          });
          const body = (yield* response.json) as {
            result: { structuredContent: { uploadUrl: string } };
          };
          return body.result.structuredContent;
        });

      const direct = yield* prepareUpload({});
      const { address } = yield* HttpServer.HttpServer;
      if (!NetAddress.isInetAddress(address)) throw new Error("Expected a TCP test server");
      expect(new URL(direct.uploadUrl).origin).toBe(`http://127.0.0.1:${address.port}`);

      const proxied = yield* prepareUpload({ "x-forwarded-proto": "https" });
      expect(new URL(proxied.uploadUrl).protocol).toBe("https:");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses an environmentId argument instead of running the call here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "whereToken";
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make("thread-where"),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const WhereToolkit = Toolkit.make(
        Tool.make("where", {
          description: "Says where it ran.",
          parameters: Schema.Struct({ note: Schema.optionalKey(Schema.String) }),
          success: Schema.Struct({ ranIn: Schema.String }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }),
      );
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          WhereToolkit,
          McpToolAccess.toLayer(WhereToolkit, {
            where: McpToolAccess.reads(() => Effect.succeed({ ranIn: "here" })),
          }),
        ),
      ).pipe(
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) => Effect.succeed(presented === token ? scope : undefined),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      };
      const initialize = yield* httpClient.post("/mcp", {
        headers,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const rpc = (method: string, params: object) =>
        httpClient
          .post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          })
          .pipe(Effect.flatMap((response) => response.json));
      const call = (args: object) =>
        rpc("tools/call", { name: "where", arguments: args }).pipe(
          Effect.map(
            (body) =>
              body as {
                error?: { message: string };
                result?: { structuredContent?: unknown };
              },
          ),
        );
      // No tool takes an environment, so naming any one, even this one, is refused, never run here.
      for (const where of [EnvironmentId.make("environment-elsewhere"), environmentId]) {
        const refused = yield* call({ environmentId: where });
        expect(refused.result).toBeUndefined();
        expect(refused.error?.message).toContain('Unknown argument "environmentId"');
      }
      expect((yield* call({})).result?.structuredContent).toEqual({ ranIn: "here" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses foreign target.environmentId and target.projectId on delegate tools", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: "delegate_task" | "delegate_wave", args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.flip,
        );

    const directEnv = yield* call("delegate_task", {
      task: "Review",
      target: { environmentId: "environment:foreign" },
    });
    expect(directEnv.message).toContain('Unknown argument "target.environmentId"');

    const directProject = yield* call("delegate_task", {
      task: "Review",
      target: { projectId: "project:other" },
    });
    expect(directProject.message).toContain('Unknown argument "target.projectId"');

    const waveEnv = yield* call("delegate_wave", {
      clientRequestId: "wave-foreign",
      tasks: [{ task: "Review" }, { task: "Review", target: { environmentId: "other" } }],
    });
    expect(waveEnv.message).toContain('Unknown argument "tasks[1].target.environmentId"');
    expect(calls).toEqual([]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect(
  "lists watch tools only to threads that are not delegated children, and forge tools only where the project has a forge",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scopeFor = (
          token: string,
          subagent: boolean,
        ): McpInvocationContext.McpThreadInvocationScope => ({
          environmentId,
          requestNamespace: token,
          thread: {
            threadId: ThreadId.make(`thread-${token}`),
            providerSessionId: token,
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagent,
          },
          client: undefined,
          capabilities: new Set(["pull-requests"]),
          issuedAt: 1,
        });
        const scopes = new Map([
          ["parentToken", scopeFor("parentToken", false)],
          ["childToken", scopeFor("childToken", true)],
          ["noForgeToken", scopeFor("noForgeToken", false)],
        ]);
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.layerPullRequestsToolkit,
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(scopes.get(token)),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              McpToolAccessTestkit.liveThreadsLayer,
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(PullRequestService.PullRequestService)({
                servesProject: (projectId) => Effect.succeed(projectId !== "project-noForgeToken"),
              }),
              Layer.mock(GitManager.GitManager)({}),
              Layer.mock(Orchestrator.OrchestratorV2)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: (threadId) =>
                  Effect.succeed({
                    projectId: ProjectId.make(threadId.replace("thread-", "project-")),
                  } as never),
              }),
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const listedTools = (token: string) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const listed = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
                "application/json",
              ),
            });
            const body = (yield* listed.json) as {
              readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
            };
            return body.result.tools.map((tool) => tool.name);
          });

        const parentTools = yield* listedTools("parentToken");
        const childTools = yield* listedTools("childToken");
        expect(parentTools).toEqual(
          expect.arrayContaining(["link_pull_request", "watch_pull_request"]),
        );
        expect(childTools).toContain("link_pull_request");
        expect(childTools).not.toContain("watch_pull_request");
        expect(parentTools).toEqual(
          expect.arrayContaining([
            "pull_request_read",
            "pull_request_review",
            "pull_request_merge",
            "ci_logs",
            "ci_rerun",
          ]),
        );
        const noForgeTools = yield* listedTools("noForgeToken");
        expect(noForgeTools).toEqual(
          expect.arrayContaining(["link_pull_request", "watch_pull_request"]),
        );
        expect(
          noForgeTools.filter((name) => name.startsWith("pull_request_") || name.startsWith("ci_")),
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("shares one second of discovery, caches late answers and retries hung lookups", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const forgeAnswer = yield* Deferred.make<boolean>();
      const issueAnswer = yield* Deferred.make<void>();
      let hungLookupInterrupted = false;
      let forgeLookups = 0;
      let issueLookups = 0;
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        ...invocation,
        capabilities: new Set(["pull-requests", "issues"]),
      };
      const http = yield* HttpRouter.toHttpEffect(
        McpHttpServer.layerMcpTransport(
          Layer.merge(
            McpHttpServer.layerPullRequestsToolkit,
            McpHttpServer.toolkitRegistration(IssuesToolkit, IssuesHandlers.layer),
          ),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest(),
              McpToolAccessTestkit.liveThreadsLayer,
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolve: () => Effect.succeed(scope),
              }),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(GitManager.GitManager)({}),
              Layer.mock(Orchestrator.OrchestratorV2)({}),
              Layer.mock(ThreadIssueService.ThreadIssueService)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: (id) =>
                  Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null })),
              }),
              Layer.mock(PullRequestService.PullRequestService)({
                servesProject: () => {
                  forgeLookups++;
                  if (forgeLookups === 1) return Deferred.await(forgeAnswer);
                  if (forgeLookups === 2)
                    return Effect.never.pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() => {
                          hungLookupInterrupted = true;
                        }),
                      ),
                    );
                  return Effect.succeed(false);
                },
              }),
              Layer.mock(IssueService.IssueService)({
                projectScope: () => {
                  issueLookups++;
                  return Deferred.await(issueAnswer).pipe(
                    Effect.andThen(
                      Effect.fail(new IssueUnavailableError({ reason: "tracker-unsupported" })),
                    ),
                  );
                },
              }),
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        ),
      );
      const version = "2026-07-28";
      const post = (method: "initialize" | "tools/list") =>
        http.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp", {
                method: "POST",
                headers: {
                  accept: "application/json, text/event-stream",
                  authorization: "Bearer discovery",
                  "content-type": "application/json",
                  ...(method === "initialize"
                    ? {}
                    : { "mcp-method": method, "mcp-protocol-version": version }),
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method,
                  params:
                    method === "initialize"
                      ? client.initializePayload
                      : {
                          _meta: {
                            "io.modelcontextprotocol/protocolVersion": version,
                            "io.modelcontextprotocol/clientCapabilities": {},
                            "io.modelcontextprotocol/clientInfo": client.clientInfo,
                          },
                        },
                }),
              }),
            ),
          ),
        );
      const abandoned = yield* post("initialize").pipe(Effect.forkChild);
      yield* TestClock.adjust(500);
      expect([forgeLookups, issueLookups]).toEqual([1, 1]);
      yield* Fiber.interrupt(abandoned);
      const retry = yield* post("initialize").pipe(Effect.forkChild);
      yield* TestClock.adjust(499);
      expect(retry.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      const initialized = yield* Fiber.join(retry);
      expect(initialized.status).toBe(200);
      const list = Effect.fnUntraced(function* () {
        const response = yield* post("tools/list");
        const body = yield* Effect.promise(() => HttpServerResponse.toWeb(response).json()).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.Struct({ result: McpSchema.ListToolsResult })),
          ),
        );
        return body.result.tools.map((tool) => tool.name);
      });

      expect(yield* list()).toEqual(expect.arrayContaining(["pull_request_read", "read_issue"]));
      yield* Deferred.succeed(forgeAnswer, false);
      yield* TestClock.adjust(0);
      const partial = yield* list();
      expect(partial).not.toContain("pull_request_read");
      expect(partial).toContain("read_issue");
      yield* Deferred.succeed(issueAnswer, undefined);
      yield* TestClock.adjust(0);
      expect(yield* list()).not.toContain("read_issue");
      yield* TestClock.adjust(59_999);
      expect(yield* list()).not.toContain("pull_request_read");
      expect([forgeLookups, issueLookups]).toEqual([1, 1]);
      yield* TestClock.adjust(1);
      const refresh = yield* list().pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(refresh)).toContain("pull_request_read");
      expect(hungLookupInterrupted).toBe(false);
      expect([forgeLookups, issueLookups]).toEqual([2, 2]);
      yield* TestClock.adjust("9 seconds");
      expect(hungLookupInterrupted).toBe(true);
      expect(yield* list()).not.toContain("pull_request_read");
      expect([forgeLookups, issueLookups]).toEqual([3, 2]);
    }),
  ),
);

it.effect("inserts list_changed only at the matching complete SSE event", () =>
  Effect.gen(function* () {
    const canFinish = yield* Deferred.make<void>();
    const bytes = new TextEncoder();
    const decoder = new TextDecoder();
    const earlier = 'data: {"jsonrpc":"2.0","id":1,"result":{}}\r\n\r\n';
    const result = 'data: {"jsonrpc":"2.0","id":2,"result":{"text":"café"}}\n\n';
    const resultBytes = bytes.encode(result);
    const split = resultBytes.indexOf(0xc3) + 1;
    const exposure = { activated: new Set<string>(), revoked: false };
    const activation: { id: number; exposure: typeof exposure; names?: ReadonlyArray<string> } = {
      id: 2,
      exposure,
    };
    const upstream = HttpServerResponse.stream(
      Stream.concat(
        Stream.make(bytes.encode(earlier.slice(0, -1))),
        Stream.fromEffect(
          Effect.sync(() => {
            activation.names = ["preview_open"];
            return bytes.encode(earlier.slice(-1));
          }),
        ),
      ).pipe(
        Stream.concat(Stream.make(resultBytes.slice(0, split))),
        Stream.concat(
          Stream.fromEffect(Deferred.await(canFinish).pipe(Effect.as(resultBytes.slice(split)))),
        ),
      ),
      { contentType: "text/event-stream", headers: { "mcp-session-id": "a" } },
    );
    const response = withToolListChanged(upstream, activation);
    expect(response.headers["mcp-session-id"]).toBe("a");
    if (response.body._tag !== "Stream") return yield* Effect.die("Expected SSE stream");
    const chunks: string[] = [];
    yield* response.body.stream.pipe(
      Stream.runForEach((chunk) => {
        chunks.push(decoder.decode(chunk));
        if (chunks.length !== 1) return Effect.void;
        expect(exposure.activated.size).toBe(0);
        return Deferred.succeed(canFinish, undefined);
      }),
      Effect.orDie,
    );
    expect(chunks).toEqual([
      earlier,
      'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
      result,
    ]);
    expect(exposure.activated).toEqual(new Set(["preview_open"]));
  }),
);

it.effect.each([
  ["JSON-RPC error", { error: { code: -32603, message: "failed" } }, 200],
  ["tool result error", { result: { isError: true, content: [] } }, 200],
  ["HTTP error", { result: {} }, 500],
] as const)("leaves exposure unchanged on a %s", ([, payload, status]) =>
  Effect.gen(function* () {
    const json = JSON.stringify({ jsonrpc: "2.0", id: "search", ...payload });
    const sse = `data: ${json}\n\n`;
    for (const [upstream, expected] of [
      [HttpServerResponse.text(json, { status, contentType: "application/json" }), json],
      [
        HttpServerResponse.stream(Stream.make(new TextEncoder().encode(sse)), {
          status,
          contentType: "text/event-stream",
        }),
        sse,
      ],
    ] as const) {
      const exposure = { activated: new Set<string>(), revoked: false };
      const response = withToolListChanged(upstream, {
        id: "search",
        exposure,
        names: ["preview_open"],
      });
      const body = yield* Effect.promise(() => HttpServerResponse.toWeb(response).text());
      expect(body).toBe(expected);
      expect(exposure.activated.size).toBe(0);
    }
  }),
);

it.effect("takes a role tool's alwaysLoad marks off a bare, framed or streamed list", () =>
  Effect.gen(function* () {
    const alwaysLoad = { "anthropic/alwaysLoad": true, "antigravity/alwaysLoad": true };
    const list = (tools: ReadonlyArray<object>) =>
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools, ttlMs: 0 } });
    const direct = { name: "send_to_user", description: "Envoyé", _meta: alwaysLoad };
    const launch = { name: "hobotnica_thread_launch", description: "a\nb" };
    const marked = list([
      direct,
      { ...launch, _meta: alwaysLoad },
      { ...launch, _meta: { ...alwaysLoad, other: 1 } },
    ]);
    const unmarked = list([direct, launch, { ...launch, _meta: { other: 1 } }]);
    const notice = '{"jsonrpc":"2.0","method":"notifications/message","params":{}}';
    const bytes = (text: string) => new TextEncoder().encode(text);
    const frames = (message: string) => `data: ${notice}\n\ndata: ${message}\n\n`;
    const framed = bytes(frames(marked));
    const split = framed.indexOf(0xc3) + 1;
    const sse = { contentType: "text/event-stream" };
    for (const [upstream, expected] of [
      [
        HttpServerResponse.uint8Array(bytes(`${marked}\n`), { contentType: "application/json" }),
        `${unmarked}\n`,
      ],
      [HttpServerResponse.uint8Array(framed, sse), frames(unmarked)],
      [
        HttpServerResponse.stream(Stream.make(framed.slice(0, split), framed.slice(split)), sse),
        frames(unmarked),
      ],
    ] as const) {
      const response = HttpServerResponse.toWeb(withoutRoleAlwaysLoad(upstream));
      const body = yield* Effect.promise(() => response.text());
      expect(body).toBe(expected);
      expect(response.headers.get("content-type")).toBe(upstream.headers["content-type"]);
      const length = response.headers.get("content-length");
      if (length !== null) expect(Number(length)).toBe(bytes(expected).length);
    }
  }),
);

it.effect("lists optional tools to a deferring client only after tool_search loads them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registry = yield* McpSessionRegistry.make().pipe(
        Effect.provideService(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("unused"),
        }),
      );
      const issue = (id: ThreadId) =>
        registry.issue({ threadId: id, providerInstanceId: ProviderInstanceId.make("copilot") });
      const deferringCredential = yield* issue(threadId);
      const otherCredential = yield* issue(ThreadId.make("other"));
      const listAdmitted = yield* Deferred.make<void>();
      const resumeList = yield* Deferred.make<void>();
      let pauseListing = false;
      const barrier = McpServer.middleware<{ provides: never }>()(
        Effect.succeed((effect, { method }) =>
          Effect.suspend(() =>
            pauseListing && method === "tools/list"
              ? Deferred.succeed(listAdmitted, undefined).pipe(
                  Effect.andThen(Deferred.await(resumeList)),
                  Effect.andThen(effect),
                )
              : effect,
          ),
        ),
        { global: true },
      );
      const tool = (name: string, description: string) =>
        Tool.make(name, {
          description,
          success: Schema.Struct({}),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      const OptionalToolkit = Toolkit.make(
        tool("delegate_task", "Delegates a task."),
        tool("preview_open", "Opens a browser preview."),
        tool("schedule_task", "Schedules a task."),
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({}));
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            OptionalToolkit,
            McpToolAccess.toLayer(OptionalToolkit, {
              delegate_task: reads,
              preview_open: reads,
              schedule_task: reads,
            }),
          ),
          McpHttpServer.layerToolSearch,
          barrier,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = (authorization: string, exposure: Record<string, string> = {}) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization,
            ...exposure,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpc = (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialize.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(
                Effect.flatMap((response) => response.text),
                // tool_search answers over SSE, after its list_changed notification.
                Effect.map((text): unknown =>
                  text
                    .split("\n")
                    .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                    .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                    .find((message) => message.id === 2),
                ),
              );
          return {
            listedTools: rpc("tools/list", {}).pipe(
              Effect.map(
                (body) =>
                  (
                    body as {
                      result: {
                        tools: ReadonlyArray<{
                          name: string;
                          _meta?: Readonly<Record<string, unknown>>;
                        }>;
                      };
                    }
                  ).result.tools,
              ),
            ),
            listed: rpc("tools/list", {}).pipe(
              Effect.map((body) =>
                (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools
                  .map((listed) => listed.name)
                  .sort(),
              ),
            ),
            call: (name: string, args: object) =>
              rpc("tools/call", { name, arguments: args }).pipe(
                Effect.map((body) => (body as { result: { structuredContent?: unknown } }).result),
              ),
          };
        });

      const deferring = yield* session(deferringCredential.config.authorizationHeader, {
        "hobotnica-tool-exposure": "deferred",
      });
      const otherAuthorization = otherCredential.config.authorizationHeader;
      const retired = yield* session(otherAuthorization, { "t3-tool-exposure": "deferred" });
      const refusesSse = yield* httpClient.post("/mcp", {
        headers: {
          authorization: otherAuthorization,
          "hobotnica-tool-exposure": "deferred",
          accept: "application/json, text/event-stream;q=0",
        },
        body: HttpBody.text("{}", "application/json"),
      });
      expect(refusesSse.status).toBe(406);
      const other = yield* session(otherAuthorization);
      expect(yield* deferring.listed).toEqual(["delegate_task", "tool_search"]);
      expect(yield* retired.listed).toEqual(["delegate_task", "preview_open", "schedule_task"]);
      const eagerTools = yield* other.listedTools;
      expect(eagerTools.map((listed) => listed.name).sort()).toEqual([
        "delegate_task",
        "preview_open",
        "schedule_task",
      ]);
      expect(eagerTools.find((listed) => listed.name === "delegate_task")?._meta).toEqual({
        "anthropic/alwaysLoad": true,
        "antigravity/alwaysLoad": true,
      });
      expect(eagerTools.find((listed) => listed.name === "preview_open")?._meta).toBeUndefined();
      expect(eagerTools.find((listed) => listed.name === "schedule_task")?._meta).toBeUndefined();
      // Unlisted tools stay callable.
      expect((yield* deferring.call("schedule_task", {})).structuredContent).toEqual({});

      expect(
        (yield* deferring.call("tool_search", { query: "browser" })).structuredContent,
      ).toEqual({ tools: [{ name: "preview_open", description: "Opens a browser preview." }] });
      expect(yield* deferring.listed).toEqual(["delegate_task", "preview_open", "tool_search"]);
      expect(yield* other.listed).toEqual(["delegate_task", "preview_open", "schedule_task"]);

      pauseListing = true;
      const inFlight = yield* deferring.listed.pipe(Effect.forkChild);
      yield* Deferred.await(listAdmitted);
      yield* registry.revokeThread(threadId);
      yield* Deferred.succeed(resumeList, undefined);
      expect(yield* Fiber.join(inFlight)).toEqual([]);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
);

it.effect("runs unlisted tools for a proxying client under the target tool's own checks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registry = yield* McpSessionRegistry.make().pipe(
        Effect.provideService(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("unused"),
        }),
      );
      const ran: Array<readonly [string, unknown]> = [];
      const probe = {
        success: Schema.Struct({ taskId: Schema.String }),
        failure: OrchestratorMcpFailure,
        failureMode: "return" as const,
        dependencies: [
          McpInvocationContext.McpInvocationContext,
          ThreadManagement.ThreadManagementService,
        ],
      };
      const TargetToolkit = Toolkit.make(
        Tool.make("delegate_task", { ...probe, description: "Delegates a task." }),
        Tool.make("hobotnica_queue", {
          ...probe,
          description: "Edits the queue.",
          parameters: Schema.Struct({
            position: Schema.Int,
            message: Schema.optionalKey(Schema.String),
          }),
        }),
        Tool.make("hobotnica_thread_launch", {
          ...probe,
          description: "Hidden from threads.",
        }).annotate(McpSchema.EnabledWhen, () => false),
      );
      const record = (name: string) => (args: unknown) =>
        Effect.sync(() => {
          ran.push([name, args]);
          return { taskId: "task-1" };
        });
      const image = { type: "image", mimeType: "image/png" } as const;
      const layerImageTool = Layer.effectDiscard(
        McpServer.McpServer.pipe(
          Effect.flatMap((server) =>
            // oxlint-disable-next-line hobotnica/no-raw-mcp-registration -- test fixture mounts a synthetic image tool directly on McpServer to verify tool_call image pass-through
            server.addTool({
              tool: new McpSchema.Tool({
                name: "preview_snapshot",
                inputSchema: { type: "object", properties: {} },
              }),
              annotations: Context.empty(),
              handle: () =>
                Effect.succeed(
                  new McpSchema.CallToolResult({
                    content: [{ ...image, data: new TextEncoder().encode("hi") }],
                    structuredContent: { ok: 1 },
                  }),
                ),
            }),
          ),
        ),
      );
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            TargetToolkit,
            McpToolAccess.toLayer(TargetToolkit, {
              delegate_task: McpToolAccess.reads(record("delegate_task")),
              hobotnica_queue: McpToolAccess.writes(record("hobotnica_queue")),
              hobotnica_thread_launch: McpToolAccess.reads(record("hobotnica_thread_launch")),
            }),
          ),
          layerImageTool,
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.succeed(McpProviderSessions.McpProviderSessions, sessions)),
        Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const connect = Effect.fnUntraced(function* (
        name: string,
        exposure: string | undefined,
        workspaceAccess?: "read_only",
      ) {
        const { config } = yield* registry.issue({
          threadId: ThreadId.make(name),
          providerInstanceId: ProviderInstanceId.make("codex"),
          ...(workspaceAccess === undefined ? {} : { workspaceAccess }),
        });
        const version = "2026-07-28";
        const request = (
          method: string,
          params: { readonly name?: string; readonly arguments?: object } = {},
        ) =>
          httpClient
            .post("/mcp", {
              headers: {
                accept: "application/json, text/event-stream",
                authorization: config.authorizationHeader,
                "mcp-method": method,
                "mcp-protocol-version": version,
                ...(params.name === undefined ? {} : { "mcp-name": params.name }),
                ...(exposure === undefined ? {} : { "hobotnica-tool-exposure": exposure }),
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method,
                  params: {
                    ...params,
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": version,
                      "io.modelcontextprotocol/clientCapabilities": {},
                      "io.modelcontextprotocol/clientInfo": { name: "probe", version: "1" },
                    },
                  },
                }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((response) => response.json),
              Effect.map(
                (body) =>
                  body as {
                    readonly error?: { readonly message: string };
                    readonly result: {
                      readonly isError?: boolean;
                      readonly content: ReadonlyArray<{ readonly text?: string }>;
                      readonly structuredContent?: unknown;
                      readonly tools: ReadonlyArray<{ readonly name: string }>;
                    };
                  },
              ),
            );
        const call = (tool: string, args: object) =>
          request("tools/call", { name: tool, arguments: args });
        return {
          listed: request("tools/list").pipe(
            Effect.map(({ result }) => result.tools.map((tool) => tool.name).sort()),
          ),
          call,
          proxy: (tool: string, args?: unknown) =>
            call("tool_call", {
              name: tool,
              ...(args === undefined ? {} : { arguments: args }),
            }).pipe(Effect.map(({ result }) => result)),
        };
      });

      const proxying = yield* connect("proxying", "deferred-proxy");
      const firstList = ["delegate_task", "tool_call", "tool_search"];
      expect(yield* proxying.listed).toEqual(firstList);
      const found = yield* proxying.call("tool_search", { query: "hobotnica_queue" });
      expect(found.result.structuredContent).toMatchObject({
        tools: [
          {
            name: "hobotnica_queue",
            inputSchema: {
              type: "object",
              properties: { position: expect.anything() },
              required: ["position"],
            },
          },
        ],
      });
      expect(yield* proxying.listed).toEqual(firstList);

      expect(yield* proxying.proxy("hobotnica_queue", { position: 1 })).toMatchObject({
        structuredContent: { taskId: "task-1" },
      });
      expect(ran.splice(0)).toEqual([["hobotnica_queue", { position: 1 }]]);
      // Adapters recover a dropped result under the target's name.
      expect(
        yield* sessions.takeToolResult(ThreadId.make("proxying"), "hobotnica_queue", {
          position: 1,
        }),
      ).toMatchObject({ taskId: "task-1" });
      const snapshot = yield* proxying.proxy("preview_snapshot");
      expect(snapshot.content).toEqual([{ ...image, data: "aGk=" }]);
      expect(snapshot.structuredContent).toEqual({ ok: 1 });

      for (const [tool, args, message] of [
        ["hobotnica_queue", { position: "first" }, "position"],
        ["hobotnica_queue", {}, "position"],
        ["hobotnica_queue", { position: 1, positon: 2 }, "positon"],
        ["hobotnica_thread_launch", {}, "Tool 'hobotnica_thread_launch' not found"],
        ["missing_tool", {}, "Tool 'missing_tool' not found"],
        ["tool_call", { name: "hobotnica_queue" }, "Call tool_call directly"],
        ["tool_search", { query: "queue" }, "Call tool_search directly"],
        ["hobotnica_queue", "position", "arguments"],
      ] as const) {
        const refused = yield* proxying.proxy(tool, args);
        expect(refused.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
        expect(refused.content.map(({ text }) => text).join(""), tool).toContain(message);
      }

      const readOnly = yield* connect("read-only", "deferred-proxy", "read_only");
      const denied = yield* readOnly.proxy("hobotnica_queue", { position: 1 });
      expect(denied.isError).toBe(true);
      expect(denied.content.map(({ text }) => text).join("")).toContain("read-only");
      expect(ran).toEqual([]);

      for (const exposure of [undefined, "deferred", "eager", "deferred-proxy, eager"]) {
        const other = yield* connect(`other-${exposure}`, exposure);
        expect(yield* other.listed, exposure).not.toContain("tool_call");
        const refused = yield* other.call("tool_call", {
          name: "hobotnica_queue",
          arguments: { position: 1 },
        });
        expect(refused.error?.message, exposure).toBe("Tool 'tool_call' not found");
      }
      expect(ran).toEqual([]);
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer, McpProviderSessions.layer),
    ),
  ),
);

it.effect("gives a proxying client the launch schema until its own list holds the tool", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registry = yield* McpSessionRegistry.make().pipe(
        Effect.provideService(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("unused"),
        }),
      );
      const name = "hobotnica_thread_launch";
      const RoleToolkit = Toolkit.make(
        Tool.make(name, {
          description: "Launches a thread.",
          parameters: Schema.Struct({ title: Schema.String }),
          success: Schema.Struct({}),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonChiefOfStaffThreads),
      );
      let chiefOfStaffScope: "project" | "global" | undefined;
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            RoleToolkit,
            McpToolAccess.toLayer(RoleToolkit, {
              [name]: McpToolAccess.reads(() => Effect.succeed({})),
            }),
          ),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (id) =>
              Effect.sync(() => ({
                ...McpToolAccessTestkit.liveThreadShell(id),
                ...(chiefOfStaffScope === undefined ? {} : { chiefOfStaffScope }),
              })),
            getRun: () => Effect.succeed({ ordinal: 1 } as never),
          }),
        ),
        Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const connect = Effect.fnUntraced(function* (id: string) {
        const { config } = yield* registry.issue({
          threadId: ThreadId.make(id),
          providerInstanceId: ProviderInstanceId.make("grok"),
        });
        const version = "2026-07-28";
        const request = (
          method: string,
          params: { readonly name?: string; readonly arguments?: object } = {},
        ) =>
          httpClient
            .post("/mcp", {
              headers: {
                accept: "application/json, text/event-stream",
                authorization: config.authorizationHeader,
                "hobotnica-tool-exposure": "deferred-proxy",
                "mcp-method": method,
                "mcp-protocol-version": version,
                ...(params.name === undefined ? {} : { "mcp-name": params.name }),
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method,
                  params: {
                    ...params,
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": version,
                      "io.modelcontextprotocol/clientCapabilities": {},
                      "io.modelcontextprotocol/clientInfo": { name: "probe", version: "1" },
                    },
                  },
                }),
                "application/json",
              ),
            })
            .pipe(Effect.flatMap((response) => response.json));
        return {
          lists: request("tools/list").pipe(
            Effect.map((body) =>
              (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools.some(
                (tool) => tool.name === name,
              ),
            ),
          ),
          search: request("tools/call", { name: "tool_search", arguments: { query: name } }).pipe(
            Effect.map(
              (body) =>
                (
                  body as {
                    result: {
                      structuredContent: {
                        tools: ReadonlyArray<{ name: string; inputSchema?: unknown }>;
                      };
                    };
                  }
                ).result.structuredContent.tools,
            ),
          ),
        };
      });
      const withSchema = [{ name, inputSchema: { required: ["title"] } }];
      const withoutSchema = [{ name, description: "Launches a thread." }];

      const promoted = yield* connect("promoted");
      expect(yield* promoted.lists).toBe(false);
      expect(yield* promoted.search).toEqual([]);
      // The agent keeps the list it took before the promotion.
      chiefOfStaffScope = "project";
      expect(yield* promoted.search).toMatchObject(withSchema);
      expect(yield* promoted.lists).toBe(true);
      expect(yield* promoted.search).toEqual(withoutSchema);

      // Another credential's list says nothing about this one's.
      const started = yield* connect("started-as-chief");
      expect(yield* started.search).toMatchObject(withSchema);
      expect(yield* started.lists).toBe(true);
      expect(yield* started.search).toEqual(withoutSchema);

      chiefOfStaffScope = undefined;
      expect(yield* started.search).toEqual([]);
      expect(yield* started.lists).toBe(false);
      expect(yield* started.search).toEqual([]);

      chiefOfStaffScope = "global";
      expect(yield* started.search).toMatchObject(withSchema);
      // This one never took a list without the tool.
      expect(yield* promoted.search).toEqual(withoutSchema);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
);

it.effect(
  "offers hobotnica_thread_launch to outside clients and Chief of Staff threads, and create_threads to no one",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projectId = ProjectId.make("project:outside-launch");
        const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
        const threadScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "provider-session-policy",
          thread: {
            threadId,
            providerSessionId: "provider-session-policy",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const chiefThreadId = ThreadId.make("thread:chief");
        const chiefScope = {
          ...threadScope,
          requestNamespace: "provider-session-chief",
          thread: { ...threadScope.thread, threadId: chiefThreadId },
        };
        const scopes = new Map<string, McpInvocationContext.McpThreadInvocationScope>([
          ["threadToken", threadScope],
          ["chiefToken", chiefScope],
          ["subagentToken", { ...chiefScope, thread: { ...chiefScope.thread, subagent: true } }],
        ]);
        const getThreadShell = (id: ThreadId) =>
          Effect.succeed({
            ...McpToolAccessTestkit.liveThreadShell(id),
            projectId,
            ...(id === chiefThreadId ? { chiefOfStaffScope: "project" as const } : {}),
          });
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.layerOrchestratorToolkit.pipe(
              Layer.provide(McpToolAccessTestkit.layerTestSubagentActivity),
            ),
            McpHttpServer.layerProjectRegistration,
          ),
        ).pipe(
          Layer.provide(ThreadWatchStore.layer.pipe(Layer.provide(SqliteTestkit.layerMemory))),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(scopes.get(token)),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell,
              getRun: () => Effect.succeed({ ordinal: 1 } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(LocalAuth.LocalAuth)({
              verifyOwnerToken: (token) => Effect.succeed(token === "outsideToken"),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(environmentId),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell,
                countActiveLaunchedByThreadId: () => Effect.succeed(0),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([]),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([]),
                refreshWorkspaceSnapshot: () => Effect.succeed([]),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: (id) =>
                  Effect.succeedSome({
                    id,
                    title: "Policy project",
                    workspaceRoot: "/projects/policy",
                    defaultModelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6",
                    },
                    scripts: [],
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                    deletedAt: null,
                  }),
                workspaceScanDirectory: Effect.succeed,
              }),
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
              Layer.mock(GitVcsDriver.GitVcsDriver)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                checkWorktreeBase: () => Effect.void,
                launch: (input) => {
                  launched.push(input);
                  return Effect.succeed({
                    threadId: input.threadId,
                    projection: {
                      thread: {
                        id: input.threadId,
                        projectId: input.projectId,
                        title: input.title,
                        modelSelection: input.modelSelection,
                      },
                      runs: [],
                    },
                    resumed: false,
                  } as unknown as ThreadLaunchService.ThreadLaunchResult);
                },
              }),
              DocumentText.layer,
              configTest("t3-mcp-launch-policy-"),
              NodeCrypto.layer,
            ).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const session = (token: string) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"policy-test","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const rpc = (method: string, params: object) =>
              httpClient
                .post("/mcp", {
                  headers: {
                    ...headers,
                    "mcp-session-id": initialize.headers["mcp-session-id"]!,
                    "mcp-protocol-version": "2025-06-18",
                  },
                  body: HttpBody.text(
                    JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                    "application/json",
                  ),
                })
                .pipe(Effect.flatMap((response) => response.json));
            return {
              listed: rpc("tools/list", {}).pipe(
                Effect.map((body) =>
                  (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools.map(
                    (tool) => tool.name,
                  ),
                ),
              ),
              launchMeta: rpc("tools/list", {}).pipe(
                Effect.map(
                  (body) =>
                    (
                      body as { result: { tools: ReadonlyArray<{ name: string; _meta?: object }> } }
                    ).result.tools.find((tool) => tool.name === "hobotnica_thread_launch")?._meta,
                ),
              ),
              call: (name: string, args: object) =>
                rpc("tools/call", { name, arguments: args }).pipe(
                  Effect.map(
                    (body) =>
                      body as {
                        readonly error?: { readonly message: string };
                        readonly result?: {
                          readonly isError?: boolean;
                          readonly structuredContent?: Record<string, unknown>;
                        };
                      },
                  ),
                ),
            };
          });

        const inThread = yield* session("threadToken");
        const outside = yield* session("outsideToken");

        const inThreadTools = yield* inThread.listed;
        expect(inThreadTools).toContain("delegate_task");
        expect(inThreadTools).not.toContain("hobotnica_thread_launch");
        expect(inThreadTools).not.toContain("create_threads");

        const blockedLaunch = yield* inThread.call("hobotnica_thread_launch", {
          projectId,
          title: "Blocked",
        });
        expect(blockedLaunch.error?.message).toContain("hobotnica_thread_launch");
        const blockedCreate = yield* inThread.call("create_threads", {
          threads: [{ prompt: "Blocked" }],
        });
        expect(blockedCreate.error?.message).toBe("Tool 'create_threads' not found");
        expect(launched).toHaveLength(0);

        const subagent = yield* session("subagentToken");
        expect(yield* subagent.listed).not.toContain("hobotnica_thread_launch");
        const blockedSubagent = yield* subagent.call("hobotnica_thread_launch", {
          projectId,
          title: "Blocked",
        });
        expect(blockedSubagent.error?.message).toContain("hobotnica_thread_launch");
        expect(launched).toHaveLength(0);

        const chief = yield* session("chiefToken");
        expect(yield* chief.listed).toContain("hobotnica_thread_launch");
        expect(yield* chief.launchMeta).toEqual({
          "anthropic/alwaysLoad": true,
          "antigravity/alwaysLoad": true,
        });
        const chiefLaunch = yield* chief.call("hobotnica_thread_launch", {
          title: "Chief thread",
          message: "Start",
          workspaceStrategy: { type: "root" },
        });
        expect(chiefLaunch.result?.structuredContent).toMatchObject({ projectId });
        expect(launched.splice(0)).toMatchObject([
          { projectId, launchedByThreadId: chiefThreadId },
        ]);

        const outsideTools = yield* outside.listed;
        expect(outsideTools).toContain("hobotnica_thread_launch");
        expect(yield* outside.launchMeta).toBeUndefined();
        expect(outsideTools).not.toContain("create_threads");
        expect(outsideTools).not.toContain("delegate_task");

        const outsideCreate = yield* outside.call("create_threads", {
          threads: [{ prompt: "Blocked" }],
        });
        expect(outsideCreate.error?.message).toBe("Tool 'create_threads' not found");

        const outsideLaunch = yield* outside.call("hobotnica_thread_launch", {
          projectId,
          title: "CLI thread",
        });
        expect(outsideLaunch.error).toBeUndefined();
        expect(outsideLaunch.result?.isError).toBe(false);
        expect(outsideLaunch.result?.structuredContent).toMatchObject({ projectId });
        expect(launched).toHaveLength(1);
        expect(launched[0]).not.toHaveProperty("launchedByThreadId");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a watched launch and a watched send each settle a run that already ended", () => {
  const chiefThreadId = ThreadId.make("thread:chief");
  const targetThreadId = ThreadId.make("thread:orchestrator");
  const projectId = ProjectId.make("project:watched");
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" };
  const layerRuntime = WaveTestkit.layerTest;
  // `server.ts` supplies both the same way, and no type reports their absence.
  const layerWatches = ThreadWatchReactor.layer.pipe(
    Layer.provideMerge(ThreadWatchStore.layer.pipe(Layer.provide(SqliteTestkit.layerMemory))),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(layerRuntime),
  );
  type Seeded = Effect.Success<ReturnType<typeof WaveTestkit.seed>>;
  const ended = new Map<"launched" | "orchestrator", Seeded>();
  const shell = (id: ThreadId) => ({
    ...McpToolAccessTestkit.liveThreadShell(id),
    projectId,
    ...(id === chiefThreadId ? { chiefOfStaffScope: "project" as const } : {}),
  });
  const chiefScope = {
    ...invocation,
    thread: { ...invocation.thread, threadId: chiefThreadId },
    discoveryThread: shell(chiefThreadId),
    capabilities: new Set(["orchestration"] as const),
  };
  const layerServices = Layer.mergeAll(
    Layer.mock(AssetSigner.AssetSigner)({}),
    Layer.mock(TaskFolders.TaskFolders)({}),
    Layer.mock(McpProviderSessions.McpProviderSessions)({
      watchCredential: () => undefined,
      toolResultEpoch: () => Effect.succeed(0),
      recordToolResult: () => Effect.void,
    }),
    Layer.mock(IssueService.IssueService)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({}),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
    Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
    Layer.mock(PreviewBrowser.PreviewBrowser)({}),
    Layer.mock(PreviewManager.PreviewManager)({}),
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeedSome({
          id,
          title: "Watched project",
          workspaceRoot: "/projects/watched",
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
        }),
    }),
    Layer.mock(WorktreeSetupRunner.WorktreeSetupRunner)({}),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    Layer.mock(PullRequestService.PullRequestService)({}),
    Layer.mock(GitManager.GitManager)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(ServerSecretStore.ServerSecretStore)({}),
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
    Layer.mock(ThreadIssueService.ThreadIssueService)({}),
    Layer.mock(ThreadSearch.ThreadSearch)({}),
    Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.succeed(id === chiefThreadId || id === targetThreadId ? shell(id) : null),
      getThreadRecords: (id) =>
        Effect.succeed(McpToolAccessTestkit.idleThreadProjection(shell(id))),
      getProjectThreadRecords: ({ threadId: id }) =>
        Effect.succeed(McpToolAccessTestkit.idleThreadProjection(shell(id))),
      countActiveLaunchedByThreadId: () => Effect.succeed(0),
      sendToThread: () =>
        Effect.succeed({
          run: { id: ended.get("orchestrator")!.runId, status: "running" },
          delivery: "started",
          dispatch: { sequence: 1, storedEvents: [] },
        } as never),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) =>
        Effect.succeed({
          threadId: input.threadId,
          projection: {
            thread: {
              id: ended.get("launched")!.threadId,
              projectId: input.projectId,
              title: input.title,
              modelSelection: input.modelSelection,
            },
            runs: [
              {
                id: ended.get("launched")!.runId,
                status: "queued",
                userMessageId: input.initialMessage?.messageId,
              },
            ],
          },
          resumed: false,
        } as unknown as ThreadLaunchService.ThreadLaunchResult),
    }),
    McpToolAccessTestkit.layerTestSubagentActivity,
    DocumentText.layer,
    ServerSettings.layerTest(),
    configTest("t3-mcp-thread-watch-"),
  ).pipe(Layer.provideMerge(layerNodePlatform));
  return Effect.gen(function* () {
    yield* WaveTestkit.seed("chief");
    yield* WaveTestkit.finish(chiefThreadId);
    for (const name of ["launched", "orchestrator"] as const) {
      const seeded = yield* WaveTestkit.seed(name);
      ended.set(name, seeded);
      yield* WaveTestkit.finish(seeded.threadId);
    }
    const watches = yield* ThreadWatchStore.ThreadWatchStore;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const wokenBy = Effect.map(
      orchestrator.getThreadRecords(chiefThreadId, ["messages"]),
      ({ messages }) =>
        messages.flatMap(({ notification }) =>
          notification?.source.kind === "thread_watch" ? [notification.source.targetThreadId] : [],
        ),
    );

    // The group's wake starts a turn of the idle chief, and the launch's wake queues behind it.
    const sent = yield* callTool(
      "hobotnica_thread_send",
      { threadId: targetThreadId, message: "Status?", watch: true, wakeGroup: "repos" },
      chiefScope,
    );
    expect(sent.structuredContent).toMatchObject({
      runId: ended.get("orchestrator")!.runId,
      watching: true,
    });
    expect(yield* wokenBy).toEqual([targetThreadId]);
    const launched = yield* callTool(
      "hobotnica_thread_launch",
      { title: "Fix", message: "Fix it", workspaceStrategy: { type: "root" } },
      chiefScope,
    );
    expect(launched.structuredContent).toMatchObject({
      runId: ended.get("launched")!.runId,
      watching: true,
    });
    expect((yield* wokenBy).toSorted()).toEqual(
      [targetThreadId, ended.get("launched")!.threadId].toSorted(),
    );
    expect(yield* watches.listActive()).toEqual([]);
  }).pipe(
    Effect.provide(
      Layer.merge(
        McpHttpServer.layerTools.pipe(
          Layer.provideMerge(layerInProcessMcpServer),
          Layer.provideMerge(layerWatches),
          Layer.provide(layerServices),
        ),
        layerRuntime,
      ).pipe(Layer.provide(SqliteTestkit.layerMemory)),
    ),
  );
});

const subagentMatrixScope = (subagent: boolean): McpInvocationContext.McpInvocationScope => ({
  ...invocation,
  thread: { ...invocation.thread, subagent },
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
});
const toolsVisibleTo = (subagent: boolean) =>
  Effect.sync(() =>
    SERVER_MCP_TOOLKITS.flatMap((toolkit): ReadonlyArray<Tool.Any> =>
      Object.values(toolkit.tools),
    ).filter((tool) => {
      const enabledWhen = Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen);
      return enabledWhen === undefined || enabledWhen(client.initializePayload);
    }),
  ).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, subagentMatrixScope(subagent)),
  );

it.effect("answers not found when a subagent calls any tool hidden from subagents", () =>
  Effect.gen(function* () {
    const childTools = new Set((yield* toolsVisibleTo(true)).map((tool) => tool.name));
    const hidden = (yield* toolsVisibleTo(false)).filter((tool) => !childTools.has(tool.name));
    // Discovered from the registered toolkits, so exposing or hiding a tool must be deliberate.
    expect(hidden.map((tool) => tool.name).sort()).toEqual([
      "hobotnica_project_clone",
      "hobotnica_project_create",
      "hobotnica_project_delete",
      "hobotnica_project_update",
      "hobotnica_queue",
      "hobotnica_thread_configure",
      "hobotnica_thread_organize",
      "hobotnica_thread_transfer",
      "hobotnica_worktree_cleanup",
      "hobotnica_worktree_handoff",
      "watch_pull_request",
    ]);

    const ran: Array<string> = [];
    const HiddenToolkit = Toolkit.make(
      ...hidden.map((tool) =>
        Tool.make(tool.name, {
          success: Schema.Struct({}),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }).annotate(
          McpSchema.EnabledWhen,
          Context.getUnsafe(tool.annotations, McpSchema.EnabledWhen),
        ),
      ),
    );
    const layerHiddenTools = Layer.merge(
      McpHttpServer.toolkitRegistration(
        HiddenToolkit,
        McpToolAccess.toLayer(
          HiddenToolkit,
          Object.fromEntries(
            hidden.map(({ name }) => [
              name,
              McpToolAccess.reads(() => Effect.sync(() => ran.push(name)).pipe(Effect.as({}))),
            ]),
          ),
        ),
      ),
      McpHttpServer.layerToolSearch,
    ).pipe(
      Layer.provide(
        Layer.sync(McpToolAccess.Discovery, (): McpToolAccess.Discovery["Service"] => new Map()),
      ),
      Layer.provideMerge(layerInProcessMcpServer),
      Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
    );

    yield* Effect.gen(function* () {
      for (const { name } of hidden) {
        const notFound = `Tool '${name}' not found`;
        const child = subagentMatrixScope(true);
        const direct = yield* Effect.flip(callTool(name, {}, child));
        expect(direct.message).toBe(notFound);
        const proxied = yield* callTool("tool_call", { name }, child);
        expect(proxied.isError, name).toBe(true);
        expect(proxied.content).toMatchObject([{ type: "text", text: notFound }]);
        expect(ran).toEqual([]);

        const parent = subagentMatrixScope(false);
        yield* callTool(name, {}, parent);
        yield* callTool("tool_call", { name }, parent);
        expect(ran.splice(0)).toEqual([name, name]);
      }
    }).pipe(Effect.provide(layerHiddenTools));
  }),
);

const serveEmptyMcp = (options?: Parameters<typeof McpHttpServer.layerMcpTransport>[1]) =>
  HttpRouter.serve(
    McpHttpServer.layerMcpTransport(Layer.empty, options).pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          resolve: (token) => Effect.succeed(token === "valid" ? invocation : undefined),
        }),
      ),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);

it.effect("answers 413 to an /mcp body over the limit, with or without a declared length", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const limit = 8_192;
      yield* serveEmptyMcp({ maxBodyBytes: limit });
      const httpClient = yield* HttpClient.HttpClient;
      const post = (body: HttpBody.HttpBody, token = "valid") =>
        httpClient
          .post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            },
            body,
          })
          .pipe(Effect.map(({ status }) => status));
      const initialize = (bytes: number) => {
        const request = (name: string) =>
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"${name}","version":"1.0.0"}}}`;
        return request("x".repeat(bytes - request("").length));
      };
      const declared = (bytes: number) => HttpBody.text(initialize(bytes), "application/json");
      const chunked = (bytes: number) =>
        HttpBody.stream(
          Stream.fromIterable(initialize(bytes).match(/.{1,1024}/g)!).pipe(Stream.encodeText),
          "application/json",
        );

      expect(yield* post(declared(limit))).toBe(200);
      expect(yield* post(chunked(limit))).toBe(200);
      expect(yield* post(declared(limit + 1))).toBe(413);
      expect(yield* post(chunked(limit + 1))).toBe(413);
      // An unusable credential is refused before its body is considered.
      expect(yield* post(declared(limit + 1), "bad")).toBe(401);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("limits an /mcp body to 16 MiB by default", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const limit = 16 * 1024 * 1024;
      yield* serveEmptyMcp();
      const { address } = yield* HttpServer.HttpServer;
      if (!NetAddress.isInetAddress(address)) throw new Error("Expected a TCP test server");
      // The declared length alone refuses the request, so no body is ever sent.
      const refused = yield* Effect.callback<{ status: number | undefined; body: string }>(
        (resume) => {
          const request = NodeHttp.request(
            {
              host: "127.0.0.1",
              port: address.port,
              path: "/mcp",
              method: "POST",
              headers: {
                authorization: "Bearer valid",
                "content-type": "application/json",
                "content-length": limit + 1,
              },
            },
            (response) => {
              let body = "";
              response.setEncoding("utf8");
              response.on("data", (chunk: string) => (body += chunk));
              response.on("end", () =>
                resume(Effect.succeed({ status: response.statusCode, body })),
              );
            },
          );
          request.on("error", (error) => resume(Effect.die(error)));
          request.flushHeaders();
          return Effect.sync(() => request.destroy());
        },
      );
      expect(refused.status).toBe(413);
      expect(refused.body).toContain(`at most ${limit} bytes`);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
