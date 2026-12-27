import {
  type RunId,
  NodeId,
  TurnItemId,
  type OrchestratorMcpFailure,
  type OrchestratorMcpRequestSecretInput,
  type ThreadId,
  DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
  MAX_SECRET_REQUEST_TIMEOUT_MS,
  SECRET_REQUEST_UNSAVED_NOTE,
} from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { isStoredEventStreamOverflow } from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as Metrics from "../../observability/Metrics.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import { errorMessage, failure, stableCommandId, stablePart } from "./access.ts";
import type { makeAccess } from "./access.ts";
import type { OrchestratorMcpServiceShape } from "../OrchestratorMcpService.ts";

const secretWaiterKey = (threadId: ThreadId, runId: RunId, turnItemId: TurnItemId) =>
  JSON.stringify([threadId, runId, turnItemId]);

type SecretAnswer = {
  readonly status: "saved" | "declined" | "cancelled" | "timed_out";
  readonly delivery?: "file" | undefined;
};

const secretFieldsKey = (fields: OrchestratorMcpRequestSecretInput["fields"]) =>
  JSON.stringify(
    fields?.map(({ name, label, placeholder, secret }) => [name, label, placeholder, secret]),
  );

export const makeRequestSecret = Effect.fnUntraced(function* (
  {
    random,
    threadManagement,
  }: {
    readonly random: SecureRandom.SecureRandom["Service"];
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  },
  access: ReturnType<typeof makeAccess>,
) {
  const { loadThreadCaller, requestKey } = access;

  const secretRequests = yield* SecretRequests.SecretRequests;
  const secretWaitScope = yield* Effect.scope;
  const secretWaitLock = yield* Semaphore.make(1);
  const secretWaiters = new Map<
    string,
    {
      readonly nodeId: NodeId;
      readonly fieldsKey: string | undefined;
      readonly delivery: "file" | "secretRef";
      readonly deadline: number;
      readonly done: Deferred.Deferred<SecretAnswer, OrchestratorMcpFailure>;
      watcher?: Fiber.Fiber<void>;
      waiters: number;
      finished: boolean;
    }
  >();

  const requestSecret: OrchestratorMcpServiceShape["requestSecret"] = Effect.fn(
    "OrchestratorMcpService.requestSecret",
  )(function* (scope, input) {
    const { scope: threadScope, parent } = yield* loadThreadCaller(scope, "request_secret");
    const threadId = threadScope.thread.threadId;
    const run = ThreadManagementService.latestActiveRun(parent);
    if (
      run === undefined ||
      run.rootNodeId === null ||
      run.providerInstanceId !== threadScope.thread.providerInstanceId
    ) {
      return yield* failure(
        "parent_not_active",
        "Asking for a secret requires an active run owned by this MCP provider session.",
      );
    }
    if (input.fields !== undefined && input.value !== undefined) {
      return yield* failure("invalid_request", "Leave out `value` when asking for `fields`.");
    }
    const delivery = input.delivery ?? "file";
    // A secret the user already pasted needs no card: it goes straight to a file.
    if (input.value !== undefined) {
      if (input.delivery === "secretRef") {
        return yield* failure(
          "invalid_request",
          'A pasted `value` is saved as a file. Leave out `delivery: "secretRef"`.',
        );
      }
      const file = yield* secretRequests
        .savePasted({
          threadId,
          requestNamespace: scope.requestNamespace,
          requestKey: yield* requestKey(input.clientRequestId),
          value: input.value,
        })
        .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
      yield* Effect.annotateCurrentSpan({ "secret_request.status": "saved_pasted" });
      yield* Metrics.increment(Metrics.secretRequestsTotal, { status: "saved_pasted" });
      return { status: "saved" as const, file };
    }
    const runId = run.id;
    const nodeId = run.rootNodeId;
    const key = `${runId}:${yield* requestKey(input.clientRequestId)}`;
    const turnItemId = TurnItemId.make(
      `turn-item:secret-request:${stablePart(threadId)}:${stablePart(key)}`,
    );
    const record = Effect.fnUntraced(function* (secretStatus: "pending" | "cancelled") {
      // A no-op close for an absent card must not deduplicate a later close after a pending retry.
      const recordKey = secretStatus === "pending" ? key : `${key}:${yield* random.uuidV4()}`;
      return yield* threadManagement
        .dispatch({
          type: "secret_request.record",
          commandId: stableCommandId({
            scope,
            requestKey: recordKey,
            operation: `secret-${secretStatus}`,
          }),
          threadId: threadId,
          runId,
          nodeId,
          turnItemId,
          label: input.label,
          reason: input.reason,
          ...(input.url === undefined ? {} : { url: input.url }),
          ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
          ...(delivery === "file" ? { delivery } : { referenceDelivery: true }),
          ...(input.fields === undefined ? {} : { fields: input.fields }),
          secretStatus,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Could not record the secret request: ${errorMessage(error)}`,
            ),
          ),
        );
    });
    const loadCard = threadManagement
      .getThreadRecords(threadId, ["runs", "turnItems"], {
        runIds: [runId],
        turnItemRunIds: [runId],
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read the secret request.")),
      );
    const cursor = threadManagement
      .getThreadEventSequence(threadId)
      .pipe(
        Effect.mapError(() =>
          failure("orchestration_error", "Unable to read the secret request cursor."),
        ),
      );
    const findCard = (projection: Effect.Success<typeof loadCard>) => {
      const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
      return item?.type === "secret_request" ? item : undefined;
    };
    const answered = (card: ReturnType<typeof findCard>): SecretAnswer | undefined =>
      card !== undefined && card.secretStatus !== "pending"
        ? { status: card.secretStatus, delivery: card.delivery }
        : undefined;
    const closeCard = record("cancelled").pipe(
      Effect.catch(() => Effect.logWarning("Could not close a secret request card", { threadId })),
    );
    const closeAndRead = Effect.fn("OrchestratorMcpService.closeSecretRequest")(function* (
      fallback: "cancelled" | "timed_out",
    ) {
      yield* closeCard;
      const answer = answered(findCard(yield* loadCard));
      return answer?.status === "saved" || answer?.status === "declined"
        ? answer
        : { status: fallback };
    });
    const observe = Effect.fnUntraced(function* () {
      const projection = yield* loadCard;
      const answer = answered(findCard(projection));
      if (answer !== undefined) return answer;
      const current = projection.runs.find((candidate) => candidate.id === runId);
      if (
        current === undefined ||
        current.rootNodeId !== nodeId ||
        ThreadManagementService.isTerminalRunStatus(current.status) ||
        projection.thread.settledOverride === "settled" ||
        projection.thread.archivedAt != null ||
        projection.thread.deletedAt != null
      )
        return yield* closeAndRead("cancelled");
    });
    const watch = Effect.fn("OrchestratorMcpService.watchSecretRequest")(function* (
      initialCursor: number,
    ) {
      let afterSequence = initialCursor;
      while (true) {
        const current = yield* observe();
        if (current !== undefined) return current;
        const events = yield* threadManagement
          .streamStoredEventsFrom({ threadId, afterSequence })
          .pipe(
            Stream.filter(
              ({ event }) =>
                (event.type === "turn-item.updated" &&
                  event.payload.id === turnItemId &&
                  event.payload.type === "secret_request" &&
                  event.payload.secretStatus !== "pending") ||
                (event.type === "run.updated" &&
                  event.payload.id === runId &&
                  (event.payload.rootNodeId !== nodeId ||
                    ThreadManagementService.isTerminalRunStatus(event.payload.status))) ||
                event.type === "thread.metadata-updated" ||
                event.type === "thread.settled" ||
                event.type === "thread.deleted",
            ),
            Stream.mapEffect(() => observe()),
            Stream.filter((answer): answer is SecretAnswer => answer !== undefined),
            Stream.runHead,
            Effect.result,
          );
        if (events._tag === "Success" && Option.isSome(events.success)) return events.success.value;
        if (events._tag === "Success" || !isStoredEventStreamOverflow(events.failure)) {
          return yield* failure("orchestration_error", "Unable to watch the secret request.");
        }
        // A committed cursor before the reread covers updates during overflow recovery.
        afterSequence = yield* cursor;
      }
    });
    const waiterKey = secretWaiterKey(threadId, runId, turnItemId);
    const fieldsKey = secretFieldsKey(input.fields);
    const mismatch = () =>
      failure(
        "invalid_request",
        "This clientRequestId belongs to a different secret request. Use a new clientRequestId.",
      );
    const acquire = secretWaitLock.withPermit(
      Effect.gen(function* () {
        const joined = secretWaiters.get(waiterKey);
        if (joined !== undefined) {
          if (
            joined.nodeId !== nodeId ||
            joined.delivery !== delivery ||
            joined.fieldsKey !== fieldsKey
          ) {
            return yield* mismatch();
          }
          joined.waiters += 1;
          return joined;
        }
        const deadline =
          (yield* Clock.currentTimeMillis) +
          Math.min(
            input.timeoutMs ?? DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
            MAX_SECRET_REQUEST_TIMEOUT_MS,
          );
        const initialCursor = yield* cursor;
        const existing = findCard(yield* loadCard);
        if (
          existing !== undefined &&
          (existing.nodeId !== nodeId ||
            secretFieldsKey(existing.fields) !== fieldsKey ||
            (existing.delivery === "file"
              ? delivery !== "file"
              : existing.referenceDelivery === true
                ? delivery !== "secretRef"
                : input.delivery === "file"))
        ) {
          return yield* mismatch();
        }
        const done = yield* Deferred.make<SecretAnswer, OrchestratorMcpFailure>();
        const entry: NonNullable<ReturnType<typeof secretWaiters.get>> = {
          nodeId,
          fieldsKey,
          delivery,
          deadline,
          done,
          waiters: 1,
          finished: false,
        };
        secretWaiters.set(waiterKey, entry);
        if (existing === undefined) {
          yield* record("pending").pipe(
            Effect.onError(() =>
              closeCard.pipe(Effect.andThen(Effect.sync(() => secretWaiters.delete(waiterKey)))),
            ),
          );
        }
        entry.watcher = yield* Effect.gen(function* () {
          const remaining = Math.max(0, entry.deadline - (yield* Clock.currentTimeMillis));
          const result = yield* watch(initialCursor).pipe(
            Effect.timeoutOption(Duration.millis(remaining)),
          );
          const answer = Option.isSome(result) ? result.value : yield* closeAndRead("timed_out");
          entry.finished = true;
          return answer;
        }).pipe(
          Deferred.into(done),
          Effect.asVoid,
          Effect.interruptible,
          Effect.forkIn(secretWaitScope),
        );
        return entry;
      }),
    );
    const answer = yield* Effect.acquireUseRelease(
      acquire,
      (entry) => Deferred.await(entry.done),
      (entry) =>
        secretWaitLock.withPermit(
          Effect.gen(function* () {
            entry.waiters -= 1;
            if (entry.waiters !== 0) return;
            if (entry.watcher !== undefined) yield* Fiber.interrupt(entry.watcher);
            if (!entry.finished) yield* closeCard;
            secretWaiters.delete(waiterKey);
          }),
        ),
    );
    const { status } = answer;
    yield* Effect.annotateCurrentSpan({ "secret_request.status": status });
    yield* Metrics.increment(Metrics.secretRequestsTotal, { status });
    if (status !== "saved") return { status, note: SECRET_REQUEST_UNSAVED_NOTE[status] };
    if (answer.delivery === "file") {
      const saved = yield* secretRequests
        .saveToFile({ threadId, turnItemId })
        .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
      return { status, ...saved };
    }
    if (input.fields !== undefined) {
      const secretRefs = yield* secretRequests
        .savedRefs({ threadId, turnItemId })
        .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
      return { status, secretRefs };
    }
    const secretRef = yield* secretRequests.savedRef({ threadId, turnItemId });
    if (Option.isNone(secretRef)) {
      return yield* failure(
        "orchestration_error",
        "The user saved the secret, but it could not be read. Ask again with a new clientRequestId.",
      );
    }
    return { status, secretRef: secretRef.value };
  });

  return requestSecret;
});
