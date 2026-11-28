// @effect-diagnostics nodeBuiltinImport:off - a one-off maintenance script with no
// Effect runtime; it only spawns vitest and reads and writes two files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const MIN_RECORDED_SECONDS = 0.5;

interface VitestJsonReport {
  readonly testResults: ReadonlyArray<{
    readonly name: string;
    readonly startTime: number;
    readonly endTime: number;
  }>;
}

const serverDir = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const weightsPath = NodePath.join(serverDir, "src/testUtils/shardWeights.json");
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
      NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin")),
      "test",
      "run",
      "--exclude",
      "src/preview/ServerBrowser*.test.ts",
      "--exclude",
      "src/htmlRender/HtmlRender.test.ts",
      "--reporter=json",
      `--outputFile=${reportPath}`,
    ],
    { cwd: serverDir, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  report = JSON.parse(NodeFS.readFileSync(reportPath, "utf8"));
} finally {
  NodeFS.rmSync(reportDir, { recursive: true, force: true });
}

const weights = Object.fromEntries(
  report.testResults
    .map(
      (file) =>
        [
          NodePath.relative(serverDir, file.name).replaceAll("\\", "/"),
          (file.endTime - file.startTime) / 1000,
        ] as const,
    )
    .filter(([, seconds]) => Number.isFinite(seconds) && seconds >= MIN_RECORDED_SECONDS)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([file, seconds]) => [file, Math.round(seconds * 10) / 10]),
);

NodeFS.writeFileSync(weightsPath, `${JSON.stringify(weights, null, 2)}\n`);
