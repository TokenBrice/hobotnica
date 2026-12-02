// The server's CI test jobs, as .github/workflows/ci.yml runs them from apps/server. Shards skip the
// files other jobs own; serverCiJobs.test.ts keeps ci.yml, these paths and shardWeights.json aligned.

/** Real-Chromium files, run only by `test_server_browser` (a Vitest path filter there). */
export const SERVER_BROWSER_TEST_FILTER = ".browser.test.ts";
const SERVER_BROWSER_TEST_GLOB = `**/*${SERVER_BROWSER_TEST_FILTER}`;

/** Run alone after shard 4 of `test_server`, so its transfer report covers only itself. */
export const SERVER_TRANSFER_BUDGET_TEST = "integration/transferBudgetV2.integration.test.ts";

/** The `--exclude` globs every `test_server` shard passes. */
export const SERVER_CI_EXCLUDES: ReadonlyArray<string> = [
  SERVER_BROWSER_TEST_GLOB,
  SERVER_TRANSFER_BUDGET_TEST,
];
