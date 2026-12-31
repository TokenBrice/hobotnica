import * as ByteSize from "effect/ByteSize";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import { McpProtocol } from "effect/ai";
import {
  HttpBody,
  HttpIncomingMessage,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { EnvironmentId, type ProjectId, type ThreadId } from "@hobotnica/contracts";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LocalAuth from "../security/LocalAuth.ts";
import * as LoopbackGuard from "../security/LoopbackGuard.ts";
import { hasAnySessionCookie, parseBearerToken } from "../security/utils.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import { MCP_TOOL_EXPOSURE_HEADER, parseMcpToolExposureMode } from "@hobotnica/shared/mcpApp";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { requestUrl } from "../requestUrl.ts";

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

const isAlwaysLoadKey = (key: string) => Object.hasOwn(McpToolExposure.ALWAYS_LOAD_META, key);

const withoutAlwaysLoad = (tool: unknown) => {
  if (
    !Predicate.isReadonlyObject(tool) ||
    typeof tool.name !== "string" ||
    !McpToolExposure.CHIEF_OF_STAFF_DIRECT_TOOLS.has(tool.name) ||
    !Predicate.isReadonlyObject(tool._meta)
  ) {
    return tool;
  }
  const { _meta, ...rest } = tool;
  const kept = Object.entries(_meta).filter(([key]) => !isAlwaysLoadKey(key));
  return kept.length === 0 ? rest : { ...rest, _meta: Object.fromEntries(kept) };
};

/** Effect writes each JSON-RPC message on a line of its own, bare or as one SSE `data:` line. */
const withoutAlwaysLoadInLine = (line: string) => {
  const start = line.indexOf("{");
  const message = start < 0 ? undefined : Option.getOrUndefined(decodeJson(line.slice(start)));
  if (!Predicate.isReadonlyObject(message) || !Predicate.isReadonlyObject(message.result)) {
    return line;
  }
  const { result } = message;
  if (!Array.isArray(result.tools)) return line;
  const tools = result.tools.map(withoutAlwaysLoad);
  return `${line.slice(0, start)}${JSON.stringify({ ...message, result: { ...result, tools } })}`;
};

/**
 * Registration marks a role's direct tools to load up front. An outside client has no role and
 * lists them as optional tools, so its `tools/list` answer leaves the marks out.
 */
export const withoutRoleAlwaysLoad = (response: HttpServerResponse.HttpServerResponse) => {
  const { body } = response;
  if (response.status !== 200) return response;
  if (body._tag === "Uint8Array") {
    const lines = new TextDecoder().decode(body.body).split("\n").map(withoutAlwaysLoadInLine);
    return HttpServerResponse.setBody(
      response,
      HttpBody.uint8Array(sseEncoder.encode(lines.join("\n")), body.contentType),
    );
  }
  if (body._tag !== "Stream") return response;
  const lines = body.stream.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line) => `${withoutAlwaysLoadInLine(line)}\n`),
    Stream.encodeText,
  );
  return HttpServerResponse.setBody(response, HttpBody.stream(lines, body.contentType));
};

// The first protocol is the fallback for clients that offer an unknown version.
export const mcpProtocols = [McpProtocol.v2025_06_18, McpProtocol.v2026_07_28] as const;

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
export const MCP_MAX_BODY_BYTES = 16 * 1024 * 1024;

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
              ...(shell.chiefOfStaffScope === undefined
                ? {}
                : { chiefOfStaffScope: shell.chiefOfStaffScope }),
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
    const outside = admitted.thread === undefined;
    const envelope =
      (deferredTools === "deferred" || outside) && request.method === "POST"
        ? yield* Effect.orElseSucceed(request.json, () => undefined)
        : undefined;
    const listsOutside =
      outside && Predicate.isReadonlyObject(envelope) && envelope.method === "tools/list";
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
        if (listsOutside) return withoutRoleAlwaysLoad(normalized);
        return activation !== undefined ? withToolListChanged(normalized, activation) : normalized;
      }),
    );
  }) satisfies McpAuthMiddleware;
}, Effect.withSpan("McpHttpServer.makeAuthMiddleware"));

export const layerMcpAuthMiddleware = (maxBodyBytes: number) =>
  HttpRouter.middleware<{
    provides: McpInvocationContext.McpInvocationContext;
  }>()(makeMcpAuthMiddleware(maxBodyBytes)).layer;
