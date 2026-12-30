import * as ByteSize from "effect/ByteSize";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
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
import type * as Types from "effect/Types";
import { AiError, McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import {
  HttpBody,
  HttpIncomingMessage,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  PreviewAutomationError,
  type ProjectId,
  ThreadId,
} from "@hobotnica/contracts";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LocalAuth from "../security/LocalAuth.ts";
import * as LoopbackGuard from "../security/LoopbackGuard.ts";
import { hasAnySessionCookie, parseBearerToken } from "../security/utils.ts";
import { browserArtifactThreadDirectoryName } from "../assets/browserArtifactPaths.ts";
import * as ServerConfig from "../config.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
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
import { MCP_TOOL_EXPOSURE_HEADER, parseMcpToolExposureMode } from "@hobotnica/shared/mcpApp";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import * as AttachmentHandlers from "./toolkits/attachment/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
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
import { requestUrl } from "../requestUrl.ts";
import { routineSpan } from "@hobotnica/shared/observability";

const unauthorized = (presentedToken: boolean) => {
  const challenge = presentedToken ? 'Bearer error="invalid_token"' : "Bearer";
  return HttpServerResponse.jsonUnsafe(
    {
      error: "invalid_mcp_credential",
      message: "A valid Hobotnica MCP credential is required.",
    },
    {
      status: 401,
      headers: {
        "cache-control": "no-store",
        "www-authenticate": challenge,
      },
    },
  );
};

type AuthenticatedHttpEffect = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  McpInvocationContext.McpInvocationContext
>;

type McpAuthMiddleware = (
  httpEffect: AuthenticatedHttpEffect,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  HttpServerRequest.HttpServerRequest
>;

const normalizeMcpHttpResponse = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  const bodyIsEmpty =
    response.body._tag === "Empty" ||
    (response.body._tag === "Uint8Array" && response.body.contentLength === 0) ||
    (response.body._tag === "Raw" && response.body.contentLength === 0);
  return response.status === 200 && bodyIsEmpty
    ? HttpServerResponse.setStatus(response, 202)
    : response;
};

const sseEncoder = new TextEncoder();
const listChangedFrame = sseEncoder.encode(
  'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
);

const acceptsEventStream = (accept: string | undefined) =>
  accept?.split(",").some((range) => {
    const [type, ...params] = range.toLowerCase().split(";");
    if (type?.trim() !== "text/event-stream") return false;
    const quality = params.map((param) => param.trim()).find((param) => param.startsWith("q="));
    const weight = quality === undefined ? 1 : Number(quality.slice(2));
    return weight > 0 && weight <= 1;
  }) === true;

interface ToolActivation {
  readonly id: string | number;
  readonly exposure: NonNullable<McpInvocationContext.McpInvocationScope["toolExposure"]>;
  names?: ReadonlyArray<string>;
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const commitToolActivation = (activation: ToolActivation, data: string) => {
  const names = activation.names;
  if (names === undefined) return false;
  const message = Option.getOrUndefined(decodeJson(data));
  if (
    !Predicate.isReadonlyObject(message) ||
    message.jsonrpc !== "2.0" ||
    message.id !== activation.id ||
    "method" in message
  ) {
    return false;
  }
  delete activation.names;
  return (
    !("error" in message) &&
    Predicate.isReadonlyObject(message.result) &&
    message.result.isError !== true &&
    McpToolExposure.activate(activation.exposure, names)
  );
};

export const withToolListChanged = (
  response: HttpServerResponse.HttpServerResponse,
  activation: ToolActivation,
) => {
  const { body } = response;
  if (response.status !== 200) return response;
  if (body._tag !== "Stream" && body._tag !== "Uint8Array") return response;
  if (body.contentType !== "text/event-stream") {
    if (body._tag !== "Uint8Array") return response;
    const data = new TextDecoder().decode(body.body).trimEnd();
    if (!commitToolActivation(activation, data)) return response;
    const frame = sseEncoder.encode(`${data.replace(/^/gmu, "data: ")}\n\n`);
    return HttpServerResponse.setBody(
      response,
      HttpBody.stream(Stream.fromIterable([listChangedFrame, frame]), "text/event-stream"),
    );
  }

  const upstream = body._tag === "Stream" ? body.stream : Stream.make(body.body);
  const events = Stream.suspend(() => {
    let pending = "";
    let scanFrom = 0;
    const frames = (chunk: string, ended = false) => {
      pending += chunk;
      const separator = ended ? /(?:\r\n|\r(?!\n)|\n){2}/gu : /(?:\r\n|\r(?!\n|$)|\n){2}/gu;
      separator.lastIndex = scanFrom;
      const output: Array<{ frame: string; dataEnd?: number }> = [];
      let start = 0;
      for (const match of pending.matchAll(separator)) {
        const end = match.index + match[0].length;
        output.push({ frame: pending.slice(start, end), dataEnd: match.index - start });
        start = end;
      }
      pending = pending.slice(start);
      // A trailing CR can become CRLF in the next chunk.
      scanFrom = Math.max(0, pending.length - 3);
      if (ended && pending.length > 0) output.push({ frame: pending });
      return Stream.fromIterable(output);
    };
    return upstream.pipe(
      Stream.decodeText(),
      Stream.flatMap((chunk) => frames(chunk)),
      Stream.concat(Stream.suspend(() => frames("", true))),
      Stream.flatMap(({ frame, dataEnd }) => {
        const bytes = sseEncoder.encode(frame);
        if (dataEnd === undefined || activation.names === undefined) return Stream.make(bytes);
        const data = frame
          .slice(0, dataEnd)
          .split(/\r\n|\r|\n/u)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /u, ""))
          .join("\n");
        return commitToolActivation(activation, data)
          ? Stream.make(listChangedFrame, bytes)
          : Stream.make(bytes);
      }),
    );
  });
  return HttpServerResponse.setBody(response, HttpBody.stream(events, "text/event-stream"));
};

// The first protocol is the fallback for clients that offer an unknown version.
const mcpProtocols = [McpProtocol.v2025_06_18, McpProtocol.v2026_07_28] as const;

/**
 * Effect answers 400 to a notification a sessionless protocol does not define, because it requires
 * `_meta` before it checks the method. The Go MCP SDK still sends `notifications/roots/list_changed`
 * there and closes its connection on that 400. Remove once Effect ignores undefined notifications.
 */
const isUndefinedNotification = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const method = request.headers["mcp-method"];
  const protocol = mcpProtocols.find(
    (candidate) => candidate.protocolVersion === request.headers["mcp-protocol-version"],
  );
  if (
    request.method !== "POST" ||
    protocol?.runtime._tag !== "Stateless" ||
    !method?.startsWith("notifications/") ||
    protocol.clientRpcs.requests.has(method)
  ) {
    return false;
  }
  const message = yield* Effect.orElseSucceed(request.json, () => undefined);
  return (
    Predicate.isReadonlyObject(message) &&
    message.jsonrpc === "2.0" &&
    message.method === method &&
    !Predicate.hasProperty(message, "id")
  );
});

// Other API routes stop at 1 MiB. A valid wave carries 2 MB of briefs, which JSON escaping can
// grow sixfold.
const MCP_MAX_BODY_BYTES = 16 * 1024 * 1024;

/** Reads the body, which the request caches, so an oversized one is a 413 and not a parse error. */
const exceedsBodyLimit = (request: HttpServerRequest.HttpServerRequest, maxBodyBytes: number) =>
  request.method !== "POST"
    ? Effect.succeed(false)
    : Number(request.headers["content-length"]) > maxBodyBytes
      ? Effect.succeed(true)
      : request.text.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBodyBytes)),
          Effect.as(false),
          Effect.catch(({ reason }) =>
            Effect.succeed(reason._tag === "RequestParseError" && reason.reason === "BodyTooLarge"),
          ),
        );

const DISCOVERY_WAIT_NANOS = Duration.toNanosUnsafe(Duration.seconds(1));
const DISCOVERY_LOOKUP_TIMEOUT = Duration.seconds(10);

const makeMcpAuthMiddleware = Effect.fnUntraced(function* (maxBodyBytes: number) {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const localAuth = yield* Effect.serviceOption(LocalAuth.LocalAuth);
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  // Checked here on the matched route too, so no spelling of the path can skip the global guard.
  const loopbackPolicy: LoopbackGuard.LoopbackGuardPolicy = {
    ...(Option.isNone(config)
      ? { port: 0 }
      : yield* LoopbackGuard.resolveActivePolicy.pipe(
          Effect.provideService(ServerConfig.ServerConfig, config.value),
        )),
    allowNonLoopback: false,
  };
  // In-process callers have no listener whose address a Host header could name.
  const checksHost =
    Option.isSome(config) && Option.isSome(yield* Effect.serviceOption(HttpServer.HttpServer));
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const pullRequests = yield* Effect.serviceOption(PullRequestService.PullRequestService);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const issues = yield* Effect.serviceOption(IssueService.IssueService);
  // Refresh discovery when a Git remote or issue tracker changes mid-thread.
  const projectCapability = (
    lookup: (projectId: ProjectId) => Effect.Effect<boolean | undefined>,
  ) =>
    Cache.make({
      capacity: 1_000,
      timeToLive: Duration.minutes(1),
      lookup: (threadId: ThreadId) =>
        Option.isNone(projections)
          ? Effect.undefined
          : projections.value.getThreadShell(threadId).pipe(
              Effect.flatMap((thread) =>
                thread === null ? Effect.undefined : lookup(thread.projectId),
              ),
              Effect.orElseSucceed(() => undefined),
            ),
    });
  const forgeOfThread = yield* projectCapability((projectId) =>
    Option.isNone(pullRequests) ? Effect.undefined : pullRequests.value.servesProject(projectId),
  );
  const issueTrackerOfThread = yield* projectCapability((projectId) =>
    Option.isNone(issues)
      ? Effect.undefined
      : issues.value.projectScope(projectId).pipe(
          Effect.as(true),
          Effect.catchTags({ IssueUnavailableError: () => Effect.succeed(false) }),
          Effect.orElseSucceed(() => undefined),
        ),
  );
  const lookupScope = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  interface Discovery {
    readonly waitUntil: bigint;
    forge?: Deferred.Deferred<boolean | undefined>;
    issueTracker?: Deferred.Deferred<boolean | undefined>;
  }
  const inFlight = new Map<ThreadId, Discovery>();

  // A cancelled handshake must leave both lookups running. Retries share the original
  // deadline and keep unanswered tools visible until the cache has a definitive answer.
  const lookupCapability = Effect.fnUntraced(function* (
    threadId: ThreadId,
    key: "forge" | "issueTracker",
    cache: typeof forgeOfThread,
    waitUntil: bigint,
  ) {
    const cached = yield* Cache.getSuccess(cache, threadId);
    if (Option.isSome(cached)) return cached.value;

    const { result, deadline } = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const entry: Discovery = inFlight.get(threadId) ?? { waitUntil };
        const existing = entry[key];
        if (existing) return { result: existing, deadline: entry.waitUntil };

        const result = Deferred.makeUnsafe<boolean | undefined>();
        entry[key] = result;
        inFlight.set(threadId, entry);
        // Time out the sole cache waiter so interruption evicts the unfinished lookup.
        const fiber = yield* Cache.get(cache, threadId).pipe(
          Effect.timeout(DISCOVERY_LOOKUP_TIMEOUT),
          Effect.forkIn(lookupScope),
        );
        fiber.addObserver((exit) => {
          delete entry[key];
          if (!entry.forge && !entry.issueTracker) inFlight.delete(threadId);
          Deferred.doneUnsafe(
            result,
            Effect.succeed(exit._tag === "Success" ? exit.value : undefined),
          );
        });
        return { result, deadline: entry.waitUntil };
      }),
    );
    const completed = yield* Deferred.poll(result);
    if (Option.isSome(completed)) return yield* completed.value;
    const remaining = deadline - clock.monotonicTimeNanosUnsafe();
    if (remaining <= 0n) return undefined;
    return yield* Deferred.await(result).pipe(
      Effect.timeoutOption(Duration.nanos(remaining)),
      Effect.map(Option.getOrUndefined),
    );
  });

  const discover = Effect.fnUntraced(function* (threadId: ThreadId) {
    const waitUntil = clock.monotonicTimeNanosUnsafe() + DISCOVERY_WAIT_NANOS;
    return yield* Effect.all(
      {
        forge: Option.isNone(pullRequests)
          ? Effect.undefined
          : lookupCapability(threadId, "forge", forgeOfThread, waitUntil),
        issueTracker: Option.isNone(issues)
          ? Effect.undefined
          : lookupCapability(threadId, "issueTracker", issueTrackerOfThread, waitUntil),
      },
      { concurrency: "unbounded" },
    );
  });

  const runScope = Effect.fn("McpHttpServer.runScope")(
    function* (threadId: ThreadId) {
      if (Option.isNone(projections)) {
        return { shell: undefined, workspaceAccess: undefined, submitOutput: undefined };
      }
      const shell = yield* projections.value.getThreadShell(threadId);
      // Provider background tools can outlive the active turn.
      const runId = shell?.activeRunId ?? shell?.latestRunId;
      const run = runId == null ? undefined : yield* projections.value.getRun(threadId, runId);
      return {
        shell,
        workspaceAccess:
          run?.workspaceAccess === "read_only" || (runId != null && run === undefined)
            ? ("read_only" as const)
            : undefined,
        submitOutput:
          shell?.activeRunId == null
            ? undefined
            : run === undefined || run.ordinal !== 1 || run.outputSchema !== undefined,
      };
    },
    (effect) =>
      effect.pipe(
        Effect.orElseSucceed(() => ({
          shell: undefined,
          submitOutput: undefined,
          workspaceAccess: "read_only" as const,
        })),
      ),
  );

  const authenticateRequest = Effect.fn("McpHttpServer.authenticateRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const authorization = request.headers.authorization;
    const token = parseBearerToken(request) ?? "";
    let invocation: McpInvocationContext.McpInvocationScope | undefined =
      token.length > 0 ? yield* registry.resolve(token) : undefined;
    if (!invocation && token.length > 0 && Option.isSome(localAuth)) {
      const isOwner = yield* localAuth.value.verifyOwnerToken(token);
      if (isOwner) {
        const environmentId = Option.isSome(serverEnvironment)
          ? yield* serverEnvironment.value.getEnvironmentId
          : EnvironmentId.make("local");
        invocation = {
          environmentId,
          requestNamespace: "local-owner-cli",
          verifiedOwner: true,
          thread: undefined,
          client: {
            sessionId: "local-owner-cli",
            label: "Hobotnica CLI",
            access: "full-access",
          },
          capabilities: new Set<McpInvocationContext.McpCapability>([
            "orchestration",
            "worktree",
            "pull-requests",
            "issues",
          ]),
          issuedAt: yield* Clock.currentTimeMillis,
        };
      }
    }
    if (!invocation) {
      yield* Effect.logWarning("rejected MCP request with an unusable credential", {
        reason:
          authorization === undefined
            ? "missing_authorization_header"
            : authorization.split(" ", 1)[0]?.toLowerCase() !== "bearer"
              ? "unsupported_scheme"
              : token.length === 0
                ? "missing_bearer_token"
                : "unknown_or_expired_token",
      });
      return unauthorized(token.length > 0);
    }
    const origin = Option.getOrUndefined(Option.map(requestUrl(request), (url) => url.origin));
    const { forge, issueTracker } =
      invocation.thread === undefined
        ? { forge: undefined, issueTracker: undefined }
        : yield* discover(invocation.thread.threadId);
    const run =
      invocation.thread === undefined ? undefined : yield* runScope(invocation.thread.threadId);
    const submitOutput = run?.submitOutput;
    const shell = run?.shell;
    const scoped = {
      ...invocation,
      ...(invocation.workspaceAccess === "read_only" || run?.workspaceAccess === "read_only"
        ? { workspaceAccess: "read_only" as const }
        : {}),
    };
    return {
      ...scoped,
      ...(shell == null
        ? {}
        : {
            discoveryThread: {
              runtimeMode: shell.runtimeMode,
              interactionMode: shell.interactionMode,
              ...(shell.linkOrigin === undefined ? {} : { linkOrigin: shell.linkOrigin }),
            },
          }),
      origin,
      ...(forge === undefined ? {} : { forge }),
      ...(issueTracker === undefined ? {} : { issueTracker }),
      ...(invocation.thread?.subagent !== true || submitOutput === undefined
        ? {}
        : { submitOutput }),
    };
  });
  // Untraced: a span here would wrap the tool call; the HTTP server span already covers it.
  return Effect.fnUntraced(function* (httpEffect) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const check = LoopbackGuard.checkHttpServerRequest(request, loopbackPolicy);
    if (!check.ok && (checksHost || check.code !== "invalid_host")) {
      return LoopbackGuard.rejectionResponse(check);
    }
    // `/mcp` refuses browser Origins and session cookies before evaluating credentials.
    if (request.headers.origin !== undefined || hasAnySessionCookie(request)) {
      return HttpServerResponse.empty({ status: 403 });
    }
    const admitted = yield* authenticateRequest(request);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    if (yield* exceedsBodyLimit(request, maxBodyBytes)) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "body_too_large",
          message: `An MCP request body may hold at most ${maxBodyBytes} bytes.`,
        },
        { status: 413, headers: { "cache-control": "no-store" } },
      );
    }
    if (yield* isUndefinedNotification(request)) return HttpServerResponse.empty({ status: 202 });
    const requestedExposure = parseMcpToolExposureMode(request.headers[MCP_TOOL_EXPOSURE_HEADER]);
    const exposure = admitted.toolExposure;
    // Relisting needs a stream for its list_changed notification; a proxying client's list is fixed.
    const deferredTools =
      exposure?.revoked === false &&
      (requestedExposure === "deferred-proxy" || acceptsEventStream(request.headers.accept))
        ? requestedExposure
        : undefined;
    const envelope =
      deferredTools === "deferred" && request.method === "POST"
        ? yield* Effect.orElseSucceed(request.json, () => undefined)
        : undefined;
    const activation: ToolActivation | undefined =
      exposure !== undefined &&
      Predicate.isReadonlyObject(envelope) &&
      envelope.jsonrpc === "2.0" &&
      envelope.method === "tools/call" &&
      Predicate.isReadonlyObject(envelope.params) &&
      envelope.params.name === McpToolExposure.TOOL_SEARCH &&
      (typeof envelope.id === "number" || typeof envelope.id === "string")
        ? { id: envelope.id, exposure }
        : undefined;
    const scope: McpInvocationContext.McpInvocationScope = {
      ...admitted,
      ...(deferredTools === undefined ? {} : { deferredTools }),
      ...(activation === undefined
        ? {}
        : {
            stageToolActivation: (names) => {
              activation.names = names;
            },
          }),
    };
    return yield* httpEffect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.map((response) => {
        const normalized = normalizeMcpHttpResponse(response);
        return activation !== undefined ? withToolListChanged(normalized, activation) : normalized;
      }),
    );
  }) satisfies McpAuthMiddleware;
}, Effect.withSpan("McpHttpServer.makeAuthMiddleware"));

const layerMcpAuthMiddleware = (maxBodyBytes: number) =>
  HttpRouter.middleware<{
    provides: McpInvocationContext.McpInvocationContext;
  }>()(makeMcpAuthMiddleware(maxBodyBytes)).layer;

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

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;
const REFUSED_NESTED_TARGET_KEYS: ReadonlySet<string> = new Set(["environmentId", "projectId"]);

const jsonObject = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;

// Some providers send the whole target object as JSON text.
const parseTargetObject = (value: unknown) =>
  jsonObject(typeof value === "string" ? Option.getOrUndefined(decodeJson(value)) : value);

/** The model-selection keys a delegate tool advertises for `target`, directly or on each wave task. */
const advertisedDelegateTargetKeys = (
  toolName: string,
  properties: Readonly<Record<string, unknown>> | undefined,
): ReadonlySet<string> | undefined => {
  const owner =
    toolName === "delegate_task"
      ? properties
      : toolName === "delegate_wave"
        ? jsonObject(jsonObject(jsonObject(properties?.tasks)?.items)?.properties)
        : undefined;
  const target = jsonObject(jsonObject(owner?.target)?.properties);
  return target === undefined ? undefined : new Set(Object.keys(target));
};

const unknownTargetKeys = (
  input: Readonly<Record<string, unknown>>,
  properties: Readonly<Record<string, unknown>> | undefined,
  acceptedKeys: ReadonlySet<string> | undefined,
): Array<string> => {
  if (properties === undefined) return [];
  const unknown: Array<string> = [];
  const inspect = (value: unknown, prefix: string) => {
    const target = parseTargetObject(value);
    if (target === undefined) return;
    for (const [key, held] of Object.entries(target)) {
      if (held === undefined) continue;
      if (acceptedKeys?.has(key) === false || REFUSED_NESTED_TARGET_KEYS.has(key)) {
        unknown.push(`${prefix}.${key}`);
      }
    }
  };
  if (Object.hasOwn(properties, "target")) inspect(input.target, "target");
  if (Object.hasOwn(properties, "tasks") && Array.isArray(input.tasks)) {
    for (const [index, task] of input.tasks.entries()) {
      if (Predicate.isObject(task) && !Array.isArray(task)) {
        inspect(task.target, `tasks[${index}].target`);
      }
    }
  }
  return unknown;
};

/**
 * Rejects top-level arguments the advertised schema does not list, plus foreign routing keys on nested targets.
 * A delegate target accepts only its advertised keys, because a dropped one runs the task on another model.
 * Other nested objects stay lenient: the advertised schema merges tagged unions, so strict decoding would reject keys agents were shown.
 */
const advertisedArgumentsOnly = (tool: Tool.Any) => {
  const { properties } = advertisedJsonSchema(tool);
  const propertyMap = Predicate.isObject(properties) ? properties : undefined;
  const accepted = new Set(propertyMap ? Object.keys(propertyMap) : []);
  const acceptedText = [...accepted].join(", ") || "none";
  const acceptedTargetKeys = advertisedDelegateTargetKeys(tool.name, propertyMap);
  const acceptedTargetText =
    acceptedTargetKeys === undefined
      ? ""
      : ` Accepted target keys: ${[...acceptedTargetKeys].join(", ")}.`;
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((input) => {
      const unknownTarget = unknownTargetKeys(input, propertyMap, acceptedTargetKeys);
      const unknown = [...Object.keys(input).filter((key) => !accepted.has(key)), ...unknownTarget];
      if (unknown.length === 0) return undefined;
      const named = unknown
        .slice(0, MAX_NAMED_ARGUMENTS)
        .map((key) => JSON.stringify(cutText(key, MAX_ARGUMENT_NAME_CHARS)));
      const more =
        unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
      return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.${unknownTarget.length === 0 ? "" : acceptedTargetText}`;
    }),
  );
};

/** Decode with the advertised JSON codec, which permits null for optional fields that the raw schema rejects. */
const decodeAsAdvertised = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
): Toolkit.Toolkit<Tools> =>
  Toolkit.make(
    ...Object.values(toolkit.tools).map((tool) =>
      tool.setParameters(
        advertisedArgumentsOnly(tool).pipe(
          Schema.decodeTo(Schema.toCodecJson(tool.parametersSchema)),
        ),
      ),
    ),
  ) as unknown as Toolkit.Toolkit<Tools>;

const parameterValidationMessage = (error: unknown) =>
  AiError.isAiError(error) && error.reason._tag === "ToolParameterValidationError"
    ? error.reason.message
    : undefined;

const isPreviewAutomationError = Schema.is(PreviewAutomationError);
const isPreviewScreenshotSaveError = Schema.is(PreviewScreenshotSaveError);

/** The caller gets a generic tool error for a defect, so its details only reach the log. */
const logDefects = (toolName: string, cause: Cause.Cause<unknown>) =>
  cause.reasons.some(Cause.isDieReason)
    ? Effect.logError(`${toolName} hit an unexpected defect`, cause)
    : Effect.void;

const previewSnapshotFailure = Effect.fn("previewSnapshotFailure")(function <E>(
  cause: Cause.Cause<E>,
) {
  if (Cause.hasInterrupts(cause)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const failures = cause.reasons.filter(Cause.isFailReason);
  const firstFailure = failures[0]?.error;
  const errorTag =
    typeof firstFailure === "object" &&
    firstFailure !== null &&
    "_tag" in firstFailure &&
    typeof firstFailure._tag === "string"
      ? firstFailure._tag
      : "PreviewSnapshotError";
  // Preview errors contain server-authored recovery guidance, never page output.
  const message =
    isPreviewAutomationError(firstFailure) ||
    isPreviewScreenshotSaveError(firstFailure) ||
    isOrchestratorMcpFailure(firstFailure)
      ? firstFailure.message
      : parameterValidationMessage(firstFailure);
  const result = new McpSchema.CallToolResult({
    isError: true,
    structuredContent: {
      error: {
        _tag: errorTag,
        operation: "snapshot",
        failureCount: cause.reasons.length,
        ...(message === undefined ? {} : { message }),
      },
    },
    // Some clients show only the text content and others only structuredContent, so both carry it.
    content: [{ type: "text", text: `Preview snapshot failed: ${message ?? `${errorTag}.`}` }],
  });
  return Effect.logWarning("preview snapshot failed", {
    operation: "snapshot",
    errorTag,
    failureCount: cause.reasons.length,
  }).pipe(Effect.andThen(logDefects("preview snapshot", cause)), Effect.as(result));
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

/** Expose only undescribed failures' tags; remote messages may contain renderer or device output. */
const imageToolFailure =
  <E>(toolName: string, operation: string, failureText: string | ((error: E) => string)) =>
  (cause: Cause.Cause<E>) => {
    if (Cause.hasInterrupts(cause)) {
      return Effect.failCause(cause).pipe(Effect.orDie);
    }
    const failures = cause.reasons.filter(Cause.isFailReason);
    const firstFailure = failures[0]?.error;
    const errorTag =
      typeof firstFailure === "object" &&
      firstFailure !== null &&
      "_tag" in firstFailure &&
      typeof firstFailure._tag === "string"
        ? firstFailure._tag
        : `${toolName}Error`;
    const message =
      typeof failureText === "string" || failures[0] === undefined
        ? undefined
        : failureText(failures[0].error);
    const result = new McpSchema.CallToolResult({
      isError: true,
      structuredContent: {
        error: {
          _tag: errorTag,
          operation,
          failureCount: cause.reasons.length,
          ...(message === undefined ? {} : { message }),
        },
      },
      // Some clients show only the text content and others only structuredContent, so both carry it.
      content: [
        {
          type: "text",
          text: typeof failureText === "string" ? failureText : (message ?? `${toolName} failed.`),
        },
      ],
    });
    return Effect.logWarning(`${toolName} failed`, {
      operation,
      errorTag,
      failureCount: cause.reasons.length,
    }).pipe(Effect.andThen(logDefects(toolName, cause)), Effect.as(result));
  };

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
  failureText: string | ((error: E) => string),
) {
  const server = yield* McpServer.McpServer;
  yield* server.addTool({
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
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return provide(handle(payload)).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.matchCauseEffect({
            onFailure: imageToolFailure(tool.name, operation, failureText),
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
 * `McpServer.registerToolkit` advertises the full codec schema; agents get the compact one.
 * `DIRECT_TOOLS` also carry `anthropic/alwaysLoad` and `antigravity/alwaysLoad`, so Claude Code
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
      return server.addTool(
        tool === undefined
          ? options
          : {
              ...options,
              tool: new McpSchema.Tool({
                ...options.tool,
                inputSchema: advertisedJsonSchema(tool),
                ...(McpToolExposure.DIRECT_TOOLS.has(tool.name)
                  ? {
                      _meta: {
                        ...options.tool._meta,
                        "anthropic/alwaysLoad": true,
                        "antigravity/alwaysLoad": true,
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

export const layerProjectRegistration = toolkitRegistration(ProjectToolkit, ProjectHandlers.layer);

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
  // Untraced: it runs once per tool on every list request.
  Effect.map(McpToolAccess.Discovery, (discovery) =>
    Effect.fnUntraced(function* ({ method, target }: McpServer.MiddlewareOptions) {
      if (method !== "tools/list" && target !== McpToolExposure.TOOL_CALL) return true;
      const scope = Option.getOrUndefined(
        yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      );
      // The proxy exists only for clients that asked for it, called or listed.
      if (method !== "tools/list") return scope?.deferredTools === "deferred-proxy";
      if (!discoverableTool(discovery, target, scope)) return false;
      const exposure = scope?.toolExposure;
      if (exposure?.revoked === true) return false;
      return scope?.deferredTools === undefined || exposure === undefined
        ? target !== McpToolExposure.TOOL_SEARCH && target !== McpToolExposure.TOOL_CALL
        : McpToolExposure.isListed(target, scope.deferredTools, exposure.activated);
    }),
  ),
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
