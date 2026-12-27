// Adapted from anti-slop's `no-unbounded-retry` (https://github.com/K-Mistele/anti-slop, MIT),
// itself a port of cevr/effect-oxlint's rule (MIT).
import { defineRule, type ESTree } from "@oxlint/plugins";

import { effectCallName, laterPipeSteps } from "../effectImports.ts";

const MESSAGE =
  "This retry never gives up. Bound it with `times`, `Schedule.upTo`, `Schedule.recurs`, or a later `Effect.timeout`.";

const RECURS_FOREVER = /\bSchedule\.(?:spaced|exponential|fibonacci|fixed|windowed|cron|forever)\b/;
// Anything that can stop a schedule, including combinators whose other operand the rule cannot read.
const MAY_STOP = /\bSchedule\.(?:upTo|take|recurs|during|duration|both|max|while|andThen)\b/;
const TIMEOUTS = new Set(["timeout", "timeoutOption", "timeoutOrElse"]);

/** The static name of an object property, or undefined for a spread or a computed key. */
const propertyName = (property: ESTree.ObjectExpression["properties"][number]) => {
  if (property.type !== "Property") return undefined;
  const { key } = property;
  if (key.type === "Literal") return typeof key.value === "string" ? key.value : undefined;
  return key.type === "Identifier" && !property.computed ? key.name : undefined;
};

const withoutTypeAssertion = (node: ESTree.Node): ESTree.Node =>
  node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression"
    ? withoutTypeAssertion(node.expression)
    : node;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require Effect retry schedules to stop after a count or a duration.",
    },
  },
  create(context) {
    const { sourceCode } = context;

    /** Follows a same-file `const` binding to its initializer. */
    const resolveConst = (node: ESTree.Node): ESTree.Node => {
      if (node.type !== "Identifier") return node;
      let scope = sourceCode.getScope(node);
      while (true) {
        const variable = scope.set.get(node.name);
        if (variable !== undefined) {
          const [def] = variable.defs;
          return variable.defs.length === 1 &&
            def?.type === "Variable" &&
            def.parent?.type === "VariableDeclaration" &&
            def.parent.kind === "const" &&
            def.node.type === "VariableDeclarator" &&
            def.node.init !== null
            ? def.node.init
            : node;
        }
        if (scope.upper === null) return node;
        scope = scope.upper;
      }
    };

    return {
      CallExpression(node) {
        if (effectCallName(sourceCode, node, "Effect") !== "retry") return;
        // Data-first calls take the effect first.
        const policy = node.arguments.at(-1);
        if (policy === undefined || policy.type === "SpreadElement") return;

        const resolved = withoutTypeAssertion(resolveConst(withoutTypeAssertion(policy)));
        let schedule = resolved;
        let neverStops = false;
        if (resolved.type === "ObjectExpression") {
          const names = resolved.properties.map(propertyName);
          if (names.includes("times")) return;
          const property = resolved.properties[names.indexOf("schedule")];
          if (property?.type === "Property") schedule = resolveConst(property.value);
          // `while` and `until` alone retry for as long as the error matches. A spread or computed
          // key may still hold a bound.
          else neverStops = !names.includes(undefined);
        }
        if (!neverStops) {
          const text = sourceCode.getText(schedule);
          if (!RECURS_FOREVER.test(text) || MAY_STOP.test(text)) return;
        }

        const timedOut = laterPipeSteps(node).some((step) => {
          const name = effectCallName(sourceCode, step, "Effect");
          return name !== undefined && TIMEOUTS.has(name);
        });
        if (timedOut) return;

        context.report({ node, message: MESSAGE });
      },
    };
  },
});
