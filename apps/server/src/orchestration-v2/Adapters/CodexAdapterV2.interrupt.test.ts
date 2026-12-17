import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as CodexReplay from "effect-codex-app-server/testing/replay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND } from "./codexIdentity.ts";
import * as CodexAdapterV2Testkit from "./CodexAdapterV2.testkit.ts";
import {
  encodeReplayTranscriptJson,
  decodeReplayTranscriptJson,
  encodeStringJson,
  CODEX_TEST_MODEL_SELECTION,
  makeCodexTestTurnInput,
  makeCodexReplayTurn,
  codexReplayPreamble,
  withConfigReads,
  makeCodexReplayTranscript,
  withReplayRequestId,
  makeCodexReplayHarness,
  BG_NATIVE_THREAD,
  BG_NATIVE_TURN,
  BG_COMMAND_ITEM,
  BG_PROMPT,
  backgroundCommandItem,
  backgroundExecTranscript,
} from "./CodexAdapterV2.testkit.ts";
import { provideAdapterTestServices } from "./adapterTestServices.testkit.ts";
import { layerNodePlatform } from "../../testUtils/layers.ts";

describe("CodexAdapterV2 post-settle continuation", () => {
  it.effect.each(["queued", "notification", "response", "queued after Stop"] as const)(
    "delivers Stop when the native turn becomes interruptible via $0",
    (admission) =>
      Effect.gen(function* () {
        const nativeThreadId = "early-stop-thread";
        const nativeTurnId = "early-stop-turn";
        const prompt = "Run a command.";
        const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt });
        const delayedQueue = admission === "queued after Stop";
        const delayedStart = admission === "queued" ? 1_000 : delayedQueue ? 12_000 : 0;
        const startPending = yield* Deferred.make<void>();
        const releaseStart = yield* Deferred.make<void>();
        const startResponse: CodexReplay.CodexAppServerReplayEntry = {
          type: "emit_inbound",
          label: "turn/start",
          frame: {
            id: 3,
            result: { turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }) },
          },
        };
        const transcript = makeCodexReplayTranscript({
          scenario: "early-stop-await-native-start",
          entries: [
            ...preamble.slice(0, -2),
            ...(delayedStart > 0
              ? [
                  {
                    type: "emit_inbound",
                    label: "turn/start/queued",
                    frame: {
                      id: 3,
                      result: {
                        turn: {
                          ...makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
                          startedAt: null,
                        },
                      },
                    },
                  } satisfies CodexReplay.CodexAppServerReplayEntry,
                ]
              : []),
            ...(admission === "response"
              ? [startResponse]
              : [
                  {
                    type: "emit_inbound",
                    label: "turn/started",
                    ...(delayedStart > 0 ? { afterMs: delayedStart } : {}),
                    frame: {
                      method: "turn/started",
                      params: {
                        threadId: nativeThreadId,
                        turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
                      },
                    },
                  } satisfies CodexReplay.CodexAppServerReplayEntry,
                ]),
            {
              type: "expect_outbound",
              label: "turn/interrupt",
              frame: {
                id: 4,
                method: "turn/interrupt",
                params: { threadId: nativeThreadId, turnId: nativeTurnId },
              },
            },
            { type: "emit_inbound", label: "turn/interrupt", frame: { id: 4, result: {} } },
            ...(admission === "notification" ? [startResponse] : []),
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
                },
              },
            },
          ],
        });
        let interruptSent = false;
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              if (method === "turn/interrupt") interruptSent = true;
            }),
          undefined,
          (entry) =>
            (admission === "notification" && entry.label === "turn/started") ||
            (admission === "response" && entry.label === "turn/start") ||
            (delayedQueue && entry.label === "turn/start/queued")
              ? Deferred.succeed(startPending, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseStart)),
                )
              : Effect.void,
        );
        const start = yield* harness.runtime
          .startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("early-stop-attempt"),
              text: prompt,
            }),
          )
          .pipe(Effect.forkScoped);
        if (admission === "queued") {
          yield* Fiber.join(start);
        } else {
          yield* Deferred.await(startPending);
          if (admission === "notification") yield* Fiber.interrupt(start);
        }
        const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CODEX_DRIVER_KIND,
          nativeTurnId,
        });
        const interrupt = yield* harness.runtime
          .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        if (admission === "queued") yield* TestClock.adjust("500 millis");
        assert.isFalse(interruptSent, "Stop must wait for the native turn");
        if (admission === "queued") yield* TestClock.adjust("500 millis");
        else yield* Deferred.succeed(releaseStart, undefined);
        if (delayedQueue) {
          yield* Fiber.join(start);
          yield* TestClock.adjust("11 seconds");
          assert.isUndefined(interrupt.pollUnsafe());
          assert.isFalse(interruptSent);
          yield* TestClock.adjust("1 second");
        }
        yield* Fiber.join(interrupt);
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
        assert.lengthOf(harness.terminalEvents(), 1);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each(["delayed Stop", "Force Stop upgrade"] as const)(
    "targets the right turn during a pending start with a %s",
    (scenario) =>
      Effect.gen(function* () {
        const nativeThreadId = "pending-stop-thread";
        const firstTurnId = "previous-turn";
        const nextTurnId = "pending-turn";
        const prompt = "Continue.";
        const first = codexReplayPreamble({ nativeThreadId, nativeTurnId: firstTurnId, prompt });
        const next = codexReplayPreamble({ nativeThreadId, nativeTurnId: nextTurnId, prompt });
        const startRequested = yield* Deferred.make<void>();
        const releaseResponse = yield* Deferred.make<void>();
        const releaseStarted = yield* Deferred.make<void>();
        const upgrade = scenario === "Force Stop upgrade";
        const nextStatus = upgrade ? "interrupted" : "completed";
        const terminal = (
          id: string,
          status: "interrupted" | "completed",
        ): CodexReplay.CodexAppServerReplayEntry => ({
          type: "emit_inbound",
          label: "turn/completed",
          frame: {
            method: "turn/completed",
            params: { threadId: nativeThreadId, turn: makeCodexReplayTurn({ id, status }) },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "stop-pending-start",
            entries: [
              ...first,
              {
                type: "emit_inbound",
                frame: {
                  method: "item/started",
                  params: {
                    threadId: nativeThreadId,
                    turnId: firstTurnId,
                    item: {
                      type: "imageGeneration",
                      id: "retained-image",
                      revisedPrompt: "An image",
                      status: "inProgress",
                      result: "",
                    },
                  },
                },
              },
              terminal(firstTurnId, "completed"),
              withReplayRequestId(next.at(-3)!, 4),
              {
                type: "emit_inbound",
                label: "next-turn-response",
                frame: {
                  id: 4,
                  result: {
                    turn: {
                      ...makeCodexReplayTurn({ id: nextTurnId, status: "inProgress" }),
                      startedAt: null,
                    },
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "next-turn-started",
                frame: {
                  method: "turn/started",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nextTurnId, status: "inProgress" }),
                  },
                },
              },
              ...(upgrade
                ? ([
                    {
                      type: "expect_outbound",
                      frame: {
                        id: 5,
                        method: "turn/interrupt",
                        params: { threadId: nativeThreadId, turnId: nextTurnId },
                      },
                    },
                    { type: "emit_inbound", frame: { id: 5, result: {} } },
                  ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>)
                : []),
              terminal(nextTurnId, nextStatus),
            ],
          }),
          undefined,
          undefined,
          undefined,
          (entry) =>
            entry.label === "next-turn-response"
              ? Deferred.succeed(startRequested, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseResponse)),
                )
              : entry.label === "next-turn-started"
                ? Deferred.await(releaseStarted)
                : Effect.void,
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("first-stop-attempt"),
          text: prompt,
        });
        yield* harness.runtime.startTurn(turnInput);
        yield* harness.firstTerminal;
        assert.isTrue(yield* harness.hasPendingBackgroundWork);

        const nextStart = yield* harness.runtime
          .startTurn({
            ...turnInput,
            providerTurnOrdinal: 2,
            attemptId: RunAttemptId.make("next-stop-attempt"),
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(startRequested);

        const stop = (providerTurnId: ProviderTurnId) =>
          harness.runtime.interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId,
            requestRuntimeRestart: true,
          });
        if (upgrade) {
          yield* Fiber.interrupt(nextStart);
          const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CODEX_DRIVER_KIND,
            nativeTurnId: nextTurnId,
          });
          const forceStop = yield* stop(providerTurnId).pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Deferred.succeed(releaseResponse, undefined);
          yield* harness.until(() =>
            harness.events.some(
              (event) =>
                event.type === "provider_turn.updated" && event.providerTurn.id === providerTurnId,
            ),
          );
          yield* TestClock.adjust("1 second");
          yield* Deferred.succeed(releaseStarted, undefined);
          yield* Fiber.join(forceStop);
        } else {
          yield* stop(harness.terminalEvents()[0]!.providerTurnId);
          assert.isFalse(yield* harness.hasPendingBackgroundWork);
          yield* Deferred.succeed(releaseResponse, undefined);
          yield* Deferred.succeed(releaseStarted, undefined);
          yield* Fiber.join(nextStart);
        }
        yield* harness.until(() => harness.terminalEvents().length === 2);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed", nextStatus],
        );
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // A completed turn asks Codex which retained commands still have a live terminal.
  const backgroundTerminalLive = (id: number, exited = false) => [
    {
      type: "expect_outbound" as const,
      label: "list-live-background-terminals",
      frame: {
        id,
        method: "thread/backgroundTerminals/list",
        params: { threadId: BG_NATIVE_THREAD },
      },
    },
    {
      type: "emit_inbound" as const,
      label: "list-live-background-terminals",
      frame: { id, result: { data: exited ? [] : [{ processId: "4242" }], nextCursor: null } },
    },
  ];

  it.effect.each([
    { retainContext: false, exited: false },
    { retainContext: true, exited: false },
    { retainContext: false, exited: true },
    { retainContext: true, exited: true },
  ])(
    "ignores command results after native thread closure (persistent tool: $retainContext, exited: $exited)",
    ({ retainContext, exited }) =>
      Effect.gen(function* () {
        const notification = (method: string, params: unknown) => ({
          type: "emit_inbound" as const,
          label: method,
          frame: { method, params },
        });
        const monitor = (status: "inProgress" | "completed") =>
          notification(status === "inProgress" ? "item/started" : "item/completed", {
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            item: {
              type: "dynamicToolCall",
              id: "persistent-monitor",
              namespace: "grok",
              tool: "monitor",
              status,
              arguments: { persistent: true, command: "tail -f" },
            },
          });
        // Replies fence notification handling on the same protocol reader.
        const unsubscribe = (id: number, notifications: ReturnType<typeof notification>[] = []) => [
          {
            type: "expect_outbound" as const,
            label: `unsubscribe-${id}`,
            frame: { id, method: "thread/unsubscribe", params: { threadId: BG_NATIVE_THREAD } },
          },
          ...notifications,
          {
            type: "emit_inbound" as const,
            label: `unsubscribe-result-${id}`,
            frame: { id, result: { status: "notSubscribed" } },
          },
        ];
        const closed = notification("thread/closed", { threadId: BG_NATIVE_THREAD });
        const transcript = makeCodexReplayTranscript({
          scenario: `codex-background-thread-closed-${retainContext}`,
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -2),
            ...(retainContext ? [monitor("inProgress")] : []),
            backgroundExecTranscript.entries.at(-2)!,
            ...backgroundTerminalLive(4, exited),
            ...unsubscribe(5),
            ...unsubscribe(6, [notification("thread/closed", { threadId: "unrelated-thread" })]),
            ...unsubscribe(7, [closed]),
            ...unsubscribe(8, [
              closed,
              notification("item/completed", {
                threadId: BG_NATIVE_THREAD,
                turnId: BG_NATIVE_TURN,
                item: backgroundCommandItem("completed"),
              }),
              ...(retainContext ? [monitor("completed")] : []),
            ]),
          ],
        });
        const stoppedStatus = exited ? "cancelled" : "interrupted";
        const interrupted = yield* Deferred.make<void>();
        const monitorCompleted = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(transcript, (event) => {
          if (event.type !== "turn_item.updated") return Effect.void;
          if (
            event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM &&
            event.turnItem.status === stoppedStatus
          ) {
            return Deferred.succeed(interrupted, undefined);
          }
          return event.turnItem.nativeItemRef?.nativeId === "persistent-monitor" &&
            event.turnItem.status === "completed"
            ? Deferred.succeed(monitorCompleted, undefined)
            : Effect.void;
        });
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-thread-closed"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const unload = harness.runtime.unloadThread!({ providerThread: harness.providerThread });
        if (exited) yield* Deferred.await(interrupted);
        yield* unload;
        assert.equal(yield* harness.hasPendingBackgroundWork, !exited || retainContext);
        yield* unload;
        assert.equal(yield* harness.hasPendingBackgroundWork, !exited || retainContext);
        yield* unload;
        assert.equal(yield* harness.hasPendingBackgroundWork, retainContext);
        yield* Deferred.await(interrupted);
        yield* unload;
        if (retainContext) yield* Deferred.await(monitorCompleted);
        assert.deepEqual(
          {
            items: harness.events.flatMap((event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM
                ? [event.turnItem.status]
                : [],
            ),
            nodes: harness.events.flatMap((event) =>
              event.type === "node.updated" &&
              event.node.nativeItemRef?.nativeId === BG_COMMAND_ITEM
                ? [event.node.status]
                : [],
            ),
            roots: harness.terminalEvents().map((event) => event.status),
            continuations: harness.continuationRequests.length,
          },
          {
            items: ["running", stoppedStatus],
            nodes: ["running", stoppedStatus],
            roots: ["completed"],
            continuations: 0,
          },
        );
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.isFalse(
          yield* harness.runtime.hasPendingBackgroundWorkForThread!(harness.providerThread),
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  const backgroundStopCases = [true, false, "still_running", "thread_unloaded"] as const;

  const makeBackgroundStopTranscript = (terminated: (typeof backgroundStopCases)[number]) => {
    const stillRunning = terminated === "still_running";
    return makeCodexReplayTranscript({
      scenario: `codex-bg-stop-${terminated}`,
      entries: [
        ...backgroundExecTranscript.entries.slice(0, -1),
        ...backgroundTerminalLive(4),
        {
          type: "expect_outbound",
          label: "terminate-background-command",
          frame: {
            id: 5,
            method: "thread/backgroundTerminals/terminate",
            params: { threadId: BG_NATIVE_THREAD, processId: "4242" },
          },
        },
        {
          type: "emit_inbound",
          label: "terminate-background-command",
          frame:
            terminated === "thread_unloaded"
              ? {
                  id: 5,
                  error: { code: -32600, message: `thread not found: ${BG_NATIVE_THREAD}` },
                }
              : { id: 5, result: { terminated: terminated === true } },
        },
        ...(terminated === false || stillRunning
          ? [
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 6,
                  method: "thread/backgroundTerminals/list",
                  params: { threadId: BG_NATIVE_THREAD },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: {
                  id: 6,
                  result: { data: stillRunning ? [{ processId: "4242" }] : [], nextCursor: null },
                },
              },
            ]
          : []),
        ...(stillRunning
          ? [
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 7,
                  method: "thread/backgroundTerminals/terminate",
                  params: { threadId: BG_NATIVE_THREAD, processId: "4242" },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: { id: 7, result: { terminated: false } },
              },
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 8,
                  method: "thread/backgroundTerminals/list",
                  params: { threadId: BG_NATIVE_THREAD },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: { id: 8, result: { data: [{ processId: "4242" }], nextCursor: null } },
              },
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 9,
                  method: "thread/backgroundTerminals/terminate",
                  params: { threadId: BG_NATIVE_THREAD, processId: "4242" },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: { id: 9, result: { terminated: true } },
              },
            ]
          : []),
        backgroundExecTranscript.entries.at(-1)!,
      ],
    });
  };

  it.effect.each(backgroundStopCases)(
    "stops a command after root completion when termination returns %s",
    (terminated) => {
      const stillRunning = terminated === "still_running";
      const transcript = makeBackgroundStopTranscript(terminated);
      return Effect.gen(function* () {
        const stopped = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(transcript, (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "interrupted"
            ? Deferred.succeed(stopped, undefined)
            : Effect.void,
        );
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-bg-stop"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const terminal = harness.terminalEvents()[0]!;
        assert.equal(terminal.status, "completed");
        assert.isTrue(yield* harness.hasPendingBackgroundWork);
        assert.isFalse(
          yield* harness.runtime.hasPendingBackgroundWorkForThread!({
            ...harness.providerThread,
            id: ProviderThreadId.make("unrelated-provider-thread"),
          }),
        );
        if (stillRunning) {
          const failed = yield* harness.runtime
            .interruptTurn({
              providerThread: harness.providerThread,
              providerTurnId: terminal.providerTurnId,
              requestRuntimeRestart: true,
            })
            .pipe(Effect.exit);
          assert.equal(failed._tag, "Failure");
          assert.isTrue(yield* harness.hasPendingBackgroundWork);
        }
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: stillRunning
            ? ProviderTurnId.make("later-completed-turn")
            : terminal.providerTurnId,
          requestRuntimeRestart: true,
        });
        yield* Deferred.await(stopped);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.lengthOf(harness.terminalEvents(), 1);
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
        assert.lengthOf(harness.continuationRequests, 0);
      }).pipe(provideAdapterTestServices);
    },
  );

  it.effect("stops a completed run's background command without a client-supplied run", () => {
    const transcript = makeBackgroundStopTranscript(true);
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bg-stop-workspace-" });
      const localTranscript = yield* decodeReplayTranscriptJson(
        (yield* encodeReplayTranscriptJson(transcript)).replaceAll(
          yield* encodeStringJson("/workspace"),
          yield* encodeStringJson(cwd),
        ),
      );
      const replayDriver = yield* CodexReplay.makeReplayDriver(
        withConfigReads(localTranscript, "Background stop"),
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      assert.equal(
        Number(yield* spawner.exitCode(ChildProcess.make("git", ["init", "--quiet"], { cwd }))),
        0,
      );
      assert.equal(
        Number(
          yield* spawner.exitCode(
            ChildProcess.make(
              "git",
              [
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "--allow-empty",
                "--quiet",
                "-m",
                "Initial commit",
              ],
              { cwd },
            ),
          ),
        ),
        0,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:background-stop");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-background-stop"),
          threadId,
          projectId: ProjectId.make("project:background-stop"),
          title: "Background stop",
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const completed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-background-stop"),
          threadId,
          messageId: MessageId.make("message:background-stop"),
          text: BG_PROMPT,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        assert.isNull((yield* Ref.get(replayDriver.state)).failure);
        yield* Fiber.join(completed);
        yield* worker.drain();
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs.at(-1)!;
        assert.equal(run.status, "completed");
        assert.equal(
          (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks?.length,
          1,
        );
        const stopped = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "command_execution" &&
              event.payload.status === "interrupted",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-background-command"),
          threadId,
        });
        yield* worker.drain();
        yield* Fiber.join(stopped);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
          "completed",
        );
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
          [],
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "codex-background-stop", runtimePolicyOverride: { cwd } },
            CodexAdapterV2Testkit.layer({
              transcript: localTranscript,
              driver: replayDriver,
            }),
            { runEffectWorker: false },
          ),
        ),
      );
    }).pipe(Effect.provide(layerNodePlatform));
  });

  it.effect("ends a background command when its Codex process is gone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bg-stale-workspace-" });
      const staleTranscript = makeCodexReplayTranscript({
        scenario: "codex-bg-stop-untracked",
        entries: [
          ...backgroundExecTranscript.entries.slice(0, -1),
          { type: "runtime_exit", status: "success" },
        ],
      });
      const localTranscript = yield* decodeReplayTranscriptJson(
        (yield* encodeReplayTranscriptJson(staleTranscript)).replaceAll(
          yield* encodeStringJson("/workspace"),
          yield* encodeStringJson(cwd),
        ),
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      for (const args of [
        ["init", "--quiet"],
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "--quiet",
          "-m",
          "Initial commit",
        ],
      ]) {
        assert.equal(Number(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }))), 0);
      }
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:background-stop-untracked");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-background-stop-untracked"),
          threadId,
          projectId: ProjectId.make("project:background-stop-untracked"),
          title: "Background stop untracked",
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        const interrupted = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "command_execution" &&
              event.payload.status === "interrupted",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-background-stop-untracked"),
          threadId,
          messageId: MessageId.make("message:background-stop-untracked"),
          text: BG_PROMPT,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        yield* Fiber.join(settled);
        yield* Fiber.join(interrupted);
        yield* worker.drain();
        // regression: #37290 the command stayed running, and the thread waiting, until Stop.
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          projection.turnItems.flatMap((item) =>
            item.type === "command_execution" ? [item.status] : [],
          ),
          ["interrupted"],
        );
        assert.equal(projection.runs.at(-1)?.status, "completed");
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
          [],
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "codex-background-stop-untracked", runtimePolicyOverride: { cwd } },
            CodexAdapterV2Testkit.layer({
              transcript: withConfigReads(localTranscript, "Background stop untracked"),
            }),
            { runEffectWorker: false },
          ),
        ),
      );
    }).pipe(Effect.provide(layerNodePlatform)),
  );

  const INTERRUPT_SCENARIO = "codex-interrupt-mid-command";

  const INTERRUPT_NATIVE_THREAD = "native-codex-interrupt-thread";

  const INTERRUPT_NATIVE_TURN = "native-codex-interrupt-turn";

  const INTERRUPT_COMMAND_ITEM = "exec-codex-interrupt-command";

  const INTERRUPT_COMMAND_ITEM_TWO = "exec-codex-interrupt-command-two";

  const INTERRUPT_CHILD_COMMAND_ITEM = "exec-codex-interrupt-child-command";

  const INTERRUPT_CHILD_NATIVE_THREAD = "native-codex-interrupt-child-thread";

  const INTERRUPT_CHILD_NATIVE_TURN = "native-codex-interrupt-child-turn";

  const INTERRUPT_LATE_CHILD_NATIVE_TURN = "native-codex-interrupt-late-child-turn";

  const INTERRUPT_COMMAND = "bash -c 'sleep 30; echo SHOULD_NOT_FINISH_CMD_INTERRUPT_FIXTURE'";

  const INTERRUPT_COMMAND_TWO = "bash -c 'sleep 20; echo SECOND_COMMAND'";

  const INTERRUPT_PROMPT = "Run a long foreground command and wait until interrupted.";

  const interruptCommandItem = (status: "inProgress" | "completed"): Record<string, unknown> => ({
    type: "commandExecution",
    id: INTERRUPT_COMMAND_ITEM,
    command: INTERRUPT_COMMAND,
    cwd: "/workspace",
    processId: "57680",
    source: "unifiedExecStartup",
    status,
    commandActions: [{ type: "unknown", command: INTERRUPT_COMMAND }],
    aggregatedOutput: status === "completed" ? "SHOULD_NOT_FINISH_CMD_INTERRUPT_FIXTURE\n" : null,
    exitCode: status === "completed" ? 0 : null,
    durationMs: status === "completed" ? 30_000 : null,
  });

  const interruptMidCommandTranscript = makeCodexReplayTranscript({
    scenario: INTERRUPT_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: INTERRUPT_NATIVE_THREAD,
        nativeTurnId: INTERRUPT_NATIVE_TURN,
        prompt: INTERRUPT_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/command",
        frame: {
          method: "item/started",
          params: {
            item: interruptCommandItem("inProgress"),
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt",
        frame: {
          id: 4,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt",
        frame: { id: 4, result: {} },
      },
      {
        type: "emit_inbound",
        label: "item/started/command-two-after-interrupt-response",
        frame: {
          method: "item/started",
          params: {
            item: {
              ...interruptCommandItem("inProgress"),
              id: INTERRUPT_COMMAND_ITEM_TWO,
              command: INTERRUPT_COMMAND_TWO,
              processId: "57681",
              commandActions: [{ type: "unknown", command: INTERRUPT_COMMAND_TWO }],
            },
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            startedAtMs: 1782622440600,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_NATIVE_TURN,
              status: "interrupted",
            }),
          },
        },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/one",
        frame: {
          id: 5,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_NATIVE_THREAD, processId: "57680" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/one",
        frame: { id: 5, result: { terminated: false } },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/list/after-false",
        frame: {
          id: 6,
          method: "thread/backgroundTerminals/list",
          params: { threadId: INTERRUPT_NATIVE_THREAD },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/list/after-false",
        frame: { id: 6, result: { data: [], nextCursor: null } },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/two",
        frame: {
          id: 7,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_NATIVE_THREAD, processId: "57681" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/two",
        frame: { id: 7, result: { terminated: true } },
      },
      {
        type: "emit_inbound",
        label: "item/completed/command-late",
        afterMs: 30_000,
        frame: {
          method: "item/completed",
          params: {
            item: interruptCommandItem("completed"),
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            completedAtMs: 1782622465500,
          },
        },
      },
    ],
  });

  it.effect("contains commands that start before and after the interrupt response", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(interruptMidCommandTranscript);
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-interrupt-mid-command"),
          text: INTERRUPT_PROMPT,
        }),
      );

      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "running",
        ),
      );

      const providerTurnId = harness.events.find(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_turn.updated" }
        > => event.type === "provider_turn.updated",
      )?.providerTurn.id;
      assert.isDefined(providerTurnId);

      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId,
      });

      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");

      const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");
      assert.isAtLeast(terminalIndex, 0);

      let lastCommandBeforeTerminal:
        | Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>
        | undefined;
      for (let index = 0; index < terminalIndex; index++) {
        const event = harness.events[index];
        if (event?.type === "turn_item.updated" && event.turnItem.type === "command_execution") {
          lastCommandBeforeTerminal = event;
        }
      }
      assert.isDefined(lastCommandBeforeTerminal);
      assert.equal(lastCommandBeforeTerminal.turnItem.status, "interrupted");
      assert.isNotNull(lastCommandBeforeTerminal.turnItem.completedAt);

      const interruptedCommandsBeforeTerminal = harness.events
        .slice(0, terminalIndex)
        .flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "interrupted"
            ? [event.turnItem.input]
            : [],
        )
        .sort();
      assert.deepEqual(
        interruptedCommandsBeforeTerminal,
        [INTERRUPT_COMMAND, INTERRUPT_COMMAND_TWO].sort(),
      );

      const interruptedCommandIndex = harness.events.findIndex(
        (event, index) =>
          index < terminalIndex &&
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "interrupted",
      );
      assert.isAbove(
        terminalIndex,
        interruptedCommandIndex,
        "command terminalization must precede turn.terminal",
      );

      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.lengthOf(harness.continuationRequests, 0);

      yield* TestClock.adjust("30 seconds");
      for (let attempt = 0; attempt < 100; attempt++) {
        yield* Effect.yieldNow;
      }
      assert.lengthOf(harness.continuationRequests, 0);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.lengthOf(harness.terminalEvents(), 1);

      const postTerminalCommandUpdates = harness.events.filter(
        (event, index) =>
          index > terminalIndex &&
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution",
      );
      assert.lengthOf(
        postTerminalCommandUpdates,
        0,
        "late item/completed after interrupt must not project",
      );

      const commandUpdates = harness.events.filter(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "turn_item.updated" }
        > => event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
      );
      assert.isAtLeast(commandUpdates.length, 2, "start + interrupt terminalization");
      assert.equal(commandUpdates[commandUpdates.length - 1]?.turnItem.status, "interrupted");
    }).pipe(provideAdapterTestServices),
  );

  const interruptSubagentCommandTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-subagent-command",
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: INTERRUPT_NATIVE_THREAD,
        nativeTurnId: INTERRUPT_NATIVE_TURN,
        prompt: INTERRUPT_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/completed/subAgentActivity-started",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "subAgentActivity",
              id: "call-codex-interrupt-subagent",
              kind: "started",
              agentThreadId: INTERRUPT_CHILD_NATIVE_THREAD,
              agentPath: "/root/stop_hold",
            },
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/started/child",
        frame: {
          method: "turn/started",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_CHILD_NATIVE_TURN,
              status: "inProgress",
            }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/started/child-command",
        frame: {
          method: "item/started",
          params: {
            item: {
              ...interruptCommandItem("inProgress"),
              id: INTERRUPT_CHILD_COMMAND_ITEM,
              processId: "57682",
            },
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_CHILD_NATIVE_TURN,
            startedAtMs: 1782622441500,
          },
        },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt/root",
        frame: {
          id: 4,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/root",
        frame: { id: 4, result: {} },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt/child",
        frame: {
          id: 5,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_CHILD_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/child",
        frame: { id: 5, result: {} },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/child",
        frame: {
          id: 6,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_CHILD_NATIVE_THREAD, processId: "57682" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/child",
        frame: { id: 6, result: { terminated: true } },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/root",
        frame: {
          method: "turn/completed",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: INTERRUPT_NATIVE_TURN, status: "interrupted" }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/child-completed-race",
        frame: {
          method: "turn/completed",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_CHILD_NATIVE_TURN,
              status: "completed",
            }),
          },
        },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  const assertChildProviderTerminalBeforeRoot = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
    rootThreadId: ThreadId,
  ) => {
    const terminalIndex = events.findIndex((event) => event.type === "turn.terminal");
    const childProviderTurnIndex = events.findIndex(
      (event) =>
        event.type === "provider_turn.updated" &&
        event.threadId !== rootThreadId &&
        event.providerTurn.status === "interrupted",
    );
    const childProviderThreadIndex = events.findIndex(
      (event) =>
        event.type === "provider_thread.updated" &&
        event.providerThread.appThreadId !== rootThreadId &&
        event.providerThread.status === "idle",
    );
    assert.isAtLeast(childProviderTurnIndex, 0, "child provider turn must terminalize");
    assert.isAtLeast(childProviderThreadIndex, 0, "child provider thread must become idle");
    assert.isAbove(
      terminalIndex,
      childProviderTurnIndex,
      "child provider turn must terminalize before the root run",
    );
    assert.isAbove(
      terminalIndex,
      childProviderThreadIndex,
      "child provider thread must become idle before the root run",
    );
  };

  it.effect("contains descendant commands and keeps Stop authoritative", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(interruptSubagentCommandTranscript);
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-interrupt-subagent-command"),
          text: INTERRUPT_PROMPT,
        }),
      );
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
            event.turnItem.status === "running",
        ),
      );
      const providerTurnId = harness.events.find(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_turn.updated" }
        > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
      )?.providerTurn.id;
      assert.isDefined(providerTurnId);

      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId,
      });

      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
      const childCommandUpdates = harness.events.filter(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "turn_item.updated" }
        > =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM,
      );
      assert.equal(childCommandUpdates.at(-1)?.turnItem.status, "interrupted");
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "interrupted");
      assert.isDefined(
        harness
          .subagentUpdates()
          .find((event) => event.subagent.status === "running" && event.subagent.progress),
        "a running native subagent reports its child's current command as progress",
      );
      assertChildProviderTerminalBeforeRoot(harness.events, harness.threadId);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("settles a child that started and ended before spawn registration", () =>
    Effect.gen(function* () {
      const entries = interruptSubagentCommandTranscript.entries;
      const spawn = entries.findIndex(
        (entry) =>
          entry.type === "emit_inbound" &&
          entry.label === "item/completed/subAgentActivity-started",
      );
      const completed = (threadId: string, id: string, status: "completed" | "interrupted") => ({
        type: "emit_inbound" as const,
        label: "completed-" + id,
        frame: {
          method: "turn/completed",
          params: { threadId, turn: makeCodexReplayTurn({ id, status }) },
        },
      });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "child-completion-before-spawn",
          entries: [
            ...entries.slice(0, spawn),
            entries[spawn + 1]!,
            completed(INTERRUPT_CHILD_NATIVE_THREAD, INTERRUPT_CHILD_NATIVE_TURN, "completed"),
            entries[spawn]!,
            completed(INTERRUPT_NATIVE_THREAD, INTERRUPT_NATIVE_TURN, "interrupted"),
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("early-child"),
          text: INTERRUPT_PROMPT,
        }),
      );
      yield* harness.firstTerminal;
      assert.deepEqual(
        harness.events.flatMap((e) =>
          e.type === "provider_turn.updated" &&
          e.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_CHILD_NATIVE_TURN
            ? [e.providerTurn.status]
            : [],
        ),
        ["running", "completed"],
      );
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
    }).pipe(provideAdapterTestServices),
  );

  const rootCompletionIndex = interruptSubagentCommandTranscript.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
  );

  const interruptLateSubagentTurnTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-late-subagent-turn",
    entries: [
      ...interruptSubagentCommandTranscript.entries.slice(0, rootCompletionIndex),
      {
        type: "emit_inbound",
        label: "turn/started/late-child",
        frame: {
          method: "turn/started",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_LATE_CHILD_NATIVE_TURN,
              status: "inProgress",
            }),
          },
        },
      },
      ...interruptSubagentCommandTranscript.entries.slice(rootCompletionIndex, -1),
      {
        type: "expect_outbound",
        label: "turn/interrupt/late-child",
        frame: {
          id: 7,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_LATE_CHILD_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/late-child",
        frame: { id: 7, result: {} },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  it.effect("interrupts descendants that start after the initial Stop snapshot", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(interruptLateSubagentTurnTranscript);
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-interrupt-late-subagent-turn"),
          text: INTERRUPT_PROMPT,
        }),
      );
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
            event.turnItem.status === "running",
        ),
      );
      const providerTurnId = harness.events.find(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_turn.updated" }
        > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
      )?.providerTurn.id;
      assert.isDefined(providerTurnId);

      const interruptFiber = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_NATIVE_TURN,
        ),
      );
      yield* Fiber.join(interruptFiber);

      yield* harness.awaitTerminal(1);
      const lateChildUpdates = harness.events.filter(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_turn.updated" }
        > =>
          event.type === "provider_turn.updated" &&
          event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_NATIVE_TURN,
      );
      assert.equal(lateChildUpdates.at(-1)?.providerTurn.status, "interrupted");
      assertChildProviderTerminalBeforeRoot(harness.events, harness.threadId);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(provideAdapterTestServices),
  );

  const interruptSubagentTurnAfterStopTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-subagent-turn-after-stop",
    entries: [
      ...interruptSubagentCommandTranscript.entries.slice(0, -1),
      {
        type: "emit_inbound",
        label: "turn/started/child-after-stop",
        frame: {
          method: "turn/started",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_LATE_CHILD_NATIVE_TURN,
              status: "inProgress",
            }),
          },
        },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt/child-after-stop",
        frame: {
          id: 7,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_LATE_CHILD_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/child-after-stop",
        frame: { id: 7, result: {} },
      },
      {
        type: "emit_inbound",
        label: "thread/goal/updated/root",
        frame: {
          method: "thread/goal/updated",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: null,
            goal: {
              threadId: INTERRUPT_NATIVE_THREAD,
              objective: INTERRUPT_PROMPT,
              status: "paused",
              tokenBudget: null,
              tokensUsed: 0,
              timeUsedSeconds: 0,
              createdAt: 1782622440,
              updatedAt: 1782622450,
            },
          },
        },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  it.effect(
    "keeps reading notifications while interrupting a child turn that starts after Stop",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(interruptSubagentTurnAfterStopTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-interrupt-subagent-turn-after-stop"),
            text: INTERRUPT_PROMPT,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
              event.turnItem.status === "running",
          ),
        );
        const providerTurnId = harness.events.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
        )?.providerTurn.id;
        assert.isDefined(providerTurnId);

        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId,
        });
        yield* harness.awaitTerminal(1);

        // The TestClock never reaches the interrupt's timeout, so this arrives only
        // if the reader is free to read the interrupt response and the frame after it.
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.status === "paused",
          ),
        );
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_NATIVE_TURN,
          ),
        );
      }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    "Codex completes it later",
    "Codex completes it after the first Stop fails",
    "its thread is unloaded",
    "Codex completes it after the session's Stop deadline",
    "Codex completes it after a second Stop fails",
  ] as const)("keeps a turn open after an unconfirmed Stop until %s", (ending) =>
    Effect.gen(function* () {
      const nativeThreadId = "unconfirmed-stop-thread";
      const nativeTurnId = "unconfirmed-stop-turn";
      const usage = {
        totalTokens: 15,
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 5,
        reasoningOutputTokens: 1,
      };
      const pastDeadline = ending === "Codex completes it after the session's Stop deadline";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: `unconfirmed-stop-${ending.length}`,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
            {
              type: "expect_outbound",
              label: "turn/interrupt",
              frame: {
                id: 4,
                method: "turn/interrupt",
                params: { threadId: nativeThreadId, turnId: nativeTurnId },
              },
            },
            {
              type: "emit_inbound",
              label: "still working",
              frame: {
                method: "thread/tokenUsage/updated",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  tokenUsage: { total: usage, last: usage, modelContextWindow: 200_000 },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/interrupt",
              // A slow acknowledgement leaves the adapter's own wait running past the deadline.
              ...(pastDeadline ? { afterMs: 6_000 } : {}),
              frame:
                ending === "Codex completes it after the first Stop fails"
                  ? { id: 4, error: { code: -32603, message: "internal error" } }
                  : { id: 4, result: {} },
            },
            ...(ending === "its thread is unloaded"
              ? ([
                  {
                    type: "expect_outbound",
                    label: "thread/unsubscribe",
                    frame: {
                      id: 5,
                      method: "thread/unsubscribe",
                      params: { threadId: nativeThreadId },
                    },
                  },
                  {
                    type: "emit_inbound",
                    label: "thread/unsubscribe",
                    frame: { id: 5, result: { status: "unsubscribed" } },
                  },
                ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>)
              : ([
                  ...(ending === "Codex completes it after a second Stop fails"
                    ? ([
                        {
                          type: "expect_outbound",
                          label: "turn/interrupt/second",
                          frame: {
                            id: 5,
                            method: "turn/interrupt",
                            params: { threadId: nativeThreadId, turnId: nativeTurnId },
                          },
                        },
                        {
                          type: "emit_inbound",
                          label: "turn/interrupt/second",
                          frame: { id: 5, error: { code: -32603, message: "internal error" } },
                        },
                      ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>)
                    : []),
                  {
                    type: "emit_inbound",
                    label: "turn/completed",
                    afterMs: 20_000,
                    frame: {
                      method: "turn/completed",
                      params: {
                        threadId: nativeThreadId,
                        turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                      },
                    },
                  },
                ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>)),
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-unconfirmed-stop"),
          text: "work",
        }),
      );
      const stopping = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CODEX_DRIVER_KIND,
            nativeTurnId,
          }),
        })
        .pipe(
          // The session manager bounds every Stop the same way.
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () => Effect.fail({ _tag: "SessionStopDeadline" } as const),
          }),
          Effect.result,
          Effect.forkScoped,
        );
      // Codex received the interrupt and kept reporting work on the turn.
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.tokenUsage?.usedTokens === usage.totalTokens,
        ),
      );
      yield* TestClock.adjust(pastDeadline ? "15 seconds" : "10 seconds");

      const stopped = yield* Fiber.join(stopping);
      assert.equal(
        stopped._tag === "Failure" ? stopped.failure._tag : "confirmed",
        pastDeadline ? "SessionStopDeadline" : "ProviderAdapterInterruptTimeoutError",
      );
      assert.deepEqual(harness.terminalEvents(), []);

      if (ending === "Codex completes it after a second Stop fails") {
        const second = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
              driver: CODEX_DRIVER_KIND,
              nativeTurnId,
            }),
          })
          .pipe(Effect.result);
        assert.equal(second._tag, "Failure");
        assert.deepEqual(harness.terminalEvents(), []);
      }
      if (ending === "its thread is unloaded") {
        yield* harness.runtime.unloadThread!({ providerThread: harness.providerThread });
      } else {
        yield* TestClock.adjust("20 seconds");
      }
      yield* harness.awaitTerminal(1);
      assert.deepEqual(
        harness.terminalEvents().map((event) => event.status),
        ["interrupted"],
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );
});
