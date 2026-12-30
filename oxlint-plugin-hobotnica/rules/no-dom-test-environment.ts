import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getStaticStringValue } from "../utils.ts";

const DOM_ENVIRONMENT_PACKAGE = /^(?:jsdom|happy-dom)(?:\/|$)/u;
const MESSAGE =
  "Select test environments in Vitest project configuration instead of a per-file pragma or a DOM emulator import. Cockpit DOM unit tests run under the jsdom environment configured in apps/cockpit/vite.config.ts.";

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Reject per-file Vitest environments and DOM emulator imports." },
  },
  create(context) {
    const text = context.sourceCode.text;
    if (
      !text.includes("jsdom") &&
      !text.includes("happy-dom") &&
      !text.includes("@vitest-environment")
    ) {
      return {};
    }
    const checkImport = (source: ESTree.Node | null) => {
      if (source === null) return;
      const value = getStaticStringValue(source);
      if (Option.isSome(value) && DOM_ENVIRONMENT_PACKAGE.test(value.value)) {
        context.report({ node: source, message: MESSAGE });
      }
    };

    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type === "Shebang") continue;
          if (comment.value.includes("@vitest-environment")) {
            context.report({ loc: comment.loc, message: MESSAGE });
            return;
          }
        }
      },
      ImportDeclaration: (node) => checkImport(node.source),
      ImportExpression: (node) => checkImport(node.source),
      ExportNamedDeclaration: (node) => checkImport(node.source),
      ExportAllDeclaration: (node) => checkImport(node.source),
      TSExternalModuleReference: (node) => checkImport(node.expression),
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require") {
          checkImport(node.arguments[0] ?? null);
        }
      },
    };
  },
});
