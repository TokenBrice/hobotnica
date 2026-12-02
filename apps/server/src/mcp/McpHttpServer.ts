import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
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
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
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
import { hasAnySessionCookie, parseBearerToken } from "../security/utils.ts";
import { browserArtifactThreadDirectoryName } from "../assets/browserArtifactPaths.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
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
import { HTML_RENDER_TOOL_NAME } from "@hobotnica/shared/htmlRender";
import { MCP_SERVER_DISPLAY_NAME } from "@hobotnica/shared/mcpIdentity";
import { compactHobotnicaMcpToolOutput } from "@hobotnica/shared/toolOutput";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { MCP_TOOL_EXPOSURE_HEADER } from "@hobotnica/shared/mcpApp";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import * as PreviewControlsHandlers from "./toolkits/previewControls/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import * as AttachmentHandlers from "./toolkits/attachment/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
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
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import * as ToolSearchHandlers from "./toolkits/toolSearch/handlers.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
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
import {
  hashWorkerInvocationId,
  isSafeWorkerToolRetry,
  WorkerRetry,
  WorkerToolCallGuard,
  workerCallOutcomeUnknown,
  workerInvocationHeader,
} from "./WorkerToolCalls.ts";
import { WorkerRegistry } from "../provider/worker/Registry.ts";
import * as Deferred from "effect/Deferred";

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

const withToolListChanged = (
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

const makeMcpAuthMiddleware = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const workerRegistry = Option.getOrUndefined(yield* Effect.serviceOption(WorkerRegistry));
  const localAuth = yield* Effect.serviceOption(LocalAuth.LocalAuth);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const runtimeModeCeiling = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const linkedEnvironmentsFlag = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.linkedEnvironmentsEnabled),
    Effect.orElseSucceed(() => false),
  );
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
    const limited = McpInvocationContext.withRuntimeModeCeiling(invocation, runtimeModeCeiling);
    const linkedEnvironments = yield* linkedEnvironmentsFlag;
    const origin = Option.getOrUndefined(Option.map(requestUrl(request), (url) => url.origin));
    const forge =
      limited.thread === undefined
        ? undefined
        : yield* Cache.get(forgeOfThread, limited.thread.threadId);
    const issueTracker =
      limited.thread === undefined
        ? undefined
        : yield* Cache.get(issueTrackerOfThread, limited.thread.threadId);
    const run = limited.thread === undefined ? undefined : yield* runScope(limited.thread.threadId);
    const submitOutput = run?.submitOutput;
    const scoped = {
      ...limited,
      ...(limited.workspaceAccess === "read_only" || run?.workspaceAccess === "read_only"
        ? { workspaceAccess: "read_only" as const }
        : {}),
    };
    const verifyGateSubagentAllowed =
      limited.thread?.subagent === true &&
      Option.isSome(projections) &&
      (yield* McpInvocationContext.hasVerificationAuthority(
        scoped,
        run?.shell ?? null,
        projections.value.getThreadShell,
      ).pipe(Effect.orElseSucceed(() => false)));
    return {
      ...scoped,
      linkedEnvironments,
      origin,
      ...(limited.thread?.subagent === true ? { verifyGateSubagentAllowed } : {}),
      ...(forge === undefined ? {} : { forge }),
      ...(issueTracker === undefined ? {} : { issueTracker }),
      ...(limited.thread?.subagent !== true || submitOutput === undefined ? {} : { submitOutput }),
    };
  });
  // Untraced: a span here would wrap the tool call; the HTTP server span already covers it.
  return Effect.fnUntraced(function* (httpEffect) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // `/mcp` refuses browser Origins and session cookies before evaluating credentials.
    if (request.headers.origin !== undefined || hasAnySessionCookie(request)) {
      return HttpServerResponse.empty({ status: 403 });
    }
    const admitted = yield* authenticateRequest(request);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const workerRunId = admitted.thread?.workerRunId;
    let workerToolGuard: typeof WorkerToolCallGuard.Service;
    if (workerRunId !== undefined) {
      if (workerRegistry !== undefined) yield* Deferred.await(workerRegistry.trafficReady);
      if (
        registry.workerToolGuard === undefined ||
        Option.isNone(projections) ||
        admitted.thread === undefined
      ) {
        return unauthorized(true);
      }
      const { threadId, providerInstanceId } = admitted.thread;
      const active = projections.value.getThreadShell(threadId).pipe(
        Effect.map(
          (shell) =>
            shell?.activeRunId === workerRunId && shell.providerInstanceId === providerInstanceId,
        ),
        Effect.orElseSucceed(() => false),
      );
      if (!(yield* active)) return unauthorized(true);
      const header = request.headers[workerInvocationHeader];
      const envelope =
        header === undefined
          ? undefined
          : yield* Effect.orElseSucceed(request.json, () => undefined);
      const digest = Predicate.isReadonlyObject(envelope)
        ? hashWorkerInvocationId(envelope.id)
        : undefined;
      const invocationId = digest === header ? digest : undefined;
      const claim = registry.workerToolGuard(admitted.requestNamespace, workerRunId, active);
      workerToolGuard = (tool, payload, annotations) =>
        claim(tool, payload, annotations, invocationId);
    }
    if (yield* isUndefinedNotification(request)) return HttpServerResponse.empty({ status: 202 });
    const exposureHeader =
      request.headers[MCP_TOOL_EXPOSURE_HEADER] ?? request.headers["t3-tool-exposure"];
    const exposure = admitted.toolExposure;
    const deferTools =
      workerRunId === undefined &&
      exposure?.revoked === false &&
      exposureHeader === "deferred" &&
      acceptsEventStream(request.headers.accept);
    const envelope =
      deferTools && request.method === "POST"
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
      ...(deferTools ? { deferredTools: true } : {}),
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
      Effect.provideService(WorkerToolCallGuard, workerToolGuard),
      Effect.provideService(
        WorkerRetry,
        workerRunId !== undefined && request.headers["x-hobotnica-worker-retry"] === "1",
      ),
      Effect.map((response) => {
        const normalized = normalizeMcpHttpResponse(response);
        return activation !== undefined ? withToolListChanged(normalized, activation) : normalized;
      }),
    );
  }) satisfies McpAuthMiddleware;
}).pipe(Effect.withSpan("McpHttpServer.makeAuthMiddleware"));

const layerMcpAuthMiddleware = HttpRouter.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(makeMcpAuthMiddleware).layer;

/** Claude Code spills oversized results to files, losing locators; bound both text and its preferred structuredContent. */
export const MAX_SNAPSHOT_TEXT_BYTES = 20_000;
const MAX_SNAPSHOT_VISIBLE_TEXT_CHARS = 8_000;
// Page text and the ARIA tree both shrink to this before either drops below it.
const SNAPSHOT_TEXT_FLOOR_CHARS = 2_000;
const MAX_SNAPSHOT_LOG_ENTRIES = 40;
const MAX_SNAPSHOT_LOG_TEXT_CHARS = 500;
const MAX_SNAPSHOT_IDENTIFIER_CHARS = 2_048;

const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");
const cutText = (text: string, max: number) => {
  if (text.length <= max) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}…`;
};

const cutEntryStrings = <A>(entry: A): A =>
  typeof entry === "object" && entry !== null
    ? (Object.fromEntries(
        Object.entries(entry).map(([key, value]) => [
          key,
          typeof value === "string" ? cutText(value, MAX_SNAPSHOT_LOG_TEXT_CHARS) : value,
        ]),
      ) as A)
    : entry;

const hasLongString = (entry: unknown, max: number) =>
  typeof entry === "object" &&
  entry !== null &&
  Object.values(entry).some((value) => typeof value === "string" && value.length > max);

type SnapshotMetadata = {
  readonly url: string;
  readonly title: string;
  readonly visibleText: string;
  readonly consoleEntries: ReadonlyArray<unknown>;
  readonly networkEntries: ReadonlyArray<unknown>;
  readonly actionTimeline: ReadonlyArray<unknown>;
  readonly [key: string]: unknown;
};

const halveToFloor = (chars: number) =>
  chars > SNAPSHOT_TEXT_FLOOR_CHARS
    ? Math.max(SNAPSHOT_TEXT_FLOOR_CHARS, Math.floor(chars / 2))
    : Math.floor(chars / 2);

export const boundSnapshotMetadata = (metadata: SnapshotMetadata) => {
  const omitted: Array<string> = [];
  const { accessibilityTree, ...withoutTree } = metadata;
  const ariaTree = typeof accessibilityTree === "string" ? accessibilityTree : undefined;
  if (accessibilityTree !== undefined && ariaTree === undefined) {
    omitted.push("accessibilityTree (use preview_evaluate)");
  }
  const diagnostic = (entry: unknown) =>
    typeof entry === "object" &&
    entry !== null &&
    (("level" in entry && ["warn", "warning", "error"].includes(String(entry.level))) ||
      ("failed" in entry && entry.failed === true) ||
      ("status" in entry && typeof entry.status === "number" && entry.status >= 400));
  const tail = <A>(entries: ReadonlyArray<A>, label: string) => {
    if (entries.length > MAX_SNAPSHOT_LOG_ENTRIES) {
      omitted.push(`${entries.length - MAX_SNAPSHOT_LOG_ENTRIES} older ${label}`);
    }
    const priority = entries.filter(diagnostic).slice(-MAX_SNAPSHOT_LOG_ENTRIES);
    const room = MAX_SNAPSHOT_LOG_ENTRIES - priority.length;
    const ordinary = room === 0 ? [] : entries.filter((entry) => !diagnostic(entry)).slice(-room);
    const selected = new Set([...priority, ...ordinary]);
    const kept = entries.filter((entry) => selected.has(entry));
    if (kept.some((entry) => hasLongString(entry, MAX_SNAPSHOT_LOG_TEXT_CHARS))) {
      omitted.push(`${label} text after ${MAX_SNAPSHOT_LOG_TEXT_CHARS} characters`);
    }
    return kept.map(cutEntryStrings);
  };
  if (
    metadata.url.length > MAX_SNAPSHOT_IDENTIFIER_CHARS ||
    metadata.title.length > MAX_SNAPSHOT_IDENTIFIER_CHARS
  ) {
    omitted.push(`url or title after ${MAX_SNAPSHOT_IDENTIFIER_CHARS} characters`);
  }
  const bounded = {
    ...withoutTree,
    url: cutText(metadata.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    title: cutText(metadata.title, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    consoleEntries: tail(metadata.consoleEntries, "console entries"),
    networkEntries: tail(metadata.networkEntries, "network entries"),
    actionTimeline: tail(metadata.actionTimeline, "action timeline entries"),
  };

  // Per-field character caps can still exceed the total byte ceiling.
  const shedOrder = ["actionTimeline", "networkEntries", "consoleEntries"] as const;
  const lists: Record<(typeof shedOrder)[number], ReadonlyArray<unknown>> = {
    consoleEntries: bounded.consoleEntries,
    networkEntries: bounded.networkEntries,
    actionTimeline: bounded.actionTimeline,
  };
  const dropped: Record<(typeof shedOrder)[number], number> = {
    consoleEntries: 0,
    networkEntries: 0,
    actionTimeline: 0,
  };
  let visibleTextChars = Math.min(metadata.visibleText.length, MAX_SNAPSHOT_VISIBLE_TEXT_CHARS);
  let ariaTreeChars = Math.min(ariaTree?.length ?? 0, 20_000);
  const value = () => ({
    ...bounded,
    ...(ariaTree === undefined ? {} : { accessibilityTree: cutText(ariaTree, ariaTreeChars) }),
    visibleText: cutText(metadata.visibleText, visibleTextChars),
    ...lists,
  });
  let text = encodeJsonText(value());
  while (utf8Length(text) > MAX_SNAPSHOT_TEXT_BYTES) {
    const ordinary = shedOrder.find((candidate) =>
      lists[candidate].some((entry) => !diagnostic(entry)),
    );
    const key =
      ordinary ??
      (visibleTextChars > SNAPSHOT_TEXT_FLOOR_CHARS
        ? "visibleText"
        : ariaTreeChars > SNAPSHOT_TEXT_FLOOR_CHARS
          ? "accessibilityTree"
          : visibleTextChars > 0
            ? "visibleText"
            : (shedOrder.find((candidate) => lists[candidate].length > 0) ??
              (ariaTreeChars > 0 ? "accessibilityTree" : undefined)));
    if (key === undefined) break;
    if (key === "visibleText") {
      visibleTextChars = halveToFloor(visibleTextChars);
    } else if (key === "accessibilityTree") {
      ariaTreeChars = halveToFloor(ariaTreeChars);
    } else {
      const entries = lists[key];
      const index = ordinary === undefined ? 0 : entries.findIndex((entry) => !diagnostic(entry));
      dropped[key] += 1;
      lists[key] = entries.filter((_entry, offset) => offset !== index);
    }
    text = encodeJsonText(value());
  }
  if (visibleTextChars < metadata.visibleText.length) {
    omitted.push(
      `visibleText after ${visibleTextChars} characters (use preview_evaluate for more)`,
    );
  }
  if (ariaTree !== undefined && ariaTreeChars < ariaTree.length) {
    omitted.push(`accessibilityTree after ${ariaTreeChars} characters`);
  }
  for (const key of shedOrder) {
    if (dropped[key] > 0) {
      omitted.push(`${dropped[key]} of ${bounded[key].length} ${key}`);
    }
  }
  return { value: value(), text, omitted };
};

export class PreviewScreenshotSaveError extends Schema.TaggedError<PreviewScreenshotSaveError>()(
  "PreviewScreenshotSaveError",
  { screenshotPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not save preview screenshot to ${this.screenshotPath}.`;
  }
}

const MAX_SCREENSHOT_SITE_SLUG_LENGTH = 40;

const screenshotSiteSlug = (rawUrl: string): string => {
  try {
    const slug = new URL(rawUrl).hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_SCREENSHOT_SITE_SLUG_LENGTH)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
};

const saveScreenshot = Effect.fn("McpHttpServer.saveScreenshot")(function* (
  threadId: ThreadId,
  pageUrl: string,
  data: Uint8Array,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const millis = yield* Clock.currentTimeMillis;
  const random = yield* SecureRandom.SecureRandom;
  const unique = (yield* random.uuidV4()).slice(0, 8);
  const fileName = `browser-screenshot-${screenshotSiteSlug(pageUrl)}-${millis.toString(36)}-${unique}.png`;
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

/**
 * Rejects top-level arguments the advertised schema does not list, naming them. Nested objects stay lenient:
 * the advertised schema merges tagged unions, so strict decoding would reject keys agents were shown.
 */
const advertisedArgumentsOnly = (tool: Tool.Any) => {
  const { properties } = advertisedJsonSchema(tool);
  const accepted = new Set(Predicate.isObject(properties) ? Object.keys(properties) : []);
  const acceptedText = [...accepted].join(", ") || "none";
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((input) => {
      const unknown = Object.keys(input).filter((key) => !accepted.has(key));
      if (unknown.length === 0) return undefined;
      const named = unknown
        .slice(0, MAX_NAMED_ARGUMENTS)
        .map((key) => JSON.stringify(cutText(key, MAX_ARGUMENT_NAME_CHARS)));
      const more =
        unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
      return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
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

const previewSnapshotFailure = Effect.fn("previewSnapshotFailure")(function <E>(
  cause: Cause.Cause<E>,
) {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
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
        failureCount: failures.length,
        ...(message === undefined ? {} : { message }),
      },
    },
    // Some clients show only the text content and others only structuredContent, so both carry it.
    content: [{ type: "text", text: `Preview snapshot failed: ${message ?? `${errorTag}.`}` }],
  });
  return Effect.logWarning("preview snapshot failed", {
    operation: "snapshot",
    errorTag,
    failureCount: failures.length,
  }).pipe(Effect.as(result));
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
                      snapshot.url,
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
    if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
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
          failureCount: failures.length,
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
      failureCount: failures.length,
    }).pipe(Effect.as(result));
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

const registerHtmlPreview = Effect.fn("McpHttpServer.registerHtmlPreview")(function* () {
  const htmlRender = yield* HtmlRender.HtmlRender;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const built = yield* decodeAsAdvertised(HtmlPreviewToolkit);
  yield* registerImageTool(
    HtmlPreviewTool,
    (payload) =>
      built
        .handle("html_preview", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(HtmlRender.HtmlRender, htmlRender),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "preview",

    (error) =>
      isOrchestratorMcpFailure(error) || AiError.isAiError(error)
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
              if (exit._tag === "Success" && exit.value instanceof McpSchema.InputRequired) {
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
            () =>
              Effect.gen(function* () {
                const guard = yield* WorkerToolCallGuard;
                const retry = yield* WorkerRetry;
                if (
                  (retry && !isSafeWorkerToolRetry(options.annotations)) ||
                  (guard !== undefined && !(yield* guard(name, payload, options.annotations)))
                ) {
                  return new McpSchema.CallToolResult({
                    isError: true,
                    content: [{ type: "text", text: workerCallOutcomeUnknown }],
                    structuredContent: {
                      code: "server_restarted_outcome_unknown",
                      message: workerCallOutcomeUnknown,
                    },
                  });
                }
                return yield* options.handle(payload);
              }),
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

/** `McpServer.registerToolkit` advertises the full codec schema; agents get the compact one. */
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

export const layerHtmlToolkit = Layer.mergeAll(
  toolkitRegistration(HtmlRenderToolkit, HtmlHandlers.layerRender),
  imageToolRegistration(registerHtmlPreview(), HtmlHandlers.layerPreview),
).pipe(Layer.provide(HtmlRender.layer));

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
).pipe(Layer.provide(OrchestratorMcpService.layer), Layer.provide(ThreadMetadataMcpService.layer));

export const layerThreadToolkit = toolkitRegistration(ThreadToolkit, ThreadHandlers.layer);

export const layerMessageToolkit = toolkitRegistration(MessageToolkit, MessageHandlers.layer);

const layerWorktreeToolkitRegistration = toolkitRegistration(
  WorktreeToolkit,
  WorktreeHandlers.layer,
).pipe(Layer.provide(WorktreeMcpService.layer));

const layerPreviewControlsRegistration = toolkitRegistration(
  PreviewControlsToolkit,
  PreviewControlsHandlers.layer,
);

export const layerProjectRegistration = toolkitRegistration(ProjectToolkit, ProjectHandlers.layer);

export const layerAttachmentToolkit = toolkitRegistration(
  AttachmentToolkit,
  AttachmentHandlers.layer,
);

export const layerPullRequestsToolkit = toolkitRegistration(
  PullRequestsToolkit,
  PullRequestsHandlers.layer,
).pipe(Layer.provide(PullRequestWatchService.layer));

const layerIssuesToolkit = toolkitRegistration(IssuesToolkit, IssuesHandlers.layer);

/**
 * `McpServer` for in-process calls, which provide `McpInvocationContext`
 * around `callTool` as the auth middleware does for each /mcp request.
 */
export const layerInProcessMcpServer = McpServer.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(
  (effect) =>
    Effect.flatMap(
      Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      Option.match({
        onNone: () => Effect.die("Provide McpInvocationContext around the in-process MCP call."),
        onSome: (scope) =>
          Effect.provideService(effect, McpInvocationContext.McpInvocationContext, scope),
      }),
    ),
  { global: true },
).pipe(Layer.provideMerge(McpServer.McpServer.layer));

export const layerMcpTransport = <RA, RE, RR>(registrations: Layer.Layer<RA, RE, RR>) =>
  McpServer.layerHttp({
    name: MCP_SERVER_DISPLAY_NAME,
    version: packageJson.version,
    path: MCP_HTTP_PATH,
    protocols: mcpProtocols,
    allowSessionTermination: true,
    registrations,
  }).pipe(Layer.provide(layerMcpAuthMiddleware));

/** Every toolkit registered on Hobotnica's MCP server (used to verify KNOWN_HOBOTNICA_TOOLS stays in sync). */
export const SERVER_MCP_TOOLKITS = [
  AttachmentToolkit,
  HtmlPreviewToolkit,
  HtmlRenderToolkit,
  IssuesToolkit,
  MessageToolkit,
  OrchestratorToolkit,
  PreviewControlsToolkit,
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
  ProjectToolkit,
  PullRequestsToolkit,
  ThreadToolkit,
  ToolSearchToolkit,
  WorktreeToolkit,
] as const;

const retryableWorkerTools = new Set(
  SERVER_MCP_TOOLKITS.flatMap((kit) =>
    Object.values(kit.tools).flatMap((tool) =>
      isSafeWorkerToolRetry(tool.annotations) ? [tool.name] : [],
    ),
  ),
);
export const isWorkerToolRetryable = (name: string) => retryableWorkerTools.has(name);

/** Every tool the Hobotnica MCP server advertises. AgentContextBudget.test.ts measures this set. */
export const layerTools = Layer.mergeAll(
  layerPreviewToolkit,
  layerOrchestratorToolkit,
  layerThreadToolkit,
  layerAttachmentToolkit,
  layerProjectRegistration,
  layerPreviewControlsRegistration,
  layerWorktreeToolkitRegistration,
  layerPullRequestsToolkit,
  layerIssuesToolkit,
  layerHtmlToolkit,
  layerMessageToolkit,
);

const discoverableTool = (
  name: string,
  scope: McpInvocationContext.McpInvocationScope | undefined,
) => scope?.issueTracker !== false || !Object.hasOwn(IssuesToolkit.tools, name);

const layerToolExposure = Layer.effect(
  McpToolExposure.McpToolExposure,
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return McpToolExposure.make((scope, profile) =>
      server.tools
        .filter(({ annotations, tool }) => {
          if (!discoverableTool(tool.name, scope)) return false;
          const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
          return enabledWhen === undefined || enabledWhen(profile);
        })
        .map(({ tool }) => ({
          name: tool.name,
          description: tool.description ?? "",
          parameters: Object.keys(tool.inputSchema.properties ?? {}),
        })),
    );
  }),
);

// Calls keep their own access checks. Listing also applies Effect's EnabledWhen on each request.
const layerDeferredListing = McpServer.visibility(
  // Untraced: it runs once per tool on every list request.
  Effect.succeed(
    Effect.fnUntraced(function* ({ method, target }: McpServer.MiddlewareOptions) {
      if (method !== "tools/list") return true;
      const scope = Option.getOrUndefined(
        yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      );
      if (!discoverableTool(target, scope)) return false;
      const exposure = scope?.toolExposure;
      if (exposure?.revoked === true) return false;
      return scope?.deferredTools !== true || exposure === undefined
        ? target !== McpToolExposure.TOOL_SEARCH
        : McpToolExposure.isListed(target, exposure.activated);
    }),
  ),
  { global: true },
);

/** Outside layerTools: the clients its budget measures never list `tool_search`. */
export const layerToolSearch = Layer.mergeAll(
  toolkitRegistration(ToolSearchToolkit, ToolSearchHandlers.layer),
  layerDeferredListing,
).pipe(Layer.provide(layerToolExposure));

export const layer = layerMcpTransport(Layer.merge(layerTools, layerToolSearch));

export const __testing = { withToolListChanged };
