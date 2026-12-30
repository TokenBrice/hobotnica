import { defineRule, type ESTree, type Variable } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  DETERMINISTIC_TEST_FILE_PATTERN,
  TEST_FILE_PATTERN,
  TEST_RUNNER_MODULES,
  findAncestor,
  getPropertyName,
  getStaticPropertyName,
  isFunctionNode,
  isIdentifier,
  memberName,
  recordImportedAliases,
  resolveTestAlias,
  unwrapExpression,
} from "../utils.ts";

const TEST_CLOCK_DRIVERS = new Set(["adjust", "setTime"]);
const TIMER_PROMISES_MODULES = new Set(["node:timers/promises", "timers/promises"]);
const TIMER_FUNCTIONS = new Set(["setTimeout", "setInterval", "setImmediate"]);
const GLOBAL_TIMER_OBJECTS = new Set(["globalThis", "window", "self"]);
const SCHEDULE_WAITS = new Set(["spaced", "fixed", "exponential"]);
const TESTER_ROOTS = new Set(["it", "test"]);
const TESTER_ALIAS_NAMES = new Set(["it", "test", "layer"]);

const REAL_CLOCK_MESSAGE =
  "Real-clock wait in a test. Await the `Deferred`/`Queue`/event that marks the milestone, or run under `it.effect` and `TestClock.adjust`. `it.live` is for subprocess/network fixtures, not for sleeping.";
const UNDRIVEN_TEST_CLOCK_MESSAGE =
  "Sleeps on the TestClock never fire without `TestClock.adjust`; this test can only time out.";
const MIXED_CLOCK_MESSAGE =
  "`setTimeout` is wall-clock while `Effect.sleep` here is TestClock; they never meet.";

type Tester = "effect" | "live" | "plain";

interface CalleeChain {
  readonly root: string;
  readonly members: ReadonlyArray<string>;
  readonly calls: ReadonlyArray<ESTree.CallExpression>;
}

// Flattens `it.live.skipIf(cond)` or `it.layer(L, opts)` into the root name, the member
// names, and the curried calls whose arguments carry options like `excludeTestServices`.
const calleeChain = (callee: unknown): Option.Option<CalleeChain> => {
  const members: Array<string> = [];
  const calls: Array<ESTree.CallExpression> = [];
  let current = unwrapExpression(callee);
  while (Option.isSome(current)) {
    const node = current.value;
    if (node.type === "Identifier") {
      return Option.some({ root: node.name, members: members.toReversed(), calls });
    }
    if (node.type === "CallExpression") {
      calls.push(node);
      current = unwrapExpression(node.callee);
      continue;
    }
    if (node.type === "MemberExpression") {
      const name = getStaticPropertyName(node);
      if (Option.isNone(name)) return Option.none();
      members.push(name.value);
      current = unwrapExpression(node.object);
      continue;
    }
    return Option.none();
  }
  return Option.none();
};

const excludesTestServices = (chain: CalleeChain) =>
  chain.calls.some((call) =>
    call.arguments.some((argument) => {
      const expression = unwrapExpression(argument);
      if (Option.isNone(expression) || expression.value.type !== "ObjectExpression") return false;
      return expression.value.properties.some((property) => {
        if (property.type !== "Property") return false;
        const key = getStaticPropertyName(property);
        const value = unwrapExpression(property.value);
        return (
          Option.isSome(key) &&
          key.value === "excludeTestServices" &&
          Option.isSome(value) &&
          value.value.type === "Literal" &&
          value.value.value === true
        );
      });
    }),
  );

const LOOPS = new Set([
  "DoWhileStatement",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "WhileStatement",
]);

// `while (...) { yield* Effect.sleep(...) }`: a statement of the loop body itself, not a
// conditional delay inside it.
const isPollingLoopStep = (node: ESTree.Node): boolean => {
  let statement: ESTree.Node | null = node.parent;
  while (statement && statement.type !== "ExpressionStatement") {
    if (isFunctionNode(statement)) return false;
    statement = statement.parent;
  }
  const block = statement?.parent;
  if (!block) return false;
  if (LOOPS.has(block.type)) return true;
  return block.type === "BlockStatement" && block.parent !== null && LOOPS.has(block.parent.type);
};

const isPromiseExecutor = (fn: ESTree.Node) => {
  const parent = fn.parent;
  return (
    parent?.type === "NewExpression" &&
    parent.arguments[0] === fn &&
    isIdentifier(unwrapExpression(parent.callee), "Promise")
  );
};

const isInsidePromiseExecutor = (node: ESTree.Node): boolean => {
  const fn = findAncestor(node, isFunctionNode);
  return fn !== undefined && isPromiseExecutor(fn);
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow real-clock waits in tests; await the milestone or drive the TestClock instead.",
    },
  },
  create(context) {
    if (!DETERMINISTIC_TEST_FILE_PATTERN.test(context.filename)) return {};
    const isTestFile = TEST_FILE_PATTERN.test(context.filename);
    const { sourceCode } = context;
    const clockDrivers: Array<ESTree.Node> = [];
    // Every node that contains a test.
    const suites = new Set<ESTree.Node>();
    // Which tests drive the TestClock is only known after the whole file is walked.
    const untilDrivenReports: Array<{
      node: ESTree.Node;
      message: string;
      test: ESTree.Node | undefined;
      isSleep: boolean;
    }> = [];
    const testerAliases = new Map<string, string>();
    const timerPromiseLocals = new Set<string>();
    const timerPromiseNamespaces = new Set<string>();

    const canonicalRoot = (root: string) =>
      resolveTestAlias(root, TESTER_ALIAS_NAMES, testerAliases);

    const isLayerBlock = (chain: CalleeChain) => {
      const root = canonicalRoot(chain.root);
      return (
        root === "layer" ||
        (root !== undefined && TESTER_ROOTS.has(root) && chain.members.includes("layer"))
      );
    };

    const testerKind = (chain: CalleeChain): Option.Option<Tester> => {
      const root = canonicalRoot(chain.root);
      if (root === undefined || !TESTER_ROOTS.has(root) || chain.members.includes("layer")) {
        return Option.none();
      }
      if (chain.members.includes("live") || chain.members.includes("scopedLive")) {
        return Option.some("live");
      }
      if (chain.members.includes("effect") || chain.members.includes("scoped")) {
        return Option.some("effect");
      }
      return Option.some("plain");
    };

    // The clock a call runs on: the nearest enclosing test call decides, and an enclosing
    // `it.layer(_, { excludeTestServices: true })` block strips the TestClock from `it.effect`.
    const enclosingTester = (node: ESTree.Node): Option.Option<Tester> => {
      let child: ESTree.Node = node;
      let current = node.parent;
      let tester: Option.Option<Tester> = Option.none();
      while (current) {
        if (
          current.type === "CallExpression" &&
          current.arguments.some((argument) => argument === child)
        ) {
          const chain = calleeChain(current.callee);
          if (Option.isSome(chain)) {
            if (Option.isNone(tester)) {
              tester = testerKind(chain.value);
              if (Option.isSome(tester) && tester.value !== "effect") return tester;
            } else if (isLayerBlock(chain.value) && excludesTestServices(chain.value)) {
              return Option.some("live");
            }
          }
        }
        child = current;
        current = current.parent;
      }
      return tester;
    };

    // The outermost `it.effect(...)`-style call around a node: one test, with its own TestClock.
    const enclosingTestCall = (node: ESTree.Node): ESTree.Node | undefined => {
      let test: ESTree.Node | undefined;
      for (let current = node.parent; current; current = current.parent) {
        if (current.type !== "CallExpression") continue;
        const chain = calleeChain(current.callee);
        if (Option.isSome(chain) && Option.isSome(testerKind(chain.value))) test = current;
      }
      return test;
    };

    // The Variable of the outermost helper that contains a node. A declaration that holds tests
    // of its own is a suite, so a helper inside it keeps its own Variable.
    const enclosingHelperVariable = (node: ESTree.Node): Variable | undefined => {
      let helper: Variable | undefined;
      for (let current: ESTree.Node | null = node; current; current = current.parent) {
        if (suites.has(current)) break;
        if (
          (current.type === "VariableDeclarator" || current.type === "FunctionDeclaration") &&
          current.id?.type === "Identifier"
        ) {
          const declarationNode =
            current.type === "VariableDeclarator" && current.parent?.type === "VariableDeclaration"
              ? current.parent
              : current;
          const variable = sourceCode
            .getDeclaredVariables(declarationNode)
            .find((candidate) =>
              candidate.identifiers.includes(current.id as ESTree.BindingIdentifier),
            );
          if (variable !== undefined) helper = variable;
        }
      }
      return helper;
    };

    const helperUseSites = (variable: Variable): ReadonlyArray<ESTree.Node> => {
      const sites: Array<ESTree.Node> = [];
      for (const reference of variable.references) {
        if (variable.identifiers.includes(reference.identifier as ESTree.BindingIdentifier)) {
          continue;
        }
        sites.push(reference.identifier);
      }
      return sites;
    };

    const isTimerPromiseCall = (callee: unknown) => {
      const expression = unwrapExpression(callee);
      if (Option.isNone(expression)) return false;
      if (expression.value.type === "Identifier") {
        return timerPromiseLocals.has(expression.value.name);
      }
      return Option.match(memberName(callee), {
        onNone: () => false,
        onSome: ([object, property]) =>
          timerPromiseNamespaces.has(object) && TIMER_FUNCTIONS.has(property),
      });
    };

    const isCallbackTimer = (callee: unknown) => {
      const expression = unwrapExpression(callee);
      if (Option.isNone(expression)) return false;
      if (expression.value.type === "Identifier") {
        return (
          TIMER_FUNCTIONS.has(expression.value.name) &&
          !timerPromiseLocals.has(expression.value.name)
        );
      }
      return Option.match(memberName(callee), {
        onNone: () => false,
        onSome: ([object, property]) =>
          GLOBAL_TIMER_OBJECTS.has(object) && TIMER_FUNCTIONS.has(property),
      });
    };

    return {
      ImportDeclaration(node) {
        recordImportedAliases(node, TEST_RUNNER_MODULES, TESTER_ALIAS_NAMES, testerAliases);
        if (!TIMER_PROMISES_MODULES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            timerPromiseNamespaces.add(specifier.local.name);
          } else if (specifier.type === "ImportSpecifier") {
            const imported = getPropertyName(specifier.imported);
            if (Option.isSome(imported) && TIMER_FUNCTIONS.has(imported.value)) {
              timerPromiseLocals.add(specifier.local.name);
            }
          }
        }
      },
      CallExpression(node) {
        const chain = calleeChain(node.callee);
        if (Option.isSome(chain) && Option.isSome(testerKind(chain.value))) {
          for (let current: ESTree.Node | null = node.parent; current; current = current.parent) {
            suites.add(current);
          }
        }

        const reportFor = (message: string) => context.report({ node: node.callee, message });

        if (
          isTimerPromiseCall(node.callee) ||
          (isCallbackTimer(node.callee) && isInsidePromiseExecutor(node))
        ) {
          const tester = enclosingTester(node);
          reportFor(
            Option.isSome(tester) && tester.value === "effect"
              ? `${REAL_CLOCK_MESSAGE} ${MIXED_CLOCK_MESSAGE}`
              : REAL_CLOCK_MESSAGE,
          );
          return;
        }

        const name = memberName(node.callee);
        if (Option.isNone(name)) return;
        const [object, property] = name.value;
        if (object === "TestClock" && TEST_CLOCK_DRIVERS.has(property)) {
          clockDrivers.push(node);
          return;
        }
        const isSleep = object === "Effect" && property === "sleep";
        const isWait =
          isSleep ||
          (object === "Effect" && property === "delay") ||
          (object === "Schedule" && SCHEDULE_WAITS.has(property));
        if (!isWait) return;

        const tester = enclosingTester(node);
        if (Option.isNone(tester)) {
          // A shared helper can serve TestClock tests, so only report it when nothing in
          // the file drives the TestClock, it runs on a real clock, or it polls in a loop.
          if (isPollingLoopStep(node)) {
            reportFor(REAL_CLOCK_MESSAGE);
          } else {
            untilDrivenReports.push({
              node: node.callee,
              message: REAL_CLOCK_MESSAGE,
              test: undefined,
              isSleep,
            });
          }
          return;
        }
        if (tester.value !== "effect") {
          reportFor(REAL_CLOCK_MESSAGE);
        } else if (isSleep) {
          untilDrivenReports.push({
            node: node.callee,
            message: UNDRIVEN_TEST_CLOCK_MESSAGE,
            test: enclosingTestCall(node),
            isSleep: true,
          });
        }
      },
      "Program:exit"() {
        // Tests that drive the TestClock, themselves or through the helpers they use.
        const drivenTests = new Set<ESTree.Node>();
        const drivingHelpers = new Set<Variable>();
        const pending = [...clockDrivers];
        for (let node = pending.pop(); node; node = pending.pop()) {
          const test = enclosingTestCall(node);
          if (test !== undefined) {
            drivenTests.add(test);
            continue;
          }
          const helper = enclosingHelperVariable(node);
          if (helper === undefined || drivingHelpers.has(helper)) continue;
          drivingHelpers.add(helper);
          pending.push(...helperUseSites(helper));
        }

        const analyzeHelperCallers = (helperNode: ESTree.Node) => {
          const rootHelper = enclosingHelperVariable(helperNode);
          let hasRealClockCaller = false;
          const effectCallerTests = new Set<ESTree.Node>();
          if (rootHelper === undefined) {
            return { hasRealClockCaller, effectCallerTests };
          }
          const visited = new Set<Variable>([rootHelper]);
          const worklist: Array<Variable> = [rootHelper];
          for (let variable = worklist.pop(); variable; variable = worklist.pop()) {
            for (const site of helperUseSites(variable)) {
              const tester = enclosingTester(site);
              if (Option.isSome(tester)) {
                if (tester.value !== "effect") {
                  hasRealClockCaller = true;
                } else {
                  const callerTest = enclosingTestCall(site);
                  if (callerTest !== undefined) effectCallerTests.add(callerTest);
                }
                continue;
              }
              const outerHelper = enclosingHelperVariable(site);
              if (outerHelper !== undefined && !visited.has(outerHelper)) {
                visited.add(outerHelper);
                worklist.push(outerHelper);
              }
            }
          }
          return { hasRealClockCaller, effectCallerTests };
        };

        for (const { node, message, test, isSleep } of untilDrivenReports) {
          if (test !== undefined) {
            if (!drivenTests.has(test)) context.report({ node, message });
            continue;
          }
          const { hasRealClockCaller, effectCallerTests } = analyzeHelperCallers(node);
          // Testkit helper modules without local tests rely on callers in *.test.ts to drive TestClock.
          const requiresLocalClockDriver = isTestFile || suites.size > 0;
          if (hasRealClockCaller || (requiresLocalClockDriver && clockDrivers.length === 0)) {
            context.report({ node, message: REAL_CLOCK_MESSAGE });
            continue;
          }
          if (isSleep && [...effectCallerTests].some((caller) => !drivenTests.has(caller))) {
            context.report({ node, message: UNDRIVEN_TEST_CLOCK_MESSAGE });
          }
        }
      },
    };
  },
});
