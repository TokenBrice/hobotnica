import type { WireCommandOutputFrame } from "@hobotnica/contracts/cockpitWireTypes";
import { TERMINAL_OUTPUT_TAIL_CHARS } from "@hobotnica/shared/wireConstants";

import type { CommandOutputTail } from "./types.ts";

function foldCarriageReturnLine(line: string): string {
  if (!line.includes("\r")) return line;
  const frames = line.split("\r");
  let row = "";
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    let frame = frames[index]!;
    const clearMatch = /^\u001b\[(?:0|2)?K/u.exec(frame);
    if (clearMatch !== null) {
      frame = frame.slice(clearMatch[0].length);
      if (frame.length > row.length) {
        row += frame.slice(row.length).replace(/^[\udc00-\udfff]/u, " ");
      }
      break;
    }
    if (frame.length > row.length) {
      row += frame.slice(row.length).replace(/^[\udc00-\udfff]/u, " ");
    }
  }
  return row;
}

function tailCommandOutput(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let start = text.length - maxChars;
  const newline = text.indexOf("\n", start);
  // Drop the partial first line unless that would discard most of the tail.
  if (newline !== -1 && newline - start < maxChars / 4) {
    return { text: text.slice(newline + 1), truncated: true };
  }
  const first = text.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return { text: text.slice(start), truncated: true };
}

function foldCommandOutputChunk(
  existingText: string,
  previousTrailingCr: boolean,
  chunk: string,
  maxChars = TERMINAL_OUTPUT_TAIL_CHARS,
): {
  readonly text: string;
  readonly trailingCr: boolean;
  readonly truncated: boolean;
} {
  let raw = previousTrailingCr ? `\r${chunk}` : chunk;
  let trailingCr = false;
  if (raw.endsWith("\r")) {
    trailingCr = true;
    raw = raw.slice(0, -1);
  }
  const normalized = raw.replaceAll("\r\n", "\n");
  const lastNewline = existingText.lastIndexOf("\n");
  const prefix = lastNewline === -1 ? "" : existingText.slice(0, lastNewline + 1);
  const currentLine = lastNewline === -1 ? existingText : existingText.slice(lastNewline + 1);
  const mergedLines = (currentLine + normalized).split("\n").map(foldCarriageReturnLine).join("\n");
  const tailed = tailCommandOutput(prefix + mergedLines, maxChars);
  return {
    text: tailed.text,
    trailingCr,
    truncated: tailed.truncated,
  };
}

/** Folds one output frame into the item's tail; `trailingCr` carries a split `\r\n` across frames. */
export function applyCommandOutputFrame(
  existing: CommandOutputTail | undefined,
  trailingCr: boolean,
  threadId: string,
  itemId: string,
  frame: WireCommandOutputFrame,
): { readonly tail: CommandOutputTail; readonly trailingCr: boolean } {
  const replace = frame.kind === "replace";
  const folded = foldCommandOutputChunk(
    replace ? "" : (existing?.text ?? ""),
    replace ? false : trailingCr,
    frame.text,
  );
  const frameDroppedLines =
    typeof frame.droppedLines === "number" &&
    Number.isFinite(frame.droppedLines) &&
    frame.droppedLines > 0
      ? Math.floor(frame.droppedLines)
      : undefined;
  const droppedLines = replace
    ? frameDroppedLines
    : frameDroppedLines !== undefined
      ? Math.max(existing?.droppedLines ?? 0, frameDroppedLines)
      : existing?.droppedLines;
  return {
    trailingCr: folded.trailingCr,
    tail: {
      itemId,
      threadId,
      text: folded.text,
      truncated:
        (replace ? frame.truncated : (existing?.truncated ?? false)) ||
        frame.truncated ||
        folded.truncated,
      ...(droppedLines === undefined ? {} : { droppedLines }),
      running: frame.running,
    },
  };
}

/** Store key for one command item's live tail: local item IDs repeat across source threads. */
export function commandOutputKey(threadId: string, itemId: string): string {
  return `${threadId}\u0000${itemId}`;
}
