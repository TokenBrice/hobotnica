// @effect-diagnostics nodeBuiltinImport:off - a one-off maintenance script with no
// Effect runtime; it only spawns vitest and reads and writes two files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const CI_EXCLUDES = [
  "--exclude",
  "src/preview/ServerBrowser*.test.ts",
  "--exclude",
  "src/htmlRender/HtmlRender.test.ts",
  "--exclude",
  "integration/transferBudgetV2.integration.test.ts",
];

interface VitestJsonReport {
  readonly testResults: ReadonlyArray<{
    readonly name: string;
    readonly startTime: number;
    readonly endTime: number;
  }>;
}

const serverDir = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const weightsPath = NodePath.join(serverDir, "src/testUtils/shardWeights.json");
const testCommand = [NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin")), "test"];
const discovery = NodeChildProcess.execFileSync(
  process.execPath,
  [...testCommand, "list", "--filesOnly", "--json", ...CI_EXCLUDES],
  { cwd: serverDir, encoding: "utf8" },
);
const discovered = JSON.parse(discovery) as ReadonlyArray<{ readonly file: string }>;
const reportDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "hobotnica-server-test-report-"),
);
const reportPath = NodePath.join(reportDir, "report.json");

let report: VitestJsonReport;
try {
  // Failed tests still report durations.
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [
      ...testCommand,
      "run",
      "--maxWorkers=4",
      ...CI_EXCLUDES,
      "--reporter=json",
      `--outputFile=${reportPath}`,
    ],
    { cwd: serverDir, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`Vitest exited with ${result.signal}.`);
  report = JSON.parse(NodeFS.readFileSync(reportPath, "utf8"));
} finally {
  NodeFS.rmSync(reportDir, { recursive: true, force: true });
}

const durations = new Map(
  report.testResults.map(({ name, startTime, endTime }) => [name, endTime - startTime]),
);
const weights = Object.fromEntries(
  discovered
    .map(({ file }) => {
      const duration = durations.get(file);
      if (duration === undefined || !Number.isFinite(duration) || duration < 0)
        throw new Error(`Missing Vitest duration for ${file}.`);
      return [
        NodePath.relative(serverDir, file).replaceAll("\\", "/"),
        Math.round(duration) / 1000,
      ] as const;
    })
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
);

NodeFS.writeFileSync(weightsPath, `${JSON.stringify(weights, null, 2)}\n`);
