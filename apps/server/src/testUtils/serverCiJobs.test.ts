import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import {
  PARALLEL_SERVER_TESTS,
  SERIAL_SERVER_TEST_ENTRIES,
  SERIAL_SERVER_TESTS,
} from "./parallelServerTests.ts";
import {
  SERVER_BROWSER_TEST_FILTER,
  SERVER_CI_EXCLUDES,
  SERVER_TRANSFER_BUDGET_TEST,
} from "./serverCiExcludes.ts";
import shardWeights from "./shardWeights.json" with { type: "json" };

const serverDir = NodePath.resolve(import.meta.dirname, "../..");
const workflow = NodeFS.readFileSync(
  NodePath.resolve(serverDir, "../../.github/workflows/ci.yml"),
  "utf8",
);

// Vitest's default include, under the root config's excludes.
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SKIPPED_DIRS = new Set(["node_modules", "dist"]);
// New files run on the sequencer's fallback weight until someone measures them.
const UNMEASURED_LIMIT = 25;

const serverTestFiles = () => {
  const files: Array<string> = [];
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          walk(NodePath.join(dir, entry.name));
        }
      } else if (TEST_FILE.test(entry.name)) {
        files.push(NodePath.relative(serverDir, NodePath.join(dir, entry.name)));
      }
    }
  };
  walk(serverDir);
  return files.map((file) => file.replaceAll("\\", "/")).toSorted();
};

const runCommand = (step: string) => {
  const match = new RegExp(
    `- name: ${step}\\n(?:\\s+if: .*\\n)?\\s+working-directory: apps/server\\n\\s+run: vp test run (.+)\\n`,
  ).exec(workflow);
  expect(match, `ci.yml step "${step}"`).not.toBeNull();
  return match![1]!.trim();
};

const shardCommand = runCommand("Test server");
const shardCommandMatch =
  /^--shard \$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\} --project parallel --project isolated --project serial --maxWorkers=(1|2)$/.exec(
    shardCommand,
  );
const shardWorkers = shardCommandMatch?.[1] ?? "2";
const files = serverTestFiles();
const outsideShards = (file: string) =>
  SERVER_CI_EXCLUDES.some((pattern) => NodePath.matchesGlob(file, pattern));
const ordinaryFiles = files.filter((file) => !outsideShards(file));
const vitest = NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin"));
let tempConfigSequence = 0;

function listedFiles(...args: string[]) {
  const json = NodeChildProcess.execFileSync(
    process.execPath,
    [vitest, "test", "list", "--filesOnly", ...args, "--json"],
    { cwd: serverDir, encoding: "utf8" },
  );
  const listing = JSON.parse(json) as ReadonlyArray<{ file: string }>;
  return listing.map(({ file }) => NodePath.relative(serverDir, file).replaceAll("\\", "/"));
}

describe("server CI test jobs", () => {
  it("selects disjoint projects for the shards and dedicated jobs", () => {
    expect(shardCommandMatch, `ci.yml step "Test server": ${shardCommand}`).not.toBeNull();
    expect(workflow).toMatch(/\n {8}shard: \[1, 2, 3, 4\]\n/);
    expect(runCommand("Test server browser")).toBe("--project browser");
    expect(runCommand("Check orchestration transfer budgets")).toBe("--project transfer");
  });

  it("keeps the parallel allowlist sorted, unique, current and disjoint from serial and dedicated jobs", () => {
    expect(PARALLEL_SERVER_TESTS).toEqual([...new Set(PARALLEL_SERVER_TESTS)].toSorted());
    expect(PARALLEL_SERVER_TESTS.filter(outsideShards)).toEqual([]);
    expect(PARALLEL_SERVER_TESTS.filter((file) => !files.includes(file))).toEqual([]);
    expect(PARALLEL_SERVER_TESTS.filter((file) => SERIAL_SERVER_TESTS.includes(file))).toEqual([]);
  });

  it("keeps the serial allowlist sorted, unique, current, reasoned and disjoint from parallel and dedicated jobs", () => {
    expect(SERIAL_SERVER_TESTS).toEqual([...new Set(SERIAL_SERVER_TESTS)].toSorted());
    expect(SERIAL_SERVER_TEST_ENTRIES.map(({ file }) => file)).toEqual(SERIAL_SERVER_TESTS);
    expect(SERIAL_SERVER_TESTS.filter(outsideShards)).toEqual([]);
    expect(SERIAL_SERVER_TESTS.filter((file) => !files.includes(file))).toEqual([]);
    expect(SERIAL_SERVER_TESTS.filter((file) => PARALLEL_SERVER_TESTS.includes(file))).toEqual([]);
    for (const { file, reason } of SERIAL_SERVER_TEST_ENTRIES) {
      expect(reason.trim(), file).toBe(reason);
      expect(reason.length, file).toBeGreaterThan(0);
    }
  });

  it("lists the parallel, isolated and serial projects as exact disjoint partitions", () => {
    const parallel = listedFiles("--project", "parallel").sort();
    const isolated = listedFiles("--project", "isolated").sort();
    const serial = listedFiles("--project", "serial").sort();
    expect(parallel).toEqual([...PARALLEL_SERVER_TESTS].toSorted());
    expect(serial).toEqual([...SERIAL_SERVER_TESTS].toSorted());
    expect(isolated).toEqual(
      ordinaryFiles.filter(
        (file) => !PARALLEL_SERVER_TESTS.includes(file) && !SERIAL_SERVER_TESTS.includes(file),
      ),
    );
    const listed = [...parallel, ...isolated, ...serial];
    expect(listed).toHaveLength(ordinaryFiles.length);
    expect(listed.toSorted()).toEqual(ordinaryFiles);
  });

  it("lists the serial project as empty when the serial allowlist is empty", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-serial-empty-"));
    const config = NodePath.join(tempDir, `serial-empty-${tempConfigSequence++}.config.ts`);
    const serverConfigUrl = NodeURL.pathToFileURL(NodePath.join(serverDir, "vite.config.ts")).href;
    NodeFS.writeFileSync(
      config,
      `import config from ${JSON.stringify(serverConfigUrl)};

export default {
  ...config,
  test: {
    ...config.test,
    projects: config.test.projects.map((project) =>
      project.test?.name === "serial"
        ? { test: { ...project.test, include: ["__no_serial_server_tests__"] } }
        : project,
    ),
  },
};
`,
    );
    try {
      const json = NodeChildProcess.execFileSync(
        process.execPath,
        [
          vitest,
          "test",
          "list",
          "--filesOnly",
          "--config",
          config,
          "--project",
          "serial",
          "--json",
        ],
        { cwd: serverDir, encoding: "utf8" },
      );
      expect(JSON.parse(json)).toEqual([]);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("covers every ordinary file exactly once across the four actual CI shards", () => {
    const listed = [1, 2, 3, 4].flatMap((index) =>
      listedFiles(
        "--project",
        "parallel",
        "--project",
        "isolated",
        "--project",
        "serial",
        `--maxWorkers=${shardWorkers}`,
        "--shard",
        `${index}/4`,
      ),
    );
    expect(listed.sort()).toEqual(ordinaryFiles);
  });

  it("lists the browser and transfer files only in their dedicated projects", () => {
    // Globs match case-sensitively on Linux but not on every filesystem.
    expect(
      files.filter(
        (file) =>
          file.toLowerCase().includes(SERVER_BROWSER_TEST_FILTER) &&
          !file.includes(SERVER_BROWSER_TEST_FILTER),
      ),
      `name real-Chromium files *${SERVER_BROWSER_TEST_FILTER} in lowercase`,
    ).toEqual([]);
    const browserFiles = files.filter((file) => file.endsWith(SERVER_BROWSER_TEST_FILTER));
    expect(browserFiles.length).toBeGreaterThan(0);
    expect([...browserFiles, SERVER_TRANSFER_BUDGET_TEST].sort()).toEqual(
      files.filter(outsideShards),
    );
    expect(listedFiles("--project", "browser").sort()).toEqual(browserFiles);
    expect(listedFiles("--project", "transfer")).toEqual([SERVER_TRANSFER_BUDGET_TEST]);
  });

  it("weights only files the shards run, and measures nearly all of them", () => {
    const sharded = new Set(ordinaryFiles);
    const weighted = Object.keys(shardWeights);

    expect(
      weighted.filter((file) => !sharded.has(file)),
      "stale or unsharded weights; run apps/server/scripts/update-test-shard-weights.ts <files>",
    ).toEqual([]);
    const unmeasured = [...sharded].filter((file) => !(file in shardWeights));
    expect(unmeasured.length, unmeasured.join("\n")).toBeLessThanOrEqual(UNMEASURED_LIMIT);
  });
});
