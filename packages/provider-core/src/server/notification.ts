import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Notification,
  OrchestrationV2NotificationSource,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@hobotnica/contracts";

type NotificationOutcome = OrchestrationV2Notification["outcome"];

export type BackgroundWork = {
  readonly label?: string | undefined;
} & (
  | { readonly kind: "subagent"; readonly childThreadId?: ThreadId | undefined }
  | { readonly kind: "command"; readonly exitCode?: number | undefined }
  | { readonly kind: "monitor" }
  | { readonly kind: "background_task" }
);

export type BackgroundWorkReport = BackgroundWork & { readonly outcome: NotificationOutcome };

const LABEL_MAX_LENGTH = 80;

export function reportLabel(label: string | undefined): string | undefined {
  const firstLine = label?.trim().split("\n")[0]?.trim();
  if (firstLine === undefined || firstLine.length === 0) return undefined;
  if (firstLine.length <= LABEL_MAX_LENGTH) return firstLine;
  let end = LABEL_MAX_LENGTH - 1;
  const previous = firstLine.charCodeAt(end - 1);
  const next = firstLine.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return `${firstLine.slice(0, end)}…`;
}

const KIND_NOUN: Record<BackgroundWork["kind"], readonly [string, string]> = {
  subagent: ["Subagent", "subagents"],
  command: ["Command", "commands"],
  monitor: ["Monitor", "monitors"],
  background_task: ["Background task", "background tasks"],
};

function outcomeVerb(kind: BackgroundWork["kind"], outcome: NotificationOutcome) {
  switch (outcome) {
    case "failed":
      return "failed";
    case "cancelled":
      return "was stopped";
    case "updated":
      return kind === "monitor" ? "reported new output" : "updated";
    case "completed":
    case "unknown":
      return "finished";
  }
}

function combinedOutcome(outcomes: ReadonlyArray<NotificationOutcome>): NotificationOutcome {
  if (outcomes.includes("failed")) return "failed";
  if (outcomes.includes("cancelled")) return "cancelled";
  if (outcomes.length > 0 && outcomes.every((outcome) => outcome === "completed")) {
    return "completed";
  }
  return outcomes.includes("updated") ? "updated" : "unknown";
}

function exitSuffix(report: BackgroundWorkReport): string {
  return report.kind === "command" && report.exitCode !== undefined
    ? ` (exit ${report.exitCode})`
    : "";
}

function namedReport(report: BackgroundWorkReport, capitalize: boolean, verb?: string): string {
  const noun = KIND_NOUN[report.kind][0];
  const label = reportLabel(report.label);
  const named = `${capitalize ? noun : noun.toLowerCase()}${label === undefined ? "" : ` "${label}"`}`;
  return `${named}${verb === undefined ? "" : ` ${verb}`}${exitSuffix(report)}`;
}

const OUTCOME_GROUPS = ["failed", "cancelled", "updated", "completed"] as const;

function groupVerb(group: (typeof OUTCOME_GROUPS)[number], count: number): string {
  switch (group) {
    case "failed":
      return "failed";
    case "cancelled":
      return count === 1 ? "was stopped" : "were stopped";
    case "updated":
      return "updated";
    case "completed":
      return "finished";
  }
}

function joinNames(names: ReadonlyArray<string>): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function reportsSummary(
  reports: readonly [BackgroundWorkReport, ...ReadonlyArray<BackgroundWorkReport>],
): string {
  const [first] = reports;
  if (reports.length === 1) {
    const label = reportLabel(first.label);
    const noun = KIND_NOUN[first.kind][0];
    return `${noun}${label === undefined ? "" : ` "${label}"`} ${outcomeVerb(first.kind, first.outcome)}${exitSuffix(first)}`;
  }
  const groups = OUTCOME_GROUPS.flatMap((group) => {
    const count = reports.filter(
      (report) => (report.outcome === "unknown" ? "completed" : report.outcome) === group,
    ).length;
    return count === 0 ? [] : [{ group, count }];
  });
  if (reports.length > 3 || reports.every((report) => reportLabel(report.label) === undefined)) {
    const kinds = new Set(reports.map((report) => report.kind));
    const [noun, nouns] = kinds.size === 1 ? KIND_NOUN[first.kind] : KIND_NOUN.background_task;
    return joinNames(
      groups.map(
        ({ group, count }, index) =>
          `${count}${index === 0 ? ` ${count === 1 ? noun.toLowerCase() : nouns}` : ""} ${groupVerb(group, count)}`,
      ),
    );
  }
  if (groups.length > 1) {
    return joinNames(
      reports.map((report, index) =>
        namedReport(report, index === 0, outcomeVerb(report.kind, report.outcome)),
      ),
    );
  }
  return `${joinNames(reports.map((report, index) => namedReport(report, index === 0)))} ${groupVerb(groups[0]!.group, reports.length)}`;
}

function reportsSource(
  reports: readonly [BackgroundWorkReport, ...ReadonlyArray<BackgroundWorkReport>],
): OrchestrationV2NotificationSource {
  const [first, ...rest] = reports;
  if (rest.some((report) => report.kind !== first.kind)) return { kind: "background_task" };
  switch (first.kind) {
    case "subagent":
      return rest.length === 0 && first.childThreadId !== undefined
        ? { kind: "subagent", childThreadId: first.childThreadId }
        : { kind: "subagent" };
    case "command":
    case "monitor":
    case "background_task":
      return { kind: first.kind };
  }
}

export function backgroundWorkNotification(
  reports: readonly [BackgroundWorkReport, ...ReadonlyArray<BackgroundWorkReport>],
): OrchestrationV2Notification;
export function backgroundWorkNotification(
  reports: ReadonlyArray<BackgroundWorkReport>,
): OrchestrationV2Notification | null;
export function backgroundWorkNotification(
  reports: ReadonlyArray<BackgroundWorkReport>,
): OrchestrationV2Notification | null {
  const [first, ...rest] = reports;
  if (first === undefined) return null;
  const outcome = combinedOutcome(reports.map((report) => report.outcome));
  return {
    source: reportsSource([first, ...rest]),
    outcome,
    summary: reportsSummary([first, ...rest]),
  };
}

function delegatedTaskReport(
  task: OrchestrationV2Subagent | undefined,
): Extract<BackgroundWorkReport, { readonly kind: "subagent" }> {
  const outcome: NotificationOutcome =
    task?.status === "failed"
      ? "failed"
      : task?.status === "cancelled" || task?.status === "interrupted"
        ? "cancelled"
        : task?.status === "completed"
          ? "completed"
          : "unknown";
  return {
    kind: "subagent",
    label: task?.title?.trim() || task?.prompt,
    outcome,
    ...(task?.childThreadId == null ? {} : { childThreadId: task.childThreadId }),
  };
}

function parseWaveNoticeId(
  waveNoticeId: string,
): { readonly waveId: string; readonly seatIndex?: number } | undefined {
  if (waveNoticeId.endsWith(":final")) {
    const waveId = waveNoticeId.slice(0, -":final".length);
    return waveId.length > 0 ? { waveId } : undefined;
  }
  const match = /^(.*):(\d+)$/u.exec(waveNoticeId);
  if (match === null || match[1] === undefined || match[1].length === 0) return undefined;
  return { waveId: match[1], seatIndex: Number(match[2]) };
}

const WAVE_NOTICE_HEADER_PATTERN =
  /^Wave [\s\S]+?(?: settled \(\d+ members?\)| reported its first failure| member settled):/u;
const WAVE_SETTLED_COUNT_PATTERN = /^Wave [\s\S]+? settled \((\d+) members?\):/u;
const WAVE_LINKED_STATUS_PATTERN =
  /<hobotnica-thread:\/\/[^>]+>\): (failed|cancelled|interrupted|completed)(?:\n|$)/u;

function parseWaveBlockOutcome(block: string): NotificationOutcome | undefined {
  const linked = WAVE_LINKED_STATUS_PATTERN.exec(block);
  if (linked !== null) {
    const status = linked[1];
    return status === "failed"
      ? "failed"
      : status === "cancelled" || status === "interrupted"
        ? "cancelled"
        : "completed";
  }
  const trimmed = block.trimEnd();
  if (trimmed.endsWith(": failed")) return "failed";
  if (trimmed.endsWith(": cancelled") || trimmed.endsWith(": interrupted")) return "cancelled";
  if (trimmed.endsWith(": completed")) return "completed";
  return undefined;
}

function waveNoticeFallbackNotification(
  noticeText: string,
  matched: ReadonlyArray<OrchestrationV2Subagent>,
): OrchestrationV2Notification {
  const trimmed = noticeText.trim();
  const headerMatch = WAVE_NOTICE_HEADER_PATTERN.exec(trimmed);
  const rawHeader =
    headerMatch !== null
      ? headerMatch[0].slice(0, -1).replace(/\s+/gu, " ").trim()
      : (trimmed.split("\n")[0]?.trim().replace(/:$/u, "") ?? "");
  const body =
    headerMatch !== null
      ? trimmed.slice(headerMatch[0].length).trimStart()
      : trimmed.split("\n").slice(1).join("\n");
  const parsedOutcomes: NotificationOutcome[] = [];
  if (rawHeader.endsWith("reported its first failure")) {
    parsedOutcomes.push("failed");
  }
  for (const block of body.split("\n\n")) {
    const blockOutcome = parseWaveBlockOutcome(block);
    if (blockOutcome !== undefined) parsedOutcomes.push(blockOutcome);
  }
  const outcome = combinedOutcome([
    ...matched.map((task) => delegatedTaskReport(task).outcome),
    ...parsedOutcomes,
  ]);
  return {
    source: { kind: "delegated_task", taskIds: matched.map((task) => task.id) },
    outcome,
    summary: reportLabel(rawHeader) ?? "Delegated wave settled",
  };
}

function delegatedCompletionNotification(
  completion: NonNullable<OrchestrationV2ConversationMessage["delegatedCompletion"]>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  noticeText: string,
): OrchestrationV2Notification {
  let taskIds = completion.taskIds;
  const isWaveNotice = taskIds.length === 0 && completion.waveNoticeId !== undefined;
  if (isWaveNotice && completion.waveNoticeId !== undefined) {
    const parsed = parseWaveNoticeId(completion.waveNoticeId);
    const waveTasks =
      parsed === undefined
        ? []
        : tasks
            .filter(
              (task) =>
                task.origin === "app_owned" &&
                task.runId === completion.parentRunId &&
                task.waveId === parsed.waveId,
            )
            .sort(
              (left, right) =>
                (left.seatIndex ?? Number.MAX_SAFE_INTEGER) -
                (right.seatIndex ?? Number.MAX_SAFE_INTEGER),
            );
    const matched =
      parsed?.seatIndex === undefined
        ? waveTasks
        : waveTasks.filter((task) => task.seatIndex === parsed.seatIndex);
    const settledMatch = WAVE_SETTLED_COUNT_PATTERN.exec(noticeText.trim());
    const expectedMembers =
      parsed?.seatIndex !== undefined
        ? 1
        : settledMatch?.[1] === undefined
          ? undefined
          : Number(settledMatch[1]);
    if (
      matched.length === 0 ||
      (expectedMembers !== undefined && matched.length < expectedMembers)
    ) {
      return waveNoticeFallbackNotification(noticeText, matched);
    }
    taskIds = matched.map((task) => task.id);
  }
  const reports = taskIds.map((taskId) =>
    delegatedTaskReport(tasks.find((task) => task.id === taskId)),
  );
  const delegatedByRun = tasks.filter(
    (task) => task.origin === "app_owned" && task.runId === completion.parentRunId,
  ).length;
  const outcome = combinedOutcome(reports.map((report) => report.outcome));
  const verb = outcome === "failed" ? "failed" : outcome === "cancelled" ? "stopped" : "finished";
  const [only] = reports;
  if (reports.length === 1 && only !== undefined) {
    const label = reportLabel(only.label);
    return {
      source: {
        kind: "delegated_task",
        taskIds,
        ...(only.childThreadId === undefined ? {} : { childThreadId: only.childThreadId }),
      },
      outcome,
      summary: `Delegated task${label === undefined ? "" : ` "${label}"`} ${verb}`,
    };
  }
  if (isWaveNotice) {
    const groups = OUTCOME_GROUPS.flatMap((group) => {
      const groupCount = reports.filter(
        (report) => (report.outcome === "unknown" ? "completed" : report.outcome) === group,
      ).length;
      return groupCount === 0 ? [] : [{ group, count: groupCount }];
    });
    if (groups.length > 1) {
      return {
        source: { kind: "delegated_task", taskIds },
        outcome,
        summary: joinNames(
          groups.map(
            ({ group, count: groupCount }, index) =>
              `${groupCount}${index === 0 ? ` delegated ${groupCount === 1 ? "task" : "tasks"}` : ""} ${groupVerb(group, groupCount)}`,
          ),
        ),
      };
    }
  }
  const labels = reports.flatMap((report) => reportLabel(report.label) ?? []);
  const count =
    !isWaveNotice && delegatedByRun > taskIds.length
      ? `${taskIds.length} of ${delegatedByRun}`
      : `${taskIds.length}`;
  return {
    source: { kind: "delegated_task", taskIds },
    outcome,
    summary: `${count} delegated tasks ${verb}${labels.length === 0 ? "" : `: ${labels.join(", ")}`}`,
  };
}

export function notificationTurnItem(
  item: OrchestrationV2TurnItem,
  message: Pick<OrchestrationV2ConversationMessage, "notification" | "delegatedCompletion">,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): OrchestrationV2TurnItem {
  if (item.type !== "user_message") return item;
  const notification =
    message.delegatedCompletion === undefined
      ? message.notification
      : delegatedCompletionNotification(message.delegatedCompletion, tasks, item.text);
  if (notification === undefined) return item;
  const {
    type: _type,
    messageId: _messageId,
    inputIntent: _inputIntent,
    text: _text,
    attachments: _attachments,
    createdBy: _createdBy,
    creationSource: _creationSource,
    scheduledTaskId: _scheduledTaskId,
    modelSwitch: _modelSwitch,
    ...base
  } = item;
  return { ...base, type: "notification", ...notification };
}
