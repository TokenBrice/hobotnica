import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseSync } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";

const root = NodePath.resolve(import.meta.dirname, "..");

type PackageExports = Readonly<Record<string, string | { readonly import?: string }>>;
interface WorkspacePackage {
  readonly directory: string;
  readonly exports: PackageExports;
}

/** Specifiers whose module is evaluated when this file loads. Dynamic `import()` is not one. */
function staticRuntimeSpecifiers(file: string, source: string): ReadonlyArray<string> {
  const { errors, module } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} does not parse: ${errors[0]!.message}`);
  const specifiers = new Set<string>();
  for (const { entries, moduleRequest } of module.staticImports) {
    if (entries.length === 0 || entries.some(({ isType }) => !isType)) {
      specifiers.add(moduleRequest.value);
    }
  }
  for (const { entries } of module.staticExports) {
    for (const { isType, moduleRequest } of entries) {
      if (!isType && moduleRequest !== null) specifiers.add(moduleRequest.value);
    }
  }
  return [...specifiers];
}

/** The repo path a specifier names, or undefined for an external package or an asset. */
function resolveSpecifier(
  importer: string,
  specifier: string,
  exists: (file: string) => boolean,
  packages: ReadonlyMap<string, WorkspacePackage>,
): string | undefined {
  const request = specifier.split("?")[0]!;
  let target: string;
  if (request.startsWith(".")) {
    target = NodePath.posix.join(NodePath.posix.dirname(importer), request);
  } else {
    const segments = request.split("/");
    const name = segments.slice(0, request.startsWith("@") ? 2 : 1).join("/");
    const workspacePackage = packages.get(name);
    if (workspacePackage === undefined) return undefined;
    const subpath = `.${request.slice(name.length)}`;
    const entry = workspacePackage.exports[subpath];
    const exported = typeof entry === "string" ? entry : entry?.import;
    if (exported === undefined) {
      throw new Error(`${importer}: ${name} does not export ${subpath}`);
    }
    target = NodePath.posix.join(workspacePackage.directory, exported);
  }
  const candidates = [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`];
  const resolved = candidates.find((candidate) => /\.tsx?$/.test(candidate) && exists(candidate));
  // An edge dropped here could hide a cycle, so only assets may stay unresolved.
  if (resolved === undefined && !/\.(?:css|json|md|mjs|js|svg|wasm)$/.test(target)) {
    throw new Error(`${importer}: cannot resolve ${specifier}`);
  }
  return resolved;
}

/** Tarjan's algorithm; returns components of two or more files, and files importing themselves. */
function cyclicComponents(
  graph: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<ReadonlyArray<string>> {
  const indexes = new Map<string, number>();
  const stack: Array<string> = [];
  const onStack = new Set<string>();
  const components: Array<ReadonlyArray<string>> = [];
  const visit = (node: string): number => {
    const index = indexes.size;
    let lowLink = index;
    indexes.set(node, index);
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node) ?? []) {
      if (!indexes.has(next)) lowLink = Math.min(lowLink, visit(next));
      else if (onStack.has(next)) lowLink = Math.min(lowLink, indexes.get(next)!);
    }
    if (lowLink === index) {
      const component = stack.splice(stack.indexOf(node));
      for (const member of component) onStack.delete(member);
      if (component.length > 1 || graph.get(node)?.includes(node)) {
        components.push(component.toSorted());
      }
    }
    return lowLink;
  };
  for (const node of graph.keys()) if (!indexes.has(node)) visit(node);
  return components;
}

function runtimeCycles(input: {
  readonly sources: ReadonlyMap<string, string>;
  readonly packages: ReadonlyMap<string, WorkspacePackage>;
  /** Files outside `sources` that an import may still name. */
  readonly exists?: (file: string) => boolean;
}): ReadonlyArray<ReadonlyArray<string>> {
  const { sources, packages } = input;
  const exists = (file: string) => sources.has(file) || input.exists?.(file) === true;
  const graph = new Map(
    [...sources].map(([file, source]) => [
      file,
      staticRuntimeSpecifiers(file, source).flatMap((specifier) => {
        const target = resolveSpecifier(file, specifier, exists, packages);
        return target !== undefined && sources.has(target) ? [target] : [];
      }),
    ]),
  );
  return cyclicComponents(graph);
}

function readRepository() {
  // Untracked files count too, so a new module is checked before it is staged.
  const files = NodeChildProcess.execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter((file) => file !== "" && NodeFS.existsSync(NodePath.join(root, file)));
  const read = (file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");
  const present = new Set(files);
  const packages = new Map<string, WorkspacePackage>();
  for (const file of files.filter((path) =>
    /^(?:apps|packages)\/[^/]+\/package\.json$/.test(path),
  )) {
    const manifest: { name: string; exports?: PackageExports } = JSON.parse(read(file));
    packages.set(manifest.name, {
      directory: NodePath.posix.dirname(file),
      exports: manifest.exports ?? {},
    });
  }
  const sources = new Map(
    files
      .filter(
        (file) =>
          /^(?:apps|packages)\/.*\.tsx?$/.test(file) &&
          !/\.(?:test|spec|testkit)\.|_generated/.test(file),
      )
      .map((file) => [file, read(file)]),
  );
  return { sources, packages, exists: (file: string) => present.has(file) };
}

const synthetic = (
  sources: Readonly<Record<string, string>>,
  packages: ReadonlyMap<string, WorkspacePackage> = new Map(),
) => runtimeCycles({ sources: new Map(Object.entries(sources)), packages });

describe("static runtime import cycles", () => {
  it("finds none between production modules", () => {
    const repository = readRepository();
    expect(repository.sources.size).toBeGreaterThan(1_000);
    expect(runtimeCycles(repository)).toEqual([]);
  });

  it("reports a cycle through imports, re-exports and side-effect imports", () => {
    expect(
      synthetic({
        "apps/x/a.ts": 'import { b } from "./b.ts"; export const a = () => b;',
        "apps/x/b.ts": 'export * from "./nested/c.tsx";',
        "apps/x/nested/c.tsx": 'import "../a.ts"; export const b = 1;',
        "apps/x/entry.ts": 'import { a } from "./a.ts"; a();',
      }),
    ).toEqual([["apps/x/a.ts", "apps/x/b.ts", "apps/x/nested/c.tsx"]]);
  });

  it("reports a cycle that crosses a workspace package", () => {
    expect(
      synthetic(
        {
          "apps/x/a.ts": 'import { b } from "@hobotnica/b/sub"; export const a = b;',
          "packages/b/src/sub.ts": 'export { a as b } from "../../../apps/x/a.ts";',
        },
        new Map([
          [
            "@hobotnica/b",
            { directory: "packages/b", exports: { "./sub": { import: "./src/sub.ts" } } },
          ],
        ]),
      ),
    ).toEqual([["apps/x/a.ts", "packages/b/src/sub.ts"]]);
  });

  it.each([
    'import type { A } from "./a.ts";',
    'import { type A } from "./a.ts";',
    'export type { A } from "./a.ts";',
    'export { type A } from "./a.ts";',
    'export const load = () => import("./a.ts");',
  ])("ignores an edge that is not a static runtime import: %s", (edge) => {
    expect(
      synthetic({ "apps/x/a.ts": 'import "./b.ts"; export type A = 1;', "apps/x/b.ts": edge }),
    ).toEqual([]);
  });

  it("counts an import that mixes type and value specifiers", () => {
    expect(
      synthetic({
        "apps/x/a.ts": 'import "./b.ts"; export type A = 1; export const a = 1;',
        "apps/x/b.ts": 'import { type A, a } from "./a.ts"; export const b: A = a;',
      }),
    ).toEqual([["apps/x/a.ts", "apps/x/b.ts"]]);
  });

  it("fails on an unresolved module instead of dropping its edge", () => {
    expect(() => synthetic({ "apps/x/a.ts": 'import "./missing.ts";' })).toThrow(
      "cannot resolve ./missing.ts",
    );
  });
});
