import type {
  WireOrchestrationV2AppThread,
  WireThreadLinkedPullRequest,
  WireThreadPullRequestKey,
  WireThreadPullRequestLink,
} from "@hobotnica/contracts/cockpitWireTypes";

type ThreadPullRequestKeySource = WireThreadPullRequestKey & {
  readonly authority?: string;
  readonly url?: string;
};

interface ParsedChangeRequestUrl {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly authority?: string;
}

const GITCAFE_HOSTS = new Set(["git.cafe", "staging.git.cafe"]);
const GITCAFE_CHANGE_REQUEST_PATH = /^\/([^/]+\/[^/]+)\/pulls?\/(\d+)(?:\/|$)/u;
const TANSTACK_SOURCE_HOST = "source.tanstack.com";
const TANSTACK_CHANGE_REQUEST_PATH = /^\/(?:@|%40)?([^/@%]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/u;
const CURSOR_ORIGIN_GIT_HOST = "origin.cursor.com";
const CURSOR_ORIGIN_CHANGE_REQUEST_PATH = /^\/codebase\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/u;
const AZURE_CHANGE_REQUEST_PATH = /^\/((?:[^/]+\/)*_git\/[^/]+)\/pullrequest\/(\d+)(?:\/|$)/u;
const GITHUB_CHANGE_REQUEST_PATH = /^\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/u;
const GITLAB_CHANGE_REQUEST_PATH = /^\/([^/]+(?:\/[^/]+)+)\/-\/merge_requests\/(\d+)(?:\/|$)/u;
const FORGEJO_CHANGE_REQUEST_PATH = /^\/([^/]+(?:\/[^/]+)+)\/pulls\/(\d+)(?:\/|$)/u;
const BITBUCKET_CHANGE_REQUEST_PATH = /^\/([^/]+\/[^/]+)\/pull-requests\/(\d+)(?:\/|$)/u;

const GITLAB_ALT_SSH_HOST_KEY = /^altssh\.gitlab\.com\/(.+)$/u;
const BITBUCKET_CLOUD_SSH_HOST_KEY = /^(?:alt)?ssh\.bitbucket\.org\/([^/]+\/[^/]+)$/u;

function canonicalPathSegment(segment: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(segment).toLowerCase()).toLowerCase();
  } catch {
    return segment.toLowerCase();
  }
}

function canonicalRepositoryPath(path: string): string {
  return path.split("/").map(canonicalPathSegment).join("/");
}

function canonicalKeyPath(key: string): string {
  const slash = key.indexOf("/");
  return slash < 0
    ? key
    : `${key.slice(0, slash)}/${canonicalRepositoryPath(key.slice(slash + 1))}`;
}

function isBitbucketHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "bitbucket.org" ||
    host.endsWith(".bitbucket.org") ||
    host.split(".").includes("bitbucket")
  );
}

function parseChangeRequestPath(url: URL, route: RegExp): ParsedChangeRequestUrl | null {
  const match = route.exec(url.pathname);
  const repository = match?.[1];
  const number = Number(match?.[2]);
  return repository && Number.isSafeInteger(number) && number > 0
    ? {
        host: url.hostname.toLowerCase(),
        repository: canonicalRepositoryPath(repository),
        number,
      }
    : null;
}

// Mirrors builtInSourceControlDefinitions claim order without pulling Effect into the cockpit bundle.
function parseChangeRequestUrl(value: string): ParsedChangeRequestUrl | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const hostname = url.hostname.toLowerCase();

  if (GITCAFE_HOSTS.has(hostname)) {
    const link = parseChangeRequestPath(url, GITCAFE_CHANGE_REQUEST_PATH);
    if (link !== null) return link;
  }

  if (hostname === TANSTACK_SOURCE_HOST) {
    const link = parseChangeRequestPath(url, TANSTACK_CHANGE_REQUEST_PATH);
    if (link !== null) return link;
  }

  if (hostname === "cursor.com" || hostname === "www.cursor.com") {
    const match = CURSOR_ORIGIN_CHANGE_REQUEST_PATH.exec(url.pathname);
    const repository = match?.[1];
    const number = Number(match?.[2]);
    if (repository && Number.isSafeInteger(number) && number > 0) {
      return {
        host: CURSOR_ORIGIN_GIT_HOST,
        repository: repository.toLowerCase(),
        number,
      };
    }
  }

  const azureLink = parseChangeRequestPath(url, AZURE_CHANGE_REQUEST_PATH);
  if (azureLink !== null) {
    return url.port === "" ? azureLink : { ...azureLink, authority: url.host.toLowerCase() };
  }

  const githubLink = parseChangeRequestPath(url, GITHUB_CHANGE_REQUEST_PATH);
  if (githubLink !== null) return githubLink;

  const gitlabLink = parseChangeRequestPath(url, GITLAB_CHANGE_REQUEST_PATH);
  if (gitlabLink !== null) return gitlabLink;

  const forgejoLink = parseChangeRequestPath(url, FORGEJO_CHANGE_REQUEST_PATH);
  if (forgejoLink !== null) {
    return { ...forgejoLink, authority: url.host.toLowerCase() };
  }

  if (isBitbucketHost(hostname)) {
    const bitbucketLink = parseChangeRequestPath(url, BITBUCKET_CHANGE_REQUEST_PATH);
    if (bitbucketLink !== null) return bitbucketLink;
  }

  return null;
}

function findCanonicalRepositoryKey(written: string): string | null {
  const key = canonicalKeyPath(written);

  const gitlabRepo = GITLAB_ALT_SSH_HOST_KEY.exec(key)?.[1];
  if (gitlabRepo !== undefined) return `gitlab.com/${gitlabRepo}`;

  const slash = key.indexOf("/");
  if (slash > 0 && key.slice(0, slash) === TANSTACK_SOURCE_HOST) {
    return `${TANSTACK_SOURCE_HOST}/${key.slice(slash + 1).replace(/^(?:@|%40)/iu, "")}`;
  }

  const bitbucketRepo = BITBUCKET_CLOUD_SSH_HOST_KEY.exec(key)?.[1];
  if (bitbucketRepo !== undefined) return `bitbucket.org/${bitbucketRepo}`;

  const azureCanonical = key
    .replace(
      /^(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)\/v3\/([^/]+)\/([^/]+)\/([^/]+)$/u,
      "dev.azure.com/$1/$2/_git/$3",
    )
    .replace(
      /^([^.]+)\.visualstudio\.com\/(?:defaultcollection\/)?([^/]+)\/_git\/([^/]+)$/u,
      "dev.azure.com/$1/$2/_git/$3",
    );
  if (azureCanonical.startsWith("dev.azure.com/")) return azureCanonical;

  return null;
}

function canonicalRepositoryKey(written: string): string {
  return findCanonicalRepositoryKey(written) ?? canonicalKeyPath(written);
}

export function normalizeThreadPullRequestKey(
  key: ThreadPullRequestKeySource,
): WireThreadPullRequestKey {
  const parsed = key.url === undefined ? null : parseChangeRequestUrl(key.url);
  const authority =
    key.authority ??
    (parsed?.repository === canonicalRepositoryPath(key.repository.trim()) &&
    parsed.number === key.number
      ? parsed.authority
      : undefined);
  const canonical = canonicalRepositoryKey(
    `${(authority ?? key.host).trim().toLowerCase()}/${key.repository.trim().toLowerCase()}`,
  );
  const separator = canonical.indexOf("/");
  return {
    host: canonical.slice(0, separator),
    repository: canonical.slice(separator + 1),
    number: key.number,
  };
}

export function legacyThreadPullRequestKey(
  linked: Pick<WireThreadLinkedPullRequest, "repository" | "number" | "url">,
  fallbackHost?: string,
): WireThreadPullRequestKey {
  const parsed = parseChangeRequestUrl(linked.url);
  if (parsed !== null && parsed.number === linked.number) {
    if (
      parsed.authority !== undefined ||
      findCanonicalRepositoryKey(`${parsed.host}/${parsed.repository}`) !== null
    ) {
      return normalizeThreadPullRequestKey(parsed);
    }
  }
  let host = fallbackHost;
  if (host === undefined) {
    try {
      host = new URL(linked.url).hostname;
    } catch {
      host = "unknown";
    }
  }
  return {
    host: host.trim().toLowerCase() || "unknown",
    repository: linked.repository.trim().toLowerCase(),
    number: linked.number,
  };
}

export function threadPullRequestKeyOf(key: ThreadPullRequestKeySource): string {
  const normalized = normalizeThreadPullRequestKey(key);
  return `${normalized.host}/${normalized.repository}#${normalized.number}`;
}

export function threadPullRequestKeysEqual(
  left: ThreadPullRequestKeySource,
  right: ThreadPullRequestKeySource,
): boolean {
  return threadPullRequestKeyOf(left) === threadPullRequestKeyOf(right);
}

export function threadPullRequestsOf(thread: {
  readonly pullRequests?: ReadonlyArray<WireThreadPullRequestLink> | undefined;
  readonly linkedPullRequest?: WireThreadLinkedPullRequest | null | undefined;
}): ReadonlyArray<WireThreadPullRequestLink> {
  if (thread.pullRequests !== undefined) return thread.pullRequests;
  const linked = thread.linkedPullRequest;
  return linked == null
    ? []
    : [
        {
          ...legacyThreadPullRequestKey(linked),
          url: linked.url,
          source: "manual",
          linkedAt: "1970-01-01T00:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ];
}

export function applyThreadPullRequestLinkUpdate(
  thread: WireOrchestrationV2AppThread,
  updated: WireThreadPullRequestLink,
): WireOrchestrationV2AppThread {
  return {
    ...thread,
    pullRequests: threadPullRequestsOf(thread).map((link) =>
      threadPullRequestKeysEqual(link, updated) ? updated : link,
    ),
  };
}
