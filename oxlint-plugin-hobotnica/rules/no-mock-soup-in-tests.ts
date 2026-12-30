import { defineRule, type ESTree } from "@oxlint/plugins";

import { effectCallName, effectMemberName, hasEffectModuleImport } from "../effectImports.ts";

const PLACEHOLDER_EFFECT_CALLS = new Set(["die", "dieMessage", "succeed"]);

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Reject Effect service doubles made entirely of placeholders." },
  },
  create(context) {
    const { sourceCode } = context;
    if (
      !hasEffectModuleImport(sourceCode, "Layer") &&
      !hasEffectModuleImport(sourceCode, "Effect")
    ) {
      return {};
    }
    const placeholder = (value: ESTree.Node) => {
      if (value.type === "ArrowFunctionExpression") return classify(value.body);
      return classify(value);
    };
    const classify = (value: ESTree.Node) => {
      if (value.type === "Identifier" && /^unused/i.test(value.name)) return "unused";
      if (
        effectMemberName(sourceCode, value, "Effect", "void") === "void" ||
        effectMemberName(sourceCode, value, "Stream", "empty") === "empty"
      )
        return "noop";
      if (value.type !== "CallExpression") return;
      const operation = effectCallName(sourceCode, value, "Effect", PLACEHOLDER_EFFECT_CALLS);
      if (operation === "die" || operation === "dieMessage") return "unused";
      const [result] = value.arguments;
      if (
        operation === "succeed" &&
        (result?.type === "Literal" ||
          (result?.type === "ArrayExpression" && result.elements.length === 0) ||
          (result?.type === "ObjectExpression" && result.properties.length === 0))
      )
        return "noop";
    };
    return {
      CallExpression(node) {
        const layer = effectCallName(sourceCode, node, "Layer", "succeed");
        if (
          layer !== "succeed" &&
          effectCallName(sourceCode, node, "Effect", "provideService") !== "provideService"
        ) {
          return;
        }
        const service = node.arguments.at(-1);
        if (
          node.arguments.length < 2 ||
          service?.type !== "ObjectExpression" ||
          service.properties.length < 2
        )
          return;
        let unused = false;
        for (const property of service.properties) {
          if (property.type !== "Property") return;
          const kind = placeholder(property.value);
          if (kind === undefined) return;
          if (kind === "unused") unused = true;
        }
        if (!unused && service.properties.length < 3) return;
        context.report({
          node: service,
          message:
            "This service double has only unused or no-op methods. Use an in-memory layer, a shared testkit, or a narrower dependency.",
        });
      },
    };
  },
});
