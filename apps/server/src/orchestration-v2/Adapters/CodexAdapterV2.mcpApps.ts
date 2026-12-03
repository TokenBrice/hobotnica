import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import { MCP_APP_OUTPUT_KEY } from "@hobotnica/shared/mcpApp";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import type { CodexDynamicToolItem } from "./codexItemProjection.ts";
import type { ActiveCodexTurnContext } from "./CodexAdapterV2.types.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexMcpApps = (ctx: CodexSessionContext) => {
  const { scope } = ctx.adapter;
  const { pendingMcpAppCaptures, settledTurns } = ctx.state;
  const { ops } = ctx;

  const takePendingMcpAppCapture = (nativeTurnId: string, nativeItemId: string) =>
    Ref.modify(pendingMcpAppCaptures, (current) => {
      const captures = current.get(nativeTurnId);
      if (captures === undefined || !captures.has(nativeItemId)) {
        return [false, current] as const;
      }
      const remaining = new Map(captures);
      remaining.delete(nativeItemId);
      const updated = new Map(current);
      if (remaining.size === 0) updated.delete(nativeTurnId);
      else updated.set(nativeTurnId, remaining);
      return [true, updated] as const;
    });

  /**
   * The item stays running until then, which keeps the run's event
   * ingestion open past turn/completed; it runs off the notification
   * reader so a slow server cannot stall other events.
   */
  const captureMcpApp = Effect.fn("CodexAdapterV2.captureMcpApp")(function* (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
    item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
    resourceUri: string,
  ) {
    // Registered before it can run, so a turn ending right away sees it.
    const started = yield* Deferred.make<void>();
    const fiber = yield* Deferred.await(started).pipe(
      Effect.andThen(captureMcpAppItem(context, nativeTurnId, item, resourceUri)),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    yield* Ref.update(pendingMcpAppCaptures, (current) => {
      const updated = new Map(current);
      updated.set(
        nativeTurnId,
        new Map(current.get(nativeTurnId) ?? []).set(item.id, { item, fiber }),
      );
      return updated;
    });
    yield* Deferred.succeed(started, undefined);
  });

  const captureMcpAppItem = (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
    item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
    _resourceUri: string,
  ) =>
    Effect.uninterruptibleMask(() =>
      Effect.gen(function* () {
        const reference = undefined;
        const artifacts = yield* ops.buildDynamicToolArtifacts(context, item);
        // Clear before emitting; ingestion rechecks pending work after each event.
        if (!(yield* takePendingMcpAppCapture(nativeTurnId, item.id))) {
          return;
        }
        const turnItem =
          reference === undefined || artifacts.turnItem.type !== "dynamic_tool"
            ? artifacts.turnItem
            : {
                ...artifacts.turnItem,
                output: {
                  [MCP_APP_OUTPUT_KEY]: reference,
                  result:
                    item.status === "failed" ? { ...item.result, isError: true } : item.result,
                },
              };
        yield* ops.emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: artifacts.node,
        });
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem,
        });
        if ((yield* Ref.get(settledTurns)).has(nativeTurnId)) {
          yield* ops.releaseSettledTurnIfIdle(nativeTurnId);
        }
      }),
    );

  const terminalizeMcpAppCaptures = Effect.fn("CodexAdapterV2.terminalizeMcpAppCaptures")(
    function* (context: ActiveCodexTurnContext, nativeTurnId: string) {
      const captures = (yield* Ref.get(pendingMcpAppCaptures)).get(nativeTurnId);
      if (captures === undefined) return;
      for (const { item, fiber } of captures.values()) {
        if (!(yield* takePendingMcpAppCapture(nativeTurnId, item.id))) continue;
        yield* Fiber.interrupt(fiber);
        const artifacts = yield* ops.buildDynamicToolArtifacts(context, item);
        yield* ops.emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: artifacts.node,
        });
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: artifacts.turnItem,
        });
      }
    },
  );

  return { captureMcpApp, terminalizeMcpAppCaptures } satisfies Pick<
    CodexOps,
    "captureMcpApp" | "terminalizeMcpAppCaptures"
  >;
};
