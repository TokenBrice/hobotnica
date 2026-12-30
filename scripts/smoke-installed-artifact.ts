// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off globalConsole:off -- standalone Node smoke script executed outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import ts from "typescript-legacy";
import {
  findInlinedExternalPackages,
  selectCliRuntimeExternalDependencies,
} from "./lib/cli-external-packages.ts";
import { readClientSourceMap, verifyClientBundleBudgets } from "./lib/cockpit-budgets.ts";
import { COCKPIT_ALLOWED_SHARED_SOURCES } from "./lib/cockpitAllowedShared.ts";
import { deriveRuntimeLockfile } from "./lib/stage-runtime-deps.ts";
import { resolveTaggedSourceVersion } from "./lib/tagged-source-version.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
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
const ALLOWED_SHARED_SOURCES = new Set<string>(COCKPIT_ALLOWED_SHARED_SOURCES);

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`smoke:artifact failed: ${message}`);
  }
}

const NODE_MODULE_STUB = "/node-module.d.ts";

/**
 * Chunks are checked as one program: minified loaders lose their names, reach other chunks through
 * renamed exports of the bundler runtime, and share short names with unrelated nested bindings.
 */
function createChunkProgram(chunks: ReadonlyMap<string, string>): ts.Program {
  const files = new Map([
    [NODE_MODULE_STUB, "export declare function createRequire(path: string): unknown;"],
  ]);
  for (const [filename, source] of chunks) files.set(`/${filename}`, source);
  const options: ts.CompilerOptions = {
    allowJs: true,
    module: ts.ModuleKind.ESNext,
    noLib: true,
    target: ts.ScriptTarget.ESNext,
    types: [],
  };
  return ts.createProgram([...files.keys()], options, {
    fileExists: (name) => files.has(name),
    getCanonicalFileName: (name) => name,
    getCurrentDirectory: () => "/",
    getDefaultLibFileName: () => "/lib.d.ts",
    getNewLine: () => "\n",
    getSourceFile: (name, languageVersion) => {
      const source = files.get(name);
      return source === undefined
        ? undefined
        : ts.createSourceFile(name, source, languageVersion, true);
    },
    readFile: (name) => files.get(name),
    resolveModuleNameLiterals: (literals, containingFile) =>
      literals.map(({ text }) => {
        if (text === "node:module" || text === "module") {
          return {
            resolvedModule: { resolvedFileName: NODE_MODULE_STUB, extension: ts.Extension.Dts },
          };
        }
        const resolvedFileName = NodePath.posix.join(NodePath.posix.dirname(containingFile), text);
        return {
          resolvedModule:
            text.startsWith(".") && files.has(resolvedFileName)
              ? { resolvedFileName, extension: ts.Extension.Mjs }
              : undefined,
        };
      }),
    useCaseSensitiveFileNames: () => true,
    writeFile: () => undefined,
  });
}

export function verifyExternalImports(
  chunks: ReadonlyMap<string, string>,
  dependencies: ReadonlySet<string>,
): void {
  const program = createChunkProgram(chunks);
  const checker = program.getTypeChecker();

  const declarationOf = (identifier: ts.Identifier): ts.Declaration | undefined => {
    const symbol = checker.getSymbolAtLocation(identifier);
    if (!symbol) return undefined;
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return target.valueDeclaration;
  };

  const isCreateRequireFactory = (node: ts.Expression): boolean => {
    const callee = ts.isPropertyAccessExpression(node) ? node.name : node;
    if (!ts.isIdentifier(callee)) return false;
    if (/^createRequire(?:\$\d+)?$/.test(callee.text)) return true;
    return callee === node && declarationOf(callee)?.getSourceFile().fileName === NODE_MODULE_STUB;
  };

  const unwrapParens = (node: ts.Expression): ts.Expression => {
    let current = node;
    while (ts.isParenthesizedExpression(current)) current = current.expression;
    return current;
  };

  // Rolldown declares its shared loader as `(() => createRequire(import.meta.url))()`.
  const createsLoader = (node: ts.Expression): boolean => {
    const call = unwrapParens(node);
    if (!ts.isCallExpression(call)) return false;
    const callee = unwrapParens(call.expression);
    return ts.isArrowFunction(callee) && !ts.isBlock(callee.body)
      ? createsLoader(callee.body)
      : isCreateRequireFactory(callee);
  };

  const isLoader = (node: ts.Expression): boolean => {
    if (!ts.isIdentifier(node)) return createsLoader(node);
    if (node.text === "require" || node.text === "__require") return true;
    const declaration = declarationOf(node);
    return (
      declaration !== undefined &&
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer !== undefined &&
      createsLoader(declaration.initializer)
    );
  };

  // ws catches missing native accelerators and falls back to JavaScript.
  const isOptionalAccelerator = (call: ts.CallExpression, specifier: string): boolean => {
    if (specifier !== "bufferutil" && specifier !== "utf-8-validate") return false;
    const block = ts.findAncestor(call.parent, ts.isStatement)?.parent;
    return (
      block !== undefined &&
      ts.isTryStatement(block.parent) &&
      block === block.parent.tryBlock &&
      block.parent.catchClause?.block.statements.length === 0
    );
  };

  function verify(filename: string, specifier: ts.Node | undefined) {
    if (!specifier || !ts.isStringLiteralLike(specifier)) return;
    const { text } = specifier;
    if (NodeModule.isBuiltin(text) || /^(?:[./#]|[a-z]+:)/i.test(text)) return;
    const name = text
      .split("/")
      .slice(0, text.startsWith("@") ? 2 : 1)
      .join("/");
    assertCondition(
      dependencies.has(name),
      `${filename} imports unstaged runtime dependency ${text}`,
    );
  }

  for (const filename of chunks.keys()) {
    const tree = program.getSourceFile(`/${filename}`);
    assertCondition(tree, `Could not parse ${filename}`);
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        verify(filename, node.moduleSpecifier);
      }
      if (ts.isCallExpression(node)) {
        const [arg] = node.arguments;
        if (
          arg &&
          ts.isStringLiteralLike(arg) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (isLoader(node.expression) && !isOptionalAccelerator(node, arg.text)))
        ) {
          verify(filename, arg);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
}

/** Inlined native loaders resolve relative to the bundle and break or fall back to slower JS. */
export function verifyNoInlinedExternals(modulePaths: Iterable<string>): void {
  const { moduleCount, inlined } = findInlinedExternalPackages(modulePaths);
  assertCondition(
    moduleCount > 0,
    "No source-mapped modules found in dist/*.mjs.map; the inlined-package scan checked nothing",
  );
  assertCondition(
    inlined.length === 0,
    `Server bundle inlines packages that must stay external: ${inlined.join(", ")}`,
  );
}

function isGeneratedFacade(filename: string, source: string): boolean {
  const { statements } = ts.createSourceFile(filename, source, ts.ScriptTarget.ESNext);
  const imports = new Set<string>();
  return (
    statements.length > 0 &&
    statements.every((statement) => {
      if (ts.isExportDeclaration(statement)) return true;
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        if (clause?.name) imports.add(clause.name.text);
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) imports.add(bindings.name.text);
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) imports.add(element.name.text);
        }
        return true;
      }
      // Rolldown wraps CommonJS entries with 'import {t as e} ...; export default e();'.
      if (!ts.isExportAssignment(statement) || statement.isExportEquals) return false;
      const exported = statement.expression;
      if (ts.isIdentifier(exported)) return imports.has(exported.text);
      return (
        ts.isCallExpression(exported) &&
        exported.arguments.length === 0 &&
        ts.isIdentifier(exported.expression) &&
        imports.has(exported.expression.text)
      );
    })
  );
}

export function verifyServerChunks(stagedDist: string, dependencies: ReadonlySet<string>): void {
  const chunks = new Map<string, string>();
  const modulePaths: string[] = [];
  for (const filename of NodeFS.readdirSync(stagedDist)) {
    if (!filename.endsWith(".mjs")) continue;
    const path = NodePath.join(stagedDist, filename);
    const source = NodeFS.readFileSync(path, "utf8");
    const offset = source.search(/\P{ASCII}/u);
    if (offset !== -1) {
      const excerpt = source.slice(Math.max(0, offset - 30), offset + 30);
      throw new Error(
        `smoke:artifact failed: ${filename} contains non-ASCII at byte offset ${offset}: ${JSON.stringify(excerpt)}`,
      );
    }
    chunks.set(filename, source);

    // Minification drops region comments, so module paths survive only in the source maps.
    const mapPath = `${path}.map`;
    const sources = NodeFS.existsSync(mapPath) ? readClientSourceMap(mapPath).sources : [];
    const paths = sources.filter(
      (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
    );
    assertCondition(
      paths.length > 0 ||
        /^rolldown-runtime(?:-[\w-]+)?\.mjs$/.test(filename) ||
        isGeneratedFacade(filename, source),
      `Missing or empty ${filename}.map; cannot check this chunk for inlined packages`,
    );
    modulePaths.push(...paths);
  }
  verifyNoInlinedExternals(modulePaths);
  verifyExternalImports(chunks, dependencies);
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
    const isLazyOverdriveCss = /^hud-overdrive-[^/]+\.css$/i.test(cssFile);
    assertCondition(
      !/backdrop-filter/i.test(css),
      `Built CSS ${cssFile} contains forbidden backdrop-filter rule`,
    );
    if (isLazyOverdriveCss) {
      assertCondition(
        /\[data-hud=["']?overdrive["']?\]/i.test(css),
        `Built Overdrive CSS ${cssFile} is missing [data-hud=overdrive] scoping`,
      );
      assertCondition(
        /prefers-reduced-motion\s*:\s*reduce/i.test(css),
        `Built Overdrive CSS ${cssFile} is missing prefers-reduced-motion: reduce gate`,
      );
      continue;
    }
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

export function stagedEnvironment(parent: NodeJS.ProcessEnv, tempHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parent)) {
    if (!/^(?:HOBOTNICA_|VITE_|T3CODE_|T3_|OTEL_)/.test(key)) env[key] = value;
  }
  env.HOBOTNICA_HOME = tempHome;
  return env;
}

function verifyClaudeHistoryWorker(
  stagedDist: string,
  stageRoot: string,
  tempHome: string,
  env: NodeJS.ProcessEnv,
): void {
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
      env,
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

async function verifyProcessLauncher(
  stagedDist: string,
  stageRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const launcherPath = NodePath.join(stagedDist, "process-launcher.mjs");
  assertCondition(NodeFS.existsSync(launcherPath), `Missing ${launcherPath}`);

  const launcher = NodeChildProcess.fork(launcherPath, [], {
    cwd: stageRoot,
    env,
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

export async function stopChildProcess(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
  });
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 5_000);
  try {
    await closed;
  } finally {
    clearTimeout(timer);
  }
}

function fetchStaged(url: string, options: RequestInit = {}) {
  return fetch(url, {
    ...options,
    redirect: "manual",
    signal: options.signal ?? AbortSignal.timeout(15_000),
  });
}

export async function waitForHttpReady(
  url: string,
  child: NodeChildProcess.ChildProcess,
  getLogs: () => string,
): Promise<void> {
  const signal = AbortSignal.timeout(20_000);
  while (!signal.aborted) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Staged server exited early (code=${String(child.exitCode)}, signal=${String(child.signalCode)}):\n${getLogs()}`,
      );
    }
    const response = await fetchStaged(url, { signal }).catch(() => undefined);
    if (response?.status === 200) {
      try {
        await response.arrayBuffer();
        return;
      } catch {
        // Retry an interrupted response only within the original readiness budget.
      }
    } else if (response) {
      await response.body?.cancel();
      assertCondition(
        response.status < 300 || response.status >= 400,
        `Staged server redirected readiness request with HTTP ${response.status}`,
      );
    }
    await NodeTimersPromises.setTimeout(150, undefined, { signal }).catch(() => undefined);
  }
  throw new Error(`Timed out waiting for staged server at ${url}:\n${getLogs()}`);
}

export interface VerifyHttpEndpointOptions {
  readonly expectedContentType?: RegExp;
  readonly expectedBytes?: Uint8Array;
}

export function resolveExpectedServerVersion(
  packageVersion: string,
  env: NodeJS.ProcessEnv = process.env,
  root: string = repoRoot,
): string {
  return env.APP_VERSION?.trim() || resolveTaggedSourceVersion(root, packageVersion);
}

export async function verifyHttpEndpoint(
  baseUrl: string,
  pathname: string,
  options?: VerifyHttpEndpointOptions,
): Promise<number> {
  const response = await fetchStaged(`${baseUrl}${pathname}`);
  const body = new Uint8Array(await response.arrayBuffer());
  assertCondition(
    response.status === 200,
    `GET ${pathname} returned HTTP ${response.status} (expected 200)`,
  );
  assertCondition(body.byteLength > 0, `GET ${pathname} returned empty body`);
  if (options?.expectedContentType !== undefined) {
    const contentType = response.headers.get("content-type") ?? "";
    assertCondition(
      options.expectedContentType.test(contentType),
      `GET ${pathname} returned Content-Type "${contentType}" (expected ${String(options.expectedContentType)})`,
    );
  }
  if (options?.expectedBytes !== undefined) {
    assertCondition(
      Buffer.from(body).equals(Buffer.from(options.expectedBytes)),
      `GET ${pathname} body did not match staged asset bytes`,
    );
  }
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
  const packageVersion = serverPackageJson.version;
  assertCondition(
    typeof packageVersion === "string",
    "Missing version in apps/server/package.json",
  );
  const version = resolveExpectedServerVersion(packageVersion);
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
  const env = stagedEnvironment(process.env, tempHome);

  let serverChild: NodeChildProcess.ChildProcess | null = null;

  try {
    NodeFS.cpSync(serverDistSource, stagedDist, { recursive: true });
    const dependencies = stageRuntimeDependencies(stageRoot, serverPackageJson.dependencies);
    verifyServerChunks(stagedDist, dependencies);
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
        env,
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

    const mapCount = verifyZeroEffectInClientMaps(stagedAssetsDir);
    const cssCount = verifyBuiltCssCompliance(stagedAssetsDir);
    const budgets = verifyClientBundleBudgets(stagedAssetsDir, stagedIndexHtml, {
      label: "smoke:artifact",
      githubActions: process.env.GITHUB_ACTIONS === "true",
    });

    const stageRequire = NodeModule.createRequire(stagedBin);
    const resolvedPlaywright = stageRequire.resolve("playwright-core");
    assertCondition(
      resolvedPlaywright.length > 0 && NodeFS.existsSync(resolvedPlaywright),
      "Failed to resolve playwright-core from staged node_modules",
    );

    verifyClaudeHistoryWorker(stagedDist, stageRoot, tempHome, env);
    await verifyProcessLauncher(stagedDist, stageRoot, env);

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
        env,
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

    const endpointChecks: Array<readonly [string, VerifyHttpEndpointOptions | undefined]> = [
      ["/", { expectedContentType: /^text\/html\b/i }],
      ["/threads/smoke-deep-link", { expectedContentType: /^text\/html\b/i }],
      ...icons.map(([name, expected]): readonly [string, VerifyHttpEndpointOptions] => [
        `/${name}`,
        { expectedBytes: expected },
      ]),
      ...emittedAssets.map((name): readonly [string, VerifyHttpEndpointOptions] => [
        `/assets/${name}`,
        {
          expectedContentType: name.endsWith(".css")
            ? /^text\/css\b/i
            : /(?:text|application)\/javascript\b/i,
          expectedBytes: NodeFS.readFileSync(NodePath.join(stagedAssetsDir, name)),
        },
      ]),
    ];
    for (const [endpoint, options] of endpointChecks) {
      await verifyHttpEndpoint(baseUrl, endpoint, options);
    }

    const sessionResponse = await fetchStaged(`${baseUrl}/api/auth/session`);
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

    const protectedResponse = await fetchStaged(`${baseUrl}/api/orchestration/shell`, {
      headers: { "x-hobotnica-orchestration-protocol": "2" },
    });
    assertCondition(
      protectedResponse.status === 401,
      `Unauthenticated GET /api/orchestration/shell returned HTTP ${protectedResponse.status} (expected 401)`,
    );

    await verifyCockpitBoot(stageRequire, baseUrl, () =>
      runStagedCli("open", "--print", "--base-dir", tempHome),
    );

    console.log(
      `smoke:artifact passed (maps=${mapCount}, css=${cssCount}, entryJsGz=${budgets.entryJsGzipBytes}B, entryCssGz=${budgets.entryCssGzipBytes}B, pierreWordsGz=${budgets.pierreWordsGzipBytes}B, assets=${emittedAssets.length}, endpoints=${endpointChecks.length}, port=${port})`,
    );
  } finally {
    if (serverChild !== null) {
      await stopChildProcess(serverChild);
    }
    NodeFS.rmSync(stageRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
