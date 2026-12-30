import {
  MCP_TOOL_EXPOSURE_HEADER,
  type McpToolExposureMode,
  parseMcpToolExposureMode,
} from "@hobotnica/shared/mcpApp";
// @effect-diagnostics globalJsonInEffect:off -- Relays JSON-RPC verbatim; schema decoding would reject foreign payloads.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  ACP_MCP_AUTHORIZATION_ENV,
  ACP_MCP_ENDPOINT_ENV,
  ACP_MCP_TOOL_EXPOSURE_ENV,
} from "@hobotnica/shared/mcpIdentity";
import { discardResponseBody, responsePayloads } from "@hobotnica/shared/mcpResponsePayloads";

/** ACP mandates stdio MCP support; HTTP/SSE support varies. */

const JsonRpcError = Schema.Struct({ code: Schema.Number, message: Schema.String });

export class AcpMcpBridgeError extends Schema.TaggedError<AcpMcpBridgeError>()(
  "AcpMcpBridgeError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    /** The JSON-RPC error the server answered with, when it answered. */
    rpcError: Schema.optional(JsonRpcError),
  },
) {}

const decodeRpcError = Schema.decodeUnknownOption(JsonRpcError);

const isAcpMcpBridgeError = Schema.is(AcpMcpBridgeError);

const bridgeError = (cause: unknown): AcpMcpBridgeError =>
  isAcpMcpBridgeError(cause)
    ? cause
    : new AcpMcpBridgeError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

interface JsonRpcEnvelope {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly error?: unknown;
  readonly result?: unknown;
}

const MCP_PROTOCOL_VERSION = "2025-06-18";
const STDIO_CLEANUP_TIMEOUT = "5 seconds";

type FetchImplementation = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * undici aborts a response after 300 seconds without headers or body bytes. A call can wait on a
 * person for an hour, so its own tool decides when it ends.
 */
const patientFetch: Effect.Effect<FetchImplementation, never, Scope.Scope> = Effect.acquireRelease(
  Effect.promise(async () => {
    const { Agent } = await import("undici");
    return new Agent({ headersTimeout: 0, bodyTimeout: 0, allowH2: false });
  }),
  (agent) => Effect.promise(() => agent.destroy()),
).pipe(
  Effect.map((agent) => {
    // Node bundles this undici major; only the two packages' type declarations differ.
    const dispatcher = agent as unknown as NonNullable<RequestInit["dispatcher"]>;
    // @effect-diagnostics-next-line globalFetch:off -- the bridge reads raw MCP responses and cancels them itself.
    return (url, init) => fetch(url, { ...init, dispatcher });
  }),
);

/**
 * Finalizers run this, so it stays masked: made interruptible, a closing fiber's pending interrupt
 * would abort the DELETE before it is sent. The timeout still aborts an unanswered request.
 */
const endSession = (
  fetchImplementation: FetchImplementation,
  endpoint: string,
  headers: Record<string, string>,
) =>
  Effect.tryPromise({
    try: (signal) => fetchImplementation(endpoint, { method: "DELETE", headers, signal }),
    catch: bridgeError,
  }).pipe(
    Effect.flatMap(discardResponseBody),
    Effect.ignore,
    Effect.timeoutOption(STDIO_CLEANUP_TIMEOUT),
    Effect.asVoid,
  );

export interface AcpMcpStdioBridgeOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly toolExposure?: McpToolExposureMode;
  readonly input: NodeJS.ReadableStream;
  readonly output: { write(chunk: string): unknown };
  readonly fetchImplementation?: FetchImplementation;
}

function asEnvelope(value: unknown): JsonRpcEnvelope | null {
  return typeof value === "object" && value !== null ? (value as JsonRpcEnvelope) : null;
}

function protocolVersionOf(entry: unknown): string | null {
  const result = asEnvelope(entry)?.result;
  const version =
    typeof result === "object" && result !== null
      ? (result as { readonly protocolVersion?: unknown }).protocolVersion
      : undefined;
  return typeof version === "string" && version.length > 0 ? version : null;
}

function replyToServerRequest(envelope: JsonRpcEnvelope): unknown {
  return envelope.method === "ping"
    ? { jsonrpc: "2.0", id: envelope.id, result: {} }
    : { jsonrpc: "2.0", id: envelope.id, error: { code: -32601, message: "Method not found" } };
}

export interface McpToolSessionOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly toolExposure?: McpToolExposureMode;
  readonly clientName: string;
  readonly fetchImplementation?: FetchImplementation;
}

export interface McpToolSession {
  /** Resolves to the JSON-RPC `result` of `tools/call`, a `CallToolResult`. */
  readonly call: (
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, AcpMcpBridgeError>;
}

/**
 * One initialized MCP session over Hobotnica's HTTP endpoint, terminated when
 * the scope closes. Used by the ACP terminal fallback.
 */
export const mcpToolSession = (
  options: McpToolSessionOptions,
): Effect.Effect<McpToolSession, AcpMcpBridgeError, Scope.Scope> => {
  let fetchImplementation: FetchImplementation;
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let nextId = 0;

  const headers = () => ({
    accept: "application/json, text/event-stream",
    authorization: options.authorization,
    ...(options.toolExposure === undefined
      ? {}
      : { [MCP_TOOL_EXPOSURE_HEADER]: options.toolExposure }),
    ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
    ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
  });

  const send = Effect.fn("AcpMcpStdioBridge.send")(function* (
    message: unknown,
  ): Effect.fn.Return<ReadonlyArray<unknown>, AcpMcpBridgeError> {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetchImplementation(options.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers() },
          body: JSON.stringify(message),
          signal,
        }),
      catch: bridgeError,
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (!response.ok) {
      yield* discardResponseBody(response);
      return yield* new AcpMcpBridgeError({
        message: `Hobotnica MCP endpoint responded with HTTP ${response.status}.`,
      });
    }
    const payloads: Array<unknown> = [];
    yield* Stream.runForEach(responsePayloads(response, bridgeError), (payload) => {
      protocolVersion = protocolVersionOf(payload) ?? protocolVersion;
      const envelope = asEnvelope(payload);
      if (envelope?.id !== undefined && typeof envelope.method === "string") {
        return send(replyToServerRequest(envelope)).pipe(Effect.asVoid);
      }
      payloads.push(payload);
      return Effect.void;
    });
    return payloads;
  });

  const request = Effect.fn("AcpMcpStdioBridge.request")(function* (
    method: string,
    params: unknown,
  ): Effect.fn.Return<JsonRpcEnvelope, AcpMcpBridgeError> {
    const id = `hobotnica-cli-${nextId++}`;
    const responses = yield* send({ jsonrpc: "2.0", id, method, params });
    const envelope = asEnvelope(responses.find((entry) => asEnvelope(entry)?.id === id));
    if (envelope === null || envelope.error !== undefined) {
      const rpcError = Option.getOrUndefined(decodeRpcError(envelope?.error));
      return yield* new AcpMcpBridgeError({
        message: `Hobotnica MCP ${method} failed${envelope?.error === undefined ? "." : `: ${JSON.stringify(envelope.error)}`}`,
        ...(rpcError === undefined ? {} : { rpcError }),
      });
    }
    return envelope;
  });

  const terminate = Effect.suspend(() =>
    sessionId === null ? Effect.void : endSession(fetchImplementation, options.endpoint, headers()),
  );

  // Registered before the handshake so a session the server opened is ended
  // even when the handshake fails, and the handshake stays interruptible.
  return Effect.gen(function* () {
    // Acquired first, so it is released after `terminate` has used it.
    fetchImplementation = options.fetchImplementation ?? (yield* patientFetch);
    yield* Effect.addFinalizer(() => terminate);
    yield* request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: options.clientName, version: "0.0.0" },
    });
    yield* send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return {
      call: (tool, args) =>
        request("tools/call", { name: tool, arguments: args }).pipe(
          Effect.map((envelope) => envelope.result),
        ),
    } satisfies McpToolSession;
  });
};

/**
 * This is the terminal fallback for ACP agents that accept `mcpServers` in
 * `session/new` but fail to expose those tools to their model. Compliant ACP
 * agents continue to use the stdio bridge above.
 */
function callAcpMcpTool(options: {
  readonly endpoint: string;
  readonly authorization: string;
  readonly toolExposure?: McpToolExposureMode;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}): Effect.Effect<unknown, AcpMcpBridgeError> {
  return mcpToolSession({ ...options, clientName: "hobotnica-acp-cli" }).pipe(
    Effect.flatMap((session) => session.call(options.tool, options.arguments)),
    Effect.scoped,
  );
}

export const runAcpMcpStdioBridge: (options: AcpMcpStdioBridgeOptions) => Effect.Effect<void> =
  Effect.fn("AcpMcpStdioBridge.run")(function* (options: AcpMcpStdioBridgeOptions) {
    const fetchImplementation = options.fetchImplementation ?? (yield* patientFetch);
    let sessionId: string | null = null;
    let protocolVersion: string | null = null;
    const running = new Set<Fiber.Fiber<void>>();

    const writeMessage = (message: unknown): Effect.Effect<void> =>
      Effect.sync(() => {
        options.output.write(`${JSON.stringify(message)}\n`);
      });

    const handleServerPayload = Effect.fn("AcpMcpStdioBridge.handleServerPayload")(function* (
      payload: unknown,
    ): Effect.fn.Return<void> {
      for (const entry of Array.isArray(payload) ? payload : [payload]) {
        protocolVersion = protocolVersionOf(entry) ?? protocolVersion;
        yield* writeMessage(entry);
      }
    });

    const respondWithError = (
      requestId: unknown,
      message: string,
      code = -32603,
    ): Effect.Effect<void> =>
      writeMessage({
        jsonrpc: "2.0",
        id: requestId ?? null,
        error: { code, message },
      });

    const recoveryPermit = yield* Semaphore.make(1);
    let initializeMessage: JsonRpcEnvelope | undefined;
    const sessionHeaders = () => ({
      authorization: options.authorization,
      ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
      ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
    });
    const post = (line: string, headers = sessionHeaders()) =>
      Effect.tryPromise({
        try: (signal) =>
          fetchImplementation(options.endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              ...headers,
              ...(options.toolExposure === undefined
                ? {}
                : { [MCP_TOOL_EXPOSURE_HEADER]: options.toolExposure }),
            },
            body: line,
            signal,
          }),
        catch: bridgeError,
      });

    const terminateSession = (headers: ReturnType<typeof sessionHeaders>) =>
      endSession(fetchImplementation, options.endpoint, headers);

    const recover = Effect.fn("AcpMcpStdioBridge.recover")(function* (staleSessionId: string) {
      if (sessionId !== staleSessionId || initializeMessage === undefined) return;
      const id = "hobotnica-stdio-reinitialize";
      const response = yield* post(JSON.stringify({ ...initializeMessage, id }), {
        authorization: options.authorization,
      });
      const recoveredId = response.headers.get("mcp-session-id");
      if (!response.ok || recoveredId === null) {
        yield* discardResponseBody(response);
        return yield* new AcpMcpBridgeError({ message: "Failed to reinitialize MCP session." });
      }
      const headers = { authorization: options.authorization, "mcp-session-id": recoveredId };
      const version = yield* Effect.gen(function* () {
        const result = yield* responsePayloads(response, bridgeError).pipe(
          Stream.filter((entry) => asEnvelope(entry)?.id === id),
          Stream.runHead,
        );
        const version = protocolVersionOf(Option.getOrUndefined(result));
        if (version === null) {
          return yield* new AcpMcpBridgeError({ message: "Invalid MCP reinitialize response." });
        }
        const initialized = yield* post('{"jsonrpc":"2.0","method":"notifications/initialized"}', {
          ...headers,
          "mcp-protocol-version": version,
        });
        yield* discardResponseBody(initialized);
        if (!initialized.ok) {
          return yield* new AcpMcpBridgeError({
            message: "MCP session rejected reinitialization.",
          });
        }
        return version;
      }).pipe(Effect.onError(() => terminateSession(headers)));
      sessionId = recoveredId;
      protocolVersion = version;
    });

    const forward: (line: string, envelope: JsonRpcEnvelope) => Effect.Effect<void> = Effect.fn(
      "AcpMcpStdioBridge.forward",
    )(function* (line: string, envelope: JsonRpcEnvelope) {
      const expectsResponse = envelope.id !== undefined && typeof envelope.method === "string";
      let responded = false;
      yield* Effect.gen(function* () {
        const initialize = envelope.method === "initialize";
        if (initialize && sessionId !== null) {
          if (envelope.id === undefined) return;
          responded = true;
          return yield* respondWithError(envelope.id, "MCP session already initialized.", -32600);
        }
        if (initialize) initializeMessage = envelope;
        const sentSessionId = sessionId;
        let response = yield* post(
          line,
          initialize ? { authorization: options.authorization } : sessionHeaders(),
        );
        if (
          response.status === 404 &&
          sentSessionId !== null &&
          initializeMessage !== undefined &&
          !initialize &&
          expectsResponse
        ) {
          yield* discardResponseBody(response);
          yield* recoveryPermit.withPermit(recover(sentSessionId));
          response = yield* post(line);
        }
        if (initialize && response.ok) sessionId = response.headers.get("mcp-session-id");
        if (!response.ok) {
          if (expectsResponse) {
            responded = true;
            yield* respondWithError(
              envelope.id,
              `Hobotnica MCP endpoint responded with HTTP ${response.status}.`,
            );
          }
          return yield* discardResponseBody(response);
        }
        yield* Stream.runForEach(responsePayloads(response, bridgeError), (payload) =>
          Effect.gen(function* () {
            if (expectsResponse) {
              for (const entry of Array.isArray(payload) ? payload : [payload]) {
                if (
                  typeof entry === "object" &&
                  entry !== null &&
                  "id" in entry &&
                  entry.id === envelope.id &&
                  ("result" in entry || "error" in entry)
                ) {
                  responded = true;
                }
              }
            }
            yield* handleServerPayload(payload);
          }),
        );
        if (expectsResponse && !responded) {
          responded = true;
          yield* respondWithError(
            envelope.id,
            "Hobotnica MCP endpoint closed the response stream before replying.",
          );
        }
      }).pipe(
        Effect.catchCause((cause) => {
          if (!expectsResponse || responded) return Effect.void;
          responded = true;
          const error = Cause.squash(cause);
          return respondWithError(
            envelope.id,
            `Hobotnica MCP bridge request failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }),
      );
    });

    // Order only session establishment; SSE responses must bypass it to avoid deadlock. Calls remain concurrent after initialization.
    let sessionBarrier: Effect.Effect<void> = Effect.void;
    let sessionBarrierPending = false;

    const launch = Effect.fn("AcpMcpStdioBridge.launch")(function* (
      task: Effect.Effect<void>,
    ): Effect.fn.Return<void> {
      const fiber = yield* Effect.forkChild(task);
      running.add(fiber);
      yield* Effect.forkChild(
        Fiber.await(fiber).pipe(
          Effect.andThen(
            Effect.sync(() => {
              running.delete(fiber);
            }),
          ),
        ),
      );
    });

    const dispatch = Effect.fn("AcpMcpStdioBridge.dispatch")(function* (
      line: string,
    ): Effect.fn.Return<void> {
      if (line.trim().length === 0) return;
      const parsed = decodeJsonLine(line);
      if (Option.isNone(parsed)) {
        return yield* respondWithError(null, "Parse error", -32700);
      }
      const envelope = asEnvelope(parsed.value);
      if (envelope === null) return;
      const isResponse = envelope.id !== undefined && ("result" in envelope || "error" in envelope);
      const isSessionHandshake =
        envelope.method === "initialize" || envelope.method === "notifications/initialized";
      if (isResponse) {
        return yield* launch(forward(line, envelope));
      }
      if (isSessionHandshake) {
        const prior = sessionBarrier;
        const fiber = yield* Effect.forkChild(prior.pipe(Effect.andThen(forward(line, envelope))));
        running.add(fiber);
        const barrier = Fiber.await(fiber).pipe(Effect.asVoid);
        sessionBarrier = barrier;
        sessionBarrierPending = true;
        yield* Effect.forkChild(
          Fiber.await(fiber).pipe(
            Effect.andThen(
              Effect.sync(() => {
                running.delete(fiber);
                if (sessionBarrier === barrier) sessionBarrierPending = false;
              }),
            ),
          ),
        );
        return;
      }
      const task = sessionBarrierPending
        ? sessionBarrier.pipe(Effect.andThen(forward(line, envelope)))
        : forward(line, envelope);
      return yield* launch(task);
    });

    const terminate = Effect.suspend(() =>
      sessionId === null ? Effect.void : terminateSession(sessionHeaders()),
    );

    // node:readline also splits on U+2028/U+2029, which JSON.stringify leaves raw inside strings.
    yield* Stream.fromAsyncIterable(options.input, bridgeError).pipe(
      Stream.map((chunk) => (typeof chunk === "string" ? Buffer.from(chunk) : chunk)),
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(dispatch),
      Effect.ignore,
      Effect.andThen(
        Effect.suspend(() =>
          Fiber.awaitAll(running).pipe(Effect.timeoutOption(STDIO_CLEANUP_TIMEOUT)),
        ),
      ),
      Effect.ensuring(Fiber.interruptAll(running).pipe(Effect.andThen(terminate))),
    );
  }, Effect.scoped);

async function readStdin(): Promise<string> {
  const chunks: Array<Buffer> = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Avoid heavy imports on the ACP first-message path. */
export async function runAcpMcpCliFastPath(
  command: "acp-mcp-bridge" | "acp-mcp-call",
  args: ReadonlyArray<string>,
): Promise<void> {
  const endpoint = process.env[ACP_MCP_ENDPOINT_ENV];
  const authorization = process.env[ACP_MCP_AUTHORIZATION_ENV];
  const toolExposure = parseMcpToolExposureMode(process.env[ACP_MCP_TOOL_EXPOSURE_ENV]);
  const exposure = toolExposure === undefined ? {} : { toolExposure };
  if (endpoint === undefined || authorization === undefined) {
    process.stderr.write(
      `${command} requires ${ACP_MCP_ENDPOINT_ENV} and ${ACP_MCP_AUTHORIZATION_ENV}.\n`,
    );
    process.exitCode = 2;
    return;
  }
  if (command === "acp-mcp-bridge") {
    await Effect.runPromise(
      runAcpMcpStdioBridge({
        ...exposure,
        endpoint,
        authorization,
        input: process.stdin,
        output: process.stdout,
      }),
    );
    return;
  }
  const [tool, argumentsArg] = args;
  if (tool === undefined || argumentsArg === undefined) {
    process.stderr.write(
      "acp-mcp-call requires <tool> and <arguments-json>, or - to read it from stdin.\n",
    );
    process.exitCode = 2;
    return;
  }
  // Windows PowerShell 5.1 strips the quotes from JSON passed as an argument; stdin keeps them.
  const argumentsJson = argumentsArg === "-" ? await readStdin() : argumentsArg;
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    process.stderr.write("acp-mcp-call arguments must be valid JSON.\n");
    process.exitCode = 2;
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    process.stderr.write("acp-mcp-call arguments must be a JSON object.\n");
    process.exitCode = 2;
    return;
  }
  let result = await Effect.runPromise(
    callAcpMcpTool({
      ...exposure,
      endpoint,
      authorization,
      tool,
      arguments: parsed as Record<string, unknown>,
    }),
  );
  // Terminal callers see both fields, unlike native MCP clients that choose one.
  if (
    typeof result === "object" &&
    result !== null &&
    "structuredContent" in result &&
    result.structuredContent !== undefined &&
    "content" in result &&
    Array.isArray(result.content)
  ) {
    const encoded = JSON.stringify(result.structuredContent);
    result = {
      ...result,
      content: result.content.filter(
        (part: unknown) =>
          !(
            typeof part === "object" &&
            part !== null &&
            "type" in part &&
            part.type === "text" &&
            "text" in part &&
            part.text === encoded
          ),
      ),
    };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
