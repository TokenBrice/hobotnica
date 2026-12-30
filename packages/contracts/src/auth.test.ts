import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  EnvironmentAuthorizationError,
  LocalAuthCreateSessionRequest,
  LocalAuthSessionState,
} from "./auth.ts";

const decodeAuthorizationError = Schema.decodeUnknownSync(EnvironmentAuthorizationError);

describe("local owner auth", () => {
  it("decodes local auth session state and creation payloads", () => {
    const decodeState = Schema.decodeUnknownSync(LocalAuthSessionState);
    const decodeCreate = Schema.decodeUnknownSync(LocalAuthCreateSessionRequest);

    expect(decodeState({ authenticated: false, mode: "local" })).toEqual({
      authenticated: false,
      mode: "local",
    });
    expect(decodeCreate({ nonce: "single-use-nonce" })).toEqual({
      nonce: "single-use-nonce",
    });
    expect(decodeCreate({ token: "owner-token" })).toEqual({
      token: "owner-token",
    });
  });

  it("decodes authorization errors from older servers that name a scope", () => {
    const error = decodeAuthorizationError({
      _tag: "EnvironmentAuthorizationError",
      message: "This action requires the providers:manage scope.",
      requiredScope: "orchestration:operate",
      requiredPermission: "providers:manage",
    });
    expect(error.message).toBe("This action requires the providers:manage scope.");
  });
});
