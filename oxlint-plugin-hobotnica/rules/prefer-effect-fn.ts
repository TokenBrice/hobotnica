import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { effectCallName, hasEffectModuleImport } from "../effectImports.ts";
import { getStaticPropertyName } from "../utils.ts";

const CALLBACK_METHODS = new Set(["catchTags", "match", "matchEffect", "matchCauseEffect"]);

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Use Effect.fn for reusable generator-based Effect functions.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    if (!hasEffectModuleImport(sourceCode, "Effect") || !sourceCode.text.includes("gen")) {
      return {};
    }

    const isGeneratorCall = (expression: ESTree.Expression): boolean => {
      if (expression.type !== "CallExpression") return false;
      if (effectCallName(sourceCode, expression, "Effect", "gen") === "gen") return true;
      const callee = expression.callee;
      if (
        callee.type === "MemberExpression" &&
        Option.getOrUndefined(getStaticPropertyName(callee)) === "pipe"
      ) {
        return isGeneratorCall(callee.object);
      }
      return false;
    };

    const check = (node: ESTree.ArrowFunctionExpression | ESTree.Function) => {
      if (node.async || node.generator) return;
      const parent = node.parent;
      if (node.type !== "FunctionDeclaration") {
        if (parent.type === "MethodDefinition") {
          if (parent.kind !== "method") return;
        } else if (parent.type === "Property") {
          if (parent.kind !== "init") return;
          const name = Option.getOrUndefined(getStaticPropertyName(parent));
          const call = parent.parent.parent;
          if (call?.type === "CallExpression") {
            let callee = call.callee;
            while (callee.type === "CallExpression") callee = callee.callee;
            const calleeMethod =
              callee.type === "MemberExpression"
                ? Option.getOrUndefined(getStaticPropertyName(callee))
                : undefined;
            if (
              calleeMethod !== undefined &&
              (CALLBACK_METHODS.has(calleeMethod) ||
                (name === "defaultValue" && calleeMethod === "Reference"))
            ) {
              return;
            }
          }
        } else if (parent.type !== "VariableDeclarator" && parent.type !== "PropertyDefinition") {
          return;
        }
      }
      const body = node.body;
      if (body === null) return;
      let expression: ESTree.Expression | null;
      if (body.type === "BlockStatement") {
        if (body.body.length !== 1 || body.body[0]?.type !== "ReturnStatement") return;
        expression = body.body[0].argument;
      } else {
        expression = body;
      }
      if (expression === null || !isGeneratorCall(expression)) return;
      context.report({
        node,
        message:
          'Use Effect.fn("Service.operation") for reusable Effect functions. Reserve Effect.fnUntraced for documented hot paths or an existing span; keep Effect.gen for inline programs.',
      });
    };

    return {
      ArrowFunctionExpression: check,
      FunctionExpression: check,
      FunctionDeclaration: check,
    };
  },
});
