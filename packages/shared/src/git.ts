import type {
  BranchNamingOptions,
  VcsRef,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
} from "@hobotnica/contracts";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";

import { quoteGitPatchPath } from "./gitPatchPath.ts";
import { foldLatinDiacritics } from "./path.ts";

const diffHeaderUtf8 = new TextEncoder();

export function formatUnifiedDiffHeaderPath(path: string, alwaysQuote = false): string {
  const quoted = quoteGitPatchPath(path);
  // diff@9 decodes octal UTF-8 bytes in quotes and trims whitespace outside quotes.
  const escaped = quoted.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (character) =>
    Array.from(
      diffHeaderUtf8.encode(character),
      (byte) => "\\" + byte.toString(8).padStart(3, "0"),
    ).join(""),
  );
  return quoted === path && (alwaysQuote || escaped !== path || path.trim() !== path)
    ? '"' + escaped + '"'
    : escaped;
}

export const WORKTREE_BRANCH_PREFIX = "t3";
const TEMP_WORKTREE_HEX_TOKEN = "[0-9a-f]{8}";
const TEMP_WORKTREE_UUID_V4_TOKEN =
  "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const TEMP_WORKTREE_BRANCH_PATTERN = new RegExp(
  `^(?:${WORKTREE_BRANCH_PREFIX}[-/]${TEMP_WORKTREE_HEX_TOKEN}|hobotnica(?:[-/]${TEMP_WORKTREE_HEX_TOKEN}|\\/${TEMP_WORKTREE_UUID_V4_TOKEN}))$`,
);

function trimEdgeChars(value: string, shouldTrim: (char: string) => boolean): string {
  let start = 0;
  let end = value.length;
  while (start < end && shouldTrim(value[start]!)) start += 1;
  while (end > start && shouldTrim(value[end - 1]!)) end -= 1;
  return value.slice(start, end);
}

function trimTrailingChars(value: string, chars: string): string {
  let end = value.length;
  while (end > 0 && chars.includes(value[end - 1]!)) end -= 1;
  return value.slice(0, end);
}

function sanitizeBranchFragment(raw: string): string {
  const normalized = trimEdgeChars(
    foldLatinDiacritics(raw).trim().toLowerCase().replace(/['"`]/g, ""),
    (char) => "./_-".includes(char) || /\s/.test(char),
  );

  const branchFragment = trimTrailingChars(
    trimEdgeChars(
      normalized
        .replace(/[^a-z0-9/_-]+/g, "-")
        .replace(/\/+/g, "/")
        .replace(/-+/g, "-"),
      (char) => "./_-".includes(char),
    ).slice(0, 64),
    "./_-",
  );

  return branchFragment.length > 0 ? branchFragment : "update";
}

export function formatGeneratedBranchName(raw: string, naming?: BranchNamingOptions): string {
  if (naming?.mode === "custom") return raw.trim();
  const branch = sanitizeBranchFragment(raw);
  if (naming?.mode !== "static") return branch;
  const prefix = naming.prefix
    .split("/")
    .map((part) =>
      part
        .replace(/[^a-zA-Z0-9_-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, ""),
    )
    .filter(Boolean)
    .join("/");
  return prefix ? `${prefix}/${branch}` : branch;
}

export function sanitizeFeatureBranchName(raw: string): string {
  const sanitized = sanitizeBranchFragment(raw);
  return sanitized.includes("/") ? sanitized : `feature/${sanitized}`;
}

// A remote name can itself contain slashes; the known remote name beats guessing at the first one.
function deriveLocalBranchNameFromRemoteRef(branchName: string, remoteName?: string): string {
  if (remoteName && branchName.startsWith(`${remoteName}/`)) {
    return branchName.slice(remoteName.length + 1);
  }
  const firstSeparatorIndex = branchName.indexOf("/");
  if (firstSeparatorIndex <= 0 || firstSeparatorIndex === branchName.length - 1) {
    return branchName;
  }
  return branchName.slice(firstSeparatorIndex + 1);
}

export function buildTemporaryWorktreeBranchName(
  randomHex: (byteLength: number) => string,
): string {
  const token = randomHex(4)
    .toLowerCase()
    .replace(/[^0-9a-f]/g, "")
    .slice(0, 8);
  return `${WORKTREE_BRANCH_PREFIX}/${token}`;
}

/** Flatten temporary t3/<hex> refs because an existing t3 branch blocks nested refs. */
export function flattenTemporaryWorktreeBranchName(refName: string): string {
  const normalized = refName.trim().toLowerCase();
  const tokenStart = normalized.search(/[-/]/) + 1;
  const token = normalized.slice(tokenStart, tokenStart + 8);
  return `${WORKTREE_BRANCH_PREFIX}-${token}`;
}

export function isTemporaryWorktreeBranch(refName: string): boolean {
  return TEMP_WORKTREE_BRANCH_PATTERN.test(refName.trim().toLowerCase());
}

const stripGitSuffix = (path: string) => path.replace(/\.git$/i, "");

function canonicalPathSegment(segment: string): string {
  try {
    // Lowercase before encoding: lowercasing the escape `%C3%84` never reaches the `Ä` it names.
    return encodeURIComponent(decodeURIComponent(segment).toLowerCase()).toLowerCase();
  } catch {
    return segment.toLowerCase();
  }
}

/**
 * A repository path in one lower-case spelling. Remotes, browsers and agents escape a name
 * differently (`a%20(b)`, `a%20%28b%29`, `a (b)`), and keys built from them are compared as text.
 */
export function canonicalRepositoryPath(path: string): string {
  return path.split("/").map(canonicalPathSegment).join("/");
}

function lowerCaseRemote(value: string, dropSuffix = stripGitSuffix): string {
  return dropSuffix(trimTrailingChars(value.trim(), "/")).toLowerCase();
}

/**
 * The host and repository path a remote names, lower case and without a port, or null for a
 * remote that names no host, such as a local path. Most hosts serve `name.git` as `name`, so the
 * path drops that suffix unless `keepGitSuffix` asks for the name as written.
 */
export function parseGitRemoteRepository(
  value: string,
  options?: { readonly keepGitSuffix?: boolean },
): { readonly host: string; readonly path: string } | null {
  const dropSuffix = options?.keepGitSuffix ? (path: string) => path : stripGitSuffix;
  const normalized = lowerCaseRemote(value, dropSuffix);

  if (/^(?:ssh|https?|git):\/\//i.test(normalized)) {
    try {
      // Apply suffix policy to the path: `.git` may sit before a query or fragment.
      const url = new URL(value.trim().toLowerCase());
      const repositorySegments = dropSuffix(trimTrailingChars(url.pathname, "/"))
        .split("/")
        .filter((segment) => segment.length > 0);
      if (url.hostname && repositorySegments.length > 1) {
        return { host: url.hostname, path: canonicalRepositoryPath(repositorySegments.join("/")) };
      }
    } catch {
      return null;
    }
  }

  // A userless one-letter prefix is a Windows drive, not an SCP host.
  const scpStyleHostAndPath = /^[a-z]:/i.test(normalized)
    ? null
    : /^(?:[a-zA-Z0-9._-]+@)?(\[[0-9a-f:.]+\]|[^@:/\\\s[\]]+):\/?([^/\s]+(?:\/[^/\s]+)+)$/i.exec(
        normalized,
      );
  const scpHost = scpStyleHostAndPath?.[1];
  const scpPath = scpStyleHostAndPath?.[2];
  if (!scpHost || !scpPath) return null;
  const path = canonicalRepositoryPath(scpPath);
  if (!scpHost.startsWith("[")) return { host: scpHost, path };
  try {
    // Spell an IPv6 host as the URL branch does, so `[::1]:a/b` and `ssh://[::1]/a/b` share a key.
    return { host: new URL(`ssh://${scpHost}`).hostname, path };
  } catch {
    return null;
  }
}

/**
 * `host/path` for a remote that names a host, otherwise the remote itself, lower case. A host that
 * spells repositories differently over SSH or treats `.git` literally has its source control registry's
 * `repositoryKeyFromRemote` rewrite this, so persisted keys come from that, not from here.
 */
export function normalizeGitRemoteUrl(value: string): string {
  const repository = parseGitRemoteRepository(value);
  if (repository !== null) return `${repository.host}/${repository.path}`;
  // The key is shown to clients and persisted, so a URL it cannot parse keeps only what names the
  // repository: no password, query or fragment, and a user only over SSH, where it is a login name.
  const remote = lowerCaseRemote(value);
  const url = /^([a-z][a-z0-9+.-]*):\/\/(?:([^/?#:@]*)(?::[^/?#]*)?@)?([^?#]*)/.exec(remote);
  if (url === null) return remote;
  const [, scheme = "", user = "", rest = ""] = url;
  return lowerCaseRemote(`${scheme}://${scheme === "ssh" && user ? `${user}@` : ""}${rest}`);
}

export function dedupeRemoteBranchesWithLocalMatches(
  refs: ReadonlyArray<VcsRef>,
): ReadonlyArray<VcsRef> {
  const localBranchNames = new Set(
    Arr.filterMap(refs, (refName) =>
      refName.isRemote ? Result.failVoid : Result.succeed(refName.name),
    ),
  );

  return refs.filter((refName) => {
    if (!refName.isRemote || refName.remoteName !== "origin") {
      return true;
    }

    const localBranchName = deriveLocalBranchNameFromRemoteRef(refName.name);
    return localBranchName.length === 0 || !localBranchNames.has(localBranchName);
  });
}

const EMPTY_GIT_STATUS_REMOTE: VcsStatusRemoteResult = {
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
  pr: null,
};

export function mergeGitStatusParts(
  local: VcsStatusLocalResult,
  remote: VcsStatusRemoteResult | null,
): VcsStatusResult {
  return {
    ...local,
    ...(remote ?? EMPTY_GIT_STATUS_REMOTE),
  };
}
