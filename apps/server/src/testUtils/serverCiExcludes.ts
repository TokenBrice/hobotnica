// The server's CI test jobs, as .github/workflows/ci.yml runs them from apps/server. Shards skip the
// files other jobs own; serverCiJobs.test.ts keeps ci.yml, these paths and shardWeights.json aligned.

/** Real-Chromium files, run only by `test_server_browser`. */
export const SERVER_BROWSER_TEST_FILTER = ".browser.test.ts";
export const SERVER_BROWSER_TEST_GLOB = `**/*${SERVER_BROWSER_TEST_FILTER}`;

/** Run alone in `test_server_browser` before Chromium setup, so its transfer report covers only itself. */
export const SERVER_TRANSFER_BUDGET_TEST = "integration/transferBudgetV2.integration.test.ts";

/** Files owned by dedicated projects outside the weighted shards. */
export const SERVER_CI_EXCLUDES: ReadonlyArray<string> = [
  SERVER_BROWSER_TEST_GLOB,
  SERVER_TRANSFER_BUDGET_TEST,
];
