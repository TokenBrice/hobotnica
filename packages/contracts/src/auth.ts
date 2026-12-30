import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ServerAuthPolicy = Schema.Literals([
  "desktop-managed-local",
  "loopback-browser",
  "remote-reachable",
  "unsafe-no-auth",
]);
export type ServerAuthPolicy = typeof ServerAuthPolicy.Type;

export const ServerAuthBootstrapMethod = Schema.Literals(["desktop-bootstrap", "one-time-token"]);
export type ServerAuthBootstrapMethod = typeof ServerAuthBootstrapMethod.Type;

export const ServerAuthSessionMethod = Schema.Literals([
  "browser-session-cookie",
  "bearer-access-token",
  "dpop-access-token",
]);
export type ServerAuthSessionMethod = typeof ServerAuthSessionMethod.Type;

export const ServerAuthDescriptor = Schema.Struct({
  policy: ServerAuthPolicy,
  bootstrapMethods: Schema.Array(ServerAuthBootstrapMethod),
  sessionMethods: Schema.Array(ServerAuthSessionMethod),
  sessionCookieName: TrimmedNonEmptyString,
  /** Kept for the wire shape. This server never sends it, because every session is the owner. */
  serverUpdateScope: Schema.optionalKey(Schema.Literal("environment:maintain")),
});
export type ServerAuthDescriptor = typeof ServerAuthDescriptor.Type;

export const LocalAuthSessionState = Schema.Struct({
  authenticated: Schema.Boolean,
  mode: Schema.Literal("local"),
  environmentId: Schema.optionalKey(EnvironmentId),
});
export type LocalAuthSessionState = typeof LocalAuthSessionState.Type;

export const LocalAuthCreateSessionRequest = Schema.Struct({
  nonce: Schema.optionalKey(TrimmedNonEmptyString),
  token: Schema.optionalKey(TrimmedNonEmptyString),
});
export type LocalAuthCreateSessionRequest = typeof LocalAuthCreateSessionRequest.Type;

export const LocalAuthCreateSessionResult = Schema.Struct({
  authenticated: Schema.Literal(true),
  mode: Schema.Literal("local"),
  environmentId: Schema.optionalKey(EnvironmentId),
});
export type LocalAuthCreateSessionResult = typeof LocalAuthCreateSessionResult.Type;

export const LocalAuthDeleteSessionResult = Schema.Struct({
  authenticated: Schema.Literal(false),
  mode: Schema.Literal("local"),
  environmentId: Schema.optionalKey(EnvironmentId),
});
export type LocalAuthDeleteSessionResult = typeof LocalAuthDeleteSessionResult.Type;

export const AuthMcpClientAccess = Schema.Literals([
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type AuthMcpClientAccess = typeof AuthMcpClientAccess.Type;

/** The caller is authenticated but is not a local owner session. */
export class EnvironmentAuthorizationError extends Schema.TaggedError<EnvironmentAuthorizationError>()(
  "EnvironmentAuthorizationError",
  {
    message: Schema.String,
    /**
     * Named a scope on older servers; this server never sends it. Dropping it also reorders the
     * keys of `WireEnvironmentHttpError` in the generated cockpit types.
     */
    requiredPermission: Schema.optionalKey(Schema.String),
  },
) {}
