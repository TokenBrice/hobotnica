import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  PreviewAutomationActInputs,
  PreviewAutomationResizeInput,
  PreviewViewportPresetId,
  PREVIEW_VIEWPORT_PRESET_IDS,
  OrchestratorMcpFailure,
  type ToolActivityIcon,
  type PreviewAutomationFollowUpSnapshot,
  type PreviewAutomationOperation,
  type PreviewAutomationOpenInput,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSetColorSchemeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotInput,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationStatus,
  type PreviewTabId,
} from "@hobotnica/contracts";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { boundSnapshotMetadata, type SnapshotMetadata } from "../../previewSnapshotBounds.ts";
import { unavailable } from "../../threadAccess.ts";
import * as PreviewManager from "../../../preview/Manager.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit, PreviewToolkit } from "./tools.ts";

/** Whether a preview the agent
 * said nothing about surfaces is the user's `browserAutoShowFloatingPreview`
 * preference, which is desktop-local and unreadable from here — filling in
 * `true` would silently override it for every `preview_open`.
 */
function normalizePreviewOpenInput(input: PreviewAutomationOpenInput): PreviewAutomationOpenInput {
  const open = input.open ?? input.show;
  return {
    ...input,
    ...(open === undefined ? {} : { open, show: open }),
    reuseExistingTab: input.reuseExistingTab ?? true,
  };
}

const invoke = Effect.fn("PreviewToolkit.invoke")(function* <A>(
  operation: PreviewAutomationOperation,
  input: unknown,
  timeoutMs?: number,
  tabId?: PreviewTabId,
): Effect.fn.Return<
  { result: A; toolIcon?: ToolActivityIcon },
  import("@hobotnica/contracts").PreviewAutomationError,
  McpInvocationContext.McpInvocationContext | PreviewAutomationBroker.PreviewAutomationBroker
> {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const result = yield* broker.invoke<A>({
    scope,
    operation,
    input,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(tabId === undefined ? {} : { tabId }),
  });
  if (["status", "open", "navigate", "snapshot"].includes(operation)) return { result };
  const pageUrl =
    result && typeof result === "object" && "pageUrl" in result ? result.pageUrl : undefined;
  return {
    result,
    ...(typeof pageUrl === "string" && /^https?:\/\//i.test(pageUrl) && pageUrl.length <= 4096
      ? { toolIcon: { _tag: "website" as const, pageUrl } }
      : {}),
  };
});

const invokeTargeted = <A extends object>(
  operation: PreviewAutomationOperation,
  input: {
    readonly tabId?: PreviewTabId | undefined;
    readonly [key: string]: unknown;
  },
  timeoutMs?: number,
) => {
  const { tabId, ...operationInput } = input;
  return invoke<A>(operation, operationInput, timeoutMs, tabId).pipe(
    Effect.map(({ result, toolIcon }) => ({
      ...result,
      ...(toolIcon ? { toolIcon } : {}),
    })),
  );
};

const defaultSnapshotSections = (input: {
  readonly sinceLastSnapshot?: boolean | undefined;
  readonly locator?: string | undefined;
  readonly selector?: string | undefined;
}): NonNullable<PreviewAutomationSnapshotInput["sections"]> => [
  ...(input.locator !== undefined || input.selector !== undefined
    ? (["visibleText"] as const)
    : []),
  "accessibilityTree",
  "consoleEntries",
  "networkEntries",
  ...(input.sinceLastSnapshot === true ? (["actionTimeline"] as const) : []),
];

// The follow-up is text only: an image in an action's result would be replayed on later turns.
const withFollowUpSnapshot = <A extends object>(
  input: A,
  snapshot: PreviewAutomationFollowUpSnapshot | undefined,
): A => {
  if (snapshot === undefined) return input;
  const options = snapshot === true ? {} : snapshot;
  const followUp: PreviewAutomationSnapshotInput = {
    ...options,
    sections: options.sections ?? defaultSnapshotSections(options),
    pixelsRequired: false,
  };
  return { ...input, snapshot: followUp };
};

const boundFollowUpSnapshot = <A extends object>(result: A): A => {
  if (!("snapshot" in result) || typeof result.snapshot !== "object" || result.snapshot === null)
    return result;
  const bounded = boundSnapshotMetadata(result.snapshot as SnapshotMetadata);
  return {
    ...result,
    snapshot:
      bounded.omitted.length === 0 ? bounded.value : { ...bounded.value, omitted: bounded.omitted },
  };
};

const decodeActInput = Record.map(PreviewAutomationActInputs, (schema) =>
  Schema.decodeUnknownEffect(schema),
);

const isViewportPreset = Schema.is(PreviewViewportPresetId);
const decodeViewportResize = Schema.decodeUnknownEffect(PreviewAutomationResizeInput);

const takeSnapshot = (
  input:
    | (PreviewAutomationSnapshotInput & {
        readonly tabId?: PreviewTabId | undefined;
        readonly includeImage?: boolean | undefined;
        readonly save?: boolean | undefined;
      })
    | undefined,
) => {
  const { includeImage, save, ...operationInput } = input ?? {};
  const sections = operationInput.sections ?? defaultSnapshotSections(operationInput);
  // The saved file is for people, so it keeps the resolution the agent's image is capped below.
  return invokeTargeted<PreviewAutomationSnapshot | PreviewAutomationSnapshotMetadata>("snapshot", {
    ...operationInput,
    sections,
    ...(save === true ? { fullScreenshot: true } : {}),
    ...(includeImage === true || save === true ? {} : { pixelsRequired: false }),
  });
};

const handlers = {
  preview_dialog: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("dialog", input),
  ),
  preview_status: McpToolAccess.readsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("status", input ?? {}),
  ),
  // Models often pass a dev server as both `url` and `target`; the target knows the environment.
  preview_open: McpToolAccess.actsAsCaller(({ target, url, ...input }) =>
    invokeTargeted<PreviewAutomationStatus>(
      "open",
      normalizePreviewOpenInput(target === undefined ? { ...input, url } : { ...input, target }),
    ),
  ),
  preview_navigate: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("navigate", input, input.timeoutMs),
  ),
  preview_configure: McpToolAccess.actsAsCaller(({ colorScheme, ...input }) =>
    Effect.gen(function* () {
      const invalid = (message: string) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message });
      if (colorScheme !== undefined) {
        const { mode, preset, width, height, orientation, timeoutMs, ...target } = input;
        if (
          [mode, preset, width, height, orientation, timeoutMs].some((value) => value !== undefined)
        ) {
          return yield* invalid("Pass colorScheme or viewport settings in one call.");
        }
        return yield* invokeTargeted<PreviewAutomationSetColorSchemeResult>("setColorScheme", {
          ...target,
          colorScheme,
        });
      }
      if (input.preset !== undefined && !isViewportPreset(input.preset)) {
        return yield* invalid(`Valid presets: ${PREVIEW_VIEWPORT_PRESET_IDS.join(", ")}.`);
      }
      const viewport = yield* decodeViewportResize(input).pipe(
        Effect.mapError((error) => invalid(error.message)),
      );
      return yield* invokeTargeted<PreviewAutomationResizeResult>(
        "resize",
        viewport,
        viewport.timeoutMs,
      );
    }),
  ),
  // Saving writes a file, so it needs a live caller that may write.
  preview_snapshot: McpToolAccess.either(
    (input) => input?.save === true,
    McpToolAccess.actsAsCaller(takeSnapshot),
    McpToolAccess.readsAsCaller(takeSnapshot),
  ),
  preview_act: McpToolAccess.actsAsCaller(({ action, snapshot, ...input }) => {
    // Decoding the flat input would discard modifiers unsupported by the selected action.
    if (
      input.modifiers !== undefined &&
      !("modifiers" in PreviewAutomationActInputs[action].fields)
    ) {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `${action} does not take modifiers. Only press does.`,
        }),
      );
    }
    if (
      action === "press" &&
      (input.locator !== undefined ||
        input.selector !== undefined ||
        input.x !== undefined ||
        input.y !== undefined)
    ) {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "press does not accept locator, selector, x, or y. Click or focus the target first, then press.",
        }),
      );
    }
    return decodeActInput[action](input).pipe(
      Effect.mapError(
        (cause) => new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
      ),
      Effect.flatMap((decoded) =>
        invokeTargeted<object>(
          action,
          withFollowUpSnapshot(decoded, snapshot),
          "timeoutMs" in decoded ? decoded.timeoutMs : input.timeoutMs,
        ),
      ),
      Effect.map(boundFollowUpSnapshot),
    );
  }),
  preview_evaluate: McpToolAccess.actsAsCaller(({ tabId, ...input }) =>
    invoke<unknown>("evaluate", input, undefined, tabId).pipe(
      Effect.map(({ result, toolIcon }) => ({
        value: result ?? null,
        ...(toolIcon ? { toolIcon } : {}),
      })),
    ),
  ),
  preview_wait_for: McpToolAccess.readsAsCaller(({ snapshot, ...input }) =>
    invokeTargeted<object>("waitFor", withFollowUpSnapshot(input, snapshot), input.timeoutMs).pipe(
      Effect.map(boundFollowUpSnapshot),
    ),
  ),
  hobotnica_preview_close: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const manager = yield* PreviewManager.PreviewManager;
      const threadId = scope.thread.threadId;
      const { sessions } = yield* manager.list({ threadId });
      if (sessions.some(({ tabId, runtime }) => tabId === input.tabId && runtime === "server")) {
        const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
        yield* broker.invoke({ scope, operation: "close", input: {}, tabId: input.tabId });
      } else {
        yield* manager.close({ threadId, tabId: input.tabId }).pipe(Effect.mapError(unavailable));
      }
      return {};
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof PreviewToolkit.tools>;

const { preview_snapshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(PreviewStandardToolkit, standardHandlers);

export const layerSnapshot = McpToolAccess.toLayer(PreviewSnapshotToolkit, {
  preview_snapshot,
});
