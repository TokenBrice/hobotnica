import type { ESTree, SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  getStaticPropertyName,
  importBindings,
  importedName,
  outermostWrapper,
  unwrapNode,
} from "./utils.ts";

export type ExpectedMember = string | ReadonlySet<string>;

interface DirectEffectMember {
  readonly module: string;
  readonly member: string;
}

interface EffectFileImports {
  readonly hasAny: boolean;
  readonly modules: ReadonlySet<string>;
  readonly modulesByLocal: ReadonlyMap<string, string>;
  readonly membersByLocal: ReadonlyMap<string, DirectEffectMember>;
}

const EMPTY_IMPORTS: EffectFileImports = {
  hasAny: false,
  modules: new Set(),
  modulesByLocal: new Map(),
  membersByLocal: new Map(),
};

const isEffectSource = (source: string): boolean =>
  source === "effect" || source.startsWith("effect/");

const lastSegment = (source: string): string => source.slice(source.lastIndexOf("/") + 1);

const importsCache = new WeakMap<SourceCode, EffectFileImports>();

/** Scans top-level Effect imports once per file so non-Effect files skip `getScope()`. */
function getEffectFileImports(sourceCode: SourceCode): EffectFileImports {
  const cached = importsCache.get(sourceCode);
  if (cached !== undefined) return cached;

  if (!sourceCode.text.includes("effect")) {
    importsCache.set(sourceCode, EMPTY_IMPORTS);
    return EMPTY_IMPORTS;
  }

  const modules = new Set<string>();
  const modulesByLocal = new Map<string, string>();
  const membersByLocal = new Map<string, DirectEffectMember>();

  for (const statement of sourceCode.ast.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const source = statement.source.value;
    if (!isEffectSource(source)) continue;
    const subpathModule = source === "effect" ? undefined : lastSegment(source);

    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportNamespaceSpecifier") {
        if (subpathModule !== undefined) {
          modules.add(subpathModule);
          modulesByLocal.set(specifier.local.name, subpathModule);
        }
      } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
        const imported = importedName(specifier);
        modules.add(imported);
        modulesByLocal.set(specifier.local.name, imported);
        if (subpathModule !== undefined) {
          modules.add(subpathModule);
          membersByLocal.set(specifier.local.name, { module: subpathModule, member: imported });
        }
      }
    }
  }

  const summary: EffectFileImports =
    modules.size === 0 ? EMPTY_IMPORTS : { hasAny: true, modules, modulesByLocal, membersByLocal };
  importsCache.set(sourceCode, summary);
  return summary;
}

/** True when this file has at least one value import from `effect` matching `module`. */
export function hasEffectModuleImport(sourceCode: SourceCode, module: string): boolean {
  const imports = getEffectFileImports(sourceCode);
  return imports.hasAny && imports.modules.has(module);
}

const matchesExpected = (name: string, expected?: ExpectedMember): boolean =>
  expected === undefined
    ? true
    : typeof expected === "string"
      ? name === expected
      : expected.has(name);

/** The Effect module an identifier was imported as, such as "Effect" for `import * as Effect from "effect/Effect"`. */
const importedEffectModule = (
  sourceCode: SourceCode,
  identifier: ESTree.Node & { readonly name: string },
): string | undefined =>
  importBindings(sourceCode, identifier)
    .filter(({ source }) => isEffectSource(source))
    .map(({ specifier, source }) => {
      if (specifier.type === "ImportNamespaceSpecifier") return lastSegment(source);
      return specifier.type === "ImportSpecifier" ? importedName(specifier) : undefined;
    })
    .find((name) => name !== undefined);

/** The Effect member an identifier was imported directly as, such as `import { gen } from "effect/Effect"`. */
const importedEffectMember = (
  sourceCode: SourceCode,
  identifier: ESTree.Node & { readonly name: string },
  module: string,
): string | undefined =>
  importBindings(sourceCode, identifier)
    .filter(({ source }) => source.startsWith("effect/") && lastSegment(source) === module)
    .map(({ specifier }) =>
      specifier.type === "ImportSpecifier" ? importedName(specifier) : undefined,
    )
    .find((name) => name !== undefined);

/**
 * The member name of `Module.member` (or direct `import { member } from "effect/Module"`),
 * when the binding resolves to that Effect module. Pass `expectedMember` to bail out on the
 * static property name before touching scope analysis.
 */
export function effectMemberName(
  sourceCode: SourceCode,
  node: ESTree.Node,
  module: string,
  expectedMember?: ExpectedMember,
): string | undefined {
  const expression = unwrapNode(node);
  if (expression === undefined) return undefined;

  if (expression.type === "MemberExpression") {
    if (expression.object.type !== "Identifier") return undefined;
    const property = Option.getOrUndefined(getStaticPropertyName(expression));
    if (property === undefined || !matchesExpected(property, expectedMember)) return undefined;

    const imports = getEffectFileImports(sourceCode);
    if (!imports.hasAny || imports.modulesByLocal.get(expression.object.name) !== module) {
      return undefined;
    }
    return importedEffectModule(sourceCode, expression.object) === module ? property : undefined;
  }

  if (expression.type === "Identifier") {
    const imports = getEffectFileImports(sourceCode);
    if (!imports.hasAny) return undefined;
    const direct = imports.membersByLocal.get(expression.name);
    if (
      direct === undefined ||
      direct.module !== module ||
      !matchesExpected(direct.member, expectedMember)
    ) {
      return undefined;
    }
    return importedEffectMember(sourceCode, expression, module);
  }

  return undefined;
}

/** The member name of a `Module.member(...)` (or direct imported `member(...)`) call. */
export function effectCallName(
  sourceCode: SourceCode,
  node: ESTree.Node,
  module: string,
  expectedMember?: ExpectedMember,
): string | undefined {
  const expression = unwrapNode(node);
  return expression?.type === "CallExpression"
    ? effectMemberName(sourceCode, expression.callee, module, expectedMember)
    : undefined;
}

/** A `value.pipe(...)` call, or a call of the `pipe` function imported from Effect under any name. */
export const isPipeCall = (sourceCode: SourceCode, node: ESTree.Node | null): boolean => {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrapNode(node.callee);
  if (callee === undefined) return false;
  return (
    (callee.type === "Identifier" &&
      getEffectFileImports(sourceCode).modulesByLocal.get(callee.name) === "pipe" &&
      importedEffectModule(sourceCode, callee) === "pipe") ||
    (callee.type === "MemberExpression" &&
      Option.getOrUndefined(getStaticPropertyName(callee)) === "pipe")
  );
};

/** The step directly before `step` in the `.pipe(...)` or `pipe(...)` call it is an argument of. */
export function previousPipeStep(
  sourceCode: SourceCode,
  step: ESTree.Node,
): ESTree.Node | undefined {
  const current = outermostWrapper(step);
  const pipe = current.parent;
  if (pipe?.type !== "CallExpression" || !isPipeCall(sourceCode, pipe)) return undefined;
  const index = pipe.arguments.findIndex((argument) => argument === current);
  if (index > 0) return pipe.arguments[index - 1];
  if (index === 0) {
    const callee = unwrapNode(pipe.callee);
    if (callee?.type === "MemberExpression") {
      const receiver = unwrapNode(callee.object);
      if (receiver !== undefined) {
        if (receiver.type === "CallExpression" && isPipeCall(sourceCode, receiver)) {
          return receiver.arguments.at(-1);
        }
        return receiver;
      }
    }
  }
  return undefined;
}

/**
 * The steps that run after `node`, walking chained `.pipe(...).pipe(...)` and `pipe(...)` calls,
 * plus an enclosing data-first or curried data-last call such as `Effect.timeout(expr, ...)`.
 */
export function laterPipeSteps(
  sourceCode: SourceCode,
  node: ESTree.Node,
): ReadonlyArray<ESTree.Node> {
  const steps: Array<ESTree.Node> = [];
  let current: ESTree.Node = node;

  while (true) {
    current = outermostWrapper(current);
    const parent = current.parent;
    if (parent === null) break;

    if (parent.type === "CallExpression") {
      if (isPipeCall(sourceCode, parent)) {
        const index = parent.arguments.findIndex((argument) => argument === current);
        if (index >= 0) {
          steps.push(...parent.arguments.slice(index + 1));
          current = parent;
          continue;
        }
        break;
      }
      if (parent.arguments[0] === current) {
        steps.push(parent);
        const callee = unwrapNode(parent.callee);
        if (callee?.type === "CallExpression") steps.push(callee);
      }
      break;
    }

    if (
      parent.type === "MemberExpression" &&
      parent.object === current &&
      parent.parent?.type === "CallExpression" &&
      isPipeCall(sourceCode, parent.parent)
    ) {
      steps.push(...parent.parent.arguments);
      current = parent.parent;
      continue;
    }

    break;
  }

  return steps;
}
