#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { vitePlusCommand } from "./check-changed-command.ts";
import {
  ENTRY_CSS_GZIP_BUDGET_BYTES,
  ENTRY_JS_GZIP_BUDGET_BYTES,
  PIERRE_WORDS_CHUNK_GZIP_BUDGET_BYTES,
  WORKSPACE_CSS_GZIP_BUDGET_BYTES,
  WORKSPACE_JS_GZIP_BUDGET_BYTES,
  verifyClientBundleBudgets,
} from "./lib/cockpit-budgets.ts";

export class CockpitBudgetCheckError extends Schema.TaggedError<CockpitBudgetCheckError>()(
  "CockpitBudgetCheckError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const collectText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );

export const checkCockpitBudgets = Effect.fn("checkCockpitBudgets")(function* (
  root: string,
  options: { readonly skipBuild?: boolean | undefined } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const githubActions = yield* Config.Boolean("GITHUB_ACTIONS").pipe(Config.withDefault(false));

  if (options.skipBuild !== true) {
    const [cmd, args] = vitePlusCommand(
      ["run", "--filter", "@hobotnica/cockpit", "build"],
      platform,
    );
    const [stdout, stderr, exitCode] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make(cmd, args, { cwd: root }));
        return yield* Effect.all(
          [
            collectText(handle.stdout),
            collectText(handle.stderr),
            handle.exitCode.pipe(Effect.map(Number)),
          ],
          { concurrency: "unbounded" },
        );
      }),
    );
    if (exitCode !== 0) {
      const output = `${stdout}\n${stderr}`.trim();
      return yield* new CockpitBudgetCheckError({
        reason: `check:cockpit-budgets failed: @hobotnica/cockpit build exited with ${exitCode}\n${output}`,
      });
    }
  }

  const distDir = path.join(root, "apps", "cockpit", "dist");
  const indexHtmlPath = path.join(distDir, "index.html");
  const assetsDir = path.join(distDir, "assets");
  if (!(yield* fs.exists(indexHtmlPath)) || !(yield* fs.exists(assetsDir))) {
    return yield* new CockpitBudgetCheckError({
      reason: `check:cockpit-budgets failed: missing built cockpit dist at ${distDir}`,
    });
  }

  const warnings: Array<string> = [];
  const budgets = yield* Effect.try({
    try: () =>
      verifyClientBundleBudgets(assetsDir, indexHtmlPath, {
        label: "check:cockpit-budgets",
        githubActions,
        warn: (message) => warnings.push(message),
      }),
    catch: (error) =>
      new CockpitBudgetCheckError({
        reason: error instanceof Error ? error.message : String(error),
      }),
  }).pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        Effect.forEach(warnings, (warning) => Console.warn(warning), { discard: true }),
      ),
    ),
  );

  yield* Console.log(
    `check:cockpit-budgets passed (entryJsGz=${budgets.entryJsGzipBytes}B/${ENTRY_JS_GZIP_BUDGET_BYTES}B, entryCssGz=${budgets.entryCssGzipBytes}B/${ENTRY_CSS_GZIP_BUDGET_BYTES}B, pierreWordsGz=${budgets.pierreWordsGzipBytes}B/${PIERRE_WORDS_CHUNK_GZIP_BUDGET_BYTES}B, workspaceJsGz=${budgets.workspaceJsGzipBytes}B/${WORKSPACE_JS_GZIP_BUDGET_BYTES}B, workspaceCssGz=${budgets.workspaceCssGzipBytes}B/${WORKSPACE_CSS_GZIP_BUDGET_BYTES}B)`,
  );
  return budgets;
});

const command = Command.make(
  "check-cockpit-budgets",
  { skipBuild: Flag.Boolean("skip-build").pipe(Flag.withDefault(false)) },
  ({ skipBuild }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* checkCockpitBudgets(path.join(import.meta.dirname, ".."), { skipBuild });
    }),
).pipe(Command.withDescription("Build @hobotnica/cockpit and verify its client bundle budgets."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
