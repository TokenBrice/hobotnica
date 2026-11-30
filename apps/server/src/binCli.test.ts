// @effect-diagnostics nodeBuiltinImport:off -- Exercises the CLI's real stdout and stderr through a subprocess and an HTTP fixture.
import * as NodeHttp from "node:http";
import * as NodeURL from "node:url";
import * as HostProcess from "@hobotnica/shared/HostProcess";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@hobotnica/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./persistence/Migrations.ts";
import { holdServerOwnershipLock } from "./serverOwnership.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "./serverRuntimeState.ts";

it.live("keeps migration warnings out of JSON thread output", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-json-" });
    const stateDir = `${root}/userdata`;
    yield* fs.makeDirectory(stateDir, { mode: 0o700 });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const futureId = Math.max(...migrationManifest.map(([id]) => id)) + 1;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${futureId}, 'FutureMigration')
      `;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: `${stateDir}/statev2.sqlite` })));

    const platform = yield* HostProcess.Platform;
    const controlSocketPath =
      platform === "win32" ? undefined : `${yield* fs.realPath(stateDir)}/local-control.sock`;
    const statePath = `${stateDir}/server-runtime.json`;
    yield* holdServerOwnershipLock(statePath);
    const requests: Array<{
      authorization: string | undefined;
      remoteAddress: string | undefined;
    }> = [];
    const server = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const server = NodeHttp.createServer(async (request, response) => {
          requests.push({
            authorization: request.headers.authorization,
            remoteAddress: request.socket.remoteAddress,
          });
          let body = "";
          for await (const chunk of request) body += String(chunk);
          if (request.method === "DELETE") {
            response.writeHead(204).end();
            return;
          }
          const message = JSON.parse(body) as {
            id?: string;
            method: string;
            params?: { name: string };
          };
          if (message.id === undefined) {
            response.writeHead(202).end();
            return;
          }
          const result =
            message.method === "initialize"
              ? { protocolVersion: "2025-06-18" }
              : {
                  structuredContent:
                    message.params?.name === "hobotnica_project_list"
                      ? {
                          projects: [{ id: "project-1", title: "Test", workspaceRoot: root }],
                          nextCursor: null,
                        }
                      : {
                          projectId: "project-1",
                          currentThreadId: null,
                          threads: [],
                          nextCursor: null,
                          total: 0,
                        },
                };
          response.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "cli-json-test",
          });
          response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
        });
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          if (controlSocketPath === undefined) server.listen(0, "127.0.0.1", resolve);
          else server.listen(controlSocketPath, resolve);
        });
        return server;
      }),
      (server) =>
        Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    if (controlSocketPath !== undefined) yield* fs.chmod(controlSocketPath, 0o600);
    const address = server.address();
    assert(address !== null);
    const state = yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: typeof address === "string" ? 3873 : address.port,
    });
    yield* persistServerRuntimeState({
      path: statePath,
      state: { ...state, ownerId: "bin-cli-test", controlSocketPath },
    });

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [
          NodeURL.fileURLToPath(new URL("./bin.ts", import.meta.url)),
          "thread",
          "list",
          "--project",
          "project-1",
          "--json",
          "--base-dir",
          root,
        ],
        { env: { HOBOTNICA_HOME: root } },
      ),
    );
    const { stdout, stderr, exitCode } = yield* Effect.all(
      {
        stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        exitCode: child.exitCode,
      },
      { concurrency: "unbounded" },
    );
    if (platform === "win32") {
      assert.notStrictEqual(Number(exitCode), 0);
      assert.include(stderr, "no usable owner-private Unix control socket");
      assert.deepEqual(requests, []);
      return;
    }
    assert.strictEqual(Number(exitCode), 0, stderr);
    assert.deepStrictEqual(JSON.parse(stdout), []);
    assert.isAtLeast(requests.length, 3);
    for (const request of requests) {
      assert.match(request.authorization ?? "", /^Bearer [A-Za-z0-9_-]{43}$/);
      if (controlSocketPath !== undefined) assert.isUndefined(request.remoteAddress);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
