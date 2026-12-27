// @effect-diagnostics nodeBuiltinImport:off -- Pure synchronous hashing keeps delivery records small without a runtime dependency.
import * as NodeCrypto from "node:crypto";
import type { OrchestrationV2ProviderThread } from "@hobotnica/contracts";
import {
  hobotnicaAcpPromptWithInstructions,
  type HobotnicaAcpInstructionState,
} from "@hobotnica/provider-core/server/orchestrationInstructions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type {
  AcpDeliveredInstructions,
  AcpOps,
  AcpSessionContext,
  ActiveAcpTurn,
} from "./acpSession.ts";

export const acpInstructionDigest = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("base64url");

// Few states exist, so each block is built and hashed once per process instead of on every send.
const instructionStateDigests = new Map<string, string>();
export const instructionStateDigest = (state: HobotnicaAcpInstructionState) => {
  const key = JSON.stringify(state);
  let digest = instructionStateDigests.get(key);
  if (digest === undefined) {
    digest = acpInstructionDigest(hobotnicaAcpPromptWithInstructions({ prompt: "", state }));
    instructionStateDigests.set(key, digest);
  }
  return digest;
};

/** A newer prompt's claim replaced this one's in the record, so a late reply changes nothing. */
export const confirmInstructions = (sent: AcpDeliveredInstructions | undefined) => {
  if (sent?.instructions !== undefined) sent.instructions.landed = true;
  if (sent?.runtimeInstructions !== undefined) sent.runtimeInstructions.landed = true;
};

/** Tracks which Hobotnica instructions a native session's history holds, across reopens. */
export function makeAcpInstructionDeliveryOps(ctx: AcpSessionContext) {
  const { driver } = ctx.adapter;
  const {
    deliveredInstructions,
    restoredInstructionSessions,
    compactionMarkers,
    runtimeRestartRequired,
    providerThreadByNativeSessionId,
    activeTurn,
  } = ctx.state;

  const restoreDeliveredInstructions = Effect.fnUntraced(function* (
    sessionId: string,
    providerThread: OrchestrationV2ProviderThread,
  ) {
    if (restoredInstructionSessions.has(sessionId)) return;
    restoredInstructionSessions.add(sessionId);
    const recorded = providerThread.nativeMetadata?.deliveredInstructions;
    if (recorded?.nativeThreadId !== sessionId) return;
    const { instructions, runtimeInstructions } = recorded;
    yield* Ref.update(deliveredInstructions, (current) =>
      new Map(current).set(sessionId, {
        ...(instructions === undefined
          ? {}
          : { instructions: { digest: instructions, landed: true } }),
        ...(runtimeInstructions === undefined
          ? {}
          : { runtimeInstructions: { digest: runtimeInstructions, landed: true } }),
      }),
    );
  });

  const withDeliveredInstructions = (
    providerThread: OrchestrationV2ProviderThread,
  ): OrchestrationV2ProviderThread => {
    const sessionId = providerThread.nativeThreadRef?.nativeId;
    if (sessionId == null) return providerThread;
    const lost =
      Ref.getUnsafe(compactionMarkers).has(sessionId) || Ref.getUnsafe(runtimeRestartRequired);
    if (!lost && !restoredInstructionSessions.has(sessionId)) return providerThread;
    const delivered = lost ? undefined : Ref.getUnsafe(deliveredInstructions).get(sessionId);
    const instructions = delivered?.instructions;
    const runtimeInstructions = delivered?.runtimeInstructions;
    const landed = instructions?.landed === true || runtimeInstructions?.landed === true;
    const { deliveredInstructions: recorded, ...nativeMetadata } =
      providerThread.nativeMetadata ?? {};
    if (!landed && recorded === undefined) return providerThread;
    return {
      ...providerThread,
      nativeMetadata: {
        ...nativeMetadata,
        ...(landed
          ? {
              deliveredInstructions: {
                nativeThreadId: sessionId,
                ...(instructions?.landed === true ? { instructions: instructions.digest } : {}),
                ...(runtimeInstructions?.landed === true
                  ? { runtimeInstructions: runtimeInstructions.digest }
                  : {}),
              },
            }
          : {}),
      },
    };
  };

  const rejectOpeningInstructions = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
    const sent = context.openingInstructions;
    if (sent === undefined) return;
    context.openingInstructions = undefined;
    const current = (yield* Ref.get(deliveredInstructions)).get(context.nativeThreadId);
    let stored = false;
    for (const block of ["instructions", "runtimeInstructions"] as const) {
      const delivery = sent[block];
      if (delivery === undefined) continue;
      stored ||= delivery.landed && current?.[block] === delivery;
      delivery.landed = false;
    }
    // The settled turn already stored the delivery. An open turn stores this when it closes.
    if (stored && context.finalized && (yield* Ref.get(activeTurn))?.finalized !== false) {
      yield* ctx.ops.publishProviderThreadState(context.nativeThreadId, null);
    }
  });

  const reportSessionCompacted = Effect.fnUntraced(function* (
    sessionId: string,
    compactionId?: string,
  ) {
    const recorded =
      (yield* Ref.get(deliveredInstructions)).has(sessionId) &&
      !(yield* Ref.get(compactionMarkers)).has(sessionId);
    yield* ctx.ops.markSessionCompacted(sessionId, compactionId);
    if (!recorded || !(yield* Ref.get(compactionMarkers)).has(sessionId)) return;
    const resumed = ctx.cell.resumedProviderThread;
    if (
      !(yield* Ref.get(providerThreadByNativeSessionId)).has(sessionId) &&
      resumed?.nativeThreadRef?.nativeId === sessionId
    ) {
      yield* ctx.ops.emitProviderEvent({
        type: "provider_thread.updated",
        driver,
        providerThread: { ...resumed, updatedAt: yield* DateTime.now },
        sessionScoped: true,
      });
      return;
    }
    const currentTurn = yield* Ref.get(activeTurn);
    yield* ctx.ops.publishProviderThreadState(
      sessionId,
      currentTurn?.finalized === false && currentTurn.nativeThreadId === sessionId
        ? currentTurn
        : null,
    );
  });

  return {
    restoreDeliveredInstructions,
    withDeliveredInstructions,
    rejectOpeningInstructions,
    reportSessionCompacted,
  } satisfies Pick<
    AcpOps,
    | "restoreDeliveredInstructions"
    | "withDeliveredInstructions"
    | "rejectOpeningInstructions"
    | "reportSessionCompacted"
  >;
}
