import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";

import type { FocusNeedsYouInput } from "./cockpitStore.ts";
import { findChildAttentionOwner, isLiveShellThread, type ShellState } from "./shellReducer.ts";

type Action = NonNullable<WireOrchestrationV2ThreadShell["pendingOperatorActions"]>[number];

export interface AttentionInboxRow {
  readonly key: string;
  readonly thread: WireOrchestrationV2ThreadShell;
  readonly action: Action | null;
  readonly label: string;
  readonly destination: string;
  readonly focus?: FocusNeedsYouInput;
}

export function deriveAttentionInbox(shell: ShellState): readonly AttentionInboxRow[] {
  const actions = new Map<string, AttentionInboxRow & { readonly action: Action }>();
  const overflow: Array<AttentionInboxRow> = [];
  for (const thread of Object.values(shell.threadsById)) {
    if (!isLiveShellThread(thread)) continue;
    const request = thread.pendingRuntimeRequest;
    const isChild = thread.lineage.relationshipToParent === "subagent";
    const question = request?.kind === "user_input";
    const owner = findChildAttentionOwner(shell.threadsById, thread);
    const keyOf = (action: Action) => JSON.stringify([thread.id, action.kind, action.id]);
    const represented = new Map(
      (thread.pendingOperatorActions ?? []).map((action) => [keyOf(action), action]),
    );
    const count =
      thread.pendingOperatorActionCount ??
      (thread.pendingOperatorActions === undefined && request !== null && !(isChild && question)
        ? 1
        : represented.size);
    if (request !== null && count > represented.size && !(isChild && question)) {
      const primary: Action = {
        id: request.id,
        kind: question ? "question" : "approval",
        summary: question ? "Question awaiting response" : "Approval required",
        createdAt: request.createdAt,
      };
      const key = keyOf(primary);
      if (!represented.has(key)) represented.set(key, primary);
    }
    for (const [key, action] of represented) {
      if (isChild && action.kind === "question") continue;
      const sourceAction = { threadId: thread.id, kind: action.kind };
      const paused = action.kind === "paused_task";
      actions.set(key, {
        key,
        thread,
        action,
        label: action.summary,
        destination: paused ? thread.id : (owner ?? thread.id),
        focus: paused
          ? { pausedSubagentId: action.id, sourceAction }
          : { requestId: action.id, childKey: owner === null ? null : thread.id, sourceAction },
      });
    }

    const remaining = count - represented.size;
    if (remaining > 0) {
      overflow.push({
        key: JSON.stringify([thread.id]),
        thread,
        action: null,
        label: `${remaining} more in this thread`,
        destination: thread.id,
      });
    }
  }

  return [
    ...[...actions.values()].sort(
      (left, right) =>
        Date.parse(left.action.createdAt) - Date.parse(right.action.createdAt) ||
        left.thread.id.localeCompare(right.thread.id) ||
        left.action.kind.localeCompare(right.action.kind) ||
        left.action.id.localeCompare(right.action.id),
    ),
    ...overflow.sort((left, right) => left.thread.id.localeCompare(right.thread.id)),
  ];
}
