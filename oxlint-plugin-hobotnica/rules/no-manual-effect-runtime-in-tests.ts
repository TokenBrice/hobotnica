import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { effectMemberName, hasEffectModuleImport, isPipeCall } from "../effectImports.ts";
import { TEST_FILE_PATTERN, unwrapExpression } from "../utils.ts";

const EFFECT_RUNTIME_METHODS = new Set([
  "runCallback",
  "runCallbackWith",
  "runFork",
  "runForkWith",
  "runPromise",
  "runPromiseExit",
  "runPromiseExitWith",
  "runPromiseWith",
  "runSync",
  "runSyncExit",
  "runSyncExitWith",
  "runSyncWith",
]);

const manualRunnerName = (sourceCode: SourceCode, node: ESTree.Node): string | undefined => {
  const effectMethod = effectMemberName(sourceCode, node, "Effect", EFFECT_RUNTIME_METHODS);
  if (effectMethod !== undefined) return `Effect.${effectMethod}`;
  if (effectMemberName(sourceCode, node, "ManagedRuntime", "make") === "make") {
    return "ManagedRuntime.make";
  }
  return undefined;
};

const message = (runner: string) =>
  `Do not use ${runner} in tests. Use @effect/vitest with it.effect(...) and test layers instead.`;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow manually creating or running Effect runtimes in tests; use @effect/vitest.",
    },
    schema: [],
  },
  create(context) {
    if (!TEST_FILE_PATTERN.test(context.filename)) return {};
    const { sourceCode } = context;
    if (
      !hasEffectModuleImport(sourceCode, "Effect") &&
      !hasEffectModuleImport(sourceCode, "ManagedRuntime")
    ) {
      return {};
    }

    return {
      CallExpression(node) {
        const directRunner = manualRunnerName(sourceCode, node.callee);
        if (directRunner !== undefined) {
          context.report({ node: node.callee, message: message(directRunner) });
          return;
        }

        if (!isPipeCall(sourceCode, node)) return;
        const callee = Option.getOrUndefined(unwrapExpression(node.callee));
        const steps = callee?.type === "Identifier" ? node.arguments.slice(1) : node.arguments;
        for (const step of steps) {
          const pipedRunner = manualRunnerName(sourceCode, step);
          if (pipedRunner !== undefined) {
            context.report({ node: step, message: message(pipedRunner) });
          }
        }
      },
    };
  },
});
