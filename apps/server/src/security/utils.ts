import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Mac from "effect/crypto/Mac";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

export const SESSION_COOKIE_NAME = "hobotnica_session";

export function sessionCookieName(port?: number): string {
  return port !== undefined && Number.isInteger(port) && port >= 1 && port <= 65535
    ? `${SESSION_COOKIE_NAME}_${port}`
    : SESSION_COOKIE_NAME;
}

function isSessionCookieName(name: string): boolean {
  if (name === SESSION_COOKIE_NAME) return true;
  if (!name.startsWith(`${SESSION_COOKIE_NAME}_`)) return false;
  const suffix = name.slice(SESSION_COOKIE_NAME.length + 1);
  if (!/^\d+$/.test(suffix)) return false;
  const port = Number(suffix);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function hasAnySessionCookie(
  request: Pick<HttpServerRequest.HttpServerRequest, "headers"> & {
    readonly cookies?: Readonly<Record<string, string>>;
  },
): boolean {
  if (request.cookies !== undefined) {
    for (const [name, value] of Object.entries(request.cookies)) {
      if (isSessionCookieName(name) && value.length > 0) return true;
    }
  }
  const header = request.headers.cookie;
  if (!header) return false;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (isSessionCookieName(name) && value.length > 0) return true;
  }
  return false;
}

const textEncoder = new TextEncoder();

export function base64UrlEncode(input: string | Uint8Array): string {
  return typeof input === "string"
    ? Base64Url.encode(textEncoder.encode(input))
    : Base64Url.encode(input);
}

export function base64UrlDecodeUtf8(input: string): string {
  return Result.getOrThrow(Base64Url.decodeString(input));
}

export function timingSafeEqualStrings(left: string, right: string): boolean {
  const leftBytes = textEncoder.encode(left);
  const rightBytes = textEncoder.encode(right);
  return (
    leftBytes.byteLength === rightBytes.byteLength && Mac.timingSafeEqual(leftBytes, rightBytes)
  );
}

export function parseBearerToken(
  request: Pick<HttpServerRequest.HttpServerRequest, "headers">,
): string | undefined {
  const authorization = request.headers.authorization;
  if (!authorization) return undefined;
  const separator = authorization.indexOf(" ");
  if (separator <= 0) return undefined;
  const scheme = authorization.slice(0, separator);
  if (scheme.toLowerCase() !== "bearer") return undefined;
  const token = authorization.slice(separator + 1).trim();
  return token.length > 0 ? token : undefined;
}

function parseCookieHeader(header: string | undefined, cookieName: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    if (name !== cookieName) continue;
    const rawValue = part.slice(separator + 1).trim();
    if (rawValue.length === 0) return undefined;
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return undefined;
}

export function readSessionCookie(
  request: Pick<HttpServerRequest.HttpServerRequest, "headers"> & {
    readonly cookies?: Readonly<Record<string, string>>;
  },
  cookieName: string = SESSION_COOKIE_NAME,
): string | undefined {
  const parsed = request.cookies?.[cookieName];
  if (typeof parsed === "string" && parsed.length > 0) {
    return parsed;
  }
  return parseCookieHeader(request.headers.cookie, cookieName);
}

export function formatLaunchUrl(baseUrl: string, nonce: string): string {
  const url = new URL(baseUrl);
  url.searchParams.delete("nonce");
  url.searchParams.delete("token");
  url.hash = new URLSearchParams([["nonce", nonce]]).toString();
  return url.toString();
}
