import { getT, type Translator } from "../i18n/index.ts";
import { appendMarkdownToDraftText } from "../state/gitHobotnicaDraft.ts";

export interface QuoteTarget {
  readonly threadId: string;
  readonly projectId: string;
  readonly pane: number;
  readonly title: string;
  readonly project: string;
  readonly branch: string | null;
}

export interface QuoteSource {
  readonly title: string;
  readonly project: string;
  readonly branch: string | null;
}

export interface QuoteExcerpt {
  readonly key: string;
  readonly kind: "selection" | "reply" | "code";
  readonly label: string;
  readonly text: string;
}

const MAX_QUOTE_CHARS = 6_000;

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu,
    "[private key removed]",
  ],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/gu, "[secret removed]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/gu, "[secret removed]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/gu, "[secret removed]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/gu, "[secret removed]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, "[secret removed]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/gu, "[secret removed]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, "[token removed]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gu, "$1 [secret removed]"],
  [
    /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)[A-Z0-9_]*)(\s*[:=]\s*)(["']?)[^\s"']{6,}\3/gu,
    "$1$2$3[secret removed]$3",
  ],
  [
    /\b((?:password|passwd|secret|token|api[_-]?key)\w*["']?\s*[:=]\s*)(["'])[^"'\s]{8,}\2/giu,
    "$1$2[secret removed]$2",
  ],
];

const SIGNED_QUERY_PARAM =
  /(?:^|[?&#])(?:x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential)|signature|sig|se|sp|sv|token|access_token|auth|key|expires|policy|key-pair-id|hmac)=/iu;
const URL_PATTERN = /\b(?:https?|wss?):\/\/[^\s<>()"'`\]]+/giu;

function redactUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.username !== "" || parsed.password !== "") return "[signed URL removed]";
  return SIGNED_QUERY_PARAM.test(parsed.search) || SIGNED_QUERY_PARAM.test(parsed.hash)
    ? "[signed URL removed]"
    : url;
}

/** Strips content that must never leave its own thread: secrets, signed URLs, embedded controls and file embeds. */
function sanitizeQuoteText(text: string): string {
  let next = text.replace(/\r\n?/gu, "\n");
  next = next.replace(/<(script|style|iframe|object|embed)\b[\s\S]*?(?:<\/\1\s*>|$)/giu, "");
  next = next.replace(
    /<\/?(?:button|input|form|select|option|textarea|iframe|script|style|object|embed|dialog|details|summary)\b[^>]*>/giu,
    "",
  );
  // Markdown images render local files and attachments inline; keep only their alt text.
  next = next.replace(/!\[([^\]]*)\]\([^)]*\)/gu, (_match, alt: string) =>
    alt.trim() === "" ? "[image]" : `[image: ${alt.trim()}]`,
  );
  for (const [pattern, replacement] of SECRET_PATTERNS) next = next.replace(pattern, replacement);
  next = next.replace(URL_PATTERN, redactUrl);
  return next.replace(/\n{3,}/gu, "\n\n").trim();
}

function clampExcerpt(text: string): string {
  if (text.length <= MAX_QUOTE_CHARS) return text;
  return `${text.slice(0, MAX_QUOTE_CHARS - 1).trimEnd()}…`;
}

interface CodeBlock {
  readonly language: string;
  readonly text: string;
  readonly lineCount: number;
}

function extractCodeBlocks(markdown: string): ReadonlyArray<CodeBlock> {
  const blocks: CodeBlock[] = [];
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  let open: { fence: string; language: string; start: number } | null = null;
  for (const [index, line] of lines.entries()) {
    const match = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/u.exec(line);
    if (open === null) {
      if (match) open = { fence: match[1]!, language: match[2] ?? "", start: index };
    } else if (match && match[1]!.startsWith(open.fence) && line.trim() === match[1]) {
      const body = lines.slice(open.start + 1, index);
      if (body.some((bodyLine) => bodyLine.trim() !== "")) {
        blocks.push({
          language: open.language.toLowerCase(),
          text: lines.slice(open.start, index + 1).join("\n"),
          lineCount: body.length,
        });
      }
      open = null;
    }
  }
  return blocks;
}

/** Offers the operator's selection first, then the whole reply, then each fenced code block on its own. */
export function collectQuoteExcerpts(
  markdown: string,
  selection: string | null,
  t: Translator = getT("timeline"),
): ReadonlyArray<QuoteExcerpt> {
  const excerpts: QuoteExcerpt[] = [];
  const selected = selection === null ? "" : sanitizeQuoteText(selection);
  if (selected !== "") {
    excerpts.push({
      key: "selection",
      kind: "selection",
      label: t("Selection · {count} chars", { count: selected.length }),
      text: clampExcerpt(selected),
    });
  }
  const reply = sanitizeQuoteText(markdown);
  if (reply !== "") {
    excerpts.push({
      key: "reply",
      kind: "reply",
      label: t("Whole reply"),
      text: clampExcerpt(reply),
    });
  }
  for (const [index, block] of extractCodeBlocks(markdown).entries()) {
    const text = sanitizeQuoteText(block.text);
    if (text === "") continue;
    const language = block.language === "" ? t("code") : block.language;
    excerpts.push({
      key: `code-${index}`,
      kind: "code",
      label: t(
        block.lineCount === 1
          ? "Code · {language} · {count} line"
          : "Code · {language} · {count} lines",
        { language, count: block.lineCount },
      ),
      text: clampExcerpt(text),
    });
  }
  return excerpts;
}

function oneLine(text: string): string {
  return sanitizeQuoteText(text).replace(/\s+/gu, " ").trim();
}

function formatQuoteProvenance(source: QuoteSource): string {
  const branch = source.branch ? ` (${oneLine(source.branch)})` : "";
  return `From ${oneLine(source.project)} / ${oneLine(source.title)}${branch}`;
}

/**
 * Every line, provenance included, is blockquoted so roster keywords and composer triggers inside
 * the excerpt stay inert in the destination draft.
 */
export function buildQuoteBlock(source: QuoteSource, excerpt: string): string {
  const lines = [formatQuoteProvenance(source), "", ...excerpt.split("\n")];
  return lines.map((line) => (line.trim() === "" ? ">" : `> ${line}`)).join("\n");
}

export function appendQuoteToDraft(existingText: string, block: string): string {
  return `${appendMarkdownToDraftText(existingText, block)}\n\n`;
}
