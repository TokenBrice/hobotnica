import parallelServerTests from "./parallelServerTests.json" with { type: "json" };

export const PARALLEL_SERVER_TESTS: ReadonlyArray<string> = parallelServerTests;

/**
 * Parallel files that need a fresh module graph each: the `parallel` project shares one per worker,
 * so module-level `vi.mock`/`vi.stubEnv` would leak and a testkit's `beforeAll` registers only once.
 */
export const ISOLATED_SERVER_TESTS: ReadonlyArray<string> = [
  "src/bootstrap.test.ts",
  "src/htmlRender/publicProxy.test.ts",
  "src/orchestration-v2/ThreadFind.test.ts",
  "src/provider/EventNdjsonLogger.test.ts",
  "src/provider/acp/AcpJsonRpcConnection.test.ts",
  "src/provider/userInputAttachments.test.ts",
  "src/testUtils/weightedShardSequencer.test.ts",
  "src/vcs/GitVcsDriverCore.errors.test.ts",
  "src/vcs/GitVcsDriverCore.fetch.test.ts",
  "src/vcs/GitVcsDriverCore.output.test.ts",
  "src/vcs/GitVcsDriverCore.platform.test.ts",
  "src/vcs/GitVcsDriverCore.pull.test.ts",
  "src/vcs/GitVcsDriverCore.refnames.test.ts",
  "src/vcs/GitVcsDriverCore.refs-snapshot.test.ts",
  "src/vcs/GitVcsDriverCore.remotes.test.ts",
  "src/vcs/GitVcsDriverCore.repository.test.ts",
  "src/vcs/GitVcsDriverCore.status.test.ts",
  "src/vcs/GitVcsDriverCore.worktrees.test.ts",
];
