import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

/** Waits after consecutive transient 429s on one key, the last one repeating. */
export const RATE_LIMIT_COOLDOWN_MILLIS = [3_000, 8_000, 18_000, 30_000] as const;
/** Spacing between waiters released from one cooldown, so they do not all retry at once. */
export const RATE_LIMIT_RELEASE_STAGGER_MILLIS = 500;

const rateLimitDelay = (consecutive: number) =>
  RATE_LIMIT_COOLDOWN_MILLIS[
    Math.min(Math.max(consecutive, 1), RATE_LIMIT_COOLDOWN_MILLIS.length) - 1
  ] ?? RATE_LIMIT_COOLDOWN_MILLIS[0];

interface ReleaseSlot {
  readonly until: number;
  readonly at: number;
}

interface Cooldown {
  readonly consecutive: number;
  /** Rises with each escalating 429; kept when the cooldown clears, so it never repeats. */
  readonly epoch: number;
  readonly cooldownUntilMs: number;
  /** The release time the next waiter on this deadline claims. */
  readonly nextReleaseAtMs: number;
}

/**
 * An opt-in, in-memory admission gate shared by every prompt to one key (a provider instance).
 * Drivers decide which failures count as a transient 429 and whether to retry; this only spaces
 * the next prompts out.
 */
export interface RateLimitCooldowns<K> {
  /**
   * Records a transient 429 and extends the key's cooldown. A 429 from a prompt dispatched
   * before the running cooldown's epoch belongs to the burst that started it and does not
   * raise the backoff.
   */
  readonly record: (key: K, admittedEpoch?: number) => Effect.Effect<void>;
  /** Ends the cooldown after a clean prompt, unless a 429 newer than its dispatch started it. */
  readonly clear: (key: K, admittedEpoch: number) => Effect.Effect<void>;
  /** The key's current cooldown epoch, read as a prompt is dispatched. */
  readonly epoch: (key: K) => Effect.Effect<number>;
  /**
   * Sleeps out the key's cooldown, rechecking a deadline that moved while it slept. Waiters on
   * one deadline are released in turn, `RATE_LIMIT_RELEASE_STAGGER_MILLIS` apart. Interruptible.
   */
  readonly await: (key: K) => Effect.Effect<void>;
}

export const makeRateLimitCooldowns = <K>(): Effect.Effect<RateLimitCooldowns<K>> =>
  Effect.map(Ref.make(new Map<K, Cooldown>()), (cooldowns) => ({
    record: Effect.fn("RateLimitCooldowns.record")(function* (key: K, admittedEpoch?: number) {
      const now = yield* Clock.currentTimeMillis;
      yield* Ref.update(cooldowns, (all) => {
        const current = all.get(key);
        const sameBurst =
          current !== undefined &&
          now < current.cooldownUntilMs &&
          admittedEpoch !== undefined &&
          admittedEpoch < current.epoch;
        const consecutive = sameBurst ? current.consecutive : (current?.consecutive ?? 0) + 1;
        const previousUntil = current?.cooldownUntilMs ?? 0;
        const cooldownUntilMs = Math.max(previousUntil, now + rateLimitDelay(consecutive));
        return new Map(all).set(key, {
          consecutive,
          epoch: sameBurst ? current.epoch : (current?.epoch ?? 0) + 1,
          cooldownUntilMs,
          nextReleaseAtMs:
            current !== undefined && cooldownUntilMs === previousUntil
              ? current.nextReleaseAtMs
              : cooldownUntilMs,
        });
      });
    }),
    clear: (key, admittedEpoch) =>
      Ref.update(cooldowns, (all) => {
        const current = all.get(key);
        if (current === undefined || admittedEpoch < current.epoch || current.consecutive === 0) {
          return all;
        }
        return new Map(all).set(key, {
          consecutive: 0,
          epoch: current.epoch,
          cooldownUntilMs: 0,
          nextReleaseAtMs: 0,
        });
      }),
    epoch: (key) => Effect.map(Ref.get(cooldowns), (all) => all.get(key)?.epoch ?? 0),
    await: Effect.fn("RateLimitCooldowns.await")(function* (key: K) {
      // The release this waiter claimed, and the deadline it was claimed for.
      let slot: ReleaseSlot | undefined;
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        const claimed = slot;
        slot = yield* Ref.modify(
          cooldowns,
          (all): readonly [ReleaseSlot | undefined, Map<K, Cooldown>] => {
            const current = all.get(key);
            if (current === undefined) return [undefined, all];
            if (claimed !== undefined && claimed.until === current.cooldownUntilMs) {
              return [claimed, all];
            }
            if (now >= current.cooldownUntilMs) return [undefined, all];
            const at = Math.max(current.cooldownUntilMs, current.nextReleaseAtMs);
            return [
              { until: current.cooldownUntilMs, at },
              new Map(all).set(key, {
                ...current,
                nextReleaseAtMs: at + RATE_LIMIT_RELEASE_STAGGER_MILLIS,
              }),
            ];
          },
        );
        if (slot === undefined || now >= slot.at) return;
        yield* Effect.sleep(Duration.millis(slot.at - now));
      }
    }),
  }));
