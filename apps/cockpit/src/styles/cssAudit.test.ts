import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { type ESTree, parseSync, Visitor } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";

const SRC_ROOT = NodePath.resolve(import.meta.dirname, "..");

interface SourceFile {
  readonly relative: string;
  readonly source: string;
}

function readSourceFiles(root: string): ReadonlyArray<SourceFile> {
  return NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(?:css|ts|tsx)$/u.test(file) && !/\.test\.(?:ts|tsx)$/u.test(file))
    .toSorted()
    .map((file) => ({
      relative: file.replaceAll("\\", "/"),
      source: NodeFS.readFileSync(NodePath.join(root, file), "utf8"),
    }));
}

const COCKPIT_FILES = readSourceFiles(SRC_ROOT);
const COCKPIT_STYLESHEETS = COCKPIT_FILES.filter((file) => file.relative.endsWith(".css"));

const ALLOWED_WAAPI_ANIMATE_FILES = new Set(["state/hudImpulse.ts"]);

function findDisallowedWaapiAnimateCalls(files: ReadonlyArray<SourceFile>): ReadonlyArray<string> {
  return files
    .filter(
      ({ relative }) => /\.tsx?$/u.test(relative) && !ALLOWED_WAAPI_ANIMATE_FILES.has(relative),
    )
    .filter(({ source }) => /\.\s*animate\s*\(/u.test(source))
    .map(({ relative }) => relative);
}

function findImageDataUrls(files: ReadonlyArray<SourceFile>): ReadonlyArray<string> {
  return files
    .filter(({ relative }) => /\.(?:css|tsx)$/u.test(relative))
    .filter(({ source }) => /data:image\//iu.test(source))
    .map(({ relative }) => relative);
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
    regex: /\banimate-(?:(?:spin|pulse|bounce|ping)\b|\[[^\]\s]*infinite[^\]\s]*\])/i,
  },
  { label: "CSS @keyframes", regex: /@keyframes\b/i, allowInOverdriveCss: true },
  {
    label: "Infinite CSS animation",
    // Stops at the end of the declaration, but reads through `${...}`; `_infinite` is Tailwind's spelling.
    regex:
      /animation(?:-?iteration-?count)?\s*:(?:[^;{}]|\$\{[^{}]*\})*(?<![a-z0-9-])infinite(?![a-z0-9-])/i,
    allowInOverdriveCss: true,
  },
  { label: "Baked-in origin env vars", regex: /\bVITE_(?:HTTP|WS)_URL\b/ },
  { label: "Unsafe allow-same-origin iframe sandbox", regex: /\ballow-same-origin\b/i },
];

function findForbiddenPatterns({ relative, source }: SourceFile): ReadonlyArray<string> {
  return FORBIDDEN_PATTERNS.filter(
    (rule) =>
      !(rule.allowInOverdriveCss && relative === OVERDRIVE_STYLESHEET) && rule.regex.test(source),
  ).map((rule) => `${relative}: forbidden ${rule.label}`);
}

const OVERDRIVE_ALLOWED_KEYFRAME_PROPS = new Set(["transform", "opacity"]);

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//gu, "");
}

/** The brace-balanced body of every block whose prelude matches; `prelude` needs the `g` flag. */
function extractBlocks(
  css: string,
  prelude: RegExp,
): ReadonlyArray<{ readonly prelude: string; readonly body: string }> {
  const source = stripCssComments(css);
  return [...source.matchAll(prelude)].map((match) => {
    const open = source.indexOf("{", match.index + match[0].length);
    if (open === -1 || source.slice(match.index + match[0].length, open).trim() !== "") {
      throw new Error(`expected a block after ${match[0]}`);
    }
    let depth = 1;
    let end = open + 1;
    while (end < source.length && depth > 0) {
      if (source[end] === "{") depth += 1;
      else if (source[end] === "}") depth -= 1;
      end += 1;
    }
    if (depth > 0) throw new Error(`unterminated ${match[0]}`);
    return { prelude: match[0], body: source.slice(open + 1, end - 1) };
  });
}

const KEYFRAMES = /@keyframes\s+[\w-]+/gu;
const REDUCED_MOTION = /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/gu;
const FORCED_COLORS = /@media\s*\(\s*forced-colors\s*:\s*active\s*\)/gu;
const OVERDRIVE_DESCENDANTS_RE = /^\[data-hud=(["'])overdrive\1\]\s+\*$/u;
const OVERDRIVE_BEFORE_RE = /^\[data-hud=(["'])overdrive\1\]\s+\*::?before$/iu;
const OVERDRIVE_AFTER_RE = /^\[data-hud=(["'])overdrive\1\]\s+\*::?after$/iu;

function extractStyleRules(
  cssBody: string,
): ReadonlyArray<{ readonly selectors: ReadonlyArray<string>; readonly declarations: string }> {
  const rules: Array<{ readonly selectors: ReadonlyArray<string>; readonly declarations: string }> =
    [];
  let buf = "";
  for (let i = 0; i < cssBody.length; i += 1) {
    const ch = cssBody[i]!;
    if (ch === "{") {
      const header = buf.trim();
      buf = "";
      let depth = 1;
      let end = i + 1;
      while (end < cssBody.length && depth > 0) {
        if (cssBody[end] === "{") depth += 1;
        else if (cssBody[end] === "}") depth -= 1;
        end += 1;
      }
      if (!header.startsWith("@")) {
        const selectors = splitTopLevelCommas(header)
          .map((part) => part.replace(/\s+/gu, " ").trim())
          .filter((part) => part.length > 0);
        rules.push({ selectors, declarations: cssBody.slice(i + 1, end - 1) });
      }
      i = end - 1;
      continue;
    }
    if (ch === ";") {
      buf = "";
      continue;
    }
    buf += ch;
  }
  return rules;
}

function hasImportantAnimationNone(declarations: string): boolean {
  return declarations
    .split(";")
    .some((decl) => /^animation\s*:\s*none\s*!important$/iu.test(decl.trim()));
}

function stopsAnimationIn(css: string, media: RegExp): boolean {
  return extractBlocks(css, media).some(({ body }) => {
    let coversDescendants = false;
    let coversBefore = false;
    let coversAfter = false;
    for (const { selectors, declarations } of extractStyleRules(body)) {
      if (!hasImportantAnimationNone(declarations)) continue;
      for (const selector of selectors) {
        if (OVERDRIVE_DESCENDANTS_RE.test(selector)) coversDescendants = true;
        else if (OVERDRIVE_BEFORE_RE.test(selector)) coversBefore = true;
        else if (OVERDRIVE_AFTER_RE.test(selector)) coversAfter = true;
      }
    }
    return coversDescendants && coversBefore && coversAfter;
  });
}

function findNonCompositorKeyframeProps(css: string): ReadonlyArray<string> {
  const bad: string[] = [];
  for (const block of extractBlocks(css, KEYFRAMES)) {
    for (const stopMatch of block.body.matchAll(/\{([^{}]*)\}/gu)) {
      for (const decl of stopMatch[1]!.split(";")) {
        const trimmed = decl.trim();
        if (trimmed.length === 0) continue;
        const colon = trimmed.indexOf(":");
        if (colon === -1) continue;
        const prop = trimmed.slice(0, colon).trim().toLowerCase();
        if (!OVERDRIVE_ALLOWED_KEYFRAME_PROPS.has(prop)) {
          bad.push(`${block.prelude}: ${prop}`);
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

/** Drops functional pseudo-class arguments, which can negate the scope or make it optional. */
function withoutPseudoArguments(selector: string): string {
  let depth = 0;
  let result = "";
  for (const ch of selector) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) result += ch;
  }
  return result;
}

function findUnscopedOverdriveSelectors(css: string): ReadonlyArray<string> {
  const noComments = stripCssComments(css);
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
        if (/^@keyframes\b/iu.test(header)) {
          inSkippedAtRule = true;
          skippedDepth = depth;
        }
        depth += 1;
        continue;
      }
      for (const rawPart of splitTopLevelCommas(header)) {
        const part = rawPart.trim();
        if (part.length > 0 && !withoutPseudoArguments(part).includes('[data-hud="overdrive"]')) {
          unscoped.push(part);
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
  const noComments = stripCssComments(css);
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

/** Whether `className` holds the class on every render path; unreadable expressions count as no. */
function alwaysHasClass(node: ESTree.Node, className: string): boolean {
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" && node.value.split(/\s+/u).includes(className);
    case "TemplateLiteral":
      // The placeholder keeps `overflow-x-hidden${suffix}` from reading as the whole class.
      return node.quasis
        .map((quasi) => quasi.value.cooked ?? "")
        .join("\0")
        .split(/\s+/u)
        .includes(className);
    case "ConditionalExpression":
      return (
        alwaysHasClass(node.consequent, className) && alwaysHasClass(node.alternate, className)
      );
    default:
      return false;
  }
}

function auditTextareas({ relative, source }: SourceFile): {
  readonly count: number;
  readonly violations: ReadonlyArray<string>;
} {
  let count = 0;
  const violations: string[] = [];
  if (relative.endsWith(".tsx") && source.includes("<textarea")) {
    const { program, errors } = parseSync(relative, source);
    expect(errors, relative).toEqual([]);
    new Visitor({
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier" || node.name.name !== "textarea") return;
        count += 1;
        // A later spread can replace className, so only an explicit className after it counts.
        const attribute = node.attributes.findLast(
          (attr) => attr.type === "JSXSpreadAttribute" || attr.name.name === "className",
        );
        const value = attribute?.type === "JSXAttribute" ? attribute.value : null;
        const expression = value?.type === "JSXExpressionContainer" ? value.expression : value;
        if (!expression || !alwaysHasClass(expression, "overflow-x-hidden")) {
          violations.push(`${relative}: <textarea> is missing overflow-x-hidden`);
        }
      },
    }).visit(program);
  }
  return { count, violations };
}

function findUnscopedHighlights({ relative, source }: SourceFile): ReadonlyArray<string> {
  if (!source.includes("::highlight(")) return [];
  const unscoped: string[] = [];
  for (const [, list] of stripCssComments(source).matchAll(/([^{};]+)\{/gu)) {
    for (const selector of splitTopLevelCommas(list!)) {
      if (/::highlight\(/u.test(selector) && !/^\[[^\]]+\] ?::highlight/u.test(selector.trim()))
        unscoped.push(`${relative}: ${selector.trim()}`);
    }
  }
  return unscoped;
}

/** The body of one `@container header <query>` block in a stylesheet. */
function containerBlock(css: string, query: string): string {
  const prelude = `@container header ${query}`;
  const [block] = extractBlocks(css, new RegExp(prelude.replace(/[()]/gu, "\\$&"), "gu"));
  if (block === undefined) throw new Error(`missing ${prelude}`);
  return block.body;
}

describe("cockpit CSS and rendering discipline audit", () => {
  it("contains zero backdrop-filter, looping CSS animations, baked origins, or allow-same-origin iframes", () => {
    expect(COCKPIT_FILES.length).toBeGreaterThan(5);
    expect(COCKPIT_FILES.flatMap(findForbiddenPatterns)).toEqual([]);
  });

  it("flags multiline, arbitrary-value, and inline infinite animations without crossing declarations", () => {
    const check = (source: string, relative = "components/Fixture.tsx") =>
      findForbiddenPatterns({ relative, source });
    const infinite = "components/Fixture.tsx: forbidden Infinite CSS animation";
    const looping = "components/Fixture.tsx: forbidden Looping Tailwind animations";
    expect(check(".a {\n  animation:\n    spin 1s linear\n    infinite;\n}")).toEqual([infinite]);
    expect(check("animation-iteration-count: 1,\n    infinite;")).toEqual([infinite]);
    expect(check('style={{ animationIterationCount: "infinite" }}')).toEqual([infinite]);
    expect(check("style={{ animation: `spin ${speed}ms infinite` }}")).toEqual([infinite]);
    expect(check('className="[animation:spin_1s_linear_infinite]"')).toEqual([infinite]);
    expect(check('className="animate-[spin_1s_linear_infinite]"')).toEqual([looping]);
    expect(check('className="animate-spin"')).toEqual([looping]);

    expect(check(".a { animation: fade 1s; }\n.infinite { color: red; }")).toEqual([]);
    expect(check(".a { animation: fade 1s }\n.infinite { color: red }")).toEqual([]);
    expect(check('className="animate-[fade_200ms_ease-out] infinite-list"')).toEqual([]);
    expect(check(".a { animation: spin 1s\n infinite; }", OVERDRIVE_STYLESHEET)).toEqual([]);
  });

  it("requires a literal iframe sandbox and limits raw HTML to reviewed sinks", () => {
    const sinks: Record<string, number> = {};
    for (const { relative, source } of COCKPIT_FILES) {
      if (!/\.tsx?$/u.test(relative)) continue;
      const count = source.match(/\bdangerouslySetInnerHTML\b/gu)?.length;
      if (count) sinks[relative] = count;
      if (!relative.endsWith(".tsx") || !source.includes("iframe")) continue;
      const { program, errors } = parseSync(relative, source);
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
      "components/MarkdownCodeBlock.tsx": 2,
      "components/MarkdownContent.tsx": 3,
      "components/UnifiedDiffView.tsx": 1,
    });
  });

  it("keeps Overdrive GPU animations strictly compositor-only, scoped to data-hud=overdrive, and gated on reduced-motion and forced-colors", () => {
    const overdriveCss = NodeFS.readFileSync(NodePath.join(SRC_ROOT, OVERDRIVE_STYLESHEET), "utf8");
    expect(extractBlocks(overdriveCss, KEYFRAMES).length).toBeGreaterThan(0);
    expect(findNonCompositorKeyframeProps(overdriveCss)).toEqual([]);
    expect(findUnscopedOverdriveSelectors(overdriveCss)).toEqual([]);
    expect(stopsAnimationIn(overdriveCss, REDUCED_MOTION)).toBe(true);
    expect(stopsAnimationIn(overdriveCss, FORCED_COLORS)).toBe(true);
    // Must stay lazily loaded via themeSync.ts so Stealth/Tactical pay zero entry CSS.
    const mainSrc = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "main.tsx"), "utf8");
    const tokensCss = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "styles/tokens.css"), "utf8");
    expect(mainSrc).not.toContain("hud-overdrive.css");
    expect(tokensCss).not.toContain("hud-overdrive.css");
  });

  it("reads each animation reset from its own media block", () => {
    const scope = '[data-hud="overdrive"]';
    const reset = `${scope} *, ${scope} *::before, ${scope} *::after { animation: none !important; }`;
    const splitReset = `${scope} * { animation: none !important; } ${scope} *::before { animation: none !important; } ${scope} *::after { animation: none !important; }`;
    const other = `${scope} *, ${scope} *::before, ${scope} *::after { color: red; }`;
    const unrelated = ".unrelated { animation: none !important; }";
    const missingPseudos = `${scope} * { animation: none !important; }`;
    const missingAfter = `${scope} *, ${scope} *::before { animation: none !important; }`;
    const missingBefore = `${scope} *, ${scope} *::after { animation: none !important; }`;
    const narrowed = `${scope} .only-one, ${scope} .only-one::before, ${scope} .only-one::after { animation: none !important; }`;
    const css = (reduced: string, forced: string) =>
      `@media (prefers-reduced-motion: reduce) { ${reduced} }\n@media (forced-colors: active) { ${forced} }`;
    const stops = (source: string) => [
      stopsAnimationIn(source, REDUCED_MOTION),
      stopsAnimationIn(source, FORCED_COLORS),
    ];
    expect(stops(css(reset, reset))).toEqual([true, true]);
    expect(stops(css(splitReset, reset))).toEqual([true, true]);
    expect(stops(css(other, reset))).toEqual([false, true]);
    expect(stops(css(reset, other))).toEqual([true, false]);
    expect(stops(css(`/* ${reset} */`, reset))).toEqual([false, true]);
    expect(stops(reset)).toEqual([false, false]);
    expect(stops(css(unrelated, reset))).toEqual([false, true]);
    expect(stops(css(reset, unrelated))).toEqual([true, false]);
    expect(stops(css(missingPseudos, reset))).toEqual([false, true]);
    expect(stops(css(missingAfter, missingBefore))).toEqual([false, false]);
    expect(stops(css(narrowed, narrowed))).toEqual([false, false]);
  });

  it("flags Overdrive selectors that escape, negate, or make the scope optional", () => {
    const scope = '[data-hud="overdrive"]';
    const css = `
      ${scope} .ok:not(:disabled), ${scope}:has(.x) .ok { opacity: 1; }
      :not(${scope}) .negated { opacity: 1; }
      :is(${scope}, .plain) .optional { opacity: 1; }
      @media (prefers-reduced-motion: no-preference) { .motion { opacity: 1; } }
      @media (forced-colors: active) { .forced { opacity: 1; } }
      @media (prefers-reduced-motion: reduce) {
        ${scope} *, ${scope} *::before, ${scope} *::after { animation: none !important; }
        .unrelated { animation: none !important; }
      }
      @keyframes exempt { from { opacity: 0; } }
      .after { opacity: 1; }`;
    expect(findUnscopedOverdriveSelectors(css)).toEqual([
      `:not(${scope}) .negated`,
      `:is(${scope}, .plain) .optional`,
      ".motion",
      ".forced",
      ".unrelated",
      ".after",
    ]);
  });

  it("keeps baked image data URLs out of every cockpit component and stylesheet", () => {
    expect(findImageDataUrls(COCKPIT_FILES)).toEqual([]);
  });

  it("flags image data URLs in components and stylesheets but not in test inputs", () => {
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
      write("styles/baked.css", ".a { background: url(data:image/png;base64,AAAA); }");
      write("lib/notTsx.ts", 'export const url = "data:image/png;base64,AAAA";');
      expect(findImageDataUrls(readSourceFiles(root))).toEqual([
        "components/Baked.tsx",
        "components/nested/Upper.tsx",
        "styles/baked.css",
      ]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("audits every cockpit stylesheet, including lazy ones, and keeps tokens.css the only Tailwind entry", () => {
    expect(COCKPIT_STYLESHEETS.map(({ relative }) => relative)).toEqual(
      expect.arrayContaining(["styles/tokens.css", "styles/prose.css", "styles/diff.css"]),
    );

    const tailwindEntries = COCKPIT_STYLESHEETS.filter(({ source }) =>
      /@import\s+["']tailwindcss["']/u.test(source),
    ).map(({ relative }) => relative);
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
    for (const { relative, source } of COCKPIT_FILES) {
      if (/#ffb900\b/i.test(source)) violations.push(`${relative}: hardcoded warning amber`);
      // Project monogram palettes may use any hue; stylesheets must derive violets from --accent-brand.
      if (relative.endsWith(".css") && /#a78bfa\b|167,\s*139,\s*250/i.test(source)) {
        violations.push(`${relative}: hardcoded second violet`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("ensures every cockpit <textarea> disables horizontal overflow to prevent zoom phantom scrollbars", () => {
    const audits = COCKPIT_FILES.map(auditTextareas);
    expect(audits.reduce((total, { count }) => total + count, 0)).toBeGreaterThanOrEqual(3);
    expect(audits.flatMap(({ violations }) => violations)).toEqual([]);
  });

  it("accepts overflow-x-hidden only as a class every <textarea> render path keeps", () => {
    const violations = (attributes: string) =>
      auditTextareas({
        relative: "components/Fixture.tsx",
        source: `export const Fixture = (props: Props) => <textarea ${attributes} />;`,
      }).violations.length;
    for (const accepted of [
      'className="w-full overflow-x-hidden"',
      'className={"overflow-x-hidden"}',
      "className={`overflow-x-hidden ${props.extra}`}",
      'className={props.on ? "a overflow-x-hidden" : "overflow-x-hidden b"}',
      '{...props} className="overflow-x-hidden"',
    ]) {
      expect(violations(accepted), accepted).toBe(0);
    }
    for (const rejected of [
      "",
      'title="overflow-x-hidden"',
      'className="w-full" /* overflow-x-hidden */',
      'className="md:overflow-x-hidden"',
      "className={`overflow-x-hidden${props.suffix}`}",
      'className={props.on ? "overflow-x-hidden" : "w-full"}',
      'className="overflow-x-hidden" {...props}',
    ]) {
      expect(violations(rejected), rejected).toBe(1);
    }
  });

  it("keeps every stylesheet class selector referenced in non-test cockpit source", () => {
    const indexHtml = NodeFS.readFileSync(NodePath.resolve(SRC_ROOT, "../index.html"), "utf8");
    const tokens = new Set(indexHtml.match(/[\w-]+/gu));
    for (const { relative, source } of COCKPIT_FILES) {
      if (relative.endsWith(".css")) continue;
      for (const [token] of source.matchAll(/[\w-]+/gu)) tokens.add(token);
    }

    const unused = COCKPIT_STYLESHEETS.flatMap(({ relative, source }) =>
      [...extractCssClassSelectors(source)]
        .filter((cls) => !tokens.has(cls))
        .toSorted()
        .map((cls) => `${relative}: .${cls}`),
    );
    expect(unused).toEqual([]);
  });

  it("restricts WAAPI .animate() calls to state/hudImpulse.ts across non-test cockpit source", () => {
    const hudImpulse = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "state/hudImpulse.ts"), "utf8");
    expect(/\.\s*animate\s*\(/u.test(hudImpulse)).toBe(true);
    expect(findDisallowedWaapiAnimateCalls(COCKPIT_FILES)).toEqual([]);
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
      expect(findDisallowedWaapiAnimateCalls(readSourceFiles(root))).toEqual([
        "components/Optional.ts",
        "components/Rogue.tsx",
      ]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves non-color visual differentiation under forced-colors for observatory lone signals and silent pips", () => {
    const css = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "styles/synaptic-council.css"), "utf8");
    const forcedBlock = extractBlocks(css, FORCED_COLORS)
      .map(({ body }) => body)
      .join("\n");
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
    expect(containerBlock(css, "(width < 560px)")).toContain(".hud-hdr-origin");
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
    expect(COCKPIT_STYLESHEETS.flatMap(findUnscopedHighlights)).toEqual([]);
    expect(
      findUnscopedHighlights({
        relative: "components/nested/find.css",
        source: "[data-find-active] ::highlight(a), ::highlight(b) { color: red; }",
      }),
    ).toEqual(["components/nested/find.css: ::highlight(b)"]);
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

  it("preserves non-color forced-colors tier borders across base, split, focus, and Overdrive, and disarms Focus+Overdrive pill glow", () => {
    const timelineCss = NodeFS.readFileSync(NodePath.join(STYLES, "timeline.css"), "utf8");
    const nightPanesCss = NodeFS.readFileSync(NodePath.join(STYLES, "night-panes.css"), "utf8");
    const overdriveCss = NodeFS.readFileSync(NodePath.join(STYLES, "hud-overdrive.css"), "utf8");
    const forcedOf = (css: string) =>
      extractBlocks(css, FORCED_COLORS)
        .map(({ body }) => body)
        .join("\n");

    for (const [name, css] of [
      ["timeline.css", timelineCss],
      ["night-panes.css", nightPanesCss],
      ["hud-overdrive.css", overdriveCss],
    ] as const) {
      const forced = forcedOf(css);
      expect(forced, `${name} global-cos forced-colors`).toMatch(
        /\.hud-operator-frame\[data-sender-tier="global-cos"\][^{]*\{[^}]*border-left:\s*4px double Highlight;/su,
      );
      expect(forced, `${name} project-cos forced-colors`).toMatch(
        /\.hud-operator-frame\[data-sender-tier="project-cos"\][^{]*\{[^}]*border-left:\s*3px solid Highlight;/su,
      );
      expect(forced, `${name} agent forced-colors`).toMatch(
        /\.hud-operator-frame\[data-sender-tier="agent"\][^{]*\{[^}]*border:\s*1px dashed CanvasText;/su,
      );
    }

    // Focus+Overdrive reset must beat the (0,4,0) Overdrive pill glow rule and clear linked tag shadows.
    expect(overdriveCss).toMatch(
      /\[data-hud="overdrive"\]\s+\[data-chat-focus\]\s+\[data-chat-pane\]\s+\.hud-operator-frame\[data-sender-tier\]\s+:is\(\.msg-sender-pill,\s*\.msg-sender-linked\)\s*\{[^}]*box-shadow:\s*none;[^}]*text-shadow:\s*none;/su,
    );
  });
});
