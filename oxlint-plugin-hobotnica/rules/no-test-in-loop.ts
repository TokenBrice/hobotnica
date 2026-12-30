import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  TEST_FILE_PATTERN,
  TEST_RUNNER_MODULES,
  findAncestor,
  getStaticPropertyName,
  isFunctionNode,
  recordImportedAliases,
  resolveTestAlias,
  unwrapExpression,
} from "../utils.ts";

// node:test has no `.each`, so files written against it keep their loops.
const NODE_TEST_IMPORT_PATTERN = /["']node:test["']/u;
const TEST_FUNCTIONS = new Set(["describe", "it", "suite", "test"]);
const EACH_CAPABLE_MODIFIERS = new Set(["effect", "live"]);
const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement"]);

const isInsideLoop = (node: ESTree.Node): boolean =>
  findAncestor(node, (current) => LOOPS.has(current.type), isFunctionNode) !== undefined;

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow declaring tests inside a for loop; use it.each / it.effect.each / describe.each instead.",
    },
  },
  create(context) {
    if (!TEST_FILE_PATTERN.test(context.filename)) return {};
    const text = context.sourceCode.text;
    if (!/\bfor\b/u.test(text) || NODE_TEST_IMPORT_PATTERN.test(text)) return {};
    const aliases = new Map<string, string>();

    const testCallName = (callee: unknown): Option.Option<string> => {
      const expression = unwrapExpression(callee);
      if (Option.isNone(expression)) return Option.none();

      if (expression.value.type === "Identifier") {
        return resolveTestAlias(expression.value.name, TEST_FUNCTIONS, aliases) !== undefined
          ? Option.some(expression.value.name)
          : Option.none();
      }

      if (expression.value.type !== "MemberExpression") return Option.none();
      const object = unwrapExpression(expression.value.object);
      const property = getStaticPropertyName(expression.value);
      if (Option.isNone(object) || Option.isNone(property)) return Option.none();
      if (!EACH_CAPABLE_MODIFIERS.has(property.value)) return Option.none();
      if (
        object.value.type !== "Identifier" ||
        resolveTestAlias(object.value.name, TEST_FUNCTIONS, aliases) === undefined
      ) {
        return Option.none();
      }
      return Option.some(`${object.value.name}.${property.value}`);
    };

    return {
      ImportDeclaration(node) {
        recordImportedAliases(node, TEST_RUNNER_MODULES, TEST_FUNCTIONS, aliases);
      },
      CallExpression(node) {
        const name = testCallName(node.callee);
        if (Option.isNone(name)) return;
        if (!isInsideLoop(node)) return;

        context.report({
          node: node.callee,
          message: `Do not call ${name.value}(…) inside a for loop. Use ${name.value}.each(cases)(name, …) instead.`,
        });
      },
    };
  },
});
