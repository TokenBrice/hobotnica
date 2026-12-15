interface VoiceInsertion {
  readonly currentText: string;
  readonly baselineText: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  readonly transcript: string;
}

function separator(left: string, right: string): string {
  return !left || !right || /[\s([{«„]$/u.test(left) || /^[\s.,!?;:)\]}»”]/u.test(right) ? "" : " ";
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
