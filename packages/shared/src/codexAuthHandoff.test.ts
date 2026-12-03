import { describe, expect, it } from "vite-plus/test";
import { codexCallbackUrl } from "./codexAuthHandoff.ts";

describe("pasted Codex callback", () => {
  const redirectUri = "http://127.0.0.1:54213/auth/callback";
  const state = "a".repeat(43);
  const callbackUrl = `${redirectUri}?state=${state}&code=one-time-code&client_id=oaiapp_test`;
  const copied = callbackUrl.slice("http://".length);

  it("accepts a callback copied without its scheme", () => {
    expect(codexCallbackUrl(copied, redirectUri, state).toString()).toBe(callbackUrl);
  });
  it("accepts leading whitespace with or without a scheme", () => {
    expect(codexCallbackUrl(` \t\n${callbackUrl}`, redirectUri, state).toString()).toBe(
      callbackUrl,
    );
    expect(codexCallbackUrl(` \t\n${copied}`, redirectUri, state).toString()).toBe(callbackUrl);
  });
  it("still rejects a scheme-less callback for another address or sign-in", () => {
    expect(() =>
      codexCallbackUrl(copied.replace("127.0.0.1", "localhost"), redirectUri, state),
    ).toThrow();
    expect(() => codexCallbackUrl(copied.replace("54213", "54214"), redirectUri, state)).toThrow();
    expect(() => codexCallbackUrl(`${copied}&state=another`, redirectUri, state)).toThrow();
  });
});
