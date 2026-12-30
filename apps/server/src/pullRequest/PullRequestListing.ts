import * as Effect from "effect/Effect";
import {
  PullRequestOperationError,
  PullRequestUnavailableError,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListProjectError,
  type PullRequestListResult,
  type PullRequestProviderSummary,
} from "@hobotnica/contracts";

import { compareIsoTimestamps } from "@hobotnica/source-control-core/server/pullRequestChecks";
import type {
  ProviderChangeRequest,
  ProviderListCursor,
  PullRequestProviderError,
} from "@hobotnica/source-control-core/server/PullRequestProvider";
import * as SourceControlRateLimit from "@hobotnica/source-control-core/server/SourceControlRateLimit";
import { observeRead } from "./PullRequestCache.ts";
import {
  REPOSITORY_CONCURRENCY,
  type ProjectResolver,
  type SupportedProject,
} from "./PullRequestProjectResolver.ts";
import type { PullRequestError, PullRequestService } from "./PullRequestService.ts";
import {
  isProviderUnusable,
  providerDetail,
  type ToPullRequestError,
  type UnavailableRequirementOf,
} from "./PullRequestErrors.ts";

// Providers request one extra row; 99 stays within GitHub/GitLab's 100-row API limit.
const DEFAULT_REPOSITORY_LIST_LIMIT = 99;

function repositoryReadError(
  repository: string,
  error: PullRequestProviderError | null | undefined,
): string {
  if (error?.reason === "rate-limited" && error.retryAt !== undefined) {
    return `Reads of ${repository} are paused due to a rate limit. ${SourceControlRateLimit.retryHint(error.retryAt)}`;
  }
  return error?.accessHint === undefined
    ? `${repository} could not be read.`
    : `${repository} could not be read. ${error.accessHint}`;
}

interface RepositoryBatch {
  readonly key: string;
  readonly entries: ReadonlyArray<PullRequestListEntry>;
  readonly errors: ReadonlyArray<PullRequestListProjectError>;
  readonly truncated: boolean;
  readonly nextCursor: string | null;
}

interface ListCursor extends ProviderListCursor {
  readonly seenAt: ReadonlyArray<number>;
}

const LIST_CURSOR_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))\|(\d{1,9})\|(\d{1,9}(?:,\d{1,9})*)?(?:\|([\w.:~+-]{1,128}))?$/;

function parseListCursor(raw: string): ListCursor | null {
  const match = LIST_CURSOR_PATTERN.exec(raw);
  if (match === null) return null;
  const seenAt = match[3];
  return {
    updatedBefore: match[1]!,
    delivered: Number(match[2]),
    seenAt: seenAt === undefined ? [] : seenAt.split(",").map(Number),
    ...(match[4] === undefined ? {} : { resumeAfter: match[4] }),
  };
}

const sameInstant = (left: string, right: string) => compareIsoTimestamps(left, right) === 0;

// Preserve exclusions across slices sharing a timestamp to avoid redelivery.
function nextListCursor(
  previous: ListCursor | undefined,
  fetched: ReadonlyArray<ProviderChangeRequest>,
  delivered: ReadonlyArray<ProviderChangeRequest>,
  /** A provider may consume malformed offset-paged rows that never appear in `delivered`. */
  cursorAdvance = delivered.length,
  resumeAfter?: string,
): string | null {
  if (fetched.length === 0) return null;
  // Use all fetched rows: a slice containing only duplicates must still advance to older rows.
  const oldest = fetched.reduce((left, right) =>
    compareIsoTimestamps(right.updatedAt, left.updatedAt) < 0 ? right : left,
  );
  return listCursorAt(previous, oldest.updatedAt, fetched, cursorAdvance, resumeAfter);
}

function listCursorAt(
  previous: ListCursor | undefined,
  boundary: string,
  fetched: ReadonlyArray<ProviderChangeRequest>,
  deliveredCount: number,
  resumeAfter?: string,
): string {
  const seenAt = new Set([
    ...(previous !== undefined && sameInstant(previous.updatedBefore, boundary)
      ? previous.seenAt
      : []),
    ...fetched.filter((item) => sameInstant(item.updatedAt, boundary)).map((item) => item.number),
  ]);
  const cursor = `${boundary}|${(previous?.delivered ?? 0) + deliveredCount}|${[...seenAt].join(",")}`;
  return resumeAfter === undefined ? cursor : `${cursor}|${resumeAfter}`;
}

export const makePullRequestListing = (
  deps: Pick<ProjectResolver, "listWorkspaceProjects" | "resolveViewers"> & {
    readonly toPullRequestError: ToPullRequestError;
    readonly requirementOf: UnavailableRequirementOf;
  },
) => {
  const { listWorkspaceProjects, resolveViewers, toPullRequestError, requirementOf } = deps;

  const decodeCursors = (
    cursors: PullRequestListInput["cursors"],
  ): Effect.Effect<ReadonlyMap<string, ListCursor> | null, PullRequestError> => {
    if (cursors === undefined) return Effect.succeed(null);
    const decoded = new Map<string, ListCursor>();
    for (const [key, raw] of Object.entries(cursors)) {
      const cursor = parseListCursor(raw);
      if (cursor === null) {
        return Effect.fail(
          new PullRequestOperationError({
            operation: "list",
            detail: "The list could not be carried on from where it left off.",
          }),
        );
      }
      decoded.set(key, cursor);
    }
    return Effect.succeed(decoded);
  };

  const toEntry = (input: {
    readonly project: SupportedProject;
    readonly item: ProviderChangeRequest;
    readonly viewer: string;
    readonly observedAt: number;
  }): PullRequestListEntry => {
    const viewer = input.viewer.toLowerCase();
    return {
      ...(input.item.stack === undefined ? {} : { stack: input.item.stack }),
      provider: input.project.api.kind,
      host: input.project.host,
      projectId: input.project.project.id,
      projectTitle: input.project.project.title,
      repository: input.project.repository,
      number: input.item.number,
      title: input.item.title,
      url: input.item.url,
      author: input.item.author,
      headBranch: input.item.headBranch,
      baseBranch: input.item.baseBranch,
      state: input.item.state,
      isDraft: input.item.isDraft,
      mergeability: input.item.mergeability,
      ...(input.item.rebaseRequired === undefined
        ? {}
        : { rebaseRequired: input.item.rebaseRequired }),
      additions: input.item.additions,
      deletions: input.item.deletions,
      createdAt: input.item.createdAt,
      updatedAt: input.item.updatedAt,
      observedAt: input.observedAt,
      ...(input.item.checksState === undefined || input.item.checksState === null
        ? {}
        : { checksState: input.item.checksState }),
      ...(input.item.visibility === undefined ? {} : { visibility: input.item.visibility }),
      viewerReviewRequested:
        input.item.author?.login.toLowerCase() !== viewer &&
        input.item.reviewRequestLogins.some((login) => login.toLowerCase() === viewer),
      labels: input.item.labels,
      ...(input.item.reviewDecision === undefined || input.item.reviewDecision === null
        ? {}
        : { reviewDecision: input.item.reviewDecision }),
    };
  };

  const listUncached: PullRequestService["Service"]["list"] = Effect.fn(
    "PullRequestService.listUncached",
  )(function* (input) {
    const involvement = input.involvement ?? "all";
    const continuation = yield* decodeCursors(input.cursors);
    const {
      supported: projects,
      unimplemented,
      viewerRoots,
      refinedProjectIdsByHost,
    } = yield* listWorkspaceProjects(input);
    const projectCounts = new Map<string, number>();
    for (const { host } of projects) {
      projectCounts.set(host, (projectCounts.get(host) ?? 0) + 1);
    }

    const viewerResults = yield* resolveViewers(projects, viewerRoots);
    const viewers: Record<string, string> = {};
    for (const result of viewerResults) {
      if (result.viewer !== null) viewers[result.host] = result.viewer;
    }

    const providers: ReadonlyArray<PullRequestProviderSummary> = [
      ...viewerResults.map((result) => {
        const capabilities = projects.find((project) => project.host === result.host)?.api
          .capabilities;
        return {
          host: result.host,
          kind: result.kind,
          searchesOnHost: capabilities?.search ?? false,
          actions: capabilities?.actions ?? [],
          projectCount: projectCounts.get(result.host) ?? 1,
          projectIds: refinedProjectIdsByHost.get(result.host),
          configured: result.viewer !== null,
          detail: result.error === null ? null : providerDetail(requirementOf, result.error),
        };
      }),
      ...[...unimplemented].map(([host, { kind, projectCount }]) => ({
        host,
        kind,
        searchesOnHost: false,
        actions: [],
        projectCount,
        projectIds: refinedProjectIdsByHost.get(host),
        configured: false,
        detail: "This host cannot be browsed here yet.",
      })),
    ];

    const selected =
      continuation === null
        ? projects
        : projects.filter(({ cursorKey }) => continuation.has(cursorKey));
    const readable = selected.filter(({ host }) => viewers[host] !== undefined);
    const unreadable = selected
      .filter(({ host }) => viewers[host] === undefined)
      .map(({ project, repository, host }) => ({
        projectId: project.id,
        projectTitle: project.title,
        message: repositoryReadError(
          repository,
          viewerResults.find((result) => result.host === host)?.error,
        ),
      }));
    if (readable.length === 0) {
      const listResult: PullRequestListResult = {
        viewers: viewers as PullRequestListResult["viewers"],
        providers,
        entries: [],
        errors: unreadable,
        truncated: false,
        nextCursors: {},
      };
      const errors = viewerResults.flatMap((result) =>
        result.error === null || !selected.some(({ host }) => host === result.host)
          ? []
          : [result.error],
      );
      const blocking = errors.find(isProviderUnusable) ?? errors[0];
      if (blocking) {
        // Preserve failure/retry semantics while letting clients try another server for these hosts.
        const error = toPullRequestError("list")(blocking);
        return yield* error._tag === "PullRequestUnavailableError"
          ? new PullRequestUnavailableError({ ...error, listResult })
          : new PullRequestOperationError({ ...error, listResult });
      }
      return listResult;
    }

    const limit = input.limit ?? DEFAULT_REPOSITORY_LIST_LIMIT;
    const cursorOf = (project: SupportedProject): ListCursor | undefined =>
      continuation?.get(project.cursorKey);

    const readSlice = (
      project: SupportedProject,
      cursor: ListCursor | undefined,
      rawCursor: string | undefined,
    ): Effect.Effect<RepositoryBatch> => {
      const viewer = viewers[project.host]!;
      const key = project.cursorKey;
      return project.api
        .listChangeRequests({
          cwd: project.project.workspaceRoot,
          repository: project.repository,
          host: project.host,
          state: input.state,
          involvement,
          viewer,
          limit,
          query: input.query,
          brief: input.brief,
          ...(cursor === undefined
            ? {}
            : {
                cursor: {
                  updatedBefore: cursor.updatedBefore,
                  delivered: cursor.delivered,
                  seenAt: cursor.seenAt,
                  resumeAfter: cursor.resumeAfter,
                },
              }),
        })
        .pipe(
          observeRead,
          Effect.map(({ value: page, observedAt }): RepositoryBatch => {
            // The boundary instant was asked for inclusively, so the rows already sent at it
            // come back with the slice. Dropping them here rather than asking for strictly
            // older is what keeps their neighbours at the same instant from being skipped.
            const items =
              cursor === undefined
                ? page.items
                : page.items.filter(
                    (item) =>
                      !sameInstant(item.updatedAt, cursor.updatedBefore) ||
                      !cursor.seenAt.includes(item.number),
                  );
            return {
              key,
              entries: items.map((item) => toEntry({ project, item, viewer, observedAt })),
              errors: [],
              truncated: page.truncated,
              nextCursor:
                page.continues && page.truncated
                  ? nextListCursor(cursor, page.items, items, page.cursorAdvance, page.resumeAfter)
                  : null,
            };
          }),
          Effect.catch((error): Effect.Effect<RepositoryBatch> =>
            Effect.succeed({
              key,
              entries: [],
              errors: [
                {
                  projectId: project.project.id,
                  projectTitle: project.project.title,
                  message: repositoryReadError(project.repository, error),
                },
              ],
              truncated: rawCursor !== undefined,
              nextCursor: rawCursor ?? null,
            }),
          ),
        );
    };

    const batches = yield* Effect.forEach(
      readable,
      (project) => readSlice(project, cursorOf(project), input.cursors?.[project.cursorKey]),
      { concurrency: REPOSITORY_CONCURRENCY },
    );

    const nextCursors: Record<string, string> = {};
    for (const batch of batches) {
      if (batch.nextCursor !== null) nextCursors[batch.key] = batch.nextCursor;
    }
    const entries = batches
      .flatMap((batch) => batch.entries)
      .toSorted((left, right) => compareIsoTimestamps(right.updatedAt, left.updatedAt));
    return {
      viewers: viewers as PullRequestListResult["viewers"],
      providers,
      entries,
      errors: [...unreadable, ...batches.flatMap((batch) => batch.errors)],
      truncated: batches.some((batch) => batch.truncated),
      nextCursors,
    };
  });

  return listUncached;
};
