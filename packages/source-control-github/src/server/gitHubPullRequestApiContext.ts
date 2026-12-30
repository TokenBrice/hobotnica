import { normalizeHost } from "@hobotnica/source-control-core/server/pullRequestUtils";
import { makeChecksRevalidator } from "./gitHubConditionalChecks.ts";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { GraphQLClient, GraphQLClientError, GraphQLGroup } from "effect/graphql";
import { HttpClient } from "effect/http";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { PositiveInt, TrimmedNonEmptyString } from "@hobotnica/contracts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import { PullRequestBatchesGraphQLGroup } from "./pullRequestBatches.graphql.ts";
import { PullRequestMutationsGraphQLGroup } from "./pullRequestMutations.graphql.ts";
import { PullRequestReadsGraphQLGroup } from "./pullRequestReads.graphql.ts";
import { PullRequestReviewsGraphQLGroup } from "./pullRequestReviews.graphql.ts";
import * as SourceControlHost from "@hobotnica/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@hobotnica/source-control-core/server/SourceControlRateLimit";
import {
  isSubjectOfPullRequest,
  LenientPullRequestList,
  LenientPullRequestSearch,
  toPullRequestNodeId,
} from "./gitHubPullRequestJson.ts";

import {
  GitHubPullRequestReadError,
  GitHubSubjectScopeError,
  GitHubViewerLoginUnavailableError,
  type GitHubPullRequestApiError,
} from "./gitHubPullRequestApiErrors.ts";
import type { GitHubPullRequestApi } from "./GitHubPullRequestApi.ts";
import { requireValidatedGitHubRepository } from "./gitHubJsonHelpers.ts";

export const isGraphQlClientError = (
  error: unknown,
): error is GraphQLClientError.GraphQLClientError => GraphQLClientError.isGraphQLClientError(error);

const isGitHubApiResponseError = Schema.is(GitHubRequestPolicy.GitHubApiResponseError);

export const isGitHubServerError = (error: unknown): boolean =>
  isGitHubApiResponseError(error) && error.status >= 500;

const isRefusedToApp = (error: GitHubPullRequestApiError): boolean =>
  error._tag === "GitHubApiNotFoundError" ||
  (error._tag === "GitHubApiResponseError" &&
    error.status === 403 &&
    (error.githubErrors ?? []).some((message) => /not accessible by integration/i.test(message)));

const isMissingPullRef = ({ path, type }: GraphQLClientError.GraphQLError): boolean =>
  type === "NOT_FOUND" && path?.join(".") === "repository.pullRequest.baseRef.compare";

export const isRefusedRequestedReviewersOnly = (error: unknown): boolean =>
  isGraphQlClientError(error) &&
  error.reason._tag === "ResponseError" &&
  error.reason.status === 200 &&
  // A missing pull ref can come along; the retried read tolerates it.
  error.reason.errors.every((graphQlError) => {
    const { path, type } = graphQlError;
    return (
      isMissingPullRef(graphQlError) ||
      (type === "FORBIDDEN" &&
        path?.length === 6 &&
        path[0] === "repository" &&
        path[1] === "pullRequest" &&
        path[2] === "reviewRequests" &&
        path[3] === "nodes" &&
        typeof path[4] === "number" &&
        Number.isInteger(path[4]) &&
        path[4] >= 0 &&
        path[5] === "requestedReviewer")
    );
  });

// Check suites need access to checks, which a pull request with only commit statuses does not.
const isRefusedCheckSuites = ({ path, type }: GraphQLClientError.GraphQLError): boolean =>
  type === "FORBIDDEN" &&
  path?.[0] === "repository" &&
  path[1] === "pullRequest" &&
  path[2] === "commits" &&
  path[6] === "checkSuites";

/** Keeps the rest of an answer in which every error is one `tolerated` accepts. */
const tolerating =
  (tolerated: (error: GraphQLClientError.GraphQLError) => boolean) =>
  <A, R2>(decode: (data: unknown) => Effect.Effect<A, Schema.SchemaError, R2>) =>
  <E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchIf(
        (
          error,
        ): error is E &
          GraphQLClientError.GraphQLClientError & {
            readonly reason: GraphQLClientError.ResponseError;
          } =>
          isGraphQlClientError(error) &&
          error.reason._tag === "ResponseError" &&
          error.reason.status === 200 &&
          error.reason.errors.every(tolerated),
        (error) => decode(error.reason.data).pipe(Effect.mapError(() => error)),
      ),
    );

/**
 * GitHub can lack `refs/pull/<number>/head` for a pull request it otherwise answers, and then
 * fails only the comparison against it. The rest of that answer stands, its comparison unknown.
 */
export const toleratingMissingPullRef = tolerating(isMissingPullRef);
export const toleratingRefusedCheckSuites = tolerating(isRefusedCheckSuites);

const NODE_ID_CACHE_CAPACITY = 128;

const PullRequestGraphQLGroup = GraphQLGroup.merge(
  PullRequestBatchesGraphQLGroup,
  GraphQLGroup.make(LenientPullRequestSearch, LenientPullRequestList),
  PullRequestReadsGraphQLGroup,
  PullRequestReviewsGraphQLGroup,
  PullRequestMutationsGraphQLGroup,
).middleware(GitHubGraphQlClient.GitHubGraphQlAuth);

interface RestReadInput<A> {
  readonly cwd: string;
  readonly host: string;
  readonly operation: string;
  readonly path: string;
  readonly decode: (raw: string) => Result.Result<A, unknown>;
}

/** The clients and shared read helpers every part of the API is built from. */
export const makeApiContext = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const appAccess = yield* GitHubAppAccess.GitHubAppAccess;
  const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
  const httpClient = yield* HttpClient.HttpClient;
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const revalidateChecks = yield* makeChecksRevalidator;
  const client = yield* GraphQLClient.make(PullRequestGraphQLGroup).pipe(
    Effect.provide(GitHubGraphQlClient.layer),
  );
  const routingIdentities = new Map<
    string,
    {
      at: number;
      value: { accountId: string; viewer: string };
    }
  >();
  const identityLocks = new Map<string, { gate: Semaphore.Semaphore; users: number }>();
  const RoutingIdentity = Schema.Struct({
    id: PositiveInt,
    login: TrimmedNonEmptyString,
  });
  const decodeRoutingIdentity = Schema.decodeUnknownEffect(Schema.fromJsonString(RoutingIdentity));
  const decodeViewerIdentity = Schema.decodeUnknownEffect(RoutingIdentity);
  const captureVerifiedCredential = Effect.fn("GitHubPullRequestApi.captureVerifiedCredential")(
    function* (input: {
      readonly cwd: string;
      readonly host: string;
      readonly repository?: string;
    }) {
      const unavailable = () => new GitHubViewerLoginUnavailableError({ cwd: input.cwd });
      const host = input.host.toLowerCase();
      // A pinned credential is never handed on to another, so pick one that reaches the repository.
      const {
        token,
        fingerprint: key,
        source,
      } = input.repository === undefined
        ? yield* api.credential(host)
        : yield* appAccess.credentialFor(host, input.repository);
      const credential = {
        host,
        token,
        credentialFingerprint: key,
        ...(source === undefined ? {} : { source }),
      };
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const lock = identityLocks.get(key) ?? { gate: Semaphore.makeUnsafe(1), users: 0 };
          lock.users++;
          identityLocks.set(key, lock);
          return lock;
        }),
        (lock) =>
          lock.gate.withPermit(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const cached = routingIdentities.get(key);
              if (cached !== undefined && now - cached.at < 10 * 60_000)
                return { ...credential, ...cached.value };
              // Pin verification so an auth switch cannot poison its cache entry.
              const identity = yield* api
                .rest({ host, operation: "getRoutingIdentity", path: "user", allowReserve: true })
                .pipe(
                  Effect.flatMap((response) =>
                    decodeRoutingIdentity(response.body).pipe(Effect.mapError(unavailable)),
                  ),
                  Effect.catchTags({
                    // The enclosing operation owns the span for this inline handler.
                    GitHubApiResponseError: Effect.fnUntraced(function* (error) {
                      if (error.status !== 403) return yield* error;
                      const { viewer } = yield* client.RoutingIdentityViewer({}).pipe(
                        GitHubGraphQlClient.call({
                          host,
                          operation: "getRoutingIdentity",
                          allowReserve: true,
                        }),
                        Effect.catchTags({
                          GraphQLClientError: () => Effect.fail(unavailable()),
                        }),
                      );
                      return yield* decodeViewerIdentity({
                        id: viewer.databaseId,
                        login: viewer.login,
                      }).pipe(Effect.mapError(unavailable));
                    }),
                  }),
                  Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, credential),
                  Effect.provideService(SourceControlRateLimit.CredentialScope, key),
                );
              const value = { accountId: String(identity.id), viewer: identity.login };
              if (routingIdentities.size >= 128)
                routingIdentities.delete(routingIdentities.keys().next().value!);
              routingIdentities.set(key, { at: now, value });
              return { ...credential, ...value };
            }),
          ),
        (lock) =>
          Effect.sync(() => {
            lock.users--;
            if (lock.users === 0) identityLocks.delete(key);
          }),
      );
    },
  );
  const withVerifiedCredential: GitHubPullRequestApi["Service"]["withVerifiedCredential"] = (
    input,
    use,
  ) =>
    captureVerifiedCredential(input).pipe(
      Effect.flatMap(({ accountId, viewer, ...credential }) =>
        use({
          accountId,
          viewer,
          credentialFingerprint: credential.credentialFingerprint,
        }).pipe(
          Effect.provideService(
            SourceControlRateLimit.CredentialScope,
            credential.credentialFingerprint,
          ),
          Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, credential),
        ),
      ),
    );
  const getRoutingIdentity: GitHubPullRequestApi["Service"]["getRoutingIdentity"] = (input) =>
    captureVerifiedCredential(input).pipe(
      Effect.map(({ accountId, viewer }) => ({ accountId, viewer })),
    );

  const readError = (cwd: string, operation: string, cause: unknown) =>
    new GitHubPullRequestReadError({ cwd, operation, cause });

  const graphql =
    (input: {
      readonly cwd: string;
      readonly host: string;
      readonly operation: string;
      readonly allowReserve?: boolean | undefined;
    }) =>
    <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<
      A,
      | Exclude<E, GraphQLClientError.GraphQLClientError>
      | GitHubRequestPolicy.GitHubApiNotFoundError
      | GitHubRequestPolicy.GitHubApiResponseError
      | GitHubPullRequestReadError,
      Exclude<R, GitHubGraphQlClient.GitHubGraphQlTarget>
    > =>
      effect.pipe(
        GitHubGraphQlClient.call({
          host: input.host,
          operation: input.operation,
          ...(input.allowReserve === true ? { allowReserve: true } : {}),
        }),
        Effect.mapError((error) =>
          isGraphQlClientError(error)
            ? readError(input.cwd, input.operation, error)
            : (error as Exclude<typeof error, GraphQLClientError.GraphQLClientError>),
        ),
      );

  const found =
    (input: { readonly host: string; readonly operation: string }) =>
    <A>(value: A | null): Effect.Effect<A, GitHubRequestPolicy.GitHubApiNotFoundError> =>
      value === null
        ? Effect.fail(
            new GitHubRequestPolicy.GitHubApiNotFoundError({
              host: normalizeHost(input.host),
              operation: input.operation,
            }),
          )
        : Effect.succeed(value);

  /**
   * The pages of a cursor connection, read one after another until GitHub has no more,
   * `maxPages` have been read, or `until` is satisfied. `truncated` says pages remained when
   * reading stopped; a cursor GitHub hands back a second time stops the read as truncated too.
   */
  const readPages = Effect.fn("GitHubPullRequestApi.readPages")(function* <Page, E, R>(
    stream: Stream.Stream<Page, E | GraphQLClientError.GraphQLClientError, R>,
    options: {
      readonly cwd: string;
      readonly operation: string;
      readonly hasNextPage: (page: NoInfer<Page>) => boolean;
      readonly maxPages?: number;
      readonly until?: (pages: ReadonlyArray<NoInfer<Page>>) => boolean;
    },
  ) {
    const pages: Page[] = [];
    let repeated = false;
    yield* stream.pipe(
      // `pages` fails a cursor GitHub hands back unchanged, which would page forever.
      Stream.catch((error) =>
        isGraphQlClientError(error) && error.reason._tag === "PaginationError"
          ? Stream.sync(() => {
              repeated = true;
            }).pipe(Stream.drain)
          : Stream.fail(error),
      ),
      Stream.runForEachWhile((page) =>
        Effect.sync(() => {
          pages.push(page);
          return (
            options.hasNextPage(page) &&
            pages.length < (options.maxPages ?? Infinity) &&
            options.until?.(pages) !== true
          );
        }),
      ),
    );
    const last = pages.at(-1);
    return { pages, truncated: repeated || (last !== undefined && options.hasNextPage(last)) };
  });

  // Immutable PR node IDs can be cached across viewed-file toggles.
  const nodeIds = new Map<string, string>();

  const pullRequestNodeId = (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly host: string;
    readonly number: number;
    readonly operation: string;
  }): Effect.Effect<string, GitHubPullRequestApiError> =>
    requireValidatedGitHubRepository(input, input.operation).pipe(
      Effect.flatMap(({ owner, name }) => {
        const key = `${input.host} ${owner}/${name} ${input.number}`;
        const held = nodeIds.get(key);
        if (held !== undefined) {
          nodeIds.delete(key);
          nodeIds.set(key, held);
          return Effect.succeed(held);
        }
        return client.PullRequestNodeId({ owner, name, number: input.number }).pipe(
          graphql({ ...input, allowReserve: true }),
          Effect.map(toPullRequestNodeId),
          Effect.flatMap(found(input)),
          Effect.tap((nodeId) =>
            Effect.sync(() => {
              if (nodeIds.size >= NODE_ID_CACHE_CAPACITY) {
                const oldest = nodeIds.keys().next().value;
                if (oldest !== undefined) nodeIds.delete(oldest);
              }
              nodeIds.set(key, nodeId);
            }),
          ),
        );
      }),
    );

  /** Mutations follow node IDs; reject IDs from other PRs. */
  const subjectBelongsToPullRequest = (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly host: string;
    readonly number: number;
    readonly subjectId: string;
    readonly operation: string;
  }) =>
    requireValidatedGitHubRepository(input, input.operation).pipe(
      Effect.flatMap(({ owner, name }) =>
        client
          .PullRequestSubject({ owner, name, number: input.number, subjectId: input.subjectId })
          .pipe(graphql({ ...input, allowReserve: true }), Effect.map(isSubjectOfPullRequest)),
      ),
    );

  const requireThreadOfPullRequest = (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly host: string;
    readonly number: number;
    readonly threadId: string;
    readonly operation: string;
  }) =>
    subjectBelongsToPullRequest({ ...input, subjectId: input.threadId }).pipe(
      Effect.flatMap((belongs) =>
        belongs
          ? Effect.void
          : Effect.fail(
              new GitHubSubjectScopeError({ cwd: input.cwd, operation: input.operation }),
            ),
      ),
    );

  const decodeWith = <A>(
    cwd: string,
    operation: string,
    decode: (raw: string) => Result.Result<A, unknown>,
    raw: string,
  ): Effect.Effect<A, GitHubPullRequestReadError> => {
    const decoded = decode(raw.trim());
    return Result.isSuccess(decoded)
      ? Effect.succeed(decoded.success)
      : Effect.fail(readError(cwd, operation, decoded.failure));
  };

  /** A REST read whose JSON answer is decoded the same way. */
  const restRead = <A>(input: RestReadInput<A>): Effect.Effect<A, GitHubPullRequestApiError> =>
    api
      .rest({ host: input.host, operation: input.operation, path: input.path })
      .pipe(
        Effect.flatMap((response) =>
          decodeWith(input.cwd, input.operation, input.decode, response.body),
        ),
      );

  // Each operation has one decoder. Pin its decoded answer to the credential and renew
  // the entry on 304 so an actively polled read can outlive the TTL.
  const validators = yield* Cache.make({
    capacity: 512,
    timeToLive: "1 hour",
    lookup: (_key: string) =>
      Effect.succeed(Option.none<{ readonly etag: string; readonly value: unknown }>()),
  });
  const revalidatedRestReadAs = Effect.fn("GitHubPullRequestApi.revalidatedRestReadAs")(function* <
    A,
  >(input: RestReadInput<A>, held: GitHubRequestPolicy.GitHubHeldCredential) {
    const host = normalizeHost(input.host);
    const { token, fingerprint, source } = held;
    const key = `${fingerprint}\0${host}\0${input.operation}\0${input.path}`;
    const previous = yield* Cache.get(validators, key);
    const response = yield* api
      .rest({
        host,
        operation: input.operation,
        path: input.path,
        ...(Option.isSome(previous) ? { ifNoneMatch: previous.value.etag } : {}),
      })
      .pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
          host,
          token,
          credentialFingerprint: fingerprint,
          ...(source === undefined ? {} : { source }),
        }),
      );
    if (response.status === 304 && Option.isSome(previous)) {
      yield* Cache.set(validators, key, previous);
      return previous.value.value as A;
    }
    if (response.truncated)
      return yield* readError(input.cwd, input.operation, new Error("Truncated GitHub response."));
    const decoded = yield* decodeWith(input.cwd, input.operation, input.decode, response.body);
    const etag = response.headers["etag"]?.trim();
    yield* etag
      ? Cache.set(validators, key, Option.some({ etag, value: decoded }))
      : Cache.invalidate(validators, key);
    return decoded;
  });
  // The request policy hands no pinned request on, so a read the app cannot reach is retried here
  // under the user's own credential, which keeps its own validators.
  const revalidatedRestRead = Effect.fn("GitHubPullRequestApi.revalidatedRestRead")(function* <A>(
    input: RestReadInput<A>,
  ) {
    const host = normalizeHost(input.host);
    const held = yield* api.credential(host);
    const read = revalidatedRestReadAs(input, held);
    if (held.source !== "app") return yield* read;
    return yield* read.pipe(
      Effect.catchIf(isRefusedToApp, (refused) =>
        api.credential(host, { personal: true }).pipe(
          Effect.catchIf(
            (error) =>
              error._tag !== "ServerSettingsError" &&
              error._tag !== "SettingsSecretUnresolvedError",
            () => Effect.fail(refused),
          ),
          Effect.flatMap((personal) =>
            // A caller that pinned the app credential gets the same one back.
            personal.fingerprint === held.fingerprint
              ? Effect.fail(refused)
              : revalidatedRestReadAs(input, personal),
          ),
        ),
      ),
    );
  });

  return {
    api,
    appAccess,
    policy,
    httpClient,
    sourceControlHost,
    fileSystem,
    revalidateChecks,
    client,
    withVerifiedCredential,
    getRoutingIdentity,
    readError,
    decodeWith,
    graphql,
    found,
    readPages,
    pullRequestNodeId,
    requireThreadOfPullRequest,
    restRead,
    revalidatedRestRead,
  };
});

export type ApiContext = Effect.Success<typeof makeApiContext>;
