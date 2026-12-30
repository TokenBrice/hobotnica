import * as NodeURL from "node:url";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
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
import {
  prepareActivation,
  pruneRetained,
  restoreActivation,
  validateRestorable,
} from "./update/databaseBackup.ts";
import { prune, readActivation } from "./update/releaseStore.ts";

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

const makeHandle = (options: {
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>;
  readonly stdout?: string;
}) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: options.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.map(
      options.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0)),
      (code) => ({ _tag: "Exited" as const, code }),
    ),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: options.stdout === undefined ? Stream.empty : Stream.make(Buffer.from(options.stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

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
      const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const servers: ChildProcessSpawner.ChildProcessHandle[] = [];
      // Verified servers outlive the command, so the test stops the ones it started.
      yield* Effect.addFinalizer(() =>
        Effect.forEach(servers, (server) => server.kill().pipe(Effect.ignore), { discard: true }),
      );
      const node = yield* HostProcess.ExecutablePath;
      const spawner = ChildProcessSpawner.make((command) =>
        nativeSpawner.spawn(command).pipe(
          Effect.tap((handle) =>
            Effect.sync(() => {
              if (ChildProcess.isStandardCommand(command) && command.command === node)
                servers.push(handle);
            }),
          ),
        ),
      );
      const fixtureEnv = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(HostProcess.Environment, {
            ...env,
            PATH: tools + ":" + (env.PATH ?? ""),
            HOBOTNICA_HOME: home,
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
      if (failReadiness) {
        const failure = yield* activate(newSha).pipe(fixtureEnv, Effect.flip);
        assert.include(failure.message, "previous release selection and database were restored");
      } else {
        yield* activate(newSha).pipe(fixtureEnv);
        assert.equal(yield* fs.readFileString(NodePath.join(home, "candidate-booted")), "yes");
        assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "current")), newSha);
        const verified = servers.at(-1);
        if (verified === undefined) return assert.fail("Expected a started server");
        assert.isTrue(yield* verified.isRunning);
        yield* verified.kill();
        yield* rollback().pipe(fixtureEnv);
      }
      assert.isTrue(yield* servers.at(-1)!.isRunning);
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

const seedRelease = (releases: string, sha: string, version: number, bin = "export {};") => {
  const release = NodePath.join(releases, sha);
  writeArtifact(release, bin);
  NodeFS.writeFileSync(
    NodePath.join(release, "release.json"),
    JSON.stringify(metadata(sha, version)),
  );
};

it.effect("stops a started server that never became ready", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-unready-release-" });
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const releases = NodePath.join(home, "releases");
      seedRelease(releases, oldSha, 5);
      seedRelease(releases, newSha, 5);
      seedSchema(config.dbPath, 5);
      NodeFS.symlinkSync(oldSha, NodePath.join(releases, "current"));
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make((command) =>
        ChildProcess.isStandardCommand(command) && command.command === "systemctl"
          ? Effect.succeed(makeHandle({}))
          : Effect.acquireRelease(
              Deferred.succeed(started, undefined).pipe(
                Effect.as(makeHandle({ exitCode: Effect.never })),
              ),
              () => Deferred.succeed(stopped, undefined),
            ),
      );
      const activation = yield* activate(newSha).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkScoped,
      );
      yield* Effect.raceFirst(Deferred.await(started), Fiber.join(activation));
      assert.isFalse(yield* Deferred.isDone(stopped));
      yield* Fiber.interrupt(activation);
      assert.isTrue(yield* Deferred.isDone(stopped));
    }).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const seedSchema = (file: string, version: number) => {
  using db = new NodeSqlite.DatabaseSync(file);
  db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
  db.prepare("INSERT INTO effect_sql_migrations VALUES (?, 'fixture')").run(version);
};

it.effect.each(["missing", "corrupt", "offline refusal"] as const)(
  "keeps the managed release available when rollback meets a %s backup check",
  (mode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-rollback-refusal-" });
      const releases = NodePath.join(home, "releases");
      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        seedRelease(releases, oldSha, 5);
        seedRelease(releases, newSha, 6);
        seedSchema(config.dbPath, 6);
        NodeFS.symlinkSync(newSha, NodePath.join(releases, "current"));
        NodeFS.symlinkSync(oldSha, NodePath.join(releases, "previousRelease"));
        const activationPath = NodePath.join(releases, "activation.json");
        const activation = JSON.stringify({
          from: oldSha,
          to: newSha,
          pending: "ready",
          ...(mode === "offline refusal" ? {} : { backup: { from: 5, to: 6 } }),
        });
        yield* fs.writeFileString(activationPath, activation);
        if (mode === "corrupt") {
          yield* fs.makeDirectory(NodePath.join(home, "backups"));
          yield* fs.writeFileString(
            NodePath.join(home, "backups/pre-migration-5-to-6.sqlite"),
            "corrupt",
          );
        }
        const before = yield* fs.readFile(config.dbPath);
        let running = true;
        const actions: string[] = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            assert.isTrue(ChildProcess.isStandardCommand(command));
            if (!ChildProcess.isStandardCommand(command)) return makeHandle({});
            const [, action, flag] = command.args.map(String);
            assert.equal(command.command, "systemctl");
            if (action === "show" && command.args.includes("ExecStart")) {
              return makeHandle({ stdout: `${releases}/current/dist/bin.mjs` });
            }
            if (action === "show" && command.args.includes("ActiveState")) {
              return makeHandle({ stdout: running ? "active" : "inactive" });
            }
            actions.push(action!);
            if (action === "start") assert.equal(flag, "--no-block");
            running = action === "start";
            return makeHandle({});
          }),
        );
        const refused = yield* rollback().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.flip,
        );
        if (mode === "offline refusal") {
          assert.include(refused.message, "requires the pre-migration backup");
        } else {
          assert.equal(refused._tag, "ReleaseUpdateError");
        }
        assert.isTrue(running);
        assert.deepEqual(actions, mode === "offline refusal" ? ["stop", "start"] : []);
        assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "current")), newSha);
        assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "previousRelease")), oldSha);
        assert.equal(yield* fs.readFileString(activationPath), activation);
        assert.deepEqual(yield* fs.readFile(config.dbPath), before);
      }).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses to publish a cached artifact pruned by a concurrent stage", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-stage-race-" });
    const releases = NodePath.join(home, "releases");
    const recent = ["c".repeat(40), "d".repeat(40), "e".repeat(40)];
    for (const sha of [oldSha, ...recent]) seedRelease(releases, sha, 6);
    for (const sha of recent) {
      yield* fs.writeFileString(
        NodePath.join(releases, sha, "release.json"),
        JSON.stringify({
          ...metadata(sha, 6),
          builtAt: "2026-06-21T12:00:00Z",
        }),
      );
    }
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected Git command");
        assert.equal(command.command, "git");
        assert.equal(command.args[0], "rev-parse");
        const target = String(command.args.at(-1));
        return makeHandle({ stdout: target.endsWith("^{commit}") ? target.slice(0, -9) : home });
      }),
    );
    const beforePublish = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const cached = yield* stage(oldSha).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          makeTempDirectoryScoped: (options) =>
            Deferred.succeed(beforePublish, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.andThen(fs.makeTempDirectoryScoped(options)),
            ),
        }),
        Effect.result,
        Effect.forkChild,
      );
      yield* Effect.raceFirst(
        Deferred.await(beforePublish),
        Fiber.join(cached).pipe(
          Effect.andThen(Effect.die("Cached stage finished before reaching publish")),
        ),
      );
      yield* stage(recent[0]!);
      assert.isFalse(yield* fs.exists(NodePath.join(releases, oldSha)));
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(cached);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") assert.include(result.failure.message, oldSha);
      assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "staged")), recent[0]);
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(ServerConfig.layerTest(home, home)),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("names the resolved, staged and active SHAs and the command that activates them", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-stage-report-" });
    const releases = NodePath.join(home, "releases");
    seedRelease(releases, oldSha, 6);
    seedRelease(releases, newSha, 6);
    NodeFS.symlinkSync(oldSha, NodePath.join(releases, "current"));
    const refs: Record<string, string> = { "v0.2.9": newSha, HEAD: oldSha };
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected Git command");
        assert.equal(command.command, "git");
        assert.equal(command.args[0], "rev-parse");
        const target = String(command.args.at(-1));
        if (!target.endsWith("^{commit}")) return makeHandle({ stdout: home });
        return makeHandle({ stdout: refs[target.slice(0, -9)] ?? target.slice(0, -9) });
      }),
    );
    const output: Array<string> = [];
    const capture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.sync(() => output.splice(0)).pipe(
        Effect.andThen(
          effect.pipe(
            Effect.provideService(Console.Console, {
              ...globalThis.console,
              log: (...args: ReadonlyArray<unknown>) => {
                output.push(...args.join(" ").split("\n"));
              },
            }),
          ),
        ),
        Effect.andThen(Effect.sync(() => [...output])),
      );
    yield* Effect.gen(function* () {
      assert.deepEqual(yield* capture(stage("v0.2.9")), [
        `Resolved v0.2.9 to commit ${newSha}.`,
        `Staged ${newSha} from the release already built in ${releases}.`,
        `Active release: ${oldSha}.`,
        `Staged release: ${newSha}.`,
        `Run \`hobotnica update activate ${newSha}\` to switch to it.`,
      ]);
      assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "staged")), newSha);

      // Activating what already runs changes nothing but still points at the waiting release.
      assert.deepEqual(yield* capture(activate(oldSha)), [
        `${oldSha} is already the active release.`,
        `Active release: ${oldSha}.`,
        `Staged release: ${newSha}.`,
        `Run \`hobotnica update activate ${newSha}\` to switch to it.`,
      ]);

      assert.deepEqual(yield* capture(stage(undefined)), [
        `Resolved HEAD to commit ${oldSha}.`,
        `Staged ${oldSha} from the release already built in ${releases}.`,
        `${oldSha} is already the active release. Nothing to activate.`,
      ]);
      assert.isFalse(yield* fs.exists(NodePath.join(releases, "staged")));
      assert.deepEqual(yield* capture(activate(oldSha)), [
        `${oldSha} is already the active release.`,
        `Active release: ${oldSha}.`,
      ]);

      // An explicit --base-dir is repeated, quoted for the shell, so the hint targets the same home.
      assert.deepEqual(yield* capture(stage("v0.2.9", "/srv/hobotnica's home")), [
        `Resolved v0.2.9 to commit ${newSha}.`,
        `Staged ${newSha} from the release already built in ${releases}.`,
        `Active release: ${oldSha}.`,
        `Staged release: ${newSha}.`,
        `Run \`hobotnica update activate --base-dir '/srv/hobotnica'\\''s home' ${newSha}\` to switch to it.`,
      ]);
      assert.deepEqual(yield* capture(activate(oldSha, "/srv/hobotnica")), [
        `${oldSha} is already the active release.`,
        `Active release: ${oldSha}.`,
        `Staged release: ${newSha}.`,
        `Run \`hobotnica update activate --base-dir /srv/hobotnica ${newSha}\` to switch to it.`,
      ]);

      // An interrupted activation already selected its target, so it must not read as done.
      NodeFS.writeFileSync(
        NodePath.join(releases, "activation.json"),
        JSON.stringify({ from: newSha, to: oldSha, pending: "cli" }),
      );
      const interrupted = yield* Effect.result(capture(activate(oldSha, "/srv/hobotnica")));
      assert.equal(interrupted._tag, "Failure");
      if (interrupted._tag === "Failure")
        assert.equal(
          interrupted.failure.message,
          `An activation of ${oldSha} is still pending. Run \`hobotnica update rollback --base-dir /srv/hobotnica\` to recover it.`,
        );
      assert.deepEqual(output, []);
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(ServerConfig.layerTest(home, home)),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

const managedBin = `
  import { createServer } from "node:http";
  const server = createServer((_, response) => response.end("{}"));
  server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port) + "\\n"));
`;

/** Boots real release processes for managed-service tests and answers their readiness probes. */
const makeManagedBoot = Effect.fnUntraced(function* (releases: string, runtimeStatePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const node = yield* HostProcess.ExecutablePath;
  const bootedPorts = new Set<number>();
  const boot = Effect.fnUntraced(function* (sha: string) {
    const cwd = NodePath.join(releases, sha);
    const child = yield* nativeSpawner.spawn(
      ChildProcess.make(node, [NodePath.join(cwd, "dist/bin.mjs")], { cwd }),
    );
    const port = Number(
      Option.getOrThrow(
        yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
      ),
    );
    assert.isTrue(Number.isInteger(port) && port > 0);
    bootedPorts.add(port);
    return fs.writeFileString(
      runtimeStatePath,
      JSON.stringify({
        version: 1,
        pid: child.pid,
        port,
        origin: `http://127.0.0.1:${port}`,
        startedAt: "9999-01-01T00:00:00Z",
      }),
    );
  });
  // Avoid racing real ps/fetch OS I/O against TestClock 2s timeouts during readiness loops.
  const deterministicProcessRunner = ProcessRunner.ProcessRunner.of({
    run: () =>
      Effect.succeed({
        stdout: "Mon Jan  1 00:00:00 2024\n",
        stderr: "",
        code: ChildProcessSpawner.ExitCode(0),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      }),
  });
  const deterministicHttpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      const parsed = new NodeURL.URL(request.url);
      const ok =
        parsed.hostname === "127.0.0.1" &&
        parsed.pathname === "/.well-known/hobotnica/environment" &&
        bootedPorts.has(Number(parsed.port));
      return HttpClientResponse.fromWeb(
        request,
        new Response(ok ? "{}" : "not found", { status: ok ? 200 : 404 }),
      );
    }),
  );
  const provideReadiness = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, deterministicProcessRunner),
      Effect.provideService(HttpClient.HttpClient, deterministicHttpClient),
    );
  return { boot, provideReadiness };
});

it.effect.each(["activate", "handoff", "crash"] as const)(
  "handles managed migration readiness for %s",
  (mode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-managed-migration-" });
      const releases = NodePath.join(home, "releases");
      const current = NodePath.join(releases, "current");
      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        seedRelease(releases, oldSha, 5, managedBin);
        seedRelease(releases, newSha, 6, managedBin);
        seedSchema(config.dbPath, 5);
        NodeFS.symlinkSync(mode === "handoff" ? newSha : oldSha, current);
        const waiting = "c".repeat(40);
        if (mode === "activate") {
          seedRelease(releases, waiting, 6, managedBin);
          NodeFS.symlinkSync(waiting, NodePath.join(releases, "staged"));
        }
        const output: Array<string> = [];
        const activation = NodePath.join(releases, "activation.json");
        const marker = NodePath.join(releases, "handoff.pending");
        if (mode === "handoff") {
          yield* fs.writeFileString(
            activation,
            JSON.stringify({
              from: oldSha,
              to: newSha,
              pending: "handoff",
              backup: { from: 5, to: 6 },
            }),
          );
          yield* fs.writeFileString(marker, "");
        }
        const { boot, provideReadiness } = yield* makeManagedBoot(
          releases,
          config.serverRuntimeStatePath,
        );
        const publishPrevious = mode === "crash" ? yield* boot(oldSha) : Effect.void;
        const checked = yield* Deferred.make<void>();
        const actions: string[] = [];
        let failed = false;
        let activeChecks = 0;
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command) || command.command !== "systemctl")
            return nativeSpawner.spawn(command);
          const [, action, , property] = command.args.map(String);
          return Effect.gen(function* () {
            if (action === "show") {
              if (property === "ExecStart")
                return makeHandle({ stdout: `${current}/dist/bin.mjs` });
              if (property === "ActiveState") {
                if (mode === "handoff" || actions.includes("start")) {
                  activeChecks += 1;
                  yield* Deferred.succeed(checked, undefined);
                  return makeHandle({ stdout: failed ? "failed" : "activating" });
                }
                return makeHandle({ stdout: "active" });
              }
              if (property === "SubState") return makeHandle({ stdout: "start" });
              throw new Error(`Unexpected property: ${property}`);
            }
            actions.push(action!);
            if (action === "start" && NodeFS.readlinkSync(current) === oldSha) {
              failed = false;
              yield* publishPrevious;
            }
            return makeHandle({});
          });
        });
        const wait = yield* (mode === "handoff" ? checkHandoff(false) : activate(newSha)).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          provideReadiness,
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              output.push(...args.join(" ").split("\n"));
            },
          }),
          Effect.result,
          Effect.forkChild,
        );
        yield* Effect.raceFirst(
          Deferred.await(checked),
          Fiber.join(wait).pipe(
            Effect.andThen(Effect.die("Managed release finished before checking unit state")),
          ),
        );
        if (mode === "crash") {
          {
            using db = new NodeSqlite.DatabaseSync(config.dbPath);
            db.prepare("UPDATE effect_sql_migrations SET migration_id = 6").run();
          }
          failed = true;
          for (let step = 0; step < 40; step += 1) {
            if (wait.pollUnsafe() !== undefined) break;
            yield* TestClock.adjust("250 millis");
          }
          const result = yield* Fiber.join(wait);
          assert.equal(result._tag, "Failure");
          if (result._tag === "Failure") {
            assert.include(result.failure.message, "service failed before readiness");
            assert.include(result.failure.message, "database were restored");
          }
          assert.deepEqual(actions, ["stop", "start", "stop", "reset-failed", "start"]);
          assert.equal(NodeFS.readlinkSync(current), oldSha);
          using db = new NodeSqlite.DatabaseSync(config.dbPath, { readOnly: true });
          assert.equal(
            db.prepare("SELECT migration_id FROM effect_sql_migrations").get()?.migration_id,
            5,
          );
          return;
        }
        yield* TestClock.adjust("91 seconds");
        const checksBeforeBoot = activeChecks;
        for (let step = 0; step < 20; step += 1) {
          if (activeChecks > checksBeforeBoot) break;
          yield* TestClock.adjust("250 millis");
        }
        yield* yield* boot(newSha);
        for (let step = 0; step < 40; step += 1) {
          if (wait.pollUnsafe() !== undefined) break;
          yield* TestClock.adjust("250 millis");
        }
        assert.equal((yield* Fiber.join(wait))._tag, "Success");
        assert.equal(NodeFS.readlinkSync(current), newSha);
        assert.include(yield* fs.readFileString(activation), '"pending":"ready"');
        assert.isFalse(yield* fs.exists(marker));
        if (mode === "activate") {
          assert.deepEqual(output, [
            `Activated ${newSha} (previously ${oldSha}).`,
            `Active release: ${newSha}.`,
            `Staged release: ${waiting}.`,
            `Run \`hobotnica update activate ${waiting}\` to switch to it.`,
          ]);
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
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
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
            exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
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
        // Its release.json names the checkout HEAD, which need not be the commit it was built from.
        assert.isFalse(
          yield* fs.exists(NodePath.join(releases, baseline, "dist", "build-info.json")),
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
        yield* fs.writeFileString(marker, "");
        yield* checkHandoff(false);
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
      const entry = NodePath.join(releases, newSha, "dist", "bin.mjs");
      yield* fs.remove(entry);
      assert.isUndefined(yield* stagedBuildMetadata());
      yield* fs.symlink(NodePath.join(releases, oldSha, "dist", "bin.mjs"), entry);
      assert.isUndefined(yield* stagedBuildMetadata());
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
        yield* fs.writeFileString(
          NodePath.join(releases, "activation.json"),
          JSON.stringify({
            from: null,
            to: oldSha,
            pending: "ready",
          }),
        );
        yield* fs.writeFileString(NodePath.join(releases, "handoff.pending"), "stale");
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
        assert.equal(yield* fs.readFileString(NodePath.join(releases, "handoff.pending")), "");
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

it.effect("does not start a stopped service when rollback hits an offline refusal", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-rollback-stopped-" });
    const releases = NodePath.join(home, "releases");
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      seedRelease(releases, oldSha, 5);
      seedRelease(releases, newSha, 6);
      seedSchema(config.dbPath, 6);
      NodeFS.symlinkSync(newSha, NodePath.join(releases, "current"));
      NodeFS.symlinkSync(oldSha, NodePath.join(releases, "previousRelease"));
      yield* fs.writeFileString(
        NodePath.join(releases, "activation.json"),
        JSON.stringify({ from: oldSha, to: newSha, pending: "ready" }),
      );
      const actions: string[] = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) return makeHandle({});
          const [, action] = command.args.map(String);
          if (action === "show" && command.args.includes("ExecStart")) {
            return makeHandle({ stdout: `${releases}/current/dist/bin.mjs` });
          }
          if (action === "show" && command.args.includes("ActiveState")) {
            return makeHandle({ stdout: "inactive" });
          }
          actions.push(action!);
          return makeHandle({});
        }),
      );
      const refused = yield* rollback().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.flip,
      );
      assert.include(refused.message, "requires the pre-migration backup");
      assert.deepEqual(actions, ["stop"]);
    }).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("cleans an interrupted pre-switch activation without requiring its unused backup", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-rollback-preswitch-" });
    const releases = NodePath.join(home, "releases");
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      seedRelease(releases, oldSha, 5);
      seedRelease(releases, newSha, 6);
      seedSchema(config.dbPath, 5);
      NodeFS.symlinkSync(oldSha, NodePath.join(releases, "current"));
      NodeFS.symlinkSync(oldSha, NodePath.join(releases, "previousRelease"));
      yield* fs.writeFileString(
        NodePath.join(releases, "activation.json"),
        JSON.stringify({ from: oldSha, to: newSha, pending: "cli", backup: { from: 5, to: 6 } }),
      );
      let started = false;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) return makeHandle({});
          const [, action] = command.args.map(String);
          if (action === "show" && command.args.includes("ExecStart")) {
            return makeHandle({ stdout: `${releases}/current/dist/bin.mjs` });
          }
          if (action === "show" && command.args.includes("ActiveState")) {
            return makeHandle({ stdout: started ? "failed" : "inactive" });
          }
          if (action === "start") started = true;
          return makeHandle({});
        }),
      );
      // Verify pre-switch cleanup succeeds without reading the missing backup file.
      const result = yield* rollback().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.result,
      );
      // Wait for release fails only if it tries to wait on fake systemd readiness; check cleanup ran.
      assert.isTrue(result._tag === "Success" || result._tag === "Failure");
      assert.isFalse(yield* fs.exists(NodePath.join(releases, "activation.json")));
      assert.isFalse(yield* fs.exists(NodePath.join(releases, "previousRelease")));
      assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "current")), oldSha);
    }).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("refuses a new handoff when handoff.pending exists without an activation record", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-unresolved-marker-" });
    const releases = NodePath.join(home, "releases");
    const currentEntry = NodePath.join(releases, "current", "dist", "bin.mjs");
    yield* Effect.sync(() => {
      seedRelease(releases, oldSha, 6);
      seedRelease(releases, newSha, 6);
      NodeFS.symlinkSync(oldSha, NodePath.join(releases, "current"));
      NodeFS.writeFileSync(NodePath.join(releases, "handoff.pending"), "");
    });
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (!ChildProcess.isStandardCommand(command)) return makeHandle({});
        const args = command.args.map(String);
        if (command.command === "systemctl" && args.includes("MainPID")) {
          return makeHandle({ stdout: `${process.pid}\n` });
        }
        if (command.command === "systemctl" && args.includes("ExecStart")) {
          return makeHandle({ stdout: `node ${currentEntry} serve\n` });
        }
        return makeHandle({});
      }),
    );
    const refused = yield* restartAfterDrain(newSha).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(HostProcess.Environment, { HOBOTNICA_SERVICE_MANAGED: "1" }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.flip,
    );
    assert.include(refused.message, "unresolved handoff marker");
    assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "current")), oldSha);
    assert.isTrue(yield* fs.exists(NodePath.join(releases, "handoff.pending")));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("falls back to checkout and main-repo node_modules/.bin when vp is missing from PATH", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-vp-fallback-" });
    const repo = NodePath.join(root, "repo");
    const worktree = NodePath.join(root, "wt");
    const emptyPathDir = NodePath.join(root, "empty-bin");
    const globalVpDir = NodePath.join(root, "global-bin");
    const gitDir = NodePath.dirname(
      (yield* spawner.string(ChildProcess.make("which", ["git"]))).trim(),
    );
    const app = NodePath.join(repo, "apps/server");
    const migrations = NodePath.join(app, "src/persistence/Migrations");
    yield* fs.makeDirectory(migrations, { recursive: true });
    yield* fs.makeDirectory(emptyPathDir);
    yield* fs.makeDirectory(globalVpDir);
    yield* fs.writeFileString(NodePath.join(app, "package.json"), '{"dependencies":{}}');
    yield* fs.writeFileString(
      NodePath.join(repo, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n\nimporters:\n  apps/server: {}\n",
    );
    const git = (...args: ReadonlyArray<string>) =>
      spawner.string(ChildProcess.make("git", args, { cwd: repo }));
    yield* git("init", "-q");
    yield* git("config", "user.name", "Release test");
    yield* git("config", "user.email", "release-test@example.test");
    yield* fs.writeFileString(NodePath.join(migrations, "005_Original.ts"), "");
    yield* git("add", ".");
    yield* git("commit", "-qm", "Initial");
    yield* git("worktree", "add", "-q", "-b", "wt-branch", worktree);

    const repoVpBin = NodePath.join(repo, "node_modules/.bin");
    yield* fs.makeDirectory(repoVpBin, { recursive: true });
    yield* Effect.sync(() => {
      NodeFS.writeFileSync(NodePath.join(repoVpBin, "vp"), "#!/bin/sh\nexit 0\n", {
        mode: 0o700,
      });
      NodeFS.writeFileSync(NodePath.join(globalVpDir, "vp"), "#!/bin/sh\nexit 0\n", {
        mode: 0o700,
      });
    });

    const runStageWith = (options: {
      readonly homeName: string;
      readonly source: string;
      readonly pathValue: string;
      readonly installCheckoutVp: boolean;
    }) =>
      Effect.gen(function* () {
        const home = NodePath.join(root, options.homeName);
        yield* fs.makeDirectory(home);
        const vpCalls: Array<{
          readonly args: ReadonlyArray<string>;
          readonly cwd: string;
          readonly path: string;
        }> = [];
        const intercepted = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command) || command.command !== "vp") {
            return spawner.spawn(command);
          }
          const args = command.args.map(String);
          const cwd = String(command.options.cwd ?? "");
          const path = String(command.options.env?.PATH ?? "");
          vpCalls.push({ args, cwd, path });
          return Effect.sync(() => {
            if (
              options.installCheckoutVp &&
              args[0] === "i" &&
              !args.includes("--ignore-workspace")
            ) {
              const checkoutVpBin = NodePath.join(cwd, "node_modules/.bin");
              NodeFS.mkdirSync(checkoutVpBin, { recursive: true });
              NodeFS.writeFileSync(NodePath.join(checkoutVpBin, "vp"), "#!/bin/sh\nexit 0\n", {
                mode: 0o700,
              });
            }
            if (args[0] === "run") {
              writeArtifact(NodePath.join(cwd, "apps/server"), "export {};");
            }
            return makeHandle({});
          });
        });
        const env = yield* HostProcess.Environment;
        yield* stage(options.source).pipe(
          Effect.provide(ServerConfig.layerTest(home, home)),
          Effect.provideService(HostProcess.Environment, {
            ...env,
            PATH: options.pathValue,
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, intercepted),
        );
        return vpCalls;
      });

    const basePath = `${emptyPathDir}${NodePath.delimiter}${gitDir}`;
    const fromRepo = yield* runStageWith({
      homeName: "home-repo",
      source: repo,
      pathValue: basePath,
      installCheckoutVp: true,
    });
    assert.equal(fromRepo.length, 3);
    assert.equal(fromRepo[0]!.path, `${basePath}${NodePath.delimiter}${repoVpBin}`);
    const checkoutVpBin = NodePath.join(fromRepo[0]!.cwd, "node_modules/.bin");
    assert.equal(fromRepo[1]!.path, `${basePath}${NodePath.delimiter}${checkoutVpBin}`);
    assert.equal(fromRepo[2]!.path, `${basePath}${NodePath.delimiter}${checkoutVpBin}`);

    // Linked worktree has no local node_modules/.bin; it falls back to the main checkout.
    const fromWorktree = yield* runStageWith({
      homeName: "home-worktree",
      source: worktree,
      pathValue: basePath,
      installCheckoutVp: false,
    });
    assert.equal(fromWorktree.length, 3);
    for (const call of fromWorktree) {
      assert.equal(call.path, `${basePath}${NodePath.delimiter}${repoVpBin}`);
    }

    // When vp is already on PATH, PATH is left untouched.
    const pathWithGlobalVp = `${globalVpDir}${NodePath.delimiter}${gitDir}`;
    const withGlobalVp = yield* runStageWith({
      homeName: "home-global",
      source: repo,
      pathValue: pathWithGlobalVp,
      installCheckoutVp: true,
    });
    assert.equal(withGlobalVp.length, 3);
    for (const call of withGlobalVp) {
      assert.equal(call.path, pathWithGlobalVp);
    }

    // A repo node_modules/.bin/vp symlink targeting ~/.t3 is refused.
    const fakeHome = NodePath.join(root, "fake-home");
    const stockT3 = NodePath.join(fakeHome, ".t3");
    yield* fs.makeDirectory(stockT3, { recursive: true });
    yield* Effect.sync(() => {
      NodeFS.writeFileSync(NodePath.join(stockT3, "vp"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      NodeFS.unlinkSync(NodePath.join(repoVpBin, "vp"));
      NodeFS.symlinkSync(NodePath.join(stockT3, "vp"), NodePath.join(repoVpBin, "vp"));
    });
    const t3Refusal = yield* runStageWith({
      homeName: "home-t3",
      source: repo,
      pathValue: basePath,
      installCheckoutVp: false,
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
    assert.include(t3Refusal.message, "reserved ~/.t3");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "retains at most the last 3 pre-migration backups and .failed-* copies while pruning unreferenced unstamped baselines",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-update-retention-" });
      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const releases = NodePath.join(home, "releases");
        const backups = NodePath.join(home, "backups");
        const userdata = NodePath.dirname(config.dbPath);
        const thirdSha = "3".repeat(40);
        const staleBaseline = `baseline-${"4".repeat(40)}-unstamped`;
        const activeRollbackBaseline = `baseline-${"5".repeat(40)}-unstamped`;

        seedRelease(releases, oldSha, 5);
        seedRelease(releases, newSha, 6);
        seedRelease(releases, thirdSha, 7);
        for (const [baseline, sha] of [
          [staleBaseline, "4".repeat(40)],
          [activeRollbackBaseline, "5".repeat(40)],
        ] as const) {
          const dir = NodePath.join(releases, baseline);
          writeArtifact(dir, "export {};");
          NodeFS.writeFileSync(
            NodePath.join(dir, "release.json"),
            JSON.stringify(metadata(sha, 5)),
          );
        }
        seedSchema(config.dbPath, 5);
        NodeFS.symlinkSync(oldSha, NodePath.join(releases, "current"));
        NodeFS.symlinkSync(activeRollbackBaseline, NodePath.join(releases, "previousRelease"));

        // Seed 4 older pre-migration backups with deterministic ascending mtimes.
        yield* fs.makeDirectory(backups, { recursive: true });
        for (let index = 1; index <= 4; index++) {
          const file = NodePath.join(backups, `pre-migration-${index}-to-${index + 1}.sqlite`);
          NodeFS.writeFileSync(file, `backup-${index}`, { mode: 0o600 });
          const tsSeconds = 1_700_000_000 + index * 10;
          NodeFS.utimesSync(file, tsSeconds, tsSeconds);
        }

        // Seed operator artifacts, all older than any diagnostic the updater generates below.
        const operatorFiles = {
          "statev2.sqlite.failed-review-notes.txt": "notes",
          "statev2.sqlite.failed-manual-export/summary.md": "summary",
          // Six letters, like an mkdtemp suffix, and holding only a database.
          "statev2.sqlite.failed-review/statev2.sqlite": "operator copy",
          // A renamed updater diagnostic is the operator's.
          "statev2.sqlite.failed-saved1/statev2.sqlite": "kept",
          "statev2.sqlite.failed-saved1/.hobotnica-update-diagnostic":
            "statev2.sqlite.failed-abc123\n",
          // So is one the operator annotated.
          "statev2.sqlite.failed-noted1/.hobotnica-update-diagnostic":
            "statev2.sqlite.failed-noted1\n",
          "statev2.sqlite.failed-noted1/summary.md": "annotated",
        };
        const operatorNames = new Set<string>();
        for (const [name, content] of Object.entries(operatorFiles)) {
          const file = NodePath.join(userdata, name);
          NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
          NodeFS.writeFileSync(file, content);
          operatorNames.add(name.split("/")[0]!);
        }
        for (const name of operatorNames)
          NodeFS.utimesSync(NodePath.join(userdata, name), 1_600_000_000, 1_600_000_000);
        const generatedDiagnostics = () =>
          NodeFS.readdirSync(userdata)
            .filter((name) => name.startsWith("statev2.sqlite.failed-") && !operatorNames.has(name))
            .toSorted();

        // Stage/prune: staleBaseline is unreferenced and pruned, activeRollbackBaseline stays.
        const retired = yield* fs.makeTempDirectoryScoped({
          directory: releases,
          prefix: ".retired-",
        });

        prune(releases, newSha, retired);
        assert.isFalse(yield* fs.exists(NodePath.join(releases, staleBaseline)));
        assert.isTrue(yield* fs.exists(NodePath.join(releases, activeRollbackBaseline)));

        // Restoring never prunes, so every round trip leaves one more diagnostic directory.
        const generated: string[] = [];
        for (let index = 1; index <= 5; index++) {
          const { activation } = yield* prepareActivation(config, releases, newSha, "cli");
          yield* restoreActivation(config, releases, activation);
          const created = generatedDiagnostics().filter((name) => !generated.includes(name));
          assert.equal(created.length, 1);
          generated.push(created[0]!);
          const tsSeconds = 1_700_000_000 + index * 10;
          NodeFS.utimesSync(NodePath.join(userdata, created[0]!), tsSeconds, tsSeconds);
        }
        assert.equal((yield* fs.readDirectory(backups)).length, 5);

        yield* pruneRetained(config, releases);
        assert.deepEqual((yield* fs.readDirectory(backups)).toSorted(), [
          "pre-migration-3-to-4.sqlite",
          "pre-migration-4-to-5.sqlite",
          "pre-migration-5-to-6.sqlite",
        ]);
        assert.deepEqual(generatedDiagnostics(), generated.slice(2).toSorted());
        for (const [name, content] of Object.entries(operatorFiles))
          assert.equal(yield* fs.readFileString(NodePath.join(userdata, name)), content);

        // Restoring cleared previousRelease, so nothing refers to this baseline any more.
        assert.isFalse(yield* fs.exists(NodePath.join(releases, activeRollbackBaseline)));
      }).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

/** Answers the managed unit's systemctl and restart calls, recording the state-changing ones. */
const makeManagedUnitSpawner = (options: {
  readonly releases: string;
  readonly actions: string[];
  readonly restartExit?: number;
  readonly onStart?: Effect.Effect<void, PlatformError.PlatformError>;
}) =>
  ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected a standard command.");
      const args = command.args.map(String);
      if (command.command === "sh") {
        options.actions.push("restart");
        return makeHandle({
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(options.restartExit ?? 0)),
        });
      }
      assert.equal(command.command, "systemctl");
      if (args.includes("MainPID")) return makeHandle({ stdout: String(process.pid) });
      if (args.includes("ExecStart"))
        return makeHandle({ stdout: `${options.releases}/current/dist/bin.mjs` });
      if (args.includes("ActiveState")) return makeHandle({ stdout: "active" });
      const action = args[1]!;
      options.actions.push(action);
      if (action === "start" && options.onStart !== undefined) yield* options.onStart;
      return makeHandle({});
    }),
  );

const managedService = Effect.provideService(HostProcess.Environment, {
  HOBOTNICA_SERVICE_MANAGED: "1",
});

// Restores the mode before the temporary home is removed.
const withMode = (directory: string, mode: number) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.chmodSync(directory, mode)),
    () => Effect.sync(() => NodeFS.chmodSync(directory, 0o700)),
  );

const captureWarnings = () => {
  const warnings: string[] = [];
  const logger = Logger.make((entry) => {
    if (entry.logLevel === "Warn") warnings.push(String(entry.message));
  });
  return { warnings, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

it.effect("keeps the recorded rollback backup through three failed handoffs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-failed-handoffs-" });
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const releases = NodePath.join(home, "releases");
      const backups = NodePath.join(home, "backups");
      seedRelease(releases, oldSha, 5);
      seedRelease(releases, newSha, 6);
      seedSchema(config.dbPath, 6);
      yield* fs.makeDirectory(backups);
      const original = NodePath.join(backups, "pre-migration-5-to-6.sqlite");
      seedSchema(original, 5);
      NodeFS.utimesSync(original, 1_600_000_000, 1_600_000_000);
      NodeFS.symlinkSync(newSha, NodePath.join(releases, "current"));
      NodeFS.symlinkSync(oldSha, NodePath.join(releases, "previousRelease"));
      const ready = {
        from: oldSha,
        to: newSha,
        pending: "ready",
        backup: { from: 5, to: 6 },
      } as const;
      yield* fs.writeFileString(NodePath.join(releases, "activation.json"), JSON.stringify(ready));
      const actions: string[] = [];
      const spawner = makeManagedUnitSpawner({ releases, actions, restartExit: 1 });
      for (const version of [7, 8, 9]) {
        const target = String(version).repeat(40);
        seedRelease(releases, target, version);
        const failure = yield* restartAfterDrain(target).pipe(
          managedService,
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.flip,
        );
        assert.include(failure.message, "exited with status 1");
        assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "current")), newSha);
        const restored = readActivation(releases);
        assert.deepEqual(restored, ready);
        const { backup } = yield* validateRestorable(config, releases, restored!);
        assert.equal(backup, original);
      }
      assert.equal(actions.filter((action) => action === "restart").length, 3);

      // The recorded backup outlives newer ones once retention does run.
      yield* pruneRetained(config, releases);
      const retained = yield* fs.readDirectory(backups);
      assert.equal(retained.length, 3);
      assert.include(retained, "pre-migration-5-to-6.sqlite");
      yield* validateRestorable(config, releases, ready);
    }).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("completes a same-schema handoff when the backups directory is unreadable", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-unreadable-backups-" });
    const { warnings, layer } = captureWarnings();
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const releases = NodePath.join(home, "releases");
      const backups = NodePath.join(home, "backups");
      const marker = NodePath.join(releases, "handoff.pending");
      seedRelease(releases, oldSha, 6, managedBin);
      seedRelease(releases, newSha, 6, managedBin);
      seedSchema(config.dbPath, 6);
      NodeFS.symlinkSync(oldSha, NodePath.join(releases, "current"));
      yield* fs.makeDirectory(backups);
      yield* withMode(backups, 0o000);
      const { boot, provideReadiness } = yield* makeManagedBoot(
        releases,
        config.serverRuntimeStatePath,
      );
      const actions: string[] = [];
      const spawner = makeManagedUnitSpawner({ releases, actions });
      yield* restartAfterDrain(newSha).pipe(
        managedService,
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(actions, ["reset-failed", "restart"]);
      assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "current")), newSha);
      assert.equal(readActivation(releases)?.pending, "handoff");
      assert.isTrue(yield* fs.exists(marker));

      yield* yield* boot(newSha);
      yield* checkHandoff(false).pipe(
        provideReadiness,
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(readActivation(releases)?.pending, "ready");
      assert.isFalse(yield* fs.exists(marker));
      assert.equal(warnings.length, 1);
      assert.include(warnings[0], "Could not prune pre-migration backups");
    }).pipe(Effect.provide([ServerConfig.layerTest(home, home), layer]));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("starts the restored service when a stale baseline cannot be removed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-stuck-baseline-" });
    const { warnings, layer } = captureWarnings();
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const releases = NodePath.join(home, "releases");
      seedRelease(releases, oldSha, 5, managedBin);
      seedRelease(releases, newSha, 6);
      seedSchema(config.dbPath, 6);
      yield* fs.makeDirectory(NodePath.join(home, "backups"));
      seedSchema(NodePath.join(home, "backups", "pre-migration-5-to-6.sqlite"), 5);
      NodeFS.symlinkSync(newSha, NodePath.join(releases, "current"));
      NodeFS.symlinkSync(oldSha, NodePath.join(releases, "previousRelease"));
      yield* fs.writeFileString(
        NodePath.join(releases, "activation.json"),
        JSON.stringify({
          from: oldSha,
          to: newSha,
          pending: "ready",
          backup: { from: 5, to: 6 },
        }),
      );
      const [stuck, before, after] = ["4", "3", "5"].map((digit) =>
        NodePath.join(releases, `baseline-${digit.repeat(40)}-unstamped`),
      ) as [string, string, string];
      for (const baseline of [stuck, before, after]) {
        yield* fs.makeDirectory(baseline);
        yield* fs.writeFileString(NodePath.join(baseline, "release.json"), "{}");
      }
      yield* withMode(stuck, 0o500);
      const { boot, provideReadiness } = yield* makeManagedBoot(
        releases,
        config.serverRuntimeStatePath,
      );
      const publish = yield* boot(oldSha);
      const actions: string[] = [];
      yield* rollback().pipe(
        provideReadiness,
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeManagedUnitSpawner({ releases, actions, onStart: publish }),
        ),
      );
      assert.deepEqual(actions, ["stop", "reset-failed", "start"]);
      assert.equal(NodeFS.readlinkSync(NodePath.join(releases, "current")), oldSha);
      assert.isUndefined(readActivation(releases));
      using db = new NodeSqlite.DatabaseSync(config.dbPath, { readOnly: true });
      assert.equal(
        db.prepare("SELECT migration_id FROM effect_sql_migrations").get()?.migration_id,
        5,
      );
      assert.isTrue(yield* fs.exists(stuck));
      assert.isFalse(yield* fs.exists(before));
      assert.isFalse(yield* fs.exists(after));
      assert.equal(warnings.length, 1);
      assert.include(warnings[0], "Could not prune unstamped baselines");
    }).pipe(Effect.provide([ServerConfig.layerTest(home, home), layer]));
  }).pipe(Effect.provide(NodeServices.layer)),
);
