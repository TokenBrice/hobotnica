import type {
  OrchestrationV2ThreadShell,
  OrchestrationProjectShell,
  SourceControlProviderKind,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import { pullRequestSyncKey } from "./pullRequestSyncKey.ts";

export interface PullRequestTarget {
  readonly url?: string | undefined;
  readonly repository?: string | undefined;
  readonly number?: number | undefined;
  readonly host?: string | undefined;
}

export function defaultPullRequestTarget(
  input: PullRequestTarget,
  thread: OrchestrationV2ThreadShell,
): PullRequestTarget {
  if (
    input.url !== undefined ||
    input.number !== undefined ||
    input.repository !== undefined ||
    input.host !== undefined
  )
    return input;
  const branch =
    thread.branchPullRequest ??
    threadPullRequestsOf(thread).findLast(
      (link) => link.source === "created" && link.snapshot?.headBranch === thread.branch,
    );
  return branch === undefined || branch === null ? input : { url: branch.url };
}

export class PullRequestUrlInvalidError extends Schema.TaggedError<PullRequestUrlInvalidError>()(
  "PullRequestUrlInvalidError",
  {},
) {
  override get message(): string {
    return "This is not a recognised pull request URL. Pass number, or repository with number.";
  }
}

export class PullRequestBranchHasNoneError extends Schema.TaggedError<PullRequestBranchHasNoneError>()(
  "PullRequestBranchHasNoneError",
  {},
) {
  override get message(): string {
    return "This thread's branch has no known PR. Pass number, or open one with pull_request_create.";
  }
}

export class PullRequestTargetIncompleteError extends Schema.TaggedError<PullRequestTargetIncompleteError>()(
  "PullRequestTargetIncompleteError",
  {},
) {
  override get message(): string {
    return "Pass url, or number (this project's repository), or repository with number.";
  }
}

export class PullRequestDefaultRepositoryUnavailableError extends Schema.TaggedError<PullRequestDefaultRepositoryUnavailableError>()(
  "PullRequestDefaultRepositoryUnavailableError",
  {},
) {
  override get message(): string {
    return "A number alone means this project's repository, which this thread's project does not have. Pass url, or repository with number.";
  }
}

export class PullRequestHostRequiredError extends Schema.TaggedError<PullRequestHostRequiredError>()(
  "PullRequestHostRequiredError",
  {},
) {
  override get message(): string {
    return "This thread's project has no recognised remote. Pass host or url.";
  }
}

export class PullRequestUrlUnavailableError extends Schema.TaggedError<PullRequestUrlUnavailableError>()(
  "PullRequestUrlUnavailableError",
  {},
) {
  override get message(): string {
    return "This thread's project is on a host with no known pull request URL shape. Pass url.";
  }
}

export class PullRequestRepositoryInvalidError extends Schema.TaggedError<PullRequestRepositoryInvalidError>()(
  "PullRequestRepositoryInvalidError",
  {},
) {
  override get message(): string {
    return "Pass repository as owner/repo, without the host.";
  }
}

export type PullRequestTargetError =
  | PullRequestUrlInvalidError
  | PullRequestTargetIncompleteError
  | PullRequestBranchHasNoneError
  | PullRequestHostRequiredError
  | PullRequestUrlUnavailableError
  | PullRequestRepositoryInvalidError
  | PullRequestDefaultRepositoryUnavailableError;

export interface ResolvedTarget {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

function projectHostAndProvider(project: OrchestrationProjectShell | undefined): {
  readonly host: string | null;
  readonly kind: SourceControlProviderKind | null;
} {
  const identity = project?.repositoryIdentity;
  const kind = identity?.provider ?? null;
  if (!identity || kind === null) return { host: null, kind: null };
  return {
    host: sourceControlDefinitions.changeRequestHost(identity, kind),
    kind,
  };
}

export const resolveTarget = Effect.fn("PullRequestsToolkit.resolveTarget")(function* (
  input: PullRequestTarget,
  project: OrchestrationProjectShell | undefined,
) {
  if (input.url !== undefined) {
    const parsed = sourceControlDefinitions.parseChangeRequestUrl(input.url)?.link;
    if (parsed === undefined) {
      return yield* new PullRequestUrlInvalidError({});
    }
    return {
      ...normalizeThreadPullRequestKey(parsed),
      url: input.url,
    } satisfies ResolvedTarget;
  }
  if (input.number === undefined) {
    return yield* new PullRequestTargetIncompleteError({});
  }
  const named =
    input.repository ??
    sourceControlDefinitions.repositorySelector(project?.repositoryIdentity) ??
    undefined;
  if (named === undefined) {
    return yield* new PullRequestDefaultRepositoryUnavailableError({});
  }
  // Azure DevOps tools name the project's repository by its bare name, which no URL can be built
  // from, so it is read as the project's full repository path.
  const own =
    project?.repositoryIdentity == null || named.includes("/")
      ? null
      : pullRequestSyncKey(
          {
            projectId: project.id,
            host: input.host,
            repository: named,
            number: input.number,
          },
          project.repositoryIdentity,
        );
  const projectHost = projectHostAndProvider(project);
  const host = (own?.host ?? input.host ?? projectHost.host)?.toLowerCase();
  if (host === undefined) {
    return yield* new PullRequestHostRequiredError({});
  }
  const repository = (own?.repository ?? named).toLowerCase();
  // Without a URL, a public forge host says what shape its change request URLs take;
  // any other host is taken to run the project's own forge.
  const kind = sourceControlDefinitions.findByPublicHost(host)?.kind ?? projectHost.kind;
  const definition = kind === null ? null : sourceControlDefinitions.get(kind);
  const url =
    definition?.changeRequestUrl({
      host,
      repository,
      number: input.number,
      remoteUrl: project?.repositoryIdentity?.locator.remoteUrl,
    }) ?? null;
  if (url === null) {
    // A known forge returns no URL when the repository is not in its shape.
    return yield* definition === null || definition.kind === "unknown"
      ? new PullRequestUrlUnavailableError({})
      : new PullRequestRepositoryInvalidError({});
  }
  return {
    ...normalizeThreadPullRequestKey({ host, repository, number: input.number, url }),
    url,
  } satisfies ResolvedTarget;
});

export const resolveBranchTarget = Effect.fn("PullRequestsToolkit.resolveBranchTarget")(function* <
  A extends { readonly headBranch: string },
  E,
>(
  thread: OrchestrationV2ThreadShell,
  project: OrchestrationProjectShell | undefined,
  read: (target: ResolvedTarget) => Effect.Effect<A, E>,
) {
  const branch = thread.branchPullRequest;
  if (branch != null) return { target: yield* resolveTarget({ url: branch.url }, project) };
  const opened = threadPullRequestsOf(thread).findLast(
    (link) =>
      link.source === "created" &&
      (link.snapshot === null || link.snapshot.headBranch === thread.branch),
  );
  if (opened === undefined) return yield* new PullRequestBranchHasNoneError();
  const target = yield* resolveTarget({ url: opened.url }, project);
  if (opened.snapshot !== null) return { target };
  const summary = yield* read(target);
  if (summary.headBranch !== thread.branch) return yield* new PullRequestBranchHasNoneError();
  return { target, summary };
});
