import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Option from "effect/Option";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import {
  COCKPIT_AUDITS,
  DOCS_AUDITS,
  RELATED_TESTS,
  SERVER_AUDITS as SELECTED_SERVER_AUDITS,
  SERVER_SUITE_SHARDS,
  VERSION_MANIFESTS,
  changeInventory,
  comparisonBase,
  compactStepOutput,
  defaultConcurrency,
  gitLines,
  ignoredCheckInputs,
  planChecks,
  runSteps,
  serverSuiteCommands,
  snapshotChanges,
  withinDeadline,
  type Step,
} from "./check-changed.ts";
import { VERSION_MANIFESTS as CHECK_VERSIONS_MANIFESTS } from "./check-versions.ts";
import { EXAMPLE_SOURCE, writeCheckChangedProject } from "./testFixtures/checkChangedProject.ts";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

const GiB = 1024 ** 3;
const repoRoot = NodePath.resolve(import.meta.dirname, "..");

describe("check:changed", () => {
  it("keeps VERSION_MANIFESTS aligned with scripts/check-versions.ts", () => {
    assert.deepStrictEqual([...VERSION_MANIFESTS].sort(), [...CHECK_VERSIONS_MANIFESTS].sort());
  });

  it("keeps the first colored diagnostic ahead of fallback errors and trims noise", () => {
    const noise = Array.from({ length: 16 }, (_, i) => `pass ${i}`);
    const diagnostic = "\u001b[31mFAIL\u001b[0m first.test.ts";
    const output = [
      "stderr Error: ignored",
      ...noise,
      diagnostic,
      "AssertionError: expected 1",
      ...noise,
      "FAIL second.test.ts",
    ].join("\n");
    expect(compactStepOutput(output, 1)).toContain(diagnostic);
    expect(compactStepOutput(output, 5)).toBe(
      [
        "... (15 earlier lines omitted)",
        "pass 14",
        "pass 15",
        diagnostic,
        "AssertionError: expected 1",
        "pass 0",
        "... (16 more lines omitted. Rerun without --compact for full output.)",
      ].join("\n"),
    );
    expect(compactStepOutput(["TypeError: broken", ...noise].join("\n"), 4)).toContain(
      "TypeError: broken",
    );
    expect(compactStepOutput(noise.join("\n"), 4)).toMatch(
      /^pass 0\npass 1\n.*12 lines omitted.*\npass 14\npass 15$/,
    );
    expect(compactStepOutput("\nshort\r\n")).toBe("short");
  });

  it("bounds the default concurrency by the scarcer of cores and available memory", () => {
    assert.strictEqual(defaultConcurrency(32, 128 * GiB), 16);
    assert.strictEqual(defaultConcurrency(32, 20 * GiB), 3);
    assert.strictEqual(defaultConcurrency(4, 15 * GiB), 2);
    assert.strictEqual(defaultConcurrency(4, 2 * GiB), 1);
    assert.strictEqual(defaultConcurrency(1, 64 * GiB), 1);
  });

  it("leaves docs and inert repo metadata out of affected packages", () => {
    const packages = readWorkspace();
    for (const file of [
      "docs/user/install.md",
      ".devcontainer/devcontainer.json",
      ".github/ISSUE_TEMPLATE/bug_report.yml",
      ".github/pull_request_template.md",
      ".github/SECURITY.md",
      ".claude/settings.json",
      ".repos",
      ".repos/effect/LLMS.md",
      "hobotnica.json",
      "CHANGELOG.md",
      "CODE_OF_CONDUCT.md",
      ".gitignore",
      ".gitattributes",
      ".env.example",
      ".github/dependabot.yml",
      "assets/brand/hobotnica-mark.svg",
    ]) {
      const { affected, outputs } = decide([file], packages, false);
      assert.deepStrictEqual(affected, [], file);
      assert.isFalse(outputs.test_desktop, file);
    }
  });

  it("runs no package or desktop jobs when only the root .ignore changes", () => {
    const packages = readWorkspace();
    const { affected, outputs } = decide([".ignore"], packages, false);
    assert.deepStrictEqual(affected, []);
    assert.strictEqual(outputs.test_desktop, false);
    // Only the root file is inert; an unknown nested one still runs every job.
    assert.strictEqual(decide(["tools/.ignore"], packages, false).outputs.test_desktop, true);
  });

  it("maps the packaging README and the desktop icon the apps read to their owners", () => {
    const packages = readWorkspace();
    assert.deepStrictEqual(decide(["packaging/linux/README.md"], packages, false).affected, [
      "hobotnica",
    ]);
    assert.includeMembers(decide(["apps/desktop/icons/128x128.png"], packages, false).affected, [
      "@hobotnica/cockpit",
      "hobotnica",
    ]);
  });

  it("keeps a leaf test edit to its own package but fans out shared test code and source", () => {
    const packages = readWorkspace();
    const affected = (files: Array<string>) => decide(files, packages, false).affected;
    assert.deepStrictEqual(affected(["packages/shared/src/HostProcess.test.ts"]), [
      "@hobotnica/shared",
    ]);
    assert.deepStrictEqual(affected(["apps/server/src/security/LocalAuth.test.ts"]), ["hobotnica"]);
    const dependents = affected(["packages/shared/src/agentAwareness.ts"]).length;
    assert.isAbove(dependents, 10);
    for (const files of [
      ["packages/shared/src/agentAwareness.test.ts", "packages/shared/src/agentAwareness.ts"],
      ["packages/shared/src/testUtils/fixture.test.ts"],
      ["packages/shared/src/testkit/fixture.test.ts"],
      ["packages/shared/src/testFixtures/fixture.test.ts"],
      ["packages/shared/src/server.setup.test.ts"],
    ]) {
      assert.strictEqual(affected(files).length, dependents, files.join(", "));
    }
    assert.isAbove(affected(["packages/provider-testing/src/fake.test.ts"]).length, 1);
    // Only markdownText.test.ts reads these.
    for (const file of [
      "packages/shared/src/testing/markdownTextCorpus.ts",
      "packages/shared/src/__fixtures__/markdownText.golden.json",
    ]) {
      assert.deepStrictEqual(affected([file]), ["@hobotnica/shared"], file);
    }
  });

  it.each([
    // A leaf test in scripts/lib stays in scripts; readers only load its source.
    { file: "scripts/lib/cockpit-budgets.test.ts", affected: ["@hobotnica/scripts"] },
    ...["cliExternalPackages", "stageRuntimeDeps", "taggedSourceVersion"].map((name) => ({
      file: `packages/shared/src/${name}.test.ts`,
      affected: ["@hobotnica/shared"],
    })),
    {
      file: "scripts/lib/cockpit-budgets.ts",
      affected: ["@hobotnica/cockpit", "@hobotnica/scripts", "hobotnica"],
    },
    { file: "scripts/lib/dev-runner-lock.ts", affected: ["@hobotnica/scripts"] },
    {
      file: "apps/server/src/bridge/ThemeSyncService.ts",
      affected: ["@hobotnica/cockpit", "hobotnica"],
    },
    {
      file: "apps/cockpit/vite.config.ts",
      affected: ["@hobotnica/cockpit", "@hobotnica/scripts", "hobotnica"],
    },
    ...[
      ".github/scripts/auto-release.mjs",
      ".github/scripts/release-gate.mjs",
      ".github/workflows/release.yml",
      ".github/workflows/auto-release.yml",
      "knip.jsonc",
    ].map((file) => ({ file, affected: ["@hobotnica/scripts"] })),
    // htmlRender.test.ts in shared reads these; shared's dependents do not.
    ...["state/htmlRenderBridge.ts", "components/HtmlRenderFrame.tsx"].map((name) => ({
      file: `apps/cockpit/src/${name}`,
      affected: ["@hobotnica/cockpit", "@hobotnica/shared", "hobotnica"],
    })),
    // Ordinary app edits do not run the scripts suite.
    { file: "apps/server/src/http.ts", affected: ["hobotnica"] },
    { file: "apps/cockpit/src/App.tsx", affected: ["@hobotnica/cockpit", "hobotnica"] },
  ])("maps $file to the packages whose code or tests read it", ({ file, affected }) => {
    assert.isTrue(NodeFS.existsSync(NodePath.join(repoRoot, file)), file);
    const decision = decide([file], readWorkspace(), false);
    assert.deepStrictEqual(decision.affected, affected);
    assert.isFalse(decision.outputs.test_desktop);
  });

  it.each([
    { files: ["apps/server/src/http.test.ts"], full: false, build: false },
    { files: ["apps/cockpit/src/App.isolated.test.tsx"], full: false, build: false },
    {
      files: ["apps/server/src/http.test.ts", "apps/server/src/http.ts"],
      full: false,
      build: true,
    },
    { files: ["packages/contracts/src/settings.ts"], full: false, build: true },
    // main always builds.
    { files: ["apps/server/src/http.test.ts"], full: true, build: true },
  ])("sets build to $build for $files with full $full", ({ files, full, build }) => {
    const { outputs } = decide(files, readWorkspace(), full);
    assert.strictEqual(outputs.build, build);
    assert.isTrue(outputs.test_server || outputs.test_cockpit);
  });

  it("maps smoke-installed-artifact and Linux packaging scripts to their owning apps", () => {
    const packages = readWorkspace();
    const smoke = decide(["scripts/smoke-installed-artifact.ts"], packages, false);
    assert.includeMembers(smoke.affected, ["@hobotnica/cockpit", "hobotnica"]);
    assert.isTrue(smoke.outputs.build);
    assert.isTrue(smoke.outputs.test_cockpit);
    assert.isTrue(smoke.outputs.test_server);

    const linuxPkg = decide(["packaging/linux/install-user-service.sh"], packages, false);
    assert.includeMembers(linuxPkg.affected, ["hobotnica"]);
    assert.isTrue(linuxPkg.outputs.test_server);
    assert.isTrue(linuxPkg.outputs.build);
  });

  it.effect(
    "keeps weighted steps within the budget, in order, and steps sharing a lock one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          options: { weight?: number; lock?: "vitest" | "cargo" } = {},
        ): Step<never> => {
          const slots = Math.min(options.weight ?? 1, 3);
          return {
            name,
            ...options,
            run: Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.lock === "vitest") maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep("1 second");
              active -= slots;
              if (options.lock === "vitest") serialActive--;
              return { ok: true, output: "" };
            }),
          };
        };
        const fiber = yield* runSteps(
          [
            step("light 1"),
            // Above the budget, so it holds every slot rather than never starting.
            step("heavy", { weight: 5 }),
            step("pair", { weight: 2 }),
            step("light 2"),
            step("test 1", { lock: "vitest" }),
            step("test 2", { lock: "vitest" }),
            // Cargo's lock is its own, so it runs beside the Vitest steps.
            step("cargo", { lock: "cargo" }),
          ],
          { concurrency: 3, timeoutSeconds: 60 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        // Lighter steps queued behind the heavy one never start ahead of it.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 2,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
          cargo: 3,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  it.effect("interrupts a step at its timeout and reports TIMEOUT, apart from FAIL", () =>
    Effect.gen(function* () {
      let interrupted = false;
      const fiber = yield* runSteps(
        [
          {
            name: "hangs",
            run: Effect.never.pipe(
              Effect.onInterrupt(() => Effect.sync(() => (interrupted = true))),
            ),
          },
          { name: "fails", run: Effect.succeed({ ok: false, output: "error" }) },
          { name: "passes", run: Effect.succeed({ ok: true, output: "" }) },
        ],
        { concurrency: 3, timeoutSeconds: 10 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("9 seconds");
      assert.isFalse(interrupted);
      yield* TestClock.adjust("1 second");
      const results = yield* Fiber.join(fiber);

      assert.isTrue(interrupted);
      assert.deepStrictEqual(
        results.map(({ name, outcome, time }) => [name, outcome, time]),
        [
          ["hangs", "TIMEOUT", "killed after 10s"],
          ["fails", "FAIL", "0.0s"],
          ["passes", "pass", "0.0s"],
        ],
      );
    }),
  );

  it.effect("kills a running step at the total timeout and skips steps still queued", () =>
    Effect.gen(function* () {
      const started: Array<string> = [];
      const sleeps = (name: string, seconds: number): Step<never> => ({
        name,
        run: Effect.sync(() => started.push(name)).pipe(
          Effect.andThen(Effect.sleep(`${seconds} seconds`)),
          Effect.as({ ok: true, output: "" }),
        ),
      });
      const fiber = yield* runSteps(
        [sleeps("first", 20), sleeps("second", 20), sleeps("third", 1)],
        { concurrency: 1, timeoutSeconds: 60, deadline: 30_000 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("60 seconds");
      const results = yield* Fiber.join(fiber);
      assert.deepStrictEqual(started, ["first", "second"]);
      assert.deepStrictEqual(
        results.map(({ name, outcome, time }) => [name, outcome, time]),
        [
          ["first", "pass", "20.0s"],
          ["second", "TIMEOUT", "killed at the total timeout after 10.0s"],
          ["third", "TIMEOUT", "not started before the total timeout"],
        ],
      );
    }),
  );

  it.effect.each([
    {
      failFast: true,
      ran: ["slow", "fails"],
      expected: [
        ["slow", "cancelled", "killed after an earlier FAIL at 1.0s"],
        ["fails", "FAIL", "1.0s"],
        ["queued", "cancelled", "not started after an earlier FAIL"],
      ],
    },
    {
      failFast: false,
      ran: ["slow", "fails", "queued"],
      expected: [
        ["slow", "pass", "20.0s"],
        ["fails", "FAIL", "1.0s"],
        ["queued", "pass", "1.0s"],
      ],
    },
  ])("with failFast $failFast, a FAIL decides whether the other steps finish", (row) =>
    Effect.gen(function* () {
      const ran: Array<string> = [];
      let interrupted = false;
      const sleeps = (name: string, seconds: number, ok = true): Step<never> => ({
        name,
        run: Effect.sync(() => ran.push(name)).pipe(
          Effect.andThen(Effect.sleep(`${seconds} seconds`)),
          Effect.as({ ok, output: "" }),
          Effect.onInterrupt(() => Effect.sync(() => (interrupted = true))),
        ),
      });
      // "queued" waits on the lock "slow" holds, so it is still queued when "fails" fails.
      const fiber = yield* runSteps(
        [
          { ...sleeps("slow", 20), lock: "vitest" },
          sleeps("fails", 1, false),
          { ...sleeps("queued", 1), lock: "vitest" },
        ],
        { concurrency: 3, timeoutSeconds: 60, failFast: row.failFast },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("60 seconds");
      const results = yield* Fiber.join(fiber);

      assert.strictEqual(interrupted, row.failFast);
      assert.deepStrictEqual(ran, row.ran);
      assert.deepStrictEqual(
        results.map(({ name, outcome, time }) => [name, outcome, time]),
        row.expected,
      );
    }),
  );

  it("reports files added, removed, and changed between two snapshots", () => {
    const snapshot = (digests: Record<string, string>) => ({
      key: JSON.stringify(digests),
      digests: new Map(Object.entries(digests)),
    });
    assert.deepStrictEqual(
      snapshotChanges(
        snapshot({
          "kept.ts": "1",
          "edited.ts": "1",
          "gone.ts": "1",
          "deleted.ts": "1",
          "restored.ts": "missing",
        }),
        snapshot({
          "kept.ts": "1",
          "edited.ts": "2",
          "new.ts": "1",
          "deleted.ts": "missing",
          "tracked.ts": "missing",
        }),
      ),
      {
        added: ["new.ts", "restored.ts"],
        removed: ["deleted.ts", "gone.ts", "tracked.ts"],
        changed: ["edited.ts"],
      },
    );
  });

  it.effect("bounds a phase by the time left before the total deadline", () =>
    Effect.gen(function* () {
      const slow = yield* Effect.sleep("10 seconds").pipe(
        Effect.as("done"),
        withinDeadline(5_000, "hashing the inputs"),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(
        yield* Fiber.join(slow),
        "check:changed: --total-timeout reached while hashing the inputs.",
      );

      let ran = false;
      const late = yield* Effect.sync(() => (ran = true)).pipe(
        withinDeadline(5_000, "listing changes"),
        Effect.flip,
      );
      assert.isFalse(ran);
      assert.strictEqual(late, "check:changed: --total-timeout reached while listing changes.");
      assert.strictEqual(yield* Effect.succeed(1).pipe(withinDeadline(undefined, "planning")), 1);
    }),
  );

  it.effect("fails instead of returning an empty file list when git exits nonzero", () => {
    const spawner = (exitCode: number) =>
      ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(exitCode),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(exitCode === 0 ? "a.ts\nb.ts\n" : "")),
            stderr: Stream.encodeText(
              Stream.make(exitCode === 0 ? "" : "fatal: index file corrupt"),
            ),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
    return Effect.gen(function* () {
      const listed = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(0)),
      );
      assert.deepStrictEqual(listed, ["a.ts", "b.ts"]);
      const error = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(128)),
        Effect.flip,
      );
      assert.strictEqual(
        error,
        "check:changed: git ls-files exited with 128: fatal: index file corrupt",
      );
    });
  });

  it("selects only desktop tests for desktop changes", () => {
    assert.deepStrictEqual(decide(["apps/desktop/src/main.rs"], readWorkspace(), false), {
      affected: [],
      outputs: {
        typecheck: false,
        build: false,
        test: false,
        test_packages: "",
        test_cockpit: false,
        test_server: false,
        test_desktop: true,
      },
    });
  });

  it.each([
    {
      label: "npm only",
      files: ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json"],
      full: false,
      desktop: false,
      js: true,
    },
    {
      label: "workspace JS manifest",
      files: ["apps/server/package.json"],
      full: false,
      desktop: false,
      js: true,
    },
    { label: "Cargo", files: ["apps/desktop/Cargo.lock"], full: false, desktop: true, js: false },
    {
      label: "mixed",
      files: ["pnpm-lock.yaml", "apps/desktop/Cargo.lock"],
      full: false,
      desktop: true,
      js: true,
    },
    {
      label: "workflow",
      files: [".github/workflows/ci.yml"],
      full: false,
      desktop: true,
      js: true,
    },
    { label: "unknown", files: ["unknown/path.txt"], full: false, desktop: true, js: true },
    { label: "missing diff", files: null, full: false, desktop: true, js: true },
    {
      label: "rust toolchain",
      files: ["rust-toolchain.toml"],
      full: false,
      desktop: true,
      js: false,
    },
    { label: "full", files: ["pnpm-lock.yaml"], full: true, desktop: false, js: true },
    {
      label: "full desktop",
      files: ["pnpm-lock.yaml", "apps/desktop/src/main.rs"],
      full: true,
      desktop: true,
      js: true,
    },
    { label: "full missing diff", files: null, full: true, desktop: true, js: true },
  ])("selects CI jobs for $label changes", ({ files, full, desktop, js }) => {
    assert.deepStrictEqual(decide(files, readWorkspace(), full).outputs, {
      typecheck: js,
      build: js,
      test: js,
      test_packages: "",
      test_cockpit: js,
      test_server: js,
      test_desktop: desktop,
    });
  });

  it("keeps a lint rule test edit, and package edits, apart from the whole lint plugin", () => {
    const packages = readWorkspace();
    assert.strictEqual(
      decide(["oxlint-plugin-hobotnica/rules/no-em-dash-copy.test.ts"], packages, false).outputs
        .test_packages,
      "oxlint-plugin-hobotnica",
    );
    const contracts = decide(["packages/contracts/src/settings.ts"], packages, false);
    assert.isTrue(contracts.outputs.test);
    assert.notInclude(contracts.outputs.test_packages.split(" "), "oxlint-plugin-hobotnica");
  });

  const everyJsJob = {
    typecheck: true,
    build: true,
    test: true,
    test_packages: "",
    test_cockpit: true,
    test_server: true,
    test_desktop: false,
  };

  it.each([
    "vite.config.ts",
    "tsconfig.base.json",
    "tsconfig.effect.json",
    ".pnpmfile.cjs",
    "patches/@effect__vitest@4.2.0.patch",
    "apps/cockpit/deps/README.md",
    "oxlint-plugin-hobotnica/index.ts",
    ".github/actions/setup-ci-deps/action.yml",
    ".github/actions/setup-chromium/action.yml",
    "scripts/lib/cockpitAllowedShared.ts",
    "packages/shared/src/testing/vitestDefaults.ts",
    "packages/shared/src/testing/longTempDir.ts",
    "packages/shared/src/testing/providerEnv.ts",
    "packages/shared/src/testing/gitEnv.ts",
    "packages/shared/src/testing/gitRepositoryEnv.ts",
    "packages/shared/src/testing/workerLimit.ts",
    "packages/provider-testing/src/globalSetupTemplateGitRepo.ts",
  ])("runs every JS job but not desktop when %s changes", (file) => {
    assert.isTrue(NodeFS.existsSync(NodePath.join(repoRoot, file)), file);
    assert.deepStrictEqual(decide([file], readWorkspace(), false).outputs, everyJsJob);
  });

  it("runs every JS job when a local file the root Vite config loads changes", () => {
    const config = NodeFS.readFileSync(NodePath.join(repoRoot, "vite.config.ts"), "utf8");
    // Static imports, new URL("./file", import.meta.url), and jsPlugins entries.
    const loaded = [...config.matchAll(/"\.\/([^"*]+\.[cm]?[jt]s)"/g)].map((match) => match[1]!);
    assert.includeMembers(loaded, [
      "scripts/lib/cockpitAllowedShared.ts",
      "packages/shared/src/testing/vitestDefaults.ts",
      "packages/shared/src/testing/workerLimit.ts",
      "packages/provider-testing/src/globalSetupTemplateGitRepo.ts",
      "oxlint-plugin-hobotnica/index.ts",
    ]);
    const packages = readWorkspace();
    for (const file of loaded) {
      const { test_desktop: _, ...js } = decide([file], packages, false).outputs;
      const { test_desktop: __, ...expected } = everyJsJob;
      assert.deepStrictEqual(js, expected, file);
    }
  });

  it("diffs with unquoted paths in the CI action, so a non-ASCII path keeps its package", () => {
    const action = NodeFS.readFileSync(
      NodePath.join(repoRoot, ".github/actions/ci-changes/action.yml"),
      "utf8",
    );
    assert.match(action, /git -c core\.quotePath=false diff --name-only --no-renames/);
  });

  it("selects server tests on cockpit state changes and both contracts and cockpit on golden fixture changes", () => {
    const packages = readWorkspace();
    const cockpitChange = decide(
      ["apps/cockpit/src/state/orchestrationV2Projection.ts"],
      packages,
      false,
    );
    assert.includeMembers(cockpitChange.affected, ["@hobotnica/cockpit", "hobotnica"]);
    assert.isTrue(cockpitChange.outputs.test_cockpit);
    assert.isTrue(cockpitChange.outputs.test_server);
    assert.isTrue(cockpitChange.outputs.build);

    const fixtureChange = decide(
      ["packages/contracts/src/__fixtures__/orchestrationV2.golden.json"],
      packages,
      false,
    );
    assert.includeMembers(fixtureChange.affected, ["@hobotnica/contracts", "@hobotnica/cockpit"]);
    assert.isTrue(fixtureChange.outputs.test_cockpit);
    assert.isTrue(fixtureChange.outputs.test);
  });
});

const absoluteTest = (root: string, file: string) =>
  NodePath.join(root, file).replaceAll("\\", "/");
const broadTests = {
  "apps/cockpit": [
    "apps/cockpit/src/App.test.tsx",
    "apps/cockpit/src/state/orchestrationV2Projection.test.ts",
    ...COCKPIT_AUDITS.filter((file) => file.startsWith("apps/cockpit/")),
  ],
  "packages/contracts": [
    "packages/contracts/src/cockpitWireTypes.test.ts",
    "packages/contracts/src/cockpitWireFixtures.test.ts",
  ],
  "packages/shared": [
    "packages/shared/src/FeatureFlags.test.ts",
    "packages/shared/src/mediaPreview.test.ts",
  ],
  "oxlint-plugin-hobotnica": ["oxlint-plugin-hobotnica/rules/no-em-dash-copy.test.ts"],
  scripts: [
    "scripts/check-changed.test.ts",
    "scripts/generate-cockpit-wire-types.test.ts",
    "scripts/release-gate.test.mjs",
  ],
};
const SERVER_AUDITS = [
  "apps/server/src/packaging/LinuxPackaging.test.ts",
  "apps/server/src/mcp/mcpIdentityGate.test.ts",
  "apps/server/src/provider/AgentContextBudget.test.ts",
  "apps/server/src/provider/AgentInstructionsSmoke.test.ts",
  "apps/server/src/security/noPhoneHome.test.ts",
  "apps/server/src/binCli.docs.test.ts",
  "apps/server/src/provider/builtInDrivers.docs.test.ts",
  "scripts/docs-parity.test.ts",
];
const discover = (filters: ReadonlyArray<string>) =>
  Effect.succeed(
    Object.entries(broadTests).flatMap(([dir, tests]) =>
      filters.includes(`${absoluteTest(repoRoot, dir)}/`)
        ? tests.map((test) => absoluteTest(repoRoot, test))
        : [],
    ),
  );
const planFor = (files: ReadonlyArray<string>, concurrency = 4, browser = true) =>
  planChecks(repoRoot, files, readWorkspace(), concurrency, discover, browser).pipe(
    Effect.provide(NodeServices.layer),
  );
const vitestCommands = (plan: Effect.Success<ReturnType<typeof planFor>>) =>
  plan.commands.filter(({ args }) => args[0] === "test");
const vitestArgs = (plan: Effect.Success<ReturnType<typeof planFor>>, root = repoRoot) =>
  vitestCommands(plan).flatMap(({ args }) =>
    args.slice(4).map((file) => NodePath.relative(root, file).replaceAll("\\", "/")),
  );

describe("planChecks test selection", () => {
  const serverSrc = "apps/server/src";
  const orchestration = `${serverSrc}/orchestration-v2`;
  const adapters = `${orchestration}/Adapters`;
  const testkit = `${orchestration}/testkit`;
  const replayStems = ["AcpRegistry", "Claude", "Codex"].map(
    (provider) => `${testkit}/${provider}ReplayFixtures`,
  );
  const orchestrationStems = (...stems: Array<string>) =>
    stems.map((stem) => `${orchestration}/${stem}`);

  it.effect.each([
    { source: `${adapters}/ClaudeAdapterV2.frames.ts`, stems: [`${adapters}/ClaudeAdapterV2`] },
    {
      source: `${serverSrc}/vcs/GitVcsDriverCore.execute.ts`,
      stems: [`${serverSrc}/vcs/GitVcsDriverCore`],
    },
    { source: `${serverSrc}/git/GitManager.prLookup.ts`, stems: [`${serverSrc}/git/GitManager`] },
    { source: `${adapters}/claudeLaunchSettings.ts`, stems: [`${adapters}/ClaudeAdapterV2`] },
    { source: `${adapters}/codexLaunch.ts`, stems: [`${adapters}/CodexAdapterV2`] },
    { source: `${adapters}/acpLaunch.ts`, stems: [`${adapters}/AcpAdapterV2`] },
    { source: `${adapters}/CodexAdapterV2Launch.ts`, stems: [`${adapters}/CodexAdapterV2`] },
    { source: `${adapters}/AcpAdapterV2Launch.ts`, stems: [`${adapters}/AcpAdapterV2`] },
    ...["adapter", "glmFlavor"].map((name) => ({
      source: `packages/provider-acp-registry/src/server/${name}.ts`,
      stems: [`${adapters}/AcpRegistryAdapterV2`],
    })),
    ...["adapter", "acpPostSettle"].map((name) => ({
      source: `packages/provider-acp/src/server/${name}.ts`,
      stems: ["AcpAdapterV2", "AcpRegistryAdapterV2", "AntigravityAdapterV2"].map(
        (stem) => `${adapters}/${stem}`,
      ),
    })),
    {
      source: `${orchestration}/projection/windowReads.ts`,
      stems: [
        ...orchestrationStems(
          "ProjectionStore",
          "ProjectionControlReads",
          "ProjectionRecovery",
          "ProjectionSettlement",
          "ProjectionStreamedUpserts",
          "WireProjection",
        ),
        `${serverSrc}/persistence/GoldenSchema`,
      ],
    },
    ...["messageRunStart.ts", "threadMutationTypes.ts"].map((name) => ({
      source: `${orchestration}/orchestrator/${name}`,
      stems: orchestrationStems(
        "Orchestrator",
        "DelegatedCompletionDelivery",
        "SteeringCompletion",
        "ThreadStop",
        "WaveCoordinator",
      ),
    })),
    {
      source: `${serverSrc}/mcp/orchestrator/taskStatus.ts`,
      stems: [
        `${serverSrc}/mcp/OrchestratorMcpService`,
        `${serverSrc}/mcp/OrchestratorMcpToolkit.integration`,
      ],
    },
    {
      source: `${orchestration}/providerSession/sessionLifetime.ts`,
      stems: orchestrationStems("ProviderSessionManager"),
    },
    {
      source: `${orchestration}/turnStart/deliverHandoffs.ts`,
      stems: orchestrationStems("ProviderTurnStartService", "TurnStartReads"),
    },
    {
      source: `${orchestration}/WakeGroups.ts`,
      stems: orchestrationStems("DelegatedCompletionDelivery.wakeGroups"),
    },
    {
      source: `${orchestration}/ProviderContinuationService.ts`,
      stems: orchestrationStems("ProviderContinuationService", "DelegatedCompletionDelivery"),
    },
    ...["OrchestratorScenario", "ProviderReplayFixtures", "ProviderReplayHarness"].map((name) => ({
      source: `${testkit}/${name}.ts`,
      stems: [...replayStems, `${testkit}/ProviderSwitch`],
    })),
    { source: `${testkit}/fixtures/simple/input.ts`, stems: replayStems },
    { source: `${testkit}/fixtures/index.ts`, stems: replayStems },
    ...[
      { file: "simple/claude_transcript.ndjson", provider: "Claude" },
      { file: "simple/codex_output.ts", provider: "Codex" },
      { file: "acp_elicitation/registry_transcript.ndjson", provider: "AcpRegistry" },
      { file: "todo_list/grok_output.ts", provider: "AcpRegistry" },
    ].map(({ file, provider }) => ({
      source: `${testkit}/fixtures/${file}`,
      stems: [`${testkit}/${provider}ReplayFixtures`],
    })),
    {
      source: `${testkit}/fixtures/thread_fork_native/codex_transcript.ndjson`,
      stems: [`${testkit}/CodexReplayFixtures`, `${testkit}/ThreadFork`],
    },
    { source: "packages/provider-acp/src/server/missingAdapters.ts", stems: [] },
  ])("discovers test families for $source", ({ source, stems }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const tests = stems.flatMap((stem) => [`${stem}.test.ts`, `${stem}.split.test.ts`]);
        if (stems.length > 0) tests.push(`${stems[0]}.browser.test.ts`);
        for (const file of [source, ...tests, ...stems.map((stem) => `${stem}Extra.test.ts`)]) {
          const absolute = NodePath.join(root, file);
          yield* fs.makeDirectory(NodePath.dirname(absolute), { recursive: true });
          yield* fs.writeFileString(absolute, "");
        }

        const plan = yield* planChecks(root, [source], readWorkspace(), 4, () =>
          Effect.succeed([]),
        );
        assert.deepStrictEqual(vitestArgs(plan, root).sort(), tests.sort());
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      source: `${orchestration}/FoundationPersistence.testkit.ts`,
      expected: [
        "FoundationPersistence.compaction-workers.test.ts",
        "FoundationPersistence.guards-recovery.test.ts",
        "FoundationPersistence.outbox.test.ts",
        "FoundationPersistence.provider-batches.test.ts",
      ],
    },
    {
      source: `${orchestration}/projection/windowReads.ts`,
      expected: [
        "ProjectionStore.records-reads.test.ts",
        "ProjectionStore.recovery-forks.test.ts",
        "ProjectionStore.shells-activity.test.ts",
        "ProjectionStore.timeline-paging.test.ts",
      ],
    },
    {
      source: `${orchestration}/providerSession/sessionLifetime.ts`,
      expected: [
        "ProviderSessionManager.lifecycle-idle.test.ts",
        "ProviderSessionManager.mcp-credentials.test.ts",
        "ProviderSessionManager.release-requests.test.ts",
        "ProviderSessionManager.threads-workspaces.test.ts",
      ],
    },
    {
      source: `${orchestration}/orchestrator/messageRunStart.ts`,
      expected: [
        "SteeringCompletion.ordering-deferred.integration.test.ts",
        "SteeringCompletion.queue-promotion.integration.test.ts",
        "SteeringCompletion.stop-goals.integration.test.ts",
        "SteeringCompletion.wakes-delivery.integration.test.ts",
        "WaveCoordinator.paging-admission.test.ts",
        "WaveCoordinator.pause-resume.test.ts",
        "WaveCoordinator.rosters-status.test.ts",
        "WaveCoordinator.settlement-recovery.test.ts",
      ],
    },
    {
      source: `${orchestration}/runtimeLayer.ts`,
      expected: [
        "runtimeLayer.data-plane.test.ts",
        "runtimeLayer.deletion-questions.test.ts",
        "runtimeLayer.pr-watches.test.ts",
        "runtimeLayer.queue-settlement.test.ts",
        "runtimeLayer.quota-recovery.test.ts",
      ],
    },
  ])("selects every split orchestration-v2 sibling test for $source", ({ source, expected }) =>
    Effect.gen(function* () {
      const expectedPaths = expected.map((file) => `${orchestration}/${file}`);
      for (const file of [source, ...expectedPaths]) {
        assert.isTrue(NodeFS.existsSync(NodePath.join(repoRoot, file)), file);
      }
      assert.includeMembers(vitestArgs(yield* planFor([source])), expectedPaths);
    }),
  );

  it.effect.each([
    {
      source: `${orchestration}/EffectExecutor.ts`,
      expected: [`${orchestration}/EffectWorker.test.ts`],
    },
    ...["runTerminalWriter.ts", "providerEventRouting.ts"].map((name) => ({
      source: `${orchestration}/${name}`,
      expected: [`${orchestration}/RunExecutionService.test.ts`],
    })),
    ...["subagentTelemetryReducer.ts", "subagentTelemetryThrottle.ts"].map((name) => ({
      source: `${orchestration}/${name}`,
      expected: [`${orchestration}/SubagentActivityHub.test.ts`],
    })),
    {
      source: `${orchestration}/workspaceProvisioning.ts`,
      expected: [`${orchestration}/ThreadLaunchService.test.ts`],
    },
    {
      source: `${orchestration}/pullRequestWatchHelpers.ts`,
      expected: [
        `${orchestration}/Orchestrator.control-reads.test.ts`,
        `${orchestration}/pullRequestWatch.test.ts`,
        `${orchestration}/PullRequestWatchReactor.test.ts`,
        `${orchestration}/runtimeLayer.pr-watches.test.ts`,
      ],
    },
    ...["taskFolderCleanupMerged.ts", "workspaceProcesses.ts"].map((name) => ({
      source: `${serverSrc}/workspace/${name}`,
      expected: [
        `${serverSrc}/workspace/TaskFolders.test.ts`,
        `${serverSrc}/workspace/pruneWorktreePackages.test.ts`,
      ],
    })),
    ...["serverBrowserDownloads.ts", "serverBrowserSnapshot.ts"].map((name) => ({
      source: `${serverSrc}/preview/${name}`,
      expected: [
        `${serverSrc}/preview/ServerBrowser.test.ts`,
        `${serverSrc}/preview/ServerBrowser.browser.test.ts`,
        `${serverSrc}/preview/ServerBrowserPage.test.ts`,
        `${serverSrc}/preview/ServerBrowserPage.browser.test.ts`,
      ],
    })),
    ...["providerSnapshotMerge.ts", "providerWorkspaceSnapshots.ts"].map((name) => ({
      source: `${serverSrc}/provider/${name}`,
      expected: [
        `${serverSrc}/provider/ProviderRegistry.claudeStatus.test.ts`,
        `${serverSrc}/provider/ProviderRegistry.codexStatus.test.ts`,
        `${serverSrc}/provider/ProviderRegistry.lifecycle.test.ts`,
        `${serverSrc}/provider/ProviderRegistry.snapshotMerge.test.ts`,
      ],
    })),
    ...[
      "AntigravityChildIdentity.ts",
      "AntigravityProtobuf.ts",
      "AntigravityTranscriptProjection.ts",
    ].map((name) => ({
      source: `${serverSrc}/provider/acp/${name}`,
      expected: [`${serverSrc}/provider/acp/AntigravityChildWork.test.ts`],
    })),
    {
      source: `${serverSrc}/mcp/threadLaunch.ts`,
      expected: [
        `${serverSrc}/mcp/McpHttpServer.test.ts`,
        `${serverSrc}/mcp/toolkits/project/handlers.test.ts`,
      ],
    },
    {
      source: `${serverSrc}/mcp/pullRequests/shortenStatusComment.ts`,
      expected: [
        `${serverSrc}/mcp/toolkits/pullRequests/handlers.test.ts`,
        `${serverSrc}/mcp/toolkits/pullRequests/shortenStatusComment.test.ts`,
        `${serverSrc}/mcp/McpHttpServer.test.ts`,
      ],
    },
  ])("selects non-audit owner suites for extracted server module $source", ({ source, expected }) =>
    Effect.gen(function* () {
      for (const file of [source, ...expected]) {
        assert.isTrue(NodeFS.existsSync(NodePath.join(repoRoot, file)), file);
      }
      const auditSet = new Set(SERVER_AUDITS);
      for (const file of expected) {
        assert.isFalse(auditSet.has(file), file);
      }
      const selected = vitestArgs(yield* planFor([source]));
      assert.includeMembers(selected, expected);
    }),
  );

  it("names only test files that exist", () => {
    for (const file of [
      ...SELECTED_SERVER_AUDITS,
      ...COCKPIT_AUDITS,
      ...DOCS_AUDITS,
      ...RELATED_TESTS.flatMap(([, tests]) => tests),
    ]) {
      assert.isTrue(NodeFS.existsSync(NodePath.join(repoRoot, file)), file);
    }
  });

  it.effect.each([
    {
      label: "the local auth HTTP routes",
      files: ["apps/server/src/security/localAuthHttp.ts"],
      tests: [
        ...SERVER_AUDITS,
        "apps/server/src/security/LocalAuth.test.ts",
        "apps/server/src/security/Stage1c2Integration.test.ts",
      ],
    },
    {
      label: "Linux packaging",
      files: ["packaging/linux/hobotnica.service"],
      tests: [...SERVER_AUDITS, "apps/server/src/packaging/LinuxPackagingUpgrade.test.ts"],
    },
    {
      label: "a cockpit source file",
      files: ["apps/cockpit/src/App.tsx"],
      tests: [
        "apps/cockpit/src/App.isolated.test.tsx",
        ...broadTests["apps/cockpit"],
        ...SERVER_AUDITS,
      ],
    },
    {
      label: "a leaf package test",
      files: ["packages/shared/src/FeatureFlags.test.ts"],
      tests: broadTests["packages/shared"],
    },
    {
      label: "a lint rule test",
      files: ["oxlint-plugin-hobotnica/rules/no-em-dash-copy.test.ts"],
      tests: broadTests["oxlint-plugin-hobotnica"],
    },
    {
      label: "the lint plugin",
      files: ["oxlint-plugin-hobotnica/index.ts"],
      tests: [...Object.values(broadTests).flat(), ...SERVER_AUDITS],
    },
    {
      label: "a Rust-only desktop change",
      files: ["apps/desktop/src/main.rs"],
      tests: ["apps/server/src/security/noPhoneHome.test.ts"],
    },
    {
      label: "a user doc",
      files: ["docs/user/install.md"],
      tests: [
        "apps/cockpit/src/components/SettingsModal.docs.test.ts",
        "apps/server/src/binCli.docs.test.ts",
        "apps/server/src/mcp/mcpDocs.docs.test.ts",
        "apps/server/src/provider/builtInDrivers.docs.test.ts",
        "packages/contracts/src/projectFile.docs.test.ts",
        "scripts/docs-parity.test.ts",
      ],
    },
    {
      label: "a nested markdown file outside docs/",
      files: [".github/SECURITY.md"],
      tests: [
        "apps/cockpit/src/components/SettingsModal.docs.test.ts",
        "apps/server/src/binCli.docs.test.ts",
        "apps/server/src/mcp/mcpDocs.docs.test.ts",
        "apps/server/src/provider/builtInDrivers.docs.test.ts",
        "packages/contracts/src/projectFile.docs.test.ts",
        "scripts/docs-parity.test.ts",
      ],
    },
    { label: "the changelog", files: ["CHANGELOG.md"], tests: [...DOCS_AUDITS].sort() },
    {
      label: "the devcontainer Node floor config",
      files: [".devcontainer/devcontainer.json"],
      tests: ["scripts/docs-parity.test.ts"],
    },
    {
      label: "the bug report template Node floor",
      files: [".github/ISSUE_TEMPLATE/bug_report.yml"],
      tests: ["scripts/docs-parity.test.ts"],
    },
  ])("emits the Vitest filters for $label", ({ files, tests }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(vitestArgs(yield* planFor(files)).sort(), [...tests].sort());
    }),
  );

  it.effect("runs each golden fixture test once, inside the suites that cover it", () =>
    Effect.gen(function* () {
      const args = vitestArgs(
        yield* planFor(["packages/contracts/src/__fixtures__/orchestrationV2.golden.json"]),
      );
      for (const file of [...broadTests["apps/cockpit"], ...broadTests["packages/contracts"]]) {
        assert.strictEqual(args.filter((arg) => arg === file).length, 1, file);
      }
    }),
  );

  it.effect.each([
    { file: ".github/scripts/ci-changes.cjs", docsParity: ["scripts/docs-parity.test.ts"] },
    { file: ".github/scripts/release-gate.mjs", docsParity: [] },
  ])("runs the scripts suite, not a second copy of its test, for $file", ({ file, docsParity }) =>
    Effect.gen(function* () {
      const args = vitestArgs(yield* planFor([file]));
      assert.deepStrictEqual(
        args.filter((arg) => arg.startsWith("scripts/")).sort(),
        [...broadTests.scripts, ...docsParity].sort(),
      );
      assert.isFalse(args.some((arg) => arg.startsWith("apps/server/scripts/")));
    }),
  );

  it.effect("leaves out real-Chromium tests when no local browser can run them", () =>
    Effect.gen(function* () {
      const files = ["apps/server/src/htmlRender/HtmlRender.ts"];
      const browserTest = "apps/server/src/htmlRender/HtmlRender.browser.test.ts";
      const withBrowser = yield* planFor(files);
      assert.include(vitestArgs(withBrowser), browserTest);
      assert.isFalse(withBrowser.browserTestsSkipped);

      const withoutBrowser = yield* planFor(files, 4, false);
      assert.notInclude(vitestArgs(withoutBrowser), browserTest);
      assert.include(vitestArgs(withoutBrowser), "apps/server/src/htmlRender/HtmlRender.test.ts");
      assert.isTrue(withoutBrowser.browserTestsSkipped);
    }),
  );

  it.effect.each([
    "apps/server/src/testUtils/serverCiExcludes.ts",
    "apps/server/src/testUtils/shardWeights.json",
    "apps/server/src/testUtils/parallelServerTests.json",
    "apps/server/src/testUtils/parallelServerTests.ts",
    "apps/server/src/testUtils/serialServerTests.json",
    "apps/server/vite.config.ts",
    "vite.config.ts",
    "apps/server/src/testUtils/weightedShardSequencer.ts",
    "apps/server/scripts/update-test-shard-weights.ts",
    ".github/workflows/ci.yml",
    "apps/server/src/background/DeletedForCheckChanged.test.ts",
  ])("runs the server CI job audit for %s, even if the file is absent", (file) =>
    Effect.gen(function* () {
      const args = vitestArgs(yield* planFor([file]));
      assert.include(args, "apps/server/src/testUtils/serverCiJobs.test.ts");
      assert.notInclude(args, file);
    }),
  );

  it.effect.each([
    "apps/server/src/mcp/toolkits/html/tools.ts",
    "apps/server/src/mcp/McpToolExposure.ts",
    "apps/server/src/mcp/McpHttpServer.ts",
  ])("runs MCP docs parity and Claude MCP permission tests for %s", (file) =>
    Effect.gen(function* () {
      const args = vitestArgs(yield* planFor([file]));
      assert.include(args, "apps/server/src/mcp/mcpDocs.docs.test.ts");
      assert.include(
        args,
        "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.permissions-mcp.test.ts",
      );
    }),
  );

  it.effect.each([
    ...[
      "PullRequestMcpService.ts",
      "pullRequests/shortenStatusComment.ts",
      "toolkits/pullRequests/tools.ts",
      "previewSnapshotBounds.ts",
    ].map((name) => ({
      file: `apps/server/src/mcp/${name}`,
      tests: [
        "apps/server/src/mcp/toolkits/pullRequests/handlers.test.ts",
        "apps/server/src/mcp/toolkits/pullRequests/shortenStatusComment.test.ts",
        "apps/server/src/mcp/McpHttpServer.test.ts",
      ],
    })),
    {
      file: "apps/server/src/mcp/threadLaunch.ts",
      tests: [
        "apps/server/src/mcp/McpHttpServer.test.ts",
        "apps/server/src/mcp/toolkits/project/handlers.test.ts",
      ],
    },
    {
      file: "apps/server/scripts/acp-mock-agent.ts",
      tests: ["apps/server/src/testUtils/bundledAcpAgents.test.ts"],
    },
    {
      file: "apps/server/scripts/dev-replay/showcase_transcript.ndjson",
      tests: ["apps/server/scripts/dev-replay-agent.test.ts"],
    },
    ...["stageRuntimeDeps", "cliExternalPackages"].map((name) => ({
      file: `packages/shared/src/${name}.ts`,
      tests: ["apps/server/src/cli/update.test.ts"],
    })),
    {
      file: "packages/shared/src/cliBundlerExternals.ts",
      tests: [
        "packages/shared/src/cliExternalPackages.test.ts",
        "scripts/smoke-installed-artifact.test.ts",
      ],
    },
    {
      file: "apps/server/integration/SqlStatementCounter.integration.ts",
      tests: ["apps/server/integration/transferBudgetV2.integration.test.ts"],
    },
    {
      file: "apps/server/integration/TransferBudgetV2Fixture.integration.ts",
      tests: [
        "apps/server/integration/transferBudgetV2.integration.test.ts",
        "apps/server/integration/TransferBudgetColdOpen.test.ts",
      ],
    },
  ])("runs the tests that cover $file from elsewhere", ({ file, tests }) =>
    Effect.gen(function* () {
      assert.isTrue(NodeFS.existsSync(NodePath.join(repoRoot, file)), file);
      assert.includeMembers(vitestArgs(yield* planFor([file])), tests);
    }),
  );

  it.effect("leaves server tests to --server-suite but keeps the other packages' tests", () =>
    Effect.gen(function* () {
      const files = [
        "apps/server/src/http.ts",
        "apps/server/src/htmlRender/HtmlRender.ts",
        "packages/shared/src/FeatureFlags.test.ts",
      ];
      const plan = yield* planChecks(
        repoRoot,
        files,
        readWorkspace(),
        4,
        discover,
        true,
        files,
        true,
      ).pipe(Effect.provide(NodeServices.layer));
      const expected = vitestArgs(yield* planFor(files)).filter(
        (file) => !file.startsWith("apps/server/"),
      );
      assert.includeMembers(expected, broadTests["packages/shared"]);
      assert.deepStrictEqual(vitestArgs(plan), expected);
    }),
  );

  it.effect.each([1, 2, 8])("separates all four lanes with a %i-slot budget", (concurrency) =>
    Effect.gen(function* () {
      const parallel = "apps/server/scripts/syncClientDistAdditive.test.ts";
      const serial = "apps/server/src/http.test.ts";
      const browser = "apps/server/src/htmlRender/HtmlRender.browser.test.ts";
      const transfer = "apps/server/integration/transferBudgetV2.integration.test.ts";
      const serialManifestPath = NodePath.join(
        repoRoot,
        "apps/server/src/testUtils/serialServerTests.json",
      );
      const serialManifestFixture = JSON.stringify([
        { file: "src/http.test.ts", reason: "lane separation test fixture" },
      ]);
      const layerWithSerialFixture = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return {
            ...fs,
            readFileString: (filePath: string, encoding?: string) =>
              NodePath.resolve(filePath) === serialManifestPath
                ? Effect.succeed(serialManifestFixture)
                : fs.readFileString(filePath, encoding),
          };
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));
      const plan = yield* planChecks(
        repoRoot,
        ["scripts/check-changed.test.ts", parallel, serial, browser, transfer],
        readWorkspace(),
        concurrency,
        discover,
        true,
      ).pipe(Effect.provide(layerWithSerialFixture));
      const workers = Math.min(concurrency, 4);
      const lanes = [
        { name: "parallel", weight: workers, files: [parallel, ...broadTests.scripts] },
        { name: "serial", weight: 1, files: [serial] },
        { name: "browser", weight: 1, files: [browser] },
        { name: "transfer", weight: 1, files: [transfer] },
      ];
      const commands = vitestCommands(plan);
      assert.lengthOf(commands, lanes.length);
      for (const [index, { name, weight, files }] of lanes.entries()) {
        const command = commands[index]!;
        assert.isTrue(command.name.startsWith(`test (${name},`));
        assert.strictEqual(command.weight, weight);
        assert.strictEqual(command.lock, "vitest");
        assert.strictEqual(command.args[3], `--maxWorkers=${weight}`);
        assert.includeMembers(
          command.args.slice(4),
          files.map((file) => absoluteTest(repoRoot, file)),
        );
      }
      const args = vitestArgs(plan);
      assert.lengthOf(args, new Set(args).size);
    }),
  );

  it.effect("keeps a narrow server selection and expands an affected package suite", () =>
    Effect.gen(function* () {
      const source = "apps/server/src/htmlRender/HtmlRender.ts";
      const plan = yield* planFor([source, "packages/shared/src/FeatureFlags.test.ts"]);
      assert.includeMembers(vitestArgs(plan), [
        "apps/server/src/htmlRender/HtmlRender.test.ts",
        ...broadTests["packages/shared"],
      ]);
      assert.isFalse(
        vitestArgs(plan).some((file) => file.startsWith("apps/server/src/git/GitManager.")),
      );
    }),
  );

  it.effect("does not run an unfiltered command for an empty suite", () =>
    Effect.gen(function* () {
      const discover = vi.fn(() => Effect.succeed([]));
      const plan = yield* planChecks(
        repoRoot,
        ["packages/shared/src/DeletedForCheckChanged.test.ts"],
        readWorkspace(),
        4,
        discover,
      ).pipe(Effect.provide(NodeServices.layer));
      expect(discover).toHaveBeenCalledWith(
        expect.arrayContaining([`${absoluteTest(repoRoot, "packages/shared")}/`]),
      );
      assert.isEmpty(vitestCommands(plan));
    }),
  );

  it.effect.each(["knip.jsonc", "scripts/knip-production-baseline.json"])(
    "checks knip when %s changes",
    (file) =>
      Effect.gen(function* () {
        const plan = yield* planFor([file]);
        expect(plan.commands).toContainEqual({
          name: "knip production",
          args: ["run", "knip:check:production"],
        });
      }),
  );

  it.effect("lints and formats the whole repo when lint rules or the root config change", () =>
    Effect.gen(function* () {
      for (const file of ["oxlint-plugin-hobotnica/index.ts", "vite.config.ts"]) {
        const plan = yield* planFor([file]);
        assert.deepStrictEqual(
          plan.commands.filter(({ name }) => /^(format|lint)\b/.test(name)).map(({ args }) => args),
          [
            ["fmt", "--check"],
            ["run", "lint"],
          ],
          file,
        );
      }
    }),
  );

  it.effect.each([
    "apps/server/package.json",
    "apps/cockpit/package.json",
    "packages/contracts/package.json",
    "apps/desktop/tauri.conf.json",
    "apps/desktop/Cargo.toml",
    "apps/desktop/Cargo.lock",
    "CHANGELOG.md",
  ])("checks versions when %s changes", (file) =>
    Effect.gen(function* () {
      const plan = yield* planFor([file]);
      assert.deepStrictEqual(plan.commands.find(({ name }) => name === "versions")?.args, [
        "run",
        "check:versions",
      ]);
    }),
  );

  it.effect.each([
    "packages/contracts/src/settings.ts",
    "packages/contracts/src/cockpitWireTypes.gen.ts",
    "packages/contracts/scripts/cockpitWireTypes.source.ts",
    "scripts/generate-cockpit-wire-types.ts",
    "tsconfig.base.json",
    "packages/contracts/tsconfig.json",
    "pnpm-lock.yaml",
    "scripts/package.json",
  ])("checks the generated cockpit wire types when %s changes", (file) =>
    Effect.gen(function* () {
      const plan = yield* planFor([file]);
      assert.deepStrictEqual(
        plan.commands.find(({ name }) => name === "cockpit wire types")?.args,
        ["run", "check:cockpit-wire-types"],
      );
    }),
  );

  it.effect.each([
    "packages/contracts/src/cockpitWireTypes.gen.ts",
    "packages/contracts/scripts/cockpitWireTypes.source.ts",
    "scripts/generate-cockpit-wire-types.ts",
  ])("runs the cockpit wire type and generator tests when %s changes", (file) =>
    Effect.gen(function* () {
      const args = vitestArgs(yield* planFor([file]));
      assert.includeMembers(args, [
        "packages/contracts/src/cockpitWireTypes.test.ts",
        "scripts/generate-cockpit-wire-types.test.ts",
      ]);
    }),
  );

  it.effect.each([
    "packages/contracts/package.json",
    "packages/contracts/src/cockpitWireFixtures.test.ts",
    "packages/contracts/src/__fixtures__/orchestrationV2.golden.json",
    "apps/cockpit/src/App.tsx",
    "scripts/check-changed.ts",
  ])("leaves the cockpit wire types check out when only %s changes", (file) =>
    Effect.gen(function* () {
      const plan = yield* planFor([file]);
      assert.isUndefined(plan.commands.find(({ name }) => name === "cockpit wire types"));
    }),
  );

  it.effect.each([
    { file: "packages/source-control-github/src/server/pullRequestReads.graphql", runs: true },
    { file: "packages/source-control-github/src/server/pullRequestReads.graphql.ts", runs: true },
    { file: "packages/source-control-github/schema/github.graphql", runs: true },
    { file: "packages/source-control-github/graphql.config.ts", runs: true },
    { file: "packages/source-control-github/package.json", runs: true },
    { file: "pnpm-workspace.yaml", runs: true },
    { file: "pnpm-lock.yaml", runs: true },
    { file: "packages/source-control-github/src/server/driver.ts", runs: false },
    { file: "packages/source-control-github/tsconfig.json", runs: false },
  ])("sets the generated GraphQL check to $runs when $file changes", ({ file, runs }) =>
    Effect.gen(function* () {
      assert.isTrue(NodeFS.existsSync(NodePath.join(repoRoot, file)), file);
      const plan = yield* planFor([file]);
      assert.strictEqual(
        plan.commands.some(({ args }) => args.includes("generate")),
        runs,
      );
    }),
  );

  it.effect.each([
    { file: "rust-toolchain.toml", runs: true },
    { file: "vite.config.ts", runs: false },
  ])("sets the desktop checks to $runs when $file changes, as CI does", ({ file, runs }) =>
    Effect.gen(function* () {
      const { commands } = yield* planFor([file]);
      assert.deepStrictEqual(
        commands.map(({ args }) => args[1]).filter((name) => name?.startsWith("desktop:")),
        runs ? ["desktop:fmt:check", "desktop:test", "desktop:clippy"] : [],
      );
    }),
  );

  it.effect.each([
    "apps/cockpit/src/App.tsx",
    "apps/cockpit/src/styles/synaptic.css",
    "packages/shared/src/rosterMatch.ts",
    "pnpm-lock.yaml",
    "vite.config.ts",
    "scripts/lib/cockpitAllowedShared.ts",
    "scripts/lib/cockpit-budgets.ts",
    "scripts/check-cockpit-budgets.ts",
  ])("checks cockpit bundle budgets when %s changes", (file) =>
    Effect.gen(function* () {
      const plan = yield* planFor([file]);
      assert.deepStrictEqual(plan.commands.find(({ name }) => name === "cockpit budgets")?.args, [
        "run",
        "check:cockpit-budgets",
      ]);
    }),
  );

  it.effect.each([
    "apps/cockpit/src/App.test.tsx",
    "apps/cockpit/src/state/constellationSelectors.test.ts",
    "apps/cockpit/README.md",
    "apps/server/src/http.ts",
    "packages/shared/src/HostProcess.ts",
    "apps/desktop/src/main.rs",
    "scripts/check-changed.ts",
  ])("leaves cockpit bundle budgets out when only %s changes", (file) =>
    Effect.gen(function* () {
      const plan = yield* planFor([file]);
      assert.isUndefined(plan.commands.find(({ name }) => name === "cockpit budgets"));
    }),
  );

  it.effect("lists the jobs only CI runs, desktop build included", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual((yield* planFor(["apps/desktop/src/main.rs"])).ciOnly, [
        "desktop:build",
      ]);
      assert.deepStrictEqual(
        (yield* planFor(["apps/server/src/security/localAuthHttp.ts"])).ciOnly,
        ["server test suite", "server browser tests", "build"],
      );
    }),
  );
});

describe("--server-suite", () => {
  const workflow = NodeFS.readFileSync(NodePath.join(repoRoot, ".github/workflows/ci.yml"), "utf8");
  const serverStep = (step: string) => {
    const match = new RegExp(
      `- name: ${step}\\n(?:\\s+if: .*\\n)?\\s+working-directory: (.+)\\n\\s+run: vp (.+)\\n`,
    ).exec(workflow);
    assert.isNotNull(match, `ci.yml step "${step}"`);
    return { cwd: match![1]!.trim(), run: match![2]!.trim() };
  };

  it.each([1, 2, 8])("runs ci.yml's server jobs from apps/server with %i slots", (slots) => {
    const workers = Math.min(slots, 4);
    const matrix = /\n {8}shard: \[([\d, ]+)\]\n/.exec(workflow)?.[1]?.split(", ") ?? [];
    assert.strictEqual(matrix.length, SERVER_SUITE_SHARDS);
    const shard = serverStep("Test server");
    const expected = [
      ...matrix.map((index) =>
        shard.run
          .replace("${{ matrix.shard }}/${{ strategy.job-total }}", `${index}/${matrix.length}`)
          .replace(/--maxWorkers=\d+$/, `--maxWorkers=${workers}`),
      ),
      serverStep("Check orchestration transfer budgets").run,
      serverStep("Test server browser").run,
    ].map((run) => run.split(" "));
    const commands = serverSuiteCommands(slots, true);
    assert.deepStrictEqual(
      commands.map(({ args }) => args),
      expected,
    );
    for (const command of commands) {
      assert.strictEqual(command.cwd, shard.cwd);
      assert.strictEqual(command.lock, "vitest");
    }
    assert.deepStrictEqual(
      serverSuiteCommands(slots, false).map(({ name }) => name),
      commands.map(({ name }) => name).filter((name) => name !== "server browser tests"),
    );
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
// Git for Windows rejects the null device as a config path, so use an empty file.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "hobotnica-check-changed-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));
const fixtureConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

// History A -> B -> C, with HEAD at C. Each remote's main points at A or B.
function fixture(remotes: Record<string, "A" | "B">) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-check-changed-")),
  );
  const commits: Record<string, string> = {};
  const trees: Record<string, string> = {};
  try {
    const write = (file: string, content: string) => {
      const path = NodePath.join(root, file);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, content);
    };
    const git = (...args: Array<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
    git("init");
    for (const name of ["A", "B", "C"]) {
      write(`${name}.txt`, name);
      git("add", ".");
      git("commit", "-m", name);
      commits[name] = git("rev-parse", "HEAD");
      trees[name] = git("rev-parse", "HEAD^{tree}");
    }
    for (const [remote, commit] of Object.entries(remotes)) {
      git("remote", "add", remote, NodePath.join(root, "missing"));
      git("update-ref", `refs/remotes/${remote}/main`, commits[commit]!);
    }
  } catch (error) {
    NodeFS.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    commits,
    trees,
    root,
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

const inFixture = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* effect.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => spawner.spawn(ChildProcess.setEnv(command, env))),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));
const compare = (root: string, ref: Option.Option<string>) => inFixture(comparisonBase(root, ref));

it.effect.each(["upstream", "team/upstream"])(
  "compares against %s/main when the fork's origin/main lags it",
  (remote) =>
    Effect.gen(function* () {
      const project = yield* Effect.acquireDisposable(
        Effect.sync(() => fixture({ origin: "A", [remote]: "B" })),
      );
      const result = yield* compare(project.root, Option.none());
      assert.strictEqual(result.base, project.trees.B);
      assert.strictEqual(result.ref, remote + "/main");
    }),
);

it.effect("compares against an explicit ref instead of the closest remote main", () =>
  Effect.gen(function* () {
    const project = yield* Effect.acquireDisposable(
      Effect.sync(() => fixture({ origin: "A", upstream: "B" })),
    );
    const result = yield* compare(project.root, Option.some("origin/main"));
    assert.strictEqual(result.base, project.trees.A);
    assert.strictEqual(result.ref, "origin/main");
  }),
);

it.effect("compares against an exact base that HEAD rewound past, or the empty tree", () =>
  Effect.gen(function* () {
    const project = yield* Effect.acquireDisposable(Effect.sync(() => fixture({})));
    const git = (...args: Array<string>) =>
      NodeChildProcess.execFileSync("git", args, {
        cwd: project.root,
        encoding: "utf8",
        env,
      }).trim();
    const later = project.commits.C!;
    git("reset", "--quiet", "--hard", project.commits.B!);
    assert.strictEqual((yield* compare(project.root, Option.some(later))).base, project.trees.B);
    const exact = (ref: string) => inFixture(comparisonBase(project.root, Option.some(ref), true));
    assert.deepStrictEqual(yield* exact(later), {
      ref: later,
      base: git("rev-parse", `${later}^{tree}`),
    });
    const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    assert.strictEqual((yield* exact(emptyTree)).base, emptyTree);
    const missing = yield* inFixture(
      Effect.flip(comparisonBase(project.root, Option.some("f".repeat(40)), true)),
    );
    assert.include(missing, "exited with 128");
  }),
);

it.effect("lists ignored check inputs without entering node_modules", () =>
  Effect.gen(function* () {
    const project = yield* Effect.acquireDisposable(Effect.sync(() => fixture({})));
    const git = (...args: Array<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd: project.root, encoding: "utf8", env });
    const write = (file: string, content = "") => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(project.root, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(project.root, file), content);
    };
    write(
      ".gitignore",
      "node_modules/\ndist/\n.generated/\n.env*\n*.gen.d.ts\nreplaced/\nskipped/",
    );
    for (const file of ["replaced", "skipped"]) write(file);
    git("add", ".");
    git("commit", "-m", "files that directories replace");
    git("update-index", "--skip-worktree", "skipped");
    for (const file of ["replaced", "skipped"]) NodeFS.rmSync(NodePath.join(project.root, file));
    for (const file of [
      ".env.local",
      "src/types.gen.d.ts",
      "src/.generated/routes.ts",
      "dist/index.d.ts",
      "dist/node_modules/pkg/index.d.ts",
      "node_modules/pkg/index.d.ts",
      // A package folder left behind by a branch switch.
      "old/dist/a.d.ts",
      "old/node_modules/pkg/index.d.ts",
      "replaced/sub/a.d.ts",
      "skipped/a.d.ts",
    ])
      write(file);
    const command =
      "ls-files -o -i --exclude-standard -- :(glob)**/.generated/** :(glob)**/*.d.ts :(glob)**/.env* :(exclude,glob)**/node_modules/**";
    const old = git(...command.split(" "))
      .split("\n")
      .filter(Boolean)
      .sort();
    assert.includeMembers(old, ["old/dist/a.d.ts", "replaced/sub/a.d.ts", "skipped/a.d.ts"]);
    assert.deepStrictEqual(yield* inFixture(ignoredCheckInputs(project.root)), old);
  }),
);

it.effect("skips scratch and build directories when listing ignored check inputs", () =>
  Effect.gen(function* () {
    const project = yield* Effect.acquireDisposable(Effect.sync(() => fixture({})));
    const write = (file: string, content = "") => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(project.root, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(project.root, file), content);
    };
    write(".gitignore", "agents/\n.hobotnica/\napps/desktop/target/\ndist/\n");
    write(".vite-hooks/_/.gitignore", "*");
    for (const dir of [
      "agents",
      ".hobotnica",
      "apps/server/.hobotnica",
      "apps/desktop/target",
      ".vite-hooks/_",
      "packages/agents/dist",
      "dist",
    ]) {
      write(`${dir}/nested/a.d.ts`);
    }
    assert.deepStrictEqual(yield* inFixture(ignoredCheckInputs(project.root)), [
      "dist/nested/a.d.ts",
      "packages/agents/dist/nested/a.d.ts",
    ]);
  }),
);

const isWindows = HostProcess.Platform.defaultValue() === "win32";

function launcherFixture(extraCommittedFiles: ReadonlyArray<readonly [string, string]> = []) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica checks & (fixture) ")),
  );
  const write = writeCheckChangedProject(root);
  const source = EXAMPLE_SOURCE;
  for (const [relativePath, contents] of extraCommittedFiles) {
    write(relativePath, contents);
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const records = NodePath.join(root, "records");
  NodeFS.mkdirSync(records);
  return {
    root,
    source,
    write,
    run(
      failStep = "",
      options: { args?: ReadonlyArray<string>; env?: Record<string, string> } = {},
    ) {
      return NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-changed.ts", "HEAD", ...(options.args ?? [])],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...env,
            TEMP: NodeOS.tmpdir(),
            RECORDS: records,
            FAIL_STEP: failStep,
            CHECK_CHANGED_CONCURRENCY: "4",
            ...options.env,
          },
        },
      );
    },
    cached: () => NodeFS.existsSync(NodePath.join(root, "node_modules/.cache/check-changed.json")),
    clearCalls() {
      for (const file of NodeFS.readdirSync(records)) NodeFS.rmSync(NodePath.join(records, file));
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      NodeFS.readdirSync(records).map((file) =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
      ),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it.effect.each(["edit", "add", "untracked", "delete", "rename"])(
  "checks server test membership on %s",
  (change) =>
    Effect.gen(function* () {
      const audit = "apps/server/src/testUtils/serverCiJobs.test.ts";
      const file = "apps/server/src/sample.test.ts";
      const added = "apps/server/src/other.spec.ts";
      const project = yield* Effect.acquireDisposable(
        Effect.sync(() =>
          launcherFixture([
            [audit, ""],
            [file, "export {};"],
          ]),
        ),
      );
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync("git", args, { cwd: project.root, env });
      if (change === "edit") project.write(file, "export const value = 1;");
      if (change === "add" || change === "untracked") {
        project.write(added, "export {};");
        if (change === "add") git("add", added);
      }
      if (change === "delete") git("rm", file);
      if (change === "rename") git("mv", file, added);
      const { files, membershipChanges } = yield* inFixture(changeInventory(project.root, "HEAD"));
      const plan = yield* planChecks(
        project.root,
        files,
        readWorkspace(),
        4,
        discover,
        true,
        membershipChanges,
      ).pipe(Effect.provide(NodeServices.layer));
      const tests = vitestArgs(plan, project.root);
      expect(tests.includes(audit)).toBe(change !== "edit");
      if (change !== "delete") expect(tests).toContain(change === "edit" ? file : added);
      if (change === "rename") expect(files).toEqual([added, file]);
    }),
);

it("finds surviving siblings after a source deletion and skips removed or replaced directories", () => {
  const sibling = "apps/server/src/foo.browser.test.ts";
  const source = "apps/server/src/foo.part.ts";
  const removed = "apps/server/src/removed";
  const replaced = "apps/server/src/replaced";
  using project = launcherFixture([
    [source, ""],
    [sibling, ""],
    ["apps/server/src/fooExtra.test.ts", ""],
    [`${removed}/gone.ts`, ""],
    [`${replaced}/gone.ts`, ""],
  ]);
  for (const path of [source, removed, replaced])
    NodeFS.rmSync(NodePath.join(project.root, path), { recursive: true });
  project.write(replaced, "replacement");
  const result = project.run("", { env: { HOBOTNICA_BROWSER_EXECUTABLE: "fixture" } });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls().map(({ args }) => args);
  expect(calls.filter(([step]) => step === "test").flatMap((args) => args.slice(4))).toEqual([
    absoluteTest(project.root, sibling),
  ]);
  expect(calls.some((args) => args.includes(source))).toBe(false);
});

it("compacts failures, keeps summaries and reports passing cache writes and hits", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const options = { args: ["--compact", "--no-fail-fast"] };
  const failure = project.run("lint", options);
  expect(failure.status, failure.stdout + failure.stderr).toBe(1);
  expect(failure.stdout).toContain("fixture stderr: lint");
  expect(failure.stdout).not.toContain("fixture stdout: fmt");
  expect(failure.stdout).toContain("pass  format");
  expect(failure.stdout).toContain("FAIL  lint");
  const pass = project.run("", options);
  expect(pass.status, pass.stdout + pass.stderr).toBe(0);
  expect(pass.stdout).not.toContain("fixture stdout:");
  expect(pass.stdout).toContain("cache: updated");
  expect(
    project
      .calls()
      .filter(({ args }) => args[0] === "fmt")
      .every(({ args }) => args.includes("--check")),
  ).toBe(true);
  project.clearCalls();
  const hit = project.run("", options);
  expect(hit.stdout).toContain("cache: hit");
  expect(project.calls()).toEqual([]);
});

it("formats only present changes and plans and caches the post-format inventory", () => {
  using project = launcherFixture([["packages/example/deleted.ts", ""]]);
  NodeFS.rmSync(NodePath.join(project.root, "packages/example/deleted.ts"));
  project.write(project.source, "export const value = 2;\n");
  const added = "packages/example/added.ts";
  const result = project.run("", {
    args: ["--format", "--compact"],
    env: { MUTATE: JSON.stringify({ step: "fmt", action: "create", path: added }) },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls().map(({ args }) => args);
  expect(calls).toContainEqual(["fmt", "--no-error-on-unmatched-pattern", project.source]);
  expect(calls.find((args) => args[0] === "fmt" && args.includes("--check"))).toContain(added);
  expect(calls.find((args) => args[0] === "lint")).toContain(added);
  expect(project.run("", { args: ["--format"] }).stdout).toContain("cache: hit");
});

it("does not check the format again after formatting every changed file", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("", { args: ["--format", "--compact"] });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const formats = project.calls().filter(({ args }) => args[0] === "fmt");
  expect(formats.map(({ args }) => args)).toEqual([
    ["fmt", "--no-error-on-unmatched-pattern", project.source],
  ]);
  expect(result.stdout).toContain("pass  format changed files");
});

it("warns without failing when Node differs from the version CI pins", () => {
  using project = launcherFixture();
  const pin = (node: string) =>
    project.write("package.json", JSON.stringify({ type: "module", engines: { node } }));
  pin("1.2.3");
  const drifted = project.run();
  expect(drifted.status, drifted.stdout + drifted.stderr).toBe(0);
  expect(drifted.stdout).toContain(`warning: Node ${process.version} != CI pinned v1.2.3`);
  pin(process.version.slice(1));
  const matching = project.run();
  expect(matching.status, matching.stdout + matching.stderr).toBe(0);
  expect(matching.stdout).not.toContain("CI pinned");
});

it("runs remaining checks after a formatter failure only with --no-fail-fast", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const early = project.run("fmt", { args: ["--format"] });
  expect(early.status, early.stdout + early.stderr).toBe(1);
  expect(project.calls().map(({ args }) => args[0])).toEqual(["fmt"]);
  project.clearCalls();
  const all = project.run("fmt", { args: ["--format", "--compact", "--no-fail-fast"] });
  expect(all.status, all.stdout + all.stderr).toBe(1);
  expect(all.stdout).toContain("FAIL  format changed files");
  expect(all.stdout).toContain("pass  lint");
  expect(project.cached()).toBe(false);
});

it("reports the changed input category without caching an ignored declaration edit", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write("stub-bin/placeholder", "");
  const result = project.run("", {
    args: ["--compact"],
    env: {
      MUTATE: JSON.stringify({ step: "lint", action: "create", path: "stub-bin/generated.d.ts" }),
    },
  });
  expect(result.status, result.stdout + result.stderr).toBe(2);
  expect(result.stdout).toContain("changed inputs: declarations");
  expect(project.cached()).toBe(false);
});

it("checks changed source paths through the Windows launcher", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "lint")).toEqual({
    args: ["lint", "--no-error-on-unmatched-pattern", project.source],
    cwd: project.root,
  });
  expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "run" && args.includes("typecheck"))).toBe(true);
  expect(
    calls.map(({ args }) => args).filter((args) => args.some((arg) => arg.includes("knip"))),
  ).toEqual([
    ["run", "knip:check:static"],
    ["run", "knip:check:production"],
  ]);
  expect(calls.some(({ args }) => args[0] === "install")).toBe(false);
  expect(result.stdout).toContain("fixture stdout: lint");
  expect(result.stdout).toContain("fixture stderr: lint");
});

it("auto-includes cssAudit and noPhoneHome audit tests when present", () => {
  using project = launcherFixture();
  project.write("pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n");
  project.write("apps/cockpit/package.json", JSON.stringify({ name: "@hobotnica/cockpit" }));
  project.write("apps/cockpit/src/styles/cssAudit.test.ts", "export {};\n");
  project.write("apps/server/src/security/noPhoneHome.test.ts", "export {};\n");
  project.write("apps/cockpit/src/App.tsx", "export const App = () => null;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const tests = project
    .calls()
    .filter(({ args }) => args[0] === "test")
    .flatMap(({ args }) => args.slice(4));
  expect(tests).toContain(absoluteTest(project.root, "apps/cockpit/src/styles/cssAudit.test.ts"));
  expect(tests).toContain(
    absoluteTest(project.root, "apps/server/src/security/noPhoneHome.test.ts"),
  );
});

it("runs desktop fmt, test, clippy, and zero-phone-home audit for a Rust-only change", () => {
  using project = launcherFixture([
    ["apps/server/src/security/noPhoneHome.test.ts", "export {};\n"],
    ["apps/server/src/testUtils/serialServerTests.json", "[]"],
  ]);
  const source = "apps/desktop/src/main.rs";
  project.write(source, "fn main() {}\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(
    project
      .calls()
      .map(({ args }) => args)
      .sort(),
  ).toEqual([
    ["fmt", "--check", "--no-error-on-unmatched-pattern", source],
    ["run", "desktop:clippy"],
    ["run", "desktop:fmt:check"],
    ["run", "desktop:test"],
    [
      "test",
      "run",
      "--passWithNoTests",
      "--maxWorkers=4",
      absoluteTest(project.root, "apps/server/src/security/noPhoneHome.test.ts"),
    ],
  ]);
  expect(result.stdout).not.toMatch(/CI also runs:.*desktop clippy/);
});

it("batches by predicted time, isolates an overweight file and leaves a failed middle batch uncached", () => {
  const serialFiles = ["a", "b", "heavy", "z"].map((file) => `apps/server/src/${file}.test.ts`);
  using project = launcherFixture([
    [
      "apps/server/src/testUtils/shardWeights.json",
      JSON.stringify({
        "src/a.test.ts": 180,
        "src/b.test.ts": 180,
        "src\\heavy.test.ts": 450,
        "src/z.test.ts": 320,
      }),
    ],
    [
      "apps/server/src/testUtils/serialServerTests.json",
      JSON.stringify(
        serialFiles.map((file) => ({
          file: file.slice("apps/server/".length),
          reason: "fixture",
        })),
      ),
    ],
    [
      "packages/example/package.json",
      JSON.stringify({ name: "example", scripts: { test: "vp test run" } }),
    ],
    ["packages/example/unchanged.test.ts", "export {};\n"],
  ]);
  for (const file of [...serialFiles, "packages/example/changed.test.ts"]) {
    project.write(file, "export {};\n");
  }
  const result = project.run("", {
    args: ["--no-fail-fast"],
    env: { FAIL_TEST: serialFiles[2]! },
  });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const calls = project.calls().map(({ args }) => args);
  const list = calls.find((args) => args[0] === "test" && args[1] === "list");
  expect(list?.slice(0, -1)).toEqual([
    "test",
    "list",
    "--filesOnly",
    `${absoluteTest(project.root, "packages/example")}/`,
    "--json",
  ]);
  expect(NodeFS.existsSync(list!.at(-1)!)).toBe(false);
  const runs = calls.filter((args) => args[0] === "test" && args[1] === "run");
  expect(runs.map((args) => args.slice(3))).toEqual([
    [
      "--maxWorkers=4",
      ...["changed", "unchanged"].map((file) =>
        absoluteTest(project.root, `packages/example/${file}.test.ts`),
      ),
    ],
    ...serialFiles.map((file) => ["--maxWorkers=1", absoluteTest(project.root, file)]),
  ]);
  expect(result.stdout).toMatch(
    /pass  test \(serial, 1 files\).*\n  FAIL  test \(serial, 1 files\).*\n  pass  test \(serial, 1 files\)/,
  );
  expect(project.cached()).toBe(false);

  // By default the FAIL cancels the batch still queued behind it on the Vitest lock.
  const failFast = project.run("", { env: { FAIL_TEST: serialFiles[2]! } });
  expect(failFast.status, failFast.stdout + failFast.stderr).toBe(1);
  expect(failFast.stdout).toMatch(
    /FAIL  test \(serial, 1 files\).*\n  cancelled  test \(serial, 1 files\)  not started after an earlier FAIL\n/,
  );
  expect(failFast.stdout).toContain("pass --no-fail-fast to run every step");
});

it.each(["install", "lint"])("reports a failing %s step with its output", (step) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step, { args: ["--no-fail-fast"] });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[0] === "install");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
    "--prefer-offline",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${step}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${step}`);
  expect(result.stdout).toContain(step === "install" ? "FAIL  unused patches" : "FAIL  lint");
  if (step === "lint") expect(result.stdout).toContain("pass  unused patches");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it.each([
  { action: "create", path: "packages/example/created.ts", reported: ["added"] },
  { action: "delete", path: "packages/example/other.ts", reported: ["removed"] },
  { action: "edit", path: "SOURCE", reported: ["changed"] },
  {
    action: "rename",
    path: "SOURCE",
    to: "packages/example/renamed.ts",
    reported: ["removed", "added"],
  },
])(
  "exits 2 without caching when a $action lands during the run",
  ({ action, path, to, reported }) => {
    using project = launcherFixture([["packages/example/other.ts", "export const other = 1;\n"]]);
    project.write(project.source, "export const value = 2;\n");
    const target = path === "SOURCE" ? project.source : path;
    const result = project.run("", {
      env: { MUTATE: JSON.stringify({ step: "lint", action, path: target, to }) },
    });
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(result.stdout).toContain("files changed during the run");
    const paths = to === undefined ? [target] : [target, to];
    for (const [index, file] of paths.entries()) {
      expect(result.stdout).toContain(`${reported[index]}  ${file}`);
    }
    expect(project.cached()).toBe(false);
  },
);

it("caches a pass and invalidates it when a configured browser is installed", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const browser = NodePath.join(project.root, "stub-bin", "chromium");
  const options = { env: { HOBOTNICA_BROWSER_EXECUTABLE: browser } };

  const first = project.run("", options);
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(project.cached()).toBe(true);
  project.clearCalls();

  const again = project.run("", options);
  expect(again.status, again.stdout + again.stderr).toBe(0);
  expect(again.stdout).toContain("Nothing changed since the last passing run.");
  expect(project.calls()).toEqual([]);

  project.write("stub-bin/chromium", "#!/bin/sh\n");
  const installed = project.run("", options);
  expect(installed.status, installed.stdout + installed.stderr).toBe(0);
  expect(installed.stdout).not.toContain("Nothing changed since the last passing run.");
  expect(project.calls().length).toBeGreaterThan(0);
  project.clearCalls();

  const reconfigured = project.run("", { env: { HOBOTNICA_TEST_HEADLESS_SHELL: browser } });
  expect(reconfigured.stdout).not.toContain("Nothing changed since the last passing run.");
  expect(project.calls().length).toBeGreaterThan(0);
});

it("runs the server suite from apps/server, and its pass also satisfies a plain run", () => {
  using project = launcherFixture([["apps/server/package.json", "{}"]]);
  project.write(project.source, "export const value = 2;\n");
  const plain = project.run();
  expect(plain.status, plain.stdout + plain.stderr).toBe(0);
  expect(project.calls().some(({ cwd }) => cwd.endsWith("apps/server"))).toBe(false);
  project.clearCalls();

  const suite = project.run("", { args: ["--server-suite"] });
  expect(suite.status, suite.stdout + suite.stderr).toBe(0);
  expect(suite.stdout).not.toContain("Nothing changed since the last passing run.");
  const serverCalls = project
    .calls()
    .filter(({ cwd }) => cwd.replaceAll("\\", "/").endsWith("/apps/server"));
  expect(serverCalls.map(({ args }) => args.slice(0, 4))).toEqual(
    expect.arrayContaining([
      ["test", "run", "--shard", "1/4"],
      ["test", "run", "--shard", "4/4"],
      ["test", "run", "--project", "transfer"],
    ]),
  );
  expect(suite.stdout).toContain("server shard 1/4");
  // The plain run between them must not replace the suite's pass.
  for (const args of [[], ["--server-suite"]]) {
    expect(project.run("", { args }).stdout).toContain(
      "Nothing changed since the last passing run.",
    );
  }
});

describe.skipIf(isWindows)("browser changes behind a cached pass", () => {
  it.each([
    {
      label: "a configured browser",
      executable: "stub-bin/chromium",
      env: (root: string) => ({
        HOBOTNICA_BROWSER_EXECUTABLE: NodePath.join(root, "stub-bin/chromium"),
      }),
    },
    {
      label: "Playwright's downloaded browser",
      executable: "stub-bin/ms-playwright/chromium-1200/chrome-linux64/chrome",
      env: (root: string) => ({
        PLAYWRIGHT_BROWSERS_PATH: NodePath.join(root, "stub-bin/ms-playwright"),
      }),
    },
  ])(
    "invalidates the cache when $label loses its execute bit or is removed",
    ({ executable, env }) => {
      using project = launcherFixture();
      project.write(project.source, "export const value = 2;\n");
      const browser = NodePath.join(project.root, executable);
      project.write(executable, "#!/bin/sh\n");
      NodeFS.chmodSync(browser, 0o755);
      const options = { env: env(project.root) };
      const missesCache = () => {
        project.clearCalls();
        const result = project.run("", options);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).not.toContain("Nothing changed since the last passing run.");
        expect(project.calls().length).toBeGreaterThan(0);
      };

      missesCache();
      expect(project.run("", options).stdout).toContain(
        "Nothing changed since the last passing run.",
      );
      NodeFS.chmodSync(browser, 0o644);
      missesCache();
      NodeFS.rmSync(browser);
      missesCache();
    },
  );
});

it.skipIf(isWindows)("explains a rerun when only a file mode changed during the run", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("", {
    env: { MUTATE: JSON.stringify({ step: "lint", action: "chmod", path: project.source }) },
  });
  expect(result.status, result.stdout + result.stderr).toBe(2);
  expect(result.stdout).toContain(
    "no file contents changed: a file mode, the diff, or a browser did",
  );
  expect(project.cached()).toBe(false);
});

// Git quotes these paths in a line listing even with core.quotePath off.
it.skipIf(isWindows)("checks changed and untracked paths Git would quote", () => {
  const tracked = "packages/example/tab\there.ts";
  const untracked = 'packages/example/say "hi".ts';
  using project = launcherFixture([[tracked, "export const a = 1;\n"]]);
  project.write(tracked, "export const a = 2;\n");
  project.write(untracked, "export const b = 1;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const lint = project.calls().find(({ args }) => args[0] === "lint");
  expect(lint?.args).toEqual(expect.arrayContaining([tracked, untracked]));
});

it("kills a hanging step and its descendant at --total-timeout and fails the run", async () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const pidsFile = NodePath.join(project.root, "node_modules", "hang-pids.json");
  const result = project.run("", {
    args: ["--total-timeout", "3"],
    env: { HANG_STEP: "lint", HANG_PIDS: pidsFile },
  });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  // A busy runner may reach the deadline before lint starts, or before the run hashes its inputs.
  expect(result.stdout + result.stderr).toMatch(/TIMEOUT|--total-timeout reached/);
  expect(project.cached()).toBe(false);
  if (isWindows || !NodeFS.existsSync(pidsFile)) return;
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pids: Array<number> = JSON.parse(NodeFS.readFileSync(pidsFile, "utf8"));
  // An orphan lingers until init reaps it, so wait for that rather than sleeping.
  await vi.waitFor(() => expect(pids.filter(alive)).toEqual([]), { timeout: 10_000 });
});
