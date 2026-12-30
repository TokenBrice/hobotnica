import { OrchestratorMcpFailure } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit, type HtmlToolkit } from "./tools.ts";

const INVALID_PAGE_ERRORS = new Set([
  "HtmlRenderFileError",
  "HtmlRenderFileNotFoundError",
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

const pageSource = Effect.fn("HtmlToolkit.pageSource")(function* (input: {
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}) {
  const { path } = input;
  // Some callers fill the unused inline field with whitespace beside a path.
  const html = input.html?.trim() ? input.html : undefined;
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
  if (limits.runtimeMode === "full-access") return source satisfies HtmlRender.HtmlRenderSource;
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
  return { ...source, localImageRoot } satisfies HtmlRender.HtmlRenderSource;
});

interface PreviewInput {
  readonly path?: string | undefined;
  readonly html?: string | undefined;
  readonly width?: number | undefined;
  readonly appearance?: "dark" | "light" | undefined;
  readonly save?: boolean | undefined;
}

// Local-file access limits this host browser to Hobotnica-launched agents.
const previewHtml = Effect.fn("HtmlToolkit.preview")(function* (input: PreviewInput) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "html_preview");
  const htmlRender = yield* HtmlRender.HtmlRender;
  const source = yield* pageSource(input);
  const { png, ...preview } = yield* htmlRender
    .preview({
      ...source,
      threadId: thread.threadId,
      width: input.width,
      appearance: input.appearance,
    })
    .pipe(Effect.mapError(toFailure));
  return {
    ...preview,
    screenshot: {
      mimeType: "image/png" as const,
      data: png,
      width: preview.width,
      height: preview.capturedHeight,
    },
  };
});

const handlers = {
  // Saving writes a PNG to disk, so it needs a live caller with write access; a look does not.
  html_preview: McpToolAccess.either(
    (input: PreviewInput) => input.save === true,
    McpToolAccess.actsAsCaller(previewHtml),
    McpToolAccess.readsAsCaller(previewHtml),
  ),
  // Writes only the caller's own reply attachment, never the checkout, so read-only runs may call it.
  html_render: McpToolAccess.reportsAsCaller((input) =>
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
