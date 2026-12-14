import * as NodePath from "node:path";
import ts from "typescript-legacy";
import { describe, expect, it } from "vite-plus/test";

import { renderCockpitWireTypes, staleDiff } from "./generate-cockpit-wire-types.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const render = (source: string) => renderCockpitWireTypes(root, source);

// Type-checks generated declarations plus `extra` in memory, the way the cockpit loads them.
const diagnostics = (code: string, extra = "") => {
  const fileName = NodePath.join(root, "__generated_fixture__.ts");
  const text = `${code}\n${extra}\n`;
  const options: ts.CompilerOptions = {
    strict: true,
    exactOptionalPropertyTypes: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    lib: ["lib.es2022.d.ts"],
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  host.getSourceFile = (name, version, ...rest) =>
    name === fileName
      ? ts.createSourceFile(name, text, version)
      : getSourceFile(name, version, ...rest);
  host.fileExists = (name) => name === fileName || fileExists(name);
  host.readFile = (name) => (name === fileName ? text : readFile(name));
  const program = ts.createProgram([fileName], options, host);
  return ts
    .getPreEmitDiagnostics(program)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
};

describe("generate-cockpit-wire-types", () => {
  it("shows a stale file as one capped unified hunk with context", () => {
    const committed = Array.from({ length: 20 }, (_, index) => `line ${index}`);
    const generated = committed.toSpliced(10, 1, "line 10 changed", "line 10b");
    expect(staleDiff(committed.join("\n"), generated.join("\n"), "gen.ts")).toBe(
      [
        "--- gen.ts (committed)",
        "+++ gen.ts (generated)",
        "@@ -8,7 +8,8 @@",
        " line 7",
        " line 8",
        " line 9",
        "-line 10",
        "+line 10 changed",
        "+line 10b",
        " line 11",
        " line 12",
        " line 13",
      ].join("\n"),
    );

    const rewritten = staleDiff(
      committed.join("\n"),
      committed.map((line) => `${line}!`).join("\n"),
      "gen.ts",
      5,
    );
    expect(rewritten.split("\n").slice(3)).toEqual([
      "-line 0",
      "-line 1",
      "-line 2",
      "-line 3",
      "-line 4",
      "... 35 more diff lines",
    ]);
  });

  it("emits optional tuple elements as valid TypeScript that accepts a shorter tuple", () => {
    const code = render(
      [
        "export type WireOptional = [value?: string];",
        "export type WireOptionalUnion = readonly [label: string, value?: string | number];",
      ].join("\n"),
    );
    expect(code).toContain("export type WireOptional = [string?];");
    expect(code).toContain(
      "export type WireOptionalUnion = readonly [string, (number | string)?];",
    );
    expect(
      diagnostics(
        code,
        [
          "export const none: WireOptional = [];",
          "export const one: WireOptional = ['a'];",
          "export const label: WireOptionalUnion = ['a'];",
          "export const both: WireOptionalUnion = ['a', 1];",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("keeps the required leading element of nonempty tuples", () => {
    const code = render("export type WireNonEmpty = readonly [string, ...string[]];");
    expect(code).toContain("export type WireNonEmpty = readonly [string, ...Array<string>];");
    expect(diagnostics(code, "export const some: WireNonEmpty = ['a', 'b'];")).toEqual([]);
    expect(diagnostics(code, "export const none: WireNonEmpty = [];")).toHaveLength(1);
  });

  it("prints named recursive aliases by name", () => {
    const code = render(
      "export type WireNode = { readonly id: string; readonly children: ReadonlyArray<WireNode> };",
    );
    expect(code).toContain("readonly children: ReadonlyArray<WireNode>;");
    expect(diagnostics(code)).toEqual([]);
  });

  it.each([
    {
      label: "an any leaf",
      source: "export type WireAny = { readonly value: any };",
      error: /^Unsupported type at WireAny\.value: any$/,
    },
    {
      label: "a generic alias",
      source: "export type WireGeneric<T> = { readonly value: T };",
      error: /^WireGeneric has type parameters/,
    },
    {
      label: "unnamed recursion",
      source: [
        "type Node = { readonly id: string; readonly children: ReadonlyArray<Node> };",
        "export type WireTree = { readonly root: Node };",
      ].join("\n"),
      error: /^Recursive type at WireTree\.root\.children\.\[\] needs its own Wire\* alias/,
    },
    {
      label: "an override that names no alias",
      source: [
        "export type WireA = { readonly a: string };",
        "export type CockpitWireOverrides = { readonly WireMissing: { readonly a: string } };",
      ].join("\n"),
      error: /^CockpitWireOverrides\.WireMissing does not name a Wire\* alias\.$/,
    },
    {
      label: "an override that matches its alias",
      source: [
        "export type WireA = { readonly a: string };",
        "export type CockpitWireOverrides = { readonly WireA: { readonly a: string } };",
      ].join("\n"),
      error: /^CockpitWireOverrides\.WireA matches its alias; drop the override\.$/,
    },
  ])("fails closed on $label", ({ source, error }) => {
    expect(() => render(source)).toThrow(error);
  });

  it("prints an override's alias wherever the shape it loosens occurs", () => {
    const code = render(
      [
        "type Strict = { readonly a: string };",
        "export type WireLoose = { readonly a: string; readonly [key: string]: unknown };",
        "export type WireHolder = { readonly value: Strict };",
        "export type CockpitWireOverrides = { readonly WireLoose: Strict };",
      ].join("\n"),
    );
    expect(code).toMatch(/export interface WireHolder \{\s*readonly value: WireLoose;\s*\}/);
  });
});
