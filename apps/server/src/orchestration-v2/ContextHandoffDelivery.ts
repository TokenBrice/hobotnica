import type {
  OrchestrationV2ContextHandoff,
  OrchestrationV2ProviderThread,
} from "@hobotnica/contracts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { ContextHandoffBudgetError } from "@hobotnica/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { truncateUtf8Head } from "./storageCaps.ts";
import {
  budgetAfterHistory,
  historyCost,
  historyFits,
  type HandoffBudget,
  renderHistory,
  selectHistory,
} from "@hobotnica/provider-core/server/handoffBudget";

// A first word with a second slash is a path, not a command.
const SLASH_COMMAND = /^\s*\/[^\s/]+(?:\s|$)/u;

/** Providers only run a native command that opens the prompt, so its turn defers inline context to the next one. */
export const isSlashCommandMessage = (message: {
  readonly role: string;
  readonly text: string;
}): boolean => message.role === "user" && SLASH_COMMAND.test(message.text);

/** The provider prompt for a turn that carries inline context ahead of the user's text. */
export const withInlineContext = (context: string, userText: string): string =>
  context === "" ? userText : `${context}\n\nUser message:\n${userText}`;

function excerptInlineContext(context: string, budget: HandoffBudget): string {
  if (historyFits([], context, budget)) return context;
  let low = 0;
  let high = Math.min(budget.tokens, budget.bytes);
  let excerpt = "";
  while (low <= high) {
    const limit = Math.floor((low + high) / 2);
    const candidate = truncateUtf8Head(context, limit, "…");
    if (historyFits([], candidate, budget)) {
      excerpt = candidate;
      low = limit + 1;
    } else {
      high = limit - 1;
    }
  }
  return excerpt;
}

/** Persist around injection; ambiguous delivery requires a fresh native thread. Call unsent if refused before prompt consumption. */
export const deliverContextHandoffs = Effect.fn("orchestrationV2.deliverContextHandoffs")(
  function* <InjectError = never, PersistError = never, BudgetError = never>(input: {
    readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly budget: HandoffBudget | Effect.Effect<HandoffBudget, BudgetError>;
    readonly deferInline?: boolean;
    readonly inlineContext?: string;
    readonly alreadyDeliveredItemIds: ReadonlySet<string>;
    readonly inject?: (
      history: ProviderAdapter.ProviderAdapterV2HistoricalContext,
    ) => Effect.Effect<boolean, InjectError>;
    readonly persist: (handoff: OrchestrationV2ContextHandoff) => Effect.Effect<void, PersistError>;
  }) {
    const nativeThreadId = input.providerThread.nativeThreadRef?.nativeId ?? undefined;
    const pending = input.handoffs.filter(
      (handoff) =>
        nativeThreadId === undefined ||
        handoff.delivery?.nativeThreadId !== nativeThreadId ||
        handoff.delivery.status === "pending",
    );
    const inlineContext = input.deferInline ? "" : (input.inlineContext ?? "");
    const empty = {
      context: "",
      inlineContext: "",
      delivered: Effect.void,
      unsent: Effect.void,
      inlineHandoffs: [],
    };
    if (
      (pending.length === 0 && inlineContext === "") ||
      (input.deferInline && input.inject === undefined)
    )
      return empty;
    const budget = Effect.isEffect(input.budget) ? yield* input.budget : input.budget;
    if (pending.length === 0)
      return { ...empty, inlineContext: excerptInlineContext(inlineContext, budget) };
    let coverage = pending
      .map(
        (handoff) =>
          `Context handoff (${handoff.strategy === "fork_delta_summary" ? "merge_back / fork_delta_summary" : handoff.strategy}):\n${
            handoff.history?.coverage ??
            `From thread ${handoff.threadId}, runs ${handoff.coveredRunOrdinals.from}-${handoff.coveredRunOrdinals.to}. Recover history with hobotnica_thread_read, view=activity, afterPosition=-1; paginate with afterPosition=nextPosition, and use itemId/textOffset for long items.`
          }`,
      )
      .join("\n");
    if (historyCost([], coverage) > Math.min(4_000, budget.bytes / 2, budget.tokens / 2)) {
      const strategies = Array.from(new Set(pending.map((handoff) => handoff.strategy)));
      coverage = `Context handoff (${strategies.join(", ")}). ${pending.length} handoff records; detailed coverage references omitted. Recover an omitted item only when the request needs it, with hobotnica_thread_read({threadId:"${input.providerThread.appThreadId ?? pending[0]!.threadId}",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Follow fork/handoff source references in activity. Items included below need no read.`;
    }
    const seen = new Set(input.alreadyDeliveredItemIds);
    const messages = pending
      .flatMap((handoff) => handoff.history?.messages ?? [])
      .filter((message) => {
        if (seen.has(message.itemId)) return false;
        seen.add(message.itemId);
        return true;
      });
    const oldContext = pending
      .filter((handoff) => handoff.history === undefined)
      .map((handoff) => handoff.summaryText)
      .join("\n\n");
    const fullCoverage =
      oldContext &&
      historyFits([], `${coverage}\n${oldContext}`, {
        tokens: budget.tokens - 512,
        bytes: budget.bytes - 512,
      })
        ? `${coverage}\n${oldContext}`
        : coverage;
    const selected = selectHistory({
      messages,
      coverage: fullCoverage,
      omittedItems: pending.reduce((sum, handoff) => sum + (handoff.history?.omittedItems ?? 0), 0),
      omittedItemIds: pending.flatMap((handoff) => handoff.history?.omittedItemIds ?? []),
      budget,
    });
    if (!historyFits(selected.messages, selected.context, budget)) {
      if (input.deferInline) return empty;
      return yield* new ContextHandoffBudgetError();
    }
    const remaining = budgetAfterHistory(selected.messages, selected.context, budget);
    const excerpt = inlineContext === "" ? "" : excerptInlineContext(inlineContext, remaining);
    const omittedItemIds = new Set(selected.omittedItemIds);
    const persist = (status: "pending" | "injected" | "inline") =>
      Effect.forEach(
        pending,
        (handoff) =>
          input.persist({
            ...handoff,
            ...(nativeThreadId === undefined
              ? {}
              : {
                  delivery: {
                    nativeThreadId,
                    status,
                    omittedItemIds: [
                      ...(handoff.history?.omittedItemIds ?? []),
                      ...(handoff.history?.messages ?? [])
                        .filter((message) => omittedItemIds.has(message.itemId))
                        .map((message) => message.itemId),
                    ],
                    itemIds: selected.messages
                      .filter((message) =>
                        handoff.history?.messages.some(
                          (candidate) => candidate.itemId === message.itemId,
                        ),
                      )
                      .map((message) => message.itemId),
                  },
                }),
          }),
        { discard: true },
      );
    if (input.inject !== undefined && nativeThreadId !== undefined) {
      if (
        pending.some(
          (handoff) =>
            handoff.delivery?.nativeThreadId === nativeThreadId &&
            handoff.delivery.status === "pending",
        )
      ) {
        return yield* new ContextHandoffDeliveryUncertainError();
      }
      yield* persist("pending");
      const injected = yield* input.inject({
        messages: selected.messages,
        context: selected.context,
      });
      if (injected) {
        yield* persist("injected");
        return { ...empty, inlineContext: excerpt };
      }
    } else {
      yield* persist("pending");
    }
    if (input.deferInline) {
      // Compaction cannot carry inline transcripts; retain for the next turn if native injection is unsupported.
      yield* Effect.forEach(pending, input.persist, { discard: true });
      return empty;
    }
    return {
      context: renderHistory(selected.messages, selected.context),
      inlineContext: excerpt,
      delivered: persist("inline"),
      unsent: Effect.forEach(pending, input.persist, { discard: true }),
      inlineHandoffs: pending,
    };
  },
);

export class ContextHandoffDeliveryUncertainError extends Schema.TaggedError<ContextHandoffDeliveryUncertainError>()(
  "ContextHandoffDeliveryUncertainError",
  {},
) {
  override get message() {
    return "Historical context delivery is uncertain; replace the native thread before retrying.";
  }
}
