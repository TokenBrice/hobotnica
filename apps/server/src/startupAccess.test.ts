import type * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import { vi } from "vite-plus/test";

import * as LocalAuth from "./security/LocalAuth.ts";
import * as ServerConfig from "./config.ts";
import {
  headlessServeOutput,
  isLoopbackHost,
  loopbackUrlHostForAddress,
  resolveHeadlessConnectionString,
  resolveLocalOrigin,
} from "./startupAccess.ts";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeOS>()),
  networkInterfaces: () => ({}),
}));

const ipv4 = (address: string, internal = false): NodeOS.NetworkInterfaceInfo => ({
  address,
  netmask: "255.255.255.0",
  family: "IPv4",
  mac: "00:00:00:00:00:00",
  internal,
  cidr: `${address}/24`,
});

describe("isLoopbackHost", () => {
  it("returns false for undefined, empty, wildcard, and non-loopback hosts", () => {
    for (const host of [
      undefined,
      "",
      "   ",
      "0.0.0.0",
      "::",
      "[::]",
      "192.168.1.42",
      "10.0.0.1",
      "127.evil.com",
      "127.999.0.1",
      "example.com",
    ]) {
      expect(isLoopbackHost(host), String(host)).toBe(false);
    }
  });

  it("returns true only for explicit loopback hosts", () => {
    for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "LOCALHOST", "::1", "[::1]"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
  });
});

it("resolves wildcard hosts to a concrete external interface when one is available", () => {
  const connectionString = resolveHeadlessConnectionString("0.0.0.0", 3773, {
    en0: [ipv4("192.168.1.42")],
    lo0: [ipv4("127.0.0.1", true)],
  });

  expect(connectionString).toBe("http://192.168.1.42:3773");
});

it("names the bound loopback address instead of localhost", () => {
  expect(resolveHeadlessConnectionString(undefined, 3773, {})).toBe("http://127.0.0.1:3773");
  expect(resolveHeadlessConnectionString("::", 3773, {})).toBe("http://[::1]:3773");
  expect(resolveLocalOrigin(undefined, 3773)).toBe("http://127.0.0.1:3773");
  expect(resolveLocalOrigin("0.0.0.0", 3773)).toBe("http://127.0.0.1:3773");
  expect(resolveLocalOrigin("[::]", 3773)).toBe("http://[::1]:3773");
  expect(resolveLocalOrigin("192.168.1.42", 3773)).toBe("http://192.168.1.42:3773");
});

it("targets the bound interface when the listener binds a specific address", () => {
  const hostFor = (ip: string) =>
    loopbackUrlHostForAddress(NetAddress.inetAddressFromIpStringUnsafe(ip, 3773));

  expect(hostFor("0.0.0.0")).toBe("127.0.0.1");
  expect(hostFor("::")).toBe("127.0.0.1");
  expect(hostFor("::1")).toBe("[::1]");
  expect(hostFor("127.0.0.1")).toBe("127.0.0.1");
  expect(hostFor("127.0.0.2")).toBe("127.0.0.2");
  expect(hostFor("100.101.102.103")).toBe("100.101.102.103");
});

describe("headlessServeOutput", () => {
  const output = (serviceManaged: boolean, bindAddress = "127.0.0.1", host?: string) =>
    Effect.gen(function* () {
      let issued = 0;
      const text = yield* headlessServeOutput({ serviceManaged }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(LocalAuth.LocalAuth)({
              issueLaunchNonce: () =>
                Effect.sync(() => {
                  issued += 1;
                  return {
                    nonce: "FIXTURENONCE1",
                    expiresAt: DateTime.makeUnsafe("2026-01-01T00:05:00Z"),
                  };
                }),
            }),
            Layer.mock(HttpServer.HttpServer)({
              address: NetAddress.inetAddressFromIpStringUnsafe(bindAddress, 3773),
            }),
            Layer.effect(
              ServerConfig.ServerConfig,
              Effect.map(ServerConfig.ServerConfig, (config) =>
                ServerConfig.make({ ...config, host }),
              ),
            ).pipe(
              Layer.provide(
                ServerConfig.layerTest(process.cwd(), { prefix: "hobotnica-startup-access-test-" }),
              ),
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
      );
      return { text, issued };
    });

  it.effect("prints a single-use launch URL for a server run in a terminal", () =>
    Effect.gen(function* () {
      const { text, issued } = yield* output(false);
      expect(issued).toBe(1);
      expect(text).toContain("Launch URL: http://127.0.0.1:3773/#nonce=FIXTURENONCE1");
      expect(text).not.toContain("?nonce=");
    }),
  );

  it.effect.each([
    { host: "192.168.1.42", bindAddress: "192.168.1.42", url: "http://192.168.1.42:3773" },
    { host: "0.0.0.0", bindAddress: "0.0.0.0", url: "http://127.0.0.1:3773" },
    { host: "::", bindAddress: "::", url: "http://[::1]:3773" },
  ])("prints a plain launch URL for a listener at $host", ({ host, bindAddress, url }) =>
    Effect.gen(function* () {
      const { text } = yield* output(false, bindAddress, host);
      expect(text).toBe(
        [
          "Hobotnica server is ready.",
          `Connection string: ${url}`,
          `Launch URL: ${url}/#nonce=FIXTURENONCE1`,
          "",
        ].join("\n"),
      );
    }),
  );

  it.effect("prints only the connection string for the background service", () =>
    Effect.gen(function* () {
      const { text, issued } = yield* output(true);
      expect(issued).toBe(0);
      expect(text).not.toContain("nonce");
      expect(text).toBe(
        ["Hobotnica server is ready.", "Connection string: http://127.0.0.1:3773", ""].join("\n"),
      );
    }),
  );
});
