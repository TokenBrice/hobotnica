import {
  isRuntimeModeAbove,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";

export interface DispatchModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface DispatchModeRefusal extends DispatchModes {
  readonly threadId: ThreadId;
  readonly mode: "runtime" | "interaction";
}

/** Recheck target modes under the command lock; the user can raise them after preflight. */
export interface DispatchModeLimitValue extends DispatchModes {
  readonly refused?: Ref.Ref<DispatchModeRefusal | undefined>;
}

export const DispatchModeLimit = Context.Reference<DispatchModeLimitValue | undefined>(
  "t3/orchestration-v2/DispatchModeLimit",
  { defaultValue: () => undefined },
);

// Older capped attempts can lack recorded modes. They can only continue under the lowest authority.
export const unrecordedContinuationModes = {
  runtimeMode: "approval-required",
  interactionMode: "plan",
} as const satisfies DispatchModes;

const interactionModeRank: Record<ProviderInteractionMode, number> = { plan: 0, default: 1 };

export const exceededDispatchModeLimit = (
  limit: DispatchModes,
  modes: DispatchModes,
): "runtime" | "interaction" | undefined =>
  isRuntimeModeAbove(modes.runtimeMode, limit.runtimeMode)
    ? "runtime"
    : interactionModeRank[modes.interactionMode] > interactionModeRank[limit.interactionMode]
      ? "interaction"
      : undefined;

export const checkDelegatedStopModes = Effect.fn("checkDelegatedStopModes")(function* <
  E,
  CheckError,
>(
  roots: ReadonlyArray<ThreadId>,
  getThread: (
    id: ThreadId,
  ) => Effect.Effect<(DispatchModes & { readonly deletedAt: unknown }) | null, E>,
  listChildren: (id: ThreadId) => Effect.Effect<ReadonlyArray<ThreadId>, E>,
  check: (id: ThreadId, modes: DispatchModes) => Effect.Effect<void, CheckError>,
) {
  const pending = [...roots];
  const seen = new Set<ThreadId>();
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const thread = yield* getThread(id);
    if (thread !== null && thread.deletedAt === null) yield* check(id, thread);
    pending.push(...(yield* listChildren(id)));
  }
});
