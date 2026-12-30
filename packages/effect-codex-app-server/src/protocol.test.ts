import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";

import * as CodexError from "./errors.ts";
import * as CodexProtocol from "./protocol.ts";
import { makeInMemoryStdio } from "./testing/stdio.ts";
const encodeUnknownJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const encoder = new TextEncoder();

const encodeJsonl = (value: unknown) => encoder.encode(`${encodeUnknownJsonString(value)}\n`);

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

it.layer(NodeServices.layer)("effect-codex-app-server protocol", (it) => {
  it.effect(
    "encodes requests without a jsonrpc field and routes inbound requests and notifications",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({ stdio });

        const notificationDeferred =
          yield* Deferred.make<ReadonlyArray<CodexProtocol.CodexAppServerIncomingNotification>>();
        const requestDeferred =
          yield* Deferred.make<ReadonlyArray<CodexProtocol.CodexAppServerIncomingRequest>>();

        yield* transport.incomingNotifications.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.flatMap((notifications) => Deferred.succeed(notificationDeferred, notifications)),
          Effect.forkScoped,
        );

        yield* transport.incomingRequests.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.flatMap((requests) => Deferred.succeed(requestDeferred, requests)),
          Effect.forkScoped,
        );

        yield* transport.notify("initialized");
        assert.equal(yield* Queue.take(output), '{"method":"initialized"}\n');

        const initializeParams = {
          clientInfo: {
            name: "effect-codex-app-server-test",
            title: "Effect Codex App Server Test",
            version: "0.0.0",
          },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: null,
          },
        };

        const pendingInitialize = yield* transport
          .request("initialize", initializeParams)
          .pipe(Effect.forkScoped);
        assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
          id: 1,
          method: "initialize",
          params: initializeParams,
        });

        yield* Queue.offer(
          input,
          encodeJsonl({
            method: "item/agentMessage/delta",
            params: {
              delta: "Hello from the mock peer.",
              itemId: "item-1",
              threadId: "thread-1",
              turnId: "turn-1",
            },
          }),
        );
        yield* Queue.offer(
          input,
          encodeJsonl({
            id: 77,
            method: "item/tool/requestUserInput",
            params: {
              itemId: "item-approval-1",
              threadId: "thread-1",
              turnId: "turn-1",
              questions: [
                {
                  id: "approved",
                  header: "Approve",
                  question: "Continue?",
                },
              ],
            },
          }),
        );
        yield* Queue.offer(
          input,
          encodeJsonl({
            id: 1,
            result: {
              userAgent: "mock-codex-app-server",
              codexHome: "/tmp/codex-home",
              platformFamily: "unix",
              platformOs: "macos",
            },
          }),
        );

        assert.deepEqual(yield* Fiber.join(pendingInitialize), {
          userAgent: "mock-codex-app-server",
          codexHome: "/tmp/codex-home",
          platformFamily: "unix",
          platformOs: "macos",
        });
        assert.deepEqual(yield* Deferred.await(notificationDeferred), [
          {
            method: "item/agentMessage/delta",
            params: {
              delta: "Hello from the mock peer.",
              itemId: "item-1",
              threadId: "thread-1",
              turnId: "turn-1",
            },
          },
        ]);
        assert.deepEqual(yield* Deferred.await(requestDeferred), [
          {
            id: 77,
            method: "item/tool/requestUserInput",
            params: {
              itemId: "item-approval-1",
              threadId: "thread-1",
              turnId: "turn-1",
              questions: [
                {
                  id: "approved",
                  header: "Approve",
                  question: "Continue?",
                },
              ],
            },
          },
        ]);

        yield* transport.respond(77, {
          answers: {
            approved: {
              answers: ["yes"],
            },
          },
        });
        assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
          id: 77,
          result: {
            answers: {
              approved: {
                answers: ["yes"],
              },
            },
          },
        });

        yield* transport.respondError(
          78,
          CodexError.CodexAppServerRequestError.methodNotFound("x/test"),
        );
        assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
          id: 78,
          error: {
            code: -32601,
            message: "Method not found: x/test",
          },
        });
      }),
  );

  it.effect(
    "correlates concurrent request spans through responses, failures and interruption",
    () => {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      return Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({ stdio });
        const methods = ["model/list", "account/read", "skills/list"];
        const requests = [];
        for (const method of methods) {
          requests.push(
            yield* transport.request(method, { secret: "private-payload" }).pipe(Effect.forkScoped),
          );
          yield* Queue.take(output);
        }
        yield* Queue.offer(
          input,
          encodeJsonl({ id: 2, error: { code: -32602, message: "Invalid params" } }),
        );
        yield* Fiber.await(requests[1]!);
        yield* Queue.offer(input, encodeJsonl({ id: 1, result: { secret: "private-result" } }));
        yield* Fiber.join(requests[0]!);
        yield* Fiber.interrupt(requests[2]!);
        // A late response for an interrupted request must not affect the next request.
        yield* Queue.offer(input, encodeJsonl({ id: 3, result: {} }));
        const next = yield* transport.request("config/read").pipe(Effect.forkScoped);
        yield* Queue.take(output);
        yield* Queue.offer(input, encodeJsonl({ id: 4, result: {} }));
        yield* Fiber.join(next);
        for (const [index, method] of [...methods, "config/read"].entries()) {
          const request = spans.find(
            (span) =>
              span.name === "CodexAppServerProtocol.request" &&
              span.attributes.get("rpc.request_id") === index + 1,
          );
          assert.isDefined(request);
          assert.equal(request!.attributes.get("rpc.method"), method);
          assert.equal(request!.attributes.get("rpc.system"), "jsonrpc");
          assert.equal(request!.status._tag, "Ended");
          if (request!.status._tag === "Ended") {
            assert.equal(
              request!.status.exit._tag,
              index === 1 || index === 2 ? "Failure" : "Success",
            );
          }
          for (const phase of ["enqueue", "awaitResponse"]) {
            const child: Tracer.NativeSpan | undefined = spans.find(
              (span) =>
                span.name === `CodexAppServerProtocol.request.${phase}` &&
                span.parent?._tag === "Some" &&
                span.parent.value.spanId === request!.spanId,
            );
            assert.isDefined(child);
            assert.equal(child!.traceId, request!.traceId);
            assert.equal(child!.attributes.get("rpc.method"), method);
            assert.equal(child!.attributes.get("rpc.request_id"), index + 1);
            assert.equal(child!.status._tag, "Ended");
          }
        }
        const failedSend = yield* transport
          .request("thread/start", { value: 1n })
          .pipe(Effect.exit);
        assert.equal(failedSend._tag, "Failure");
        const sendSpans = spans.filter((span) => span.attributes.get("rpc.request_id") === 5);
        assert.deepEqual(
          sendSpans.map((span) => span.name),
          ["CodexAppServerProtocol.request", "CodexAppServerProtocol.request.enqueue"],
        );
        for (const span of sendSpans) {
          assert.equal(span.attributes.get("rpc.method"), "thread/start");
          assert.equal(span.status._tag, "Ended");
          if (span.status._tag === "Ended") assert.equal(span.status.exit._tag, "Failure");
        }
        for (const span of spans) {
          const attrs = JSON.stringify([...span.attributes]);
          assert.notInclude(attrs, "private-payload");
          assert.notInclude(attrs, "private-result");
        }
      }).pipe(Effect.withTracer(tracer));
    },
  );

  it.effect.each([1, 7, 1024])(
    "preserves JSONL framing and UTF-8 across %i-byte input chunks",
    (chunkSize) =>
      Effect.gen(function* () {
        const { stdio, input } = yield* makeInMemoryStdio();
        const notifications: Array<CodexProtocol.CodexAppServerIncomingNotification> = [];
        const rawLines: Array<unknown> = [];
        const termination = yield* Deferred.make<CodexError.CodexAppServerError>();
        yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
          stdio,
          logIncoming: true,
          logger: (event) =>
            Effect.sync(() => {
              if (event.stage === "raw") {
                rawLines.push(event.payload);
              }
            }),
          onNotification: (notification) =>
            Effect.sync(() => {
              notifications.push(notification);
            }),
          onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
        });

        const firstLine = '{"method":"x/first",\r"params":{"text":"hé🙂"}}';
        const secondLine = '{"method":"x/second","params":{"value":2}}';
        const finalLine = '{"method":"x/final","params":{"text":"最後"}}\r';
        const bytes = encoder.encode(`\n \t\r\n${firstLine}\r\n\n${secondLine}\n${finalLine}`);
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          yield* Queue.offer(input, bytes.subarray(offset, offset + chunkSize));
        }
        yield* Queue.end(input);

        assert.instanceOf(
          yield* Deferred.await(termination),
          CodexError.CodexAppServerInputStreamEndedError,
        );
        assert.deepEqual(notifications, [
          { method: "x/first", params: { text: "hé🙂" } },
          { method: "x/second", params: { value: 2 } },
          { method: "x/final", params: { text: "最後" } },
        ]);
        assert.deepEqual(rawLines, [firstLine, secondLine, finalLine]);
      }),
  );

  it.effect.each(["newline-terminated", "unfinished"])(
    "rejects an oversized %s message using UTF-8 bytes before logging or parsing",
    (framing) =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const notifications: Array<CodexProtocol.CodexAppServerIncomingNotification> = [];
        const logged: Array<unknown> = [];
        const termination = yield* Deferred.make<CodexError.CodexAppServerError>();
        let reachedEnd = false;
        const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
          stdio: Stdio.make({
            ...stdio,
            stdin: stdio.stdin.pipe(
              Stream.concat(
                Stream.suspend(() => {
                  reachedEnd = true;
                  return Stream.empty;
                }),
              ),
            ),
          }),
          maxIncomingMessageBytes: 16,
          logIncoming: true,
          logger: (event) =>
            Effect.sync(() => {
              logged.push(event.payload);
            }),
          onNotification: (notification) =>
            Effect.sync(() => {
              notifications.push(notification);
            }),
          onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
        });
        const pending = yield* Effect.forEach(["thread/read", "thread/list"], (method) =>
          transport.request(method, {}).pipe(Effect.forkScoped),
        );
        yield* Effect.forEach(pending, () => Queue.take(output));

        // Two 16-byte lines must survive; the 17-byte line is only 15 UTF-16 code units.
        const firstLine = '{"method":"xé"}';
        const secondLine = '{"method":"x/a"}';
        const bytes = encoder.encode(
          `${firstLine}\n${secondLine}\n{"method":"éé"}${framing === "unfinished" ? "" : "\n"}`,
        );
        // Split a UTF-8 sequence on both sides of the byte limit.
        const firstSplit = bytes.indexOf(0xc3) + 1;
        yield* Queue.offer(input, bytes.subarray(0, firstSplit));
        if (framing === "unfinished") {
          const lastSplit = bytes.lastIndexOf(0xc3) + 1;
          yield* Queue.offer(input, bytes.subarray(firstSplit, lastSplit));
          yield* Queue.offer(input, bytes.subarray(lastSplit));
        } else {
          yield* Queue.offer(input, bytes.subarray(firstSplit));
        }
        yield* Queue.end(input);

        const error = yield* Deferred.await(termination);
        assert.instanceOf(error, CodexError.CodexAppServerTransportError);
        assert.equal(error.operation, "read-input-stream");
        assert.isFalse(reachedEnd, "Must reject the unfinished line before reading EOF");
        for (const response of pending) {
          const failure = yield* Fiber.join(response).pipe(
            Effect.match({
              onFailure: (error) => error,
              onSuccess: () => assert.fail("Expected the oversized message to fail the request"),
            }),
          );
          assert.strictEqual(failure, error);
        }
        assert.deepEqual(notifications, [{ method: "xé" }, { method: "x/a" }]);
        assert.deepEqual(logged, [firstLine, { method: "xé" }, secondLine, { method: "x/a" }]);
      }),
  );

  it.effect("reports a malformed fragmented final line before input stream termination", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });
      const response = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);

      yield* Queue.offer(input, encoder.encode('{"id":1,'));
      yield* Queue.offer(input, encoder.encode('"result":'));
      yield* Queue.end(input);

      const error = yield* Deferred.await(termination);
      assert.instanceOf(error, CodexError.CodexAppServerProtocolParseError);
      assert.equal(error.operation, "decode-wire-message");
      const responseError = yield* Fiber.join(response).pipe(
        Effect.match({
          onFailure: (failure) => failure,
          onSuccess: () => assert.fail("Expected the malformed response to fail the request"),
        }),
      );
      assert.strictEqual(responseError, error);
    }),
  );

  it.effect("keeps processing protocol messages while an approval is pending", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const approvalStarted = yield* Deferred.make<void>();
      const approvalDecision = yield* Deferred.make<{ readonly decision: string }>();
      const notificationReceived = yield* Deferred.make<void>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onRequest: () =>
          Deferred.succeed(approvalStarted, undefined).pipe(
            Effect.andThen(Deferred.await(approvalDecision)),
          ),
        onNotification: () => Deferred.succeed(notificationReceived, undefined).pipe(Effect.asVoid),
      });

      const pendingRequest = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(
        input,
        encoder.encode(
          `${[
            encodeUnknownJsonString({ id: 7, method: "item/tool/requestUserInput", params: {} }),
            encodeUnknownJsonString({ method: "item/agentMessage/delta", params: { delta: "ok" } }),
            encodeUnknownJsonString({ id: 1, result: { threadId: "thread-1" } }),
          ].join("\n")}\n`,
        ),
      );

      yield* Deferred.await(approvalStarted);
      yield* Deferred.await(notificationReceived);
      assert.deepEqual(yield* Fiber.join(pendingRequest), { threadId: "thread-1" });

      yield* Deferred.succeed(approvalDecision, { decision: "accept" });
      assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
        id: 7,
        result: { decision: "accept" },
      });
    }),
  );

  it.effect("rejects incoming requests after the active handler limit is reached", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const handlersStarted = yield* Deferred.make<void>();
      const releaseHandlers = yield* Deferred.make<void>();
      let activeHandlers = 0;
      yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onRequest: () =>
          Effect.sync(() => ++activeHandlers).pipe(
            Effect.flatMap((count) =>
              count === 32
                ? Deferred.succeed(handlersStarted, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Effect.andThen(Deferred.await(releaseHandlers)),
            Effect.as({ decision: "accept" }),
          ),
      });

      const requests = Array.from({ length: 33 }, (_, index) =>
        encodeUnknownJsonString({
          id: index + 1,
          method: "item/tool/requestUserInput",
          params: {},
        }),
      );
      yield* Queue.offer(input, encoder.encode(`${requests.join("\n")}\n`));
      yield* Deferred.await(handlersStarted);

      assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
        id: 33,
        error: {
          code: -32001,
          message: "Too many Codex requests are already active.",
        },
      });
      assert.equal(activeHandlers, 32);

      yield* Deferred.succeed(releaseHandlers, undefined);
      yield* Effect.forEach(Array.from({ length: 32 }), () => Queue.take(output), {
        discard: true,
      });
    }),
  );

  it.effect.each([
    { outcome: "dies", method: "item/tool/requestUserInput", logged: "item/tool/requestUserInput" },
    { outcome: "throws", method: "codex-handler-secret-sentinel", logged: "unknown" },
  ] as const)(
    "answers an incoming request whose handler $outcome, keeping its text out of logs",
    ({ outcome, method, logged: loggedMethod }) =>
      Effect.gen(function* () {
        const secret = "codex-handler-secret-sentinel";
        const defect = Object.assign(new Error(secret), { name: secret });
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const logged: Array<string> = [];
        yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
          stdio,
          onRequest: () => {
            if (outcome === "throws") throw defect;
            return Effect.die(defect);
          },
        }).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ logLevel, message, fiber }) => {
                if (logLevel === "Error") {
                  logged.push(
                    String([message].flat()),
                    JSON.stringify(fiber.getRef(References.CurrentLogAnnotations)),
                  );
                }
              }),
            ]),
          ),
        );

        const request = encodeUnknownJsonString({ id: 1, method, params: {} });
        yield* Queue.offer(
          input,
          encoder.encode(`${request}
`),
        );

        assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
          id: 1,
          error: { code: -32603, message: "Internal error" },
        });
        assert.lengthOf(logged, 2);
        assert.notInclude(logged.join(), secret);
        assert.include(logged.join(), loggedMethod);
      }),
  );

  it.effect("releases a waiting request handler when Codex resolves its request", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onRequest: (request) =>
          request.id === 33 ? Effect.succeed({ decision: "accept" }) : Effect.never,
      });

      const messages = Array.from({ length: 32 }, (_, index) =>
        encodeUnknownJsonString({
          id: index + 1,
          method: "item/commandExecution/requestApproval",
          params: {},
        }),
      );
      for (let requestId = 1; requestId <= 32; requestId++) {
        messages.push(
          encodeUnknownJsonString({
            method: "serverRequest/resolved",
            params: { threadId: "thread-1", requestId },
          }),
        );
      }
      messages.push(
        encodeUnknownJsonString({
          id: 33,
          method: "item/commandExecution/requestApproval",
          params: {},
        }),
      );
      yield* Queue.offer(input, encoder.encode(`${messages.join("\n")}\n`));

      assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
        id: 33,
        result: { decision: "accept" },
      });
    }),
  );

  it.effect("keeps numeric and string request ids apart when Codex resolves one", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const interrupted: Array<string | number> = [];
      yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onRequest: (request) =>
          request.id === 2
            ? Effect.sync(() => ({ interrupted }))
            : Effect.never.pipe(
                Effect.onInterrupt(() => Effect.sync(() => interrupted.push(request.id))),
              ),
      });

      const messages = [
        { id: 1, method: "item/commandExecution/requestApproval", params: {} },
        { id: "1", method: "item/commandExecution/requestApproval", params: {} },
        { method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: "1" } },
        { id: 2, method: "item/commandExecution/requestApproval", params: {} },
      ].map((message) => encodeUnknownJsonString(message));
      yield* Queue.offer(input, encoder.encode(`${messages.join("\n")}\n`));

      assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
        id: 2,
        result: { interrupted: ["1"] },
      });
    }),
  );

  it.effect.each(["stdio", "frame writer"])(
    "skips interrupted requests queued behind a blocked %s",
    (writer) =>
      Effect.gen(function* () {
        const { stdio, output } = yield* makeInMemoryStdio();
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const write = (frame: string | Uint8Array) =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Queue.offer(output, String(frame))),
            Effect.asVoid,
          );
        const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
          stdio: Stdio.make({ ...stdio, stdout: () => Sink.forEach(write) }),
        }).pipe(
          Effect.provideService(
            CodexProtocol.CodexAppServerOutputWriter,
            writer === "stdio" ? undefined : write,
          ),
        );
        yield* transport.notify("block");
        yield* Deferred.await(started);
        const steer = yield* transport
          .request("turn/steer", {})
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Fiber.interrupt(steer);
        yield* transport.notify("next");
        yield* Deferred.succeed(release, undefined);
        assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), { method: "block" });
        assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), { method: "next" });
      }),
  );

  it.effect("drops a queued reply when Codex resolves its request before stdin writes it", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const writerStarted = yield* Deferred.make<void>();
      const releaseWriter = yield* Deferred.make<void>();
      const replyEncoded = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void, CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        logOutgoing: true,
        logger: (event) =>
          event.stage === "decoded" &&
          typeof event.payload === "object" &&
          event.payload !== null &&
          "result" in event.payload
            ? Deferred.succeed(replyEncoded, undefined).pipe(Effect.asVoid)
            : Effect.void,
        onRequest: () =>
          CodexProtocol.trackServerRequestResponse(written).pipe(Effect.as({ decision: "accept" })),
      }).pipe(
        Effect.provideService(CodexProtocol.CodexAppServerOutputWriter, (frame) =>
          Deferred.succeed(writerStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseWriter)),
            Effect.andThen(Queue.offer(output, frame)),
            Effect.asVoid,
          ),
        ),
      );
      const emit = (message: unknown) =>
        Queue.offer(input, encoder.encode(`${encodeUnknownJsonString(message)}\n`));
      yield* transport.notify("block-writer");
      yield* Deferred.await(writerStarted);
      yield* emit({ id: 1, method: "item/commandExecution/requestApproval", params: {} });
      yield* Deferred.await(replyEncoded);
      yield* emit({
        method: "serverRequest/resolved",
        params: { threadId: "thread-1", requestId: 1 },
      });
      const replyFailure = yield* Deferred.await(written).pipe(Effect.flip);
      assert.instanceOf(replyFailure, CodexError.CodexAppServerRequestError);
      yield* transport.notify("next-write");
      yield* Deferred.succeed(releaseWriter, undefined);
      assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), { method: "block-writer" });
      assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), { method: "next-write" });
    }),
  );

  it.effect("interrupts pending request handlers when the protocol terminates", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const approvalStarted = yield* Deferred.make<void>();
      const approvalInterrupted = yield* Deferred.make<void>();
      const terminated = yield* Deferred.make<void>();
      yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onRequest: () =>
          Deferred.succeed(approvalStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(approvalInterrupted, undefined).pipe(Effect.asVoid),
            ),
          ),
        onTermination: () => Deferred.succeed(terminated, undefined).pipe(Effect.asVoid),
      });

      yield* Queue.offer(
        input,
        encodeJsonl({ id: 7, method: "item/tool/requestUserInput", params: {} }),
      );
      yield* Deferred.await(approvalStarted);
      yield* Queue.end(input);

      yield* Deferred.await(approvalInterrupted);
      yield* Deferred.await(terminated);
    }),
  );

  it.effect("rejects outgoing messages after an approval response cannot be encoded", () =>
    Effect.gen(function* () {
      const { stdio: baseStdio, input } = yield* makeInMemoryStdio();
      const terminated = yield* Deferred.make<CodexError.CodexAppServerError>();
      const readerStopped = yield* Deferred.make<void>();
      let notificationCount = 0;
      let requestCount = 0;
      const stdio = Stdio.make({
        args: baseStdio.args,
        stdin: baseStdio.stdin.pipe(
          Stream.ensuring(Deferred.succeed(readerStopped, undefined).pipe(Effect.asVoid)),
        ),
        stdout: baseStdio.stdout,
        stderr: baseStdio.stderr,
      });
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onRequest: () =>
          Effect.sync(() => ++requestCount).pipe(
            Effect.map((count) => (count === 1 ? { invalid: 1n } : { ok: true })),
          ),
        onNotification: () => Effect.sync(() => notificationCount++).pipe(Effect.asVoid),
        onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
      });

      yield* Queue.offer(
        input,
        encodeJsonl({ id: 7, method: "item/tool/requestUserInput", params: {} }),
      );

      const failure = yield* Deferred.await(terminated);
      assert.instanceOf(failure, CodexError.CodexAppServerProtocolParseError);
      const requestFailure = yield* transport.request("thread/read", {}).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected a terminated protocol request to fail"),
        }),
      );
      const notificationFailure = yield* transport.notify("initialized").pipe(Effect.flip);
      assert.strictEqual(requestFailure, failure);
      assert.strictEqual(notificationFailure, failure);
      yield* Deferred.await(readerStopped);

      yield* Queue.offer(
        input,
        encoder.encode(
          `${[
            encodeUnknownJsonString({ method: "x/late-notification" }),
            encodeUnknownJsonString({ id: 8, method: "x/late-request" }),
          ].join("\n")}\n`,
        ),
      );

      assert.equal(notificationCount, 0);
      assert.equal(requestCount, 1);
      assert.equal(yield* Queue.size(input), 1);
    }),
  );

  it.effect("fails pending requests before interrupted handler cleanup completes", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const handlerStarted = yield* Deferred.make<void>();
      const finalizerStarted = yield* Deferred.make<void>();
      const releaseFinalizer = yield* Deferred.make<void>();
      const terminated = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onRequest: () =>
          Deferred.succeed(handlerStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(finalizerStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFinalizer)),
              ),
            ),
          ),
        onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
      });
      const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(input, encodeJsonl({ id: 7, method: "x/approval" }));
      yield* Deferred.await(handlerStarted);
      yield* Queue.end(input);

      const failure = yield* Deferred.await(terminated);
      yield* Deferred.await(finalizerStarted);
      const pendingFailure = yield* Fiber.join(pending).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected the pending request to fail"),
        }),
      );
      assert.strictEqual(pendingFailure, failure);

      yield* Deferred.succeed(releaseFinalizer, undefined);
    }),
  );

  it.effect("correlates response errors with the originating request", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({ stdio });

      const response = yield* transport.request("thread/start", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(
        input,
        encodeJsonl({
          id: 1,
          error: {
            code: -32602,
            message: "Invalid params",
            data: { field: "cwd" },
          },
        }),
      );

      const error = yield* Fiber.join(response).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected Codex App Server request to fail"),
        }),
      );
      assert.instanceOf(error, CodexError.CodexAppServerRequestError);
      assert.deepInclude(error, {
        code: -32602,
        errorMessage: "Invalid params",
        method: "thread/start",
        requestId: "1",
        operation: "receive-response",
      });
    }),
  );

  it.effect(
    "skips stray lines without logging their contents and resets the limit on valid RPC",
    () =>
      Effect.gen(function* () {
        const secret = "codex-wire-secret-sentinel";
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const events: Array<CodexProtocol.CodexAppServerProtocolLogEvent> = [];
        const warnings: string[] = [];
        const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
          stdio,
          logIncoming: true,
          logger: (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
        }).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ logLevel, message, fiber }) => {
                if (logLevel === "Warn")
                  warnings.push(
                    JSON.stringify([message, fiber.getRef(References.CurrentLogAnnotations)]),
                  );
              }),
            ]),
          ),
        );

        const response = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
        yield* Queue.take(output);
        const noise =
          encodeUnknownJsonString({ id: true, method: secret, params: { secret } }) + "\n";
        yield* Queue.offer(
          input,
          encoder.encode(noise.repeat(CodexProtocol.MAX_CONSECUTIVE_STRAY_LINES)),
        );
        yield* Queue.offer(input, encodeJsonl({ method: "x/note" }));
        yield* Queue.offer(input, encoder.encode(`{"secret":"${secret}"\n`));
        yield* Queue.offer(input, encodeJsonl({ id: 1, result: { ok: true } }));
        assert.deepEqual(yield* Fiber.join(response), { ok: true });
        assert.lengthOf(warnings, CodexProtocol.MAX_CONSECUTIVE_STRAY_LINES + 1);
        assert.notInclude(warnings.join(""), secret);

        const event = events.find(({ stage }) => stage === "decode_failed");
        assert.exists(event);
        assert.equal(event.direction, "incoming");
        const payload = event.payload as Record<string, unknown>;
        assert.equal(payload.operation, "decode-wire-message");
        assert.isNumber(payload.issueCount);
        assert.isArray(payload.issueKinds);
        assert.isNumber(payload.maximumPathDepth);
        assert.equal("cause" in payload, false);
        assert.equal("detail" in payload, false);
        assert.notInclude(encodeUnknownJsonString(event), secret);
      }),
  );

  it.effect("rejects only the matching malformed response and ignores ID-only noise", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({ stdio }).pipe(
        Effect.provide(Logger.layer([])),
      );
      const update = yield* transport.request("thread/settings/update").pipe(Effect.forkScoped);
      yield* Queue.take(output);
      const read = yield* transport.request("thread/read").pipe(Effect.forkScoped);
      yield* Queue.take(output);
      const secret = "malformed-response-secret";
      yield* Queue.offer(input, encodeJsonl({ id: 2 }));
      yield* Queue.offer(input, encodeJsonl({ id: 99, error: { message: secret } }));
      yield* Queue.offer(input, encodeJsonl({ id: 1, error: { message: secret } }));
      yield* Queue.offer(input, encodeJsonl({ id: 2, result: { ok: true } }));
      yield* Queue.end(input);

      const error = yield* Fiber.join(update).pipe(Effect.asVoid, Effect.flip);
      assert.instanceOf(error, CodexError.CodexAppServerProtocolParseError);
      assert.deepInclude(error, {
        operation: "route-wire-message",
        requestId: "1",
        presentFields: ["id", "error"],
      });
      assert.notProperty(error, "cause");
      assert.notInclude(encodeUnknownJsonString(error), secret);
      assert.deepEqual(yield* Fiber.join(read), { ok: true });
    }),
  );

  it.effect("fails an outstanding request with safe diagnostics on the 101st stray line", () =>
    Effect.gen(function* () {
      const secret = "codex-unroutable-secret-sentinel";
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({ stdio }).pipe(
        Effect.provide(Logger.layer([])),
      );
      const response = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(
        input,
        encoder.encode("not json\n".repeat(CodexProtocol.MAX_CONSECUTIVE_STRAY_LINES)),
      );
      yield* Queue.offer(
        input,
        encodeJsonl({ id: true, method: "thread/start", params: { token: secret } }),
      );
      const error = yield* Fiber.join(response).pipe(Effect.asVoid, Effect.flip);
      assert.instanceOf(error, CodexError.CodexAppServerProtocolParseError);
      assert.deepInclude(error, {
        operation: "route-wire-message",
        method: "thread/start",
        payloadKind: "object",
        presentFields: ["id", "method", "params"],
      });
      assert.isUndefined(error.requestId);
      assert.notProperty(error, "detail");
      assert.notProperty(error, "cause");
      assert.notInclude(error.message, secret);
    }),
  );

  it.effect("bounds raw streams by count and size for a slow consumer", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const terminated = yield* Deferred.make<void>();
      const handled: Array<string> = [];
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onNotification: (notification) =>
          Effect.sync(() => {
            handled.push(notification.method);
          }),
        onTermination: () => Deferred.succeed(terminated, undefined).pipe(Effect.asVoid),
      });
      const frame = (method: string, megabytes: number) => ({
        method,
        params: { text: "x".repeat(megabytes * 1024 * 1024) },
      });
      for (let index = 0; index < 40; index++) {
        yield* Queue.offer(input, encodeJsonl({ method: `count/${index}` }));
      }
      for (const method of ["size/a", "size/b", "size/c"]) {
        yield* Queue.offer(input, encodeJsonl(frame(method, 6)));
      }
      yield* Queue.offer(input, encodeJsonl({ id: 1, method: "small/request" }));
      yield* Queue.offer(input, encodeJsonl({ id: 2, ...frame("oversized/request", 17) }));
      yield* Queue.end(input);
      yield* Deferred.await(terminated);

      const methods = (messages: ReadonlyArray<{ readonly method: string }>) =>
        messages.map(({ method }) => method);
      // 40 small frames, then 18 MiB of 6 MiB frames: count and then size evict the oldest.
      assert.deepEqual(methods(yield* Stream.runCollect(transport.incomingNotifications)), [
        "size/b",
        "size/c",
      ]);
      // A single frame over the budget is kept alone rather than dropped.
      assert.deepEqual(methods(yield* Stream.runCollect(transport.incomingRequests)), [
        "oversized/request",
      ]);
      // Direct handlers still see every message.
      assert.lengthOf(handled, 43);
    }),
  );

  it.effect("drains buffered raw messages and ends both streams at EOF", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const terminated = yield* Deferred.make<void>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onTermination: () => Deferred.succeed(terminated, undefined).pipe(Effect.asVoid),
      });
      const notification = { method: "x/notice", params: { message: "buffered" } };
      yield* Queue.offer(input, encodeJsonl(notification));
      yield* Queue.end(input);
      yield* Deferred.await(terminated);

      const notifications = yield* Stream.runCollect(transport.incomingNotifications).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      const requests = yield* Stream.runCollect(transport.incomingRequests).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      assert.isDefined(notifications.pollUnsafe());
      assert.isDefined(requests.pollUnsafe());
      assert.deepEqual(yield* Fiber.join(notifications), [notification]);
      assert.deepEqual(yield* Fiber.join(requests), []);
    }),
  );

  it.effect("fails pending requests when input ends while the process is still running", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        terminationError: Effect.never,
      });
      const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);

      yield* Queue.end(input);
      yield* TestClock.adjust("249 millis");
      assert.isUndefined(pending.pollUnsafe());
      yield* TestClock.adjust("1 millis");

      const failure = yield* Fiber.join(pending).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected the pending request to fail"),
        }),
      );
      assert.instanceOf(failure, CodexError.CodexAppServerInputStreamEndedError);
    }),
  );

  it.effect("fails pending requests when the exit status lookup dies", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const defect = new Error("Injected exit status defect");
      const terminated = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        terminationError: Effect.die(defect),
        onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
      });
      const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);

      yield* Queue.end(input);

      const failure = yield* Fiber.join(pending).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected the pending request to fail"),
        }),
      );
      assert.instanceOf(failure, CodexError.CodexAppServerTransportError);
      assert.strictEqual(failure.cause, defect);
      assert.strictEqual(yield* Deferred.await(terminated), failure);
    }),
  );

  it.effect("retires the transport after a defect in the writer", () =>
    Effect.gen(function* () {
      const { stdio: baseStdio } = yield* makeInMemoryStdio();
      const defect = new Error("Injected transport defect");
      const terminated = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio: Stdio.make({
          ...baseStdio,
          stdout: () => Sink.forEach(() => Effect.die(defect)),
        }),
        onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
      });

      const failure = yield* transport.request("thread/read", {}).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected the dead writer to fail the request"),
        }),
      );
      assert.instanceOf(failure, CodexError.CodexAppServerTransportError);
      assert.equal(failure.operation, "write-output-stream");
      assert.strictEqual(failure.cause, defect);
      assert.strictEqual(yield* Deferred.await(terminated), failure);
    }),
  );

  it.effect("does not report normal scope shutdown as a transport failure", () =>
    Effect.gen(function* () {
      let terminations = 0;
      yield* Effect.gen(function* () {
        const { stdio, output } = yield* makeInMemoryStdio();
        const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
          stdio,
          onTermination: () =>
            Effect.sync(() => {
              terminations++;
            }),
        });
        yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
        yield* Queue.take(output);
      }).pipe(Effect.scoped);
      assert.equal(terminations, 0);
    }),
  );

  it.effect("fails pending requests when a write fails while input stays open", () =>
    Effect.gen(function* () {
      const { stdio: baseStdio } = yield* makeInMemoryStdio();
      const writeFailure = PlatformError.systemError({
        _tag: "Unknown",
        module: "Stdio",
        method: "stdout",
        cause: new Error("EPIPE"),
      });
      const terminated = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio: Stdio.make({
          args: baseStdio.args,
          stdin: baseStdio.stdin,
          stdout: () => Sink.forEach(() => Effect.fail(writeFailure)),
          stderr: baseStdio.stderr,
        }),
        onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
      });
      const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);

      const failure = yield* Deferred.await(terminated);
      assert.instanceOf(failure, CodexError.CodexAppServerTransportError);
      assert.equal(failure.operation, "write-output-stream");
      assert.strictEqual(failure.cause, writeFailure);
      for (const request of [Fiber.join(pending), transport.request("thread/read", {})]) {
        const requestFailure = yield* request.pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => assert.fail("Expected the broken transport to reject the request"),
          }),
        );
        assert.strictEqual(requestFailure, failure);
      }
    }),
  );

  it.effect("reports the process exit when a write fails because the process exited", () =>
    Effect.gen(function* () {
      const { stdio: baseStdio } = yield* makeInMemoryStdio();
      const exitError = new CodexError.CodexAppServerProcessExitedError({ code: 1, pid: 123 });
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio: Stdio.make({
          ...baseStdio,
          stdout: () =>
            Sink.forEach(() =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "Stdio",
                  method: "stdout",
                  cause: new Error("EPIPE"),
                }),
              ),
            ),
        }),
        terminationError: Effect.succeed(exitError),
      });

      const failure = yield* transport.request("initialize", {}).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected the exited process to fail the request"),
        }),
      );
      assert.strictEqual(failure, exitError);
    }),
  );

  it.effect("reports a process exit that follows input end", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const exitError = new CodexError.CodexAppServerProcessExitedError({ code: 1, pid: 123 });
      const exited = yield* Deferred.make<CodexError.CodexAppServerError>();
      const termination = yield* Deferred.make<CodexError.CodexAppServerError>();
      yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        terminationError: Deferred.await(exited),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      yield* Queue.end(input);
      yield* TestClock.adjust("100 millis");
      yield* Deferred.succeed(exited, exitError);

      assert.strictEqual(yield* Deferred.await(termination), exitError);
    }),
  );

  it.effect.each(["while connected", "while waiting for the exit status"])(
    "fails an outer request when the scope closes %s",
    (moment) =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const scope = yield* Scope.make();
        const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
          stdio,
          terminationError: Effect.never,
        }).pipe(Scope.provide(scope));
        const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
        yield* Queue.take(output);
        if (moment !== "while connected") {
          yield* Queue.end(input);
          yield* TestClock.adjust("100 millis");
        }
        assert.isUndefined(pending.pollUnsafe());

        yield* Scope.close(scope, Exit.void);

        const failure = yield* Fiber.join(pending).pipe(Effect.asVoid, Effect.flip);
        assert.instanceOf(failure, CodexError.CodexAppServerInputStreamEndedError);
        assert.strictEqual(yield* transport.notify("initialized").pipe(Effect.flip), failure);
      }),
  );

  it.effect("reports the exit when a descendant keeps stdout open", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const exitError = new CodexError.CodexAppServerProcessExitedError({ code: 1, pid: 123 });
      const exited = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        terminationError: Deferred.await(exited),
        watchTermination: Deferred.await(exited),
      });
      const answered = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      const pending = yield* transport
        .request("thread/list", {})
        .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.take(output);
      yield* Deferred.succeed(exited, exitError);

      // Replies the process wrote before it exited are still read.
      yield* TestClock.adjust("249 millis");
      yield* Queue.offer(input, encodeJsonl({ id: 1, result: { ok: true } }));
      assert.deepEqual(yield* Fiber.join(answered), { ok: true });
      assert.isUndefined(pending.pollUnsafe());
      yield* TestClock.adjust("1 millis");
      assert.strictEqual(yield* Fiber.join(pending), exitError);
    }),
  );

  const makeStalledStdio = Effect.gen(function* () {
    const { stdio, input } = yield* makeInMemoryStdio();
    const started = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    return {
      input,
      started,
      release,
      stdio: Stdio.make({
        ...stdio,
        stdout: () =>
          Sink.forEach((chunk: string | Uint8Array) =>
            Queue.offer(started, String(chunk)).pipe(Effect.andThen(Deferred.await(release))),
          ),
      }),
    };
  });

  it.effect.each([
    { limit: "count", writes: 4096, params: undefined },
    { limit: "bytes", writes: 4, params: { text: "x".repeat(300) } },
  ])("fails the connection when a blocked sink reaches the $limit limit", ({ writes, params }) =>
    Effect.gen(function* () {
      const { stdio, started } = yield* makeStalledStdio;
      const terminated = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        ...(params === undefined ? {} : { maxOutgoingBytes: 1_500 }),
        onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
      });
      for (let index = 0; index < writes; index += 1) {
        yield* transport.notify("x/note", params);
      }
      yield* Queue.take(started);

      const failure = yield* transport.notify("x/note", params).pipe(Effect.flip);
      assert.instanceOf(failure, CodexError.CodexAppServerTransportError);
      assert.equal(failure.operation, "write-output-stream");
      assert.strictEqual(yield* Deferred.await(terminated), failure);
    }),
  );

  it.effect("sends a frame over the byte limit when nothing else is waiting", () =>
    Effect.gen(function* () {
      const { stdio, output } = yield* makeInMemoryStdio();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        maxOutgoingBytes: 100,
      });
      yield* transport.notify("x/large", { text: "x".repeat(200) });
      assert.include(yield* Queue.take(output), "x/large");
    }),
  );

  it.effect("fails after a 30 second write stall that cancelled requests cannot extend", () =>
    Effect.gen(function* () {
      const { stdio, started, release } = yield* makeStalledStdio;
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({ stdio });
      const blocked = yield* transport
        .request("thread/read", {})
        .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
      yield* Queue.take(started);
      yield* TestClock.adjust("20 seconds");
      const cancelled = yield* transport
        .request("thread/list", {})
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Fiber.interrupt(cancelled);
      yield* TestClock.adjust("9 seconds");
      assert.isUndefined(blocked.pollUnsafe());
      yield* TestClock.adjust("1 second");

      const failure = yield* Fiber.join(blocked);
      assert.instanceOf(failure, CodexError.CodexAppServerTransportError);
      assert.equal(failure.operation, "write-output-stream");
      yield* Deferred.succeed(release, undefined);
      assert.equal(yield* Queue.size(started), 0);
    }),
  );

  it.effect("keeps an idle connection open and writes nothing queued after it ends", () =>
    Effect.gen(function* () {
      const { stdio, input, started, release } = yield* makeStalledStdio;
      const terminated = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
      });
      yield* TestClock.adjust("1 minute");
      yield* transport.notify("x/in-flight");
      assert.include(yield* Queue.take(started), "x/in-flight");
      yield* transport.notify("x/queued");

      yield* Queue.end(input);
      yield* Deferred.await(terminated);
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust("1 minute");
      assert.equal(yield* Queue.size(started), 0);
    }),
  );

  it.effect("does not settle a numeric request with a string ID", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({ stdio }).pipe(
        Effect.provide(Logger.layer([])),
      );
      const response = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(input, encodeJsonl({ id: "1", result: { wrong: true } }));
      yield* Queue.offer(input, encodeJsonl({ id: "1", error: { message: "malformed" } }));
      yield* Queue.offer(input, encodeJsonl({ id: 1, result: { ok: true } }));
      assert.deepEqual(yield* Fiber.join(response), { ok: true });
    }),
  );

  it.effect("keeps nothing for a raw stream that is not being read when told to discard", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const handled = yield* Queue.unbounded<string>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        discardUnreadMessages: true,
        onNotification: ({ method }) => Queue.offer(handled, method),
      });
      yield* Queue.offer(input, encodeJsonl({ method: "x/unread" }));
      yield* Queue.take(handled);
      const reading = yield* Stream.runCollect(transport.incomingNotifications).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Queue.offer(input, encodeJsonl({ method: "x/read" }));
      yield* Queue.take(handled);
      yield* Queue.end(input);

      assert.deepEqual(yield* Fiber.join(reading), [{ method: "x/read" }]);
      // A reader that arrives after the end finishes instead of waiting.
      assert.deepEqual(yield* Stream.runCollect(transport.incomingNotifications), []);
    }),
  );
});
