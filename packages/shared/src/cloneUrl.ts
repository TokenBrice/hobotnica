type CloneProtocol = "ssh" | "https";

const SCP_LIKE_URL = /^(?:[^@/\s]+@)?(\[[^\]@/\s]+\]|[^:/\s[\]]+):(?!\/)(.+)$/;
// Userinfo may contain `@`; the last one before the first slash separates the host.
const SSH_URL = /^ssh:\/\/(?:[^/\s]*@)?(\[[^\]@/\s]+\]|[^@:/\s]+)(:\d+)?\/(.+)$/;
const HTTPS_URL = /^https?:\/\/(?:[^/\s]*@)?(\[[^\]@/\s]+\]|[^@:/\s]+)(:\d+)?\/(.+)$/;

function parseCloneUrl(url: string): {
  protocol: CloneProtocol;
  host: string;
  path: string;
  customPort: boolean;
  scp: boolean;
} | null {
  const trimmed = url.trim();
  const ssh = SSH_URL.exec(trimmed);
  if (ssh)
    return { protocol: "ssh", host: ssh[1]!, path: ssh[3]!, customPort: !!ssh[2], scp: false };
  const https = HTTPS_URL.exec(trimmed);
  if (https)
    return {
      protocol: "https",
      host: https[1]!,
      path: https[3]!,
      customPort: !!https[2],
      scp: false,
    };
  // Reject Windows drive paths (`C:\work\repo.git`, `C:foo/bar`) before SCP-like matching.
  if (/^[A-Za-z]:/.test(trimmed)) return null;
  const scp = SCP_LIKE_URL.exec(trimmed);
  if (scp) return { protocol: "ssh", host: scp[1]!, path: scp[2]!, customPort: false, scp: true };
  return null;
}

/**
 * Drops what an HTTP(S) remote can carry as a login: userinfo and the query. SSH URLs keep
 * their user, which is part of the address.
 */
export function withoutRemoteUrlCredentials(url: string): string {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return url;
  return trimmed.replace(/^(https?:\/\/)[^/?#]*@/i, "$1").replace(/\?[^#]*/, "");
}

export function cloneUrlProtocol(url: string): CloneProtocol | null {
  return parseCloneUrl(url)?.protocol ?? null;
}

/**
 * Rewrites a clone URL to the other protocol, because the target machine may
 * only have SSH keys or only an HTTPS credential helper. Returns null when the
 * URL cannot be rewritten safely, such as a custom port.
 */
export function cloneUrlForProtocol(url: string, protocol: CloneProtocol): string | null {
  const parsed = parseCloneUrl(url);
  if (!parsed) return null;
  if (parsed.protocol === protocol) return url.trim();
  if (parsed.customPort) return null;
  // Azure's transports use different hosts and put the repository marker in
  // different positions; changing only the scheme produces an invalid clone URL.
  if (parsed.protocol === "ssh" && parsed.host.toLowerCase() === "ssh.dev.azure.com") {
    const azure = /^v3\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)$/.exec(parsed.path);
    return azure ? `https://dev.azure.com/${azure[1]}/${azure[2]}/_git/${azure[3]}` : null;
  }
  if (parsed.protocol === "https" && parsed.host.toLowerCase() === "dev.azure.com") {
    const azure = /^([^/?#]+)\/([^/?#]+)\/_git\/([^/?#]+)$/.exec(parsed.path);
    return azure ? `git@ssh.dev.azure.com:v3/${azure[1]}/${azure[2]}/${azure[3]}` : null;
  }
  // Bitbucket Cloud serves SSH only from `ssh.bitbucket.org` and HTTPS only from `bitbucket.org`.
  const host = /^(?:(?:alt)?ssh\.)?bitbucket\.org$/i.test(parsed.host)
    ? protocol === "ssh"
      ? "ssh.bitbucket.org"
      : "bitbucket.org"
    : parsed.host;
  // SCP paths are literal; URI paths use percent escapes.
  try {
    if (protocol === "ssh") {
      const path = parsed.path.replace(/[?#].*$/, "");
      return path.length > 0 ? `git@${host}:${decodeURIComponent(path)}` : null;
    }
    const path = parsed.scp
      ? parsed.path.split("/").map(encodeURIComponent).join("/")
      : parsed.path.replaceAll("#", "%23").replaceAll("?", "%3F");
    return `https://${host}/${path}`;
  } catch {
    return null;
  }
}
