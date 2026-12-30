#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off -- uses node:zlib for observation-only gzip measurement of built lazy chunks.

import * as NodeZlib from "node:zlib";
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
  readClientSourceMap,
  verifyClientBundleBudgets,
} from "./lib/cockpit-budgets.ts";

const PIERRE_HIGHLIGHTS_SOURCE_PATTERN =
  /(?:^|[/\\])(?:@pierre[+/\\]highlights|pierre-highlights)(?=[@/\\]|$)/i;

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

const measureObservedPierreHighlights = Effect.fn("measureObservedPierreHighlights")(function* (
  assetsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(assetsDir);
  const jsFiles = entries.filter((name) => /\.m?js$/.test(name)).sort();
  const chunks: Array<string> = [];
  let gzipBytes = 0;

  for (const jsFile of jsFiles) {
    const jsPath = path.join(assetsDir, jsFile);
    const mapPath = `${jsPath}.map`;
    let matched = false;
    if (yield* fs.exists(mapPath)) {
      const { sources } = yield* Effect.try({
        try: () => readClientSourceMap(mapPath),
        catch: () => new CockpitBudgetCheckError({ reason: `Unreadable source map ${mapPath}` }),
      }).pipe(Effect.orElseSucceed(() => ({ sources: [] as ReadonlyArray<unknown> })));
      matched = sources.some(
        (source) => typeof source === "string" && PIERRE_HIGHLIGHTS_SOURCE_PATTERN.test(source),
      );
    } else {
      const content = yield* fs.readFileString(jsPath);
      matched = PIERRE_HIGHLIGHTS_SOURCE_PATTERN.test(content);
    }
    if (!matched) continue;
    const raw = yield* fs.readFile(jsPath);
    gzipBytes += NodeZlib.gzipSync(raw).byteLength;
    chunks.push(jsFile);
  }

  return chunks.length === 0 ? null : { gzipBytes, chunks };
});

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
  const pierreHighlights = yield* measureObservedPierreHighlights(assetsDir);
  if (pierreHighlights !== null) {
    yield* Console.log(
      `check:cockpit-budgets observed (pierreHighlightsGz=${pierreHighlights.gzipBytes}B, chunks=${pierreHighlights.chunks.join(", ")})`,
    );
  }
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
