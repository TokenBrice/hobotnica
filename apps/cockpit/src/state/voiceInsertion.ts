interface VoiceInsertion {
  readonly currentText: string;
  readonly baselineText: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  readonly transcript: string;
}

export interface LiveVoiceAnchor {
  readonly baselineText: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  readonly frozenPrefix: string;
  readonly lastRenderedText: string | null;
  readonly lastPartialText: string;
}

function separator(left: string, right: string): string {
  return !left || !right || /[\s([{«„]$/u.test(left) || /^[\s.,!?;:)\]}»”]/u.test(right) ? "" : " ";
}

function normalizeWord(word: string): string {
  return word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
}

function stripFrozenPrefix(transcript: string, frozenPrefix: string): string {
  const prefix = frozenPrefix.trim();
  const full = transcript.trim();
  if (!prefix || !full) return full;
  if (full.toLowerCase().startsWith(prefix.toLowerCase())) {
    return full.slice(prefix.length).replace(/^[\s,;:-]+/u, "");
  }
  const prefixWords = prefix.split(/\s+/u).map(normalizeWord).filter(Boolean);
  if (!prefixWords.length) return full;
  const fullTokens = [...full.matchAll(/\S+/gu)];
  let matched = 0;
  for (const token of fullTokens) {
    if (matched >= prefixWords.length) break;
    if (normalizeWord(token[0]) !== prefixWords[matched]) break;
    matched += 1;
  }
  if (matched === 0) return full;
  const last = fullTokens[matched - 1]!;
  return full.slice(last.index + last[0].length).replace(/^[\s,;:-]+/u, "");
}

export function createLiveVoiceAnchor(input: {
  readonly baselineText: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}): LiveVoiceAnchor {
  return {
    baselineText: input.baselineText,
    selectionStart: input.selectionStart,
    selectionEnd: input.selectionEnd,
    frozenPrefix: "",
    lastRenderedText: null,
    lastPartialText: "",
  };
}

export function mergeVoiceTranscript({
  currentText,
  baselineText,
  selectionStart,
  selectionEnd,
  transcript,
}: VoiceInsertion) {
  const start =
    currentText === baselineText
      ? Math.min(currentText.length, Math.max(0, selectionStart))
      : currentText.length;
  const end = Math.min(currentText.length, Math.max(start, selectionEnd));
  const words = transcript.trim();
  if (!words) return { text: currentText, cursorOffset: start };
  const before = currentText.slice(0, start);
  const after = currentText.slice(end);
  const inserted = before + separator(before, words) + words;
  return { text: inserted + separator(words, after) + after, cursorOffset: inserted.length };
}

export function applyLiveVoiceTranscript(
  anchor: LiveVoiceAnchor,
  currentText: string,
  transcript: string,
): {
  readonly text: string;
  readonly cursorOffset: number;
  readonly previousText: string;
  readonly nextAnchor: LiveVoiceAnchor;
} {
  const editedSinceLastRender =
    anchor.lastRenderedText !== null
      ? currentText !== anchor.lastRenderedText
      : currentText !== anchor.baselineText;
  const activeAnchor: LiveVoiceAnchor = editedSinceLastRender
    ? {
        baselineText: currentText,
        selectionStart: currentText.length,
        selectionEnd: currentText.length,
        frozenPrefix: anchor.lastPartialText,
        lastRenderedText: currentText,
        lastPartialText: anchor.lastPartialText,
      }
    : anchor;
  const effective = stripFrozenPrefix(transcript, activeAnchor.frozenPrefix);
  const merged = mergeVoiceTranscript({
    currentText: activeAnchor.baselineText,
    baselineText: activeAnchor.baselineText,
    selectionStart: activeAnchor.selectionStart,
    selectionEnd: activeAnchor.selectionEnd,
    transcript: effective,
  });
  return {
    text: merged.text,
    cursorOffset: merged.cursorOffset,
    previousText: activeAnchor.baselineText,
    nextAnchor: {
      ...activeAnchor,
      lastRenderedText: merged.text,
      lastPartialText: transcript.trim() || activeAnchor.lastPartialText,
    },
  };
}

export function restoreLiveVoiceDraft(anchor: LiveVoiceAnchor, currentText: string): string | null {
  if (anchor.lastRenderedText !== null && currentText === anchor.lastRenderedText) {
    return anchor.baselineText;
  }
  return null;
}
