import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, someDescendant, unwrapExpression } from "../utils.ts";

const unwrap = (node: unknown) => Option.getOrUndefined(unwrapExpression(node));

// Track the two paths through parameter destructuring and static property reads.
// Accessing a specific thread, or passing the map to a derived selector, is fine.
function bindPaths(node: ESTree.Node, path: string, bindings: Map<string, string>) {
  if (node.type === "Identifier") bindings.set(node.name, path);
  if (node.type !== "ObjectPattern") return;
  for (const property of node.properties) {
    if (property.type !== "Property") continue;
    const name = Option.getOrUndefined(getPropertyName(property.key));
    if (name) bindPaths(property.value, path + "." + name, bindings);
  }
}

function pathOf(node: unknown, bindings: ReadonlyMap<string, string>): string | undefined {
  const expression = unwrap(node);
  if (expression?.type === "Identifier") return bindings.get(expression.name);
  if (expression?.type !== "MemberExpression") return undefined;
  if (expression.computed && expression.property.type !== "Literal") return undefined;
  const base = pathOf(expression.object, bindings);
  const name = Option.getOrUndefined(getPropertyName(expression.property));
  return base !== undefined && name ? base + "." + name : undefined;
}

function returnsShell(node: unknown, bindings: ReadonlyMap<string, string>): boolean {
  const expression = unwrap(node);
  switch (expression?.type) {
    case "ConditionalExpression":
      return (
        returnsShell(expression.consequent, bindings) ||
        returnsShell(expression.alternate, bindings)
      );
    case "ObjectExpression":
      return expression.properties.some((property) =>
        returnsShell(
          property.type === "SpreadElement" ? property.argument : property.value,
          bindings,
        ),
      );
    case "ArrayExpression":
      return expression.elements.some((item) => returnsShell(item, bindings));
    default: {
      const path = pathOf(expression, bindings);
      return path === ".shell" || path === ".shell.threadsById";
    }
  }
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
        if (!parameter) return;
        const bindings = new Map<string, string>();
        bindPaths(parameter, "", bindings);
        if (!selector.body) return;
        const broad =
          selector.body.type === "BlockStatement"
            ? someDescendant(
                selector.body,
                (child) =>
                  child.type === "ReturnStatement" && returnsShell(child.argument, bindings),
              )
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
