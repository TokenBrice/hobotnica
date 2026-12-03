#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { latestMigrationId } from "../src/persistence/Migrations.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { lock } from "proper-lockfile";

import { ServerCliBuildAssetMissingError, ServerCliCommandExitError } from "./cliErrors.ts";
import { syncClientDistAdditive } from "./syncClientDistAdditive.ts";

class ServerCliBuildLockError extends Schema.TaggedError<ServerCliBuildLockError>()(
  "ServerCliBuildLockError",
  { lockfilePath: Schema.String, cause: Schema.Defect() },
) {}

const encodeMetadata = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("../../..", import.meta.url))),
);

const runCommand = Effect.fn("runCommand")(function* (command: ChildProcess.StandardCommand) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);
  const exitCode = yield* child.exitCode;

  if (exitCode !== 0) {
    return yield* new ServerCliCommandExitError({
      command: command.command,
      args: command.args.map(String),
      cwd: command.options.cwd,
      exitCode,
    });
  }
});

const buildCmd = Command.make(
  "build",
  {
    verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
    clean: Flag.Boolean("clean").pipe(
      Flag.withDescription("Remove retired client assets for a release build."),
      Flag.withDefault(false),
    ),
  },
  (config) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repoRoot = yield* RepoRoot;
      const serverDir = path.join(repoRoot, "apps/server");
      const dist = path.join(serverDir, "dist");
      const clientTarget = path.join(dist, "client");
      const cockpitDist = path.join(repoRoot, "apps/cockpit/dist");
      const cockpitIndex = path.join(cockpitDist, "index.html");
      if (!(yield* fs.exists(cockpitIndex))) {
        return yield* new ServerCliBuildAssetMissingError({ assetPath: cockpitIndex });
      }

      const clean = config.clean || (yield* Config.Boolean("CI").pipe(Config.withDefault(false)));
      const staging = yield* fs.makeTempDirectoryScoped({ directory: serverDir, prefix: ".dist-" });
      yield* Effect.log("[cli] Running tsdown...");
      yield* runCommand(
        ChildProcess.make(process.execPath, ["--run", "build:bundle", "--", "--out-dir", staging], {
          cwd: serverDir,
          stdout: config.verbose ? "inherit" : "ignore",
          stderr: "inherit",
          shell: false,
        }),
      );

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const commitSha = (yield* spawner.string(
        ChildProcess.make("git", ["rev-parse", "HEAD"], { cwd: repoRoot }),
      )).trim();
      const random = yield* SecureRandom.SecureRandom;
      const metadata = yield* encodeMetadata({
        commitSha,
        artifactId: yield* random.uuidV4(),
        builtAt: DateTime.formatIso(yield* DateTime.now),
        schemaVersion: latestMigrationId,
      });
      yield* fs.writeFileString(path.join(staging, "build-info.json"), metadata + "\n");
      const outputs = new Set(yield* fs.readDirectory(staging));
      const entrypoints = ["bin.mjs", "process-launcher.mjs", "claude-history-worker.mjs"];
      for (const entry of entrypoints) {
        if (!outputs.has(entry)) {
          return yield* new ServerCliBuildAssetMissingError({
            assetPath: path.join(staging, entry),
          });
        }
      }
      const lockfilePath = path.join(serverDir, ".hobotnica", "dist.lock");
      yield* fs.makeDirectory(path.dirname(lockfilePath), { recursive: true });
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => lock(serverDir, { lockfilePath }),
          catch: (cause) => new ServerCliBuildLockError({ lockfilePath, cause }),
        }),
        (release) => Effect.promise(() => release()),
      );
      yield* fs.makeDirectory(dist, { recursive: true });
      // Install chunks before their entrypoints so a new process can always resolve its imports.
      for (const entry of [
        ...[...outputs].filter((entry) => !entrypoints.includes(entry)),
        ...entrypoints,
      ]) {
        yield* fs.rename(path.join(staging, entry), path.join(dist, entry));
      }
      yield* syncClientDistAdditive(cockpitDist, clientTarget, clean ? { retentionMs: 0 } : {});
      for (const entry of yield* fs.readDirectory(dist)) {
        if (entry !== "client" && !outputs.has(entry)) {
          yield* fs.remove(path.join(dist, entry), { recursive: true, force: true });
        }
      }

      yield* Effect.log("[cli] Bundled @hobotnica/cockpit into dist/client");
    }),
).pipe(Command.withDescription("Build the server package (tsdown + bundle cockpit client)."));

const cli = Command.make("cli").pipe(
  Command.withDescription("Hobotnica server build CLI."),
  Command.withSubcommands([buildCmd]),
);

Command.run(cli, { version: "0.0.0" }).pipe(
  Effect.scoped,
  Effect.provide([Logger.layer([Logger.consolePretty()]), NodeServices.layer, NodeCrypto.layer]),
  NodeRuntime.runMain,
);
