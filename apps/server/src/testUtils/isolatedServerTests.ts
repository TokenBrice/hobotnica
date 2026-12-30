import isolatedServerTests from "./isolatedServerTests.json" with { type: "json" };

/**
 * Server tests that need a worker of their own because they touch process-wide state, such as module
 * mocks, `process.env` or hooks a testkit registers on import. Every other test shares workers in
 * the parallel project, and serverCiJobs.test.ts rejects a shared file with such a hook.
 */
export const ISOLATED_SERVER_TESTS: ReadonlyArray<string> = isolatedServerTests;
