import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  idleThreadProjection,
  liveThreadShell,
  waveFixture,
  waveFixtureReads,
} from "./McpToolAccess.testkit.ts";
import {
  DispatchRejectionReason,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorDispatchError,
} from "../orchestration-v2/orchestrator/errors.ts";
import {
  assertTargetWithinLimits,
  dispatchFailure,
  dispatchRejectionFailure,
  readThread,
} from "./threadAccess.ts";

const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
const claudeCode: McpInvocationContext.McpClientCaller = {
  sessionId: "thread-access",
  label: "Claude Code",
  access: "full-access",
};
const client: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-access"),
  requestNamespace: "client:thread-access",
  thread: undefined,
  client: claudeCode,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const readBare = (
  existing: ReadonlyArray<OrchestrationV2ThreadShell | ThreadId>,
  scope: McpInvocationContext.McpInvocationScope = client,
  threadId: ThreadId = bareId,
) => {
  const shells = existing.map((shell) =>
    typeof shell === "string" ? liveThreadShell(shell) : shell,
  );
  return readThread(threadId).pipe(
    Effect.flip,
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
      }),
    ),
  );
};

it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
  Effect.gen(function* () {
    const error = yield* readBare([ThreadId.make(`mcp:${bareId}`)]);

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(`The thread was not found. Did you mean \`mcp:${bareId}\`?`);
  }),
);

it.effect("reports a missing thread without removed linked-environment tool hints", () =>
  Effect.gen(function* () {
    const error = yield* readBare([], client);

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe("The thread was not found.");

    const peerLink = yield* readBare([], {
      ...client,
      client: { ...claudeCode, linked: true },
    });
    expect(peerLink.message).toBe("The thread was not found.");

    const fencedThread = ThreadId.make("thread:started-by-fenced-link");
    const fenced = yield* readBare(
      [
        {
          ...liveThreadShell(fencedThread),
          linkOrigin: { sessionId: "peer-session", label: "Laptop", access: "auto" },
        },
      ],
      {
        ...client,
        client: undefined,
        thread: {
          threadId: fencedThread,
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      },
    );
    expect(fenced.message).toBe("The thread was not found.");
  }),
);

it.effect("points an unencoded delegated-task id at the encoded thread it belongs to", () =>
  Effect.gen(function* () {
    const commandId = `command:mcp:${bareId}:delegate-task:0e7d2c41-6b9a-4f3e-8d15-a2c4b6e8f019`;
    const encoded = ThreadId.make(`thread:delegated-task:${encodeURIComponent(commandId)}`);
    const error = yield* readBare(
      [encoded],
      client,
      ThreadId.make(`thread:delegated-task:${commandId}`),
    );

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toContain(`\`${encoded}\``);
  }),
);

it.effect("identifies the target and effective caller ceiling when a thread write is refused", () =>
  Effect.gen(function* () {
    for (const [runtimeMode, interactionMode, code] of [
      ["approval-required", "default", "runtime_mode_escalation_denied"],
      ["full-access", "plan", "interaction_mode_escalation_denied"],
      ["approval-required", "plan", "runtime_mode_escalation_denied"],
    ] as const) {
      const target = liveThreadShell(bareId, { runtimeMode: "full-access" });
      const error = yield* assertTargetWithinLimits({ runtimeMode, interactionMode }, target).pipe(
        Effect.flip,
      );

      expect(error.code).toBe(code);
      expect(error.message).toContain(bareId);
      expect(error.message).toContain("full-access/default");
      expect(error.message).toContain(`${runtimeMode}/${interactionMode}`);
      expect(error.message).not.toMatch(/child|parent mode/i);
    }
  }),
);

it.effect("a wave seat's reads miss a sibling as they miss a thread that does not exist", () =>
  Effect.gen(function* () {
    const read = (threadId: ThreadId) =>
      readThread(threadId).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...client,
          client: undefined,
          thread: {
            threadId: waveFixture.caller.id,
            providerSessionId: "provider-session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        }),
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            ...waveFixtureReads,
            getProjectThreadRecords: () =>
              Effect.succeed(idleThreadProjection(waveFixture.dispatcher)),
          }),
        ),
      );
    const missing = yield* read(ThreadId.make("missing")).pipe(Effect.flip);
    expect(missing.code).toBe("thread_not_found");
    for (const hidden of [
      waveFixture.sibling.id,
      waveFixture.siblingFork.id,
      // Its near miss must not name the fork either.
      ThreadId.make("wave-sibling-fork"),
    ]) {
      expect(yield* read(hidden).pipe(Effect.flip), hidden).toEqual(missing);
    }
    yield* read(waveFixture.dispatcher.id);
    yield* read(waveFixture.caller.id);
  }),
);

const REASON_FAILURES = [
  { reason: "invalid", code: "invalid_request", retryable: false },
  { reason: "not_found", code: "invalid_request", retryable: false },
  { reason: "conflict", code: "invalid_request", retryable: true },
  { reason: "busy", code: "invalid_request", retryable: true },
  { reason: undefined, code: "orchestration_error", retryable: undefined },
] as const;

it("covers every dispatch refusal reason", () => {
  expect(REASON_FAILURES.flatMap(({ reason }) => (reason === undefined ? [] : [reason]))).toEqual(
    DispatchRejectionReason.literals,
  );
});

it.each(REASON_FAILURES)(
  "maps a $reason dispatch refusal to $code, retryable $retryable",
  (row) => {
    const error = new OrchestratorDispatchError({
      commandId: CommandId.make("command:refused"),
      commandType: "thread.settle",
      ...(row.reason === undefined ? {} : { reason: row.reason }),
      cause: "Thread thread:a is still running. Stop it first, then settle.",
    });
    for (const failure of [dispatchRejectionFailure(error, "Refused."), dispatchFailure(error)]) {
      expect(failure.code).toBe(row.code);
      expect(failure.retryable).toBe(row.retryable);
      expect(failure.causeTag).toBe("OrchestratorDispatchError");
    }
    const expectedMessage =
      row.reason === "busy" || row.reason === "conflict"
        ? "Thread thread:a is still running. Stop it first, then settle. Use a new clientRequestId when retrying."
        : "Thread thread:a is still running. Stop it first, then settle.";
    expect(dispatchFailure(error).message).toBe(error.cause);
    expect(dispatchFailure(error, { supportsClientRequestId: true }).message).toBe(expectedMessage);
  },
);

it("maps a replayed refusal to a non-retryable invalid request and replayed infrastructure failures to orchestration_error", () => {
  const userRefusal = dispatchRejectionFailure(
    new OrchestratorCommandPreviouslyRejectedError({
      commandId: CommandId.make("command:refused"),
      commandType: "delegated_task.request",
      detail: "Wake group is closed.",
    }),
    "Refused earlier.",
  );
  expect(userRefusal).toMatchObject({ code: "invalid_request", retryable: false });

  for (const detail of [
    "Failed to dispatch orchestration command delegated_task.request (command:refused).",
    "Failed to dispatch orchestration V2 command",
    "   ",
  ]) {
    const infraFailure = dispatchRejectionFailure(
      new OrchestratorCommandPreviouslyRejectedError({
        commandId: CommandId.make("command:refused"),
        commandType: "delegated_task.request",
        detail,
      }),
      "The earlier call failed.",
    );
    expect(infraFailure.code, detail).toBe("orchestration_error");
    expect(infraFailure.retryable, detail).toBeUndefined();
  }
});
