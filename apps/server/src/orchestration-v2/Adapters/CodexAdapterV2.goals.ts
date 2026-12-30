import { emitItemArtifacts } from "@hobotnica/provider-core/server/itemEnvelope";
import type {
  OrchestrationV2ProviderGoal,
  OrchestrationV2GoalCommand,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  ProviderTurnId,
} from "@hobotnica/contracts";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Ref from "effect/Ref";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import type { ActiveCodexTurnContext } from "./CodexAdapterV2.types.ts";
import { getNativeThreadId } from "./CodexAdapterV2.protocol.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

class CodexGoalObjectiveTooLongError extends Schema.TaggedError<CodexGoalObjectiveTooLongError>()(
  "CodexGoalObjectiveTooLongError",
  { length: Schema.Number, limit: Schema.Number },
) {
  override get message() {
    return `The goal objective is ${this.length} characters; Codex supports at most ${this.limit}. Shorten it and send /goal again. The current goal was not changed.`;
  }
}

function validateCodexGoalObjective(objective: string) {
  let length = 0;
  for (const _ of objective) length++;
  return length > CodexSchema.MAX_THREAD_GOAL_OBJECTIVE_CHARS
    ? Effect.fail(
        new CodexGoalObjectiveTooLongError({
          length,
          limit: CodexSchema.MAX_THREAD_GOAL_OBJECTIVE_CHARS,
        }),
      )
    : Effect.void;
}

type CodexThreadGoal = CodexSchema.V2ThreadGoalUpdatedNotification["goal"];

const CODEX_GOAL_STATUSES = {
  active: "active",
  paused: "paused",
  blocked: "blocked",
  usageLimited: "usage_limited",
  budgetLimited: "budget_limited",
  complete: "complete",
} as const satisfies Record<CodexThreadGoal["status"], OrchestrationV2ProviderGoal["status"]>;

export function providerGoalFromCodex(goal: CodexThreadGoal): OrchestrationV2ProviderGoal | null {
  const objective = goal.objective.trim();
  if (objective.length === 0) return null;
  return {
    objective,
    status: CODEX_GOAL_STATUSES[goal.status],
    tokensUsed: Math.max(0, goal.tokensUsed),
    tokenBudget: goal.tokenBudget ?? null,
    timeUsedSeconds: Math.max(0, goal.timeUsedSeconds),
  };
}

function describeCodexGoal(goal: OrchestrationV2ProviderGoal): string {
  return `Goal ${goal.status.replace("_", " ")}: ${goal.objective}`;
}

// Codex starts the next goal turn milliseconds after the last one completes.
export const CODEX_GOAL_CONTINUATION_GRACE = "5 seconds";

export const makeCodexGoals = (ctx: CodexSessionContext) => {
  const { client, adapterOptions } = ctx.adapter;
  const { idAllocator } = adapterOptions;
  const {
    goalHolds,
    goalStops,
    continuedRuns,
    activeTurns,
    goalActivations,
    goalsByNativeThread,
    turnTerminalizationPermit,
    goalsPausedForWake,
    rootProviderThreads,
    goalUpdatesHeld,
  } = ctx.state;
  const { ops } = ctx;

  /** Settles a /goal turn that never reaches Codex. State changes reply through the goal row. */
  const completeGoalCommandTurn = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    reply: string | null,
  ) {
    const now = yield* DateTime.now;
    const nativeId = `goal-command:${turnInput.attemptId}`;
    const context: ActiveCodexTurnContext = {
      input: turnInput,
      projectionAppThread: turnInput.appThread,
      projectionThreadId: turnInput.threadId,
      projectionRunId: turnInput.runId,
      nativeTurnId: nativeId,
      providerThread: turnInput.providerThread,
      providerTurnId: idAllocator.derive.providerTurn({
        driver: CODEX_PROVIDER,
        nativeTurnId: nativeId,
      }),
      providerTurnOrdinal: turnInput.providerTurnOrdinal,
      providerNodeId: turnInput.rootNodeId,
      providerNodeStartedAt: now,
      itemParentNodeId: turnInput.rootNodeId,
      rootNodeId: turnInput.rootNodeId,
      subagent: null,
      startedAt: now,
      itemPositions: new Map(),
      fileChangeKindsByItem: new Map(),
      messagePhases: new Map(),
      asyncMessageIds: new Set(),
      runningCompactionItemIds: new Set(),
      runningWebSearchItems: new Map(),
    };
    const providerTurn = {
      id: context.providerTurnId,
      providerThreadId: turnInput.providerThread.id,
      nodeId: turnInput.rootNodeId,
      runAttemptId: turnInput.attemptId,
      nativeTurnRef: null,
      ordinal: turnInput.providerTurnOrdinal,
      status: "running",
      startedAt: now,
      completedAt: null,
    } satisfies OrchestrationV2ProviderTurn;
    yield* ops.emitProviderEvent({
      type: "provider_turn.updated",
      driver: CODEX_PROVIDER,
      threadId: turnInput.threadId,
      providerTurn,
    });
    yield* ops.rememberRootProviderThread(turnInput.providerThread);
    if (reply !== null) {
      const artifacts = yield* ops.buildAgentMessageArtifacts(
        context,
        { id: nativeId, text: reply },
        true,
      );
      yield* emitItemArtifacts(ops.emitProviderEvent, CODEX_PROVIDER, artifacts);
    }
    yield* ops.emitProviderEvent({
      type: "provider_turn.updated",
      driver: CODEX_PROVIDER,
      threadId: turnInput.threadId,
      providerTurn: { ...providerTurn, status: "completed", completedAt: now },
    });
    yield* ops.emitRootTerminal(context, {
      type: "turn.terminal",
      driver: CODEX_PROVIDER,
      providerThreadId: turnInput.providerThread.id,
      providerTurnId: context.providerTurnId,
      runOrdinal: turnInput.runOrdinal,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
    });
  });

  const heldGoalTurn = (
    providerThread: OrchestrationV2ProviderThread,
    providerTurnId: ProviderTurnId,
  ) => {
    const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
    const hold = nativeThreadId == null ? undefined : goalHolds.get(nativeThreadId);
    return hold?.context.providerTurnId === providerTurnId && nativeThreadId != null
      ? { nativeThreadId, hold }
      : undefined;
  };

  /** Resolve Stop after pausing; Codex can settle or continue to a newer turn while pause is in flight. */
  const resolveGoalStopTarget = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput,
  ) {
    const goalThreadId = turnInput.providerThread.nativeThreadRef?.nativeId;
    if (goalThreadId == null) {
      return { turnInput, goalTurns: [] as ReadonlyArray<ActiveCodexTurnContext> };
    }
    goalStops.set(goalThreadId, (goalStops.get(goalThreadId) ?? 0) + 1);
    return yield* Effect.gen(function* () {
      // The run can settle while the pause is in flight, which drops its record.
      const requestedTurnId = ops.latestRunTurnId(turnInput.providerTurnId);
      const heldBefore = goalHolds.get(goalThreadId)?.context;
      const turnsBefore = [
        ...(continuedRuns.get(requestedTurnId) ?? []),
        ...Array.from((yield* Ref.get(activeTurns)).values()).filter(
          (context) => context.providerTurnId === requestedTurnId,
        ),
        ...(heldBefore?.providerTurnId === requestedTurnId ? [heldBefore] : []),
      ];
      const activation = goalActivations.get(goalThreadId);
      if (activation !== undefined) activation.stopped = true;
      if (goalsByNativeThread.get(goalThreadId)?.status === "active") {
        yield* client.request("thread/goal/set", { threadId: goalThreadId, status: "paused" }).pipe(
          ops.withAppServerDeadline("thread/goal/set"),
          Effect.tap(({ goal }) =>
            Effect.sync(() => goalsByNativeThread.set(goalThreadId, providerGoalFromCodex(goal))),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("orchestration-v2.codex-goal-pause-failed", { cause }),
          ),
        );
      }
      return yield* turnTerminalizationPermit.withPermits(1)(
        Effect.gen(function* () {
          const providerTurnId = ops.latestRunTurnId(turnInput.providerTurnId);
          const hold = goalHolds.get(goalThreadId);
          const held = hold !== undefined && hold.context.providerTurnId === providerTurnId;
          const goalTurns: ReadonlyArray<ActiveCodexTurnContext> = Array.from(
            new Set([
              ...turnsBefore,
              ...(continuedRuns.get(providerTurnId) ?? []),
              ...(held ? [hold.context] : []),
            ]),
          );
          if (!held) return { turnInput: { ...turnInput, providerTurnId }, goalTurns };
          goalHolds.delete(goalThreadId);
          yield* ops.settleGoalHold(hold, "interrupted");
          return {
            turnInput: { ...turnInput, providerTurnId, requestRuntimeRestart: true },
            goalTurns,
          };
        }),
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          const stops = (goalStops.get(goalThreadId) ?? 1) - 1;
          if (stops > 0) goalStops.set(goalThreadId, stops);
          else goalStops.delete(goalThreadId);
        }),
      ),
    );
  });

  /** Starts a turn and then activates its paused goal; Stop cancels activation. */
  const activateGoal = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    threadId: string,
    codexInput: ReturnType<typeof ops.toCodexInput>,
  ) {
    goalsPausedForWake.delete(threadId);
    // Hold fast first turns until activation.
    const activation = { stopped: false };
    goalActivations.set(threadId, activation);
    yield* Effect.gen(function* () {
      yield* ops.applyThreadName(threadId, turnInput.appThread.title);
      yield* ops.startNativeTurn(turnInput, yield* codexInput);
      if (activation.stopped) return;
      const { goal } = yield* client
        .request("thread/goal/set", {
          threadId,
          status: "active",
        })
        .pipe(ops.withAppServerDeadline("thread/goal/set"));
      goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
      if (activation.stopped) {
        const paused = yield* client
          .request("thread/goal/set", {
            threadId,
            status: "paused",
          })
          .pipe(ops.withAppServerDeadline("thread/goal/set"));
        goalsByNativeThread.set(threadId, providerGoalFromCodex(paused.goal));
      }
    }).pipe(
      Effect.ensuring(
        turnTerminalizationPermit.withPermits(1)(
          Effect.gen(function* () {
            if (goalActivations.get(threadId) === activation) {
              goalActivations.delete(threadId);
            }
            if (goalsByNativeThread.get(threadId)?.status !== "active") {
              yield* ops.releaseGoalHold(threadId);
            }
          }),
        ),
      ),
    );
  });

  /**
   * Setting or resuming a goal starts the first goal turn with this run's
   * turn configuration (approvals, sandbox, model, plan mode), since a
   * turn Codex starts on its own reuses the last turn's settings.
   */
  const runGoalCommand = Effect.fn("CodexAdapterV2.runGoalCommand")(
    function* (
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      command: OrchestrationV2GoalCommand,
    ) {
      yield* ops.rejectIfRetired;
      if (command.type === "set") yield* validateCodexGoalObjective(command.objective);
      const threadId = yield* getNativeThreadId(turnInput.providerThread);
      rootProviderThreads.set(threadId, turnInput.providerThread);
      const readGoal = client.request("thread/goal/get", { threadId }).pipe(
        ops.withAppServerDeadline("thread/goal/get"),
        Effect.map((response) =>
          response.goal == null ? null : providerGoalFromCodex(response.goal),
        ),
      );
      const current = yield* readGoal;
      goalsByNativeThread.set(threadId, current);
      if (command.type === "show") {
        return yield* completeGoalCommandTurn(
          turnInput,
          current === null ? "No goal is set." : describeCodexGoal(current),
        );
      }
      goalsPausedForWake.delete(threadId);
      if (command.type === "clear") {
        const { cleared } = yield* client
          .request("thread/goal/clear", { threadId })
          .pipe(ops.withAppServerDeadline("thread/goal/clear"));
        goalsByNativeThread.set(threadId, null);
        return yield* completeGoalCommandTurn(turnInput, cleared ? null : "No goal is set.");
      }
      if (current === null && command.type !== "set") {
        return yield* completeGoalCommandTurn(turnInput, "No goal is set.");
      }
      if (command.type === "pause") {
        const { goal } = yield* client
          .request("thread/goal/set", {
            threadId,
            status: "paused",
          })
          .pipe(ops.withAppServerDeadline("thread/goal/set"));
        goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
        return yield* completeGoalCommandTurn(turnInput, null);
      }
      if (command.type === "set") {
        goalUpdatesHeld.add(threadId);
        if (current !== null) {
          yield* client
            .request("thread/goal/clear", { threadId })
            .pipe(ops.withAppServerDeadline("thread/goal/clear"));
        }
        // Keep paused until our turn starts so Codex cannot start one first.
        const { goal } = yield* client
          .request("thread/goal/set", {
            threadId,
            objective: command.objective,
            status: "paused",
          })
          .pipe(ops.withAppServerDeadline("thread/goal/set"));
        goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
      }
      // A bare objective gets echoed back, and "start this goal" gets a
      // create_goal call that Codex rejects because the goal already exists.
      yield* activateGoal(
        turnInput,
        threadId,
        command.type === "set"
          ? ops.toCodexInput({
              ...turnInput,
              message: {
                ...turnInput.message,
                text: `This thread's goal is already set. Do not call create_goal. Start working on it now: ${command.objective}`,
              },
            })
          : Effect.succeed([]),
      );
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            const threadId = turnInput.providerThread.nativeThreadRef?.nativeId;
            return threadId == null || !goalUpdatesHeld.has(threadId)
              ? Effect.void
              : ops.releaseGoalUpdates(threadId);
          }),
        ),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: CODEX_PROVIDER,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              cause,
            }),
        ),
      ),
  );

  return { heldGoalTurn, resolveGoalStopTarget, activateGoal, runGoalCommand } satisfies Pick<
    CodexOps,
    "heldGoalTurn" | "resolveGoalStopTarget" | "activateGoal" | "runGoalCommand"
  >;
};
