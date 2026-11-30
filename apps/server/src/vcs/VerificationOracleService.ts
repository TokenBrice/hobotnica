import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import {
  EventId,
  OrchestratorMcpFailure,
  TurnItemId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  VerifyGateDefaultMaxConsecutiveFailures,
  VerifyGateDefaultTimeoutMs,
  VerifyGateError,
  VerifyGateFailure,
  type VerifyGateListResult,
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

import { ServerConfig } from "../config.ts";
import { ProcessRunner } from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ThreadCommandExecutor } from "../orchestration-v2/ThreadCommandExecutor.ts";
import { sanitizeWorktreeScriptEnv } from "../project/WorktreeSetupRunner.ts";
import { unavailable } from "../mcp/threadAccess.ts";
import * as VerificationGit from "./verificationGit.ts";

export const verifyGateToolName = "hobotnica_verify_gate";
const tailBytes = 8192;
const tailLines = 80;

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const sameSnapshot = (a: VerificationGit.WorkspaceSnapshot, b: VerificationGit.WorkspaceSnapshot) =>
  a.treeOid === b.treeOid &&
  a.commitOid === b.commitOid &&
  JSON.stringify(a.submoduleOids) === JSON.stringify(b.submoduleOids);

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const settings = yield* ServerSettingsService;
  const projects = yield* ProjectStoreV2;
  const projection = yield* ProjectionStoreV2;
  const events = yield* EventSinkV2;
  const threadCommands = yield* ThreadCommandExecutor;
  const processRunner = yield* ProcessRunner;
  const env = yield* HostProcess.Environment;
  const git = yield* VerificationGit.make();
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
      return yield* git.diff(cwd, temporary, input.treeOid, verified.submoduleOids);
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

  const list = Effect.fn("VerificationOracleService.list")(function* <R>(
    thread: OrchestrationV2ThreadShell,
    check: Effect.Effect<OrchestrationV2ThreadShell, OrchestratorMcpFailure, R>,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
    const approvals = (
      current.projectSettingsOverrides[thread.projectId]?.verifyGates ?? []
    ).filter((gate) => gate.definitionHash === verifyGateDefinitionHash(gate));
    if (approvals.length === 0) return { gates: [], snapshotUnavailable: false };

    const snapshot = yield* Effect.gen(function* () {
      const cwd = yield* workspace(thread);
      const temporary = yield* privateDirectory("verify-tmp", cwd);
      return yield* git.snapshot(cwd, temporary, true);
    }).pipe(Effect.scoped, Effect.option);
    const eligibility = yield* check.pipe(
      Effect.flatMap((caller) => activeRun(caller, thread.id)),
      Effect.result,
    );
    const running = new Set(yield* gateLocks.activeKeys);
    const gates = yield* Effect.forEach(approvals, (approval) =>
      Effect.gen(function* () {
        const { name: gate, definitionHash, approvedAt } = approval;
        const identity = { threadId: thread.id, gate, definitionHash, approvedAt };
        const [latest, consecutiveFailures] = yield* Effect.all([
          projection.getLatestVerification(identity),
          projection.getVerificationFailures(identity),
        ]).pipe(Effect.mapError(unavailable));
        const maxConsecutiveFailures =
          approval.maxConsecutiveFailures ?? VerifyGateDefaultMaxConsecutiveFailures;
        const refusalReason =
          eligibility._tag === "Failure"
            ? eligibility.failure.message.slice(0, 256)
            : consecutiveFailures >= maxConsecutiveFailures
              ? failureCapMessage
              : undefined;
        let status: (typeof VerifyGateListResult.Type)["gates"][number]["status"] = "unrun";
        if (latest !== null) {
          status = !latest.verifiedGreen ? "failed" : "stale";
          if (
            latest.verifiedGreen &&
            latest.treeOid !== null &&
            latest.headSha !== null &&
            Option.isSome(snapshot) &&
            sameSnapshot(snapshot.value, {
              treeOid: latest.treeOid,
              commitOid: latest.headSha,
              submoduleOids: latest.submoduleOids,
            })
          )
            status = "green";
        }
        return {
          gate,
          requireBefore: [...new Set(approval.requireBefore)].sort(),
          autoRunOn: [...new Set(approval.autoRunOn)].sort(),
          consecutiveFailures,
          maxConsecutiveFailures,
          canRun: refusalReason === undefined,
          ...(refusalReason === undefined ? {} : { refusalReason }),
          running: running.has(thread.id + "\0" + gate),
          status,
        };
      }),
    );
    return { gates, snapshotUnavailable: Option.isNone(snapshot) };
  });

  const run = Effect.fn("VerificationOracleService.run")(function* <R>(
    threadId: OrchestrationV2ThreadShell["id"],
    gate: string,
    check: Effect.Effect<OrchestrationV2ThreadShell, OrchestratorMcpFailure, R>,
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
          const previousFailures = yield* restore(
            projection
              .getVerificationFailures({
                threadId,
                gate,
                definitionHash,
                approvedAt,
              })
              .pipe(Effect.mapError(unavailable)),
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
              const { runId, currentRun, node } = yield* activeRun(thread, threadId);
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
                trigger: "agent",
                tailOutput: "",
                consecutiveFailures: previousFailures + 1,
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
              return { item, attemptId: currentRun.activeAttemptId };
            }),
          );

          const runId = item.runId;
          let before: VerificationGit.WorkspaceSnapshot | undefined;
          let snapshotCommit: string | null = null;
          let exitCode: number | null = null;
          let bytes = Buffer.alloc(0);

          const outcome = yield* Effect.exit(
            restore(
              Effect.gen(function* () {
                const source = yield* workspace(thread);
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
                const { runs } = yield* projection
                  .getThreadRecords(threadId, ["runs"], {
                    runIds: [runId],
                  })
                  .pipe(Effect.mapError(unavailable));
                const activeAttemptId = runs.find((entry) => entry.id === runId)?.activeAttemptId;
                if (
                  live.activeRunId !== runId ||
                  live.latestRunStopRequested === true ||
                  activeAttemptId !== attemptId ||
                  live.worktreePath !== thread.worktreePath ||
                  live.projectId !== thread.projectId ||
                  liveApproval.definitionHash !== definitionHash ||
                  liveApproval.approvedAt !== approvedAt ||
                  (yield* workspace(live)) !== source ||
                  (yield* fs.realPath(cwd)) !== cwd ||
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
                    bytes = Buffer.concat([
                      bytes,
                      Buffer.from(chunk.subarray(-tailBytes)),
                    ]).subarray(-tailBytes);
                  },
                });
                exitCode = output.code;
                const after = yield* Effect.result(git.snapshot(source, temporary));
                const exported =
                  root === source ? undefined : yield* Effect.result(git.snapshot(root, temporary));
                if (output.timedOut) return "timed_out" as const;
                if (exitCode !== 0) return "command_failed" as const;
                if (after._tag === "Failure") return yield* after.failure;
                if (!sameSnapshot(pre, after.success))
                  return "workspace_mutated_during_gate" as const;
                if (exported?._tag === "Failure") {
                  return exported.failure.reason === "submodule_snapshot_unavailable"
                    ? exported.failure.reason
                    : ("isolated_export_unavailable" as const);
                }
                if (exported !== undefined && !sameSnapshot(pre, exported.success)) {
                  return "isolated_export_mutated_during_gate" as const;
                }
                snapshotCommit = yield* git.pin(source, pre);
                return undefined;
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
          const verifiedGreen = Exit.isSuccess(outcome) && reason === undefined;
          const ended = yield* Clock.currentTimeMillis;
          const doneAt = DateTime.makeUnsafe(ended);
          const lastLines = bytes
            .toString("utf8")
            .replace(/\n$/, "")
            .split(/\r\n|\r|\n/)
            .slice(-tailLines)
            .join("\n");
          const utf8Tail = Buffer.from(lastLines).subarray(-tailBytes);
          const result: VerifyGateResult = {
            ...item.verifyGate,
            passed: exitCode === 0,
            verifiedGreen,
            ...(reason === undefined ? {} : { verificationReason: reason }),
            exitCode,
            durationMs: Math.max(0, ended - started),
            treeOid: before?.treeOid ?? null,
            submoduleOids: before?.submoduleOids ?? {},
            commitOid: snapshotCommit,
            headSha: before?.commitOid ?? null,
            tailOutput: utf8Tail
              .subarray(
                Math.max(
                  0,
                  utf8Tail.findIndex((byte) => (byte & 0xc0) !== 0x80),
                ),
              )
              .toString("utf8"),
            consecutiveFailures: verifiedGreen ? 0 : previousFailures + 1,
          };
          yield* writeItem({
            ...item,
            verifyGate: result,
            output: result,
            status: reason === "aborted" ? "interrupted" : verifiedGreen ? "completed" : "failed",
            completedAt: doneAt,
            updatedAt: doneAt,
          });
          if (Exit.isFailure(outcome) && Cause.hasInterrupts(outcome.cause)) {
            return yield* Effect.interrupt;
          }
          return { ...result, receipt: { threadId, itemId: item.id } };
        }),
      ),
    );
  });

  return { run, list, diff };
});

export class VerificationOracleService extends Context.Service<
  VerificationOracleService,
  Effect.Success<typeof make>
>()("hobotnica/vcs/VerificationOracleService") {}

export const layer = Layer.effect(VerificationOracleService, make);
