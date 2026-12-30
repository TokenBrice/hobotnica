import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Catch-up from this cursor would skip events that retention pruned; resync from a snapshot. */
export class PrunedBoundaryCrossed extends Schema.TaggedError<PrunedBoundaryCrossed>()(
  "PrunedBoundaryCrossed",
  {
    afterSequence: Schema.Number,
    prunedThroughSequence: Schema.Number,
  },
) {
  override get message(): string {
    return `Events after ${this.afterSequence} were pruned through ${this.prunedThroughSequence}.`;
  }
}

/**
 * Reads one catch-up page, failing when its range may have lost events to retention. Pruning
 * publishes its boundary before it deletes, so reading the boundary after the page cannot miss a
 * deletion the page observed. Call it only for a cursor below the stream's head: a cursor at the
 * head missed nothing, even below the boundary.
 */
export const readUnprunedPage = <A, E, R, E2, R2>(input: {
  readonly afterSequence: number;
  readonly page: Effect.Effect<A, E, R>;
  readonly prunedThroughSequence: Effect.Effect<number, E2, R2>;
}): Effect.Effect<A, E | E2 | PrunedBoundaryCrossed, R | R2> =>
  Effect.tap(input.page, () =>
    Effect.flatMap(input.prunedThroughSequence, (prunedThroughSequence) =>
      input.afterSequence < prunedThroughSequence
        ? Effect.fail(
            new PrunedBoundaryCrossed({
              afterSequence: input.afterSequence,
              prunedThroughSequence,
            }),
          )
        : Effect.void,
    ),
  );
