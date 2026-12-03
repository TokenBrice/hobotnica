import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

/** Runtime requests (approvals, user input) an adapter is waiting on, keyed by request id. */
export interface PendingRuntimeRequests<A> {
  readonly register: (requestId: string, pending: A) => Effect.Effect<void>;
  /** With `pending`, removes the entry only while it is still that request, not a replacement. */
  readonly unregister: (requestId: string, pending?: A) => Effect.Effect<void>;
  readonly get: (requestId: string) => Effect.Effect<A | undefined>;
  readonly values: Effect.Effect<ReadonlyArray<A>>;
  readonly size: Effect.Effect<number>;
  /** Removes and returns every pending request, for settling them all at once. */
  readonly takeAll: Effect.Effect<ReadonlyArray<A>>;
}

export const makePendingRuntimeRequests = <A>(): Effect.Effect<PendingRuntimeRequests<A>> =>
  Ref.make(new Map<string, A>()).pipe(
    Effect.map((ref) => ({
      register: (requestId, pending) =>
        Ref.update(ref, (current) => new Map(current).set(requestId, pending)),
      unregister: (requestId, pending) =>
        Ref.update(ref, (current) => {
          if (!current.has(requestId)) return current;
          if (pending !== undefined && current.get(requestId) !== pending) return current;
          const updated = new Map(current);
          updated.delete(requestId);
          return updated;
        }),
      get: (requestId) => Ref.get(ref).pipe(Effect.map((current) => current.get(requestId))),
      values: Ref.get(ref).pipe(Effect.map((current) => [...current.values()])),
      size: Ref.get(ref).pipe(Effect.map((current) => current.size)),
      takeAll: Ref.modify(ref, (current) => [[...current.values()], new Map<string, A>()]),
    })),
  );
