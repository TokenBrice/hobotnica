import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";

import { getT, type Translator } from "../i18n/index.ts";
import { hasBlockingModal } from "./cockpitHelpers.ts";
import type { CockpitStoreState, FocusNeedsYouInput } from "./cockpitStore.ts";
import { hasPausedDelegatedTask, type FleetAgentEntry } from "./fleetReducer.ts";
import { findChildAttentionOwner, isLiveShellThread, type ShellState } from "./shellReducer.ts";
import { hasPendingOperatorActions } from "./threadSync.ts";

type Action = NonNullable<WireOrchestrationV2ThreadShell["pendingOperatorActions"]>[number];

export interface AttentionInboxRow {
  readonly key: string;
  readonly thread: WireOrchestrationV2ThreadShell;
  readonly action: Action | null;
  readonly label: string;
  readonly destination: string;
  readonly focus?: FocusNeedsYouInput;
}

/** Pass the caller's `useT("approvals")` so a memoized inbox relabels when the language changes. */
export function deriveAttentionInbox(
  shell: ShellState,
  t: Translator = getT("approvals"),
): readonly AttentionInboxRow[] {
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
    let primary: Action | null = null;
    if (request !== null && count > represented.size && !(isChild && question)) {
      primary = {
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
        label:
          action === primary
            ? t(question ? "Question awaiting response" : "Approval required")
            : action.summary,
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
        label: t("{count} more in this thread", { count: remaining }),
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

export function resolveThreadAttention(
  shell: ShellState,
  threadId: string,
  badge: "approval" | "input" | "paused",
) {
  const rows = deriveAttentionInbox(shell).filter(
    (row) =>
      row.thread.id === threadId ||
      findChildAttentionOwner(shell.threadsById, row.thread) === threadId,
  );
  return (
    rows.find(({ action }) => {
      if (badge === "approval") return action?.kind === "approval" || action?.kind === "secret";
      return action?.kind === (badge === "paused" ? "paused_task" : "question");
    }) ?? rows[0]
  );
}

function resolveFleetAttention(
  shell: ShellState,
  agent: FleetAgentEntry,
  fallbackId?: string | null,
): Pick<AttentionInboxRow, "destination" | "focus"> {
  const rows = deriveAttentionInbox(shell);
  const destination = agent.owningThreadId;
  if (agent.isPaused) {
    return (
      rows.find(
        (row) => row.thread.id === destination && row.focus?.pausedSubagentId === agent.subagentId,
      ) ?? { destination, focus: { pausedSubagentId: agent.subagentId } }
    );
  }

  const pending = agent.operatorPendingActions[0];
  const sourceId = pending?.targetThreadId ?? agent.childThreadId;
  const requestId = pending?.requestId ?? pending?.turnItemId ?? fallbackId;
  const action = sourceId ? shell.threadsById[sourceId]?.pendingOperatorActions?.[0] : undefined;
  // A child can own a paused task itself. Match the specific action shown in the row.
  const match = rows.find(
    (row) =>
      row.thread.id === sourceId &&
      row.action !== null &&
      (pending
        ? row.action.kind === pending.kind && (!requestId || row.action.id === requestId)
        : !action || (row.action.id === action.id && row.action.kind === action.kind)),
  );
  return (
    match ?? {
      destination,
      focus: {
        childKey: sourceId === destination ? null : agent.key,
        requestId: requestId ?? null,
      },
    }
  );
}

export function reviewFleetAgent(
  state: Pick<CockpitStoreState, "shell" | "jumpToAttention">,
  agent: FleetAgentEntry,
  fallbackId?: string | null,
) {
  const { destination, focus } = resolveFleetAttention(state.shell, agent, fallbackId);
  state.jumpToAttention(destination, focus);
}

export function jumpToOldestAttention(state: CockpitStoreState): void {
  if (state.authStatus !== "authenticated" || hasBlockingModal(state)) return;
  const oldest = deriveAttentionInbox(state.shell)[0];
  if (oldest) {
    state.jumpToAttention(oldest.destination, oldest.focus);
  } else if (
    state.activeThreadId !== null &&
    (hasPendingOperatorActions(state.activeThread.projection) ||
      hasPausedDelegatedTask(state, state.activeThreadId))
  ) {
    state.jumpToAttention(state.activeThreadId);
  }
}
