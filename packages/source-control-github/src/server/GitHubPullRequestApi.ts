import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitHubPullRequestEvents from "./gitHubPullRequestEvents.ts";
import { makeApiContext } from "./gitHubPullRequestApiContext.ts";
import type {
  GitHubPullRequestApiShape,
  GitHubPullRequestDiffSlice,
  GitHubPullRequestListBatch,
} from "./gitHubPullRequestApiTypes.ts";
import { makePullRequestReads } from "./gitHubPullRequestReads.ts";
import { makeCheckRuns } from "./gitHubPullRequestCheckRuns.ts";
import { makePullRequestMutations } from "./gitHubPullRequestMutations.ts";

export type { GitHubPullRequestDiffSlice, GitHubPullRequestListBatch };

export class GitHubPullRequestApi extends Context.Service<
  GitHubPullRequestApi,
  GitHubPullRequestApiShape
>()("@hobotnica/source-control-github/server/GitHubPullRequestApi") {}

/** @public */
export const make = Effect.gen(function* () {
  const context = yield* makeApiContext;
  const { withVerifiedCredential, revalidateChecks, getRoutingIdentity } = context;
  const reads = yield* makePullRequestReads(context);
  const checkRuns = makeCheckRuns(context);
  return GitHubPullRequestApi.of({
    withVerifiedCredential,
    revalidateChecks,
    getRoutingIdentity,
    getViewerLogin: Effect.fn("GitHubPullRequestApi.getViewerLogin")(function (input) {
      return getRoutingIdentity(input).pipe(Effect.map((identity) => identity.viewer));
    }),
    pullRequestEvents: yield* GitHubPullRequestEvents.make,
    ...reads,
    ...checkRuns,
    ...makePullRequestMutations(context, { ...reads, ...checkRuns }),
  });
});

export const layer = Layer.effect(GitHubPullRequestApi, make);
