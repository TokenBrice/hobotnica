import { describe, expect, it } from "vite-plus/test";
import { providerAuthReturnUrl } from "./providerAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  it.each(["hobotnica", "hobotnica-dev"])(
    "returns to %s Welcome and the selected settings instance",
    (scheme) => {
      expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
        `${scheme}://app/welcome#agents:machine-id`,
      );
      expect(
        providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
      ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
    },
  );
  it.each([
    "http://localhost:3873/welcome",
    "http://127.0.0.1:3873/settings/providers?instanceId=work",
    "http://[::1]:3873/welcome",
  ])("accepts loopback web return destination %s", (url) => {
    expect(providerAuthReturnUrl(url)).toBe(url);
  });

  it.each([
    "hobotnica://attacker/welcome",
    "hobotnica://app/welcome/../evil",
    "https://attacker.example/welcome",
    "http://0.0.0.0:3873/welcome",
    "http://0.0.0.0:3873/settings",
  ])("rejects %s", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());
});
