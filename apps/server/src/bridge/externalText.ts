export function sanitizeExternalText(value: string, maxLength: number, multiline = false) {
  return value
    .replace(/[\p{Cc}\p{Cf}]/gu, (char) =>
      multiline && (char === "\n" || char === "\t") ? char : "",
    )
    .slice(0, maxLength)
    .toWellFormed();
}

export function escapePango(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
