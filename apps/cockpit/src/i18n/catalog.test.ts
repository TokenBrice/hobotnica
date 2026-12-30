import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WireOrchestrationV2TurnItemStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { resolveHobotnicaMcpToolLabel } from "@hobotnica/shared/hobotnicaMcpToolPresentation";
import { HISTORICAL_MCP_TOOL_NAMES, KNOWN_HOBOTNICA_TOOLS } from "@hobotnica/shared/mcpIdentity";
import { type ESTree, parseSync, Visitor } from "vite-plus";
import { expect, it } from "vite-plus/test";
import catalog from "./serbian.ts";

// Dynamic keys synthesized by workNotice.ts via runtime capitalization of regex tokens.
const DYNAMIC_WORK_NOTICE_KEYS = new Set(["Background task", "Monitor"]);

const MCP_ACTION_INPUTS: ReadonlyArray<
  readonly [tool: string, inputs: ReadonlyArray<Record<string, unknown>>]
> = [
  ["hobotnica_thread_configure", [{ modelSelection: {} }]],
  [
    "preview_act",
    [
      { action: "click" },
      { action: "press" },
      { action: "fill" },
      { action: "type" },
      { action: "hover" },
      { action: "select" },
      { action: "drag" },
      { action: "upload" },
      { action: "scroll" },
    ],
  ],
  ["preview_recording", [{ action: "start" }, { action: "stop" }]],
  ["watch_pull_request", [{ action: "unwatch" }]],
  [
    "hobotnica_queue",
    [
      { action: "list" },
      { action: "read" },
      { action: "edit" },
      { action: "cancel" },
      { action: "reorder" },
      { action: "promote_to_steer" },
    ],
  ],
  ["hobotnica_pending_request", [{ action: "list" }, { action: "read" }, { action: "respond" }]],
  [
    "hobotnica_thread_transfer",
    [{ action: "fork" }, { action: "merge_back" }, { action: "status" }],
  ],
];

function liveMcpToolLabels(): ReadonlySet<string> {
  const labels = new Set<string>();
  const statuses: ReadonlyArray<WireOrchestrationV2TurnItemStatus> = [
    "failed",
    "running",
    "completed",
  ];
  for (const toolName of new Set([...KNOWN_HOBOTNICA_TOOLS, ...HISTORICAL_MCP_TOOL_NAMES])) {
    for (const status of statuses) {
      const label = resolveHobotnicaMcpToolLabel(toolName, undefined, status);
      if (label !== null) labels.add(label);
    }
  }
  for (const [toolName, inputs] of MCP_ACTION_INPUTS) {
    for (const input of inputs) {
      for (const status of statuses) {
        const label = resolveHobotnicaMcpToolLabel(toolName, input, status);
        if (label !== null) labels.add(label);
      }
    }
  }
  return labels;
}

const parameters = (text: string) => [...new Set(text.match(/\{[A-Za-z]\w*\}/gu))].sort();

it("keeps all named values in each Serbian translation and plural form", () => {
  const errors: string[] = [];
  for (const [domain, table] of Object.entries(catalog)) {
    for (const [source, message] of Object.entries(table)) {
      const expected = parameters(source).join();
      const values = typeof message === "string" ? [message] : Object.values(message);
      if (values.some((text) => !text.trim() || parameters(text).join() !== expected)) {
        errors.push(domain + ": " + source);
      }
    }
  }
  expect(errors).toEqual([]);
});

interface SourceUsage {
  readonly file: string;
  /**
   * Strings the file holds outside a call whose translator domain is known. One can reach any
   * translator through a variable such as `t(cmd.source)`, so it keeps its key live in every domain.
   */
  readonly looseLiterals: ReadonlySet<string>;
  /** Every domain the file opens with `useT` or `getT`. */
  readonly domains: ReadonlySet<string>;
  readonly calls: ReadonlyArray<{
    readonly key: string;
    /** Domains the translator may use; empty when only a caller knows it. */
    readonly domains: ReadonlyArray<string>;
  }>;
}

interface LiteralKey {
  readonly key: string;
  /** Offset of the literal, which tells this use of a string from its other uses in the file. */
  readonly start: number;
}

/** The keys a translator argument can evaluate to, as far as the source spells them out. */
function literalKeys(node: ESTree.Node | undefined): ReadonlyArray<LiteralKey> {
  switch (node?.type) {
    case "Literal":
      return typeof node.value === "string" ? [{ key: node.value, start: node.start }] : [];
    case "TemplateLiteral": {
      const quasi = node.expressions.length === 0 ? node.quasis[0] : undefined;
      return quasi === undefined ? [] : [{ key: quasi.value.cooked ?? "", start: quasi.start }];
    }
    case "ConditionalExpression":
      return [...literalKeys(node.consequent), ...literalKeys(node.alternate)];
    case "LogicalExpression":
      return [...literalKeys(node.left), ...literalKeys(node.right)];
    default:
      return [];
  }
}

/** The domain of a `useT("x")` or `getT("x")` call, including as a fallback in `options.t ?? getT("x")`. */
function translatorDomain(node: ESTree.Node | null): string | undefined {
  if (node?.type === "LogicalExpression") return translatorDomain(node.right);
  if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") return undefined;
  if (node.callee.name !== "useT" && node.callee.name !== "getT") return undefined;
  return literalKeys(node.arguments[0])[0]?.key;
}

type ScopeBinding =
  | { readonly kind: "domain"; readonly domains: Set<string> }
  | { readonly kind: "caller" }
  | { readonly kind: "other" };

interface LexicalScope {
  readonly parent: LexicalScope | null;
  readonly bindings: Map<string, ScopeBinding>;
}

function makeScope(parent: LexicalScope | null): LexicalScope {
  return { parent, bindings: new Map() };
}

function bindDomain(scope: LexicalScope, name: string, domain: string): void {
  const existing = scope.bindings.get(name);
  if (existing?.kind === "domain") {
    existing.domains.add(domain);
  } else {
    scope.bindings.set(name, { kind: "domain", domains: new Set([domain]) });
  }
}

function bindPattern(
  scope: LexicalScope,
  pattern: ESTree.Node,
  fallbackKind: "caller" | "other",
): void {
  switch (pattern.type) {
    case "Identifier":
      scope.bindings.set(pattern.name, { kind: fallbackKind });
      break;
    case "AssignmentPattern": {
      const domain = translatorDomain(pattern.right);
      if (domain !== undefined && pattern.left.type === "Identifier") {
        bindDomain(scope, pattern.left.name, domain);
      } else {
        bindPattern(scope, pattern.left, fallbackKind);
      }
      break;
    }
    case "ObjectPattern":
      for (const property of pattern.properties) {
        if (property.type === "Property") bindPattern(scope, property.value, fallbackKind);
        else if (property.type === "RestElement") {
          bindPattern(scope, property.argument, fallbackKind);
        }
      }
      break;
    case "ArrayPattern":
      for (const element of pattern.elements) {
        if (element !== null) bindPattern(scope, element, fallbackKind);
      }
      break;
    case "RestElement":
      bindPattern(scope, pattern.argument, fallbackKind);
      break;
  }
}

function resolveBinding(scope: LexicalScope, name: string): ScopeBinding | undefined {
  for (let current: LexicalScope | null = scope; current !== null; current = current.parent) {
    const binding = current.bindings.get(name);
    if (binding !== undefined) return binding;
  }
  return undefined;
}

function resolveDeclaringScope(scope: LexicalScope, name: string): LexicalScope {
  for (let current: LexicalScope | null = scope; current !== null; current = current.parent) {
    if (current.bindings.has(name)) return current;
  }
  return scope;
}

function scanSource(file: string, code: string): SourceUsage {
  const literals: LiteralKey[] = [];
  const localDomains = new Set<string>();
  const pending: Array<{
    readonly scope: LexicalScope;
    readonly translator: string | null;
    readonly domain: string | undefined;
    readonly key: string;
    readonly start: number;
  }> = [];
  let currentScope = makeScope(null);

  const enterFunction = (node: { readonly params: ReadonlyArray<ESTree.Node> }) => {
    currentScope = makeScope(currentScope);
    for (const param of node.params) bindPattern(currentScope, param, "caller");
  };
  const exitScope = () => {
    currentScope = currentScope.parent ?? currentScope;
  };

  new Visitor({
    Literal(node) {
      if (typeof node.value === "string") literals.push({ key: node.value, start: node.start });
    },
    TemplateElement(node) {
      if (node.value.cooked) literals.push({ key: node.value.cooked, start: node.start });
    },
    FunctionDeclaration: enterFunction,
    "FunctionDeclaration:exit": exitScope,
    FunctionExpression: enterFunction,
    "FunctionExpression:exit": exitScope,
    ArrowFunctionExpression: enterFunction,
    "ArrowFunctionExpression:exit": exitScope,
    BlockStatement() {
      currentScope = makeScope(currentScope);
    },
    "BlockStatement:exit": exitScope,
    VariableDeclarator(node) {
      if (node.id.type === "Identifier") {
        const domain = translatorDomain(node.init);
        if (domain !== undefined) bindDomain(currentScope, node.id.name, domain);
        else currentScope.bindings.set(node.id.name, { kind: "other" });
        return;
      }
      bindPattern(currentScope, node.id, "other");
    },
    AssignmentExpression(node) {
      if (node.left.type !== "Identifier") return;
      const domain = translatorDomain(node.right);
      if (domain !== undefined) {
        bindDomain(resolveDeclaringScope(currentScope, node.left.name), node.left.name, domain);
      }
    },
    CallExpression(node) {
      const own = translatorDomain(node);
      if (own !== undefined) localDomains.add(own);
      const domain = translatorDomain(node.callee);
      const translator = node.callee.type === "Identifier" ? node.callee.name : null;
      if (domain === undefined && translator === null) return;
      for (const { key, start } of literalKeys(node.arguments[0])) {
        pending.push({ scope: currentScope, translator, domain, key, start });
      }
    },
  }).visit(parseSync(file, code).program);

  const attributed = new Set<number>();
  const calls = pending.flatMap(({ scope, translator, domain, key, start }) => {
    if (domain !== undefined) {
      attributed.add(start);
      return [{ key, domains: [domain] }];
    }
    if (translator === null) return [];
    const binding = resolveBinding(scope, translator);
    if (binding?.kind === "domain") {
      attributed.add(start);
      return [{ key, domains: [...binding.domains] }];
    }
    if (translator !== "t") return [];
    // Unresolved dynamic `t(...)` falls back to any catalog domain (caller-supplied) or file domains.
    return [{ key, domains: binding === undefined ? [...localDomains] : [] }];
  });
  const looseLiterals = new Set(
    literals.filter(({ start }) => !attributed.has(start)).map(({ key }) => key),
  );
  return { file, looseLiterals, domains: localDomains, calls };
}

const domainTables: Readonly<Record<string, object>> = catalog;

function untranslatedKeys({ file, domains, calls }: SourceUsage): ReadonlyArray<string> {
  const missing = new Set<string>();
  for (const domain of domains) {
    if (!Object.hasOwn(domainTables, domain)) missing.add(`${file}: unknown domain ${domain}`);
  }
  for (const call of calls) {
    // Small formatters can receive a translator from their caller.
    const candidates = call.domains.length
      ? [...call.domains.map((domain) => domainTables[domain] ?? {}), catalog.common]
      : Object.values(domainTables);
    if (!candidates.some((table) => Object.hasOwn(table, call.key))) {
      missing.add(`${file}: ${call.key}`);
    }
  }
  return [...missing];
}

const SRC_ROOT = NodePath.resolve(import.meta.dirname, "..");
const COCKPIT_USAGE = NodeFS.readdirSync(SRC_ROOT, { recursive: true, encoding: "utf8" })
  .filter(
    (file) =>
      /\.tsx?$/u.test(file) && !file.includes(".test.") && !/^(?:i18n|testUtils)\//u.test(file),
  )
  .map((file) => scanSource(file, NodeFS.readFileSync(NodePath.join(SRC_ROOT, file), "utf8")));

it("covers literal translations with the domain or shared catalog", () => {
  expect(COCKPIT_USAGE.length).toBeGreaterThan(100);
  expect(COCKPIT_USAGE.flatMap(untranslatedKeys)).toEqual([]);
});

it("checks conditional and fallback keys against the domain their translator is bound to", () => {
  const missing = (code: string) => untranslatedKeys(scanSource("fixture.tsx", code));
  const composerKey = "Provider slash command.";
  expect(Object.hasOwn(catalog.composer, composerKey)).toBe(true);
  expect(Object.hasOwn(catalog.fleet, composerKey)).toBe(false);

  expect(missing(`const t = useT("composer"); t(on ? "${composerKey}" : "Nope");`)).toEqual([
    "fixture.tsx: Nope",
  ]);
  expect(missing('const t = useT("composer"); t(on ? "No 1" : off ? "No 2" : label);')).toEqual([
    "fixture.tsx: No 1",
    "fixture.tsx: No 2",
  ]);
  expect(missing('const t = useT("composer"); t(label ?? "Nope");')).toEqual(["fixture.tsx: Nope"]);
  expect(missing('getT("composer")("Nope");')).toEqual(["fixture.tsx: Nope"]);
  expect(missing('const f = (t: Translator = getT("fleet")) => t("Nope");')).toEqual([
    "fixture.tsx: Nope",
  ]);
  expect(missing('useT("nowhere");')).toEqual(["fixture.tsx: unknown domain nowhere"]);

  const twoTranslators = 'const t = useT("composer"); const fleetT = useT("fleet");';
  expect(missing(`${twoTranslators} t("${composerKey}");`)).toEqual([]);
  expect(missing(`${twoTranslators} fleetT("${composerKey}");`)).toEqual([
    `fixture.tsx: ${composerKey}`,
  ]);

  // A dynamic key or a translator that only the caller knows must not raise a false alarm.
  expect(missing('const t = useT("composer"); t(cmd.source);')).toEqual([]);
  expect(missing(`const label = (t: Translator) => t("${composerKey}");`)).toEqual([]);
  expect(
    missing(`${twoTranslators} const label = ({ fleetT }: Props) => fleetT("${composerKey}");`),
  ).toEqual([]);

  // Same-named translators in sibling functions stay isolated to their own lexical scope.
  expect(
    missing(
      `function A() { const t = useT("fleet"); return t("${composerKey}"); }
       function B() { const t = useT("composer"); return t("${composerKey}"); }`,
    ),
  ).toEqual([`fixture.tsx: ${composerKey}`]);
  expect(
    missing(
      `const A = () => { const t = useT("fleet"); const inner = () => t("${composerKey}"); return inner(); };
       const B = () => { const t = useT("composer"); return t("${composerKey}"); };`,
    ),
  ).toEqual([`fixture.tsx: ${composerKey}`]);
  // A parameter named `t` in one helper does not mask a wrong-domain `const t = useT(...)` in another.
  expect(
    missing(
      `function helper(t: Translator) { return t("${composerKey}"); }
       function FleetView() { const t = useT("fleet"); return t("${composerKey}"); }`,
    ),
  ).toEqual([`fixture.tsx: ${composerKey}`]);
});

/** Catalog keys no source can reach in their own domain. A domain that lacks a key reads `common`. */
function orphanedKeys(
  usages: ReadonlyArray<SourceUsage>,
  tables: Readonly<Record<string, object>>,
): ReadonlyArray<string> {
  const loose = new Set(usages.flatMap(({ looseLiterals }) => [...looseLiterals]));
  const reached = new Set<string>();
  for (const { key, domains } of usages.flatMap(({ calls }) => calls)) {
    if (domains.length === 0) loose.add(key);
    for (const domain of domains) {
      const owner = Object.hasOwn(tables[domain] ?? {}, key) ? domain : "common";
      reached.add(JSON.stringify([owner, key]));
    }
  }
  return Object.entries(tables).flatMap(([domain, table]) =>
    Object.keys(table)
      .filter((key) => !loose.has(key) && !reached.has(JSON.stringify([domain, key])))
      .map((key) => `${domain}: ${key}`),
  );
}

it("keeps every Serbian catalog key reachable in its own domain", () => {
  const mcpLabels = liveMcpToolLabels();
  const orphaned = orphanedKeys(COCKPIT_USAGE, domainTables).filter((entry) => {
    const key = entry.slice("timeline: ".length);
    return !(
      entry.startsWith("timeline: ") &&
      (mcpLabels.has(key) || DYNAMIC_WORK_NOTICE_KEYS.has(key))
    );
  });
  expect(orphaned).toEqual([]);
});

it("reports a key that only another domain translates", () => {
  const tables = { common: { Save: "" }, fleet: { Live: "", Save: "" }, grid: { Live: "" } };
  const orphaned = (code: string) => orphanedKeys([scanSource("fixture.tsx", code)], tables);

  expect(orphaned('const t = useT("fleet"); t("Live"); t("Save");')).toEqual([
    "common: Save",
    "grid: Live",
  ]);
  expect(orphaned('getT("grid")("Live"); getT("grid")(on ? "Save" : x);')).toEqual([
    "fleet: Live",
    "fleet: Save",
  ]);
  // A string that can reach a translator through a variable or a caller stays live everywhere.
  expect(orphaned('const t = useT("fleet"); t(row.label); f("Live", "Save");')).toEqual([]);
  expect(orphaned('const f = (t: Translator) => t("Live") + t("Save");')).toEqual([]);
});
