import {
  isDelegatedAppThread,
  type ThreadId,
  type OrchestrationV2ProviderSession,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import type { ActiveCodexTurnContext } from "./CodexAdapterV2.types.ts";
import {
  CODEX_PROMPT_SUGGESTION_PROMPT,
  decodeCodexThreadSampleResponse,
} from "./CodexAdapterV2.protocol.ts";
import { codexNativeItemRef } from "./CodexAdapterV2.items.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexSessionEvents = (ctx: CodexSessionContext) => {
  const { client, adapterOptions } = ctx.adapter;
  const { idAllocator } = adapterOptions;
  const {
    events,
    resumingThreads,
    startingMcpServers,
    appThreadByNativeThread,
    session,
    mcpStartupFailures,
  } = ctx.state;
  const { input, ops } = ctx;

  const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) =>
    Queue.offer(events, event).pipe(Effect.asVoid);

  const currentStartupPhase = () => {
    const resuming = [...resumingThreads].at(-1);
    if (resuming !== undefined) return { phase: "resume", threadId: resuming };
    for (const nativeThreadId of [...startingMcpServers.keys()].reverse()) {
      const threadId = appThreadByNativeThread.get(nativeThreadId);
      if (threadId !== undefined) return { phase: "mcp", threadId };
    }
    return undefined;
  };

  const withStartupPhase = (record: OrchestrationV2ProviderSession) =>
    ctx.cell.reportedStartupPhase === undefined
      ? record
      : {
          ...record,
          startupPhase: ctx.cell.reportedStartupPhase.phase,
          startupPhaseThreadId: ctx.cell.reportedStartupPhase.threadId,
        };

  const reportStartupPhase = Effect.fn("CodexAdapterV2.reportStartupPhase")(function* () {
    const next = currentStartupPhase();
    if (
      next?.phase === ctx.cell.reportedStartupPhase?.phase &&
      next?.threadId === ctx.cell.reportedStartupPhase?.threadId
    ) {
      return;
    }
    ctx.cell.reportedStartupPhase = next;
    yield* emitProviderEvent({
      type: "provider_session.updated",
      driver: CODEX_PROVIDER,
      providerSession: withStartupPhase({ ...session, updatedAt: yield* DateTime.now }),
    });
  });

  const reportingResume = <A, E, R>(threadId: ThreadId, resume: Effect.Effect<A, E, R>) =>
    Effect.sync(() => {
      resumingThreads.add(threadId);
    }).pipe(
      Effect.andThen(reportStartupPhase()),
      Effect.andThen(resume),
      Effect.ensuring(
        Effect.suspend(() => {
          resumingThreads.delete(threadId);
          return reportStartupPhase();
        }),
      ),
    );

  const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);

  // Best effort: older Codex lacks thread/sample, and a sample fails once the user sends again.
  // Delegated threads share this session but have no one typing, so they never sample.
  const samplePromptSuggestion = Effect.fn("CodexAdapterV2.samplePromptSuggestion")(
    function* (context: ActiveCodexTurnContext, nativeThreadId: string, nativeTurnId: string) {
      if (isDelegatedAppThread(context.input.appThread) || !(yield* promptSuggestionsEnabled)) {
        return;
      }
      const response = yield* client.raw.request("thread/sample", {
        threadId: nativeThreadId,
        expectedTurnId: nativeTurnId,
        prompt: CODEX_PROMPT_SUGGESTION_PROMPT,
        effort: "low",
      });
      const suggestion = (yield* decodeCodexThreadSampleResponse(response)).text?.trim() ?? "";
      // Delegated completion wakes arrive as user input, so samples can imitate one.
      if (suggestion.length === 0 || suggestion.startsWith("Delegated task")) return;
      yield* emitProviderEvent({
        type: "prompt_suggestion.updated",
        driver: CODEX_PROVIDER,
        threadId: context.projectionThreadId,
        runId: context.input.runId,
        text: suggestion,
      });
    },
    Effect.catchCause((cause) =>
      Effect.logDebug("orchestration-v2.codex-prompt-suggestion-failed", { cause }),
    ),
  );

  const emitMcpStartupFailures = Effect.fn("CodexAdapterV2.emitMcpStartupFailures")(function* (
    context: ActiveCodexTurnContext,
  ) {
    const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
    if (nativeThreadId == null) return;
    const failures = mcpStartupFailures.get(nativeThreadId);
    if (failures === undefined) return;
    mcpStartupFailures.delete(nativeThreadId);
    for (const [name, failure] of failures) {
      const nativeItemId = `mcp-startup-failed:${context.providerTurnId}:${name}`;
      const { ordinal, startedAt } = yield* ops.resolveItemPosition(context, nativeItemId);
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId,
          }),
          threadId: context.projectionThreadId,
          runId: context.projectionRunId,
          nodeId: context.providerNodeId,
          providerThreadId: context.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: { ...codexNativeItemRef(nativeItemId), strength: "weak" },
          parentItemId: null,
          ordinal,
          type: "system_notice",
          status: "completed",
          title: `MCP server ${name} failed to start`,
          message: failure.message,
          ...(failure.signIn ? { mcpSignIn: { server: name } } : {}),
          startedAt,
          completedAt: startedAt,
          updatedAt: startedAt,
        },
      });
    }
  });

  return {
    emitProviderEvent,
    withStartupPhase,
    reportStartupPhase,
    reportingResume,
    samplePromptSuggestion,
    emitMcpStartupFailures,
  } satisfies Pick<
    CodexOps,
    | "emitProviderEvent"
    | "withStartupPhase"
    | "reportStartupPhase"
    | "reportingResume"
    | "samplePromptSuggestion"
    | "emitMcpStartupFailures"
  >;
};
