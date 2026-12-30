// Adapted from anti-slop's `require-cause-when-narrowing` (https://github.com/K-Mistele/anti-slop, MIT).
import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  effectCallName,
  effectMemberName,
  hasEffectModuleImport,
  previousPipeStep,
} from "../effectImports.ts";
import { getStaticPropertyName, unwrapExpression } from "../utils.ts";

const REPLACING_OPERATORS = new Set(["mapError", "catch", "catchCause", "catchIf", "orElse"]);
const TAP_OPERATORS = new Set(["tapError", "tapCause"]);

const MESSAGE =
  "This handler replaces the failure with a new error and drops the original. Take the handler's parameter and pass it as `cause`, or log it first with `Effect.tapError`.";

type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function;

const isFunction = (node: ESTree.Node): node is FunctionNode =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration";

const isTransparentWrapper = (node: ESTree.Node): boolean =>
  node.type === "ParenthesizedExpression" ||
  node.type === "TSAsExpression" ||
  node.type === "TSSatisfiesExpression" ||
  node.type === "TSNonNullExpression" ||
  node.type === "TSTypeAssertion";

const isStaticLiteralValue = (node: unknown): boolean => {
  const value = Option.getOrUndefined(unwrapExpression(node));
  if (value === undefined) return false;
  if (value.type === "Literal") return true;
  if (value.type === "Identifier" && value.name === "undefined") return true;
  return value.type === "TemplateLiteral" && value.expressions.length === 0;
};

type CauseArgument = "kept" | "static" | "absent";

/** Whether `new X({ ... })` carries a cause. Later properties win, as they do at runtime. */
const causeArgument = (node: ESTree.NewExpression): CauseArgument => {
  let result: CauseArgument = "absent";
  for (const rawArgument of node.arguments) {
    const argument = Option.getOrUndefined(unwrapExpression(rawArgument));
    if (argument?.type !== "ObjectExpression") continue;
    let cause: CauseArgument = "absent";
    for (const property of argument.properties) {
      if (property.type === "SpreadElement") cause = "kept";
      else if (Option.getOrUndefined(getStaticPropertyName(property)) === "cause") {
        cause = isStaticLiteralValue(property.value) ? "static" : "kept";
      }
    }
    if (cause === "kept") return cause;
    if (cause === "static") result = cause;
  }
  return result;
};

const enclosingReplacingCall = (
  sourceCode: Parameters<typeof effectCallName>[0],
  owner: FunctionNode,
): ESTree.CallExpression | undefined => {
  let current: ESTree.Node = owner;
  while (current.parent !== null && isTransparentWrapper(current.parent)) {
    current = current.parent;
  }
  const parent = current.parent;
  if (parent === null) return undefined;

  if (parent.type === "CallExpression" && parent.arguments.at(-1) === current) {
    return effectCallName(sourceCode, parent, "Effect", REPLACING_OPERATORS) !== undefined
      ? parent
      : undefined;
  }

  // `Effect.catchTags({ Tag: handler })` (data-last or data-first).
  if (parent.type === "Property" && parent.value === current) {
    let handlers: ESTree.Node = parent.parent;
    while (handlers.parent !== null && isTransparentWrapper(handlers.parent)) {
      handlers = handlers.parent;
    }
    const call = handlers.parent;
    if (
      call?.type === "CallExpression" &&
      call.arguments.at(-1) === handlers &&
      effectCallName(sourceCode, call, "Effect", "catchTags") === "catchTags"
    ) {
      return call;
    }
  }

  return undefined;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require Effect handlers that replace a failure with a new error to keep the original as `cause`.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    if (!hasEffectModuleImport(sourceCode, "Effect") || !/\bnew\b/u.test(sourceCode.text)) {
      return {};
    }

    const ignoresFailure = (handler: FunctionNode) => {
      const [parameter] = handler.params;
      if (parameter === undefined) return true;
      if (parameter.type !== "Identifier") return false;
      return sourceCode
        .getDeclaredVariables(handler)
        .some(
          (variable) =>
            variable.identifiers.some((identifier) => identifier === parameter) &&
            variable.references.length === 0,
        );
    };

    /**
     * The function `node` is the result of, and whether it got there as a failure
     * (`Effect.fail(node)` or `yield* node`) rather than as a plain returned value.
     */
    const resultOf = (
      node: ESTree.Node,
    ): { readonly owner: FunctionNode; readonly failed: boolean } | undefined => {
      let current = node;
      let returned = false;
      let failed = false;
      while (current.parent !== null) {
        const parent: ESTree.Node = current.parent;
        if (isFunction(parent)) {
          return returned ||
            failed ||
            (parent.type === "ArrowFunctionExpression" && parent.body === current)
            ? { owner: parent, failed }
            : undefined;
        }
        if (
          (parent.type === "YieldExpression" && parent.delegate) ||
          effectCallName(sourceCode, parent, "Effect", "fail") === "fail"
        ) {
          failed = true;
        } else if (parent.type === "ReturnStatement") {
          returned = true;
        } else if (
          !failed &&
          parent.type !== "ConditionalExpression" &&
          parent.type !== "LogicalExpression" &&
          !isTransparentWrapper(parent)
        ) {
          return undefined;
        }
        current = parent;
      }
      return undefined;
    };

    return {
      NewExpression(node) {
        const cause = causeArgument(node);
        if (cause === "kept") return;
        let result = resultOf(node);
        // An `Effect.gen` body runs as the effect its enclosing handler returns; only its failures count.
        while (
          result?.failed &&
          result.owner.type === "FunctionExpression" &&
          result.owner.generator &&
          result.owner.parent !== null &&
          effectCallName(sourceCode, result.owner.parent, "Effect", "gen") === "gen"
        ) {
          const outer = resultOf(result.owner.parent);
          result = outer && { owner: outer.owner, failed: true };
        }
        const owner = result?.owner;
        if (owner === undefined || owner.generator) return;
        // Reading the failure may preserve it elsewhere, but never excuses a made-up `cause`.
        if (cause === "absent" && !ignoresFailure(owner)) return;

        const call = enclosingReplacingCall(sourceCode, owner);
        if (call === undefined) return;

        const previous = previousPipeStep(sourceCode, call);
        const tap =
          previous === undefined
            ? undefined
            : (effectCallName(sourceCode, previous, "Effect", TAP_OPERATORS) ??
              effectMemberName(sourceCode, previous, "Effect", TAP_OPERATORS));
        const alreadyTapped = tap !== undefined && TAP_OPERATORS.has(tap);
        if (alreadyTapped) return;

        context.report({ node, message: MESSAGE });
      },
    };
  },
});
