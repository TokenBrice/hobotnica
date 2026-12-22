import { systemNoticeTurnItem } from "@hobotnica/provider-core/server/itemEnvelope";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ClaudeSessionContext } from "./ClaudeAdapterV2.session.ts";
import { claudeItemPlacement } from "./ClaudeAdapterV2.turn.ts";
import type { ActiveClaudeTurnContext } from "./ClaudeAdapterV2.types.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";

/** Shows a notice under the turn's root node. `message` defaults to the title. */
export const emitClaudeNotice = Effect.fnUntraced(function* (
  ctx: ClaudeSessionContext,
  context: ActiveClaudeTurnContext,
  notice: {
    readonly nativeItemId: string;
    readonly strength?: "strong" | "weak";
    readonly title: string;
    readonly message?: string;
    readonly at: DateTime.Utc;
  },
) {
  const { nativeItemId, title, at } = notice;
  yield* ctx.ops.emitProviderEvent({
    type: "turn_item.updated",
    driver: CLAUDE_PROVIDER,
    turnItem: systemNoticeTurnItem(ctx.adapter.idAllocator.derive, {
      driver: CLAUDE_PROVIDER,
      placement: claudeItemPlacement(context),
      nodeId: context.input.rootNodeId,
      nativeItemId,
      strength: notice.strength ?? "weak",
      ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
      title,
      message: notice.message ?? title,
      at,
    }),
  });
});
