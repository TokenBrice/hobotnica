import type {
  WireOrchestrationV2Subagent,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";

/**
 * For clients that opt in, the server blanks a turn item's body that its record already carries
 * (message text, a subagent's prompt and result) and marks the field. The client
 * copies the value back from the record. Only a body equal to the record's is blanked, so the
 * restore is exact.
 */
export interface DedupedBodySource<
  MessageId extends string = string,
  NodeId extends string = string,
> {
  readonly messageText: (id: MessageId) => string | undefined;
  readonly subagent: (id: NodeId) => WithSubagentBodies | undefined;
}

type SubagentBodies = Pick<WireOrchestrationV2Subagent, "prompt" | "result">;
type WithSubagentBodies = SubagentBodies & {
  readonly promptOmitted?: true;
  readonly resultOmitted?: true;
};

/** For subagent items and for a repeated `subagent.updated`, whose `previous` was sent earlier. */
export function dedupeSubagentBodies<T extends WithSubagentBodies>(
  value: T,
  previous: SubagentBodies | undefined,
): T {
  const prompt = value.prompt !== "" && previous?.prompt === value.prompt;
  const result = value.result !== null && previous?.result === value.result;
  if (!prompt && !result) return value;
  return {
    ...value,
    ...(prompt ? { prompt: "", promptOmitted: true as const } : {}),
    ...(result ? { result: null, resultOmitted: true as const } : {}),
  };
}

/**
 * A marked body whose record is missing, or whose record field is itself still marked, stays
 * blank and marked; the server only blanks bodies it sent, so either means a server bug.
 */
export function restoreSubagentBodies<T extends WithSubagentBodies>(
  value: T,
  previous: WithSubagentBodies | undefined,
): T {
  if (previous === undefined) return value;
  const prompt = value.promptOmitted === true && previous.promptOmitted !== true;
  const result = value.resultOmitted === true && previous.resultOmitted !== true;
  if (!prompt && !result) return value;
  const { promptOmitted, resultOmitted, ...rest } = value;
  // Dropping both optional markers from `T` and keeping the unrestored one leaves a `T`.
  return {
    ...rest,
    ...(prompt ? { prompt: previous.prompt } : promptOmitted === true ? { promptOmitted } : {}),
    ...(result ? { result: previous.result } : resultOmitted === true ? { resultOmitted } : {}),
  } as T;
}

type MessageItem = Extract<
  WireOrchestrationV2TurnItem,
  { type: "user_message" | "assistant_message" }
>;

type TurnItem<MessageId extends string, NodeId extends string> =
  | (Pick<MessageItem, "type" | "text" | "textOmitted"> & { readonly messageId: MessageId })
  | (WithSubagentBodies & { readonly type: "subagent"; readonly subagentId: NodeId })
  | {
      readonly type: Exclude<WireOrchestrationV2TurnItem["type"], MessageItem["type"] | "subagent">;
    };

export function dedupeTurnItemBodies<
  MessageId extends string,
  NodeId extends string,
  Item extends SnapshotItem,
>(item: Item & TurnItem<MessageId, NodeId>, source: DedupedBodySource<MessageId, NodeId>): Item {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return item.text !== "" && source.messageText(item.messageId) === item.text
        ? { ...item, text: "", textOmitted: true }
        : item;
    case "subagent":
      return dedupeSubagentBodies(item, source.subagent(item.subagentId));
    default:
      return item;
  }
}

export function restoreTurnItemBodies<
  MessageId extends string,
  NodeId extends string,
  Item extends SnapshotItem,
>(item: Item & TurnItem<MessageId, NodeId>, source: DedupedBodySource<MessageId, NodeId>): Item {
  switch (item.type) {
    case "user_message":
    case "assistant_message": {
      const text = item.textOmitted === true ? source.messageText(item.messageId) : undefined;
      if (text === undefined) return item;
      const { textOmitted: _textOmitted, ...rest } = item;
      return { ...rest, text } as Item;
    }
    case "subagent":
      return item.promptOmitted === true || item.resultOmitted === true
        ? restoreSubagentBodies(item, source.subagent(item.subagentId))
        : item;
    default:
      return item;
  }
}

type SnapshotItem = TurnItem<string, string>;

interface SnapshotBodies {
  readonly thread: { readonly id: string };
  readonly messages: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  readonly subagents: ReadonlyArray<WithSubagentBodies & { readonly id: string }>;
  readonly turnItems: ReadonlyArray<SnapshotItem>;
  readonly visibleTurnItems: ReadonlyArray<{
    readonly visibility: string;
    readonly sourceThreadId: string;
    readonly item: SnapshotItem;
  }>;
}

/** Builds each index on first lookup, so a snapshot without marked items builds none. */
function snapshotBodySource(projection: SnapshotBodies): DedupedBodySource {
  let messages: Map<string, string> | undefined;
  let subagents: Map<string, WithSubagentBodies> | undefined;
  return {
    messageText: (id) =>
      (messages ??= new Map(projection.messages.map((message) => [message.id, message.text]))).get(
        id,
      ),
    subagent: (id) =>
      (subagents ??= new Map(projection.subagents.map((subagent) => [subagent.id, subagent]))).get(
        id,
      ),
  };
}

/**
 * Inherited rows belong to another thread, whose records this projection lacks. Maps each item
 * once, so an item shared by `visibleTurnItems` and `turnItems` stays one object.
 */
function mapLocalTurnItems<Projection extends SnapshotBodies>(
  projection: Projection,
  map: (item: SnapshotItem) => SnapshotItem,
): Projection {
  const mapped = new Map<SnapshotItem, SnapshotItem>();
  let changed = false;
  const once = (item: SnapshotItem) => {
    let next = mapped.get(item);
    if (next === undefined) {
      next = map(item);
      mapped.set(item, next);
      changed ||= next !== item;
    }
    return next;
  };
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    if (row.visibility !== "local" && row.sourceThreadId !== projection.thread.id) return row;
    const item = once(row.item);
    return item === row.item ? row : { ...row, item };
  });
  const turnItems = projection.turnItems.map(once);
  return changed ? { ...projection, visibleTurnItems, turnItems } : projection;
}

export function dedupeSnapshotBodies<Projection extends SnapshotBodies>(
  projection: Projection,
): Projection {
  const source = snapshotBodySource(projection);
  return mapLocalTurnItems(projection, (item) => dedupeTurnItemBodies(item, source));
}

/** Call on every decoded snapshot before reducers or caches see it. */
export function restoreSnapshotBodies<Projection extends SnapshotBodies>(
  projection: Projection,
): Projection {
  const source = snapshotBodySource(projection);
  return mapLocalTurnItems(projection, (item) => restoreTurnItemBodies(item, source));
}
