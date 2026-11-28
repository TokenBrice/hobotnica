// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit static source audit test.
import * as NodeFS from "node:fs";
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

  it("excludes test files from Tailwind CSS scanning so audit patterns never leak into production CSS", () => {
    const tokensCss = NodeFS.readFileSync(NodePath.join(SRC_ROOT, "styles/tokens.css"), "utf8");
    expect(tokensCss).toContain('@source not "../**/*.test.*";');
  });
});
