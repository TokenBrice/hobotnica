import type { WireCommandOutputFrame } from "@hobotnica/contracts/cockpitWireTypes";
import { TERMINAL_OUTPUT_TAIL_CHARS } from "@hobotnica/shared/wireConstants";

import type { CommandOutputTail } from "./types.ts";

const ESC = "\u001b";
const SGR_RESET = `${ESC}[0m`;
/** The rows a cursor can reach; the server folds with the same window. */
const LIVE_ROWS = 64;
const MAX_PENDING_ESCAPE = 64;
/** A huge cursor column would otherwise pad a line past any display width. */
const MAX_CURSOR_COLUMN = 4096;

/** Line breaks, whole escape sequences and other control bytes; tabs print. */
const CONTROL =
  /(\u001b(?:\[[0-?]*[ -/]*[@-~]|[\]PX^_][^\u0007\u001b\n]*(?:\u0007|\u001b\\)|[ -/]*[0-OQ-WYZ`-~\\])|[\u0000-\u0008\n-\u001f\u007f-\u009f])/u;
const UNFINISHED =
  /(?:\u001b(?:\[[0-?]*[ -/]*|[\]PX^_][^\u0007\u001b\n]*\u001b?|[ -/]*)?|[\ud800-\udbff])$/;
const CSI = new RegExp(`^${ESC}\\[([\\d;]*)([@-~])$`, "u");
const SGR = new RegExp(`${ESC}\\[([\\d;]*)m`, "u");
const ZERO_WIDTH = /[\p{Mark}\p{Default_Ignorable_Code_Point}]/u;
// Close enough to the server's width table for live redraws; the final frame is folded there.
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f900}-\u{1faff}\u{20000}-\u{3fffd}]/u;

/** Where the next raw chunk continues: its text alone cannot say what a redraw overwrites. */
export interface CommandOutputCursor {
  /** Trailing rows of the text the cursor can still reach. */
  readonly rows: number;
  /** Rows between the cursor and the last one. */
  readonly up: number;
  /** Null at the end of the row. */
  readonly column: number | null;
  /** SGR parameters in force. */
  readonly pen: string;
  /** An unfinished escape or surrogate pair. */
  readonly pending: string;
  readonly saved: { readonly up: number; readonly column: number } | null;
}

const START: CommandOutputCursor = {
  rows: 1,
  up: 0,
  column: null,
  pen: "",
  pending: "",
  saved: null,
};

/** One terminal column; the second column of a wide character holds an empty text. */
interface Cell {
  readonly text: string;
  readonly pen: string;
}

const BLANK: Cell = { text: " ", pen: "" };

function applySgr(pen: string, params: string): string {
  const styles = new Map<string, string>();
  const codes = `${pen === "" ? "0" : pen};${params === "" ? "0" : params}`.split(";");
  for (let index = 0; index < codes.length; index += 1) {
    const code = Number(codes[index]);
    if (code === 0) styles.clear();
    else if (code === 38 || code === 48) {
      const length = codes[index + 1] === "2" ? 5 : codes[index + 1] === "5" ? 3 : 2;
      if (length > 2) {
        styles.set(code === 38 ? "fg" : "bg", codes.slice(index, index + length).join(";"));
      }
      index += length - 1;
    } else if (code === 39) styles.delete("fg");
    else if (code === 49) styles.delete("bg");
    else if ((code >= 30 && code < 38) || (code >= 90 && code < 98)) styles.set("fg", `${code}`);
    else if ((code >= 40 && code < 48) || (code >= 100 && code < 108)) styles.set("bg", `${code}`);
    else if (code > 0 && code < 10) styles.set(`${code}`, `${code}`);
    else if (code === 22) {
      styles.delete("1");
      styles.delete("2");
    } else if (code > 22 && code < 30) styles.delete(`${code - 20}`);
  }
  return [...styles.values()].join(";");
}

/** Every styled run closes itself, so a tail cut between rows never leaks a style. */
const styled = (pen: string, text: string) =>
  pen === "" || text === "" ? text : `${ESC}[0;${pen}m${text}${SGR_RESET}`;

function characterWidth(character: string): number {
  if (character < "\u0300") return 1;
  if (ZERO_WIDTH.test(character)) return 0;
  return WIDE.test(character) ? 2 : 1;
}

/** Blanks both halves of a wide character that a write or erase at `column` splits. */
function splitWideCell(cells: Cell[], column: number): void {
  const cell = cells[column];
  if (column > 0 && cell?.text === "") cells[column - 1] = cells[column] = { ...cell, text: " " };
}

function writeCells(cells: Cell[], start: number, text: string, pen: string): number {
  let column = start;
  while (cells.length < column) cells.push(BLANK);
  for (const character of text) {
    const width = characterWidth(character);
    if (width === 0) {
      const base = cells[column - 1]?.text === "" ? column - 2 : column - 1;
      const cell = cells[base];
      if (cell !== undefined) cells[base] = { ...cell, text: cell.text + character };
      continue;
    }
    splitWideCell(cells, column);
    splitWideCell(cells, column + width);
    cells[column] = { text: character, pen };
    if (width === 2) cells[column + 1] = { text: "", pen };
    column += width;
  }
  return column;
}

function readCells(line: string): Cell[] {
  const cells: Cell[] = [];
  let pen = "";
  line.split(SGR).forEach((part, index) => {
    if (index % 2 === 1) pen = applySgr(pen, part);
    else writeCells(cells, cells.length, part, pen);
  });
  return cells;
}

function serializeCells(cells: ReadonlyArray<Cell>): string {
  let line = "";
  let run = "";
  let pen = "";
  for (const cell of cells) {
    if (cell.pen !== pen) {
      line += styled(pen, run);
      run = "";
      pen = cell.pen;
    }
    run += cell.text;
  }
  return line + styled(pen, run);
}

function foldTerminalChunk(
  existing: string,
  cursor: CommandOutputCursor,
  chunk: string,
): { readonly text: string; readonly cursor: CommandOutputCursor } {
  let input = cursor.pending + chunk;
  let pending = UNFINISHED.exec(input)?.[0] ?? "";
  input = input.slice(0, input.length - pending.length);
  if (pending.length > MAX_PENDING_ESCAPE) {
    // A long title or link stays hidden until it ends; keep only what identifies it.
    pending = pending[1] === "[" ? "" : pending.slice(0, 2) + (pending.endsWith(ESC) ? ESC : "");
  }

  let split = existing.length;
  for (let row = 0; row < cursor.rows; row += 1) {
    split = split <= 0 ? -1 : existing.lastIndexOf("\n", split - 1);
    if (split === -1) break;
  }
  let head = existing.slice(0, split + 1);
  let rows = existing.slice(split + 1).split("\n");
  let row = Math.max(0, rows.length - 1 - cursor.up);
  let column = cursor.column;
  let pen = cursor.pen;
  let saved = cursor.saved && {
    row: Math.max(0, rows.length - 1 - cursor.saved.up),
    column: cursor.saved.column,
  };
  // Most output only appends, so a row is taken apart only when a redraw touches it.
  let cells: Cell[] | null = null;

  const edit = () => {
    cells ??= readCells(rows[row]!);
    column ??= cells.length;
    return { cells, column };
  };
  const commit = () => {
    if (cells !== null) rows[row] = serializeCells(cells);
    cells = null;
  };
  const moveTo = (nextRow: number, nextColumn: number) => {
    commit();
    row = Math.max(0, Math.min(rows.length - 1, nextRow));
    column = Math.max(0, Math.min(MAX_CURSOR_COLUMN, nextColumn));
  };
  const print = (text: string) => {
    if (cells === null && (column === null || (column === 0 && rows[row] === ""))) {
      rows[row] += styled(pen, text);
      column = null;
      return;
    }
    const at = edit();
    column = writeCells(at.cells, at.column, text, pen);
  };
  const eraseLine = (mode: number) => {
    const at = edit();
    if (mode === 2) at.cells.length = 0;
    else if (mode === 1) {
      const end = Math.min(at.column + 1, at.cells.length);
      splitWideCell(at.cells, end);
      for (let index = 0; index < end; index += 1) at.cells[index] = BLANK;
    } else if (at.column < at.cells.length) {
      splitWideCell(at.cells, at.column);
      at.cells.length = at.column;
    }
  };
  const eraseDisplay = (mode: number) => {
    if (mode === 3) head = "";
    else if (mode === 2) {
      cells = null;
      rows = [""];
      row = 0;
      column = null;
    } else {
      eraseLine(mode);
      commit();
      if (mode === 0) rows.length = row + 1;
      else rows.fill("", 0, row);
    }
  };
  const control = (sequence: string) => {
    if (sequence === "\n") {
      commit();
      row += 1;
      if (row === rows.length) rows.push("");
      column = 0;
      while (rows.length > LIVE_ROWS) {
        head += `${rows.shift()!}\n`;
        row -= 1;
        if (saved !== null) saved.row = Math.max(0, saved.row - 1);
      }
      return;
    }
    if (sequence === "\r") {
      column = 0;
      return;
    }
    if (sequence === "\b") {
      column = Math.max(0, edit().column - 1);
      return;
    }
    if (sequence === `${ESC}7` || sequence === `${ESC}[s`) {
      saved = { row, column: edit().column };
      return;
    }
    if (sequence === `${ESC}8` || sequence === `${ESC}[u`) {
      if (saved !== null) moveTo(saved.row, saved.column);
      return;
    }
    if (sequence === `${ESC}M`) {
      moveTo(row - 1, edit().column);
      return;
    }
    const csi = CSI.exec(sequence);
    if (csi === null) return;
    const params = csi[1]!;
    const final = csi[2]!;
    if (final === "m") {
      pen = applySgr(pen, params);
      return;
    }
    const numbers = params.split(";").map(Number);
    if (final === "K") return eraseLine(numbers[0]!);
    if (final === "J") return eraseDisplay(numbers[0]!);
    if (!"ABCDEFGHf".includes(final)) return;
    const count = numbers[0] || 1;
    const at = edit().column;
    if (final === "A") moveTo(row - count, at);
    else if (final === "B") moveTo(row + count, at);
    else if (final === "C") moveTo(row, at + count);
    else if (final === "D") moveTo(row, at - count);
    else if (final === "E") moveTo(row + count, 0);
    else if (final === "F") moveTo(row - count, 0);
    else if (final === "G") moveTo(row, count - 1);
    else moveTo(count - 1, (numbers[1] || 1) - 1);
  };

  input.split(CONTROL).forEach((part, index) => {
    if (index % 2 === 1) control(part);
    else if (part !== "") print(part);
  });
  commit();
  return {
    text: head + rows.join("\n"),
    cursor: {
      rows: rows.length,
      up: rows.length - 1 - row,
      column,
      pen,
      pending,
      saved: saved && { up: rows.length - 1 - saved.row, column: saved.column },
    },
  };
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

/** Folds one output frame into the item's tail; `cursor` is the previous frame's result. */
export function applyCommandOutputFrame(
  existing: CommandOutputTail | undefined,
  cursor: CommandOutputCursor | undefined,
  threadId: string,
  itemId: string,
  frame: WireCommandOutputFrame,
): { readonly tail: CommandOutputTail; readonly cursor: CommandOutputCursor } {
  const replace = frame.kind === "replace";
  const folded = foldTerminalChunk(
    replace ? "" : (existing?.text ?? ""),
    replace || cursor === undefined ? START : cursor,
    frame.text,
  );
  const tailed = tailCommandOutput(folded.text, TERMINAL_OUTPUT_TAIL_CHARS);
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
    cursor: folded.cursor,
    tail: {
      itemId,
      threadId,
      text: tailed.text,
      truncated:
        (replace ? frame.truncated : (existing?.truncated ?? false)) ||
        frame.truncated ||
        tailed.truncated,
      ...(droppedLines === undefined ? {} : { droppedLines }),
      running: frame.running,
    },
  };
}

/** Store key for one command item's live tail: local item IDs repeat across source threads. */
export function commandOutputKey(threadId: string, itemId: string): string {
  return `${threadId}\u0000${itemId}`;
}
