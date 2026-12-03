import { splitsSurrogatePair } from "@hobotnica/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

export function clampText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const end = splitsSurrogatePair(text, maxLength - 1) ? maxLength - 2 : maxLength - 1;
  return `${text.slice(0, end)}…`;
}

export const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
