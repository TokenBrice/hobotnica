import type { ProviderRollbackBoundary } from "@hobotnica/provider-core/server/ProviderAdapter";
import type * as CodexSchema from "effect-codex-app-server/schema";
import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as Effect from "effect/Effect";

export const revertCodexThread = Effect.fn("revertCodexThread")(function* (
  client: Pick<CodexClient.CodexAppServerClient["Service"], "request">,
  threadId: string,
  numTurns: number,
) {
  let remaining = numTurns;
  let beforeTurnId: string | undefined;
  let cursor: string | null = null;
  const visited = new Set<string | null>();
  while (remaining > 0) {
    if (visited.has(cursor)) {
      return yield* CodexErrors.CodexAppServerRequestError.internalError(
        "Thread history pagination repeated a cursor.",
        undefined,
        { method: "thread/turns/list", operation: "decode-payload" },
      );
    }
    visited.add(cursor);
    const page: CodexSchema.V2ThreadTurnsListResponse = yield* client.request("thread/turns/list", {
      threadId,
      cursor,
      limit: Math.min(remaining, 100),
      sortDirection: "desc",
      itemsView: "summary",
    });
    for (const turn of page.data) {
      beforeTurnId = turn.id;
      if (--remaining === 0) break;
    }
    cursor = page.nextCursor ?? null;
    if (cursor === null) break;
  }
  return beforeTurnId === undefined
    ? yield* client.request("thread/read", { threadId, includeTurns: false })
    : yield* client.request("thread/revert", { threadId, beforeTurnId });
});

export const codexTurnHistory = Effect.fn("codexTurnHistory")(function* (
  client: Pick<CodexClient.CodexAppServerClient["Service"], "request">,
  threadId: string,
) {
  const turns: string[] = [];
  let cursor: string | null = null;
  const visited = new Set<string | null>();
  do {
    if (visited.has(cursor) || visited.size >= 1_000) {
      return yield* CodexErrors.CodexAppServerRequestError.internalError(
        "Could not verify the complete native turn history.",
        undefined,
        { method: "thread/turns/list", operation: "decode-payload" },
      );
    }
    visited.add(cursor);
    const page: CodexSchema.V2ThreadTurnsListResponse = yield* client.request("thread/turns/list", {
      threadId,
      cursor,
      limit: 100,
      sortDirection: "asc",
      itemsView: "summary",
    });
    if (page.data.some((turn) => turn.status === "inProgress")) {
      return yield* CodexErrors.CodexAppServerRequestError.internalError(
        "The native thread has an active turn.",
        undefined,
        { method: "thread/turns/list", operation: "decode-payload" },
      );
    }
    turns.push(...page.data.map((turn) => turn.id));
    cursor = page.nextCursor ?? null;
  } while (cursor !== null);
  return turns;
});

export const applyCodexRollback = Effect.fn("applyCodexRollback")(function* (
  client: Pick<CodexClient.CodexAppServerClient["Service"], "request">,
  boundary: Pick<
    ProviderRollbackBoundary,
    | "nativeThreadId"
    | "firstRemovedTurn"
    | "originalTurns"
    | "expectedRetainedHead"
    | "originalHead"
  >,
) {
  const { nativeThreadId: threadId, firstRemovedTurn, originalTurns: original } = boundary;
  const cut = original?.indexOf(firstRemovedTurn) ?? -1;
  const fail = (message: string) =>
    CodexErrors.CodexAppServerRequestError.internalError(message, undefined, {
      method: "thread/revert",
      operation: "decode-payload",
    });
  if (
    original === undefined ||
    cut < 0 ||
    original.at(-1) !== boundary.originalHead ||
    (cut === 0 ? null : original[cut - 1]) !== boundary.expectedRetainedHead
  ) {
    return yield* fail("The saved Codex rollback boundary is invalid.");
  }
  const retained = original.slice(0, cut);
  const same = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
    a.length === b.length && a.every((id, index) => id === b[index]);
  const history = yield* codexTurnHistory(client, threadId);
  if (same(history, retained)) {
    return yield* client.request("thread/read", { threadId, includeTurns: false });
  }
  if (!same(history, original))
    return yield* fail("Codex history diverged from the saved rollback boundary.");
  const reverted = yield* Effect.result(
    client.request("thread/revert", { threadId, beforeTurnId: firstRemovedTurn }),
  );
  if (!same(yield* codexTurnHistory(client, threadId), retained)) {
    return yield* fail("Could not verify the retained Codex history after rollback.");
  }
  return reverted._tag === "Success"
    ? reverted.success
    : yield* client.request("thread/read", { threadId, includeTurns: false });
});
