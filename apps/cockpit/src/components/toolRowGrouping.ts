import type { WireOrchestrationV2ProjectedTurnItem } from "@hobotnica/contracts/cockpitWireTypes";

import { useCallback, useState } from "react";

import { extractHtmlRenderMeta, extractSentMessage } from "../state/cockpitHelpers.ts";

export function useToolExpansion() {
  const [expandedTools, setExpandedTools] = useState<ReadonlySet<string>>(() => new Set());
  const onToolExpansion = useCallback((key: string, expanded: boolean) => {
    setExpandedTools((previous) => {
      const next = new Set(previous);
      if (expanded) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  return { expandedTools, onToolExpansion };
}

/** A finished, successful (or explicitly recovered) tool row that can fold into a compact tool group. */
function isGroupableCompletedToolRow(
  row: WireOrchestrationV2ProjectedTurnItem,
  recoveredKeys?: ReadonlySet<string>,
): boolean {
  const { item } = row;
  if (item.deferredWork !== undefined) return false;
  if (item.status !== "completed" && item.status !== "failed") return false;
  const key = `${row.sourceThreadId}:${row.sourceItemId}`;
  const isRecovered = recoveredKeys?.has(key) === true;
  if (item.status === "failed" && !isRecovered) return false;

  switch (item.type) {
    case "command_execution":
      return (
        isRecovered ||
        (!item.outputIndicatesFailure && (item.exitCode === undefined || item.exitCode === 0))
      );
    case "file_search":
    case "file_change":
    case "web_search":
    case "todo_list":
      return item.status === "completed";
    case "reasoning":
      return item.status === "completed" && !item.streaming;
    case "dynamic_tool":
      return (
        item.status === "completed" &&
        extractHtmlRenderMeta(item.output) === null &&
        extractSentMessage(item.output) === null
      );
    default:
      return false;
  }
}

/** A completed, plain mid-turn narration row eligible to bridge consecutive tool rows in a run. */
function isBridgeableNarrationRow(row: WireOrchestrationV2ProjectedTurnItem): boolean {
  const { item } = row;
  if (item.type !== "assistant_message") return false;
  if (item.deferredWork !== undefined) return false;
  if (item.status !== "completed") return false;
  if (item.streaming) return false;
  if (item.phase === "final_answer") return false;
  if (item.attachments && item.attachments.length > 0) return false;
  return true;
}

/**
 * Folds consecutive groupable tool rows into groups. A run never spans two runs or two source
 * threads, and a lone groupable row stays a plain entry. When `bridgeRowOf` identifies a completed,
 * plain mid-turn narration row inside the same run and source thread, it bridges across tool rows
 * only when preceded and followed by groupable tool rows; trailing narration flushes out standalone.
 */
export function groupToolRuns<Entry, Group>(
  entries: Iterable<Entry>,
  groupableRowOf: (entry: Entry) => WireOrchestrationV2ProjectedTurnItem | null,
  makeGroup: (run: ReadonlyArray<Entry>) => Group,
  expandedTools?: ReadonlySet<string>,
  bridgeRowOf?: (entry: Entry) => WireOrchestrationV2ProjectedTurnItem | null,
  recoveredKeys?: ReadonlySet<string>,
): Array<Entry | Group> {
  const grouped: Array<Entry | Group> = [];
  let run: Entry[] = [];
  let pendingBridge: Entry[] = [];
  let runHead: WireOrchestrationV2ProjectedTurnItem | null = null;
  let toolCount = 0;

  const flush = () => {
    if (toolCount === 1) grouped.push(run[0]!);
    else if (toolCount > 1) grouped.push(makeGroup(run));
    for (const bridged of pendingBridge) grouped.push(bridged);
    run = [];
    pendingBridge = [];
    runHead = null;
    toolCount = 0;
  };

  for (const entry of entries) {
    const row = groupableRowOf(entry);
    // Keep the focused button and its details mounted through completion and prepends.
    if (row !== null && expandedTools?.size) {
      const key = `${row.sourceThreadId}:${row.sourceItemId}`;
      if (expandedTools.has(`tool-group:${key}`)) flush();
      if (expandedTools.has(key)) {
        flush();
        grouped.push(entry);
        continue;
      }
    }
    if (row !== null && isGroupableCompletedToolRow(row, recoveredKeys)) {
      if (
        runHead !== null &&
        (runHead.item.runId !== row.item.runId || runHead.sourceThreadId !== row.sourceThreadId)
      ) {
        flush();
      }
      if (pendingBridge.length > 0) {
        run.push(...pendingBridge);
        pendingBridge = [];
      }
      runHead ??= row;
      run.push(entry);
      toolCount += 1;
      continue;
    }

    if (runHead !== null && bridgeRowOf !== undefined) {
      const bridgeRow = bridgeRowOf(entry);
      if (
        bridgeRow !== null &&
        isBridgeableNarrationRow(bridgeRow) &&
        bridgeRow.item.runId === runHead.item.runId &&
        bridgeRow.sourceThreadId === runHead.sourceThreadId
      ) {
        const key = `${bridgeRow.sourceThreadId}:${bridgeRow.sourceItemId}`;
        const blockedByStop =
          expandedTools !== undefined &&
          expandedTools.size > 0 &&
          (expandedTools.has(key) || expandedTools.has(`tool-group:${key}`));
        if (!blockedByStop) {
          pendingBridge.push(entry);
          continue;
        }
      }
    }

    flush();
    grouped.push(entry);
  }
  flush();
  return grouped;
}
