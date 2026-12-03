import { ContextTransferId, EventId, type ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";

import * as EventSink from "../EventSink.ts";
import * as ProjectionStore from "../ProjectionStore.ts";

/**
 * Nothing opens side chats any more; this stores a thread the way an older side chat was stored.
 * Given a parent, it also records the fork from it, as a side chat of a run-less thread had.
 */
export const markHistoricalSideChat = Effect.fn("HistoricalSideChat.mark")(function* (
  threadId: ThreadId,
  parentThreadId?: ThreadId,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const thread = yield* projections.getThread(threadId);
  const parent =
    parentThreadId === undefined ? undefined : yield* projections.getThread(parentThreadId);
  const lineage =
    parent === undefined
      ? thread.lineage
      : {
          parentThreadId: parent.id,
          relationshipToParent: "fork" as const,
          rootThreadId: parent.lineage.rootThreadId,
        };
  const at = {
    threadId,
    providerInstanceId: thread.providerInstanceId,
    occurredAt: thread.updatedAt,
  };
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        ...at,
        id: EventId.make(`event:historical-side-chat:${threadId}`),
        type: "thread.metadata-updated",
        payload: { ...thread, lineage: { ...lineage, sideChat: true } },
      },
      ...(parent === undefined
        ? []
        : [
            {
              ...at,
              id: EventId.make(`event:historical-side-chat-fork:${threadId}`),
              type: "context-transfer.created" as const,
              payload: {
                id: ContextTransferId.make(`historical-side-chat-fork:${threadId}`),
                type: "fork" as const,
                sourceThreadId: parent.id,
                targetThreadId: threadId,
                sourcePoint: { threadId: parent.id },
                basePoint: null,
                sourceProviderInstanceId: parent.providerInstanceId,
                targetProviderInstanceId: thread.providerInstanceId,
                targetRunId: null,
                status: "pending" as const,
                resolution: null,
                createdBy: "user" as const,
                error: null,
                createdAt: thread.createdAt,
                updatedAt: thread.updatedAt,
                consumedAt: null,
              },
            },
          ]),
    ],
  });
});
