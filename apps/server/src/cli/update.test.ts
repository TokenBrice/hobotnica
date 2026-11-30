// @effect-diagnostics nodeBuiltinImport:off -- Exercises release artifacts, native SQLite backups and real child boots.
import * as NodeURL from "node:url";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import {
  activate,
  assertManagedRestart,
  checkHandoff,
  restartAfterDrain,
  rollback,
  stage,
  stageArtifact,
  stagedBuildMetadata,
} from "./update.ts";

const oldSha = "a".repeat(40);
const newSha = "b".repeat(40);
const metadata = (commitSha: string, schemaVersion: number) => ({
  commitSha,
  schemaVersion,
  builtAt: "2026-06-20T12:00:00.000Z",
  artifactId: `fixture-${schemaVersion}`,
});

function writeArtifact(root: string, bin: string) {
  const dist = NodePath.join(root, "dist");
  NodeFS.mkdirSync(NodePath.join(dist, "client"), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(dist, "client", "index.html"), "<html>Staged</html>");
  NodeFS.writeFileSync(NodePath.join(dist, "bin.mjs"), bin);
  for (const worker of ["process-launcher.mjs", "claude-history-worker.mjs"]) {
    NodeFS.writeFileSync(NodePath.join(dist, worker), "export {};");
  }
}

it.live("installs independent runtime packages and boots after removing the source build", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-stage-test-" });
    const workspace = NodePath.join(home, "workspace");
    const source = NodePath.join(workspace, "apps", "server");
    const releases = NodePath.join(home, "releases");
    const rootModules = NodePath.join(workspace, "node_modules");
    const metadataCache = NodePath.join(home, "pnpm-metadata");
    yield* fs.makeDirectory(releases);
    yield* fs.makeDirectory(metadataCache);
    yield* fs.makeDirectory(rootModules, { recursive: true });
    yield* fs.copyFile(
      NodePath.resolve(import.meta.dirname, "../../../../pnpm-lock.yaml"),
      NodePath.join(workspace, "pnpm-lock.yaml"),
    );
    yield* fs.copyFile(
      NodePath.resolve(import.meta.dirname, "../../../../node_modules/.modules.yaml"),
      NodePath.join(rootModules, ".modules.yaml"),
    );
    yield* Effect.sync(() =>
      writeArtifact(
        source,
        `
import runtime from "playwright-core/package.json" with { type: "json" };
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const undici = createRequire(import.meta.url)("undici");
if (typeof undici.Agent !== "function") process.exit(1);
const server = createServer((_request, response) => {
  response.end(readFileSync(new URL("./client/index.html", import.meta.url)));
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(runtime.name + ":" + readFileSync(new URL("./client/index.html", import.meta.url)));
  server.close();
});
`,
      ),
    );
    yield* fs.makeDirectory(NodePath.join(source, "node_modules/undici"), { recursive: true });
    yield* fs.copyFile(
      NodePath.resolve(import.meta.dirname, "../../node_modules/undici/package.json"),
      NodePath.join(source, "node_modules/undici/package.json"),
    );
    yield* fs.writeFileString(
      NodePath.join(source, "package.json"),
      '{"dependencies":{"playwright-core":"1.65.1","undici":"catalog:"}}',
    );
    const env = yield* HostProcess.Environment;
    yield* stageArtifact(releases, source, metadata(newSha, 6)).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...env,
        pnpm_config_cache_dir: metadataCache,
      }),
    );
    yield* fs.remove(workspace, { recursive: true });
    const node = yield* HostProcess.ExecutablePath;
    const staged = NodePath.join(releases, newSha);
    const output = yield* spawner.string(
      ChildProcess.make(node, [NodePath.join(staged, "dist/bin.mjs")], {
        cwd: staged,
        env: { ...env, HOBOTNICA_HOME: home },
      }),
    );
    assert.equal(output, "playwright-core:<html>Staged</html>");
    assert.equal(NodeFS.statSync(staged).mode & 0o777, 0o700);
    assert.isTrue(
      NodeFS.realpathSync(NodePath.join(staged, "node_modules/playwright-core")).startsWith(
        staged + NodePath.sep,
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

const serveFixture = (marker: string) => `
const server = createServer((_request, response) => response.end("{}"));
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  writeFileSync(join(home, "${marker}"), "yes");
  writeFileSync(join(home, "userdata", "server-runtime.json"), JSON.stringify({
    version: 1, pid: process.pid, port, startedAt: new Date().toISOString(), origin: "http://127.0.0.1:" + port
  }));
});
`;

it.live.each([
  { path: "readiness failure", failReadiness: true, candidate: "valid" },
  { path: "offline rollback after readiness", failReadiness: false, candidate: "valid" },
  { path: "missing candidate", failReadiness: true, candidate: "missing" },
  { path: "corrupt candidate", failReadiness: true, candidate: "corrupt" },
])("restores the SQLite backup after migration commits on $path", ({ failReadiness, candidate }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-rollback-test-" });
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const releases = NodePath.join(home, "releases");
      const tools = NodePath.join(home, "tools");
      yield* fs.makeDirectory(tools);
      yield* fs.makeDirectory(NodePath.dirname(config.dbPath), { recursive: true });
      yield* Effect.sync(() => {
        NodeFS.writeFileSync(NodePath.join(tools, "systemctl"), "#!/bin/sh\nexit 1\n", {
          mode: 0o700,
        });
        const db = new NodeSqlite.DatabaseSync(config.dbPath);
        try {
          db.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT);
            CREATE TABLE preserved (value TEXT);
            INSERT INTO effect_sql_migrations VALUES (5, 'RunLedger');
            INSERT INTO preserved VALUES ('before');
          `);
        } finally {
          db.close();
        }
        writeArtifact(
          NodePath.join(releases, oldSha),
          `
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.HOBOTNICA_HOME;
const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"));
if (db.prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations").get().id !== 5) process.exit(41);
if (db.prepare("SELECT value FROM preserved").get().value !== "before") process.exit(42);
db.close();
${serveFixture("prior-booted")}
`,
        );
        writeArtifact(
          NodePath.join(releases, newSha),
          `
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env.HOBOTNICA_HOME;
const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"));
db.exec("BEGIN; INSERT INTO effect_sql_migrations VALUES (6, 'DrainState'); UPDATE preserved SET value = 'after'; COMMIT;");
db.close();
writeFileSync(join(home, "migration-committed"), "yes");
const dbPath = join(home, "userdata", "statev2.sqlite");
${candidate === "missing" ? "rmSync(dbPath);" : ""}
${candidate === "corrupt" ? 'writeFileSync(dbPath, "corrupt candidate");' : ""}
${candidate !== "valid" ? 'for (const suffix of ["-wal", "-shm", "-journal"]) writeFileSync(dbPath + suffix, suffix);' : ""}
${failReadiness ? "process.exit(30);" : serveFixture("candidate-booted")}
`,
        );
        for (const [sha, version] of [
          [oldSha, 5],
          [newSha, 6],
        ] as const) {
          NodeFS.writeFileSync(
            NodePath.join(releases, sha, "release.json"),
            JSON.stringify(metadata(sha, version)),
          );
        }
        NodeFS.symlinkSync(oldSha, NodePath.join(releases, "current"));
      });
      const env = yield* HostProcess.Environment;
      const fixtureEnv = Effect.provideService(HostProcess.Environment, {
        ...env,
        PATH: tools + ":" + (env.PATH ?? ""),
        HOBOTNICA_HOME: home,
      });
      if (failReadiness) {
        const failure = yield* activate(newSha).pipe(fixtureEnv, Effect.flip);
        assert.include(failure.message, "previous release selection and database were restored");
      } else {
        yield* activate(newSha).pipe(fixtureEnv);
        assert.equal(yield* fs.readFileString(NodePath.join(home, "candidate-booted")), "yes");
        assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "current")), newSha);
        yield* rollback().pipe(fixtureEnv);
      }
      assert.equal(yield* fs.readFileString(NodePath.join(home, "prior-booted")), "yes");
      assert.equal(yield* fs.readFileString(NodePath.join(home, "migration-committed")), "yes");
      assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "current")), oldSha);
      assert.equal(
        NodeFS.statSync(NodePath.join(home, "backups/pre-migration-5-to-6.sqlite")).mode & 0o777,
        0o600,
      );
      assert.isFalse(yield* fs.exists(NodePath.join(releases, "activation.json")));
      if (candidate !== "valid") {
        const userdata = NodePath.dirname(config.dbPath);
        const failed = (yield* fs.readDirectory(userdata)).find((name) =>
          name.startsWith("statev2.sqlite.failed-"),
        );
        if (failed === undefined) return assert.fail("Expected a diagnostic database copy");
        for (const suffix of ["-wal", "-shm", "-journal"]) {
          assert.equal(
            yield* fs.readFileString(NodePath.join(userdata, failed, "statev2.sqlite" + suffix)),
            suffix,
          );
          assert.isFalse(yield* fs.exists(config.dbPath + suffix));
        }
        const diagnostic = NodePath.join(userdata, failed, "statev2.sqlite");
        if (candidate === "corrupt")
          assert.equal(yield* fs.readFileString(diagnostic), "corrupt candidate");
        else assert.isFalse(yield* fs.exists(diagnostic));
      }
      const restored = new NodeSqlite.DatabaseSync(config.dbPath, { readOnly: true });
      try {
        assert.equal(
          restored.prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations").get()?.id,
          5,
        );
        assert.equal(restored.prepare("SELECT value FROM preserved").get()?.value, "before");
      } finally {
        restored.close();
      }
    }).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses the restart guard without exact service ownership", () =>
  Effect.gen(function* () {
    const calls: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (!ChildProcess.isStandardCommand(command))
          throw new Error("Expected standard systemctl invocation.");
        calls.push(command.args.map(String));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(Buffer.from("0\n")),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    const guard = assertManagedRestart().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.flip,
    );
    assert.include(
      (yield* guard.pipe(
        Effect.provideService(HostProcess.Environment, {
          HOBOTNICA_SERVICE_MANAGED: "true",
        }),
      )).message,
      "HOBOTNICA_SERVICE_MANAGED is not 1",
    );
    assert.deepEqual(calls, []);
    assert.include(
      (yield* guard.pipe(
        Effect.provideService(HostProcess.Environment, {
          HOBOTNICA_SERVICE_MANAGED: "1",
        }),
      )).message,
      "differs from this server PID",
    );
    assert.deepEqual(calls, [["--user", "show", "-p", "MainPID", "--value", "hobotnica.service"]]);
  }),
);

it.live(
  "stages the newer target from an unstamped baseline without blocking either handoff hook",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const node = yield* HostProcess.ExecutablePath;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-stage-handoff-" });
      const home = NodePath.join(root, "home");
      const repo = NodePath.join(root, "checkout");
      const app = NodePath.join(repo, "apps/server");
      const releases = NodePath.join(home, "releases");
      const migrations = NodePath.join(app, "src/persistence/Migrations");
      const git = (...args: string[]) =>
        spawner.string(ChildProcess.make("git", args, { cwd: repo }));
      const boot = Effect.fnUntraced(function* (source: string) {
        const child = yield* spawner.spawn(
          ChildProcess.make(node, [NodePath.join(source, "dist/bin.mjs")], { cwd: source }),
        );
        const ready = yield* child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runHead,
        );
        const origin = Option.getOrThrow(ready);
        yield* fs.writeFileString(
          NodePath.join(home, "userdata/server-runtime.json"),
          JSON.stringify({
            version: 1,
            pid: child.pid,
            port: Number(new NodeURL.URL(origin).port),
            origin,
            startedAt: DateTime.formatIso(yield* DateTime.now),
          }),
        );
        return child;
      });
      const bin =
        'import { createServer } from "node:http"; const server = createServer((_, res) => res.end("{}")); server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port));';
      yield* fs.makeDirectory(migrations, { recursive: true });
      yield* fs.makeDirectory(NodePath.join(home, "userdata"), { recursive: true });
      yield* fs.writeFileString(NodePath.join(app, "package.json"), '{"dependencies":{}}');
      yield* fs.writeFileString(
        NodePath.join(repo, "pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\n\nimporters:\n  apps/server: {}\n",
      );
      yield* git("init", "-q");
      yield* git("config", "user.name", "Release test");
      yield* git("config", "user.email", "release-test@example.test");
      yield* fs.writeFileString(NodePath.join(migrations, "005_Original.ts"), "");
      yield* git("add", ".");
      yield* git("commit", "-qm", "Old build");
      yield* Effect.sync(() => writeArtifact(app, bin));
      const legacy = yield* boot(app);
      yield* fs.writeFileString(NodePath.join(migrations, "006_New.ts"), "");
      yield* git("add", "apps/server/src");
      yield* git("commit", "-qm", "Target build");
      const target = (yield* git("rev-parse", "HEAD")).trim();
      const buildEntered = yield* Deferred.make<void>();
      const finishBuild = yield* Deferred.make<void>();
      const intercepted = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command) || command.command !== "vp")
          return spawner.spawn(command);
        const exitCode =
          command.args[0] !== "run"
            ? Effect.succeed(ChildProcessSpawner.ExitCode(0))
            : Deferred.succeed(buildEntered, undefined).pipe(
                Effect.andThen(Deferred.await(finishBuild)),
                Effect.andThen(
                  Effect.sync(() => {
                    writeArtifact(
                      NodePath.join(String(command.options.cwd), "apps/server"),
                      "export {};",
                    );
                    return ChildProcessSpawner.ExitCode(0);
                  }),
                ),
              );
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode,
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });
      yield* Effect.gen(function* () {
        const staging = yield* stage(repo).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, intercepted),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.raceFirst(Deferred.await(buildEntered), Fiber.join(staging));
        const baseline = `baseline-${target}-unstamped`;
        const current = NodePath.join(releases, "current");
        assert.equal(NodeFS.readlinkSync(current), baseline);
        assert.include(
          yield* fs.readFileString(NodePath.join(releases, baseline, "release.json")),
          '"schemaVersion":6',
        );
        yield* legacy.kill();

        const candidate = NodePath.join(releases, oldSha);
        yield* Effect.sync(() => {
          writeArtifact(candidate, bin);
          NodeFS.writeFileSync(
            NodePath.join(candidate, "release.json"),
            JSON.stringify(metadata(oldSha, 6)),
          );
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(oldSha, current);
          NodeFS.symlinkSync(baseline, NodePath.join(releases, "previousRelease"));
        });
        const handoff = NodePath.join(releases, "activation.json");
        const pending = JSON.stringify({
          from: baseline,
          to: oldSha,
          pending: "handoff",
          noDatabase: true,
        });
        const marker = NodePath.join(releases, "handoff.pending");
        yield* fs.writeFileString(handoff, pending);
        yield* fs.writeFileString(marker, "");
        const replacement = yield* boot(candidate);
        yield* checkHandoff(false);
        assert.include(yield* fs.readFileString(handoff), '"pending":"ready"');
        assert.isFalse(yield* fs.exists(marker));
        yield* replacement.kill();

        yield* fs.writeFileString(handoff, pending);
        yield* fs.writeFileString(marker, "");
        yield* checkHandoff(true);
        assert.equal(NodeFS.readlinkSync(current), baseline);
        assert.isFalse(yield* fs.exists(handoff));
        assert.isFalse(yield* fs.exists(marker));
        yield* Deferred.succeed(finishBuild, undefined);
        yield* Fiber.join(staging);
        assert.include(
          yield* fs.readFileString(NodePath.join(releases, target, "release.json")),
          '"schemaVersion":6',
        );
        assert.equal(
          yield* fs.readFileString(NodePath.join(releases, target, "dist/bin.mjs")),
          "export {};",
        );
        assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "staged")), target);
      }).pipe(Effect.provide(ServerConfig.layerTest(repo, home)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("advertises stagedBuildMetadata only from the explicit staged pointer", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-staged-pointer-" });
    const releases = NodePath.join(home, "releases");
    const retainedSha = "c".repeat(40);
    yield* Effect.sync(() => {
      for (const [sha, schemaVersion] of [
        [oldSha, 5],
        [newSha, 6],
        [retainedSha, 6],
      ] as const) {
        const dir = NodePath.join(releases, sha);
        writeArtifact(dir, "export {};");
        NodeFS.writeFileSync(
          NodePath.join(dir, "release.json"),
          JSON.stringify({
            ...metadata(sha, schemaVersion),
            artifactId: `artifact-${sha.slice(0, 6)}`,
          }),
        );
      }
      NodeFS.symlinkSync(oldSha, NodePath.join(releases, "current"));
      NodeFS.symlinkSync(retainedSha, NodePath.join(releases, "previousRelease"));
    });
    yield* Effect.gen(function* () {
      assert.isUndefined(yield* stagedBuildMetadata(`artifact-${oldSha.slice(0, 6)}`));
      NodeFS.symlinkSync(newSha, NodePath.join(releases, "staged"));
      const staged = yield* stagedBuildMetadata(`artifact-${oldSha.slice(0, 6)}`);
      assert.equal(staged?.commitSha, newSha);
      assert.equal(staged?.artifactId, `artifact-${newSha.slice(0, 6)}`);
      assert.isUndefined(yield* stagedBuildMetadata(`artifact-${newSha.slice(0, 6)}`));
      NodeFS.unlinkSync(NodePath.join(releases, "staged"));
      NodeFS.symlinkSync(oldSha, NodePath.join(releases, "staged"));
      assert.isUndefined(yield* stagedBuildMetadata("different-artifact"));
    }).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "preserves drain handoff on SIGTERM during restart and rolls back only on real restart errors",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-drain-restart-" });
      const releases = NodePath.join(home, "releases");
      const currentEntry = NodePath.join(releases, "current", "dist", "bin.mjs");
      yield* Effect.sync(() => {
        for (const [sha, schemaVersion] of [
          [oldSha, 6],
          [newSha, 6],
        ] as const) {
          const dir = NodePath.join(releases, sha);
          writeArtifact(dir, "export {};");
          NodeFS.writeFileSync(
            NodePath.join(dir, "release.json"),
            JSON.stringify(metadata(sha, schemaVersion)),
          );
        }
        NodeFS.symlinkSync(oldSha, NodePath.join(releases, "current"));
        NodeFS.symlinkSync(newSha, NodePath.join(releases, "staged"));
      });
      const makeHandle = (options: {
        readonly exitCode?: Effect.Effect<
          ChildProcessSpawner.ExitCode,
          PlatformError.PlatformError
        >;
        readonly stdout?: string;
      }) =>
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: options.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout:
            options.stdout === undefined ? Stream.empty : Stream.make(Buffer.from(options.stdout)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      const makeSpawner = (
        restartOutcome: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>,
        recorded: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }>,
      ) =>
        ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            if (!ChildProcess.isStandardCommand(command)) {
              throw new Error("Expected standard command invocation.");
            }
            const args = command.args.map(String);
            recorded.push({ command: command.command, args });
            if (command.command === "systemctl" && args.includes("MainPID")) {
              return makeHandle({ stdout: `${process.pid}\n` });
            }
            if (command.command === "systemctl" && args.includes("ExecStart")) {
              return makeHandle({ stdout: `node ${currentEntry} serve\n` });
            }
            if (command.command === "systemctl" && args.includes("reset-failed")) {
              return makeHandle({});
            }
            if (command.command === "sh") {
              return makeHandle({ exitCode: restartOutcome });
            }
            throw new Error(`Unexpected command: ${command.command} ${args.join(" ")}`);
          }),
        );
      const managedEnv = Effect.provideService(HostProcess.Environment, {
        HOBOTNICA_SERVICE_MANAGED: "1",
      });

      yield* Effect.gen(function* () {
        // 1. Real restart failure (exit status 1) must roll back current, staged, and handoff files.
        const failCalls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
          [];
        const failure = yield* restartAfterDrain(newSha).pipe(
          managedEnv,
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            makeSpawner(Effect.succeed(ChildProcessSpawner.ExitCode(1)), failCalls),
          ),
          Effect.flip,
        );
        assert.include(failure.message, "exited with status 1");
        assert.deepEqual(
          failCalls.find((call) => call.command === "sh"),
          {
            command: "sh",
            args: [
              "-c",
              'trap "" TERM; exec systemctl --user restart --no-block "$1"',
              "hobotnica",
              "hobotnica.service",
            ],
          },
        );
        assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "current")), oldSha);
        assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "staged")), newSha);
        assert.isFalse(yield* fs.exists(NodePath.join(releases, "previousRelease")));
        assert.isFalse(yield* fs.exists(NodePath.join(releases, "handoff.pending")));
        assert.isFalse(yield* fs.exists(NodePath.join(releases, "activation.json")));

        // 2. SIGTERM to the restart client during cgroup shutdown must succeed without rolling back.
        const sigtermCalls: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
        }> = [];
        const sigtermError = PlatformError.systemError({
          _tag: "Unknown",
          module: "ChildProcess",
          method: "exitCode",
          pathOrDescriptor: "sh -c ...",
          cause: new Error("Process interrupted due to receipt of signal: 'SIGTERM'"),
        });
        yield* restartAfterDrain(newSha).pipe(
          managedEnv,
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            makeSpawner(Effect.fail(sigtermError), sigtermCalls),
          ),
        );
        assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "current")), newSha);
        assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "previousRelease")), oldSha);
        assert.isFalse(yield* fs.exists(NodePath.join(releases, "staged")));
        assert.isTrue(yield* fs.exists(NodePath.join(releases, "handoff.pending")));
        assert.include(
          yield* fs.readFileString(NodePath.join(releases, "activation.json")),
          '"pending":"handoff"',
        );
      }).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("rejects a symlinked stock-home source before launching Git", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-stage-stock-guard-" });
    const alias = NodePath.join(root, "alias");
    const stock = NodePath.join(root, "fake-home/.t3");
    yield* fs.makeDirectory(stock, { recursive: true });
    yield* fs.symlink(stock, alias);
    const spawner = ChildProcessSpawner.make(() =>
      Effect.die("Source guard must precede all Git calls"),
    );
    const failure = yield* stage(alias).pipe(
      Effect.provide(ServerConfig.layerTest(root, NodePath.join(root, "data"))),
      Effect.provideService(HostProcess.HomeDirectory, NodePath.dirname(stock)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.flip,
    );
    assert.include(failure.message, ".t3");
    assert.deepEqual(yield* fs.readDirectory(stock), []);
  }).pipe(Effect.provide(NodeServices.layer)),
);
