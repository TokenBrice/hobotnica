import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import {
  TEST_FILE_PATTERN,
  findAncestor,
  getPropertyName,
  isAstNode,
  isFunctionNode,
  isIdentifier,
  unwrapExpression,
} from "../utils.ts";

const COMPILER_METHODS = new Set<keyof typeof Schema>([
  "is",
  "asserts",
  "decodeEffect",
  "decodeExit",
  "decodeOption",
  "decodePromise",
  "decodeResult",
  "decodeSync",
  "decodeUnknownExit",
  "decodeUnknownEffect",
  "decodeUnknownOption",
  "decodeUnknownPromise",
  "decodeUnknownResult",
  "decodeUnknownSync",

  "encodeExit",
  "encodeEffect",
  "encodeOption",
  "encodePromise",
  "encodeResult",
  "encodeSync",
  "encodeUnknownExit",
  "encodeUnknownEffect",
  "encodeUnknownOption",
  "encodeUnknownPromise",
  "encodeUnknownResult",
  "encodeUnknownSync",
]);

const getSchemaCompilerMethod = (callee: unknown): Option.Option<string> => {
  const expression = unwrapExpression(callee);
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") {
    return Option.none();
  }

  const object = unwrapExpression(expression.value.object);
  if (!isIdentifier(object, "Schema")) return Option.none();

  return Option.filter(getPropertyName(expression.value.property), (method) =>
    COMPILER_METHODS.has(method as keyof typeof Schema),
  );
};

const isStaticSchemaReference = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;

  if (expression.value.type === "Identifier") return startsUppercase(expression.value.name);
  return expression.value.type === "MemberExpression";
};

const startsUppercase = (name: string) => {
  const [firstChar] = name;
  return firstChar !== undefined && firstChar.toUpperCase() === firstChar;
};

// `User` or `Schemas.User`: rooted at a module-level name, never a parameter like `options.schema`.
const isModuleSchemaReference = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  if (expression.value.type === "Identifier") return startsUppercase(expression.value.name);
  return (
    expression.value.type === "MemberExpression" && isModuleSchemaReference(expression.value.object)
  );
};

// `Schema.fromJsonString(User)` or `Schema.Struct({...})`: built only from module-level names.
const isModuleSchemaCall = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression) || expression.value.type !== "CallExpression") return false;
  const callee = unwrapExpression(expression.value.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
  if (!isIdentifier(unwrapExpression(callee.value.object), "Schema")) return false;
  return expression.value.arguments.every(
    (argument) =>
      isModuleSchemaReference(argument) ||
      isModuleSchemaCall(argument) ||
      argument.type === "ObjectExpression",
  );
};

const isNestedStaticSchemaCall = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression) || expression.value.type !== "CallExpression") return false;

  const callee = unwrapExpression(expression.value.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;

  const object = unwrapExpression(callee.value.object);
  if (!isIdentifier(object, "Schema")) return false;

  const method = getPropertyName(callee.value.property);
  if (Option.isSome(method) && method.value === "fromJsonString") {
    const firstArg = expression.value.arguments[0];
    return isStaticSchemaReference(firstArg) || isNestedStaticSchemaCall(firstArg);
  }

  return true;
};

const isImmediatelyInvoked = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;

  const parent =
    "parent" in expression.value ? unwrapExpression(expression.value.parent) : Option.none();
  return (
    Option.isSome(parent) &&
    parent.value.type === "CallExpression" &&
    unwrapExpression(parent.value.callee).pipe(
      Option.exists((callee) => callee === expression.value),
    )
  );
};

// Every reference to `name` under `node`, with whether it sits in a nested function.
const references = (
  node: unknown,
  name: string,
  found: Array<{ node: ESTree.Node; nested: boolean }> = [],
  nested = false,
): Array<{ node: ESTree.Node; nested: boolean }> => {
  if (Array.isArray(node)) {
    for (const child of node) references(child, name, found, nested);
    return found;
  }
  if (!isAstNode(node)) return found;
  if (node.type === "Identifier" && node.name === name) found.push({ node, nested });
  const inner = nested || isFunctionNode(node);
  for (const [key, value] of Object.entries(node)) {
    if (key !== "parent") references(value, name, found, inner);
  }
  return found;
};

// `const decode = Schema.decodeEffect(User)` compiles on every call when the function body only
// calls it. A factory or service constructor that hands it to closures, returns it, or passes it
// on compiles once, so those stay allowed.
const isPerCallBinding = (node: ESTree.CallExpression): boolean => {
  const declarator = node.parent;
  if (declarator?.type !== "VariableDeclarator" || declarator.init !== node) return false;
  if (declarator.id.type !== "Identifier") return false;
  const fn = findAncestor(node, isFunctionNode);
  if (fn === undefined || !("body" in fn)) return false;
  const uses = references(fn.body, declarator.id.name).filter(
    (reference) => reference.node !== declarator.id,
  );
  return (
    uses.length > 0 &&
    uses.every(
      ({ node: use, nested }) =>
        !nested && use.parent?.type === "CallExpression" && use.parent.callee === use,
    )
  );
};

const messageHigh = (method: string) =>
  `Hoist Schema.${method}(...) to module scope: both the inline schema literal and the compiled function are rebuilt on every call. Move the compiled function to a module-level const.`;

const messageMedium = (method: string) =>
  `Hoist Schema.${method}(...) to module scope: the compiled function is rebuilt on every call. Move it to a module-level const.`;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow Schema decoder/encoder compiler calls inside function bodies; hoist them to module scope.",
    },
  },
  createOnce(context) {
    let functionDepth = 0;
    let testFile = false;

    const resetFunctionDepth = () => {
      functionDepth = 0;
      testFile = TEST_FILE_PATTERN.test(context.filename);
    };

    const enterFunction = () => {
      functionDepth++;
    };

    const exitFunction = () => {
      functionDepth--;
    };

    return {
      before: resetFunctionDepth,
      FunctionDeclaration: enterFunction,
      "FunctionDeclaration:exit": exitFunction,
      FunctionExpression: enterFunction,
      "FunctionExpression:exit": exitFunction,
      ArrowFunctionExpression: enterFunction,
      "ArrowFunctionExpression:exit": exitFunction,
      CallExpression(node) {
        if (functionDepth === 0) return;

        const method = getSchemaCompilerMethod(node.callee);
        if (Option.isNone(method)) return;
        const firstArg = node.arguments[0];
        const high = firstArg !== undefined && isNestedStaticSchemaCall(firstArg);
        if (isImmediatelyInvoked(node)) {
          if (!high && !isStaticSchemaReference(firstArg)) return;
        } else if (
          testFile ||
          !(isModuleSchemaReference(firstArg) || isModuleSchemaCall(firstArg)) ||
          !isPerCallBinding(node)
        ) {
          return;
        }

        context.report({
          node: node.callee,
          message: high ? messageHigh(method.value) : messageMedium(method.value),
        });
      },
    };
  },
});
