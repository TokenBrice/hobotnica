import type { ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

type ExpressionWrapper =
  | ESTree.ChainExpression
  | ESTree.ParenthesizedExpression
  | ESTree.TSNonNullExpression
  | ESTree.TSAsExpression
  | ESTree.TSTypeAssertion;

type AstNode = ESTree.Node;

const asAstNode = (node: unknown): Option.Option<AstNode> =>
  typeof node === "object" && node !== null && "type" in node && typeof node.type === "string"
    ? Option.some(node as AstNode)
    : Option.none();

const isExpressionWrapper = (node: AstNode): node is ExpressionWrapper =>
  node.type === "ChainExpression" ||
  node.type === "ParenthesizedExpression" ||
  node.type === "TSNonNullExpression" ||
  node.type === "TSAsExpression" ||
  node.type === "TSTypeAssertion";

export function unwrapExpression(node: unknown): Option.Option<AstNode> {
  let current = asAstNode(node);

  while (Option.isSome(current) && isExpressionWrapper(current.value)) {
    current = asAstNode(current.value.expression);
  }

  return current;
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

export function isIdentifier(node: Option.Option<AstNode>, name?: string): boolean {
  if (Option.isNone(node)) return false;
  const expression = node.value;
  return (
    expression.type === "Identifier" &&
    typeof expression.name === "string" &&
    (name === undefined || expression.name === name)
  );
}

export const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

export const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);

export const isFunctionNode = (node: AstNode): boolean => FUNCTION_TYPES.has(node.type);

export const isAstNode = (value: unknown): value is AstNode => Option.isSome(asAstNode(value));

// `object.property` on a plain identifier, as `[object, property]`.
export function memberName(node: unknown): Option.Option<readonly [string, string]> {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") {
    return Option.none();
  }
  const object = unwrapExpression(expression.value.object);
  const property = getPropertyName(expression.value.property);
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
