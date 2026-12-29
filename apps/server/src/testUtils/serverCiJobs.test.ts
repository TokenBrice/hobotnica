import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { parseSync, Visitor } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";
import type { TestSpecification } from "vite-plus/test/node";

import {
  PARALLEL_SERVER_TESTS,
  SERIAL_SERVER_TEST_ENTRIES,
  SERIAL_SERVER_TESTS,
} from "./parallelServerTests.ts";
import {
  SERVER_BROWSER_TEST_FILTER,
  SERVER_CI_EXCLUDES,
  SERVER_TRANSFER_BUDGET_TEST,
} from "./serverCiExcludes.ts";
import shardWeights from "./shardWeights.json" with { type: "json" };
import { WeightedShardSequencer } from "./weightedShardSequencer.ts";

const serverDir = NodePath.resolve(import.meta.dirname, "../..");
const workflow = NodeFS.readFileSync(
  NodePath.resolve(serverDir, "../../.github/workflows/ci.yml"),
  "utf8",
);

// Vitest's default include, under the root config's excludes.
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SKIPPED_DIRS = new Set(["node_modules", "dist"]);
// New files run on the sequencer's fallback weight until someone measures them.
const UNMEASURED_LIMIT = 25;

const serverTestFiles = () => {
  const files: Array<string> = [];
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          walk(NodePath.join(dir, entry.name));
        }
      } else if (TEST_FILE.test(entry.name)) {
        files.push(NodePath.relative(serverDir, NodePath.join(dir, entry.name)));
      }
    }
  };
  walk(serverDir);
  return files.map((file) => file.replaceAll("\\", "/")).toSorted();
};

const runCommand = (step: string) => {
  const match = new RegExp(
    `- name: ${step}\\n(?:\\s+if: .*\\n)?\\s+working-directory: apps/server\\n\\s+run: vp test run (.+)\\n`,
  ).exec(workflow);
  expect(match, `ci.yml step "${step}"`).not.toBeNull();
  return match![1]!.trim();
};

const shardCommand = runCommand("Test server");
const shardCommandMatch =
  /^--shard \$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\} --project parallel --project isolated --project serial --maxWorkers=(1|2)$/.exec(
    shardCommand,
  );
const shardWorkers = shardCommandMatch?.[1] ?? "2";
const files = serverTestFiles();
const outsideShards = (file: string) =>
  SERVER_CI_EXCLUDES.some((pattern) => NodePath.matchesGlob(file, pattern));
const ordinaryFiles = files.filter((file) => !outsideShards(file));
const vitest = NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin"));
let tempConfigSequence = 0;

interface ListedEntry {
  readonly file: string;
  readonly projectName?: string;
}

const parseListing = (json: string): ReadonlyArray<ListedEntry> =>
  (JSON.parse(json) as ReadonlyArray<{ file: string; projectName?: string }>).map(
    ({ file, projectName }) => ({
      file: NodePath.relative(serverDir, file).replaceAll("\\", "/"),
      ...(projectName === undefined ? {} : { projectName }),
    }),
  );

let cachedListing: ReadonlyArray<ListedEntry> | undefined;

// One unfiltered listing names every project, so the partition check needs one spawn.
const allListedEntries = () => {
  cachedListing ??= parseListing(
    NodeChildProcess.execFileSync(
      process.execPath,
      [vitest, "test", "list", "--filesOnly", "--json"],
      { cwd: serverDir, encoding: "utf8" },
    ),
  );
  return cachedListing;
};

const listedByProject = (projectName: string) =>
  allListedEntries()
    .filter((entry) => entry.projectName === projectName)
    .map(({ file }) => file)
    .toSorted();

const runListing = (args: ReadonlyArray<string>) =>
  new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      process.execPath,
      [vitest, "test", "list", "--filesOnly", ...args, "--json"],
      { cwd: serverDir, encoding: "utf8" },
      (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
    );
  });

const listedFiles = async (...args: string[]) =>
  parseListing(await runListing(args)).map(({ file }) => file);

type AstNode = Record<string, unknown> & {
  readonly type: string;
  readonly start?: number;
  readonly end?: number;
};

type ParsedProgram = ReturnType<typeof parseSync>["program"];

interface ParsedSource {
  readonly rawSource: string;
  readonly program: ParsedProgram;
  readonly relativeRuntimeImports: ReadonlyArray<string>;
}

const VITEST_MODULES = new Set(["vite-plus/test", "vitest", "@effect/vitest"]);
const PROCESS_MODULES = new Set(["node:process", "process"]);
const LIFECYCLE_HOOKS = new Set(["beforeAll", "afterAll", "beforeEach", "afterEach"]);
const FORBIDDEN_VI_METHODS = new Set([
  "mock",
  "doMock",
  "resetModules",
  "stubGlobal",
  "stubEnv",
  "useFakeTimers",
]);
const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "global", "window", "self"]);
const GLOBAL_SPY_TARGETS = new Set([
  ...GLOBAL_OBJECT_NAMES,
  "process",
  "console",
  "performance",
  "Date",
  "Math",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "Symbol",
  "Reflect",
  "Proxy",
  "JSON",
  "Promise",
  "RegExp",
  "Error",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "URL",
  "URLSearchParams",
  "Intl",
  "Buffer",
  "crypto",
  "Atomics",
  "WebAssembly",
]);
const FUNCTION_BOUNDARY_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "MethodDefinition",
]);
// Pre-existing parallel-listed files that use restored prototype/global spies; tracked for
// demotion to isolated (or spy removal) when parallelServerTests.json is updated in T1-W3-S2.
// Never add new files here.
const LEGACY_PARALLEL_GLOBAL_SPY_FILES = new Set([
  "src/mcp/McpSessionRegistry.test.ts",
  "src/persistence/GoldenSchema.test.ts",
  "src/preview/SessionControl.test.ts",
]);

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string";

const unwrapExpression = (value: unknown): AstNode | undefined => {
  let current = isAstNode(value) ? value : undefined;
  while (current !== undefined) {
    if (
      current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ChainExpression"
    ) {
      current = isAstNode(current.expression) ? current.expression : undefined;
      continue;
    }
    return current;
  }
  return undefined;
};

const staticPropertyName = (member: AstNode): string | undefined => {
  if (member.type !== "MemberExpression") return undefined;
  const property = isAstNode(member.property) ? member.property : undefined;
  if (property === undefined) return undefined;
  if (!member.computed && property.type === "Identifier" && typeof property.name === "string") {
    return property.name;
  }
  if (member.computed && property.type === "Literal" && typeof property.value === "string") {
    return property.value;
  }
  return undefined;
};

const importedNameOf = (specifier: AstNode): string | undefined => {
  const imported = isAstNode(specifier.imported) ? specifier.imported : undefined;
  if (imported === undefined) return undefined;
  if (imported.type === "Identifier" && typeof imported.name === "string") return imported.name;
  if (imported.type === "Literal" && typeof imported.value === "string") return imported.value;
  return undefined;
};

const localNameOf = (specifier: AstNode): string | undefined => {
  const local = isAstNode(specifier.local) ? specifier.local : undefined;
  return local?.type === "Identifier" && typeof local.name === "string" ? local.name : undefined;
};

const lineAtOffset = (source: string, offset: number | undefined): number => {
  if (offset === undefined || offset <= 0) return 1;
  let line = 1;
  const limit = Math.min(offset, source.length);
  for (let index = 0; index < limit; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1;
  }
  return line;
};

function extractRelativeRuntimeImports(program: ParsedProgram): ReadonlyArray<string> {
  const specifiers: Array<string> = [];
  const record = (value: unknown) => {
    if (typeof value === "string" && value.startsWith(".")) specifiers.push(value);
  };

  for (const rawStatement of program.body as ReadonlyArray<unknown>) {
    if (!isAstNode(rawStatement)) continue;
    const statement = rawStatement;
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      const list = Array.isArray(statement.specifiers)
        ? (statement.specifiers as ReadonlyArray<AstNode>)
        : [];
      const allTypeSpecifiers =
        list.length > 0 &&
        list.every(
          (specifier) => specifier.type === "ImportSpecifier" && specifier.importKind === "type",
        );
      if (!allTypeSpecifiers) {
        const source = isAstNode(statement.source) ? statement.source : undefined;
        record(source?.value);
      }
      continue;
    }
    if (statement.type === "ExportNamedDeclaration" && isAstNode(statement.source)) {
      if (statement.exportKind === "type") continue;
      const list = Array.isArray(statement.specifiers)
        ? (statement.specifiers as ReadonlyArray<AstNode>)
        : [];
      const allTypeSpecifiers =
        list.length > 0 && list.every((specifier) => specifier.exportKind === "type");
      if (!allTypeSpecifiers) record(statement.source.value);
      continue;
    }
    if (statement.type === "ExportAllDeclaration" && statement.exportKind !== "type") {
      const source = isAstNode(statement.source) ? statement.source : undefined;
      record(source?.value);
    }
  }

  new Visitor({
    ImportExpression(node) {
      const source = unwrapExpression(node.source);
      if (source?.type === "Literal") record(source.value);
    },
  }).visit(program);

  return specifiers;
}

function parseSource(rawSource: string, filename: string): ParsedSource {
  const { program } = parseSync(filename, rawSource);
  return {
    rawSource,
    program,
    relativeRuntimeImports: extractRelativeRuntimeImports(program),
  };
}

function scanParallelParsed(
  parsed: ParsedSource,
  label: string,
  options: { readonly isImportedHelper: boolean },
): Array<string> {
  const { rawSource, program } = parsed;
  const findings: Array<string> = [];
  const pushFinding = (offset: number | undefined, reason: string) => {
    findings.push(`${label}:${lineAtOffset(rawSource, offset)} ${reason}`);
  };

  const viNames = new Set<string>(["vi"]);
  const vitestNamespaces = new Set<string>();
  const hookNames = new Set<string>(LIFECYCLE_HOOKS);
  const processNamespaces = new Set<string>(["process"]);
  const chdirNames = new Set<string>();
  const envNames = new Set<string>();

  for (const rawStatement of program.body as ReadonlyArray<unknown>) {
    if (!isAstNode(rawStatement)) continue;
    const statement = rawStatement;
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const source = isAstNode(statement.source) ? statement.source.value : undefined;
    if (typeof source !== "string") continue;
    const list = Array.isArray(statement.specifiers)
      ? (statement.specifiers as ReadonlyArray<AstNode>)
      : [];

    if (VITEST_MODULES.has(source)) {
      for (const specifier of list) {
        if (specifier.type === "ImportNamespaceSpecifier") {
          const local = localNameOf(specifier);
          if (local !== undefined) vitestNamespaces.add(local);
        } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
          const imported = importedNameOf(specifier);
          const local = localNameOf(specifier);
          if (imported === undefined || local === undefined) continue;
          if (imported === "vi") viNames.add(local);
          if (LIFECYCLE_HOOKS.has(imported)) hookNames.add(local);
        }
      }
      continue;
    }

    if (PROCESS_MODULES.has(source)) {
      for (const specifier of list) {
        const local = localNameOf(specifier);
        if (local === undefined) continue;
        if (
          specifier.type === "ImportDefaultSpecifier" ||
          specifier.type === "ImportNamespaceSpecifier"
        ) {
          processNamespaces.add(local);
        } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
          const imported = importedNameOf(specifier);
          if (imported === "chdir") chdirNames.add(local);
          if (imported === "env") envNames.add(local);
        }
      }
    }
  }

  const isProcessExpr = (value: unknown): boolean => {
    const node = unwrapExpression(value);
    if (node === undefined) return false;
    if (node.type === "Identifier" && typeof node.name === "string") {
      return processNamespaces.has(node.name);
    }
    if (node.type === "MemberExpression" && staticPropertyName(node) === "process") {
      const object = unwrapExpression(node.object);
      return (
        object?.type === "Identifier" &&
        typeof object.name === "string" &&
        GLOBAL_OBJECT_NAMES.has(object.name)
      );
    }
    return false;
  };

  const isProcessEnvExpr = (value: unknown): boolean => {
    const node = unwrapExpression(value);
    if (node === undefined) return false;
    if (node.type === "Identifier" && typeof node.name === "string") {
      return envNames.has(node.name);
    }
    return (
      node.type === "MemberExpression" &&
      staticPropertyName(node) === "env" &&
      isProcessExpr(node.object)
    );
  };

  const isProcessEnvTarget = (value: unknown): boolean => {
    const node = unwrapExpression(value);
    if (node === undefined) return false;
    return (
      isProcessEnvExpr(node) || (node.type === "MemberExpression" && isProcessEnvExpr(node.object))
    );
  };

  const resolveViCall = (
    callee: AstNode,
  ): { readonly method: string; readonly alias?: string } | undefined => {
    if (callee.type !== "MemberExpression") return undefined;
    const method = staticPropertyName(callee);
    if (method === undefined) return undefined;
    const object = unwrapExpression(callee.object);
    if (object === undefined) return undefined;
    if (
      object.type === "Identifier" &&
      typeof object.name === "string" &&
      viNames.has(object.name)
    ) {
      return object.name === "vi" ? { method } : { method, alias: object.name };
    }
    if (object.type === "MemberExpression" && staticPropertyName(object) === "vi") {
      const ns = unwrapExpression(object.object);
      if (
        ns?.type === "Identifier" &&
        typeof ns.name === "string" &&
        vitestNamespaces.has(ns.name)
      ) {
        return { method, alias: `${ns.name}.vi` };
      }
    }
    return undefined;
  };

  const isPrototypeOrGlobalSpyTarget = (value: unknown): boolean => {
    const target = unwrapExpression(value);
    if (target === undefined) return false;
    if (target.type === "MemberExpression") {
      if (staticPropertyName(target) === "prototype") return true;
      const object = unwrapExpression(target.object);
      if (
        object?.type === "Identifier" &&
        typeof object.name === "string" &&
        (GLOBAL_OBJECT_NAMES.has(object.name) || processNamespaces.has(object.name))
      ) {
        return true;
      }
      return false;
    }
    return (
      target.type === "Identifier" &&
      typeof target.name === "string" &&
      (GLOBAL_SPY_TARGETS.has(target.name) || processNamespaces.has(target.name))
    );
  };

  new Visitor({
    CallExpression(node) {
      const call = node as unknown as AstNode;
      const callee = unwrapExpression(call.callee);
      if (callee === undefined) return;
      const args = Array.isArray(call.arguments) ? call.arguments : [];

      const viCall = resolveViCall(callee);
      if (viCall !== undefined) {
        if (FORBIDDEN_VI_METHODS.has(viCall.method)) {
          pushFinding(
            call.start,
            viCall.alias === undefined
              ? "uses module mocks or stubs"
              : `uses aliased module mocks or stubs (${viCall.alias})`,
          );
          return;
        }
        if (viCall.method === "spyOn" && isPrototypeOrGlobalSpyTarget(args[0])) {
          pushFinding(call.start, "uses prototype/global vi.spyOn");
          return;
        }
      }

      if (
        (callee.type === "Identifier" &&
          typeof callee.name === "string" &&
          chdirNames.has(callee.name)) ||
        (callee.type === "MemberExpression" &&
          staticPropertyName(callee) === "chdir" &&
          isProcessExpr(callee.object))
      ) {
        pushFinding(call.start, "uses working directory change");
        return;
      }

      if (
        (callee.type === "Identifier" && callee.name === "useBundledAcpAgents") ||
        (callee.type === "MemberExpression" && staticPropertyName(callee) === "useBundledAcpAgents")
      ) {
        pushFinding(call.start, "uses bundled ACP agents");
        return;
      }

      if (callee.type === "MemberExpression") {
        const object = unwrapExpression(callee.object);
        const method = staticPropertyName(callee);
        if (
          object?.type === "Identifier" &&
          object.name === "Object" &&
          method === "assign" &&
          isProcessEnvExpr(args[0])
        ) {
          pushFinding(call.start, "uses process.env Object.assign");
          return;
        }
        if (
          object?.type === "Identifier" &&
          ((object.name === "Object" &&
            (method === "defineProperty" || method === "defineProperties")) ||
            (object.name === "Reflect" && (method === "set" || method === "deleteProperty"))) &&
          isProcessEnvExpr(args[0])
        ) {
          pushFinding(call.start, "uses process.env write");
        }
      }
    },
    AssignmentExpression(node) {
      const assignment = node as unknown as AstNode;
      if (isProcessEnvTarget(assignment.left)) {
        pushFinding(assignment.start, "uses process.env write");
      }
    },
    UnaryExpression(node) {
      const unary = node as unknown as AstNode;
      if (unary.operator === "delete" && isProcessEnvTarget(unary.argument)) {
        pushFinding(unary.start, "uses process.env delete");
      }
    },
  }).visit(program);

  if (options.isImportedHelper) {
    const walkModuleEvaluation = (value: unknown) => {
      if (Array.isArray(value)) {
        for (const item of value) walkModuleEvaluation(item);
        return;
      }
      if (!isAstNode(value)) return;
      if (FUNCTION_BOUNDARY_TYPES.has(value.type)) return;

      if (value.type === "CallExpression") {
        const callee = unwrapExpression(value.callee);
        if (
          callee !== undefined &&
          ((callee.type === "Identifier" &&
            typeof callee.name === "string" &&
            hookNames.has(callee.name)) ||
            (callee.type === "MemberExpression" &&
              isAstNode(callee.object) &&
              callee.object.type === "Identifier" &&
              typeof callee.object.name === "string" &&
              vitestNamespaces.has(callee.object.name) &&
              LIFECYCLE_HOOKS.has(staticPropertyName(callee) ?? "")))
        ) {
          pushFinding(value.start, "registers top-level Vitest lifecycle hooks on import");
        }
      }

      for (const [key, child] of Object.entries(value)) {
        if (key === "type" || key === "start" || key === "end") continue;
        walkModuleEvaluation(child);
      }
    };
    walkModuleEvaluation(program.body);
  }

  return findings;
}

function scanParallelSource(
  rawSource: string,
  label: string,
  options: { readonly isImportedHelper: boolean },
): Array<string> {
  return scanParallelParsed(parseSource(rawSource, `${label}.ts`), label, options);
}

function resolveLocalImport(fromFile: string, specifier: string): string | undefined {
  const base = NodePath.resolve(NodePath.dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.mts`, NodePath.join(base, "index.ts")]) {
    if (
      candidate.startsWith(NodePath.join(serverDir, "src") + NodePath.sep) &&
      NodeFS.existsSync(candidate) &&
      NodeFS.statSync(candidate).isFile()
    ) {
      return candidate;
    }
  }
  return undefined;
}

const parsedFileCache = new Map<string, ParsedSource>();
const directLocalImportCache = new Map<string, ReadonlyArray<string>>();
const helperFindingsCache = new Map<string, ReadonlyArray<string>>();

function getParsedFile(file: string): ParsedSource {
  const cached = parsedFileCache.get(file);
  if (cached !== undefined) return cached;
  const parsed = parseSource(NodeFS.readFileSync(file, "utf8"), file);
  parsedFileCache.set(file, parsed);
  return parsed;
}

function getDirectLocalImports(file: string): ReadonlyArray<string> {
  const cached = directLocalImportCache.get(file);
  if (cached !== undefined) return cached;
  const parsed = getParsedFile(file);
  const resolved: Array<string> = [];
  for (const specifier of parsed.relativeRuntimeImports) {
    const target = resolveLocalImport(file, specifier);
    if (target !== undefined) resolved.push(target);
  }
  directLocalImportCache.set(file, resolved);
  return resolved;
}

function getHelperFindings(helper: string): ReadonlyArray<string> {
  const cached = helperFindingsCache.get(helper);
  if (cached !== undefined) return cached;
  const relHelper = NodePath.relative(serverDir, helper).replaceAll("\\", "/");
  const findings = scanParallelParsed(getParsedFile(helper), relHelper, {
    isImportedHelper: true,
  });
  helperFindingsCache.set(helper, findings);
  return findings;
}

function collectLocalImports(entryFile: string): ReadonlyArray<string> {
  const visited = new Set<string>([entryFile]);
  const queue = [entryFile];
  const helpers: Array<string> = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const resolved of getDirectLocalImports(current)) {
      if (visited.has(resolved)) continue;
      visited.add(resolved);
      helpers.push(resolved);
      queue.push(resolved);
    }
  }
  return helpers;
}

describe("server CI test jobs", () => {
  it("selects disjoint projects for the shards and dedicated jobs", () => {
    expect(shardCommandMatch, `ci.yml step "Test server": ${shardCommand}`).not.toBeNull();
    expect(workflow).toMatch(/\n {8}shard: \[1, 2, 3, 4\]\n/);
    expect(runCommand("Test server browser")).toBe("--project browser");
    expect(runCommand("Check orchestration transfer budgets")).toBe("--project transfer");
    const browserJob = /\n  test_server_browser:\n([\s\S]*?)\n  test_desktop:\n/.exec(
      workflow,
    )?.[1];
    expect(browserJob, "ci.yml test_server_browser job").toBeDefined();
    const transferIndex = browserJob!.indexOf("- name: Check orchestration transfer budgets");
    const chromiumIndex = browserJob!.indexOf("- name: Setup Chromium");
    expect(transferIndex).toBeGreaterThan(-1);
    expect(chromiumIndex).toBeGreaterThan(transferIndex);
  });

  it("keeps the parallel allowlist sorted, unique, current and disjoint from serial and dedicated jobs", () => {
    expect(PARALLEL_SERVER_TESTS).toEqual([...new Set(PARALLEL_SERVER_TESTS)].toSorted());
    expect(PARALLEL_SERVER_TESTS.filter(outsideShards)).toEqual([]);
    expect(PARALLEL_SERVER_TESTS.filter((file) => !files.includes(file))).toEqual([]);
    expect(PARALLEL_SERVER_TESTS.filter((file) => SERIAL_SERVER_TESTS.includes(file))).toEqual([]);
  });

  it("keeps the serial allowlist sorted, unique, current, reasoned and disjoint from parallel and dedicated jobs", () => {
    expect(SERIAL_SERVER_TESTS).toEqual([...new Set(SERIAL_SERVER_TESTS)].toSorted());
    expect(SERIAL_SERVER_TEST_ENTRIES.map(({ file }) => file)).toEqual(SERIAL_SERVER_TESTS);
    expect(SERIAL_SERVER_TESTS.filter(outsideShards)).toEqual([]);
    expect(SERIAL_SERVER_TESTS.filter((file) => !files.includes(file))).toEqual([]);
    expect(SERIAL_SERVER_TESTS.filter((file) => PARALLEL_SERVER_TESTS.includes(file))).toEqual([]);
    for (const { file, reason } of SERIAL_SERVER_TEST_ENTRIES) {
      expect(reason.trim(), file).toBe(reason);
      expect(reason.length, file).toBeGreaterThan(0);
    }
  });

  it("lists the parallel, isolated and serial projects as exact disjoint partitions", () => {
    const parallel = listedByProject("parallel");
    const isolated = listedByProject("isolated");
    const serial = listedByProject("serial");
    expect(parallel).toEqual([...PARALLEL_SERVER_TESTS].toSorted());
    expect(serial).toEqual([...SERIAL_SERVER_TESTS].toSorted());
    expect(isolated).toEqual(
      ordinaryFiles.filter(
        (file) => !PARALLEL_SERVER_TESTS.includes(file) && !SERIAL_SERVER_TESTS.includes(file),
      ),
    );
    const listed = [...parallel, ...isolated, ...serial];
    expect(listed).toHaveLength(ordinaryFiles.length);
    expect(listed.toSorted()).toEqual(ordinaryFiles);
  });

  it("lists the serial project as empty when the serial allowlist is empty", () => {
    if (SERIAL_SERVER_TESTS.length === 0) {
      expect(listedByProject("serial")).toEqual([]);
      return;
    }
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-serial-empty-"));
    const config = NodePath.join(tempDir, `serial-empty-${tempConfigSequence++}.config.ts`);
    const serverConfigUrl = NodeURL.pathToFileURL(NodePath.join(serverDir, "vite.config.ts")).href;
    NodeFS.writeFileSync(
      config,
      `import config from ${JSON.stringify(serverConfigUrl)};

export default {
  ...config,
  test: {
    ...config.test,
    projects: config.test.projects.map((project) =>
      project.test?.name === "serial"
        ? { test: { ...project.test, include: ["__no_serial_server_tests__"] } }
        : project,
    ),
  },
};
`,
    );
    try {
      const json = NodeChildProcess.execFileSync(
        process.execPath,
        [
          vitest,
          "test",
          "list",
          "--filesOnly",
          "--config",
          config,
          "--project",
          "serial",
          "--json",
        ],
        { cwd: serverDir, encoding: "utf8" },
      );
      expect(JSON.parse(json)).toEqual([]);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("covers every ordinary file exactly once across the four actual CI shards", async () => {
    const listed = (
      await Promise.all(
        [1, 2, 3, 4].map((index) =>
          listedFiles(
            "--project",
            "parallel",
            "--project",
            "isolated",
            "--project",
            "serial",
            `--maxWorkers=${shardWorkers}`,
            "--shard",
            `${index}/4`,
          ),
        ),
      )
    ).flat();
    expect(listed.sort()).toEqual(ordinaryFiles);
  });

  it("lists the browser and transfer files only in their dedicated projects", () => {
    // Globs match case-sensitively on Linux but not on every filesystem.
    expect(
      files.filter(
        (file) =>
          file.toLowerCase().includes(SERVER_BROWSER_TEST_FILTER) &&
          !file.includes(SERVER_BROWSER_TEST_FILTER),
      ),
      `name real-Chromium files *${SERVER_BROWSER_TEST_FILTER} in lowercase`,
    ).toEqual([]);
    const browserFiles = files.filter((file) => file.endsWith(SERVER_BROWSER_TEST_FILTER));
    expect(browserFiles.length).toBeGreaterThan(0);
    expect([...browserFiles, SERVER_TRANSFER_BUDGET_TEST].sort()).toEqual(
      files.filter(outsideShards),
    );
    expect(listedByProject("browser")).toEqual(browserFiles.toSorted());
    expect(listedByProject("transfer")).toEqual([SERVER_TRANSFER_BUDGET_TEST]);
  });

  it("keeps parallel-listed tests and their local helpers free of process-global test hooks", () => {
    const findings: Array<string> = [];
    for (const file of PARALLEL_SERVER_TESTS) {
      const absolute = NodePath.join(serverDir, file);
      const fileFindings = scanParallelParsed(getParsedFile(absolute), file, {
        isImportedHelper: false,
      }).filter(
        (finding) =>
          !(
            LEGACY_PARALLEL_GLOBAL_SPY_FILES.has(file) &&
            finding.endsWith(" uses prototype/global vi.spyOn")
          ),
      );
      findings.push(...fileFindings);
      for (const helper of collectLocalImports(absolute)) {
        for (const finding of getHelperFindings(helper)) {
          findings.push(`${file} -> ${finding}`);
        }
      }
    }
    expect(findings).toEqual([]);
  });

  it("parallel-safety scanner catches prototype/global spies, aliased hooks, side-effect imports, and ignores type-only imports", () => {
    expect(
      scanParallelSource("Object.assign(process.env, { FOO: '1' });", "a.test.ts", {
        isImportedHelper: false,
      }),
    ).toEqual(["a.test.ts:1 uses process.env Object.assign"]);
    expect(
      scanParallelSource("const x = `${(process.env.FOO = '1')}`;", "b.test.ts", {
        isImportedHelper: false,
      }),
    ).toEqual(["b.test.ts:1 uses process.env write"]);
    expect(
      scanParallelSource(
        'import { vi as vitestApi } from "vite-plus/test";\nvitestApi.mock("./foo.ts");',
        "c.test.ts",
        { isImportedHelper: false },
      ),
    ).toEqual(["c.test.ts:2 uses aliased module mocks or stubs (vitestApi)"]);
    expect(
      scanParallelSource(
        'vi.spyOn(String.prototype, "indexOf");\nvi.spyOn(globalThis, "fetch");\nvi.spyOn(localInstance, "run");',
        "spy.test.ts",
        { isImportedHelper: false },
      ),
    ).toEqual([
      "spy.test.ts:1 uses prototype/global vi.spyOn",
      "spy.test.ts:2 uses prototype/global vi.spyOn",
    ]);
    expect(
      scanParallelParsed(
        getParsedFile(NodePath.join(serverDir, "src/orchestration-v2/assistantStreaming.test.ts")),
        "src/orchestration-v2/assistantStreaming.test.ts",
        { isImportedHelper: false },
      ),
    ).toContain(
      "src/orchestration-v2/assistantStreaming.test.ts:213 uses prototype/global vi.spyOn",
    );
    expect(
      scanParallelSource("beforeAll(() => {});", "d.test.ts -> helper.testkit.ts", {
        isImportedHelper: true,
      }),
    ).toEqual([
      "d.test.ts -> helper.testkit.ts:1 registers top-level Vitest lifecycle hooks on import",
    ]);
    expect(
      scanParallelSource("  beforeAll(() => {});", "indented.testkit.ts", {
        isImportedHelper: true,
      }),
    ).toEqual(["indented.testkit.ts:1 registers top-level Vitest lifecycle hooks on import"]);
    expect(
      scanParallelSource(
        'import { beforeAll as start } from "@effect/vitest";\nstart(() => {});',
        "aliased-hook.testkit.ts",
        { isImportedHelper: true },
      ),
    ).toEqual(["aliased-hook.testkit.ts:2 registers top-level Vitest lifecycle hooks on import"]);
    expect(
      scanParallelSource(
        'describe("nested", () => { beforeAll(() => {}); });\nexport const useHelper = () => { beforeAll(() => {}); };',
        "allowed-nested.testkit.ts",
        { isImportedHelper: true },
      ),
    ).toEqual([]);
    expect(
      getHelperFindings(NodePath.join(serverDir, "src/vcs/GitVcsDriverCore.testkit.ts")),
    ).toEqual([]);
    expect(
      parseSource(
        [
          'import "./side.ts";',
          'import { named } from "./named.ts";',
          'import type { TypeOnly } from "./type-only.ts";',
          'import { type InlineTypeOnly } from "./inline-type-only.ts";',
          'import { type MixedType, runtimeValue } from "./mixed.ts";',
          'export type { ReexportedType } from "./export-type.ts";',
          'export { reexportedValue } from "./reexport.ts";',
          "void named; void runtimeValue;",
        ].join("\n"),
        "imports.ts",
      ).relativeRuntimeImports,
    ).toEqual(["./side.ts", "./named.ts", "./mixed.ts", "./reexport.ts"]);
  });

  it("balances isolated files evenly across four shards using differentiated startup weights", async () => {
    const makeSpec = (file: string, isolate: boolean) =>
      ({
        moduleId: NodePath.join(serverDir, file),
        project: {
          name: isolate ? "isolated" : "parallel",
          config: {
            root: serverDir,
            isolate,
            maxWorkers: 2,
            sequence: { groupOrder: 1 },
          },
        },
      }) as TestSpecification;

    const parallelSpecs = Array.from({ length: 40 }, (_, index) =>
      makeSpec(`src/__synthetic__/parallel-${index}.test.ts`, false),
    );
    const isolatedSpecs = Array.from({ length: 16 }, (_, index) =>
      makeSpec(`src/__synthetic__/isolated-${index}.test.ts`, true),
    );
    const allSpecs = [...parallelSpecs, ...isolatedSpecs];

    const isolatedCounts = await Promise.all(
      [1, 2, 3, 4].map(async (index) => {
        const sequencer = new WeightedShardSequencer({
          config: { root: serverDir, shard: { index, count: 4 } },
        } as ConstructorParameters<typeof WeightedShardSequencer>[0]);
        const picked = await sequencer.shard(allSpecs);
        return picked.filter((spec) => spec.project.config.isolate === true).length;
      }),
    );

    expect(isolatedCounts).toEqual([4, 4, 4, 4]);
  });

  it("weights only files the shards run, and measures nearly all of them", () => {
    const sharded = new Set(ordinaryFiles);
    const weighted = Object.keys(shardWeights);

    expect(
      weighted.filter((file) => !sharded.has(file)),
      "stale or unsharded weights; run apps/server/scripts/update-test-shard-weights.ts <files>",
    ).toEqual([]);
    const unmeasured = [...sharded].filter((file) => !(file in shardWeights));
    expect(unmeasured.length, unmeasured.join("\n")).toBeLessThanOrEqual(UNMEASURED_LIMIT);
  });
});
