import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ChiefOfStaffScope,
  type OrchestrationV2ProviderThread,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@hobotnica/contracts";
import {
  type AcpAdapterV2ExtensionContext,
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
} from "@hobotnica/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { chiefOfStaffOrchestrationSection } from "@hobotnica/provider-core/server/orchestrationInstructions";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { AcpRequestError } from "effect-acp/errors";
import {
  ACP_TEST_DRIVER,
  bundledMockAgentPath,
  layerTest,
  makeMockRuntime,
  makeTurnInput,
  openAcpTestSession,
  useBundledAcpAgents,
} from "./AcpAdapterV2.testkit.ts";

type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
type StopReason = Effect.Success<ReturnType<Runtime["prompt"]>>["stopReason"];

const SESSION_ID = "mock-session-1";
const THREAD_ID = ThreadId.make("thread-acp-instruction-delivery");
const INSTRUCTIONS = "<hobotnica_instructions>";
const RUNTIME_INFO = "<runtime_info>";
const DEFAULT_MODE = "Hobotnica interaction mode: Default";
const PLAN_MODE = "Hobotnica interaction mode: Plan";

/** Opens a session over the mock agent; the test answers every prompt itself. */
const open = Effect.fnUntraced(function* (input: {
  readonly stored?: OrchestrationV2ProviderThread;
  readonly onPrompt?: (
    ordinal: number,
    extension: AcpAdapterV2ExtensionContext,
  ) => Effect.Effect<StopReason, AcpRequestError>;
  readonly afterPromptWireSettled?: () => Effect.Effect<void>;
  readonly mcpToolExposure?: "deferred-proxy";
}) {
  const instanceId = ProviderInstanceId.make("acp-test-instruction-delivery");
  const threadId = THREAD_ID;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const prompts: Array<string> = [];
  let runtimes = 0;
  let sessionUpdate: Parameters<Runtime["handleSessionUpdate"]>[0] = () => Effect.void;
  let extension: AcpAdapterV2ExtensionContext | undefined;
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      ...(input.mcpToolExposure === undefined ? {} : { mcpToolExposure: input.mcpToolExposure }),
      registerExtensions: (context) =>
        Effect.sync(() => {
          extension = context;
        }),
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath: yield* bundledMockAgentPath,
        wrapRuntime: (runtime, ordinal) => {
          runtimes = ordinal;
          return {
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                sessionUpdate = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            prompt: (payload, options) =>
              Effect.gen(function* () {
                prompts.push(
                  payload.prompt
                    .flatMap((block) => (block.type === "text" ? [block.text] : []))
                    .join("\n"),
                );
                if (options?.dispatched !== undefined) {
                  yield* Deferred.succeed(options.dispatched, undefined);
                }
                const stopReason =
                  input.onPrompt === undefined
                    ? ("end_turn" as const)
                    : yield* input.onPrompt(prompts.length, extension!);
                return { stopReason };
              }),
          };
        },
      }),
    },
    ...(input.afterPromptWireSettled === undefined
      ? {}
      : { testHooks: { afterPromptWireSettled: input.afterPromptWireSettled } }),
  });
  const { stored } = input;
  const { runtime, providerThread, modelSelection, runtimePolicy } = yield* openAcpTestSession(
    adapter,
    {
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-acp-instruction-delivery"),
      events,
      ...(stored === undefined ? {} : { initialNativeThreadId: SESSION_ID }),
    },
  );
  let current =
    stored === undefined
      ? providerThread
      : yield* runtime.resumeThread({ providerThread: stored, modelSelection, runtimePolicy });
  const until = Effect.fnUntraced(function* (
    matches: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean,
  ) {
    while (true) {
      const event = yield* Queue.take(events);
      if (event.type === "provider_thread.updated") current = event.providerThread;
      if (matches(event)) return;
    }
  });
  return {
    current: () => current,
    /** How many agent processes the session has started. */
    runtimes: () => runtimes,
    delivered: () => current.nativeMetadata?.deliveredInstructions,
    /** Runs a turn to its end and returns the prompt the agent got. */
    turn: Effect.fnUntraced(function* (
      ordinal: number,
      messageText: string,
      interactionMode: "default" | "plan" = "default",
      chiefOfStaffScope?: OrchestrationV2ChiefOfStaffScope,
    ) {
      const turnInput = makeTurnInput({
        threadId,
        providerThread: current,
        instanceId,
        runtimePolicy: { ...runtimePolicy, interactionMode },
        now: yield* DateTime.now,
        ordinal,
        messageText,
      });
      yield* runtime.startTurn({
        ...turnInput,
        appThread: {
          ...turnInput.appThread,
          ...(chiefOfStaffScope === undefined ? {} : { chiefOfStaffScope }),
        },
      });
      yield* until((event) => event.type === "turn.terminal");
      return prompts.at(-1) ?? "";
    }),
    untilSessionReport: until(
      (event) => event.type === "provider_thread.updated" && event.sessionScoped === true,
    ),
    compactWhileIdle: (compactionId: string) =>
      Effect.suspend(() =>
        sessionUpdate({
          sessionId: SESSION_ID,
          update: { sessionUpdate: "compaction_update", compactionId, status: "completed" },
        }),
      ),
  };
});

/** One thread's stored record after its first turn, from a process that is gone. */
const storedAfterFirstTurn = Effect.gen(function* () {
  const first = yield* open({});
  const prompt = yield* first.turn(1, "Say hi");
  assert.include(prompt, INSTRUCTIONS);
  assert.include(prompt, RUNTIME_INFO);
  return first.current();
}).pipe(Effect.scoped);

describe("AcpAdapterV2 instruction delivery", () => {
  useBundledAcpAgents();

  it.effect("does not resend delivered instructions when the native session is reopened", () =>
    Effect.gen(function* () {
      const stored = yield* storedAfterFirstTurn;
      const record = stored.nativeMetadata?.deliveredInstructions;
      assert.equal(record?.nativeThreadId, SESSION_ID);
      // The stored record is two digests, never the text itself.
      assert.match(record?.instructions ?? "", /^[\w-]{43}$/);
      assert.match(record?.runtimeInstructions ?? "", /^[\w-]{43}$/);

      const reopened = yield* open({ stored });
      assert.equal(yield* reopened.turn(2, "Say bye"), "Say bye");
      assert.deepEqual(reopened.delivered(), record);
      // A changed mode still reaches the agent, and replaces the record.
      const planned = yield* reopened.turn(3, "Plan it", "plan");
      assert.include(planned, PLAN_MODE);
      assert.notInclude(planned, RUNTIME_INFO);
      assert.notEqual(reopened.delivered()?.instructions, record?.instructions);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "resends instructions once when the thread gains, changes or loses its staff role",
    () =>
      Effect.gen(function* () {
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-acp-chief"),
          threadId: THREAD_ID,
          providerSessionId: "acp-chief",
          providerInstanceId: ProviderInstanceId.make("acp-test-instruction-delivery"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer acp-chief-fixture",
          browserToolsAvailable: false,
        });
        const project = chiefOfStaffOrchestrationSection("project");
        const global = chiefOfStaffOrchestrationSection("global");
        const session = yield* open({});
        assert.notInclude(yield* session.turn(1, "One"), "Chief of Staff");
        const ordinary = session.delivered()?.instructions;
        assert.include(yield* session.turn(2, "Two", "default", "project"), project);
        assert.equal(yield* session.turn(3, "Three", "default", "project"), "Three");
        const widened = yield* session.turn(4, "Four", "default", "global");
        assert.include(widened, global);
        assert.notInclude(widened, project);
        const demoted = yield* session.turn(5, "Five");
        assert.include(demoted, INSTRUCTIONS);
        assert.notInclude(demoted, "Chief of Staff");
        assert.equal(session.delivered()?.instructions, ordinary);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { exposure: undefined, restarts: [0, 1, 1, 2, 3] },
    // A tool proxy's fixed list changes only when the role starts or ends, not between scopes.
    { exposure: "deferred-proxy" as const, restarts: [0, 1, 1, 1, 2] },
  ])(
    "reopens the native session for a changed staff role's tools ($exposure)",
    ({ exposure, restarts }) =>
      Effect.gen(function* () {
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-acp-role"),
          threadId: THREAD_ID,
          providerSessionId: "acp-role",
          providerInstanceId: ProviderInstanceId.make("acp-test-instruction-delivery"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer acp-role-fixture",
          browserToolsAvailable: false,
        });
        const session = yield* open(exposure === undefined ? {} : { mcpToolExposure: exposure });
        const opened = session.runtimes();
        const roles = [undefined, "project", "project", "global", undefined] as const;
        const started: Array<number> = [];
        for (const [index, role] of roles.entries()) {
          yield* session.turn(index + 1, `Turn ${index + 1}`, "default", role);
          started.push(session.runtimes() - opened);
          // The new process continues the same conversation.
          assert.equal(session.current().nativeThreadRef?.nativeId, SESSION_ID);
        }
        assert.deepEqual(started, restarts);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("resends instructions a reopened session lost before its first prompt", () =>
    Effect.gen(function* () {
      const stored = yield* storedAfterFirstTurn;
      const compacted = yield* Effect.gen(function* () {
        const idle = yield* open({ stored });
        assert.isDefined(idle.delivered());
        yield* idle.compactWhileIdle("compact-idle");
        yield* idle.untilSessionReport;
        return idle.current();
      }).pipe(Effect.scoped);
      assert.isUndefined(compacted.nativeMetadata?.deliveredInstructions);

      const reopened = yield* open({ stored: compacted });
      const resent = yield* reopened.turn(2, "Go on");
      assert.include(resent, INSTRUCTIONS);
      assert.include(resent, RUNTIME_INFO);
      assert.isDefined(reopened.delivered());
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ignores a record that belongs to another native session", () =>
    Effect.gen(function* () {
      const stored = yield* storedAfterFirstTurn;
      const reopened = yield* open({
        stored: {
          ...stored,
          nativeMetadata: {
            ...stored.nativeMetadata,
            deliveredInstructions: {
              ...stored.nativeMetadata?.deliveredInstructions,
              nativeThreadId: "another-session",
            },
          },
        },
      });
      assert.isUndefined(reopened.delivered());
      assert.include(yield* reopened.turn(2, "Go on"), INSTRUCTIONS);
      assert.equal(reopened.delivered()?.nativeThreadId, SESSION_ID);
    }).pipe(Effect.provide(layerTest)),
  );

  /** The agent goes idle, which settles the turn, before it answers `session/prompt`. */
  const settleBefore =
    <E extends AcpRequestError = never>(replies: ReadonlyArray<Deferred.Deferred<StopReason, E>>) =>
    (ordinal: number, extension: AcpAdapterV2ExtensionContext) =>
      Effect.gen(function* () {
        const reply = replies[ordinal - 1];
        if (reply === undefined) return "end_turn" as const;
        yield* extension.reportForegroundWork({ sessionId: SESSION_ID, state: "running" });
        yield* extension.reportForegroundWork({ sessionId: SESSION_ID, state: "idle" });
        return yield* Deferred.await(reply);
      });

  it.effect("a late reply cannot replace a newer turn's delivered instructions", () =>
    Effect.gen(function* () {
      const replies = [yield* Deferred.make<StopReason>(), yield* Deferred.make<StopReason>()];
      const settled = yield* Queue.unbounded<void>();
      const acp = yield* open({
        onPrompt: settleBefore(replies),
        afterPromptWireSettled: () => Queue.offer(settled, undefined).pipe(Effect.asVoid),
      });
      assert.include(yield* acp.turn(1, "one"), DEFAULT_MODE);
      assert.include(yield* acp.turn(2, "two", "plan"), PLAN_MODE);
      const record = acp.delivered();
      assert.isDefined(record?.instructions);

      for (const reply of replies.toReversed()) {
        yield* Deferred.succeed(reply, "end_turn");
        yield* Queue.take(settled);
      }
      assert.equal(yield* acp.turn(3, "three", "plan"), "three");
      assert.deepEqual(acp.delivered(), record);
      assert.include(yield* acp.turn(4, "four"), DEFAULT_MODE);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("drops the record when a settled turn's prompt is refused after all", () =>
    Effect.gen(function* () {
      const reply = yield* Deferred.make<StopReason>();
      const acp = yield* open({ onPrompt: settleBefore([reply]) });
      yield* acp.turn(1, "one");
      assert.isDefined(acp.delivered());

      yield* Deferred.succeed(reply, "refusal");
      yield* acp.untilSessionReport;
      assert.isUndefined(acp.delivered());
      assert.include(yield* acp.turn(2, "two"), INSTRUCTIONS);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("resends instructions after a reopen when a settled turn's prompt call fails", () =>
    Effect.gen(function* () {
      const stored = yield* Effect.gen(function* () {
        const reply = yield* Deferred.make<StopReason, AcpRequestError>();
        const acp = yield* open({ onPrompt: settleBefore([reply]) });
        yield* acp.turn(1, "one");
        assert.isDefined(acp.delivered());

        yield* Deferred.fail(reply, AcpRequestError.internalError("Prompt rejected"));
        yield* acp.untilSessionReport;
        assert.isUndefined(acp.delivered());
        return acp.current();
      }).pipe(Effect.scoped);

      const reopened = yield* open({ stored });
      const resent = yield* reopened.turn(2, "two");
      assert.include(resent, INSTRUCTIONS);
      assert.include(resent, RUNTIME_INFO);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a late prompt failure keeps a newer turn's delivered instructions", () =>
    Effect.gen(function* () {
      const reply = yield* Deferred.make<StopReason, AcpRequestError>();
      const acp = yield* open({ onPrompt: settleBefore([reply]) });
      assert.include(yield* acp.turn(1, "one"), DEFAULT_MODE);
      assert.include(yield* acp.turn(2, "two", "plan"), PLAN_MODE);
      const record = acp.delivered();
      assert.isDefined(record?.instructions);

      yield* Deferred.fail(reply, AcpRequestError.internalError("Prompt rejected"));
      yield* acp.untilSessionReport;
      // The plan block belongs to turn 2; only the runtime notes turn 1 carried are resent.
      const third = yield* acp.turn(3, "three", "plan");
      assert.notInclude(third, PLAN_MODE);
      assert.include(third, RUNTIME_INFO);
      assert.deepEqual(acp.delivered(), record);
    }).pipe(Effect.provide(layerTest)),
  );
});
