import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  PullRequestOperationError,
  type ProjectId,
  type PullRequestChecks,
  type PullRequestChecksState,
  type PullRequestDetail,
  type PullRequestDiffInput,
  type PullRequestDiffResult,
  type PullRequestRef,
  type PullRequestState,
  PullRequestStack,
  PullRequestSummary,
  type ThreadPullRequestKey,
} from "@hobotnica/contracts";

import {
  compareIsoTimestamps,
  rollupCheckStatuses,
} from "@hobotnica/source-control-core/server/pullRequestChecks";
import { PullRequestProviderError } from "@hobotnica/source-control-core/server/PullRequestProvider";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";
import * as PullRequestProviderRegistry from "./PullRequestProviderRegistry.ts";
import type { PullRequestError, PullRequestService } from "./PullRequestService.ts";
import type { SupportedProject } from "./PullRequestProjectResolver.ts";

type PullRequestReading = Pick<
  PullRequestSummary,
  "state" | "isDraft" | "updatedAt" | "observedAt"
>;

function supersedesReading(current: PullRequestReading | undefined, next: PullRequestReading) {
  if (current === undefined) return true;
  if (current.state === "merged" && next.state !== "merged") return false;
  const cmp = compareIsoTimestamps(next.updatedAt, current.updatedAt);
  if (cmp !== 0) return cmp > 0;
  return (next.observedAt ?? -Infinity) >= (current.observedAt ?? -Infinity);
}

// Host reads spawn CLIs and hit low quotas; briefly share results and identical in-flight reads.
const LIST_CACHE_TTL = Duration.seconds(30);
const DETAIL_CACHE_TTL = Duration.seconds(60);
const MERGED_DETAIL_CACHE_TTL = Duration.minutes(10);
const detailTimeToLive = (state: PullRequestState | undefined) =>
  state === "merged" ? MERGED_DETAIL_CACHE_TTL : DETAIL_CACHE_TTL;
// How old a held summary may be and still answer a read that allows stale data.
const SUMMARY_MAX_STALE = Duration.minutes(5);
const CHECKS_CACHE_TTL = Duration.seconds(15);
// A diff pinned to its head and base never changes; the TTL only bounds how long it is held.
const DIFF_CACHE_TTL = Duration.minutes(10);
const LIST_CACHE_CAPACITY = 64;
const DETAIL_CACHE_CAPACITY = 128;
const DIFF_CACHE_CAPACITY = 128;
// Each holder stays within this UTF-16 patch budget as well as its entry-count bound.
const DIFF_CACHE_PATCH_BUDGET_BYTES = 32 * 1024 * 1024;
const canCacheDiff = (value: PullRequestDiffResult) =>
  value.patch.length * 2 <= DIFF_CACHE_PATCH_BUDGET_BYTES;
const diffCacheEvictions = (entries: Iterable<readonly [string, PullRequestDiffResult]>) => {
  let bytes = 0;
  const evictions: string[] = [];
  for (const [key, value] of Array.from(entries).toReversed()) {
    const size = value.patch.length * 2;
    if (bytes + size > DIFF_CACHE_PATCH_BUDGET_BYTES) {
      evictions.push(key);
    } else {
      bytes += size;
    }
  }
  return evictions;
};

export const credentialNamespace = Symbol("pullRequestCredentialNamespace");
export type CredentialRef = PullRequestRef & { readonly [credentialNamespace]?: string };

const checksAskedAt = Symbol("pullRequestChecksAskedAt");
/** `checksAskedAt` only sets when the entry expires. Clients compare `observedAt`. */
type HeldChecks = Omit<PullRequestChecks, "observedAt"> & {
  readonly observedAt: number;
  readonly [checksAskedAt]?: number;
};
type ChecksRead = Effect.Effect<HeldChecks, PullRequestError>;

const checksOfDetail = (
  { state, checks, observedAt, workflowApprovalsRequired }: PullRequestDetail,
  fallbackObservedAt: number,
): HeldChecks => ({
  state,
  checks,
  observedAt: observedAt ?? fallbackObservedAt,
  ...(workflowApprovalsRequired === undefined ? {} : { workflowApprovalsRequired }),
});

// Capture before the provider read so a slow response keeps its original freshness through caches.
export const observeRead = Effect.fnUntraced(function* <A, E, R>(read: Effect.Effect<A, E, R>) {
  const observedAt = yield* Clock.currentTimeMillis;
  return { value: yield* read, observedAt };
});

type Service = PullRequestService["Service"];

/**
 * The epochs that key every read, the last good summary of each change request, and the read
 * caches in front of the provider. Mutations and refreshes move epochs instead of clearing caches.
 */
export const makePullRequestCache = Effect.fn("PullRequestService.makeCache")(function* (deps: {
  readonly requireProject: (
    ref: PullRequestRef,
  ) => Effect.Effect<SupportedProject, PullRequestError>;
  readonly canonicalRef: <I extends PullRequestRef>(
    input: I,
  ) => Effect.Effect<I & { readonly host: string }, PullRequestError>;
  readonly toPullRequestError: (
    operation: string,
  ) => (error: PullRequestProviderError) => PullRequestError;
  readonly listUncached: Service["list"];
  readonly summaryUncached: Service["summary"];
  readonly stackUncached: Service["stack"];
  readonly detailUncached: Service["detail"];
  readonly activityUncached: Service["activity"];
  readonly diffUncached: (
    input: Omit<PullRequestDiffInput, "revision">,
  ) => Effect.Effect<PullRequestDiffResult, PullRequestError>;
  readonly forgetViewers: Effect.Effect<void>;
  readonly stateChanges: PubSub.PubSub<ThreadPullRequestKey>;
  readonly pullRequestRefreshes: SubscriptionRef.SubscriptionRef<number>;
}) {
  const {
    requireProject,
    canonicalRef,
    toPullRequestError,
    listUncached,
    summaryUncached,
    stackUncached,
    detailUncached,
    activityUncached,
    diffUncached,
    forgetViewers,
    stateChanges,
    pullRequestRefreshes,
  } = deps;
  const registry = yield* PullRequestProviderRegistry.PullRequestProviderRegistry;
  const readCache = yield* PullRequestReadCache.PullRequestReadCache;
  const clock = yield* Clock.Clock;

  const makeLastGoodRead = <A>(capacity: number) => {
    const held = new Map<string, A>();
    const record = (key: string, value: A) =>
      Effect.sync(() => {
        held.delete(key);
        if (held.size >= capacity) {
          const oldest = held.keys().next().value;
          if (oldest !== undefined) held.delete(oldest);
        }
        held.set(key, value);
      });
    return { peek: (key: string) => held.get(key), record };
  };
  const lastGoodSummary = makeLastGoodRead<PullRequestSummary>(DETAIL_CACHE_CAPACITY);

  // A shared monotonic counter prevents evicted scopes reusing epochs held by old entries.
  let epochCounter = 0;
  let listingsEpoch = 0;
  const refEpochs = new Map<string, number>();
  let refEpochFloor = 0;
  const projectEpochs = new Map<ProjectId, number>();
  let projectEpochFloor = 0;
  const REF_EPOCH_CAPACITY = 2_048;
  const refScope = (ref: PullRequestRef) =>
    JSON.stringify([
      ref.projectId,
      ref.host?.toLowerCase() ?? "",
      ref.repository.toLowerCase(),
      ref.number,
    ]);
  const mergedEpochs = new Map<string, number>();
  const refEpoch = (ref: PullRequestRef) => {
    const scope = refScope(ref);
    return Math.max(
      mergedEpochs.get(scope) ?? projectEpochs.get(ref.projectId) ?? projectEpochFloor,
      refEpochs.get(scope) ?? refEpochFloor,
    );
  };
  const noteMerged = (ref: PullRequestRef) => {
    const scope = refScope(ref);
    if (mergedEpochs.has(scope)) return;
    if (mergedEpochs.size >= REF_EPOCH_CAPACITY) {
      const oldest = mergedEpochs.keys().next().value;
      if (oldest !== undefined) mergedEpochs.delete(oldest);
    }
    mergedEpochs.set(scope, projectEpochs.get(ref.projectId) ?? projectEpochFloor);
  };
  const refCacheKey = (ref: CredentialRef) =>
    JSON.stringify([
      refEpoch(ref),
      ref.projectId,
      ref.host?.toLowerCase() ?? null,
      ref.repository.toLowerCase(),
      ref.number,
      ref.expectedAccountId ?? null,
      ref[credentialNamespace] ?? null,
    ]);
  const refOfCacheKey = (key: string): CredentialRef => {
    const [, projectId, host, repository, number, expectedAccountId, fingerprint] = JSON.parse(
      key,
    ) as [number, string, string | null, string, number, string | null, string | null];
    return {
      projectId,
      ...(host === null ? {} : { host }),
      ...(expectedAccountId === null ? {} : { expectedAccountId }),
      ...(fingerprint === null ? {} : { [credentialNamespace]: fingerprint }),
      repository,
      number,
    } as CredentialRef;
  };
  const bumpRefEpoch = (ref: PullRequestRef) => {
    const scope = refScope(ref);
    refEpochs.delete(scope);
    if (refEpochs.size >= REF_EPOCH_CAPACITY) {
      const oldest = refEpochs.keys().next().value;
      if (oldest !== undefined) {
        refEpochFloor = Math.max(refEpochFloor, refEpochs.get(oldest)!);
        refEpochs.delete(oldest);
      }
    }
    const epoch = ++epochCounter;
    refEpochs.set(scope, epoch);
    if (mergedEpochs.has(scope)) {
      mergedEpochs.delete(scope);
      mergedEpochs.set(scope, epoch);
    }
  };

  const persistedRead = Effect.fn("PullRequestService.persistedRead")(function* <A>(
    input: CredentialRef,
    operation: string,
    codec: Schema.Codec<A, string>,
    read: Effect.Effect<A, PullRequestError>,
  ) {
    const project = yield* requireProject(input);
    const key = [
      operation,
      project.api.kind,
      project.host.toLowerCase(),
      project.repository.toLowerCase(),
      project.project.id,
      project.project.workspaceRoot,
      String(input.number),
      input.expectedAccountId ?? "",
      input[credentialNamespace] ?? "",
    ]
      .map(encodeURIComponent)
      .join(":");
    const lookup = yield* Effect.cached(read);
    const encodedRead = lookup.pipe(
      Effect.flatMap((value) =>
        Schema.encodeEffect(codec)(value).pipe(
          Effect.mapError(
            (cause) =>
              new PullRequestOperationError({
                operation: "cache",
                detail: "Could not encode PR cache data.",
                cause,
              }),
          ),
        ),
      ),
    );
    const payload = yield* readCache.get(key, encodedRead, [
      `project:${input.projectId}`,
      refScope(input),
    ]);
    const decoded = yield* Schema.decodeEffect(codec)(payload).pipe(Effect.option);
    return Option.isSome(decoded) ? decoded.value : yield* lookup;
  });
  const summaryCodec = Schema.fromJsonString(PullRequestSummary);
  const stackCodec = Schema.fromJsonString(Schema.NullOr(PullRequestStack));

  const summary: PullRequestService["Service"]["summary"] = (input, options) => {
    const key = refCacheKey(input);
    const read =
      options?.bypassCache === true
        ? summaryUncached(input)
        : persistedRead(input, "summary", summaryCodec, summaryUncached(input));
    const held = lastGoodSummary.peek(key);
    return options?.bypassCache !== true &&
      held !== undefined &&
      input.allowStale !== false &&
      // A merge is final; any other held summary is reread once it is too old.
      (held.state === "merged" ||
        (options?.recoverTransientFailure !== false &&
          clock.currentTimeMillisUnsafe() - (held.observedAt ?? 0) <
            Duration.toMillis(SUMMARY_MAX_STALE)))
      ? Effect.succeed(held)
      : read.pipe(
          Effect.tap((value) =>
            shouldReplaceHeldSummary(key, value) ? lastGoodSummary.record(key, value) : Effect.void,
          ),
        );
  };

  const stack: PullRequestService["Service"]["stack"] = (input, options) =>
    options?.bypassCache === true
      ? stackUncached(input, options)
      : persistedRead(
          input,
          `stack:${options?.includeDetails !== false}`,
          stackCodec,
          stackUncached(input, options),
        );

  const listCache = yield* Cache.makeWith(
    (key: string) => {
      const [
        ,
        state,
        involvement,
        projectId,
        projectIds,
        host,
        limit,
        query,
        brief,
        cursorEntries,
      ] = JSON.parse(key) as [
        number,
        string,
        string | null,
        string | null,
        ReadonlyArray<string> | null,
        string | null,
        number | null,
        string | null,
        boolean,
        ReadonlyArray<[string, string]> | null,
      ];
      return listUncached({
        state,
        ...(involvement === null ? {} : { involvement }),
        ...(projectId === null ? {} : { projectId }),
        ...(projectIds === null ? {} : { projectIds }),
        ...(host === null ? {} : { host }),
        ...(limit === null ? {} : { limit }),
        ...(query === null ? {} : { query }),
        brief,
        ...(cursorEntries === null ? {} : { cursors: Object.fromEntries(cursorEntries) }),
      } as Parameters<Service["list"]>[0]);
    },
    {
      capacity: LIST_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value.errors.length === 0 ? LIST_CACHE_TTL : Duration.zero,
    },
  );
  const list: PullRequestService["Service"]["list"] = (input) => {
    const key = JSON.stringify([
      listingsEpoch,
      input.state,
      input.involvement ?? null,
      input.projectId ?? null,
      input.projectIds === undefined ? null : [...input.projectIds].sort(),
      input.host ?? null,
      input.limit ?? null,
      input.query ?? null,
      input.brief === true,
      input.cursors === undefined
        ? null
        : Object.entries(input.cursors).toSorted(([left], [right]) => left.localeCompare(right)),
    ]);
    // A replacement reader can join a lookup still finishing its previous reader's cancellation.
    return Cache.get(listCache, key).pipe(
      Effect.catchCauseIf(
        (cause) => Cause.hasInterruptsOnly(cause),
        (_cause) => Cache.get(listCache, key),
      ),
    );
  };

  // GitHub's detail includes the same checks, so one answer serves both reads in either order. A
  // refresh changes the key, so they never come from before it.
  /** Checks reads that wait for a running detail read of the same key. */
  const checksAwaitingDetail = new Set<string>();
  /** Checks reads that asked the host themselves, before any detail read ran. */
  const ownChecksReads = new Map<
    string,
    { readonly observedAt: number; readonly fromDetail: Deferred.Deferred<HeldChecks> }
  >();
  const readOwnChecks = Effect.fnUntraced(function* (key: string, read: ChecksRead) {
    const own = {
      observedAt: yield* Clock.currentTimeMillis,
      fromDetail: yield* Deferred.make<HeldChecks>(),
    };
    ownChecksReads.set(key, own);
    return yield* Effect.raceFirst(read, Deferred.await(own.fromDetail)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (ownChecksReads.get(key) === own) ownChecksReads.delete(key);
        }),
      ),
    );
  });
  // A routed read first asks for free whether the checks changed; skipped, that would only be paid
  // in a later read, so it does not wait for a detail read.
  const orChecksOfRunningDetail: (key: string, read: ChecksRead) => ChecksRead = Effect.fn(
    "PullRequestService.orChecksOfRunningDetail",
  )(function* (key, read) {
    if (
      refOfCacheKey(key)[credentialNamespace] !== undefined ||
      Option.isSome(yield* Cache.getSuccess(detailCache, key))
    )
      return yield* readOwnChecks(key, read);
    const askedAt = yield* Clock.currentTimeMillis;
    checksAwaitingDetail.add(key);
    const running = yield* Effect.exit(Cache.getOption(detailCache, key)).pipe(
      Effect.ensuring(Effect.sync(() => checksAwaitingDetail.delete(key))),
    );
    if (Exit.isFailure(running) || Option.isNone(running.value))
      return yield* readOwnChecks(key, read);
    return { ...checksOfDetail(running.value.value, askedAt), [checksAskedAt]: askedAt };
  });
  /** Holds a finished detail read's checks, unless a checks read is newer. */
  const publishDetailChecks = Effect.fn("PullRequestService.publishDetailChecks")(function* (
    key: string,
    checks: HeldChecks,
  ) {
    // That read takes these checks itself and keeps the time it asked for them.
    if (checksAwaitingDetail.has(key)) return;
    const held = Option.getOrUndefined(yield* Cache.getSuccess(checksCache, key));
    const own = ownChecksReads.get(key);
    if (Math.max(held?.observedAt ?? 0, own?.observedAt ?? 0) > checks.observedAt) return;
    if (own !== undefined) yield* Deferred.succeed(own.fromDetail, checks);
    // Replaces a pending older read too, so its late answer cannot displace these.
    yield* Cache.set(checksCache, key, checks);
  });
  const checksCache = yield* Cache.makeWith(
    (key: string) => {
      const input = refOfCacheKey(key);
      return requireProject(input).pipe(
        Effect.flatMap((project) =>
          project.api.getChangeRequestChecks === undefined
            ? Effect.succeed(null)
            : project.api
                .getChangeRequestChecks({
                  cwd: project.project.workspaceRoot,
                  repository: project.repository,
                  host: project.host,
                  number: input.number,
                })
                .pipe(
                  Effect.mapError(toPullRequestError("checks")),
                  observeRead,
                  Effect.map(({ value, observedAt }): HeldChecks => ({ ...value, observedAt })),
                  (read) =>
                    project.api.kind === "github" ? orChecksOfRunningDetail(key, read) : read,
                ),
        ),
      );
    },
    {
      capacity: DETAIL_CACHE_CAPACITY,
      // Expire from when they were asked for, or from the read's start, so checks seeded from a
      // slow detail read keep their age.
      timeToLive: (exit) =>
        !Exit.isSuccess(exit)
          ? Duration.zero
          : exit.value === null
            ? CHECKS_CACHE_TTL
            : Duration.millis(
                Math.max(
                  0,
                  (exit.value[checksAskedAt] ?? exit.value.observedAt) +
                    Duration.toMillis(CHECKS_CACHE_TTL) -
                    clock.currentTimeMillisUnsafe(),
                ),
              ),
    },
  );

  const watchFingerprintCache = yield* Cache.makeWith(
    (key: string) => {
      const input = refOfCacheKey(key);
      return requireProject(input).pipe(
        Effect.flatMap((project) =>
          project.api.getChangeRequestWatchFingerprint === undefined
            ? Effect.succeed(null)
            : project.api
                .getChangeRequestWatchFingerprint({
                  cwd: project.project.workspaceRoot,
                  repository: project.repository,
                  host: project.host,
                  number: input.number,
                })
                .pipe(Effect.mapError(toPullRequestError("watchFingerprint"))),
        ),
      );
    },
    {
      capacity: DETAIL_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? CHECKS_CACHE_TTL : Duration.zero),
    },
  );

  const detailCache = yield* Cache.makeWith(
    (key: string) => {
      return detailUncached(refOfCacheKey(key)).pipe(
        Effect.tap((value) =>
          value.provider === "github" && value.observedAt !== undefined
            ? publishDetailChecks(key, checksOfDetail(value, value.observedAt))
            : Effect.void,
        ),
      );
    },
    {
      capacity: DETAIL_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? detailTimeToLive(exit.value.state) : Duration.zero,
    },
  );
  const checksStateFromDetail = (detail: PullRequestDetail): PullRequestChecksState | null => {
    const visible = rollupCheckStatuses(detail.checks.map((check) => check.status));
    if (visible === "failing") return "failing";
    if (
      (detail.checksInProgress === true || detail.checksTruncated === true) &&
      (visible === "passing" || visible === null)
    ) {
      return "pending";
    }
    return visible;
  };
  const summaryFromDetail = (
    detail: PullRequestDetail,
    previous: PullRequestSummary | undefined,
  ): PullRequestSummary => {
    const headChanged =
      previous?.headSha !== undefined &&
      detail.headSha !== undefined &&
      previous.headSha !== detail.headSha;
    const newerUpdate =
      previous !== undefined && compareIsoTimestamps(detail.updatedAt, previous.updatedAt) > 0;
    const invalidatesSummaryOnly = headChanged || newerUpdate;
    const detailChecksState = checksStateFromDetail(detail);
    const reviewDecision =
      detail.reviewDecision !== undefined
        ? detail.reviewDecision
        : !invalidatesSummaryOnly && previous?.reviewDecision !== undefined
          ? previous.reviewDecision
          : null;
    const checksState =
      detailChecksState !== null
        ? detailChecksState
        : !invalidatesSummaryOnly && previous?.checksState !== undefined
          ? previous.checksState
          : null;
    const headSha =
      detail.headSha !== undefined
        ? detail.headSha
        : !invalidatesSummaryOnly
          ? previous?.headSha
          : undefined;
    const baseSha =
      detail.baseSha !== undefined
        ? detail.baseSha
        : !invalidatesSummaryOnly
          ? previous?.baseSha
          : undefined;
    const autoMergeEnabled =
      detail.autoMergeEnabled !== undefined
        ? detail.autoMergeEnabled
        : !invalidatesSummaryOnly
          ? previous?.autoMergeEnabled
          : undefined;
    const autoMergeMethod =
      autoMergeEnabled === false
        ? undefined
        : detail.autoMergeMethod !== undefined
          ? detail.autoMergeMethod
          : !invalidatesSummaryOnly && detail.autoMergeEnabled === undefined
            ? previous?.autoMergeMethod
            : undefined;
    return {
      provider: detail.provider,
      projectId: detail.projectId,
      repository: detail.repository,
      number: detail.number,
      title: detail.title,
      url: detail.url,
      state: detail.state,
      isDraft: detail.isDraft,
      author: detail.author,
      additions: detail.additions,
      deletions: detail.deletions,
      changedFiles: detail.changedFiles,
      mergeability: detail.mergeability,
      reviewDecision,
      checksState,
      ...(detail.rebaseRequired === undefined ? {} : { rebaseRequired: detail.rebaseRequired }),
      headBranch: detail.headBranch,
      ...(headSha === undefined ? {} : { headSha }),
      baseBranch: detail.baseBranch,
      ...(baseSha === undefined ? {} : { baseSha }),
      ...(autoMergeEnabled === undefined ? {} : { autoMergeEnabled }),
      ...(autoMergeMethod === undefined ? {} : { autoMergeMethod }),
      ...(previous?.stack === undefined ? {} : { stack: previous.stack }),
      closedAt: detail.closedAt,
      mergedAt: detail.mergedAt,
      updatedAt: detail.updatedAt,
      observedAt: detail.observedAt,
    };
  };
  const shouldReplaceHeldSummary = (key: string, next: PullRequestSummary) =>
    supersedesReading(lastGoodSummary.peek(key), next);
  // Keep newest detail states across epochs/credentials; summary reads would mask subsequent detail changes.
  const detailStates = new Map<string, PullRequestReading>();
  const noteDetailReading = (ref: PullRequestRef, next: PullRequestSummary) =>
    Effect.suspend(() => {
      const scope = refScope(ref);
      const current = detailStates.get(scope);
      if (!supersedesReading(current, next)) return Effect.void;
      detailStates.delete(scope);
      if (detailStates.size >= REF_EPOCH_CAPACITY) {
        const oldest = detailStates.keys().next().value;
        if (oldest !== undefined) detailStates.delete(oldest);
      }
      detailStates.set(scope, {
        state: next.state,
        isDraft: next.isDraft,
        updatedAt: next.updatedAt,
        observedAt: next.observedAt,
      });
      return (current?.state !== next.state || current?.isDraft !== next.isDraft) &&
        ref.host !== undefined
        ? PubSub.publish(stateChanges, {
            host: ref.host,
            repository: ref.repository,
            number: ref.number,
          })
        : Effect.void;
    });
  const detail: PullRequestService["Service"]["detail"] = (input, options) => {
    const key = refCacheKey(input);
    // Skip reads older than strict summaries; caching them would preserve regressions without asking the host again.
    const read = (
      options?.bypassCache === true ? detailUncached(input) : Cache.get(detailCache, key)
    ).pipe(
      Effect.tap((value) => {
        if (value.state === "merged") noteMerged(input);
        const summary = summaryFromDetail(value, lastGoodSummary.peek(key));
        return noteDetailReading(input, summary).pipe(
          Effect.andThen(
            shouldReplaceHeldSummary(key, summary)
              ? lastGoodSummary.record(key, summary)
              : Effect.void,
          ),
        );
      }),
    );
    return read;
  };

  const activityCache = yield* Cache.makeWith(
    (key: string) => {
      return activityUncached(refOfCacheKey(key));
    },
    {
      capacity: DETAIL_CACHE_CAPACITY,
      timeToLive: (exit, key) =>
        Exit.isSuccess(exit) ? detailTimeToLive(lastGoodSummary.peek(key)?.state) : Duration.zero,
    },
  );

  const activity: PullRequestService["Service"]["activity"] = (input) => {
    const key = refCacheKey(input);
    return Cache.get(activityCache, key);
  };

  // Keyed by revision rather than epoch: a head and base name one diff for as long as it is held.
  type DiffKey = [
    reference: string,
    headSha: string,
    baseSha: string,
    cursor: string | null,
    path: string | null,
  ];
  type DiffCacheEntry = {
    readonly value: PullRequestDiffResult;
    readonly verified: boolean;
  };
  const diffCache = yield* Cache.makeWith(
    (key: string) => {
      const [reference, headSha, baseSha, cursor, path] = JSON.parse(key) as DiffKey;
      const ref = refOfCacheKey(reference);
      return Effect.gen(function* () {
        const value = yield* diffUncached({
          ...ref,
          ...(path === null ? {} : { path }),
          ...(cursor === null ? {} : { cursor }),
        });
        // Verify the live PR still matches (headSha, baseSha) before caching under that key.
        const current = yield* detailUncached(ref).pipe(Effect.option);
        const verified =
          Option.isSome(current) &&
          current.value.headSha === headSha &&
          current.value.baseSha === baseSha;
        return { value, verified } satisfies DiffCacheEntry;
      });
    },
    {
      capacity: DIFF_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value.verified && canCacheDiff(exit.value.value)
          ? DIFF_CACHE_TTL
          : Duration.zero,
    },
  );
  // The epoch slot is zeroed so a refresh keeps the revision's diff; `invalidate` drops it instead.
  const diffReferenceKey = (ref: CredentialRef) =>
    JSON.stringify([0, ...(JSON.parse(refCacheKey(ref)) as ReadonlyArray<unknown>).slice(1)]);
  const forgetDiffs = (ref: PullRequestRef) =>
    Effect.flatMap(Cache.keys(diffCache), (keys) => {
      const scope = refScope(ref);
      return Effect.forEach(
        Array.from(keys).filter(
          (key) => refScope(refOfCacheKey((JSON.parse(key) as DiffKey)[0])) === scope,
        ),
        (key) => Cache.invalidate(diffCache, key),
        { discard: true },
      );
    });
  const diff: PullRequestService["Service"]["diff"] = ({ revision, ...input }) => {
    if (revision === undefined) return diffUncached(input);
    const key = JSON.stringify([
      diffReferenceKey(input),
      revision.headSha,
      revision.baseSha,
      input.cursor ?? null,
      input.path ?? null,
    ] satisfies DiffKey);
    const evictDiffs = Cache.entries(diffCache).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          diffCacheEvictions(Array.from(entries, ([key, read]) => [key, read.value] as const)),
          (evicted) => Cache.invalidate(diffCache, evicted),
        ),
      ),
      Effect.uninterruptible,
    );
    return Cache.get(diffCache, key).pipe(
      Effect.map((entry) => entry.value),
      Effect.ensuring(evictDiffs),
    );
  };

  const forgetProviderReads = (scope?: { readonly repository: string; readonly number?: number }) =>
    Effect.forEach(
      registry.kinds,
      (kind) => registry.get(kind)?.forgetChangeRequestReads?.(scope) ?? Effect.void,
      { discard: true },
    );

  const invalidate: PullRequestService["Service"]["invalidate"] = Effect.fn(
    "PullRequestService.invalidate",
  )(function* (input, options) {
    const reference = input.reference;
    if (reference !== undefined) {
      yield* canonicalRef(reference).pipe(
        Effect.flatMap((ref) =>
          forgetProviderReads({ repository: ref.repository, number: ref.number }).pipe(
            Effect.andThen(readCache.invalidate(refScope(ref))),
            Effect.andThen(forgetDiffs(ref)),
            Effect.andThen(Effect.sync(() => bumpRefEpoch(ref))),
          ),
        ),
        Effect.ignore,
      );
    } else {
      yield* forgetProviderReads();
      listingsEpoch = ++epochCounter;
      yield* forgetViewers;
    }
    if (options?.notifyReaders) {
      yield* SubscriptionRef.set(pullRequestRefreshes, ++epochCounter);
    }
  });

  const refreshAfterTurn: PullRequestService["Service"]["refreshAfterTurn"] = Effect.fn(
    "PullRequestService.refreshAfterTurn",
  )(function* (projectId, options) {
    // Everything the provider holds, not just the project's repository: a turn can touch a
    // change request reached through another repository, and no epoch may move until those
    // reads are gone, or a reader in between keeps the old one under the new epoch.
    yield* forgetProviderReads();
    const epoch = ++epochCounter;
    // A push can open or move a PR; a plain turn waits for the listing TTL to spare the API quota.
    if (options?.pushed === true) listingsEpoch = epoch;
    projectEpochs.delete(projectId);
    if (projectEpochs.size >= REF_EPOCH_CAPACITY) {
      const oldest = projectEpochs.keys().next().value;
      if (oldest !== undefined) {
        projectEpochFloor = projectEpochs.get(oldest)!;
        projectEpochs.delete(oldest);
      }
    }
    projectEpochs.set(projectId, epoch);
    yield* readCache.invalidate(`project:${projectId}`);
    yield* SubscriptionRef.set(pullRequestRefreshes, epoch);
  });

  /** After a write: readers of the change request and of every listing read again. */
  const publishMutation = (ref: PullRequestRef) =>
    Effect.suspend(() => {
      bumpRefEpoch(ref);
      listingsEpoch = ++epochCounter;
      return SubscriptionRef.set(pullRequestRefreshes, listingsEpoch);
    });

  const invalidatedByMutation =
    <I extends PullRequestRef, A>(
      method: (input: I) => Effect.Effect<A, PullRequestError>,
    ): ((input: I) => Effect.Effect<A, PullRequestError>) =>
    (input) =>
      Effect.gen(function* () {
        const ref = yield* canonicalRef(input);
        return yield* readCache
          .invalidate(refScope(ref))
          .pipe(
            Effect.andThen(method(input)),
            Effect.ensuring(
              readCache.invalidate(refScope(ref)).pipe(Effect.andThen(publishMutation(ref))),
            ),
          );
      });

  return {
    summary,
    stack,
    list,
    detail,
    activity,
    diff,
    checks: (input: CredentialRef) => Cache.get(checksCache, refCacheKey(input)),
    watchFingerprint: (input: CredentialRef) =>
      Cache.get(watchFingerprintCache, refCacheKey(input)),
    invalidate,
    refreshAfterTurn,
    invalidatedByMutation,
    refScope,
    publishMutation,
  };
});
