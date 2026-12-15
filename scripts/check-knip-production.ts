#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// Ratchets `knip --production`: production code that no production entry reaches.
// Known orphans stay in the baseline until they are deleted. A new finding fails, and
// so does a baseline entry Knip no longer reports, so the baseline only shrinks.

export const issueTypes = ["files", "dependencies", "binaries", "exports"] as const;
type IssueType = (typeof issueTypes)[number];
export type Findings = { readonly [Type in IssueType]: ReadonlyArray<string> };

const productionBaselineFile = "scripts/knip-production-baseline.json";
export const PRUNE_COMMAND = "vp run knip:check:production --prune";
const testSource =
  /(?:[./](?:testkit|testFixtures|testing)\.ts$|\/(?:testkit|testUtils|testing|testFixtures|fixtures)\/)/;
// Test-only hooks exported from production modules (still checked for unused exports by knip:check:static).
const testHookExport = /ForTest$/;

const Named = Schema.Array(Schema.Struct({ name: Schema.String }));
export const KnipReport = Schema.fromJsonString(
  Schema.Struct({
    issues: Schema.Array(
      Schema.Struct({
        file: Schema.String,
        files: Schema.optional(Named),
        dependencies: Schema.optional(Named),
        binaries: Schema.optional(Named),
        exports: Schema.optional(Named),
      }),
    ),
  }),
);
const Baseline = Schema.fromJsonString(
  Schema.Struct({
    files: Schema.Array(Schema.String),
    dependencies: Schema.Array(Schema.String),
    binaries: Schema.Array(Schema.String),
    exports: Schema.Array(Schema.String),
  }),
);

const decodeKnipReport = Schema.decodeUnknownEffect(KnipReport);
const decodeBaseline = Schema.decodeUnknownEffect(Baseline);

export class KnipProductionError extends Schema.TaggedError<KnipProductionError>()(
  "KnipProductionError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

// Key files by path and named issues by `<manifest or source>:<name>`.
export function findingsFromReport(report: typeof KnipReport.Type): Findings {
  const keys = (type: IssueType) =>
    [
      ...new Set(
        report.issues.flatMap((row) => {
          if (
            type === "exports" &&
            (!/^(apps|packages)\//.test(row.file) ||
              /^packages\/[^/]+-testing\//.test(row.file) ||
              testSource.test(row.file))
          ) {
            return [];
          }
          return (row[type] ?? [])
            .filter(({ name }) => !(type === "exports" && testHookExport.test(name)))
            .map(({ name }) => (type === "files" ? name : `${row.file}:${name}`));
        }),
      ),
    ].sort();
  return {
    files: keys("files"),
    dependencies: keys("dependencies"),
    binaries: keys("binaries"),
    exports: keys("exports"),
  };
}

// Sorted and unique, so deleting an orphan is a one-line diff.
export function unsortedBaselineTypes(baseline: Findings) {
  return issueTypes.filter((type) => {
    const entries = baseline[type];
    const sorted = [...new Set(entries)].sort();
    return sorted.length !== entries.length || sorted.some((entry, i) => entry !== entries[i]);
  });
}

export function compareToBaseline(baseline: Findings, current: Findings) {
  const without = (from: Findings, other: Findings): Findings => ({
    files: from.files.filter((entry) => !other.files.includes(entry)),
    dependencies: from.dependencies.filter((entry) => !other.dependencies.includes(entry)),
    binaries: from.binaries.filter((entry) => !other.binaries.includes(entry)),
    exports: from.exports.filter((entry) => !other.exports.includes(entry)),
  });
  return { added: without(current, baseline), stale: without(baseline, current) };
}

// Keeps only entries still reported by Knip; never adds new findings to the baseline.
export function pruneBaseline(baseline: Findings, current: Findings): Findings {
  return {
    files: baseline.files.filter((entry) => current.files.includes(entry)),
    dependencies: baseline.dependencies.filter((entry) => current.dependencies.includes(entry)),
    binaries: baseline.binaries.filter((entry) => current.binaries.includes(entry)),
    exports: baseline.exports.filter((entry) => current.exports.includes(entry)),
  };
}

export function formatBaseline(baseline: Findings): string {
  return `${JSON.stringify(
    {
      binaries: baseline.binaries,
      dependencies: baseline.dependencies,
      exports: baseline.exports,
      files: baseline.files,
    },
    null,
    2,
  )}\n`;
}

export const countFindings = (findings: Findings) =>
  issueTypes.reduce((sum, type) => sum + findings[type].length, 0);

const listFindings = (findings: Findings) =>
  issueTypes.flatMap((type) => findings[type].map((entry) => `  ${type}: ${entry}`)).join("\n");

// Returns the failure report, or undefined when the ratchet holds.
export function ratchetFailure(
  baseline: Findings,
  current: Findings,
  knipExitCode: number,
  baselineFile = productionBaselineFile,
) {
  const { added, stale } = compareToBaseline(baseline, current);
  const hint =
    "Delete it or import it from production code. Test and tooling paths belong in the " +
    "`!`-suffixed `project` negations in knip.jsonc.";
  const problems = [
    ...(countFindings(added) > 0
      ? [
          `knip --production found code no production entry reaches:\n${listFindings(added)}\n${hint}`,
        ]
      : []),
    ...(countFindings(stale) > 0
      ? [
          `${baselineFile} lists entries knip --production no longer reports. Remove them:\n` +
            `${listFindings(stale)}\n` +
            `Run \`${PRUNE_COMMAND}\` to prune stale entries.`,
        ]
      : []),
  ];
  if (problems.length === 0 && knipExitCode !== 0) {
    problems.push(`knip exited with ${knipExitCode} on a report matching ${baselineFile}.`);
  }
  return problems.length > 0 ? problems.join("\n\n") : undefined;
}

const collectText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );

export const checkKnipProduction = Effect.fn("checkKnipProduction")(function* (
  root: string,
  options: { readonly prune?: boolean } = {},
) {
  const prune = options.prune ?? false;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fail = (reason: string) => Effect.fail(new KnipProductionError({ reason }));
  const baselinePath = path.join(root, productionBaselineFile);

  const baseline = yield* fs.readFileString(baselinePath).pipe(Effect.flatMap(decodeBaseline));
  const unsorted = unsortedBaselineTypes(baseline);
  if (unsorted.length > 0) {
    return yield* fail(`${productionBaselineFile}: sort and dedupe ${unsorted.join(", ")}.`);
  }

  // knip exports no bin subpath; its CLI sits beside the main entry.
  const knipMain = yield* path.fromFileUrl(new URL(import.meta.resolve("knip")));
  // The ratchet checks scoped findings. Knip still exits nonzero on analysis errors.
  const args = [
    path.join(path.dirname(knipMain), "cli.js"),
    "--production",
    "--include",
    issueTypes.join(","),
    "--treat-config-hints-as-errors",
    "--reporter",
    "json",
    "--no-exit-code",
  ];
  const [stdout, stderr, exitCode] = yield* Effect.scoped(
    Effect.gen(function* () {
      // Reruns Knip on the Node running this script.
      const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, args, { cwd: root }));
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
  if (stdout.trim() === "") {
    return yield* fail(`knip exited with ${exitCode} and no report:\n${stderr.trim()}`);
  }
  const current = findingsFromReport(yield* decodeKnipReport(stdout));

  if (prune) {
    if (exitCode !== 0) {
      return yield* fail(
        ratchetFailure(baseline, current, exitCode) ??
          `knip exited with ${exitCode} while pruning ${productionBaselineFile}.`,
      );
    }
    const { stale } = compareToBaseline(baseline, current);
    const staleCount = countFindings(stale);
    const nextBaseline = staleCount > 0 ? pruneBaseline(baseline, current) : baseline;
    if (staleCount > 0) {
      yield* fs.writeFileString(baselinePath, formatBaseline(nextBaseline));
      yield* Console.log(
        `${productionBaselineFile}: pruned ${staleCount} stale ${staleCount === 1 ? "entry" : "entries"} (${countFindings(nextBaseline)} remaining).`,
      );
    }
    const failure = ratchetFailure(nextBaseline, current, exitCode);
    if (failure !== undefined) return yield* fail(failure);
    if (staleCount === 0) {
      yield* Console.log(
        `${productionBaselineFile}: ${countFindings(current)} findings match the baseline.`,
      );
    }
    return;
  }

  const failure = ratchetFailure(baseline, current, exitCode);
  if (failure !== undefined) return yield* fail(failure);
  yield* Console.log(
    `${productionBaselineFile}: ${countFindings(current)} findings match the baseline.`,
  );
});

const command = Command.make(
  "check-knip-production",
  { prune: Flag.Boolean("prune").pipe(Flag.withDefault(false)) },
  ({ prune }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* checkKnipProduction(path.join(import.meta.dirname, ".."), { prune });
    }),
).pipe(Command.withDescription("Fail on new or stale knip --production findings."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
