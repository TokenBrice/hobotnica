import { wakeGroupAdmissionError } from "../../orchestration-v2/WakeGroups.ts";
import {
  CommandId,
  type DelegateWaveMember,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateWaveInput,
  type OrchestratorMcpDelegateWaveResult,
  type OrchestrationV2ServerCommand,
  type OrchestratorMcpTaskResumeInput,
  type ProjectScript,
  type ThreadId,
  MAX_EACH_WAKE_SEATS,
  MAX_WAVE_SEATS,
  MAX_WAVE_TOTAL_BRIEF_BYTES,
  waveBriefBytes,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { makeParentDigest } from "../../orchestration-v2/ContextHandoffService.ts";
import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import type { ProjectionUsageLimitObservation } from "../../orchestration-v2/projection/helpers.ts";
import { subagentThreadTitle } from "@hobotnica/provider-core/server/subagentProjection";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { resolvedWorkspaceAccess } from "../../orchestration-v2/DelegatedAdmission.ts";
import type * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { formatSeatList, waveSeatsWarning } from "../../git/sharedCheckoutGuard.ts";
import { requireThreadScope, type McpThreadInvocationScope } from "../McpInvocationContext.ts";
import { resolveInteractionMode, resolveRuntimeMode, taskPrompt } from "../delegatedTaskModes.ts";
import {
  outputRequestProblem,
  REVIEW_OUTPUT_SCHEMA,
  WAVE_POINTER_LABEL_BYTES,
} from "../../orchestration-v2/runOutput.ts";
import { truncateUtf8Head } from "../../orchestration-v2/storageCaps.ts";
import {
  errorMessage,
  failure,
  isThreadManagementError,
  stableCommandId,
  stablePart,
  threadManagementFailure,
} from "./access.ts";
import { mergeRosterSeatTarget } from "./targets.ts";
import { toolResultBytes } from "./resultFormat.ts";
import type { makeAccess } from "./access.ts";
import type { makeTargets } from "./targets.ts";
import type { makeTaskResults } from "./taskResults.ts";
import type { makeTaskStatus } from "./taskStatus.ts";
import type { OrchestratorMcpServiceShape } from "../OrchestratorMcpService.ts";

// Requests read-only access; the orchestrator applies it only where the target driver opts in.
const readOnlyRole = (role: string | undefined) => role === "research" || role === "review";

/** The schema a run is asked for: `false` for none, else the caller's, else a review's verdict schema. */
const outputSchemaFor = (
  role: string | undefined,
  outputSchema: OrchestratorMcpDelegateTaskInput["outputSchema"],
): Exclude<OrchestratorMcpDelegateTaskInput["outputSchema"], false> | undefined =>
  outputSchema === false
    ? undefined
    : (outputSchema ?? (role === "review" ? REVIEW_OUTPUT_SCHEMA : undefined));

function usageLimitWarning(instanceId: string, model: string, limitedUntil: string): string {
  return `${instanceId}/${model} hit its usage limit and resets at ${limitedUntil}. Delegations to it will likely fail before then; pick another target.`;
}

const usageLimitObservationKey = (instanceId: string, model: string) =>
  JSON.stringify([instanceId, model]);

interface LimitedTargetGroup {
  readonly instanceId: string;
  readonly model: string;
  readonly limitedUntil: string;
  readonly seats: Array<{ readonly seatIndex: number; readonly label?: string }>;
}

// `toolResultBytes` bounds the `members` roster; agents page the rest with task_status.
const MAX_DELEGATE_WAVE_MEMBERS_BYTES = 16_000;

// Applied after the wave fingerprint, so stored seats and replayed manifests keep their budget.
const DEFAULT_MCP_AUTO_CONTINUATIONS = 1;

const quotedScriptName = (script: ProjectScript) => `"${script.name.replaceAll('"', "'")}"`;

const taskSetupScriptWarning = (script: ProjectScript, skipped: boolean): string =>
  skipped
    ? `The project setup script ${quotedScriptName(script)} does not run for this child, because this thread is below Full access. Put what it does in the brief, or ask the user.`
    : script.async !== false
      ? `The project setup script ${quotedScriptName(script)} is still running when this child starts. Leave install steps out of the brief; the child is told to wait for it while it runs.`
      : `The project setup script ${quotedScriptName(script)} runs before this child starts. Leave install and bootstrap steps out of the brief.`;

const waveSetupScriptWarning = (script: ProjectScript, seats: number, skipped: boolean): string => {
  const seat = seats === 1 ? "the 1 worktree seat" : `the ${seats} worktree seats`;
  if (skipped)
    return `The project setup script ${quotedScriptName(script)} does not run for ${seat}, because this thread is below Full access. Put what it does in the briefs, or ask the user.`;
  const starts = seats === 1 ? "starts" : "start";
  return script.async !== false
    ? `The project setup script ${quotedScriptName(script)} is still running when ${seat} ${starts}. Leave install steps out of the briefs; each child is told to wait for it while it runs.`
    : `The project setup script ${quotedScriptName(script)} runs before ${seat} ${starts}. Leave install and bootstrap steps out of the briefs.`;
};

// Launch asks the same question with the asking thread, so the warning names the case that runs.
const setupScriptSkippedFor = (parent: Pick<OrchestrationV2ThreadProjection, "thread">) =>
  TaskFolders.projectCommandsForAgent(parent.thread.linkOrigin, parent.thread) !== "permitted";

function waveRequestFingerprint(input: OrchestratorMcpDelegateWaveInput) {
  const json = JSON.stringify(input, (_, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([left], [right]) =>
            left < right ? -1 : Number(left !== right),
          ),
        )
      : value,
  );
  return Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
    return new Uint8Array(digest).toHex();
  });
}

export const makeDelegation = (
  {
    outbox,
    threadManagement,
    threadLaunch,
    gitDriver,
    providerAdapters,
  }: {
    readonly outbox: EffectOutbox.EffectOutboxV2["Service"] | undefined;
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly threadLaunch: ThreadLaunchService.ThreadLaunchService["Service"];
    readonly gitDriver: GitVcsDriver.GitVcsDriver["Service"];
    readonly providerAdapters: ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"];
  },
  access: ReturnType<typeof makeAccess>,
  targets: ReturnType<typeof makeTargets>,
  taskResults: ReturnType<typeof makeTaskResults>,
  taskStatus: ReturnType<typeof makeTaskStatus>,
) => {
  const {
    backgroundSubagentRun,
    getWave,
    loadTasks,
    loadThreadCaller,
    loadThreadRecords,
    requestKey,
    requireProject,
  } = access;

  const {
    loadProviders,
    parentWorkspaceCwd,
    resolveTargetRechecking,
    rostersFor,
    sharedCheckoutWarnings,
    worktreeSetupScript,
  } = targets;

  const { readTask } = taskResults;

  const { awaitTask } = taskStatus;

  // One read per launch; an unreadable observation only drops the warning, never the delegation.
  const usageLimitObservations = Effect.fnUntraced(function* () {
    return yield* threadManagement
      .getUsageLimitObservations(yield* DateTime.now)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectionUsageLimitObservation>));
  });

  const delegatedWorkspaceStrategy = Effect.fn("OrchestratorMcpService.delegatedWorkspaceStrategy")(
    function* (
      parent: Pick<OrchestrationV2ThreadProjection, "thread">,
      overrides: { readonly baseRef?: string; readonly branch?: string },
    ): Effect.fn.Return<OrchestrationV2ThreadLaunchWorkspaceStrategy, OrchestratorMcpFailure> {
      if (
        overrides.branch !== undefined &&
        (overrides.branch.startsWith("-") || overrides.branch.startsWith("refs/"))
      ) {
        return yield* failure(
          "invalid_request",
          "Pass a local branch name without a refs/ prefix.",
        );
      }
      if (yield* threadLaunch.isNonGitProject(parent.thread.projectId)) {
        return { type: "worktree", baseRef: overrides.baseRef ?? "HEAD", branch: overrides.branch };
      }
      const project = yield* requireProject(parent.thread.projectId);
      const base = yield* gitDriver
        .resolveCommit({
          cwd:
            overrides.baseRef === undefined
              ? (parent.thread.worktreePath ?? project.workspaceRoot)
              : project.workspaceRoot,
          revision: overrides.baseRef ?? "HEAD",
        })
        .pipe(
          Effect.mapError(() =>
            failure("invalid_request", "Unable to resolve the delegated worktree base commit."),
          ),
        );
      // Launch preparation creates the worktree from the project root, so a
      // parent checkout in another repository (such as a Git folder inside
      // Scratch) would hand it a commit it cannot find.
      if (parent.thread.worktreePath !== null) {
        yield* gitDriver
          .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
          .pipe(
            Effect.mapError(() =>
              failure(
                "invalid_request",
                `Isolation "worktree" creates the child checkout in project "${project.title}" (${project.workspaceRoot}), which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
              ),
            ),
          );
      }
      // Other repositories in the project can only match a branch name, so name the
      // parent's branch when it still points at the parent's commit.
      const branch = parent.thread.branch;
      const branchAtBase =
        branch !== null &&
        (yield* gitDriver
          .resolveCommit({ cwd: project.workspaceRoot, revision: `refs/heads/${branch}` })
          .pipe(
            Effect.map((resolved) => resolved.commitSha === base.commitSha),
            Effect.orElseSucceed(() => false),
          ));
      return {
        type: "worktree",
        baseRef: overrides.baseRef ?? (branchAtBase ? branch : base.commitSha),
        baseCommitSha: base.commitSha,
        branch: overrides.branch,
        startFromOrigin: false,
      };
    },
  );

  const parentDigest = (
    threadId: ThreadId,
    mode: OrchestratorMcpDelegateTaskInput["contextMode"],
  ) =>
    mode !== "parent_digest"
      ? Effect.succeed("")
      : loadThreadRecords(threadId, ["runs", "attempts", "turnItems"], {
          turnItemTypes: ["user_message", "assistant_message", "proposed_plan", "file_change"],
        }).pipe(Effect.map(makeParentDigest));
  const worktreesDirectory = Effect.suspend(() =>
    threadLaunch.worktreesDirectory.pipe(
      Effect.mapError((error) => failure("invalid_request", error.detail)),
    ),
  );

  const withMembers = Effect.fn("OrchestratorMcpService.delegateWave.withMembers")(function* (
    threadId: ThreadId,
    wave: {
      readonly waveId: string;
      readonly memberCount: number;
      readonly warnings?: readonly string[];
    },
  ) {
    const base: OrchestratorMcpDelegateWaveResult = {
      waveId: wave.waveId,
      memberCount: wave.memberCount,
      ...(wave.warnings === undefined ? {} : { warnings: [...wave.warnings] }),
    };
    // The wave is already admitted here: a failed read must not report it as an error.
    const recorded = yield* getWave(threadId, wave.waveId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (recorded === undefined) return base;
    const rows = recorded.members
      .filter((member) => member.task_id === null || member.thread_id !== null)
      .map((member): DelegateWaveMember => ({
        seatIndex: member.seat_index,
        ...(member.label === null
          ? {}
          : { label: truncateUtf8Head(member.label, WAVE_POINTER_LABEL_BYTES, "…") }),
        status: member.status,
        ...(member.task_id === null ? {} : { taskId: member.task_id }),
        ...(member.thread_id === null ? {} : { childThreadId: member.thread_id }),
      }));
    const members: Array<DelegateWaveMember> = [];
    for (const row of rows) {
      if (toolResultBytes([...members, row]) > MAX_DELEGATE_WAVE_MEMBERS_BYTES) break;
      members.push(row);
    }
    return members.length === rows.length
      ? { ...base, members }
      : { ...base, members, membersOmitted: rows.length - members.length };
  });

  const delegateWave: OrchestratorMcpServiceShape["delegateWave"] = Effect.fn(
    "OrchestratorMcpService.delegateWave",
  )(function* (callerScope, input) {
    const promptSources =
      Number(input.brief !== undefined) +
      Number(input.seatBriefs !== undefined) +
      Number(input.tasks !== undefined);
    if (
      input.roster === undefined
        ? input.tasks === undefined || promptSources !== 1
        : promptSources !== 1
    ) {
      return yield* failure(
        "invalid_request",
        "Pass tasks alone, or a roster with exactly one of brief, seatBriefs, or per-seat tasks.",
      );
    }
    const { scope, parent } = yield* loadThreadCaller(callerScope, "delegate_wave");
    const fingerprint = yield* waveRequestFingerprint(input);
    const commandId = CommandId.make(
      `command:mcp:wave:${stablePart(parent.thread.id)}:${stablePart(input.clientRequestId)}`,
    );
    const command = {
      type: "wave.request" as const,
      commandId,
      parentThreadId: parent.thread.id,
      clientRequestId: input.clientRequestId,
      fingerprint,
    };
    const dispatch = (
      manifest?: NonNullable<
        Extract<OrchestrationV2ServerCommand, { type: "wave.request" }>["manifest"]
      >,
    ) =>
      threadManagement
        .dispatch({ ...command, ...(manifest === undefined ? {} : { manifest }) })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              userFacingDispatchErrorMessage(error) ?? errorMessage(error),
            ),
          ),
        );
    const existing = yield* dispatch();
    if (existing.wave !== undefined) return yield* withMembers(parent.thread.id, existing.wave);
    const digest = yield* parentDigest(parent.thread.id, input.contextMode);

    const parentRun =
      ThreadManagementService.latestActiveRun(parent) ??
      (yield* backgroundSubagentRun(scope, parent.thread.id));
    if (
      parentRun === undefined ||
      parentRun.rootNodeId === null ||
      parentRun.providerInstanceId !== scope.thread.providerInstanceId
    ) {
      return yield* failure(
        "parent_not_active",
        "A wave requires an active run owned by this MCP provider session.",
      );
    }

    const roster =
      input.roster === undefined
        ? undefined
        : (yield* rostersFor(parent.thread.projectId)).find((roster) => roster.id === input.roster);
    if (input.roster !== undefined && roster === undefined) {
      return yield* failure("invalid_request", `Unknown team roster ${input.roster}.`);
    }
    const seatCount =
      roster?.seats.reduce((count, seat) => count + (seat.count ?? 1), 0) ??
      input.tasks?.length ??
      0;
    if (
      seatCount < 1 ||
      seatCount > MAX_WAVE_SEATS ||
      (input.tasks?.length ?? 0) > MAX_WAVE_SEATS ||
      (input.seatBriefs?.length ?? 0) > MAX_WAVE_SEATS
    ) {
      return yield* failure(
        "invalid_request",
        `A wave requires 1 to ${MAX_WAVE_SEATS} expanded seats.`,
      );
    }
    const wakePolicy = input.wakePolicy ?? roster?.wakePolicy ?? "all_settled";
    if (wakePolicy === "each" && seatCount > MAX_EACH_WAKE_SEATS) {
      return yield* failure(
        "invalid_request",
        `wakePolicy "each" allows at most ${MAX_EACH_WAKE_SEATS} seats. Use "all_settled" or "first_failure_or_all", then page results with task_status({ waveId, cursor }).`,
      );
    }
    const maxParallel = input.maxParallel ?? roster?.maxParallel ?? seatCount;
    if (!Number.isSafeInteger(maxParallel) || maxParallel < 1) {
      return yield* failure("invalid_request", "maxParallel must be a positive integer.");
    }
    if (input.seatBriefs !== undefined && input.seatBriefs.length !== seatCount) {
      return yield* failure(
        "invalid_request",
        `Roster ${input.roster} requires ${seatCount} seatBriefs.`,
      );
    }
    if (
      input.roster !== undefined &&
      input.tasks !== undefined &&
      input.tasks.length !== seatCount
    ) {
      return yield* failure(
        "invalid_request",
        `Roster ${input.roster} requires ${seatCount} tasks.`,
      );
    }
    const expandedRosterSeats =
      roster?.seats.flatMap((seat) => Array.from({ length: seat.count ?? 1 }, () => seat)) ?? [];
    const providers = yield* loadProviders;
    const primaryTasks =
      roster === undefined
        ? (input.tasks ?? [])
        : expandedRosterSeats.map((seat, seatIndex) => {
            const override = input.tasks?.[seatIndex];
            const rawBrief = override?.task ?? input.seatBriefs?.[seatIndex] ?? input.brief!;
            const resolvedTask =
              override !== undefined
                ? override.task.trim()
                : (seat.briefTemplate ?? "{{brief}}")
                    .replace(/\{\{(brief|seatLabel)\}\}/gu, (_, key) =>
                      key === "brief" ? rawBrief : (seat.label ?? `Seat ${seatIndex + 1}`),
                    )
                    .trim();
            const title =
              override !== undefined
                ? override.title
                : seat.briefTemplate !== undefined && rawBrief.trim().length > 0
                  ? subagentThreadTitle({
                      parentTitle: parent.thread.title,
                      prompt: rawBrief,
                      ordinal: seatIndex + 1,
                    })
                  : undefined;
            const { target, inheritParentOptions } = mergeRosterSeatTarget(
              seat.target,
              override?.target,
              parent.thread.modelSelection.instanceId,
              providers,
            );
            const outputSchema = override?.outputSchema ?? seat.outputSchema;
            const isolation = override?.isolation ?? seat.isolation;
            const runtimeMode = override?.runtimeMode ?? seat.runtimeMode;
            const interactionMode = override?.interactionMode ?? seat.interactionMode;
            return {
              task: resolvedTask,
              ...(override?.baseRef === undefined ? {} : { baseRef: override.baseRef }),
              ...(override?.branch === undefined ? {} : { branch: override.branch }),
              ...(outputSchema === undefined ? {} : { outputSchema }),
              ...(title === undefined ? {} : { title }),
              ...(override?.role === undefined ? {} : { role: override.role }),
              ...(override?.executionTimeoutMs === undefined
                ? {}
                : { executionTimeoutMs: override.executionTimeoutMs }),
              ...(target === undefined ? {} : { target }),
              ...(inheritParentOptions ? {} : { inheritParentOptions: false }),
              ...(isolation === undefined ? {} : { isolation }),
              ...(runtimeMode === undefined ? {} : { runtimeMode }),
              ...(interactionMode === undefined ? {} : { interactionMode }),
            };
          });
    // Each task's schema is resolved here, so nothing downstream sees `false`.
    type SeatTask = NonNullable<OrchestratorMcpDelegateWaveInput["tasks"]>[number];
    const tasks: ReadonlyArray<
      Omit<SeatTask, "outputSchema"> & {
        readonly outputSchema?: Exclude<SeatTask["outputSchema"], false | undefined>;
        readonly inheritParentOptions?: boolean;
      }
    > = primaryTasks.map((task) => {
      const { outputSchema, ...rest } = task;
      const resolved = outputSchemaFor(task.role, outputSchema);
      return resolved === undefined ? rest : { ...rest, outputSchema: resolved };
    });
    const seatFailure = (seatIndex: number, error: OrchestratorMcpFailure) =>
      failure(
        error.code,
        `${formatSeatList([{ seatIndex, label: tasks[seatIndex]?.title }])}: ${error.message}`,
      );
    const context = [
      input.sharedContext?.trim() ? `Shared wave context:\n${input.sharedContext.trim()}` : "",
      digest ? `Parent conversation digest:\n${digest}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const briefs = tasks.map((task) =>
      context === "" ? taskPrompt(task) : `${taskPrompt(task)}\n\n${context}`,
    );
    if (waveBriefBytes(briefs.map((brief) => ({ brief }))) > MAX_WAVE_TOTAL_BRIEF_BYTES) {
      return yield* failure(
        "invalid_request",
        `The resolved seat briefs total more than ${MAX_WAVE_TOTAL_BRIEF_BYTES} UTF-8 bytes. Shorten the brief or sharedContext, or use fewer seats.`,
      );
    }
    for (const [seatIndex, task] of tasks.entries()) {
      if (task.outputSchema === undefined) continue;
      const problem = outputRequestProblem(task.outputSchema, { text: briefs[seatIndex]! });
      if (problem !== null)
        return yield* seatFailure(seatIndex, failure("invalid_request", problem));
    }
    const cwd = yield* parentWorkspaceCwd(parent);
    const worktreeStrategy = yield* Effect.cached(delegatedWorkspaceStrategy(parent, {}));
    const reservationDirectory = yield* Effect.cached(worktreesDirectory);
    const resolvedSeats = yield* Effect.forEach(tasks, (task, seatIndex) =>
      Effect.gen(function* () {
        if (
          (task.target?.environmentId !== undefined &&
            task.target.environmentId !== scope.environmentId) ||
          (task.target?.projectId !== undefined &&
            task.target.projectId !== parent.thread.projectId)
        ) {
          return yield* failure(
            "invalid_request",
            "A wave seat must use the parent project and environment.",
          );
        }
        if (task.task.trim() === "" || task.task.length > 120_000) {
          return yield* failure(
            "invalid_request",
            "Seat brief must contain 1 to 120,000 characters.",
          );
        }
        const target = yield* resolveTargetRechecking({
          parent,
          target: task.target,
          providers,
          cwd,
          requireAvailableModel: true,
          ...(task.inheritParentOptions === undefined
            ? {}
            : { inheritParentOptions: task.inheritParentOptions }),
        });
        yield* threadManagement
          .assertProviderInstanceEnabled({
            projectId: parent.thread.projectId,
            commandId,
            instanceId: target.modelSelection.instanceId,
          })
          .pipe(Effect.mapError(threadManagementFailure));
        const runtimeMode = yield* resolveRuntimeMode(
          parent.thread.runtimeMode,
          task.runtimeMode,
          target,
        );
        const interactionMode = yield* resolveInteractionMode(
          parent.thread.interactionMode,
          task.interactionMode,
        );
        const workspaceStrategy =
          task.isolation !== "worktree"
            ? undefined
            : task.baseRef === undefined && task.branch === undefined
              ? yield* worktreeStrategy
              : yield* delegatedWorkspaceStrategy(parent, task);
        return {
          brief: briefs[seatIndex]!,
          ...(task.outputSchema === undefined ? {} : { outputSchema: task.outputSchema }),
          ...(task.executionTimeoutMs === undefined
            ? {}
            : { executionTimeoutMs: task.executionTimeoutMs }),
          maxAutoContinuations: input.maxAutoContinuations ?? DEFAULT_MCP_AUTO_CONTINUATIONS,
          ...(task.title === undefined ? {} : { label: task.title }),
          modelSelection: target.modelSelection,
          runtimeMode,
          interactionMode,
          ...(readOnlyRole(task.role) ? { workspaceAccess: "read_only" as const } : {}),
          ...(workspaceStrategy === undefined
            ? {}
            : {
                workspaceStrategy,
                workspaceReservationDirectory: yield* reservationDirectory,
              }),
        };
      }).pipe(Effect.mapError((error) => seatFailure(seatIndex, error))),
    );
    const seats = resolvedSeats;
    // A read-only role exempts a shared seat only where its driver enforces read-only access.
    const enforcedReadOnly = yield* Effect.forEach(seats, (seat) =>
      seat.workspaceAccess !== "read_only"
        ? Effect.succeed(false)
        : providerAdapters.get(seat.modelSelection.instanceId).pipe(
            Effect.map(
              (adapter) => resolvedWorkspaceAccess(seat.workspaceAccess, adapter) === "read_only",
            ),
            Effect.orElseSucceed(() => false),
          ),
    );
    const sharedSeats = seats.flatMap((seat, index) =>
      seat.workspaceStrategy === undefined && !enforcedReadOnly[index]
        ? [{ seatIndex: index, ...(seat.label === undefined ? {} : { label: seat.label }) }]
        : [],
    );
    const warnings =
      sharedSeats.length === 0 ? [] : yield* sharedCheckoutWarnings(parent.thread.id, cwd);
    const observations = yield* usageLimitObservations();
    const observedResets = new Map(
      observations.map((observation) => [
        usageLimitObservationKey(observation.providerInstanceId, observation.model),
        observation.limitedUntil,
      ]),
    );
    // Seats are visited in order, so each group sorts by seatIndex and groups by their lowest seat.
    const limitedTargets = new Map<string, LimitedTargetGroup>();
    seats.forEach((seat, seatIndex) => {
      const key = usageLimitObservationKey(
        seat.modelSelection.instanceId,
        seat.modelSelection.model,
      );
      const limitedUntil = observedResets.get(key);
      if (limitedUntil === undefined) return;
      let group = limitedTargets.get(key);
      if (group === undefined) {
        group = {
          instanceId: seat.modelSelection.instanceId,
          model: seat.modelSelection.model,
          limitedUntil,
          seats: [],
        };
        limitedTargets.set(key, group);
      }
      group.seats.push({
        seatIndex,
        ...(seat.label === undefined ? {} : { label: seat.label }),
      });
    });
    for (const {
      instanceId,
      model,
      limitedUntil,
      seats: limitedSeats,
    } of limitedTargets.values()) {
      warnings.push(
        `${formatSeatList(limitedSeats)}: ${usageLimitWarning(instanceId, model, limitedUntil)}`,
      );
    }
    if (maxParallel > 1 && sharedSeats.length > 1) {
      warnings.push(waveSeatsWarning(sharedSeats));
    }
    const worktreeSeats = seats.filter((seat) => seat.workspaceStrategy !== undefined).length;
    if (worktreeSeats > 0) {
      const script = yield* worktreeSetupScript(parent.thread.projectId);
      if (script !== null) {
        warnings.push(waveSetupScriptWarning(script, worktreeSeats, setupScriptSkippedFor(parent)));
      }
    }
    const result = yield* dispatch({
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId,
      ...(input.contextMode === "fork_latest_stable" ? { forkLatestStable: true } : {}),
      seats,
      ...(roster === undefined ? {} : { rosterId: roster.id, rosterName: roster.name }),
      ...(input.title === undefined ? {} : { title: input.title }),
      maxParallel,
      wakePolicy,
    });
    if (result.wave === undefined)
      return yield* failure("orchestration_error", "Wave was not recorded.");
    const wave = yield* withMembers(parent.thread.id, result.wave);
    return warnings.length === 0
      ? wave
      : { ...wave, warnings: [...(wave.warnings ?? []), ...warnings] };
  });

  const delegateTask: OrchestratorMcpServiceShape["delegateTask"] = Effect.fn(
    "OrchestratorMcpService.delegateTask",
  )(function* (callerScope, input) {
    // A task never runs elsewhere, so a foreign environment is refused, never run here.
    if (
      input.target?.environmentId !== undefined &&
      input.target.environmentId !== callerScope.environmentId
    ) {
      return yield* failure(
        "invalid_request",
        "Delegated tasks run only in this environment. Omit target.environmentId.",
      );
    }
    const { scope, parent } = yield* loadThreadCaller(callerScope, "delegate_task");
    if (
      input.target?.projectId !== undefined &&
      input.target.projectId !== parent.thread.projectId
    ) {
      return yield* failure(
        "invalid_request",
        "A delegated task runs in this thread's project. Omit target.projectId.",
      );
    }
    const key = yield* requestKey(input.clientRequestId);
    const commandId = stableCommandId({ scope, requestKey: key, operation: "delegate-task" });
    const isRetryOfAcceptedDelegation =
      input.clientRequestId !== undefined && (yield* threadManagement.hasReceipt(commandId));
    const parentRun =
      ThreadManagementService.latestActiveRun(parent) ??
      (yield* backgroundSubagentRun(scope, parent.thread.id));
    const sessionOwnsRun =
      parentRun !== undefined &&
      parentRun.rootNodeId !== null &&
      parentRun.providerInstanceId === scope.thread.providerInstanceId;
    const delegateFailure = (error: Effect.Error<ReturnType<typeof threadManagement.dispatch>>) => {
      if (error._tag === "ThreadManagementProviderInstanceDisabledError")
        return threadManagementFailure(error);
      const detail =
        error._tag === "OrchestratorCommandPreviouslyRejectedError"
          ? error.detail
          : userFacingDispatchErrorMessage(error);
      return failure(
        detail === wakeGroupAdmissionError ? "invalid_request" : "orchestration_error",
        `Unable to create delegated task: ${detail ?? errorMessage(error)}`,
      );
    };
    const readDelegation = Effect.fnUntraced(function* (
      result: Effect.Success<ReturnType<typeof threadManagement.dispatch>>,
      restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    ) {
      const taskEvent = result.storedEvents.find(
        ({ event }) => event.type === "subagent.updated" && event.payload.origin === "app_owned",
      );
      if (taskEvent?.event.type !== "subagent.updated") {
        return yield* failure(
          "orchestration_error",
          "Delegated task command did not produce a task projection.",
        );
      }
      const task = taskEvent.event.payload;
      if (input.mode !== "wait") return yield* restore(readTask(scope, task.id, false, true));
      // A delegate waiting in its own admission slot for a child queued behind that slot
      // could hold the instance full, so it gets the wake-backed result straight away.
      const childRun = result.storedEvents.find(
        ({ event }) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.threadId === task.childThreadId,
      )?.event;
      const holdsSameInstanceSlot =
        parentRun?.delegatedAdmissionLimit !== undefined &&
        parentRun.providerInstanceId === task.providerInstanceId;
      const queuedBehindSlot =
        holdsSameInstanceSlot &&
        outbox !== undefined &&
        (childRun?.type === "run.created" || childRun?.type === "run.updated") &&
        (yield* outbox
          .awaitsDelegatedAdmission(childRun.payload.id)
          .pipe(Effect.orElseSucceed(() => false)));
      return yield* awaitTask(
        scope,
        task.id,
        key,
        input.timeoutMs,
        task.completionWake === "group_barrier",
        restore,
        queuedBehindSlot,
      );
    });
    if (isRetryOfAcceptedDelegation && (input.wakeGroup !== undefined || !sessionOwnsRun)) {
      const replay = yield* threadManagement
        .replayDelegatedTaskRequest(scope.thread.threadId, commandId)
        .pipe(Effect.mapError(delegateFailure));
      if (replay !== undefined)
        return yield* Effect.uninterruptibleMask((restore) => readDelegation(replay, restore));
    }
    if (!sessionOwnsRun) {
      return yield* failure(
        "parent_not_active",
        "Delegated tasks require an active run owned by this MCP provider session.",
      );
    }
    const providers = yield* loadProviders;
    const digest = isRetryOfAcceptedDelegation
      ? ""
      : yield* parentDigest(parent.thread.id, input.contextMode);
    const brief = taskPrompt(input);
    const cwd = yield* parentWorkspaceCwd(parent);
    const target = yield* resolveTargetRechecking({
      parent,
      target: input.target,
      providers,
      cwd,
      skipProjectEnablementFilter: isRetryOfAcceptedDelegation,
      skipAgentModeRefusal: isRetryOfAcceptedDelegation,
    });
    const runtimeMode = yield* resolveRuntimeMode(
      parent.thread.runtimeMode,
      input.runtimeMode,
      target,
    );
    const interactionMode = yield* resolveInteractionMode(
      parent.thread.interactionMode,
      input.interactionMode,
    );
    const workspaceStrategy =
      input.isolation === "worktree" && !isRetryOfAcceptedDelegation
        ? yield* delegatedWorkspaceStrategy(parent, input)
        : undefined;
    const workspaceReservationDirectory =
      workspaceStrategy === undefined ? undefined : yield* worktreesDirectory;
    const warnings =
      input.isolation === "worktree" || isRetryOfAcceptedDelegation
        ? []
        : yield* sharedCheckoutWarnings(parent.thread.id, cwd);
    if (workspaceStrategy !== undefined) {
      const script = yield* worktreeSetupScript(parent.thread.projectId);
      if (script !== null) {
        warnings.push(taskSetupScriptWarning(script, setupScriptSkippedFor(parent)));
      }
    }
    if (!isRetryOfAcceptedDelegation) {
      const observed = (yield* usageLimitObservations()).find(
        (observation) =>
          observation.providerInstanceId === target.modelSelection.instanceId &&
          observation.model === target.modelSelection.model,
      );
      if (observed !== undefined) {
        warnings.push(
          usageLimitWarning(
            target.modelSelection.instanceId,
            target.modelSelection.model,
            observed.limitedUntil,
          ),
        );
      }
    }
    const parentNodeId = parentRun.rootNodeId;
    const outputSchema = outputSchemaFor(input.role, input.outputSchema);
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // ThreadManagementService.dispatch is the chokepoint for this command
        // type's own enablement check, using the same command id and its
        // receipt-replay exemption, so no separate assert runs here.
        const result = yield* threadManagement
          .dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId,
            parentThreadId: scope.thread.threadId,
            parentRunId: parentRun.id,
            parentNodeId,
            task: digest === "" ? brief : `${brief}\n\nParent conversation digest:\n${digest}`,
            ...(input.contextMode === "fork_latest_stable" ? { forkLatestStable: true } : {}),
            ...(input.wakeGroup === undefined ? {} : { wakeGroup: input.wakeGroup }),
            ...(input.executionTimeoutMs === undefined
              ? {}
              : { executionTimeoutMs: input.executionTimeoutMs }),
            ...(outputSchema === undefined ? {} : { outputSchema }),
            maxAutoContinuations: input.maxAutoContinuations ?? DEFAULT_MCP_AUTO_CONTINUATIONS,
            ...(input.title === undefined ? {} : { title: input.title }),
            modelSelection: target.modelSelection,
            runtimeMode,
            interactionMode,
            ...(readOnlyRole(input.role) ? { workspaceAccess: "read_only" as const } : {}),
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
            ...(workspaceReservationDirectory === undefined
              ? {}
              : { workspaceReservationDirectory }),
            // Async delegations wake the parent on every child terminal; wait
            // delegations deliver through the blocking tool call until `awaitTask`
            // gives up the wait (timeout, cancelled call) and upgrades the wake.
            completionWake:
              input.wakeGroup !== undefined
                ? "group_barrier"
                : input.mode === "wait"
                  ? "settled_only"
                  : "always",
          })
          .pipe(Effect.mapError(delegateFailure));
        const task = yield* readDelegation(result, restore);
        return warnings.length === 0
          ? task
          : { ...task, warnings: [...(task.warnings ?? []), ...warnings] };
      }),
    );
  });

  // Reasons stay tool-neutral in the orchestrator because the cockpit shows them too.
  const resumeFailure = Effect.fnUntraced(function* (
    scope: McpThreadInvocationScope,
    input: OrchestratorMcpTaskResumeInput,
    error: Effect.Error<ReturnType<typeof threadManagement.dispatch>>,
  ): Effect.fn.Return<never, OrchestratorMcpFailure> {
    if (isThreadManagementError(error)) return yield* threadManagementFailure(error);
    const replayed = error._tag === "OrchestratorCommandPreviouslyRejectedError";
    const detail =
      userFacingDispatchErrorMessage(replayed ? error.detail : error) ??
      (replayed ? "The earlier call was refused." : errorMessage(error));
    const message = replayed
      ? `task_resume was refused earlier for this clientRequestId: ${detail} Use a new clientRequestId to try again.`
      : `task_resume refused: ${detail}`;
    const rows = yield* loadTasks(scope.thread.threadId, [input.taskId]).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (rows !== undefined && !rows.some((row) => row.id === input.taskId))
      return yield* failure("task_not_found", message);
    const refused =
      replayed ||
      error._tag === "OrchestratorThreadAboveModeLimitError" ||
      (error._tag === "OrchestratorDispatchError" && typeof error.cause === "string");
    return yield* failure(refused ? "invalid_request" : "orchestration_error", message);
  });

  const resumeTask: OrchestratorMcpServiceShape["resumeTask"] = Effect.fn(
    "OrchestratorMcpService.resumeTask",
  )(function* (callerScope, input) {
    const scope = yield* requireThreadScope(callerScope, "task_resume");
    yield* threadManagement
      .dispatch({
        type: "thread.delegatedTask.resume",
        commandId: stableCommandId({
          scope,
          requestKey: input.clientRequestId,
          operation: `task-resume:${input.taskId}`,
        }),
        threadId: scope.thread.threadId,
        taskId: input.taskId,
        expectedSourceRunId: input.expectedSourceRunId,
        ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      })
      .pipe(Effect.catch((error) => resumeFailure(scope, input, error)));
    return yield* readTask(scope, input.taskId);
  });

  return { delegateTask, delegateWave, resumeTask };
};
