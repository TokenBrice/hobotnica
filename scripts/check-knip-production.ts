#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// Fails on production code that no production entry reaches, as `knip --production` reports it.

const issueTypes = ["files", "dependencies", "binaries", "exports"] as const;
type IssueType = (typeof issueTypes)[number];
type Findings = { readonly [Type in IssueType]: ReadonlyArray<string> };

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
const decodeKnipReport = Schema.decodeUnknownEffect(KnipReport);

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

// Returns the failure report, or undefined when production reaches everything.
export function knipFailure(findings: Findings, knipExitCode: number) {
  const listed = issueTypes.flatMap((type) => findings[type].map((entry) => `  ${type}: ${entry}`));
  if (listed.length > 0) {
    return (
      `knip --production found code no production entry reaches:\n${listed.join("\n")}\n` +
      "Delete it or import it from production code. Test and tooling paths belong in the " +
      "`!`-suffixed `project` negations in knip.jsonc."
    );
  }
  return knipExitCode === 0 ? undefined : `knip exited with ${knipExitCode} without a finding.`;
}

const collectText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );

export const checkKnipProduction = Effect.fn("checkKnipProduction")(function* (root: string) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fail = (reason: string) => Effect.fail(new KnipProductionError({ reason }));

  // knip exports no bin subpath; its CLI sits beside the main entry.
  const knipMain = yield* path.fromFileUrl(new URL(import.meta.resolve("knip")));
  // findingsFromReport scopes the findings. Knip still exits nonzero on analysis errors.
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
  const failure = knipFailure(findingsFromReport(yield* decodeKnipReport(stdout)), exitCode);
  if (failure !== undefined) return yield* fail(failure);
  yield* Console.log("knip --production: production entries reach all production code.");
});

const command = Command.make("check-knip-production", {}, () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    yield* checkKnipProduction(path.join(import.meta.dirname, ".."));
  }),
).pipe(Command.withDescription("Fail on any knip --production finding."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
