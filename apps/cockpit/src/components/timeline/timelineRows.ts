import type {
  WireOrchestrationV2AssistantMessageTurnItem,
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2Run,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";

import type { Translator } from "../../i18n/index.ts";
import { extractHtmlRenderMeta, extractSentMessage } from "../../state/cockpitHelpers.ts";
import { formatElapsedDuration } from "../../state/elapsedTimer.ts";
import {
  isCapabilitiesLookupToolItem,
  matchDelegationToolToWave,
  type buildDelegationWaveLookups,
} from "../../state/fleetDelegationFolding.ts";
import type { FleetWaveGroup } from "../../state/fleetReducer.ts";
import { groupToolRuns } from "../toolRowGrouping.ts";

const ROW_BATCH_SIZE = 32;

export function formatWorkedDuration(
  item: WireOrchestrationV2AssistantMessageTurnItem,
  run: WireOrchestrationV2Run | null,
  t: Translator,
): string | null {
  if (item.streaming) return null;
  const startIso = run?.startedAt ?? item.startedAt;
  const endIso = item.completedAt ?? run?.completedAt ?? item.updatedAt;
  if (!startIso || !endIso) return null;
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs - startMs < 1_000) {
    return null;
  }
  return t("Worked {duration}", {
    duration: formatElapsedDuration(startMs, endMs, undefined, "detailed", t),
  });
}

function truncatePlanSnippet(text: string, maxChars = 28): string {
  const cleaned = text.trim().replace(/\s+/gu, " ");
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

function computePlanDeltaLabel(
  previousSteps: ReadonlyArray<WireOrchestrationV2PlanStep> | undefined,
  nextSteps: ReadonlyArray<WireOrchestrationV2PlanStep>,
  t: Translator,
): string {
  if (previousSteps === undefined) {
    return t(
      nextSteps.length === 1 ? "Plan created · {count} step" : "Plan created · {count} steps",
      { count: nextSteps.length },
    );
  }

  const prevStatusById = new Map<string, WireOrchestrationV2PlanStep["status"]>();
  for (const step of previousSteps) {
    prevStatusById.set(step.id, step.status);
  }

  const newlyCompleted: WireOrchestrationV2PlanStep[] = [];
  const newlyRunning: WireOrchestrationV2PlanStep[] = [];
  const newlyFailed: WireOrchestrationV2PlanStep[] = [];

  for (const step of nextSteps) {
    const prev = prevStatusById.get(step.id);
    if (prev === step.status) continue;
    if (step.status === "completed") newlyCompleted.push(step);
    else if (step.status === "running") newlyRunning.push(step);
    else if (step.status === "failed") newlyFailed.push(step);
  }

  if (newlyFailed.length > 0) {
    return t("Plan · ✕ {text}", { text: truncatePlanSnippet(newlyFailed[0]!.text) });
  }
  if (newlyCompleted.length > 0 && newlyRunning.length > 0) {
    return t("Plan · ✓ {done} → ◉ {next}", {
      done: truncatePlanSnippet(newlyCompleted[0]!.text),
      next: truncatePlanSnippet(newlyRunning[0]!.text),
    });
  }
  if (newlyCompleted.length > 0) {
    const allDone =
      nextSteps.length > 0 &&
      nextSteps.every((step) => step.status === "completed" || step.status === "skipped");
    if (allDone) {
      return t("Plan completed · {done}/{total}", {
        done: nextSteps.length,
        total: nextSteps.length,
      });
    }
    return t("Plan · ✓ {text}", { text: truncatePlanSnippet(newlyCompleted[0]!.text) });
  }
  if (newlyRunning.length > 0) {
    return t("Plan · ◉ {text}", { text: truncatePlanSnippet(newlyRunning[0]!.text) });
  }
  return t(
    nextSteps.length === 1 ? "Plan updated · {count} step" : "Plan updated · {count} steps",
    { count: nextSteps.length },
  );
}

/** Labels each plan update with what changed since the same plan's previous row. */
export function computePlanDeltaLabels(
  rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
  t: Translator,
): ReadonlyMap<string, string> {
  const deltas = new Map<string, string>();
  const lastStepsByPlanId = new Map<string, ReadonlyArray<WireOrchestrationV2PlanStep>>();
  for (const row of rows) {
    if (row.item.type !== "todo_list") continue;
    const key = `${row.sourceThreadId}:${row.sourceItemId}`;
    const previousSteps = lastStepsByPlanId.get(row.item.planId);
    deltas.set(key, computePlanDeltaLabel(previousSteps, row.item.steps, t));
    lastStepsByPlanId.set(row.item.planId, row.item.steps);
  }
  return deltas;
}

export function isFailedToolItem(item: WireOrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "command_execution":
      return (
        item.status !== "cancelled" &&
        item.status !== "interrupted" &&
        (item.status === "failed" ||
          Boolean(item.outputIndicatesFailure) ||
          (item.exitCode !== undefined && item.exitCode !== 0))
      );
    case "dynamic_tool":
    case "file_change":
    case "file_search":
    case "web_search":
      return item.status === "failed";
    case "todo_list":
      return item.steps.some((step) => step.status === "failed");
    default:
      return false;
  }
}

const READ_TOOL_NAMES = new Set(["read", "read file", "read_file", "readfile"]);
const SEARCH_TOOL_NAMES = new Set(["grep", "glob", "ls", "search"]);

interface EditedFileChip {
  readonly path: string;
  readonly base: string;
  readonly rowKey: string;
}

function fileBasename(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return slash >= 0 ? filePath.slice(slash + 1) : filePath;
}

function commandRecoveryKey(input: string): string | null {
  // Keep cd prefixes, environment, and all arguments. Quoted or escaped whitespace can be significant.
  const command = input.trim();
  if (!command) return null;
  return /["'`\\]/u.test(command) ? command : command.replace(/[ \t]+/gu, " ");
}

/** Identifies failed command rows recovered by a later passing run of the same command or clean completion. */
export function computeRecoveredFailureKeys(
  rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
  runsById: ReadonlyMap<string, WireOrchestrationV2Run>,
): ReadonlySet<string> {
  const recovered = new Set<string>();
  const succeededLaterByRunAndKey = new Map<string, number>();
  const latestFinalAnswerIndexByRun = new Map<string, number>();

  for (let index = 0; index < rows.length; index += 1) {
    const { item } = rows[index]!;
    if (item.runId === null) continue;
    if (
      item.type === "command_execution" &&
      item.status === "completed" &&
      !isFailedToolItem(item)
    ) {
      const cmdKey = commandRecoveryKey(item.input);
      if (cmdKey !== null) {
        succeededLaterByRunAndKey.set(`${item.runId}:${cmdKey}`, index);
      }
    } else if (
      item.type === "assistant_message" &&
      !item.streaming &&
      item.status === "completed" &&
      item.phase !== "commentary" &&
      item.phase !== "partial_answer"
    ) {
      latestFinalAnswerIndexByRun.set(item.runId, index);
    }
  }

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const { item } = row;
    if (item.type !== "command_execution" || !isFailedToolItem(item)) continue;
    if (item.runId === null) continue;
    const cmdKey = commandRecoveryKey(item.input);
    const laterPassIndex =
      cmdKey !== null ? succeededLaterByRunAndKey.get(`${item.runId}:${cmdKey}`) : undefined;
    const run = runsById.get(item.runId);
    const runCompletedCleanly =
      run?.status === "completed" && (latestFinalAnswerIndexByRun.get(item.runId) ?? -1) > index;
    if ((laterPassIndex !== undefined && laterPassIndex > index) || runCompletedCleanly) {
      recovered.add(`${row.sourceThreadId}:${row.sourceItemId}`);
    }
  }
  return recovered;
}

type ToolGroupKind = "command" | "file_search" | "file_change" | "web_search" | "mixed";

export function summarizeToolGroup(
  rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
  t: Translator,
  recoveredFailureKeys?: ReadonlySet<string>,
): {
  readonly label: string;
  readonly kind: ToolGroupKind;
  readonly hasFailure: boolean;
  readonly recoveredFailureCount: number;
  readonly editedFileCount: number;
  readonly editedFileChips: ReadonlyArray<EditedFileChip>;
  readonly additions: number;
  readonly deletions: number;
  readonly durationMs: number | null;
  readonly actionCount: number;
  readonly spineColors: ReadonlyArray<string>;
} {
  const toolRows = rows.filter((row) => row.item.type !== "assistant_message");
  const count = toolRows.length;
  const firstType = toolRows[0]?.item.type;
  const homogeneous =
    firstType !== undefined && toolRows.every((row) => row.item.type === firstType);

  const editedFiles = new Map<string, EditedFileChip>();
  let fallbackFileChanges = 0;
  let additions = 0;
  let deletions = 0;
  let minStartMs = Number.POSITIVE_INFINITY;
  let maxEndMs = 0;
  let hasFailure = false;
  let recoveredFailureCount = 0;

  let readCount = 0;
  let searchCount = 0;
  let commandCount = 0;
  let webSearchCount = 0;
  let planCount = 0;
  let thoughtCount = 0;
  let otherToolCount = 0;
  let noteCount = 0;

  for (const row of rows) {
    const { item } = row;
    const rowKey = `${row.sourceThreadId}:${row.sourceItemId}`;
    if (isFailedToolItem(item)) {
      if (recoveredFailureKeys?.has(rowKey)) {
        recoveredFailureCount += 1;
      } else {
        hasFailure = true;
      }
    }
    const startMs = item.startedAt ? Date.parse(item.startedAt) : Number.NaN;
    const endMs = item.completedAt ? Date.parse(item.completedAt) : Number.NaN;
    if (Number.isFinite(startMs) && startMs < minStartMs) minStartMs = startMs;
    if (Number.isFinite(endMs) && endMs > maxEndMs) maxEndMs = endMs;

    if (item.type === "assistant_message") {
      noteCount += 1;
      continue;
    }
    switch (item.type) {
      case "file_change":
        if (item.fileName) {
          if (!editedFiles.has(item.fileName)) {
            editedFiles.set(item.fileName, {
              path: item.fileName,
              base: fileBasename(item.fileName),
              rowKey,
            });
          }
        } else {
          fallbackFileChanges += 1;
        }
        additions += item.additions ?? 0;
        deletions += item.deletions ?? 0;
        break;
      case "command_execution":
        commandCount += 1;
        break;
      case "file_search":
        searchCount += 1;
        break;
      case "web_search":
        webSearchCount += 1;
        break;
      case "todo_list":
        planCount += 1;
        break;
      case "reasoning":
        thoughtCount += 1;
        break;
      case "dynamic_tool": {
        const normalizedName = item.toolName?.trim().toLowerCase() ?? "";
        if (READ_TOOL_NAMES.has(normalizedName)) {
          readCount += 1;
        } else if (SEARCH_TOOL_NAMES.has(normalizedName)) {
          searchCount += 1;
        } else {
          otherToolCount += 1;
        }
        break;
      }
      default:
        otherToolCount += 1;
        break;
    }
  }

  const editedFileChips = Array.from(editedFiles.values());
  const editedFileCount = editedFiles.size + fallbackFileChanges;
  const durationMs =
    Number.isFinite(minStartMs) && maxEndMs > minStartMs && maxEndMs - minStartMs >= 1_000
      ? maxEndMs - minStartMs
      : null;

  const spineColors: string[] = [];
  if (editedFileCount > 0) spineColors.push("var(--status-success)");
  if (commandCount > 0) spineColors.push("var(--syn-cyan)");
  if (searchCount > 0 || readCount > 0) spineColors.push("var(--accent-brand)");
  if (webSearchCount > 0) spineColors.push("var(--provider-deepseek)");
  if (hasFailure) spineColors.push("var(--status-failed)");
  if (spineColors.length === 0) spineColors.push("var(--ink-faint)");

  const noteSuffix =
    noteCount > 0
      ? t(noteCount === 1 ? "{count} note" : "{count} notes", { count: noteCount })
      : null;
  const withNotes = (base: string) => (noteSuffix !== null ? `${base} · ${noteSuffix}` : base);

  const summarize = (kind: ToolGroupKind, label: string) => ({
    label,
    kind,
    hasFailure,
    recoveredFailureCount,
    editedFileCount,
    editedFileChips,
    additions,
    deletions,
    durationMs,
    actionCount: count,
    spineColors,
  });

  if (homogeneous && firstType === "command_execution") {
    return summarize(
      "command",
      withNotes(t(count === 1 ? "Ran {count} command" : "Ran {count} commands", { count })),
    );
  }
  if (homogeneous && firstType === "file_search") {
    return summarize(
      "file_search",
      withNotes(
        t(count === 1 ? "Ran {count} file search" : "Ran {count} file searches", { count }),
      ),
    );
  }
  if (homogeneous && firstType === "file_change") {
    const fileLabelCount = editedFileCount > 0 ? editedFileCount : count;
    return summarize(
      "file_change",
      withNotes(
        t(fileLabelCount === 1 ? "Edited {count} file" : "Edited {count} files", {
          count: fileLabelCount,
        }),
      ),
    );
  }
  if (homogeneous && firstType === "web_search") {
    return summarize(
      "web_search",
      withNotes(
        count === 1 ? t("Searched the web once") : t("Searched the web {count} times", { count }),
      ),
    );
  }

  // Outcome-first ordering: edits and commands lead ahead of reads and searches.
  const parts: string[] = [];
  if (editedFileCount > 0) parts.push(t("Edited {count}", { count: editedFileCount }));
  if (commandCount > 0) {
    parts.push(t(commandCount === 1 ? "{count} cmd" : "{count} cmds", { count: commandCount }));
  }
  if (readCount > 0) parts.push(t("Read {count}", { count: readCount }));
  if (searchCount > 0) {
    parts.push(
      t(searchCount === 1 ? "{count} search" : "{count} searches", { count: searchCount }),
    );
  }
  if (webSearchCount > 0) {
    parts.push(
      t(webSearchCount === 1 ? "{count} web search" : "{count} web searches", {
        count: webSearchCount,
      }),
    );
  }
  if (planCount > 0) {
    parts.push(t(planCount === 1 ? "{count} plan" : "{count} plans", { count: planCount }));
  }
  if (thoughtCount > 0) {
    parts.push(
      t(thoughtCount === 1 ? "{count} thought" : "{count} thoughts", { count: thoughtCount }),
    );
  }
  if (parts.length === 0) {
    return summarize(
      "mixed",
      withNotes(t(count === 1 ? "Ran {count} action" : "Ran {count} actions", { count })),
    );
  }
  if (otherToolCount > 0) {
    parts.push(
      t(otherToolCount === 1 ? "{count} tool" : "{count} tools", { count: otherToolCount }),
    );
  }
  if (noteSuffix !== null) parts.push(noteSuffix);
  return summarize("mixed", parts.join(" · "));
}

export type TurnLedgerEntry = {
  readonly kind: "turn_ledger";
  readonly key: string;
  readonly entries: ReadonlyArray<Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>>;
  readonly allRows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  readonly waveCount: number;
  readonly settledWaveSeats: number;
  readonly totalWaveSeats: number;
  readonly durationMs: number | null;
};

type RawDisplayEntry =
  | {
      readonly kind: "row";
      readonly key: string;
      readonly row: WireOrchestrationV2ProjectedTurnItem;
      readonly isNarration: boolean;
      readonly planDeltaLabel: string | undefined;
    }
  | {
      readonly kind: "wave";
      readonly key: string;
      readonly row: WireOrchestrationV2ProjectedTurnItem;
      readonly wave: FleetWaveGroup;
      readonly deferredRows: Array<WireOrchestrationV2ProjectedTurnItem>;
      readonly memberKeys: string[];
      readonly foldedDelegationTools: Array<WireOrchestrationV2DynamicToolTurnItem>;
    };

export type TimelineDisplayEntry =
  | RawDisplayEntry
  | {
      readonly kind: "tool_group";
      readonly key: string;
      readonly rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
      readonly planDeltaLabels: ReadonlyArray<string | undefined>;
    }
  | TurnLedgerEntry;

export function entryContainsRowKey(entry: TimelineDisplayEntry, key: string): boolean {
  if (entry.key === key) return true;
  if (entry.kind === "tool_group") {
    return (
      entry.key === `tool-group:${key}` ||
      entry.rows.some((row) => `${row.sourceThreadId}:${row.sourceItemId}` === key)
    );
  }
  if (entry.kind === "wave") {
    return entry.memberKeys.includes(key);
  }
  if (entry.kind === "turn_ledger") {
    return (
      entry.allRows.some((row) => `${row.sourceThreadId}:${row.sourceItemId}` === key) ||
      entry.entries.some((child) => entryContainsRowKey(child, key))
    );
  }
  return false;
}

function firstRowOfEntry(entry: TimelineDisplayEntry): WireOrchestrationV2ProjectedTurnItem {
  if (entry.kind === "tool_group") return entry.rows[0]!;
  if (entry.kind === "turn_ledger") return entry.allRows[0]!;
  return entry.row;
}

function isLedgerFoldableEntry(
  entry: Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>,
  recoveredFailureKeys: ReadonlySet<string>,
  runsById: ReadonlyMap<string, WireOrchestrationV2Run>,
  groupingStops: ReadonlySet<string>,
): boolean {
  if (groupingStops.has(entry.key)) return false;
  if (entry.kind === "tool_group") {
    return entry.rows.every((row) => {
      const rk = `${row.sourceThreadId}:${row.sourceItemId}`;
      if (groupingStops.has(rk) || groupingStops.has(`tool-group:${rk}`)) return false;
      if (row.item.deferredWork !== undefined) return false;
      return !isFailedToolItem(row.item) || recoveredFailureKeys.has(rk);
    });
  }
  if (entry.kind === "wave") {
    if (entry.deferredRows.length > 0) return false;
    if (
      entry.memberKeys.some((mk) => groupingStops.has(mk) || groupingStops.has(`tool-group:${mk}`))
    ) {
      return false;
    }
    const { wave } = entry;
    return (
      wave.activeCount === 0 &&
      wave.needsYouCount === 0 &&
      wave.failedCount === 0 &&
      wave.completedCount > 0
    );
  }
  const { row, isNarration } = entry;
  const { item } = row;
  const rk = `${row.sourceThreadId}:${row.sourceItemId}`;
  if (groupingStops.has(rk) || groupingStops.has(`tool-group:${rk}`)) return false;
  if (item.deferredWork !== undefined) return false;
  if (item.runId !== null) {
    const run = runsById.get(item.runId);
    if (
      run &&
      (run.status === "running" || run.status === "queued" || run.status === "preparing")
    ) {
      return false;
    }
  }
  if (item.type === "assistant_message") {
    return isNarration && !item.streaming && (!item.attachments || item.attachments.length === 0);
  }
  if (item.type === "error" || item.type === "user_message" || item.type === "proposed_plan") {
    return false;
  }
  if (item.type === "dynamic_tool") {
    if (extractHtmlRenderMeta(item.output) !== null || extractSentMessage(item.output) !== null) {
      return false;
    }
  }
  if (isFailedToolItem(item)) {
    return recoveredFailureKeys.has(rk);
  }
  return item.status === "completed";
}

const EMPTY_GROUPING_STOPS: ReadonlySet<string> = new Set();

function foldFinishedTurnsIntoLedgers(
  entries: ReadonlyArray<Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>>,
  recoveredFailureKeys: ReadonlySet<string>,
  runsById: ReadonlyMap<string, WireOrchestrationV2Run>,
  groupingStops: ReadonlySet<string>,
): ReadonlyArray<TimelineDisplayEntry> {
  const result: TimelineDisplayEntry[] = [];
  let index = 0;

  while (index < entries.length) {
    const current = entries[index]!;
    if (current.kind === "row" && current.row.item.type === "user_message") {
      result.push(current);
      index += 1;
      continue;
    }

    // Collect a contiguous span of work entries leading up to a concluding non-narration answer.
    const workSpan: Array<Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>> = [];
    let scan = index;
    while (scan < entries.length) {
      const candidate = entries[scan]!;
      if (candidate.kind === "row" && candidate.row.item.type === "user_message") break;
      if (
        candidate.kind === "row" &&
        candidate.row.item.type === "assistant_message" &&
        !candidate.isNarration
      ) {
        break;
      }
      workSpan.push(candidate);
      scan += 1;
    }

    const conclusion = scan < entries.length ? entries[scan] : undefined;
    const hasCleanConclusion =
      conclusion !== undefined &&
      conclusion.kind === "row" &&
      conclusion.row.item.type === "assistant_message" &&
      !conclusion.isNarration &&
      !conclusion.row.item.streaming &&
      conclusion.row.item.status === "completed";

    const conclusionRun =
      hasCleanConclusion && conclusion.row.item.runId !== null
        ? runsById.get(conclusion.row.item.runId)
        : undefined;
    const runIsActive =
      conclusionRun !== undefined &&
      (conclusionRun.status === "running" ||
        conclusionRun.status === "queued" ||
        conclusionRun.status === "preparing");

    const ledgerKey = workSpan.length > 0 ? `turn-ledger:${workSpan[0]!.key}` : "";
    const ledgerStops = groupingStops.has(ledgerKey) ? EMPTY_GROUPING_STOPS : groupingStops;

    if (
      hasCleanConclusion &&
      !runIsActive &&
      workSpan.length > 0 &&
      workSpan.every((e) => isLedgerFoldableEntry(e, recoveredFailureKeys, runsById, ledgerStops))
    ) {
      const allRows: WireOrchestrationV2ProjectedTurnItem[] = [];
      let waveCount = 0;
      let settledWaveSeats = 0;
      let totalWaveSeats = 0;
      for (const workEntry of workSpan) {
        if (workEntry.kind === "tool_group") {
          allRows.push(...workEntry.rows);
        } else if (workEntry.kind === "wave") {
          waveCount += 1;
          settledWaveSeats += workEntry.wave.completedCount;
          totalWaveSeats += workEntry.wave.agents.length;
          allRows.push(workEntry.row);
        } else {
          allRows.push(workEntry.row);
        }
      }

      // Only roll up turns with >= 2 underlying work items or a wave + tool work.
      if (allRows.length >= 2 || waveCount > 0) {
        const startIso =
          conclusionRun?.startedAt ?? allRows[0]?.item.startedAt ?? allRows[0]?.item.updatedAt;
        const endIso =
          conclusion.row.item.completedAt ??
          conclusionRun?.completedAt ??
          conclusion.row.item.updatedAt;
        const startMs = startIso ? Date.parse(startIso) : Number.NaN;
        const endMs = endIso ? Date.parse(endIso) : Number.NaN;
        const durationMs =
          Number.isFinite(startMs) && Number.isFinite(endMs) && endMs - startMs >= 1_000
            ? endMs - startMs
            : null;
        result.push({
          kind: "turn_ledger",
          key: `turn-ledger:${workSpan[0]!.key}`,
          entries: workSpan,
          allRows,
          waveCount,
          settledWaveSeats,
          totalWaveSeats,
          durationMs,
        });
        result.push(conclusion);
        index = scan + 1;
        continue;
      }
    }

    for (const workEntry of workSpan) result.push(workEntry);
    if (scan === index) {
      result.push(current);
      index += 1;
    } else {
      index = scan;
    }
  }
  return result;
}

/** Finished low-level tool rows that Synapse narrative focus folds behind a summary chip. */
function isNarrativeFoldableRow(row: WireOrchestrationV2ProjectedTurnItem): boolean {
  const { item } = row;
  if (item.deferredWork !== undefined || item.status !== "completed") return false;
  switch (item.type) {
    case "command_execution":
      return !item.outputIndicatesFailure && (item.exitCode === undefined || item.exitCode === 0);
    case "file_search":
    case "file_change":
    case "web_search":
      return true;
    case "dynamic_tool":
      // A capabilities lookup already renders as one subtle line.
      return (
        extractHtmlRenderMeta(item.output) === null &&
        extractSentMessage(item.output) === null &&
        !isCapabilitiesLookupToolItem(item)
      );
    default:
      return false;
  }
}

function sameItems<T>(previous: ReadonlyArray<T>, next: ReadonlyArray<T>): boolean {
  return previous.length === next.length && previous.every((item, index) => item === next[index]);
}

export function sameDisplayEntry(
  previous: TimelineDisplayEntry,
  next: TimelineDisplayEntry,
): boolean {
  if (previous === next) return true;
  if (previous.key !== next.key || previous.kind !== next.kind) return false;
  switch (previous.kind) {
    case "row":
      return (
        next.kind === "row" &&
        previous.row === next.row &&
        previous.isNarration === next.isNarration &&
        previous.planDeltaLabel === next.planDeltaLabel
      );
    case "tool_group":
      return (
        next.kind === "tool_group" &&
        previous.rows === next.rows &&
        previous.planDeltaLabels === next.planDeltaLabels
      );
    case "wave":
      return (
        next.kind === "wave" &&
        previous.wave === next.wave &&
        sameItems(previous.deferredRows, next.deferredRows) &&
        sameItems(previous.foldedDelegationTools, next.foldedDelegationTools)
      );
    case "turn_ledger":
      return (
        next.kind === "turn_ledger" &&
        previous.durationMs === next.durationMs &&
        previous.waveCount === next.waveCount &&
        previous.settledWaveSeats === next.settledWaveSeats &&
        previous.totalWaveSeats === next.totalWaveSeats &&
        previous.entries.length === next.entries.length &&
        previous.entries.every((child, idx) => sameDisplayEntry(child, next.entries[idx]!))
      );
  }
}

/** Returns the previous value while the next one is equal, so memoized rows keep their props. */
export function createStableSelector<T>(same: (previous: T, next: T) => boolean) {
  let held: { readonly value: T } | undefined;
  return (next: T): T => {
    if (held === undefined || !same(held.value, next)) held = { value: next };
    return held.value;
  };
}

// The batch comparison may skip these: find and scroll anchors read them from the entries.
function sameReusableEntry(previous: TimelineDisplayEntry, next: TimelineDisplayEntry): boolean {
  if (!sameDisplayEntry(previous, next)) return false;
  if (previous.kind === "wave") {
    return (
      next.kind === "wave" &&
      previous.row === next.row &&
      sameItems(previous.memberKeys, next.memberKeys)
    );
  }
  if (previous.kind === "turn_ledger") {
    return (
      next.kind === "turn_ledger" &&
      sameItems(previous.allRows, next.allRows) &&
      previous.entries.every((child, index) => sameReusableEntry(child, next.entries[index]!))
    );
  }
  return true;
}

/** Keeps unchanged entries by identity when a turn end or a new row rebuilds the whole list. */
export function createEntryReuse() {
  let held: ReadonlyArray<TimelineDisplayEntry> = [];
  return (next: ReadonlyArray<TimelineDisplayEntry>): ReadonlyArray<TimelineDisplayEntry> => {
    const previousByKey = new Map(held.map((entry) => [entry.key, entry]));
    const reused = next.map((entry) => {
      const previous = previousByKey.get(entry.key);
      return previous !== undefined && sameReusableEntry(previous, entry) ? previous : entry;
    });
    if (!sameItems(held, reused)) held = reused;
    return held;
  };
}

export function classifyNarration(rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>) {
  const narrationKeys = new Set<string>();
  let nextWork = rows.length;
  let nextRunIndex = rows.length;
  let nextDifferentRun = rows.length;
  let nextRunId: string | null = null;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const { item, sourceThreadId, sourceItemId } = rows[index]!;
    if (item.type === "user_message") {
      nextWork = nextRunIndex = nextDifferentRun = rows.length;
      nextRunId = null;
      continue;
    }
    if (item.type === "assistant_message") {
      const runBoundary =
        item.runId === null
          ? rows.length
          : item.runId === nextRunId
            ? nextDifferentRun
            : nextRunIndex;
      if (
        item.phase === "commentary" ||
        (item.phase !== "final_answer" && nextWork < runBoundary)
      ) {
        narrationKeys.add(`${sourceThreadId}:${sourceItemId}`);
      }
    }
    switch (item.type) {
      case "command_execution":
      case "file_change":
      case "file_search":
      case "web_search":
      case "dynamic_tool":
      case "subagent":
      case "reasoning":
      case "todo_list":
      case "proposed_plan":
        nextWork = index;
        break;
    }
    if (item.runId !== null) {
      if (item.runId !== nextRunId) nextDifferentRun = nextRunIndex;
      nextRunId = item.runId;
      nextRunIndex = index;
    }
  }
  return narrationKeys;
}

export function resolveSpacingClass(
  entry: TimelineDisplayEntry,
  previousEntry: TimelineDisplayEntry | undefined,
): string {
  if (previousEntry === undefined) return "";
  const isUser = entry.kind === "row" && entry.row.item.type === "user_message";
  if (isUser) return "mt-8";

  const prevIsUser = previousEntry.kind === "row" && previousEntry.row.item.type === "user_message";
  if (prevIsUser) return "mt-4";

  const isAssistant = entry.kind === "row" && entry.row.item.type === "assistant_message";
  const prevIsAssistant =
    previousEntry.kind === "row" && previousEntry.row.item.type === "assistant_message";
  if (isAssistant || prevIsAssistant) return "mt-3";

  return "mt-0.5";
}

// Streaming replacements keep the settled prefix by identity. Only the last batch needs
// the fresh text while narration, grouping, spacing and ordinal boundaries stay unchanged.
export function createLayoutSelector() {
  type Rows = ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  let layout: Rows = [];
  return (rows: Rows) => {
    if (layout === rows) return layout;
    const prev = layout.at(-1);
    const tail = rows.at(-1);
    if (
      prev &&
      tail &&
      layout.length === rows.length &&
      prev.sourceThreadId === tail.sourceThreadId &&
      prev.sourceItemId === tail.sourceItemId &&
      prev.item.ordinal === tail.item.ordinal &&
      prev.item.runId === tail.item.runId &&
      ((prev.item.type === "assistant_message" &&
        tail.item.type === "assistant_message" &&
        prev.item.phase === tail.item.phase &&
        prev.item.streaming === tail.item.streaming &&
        prev.item.status === tail.item.status) ||
        (prev.item.type === "reasoning" &&
          tail.item.type === "reasoning" &&
          prev.item.streaming &&
          tail.item.streaming))
    ) {
      let index = rows.length - 2;
      while (index >= 0 && rows[index] === layout[index]) index--;
      if (index < 0) return layout;
    }
    layout = rows;
    return rows;
  };
}

export type ToolGroupEntry = Extract<TimelineDisplayEntry, { kind: "tool_group" }>;

/** Folds projected rows into wave cards, tool groups and turn ledgers, in stream order. */
export function buildDisplayEntries({
  layoutRows,
  waveByTurnItemId,
  delegationWaveLookups,
  narrationKeys,
  planDeltaByKey,
  recoveredFailureKeys,
  runsById,
  groupingStops,
  showRawDelegationTools,
  narrativeFocus,
  foldFinishedTurns,
  toolGroups,
}: {
  readonly layoutRows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  readonly waveByTurnItemId: ReadonlyMap<string, FleetWaveGroup>;
  readonly delegationWaveLookups: ReturnType<typeof buildDelegationWaveLookups>;
  readonly narrationKeys: ReadonlySet<string>;
  readonly planDeltaByKey: ReadonlyMap<string, string>;
  readonly recoveredFailureKeys: ReadonlySet<string>;
  readonly runsById: ReadonlyMap<string, WireOrchestrationV2Run>;
  readonly groupingStops: ReadonlySet<string>;
  readonly showRawDelegationTools: boolean;
  readonly narrativeFocus: boolean;
  readonly foldFinishedTurns: boolean;
  /** Previous groups by first row; updated here so an unchanged group keeps its identity. */
  readonly toolGroups: WeakMap<WireOrchestrationV2ProjectedTurnItem, ToolGroupEntry>;
}): ReadonlyArray<TimelineDisplayEntry> {
  const rawEntries: RawDisplayEntry[] = [];
  const waveEntryById = new Map<string, Extract<RawDisplayEntry, { kind: "wave" }>>();

  for (const row of layoutRows) {
    if (row.item.type === "subagent") {
      const wave =
        waveByTurnItemId.get(row.item.id) ??
        delegationWaveLookups.waveBySubagentId.get(row.item.subagentId) ??
        (row.item.childThreadId
          ? (delegationWaveLookups.waveByChildThreadId?.get(row.item.childThreadId) ??
            delegationWaveLookups.waveBySubagentId.get(row.item.childThreadId))
          : undefined);
      if (wave !== undefined) {
        const existing = waveEntryById.get(wave.waveId);
        if (existing !== undefined) {
          existing.memberKeys.push(row.sourceThreadId + ":" + row.sourceItemId);
          if (row.item.deferredWork !== undefined) {
            existing.deferredRows.push(row);
          }
          continue;
        }
        const waveEntry: Extract<RawDisplayEntry, { kind: "wave" }> = {
          kind: "wave",
          key: `wave:${wave.waveId}:${row.sourceThreadId}:${row.sourceItemId}`,
          row,
          wave,
          memberKeys: [row.sourceThreadId + ":" + row.sourceItemId],
          deferredRows: row.item.deferredWork !== undefined ? [row] : [],
          foldedDelegationTools: [],
        };
        waveEntryById.set(wave.waveId, waveEntry);
        rawEntries.push(waveEntry);
        continue;
      }
    }

    if (!showRawDelegationTools && row.item.type === "dynamic_tool") {
      const matchedWave = matchDelegationToolToWave(row.item, delegationWaveLookups);
      if (matchedWave !== null) {
        const existing = waveEntryById.get(matchedWave.waveId);
        if (existing !== undefined) {
          existing.memberKeys.push(row.sourceThreadId + ":" + row.sourceItemId);
          existing.foldedDelegationTools.push(row.item);
          if (row.item.deferredWork !== undefined) {
            existing.deferredRows.push(row);
          }
          continue;
        }
        const waveEntry: Extract<RawDisplayEntry, { kind: "wave" }> = {
          kind: "wave",
          key: `wave:${matchedWave.waveId}:${row.sourceThreadId}:${row.sourceItemId}`,
          row,
          wave: matchedWave,
          memberKeys: [row.sourceThreadId + ":" + row.sourceItemId],
          deferredRows: row.item.deferredWork !== undefined ? [row] : [],
          foldedDelegationTools: [row.item],
        };
        waveEntryById.set(matchedWave.waveId, waveEntry);
        rawEntries.push(waveEntry);
        continue;
      }
    }

    const key = `${row.sourceThreadId}:${row.sourceItemId}`;
    rawEntries.push({
      kind: "row",
      key,
      row,
      isNarration: narrationKeys.has(key),
      planDeltaLabel: planDeltaByKey.get(key),
    });
  }

  const makeToolGroup = (
    toolRun: ReadonlyArray<Extract<RawDisplayEntry, { kind: "row" }>>,
  ): Extract<TimelineDisplayEntry, { kind: "tool_group" }> => {
    const first = toolRun[0]!;
    const previous = toolGroups.get(first.row);
    const nextRows = toolRun.map((entry) => entry.row);
    const nextLabels = toolRun.map((entry) => entry.planDeltaLabel);
    const rows = previous && sameItems(previous.rows, nextRows) ? previous.rows : nextRows;
    const planDeltaLabels =
      previous && sameItems(previous.planDeltaLabels, nextLabels)
        ? previous.planDeltaLabels
        : nextLabels;
    if (previous?.rows === rows && previous.planDeltaLabels === planDeltaLabels) {
      return previous;
    }
    const group = {
      kind: "tool_group" as const,
      key: `tool-group:${first.key}`,
      rows,
      planDeltaLabels,
    };
    toolGroups.set(first.row, group);
    return group;
  };

  const grouped = groupToolRuns(
    rawEntries,
    (entry) =>
      !showRawDelegationTools &&
      entry.kind === "row" &&
      // Narrative focus keeps plans in the stream instead of inside a tool group.
      !(narrativeFocus && entry.row.item.type === "todo_list")
        ? entry.row
        : null,
    (run) => makeToolGroup(run as ReadonlyArray<Extract<RawDisplayEntry, { kind: "row" }>>),
    groupingStops,
    (entry) =>
      !showRawDelegationTools &&
      entry.kind === "row" &&
      entry.isNarration &&
      entry.row.item.type === "assistant_message"
        ? entry.row
        : null,
    recoveredFailureKeys,
  );
  const withLoneFolds = !narrativeFocus
    ? grouped
    : // Lone tool rows fold into the same summary chip a run of them gets; an expanded row stays open.
      grouped.map((entry) =>
        entry.kind === "row" && !groupingStops.has(entry.key) && isNarrativeFoldableRow(entry.row)
          ? makeToolGroup([entry])
          : entry,
      );
  return foldFinishedTurns
    ? foldFinishedTurnsIntoLedgers(withLoneFolds, recoveredFailureKeys, runsById, groupingStops)
    : withLoneFolds;
}

// Stable ordinal boundaries keep settled batches mounted when the live tail grows or history is prepended.
export function batchDisplayEntries(
  displayEntries: ReadonlyArray<TimelineDisplayEntry>,
  hiddenCount: number,
) {
  const batches: Array<{ key: string; entries: TimelineDisplayEntry[]; firstSpacing: string }> = [];
  const occurrences = new Map<string, number>();
  let currentBucket: string | undefined;
  for (let index = hiddenCount; index < displayEntries.length; index += 1) {
    const entry = displayEntries[index]!;
    const row = firstRowOfEntry(entry);
    const bucket = `${row.sourceThreadId}:${Math.floor(row.item.ordinal / ROW_BATCH_SIZE)}`;
    if (bucket !== currentBucket) {
      const occurrence = occurrences.get(bucket) ?? 0;
      occurrences.set(bucket, occurrence + 1);
      currentBucket = bucket;
      batches.push({
        key: `${bucket}:${occurrence}`,
        entries: [],
        firstSpacing: resolveSpacingClass(
          entry,
          index === hiddenCount ? undefined : displayEntries[index - 1],
        ),
      });
    }
    batches.at(-1)!.entries.push(entry);
  }
  return batches;
}
