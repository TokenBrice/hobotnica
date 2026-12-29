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
  /** Every string in the file, so keys reached through a variable such as `t(cmd.source)` stay live. */
  readonly literals: ReadonlySet<string>;
  /** Every domain the file opens with `useT` or `getT`. */
  readonly domains: ReadonlySet<string>;
  readonly calls: ReadonlyArray<{
    readonly key: string;
    /** Domains the translator may use; empty when only a caller knows it. */
    readonly domains: ReadonlyArray<string>;
  }>;
}

/** The keys a translator argument can evaluate to, as far as the source spells them out. */
function literalKeys(node: ESTree.Node | undefined): ReadonlyArray<string> {
  switch (node?.type) {
    case "Literal":
      return typeof node.value === "string" ? [node.value] : [];
    case "TemplateLiteral":
      return node.expressions.length === 0 ? [node.quasis[0]?.value.cooked ?? ""] : [];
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
  return literalKeys(node.arguments[0])[0];
}

function scanSource(file: string, code: string): SourceUsage {
  const literals = new Set<string>();
  const localDomains = new Set<string>();
  const bindings = new Map<string, Set<string>>();
  const callerSupplied = new Set<string>();
  const pending: Array<{ translator: string | null; domain: string | undefined; key: string }> = [];
  const bind = (name: string, domain: string) =>
    bindings.set(name, (bindings.get(name) ?? new Set()).add(domain));
  const visitParameters = (node: { readonly params: ReadonlyArray<ESTree.Node> }) => {
    for (const param of node.params) {
      if (param.type === "Identifier") callerSupplied.add(param.name);
      if (param.type !== "ObjectPattern") continue;
      for (const property of param.properties) {
        if (property.type === "Property" && property.value.type === "Identifier") {
          callerSupplied.add(property.value.name);
        }
      }
    }
  };
  new Visitor({
    Literal(node) {
      if (typeof node.value === "string") literals.add(node.value);
    },
    TemplateElement(node) {
      if (node.value.cooked) literals.add(node.value.cooked);
    },
    FunctionDeclaration: visitParameters,
    FunctionExpression: visitParameters,
    ArrowFunctionExpression: visitParameters,
    VariableDeclarator(node) {
      const domain = translatorDomain(node.init);
      if (domain !== undefined && node.id.type === "Identifier") bind(node.id.name, domain);
    },
    AssignmentPattern(node) {
      const domain = translatorDomain(node.right);
      if (domain !== undefined && node.left.type === "Identifier") bind(node.left.name, domain);
    },
    CallExpression(node) {
      const own = translatorDomain(node);
      if (own !== undefined) localDomains.add(own);
      const domain = translatorDomain(node.callee);
      const translator = node.callee.type === "Identifier" ? node.callee.name : null;
      if (domain === undefined && translator === null) return;
      for (const key of literalKeys(node.arguments[0])) pending.push({ translator, domain, key });
    },
  }).visit(parseSync(file, code).program);

  const calls = pending.flatMap(({ translator, domain, key }) => {
    if (domain !== undefined) return [{ key, domains: [domain] }];
    if (translator === null) return [];
    const bound = bindings.get(translator);
    if (bound === undefined && translator !== "t") return [];
    // One name can mean several translators in a file; then any domain the file uses may apply.
    const exact = bound?.size === 1 && !callerSupplied.has(translator);
    return [{ key, domains: [...(exact ? bound : localDomains)] }];
  });
  return { file, literals, domains: localDomains, calls };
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
});

it("keeps every Serbian catalog key referenced by cockpit source or dynamic timeline generators", () => {
  const referencedLiterals = new Set(COCKPIT_USAGE.flatMap(({ literals }) => [...literals]));
  const mcpLabels = liveMcpToolLabels();
  const orphaned: string[] = [];
  for (const [domain, table] of Object.entries(catalog)) {
    for (const key of Object.keys(table)) {
      if (referencedLiterals.has(key)) continue;
      if (domain === "timeline" && (mcpLabels.has(key) || DYNAMIC_WORK_NOTICE_KEYS.has(key))) {
        continue;
      }
      orphaned.push(`${domain}: ${key}`);
    }
  }
  expect(orphaned).toEqual([]);
});
