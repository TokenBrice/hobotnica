import * as Schema from "effect/Schema";
import type { WorkerAttemptInput, WorkerStartedAttempt } from "./RuntimeWire.ts";

const isProviderTurn = Schema.is(
  Schema.Struct({
    type: Schema.Literal("provider_turn.updated"),
    providerTurn: Schema.Struct({
      id: Schema.String,
      runAttemptId: Schema.NullOr(Schema.String),
      status: Schema.String,
    }),
  }),
);
const isTerminal = Schema.is(
  Schema.Struct({
    type: Schema.Literal("turn.terminal"),
    providerThreadId: Schema.String,
    providerTurnId: Schema.String,
    runOrdinal: Schema.Int,
  }),
);

export const describeWorkerAttempt = ({
  threadId,
  runId,
  attemptId,
  providerTurnOrdinal,
  runtimePolicy: { runtimeMode, interactionMode, cwd, maxRuntimeMode },
}: typeof WorkerAttemptInput.Type): typeof WorkerStartedAttempt.Type => ({
  threadId,
  runId,
  attemptId,
  providerTurnOrdinal,
  runtimePolicy: {
    runtimeMode,
    interactionMode,
    cwd,
    ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
  },
});

export const makeWorkerAttempts = () => {
  const attempts = new Map<
    string,
    {
      readonly metadata: typeof WorkerStartedAttempt.Type;
      readonly runOrdinal: number;
      readonly providerThreadId: string;
      providerTurnId?: string;
      terminalSeq?: number;
    }
  >();
  let acknowledgedThrough = 0;
  const prune = () => {
    for (const [id, attempt] of attempts) {
      if (attempt.terminalSeq !== undefined && attempt.terminalSeq <= acknowledgedThrough)
        attempts.delete(id);
    }
  };

  return {
    size: () => attempts.size,
    record: (input: typeof WorkerAttemptInput.Type, metadata: typeof WorkerStartedAttempt.Type) => {
      attempts.set(input.attemptId, {
        metadata,
        runOrdinal: input.runOrdinal,
        providerThreadId: input.providerThread.id,
      });
    },
    discard: (attemptId: string) => {
      attempts.delete(attemptId);
    },
    describe: () => [...attempts.values()].map(({ metadata }) => metadata),
    journaled: (event: unknown, seq: number) => {
      if (
        isProviderTurn(event) &&
        event.providerTurn.runAttemptId !== null &&
        (event.providerTurn.status === "pending" || event.providerTurn.status === "running")
      ) {
        const attempt = attempts.get(event.providerTurn.runAttemptId);
        if (attempt !== undefined) attempt.providerTurnId = event.providerTurn.id;
      }
      if (!isTerminal(event)) return;
      const matching = [...attempts.values()].filter(
        (attempt) =>
          attempt.providerTurnId === event.providerTurnId ||
          (attempt.providerTurnId === undefined &&
            attempt.providerThreadId === event.providerThreadId &&
            attempt.runOrdinal === event.runOrdinal),
      );
      const attempt =
        matching.find((candidate) => candidate.providerTurnId === event.providerTurnId) ??
        (matching.length === 1 ? matching[0] : undefined);
      if (attempt !== undefined) attempt.terminalSeq = seq;
      prune();
    },
    acknowledge: (seq: number) => {
      acknowledgedThrough = Math.max(acknowledgedThrough, seq);
      prune();
    },
  };
};
