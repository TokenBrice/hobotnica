/**
 * The first `maxLength` UTF-16 code units, one fewer when the cut would leave half an emoji.
 * That half serializes to a lone surrogate escape, which provider JSON parsers reject.
 */
export function truncateUtf16(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const end = Math.max(0, maxLength);
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}
