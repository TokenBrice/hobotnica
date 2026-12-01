import { redactProviderFailureText } from "@hobotnica/provider-core/server/failure";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import {
  ApplyCheckpointError,
  EventId,
  OrchestratorMcpFailure,
  TurnItemId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  VerifyGateDefaultMaxConsecutiveFailures,
  VerifyGateDefaultTimeoutMs,
  VerifyGateError,
  VerifyGateFailure,
  VerifyGateRequiredError,
  type ApprovedVerifyGate,
  type ProjectId,
  type ProposedVerifyGate,
  type RunId,
  type VerifyGateListInput,
  type VerifyGateListResult,
  type ThreadId,
  type VerifyGateAction,
  type VerifyGateStatusResult,
  type VerifyGateDiffInput,
  type VerifyGateResult,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as KeyedLock from "@hobotnica/shared/KeyedLock";
import { verifyGateDefinitionHash } from "@hobotnica/shared/verifyGate";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import * as ProjectFileLoader from "../project/ProjectFileLoader.ts";
import { ProcessRunner } from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ThreadCommandExecutor } from "../orchestration-v2/ThreadCommandExecutor.ts";
import { sanitizeWorktreeScriptEnv } from "../project/WorktreeSetupRunner.ts";
import { unavailable } from "../mcp/threadAccess.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import {
  taskFolderWorkspaceRoots,
  withFreshVerificationReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import * as VerificationGit from "./verificationGit.ts";
import { VcsDriver } from "./VcsDriver.ts";

export const verifyGateToolName = "hobotnica_verify_gate";
const tailBytes = 8192;
const tailLines = 80;
const logLimit = 512 * 1024;
const utf8Prefix = (bytes: Uint8Array, limit: number) =>
  new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, limit), { stream: true });
const utf8Boundary = (bytes: Uint8Array, offset: number) =>
  offset === bytes.length || (bytes[offset]! & 0xc0) !== 0x80;
const isApplyCheckpointError = Schema.is(ApplyCheckpointError);

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const sameSnapshot = (a: VerificationGit.WorkspaceSnapshot, b: VerificationGit.WorkspaceSnapshot) =>
  a.treeOid === b.treeOid &&
  a.commitOid === b.commitOid &&
  JSON.stringify(a.submoduleOids) === JSON.stringify(b.submoduleOids);

export type VerifyGateAuthority = Effect.Effect<OrchestrationV2ThreadShell, OrchestratorMcpFailure>;

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const settings = yield* ServerSettingsService;
  const projects = yield* ProjectStoreV2;
  const projection = yield* ProjectionStoreV2;
  const folders = Option.getOrUndefined(yield* Effect.serviceOption(TaskFolderStore));
  const events = yield* EventSinkV2;
  const threadCommands = yield* ThreadCommandExecutor;
  const processRunner = yield* ProcessRunner;
  const env = yield* HostProcess.Environment;
  const driver = yield* VcsDriver;
  const git = yield* VerificationGit.make(driver);
  const projectFiles = yield* ProjectFileLoader.make;
  const gateLocks = yield* KeyedLock.make<string>();

  const inside = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const privateDirectory = Effect.fn("VerificationOracleService.privateDirectory")(function* (
    kind: "verify-tmp" | "verify-runs",
    workspace: string,
  ) {
    const home = yield* fs.realPath(config.baseDir);
    for (const sharedTmp of ["/tmp", env.TMPDIR, env.TMP, env.TEMP]) {
      if (sharedTmp === undefined || !path.isAbsolute(sharedTmp)) continue;
      const root = yield* fs.realPath(sharedTmp).pipe(Effect.orElseSucceed(() => sharedTmp));
      if (inside(root, home)) {
        return yield* invalidRequest(
          "The verification home is inside a shared temporary directory.",
        );
      }
    }
    const parent = path.join(home, kind);
    if (inside(workspace, parent))
      return yield* invalidRequest("The verification home is inside this worktree.");
    yield* assertNotStockT3Home(parent);
    yield* fs.makeDirectory(parent, { recursive: true, mode: 0o700 });
    if ((yield* fs.realPath(parent)) !== parent) {
      return yield* invalidRequest("The verification directory must be inside the server home.");
    }
    yield* fs.chmod(parent, 0o700);
    const directory = yield* fs.makeTempDirectoryScoped({ directory: parent });
    yield* fs.chmod(directory, 0o700);
    return directory;
  });

  const workspace = Effect.fn("VerificationOracleService.workspace")(function* (
    thread: OrchestrationV2ThreadShell,
  ) {
    const project = yield* projects.get(thread.projectId);
    if (Option.isNone(project))
      return yield* new VerifyGateError({ code: "workspace_unavailable" });
    return yield* fs.realPath(thread.worktreePath ?? project.value.workspaceRoot);
  });

  const eligibleGreen = Effect.fn("VerificationOracleService.eligibleGreen")(
    function* (threadId: ThreadId, expectedResultId: string) {
      const { thread, runs, providerThreads } = yield* projection.getThreadRecords(threadId, [
        "runs",
        "providerThreads",
      ]);
      const project = Option.getOrUndefined(yield* projects.get(thread.projectId));
      if (
        thread.deletedAt !== null ||
        thread.linkOrigin != null ||
        thread.worktreePath === null ||
        project === undefined
      ) {
        return yield* new ApplyCheckpointError({
          code: "unavailable",
          detail: "Restore requires an isolated worktree.",
        });
      }
      if (
        runs.some(
          (run) =>
            run.completedAt === null ||
            run.checkpoint?.state === "pending" ||
            ["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
        ) ||
        providerThreads.some((provider) => (provider.pendingBackgroundTasks?.length ?? 0) > 0)
      ) {
        return yield* new ApplyCheckpointError({
          code: "conflict",
          detail: "Wait for all queued work and finalization to finish.",
        });
      }
      const cwd = yield* fs.realPath(thread.worktreePath);
      yield* assertNotStockT3Home(cwd);
      const root = yield* driver.turnCheckpoints.repository(cwd);
      if (
        root?.cwd !== cwd ||
        root.gitDir === root.commonDir ||
        cwd === (yield* fs.realPath(project.workspaceRoot))
      ) {
        return yield* new ApplyCheckpointError({
          code: "unavailable",
          detail: "Restore requires an isolated worktree.",
        });
      }
      const receipt = yield* projection.getLatestRestorableVerification(threadId);
      if (receipt === null || receipt.resultId !== expectedResultId) {
        return yield* new ApplyCheckpointError({
          code: "conflict",
          detail: "Select the latest eligible verified result.",
        });
      }
      return { cwd, root, receipt };
    },
    Effect.mapError((cause) =>
      isApplyCheckpointError(cause)
        ? cause
        : new ApplyCheckpointError({
            code: "unavailable",
            detail: "The verified checkout is unavailable.",
          }),
    ),
  );

  const greenRestorePlan = Effect.fn("VerificationOracleService.greenRestorePlan")(
    function* (threadId: ThreadId, expectedResultId: string) {
      const { cwd, root, receipt } = yield* eligibleGreen(threadId, expectedResultId);
      const { result } = receipt;
      if (result.commitOid === null || result.treeOid === null || result.headSha === null) {
        return yield* new ApplyCheckpointError({
          code: "unavailable",
          detail: "The verified result is missing its Git snapshot.",
        });
      }
      const repositories = [
        {
          id: "repository-1",
          checkout: root,
          target: {
            ...(yield* git.restoreHead(cwd, result.headSha)),
            worktreeTreeOid: result.treeOid,
          },
        },
      ];
      for (const [relative, module] of Object.entries(result.submoduleOids)) {
        const childPath = path.join(cwd, relative);
        if (
          !inside(cwd, childPath) ||
          path.relative(cwd, childPath).split(path.sep).join("/") !== relative ||
          (yield* fs.realPath(childPath)) !== childPath
        ) {
          return yield* new ApplyCheckpointError({
            code: "conflict",
            detail: "A verified submodule path changed.",
          });
        }
        const child = yield* driver.turnCheckpoints.repository(childPath);
        if (child?.cwd !== childPath || result.submodulePins?.[relative] === undefined) {
          return yield* new ApplyCheckpointError({
            code: "unavailable",
            detail: "A verified submodule pin is unavailable.",
          });
        }
        const target = yield* git.restoreHead(childPath, module.commitOid);
        if (target.headOid !== module.commitOid) {
          return yield* new ApplyCheckpointError({
            code: "conflict",
            detail: "A populated submodule HEAD moved since verification.",
          });
        }
        repositories.push({
          id: `repository-${repositories.length + 1}`,
          checkout: child,
          target: { ...target, worktreeTreeOid: module.treeOid },
        });
      }
      return {
        cwd,
        receipt: result,
        repositories,
        pinDirectories: git.restorePinDirectories(root.commonDir, result.submodulePins ?? {}),
      };
    },
    Effect.mapError((cause) =>
      isApplyCheckpointError(cause)
        ? cause
        : new ApplyCheckpointError({
            code: "unavailable",
            detail: "The verified checkout is unavailable.",
          }),
    ),
  );

  const verifyGreenRestorePins = Effect.fn("VerificationOracleService.verifyGreenRestorePins")(
    function* (plan: Effect.Success<ReturnType<typeof greenRestorePlan>>) {
      const { cwd, receipt: result, repositories } = plan;
      const root = repositories[0]!;
      if (result.commitOid === null || result.treeOid === null || result.headSha === null) {
        return yield* new ApplyCheckpointError({
          code: "unavailable",
          detail: "The verified result is missing its Git snapshot.",
        });
      }
      yield* git.verifyRestoreRoot(root.checkout.commonDir, result.commitOid, {
        treeOid: result.treeOid,
        commitOid: result.headSha,
      });
      for (const repo of repositories.slice(1)) {
        const relative = path.relative(cwd, repo.checkout.cwd).split(path.sep).join("/");
        const pin = result.submodulePins?.[relative];
        const expected = result.submoduleOids[relative];
        if (pin === undefined || expected === undefined) {
          return yield* new ApplyCheckpointError({
            code: "unavailable",
            detail: "A verified submodule pin is unavailable.",
          });
        }
        yield* git.verifyRestoreSubmodule(
          root.checkout.commonDir,
          repo.checkout.commonDir,
          pin,
          expected,
        );
      }
      return yield* Effect.forEach(repositories, (repo) =>
        Effect.gen(function* () {
          const exclude = repositories.flatMap(({ checkout }) => {
            const relative = path.relative(repo.checkout.cwd, checkout.cwd);
            return relative !== "" && inside(repo.checkout.cwd, checkout.cwd)
              ? [relative.split(path.sep).join("/")]
              : [];
          });
          const worktreeTreeOid = yield* git.restoreTree(
            repo.checkout.cwd,
            repo.checkout.gitDir,
            repo.target.worktreeTreeOid,
            exclude,
          );
          return { ...repo, target: { ...repo.target, worktreeTreeOid } };
        }),
      );
    },
    Effect.mapError(
      () =>
        new ApplyCheckpointError({
          code: "unavailable",
          detail: "A root or submodule pin does not match the verified receipt.",
        }),
    ),
  );

  const diff = Effect.fn("VerificationOracleService.diff")(function* (
    input: typeof VerifyGateDiffInput.Type,
  ) {
    const thread = yield* projection
      .getThreadShell(input.threadId)
      .pipe(Effect.mapError(() => new VerifyGateError({ code: "workspace_unavailable" })));
    if (thread === null || thread.deletedAt !== null)
      return yield* new VerifyGateError({ code: "not_recorded" });
    const verified = yield* projection
      .getVerifiedTree(input)
      .pipe(Effect.mapError(() => new VerifyGateError({ code: "diff_unavailable" })));
    if (verified === null) return yield* new VerifyGateError({ code: "not_recorded" });
    const cwd = yield* workspace(thread).pipe(
      Effect.mapError(() => new VerifyGateError({ code: "workspace_unavailable" })),
    );
    return yield* Effect.gen(function* () {
      const temporary = yield* privateDirectory("verify-tmp", cwd);
      const { stats: _stats, ...diff } = yield* git.diff(
        cwd,
        temporary,
        input.treeOid,
        verified.submoduleOids,
      );
      if (input.resultId === undefined) return diff;
      const eligible = yield* eligibleGreen(input.threadId, input.resultId).pipe(Effect.option);
      return Option.isSome(eligible) &&
        eligible.value.receipt.result.treeOid === input.treeOid &&
        eligible.value.receipt.result.commitOid === verified.commitOid
        ? { ...diff, restoreResultId: input.resultId }
        : diff;
    }).pipe(
      Effect.scoped,
      Effect.mapError(() => new VerifyGateError({ code: "diff_unavailable" })),
    );
  });

  const agentDiff = Effect.fn("VerificationOracleService.agentDiff")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId?: RunId | undefined;
    readonly gate?: string | undefined;
    readonly repository?: string | undefined;
    readonly path?: string | undefined;
  }) {
    const receipt = yield* projection
      .getLatestRestorableVerification(input.threadId, input)
      .pipe(Effect.mapError(() => new VerifyGateError({ code: "diff_unavailable" })));
    if (receipt === null || receipt.result.treeOid === null)
      return yield* new VerifyGateError({ code: "not_recorded" });
    const thread = yield* projection
      .getThreadShell(input.threadId)
      .pipe(Effect.mapError(() => new VerifyGateError({ code: "workspace_unavailable" })));
    if (thread === null || thread.deletedAt !== null)
      return yield* new VerifyGateError({ code: "not_recorded" });
    const root = yield* workspace(thread).pipe(
      Effect.mapError(() => new VerifyGateError({ code: "workspace_unavailable" })),
    );
    return yield* Effect.gen(function* () {
      const temporary = yield* privateDirectory("verify-tmp", root);
      if (input.repository === undefined || input.repository === ".") {
        return yield* git.diff(
          root,
          temporary,
          receipt.result.treeOid!,
          receipt.result.submoduleOids,
          input.path,
          true,
        );
      }
      const module = Object.entries(receipt.result.submoduleOids).find(
        ([name]) => name === input.repository,
      )?.[1];
      if (module === undefined) return yield* new VerifyGateError({ code: "not_recorded" });
      const cwd = path.join(root, input.repository);
      if (!inside(root, cwd) || (yield* fs.realPath(cwd)) !== cwd) {
        return yield* new VerifyGateError({ code: "workspace_unavailable" });
      }
      return yield* git.diff(cwd, temporary, module.treeOid, {}, input.path, true);
    }).pipe(
      Effect.scoped,
      Effect.mapError(() => new VerifyGateError({ code: "diff_unavailable" })),
    );
  });

  const readApproval = Effect.fn("VerificationOracleService.readApproval")(function* (
    thread: OrchestrationV2ThreadShell,
    gate: string,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
    const list = current.projectSettingsOverrides[thread.projectId]?.verifyGates;
    const approval = list?.find((entry) => entry.name === gate);
    if (approval === undefined || approval.definitionHash !== verifyGateDefinitionHash(approval)) {
      return yield* invalidRequest(
        "No matching operator-approved verification gate exists. Ask the operator to approve it in project settings.",
      );
    }
    return approval;
  });

  const writeItem = Effect.fn("VerificationOracleService.writeItem")(function* (
    item: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
  ) {
    const id = EventId.make(yield* random.uuidV4());
    yield* events
      .write({
        events: [
          {
            id,
            type: "turn-item.updated",
            threadId: item.threadId,
            ...(item.runId === null ? {} : { runId: item.runId }),
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            occurredAt: item.updatedAt,
            payload: item,
          },
        ],
      })
      .pipe(Effect.mapError(unavailable));
  });

  const activeRun = Effect.fn("VerificationOracleService.activeRun")(function* (
    thread: OrchestrationV2ThreadShell,
    threadId: OrchestrationV2ThreadShell["id"],
  ) {
    const runId = thread.activeRunId;
    if (thread.id !== threadId || runId === null || thread.latestRunStopRequested === true)
      return yield* invalidRequest("Verification needs an active thread run.");
    const records = yield* projection
      .getThreadRecords(threadId, ["runs", "nodes", "attempts"], { runIds: [runId] })
      .pipe(Effect.mapError(unavailable));
    const currentRun = records.runs.find((entry) => entry.id === runId);
    const attempt = records.attempts.find((entry) => entry.id === currentRun?.activeAttemptId);
    if (
      currentRun === undefined ||
      (attempt?.startedModes !== undefined &&
        (attempt.startedModes.runtimeMode !== "full-access" ||
          attempt.startedModes.interactionMode !== "default"))
    )
      return yield* invalidRequest(
        "Verification requires a full-access run in default interaction mode.",
      );
    return {
      runId,
      currentRun,
      node: records.nodes.find((entry) => entry.id === currentRun.rootNodeId),
    };
  });

  const failureCapMessage =
    "Verification gate reached its consecutive failure cap. Ask the operator to reapprove it or start a new thread.";

  const approvalsFor = Effect.fn("VerificationOracleService.approvalsFor")(function* (
    projectId: ProjectId,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
    return current.projectSettingsOverrides[projectId]?.verifyGates ?? [];
  });

  const readSnapshot = Effect.fn("VerificationOracleService.readSnapshot")(function* (cwd: string) {
    const temporary = yield* privateDirectory("verify-tmp", cwd);
    return yield* git.snapshot(cwd, temporary, true);
  }, Effect.scoped);

  const proposedFor = Effect.fn("VerificationOracleService.proposedFor")(function* (
    thread: OrchestrationV2ThreadShell,
    approvals: ReadonlyArray<ApprovedVerifyGate>,
  ) {
    const project = yield* projects.get(thread.projectId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(project)) return [];
    const file = yield* projectFiles.load(project.value.workspaceRoot);
    return (Option.getOrUndefined(file)?.verifyGates ?? []).map((gate): ProposedVerifyGate => {
      const definitionHash = verifyGateDefinitionHash(gate);
      const approval = approvals.find(({ name }) => name === gate.name);
      return {
        ...gate,
        definitionHash,
        approvalStatus:
          approval === undefined
            ? "unapproved"
            : approval.definitionHash === definitionHash &&
                verifyGateDefinitionHash(approval) === definitionHash
              ? "matches"
              : "differs",
      };
    });
  });

  const summaries = Effect.fn("VerificationOracleService.summaries")(function* (
    thread: OrchestrationV2ThreadShell,
    approvals: ReadonlyArray<ApprovedVerifyGate>,
    eligibility: string | undefined,
  ) {
    const running = new Set(yield* gateLocks.activeKeys);
    return yield* Effect.forEach(approvals, (approval) =>
      Effect.gen(function* () {
        const { name: gate, definitionHash, approvedAt } = approval;
        const identity = { threadId: thread.id, gate, definitionHash, approvedAt };
        const latest = yield* projection.getLatestVerificationReceipt(identity);
        const consecutiveFailures = latest?.result.consecutiveFailures ?? 0;
        const maxConsecutiveFailures =
          approval.maxConsecutiveFailures ?? VerifyGateDefaultMaxConsecutiveFailures;
        const refusalReason =
          eligibility ??
          (consecutiveFailures >= maxConsecutiveFailures ? failureCapMessage : undefined);
        return {
          identity,
          lastReceiptStatus:
            latest === null
              ? ("unrun" as const)
              : latest.result.verifiedGreen
                ? ("green" as const)
                : ("failed" as const),
          summary: {
            gate,
            command: approval.command,
            cwd: approval.cwd ?? ".",
            timeoutMs: approval.timeoutMs ?? VerifyGateDefaultTimeoutMs,
            isolatedCheckout: approval.isolatedCheckout === true,
            requireBefore: [...(approval.requireBefore ?? [])].sort(),
            autoRunOn: [...(approval.autoRunOn ?? [])].sort(),
            consecutiveFailures,
            maxConsecutiveFailures,
            canRun: refusalReason === undefined,
            ...(refusalReason === undefined ? {} : { refusalReason: refusalReason.slice(0, 256) }),
            running: running.has(thread.id + "\0" + gate),
            lastExitCode: latest?.result.exitCode ?? null,
            lastDurationMs: latest?.result.durationMs ?? null,
            ...(latest?.result.verificationReason === undefined
              ? {}
              : {
                  lastVerificationReason: latest.result.verificationReason,
                }),
            receipt: latest === null ? null : { threadId: thread.id, itemId: latest.itemId },
          },
        };
      }).pipe(Effect.mapError(unavailable)),
    );
  });

  const evaluate = Effect.fn("VerificationOracleService.evaluate")(function* (
    thread: OrchestrationV2ThreadShell,
    approvals: ReadonlyArray<ApprovedVerifyGate>,
    cwd: string | undefined,
    eligibility: string | undefined,
    proposedGates: ReadonlyArray<ProposedVerifyGate> = [],
  ): Effect.fn.Return<VerifyGateStatusResult, OrchestratorMcpFailure> {
    const base = { freshness: "checked" as const, proposedGates };
    if (approvals.length === 0)
      return {
        ...base,
        gates: [],
        snapshotUnavailable: false,
        headSha: null,
        matchesCommit: false,
      };
    const snapshot =
      cwd === undefined
        ? undefined
        : yield* readSnapshot(cwd).pipe(Effect.orElseSucceed(() => undefined));
    const gates = yield* Effect.forEach(
      yield* summaries(thread, approvals, eligibility),
      ({ identity: { threadId, ...identity }, lastReceiptStatus, summary }) =>
        Effect.gen(function* () {
          const verified =
            snapshot !== undefined &&
            lastReceiptStatus === "green" &&
            (yield* projection
              .getVerifiedTree({
                threadId,
                treeOid: snapshot.treeOid,
                policy: {
                  ...identity,
                  headSha: snapshot.commitOid,
                  submoduleOids: snapshot.submoduleOids,
                },
              })
              .pipe(Effect.mapError(unavailable))) !== null;
          return {
            ...summary,
            status: verified
              ? ("green" as const)
              : lastReceiptStatus === "green"
                ? ("stale" as const)
                : lastReceiptStatus,
          };
        }),
    );
    return {
      ...base,
      gates,
      snapshotUnavailable: snapshot === undefined,
      headSha: snapshot?.commitOid ?? null,
      matchesCommit:
        cwd !== undefined &&
        snapshot !== undefined &&
        (yield* git.matchesCommit(cwd, snapshot).pipe(Effect.orElseSucceed(() => false))),
    };
  });

  const readLog = Effect.fn("VerificationOracleService.readLog")(function* (
    threadId: ThreadId,
    input: typeof VerifyGateListInput.Type,
  ) {
    const { receipt, gate, logOffset = 0, logBytes = 8192 } = input;
    if (receipt === undefined || receipt.threadId !== threadId || gate === undefined) {
      return yield* invalidRequest("Pass a gate and a receipt from this thread.");
    }
    const item = yield* projection.getTurnItem(receipt).pipe(Effect.mapError(unavailable));
    if (
      item?.type !== "dynamic_tool" ||
      item.toolName !== verifyGateToolName ||
      item.verifyGate?.gate !== gate ||
      item.completedAt === null
    ) {
      return yield* invalidRequest("The receipt does not belong to this gate.");
    }
    const log = yield* projection.readVerificationLog(receipt).pipe(Effect.mapError(unavailable));
    if (log === null) return null;
    const bytes = Buffer.from(log.output);
    if (logOffset > bytes.length || !utf8Boundary(bytes, logOffset)) {
      return yield* invalidRequest("Use the nextOffset returned for this receipt.");
    }
    const output = utf8Prefix(bytes.subarray(logOffset), logBytes);
    const next = logOffset + Buffer.byteLength(output);
    return {
      receipt,
      output,
      nextOffset: next < bytes.length ? next : null,
      truncated: log.truncated,
    };
  });

  const list = Effect.fn("VerificationOracleService.list")(function* <R>(
    thread: OrchestrationV2ThreadShell,
    check: Effect.Effect<OrchestrationV2ThreadShell, OrchestratorMcpFailure, R>,
    input: typeof VerifyGateListInput.Type = {},
  ): Effect.fn.Return<typeof VerifyGateListResult.Type, OrchestratorMcpFailure, R> {
    const saved = yield* approvalsFor(thread.projectId);
    const proposedGates = yield* proposedFor(thread, saved);
    const approvals = saved.filter(
      (approval) =>
        approval.definitionHash === verifyGateDefinitionHash(approval) &&
        (input.gate === undefined || input.gate === approval.name),
    );
    const log =
      input.receipt === undefined && input.logBytes === undefined && input.logOffset === undefined
        ? {}
        : { log: yield* readLog(thread.id, input) };
    const eligibility =
      approvals.length === 0
        ? undefined
        : yield* check.pipe(
            Effect.flatMap((caller) => activeRun(caller, thread.id)),
            Effect.result,
            Effect.map((result) =>
              result._tag === "Failure" ? result.failure.message : undefined,
            ),
          );
    if (input.checkFreshness === false) {
      const entries = yield* summaries(thread, approvals, eligibility);
      return {
        ...log,
        freshness: "unchecked",
        proposedGates,
        gates: entries.map(({ summary, lastReceiptStatus }) => ({ ...summary, lastReceiptStatus })),
      };
    }
    const cwd =
      approvals.length === 0
        ? undefined
        : yield* workspace(thread).pipe(Effect.orElseSucceed(() => undefined));
    return { ...(yield* evaluate(thread, approvals, cwd, eligibility, proposedGates)), ...log };
  });

  const runLocked = Effect.fn("VerificationOracleService.runLocked")(function* <R>(
    threadId: OrchestrationV2ThreadShell["id"],
    gate: string,
    check: Effect.Effect<OrchestrationV2ThreadShell, OrchestratorMcpFailure, R>,
    trigger: "agent" | "operator" | "pre_pr" = "agent",
    operator = trigger === "operator",
  ) {
    return yield* gateLocks.withLock(
      threadId + "\0" + gate,
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const thread = yield* restore(check);
          const approval = yield* restore(readApproval(thread, gate));
          const { definitionHash, approvedAt } = approval;
          const maxConsecutiveFailures =
            approval.maxConsecutiveFailures ?? VerifyGateDefaultMaxConsecutiveFailures;
          const identity = { threadId, gate, definitionHash, approvedAt };
          const previousFailures = yield* restore(
            (operator
              ? projection
                  .getLatestVerification(identity)
                  .pipe(Effect.map((receipt) => receipt?.consecutiveFailures ?? 0))
              : projection.getVerificationFailures(identity)
            ).pipe(Effect.mapError(unavailable)),
          );
          if (previousFailures >= maxConsecutiveFailures) {
            return yield* new VerifyGateFailure({
              code: "failure_cap_reached",
              message: failureCapMessage,
              gate,
              definitionHash,
              consecutiveFailures: previousFailures,
              maxConsecutiveFailures,
            });
          }

          const started = yield* Clock.currentTimeMillis;
          const now = DateTime.makeUnsafe(started);
          const { item, attemptId } = yield* threadCommands.withLock(
            threadId,
            Effect.gen(function* () {
              const context = operator ? undefined : yield* activeRun(thread, threadId);
              const runId = context?.runId ?? null;
              const node = context?.node;
              const ordinal = yield* projection
                .getNextTurnItemOrdinal(threadId)
                .pipe(Effect.mapError(unavailable));
              const result: VerifyGateResult = {
                gate,
                definitionHash,
                passed: false,
                verifiedGreen: false,
                exitCode: null,
                durationMs: 0,
                treeOid: null,
                submoduleOids: {},
                commitOid: null,
                headSha: null,
                scopeId: node?.checkpointScopeId ?? null,
                runId,
                trigger,
                tailOutput: "",
                consecutiveFailures: previousFailures,
                maxConsecutiveFailures,
              };
              const item = {
                id: TurnItemId.make("verify-gate:" + (yield* random.uuidV4())),
                threadId,
                runId,
                nodeId: node?.id ?? null,
                providerThreadId: thread.activeProviderThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal,
                status: "running",
                title: gate,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "dynamic_tool",
                toolName: verifyGateToolName,
                input: { gate },
                verificationApprovalAt: approvedAt,
                verifyGate: result,
              } satisfies OrchestrationV2TurnItem;
              yield* writeItem(item);
              return { item, attemptId: context?.currentRun.activeAttemptId };
            }),
          );

          let before: VerificationGit.WorkspaceSnapshot | undefined;
          let sourcePath: string | undefined;
          let exitCode: number | null = null;
          const logBytes = Buffer.alloc(logLimit);
          let logSize = 0;
          let logTruncated = false;
          let mutation: Pick<VerifyGateResult, "mutationDetail" | "mutatedFiles"> = {};

          const outcome = yield* Effect.exit(
            restore(
              Effect.gen(function* () {
                const source = yield* workspace(thread);
                sourcePath = source;
                const temporary = yield* privateDirectory("verify-tmp", source);
                const pre = yield* git.snapshot(source, temporary);
                before = pre;
                const root =
                  approval.isolatedCheckout === true
                    ? yield* privateDirectory("verify-runs", source)
                    : source;
                if (root !== source) {
                  const exported = yield* Effect.gen(function* () {
                    yield* git.exportSnapshot(source, root, pre);
                    return yield* git.snapshot(root, temporary);
                  }).pipe(Effect.option);
                  if (Option.isNone(exported) || !sameSnapshot(pre, exported.value)) {
                    return "isolated_export_unavailable" as const;
                  }
                }

                const cwd = yield* fs.realPath(path.join(root, approval.cwd ?? "."));
                if (!inside(root, cwd) || (yield* fs.stat(cwd)).type !== "Directory") {
                  return "command_unavailable" as const;
                }
                const live = yield* check;
                const liveApproval = yield* readApproval(live, gate);
                const activeAttemptId = operator
                  ? undefined
                  : (yield* activeRun(live, threadId)).currentRun.activeAttemptId;
                if (
                  (!operator && live.activeRunId !== item.runId) ||
                  activeAttemptId !== attemptId ||
                  live.worktreePath !== thread.worktreePath ||
                  live.projectId !== thread.projectId ||
                  liveApproval.definitionHash !== definitionHash ||
                  liveApproval.approvedAt !== approvedAt ||
                  (yield* workspace(live)) !== source ||
                  (yield* fs.realPath(cwd)) !== cwd
                )
                  return "aborted" as const;
                const output = yield* processRunner.run({
                  command: "/bin/sh",
                  args: ["-c", 'exec /bin/sh -c "$1" 2>&1', "verify-gate", approval.command],
                  cwd,
                  stdin: "",
                  env: {
                    ...sanitizeWorktreeScriptEnv(env),
                    TMPDIR: temporary,
                    TEMP: temporary,
                    TMP: temporary,
                  },
                  extendEnv: false,
                  timeout: approval.timeoutMs ?? VerifyGateDefaultTimeoutMs,
                  timeoutBehavior: "timedOutResult",
                  maxOutputBytes: tailBytes,
                  outputMode: "truncate",
                  onStdoutChunk: (chunk) => {
                    const count = Math.min(chunk.byteLength, logLimit - logSize);
                    logBytes.set(chunk.subarray(0, count), logSize);
                    logSize += count;
                    logTruncated ||= count < chunk.byteLength;
                  },
                });
                exitCode = output.code;
                const after = yield* Effect.result(git.snapshot(source, temporary));
                const exported =
                  root === source ? undefined : yield* Effect.result(git.snapshot(root, temporary));
                const reason = output.timedOut
                  ? ("timed_out" as const)
                  : exitCode === 126 || exitCode === 127
                    ? ("command_unavailable" as const)
                    : exitCode !== 0
                      ? ("command_failed" as const)
                      : undefined;
                if (reason !== undefined && after._tag === "Failure") return reason;
                if (after._tag === "Failure") return yield* after.failure;
                if (!sameSnapshot(pre, after.success)) {
                  mutation = yield* git.mutation(source, pre, after.success);
                  return reason ?? ("workspace_mutated_during_gate" as const);
                }
                if (exported?._tag === "Failure") {
                  if (reason !== undefined) return reason;
                  return exported.failure.reason === "submodule_snapshot_unavailable"
                    ? exported.failure.reason
                    : ("isolated_export_unavailable" as const);
                }
                if (exported !== undefined && !sameSnapshot(pre, exported.success)) {
                  mutation = {
                    ...(yield* git.mutation(root, pre, exported.success)),
                    mutationDetail: "isolated_export_mutated_during_gate",
                  };
                  return reason ?? ("isolated_export_mutated_during_gate" as const);
                }
                return reason;
              }).pipe(Effect.scoped),
            ),
          );

          const reason: VerifyGateResult["verificationReason"] = Exit.isSuccess(outcome)
            ? outcome.value
            : Cause.hasInterrupts(outcome.cause)
              ? "aborted"
              : Option.match(Cause.findErrorOption(outcome.cause), {
                  onNone: () => "command_unavailable",
                  onSome: (error) =>
                    error._tag === "VerificationGitError" ? error.reason : "command_unavailable",
                });
          const finish = Effect.fn("VerificationOracleService.finish")(function* (
            reason: VerifyGateResult["verificationReason"],
            pins?: {
              readonly commitOid: string;
              readonly submodulePins: NonNullable<VerifyGateResult["submodulePins"]>;
            },
          ) {
            const verifiedGreen = pins !== undefined;
            const ended = yield* Clock.currentTimeMillis;
            const doneAt = DateTime.makeUnsafe(ended);
            const receipt = { threadId, itemId: item.id };
            const scrub = (output: string) =>
              redactProviderFailureText(
                verifiedGreen ? output : output.replaceAll(config.baseDir, "[server home]"),
              );
            const captured = utf8Prefix(logBytes.subarray(0, logSize), logSize);
            const cleanLog = Buffer.from(
              scrub(logTruncated ? captured.replace(/(?<!\S)\S+(?![\s\S])/u, "") : captured),
            );
            if (!verifiedGreen && logSize > 0) {
              yield* projection
                .writeVerificationLog({
                  ...receipt,
                  output: utf8Prefix(cleanLog, logLimit),
                  truncated: logTruncated || cleanLog.length > logLimit,
                })
                .pipe(Effect.ignore);
            }
            // Only the captured prefix has the context to redact a clipped credential.
            const cleanTail = cleanLog.toString("utf8");
            const lastLines = cleanTail
              .replace(/\n$/, "")
              .split(/\r\n|\r|\n/)
              .slice(-tailLines)
              .join("\n");
            const utf8Tail = Buffer.from(verifiedGreen ? lastLines : cleanTail).subarray(
              verifiedGreen ? -tailBytes : -6144,
            );
            const start = utf8Tail.findIndex((byte) => (byte & 0xc0) !== 0x80);
            const result: VerifyGateResult = {
              ...item.verifyGate,
              passed: exitCode === 0,
              verifiedGreen,
              ...(reason === undefined ? {} : { verificationReason: reason }),
              exitCode,
              durationMs: Math.max(0, ended - started),
              treeOid: before?.treeOid ?? null,
              submoduleOids: before?.submoduleOids ?? {},
              commitOid: pins?.commitOid ?? null,
              ...(pins !== undefined && Object.keys(pins.submodulePins).length > 0
                ? { submodulePins: pins.submodulePins }
                : {}),
              headSha: before?.commitOid ?? null,
              ...mutation,
              ...(verifiedGreen ? {} : { headOutput: utf8Prefix(cleanLog, 2048) }),
              tailOutput: utf8Tail.subarray(Math.max(0, start)).toString("utf8"),
              consecutiveFailures: verifiedGreen
                ? 0
                : reason === "command_unavailable" || reason === "aborted"
                  ? previousFailures
                  : previousFailures + 1,
            };
            yield* writeItem({
              ...item,
              verifyGate: result,
              output: result,
              status: reason === "aborted" ? "interrupted" : verifiedGreen ? "completed" : "failed",
              completedAt: doneAt,
              updatedAt: doneAt,
            });
            return { ...result, receipt };
          });
          if (reason === undefined && before !== undefined && sourcePath !== undefined) {
            return yield* git
              .pin(sourcePath, before, (pins) => finish(undefined, pins))
              .pipe(
                Effect.catchIf(
                  (error) => error._tag !== "OrchestratorMcpFailure",
                  (error) =>
                    finish(
                      error._tag === "VerificationGitError"
                        ? error.reason
                        : "workspace_snapshot_unavailable",
                    ),
                ),
              );
          }
          const terminal = yield* finish(reason ?? "workspace_snapshot_unavailable");
          if (Exit.isFailure(outcome) && Cause.hasInterrupts(outcome.cause)) {
            return yield* Effect.interrupt;
          }
          return terminal;
        }),
      ),
    );
  });

  const readThread = Effect.fn("VerificationOracleService.readThread")(function* (id: ThreadId) {
    const thread = yield* projection.getThreadShell(id).pipe(Effect.mapError(unavailable));
    if (thread === null || thread.deletedAt !== null)
      return yield* invalidRequest("Verification thread is unavailable.");
    return thread;
  });

  const run = Effect.fn("VerificationOracleService.run")(function* <R>(
    threadId: ThreadId,
    gate: string,
    check: Effect.Effect<OrchestrationV2ThreadShell, OrchestratorMcpFailure, R>,
    trigger: "agent" | "operator" | "pre_pr" = "agent",
    operator = trigger === "operator",
  ) {
    const read = Effect.gen(function* () {
      const thread = yield* readThread(threadId);
      if (thread.worktreeCleanupState !== undefined)
        return yield* invalidRequest("The worktree is fenced for cleanup.");
      const cwd = yield* workspace(thread).pipe(Effect.mapError(unavailable));
      const folder =
        folders === undefined || thread.worktreePath === null
          ? null
          : yield* folders.findContaining(thread.worktreePath).pipe(Effect.mapError(unavailable));
      return { cwd, roots: folder === null ? [cwd] : [cwd, ...taskFolderWorkspaceRoots(folder)] };
    });
    return yield* withFreshVerificationReservation(fs, path, read, ({ cwd }) =>
      operator
        ? withWorkspaceLease(cwd, runLocked(threadId, gate, check, trigger, operator))
        : runLocked(threadId, gate, check, trigger, operator),
    );
  });

  const busyCheckout = Effect.fn("VerificationOracleService.busyCheckout")(function* (cwd: string) {
    const { threads, archivedThreads } = yield* projection
      .getShellSnapshot()
      .pipe(Effect.mapError(unavailable));
    const active = [...threads, ...archivedThreads].filter(
      (thread) =>
        thread.activeRunId !== null ||
        (thread.activityRunStatus ?? null) !== null ||
        (thread.pendingBackgroundTasks?.length ?? 0) > 0,
    );
    for (const thread of active) {
      const other = yield* workspace(thread).pipe(Effect.orElseSucceed(() => undefined));
      if (other !== undefined && (inside(cwd, other) || inside(other, cwd))) return true;
    }
    return false;
  });

  const operatorRun = Effect.fn("VerificationOracleService.operatorRun")(function* (
    threadId: ThreadId,
    gate: string,
    trigger: "operator" | "pre_pr" = "operator",
  ) {
    const thread = yield* readThread(threadId);
    const cwd = yield* workspace(thread).pipe(Effect.mapError(unavailable));
    const check = Effect.gen(function* () {
      const live = yield* readThread(threadId);
      if ((yield* workspace(live).pipe(Effect.mapError(unavailable))) !== cwd) {
        return yield* invalidRequest("Verification checkout changed.");
      }
      if (yield* busyCheckout(cwd)) {
        return yield* invalidRequest(
          "Wait for provider and background work in this checkout to finish.",
        );
      }
      return live;
    });
    return yield* run(threadId, gate, check, trigger, true);
  });

  const status = Effect.fn("VerificationOracleService.status")(function* (id: ThreadId) {
    const thread = yield* readThread(id);
    const saved = yield* approvalsFor(thread.projectId);
    const proposedGates = yield* proposedFor(thread, saved);
    const approvals = saved.filter(
      (approval) => approval.definitionHash === verifyGateDefinitionHash(approval),
    );
    if (approvals.length === 0)
      return yield* evaluate(thread, approvals, undefined, undefined, proposedGates);
    const cwd = yield* workspace(thread).pipe(Effect.orElseSucceed(() => undefined));
    const refusal =
      cwd === undefined
        ? "The thread's Git workspace is unavailable."
        : (yield* busyCheckout(cwd))
          ? "Wait for provider and background work to finish."
          : undefined;
    return yield* evaluate(thread, approvals, cwd, refusal, proposedGates);
  });

  const requirePolicy = Effect.fn("VerificationOracleService.requirePolicy")(function* (input: {
    readonly action: VerifyGateAction;
    readonly threadId?: ThreadId | undefined;
    readonly projectId?: ProjectId | undefined;
    readonly cwd?: string | undefined;
    readonly expectedHead?: Effect.Effect<string | null> | undefined;
    readonly deferred?: boolean | undefined;
    readonly authority?: VerifyGateAuthority | null | undefined;
  }) {
    const { action } = input;
    const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
    const configured = Object.entries(current.projectSettingsOverrides).flatMap(
      ([projectId, override]) =>
        (override.verifyGates ?? [])
          .filter((gate) => gate.requireBefore?.includes(action))
          .map((gate) => ({ projectId, gate })),
    );
    if (configured.length === 0) return null;

    const thread =
      input.threadId === undefined
        ? null
        : yield* projection.getThreadShell(input.threadId).pipe(Effect.mapError(unavailable));
    const candidates = new Set([input.projectId, thread?.projectId]);
    const cwd =
      input.cwd === undefined
        ? thread === null
          ? undefined
          : yield* workspace(thread).pipe(Effect.orElseSucceed(() => undefined))
        : yield* fs.realPath(input.cwd).pipe(Effect.orElseSucceed(() => undefined));
    if (action === "pr_create" && cwd !== undefined) {
      const repository = yield* git.commonDirectory(cwd).pipe(Effect.orElseSucceed(() => null));
      for (const project of yield* projects.list().pipe(Effect.mapError(unavailable))) {
        if (!configured.some((entry) => entry.projectId === project.projectId)) continue;
        if (
          repository !== null &&
          (yield* git
            .commonDirectory(project.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null))) === repository
        ) {
          candidates.add(project.projectId);
        }
      }
    }
    const required = configured.filter(({ projectId }) => candidates.has(projectId as ProjectId));
    if (required.length === 0) return null;
    const refuse = (reason: string) =>
      new VerifyGateRequiredError({
        action,
        gates: required.map(({ gate }) => ({ gate: gate.name, status: "unrun", reason })),
      });
    if (input.deferred === true) {
      return yield* refuse(
        action === "pr_create"
          ? "The forge-generated revert commit cannot be verified before pull request creation."
          : "Required verification permits only an immediate, single pull request merge with an atomic head check.",
      );
    }
    if (
      thread === null ||
      thread.deletedAt !== null ||
      cwd === undefined ||
      required.some(({ projectId }) => projectId !== thread.projectId) ||
      (input.projectId !== undefined && thread.projectId !== input.projectId) ||
      (yield* workspace(thread).pipe(Effect.orElseSucceed(() => undefined))) !== cwd
    ) {
      return yield* refuse("Use a thread from this project and checkout.");
    }

    const expectedHead = input.expectedHead === undefined ? undefined : yield* input.expectedHead;
    if (expectedHead === null)
      return yield* refuse("The host pull request head could not be verified.");
    const initial = yield* evaluate(
      thread,
      required.map(({ gate }) => gate),
      cwd,
      undefined,
    ).pipe(Effect.mapError(() => refuse("Verification receipts are unavailable.")));
    if (expectedHead !== undefined && initial.headSha !== expectedHead) {
      return yield* refuse("The checkout must be at the current pull request head.");
    }
    let autoRun = false;
    for (const gate of initial.gates) {
      if (
        gate.status === "green" ||
        !gate.canRun ||
        gate.running ||
        !gate.autoRunOn.includes("pre_pr") ||
        input.authority === null
      )
        continue;
      autoRun = true;
      yield* (
        input.authority === undefined
          ? operatorRun(thread.id, gate.gate, "pre_pr")
          : run(thread.id, gate.gate, input.authority, "pre_pr")
      ).pipe(Effect.ignore);
    }
    const approvals = autoRun
      ? (yield* approvalsFor(thread.projectId).pipe(
          Effect.mapError(() => refuse("Verification approvals are unavailable.")),
        )).filter((gate) => gate.requireBefore?.includes(action))
      : required.map(({ gate }) => gate);
    if (approvals.length === 0) return null;
    const live = autoRun
      ? yield* readThread(thread.id).pipe(
          Effect.mapError(() => refuse("Verification thread is unavailable.")),
        )
      : thread;
    const final = autoRun
      ? yield* evaluate(live, approvals, cwd, undefined).pipe(
          Effect.mapError(() => refuse("Verification receipts are unavailable.")),
        )
      : initial;
    const sameCheckout =
      live.projectId === thread.projectId &&
      (yield* workspace(live).pipe(Effect.orElseSucceed(() => undefined))) === cwd;
    const revisionMatches =
      final.headSha !== null &&
      final.matchesCommit &&
      sameCheckout &&
      (expectedHead === undefined || final.headSha === expectedHead);
    const gates = final.gates.flatMap(({ gate, status, refusalReason }) =>
      revisionMatches && status === "green"
        ? []
        : [
            {
              gate,
              status: status === "green" ? ("stale" as const) : status,
              reason: final.snapshotUnavailable
                ? "The checkout could not be snapshotted."
                : !revisionMatches
                  ? "The checkout and populated submodules must match the candidate commit."
                  : (refusalReason ??
                    (status === "failed"
                      ? "The latest approved gate run failed."
                      : "Run the approved gate at the candidate commit.")),
            },
          ],
    );
    if (gates.length > 0) return yield* new VerifyGateRequiredError({ action, gates });
    return { headSha: final.headSha!, gates: final.gates.map(({ gate }) => gate) };
  });

  const matchesFinalWorkspace = Effect.fn("VerificationOracleService.matchesFinalWorkspace")(
    function* (threadId: ThreadId, cwd: string, headSha: string) {
      const restorable = yield* projection.getLatestRestorableVerification(threadId);
      if (restorable?.result.headSha !== headSha) return false;
      const thread = yield* readThread(threadId);
      const approvals = yield* approvalsFor(thread.projectId);
      const final = yield* evaluate(thread, approvals, yield* fs.realPath(cwd), undefined);
      return (
        final.headSha === headSha &&
        final.matchesCommit &&
        final.gates.some(
          ({ status, receipt }) => status === "green" && receipt?.itemId === restorable.resultId,
        ) &&
        final.gates.every(({ status }) => status === "green" || status === "unrun")
      );
    },
    Effect.orElseSucceed(() => false),
  );

  return {
    greenRestorePlan,
    matchesFinalWorkspace,
    verifyGreenRestorePins,
    run,
    list,
    diff,
    agentDiff,
    status,
    operatorRun,
    requirePolicy,
    history: projection.getVerificationHistory,
  };
});

export class VerificationOracleService extends Context.Service<
  VerificationOracleService,
  Effect.Success<typeof make>
>()("hobotnica/vcs/VerificationOracleService") {}

export const layer = Layer.effect(VerificationOracleService, make);
