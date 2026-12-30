import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import { HANDOFF_COMMAND_OUTPUT_CHARS } from "@hobotnica/provider-core/server/handoffBudget";

// A fork inherits its source's history before it has messages of its own,
// unless a portable handoff's budget left none of that history to deliver.
export const inheritsForkConversation = ({
  thread,
  contextTransfers,
  contextHandoffs,
}: Pick<OrchestrationV2ThreadProjection, "thread" | "contextTransfers" | "contextHandoffs">) => {
  if (thread.forkedFrom?.type !== "run") return false;
  const resolution = contextTransfers.find(
    (transfer) => transfer.type === "fork" && transfer.targetThreadId === thread.id,
  )?.resolution;
  return (
    resolution?.strategy !== "portable_context" ||
    contextHandoffs.some(
      (handoff) =>
        handoff.id === resolution.contextHandoffId && (handoff.history?.messages.length ?? 0) > 0,
    )
  );
};

/** The types `historicalMessage` renders. */
export const HANDOFF_HISTORY_ITEM_TYPES = [
  "user_message",
  "assistant_message",
  "command_execution",
  "error",
  "run_interrupt_result",
  "file_change",
  "proposed_plan",
  "subagent",
  "todo_list",
  "compaction",
  "dynamic_tool",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

const HANDOFF_TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
] satisfies ReadonlyArray<(typeof HANDOFF_HISTORY_ITEM_TYPES)[number]>);

// A handoff holds at most 64 KB and one item's header alone costs about 250 bytes, so the newest
// rows of one tool type can already fill it.
const HANDOFF_TOOL_ITEMS_READ = 256;

/** The tool rows of `rows` (oldest first) that are too old to fit in a handoff. */
export function toolRowsPastHandoff<Row extends { readonly type: string }>(
  rows: ReadonlyArray<Row>,
): ReadonlySet<Row> {
  const past = new Set<Row>();
  const read = new Map<string, number>();
  for (const row of rows.toReversed()) {
    if (!HANDOFF_TOOL_ITEM_TYPES.has(row.type)) continue;
    const count = read.get(row.type) ?? 0;
    if (count >= HANDOFF_TOOL_ITEMS_READ) past.add(row);
    else read.set(row.type, count + 1);
  }
  return past;
}

// V8 slices keep the whole source string alive; a copy does not.
const copyText = (text: string) => Buffer.from(text, "utf16le").toString("utf16le");

const HANDOFF_COMMAND_INPUT_CHARS = 2_000;

const limitCommandInput = (text: string) =>
  text.length <= HANDOFF_COMMAND_INPUT_CHARS
    ? text
    : copyText(
        `${text.slice(0, HANDOFF_COMMAND_INPUT_CHARS).replace(/[\uD800-\uDBFF]$/u, "")}\n[truncated]`,
      );

// The budget counts at least one token per character, so a text longer than the token cap never
// fits whole. The excerpt that replaces it keeps both ends, so only its middle can go early.
const limitSubagentText = (text: string, tokenCap: number) => {
  if (text.length <= tokenCap) return text;
  const half = Math.floor(tokenCap / 2);
  const head = text.slice(0, half).replace(/[\uD800-\uDBFF]$/u, "");
  const tail = text.slice(-half).replace(/^[\uDC00-\uDFFF]/u, "");
  return copyText(`${head}\n[Middle of subagent text omitted.]\n${tail}`);
};

/** Drops the bodies no handoff or digest renders and shortens the ones they do. */
export function compactHandoffItem(
  item: OrchestrationV2TurnItem,
  tokenCap: number,
): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution": {
      // One extra unit lets limitCommandOutput still see that the output was cut.
      const keep = HANDOFF_COMMAND_OUTPUT_CHARS + 1;
      return {
        ...item,
        input: limitCommandInput(item.input),
        title: item.title === null ? null : limitCommandInput(item.title),
        ...(item.output !== undefined && item.output.length > keep
          ? { output: copyText(item.output.slice(-keep)) }
          : {}),
      };
    }
    case "file_change": {
      const { diffStr: _diff, oldStr: _old, newStr: _new, ...paths } = item;
      return paths;
    }
    case "dynamic_tool": {
      const { output: _output, ...tool } = item;
      return { ...tool, input: null };
    }
    case "file_search":
    case "web_search": {
      const { results: _results, ...search } = item;
      return search;
    }
    case "reasoning":
      return { ...item, text: "" };
    case "subagent": {
      // `historicalMessage` renders only the first of result, progress and prompt that is set.
      const { progress, ...subagent } = item;
      if (item.result !== null)
        return { ...subagent, prompt: "", result: limitSubagentText(item.result, tokenCap) };
      if (progress !== undefined)
        return { ...subagent, prompt: "", progress: limitSubagentText(progress, tokenCap) };
      return { ...subagent, prompt: limitSubagentText(item.prompt, tokenCap) };
    }
    default:
      return item;
  }
}
