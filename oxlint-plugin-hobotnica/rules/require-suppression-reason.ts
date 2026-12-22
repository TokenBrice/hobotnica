import { defineRule, type ESTree } from "@oxlint/plugins";

const DIRECTIVE_PATTERN =
  /^\s*\*?\s*(?:(?:oxlint|eslint)-(?:disable|enable)|@ts-(?:expect-error|ignore|nocheck)|@effect-diagnostics)/u;
const TS_DIRECTIVE_PATTERN = /^\s*\*?\s*@ts-(?:expect-error|ignore|nocheck)(?![\w-])(.*)$/su;
const EFFECT_DIRECTIVE_PATTERN = /^\s*\*?\s*@effect-diagnostics(?:-[\w-]+)?(?![\w-])(.*)$/u;
// effect-tsgo reads only the rule:level tokens and ignores text after a ` - ` or ` -- ` delimiter.
const EFFECT_REASON_PATTERN = /\s--?\s+\S/u;
const EMPTY_COMMENT_PATTERN = /^[\s*]*$/u;

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Require every lint or type-checker suppression to say why.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      Program() {
        const comments = sourceCode.getAllComments();
        const ownLineCommentsByEndLine = new Map<number, ESTree.Comment>();
        for (const comment of comments) {
          // The parser lists a `#!` line as a comment, but it explains nothing.
          if (comment.type === "Shebang") continue;
          const { line, column } = comment.loc.start;
          if ((sourceCode.lines[line - 1] ?? "").slice(0, column).trim() === "") {
            ownLineCommentsByEndLine.set(comment.loc.end.line, comment);
          }
        }

        const explainedAbove = (directive: ESTree.Comment) => {
          let above = ownLineCommentsByEndLine.get(directive.loc.start.line - 1);
          while (
            above &&
            (DIRECTIVE_PATTERN.test(above.value) || EMPTY_COMMENT_PATTERN.test(above.value))
          ) {
            above = ownLineCommentsByEndLine.get(above.loc.start.line - 1);
          }
          return above !== undefined;
        };

        for (const directive of sourceCode.getDisableDirectives().directives) {
          if (directive.type === "enable" || directive.justification?.trim()) continue;
          if (explainedAbove(directive.node)) continue;
          context.report({
            loc: directive.node.loc,
            message:
              "Say why: end the directive with `-- reason` or put a comment on the line above.",
          });
        }

        for (const comment of comments) {
          const after = TS_DIRECTIVE_PATTERN.exec(comment.value)?.[1];
          if (after === undefined || after.replace(/^[\s:-]+/u, "").trim()) continue;
          if (explainedAbove(comment)) continue;
          context.report({
            loc: comment.loc,
            message:
              "Say why: write the reason after the directive or in a comment on the line above.",
          });
        }

        // effect-tsgo reads a directive on any line of a block comment.
        for (const comment of comments) {
          const lines = comment.value.split(/\r?\n/u);
          lines.forEach((line, index) => {
            const after = EFFECT_DIRECTIVE_PATTERN.exec(line)?.[1];
            if (after === undefined || EFFECT_REASON_PATTERN.test(after)) return;
            let above = index - 1;
            while (
              above >= 0 &&
              (DIRECTIVE_PATTERN.test(lines[above]!) || EMPTY_COMMENT_PATTERN.test(lines[above]!))
            ) {
              above -= 1;
            }
            if (above >= 0 || explainedAbove(comment)) return;
            context.report({
              loc: comment.loc,
              message:
                "Say why: end the directive with `-- reason` (or `- reason`) or put a comment on the line above.",
            });
          });
        }
      },
    };
  },
});
