import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import {
  TEST_FILE_PATTERN,
  findAncestor,
  getStaticPropertyName,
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

const UPPERCASE_START = /^\p{Lu}/u;

const startsUppercase = (name: string) => UPPERCASE_START.test(name);

const getSchemaCompilerMethod = (callee: unknown): Option.Option<string> => {
  const expression = unwrapExpression(callee);
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") {
    return Option.none();
  }

  const object = unwrapExpression(expression.value.object);
  if (!isIdentifier(object, "Schema")) return Option.none();

  return Option.filter(getStaticPropertyName(expression.value), (method) =>
    COMPILER_METHODS.has(method as keyof typeof Schema),
  );
};

// `User`, `Schemas.User`, `Schema.String`: rooted at an uppercase module-level name, never a
// parameter such as `schema`, `_schema`, `$schema`, or `options.schema`.
const isModuleSchemaReference = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  if (expression.value.type === "Identifier") return startsUppercase(expression.value.name);
  return (
    expression.value.type === "MemberExpression" &&
    Option.isSome(getStaticPropertyName(expression.value)) &&
    isModuleSchemaReference(expression.value.object)
  );
};

const isStaticSchemaExpr = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  const value = expression.value;

  switch (value.type) {
    case "Literal":
      return true;
    case "Identifier":
      return startsUppercase(value.name);
    case "MemberExpression":
      return Option.isSome(getStaticPropertyName(value)) && isStaticSchemaExpr(value.object);
    case "ObjectExpression":
      return value.properties.every(
        (property) =>
          property.type === "Property" &&
          Option.isSome(getStaticPropertyName(property)) &&
          isStaticSchemaExpr(property.value),
      );
    case "ArrayExpression":
      return value.elements.every(
        (element) =>
          element !== null && element.type !== "SpreadElement" && isStaticSchemaExpr(element),
      );
    case "CallExpression": {
      const callee = unwrapExpression(value.callee);
      if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
      const method = getStaticPropertyName(callee.value);
      if (Option.isNone(method)) return false;
      if (method.value === "pipe") {
        return (
          isStaticSchemaExpr(callee.value.object) &&
          value.arguments.every(
            (argument) => argument.type !== "SpreadElement" && isStaticSchemaExpr(argument),
          )
        );
      }
      if (!isIdentifier(unwrapExpression(callee.value.object), "Schema")) return false;
      return value.arguments.every(
        (argument) => argument.type !== "SpreadElement" && isStaticSchemaExpr(argument),
      );
    }
    default:
      return false;
  }
};

const isNestedStaticSchemaCall = (node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression) || expression.value.type !== "CallExpression") return false;
  const callee = unwrapExpression(expression.value.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
  const method = getStaticPropertyName(callee.value);
  if (Option.isNone(method)) return false;
  if (method.value === "pipe") {
    return isNestedStaticSchemaCall(callee.value.object) && isStaticSchemaExpr(expression.value);
  }
  return (
    isIdentifier(unwrapExpression(callee.value.object), "Schema") &&
    isStaticSchemaExpr(expression.value)
  );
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

// `const decode = Schema.decodeEffect(User)` compiles on every call when the function body only
// calls it. A factory or service constructor that hands it to closures, returns it, or passes it
// on compiles once, so those stay allowed.
const isPerCallBinding = (sourceCode: SourceCode, node: ESTree.CallExpression): boolean => {
  const declarator = node.parent;
  if (declarator?.type !== "VariableDeclarator" || declarator.init !== node) return false;
  if (declarator.id.type !== "Identifier") return false;
  const declaration = declarator.parent;
  if (declaration?.type !== "VariableDeclaration") return false;
  const fn = findAncestor(node, isFunctionNode);
  if (fn === undefined) return false;

  const variable = sourceCode
    .getDeclaredVariables(declaration)
    .find((candidate) => candidate.identifiers.includes(declarator.id as ESTree.BindingIdentifier));
  if (variable === undefined) return false;

  const uses = variable.references.filter((reference) => reference.identifier !== declarator.id);
  return (
    uses.length > 0 &&
    uses.every(
      ({ identifier }) =>
        findAncestor(identifier, isFunctionNode) === fn &&
        identifier.parent?.type === "CallExpression" &&
        identifier.parent.callee === identifier,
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
  create(context) {
    if (!context.sourceCode.text.includes("Schema")) return {};
    let functionDepth = 0;
    const testFile = TEST_FILE_PATTERN.test(context.filename);

    const enterFunction = () => {
      functionDepth++;
    };

    const exitFunction = () => {
      functionDepth--;
    };

    return {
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
        if (firstArg === undefined || firstArg.type === "SpreadElement") return;

        const high = isNestedStaticSchemaCall(firstArg);
        if (isImmediatelyInvoked(node)) {
          if (!high && !isModuleSchemaReference(firstArg)) return;
        } else if (
          testFile ||
          !(high || isModuleSchemaReference(firstArg)) ||
          !isPerCallBinding(context.sourceCode, node)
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
