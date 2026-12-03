import type { WireOrchestrationV2ProjectedTurnItem } from "@hobotnica/contracts/cockpitWireTypes";

import { extractHtmlRenderMeta, extractSentMessage } from "../state/cockpitHelpers.ts";

/** A finished, successful tool row that can fold into a compact tool group. */
function isGroupableCompletedToolRow(row: WireOrchestrationV2ProjectedTurnItem): boolean {
  const { item } = row;
  if (item.deferredWork !== undefined) return false;
  if (item.status !== "completed") return false;

  switch (item.type) {
    case "command_execution":
      return !item.outputIndicatesFailure && (item.exitCode === undefined || item.exitCode === 0);
    case "file_search":
    case "file_change":
    case "web_search":
    case "todo_list":
      return true;
    case "reasoning":
      return !item.streaming;
    case "dynamic_tool":
      return (
        extractHtmlRenderMeta(item.output) === null && extractSentMessage(item.output) === null
      );
    default:
      return false;
  }
}

/**
 * Folds consecutive groupable tool rows into groups. A run never spans two runs or two source
 * threads, and a lone groupable row stays a plain entry.
 */
export function groupToolRuns<Entry, Group>(
  entries: Iterable<Entry>,
  groupableRowOf: (entry: Entry) => WireOrchestrationV2ProjectedTurnItem | null,
  makeGroup: (run: ReadonlyArray<Entry>) => Group,
): Array<Entry | Group> {
  const grouped: Array<Entry | Group> = [];
  let run: Entry[] = [];
  let runHead: WireOrchestrationV2ProjectedTurnItem | null = null;

  const flush = () => {
    if (run.length === 1) grouped.push(run[0]!);
    else if (run.length > 1) grouped.push(makeGroup(run));
    run = [];
    runHead = null;
  };

  for (const entry of entries) {
    const row = groupableRowOf(entry);
    if (row === null || !isGroupableCompletedToolRow(row)) {
      flush();
      grouped.push(entry);
      continue;
    }
    if (
      runHead !== null &&
      (runHead.item.runId !== row.item.runId || runHead.sourceThreadId !== row.sourceThreadId)
    ) {
      flush();
    }
    runHead ??= row;
    run.push(entry);
  }
  flush();
  return grouped;
}
