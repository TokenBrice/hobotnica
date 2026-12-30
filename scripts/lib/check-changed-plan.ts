import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { decide, type readWorkspace } from "../../.github/scripts/ci-changes.cjs";
import { COCKPIT_ALLOWED_SHARED_SOURCES } from "./cockpitAllowedShared.ts";

const CODE = /\.[cm]?[jt]sx?$/;
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const BROWSER_TEST = /\.browser\.test\.(?:ts|tsx|mts|mjs|js|cjs)$/;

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
    /^apps\/server\/src\/mcp\/(?:PullRequestMcpService\.ts|pullRequests\/[^/]+\.ts|toolkits\/pullRequests\/tools\.ts|previewSnapshotBounds\.ts)$/,
    [
      "apps/server/src/mcp/toolkits/pullRequests/handlers.test.ts",
      "apps/server/src/mcp/toolkits/pullRequests/shortenStatusComment.test.ts",
      "apps/server/src/mcp/McpHttpServer.test.ts",
    ],
  ],
  [
    /^apps\/server\/src\/mcp\/(?:mcpAuthMiddleware|mcpArgumentGuard)\.ts$/,
    ["apps/server/src/mcp/McpHttpServer.test.ts"],
  ],
  [
    /^apps\/server\/src\/mcp\/threadLaunch\.ts$/,
    [
      "apps/server/src/mcp/McpHttpServer.test.ts",
      "apps/server/src/mcp/toolkits/project/handlers.test.ts",
    ],
  ],
  [
    /^apps\/server\/src\/ws\/[^/]+\.ts$/,
    ["apps/server/src/ws.test.ts", "apps/server/src/ws.mountedRpcs.test.ts"],
  ],
  [/^apps\/server\/src\/cli\/update\/[^/]+\.ts$/, ["apps/server/src/cli/update.test.ts"]],
  [/^apps\/server\/src\/serverSettings\/[^/]+\.ts$/, ["apps/server/src/serverSettings.test.ts"]],
  [
    /^apps\/server\/scripts\/(?:acp-mock-agent|acpMockConfig)\.ts$/,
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
    /^apps\/server\/src\/orchestration-v2\/EffectExecutor\.ts$/,
    ORCHESTRATION_DIR,
    ["EffectWorker"],
  ],
  [
    /^apps\/server\/src\/orchestration-v2\/(?:runTerminalWriter|providerEventRouting)\.ts$/,
    ORCHESTRATION_DIR,
    ["RunExecutionService"],
  ],
  [
    /^apps\/server\/src\/orchestration-v2\/subagentTelemetry(?:Reducer|Throttle)\.ts$/,
    ORCHESTRATION_DIR,
    ["SubagentActivityHub"],
  ],
  [
    /^apps\/server\/src\/orchestration-v2\/workspaceProvisioning\.ts$/,
    ORCHESTRATION_DIR,
    ["ThreadLaunchService"],
  ],
  [
    /^apps\/server\/src\/orchestration-v2\/pullRequestWatchHelpers\.ts$/,
    ORCHESTRATION_DIR,
    ["Orchestrator", "pullRequestWatch", "PullRequestWatchReactor", "runtimeLayer.pr-watches"],
  ],
  [
    /^apps\/server\/src\/workspace\/(?:taskFolderCleanupMerged|workspaceProcesses)\.ts$/,
    "apps/server/src/workspace",
    ["TaskFolders", "pruneWorktreePackages"],
  ],
  [
    /^apps\/server\/src\/preview\/serverBrowser(?:Downloads|Snapshot)\.ts$/,
    "apps/server/src/preview",
    ["ServerBrowser", "ServerBrowserPage"],
  ],
  [
    /^apps\/server\/src\/provider\/provider(?:SnapshotMerge|WorkspaceSnapshots)\.ts$/,
    "apps/server/src/provider",
    ["ProviderRegistry"],
  ],
  [
    /^apps\/server\/src\/provider\/acp\/Antigravity(?:ChildIdentity|Protobuf|TranscriptProjection)\.ts$/,
    "apps/server/src/provider/acp",
    ["AntigravityChildWork"],
  ],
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
  [/^apps\/server\/src\/storageCleanup\/[^/]+\.ts$/, "apps/server/src", ["storageCleanup"]],
  [/^apps\/server\/src\/orchestration-v2\/eventSink\/[^/]+\.ts$/, ORCHESTRATION_DIR, ["EventSink"]],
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
          `^${TESTKIT_DIR}/fixtures/(?:.+/)?(?:(?:${providers})_(?:transcript\\.ndjson|output\\.ts)|(?:input|output|index|shared|fixturePrompts|fixtureMaterializer|fixtureAssertions)\\.ts)$`,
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

// A deleted source may be below a directory that was replaced by a file.
export const missingPath = (error: PlatformError.PlatformError) => {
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

export const presentFiles = (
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
