// @effect-diagnostics nodeBuiltinImport:off - Reads ci.yml and walks the server's test files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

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
const SKIPPED_DIRS = new Set(["node_modules", "dist", "dist-exe"]);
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
const shardExcludes = Array.from(
  shardCommand.matchAll(/--exclude '([^']+)'/g),
  (match) => match[1],
);
const browserFilters = runCommand("Test server browser").split(/\s+/);
const transferFilters = runCommand("Check orchestration transfer budgets").split(/\s+/);

const jobs = {
  test_server: (file: string) =>
    !shardExcludes.some((pattern) => NodePath.matchesGlob(file, pattern!)),
  test_server_browser: (file: string) => browserFilters.some((filter) => file.includes(filter)),
  transferBudget: (file: string) => transferFilters.some((filter) => file.includes(filter)),
};

describe("server CI test jobs", () => {
  it("excludes from the shards exactly the files the shared list names", () => {
    // Each matrix entry takes its own shard of as many as the matrix has, never a fixed one.
    expect(shardCommand).toMatch(
      /^--shard \$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\} /,
    );
    expect(workflow).toMatch(/\n {8}shard: \[1, 2, 3, 4\]\n/);
    expect(shardExcludes).toEqual(SERVER_CI_EXCLUDES);
    expect(browserFilters).toEqual([SERVER_BROWSER_TEST_FILTER]);
    expect(transferFilters).toEqual([SERVER_TRANSFER_BUDGET_TEST]);
  });

  it("runs every server test file in exactly one job", () => {
    const files = serverTestFiles();
    const owners = files.map((file) => ({
      file,
      jobs: Object.entries(jobs)
        .filter(([, selects]) => selects(file))
        .map(([job]) => job),
    }));

    expect(owners.filter((owner) => owner.jobs.length !== 1)).toEqual([]);
    // Filters and globs match case-sensitively on Linux but not on every filesystem.
    expect(
      files.filter(
        (file) =>
          file.toLowerCase().includes(SERVER_BROWSER_TEST_FILTER) &&
          !file.includes(SERVER_BROWSER_TEST_FILTER),
      ),
      `name real-Chromium files *${SERVER_BROWSER_TEST_FILTER} in lowercase`,
    ).toEqual([]);
    for (const job of Object.keys(jobs)) {
      expect(
        owners.some((owner) => owner.jobs[0] === job),
        `${job} runs at least one file`,
      ).toBe(true);
    }
  });

  it("weights only files the shards run, and measures nearly all of them", () => {
    const sharded = new Set(serverTestFiles().filter(jobs.test_server));
    const weighted = Object.keys(shardWeights);

    expect(
      weighted.filter((file) => !sharded.has(file)),
      "stale or unsharded weights; run apps/server/scripts/update-test-shard-weights.ts <files>",
    ).toEqual([]);
    const unmeasured = [...sharded].filter((file) => !(file in shardWeights));
    expect(unmeasured.length, unmeasured.join("\n")).toBeLessThanOrEqual(UNMEASURED_LIMIT);
  });
});
