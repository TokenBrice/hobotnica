import { makeAcpSnapshotOracle } from "../testkit/acpSnapshotOracle.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ChildProcess from "effect/process/ChildProcess";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import { ACP_SESSION_MODE_OPTION_ID } from "@hobotnica/provider-acp/server/sessionConfig";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2RuntimeInput,
} from "@hobotnica/provider-acp/server/adapter";
import { acpScopedNativeId, parseUnifiedCgroupPath } from "@hobotnica/provider-acp/testing";
import { toMockAgentEnv } from "../../testUtils/bundledAcpAgents.ts";
import {
  openAcpTestSession,
  makeTurnInput,
  useBundledAcpAgents,
  layerTest,
  bundledMockAgentPath,
  ACP_TEST_DRIVER,
  makeMockRuntime,
  makePromptInactivityHarness,
  rawProtocolMethod,
  rawProtocolRequest,
  rawProtocolRequestParam,
  rawProtocolPromptTextBlocks,
  pollProtocolMethods,
} from "./AcpAdapterV2.testkit.ts";

it.effect("detaches owned ACP processes on POSIX hosts but not on Windows", () =>
  Effect.gen(function* () {
    for (const [platform, expected] of [
      ["win32", false],
      ["linux", true],
    ] as const) {
      let detached: boolean | undefined;
      yield* AcpSessionRuntime.make({
        spawn: { command: "acp-agent", args: [] },
        cwd: process.cwd(),
        clientInfo: { name: "test", version: "1" },
        ownDetachedProcessGroup: true,
        processGroupPlatform: platform,
      }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) detached = command.options.detached;
            return Effect.die("spawn stopped by test");
          }),
        ),
        Effect.scoped,
        Effect.exit,
      );
      assert.equal(detached, expected, platform);
    }
  }).pipe(Effect.provide(layerTest)),
);

describe("AcpAdapterV2", () => {
  useBundledAcpAgents();

  it.live("projects scripted session updates inside the openSession startup drain", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-startup-drain");
      const threadId = ThreadId.make("thread-acp-startup-drain");
      const oracle = makeAcpSnapshotOracle();
      const adapter = yield* makeAcpAdapterV2({
        testHooks: { onSnapshotState: oracle.onSnapshotState },
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => {
              let sessionId: string | undefined;
              let update: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
              return {
                ...runtime,
                start: () =>
                  runtime.start().pipe(
                    Effect.tap((started) =>
                      Effect.sync(() => {
                        sessionId = started.sessionId;
                      }),
                    ),
                  ),
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    update = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                drainEvents: Effect.gen(function* () {
                  if (sessionId === undefined || update === undefined) {
                    return yield* Effect.die(
                      "Startup drain ran before installing the ACP subscriber",
                    );
                  }
                  yield* update({
                    sessionId,
                    update: { sessionUpdate: "usage_update", used: 123, size: 456 },
                  });
                  yield* update({
                    sessionId,
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Delivered during startup" },
                    },
                  });
                  yield* runtime.drainEvents;
                }).pipe(Effect.orDie),
              };
            },
          }),
        },
      });
      const { providerThread } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-startup-drain"),
      });
      assert.equal(providerThread.contextUsage?.usedTokens, 123);
      const snapshot = yield* oracle.read;
      assert.deepEqual(
        snapshot.messages.map((message) => message.text),
        ["Delivered during startup"],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("runs ACP flavor hooks at startup, prompt, shutdown, and open failure", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const mark = (call: string) =>
        Effect.sync(() => {
          calls.push(call);
        });
      const startupError = EffectAcpErrors.AcpRequestError.internalError("Sign-in required");
      const instanceId = ProviderInstanceId.make("acp-test-flavor-hooks");
      const threadId = ThreadId.make("thread-acp-flavor-hooks");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          withRuntimeStartup: (startup) =>
            mark("startup entered").pipe(
              Effect.andThen(startup),
              Effect.tap(() => mark("startup returned")),
            ),
          registerExtensions: () => mark("extensions registered"),
          steersWithPrompt: () => {
            calls.push("steering negotiated");
            return true;
          },
          applyModelSelection: () => mark("model applied").pipe(Effect.as(undefined)),
          buildAttachmentPrompt: ({ text }) => mark(`attachments for ${text}`).pipe(Effect.as([])),
          watchPromptOutcome: () =>
            mark("watch installed").pipe(
              Effect.as((result) =>
                mark(`checked ${result.stopReason}`).pipe(Effect.as(undefined)),
              ),
            ),
          assertComplete: mark("session closed"),
          requiresSignIn: (cause) => {
            calls.push("sign-in checked");
            return cause === startupError;
          },
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime, ordinal) => ({
              ...runtime,
              start: () =>
                mark("native startup").pipe(
                  Effect.andThen(
                    ordinal === 1 ? Effect.suspend(runtime.start) : Effect.fail(startupError),
                  ),
                ),
              drainEvents: mark("startup drain").pipe(Effect.andThen(runtime.drainEvents)),
              prompt: () => mark("prompt sent").pipe(Effect.as({ stopReason: "end_turn" })),
            }),
          }),
        },
      });
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const openInput = {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-flavor-hooks"),
        modelSelection,
        runtimePolicy,
      };
      yield* Effect.gen(function* () {
        const runtime = yield* adapter.openSession(openInput);
        assert.isTrue(runtime.providerSession.capabilities.turns.supportsActiveSteering);
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        for (const ordinal of [1, 2]) {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal,
              messageText: `turn ${ordinal}`,
            }),
          );
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runDrain,
          );
        }
      }).pipe(Effect.scoped);
      const failure = yield* adapter.openSession(openInput).pipe(Effect.flip, Effect.scoped);
      if (failure._tag !== "ProviderAdapterOpenSessionError") {
        return assert.fail(
          "expected the ACP startup error to be wrapped as an open-session failure",
        );
      }
      assert.isTrue(failure.requiresSignIn);
      assert.deepEqual(calls, [
        "startup entered",
        "extensions registered",
        "native startup",
        "startup returned",
        "startup drain",
        "steering negotiated",
        "model applied",
        "attachments for turn 1",
        "watch installed",
        "prompt sent",
        "checked end_turn",
        "attachments for turn 2",
        "watch installed",
        "prompt sent",
        "checked end_turn",
        "session closed",
        "startup entered",
        "extensions registered",
        "native startup",
        "sign-in checked",
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("fails an end_turn the outcome check rejects and restarts before the next turn", () =>
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const instanceId = ProviderInstanceId.make("acp-test-prompt-outcome");
      const threadId = ThreadId.make("thread-acp-prompt-outcome");
      const quota = {
        class: "usage_limit",
        message: "Quota reached.",
        code: "RESOURCE_EXHAUSTED",
        retryable: true,
        resetAt: "2030-01-01T00:00:00.000Z",
      } as const;
      const poisoned = {
        class: "provider_error",
        message: "Saved history is unusable.",
        code: "INVALID_THINKING_SIGNATURE",
        retryable: true,
      } as const;
      // The runtime ordinal of each prompt, and the session each check watched.
      const promptRuntimes: Array<number> = [];
      const promptTexts: Array<string> = [];
      const watchedSessions: Array<string> = [];
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          watchPromptOutcome: (sessionId) =>
            Effect.sync(() => {
              watchedSessions.push(sessionId);
              const outcome =
                watchedSessions.length === 1
                  ? { failure: quota, threadDisposition: "reusable" as const }
                  : watchedSessions.length >= 3
                    ? { failure: poisoned, threadDisposition: "broken" as const }
                    : undefined;
              const interrupted = watchedSessions.length === 4;
              return () =>
                interrupted
                  ? Deferred.succeed(checking, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseCheck)),
                      Effect.as(outcome),
                    )
                  : Effect.succeed(outcome);
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime, runtimeOrdinal) => ({
              ...runtime,
              cancel: Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
              prompt: (payload) =>
                Effect.sync(() => {
                  promptRuntimes.push(runtimeOrdinal);
                  promptTexts.push(
                    payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n"),
                  );
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const { runtime, providerThread, runtimePolicy, modelSelection } = yield* openAcpTestSession(
        adapter,
        {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-outcome"),
        },
      );
      const runTurn = (ordinal: number) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal,
            }),
          );
          return Array.from(
            yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          );
        });

      const failed = (yield* runTurn(1)).at(-1);
      if (failed?.type !== "turn.terminal" || failed.status !== "failed") {
        return assert.fail("expected a failed terminal");
      }
      assert.deepEqual(failed.failure, quota);
      const completed = (yield* runTurn(2)).at(-1);
      assert.equal(completed?.type === "turn.terminal" ? completed.status : null, "completed");
      assert.deepEqual(promptRuntimes, [1, 2], "the next turn runs on a fresh runtime");
      // The fresh runtime has no record of what reached the agent, so it sends T3's notes again.
      assert.include(promptTexts[1] ?? "", "<runtime_info>");
      assert.include(promptTexts[1] ?? "", "Hobotnica interaction mode: Default");
      assert.equal(watchedSessions.length, 2);
      assert.equal(watchedSessions[0], watchedSessions[1]);

      // Poisoned native history marks the thread broken; its persisted error row is never resumed.
      const poisonedEvents = yield* runTurn(3);
      const broken = poisonedEvents.at(-1);
      if (broken?.type !== "turn.terminal" || broken.status !== "failed") {
        return assert.fail("expected a failed terminal");
      }
      assert.deepEqual(broken.failure, poisoned);
      assert.equal(broken.threadDisposition, "broken");
      const brokenThread = poisonedEvents.findLast(
        (event) => event.type === "provider_thread.updated",
      );
      assert.equal(
        brokenThread?.type === "provider_thread.updated"
          ? brokenThread.providerThread.status
          : null,
        "error",
      );
      const resumed = yield* Effect.result(
        runtime.resumeThread({
          threadId,
          providerThread: { ...providerThread, status: "error" },
          modelSelection,
          runtimePolicy,
        }),
      );
      assert.equal(
        resumed._tag === "Failure" ? resumed.failure._tag : null,
        "ProviderAdapterResumeThreadError",
      );

      const turn = yield* Effect.forkChild(runTurn(4));
      yield* Deferred.await(checking);
      const stop = yield* Effect.forkChild(
        runtime.interruptTurn({
          providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, `${watchedSessions[3]}:turn:4`),
          }),
        }),
      );
      yield* Deferred.await(cancelled);
      yield* Deferred.succeed(releaseCheck, undefined);
      const interruptedEvents = yield* Fiber.join(turn);
      yield* Fiber.join(stop);
      const interrupted = interruptedEvents.at(-1);
      assert.equal(
        interrupted?.type === "turn.terminal" ? interrupted.status : null,
        "interrupted",
      );
      assert.equal(
        interrupted?.type === "turn.terminal" ? interrupted.threadDisposition : null,
        "broken",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("resends a resumable outcome failure's prompt once before failing the turn", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-prompt-resume");
      const threadId = ThreadId.make("thread-acp-prompt-resume");
      const notFound = {
        class: "provider_error",
        message: "Requested entity was not found.",
        code: "NOT_FOUND",
        retryable: true,
      } as const;
      const promptTexts: Array<string> = [];
      // Checks 1, 3 and 4 fail: turn 1 resumes and completes, turn 2 fails after one resume.
      let checks = 0;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          steersWithPrompt: () => true,
          watchPromptOutcome: () =>
            Effect.sync(() => {
              checks += 1;
              const outcome =
                checks === 2
                  ? undefined
                  : {
                      failure: notFound,
                      threadDisposition: "reusable" as const,
                      resumeWith: "continue",
                    };
              return () => Effect.succeed(outcome);
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (payload) =>
                Effect.sync(() => {
                  promptTexts.push(
                    payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n"),
                  );
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-resume"),
      });
      const runTurn = (ordinal: number) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal,
            }),
          );
          return Array.from(
            yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          );
        });
      const retryTitles = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.retry !== undefined
            ? [event.turnItem.title]
            : [],
        );

      const resumed = yield* runTurn(1);
      const completed = resumed.at(-1);
      assert.equal(completed?.type === "turn.terminal" ? completed.status : null, "completed");
      assert.deepEqual(promptTexts.slice(1), ["continue"]);
      assert.deepEqual(retryTitles(resumed), ["Provider retry", "Provider recovered"]);

      const failedEvents = yield* runTurn(2);
      const failed = failedEvents.at(-1);
      if (failed?.type !== "turn.terminal" || failed.status !== "failed") {
        return assert.fail("expected a failed terminal");
      }
      assert.deepEqual(failed.failure, notFound);
      assert.deepEqual(promptTexts.slice(3), ["continue"], "a turn resumes only once");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("fails a steer whose prompt dies before it is sent", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-steer-unsent");
      const threadId = ThreadId.make("thread-acp-steer-unsent");
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      let prompts = 0;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          steersWithPrompt: () => true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (_payload, promptOptions) =>
                Effect.suspend(() => {
                  prompts += 1;
                  return prompts === 1
                    ? Deferred.succeed(promptOptions!.dispatched!, undefined).pipe(
                        Effect.andThen(Effect.never),
                      )
                    : Effect.fail(
                        new EffectAcpErrors.AcpTransportError({
                          detail: "The agent pipe closed",
                          cause: "test",
                        }),
                      );
                }),
            }),
          }),
        },
      });
      const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
        threadId,
      });
      const turnInput = makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
      });
      yield* runtime.startTurn(turnInput);
      const steer = yield* runtime
        .steerTurn({
          threadId,
          runId: turnInput.runId,
          providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(
              instanceId,
              `${providerThread.nativeThreadRef?.nativeId}:turn:1`,
            ),
          }),
          message: { ...turnInput.message, text: "Steer" },
        })
        .pipe(Effect.flip);
      assert.include(String(steer.cause), "ended before the steer was sent");
      const terminal = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.equal(
        Option.match(terminal, {
          onNone: () => null,
          onSome: (event) => (event.type === "turn.terminal" ? event.status : null),
        }),
        "failed",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("drops a late prompt response that lands after the turn finalized", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-prompt-usage-late");
      const threadId = ThreadId.make("thread-acp-prompt-usage-late");
      const dispatched = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const wireSettled = yield* Deferred.make<void>();
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        testHooks: {
          afterPromptWireSettled: () =>
            Deferred.succeed(wireSettled, undefined).pipe(Effect.asVoid),
        },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          reportsPerTurnPromptUsage: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupTerminationGrace: 0,
            wrapRuntime: (runtime) => ({
              ...runtime,
              // The response only leaves the agent after the turn has been
              // force stopped and finalized: teardown does not interrupt this fiber.
              prompt: () =>
                Deferred.succeed(dispatched, undefined).pipe(
                  Effect.andThen(Deferred.await(gate)),
                  Effect.andThen(
                    Effect.succeed({
                      stopReason: "cancelled" as const,
                      usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
                    }),
                  ),
                ),
            }),
          }),
        },
      });
      const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-usage-late"),
      });
      let stopCollector = false;
      const events: Array<Record<string, unknown>> = [];
      const usageRecorded = yield* Deferred.make<void>();
      const collector = yield* Stream.runForEach(
        runtime.events.pipe(Stream.takeUntil(() => stopCollector)),
        (event) =>
          Effect.suspend(() => {
            const record = event as Record<string, unknown>;
            events.push(record);
            return record.type === "provider_turn.updated" &&
              (record.providerTurn as Record<string, unknown>).turnTokenUsage !== undefined
              ? Deferred.succeed(usageRecorded, undefined)
              : Effect.void;
          }),
      ).pipe(Effect.forkScoped);
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          messageText: "Say hi.",
        }),
      );
      yield* Deferred.await(dispatched);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      // Force stop finalizes the turn without waiting for the gated prompt response.
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* Deferred.await(usageRecorded);
      const usageAt = () => {
        const turns = events.filter(
          (event) =>
            event.type === "provider_turn.updated" &&
            (event.providerTurn as Record<string, unknown>).turnTokenUsage !== undefined,
        );
        const last = turns[turns.length - 1] as
          | { providerTurn: Record<string, unknown> }
          | undefined;
        return last?.providerTurn.turnTokenUsage as Record<string, unknown>;
      };
      assert.deepEqual(usageAt(), {
        usageScope: "main_agent",
        usageStatus: "unavailable",
        hasSubagents: false,
      });
      // The response lands now; the finalized turn must not adopt its counters.
      yield* Deferred.succeed(gate, undefined);
      yield* Deferred.await(wireSettled);
      assert.deepEqual(usageAt(), {
        usageScope: "main_agent",
        usageStatus: "unavailable",
        hasSubagents: false,
      });
      stopCollector = true;
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.each(["details", "none"] as const)(
    "fails the turn on an ACP v2 idle error with %s, settles its open tool, and accepts the next prompt",
    (details) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make(`idle-error-${details}`);
        const threadId = ThreadId.make(`thread-idle-error-${details}`);
        const childSessionId = "mock-child-session-idle-error";
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            extractBackgroundTaskId: (toolCall) =>
              toolCall.toolCallId === "tool-call-idle-error-monitor"
                ? "idle-error-monitor"
                : undefined,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId === "tool-call-idle-error-subagent"
                ? {
                    nativeTaskId: "task-idle-error",
                    prompt: "child work",
                    title: "child work",
                    model: null,
                    status: toolCall.status === "completed" ? "completed" : "running",
                    childSessionId,
                    result: null,
                    suppressNormalTool: true,
                  }
                : undefined,
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* bundledMockAgentPath,
              environment: toMockAgentEnv({ idleError: details }),
            }),
          },
        });
        const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make(`session-idle-error-${details}`),
        });
        const runTurn = (ordinal: number) =>
          Effect.gen(function* () {
            yield* runtime.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal,
              }),
            );
            return yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            );
          });

        const failedEvents = yield* runTurn(1);
        const failed = failedEvents.at(-1);
        assert.equal(failed?.type, "turn.terminal");
        if (failed?.type !== "turn.terminal" || failed.status !== "failed") {
          return assert.fail("expected a failed terminal");
        }
        assert.isTrue(
          failed.childTurnsContinue,
          "the run keeps ingesting work that outlives the failed prompt",
        );
        const lateSubagent = yield* runtime.events.pipe(
          Stream.filter(
            (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
          ),
          Stream.runHead,
          Effect.timeoutOption("2 seconds"),
        );
        assert.isTrue(
          Option.isSome(lateSubagent) && Option.isSome(lateSubagent.value),
          "a subagent finishing after the failed prompt still reports to the run",
        );
        assert.deepEqual(
          failed.failure,
          details === "details"
            ? {
                class: "provider_error",
                message: "Missing Authentication header",
                code: "-32000",
                retryable: null,
              }
            : {
                class: "provider_error",
                message: "Provider turn failed.",
                code: null,
                retryable: null,
              },
        );
        const toolItems = (nativeId: string) =>
          failedEvents.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId
              ? [event.turnItem]
              : [],
          );
        const toolStatuses = toolItems("tool-call-idle-error-1").map((item) => item.status);
        assert.include(toolStatuses, "running");
        assert.equal(toolStatuses.at(-1), "failed");
        assert.deepEqual(
          toolItems("tool-call-idle-error-monitor").map((item) => item.status),
          ["running"],
          "a background monitor outlives the failed turn and keeps its running row",
        );
        const childItems = toolItems("task-idle-error:tool:tool-call-idle-error-child");
        assert.deepEqual(
          childItems.map((item) => item.status),
          ["running"],
          "a child-session tool keeps running in its own thread",
        );
        assert.isTrue(childItems.every((item) => item.threadId !== threadId));
        assert.isEmpty(
          toolItems("tool-call-idle-error-child"),
          "the failed turn must not reproject the child tool as a root tool",
        );

        const nextEvents = yield* runTurn(2);
        const next = nextEvents.at(-1);
        assert.equal(next?.type === "turn.terminal" ? next.status : undefined, "completed");
      }).pipe(Effect.provide(layerTest)),
  );

  // A start that cannot reopen its session may be on a session the agent lost. It is not a refusal
  // before the prompt, so the server's recovery for an unusable session still runs.
  it.live("does not mark a start whose session failed to reopen as refused before its prompt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-reopen-failure");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: () => toMockAgentEnv({ failLoadSession: true }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-reopen-failure");
      const {
        runtime,
        providerThread: thread,
        runtimePolicy,
      } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-reopen-failure"),
      });
      const lostThread: OrchestrationV2ProviderThread = {
        ...thread,
        nativeThreadRef: { driver: ACP_TEST_DRIVER, nativeId: "lost-session", strength: "strong" },
      };
      const now = yield* DateTime.now;
      const error = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread: lostThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 1,
          }),
        )
        .pipe(Effect.flip);
      assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
      assert.notEqual(
        (error as ProviderAdapter.ProviderAdapterTurnStartError).refusedBeforePrompt,
        true,
      );
      const methods = yield* pollProtocolMethods(protocolEvents);
      assert.isTrue(methods.includes("session/load") || methods.includes("session/resume"));
      assert.notInclude(methods, "session/prompt");
    }).pipe(Effect.provide(layerTest)),
  );

  // Only refusals that leave the session usable mark a start as refused before its prompt. A setup
  // step other than the model can fail because the session is gone.
  it.live("does not mark a start whose session setup failed as refused before its prompt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-setup-failure");
      const threadId = ThreadId.make("thread-acp-setup-failure");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: toMockAgentEnv({ failSetModeConfigOption: true }),
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
      });
      const opened = { instanceId, model: "composer-2" } as const;
      const withMode = {
        instanceId,
        model: "composer-2",
        options: [{ id: ACP_SESSION_MODE_OPTION_ID, value: "code" }],
      } as const;
      const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-setup-failure"),
        modelSelection: opened,
      });
      const now = yield* DateTime.now;
      const error = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 1,
            modelSelection: withMode,
          }),
        )
        .pipe(Effect.flip);
      assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
      assert.notInstanceOf(
        (error as ProviderAdapter.ProviderAdapterTurnStartError).cause,
        ProviderAdapter.ProviderCompactionUnsupportedError,
      );
      assert.notEqual(
        (error as ProviderAdapter.ProviderAdapterTurnStartError).refusedBeforePrompt,
        true,
      );
      // The start reached the mode step the agent rejected, and sent no prompt.
      const outgoing = Array.from(yield* Queue.takeAll(protocolEvents)).filter(
        (event) => event.direction === "outgoing",
      );
      assert.isTrue(
        outgoing.some(
          (event) =>
            rawProtocolMethod(event) === "session/set_config_option" &&
            rawProtocolRequestParam(event, "configId") === "mode",
        ),
      );
      assert.notInclude(outgoing.map(rawProtocolMethod), "session/prompt");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps protocol diagnostics off unless a protocol logger is supplied", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const runTurn = Effect.fn("AcpAdapterV2.testProtocolLoggingTurn")(function* (
        name: string,
        nativeLogging?: NonNullable<Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"]>,
      ) {
        const events: Array<EffectAcpProtocol.AcpProtocolLogEvent> = [];
        const instanceId = ProviderInstanceId.make(`acp-test-${name}`);
        const threadId = ThreadId.make(`thread-acp-${name}`);
        const makeRuntime = makeMockRuntime({ childProcessSpawner, mockAgentPath });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: (runtimeInput) =>
              makeRuntime({
                ...runtimeInput,
                protocolLogging: {
                  ...runtimeInput.protocolLogging,
                  logger: (event) =>
                    Effect.sync(() => void events.push(event)).pipe(
                      Effect.andThen(runtimeInput.protocolLogging.logger?.(event) ?? Effect.void),
                    ),
                },
              }),
          },
          selfInvocation,
          ...(nativeLogging === undefined ? {} : { nativeLogging }),
        });
        const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make(`provider-session-acp-${name}`),
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        const terminal = yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        assert.equal(Option.getOrThrow(terminal).status, "completed");
        return events;
      });

      assert.deepEqual(yield* runTurn("protocol-logging-default"), []);

      const explicit: Array<EffectAcpProtocol.AcpProtocolLogEvent> = [];
      yield* runTurn("protocol-logging-explicit", () => ({
        protocolLogging: {
          logIncoming: true,
          logOutgoing: true,
          logger: (event) => Effect.sync(() => void explicit.push(event)),
        },
      }));
      assert.isTrue(explicit.some((e) => e.direction === "incoming" && e.stage === "raw"));
      assert.isTrue(explicit.some((e) => e.direction === "outgoing"));
    }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "loads the persisted ACP session during startup without creating a throwaway session",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const instanceId = ProviderInstanceId.make("acp-test-eager-resume");
        const oracle = makeAcpSnapshotOracle();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: { onSnapshotState: oracle.onSnapshotState },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-eager-resume");
        const { runtime, providerThread, runtimePolicy, modelSelection } =
          yield* openAcpTestSession(adapter, {
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-acp-eager-resume"),
            initialNativeThreadId: "persisted-session",
          });

        assert.equal(providerThread.nativeThreadRef?.nativeId, "persisted-session");
        assert.isNull(providerThread.nativeMetadata);
        const startupMethods = yield* pollProtocolMethods(protocolEvents);
        assert.include(startupMethods, "session/resume");
        assert.notInclude(startupMethods, "session/new");
        const loaded = yield* oracle.read;
        assert.deepEqual(
          loaded.messages.map((message) => `${message.role}:${message.text}`),
          ["user:replay"],
        );

        yield* runtime.resumeThread({ providerThread, modelSelection, runtimePolicy });
        assert.notInclude(yield* pollProtocolMethods(protocolEvents), "session/resume");
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 1,
          }),
        );
        const terminal = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        ).find((event) => event.type === "turn.terminal");
        assert.equal(
          terminal?.providerTurnId,
          idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: "persisted-session:turn:1",
          }),
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live("creates a fresh ACP identity when recovering an exhausted target", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-exhausted-target");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            wrapRuntime: (runtime, ordinal) => ({
              ...runtime,
              start: () =>
                runtime.start().pipe(
                  Effect.map((started) => ({
                    ...started,
                    sessionId: `mock-recovery-session-${ordinal}`,
                  })),
                ),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-exhausted-target");
      const {
        runtime,
        providerThread: original,
        runtimePolicy,
        modelSelection,
      } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-exhausted-target"),
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: original,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      const replacement = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
        existingProviderThread: { ...original, nativeThreadRef: null },
        forceNewNativeThread: true,
      });
      assert.notEqual(replacement.nativeThreadRef?.nativeId, original.nativeThreadRef?.nativeId);
      assert.equal(replacement.id, original.id);
      assert.equal(replacement.nativeMetadata?.itemIdentityVersion, 2);
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: replacement,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
        }),
      );
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.isTrue(
        events.some((event) => event.type === "turn.terminal" && event.status === "completed"),
      );
      const methods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(methods.filter((method) => method === "session/new").length, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("preserves new-session fallback when an eager ACP session load is stale", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-stale-eager-resume");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: (runtimeOrdinal) =>
              runtimeOrdinal === 1 ? toMockAgentEnv({ failLoadSession: true }) : {},
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-stale-eager-resume");
      const {
        runtime,
        providerThread: replacementThread,
        runtimePolicy,
        modelSelection,
      } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-stale-eager-resume"),
        initialNativeThreadId: "stale-session",
      });
      const staleThread: OrchestrationV2ProviderThread = {
        ...replacementThread,
        nativeMetadata: null,
        nativeThreadRef: {
          driver: ACP_TEST_DRIVER,
          nativeId: "stale-session",
          strength: "strong",
        },
      };

      const startupMethods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(startupMethods.filter((method) => method === "session/resume").length, 1);
      assert.equal(startupMethods.filter((method) => method === "session/new").length, 1);

      const resumeError = yield* runtime
        .resumeThread({ providerThread: staleThread, modelSelection, runtimePolicy })
        .pipe(Effect.flip);
      assert.equal(resumeError._tag, "ProviderAdapterResumeThreadError");
      assert.notInclude(yield* pollProtocolMethods(protocolEvents), "session/resume");
      assert.notEqual(replacementThread.nativeThreadRef?.nativeId, "stale-session");
      const preservedReplacement = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.equal(preservedReplacement.nativeMetadata?.itemIdentityVersion, 2);
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: preservedReplacement,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
        }),
      );
      const terminal = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).find((event) => event.type === "turn.terminal");
      assert.equal(
        terminal?.providerTurnId,
        idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(
            instanceId,
            `${preservedReplacement.nativeThreadRef?.nativeId}:turn:1`,
          ),
        }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("replaces an unexpectedly terminated ACP runtime before the next turn", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const runtimeInputs: AcpAdapterV2RuntimeInput[] = [];
      let runtimeOrdinalSeen = 0;
      const baseMakeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: (runtimeOrdinal) => {
          runtimeOrdinalSeen = runtimeOrdinal;
          return {};
        },
      });
      const instanceId = ProviderInstanceId.make("acp-test-unexpected-termination");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            Effect.sync(() => {
              runtimeInputs.push(runtimeInput);
            }).pipe(Effect.andThen(baseMakeRuntime(runtimeInput))),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-unexpected-termination");
      const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-unexpected-termination"),
      });
      assert.equal(runtimeOrdinalSeen, 1);
      yield* runtimeInputs[0]!.onTermination!(
        new EffectAcpErrors.AcpTransportError({
          detail: "Injected unexpected writer termination",
          cause: "test",
        }),
      );

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const startup = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.filter(
          (event) =>
            event.type === "provider_session.updated" ||
            (event.type === "provider_turn.updated" && event.providerTurn.status === "running"),
        ),
        Stream.runCollect,
      );
      assert.equal(runtimeOrdinalSeen, 2);
      assert.lengthOf(runtimeInputs, 2);
      // Loading the thread into the replacement agent is reported, and cleared before the turn runs.
      assert.deepEqual(
        Array.from(startup, (event) =>
          event.type === "provider_session.updated"
            ? (event.providerSession.startupPhase ?? null)
            : "turn running",
        ).slice(0, 3),
        ["resume", null, "turn running"],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails a prompt its agent leaves silent past the inactivity timeout", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: (runtimeOrdinal) =>
          runtimeOrdinal === 1 ? toMockAgentEnv({ hangPromptForever: true }) : {},
      });
      const thought = (sessionId: string) => ({
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk" as const,
          content: { type: "text" as const, text: "Still working." },
        },
      });
      yield* harness.startTurn(1);
      yield* TestClock.adjust("10 minutes");
      yield* harness.emitUpdate(thought("mock-session-1"));
      yield* TestClock.adjust("5 minutes");
      // Neither another session's progress nor this session's metadata extends this turn.
      yield* harness.emitUpdate(thought("foreign-session"));
      yield* harness.emitUpdate({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      });
      yield* TestClock.adjust(Duration.millis(10 * 60_000 - 1));
      assert.isTrue(yield* harness.nextTurnRejected(2));

      yield* TestClock.adjust("1 millis");
      yield* harness.startTurn(2);
      const [silent, next] = yield* harness.terminals(2);
      assert.equal(silent?.status, "failed");
      assert.include(silent?.failure?.message, "15 minutes");
      assert.equal(next?.status, "completed");
      assert.lengthOf(harness.natives, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails a silent prompt with the failure its outcome check recorded", () =>
    Effect.gen(function* () {
      const badGateway = {
        class: "provider_error",
        message: "Bad Gateway: Failed to connect to backend API",
        code: "502 Bad Gateway",
        retryable: true,
      } as const;
      // The agent logs the upstream error and leaves session/prompt open.
      const harness = yield* makePromptInactivityHarness({
        environment: () => toMockAgentEnv({ hangPromptForever: true }),
        watchPromptOutcome: () =>
          Effect.succeed((_result, options) =>
            Effect.succeed(
              options?.retired === true
                ? { failure: badGateway, threadDisposition: "reusable" as const }
                : undefined,
            ),
          ),
      });
      yield* harness.startTurn(1);
      yield* TestClock.adjust("15 minutes");
      const [silent] = yield* harness.terminals(1);
      assert.equal(silent?.status, "failed");
      assert.deepEqual(silent?.failure, badGateway);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("retires a silent prompt whose outcome check dies", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: () => toMockAgentEnv({ hangPromptForever: true }),
        watchPromptOutcome: () => Effect.succeed(() => Effect.die("session log unreadable")),
      });
      yield* harness.startTurn(1);
      yield* TestClock.adjust("15 minutes");
      const [silent] = yield* harness.terminals(1);
      assert.equal(silent?.status, "failed");
      assert.include(silent?.failure?.message, "15 minutes");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // regression: #34160 a turn failed as silent right after the computer woke from sleep
  it.effect.each([
    { label: "a timer due during sleep fires on wake", timerCountsSleep: true, asleep: "2 hours" },
    { label: "the host wakes before the deadline", timerCountsSleep: true, asleep: "9 minutes" },
    {
      label: "timers pause while only wall time jumps",
      timerCountsSleep: false,
      asleep: "2 hours",
    },
  ] as const)(
    "does not count host sleep as prompt inactivity when $label",
    ({ timerCountsSleep, asleep }) =>
      Effect.gen(function* () {
        const testClock = yield* TestClock.testClockWith(Effect.succeed);
        const awake = yield* Latch.make(true);
        let wallJumpMillis = 0;
        // macOS and Windows timers count sleep and fire on the first tick after wake; on Linux
        // timers pause while the wall clock jumps.
        const hostClock: TestClock.TestClock = {
          ...testClock,
          currentTimeMillisUnsafe: () => testClock.currentTimeMillisUnsafe() + wallJumpMillis,
          currentTimeMillis: Effect.sync(
            () => testClock.currentTimeMillisUnsafe() + wallJumpMillis,
          ),
          sleep: (duration) => testClock.sleep(duration).pipe(Effect.andThen(awake.await)),
        };
        yield* Effect.gen(function* () {
          const harness = yield* makePromptInactivityHarness({
            environment: (runtimeOrdinal) =>
              runtimeOrdinal === 1 ? toMockAgentEnv({ hangPromptForever: true }) : {},
          });
          yield* harness.startTurn(1);
          yield* TestClock.adjust("5 minutes");
          yield* harness.emitUpdate({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Still working." },
            },
          });
          if (timerCountsSleep) {
            yield* awake.close;
            yield* TestClock.adjust(asleep);
            yield* awake.open;
          } else {
            wallJumpMillis = Duration.toMillis(asleep);
          }
          yield* TestClock.adjust(Duration.millis(15 * 60_000 - 1));
          assert.isTrue(yield* harness.nextTurnRejected(2));

          yield* TestClock.adjust("2 minutes");
          yield* harness.startTurn(2);
          const [silent, next] = yield* harness.terminals(2);
          assert.equal(silent?.status, "failed");
          assert.equal(next?.status, "completed");
        }).pipe(Effect.provideService(Clock.Clock, hostClock));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "holds the inactivity timeout while a tool runs and restarts it when the tool ends",
    () =>
      Effect.gen(function* () {
        const harness = yield* makePromptInactivityHarness({
          environment: (runtimeOrdinal) =>
            runtimeOrdinal === 1
              ? toMockAgentEnv({ emitTrackedToolCallKindThenHang: "execute" })
              : {},
        });
        yield* harness.startTurn(1);
        yield* harness.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
          ),
          Stream.runHead,
        );
        yield* TestClock.adjust("1 hour");
        assert.isTrue(yield* harness.nextTurnRejected(2));

        yield* harness.emitUpdate({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tracked-tool-call",
            status: "completed",
          },
        });
        yield* TestClock.adjust(Duration.millis(15 * 60_000 - 1));
        assert.isTrue(yield* harness.nextTurnRejected(2));
        yield* TestClock.adjust("1 millis");
        yield* harness.startTurn(2);
        const [silent, next] = yield* harness.terminals(2);
        assert.equal(silent?.status, "failed");
        assert.equal(next?.status, "completed");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("delivers a follow-up the agent rejects while it is still processing", () =>
    Effect.gen(function* () {
      let promptCalls = 0;
      const rejected = yield* Deferred.make<void>();
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({}),
        // pi-agent-core based agents (oh-my-pi) end a turn but keep background work running.
        wrapPrompt: (prompt) => (payload, options) => {
          promptCalls += 1;
          return promptCalls === 2
            ? Deferred.succeed(rejected, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    EffectAcpErrors.AcpRequestError.internalError(
                      "Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.",
                    ),
                  ),
                ),
              )
            : prompt(payload, options);
        },
      });
      yield* harness.startTurn(1);
      const [first] = yield* harness.terminals(1);
      assert.equal(first?.status, "completed");

      const followUp = yield* harness.terminals(1).pipe(Effect.forkScoped);
      yield* harness.startTurn(2);
      yield* Deferred.await(rejected);
      yield* TestClock.adjust("1 minute");
      const [delivered] = yield* Fiber.join(followUp);
      assert.equal(delivered?.status, "completed");
      assert.equal(promptCalls, 3);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("sends no more prompts once a follow-up waiting on a busy agent is stopped", () =>
    Effect.gen(function* () {
      let promptCalls = 0;
      const rejected = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({}),
        cancelled,
        wrapPrompt: (prompt) => (payload, options) => {
          promptCalls += 1;
          return promptCalls === 1
            ? prompt(payload, options)
            : Deferred.succeed(rejected, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    EffectAcpErrors.AcpRequestError.internalError(
                      "Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.",
                    ),
                  ),
                ),
              );
        },
      });
      yield* harness.startTurn(1);
      yield* harness.terminals(1);

      const stopped = yield* harness.terminals(1).pipe(Effect.forkScoped);
      yield* harness.startTurn(2);
      yield* Deferred.await(rejected);
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(
          ProviderInstanceId.make("acp-prompt-inactivity"),
          "mock-session-1:turn:2",
        ),
      });
      const interrupt = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(cancelled);
      yield* TestClock.adjust("1 second");
      const [terminal] = yield* Fiber.join(stopped);
      yield* Fiber.join(interrupt);
      assert.equal(terminal?.status, "interrupted");
      assert.equal(promptCalls, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails a running prompt once when its agent process exits", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: (runtimeOrdinal) =>
          runtimeOrdinal === 1
            ? toMockAgentEnv({ emitToolCalls: true })
            : runtimeOrdinal === 2
              ? toMockAgentEnv({ hangPromptForever: true })
              : {},
        runtimeMode: "approval-required",
      });
      yield* harness.startTurn(1);
      // The dying agent leaves an approval unanswered.
      yield* harness.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        ),
        Stream.runHead,
      );
      yield* harness.natives[0]!.notify("_test/exit", {});
      const [exited] = yield* harness.terminals(1);
      assert.equal(exited?.status, "failed");

      // The replacement's silent prompt still times out.
      yield* harness.startTurn(2);
      yield* TestClock.adjust("15 minutes");
      yield* harness.startTurn(3);
      const [silent, next] = yield* harness.terminals(2);
      assert.equal(silent?.status, "failed");
      assert.notEqual(silent?.providerTurnId, exited?.providerTurnId);
      assert.equal(next?.status, "completed");
      assert.lengthOf(harness.natives, 3);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { ending: "agent process exits mid-prompt" },
    { ending: "prompt returns an RPC error" },
  ])("ends an open tool call when its $ending", ({ ending }) =>
    Effect.gen(function* () {
      const agentExits = ending === "agent process exits mid-prompt";
      const harness = yield* makePromptInactivityHarness({
        environment: (runtimeOrdinal) =>
          runtimeOrdinal === 1
            ? toMockAgentEnv({
                emitTrackedToolCallKindThenHang: "execute",
                ...(agentExits ? {} : { failPrompt: true }),
              })
            : {},
      });
      yield* harness.startTurn(1);
      let exited = !agentExits;
      const events = yield* harness.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        // The agent dies while its tool call is open.
        Stream.tap((event) =>
          exited ||
          event.type !== "turn_item.updated" ||
          event.turnItem.nativeItemRef?.nativeId !== "tracked-tool-call"
            ? Effect.void
            : Effect.sync(() => (exited = true)).pipe(
                Effect.andThen(harness.natives[0]!.notify("_test/exit", {})),
              ),
        ),
        Stream.runCollect,
        Effect.map((collected) => Array.from(collected)),
      );
      const toolStatuses = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call"
          ? [event.turnItem.status]
          : [],
      );
      // regression: #37368 the tool call stayed open in the failed turn.
      assert.equal(toolStatuses.at(-1), "failed");
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "failed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ends a running T3 MCP tool call when its session closes mid-prompt", () =>
    Effect.gen(function* () {
      const sessionScope = yield* Scope.make();
      const harness = yield* makePromptInactivityHarness({
        sessionScope,
        environment: () => toMockAgentEnv({ emitTrackedToolCallKindThenHang: "other" }),
      });
      const trackedToolStatus = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call"
          ? event.turnItem.status
          : undefined;
      yield* harness.startTurn(1);
      yield* harness.runtime.events.pipe(
        Stream.filter((event) => trackedToolStatus(event) !== undefined),
        Stream.runHead,
      );
      // t3_worktree_handoff releases the live session while its own tool call is open.
      yield* Scope.close(sessionScope, Exit.void);
      // The event queue outlives the session; only events emitted by the close remain.
      const after = yield* harness.runtime.events.pipe(
        Stream.filter((event) => trackedToolStatus(event) !== undefined),
        Stream.map(trackedToolStatus),
        Stream.takeUntil((status) => status !== "pending" && status !== "running"),
        Stream.runCollect,
        Effect.map((collected) => Array.from(collected)),
        Effect.timeoutOption("1 second"),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      const statuses = Option.getOrElse(yield* Fiber.join(after), () => []);
      // regression: #39410 the handoff's tool call stayed running after the session closed.
      assert.include(["completed", "failed", "interrupted", "cancelled"], statuses.at(-1));
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("does not poll the process ledger while a cgroup lease owns teardown", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      // A directory stands in for cgroupfs: the join wrapper appends the agent
      // PID to cgroup.procs and stays in this process's cgroup, which is the
      // cgroup the lease reports.
      const leasePath = yield* fileSystem.makeTempDirectoryScoped();
      const procsPath = path.join(leasePath, "cgroup.procs");
      yield* fileSystem.writeFileString(procsPath, "");
      const relativePath = parseUnifiedCgroupPath(NodeFS.readFileSync("/proc/self/cgroup", "utf8"));
      // No unified cgroup on this host means no lease is possible, so there is
      // nothing for this test to exercise.
      if (relativePath === undefined) return;
      const processTree = AcpSessionRuntime.makePosixProcessTreeController("linux");
      const leasePids = () =>
        NodeFS.readFileSync(procsPath, "utf8").split(/\s+/).filter(Boolean).map(Number);
      const isLive = (pid: number) => {
        const identity = processTree.identity(pid);
        return identity !== undefined && !AcpSessionRuntime.posixProcessIsZombie(identity);
      };
      let leaseExists = true;
      const linuxCgroupController: AcpSessionRuntime.AcpLinuxCgroupController = {
        create: () => ({
          contains: (pid) => leasePids().includes(pid),
          exists: () => leaseExists,
          path: leasePath,
          relativePath,
          kill: () => {
            for (const pid of leasePids().filter(isLive)) process.kill(pid, "SIGKILL");
          },
          populated: () => leasePids().some(isLive),
          remove: () => {
            leaseExists = false;
          },
        }),
      };
      let childListReads = 0;
      const posixProcessTreeController: AcpSessionRuntime.AcpPosixProcessTreeController = {
        ...processTree,
        childPidsOf: (pid) => {
          childListReads += 1;
          return processTree.childPidsOf(pid);
        },
      };
      const instanceId = ProviderInstanceId.make("acp-test-cgroup-ledger-idle");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            linuxCgroupController,
            posixProcessTreeController,
            mockAgentPath,
            ownDescendantProcessGroups: true,
            ownDetachedProcessGroup: true,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-cgroup-ledger-idle");
      const sessionScope = yield* Scope.fork(yield* Scope.Scope);
      yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-cgroup-ledger-idle"),
        sessionScope,
      });
      // The agent's children are listed once, to capture the root it may
      // signal at teardown, and never again while the session is open.
      assert.equal(childListReads, 1);

      const agentPid = leasePids()[0];
      assert.isDefined(agentPid);
      yield* Scope.close(sessionScope, Exit.void);
      assert.isFalse(isLive(agentPid!), "closing the session must still tear the agent down");
      assert.isFalse(leaseExists, "closing the session must remove the lease");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("negotiates and executes optional native session forks through the ACP runtime", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let createTerminal: Parameters<RuntimeService["handleCreateTerminal"]>[0] | undefined;
      let readTerminalOutput: Parameters<RuntimeService["handleTerminalOutput"]>[0] | undefined;
      let waitForTerminalExit:
        | Parameters<RuntimeService["handleTerminalWaitForExit"]>[0]
        | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleCreateTerminal: (handler) =>
            Effect.sync(() => {
              createTerminal = handler;
            }).pipe(Effect.andThen(runtime.handleCreateTerminal(handler))),
          handleTerminalOutput: (handler) =>
            Effect.sync(() => {
              readTerminalOutput = handler;
            }).pipe(Effect.andThen(runtime.handleTerminalOutput(handler))),
          handleTerminalWaitForExit: (handler) =>
            Effect.sync(() => {
              waitForTerminalExit = handler;
            }).pipe(Effect.andThen(runtime.handleTerminalWaitForExit(handler))),
        }),
      });

      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime,
        },
        selfInvocation,
        clientTerminals: {},
      });
      const sourceThreadId = ThreadId.make("thread-acp-native-fork-source");
      const targetThreadId = ThreadId.make("thread-acp-native-fork-target");
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-native-fork-source"),
        threadId: sourceThreadId,
        providerSessionId: "mcp-session-acp-native-fork-source",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer source-thread-token",
        browserToolsAvailable: true,
      });
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-native-fork"),
        threadId: targetThreadId,
        providerSessionId: "mcp-session-acp-native-fork",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer target-thread-token",
        browserToolsAvailable: true,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId: sourceThreadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-native-fork"),
        modelSelection,
        runtimePolicy,
      });

      assert.isTrue(runtime.providerSession.capabilities.threads.canForkThread);
      assert.isTrue(runtime.providerSession.capabilities.sessions.supportsModelSwitchInSession);
      assert.isFalse(
        runtime.providerSession.capabilities.sessions.supportsRuntimeModeSwitchInSession,
      );

      const sourceProviderThread = yield* runtime.ensureThread({
        threadId: sourceThreadId,
        modelSelection,
        runtimePolicy,
      });
      const forkedProviderThread = yield* runtime.forkThread({
        sourceProviderThread,
        targetThreadId,
      });
      const forkRequestEvent = Option.getOrThrow(
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "outgoing" && rawProtocolMethod(event) === "session/fork",
          ),
          Stream.runHead,
        ),
      );
      const forkRequest = Option.getOrThrow(
        Option.fromNullishOr(rawProtocolRequest(forkRequestEvent)),
      );

      assert.equal(sourceProviderThread.nativeThreadRef?.nativeId, "mock-session-1");
      assert.equal(forkedProviderThread.nativeThreadRef?.nativeId, "mock-session-1-fork");
      assert.equal(forkedProviderThread.appThreadId, targetThreadId);
      assert.equal(forkedProviderThread.forkedFrom?.providerThreadId, sourceProviderThread.id);
      assert.deepEqual(forkRequest.params, {
        sessionId: "mock-session-1",
        cwd: process.cwd(),
        mcpServers: [
          {
            type: "stdio",
            name: "hobotnica",
            command: process.execPath,
            args: [
              process.argv[1] === undefined ? "t3" : NodePath.resolve(process.argv[1]),
              "acp-mcp-bridge",
            ],
            env: [
              { name: "ELECTRON_RUN_AS_NODE", value: "1" },
              { name: "HOBOTNICA_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:43123/mcp" },
              { name: "HOBOTNICA_ACP_MCP_AUTHORIZATION", value: "Bearer target-thread-token" },
              { name: "HOBOTNICA_ACP_MCP_TOOL_EXPOSURE", value: "eager" },
            ],
          },
        ],
      });
      yield* runtime.ensureThread({
        threadId: sourceThreadId,
        modelSelection,
        runtimePolicy,
      });
      if (
        createTerminal === undefined ||
        readTerminalOutput === undefined ||
        waitForTerminalExit === undefined
      ) {
        return yield* Effect.die("ACP runtime must register terminal handlers");
      }
      const unknownTerminal = yield* createTerminal(
        {
          sessionId: "mock-child-session-without-credential-scope",
          command: process.execPath,
          args: ["-e", "process.stdout.write(process.env.HOBOTNICA_ACP_MCP_AUTHORIZATION ?? '')"],
        },
        { requestId: "test-unknown-terminal-create", method: "terminal/create" },
      );
      yield* waitForTerminalExit(
        {
          sessionId: "mock-child-session-without-credential-scope",
          terminalId: unknownTerminal.terminalId,
        },
        { requestId: "test-unknown-terminal-wait", method: "terminal/wait_for_exit" },
      );
      const unknownTerminalOutput = yield* readTerminalOutput(
        {
          sessionId: "mock-child-session-without-credential-scope",
          terminalId: unknownTerminal.terminalId,
        },
        { requestId: "test-unknown-terminal-output", method: "terminal/output" },
      );
      assert.equal(unknownTerminalOutput.output, "");

      const terminal = yield* createTerminal(
        {
          sessionId: "mock-session-1-fork",
          command: process.execPath,
          args: [
            "-e",
            "process.stdout.write(`${process.env.HOBOTNICA_THREAD_ID ?? ''}\n${process.env.HOBOTNICA_ACP_MCP_AUTHORIZATION ?? ''}`)",
          ],
        },
        { requestId: "test-terminal-create", method: "terminal/create" },
      );
      yield* waitForTerminalExit(
        {
          sessionId: "mock-session-1-fork",
          terminalId: terminal.terminalId,
        },
        { requestId: "test-terminal-wait", method: "terminal/wait_for_exit" },
      );
      const terminalOutput = yield* readTerminalOutput(
        {
          sessionId: "mock-session-1-fork",
          terminalId: terminal.terminalId,
        },
        { requestId: "test-terminal-output", method: "terminal/output" },
      );
      assert.equal(
        terminalOutput.output,
        "thread-acp-native-fork-target\nBearer target-thread-token",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("replaces the ACP session and clears conversation state on forced replacement", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const instanceId = ProviderInstanceId.make("acp-test-rollback-session");
      const rollbackThreadId = ThreadId.make("thread-acp-rollback-session-target");
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-rollback-session-target"),
        threadId: rollbackThreadId,
        providerSessionId: "mcp-session-acp-rollback-session-target",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43124/mcp",
        authorizationHeader: "Bearer rollback-target-token",
        browserToolsAvailable: false,
      });
      const runtimeInputs: Array<AcpAdapterV2RuntimeInput> = [];
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const nativeRuntimes: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
      let sessionEventCount = 0;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment: toMockAgentEnv({ promptDelayMs: 100 }),
        wrapRuntime: (nativeRuntime) => {
          nativeRuntimes.push(nativeRuntime);
          return nativeRuntime;
        },
      });
      const oracle = makeAcpSnapshotOracle();
      const adapter = yield* makeAcpAdapterV2({
        testHooks: { onSnapshotState: oracle.onSnapshotState },
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            Effect.sync(() => runtimeInputs.push(runtimeInput)).pipe(
              Effect.andThen(makeRuntime(runtimeInput)),
            ),
          onSessionEvent: () =>
            Effect.sync(() => {
              sessionEventCount += 1;
            }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-rollback-session");
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const { runtime, providerThread, runtimePolicy, modelSelection } = yield* openAcpTestSession(
        adapter,
        {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-rollback-session"),
          events,
        },
      );
      const firstSessionId = providerThread.nativeThreadRef?.nativeId;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const replaceSession = (targetThreadId: ThreadId) =>
        runtime.ensureThread({
          threadId: targetThreadId,
          modelSelection,
          runtimePolicy,
          existingProviderThread: providerThread,
          forceNewNativeThread: true,
        });
      const activeReplacement = yield* replaceSession(threadId).pipe(Effect.flip);
      assert.include(String(activeReplacement.cause), "while a turn");
      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, `${firstSessionId}:turn:1`),
      });
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) break;
      }
      const replacement = yield* replaceSession(rollbackThreadId);
      assert.isString(replacement.nativeThreadRef?.nativeId);
      assert.equal(
        runtimeInputs[1]?.processEnvironment?.HOBOTNICA_ACP_MCP_AUTHORIZATION,
        "Bearer rollback-target-token",
      );
      assert.equal(
        runtimeInputs[1]?.processEnvironment?.HOBOTNICA_THREAD_ID,
        "thread-acp-rollback-session-target",
      );
      const replacementMcpServer = runtimeInputs[1]?.mcpServers[0];
      const replacementMcpEnvironment =
        replacementMcpServer !== undefined &&
        "env" in replacementMcpServer &&
        Array.isArray(replacementMcpServer.env)
          ? replacementMcpServer.env
          : undefined;
      assert.equal(
        replacementMcpEnvironment?.find(
          (variable) => variable.name === "HOBOTNICA_ACP_MCP_AUTHORIZATION",
        )?.value,
        "Bearer rollback-target-token",
      );
      const snapshotAfterReplacement = yield* oracle.read;
      assert.deepEqual(snapshotAfterReplacement.messages, []);
      const sessionEventsBeforeSecondTurn = sessionEventCount;

      yield* runtime.startTurn(
        makeTurnInput({
          threadId: rollbackThreadId,
          providerThread: replacement,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
        }),
      );
      const secondProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(
          instanceId,
          `${replacement.nativeThreadRef?.nativeId}:turn:2`,
        ),
      });
      let secondStatus: string | null = null;
      while (secondStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
          secondStatus = event.status;
        }
      }
      assert.equal(secondStatus, "completed");
      yield* nativeRuntimes[1]!.drainEvents;
      assert.isAbove(sessionEventCount, sessionEventsBeforeSecondTurn);
      const prompts = Array.from(yield* Queue.takeAll(protocolEvents))
        .filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        )
        .map(rawProtocolPromptTextBlocks);
      assert.lengthOf(prompts, 2);
      // The mock agent reuses its session id, so only the replacement reset resends these notes.
      assert.include(prompts[1]?.at(-1)?.text ?? "", "<runtime_info>");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps announcing a running setup script on later turns until it exits", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-setup-script");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({ childProcessSpawner, mockAgentPath, protocolEvents }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-setup-script");
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const { runtime, providerThread } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-setup-script"),
        events,
      });
      const runtimePolicyFor = (setupScript?: string) =>
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
          workspaceContext: {
            projectId: "project",
            threadId,
            branch: "main",
            worktree: true,
            defaultBranch: "main",
            scripts: ["Setup Worktree"],
            ...(setupScript === undefined ? {} : { setupScript }),
          },
        });
      const runTurn = (
        ordinal: number,
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
      ) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal,
            }),
          );
          let event = yield* Queue.take(events);
          while (event.type !== "turn.terminal") event = yield* Queue.take(events);
          assert.equal(event.status, "completed");
        });
      // The first turn is ordinal 1 without a script; a restart's first turn is not ordinal 1.
      yield* runTurn(1, runtimePolicyFor(undefined));
      yield* runTurn(4, runtimePolicyFor("Setup Worktree"));
      yield* runTurn(5, runtimePolicyFor(undefined));
      yield* runTurn(6, runtimePolicyFor(undefined));
      const prompts = Array.from(yield* Queue.takeAll(protocolEvents))
        .filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        )
        .map((event) =>
          rawProtocolPromptTextBlocks(event)
            .map((block) => block.text)
            .join("\n"),
        );
      assert.lengthOf(prompts, 4);
      assert.include(prompts[0] ?? "", "</workspace_context>");
      assert.notInclude(prompts[0] ?? "", "setup script");
      assert.include(
        prompts[1] ?? "",
        "</workspace_context>\nA project setup script (Setup Worktree) is still running. Before installing or building, wait for hobotnica_worktree_status to report setupActive=false and check setupScript.status for failure.",
      );
      // The script's exit changes the steady text once, which resends the runtime block without it.
      assert.include(prompts[2] ?? "", "<runtime_info>");
      assert.notInclude(prompts[2] ?? "", "setup script");
      assert.notInclude(prompts[2] ?? "", "<workspace_context>");
      assert.notInclude(prompts[3] ?? "", "<runtime_info>");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("quarantines callbacks from a failed session replacement before retrying", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const sessionUpdateHandlers: Array<
        Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined
      > = [];
      const backgroundMutationHandlers: Array<
        AcpAdapterV2ExtensionContext["applyBackgroundTaskMutation"] | undefined
      > = [];
      const availableCommandUpdates: Array<ReadonlyArray<EffectAcpSchema.AvailableCommand>> = [];
      let registeredExtensionOrdinal = 0;
      let runtimeOrdinalSeen = 0;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        wrapRuntime: (runtime, runtimeOrdinal) => {
          runtimeOrdinalSeen = runtimeOrdinal;
          return {
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                sessionUpdateHandlers[runtimeOrdinal - 1] = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            ...(runtimeOrdinal === 2
              ? {
                  start: () =>
                    Effect.fail(
                      new EffectAcpErrors.AcpTransportError({
                        detail: "Forced first session replacement failure",
                        cause: "test",
                      }),
                    ),
                }
              : runtimeOrdinal === 3
                ? {
                    start: () =>
                      Effect.suspend(() => {
                        const stagedSessionUpdate = sessionUpdateHandlers[2];
                        if (stagedSessionUpdate === undefined) {
                          return Effect.die("replacement startup must buffer session updates");
                        }
                        return stagedSessionUpdate({
                          sessionId: "mock-session-3",
                          update: {
                            sessionUpdate: "available_commands_update",
                            availableCommands: [
                              {
                                name: "staged-command",
                                description: "published while the replacement starts",
                              },
                            ],
                          },
                        }).pipe(Effect.andThen(runtime.start()));
                      }),
                  }
                : {}),
          };
        },
      });
      const instanceId = ProviderInstanceId.make("acp-test-rollback-retry-generation");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          onAvailableCommandsUpdate: (commands) =>
            Effect.sync(() => {
              availableCommandUpdates.push(commands);
            }),
          registerExtensions: (context) =>
            Effect.sync(() => {
              backgroundMutationHandlers[registeredExtensionOrdinal] =
                context.applyBackgroundTaskMutation;
              registeredExtensionOrdinal += 1;
            }),
          makeRuntime,
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-rollback-retry-generation");
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const { runtime, providerThread, runtimePolicy, modelSelection } = yield* openAcpTestSession(
        adapter,
        {
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-rollback-retry-generation",
          ),
          events,
        },
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("ACP runtime must expose background work state");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;

      yield* runtime
        .ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
          existingProviderThread: providerThread,
          forceNewNativeThread: true,
        })
        .pipe(Effect.retry({ times: 1 }));

      assert.equal(runtimeOrdinalSeen, 3);
      assert.deepEqual(
        availableCommandUpdates.map((commands) => commands.map((command) => command.name)),
        [["staged-command"]],
      );
      const failedReplacementHandler = sessionUpdateHandlers[1];
      const failedBackgroundMutationHandler = backgroundMutationHandlers[1];
      assert.isDefined(failedReplacementHandler);
      assert.isDefined(failedBackgroundMutationHandler);
      while (Option.isSome(yield* Queue.poll(events))) {}
      yield* failedReplacementHandler!({
        sessionId: "failed-replacement-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "stale failed replacement callback" },
        },
      });
      assert.isTrue(Option.isNone(yield* Queue.poll(events)));
      yield* failedBackgroundMutationHandler!({
        sessionId: "mock-session-3",
        taskId: "stale-failed-replacement-task",
        status: "running",
      });
      assert.isFalse(yield* hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("renegotiates capabilities when a replacement runtime gains or loses them", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      // Runtime 2 is a candidate that fails to start; runtime 3 gains fork, resume and
      // steering; runtime 4 loses them again.
      const gains = (runtimeOrdinal: number) => runtimeOrdinal === 2 || runtimeOrdinal === 3;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        wrapRuntime: (runtime, runtimeOrdinal) => ({
          ...runtime,
          start: () =>
            runtimeOrdinal === 2
              ? Effect.fail(
                  new EffectAcpErrors.AcpTransportError({
                    detail: "Forced replacement candidate failure",
                    cause: "test",
                  }),
                )
              : runtime.start().pipe(
                  Effect.map((started) => ({
                    ...started,
                    initializeResult: {
                      ...started.initializeResult,
                      _meta: { steers: gains(runtimeOrdinal) },
                      agentCapabilities: {
                        loadSession: false,
                        sessionCapabilities: gains(runtimeOrdinal) ? { fork: {}, resume: {} } : {},
                      },
                    },
                  })),
                ),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-test-replacement-capabilities");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          steersWithPrompt: (initialize) => initialize._meta?.steers === true,
          makeRuntime,
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-replacement-capabilities");
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const { runtime, providerThread, runtimePolicy, modelSelection } = yield* openAcpTestSession(
        adapter,
        {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-replacement-capabilities"),
          events,
        },
      );
      const negotiated = () => {
        const { capabilities } = runtime.providerSession;
        return {
          fork: capabilities.threads.canForkThread,
          resume: capabilities.sessions.canResumeSessionAfterRestart,
          steering: capabilities.turns.supportsActiveSteering,
          restartable: runtime.canResumeAfterRestart,
        };
      };
      const sessionUpdates = Effect.gen(function* () {
        const updates: Array<ReturnType<typeof negotiated>> = [];
        while (true) {
          const event = yield* Queue.poll(events);
          if (Option.isNone(event)) return updates;
          if (event.value.type !== "provider_session.updated") continue;
          const { capabilities } = event.value.providerSession;
          updates.push({
            fork: capabilities.threads.canForkThread,
            resume: capabilities.sessions.canResumeSessionAfterRestart,
            steering: capabilities.turns.supportsActiveSteering,
            restartable: runtime.canResumeAfterRestart,
          });
        }
      });
      const lost = { fork: false, resume: false, steering: false, restartable: false };
      const gained = { fork: true, resume: true, steering: true, restartable: true };
      assert.deepEqual(negotiated(), lost);
      yield* sessionUpdates;
      const replace = runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
        existingProviderThread: providerThread,
        forceNewNativeThread: true,
      });

      const failed = yield* replace.pipe(Effect.flip);
      assert.include(String(failed.cause), "Forced replacement candidate failure");
      assert.deepEqual(negotiated(), lost);
      assert.deepEqual(yield* sessionUpdates, []);

      yield* replace;
      assert.deepEqual(negotiated(), gained);
      assert.deepEqual(yield* sessionUpdates, [gained]);

      yield* replace;
      assert.deepEqual(negotiated(), lost);
      assert.deepEqual(yield* sessionUpdates, [lost]);
      const fork = yield* runtime
        .forkThread({
          sourceProviderThread: providerThread,
          targetThreadId: ThreadId.make("thread-acp-replacement-capabilities-fork"),
        })
        .pipe(Effect.flip);
      assert.include(String(fork.cause), "did not negotiate session/fork");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("closes the ACP runtime when the agent never answers session/close", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment: toMockAgentEnv({ hangCloseSession: true }),
      });
      let runtimeClosed = false;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            Effect.addFinalizer(() =>
              Effect.sync(() => {
                runtimeClosed = true;
              }),
            ).pipe(Effect.andThen(makeRuntime(runtimeInput))),
        },
        selfInvocation,
      });
      const sessionScope = yield* Scope.make();
      yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-acp-unanswered-close"),
          providerSessionId: ProviderSessionId.make("provider-session-acp-unanswered-close"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
      const closing = yield* Scope.close(sessionScope, Exit.void).pipe(Effect.forkDetach);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "session/close",
        ),
        Stream.runHead,
      );
      yield* TestClock.adjust("10 seconds");
      const closed = yield* Fiber.await(closing).pipe(
        Effect.timeoutOption("5 seconds"),
        TestClock.withLive,
      );
      assert.isTrue(Option.isSome(closed));
      assert.isTrue(runtimeClosed);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("drains native ACP cancellation before admitting the next prompt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const native: { current?: AcpSessionRuntime.AcpSessionRuntime["Service"] } = {};
      const instanceId = ProviderInstanceId.make("acp-native-cancel");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          extractSubagentUpdate: (tool) =>
            tool.toolCallId === "native-failed-tool"
              ? {
                  nativeTaskId: tool.toolCallId,
                  childSessionId: null,
                  prompt: "Run a command",
                  title: null,
                  model: null,
                  status: tool.status === "failed" ? "failed" : "running",
                  result: tool.status === "failed" ? "Permission denied" : null,
                  suppressNormalTool: tool.status !== "failed",
                }
              : undefined,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            environment: toMockAgentEnv({ completeFirstPromptOnCancel: true }),
            protocolEvents,
            cancelBehavior: "wait-for-prompt",
            wrapRuntime: (runtime) => {
              native.current = runtime;
              return runtime;
            },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-native-cancel");
      const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("session-acp-native-cancel"),
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      const started = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "native-cancel-tool",
          ),
          Stream.runHead,
        ),
      );
      if (
        started.type !== "turn_item.updated" ||
        started.turnItem.providerTurnId === null ||
        native.current === undefined
      ) {
        return yield* Effect.die("Expected the native cancellable command");
      }
      const providerTurnId = started.turnItem.providerTurnId;
      const interrupt = yield* runtime
        .interruptTurn({ providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "incoming" &&
            typeof event.payload === "string" &&
            event.payload.includes("native-cancel-received"),
        ),
        Stream.runHead,
      );
      yield* native.current.request("_test/finish-cancel", {});
      yield* Fiber.join(interrupt);
      const untilTerminal = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil(
            (event) => event.type === "turn.terminal" && event.providerTurnId === providerTurnId,
          ),
          Stream.runCollect,
        ),
      );
      const terminal = untilTerminal.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "interrupted");
      // The agent fails the command Stop cut off, then updates its output.
      const command = untilTerminal
        .flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "native-cancel-tool"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      const unseenCommand = untilTerminal
        .flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "native-unseen-cancel-tool"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      assert.equal(unseenCommand?.status, "interrupted");
      assert.equal(command?.status, "interrupted");
      assert.include(command?.type === "command_execution" ? command.output : "", "exit 130");
      const failure = untilTerminal
        .flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "native-failed-tool"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      // With no cancellation signal from the agent, every failure after Stop reads as the Stop.
      assert.equal(failure?.status, "interrupted");
      const subagent = untilTerminal
        .flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "subagent"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      assert.equal(subagent?.status, "interrupted");
      assert.include(
        failure?.type === "command_execution" ? failure.output : "",
        "Permission denied",
      );
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
      );
      const nextTerminal = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) => event.type === "turn.terminal" && event.providerTurnId !== providerTurnId,
          ),
          Stream.runHead,
        ),
      );
      assert.equal(nextTerminal.type === "turn.terminal" && nextTerminal.status, "completed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("treats a second hard Stop as success when the turn is already gone", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: false,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupTerminationGrace: 0,
            environment: toMockAgentEnv({ hangPromptForever: true }),
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-double-stop");
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-double-stop"),
        events,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }))
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId,
        requestRuntimeRestart: true,
      });
      const second = yield* Effect.exit(
        runtime.interruptTurn({
          providerThread,
          providerTurnId,
          requestRuntimeRestart: true,
        }),
      );
      assert.isTrue(Exit.isSuccess(second), "duplicate hard Stop must be idempotent");
      let terminal: string | null = null;
      while (terminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
          terminal = event.status;
        }
      }
      assert.equal(terminal, "interrupted");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("durably poisons start and resume when required hard teardown is unavailable", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: toMockAgentEnv({ hangPromptForever: true }),
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-missing-hard-teardown");
      const { runtime, providerThread, runtimePolicy, modelSelection } = yield* openAcpTestSession(
        adapter,
        {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-missing-hard-teardown"),
        },
      );
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const interruptExit = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.exit);
      if (Exit.isSuccess(interruptExit)) assert.fail("missing hard teardown must fail interrupt");
      assert.include(Cause.pretty(interruptExit.cause), "session is poisoned");

      const startExit = yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.exit);
      if (Exit.isSuccess(startExit)) assert.fail("poisoned session must reject startTurn");
      assert.include(Cause.pretty(startExit.cause), "session is poisoned");
      const resumeExit = yield* runtime
        .resumeThread({ providerThread, modelSelection, runtimePolicy })
        .pipe(Effect.exit);
      if (Exit.isSuccess(resumeExit)) assert.fail("poisoned session must reject resumeThread");
      assert.include(Cause.pretty(resumeExit.cause), "session is poisoned");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("holds concurrent startTurn behind successful hard teardown and reloads once", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const teardownStarted = yield* Deferred.make<void>();
      const releaseTeardown = yield* Deferred.make<void>();
      let runtimeOrdinalSeen = 0;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: () =>
              Deferred.succeed(teardownStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTeardown)),
              ),
            environment: (runtimeOrdinal) => {
              runtimeOrdinalSeen = runtimeOrdinal;
              return runtimeOrdinal === 1 ? toMockAgentEnv({ hangPromptForever: true }) : {};
            },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-concurrent-hard-teardown");
      const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-concurrent-hard-teardown"),
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* pollProtocolMethods(protocolEvents);
      const interruptFiber = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(teardownStarted);
      const startFiber = yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isUndefined(startFiber.pollUnsafe());
      assert.equal(runtimeOrdinalSeen, 1);
      const methodsDuringTeardown = yield* pollProtocolMethods(protocolEvents);
      assert.notInclude(methodsDuringTeardown, "session/resume");
      assert.notInclude(methodsDuringTeardown, "session/prompt");

      yield* Deferred.succeed(releaseTeardown, undefined);
      yield* Fiber.join(interruptFiber);
      yield* Fiber.join(startFiber);
      assert.equal(runtimeOrdinalSeen, 2);
      const replacementMethods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(replacementMethods.filter((method) => method === "session/resume").length, 1);
      if (!replacementMethods.includes("session/prompt")) {
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
          ),
          Stream.runHead,
        );
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("lets a caller abandon Stop while hard teardown stalls, and finishes the teardown", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const teardownStarted = yield* Deferred.make<void>();
      const releaseTeardown = yield* Deferred.make<void>();
      let runtimeOrdinalSeen = 0;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: () =>
              Deferred.succeed(teardownStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTeardown)),
              ),
            environment: (runtimeOrdinal) => {
              runtimeOrdinalSeen = runtimeOrdinal;
              return runtimeOrdinal === 1 ? toMockAgentEnv({ hangPromptForever: true }) : {};
            },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-abandoned-hard-teardown");
      const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-abandoned-hard-teardown"),
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* pollProtocolMethods(protocolEvents);
      const interruptFiber = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(teardownStarted);

      // The session manager's Stop timeout interrupts this call; it must not wait for teardown.
      yield* Fiber.interrupt(interruptFiber);

      const startFiber = yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.succeed(releaseTeardown, undefined);
      yield* Fiber.join(startFiber);
      assert.equal(runtimeOrdinalSeen, 2);
      const replacementMethods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(replacementMethods.filter((method) => method === "session/resume").length, 1);
    }).pipe(Effect.provide(layerTest)),
  );
});
