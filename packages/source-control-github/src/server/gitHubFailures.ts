import type { PullRequestProviderFailure } from "@hobotnica/source-control-core/server/PullRequestProvider";

import type * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";

export const MISSING_CREDENTIAL =
  "No GitHub credential on the server. Set GH_TOKEN, or install the GitHub CLI (https://cli.github.com/) and run `gh auth login`.";

/** Why a request to GitHub failed, shared by pull requests, issues and repository lookups. */
export function gitHubFailure(error: GitHubRequestPolicy.GitHubApiError): Pick<
  PullRequestProviderFailure,
  "retryAt"
> & {
  readonly reason: Exclude<PullRequestProviderFailure["reason"], "forbidden">;
  readonly detail: string;
} {
  switch (error._tag) {
    case "GitHubCliMissingError":
      return { reason: "missing-tool", detail: MISSING_CREDENTIAL };
    case "GitHubNotSignedInError":
    case "GitHubHostDisabledError":
    case "SettingsSecretUnresolvedError":
    case "GitHubApiAuthenticationError":
      return { reason: "unauthenticated", detail: error.message };
    case "GitHubApiRateLimitError":
    case "SourceControlRateLimitPausedError":
      return {
        reason: "rate-limited",
        detail: "GitHub API rate limit exceeded. Requests resume when the limit resets.",
        ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
      };
    case "GitHubApiNotFoundError":
      return { reason: "not-found", detail: error.message };
    case "ServerSettingsError":
    case "GitHubCliFailedError":
    case "GitHubCliTimeoutError":
    case "GitHubAppSessionError":
    case "GitHubApiResponseError":
    case "GitHubApiRequestError":
      return { reason: "failed", detail: error.message.trim() || "GitHub request failed." };
  }
}
