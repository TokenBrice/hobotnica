import * as Clock from "effect/Clock";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { PositiveInt, type PullRequestChecks } from "@hobotnica/contracts";

import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import {
  gitHubRepositoryApiPath,
  parseValidatedGitHubRepository,
  GitHubRepositorySelectorError,
} from "./gitHubJsonHelpers.ts";
import type { GitHubPullRequestDetail } from "./gitHubPullRequestJson.ts";
import type { GitHubPullRequestApiError } from "./gitHubPullRequestApiErrors.ts";
import type { ProviderRepositoryRef } from "@hobotnica/source-control-core/server/PullRequestProvider";

const HeadSchema = Schema.Struct({
  head: Schema.Struct({
    sha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/)),
    // Null once the fork a pull request came from has been deleted.
    repo: Schema.NullOr(Schema.Struct({ id: PositiveInt })),
  }),
  base: Schema.Struct({ repo: Schema.Struct({ id: PositiveInt }) }),
});
const decodeHead = Schema.decodeUnknownEffect(Schema.fromJsonString(HeadSchema));

class ChecksUnavailable extends Schema.TaggedError<ChecksUnavailable>()("ChecksUnavailable", {}) {}

const WorkflowRunSchema = Schema.Struct({
  pull_requests: Schema.optional(Schema.Array(Schema.Struct({ number: Schema.Int }))),
  id: Schema.Int,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  conclusion: Schema.optional(Schema.NullOr(Schema.String)),
  head_branch: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeWorkflowRuns = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ workflow_runs: Schema.Array(WorkflowRunSchema) })),
);

export type KnownWorkflowRun = typeof WorkflowRunSchema.Type;

export const KnownWorkflowRuns = Context.Reference<{
  readonly headSha: string;
  readonly runs: ReadonlyArray<KnownWorkflowRun>;
} | null>("@hobotnica/source-control-github/server/gitHubConditionalChecks/KnownWorkflowRuns", {
  defaultValue: () => null,
});

type Validator = {
  etag: string | undefined;
  next: boolean;
  workflowRuns?: Option.Option<ReadonlyArray<KnownWorkflowRun>>;
};

const UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

export const makeChecksRevalidator = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const entries = yield* Cache.makeWith(
    (_key: string) =>
      Effect.sync(() => ({
        gate: Semaphore.makeUnsafe(1),
        validators: new Map<string, Validator>(),
        head: null as typeof HeadSchema.Type | null,
        value: null as PullRequestChecks | null,
        readAt: 0,
        settled: false,
        forgets: 0,
        supported: true,
        actionsRunsSupported: true,
      })),
    { capacity: 128, timeToLive: () => "30 minutes" },
  );
  const revalidate = Effect.fn("gitHubConditionalChecks.revalidate")(function* (
    input: ProviderRepositoryRef & { readonly number: number },
    read: Effect.Effect<
      Pick<GitHubPullRequestDetail, "state" | "checks" | "headSha"> & {
        workflowApprovalsRequired?: number;
      },
      GitHubPullRequestApiError
    >,
  ) {
    const parsedRepo = parseValidatedGitHubRepository(input.repository);
    if (parsedRepo === null) {
      return yield* new GitHubRepositorySelectorError({
        cwd: input.cwd,
        operation: "revalidateChecks",
      });
    }
    const credential = yield* GitHubRequestPolicy.PinnedGitHubCredential;
    if (credential === null) return yield* read;
    const key = `${credential.credentialFingerprint}\0${input.host}\0${parsedRepo.owner}/${parsedRepo.name}\0${input.number}`;
    const entry = yield* Cache.get(entries, key);
    return yield* entry.gate.withPermit(
      Effect.gen(function* () {
        if (!entry.supported) return yield* read;
        const forgets = entry.forgets;
        let moved = false;
        const fail = (status: number) =>
          new GitHubRequestPolicy.GitHubApiResponseError({
            host: input.host,
            operation: "revalidateChecks",
            status,
          });
        const get = Effect.fn("gitHubConditionalChecks.get")(function* (
          endpoint: string,
          kind?: "head" | "runs",
        ) {
          const previous = entry.validators.get(endpoint);
          const response = yield* api
            .rest({
              host: input.host,
              operation: "revalidateChecks",
              path: endpoint,
              ...(previous?.etag ? { ifNoneMatch: previous.etag } : {}),
            })
            .pipe(
              Effect.catchTags({
                GitHubApiNotFoundError: () =>
                  Effect.sync(() => {
                    entry.supported = false;
                    return null;
                  }),
                GitHubApiResponseError: (error) =>
                  Effect.sync(() => {
                    if (error.status === 403) {
                      // Rate-limit 403s already fail as GitHubApiRateLimitError in GitHubRest.
                      if (kind === "runs") entry.actionsRunsSupported = false;
                      else entry.supported = false;
                    } else {
                      entry.supported &&= !UNSUPPORTED_STATUSES.has(error.status);
                    }
                    return null;
                  }),
              }),
            );
          if (response === null) {
            entry.value = null;
            return null;
          }
          if (response.status === 304 && previous) return previous.next;
          if (response.status !== 200 || response.truncated) {
            return yield* fail(response.status);
          }
          entry.value = null;
          moved = true;
          if (kind === "head") {
            const decoded = yield* decodeHead(response.body).pipe(
              Effect.mapError(() => fail(response.status)),
            );
            if (entry.head?.head.sha !== decoded.head.sha) entry.validators.clear();
            entry.head = decoded;
          }
          const validator: Validator = {
            etag: response.headers["etag"]?.trim(),
            next: /rel="next"/.test(response.headers["link"] ?? ""),
            ...(kind === "runs"
              ? {
                  workflowRuns: Option.map(
                    decodeWorkflowRuns(response.body),
                    (decoded) => decoded.workflow_runs,
                  ),
                }
              : {}),
          };
          entry.validators.set(endpoint, validator);
          return validator.next;
        });
        const root = gitHubRepositoryApiPath(parsedRepo.owner, parsedRepo.name);
        if ((yield* get(`${root}/pulls/${input.number}`, "head")) === null) return yield* read;
        const head = entry.head;
        if (head === null) return yield* fail(200);
        const runsEndpoint = `${root}/actions/runs?head_sha=${head.head.sha}&event=pull_request`;
        const endpoints = [
          `${root}/commits/${head.head.sha}/check-runs?filter=all`,
          `${root}/commits/${head.head.sha}/status`,
          ...(entry.actionsRunsSupported ? [runsEndpoint] : []),
        ];
        const runPages: Array<string> = [];
        // Each endpoint has its own cursor; only pages within one endpoint depend on each other.
        // An unavailable endpoint interrupts the others so the fallback read starts at once.
        const available = yield* Effect.forEach(
          endpoints,
          Effect.fn("gitHubConditionalChecks.revalidateEndpoint")(function* (endpoint) {
            for (let page = 1; ; page++) {
              if (page > 100) return yield* fail(200);
              const paged = `${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100&page=${page}`;
              const next = yield* get(paged, endpoint === runsEndpoint ? "runs" : undefined);
              if (next === null) {
                // A 403 on Actions runs still allows 304 caching for check-runs and status.
                if (endpoint === runsEndpoint && !entry.actionsRunsSupported) return;
                return yield* new ChecksUnavailable();
              }
              if (endpoint === runsEndpoint) runPages.push(paged);
              if (!next) return;
            }
          }),
          { concurrency: 3, discard: true },
        ).pipe(
          Effect.as(true),
          Effect.catchTags({ ChecksUnavailable: () => Effect.succeed(false) }),
        );
        if (!available) return yield* read;
        const now = yield* Clock.currentTimeMillis;
        if (entry.value !== null && now - entry.readAt < 5 * 60_000) return entry.value;
        const pages = runPages.map(
          (endpoint) => entry.validators.get(endpoint)?.workflowRuns ?? Option.none(),
        );
        const known =
          entry.actionsRunsSupported && runPages.length > 0 && pages.every(Option.isSome)
            ? {
                headSha: head.head.sha,
                runs: pages.flatMap((page) => (Option.isSome(page) ? page.value : [])),
              }
            : null;
        const fresh = yield* read.pipe(Effect.provideService(KnownWorkflowRuns, known));
        const value = {
          state: fresh.state,
          checks: fresh.checks,
          ...(fresh.workflowApprovalsRequired === undefined
            ? {}
            : { workflowApprovalsRequired: fresh.workflowApprovalsRequired }),
        };
        // A forget during this read asked for an answer newer than this one.
        entry.value =
          entry.forgets === forgets &&
          fresh.workflowApprovalsRequired !== undefined &&
          !fresh.checks.some((check) => check.placeholder) &&
          fresh.headSha === head.head.sha
            ? value
            : null;
        entry.readAt = now;
        entry.settled = !moved;
        return value;
      }),
    );
  });

  /**
   * Drops held answers but keeps their validators. GraphQL can lag the REST validators, so an answer
   * read as they moved may be stale behind a 304. One read again after they stopped moving is
   * settled: an unscoped forget, sent after every turn, keeps it because the next 304 confirms it.
   */
  const forget = (scope?: { readonly repository: string; readonly number?: number }) =>
    Effect.map(Cache.entries(entries), (held) => {
      const repository = scope?.repository.trim().toLowerCase();
      for (const [key, entry] of held) {
        const [, , heldRepository, heldNumber] = key.split("\0");
        if (repository !== undefined && heldRepository?.toLowerCase() !== repository) continue;
        if (scope?.number !== undefined && heldNumber !== String(scope.number)) continue;
        entry.forgets++;
        if (scope === undefined && entry.settled) continue;
        entry.value = null;
        entry.readAt = 0;
      }
    });

  return Object.assign(revalidate, { forget });
});
