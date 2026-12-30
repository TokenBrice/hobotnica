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
const FUNCTION_BOUNDARY_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "MethodDefinition",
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

// What an expression refers to once its bindings are followed. Unbound identifiers and Node builtins
// are process-wide ("global"), so `globalThis.process.env`, an imported `env` and a const alias of
// either all become `process.env`. Computed keys become "*".
interface Reference {
  readonly origin: "global" | "vitest" | "local";
  readonly path: ReadonlyArray<string>;
}

type Binding =
  | { readonly kind: "resolved"; readonly reference: Reference }
  | { readonly kind: "alias"; readonly init: AstNode; readonly scope: Scope };

interface Scope {
  readonly parent: Scope | undefined;
  readonly isVarScope: boolean;
  readonly bindings: Map<string, Binding>;
}

const LOCAL_REFERENCE: Reference = { origin: "local", path: [] };
const LOCAL_BINDING: Binding = { kind: "resolved", reference: LOCAL_REFERENCE };

const memberReference = ({ origin, path }: Reference, property: string): Reference =>
  origin === "global" && path.length === 0 && GLOBAL_OBJECT_NAMES.has(property)
    ? { origin, path }
    : { origin, path: [...path, property] };

const findBinding = (name: string, scope: Scope): Binding | undefined => {
  for (let current: Scope | undefined = scope; current !== undefined; current = current.parent) {
    const binding = current.bindings.get(name);
    if (binding !== undefined) return binding;
  }
  return undefined;
};

function resolveReference(
  value: unknown,
  scope: Scope,
  followed: ReadonlySet<Binding> = new Set(),
): Reference {
  const node = unwrapExpression(value);
  if (node?.type === "MemberExpression") {
    return memberReference(
      resolveReference(node.object, scope, followed),
      staticPropertyName(node) ?? "*",
    );
  }
  if (node?.type !== "Identifier" || typeof node.name !== "string") return LOCAL_REFERENCE;
  const binding = findBinding(node.name, scope);
  if (binding === undefined) return memberReference({ origin: "global", path: [] }, node.name);
  if (binding.kind === "resolved") return binding.reference;
  // `const process = process` refers to itself.
  if (followed.has(binding)) return LOCAL_REFERENCE;
  return resolveReference(binding.init, binding.scope, new Set([...followed, binding]));
}

const importReference = (source: string, specifier: AstNode): Reference => {
  const imported = specifier.type === "ImportSpecifier" ? importedNameOf(specifier) : undefined;
  const member = imported === undefined || imported === "default" ? [] : [imported];
  if (VITEST_MODULES.has(source)) return { origin: "vitest", path: member };
  if (PROCESS_MODULES.has(source)) return { origin: "global", path: ["process", ...member] };
  if (source.startsWith("node:")) return { origin: "global", path: [source, ...member] };
  return LOCAL_REFERENCE;
};

function declarePattern(value: unknown, scope: Scope): void {
  if (!isAstNode(value)) return;
  switch (value.type) {
    case "Identifier":
      if (typeof value.name === "string") scope.bindings.set(value.name, LOCAL_BINDING);
      return;
    case "AssignmentPattern":
      return declarePattern(value.left, scope);
    case "RestElement":
      return declarePattern(value.argument, scope);
    case "TSParameterProperty":
      return declarePattern(value.parameter, scope);
    case "Property":
      return declarePattern(value.value, scope);
    case "ArrayPattern":
      for (const element of value.elements as ReadonlyArray<unknown>)
        declarePattern(element, scope);
      return;
    case "ObjectPattern":
      for (const property of value.properties as ReadonlyArray<unknown>)
        declarePattern(property, scope);
  }
}

const varScopeOf = (scope: Scope): Scope => {
  let current = scope;
  while (!current.isVarScope && current.parent !== undefined) current = current.parent;
  return current;
};

/** Records what `node` declares in its enclosing scope, such as a variable or function name. */
function declareInScope(node: AstNode, scope: Scope): void {
  if (node.declare === true) return;
  if (node.type === "ImportDeclaration") {
    const source = isAstNode(node.source) ? node.source.value : undefined;
    if (typeof source !== "string") return;
    for (const specifier of node.specifiers as ReadonlyArray<AstNode>) {
      const local = localNameOf(specifier);
      if (local === undefined) continue;
      scope.bindings.set(local, {
        kind: "resolved",
        reference: importReference(source, specifier),
      });
    }
    return;
  }
  if (node.type === "VariableDeclaration") {
    for (const { id, init } of node.declarations as ReadonlyArray<AstNode>) {
      if (node.kind === "const" && isAstNode(id) && id.type === "Identifier" && isAstNode(init)) {
        scope.bindings.set(String(id.name), { kind: "alias", init, scope });
      } else {
        declarePattern(id, node.kind === "var" ? varScopeOf(scope) : scope);
      }
    }
    return;
  }
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "ClassDeclaration" ||
    node.type === "TSEnumDeclaration" ||
    node.type === "TSModuleDeclaration"
  ) {
    declarePattern(node.id, scope);
  }
}

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const BLOCK_SCOPE_TYPES = new Set([
  "BlockStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
  "CatchClause",
  "ClassExpression",
]);
const VAR_SCOPE_TYPES = new Set([...FUNCTION_TYPES, "StaticBlock", "TSModuleBlock"]);

/** Opens the scope `node` introduces, if any, holding its parameters or its own name. */
function openScope(node: AstNode, parent: Scope): Scope {
  const isVarScope = VAR_SCOPE_TYPES.has(node.type);
  if (!isVarScope && !BLOCK_SCOPE_TYPES.has(node.type)) return parent;
  const scope: Scope = { parent, isVarScope, bindings: new Map() };
  if (node.type === "FunctionExpression" || node.type === "ClassExpression") {
    declarePattern(node.id, scope);
  }
  if (FUNCTION_TYPES.has(node.type)) {
    for (const param of node.params as ReadonlyArray<unknown>) declarePattern(param, scope);
  }
  if (node.type === "CatchClause") declarePattern(node.param, scope);
  return scope;
}

interface ScopedNode {
  readonly node: AstNode;
  readonly scope: Scope;
  readonly runsOnImport: boolean;
}

const EFFECT_TYPES = new Set([
  "CallExpression",
  "AssignmentExpression",
  "UpdateExpression",
  "UnaryExpression",
]);

/** Calls and writes in source order. Read their scopes only once this returns: names hoist. */
function collectScopedNodes(program: ParsedProgram): ReadonlyArray<ScopedNode> {
  const collected: Array<ScopedNode> = [];
  const walk = (value: unknown, parent: Scope, parentRunsOnImport: boolean): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, parent, parentRunsOnImport);
      return;
    }
    if (!isAstNode(value)) return;
    declareInScope(value, parent);
    const scope = openScope(value, parent);
    const runsOnImport = parentRunsOnImport && !FUNCTION_BOUNDARY_TYPES.has(value.type);
    if (EFFECT_TYPES.has(value.type)) collected.push({ node: value, scope, runsOnImport });
    for (const child of Object.values(value)) {
      if (typeof child === "object" && child !== null) walk(child, scope, runsOnImport);
    }
  };
  walk(program.body, { parent: undefined, isVarScope: true, bindings: new Map() }, true);
  return collected;
}

const isGlobalPath = ({ origin, path }: Reference, ...expected: ReadonlyArray<string>): boolean =>
  origin === "global" &&
  path.length === expected.length &&
  expected.every((name, index) => path[index] === name);

const isProcessEnv = ({ origin, path }: Reference): boolean =>
  origin === "global" && path[0] === "process" && path[1] === "env";

/** The member of `vi` or the lifecycle hook a callee names, imported or as a Vitest global. */
const vitestPath = ({ origin, path }: Reference): ReadonlyArray<string> =>
  origin === "local" ? [] : path;

const GLOBAL_WRITE_METHODS = new Set([
  "Object.assign",
  "Object.defineProperty",
  "Object.defineProperties",
  "Reflect.set",
  "Reflect.defineProperty",
  "Reflect.deleteProperty",
]);

function scanParallelParsed(
  parsed: ParsedSource,
  label: string,
  options: { readonly isImportedHelper: boolean },
): Array<string> {
  const { rawSource, program } = parsed;
  const findings: Array<string> = [];

  // Production modules set `process.exitCode` or briefly wrap `process.emitWarning` when called, so in
  // an imported file a `process` write counts only if the import itself runs it.
  const isGlobalObjectWrite = ({ origin, path }: Reference, runsOnImport: boolean): boolean =>
    origin === "global" && (path[0] !== "process" || !options.isImportedHelper || runsOnImport);

  const callFinding = ({ node, scope, runsOnImport }: ScopedNode): string | undefined => {
    const callee = unwrapExpression(node.callee);
    if (callee === undefined) return undefined;
    const reference = resolveReference(callee, scope);
    const firstArgument = Array.isArray(node.arguments) ? node.arguments[0] : undefined;

    const [vitestName, viMethod, ...rest] = vitestPath(reference);
    if (vitestName === "vi" && viMethod !== undefined && rest.length === 0) {
      if (FORBIDDEN_VI_METHODS.has(viMethod)) {
        const receiver = unwrapExpression(callee.object) ?? callee;
        const alias = rawSource.slice(receiver.start, receiver.end);
        return alias === "vi"
          ? "uses module mocks or stubs"
          : `uses aliased module mocks or stubs (${alias})`;
      }
      if (viMethod === "spyOn") {
        const target = resolveReference(firstArgument, scope);
        return target.origin === "global" || target.path.at(-1) === "prototype"
          ? "uses prototype/global vi.spyOn"
          : undefined;
      }
    }
    if (
      options.isImportedHelper &&
      runsOnImport &&
      vitestName !== undefined &&
      viMethod === undefined &&
      LIFECYCLE_HOOKS.has(vitestName)
    ) {
      return "registers top-level Vitest lifecycle hooks on import";
    }
    if (isGlobalPath(reference, "process", "chdir")) return "uses working directory change";
    if (
      (callee.type === "Identifier" && callee.name === "useBundledAcpAgents") ||
      staticPropertyName(callee) === "useBundledAcpAgents"
    ) {
      return "uses bundled ACP agents";
    }
    if (reference.origin === "global" && GLOBAL_WRITE_METHODS.has(reference.path.join("."))) {
      const target = resolveReference(firstArgument, scope);
      if (isProcessEnv(target)) {
        return isGlobalPath(reference, "Object", "assign")
          ? "uses process.env Object.assign"
          : "uses process.env write";
      }
      if (isGlobalObjectWrite(target, runsOnImport)) return "uses global object write";
    }
    return undefined;
  };

  const writeFinding = (
    value: unknown,
    { scope, runsOnImport }: ScopedNode,
    action: string,
  ): string | undefined => {
    const target = resolveReference(value, scope);
    if (isProcessEnv(target)) return `uses process.env ${action}`;
    return isGlobalObjectWrite(target, runsOnImport) ? `uses global object ${action}` : undefined;
  };

  const findingFor = (scoped: ScopedNode): string | undefined => {
    const { node } = scoped;
    switch (node.type) {
      case "CallExpression":
        return callFinding(scoped);
      case "AssignmentExpression":
        return writeFinding(node.left, scoped, "write");
      case "UpdateExpression":
        return writeFinding(node.argument, scoped, "write");
      default:
        return node.operator === "delete"
          ? writeFinding(node.argument, scoped, "delete")
          : undefined;
    }
  };

  for (const scoped of collectScopedNodes(program)) {
    const reason = findingFor(scoped);
    if (reason !== undefined) {
      findings.push(`${label}:${lineAtOffset(rawSource, scoped.node.start)} ${reason}`);
    }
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
  const segments = NodePath.relative(serverDir, base).split(NodePath.sep);
  if (segments[0] === ".." || segments.some((segment) => SKIPPED_DIRS.has(segment))) {
    return undefined;
  }
  for (const candidate of [base, `${base}.ts`, `${base}.mts`, NodePath.join(base, "index.ts")]) {
    if (NodeFS.existsSync(candidate) && NodeFS.statSync(candidate).isFile()) return candidate;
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
      findings.push(
        ...scanParallelParsed(getParsedFile(absolute), file, { isImportedHelper: false }),
      );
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
        'vi.spyOn(String.prototype, "indexOf");\nvi.spyOn(globalThis, "fetch");\nconst localInstance = { run() {} };\nvi.spyOn(localInstance, "run");',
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
    ).toContainEqual(
      expect.stringMatching(/assistantStreaming\.test\.ts:\d+ uses prototype\/global vi\.spyOn/),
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

  it.each<{ readonly name: string; readonly source: string; readonly expected: Array<string> }>([
    {
      name: "direct global writes and deletes",
      source: [
        "globalThis.fetch = stub;",
        "delete globalThis.fetch;",
        'globalThis["fetch"] = stub;',
        "(globalThis as any).counter++;",
        "Math.random = () => 0;",
        'Object.defineProperty(globalThis, "fetch", { value: stub });',
        "globalThis.process.env.FOO = '1';",
        "const original = globalThis.fetch;",
      ].join("\n"),
      expected: [
        "1 uses global object write",
        "2 uses global object delete",
        "3 uses global object write",
        "4 uses global object write",
        "5 uses global object write",
        "6 uses global object write",
        "7 uses process.env write",
      ],
    },
    {
      name: "const aliases of global and prototype targets",
      source: [
        "const proto = String.prototype;",
        'vi.spyOn(proto, "indexOf");',
        "const root = globalThis;",
        "const chained = root;",
        'it("nested", () => { vi.spyOn(chained, "fetch"); });',
        "chained.fetch = stub;",
        "const env = process.env;",
        "delete env.FOO;",
        "const api = vi;",
        'api.mock("./foo.ts");',
      ].join("\n"),
      expected: [
        "2 uses prototype/global vi.spyOn",
        "5 uses prototype/global vi.spyOn",
        "6 uses global object write",
        "8 uses process.env delete",
        "10 uses aliased module mocks or stubs (api)",
      ],
    },
    {
      name: "imported builtins and Vitest namespaces",
      source: [
        'import * as Vitest from "vitest";',
        'import nodeProcess, { env } from "node:process";',
        'Vitest.vi.stubEnv("FOO", "1");',
        "env.FOO = '1';",
        'nodeProcess.chdir("/tmp");',
      ].join("\n"),
      expected: [
        "3 uses aliased module mocks or stubs (Vitest.vi)",
        "4 uses process.env write",
        "5 uses working directory change",
      ],
    },
    {
      name: "a shadow that ends with its block",
      source: [
        "{ const vi = { mock() {} }; vi.mock(); }",
        'vi.mock("./foo.ts");',
        "const run = (process) => { process.env.FOO = '1'; };",
        "process.env.FOO = '1';",
      ].join("\n"),
      expected: ["2 uses module mocks or stubs", "4 uses process.env write"],
    },
    {
      name: "local bindings that shadow Vitest and globals",
      source: [
        "const vi = { mock() {}, spyOn() {} };",
        "vi.mock();",
        "vi.spyOn(globalThis);",
        "const run = () => { hoisted.value = 1; var hoisted = {}; };",
        "function each({ process, ...window }, [self]) { process.env.A = 1; window.b = 1; self.c = 1; }",
        "try { run(); } catch (global) { global.seen = true; }",
        "for (const console of []) console.log = each;",
        "let count = 0; count++;",
      ].join("\n"),
      expected: [],
    },
  ])("parallel-safety scanner resolves $name", ({ source, expected }) => {
    expect(
      scanParallelSource(source, "x.test.ts", { isImportedHelper: false }).map((finding) =>
        finding.replace("x.test.ts:", ""),
      ),
    ).toEqual(expected);
  });

  it("reports a helper's process writes only when importing it runs them", () => {
    const source = [
      "process.exitCode = 1;",
      "export const main = () => { process.exitCode = 1; };",
      "export const install = () => { globalThis.fetch = main; };",
    ].join("\n");
    expect(scanParallelSource(source, "helper.ts", { isImportedHelper: true })).toEqual([
      "helper.ts:1 uses global object write",
      "helper.ts:3 uses global object write",
    ]);
    expect(scanParallelSource(source, "x.test.ts", { isImportedHelper: false })).toHaveLength(3);
  });

  it("follows local helpers outside src but not installed or built files", () => {
    const fromFile = NodePath.join(serverDir, "src/example.test.ts");
    const integrationHelper = NodePath.join(
      serverDir,
      "integration/TransferBudgetV2Fixture.integration.ts",
    );
    expect(
      resolveLocalImport(fromFile, "../integration/TransferBudgetV2Fixture.integration.ts"),
    ).toBe(integrationHelper);
    expect(resolveLocalImport(fromFile, "../scripts/cliErrors.ts")).toBe(
      NodePath.join(serverDir, "scripts/cliErrors.ts"),
    );
    expect(resolveLocalImport(fromFile, "../node_modules/effect/package.json")).toBeUndefined();
    expect(resolveLocalImport(fromFile, "../../../package.json")).toBeUndefined();
    expect(
      collectLocalImports(
        NodePath.join(serverDir, "integration/transferBudgetV2.integration.test.ts"),
      ),
    ).toContain(integrationHelper);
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
