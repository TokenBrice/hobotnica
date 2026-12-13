import { useContext, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { useShallow } from "zustand/react/shallow";
import type { WireOrchestrationV2ProjectedTurnItem as Row } from "@hobotnica/contracts/cockpitWireTypes";
import { type Translator, useT } from "../i18n/index.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  changesSince,
  checkpoint,
  type ThreadChanges,
  type ThreadReading,
} from "../state/threadReading.ts";
import { ReadingSuspended } from "./ReadingVisibility.ts";

export const formatClock = (ms: number) =>
  new Date(ms).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

function changeLabels(summary: ThreadChanges, t: Translator) {
  const { replies, failed, requests, updates } = summary;
  const labels = [];
  if (requests)
    labels.push(t(requests === 1 ? "{count} request" : "{count} requests", { count: requests }));
  if (failed)
    labels.push(t(failed === 1 ? "{count} failure" : "{count} failures", { count: failed }));
  if (replies)
    labels.push(t(replies === 1 ? "{count} new reply" : "{count} new replies", { count: replies }));
  if (updates && labels.length === 0)
    labels.push(t(updates === 1 ? "{count} update" : "{count} updates", { count: updates }));
  return labels;
}

export function changeDescription(summary: ThreadChanges, t: Translator) {
  return [t("Since {time}", { time: formatClock(summary.at) }), ...changeLabels(summary, t)].join(
    " · ",
  );
}

const summaries = new WeakMap<
  readonly Row[],
  {
    mark: NonNullable<ThreadReading["away"]>;
    partial: boolean;
    summary: ThreadChanges | null;
  }
>();
export function useThreadChanges(id: string | null) {
  return useCockpitStore(
    useShallow((state) => {
      if (!id) return null;
      const away = state.readingByThreadId[id]?.away;
      if (!away) return null;
      const session = rootSession(state, id);
      const rows = session.projection?.visibleTurnItems;
      if (!rows) return null;
      const cached = summaries.get(rows);
      if (cached?.mark === away && cached.partial === session.hasMoreHistory) return cached.summary;
      const summary = changesSince(away, rows, session.hasMoreHistory);
      summaries.set(rows, { mark: away, partial: session.hasMoreHistory, summary });
      return summary;
    }),
  );
}

function presenceChanged(notify: () => void) {
  window.addEventListener("focus", notify);
  window.addEventListener("blur", notify);
  document.addEventListener("visibilitychange", notify);
  return () => {
    window.removeEventListener("focus", notify);
    window.removeEventListener("blur", notify);
    document.removeEventListener("visibilitychange", notify);
  };
}
const isForeground = () => document.visibilityState !== "hidden" && document.hasFocus();

/** Remember only what reached a visible, current conversation. Activity disconnects layout effects
 * while hidden, including during a visit to another lens. */
export function useReadingBoundary(
  id: string,
  rows: readonly Row[],
  scroller: RefObject<HTMLDivElement | null>,
  ready: boolean,
  scrolledBack: boolean,
  changes: ThreadChanges | null,
) {
  const suspended = useContext(ReadingSuspended);
  const focused = useSyncExternalStore(presenceChanged, isForeground);
  const selected = useCockpitStore(
    (s) => s.activeThreadId === id && s.activeLens === "synapse" && !s.compareOpen,
  );
  const synced = useCockpitStore((s) => rootSession(s, id).synchronized);
  const atEnd = selected && focused && !suspended && ready && !scrolledBack;
  const exposed = useRef<readonly Row[] | null>(null);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- capture the committed tail, never rows arriving beneath a modal or while a background pane follows
  useLayoutEffect(() => {
    const el = scroller.current;
    if (
      !atEnd ||
      !el ||
      el.clientHeight === 0 ||
      el.scrollHeight - el.scrollTop - el.clientHeight > 4
    )
      return;
    const state = useCockpitStore.getState();
    // Activity may reconnect the previous layout before its store subscribers receive a newer snapshot.
    const current = rootSession(state, id);
    if (
      current.projection?.visibleTurnItems !== rows ||
      state.activeThreadId !== id ||
      !isForeground()
    )
      return;
    exposed.current = rows;
    if (!changes && state.readingByThreadId[id]?.away && synced && current.synchronized) {
      state.setThreadReading(id, { away: undefined });
    }
  }, [atEnd, changes, id, rows, scroller, synced]);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- freeze the last visible boundary when this Activity hides or the window loses focus
  useLayoutEffect(() => {
    if (!atEnd) return;
    return () => {
      const last = exposed.current;
      exposed.current = null;
      const state = useCockpitStore.getState();
      if (
        !last ||
        state.authStatus === "unauthenticated" ||
        state.readingByThreadId[id]?.away ||
        (!state.shell.threadsById[id] && !rootSession(state, id).projection)
      )
        return;
      state.setThreadReading(id, { away: checkpoint(last, Date.now()) });
    };
  }, [id, atEnd]);
}

export function useChangeBadge(id: string | null) {
  const changes = useThreadChanges(id);
  const t = useT("timeline");
  if (!changes) return null;
  return {
    tone: changes.requests ? "request" : changes.failed ? "failed" : "updates",
    label: changeLabels(changes, t)[0],
    description: changeDescription(changes, t),
    count: changes.requests || changes.failed || changes.replies || changes.updates,
  };
}
