import type {
  WireOrchestrationV2ConversationMessage,
  WireOrchestrationV2Notification,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import { resolveHobotnicaMcpToolId } from "@hobotnica/shared/hobotnicaMcpToolPresentation";
import type { ReactNode } from "react";

import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import type { CockpitStoreState } from "../state/store/types.ts";
import { openThread } from "./chiefOfStaffMissions.ts";
import { HudTag } from "./commandRowShared.tsx";
import { noticeThreadIds, threadWatchKind } from "./workNotice.ts";

export type MessageSenderTier = "human" | "global-cos" | "project-cos" | "agent";

export interface ResolvedMessageSender {
  readonly tier: MessageSenderTier;
  /** Local thread id when clickable; null for human messages or remote linked senders. */
  readonly threadId: string | null;
  readonly title: string | undefined;
  readonly isLinked: boolean;
}

function lookupShellThread(
  shell: CockpitStoreState["shell"],
  threadId: string | undefined,
): WireOrchestrationV2ThreadShell | undefined {
  if (threadId === undefined) return undefined;
  return shell.threadsById[threadId] ?? shell.archivedThreadsById?.[threadId];
}

function normalizeTitle(title: string | undefined): string | undefined {
  return title && title.trim().length > 0 ? title : undefined;
}

/** Resolves a message's external sender tier purely from the client shell (including archived threads). */
export function useMessageSender(
  message: Pick<WireOrchestrationV2ConversationMessage, "senderThreadId" | "linkedSender"> & {
    readonly threadId?: string | undefined;
  },
  currentThreadId?: string | undefined,
): ResolvedMessageSender {
  const { senderThreadId, linkedSender } = message;
  // Guard self-continuations so a thread never styles its own continuation as a dispatch to itself.
  const externalThreadId =
    linkedSender !== undefined ||
    senderThreadId === undefined ||
    senderThreadId === message.threadId ||
    (currentThreadId !== undefined && senderThreadId === currentThreadId)
      ? undefined
      : senderThreadId;

  const rawTitle = useCockpitStore(
    (state) => lookupShellThread(state.shell, externalThreadId)?.title,
  );
  const chiefScope = useCockpitStore(
    (state) => lookupShellThread(state.shell, externalThreadId)?.chiefOfStaffScope,
  );

  if (linkedSender !== undefined) {
    return {
      tier: "agent",
      threadId: null,
      title: normalizeTitle(linkedSender.title),
      isLinked: true,
    };
  }
  if (externalThreadId === undefined) {
    return {
      tier: "human",
      threadId: null,
      title: undefined,
      isLinked: false,
    };
  }
  const tier: MessageSenderTier =
    chiefScope === "global" ? "global-cos" : chiefScope === "project" ? "project-cos" : "agent";
  return {
    tier,
    threadId: externalThreadId,
    title: normalizeTitle(rawTitle),
    isLinked: false,
  };
}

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

/** Renders a pre-resolved sender badge either as a compact queue tag or a timeline header pill. */
export function MessageSenderBadge({
  sender,
  variant = "tag",
}: {
  readonly sender: ResolvedMessageSender;
  readonly variant?: "tag" | "pill" | undefined;
}) {
  const t = useT("timeline");
  if (sender.tier === "human") return null;

  // A linked sender's thread lives in another environment, which this cockpit cannot open.
  if (sender.isLinked) {
    if (variant === "pill") {
      return (
        <HudTag tone="muted" className="msg-sender-linked">
          <span aria-hidden="true" className="msg-sender-glyph">
            ↳
          </span>
          {sender.title ? (
            <>
              <span className="msg-sender-scope msg-sender-scope-from">{t("From")}</span>
              <span className="msg-sender-title" title={sender.title}>
                {sender.title}
              </span>
            </>
          ) : (
            <span className="msg-sender-title">{t("from thread")}</span>
          )}
        </HudTag>
      );
    }
    return (
      <HudTag tone="muted" className="msg-sender-tag">
        <span className="truncate">
          {sender.title ? t("from {sender}", { sender: sender.title }) : t("from thread")}
        </span>
      </HudTag>
    );
  }

  if (sender.threadId === null) return null;
  const targetThreadId = sender.threadId;
  const name = sender.title ?? shortThreadId(targetThreadId);
  const openHint = t("Click to open {title}, Shift+click to open it beside this thread", {
    title: name,
  });
  // Start each accessible name with the visible label text (WCAG 2.5.3 Label in Name).
  const openLabel =
    sender.tier === "global-cos"
      ? sender.title
        ? t("GLOBAL · {title}, open Global Chief of Staff thread", { title: sender.title })
        : t("GLOBAL, open Global Chief of Staff thread")
      : sender.tier === "project-cos"
        ? sender.title
          ? t("CoS · {title}, open Project Chief of Staff thread", { title: sender.title })
          : t("CoS, open Project Chief of Staff thread")
        : sender.title
          ? t("From {title}, open thread", { title: sender.title })
          : t("From thread, open thread");

  if (variant === "pill") {
    return (
      <button
        type="button"
        data-sender-pill={sender.tier}
        aria-label={openLabel}
        title={openHint}
        onClick={(event) => openThread(targetThreadId, event)}
        className="msg-sender-pill"
      >
        <span aria-hidden="true" className="msg-sender-glyph">
          {sender.tier === "global-cos" ? "◆" : sender.tier === "project-cos" ? "◈" : "↳"}
        </span>
        {sender.tier === "global-cos" ? (
          <>
            <span className="msg-sender-scope">{t("GLOBAL")}</span>
            {sender.title ? (
              <>
                <span aria-hidden="true" className="msg-sender-sep">
                  ·
                </span>
                <span className="msg-sender-title">{sender.title}</span>
              </>
            ) : null}
          </>
        ) : sender.tier === "project-cos" ? (
          <>
            <span className="msg-sender-scope">{t("CoS")}</span>
            {sender.title ? (
              <>
                <span aria-hidden="true" className="msg-sender-sep">
                  ·
                </span>
                <span className="msg-sender-title">{sender.title}</span>
              </>
            ) : null}
          </>
        ) : sender.title ? (
          <>
            <span className="msg-sender-scope msg-sender-scope-from">{t("From")}</span>
            <span className="msg-sender-title">{sender.title}</span>
          </>
        ) : (
          <span className="msg-sender-title">{t("from thread")}</span>
        )}
      </button>
    );
  }

  if (sender.tier === "global-cos") {
    return (
      <button
        type="button"
        data-tone="gold"
        data-sender-tier="global-cos"
        aria-label={openLabel}
        title={openHint}
        onClick={(event) => openThread(targetThreadId, event)}
        className="hud-stamp hud-tag msg-sender-tag"
      >
        <span aria-hidden="true" className="msg-sender-glyph">
          ◆
        </span>
        <span className="truncate">
          {sender.title ? `${t("GLOBAL")} · ${sender.title}` : t("GLOBAL")}
        </span>
      </button>
    );
  }

  if (sender.tier === "project-cos") {
    return (
      <button
        type="button"
        data-tone="brand"
        data-sender-tier="project-cos"
        aria-label={openLabel}
        title={openHint}
        onClick={(event) => openThread(targetThreadId, event)}
        className="hud-stamp hud-tag msg-sender-tag"
      >
        <span aria-hidden="true" className="msg-sender-glyph">
          ◈
        </span>
        <span className="truncate">
          {sender.title ? `${t("CoS")} · ${sender.title}` : t("CoS")}
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      data-tone="muted"
      data-sender-tier="agent"
      aria-label={openLabel}
      title={openHint}
      onClick={(event) => openThread(targetThreadId, event)}
      className="hud-stamp hud-tag msg-sender-tag"
    >
      <span className="truncate">
        {sender.title ? t("from {sender}", { sender: sender.title }) : t("from thread")}
      </span>
    </button>
  );
}

/** Names the thread whose agent sent a message, and opens it. */
export function MessageSenderLink({
  message,
  currentThreadId,
  variant = "tag",
}: {
  readonly message: Pick<
    WireOrchestrationV2ConversationMessage,
    "senderThreadId" | "linkedSender"
  > & { readonly threadId?: string | undefined };
  readonly currentThreadId?: string | undefined;
  readonly variant?: "tag" | "pill" | undefined;
}) {
  const sender = useMessageSender(message, currentThreadId);
  return <MessageSenderBadge sender={sender} variant={variant} />;
}

/** Thread ids share a long prefix, so the end tells two threads apart. */
function shortThreadId(threadId: string): string {
  return threadId.length <= 12 ? threadId : `…${threadId.slice(-8)}`;
}

function useOpenThreadCopy(threadId: string) {
  const t = useT("timeline");
  const title = useCockpitStore((state) => lookupShellThread(state.shell, threadId)?.title);
  return {
    title,
    label: title ? t("Open thread {title}", { title }) : t("Open thread"),
    hint: t("Click to open {title}, Shift+click to open it beside this thread", {
      title: title || shortThreadId(threadId),
    }),
  };
}

/** Opens the thread a notice or a finished tool call is about. */
export function OpenThreadLink({ threadId }: { readonly threadId: string }) {
  const t = useT("timeline");
  const { label, hint } = useOpenThreadCopy(threadId);
  return (
    <button
      type="button"
      aria-label={label}
      title={hint}
      onClick={(event) => openThread(threadId, event)}
      className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
    >
      {t("Open thread")}
    </button>
  );
}

function ThreadJumpChip({ threadId }: { readonly threadId: string }) {
  const { title, label, hint } = useOpenThreadCopy(threadId);
  const name = title || shortThreadId(threadId);
  return (
    <button
      type="button"
      data-thread-jump={threadId}
      aria-label={title ? label : `${label} ${name}`}
      title={hint}
      onClick={(event) => openThread(threadId, event)}
      className="thread-jump-chip"
    >
      <span className="truncate">{name}</span>
    </button>
  );
}

/** One titled chip per thread of a wake group. */
export function ThreadJumpChips({ threadIds }: { readonly threadIds: ReadonlyArray<string> }) {
  const t = useT("timeline");
  return (
    <ul aria-label={t("Threads in this wake group")} className="thread-jump-chips">
      {threadIds.map((threadId) => (
        <li key={threadId} className="thread-jump-item">
          <ThreadJumpChip threadId={threadId} />
        </li>
      ))}
    </ul>
  );
}

/** Names what a thread watch wake reports, in the timeline and in the queue. */
export function ThreadWatchTag({
  item,
}: {
  readonly item: Pick<WireOrchestrationV2Notification, "source" | "summary" | "outcome">;
}) {
  const t = useT("timeline");
  switch (threadWatchKind(item)) {
    case null:
      return null;
    case "question":
      return <HudTag tone="input">{t("Question")}</HudTag>;
    case "approval":
      return <HudTag tone="warn">{t("Human approval")}</HudTag>;
    case "sign_in":
      return <HudTag tone="warn">{t("Sign-in")}</HudTag>;
    case "completed":
      return <HudTag tone="success">{t("Completed")}</HudTag>;
    case "settled":
      return <HudTag tone="success">{t("Settled")}</HudTag>;
    case "failed":
      return <HudTag tone="fail">{t("Failed")}</HudTag>;
    case "cancelled":
      return <HudTag tone="muted">{t("Cancelled")}</HudTag>;
    case "interrupted":
      return <HudTag tone="muted">{t("Interrupted")}</HudTag>;
    case "group":
      return (
        <>
          <HudTag tone="cyan">{t("Wake group")}</HudTag>
          {item.outcome === "failed" ? <HudTag tone="fail">{t("Failed")}</HudTag> : null}
        </>
      );
  }
}

/** Puts links to the threads a work row is about beside the row, outside the row's own toggle. */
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
  const resultId =
    item.type === "dynamic_tool" && item.status === "completed"
      ? resultThreadId(item.output)
      : null;
  const threadIds = (
    item.type === "notification" ? noticeThreadIds(item) : resultId === null ? [] : [resultId]
  ).filter((threadId) => threadId !== item.threadId);
  return (
    <div className="flex items-start gap-1">
      <div className="min-w-0 flex-1">
        {children}
        {threadIds.length > 1 ? <ThreadJumpChips threadIds={threadIds} /> : null}
      </div>
      {threadIds.length === 1 ? <OpenThreadLink threadId={threadIds[0]!} /> : null}
    </div>
  );
}
