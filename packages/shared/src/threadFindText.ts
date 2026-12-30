import {
  artifactTemplateFromHastProperties,
  codexArtifactTemplatePresentationLabel,
} from "./codexArtifactTemplates.ts";
import { buildFileLinkParentSuffixByPath, fileLinkLabel } from "./fileLinks.ts";
import {
  classifyMarkdownImageSource,
  isMarkdownFileLinkLabel,
  inlineCodeFilePathCandidate,
  resolveMarkdownFileLink,
  shouldRenderMarkdownImageAsFileLink,
} from "./markdownLinks.ts";
import { mediaKindFromPath } from "./mediaPreview.ts";
import { stripLegacyContextMarkers } from "./composerContextLegacy.ts";
import {
  isAttachmentOnlyBootstrapPrompt,
  parseComposerContextHref,
} from "./composerContextReferences.ts";
import { parseAssistantCitationHref } from "./assistantCitations.ts";
import type { OrchestrationV2ConversationMessage } from "@hobotnica/contracts";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "./proposedPlanText.ts";
import {
  chatMarkdownImageSource,
  markdownTree,
  type ChatMarkdownImageProperties,
} from "./markdownText.ts";

const THREAD_FIND_BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
]);

interface TextTree {
  readonly type: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly properties?: ChatMarkdownImageProperties & {
    readonly href?: unknown;
    readonly dataInlineCode?: unknown;
  };
  readonly children?: ReadonlyArray<TextTree>;
}

// Anything that could start Markdown, an autolink, a file link, an entity, or a Codex directive,
// or whose surrounding whitespace the parser trims.
const PLAIN_TEXT_DISQUALIFIER =
  /[^\S \n]|[\u0000-\u0009\u000B-\u001F\u007F*~[\]{}<>&\\/|@]|(?:^|\n)(?: |[#>=+:-]|\d{1,9}[.)](?:[ \n]|$))| (?=\n|$)|:[A-Za-z:]|\bwww\.|\b(?:mailto|xmpp):/iu;

// `_` between ASCII letters or digits cannot open or close emphasis, but GFM still autolinks
// `www.` after it. Tested before code spans are unwrapped: "`a`_b" can open emphasis.
const UNSAFE_UNDERSCORE = /(?<![a-z0-9])_|_(?![a-z0-9])|_www\./i;

/** The segments of text that renders as written, or null when it needs the Markdown parse. */
function plainTextThreadFindSegments(markdown: string, preserveBreaks: boolean): string[] | null {
  // CommonMark treats CRLF as one line ending; a lone CR stays disqualified.
  let text = markdown.includes("\r") ? markdown.replace(/\r\n/g, "\n") : markdown;
  if (PLAIN_TEXT_DISQUALIFIER.test(text)) return null;
  if (text.includes("_") && UNSAFE_UNDERSCORE.test(text)) return null;
  if (text.includes("`")) {
    // With only single backticks, `word` spans pair left to right and render as the word.
    if (text.includes("``")) return null;
    text = text.replace(/`(\w+)`/g, "$1");
    if (text.includes("`")) return null;
  }
  const segments: string[] = [];
  for (const paragraph of text.replace(/^\n+|\n+$/g, "").split(/\n{2,}/)) {
    if (!preserveBreaks) {
      const line = paragraph.replaceAll("\n", " ");
      if (line.trim()) segments.push(line);
      continue;
    }
    for (const [index, line] of paragraph.split("\n").entries()) {
      if (line.trim()) segments.push(index === 0 ? line : ` ${line}`);
    }
  }
  return segments;
}

function markdownThreadFindText(
  markdown: string,
  {
    userMessage = false,
    cwd,
  }: {
    userMessage?: boolean;
    cwd: string | undefined;
  },
): string[] {
  const plain = plainTextThreadFindSegments(markdown, userMessage);
  if (plain !== null) return plain;
  const tree = markdownTree(
    markdown,
    userMessage ? { breaks: true, singleTilde: false } : { html: true },
  );
  const eligibleFileCandidate = (node: TextTree, inPre: boolean): string | null => {
    const href = node.properties?.href ?? node.properties?.src;
    if (node.tagName === "a" && typeof href === "string") {
      return href;
    }
    if (node.tagName === "img") {
      const source = chatMarkdownImageSource(node.properties);
      if (source) {
        const { authoredSrc, classifiedSrc } = source;
        if (
          shouldRenderMarkdownImageAsFileLink(
            classifyMarkdownImageSource(classifiedSrc, cwd),
            mediaKindFromPath(classifiedSrc),
          )
        ) {
          return authoredSrc;
        }
      }
      return null;
    }
    if (node.tagName === "code" && !inPre && node.properties?.dataInlineCode !== undefined) {
      return inlineCodeFilePathCandidate(
        (node.children ?? []).map((child) => child.value ?? "").join(""),
      );
    }
    return null;
  };
  const paths: string[] = [];
  const collectPaths = (node: TextTree, inPre = false) => {
    const href = node.properties?.href ?? node.properties?.src;
    if (userMessage && typeof href === "string" && parseComposerContextHref(href)) return;
    if (node.tagName === "a" && typeof href === "string" && parseAssistantCitationHref(href))
      return;
    const candidate = eligibleFileCandidate(node, inPre);
    if (candidate) {
      const resolved = resolveMarkdownFileLink(candidate, cwd);
      if (resolved) {
        paths.push(resolved.position.path);
        return;
      }
    }
    if (artifactTemplateFromHastProperties(node.properties)) return;
    for (const child of node.children ?? []) collectPaths(child, inPre || node.tagName === "pre");
  };
  collectPaths(tree);
  const parentSuffixes = buildFileLinkParentSuffixByPath(paths);
  const segments: string[] = [];
  let text = "";
  const flush = () => {
    if (text.trim()) segments.push(text);
    text = "";
  };
  const visit = (node: TextTree, inPre = false) => {
    const href = node.properties?.href ?? node.properties?.src;
    if (userMessage && typeof href === "string" && parseComposerContextHref(href)) {
      flush();
      return;
    }
    const citation =
      node.tagName === "a" && typeof href === "string" ? parseAssistantCitationHref(href) : null;
    if (citation) {
      // The quote card is not searched, and it splits the text before it from its comment.
      flush();
      text += (citation.comment ?? "").replace(/\r?\n/g, " ");
      return;
    }
    {
      const candidate = eligibleFileCandidate(node, inPre);
      const resolved = candidate ? resolveMarkdownFileLink(candidate, cwd) : null;
      if (candidate && resolved) {
        const labelText = (current: TextTree): string =>
          current.value ?? (current.children ?? []).map(labelText).join("");
        const label = labelText(node);
        if (node.tagName === "a" && !isMarkdownFileLinkLabel(label, candidate)) text += `${label} `;
        text += fileLinkLabel(resolved.position, parentSuffixes);
        return;
      }
    }
    const template = artifactTemplateFromHastProperties(node.properties);
    if (template) {
      flush();
      segments.push(
        template.displayName,
        codexArtifactTemplatePresentationLabel(template.artifactKind),
      );
      return;
    }
    const block = THREAD_FIND_BLOCK_TAGS.has(node.tagName ?? "");
    if (block) flush();
    if (node.type === "text" || (userMessage && node.type === "raw")) {
      const value = node.value ?? "";
      text += inPre ? value : value.replace(/\r\n|\r|\n/g, " ");
    }
    for (const child of node.children ?? []) visit(child, inPre || node.tagName === "pre");
    if (block) flush();
  };
  visit(tree);
  flush();
  return segments;
}

export function searchablePlanSegments(markdown: string, cwd?: string): readonly string[] {
  return [
    proposedPlanTitle(markdown) ?? "Proposed plan",
    ...markdownThreadFindText(stripDisplayedPlanMarkdown(markdown), { cwd }),
  ];
}

export function searchableMessageSegments(
  message: Pick<OrchestrationV2ConversationMessage, "role" | "text" | "streaming" | "context">,
  cwd?: string,
): readonly string[] | null {
  if (message.role === "user") {
    // Clients hide this prompt, so find must not match text nobody can see.
    if (isAttachmentOnlyBootstrapPrompt(message.text)) return [];
    const text = message.context ? message.text : stripLegacyContextMarkers(message.text);
    return markdownThreadFindText(text, { userMessage: true, cwd });
  }
  if (message.role !== "assistant") return null;
  return markdownThreadFindText(message.text || (message.streaming ? "" : "(empty response)"), {
    cwd,
  });
}
