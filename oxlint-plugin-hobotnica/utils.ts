import type { ESTree, SourceCode, Variable } from "@oxlint/plugins";
import * as Option from "effect/Option";

type ExpressionWrapper =
  | ESTree.ChainExpression
  | ESTree.ParenthesizedExpression
  | ESTree.TSNonNullExpression
  | ESTree.TSAsExpression
  | ESTree.TSTypeAssertion
  | ESTree.TSSatisfiesExpression;

type AstNode = ESTree.Node;

const asAstNode = (node: unknown): Option.Option<AstNode> =>
  typeof node === "object" && node !== null && "type" in node && typeof node.type === "string"
    ? Option.some(node as AstNode)
    : Option.none();

export const isExpressionWrapper = (node: AstNode): node is ExpressionWrapper =>
  node.type === "ChainExpression" ||
  node.type === "ParenthesizedExpression" ||
  node.type === "TSNonNullExpression" ||
  node.type === "TSAsExpression" ||
  node.type === "TSTypeAssertion" ||
  node.type === "TSSatisfiesExpression";

export function unwrapExpression(node: unknown): Option.Option<AstNode> {
  let current = asAstNode(node);

  while (Option.isSome(current) && isExpressionWrapper(current.value)) {
    current = asAstNode(current.value.expression);
  }

  return current;
}

/** `unwrapExpression` for callers that narrow on `undefined`. */
export const unwrapNode = (node: unknown): AstNode | undefined =>
  Option.getOrUndefined(unwrapExpression(node));

/** The outermost expression that only wraps `node`, such as `node as T` or `(node)!`. */
export function outermostWrapper(node: AstNode): AstNode {
  let current = node;
  while (current.parent !== null && isExpressionWrapper(current.parent)) current = current.parent;
  return current;
}

export function getStaticStringValue(node: unknown): Option.Option<string> {
  return Option.flatMap(unwrapExpression(node), (expression) => {
    if (expression.type === "Literal" && typeof expression.value === "string") {
      return Option.some(expression.value);
    }
    if (expression.type === "TemplateLiteral" && expression.expressions.length === 0) {
      return Option.fromNullishOr(expression.quasis[0]?.value.cooked);
    }
    return Option.none();
  });
}

export function getPropertyName(node: unknown): Option.Option<string> {
  return Option.flatMap(asAstNode(node), (expression) => {
    if (expression.type === "Identifier" && typeof expression.name === "string") {
      return Option.some(expression.name);
    }
    if (expression.type === "PrivateIdentifier" && typeof expression.name === "string") {
      return Option.some(expression.name);
    }
    if (expression.type === "Literal" && typeof expression.value === "string") {
      return Option.some(expression.value);
    }
    return Option.none();
  });
}

// Static name for a member access or object/class property: rejects computed dynamic keys (`obj[k]`),
// while allowing static computed keys (`obj["foo"]`, ``obj[`foo`]``).
export function getStaticPropertyName(node: unknown): Option.Option<string> {
  return Option.flatMap(unwrapExpression(node), (expression) => {
    if (expression.type === "MemberExpression") {
      return expression.computed
        ? getStaticStringValue(expression.property)
        : getPropertyName(expression.property);
    }
    if (
      expression.type === "Property" ||
      expression.type === "MethodDefinition" ||
      expression.type === "PropertyDefinition"
    ) {
      return expression.computed
        ? getStaticStringValue(expression.key)
        : getPropertyName(expression.key);
    }
    return Option.none();
  });
}

export function isIdentifier(node: Option.Option<AstNode>, name?: string): boolean {
  if (Option.isNone(node)) return false;
  const expression = node.value;
  return (
    expression.type === "Identifier" &&
    typeof expression.name === "string" &&
    (name === undefined || expression.name === name)
  );
}

export const isTrueLiteral = (node: unknown): boolean => {
  const expression = unwrapNode(node);
  return expression?.type === "Literal" && expression.value === true;
};

/** Whether an object literal sets one of `names`, to a value matching `matches`. */
export function hasOption(
  node: unknown,
  names: ReadonlySet<string>,
  matches: (value: unknown) => boolean = () => true,
): boolean {
  const expression = unwrapNode(node);
  return (
    expression?.type === "ObjectExpression" &&
    expression.properties.some(
      (property) =>
        property.type === "Property" &&
        Option.exists(getStaticPropertyName(property), (name) => names.has(name)) &&
        matches(property.value),
    )
  );
}

/** The identifier a chain such as `it.effect.each(cases)` or `Schema.String.check(...)` starts from. */
export function chainRoot(
  node: unknown,
): (AstNode & { readonly type: "Identifier"; readonly name: string }) | undefined {
  const expression = unwrapNode(node);
  if (expression?.type === "Identifier") return expression;
  if (expression?.type === "MemberExpression") return chainRoot(expression.object);
  if (expression?.type === "CallExpression") return chainRoot(expression.callee);
  return undefined;
}

export const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

export const DETERMINISTIC_TEST_FILE_PATTERN =
  /(?:\.(?:test|spec|testkit|integration)|(?:^|[/\\])testkit[/\\].*)\.[cm]?[jt]sx?$/u;

export const TEST_RUNNER_MODULES: ReadonlySet<string> = new Set([
  "@effect/vitest",
  "vitest",
  "vite-plus/test",
]);

export const importedName = (specifier: ESTree.ImportSpecifier): string =>
  specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;

export function recordImportedAliases(
  node: ESTree.ImportDeclaration,
  modules: ReadonlySet<string>,
  canonicalNames: ReadonlySet<string>,
  aliases: Map<string, string>,
): void {
  if (node.importKind === "type") return;
  const source = getStaticStringValue(node.source);
  if (Option.isNone(source) || !modules.has(source.value)) return;
  for (const specifier of node.specifiers) {
    if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
    const imported = importedName(specifier);
    if (canonicalNames.has(imported)) aliases.set(specifier.local.name, imported);
  }
}

export function resolveTestAlias(
  name: string,
  canonicalNames: ReadonlySet<string>,
  aliases: ReadonlyMap<string, string>,
): string | undefined {
  const mapped = aliases.get(name);
  if (mapped !== undefined) return canonicalNames.has(mapped) ? mapped : undefined;
  return canonicalNames.has(name) ? name : undefined;
}

export function findVariable(
  sourceCode: SourceCode,
  identifier: ESTree.Node & { readonly name: string },
): Variable | undefined {
  let scope = sourceCode.getScope(identifier);
  while (true) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    if (scope.upper === null) return undefined;
    scope = scope.upper;
  }
}

interface ImportBinding {
  readonly specifier: AstNode;
  readonly source: string;
}

/** The import specifiers an identifier resolves to, with the module each one comes from. */
export const importBindings = (
  sourceCode: SourceCode,
  identifier: ESTree.Node & { readonly name: string },
): ReadonlyArray<ImportBinding> =>
  (findVariable(sourceCode, identifier)?.defs ?? []).flatMap((def) =>
    def.type === "ImportBinding" && def.parent?.type === "ImportDeclaration"
      ? [{ specifier: def.node, source: def.parent.source.value }]
      : [],
  );

export function isUnshadowedGlobal(
  sourceCode: SourceCode,
  identifier: ESTree.Node & { readonly name: string },
): boolean {
  const variable = findVariable(sourceCode, identifier);
  return variable === undefined || variable.defs.length === 0;
}

export type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function;

export const isFunctionExpression = (node: AstNode | undefined): node is FunctionNode =>
  node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";

export const isFunctionNode = (node: AstNode): node is FunctionNode =>
  node.type === "FunctionDeclaration" || isFunctionExpression(node);

export const isAstNode = (value: unknown): value is AstNode => Option.isSome(asAstNode(value));

// `object.property` on a plain identifier, as `[object, property]`.
export function memberName(node: unknown): Option.Option<readonly [string, string]> {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") {
    return Option.none();
  }
  const object = unwrapExpression(expression.value.object);
  const property = getStaticPropertyName(expression.value);
  if (Option.isNone(object) || object.value.type !== "Identifier" || Option.isNone(property)) {
    return Option.none();
  }
  return Option.some([object.value.name, property.value] as const);
}

export const isMember = (node: unknown, object: string, property: string): boolean =>
  Option.exists(memberName(node), ([name, key]) => name === object && key === property);

// Visits `node` and its descendants, skipping nested functions: code inside a
// callback runs on the callback's schedule, not the enclosing statement's.
export function someDescendant(node: unknown, match: (node: AstNode) => boolean): boolean {
  if (Array.isArray(node)) return node.some((child) => someDescendant(child, match));
  if (!isAstNode(node)) return false;
  if (match(node)) return true;
  if (isFunctionNode(node)) return false;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    if (someDescendant(value, match)) return true;
  }
  return false;
}

// The nearest ancestor matching `match`, unless an ancestor matching `stop` comes first.
export function findAncestor(
  node: AstNode,
  match: (node: AstNode) => boolean,
  stop: (node: AstNode) => boolean = () => false,
): AstNode | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (match(current)) return current;
    if (stop(current)) return undefined;
  }
  return undefined;
}
