import * as NodeHttp from "node:http";
import type * as NodeOS from "node:os";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import { isLoopbackIpAddress } from "@hobotnica/shared/hostClassification";
import * as NetService from "@hobotnica/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Logger from "effect/Logger";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import { resolveServerConfig } from "../cli/config.ts";
import * as ServerConfig from "../config.ts";
import { resolveLocalOrigin } from "../startupAccess.ts";
import * as LoopbackGuard from "./LoopbackGuard.ts";
import { SESSION_COOKIE_NAME, sessionCookieName } from "./utils.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";

const sendRawHttp = (input: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
}): Promise<{ readonly status: number; readonly body: string }> =>
  new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port: input.port,
        method: input.method,
        path: input.path,
        headers: input.headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });

describe("LoopbackGuard", () => {
  const prodPolicy: LoopbackGuard.LoopbackGuardPolicy = { port: 3873 };
  const devPolicy: LoopbackGuard.LoopbackGuardPolicy = {
    port: 3873,
    allowedDevPorts: [LoopbackGuard.DEV_ORIGIN_PORT],
  };

  it("allows valid loopback Host and Origin combinations", () => {
    for (const host of ["127.0.0.1:3873", "localhost:3873", "[::1]:3873"]) {
      const result = LoopbackGuard.checkLoopbackRequest(
        {
          method: "POST",
          pathname: "/api/projects/mutate",
          host,
          origin: `http://${host}`,
          hasSessionCookie: true,
          hasAuthorizationBearer: false,
        },
        prodPolicy,
      );
      expect(result, host).toEqual({ ok: true });
    }
  });

  it("allows Vite dev port 5833 Host and Origin only when dev mode is enabled", () => {
    const input: LoopbackGuard.LoopbackRequestInput = {
      method: "POST",
      pathname: "/api/auth/session",
      host: "localhost:5833",
      origin: "http://localhost:5833",
      hasSessionCookie: false,
      hasAuthorizationBearer: false,
    };
    expect(LoopbackGuard.checkLoopbackRequest(input, devPolicy)).toEqual({ ok: true });
    expect(LoopbackGuard.checkLoopbackRequest(input, prodPolicy)).toMatchObject({
      ok: false,
      status: 421,
      code: "invalid_host",
    });

    const devOriginOnly: LoopbackGuard.LoopbackRequestInput = {
      ...input,
      host: "127.0.0.1:3873",
      origin: "http://127.0.0.1:5833",
    };
    expect(LoopbackGuard.checkLoopbackRequest(devOriginOnly, devPolicy)).toEqual({ ok: true });
    expect(LoopbackGuard.checkLoopbackRequest(devOriginOnly, prodPolicy)).toMatchObject({
      ok: false,
      status: 403,
      code: "invalid_origin",
    });
  });

  it.each([
    "evil.test",
    "evil.test:3873",
    "127.0.0.1:9999",
    "localhost",
    "192.168.1.50:3873",
    "[::1]:9999",
    "127.0.0.1:3873@evil.test",
    undefined,
  ])("rejects DNS-rebinding or non-loopback Host %j with 421", (host) => {
    const result = LoopbackGuard.checkLoopbackRequest(
      {
        method: "GET",
        pathname: "/api/auth/session",
        host,
        origin: undefined,
        hasSessionCookie: false,
        hasAuthorizationBearer: false,
      },
      prodPolicy,
    );
    expect(result).toMatchObject({ ok: false, status: 421, code: "invalid_host" });
  });

  it.each([
    "http://evil.test",
    "https://127.0.0.1:3873",
    "http://127.0.0.1:9999",
    "http://localhost:3873/extra",
    "null",
    "NULL",
  ])("rejects disallowed or null Origin %j with 403", (origin) => {
    const result = LoopbackGuard.checkLoopbackRequest(
      {
        method: "GET",
        pathname: "/api/auth/session",
        host: "127.0.0.1:3873",
        origin,
        hasSessionCookie: false,
        hasAuthorizationBearer: false,
      },
      prodPolicy,
    );
    expect(result).toMatchObject({ ok: false, status: 403, code: "invalid_origin" });
  });

  it("requires matching Origin on cookie-authenticated /ws upgrades and HTTP mutations", () => {
    expect(
      LoopbackGuard.checkLoopbackRequest(
        {
          method: "GET",
          pathname: "/ws",
          host: "127.0.0.1:3873",
          origin: undefined,
          hasSessionCookie: true,
          hasAuthorizationBearer: false,
        },
        prodPolicy,
      ),
    ).toMatchObject({ ok: false, status: 403, code: "missing_origin" });

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(
        LoopbackGuard.checkLoopbackRequest(
          {
            method,
            pathname: "/api/projects/mutate",
            host: "127.0.0.1:3873",
            origin: undefined,
            hasSessionCookie: true,
            hasAuthorizationBearer: false,
          },
          prodPolicy,
        ),
        method,
      ).toMatchObject({ ok: false, status: 403, code: "missing_origin" });
    }
  });

  it("allows bearer-authenticated CLI requests without Origin", () => {
    expect(
      LoopbackGuard.checkLoopbackRequest(
        {
          method: "POST",
          pathname: "/api/projects/mutate",
          host: "127.0.0.1:3873",
          origin: undefined,
          hasSessionCookie: false,
          hasAuthorizationBearer: true,
        },
        prodPolicy,
      ),
    ).toEqual({ ok: true });

    expect(
      LoopbackGuard.checkLoopbackRequest(
        {
          method: "GET",
          pathname: "/ws",
          host: "127.0.0.1:3873",
          origin: undefined,
          hasSessionCookie: false,
          hasAuthorizationBearer: true,
        },
        prodPolicy,
      ),
    ).toEqual({ ok: true });
  });

  it("enforces strict /mcp isolation against cookies and Origin headers", () => {
    expect(
      LoopbackGuard.checkLoopbackRequest(
        {
          method: "POST",
          pathname: "/mcp",
          host: "127.0.0.1:3873",
          origin: "http://127.0.0.1:3873",
          hasSessionCookie: false,
          hasAuthorizationBearer: true,
        },
        prodPolicy,
      ),
    ).toMatchObject({ ok: false, status: 403, code: "mcp_origin_forbidden" });

    expect(
      LoopbackGuard.checkLoopbackRequest(
        {
          method: "POST",
          pathname: "/mcp",
          host: "127.0.0.1:3873",
          origin: undefined,
          hasSessionCookie: true,
          hasAuthorizationBearer: false,
        },
        prodPolicy,
      ),
    ).toMatchObject({ ok: false, status: 403, code: "mcp_cookie_forbidden" });

    expect(
      LoopbackGuard.checkLoopbackRequest(
        {
          method: "POST",
          pathname: "/mcp",
          host: "127.0.0.1:3873",
          origin: undefined,
          hasSessionCookie: false,
          hasAuthorizationBearer: true,
        },
        prodPolicy,
      ),
    ).toEqual({ ok: true });
  });

  it.live("enforces dynamic bound port Host and Origin checks as global HTTP middleware", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const layerRoutes = Layer.mergeAll(
          HttpRouter.add("GET", "/ping", HttpServerResponse.text("pong")),
          HttpRouter.add("POST", "/mutate", HttpServerResponse.text("ok")),
          HttpRouter.add("POST", "/mcp", HttpServerResponse.text("mcp-ok")),
        ).pipe(Layer.provide(LoopbackGuard.layer));

        const context = yield* Layer.build(
          HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
            Layer.provideMerge(
              NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
            ),
            Layer.provide(configTest("hobotnica-loopback-guard-")),
            Layer.provide(layerNodePlatform),
          ),
        );
        const server = Context.get(context, HttpServer.HttpServer);
        if (!NetAddress.isInetAddress(server.address)) {
          throw new Error("Expected TCP server address");
        }
        const port = server.address.port;

        expect(
          (yield* Effect.promise(() =>
            sendRawHttp({
              port,
              method: "GET",
              path: "/ping",
              headers: { host: `127.0.0.1:${port}` },
            }),
          )).status,
        ).toBe(200);

        expect(
          (yield* Effect.promise(() =>
            sendRawHttp({
              port,
              method: "GET",
              path: "/ping",
              headers: { host: "evil.test:3873" },
            }),
          )).status,
        ).toBe(421);

        expect(
          (yield* Effect.promise(() =>
            sendRawHttp({
              port,
              method: "GET",
              path: "/ping",
              headers: { host: `127.0.0.1:${port}`, origin: "http://evil.test" },
            }),
          )).status,
        ).toBe(403);

        expect(
          (yield* Effect.promise(() =>
            sendRawHttp({
              port,
              method: "GET",
              path: "/ping",
              headers: { host: `127.0.0.1:${port}`, origin: "null" },
            }),
          )).status,
        ).toBe(403);

        expect(
          (yield* Effect.promise(() =>
            sendRawHttp({
              port,
              method: "POST",
              path: "/mutate",
              headers: {
                host: `127.0.0.1:${port}`,
                cookie: `${SESSION_COOKIE_NAME}=abc`,
              },
            }),
          )).status,
        ).toBe(403);

        expect(
          (yield* Effect.promise(() =>
            sendRawHttp({
              port,
              method: "POST",
              path: "/mutate",
              headers: {
                host: `127.0.0.1:${port}`,
                authorization: "Bearer cli-token",
              },
            }),
          )).status,
        ).toBe(200);

        expect(
          (yield* Effect.promise(() =>
            sendRawHttp({
              port,
              method: "POST",
              path: "/mcp",
              headers: {
                host: `127.0.0.1:${port}`,
                cookie: `${SESSION_COOKIE_NAME}=abc`,
              },
            }),
          )).status,
        ).toBe(403);

        expect(
          (yield* Effect.promise(() =>
            sendRawHttp({
              port,
              method: "POST",
              path: "/mcp",
              headers: {
                host: `127.0.0.1:${port}`,
                cookie: `${sessionCookieName(port)}=abc`,
              },
            }),
          )).status,
        ).toBe(403);
      }),
    ),
  );

  it("rejects non-loopback socket remote peers with 403 even when Host: 127.0.0.1:<port> is forged", () => {
    for (const loopbackPeer of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1"]) {
      expect(isLoopbackIpAddress(loopbackPeer), loopbackPeer).toBe(true);
      expect(
        LoopbackGuard.checkLoopbackRequest(
          {
            method: "GET",
            pathname: "/api/projects",
            host: "127.0.0.1:3873",
            origin: undefined,
            remoteAddress: loopbackPeer,
            hasSessionCookie: false,
            hasAuthorizationBearer: true,
          },
          prodPolicy,
        ),
        loopbackPeer,
      ).toEqual({ ok: true });
    }

    for (const remotePeer of ["192.168.1.50", "::ffff:192.168.1.50", "10.0.0.9", "203.0.113.7"]) {
      expect(isLoopbackIpAddress(remotePeer), remotePeer).toBe(false);
      for (const pathname of ["/api/projects", "/ws", "/mcp"]) {
        expect(
          LoopbackGuard.checkLoopbackRequest(
            {
              method: "GET",
              pathname,
              host: "127.0.0.1:3873",
              origin: undefined,
              remoteAddress: remotePeer,
              hasSessionCookie: false,
              hasAuthorizationBearer: true,
            },
            prodPolicy,
          ),
          `${remotePeer} ${pathname}`,
        ).toMatchObject({ ok: false, status: 403, code: "non_loopback_peer" });
      }

      // checkHttpServerRequest also reads peer/remote address from HttpServerRequest.
      const forgedRequest = HttpServerRequest.fromWeb(
        new Request("http://127.0.0.1:3873/api/projects", {
          headers: { host: "127.0.0.1:3873", authorization: "Bearer token" },
        }),
      ).modify({ remoteAddress: Option.some(remotePeer) });
      expect(LoopbackGuard.checkHttpServerRequest(forgedRequest, prodPolicy)).toMatchObject({
        ok: false,
        status: 403,
        code: "non_loopback_peer",
      });

      // Explicitly configured allowNonLoopback permits non-loopback peers.
      expect(
        LoopbackGuard.checkLoopbackRequest(
          {
            method: "GET",
            pathname: "/api/projects",
            host: "127.0.0.1:3873",
            origin: undefined,
            remoteAddress: remotePeer,
            hasSessionCookie: false,
            hasAuthorizationBearer: true,
          },
          { ...prodPolicy, allowNonLoopback: true },
        ),
      ).toEqual({ ok: true });
    }
  });

  it.live(
    "boots a real Node HTTP server bound strictly to 127.0.0.1 when no --host is supplied",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-default-bind-" });
          const config = yield* resolveServerConfig(
            {
              mode: Option.none(),
              port: Option.some(0),
              host: Option.none(),
              baseDir: Option.some(baseDir),
              cwd: Option.none(),
              devUrl: Option.none(),
              noBrowser: Option.some(true),
              autoBootstrapProjectFromCwd: Option.some(false),
              logWebSocketEvents: Option.none(),
            },
            Option.none(),
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                NetService.layer,
              ),
            ),
          );
          expect(config.host).toBe("127.0.0.1");

          let rawServer: NodeHttp.Server | undefined;
          const context = yield* Layer.build(
            NodeHttpServer.layer(
              () => {
                rawServer = NodeHttp.createServer();
                return rawServer;
              },
              { host: config.host, port: config.port },
            ),
          );
          const httpServer = Context.get(context, HttpServer.HttpServer);
          if (!NetAddress.isInetAddress(httpServer.address)) {
            throw new Error("Expected TCP server address");
          }
          expect(NetAddress.formatIp(httpServer.address.address)).toBe("127.0.0.1");
          const rawAddr = rawServer?.address();
          expect(rawAddr).toBeDefined();
          expect(typeof rawAddr === "object" && rawAddr !== null ? rawAddr.address : "").toBe(
            "127.0.0.1",
          );
        }),
      ).pipe(Effect.provide(layerNodePlatform)),
  );
});

describe("non-loopback binding", () => {
  const remote = "192.168.1.50";
  const check = (
    boundHosts: ReadonlySet<string>,
    request: {
      readonly host: string;
      readonly origin?: string;
      readonly pathname?: string;
      readonly remoteAddress?: string;
    },
    allowNonLoopback = true,
  ) =>
    LoopbackGuard.checkLoopbackRequest(
      {
        method: "POST",
        pathname: "/api/projects",
        origin: undefined,
        remoteAddress: remote,
        hasSessionCookie: false,
        hasAuthorizationBearer: true,
        ...request,
      },
      { port: 3873, allowNonLoopback, boundHosts: () => boundHosts },
    );
  const lan = LoopbackGuard.resolveBoundHosts("192.168.1.42");

  it("accepts only the bound IP literal and loopback names on the bound port", () => {
    for (const host of ["192.168.1.42:3873", "127.0.0.1:3873", "localhost:3873"]) {
      expect(check(lan, { host, origin: `http://${host}` }), host).toEqual({ ok: true });
    }
    for (const host of [
      "evil.test:3873",
      "192.168.1.42.evil.test:3873",
      "hobotnica.lan:3873",
      "192.168.1.43:3873",
      "192.168.1.42:4000",
      "192.168.1.42",
      // Other spellings of 192.168.1.42.
      "3232235818:3873",
      "192.168.298:3873",
      "0.0.0.0:3873",
    ]) {
      expect(check(lan, { host }), host).toMatchObject({ status: 421, code: "invalid_host" });
    }
    for (const origin of [
      "http://evil.test:3873",
      "http://192.168.1.43:3873",
      "http://192.168.1.42:4000",
      "https://192.168.1.42:3873",
      "null",
    ]) {
      expect(check(lan, { host: "192.168.1.42:3873", origin }), origin).toMatchObject({
        status: 403,
        code: "invalid_origin",
      });
    }
  });

  it("ignores the bound IP without the opt-in", () => {
    const request = { host: "192.168.1.42:3873", remoteAddress: "127.0.0.1" };
    expect(check(lan, request, false)).toMatchObject({ status: 421 });
    expect(check(lan, { ...request, host: "127.0.0.1:3873" }, false)).toEqual({ ok: true });
  });

  it("keeps /mcp loopback-only with the opt-in", () => {
    const local = { host: "127.0.0.1:3873", pathname: "/mcp", remoteAddress: "127.0.0.1" };
    expect(check(lan, local)).toEqual({ ok: true });
    expect(check(lan, { ...local, remoteAddress: remote })).toMatchObject({
      status: 403,
      code: "non_loopback_peer",
    });
    expect(check(lan, { ...local, host: "192.168.1.42:3873" })).toMatchObject({ status: 421 });
  });

  it.each([
    "/mcp",
    "/mcp/",
    "/MCP",
    "//mcp",
    "/%6dcp",
    "/mcp;x",
    "/mcp?session=1",
    "/mcp/stream",
    "http://127.0.0.1:3873/mcp",
  ])("keeps the router spelling %s of /mcp loopback-only with the opt-in", (pathname) => {
    const local = { host: "127.0.0.1:3873", pathname };
    expect(check(lan, { ...local, remoteAddress: "127.0.0.1" })).toEqual({ ok: true });
    expect(check(lan, local)).toMatchObject({ status: 403, code: "non_loopback_peer" });
    expect(
      check(lan, { ...local, remoteAddress: "127.0.0.1", origin: "http://127.0.0.1:3873" }),
    ).toMatchObject({ status: 403, code: "mcp_origin_forbidden" });
  });

  it.each(["/ws", "/ws/", "/WS", "//ws", "/%77s", "/ws;x", "/ws?token=1"])(
    "requires an Origin for a cookie upgrade at the router spelling %s of /ws",
    (pathname) => {
      const upgrade = {
        method: "GET",
        pathname,
        host: "127.0.0.1:3873",
        remoteAddress: "127.0.0.1",
        hasSessionCookie: true,
        hasAuthorizationBearer: false,
      };
      const policy = { port: 3873 };
      expect(
        LoopbackGuard.checkLoopbackRequest({ ...upgrade, origin: undefined }, policy),
      ).toMatchObject({ status: 403, code: "missing_origin" });
      expect(
        LoopbackGuard.checkLoopbackRequest({ ...upgrade, origin: "http://127.0.0.1:3873" }, policy),
      ).toEqual({ ok: true });
    },
  );

  it("does not treat neighbouring paths as /mcp or /ws", () => {
    for (const pathname of ["/mcpx", "/api/mcp", "/wss", "/api/ws", "/"]) {
      expect(LoopbackGuard.isMcpRequestTarget(pathname), pathname).toBe(false);
      expect(check(lan, { host: "192.168.1.42:3873", pathname }), pathname).toEqual({ ok: true });
    }
  });

  it.effect.each(["127.0.0.1", "127.0.0.2", "localhost", "LOCALHOST", "::1", "[::1]"])(
    "accepts the launch origin of a server the CLI binds to %s without the opt-in",
    (requested) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-guard-bind-" });
        const config = yield* resolveServerConfig(
          {
            mode: Option.none(),
            port: Option.some(3773),
            host: Option.some(requested),
            baseDir: Option.some(baseDir),
            cwd: Option.none(),
            devUrl: Option.none(),
            noBrowser: Option.some(true),
            autoBootstrapProjectFromCwd: Option.some(false),
            logWebSocketEvents: Option.none(),
          },
          Option.none(),
        );
        const bound = config.host === "localhost" ? "127.0.0.1" : config.host!;
        const policy = yield* LoopbackGuard.resolveActivePolicy.pipe(
          Effect.provideService(ServerConfig.ServerConfig, config),
          Effect.provide(
            Layer.mock(HttpServer.HttpServer)({
              address: NetAddress.inetAddressFromIpStringUnsafe(bound, 3773),
            }),
          ),
        );
        const origin = resolveLocalOrigin(config.host, 3773);
        for (const pathname of ["/api/projects", "/ws"]) {
          expect(
            LoopbackGuard.checkLoopbackRequest(
              {
                method: "POST",
                pathname,
                host: new URL(origin).host,
                origin,
                remoteAddress: bound,
                hasSessionCookie: true,
                hasAuthorizationBearer: false,
              },
              policy,
            ),
            `${origin} ${pathname}`,
          ).toEqual({ ok: true });
        }
        expect(LoopbackGuard.isAllowedOrigin(origin, policy)).toBe(true);
        expect(LoopbackGuard.isAllowedOrigin("http://127.0.0.3:3773", policy)).toBe(false);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            NetService.layer,
          ).pipe(Layer.provideMerge(layerNodePlatform)),
        ),
      ),
  );

  it("serves each local interface address for a wildcard, and no hostname", () => {
    const entry = (address: string, family: "IPv4" | "IPv6") =>
      ({ address, family, internal: false }) as NodeOS.NetworkInterfaceInfo;
    const interfaces = () => ({
      eth0: [entry("192.168.1.42", "IPv4"), entry("fd00::42", "IPv6")],
      tun0: [entry("10.8.0.2", "IPv4")],
    });
    expect([...LoopbackGuard.resolveBoundHosts("0.0.0.0", interfaces)]).toEqual([
      "192.168.1.42",
      "10.8.0.2",
    ]);
    const all = LoopbackGuard.resolveBoundHosts("::", interfaces);
    expect([...all]).toEqual(["192.168.1.42", "[fd00::42]", "10.8.0.2"]);
    expect(check(all, { host: "[fd00:0:0::42]:3873" })).toEqual({ ok: true });
    expect(check(all, { host: "[fd00::43]:3873" })).toMatchObject({ status: 421 });
    expect(LoopbackGuard.resolveBoundHosts("my-host.lan", interfaces).size).toBe(0);
    expect(LoopbackGuard.resolveBoundHosts(undefined, interfaces).size).toBe(0);
  });

  it.effect.each([
    { bind: "192.168.1.42", env: "1", warns: true },
    { bind: "0.0.0.0", env: "1", warns: true },
    { bind: "127.0.0.1", env: "1", warns: false },
    { bind: "192.168.1.42", env: "0", warns: false },
  ])("startup warning for $bind with the flag at $env: $warns", ({ bind, env, warns }) =>
    Effect.gen(function* () {
      const messages: Array<string> = [];
      const logger = Logger.make(({ message }) => void messages.push(String(message)));
      const layerDependencies = Layer.mergeAll(
        Layer.mock(HttpServer.HttpServer)({
          address: NetAddress.inetAddressFromIpStringUnsafe(bind, 3773),
        }),
        configTest("hobotnica-bind-warning-").pipe(Layer.provide(layerNodePlatform)),
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { HOBOTNICA_ALLOW_NON_LOOPBACK: env } }),
        ),
        Logger.layer([logger]),
        HttpRouter.layer,
      );
      yield* Layer.build(LoopbackGuard.layer.pipe(Layer.provide(layerDependencies)));
      expect(messages.length).toBe(warns ? 1 : 0);
      if (warns) expect(messages[0]).toContain("accepts connections from other machines");
      if (warns && bind !== "0.0.0.0") expect(messages[0]).toContain(`http://${bind}:3773`);
      const policy = yield* LoopbackGuard.resolveActivePolicy.pipe(
        Effect.provide(layerDependencies),
      );
      expect(policy.allowNonLoopback === true).toBe(env === "1");
    }),
  );
});
