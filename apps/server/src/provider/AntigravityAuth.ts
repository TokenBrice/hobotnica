import {
  ProviderSetupError,
  type AntigravityAuthMethod,
  type ProviderAuthMethod,
  type ProviderAuthState,
  type ProviderInstanceId,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import {
  AGY_CLI_IMPORT_METHOD_ID,
  antigravityLoginResponse,
  clearAntigravityCredentialOrigin,
  clearImportedAntigravityToken,
  importAgyCliTokenToProfile,
  inspectAgyCliTokenFile,
  isAntigravitySignInRequiredError,
  parseAntigravityAuthorizationUrl,
  readAntigravityCredentialOrigin,
  resolveAgyCliTokenPath,
  restoreAntigravityTokenBackup,
  type AntigravityAuthorizationUrl,
} from "./antigravityAuthSupport.ts";
import {
  forwardAntigravityCallback,
  validateAntigravityCallbackUrl,
} from "./antigravityCallback.ts";
import type { ProviderAuthController } from "./ProviderAuthService.ts";

const AUTH_TIMEOUT_MS = 300_000;
// Once initialized, a healthy agent shows the Google link within seconds; its bundled Python has no
// IPv4 fallback, so broken IPv6 stalls each Google request. Startup is timed separately: the
// one-file runtime unpacks on every launch (about a minute on Windows) before it answers initialize.
const NO_RESPONSE_HINT_MS = 30_000;
const STARTUP_HINT_MS = 90_000;
const NOT_STARTED_MESSAGE =
  "Antigravity has not started after 90 seconds. Its runtime may be stuck starting on this machine.";
const NOT_RESPONDING_MESSAGE =
  "Antigravity did not respond. Its runtime may not run on this machine.";
const NO_RESPONSE_MESSAGE =
  "Antigravity has not reached Google after 30 seconds. Check this machine's network connection. Broken IPv6 is a common cause.";
const UNREACHABLE_MESSAGE =
  "Antigravity could not reach Google. Check this machine's network connection, then start sign-in again.";
const FORWARDING_FAILED_MESSAGE = "Could not deliver the sign-in response. Start sign-in again.";
const LOGIN_CODE_FIELD = "code";
const isSetupError = Schema.is(ProviderSetupError);
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isAcpProcessExitedError = Schema.is(AcpErrors.AcpProcessExitedError);
const isAcpTransportError = Schema.is(AcpErrors.AcpTransportError);

interface AuthSnapshot {
  readonly ownerSessionId: string | null;
  readonly state: ProviderAuthState;
  readonly codeLogin?: boolean;
}

interface AuthFlow {
  readonly id: string;
  readonly methodId: string;
  readonly ownerSessionId: string;
  readonly expiresAtMillis: number;
  state: ProviderAuthState;
  pending: AntigravityAuthorizationUrl | undefined;
  initialized: boolean;
  callbackSent: boolean;
  codeLogin: boolean;
  submitCode: ((response: string) => Effect.Effect<void>) | undefined;
  fiber: Fiber.Fiber<void> | undefined;
  forwarding: Fiber.Fiber<void, ProviderSetupError> | undefined;
}

interface OwnedProcess {
  readonly stop: Effect.Effect<void>;
  startup: Fiber.Fiber<unknown, unknown> | undefined;
}

export interface AntigravityAuth {
  readonly controller: ProviderAuthController;
  readonly withProcess: <A, E, R>(
    stop: Effect.Effect<void>,
    task: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderSetupError, R | Scope.Scope>;
  /** A session started outside a flow, so an earlier flow's failure no longer describes sign-in. */
  readonly onSignedInElsewhere: Effect.Effect<void>;
}

/** `agy acp --login`: it prints a Google link and reads the code the Antigravity page shows. */
export interface AntigravityCodeLogin {
  readonly submit: (response: string) => Effect.Effect<void>;
  /** Succeeds once the runtime has stored the sign-in. */
  readonly completed: Effect.Effect<void, ProviderSetupError>;
}

export type AntigravityAuthRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  "initialize" | "start" | "request"
>;

export interface AntigravityAuthOptions<
  Runtime extends AntigravityAuthRuntime = AcpSessionRuntime.AcpSessionRuntime["Service"],
> {
  readonly instanceId: ProviderInstanceId;
  readonly authMethod?: AntigravityAuthMethod;
  readonly profileDirectory?: string;
  readonly userHome?: string;
  /** Optional override for the `agy` CLI token path (primarily for tests and config overrides). */
  readonly agyCliTokenPath?: string;
  readonly makeRuntime: (input: {
    readonly onAuthorizationUrl?: (url: string) => Effect.Effect<void, AcpErrors.AcpError>;
    readonly notifyAuthRequired?: boolean;
  }) => Effect.Effect<Runtime, AcpErrors.AcpError | ProviderSetupError, Scope.Scope>;
  readonly onAuthenticated: (
    result: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    runtime: Runtime,
  ) => Effect.Effect<void>;
  /** Optional custom validation hook for imported `agy` CLI tokens. Defaults to runtime verification + `onAuthenticated`. */
  readonly onValidateImportedAuth?: (input: {
    readonly accountEmail?: string;
  }) => Effect.Effect<void, AcpErrors.AcpError | ProviderSetupError, Scope.Scope>;
  readonly onSignedOut: Effect.Effect<void>;
  readonly forwardCallback?: (callback: URL) => Effect.Effect<void, ProviderSetupError>;
  readonly usesBrowser?: boolean;
  /** Undefined when the runtime signs in through ACP `authenticate` and T3's browser helper. */
  readonly codeLogin?: (input: {
    readonly onAuthorizationUrl: (url: string) => Effect.Effect<void, AcpErrors.AcpError>;
  }) => Effect.Effect<
    AntigravityCodeLogin | undefined,
    AcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
}

function methodsEqual(
  left: ReadonlyArray<ProviderAuthMethod> | undefined,
  right: ReadonlyArray<ProviderAuthMethod> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      item.id === other.id &&
      item.name === other.name &&
      item.description === other.description &&
      item.type === other.type &&
      item.accountEmail === other.accountEmail &&
      item.canRemove === other.canRemove
    );
  });
}

function visibleSnapshot(snapshot: AuthSnapshot, ownerSessionId: string): ProviderAuthState {
  if (snapshot.ownerSessionId === null || snapshot.ownerSessionId === ownerSessionId) {
    return snapshot.state;
  }
  const busy = ["starting", "waiting", "verifying"].includes(snapshot.state.phase);
  return {
    ...snapshot.state,
    flowId: null,
    authorizationUrl: null,
    interaction: null,
    expiresAt: null,
    ...(busy ? { message: "Sign-in is in progress in another client." } : {}),
  };
}

function safeAuthFailure(cause: Cause.Cause<unknown>, usesBrowser: boolean): string {
  const error = Cause.findErrorOption(cause);
  if (Option.isSome(error)) {
    if (isSetupError(error.value)) {
      return error.value.detail;
    }
    // The driver wraps a refused runtime's update instruction in a transport error.
    if (isAcpTransportError(error.value) && isSetupError(error.value.cause)) {
      return error.value.cause.detail;
    }
    if (isAcpProcessExitedError(error.value)) {
      const { code, signal } = error.value;
      const reason =
        signal !== undefined
          ? ` after signal ${signal}`
          : code !== undefined
            ? ` with code ${code}`
            : "";
      return `Antigravity exited unexpectedly${reason}. Start sign-in again.`;
    }
    if (isAcpRequestError(error.value)) {
      if (error.value.errorMessage.includes("SUBSCRIPTION_REQUIRED")) {
        return "Google requires an eligible Antigravity subscription for this account.";
      }
      if (/access_denied|denied access|cancelled/i.test(error.value.errorMessage)) {
        return "Google sign-in was not approved. Start sign-in again.";
      }
      if (error.value.method === "session/new" && error.value.code === -32603) {
        return "Antigravity authenticated, but could not initialize a session or load models.";
      }
      if (!usesBrowser && error.value.code === -32602) {
        return "Antigravity rejected the configured credentials. Check the provider settings.";
      }
    }
  }
  return usesBrowser
    ? "Google sign-in failed. Start sign-in again."
    : "Antigravity could not authenticate with the configured credentials.";
}

function safeImportFailure(cause: Cause.Cause<unknown>, usesBrowser: boolean): string {
  const error = Cause.findErrorOption(cause);
  if (Option.isSome(error)) {
    if (isSetupError(error.value)) {
      return error.value.detail;
    }
    if (isAntigravitySignInRequiredError(error.value)) {
      return "The imported agy CLI sign-in was rejected or has expired. Refresh your agy CLI sign-in or sign in with Google.";
    }
  }
  return safeAuthFailure(cause, usesBrowser);
}

export const makeAntigravityAuth = Effect.fn("makeAntigravityAuth")(function* <
  Runtime extends AntigravityAuthRuntime,
>(
  options: AntigravityAuthOptions<Runtime>,
): Effect.fn.Return<AntigravityAuth, never, SecureRandom.SecureRandom | Scope.Scope> {
  const random = yield* SecureRandom.SecureRandom;
  const instanceScope = yield* Scope.Scope;
  const usesBrowser = options.usesBrowser ?? true;
  const authMethod: AntigravityAuthMethod =
    options.authMethod ?? (usesBrowser ? "oauth-personal" : "gemini-api-key");
  const profileDirectory = options.profileDirectory;
  const agyCliTokenPath =
    options.agyCliTokenPath ??
    (options.userHome ? resolveAgyCliTokenPath(options.userHome) : undefined);
  const agyTokenCheckOptions = options.userHome ? { homeDir: options.userHome } : undefined;
  const lock = yield* Semaphore.make(1);
  const closed = yield* Deferred.make<void>();
  const emptyState: ProviderAuthState = {
    instanceId: options.instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
  };
  const snapshot = yield* SubscriptionRef.make<AuthSnapshot>({
    ownerSessionId: null,
    state: emptyState,
  });
  const processes = new Set<OwnedProcess>();
  let activeFlow: AuthFlow | undefined;
  let operation: "idle" | "auth" | "logout" | "cancel" | "closed" = "idle";

  const setupError = (name: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation: name, detail });
  const resolveAuthMethods = Effect.fn("AntigravityAuth.resolveAuthMethods")(
    function* (): Effect.fn.Return<ReadonlyArray<ProviderAuthMethod> | undefined> {
      if (authMethod !== "oauth-personal") return undefined;
      const methods: Array<ProviderAuthMethod> = [
        {
          id: "oauth-personal",
          name: "Sign in with Google",
          description: null,
          type: "agent",
        },
      ];
      if (profileDirectory && agyCliTokenPath) {
        const inspected = yield* inspectAgyCliTokenFile(agyCliTokenPath, agyTokenCheckOptions);
        if (inspected.available) {
          methods.push({
            id: AGY_CLI_IMPORT_METHOD_ID,
            name: "Use agy CLI sign-in",
            description: inspected.accountEmail
              ? `Import your local agy CLI sign-in (${inspected.accountEmail}) into this profile.`
              : "Import your local agy CLI sign-in into this profile.",
            type: "agent",
            ...(inspected.accountEmail ? { accountEmail: inspected.accountEmail } : {}),
          });
        }
      }
      return methods;
    },
  );
  const refreshMethods = Effect.fn("AntigravityAuth.refreshMethods")(function* () {
    const methods = yield* resolveAuthMethods();
    if (methods === undefined) return;
    yield* SubscriptionRef.updateSome(snapshot, (current) =>
      methodsEqual(current.state.methods, methods)
        ? Option.none()
        : Option.some({
            ...current,
            state: { ...current.state, methods },
          }),
    );
  });
  const currentState = (ownerSessionId: string) =>
    SubscriptionRef.get(snapshot).pipe(
      Effect.map((value) => visibleSnapshot(value, ownerSessionId)),
    );
  const publishFlow = Effect.fn("AntigravityAuth.publishFlow")(function* (
    flow: AuthFlow,
    state: ProviderAuthState,
  ) {
    const current = yield* SubscriptionRef.get(snapshot);
    const nextState: ProviderAuthState =
      state.methods !== undefined || current.state.methods === undefined
        ? state
        : { ...state, methods: current.state.methods };
    flow.state = nextState;
    yield* SubscriptionRef.set(snapshot, {
      ownerSessionId: flow.ownerSessionId,
      state: nextState,
      codeLogin: flow.codeLogin,
    });
  });
  const stopOwnedProcesses = Effect.suspend(() =>
    Effect.forEach(
      Array.from(processes),
      (owned) =>
        Effect.gen(function* () {
          if (owned.startup) {
            yield* Fiber.interrupt(owned.startup);
          }
          yield* owned.stop;
        }),
      { discard: true, concurrency: "unbounded" },
    ),
  );

  const withProcess: AntigravityAuth["withProcess"] = (stop, task) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        const owned: OwnedProcess = { stop, startup: undefined };
        const fiber = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (operation !== "idle") {
              return yield* setupError(
                "startProcess",
                "Antigravity sign-in or sign-out is in progress. Try again after it finishes.",
              );
            }
            processes.add(owned);
            yield* Scope.addFinalizer(
              scope,
              Effect.sync(() => {
                processes.delete(owned);
              }),
            );
            const child = yield* restore(task).pipe(Effect.forkIn(scope));
            owned.startup = child;
            return child;
          }),
        );
        // Propagate interruption after the exit wait so concurrent stop waiters stay attached.
        return yield* restore(Fiber.await(fiber)).pipe(
          Effect.flatten,
          Effect.ensuring(Fiber.interrupt(fiber)),
          Effect.ensuring(
            Effect.sync(() => {
              owned.startup = undefined;
            }),
          ),
        );
      }),
    );

  const finishFlow = Effect.fn("AntigravityAuth.finishFlow")(function* (
    flow: AuthFlow,
    result: Exit.Exit<void, unknown>,
  ) {
    const methods = yield* resolveAuthMethods();
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (activeFlow !== flow) return;
        activeFlow = undefined;
        operation = "idle";
        flow.pending = undefined;
        yield* publishFlow(flow, {
          ...flow.state,
          ...(methods ? { methods } : {}),
          phase: Exit.isSuccess(result) ? "succeeded" : "failed",
          authorizationUrl: null,
          expiresAt: null,
          message: Exit.isSuccess(result)
            ? usesBrowser
              ? "Signed in with Google."
              : "Connected to Antigravity."
            : safeAuthFailure(result.cause, usesBrowser),
        });
      }),
    );
  });

  const finishImportFlow = Effect.fn("AntigravityAuth.finishImportFlow")(function* (
    flow: AuthFlow,
    result: Exit.Exit<string | undefined, unknown>,
  ) {
    const methods = yield* resolveAuthMethods();
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (activeFlow !== flow) return;
        activeFlow = undefined;
        operation = "idle";
        flow.pending = undefined;
        const accountEmail = Exit.isSuccess(result) ? result.value : undefined;
        yield* publishFlow(flow, {
          ...flow.state,
          ...(methods ? { methods } : {}),
          phase: Exit.isSuccess(result) ? "succeeded" : "failed",
          authorizationUrl: null,
          expiresAt: null,
          message: Exit.isSuccess(result)
            ? accountEmail
              ? `Signed in with agy CLI (${accountEmail}).`
              : "Signed in with agy CLI."
            : safeImportFailure(result.cause, usesBrowser),
        });
      }),
    );
  });

  const receiveAuthorizationUrl = (flow: AuthFlow, url: string, redirect: "loopback" | "code") =>
    parseAntigravityAuthorizationUrl(url, redirect).pipe(
      Effect.flatMap((authorization) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (activeFlow !== flow || operation !== "auth") return;
            if (flow.pending) {
              if (flow.pending.authorizationUrl === authorization.authorizationUrl) return;
              return yield* new AcpErrors.AcpTransportError({
                detail: "Antigravity started more than one Google sign-in request.",
                cause: undefined,
              });
            }
            flow.pending = authorization;
            flow.codeLogin = redirect === "code";
            yield* publishFlow(flow, {
              ...flow.state,
              phase: "waiting",
              authorizationUrl: authorization.authorizationUrl,
              message:
                redirect === "loopback"
                  ? "Open the Google sign-in link. If you are remote, paste the redirect URL here."
                  : "Open the Google sign-in link, then paste the code from the Antigravity page here.",
            });
          }),
        ),
      ),
    );

  const publishStartingHint = (flow: AuthFlow, delayMs: number, message: string) =>
    Effect.sleep(delayMs).pipe(
      Effect.andThen(
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (activeFlow !== flow || flow.state.phase !== "starting") return;
            yield* publishFlow(flow, { ...flow.state, message });
          }),
        ),
      ),
      Effect.forkScoped,
    );

  const runSignIn = Effect.fn("AntigravityAuth.runSignIn")(
    function* (flow: AuthFlow, stopSessions: Effect.Effect<void, ProviderSetupError>) {
      yield* stopSessions.pipe(Effect.ensuring(stopOwnedProcesses));
      const signedIn = yield* Effect.scoped(
        Effect.gen(function* () {
          const login = yield* (
            options.codeLogin?.({
              onAuthorizationUrl: (url) => receiveAuthorizationUrl(flow, url, "code"),
            }) ?? Effect.undefined
          );
          if (login === undefined) return false;
          flow.submitCode = login.submit;
          yield* login.completed;
          if (profileDirectory) {
            yield* clearAntigravityCredentialOrigin(profileDirectory, agyTokenCheckOptions).pipe(
              Effect.ignore,
            );
          }
          return true;
        }),
      );
      const runtime = yield* options.makeRuntime(
        signedIn
          ? {}
          : { onAuthorizationUrl: (url) => receiveAuthorizationUrl(flow, url, "loopback") },
      );
      const startupHint = yield* publishStartingHint(flow, STARTUP_HINT_MS, NOT_STARTED_MESSAGE);
      // `start` reuses this memoized handshake.
      yield* runtime.initialize();
      flow.initialized = true;
      yield* Fiber.interrupt(startupHint);
      yield* publishStartingHint(flow, NO_RESPONSE_HINT_MS, NO_RESPONSE_MESSAGE);
      const started = yield* runtime.start();
      if (profileDirectory) {
        yield* clearAntigravityCredentialOrigin(profileDirectory, agyTokenCheckOptions).pipe(
          Effect.ignore,
        );
      }
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          if (activeFlow !== flow) return;
          flow.pending = undefined;
          yield* publishFlow(flow, {
            ...flow.state,
            phase: "verifying",
            authorizationUrl: null,
            message: "Checking Antigravity access and models.",
          });
        }),
      );
      yield* options.onAuthenticated(started, runtime);
    },
    (effect, flow, _stopSessions) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: AUTH_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(
              setupError(
                "start",
                flow.state.phase !== "starting"
                  ? "Google sign-in expired. Start sign-in again."
                  : flow.initialized
                    ? UNREACHABLE_MESSAGE
                    : NOT_RESPONDING_MESSAGE,
              ),
            ),
        }),
        Effect.exit,
        Effect.flatMap((result) => finishFlow(flow, result)),
      ),
  );

  const runAgyCliImport = Effect.fn("AntigravityAuth.runAgyCliImport")(
    function* (flow: AuthFlow, stopSessions: Effect.Effect<void, ProviderSetupError>) {
      if (!profileDirectory || !agyCliTokenPath) {
        return yield* setupError(
          "start",
          "Importing an agy CLI sign-in is not configured for this Antigravity profile.",
        );
      }
      yield* stopSessions.pipe(Effect.ensuring(stopOwnedProcesses));
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const imported = yield* importAgyCliTokenToProfile({
            sourcePath: agyCliTokenPath,
            profileDirectory,
            ...(options.userHome ? { homeDir: options.userHome } : {}),
          }).pipe(
            Effect.mapError((cause) =>
              setupError(
                "start",
                cause._tag === "StockT3HomeForbiddenError"
                  ? "Refused to import credentials from the reserved ~/.t3 directory."
                  : cause.message,
              ),
            ),
          );
          let validated = false;
          yield* Effect.onExit(
            restore(
              Effect.scoped(
                Effect.gen(function* () {
                  const methods = yield* resolveAuthMethods();
                  yield* lock.withPermits(1)(
                    Effect.gen(function* () {
                      if (activeFlow !== flow) return;
                      yield* publishFlow(flow, {
                        ...flow.state,
                        ...(methods ? { methods } : {}),
                        phase: "verifying",
                        authorizationUrl: null,
                        message: "Checking imported agy CLI sign-in and models.",
                      });
                    }),
                  );
                  if (options.onValidateImportedAuth) {
                    yield* options.onValidateImportedAuth(
                      imported.accountEmail ? { accountEmail: imported.accountEmail } : {},
                    );
                  } else {
                    const runtime = yield* options.makeRuntime({ notifyAuthRequired: false });
                    yield* runtime.initialize();
                    const started = yield* runtime.start();
                    yield* options.onAuthenticated(started, runtime);
                  }
                  validated = true;
                }),
              ),
            ),
            (exit) =>
              !validated || Exit.isFailure(exit)
                ? restoreAntigravityTokenBackup(
                    profileDirectory,
                    imported.backup,
                    agyTokenCheckOptions,
                  ).pipe(Effect.ignore)
                : Effect.void,
          );
          return imported.accountEmail;
        }),
      );
    },
    (effect, flow, _stopSessions) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: AUTH_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(
              setupError(
                "start",
                "Checking the imported agy CLI sign-in timed out. Try again or sign in with Google.",
              ),
            ),
        }),
        Effect.exit,
        Effect.flatMap((result) => finishImportFlow(flow, result)),
      ),
  );

  const stopFlow = (flow: AuthFlow, phase: "cancelled" | "failed", message: string) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const detached = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (activeFlow !== flow) return false;
            activeFlow = undefined;
            operation = "cancel";
            flow.pending = undefined;
            yield* publishFlow(flow, {
              ...flow.state,
              phase,
              authorizationUrl: null,
              expiresAt: null,
              message,
            });
            return true;
          }),
        );
        if (!detached) return;
        if (flow.forwarding) yield* Fiber.interrupt(flow.forwarding);
        if (flow.fiber) yield* Fiber.interrupt(flow.fiber);
        yield* lock.withPermits(1)(
          Effect.sync(() => {
            if (operation === "cancel") operation = "idle";
          }),
        );
      }),
    );

  const requireFlow = Effect.fn("AntigravityAuth.requireFlow")(function* (
    ownerSessionId: string,
    flowId: string,
    name: string,
  ) {
    const flow = activeFlow;
    if (!flow || flow.id !== flowId || flow.ownerSessionId !== ownerSessionId) {
      return yield* setupError(name, "This sign-in is no longer active in this client.");
    }
    const now = yield* Clock.currentTimeMillis;
    if (now >= flow.expiresAtMillis) {
      return yield* setupError(name, "Google sign-in expired. Start sign-in again.");
    }
    return flow;
  });

  const controller: ProviderAuthController = {
    refreshMethods: refreshMethods(),
    start: Effect.fn("AntigravityAuth.start")(function* (
      ownerSessionId,
      stopSessions = Effect.void,
      methodId,
    ) {
      if (methodId === AGY_CLI_IMPORT_METHOD_ID && authMethod !== "oauth-personal") {
        return yield* setupError(
          "start",
          "Importing an agy CLI sign-in is only supported for Google account authentication.",
        );
      }
      if (
        methodId !== undefined &&
        methodId !== authMethod &&
        methodId !== AGY_CLI_IMPORT_METHOD_ID
      ) {
        return yield* setupError("start", "This Antigravity sign-in method is not available.");
      }
      if (methodId === AGY_CLI_IMPORT_METHOD_ID && (!profileDirectory || !agyCliTokenPath)) {
        return yield* setupError(
          "start",
          "Importing an agy CLI sign-in is not configured for this Antigravity profile.",
        );
      }
      const methods = yield* resolveAuthMethods();
      return yield* lock.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const normalizedMethodId = methodId ?? authMethod;
            if (activeFlow?.ownerSessionId === ownerSessionId && operation === "auth") {
              if (activeFlow.methodId === normalizedMethodId) {
                return activeFlow.state;
              }
              return yield* setupError("start", "Antigravity setup is already in progress.");
            }
            if (operation !== "idle") {
              return yield* setupError("start", "Antigravity setup is already in progress.");
            }
            const flowId = yield* random
              .uuidV4()
              .pipe(
                Effect.mapError(() =>
                  setupError("start", "Could not start Google sign-in. Try again."),
                ),
              );
            const expiresAtMillis = (yield* Clock.currentTimeMillis) + AUTH_TIMEOUT_MS;
            const isImport = methodId === AGY_CLI_IMPORT_METHOD_ID;
            const state: ProviderAuthState = {
              ...emptyState,
              ...(methods ? { methods } : {}),
              phase: "starting",
              flowId,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMillis)),
              message: isImport
                ? "Importing agy CLI sign-in."
                : usesBrowser
                  ? "Starting Google sign-in."
                  : "Checking credentials.",
            };
            const flow: AuthFlow = {
              id: flowId,
              methodId: normalizedMethodId,
              ownerSessionId,
              expiresAtMillis,
              state,
              pending: undefined,
              initialized: false,
              callbackSent: false,
              codeLogin: false,
              submitCode: undefined,
              fiber: undefined,
              forwarding: undefined,
            };
            activeFlow = flow;
            operation = "auth";
            yield* publishFlow(flow, state);
            flow.fiber = yield* (
              isImport ? runAgyCliImport(flow, stopSessions) : runSignIn(flow, stopSessions)
            ).pipe(Effect.interruptible, Effect.forkIn(instanceScope));
            return state;
          }),
        ),
      );
    }),
    complete: Effect.fn("AntigravityAuth.complete")(function* (ownerSessionId, input) {
      const pending = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const flow = yield* requireFlow(ownerSessionId, input.flowId, "complete");
          if (!flow.pending || flow.callbackSent) {
            return yield* setupError(
              "complete",
              flow.callbackSent
                ? "The sign-in response was already sent. Wait for Google to finish."
                : "Wait for the Google sign-in link before you send a redirect URL.",
            );
          }
          const callback = yield* validateAntigravityCallbackUrl(
            options.instanceId,
            flow.pending,
            input.callbackUrl,
          );
          flow.callbackSent = true;
          yield* publishFlow(flow, {
            ...flow.state,
            phase: "verifying",
            authorizationUrl: null,
            message: "Waiting for Google to finish sign-in.",
          });
          const forwarding = yield* (
            options.forwardCallback?.(callback) ??
            forwardAntigravityCallback(options.instanceId, callback)
          ).pipe(
            // stopFlow interrupts this fiber, so it runs from a sibling fiber.
            Effect.tapError(() =>
              stopFlow(flow, "failed", FORWARDING_FAILED_MESSAGE).pipe(
                Effect.forkIn(instanceScope),
              ),
            ),
            Effect.interruptible,
            Effect.forkIn(instanceScope),
          );
          flow.forwarding = forwarding;
          return { flow, forwarding };
        }),
      );
      const forwarded = yield* Fiber.await(pending.forwarding);
      if (Exit.isFailure(forwarded)) {
        return yield* setupError("complete", FORWARDING_FAILED_MESSAGE);
      }
      return pending.flow.state;
    }),
    respond: Effect.fn("AntigravityAuth.respond")(function* (ownerSessionId, input) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const flow = yield* requireFlow(ownerSessionId, input.flowId, "respond");
          if (!flow.pending || !flow.submitCode || flow.callbackSent) {
            return yield* setupError(
              "respond",
              flow.callbackSent
                ? "The sign-in response was already sent. Wait for Google to finish."
                : "Wait for the Google sign-in link before you send a code.",
            );
          }
          const response =
            input.interactionId === flow.id && input.response.type === "credentials"
              ? antigravityLoginResponse(
                  flow.pending,
                  input.response.values[LOGIN_CODE_FIELD] ?? "",
                )
              : undefined;
          if (response === undefined) {
            return yield* setupError(
              "respond",
              "Paste the code from the Antigravity page, or that page's full URL.",
            );
          }
          flow.callbackSent = true;
          yield* flow.submitCode(response);
          yield* publishFlow(flow, {
            ...flow.state,
            phase: "verifying",
            authorizationUrl: null,
            message: "Waiting for Google to finish sign-in.",
          });
          return flow.state;
        }),
      );
    }),
    cancel: Effect.fn("AntigravityAuth.cancel")(function* (ownerSessionId, flowId) {
      const flow = yield* lock.withPermits(1)(requireFlow(ownerSessionId, flowId, "cancel"));
      yield* stopFlow(flow, "cancelled", "Google sign-in was cancelled.");
      return flow.state;
    }),
    logout: Effect.fn("AntigravityAuth.logout")(function* (stopSessions) {
      const task = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const flow = yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (operation !== "idle" && operation !== "auth") {
                return yield* setupError("logout", "Antigravity setup is already stopping.");
              }
              operation = "logout";
              const currentFlow = activeFlow;
              activeFlow = undefined;
              if (currentFlow) {
                currentFlow.pending = undefined;
                yield* publishFlow(currentFlow, {
                  ...currentFlow.state,
                  phase: "cancelled",
                  authorizationUrl: null,
                  expiresAt: null,
                  message: "Google sign-in was cancelled by sign-out.",
                });
              }
              return currentFlow;
            }),
          );
          const stopRemaining = Effect.gen(function* () {
            if (flow?.forwarding) yield* Fiber.interrupt(flow.forwarding);
            if (flow?.fiber) yield* Fiber.interrupt(flow.fiber);
            yield* stopOwnedProcesses;
          });
          const result = yield* restore(
            Effect.gen(function* () {
              yield* stopSessions.pipe(Effect.ensuring(stopRemaining));
              const credentialOrigin = profileDirectory
                ? yield* readAntigravityCredentialOrigin(profileDirectory, agyTokenCheckOptions)
                : undefined;
              if (profileDirectory && credentialOrigin?.origin === "agy-cli-import") {
                yield* clearImportedAntigravityToken(profileDirectory, agyTokenCheckOptions).pipe(
                  Effect.mapError(() =>
                    setupError("logout", "Could not remove the imported agy CLI sign-in."),
                  ),
                );
                yield* options.onSignedOut;
                return "imported" as const;
              }
              const runtime = yield* options.makeRuntime({});
              const initialized = yield* runtime.initialize();
              if (!initialized.agentCapabilities?.auth?.logout) {
                return yield* setupError(
                  "logout",
                  "This Antigravity version does not support sign-out. Update the provider.",
                );
              }
              yield* runtime.request("logout", {});
              if (profileDirectory) {
                yield* clearAntigravityCredentialOrigin(
                  profileDirectory,
                  agyTokenCheckOptions,
                ).pipe(Effect.ignore);
              }
              yield* options.onSignedOut;
              return "native" as const;
            }).pipe(
              Effect.scoped,
              Effect.timeoutOrElse({
                duration: "90 seconds",
                orElse: () => Effect.fail(setupError("logout", "Antigravity sign-out timed out.")),
              }),
            ),
          ).pipe(Effect.exit);
          const methods = yield* resolveAuthMethods();
          yield* lock.withPermits(1)(
            Effect.gen(function* () {
              operation = "idle";
              yield* SubscriptionRef.set(snapshot, {
                ownerSessionId: null,
                state: {
                  ...emptyState,
                  ...(methods ? { methods } : {}),
                  phase: Exit.isSuccess(result) ? "idle" : "failed",
                  message: Exit.isSuccess(result)
                    ? result.value === "imported"
                      ? "Removed imported agy CLI sign-in from this profile."
                      : "Signed out of Google."
                    : "Antigravity sign-out failed. Try again.",
                },
              });
            }),
          );
          if (Exit.isFailure(result)) {
            const failure = Cause.findErrorOption(result.cause);
            return yield* Option.isSome(failure) && isSetupError(failure.value)
              ? failure.value
              : setupError("logout", "Antigravity sign-out failed. Try again.");
          }
          return yield* currentState("");
        }),
      );
      const worker = yield* task.pipe(Effect.forkIn(instanceScope));
      return yield* Fiber.await(worker).pipe(Effect.flatten);
    }),
    subscribe: (ownerSessionId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* refreshMethods();
          return SubscriptionRef.changes(snapshot).pipe(
            Stream.map((value) => {
              const state = visibleSnapshot(value, ownerSessionId);
              return {
                ...state,
                credentialOwner: "provider" as const,
                interaction:
                  state.phase === "waiting" && state.authorizationUrl && state.flowId
                    ? value.codeLogin
                      ? {
                          type: "credentials" as const,
                          id: state.flowId,
                          fields: [
                            {
                              name: LOGIN_CODE_FIELD,
                              label: "Code from the Antigravity page",
                              secret: false,
                            },
                          ],
                        }
                      : {
                          type: "browser" as const,
                          id: state.flowId,
                          url: state.authorizationUrl,
                          requiresConsent: false,
                          acceptsCallback: true,
                        }
                    : null,
              };
            }),
            Stream.interruptWhen(Deferred.await(closed)),
          );
        }),
      ),
    isLogoutPrompt: (text, hasAttachments) => !hasAttachments && text.trim() === "/logout",
  };

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      operation = "closed";
      const flow = activeFlow;
      activeFlow = undefined;
      if (flow) {
        flow.pending = undefined;
        if (flow.forwarding) yield* Fiber.interrupt(flow.forwarding);
        if (flow.fiber) yield* Fiber.interrupt(flow.fiber);
      }
      yield* stopOwnedProcesses;
      yield* Deferred.succeed(closed, undefined);
    }),
  );

  const onSignedInElsewhere = SubscriptionRef.update(snapshot, (value) =>
    activeFlow === undefined &&
    operation === "idle" &&
    (value.state.phase === "failed" || value.state.phase === "cancelled")
      ? {
          ownerSessionId: null,
          state:
            value.state.methods === undefined
              ? emptyState
              : { ...emptyState, methods: value.state.methods },
        }
      : value,
  );

  return { controller, withProcess, onSignedInElsewhere };
});
