import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
} from "@hobotnica/provider-acp/server/adapter";
import { acpScopedNativeId } from "@hobotnica/provider-acp/testing";
import { toMockAgentEnv } from "../../testUtils/bundledAcpAgents.ts";
import {
  openAcpTestSession,
  makeTurnInput,
  useBundledAcpAgents,
  layerTest,
  bundledMockAgentPath,
  ACP_TEST_DRIVER,
  makeMockRuntime,
  makeInstructionCompactionHarness,
  assertReinjectedInstructions,
  makeAdvertisedCompactionHarness,
} from "./AcpAdapterV2.testkit.ts";

describe("AcpAdapterV2", () => {
  useBundledAcpAgents();

  it.effect.each([
    { ending: "stays alive", agentExits: false },
    { ending: "exits", agentExits: true },
  ])("settles a prompt the agent cancels when nobody stopped it (agent $ending)", (testCase) =>
    Effect.gen(function* () {
      const harness = yield* makeInstructionCompactionHarness({});
      yield* harness.sessionUpdateDuringNextPrompt({
        sessionUpdate: "tool_call",
        toolCallId: "orphaned-tool",
        title: "sleep 300",
        kind: "execute",
        status: "in_progress",
      });
      yield* testCase.agentExits
        ? harness.exitAfterNextCancel
        : harness.reportNextPromptStopped("cancelled");
      yield* harness.runTurn("Start a long command.", testCase.agentExits ? "failed" : "cancelled");
      const events = harness.lastTurnEvents();
      const terminal = events.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" ? terminal.failure?.class : undefined,
        testCase.agentExits ? "transport_error" : undefined,
      );
      const statuses = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId?.endsWith("orphaned-tool")
          ? [event.turnItem.status]
          : [],
      );
      assert.equal(statuses[0], "running");
      assert.equal(statuses.at(-1), testCase.agentExits ? "failed" : "interrupted");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["cancelled", "refusal", "error"] as const)(
    "reinjects ACP instructions after protocol compaction, during reinjection, prompt preparation, or while idle (%s)",
    (stopReason) =>
      Effect.gen(function* () {
        const {
          runTurn,
          idleSessionUpdate,
          sessionUpdateDuringNextPreparation,
          reportNextPromptStopped,
        } = yield* makeInstructionCompactionHarness(
          toMockAgentEnv({
            compactionPromptOrdinals: [2, 4],
            openCompactionPromptOrdinals: [9],
          }),
        );
        const expectedStatus = stopReason === "cancelled" ? "cancelled" : "failed";
        yield* reportNextPromptStopped(stopReason);
        assertReinjectedInstructions(yield* runTurn("Start work.", expectedStatus), "Start work.");
        assertReinjectedInstructions(
          yield* runTurn("Continue until context compacts."),
          "Continue until context compacts.",
        );
        assert.deepEqual(yield* runTurn("  /repro-skill"), [
          { type: "text", text: "/repro-skill" },
        ]);
        assertReinjectedInstructions(
          yield* runTurn("Continue after compaction."),
          "Continue after compaction.",
        );
        assertReinjectedInstructions(
          yield* runTurn("Continue after the second compaction."),
          "Continue after the second compaction.",
        );
        assert.deepEqual(yield* runTurn("Finish work."), [{ type: "text", text: "Finish work." }]);

        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-idle",
          status: "completed",
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after idle compaction."),
          "Continue after idle compaction.",
        );
        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-idle",
          status: "completed",
        });
        assert.deepEqual(yield* runTurn("Continue after a repeated compaction update."), [
          { type: "text", text: "Continue after a repeated compaction update." },
        ]);
        yield* runTurn("End this turn while compaction is still running.");
        assertReinjectedInstructions(
          yield* runTurn("Continue after the turn ended mid-compaction."),
          "Continue after the turn ended mid-compaction.",
        );
        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-13",
          status: "completed",
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after the compaction really finished."),
          "Continue after the compaction really finished.",
        );
        yield* sessionUpdateDuringNextPreparation({
          sessionUpdate: "compaction_update",
          compactionId: "compact-while-preparing",
          status: "completed",
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after a compaction during prompt preparation."),
          "Continue after a compaction during prompt preparation.",
        );
        assert.deepEqual(yield* runTurn("Finish after that reinjection."), [
          { type: "text", text: "Finish after that reinjection." },
        ]);
        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-before-undelivered-prompt",
          status: "completed",
        });
        yield* reportNextPromptStopped(stopReason);
        assertReinjectedInstructions(
          yield* runTurn("Do not retain this prompt.", expectedStatus),
          "Do not retain this prompt.",
        );
        assertReinjectedInstructions(
          yield* runTurn("Continue after the undelivered prompt."),
          "Continue after the undelivered prompt.",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "reinjects ACP instructions after successful native compact, but not failed compact",
    () =>
      Effect.gen(function* () {
        const { runTurn } = yield* makeInstructionCompactionHarness(
          toMockAgentEnv({ failPromptOrdinal: 2 }),
        );
        yield* runTurn("Start work.");
        assert.deepEqual(yield* runTurn("/compact", "failed"), [
          { type: "text", text: "/compact" },
        ]);
        assert.deepEqual(yield* runTurn("Continue after failure."), [
          { type: "text", text: "Continue after failure." },
        ]);
        assert.deepEqual(yield* runTurn("/compact"), [{ type: "text", text: "/compact" }]);
        assert.deepEqual(yield* runTurn("/repro-skill"), [{ type: "text", text: "/repro-skill" }]);
        assertReinjectedInstructions(yield* runTurn("Continue work."), "Continue work.");
        assert.deepEqual(yield* runTurn("Finish work."), [{ type: "text", text: "Finish work." }]);
        // Agents such as Grok accept preservation instructions after the command.
        assert.deepEqual(yield* runTurn("/compact keep the plan"), [
          { type: "text", text: "/compact keep the plan" },
        ]);
        assertReinjectedInstructions(
          yield* runTurn("Continue after the focused compact."),
          "Continue after the focused compact.",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([false, true])(
    "sends a bare /compact prompt with protocol compaction %s",
    (structured) =>
      Effect.gen(function* () {
        const harness = yield* makeAdvertisedCompactionHarness(
          toMockAgentEnv({
            availableCommands: ["compact", "plan"],
            compactionPromptOrdinals: structured ? [1] : [],
          }),
        );
        const compacted = yield* harness.compact();
        assert.isTrue(Exit.isSuccess(compacted));
        assert.deepEqual(yield* harness.nextPromptTexts(), [{ type: "text", text: "/compact" }]);
        const events = yield* harness.runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.contextUsage === null,
          ),
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "compaction" &&
              event.turnItem.status === "completed" &&
              event.turnItem.title === (structured ? "Compact context" : "Context compacted"),
          ),
        );
        assert.lengthOf(
          events.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "compaction" &&
              event.turnItem.status === "completed",
          ),
          1,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([
    { active: "plan", target: "compact", allowed: true },
    // regression: #39880 omp advertises a loaded session's commands ~50 ms after session/load.
    { active: "plan", target: "compact", allowed: true, loadedCommandsDelayMs: 50 },
    { active: "compact", target: "plan", allowed: false },
    { active: "compact", target: undefined, allowed: false },
  ])(
    "validates the target session's compact command ($active -> $target)",
    ({ active, target, allowed, loadedCommandsDelayMs }) =>
      Effect.gen(function* () {
        const harness = yield* makeAdvertisedCompactionHarness(
          toMockAgentEnv({
            availableCommands: [active],
            ...(target === undefined ? {} : { loadedCommands: [target] }),
            ...(loadedCommandsDelayMs === undefined ? {} : { loadedCommandsDelayMs }),
          }),
        );
        const result = yield* harness.compact(true);
        assert.equal(Exit.isSuccess(result), allowed);
        if (allowed) {
          assert.deepEqual(yield* harness.nextPromptTexts(), [{ type: "text", text: "/compact" }]);
          yield* harness.runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runDrain,
          );
        } else {
          const error = Exit.isFailure(result) ? Cause.squash(result.cause) : undefined;
          assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
          assert.instanceOf(
            (error as ProviderAdapter.ProviderAdapterTurnStartError).cause,
            ProviderAdapter.ProviderCompactionUnsupportedError,
          );
          assert.isTrue(
            (error as ProviderAdapter.ProviderAdapterTurnStartError).refusedBeforePrompt,
          );
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "delivers MCP appContext once per session, skips slash commands, and resends after unsuccessful turns, compaction, or runtime restart",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let runtimeCount = 0;
        let cancelCalled: Deferred.Deferred<void> | undefined;
        const prompts: Array<string> = [];
        const queuedResponses: Array<
          | { readonly _tag: "immediate"; readonly response: EffectAcpSchema.PromptResponse }
          | {
              readonly _tag: "gated";
              readonly started: Deferred.Deferred<void>;
              readonly gate: Deferred.Deferred<EffectAcpSchema.PromptResponse>;
            }
        > = [];
        const instanceId = ProviderInstanceId.make("acp-test-app-context-lifecycle");
        const threadId = ThreadId.make("thread-acp-app-context-lifecycle");
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            restartRuntimeAfterInterrupt: true,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => {
                runtimeCount += 1;
                return {
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      sessionUpdateHandler = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  cancel: Effect.suspend(() =>
                    cancelCalled === undefined
                      ? Effect.void
                      : Deferred.succeed(cancelCalled, undefined).pipe(Effect.asVoid),
                  ),
                  prompt: (payload, promptOptions) =>
                    Effect.gen(function* () {
                      prompts.push(
                        payload.prompt
                          .flatMap((block) => (block.type === "text" ? [block.text] : []))
                          .join("\n"),
                      );
                      if (promptOptions?.dispatched) {
                        yield* Deferred.succeed(promptOptions.dispatched, undefined);
                      }
                      const next = queuedResponses.shift();
                      if (next === undefined) {
                        return { stopReason: "end_turn" as const };
                      }
                      if (next._tag === "immediate") {
                        return next.response;
                      }
                      yield* Deferred.succeed(next.started, undefined);
                      return yield* Deferred.await(next.gate);
                    }),
                };
              },
            }),
          },
        });
        const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-app-context-lifecycle"),
        });
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return assert.fail("expected native session id");
        let ordinal = 0;
        const noteSetAt = "2026-11-23T14:02:17.000Z";
        const runTurn = (input: {
          readonly text: string;
          readonly note: string;
          readonly response?: EffectAcpSchema.PromptResponse;
        }) =>
          Effect.gen(function* () {
            ordinal += 1;
            if (input.response !== undefined) {
              queuedResponses.push({ _tag: "immediate", response: input.response });
            }
            yield* runtime.startTurn({
              ...makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal,
                messageText: input.text,
              }),
              appContext: [{ key: "mcp_app_item-1", text: input.note, updatedAt: noteSetAt }],
            });
            const events = Array.from(
              yield* runtime.events.pipe(
                Stream.takeUntil((event) => event.type === "turn.terminal"),
                Stream.runCollect,
              ),
            );
            const terminal = events.at(-1);
            return {
              prompt: prompts.at(-1) ?? "",
              status: terminal?.type === "turn.terminal" ? terminal.status : null,
              failure: terminal?.type === "turn.terminal" ? terminal.failure : null,
            };
          });

        // Every send, a resend included, says when the app set the note.
        const tag = (note: string) =>
          `<external_mcp_app_item-1 updated_at="${noteSetAt}">${note}</external_mcp_app_item-1>`;

        // An unsuccessful stop reason must not mark appContext delivered.
        const refusedTurn = yield* runTurn({
          text: "Refused attempt",
          note: "Created Jira issue PROJ-42",
          response: { stopReason: "refusal" },
        });
        assert.include(refusedTurn.prompt, tag("Created Jira issue PROJ-42"));

        // Interrupted turns must not mark appContext delivered even if the prompt answers end_turn.
        const interruptedStarted = yield* Deferred.make<void>();
        const interruptedGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        cancelCalled = yield* Deferred.make<void>();
        queuedResponses.push({
          _tag: "gated",
          started: interruptedStarted,
          gate: interruptedGate,
        });
        ordinal += 1;
        const interruptedOrdinal = ordinal;
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: interruptedOrdinal,
            messageText: "Interrupted attempt",
          }),
          appContext: [
            { key: "mcp_app_item-1", text: "Created Jira issue PROJ-42", updatedAt: noteSetAt },
          ],
        });
        yield* Deferred.await(interruptedStarted);
        assert.include(prompts.at(-1) ?? "", tag("Created Jira issue PROJ-42"));
        const interruptFiber = yield* runtime
          .interruptTurn({
            providerThread,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(
                instanceId,
                `${sessionId}:turn:${interruptedOrdinal}`,
              ),
            }),
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(cancelCalled);
        yield* Deferred.succeed(interruptedGate, { stopReason: "end_turn" });
        yield* Fiber.join(interruptFiber);
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        // Native slash commands skip appContext injection; the next normal turn sends it.
        const slashTurn = yield* runTurn({
          text: "  /repro-skill",
          note: "Created Jira issue PROJ-42",
        });
        assert.equal(slashTurn.status, "completed");
        assert.notInclude(slashTurn.prompt, "external_mcp_app_item-1");

        const deliveredTurn = yield* runTurn({
          text: "  /tmp/build.log shows a failure.",
          note: "Created Jira issue PROJ-42",
        });
        assert.equal(deliveredTurn.status, "completed");
        assert.include(deliveredTurn.prompt, tag("Created Jira issue PROJ-42"));

        // Unchanged note is not resent; changed note is sent once.
        const unchangedTurn = yield* runTurn({
          text: "Follow up",
          note: "Created Jira issue PROJ-42",
        });
        assert.notInclude(unchangedTurn.prompt, "external_mcp_app_item-1");

        const changedTurn = yield* runTurn({
          text: "Updated check",
          note: "Updated Jira issue PROJ-43",
        });
        assert.include(changedTurn.prompt, tag("Updated Jira issue PROJ-43"));

        const afterChangeTurn = yield* runTurn({
          text: "Second follow up",
          note: "Updated Jira issue PROJ-43",
        });
        assert.notInclude(afterChangeTurn.prompt, "external_mcp_app_item-1");

        // Compaction clears delivered appContext so the next turn resends it.
        yield* sessionUpdateHandler!({
          sessionId,
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "compact-app-context",
            status: "completed",
          },
        });
        const postCompactTurn = yield* runTurn({
          text: "After compaction",
          note: "Updated Jira issue PROJ-43",
        });
        assert.include(postCompactTurn.prompt, tag("Updated Jira issue PROJ-43"));

        const afterPostCompactTurn = yield* runTurn({
          text: "Already resent after compaction",
          note: "Updated Jira issue PROJ-43",
        });
        assert.notInclude(afterPostCompactTurn.prompt, "external_mcp_app_item-1");

        // Runtime restart clears delivered appContext even when resuming the same session id.
        const restartStarted = yield* Deferred.make<void>();
        const restartGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        cancelCalled = yield* Deferred.make<void>();
        queuedResponses.push({
          _tag: "gated",
          started: restartStarted,
          gate: restartGate,
        });
        ordinal += 1;
        const restartOrdinal = ordinal;
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: restartOrdinal,
            messageText: "Trigger restart",
          }),
          appContext: [
            { key: "mcp_app_item-1", text: "Updated Jira issue PROJ-43", updatedAt: noteSetAt },
          ],
        });
        yield* Deferred.await(restartStarted);
        const restartInterruptFiber = yield* runtime
          .interruptTurn({
            providerThread,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, `${sessionId}:turn:${restartOrdinal}`),
            }),
            requestRuntimeRestart: true,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(cancelCalled);
        yield* Deferred.succeed(restartGate, { stopReason: "cancelled" });
        yield* Fiber.join(restartInterruptFiber);
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        const postRestartTurn = yield* runTurn({
          text: "After runtime restart",
          note: "Updated Jira issue PROJ-43",
        });
        assert.isAbove(runtimeCount, 1);
        assert.include(postRestartTurn.prompt, tag("Updated Jira issue PROJ-43"));

        const capped = yield* runTurn({
          text: "Continue to the request cap",
          note: "Updated Jira issue PROJ-43",
          response: { stopReason: "max_turn_requests", _meta: { turnCount: 9, turnLimit: 9 } },
        });
        assert.equal(capped.status, "failed");
        assert.deepInclude(capped.failure, {
          class: "turn_limit_reached",
          code: "max_turn_requests",
          turnLimit: { canContinueInSession: true, turnCount: 9, turnLimit: 9 },
        });
        const cappedWithCountOnly = yield* runTurn({
          text: "Continue with a cap that omits the limit",
          note: "Updated Jira issue PROJ-43",
          response: {
            stopReason: "error",
            error: {
              code: -32603,
              message: "Agent stopped",
              data: { code: "max_turn_requests", turnCount: 9 },
            },
          },
        });
        assert.deepInclude(cappedWithCountOnly.failure, {
          class: "turn_limit_reached",
          turnLimit: { canContinueInSession: true, turnCount: 9 },
        });
        const cappedWithLimitOnly = yield* runTurn({
          text: "Continue with a cap that omits the count",
          note: "Updated Jira issue PROJ-43",
          response: { stopReason: "max_turn_requests", _meta: { turnLimit: 12 } },
        });
        assert.deepInclude(cappedWithLimitOnly.failure, {
          class: "turn_limit_reached",
          turnLimit: { canContinueInSession: true, turnLimit: 12 },
        });
        assert.equal(
          (yield* runTurn({
            text: "Finish in the same session",
            note: "Updated Jira issue PROJ-43",
          })).status,
          "completed",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([
    { name: "sends an image to an agent without image prompts as a file path", image: false },
    { name: "labels an image with the type its bytes have, not the declared one", image: true },
  ])("$name", ({ image }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const sent: Array<EffectAcpSchema.PromptRequest["prompt"]> = [];
      const instanceId = ProviderInstanceId.make("acp-test-image-without-image-prompts");
      const threadId = ThreadId.make("thread-acp-image-without-image-prompts");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          supportsImagePrompts: image,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (payload, promptOptions) =>
                Effect.sync(() => void sent.push(payload.prompt)).pipe(
                  Effect.andThen(runtime.prompt(payload, promptOptions)),
                ),
            }),
          }),
        },
      });
      const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-image-without-prompts"),
      });
      const screenshot = {
        type: "image",
        id: "screenshot-1",
        name: "screenshot.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 8,
      } as const;
      const screenshotPath = host.resolveAttachmentPath(screenshot);
      if (screenshotPath === null) return assert.fail("expected a screenshot path");
      const pngBytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
      yield* fileSystem.writeFile(screenshotPath, pngBytes);
      const base = makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        messageText: "What is in this screenshot?",
      });

      yield* runtime.startTurn({
        ...base,
        message: { ...base.message, attachments: [screenshot] },
      });
      const terminal = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );

      assert.equal(Option.getOrThrow(terminal).status, "completed");
      const blocks = sent[0] ?? [];
      assert.deepEqual(
        blocks.filter((block) => block.type !== "text"),
        image
          ? [
              {
                type: "image",
                data: Buffer.from(pngBytes).toString("base64"),
                mimeType: "image/png",
              },
            ]
          : [],
      );
      assert.include(
        blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
        `[Attached image "screenshot.jpg" is saved at: ${screenshotPath}]`,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "delivers changed appContext on steersWithPrompt and preserves undelivered notes on slash or failed steer",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const prompts: Array<string> = [];
        const promptGates: Array<{
          readonly started: Deferred.Deferred<void>;
          readonly gate: Deferred.Deferred<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >;
        }> = [];
        const queueGate = () =>
          Effect.gen(function* () {
            const entry = {
              started: yield* Deferred.make<void>(),
              gate: yield* Deferred.make<
                EffectAcpSchema.PromptResponse,
                EffectAcpErrors.AcpError
              >(),
            };
            promptGates.push(entry);
            return entry;
          });
        const instanceId = ProviderInstanceId.make("acp-test-app-context-steer-prompt");
        const threadId = ThreadId.make("thread-acp-app-context-steer-prompt");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            steersWithPrompt: () => true,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                prompt: (payload, promptOptions) =>
                  Effect.gen(function* () {
                    prompts.push(
                      payload.prompt
                        .flatMap((block) => (block.type === "text" ? [block.text] : []))
                        .join("\n"),
                    );
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    const next = promptGates.shift();
                    if (next === undefined) return { stopReason: "end_turn" as const };
                    yield* Deferred.succeed(next.started, undefined);
                    return yield* Deferred.await(next.gate);
                  }),
              }),
            }),
          },
        });
        const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-app-context-steer-prompt",
          ),
        });
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return assert.fail("expected native session id");
        const tag = (note: string) => `<external_mcp_app_item-1>${note}</external_mcp_app_item-1>`;
        const providerTurnIdFor = (ordinal: number) =>
          idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, `${sessionId}:turn:${ordinal}`),
          });
        const steer = (ordinal: number, text: string, note: string) =>
          runtime.steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:${ordinal}`),
            providerThread,
            providerTurnId: providerTurnIdFor(ordinal),
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`steer-${ordinal}-${prompts.length}`),
              text,
              attachments: [],
            },
            appContext: [{ key: "mcp_app_item-1", text: note }],
          });

        const turn1Initial = yield* queueGate();
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
            messageText: "Start turn 1",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note A" }],
        });
        yield* Deferred.await(turn1Initial.started);
        assert.include(prompts.at(-1) ?? "", tag("Note A"));

        // Unchanged note does not repeat on steer.
        const steer1 = yield* queueGate();
        yield* steer(1, "Keep going", "Note A");
        yield* Deferred.await(steer1.started);
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");
        yield* Deferred.succeed(turn1Initial.gate, { stopReason: "end_turn" });

        // Slash steer skips appContext so the next normal steer carries the changed note.
        const steerSlash = yield* queueGate();
        yield* steer(1, "/status", "Note B");
        yield* Deferred.await(steerSlash.started);
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");
        yield* Deferred.succeed(steer1.gate, { stopReason: "end_turn" });

        const steerChanged = yield* queueGate();
        yield* steer(1, "Use updated note", "Note B");
        yield* Deferred.await(steerChanged.started);
        assert.include(prompts.at(-1) ?? "", tag("Note B"));
        yield* Deferred.succeed(steerSlash.gate, { stopReason: "end_turn" });

        // Second steer with the same note does not resend it.
        const steerSame = yield* queueGate();
        yield* steer(1, "One more detail", "Note B");
        yield* Deferred.await(steerSame.started);
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");
        yield* Deferred.succeed(steerChanged.gate, { stopReason: "end_turn" });
        yield* Deferred.succeed(steerSame.gate, { stopReason: "end_turn" });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        // Turn 2 inherits delivered Note B; a failed prompt steer with Note C does not mark Note C delivered.
        const turn2Initial = yield* queueGate();
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
            messageText: "Start turn 2",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note B" }],
        });
        yield* Deferred.await(turn2Initial.started);
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");

        const steerFailed = yield* queueGate();
        yield* steer(2, "Try Note C", "Note C");
        yield* Deferred.await(steerFailed.started);
        assert.include(prompts.at(-1) ?? "", tag("Note C"));
        yield* Deferred.succeed(turn2Initial.gate, { stopReason: "end_turn" });
        yield* Deferred.fail(
          steerFailed.gate,
          new EffectAcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: "Steer prompt rejected",
            method: "session/prompt",
          }),
        );
        const turn2Events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const turn2Terminal = turn2Events.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" ? turn2Terminal.status : null,
          "failed",
        );

        // Turn 3 must resend Note C because the failed steer did not deliver it.
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
            messageText: "Start turn 3",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note C" }],
        });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        assert.include(prompts.at(-1) ?? "", tag("Note C"));
      }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "delivers changed appContext on native flavor.steering and preserves undelivered notes on failure",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const prompts: Array<string> = [];
        const steeredTexts: Array<string> = [];
        const steerOutcomes: Array<
          | { readonly _tag: "accept" }
          | { readonly _tag: "fail" }
          | {
              readonly _tag: "waitId";
              readonly steerId: string;
              readonly sent: Deferred.Deferred<void>;
            }
        > = [];
        const promptGates: Array<{
          readonly started: Deferred.Deferred<void>;
          readonly gate: Deferred.Deferred<EffectAcpSchema.PromptResponse>;
        }> = [];
        const queueGate = () =>
          Effect.gen(function* () {
            const entry = {
              started: yield* Deferred.make<void>(),
              gate: yield* Deferred.make<EffectAcpSchema.PromptResponse>(),
            };
            promptGates.push(entry);
            return entry;
          });
        const instanceId = ProviderInstanceId.make("acp-test-app-context-native-steer");
        const threadId = ThreadId.make("thread-acp-app-context-native-steer");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: {
              ...AcpProviderCapabilitiesV2,
              turns: {
                ...AcpProviderCapabilitiesV2.turns,
                supportsActiveSteering: true,
              },
            },
            steering: {
              send: (_runtime, _sessionId, text) =>
                Effect.gen(function* () {
                  steeredTexts.push(text);
                  const outcome = steerOutcomes.shift() ?? { _tag: "accept" as const };
                  if (outcome._tag === "fail") {
                    return yield* new EffectAcpErrors.AcpRequestError({
                      code: -32603,
                      errorMessage: "Steering rejected",
                      method: "_test/steer",
                    });
                  }
                  if (outcome._tag === "waitId") {
                    yield* Deferred.succeed(outcome.sent, undefined);
                    return outcome.steerId;
                  }
                  return undefined;
                }),
              injectedSteerId: (notification) => {
                if (notification.update.sessionUpdate !== "session_info_update") return undefined;
                const meta = notification.update._meta as
                  | { readonly injectedSteerId?: string }
                  | undefined;
                return meta?.injectedSteerId;
              },
            },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload, promptOptions) =>
                  Effect.gen(function* () {
                    prompts.push(
                      payload.prompt
                        .flatMap((block) => (block.type === "text" ? [block.text] : []))
                        .join("\n"),
                    );
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    const next = promptGates.shift();
                    if (next === undefined) return { stopReason: "end_turn" as const };
                    yield* Deferred.succeed(next.started, undefined);
                    return yield* Deferred.await(next.gate);
                  }),
              }),
            }),
          },
        });
        const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-app-context-native-steer",
          ),
        });
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return assert.fail("expected native session id");
        const tag = (note: string) => `<external_mcp_app_item-1>${note}</external_mcp_app_item-1>`;
        const providerTurnIdFor = (ordinal: number) =>
          idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, `${sessionId}:turn:${ordinal}`),
          });
        const steer = (ordinal: number, text: string, note: string) =>
          runtime.steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:${ordinal}`),
            providerThread,
            providerTurnId: providerTurnIdFor(ordinal),
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`native-steer-${ordinal}-${steeredTexts.length}`),
              text,
              attachments: [],
            },
            appContext: [{ key: "mcp_app_item-1", text: note }],
          });

        const turn1 = yield* queueGate();
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
            messageText: "Start native turn 1",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note A" }],
        });
        yield* Deferred.await(turn1.started);
        assert.include(prompts.at(-1) ?? "", tag("Note A"));

        // Unchanged note is omitted on native steer.
        steerOutcomes.push({ _tag: "accept" });
        yield* steer(1, "Keep working", "Note A");
        assert.equal(steeredTexts.at(-1), "Keep working");

        // Slash steer skips appContext injection.
        steerOutcomes.push({ _tag: "accept" });
        yield* steer(1, "/status", "Note B");
        assert.equal(steeredTexts.at(-1), "/status");

        // Rejected steering.send must not mark Note B delivered.
        steerOutcomes.push({ _tag: "fail" });
        const failedExit = yield* Effect.exit(steer(1, "Failed steer", "Note B"));
        assert.isTrue(Exit.isFailure(failedExit));
        assert.include(steeredTexts.at(-1) ?? "", tag("Note B"));

        // Next steer with Note B resends it and marks it delivered once accepted.
        steerOutcomes.push({ _tag: "accept" });
        yield* steer(1, "/src/other.ts too", "Note B");
        assert.include(steeredTexts.at(-1) ?? "", tag("Note B"));

        // Repeated steer with Note B omits it.
        steerOutcomes.push({ _tag: "accept" });
        yield* steer(1, "After Note B", "Note B");
        assert.equal(steeredTexts.at(-1), "After Note B");

        // Completing turn 1 must not clobber Note B with Turn 1's earlier Note A.
        yield* Deferred.succeed(turn1.gate, { stopReason: "end_turn" });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        const turn2 = yield* queueGate();
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
            messageText: "Start native turn 2",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note B" }],
        });
        yield* Deferred.await(turn2.started);
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");

        // A queued steer whose turn settles before injection must not mark Note C delivered.
        const droppedSteerSent = yield* Deferred.make<void>();
        steerOutcomes.push({
          _tag: "waitId",
          steerId: "steer-dropped-1",
          sent: droppedSteerSent,
        });
        const droppedSteerFiber = yield* Effect.forkScoped(
          Effect.exit(steer(2, "Dropped steer", "Note C")),
        );
        yield* Deferred.await(droppedSteerSent);
        yield* Deferred.succeed(turn2.gate, { stopReason: "end_turn" });
        const droppedExit = yield* Fiber.join(droppedSteerFiber);
        assert.isTrue(Exit.isFailure(droppedExit));
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        // Turn 3 must resend Note C; also verify injected steerId delivery works when notified.
        const turn3 = yield* queueGate();
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
            messageText: "Start native turn 3",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note C" }],
        });
        yield* Deferred.await(turn3.started);
        assert.include(prompts.at(-1) ?? "", tag("Note C"));

        const injectedSteerSent = yield* Deferred.make<void>();
        steerOutcomes.push({
          _tag: "waitId",
          steerId: "steer-injected-1",
          sent: injectedSteerSent,
        });
        const injectedSteerFiber = yield* Effect.forkScoped(steer(3, "Injected steer", "Note D"));
        yield* Deferred.await(injectedSteerSent);
        yield* sessionUpdateHandler!({
          sessionId,
          update: {
            sessionUpdate: "session_info_update",
            _meta: { injectedSteerId: "steer-injected-1" },
          },
        });
        yield* Fiber.join(injectedSteerFiber);
        assert.include(steeredTexts.at(-1) ?? "", tag("Note D"));
        yield* Deferred.succeed(turn3.gate, { stopReason: "end_turn" });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        // Turn 4 sees Note D already delivered.
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 4,
            messageText: "Start native turn 4",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note D" }],
        });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");
      }).pipe(Effect.provide(layerTest)),
  );
});
