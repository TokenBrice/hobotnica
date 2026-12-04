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
const contractsBaselineFile = "scripts/knip-contracts-baseline.json";
const contractsConfig = new URL("./knip-contracts.config.ts", import.meta.url);
const testSource =
  /(?:[./](?:testkit|testFixtures|testing)\.ts$|\/(?:testkit|testUtils|testing|testFixtures|fixtures)\/)/;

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
export function findingsFromReport(report: typeof KnipReport.Type, contracts = false): Findings {
  const keys = (type: IssueType) =>
    [
      ...new Set(
        report.issues.flatMap((row) => {
          if (
            contracts &&
            (type !== "exports" || !row.file.startsWith("packages/contracts/src/"))
          ) {
            return [];
          }
          if (
            type === "exports" &&
            (!/^(apps|packages)\//.test(row.file) ||
              /^packages\/[^/]+-testing\//.test(row.file) ||
              testSource.test(row.file))
          ) {
            return [];
          }
          return (row[type] ?? []).map(({ name }) =>
            type === "files" ? name : `${row.file}:${name}`,
          );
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
    baselineFile === contractsBaselineFile
      ? "Delete the dead contract export or import it from production code."
      : "Delete it or import it from production code. Test and tooling paths belong in the " +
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
            listFindings(stale),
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
  contracts = false,
) {
  const baselineFile = contracts ? contractsBaselineFile : productionBaselineFile;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fail = (reason: string) => Effect.fail(new KnipProductionError({ reason }));

  const baseline = yield* fs
    .readFileString(path.join(root, baselineFile))
    .pipe(Effect.flatMap(decodeBaseline));
  const unsorted = unsortedBaselineTypes(baseline);
  if (unsorted.length > 0) {
    return yield* fail(`${baselineFile}: sort and dedupe ${unsorted.join(", ")}.`);
  }

  // knip exports no bin subpath; its CLI sits beside the main entry.
  const knipMain = yield* path.fromFileUrl(new URL(import.meta.resolve("knip")));
  // The ratchet checks scoped findings. Knip still exits nonzero on analysis errors.
  const args = [
    path.join(path.dirname(knipMain), "cli.js"),
    "--production",
    "--include",
    contracts ? "exports" : issueTypes.join(","),
    "--treat-config-hints-as-errors",
    "--reporter",
    "json",
    "--no-exit-code",
    ...(contracts ? ["--config", yield* path.fromFileUrl(contractsConfig)] : []),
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
  const current = findingsFromReport(yield* decodeKnipReport(stdout), contracts);
  const failure = ratchetFailure(baseline, current, exitCode, baselineFile);
  if (failure !== undefined) return yield* fail(failure);
  yield* Console.log(`${baselineFile}: ${countFindings(current)} findings match the baseline.`);
});

const command = Command.make(
  "check-knip-production",
  { contracts: Flag.Boolean("contracts").pipe(Flag.withDefault(false)) },
  ({ contracts }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* checkKnipProduction(path.join(import.meta.dirname, ".."), contracts);
    }),
).pipe(Command.withDescription("Fail on new or stale knip --production findings."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
