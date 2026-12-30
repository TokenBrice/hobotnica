import { redactProviderFailureText } from "@hobotnica/provider-core/server/failure";

const ACP_STDERR_TAIL_MAX_CHARS = 4_096;

const PAIRING_URL_PATTERN = /https?:\/\/[^\s]*\/pair#[^\s]*/gi;
const SIGN_IN_URL_PATTERN = /https?:\/\/accounts\.google\.com[^\s]*/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._\-+=/]+/gi;
const BASIC_AUTH_PATTERN = /\bAuthorization:\s*Basic\s+\S+/gi;
const API_KEY_HEADER_PATTERN = /\bx-api-key:\s*\S+/gi;
const SECRET_TOKEN_PATTERN =
  /\b(?:sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}|ghp_[A-Za-z0-9]+|xox[a-zA-Z]-[A-Za-z0-9-]+)\b/g;

export function appendAcpStderrTail(current: string, chunk: string): string {
  const next = `${current}${chunk}`;
  if (next.length <= ACP_STDERR_TAIL_MAX_CHARS) return next;
  const tail = next.slice(-ACP_STDERR_TAIL_MAX_CHARS);
  // A cut line could start mid-secret, and a secret's suffix no longer matches its literal.
  const lineStart = tail.indexOf("\n");
  return lineStart === -1 ? tail : tail.slice(lineStart + 1);
}

const ACP_STDERR_LOG_LINE_MAX_CHARS = 4_096;
// A line this long without a newline is dropped rather than split mid-secret.
const ACP_STDERR_PENDING_MAX_CHARS = 65_536;

export interface AcpStderrLineState {
  readonly pending: string;
  /** Set while the rest of an oversized line is skipped up to its newline. */
  readonly discarding: boolean;
}

export const INITIAL_ACP_STDERR_LINE_STATE: AcpStderrLineState = { pending: "", discarding: false };

/** Splits stderr into complete lines, keeping an unterminated tail for the next chunk. */
export function takeAcpStderrLines(
  state: AcpStderrLineState,
  chunk: string,
): { readonly lines: ReadonlyArray<string>; readonly state: AcpStderrLineState } {
  let text = chunk;
  if (state.discarding) {
    const newline = text.indexOf("\n");
    if (newline === -1) return { lines: [], state };
    text = text.slice(newline + 1);
  }
  const parts = `${state.discarding ? "" : state.pending}${text}`.split(/\r?\n/);
  const rest = parts.pop() ?? "";
  const overflow = rest.length > ACP_STDERR_PENDING_MAX_CHARS;
  return {
    lines: parts.filter((line) => line.trim().length > 0),
    state: { pending: overflow ? "" : rest, discarding: overflow },
  };
}

// Key shapes and query parameters outside a full URL, which the shared failure redaction misses.
const PROVIDER_KEY_PATTERN = /\b(?:xai-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{30,})\b/g;
const SECRET_QUERY_PATTERN =
  /([?&](?:key|sig|signature|[\w-]*(?:token|api[_-]?key|secret|password)))=[^&#\s"']+/giu;

/**
 * One stderr line for the native log, sanitized before it is cut to length: literal secrets, home
 * paths, credential URLs and query strings, secret JSON and `key=value` fields, and known token
 * shapes.
 */
export function sanitizeAcpStderrLogLine(
  line: string,
  homeDirectory: string,
  environment: NodeJS.ProcessEnv,
  sensitiveValues: ReadonlyArray<string> = [],
): string {
  const literal = sanitizeAcpStderrExcerpt(line, homeDirectory, environment, sensitiveValues);
  return redactProviderFailureText(literal)
    .replace(PROVIDER_KEY_PATTERN, "[REDACTED]")
    .replace(SECRET_QUERY_PATTERN, "$1=[REDACTED]")
    .slice(0, ACP_STDERR_LOG_LINE_MAX_CHARS);
}

// Shorter values would redact ordinary words; the token patterns below still cover them.
const MIN_SENSITIVE_VALUE_LENGTH = 8;

export function sanitizeAcpStderrExcerpt(
  text: string,
  homeDirectory: string,
  environment: NodeJS.ProcessEnv,
  sensitiveValues: ReadonlyArray<string> = [],
): string {
  let result = text.replaceAll("\0", "");
  // Agents also echo a secret inside URLs and JSON. Longest first, so a secret containing another
  // is never left half redacted.
  const secrets = [
    ...new Set(
      sensitiveValues
        .map((value) => value.trim())
        .flatMap((value) =>
          value.length < MIN_SENSITIVE_VALUE_LENGTH
            ? []
            : [
                value,
                JSON.stringify(value).slice(1, -1),
                ...(value.isWellFormed() ? [encodeURIComponent(value)] : []),
              ],
        ),
    ),
  ].toSorted((left, right) => right.length - left.length);
  for (const secret of secrets) {
    result = result.split(secret).join("[redacted]");
  }
  const homes = [environment.HOME, environment.USERPROFILE, homeDirectory].filter(
    (value): value is string => typeof value === "string" && value.length > 1,
  );
  for (const home of new Set(homes)) {
    result = result.split(home).join("~");
  }
  result = result
    .replace(PAIRING_URL_PATTERN, "[pairing-url]")
    .replace(SIGN_IN_URL_PATTERN, "[sign-in-url]")
    .replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]")
    .replace(BASIC_AUTH_PATTERN, "Authorization: Basic [redacted]")
    .replace(API_KEY_HEADER_PATTERN, "x-api-key: [redacted]")
    .replace(SECRET_TOKEN_PATTERN, "[redacted]");
  return result.trim();
}

const LITERAL_REDACTION = "[redacted]";

/**
 * Redacts configured secrets of any length. The stderr excerpt keeps short ones, since they can
 * match ordinary words in a long log, but a sign-in or prompt error can echo a PIN.
 */
export const redactLiteralSecrets = (text: string, secrets: ReadonlyArray<string>): string =>
  [
    ...new Set(
      secrets.flatMap((rawSecret) => {
        const secret = rawSecret.trim();
        return secret.length === 0
          ? []
          : [
              secret,
              JSON.stringify(secret).slice(1, -1),
              ...(secret.isWellFormed() ? [encodeURIComponent(secret)] : []),
            ];
      }),
    ),
  ]
    .toSorted((left, right) => right.length - left.length)
    .reduce(
      (result, secret) =>
        result
          .split(LITERAL_REDACTION)
          .map((part) => part.split(secret).join(LITERAL_REDACTION))
          .join(LITERAL_REDACTION),
      text,
    );
