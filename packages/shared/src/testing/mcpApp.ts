import type { McpAppReference } from "../mcpApp.ts";

/** Block undeclared origins, including self, which would expose T3's API. */
export function mcpAppContentSecurityPolicy(csp: McpAppReference["csp"]): string {
  const resources = csp?.resourceDomains?.join(" ") ?? "";
  const list = (domains: ReadonlyArray<string> | undefined, fallback: string) =>
    domains === undefined || domains.length === 0 ? fallback : domains.join(" ");
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${resources}`.trim(),
    `style-src 'unsafe-inline' ${resources}`.trim(),
    `img-src data: blob: ${resources}`.trim(),
    `font-src data: ${resources}`.trim(),
    `media-src data: blob: ${resources}`.trim(),
    `connect-src ${list(csp?.connectDomains, "'none'")}`,
    // A blob: frame holds HTML the app already has and inherits its opaque
    // origin, sandbox and policy. Apps whose own embed can't load from an
    // opaque origin fall back to one.
    `frame-src blob: ${csp?.frameDomains?.join(" ") ?? ""}`.trim(),
    "object-src 'none'",
    `base-uri ${list(csp?.baseUriDomains, "'none'")}`,
    "form-action 'none'",
  ].join("; ");
}

const escapeAttribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** The route's sandbox header keeps origins opaque; the document CSP can only tighten it. */
export function injectMcpAppCsp(html: string, csp: McpAppReference["csp"]): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(
    mcpAppContentSecurityPolicy(csp),
  )}">`;
  // Insert after the doctype to preserve standards mode; the parser moves it into the head.
  const doctype = /^\uFEFF?\s*<!doctype[^>]*>/i.exec(html);
  return doctype
    ? `${doctype[0]}${meta}${html.slice(doctype[0].length)}`
    : `<!doctype html>${meta}${html}`;
}
