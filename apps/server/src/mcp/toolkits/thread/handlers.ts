import { stableStringify } from "@hobotnica/shared/relaySigning";
import {
  CommandId,
  OrchestrationThreadSearchCursor,
  type RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type RunId,
  OrchestratorMcpFailure,
  type OrchestrationV2Command,
  type ProviderUserInputAnswers,
} from "@hobotnica/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import { listedThreadStatus } from "../../orchestrator/resultFormat.ts";
import * as Effect from "effect/Effect";
import { modelSelectionCommandType } from "@hobotnica/shared/model";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  dispatchFailure,
  dispatchRejectionFailure,
  isSiblingWaveNotice,
  newCommandId,
  readCaller,
  readThread,
  siblingSeats,
  unavailable,
  WAVE_NOTICE_MESSAGE_PREFIX,
} from "../../threadAccess.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import {
  INVALID_USER_INPUT_ANSWERS_MESSAGE,
  normalizeUserInputAnswers,
} from "../../../orchestration-v2/orchestrator/helpers.ts";
import { questionAnswerProblem } from "../../../orchestration-v2/orchestrator/threadCommands.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { ThreadToolkit } from "./tools.ts";

const decodeQuotedQuestionId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

const unquotedQuestionId = (key: string, questionIds: ReadonlySet<string>) => {
  if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) return undefined;
  const parsed = Option.getOrUndefined(decodeQuotedQuestionId(key));
  return [parsed, key.slice(1, -1)].find((id) => id !== undefined && questionIds.has(id));
};

/**
 * Some harnesses (Antigravity/Gemini) wrap answer keys that are not identifiers in literal quotes.
 * Unquote a key only when it is no question ID itself and it alone names one.
 */
export const normalizeAnswerKeys = (
  answers: ProviderUserInputAnswers,
  questionIds: ReadonlySet<string>,
): ProviderUserInputAnswers => {
  const unquoted = new Map<string, string>();
  const claims = new Map<string, number>();
  for (const key of Object.keys(answers)) {
    if (questionIds.has(key)) continue;
    const id = unquotedQuestionId(key, questionIds);
    if (id === undefined || Object.hasOwn(answers, id)) continue;
    unquoted.set(key, id);
    claims.set(id, (claims.get(id) ?? 0) + 1);
  }
  return Object.fromEntries(
    Object.entries(answers).map(([key, value]) => {
      const id = unquoted.get(key);
      return [id !== undefined && claims.get(id) === 1 ? id : key, value];
    }),
  );
};

// A retry replays the active turn's receipt. A different value must reach the dispatch lock.
const outputCommandId = Effect.fnUntraced(function* (
  threadId: ThreadId,
  activeRunId: RunId | null,
  json: string,
) {
  if (activeRunId === null) return yield* newCommandId();
  const canonical = Result.try(() => stableStringify([threadId, activeRunId, JSON.parse(json)]));
  if (Result.isFailure(canonical)) return yield* newCommandId();
  const bytes = new TextEncoder().encode(canonical.success);
  const digest = yield* Digest.Digest.use((crypto) => crypto.digestHex(Digest.sha256, bytes)).pipe(
    Effect.provide(Digest.layerWebCrypto),
  );
  return CommandId.make(`mcp:output:${digest}`);
});

/** Slices up to `limit` Unicode code points starting at `offset` without materializing the full string. */
function sliceCodePoints(
  text: string,
  offset: number,
  limit: number,
): {
  readonly text: string;
  readonly truncated: boolean;
} {
  let codePointIndex = 0;
  let startUnit = text.length;
  let endUnit = text.length;
  let truncated = false;
  const endCodePoint = offset + limit;
  for (let i = 0; i < text.length;) {
    const code = text.codePointAt(i)!;
    const step = code > 0xffff ? 2 : 1;
    if (codePointIndex === offset) startUnit = i;
    if (codePointIndex === endCodePoint) {
      endUnit = i;
      truncated = true;
      break;
    }
    codePointIndex += 1;
    i += step;
  }
  return {
    text: startUnit < endUnit ? text.slice(startUnit, endUnit) : "",
    truncated,
  };
}

function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
  offset = 0,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  const { text, truncated } = sliceCodePoints(message.text, offset, limit);
  return {
    queuedRunId: run.id,
    text,
    truncated,
    attachmentCount: message.attachments.length,
    queueHeld: run.queueHeld ?? false,
    drainHeld: run.drainHeld ?? false,
  };
}

const QUEUE_READ_CHARS = 16_000;
const QUEUE_LIST_MAX_BYTES = 32_000;

function readQueueEntry(
  projection: Parameters<typeof queueEntry>[0],
  runId: RunId,
  textOffset: number,
) {
  const entry = queueEntry(projection, runId, QUEUE_READ_CHARS, textOffset);
  return entry?.truncated === true
    ? { ...entry, nextTextOffset: textOffset + QUEUE_READ_CHARS }
    : entry;
}

const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId);
  const { thread } = context.projection;
  const { request, item } = yield* context.threads
    .getRuntimeResponseContext({
      threadId: thread.id,
      projectId: thread.projectId,
      requestId: input.requestId,
    })
    .pipe(
      Effect.mapError((error) =>
        error._tag === "ThreadManagementThreadNotFoundError"
          ? new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The thread was not found.",
            })
          : unavailable(),
      ),
    );
  if (request?.kind !== "user_input" || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const writesThread = <
  P extends { readonly threadId?: ThreadId | undefined },
  A,
  E,
  R,
  const O extends McpToolAccess.AccessOptions | undefined = undefined,
>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: O,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle, options);

const cursorJson = Schema.fromJsonString(OrchestrationThreadSearchCursor);
const decodeCursor = Schema.decodeUnknownEffect(cursorJson);
const encodeCursor = Schema.encodeSync(cursorJson);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  hobotnica_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller, scope, threads } = yield* readCaller();
      const search = yield* ThreadSearch.ThreadSearch;
      const extended = input.scope !== undefined && input.scope !== "messages";
      if (extended && scope.thread === undefined && scope.verifiedOwner !== true) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Extended search requires a thread or owner credential.",
        });
      }
      const { cursor, ...request } = input;
      const options = {
        ...request,
        ...(cursor === undefined
          ? {}
          : {
              cursor: yield* Effect.fromResult(Base64Url.decodeString(cursor)).pipe(
                Effect.flatMap(decodeCursor),
                Effect.mapError(
                  () =>
                    new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "Invalid search cursor.",
                    }),
                ),
              ),
            }),
        projectId: input.projectId ?? caller?.projectId,
        includeAsyncAnswers: true,
      };
      // Extended search already stays inside the caller's own thread and its descendants.
      const siblings = yield* siblingSeats(threads, extended ? undefined : caller);
      const result = yield* (
        input.scope === undefined || input.scope === "messages"
          ? search.searchThreads({
              ...options,
              ...(siblings.exist
                ? {
                    hidden: {
                      threadIds: [...siblings.threadIds],
                      messagePrefixes: [...siblings.waveIds].map(
                        (waveId) => `${WAVE_NOTICE_MESSAGE_PREFIX}${waveId}:`,
                      ),
                    },
                  }
                : {}),
            })
          : search.searchExtended({
              ...options,
              scope: input.scope,
              callerThreadId: scope.thread?.threadId ?? null,
              environmentId: scope.environmentId,
            })
      ).pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        ...(result.nextCursor
          ? { incomplete: true, nextCursor: Base64Url.encode(encodeCursor(result.nextCursor)) }
          : {}),
        ...("backfillIncomplete" in result
          ? { backfillIncomplete: result.backfillIncomplete }
          : {}),
        matches: (yield* Effect.forEach(
          result.matches,
          Effect.fnUntraced(function* (match) {
            if (match.source === "activity" || match.source === "subagent") return match;
            return yield* threads.getThreadShell(match.threadId).pipe(
              Effect.map((shell) =>
                shell === null || shell.deletedAt !== null
                  ? null
                  : {
                      ...match,
                      branch: shell.branch,
                      status: listedThreadStatus(shell),
                      settled: shell.settledOverride === "settled",
                      updatedAt: DateTime.formatIso(shell.updatedAt),
                      link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
                    },
              ),
              Effect.mapError(unavailable),
            );
          }),
          { concurrency: 4 },
        )).filter((match) => match !== null),
      };
    }),
  ),
  hobotnica_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads(
      (input) =>
        Effect.gen(function* () {
          const { projection, siblings } = yield* readThread(input.threadId, ["contextTransfers"]);
          const visible = siblings.exist
            ? yield* Effect.filter(projection.contextTransfers, (transfer) =>
                Effect.gen(function* () {
                  if (yield* siblings.isSiblingThreadId(transfer.sourceThreadId)) return false;
                  if (yield* siblings.isSiblingThreadId(transfer.targetThreadId)) return false;
                  return true;
                }),
              )
            : projection.contextTransfers;
          return {
            transfers: visible.map(({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            })),
          };
        }),
      { allowSubagents: false },
    ),
    writesThread(
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(input.title === undefined ? {} : { title: input.title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
      { allowSubagents: false },
    ),
  ),
  hobotnica_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined,
    McpToolAccess.reads(
      (input) =>
        Effect.gen(function* () {
          const {
            projection: { thread },
          } = yield* readThread(input.threadId);
          return {
            threadId: thread.id,
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
          };
        }),
      { allowSubagents: false },
    ),
    writesThread(
      (input) =>
        Effect.gen(function* () {
          const modelSelection = yield* required(input.modelSelection, "modelSelection");
          const {
            threads,
            projection: { thread },
          } = yield* readThread(input.threadId);
          const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
          yield* refuseAgentModePick({
            callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
            picked: modelSelection.options,
            descriptors: providerOptionDescriptors(
              providers.find((provider) => provider.instanceId === modelSelection.instanceId),
            ),
            held:
              thread.modelSelection.instanceId === modelSelection.instanceId
                ? thread.modelSelection.options
                : undefined,
          });
          const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
          const result = yield* threads
            .dispatch({
              type,
              threadId: thread.id,
              commandId: yield* newCommandId(),
              modelSelection,
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence };
        }),
      { allowSubagents: false },
    ),
  ),
  hobotnica_pending_request: McpToolAccess.either(
    (input) => input.action !== "respond",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "list") {
          const { projection, threads } = yield* readThread(input.threadId, ["runtimeRequests"], {
            runtimeRequestStatuses: ["pending"],
          });
          const requestIds = projection.runtimeRequests
            .filter((request) => request.kind === "user_input" && request.status === "pending")
            .map((request) => request.id);
          if (!input.includeQuestions) return { requestIds };
          if (requestIds.length === 0) return { requestIds, requests: [] };
          const { turnItems } = yield* threads
            .getProjectThreadRecords(
              { projectId: projection.thread.projectId, threadId: projection.thread.id },
              ["turnItems"],
              { turnItemTypes: ["user_input_request"], turnItemRequestIds: requestIds },
            )
            .pipe(Effect.mapError(unavailable));
          return {
            requestIds,
            requests: turnItems.flatMap((item) =>
              item.type === "user_input_request"
                ? [{ requestId: item.requestId, questions: item.questions }]
                : [],
            ),
          };
        }
        const requestId = yield* required(input.requestId, "requestId");
        const { item } = yield* readQuestion({ threadId: input.threadId, requestId });
        return { requestId, questions: item.questions };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const requestId = yield* required(input.requestId, "requestId");
        const rawAnswers = yield* required(input.answers, "answers");
        const { threads, projection, item, request } = yield* readQuestion({
          threadId: input.threadId,
          requestId,
        });
        const decoded = yield* normalizeUserInputAnswers(rawAnswers).pipe(
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: INVALID_USER_INPUT_ANSWERS_MESSAGE,
              }),
          ),
        );
        const answers = normalizeAnswerKeys(decoded, new Set(item.questions.map(({ id }) => id)));
        const problem = questionAnswerProblem(
          item.questions,
          answers,
          request.responseCapability.type,
        );
        if (problem !== undefined)
          return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: problem });
        const result = yield* threads
          .dispatch({
            type: "runtime-request.respond",
            threadId: projection.thread.id,
            commandId: yield* newCommandId(),
            requestId,
            answers,
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  hobotnica_submit_output: McpToolAccess.reportsAsCaller((input) =>
    Effect.gen(function* () {
      const { caller, threads } = yield* readCaller();
      if (caller === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: caller.id,
          commandId: yield* outputCommandId(caller.id, caller.activeRunId, input.json),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message: rejectionText(error),
                })
              : error._tag === "OrchestratorCommandPreviouslyRejectedError"
                ? dispatchRejectionFailure(error, error.detail, false)
                : error._tag === "OrchestratorDispatchError" && error.reason === "invalid"
                  ? dispatchFailure(error)
                  : unavailable(),
          ),
        );
    }),
  ),
  hobotnica_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads(
      (input) =>
        Effect.gen(function* () {
          const {
            threads,
            projection: queued,
            siblings,
          } = yield* readThread(input.threadId, ["runs"], {
            runStatuses: ["queued"],
          });
          const visibleRuns = siblings.exist
            ? queued.runs.filter((run) => !isSiblingWaveNotice(siblings, run.userMessageId))
            : queued.runs;
          if (input.action === "read") {
            const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
            const targetRun = visibleRuns.find(
              (run) => run.id === queuedRunId && run.status === "queued",
            );
            if (targetRun === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "The queued message was not found.",
              });
            }
            const messages = yield* threads
              .getMessagesById(queued.thread.id, [targetRun.userMessageId])
              .pipe(Effect.mapError(unavailable));
            return (
              readQueueEntry(
                { runs: [targetRun], messages: [...messages.values()] },
                queuedRunId,
                input.textOffset ?? 0,
              ) ??
              (yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "The queued message was not found.",
              }))
            );
          }
          const messages = yield* threads
            .getMessagesById(
              queued.thread.id,
              visibleRuns.map((run) => run.userMessageId),
            )
            .pipe(Effect.mapError(unavailable));
          const projection = { runs: visibleRuns, messages: [...messages.values()] };
          const orderedRuns = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          const pageRuns = orderedRuns.slice(cursor, end);
          const items: Array<NonNullable<ReturnType<typeof queueEntry>>> = [];
          let usedBytes = 0;
          let consumed = 0;
          for (const run of pageRuns) {
            const entry = queueEntry(projection, run.id, 1000);
            if (entry === undefined) {
              consumed += 1;
              continue;
            }
            // @effect-diagnostics-next-line globalJsonInEffect:off -- measure UTF-8 byte budget for a bounded JSON page
            const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
            if (items.length > 0 && usedBytes + entryBytes > QUEUE_LIST_MAX_BYTES) break;
            items.push(entry);
            usedBytes += entryBytes;
            consumed += 1;
          }
          const nextIndex = cursor + consumed;
          return {
            items,
            nextCursor: nextIndex < orderedRuns.length ? nextIndex : null,
          };
        }),
      { allowSubagents: false },
    ),
    writesThread(
      (input) =>
        Effect.gen(function* () {
          const runId = yield* required(input.queuedRunId, "queuedRunId");
          switch (input.action) {
            case "edit": {
              const text = yield* required(input.text, "text");
              const { threads, projection } = yield* readThread(input.threadId);
              // An agent must not turn a person's queued message into a provider sign-out.
              const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
                type: "queued-run.edit",
                commandId: yield* newCommandId(),
                threadId: projection.thread.id,
                runId,
                text,
              }).pipe(
                Effect.mapError((error) =>
                  error._tag === "EnvironmentAuthorizationError"
                    ? new OrchestratorMcpFailure({
                        code: "invalid_request",
                        message: "A queued message cannot be edited into a provider sign-out.",
                      })
                    : dispatchFailure(error),
                ),
              );
              const result = yield* threads
                .dispatch(command)
                .pipe(Effect.mapError(dispatchFailure));
              return { sequence: result.sequence };
            }
            case "reorder": {
              const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
              return yield* dispatch(input.threadId, (common) => ({
                ...common,
                type: "queued-run.reorder",
                runId,
                beforeRunId,
              }));
            }
            case "promote_to_steer": {
              const { threads, projection } = yield* readThread(input.threadId, ["runs"]);
              const targetRunId = yield* required(
                input.targetRunId ?? ThreadManagement.latestActiveRun(projection)?.id,
                "targetRunId",
              );
              const result = yield* threads
                .dispatch({
                  commandId: yield* newCommandId(),
                  threadId: projection.thread.id,
                  type: "queued-message.promote-to-steer",
                  queuedRunId: runId,
                  targetRunId,
                })
                .pipe(Effect.mapError(dispatchFailure));
              return { sequence: result.sequence };
            }
            default:
              return yield* dispatch(input.threadId, (common) => ({
                ...common,
                type: "queued-run.cancel",
                runId,
              }));
          }
        }),
      { allowSubagents: false },
    ),
  ),
  hobotnica_thread_organize: writesThread(
    (input) =>
      Effect.gen(function* () {
        const { threads, projection, caller } = yield* readThread(input.threadId);
        const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
        if (input.action === "settle") {
          return yield* threads
            .settleThread({ ...common, byOwnAgent: caller?.id === projection.thread.id })
            .pipe(Effect.mapError(dispatchFailure));
        }
        const command: OrchestrationV2Command =
          input.action === "unsettle"
            ? { ...common, type: "thread.unsettle", reason: "user" }
            : { ...common, type: "thread.mark-unread" };
        const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    { allowSubagents: false },
  ),
});
