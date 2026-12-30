# Testing

Rules for writing tests, and for asking for them in review.

## What to test

- Test behavior that can break, such as orchestration and event-sourcing, provider protocol translation, auth and permission guards, runtime home isolation, persistence and migrations, external-format parsing, race fixes, and the logic a bug fix changed. Leave out tests for what types already guarantee, trivial logic, copy text, mock-call mirrors, callback wiring, and props rendered to static markup.
- Extend before you add. When an existing test or table covers the behavior, add a row or an assertion there. Write a new `it` only when no case fits.
- Test at one layer: the lowest one that fails on `main`. Do not repeat the case in a wrapper test or at every call site.
- Backend behavior changes ship with focused tests for that behavior.
- Proof for a bug fix depends on the bug. Logic, data, state, and protocol bugs get a failing test first (the fewest that fail on `main` for that reason, in an existing case of the module's test file where one fits), then the fix. Purely visual bugs (spacing, colour, alignment, a layout shift) get before/after captures as their proof and no test.

## Waiting for work

The server is event-sourced, and side effects run after the command commits. In tests, drain the
effect worker (`OrchestrationEffectWorkerV2.drain`) or await the specific persisted event or
`Deferred` that marks the milestone. A test that needs a timeout to pass is wrong.

- `it.effect` runs on a `TestClock`; `Effect.sleep` only advances through `TestClock.adjust`.
  `it.live` is wall-clock and only for subprocess or network fixtures.
- Await the `Deferred`, take from the `Queue`, or drain the worker instead of polling.
- Flaky tests are fixed, not retried; the project timeout is the only ceiling.
- Assert on events and counts, not elapsed time.

## Test lint rules

Eight custom rules in [`oxlint-plugin-hobotnica/rules`](../../oxlint-plugin-hobotnica/rules/) fail
lint on test anti-patterns. Each rule's sibling test shows what it accepts.

| Rule                                           | Rejects                                                                                                  |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `hobotnica/no-dom-test-environment`            | Per-file Vitest environments and DOM emulator imports under `apps/*/src` and `packages/*/src`.           |
| `hobotnica/no-manual-effect-runtime-in-tests`  | Creating or running Effect runtimes by hand in tests; use `@effect/vitest` `it.effect` with test layers. |
| `hobotnica/no-mock-soup-in-tests`              | Effect service doubles made only of placeholders (`Effect.void`, `Effect.die`, empty results).           |
| `hobotnica/no-polling-loop-in-tests`           | Loops that sleep or yield until a condition holds.                                                       |
| `hobotnica/no-real-time-wait-in-tests`         | Real-time waits (`setTimeout` promises, wall-clock `Effect.sleep`) in tests.                             |
| `hobotnica/no-test-in-loop`                    | `it` or `test` called inside a `for` loop; use `it.each(cases)`.                                         |
| `hobotnica/no-test-timeout-or-unreasoned-skip` | Per-test timeouts, and `it.skip` without a `// quarantine: #<issue> <why>` comment on the line above.    |
| `hobotnica/no-wall-clock-in-tests`             | Wall-clock readings in tests: `Date.now`, `new Date()`, `performance.now`, `process.hrtime`.             |

## Shared harnesses

Reuse these before writing a new fake:

- [`@hobotnica/provider-testing`](../../packages/provider-testing/): `driverTest`, `fakeCli`,
  `TestProviderHost`, and the replay helpers (`replayTranscript`, `replayWorkspace`, `replayGate`)
  for adapter tests driven by recorded provider transcripts.
- [`@hobotnica/source-control-testing`](../../packages/source-control-testing/):
  `fakeSourceControlDriver` and `TestSourceControlHost` for GitHub flows without a network.
- [`cockpitFixtures.ts`](../../apps/cockpit/src/testUtils/cockpitFixtures.ts): wire-shaped thread
  shells, projections, and provider statuses, plus `renderIntoDocument` for React roots.
- [`providerEnv.ts`](../../packages/shared/src/testing/providerEnv.ts): a setup file in every Vitest
  config ([`vitestDefaults.ts`](../../packages/shared/src/testing/vitestDefaults.ts)) that strips
  provider credentials and ambient Hobotnica or T3 state from the test environment. Tests that need
  a variable set it themselves; `HOBOTNICA_TEST_KEEP_PROVIDER_ENV=1` keeps them for live runs. New
  providers add their env prefixes here.
- [`Sqlite.testkit.ts`](../../apps/server/src/persistence/Sqlite.testkit.ts): `layerMemory` clones a
  per-run serialized SQLite template built once via `globalSetup` through the real migration chain,
  while persistence, migration, and recovery suites use `layerMemoryFreshMigrations` directly. When
  editing migrations under `--watch`, restart Vitest so template-backed tests pick up the new schema.
- [`testBrowser.ts`](../../apps/server/src/testUtils/testBrowser.ts): resolves Chromium for browser
  tests (`HOBOTNICA_BROWSER_EXECUTABLE`, system browsers, then Playwright's download). Locally a
  missing browser skips with `MISSING_TEST_BROWSER`; in CI it fails.

## Browser tests

Server tests that launch Chromium are named `*.browser.test.ts`. CI runs them in their own
`test_server_browser` job (`vp test run --project browser` in `apps/server`).
`check:changed` leaves them out when no local Chromium is found. Call
`testBrowserExecutable` from a test or hook, never at import.

## Server test projects

Vitest 5.1.1 drops CLI `--exclude` across declared `test.projects`. The server declares five
disjoint projects selected with `--project`. The four CI shards combine `parallel`, `isolated` and
`serial`, with at most four workers locally and two on CI. New files default to `isolated` unless
they match the dedicated `browser` or `transfer` project, or are listed in one of the two manifests
under `apps/server/src/testUtils/`. `parallel` runs only files in `parallelServerTests.json` with
`isolate: false`, so each worker reuses one module graph across files; files with module-level
`vi.mock` or `vi.stubEnv`, or that import a testkit which registers hooks at import, must stay out of
it (enforced statically by `serverCiJobs.test.ts`). Only files in `serialServerTests.json` (each
with a reason) run in the sequential `serial` project; the list is
empty today. Every other ordinary file runs in `isolated`.
The cockpit defaults to `cockpit-shared` (`isolate: false`, with singleton resets and a timer/listener
leak guard in `testSharedSetup.ts`), keeping only listed module-mocking/singleton-hook files and
`*.isolated.test.{ts,tsx}` suites in `cockpit-isolated`. `cockpit-node` runs the
static audits in `NODE_COCKPIT_TESTS` without jsdom. Root packages split the same way between
`root` (`isolate: false`) and `root-isolated` (`isolate: true`).
Pass `--maxWorkers=1` to roll CI back to sequential execution. Shard costs use each project's
resolved worker count, so the rollback restores full per-file costs.

## Running tests

- From the repo root, `vp test run <files>` picks each file's package config (the root config lists
  `apps/server` and `apps/cockpit` as projects and runs everything else under the root project).
  Add `-t "<name>"` to filter and `--maxWorkers=4` on large runs.
- A whole package: `vp run --filter <pkg> test`. Packages without their own config run
  `vp test run --config ../../vite.config.ts --dir .`, so run that from the package directory, not
  a bare `vp test run`.
- Before pushing, `vp run check:changed` runs the changed packages' suites, sibling and mapped
  test families for changed server code, the audit tests, and the docs parity tests.
- Installed-bundle smoke: `vp run build && TMPDIR=/tmp vp run smoke:artifact` verifies
  `apps/server/dist/bin.mjs` and the bundled cockpit assets.
- Root `.ignore` hides golden snapshots and replay transcripts (`*.golden.json`,
  `*_transcript.ndjson`) from `rg`; search them with `rg --no-ignore`.
- Wire fixtures: regenerate `orchestrationV2.golden.json` with
  `UPDATE_GOLDEN=1 vp test run packages/contracts/src/cockpitWireFixtures.test.ts` instead of
  editing it.
