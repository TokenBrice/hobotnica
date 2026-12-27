import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { parseSync, Visitor } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";

const SRC_ROOT = NodePath.resolve(import.meta.dirname, "..");

function collectSourceFiles(dir: string): ReadonlyArray<string> {
  const results: string[] = [];
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
      continue;
    }
    if (/\.(?:css|ts|tsx)$/u.test(entry.name) && !/\.test\.(?:ts|tsx)$/u.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

const ALLOWED_WAAPI_ANIMATE_FILES = new Set(["state/hudImpulse.ts"]);

function findDisallowedWaapiAnimateCalls(root: string): ReadonlyArray<string> {
  return collectSourceFiles(root)
    .filter((filePath) => /\.(?:ts|tsx)$/u.test(filePath))
    .filter((filePath) => {
      const relative = NodePath.relative(root, filePath).replaceAll("\\", "/");
      return !ALLOWED_WAAPI_ANIMATE_FILES.has(relative);
    })
    .filter((filePath) => /\.\s*animate\s*\(/u.test(NodeFS.readFileSync(filePath, "utf8")))
    .map((filePath) => NodePath.relative(root, filePath).replaceAll("\\", "/"))
    .toSorted();
}

function findImageDataUrls(root: string): ReadonlyArray<string> {
  return collectSourceFiles(root)
    .filter((filePath) => filePath.endsWith(".tsx"))
    .filter((filePath) => /data:image\//iu.test(NodeFS.readFileSync(filePath, "utf8")))
    .map((filePath) => NodePath.relative(root, filePath).replaceAll("\\", "/"));
}

const OVERDRIVE_STYLESHEET = "styles/hud-overdrive.css";

const FORBIDDEN_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly regex: RegExp;
  readonly allowInOverdriveCss?: boolean;
}> = [
  { label: "backdrop-filter CSS", regex: /\bbackdrop-filter\b/i },
  { label: "Tailwind backdrop-blur", regex: /\bbackdrop-blur(?:-[a-z0-9[\]]+)?\b/i },
  {
    label: "Looping Tailwind animations",
    regex: /\banimate-(?:spin|pulse|bounce|ping)\b/i,
  },
  { label: "CSS @keyframes", regex: /@keyframes\b/i, allowInOverdriveCss: true },
  {
    label: "Infinite CSS animation",
    regex: /animation(?:-iteration-count)?\s*:[^;\n]*\binfinite\b/i,
    allowInOverdriveCss: true,
  },
  { label: "Baked-in origin env vars", regex: /\bVITE_(?:HTTP|WS)_URL\b/ },
  { label: "Unsafe allow-same-origin iframe sandbox", regex: /\ballow-same-origin\b/i },
];

const OVERDRIVE_ALLOWED_KEYFRAME_PROPS = new Set(["transform", "opacity"]);

function extractKeyframeBlocks(css: string): ReadonlyArray<{ name: string; body: string }> {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//gu, "");
  const blocks: Array<{ name: string; body: string }> = [];
  const pattern = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/gu;
  for (const match of noComments.matchAll(pattern)) {
    const start = match.index + match[0].length;
    let depth = 1;
    let idx = start;
    while (idx < noComments.length && depth > 0) {
      if (noComments[idx] === "{") depth += 1;
      else if (noComments[idx] === "}") depth -= 1;
      idx += 1;
    }
    blocks.push({ name: match[1]!, body: noComments.slice(start, idx - 1) });
  }
  return blocks;
}

function findNonCompositorKeyframeProps(css: string): ReadonlyArray<string> {
  const bad: string[] = [];
  for (const block of extractKeyframeBlocks(css)) {
    for (const stopMatch of block.body.matchAll(/\{([^{}]*)\}/gu)) {
      for (const decl of stopMatch[1]!.split(";")) {
        const trimmed = decl.trim();
        if (trimmed.length === 0) continue;
        const colon = trimmed.indexOf(":");
        if (colon === -1) continue;
        const prop = trimmed.slice(0, colon).trim().toLowerCase();
        if (!OVERDRIVE_ALLOWED_KEYFRAME_PROPS.has(prop)) {
          bad.push(`@keyframes ${block.name}: ${prop}`);
        }
      }
    }
  }
  return bad;
}

function splitTopLevelCommas(selectorList: string): ReadonlyArray<string> {
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let start = 0;
  for (let i = 0; i < selectorList.length; i += 1) {
    const ch = selectorList[i]!;
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      parts.push(selectorList.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(selectorList.slice(start));
  return parts;
}

function findUnscopedOverdriveSelectors(css: string): ReadonlyArray<string> {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//gu, "");
  const unscoped: string[] = [];
  let buf = "";
  let depth = 0;
  let inSkippedAtRule = false;
  let skippedDepth = 0;

  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i]!;
    if (ch === "{") {
      const header = buf.trim();
      buf = "";
      if (inSkippedAtRule) {
        depth += 1;
        continue;
      }
      if (header.startsWith("@")) {
        if (
          /^@keyframes\b/iu.test(header) ||
          /^@media\s*\(\s*(?:prefers-reduced-motion|forced-colors)\b/iu.test(header)
        ) {
          inSkippedAtRule = true;
          skippedDepth = depth;
        }
        depth += 1;
        continue;
      }
      if (depth === 0 || !inSkippedAtRule) {
        for (const rawPart of splitTopLevelCommas(header)) {
          const part = rawPart.trim();
          if (part.length > 0 && !part.includes('[data-hud="overdrive"]')) {
            unscoped.push(part);
          }
        }
      }
      depth += 1;
      continue;
    }
    if (ch === "}") {
      buf = "";
      depth = Math.max(0, depth - 1);
      if (inSkippedAtRule && depth === skippedDepth) {
        inSkippedAtRule = false;
      }
      continue;
    }
    if (ch === ";") {
      buf = "";
      continue;
    }
    buf += ch;
  }
  return unscoped;
}

function extractCssClassSelectors(css: string): ReadonlySet<string> {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//gu, "");
  const classes = new Set<string>();
  let buf = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i]!;
    if (quote !== null) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "{") {
      const header = buf.trim();
      buf = "";
      if (!header.startsWith("@")) {
        const cleaned = header.replace(/\[[^\]]*\]/gu, "");
        for (const match of cleaned.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/gu)) {
          classes.add(match[1]!);
        }
      }
      continue;
    }
    if (ch === "}" || ch === ";") {
      buf = "";
      continue;
    }
    buf += ch;
  }
  return classes;
}

const DYNAMIC_CSS_CLASS_PREFIXES: ReadonlyArray<string> = [];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function extractOpeningTags(source: string, tagName: string): ReadonlyArray<string> {
  const tags: string[] = [];
  const pattern = new RegExp(`<${tagName}(?=[\\s/>])`, "gu");
  for (const match of source.matchAll(pattern)) {
    const start = match.index;
    let idx = start + match[0].length;
    let braceDepth = 0;
    let quote: '"' | "'" | "`" | null = null;
    while (idx < source.length) {
      const ch = source[idx];
      if (quote !== null) {
        if (ch === "\\") {
          idx += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
      } else if (ch === "{") {
        braceDepth += 1;
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === ">" && braceDepth === 0) {
        tags.push(source.slice(start, idx + 1));
        break;
      }
      idx += 1;
    }
  }
  return tags;
}

/** The body of one `@container header <query>` block in a stylesheet. */
function containerBlock(css: string, query: string): string {
  const start = css.indexOf(`@container header ${query} {`);
  if (start === -1) throw new Error(`missing @container header ${query}`);
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, index);
    }
  }
  throw new Error(`unterminated @container header ${query}`);
}

describe("cockpit CSS and rendering discipline audit", () => {
  it("contains zero backdrop-filter, looping CSS animations, baked origins, or allow-same-origin iframes", () => {
    const files = collectSourceFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(5);

    const violations: string[] = [];
    for (const filePath of files) {
      const content = NodeFS.readFileSync(filePath, "utf8");
      const relative = NodePath.relative(SRC_ROOT, filePath).replaceAll("\\", "/");
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.allowInOverdriveCss && relative === OVERDRIVE_STYLESHEET) continue;
        if (rule.regex.test(content)) {
          violations.push(`${relative}: forbidden ${rule.label}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("requires a literal iframe sandbox and limits raw HTML to reviewed sinks", () => {
    const sinks: Record<string, number> = {};
    for (const file of collectSourceFiles(SRC_ROOT)) {
      if (!/\.tsx?$/u.test(file)) continue;
      const relative = NodePath.relative(SRC_ROOT, file).replaceAll("\\", "/");
      const source = NodeFS.readFileSync(file, "utf8");
      const count = source.match(/\bdangerouslySetInnerHTML\b/gu)?.length;
      if (count) sinks[relative] = count;
      if (!file.endsWith(".tsx") || !source.includes("iframe")) continue;
      const { program, errors } = parseSync(file, source);
      expect(errors, relative).toEqual([]);
      new Visitor({
        JSXOpeningElement(node) {
          if (node.name.type !== "JSXIdentifier" || node.name.name !== "iframe") return;
          const sandbox = node.attributes.findLast(
            (attr) => attr.type === "JSXSpreadAttribute" || attr.name.name === "sandbox",
          );
          const value = sandbox?.type === "JSXAttribute" ? sandbox.value : null;
          expect(value?.type, relative).toBe("Literal");
          if (value?.type === "Literal")
            expect(value.value, relative).not.toMatch(/allow-same-origin/i);
        },
      }).visit(program);
    }
    expect(sinks).toEqual({
      "components/CommandRowExpanded.tsx": 1,
      "components/MarkdownContent.tsx": 5,
      "components/UnifiedDiffView.tsx": 1,
    });
  });

  it("keeps Overdrive GPU animations strictly compositor-only, scoped to data-hud=overdrive, and gated on reduced-motion and forced-colors", () => {
    const overdriveCss = NodeFS.readFileSync(NodePath.join(SRC_ROOT, OVERDRIVE_STYLESHEET), "utf8");
    expect(extractKeyframeBlocks(overdriveCss).length).toBeGreaterThan(0);
    expect(findNonCompositorKeyframeProps(overdriveCss)).toEqual([]);
    expect(findUnscopedOverdriveSelectors(overdriveCss)).toEqual([]);
    expect(overdriveCss).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*animation\s*:\s*none\s*!important/u,
    );
    expect(overdriveCss).toContain("@media (forced-colors: active)");
    // Must stay lazily loaded via themeSync.ts so Stealth/Tactical pay zero entry CSS.
    const mainSrc = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "main.tsx"), "utf8");
    const tokensCss = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "styles/tokens.css"), "utf8");
    expect(mainSrc).not.toContain("hud-overdrive.css");
    expect(tokensCss).not.toContain("hud-overdrive.css");
  });

  it("keeps baked image data URLs out of every cockpit component", () => {
    expect(findImageDataUrls(SRC_ROOT)).toEqual([]);
  });

  it("flags image data URLs in components but not in test inputs", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-css-audit-"));
    try {
      const write = (relative: string, content: string) => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, relative)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(root, relative), content);
      };
      const dataUrl = 'export const Icon = () => <img src="data:image/png;base64,AAAA" />;';
      write("components/Baked.tsx", dataUrl);
      write("components/nested/Upper.tsx", dataUrl.replace("data:image", "DATA:IMAGE"));
      write("components/Baked.test.tsx", dataUrl);
      write("components/Clean.tsx", 'export const Icon = () => <svg viewBox="0 0 1 1" />;');
      write("lib/notTsx.ts", 'export const url = "data:image/png;base64,AAAA";');
      expect([...findImageDataUrls(root)].sort()).toEqual([
        "components/Baked.tsx",
        "components/nested/Upper.tsx",
      ]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("audits every cockpit stylesheet, including lazy ones, and keeps tokens.css the only Tailwind entry", () => {
    const cssFiles = collectSourceFiles(SRC_ROOT)
      .filter((filePath) => filePath.endsWith(".css"))
      .map((filePath) => NodePath.relative(SRC_ROOT, filePath).replaceAll("\\", "/"));
    expect(cssFiles).toEqual(
      expect.arrayContaining(["styles/tokens.css", "styles/prose.css", "styles/diff.css"]),
    );

    const tailwindEntries = cssFiles.filter((relative) =>
      /@import\s+["']tailwindcss["']/u.test(
        NodeFS.readFileSync(NodePath.join(SRC_ROOT, relative), "utf8"),
      ),
    );
    expect(tailwindEntries).toEqual(["styles/tokens.css"]);
  });

  it("excludes test files from Tailwind CSS scanning so audit patterns never leak into production CSS", () => {
    const tokensCss = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "styles/tokens.css"), "utf8");
    expect(tokensCss).toContain('@source not "../**/*.test.*";');
  });

  it("hardens root, textarea, and scrollbar corners against fractional zoom scrollbar artifacts", () => {
    const tokensCss = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "styles/tokens.css"), "utf8");
    expect(tokensCss).toMatch(/html,\s*body\s*\{[^}]*overflow\s*:\s*hidden\s*;/s);
    expect(tokensCss).toMatch(/#root\s*\{[^}]*overflow\s*:\s*clip\s*;/s);
    expect(tokensCss).toMatch(
      /textarea\s*\{[^}]*overflow-x\s*:\s*hidden\s*;[^}]*overflow-y\s*:\s*auto\s*;/s,
    );
    expect(tokensCss).toMatch(
      /::-webkit-scrollbar-corner\s*\{[^}]*background\s*:\s*transparent\s*;/s,
    );
  });

  it("keeps rail row fills opaque and derives brand violets and warning amber from tokens", () => {
    const tokensCss = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "styles/tokens.css"), "utf8");
    expect(tokensCss).toMatch(/--surface-rail-hover:\s*#[0-9a-f]{6};/i);
    expect(tokensCss).toMatch(/--surface-rail-active:\s*#[0-9a-f]{6};/i);

    const violations: string[] = [];
    for (const filePath of collectSourceFiles(SRC_ROOT)) {
      const content = NodeFS.readFileSync(filePath, "utf8");
      const relative = NodePath.relative(SRC_ROOT, filePath);
      if (/#ffb900\b/i.test(content)) violations.push(`${relative}: hardcoded warning amber`);
      // Project monogram palettes may use any hue; stylesheets must derive violets from --accent-brand.
      if (filePath.endsWith(".css") && /#a78bfa\b|167,\s*139,\s*250/i.test(content)) {
        violations.push(`${relative}: hardcoded second violet`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("ensures every cockpit <textarea> disables horizontal overflow to prevent zoom phantom scrollbars", () => {
    const tsxFiles = collectSourceFiles(SRC_ROOT).filter((filePath) => filePath.endsWith(".tsx"));
    const violations: string[] = [];
    let textareaCount = 0;

    for (const filePath of tsxFiles) {
      const content = NodeFS.readFileSync(filePath, "utf8");
      const relative = NodePath.relative(SRC_ROOT, filePath);
      const tags = extractOpeningTags(content, "textarea");
      for (const tag of tags) {
        textareaCount += 1;
        if (!tag.includes("overflow-x-hidden")) {
          violations.push(`${relative}: <textarea> is missing overflow-x-hidden`);
        }
      }
    }

    expect(textareaCount).toBeGreaterThanOrEqual(3);
    expect(violations).toEqual([]);
  });

  it("keeps every stylesheet class selector referenced in non-test cockpit source", () => {
    const htmlPath = NodePath.resolve(SRC_ROOT, "../index.html");
    const sourceChunks: string[] = NodeFS.existsSync(htmlPath)
      ? [NodeFS.readFileSync(htmlPath, "utf8")]
      : [];
    const cssFiles: string[] = [];

    for (const filePath of collectSourceFiles(SRC_ROOT)) {
      if (filePath.endsWith(".css")) {
        cssFiles.push(filePath);
      } else {
        sourceChunks.push(NodeFS.readFileSync(filePath, "utf8"));
      }
    }

    const nonTestSource = sourceChunks.join("\n");
    const unused: string[] = [];
    for (const cssPath of cssFiles.toSorted()) {
      const relative = NodePath.relative(SRC_ROOT, cssPath).replaceAll("\\", "/");
      const classes = extractCssClassSelectors(NodeFS.readFileSync(cssPath, "utf8"));
      for (const cls of [...classes].toSorted()) {
        if (DYNAMIC_CSS_CLASS_PREFIXES.some((prefix) => cls.startsWith(prefix))) continue;
        const tokenRe = new RegExp(`(?<![a-zA-Z0-9_-])${escapeRegex(cls)}(?![a-zA-Z0-9_-])`, "u");
        if (!tokenRe.test(nonTestSource)) {
          unused.push(`${relative}: .${cls}`);
        }
      }
    }

    expect(unused).toEqual([]);
  });

  it("restricts WAAPI .animate() calls to state/hudImpulse.ts across non-test cockpit source", () => {
    const hudImpulse = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "state/hudImpulse.ts"), "utf8");
    expect(/\.\s*animate\s*\(/u.test(hudImpulse)).toBe(true);
    expect(findDisallowedWaapiAnimateCalls(SRC_ROOT)).toEqual([]);
  });

  it("flags .animate() calls outside state/hudImpulse.ts while ignoring test files", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-waapi-audit-"));
    try {
      const write = (relative: string, content: string) => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, relative)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(root, relative), content);
      };
      write("state/hudImpulse.ts", "export const pulse = (el: HTMLElement) => el.animate([]);");
      write("components/Rogue.tsx", "export const run = (el: HTMLElement) => el.animate([]);");
      write("components/Optional.ts", "export const run = (el?: HTMLElement) => el?.animate([]);");
      write("components/Rogue.test.tsx", "el.animate([]);");
      write("components/Clean.tsx", "export const Clean = () => <div />;");
      expect(findDisallowedWaapiAnimateCalls(root)).toEqual([
        "components/Optional.ts",
        "components/Rogue.tsx",
      ]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves non-color visual differentiation under forced-colors for observatory lone signals and silent pips", () => {
    const css = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "styles/synaptic-council.css"), "utf8");
    const forcedIdx = css.indexOf("@media (forced-colors: active)");
    expect(forcedIdx).toBeGreaterThan(-1);
    const forcedBlock = css.slice(forcedIdx);
    expect(forcedBlock).toMatch(/\.syn-obs-card-lone\s*\{[^}]*border-style:\s*dashed;/s);
    expect(forcedBlock).toMatch(
      /\.syn-obs-card-lone\[data-lone-blocker="true"\]\s*\{[^}]*border-style:\s*double;/s,
    );
    expect(forcedBlock).toMatch(
      /\.syn-obs-pip\[data-stance="silent"\]\s*\{[^}]*border-style:\s*dashed;/s,
    );
    expect(forcedBlock).toMatch(
      /\.syn-obs-card\[data-selected="true"\][^{]*\{[^}]*outline:\s*2px solid Highlight;/s,
    );
  });

  it("contains zero data-image URIs or Effect imports in cache and component source", () => {
    const cacheSrc = NodeFS.readFileSync(
      NodePath.join(SRC_ROOT, "state/projectFaviconCache.ts"),
      "utf8",
    );
    const componentSrc = NodeFS.readFileSync(
      NodePath.join(SRC_ROOT, "components/ProjectFavicon.tsx"),
      "utf8",
    );
    expect(cacheSrc).not.toMatch(/data:image\//i);
    expect(componentSrc).not.toMatch(/data:image\//i);
    expect(cacheSrc).not.toMatch(/from\s+["']effect(?:\/|["'])/);
    expect(componentSrc).not.toMatch(/from\s+["']effect(?:\/|["'])/);
  });

  it("keeps the stream header title shrinkable and folds header controls in narrow container queries", () => {
    const css = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "styles/hud-header.css"), "utf8");
    expect(css).toMatch(/\.hud-hdr-title \{\s*min-width: 0;\s*\}/u);
    for (const selector of [".hud-hdr-fold", ".hud-hdr-stop-label"]) {
      expect(containerBlock(css, "(width < 480px)")).toContain(selector);
    }
    expect(containerBlock(css, "(width < 360px)")).toContain(".hud-hdr-tight");
  });
});

describe("tactical composer CTA stylesheet", () => {
  const STYLES = import.meta.dirname;
  const workspaceCss = NodeFS.readFileSync(NodePath.join(STYLES, "hud-workspace.css"), "utf8");

  function ruleBody(css: string, selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s*");
    // Skip matches on the last line of a grouped selector list ("a,\\nb {").
    const match = new RegExp(`(?:^|(?<!,)\\n)${escaped}\\s*\\{([^}]*)\\}`, "u").exec(css);
    expect(match, `missing rule ${selector}`).not.toBeNull();
    return match![1]!;
  }

  function tokenHex(css: string, token: string): string {
    const match = new RegExp(`${token}:\\s*(#[0-9a-f]{6})\\s*;`, "iu").exec(css);
    expect(match, `missing ${token}`).not.toBeNull();
    return match![1]!;
  }

  function contrastOnWhite(hex: string, brightness = 1): number {
    const channel = (offset: number) => {
      const value = Math.min(
        1,
        (Number.parseInt(hex.slice(offset, offset + 2), 16) / 255) * brightness,
      );
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
    return 1.05 / (luminance + 0.05);
  }

  it("clips only the ::before paint layer so the outset focus ring is never cut at the chamfer", () => {
    const base = ruleBody(workspaceCss, ".hud-cta, .hud-cta-ghost, .hud-stop");
    expect(base).not.toMatch(/clip-path/u);
    expect(base).toMatch(/isolation:\s*isolate;/u);
    const layer = ruleBody(
      workspaceCss,
      ".hud-cta::before, .hud-cta-ghost::before, .hud-stop::before",
    );
    expect(layer).toMatch(/clip-path:\s*polygon\(/u);
    expect(layer).toMatch(/z-index:\s*-1;/u);

    const focus = ruleBody(
      workspaceCss,
      ".hud-cta:focus-visible, .hud-cta-ghost:focus-visible, .hud-stop:focus-visible",
    );
    expect(focus).toMatch(/outline:\s*2px solid var\(--ring-focus\);/u);
    expect(focus).toMatch(/outline-offset:\s*2px;/u);

    // No other CTA rule may clip the button box itself.
    for (const [, selector, body] of workspaceCss.matchAll(/([^{}]+)\{([^}]*)\}/gu)) {
      if (!/\.hud-(?:cta|cta-ghost|stop)\b/u.test(selector!) || !/clip-path/u.test(body!)) continue;
      expect(selector!.trim()).toMatch(/::before$/u);
    }
  });

  it("keeps white stop ink at AA contrast on every theme's failed-solid fill, hovered or not", () => {
    const stop = ruleBody(workspaceCss, ".hud-stop");
    expect(stop).toMatch(/color:\s*#ffffff;/u);
    expect(ruleBody(workspaceCss, ".hud-stop::before")).toMatch(
      /background-color:\s*var\(--status-failed-solid\);/u,
    );
    const hover = ruleBody(workspaceCss, ".hud-stop:hover:not(:disabled)::before");
    expect(hover).not.toMatch(/background-color|--status-failed\b/u);
    const brightness = Number(/filter:\s*brightness\(([\d.]+)\);/u.exec(hover)?.[1]);
    expect(brightness).toBeGreaterThan(0);

    const caelestiaSource = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../../../server/src/bridge/ThemeSyncService.ts"),
      "utf8",
    );
    const fills = {
      nightrunner: tokenHex(
        NodeFS.readFileSync(NodePath.join(STYLES, "tokens.css"), "utf8"),
        "--status-failed-solid",
      ),
      obsidian: tokenHex(
        NodeFS.readFileSync(NodePath.join(STYLES, "theme-obsidian.css"), "utf8"),
        "--status-failed-solid",
      ),
      caelestia: /const stop = "(#[0-9a-f]{6})";/iu.exec(caelestiaSource)?.[1] ?? "",
    };
    for (const [theme, fill] of Object.entries(fills)) {
      expect(fill, theme).toMatch(/^#[0-9a-f]{6}$/iu);
      expect(contrastOnWhite(fill), theme).toBeGreaterThanOrEqual(4.5);
      expect(contrastOnWhite(fill, brightness), `${theme} hover`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("scopes every ::highlight rule to an element that is painting matches", () => {
    const unscoped: string[] = [];
    for (const file of NodeFS.readdirSync(STYLES)) {
      if (!file.endsWith(".css")) continue;
      const css = NodeFS.readFileSync(NodePath.join(STYLES, file), "utf8");
      for (const [, list] of css.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{};]+)\{/gu)) {
        for (const selector of splitTopLevelCommas(list!)) {
          if (/::highlight\(/u.test(selector) && !/^\[[^\]]+\] ?::highlight/u.test(selector.trim()))
            unscoped.push(`${file}: ${selector.trim()}`);
        }
      }
    }
    expect(unscoped).toEqual([]);
  });

  it("keeps chamfer clipping off interactive composer controls and supports stealth, focus, reduced-motion, and forced-colors", () => {
    const composerCss = NodeFS.readFileSync(NodePath.join(STYLES, "hud-composer.css"), "utf8");
    for (const [, selector, body] of composerCss.matchAll(/([^{}]+)\{([^}]*)\}/gu)) {
      if (
        !/\.hud-(?:cmd-deck|attach|perm|cta|cta-ghost|stop)\b/u.test(selector!) ||
        !/clip-path/u.test(body!)
      )
        continue;
      for (const part of selector!.split(",")) {
        expect(part.trim()).toMatch(/::(?:before|after)$/u);
      }
    }
    expect(composerCss).toMatch(/\.hud-perm\[data-security="elevated"\][^}]*--status-needs-you/su);
    expect(composerCss).toContain('.hud-perm[data-security="default-full"]');
    expect(composerCss).toMatch(
      /\.hud-cmd-deck\[data-security="elevated"\][^}]*--status-needs-you/su,
    );
    expect(workspaceCss).toContain("--hud-ultrathink-c");
    expect(composerCss).toContain(".hud-cmd-deck .hud-deck-model [data-model-trigger]");
    expect(composerCss).toContain(".hud-plan-beacon");
    expect(composerCss).toContain('[data-hud="stealth"]');
    expect(composerCss).toContain("[data-chat-focus]");
    expect(composerCss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(composerCss).toContain("@media (forced-colors: active)");
    expect(workspaceCss).not.toContain(".hud-quota");

    // Secondary inactive split panes outline only enabled Send and Queue (never Stop/Restart/Full Access).
    expect(composerCss).toMatch(
      /\[data-chat-pane\]\[data-split\]:not\(\[data-pane-active="true"\]\)\s*\.hud-cmd-deck\s*\.hud-cta:is\(\[data-hud-cta="transmit"\],\s*\[data-hud-cta="queue"\]\):not\(:disabled\)::before/su,
    );
    expect(composerCss).not.toMatch(
      /\[data-chat-pane\]\[data-split\]:not\(\[data-pane-active="true"\]\)[^}]*\.hud-stop/su,
    );
    // Focus preserves the amber Full Access rail (does not strip .hud-perm-rail under [data-chat-focus]).
    expect(composerCss).not.toMatch(
      /\[data-chat-focus\]\s*\.hud-perm\[data-security="elevated"\]\s*\.hud-perm-rail[^}]*background-image:\s*none/su,
    );
    expect(composerCss).not.toContain(".hud-composer-feedback");
    expect(composerCss).toContain("--pane-signal");
    // Short-pane height safety: shrinkable composer shell, bounded attachments, reserved bar, scroll fallback.
    expect(composerCss).toContain(".hud-composer-shell");
    expect(composerCss).toContain('.hud-composer-shell[data-composer-scroll="true"]');
    expect(composerCss).toContain(".hud-composer-attachments");
    expect(composerCss).toContain("--hud-composer-input-max");

    // Frame-integrated slanted deck: flush inside .hud-composer (no inner boxed frame) with `/` seams.
    expect(ruleBody(composerCss, ".hud-composer-bar")).toMatch(/padding:\s*1px 0 0;/u);
    expect(composerCss).not.toMatch(/\.hud-cmd-deck::(?:before|after)\b/u);
    expect(ruleBody(composerCss, ".hud-deck-seg + .hud-deck-seg::before")).toMatch(
      /transform:\s*skewX\(var\(--hud-deck-angle\)\);/u,
    );
    expect(ruleBody(composerCss, '.hud-perm[data-security="default-full"]')).toMatch(
      /--hud-perm-top:\s*transparent;/u,
    );
  });
});
