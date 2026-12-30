import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  DETERMINISTIC_TEST_FILE_PATTERN,
  FUNCTION_TYPES,
  isAstNode,
  isIdentifier,
  isMember,
  memberName,
  someDescendant,
  unwrapExpression,
} from "../utils.ts";

const COUNTER_OPERATORS = new Set(["<", "<=", ">", ">="]);
const TIMERS = new Set(["setImmediate", "setTimeout"]);
const MESSAGE =
  "Polling loop in a test. Spinning on `yieldNow`/`sleep` is scheduler- and load-dependent. Await the `Deferred`, `Queue.take`, `Stream` element, `drain()`, or `expect.poll` that marks the milestone.";

type LoopNode = ESTree.ForStatement | ESTree.WhileStatement | ESTree.DoWhileStatement;

const isTimerReference = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  return (
    Option.isSome(expression) &&
    expression.value.type === "Identifier" &&
    TIMERS.has(expression.value.name)
  );
};

// `Promise.resolve()`, or a `new Promise` whose executor schedules a timer.
const isTickPromise = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  const value = expression.value;
  if (value.type === "CallExpression") return isMember(value.callee, "Promise", "resolve");
  if (value.type !== "NewExpression" || !isIdentifier(Option.some(value.callee), "Promise")) {
    return false;
  }
  const [executor] = value.arguments;
  if (isTimerReference(executor)) return true;
  if (!isAstNode(executor) || !FUNCTION_TYPES.has(executor.type)) return false;
  return someDescendant(
    (executor as ESTree.ArrowFunctionExpression).body,
    (child) => child.type === "CallExpression" && isTimerReference(child.callee),
  );
};

const thunkReturnsTick = (node: unknown): boolean => {
  if (!isAstNode(node) || node.type !== "ArrowFunctionExpression") return false;
  const body = node.body;
  if (body.type !== "BlockStatement") return isTickPromise(body);
  const last = body.body.at(-1);
  return last?.type === "ReturnStatement" && isTickPromise(last.argument);
};

const isYieldNow = (node: ESTree.Node): boolean =>
  node.type === "MemberExpression" && isMember(node, "Effect", "yieldNow");

const isWait = (node: ESTree.Node): boolean => {
  if (isYieldNow(node)) return true;
  if (node.type === "AwaitExpression") return isTickPromise(node.argument);
  if (node.type === "NewExpression") return isTickPromise(node);
  if (node.type !== "CallExpression") return false;
  if (isMember(node.callee, "Effect", "sleep")) return true;
  if (isIdentifier(unwrapExpression(node.callee), "setImmediate")) return true;
  if (isMember(node.callee, "Effect", "promise")) return thunkReturnsTick(node.arguments[0]);
  return false;
};

const isExitStatement = (node: ESTree.Node): boolean =>
  node.type === "ReturnStatement" ||
  node.type === "BreakStatement" ||
  node.type === "ThrowStatement";

const isConditionalExit = (node: ESTree.Node): node is ESTree.IfStatement =>
  node.type === "IfStatement" && someDescendant([node.consequent, node.alternate], isExitStatement);

const hasConditionalExit = (body: ESTree.Node): boolean => someDescendant(body, isConditionalExit);

const isUnconditionalBreak = (node: ESTree.Statement): boolean => {
  if (node.type === "BreakStatement") return node.label === null;
  return (
    node.type === "BlockStatement" &&
    node.body.length === 1 &&
    node.body[0]?.type === "BreakStatement" &&
    node.body[0].label === null
  );
};

const shortPageBatchName = (node: ESTree.IfStatement): string | undefined => {
  if (node.alternate !== null || !isUnconditionalBreak(node.consequent)) return undefined;
  const test = unwrapExpression(node.test);
  if (Option.isNone(test) || test.value.type !== "BinaryExpression") return undefined;
  const { operator, left, right } = test.value;
  const check = (lengthExpr: unknown, boundExpr: unknown, op: string) => {
    const member = memberName(lengthExpr);
    if (Option.isNone(member) || member.value[1] !== "length") return undefined;
    if (op === "<" && isNumericBound(boundExpr)) return member.value[0];
    const bound = unwrapExpression(boundExpr);
    if (
      (op === "===" || op === "<=") &&
      Option.isSome(bound) &&
      bound.value.type === "Literal" &&
      bound.value.value === 0
    ) {
      return member.value[0];
    }
    return undefined;
  };
  return (
    check(left, right, operator) ??
    (operator === ">" ? check(right, left, "<") : undefined) ??
    (operator === ">=" ? check(right, left, "<=") : undefined) ??
    (operator === "===" ? check(right, left, "===") : undefined)
  );
};

// A paginated batch drain breaks on a short/empty page and only yields cooperatively between full
// pages (`for (const row of page) ... if (page.length < pageSize) break; yield* Effect.yieldNow`).
const isCooperativePageDrain = (loop: LoopNode): boolean => {
  if (loop.test != null && !isTrueLiteral(loop.test)) return false;
  if (someDescendant(loop.body, (node) => isWait(node) && !isYieldNow(node))) return false;
  let sawShortPageBreak = false;
  const hasNonPageExit = someDescendant(loop.body, (node) => {
    if (!isConditionalExit(node)) return false;
    const batch = shortPageBatchName(node);
    if (batch === undefined) return true;
    const iteratesBatch = someDescendant(
      loop.body,
      (child) =>
        child.type === "ForOfStatement" && isIdentifier(unwrapExpression(child.right), batch),
    );
    if (!iteratesBatch) return true;
    sawShortPageBreak = true;
    return false;
  });
  return sawShortPageBreak && !hasNonPageExit;
};

const isNumericBound = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  const value = expression.value;
  return (
    value.type === "Identifier" || (value.type === "Literal" && typeof value.value === "number")
  );
};

const updatesCounter = (node: unknown, name: string): boolean =>
  someDescendant(
    node,
    (child) =>
      (child.type === "UpdateExpression" && isIdentifier(unwrapExpression(child.argument), name)) ||
      (child.type === "AssignmentExpression" &&
        (child.operator === "+=" || child.operator === "-=") &&
        isIdentifier(unwrapExpression(child.left), name)),
  );

// A bare counter (`i < 3`, `attempt < max`) that the loop itself advances
// bounds the loop without asking anything about the system under test.
// `events.length < 1` or a counter nobody increments is a predicate.
const isCounterTest = (loop: LoopNode): boolean => {
  if (loop.test == null) return false;
  const expression = unwrapExpression(loop.test);
  if (Option.isNone(expression) || expression.value.type !== "BinaryExpression") return false;
  if (!COUNTER_OPERATORS.has(expression.value.operator)) return false;
  const { left, right } = expression.value;
  const advances = [loop.body, loop.type === "ForStatement" ? loop.update : null];
  return [
    [left, right],
    [right, left],
  ].some(([counter, bound]) => {
    const name = unwrapExpression(counter);
    return (
      Option.isSome(name) &&
      name.value.type === "Identifier" &&
      isNumericBound(bound) &&
      updatesCounter(advances, name.value.name)
    );
  });
};

const isTrueLiteral = (test: ESTree.Expression): boolean => {
  const expression = unwrapExpression(test);
  return (
    Option.isSome(expression) &&
    expression.value.type === "Literal" &&
    expression.value.value === true
  );
};

// A loop polls when a predicate decides whether it continues: a conditional exit in the body,
// or a test that is neither `true` nor a counter the loop advances. A fixed-count flush is
// not polling, so code after the loop is ignored.
const hasPredicateExit = (loop: LoopNode): boolean =>
  hasConditionalExit(loop.body) ||
  (loop.test != null && !isTrueLiteral(loop.test) && !isCounterTest(loop));

const isPollingLoop = (loop: LoopNode) =>
  someDescendant(loop.body, isWait) && hasPredicateExit(loop) && !isCooperativePageDrain(loop);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow loops in tests that spin on yieldNow/sleep/timer ticks until a predicate holds; await the milestone instead.",
    },
    schema: [],
  },
  create(context) {
    if (!DETERMINISTIC_TEST_FILE_PATTERN.test(context.filename)) return {};
    if (!/\b(?:for|while)\b/u.test(context.sourceCode.text)) return {};

    const check = (loop: LoopNode) => {
      if (isPollingLoop(loop)) context.report({ node: loop, message: MESSAGE });
    };

    return {
      ForStatement: check,
      WhileStatement: check,
      DoWhileStatement: check,
    };
  },
});
