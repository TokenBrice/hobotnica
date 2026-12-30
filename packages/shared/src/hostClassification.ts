export const normalizeHostname = (host: string): string =>
  host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/u, "");

const IPV4_OCTET = /^(?:0|[1-9]\d{0,2})$/;
const IPV4_MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

const parseIpv4Address = (host: string): readonly number[] | null => {
  const rawParts = normalizeHostname(host).split(".");
  if (rawParts.length !== 4) return null;
  const parts: number[] = [];
  for (const rawPart of rawParts) {
    if (!IPV4_OCTET.test(rawPart)) return null;
    const value = Number(rawPart);
    if (value > 255) return null;
    parts.push(value);
  }
  return parts;
};

const parseIpv4MappedIpv6 = (normalized: string): readonly number[] | null => {
  if (!normalized.startsWith("::ffff:")) return null;
  const dotted = parseIpv4Address(normalized.slice("::ffff:".length));
  if (dotted !== null) return dotted;
  const hex = IPV4_MAPPED_HEX.exec(normalized);
  if (!hex) return null;
  const hi = Number.parseInt(hex[1]!, 16);
  const lo = Number.parseInt(hex[2]!, 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
};

const STRICT_LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "::1"]);

/** Strict URL loopback host check (`localhost`, `127.0.0.1`, `::1`, or `[::1]`). */
export const isLoopbackHostname = (hostname: string): boolean => {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return STRICT_LOOPBACK_HOSTNAMES.has(normalized);
};

/** Loopback IP literal check (`127.0.0.0/8`, `::1`, and IPv4-mapped `::ffff:127.0.0.0/8`). */
export const isLoopbackIpAddress = (host: string): boolean => {
  const normalized = normalizeHostname(host);
  if (normalized === "::1") return true;
  const ipv4 = parseIpv4Address(normalized) ?? parseIpv4MappedIpv6(normalized);
  return ipv4?.[0] === 127;
};

export const isLocalLoopbackHost = (host: string): boolean => {
  const normalized = normalizeHostname(host);
  if (normalized === "localhost") return true;
  return isLoopbackIpAddress(normalized);
};

export function isValidLoopbackSttBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.port === "0" ||
      /[?#\\\p{Cc}]/u.test(value)
    )
      return false;
    // URL normalizes short, octal and integer IPv4 forms. Require the literal host too.
    const host = /^https?:\/\/(\[::1\]|localhost|127(?:\.\d{1,3}){3})(?::\d+)?(?:\/|$)/i.exec(
      value,
    )?.[1];
    return host?.toLowerCase() === url.hostname;
  } catch {
    return false;
  }
}

export const isWildcardHost = (host: string | undefined): boolean =>
  host === "0.0.0.0" || host === "::" || host === "[::]";

/** An unset, loopback, or wildcard bind host shares the port that `localhost` clients reach. */
export const listensOnLoopback = (host: string | undefined): boolean =>
  host === undefined || host === "" || isWildcardHost(host) || isLocalLoopbackHost(host);

export const formatHostForUrl = (host: string): string =>
  host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

/** Pure classifier for Linux `/proc/sys/kernel/osrelease` or `os.release()` strings under WSL. */
export const isWslKernelRelease = (release: string): boolean => /microsoft|wsl/i.test(release);
