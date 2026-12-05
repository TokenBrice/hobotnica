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

// Shorter values would redact ordinary words; the token patterns below still cover them.
const MIN_SENSITIVE_VALUE_LENGTH = 8;

export function sanitizeAcpStderrExcerpt(
  text: string,
  homeDirectory: string,
  environment: NodeJS.ProcessEnv = process.env,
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
