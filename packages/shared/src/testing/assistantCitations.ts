import type { AssistantCitation } from "@hobotnica/contracts";

const CITATION_HREF_PREFIX = "t3-citation://v1/";

function encodePathPart(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function formatAssistantCitationHref(citation: AssistantCitation): string {
  const path = [citation.environmentId, citation.threadId, citation.messageId]
    .map(encodePathPart)
    .join("/");
  const query = new URLSearchParams({
    text: citation.text,
    start: String(citation.start),
    end: String(citation.end),
    prefix: citation.prefix,
    suffix: citation.suffix,
  });
  if (citation.comment !== undefined) query.set("comment", citation.comment);
  return `${CITATION_HREF_PREFIX}${path}?${query}`;
}

export function serializeAssistantCitation(citation: AssistantCitation): string {
  return `[Assistant quote](${formatAssistantCitationHref(citation)})`;
}
