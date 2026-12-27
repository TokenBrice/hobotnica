import type { OrchestrationV2ProviderThread, ThreadTokenUsageSnapshot } from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { acpProviderItemNativeId } from "./acpAdapterHelpers.ts";
import type { AcpOps, AcpSessionContext, ActiveAcpTurn } from "./acpSession.ts";

export function makeAcpIdentityOps(ctx: AcpSessionContext) {
  const { options, idAllocator, driver } = ctx.adapter;

  const providerNativeId = (nativeId: string) =>
    acpProviderItemNativeId({
      instanceId: options.instanceId,
      itemIdentityVersion: ctx.cell.itemIdentityVersion,
      nativeId,
    });
  const providerNodeId = (nativeItemId: string) =>
    idAllocator.derive.nodeFromProviderItem({
      driver,
      nativeItemId: providerNativeId(nativeItemId),
    });
  const providerMessageId = (nativeItemId: string) =>
    idAllocator.derive.messageFromProviderItem({
      driver,
      nativeItemId: providerNativeId(nativeItemId),
    });
  const providerTurnItemId = (nativeItemId: string) =>
    idAllocator.derive.turnItemFromProviderItem({
      driver,
      nativeItemId: providerNativeId(nativeItemId),
    });
  const deriveProviderTurnId = (nativeTurnId: string) =>
    idAllocator.derive.providerTurn({
      driver,
      nativeTurnId: providerNativeId(nativeTurnId),
    });
  const useProviderThreadIdentity = (thread: OrchestrationV2ProviderThread): void => {
    ctx.cell.itemIdentityVersion = thread.nativeMetadata?.itemIdentityVersion;
  };
  return {
    providerNodeId,
    providerMessageId,
    providerTurnItemId,
    deriveProviderTurnId,
    useProviderThreadIdentity,
  } satisfies Pick<
    AcpOps,
    | "providerNodeId"
    | "providerMessageId"
    | "providerTurnItemId"
    | "deriveProviderTurnId"
    | "useProviderThreadIdentity"
  >;
}

export function makeAcpSessionProjectionOps(ctx: AcpSessionContext) {
  const { flavor, driver } = ctx.adapter;
  const {
    events,
    activeSessionId,
    activeSelection,
    activeSessionSetup,
    providerThreadByNativeSessionId,
    contextUsageBySessionId,
    nativeMetadataBySessionId,
    activeTurn,
  } = ctx.state;

  const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) =>
    Effect.suspend(() =>
      events.offer(
        event.type === "provider_thread.updated"
          ? { ...event, providerThread: ctx.ops.withDeliveredInstructions(event.providerThread) }
          : event,
      ),
    );
  const withModelContextWindow = Effect.fnUntraced(function* (
    sessionId: string,
    usage: ThreadTokenUsageSnapshot,
  ) {
    if (sessionId !== (yield* Ref.get(activeSessionId))) return usage;
    const selection = yield* Ref.get(activeSelection);
    const setup = yield* Ref.get(activeSessionSetup);
    if (selection === null || setup === null) return usage;
    const maxTokens = flavor.getModelContextWindow?.(selection, setup, usage.maxTokens);
    return maxTokens === undefined ? usage : { ...usage, maxTokens };
  });
  const publishProviderThreadState = Effect.fnUntraced(function* (
    sessionId: string,
    context: ActiveAcpTurn | null,
  ) {
    const knownProviderThread = (yield* Ref.get(providerThreadByNativeSessionId)).get(sessionId);
    if (knownProviderThread === undefined) return;
    const now = yield* DateTime.now;
    const providerThread: OrchestrationV2ProviderThread = {
      ...knownProviderThread,
      // The settled turn's snapshot is still cached as active; no turn runs now.
      ...(context === null && knownProviderThread.status === "active"
        ? { status: "idle" as const }
        : {}),
      contextUsage:
        (yield* Ref.get(contextUsageBySessionId)).get(sessionId) ??
        knownProviderThread.contextUsage ??
        null,
      nativeMetadata:
        (yield* Ref.get(nativeMetadataBySessionId)).get(sessionId) ??
        knownProviderThread.nativeMetadata ??
        null,
      updatedAt: now,
    };
    yield* Ref.update(providerThreadByNativeSessionId, (current) =>
      new Map(current).set(sessionId, providerThread),
    );
    yield* emitProviderEvent({
      type: "provider_thread.updated",
      driver,
      providerThread,
      // Agents like Kimi report usage after the prompt settles, when no run receives it.
      ...(context === null ? { sessionScoped: true } : {}),
    });
  });
  // Replayed history only records the snapshot; `ensureThread` publishes it.
  const projectExtractedContextUsage = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    live: boolean,
  ) {
    if (notification.update.sessionUpdate === "usage_update") return;
    const reportedUsage = flavor.extractContextUsage?.(notification);
    if (reportedUsage === undefined) return;
    const previous = (yield* Ref.get(contextUsageBySessionId)).get(notification.sessionId);
    const usage = yield* withModelContextWindow(notification.sessionId, {
      ...previous,
      ...reportedUsage,
    });
    if (previous !== undefined && Equal.equals(previous, usage)) return;
    yield* Ref.update(contextUsageBySessionId, (current) =>
      new Map(current).set(notification.sessionId, usage),
    );
    const context = yield* Ref.get(activeTurn);
    if (context?.nativeThreadId === notification.sessionId) context.contextUsage = usage;
    if (live) yield* publishProviderThreadState(notification.sessionId, context);
  });

  const resolveItemOrdinal = (context: ActiveAcpTurn, nativeItemId: string) =>
    Effect.sync(() => {
      const existing = context.itemOrdinals.get(nativeItemId);
      if (existing !== undefined) return existing;
      const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
      context.itemOrdinals.set(nativeItemId, ordinal);
      return ordinal;
    });
  return {
    emitProviderEvent,
    withModelContextWindow,
    publishProviderThreadState,
    projectExtractedContextUsage,
    resolveItemOrdinal,
  } satisfies Pick<
    AcpOps,
    | "emitProviderEvent"
    | "withModelContextWindow"
    | "publishProviderThreadState"
    | "projectExtractedContextUsage"
    | "resolveItemOrdinal"
  >;
}
