import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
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

const FORBIDDEN_PATTERNS: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
  { label: "backdrop-filter CSS", regex: /\bbackdrop-filter\b/i },
  { label: "Tailwind backdrop-blur", regex: /\bbackdrop-blur(?:-[a-z0-9[\]]+)?\b/i },
  {
    label: "Looping Tailwind animations",
    regex: /\banimate-(?:spin|pulse|bounce|ping)\b/i,
  },
  { label: "CSS @keyframes", regex: /@keyframes\b/i },
  {
    label: "Infinite CSS animation",
    regex: /animation(?:-iteration-count)?\s*:[^;\n]*\binfinite\b/i,
  },
  { label: "Baked-in origin env vars", regex: /\bVITE_(?:HTTP|WS)_URL\b/ },
  { label: "Unsafe allow-same-origin iframe sandbox", regex: /\ballow-same-origin\b/ },
];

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

describe("cockpit CSS and rendering discipline audit", () => {
  it("contains zero backdrop-filter, looping CSS animations, baked origins, or allow-same-origin iframes", () => {
    const files = collectSourceFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(5);

    const violations: string[] = [];
    for (const filePath of files) {
      const content = NodeFS.readFileSync(filePath, "utf8");
      const relative = NodePath.relative(SRC_ROOT, filePath);
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.regex.test(content)) {
          violations.push(`${relative}: forbidden ${rule.label}`);
        }
      }
    }

    expect(violations).toEqual([]);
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

  it("preserves non-color visual differentiation under forced-colors for observatory fault lines, lone-blocker pods, and ring tones", () => {
    const css = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "styles/synaptic-council.css"), "utf8");
    const forcedIdx = css.indexOf("@media (forced-colors: active)");
    expect(forcedIdx).toBeGreaterThan(-1);
    const forcedBlock = css.slice(forcedIdx);
    expect(forcedBlock).toMatch(/\.syn-obs-chord-fault\s*\{[^}]*stroke-dasharray:/s);
    expect(forcedBlock).toMatch(
      /\.syn-obs-pod\[data-lone-blocker="true"\]\s+\.syn-obs-pod-box[^}]*stroke-dasharray:/s,
    );
    expect(forcedBlock).toMatch(
      /\.syn-obs-ring-seg\[data-ring-tone="block"\]\s*\{[^}]*stroke-dasharray:/s,
    );
    expect(forcedBlock).toMatch(
      /\.syn-obs-ring-seg\[data-ring-tone="changes"\]\s*\{[^}]*stroke-dasharray:/s,
    );
    expect(forcedBlock).toMatch(
      /\.syn-obs-ring-seg\[data-ring-tone="approve"\]\s*\{[^}]*stroke-dasharray:\s*none;/s,
    );
  });
});
