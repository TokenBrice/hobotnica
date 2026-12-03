import { SourceControlProviderKind } from "@hobotnica/contracts";
import * as Schema from "effect/Schema";
import {
  changeRequestUrlBelow,
  defineSourceControl,
  hostCredentialSettingsFields,
  parseChangeRequestPath,
  parseIssuePath,
  remoteWebOrigin,
  type SourceControlAppSignIn,
} from "@hobotnica/source-control-core/shared/definition";

import { gitHubMediaUrl } from "./gitHubMedia.ts";

// GitHub Enterprise Server runs on any hostname, so the `<owner>/<repo>/pull/<n>` route alone
// identifies a GitHub pull request.
const CHANGE_REQUEST_PATH = /^\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/u;
const ISSUE_PATH = /^\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/|$)/u;

const KIND = SourceControlProviderKind.make("github");

function isGitHubHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "github.com" || host.endsWith(".ghe.com") || host.split(".").includes("github");
}

function isRepositoryPath(repository: string): boolean {
  const segments = repository.split("/");
  return (
    segments.length === 2 &&
    // GitHub owner and repository names are only these characters, so nothing here can
    // be an encoded dot segment, query or fragment that `new URL` would reinterpret.
    segments.every((segment) => /^[\w.-]+$/u.test(segment) && segment !== "." && segment !== "..")
  );
}

/** Signing in through the Hobotnica for GitHub app lifts the per-user API rate limit to the app's. */
export const APP_SIGN_IN: SourceControlAppSignIn = {
  appName: "Hobotnica for GitHub",
  hosts: ["github.com"],
  revokeUrl: "https://github.com/settings/apps/authorizations",
};

export const settings = Schema.Struct(hostCredentialSettingsFields);
export type GitHubSettings = typeof settings.Type;

export const definition = defineSourceControl({
  kind: KIND,
  label: "GitHub",
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  publicHost: "github.com",
  changeRequestUrl: ({ host, repository, number, remoteUrl, webUrl }) => {
    if (!Number.isSafeInteger(number) || number < 1) return null;
    if (webUrl) return changeRequestUrlBelow(webUrl, `pull/${number}`);
    if (!isRepositoryPath(repository)) return null;
    try {
      return new URL(`/${repository}/pull/${number}`, remoteWebOrigin(host, remoteUrl)).toString();
    } catch {
      return null;
    }
  },
  parseChangeRequestUrl: (url) => parseChangeRequestPath(url, CHANGE_REQUEST_PATH),
  // `/issues/` is too generic a path to believe from a host that is not GitHub's, unless a known
  // project's host vouches for it as a GitHub Enterprise Server.
  parseIssueUrl: (url, known) =>
    known || isGitHubHost(url.hostname) ? parseIssuePath(url, ISSUE_PATH) : null,
  changeRequestActions: new Set([
    "merge",
    "ready",
    "draft",
    "close",
    "reopen",
    "delete-branch",
    "update-branch",
    "enable-auto-merge",
    "disable-auto-merge",
    "revert",
    "approve-workflows",
  ] as const),
  changeRequestCloseCommand: /\bgh\s+(?:pr\s+(?:merge|close)|stack\s+merge)\b/u,
  // `new` is gh's alias for `create`.
  changeRequestCreateCommand: /\bgh\s+pr\s+(?:create|new)\b/u,
  // `*.ghe.com` is GitHub Enterprise Cloud with data residency, one subdomain per enterprise.
  recognizeRemote: ({ host, hostname }) =>
    isGitHubHost(hostname)
      ? {
          kind: KIND,
          name: hostname === "github.com" ? "GitHub" : "GitHub Self-Hosted",
          baseUrl: `https://${host}`,
        }
      : null,
  mediaUrl: gitHubMediaUrl,
  settings,
});
