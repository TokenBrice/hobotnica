import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  PreviewTabId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationRequest,
} from "@hobotnica/contracts";
import { resolveProjectSettings } from "@hobotnica/shared/projectSettings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Preview from "../../../preview/Manager.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as PreviewSnapshotBounds from "../../previewSnapshotBounds.ts";
import { layerSnapshot, layerStandard } from "./handlers.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit } from "./tools.ts";
import { configTest, layerNodePlatform } from "../../../testUtils/layers.ts";

const previewLayer = Layer.mergeAll(
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"] as const),
    issuedAt: 1,
  }),
  PreviewAutomationBroker.layer,
  liveThreadsLayer,
).pipe(Layer.provide(layerNodePlatform));

it.effect("preview_act rejects unsupported modifiers before dispatch", () =>
  Effect.gen(function* () {
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const failure = yield* toolkit
      .handle("preview_act", { action: "click", selector: "#b", modifiers: ["Meta"] })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.flip);
    expect(failure).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("modifiers"),
    });
  }).pipe(Effect.provide(previewLayer)),
);

it.effect("preview_open navigates the opened tab to a dev server in one tool call", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const tabId = PreviewTabId.make("opened-tab");
    const target = {
      kind: "environment-port" as const,
      port: 3000,
      path: "/settings?tab=account",
    };
    const requests: PreviewAutomationRequest[] = [];
    const status = {
      available: true,
      visible: false,
      tabId,
      url: "http://localhost:3000/settings?tab=account",
      title: "Settings",
      loading: false,
    };
    const events = yield* broker.connect({
      clientId: "client-1",
      environmentId: scope.environmentId,
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "client-1",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: status,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const results = yield* toolkit
      .handle("preview_open", {
        url: "http://localhost:3000",
        target,
        open: false,
        reuseExistingTab: false,
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(results.at(-1)?.result).toEqual(status);
    expect(requests.map(({ operation, input }) => ({ operation, input }))).toEqual([
      { operation: "open", input: { target, open: false, show: false, reuseExistingTab: false } },
    ]);
  }).pipe(Effect.provide(previewLayer)),
);

it.effect.each([
  { name: "project opt-in", globalAccess: false, projectAccess: true },
  { name: "project opt-out", globalAccess: true, projectAccess: false },
])("close respects the credential for a $name", ({ globalAccess, projectAccess }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("preview-controls-project");
    const threadId = ThreadId.make("preview-controls-thread");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      enableAgentBrowserAccess: globalAccess,
      projectSettingsOverrides: {
        [projectId]: { enableAgentBrowserAccess: projectAccess },
      },
    };
    const effective = resolveProjectSettings(settings, projectId).settings;
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("preview-controls-environment"),
      requestNamespace: "preview-controls-provider-session",
      thread: {
        threadId,
        providerSessionId: "preview-controls-provider-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(effective.enableAgentBrowserAccess ? ["preview"] : []),
      issuedAt: 0,
    };
    const manager = yield* Preview.make.pipe(
      Effect.provide(
        Layer.merge(
          configTest("t3-preview-controls-").pipe(Layer.provide(NodeServices.layer)),
          NodeCrypto.layer,
        ),
      ),
    );
    const tab = yield* manager.open({ threadId, url: "http://localhost:3000" });
    const layerDependencies = Layer.mergeAll(
      PreviewAutomationBroker.layer.pipe(Layer.provide(layerNodePlatform)),
      Layer.succeed(Preview.PreviewManager, manager),
      Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
      liveThreadsLayer,
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed(settings),
      }),
    );
    const closeToolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(layerStandard).pipe(Layer.provide(layerDependencies)),
      ),
    );
    const closed = yield* closeToolkit
      .handle("hobotnica_preview_close", { tabId: tab.tabId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));
    if (projectAccess) {
      expect(closed.at(-1)?.result).toEqual({});
      expect((yield* manager.list({ threadId })).sessions).toEqual([]);
    } else {
      expect(closed.at(-1)?.result).toMatchObject({
        _tag: "PreviewAutomationUnavailableError",
        capability: "preview",
        threadId,
      });
      expect((yield* manager.list({ threadId })).sessions).toEqual([tab]);
    }
  }),
);

it.effect.each([
  {
    name: "default unscoped snapshot",
    args: {},
    expectedSections: ["accessibilityTree", "consoleEntries", "networkEntries"],
  },
  {
    name: "incremental snapshot adds actionTimeline",
    args: { sinceLastSnapshot: true },
    expectedSections: ["accessibilityTree", "consoleEntries", "networkEntries", "actionTimeline"],
  },
  {
    name: "locator-scoped snapshot adds visibleText",
    args: { locator: "#summary" },
    expectedSections: ["visibleText", "accessibilityTree", "consoleEntries", "networkEntries"],
  },
  {
    name: "selector-scoped incremental snapshot adds visibleText and actionTimeline",
    args: { selector: "main", sinceLastSnapshot: true },
    expectedSections: [
      "visibleText",
      "accessibilityTree",
      "consoleEntries",
      "networkEntries",
      "actionTimeline",
    ],
  },
  {
    name: "explicit sections override defaults",
    args: { sections: ["visibleText"] as const },
    expectedSections: ["visibleText"],
  },
])("preview_snapshot sections: $name", ({ args, expectedSections }) =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const requests: PreviewAutomationRequest[] = [];
    const events = yield* broker.connect({
      clientId: "snapshot-sections-client",
      environmentId: scope.environmentId,
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "snapshot-sections-client",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: {
          url: "http://example.test/",
          title: "Example",
          loading: false,
          visibleText: "",
          accessibilityTree: "",
          consoleEntries: [],
          networkEntries: [],
          actionTimeline: [],
          screenshot: { width: 10, height: 10 },
        },
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewSnapshotToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerSnapshot)),
    );
    yield* toolkit.handle("preview_snapshot", args).pipe(Stream.unwrap, Stream.runCollect);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.input).toMatchObject({
      sections: expectedSections,
      pixelsRequired: false,
    });
  }).pipe(Effect.provide(previewLayer)),
);

it.effect("rejects element targets on preview_act press and forwards timeoutMs", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const requests: PreviewAutomationRequest[] = [];
    const events = yield* broker.connect({
      clientId: "press-target-client",
      environmentId: scope.environmentId,
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "press-target-client",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: {},
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const callAct = (args: Record<string, unknown>) =>
      toolkit.handle("preview_act", args as never).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((rows) => rows.at(-1)!.result),
      );

    for (const target of [{ selector: "#btn" }, { locator: "text=Submit" }, { x: 10, y: 20 }]) {
      const rejected = yield* callAct({ action: "press", key: "Enter", ...target }).pipe(
        Effect.flip,
      );
      expect(rejected).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("press does not accept"),
      });
    }
    expect(requests).toHaveLength(0);

    yield* callAct({ action: "press", key: "Enter", timeoutMs: 2_500 });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.timeoutMs).toBe(2_500);
  }).pipe(Effect.provide(previewLayer)),
);

it("refills a truncated ARIA tree near the 20 KB ceiling instead of leaving it halved", () => {
  const lines = Array.from(
    { length: 450 },
    (_, i) => `- button "Action ${i}" [ref=hobotnica-snapshot-e${i}]`,
  );
  const accessibilityTree = lines.join("\n");
  expect(accessibilityTree.length).toBeGreaterThan(19_500);
  const bounded = PreviewSnapshotBounds.boundSnapshotMetadata({
    url: "http://example.test",
    title: "Example",
    visibleText: "Hello",
    accessibilityTree,
    consoleEntries: [],
    networkEntries: [],
    actionTimeline: [],
  });
  expect(Buffer.byteLength(bounded.text, "utf8")).toBeLessThanOrEqual(
    PreviewSnapshotBounds.MAX_SNAPSHOT_TEXT_BYTES,
  );
  const tree = bounded.value.accessibilityTree as string;
  // Without binary-search refill, halveToFloor cuts a ~20k tree in half (~10k).
  expect(tree.length).toBeGreaterThan(16_000);
  expect(tree.endsWith("…")).toBe(true);
});
