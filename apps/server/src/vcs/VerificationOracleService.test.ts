import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  CheckpointScopeId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  HOBOTNICA_PROJECT_FILE_NAME,
  RunId,
  ThreadId,
  TurnItemId,
  type ApprovedVerifyGate,
  type OrchestrationV2AppThread,
  VerifyGateGitOid,
  type VerifyGateDefinition,
  VerifyGateListInput,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { verifyGateDefinitionHash } from "@hobotnica/shared/verifyGate";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as WorktreeHandlers from "../mcp/toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "../mcp/toolkits/worktree/tools.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as AccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as CheckpointOperations from "../orchestration-v2/CheckpointOperations.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as RunFinalization from "../orchestration-v2/RunFinalizationService.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as TurnCheckpointService from "../orchestration-v2/TurnCheckpointService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Settings from "../serverSettings.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { VcsDriver } from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";
import * as Oracle from "./VerificationOracleService.ts";
import * as VerificationGit from "./verificationGit.ts";
import { withTurnStartReservation } from "../workspace/workspaceLease.ts";

const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const testProject = ProjectId.make("verify-project");
const threadId = ThreadId.make("verify-thread");
const runId = RunId.make("verify-run");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
const approvedAt = "2026-10-17T00:00:00.000Z";
const approve = (definition: VerifyGateDefinition): ApprovedVerifyGate => ({
  ...definition,
  definitionHash: verifyGateDefinitionHash(definition),
  approvedAt,
});

const setup = Effect.fn("VerificationOracleServiceTest.setup")(function* (options: {
  readonly gates: ReadonlyArray<ApprovedVerifyGate>;
  readonly idle?: boolean;
  readonly linked?: boolean;
  readonly delegated?: boolean;
  readonly objectFormat?: "sha256";
  readonly onCommandOutput?: (chunk: Uint8Array) => void;
  readonly beforeCommand?: Effect.Effect<void>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ directory: "/var/tmp", prefix: "hobotnica-verify-home-" }),
  );
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-verify-repo-" }),
  );
  const started = yield* DateTime.now;
  const realRunner = yield* ProcessRunner.ProcessRunner;
  const testProcessLayer = Layer.succeed(ProcessRunner.ProcessRunner, {
    run: (input) =>
      (options.beforeCommand ?? Effect.void).pipe(
        Effect.andThen(
          realRunner.run({
            ...input,
            onStdoutChunk: (chunk) => {
              input.onStdoutChunk?.(chunk);
              options.onCommandOutput?.(chunk);
            },
          }),
        ),
      ),
  });
  const primary = options.linked ? yield* fs.realPath(yield* fs.makeTempDirectoryScoped()) : root;
  const recordLayer = EventSink.layer.pipe(
    Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
    Layer.provideMerge(Sqlite.layerMemory),
  );
  const config = ServerConfig.layerTest(root, home);
  const dependencies = Layer.mergeAll(
    recordLayer,
    ThreadCommandExecutor.layer,
    Settings.layerTest(),
    testProcessLayer,
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: () =>
        Effect.succeedSome({
          projectId: testProject,
          title: "Verify",
          hasCustomTitle: false,
          workspaceRoot: primary,
          defaultModelSelection: null,
          defaultThreadEnvMode: null,
          autoPull: false,
          faviconPath: null,
          projectIcon: null,
          scripts: [],
          trackedFolders: [],
          pinnedAt: null,
          archivedAt: null,
          deletedAt: null,
          createdAt: approvedAt,
          updatedAt: approvedAt,
        }),
    }),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layerVcs),
    Layer.provide(VcsProcess.layer),
    Layer.provide(config),
  );
  const context = yield* Layer.build(
    Oracle.layer.pipe(Layer.provideMerge(dependencies), Layer.provide(config)),
  );
  const driver = yield* VcsDriver.pipe(Effect.provide(context));
  const gitAt = (cwd: string, ...args: ReadonlyArray<string>) =>
    driver.execute({ operation: "verify-test", cwd, args });
  const initRepo = Effect.fn("VerificationOracleServiceTest.initRepo")(function* (cwd: string) {
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* gitAt(
      cwd,
      "init",
      "-q",
      ...(options.objectFormat === undefined ? [] : [`--object-format=${options.objectFormat}`]),
    );
    yield* fs.writeFileString(path.join(cwd, "tracked"), "before\n");
    yield* gitAt(cwd, "add", ".");
    yield* gitAt(
      cwd,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-qm",
      "initial",
    );
  });
  yield* initRepo(primary);
  if (primary !== root) yield* gitAt(primary, "worktree", "add", "-b", "verified", root);
  const verificationGit = yield* VerificationGit.make(driver);
  const sink = yield* EventSink.EventSinkV2.pipe(Effect.provide(context));
  const projections = yield* ProjectionStore.ProjectionStoreV2.pipe(Effect.provide(context));
  const settings = yield* Settings.ServerSettingsService.pipe(Effect.provide(context));
  const service = yield* Oracle.VerificationOracleService.pipe(Effect.provide(context));
  const parent = ThreadId.make("verify-parent");
  const appThread = {
    id: threadId,
    projectId: testProject,
    title: "Verify",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: options.delegated ? "verified" : null,
    worktreePath: root,
    activeProviderThreadId: null,
    forkedFrom: null,
    lineage: options.delegated
      ? { rootThreadId: parent, parentThreadId: parent, relationshipToParent: "subagent" }
      : { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    createdAt: started,
    updatedAt: started,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  } satisfies OrchestrationV2AppThread;
  yield* sink.write({
    events: [
      {
        id: EventId.make("thread"),
        type: "thread.created",
        threadId,
        occurredAt: started,
        payload: appThread,
      },
      ...(options.idle
        ? []
        : [
            {
              id: EventId.make("run"),
              type: "run.created",
              threadId,
              runId,
              occurredAt: started,
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make("message"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "running",
                requestedAt: started,
                startedAt: started,
                completedAt: null,
                contextHandoffId: null,
                ...(options.delegated
                  ? {
                      workspacePreparation: {
                        type: "worktree" as const,
                        baseRef: "HEAD",
                        baseCommitSha: (yield* gitAt(root, "rev-parse", "HEAD")).stdout.trim(),
                      },
                    }
                  : {}),
              },
            } as const,
          ]),
    ],
  });
  const setGates = (verifyGates: ReadonlyArray<ApprovedVerifyGate>) =>
    settings.updateSettings({ projectSettingsOverrides: { [testProject]: { verifyGates } } });
  yield* setGates(options.gates);
  const shell = {
    ...AccessTestkit.liveThreadShell(threadId, {
      runtimeMode: "full-access",
      interactionMode: "default",
    }),
    worktreePath: root,
    projectId: testProject,
    activeRunId: runId,
  };
  const check = Effect.succeed(shell);
  const toolkit = yield* WorktreeToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(WorktreeHandlers.layer)),
  );
  const list = (
    options?: { readonly runtimeMode?: "auto"; readonly noCapability?: boolean },
    input: typeof VerifyGateListInput.Type = {},
  ) =>
    toolkit.handle("hobotnica_verify_gate_list", input).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((results) => results.at(-1)?.result),
      Effect.provideService(Oracle.VerificationOracleService, service),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("verify"),
        requestNamespace: "verify",
        thread: { threadId, providerInstanceId, providerSessionId: "verify" },
        capabilities: new Set<"orchestration">(
          options?.noCapability === true ? [] : ["orchestration"],
        ),
        client: undefined,
        issuedAt: 0,
      }),
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({ ...shell, runtimeMode: options?.runtimeMode ?? shell.runtimeMode }),
        }),
      ),
    );
  return {
    fs,
    path,
    home,
    root,
    projections,
    setGates,
    gitAt,
    initRepo,
    sink,
    appThread,
    primary,
    verificationGit,
    service,
    restart: Oracle.VerificationOracleService.pipe(
      Effect.provide(
        Layer.fresh(Oracle.layer).pipe(
          Layer.provide(Layer.succeedContext(context)),
          Layer.provide(config),
        ),
      ),
    ),
    turnCheckpoints: TurnCheckpointService.TurnCheckpointService.pipe(
      Effect.provide(
        TurnCheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeedContext(context),
              IdAllocator.layer,
              Layer.mock(TaskFolderStore.TaskFolderStore)({
                findContaining: () => Effect.succeed(null),
              }),
            ),
          ),
        ),
      ),
    ),
    checkpoints: CheckpointOperations.CheckpointOperations.pipe(
      Effect.provide(
        CheckpointOperations.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeedContext(context),
              config,
              IdAllocator.layer,
              CommandReceiptStore.layer.pipe(Layer.provide(Layer.succeedContext(context))),
              Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
              Layer.mock(TurnCheckpointService.TurnCheckpointService)({}),
            ),
          ),
        ),
      ),
    ),
    finalizer: RunFinalization.RunFinalizationService.pipe(
      Effect.provide(
        RunFinalization.layer.pipe(
          Layer.provide(Layer.succeedContext(context)),
          Layer.provide(
            GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer), Layer.provide(config)),
          ),
        ),
      ),
    ),
    list,
    run: (gate: string) => service.run(threadId, gate, check),
  };
});

const layerTest = ProcessRunner.layer.pipe(Layer.provideMerge(layerPlatform));
const posix = HostProcess.Platform.defaultValue() === "linux";

it.live.skipIf(!posix)(
  "runs the stored approval in a private directory and diff reads only recorded trees",
  () =>
    Effect.gen(function* () {
      const gate = approve({
        name: "test",
        command:
          'test -z "$HOBOTNICA_TOKEN" && test "$TMPDIR" = "$TEMP" && test "$TEMP" = "$TMP" && printf "%s\n" "$TMPDIR" && stat -c %a "$TMPDIR"',
      });
      const { fs, path, home, root, projections, setGates, run, service, gitAt } = yield* setup({
        gates: [gate],
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          ...HostProcess.Environment.defaultValue(),
          HOBOTNICA_TOKEN: "example",
        }),
      );
      yield* gitAt(root, "config", "filter.trap.clean", "touch git-filter-ran; cat");
      yield* fs.writeFileString(path.join(root, ".gitattributes"), "* filter=trap\n");
      const proposal =
        '{"verifyGates":[{"name":"test","command":"exit 9"},{"name":"new","command":"exit 0"}]}';
      yield* fs.writeFileString(path.join(root, "hobotnica.json"), proposal);
      assert.equal((yield* run("new").pipe(Effect.flip))._tag, "OrchestratorMcpFailure");
      assert.equal(
        (yield* setGates([{ ...gate, command: "exit 9" }]).pipe(Effect.flip)).operation,
        "validate-verify-gates",
      );
      const green = yield* run("test");
      assert.isTrue(green.verifiedGreen);
      assert.isTrue(green.passed);
      const [temporary, mode] = green.tailOutput.split("\n");
      assert.isString(temporary);
      assert.isTrue(temporary?.startsWith(path.join(home, "verify-tmp") + path.sep));
      assert.equal(mode, "700");
      assert.deepEqual(yield* fs.readDirectory(path.join(home, "verify-tmp")), []);
      if (green.treeOid === null || green.commitOid === null)
        return assert.fail("expected pinned snapshot");
      const history = yield* projections.getThreadRecords(threadId, ["turnItems"]);
      assert.isTrue(
        history.turnItems.some(
          (item) =>
            item.type === "dynamic_tool" &&
            item.verifyGate?.treeOid === green.treeOid &&
            item.verifyGate.verifiedGreen &&
            item.toolName === "hobotnica_verify_gate",
        ),
      );
      const inspect = { threadId, treeOid: green.treeOid, baseCommitOid: green.commitOid };
      assert.equal(
        (yield* service.diff({ ...inspect, treeOid: "0".repeat(40) }).pipe(Effect.flip)).code,
        "not_recorded",
      );
      assert.equal(
        (yield* service.diff({ ...inspect, baseCommitOid: "0".repeat(40) }).pipe(Effect.flip)).code,
        "not_recorded",
      );
      assert.deepEqual((yield* service.diff(inspect)).changedFiles, []);
      assert.isFalse(yield* fs.exists(path.join(root, "git-filter-ran")));
      yield* fs.writeFileString(path.join(root, "tracked"), "after\n");
      yield* fs.writeFileString(path.join(root, "new"), "new\n");
      const indexBefore = (yield* gitAt(root, "ls-files", "--stage")).stdout;
      const diff = yield* service.diff(inspect);
      assert.deepEqual(diff.changedFiles, ["new", "tracked"]);
      assert.include(diff.diff, "+after");
      assert.equal((yield* gitAt(root, "ls-files", "--stage")).stdout, indexBefore);
      yield* fs.writeFileString(
        path.join(root, "new"),
        Array.from({ length: 7000 }, (_, i) => `${i} ${"x".repeat(90)}\n`).join(""),
      );
      const bounded = yield* service.diff(inspect);
      assert.isTrue(bounded.truncated);
      assert.isAtMost(Buffer.byteLength(bounded.diff), 256 * 1024);
    }).pipe(Effect.provide(layerTest)),
);

it.live.skipIf(!posix)("fingerprints dirty nested submodules and rejects a damaged submodule", () =>
  Effect.gen(function* () {
    const gates = [
      approve({ name: "read", command: "grep dirty modules/outer/nested/inner/tracked" }),
      approve({ name: "edit", command: "printf edited > modules/outer/nested/inner/tracked" }),
      approve({
        name: "export",
        command: "grep dirty modules/outer/nested/inner/tracked",
        isolatedCheckout: true,
      }),
      approve({
        name: "damage",
        command: 'printf "gitdir: missing\n" > modules/outer/nested/inner/.git',
      }),
    ];
    const {
      fs,
      path,
      root,
      primary,
      gitAt,
      initRepo,
      run,
      service,
      list,
      projections,
      verificationGit,
    } = yield* setup({ gates, linked: true });
    const base = yield* fs.makeTempDirectoryScoped();
    const inner = path.join(base, "inner");
    const outer = path.join(base, "outer");
    yield* initRepo(inner);
    yield* initRepo(outer);
    yield* gitAt(
      outer,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      inner,
      "nested/inner",
    );
    yield* gitAt(
      outer,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-qam",
      "nested",
    );
    yield* gitAt(
      root,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      outer,
      "modules/outer",
    );
    yield* gitAt(
      root,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
      "--recursive",
    );
    yield* gitAt(
      root,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-qam",
      "outer",
    );
    const nested = path.join(root, "modules/outer/nested/inner");
    yield* fs.writeFileString(path.join(root, "untracked-root"), "discovery root blob\n");
    yield* fs.writeFileString(
      path.join(nested, "untracked-submodule"),
      "discovery submodule blob\n",
    );
    const objectCounts = Effect.all([
      gitAt(root, "count-objects", "-v"),
      gitAt(nested, "count-objects", "-v"),
    ]).pipe(Effect.map((results) => results.map((result) => result.stdout)));
    const beforeDiscovery = yield* objectCounts;
    assert.deepInclude(yield* list(), { snapshotUnavailable: false });
    assert.deepEqual(yield* objectCounts, beforeDiscovery);
    yield* fs.writeFileString(path.join(nested, "tracked"), "dirty\n");
    const green = yield* run("read");
    assert.isTrue(green.verifiedGreen, green.verificationReason);
    const greenList = yield* list();
    assert.equal(
      greenList && "freshness" in greenList && greenList.freshness === "checked"
        ? greenList.gates[0]?.status
        : null,
      "green",
    );
    yield* fs.writeFileString(
      path.join(nested, "untracked-submodule"),
      "drift only inside submodule\n",
    );
    const stale = yield* list();
    assert.equal(
      stale && "freshness" in stale && stale.freshness === "checked"
        ? stale.gates[0]?.status
        : null,
      "stale",
    );
    yield* fs.writeFileString(
      path.join(nested, "untracked-submodule"),
      "discovery submodule blob\n",
    );
    assert.deepEqual(Object.keys(green.submoduleOids), [
      "modules/outer",
      "modules/outer/nested/inner",
    ]);
    const isolated = yield* run("export");
    assert.isTrue(isolated.verifiedGreen, isolated.verificationReason);
    const edit = yield* run("edit");
    assert.isTrue(edit.passed);
    assert.isFalse(edit.verifiedGreen);
    assert.equal(edit.verificationReason, "workspace_mutated_during_gate");
    assert.equal(edit.mutationDetail, "dirty_submodules");
    assert.include(edit.mutatedFiles ?? [], "modules/outer/nested/inner");
    if (green.treeOid === null || green.commitOid === null)
      return assert.fail("Expected a pinned submodule snapshot");
    const beforeObjects = yield* gitAt(nested, "count-objects", "-v");
    const diff = yield* service.diff({
      threadId,
      treeOid: green.treeOid,
      baseCommitOid: green.commitOid,
    });
    assert.deepEqual(diff.changedFiles, ["modules/outer/nested/inner"]);
    assert.include(diff.diff, 'Submodule "modules/outer/nested/inner"');
    assert.equal((yield* gitAt(nested, "count-objects", "-v")).stdout, beforeObjects.stdout);
    const midRunDamage = yield* run("damage");
    assert.isTrue(midRunDamage.passed);
    assert.equal(midRunDamage.verificationReason, "submodule_snapshot_unavailable");
    assert.deepInclude(yield* list(), { snapshotUnavailable: true });
    const damaged = yield* run("read");
    assert.isFalse(damaged.verifiedGreen);
    assert.equal(damaged.verificationReason, "submodule_snapshot_unavailable");
    const item = yield* projections.getTurnItem(green.receipt);
    const nestedPin =
      item?.type === "dynamic_tool"
        ? item.verifyGate?.submodulePins?.["modules/outer/nested/inner"]
        : undefined;
    if (nestedPin === undefined) return assert.fail("Expected a receipt for the nested module pin");
    const retained = yield* verificationGit.resolveSubmodulePin(primary, nestedPin);
    yield* gitAt(primary, "worktree", "remove", "--force", root);
    assert.isFalse(yield* fs.exists(root));
    assert.equal(yield* verificationGit.resolveSubmodulePin(primary, nestedPin), retained);
    assert.equal(
      (yield* gitAt(retained, `--git-dir=${retained}`, "show", `${nestedPin.pinCommitOid}:tracked`))
        .stdout,
      "dirty\n",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.live.skipIf(!posix)(
  "verifies isolated exports, notices mutations there and in place, and bounds the output tail",
  () =>
    Effect.gen(function* () {
      const { fs, path, home, root, run } = yield* setup({
        gates: [
          approve({
            name: "clean",
            command: "test -f untracked && pwd && stat -c %a .",
            isolatedCheckout: true,
          }),
          approve({ name: "isolated", command: "printf edited > tracked", isolatedCheckout: true }),
          approve({ name: "mutation", command: "printf edited > tracked" }),
          approve({ name: "escape", command: "touch escaped", cwd: "escape" }),
          approve({ name: "lines", command: "seq 120" }),
          approve({
            name: "bytes",
            command: 'head -c 20000 /dev/zero | tr "\\000" x; printf "END"',
          }),
        ],
      });
      yield* fs.writeFileString(path.join(root, "untracked"), "untracked");
      yield* fs.symlink(home, path.join(root, "escape"));
      assert.equal((yield* run("escape")).verificationReason, "command_unavailable");
      assert.isFalse(yield* fs.exists(path.join(home, "escaped")));
      const clean = yield* run("clean");
      assert.isTrue(clean.verifiedGreen, clean.verificationReason);
      assert.include(clean.tailOutput, path.join(home, "verify-runs") + path.sep);
      assert.include(clean.tailOutput, "\n700");
      const isolated = yield* run("isolated");
      assert.isTrue(isolated.passed);
      assert.equal(isolated.verificationReason, "isolated_export_mutated_during_gate");
      assert.equal(yield* fs.readFileString(path.join(root, "tracked")), "before\n");
      assert.deepEqual(yield* fs.readDirectory(path.join(home, "verify-runs")), []);
      const mutated = yield* run("mutation");
      assert.isTrue(mutated.passed);
      assert.equal(mutated.verificationReason, "workspace_mutated_during_gate");
      const lines = yield* run("lines");
      assert.equal(lines.tailOutput.split("\n").length, 80);
      assert.isTrue(lines.tailOutput.endsWith("\n120"));
      const bytes = yield* run("bytes");
      assert.equal(Buffer.byteLength(bytes.tailOutput), 8192);
      assert.isTrue(bytes.tailOutput.endsWith("END"));
    }).pipe(Effect.provide(layerTest)),
);

it.live.skipIf(!posix)(
  "counts one invocation per gate and resets on verified green or reapproval",
  () =>
    Effect.gen(function* () {
      const gate = approve({
        name: "test",
        command: "test -f ready",
        requireBefore: ["pr_merge", "pr_create"],
        autoRunOn: ["pre_pr"],
      });
      const otherGate = approve({ name: "other", command: "exit 9" });
      const { fs, path, root, run, setGates, projections, list } = yield* setup({
        gates: [gate, otherGate],
      });
      const failures = () =>
        projections.getVerificationFailures({
          threadId,
          gate: gate.name,
          definitionHash: gate.definitionHash,
          approvedAt,
        });
      const gateStatus = (options?: Parameters<typeof list>[0]) =>
        list(options).pipe(
          Effect.map((result) => (result && "gates" in result ? result.gates[0] : undefined)),
        );
      assert.deepInclude(yield* gateStatus(), {
        gate: "test",
        requireBefore: ["pr_create", "pr_merge"],
        autoRunOn: ["pre_pr"],
        canRun: true,
        running: false,
        status: "unrun",
        consecutiveFailures: 0,
        maxConsecutiveFailures: 3,
      });
      const limited = yield* gateStatus({ runtimeMode: "auto" });
      assert.isFalse(limited?.canRun);
      assert.include(limited?.refusalReason, "full-access/default");
      assert.deepInclude(yield* list({ noCapability: true }), { code: "capability_denied" });
      assert.equal((yield* run("test")).consecutiveFailures, 1);
      yield* fs.writeFileString(path.join(root, "ready"), "yes");
      const green = yield* run("test");
      assert.equal(green.consecutiveFailures, 0);
      assert.equal(green.trigger, "agent");
      const recorded = yield* projections.getTurnItem(green.receipt);
      assert.equal(recorded?.status, "completed");
      assert.equal(green.receipt.threadId, threadId);
      assert.match(green.receipt.itemId, /^verify-gate:/);
      const greenStatus = yield* gateStatus();
      assert.equal(
        greenStatus && "status" in greenStatus ? greenStatus.status : undefined,
        "green",
      );
      yield* fs.remove(path.join(root, "ready"));
      const results = yield* Effect.all([run("test"), run("test"), run("test")], {
        concurrency: "unbounded",
      });
      assert.deepEqual(results.map((entry) => entry.consecutiveFailures).sort(), [1, 2, 3]);
      const refusal = yield* run("test").pipe(Effect.flip);
      assert.equal(refusal._tag, "VerifyGateFailure");
      assert.equal(yield* failures(), 3);
      yield* fs.writeFileString(path.join(root, "ready"), "yes");
      const failed = yield* gateStatus();
      assert.equal(failed && "status" in failed ? failed.status : undefined, "failed");
      assert.isFalse(failed?.canRun);
      assert.equal(failed?.consecutiveFailures, 3);
      assert.equal(failed?.refusalReason, refusal.message);
      yield* fs.remove(path.join(root, "ready"));
      assert.equal((yield* run("other")).consecutiveFailures, 1);
      yield* setGates([{ ...gate, approvedAt: "2026-10-17T01:00:00.000Z" }]);
      assert.equal((yield* run("test")).consecutiveFailures, 1);
      yield* setGates([approve({ name: "test", command: "exit 8" })]);
      const changed = yield* run("test");
      assert.equal(changed.exitCode, 8);
      assert.equal(changed.consecutiveFailures, 1);
    }).pipe(Effect.provide(layerTest)),
);

for (const reason of ["timed_out", "aborted"] as const) {
  it.effect.skipIf(!posix)(
    `kills the process group and records ${reason} after its child starts`,
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const { run, fs, home, path, root, projections, list } = yield* setup({
          gates: [
            approve({
              name: "timeout",
              command:
                'mkfifo "$TMPDIR/pipe" && exec 3<>"$TMPDIR/pipe"; (trap "printf killed > child-terminated; exit 0" TERM; echo child-ready; read line <&3) & wait',
              timeoutMs: 100,
              maxConsecutiveFailures: 1,
            }),
          ],
          onCommandOutput: (chunk) => {
            if (Buffer.from(chunk).toString().includes("child-ready")) {
              Deferred.doneUnsafe(started, Effect.void);
            }
          },
        });
        const running = yield* run("timeout").pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const during = yield* list();
        assert.isTrue(during && "gates" in during && during.gates[0]?.running);
        assert.equal(
          during && "freshness" in during && during.freshness === "checked"
            ? during.gates[0]?.status
            : null,
          "unrun",
        );
        assert.equal(during && "gates" in during ? during.gates[0]?.consecutiveFailures : null, 0);
        assert.isTrue(during && "gates" in during && during.gates[0]?.canRun);
        assert.isUndefined(during && "gates" in during ? during.gates[0]?.refusalReason : null);
        const [activeTemp] = yield* fs.readDirectory(path.join(home, "verify-tmp"));
        if (activeTemp === undefined) return assert.fail("gate has no private temp directory");
        const publicTemp = yield* fs.makeTempDirectoryScoped({ directory: "/tmp" });
        yield* fs.makeDirectory(path.join(publicTemp, activeTemp), { mode: 0o777 });
        yield* fs.writeFileString(path.join(publicTemp, activeTemp, "injected"), "untrusted");
        assert.isFalse(yield* fs.exists(path.join(home, "verify-tmp", activeTemp, "injected")));
        if (reason === "timed_out") {
          yield* TestClock.adjust("100 millis");
          yield* Fiber.join(running);
        } else {
          yield* Fiber.interrupt(running);
        }
        const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
        const item = turnItems.find(
          (entry) => entry.type === "dynamic_tool" && entry.verifyGate !== undefined,
        );
        if (item?.type !== "dynamic_tool" || item.verifyGate === undefined)
          return assert.fail("missing verification result");
        const result = item.verifyGate;
        assert.equal(result.verificationReason, reason);
        assert.equal(result.consecutiveFailures, reason === "aborted" ? 0 : 1);
        assert.isFalse(result.passed);
        assert.isTrue(result.tailOutput.includes("child-ready"));
        assert.equal(yield* fs.readFileString(path.join(root, "child-terminated")), "killed");
        assert.deepEqual(yield* fs.readDirectory(path.join(home, "verify-tmp")), []);
      }).pipe(Effect.provide(layerTest)),
  );
}

it("validates lowercase SHA-1 and SHA-256 Git object IDs", () => {
  const isOid = Schema.is(VerifyGateGitOid);
  assert.isTrue(isOid("a".repeat(40)));
  assert.isTrue(isOid("a".repeat(64)));
  assert.isFalse(isOid("A".repeat(64)));
  assert.isFalse(isOid("a".repeat(63)));
});

it.live.skipIf(!posix)("exports an isolated SHA-256 repository in its source object format", () =>
  Effect.gen(function* () {
    const { run } = yield* setup({
      objectFormat: "sha256",
      gates: [
        approve({
          name: "format",
          command: 'test "$(git rev-parse --show-object-format)" = sha256',
          isolatedCheckout: true,
        }),
      ],
    });
    const result = yield* run("format");
    assert.isTrue(result.verifiedGreen, result.verificationReason);
    assert.lengthOf(result.treeOid ?? "", 64);
    assert.lengthOf(result.commitOid ?? "", 64);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!posix)("requires the latest approved receipt for the exact commit", () =>
  Effect.gen(function* () {
    const { fs, path, root, home, run, service, setGates, projections, gitAt, finalizer } =
      yield* setup({ gates: [], linked: true, delegated: true });
    const failFlag = path.join(home, "fail");
    const gate = approve({
      name: "test",
      command: `test ! -e '${failFlag}'`,
      requireBefore: ["pr_merge"],
    });
    yield* setGates([gate]);
    const requireMerge = service.requirePolicy({ action: "pr_merge", threadId, authority: null });
    const head = (yield* gitAt(root, "rev-parse", "HEAD")).stdout.trim();
    assert.isFalse(yield* service.matchesFinalWorkspace(threadId, root, head));
    const green = yield* run(gate.name);
    assert.equal((yield* requireMerge)?.headSha, green.headSha);
    assert.isTrue(yield* service.matchesFinalWorkspace(threadId, root, green.headSha!));
    assert.isFalse(yield* service.matchesFinalWorkspace(threadId, root, "b".repeat(40)));
    yield* fs.writeFileString(path.join(root, "tracked"), "dirty");
    assert.isFalse(yield* service.matchesFinalWorkspace(threadId, root, green.headSha!));
    assert.equal((yield* Effect.flip(requireMerge))._tag, "VerifyGateRequiredError");
    yield* fs.writeFileString(path.join(root, "tracked"), "before\n");
    yield* fs.writeFileString(failFlag, "");
    const failed = yield* run(gate.name);
    assert.isFalse(failed.verifiedGreen);
    assert.equal(failed.headSha, green.headSha);
    assert.equal(failed.treeOid, green.treeOid);
    assert.isFalse(yield* service.matchesFinalWorkspace(threadId, root, head));
    yield* (yield* finalizer).finalize({
      threadId,
      runId,
      scopeId: CheckpointScopeId.make("verify"),
    });
    const artifact = (yield* projections.getRun(threadId, runId))?.workspace;
    assert.include(artifact, { status: "ready", dirtyFileCount: 0, headCommitSha: head });
    assert.notProperty(artifact, "verifyGateStatus");
    const refusal = yield* Effect.flip(requireMerge);
    assert.equal(refusal._tag, "VerifyGateRequiredError");
    if (refusal._tag === "VerifyGateRequiredError")
      assert.equal(refusal.gates[0]?.status, "failed");
    assert.isTrue(
      (yield* projections.getVerifiedTree({ threadId, treeOid: green.treeOid! }))?.verifiedGreen,
    );
    assert.deepEqual(yield* service.history([threadId, ThreadId.make("missing")]), [
      { threadId, green: false },
    ]);
    yield* setGates([{ ...gate, approvedAt: "2026-10-18T00:00:00.000Z" }]);
    assert.equal((yield* service.status(threadId)).gates[0]?.status, "unrun");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!posix)(
  "records operator receipts and refuses a provider startup that won the checkout reservation",
  () =>
    Effect.gen(function* () {
      const gate = approve({ name: "test", command: "true" });
      const { fs, path, root, service, sink, appThread } = yield* setup({
        gates: [gate],
        idle: true,
      });
      const green = yield* service.operatorRun(threadId, gate.name);
      assert.isTrue(green.verifiedGreen);
      assert.equal(green.trigger, "operator");
      assert.isNull(green.runId);
      const started = yield* Deferred.make<void>();
      const publish = yield* Deferred.make<void>();
      const startup = yield* withTurnStartReservation(
        fs,
        path,
        root,
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(publish);
          const now = yield* DateTime.now;
          const other = ThreadId.make("other-verify-thread");
          yield* sink.write({
            events: [
              {
                id: EventId.make("other-thread"),
                type: "thread.created",
                threadId: other,
                occurredAt: now,
                payload: {
                  ...appThread,
                  id: other,
                  archivedAt: now,
                  lineage: { ...appThread.lineage, rootThreadId: other },
                },
              },
              {
                id: EventId.make("other-run"),
                type: "run.created",
                threadId: other,
                runId,
                occurredAt: now,
                payload: {
                  id: runId,
                  threadId: other,
                  ordinal: 1,
                  providerInstanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make("other-message"),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  contextHandoffId: null,
                },
              },
            ],
          });
        }),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      const attempt = yield* service
        .operatorRun(threadId, gate.name)
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.succeed(publish, undefined);
      yield* Fiber.join(startup);
      assert.include((yield* Fiber.join(attempt)).message, "Wait for provider");
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!posix)(
  "reads a bounded agent checkpoint diff and rejects the same run from another thread",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, turnCheckpoints, run, service, sink, appThread } = yield* setup({
        gates: [approve({ name: "test", command: "true" })],
      });
      const turns = yield* turnCheckpoints;
      const scopeId = CheckpointScopeId.make("agent-diff-scope");
      const key = { threadId, runId, scopeId, cwd: root, projectId: testProject };
      yield* turns.before(key);
      yield* turns.providerRequested(key);
      yield* fs.writeFileString(path.join(root, "tracked"), "after\n");
      yield* turns.after(key);
      const own = yield* turns.agentDiff({ threadId, runId, path: "tracked" });
      assert.include(own.patch, "+after");
      assert.deepEqual(own.files, [{ path: "tracked", additions: 1, deletions: 1 }]);
      const foreign = ThreadId.make("foreign-checkpoint-thread");
      yield* sink.write({
        events: [
          {
            id: EventId.make("foreign-checkpoint-thread"),
            type: "thread.created",
            threadId: foreign,
            occurredAt: appThread.createdAt,
            payload: { ...appThread, id: foreign },
          },
        ],
      });
      assert.equal(
        (yield* turns.agentDiff({ threadId: foreign, runId }).pipe(Effect.flip)).code,
        "not_recorded",
      );
      const green = yield* run("test");
      assert.isTrue(green.verifiedGreen);
      yield* fs.writeFileString(path.join(root, "tracked"), "after green\n");
      const diff = yield* service.agentDiff({ threadId, runId, gate: "test", path: "tracked" });
      assert.include(diff.diff, "+after green");
      assert.equal(
        (yield* service.agentDiff({ threadId: foreign, runId }).pipe(Effect.flip)).code,
        "not_recorded",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!posix)(
  "reports proposals before approvals and keeps unchecked results coherent",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, setGates, run, list, service } = yield* setup({ gates: [] });
      yield* fs.writeFileString(
        path.join(root, HOBOTNICA_PROJECT_FILE_NAME),
        '{"verifyGates":[{"name":"lint","command":"true"}]}',
      );
      const initial = yield* list();
      assert.deepInclude(initial, { freshness: "checked", gates: [], snapshotUnavailable: false });
      if (initial === undefined || !("proposedGates" in initial))
        return assert.fail("missing proposals");
      assert.deepInclude(initial.proposedGates[0], { name: "lint", approvalStatus: "unapproved" });
      assert.deepEqual((yield* service.status(threadId)).proposedGates, initial.proposedGates);
      yield* setGates([approve({ name: "lint", command: "true" })]);
      const green = yield* run("lint");
      yield* fs.writeFileString(path.join(root, "tracked"), "drift");
      const unchecked = yield* list(undefined, { checkFreshness: false });
      assert.notProperty(unchecked, "snapshotUnavailable");
      if (
        unchecked === undefined ||
        !("freshness" in unchecked) ||
        unchecked.freshness !== "unchecked"
      )
        return assert.fail("missing unchecked result");
      assert.deepInclude(unchecked.gates[0], {
        gate: "lint",
        command: "true",
        cwd: ".",
        timeoutMs: 60_000,
        isolatedCheckout: false,
        lastReceiptStatus: "green",
        lastExitCode: 0,
        receipt: green.receipt,
      });
      assert.notProperty(unchecked.gates[0], "status");
      const checked = yield* list();
      if (checked === undefined || !("freshness" in checked) || checked.freshness !== "checked")
        return assert.fail("missing checked result");
      assert.equal(checked.gates[0]?.status, "stale");
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!posix)("redacts a multiline quoted value across the log capture boundary", () =>
  Effect.gen(function* () {
    const { fs, path, root, run, service, projections } = yield* setup({
      gates: [approve({ name: "test", command: "cat tracked; false" })],
    });
    const marker = "fixture-private-value";
    const output = `start
${"x".repeat(500 * 1024)}
{"password":"${(marker + "\r\n").repeat(1500)}"}
end`;
    assert.isAbove(Buffer.byteLength(output), 512 * 1024);
    yield* fs.writeFileString(path.join(root, "tracked"), output);
    const result = yield* run("test");
    const item = yield* projections.getTurnItem(result.receipt);
    if (item?.type !== "dynamic_tool") return assert.fail("missing verification receipt");
    assert.include(item.verifyGate?.tailOutput, "[REDACTED]");
    assert.notInclude(item.verifyGate?.tailOutput, marker);
    const caller = yield* projections.getThreadShell(threadId);
    if (caller === null) return assert.fail("missing thread");
    let offset = 0;
    let paged = "";
    while (true) {
      const { log } = yield* service.list(caller, Effect.succeed(caller), {
        checkFreshness: false,
        gate: "test",
        receipt: result.receipt,
        logOffset: offset,
      });
      if (log == null) return assert.fail("missing log page");
      assert.isTrue(log.truncated);
      paged += log.output;
      if (log.nextOffset === null) break;
      offset = log.nextOffset;
    }
    assert.include(paged, '"password":"[REDACTED]"');
    assert.notInclude(paged, marker);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!posix)(
  "drops a standalone JWT clipped mid-payload from the log and receipt",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, run, projections } = yield* setup({
        gates: [approve({ name: "test", command: "cat tracked; false" })],
      });
      const header = "eyJhbGciOiJIUzI1NiJ9";
      const payload = "eyJzdWIiOiJmaXh0dXJlIn0";
      const jwt = `${header}.${payload}.Zml4dHVyZS1zaWduYXR1cmU`;
      const prefix = "x".repeat(512 * 1024 - header.length - 12);
      yield* fs.writeFileString(path.join(root, "tracked"), `${prefix}\n${jwt}\n`);
      const result = yield* run("test");
      const log = yield* projections.readVerificationLog(result.receipt);
      const item = yield* projections.getTurnItem(result.receipt);
      if (log === null || item?.type !== "dynamic_tool")
        return assert.fail("missing log or receipt");
      assert.isTrue(log.truncated);
      assert.equal(log.output.length, prefix.length);
      assert.isFalse(log.output.includes(header));
      assert.isFalse(log.output.includes(payload.slice(0, 10)));
      assert.notInclude(item.verifyGate?.tailOutput, header);
      assert.notInclude(item.verifyGate?.tailOutput, payload.slice(0, 10));
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!posix)("pages scrubbed UTF-8 logs by receipt across reruns and restart", () =>
  Effect.gen(function* () {
    const { fs, path, root, run, list, restart, projections } = yield* setup({
      gates: [
        approve({ name: "test", command: "cat tracked; printf '\ntoken=secret-output\n'; false" }),
      ],
    });
    const body = "🦑".repeat(2200);
    yield* fs.writeFileString(path.join(root, "tracked"), "first:" + body);
    const first = yield* run("test");
    assert.isAtMost(Buffer.byteLength(first.headOutput ?? ""), 2048);
    assert.isAtMost(Buffer.byteLength(first.tailOutput), 6144);
    assert.include(first.headOutput, "first:");
    assert.include(first.tailOutput, "token=[REDACTED]");
    yield* fs.writeFileString(path.join(root, "tracked"), "second:" + body);
    const second = yield* run("test");
    assert.notDeepEqual(first.receipt, second.receipt);
    const service = yield* restart;
    const caller = yield* projections.getThreadShell(threadId);
    if (caller === null) return assert.fail("missing thread");
    let output = "";
    let logOffset = 0;
    for (;;) {
      const page = yield* service.list(caller, Effect.succeed(caller), {
        checkFreshness: false,
        gate: "test",
        receipt: first.receipt,
        logOffset,
        logBytes: 1025,
      });
      if (page.log == null) return assert.fail("missing page");
      assert.deepEqual(page.log.receipt, first.receipt);
      assert.isAtMost(Buffer.byteLength(page.log.output), 1025);
      assert.notInclude(page.log.output, "�");
      output += page.log.output;
      if (page.log.nextOffset === null) break;
      logOffset = page.log.nextOffset;
    }
    assert.equal(output, "first:" + body + "\ntoken=[REDACTED]");
    const wrong = yield* list(undefined, { gate: "different", receipt: first.receipt });
    assert.deepInclude(wrong, { code: "invalid_request" });
    const foreign = yield* list(undefined, {
      gate: "test",
      receipt: { ...second.receipt, threadId: ThreadId.make("foreign") },
    });
    assert.deepInclude(foreign, { code: "invalid_request" });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!posix)(
  "keeps prior failures after an unavailable command for operators and providers",
  () =>
    Effect.gen(function* () {
      for (const idle of [false, true]) {
        const gate = approve({
          name: "test",
          command: "if test -e unavailable; then exec hobotnica-no-such-test-command; fi; exit 1",
        });
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        let hold = false;
        const beforeCommand = Effect.suspend(() =>
          hold
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish)))
            : Effect.void,
        );
        const { fs, path, root, run, service, projections } = yield* setup({
          gates: [gate],
          idle,
          beforeCommand,
        });
        const invoke = idle ? service.operatorRun(threadId, "test") : run("test");
        assert.equal((yield* invoke).consecutiveFailures, 1);
        yield* fs.writeFileString(path.join(root, "unavailable"), "");
        hold = true;
        const running = yield* invoke.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
        const item = turnItems.find(
          (item) => item.type === "dynamic_tool" && item.status === "running",
        );
        if (item?.type !== "dynamic_tool") return assert.fail("missing provisional receipt");
        assert.equal(item.verifyGate?.consecutiveFailures, 1);
        yield* Deferred.succeed(finish, undefined);
        const result = yield* Fiber.join(running);
        assert.equal(result.verificationReason, "command_unavailable");
        assert.equal(result.consecutiveFailures, 1);
        assert.equal(
          yield* projections.getVerificationFailures({
            threadId,
            gate: gate.name,
            definitionHash: gate.definitionHash,
            approvedAt,
          }),
          1,
        );
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!posix)("ignores the provisional failure of a crash-abandoned operator gate", () =>
  Effect.gen(function* () {
    const gate = approve({ name: "test", command: "true", maxConsecutiveFailures: 1 });
    const { sink, restart } = yield* setup({ gates: [gate], idle: true });
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("abandoned-operator-gate"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("verify-gate:abandoned"),
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running",
            title: gate.name,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "dynamic_tool",
            toolName: "hobotnica_verify_gate",
            input: { gate: gate.name },
            verificationApprovalAt: approvedAt,
            verifyGate: {
              gate: gate.name,
              definitionHash: gate.definitionHash,
              passed: false,
              verifiedGreen: false,
              exitCode: null,
              durationMs: 0,
              treeOid: null,
              submoduleOids: {},
              commitOid: null,
              headSha: null,
              scopeId: null,
              runId: null,
              trigger: "operator",
              tailOutput: "",
              consecutiveFailures: 1,
              maxConsecutiveFailures: 1,
            },
          },
        },
      ],
    });
    const service = yield* restart;
    assert.deepInclude((yield* service.status(threadId)).gates[0], {
      status: "unrun",
      canRun: true,
      running: false,
      consecutiveFailures: 0,
    });
    const receipt = yield* service.operatorRun(threadId, gate.name);
    assert.isTrue(receipt.verifiedGreen);
    assert.equal(receipt.consecutiveFailures, 0);
    assert.deepInclude((yield* service.status(threadId)).gates[0], {
      status: "green",
      canRun: true,
      consecutiveFailures: 0,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.live.skipIf(!posix)(
  "restores the newest eligible pinned workspace and index without opening a provider",
  () =>
    Effect.gen(function* () {
      const gate = approve({ name: "test", command: "true" });
      const { root, fs, path, service, gitAt, projections, checkpoints } = yield* setup({
        gates: [gate],
        idle: true,
        linked: true,
      });
      const checkpoint = yield* checkpoints;
      const put = (file: string, content: string) =>
        fs.writeFileString(path.join(root, file), content);
      const first = yield* service.operatorRun(threadId, gate.name);
      assert.isTrue(first.verifiedGreen);
      yield* put("tracked", "verified content\n");
      yield* put("untracked", "verified untracked\n");
      const second = yield* service.operatorRun(threadId, gate.name);
      assert.isTrue(second.verifiedGreen);
      const apply = (id: string, resultId: string) =>
        checkpoint.request({
          threadId,
          commandId: CommandId.make(id),
          operation: { type: "restore_green", expectedResultId: resultId },
        });
      const stale = yield* apply("stale-green", first.receipt.itemId).pipe(Effect.flip);
      assert.equal(stale.code, "conflict");
      yield* put("tracked", "staged after verification\n");
      yield* gitAt(root, "add", "tracked");
      yield* put("tracked", "working after verification\n");
      yield* fs.remove(path.join(root, "untracked"));
      yield* put("extra", "later untracked\n");
      const head = (yield* gitAt(root, "rev-parse", "HEAD")).stdout;
      const receipt = yield* apply("restore-green", second.receipt.itemId);
      const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      yield* checkpoint.apply(receipt.requestId, {
        providerSessions,
        dispatch: () => Effect.die("green restore must preserve the conversation"),
      });
      assert.equal(
        (yield* projections.getThread(threadId)).checkpointOperation?.phase,
        "completed",
      );
      assert.deepEqual((yield* projections.getThreadRecords(threadId, ["runs"])).runs, []);
      assert.equal((yield* gitAt(root, "rev-parse", "HEAD")).stdout, head);
      assert.equal((yield* gitAt(root, "show", ":tracked")).stdout, "before\n");
      assert.equal(yield* fs.readFileString(path.join(root, "tracked")), "verified content\n");
      assert.equal(yield* fs.readFileString(path.join(root, "untracked")), "verified untracked\n");
      assert.isFalse(yield* fs.exists(path.join(root, "extra")));
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerTest,
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ shutdown: Effect.void }),
        ),
      ),
    ),
);

it.live.skipIf(!posix)(
  "refuses a root checkout and fails safely when its verification pin disappears",
  () =>
    Effect.gen(function* () {
      const gate = approve({ name: "test", command: "true" });
      const primary = yield* setup({ gates: [gate], idle: true });
      const primaryResult = yield* primary.service.operatorRun(threadId, gate.name);
      const rootError = yield* primary.service
        .greenRestorePlan(threadId, primaryResult.receipt.itemId)
        .pipe(Effect.flip);
      assert.match(rootError.detail ?? "", /isolated worktree/);

      const linked = yield* setup({ gates: [gate], idle: true, linked: true });
      const result = yield* linked.service.operatorRun(threadId, gate.name);
      const plan = yield* linked.service.greenRestorePlan(threadId, result.receipt.itemId);
      yield* linked.gitAt(
        linked.root,
        "update-ref",
        "-d",
        `refs/hobotnica/verify/${result.commitOid}`,
      );
      const pinError = yield* linked.service.verifyGreenRestorePins(plan).pipe(Effect.flip);
      assert.match(pinError.detail ?? "", /does not match the verified receipt/);
      assert.equal(
        yield* linked.fs.readFileString(linked.path.join(linked.root, "tracked")),
        "before\n",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.live.skipIf(!posix)("restores populated submodules and requires their retained pins", () =>
  Effect.gen(function* () {
    const gate = approve({ name: "test", command: "true" });
    const { root, fs, path, service, gitAt, initRepo, projections, checkpoints } = yield* setup({
      gates: [gate],
      idle: true,
      linked: true,
    });
    const source = yield* fs.makeTempDirectoryScoped();
    yield* initRepo(source);
    yield* gitAt(root, "-c", "protocol.file.allow=always", "submodule", "add", source, "module");
    yield* gitAt(
      root,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "module",
    );
    const module = path.join(root, "module");
    const file = path.join(module, "tracked");
    yield* fs.writeFileString(file, "verified module\n");
    const result = yield* service.operatorRun(threadId, gate.name);
    assert.isTrue(result.verifiedGreen);
    const pin = result.submodulePins?.module;
    assert.exists(pin);
    const plan = yield* service.greenRestorePlan(threadId, result.receipt.itemId);
    assert.lengthOf(plan.repositories, 2);
    const checkpoint = yield* checkpoints;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const apply = (id: string) =>
      Effect.gen(function* () {
        const intent = yield* checkpoint.request({
          commandId: CommandId.make(id),
          threadId,
          operation: { type: "restore_green", expectedResultId: result.receipt.itemId },
        });
        yield* checkpoint.apply(intent.requestId, {
          providerSessions,
          dispatch: () => Effect.die("green restore must preserve the conversation"),
        });
        return (yield* projections.getThread(threadId)).checkpointOperation;
      });
    yield* fs.writeFileString(file, "changed module\n");
    assert.equal((yield* apply("restore-submodule"))?.phase, "completed");
    assert.equal(yield* fs.readFileString(file), "verified module\n");
    assert.equal((yield* gitAt(module, "show", ":tracked")).stdout, "before\n");
    const [retained] = plan.pinDirectories;
    assert.exists(retained);
    yield* gitAt(
      retained!,
      `--git-dir=${retained!}`,
      "update-ref",
      "-d",
      `refs/hobotnica/verify/${pin!.pinCommitOid}`,
    );
    yield* fs.writeFileString(file, "keep when pin is missing\n");
    const refused = yield* apply("missing-module-pin");
    assert.equal(refused?.phase, "failed");
    assert.match(refused?.detail ?? "", /pin does not match/);
    assert.equal(yield* fs.readFileString(file), "keep when pin is missing\n");
  }).pipe(
    Effect.provide(
      Layer.merge(
        layerTest,
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ shutdown: Effect.void }),
      ),
    ),
  ),
);
