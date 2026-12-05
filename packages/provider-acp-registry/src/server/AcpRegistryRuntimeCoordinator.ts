import {
  type AcpRegistryAcceptUrlAuthInput,
  type AcpRegistryUrlAuthAction,
  type ProviderInstanceId,
} from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { AcpRegistryAvailableCommands, AcpRegistryLiveConfiguration } from "./probe.ts";

interface AvailableCommandsUpdate {
  readonly instanceId: ProviderInstanceId;
  readonly commands: AcpRegistryAvailableCommands;
}

interface LiveConfigurationUpdate {
  readonly instanceId: ProviderInstanceId;
  readonly configuration: AcpRegistryLiveConfiguration;
  readonly revision: number;
}

interface LiveConfigurationEntry {
  readonly configuration: AcpRegistryLiveConfiguration;
  readonly revision: number;
}

interface LiveConfigurationState {
  readonly nextRevision: number;
  readonly entries: ReadonlyMap<ProviderInstanceId, LiveConfigurationEntry>;
}

export interface AcpRegistryLiveConfigurationSnapshot {
  readonly configuration: Option.Option<AcpRegistryLiveConfiguration>;
  readonly revision: number;
}

interface UrlAuthActionUpdate {
  readonly instanceId: ProviderInstanceId;
  readonly action: AcpRegistryUrlAuthAction | null;
}

const URL_AUTH_ACTION_TTL = Duration.minutes(10);

interface PendingUrlAuthAction {
  readonly action: AcpRegistryUrlAuthAction;
  readonly consent: Deferred.Deferred<boolean>;
  readonly expiresAt: DateTime.Utc;
}

/** Waits after consecutive transient 429s on one instance, the last one repeating. */
const RATE_LIMIT_COOLDOWN_MILLIS = [3_000, 8_000, 18_000, 30_000] as const;
/** Spacing between prompts released from one cooldown, so they do not all retry at once. */
const RATE_LIMIT_RELEASE_STAGGER_MILLIS = 500;

const rateLimitDelay = (consecutive: number) =>
  RATE_LIMIT_COOLDOWN_MILLIS[
    Math.min(Math.max(consecutive, 1), RATE_LIMIT_COOLDOWN_MILLIS.length) - 1
  ] ?? RATE_LIMIT_COOLDOWN_MILLIS[0];

interface RateLimitReleaseSlot {
  readonly until: number;
  readonly at: number;
}

interface RateLimitCooldown {
  readonly consecutive: number;
  /** Rises with each escalating 429; kept when the cooldown clears, so it never repeats. */
  readonly epoch: number;
  readonly cooldownUntilMs: number;
  /** The release time the next waiter on this deadline claims. */
  readonly nextReleaseAtMs: number;
}

export class AcpRegistryRuntimeCoordinator extends Context.Service<
  AcpRegistryRuntimeCoordinator,
  {
    readonly withForegroundStartup: <A, E, R>(
      agentId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly runBackgroundProbe: <A, E, R>(
      agentId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<Option.Option<A>, E, R>;
    readonly withSessionMutation: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly clearAvailableCommands: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly publishAvailableCommands: (
      instanceId: ProviderInstanceId,
      commands: AcpRegistryAvailableCommands,
    ) => Effect.Effect<void>;
    readonly getAvailableCommands: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<Option.Option<AcpRegistryAvailableCommands>>;
    readonly watchAvailableCommands: (
      instanceId: ProviderInstanceId,
      onUpdate: (commands: AcpRegistryAvailableCommands) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    readonly clearLiveConfiguration: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly clearLiveConfigurationIfRevision: (
      instanceId: ProviderInstanceId,
      revision: number,
    ) => Effect.Effect<boolean>;
    readonly publishLiveConfiguration: (
      instanceId: ProviderInstanceId,
      configuration: AcpRegistryLiveConfiguration,
    ) => Effect.Effect<void>;
    readonly getLiveConfiguration: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<Option.Option<AcpRegistryLiveConfiguration>>;
    readonly getLiveConfigurationWithRevision: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<AcpRegistryLiveConfigurationSnapshot>;
    readonly watchLiveConfiguration: (
      instanceId: ProviderInstanceId,
      onUpdate: (
        configuration: AcpRegistryLiveConfiguration,
        revision: number,
      ) => Effect.Effect<void>,
      options?: { readonly afterRevision?: number },
    ) => Effect.Effect<void>;
    readonly requestUrlAuthentication: (
      instanceId: ProviderInstanceId,
      action: AcpRegistryUrlAuthAction,
    ) => Effect.Effect<boolean>;
    readonly acceptUrlAuthentication: (
      input: AcpRegistryAcceptUrlAuthInput,
    ) => Effect.Effect<boolean>;
    readonly getUrlAuthAction: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<Option.Option<AcpRegistryUrlAuthAction>>;
    readonly watchUrlAuthAction: (
      instanceId: ProviderInstanceId,
      onUpdate: (action: AcpRegistryUrlAuthAction | null) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    /**
     * Records a transient 429 and extends the instance's prompt cooldown. A 429 from a prompt
     * dispatched before the running cooldown's epoch belongs to the burst that started it and
     * does not raise the backoff.
     */
    readonly recordRateLimit: (
      instanceId: ProviderInstanceId,
      admittedEpoch?: number,
    ) => Effect.Effect<void>;
    /**
     * Ends the instance's cooldown after a prompt that finished cleanly, unless a 429 newer than
     * the prompt's dispatch started it.
     */
    readonly clearRateLimit: (
      instanceId: ProviderInstanceId,
      admittedEpoch: number,
    ) => Effect.Effect<void>;
    /** The instance's current cooldown epoch, read as a prompt is dispatched. */
    readonly rateLimitEpoch: (instanceId: ProviderInstanceId) => Effect.Effect<number>;
    /**
     * Sleeps out the instance's cooldown, rechecking a deadline that moved while it slept.
     * Waiters on one deadline are released in turn, `RATE_LIMIT_RELEASE_STAGGER_MILLIS` apart.
     * Interruptible.
     */
    readonly awaitRateLimitCooldown: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
  }
>()("@hobotnica/provider-acp-registry/server/AcpRegistryRuntimeCoordinator") {}

const make = Effect.gen(function* () {
  const foregroundStarts = yield* PubSub.unbounded<string>();
  const activeForegroundCounts = yield* Ref.make(new Map<string, number>());
  const availableCommandsUpdates = yield* PubSub.unbounded<AvailableCommandsUpdate>();
  const availableCommandsByInstance = yield* Ref.make(
    new Map<ProviderInstanceId, AcpRegistryAvailableCommands>(),
  );
  const liveConfigurationUpdates = yield* PubSub.unbounded<LiveConfigurationUpdate>();
  const liveConfigurations = yield* Ref.make<LiveConfigurationState>({
    nextRevision: 0,
    entries: new Map(),
  });
  const urlAuthActionUpdates = yield* PubSub.unbounded<UrlAuthActionUpdate>();
  const pendingUrlAuthActions = yield* Ref.make(
    new Map<ProviderInstanceId, PendingUrlAuthAction>(),
  );
  const urlAuthActionPermit = yield* Semaphore.make(1);
  const rateLimitCooldowns = yield* Ref.make(new Map<ProviderInstanceId, RateLimitCooldown>());
  const sessionMutationPermit = yield* Semaphore.make(1);

  const withForegroundStartup: AcpRegistryRuntimeCoordinator["Service"]["withForegroundStartup"] = (
    agentId,
    effect,
  ) =>
    Effect.acquireUseRelease(
      Ref.update(activeForegroundCounts, (current) => {
        const next = new Map(current);
        next.set(agentId, (next.get(agentId) ?? 0) + 1);
        return next;
      }).pipe(Effect.andThen(PubSub.publish(foregroundStarts, agentId))),
      () => effect,
      () =>
        Ref.update(activeForegroundCounts, (current) => {
          const next = new Map(current);
          const remaining = (next.get(agentId) ?? 1) - 1;
          if (remaining <= 0) next.delete(agentId);
          else next.set(agentId, remaining);
          return next;
        }),
    );

  const runBackgroundProbe: AcpRegistryRuntimeCoordinator["Service"]["runBackgroundProbe"] = (
    agentId,
    effect,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        // Subscribe first so foreground starts cannot slip between the state check and probe.
        const subscription = yield* PubSub.subscribe(foregroundStarts);
        if ((yield* Ref.get(activeForegroundCounts)).has(agentId)) {
          return Option.none();
        }
        const foregroundStarted = Stream.fromSubscription(subscription).pipe(
          Stream.filter((candidate) => candidate === agentId),
          Stream.runHead,
          Effect.as(Option.none()),
        );
        return yield* Effect.raceFirst(effect.pipe(Effect.asSome), foregroundStarted);
      }),
    );

  const withSessionMutation: AcpRegistryRuntimeCoordinator["Service"]["withSessionMutation"] = (
    effect,
  ) => sessionMutationPermit.withPermit(effect);

  const clearAvailableCommands: AcpRegistryRuntimeCoordinator["Service"]["clearAvailableCommands"] =
    (instanceId) =>
      Ref.update(availableCommandsByInstance, (current) => {
        const next = new Map(current);
        next.delete(instanceId);
        return next;
      });

  const publishAvailableCommands: AcpRegistryRuntimeCoordinator["Service"]["publishAvailableCommands"] =
    (instanceId, commands) =>
      Ref.update(availableCommandsByInstance, (current) => {
        const next = new Map(current);
        next.set(instanceId, commands);
        return next;
      }).pipe(
        Effect.andThen(
          PubSub.publish(availableCommandsUpdates, {
            instanceId,
            commands,
          }),
        ),
        Effect.asVoid,
      );

  const getAvailableCommands: AcpRegistryRuntimeCoordinator["Service"]["getAvailableCommands"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.getAvailableCommands")(function* (instanceId) {
      return Option.fromNullishOr((yield* Ref.get(availableCommandsByInstance)).get(instanceId));
    });

  const watchAvailableCommands: AcpRegistryRuntimeCoordinator["Service"]["watchAvailableCommands"] =
    (instanceId, onUpdate) =>
      Effect.scoped(
        Effect.gen(function* () {
          // Subscribe before reading to avoid missing publications.
          const subscription = yield* PubSub.subscribe(availableCommandsUpdates);
          const current = yield* getAvailableCommands(instanceId);
          if (Option.isSome(current)) {
            yield* onUpdate(current.value);
          }
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter((update) => update.instanceId === instanceId),
            Stream.runForEach((update) => onUpdate(update.commands)),
          );
        }),
      );

  const clearLiveConfiguration: AcpRegistryRuntimeCoordinator["Service"]["clearLiveConfiguration"] =
    (instanceId) =>
      Ref.update(liveConfigurations, (current) => {
        if (!current.entries.has(instanceId)) return current;
        const entries = new Map(current.entries);
        entries.delete(instanceId);
        return { ...current, entries };
      });

  const clearLiveConfigurationIfRevision: AcpRegistryRuntimeCoordinator["Service"]["clearLiveConfigurationIfRevision"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.clearLiveConfigurationIfRevision")(
      function* (instanceId, revision) {
        return yield* Ref.modify(liveConfigurations, (current) => {
          const entry = current.entries.get(instanceId);
          if (entry === undefined) return [true, current] as const;
          if (entry.revision !== revision) return [false, current] as const;
          const entries = new Map(current.entries);
          entries.delete(instanceId);
          return [true, { ...current, entries }] as const;
        });
      },
    );

  const publishLiveConfiguration: AcpRegistryRuntimeCoordinator["Service"]["publishLiveConfiguration"] =
    (instanceId, configuration) =>
      Ref.modify(liveConfigurations, (current) => {
        const revision = current.nextRevision + 1;
        const entries = new Map(current.entries);
        entries.set(instanceId, { configuration, revision });
        return [revision, { nextRevision: revision, entries }] as const;
      }).pipe(
        Effect.flatMap((revision) =>
          PubSub.publish(liveConfigurationUpdates, {
            instanceId,
            configuration,
            revision,
          }),
        ),
        Effect.asVoid,
      );

  const getLiveConfigurationWithRevision: AcpRegistryRuntimeCoordinator["Service"]["getLiveConfigurationWithRevision"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.getLiveConfigurationWithRevision")(
      function* (instanceId) {
        const entry = (yield* Ref.get(liveConfigurations)).entries.get(instanceId);
        return entry === undefined
          ? { configuration: Option.none(), revision: 0 }
          : { configuration: Option.some(entry.configuration), revision: entry.revision };
      },
    );

  const getLiveConfiguration: AcpRegistryRuntimeCoordinator["Service"]["getLiveConfiguration"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.getLiveConfiguration")(function* (instanceId) {
      return (yield* getLiveConfigurationWithRevision(instanceId)).configuration;
    });

  const watchLiveConfiguration: AcpRegistryRuntimeCoordinator["Service"]["watchLiveConfiguration"] =
    (instanceId, onUpdate, options) =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(liveConfigurationUpdates);
          let lastDelivered = options?.afterRevision ?? 0;
          const current = yield* getLiveConfigurationWithRevision(instanceId);
          if (Option.isSome(current.configuration) && current.revision > lastDelivered) {
            lastDelivered = current.revision;
            yield* onUpdate(current.configuration.value, current.revision);
          }
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter(
              (update) => update.instanceId === instanceId && update.revision > lastDelivered,
            ),
            Stream.runForEach((update) => {
              lastDelivered = update.revision;
              return onUpdate(update.configuration, update.revision);
            }),
          );
        }),
      );

  const publishUrlAuthAction = (
    instanceId: ProviderInstanceId,
    action: AcpRegistryUrlAuthAction | null,
  ) => PubSub.publish(urlAuthActionUpdates, { instanceId, action }).pipe(Effect.asVoid);

  const requestUrlAuthentication: AcpRegistryRuntimeCoordinator["Service"]["requestUrlAuthentication"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.requestUrlAuthentication")(
      function* (instanceId, action) {
        const consent = yield* Deferred.make<boolean>();
        const createdAt = yield* DateTime.now;
        const expiresAt = DateTime.addDuration(createdAt, URL_AUTH_ACTION_TTL);
        const publishedAction = {
          ...action,
          createdAt: DateTime.formatIso(createdAt),
          expiresAt: DateTime.formatIso(expiresAt),
        } satisfies AcpRegistryUrlAuthAction;
        const cleanup = Ref.modify(pendingUrlAuthActions, (current) => {
          if (current.get(instanceId)?.consent !== consent) {
            return [false, current] as const;
          }
          const next = new Map(current);
          next.delete(instanceId);
          return [true, next] as const;
        }).pipe(
          Effect.flatMap((removed) =>
            removed ? publishUrlAuthAction(instanceId, null) : Effect.void,
          ),
        );
        return yield* Effect.gen(function* () {
          yield* urlAuthActionPermit.withPermits(1)(
            Effect.gen(function* () {
              const previous = yield* Ref.modify(pendingUrlAuthActions, (current) => {
                const next = new Map(current);
                const existing = next.get(instanceId);
                next.set(instanceId, { action: publishedAction, consent, expiresAt });
                return [existing, next] as const;
              });
              if (previous !== undefined) {
                yield* Deferred.succeed(previous.consent, false).pipe(Effect.ignore);
              }
              yield* publishUrlAuthAction(instanceId, publishedAction);
            }),
          );
          return yield* Deferred.await(consent).pipe(
            Effect.timeoutOrElse({
              duration: URL_AUTH_ACTION_TTL,
              orElse: () => Effect.succeed(false),
            }),
          );
        }).pipe(Effect.ensuring(cleanup));
      },
    );

  const acceptUrlAuthentication: AcpRegistryRuntimeCoordinator["Service"]["acceptUrlAuthentication"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.acceptUrlAuthentication")(function* (input) {
      const pending = (yield* Ref.get(pendingUrlAuthActions)).get(input.instanceId);
      if (pending?.action.elicitationId !== input.elicitationId) return false;
      if (DateTime.isGreaterThanOrEqualTo(yield* DateTime.now, pending.expiresAt)) {
        yield* Deferred.succeed(pending.consent, false).pipe(Effect.ignore);
        return false;
      }
      return yield* Deferred.succeed(pending.consent, true);
    });

  const getUrlAuthAction: AcpRegistryRuntimeCoordinator["Service"]["getUrlAuthAction"] = Effect.fn(
    "AcpRegistryRuntimeCoordinator.getUrlAuthAction",
  )(function* (instanceId) {
    return Option.fromNullishOr((yield* Ref.get(pendingUrlAuthActions)).get(instanceId)?.action);
  });

  const watchUrlAuthAction: AcpRegistryRuntimeCoordinator["Service"]["watchUrlAuthAction"] = (
    instanceId,
    onUpdate,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(urlAuthActionUpdates);
        const current = yield* getUrlAuthAction(instanceId);
        if (Option.isSome(current)) {
          yield* onUpdate(current.value);
        }
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.filter((update) => update.instanceId === instanceId),
          Stream.runForEach((update) => onUpdate(update.action)),
        );
      }),
    );

  const recordRateLimit: AcpRegistryRuntimeCoordinator["Service"]["recordRateLimit"] = Effect.fn(
    "AcpRegistryRuntimeCoordinator.recordRateLimit",
  )(function* (instanceId, admittedEpoch) {
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(rateLimitCooldowns, (cooldowns) => {
      const current = cooldowns.get(instanceId);
      const sameBurst =
        current !== undefined &&
        now < current.cooldownUntilMs &&
        admittedEpoch !== undefined &&
        admittedEpoch < current.epoch;
      const consecutive = sameBurst ? current.consecutive : (current?.consecutive ?? 0) + 1;
      const previousUntil = current?.cooldownUntilMs ?? 0;
      const cooldownUntilMs = Math.max(previousUntil, now + rateLimitDelay(consecutive));
      return new Map(cooldowns).set(instanceId, {
        consecutive,
        epoch: sameBurst ? current.epoch : (current?.epoch ?? 0) + 1,
        cooldownUntilMs,
        nextReleaseAtMs:
          current !== undefined && cooldownUntilMs === previousUntil
            ? current.nextReleaseAtMs
            : cooldownUntilMs,
      });
    });
  });

  const clearRateLimit: AcpRegistryRuntimeCoordinator["Service"]["clearRateLimit"] = (
    instanceId,
    admittedEpoch,
  ) =>
    Ref.update(rateLimitCooldowns, (cooldowns) => {
      const current = cooldowns.get(instanceId);
      if (current === undefined || admittedEpoch < current.epoch || current.consecutive === 0) {
        return cooldowns;
      }
      return new Map(cooldowns).set(instanceId, {
        consecutive: 0,
        epoch: current.epoch,
        cooldownUntilMs: 0,
        nextReleaseAtMs: 0,
      });
    });

  const rateLimitEpoch: AcpRegistryRuntimeCoordinator["Service"]["rateLimitEpoch"] = (instanceId) =>
    Ref.get(rateLimitCooldowns).pipe(
      Effect.map((cooldowns) => cooldowns.get(instanceId)?.epoch ?? 0),
    );

  const awaitRateLimitCooldown: AcpRegistryRuntimeCoordinator["Service"]["awaitRateLimitCooldown"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.awaitRateLimitCooldown")(function* (instanceId) {
      // The release this waiter claimed, and the deadline it was claimed for.
      let slot: RateLimitReleaseSlot | undefined;
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        const claimed = slot;
        slot = yield* Ref.modify(
          rateLimitCooldowns,
          (
            cooldowns,
          ): readonly [
            RateLimitReleaseSlot | undefined,
            Map<ProviderInstanceId, RateLimitCooldown>,
          ] => {
            const current = cooldowns.get(instanceId);
            if (current === undefined) return [undefined, cooldowns];
            if (claimed !== undefined && claimed.until === current.cooldownUntilMs) {
              return [claimed, cooldowns];
            }
            if (now >= current.cooldownUntilMs) return [undefined, cooldowns];
            const at = Math.max(current.cooldownUntilMs, current.nextReleaseAtMs);
            return [
              { until: current.cooldownUntilMs, at },
              new Map(cooldowns).set(instanceId, {
                ...current,
                nextReleaseAtMs: at + RATE_LIMIT_RELEASE_STAGGER_MILLIS,
              }),
            ];
          },
        );
        if (slot === undefined || now >= slot.at) return;
        yield* Effect.sleep(Duration.millis(slot.at - now));
      }
    });

  return AcpRegistryRuntimeCoordinator.of({
    withForegroundStartup,
    runBackgroundProbe,
    withSessionMutation,
    clearAvailableCommands,
    publishAvailableCommands,
    getAvailableCommands,
    watchAvailableCommands,
    clearLiveConfiguration,
    clearLiveConfigurationIfRevision,
    publishLiveConfiguration,
    getLiveConfiguration,
    getLiveConfigurationWithRevision,
    watchLiveConfiguration,
    requestUrlAuthentication,
    acceptUrlAuthentication,
    getUrlAuthAction,
    watchUrlAuthAction,
    recordRateLimit,
    clearRateLimit,
    rateLimitEpoch,
    awaitRateLimitCooldown,
  });
});

export const layer = Layer.effect(AcpRegistryRuntimeCoordinator, make);
