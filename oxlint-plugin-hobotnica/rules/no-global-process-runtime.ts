import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  findVariable,
  getPropertyName,
  getStaticPropertyName,
  getStaticStringValue,
  isUnshadowedGlobal,
  unwrapExpression,
} from "../utils.ts";

const RUNTIME_PROPERTIES = new Set(["platform", "arch"]);
const NODE_OS_MODULES = new Set(["node:os", "os"]);
const NODE_PROCESS_MODULES = new Set(["node:process", "process"]);

const message = (property: string) =>
  `Use HostProcess.${property === "arch" ? "Architecture" : "Platform"} instead of process.${property}; inject the runtime reference in Effect code and provide it explicitly in tests.`;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow direct host runtime platform/architecture reads; the shared host process references are exempted in the lint config.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    if (!sourceCode.text.includes("platform") && !sourceCode.text.includes("arch")) {
      return {};
    }

    const nodeOsNamespaces = new Set<string>();
    const nodeOsRuntimeImports = new Map<string, string>();
    const nodeProcessNamespaces = new Set<string>();

    const resolvesToModuleImport = (
      identifier: ESTree.Node & { readonly name: string },
      modules: ReadonlySet<string>,
    ): boolean => {
      const variable = findVariable(sourceCode, identifier);
      if (variable === undefined) return false;
      return variable.defs.some(
        (def) =>
          def.type === "ImportBinding" &&
          def.parent?.type === "ImportDeclaration" &&
          modules.has(def.parent.source.value),
      );
    };

    const isProcessObject = (node: unknown): boolean => {
      const expression = unwrapExpression(node);
      if (Option.isNone(expression)) return false;

      if (expression.value.type === "Identifier") {
        const name = expression.value.name;
        if (nodeProcessNamespaces.has(name)) {
          return resolvesToModuleImport(expression.value, NODE_PROCESS_MODULES);
        }
        return name === "process" && isUnshadowedGlobal(sourceCode, expression.value);
      }

      if (expression.value.type !== "MemberExpression") return false;
      const object = unwrapExpression(expression.value.object);
      const property = getStaticPropertyName(expression.value);
      return (
        Option.isSome(object) &&
        object.value.type === "Identifier" &&
        object.value.name === "globalThis" &&
        Option.isSome(property) &&
        property.value === "process" &&
        isUnshadowedGlobal(sourceCode, object.value)
      );
    };

    const getNodeOsRuntimeCall = (callee: unknown): Option.Option<string> => {
      const expression = unwrapExpression(callee);
      if (Option.isNone(expression)) return Option.none();

      if (expression.value.type === "Identifier") {
        const property = nodeOsRuntimeImports.get(expression.value.name);
        if (property === undefined || !resolvesToModuleImport(expression.value, NODE_OS_MODULES)) {
          return Option.none();
        }
        return Option.some(property);
      }

      if (expression.value.type !== "MemberExpression") return Option.none();

      const object = unwrapExpression(expression.value.object);
      if (Option.isNone(object) || object.value.type !== "Identifier") return Option.none();
      if (
        !nodeOsNamespaces.has(object.value.name) ||
        !resolvesToModuleImport(object.value, NODE_OS_MODULES)
      ) {
        return Option.none();
      }

      return Option.filter(getStaticPropertyName(expression.value), (property) =>
        RUNTIME_PROPERTIES.has(property),
      );
    };

    const reportPatternProperties = (pattern: ESTree.ObjectPattern) => {
      for (const property of pattern.properties) {
        if (property.type !== "Property") continue;
        const key = getStaticPropertyName(property);
        if (Option.isSome(key) && RUNTIME_PROPERTIES.has(key.value)) {
          context.report({ node: property, message: message(key.value) });
        }
      }
    };

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const source = getStaticStringValue(node.source);
        if (Option.isNone(source)) return;

        if (NODE_OS_MODULES.has(source.value)) {
          for (const specifier of node.specifiers) {
            if (
              specifier.type === "ImportNamespaceSpecifier" ||
              specifier.type === "ImportDefaultSpecifier"
            ) {
              nodeOsNamespaces.add(specifier.local.name);
            } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
              const imported = getPropertyName(specifier.imported);
              if (Option.isSome(imported) && RUNTIME_PROPERTIES.has(imported.value)) {
                nodeOsRuntimeImports.set(specifier.local.name, imported.value);
              }
            }
          }
          return;
        }

        if (NODE_PROCESS_MODULES.has(source.value)) {
          for (const specifier of node.specifiers) {
            if (
              specifier.type === "ImportNamespaceSpecifier" ||
              specifier.type === "ImportDefaultSpecifier"
            ) {
              nodeProcessNamespaces.add(specifier.local.name);
            } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
              const imported = getPropertyName(specifier.imported);
              if (Option.isSome(imported) && RUNTIME_PROPERTIES.has(imported.value)) {
                context.report({ node: specifier, message: message(imported.value) });
              }
            }
          }
        }
      },
      MemberExpression(node) {
        const property = getStaticPropertyName(node);
        if (Option.isNone(property) || !RUNTIME_PROPERTIES.has(property.value)) return;
        if (!isProcessObject(node.object)) return;

        context.report({
          node,
          message: message(property.value),
        });
      },
      ObjectPattern(node) {
        const parent = node.parent;
        if (parent === null) return;
        if (
          (parent.type === "VariableDeclarator" &&
            parent.id === node &&
            parent.init !== null &&
            isProcessObject(parent.init)) ||
          (parent.type === "AssignmentExpression" &&
            parent.left === node &&
            isProcessObject(parent.right)) ||
          (parent.type === "AssignmentPattern" &&
            parent.left === node &&
            isProcessObject(parent.right))
        ) {
          reportPatternProperties(node);
        }
      },
      CallExpression(node) {
        const property = getNodeOsRuntimeCall(node.callee);
        if (Option.isNone(property)) return;

        context.report({
          node,
          message: message(property.value),
        });
      },
    };
  },
});
