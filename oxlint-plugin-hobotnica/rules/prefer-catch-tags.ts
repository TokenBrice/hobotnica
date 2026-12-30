import { defineRule } from "@oxlint/plugins";

import { effectMemberName } from "../effectImports.ts";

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
            (specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value) === "catchTag"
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
