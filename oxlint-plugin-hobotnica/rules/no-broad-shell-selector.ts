import { defineRule, type ESTree, type Variable } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, someDescendant, unwrapExpression } from "../utils.ts";

const unwrap = (node: unknown) => Option.getOrUndefined(unwrapExpression(node));

type Bindings = Map<ESTree.Node, readonly string[]>;

function bindPaths(
  node: ESTree.Node,
  paths: readonly string[],
  variables: readonly Variable[],
  bindings: Bindings,
) {
  if (node.type === "Identifier") {
    // Use the declaration's resolved references so nested blocks can shadow a name.
    const variable = variables.find((candidate) => candidate.name === node.name);
    for (const reference of variable?.references ?? []) bindings.set(reference.identifier, paths);
  }
  if (node.type !== "ObjectPattern") return;
  for (const property of node.properties) {
    if (property.type !== "Property" || (property.computed && property.key.type !== "Literal"))
      continue;
    const name = Option.getOrUndefined(getPropertyName(property.key));
    if (name)
      bindPaths(
        property.value,
        paths.map((path) => path + "." + name),
        variables,
        bindings,
      );
  }
}

function valuesOf(node: unknown): ESTree.Node[] {
  const expression = unwrap(node);
  switch (expression?.type) {
    case "ConditionalExpression":
      return [...valuesOf(expression.consequent), ...valuesOf(expression.alternate)];
    case "LogicalExpression":
      // Both shell objects are truthy, so the left operand of && is only a guard.
      return expression.operator === "&&"
        ? valuesOf(expression.right)
        : [...valuesOf(expression.left), ...valuesOf(expression.right)];
    default:
      return expression ? [expression] : [];
  }
}

function pathsOf(expression: ESTree.Node, bindings: Bindings): readonly string[] {
  if (expression.type === "Identifier") return bindings.get(expression) ?? [];
  if (expression.type !== "MemberExpression") return [];
  if (expression.computed && expression.property.type !== "Literal") return [];
  const name = Option.getOrUndefined(getPropertyName(expression.property));
  if (!name) return [];
  return valuesOf(expression.object).flatMap((base) =>
    pathsOf(base, bindings).map((path) => path + "." + name),
  );
}

function returnsShell(node: unknown, bindings: Bindings): boolean {
  return valuesOf(node).some((expression) => {
    switch (expression.type) {
      case "ObjectExpression":
        return expression.properties.some((property) =>
          returnsShell(
            property.type === "SpreadElement" ? property.argument : property.value,
            bindings,
          ),
        );
      case "ArrayExpression":
        return expression.elements.some((item) => returnsShell(item, bindings));
      default:
        return pathsOf(expression, bindings).some(
          (path) => path === ".shell" || path === ".shell.threadsById",
        );
    }
  });
}

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep cockpit subscriptions scoped to the fields a component renders." },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!isIdentifier(unwrapExpression(node.callee), "useCockpitStore")) return;
        let selector = unwrap(node.arguments[0]);
        if (
          selector?.type === "CallExpression" &&
          isIdentifier(unwrapExpression(selector.callee), "useShallow")
        ) {
          selector = unwrap(selector.arguments[0]);
        }
        if (selector?.type !== "ArrowFunctionExpression" && selector?.type !== "FunctionExpression")
          return;
        const parameter = selector.params[0];
        if (!parameter || !selector.body) return;
        const bindings: Bindings = new Map();
        bindPaths(parameter, [""], context.sourceCode.getDeclaredVariables(selector), bindings);
        const checkStatement = (child: ESTree.Node) => {
          if (child.type === "ReturnStatement") return returnsShell(child.argument, bindings);
          if (child.type !== "VariableDeclaration" || child.kind !== "const") return false;
          for (const declaration of child.declarations) {
            const paths = new Set(
              valuesOf(declaration.init).flatMap((value) => pathsOf(value, bindings)),
            );
            if (paths.size === 0) continue;
            const variables = context.sourceCode.getDeclaredVariables(declaration);
            bindPaths(declaration.id, [...paths], variables, bindings);
          }
          return false;
        };
        const broad =
          selector.body.type === "BlockStatement"
            ? someDescendant(selector.body, checkStatement)
            : returnsShell(selector.body, bindings);
        if (broad)
          context.report({
            node,
            message:
              "Selecting the whole shell or threadsById re-renders this component on unrelated thread updates. Select individual fields, a derived value, or useFleetChildShells instead.",
          });
      },
    };
  },
});
