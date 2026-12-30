import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import {
  TEST_FILE_PATTERN,
  findAncestor,
  findVariable,
  getStaticPropertyName,
  isFunctionNode,
  isIdentifier,
  isUnshadowedGlobal,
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

// Capitalization is only a fast path: `(Input: Schema.Top) => ...` and function-local schemas
// cannot be hoisted, so the binding must live outside every function.
const isModuleLevelName = (
  sourceCode: SourceCode,
  identifier: ESTree.Node & { readonly name: string },
): boolean => {
  if (!startsUppercase(identifier.name)) return false;
  let scope = findVariable(sourceCode, identifier)?.scope ?? null;
  while (scope !== null) {
    if (scope.type === "function") return false;
    scope = scope.upper;
  }
  return true;
};

// `User`, `Schemas.User`, `Schema.String`: rooted at an uppercase module-level name, never a
// parameter such as `schema`, `Input`, or `options.schema`.
const isModuleSchemaReference = (sourceCode: SourceCode, node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  if (expression.value.type === "Identifier") {
    return isModuleLevelName(sourceCode, expression.value);
  }
  return (
    expression.value.type === "MemberExpression" &&
    Option.isSome(getStaticPropertyName(expression.value)) &&
    isModuleSchemaReference(sourceCode, expression.value.object)
  );
};

// The identifier a chain such as `Schema.String.check(...).pipe(...)` starts from.
const chainRoot = (
  node: unknown,
): (ESTree.Node & { readonly type: "Identifier"; readonly name: string }) | undefined => {
  const expression = Option.getOrUndefined(unwrapExpression(node));
  if (expression?.type === "Identifier") return expression;
  if (expression?.type === "MemberExpression") return chainRoot(expression.object);
  if (expression?.type === "CallExpression") return chainRoot(expression.callee);
  return undefined;
};

const isStaticSchemaExpr = (sourceCode: SourceCode, node: unknown): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  const value = expression.value;

  switch (value.type) {
    case "Literal":
      return true;
    case "Identifier":
      return isModuleLevelName(sourceCode, value);
    case "MemberExpression":
      return (
        Option.isSome(getStaticPropertyName(value)) && isStaticSchemaExpr(sourceCode, value.object)
      );
    case "ObjectExpression":
      return value.properties.every((property) =>
        property.type === "SpreadElement"
          ? isStaticSchemaExpr(sourceCode, property.argument)
          : Option.isSome(getStaticPropertyName(property)) &&
            isStaticSchemaExpr(sourceCode, property.value),
      );
    case "ArrayExpression":
      return value.elements.every(
        (element) =>
          element !== null &&
          element.type !== "SpreadElement" &&
          isStaticSchemaExpr(sourceCode, element),
      );
    case "CallExpression": {
      const callee = unwrapExpression(value.callee);
      if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
      const root = chainRoot(callee.value);
      // Calls on globals such as `Date.now()` differ on every call.
      if (root === undefined || isUnshadowedGlobal(sourceCode, root)) return false;
      return (
        isStaticSchemaExpr(sourceCode, callee.value) &&
        value.arguments.every(
          (argument) =>
            argument.type !== "SpreadElement" && isStaticSchemaExpr(sourceCode, argument),
        )
      );
    }
    default:
      return false;
  }
};

const isInlineStaticSchema = (sourceCode: SourceCode, node: unknown): boolean => {
  const expression = Option.getOrUndefined(unwrapExpression(node));
  return (
    expression?.type === "CallExpression" &&
    chainRoot(expression)?.name === "Schema" &&
    isStaticSchemaExpr(sourceCode, expression)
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

        const high = isInlineStaticSchema(context.sourceCode, firstArg);
        if (isImmediatelyInvoked(node)) {
          if (!high && !isModuleSchemaReference(context.sourceCode, firstArg)) return;
        } else if (
          testFile ||
          !(high || isModuleSchemaReference(context.sourceCode, firstArg)) ||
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
