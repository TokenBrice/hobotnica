import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { AiError, McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { OrchestratorMcpFailure, PreviewAutomationError, ThreadId } from "@hobotnica/contracts";

import packageJson from "../../package.json" with { type: "json" };
import { browserArtifactThreadDirectoryName } from "../assets/browserArtifactPaths.ts";
import * as ServerConfig from "../config.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { decodeAsAdvertised, parameterValidationMessage } from "./mcpArgumentGuard.ts";
import { layerMcpAuthMiddleware, MCP_MAX_BODY_BYTES, mcpProtocols } from "./mcpAuthMiddleware.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import {
  boundSnapshotMetadata,
  cutText,
  encodeJsonText,
  htmlPreviewSlug,
  MAX_SNAPSHOT_IDENTIFIER_CHARS,
  screenshotSiteSlug,
  type SnapshotMetadata,
} from "./previewSnapshotBounds.ts";
import { HTML_RENDER_TOOL_NAME } from "@hobotnica/shared/htmlRender";
import { MCP_SERVER_DISPLAY_NAME } from "@hobotnica/shared/mcpIdentity";
import { compactHobotnicaMcpToolOutput } from "@hobotnica/shared/toolOutput";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as ProjectFileLoader from "../project/ProjectFileLoader.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import * as AttachmentHandlers from "./toolkits/attachment/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as PreviewHandlers from "./toolkits/preview/handlers.ts";
import {
  PreviewSnapshotTool,
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
} from "./toolkits/preview/tools.ts";
import * as WorktreeHandlers from "./toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";
import * as PullRequestMcpService from "./PullRequestMcpService.ts";
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import * as ToolSearchHandlers from "./toolkits/toolSearch/handlers.ts";
import { ToolCallTool, ToolCallToolkit, ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import * as IssuesHandlers from "./toolkits/issues/handlers.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import * as HtmlHandlers from "./toolkits/html/handlers.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import * as MessageHandlers from "./toolkits/message/handlers.ts";
import { HtmlPreviewTool, HtmlPreviewToolkit, HtmlRenderToolkit } from "./toolkits/html/tools.ts";
import { MCP_HTTP_PATH } from "../httpCors.ts";
import { routineSpan } from "@hobotnica/shared/observability";

export class PreviewScreenshotSaveError extends Schema.TaggedError<PreviewScreenshotSaveError>()(
  "PreviewScreenshotSaveError",
  { screenshotPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not save preview screenshot to ${this.screenshotPath}.`;
  }
}

/** Names the file `<kind>-<slug>-<time>-<random>.png` in the thread's browser artifacts folder. */
const saveScreenshot = Effect.fn("McpHttpServer.saveScreenshot")(function* (
  threadId: ThreadId,
  kind: "browser-screenshot" | "html-preview",
  slug: string,
  data: Uint8Array,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const millis = yield* Clock.currentTimeMillis;
  const random = yield* SecureRandom.SecureRandom;
  const unique = (yield* random.uuidV4()).slice(0, 8);
  const fileName = `${kind}-${slug}-${millis.toString(36)}-${unique}.png`;
  const directoryName = browserArtifactThreadDirectoryName(threadId);
  const screenshotPath = path.join(config.browserArtifactsDir, directoryName, fileName);
  const saveError = (cause: unknown) => new PreviewScreenshotSaveError({ screenshotPath, cause });
  const directory = yield* Effect.gen(function* () {
    yield* fileSystem.makeDirectory(config.browserArtifactsDir, { recursive: true });
    const [parent, base] = yield* Effect.all([
      fileSystem.realPath(path.dirname(config.browserArtifactsDir)),
      fileSystem.realPath(config.browserArtifactsDir),
    ]);
    if (base !== path.join(parent, path.basename(config.browserArtifactsDir))) return null;
    const directory = path.join(base, directoryName);
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    return (yield* fileSystem.realPath(directory)) === directory ? directory : null;
  }).pipe(Effect.mapError(saveError));
  if (directory === null) {
    return yield* saveError(new Error("Screenshot directory contains a symbolic link."));
  }
  yield* fileSystem
    .writeFile(path.join(directory, fileName), data, { flag: "wx" })
    .pipe(Effect.mapError(saveError));
  return screenshotPath;
});

const isPreviewAutomationError = Schema.is(PreviewAutomationError);
const isPreviewScreenshotSaveError = Schema.is(PreviewScreenshotSaveError);

/** The caller gets a generic tool error for a defect, so its details only reach the log. */
const logDefects = (toolName: string, cause: Cause.Cause<unknown>) =>
  cause.reasons.some(Cause.isDieReason)
    ? Effect.logError(`${toolName} hit an unexpected defect`, cause)
    : Effect.void;

/** `McpServer.registerToolkit` builds this for every other tool; image tools register by hand. */
const imageToolDescriptor = (tool: Tool.Any) => ({
  tool: new McpSchema.Tool({
    name: tool.name,
    description: Tool.getDescription(tool),
    inputSchema: advertisedJsonSchema(tool),
    annotations: {
      ...Context.getOption(tool.annotations, Tool.Title).pipe(
        Option.map((title) => ({ title })),
        Option.getOrUndefined,
      ),
      readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
      destructiveHint: Context.get(tool.annotations, Tool.Destructive),
      idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
      openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
    },
  }),
  annotations: tool.annotations,
});

/** The error result, and the log line, of an image tool that failed. */
const imageToolFailureResult = Effect.fnUntraced(function* <E>(
  cause: Cause.Cause<E>,
  tool: {
    readonly label: string;
    readonly operation: string;
    readonly fallbackTag: string;
    /** Set only for failures whose message is safe to show: others may quote page output. */
    readonly describe: (error: E) => string | undefined;
    readonly text: (message: string | undefined, errorTag: string) => string;
  },
) {
  if (Cause.hasInterrupts(cause)) {
    return yield* Effect.failCause(cause).pipe(Effect.orDie);
  }
  const firstFailure = cause.reasons.find(Cause.isFailReason);
  const error: unknown = firstFailure?.error;
  const errorTag =
    typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
      ? error._tag
      : tool.fallbackTag;
  const message = firstFailure === undefined ? undefined : tool.describe(firstFailure.error);
  const failureCount = cause.reasons.length;
  yield* Effect.logWarning(`${tool.label} failed`, {
    operation: tool.operation,
    errorTag,
    failureCount,
  });
  yield* logDefects(tool.label, cause);
  return new McpSchema.CallToolResult({
    isError: true,
    structuredContent: {
      error: {
        _tag: errorTag,
        operation: tool.operation,
        failureCount,
        ...(message === undefined ? {} : { message }),
      },
    },
    // Some clients show only the text content and others only structuredContent, so both carry it.
    content: [{ type: "text", text: tool.text(message, errorTag) }],
  });
});

const previewSnapshotFailure = Effect.fn("previewSnapshotFailure")(function <E>(
  cause: Cause.Cause<E>,
) {
  return imageToolFailureResult(cause, {
    label: "preview snapshot",
    operation: "snapshot",
    fallbackTag: "PreviewSnapshotError",
    // Preview errors contain server-authored recovery guidance, never page output.
    describe: (error) =>
      isPreviewAutomationError(error) ||
      isPreviewScreenshotSaveError(error) ||
      isOrchestratorMcpFailure(error)
        ? error.message
        : parameterValidationMessage(error),
    text: (message, errorTag) => `Preview snapshot failed: ${message ?? `${errorTag}.`}`,
  });
});

const registerPreviewSnapshot = Effect.fn("McpHttpServer.registerPreviewSnapshot")(function* () {
  const server = yield* McpServer.McpServer;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const saveServices = yield* Effect.context<
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  >();
  const built = yield* decodeAsAdvertised(PreviewSnapshotToolkit);
  const tool = PreviewSnapshotTool;
  yield* server.addTool({
    ...imageToolDescriptor(tool),
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return built.handle("preview_snapshot", payload).pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(PreviewAutomationBroker.PreviewAutomationBroker, broker),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.flatMap(({ encodedResult }) =>
            Effect.gen(function* () {
              const snapshot = encodedResult as SnapshotMetadata & {
                readonly url: string;
                readonly screenshot: {
                  readonly mimeType?: "image/png";
                  readonly data?: string;
                  readonly width: number;
                  readonly height: number;
                };
                readonly fullScreenshot?: { readonly data: string };
              };
              const { screenshot, fullScreenshot, ...page } = snapshot;
              const includeImage = payload?.includeImage === true;
              const needsPixels = payload?.save === true || includeImage;
              if (needsPixels && (screenshot.mimeType !== "image/png" || !screenshot.data)) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Preview snapshot did not contain requested PNG pixels.",
                });
              }
              const png =
                needsPixels && screenshot.data
                  ? new Uint8Array(Buffer.from(screenshot.data, "base64"))
                  : undefined;
              const screenshotPath =
                payload?.save === true && png && invocation.thread
                  ? yield* saveScreenshot(
                      invocation.thread.threadId,
                      "browser-screenshot",
                      screenshotSiteSlug(snapshot.url),
                      fullScreenshot
                        ? new Uint8Array(Buffer.from(fullScreenshot.data, "base64"))
                        : png,
                    )
                  : undefined;
              // Providers replay images on later requests, and some reject them; include images only when requested.
              const metadata = {
                ...page,
                screenshot: {
                  mimeType: "image/png" as const,
                  width: screenshot.width,
                  height: screenshot.height,
                },
                ...(screenshotPath === undefined ? {} : { screenshotPath }),
              };
              const bounded = boundSnapshotMetadata(metadata);
              return new McpSchema.CallToolResult({
                isError: false,
                structuredContent:
                  bounded.omitted.length === 0
                    ? bounded.value
                    : { ...bounded.value, omitted: bounded.omitted },
                content: [
                  {
                    type: "text",
                    text: encodeJsonText({
                      url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                    }),
                  },
                  { type: "text", text: bounded.text },
                  ...(bounded.omitted.length === 0
                    ? []
                    : [
                        {
                          type: "text" as const,
                          text: `Snapshot text was bounded. Omitted: ${bounded.omitted.join("; ")}.`,
                        },
                      ]),
                  ...(includeImage && png
                    ? [{ type: "image" as const, data: png, mimeType: "image/png" as const }]
                    : []),
                ],
              });
            }),
          ),
          Effect.provide(saveServices),
          Effect.matchCauseEffect({
            onFailure: previewSnapshotFailure,
            onSuccess: Effect.succeed,
          }),
        );
      }),
  });
});

interface ImageToolResult {
  readonly screenshot: {
    readonly mimeType: "image/png";
    readonly data: string;
    readonly width: number;
    readonly height: number;
  };
  readonly [key: string]: unknown;
}

/**
 * `McpServer.toolkit` serializes every result as JSON text, which is the wrong
 * shape for a screenshot: the model needs image content.
 */
const registerImageTool = Effect.fn("McpHttpServer.registerImageTool")(function* <
  T extends Tool.Any,
  E,
  R,
>(
  tool: T,
  handle: (payload: Schema.Json) => Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  provide: (
    effect: Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  ) => Effect.Effect<
    { readonly encodedResult: unknown },
    E,
    McpInvocationContext.McpInvocationContext
  >,
  operation: string,
  failureText: (error: E) => string,
) {
  const server = yield* McpServer.McpServer;
  yield* server.addTool({
    ...imageToolDescriptor(tool),
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return provide(handle(payload)).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.matchCauseEffect({
            onFailure: (cause) =>
              imageToolFailureResult(cause, {
                label: tool.name,
                operation,
                fallbackTag: `${tool.name}Error`,
                describe: failureText,
                text: (message) => message ?? `${tool.name} failed.`,
              }),
            onSuccess: ({ encodedResult }) => {
              const { screenshot, ...rest } = encodedResult as ImageToolResult;
              const metadata = {
                ...rest,
                screenshot: {
                  mimeType: screenshot.mimeType,
                  width: screenshot.width,
                  height: screenshot.height,
                },
              };
              return Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: metadata,
                  content: [
                    { type: "text", text: JSON.stringify(metadata) },
                    {
                      type: "image" as const,
                      data: new Uint8Array(Buffer.from(screenshot.data, "base64")),
                      mimeType: screenshot.mimeType,
                    },
                  ],
                }),
              );
            },
          }),
        );
      }),
  });
});

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const isInputRequired = Schema.is(McpSchema.InputRequired);

const registerHtmlPreview = Effect.fn("McpHttpServer.registerHtmlPreview")(function* () {
  const htmlRender = yield* HtmlRender.HtmlRender;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const saveServices = yield* Effect.context<
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  >();
  const built = yield* decodeAsAdvertised(HtmlPreviewToolkit);
  yield* registerImageTool(
    HtmlPreviewTool,
    (payload) =>
      built.handle("html_preview", payload).pipe(
        Stream.unwrap,
        Stream.run(Sink.last()),
        Effect.flatMap(Effect.fromOption),
        Effect.flatMap((result) =>
          Effect.gen(function* () {
            const save = Predicate.isReadonlyObject(payload) && payload.save === true;
            const thread = (yield* McpInvocationContext.McpInvocationContext).thread;
            const encoded = result.encodedResult as ImageToolResult;
            if (!save || thread === undefined) return result;
            const screenshotPath = yield* saveScreenshot(
              thread.threadId,
              "html-preview",
              htmlPreviewSlug(payload),
              new Uint8Array(Buffer.from(encoded.screenshot.data, "base64")),
            );
            return { ...result, encodedResult: { ...encoded, screenshotPath } };
          }).pipe(Effect.provide(saveServices)),
        ),
      ),
    (effect) =>
      effect.pipe(
        Effect.provideService(HtmlRender.HtmlRender, htmlRender),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "preview",

    (error) =>
      isOrchestratorMcpFailure(error) ||
      AiError.isAiError(error) ||
      isPreviewScreenshotSaveError(error)
        ? error.message
        : "HTML preview failed.",
  );
});

/**
 * ACP runtimes and Code Mode wrappers can drop or replace structured MCP tool results on
 * completion. Recording each thread-scoped call's compact result before returning lets adapters
 * recover sent messages, IDs, counts, and error flags without depending on output passthrough.
 */
const withToolResultCapture = Effect.fn("McpHttpServer.withToolResultCapture")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  if (Option.isNone(mcpSessions)) {
    return yield* registration;
  }
  const capturingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const toolName = options.tool.name;
      // html_render tracks its own path/hash recovery with publish cleanup in HtmlRender.
      if (toolName === HTML_RENDER_TOOL_NAME) {
        return server.addTool(options);
      }
      return server.addTool({
        ...options,
        // Untraced: withToolSpans already opens a span per tool call.
        handle: Effect.fnUntraced(function* (payload) {
          const scopeOption = yield* Effect.serviceOption(
            McpInvocationContext.McpInvocationContext,
          );
          const thread = Option.getOrUndefined(scopeOption)?.thread;
          const epoch =
            thread === undefined
              ? undefined
              : yield* mcpSessions.value.toolResultEpoch(thread.threadId);
          return yield* options.handle(payload).pipe(
            Effect.onExit((exit) => {
              if (thread === undefined) return Effect.void;
              if (exit._tag === "Success" && isInputRequired(exit.value)) {
                return Effect.void;
              }
              if (exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)) {
                return Effect.void;
              }
              const output =
                exit._tag === "Success"
                  ? compactHobotnicaMcpToolOutput(toolName, exit.value)
                  : { isError: true };
              return output === undefined
                ? Effect.void
                : mcpSessions.value.recordToolResult(thread.threadId, toolName, payload, output, {
                    providerSessionId: thread.providerSessionId,
                    epoch,
                  });
            }),
          );
        }),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, capturingServer));
});

/** Each tool call gets a span named for its tool; arguments stay out, as they carry prompts and IDs. */
const withToolSpans = Effect.fn("McpHttpServer.withToolSpans")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const tracingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const name = options.tool.name;
      return server.addTool({
        ...options,
        // Never the current span: Toolkit.handle annotates that one with the raw arguments.
        handle: (payload) =>
          Effect.useSpan(
            `mcp.tool.${name}`,
            {
              attributes: {
                "rpc.system": "mcp",
                "rpc.method": "tools/call",
                "mcp.tool.name": name,
              },
            },
            () => options.handle(payload),
          ),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, tracingServer));
});

/**
 * A toolkit handler returns its tool's result type, so it cannot answer with a request for the
 * client's input. It leaves one in `McpClientInput` and ends, and that request is the answer.
 */
const withClientInput = Effect.fn("McpHttpServer.withClientInput")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const sessions = Option.getOrUndefined(
    yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions),
  );
  const askingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      return server.addTool({
        ...options,
        handle: Effect.fnUntraced(function* (payload) {
          const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
          const exit = yield* options
            .handle(payload)
            .pipe(
              Effect.provideService(McpClientInput.McpClientInput, { request, sessions }),
              Effect.exit,
            );
          return (yield* Ref.get(request)) ?? (yield* exit);
        }),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, askingServer));
});

/**
 * `McpServer.registerToolkit` advertises the full codec schema; agents get the compact one, and no
 * `outputSchema`: no client reads it, and it was three quarters of the `tools/list` body.
 * Direct tools, including role-specific ones, carry both alwaysLoad flags, so Claude Code
 * and Antigravity load them up front instead of behind ToolSearch or lazy `call_mcp_tool`.
 */
const withAdvertisedSchemas = Effect.fn("McpHttpServer.withAdvertisedSchemas")(function* <
  Tools extends Record<string, Tool.Any>,
  A,
  E,
  R,
>(toolkit: Toolkit.Toolkit<Tools>, registration: Effect.Effect<A, E, R>) {
  const server = yield* McpServer.McpServer;
  const tools: Record<string, Tool.Any> = toolkit.tools;
  const advertisingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const tool = tools[options.tool.name];
      const { outputSchema: _outputSchema, ...advertised } = options.tool;
      const alwaysLoad =
        McpToolExposure.DIRECT_TOOLS.has(advertised.name) ||
        McpToolExposure.CHIEF_OF_STAFF_DIRECT_TOOLS.has(advertised.name);
      return server.addTool(
        tool === undefined
          ? options
          : {
              ...options,
              tool: new McpSchema.Tool({
                ...advertised,
                inputSchema: advertisedJsonSchema(tool),
                ...(alwaysLoad
                  ? {
                      _meta: {
                        ...options.tool._meta,
                        ...McpToolExposure.ALWAYS_LOAD_META,
                      },
                    }
                  : {}),
              }),
            },
      );
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, advertisingServer));
});

/** Hands each call the services its registration was built with; the request's own still win. */
const provideRegistrationServices = <Services>() =>
  McpServer.middleware<{ provides: Services }>()(
    Effect.map(
      Effect.context<Services>(),
      (services) => (effect) =>
        Effect.updateContext(effect, (request: Context.Context<never>) =>
          Context.merge(services, request),
        ),
    ),
  );

/**
 * Tools declare their handler services as request-level dependencies. Those
 * built with the server are provided here; `McpInvocationContext` is left to
 * the transport, whose auth middleware resolves it per request.
 */
export const toolkitRegistration = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) =>
  Layer.effectDiscard(
    withToolResultCapture(
      withToolSpans(
        withClientInput(
          withAdvertisedSchemas(toolkit, McpServer.registerToolkit(decodeAsAdvertised(toolkit))),
        ),
      ),
    ),
  ).pipe(
    Layer.provide(
      provideRegistrationServices<
        Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>
      >().layer,
    ),
    Layer.provide(McpServer.McpServer.layer),
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

const imageToolRegistration = <Tools extends Record<string, Tool.Any>, A, E, R, EX, RX>(
  register: Effect.Effect<A, E, R>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) =>
  Layer.effectDiscard(withToolResultCapture(withToolSpans(register))).pipe(
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

/** The HTML tools without their renderer, so tests can stand one in. */
export const layerHtmlToolkitRegistration = Layer.mergeAll(
  toolkitRegistration(HtmlRenderToolkit, HtmlHandlers.layerRender),
  imageToolRegistration(registerHtmlPreview(), HtmlHandlers.layerPreview),
);

export const layerHtmlToolkit = layerHtmlToolkitRegistration.pipe(Layer.provide(HtmlRender.layer));

const layerPreviewStandardToolkitRegistration = toolkitRegistration(
  PreviewStandardToolkit,
  PreviewHandlers.layerStandard,
);

const layerPreviewSnapshotRegistration = imageToolRegistration(
  registerPreviewSnapshot(),
  PreviewHandlers.layerSnapshot,
);

export const layerPreviewToolkit = Layer.mergeAll(
  layerPreviewStandardToolkitRegistration,
  layerPreviewSnapshotRegistration,
);

export const layerOrchestratorToolkit = toolkitRegistration(
  OrchestratorToolkit,
  OrchestratorHandlers.layer,
).pipe(Layer.provide(OrchestratorMcpService.layer));

export const layerThreadToolkit = toolkitRegistration(ThreadToolkit, ThreadHandlers.layer);

export const layerMessageToolkit = toolkitRegistration(MessageToolkit, MessageHandlers.layer);

const layerWorktreeToolkitRegistration = toolkitRegistration(
  WorktreeToolkit,
  WorktreeHandlers.layer,
).pipe(Layer.provide(WorktreeMcpService.layer));

export const layerProjectRegistration = toolkitRegistration(
  ProjectToolkit,
  ProjectHandlers.layer,
).pipe(Layer.provide(ProjectFileLoader.layer));

export const layerAttachmentToolkit = toolkitRegistration(
  AttachmentToolkit,
  AttachmentHandlers.layer,
);

export const layerPullRequestsToolkit = toolkitRegistration(
  PullRequestsToolkit,
  PullRequestsHandlers.layer,
).pipe(Layer.provide(PullRequestMcpService.layer), Layer.provide(PullRequestWatchService.layer));

const layerIssuesToolkit = toolkitRegistration(IssuesToolkit, IssuesHandlers.layer);

/** Tests lower `maxBodyBytes` so they need not send 16 MiB to reach it. */
export const layerMcpTransport = <RA, RE, RR>(
  registrations: Layer.Layer<RA, RE, RR>,
  { maxBodyBytes = MCP_MAX_BODY_BYTES }: { readonly maxBodyBytes?: number } = {},
) =>
  McpServer.layerHttp({
    name: MCP_SERVER_DISPLAY_NAME,
    version: packageJson.version,
    path: MCP_HTTP_PATH,
    protocols: mcpProtocols,
    allowSessionTermination: true,
    registrations: registrations.pipe(
      // Effect runs only middleware installed outside the visibility gate on list requests.
      Layer.provide(layerToolListing),
      Layer.provide(
        Layer.sync(McpToolAccess.Discovery, (): McpToolAccess.Discovery["Service"] => new Map()),
      ),
    ),
  }).pipe(Layer.provide(layerMcpAuthMiddleware(maxBodyBytes)));

/** Every tool the Hobotnica MCP server advertises. AgentContextBudget.test.ts measures this set. */
export const layerTools = Layer.mergeAll(
  layerPreviewToolkit,
  layerOrchestratorToolkit,
  layerThreadToolkit,
  layerAttachmentToolkit,
  layerProjectRegistration,
  layerWorktreeToolkitRegistration,
  layerPullRequestsToolkit,
  layerIssuesToolkit,
  layerHtmlToolkit,
  layerMessageToolkit,
);

const discoverableTool = (
  discovery: McpToolAccess.Discovery["Service"],
  name: string,
  scope: McpInvocationContext.McpInvocationScope | undefined,
) =>
  scope === undefined ||
  ((scope.issueTracker !== false || !Object.hasOwn(IssuesToolkit.tools, name)) &&
    discovery.get(name)?.(scope) === true);

const layerToolExposure = Layer.effect(
  McpToolExposure.McpToolExposure,
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const discovery = yield* McpToolAccess.Discovery;
    return McpToolExposure.make((scope, profile) =>
      server.tools
        .filter(({ annotations, tool }) => {
          if (!discoverableTool(discovery, tool.name, scope)) return false;
          const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
          return enabledWhen === undefined || enabledWhen(profile);
        })
        .map(({ tool }) => ({
          name: tool.name,
          description: tool.description ?? "",
          parameters: Object.keys(tool.inputSchema.properties ?? {}),
          inputSchema: tool.inputSchema,
        })),
    );
  }),
);

// Calls keep their own access checks. Listing also applies Effect's EnabledWhen on each request.
const layerToolListing = McpServer.visibility(
  Effect.map(McpToolAccess.Discovery, (discovery) => {
    // One set per list request, as each brings its own scope. Effect skips this check for a tool
    // EnabledWhen hides, so a set kept across requests would never drop that tool.
    const proxyLists = new WeakMap<McpInvocationContext.McpInvocationScope, Set<string>>();
    // Untraced: it runs once per tool on every list request.
    return Effect.fnUntraced(function* ({ method, target }: McpServer.MiddlewareOptions) {
      if (method !== "tools/list" && target !== McpToolExposure.TOOL_CALL) return true;
      const scope = Option.getOrUndefined(
        yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      );
      // The proxy exists only for clients that asked for it, called or listed.
      if (method !== "tools/list") return scope?.deferredTools === "deferred-proxy";
      if (!discoverableTool(discovery, target, scope)) return false;
      const exposure = scope?.toolExposure;
      if (exposure?.revoked === true) return false;
      if (scope?.deferredTools === undefined || exposure === undefined)
        return target !== McpToolExposure.TOOL_SEARCH && target !== McpToolExposure.TOOL_CALL;
      const listed = McpToolExposure.isListed(
        target,
        scope.deferredTools,
        exposure.activated,
        McpToolExposure.isChiefOfStaff(scope),
      );
      if (listed && scope.deferredTools === "deferred-proxy") {
        let list = proxyLists.get(scope);
        if (list === undefined) {
          list = new Set();
          proxyLists.set(scope, list);
          exposure.proxyListed = list;
        }
        list.add(target);
      }
      return listed;
    });
  }),
  { global: true },
);

const toolErrorResult = (text: string) =>
  new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text }] });

/** `callTool` needs a session client. A sessionless one gets no elicitation, so approvals fail closed. */
const nestedCallClient = (context: Context.Context<never>) => {
  const client = Context.getOrUndefined(context, McpSchema.McpServerClient);
  if (client !== undefined) return client;
  const request = Context.getOrUndefined(context, McpSchema.McpRequestContext);
  const { elicitation: _elicitation, ...clientCapabilities } = request?.clientCapabilities ?? {};
  const clientInfo = request?.clientInfo ?? {
    name: MCP_SERVER_DISPLAY_NAME,
    version: packageJson.version,
  };
  const protocolVersion = McpProtocol.v2025_06_18.protocolVersion;
  return McpSchema.McpServerClient.of({
    clientId: request?.clientId ?? 0,
    protocolVersion,
    clientCapabilities,
    clientInfo,
    initializePayload: { protocolVersion, capabilities: clientCapabilities, clientInfo },
    getClient: Effect.die("A sessionless MCP request has no client to call back."),
  });
};

/**
 * Runs the named tool through `McpServer.callTool`, so the call passes the same visibility,
 * argument decoding, `McpToolAccess` check, span and result capture as a direct one. It gets a raw
 * registration because `McpServer.toolkit` would turn the target's result, images included, to text.
 */
const isCallToolResult = Schema.is(McpSchema.CallToolResult);

const registerToolCall = Effect.fn("McpHttpServer.registerToolCall")(function* () {
  const server = yield* McpServer.McpServer;
  const built = yield* decodeAsAdvertised(ToolCallToolkit);
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: ToolCallTool.name,
      description: Tool.getDescription(ToolCallTool),
      inputSchema: advertisedJsonSchema(ToolCallTool),
      annotations: {
        readOnlyHint: Context.get(ToolCallTool.annotations, Tool.Readonly),
        destructiveHint: Context.get(ToolCallTool.annotations, Tool.Destructive),
      },
    }),
    annotations: ToolCallTool.annotations,
    // Untraced: `Toolkit.handle` annotates the current span, and each call already has its own.
    handle: Effect.fnUntraced(function* (payload) {
      const context = yield* Effect.context<never>();
      const invocation = Context.getUnsafe(context, McpInvocationContext.McpInvocationContext);
      const call = yield* built.handle("tool_call", payload).pipe(
        Stream.unwrap,
        Stream.run(Sink.last()),
        Effect.flatMap(Effect.fromOption),
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.map(({ result }) => result),
        Effect.catch((error) =>
          Effect.succeed(
            toolErrorResult(
              parameterValidationMessage(error) ??
                (isOrchestratorMcpFailure(error) ? error.message : "tool_call failed."),
            ),
          ),
        ),
      );
      if (isCallToolResult(call)) return call;
      if (isOrchestratorMcpFailure(call)) return toolErrorResult(call.message);
      if (!("name" in call)) return toolErrorResult(call.reason);
      return yield* server.callTool({ name: call.name, arguments: call.arguments ?? {} }).pipe(
        Effect.provideService(McpSchema.McpServerClient, nestedCallClient(context)),
        // As a result, so the agent reads what to fix.
        Effect.catch(({ message }) => Effect.succeed(toolErrorResult(message))),
      );
    }),
  });
});

const layerToolCallRegistration = Layer.effectDiscard(withToolSpans(registerToolCall())).pipe(
  Layer.provide(McpToolAccess.HandlersLayer.layer(ToolSearchHandlers.layerToolCall)),
);

/** Outside layerTools: the clients its budget measures never list `tool_search` or `tool_call`. */
export const layerToolSearch = Layer.merge(
  toolkitRegistration(ToolSearchToolkit, ToolSearchHandlers.layer).pipe(
    Layer.provide(layerToolExposure),
  ),
  layerToolCallRegistration,
);

export const layer = layerMcpTransport(Layer.merge(layerTools, layerToolSearch));
