// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Option from "effect/Option";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import {
  comparisonBase,
  defaultConcurrency,
  gitLines,
  ignoredCheckInputs,
  planChecks,
  runSteps,
  snapshotChanges,
  type Step,
} from "./check-changed.ts";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

const GiB = 1024 ** 3;

describe("check:changed", () => {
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
      ".github/ISSUE_TEMPLATE/bug_report.yml",
      ".github/pull_request_template.md",
      ".github/SECURITY.md",
      ".claude/settings.json",
      ".repos",
      ".repos/effect/LLMS.md",
      "hobotnica.json",
      "CHANGELOG.md",
      "CODE_OF_CONDUCT.md",
    ]) {
      assert.deepStrictEqual(decide([file], packages, false).affected, [], file);
    }
  });

  it("maps the packaging README and the desktop icon the apps read to their owners", () => {
    const packages = readWorkspace();
    assert.deepStrictEqual(decide(["packaging/linux/README.md"], packages, false).affected, [
      "@hobotnica/scripts",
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

  it("reports files added, removed, and changed between two snapshots", () => {
    const snapshot = (digests: Record<string, string>) => ({
      key: JSON.stringify(digests),
      digests: new Map(Object.entries(digests)),
    });
    assert.deepStrictEqual(
      snapshotChanges(
        snapshot({ "kept.ts": "1", "edited.ts": "1", "gone.ts": "1" }),
        snapshot({ "kept.ts": "1", "edited.ts": "2", "new.ts": "1" }),
      ),
      { added: ["new.ts"], removed: ["gone.ts"], changed: ["edited.ts"] },
    );
  });

  it.effect("fails instead of returning an empty file list when git exits nonzero", () => {
    const spawner = (exitCode: number) =>
      ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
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
    { label: "full", files: ["pnpm-lock.yaml"], full: true, desktop: true, js: true },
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

  it("runs the lint plugin tests only as an affected package", () => {
    const packages = readWorkspace();
    assert.strictEqual(
      decide(["oxlint-plugin-hobotnica/index.ts"], packages, false).outputs.test_packages,
      "oxlint-plugin-hobotnica",
    );
    const contracts = decide(["packages/contracts/src/settings.ts"], packages, false);
    assert.isTrue(contracts.outputs.test);
    assert.notInclude(contracts.outputs.test_packages.split(" "), "oxlint-plugin-hobotnica");
  });

  it.each([
    "packages/shared/src/testing/longTempDir.ts",
    "packages/shared/src/testing/providerEnv.ts",
    "packages/shared/src/testing/gitEnv.ts",
    "packages/shared/src/testing/gitRepositoryEnv.ts",
  ])("tests every package when the shared test setup file %s changes", (file) => {
    assert.strictEqual(decide([file], readWorkspace(), false).outputs.test_packages, "");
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

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const suite = (dir: string) => `${NodePath.join(repoRoot, dir)}/`;
const SERVER_AUDITS = [
  "apps/server/src/bridge/LinuxPackaging.test.ts",
  "apps/server/src/mcp/mcpIdentityGate.test.ts",
  "apps/server/src/provider/AgentContextBudget.test.ts",
  "apps/server/src/provider/AgentInstructionsSmoke.test.ts",
  "apps/server/src/security/noPhoneHome.test.ts",
];
const planFor = (files: ReadonlyArray<string>) =>
  planChecks(repoRoot, files, readWorkspace(), 4).pipe(
    Effect.provide(NodeServices.layer),
    Effect.runPromise,
  );
const vitestArgs = (plan: Awaited<ReturnType<typeof planFor>>) =>
  plan.commands.find(({ args }) => args[0] === "test")?.args.slice(4);

describe("planChecks test selection", () => {
  it.each([
    {
      label: "the local auth HTTP routes",
      files: ["apps/server/src/security/localAuthHttp.ts"],
      tests: [
        suite("scripts"),
        ...SERVER_AUDITS.slice(0, 4),
        "apps/server/src/security/LocalAuth.test.ts",
        "apps/server/src/security/Stage1c2Integration.test.ts",
        SERVER_AUDITS[4],
      ],
    },
    {
      label: "Linux packaging",
      files: ["packaging/linux/hobotnica.service"],
      tests: [suite("scripts"), ...SERVER_AUDITS],
    },
    {
      label: "a cockpit source file",
      files: ["apps/cockpit/src/App.tsx"],
      tests: [suite("apps/cockpit"), suite("scripts"), ...SERVER_AUDITS],
    },
    {
      label: "a leaf package test",
      files: ["packages/shared/src/HostProcess.test.ts"],
      tests: [suite("packages/shared")],
    },
    {
      label: "the lint plugin",
      files: ["oxlint-plugin-hobotnica/index.ts"],
      tests: [suite("oxlint-plugin-hobotnica")],
    },
    {
      label: "a Rust-only desktop change",
      files: ["apps/desktop/src/main.rs"],
      tests: ["apps/server/src/security/noPhoneHome.test.ts"],
    },
    { label: "a user doc", files: ["docs/user/install.md"], tests: undefined },
    { label: "the changelog", files: ["CHANGELOG.md"], tests: undefined },
  ])("emits the Vitest filters for $label", async ({ files, tests }) => {
    assert.deepStrictEqual(vitestArgs(await planFor(files)), tests);
  });

  it("runs each golden fixture test once, inside the suites that cover it", async () => {
    const args = vitestArgs(
      await planFor(["packages/contracts/src/__fixtures__/orchestrationV2.golden.json"]),
    )!;
    assert.includeMembers(args, [suite("apps/cockpit"), suite("packages/contracts")]);
    assert.isFalse(args.some((arg) => arg.includes("cockpitWire")));
    assert.isFalse(args.some((arg) => arg.includes("orchestrationV2Projection")));
  });

  it.each([".github/scripts/ci-changes.cjs", ".github/scripts/release-gate.mjs"])(
    "runs the scripts suite, not a second copy of its test, for %s",
    async (file) => {
      const args = vitestArgs(await planFor([file]))!;
      assert.include(args, suite("scripts"));
      assert.isFalse(args.some((arg) => arg.startsWith("scripts/")));
    },
  );

  it("bounds Vitest workers by the budget and charges a slot per worker", async () => {
    const plan = await planChecks(
      repoRoot,
      ["packages/shared/src/HostProcess.test.ts"],
      readWorkspace(),
      2,
    ).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
    const test = plan.commands.find(({ args }) => args[0] === "test")!;
    assert.include(test.args, "--maxWorkers=2");
    assert.strictEqual(test.weight, 2);
    assert.strictEqual(test.lock, "vitest");
  });

  it("lints and formats the whole repo when lint rules or the root config change", async () => {
    for (const file of ["oxlint-plugin-hobotnica/index.ts", "vite.config.ts"]) {
      const plan = await planFor([file]);
      assert.deepStrictEqual(
        plan.commands.filter(({ name }) => /^(format|lint)\b/.test(name)).map(({ args }) => args),
        [
          ["fmt", "--check"],
          ["run", "lint"],
        ],
        file,
      );
    }
  });

  it.each([
    "apps/server/package.json",
    "apps/cockpit/package.json",
    "packages/contracts/package.json",
    "apps/desktop/tauri.conf.json",
    "apps/desktop/Cargo.toml",
    "apps/desktop/Cargo.lock",
    "CHANGELOG.md",
  ])("checks versions when %s changes", async (file) => {
    const plan = await planFor([file]);
    assert.deepStrictEqual(plan.commands.find(({ name }) => name === "versions")?.args, [
      "run",
      "check:versions",
    ]);
  });

  it("lists the jobs only CI runs, desktop build included", async () => {
    assert.deepStrictEqual((await planFor(["apps/desktop/src/main.rs"])).ciOnly, ["desktop:build"]);
    assert.deepStrictEqual((await planFor(["apps/server/src/security/localAuthHttp.ts"])).ciOnly, [
      "server test suite",
      "server browser tests",
      "build",
    ]);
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
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
const compare = (root: string, ref: Option.Option<string>) => inFixture(comparisonBase(root, ref));

it.each(["upstream", "team/upstream"])(
  "compares against %s/main when the fork's origin/main lags it",
  async (remote) => {
    using project = fixture({ origin: "A", [remote]: "B" });
    const result = await compare(project.root, Option.none());
    assert.strictEqual(result.base, project.commits.B);
    assert.strictEqual(result.ref, remote + "/main");
  },
);

it("compares against an explicit ref instead of the closest remote main", async () => {
  using project = fixture({ origin: "A", upstream: "B" });
  const result = await compare(project.root, Option.some("origin/main"));
  assert.strictEqual(result.base, project.commits.A);
  assert.strictEqual(result.ref, "origin/main");
});

it("lists ignored check inputs without entering node_modules", async () => {
  using project = fixture({});
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: project.root, encoding: "utf8", env });
  const write = (file: string, content = "") => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(project.root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(project.root, file), content);
  };
  write(".gitignore", "node_modules/\ndist/\n.generated/\n.env*\n*.gen.d.ts\nreplaced/\nskipped/");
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
  assert.deepStrictEqual(await inFixture(ignoredCheckInputs(project.root)), old);
});

function launcherFixture(extraCommittedFiles: ReadonlyArray<readonly [string, string]> = []) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  write(".gitignore", "node_modules/\nrecords/\ncargo-records/\nstub-bin/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("package.json", JSON.stringify({ type: "module" }));
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.writeFileSync(path.join(process.env.RECORDS, process.pid + '.json'), JSON.stringify({ args, cwd: process.cwd() }));
    const mutate = process.env.MUTATE ? JSON.parse(process.env.MUTATE) : undefined;
    if (mutate && args[0] === mutate.step) {
      if (mutate.action === 'create') fs.writeFileSync(mutate.path, 'created\\n');
      if (mutate.action === 'delete') fs.rmSync(mutate.path);
      if (mutate.action === 'rename') fs.renameSync(mutate.path, mutate.to);
      if (mutate.action === 'edit') fs.appendFileSync(mutate.path, '// edited\\n');
    }
    if (args[0] === process.env.HANG_STEP) setInterval(() => {}, 1000);
    else {
      console.log('fixture stdout: ' + args[0]);
      console.error('fixture stderr: ' + args[0]);
      process.exit(args[0] === process.env.FAIL_STEP ? 23 : 0);
    }
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform.
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8").replace(
      "vitePlusCommand(args, platform)",
      'vitePlusCommand(args, "win32")',
    ),
  );
  for (const name of ["effect", "@effect/platform-node", "@hobotnica/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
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
  ).toEqual([["run", "knip:check:files"]]);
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
  const testCall = project.calls().find(({ args }) => args[0] === "test");
  expect(testCall?.args).toContain("apps/cockpit/src/styles/cssAudit.test.ts");
  expect(testCall?.args).toContain("apps/server/src/security/noPhoneHome.test.ts");
});

it("runs desktop fmt, test, clippy, and zero-phone-home audit for a Rust-only change", () => {
  using project = launcherFixture([
    ["apps/server/src/security/noPhoneHome.test.ts", "export {};\n"],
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
      "apps/server/src/security/noPhoneHome.test.ts",
    ],
  ]);
  expect(result.stdout).not.toMatch(/CI also runs:.*desktop clippy/);
});

it.each(["install", "lint"])("reports a failing %s step with its output", (step) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[0] === "install");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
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
  { action: "delete", path: "packages/example/other.ts", reported: ["added"] },
  { action: "edit", path: "SOURCE", reported: ["changed"] },
  {
    action: "rename",
    path: "SOURCE",
    to: "packages/example/renamed.ts",
    reported: ["changed", "added"],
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

it("kills a hanging step at --total-timeout and fails the run", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("", { args: ["--total-timeout", "1"], env: { HANG_STEP: "lint" } });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toMatch(/> vp lint .*TIMEOUT {2}killed at the total timeout/);
  expect(project.cached()).toBe(false);
});
