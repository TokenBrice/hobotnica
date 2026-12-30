import { defineRule } from "@oxlint/plugins";

import { effectMemberName } from "../effectImports.ts";
import { importedName } from "../utils.ts";

const MESSAGE = "Catch known tags with `Effect.catchTags({ Tag: handler })`, even for one tag.";

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Require `Effect.catchTags` over `Effect.catchTag`.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    if (!sourceCode.text.includes("catchTag")) return {};

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type" || node.source.value !== "effect/Effect") return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            specifier.importKind !== "type" &&
            importedName(specifier) === "catchTag"
          ) {
            context.report({ node: specifier, message: MESSAGE });
          }
        }
      },
      MemberExpression(node) {
        if (effectMemberName(sourceCode, node, "Effect", "catchTag") === "catchTag") {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
