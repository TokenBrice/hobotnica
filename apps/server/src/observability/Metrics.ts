import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import { dual } from "effect/Function";

import { compactMetricAttributes, outcomeFromExit } from "./Attributes.ts";

export const rpcRequestsTotal = Metric.counter("hobotnica_rpc_requests_total", {
  description: "Total RPC requests handled by the websocket RPC server.",
  incremental: true,
});

export const rpcRequestDuration = Metric.timer("hobotnica_rpc_request_duration", {
  description: "RPC request handling duration.",
});

export const orchestrationCommandsTotal = Metric.counter("hobotnica_orchestration_commands_total", {
  description: "Total orchestration commands dispatched, by outcome.",
  incremental: true,
});

export const orchestrationCommandDuration = Metric.timer(
  "hobotnica_orchestration_command_duration",
  {
    description: "Orchestration command handling duration, excluding thread dispatch lock wait.",
  },
);

export const orchestrationEffectClaimsTotal = Metric.counter(
  "hobotnica_orchestration_effect_claims_total",
  {
    description: "Total completed orchestration effect outbox claim attempts by result.",
    incremental: true,
  },
);

export const orchestrationEffectQueueWait = Metric.timer(
  "hobotnica_orchestration_effect_queue_wait",
  {
    description:
      "Time from an orchestration effect's temporal availability until claim, including same-thread blocking.",
  },
);

// A failed batch (transport errors and 408/429/500/502/503/504 after 3 retries) is dropped with
// every push for the next 60 s, logged only at Debug. Incremental exports it as a monotonic counter.
export const otlpExportAttemptFailuresTotal = Metric.counter(
  "hobotnica_otlp_export_attempt_failures_total",
  {
    description:
      "Failed OTLP export attempts by signal and reason. Retries count too, so a dropped batch counts up to four.",
    incremental: true,
  },
);

export const providerSessionsTotal = Metric.counter("hobotnica_provider_sessions_total", {
  description: "Total provider session lifecycle operations.",
  incremental: true,
});

export const providerTurnsTotal = Metric.counter("hobotnica_provider_turns_total", {
  description: "Total provider turn lifecycle operations.",
  incremental: true,
});

export const providerTurnDuration = Metric.timer("hobotnica_provider_turn_duration", {
  description: "Time for the provider adapter to start a turn, not how long the turn runs.",
});

// OTLP carries the unit, and Prometheus names the series by it: a unitless gauge gains `_ratio`.
export const serverResidentBytes = Metric.gauge("hobotnica_server_resident_bytes", {
  description: "Resident memory of the server process.",
  attributes: { unit: "By" },
});

export const serverHeapUsedBytes = Metric.gauge("hobotnica_server_heap_used_bytes", {
  description: "JavaScript heap in use by the server process.",
  attributes: { unit: "By" },
});

export const serverCpuUtilization = Metric.gauge("hobotnica_server_cpu_utilization", {
  description: "CPU time the server used per second over the last sample; 1 is one full core.",
});

export const serverEventLoopUtilization = Metric.gauge("hobotnica_server_event_loop_utilization", {
  description: "Share of the last sample the server's event loop spent busy.",
});

export const serverEventLoopDelayMax = Metric.gauge("hobotnica_server_event_loop_delay_max", {
  description: "Longest event loop delay over the last sample.",
  attributes: { unit: "ms" },
});

export const runsTotal = Metric.counter("hobotnica_runs_total", {
  description: "Runs that finished, by outcome. A later rollback does not count again.",
  incremental: true,
});

export const runDuration = Metric.timer("hobotnica_run_duration", {
  description: "Wall time of a run, from when it started to its terminal status.",
});

export const runQueueWait = Metric.timer("hobotnica_run_queue_wait", {
  description: "Time a run waited between being requested and starting.",
});

export const gitCommandsTotal = Metric.counter("hobotnica_git_commands_total", {
  description: "Total git commands executed by the server runtime.",
  incremental: true,
});

export const gitCommandDuration = Metric.timer("hobotnica_git_command_duration", {
  description: "Git command execution duration.",
});

export const secretRequestsTotal = Metric.counter("hobotnica_secret_requests_total", {
  description: "Secrets agents asked users for, by how each request ended.",
  incremental: true,
});

export const secretRefsConsumedTotal = Metric.counter("hobotnica_secret_refs_consumed_total", {
  description: "Secret refs tools tried to use, by result.",
  incremental: true,
});

export const voiceSessionsTotal = Metric.counter("hobotnica_voice_sessions_total", {
  description: "Voice capture sessions that settled, by source, dialect, path, and outcome.",
  incremental: true,
});

export const voiceRealtimeFallbacksTotal = Metric.counter(
  "hobotnica_voice_realtime_fallbacks_total",
  {
    description: "Voice sessions that fell back from realtime to batch transcription, by reason.",
    incremental: true,
  },
);

export const voiceCleanupTotal = Metric.counter("hobotnica_voice_cleanup_total", {
  description: "Voice transcript cleanups, by how each one ended.",
  incremental: true,
});

export const voiceFirstPartialDuration = Metric.timer("hobotnica_voice_first_partial_duration", {
  description: "Time from the start of a recording to its first live partial transcript.",
});

export const voiceStopToFinalDuration = Metric.timer("hobotnica_voice_stop_to_final_duration", {
  description: "Time from the end of a recording to its final transcript.",
});

export const voiceBatchDuration = Metric.timer("hobotnica_voice_batch_duration", {
  description: "Batch transcription request duration.",
});

export const voiceCleanupDuration = Metric.timer("hobotnica_voice_cleanup_duration", {
  description: "Voice transcript cleanup duration.",
});

export const metricAttributes = (
  attributes: Readonly<Record<string, unknown>>,
): ReadonlyArray<[string, string]> => Object.entries(compactMetricAttributes(attributes));

export const increment = (
  metric: Metric.Metric<number, unknown>,
  attributes: Readonly<Record<string, unknown>>,
  amount = 1,
) => Metric.update(Metric.withAttributes(metric, metricAttributes(attributes)), amount);

export interface WithMetricsOptions {
  readonly counter?: Metric.Metric<number, unknown>;
  readonly timer?: Metric.Metric<Duration.Duration, unknown>;
  readonly attributes?:
    | Readonly<Record<string, unknown>>
    | (() => Readonly<Record<string, unknown>>);
  readonly outcomeAttributes?: (
    outcome: ReturnType<typeof outcomeFromExit>,
  ) => Readonly<Record<string, unknown>>;
}

const recordMetrics =
  /* Instrumentation must not create its own span for every recorded operation. */
  Effect.fnUntraced(function* (
    options: WithMetricsOptions,
    startedAt: bigint,
    exit: Exit.Exit<unknown, unknown>,
  ) {
    const duration = Duration.nanos((yield* Clock.monotonicTimeNanos) - startedAt);
    const baseAttributes =
      typeof options.attributes === "function" ? options.attributes() : (options.attributes ?? {});

    if (options.timer) {
      yield* Metric.update(
        Metric.withAttributes(options.timer, metricAttributes(baseAttributes)),
        duration,
      );
    }

    if (options.counter) {
      const outcome = outcomeFromExit(exit);
      yield* Metric.update(
        Metric.withAttributes(
          options.counter,
          metricAttributes({
            ...baseAttributes,
            outcome,
            ...(options.outcomeAttributes ? options.outcomeAttributes(outcome) : {}),
          }),
        ),
        1,
      );
    }
  });

// Monotonic timing ignores clock corrections; exit finalizers count interruptions.
const withMetricsImpl = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: WithMetricsOptions,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(Clock.monotonicTimeNanos, (startedAt) =>
    Effect.onExit(effect, (exit) => recordMetrics(options, startedAt, exit)),
  );

export const withMetrics: {
  (
    options: WithMetricsOptions,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(effect: Effect.Effect<A, E, R>, options: WithMetricsOptions): Effect.Effect<A, E, R>;
} = dual(2, withMetricsImpl);

// Shaped as an `Effect.fn` combinator: the command is the instrumented function's argument.
export const withCommandMetrics = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  command: { readonly type: string },
): Effect.Effect<A, E, R> =>
  withMetrics(effect, {
    counter: orchestrationCommandsTotal,
    timer: orchestrationCommandDuration,
    attributes: { commandType: command.type },
  });
