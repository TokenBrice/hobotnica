import * as NodeHttp from "node:http";
import * as NodeURL from "node:url";
import * as HostProcess from "@hobotnica/shared/HostProcess";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { holdServerOwnershipLock } from "./serverOwnership.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "./serverRuntimeState.ts";

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "focuses through the Unix helper and opens only after a confirmed 202",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-focus-" });
      const stateDir = `${root}/userdata`;
      yield* fs.makeDirectory(stateDir, { mode: 0o700 });
      const socket = `${yield* fs.realPath(stateDir)}/local-control.sock`;
      const statePath = `${stateDir}/server-runtime.json`;
      yield* holdServerOwnershipLock(statePath);

      const opens = yield* Queue.unbounded<unknown>();
      const requests: Array<{
        path: string | undefined;
        authorization?: string | undefined;
        body: unknown;
      }> = [];
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const server = NodeHttp.createServer(async (request, response) => {
                let raw = "";
                for await (const chunk of request) raw += String(chunk);
                const body = JSON.parse(raw);
                if (request.url === "/launch") {
                  Queue.offerUnsafe(opens, body);
                  response.end();
                  return;
                }
                requests.push({
                  path: request.url,
                  authorization: request.headers.authorization,
                  body,
                });
                if (body.threadId === "ambiguous") {
                  request.socket.destroy();
                  return;
                }
                const delivered = body.threadId === "visible";
                response.writeHead(delivered ? 200 : 202, { "content-type": "application/json" });
                response.end(JSON.stringify({ ok: true, delivered }));
              });
              server.listen(socket, () => resolve(server));
            }),
        ),
        (server) =>
          Effect.callback<void>((resume) => {
            server.closeAllConnections();
            server.close(() => resume(Effect.void));
          }),
      );
      assert.strictEqual(server.address(), socket);
      yield* fs.chmod(socket, 0o600);
      const state = yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3873,
      });
      yield* persistServerRuntimeState({
        path: statePath,
        state: { ...state, ownerId: "focus-test", controlSocketPath: socket },
      });

      const shim = `${root}/peer`;
      yield* fs.writeFileString(
        shim,
        [
          `#!${process.execPath}`,
          "const http = require('node:http');",
          "process.stdout.write('ready\\n');",
          "let message = '';",
          "process.stdin.on('data', (chunk) => { message += chunk });",
          "process.stdin.on('end', () => {",
          "  const [token, body] = message.split('\\n');",
          "  const request = http.request({ socketPath: process.argv[2], path: '/api/cockpit/focus', method: 'POST', headers: { authorization: 'Bearer ' + token } }, (response) => {",
          "    response.resume(); response.on('end', () => console.log(response.statusCode));",
          "  });",
          "  request.on('error', () => { process.exitCode = 1 });",
          "  request.end(body);",
          "});",
        ].join("\n"),
        { mode: 0o700 },
      );
      const launcher = `${root}/hobotnica-open`;
      yield* fs.writeFileString(
        launcher,
        [
          `#!${process.execPath}`,
          "const http = require('node:http');",
          `const request = http.request({ socketPath: ${JSON.stringify(socket)}, path: '/launch', method: 'POST' }, (response) => response.resume());`,
          "request.end(JSON.stringify(process.argv.slice(2)));",
        ].join("\n"),
        { mode: 0o700 },
      );

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const env = yield* HostProcess.Environment;
      const run = (args: string[]) =>
        Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawner.spawn(
              ChildProcess.make(
                process.execPath,
                [NodeURL.fileURLToPath(new URL("./bin.ts", import.meta.url)), ...args],
                {
                  env: {
                    HOBOTNICA_HOME: root,
                    HOBOTNICA_OPEN_BIN: launcher,
                    HOBOTNICA_FOCUS_PEER_BIN: env.HOBOTNICA_TEST_FOCUS_PEER_BIN ?? shim,
                  },
                },
              ),
            );
            return yield* Effect.all(
              {
                stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
                stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
                exitCode: child.exitCode,
              },
              { concurrency: "unbounded" },
            );
          }),
        );
      const secretsDir = `${stateDir}/secrets`;
      const missingToken = yield* run(["focus", "visible"]);
      assert.notStrictEqual(Number(missingToken.exitCode), 0);
      assert.include(missingToken.stdout + missingToken.stderr, "owner-token.bin (missing)");
      assert.isFalse(yield* fs.exists(secretsDir));
      assert.deepEqual(requests, []);

      const token = new Uint8Array(32).fill(7);
      yield* fs.makeDirectory(secretsDir);
      yield* fs.chmod(secretsDir, 0o750);
      yield* fs.writeFile(`${secretsDir}/owner-token.bin`, token, { mode: 0o600 });
      const visible = yield* run(["focus", "visible"]);
      assert.strictEqual(Number(visible.exitCode), 0, visible.stderr);
      const ambiguous = yield* run(["focus", "ambiguous"]);
      assert.notStrictEqual(Number(ambiguous.exitCode), 0);
      assert.include(ambiguous.stdout + ambiguous.stderr, "did not confirm focus");
      const threadId = "delegate:wave:child%3Aseat";
      const open = yield* run(["focus", threadId]);
      assert.strictEqual(Number(open.exitCode), 0, open.stderr);
      assert.deepEqual(yield* Queue.take(opens), ["--thread", threadId]);
      assert.deepEqual(
        requests.map((request) => [request.path, request.body]),
        [
          ["/api/cockpit/focus", { threadId: "visible" }],
          ["/api/cockpit/focus", { threadId: "ambiguous" }],
          ["/api/cockpit/focus", { threadId }],
        ],
      );
      for (const request of requests) {
        assert.match(request.authorization ?? "", /^Bearer [A-Za-z0-9_-]{43}$/);
      }
      assert.strictEqual((yield* fs.stat(secretsDir)).mode & 0o777, 0o750);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
