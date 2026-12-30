import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  SourceControlProviderKind as SourceControlProviderKindSchema,
  type SourceControlProviderKind,
} from "@hobotnica/contracts";

const FALLBACK_COOLDOWN = Duration.seconds(30);
const MAX_FALLBACK_COOLDOWN = Duration.minutes(15);

export const CredentialScope = Context.Reference<string>(
  "@hobotnica/source-control-core/server/SourceControlRateLimit/CredentialScope",
  {
    defaultValue: () => "",
  },
);

/** Interactive requests may use reserved quota and bypass pauses caused by background reads. */
export const Interactive = Context.Reference<boolean>(
  "@hobotnica/source-control-core/server/SourceControlRateLimit/Interactive",
  { defaultValue: () => false },
);

interface RateLimitKey {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
}

interface RateLimitLease extends RateLimitKey {
  readonly lease: number;
}

interface RateLimitEntry {
  readonly attempt: number;
  readonly generation: number;
  readonly retryAt: number;
}

export function retryHint(retryAt: number): string {
  const time = DateTime.make(retryAt);
  return Option.isSome(time) ? `Retry at ${DateTime.formatIso(time.value)}.` : "Retry later.";
}

export class SourceControlRateLimitPausedError extends Schema.TaggedError<SourceControlRateLimitPausedError>()(
  "SourceControlRateLimitPausedError",
  {
    provider: SourceControlProviderKindSchema,
    host: Schema.String,
    retryAt: Schema.Number,
    resource: Schema.optionalKey(Schema.String),
  },
) {
  get detail(): string {
    return `${this.provider} requests to ${this.host} are paused due to a rate limit. ${retryHint(this.retryAt)}`;
  }

  override get message(): string {
    return this.detail;
  }
}

export class SourceControlRateLimit extends Context.Service<
  SourceControlRateLimit,
  {
    readonly check: (
      key: RateLimitKey,
      options?: { readonly allowPaused: boolean },
    ) => Effect.Effect<number, SourceControlRateLimitPausedError>;
    readonly recordRateLimit: (
      input: RateLimitLease & { readonly retryAt?: number | undefined },
    ) => Effect.Effect<void>;
    readonly recordSuccess: (input: RateLimitLease) => Effect.Effect<void>;
  }
>()("@hobotnica/source-control-core/server/SourceControlRateLimit") {}

function normalizedKey(key: RateLimitKey, scope: string): string {
  return `${key.provider}\0${key.host.trim().toLowerCase()}\0${scope}`;
}

function fallbackCooldownMs(attempt: number): number {
  return Math.min(
    Duration.toMillis(FALLBACK_COOLDOWN) * 2 ** Math.max(0, attempt - 1),
    Duration.toMillis(MAX_FALLBACK_COOLDOWN),
  );
}

export function retryAtFromHeader(value: string | undefined, now: number): number | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (/^\d+$/u.test(normalized)) {
    const seconds = Number(normalized);
    const retryAt = now + seconds * 1_000;
    return Number.isSafeInteger(retryAt) && retryAt > now ? retryAt : undefined;
  }
  const retryAt = Date.parse(normalized);
  return Number.isFinite(retryAt) && retryAt > now ? retryAt : undefined;
}

const MAX_RETIRED_GENERATIONS = 512;

interface RateLimitState {
  readonly entries: ReadonlyMap<string, RateLimitEntry>;
  readonly retiredGenerations: ReadonlyMap<string, number>;
}

/** @public */
export const make = Effect.gen(function* () {
  const stateRef = yield* Ref.make<RateLimitState>({
    entries: new Map(),
    retiredGenerations: new Map(),
  });

  const recordRetiredGeneration = (
    retired: Map<string, number>,
    key: string,
    generation: number,
  ): void => {
    const floor = Math.max(retired.get(key) ?? 0, generation);
    retired.delete(key);
    retired.set(key, floor);
    while (retired.size > MAX_RETIRED_GENERATIONS) {
      const oldest = retired.keys().next();
      if (oldest.done) break;
      retired.delete(oldest.value);
    }
  };

  const pruneIdleEntries = (
    entries: Map<string, RateLimitEntry>,
    retired: Map<string, number>,
    now: number,
    skipKey?: string,
  ): void => {
    for (const [existingKey, existing] of entries) {
      if (existingKey === skipKey) continue;
      if (existing.retryAt <= now && existing.attempt === 0) {
        recordRetiredGeneration(retired, existingKey, existing.generation);
        entries.delete(existingKey);
      }
    }
  };

  const check: SourceControlRateLimit["Service"]["check"] = Effect.fn(
    "SourceControlRateLimit.check",
  )(function* (input, options) {
    const now = yield* Clock.currentTimeMillis;
    const key = normalizedKey(input, yield* CredentialScope);
    const state = yield* Ref.get(stateRef);
    const entry = state.entries.get(key);
    if (entry !== undefined && entry.retryAt > now && options?.allowPaused !== true) {
      return yield* new SourceControlRateLimitPausedError({
        provider: input.provider,
        host: input.host.trim().toLowerCase(),
        retryAt: entry.retryAt,
      });
    }
    return entry?.generation ?? state.retiredGenerations.get(key) ?? 0;
  });

  const recordRateLimit: SourceControlRateLimit["Service"]["recordRateLimit"] = Effect.fn(
    "SourceControlRateLimit.recordRateLimit",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    const key = normalizedKey(input, yield* CredentialScope);
    yield* Ref.update(stateRef, (current) => {
      const previous = current.entries.get(key);
      const effectiveGeneration = previous?.generation ?? current.retiredGenerations.get(key) ?? 0;
      if (effectiveGeneration > input.lease) {
        const previousRetryAt = previous?.retryAt ?? 0;
        if (previousRetryAt <= now && (input.retryAt === undefined || input.retryAt <= now)) {
          return current;
        }
        const retryAt =
          input.retryAt !== undefined && input.retryAt > previousRetryAt
            ? input.retryAt
            : previousRetryAt;
        if (previous !== undefined && retryAt === previous.retryAt) return current;
        const nextEntries = new Map(current.entries);
        const nextRetired = new Map(current.retiredGenerations);
        pruneIdleEntries(nextEntries, nextRetired, now, key);
        nextRetired.delete(key);
        nextEntries.set(key, {
          attempt: previous?.attempt ?? 1,
          generation: effectiveGeneration,
          retryAt,
        });
        return { entries: nextEntries, retiredGenerations: nextRetired };
      }

      const attempt = (previous?.attempt ?? 0) + 1;
      const proposedRetryAt =
        input.retryAt !== undefined && input.retryAt > now
          ? input.retryAt
          : now + fallbackCooldownMs(attempt);
      const retryAt =
        previous !== undefined && previous.retryAt > now
          ? Math.max(previous.retryAt, proposedRetryAt)
          : proposedRetryAt;
      const nextEntries = new Map(current.entries);
      const nextRetired = new Map(current.retiredGenerations);
      pruneIdleEntries(nextEntries, nextRetired, now, key);
      nextRetired.delete(key);
      nextEntries.set(key, {
        attempt,
        generation: Math.max(effectiveGeneration, input.lease) + 1,
        retryAt,
      });
      return { entries: nextEntries, retiredGenerations: nextRetired };
    });
  });

  const recordSuccess: SourceControlRateLimit["Service"]["recordSuccess"] = Effect.fn(
    "SourceControlRateLimit.recordSuccess",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    const key = normalizedKey(input, yield* CredentialScope);
    yield* Ref.update(stateRef, (current) => {
      const previous = current.entries.get(key);
      if (previous === undefined || previous.generation !== input.lease || previous.retryAt > now) {
        return current;
      }
      const nextEntries = new Map(current.entries);
      const nextRetired = new Map(current.retiredGenerations);
      recordRetiredGeneration(nextRetired, key, previous.generation);
      nextEntries.delete(key);
      pruneIdleEntries(nextEntries, nextRetired, now);
      return { entries: nextEntries, retiredGenerations: nextRetired };
    });
  });

  return SourceControlRateLimit.of({ check, recordRateLimit, recordSuccess });
});

export const layer = Layer.effect(SourceControlRateLimit, make);
