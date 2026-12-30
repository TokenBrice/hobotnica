import { defineRule, type ESTree } from "@oxlint/plugins";

const EM_DASH = "\u2014";

const MESSAGE = "No em dashes in product copy. Use a period, comma, colon, or parentheses instead.";

// Comments are not product copy, so only string and JSX text nodes are checked.
export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow em dashes in strings and JSX text that users or agents read.",
    },
  },
  create(context) {
    const text = context.sourceCode.text;
    if (!text.includes(EM_DASH) && !text.includes("\\u2014") && !text.includes("\\u{2014}")) {
      return {};
    }
    const check = (node: ESTree.Node, value: string | null | undefined) => {
      if (value?.includes(EM_DASH)) context.report({ node, message: MESSAGE });
    };
    return {
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked);
      },
      JSXText(node) {
        check(node, node.value);
      },
    };
  },
});
