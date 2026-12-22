// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- shared plain-Node budget helper imported by smoke-installed-artifact.ts and check-cockpit-budgets.ts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

export const ENTRY_JS_GZIP_BUDGET_BYTES = 175_000;
export const ENTRY_CSS_GZIP_BUDGET_BYTES = 15_000;
export const PIERRE_WORDS_CHUNK_GZIP_BUDGET_BYTES = 95_000;
export const WORKSPACE_JS_GZIP_BUDGET_BYTES = 35_000;
export const WORKSPACE_CSS_GZIP_BUDGET_BYTES = 3_000;
const BUDGET_WARNING_RATIO = 0.9;

const PIERRE_WORDS_SOURCE_PATTERN = /(?:^|[/\\])(?:@pierre[+/\\]words|pierre-words)(?=[@/\\]|$)/i;
const WORKSPACE_ASSET_PATTERN = /^App-[\w-]+\.(js|css)$/;
const FORBIDDEN_BAKED_ORIGIN_PATTERN = /\bVITE_(?:HTTP|WS)_URL\b/;
const FORBIDDEN_LOOPBACK_ORIGIN_PATTERN =
  /(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+/i;

export interface VerifyClientBundleBudgetsOptions {
  readonly label?: string | undefined;
  readonly githubActions?: boolean | undefined;
  readonly warn?: ((message: string) => void) | undefined;
}

export interface ClientBundleBudgetReport {
  readonly entryJsGzipBytes: number;
  readonly entryCssGzipBytes: number;
  readonly pierreWordsGzipBytes: number;
  readonly workspaceJsGzipBytes: number;
  readonly workspaceCssGzipBytes: number;
  readonly entryJsFiles: ReadonlyArray<string>;
  readonly entryCssFiles: ReadonlyArray<string>;
  readonly pierreWordsChunks: ReadonlyArray<string>;
}

export interface CssSegmentStats {
  readonly rawBytes: number;
  readonly gzipBytes: number;
}

export interface EntryCssComposition {
  readonly utilities: CssSegmentStats;
  readonly preflight: CssSegmentStats;
  readonly theme: CssSegmentStats;
  readonly app: CssSegmentStats;
  readonly totalRawBytes: number;
  readonly totalGzipBytes: number;
}

function assertBudgetCondition(
  condition: unknown,
  message: string,
  label: string,
): asserts condition {
  if (!condition) {
    throw new Error(`${label} failed: ${message}`);
  }
}

export function readClientSourceMap(mapPath: string): {
  readonly sources: ReadonlyArray<unknown>;
  readonly sourcesContent: ReadonlyArray<unknown>;
} {
  const parsed = JSON.parse(NodeFS.readFileSync(mapPath, "utf8")) as {
    readonly sources?: ReadonlyArray<unknown>;
    readonly sourcesContent?: ReadonlyArray<unknown>;
  };
  return {
    sources: Array.isArray(parsed.sources) ? parsed.sources : [],
    sourcesContent: Array.isArray(parsed.sourcesContent) ? parsed.sourcesContent : [],
  };
}

export function parseEntryAssetsFromIndexHtml(indexHtml: string): {
  readonly entryJsFiles: ReadonlyArray<string>;
  readonly entryCssFiles: ReadonlyArray<string>;
} {
  const entryJsFiles = new Set<string>();
  const entryCssFiles = new Set<string>();

  for (const match of indexHtml.matchAll(/<script\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/\btype\s*=\s*["']module["']/i.test(tag)) continue;
    const srcMatch = /\bsrc\s*=\s*["']\/assets\/([^"']+\.m?js)["']/i.exec(tag);
    if (srcMatch?.[1]) entryJsFiles.add(srcMatch[1]);
  }

  for (const match of indexHtml.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    if (/\brel\s*=\s*["']stylesheet["']/i.test(tag)) {
      const hrefMatch = /\bhref\s*=\s*["']\/assets\/([^"']+\.css)["']/i.exec(tag);
      if (hrefMatch?.[1]) entryCssFiles.add(hrefMatch[1]);
    } else if (/\brel\s*=\s*["']modulepreload["']/i.test(tag)) {
      const hrefMatch = /\bhref\s*=\s*["']\/assets\/([^"']+\.m?js)["']/i.exec(tag);
      if (hrefMatch?.[1]) entryJsFiles.add(hrefMatch[1]);
    }
  }

  return {
    entryJsFiles: [...entryJsFiles],
    entryCssFiles: [...entryCssFiles],
  };
}

function gzipSizeOfFile(filePath: string): number {
  return NodeZlib.gzipSync(NodeFS.readFileSync(filePath)).byteLength;
}

function measureCssSegment(text: string): CssSegmentStats {
  if (text.length === 0) return { rawBytes: 0, gzipBytes: 0 };
  const rawBytes = Buffer.byteLength(text, "utf8");
  return { rawBytes, gzipBytes: NodeZlib.gzipSync(text).byteLength };
}

function splitTopLevelCssBlocks(css: string): ReadonlyArray<string> {
  const blocks: Array<string> = [];
  let index = 0;
  while (index < css.length) {
    while (index < css.length && /\s/u.test(css[index]!)) index += 1;
    if (index >= css.length) break;
    if (css.startsWith("/*", index)) {
      const commentEnd = css.indexOf("*/", index + 2);
      index = commentEnd === -1 ? css.length : commentEnd + 2;
      continue;
    }
    const start = index;
    let depth = 0;
    let quote: '"' | "'" | null = null;
    while (index < css.length) {
      const ch = css[index]!;
      if (quote !== null) {
        if (ch === "\\") {
          index += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (css.startsWith("/*", index)) {
        const commentEnd = css.indexOf("*/", index + 2);
        index = commentEnd === -1 ? css.length : commentEnd + 2;
        continue;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth <= 0) {
          index += 1;
          break;
        }
      } else if (ch === ";" && depth === 0) {
        index += 1;
        break;
      }
      index += 1;
    }
    const block = css.slice(start, index).trim();
    if (block.length > 0) blocks.push(block);
  }
  return blocks;
}

function classifyCssBlock(block: string): "utilities" | "preflight" | "theme" | "app" {
  if (/^@layer\s+utilities\b/i.test(block)) return "utilities";
  if (/^@layer\s+base\b/i.test(block)) return "preflight";
  if (
    /^@layer\s+(?:theme|properties)\b/i.test(block) ||
    /^@layer\s+[^;{]+;/i.test(block) ||
    /^@(?:property|font-face)\b/i.test(block) ||
    /^:root\b/i.test(block) ||
    /^\[data-(?:theme|hud|posture|stream-width)\b/i.test(block)
  ) {
    return "theme";
  }
  return "app";
}

export function analyzeEntryCssComposition(css: string): EntryCssComposition {
  const buckets = { utilities: "", preflight: "", theme: "", app: "" };
  for (const block of splitTopLevelCssBlocks(css)) {
    buckets[classifyCssBlock(block)] += block;
  }
  const totalRawBytes = Buffer.byteLength(css, "utf8");
  const totalGzipBytes = css.length === 0 ? 0 : NodeZlib.gzipSync(css).byteLength;
  return {
    utilities: measureCssSegment(buckets.utilities),
    preflight: measureCssSegment(buckets.preflight),
    theme: measureCssSegment(buckets.theme),
    app: measureCssSegment(buckets.app),
    totalRawBytes,
    totalGzipBytes,
  };
}

export function printEntryCssBreakdown(
  assetsDir: string,
  entryCssFiles: ReadonlyArray<string>,
  warn: (message: string) => void = console.warn,
): EntryCssComposition {
  const combinedCss = entryCssFiles
    .map((cssFile) => NodeFS.readFileSync(NodePath.join(assetsDir, cssFile), "utf8"))
    .join("\n");
  const composition = analyzeEntryCssComposition(combinedCss);
  warn("Entry CSS composition breakdown (raw / standalone gzip):");
  const segments: ReadonlyArray<readonly [string, CssSegmentStats]> = [
    ["utilities", composition.utilities],
    ["preflight", composition.preflight],
    ["theme", composition.theme],
    ["app", composition.app],
  ];
  for (const [name, stats] of segments) {
    const share =
      composition.totalRawBytes > 0
        ? ((stats.rawBytes / composition.totalRawBytes) * 100).toFixed(1)
        : "0.0";
    warn(`  ${name}: ${stats.rawBytes}B raw (${share}%), ${stats.gzipBytes}B gz`);
  }
  return composition;
}

export function warnOnBudgetHeadroom(
  metric: string,
  bytes: number,
  budget: number,
  options: VerifyClientBundleBudgetsOptions = {},
): boolean {
  if (bytes <= budget * BUDGET_WARNING_RATIO) return false;
  const label = options.label ?? "smoke:artifact";
  const warn = options.warn ?? console.warn;
  const githubActions = options.githubActions ?? process.env.GITHUB_ACTIONS === "true";
  const percent = ((bytes / budget) * 100).toFixed(1);
  warn(`${label} warning: ${metric} is ${bytes}B, above 90% of its ${budget}B budget`);
  if (githubActions) {
    warn(
      `::warning title=Cockpit bundle budget (${metric})::${metric} is ${bytes}B (${percent}% of ${budget}B budget)`,
    );
  }
  return true;
}

export function printLargestEntrySources(
  assetsDir: string,
  entryJsFiles: ReadonlyArray<string>,
  warn: (message: string) => void = console.warn,
): void {
  const modules: Array<{ source: string; bytes: number }> = [];
  for (const jsFile of entryJsFiles) {
    const mapPath = NodePath.join(assetsDir, `${jsFile}.map`);
    if (!NodeFS.existsSync(mapPath)) continue;
    const { sources, sourcesContent } = readClientSourceMap(mapPath);
    for (const [index, source] of sources.entries()) {
      const content = sourcesContent[index];
      if (typeof source === "string" && typeof content === "string") {
        modules.push({ source, bytes: Buffer.byteLength(content) });
      }
    }
  }
  warn("Largest entry JS modules by original source bytes:");
  for (const { source, bytes } of modules.sort((a, b) => b.bytes - a.bytes).slice(0, 5)) {
    warn(`  ${bytes}B ${source}`);
  }
}

export function verifyClientBundleBudgets(
  assetsDir: string,
  indexHtmlPath: string,
  options: VerifyClientBundleBudgetsOptions = {},
): ClientBundleBudgetReport {
  const label = options.label ?? "smoke:artifact";
  const warn = options.warn ?? console.warn;
  const indexHtml = NodeFS.readFileSync(indexHtmlPath, "utf8");
  const { entryJsFiles, entryCssFiles } = parseEntryAssetsFromIndexHtml(indexHtml);
  assertBudgetCondition(
    entryJsFiles.length > 0,
    `Could not identify any entry module <script src="/assets/*.js"> in ${indexHtmlPath}`,
    label,
  );
  assertBudgetCondition(
    entryCssFiles.length > 0,
    `Could not identify any entry stylesheet <link href="/assets/*.css"> in ${indexHtmlPath}`,
    label,
  );

  let entryJsGzipBytes = 0;
  for (const jsFile of entryJsFiles) {
    const fullPath = NodePath.join(assetsDir, jsFile);
    assertBudgetCondition(NodeFS.existsSync(fullPath), `Missing entry JS asset ${jsFile}`, label);
    entryJsGzipBytes += gzipSizeOfFile(fullPath);
  }
  warnOnBudgetHeadroom("entryJsGz", entryJsGzipBytes, ENTRY_JS_GZIP_BUDGET_BYTES, options);
  if (entryJsGzipBytes > ENTRY_JS_GZIP_BUDGET_BYTES) {
    printLargestEntrySources(assetsDir, entryJsFiles, warn);
  }
  assertBudgetCondition(
    entryJsGzipBytes <= ENTRY_JS_GZIP_BUDGET_BYTES,
    `Entry JS gzip size ${entryJsGzipBytes}B exceeds budget ${ENTRY_JS_GZIP_BUDGET_BYTES}B (${entryJsFiles.join(", ")})`,
    label,
  );

  let entryCssGzipBytes = 0;
  for (const cssFile of entryCssFiles) {
    const fullPath = NodePath.join(assetsDir, cssFile);
    assertBudgetCondition(NodeFS.existsSync(fullPath), `Missing entry CSS asset ${cssFile}`, label);
    entryCssGzipBytes += gzipSizeOfFile(fullPath);
  }
  const cssAboveWarning = warnOnBudgetHeadroom(
    "entryCssGz",
    entryCssGzipBytes,
    ENTRY_CSS_GZIP_BUDGET_BYTES,
    options,
  );
  if (cssAboveWarning) {
    printEntryCssBreakdown(assetsDir, entryCssFiles, warn);
  }
  assertBudgetCondition(
    entryCssGzipBytes <= ENTRY_CSS_GZIP_BUDGET_BYTES,
    `Entry CSS gzip size ${entryCssGzipBytes}B exceeds budget ${ENTRY_CSS_GZIP_BUDGET_BYTES}B (${entryCssFiles.join(", ")})`,
    label,
  );

  const jsFiles = NodeFS.readdirSync(assetsDir)
    .filter((name) => /\.m?js$/.test(name))
    .sort();
  assertBudgetCondition(jsFiles.length > 0, `No emitted .js assets in ${assetsDir}`, label);

  const pierreWordsChunks: Array<string> = [];
  for (const jsFile of jsFiles) {
    const jsPath = NodePath.join(assetsDir, jsFile);
    const jsContent = NodeFS.readFileSync(jsPath, "utf8");
    const bakedOrigin = FORBIDDEN_BAKED_ORIGIN_PATTERN.exec(jsContent);
    assertBudgetCondition(
      bakedOrigin === null,
      `Built JS ${jsFile} references forbidden baked origin env var ${bakedOrigin?.[0] ?? ""}`,
      label,
    );
    const bakedLoopback = FORBIDDEN_LOOPBACK_ORIGIN_PATTERN.exec(jsContent);
    assertBudgetCondition(
      bakedLoopback === null,
      `Built JS ${jsFile} contains forbidden baked loopback origin ${bakedLoopback?.[0] ?? ""}`,
      label,
    );

    const mapPath = `${jsPath}.map`;
    if (!NodeFS.existsSync(mapPath)) {
      if (PIERRE_WORDS_SOURCE_PATTERN.test(jsContent)) {
        pierreWordsChunks.push(jsFile);
      }
      continue;
    }
    const { sources } = readClientSourceMap(mapPath);
    if (
      sources.some(
        (source) => typeof source === "string" && PIERRE_WORDS_SOURCE_PATTERN.test(source),
      )
    ) {
      pierreWordsChunks.push(jsFile);
    }
  }

  assertBudgetCondition(
    pierreWordsChunks.length > 0,
    `Could not locate lazy @pierre/words chunk in ${assetsDir}`,
    label,
  );
  const entryJsSet = new Set(entryJsFiles);
  for (const chunk of pierreWordsChunks) {
    assertBudgetCondition(
      !entryJsSet.has(chunk),
      `@pierre/words chunk ${chunk} must be lazy-loaded, not bundled into the entry JS`,
      label,
    );
  }

  const pierreWordsGzipBytes = pierreWordsChunks.reduce(
    (sum, chunk) => sum + gzipSizeOfFile(NodePath.join(assetsDir, chunk)),
    0,
  );
  warnOnBudgetHeadroom(
    "pierreWordsGz",
    pierreWordsGzipBytes,
    PIERRE_WORDS_CHUNK_GZIP_BUDGET_BYTES,
    options,
  );
  assertBudgetCondition(
    pierreWordsGzipBytes <= PIERRE_WORDS_CHUNK_GZIP_BUDGET_BYTES,
    `Lazy @pierre/words chunk gzip size ${pierreWordsGzipBytes}B exceeds budget ${PIERRE_WORDS_CHUNK_GZIP_BUDGET_BYTES}B (${pierreWordsChunks.join(", ")})`,
    label,
  );

  const measureWorkspace = (extension: "js" | "css", metric: string, budget: number) => {
    const files = NodeFS.readdirSync(assetsDir).filter(
      (name) => WORKSPACE_ASSET_PATTERN.exec(name)?.[1] === extension,
    );
    const bytes = files.reduce(
      (sum, file) => sum + gzipSizeOfFile(NodePath.join(assetsDir, file)),
      0,
    );
    warnOnBudgetHeadroom(metric, bytes, budget, options);
    assertBudgetCondition(
      bytes <= budget,
      `Workspace ${extension.toUpperCase()} gzip size ${bytes}B exceeds budget ${budget}B (${files.join(", ")})`,
      label,
    );
    return { files, bytes };
  };
  const workspaceJs = measureWorkspace("js", "workspaceJsGz", WORKSPACE_JS_GZIP_BUDGET_BYTES);
  assertBudgetCondition(
    workspaceJs.files.length > 0,
    `Could not locate the workspace chunk (App-*.js) in ${assetsDir}`,
    label,
  );
  assertBudgetCondition(
    !workspaceJs.files.some((file) => entryJsSet.has(file)),
    `Workspace chunk ${workspaceJs.files.join(", ")} must load after sign-in, not with the entry JS`,
    label,
  );
  const workspaceCss = measureWorkspace("css", "workspaceCssGz", WORKSPACE_CSS_GZIP_BUDGET_BYTES);

  return {
    entryJsGzipBytes,
    entryCssGzipBytes,
    pierreWordsGzipBytes,
    workspaceJsGzipBytes: workspaceJs.bytes,
    workspaceCssGzipBytes: workspaceCss.bytes,
    entryJsFiles,
    entryCssFiles,
    pierreWordsChunks,
  };
}
