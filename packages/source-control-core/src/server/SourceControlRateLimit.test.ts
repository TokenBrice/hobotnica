import { SourceControlProviderKind } from "@hobotnica/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as SourceControlRateLimit from "./SourceControlRateLimit.ts";

const github = { provider: SourceControlProviderKind.make("github"), host: "github.com" };

it.effect("isolates cooldowns for verified credentials on the same host", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    yield* limits
      .recordRateLimit({ ...github, lease: 0 })
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "first"));
    yield* limits
      .check(github)
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "second"));
    const error = yield* limits
      .check(github)
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "first"), Effect.flip);
    assert.strictEqual(error._tag, "SourceControlRateLimitPausedError");
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it("parses Retry-After seconds and HTTP dates", () => {
  assert.equal(SourceControlRateLimit.retryAtFromHeader("120", 1_000), 121_000);
  assert.equal(
    SourceControlRateLimit.retryAtFromHeader("Thu, 01 Jan 1970 00:02:01 GMT", 1_000),
    121_000,
  );
  assert.isUndefined(SourceControlRateLimit.retryAtFromHeader("0", 1_000));
  assert.isUndefined(SourceControlRateLimit.retryAtFromHeader("later", 1_000));
});

it.effect("lets an interactive request through without clearing an active pause", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000);
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const lease = yield* limits.check(github);
    yield* limits.recordRateLimit({ ...github, lease, retryAt: 121_000 });

    const interactiveLease = yield* limits.check(github, { allowPaused: true });
    yield* limits.recordSuccess({ ...github, lease: interactiveLease });

    assert.equal(interactiveLease, 1);
    const paused = yield* Effect.flip(limits.check(github));
    assert.equal(paused.retryAt, 121_000);
    assert.equal(
      paused.detail,
      "github requests to github.com are paused due to a rate limit. Retry at 1970-01-01T00:02:01.000Z.",
    );

    yield* limits.recordRateLimit({ ...github, lease: interactiveLease, retryAt: 61_000 });
    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 121_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("keeps providers and hosts isolated", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const lease = yield* limits.check(github);
    yield* limits.recordRateLimit({ ...github, lease });

    assert.equal(
      yield* limits.check({
        provider: SourceControlProviderKind.make("gitlab"),
        host: "github.com",
      }),
      0,
    );
    assert.equal(
      yield* limits.check({
        provider: SourceControlProviderKind.make("github"),
        host: "github.example.com",
      }),
      0,
    );
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("does not let an older success clear a concurrent pause", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const firstLease = yield* limits.check(github);
    const concurrentLease = yield* limits.check(github);

    yield* limits.recordRateLimit({ ...github, lease: firstLease });
    yield* limits.recordSuccess({ ...github, lease: concurrentLease });

    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 30_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("keeps a fresh provider reset from an older request", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const staleLease = yield* limits.check(github);
    yield* limits.recordRateLimit({ ...github, lease: staleLease });

    yield* TestClock.adjust("31 seconds");
    yield* limits.recordRateLimit({ ...github, lease: staleLease, retryAt: 61_000 });

    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 61_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect(
  "reclaims idle rate-limit entries after success while protecting against stale leases and active pauses",
  () =>
    Effect.gen(function* () {
      const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
      const activeScope = { provider: github.provider, host: "active.example.com" };
      const activeLease = yield* limits.check(activeScope);
      yield* limits.recordRateLimit({ ...activeScope, lease: activeLease, retryAt: 600_000 });

      let staleLease = 0;
      for (let i = 0; i < 40; i++) {
        const key = { provider: github.provider, host: `scope-${i}.example.com` };
        const before = yield* limits.check(key);
        if (i === 0) staleLease = before;
        yield* limits.recordRateLimit({ ...key, lease: before, retryAt: 5_000 });
      }

      yield* TestClock.adjust("10 seconds");
      for (let i = 0; i < 40; i++) {
        const key = { provider: github.provider, host: `scope-${i}.example.com` };
        const after = yield* limits.check(key);
        yield* limits.recordSuccess({ ...key, lease: after });
      }

      // Stale lease without a future retryAt must not install a fallback cooldown after reclamation.
      yield* limits.recordRateLimit({
        provider: github.provider,
        host: "scope-0.example.com",
        lease: staleLease,
      });
      yield* limits.check({ provider: github.provider, host: "scope-0.example.com" });

      // Live pause on an active host must never be evicted by cleanup.
      const stillPaused = yield* Effect.flip(limits.check(activeScope));
      assert.equal(stillPaused.retryAt, 600_000);
    }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("does not let recovery on another credential invalidate an in-flight lease", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;

    // Key A takes an in-flight lease before key B hits a rate limit and recovers.
    const leaseA = yield* limits
      .check(github)
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "cred-a"));

    const leaseB = yield* limits
      .check(github)
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "cred-b"));
    yield* limits
      .recordRateLimit({ ...github, lease: leaseB, retryAt: 5_000 })
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "cred-b"));

    yield* TestClock.adjust("10 seconds");
    const recoveredLeaseB = yield* limits
      .check(github)
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "cred-b"));
    yield* limits
      .recordSuccess({ ...github, lease: recoveredLeaseB })
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "cred-b"));

    // Key A receives a 429 without Retry-After; it must be paused despite key B recovering.
    yield* limits
      .recordRateLimit({ ...github, lease: leaseA })
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "cred-a"));

    const pausedA = yield* limits
      .check(github)
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "cred-a"), Effect.flip);
    assert.strictEqual(pausedA._tag, "SourceControlRateLimitPausedError");
    assert.equal(pausedA.retryAt, 40_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);
