import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@hobotnica/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import type { AcpRegistryAvailableCommands } from "./probe.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";

/** The instance's next prompt waits exactly `millis`; the deadline is absolute, so fork order cannot shift it. */
const cooldownLasts = Effect.fnUntraced(function* (instanceId: ProviderInstanceId, millis: number) {
  const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
  const wait = yield* coordinator.awaitRateLimitCooldown(instanceId).pipe(Effect.forkChild);
  if (millis > 0) {
    yield* TestClock.adjust(Duration.millis(millis - 1));
    expect(wait.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(Duration.millis(1));
  }
  yield* Fiber.join(wait);
});

describe("AcpRegistryRuntimeCoordinator", () => {
  it.effect("backs off consecutive 429s on an instance and resets after a clean prompt", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const glm = ProviderInstanceId.make("glm-a");
      yield* cooldownLasts(glm, 0);

      yield* coordinator.recordRateLimit(glm);
      yield* cooldownLasts(glm, 3_000);
      yield* coordinator.recordRateLimit(glm);
      yield* cooldownLasts(glm, 8_000);
      yield* coordinator.recordRateLimit(glm);
      yield* cooldownLasts(glm, 18_000);
      yield* coordinator.recordRateLimit(glm);
      yield* cooldownLasts(glm, 30_000);
      yield* coordinator.recordRateLimit(glm);
      yield* cooldownLasts(glm, 30_000);

      yield* coordinator.recordRateLimit(glm);
      // A prompt dispatched before that 429 cannot end the cooldown; one dispatched after can.
      const staleEpoch = (yield* coordinator.rateLimitEpoch(glm)) - 1;
      yield* coordinator.clearRateLimit(glm, staleEpoch);
      yield* cooldownLasts(glm, 30_000);
      yield* coordinator.recordRateLimit(glm);
      yield* coordinator.clearRateLimit(glm, yield* coordinator.rateLimitEpoch(glm));
      yield* cooldownLasts(glm, 0);
      yield* coordinator.recordRateLimit(glm);
      yield* cooldownLasts(glm, 3_000);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("never shortens a running cooldown and keeps instances apart", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const first = ProviderInstanceId.make("glm-a");
      const second = ProviderInstanceId.make("glm-b");
      yield* coordinator.recordRateLimit(first);
      yield* coordinator.recordRateLimit(first);
      yield* cooldownLasts(second, 0);
      yield* cooldownLasts(first, 8_000);

      yield* coordinator.recordRateLimit(second);
      yield* cooldownLasts(first, 0);
      yield* cooldownLasts(second, 3_000);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("keeps waiting when a newer 429 moves the deadline during the wait", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const glm = ProviderInstanceId.make("glm-a");
      yield* coordinator.recordRateLimit(glm);
      const wait = yield* coordinator.awaitRateLimitCooldown(glm).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* coordinator.recordRateLimit(glm, yield* coordinator.rateLimitEpoch(glm));
      yield* TestClock.adjust("2 seconds");
      expect(wait.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(Duration.millis(5_999));
      expect(wait.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(Duration.millis(1));
      yield* Fiber.join(wait);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("counts one burst of 429s from prompts dispatched together as one backoff step", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const glm = ProviderInstanceId.make("glm-a");
      const burstEpoch = yield* coordinator.rateLimitEpoch(glm);
      for (let seat = 0; seat < 4; seat += 1) {
        yield* coordinator.recordRateLimit(glm, burstEpoch);
      }
      yield* cooldownLasts(glm, 3_000);

      // A seat dispatched after that cooldown started and still hitting 429 escalates.
      const laterEpoch = yield* coordinator.rateLimitEpoch(glm);
      expect(laterEpoch).toBe(burstEpoch + 1);
      yield* coordinator.recordRateLimit(glm, laterEpoch);
      yield* cooldownLasts(glm, 8_000);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect(
    "releases waiters on one cooldown in turn and holds back the rest after a new 429",
    () =>
      Effect.gen(function* () {
        const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
        const glm = ProviderInstanceId.make("glm-a");
        yield* coordinator.recordRateLimit(glm);
        const waiters = [];
        for (let index = 0; index < 3; index += 1) {
          waiters.push(yield* coordinator.awaitRateLimitCooldown(glm).pipe(Effect.forkChild));
          // Let each waiter claim its release before the next one starts.
          yield* TestClock.adjust(Duration.zero);
        }
        const [first, second, third] = waiters;
        if (first === undefined || second === undefined || third === undefined) return;
        yield* TestClock.adjust(Duration.millis(3_000));
        yield* Fiber.join(first);
        expect(second.pollUnsafe()).toBeUndefined();

        // The first released prompt hits 429 again before the second's turn.
        yield* TestClock.adjust(Duration.millis(200));
        yield* coordinator.recordRateLimit(glm, yield* coordinator.rateLimitEpoch(glm));
        yield* TestClock.adjust(Duration.millis(300));
        expect(second.pollUnsafe()).toBeUndefined();
        expect(third.pollUnsafe()).toBeUndefined();

        // New deadline: 3.2s + 8s. The second waiter goes first again, the third 500ms later.
        yield* TestClock.adjust(Duration.millis(11_200 - 3_500));
        yield* Fiber.join(second);
        expect(third.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(Duration.millis(499));
        expect(third.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(Duration.millis(1));
        yield* Fiber.join(third);
      }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("stops waiting on a cooldown as soon as the wait is interrupted", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const glm = ProviderInstanceId.make("glm-a");
      yield* coordinator.recordRateLimit(glm);
      const wait = yield* coordinator.awaitRateLimitCooldown(glm).pipe(Effect.forkChild);
      const exit = yield* Fiber.interrupt(wait).pipe(Effect.andThen(Fiber.await(wait)));
      expect(Exit.hasInterrupts(exit)).toBe(true);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("suppresses a background probe while foreground startup is active", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const foregroundStarted = yield* Deferred.make<void>();
      const releaseForeground = yield* Deferred.make<void>();
      const foreground = yield* coordinator
        .withForegroundStartup(
          "kilo",
          Deferred.succeed(foregroundStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseForeground)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(foregroundStarted);

      const probed = yield* coordinator.runBackgroundProbe("kilo", Effect.succeed("unexpected"));
      expect(Option.isNone(probed)).toBe(true);

      yield* Deferred.succeed(releaseForeground, undefined);
      yield* Fiber.join(foreground);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("interrupts an active background probe when foreground startup begins", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const probeStarted = yield* Deferred.make<void>();
      const probeFinalized = yield* Deferred.make<void>();
      const releaseForeground = yield* Deferred.make<void>();
      const probe = yield* coordinator
        .runBackgroundProbe(
          "kilo",
          Deferred.succeed(probeStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(probeFinalized, undefined).pipe(Effect.ignore)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(probeStarted);

      const foreground = yield* coordinator
        .withForegroundStartup("kilo", Deferred.await(releaseForeground))
        .pipe(Effect.forkChild);
      expect(Option.isNone(yield* Fiber.join(probe))).toBe(true);
      yield* Deferred.await(probeFinalized);

      yield* Deferred.succeed(releaseForeground, undefined);
      yield* Fiber.join(foreground);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("serializes native session mutations across callers", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const firstEntered = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const secondEntered = yield* Deferred.make<void>();
      const first = yield* coordinator
        .withSessionMutation(
          Deferred.succeed(firstEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseFirst)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstEntered);

      const second = yield* coordinator
        .withSessionMutation(Deferred.succeed(secondEntered, undefined))
        .pipe(Effect.forkChild);
      expect(yield* Deferred.poll(secondEntered)).toEqual(Option.none());

      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(Option.isSome(yield* Deferred.poll(secondEntered))).toBe(true);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("replays and replaces late command advertisements per provider instance", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const codex = ProviderInstanceId.make("acpRegistry_codex");
      const kilo = ProviderInstanceId.make("acpRegistry_kilo");
      const firstSeen = yield* Deferred.make<void>();
      const replacementSeen = yield* Deferred.make<void>();
      const received: Array<AcpRegistryAvailableCommands> = [];

      yield* coordinator.publishAvailableCommands(codex, {
        slashCommands: [{ name: "status" }],
        skills: [{ name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true }],
      });
      const consumer = yield* coordinator
        .watchAvailableCommands(codex, (commands) =>
          Effect.gen(function* () {
            received.push(commands);
            yield* received.length === 1
              ? Deferred.succeed(firstSeen, undefined)
              : Deferred.succeed(replacementSeen, undefined);
          }),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstSeen);

      yield* coordinator.publishAvailableCommands(kilo, {
        slashCommands: [{ name: "review" }],
        skills: [],
      });
      yield* coordinator.publishAvailableCommands(codex, { slashCommands: [], skills: [] });
      yield* Deferred.await(replacementSeen);
      yield* Fiber.interrupt(consumer);

      expect(received).toEqual([
        {
          slashCommands: [{ name: "status" }],
          skills: [{ name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true }],
        },
        { slashCommands: [], skills: [] },
      ]);
      expect(yield* coordinator.getAvailableCommands(kilo)).toEqual(
        Option.some({ slashCommands: [{ name: "review" }], skills: [] }),
      );
      yield* coordinator.clearAvailableCommands(codex);
      expect(Option.isNone(yield* coordinator.getAvailableCommands(codex))).toBe(true);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("requires matching user consent before accepting URL authentication", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const instanceId = ProviderInstanceId.make("acpRegistry_antigravity");
      const action = {
        elicitationId: "login-1",
        url: "https://accounts.example.com/login",
        message: "Continue in your browser",
      };
      const actionSeen = yield* Deferred.make<void>();
      const consumer = yield* coordinator
        .watchUrlAuthAction(instanceId, (current) =>
          current === null
            ? Effect.void
            : Deferred.succeed(actionSeen, undefined).pipe(Effect.asVoid),
        )
        .pipe(Effect.forkChild);
      const request = yield* coordinator
        .requestUrlAuthentication(instanceId, action)
        .pipe(Effect.forkChild);
      yield* Deferred.await(actionSeen);

      expect(yield* coordinator.getUrlAuthAction(instanceId)).toEqual(
        Option.some({
          ...action,
          createdAt: "1970-01-01T00:00:00.000Z",
          expiresAt: "1970-01-01T00:10:00.000Z",
        }),
      );

      expect(
        yield* coordinator.acceptUrlAuthentication({ instanceId, elicitationId: "stale" }),
      ).toBe(false);
      expect(
        yield* coordinator.acceptUrlAuthentication({ instanceId, elicitationId: "login-1" }),
      ).toBe(true);
      expect(yield* Fiber.join(request)).toBe(true);
      expect(Option.isNone(yield* coordinator.getUrlAuthAction(instanceId))).toBe(true);
      yield* Fiber.interrupt(consumer);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("publishes a replacement URL action before retiring the previous request", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const instanceId = ProviderInstanceId.make("acpRegistry_replacement");
      const received: Array<string | null> = [];
      const firstSeen = yield* Deferred.make<void>();
      const replacementSeen = yield* Deferred.make<void>();
      const consumer = yield* coordinator
        .watchUrlAuthAction(instanceId, (current) =>
          Effect.sync(() => {
            received.push(current?.elicitationId ?? null);
          }).pipe(
            Effect.andThen(
              current?.elicitationId === "login-1"
                ? Deferred.succeed(firstSeen, undefined).pipe(Effect.asVoid)
                : current?.elicitationId === "login-2"
                  ? Deferred.succeed(replacementSeen, undefined).pipe(Effect.asVoid)
                  : Effect.void,
            ),
          ),
        )
        .pipe(Effect.forkChild);
      const first = yield* coordinator
        .requestUrlAuthentication(instanceId, {
          elicitationId: "login-1",
          url: "https://accounts.example.com/first",
          message: "Continue with the first login",
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstSeen);
      const replacement = yield* coordinator
        .requestUrlAuthentication(instanceId, {
          elicitationId: "login-2",
          url: "https://accounts.example.com/replacement",
          message: "Continue with the replacement login",
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(replacementSeen);

      expect(yield* Fiber.join(first)).toBe(false);
      expect(
        (yield* coordinator.getUrlAuthAction(instanceId)).pipe(Option.getOrThrow),
      ).toMatchObject({ elicitationId: "login-2" });
      expect(received.slice(0, 2)).toEqual(["login-1", "login-2"]);
      expect(
        yield* coordinator.acceptUrlAuthentication({ instanceId, elicitationId: "login-2" }),
      ).toBe(true);
      expect(yield* Fiber.join(replacement)).toBe(true);
      yield* Fiber.interrupt(consumer);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("clears a published URL action when its request is interrupted", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const instanceId = ProviderInstanceId.make("acpRegistry_interrupted");
      const actionSeen = yield* Deferred.make<void>();
      const cleared = yield* Deferred.make<void>();
      const consumer = yield* coordinator
        .watchUrlAuthAction(instanceId, (current) =>
          current === null
            ? Deferred.succeed(cleared, undefined).pipe(Effect.asVoid)
            : Deferred.succeed(actionSeen, undefined).pipe(Effect.asVoid),
        )
        .pipe(Effect.forkChild);
      const request = yield* coordinator
        .requestUrlAuthentication(instanceId, {
          elicitationId: "interrupted-login",
          url: "https://accounts.example.com/interrupted",
          message: "Continue with login",
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(actionSeen);

      yield* Fiber.interrupt(request);
      yield* Deferred.await(cleared);
      expect(Option.isNone(yield* coordinator.getUrlAuthAction(instanceId))).toBe(true);
      yield* Fiber.interrupt(consumer);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );
});
