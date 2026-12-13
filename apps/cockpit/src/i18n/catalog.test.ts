// @effect-diagnostics nodeBuiltinImport:off - audit the cockpit's authored interface strings at test time.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseSync, Visitor } from "vite-plus";
import { expect, it } from "vite-plus/test";
import catalog from "./serbian.ts";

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
