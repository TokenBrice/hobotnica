// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalFetch:off globalConsole:off - standalone Node smoke script executed outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import ts from "typescript-legacy";
import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";
import { deriveRuntimeLockfile } from "./lib/stage-runtime-deps.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const cockpitSrcDir = NodePath.join(repoRoot, "apps/cockpit/src");
const iconSources = {
  "favicon.svg": "apps/cockpit/public/favicon.svg",
  "hobotnica-128.png": "apps/desktop/icons/128x128.png",
};
const serverPackageJsonSource = NodePath.join(repoRoot, "apps/server/package.json");
const serverDistSource = NodePath.join(repoRoot, "apps/server/dist");
const serverNodeModulesSource = NodePath.join(repoRoot, "apps/server/node_modules");

const EFFECT_SOURCE_PATTERN =
  /(?:^|[/\\])(?:effect|@effect)(?:@[^/\\]+)?[/\\]|(?:^|[/\\])effect(?:\.[cm]?[jt]s)?$/i;
const EFFECT_JS_REFERENCE_PATTERN = /["']@?effect\//i;
const SHARED_SOURCE_PATTERN = /(?:^|\/)packages\/shared\/src\/(.*)$/;
const ALLOWED_SHARED_SOURCES = new Set([
  "orchestrationV2Timeline.ts",
  "pinOrderKey.ts",
  "rosterMatch.ts",
]);
const ENTRY_JS_GZIP_BUDGET_BYTES = 175_000;
const ENTRY_CSS_GZIP_BUDGET_BYTES = 15_000;
const PIERRE_WORDS_CHUNK_GZIP_BUDGET_BYTES = 95_000;
const PIERRE_WORDS_SOURCE_PATTERN = /(?:^|[/\\])(?:@pierre[+/\\]words|pierre-words)(?=[@/\\]|$)/i;
const FORBIDDEN_BAKED_ORIGIN_PATTERN = /\bVITE_(?:HTTP|WS)_URL\b/;
const FORBIDDEN_LOOPBACK_ORIGIN_PATTERN =
  /(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+/i;

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`smoke:artifact failed: ${message}`);
  }
}

export function verifyExternalImports(
  filename: string,
  source: string,
  dependencies: ReadonlySet<string>,
): void {
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.ESNext, true);
  const loaders = new Set(["require", "__require"]);
  const imports: Array<{ loader: string; specifier: string }> = [];

  function record(loader: string, specifier: ts.Node | undefined) {
    if (specifier && ts.isStringLiteralLike(specifier)) {
      imports.push({ loader, specifier: specifier.text });
    }
  }

  const isCreateRequireFactory = (node: ts.Expression): boolean => {
    const callee = ts.isPropertyAccessExpression(node) ? node.name : node;
    return ts.isIdentifier(callee) && /^createRequire(?:\$\d+)?$/.test(callee.text);
  };

  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      record("import", node.moduleSpecifier);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      isCreateRequireFactory(node.initializer.expression)
    ) {
      loaders.add(node.name.text);
    }
    if (ts.isCallExpression(node)) {
      const loader = node.expression;
      if (loader.kind === ts.SyntaxKind.ImportKeyword) record("import", node.arguments[0]);
      if (ts.isCallExpression(loader) && isCreateRequireFactory(loader.expression)) {
        record("require", node.arguments[0]);
      }
      if (ts.isIdentifier(loader)) {
        const arg = node.arguments[0];
        if (
          loader.text === "__require" &&
          arg &&
          ts.isStringLiteralLike(arg) &&
          (arg.text === "bufferutil" || arg.text === "utf-8-validate")
        ) {
          // ws catches missing native accelerators and falls back to JavaScript.
          const block = ts.findAncestor(node.parent, ts.isStatement)?.parent;
          if (
            block &&
            ts.isTryStatement(block.parent) &&
            block === block.parent.tryBlock &&
            block.parent.catchClause?.block.statements.length === 0
          )
            return;
        }
        record(loader.text, arg);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(tree);
  for (const { loader, specifier } of imports) {
    if (loader !== "import" && !loaders.has(loader)) continue;
    if (NodeModule.isBuiltin(specifier) || /^(?:[./#]|[a-z]+:)/i.test(specifier)) continue;
    const segments = specifier.split("/");
    const name = segments.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    assertCondition(
      dependencies.has(name),
      `${filename} imports unstaged runtime dependency ${specifier}`,
    );
  }
}

function stageRuntimeDependencies(stageRoot: string, declared: Readonly<Record<string, string>>) {
  const installHint = "Run `vp i` first to populate the local pnpm store.";
  const modulesFile = NodePath.join(repoRoot, "node_modules", ".modules.yaml");
  assertCondition(NodeFS.existsSync(modulesFile), `Missing ${modulesFile}. ${installHint}`);
  const { storeDir } = JSON.parse(NodeFS.readFileSync(modulesFile, "utf8")) as {
    storeDir?: string;
  };
  assertCondition(storeDir, `Missing pnpm storeDir in ${modulesFile}. ${installHint}`);
  const runtime = selectCliRuntimeExternalDependencies(declared);
  // Outbound HTTP loads Undici via createRequire, outside the bundler's import graph.
  if (declared.undici !== undefined) runtime.undici = declared.undici;
  const dependencies = Object.fromEntries(
    Object.keys(runtime).map((name) => {
      const manifest = NodePath.join(serverNodeModulesSource, name, "package.json");
      assertCondition(
        NodeFS.existsSync(manifest),
        `Missing installed runtime package ${name}. ${installHint}`,
      );
      const { version } = JSON.parse(NodeFS.readFileSync(manifest, "utf8")) as { version: string };
      return [name, version];
    }),
  );
  NodeFS.writeFileSync(
    NodePath.join(stageRoot, "package.json"),
    JSON.stringify({ name: "hobotnica", private: true, type: "module", dependencies }) + "\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(stageRoot, "pnpm-lock.yaml"),
    deriveRuntimeLockfile(
      NodeFS.readFileSync(NodePath.join(repoRoot, "pnpm-lock.yaml"), "utf8"),
      "apps/server",
      dependencies,
    ),
  );
  const install = NodeChildProcess.spawnSync(
    "pnpm",
    [
      "--dir",
      stageRoot,
      "install",
      "--ignore-workspace",
      "--ignore-scripts",
      "--frozen-lockfile",
      "--offline",
      "--trust-lockfile",
      "--frozen-store",
      "--store-dir",
      NodePath.dirname(storeDir),
      "--package-import-method",
      "copy",
      "--node-linker",
      "isolated",
      "--config.enable-global-virtual-store=false",
    ],
    {
      // Vite+ selects the workspace's pinned pnpm before it applies --dir.
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        TMPDIR: stageRoot,
        TMP: stageRoot,
        TEMP: stageRoot,
        pnpm_config_cache_dir: NodePath.join(stageRoot, "pnpm-metadata"),
      },
    },
  );
  assertCondition(
    install.status === 0,
    `Offline runtime install failed. ${installHint}\n${install.error?.message ?? ""}\n${install.stdout ?? ""}${install.stderr ?? ""}`,
  );
  const stagePrefix = NodeFS.realpathSync(stageRoot) + NodePath.sep;
  for (const name of Object.keys(dependencies)) {
    const pkg = NodePath.join(stageRoot, "node_modules", name);
    assertCondition(
      NodeFS.existsSync(pkg) && NodeFS.realpathSync(pkg).startsWith(stagePrefix),
      `Runtime dependency ${name} was not installed inside the smoke stage.`,
    );
  }
  return new Set(Object.keys(dependencies));
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = NodeNet.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not determine ephemeral port.")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

function verifyZeroBakedOriginsInCockpitSource(srcDir: string): number {
  assertCondition(NodeFS.existsSync(srcDir), `Missing cockpit source directory ${srcDir}`);
  let scannedFiles = 0;

  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!/\.tsx?$/i.test(entry.name)) continue;
      if (/\.(?:test|spec)\.tsx?$/i.test(entry.name)) continue;

      scannedFiles += 1;
      const source = NodeFS.readFileSync(fullPath, "utf8");
      const bakedOrigin = FORBIDDEN_BAKED_ORIGIN_PATTERN.exec(source);
      assertCondition(
        bakedOrigin === null,
        `Cockpit source ${NodePath.relative(repoRoot, fullPath)} references forbidden baked origin env var ${bakedOrigin?.[0] ?? ""}`,
      );
    }
  };

  walk(srcDir);
  assertCondition(scannedFiles > 0, `No non-test TypeScript files found in ${srcDir}`);
  return scannedFiles;
}

function verifyZeroEffectInClientMaps(assetsDir: string): number {
  const entries = NodeFS.readdirSync(assetsDir);
  const mapFiles = entries.filter((name) => name.endsWith(".map")).sort();
  assertCondition(mapFiles.length > 0, `No sourcemap files found in ${assetsDir}`);

  for (const mapFile of mapFiles) {
    const mapPath = NodePath.join(assetsDir, mapFile);
    const { sources } = readClientSourceMap(mapPath);
    const offending = sources.filter(
      (entry): entry is string => typeof entry === "string" && EFFECT_SOURCE_PATTERN.test(entry),
    );
    assertCondition(
      offending.length === 0,
      `Client sourcemap ${mapFile} references Effect modules: ${offending.slice(0, 5).join(", ")}`,
    );
    for (const source of sources) {
      if (typeof source !== "string") continue;
      const normalized = NodePath.posix.normalize(source.replaceAll("\\", "/"));
      const sharedPath = SHARED_SOURCE_PATTERN.exec(normalized)?.[1];
      assertCondition(
        sharedPath === undefined || ALLOWED_SHARED_SOURCES.has(sharedPath),
        `Client sourcemap ${mapFile} references a shared module outside the allowlist: ${source}`,
      );
    }
  }

  const jsFiles = entries.filter((name) => name.endsWith(".js") || name.endsWith(".mjs")).sort();
  for (const jsFile of jsFiles) {
    const jsPath = NodePath.join(assetsDir, jsFile);
    if (NodeFS.existsSync(`${jsPath}.map`)) continue;
    const jsContent = NodeFS.readFileSync(jsPath, "utf8");
    const effectRef = EFFECT_JS_REFERENCE_PATTERN.exec(jsContent);
    assertCondition(
      effectRef === null,
      `Built JS asset without sourcemap ${jsFile} references Effect module (${effectRef?.[0] ?? ""})`,
    );
  }

  return mapFiles.length;
}

function verifyBuiltCssCompliance(assetsDir: string): number {
  const cssFiles = NodeFS.readdirSync(assetsDir)
    .filter((name) => name.endsWith(".css"))
    .sort();
  assertCondition(cssFiles.length > 0, `No emitted .css files found in ${assetsDir}`);

  for (const cssFile of cssFiles) {
    const cssPath = NodePath.join(assetsDir, cssFile);
    const css = NodeFS.readFileSync(cssPath, "utf8");
    assertCondition(
      !/backdrop-filter/i.test(css),
      `Built CSS ${cssFile} contains forbidden backdrop-filter rule`,
    );
    assertCondition(
      !/@keyframes\b/i.test(css),
      `Built CSS ${cssFile} contains forbidden @keyframes rule`,
    );
    assertCondition(
      !/animation-iteration-count\s*:\s*infinite\b/i.test(css) &&
        !/animation\s*:[^;{}]*\binfinite\b/i.test(css),
      `Built CSS ${cssFile} contains forbidden infinite CSS animation`,
    );
  }
  return cssFiles.length;
}

function parseEntryAssetsFromIndexHtml(indexHtml: string): {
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

function readClientSourceMap(mapPath: string) {
  const parsed = JSON.parse(NodeFS.readFileSync(mapPath, "utf8")) as {
    readonly sources?: ReadonlyArray<unknown>;
    readonly sourcesContent?: ReadonlyArray<unknown>;
  };
  return {
    sources: Array.isArray(parsed.sources) ? parsed.sources : [],
    sourcesContent: Array.isArray(parsed.sourcesContent) ? parsed.sourcesContent : [],
  };
}

function warnOnBudgetHeadroom(metric: string, bytes: number, budget: number): void {
  if (bytes > budget * 0.9) {
    console.warn(
      `smoke:artifact warning: ${metric} is ${bytes}B, above 90% of its ${budget}B budget`,
    );
  }
}

function printLargestEntrySources(assetsDir: string, entryJsFiles: ReadonlyArray<string>): void {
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
  console.warn("Largest entry JS modules by original source bytes:");
  for (const { source, bytes } of modules.sort((a, b) => b.bytes - a.bytes).slice(0, 5)) {
    console.warn(`  ${bytes}B ${source}`);
  }
}

function verifyClientBundleBudgets(
  assetsDir: string,
  stagedIndexHtml: string,
): {
  readonly entryJsGzipBytes: number;
  readonly entryCssGzipBytes: number;
  readonly pierreWordsGzipBytes: number;
} {
  const indexHtml = NodeFS.readFileSync(stagedIndexHtml, "utf8");
  const { entryJsFiles, entryCssFiles } = parseEntryAssetsFromIndexHtml(indexHtml);
  assertCondition(
    entryJsFiles.length > 0,
    `Could not identify any entry module <script src="/assets/*.js"> in ${stagedIndexHtml}`,
  );
  assertCondition(
    entryCssFiles.length > 0,
    `Could not identify any entry stylesheet <link href="/assets/*.css"> in ${stagedIndexHtml}`,
  );

  let entryJsGzipBytes = 0;
  for (const jsFile of entryJsFiles) {
    const fullPath = NodePath.join(assetsDir, jsFile);
    assertCondition(NodeFS.existsSync(fullPath), `Missing entry JS asset ${jsFile}`);
    entryJsGzipBytes += gzipSizeOfFile(fullPath);
  }
  warnOnBudgetHeadroom("entryJsGz", entryJsGzipBytes, ENTRY_JS_GZIP_BUDGET_BYTES);
  if (entryJsGzipBytes > ENTRY_JS_GZIP_BUDGET_BYTES) {
    printLargestEntrySources(assetsDir, entryJsFiles);
  }
  assertCondition(
    entryJsGzipBytes <= ENTRY_JS_GZIP_BUDGET_BYTES,
    `Entry JS gzip size ${entryJsGzipBytes}B exceeds budget ${ENTRY_JS_GZIP_BUDGET_BYTES}B (${entryJsFiles.join(", ")})`,
  );

  let entryCssGzipBytes = 0;
  for (const cssFile of entryCssFiles) {
    const fullPath = NodePath.join(assetsDir, cssFile);
    assertCondition(NodeFS.existsSync(fullPath), `Missing entry CSS asset ${cssFile}`);
    entryCssGzipBytes += gzipSizeOfFile(fullPath);
  }
  warnOnBudgetHeadroom("entryCssGz", entryCssGzipBytes, ENTRY_CSS_GZIP_BUDGET_BYTES);
  assertCondition(
    entryCssGzipBytes <= ENTRY_CSS_GZIP_BUDGET_BYTES,
    `Entry CSS gzip size ${entryCssGzipBytes}B exceeds budget ${ENTRY_CSS_GZIP_BUDGET_BYTES}B (${entryCssFiles.join(", ")})`,
  );

  const jsFiles = NodeFS.readdirSync(assetsDir)
    .filter((name) => /\.m?js$/.test(name))
    .sort();
  assertCondition(jsFiles.length > 0, `No emitted .js assets in ${assetsDir}`);

  const pierreWordsChunks: string[] = [];
  for (const jsFile of jsFiles) {
    const jsPath = NodePath.join(assetsDir, jsFile);
    const jsContent = NodeFS.readFileSync(jsPath, "utf8");
    const bakedOrigin = FORBIDDEN_BAKED_ORIGIN_PATTERN.exec(jsContent);
    assertCondition(
      bakedOrigin === null,
      `Built JS ${jsFile} references forbidden baked origin env var ${bakedOrigin?.[0] ?? ""}`,
    );
    const bakedLoopback = FORBIDDEN_LOOPBACK_ORIGIN_PATTERN.exec(jsContent);
    assertCondition(
      bakedLoopback === null,
      `Built JS ${jsFile} contains forbidden baked loopback origin ${bakedLoopback?.[0] ?? ""}`,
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

  assertCondition(
    pierreWordsChunks.length > 0,
    `Could not locate lazy @pierre/words chunk in ${assetsDir}`,
  );
  const entryJsSet = new Set(entryJsFiles);
  for (const chunk of pierreWordsChunks) {
    assertCondition(
      !entryJsSet.has(chunk),
      `@pierre/words chunk ${chunk} must be lazy-loaded, not bundled into the entry JS`,
    );
  }

  const pierreWordsGzipBytes = pierreWordsChunks.reduce(
    (sum, chunk) => sum + gzipSizeOfFile(NodePath.join(assetsDir, chunk)),
    0,
  );
  warnOnBudgetHeadroom("pierreWordsGz", pierreWordsGzipBytes, PIERRE_WORDS_CHUNK_GZIP_BUDGET_BYTES);
  assertCondition(
    pierreWordsGzipBytes <= PIERRE_WORDS_CHUNK_GZIP_BUDGET_BYTES,
    `Lazy @pierre/words chunk gzip size ${pierreWordsGzipBytes}B exceeds budget ${PIERRE_WORDS_CHUNK_GZIP_BUDGET_BYTES}B (${pierreWordsChunks.join(", ")})`,
  );

  return { entryJsGzipBytes, entryCssGzipBytes, pierreWordsGzipBytes };
}

function verifyClaudeHistoryWorker(stagedDist: string, stageRoot: string, tempHome: string): void {
  const workerPath = NodePath.join(stagedDist, "claude-history-worker.mjs");
  assertCondition(NodeFS.existsSync(workerPath), `Missing ${workerPath}`);

  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [
      workerPath,
      "getSessionMessages",
      "00000000-0000-4000-8000-000000000000",
      JSON.stringify({ dir: tempHome }),
    ],
    {
      cwd: stageRoot,
      encoding: "utf8",
      env: { ...process.env, HOBOTNICA_HOME: tempHome },
      timeout: 15_000,
    },
  );
  assertCondition(
    result.status === 0,
    `claude-history-worker.mjs exited with ${String(result.status)}: ${result.stderr || result.stdout}`,
  );
  const parsed: unknown = JSON.parse(result.stdout.trim() || "null");
  assertCondition(
    Array.isArray(parsed),
    `Expected JSON array from claude-history-worker.mjs, got: ${result.stdout.slice(0, 200)}`,
  );
}

async function verifyProcessLauncher(stagedDist: string, stageRoot: string): Promise<void> {
  const launcherPath = NodePath.join(stagedDist, "process-launcher.mjs");
  assertCondition(NodeFS.existsSync(launcherPath), `Missing ${launcherPath}`);

  const launcher = NodeChildProcess.fork(launcherPath, [], {
    cwd: stageRoot,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });

  let stderr = "";
  launcher.stderr?.setEncoding("utf8");
  launcher.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`process-launcher.mjs timed out. stderr=${stderr}`));
      }, 15_000);

      const finish = (error?: Error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };

      launcher.on("error", (error) => finish(error));
      launcher.on("exit", (code, signal) => {
        finish(
          new Error(
            `process-launcher.mjs exited prematurely (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
          ),
        );
      });
      launcher.on("message", (rawMessage: unknown, handle?: NodeNet.Socket) => {
        handle?.destroy();
        if (typeof rawMessage !== "object" || rawMessage === null) return;
        const message = rawMessage as {
          readonly type?: string;
          readonly id?: number;
          readonly code?: number | null;
          readonly signal?: string | null;
          readonly error?: { readonly message?: string };
        };
        if (message.type === "ready") {
          launcher.send({
            type: "spawn",
            id: 1,
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            options: {
              cwd: stageRoot,
              stdio: ["ignore", "pipe", "pipe"],
            },
          });
        } else if (message.type === "error") {
          finish(
            new Error(`process-launcher.mjs spawn error: ${message.error?.message ?? "unknown"}`),
          );
        } else if (message.type === "exit" && message.id === 1) {
          if (message.code === 0 && message.signal === null) {
            finish();
          } else {
            finish(
              new Error(
                `process-launcher.mjs child exited with code=${String(message.code)} signal=${String(message.signal)}`,
              ),
            );
          }
        }
      });
    });
  } finally {
    if (launcher.connected) launcher.disconnect();
    if (launcher.exitCode === null && launcher.signalCode === null) {
      launcher.kill("SIGTERM");
    }
  }
}

async function stopChildProcess(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
  });
  child.kill("SIGTERM");
  const timedOut = await Promise.race([
    closed.then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 5_000)),
  ]);
  if (timedOut && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await closed;
  }
}

async function waitForHttpReady(
  url: string,
  child: NodeChildProcess.ChildProcess,
  getLogs: () => string,
): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Staged server exited early (code=${String(child.exitCode)}, signal=${String(child.signalCode)}):\n${getLogs()}`,
      );
    }
    try {
      const response = await fetch(url);
      if (response.status === 200) {
        await response.arrayBuffer();
        return;
      }
    } catch {
      // Server is still starting up.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for staged server at ${url}:\n${getLogs()}`);
}

async function verifyHttpEndpoint(baseUrl: string, pathname: string): Promise<number> {
  const response = await fetch(`${baseUrl}${pathname}`);
  const body = new Uint8Array(await response.arrayBuffer());
  assertCondition(
    response.status === 200,
    `GET ${pathname} returned HTTP ${response.status} (expected 200)`,
  );
  assertCondition(body.byteLength > 0, `GET ${pathname} returned empty body`);
  return body.byteLength;
}

function pruneStagedClientAssetsToManifest(stagedClientDir: string, indexHtmlPath: string): void {
  const manifestPath = NodePath.join(stagedClientDir, ".vite/manifest.json");
  const assetsDir = NodePath.join(stagedClientDir, "assets");
  if (!NodeFS.existsSync(manifestPath) || !NodeFS.existsSync(assetsDir)) {
    return;
  }
  const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as Record<
    string,
    {
      readonly file?: unknown;
      readonly css?: unknown;
      readonly assets?: unknown;
    }
  >;
  const keepAssetNames = new Set<string>();
  const recordAsset = (relative: unknown) => {
    if (typeof relative !== "string") return;
    const normalized = relative.replace(/^\/+/, "");
    if (!normalized.startsWith("assets/")) return;
    const name = normalized.slice("assets/".length);
    if (name.length === 0 || name.includes("/")) return;
    keepAssetNames.add(name);
    keepAssetNames.add(`${name}.map`);
  };
  for (const entry of Object.values(manifest)) {
    recordAsset(entry.file);
    if (Array.isArray(entry.css)) {
      for (const css of entry.css) recordAsset(css);
    }
    if (Array.isArray(entry.assets)) {
      for (const asset of entry.assets) recordAsset(asset);
    }
  }
  if (NodeFS.existsSync(indexHtmlPath)) {
    const html = NodeFS.readFileSync(indexHtmlPath, "utf8");
    for (const match of html.matchAll(/(?:src|href)="\/(assets\/[^"?#]+)"/g)) {
      recordAsset(match[1]);
    }
  }
  if (keepAssetNames.size === 0) return;
  for (const name of NodeFS.readdirSync(assetsDir)) {
    if (!keepAssetNames.has(name)) {
      NodeFS.rmSync(NodePath.join(assetsDir, name), { recursive: true, force: true });
    }
  }
}

async function verifyCockpitBoot(
  stageRequire: NodeJS.Require,
  baseUrl: string,
  mintLaunchUrl: () => string,
): Promise<void> {
  const { chromium } = stageRequire(
    "playwright-core",
  ) as typeof import("../apps/server/node_modules/playwright-core/index.js");
  const configuredBrowser =
    process.env.HOBOTNICA_BROWSER_EXECUTABLE?.trim() ||
    process.env.HOBOTNICA_TEST_HEADLESS_SHELL?.trim();
  const launch = (executablePath?: string) =>
    chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      ...(process.env.CI ? { chromiumSandbox: false } : {}),
      timeout: 15_000,
    });
  let browser;
  try {
    browser = await launch(configuredBrowser);
  } catch (error) {
    if (
      configuredBrowser ||
      !(error instanceof Error) ||
      !error.message.includes("Executable doesn't exist")
    ) {
      throw error;
    }
    const systemBrowser = [
      "/usr/bin/chromium",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
    ].find((candidate) => NodeFS.existsSync(candidate));
    if (!systemBrowser) {
      assertCondition(
        !process.env.CI,
        "No local Chromium available for the required CI Cockpit boot check",
      );
      console.log("smoke:artifact skipped Cockpit boot check (no local Chromium found)");
      return;
    }
    browser = await launch(systemBrowser);
  }

  try {
    const page = await browser.newPage();
    const pageErrors: Array<string> = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort(),
    );
    const launchUrl = new URL(mintLaunchUrl());
    assertCondition(
      launchUrl.origin === baseUrl &&
        launchUrl.pathname === "/" &&
        launchUrl.hash.startsWith("#nonce="),
      "hobotnica open --print did not return a launch nonce on the staged server origin",
    );
    const [session, response] = await Promise.all([
      page.waitForResponse(
        (result) =>
          result.url() === `${baseUrl}/api/auth/session` && result.request().method() === "POST",
        { timeout: 15_000 },
      ),
      page.goto(launchUrl.href, { timeout: 15_000 }),
    ]);
    assertCondition(response?.ok(), "Failed to load the deployed Cockpit");
    assertCondition(session.ok(), `Cockpit launch nonce rejected with HTTP ${session.status()}`);
    await page
      .getByRole("complementary", { name: "Workspace navigation", exact: true })
      .waitFor({ state: "visible", timeout: 15_000 });
    assertCondition(
      pageErrors.length === 0,
      `Uncaught Cockpit page errors: ${pageErrors.join("; ")}`,
    );
    console.log("smoke:artifact booted the authenticated Cockpit in Chromium");
  } finally {
    await browser.close();
  }
}

async function main(): Promise<void> {
  assertCondition(
    NodeFS.existsSync(serverDistSource),
    `Missing build output at ${serverDistSource}. Run \`vp run build\` first.`,
  );
  assertCondition(
    NodeFS.existsSync(serverNodeModulesSource),
    `Missing server dependencies at ${serverNodeModulesSource}. Run \`vp i\` first.`,
  );

  const serverPackageJson = JSON.parse(NodeFS.readFileSync(serverPackageJsonSource, "utf8")) as {
    readonly name?: unknown;
    readonly version?: unknown;
    readonly bin?: Record<string, unknown>;
    readonly dependencies: Readonly<Record<string, string>>;
  };
  assertCondition(
    serverPackageJson.name === "hobotnica",
    `Expected apps/server/package.json name to be "hobotnica", got ${String(serverPackageJson.name)}`,
  );
  const version = serverPackageJson.version;
  assertCondition(typeof version === "string", "Missing version in apps/server/package.json");
  const binRelativePath = serverPackageJson.bin?.hobotnica;
  assertCondition(
    typeof binRelativePath === "string" && binRelativePath.length > 0,
    `Expected apps/server/package.json bin.hobotnica entry, got ${String(binRelativePath)}`,
  );

  const stageRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-smoke-"));
  const stagedDist = NodePath.join(stageRoot, "dist");
  const stagedBinDir = NodePath.join(stageRoot, "bin");
  const stagedHobotnicaBin = NodePath.join(stagedBinDir, "hobotnica");
  const tempHome = NodePath.join(stageRoot, "home");

  let serverChild: NodeChildProcess.ChildProcess | null = null;

  try {
    NodeFS.cpSync(serverDistSource, stagedDist, { recursive: true });
    const dependencies = stageRuntimeDependencies(stageRoot, serverPackageJson.dependencies);
    for (const filename of NodeFS.readdirSync(stagedDist).filter((name) => name.endsWith(".mjs"))) {
      verifyExternalImports(
        filename,
        NodeFS.readFileSync(NodePath.join(stagedDist, filename), "utf8"),
        dependencies,
      );
    }
    NodeFS.mkdirSync(stagedBinDir, { recursive: true });
    NodeFS.mkdirSync(tempHome, { recursive: true });

    const stagedBin = NodePath.resolve(stageRoot, binRelativePath);
    const stagedClientDir = NodePath.join(stagedDist, "client");
    const stagedIndexHtml = NodePath.join(stagedClientDir, "index.html");
    const stagedAssetsDir = NodePath.join(stagedClientDir, "assets");
    pruneStagedClientAssetsToManifest(stagedClientDir, stagedIndexHtml);

    assertCondition(NodeFS.existsSync(stagedBin), `Missing staged binary ${stagedBin}`);
    assertCondition(NodeFS.existsSync(stagedIndexHtml), `Missing staged client ${stagedIndexHtml}`);
    NodeFS.symlinkSync(stagedBin, stagedHobotnicaBin);

    const runStagedCli = (...args: string[]): string => {
      const result = NodeChildProcess.spawnSync(process.execPath, [stagedHobotnicaBin, ...args], {
        cwd: stageRoot,
        encoding: "utf8",
        env: { ...process.env, HOBOTNICA_HOME: tempHome },
        timeout: 15_000,
      });
      assertCondition(
        result.status === 0,
        `hobotnica ${args[0]} exited with ${String(result.status)}: ${result.error?.message || result.stderr || result.stdout}`,
      );
      return result.stdout.trim();
    };
    const help = runStagedCli("--help");
    assertCondition(
      help.includes("hobotnica"),
      `Expected hobotnica --help output to mention "hobotnica", got: ${help.slice(0, 200)}`,
    );
    const actualVersion = runStagedCli("--version");
    assertCondition(
      actualVersion === `hobotnica v${version}`,
      `Expected hobotnica --version to return hobotnica v${version}, got ${actualVersion}`,
    );
    const icons = Object.entries(iconSources).map(
      ([name, source]) => [name, NodeFS.readFileSync(NodePath.join(repoRoot, source))] as const,
    );
    for (const [name, expected] of icons) {
      assertCondition(
        expected.equals(NodeFS.readFileSync(NodePath.join(stagedClientDir, name))),
        `Staged ${name} differs from its source icon`,
      );
    }

    const sourceFileCount = verifyZeroBakedOriginsInCockpitSource(cockpitSrcDir);
    const mapCount = verifyZeroEffectInClientMaps(stagedAssetsDir);
    const cssCount = verifyBuiltCssCompliance(stagedAssetsDir);
    const budgets = verifyClientBundleBudgets(stagedAssetsDir, stagedIndexHtml);

    const stageRequire = NodeModule.createRequire(stagedBin);
    const resolvedPlaywright = stageRequire.resolve("playwright-core");
    assertCondition(
      resolvedPlaywright.length > 0 && NodeFS.existsSync(resolvedPlaywright),
      "Failed to resolve playwright-core from staged node_modules",
    );

    verifyClaudeHistoryWorker(stagedDist, stageRoot, tempHome);
    await verifyProcessLauncher(stagedDist, stageRoot);

    const port = await allocateFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    let serverLogs = "";
    serverChild = NodeChildProcess.spawn(
      process.execPath,
      [
        stagedHobotnicaBin,
        "--no-browser",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--base-dir",
        tempHome,
      ],
      {
        cwd: stageRoot,
        env: { ...process.env, HOBOTNICA_HOME: tempHome },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    for (const stream of [serverChild.stdout, serverChild.stderr]) {
      stream?.setEncoding("utf8");
      stream?.on("data", (chunk: string) => {
        serverLogs = (serverLogs + chunk).slice(-8_000);
      });
    }

    await waitForHttpReady(`${baseUrl}/`, serverChild, () => serverLogs);

    const emittedAssets = NodeFS.readdirSync(stagedAssetsDir)
      .filter((name) => /\.(?:m?js|css)$/.test(name))
      .sort();
    assertCondition(
      emittedAssets.some((name) => /\.m?js$/.test(name)),
      `No emitted .js assets in ${stagedAssetsDir}`,
    );
    assertCondition(
      emittedAssets.some((name) => name.endsWith(".css")),
      `No emitted .css assets in ${stagedAssetsDir}`,
    );

    const endpoints = [
      "/",
      "/threads/smoke-deep-link",
      ...icons.map(([name]) => `/${name}`),
      ...emittedAssets.map((name) => `/assets/${name}`),
    ];
    for (const endpoint of endpoints) {
      await verifyHttpEndpoint(baseUrl, endpoint);
    }

    for (const [name, expected] of icons) {
      const shippedIcon = await fetch(`${baseUrl}/${name}`);
      assertCondition(
        expected.equals(Buffer.from(await shippedIcon.arrayBuffer())),
        `Served ${name} differs from its source icon`,
      );
    }

    const sessionResponse = await fetch(`${baseUrl}/api/auth/session`);
    assertCondition(
      sessionResponse.status === 200,
      `GET /api/auth/session returned HTTP ${sessionResponse.status} (expected 200)`,
    );
    const sessionBody = (await sessionResponse.json()) as {
      readonly authenticated?: unknown;
      readonly mode?: unknown;
    };
    assertCondition(
      sessionBody.authenticated === false && sessionBody.mode === "local",
      `Unexpected GET /api/auth/session body: ${JSON.stringify(sessionBody)}`,
    );

    const protectedResponse = await fetch(`${baseUrl}/api/projects`);
    assertCondition(
      protectedResponse.status === 401,
      `Unauthenticated GET /api/projects returned HTTP ${protectedResponse.status} (expected 401)`,
    );

    await verifyCockpitBoot(stageRequire, baseUrl, () =>
      runStagedCli("open", "--print", "--base-dir", tempHome),
    );

    console.log(
      `smoke:artifact passed (srcFiles=${sourceFileCount}, maps=${mapCount}, css=${cssCount}, entryJsGz=${budgets.entryJsGzipBytes}B, entryCssGz=${budgets.entryCssGzipBytes}B, pierreWordsGz=${budgets.pierreWordsGzipBytes}B, assets=${emittedAssets.length}, endpoints=${endpoints.length}, port=${port})`,
    );
  } finally {
    if (serverChild !== null) {
      await stopChildProcess(serverChild);
    }
    NodeFS.rmSync(stageRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
