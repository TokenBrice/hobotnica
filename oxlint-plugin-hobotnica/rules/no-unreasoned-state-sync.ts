import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getStaticPropertyName, getStaticStringValue, unwrapExpression } from "../utils.ts";

const EFFECT_HOOKS = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect"]);
const EFFECT_HOOK_TEXT = /use(?:Layout|Insertion)?Effect/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|[\\/](?:tests?|__tests__)[\\/]/;
const OBSERVERS = new Set(["ResizeObserver", "IntersectionObserver", "MutationObserver"]);
const TIMER_CANCELS = new Map([
  ["setInterval", "clearInterval"],
  ["setTimeout", "clearTimeout"],
  ["requestAnimationFrame", "cancelAnimationFrame"],
]);
const DOM_REF_METHODS = new Set(["focus", "scrollIntoView"]);

type Node = ESTree.Node;

const unwrap = (node: unknown): Node | undefined => Option.getOrUndefined(unwrapExpression(node));

const isFunction = (node: Node | undefined) =>
  node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";

const isEffectHookCall = (node: ESTree.CallExpression): boolean => {
  const callee = unwrapExpression(node.callee);
  if (Option.isNone(callee)) return false;
  const expression = callee.value;
  if (expression.type === "Identifier") return EFFECT_HOOKS.has(expression.name);
  if (expression.type === "MemberExpression") {
    return Option.exists(getStaticPropertyName(expression), (name) => EFFECT_HOOKS.has(name));
  }
  return false;
};

// Evaluating these cannot call user code; function expressions are only created, not run.
function isPure(node: unknown): boolean {
  const expression = unwrap(node);
  if (expression === undefined) return false;
  switch (expression.type) {
    case "Literal":
    case "Identifier":
    case "ThisExpression":
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return true;
    case "TemplateLiteral":
      return expression.expressions.every(isPure);
    case "MemberExpression":
      return isPure(expression.object) && (!expression.computed || isPure(expression.property));
    case "UnaryExpression":
      return expression.operator !== "delete" && isPure(expression.argument);
    case "BinaryExpression":
    case "LogicalExpression":
      return isPure(expression.left) && isPure(expression.right);
    case "ConditionalExpression":
      return (
        isPure(expression.test) && isPure(expression.consequent) && isPure(expression.alternate)
      );
    case "ArrayExpression":
      return expression.elements.every(
        (element) =>
          element === null || isPure(element.type === "SpreadElement" ? element.argument : element),
      );
    case "ObjectExpression":
      return expression.properties.every((property) =>
        property.type === "SpreadElement"
          ? isPure(property.argument)
          : (!property.computed || isPure(property.key)) && isPure(property.value),
      );
    default:
      return false;
  }
}

function isPurePattern(node: Node | null): boolean {
  if (node === null) return true;
  switch (node.type) {
    case "Identifier":
      return true;
    case "AssignmentPattern":
      return isPurePattern(node.left) && isPure(node.right);
    case "RestElement":
      return isPurePattern(node.argument);
    case "ObjectPattern":
      return node.properties.every((property) =>
        property.type === "RestElement"
          ? isPurePattern(property.argument)
          : (!property.computed || isPure(property.key)) && isPurePattern(property.value),
      );
    case "ArrayPattern":
      return node.elements.every(isPurePattern);
    default:
      return false;
  }
}

const isBareReturn = (node: Node): boolean =>
  (node.type === "ReturnStatement" && node.argument === null) ||
  (node.type === "BlockStatement" && node.body.length === 1 && isBareReturn(node.body[0]!));

const isGuard = (node: Node) =>
  node.type === "IfStatement" &&
  node.alternate === null &&
  isPure(node.test) &&
  isBareReturn(node.consequent);

interface Call {
  readonly name: string;
  readonly receiver: Node | undefined;
  readonly args: ReadonlyArray<Node>;
}

// A plain or method call whose receiver and arguments are pure, so nothing else runs eagerly.
const callOf = (node: unknown): Call | undefined => {
  const call = unwrap(node);
  if (call?.type !== "CallExpression") return undefined;
  if (call.arguments.some((arg) => arg.type === "SpreadElement" || !isPure(arg))) return undefined;
  const args = call.arguments as ReadonlyArray<Node>;
  const callee = unwrap(call.callee);
  if (callee?.type === "Identifier") return { name: callee.name, receiver: undefined, args };
  if (callee?.type !== "MemberExpression" || callee.computed || !isPure(callee.object)) {
    return undefined;
  }
  return Option.match(getStaticPropertyName(callee), {
    onNone: () => undefined,
    onSome: (name) => ({ name, receiver: callee.object, args }),
  });
};

const identifierName = (node: unknown) => {
  const expression = unwrap(node);
  return expression?.type === "Identifier" ? expression.name : undefined;
};

interface Sync {
  readonly added: Array<string>;
  readonly removed: Array<string>;
  readonly observers: Map<string, { observed: boolean; disconnected: boolean }>;
  readonly timers: Map<string, { cancel: string; receiver: string; cancelled: boolean }>;
  readonly domRefs: Set<string>;
  focusCalls: number;
}

const needsCleanup = (sync: Sync) =>
  sync.added.length > 0 ||
  sync.timers.size > 0 ||
  [...sync.observers.values()].some((observer) => observer.observed);

const sameMultiset = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && [...left].sort().join("\n") === [...right].sort().join("\n");

// Agents read this message and act on it, so it walks the alternatives before it shows the way out.
const MESSAGE =
  "Stop and reconsider before keeping this effect. " +
  "Is it computable from props or Zustand store state? Derive it during render (or useMemo if profiling shows it is expensive). " +
  "Does it respond to a user action? Do it in that event handler or store action. " +
  "Does it reset state when a prop changes? Key the component on that prop. " +
  "Does it tell a parent or store that a value changed? Update it where the change happens. " +
  "Does it read app or external state? Select it from the Zustand store or useSyncExternalStore. " +
  "An effect that sets state another effect reads is one handler or one derivation. " +
  "An effect is right only when it keeps something outside React in step with this component while mounted: " +
  "a DOM node, listener, timer, WebSocket or external subscription, focus/scroll target, " +
  "or a resource held until unmount. " +
  "Moving the same logic into a ref or store to dodge this rule is not a fix. " +
  "If the effect does that, name what it keeps in step on the line above: " +
  "`// oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- <what it syncs with and why>`.";

// Every kept effect carries its reason in the suppression above it; hobotnica/require-suppression-reason
// rejects a suppression that does not say why. Only effects built entirely from matched
// listener, observer, timer and DOM-ref focus/scroll steps are self-evident and pass without one.
export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Report React effect hooks, the usual way state gets synchronized; one that stays says why unless it only holds a matched DOM subscription, timer or focus call.",
    },
  },
  create(context) {
    if (TEST_FILE.test(context.filename) || !EFFECT_HOOK_TEXT.test(context.sourceCode.text)) {
      return {};
    }

    const key = (node: Node) => {
      const expression = unwrap(node);
      const staticString = getStaticStringValue(expression);
      if (Option.isSome(staticString)) return JSON.stringify(staticString.value);
      if (expression?.type === "Literal") return JSON.stringify(expression.value);
      return context.sourceCode
        .getText(expression ?? node)
        .replace(/\?\./gu, ".")
        .replace(/\s+/gu, "");
    };

    // Returns the listener identity, or undefined when the handler cannot be matched on removal.
    const listenerKey = (call: Call) => {
      const [type, handler, options] = call.args;
      if (call.receiver === undefined || type === undefined || isFunction(unwrap(type))) {
        return undefined;
      }
      if (identifierName(handler) === undefined || call.args.length > 3) return undefined;
      let capture = "false";
      const option = unwrap(options);
      if (option?.type === "Literal") capture = String(option.value);
      else if (option?.type === "ObjectExpression") {
        // Getters run when the browser reads the options, and a computed key may be "capture".
        const opaque = option.properties.some(
          (property) =>
            property.type === "Property" &&
            (property.kind !== "init" ||
              (property.computed && unwrap(property.key)?.type !== "Literal")),
        );
        if (opaque) return undefined;
        const captureProperty = option.properties.find(
          (property) =>
            property.type === "Property" &&
            Option.exists(getStaticPropertyName(property), (name) => name === "capture"),
        );
        if (captureProperty?.type === "Property") {
          const value = unwrap(captureProperty.value);
          capture = value?.type === "Literal" ? String(value.value) : key(captureProperty.value);
        }
        if (option.properties.some((property) => property.type === "SpreadElement")) {
          capture = key(option);
        }
      } else if (option !== undefined) capture = key(option);
      return [key(call.receiver), key(type), identifierName(handler), capture].join("\0");
    };

    const setupStatement = (statement: Node, sync: Sync): boolean => {
      switch (statement.type) {
        case "EmptyStatement":
        case "FunctionDeclaration":
          return true;
        case "IfStatement":
          // A later guard would return before the cleanup is registered.
          return isGuard(statement) && !needsCleanup(sync);
        case "VariableDeclaration":
          if (statement.kind !== "const" && statement.kind !== "let") return false;
          return statement.declarations.every((declarator) => {
            if (!isPurePattern(declarator.id)) return false;
            if (declarator.init === null) return true;
            if (isPure(declarator.init)) {
              if (declarator.id.type === "Identifier" && isRefCurrent(declarator.init, sync)) {
                sync.domRefs.add(declarator.id.name);
              }
              return true;
            }
            if (declarator.id.type !== "Identifier") return false;
            const init = unwrap(declarator.init);
            if (init?.type === "NewExpression") {
              const callee = identifierName(init.callee);
              if (callee === undefined || !OBSERVERS.has(callee)) return false;
              if (!init.arguments.every((arg) => arg.type !== "SpreadElement" && isPure(arg))) {
                return false;
              }
              sync.observers.set(declarator.id.name, { observed: false, disconnected: false });
              return true;
            }
            const call = callOf(init);
            if (call === undefined || !TIMER_CANCELS.has(call.name)) return false;
            sync.timers.set(declarator.id.name, {
              cancel: TIMER_CANCELS.get(call.name)!,
              receiver: call.receiver === undefined ? "" : key(call.receiver),
              cancelled: false,
            });
            return true;
          });
        case "ExpressionStatement":
          return setupExpression(statement.expression, sync);
        default:
          return false;
      }
    };

    const setupExpression = (expression: Node, sync: Sync): boolean => {
      const call = callOf(expression);
      if (call === undefined || call.receiver === undefined) return false;
      if (call.name === "addEventListener") {
        const listener = listenerKey(call);
        if (listener === undefined) return false;
        sync.added.push(listener);
        return true;
      }
      if (call.name === "observe") {
        const observer = sync.observers.get(identifierName(call.receiver) ?? "");
        if (observer === undefined) return false;
        observer.observed = true;
        return true;
      }
      if (DOM_REF_METHODS.has(call.name) && isRefCurrent(call.receiver, sync)) {
        sync.focusCalls += 1;
        return true;
      }
      return false;
    };

    // No guards: every path through the cleanup must reach every cleanup call.
    const cleanupStatement = (statement: Node, sync: Sync): boolean => {
      if (statement.type === "EmptyStatement") return true;
      return (
        statement.type === "ExpressionStatement" && cleanupExpression(statement.expression, sync)
      );
    };

    const cleanupExpression = (expression: Node, sync: Sync): boolean => {
      const call = callOf(expression);
      if (call === undefined) return false;
      if (call.name === "removeEventListener") {
        const listener = listenerKey(call);
        if (listener === undefined) return false;
        sync.removed.push(listener);
        return true;
      }
      if (call.name === "disconnect" && call.args.length === 0) {
        const observer = sync.observers.get(identifierName(call.receiver) ?? "");
        if (observer === undefined) return false;
        observer.disconnected = true;
        return true;
      }
      const timer = sync.timers.get(identifierName(call.args[0]) ?? "");
      if (
        timer === undefined ||
        call.args.length !== 1 ||
        timer.cancel !== call.name ||
        timer.receiver !== (call.receiver === undefined ? "" : key(call.receiver))
      ) {
        return false;
      }
      timer.cancelled = true;
      return true;
    };

    const isRefCurrent = (node: Node, sync: Sync) => {
      const name = identifierName(node);
      return name === undefined ? key(node).endsWith(".current") : sync.domRefs.has(name);
    };

    // A concise arrow body is one expression; run it through the statement check unchanged.
    const runBody = (
      fn: ESTree.ArrowFunctionExpression | ESTree.Function,
      check: (statement: Node, index: number, count: number) => boolean,
      checkExpression: (expression: Node) => boolean,
    ) => {
      if (fn.body === null) return true;
      if (fn.body.type !== "BlockStatement") return checkExpression(fn.body);
      const statements = fn.body.body;
      return statements.every((statement, index) => check(statement, index, statements.length));
    };

    const isSelfEvidentSync = (node: ESTree.CallExpression): boolean => {
      const callback = unwrap(node.arguments[0]);
      if (
        (callback?.type !== "ArrowFunctionExpression" && callback?.type !== "FunctionExpression") ||
        callback.async ||
        callback.generator ||
        callback.params.length > 0
      ) {
        return false;
      }
      const sync: Sync = {
        added: [],
        removed: [],
        observers: new Map(),
        timers: new Map(),
        domRefs: new Set(),
        focusCalls: 0,
      };
      const isCleanup = (statement: Node): boolean => {
        if (statement.type !== "ReturnStatement") return false;
        const cleanup = unwrap(statement.argument);
        if (cleanup === undefined) return true;
        return (
          (cleanup.type === "ArrowFunctionExpression" || cleanup.type === "FunctionExpression") &&
          !cleanup.async &&
          cleanup.params.length === 0 &&
          runBody(
            cleanup,
            (inner) => cleanupStatement(inner, sync),
            (expression) => cleanupExpression(expression, sync),
          )
        );
      };
      const setupOk = runBody(
        callback,
        (statement, index, count) =>
          index === count - 1 && statement.type === "ReturnStatement"
            ? isCleanup(statement)
            : setupStatement(statement, sync),
        (expression) => setupExpression(expression, sync),
      );
      if (!setupOk) return false;
      const observers = [...sync.observers.values()];
      const timers = [...sync.timers.values()];
      return (
        sync.added.length + observers.length + timers.length + sync.focusCalls > 0 &&
        sameMultiset(sync.added, sync.removed) &&
        observers.every((observer) => observer.observed && observer.disconnected) &&
        timers.every((timer) => timer.cancelled)
      );
    };

    return {
      CallExpression(node) {
        if (!isEffectHookCall(node) || isSelfEvidentSync(node)) return;
        context.report({
          node,
          message: MESSAGE,
        });
      },
    };
  },
});
