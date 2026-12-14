import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WireOrchestrationV2TurnItemStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { resolveHobotnicaMcpToolLabel } from "@hobotnica/shared/hobotnicaMcpToolPresentation";
import { HISTORICAL_MCP_TOOL_NAMES, KNOWN_HOBOTNICA_TOOLS } from "@hobotnica/shared/mcpIdentity";
import { parseSync, Visitor } from "vite-plus";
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

it("covers literal translations with the domain or shared catalog", () => {
  const root = NodePath.resolve(import.meta.dirname, "..");
  const missing: string[] = [];
  const domains: Readonly<Record<string, object>> = catalog;
  for (const file of NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/u.test(file) || file.includes(".test.") || /^(?:i18n|testUtils)\//u.test(file))
      continue;
    const code = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
    if (!code.includes("t(")) continue;
    const { program } = parseSync(file, code);
    const local = new Set<object>();
    const used = new Set<string>();
    new Visitor({
      CallExpression(node) {
        const key = node.arguments[0];
        if (key?.type !== "Literal" || typeof key.value !== "string") return;
        const callee = node.callee;
        if (callee.type === "Identifier" && (callee.name === "useT" || callee.name === "getT")) {
          const table = domains[key.value];
          if (table) local.add(table);
          else missing.push(file + ": unknown domain " + key.value);
        }
        if (
          (callee.type === "Identifier" && callee.name === "t") ||
          (callee.type === "CallExpression" &&
            callee.callee.type === "Identifier" &&
            callee.callee.name === "getT")
        )
          used.add(key.value);
      },
    }).visit(program);
    // Small formatters can receive a translator from their caller.
    const tables = local.size ? [...local, catalog.common] : Object.values(domains);
    for (const key of used) {
      if (!tables.some((table) => Object.hasOwn(table, key))) missing.push(file + ": " + key);
    }
  }
  expect(missing).toEqual([]);
});

it("keeps every Serbian catalog key referenced by cockpit source or dynamic timeline generators", () => {
  const root = NodePath.resolve(import.meta.dirname, "..");
  const referencedLiterals = new Set<string>();
  for (const file of NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/u.test(file) || file.includes(".test.") || /^(?:i18n|testUtils)\//u.test(file))
      continue;
    const code = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
    const { program } = parseSync(file, code);
    new Visitor({
      Literal(node) {
        if (typeof node.value === "string") referencedLiterals.add(node.value);
      },
      TemplateElement(node) {
        if (node.value.cooked) referencedLiterals.add(node.value.cooked);
      },
    }).visit(program);
  }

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
