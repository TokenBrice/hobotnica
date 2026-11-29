import type {
  WireOrchestrationV2Subagent,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";

export interface DedupedBodySource {
  readonly messageText: (id: string) => string | undefined;
  readonly subagent: (id: string) => WithSubagentBodies | undefined;
}

type SubagentBodies = Pick<WireOrchestrationV2Subagent, "prompt" | "result">;
type WithSubagentBodies = SubagentBodies & {
  readonly promptOmitted?: true;
  readonly resultOmitted?: true;
};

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

export function restoreTurnItemBodies(
  item: WireOrchestrationV2TurnItem,
  source: DedupedBodySource,
): WireOrchestrationV2TurnItem {
  switch (item.type) {
    case "user_message":
    case "assistant_message": {
      const text = item.textOmitted === true ? source.messageText(item.messageId) : undefined;
      if (text === undefined) return item;
      const { textOmitted: _textOmitted, ...rest } = item;
      return { ...rest, text };
    }
    case "subagent":
      return item.promptOmitted === true || item.resultOmitted === true
        ? restoreSubagentBodies(item, source.subagent(item.subagentId))
        : item;
    default:
      return item;
  }
}

function snapshotBodySource(projection: WireOrchestrationV2ThreadProjection): DedupedBodySource {
  let messages: Map<string, string> | undefined;
  let subagents: Map<string, WireOrchestrationV2Subagent> | undefined;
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

export function restoreSnapshotBodies(
  projection: WireOrchestrationV2ThreadProjection,
): WireOrchestrationV2ThreadProjection {
  const source = snapshotBodySource(projection);
  const mapped = new Map<WireOrchestrationV2TurnItem, WireOrchestrationV2TurnItem>();
  let changed = false;
  const once = (item: WireOrchestrationV2TurnItem) => {
    let next = mapped.get(item);
    if (next === undefined) {
      next = restoreTurnItemBodies(item, source);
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
