import type { ProjectId, ThreadPullRequestLink } from "@hobotnica/contracts";
import { makeThreadPullRequests } from "@hobotnica/source-control-core/shared/threadPullRequests";

import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

export { visibleThreadPullRequests } from "@hobotnica/shared/threadPullRequests";

export const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  resolveThreadPullRequestChains,
  threadPullRequestsOf,
  applyThreadPullRequestLinkUpdate,
} = makeThreadPullRequests(sourceControlDefinitions);

/**
 * The host-normalized identity a thread link names. Linking, syncing, and watching all read the
 * same pull request through it, so a link spelled with an SSH alias reaches the canonical host.
 */
export const threadPullRequestIdentityOf = (link: ThreadPullRequestLink) => ({
  host: normalizeThreadPullRequestKey(link).host,
  repository: link.repository,
  number: link.number,
});

/** The `PullRequestService` reference for a link of a thread in `projectId`. */
export const threadPullRequestReferenceOf = (
  projectId: ProjectId,
  link: ThreadPullRequestLink,
) => ({
  projectId,
  ...threadPullRequestIdentityOf(link),
});
