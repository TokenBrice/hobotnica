import { HTML_RENDER_LAYOUT_GUIDE, HTML_RENDER_THEME_GUIDE } from "@hobotnica/shared/htmlRender";
import { OrchestratorMcpFailure } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit, type HtmlToolkit } from "./tools.ts";

const INVALID_PAGE_ERRORS = new Set([
  "HtmlRenderFileError",
  "HtmlRenderFileTooLargeError",
  "HtmlRenderImagesNotFoundError",
  "HtmlRenderImageTooLargeError",
  "HtmlRenderPageTooLargeError",
  "HtmlRenderViewportHeightError",
]);

const toFailure = (error: { readonly _tag: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "HtmlRenderLocalImageAccessError"
        ? "capability_denied"
        : INVALID_PAGE_ERRORS.has(error._tag)
          ? "invalid_request"
          : "orchestration_error",
    message: error.message,
  });

// The server reads the file for the caller, so only a thread that reads files without asking may
// pass a path; a supervised thread passes the HTML its provider already let it read.
const pageSource = Effect.fn("HtmlToolkit.pageSource")(function* (input: {
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}) {
  const { html, path } = input;
  const source =
    html !== undefined && path === undefined
      ? { html }
      : path !== undefined && html === undefined
        ? { path }
        : null;
  if (source === null) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass exactly one of html or path.",
    });
  }
  const { caller, limits, scope, threads } = yield* loadCaller();
  const fullAccess =
    limits.runtimeMode === "full-access" &&
    (scope.runtimeModeCeiling ?? "full-access") === "full-access";
  if (source.html !== undefined) {
    if (fullAccess) return source satisfies HtmlRender.HtmlRenderSource;
    // Resolve the active provider's checkout only when the renderer finds local image references.
    const localImageRoot =
      caller === undefined
        ? Effect.succeed(null)
        : Effect.suspend(() =>
            threads.getThreadRecords(caller.id, ["providerThreads", "providerSessions"]),
          ).pipe(
            Effect.map(({ thread, providerThreads, providerSessions }) => {
              const active = providerThreads.find(
                (provider) =>
                  provider.id === thread.activeProviderThreadId &&
                  provider.appThreadId === thread.id &&
                  provider.providerInstanceId === scope.thread?.providerInstanceId,
              );
              return (
                providerSessions.find((session) => session.id === active?.providerSessionId)?.cwd ??
                null
              );
            }),
            Effect.orElseSucceed(() => null),
          );
    return { html: source.html, localImageRoot } satisfies HtmlRender.HtmlRenderSource;
  }
  if (!fullAccess) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Pass html instead of path: only full-access threads may pass a path.",
    });
  }
  return source satisfies HtmlRender.HtmlRenderSource;
});

const handlers = {
  // Local-file access limits this host browser to T3-launched agents.
  html_preview: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const { png, ...preview } = yield* htmlRender
        .preview({ ...source, width: input.width, appearance: input.appearance })
        .pipe(Effect.mapError(toFailure));
      return {
        ...preview,
        themeReference:
          `${HTML_RENDER_LAYOUT_GUIDE} ${HTML_RENDER_THEME_GUIDE} ` +
          'Choices: data-hbt-choice="<id>" (optional data-hbt-label) or window.hobotnicaBoard.setSelection({items:[{id,state:"pick"|"reject"}]}).',
        screenshot: {
          mimeType: "image/png" as const,
          data: png,
          width: preview.width,
          height: preview.capturedHeight,
        },
      };
    }),
  ),
  html_render: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "html_render");
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const reference = yield* htmlRender
        .publish({ ...source, threadId: thread.threadId, title: input.title, height: input.height })
        .pipe(Effect.mapError(toFailure));
      return {
        htmlRender: reference,
        message:
          "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HtmlToolkit.tools>;

export const layerPreview = McpToolAccess.toLayer(HtmlPreviewToolkit, {
  html_preview: handlers.html_preview,
});

export const layerRender = McpToolAccess.toLayer(HtmlRenderToolkit, {
  html_render: handlers.html_render,
});
