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
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { lock } from "proper-lockfile";

import { findEsmImportsOfExternalPackages } from "../../../scripts/lib/cli-executable-imports.ts";
import { injectLinuxArm64Sea } from "../../../scripts/lib/linux-arm64-sea.ts";
import rootPackageJson from "../../../package.json" with { type: "json" };
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { resolveSpawnCommand } from "@hobotnica/shared/shell";
import {
  ServerCliBootstrapTooLargeError,
  ServerCliBuildAssetMissingError,
  ServerCliCommandExitError,
  ServerCliExecutableImportError,
} from "./cliErrors.ts";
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

      const workerChunk = [...outputs].find((entry) => /^Entry-[\w-]+\.mjs$/.test(entry));
      if (
        workerChunk === undefined ||
        !(yield* fs.readFileString(path.join(staging, workerChunk))).includes(
          "runProviderWorkerCli",
        )
      ) {
        return yield* new ServerCliBuildAssetMissingError({
          assetPath: path.join(staging, "Entry-*.mjs (__provider-worker)"),
        });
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

const buildExeCmd = Command.make(
  "build-exe",
  {
    verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
    target: Flag.String("target").pipe(
      Flag.withDescription(
        "Cross-build for <platform>-<arch> in nodejs.org naming (for example darwin-x64); defaults to the host.",
      ),
      Flag.optional,
    ),
  },
  (config) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repoRoot = yield* RepoRoot;
      const serverDir = path.join(repoRoot, "apps/server");

      yield* Effect.log("[cli] Building single-executable...");
      const target = Option.getOrUndefined(config.target);
      // TEMPORARY one-time Node fix. Remove when fixed: https://github.com/nodejs/node/issues/67048
      const linuxArm64 =
        !target &&
        (yield* HostProcess.Platform) === "linux" &&
        (yield* HostProcess.Architecture) === "arm64";
      const spawnCommand = yield* resolveSpawnCommand("vp", ["pack"]);
      const cliAssetDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-cli-asset-" });
      const pack = (packMode: "bundle" | "bootstrap" | "1") =>
        runCommand(
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            cwd: serverDir,
            env: {
              ...process.env,
              HOBOTNICA_PACK_EXE: packMode,
              HOBOTNICA_CLI_ASSET_DIR: cliAssetDir,
              HOBOTNICA_PACK_EXE_TARGET: target ?? "",
            },
            stdout: config.verbose ? "inherit" : "ignore",
            stderr: "inherit",
            shell: spawnCommand.shell,
          }),
        );

      yield* pack("bundle");
      const cliMainPath = path.join(cliAssetDir, "binMain.mjs");
      yield* pack(linuxArm64 ? "bootstrap" : "1");

      // Executables reject non-builtin imports even when bundling succeeds; inspect the emitted graph.
      const bootstrapPath = path.join(serverDir, "dist-exe/bin.mjs");
      for (const bundlePath of [bootstrapPath, cliMainPath]) {
        const specifiers = findEsmImportsOfExternalPackages(yield* fs.readFileString(bundlePath));
        if (specifiers.length > 0) {
          return yield* new ServerCliExecutableImportError({ bundlePath, specifiers });
        }
      }
      // The service launcher's memory win depends on the CLI staying out of the bootstrap.
      const bootstrapBytes = (yield* fs.stat(bootstrapPath)).size;
      if (bootstrapBytes > 1024 * 1024) {
        return yield* new ServerCliBootstrapTooLargeError({
          bootstrapPath,
          bytes: Number(bootstrapBytes),
        });
      }
      // TEMPORARY one-time Node fix. Remove when fixed: https://github.com/nodejs/node/issues/67048
      if (linuxArm64) {
        yield* injectLinuxArm64Sea({
          bundlePath: bootstrapPath,
          cliAssetPath: cliMainPath,
          outputPath: path.join(serverDir, "dist-exe/hobotnica"),
          nodeVersion: rootPackageJson.engines.node,
          verbose: config.verbose,
        });
      }
      yield* Effect.log(
        "[cli] Built dist-exe/hobotnica (expects client/ and the runtime-external node_modules beside it)",
      );
    }),
).pipe(
  Command.withDescription(
    `Build the server as a Node single-executable. Native builds require Node ${rootPackageJson.engines.node}; explicit cross-target builds need a Node 25.7+ host for --build-sea. Linux ARM64 builds only on a Linux ARM64 host. The binary still resolves native packages from a node_modules tree beside it.`,
  ),
);

const cli = Command.make("cli").pipe(
  Command.withDescription("Hobotnica server build CLI."),
  Command.withSubcommands([buildCmd, buildExeCmd]),
);

Command.run(cli, { version: "0.0.0" }).pipe(
  Effect.scoped,
  Effect.provide([Logger.layer([Logger.consolePretty()]), NodeServices.layer, NodeCrypto.layer]),
  NodeRuntime.runMain,
);
