import {
  BrowserNavigationTarget,
  OrchestratorMcpFailure,
  ToolActivityIcon,
  PreviewAutomationActInput,
  PreviewAutomationDialogInput,
  PreviewAutomationError,
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
  PreviewAutomationResizeInput,
  PreviewAutomationResizeResult,
  PreviewAutomationSelectResult,
  PreviewAutomationSetColorSchemeInput,
  PreviewAutomationSetColorSchemeResult,
  PreviewAutomationSnapshot,
  PreviewAutomationSnapshotMetadata,
  PreviewAutomationSnapshotInput,
  PreviewAutomationStatus,
  PreviewAutomationTabTargetInput,
  PreviewAutomationWaitForInput,
  PreviewTabId,
} from "@hobotnica/contracts";
import * as Struct from "effect/Struct";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PreviewManager from "../../../preview/Manager.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  PreviewAutomationBroker.PreviewAutomationBroker,
];

const PreviewToolFailure = Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]);

const presentationFields = { toolIcon: Schema.optional(ToolActivityIcon) };

const actionFields = {
  ...presentationFields,
  pageUrl: Schema.optional(Schema.String),
  newPopupTabId: PreviewAutomationTabTargetInput.fields.tabId,
  // Bounded preview_snapshot metadata, present when the call asked for `snapshot`.
  snapshot: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  // Set instead of `snapshot` when the action succeeded but its follow-up snapshot failed.
  snapshotError: Schema.optional(Schema.String),
};
const PreviewActionResult = Schema.Struct(actionFields);

const browserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutPreview) as T;

const safeBrowserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutPreview) as T;

const readonlyBrowserTool = <T extends Tool.Any>(tool: T): T =>
  safeBrowserTool(tool).annotate(Tool.Readonly, true).annotate(Tool.Idempotent, true) as T;

const PreviewStatusTool = Tool.make("preview_status", {
  description:
    "List tabs and login profiles. Act on yours or unclaimed tabs without human control.",
  parameters: PreviewAutomationTabTargetInput,
  success: PreviewAutomationStatus,
  failure: PreviewToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Get preview status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutPreview);

const [WebsiteTarget, EnvironmentPort] = BrowserNavigationTarget.members;
const EnvironmentPortTarget = EnvironmentPort.mapFields((fields) => ({
  ...fields,
  port: fields.port.annotate({ description: "Dev port." }),
  path: fields.path.annotate({ description: "Path, query, and fragment." }),
}));
const WebsiteNavigationTarget = WebsiteTarget.mapFields((fields) => ({
  ...fields,
  url: fields.url.annotate({ description: "HTTP(S) or bare host." }),
}));

const PreviewOpenTool = browserTool(
  Tool.make("preview_open", {
    description:
      "Open a preview. Parallel subagents need reuseExistingTab=false and their own tabId.",
    parameters: PreviewAutomationOpenInput.mapFields(
      (fields) => ({
        ...fields,
        // `url` already covers websites.
        target: Schema.optional(EnvironmentPortTarget),
        url: fields.url.annotate({
          description: "HTTP(S), bare host, or omit.",
        }),
        open: fields.open.annotate({
          description: "True shows. Default: user setting.",
        }),
        reuseExistingTab: fields.reuseExistingTab.annotate({
          description: "Default true. False opens a tab.",
        }),
        profileId: fields.profileId.annotate({
          description: "Profile from preview_status.",
        }),
      }),
      { unsafePreserveChecks: true },
    ),
    success: PreviewAutomationStatus,
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Open browser preview")
    .annotate(Tool.Destructive, false),
);

const PreviewDialogTool = browserTool(
  Tool.make("preview_dialog", {
    description: "Resolve a dialog on your or an unclaimed tab. Accept prompts with promptText.",
    parameters: PreviewAutomationDialogInput,
    success: PreviewAutomationStatus,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Resolve browser dialog"),
);

const PreviewNavigateTool = safeBrowserTool(
  Tool.make("preview_navigate", {
    description:
      "Navigate a tab. Exactly one of website `url` or dev-server `target:{kind:'environment-port',port}`.",
    parameters: PreviewAutomationNavigateInput.mapFields(
      (fields) => ({
        ...fields,
        url: fields.url.annotate({
          description: "HTTP(S) or bare host.",
        }),
        target: Schema.optional(Schema.Union([WebsiteNavigationTarget, EnvironmentPortTarget])),
        readiness: fields.readiness.annotate({ description: "Default load. none returns now." }),
      }),
      { unsafePreserveChecks: true },
    ),
    success: PreviewAutomationStatus,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Navigate browser preview"),
);

// Not read-only: save=true writes the screenshot to disk.
export const PreviewSnapshotTool = safeBrowserTool(
  Tool.make("preview_snapshot", {
    description:
      "Inspect page/diagnostics, including user tabs. Default sections: accessibilityTree, consoleEntries, networkEntries (+actionTimeline on sinceLastSnapshot, +visibleText when scoped); pass sections to override. Use refs as locator='aria-ref=<ref>' (expire on navigation/snapshot/handoff). includeBoxes adds boxes. Use save=true and embed ![alt](screenshotPath).",
    parameters: Schema.Struct({
      ...PreviewAutomationTabTargetInput.fields,
      ...Struct.omit(PreviewAutomationSnapshotInput.fields, ["fullScreenshot", "pixelsRequired"]),
      includeImage: Schema.optional(
        Schema.Boolean.annotate({
          description: "True includes PNG.",
        }),
      ),
      save: Schema.optional(
        Schema.Boolean.annotate({
          description: "Save PNG; fullPage captures scrolling content.",
        }),
      ),
    }).check(
      Schema.makeFilter(
        ({ selector, locator }) =>
          selector === undefined ||
          locator === undefined ||
          "Pass at most one selector or locator.",
      ),
    ),
    success: Schema.Union([PreviewAutomationSnapshot, PreviewAutomationSnapshotMetadata]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Inspect browser page"),
);

const PreviewActTool = browserTool(
  Tool.make("preview_act", {
    description:
      "Act using snapshot `locator='aria-ref=<ref>'` or paired x/y. Default `timeoutMs=15000`. Click: button, clickCount 1–3. Fill replaces a control value. Type sends keys; clear=true replaces. Hover for menus/tooltips. Select native options by value/label; click custom dropdown then option. Drag source to target. Upload absolute paths via preview_status picker ([] cancels) or file input locator. Press one key with modifiers; click to focus. Scroll tab/container; +deltaY down, +deltaX right.",
    parameters: PreviewAutomationActInput,
    success: Schema.Union([
      Schema.Struct({ ...PreviewAutomationSelectResult.fields, ...actionFields }),
      PreviewActionResult,
    ]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Act in preview page"),
);

/** Wrap non-objects: MCP requires object structuredContent, and Claude Code rejects invalid results entirely. */
export const PreviewEvaluateResult = Schema.Struct({
  ...presentationFields,
  value: Schema.Unknown.annotate({
    description: "The JSON-serializable value the expression produced, or null.",
  }),
});

const PreviewEvaluateTool = browserTool(
  Tool.make("preview_evaluate", {
    description:
      "Run JS on your/unclaimed tab, returning `{value}` up to 64 KB. Write only on request. For user-driven tabs use `preview_snapshot`. Show results via `html_render`.",
    parameters: PreviewAutomationEvaluateInput,
    success: PreviewEvaluateResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Evaluate JavaScript in preview"),
);

const PreviewWaitForTool = readonlyBrowserTool(
  Tool.make("preview_wait_for", {
    description: "Wait for all given locator, selector, text, and URL matches.",
    parameters: PreviewAutomationWaitForInput,
    success: PreviewActionResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Wait for preview page condition"),
);

const PreviewConfigureTool = safeBrowserTool(
  Tool.make("preview_configure", {
    description:
      "Set viewport mode (fill, freeform with width/height, or preset with preset/orientation) or colorScheme (dark, light, system).",
    parameters: Schema.Struct({
      ...PreviewAutomationResizeInput.fields,
      mode: Schema.optional(PreviewAutomationResizeInput.fields.mode),
      preset: Schema.optional(Schema.String),
      colorScheme: Schema.optional(PreviewAutomationSetColorSchemeInput.fields.colorScheme),
    }),
    success: Schema.Union([
      Schema.Struct({ ...PreviewAutomationResizeResult.fields, ...presentationFields }),
      Schema.Struct({ ...PreviewAutomationSetColorSchemeResult.fields, ...presentationFields }),
    ]),
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Configure preview")
    .annotate(Tool.Idempotent, true),
);

const PreviewCloseTool = Tool.make("hobotnica_preview_close", {
  description: "Close a thread-owned preview tab, including your own check tab when done.",
  parameters: Schema.Struct({ tabId: PreviewTabId }),
  success: Schema.Struct({}),
  failure: PreviewToolFailure,
  failureMode: "return",
  dependencies: [...dependencies, PreviewManager.PreviewManager],
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutPreview);

export const PreviewStandardToolkit = Toolkit.make(
  PreviewDialogTool,
  PreviewStatusTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewConfigureTool,
  PreviewActTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewCloseTool,
);

export const PreviewSnapshotToolkit = Toolkit.make(PreviewSnapshotTool);

/** Every preview tool. preview_snapshot registers apart because it can answer with an image. */
export const PreviewToolkit = Toolkit.merge(PreviewStandardToolkit, PreviewSnapshotToolkit);
