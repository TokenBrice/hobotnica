import type { WireOrchestrationV2Notification } from "@hobotnica/contracts/cockpitWireTypes";

import { sourceText, type Translator } from "../i18n/index.ts";

// Old and current history store these notices as final English summaries. Only interpret
// complete templates from provider-core/notification, or from ThreadWatchReactor for thread
// watches, for the corresponding source.
type SourceKind = WireOrchestrationV2Notification["source"]["kind"];
const GROUP_TITLES: Partial<Record<SourceKind, string>> = {
  delegated_task: "Delegated tasks",
  command: "Commands",
  background_command: "Commands",
  subagent: "Subagents",
  monitor: "Monitors",
  background_task: "Background tasks",
};

function countedNotice(summary: string, kind: SourceKind, t: Translator) {
  const heading = GROUP_TITLES[kind];
  if (!heading) return null;
  const match =
    /^(\d+)(?: of (\d+))? (delegated tasks?|commands?|subagents?|monitors?|background tasks?) (.+)$/u.exec(
      summary,
    );
  if (!match) return null;
  const [, first, total, noun, rest] = match;
  if (noun!.replace(/s?$/u, "s") !== heading.toLowerCase()) return null;
  const colon = rest!.indexOf(": ");
  const labels = colon < 0 ? "" : rest!.slice(colon + 2);
  const outcomes = colon < 0 ? rest! : rest!.slice(0, colon);
  const cells: string[] = [t(heading)];
  for (const part of (first + " " + outcomes).split(/, | and /u)) {
    const status = /^(\d+) (finished|failed|stopped|was stopped|were stopped|updated)$/u.exec(part);
    if (!status) return null;
    const count = total ? t("{done} of {total}", { done: status[1]!, total }) : status[1]!;
    switch (status[2]) {
      case "finished":
        cells.push(t("finished {count}", { count }));
        break;
      case "failed":
        cells.push(t("failed {count}", { count }));
        break;
      case "updated":
        cells.push(t("updated {count}", { count }));
        break;
      default:
        cells.push(t("stopped {count}", { count }));
    }
  }
  if (labels) cells.push(labels);
  return cells.join(" · ");
}

function delegatedNotice(summary: string, t: Translator) {
  const match =
    /^Delegated task(?: "(.*)")? (finished|stopped|was stopped|failed|has a question|paused)$/u.exec(
      summary,
    );
  if (match) {
    const task =
      match[1] === undefined
        ? t("Delegated task")
        : t('Delegated task "{label}"', { label: match[1] });
    switch (match[2]) {
      case "finished":
        return t("{task} finished", { task });
      case "failed":
        return t("{task} failed", { task });
      case "has a question":
        return t("{task} has a question", { task });
      case "paused":
        return t("{task} paused", { task });
      default:
        return t("{task} stopped", { task });
    }
  }
  if (summary === "Delegated wave settled") return t("Delegated wave settled");
  const settled = /^Wave (.+) settled \((\d+) members?\)$/u.exec(summary);
  if (settled)
    return t('Wave "{name}" settled ({count} members)', { name: settled[1]!, count: settled[2]! });
  const wave = /^Wave (.+) (reported its first failure|member settled)$/u.exec(summary);
  if (wave)
    return wave[2] === "member settled"
      ? t('Wave "{name}" member settled', { name: wave[1]! })
      : t('Wave "{name}" reported its first failure', { name: wave[1]! });
  return countedNotice(summary, "delegated_task", t);
}

function workStatus(verb: string, t: Translator) {
  switch (verb) {
    case "finished":
      return t("completed");
    case "was stopped":
    case "were stopped":
      return t("stopped");
    case "updated":
      return t("updated");
    case "reported new output":
      return t("reported new output");
    case "failed":
      return t("failed");
    default:
      return null;
  }
}

// provider-core lists at most three named jobs. The separator can also occur inside a label.
function namedJobs(summary: string) {
  const jobs: string[] = [];
  let start = 0;
  for (const token of summary.matchAll(/"[^"]*"|, | and /gu)) {
    if (token[0].startsWith('"')) continue;
    jobs.push(summary.slice(start, token.index));
    start = token.index + token[0].length;
    if (jobs.length >= 3) return [];
  }
  jobs.push(summary.slice(start));
  return jobs;
}

function backgroundNotice(summary: string, kind: SourceKind, t: Translator) {
  if (summary === "Background activity updated" && kind === "background_task")
    return t("Background activity updated");
  if (/^\d/u.test(summary)) return countedNotice(summary, kind, t);
  const entries = namedJobs(summary);
  const labels: string[] = [];
  let sharedStatus: string | null = null;
  const individual =
    entries.length === 1 ||
    / (?:finished|failed|was stopped|updated|reported new output)(?: \(exit -?\d+\))?$/u.test(
      entries[0] ?? "",
    );
  for (const [index, entry] of entries.entries()) {
    let value = entry;
    if (!individual && index === entries.length - 1) {
      const closing = / (finished|failed|were stopped|updated)$/u.exec(value);
      if (!closing) return null;
      sharedStatus = workStatus(closing[1]!, t);
      value = value.slice(0, closing.index);
    }
    const match =
      /^(subagent|monitor|command|background task)(?: "(.*)")?(?: (finished|failed|was stopped|updated|reported new output))?(?: \(exit (-?\d+)\))?$/iu.exec(
        value,
      );
    if (!match) return null;
    const [, noun, label, verb, code] = match;
    const key = noun!.toLowerCase();
    if (kind !== "background_task" && key !== (kind === "background_command" ? "command" : kind))
      return null;
    if (individual !== !!verb || (code && key !== "command")) return null;
    const name = t(key[0]!.toUpperCase() + key.slice(1));
    const shown = index === 0 ? name : name.toLowerCase();
    const cell = [label === undefined ? shown : t('{kind} "{label}"', { kind: shown, label })];
    if (verb) {
      const status = workStatus(verb, t);
      if (!status) return null;
      cell.push(status);
    }
    if (code) cell.push(t("exit {code}", { code }));
    labels.push(cell.join(" · "));
  }
  if (!labels.length) return null;
  if (!sharedStatus) return labels.join(" / ");
  return (
    t("{first} and {last}", { first: labels.slice(0, -1).join(", "), last: labels.at(-1)! }) +
    " · " +
    sharedStatus
  );
}

type ThreadWatchSource = Extract<
  WireOrchestrationV2Notification["source"],
  { readonly kind: "thread_watch" }
>;

function threadWatchNotice(summary: string, { eventKind }: ThreadWatchSource, t: Translator) {
  if (eventKind === "settled") {
    const count = /^(\d+) watched threads? settled$/u.exec(summary)?.[1];
    if (count) return t("{count} watched threads settled", { count });
  }
  const match = (
    eventKind === "blocked"
      ? /^Thread "(.*)" (has a question|needs approval|needs sign-in)$/u
      : /^Thread "(.*)" (completed|failed|interrupted|cancelled|settled)$/u
  ).exec(summary);
  if (!match) return null;
  const title = match[1]!;
  switch (match[2]) {
    case "has a question":
      return t('Thread "{title}" has a question', { title });
    case "needs approval":
      return t('Thread "{title}" needs approval', { title });
    case "needs sign-in":
      return t('Thread "{title}" needs sign-in', { title });
    case "completed":
      return t('Thread "{title}" completed', { title });
    case "failed":
      return t('Thread "{title}" failed', { title });
    case "interrupted":
      return t('Thread "{title}" interrupted', { title });
    case "cancelled":
      return t('Thread "{title}" cancelled', { title });
    default:
      return t('Thread "{title}" settled', { title });
  }
}

/** Every thread a notice is about, first one first. A wake group names all of its threads. */
export function noticeThreadIds({
  source,
}: Pick<WireOrchestrationV2Notification, "source">): ReadonlyArray<string> {
  const threadIds =
    source.kind === "thread_watch"
      ? [source.targetThreadId, ...(source.targetThreadIds ?? [])]
      : "childThreadId" in source
        ? [source.childThreadId ?? ""]
        : [];
  return [...new Set(threadIds)].filter((threadId) => threadId !== "");
}

/** The thread a notice is about, when its source names one. A wake group links its first thread. */
export function noticeThreadId(item: Pick<WireOrchestrationV2Notification, "source">) {
  return noticeThreadIds(item)[0] ?? null;
}

/** The wake group a thread watch wake belongs to. Older wakes and lone watches name none. */
export function threadWatchWakeGroup({
  source,
}: Pick<WireOrchestrationV2Notification, "source">): string | null {
  return source.kind === "thread_watch" ? (source.wakeGroup ?? null) : null;
}

export type ThreadWatchKind =
  | "question"
  | "approval"
  | "sign_in"
  | "completed"
  | "settled"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "group";

/** What a thread watch wake reports, or `null` for any other notice. */
export function threadWatchKind(
  item: Pick<WireOrchestrationV2Notification, "source" | "summary" | "outcome">,
): ThreadWatchKind | null {
  const { source, summary, outcome } = item;
  if (source.kind !== "thread_watch") return null;
  if (source.eventKind === "blocked") {
    if (source.requestKind === "user_input" || summary.endsWith("has a question")) {
      return "question";
    }
    return source.requestKind === "auth_refresh" || summary.endsWith("needs sign-in")
      ? "sign_in"
      : "approval";
  }
  if (noticeThreadIds(item).length > 1 || /^(?!1 )\d+ watched threads settled$/u.test(summary)) {
    return "group";
  }
  switch (/(completed|failed|interrupted|cancelled)$/u.exec(summary)?.[1]) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    case "cancelled":
      return "cancelled";
  }
  // Runs of one thread that ended differently share the word "settled"; the outcome tells them apart.
  return outcome === "failed" || outcome === "cancelled" ? outcome : "settled";
}

export function displayWorkNotice(item: WireOrchestrationV2Notification, t: Translator) {
  const { source, summary } = item;
  if (t === sourceText) return summary;
  if (source.kind === "delegated_task") return delegatedNotice(summary, t) ?? summary;
  if (source.kind === "thread_watch") return threadWatchNotice(summary, source, t) ?? summary;
  if (source.kind === "system") {
    switch (summary) {
      case "Resumed thread":
      case "Hobotnica restarted and stopped background work":
      case "Hobotnica restarted and resumed this turn":
      case "The agent runtime exited and stopped background work":
        return t(summary);
      default:
        return summary;
    }
  }
  if (source.kind === "monitor" && source.pullRequest) return summary;
  return backgroundNotice(summary, source.kind, t) ?? summary;
}

export function displaySystemNotice(message: string, t: Translator) {
  switch (message) {
    case "Cancelled because the server shut down before the provider work completed.":
    case "Cancelled because the server restarted before the provider work completed.":
    case "The provider may have received the quota continuation. Review the thread before continuing.":
    case "Details exceed the history page size limit.":
      return t(message);
    default:
      return message;
  }
}
