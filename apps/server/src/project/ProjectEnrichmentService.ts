import type {
  ProviderInteractionMode,
  RepositoryIdentity,
  ThreadEnvMode,
  VoiceDictionary,
  TeamRoster,
} from "@hobotnica/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

import * as ProjectFileLoader from "./ProjectFileLoader.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const DEFAULT_CACHE_CAPACITY = 512;
const DEFAULT_MAX_PENDING = 512;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SUCCESS_TTL = Duration.minutes(1);
// Frequent shell reads scan ~20 files per project; icons change rarely, so cache longer than identities.
const DEFAULT_FAVICON_TTL = Duration.minutes(15);
const DEFAULT_FAILURE_TTL = Duration.seconds(5);

export interface ProjectEnrichment {
  readonly repositoryIdentity: RepositoryIdentity | null;
  readonly fileDefaultInteractionMode?: ProviderInteractionMode | null;
  readonly fileDefaultThreadEnvMode?: ThreadEnvMode | null;
  readonly voiceDictionary?: VoiceDictionary;
  readonly repoTeamRosters?: ReadonlyArray<TeamRoster>;
  readonly faviconPath: string | null;
  readonly repositoryIdentityResolved: boolean;
}

export interface ProjectEnrichmentChange {
  readonly workspaceRoot: string;
  readonly enrichment: ProjectEnrichment;
  readonly repositoryIdentityResolved: boolean;
}

export interface ProjectEnrichmentServiceOptions {
  readonly cacheCapacity?: number;
  readonly maxPending?: number;
  readonly concurrency?: number;
}

export class ProjectEnrichmentService extends Context.Service<
  ProjectEnrichmentService,
  {
    readonly peek: (workspaceRoot: string) => Effect.Effect<ProjectEnrichment>;
    readonly request: (workspaceRoot: string) => Effect.Effect<void>;
    readonly getAvailable: (workspaceRoot: string) => Effect.Effect<ProjectEnrichment>;
    readonly readRepositoryIdentity: (
      workspaceRoot: string,
    ) => Effect.Effect<RepositoryIdentity | null>;
    readonly invalidate: (workspaceRoots: Iterable<string>) => Effect.Effect<void>;
    /** Re-resolves past both identity caches and publishes a found identity, leaving the favicon alone. */
    readonly refreshRepositoryIdentity: (workspaceRoot: string) => Effect.Effect<void>;
    readonly subscribeChanges: Effect.Effect<
      PubSub.Subscription<ProjectEnrichmentChange>,
      never,
      Scope.Scope
    >;
  }
>()("hobotnica/project/ProjectEnrichmentService") {}

function availableValue<A, E>(cached: Option.Option<Exit.Exit<A, E>>): A | null {
  return Option.match(cached, {
    onNone: () => null,
    onSome: (exit) =>
      Exit.match(exit, {
        onFailure: () => null,
        onSuccess: (value) => value,
      }),
  });
}

function isSuccessfullyResolved<A, E>(cached: Option.Option<Exit.Exit<A, E>>): boolean {
  return Option.match(cached, {
    onNone: () => false,
    onSome: (exit) => Exit.isSuccess(exit),
  });
}

interface EnrichmentWorkLaneState {
  readonly pending: ReadonlyMap<string, number>;
  readonly rerun: ReadonlySet<string>;
}

interface EnrichmentWorkLane {
  readonly state: Ref.Ref<EnrichmentWorkLaneState>;
  readonly queue: Queue.Queue<string>;
}

const makeService = Effect.fn("ProjectEnrichmentService.make")(function* (
  options: ProjectEnrichmentServiceOptions = {},
) {
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
  const projectFiles = yield* ProjectFileLoader.ProjectFileLoader;
  const cacheCapacity = Math.max(1, options.cacheCapacity ?? DEFAULT_CACHE_CAPACITY);
  const maxPending = Math.max(1, options.maxPending ?? DEFAULT_MAX_PENDING);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);

  // Outlives the cache entry so an expired or refreshing identity still reads as its last value.
  const lastRepositoryIdentities = new Map<string, RepositoryIdentity>();
  // `invalidate` drops a root's in-flight lookup and bumps its generation so stale work never publishes.
  const lookupsInFlight = new Map<string, object>();
  const rootGenerations = new Map<string, number>();
  const currentGeneration = (workspaceRoot: string) => rootGenerations.get(workspaceRoot) ?? 0;
  const rememberRepositoryIdentity = (
    workspaceRoot: string,
    repositoryIdentity: RepositoryIdentity | null,
  ) => {
    lastRepositoryIdentities.delete(workspaceRoot);
    if (repositoryIdentity === null) return;
    if (lastRepositoryIdentities.size >= cacheCapacity) {
      const oldestRoot = lastRepositoryIdentities.keys().next().value;
      if (oldestRoot !== undefined) lastRepositoryIdentities.delete(oldestRoot);
    }
    lastRepositoryIdentities.set(workspaceRoot, repositoryIdentity);
  };

  const repositoryIdentityCache = yield* Cache.makeWith(
    (workspaceRoot: string) =>
      Effect.suspend(() => {
        const lookup = {};
        lookupsInFlight.set(workspaceRoot, lookup);
        const isCurrent = () => lookupsInFlight.get(workspaceRoot) === lookup;
        return Effect.exit(repositoryIdentityResolver.resolve(workspaceRoot)).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (Exit.isSuccess(result) && isCurrent()) {
                rememberRepositoryIdentity(workspaceRoot, result.value);
              }
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (isCurrent()) lookupsInFlight.delete(workspaceRoot);
            }),
          ),
        );
      }),
    {
      capacity: cacheCapacity,
      timeToLive: Exit.match({
        onFailure: () => DEFAULT_FAILURE_TTL,
        onSuccess: (result) => (Exit.isSuccess(result) ? DEFAULT_SUCCESS_TTL : DEFAULT_FAILURE_TTL),
      }),
    },
  );
  const faviconCache = yield* Cache.makeWith(
    (workspaceRoot: string) => Effect.exit(faviconResolver.resolvePath(workspaceRoot)),
    {
      capacity: cacheCapacity,
      timeToLive: Exit.match({
        onFailure: () => DEFAULT_FAILURE_TTL,
        onSuccess: (result) => (Exit.isSuccess(result) ? DEFAULT_FAVICON_TTL : DEFAULT_FAILURE_TTL),
      }),
    },
  );
  const projectFileCache = yield* Cache.makeWith(projectFiles.load, {
    capacity: cacheCapacity,
    timeToLive: () => DEFAULT_SUCCESS_TTL,
  });
  const makeWorkLane = Effect.gen(function* () {
    const state = yield* Ref.make<EnrichmentWorkLaneState>({
      pending: new Map(),
      rerun: new Set(),
    });
    const queue = yield* Effect.acquireRelease(Queue.dropping<string>(maxPending), (queue) =>
      Queue.shutdown(queue),
    );
    return { state, queue } satisfies EnrichmentWorkLane;
  });
  const repositoryIdentityLane = yield* makeWorkLane;
  const faviconLane = yield* makeWorkLane;
  const changes = yield* Effect.acquireRelease(
    PubSub.sliding<ProjectEnrichmentChange>(256),
    (pubsub) => PubSub.shutdown(pubsub),
  );

  const removePending = (lane: EnrichmentWorkLane, workspaceRoot: string) =>
    Ref.update(lane.state, (current) => {
      if (!current.pending.has(workspaceRoot) && !current.rerun.has(workspaceRoot)) return current;
      const pending = new Map(current.pending);
      pending.delete(workspaceRoot);
      const rerun = new Set(current.rerun);
      rerun.delete(workspaceRoot);
      return { pending, rerun };
    });

  const reservePending = (lane: EnrichmentWorkLane, workspaceRoot: string) =>
    Ref.modify(lane.state, (current) => {
      const generation = currentGeneration(workspaceRoot);
      const activeGeneration = current.pending.get(workspaceRoot);
      if (activeGeneration !== undefined) {
        if (activeGeneration === generation || current.rerun.has(workspaceRoot)) {
          return [false, current] as const;
        }
        const rerun = new Set(current.rerun);
        rerun.add(workspaceRoot);
        return [false, { pending: current.pending, rerun }] as const;
      }
      if (current.pending.size >= maxPending) {
        return [false, current] as const;
      }
      const pending = new Map(current.pending);
      pending.set(workspaceRoot, generation);
      return [true, { pending, rerun: current.rerun }] as const;
    });

  const beginWorkItem = (lane: EnrichmentWorkLane, workspaceRoot: string) =>
    Ref.modify(lane.state, (current) => {
      const generation = currentGeneration(workspaceRoot);
      const pending = new Map(current.pending);
      pending.set(workspaceRoot, generation);
      const rerun = new Set(current.rerun);
      rerun.delete(workspaceRoot);
      return [generation, { pending, rerun }] as const;
    });

  const finishWorkItem = (lane: EnrichmentWorkLane, workspaceRoot: string) =>
    Ref.modify(lane.state, (current) => {
      if (current.rerun.has(workspaceRoot)) {
        const pending = new Map(current.pending);
        pending.set(workspaceRoot, currentGeneration(workspaceRoot));
        const rerun = new Set(current.rerun);
        rerun.delete(workspaceRoot);
        return [true, { pending, rerun }] as const;
      }
      const pending = new Map(current.pending);
      pending.delete(workspaceRoot);
      return [false, { pending, rerun: current.rerun }] as const;
    }).pipe(
      Effect.flatMap((shouldRerun) =>
        shouldRerun
          ? Queue.offer(lane.queue, workspaceRoot).pipe(
              Effect.flatMap((offered) =>
                offered ? Effect.void : removePending(lane, workspaceRoot),
              ),
            )
          : Effect.void,
      ),
    );

  const logFailure = <A, E>(
    workspaceRoot: string,
    field: "repositoryIdentity" | "faviconPath",
    result: Exit.Exit<A, E>,
  ) =>
    Exit.isFailure(result)
      ? Effect.logWarning("Failed to enrich optional project metadata", {
          workspaceRoot,
          field,
          cause: Cause.pretty(result.cause),
        })
      : Effect.void;

  const resolveRepositoryIdentity = Effect.fn("ProjectEnrichmentService.resolveRepositoryIdentity")(
    function* (workspaceRoot: string, runGeneration = currentGeneration(workspaceRoot)) {
      const repositoryIdentity = yield* Cache.get(repositoryIdentityCache, workspaceRoot);
      if (currentGeneration(workspaceRoot) !== runGeneration) {
        return;
      }
      yield* logFailure(workspaceRoot, "repositoryIdentity", repositoryIdentity);
      const faviconPath = yield* Cache.getSuccess(faviconCache, workspaceRoot);
      const repositoryIdentityResolved = Exit.isSuccess(repositoryIdentity);
      yield* PubSub.publish(changes, {
        workspaceRoot,
        repositoryIdentityResolved,
        enrichment: {
          repositoryIdentity: availableValue(Option.some(repositoryIdentity)),
          faviconPath: availableValue(faviconPath),
          repositoryIdentityResolved,
        },
      });
    },
  );

  const resolveFavicon = Effect.fn("ProjectEnrichmentService.resolveFavicon")(function* (
    workspaceRoot: string,
    runGeneration = currentGeneration(workspaceRoot),
  ) {
    const faviconPath = yield* Cache.get(faviconCache, workspaceRoot);
    if (currentGeneration(workspaceRoot) !== runGeneration) {
      return;
    }
    const isMissingWorkspaceRoot = Option.exists(
      Exit.findErrorOption(faviconPath),
      ProjectFaviconResolver.isMissingWorkspaceRoot,
    );
    if (isMissingWorkspaceRoot) {
      return;
    }
    yield* logFailure(workspaceRoot, "faviconPath", faviconPath);
  });

  const startWorkers = (
    lane: EnrichmentWorkLane,
    resolve: (workspaceRoot: string, runGeneration: number) => Effect.Effect<void>,
  ) => {
    const worker = Queue.take(lane.queue).pipe(
      Effect.flatMap((workspaceRoot) =>
        beginWorkItem(lane, workspaceRoot).pipe(
          Effect.flatMap((runGeneration) => resolve(workspaceRoot, runGeneration)),
          Effect.ensuring(finishWorkItem(lane, workspaceRoot)),
        ),
      ),
      Effect.forever,
    );
    return Effect.forEach(Array.from({ length: concurrency }), () => Effect.forkScoped(worker), {
      discard: true,
    });
  };
  yield* Effect.all(
    [
      startWorkers(repositoryIdentityLane, resolveRepositoryIdentity),
      startWorkers(faviconLane, resolveFavicon),
    ],
    { concurrency: "unbounded", discard: true },
  );

  // Every project read lands here; only an actual enqueue gets a span, the resolve workers trace the work.
  const requestLane = Effect.fnUntraced(function* (
    lane: EnrichmentWorkLane,
    workspaceRoot: string,
    field: "repositoryIdentity" | "faviconPath",
  ) {
    if (!(yield* reservePending(lane, workspaceRoot))) return;
    yield* Effect.gen(function* () {
      if (!(yield* Queue.offer(lane.queue, workspaceRoot))) {
        yield* removePending(lane, workspaceRoot);
        yield* Effect.logWarning("Project metadata enrichment queue is full", {
          workspaceRoot,
          field,
        });
      }
    }).pipe(Effect.withSpan("ProjectEnrichmentService.requestLane"));
  });

  // peek/request/getAvailable run per project on every shell read, inside the caller's span; own spans were ~0ms noise.
  const peek: ProjectEnrichmentService["Service"]["peek"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      const [repositoryIdentity, faviconPath] = yield* Effect.all(
        [
          Cache.getSuccess(repositoryIdentityCache, workspaceRoot),
          Cache.getSuccess(faviconCache, workspaceRoot),
        ] as const,
        { concurrency: "unbounded" },
      );
      const repositoryIdentityResolved = isSuccessfullyResolved(repositoryIdentity);
      return {
        repositoryIdentity: repositoryIdentityResolved
          ? availableValue(repositoryIdentity)
          : (lastRepositoryIdentities.get(workspaceRoot) ?? null),
        faviconPath: availableValue(faviconPath),
        repositoryIdentityResolved,
      };
    },
  );

  const request: ProjectEnrichmentService["Service"]["request"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      const [hasRepositoryIdentity, hasFaviconPath] = yield* Effect.all(
        [Cache.has(repositoryIdentityCache, workspaceRoot), Cache.has(faviconCache, workspaceRoot)],
        { concurrency: "unbounded" },
      );
      yield* Effect.all(
        [
          hasRepositoryIdentity
            ? Effect.void
            : requestLane(repositoryIdentityLane, workspaceRoot, "repositoryIdentity"),
          hasFaviconPath ? Effect.void : requestLane(faviconLane, workspaceRoot, "faviconPath"),
        ],
        { concurrency: "unbounded", discard: true },
      );
    },
  );

  const getAvailable: ProjectEnrichmentService["Service"]["getAvailable"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      const available = yield* peek(workspaceRoot);
      const file = Option.getOrUndefined(yield* Cache.get(projectFileCache, workspaceRoot));
      yield* request(workspaceRoot);
      return {
        ...available,
        fileDefaultInteractionMode: file?.defaultInteractionMode ?? null,
        fileDefaultThreadEnvMode: file?.defaultThreadEnvMode ?? null,
        ...(file?.voiceDictionary?.length ? { voiceDictionary: file.voiceDictionary } : {}),
        ...(file?.teamRosters?.length ? { repoTeamRosters: file.teamRosters } : {}),
      };
    },
  );

  const readRepositoryIdentity: ProjectEnrichmentService["Service"]["readRepositoryIdentity"] =
    Effect.fn("ProjectEnrichmentService.readRepositoryIdentity")(function* (workspaceRoot) {
      const resolved = yield* Cache.get(repositoryIdentityCache, workspaceRoot);
      return Exit.isSuccess(resolved) ? resolved.value : null;
    });

  const invalidate: ProjectEnrichmentService["Service"]["invalidate"] = Effect.fn(
    "ProjectEnrichmentService.invalidate",
  )(function* (workspaceRoots) {
    yield* Effect.forEach(
      new Set(workspaceRoots),
      (workspaceRoot) =>
        Effect.all(
          [
            Cache.invalidate(repositoryIdentityCache, workspaceRoot),
            Effect.sync(() => {
              rootGenerations.set(workspaceRoot, currentGeneration(workspaceRoot) + 1);
              lookupsInFlight.delete(workspaceRoot);
              lastRepositoryIdentities.delete(workspaceRoot);
            }),
            Cache.invalidate(faviconCache, workspaceRoot),
            Cache.invalidate(projectFileCache, workspaceRoot),
            // The resolver keeps its own misses, which would outlive a clone filling the folder.
            faviconResolver.invalidate(workspaceRoot),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      { discard: true },
    );
  });

  const refreshRepositoryIdentity: ProjectEnrichmentService["Service"]["refreshRepositoryIdentity"] =
    Effect.fn("ProjectEnrichmentService.refreshRepositoryIdentity")(function* (workspaceRoot) {
      // Remote-less folders hit this after every turn; publishing their unchanged null would
      // push a shell frame to every subscriber.
      if ((yield* repositoryIdentityResolver.resolve(workspaceRoot, { refresh: true })) === null) {
        return;
      }
      yield* Cache.invalidate(repositoryIdentityCache, workspaceRoot);
      yield* resolveRepositoryIdentity(workspaceRoot);
    });

  return ProjectEnrichmentService.of({
    peek,
    request,
    getAvailable,
    readRepositoryIdentity,
    invalidate,
    refreshRepositoryIdentity,
    subscribeChanges: PubSub.subscribe(changes),
  });
});

export const make = (options?: ProjectEnrichmentServiceOptions) =>
  makeService(options).pipe(Effect.provide(ProjectFileLoader.layer));

export const layer = Layer.effect(ProjectEnrichmentService, make());
