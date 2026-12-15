import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// oxlint is only a transitive dependency (via vite-plus), so its bin placement
// varies by package manager: pnpm hoists it into the virtual store, while
// other layouts expose vite-plus's LSP-only wrapper instead. Resolve the real
// package through vite-plus rather than hardcoding either layout, and do it at
const oxlintPackageJsonPath = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("vite-plus/package.json"),
).resolve("oxlint/package.json");
const repoRoot = NodePath.join(import.meta.dirname, "..", "..");
const oxlintBin = NodePath.join(NodePath.dirname(oxlintPackageJsonPath), "bin", "oxlint");
const pluginPath = NodePath.join(repoRoot, "oxlint-plugin-hobotnica", "index.ts");

class OxlintFixtureFailure extends Schema.TaggedError<OxlintFixtureFailure>()(
  "OxlintFixtureFailure",
  {
    exitCode: Schema.Number,
    stdout: Schema.String,
    stderr: Schema.String,
    caseName: Schema.optional(Schema.String),
    casePath: Schema.optional(Schema.String),
  },
) {
  override get message() {
    const fixture =
      this.caseName === undefined
        ? ""
        : ` for "${this.caseName}"${this.casePath === undefined ? "" : ` (${this.casePath})`}`;
    return `Oxlint fixture failed${fixture} with exit code ${this.exitCode}\n${this.stdout}${this.stderr === "" ? "" : `\n${this.stderr}`}`;
  }
}

const isOxlintFixtureFailure = Schema.is(OxlintFixtureFailure);

class OxlintFixtureExpectedFailure extends Schema.TaggedError<OxlintFixtureExpectedFailure>()(
  "OxlintFixtureExpectedFailure",
  {
    ruleName: Schema.String,
    caseName: Schema.optional(Schema.String),
    casePath: Schema.optional(Schema.String),
  },
) {
  override get message() {
    const fixture =
      this.caseName === undefined
        ? ""
        : ` in "${this.caseName}"${this.casePath === undefined ? "" : ` (${this.casePath})`}`;
    return `Expected oxlint to report a failure for rule ${this.ruleName}${fixture}, but it passed.`;
  }
}

class OxlintFixtureBatchFailure extends Schema.TaggedError<OxlintFixtureBatchFailure>()(
  "OxlintFixtureBatchFailure",
  {
    reason: Schema.String,
    exitCode: Schema.Number,
    stdout: Schema.String,
    stderr: Schema.String,
  },
) {
  override get message() {
    return `Oxlint batch harness failed: ${this.reason} (exit code ${this.exitCode})\n${this.stdout}${this.stderr === "" ? "" : `\n${this.stderr}`}`;
  }
}

const OxlintDiagnosticSpan = Schema.Struct({
  offset: Schema.Number,
  length: Schema.Number,
  line: Schema.Number,
  column: Schema.Number,
});

const OxlintDiagnosticLabel = Schema.Struct({
  label: Schema.optional(Schema.String),
  span: OxlintDiagnosticSpan,
});

const OxlintDiagnosticSchema = Schema.Struct({
  message: Schema.String,
  code: Schema.optional(Schema.String),
  severity: Schema.Literals(["error", "warning"]),
  url: Schema.optional(Schema.String),
  help: Schema.optional(Schema.String),
  filename: Schema.String,
  labels: Schema.optional(Schema.Array(OxlintDiagnosticLabel)),
});

const OxlintReportSchema = Schema.Struct({
  diagnostics: Schema.Array(OxlintDiagnosticSchema),
  number_of_files: Schema.Number,
  number_of_rules: Schema.Number,
  threads_count: Schema.Number,
  start_time: Schema.Number,
});

type OxlintDiagnostic = Schema.Schema.Type<typeof OxlintDiagnosticSchema>;
type OxlintReport = Schema.Schema.Type<typeof OxlintReportSchema>;

const decodeOxlintReport = Schema.decodeUnknownSync(Schema.fromJsonString(OxlintReportSchema));
const encodeOxlintConfig = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface RuleHarness {
  readonly run: (
    source: string,
  ) => Effect.Effect<
    string,
    OxlintFixtureFailure | OxlintFixtureBatchFailure,
    NodeServices.NodeServices
  >;
  readonly runAndExpectFailure: (
    source: string,
  ) => Effect.Effect<
    string,
    OxlintFixtureExpectedFailure | OxlintFixtureBatchFailure,
    NodeServices.NodeServices
  >;
  readonly valid: (name: string, source: string) => void;
  // Expects exactly one diagnostic unless `diagnostics` gives the count, or "any" for at least one.
  readonly invalid: (
    name: string,
    source: string,
    assertion?: (output: string) => void,
    diagnostics?: number | "any",
  ) => void;
}

interface RuleHarnessOptions {
  readonly filename?: string;
  readonly ruleOptions?: ReadonlyArray<unknown>;
}

interface FixtureCase {
  readonly id: string;
  readonly name: string;
  readonly source: string;
  readonly relativePath: string;
}

interface CaseRun {
  readonly output: string;
  readonly hasErrors: boolean;
  readonly diagnosticCodes: ReadonlyArray<string | undefined>;
}

interface BatchFailure {
  readonly reason: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

type BatchOutcome =
  | {
      readonly ok: true;
      readonly tempDir: string;
      readonly results: ReadonlyMap<string, CaseRun>;
    }
  | {
      readonly ok: false;
      readonly tempDir: string | undefined;
      readonly failure: BatchFailure;
    };

interface SpawnOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const spawnAndCollect = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string },
): Promise<SpawnOutput> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal !== null) {
        resolve({
          exitCode: 1,
          stdout,
          stderr: `${stderr}${stderr === "" ? "" : "\n"}oxlint terminated by signal ${signal}`,
        });
        return;
      }
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });

const diagnosticLocation = (diagnostic: OxlintDiagnostic): readonly [number, number, number] => {
  const span = diagnostic.labels?.[0]?.span;
  return [span?.line ?? 0, span?.column ?? 0, span?.offset ?? 0] as const;
};

const compareDiagnostics = (left: OxlintDiagnostic, right: OxlintDiagnostic): number => {
  const leftLocation = diagnosticLocation(left);
  const rightLocation = diagnosticLocation(right);
  for (let index = 0; index < leftLocation.length; index++) {
    const difference = (leftLocation[index] ?? 0) - (rightLocation[index] ?? 0);
    if (difference !== 0) return difference;
  }
  const codeDifference = (left.code ?? "").localeCompare(right.code ?? "");
  return codeDifference !== 0 ? codeDifference : left.message.localeCompare(right.message);
};

const renderDiagnostics = (
  fixture: FixtureCase,
  diagnostics: ReadonlyArray<OxlintDiagnostic>,
): string => {
  const sourceLines = fixture.source.split(/\r?\n/u);
  return diagnostics
    .map((diagnostic) => {
      const lines: Array<string> = [];
      const firstSpan = diagnostic.labels?.[0]?.span;
      const location =
        firstSpan === undefined
          ? diagnostic.filename
          : `${diagnostic.filename}:${firstSpan.line}:${firstSpan.column}`;
      const code = diagnostic.code === undefined ? "" : ` ${diagnostic.code}`;
      lines.push(`${location}: ${diagnostic.severity}${code}: ${diagnostic.message}`);
      if (diagnostic.help !== undefined) lines.push(`help: ${diagnostic.help}`);
      if (diagnostic.url !== undefined) lines.push(`url: ${diagnostic.url}`);
      for (const label of diagnostic.labels ?? []) {
        const lineNumber = label.span.line;
        const lineText = sourceLines[lineNumber - 1] ?? "";
        const labelText = label.label === undefined ? "" : ` ${label.label}`;
        lines.push(`  at ${diagnostic.filename}:${lineNumber}:${label.span.column}${labelText}`);
        lines.push(`  ${lineNumber} | ${lineText}`);
        const start = Math.max(0, Math.min(label.span.column - 1, lineText.length));
        const length = Math.max(
          1,
          Math.min(label.span.length, Math.max(1, lineText.length - start)),
        );
        lines.push(
          `  ${" ".repeat(String(lineNumber).length)} | ${" ".repeat(start)}${"^".repeat(length)}`,
        );
      }
      return lines.join("\n");
    })
    .join("\n");
};

const executeOxlintBatch = async (
  ruleName: string,
  options: RuleHarnessOptions,
  cases: ReadonlyArray<FixtureCase>,
  retainTempDir: boolean,
): Promise<BatchOutcome> => {
  let tempDir: string | undefined;
  try {
    tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hobotnica-oxlint-"));
    const configPath = NodePath.join(tempDir, ".oxlintrc.json");
    await NodeFSP.writeFile(
      configPath,
      encodeOxlintConfig({
        jsPlugins: [{ name: "hobotnica", specifier: pluginPath }],
        rules: { [ruleName]: ["error", ...(options.ruleOptions ?? [])] },
      }),
      "utf8",
    );

    const caseFiles: Array<string> = [];
    const byResolvedPath = new Map<string, FixtureCase>();
    for (const fixture of cases) {
      // Preserve the fixture relative path inside a per-case directory so rules
      // that match path segments see the same suffixes as repository files.
      const filePath = NodePath.join(tempDir, fixture.id, fixture.relativePath);
      await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
      await NodeFSP.writeFile(filePath, fixture.source, "utf8");
      const resolved = NodePath.resolve(filePath);
      byResolvedPath.set(resolved, fixture);
      byResolvedPath.set(await NodeFSP.realpath(resolved), fixture);
      caseFiles.push(resolved);
    }

    const spawnOutput = await spawnAndCollect(
      process.execPath,
      [oxlintBin, "--format", "json", "--config", configPath, ...caseFiles],
      { cwd: repoRoot },
    );

    const fail = (reason: string): BatchOutcome => ({
      ok: false,
      tempDir,
      failure: {
        reason,
        exitCode: spawnOutput.exitCode,
        stdout: spawnOutput.stdout,
        stderr: spawnOutput.stderr,
      },
    });

    if (spawnOutput.stderr.trim() !== "") {
      return fail(`oxlint wrote to stderr: ${spawnOutput.stderr.trim()}`);
    }
    if (spawnOutput.exitCode !== 0 && spawnOutput.exitCode !== 1) {
      return fail(`oxlint exited with unexpected code ${spawnOutput.exitCode}`);
    }

    let report: OxlintReport;
    try {
      report = decodeOxlintReport(spawnOutput.stdout);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return fail(`oxlint returned invalid JSON: ${detail}`);
    }

    if (report.number_of_files !== cases.length) {
      return fail(`oxlint linted ${report.number_of_files} files, expected ${cases.length}`);
    }

    const diagnosticsByCase = new Map<string, Array<OxlintDiagnostic>>(
      cases.map((fixture) => [fixture.id, []]),
    );
    for (const diagnostic of report.diagnostics) {
      const resolved = NodePath.resolve(diagnostic.filename);
      let fixture = byResolvedPath.get(resolved);
      if (fixture === undefined) {
        try {
          fixture = byResolvedPath.get(await NodeFSP.realpath(resolved));
        } catch {
          fixture = undefined;
        }
      }
      if (fixture === undefined) {
        return fail(`oxlint reported a diagnostic for unknown file ${diagnostic.filename}`);
      }
      diagnosticsByCase.get(fixture.id)?.push(diagnostic);
    }

    const hasAnyErrors = report.diagnostics.some((diagnostic) => diagnostic.severity === "error");
    if (hasAnyErrors !== (spawnOutput.exitCode === 1)) {
      return fail(
        hasAnyErrors
          ? "oxlint reported error diagnostics without failing"
          : "oxlint failed without reporting error diagnostics",
      );
    }

    const results = new Map<string, CaseRun>();
    for (const fixture of cases) {
      const diagnostics = [...(diagnosticsByCase.get(fixture.id) ?? [])].sort(compareDiagnostics);
      results.set(fixture.id, {
        output: renderDiagnostics(fixture, diagnostics),
        hasErrors: diagnostics.some((diagnostic) => diagnostic.severity === "error"),
        diagnosticCodes: diagnostics.map((diagnostic) => diagnostic.code),
      });
    }

    return { ok: true, tempDir, results };
  } catch (error) {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    return {
      ok: false,
      tempDir,
      failure: {
        reason: `batch execution threw: ${detail}`,
        exitCode: -1,
        stdout: "",
        stderr: detail,
      },
    };
  } finally {
    if (!retainTempDir && tempDir !== undefined) {
      await NodeFSP.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
};

export const createOxlintRuleHarness = (
  ruleName: string,
  options: RuleHarnessOptions = {},
): RuleHarness => {
  const [pluginName, shortRuleName] = ruleName.split("/");
  const expectedFormattedCode =
    pluginName && shortRuleName ? `${pluginName}(${shortRuleName})` : ruleName;
  const countMatchingDiagnostics = (codes: ReadonlyArray<string | undefined>) =>
    codes.filter((code) => code === expectedFormattedCode || code === ruleName).length;
  const test = it.layer(NodeServices.layer);
  const relativePath = options.filename ?? "fixture.ts";

  const cases: Array<FixtureCase> = [];
  let nextCaseIndex = 0;
  let batchPromise: Promise<BatchOutcome> | undefined;

  const addFixture = (name: string, source: string): FixtureCase => {
    const fixture: FixtureCase = {
      id: `case-${String(nextCaseIndex).padStart(3, "0")}`,
      name,
      source,
      relativePath,
    };
    nextCaseIndex += 1;
    cases.push(fixture);
    return fixture;
  };

  const getBatchOutcome = (): Promise<BatchOutcome> => {
    if (batchPromise === undefined) {
      batchPromise = executeOxlintBatch(ruleName, options, [...cases], true);
    }
    return batchPromise;
  };

  afterAll(async () => {
    const pending = batchPromise;
    if (pending === undefined) return;
    const outcome = await pending.catch(() => undefined);
    if (outcome?.tempDir !== undefined) {
      await NodeFSP.rm(outcome.tempDir, { recursive: true, force: true });
    }
  });

  const batchFailure = (failure: BatchFailure) =>
    new OxlintFixtureBatchFailure({
      reason: failure.reason,
      exitCode: failure.exitCode,
      stdout: failure.stdout,
      stderr: failure.stderr,
    });

  const runFixtureOutcome = (fixture: FixtureCase) =>
    Effect.gen(function* () {
      const outcome = yield* Effect.promise(getBatchOutcome);
      if (!outcome.ok) return yield* batchFailure(outcome.failure);
      const result = outcome.results.get(fixture.id);
      if (result === undefined) {
        return yield* new OxlintFixtureBatchFailure({
          reason: `oxlint produced no result for case ${fixture.id} (${fixture.relativePath})`,
          exitCode: -1,
          stdout: "",
          stderr: "",
        });
      }
      return result;
    });

  const runFixture = (fixture: FixtureCase) =>
    runFixtureOutcome(fixture).pipe(
      Effect.flatMap((result) =>
        result.hasErrors
          ? Effect.fail(
              new OxlintFixtureFailure({
                exitCode: 1,
                stdout: result.output,
                stderr: "",
                caseName: fixture.name,
                casePath: fixture.relativePath,
              }),
            )
          : Effect.succeed(result.output),
      ),
    );

  const expectFailureForFixture = (fixture: FixtureCase) =>
    runFixtureOutcome(fixture).pipe(
      Effect.flatMap((result) =>
        result.hasErrors
          ? Effect.succeed(`oxlint fixture failed with exit code 1\n${result.output}\n`)
          : Effect.fail(
              new OxlintFixtureExpectedFailure({
                ruleName,
                caseName: fixture.name,
                casePath: fixture.relativePath,
              }),
            ),
      ),
    );

  const runAdHoc = (source: string) =>
    Effect.gen(function* () {
      const fixture: FixtureCase = {
        id: "case-000",
        name: "ad-hoc fixture",
        source,
        relativePath,
      };
      const outcome = yield* Effect.promise(() =>
        executeOxlintBatch(ruleName, options, [fixture], false),
      );
      if (!outcome.ok) return yield* batchFailure(outcome.failure);
      const result = outcome.results.get(fixture.id);
      if (result === undefined) {
        return yield* new OxlintFixtureBatchFailure({
          reason: `oxlint produced no result for ad-hoc case (${fixture.relativePath})`,
          exitCode: -1,
          stdout: "",
          stderr: "",
        });
      }
      if (result.hasErrors) {
        return yield* new OxlintFixtureFailure({
          exitCode: 1,
          stdout: result.output,
          stderr: "",
          caseName: fixture.name,
          casePath: fixture.relativePath,
        });
      }
      return result.output;
    });

  const findFixtureBySource = (source: string) =>
    cases.find((fixture) => fixture.source === source);

  const run: RuleHarness["run"] = (source) => {
    const fixture = findFixtureBySource(source);
    return fixture === undefined ? runAdHoc(source) : runFixture(fixture);
  };

  const runAndExpectFailure: RuleHarness["runAndExpectFailure"] = (source) => {
    const fixture = findFixtureBySource(source);
    if (fixture !== undefined) return expectFailureForFixture(fixture);
    return runAdHoc(source).pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          isOxlintFixtureFailure(error)
            ? Effect.succeed(
                `oxlint fixture failed with exit code ${error.exitCode}\n${error.stdout}\n${error.stderr}`,
              )
            : Effect.fail(error),
        onSuccess: () => Effect.fail(new OxlintFixtureExpectedFailure({ ruleName })),
      }),
    );
  };

  return {
    run,
    runAndExpectFailure,
    valid(name, source) {
      const fixture = addFixture(name, source);
      test(name, (it) => {
        it.effect("passes", () => runFixture(fixture));
      });
    },
    invalid(name, source, assertion, diagnostics = 1) {
      const fixture = addFixture(name, source);
      test(name, (it) => {
        it.effect("reports the rule diagnostic", () =>
          runFixtureOutcome(fixture).pipe(
            Effect.flatMap((result) =>
              result.hasErrors
                ? Effect.succeed({
                    output: `oxlint fixture failed with exit code 1\n${result.output}\n`,
                    reported: countMatchingDiagnostics(result.diagnosticCodes),
                  })
                : Effect.fail(
                    new OxlintFixtureExpectedFailure({
                      ruleName,
                      caseName: fixture.name,
                      casePath: fixture.relativePath,
                    }),
                  ),
            ),
            Effect.tap(({ output, reported }) =>
              Effect.sync(() => {
                if (diagnostics === "any") assert.isAbove(reported, 0, output);
                else assert.strictEqual(reported, diagnostics, output);
                assertion?.(output);
              }),
            ),
          ),
        );
      });
    },
  };
};
