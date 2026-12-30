// @effect-diagnostics nodeBuiltinImport:off -- hashes inputs with node:crypto and sizes the budget with node:os.
// Runs CI's fast checks for this branch's changes: format and lint of the
// changed files, Knip's workspace check, typecheck of the affected
// packages and their dependents, nearby tests, and desktop tests for desktop changes.
// A dependency change also gets the unused-patch install check below. CI still
// runs the full test suites and the jobs listed in the summary.
//
//   vp run check:changed                  compare against the closest merge base with any remote main
//   vp run check:changed <ref>            compare against the merge base with <ref>
//   vp run check:changed --exact-base <ref>  compare against <ref> itself, as the pre-push hook does
//   vp run check:changed --compact        show failures and the summary
//   vp run check:changed --format         format changed files before checking
//   vp run check:changed --concurrency 1  run the steps one at a time
//   vp run check:changed --no-fail-fast   finish every step after one fails
//   vp run check:changed --server-suite   also run CI's server shards, transfer and browser tests
//
// Uncommitted and untracked files count. Affected packages come from
// .github/scripts/ci-changes.cjs, the same mapping CI uses to gate its jobs.
// The steps run side by side within a budget derived from the machine's cores
// and available memory, and each prints its output when it finishes. A step
// running past the timeout is killed with its process group and reported as
// TIMEOUT; --total-timeout bounds the whole run, listing and hashing included. The first FAIL
// kills the running steps the same way and reports them and the queued ones as cancelled, unless
// --no-fail-fast is passed. A rerun on exactly the files of the last passing run prints that
// run's summary. Exit codes: 0 pass, 1 fail, 2 files changed during the run (not cached; rerun
// to check them).
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { vitePlusCommand } from "./check-changed-command.ts";
import { COCKPIT_ALLOWED_SHARED_SOURCES } from "./lib/cockpitAllowedShared.ts";

const GiB = 1024 ** 3;

// A typecheck or test step can take several cores and gigabytes of memory, so
// allow one step per two cores and per 6 GiB of available memory.
export const defaultConcurrency = (cores: number, availableBytes: number) =>
  Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(availableBytes / (6 * GiB))));

export type Outcome = "pass" | "FAIL" | "TIMEOUT" | "cancelled";

// Matches ANSI CSI sequences so diagnostic detection works when FORCE_COLOR=1.
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
const PRIMARY_DIAGNOSTIC_LINE = /(?:^|\s)(?:FAIL\b|×\s|✕\s|✗\s|error\s+TS\d+:)/;
const FALLBACK_DIAGNOSTIC_LINE =
  /(?:^|\s)(?:Error:|AssertionError|SyntaxError|TypeError|ReferenceError|ERR_[A-Z0-9_]+|error:)/;

export const compactStepOutput = (output: string, maxLines = 40): string => {
  const raw = output.trimEnd().split(/\r?\n/);
  let first = 0;
  while (first < raw.length && raw[first]!.trim() === "") first += 1;
  const lines = raw.slice(first);
  if (lines.length <= maxLines) return lines.join("\n");
  let firstDiag = -1;
  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!;
    const line = rawLine.includes("\u001b[") ? rawLine.replace(ANSI_ESCAPE, "") : rawLine;
    if (PRIMARY_DIAGNOSTIC_LINE.test(line)) {
      firstDiag = index;
      break;
    }
    if (firstDiag < 0 && FALLBACK_DIAGNOSTIC_LINE.test(line)) firstDiag = index;
  }
  if (firstDiag >= 0) {
    const start = Math.min(
      Math.max(0, firstDiag - Math.min(2, maxLines - 1)),
      lines.length - maxLines,
    );
    const end = Math.min(lines.length, start + maxLines);
    const out: Array<string> = [];
    if (start > 0) out.push(`... (${start} earlier lines omitted)`);
    out.push(...lines.slice(start, end));
    if (end < lines.length) {
      out.push(
        `... (${lines.length - end} more lines omitted. Rerun without --compact for full output.)`,
      );
    }
    return out.join("\n");
  }
  const head = Math.floor(maxLines / 2);
  const tail = maxLines - head;
  return [
    ...lines.slice(0, head),
    `... (${lines.length - maxLines} lines omitted. Rerun without --compact for full output.)`,
    ...lines.slice(lines.length - tail),
  ].join("\n");
};

export interface Step<R> {
  readonly name: string;
  readonly run: Effect.Effect<{ readonly ok: boolean; readonly output: string }, never, R>;
  // Budget slots the step holds: one per worker it runs in parallel.
  readonly weight?: number;
  // Steps sharing a lock run one at a time. Vitest runs started together race to
  // rebuild node_modules/.vitest-cache (ENOTEMPTY); Cargo runs block on apps/desktop/target.
  readonly lock?: "vitest" | "cargo";
}

// Interrupting a step at its timeout closes the scopes of the processes it
// spawned, which kills each one's process group. No step runs past the deadline,
// an epoch time in milliseconds; one still queued then is reported as TIMEOUT.
// With failFast, the first FAIL interrupts the others the same way; they report cancelled.
export const runSteps = Effect.fn("checkChanged.runSteps")(function* <R>(
  steps: ReadonlyArray<Step<R>>,
  options: {
    readonly concurrency: number;
    readonly timeoutSeconds: number;
    readonly deadline?: number;
    readonly failFast?: boolean;
    readonly compact?: boolean;
  },
) {
  const budget = yield* Semaphore.make(options.concurrency);
  // Steps claim budget one at a time, in order: Semaphore lets a light request
  // take free slots ahead of a waiting heavier one, which would delay typecheck.
  const admission = yield* Semaphore.make(1);
  const locks = { vitest: yield* Semaphore.make(1), cargo: yield* Semaphore.make(1) };
  const failed = yield* Deferred.make<void>();
  return yield* Effect.forEach(
    steps,
    (step) => {
      let startedAt: number | undefined;
      const timed = Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        startedAt = started;
        const stepLimit = options.timeoutSeconds * 1000;
        const limit = Math.min(stepLimit, (options.deadline ?? Infinity) - started);
        const result =
          limit > 0
            ? yield* Effect.timeoutOption(step.run, Duration.millis(limit))
            : Option.none<Effect.Success<typeof step.run>>();
        const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
        const outcome: Outcome = Option.match(result, {
          onNone: () => "TIMEOUT",
          onSome: ({ ok }) => (ok ? "pass" : "FAIL"),
        });
        const time =
          outcome !== "TIMEOUT"
            ? `${seconds.toFixed(1)}s`
            : limit < stepLimit
              ? limit > 0
                ? `killed at the total timeout after ${seconds.toFixed(1)}s`
                : "not started before the total timeout"
              : `killed after ${options.timeoutSeconds}s`;
        if (!options.compact || outcome !== "pass") {
          yield* Console.log(`\n> vp ${step.name}  ${outcome}  ${time}`);
          const output = Option.getOrUndefined(result)?.output.trimEnd();
          if (output) yield* Console.log(options.compact ? compactStepOutput(output) : output);
        }
        return { name: step.name, outcome, time };
      });
      const slots = Math.min(step.weight ?? 1, options.concurrency);
      const limited = Effect.acquireUseRelease(
        admission.withPermit(budget.take(slots)),
        () => timed,
        () => budget.release(slots),
      );
      const locked = step.lock ? locks[step.lock].withPermit(limited) : limited;
      const cancelled = Effect.gen(function* () {
        const outcome: Outcome = "cancelled";
        const seconds = ((yield* Clock.currentTimeMillis) - (startedAt ?? 0)) / 1000;
        const time =
          startedAt === undefined
            ? "not started after an earlier FAIL"
            : `killed after an earlier FAIL at ${seconds.toFixed(1)}s`;
        if (!options.compact) yield* Console.log(`\n> vp ${step.name}  ${outcome}  ${time}`);
        return { name: step.name, outcome, time };
      });
      const raced = options.failFast
        ? Effect.raceFirst(locked, Deferred.await(failed).pipe(Effect.andThen(cancelled)))
        : locked;
      // Signal only once this step's own race has settled, so a FAIL never cancels itself.
      return raced.pipe(
        Effect.tap(({ outcome }) =>
          outcome === "FAIL" ? Deferred.succeed(failed, undefined) : Effect.void,
        ),
      );
    },
    { concurrency: "unbounded" },
  );
});

// serverSuite stays out of the key, so a --server-suite pass also satisfies a plain run.
const CacheEntry = Schema.fromJsonString(
  Schema.Struct({
    key: Schema.String,
    serverSuite: Schema.Boolean,
    summary: Schema.Array(Schema.String),
  }),
);
const decodeCacheEntry = Schema.decodeEffect(CacheEntry);
const encodeCacheEntry = Schema.encodeEffect(CacheEntry);
const decodeRootManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ engines: Schema.optional(Schema.Struct({ node: Schema.String })) }),
  ),
);

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

// Fails on a nonzero exit: an empty file list from a broken index would
// otherwise pass as "no changes". quotePath=false keeps non-ASCII paths as real
// paths instead of quoted escapes.
export const git = Effect.fn("checkChanged.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* Effect.fail(
          `check:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
        );
      }
      return stdout;
    }),
  );
});
export const gitLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString().split("\n").filter(Boolean)));
// For `-z` listings: Git quotes a path holding a tab, quote, or newline even with quotePath off.
const gitPaths = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString().split("\0").filter(Boolean)));

// --no-renames lists a rename as its old and new path, as CI does.
export const changeInventory = Effect.fnUntraced(function* (root: string, base: string) {
  const [entries, untracked] = yield* Effect.all(
    [
      gitPaths(root, ["diff", "-z", "--name-status", "--no-renames", base, "--"]),
      gitPaths(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
    ],
    { concurrency: 2 },
  );
  // With renames disabled, each NUL-delimited status has exactly one path.
  const changed: string[] = [];
  const membershipChanges = [...untracked];
  for (let index = 0; index < entries.length; index += 2) {
    const file = entries[index + 1]!;
    changed.push(file);
    if (entries[index] !== "M") membershipChanges.push(file);
  }
  return {
    changed,
    untracked,
    membershipChanges,
    files: [...new Set([...changed, ...untracked])].sort(),
  };
});

// Ignored files that checks read: generated sources, declarations, and env files.
const checkInput = /(^|\/)\.generated\/|\.d\.ts$|(^|\/)\.env[^/]*$/;
const inNodeModules = /(^|\/)node_modules\//;
// Scratch, runtime state, and build output that no check reads and other processes write to.
const SCRATCH =
  /^(?:agents|apps\/desktop\/target|\.hobotnica|apps\/server\/\.hobotnica|\.vite-hooks\/_)\//;

// Pathspecs don't stop git from walking an ignored directory, and on Windows it follows pnpm's
// junctions in node_modules until MAX_PATH. `--directory` lists one without entering it.
export const ignoredCheckInputs = Effect.fn("checkChanged.ignoredCheckInputs")(function* (
  root: string,
) {
  const list = (args: ReadonlyArray<string>) => gitPaths(root, ["ls-files", "-z", ...args]);
  const ignored = ["--others", "--ignored", "--exclude-standard"];
  // `--directory` hides a directory where the index has a file; `-k` lists those.
  const [listed, replaced] = yield* Effect.all(
    [list([...ignored, "--directory"]), list(["-k", "--directory"])],
    { concurrency: 2 },
  );
  const entries = [...new Set([...listed, ...replaced])]
    .filter((entry) => !SCRATCH.test(entry))
    .sort();
  // git lists an untracked directory whose contents are all ignored together with them;
  // listing it again would walk its node_modules.
  const directories = entries.filter(
    (entry, index) =>
      entry.endsWith("/") && !inNodeModules.test(entry) && !entries[index + 1]?.startsWith(entry),
  );
  const files = entries.filter((entry) => !entry.endsWith("/"));
  // Calls fit Windows' 32,767-character command line: 16 covers `:(literal)`, quotes, a space.
  // `.git/` matches nothing; it stops git starting its walk inside a nested repository.
  const longest = directories.reduce((max, dir) => Math.max(max, dir.length), 0);
  const size = Math.max(1, Math.floor(30_000 / (longest + 16)));
  for (let start = 0; start < directories.length; start += size) {
    const batch = directories.slice(start, start + size).map((dir) => `:(literal)${dir}`);
    files.push(...(yield* list([...ignored, "--", ":(literal).git/", ...batch])));
  }
  // A nested repository is listed by its directory, as the old pathspecs listed it.
  return files
    .filter(
      (file) =>
        !inNodeModules.test(file) &&
        !SCRATCH.test(file) &&
        (file.endsWith("/") || checkInput.test(file)),
    )
    .sort();
});

export const comparisonBase = Effect.fn("checkChanged.comparisonBase")(function* (
  root: string,
  explicitRef: Option.Option<string>,
  exact = false,
) {
  const treeOf = (ref: string) =>
    git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{tree}`]).pipe(
      Effect.map((stdout) => stdout.toString().trim()),
    );
  // A merge base hides what a rewind or force push changes: it is HEAD itself.
  // Peeling to a tree fails on an object missing locally, and accepts Git's empty tree.
  if (exact) {
    if (Option.isNone(explicitRef)) {
      return yield* Effect.fail("check:changed: --exact-base needs a ref.");
    }
    const ref = explicitRef.value;
    return { ref, base: yield* treeOf(ref) };
  }
  const candidates = Option.isSome(explicitRef)
    ? [{ ref: explicitRef.value, rev: explicitRef.value }]
    : (yield* gitLines(root, ["remote"])).map((name) => ({
        ref: name + "/main",
        rev: "refs/remotes/" + name + "/main",
      }));
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    const base = yield* git(root, ["merge-base", "HEAD", rev]).pipe(
      Effect.map((stdout) => stdout.toString().trim()),
      Effect.orElseSucceed(() => undefined),
    );
    if (!base) continue;
    const ahead = Number((yield* git(root, ["rev-list", "--count", base + "..HEAD"])).toString());
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ") || "a remote main";
    return yield* Effect.fail(
      "check:changed: no merge base with " + tried + ". Run git fetch or pass a ref.",
    );
  }
  return { ref: closest.ref, base: yield* treeOf(closest.base) };
});

const CODE = /\.[cm]?[jt]sx?$/;
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const BROWSER_TEST = /\.browser\.test\.(?:ts|tsx|mts|mjs|js|cjs)$/;

// Server browser tests skip without a browser, so a pass from before one was
// configured or installed must not stand. Mirrors PreviewBrowser's system candidates.
const BROWSER_ENV = ["HOBOTNICA_TEST_HEADLESS_SHELL", "HOBOTNICA_BROWSER_EXECUTABLE"];
const SYSTEM_BROWSERS = [
  "/usr/bin/chromium",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
];
// Without either, the tests launch Playwright's own download: <dir>/chromium*-<rev>/<build>/<name>.
const PLAYWRIGHT_EXECUTABLE = /^(?:chrome|chrome-headless-shell|headless_shell)(?:\.exe)?$|\.app$/;

export interface Snapshot {
  readonly key: string;
  // Content digest of each changed, untracked, and ignored input file.
  readonly digests: ReadonlyMap<string, string>;
}

// A file absent from a snapshot matches the base, or is an untracked file that is gone.
export const snapshotChanges = (before: Snapshot, after: Snapshot) => {
  const moved = {
    added: [] as Array<string>,
    removed: [] as Array<string>,
    changed: [] as Array<string>,
  };
  for (const file of [...new Set([...before.digests.keys(), ...after.digests.keys()])].sort()) {
    const pre = before.digests.get(file);
    const post = after.digests.get(file);
    if (pre === post) continue;
    if (post === "missing" || (post === undefined && pre !== "missing")) moved.removed.push(file);
    else if (pre === undefined || pre === "missing") moved.added.push(file);
    else moved.changed.push(file);
  }
  return moved;
};

// --total-timeout bounds the listing and hashing around the steps as well as the steps.
export const withinDeadline =
  (deadline: number | undefined, phase: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    deadline === undefined
      ? effect
      : Effect.gen(function* () {
          const remaining = deadline - (yield* Clock.currentTimeMillis);
          const timedOut = Effect.fail(`check:changed: --total-timeout reached while ${phase}.`);
          return yield* remaining > 0
            ? Effect.timeoutOrElse(effect, {
                duration: Duration.millis(remaining),
                orElse: () => timedOut,
              })
            : timedOut;
        });

// A flag wins over its environment variable; either must be a positive integer.
const override = Effect.fn("checkChanged.override")(function* (
  flagName: string,
  flag: Option.Option<number>,
  envName: string,
) {
  const [name, value] = Option.isSome(flag)
    ? [`--${flagName}`, flag]
    : [envName, yield* Config.option(Config.Int(envName))];
  if (Option.isSome(value) && value.value < 1) {
    return yield* Effect.fail(`check:changed: ${name} must be a positive integer.`);
  }
  return value;
});

export interface PlannedCommand {
  readonly name: string;
  readonly args: ReadonlyArray<string>;
  readonly weight?: number;
  readonly lock?: "vitest" | "cargo";
  // Relative to the repository root.
  readonly cwd?: string;
}

// The commands of ci.yml's test_server and test_server_browser jobs, run from apps/server
// (check-changed.test.ts pins them to the workflow).
export const SERVER_SUITE_SHARDS = 4;
export const serverSuiteCommands = (
  concurrency: number,
  browser: boolean,
): ReadonlyArray<PlannedCommand> => {
  const workers = Math.min(concurrency, VITEST_WORKERS);
  const lane = (name: string, args: ReadonlyArray<string>, weight = 1): PlannedCommand => ({
    name,
    args: ["test", "run", ...args],
    weight,
    lock: "vitest",
    cwd: "apps/server",
  });
  return [
    ...Array.from({ length: SERVER_SUITE_SHARDS }, (_, index) =>
      lane(
        `server shard ${index + 1}/${SERVER_SUITE_SHARDS}`,
        [
          "--shard",
          `${index + 1}/${SERVER_SUITE_SHARDS}`,
          "--project",
          "parallel",
          "--project",
          "isolated",
          "--project",
          "serial",
          `--maxWorkers=${workers}`,
        ],
        workers,
      ),
    ),
    lane("server transfer budgets", ["--project", "transfer"]),
    ...(browser ? [lane("server browser tests", ["--project", "browser"])] : []),
  ];
};

// Tests of a changed file that no test beside it covers.
export const RELATED_TESTS: ReadonlyArray<readonly [RegExp, ReadonlyArray<string>]> = [
  [
    /^apps\/server\/src\/security\/localAuthHttp\.ts$/,
    [
      "apps/server/src/security/LocalAuth.test.ts",
      "apps/server/src/security/Stage1c2Integration.test.ts",
    ],
  ],
  [
    /^packages\/contracts\/src\/__fixtures__\/orchestrationV2\.golden\.json$/,
    [
      "packages/contracts/src/cockpitWireTypes.test.ts",
      "packages/contracts/src/cockpitWireFixtures.test.ts",
      "apps/cockpit/src/state/orchestrationV2Projection.test.ts",
    ],
  ],
  [
    /^(?:packages\/contracts\/(?:src\/cockpitWireTypes\.gen|scripts\/cockpitWireTypes\.source)|scripts\/generate-cockpit-wire-types)\.ts$/,
    [
      "packages/contracts/src/cockpitWireTypes.test.ts",
      "scripts/generate-cockpit-wire-types.test.ts",
    ],
  ],
  [
    /^\.github\/(?:scripts\/ci-changes\.cjs|workflows\/ci\.yml)$/,
    ["scripts/check-changed.test.ts"],
  ],
  [
    /^(?:\.devcontainer\/devcontainer\.json|\.github\/ISSUE_TEMPLATE\/bug_report\.yml)$/,
    ["scripts/docs-parity.test.ts"],
  ],
  [
    /^apps\/server\/src\/testUtils\/(?:serverCiExcludes\.ts|shardWeights\.json|parallelServerTests\.(?:json|ts)|serialServerTests\.json|weightedShardSequencer\.ts)$/,
    ["apps/server/src/testUtils/serverCiJobs.test.ts"],
  ],
  [
    /^(?:vite\.config\.ts|apps\/server\/(?:vite\.config\.ts|scripts\/update-test-shard-weights\.ts)|\.github\/workflows\/ci\.yml)$/,
    ["apps/server/src/testUtils/serverCiJobs.test.ts"],
  ],
  [/^\.github\/scripts\/release-gate\.mjs$/, ["scripts/release-gate.test.mjs"]],
  [
    /^packaging\/linux\//,
    [
      "apps/server/src/packaging/LinuxPackaging.test.ts",
      "apps/server/src/packaging/LinuxPackagingUpgrade.test.ts",
    ],
  ],
  [
    /^apps\/server\/src\/mcp\/(?:toolkits\/|McpToolExposure\.ts$|McpHttpServer\.ts$)/,
    [
      "apps/server/src/mcp/mcpDocs.docs.test.ts",
      "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.permissions-mcp.test.ts",
    ],
  ],
  [
    /^apps\/server\/src\/mcp\/(?:PullRequestMcpService|toolkits\/pullRequests\/tools|previewSnapshotBounds)\.ts$/,
    [
      "apps/server/src/mcp/toolkits/pullRequests/handlers.test.ts",
      "apps/server/src/mcp/McpHttpServer.test.ts",
    ],
  ],
  [
    /^apps\/server\/scripts\/acp-mock-agent\.ts$/,
    ["apps/server/src/testUtils/bundledAcpAgents.test.ts"],
  ],
  [
    /^apps\/server\/scripts\/dev-replay\/[^/]+\.ndjson$/,
    ["apps/server/scripts/dev-replay-agent.test.ts"],
  ],
  [
    /^packages\/shared\/src\/(?:stageRuntimeDeps|cliExternalPackages)\.ts$/,
    ["apps/server/src/cli/update.test.ts"],
  ],
  [
    /^packages\/shared\/src\/cliBundlerExternals\.ts$/,
    ["packages/shared/src/cliExternalPackages.test.ts", "scripts/smoke-installed-artifact.test.ts"],
  ],
  [
    /^apps\/server\/integration\/[^/]+\.integration\.ts$/,
    ["apps/server/integration/transferBudgetV2.integration.test.ts"],
  ],
  [
    /^apps\/server\/integration\/TransferBudgetV2Fixture\.integration\.ts$/,
    ["apps/server/integration/TransferBudgetColdOpen.test.ts"],
  ],
];

const ORCHESTRATION_DIR = "apps/server/src/orchestration-v2";
const ADAPTERS_DIR = `${ORCHESTRATION_DIR}/Adapters`;
const TESTKIT_DIR = `${ORCHESTRATION_DIR}/testkit`;
const PROJECTION_SOURCE = /^apps\/server\/src\/orchestration-v2\/projection\//;
const RELATED_TEST_STEMS: ReadonlyArray<
  readonly [source: RegExp, directory: string, stems: ReadonlyArray<string>]
> = [
  [
    /^packages\/provider-acp\/src\/server\//,
    ADAPTERS_DIR,
    ["AcpAdapterV2", "AcpRegistryAdapterV2", "AntigravityAdapterV2"],
  ],
  [
    /^apps\/server\/src\/orchestration-v2\/Adapters\/(?:acp|AcpAdapterV2)[^/]*\.ts$/,
    ADAPTERS_DIR,
    ["AcpAdapterV2"],
  ],
  [/^packages\/provider-acp-registry\/src\//, ADAPTERS_DIR, ["AcpRegistryAdapterV2"]],
  [
    /^apps\/server\/src\/orchestration-v2\/Adapters\/(?:claude|ClaudeAdapterV2)[^/]*\.ts$/,
    ADAPTERS_DIR,
    ["ClaudeAdapterV2"],
  ],
  [
    /^apps\/server\/src\/orchestration-v2\/Adapters\/(?:codex|CodexAdapterV2)[^/]*\.ts$/,
    ADAPTERS_DIR,
    ["CodexAdapterV2"],
  ],
  [
    PROJECTION_SOURCE,
    ORCHESTRATION_DIR,
    [
      "ProjectionStore",
      "ProjectionControlReads",
      "ProjectionRecovery",
      "ProjectionSettlement",
      "ProjectionStreamedUpserts",
      "WireProjection",
    ],
  ],
  [PROJECTION_SOURCE, "apps/server/src/persistence", ["GoldenSchema"]],
  [
    /^apps\/server\/src\/orchestration-v2\/orchestrator\//,
    ORCHESTRATION_DIR,
    [
      "Orchestrator",
      "DelegatedCompletionDelivery",
      "SteeringCompletion",
      "ThreadStop",
      "WaveCoordinator",
    ],
  ],
  [
    /^apps\/server\/src\/mcp\/orchestrator\//,
    "apps/server/src/mcp",
    ["OrchestratorMcpService", "OrchestratorMcpToolkit.integration"],
  ],
  [
    /^apps\/server\/src\/orchestration-v2\/providerSession\//,
    ORCHESTRATION_DIR,
    ["ProviderSessionManager"],
  ],
  [
    /^apps\/server\/src\/orchestration-v2\/turnStart\//,
    ORCHESTRATION_DIR,
    ["ProviderTurnStartService", "TurnStartReads"],
  ],
  [
    /^apps\/server\/src\/orchestration-v2\/WakeGroups\.ts$/,
    ORCHESTRATION_DIR,
    ["DelegatedCompletionDelivery.wakeGroups"],
  ],
  [
    /^apps\/server\/src\/orchestration-v2\/ProviderContinuationService\.ts$/,
    ORCHESTRATION_DIR,
    ["DelegatedCompletionDelivery"],
  ],
  [
    /^apps\/server\/src\/orchestration-v2\/testkit\/(?:OrchestratorScenario|ProviderReplayFixtures|ProviderReplayHarness)\.ts$/,
    TESTKIT_DIR,
    ["AcpRegistryReplayFixtures", "ClaudeReplayFixtures", "CodexReplayFixtures", "ProviderSwitch"],
  ],
  // A fixture file named after a provider is replayed only by that provider's test. Grok and
  // Cursor transcripts replay through the ACP registry.
  ...(
    [
      ["AcpRegistryReplayFixtures", "registry|grok|cursor"],
      ["ClaudeReplayFixtures", "claude"],
      ["CodexReplayFixtures", "codex"],
    ] as const
  ).map(
    ([stem, providers]) =>
      [
        new RegExp(
          `^${TESTKIT_DIR}/fixtures/(?:.+/)?(?:(?:${providers})_(?:transcript\\.ndjson|output\\.ts)|(?:input|output|index|shared)\\.ts)$`,
        ),
        TESTKIT_DIR,
        [stem],
      ] as const,
  ),
  [
    /^apps\/server\/src\/orchestration-v2\/testkit\/fixtures\/thread_fork_[^/]+\//,
    TESTKIT_DIR,
    ["ThreadFork"],
  ],
];

// These audit tests read files across packages, so no changed file beside them selects them.
export const SERVER_AUDITS = [
  "apps/server/src/provider/AgentContextBudget.test.ts",
  "apps/server/src/provider/AgentInstructionsSmoke.test.ts",
  "apps/server/src/mcp/mcpIdentityGate.test.ts",
  "apps/server/src/packaging/LinuxPackaging.test.ts",
];
export const COCKPIT_AUDITS = [
  "apps/cockpit/src/styles/cssAudit.test.ts",
  "apps/cockpit/src/components/ProviderIcons.test.tsx",
  "scripts/docs-parity.test.ts",
];
// Docs parity tests compare the guides with the code they describe.
export const DOCS_AUDITS = [
  "scripts/docs-parity.test.ts",
  "apps/server/src/provider/builtInDrivers.docs.test.ts",
  "apps/server/src/binCli.docs.test.ts",
  "apps/server/src/mcp/mcpDocs.docs.test.ts",
  "apps/cockpit/src/components/SettingsModal.docs.test.ts",
  "packages/contracts/src/projectFile.docs.test.ts",
];
// Server-only edits can also break these: CLI flags, the driver list, and links into the code.
const SERVER_DOCS_AUDITS = [
  "scripts/docs-parity.test.ts",
  "apps/server/src/provider/builtInDrivers.docs.test.ts",
  "apps/server/src/binCli.docs.test.ts",
];
const DOCS = /^(docs\/|\.agents\/|\.claude\/|hobotnica\.json$)|\.md$/;
// Keep aligned with VERSION_MANIFESTS in scripts/check-versions.ts (pinned by check-changed.test.ts).
export const VERSION_MANIFESTS = new Set([
  "apps/server/package.json",
  "apps/cockpit/package.json",
  "packages/contracts/package.json",
  "apps/desktop/tauri.conf.json",
  "apps/desktop/Cargo.toml",
  "apps/desktop/Cargo.lock",
  "CHANGELOG.md",
]);
// Inputs and output of `scripts/generate-cockpit-wire-types.ts`, plus files isWireTypesInput drops.
const COCKPIT_WIRE_TYPES_INPUT =
  /^(?:packages\/contracts\/(?:src|scripts)\/|(?:scripts\/generate-cockpit-wire-types\.ts|tsconfig\.base\.json|packages\/contracts\/tsconfig\.json|pnpm-lock\.yaml|scripts\/package\.json)$)/;
const WIRE_GOLDEN = "packages/contracts/src/__fixtures__/orchestrationV2.golden.json";
const isWireTypesInput = (file: string) =>
  COCKPIT_WIRE_TYPES_INPUT.test(file) && !TEST.test(file) && file !== WIRE_GOLDEN;
// Operations, their generated modules, the schema, and what pins the generator.
const GRAPHQL_PACKAGE = "packages/source-control-github";
const GRAPHQL_INPUT =
  /^(?:packages\/source-control-github\/(?:.+\.graphql(?:\.ts)?|graphql\.config\.ts|package\.json)|pnpm-workspace\.yaml|pnpm-lock\.yaml)$/;
const COCKPIT_BUDGET_SHARED_INPUTS = new Set(
  COCKPIT_ALLOWED_SHARED_SOURCES.map((source) => `packages/shared/src/${source}`),
);
const COCKPIT_BUDGET_TOOLING_INPUTS = new Set([
  "pnpm-lock.yaml",
  "vite.config.ts",
  "scripts/lib/cockpitAllowedShared.ts",
  "scripts/lib/cockpit-budgets.ts",
  "scripts/check-cockpit-budgets.ts",
]);
// Lint rules and the root config apply to every file, not just the changed ones.
const WHOLE_REPO_LINT = /^(oxlint-plugin-hobotnica\/|vite\.config\.ts$)/;
const VITEST_WORKERS = 4;
const VITEST_BATCH_SECONDS = 350;
const SERVER_TEST_UTILS = "apps/server/src/testUtils";
const TRANSFER_TEST = "integration/transferBudgetV2.integration.test.ts";
const posixPath = (file: string) => file.replaceAll("\\", "/");
const decodeShardWeights = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Finite)),
);
const decodeSerialTests = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ file: Schema.String, reason: Schema.String })),
  ),
);
const decodeListedTests = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ file: Schema.String }))),
);

// A deleted source may be below a directory that was replaced by a file.
const missingPath = (error: PlatformError.PlatformError) => {
  const { reason } = error;
  const cause = reason.cause;
  return (
    reason._tag === "NotFound" ||
    (reason._tag === "BadResource" &&
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      cause.code === "ENOTDIR")
  );
};

const presentFiles = (
  fs: FileSystem.FileSystem,
  inRoot: (file: string) => string,
  files: ReadonlyArray<string>,
) =>
  Effect.filter(files, (file) =>
    fs.stat(inRoot(file)).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.catchIf(missingPath, () => Effect.succeed(false)),
    ),
  );

export const planChecks = Effect.fn("checkChanged.planChecks")(function* <E>(
  root: string,
  files: ReadonlyArray<string>,
  packages: ReturnType<typeof readWorkspace>,
  concurrency: number,
  discoverSuiteFiles: (filters: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, E>,
  // Without a local Chromium the real-browser tests would only skip, so they are left out.
  browser = true,
  membershipChanges: ReadonlyArray<string> = files,
  // serverSuiteCommands runs every server test, so the plan leaves them out.
  serverSuite = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const inRoot = (file: string) => path.join(root, file);
  const present = yield* presentFiles(fs, inRoot, files);
  const code = present.filter((file) => CODE.test(file));
  const { affected, outputs } = decide(files, packages, false);

  // Changed test files, and the test files beside a changed source file
  // (foo.ts -> foo.test.ts, foo.browser.test.tsx). Vitest's import-graph
  // `related` reaches most of a package: one leaf server file pulled in 252 of
  // 406 server test files and took 7 minutes. CI runs the rest.
  const tests = new Set(code.filter((file) => TEST.test(file)));
  const prefixesByDirectory = new Map<string, Set<string>>();
  const addTestStems = (dir: string, stems: ReadonlyArray<string>) => {
    const prefixes = prefixesByDirectory.get(dir) ?? new Set<string>();
    for (const stem of stems) prefixes.add(`${stem}.`);
    prefixesByDirectory.set(dir, prefixes);
  };
  const presentSet = new Set(code);
  // A removed source can still have siblings. A removed test should not select any.
  const deletedSources = files.filter(
    (file) => CODE.test(file) && !TEST.test(file) && !presentSet.has(file),
  );
  for (const file of [...code, ...deletedSources]) {
    const dir = posixPath(path.dirname(file));
    const stem = path.basename(file).replace(CODE, "");
    const dot = stem.indexOf(".");
    addTestStems(dir, dot > 0 && !TEST.test(file) ? [stem, stem.slice(0, dot)] : [stem]);
  }
  for (const [pattern, dir, stems] of RELATED_TEST_STEMS) {
    if (files.some((file) => pattern.test(file) && !TEST.test(file))) addTestStems(dir, stems);
  }
  for (const [dir, registeredPrefixes] of prefixesByDirectory) {
    const prefixes = [...registeredPrefixes];
    const entries = yield* fs
      .readDirectory(inRoot(dir))
      .pipe(Effect.catchIf(missingPath, () => Effect.succeed([])));
    for (const entry of entries) {
      if (TEST.test(entry) && prefixes.some((prefix) => entry.startsWith(prefix))) {
        tests.add(posixPath(path.join(dir, entry)));
      }
    }
  }
  const selected: Array<string> = [];
  for (const [pattern, related] of RELATED_TESTS) {
    if (files.some((file) => pattern.test(file))) selected.push(...related);
  }
  if (membershipChanges.some((file) => file.startsWith("apps/server/") && TEST.test(file))) {
    selected.push("apps/server/src/testUtils/serverCiJobs.test.ts");
  }
  if (affected.includes("hobotnica")) selected.push(...SERVER_AUDITS, ...SERVER_DOCS_AUDITS);
  if (affected.includes("@hobotnica/cockpit")) selected.push(...COCKPIT_AUDITS);
  if (
    affected.includes("hobotnica") ||
    affected.includes("@hobotnica/cockpit") ||
    files.some(
      (file) =>
        /^(?:apps\/|packages\/|packaging\/linux\/|scripts\/)/.test(file) && !TEST.test(file),
    )
  ) {
    selected.push("apps/server/src/security/noPhoneHome.test.ts");
  }
  if (files.some((file) => DOCS.test(file))) selected.push(...DOCS_AUDITS);
  for (const test of selected) {
    if (yield* fs.exists(inRoot(test))) tests.add(test);
  }
  // Keep server selection narrow. Rooted filters distinguish scripts/ from apps/server/scripts/.
  const suiteFilters = packages
    .filter((pkg) => pkg.hasTest && pkg.name !== "hobotnica" && affected.includes(pkg.name))
    .map((pkg) => `${posixPath(inRoot(pkg.dir))}/`)
    .sort();
  const discovered = suiteFilters.length === 0 ? [] : yield* discoverSuiteFiles(suiteFilters);
  const testPaths = new Set([...tests].map((file) => posixPath(inRoot(file))));
  for (const file of discovered.map(posixPath)) {
    if (suiteFilters.some((dir) => file.startsWith(dir))) testPaths.add(file);
  }

  const readManifest = (file: string, fallback: string) =>
    fs
      .readFileString(inRoot(`${SERVER_TEST_UTILS}/${file}`))
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(fallback)));
  const shardWeights = new Map(
    Object.entries(
      yield* readManifest("shardWeights.json", "{}").pipe(Effect.flatMap(decodeShardWeights)),
    ).map(([file, seconds]) => [posixPath(file), seconds] as const),
  );
  const serialServerTests = new Set(
    (yield* readManifest("serialServerTests.json", "[]").pipe(
      Effect.flatMap(decodeSerialTests),
    )).map(({ file }) => posixPath(file)),
  );
  const lanes: Record<
    "parallel" | "serial" | "browser" | "transfer",
    Array<{ file: string; seconds: number }>
  > = { parallel: [], serial: [], browser: [], transfer: [] };
  let browserTestsSkipped = false;
  for (const file of [...testPaths].sort()) {
    const relative = posixPath(path.relative(root, file));
    const server = relative.startsWith("apps/server/");
    const serverFile = relative.slice("apps/server/".length);
    const browserTest = BROWSER_TEST.test(relative);
    if (browserTest && !browser) {
      browserTestsSkipped = true;
      continue;
    }
    if (server && serverSuite) continue;
    const lane = browserTest
      ? "browser"
      : server && serverFile === TRANSFER_TEST
        ? "transfer"
        : server && serialServerTests.has(serverFile)
          ? "serial"
          : "parallel";
    lanes[lane].push({ file, seconds: server ? 2 + (shardWeights.get(serverFile) ?? 0.6) : 1 });
  }

  const vitestCommands: Array<PlannedCommand> = [];
  for (const [lane, entries] of Object.entries(lanes)) {
    const workers = lane === "parallel" ? Math.min(concurrency, VITEST_WORKERS) : 1;
    let batch: Array<string> = [];
    let sum = 0;
    let longest = 0;
    let argLength = 0;
    const flush = () => {
      if (batch.length === 0) return;
      vitestCommands.push({
        name: `test (${lane}, ${batch.length} files)`,
        args: ["test", "run", "--passWithNoTests", `--maxWorkers=${workers}`, ...batch],
        weight: workers,
        lock: "vitest",
      });
      batch = [];
      sum = longest = argLength = 0;
    };
    for (const { file, seconds } of entries) {
      // Allow for an uneven last wave of workers. Windows also limits the command line to 32 KiB.
      const estimate = (sum + seconds + (workers - 1) * Math.max(longest, seconds)) / workers;
      const length = file.length + 3;
      if (estimate > VITEST_BATCH_SECONDS || (path.sep === "\\" && argLength + length > 30_000)) {
        flush();
      }
      batch.push(file);
      sum += seconds;
      longest = Math.max(longest, seconds);
      argLength += length;
    }
    flush();
  }

  const runKnip = files.some(
    (file) =>
      CODE.test(file) ||
      path.basename(file) === "package.json" ||
      /^knip.*\.jsonc$/.test(path.basename(file)) ||
      /^scripts\/knip-.*-baseline\.json$/.test(file),
  );

  // A version bump can leave a patch unused, causing pnpm to reject the install.
  const runPatchCheck = files.some(
    (file) =>
      file === "pnpm-workspace.yaml" ||
      file === "pnpm-lock.yaml" ||
      file === ".pnpmfile.cjs" ||
      file.startsWith("patches/") ||
      file.startsWith("apps/cockpit/deps/") ||
      path.basename(file) === "package.json",
  );

  const graphql = files.some((file) => GRAPHQL_INPUT.test(file));
  const cockpitWireTypes = files.some(isWireTypesInput);
  const cockpitBudgets = files.some(
    (file) =>
      (file.startsWith("apps/cockpit/") && !TEST.test(file) && !DOCS.test(file)) ||
      COCKPIT_BUDGET_SHARED_INPUTS.has(file) ||
      COCKPIT_BUDGET_TOOLING_INPUTS.has(file),
  );
  const wholeRepo = files.some((file) => WHOLE_REPO_LINT.test(file));
  const filters = (names: ReadonlyArray<string>) => names.flatMap((name) => ["--filter", name]);
  const typecheckWorkers = Math.min(concurrency, affected.length);

  const commands: Array<PlannedCommand> = [
    ...(wholeRepo
      ? [{ name: "format (all files)", args: ["fmt", "--check"] }]
      : present.length > 0
        ? [
            {
              name: "format",
              args: ["fmt", "--check", "--no-error-on-unmatched-pattern", ...present],
            },
          ]
        : []),
    ...(wholeRepo
      ? [{ name: "lint (all files)", args: ["run", "lint"] }]
      : code.length > 0
        ? [{ name: "lint", args: ["lint", "--no-error-on-unmatched-pattern", ...code] }]
        : []),
    ...(runKnip
      ? [
          { name: "knip", args: ["run", "knip:check:static"] },
          { name: "knip production", args: ["run", "knip:check:production"] },
        ]
      : []),
    ...(graphql
      ? [
          {
            name: `graphql (${GRAPHQL_PACKAGE})`,
            args: ["run", "--filter", `./${GRAPHQL_PACKAGE}`, "generate", "--check"],
          },
        ]
      : []),
    ...(cockpitWireTypes
      ? [{ name: "cockpit wire types", args: ["run", "check:cockpit-wire-types"] }]
      : []),
    ...(cockpitBudgets
      ? [{ name: "cockpit budgets", args: ["run", "check:cockpit-budgets"] }]
      : []),
    ...(files.some((file) => VERSION_MANIFESTS.has(file))
      ? [{ name: "versions", args: ["run", "check:versions"] }]
      : []),
    ...(affected.length > 0
      ? [
          {
            // `effect-tsgo tsrs --noEmit` writes nothing another package reads, so dependency order
            // only made dependents wait: --parallel cut a contracts change from 13 s to 9 s.
            name: `typecheck (${affected.length} packages)`,
            args: [
              "run",
              "--cache",
              "--parallel",
              "--concurrency-limit",
              String(typecheckWorkers),
              ...filters(affected),
              "typecheck",
            ],
            weight: typecheckWorkers,
          },
        ]
      : []),
    ...vitestCommands,
    ...(outputs.test_desktop
      ? [
          { name: "desktop fmt", args: ["run", "desktop:fmt:check"] },
          { name: "test desktop", args: ["run", "desktop:test"], lock: "cargo" as const },
          { name: "desktop clippy", args: ["run", "desktop:clippy"], lock: "cargo" as const },
        ]
      : []),
  ];

  const ciOnly = Object.entries({
    "server test suite": outputs.test_server,
    "server browser tests": outputs.test_server,
    build: outputs.build,
    "desktop:build": outputs.test_desktop,
  }).flatMap(([job, runs]) => (runs ? [job] : []));
  return {
    commands,
    runPatchCheck,
    runKnip,
    ciOnly,
    browserTestsSkipped,
  };
});

const checkChanged = Effect.fn("checkChanged")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly exactBase: boolean;
  readonly concurrency: Option.Option<number>;
  readonly timeout: Option.Option<number>;
  readonly totalTimeout: Option.Option<number>;
  readonly failFast: boolean;
  readonly serverSuite: boolean;
  readonly compact: boolean;
  readonly format: boolean;
}) {
  const startedAt = yield* Clock.currentTimeMillis;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const inRoot = (file: string) => path.join(root, file);

  // macOS counts its file cache as used, so available memory there would
  // starve a large Mac. Elsewhere availableMemory() honors a cgroup limit.
  const platform = yield* HostProcess.Platform;
  const concurrency = Option.getOrElse(
    yield* override("concurrency", input.concurrency, "CHECK_CHANGED_CONCURRENCY"),
    () =>
      defaultConcurrency(
        NodeOS.availableParallelism(),
        platform === "darwin" ? NodeOS.totalmem() : process.availableMemory(),
      ),
  );
  const timeoutSeconds = Option.getOrElse(
    yield* override("timeout", input.timeout, "CHECK_CHANGED_TIMEOUT"),
    () => 900,
  );
  if (Option.isSome(input.totalTimeout) && input.totalTimeout.value < 1) {
    return yield* Effect.fail("check:changed: --total-timeout must be a positive integer.");
  }
  const deadline = Option.isSome(input.totalTimeout)
    ? startedAt + input.totalTimeout.value * 1000
    : undefined;
  const bounded = (phase: string) => withinDeadline(deadline, phase);

  const { ref, base } = yield* comparisonBase(root, input.ref, input.exactBase).pipe(
    bounded("finding the comparison base"),
  );
  const inventory = changeInventory(root, base);
  // Plan and key the run from one listing, so a file created between two listings is never
  // checked without being keyed, or keyed without being checked.
  let listed = yield* inventory.pipe(bounded("listing changes"));
  const { files } = listed;

  if (files.length === 0) {
    yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
    return 0;
  }
  yield* Console.log(`check:changed: ${files.length} files since ${base.slice(0, 12)} (${ref})`);

  // Ignored generated sources, declarations, env files, and install state affect check results.
  // Include them in the key, but skip large ignored folders that no check reads.
  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  const envValue = Effect.fnUntraced(function* (name: string) {
    return Option.getOrElse(yield* Config.option(Config.String(name)), () => "");
  });
  const browserEnv: Array<string> = [];
  for (const name of BROWSER_ENV) browserEnv.push(yield* envValue(name));
  // Playwright's default browser directory; "0" keeps browsers inside its package.
  const home = NodeOS.homedir();
  const browsersPath = yield* envValue("PLAYWRIGHT_BROWSERS_PATH");
  const playwrightDirs =
    browsersPath === "0"
      ? [
          path.join(root, "apps/server/node_modules/playwright-core/.local-browsers"),
          path.join(root, "node_modules/playwright-core/.local-browsers"),
        ]
      : [
          browsersPath ||
            (platform === "win32"
              ? path.join(
                  (yield* envValue("LOCALAPPDATA")) || path.join(home, "AppData", "Local"),
                  "ms-playwright",
                )
              : platform === "darwin"
                ? path.join(home, "Library", "Caches", "ms-playwright")
                : path.join(
                    (yield* envValue("XDG_CACHE_HOME")) || path.join(home, ".cache"),
                    "ms-playwright",
                  )),
        ];
  const listDirectory = (dir: string) =>
    fs.readDirectory(dir).pipe(
      Effect.map((entries) => [...entries].sort()),
      Effect.orElseSucceed((): Array<string> => []),
    );
  const playwrightBrowsers = Effect.fnUntraced(function* (dir: string) {
    const found: Array<string> = [];
    for (const install of yield* listDirectory(dir)) {
      if (!install.startsWith("chromium")) continue;
      for (const build of yield* listDirectory(path.join(dir, install))) {
        for (const name of yield* listDirectory(path.join(dir, install, build))) {
          if (PLAYWRIGHT_EXECUTABLE.test(name)) found.push(path.join(dir, install, build, name));
        }
      }
    }
    return found;
  });
  const knownBrowsers = Effect.fnUntraced(function* () {
    const discovered: Array<string> = [];
    for (const dir of playwrightDirs) discovered.push(...(yield* playwrightBrowsers(dir)));
    return [...browserEnv.filter(Boolean), ...SYSTEM_BROWSERS, ...discovered];
  });
  // The mode catches a browser that lost its execute bit, which the tests then skip.
  const browserState = Effect.fnUntraced(function* (file: string) {
    const info = yield* Effect.option(fs.stat(file));
    return Option.match(info, {
      onNone: () => "missing",
      onSome: ({ type, size, mtime, mode }) =>
        `${type} ${size} ${Option.getOrUndefined(mtime)?.getTime()} ${(mode & 0o7777).toString(8)}`,
    });
  });
  // Permission and I/O errors must fail the run instead of producing a cacheable digest.
  const fileDigest = Effect.fnUntraced(function* (file: string) {
    const info = yield* fs.stat(file).pipe(
      Effect.asSome,
      Effect.catchIf(missingPath, () => Effect.succeedNone),
    );
    if (Option.isNone(info)) return "missing";
    // Untracked nested repositories are listed as directories.
    if (info.value.type !== "File") return info.value.type;
    const bytes = yield* fs.readFile(file).pipe(
      Effect.asSome,
      Effect.catchIf(missingPath, () => Effect.succeedNone),
    );
    if (Option.isNone(bytes)) return "missing";
    return NodeCrypto.createHash("sha256").update(bytes.value).digest("hex");
  });
  const snapshot = Effect.fnUntraced(function* (changes: typeof listed) {
    const hash = NodeCrypto.createHash("sha256");
    // CI changes test behavior (vite.config.ts rejects .only under CI).
    hash.update(`${process.version}\0${base}\0${ci}\0`);
    for (const [index, name] of BROWSER_ENV.entries()) {
      hash.update(`${name}=${browserEnv[index]}\0`);
    }
    hash.update(`playwright=${playwrightDirs.join(",")}\0`);
    for (const browser of yield* knownBrowsers()) {
      hash.update(`${browser}\0${yield* browserState(browser)}\0`);
    }
    hash.update(
      yield* git(root, [
        "diff",
        "--binary",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        base,
        "--",
      ]),
    );
    const digests = new Map<string, string>();
    // Raw bytes of changed files too: .gitattributes normalizes line endings in
    // the diff, but the formatter reads the file as it is on disk.
    const categories = new Map<string, string>();
    for (const file of changes.changed) categories.set(file, "tracked files");
    for (const file of changes.untracked) categories.set(file, "untracked files");
    for (const file of yield* ignoredCheckInputs(root)) {
      categories.set(
        file,
        file.endsWith("/")
          ? "untracked files"
          : /(^|\/)\.generated\//.test(file)
            ? "generated files"
            : file.endsWith(".d.ts")
              ? "declarations"
              : "env files",
      );
    }
    for (const file of ["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml"]) {
      categories.set(file, "install metadata");
    }
    for (const [file, category] of categories) {
      const digest = yield* fileDigest(inRoot(file));
      digests.set(file, digest);
      hash.update(`\0${category}\0${file}\0${digest}`);
    }
    return { key: hash.digest("hex"), digests, categories };
  });
  let before = yield* snapshot(listed).pipe(bounded("hashing the inputs"));
  const cachePath = inRoot("node_modules/.cache/check-changed.json");
  // A missing or unreadable cache is a miss, never a failure.
  const cached = yield* fs
    .readFileString(cachePath)
    .pipe(Effect.flatMap(decodeCacheEntry), Effect.option, bounded("reading the cache"));
  if (
    Option.isSome(cached) &&
    cached.value.key === before.key &&
    (cached.value.serverSuite || !input.serverSuite)
  ) {
    yield* Console.log("Nothing changed since the last passing run.\n");
    for (const line of cached.value.summary) yield* Console.log(line);
    yield* Console.log("  cache: hit");
    return 0;
  }

  // CI must run them, and a configured browser that is broken should fail its tests, not skip them.
  let browser = ci !== "" || browserEnv.some(Boolean);
  for (const file of browser ? [] : yield* knownBrowsers()) {
    const info = yield* Effect.option(fs.stat(file));
    browser ||= Option.exists(
      info,
      ({ type, mode }) =>
        (type === "File" && (platform === "win32" || (mode & 0o111) !== 0)) ||
        (type === "Directory" && file.endsWith(".app")),
    );
  }

  // Output is piped, so keep the colors a terminal would get.
  const env = process.stdout.isTTY ? { FORCE_COLOR: "1" } : {};
  const execCommand = (executable: string, commandArgs: ReadonlyArray<string>, cwd = root) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(executable, commandArgs, {
            cwd,
            env,
            extendEnv: true,
            forceKillAfter: "5 seconds",
          }),
        );
        const [output, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
          { concurrency: 2 },
        );
        return { ok: exitCode === 0, output };
      }),
    ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));
  const vp = (args: ReadonlyArray<string>, cwd = root) => {
    const [executable, commandArgs] = vitePlusCommand(args, platform);
    return execCommand(executable, commandArgs, cwd);
  };
  const stepOptions = {
    concurrency,
    timeoutSeconds,
    compact: input.compact,
    ...(deadline === undefined ? {} : { deadline }),
    failFast: input.failFast,
  };
  const formatResults: Array<{ name: string; outcome: Outcome; time: string }> = [];
  if (input.format) {
    const present = yield* presentFiles(fs, inRoot, files).pipe(bounded("listing files to format"));
    if (present.length > 0) {
      const [format] = yield* runSteps(
        [
          {
            name: "format changed files",
            run: vp(["fmt", "--no-error-on-unmatched-pattern", ...present]),
          },
        ],
        stepOptions,
      );
      if (format) formatResults.push(format);
      const failed = formatResults.some(({ outcome }) => outcome !== "pass");
      if (failed && input.failFast) return 1;
      // Rebuild both the plan and its cache key from the same post-format inventory.
      listed = yield* inventory.pipe(bounded("listing changes after formatting"));
      if (listed.files.length === 0) {
        if (failed) return 1;
        yield* Console.log("check:changed: no changes after formatting.");
        return 0;
      }
      before = yield* snapshot(listed).pipe(bounded("hashing the formatted inputs"));
    }
  }
  const discoverSuiteFiles = (filters: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.makeTempFileScoped({
          prefix: "hobotnica-test-list-",
          suffix: ".json",
        });
        // Vitest 5.1.1 needs the JSON output path after the filters.
        const result = yield* vp(["test", "list", "--filesOnly", ...filters, "--json", file]);
        if (!result.ok)
          return yield* Effect.fail(
            `check:changed: Vitest discovery failed: ${result.output.trim()}`,
          );
        const entries = yield* fs.readFileString(file).pipe(Effect.flatMap(decodeListedTests));
        return entries.map((entry) => entry.file);
      }),
    );
  const packages = readWorkspace();
  const plan = yield* planChecks(
    root,
    listed.files,
    packages,
    concurrency,
    discoverSuiteFiles,
    browser,
    listed.membershipChanges,
    input.serverSuite,
  ).pipe(bounded("planning the checks"));

  // Resolve without the lockfile in a temp copy to preserve the working tree and lockfile.
  // Cached registry metadata limits this to patches stranded by local changes, not registry drift.
  const checkPatches = Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-patch-check-" });
      const copy = Effect.fnUntraced(function* (relative: string) {
        const dest = path.join(temp, relative);
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
        yield* fs.copy(inRoot(relative), dest);
      });
      yield* copy("package.json");
      yield* copy("pnpm-workspace.yaml");
      for (const pkg of packages) yield* copy(`${pkg.dir}/package.json`);
      for (const extra of ["apps/cockpit/deps", "patches", ".pnpmfile.cjs"]) {
        if (yield* fs.exists(inRoot(extra))) yield* copy(extra);
      }
      const result = yield* vp(
        ["install", "--lockfile-only", "--ignore-scripts", "--prefer-offline"],
        temp,
      );
      if (result.ok || !result.output.includes("ERR_PNPM_UNUSED_PATCH")) return result;
      return {
        ok: false,
        output:
          `${result.output}\nUnused dependency patches: remove each patch named above from ` +
          "patchedDependencies in pnpm-workspace.yaml and from patches/, " +
          "update it to the version the install resolves, " +
          "or pin the dependency that pulls it in to the patched version.",
      };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

  const serverSuite = input.serverSuite ? serverSuiteCommands(concurrency, browser) : [];
  const ciOnly = input.serverSuite
    ? plan.ciOnly.filter((job) => !job.startsWith("server "))
    : plan.ciOnly;
  // The formatter's result covers the files it was given, but not one created while it ran.
  const alreadyFormatted =
    formatResults.length > 0 && listed.files.every((file) => files.includes(file));
  const steps: Array<Step<never>> = [
    ...(plan.runPatchCheck ? [{ name: "unused patches", run: checkPatches }] : []),
    ...[...plan.commands, ...serverSuite]
      .filter(({ name }) => !alreadyFormatted || name !== "format")
      .map(({ args, cwd, ...command }) => ({
        ...command,
        run: vp(args, cwd === undefined ? root : inRoot(cwd)),
      })),
  ];

  const results = [...formatResults, ...(yield* runSteps(steps, stepOptions))];

  const summary = ["check:changed summary"];
  for (const result of results) {
    summary.push(`  ${result.outcome}  ${result.name}  ${result.time}`);
  }
  if (results.some((result) => result.outcome === "TIMEOUT")) {
    summary.push(
      "  TIMEOUT: ran past --timeout or --total-timeout and was killed; this is not a check " +
        "failure. Raise the timeout or lower --concurrency.",
    );
  }
  if (results.some((result) => result.outcome === "cancelled")) {
    summary.push(
      "  cancelled: stopped after the first FAIL; pass --no-fail-fast to run every step.",
    );
  }
  if (ciOnly.length > 0) summary.push(`  CI also runs: ${ciOnly.join(", ")}`);
  if (plan.browserTestsSkipped || (input.serverSuite && !browser))
    summary.push("  browser tests skipped: no local Chromium found");
  if (!plan.runPatchCheck)
    summary.push("  unused patch check skipped: no dependency files changed");
  if (!plan.commands.some((command) => command.name.startsWith("knip")))
    summary.push("  knip skipped: no code or manifest changed");
  // CI runs exactly engines.node, so a pass on another version can still fail there.
  const pinned = yield* fs.readFileString(inRoot("package.json")).pipe(
    Effect.flatMap(decodeRootManifest),
    Effect.map(({ engines }) => engines?.node),
  );
  if (pinned !== undefined && process.version !== `v${pinned}`)
    summary.push(`  warning: Node ${process.version} != CI pinned v${pinned}`);
  yield* Console.log(`\n${summary.join("\n")}`);

  // List afresh: a file created during the run is in no earlier listing.
  const after = yield* inventory.pipe(
    Effect.flatMap(snapshot),
    bounded("hashing the inputs after the steps"),
  );
  if (after.key !== before.key) {
    const moved = Object.entries(snapshotChanges(before, after));
    yield* Console.log("  files changed during the run, so its result is not cached; rerun:");
    const categories = new Set(
      moved.flatMap(([, paths]) =>
        paths.map((file) => after.categories.get(file) ?? before.categories.get(file)),
      ),
    );
    if (categories.size > 0)
      yield* Console.log(`    changed inputs: ${[...categories].join(", ")}`);
    for (const [label, paths] of moved) {
      for (const file of paths) yield* Console.log(`    ${label}  ${file}`);
    }
    if (moved.every(([, paths]) => paths.length === 0)) {
      yield* Console.log("    no file contents changed: a file mode, the diff, or a browser did");
    }
    return 2;
  }
  if (results.some((result) => result.outcome !== "pass")) return 1;
  // Write then rename, so a concurrent run never reads half a file.
  const temp = `${cachePath}.${process.pid}`;
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(cachePath), { recursive: true });
    yield* fs.writeFileString(
      temp,
      yield* encodeCacheEntry({ key: before.key, serverSuite: input.serverSuite, summary }),
    );
    yield* fs.rename(temp, cachePath);
    yield* Console.log("  cache: updated");
  }).pipe(
    Effect.catch((error) => Console.warn(`  pass not cached: ${error.message}`)),
    bounded("writing the pass cache"),
  );
  return 0;
});

export const checkChangedCommand = Command.make(
  "check-changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    compact: Flag.Boolean("compact").pipe(
      Flag.withDescription("Show failing and timed-out steps, the summary and cache status."),
      Flag.withDefault(false),
    ),
    format: Flag.Boolean("format").pipe(
      Flag.withDescription(
        "Format changed files before running checks. The default only checks formatting.",
      ),
      Flag.withDefault(false),
    ),
    exactBase: Flag.Boolean("exact-base").pipe(
      Flag.withDescription(
        "Compare against the ref itself, not its merge base with HEAD, so a rewind or force push still lists what it changes. The pre-push hook passes it.",
      ),
      Flag.withDefault(false),
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "Budget of parallel steps and typecheck workers; also CHECK_CHANGED_CONCURRENCY. Defaults to one per two cores and per 6 GiB of available memory.",
      ),
      Flag.optional,
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        "Seconds before a step is killed; also CHECK_CHANGED_TIMEOUT. Defaults to 900.",
      ),
      Flag.optional,
    ),
    totalTimeout: Flag.Int("total-timeout").pipe(
      Flag.withDescription(
        "Seconds the whole run may take, listing and hashing included; steps still running then are killed and steps not yet started are skipped, both reported as TIMEOUT.",
      ),
      Flag.optional,
    ),
    failFast: Flag.Boolean("fail-fast").pipe(
      Flag.withDescription(
        "Kill the running steps and skip the queued ones after the first FAIL (not TIMEOUT). On by default; --no-fail-fast runs every step.",
      ),
      Flag.withDefault(true),
    ),
    serverSuite: Flag.Boolean("server-suite").pipe(
      Flag.withDescription(
        "Also run CI's full server suite: its four shards, the transfer budgets and, with a local Chromium, the browser tests. Release pushes need it.",
      ),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    checkChanged(input).pipe(
      Effect.catch((message) => Console.error(message).pipe(Effect.as(1))),
      // exitCode, not a failed exit: runMain calls process.exit() on failure, and
      // piped stdout is asynchronous on macOS, so it would cut off step output.
      Effect.flatMap((code) =>
        Effect.sync(() => {
          if (code !== 0) process.exitCode = code;
        }),
      ),
    ),
).pipe(Command.withDescription("Run CI's fast checks for this branch's changes."));

if (import.meta.main) {
  Command.run(checkChangedCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
