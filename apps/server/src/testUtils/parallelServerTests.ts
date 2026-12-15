import parallelServerTests from "./parallelServerTests.json" with { type: "json" };
import serialServerTests from "./serialServerTests.json" with { type: "json" };

export const PARALLEL_SERVER_TESTS: ReadonlyArray<string> = parallelServerTests;

/**
 * Server tests that must run one at a time. Every ordinary test not listed in either manifest runs
 * in the isolated project, so only files that cannot overlap belong here.
 */
export const SERIAL_SERVER_TEST_ENTRIES: ReadonlyArray<{
  readonly file: string;
  readonly reason: string;
}> = serialServerTests;

export const SERIAL_SERVER_TESTS: ReadonlyArray<string> = SERIAL_SERVER_TEST_ENTRIES.map(
  ({ file }) => file,
);
