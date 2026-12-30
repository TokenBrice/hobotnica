import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AcpRegistryProbeAuthMethod,
  AcpRegistryProbeResult,
  AcpRegistryUrlAuthAction,
} from "./acpRegistry.ts";
import { ProviderAuthState } from "./providerSetup.ts";

const decodeState = Schema.decodeUnknownSync(ProviderAuthState);
const encodeState = Schema.encodeSync(ProviderAuthState);
const isRegistryIcon = Schema.is(AcpRegistryProbeResult.fields.icon);

describe("provider auth state", () => {
  it.each([
    ["t3", "hobotnica"],
    ["hobotnica", "hobotnica"],
    ["provider", "provider"],
  ])("decodes credential owner %s and encodes it as %s", (credentialOwner, canonicalOwner) => {
    const state = decodeState({
      instanceId: "cursor",
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      credentialOwner,
    });
    expect(state.credentialOwner).toBe(canonicalOwner);
    expect(encodeState(state)).toMatchObject({
      credentialOwner: canonicalOwner,
    });
  });

  it("drops auth variants from newer servers instead of rejecting the state", () => {
    const method = { id: "browser", name: "Browser", description: null, type: "agent" };
    expect(
      decodeState({
        instanceId: "cursor",
        phase: "waiting",
        flowId: null,
        authorizationUrl: null,
        expiresAt: null,
        message: null,
        methods: [method, { ...method, id: "passkey", type: "passkey" }],
        interaction: { type: "passkey", id: "passkey" },
        credentialOwner: "keychain",
      }),
    ).toEqual({
      instanceId: "cursor",
      phase: "waiting",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [method],
    });
  });

  it("refuses sign-in URLs that are not web pages", () => {
    const state = {
      instanceId: "cursor",
      phase: "waiting",
      flowId: "flow",
      authorizationUrl: null,
      expiresAt: null,
      message: null,
    };
    const script = "javascript:alert(document.domain)";
    expect(
      decodeState({
        ...state,
        interaction: { type: "browser", id: "b", url: script, requiresConsent: true },
      }),
    ).toEqual(state);
    expect(
      decodeState({
        ...state,
        interaction: { type: "deviceCode", id: "d", url: script, userCode: "ABCD" },
      }),
    ).toEqual(state);
    expect(() => decodeState({ ...state, authorizationUrl: script })).toThrow();
    expect(
      decodeState({ ...state, authorizationUrl: "https://cursor.com/login" }).authorizationUrl,
    ).toBe("https://cursor.com/login");
  });
});

describe("agent registry links", () => {
  const isAction = Schema.is(AcpRegistryUrlAuthAction);
  const isMethod = Schema.is(AcpRegistryProbeAuthMethod);
  const action = (url: string) => ({ elicitationId: "login", url, message: "Sign in" });
  const method = (link: string) => ({
    id: "key",
    name: "API key",
    description: null,
    type: "env_var",
    link,
  });

  it("only open web pages", () => {
    const page = "https://example.com/login?state=1";
    expect(isAction(action(page))).toBe(true);
    expect(isMethod(method(page))).toBe(true);
    for (const url of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "https://",
      "http://example.com\r\nX-Injected: 1",
      `https://example.com/${"a".repeat(2_048)}`,
    ]) {
      expect(isAction(action(url))).toBe(false);
      expect(isMethod(method(url))).toBe(false);
    }
  });

  it("leave agent icons free to be inline images", () => {
    expect(isRegistryIcon("data:image/svg+xml,<svg/>")).toBe(true);
  });
});
