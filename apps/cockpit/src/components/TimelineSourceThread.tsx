import type {
  WireOrchestrationV2ConversationMessage,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import { resolveHobotnicaMcpToolId } from "@hobotnica/shared/hobotnicaMcpToolPresentation";
import type { ReactNode } from "react";

import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { HudTag } from "./commandRowShared.tsx";
import { noticeThreadId } from "./workNotice.ts";

/** MCP tools whose call launches, writes to or stops one other thread. */
const THREAD_ACTION_TOOLS: ReadonlySet<string | null> = new Set([
  "hobotnica_thread_launch",
  "hobotnica_thread_send",
  "hobotnica_thread_send_attachments",
  "hobotnica_thread_interrupt",
]);

/** Reads compact wire output, and the provider's raw envelope that replaces it once a row opens. */
function resultThreadId(value: unknown, depth = 6): string | null {
  if (depth === 0) return null;
  if (typeof value === "string") {
    if (!/^\s*[[{]/u.test(value)) return null;
    try {
      return resultThreadId(JSON.parse(value), depth - 1);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const block of value) {
      const threadId = resultThreadId(block, depth - 1);
      if (threadId !== null) return threadId;
    }
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Readonly<Record<string, unknown>>;
  if (record.isError === true) return null;
  if (typeof record.threadId === "string" && record.threadId !== "") return record.threadId;
  return resultThreadId(record.structuredContent ?? record.content ?? record.text, depth - 1);
}

/** Names the thread whose agent sent a message, and opens it. */
export function MessageSenderLink({
  message: { senderThreadId, linkedSender },
}: {
  readonly message: Pick<WireOrchestrationV2ConversationMessage, "senderThreadId" | "linkedSender">;
}) {
  const t = useT("timeline");
  const title = useCockpitStore((state) =>
    senderThreadId === undefined ? undefined : state.shell.threadsById[senderThreadId]?.title,
  );
  // A linked sender's thread lives in another environment, which this cockpit cannot open.
  if (linkedSender) {
    return (
      <HudTag tone="muted">
        <span className="truncate">
          {linkedSender.title
            ? t("from {sender}", { sender: linkedSender.title })
            : t("from thread")}
        </span>
      </HudTag>
    );
  }
  if (senderThreadId === undefined) return null;
  return (
    <button
      type="button"
      data-tone="brand"
      title={title ? t("Open thread {title}", { title }) : t("Open thread")}
      onClick={() => useCockpitStore.getState().selectThread(senderThreadId)}
      className="hud-stamp hud-tag"
    >
      <span className="truncate">
        {title ? t("from {sender}", { sender: title }) : t("from thread")}
      </span>
    </button>
  );
}

/** Opens the thread a notice or a finished tool call is about. */
export function OpenThreadLink({ threadId }: { readonly threadId: string }) {
  const t = useT("timeline");
  const title = useCockpitStore((state) => state.shell.threadsById[threadId]?.title);
  const label = title ? t("Open thread {title}", { title }) : t("Open thread");
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => useCockpitStore.getState().selectThread(threadId)}
      className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
    >
      {t("Open thread")}
    </button>
  );
}

/** Puts a link to the thread a work row is about beside the row, outside the row's own toggle. */
export function RelatedThreadRow({
  item,
  children,
}: {
  readonly item: WireOrchestrationV2TurnItem;
  readonly children: ReactNode;
}) {
  const linkable =
    item.type === "notification" ||
    (item.type === "dynamic_tool" &&
      THREAD_ACTION_TOOLS.has(resolveHobotnicaMcpToolId(item.toolName)));
  // The wrapper depends only on the kind of row, so a call that finishes keeps its row mounted.
  if (!linkable) return children;
  const threadId =
    item.type === "notification"
      ? noticeThreadId(item)
      : item.status === "completed"
        ? resultThreadId(item.output)
        : null;
  return (
    <div className="flex items-start gap-1">
      <div className="min-w-0 flex-1">{children}</div>
      {threadId !== null && threadId !== item.threadId ? (
        <OpenThreadLink threadId={threadId} />
      ) : null}
    </div>
  );
}
