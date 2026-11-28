// @effect-diagnostics nodeBuiltinImport:off -- Uses raw Node HTTP requests to test arbitrary Host headers that Fetch forbids.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as NetService from "@hobotnica/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import { resolveServerConfig } from "../cli/config.ts";
import * as ServerConfig from "../config.ts";
import * as LoopbackGuard from "./LoopbackGuard.ts";
import { SESSION_COOKIE_NAME, sessionCookieName } from "./utils.ts";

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
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "hobotnica-loopback-guard-" }),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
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
      expect(LoopbackGuard.isLoopbackPeerAddress(loopbackPeer), loopbackPeer).toBe(true);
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
      expect(LoopbackGuard.isLoopbackPeerAddress(remotePeer), remotePeer).toBe(false);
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
              bootstrapFd: Option.none(),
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
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
