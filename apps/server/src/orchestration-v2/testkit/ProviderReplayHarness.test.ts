import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type ModelSelection, ProjectId, ProviderInstanceId, ThreadId } from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";

import * as RuntimePolicy from "../RuntimePolicy.ts";
import { threadFixture } from "./OrchestrationBuilders.ts";
import { layerReplayRuntimePolicy, makeReplayServerConfig } from "./ProviderReplayHarness.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../../..");
const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const THREAD_ID = ThreadId.make("thread:provider-replay-harness");
const PROJECT_ID = ProjectId.make("project:provider-replay-harness");

let scenarioCounter = 0;
const uniqueScenarioName = (prefix: string) =>
  `${prefix}-${process.pid.toString(36)}-${scenarioCounter++}`;

const defaultWorkspaceDirectories = (tempRoot: string, scenarioName: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectory(tempRoot);
    return entries.filter((entry) =>
      entry.startsWith(`hobotnica-orchestrator-v2-${scenarioName}-`),
    );
  });

const makeResolveInput = (now: DateTime.Utc, worktreePath: string | null) => ({
  thread: threadFixture({
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Provider replay harness",
    modelSelection: MODEL_SELECTION,
    worktreePath,
    createdAt: now,
  }),
  modelSelection: MODEL_SELECTION,
});

const policyLayerFor = (
  scenarioName: string,
  runtimePolicyOverride?: RuntimePolicy.RuntimePolicyV2Override,
) =>
  layerReplayRuntimePolicy(
    runtimePolicyOverride === undefined
      ? { name: scenarioName }
      : { name: scenarioName, runtimePolicyOverride },
  );

it.effect("deletes its temp state directory when the scenario scope closes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* Effect.gen(function* () {
      const config = yield* makeReplayServerConfig("temp-cleanup");
      assert.isTrue(yield* fs.exists(config.stateDir));
      return config.baseDir;
    }).pipe(Effect.scoped);

    assert.isFalse(yield* fs.exists(baseDir));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "does not create a default checkpoint workspace when runtimePolicyOverride.cwd is supplied",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const now = yield* DateTime.now;
      const scenarioName = uniqueScenarioName("lazy-override");
      const tempProbe = yield* fs.makeTempDirectoryScoped({
        prefix: "replay-harness-temp-probe-",
      });
      const tempRoot = NodePath.dirname(tempProbe);
      const overrideCwd = yield* fs.makeTempDirectoryScoped({ prefix: "replay-override-cwd-" });
      assert.deepEqual(yield* defaultWorkspaceDirectories(tempRoot, scenarioName), []);

      const resolved = yield* Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const result = yield* policy.resolve(makeResolveInput(now, null));
        assert.deepEqual(yield* defaultWorkspaceDirectories(tempRoot, scenarioName), []);
        return result;
      }).pipe(Effect.provide(policyLayerFor(scenarioName, { cwd: overrideCwd })));

      assert.equal(resolved.cwd, overrideCwd);
      assert.deepEqual(yield* defaultWorkspaceDirectories(tempRoot, scenarioName), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "creates the default checkpoint workspace lazily outside the checkout and removes it on scope close",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const now = yield* DateTime.now;
      const scenarioName = uniqueScenarioName("lazy-default");
      const tempProbe = yield* fs.makeTempDirectoryScoped({
        prefix: "replay-harness-temp-probe-",
      });
      const tempRoot = NodePath.dirname(tempProbe);
      assert.deepEqual(yield* defaultWorkspaceDirectories(tempRoot, scenarioName), []);

      const workspace = yield* Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        // Layer construction alone must not pay for the fallback workspace.
        assert.deepEqual(yield* defaultWorkspaceDirectories(tempRoot, scenarioName), []);
        const first = yield* policy.resolve(makeResolveInput(now, null));
        const second = yield* policy.resolve(makeResolveInput(now, null));
        assert.isNotNull(first.cwd);
        const cwd = first.cwd!;
        assert.equal(second.cwd, cwd);
        assert.isTrue(yield* fs.exists(cwd));
        const relative = NodePath.relative(REPO_ROOT, cwd);
        assert.isTrue(
          relative === ".." ||
            relative.startsWith(`..${NodePath.sep}`) ||
            NodePath.isAbsolute(relative),
          `expected ${cwd} to be outside ${REPO_ROOT}`,
        );
        assert.deepEqual(yield* defaultWorkspaceDirectories(tempRoot, scenarioName), [
          NodePath.basename(cwd),
        ]);
        return cwd;
      }).pipe(Effect.provide(policyLayerFor(scenarioName)));

      assert.isFalse(yield* fs.exists(workspace));
      assert.deepEqual(yield* defaultWorkspaceDirectories(tempRoot, scenarioName), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("rejects resolving a cwd inside the live repository checkout", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const insideCwd = NodePath.join(REPO_ROOT, "apps", "server");
    const assertRejected = <A, E>(exit: Exit.Exit<A, E>) => {
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        const defect = Cause.squash(exit.cause);
        assert.instanceOf(defect, Error);
        if (defect instanceof Error) {
          assert.include(defect.message, "inside the live repository checkout");
        }
      }
    };

    const overrideExit = yield* Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      return yield* Effect.exit(policy.resolve(makeResolveInput(now, null)));
    }).pipe(
      Effect.provide(policyLayerFor(uniqueScenarioName("guard-override"), { cwd: insideCwd })),
    );
    assertRejected(overrideExit);

    const worktreeExit = yield* Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      return yield* Effect.exit(policy.resolve(makeResolveInput(now, insideCwd)));
    }).pipe(Effect.provide(policyLayerFor(uniqueScenarioName("guard-worktree"))));
    assertRejected(worktreeExit);

    // Symlinked parent pointing into the live checkout must also be rejected.
    const fs = yield* FileSystem.FileSystem;
    const symlinkBase = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-symlink-guard-" });
    const symlinkToCheckout = NodePath.join(symlinkBase, "alias");
    yield* fs.symlink(REPO_ROOT, symlinkToCheckout);
    const symlinkExit = yield* Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      return yield* Effect.exit(policy.resolve(makeResolveInput(now, null)));
    }).pipe(
      Effect.provide(
        policyLayerFor(uniqueScenarioName("guard-symlink"), {
          cwd: NodePath.join(symlinkToCheckout, "apps", "server", "nonexistent-child"),
        }),
      ),
    );
    assertRejected(symlinkExit);

    // Relative path resolving into the checkout must be rejected.
    const relativeToCheckout = NodePath.relative(process.cwd(), insideCwd) || ".";
    const relativeExit = yield* Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      return yield* Effect.exit(policy.resolve(makeResolveInput(now, null)));
    }).pipe(
      Effect.provide(
        policyLayerFor(uniqueScenarioName("guard-relative"), { cwd: relativeToCheckout }),
      ),
    );
    assertRejected(relativeExit);

    // A sibling directory whose name merely shares the checkout prefix must remain allowed.
    const siblingDir = `${REPO_ROOT}-sibling-allowed-test`;
    const siblingResolved = yield* Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      return yield* policy.resolve(makeResolveInput(now, null));
    }).pipe(
      Effect.provide(policyLayerFor(uniqueScenarioName("guard-sibling"), { cwd: siblingDir })),
    );
    assert.strictEqual(siblingResolved.cwd, siblingDir);
  }).pipe(Effect.provide(NodeServices.layer)),
);
