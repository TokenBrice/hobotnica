import {
  ProviderSetupError,
  type AntigravityAuthMethod,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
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
} from "./antigravityAuthSupport.ts";
import {
  forwardAntigravityCallback,
  validateAntigravityCallbackUrl,
} from "./antigravityCallback.ts";
import * as ProviderAuthFlow from "@hobotnica/provider-core/server/providerAuthFlow";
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
  const secureRandom = yield* SecureRandom.SecureRandom;
  const usesBrowser = options.usesBrowser ?? true;
  const authMethod: AntigravityAuthMethod =
    options.authMethod ?? (usesBrowser ? "oauth-personal" : "gemini-api-key");
  const profileDirectory = options.profileDirectory;
  const agyCliTokenPath =
    options.agyCliTokenPath ??
    (options.userHome ? resolveAgyCliTokenPath(options.userHome) : undefined);
  const agyTokenCheckOptions = options.userHome ? { homeDir: options.userHome } : undefined;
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

  const runSignIn = Effect.fn("AntigravityAuth.runSignIn")(function* (
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const expired = "Google sign-in expired. Start sign-in again.";
    const verifying = "Waiting for Google to finish sign-in.";
    let authorizationUrl: string | undefined;
    let submitCode: AntigravityCodeLogin["submit"] | undefined;
    const receiveAuthorizationUrl = Effect.fn("AntigravityAuth.receiveAuthorizationUrl")(function* (
      url: string,
      redirect: "loopback" | "code",
    ) {
      const authorization = yield* parseAntigravityAuthorizationUrl(url, redirect);
      if (authorizationUrl !== undefined) {
        if (authorizationUrl === authorization.authorizationUrl) return;
        return yield* new AcpErrors.AcpTransportError({
          detail: "Antigravity started more than one Google sign-in request.",
          cause: undefined,
        });
      }
      authorizationUrl = authorization.authorizationUrl;
      yield* context.setTimeoutMessage(expired);
      if (redirect === "code") {
        yield* context.setInteraction(
          {
            type: "credentials",
            id: context.flowId,
            fields: [
              { name: LOGIN_CODE_FIELD, label: "Code from the Antigravity page", secret: false },
            ],
          },
          Effect.fnUntraced(function* (response) {
            if (response.type !== "credentials" || !submitCode)
              return yield* setupError(
                "respond",
                "Wait for the Google sign-in link before you send a code.",
              );
            const code = antigravityLoginResponse(
              authorization,
              response.values[LOGIN_CODE_FIELD] ?? "",
            );
            if (code === undefined)
              return yield* setupError(
                "respond",
                "Paste the code from the Antigravity page, or that page's full URL.",
              );
            yield* context.verifying(verifying);
            yield* submitCode(code);
          }),
          undefined,
          {
            authorizationUrl,
            message:
              "Open the Google sign-in link, then paste the code from the Antigravity page here.",
          },
        );
      } else {
        yield* context.setInteraction(
          {
            type: "browser",
            id: context.flowId,
            url: authorizationUrl,
            requiresConsent: false,
            acceptsCallback: true,
          },
          undefined,
          {
            verifyingMessage: verifying,
            prepare: (url) =>
              validateAntigravityCallbackUrl(options.instanceId, authorization, url).pipe(
                Effect.map((callback) =>
                  Effect.suspend(
                    () =>
                      options.forwardCallback?.(callback) ??
                      forwardAntigravityCallback(options.instanceId, callback),
                  ).pipe(Effect.mapError(() => setupError("complete", FORWARDING_FAILED_MESSAGE))),
                ),
              ),
          },
          {
            message:
              "Open the Google sign-in link. If you are remote, paste the redirect URL here.",
          },
        );
      }
    });

    yield* context.setTimeoutMessage(NOT_RESPONDING_MESSAGE);
    const clearCredentialOrigin = profileDirectory
      ? clearAntigravityCredentialOrigin(profileDirectory, agyTokenCheckOptions).pipe(Effect.ignore)
      : Effect.void;
    const signedIn = yield* Effect.scoped(
      Effect.gen(function* () {
        const login = yield* (
          options.codeLogin?.({
            onAuthorizationUrl: (url) => receiveAuthorizationUrl(url, "code"),
          }) ?? Effect.undefined
        );
        if (!login) return false;
        submitCode = login.submit;
        yield* login.completed;
        yield* clearCredentialOrigin;
        return true;
      }),
    );
    const runtime = yield* options.makeRuntime(
      signedIn ? {} : { onAuthorizationUrl: (url) => receiveAuthorizationUrl(url, "loopback") },
    );
    const startingHint = (delayMs: number, message: string) =>
      Effect.sleep(delayMs).pipe(
        Effect.andThen(context.setStartingMessage(message)),
        Effect.forkScoped,
      );
    const startupHint = yield* startingHint(STARTUP_HINT_MS, NOT_STARTED_MESSAGE);
    // `start` reuses this memoized handshake.
    yield* runtime.initialize();
    yield* Fiber.interrupt(startupHint);
    if (authorizationUrl === undefined) yield* context.setTimeoutMessage(UNREACHABLE_MESSAGE);
    yield* startingHint(NO_RESPONSE_HINT_MS, NO_RESPONSE_MESSAGE);
    const started = yield* runtime.start();
    yield* clearCredentialOrigin;
    yield* context.setTimeoutMessage(expired);
    yield* context.verifying("Checking Antigravity access and models.");
    yield* options.onAuthenticated(started, runtime);
    return usesBrowser ? "Signed in with Google." : "Connected to Antigravity.";
  });

  const runAgyCliImport = Effect.fn("AntigravityAuth.runAgyCliImport")(function* (
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (!profileDirectory || !agyCliTokenPath) {
      return yield* setupError(
        "start",
        "Importing an agy CLI sign-in is not configured for this Antigravity profile.",
      );
    }
    yield* context.setTimeoutMessage(
      "Checking the imported agy CLI sign-in timed out. Try again or sign in with Google.",
    );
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
        yield* Effect.onError(
          restore(
            Effect.scoped(
              Effect.gen(function* () {
                yield* context.verifying("Checking imported agy CLI sign-in and models.");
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
              }),
            ),
          ),
          () =>
            restoreAntigravityTokenBackup(
              profileDirectory,
              imported.backup,
              agyTokenCheckOptions,
            ).pipe(Effect.ignore),
        );
        return imported.accountEmail
          ? `Signed in with agy CLI (${imported.accountEmail}).`
          : "Signed in with agy CLI.";
      }),
    );
  });

  const logout = Effect.gen(function* () {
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
      return "Removed imported agy CLI sign-in from this profile.";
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
      yield* clearAntigravityCredentialOrigin(profileDirectory, agyTokenCheckOptions).pipe(
        Effect.ignore,
      );
    }
    yield* options.onSignedOut;
    return "Signed out of Google.";
  }).pipe(
    Effect.scoped,
    Effect.catchCause((cause) => {
      const error = Cause.findErrorOption(cause);
      return Effect.fail(
        Option.isSome(error) && isSetupError(error.value)
          ? error.value
          : setupError("logout", "Antigravity sign-out failed. Try again."),
      );
    }),
  );

  const auth = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    methods: resolveAuthMethods(),
    refreshMethodsOnSubscribe: true,
    refreshMethodsAfterAuth: true,
    resolveMethod: Effect.fnUntraced(function* (methodId) {
      if (methodId === AGY_CLI_IMPORT_METHOD_ID) {
        if (authMethod !== "oauth-personal")
          return yield* setupError(
            "start",
            "Importing an agy CLI sign-in is only supported for Google account authentication.",
          );
        if (!profileDirectory || !agyCliTokenPath)
          return yield* setupError(
            "start",
            "Importing an agy CLI sign-in is not configured for this Antigravity profile.",
          );
        return methodId;
      }
      if (methodId !== undefined && methodId !== authMethod)
        return yield* setupError("start", "This Antigravity sign-in method is not available.");
      return authMethod;
    }),
    startingMessage: (methodId) =>
      methodId === AGY_CLI_IMPORT_METHOD_ID
        ? "Importing agy CLI sign-in."
        : usesBrowser
          ? "Starting Google sign-in."
          : "Checking credentials.",
    authenticate: (methodId, context) => {
      const importing = methodId === AGY_CLI_IMPORT_METHOD_ID;
      return (
        importing
          ? runAgyCliImport(context).pipe(
              Effect.provideService(SecureRandom.SecureRandom, secureRandom),
            )
          : runSignIn(context)
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.fail(
            setupError(
              "start",
              importing
                ? safeImportFailure(cause, usesBrowser)
                : safeAuthFailure(cause, usesBrowser),
            ),
          ),
        ),
      );
    },
    logout,
    logoutInInstanceScope: true,
    logoutTimeout: {
      duration: "90 seconds",
      detail: "Antigravity sign-out timed out.",
    },
    stopSessionsOnClose: true,
    timeoutMs: AUTH_TIMEOUT_MS,
  });

  return {
    controller: {
      start: auth.start,
      complete: auth.complete,
      respond: auth.respond,
      cancel: auth.cancel,
      logout: auth.logout,
      subscribe: auth.subscribe,
      refreshMethods: auth.refreshMethods,
      isLogoutPrompt: (text, hasAttachments) => !hasAttachments && text.trim() === "/logout",
    },
    withProcess: (stop, task) => auth.withAccess(task, stop),
    onSignedInElsewhere: auth.clearStaleFailure,
  };
});
