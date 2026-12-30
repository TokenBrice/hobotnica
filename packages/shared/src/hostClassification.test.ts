import {
  VoiceLocalSttBaseUrl,
  isValidLoopbackSttBaseUrl as contractIsValidLoopbackSttBaseUrl,
} from "@hobotnica/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  formatHostForUrl,
  isLocalLoopbackHost,
  isLoopbackHostname,
  isLoopbackIpAddress,
  isValidLoopbackSttBaseUrl,
  isWildcardHost,
  isWslKernelRelease,
  listensOnLoopback,
  normalizeHostname,
} from "./hostClassification.ts";

describe("hostClassification", () => {
  it("normalizes bracketed, uppercase, whitespace-padded, and trailing-dot hosts", () => {
    expect(normalizeHostname("  LOCALHOST. ")).toBe("localhost");
    expect(normalizeHostname("[::1]")).toBe("::1");
    expect(normalizeHostname("[::FFFF:127.0.0.1]")).toBe("::ffff:127.0.0.1");
  });

  it("matches strict loopback hostnames only", () => {
    for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "::1", "[::1]", " 127.0.0.1 "]) {
      expect(isLoopbackHostname(host), host).toBe(true);
    }
    for (const host of ["127.0.0.2", "0.0.0.0", "::ffff:127.0.0.1", "example.com", ""]) {
      expect(isLoopbackHostname(host), host).toBe(false);
    }
  });

  it("accepts valid 127/8, ::1, and IPv4-mapped ::ffff:127/8 while rejecting malformed IPv4", () => {
    for (const host of [
      "127.0.0.1",
      "127.0.0.2",
      "127.255.255.254",
      "::1",
      "[::1]",
      "::ffff:127.0.0.1",
      "[::ffff:127.0.0.2]",
      "::ffff:7f00:1",
      "[::ffff:7f00:2]",
    ]) {
      expect(isLoopbackIpAddress(host), host).toBe(true);
      expect(isLocalLoopbackHost(host), host).toBe(true);
    }
    expect(isLoopbackIpAddress("localhost")).toBe(false);
    expect(isLocalLoopbackHost("localhost")).toBe(true);

    for (const bad of [
      "127..0.1",
      "127.0x1.0.1",
      "+127.0.0.1",
      "127.1e1.0.1",
      "127.00.0.1",
      "127.0.0.256",
      "127.0.1",
      "::ffff:127..0.1",
      "::ffff:192.168.1.1",
      "::ffff:7e00:1",
      "::ffff:7f00:10000",
      "0.0.0.0",
      "192.168.1.1",
    ]) {
      expect(isLoopbackIpAddress(bad), bad).toBe(false);
      expect(isLocalLoopbackHost(bad), bad).toBe(false);
    }
  });

  it("matches @hobotnica/contracts isValidLoopbackSttBaseUrl across valid and adversarial URLs", () => {
    const cases = [
      ["http://127.0.0.1:8000", true],
      ["http://127.0.0.2:8000/v1", true],
      ["https://localhost:8443/stt", true],
      ["http://[::1]:8000", true],
      ["http://0.0.0.0:8000", false],
      ["http://127.1:8000", false],
      ["http://0177.0.0.1:8000", false],
      ["http://2130706433:8000", false],
      ["http://127.00.0.1:8000", false],
      ["http://user:pass@127.0.0.1:8000", false],
      ["http://127.0.0.1:8000?x=1", false],
      ["http://127.0.0.1:8000#frag", false],
      ["http://127.0.0.1:8000\\evil", false],
      ["ftp://127.0.0.1:8000", false],
      ["http://127.0.0.1:0", false],
      ["http://[::1]:00/v1", false],
      ["http://localhost", true],
      ["http://example.com:8000", false],
      ["not-a-url", false],
    ] as const;

    const isContractVoiceUrl = Schema.is(VoiceLocalSttBaseUrl);
    for (const [url, expected] of cases) {
      expect(isValidLoopbackSttBaseUrl(url), url).toBe(expected);
      expect(isValidLoopbackSttBaseUrl(url), `contract parity: ${url}`).toBe(
        contractIsValidLoopbackSttBaseUrl(url),
      );
      expect(isContractVoiceUrl(url), `VoiceLocalSttBaseUrl parity: ${url}`).toBe(expected);
    }
  });

  it("classifies WSL kernel release strings purely", () => {
    expect(isWslKernelRelease("5.15.167.4-microsoft-standard-WSL2")).toBe(true);
    expect(isWslKernelRelease("4.4.0-19041-Microsoft")).toBe(true);
    expect(isWslKernelRelease("6.6.36.3-wsl2")).toBe(true);
    expect(isWslKernelRelease("6.12.10-arch1-1")).toBe(false);
    expect(isWslKernelRelease("24.3.0")).toBe(false);
    expect(isWslKernelRelease("")).toBe(false);
  });

  it("classifies wildcard hosts and formats IPv6 URL hosts", () => {
    expect(isWildcardHost("0.0.0.0")).toBe(true);
    expect(isWildcardHost("::")).toBe(true);
    expect(isWildcardHost("[::]")).toBe(true);
    expect(isWildcardHost("127.0.0.1")).toBe(false);
    expect(listensOnLoopback(undefined)).toBe(true);
    expect(listensOnLoopback("0.0.0.0")).toBe(true);
    expect(listensOnLoopback("127.0.0.2")).toBe(true);
    expect(listensOnLoopback("10.0.0.1")).toBe(false);
    expect(formatHostForUrl("::1")).toBe("[::1]");
    expect(formatHostForUrl("[::1]")).toBe("[::1]");
    expect(formatHostForUrl("127.0.0.1")).toBe("127.0.0.1");
  });
});
