// Adapted from anti-slop's `no-unbounded-retry` (https://github.com/K-Mistele/anti-slop, MIT),
// itself a port of cevr/effect-oxlint's rule (MIT).
import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  effectCallName,
  effectMemberName,
  hasEffectModuleImport,
  isPipeCall,
  laterPipeSteps,
} from "../effectImports.ts";
import { findVariable, getStaticPropertyName, unwrapExpression } from "../utils.ts";

const MESSAGE =
  "This retry never gives up. Bound it with `times`, `Schedule.upTo`, `Schedule.recurs`, or a later `Effect.timeout`.";

const RECURS_FOREVER_CALLS = new Set([
  "spaced",
  "exponential",
  "fibonacci",
  "fixed",
  "windowed",
  "cron",
  "identity",
]);
const BOUNDED_CONSTRUCTORS = new Set(["recurs", "during", "duration", "upTo", "while"]);
const BOUNDING_COMBINATORS = new Set(["upTo", "while"]);
const PRESERVING_COMBINATORS = new Set([
  "jittered",
  "addDelay",
  "modifyDelay",
  "map",
  "tap",
  "passthrough",
  "setInputType",
]);
const TIMEOUTS = new Set(["timeout", "timeoutOption", "timeoutOrElse"]);

const unwrap = (node: ESTree.Node): ESTree.Node =>
  Option.getOrElse(unwrapExpression(node), () => node);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require Effect retry schedules to stop after a count or a duration.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    if (!hasEffectModuleImport(sourceCode, "Effect") || !sourceCode.text.includes("retry")) {
      return {};
    }

    /** Follows a same-file `const` binding to its initializer. */
    const resolveConst = (node: ESTree.Node): ESTree.Node => {
      const expression = unwrap(node);
      if (expression.type !== "Identifier") return expression;
      const variable = findVariable(sourceCode, expression);
      if (variable === undefined || variable.defs.length !== 1) return expression;
      const [def] = variable.defs;
      return def?.type === "Variable" &&
        def.parent?.type === "VariableDeclaration" &&
        def.parent.kind === "const" &&
        def.node.type === "VariableDeclarator" &&
        def.node.init !== null
        ? unwrap(def.node.init)
        : expression;
    };

    // `seen` holds only the active recursion path, so siblings may share a `const` schedule.
    const isUnboundedSchedule = (rawNode: ESTree.Node, seen = new Set<ESTree.Node>()): boolean => {
      const node = resolveConst(rawNode);
      if (seen.has(node)) return false;
      seen.add(node);
      try {
        return recursForever(node, seen);
      } finally {
        seen.delete(node);
      }
    };

    const recursForever = (node: ESTree.Node, seen: Set<ESTree.Node>): boolean => {
      if (node.type === "MemberExpression" || node.type === "Identifier") {
        return effectMemberName(sourceCode, node, "Schedule", "forever") === "forever";
      }

      if (node.type !== "CallExpression") return false;

      if (isPipeCall(sourceCode, node)) {
        const callee = unwrap(node.callee);
        const initial = callee.type === "MemberExpression" ? callee.object : node.arguments[0];
        if (initial === undefined || initial.type === "SpreadElement") return false;
        const steps = callee.type === "MemberExpression" ? node.arguments : node.arguments.slice(1);
        let unbounded = isUnboundedSchedule(initial, seen);
        for (const step of steps) {
          if (step.type === "SpreadElement") return false;
          const stepName =
            effectCallName(sourceCode, step, "Schedule") ??
            effectMemberName(sourceCode, step, "Schedule");
          if (stepName === undefined || BOUNDING_COMBINATORS.has(stepName)) {
            unbounded = false;
          } else if (stepName === "concat" || stepName === "concatResult") {
            const unwrappedStep = unwrap(step);
            const other =
              unwrappedStep.type === "CallExpression" ? unwrappedStep.arguments[0] : undefined;
            if (
              other !== undefined &&
              other.type !== "SpreadElement" &&
              isUnboundedSchedule(other, seen)
            ) {
              unbounded = true;
            }
          } else if (!PRESERVING_COMBINATORS.has(stepName)) {
            unbounded = false;
          }
        }
        return unbounded;
      }

      const scheduleCall = effectCallName(sourceCode, node, "Schedule");
      if (scheduleCall !== undefined) {
        if (RECURS_FOREVER_CALLS.has(scheduleCall)) return true;
        if (BOUNDED_CONSTRUCTORS.has(scheduleCall)) return false;
        if (PRESERVING_COMBINATORS.has(scheduleCall)) {
          const first = node.arguments[0];
          return (
            first !== undefined &&
            first.type !== "SpreadElement" &&
            isUnboundedSchedule(first, seen)
          );
        }
        if (scheduleCall === "max" || scheduleCall === "min") {
          const arg = node.arguments[0];
          const list =
            arg !== undefined && arg.type !== "SpreadElement" ? resolveConst(arg) : undefined;
          if (list?.type !== "ArrayExpression" || list.elements.length === 0) return false;
          if (scheduleCall === "max") {
            // `Schedule.max` stops as soon as any branch stops: unbounded only if every branch recurs forever.
            return list.elements.every(
              (element) =>
                element !== null &&
                element.type !== "SpreadElement" &&
                isUnboundedSchedule(element, seen),
            );
          }
          // `Schedule.min` continues while any branch still recurs: unbounded if any branch recurs forever.
          return list.elements.some(
            (element) =>
              element !== null &&
              element.type !== "SpreadElement" &&
              isUnboundedSchedule(element, seen),
          );
        }
        if (scheduleCall === "concat" || scheduleCall === "concatResult") {
          return node.arguments.some(
            (argument) => argument.type !== "SpreadElement" && isUnboundedSchedule(argument, seen),
          );
        }
        return false;
      }

      // Curried data-last call such as `Schedule.upTo({ times: 3 })(Schedule.spaced("1s"))`.
      const callee = unwrap(node.callee);
      if (callee.type === "CallExpression" && node.arguments.length === 1) {
        const op = effectCallName(sourceCode, callee, "Schedule");
        const target = node.arguments[0];
        if (op === undefined || target === undefined || target.type === "SpreadElement")
          return false;
        if (BOUNDING_COMBINATORS.has(op)) return false;
        if (PRESERVING_COMBINATORS.has(op)) return isUnboundedSchedule(target, seen);
        if (op === "concat" || op === "concatResult") {
          const other = callee.arguments[0];
          return (
            isUnboundedSchedule(target, seen) ||
            (other !== undefined &&
              other.type !== "SpreadElement" &&
              isUnboundedSchedule(other, seen))
          );
        }
      }

      return false;
    };

    return {
      CallExpression(node) {
        if (effectCallName(sourceCode, node, "Effect", "retry") !== "retry") return;
        // Data-first calls take the effect first.
        const policy = node.arguments.at(-1);
        if (policy === undefined || policy.type === "SpreadElement") return;

        const resolved = resolveConst(policy);
        let schedule: ESTree.Node = resolved;
        let neverStops = false;
        if (resolved.type === "ObjectExpression") {
          const names = resolved.properties.map((property) =>
            property.type === "Property"
              ? Option.getOrUndefined(getStaticPropertyName(property))
              : undefined,
          );
          if (names.includes("times")) return;
          const scheduleIndex = names.indexOf("schedule");
          const property = scheduleIndex >= 0 ? resolved.properties[scheduleIndex] : undefined;
          if (property?.type === "Property") schedule = property.value;
          // `while` and `until` alone retry for as long as the error matches. A spread or computed
          // key may still hold a bound.
          else neverStops = !names.includes(undefined);
        }
        if (!neverStops && !isUnboundedSchedule(schedule)) return;

        const timedOut = laterPipeSteps(sourceCode, node).some(
          (step) => effectCallName(sourceCode, step, "Effect", TIMEOUTS) !== undefined,
        );
        if (timedOut) return;

        context.report({ node, message: MESSAGE });
      },
    };
  },
});
