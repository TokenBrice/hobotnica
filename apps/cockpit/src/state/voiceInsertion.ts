export interface LiveVoiceAnchor {
  /** Draft without live words. The selection inside it is what the live words replace. */
  readonly baselineText: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  /** Live words inside `lastRenderedText`, or the selection until something is rendered. */
  readonly liveStart: number;
  readonly liveEnd: number;
  /** Transcript already owned by the user after an edit inside the live words. */
  readonly frozenPrefix: string;
  readonly lastRenderedText: string | null;
  readonly lastPartialText: string;
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
// Scripts written without spaces align per character.
const TOKEN =
  /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]|[^\s\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]+/gu;
const ALIGN_BAND = 24;
const MAX_ALIGN_COST_PER_WORD = 0.4;

// Symmetric quotes and backticks stay out of both sets: they may open or close.
function separator(left: string, right: string): string {
  return !left || !right || /[\s([{«„]$/u.test(left) || /^[\s.,!?;:)\]}»”]/u.test(right) ? "" : " ";
}

/** Drops the sentence period of a phrase that lands mid-sentence. Casing is never touched. */
function trimRedundantPeriod(words: string, after: string): string {
  if (!/^[^\S\r\n]*[\p{Ll}.,!?;:…)\]}»”]/u.test(after)) return words;
  if (/(?:^|\s)(?:\p{L}\.){2,}$/u.test(words)) return words;
  return words.replace(/([^\s.])\.$/u, "$1");
}

function normalizeWord(word: string): string {
  return word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
}

/** Words with the offset just past each one. Punctuation-only tokens, as in French " ?", are skipped. */
function tokenize(text: string) {
  return [...text.matchAll(TOKEN)]
    .map((match) => ({ word: normalizeWord(match[0]), end: match.index + match[0].length }))
    .filter(({ word }) => word !== "");
}

/** Banded edit distance from all of `left` to every prefix of `right`. */
function prefixDistances<T>(
  left: ArrayLike<T>,
  right: ArrayLike<T>,
  substitution: (a: T, b: T) => number,
): number[] {
  let row = Array.from({ length: right.length + 1 }, (_, j) => (j <= ALIGN_BAND ? j : Infinity));
  for (let i = 1; i <= left.length; i += 1) {
    const next = Array.from<number>({ length: right.length + 1 }).fill(Infinity);
    if (i <= ALIGN_BAND) next[0] = i;
    const last = Math.min(right.length, i + ALIGN_BAND);
    for (let j = Math.max(1, i - ALIGN_BAND); j <= last; j += 1) {
      next[j] = Math.min(
        row[j]! + 1,
        next[j - 1]! + 1,
        row[j - 1]! + substitution(left[i - 1]!, right[j - 1]!),
      );
    }
    row = next;
  }
  return row;
}

function wordCost(a: string, b: string): number {
  if (a === b) return 0;
  const letters = prefixDistances(a, b, (x, y) => (x === y ? 0 : 1)).at(-1)!;
  return Math.min(1, letters / Math.max(a.length, b.length));
}

function textAfterWords(text: string, tokens: ReturnType<typeof tokenize>, count: number): string {
  if (count === 0) return text.trim();
  const rest = text.slice(tokens[Math.min(count, tokens.length) - 1]?.end ?? 0);
  // Keep attached marks such as "-flag" or ".env".
  return rest.replace(/^(?:\s+|[,;:.!?…»)\]-]+(?=\s|$))+/u, "").trimEnd();
}

/** The part of `transcript` that follows `frozenPrefix`, or null when they no longer line up. */
function stripFrozenPrefix(transcript: string, frozenPrefix: string): string | null {
  const frozen = tokenize(frozenPrefix);
  if (!frozen.length) return transcript.trim();
  const tokens = tokenize(transcript);
  let shared = 0;
  while (shared < frozen.length && frozen[shared]!.word === tokens[shared]?.word) shared += 1;
  if (shared === frozen.length) return textAfterWords(transcript, tokens, shared);
  const rest = frozen.length - shared;
  const distances = prefixDistances(
    frozen.slice(shared).map(({ word }) => word),
    tokens.slice(shared).map(({ word }) => word),
    wordCost,
  );
  let best = 0;
  for (let j = 1; j < distances.length; j += 1) {
    const gain = distances[best]! - distances[j]!;
    if (gain > 0 || (gain === 0 && Math.abs(j - rest) <= Math.abs(best - rest))) best = j;
  }
  if (distances[best]! > frozen.length * MAX_ALIGN_COST_PER_WORD) return null;
  return textAfterWords(transcript, tokens, shared + best);
}

function wordsAfterFrozenPrefix(transcript: string, frozenPrefix: string, rawText?: string) {
  const aligned =
    stripFrozenPrefix(transcript, frozenPrefix) ??
    (rawText?.trim() ? stripFrozenPrefix(rawText, frozenPrefix) : null);
  if (aligned !== null) return aligned;
  // Nothing lines up: skip as many words as the draft already holds instead of repeating them.
  const source = rawText?.trim() ? rawText : transcript;
  return textAfterWords(source, tokenize(source), tokenize(frozenPrefix).length);
}

export function createLiveVoiceAnchor(input: {
  readonly baselineText: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}): LiveVoiceAnchor {
  const { baselineText } = input;
  const selectionStart = Math.min(baselineText.length, Math.max(0, input.selectionStart));
  const selectionEnd = Math.min(baselineText.length, Math.max(selectionStart, input.selectionEnd));
  return {
    baselineText,
    selectionStart,
    selectionEnd,
    liveStart: selectionStart,
    liveEnd: selectionEnd,
    frozenPrefix: "",
    lastRenderedText: null,
    lastPartialText: "",
  };
}

function insertWords(text: string, start: number, end: number, transcript: string) {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const words = trimRedundantPeriod(transcript.trim(), after);
  if (!words) return { text, liveStart: start, liveEnd: end, cursorOffset: start };
  const prefix = before + separator(before, words);
  const inserted = prefix + words;
  return {
    text: inserted + separator(words, after) + after,
    liveStart: prefix.length,
    liveEnd: inserted.length,
    cursorOffset: inserted.length,
  };
}

const splitsWord = (left: string, right: string) =>
  WORD_CHAR.test(left.at(-1) ?? "") && WORD_CHAR.test(right.charAt(0));

/** Moves the anchor over edits made since the last render, freezing it only if they touched the live words. */
function reconcileAnchor(anchor: LiveVoiceAnchor, currentText: string): LiveVoiceAnchor {
  const { baselineText, selectionStart, selectionEnd, liveStart, liveEnd } = anchor;
  const rendered = anchor.lastRenderedText ?? baselineText;
  if (currentText === rendered) return anchor;

  const live = rendered.slice(liveStart, liveEnd);
  const selected = baselineText.slice(selectionStart, selectionEnd);
  const head = baselineText.slice(0, selectionStart);
  const tail = baselineText.slice(selectionEnd);

  const editedBefore = (): LiveVoiceAnchor | null => {
    if (!currentText.endsWith(rendered.slice(liveStart))) return null;
    const start = currentText.length - (rendered.length - liveStart);
    const typed = currentText.slice(0, start);
    if (splitsWord(typed, live)) return null;
    // Leave our own separator out of the baseline, but keep any spacing the user typed.
    const bare = liveStart > selectionStart ? typed.replace(/ $/u, "") : typed;
    const nextHead = bare + separator(bare, live) === typed ? bare : typed;
    return {
      ...anchor,
      baselineText: nextHead + selected + tail,
      selectionStart: nextHead.length,
      selectionEnd: nextHead.length + selected.length,
      liveStart: start,
      liveEnd: start + live.length,
      lastRenderedText: anchor.lastRenderedText === null ? null : currentText,
    };
  };
  const editedAfter = (): LiveVoiceAnchor | null => {
    if (!currentText.startsWith(rendered.slice(0, liveEnd))) return null;
    const typed = currentText.slice(liveEnd);
    if (splitsWord(live, typed)) return null;
    const separated = rendered.length - liveEnd > tail.length;
    const bare = separated ? typed.replace(/^ /u, "") : typed;
    const nextTail = separator(live, bare) + bare === typed ? bare : typed;
    return {
      ...anchor,
      baselineText: head + selected + nextTail,
      lastRenderedText: anchor.lastRenderedText === null ? null : currentText,
    };
  };
  // With no live words, text typed at the caret belongs before the words still to come.
  const shifted = live ? (editedAfter() ?? editedBefore()) : (editedBefore() ?? editedAfter());
  if (shifted) return shifted;

  const suffix = rendered.slice(liveEnd);
  const caret = currentText.length - (currentText.endsWith(suffix) ? suffix.length : 0);
  return {
    baselineText: currentText,
    selectionStart: caret,
    selectionEnd: caret,
    liveStart: caret,
    liveEnd: caret,
    frozenPrefix: anchor.lastPartialText,
    lastRenderedText: anchor.lastRenderedText === null ? null : currentText,
    lastPartialText: anchor.lastPartialText,
  };
}

export function applyLiveVoiceTranscript(
  anchor: LiveVoiceAnchor,
  currentText: string,
  transcript: string,
  rawText?: string,
): {
  readonly text: string;
  readonly cursorOffset: number;
  readonly previousText: string;
  readonly nextAnchor: LiveVoiceAnchor;
  /** Where a caret in `currentText` belongs once `text` replaces it. */
  readonly mapOffset: (offset: number) => number;
} {
  const active = reconcileAnchor(anchor, currentText);
  const { text, cursorOffset, liveStart, liveEnd } = insertWords(
    active.baselineText,
    active.selectionStart,
    active.selectionEnd,
    wordsAfterFrozenPrefix(transcript, active.frozenPrefix, rawText),
  );
  return {
    text,
    cursorOffset,
    previousText: active.baselineText,
    nextAnchor: {
      ...active,
      liveStart,
      liveEnd,
      lastRenderedText: text,
      lastPartialText: transcript.trim() || active.lastPartialText,
    },
    mapOffset: (offset) => {
      if (offset <= active.liveStart) return Math.min(offset, liveStart);
      if (offset < active.liveEnd) return Math.min(offset, liveEnd);
      return Math.max(liveEnd, text.length - (currentText.length - offset));
    },
  };
}

/** The draft without its live words, or null when nothing was rendered or the user edited them. */
export function restoreLiveVoiceDraft(anchor: LiveVoiceAnchor, currentText: string): string | null {
  if (anchor.lastRenderedText === null) return null;
  const active = reconcileAnchor(anchor, currentText);
  // An edit inside the live words adopts them, so there is nothing left to take back.
  return active.baselineText === currentText && currentText !== anchor.lastRenderedText
    ? null
    : active.baselineText;
}
