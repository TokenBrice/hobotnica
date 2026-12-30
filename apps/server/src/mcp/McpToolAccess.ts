import {
  type OrchestrationV2LinkOrigin,
  OrchestratorMcpFailure,
  type ProviderInteractionMode,
  type RunId,
  type RuntimeMode,
  type ThreadId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { McpSchema } from "effect/ai";
import type { Tool, Toolkit } from "effect/ai";

import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  assertFullAccessNamingLink,
  assertNotLinked,
  assertSameLink,
  callerLinkOrigin,
  fencingLinkOrigin,
} from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";
import {
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  hasFullAccess,
  hasOrchestrationCapability,
  loadCaller,
  loadFencedShell,
  readCaller,
  siblingSeats,
  targetNotFound,
  unavailable,
} from "./threadAccess.ts";

/** Private constructors only enforce types; the token also blocks runtime construction. */
const builtHere: unique symbol = Symbol("hobotnica/mcp/McpToolAccess/builtHere");

const refuseOutsideConstruction = (token: symbol) => {
  if (token !== builtHere) {
    throw new TypeError("Only McpToolAccess builds MCP tool declarations and handler layers.");
  }
};

type DiscoveryRule = (scope: McpInvocationContext.McpInvocationScope) => boolean;

/** Built alongside the handlers for one HTTP server, including effectful toolkits. */
export class Discovery extends Context.Service<Discovery, Map<string, DiscoveryRule>>()(
  "hobotnica/mcp/McpToolAccess/Discovery",
) {}

/** `actsAsCallingThread`: the tool acts as its calling thread, so only thread callers may see it. */
let declare: <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  actsAsCallingThread: boolean,
  discoverable: DiscoveryRule,
) => Declaration<(params: P) => Effect.Effect<A, E, R>>;
let actsAsCallingThreadOf: <Handler>(declaration: Declaration<Handler>) => boolean;

type CheckedHandlerOf<D> = D extends Declaration<infer Handler> ? Handler : never;

interface CheckedHandler extends Struct.Lambda {
  <Handler>(declaration: Declaration<Handler>): Handler;
  readonly "~lambda.out": CheckedHandlerOf<this["~lambda.in"]>;
}
let checkedHandler: CheckedHandler;

let handlersLayer: <Tools extends Record<string, Tool.Any>, EX, RX>(
  layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
) => HandlersLayer<Tools, EX, RX>;

/** Raw MCP tool registration is lint-confined to McpHttpServer. */
export class Declaration<out Handler> {
  readonly #handle: Handler;
  readonly #actsAsCallingThread: boolean;
  readonly discoverable: DiscoveryRule;
  private constructor(
    token: typeof builtHere,
    handle: Handler,
    actsAsCallingThread: boolean,
    discoverable: DiscoveryRule,
  ) {
    refuseOutsideConstruction(token);
    this.#handle = handle;
    this.discoverable = discoverable;
    this.#actsAsCallingThread = actsAsCallingThread;
  }
  static {
    declare = (handle, actsAsCallingThread, discoverable) =>
      new Declaration(builtHere, handle, actsAsCallingThread, discoverable);
    checkedHandler = Struct.lambda<CheckedHandler>((declaration) => declaration.#handle);
    actsAsCallingThreadOf = (declaration) => declaration.#actsAsCallingThread;
  }
}

const writeDenial = (scope: McpInvocationContext.McpInvocationScope, workspace = true) =>
  workspace && scope.workspaceAccess === "read_only"
    ? "This tool changes the environment, and this run has read-only workspace access."
    : scope.client?.access === "read-only"
      ? "This tool changes the environment, and this MCP client was approved for read-only access."
      : undefined;

export const canWrite: DiscoveryRule = (scope) => writeDenial(scope) === undefined;
export const canActAsCaller: DiscoveryRule = (scope) =>
  scope.thread !== undefined && canWrite(scope);
const unfenced: DiscoveryRule = (scope) =>
  fencingLinkOrigin({ scope, caller: scope.discoveryThread }) === undefined;

const requireWriteAccess = (workspace = true) =>
  McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((scope) => {
      const message = writeDenial(scope, workspace);
      return message === undefined
        ? Effect.void
        : Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message }));
    }),
  );

const liveWritingCaller = (workspace?: boolean) =>
  requireWriteAccess(workspace).pipe(Effect.andThen(loadCaller()), Effect.tap(assertLiveCaller));

const writingCaller = liveWritingCaller();

const orchestratingCaller = requireWriteAccess().pipe(
  Effect.andThen(readCaller()),
  Effect.tap(assertLiveCaller),
);

const requireThreadCaller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
);

export interface AccessOptions {
  readonly capability?: McpInvocationContext.McpCapability;
  readonly allowSubagents?: false;
}

const matchesAccessOptions = (
  scope: McpInvocationContext.McpInvocationScope,
  options?: AccessOptions,
) =>
  (options?.allowSubagents !== false || scope.thread?.subagent !== true) &&
  (options?.capability === undefined || scope.capabilities.has(options.capability));

const forbidSubagent = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.thread?.subagent === true
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Delegated subagents cannot invoke this tool.",
          }),
        )
      : Effect.void,
  ),
);

export function reads<P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
): Declaration<(params: P) => Effect.Effect<A, E, R>>;
export function reads<P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options: { readonly allowSubagents: false },
): Declaration<
  (
    params: P,
  ) => Effect.Effect<A, E | OrchestratorMcpFailure, R | McpInvocationContext.McpInvocationContext>
>;
export function reads<P, A, E, R, const C extends McpInvocationContext.McpCapability>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options: { readonly capability: C; readonly allowSubagents?: false },
): Declaration<
  (
    params: P,
  ) => Effect.Effect<
    A,
    E | OrchestratorMcpFailure | McpInvocationContext.McpCapabilityError<C>,
    R | McpInvocationContext.McpInvocationContext
  >
>;
export function reads<P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: AccessOptions,
) {
  if (
    options === undefined ||
    (options.allowSubagents === undefined && options.capability === undefined)
  ) {
    return declare(
      (params: P) => handle(params),
      false,
      () => true,
    );
  }
  const capability = options.capability;
  return declare(
    (params: P) =>
      Effect.gen(function* () {
        if (options.allowSubagents === false) yield* forbidSubagent;
        if (capability !== undefined) yield* McpInvocationContext.requireMcpCapability(capability);
        return yield* handle(params);
      }),
    false,
    (scope) => matchesAccessOptions(scope, options),
  );
}

// A burst of history reads can occupy all four SQLite readers. Leave two available for Cockpit.
const historyReads = Semaphore.makeUnsafe(2);

export const readsHistory = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  reads((params: P) => historyReads.withPermits(1)(handle(params)));

export function readsAsCaller<P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: { readonly allowSubagents?: false },
): Declaration<
  (
    params: P,
  ) => Effect.Effect<A, E | OrchestratorMcpFailure, R | McpInvocationContext.McpInvocationContext>
>;
export function readsAsCaller<P, A, E, R, const C extends McpInvocationContext.McpCapability>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options: { readonly capability: C; readonly allowSubagents?: false },
): Declaration<
  (
    params: P,
  ) => Effect.Effect<
    A,
    E | OrchestratorMcpFailure | McpInvocationContext.McpCapabilityError<C>,
    R | McpInvocationContext.McpInvocationContext
  >
>;
export function readsAsCaller<P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: AccessOptions,
) {
  const capability = options?.capability;
  return declare(
    (params: P) =>
      Effect.gen(function* () {
        yield* requireThreadCaller;
        if (options?.allowSubagents === false) yield* forbidSubagent;
        if (capability !== undefined) yield* McpInvocationContext.requireMcpCapability(capability);
        return yield* handle(params);
      }),
    true,
    (scope) => scope.thread !== undefined && matchesAccessOptions(scope, options),
  );
}

export const actsAsCaller = <P, A, E, R>(
  handle: (params: P, activeRunId: RunId | null) => Effect.Effect<A, E, R>,
  options?: { readonly allowSubagents?: false },
) =>
  declare(
    (params: P) =>
      Effect.gen(function* () {
        yield* requireThreadCaller;
        if (options?.allowSubagents === false) yield* forbidSubagent;
        const { caller } = yield* writingCaller;
        return yield* handle(params, caller?.activeRunId ?? null);
      }),
    true,
    (scope) => canActAsCaller(scope) && matchesAccessOptions(scope, options),
  );

export const reportsAsCaller = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: { readonly allowSubagents?: false },
) =>
  declare(
    (params: P) =>
      Effect.gen(function* () {
        yield* requireThreadCaller;
        if (options?.allowSubagents === false) yield* forbidSubagent;
        yield* liveWritingCaller(false);
        return yield* handle(params);
      }),
    true,
    (scope) =>
      scope.thread !== undefined &&
      writeDenial(scope, false) === undefined &&
      matchesAccessOptions(scope, options),
  );

/**
 * Changes something that belongs to no thread, such as a pending upload. Work a linked
 * environment started may not: none of it carries the link's origin, so none of it is that link's.
 */
export const writes = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: {
    /** Whether a linked caller may make it, as for uploads its own sends need. */
    readonly linkedCallers?: "allowed";
  },
) =>
  declare(
    (params: P) =>
      orchestratingCaller.pipe(
        Effect.tap((caller) =>
          options?.linkedCallers === "allowed"
            ? Effect.void
            : assertNotLinked(caller, "change what this environment has"),
        ),
        Effect.flatMap(() => handle(params)),
      ),
    false,
    (scope) =>
      canWrite(scope) &&
      hasOrchestrationCapability(scope) &&
      (options?.linkedCallers === "allowed" || unfenced(scope)),
  );

/** Requires handler capability checks, not thread control; linked work is refused the same way. */
export const writesWithCapability = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  threads?: (params: P) => ReadonlyArray<ThreadId | undefined>,
) =>
  declare(
    (params: P) =>
      writingCaller.pipe(
        Effect.tap((caller) => assertNotLinked(caller, "start work here that is not its link's")),
        Effect.flatMap(() =>
          threads === undefined
            ? handle(params)
            : checkedHandler(writesThreads(threads, handle))(params),
        ),
      ),
    false,
    (scope) => canWrite(scope) && unfenced(scope),
  );

export const writesThreads = <P, A, E, R>(
  threads: (params: P) => ReadonlyArray<ThreadId | undefined>,
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: { readonly allowSubagents?: false },
) =>
  declare(
    (params: P) =>
      Effect.gen(function* () {
        if (options?.allowSubagents === false) yield* forbidSubagent;
        const caller = yield* writingCaller;
        const others = threads(params).filter(
          (threadId): threadId is ThreadId =>
            threadId !== undefined && threadId !== caller.scope.thread?.threadId,
        );
        const siblings = yield* siblingSeats(
          caller.threads,
          others.length === 0 ? undefined : caller.caller,
        );
        for (const threadId of others) {
          // Fenced before the mode check, whose refusal names the target and its modes.
          const { shell: target } = yield* loadFencedShell(
            caller.threads,
            Effect.succeed(siblings),
            threadId,
            unavailable,
          );
          if (target === null) {
            // Handlers word a missing thread differently, so a seat gets one answer for both.
            if (siblings.exist)
              return yield* targetNotFound(caller.threads, caller.scope, siblings, threadId);
            continue;
          }
          yield* assertTargetWithinLimits(caller.limits, target);
          yield* assertSameLink(caller, target);
        }
        // Modes can rise after this check; the orchestrator rechecks under lock and records refusal before handlers wrap errors.
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        return yield* handle(params).pipe(
          Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              Effect.fail<E | OrchestratorMcpFailure>(
                refusal === undefined ? error : escalationDenied(refusal),
              ),
            ),
          ),
        );
      }),
    false,
    (scope) => canWrite(scope) && matchesAccessOptions(scope, options),
  );

/** A tool that changes `threadId`, or the caller's own thread when it is omitted. */
export const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: { readonly allowSubagents?: false },
) => writesThreads((params: P) => [params.threadId], handle, options);

const escalationDenied = (refusal: DispatchModeRefusal) =>
  new OrchestratorMcpFailure({
    code:
      refusal.mode === "runtime"
        ? "runtime_mode_escalation_denied"
        : "interaction_mode_escalation_denied",
    message: `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's. Its user changed it while this call ran.`,
  });

export interface StartedModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The linked environment the caller acts for. The thread must carry it. */
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
}

/**
 * Starts threads with the modes `modes` requests, which may not be broader
 * than the caller's. `linked` says what a linked caller gets: threads stamped
 * with its `linkOrigin`, or a refusal where the tool cannot carry one.
 */
export const startsThreads = <P, A, E, R>(
  modes: (params: P) => {
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
  handle: (params: P, modes: StartedModes) => Effect.Effect<A, E, R>,
  linked: "stamped" | { readonly refused: string },
) => {
  const started = Effect.fn("McpToolAccess.started")(function* (caller: Caller, params: P) {
    const requested = modes(params);
    return {
      runtimeMode: yield* resolveRuntimeMode(caller.limits.runtimeMode, requested.runtimeMode),
      interactionMode: yield* resolveInteractionMode(
        caller.limits.interactionMode,
        requested.interactionMode,
      ),
      linkOrigin: callerLinkOrigin(caller),
    } satisfies StartedModes;
  });
  return declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        if (linked !== "stamped") yield* assertNotLinked(caller, linked.refused);
        return yield* handle(params, yield* started(caller, params));
      }),
    false,
    (scope) => canWrite(scope) && (linked === "stamped" || unfenced(scope)),
  );
};

/** One tool with two access rules, picked per call, such as create versus update. */
export const either = <P, A, E, R, A2, E2, R2>(
  useFirst: (params: P) => boolean,
  first: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  second: Declaration<(params: P) => Effect.Effect<A2, E2, R2>>,
) =>
  declare(
    (params: P): Effect.Effect<A | A2, E | E2, R | R2> =>
      useFirst(params) ? checkedHandler(first)(params) : checkedHandler(second)(params),
    // Each branch still runs its own checks, a thread-only branch included.
    false,
    (scope) => first.discoverable(scope) || second.discoverable(scope),
  );

const fullAccessRequired =
  "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.";
const changesEnvironment = "change projects or environment settings";

const checkEnvironmentWrite = (linkedCallers?: "allowed") =>
  orchestratingCaller.pipe(
    Effect.tap((caller) =>
      linkedCallers === "allowed" ? Effect.void : assertNotLinked(caller, changesEnvironment),
    ),
    Effect.tap((caller) =>
      assertFullAccessNamingLink(caller, fullAccessRequired, changesEnvironment),
    ),
  );

/** Recheck after waits before writing; caller modes may have changed. */
export const writesEnvironment = <P, A, E, R>(
  handle: (
    params: P,
    check: Effect.Effect<Caller, OrchestratorMcpFailure, CheckServices>,
  ) => Effect.Effect<A, E, R>,
  options?: {
    /**
     * Whether a linked caller may make it, as for adding a project: it leaves
     * everything already here as it was.
     */
    readonly linkedCallers?: "allowed";
    readonly allowSubagents?: false;
  },
) => {
  const baseCheck = checkEnvironmentWrite(options?.linkedCallers);
  const check =
    options?.allowSubagents === false ? forbidSubagent.pipe(Effect.andThen(baseCheck)) : baseCheck;
  return declare(
    (params: P) => check.pipe(Effect.flatMap(() => handle(params, check))),
    false,
    (scope) => {
      const limits =
        scope.thread === undefined
          ? McpInvocationContext.clientModeCeiling(scope.client)
          : scope.discoveryThread;
      return (
        canWrite(scope) &&
        hasOrchestrationCapability(scope) &&
        matchesAccessOptions(scope, options) &&
        (options?.linkedCallers === "allowed" || unfenced(scope)) &&
        (limits === undefined || hasFullAccess(limits))
      );
    },
  );
};

type CheckServices = Effect.Services<typeof orchestratingCaller>;

type Declarations<Handlers> = {
  readonly [Name in keyof Handlers]: Declaration<Handlers[Name]> & NotCallable;
};

type NotCallable = { readonly call?: never } & { readonly apply?: never };

export type Handlers<Tools extends Record<string, Tool.Any>> = Declarations<
  Toolkit.HandlersFrom<Tools>
>;

export class HandlersLayer<Tools extends Record<string, Tool.Any>, EX = never, RX = never> {
  readonly #layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>;
  private constructor(
    token: typeof builtHere,
    layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
  ) {
    refuseOutsideConstruction(token);
    this.#layer = layer;
  }
  static {
    handlersLayer = (layer) => new HandlersLayer(builtHere, layer);
  }
  static layer<Tools extends Record<string, Tool.Any>, EX, RX>(
    handlers: HandlersLayer<Tools, EX, RX>,
  ) {
    return handlers.#layer;
  }
}

const checkedHandlers = <Handlers>(declarations: Declarations<Handlers>): Handlers =>
  Struct.map(declarations, checkedHandler);

/** A tool that acts as its calling thread must be hidden from outside clients. */
const registerDiscovery = Effect.fn("McpToolAccess.registerDiscovery")(function* <
  Tools extends Record<string, Tool.Any>,
>(toolkit: Toolkit.Toolkit<Tools>, declarations: Handlers<Tools>) {
  const discovery = Option.getOrUndefined(yield* Effect.serviceOption(Discovery));
  for (const [name, declaration] of Object.entries<Declaration<unknown>>(declarations)) {
    discovery?.set(name, declaration.discoverable);
    const tool = toolkit.tools[name];
    if (tool === undefined || !actsAsCallingThreadOf(declaration)) continue;
    if (
      !McpInvocationContext.isThreadOnlyPredicate(
        Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen),
      )
    )
      return yield* Effect.die(
        `${name} acts as its calling thread, so outside clients must not be offered it.`,
      );
  }
});

export const toLayer = <Tools extends Record<string, Tool.Any>, EX = never, RX = never>(
  toolkit: Toolkit.Toolkit<Tools>,
  build: Handlers<Tools> | Effect.Effect<Handlers<Tools>, EX, RX>,
): HandlersLayer<Tools, EX, Exclude<RX, Scope.Scope>> => {
  // Checked as soon as they are given, so a forged declaration fails here.
  const withDeclarations = (declarations: Handlers<Tools>) =>
    registerDiscovery(toolkit, declarations).pipe(Effect.as(checkedHandlers(declarations)));
  return handlersLayer(
    toolkit.toLayer(
      Effect.isEffect(build) ? Effect.flatMap(build, withDeclarations) : withDeclarations(build),
    ),
  );
};
