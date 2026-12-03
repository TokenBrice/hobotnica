// @effect-diagnostics-next-line nodeBuiltinImport:off - Tests verify POSIX file modes and symlinks for agy CLI token import fixtures.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { assert, it } from "@effect/vitest";
import {
  AntigravitySettings,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  type AntigravityAuthMethod,
  type ProviderAuthState,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { symlinksSupported } from "@hobotnica/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as AcpErrors from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/compat";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  makeAntigravityAuth,
  type AntigravityAuth,
  type AntigravityAuthRuntime,
} from "./AntigravityAuth.ts";
import { makeAntigravityProvider } from "./AntigravityProvider.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import {
  AGY_CLI_IMPORT_METHOD_ID,
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  readAntigravityCredentialOrigin,
  readProfileAccountEmail,
  resolveAgyCliTokenPath,
} from "./antigravityAuthSupport.ts";
import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";

const instanceId = ProviderInstanceId.make("antigravity-auth-test");
const owner = "t3-auth-session-owner";
const otherOwner = "t3-auth-session-other";
const authorizationUrl =
  "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=test-state";
const callbackUrl = "http://127.0.0.1:51234/?state=test-state&code=test-code";
const loginUrl =
  "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=login-state";

const initialized = {
  protocolVersion: 1,
  authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
  agentCapabilities: { auth: { logout: {} } },
} satisfies AcpSchema.InitializeResponse;
const started: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
  sessionId: "native-session",
  initializeResult: initialized,
  sessionSetupResult: {
    sessionId: "native-session",
    models: {
      currentModelId: "gemini-test",
      availableModels: [{ modelId: "gemini-test", name: "Gemini test" }],
    },
  },
  modelConfigId: "model",
};

const phase = (auth: AntigravityAuth, value: ProviderAuthState["phase"], sessionId = owner) =>
  auth.controller.subscribe(sessionId).pipe(
    Stream.filter((state) => state.phase === value),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const makeHarness = Effect.fn("makeAuthTestHarness")(function* (
  options: {
    readonly interactive?: boolean;
    readonly authorizationUrls?: ReadonlyArray<string>;
    readonly supportsLogout?: boolean;
    readonly beforeInitialize?: Effect.Effect<void>;
    readonly forwardCallback?: Effect.Effect<void, ProviderSetupError>;
    readonly codeLogin?: boolean;
    readonly authMethod?: AntigravityAuthMethod;
    readonly profileDirectory?: string;
    readonly userHome?: string;
    readonly agyCliTokenPath?: string;
    readonly onValidateImportedAuth?: (input: {
      readonly accountEmail?: string;
    }) => Effect.Effect<void, AcpErrors.AcpError | ProviderSetupError, Scope.Scope>;
  } = {},
) {
  const loginCodes: string[] = [];
  const loginCode = yield* Deferred.make<void>();
  const authenticated = yield* Deferred.make<void, AcpErrors.AcpError>();
  const discovered = yield* Deferred.make<void, AcpErrors.AcpError>();
  const closed = yield* Deferred.make<void>();
  const authenticateCalled = yield* Deferred.make<void>();
  const events: string[] = [];
  let receiveAuthorizationUrl:
    | ((url: string) => Effect.Effect<void, AcpErrors.AcpError>)
    | undefined;
  let forwarded = 0;
  let catalog = ["previous-account-model"];
  const auth = yield* makeAntigravityAuth({
    instanceId,
    ...(options.authMethod ? { authMethod: options.authMethod } : {}),
    ...(options.profileDirectory ? { profileDirectory: options.profileDirectory } : {}),
    ...(options.userHome ? { userHome: options.userHome } : {}),
    ...(options.agyCliTokenPath ? { agyCliTokenPath: options.agyCliTokenPath } : {}),
    ...(options.onValidateImportedAuth
      ? { onValidateImportedAuth: options.onValidateImportedAuth }
      : {}),
    makeRuntime: (input) =>
      Effect.gen(function* () {
        receiveAuthorizationUrl = input.onAuthorizationUrl;
        events.push("process-open");
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            events.push("process-close");
            yield* Deferred.succeed(closed, undefined);
          }),
        );
        // Like AcpSessionRuntime, `start` reuses one memoized initialize handshake.
        const initialize = yield* Effect.cached(
          Effect.gen(function* () {
            events.push("initialize");
            yield* options.beforeInitialize ?? Effect.void;
            return options.supportsLogout === false
              ? { ...initialized, agentCapabilities: {} }
              : initialized;
          }),
        );
        return {
          initialize: () => initialize,
          start: () =>
            Effect.gen(function* () {
              yield* initialize;
              events.push("authenticate");
              yield* Deferred.succeed(authenticateCalled, undefined);
              if (options.interactive !== false && input.onAuthorizationUrl) {
                for (const url of options.authorizationUrls ?? [authorizationUrl]) {
                  yield* input.onAuthorizationUrl(url);
                }
              }
              yield* Deferred.await(authenticated);
              events.push("session-new");
              yield* Deferred.await(discovered);
              return started;
            }),
          request: (method) =>
            Effect.sync(() => {
              events.push(method);
              return {};
            }),
        } satisfies AntigravityAuthRuntime;
      }),
    onAuthenticated: () =>
      Effect.sync(() => {
        catalog = ["gemini-test"];
        events.push("catalog-published");
      }),
    onSignedOut: Effect.sync(() => {
      catalog = [];
      events.push("catalog-cleared");
    }),
    forwardCallback: () =>
      options.forwardCallback ??
      Effect.sync(() => {
        forwarded += 1;
      }),
    codeLogin: ({ onAuthorizationUrl }) =>
      Effect.gen(function* () {
        if (!options.codeLogin) return undefined;
        events.push("login-open");
        yield* Effect.addFinalizer(() => Effect.sync(() => events.push("login-close")));
        yield* onAuthorizationUrl(loginUrl);
        return {
          submit: (response: string) =>
            Effect.sync(() => loginCodes.push(response)).pipe(
              Effect.andThen(Deferred.succeed(loginCode, undefined)),
              Effect.asVoid,
            ),
          completed: Deferred.await(loginCode),
        };
      }),
  });
  return {
    auth,
    authenticated,
    discovered,
    closed,
    authenticateCalled,
    events,
    catalog: () => catalog,
    forwarded: () => forwarded,
    loginCodes,
    receiveAuthorizationUrl: (url: string) =>
      Effect.suspend(() =>
        receiveAuthorizationUrl
          ? receiveAuthorizationUrl(url)
          : Effect.die("Authorization URL receiver is not ready."),
      ),
  };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AntigravityAuth", (it) => {
  it.effect("accepts a delayed duplicate after callback completion starts", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const state = yield* harness.auth.controller.start(owner);
      yield* phase(harness.auth, "waiting");
      yield* harness.auth.controller.complete(owner, {
        flowId: state.flowId!,
        callbackUrl,
      });

      yield* harness.receiveAuthorizationUrl(authorizationUrl);

      yield* Deferred.succeed(harness.authenticated, undefined);
      yield* Deferred.succeed(harness.discovered, undefined);
      yield* phase(harness.auth, "succeeded");
    }),
  );

  it.effect("signs in through the CLI's code login, then authenticates a fresh process", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ codeLogin: true });
      const state = yield* harness.auth.controller.start(owner);
      const waiting = yield* phase(harness.auth, "waiting");
      assert.equal(waiting.authorizationUrl, loginUrl);
      assert.equal(waiting.interaction?.type, "credentials");
      const respond = (code: string) =>
        harness.auth.controller.respond!(owner, {
          instanceId,
          flowId: state.flowId!,
          interactionId: state.flowId!,
          response: { type: "credentials", values: { code } },
        });
      for (const invalid of [callbackUrl, "two words", ""]) {
        assert.isTrue(Exit.isFailure(yield* respond(invalid).pipe(Effect.exit)), invalid);
      }
      assert.equal((yield* respond("4/0Ab-code")).phase, "verifying");
      assert.deepEqual(harness.loginCodes, ["4/0Ab-code"]);

      yield* Deferred.succeed(harness.authenticated, undefined);
      yield* Deferred.succeed(harness.discovered, undefined);
      yield* phase(harness.auth, "succeeded");
      assert.deepEqual(harness.events, [
        "login-open",
        "login-close",
        "process-open",
        "initialize",
        "authenticate",
        "session-new",
        "catalog-published",
        "process-close",
      ]);
    }),
  );

  it.effect("rejects a different second authorization URL", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        authorizationUrls: [authorizationUrl, `${authorizationUrl}&scope=another-request`],
      });
      yield* harness.auth.controller.start(owner);

      const failed = yield* phase(harness.auth, "failed");
      assert.isNull(failed.authorizationUrl);
      assert.deepEqual(harness.catalog(), ["previous-account-model"]);
    }),
  );

  it.effect("keeps a remote flow private and waits for native auth and catalog discovery", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const state = yield* harness.auth.controller.start(owner);
      assert.isNotNull(state.flowId);
      const waiting = yield* phase(harness.auth, "waiting");
      assert.equal(waiting.authorizationUrl, authorizationUrl);

      const other = yield* phase(harness.auth, "waiting", otherOwner);
      assert.isNull(other.authorizationUrl);
      assert.isNull(other.flowId);
      const stolen = yield* harness.auth.controller
        .complete(otherOwner, { flowId: state.flowId!, callbackUrl })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(stolen));
      assert.equal(harness.forwarded(), 0);

      const verifying = yield* harness.auth.controller.complete(owner, {
        flowId: state.flowId!,
        callbackUrl,
      });
      assert.equal(verifying.phase, "verifying");
      assert.equal(harness.forwarded(), 1);
      assert.deepEqual(harness.catalog(), ["previous-account-model"]);

      yield* Deferred.succeed(harness.authenticated, undefined);
      yield* Deferred.succeed(harness.discovered, undefined);
      const succeeded = yield* phase(harness.auth, "succeeded");
      assert.deepEqual(harness.catalog(), ["gemini-test"]);
      assert.isNull(succeeded.authorizationUrl);
      assert.isNull(succeeded.expiresAt);
      assert.equal(harness.events.at(-1), "process-close");
    }),
  );

  it.effect(
    "distinguishes a post-authentication session failure without exposing its payload",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.auth.controller.start(owner);
        yield* phase(harness.auth, "waiting");
        yield* Deferred.succeed(harness.authenticated, undefined);
        yield* Deferred.fail(
          harness.discovered,
          new AcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: `Internal error ${callbackUrl}`,
            method: "session/new",
          }),
        );
        const failed = yield* phase(harness.auth, "failed");
        assert.equal(
          failed.message,
          "Antigravity authenticated, but could not initialize a session or load models.",
        );
        assert.isNull(failed.authorizationUrl);
        assert.deepEqual(harness.catalog(), ["previous-account-model"]);
        yield* Deferred.await(harness.closed);
      }),
  );

  it.effect("does not call callback HTTP success a successful Google sign-in", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const state = yield* harness.auth.controller.start(owner);
      yield* phase(harness.auth, "waiting");
      yield* harness.auth.controller.complete(owner, { flowId: state.flowId!, callbackUrl });
      yield* Deferred.fail(
        harness.authenticated,
        AcpErrors.AcpRequestError.internalError(`access_denied ${callbackUrl}`),
      );
      const failed = yield* phase(harness.auth, "failed");
      assert.include(failed.message ?? "", "not approved");
      assert.notInclude(failed.message ?? "", "test-code");
      assert.isNull(failed.authorizationUrl);
      assert.deepEqual(harness.catalog(), ["previous-account-model"]);
      yield* Deferred.await(harness.closed);
    }),
  );

  it.effect("says Antigravity exited when its process dies during sign-in", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ interactive: false });
      yield* harness.auth.controller.start(owner);
      yield* Deferred.await(harness.authenticateCalled);
      yield* Deferred.fail(
        harness.authenticated,
        new AcpErrors.AcpProcessExitedError({
          signal: "SIGILL",
          stderr: `runtime crashed ${callbackUrl}`,
        }),
      );
      const failed = yield* phase(harness.auth, "failed");
      assert.include(failed.message ?? "", "exited");
      assert.include(failed.message ?? "", "SIGILL");
      assert.notInclude(failed.message ?? "", "Google sign-in failed");
      assert.notInclude(failed.message ?? "", "runtime crashed");
    }),
  );

  it.effect("keeps the runtime update instruction when the runtime is refused", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ interactive: false });
      yield* harness.auth.controller.start(owner);
      yield* Deferred.await(harness.authenticateCalled);
      const detail = "Antigravity 1.5.0 only serves allowlisted editors, not T3 Code.";
      yield* Deferred.fail(
        harness.authenticated,
        new AcpErrors.AcpTransportError({
          detail,
          cause: new ProviderSetupError({ instanceId, operation: "runtime", detail }),
        }),
      );
      assert.equal((yield* phase(harness.auth, "failed")).message, detail);
    }),
  );

  it.effect("tells the user when the agent cannot reach Google", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ interactive: false });
      yield* harness.auth.controller.start(owner);
      yield* Deferred.await(harness.authenticateCalled);

      yield* TestClock.adjust("30 seconds");
      const stalled = yield* harness.auth.controller.subscribe(owner).pipe(
        Stream.filter((state) => state.message?.includes("Broken IPv6") === true),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(stalled.phase, "starting");

      yield* TestClock.adjust("270 seconds");
      const failed = yield* phase(harness.auth, "failed");
      assert.include(failed.message ?? "", "could not reach Google");

      yield* harness.auth.onSignedInElsewhere;
      const cleared = yield* phase(harness.auth, "idle");
      assert.isNull(cleared.message);
    }),
  );

  it.effect("does not blame the network while the runtime is still starting", () =>
    Effect.gen(function* () {
      const initializing = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        interactive: false,
        beforeInitialize: Deferred.succeed(initializing, undefined).pipe(
          Effect.andThen(Deferred.await(ready)),
        ),
      });
      const hasHint = harness.auth.controller.subscribe(owner).pipe(
        Stream.runHead,
        Effect.map((state) => Option.getOrThrow(state).message?.includes("Broken IPv6") === true),
      );
      yield* harness.auth.controller.start(owner);
      yield* Deferred.await(initializing);

      // A one-file runtime can take about a minute to unpack before it answers initialize.
      yield* TestClock.adjust("60 seconds");
      assert.isFalse(yield* hasHint);

      yield* Deferred.succeed(ready, undefined);
      yield* Deferred.await(harness.authenticateCalled);
      yield* TestClock.adjust("29 seconds");
      assert.isFalse(yield* hasHint);

      yield* TestClock.adjust("1 second");
      const stalled = yield* harness.auth.controller.subscribe(owner).pipe(
        Stream.filter((state) => state.message?.includes("Broken IPv6") === true),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(stalled.phase, "starting");
    }),
  );

  it.effect("does not blame the network when the runtime never answers initialize", () =>
    Effect.gen(function* () {
      const initializing = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        beforeInitialize: Deferred.succeed(initializing, undefined).pipe(
          Effect.andThen(Effect.never),
        ),
      });
      yield* harness.auth.controller.start(owner);
      yield* Deferred.await(initializing);
      const blamesNetwork = /reach(ed)? Google|network|ipv6/i;

      yield* TestClock.adjust("90 seconds");
      const stalled = yield* harness.auth.controller.subscribe(owner).pipe(
        Stream.filter((state) => state.message !== "Starting Google sign-in."),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(stalled.phase, "starting");
      assert.notMatch(stalled.message ?? "", blamesNetwork);
      assert.match(stalled.message ?? "", /not started|stuck/i);

      yield* TestClock.adjust("210 seconds");
      const failed = yield* phase(harness.auth, "failed");
      assert.notMatch(failed.message ?? "", blamesNetwork);
      assert.match(failed.message ?? "", /not respond|may not run/i);
    }),
  );

  it.effect("keeps the expired message once the Google link was shown", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.auth.controller.start(owner);
      yield* phase(harness.auth, "waiting");

      yield* TestClock.adjust("300 seconds");
      const failed = yield* phase(harness.auth, "failed");
      assert.equal(failed.message, "Google sign-in expired. Start sign-in again.");
    }),
  );

  it.effect("accepts direct local or cached completion without a callback RPC", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ interactive: false });
      yield* harness.auth.controller.start(owner);
      yield* Deferred.succeed(harness.authenticated, undefined);
      yield* Deferred.succeed(harness.discovered, undefined);
      yield* phase(harness.auth, "succeeded");
      assert.equal(harness.forwarded(), 0);
      assert.deepEqual(harness.catalog(), ["gemini-test"]);
    }),
  );

  it.effect("rejects mismatched callbacks without sending any HTTP request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const state = yield* harness.auth.controller.start(owner);
      yield* phase(harness.auth, "waiting");
      for (const invalidUrl of [
        callbackUrl.replace("51234", "51235"),
        callbackUrl.replace("test-state", "wrong-state"),
        callbackUrl.replace("/?", "/other?"),
        `${callbackUrl}&state=test-state`,
      ]) {
        const result = yield* harness.auth.controller
          .complete(owner, { flowId: state.flowId!, callbackUrl: invalidUrl })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(result));
      }
      assert.equal(harness.forwarded(), 0);
      assert.equal((yield* phase(harness.auth, "waiting")).authorizationUrl, authorizationUrl);
      yield* harness.auth.controller.cancel(owner, state.flowId!);
    }),
  );

  it.effect("fails the flow when delivery fails after the requesting client disconnects", () =>
    Effect.gen(function* () {
      const deliveryGate = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        forwardCallback: Deferred.await(deliveryGate).pipe(
          Effect.andThen(
            Effect.fail(
              new ProviderSetupError({
                instanceId,
                operation: "complete",
                detail: "loopback refused",
              }),
            ),
          ),
        ),
      });
      const state = yield* harness.auth.controller.start(owner);
      yield* phase(harness.auth, "waiting");
      const request = yield* harness.auth.controller
        .complete(owner, { flowId: state.flowId!, callbackUrl })
        .pipe(Effect.forkScoped);
      yield* phase(harness.auth, "verifying");
      yield* Fiber.interrupt(request);
      yield* Deferred.succeed(deliveryGate, undefined);
      const failed = yield* phase(harness.auth, "failed");
      assert.include(failed.message ?? "", "Could not deliver");
      assert.isTrue(harness.events.includes("process-close"));
    }),
  );

  it.effect("cancel closes the owned process without forwarding a denial", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const state = yield* harness.auth.controller.start(owner);
      yield* phase(harness.auth, "waiting");
      const wrongOwner = yield* harness.auth.controller
        .cancel(otherOwner, state.flowId!)
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(wrongOwner));
      const cancelled = yield* harness.auth.controller.cancel(owner, state.flowId!);
      assert.equal(cancelled.phase, "cancelled");
      assert.isNull(cancelled.authorizationUrl);
      assert.equal(harness.forwarded(), 0);
      yield* Deferred.await(harness.closed);
      assert.deepEqual(harness.catalog(), ["previous-account-model"]);
    }),
  );

  it.effect("survives subscriber disconnect and does not replace a competing client's flow", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const first = yield* harness.auth.controller.start(owner);
      yield* phase(harness.auth, "waiting");
      const second = yield* harness.auth.controller.start(owner);
      assert.equal(first.flowId, second.flowId);
      const competing = yield* harness.auth.controller.start(otherOwner).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(competing));
      const resumed = yield* phase(harness.auth, "waiting");
      assert.equal(resumed.flowId, first.flowId);
      assert.deepEqual(harness.events, ["process-open", "initialize", "authenticate"]);
      yield* harness.auth.controller.cancel(owner, first.flowId!);
    }),
  );

  it.effect("sign-out closes admission and every process before fresh native logout", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      assert.isUndefined(harness.auth.controller.credentialBinding);
      assert.isUndefined(harness.auth.controller.withAccess);
      const processScope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(processScope, Exit.void));
      const stop = Effect.gen(function* () {
        harness.events.push("chat-close");
        yield* Scope.close(processScope, Exit.void);
      });
      yield* harness.auth.withProcess(stop, Effect.void).pipe(Scope.provide(processScope));
      const stopSessions = Effect.gen(function* () {
        harness.events.push("sessions-stop");
        const denied = yield* harness.auth
          .withProcess(
            Effect.void,
            Effect.sync(() => harness.events.push("late-process")),
          )
          .pipe(Effect.scoped, Effect.exit);
        assert.isTrue(Exit.isFailure(denied));
      });
      const result = yield* harness.auth.controller.logout(stopSessions);
      assert.equal(result.phase, "idle");
      assert.deepEqual(harness.events, [
        "sessions-stop",
        "chat-close",
        "process-open",
        "initialize",
        "logout",
        "catalog-cleared",
        "process-close",
      ]);
      assert.deepEqual(harness.catalog(), []);
      yield* harness.auth.withProcess(Effect.void, Effect.void).pipe(Effect.scoped);
    }),
  );

  it.effect(
    "sign-out interrupts startup without interrupting its caller after startup returns",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const entering = yield* Deferred.make<void>();
        const continueStartup = yield* Deferred.make<void>();
        const processScope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(processScope, Exit.void));
        const task = Effect.gen(function* () {
          yield* Deferred.succeed(entering, undefined);
          yield* Deferred.await(continueStartup);
          harness.events.push("late-spawn");
        });
        const startup = yield* harness.auth
          .withProcess(Scope.close(processScope, Exit.void), task)
          .pipe(Scope.provide(processScope), Effect.forkScoped);
        yield* Deferred.await(entering);
        yield* harness.auth.controller.logout(Effect.void);
        yield* Deferred.succeed(continueStartup, undefined);
        assert.isTrue(Exit.isFailure(yield* Fiber.await(startup)));
        assert.notInclude(harness.events, "late-spawn");
        assert.include(harness.events, "logout");
      }),
  );

  it.effect("failed session stopping still closes owned processes and skips native logout", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const processScope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(processScope, Exit.void));
      const stop = Effect.gen(function* () {
        harness.events.push("chat-close");
        yield* Scope.close(processScope, Exit.void);
      });
      yield* harness.auth.withProcess(stop, Effect.void).pipe(Scope.provide(processScope));
      const result = yield* harness.auth.controller
        .logout(
          Effect.fail(
            new ProviderSetupError({
              instanceId,
              operation: "stopSessions",
              detail: "Stop failed.",
            }),
          ),
        )
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      assert.deepEqual(harness.events, ["chat-close"]);
      assert.deepEqual(harness.catalog(), ["previous-account-model"]);
    }),
  );

  it.effect("finishes sign-out when the requesting client disconnects", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const stopping = yield* Deferred.make<void>();
      const continueStop = yield* Deferred.make<void>();
      const request = yield* harness.auth.controller
        .logout(
          Effect.gen(function* () {
            yield* Deferred.succeed(stopping, undefined);
            yield* Deferred.await(continueStop);
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(stopping);
      yield* Fiber.interrupt(request);
      yield* Deferred.succeed(continueStop, undefined);
      const result = yield* harness.auth.controller.subscribe(owner).pipe(
        Stream.filter((state) => state.message === "Signed out of Google."),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(result.phase, "idle");
      assert.deepEqual(harness.catalog(), []);
      assert.include(harness.events, "logout");
    }),
  );

  it.effect("does not call logout unless the official process advertises it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ supportsLogout: false });
      const result = yield* harness.auth.controller.logout(Effect.void).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      assert.deepEqual(harness.events, ["process-open", "initialize", "process-close"]);
      assert.deepEqual(harness.catalog(), ["previous-account-model"]);
    }),
  );

  it.effect(
    "offers agy-cli-import with accountEmail only when a valid 0600 token file exists and never auto-imports at boot",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const sourceTokenPath = resolveAgyCliTokenPath(userHome);
        const profileTokenPath = path.join(
          profileDirectory,
          "antigravity-acp",
          "antigravity-oauth-token",
        );
        const validPayload = JSON.stringify({
          token: { access_token: "ya29.valid-test-token" },
          id_token_email: "dev@example.com",
          auth_method: "oauth-personal",
        });

        const currentMethods = (auth: AntigravityAuth) =>
          auth.controller.subscribe(owner).pipe(
            Stream.runHead,
            Effect.map((state) => Option.getOrThrow(state).methods),
          );

        const harness = yield* makeHarness({ profileDirectory, userHome });

        // Missing file -> only Google OAuth method offered, nothing written to profile.
        assert.deepEqual(
          (yield* currentMethods(harness.auth))?.map((method) => method.id),
          ["oauth-personal"],
        );
        assert.isFalse(yield* fs.exists(profileTokenPath));

        // Valid 0600 file -> agy-cli-import offered with accountEmail, still NOT auto-imported.
        yield* fs.makeDirectory(path.dirname(sourceTokenPath), { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(sourceTokenPath, validPayload);
        yield* Effect.promise(() => NodeFSP.chmod(sourceTokenPath, 0o600));
        const methods = yield* currentMethods(harness.auth);
        assert.deepEqual(
          methods?.map((method) => method.id),
          ["oauth-personal", AGY_CLI_IMPORT_METHOD_ID],
        );
        const importMethod = methods?.find((method) => method.id === AGY_CLI_IMPORT_METHOD_ID);
        assert.equal(importMethod?.name, "Use agy CLI sign-in");
        assert.equal(importMethod?.type, "agent");
        assert.equal(importMethod?.accountEmail, "dev@example.com");
        assert.isFalse(yield* fs.exists(profileTokenPath));

        // Malformed JSON -> omitted.
        yield* fs.writeFileString(sourceTokenPath, "{not-valid-json");
        yield* Effect.promise(() => NodeFSP.chmod(sourceTokenPath, 0o600));
        assert.deepEqual(
          (yield* currentMethods(harness.auth))?.map((method) => method.id),
          ["oauth-personal"],
        );

        // Oversized (> 64 KiB) -> omitted.
        yield* fs.writeFileString(
          sourceTokenPath,
          JSON.stringify({ token: { access_token: "x".repeat(65 * 1024) } }),
        );
        yield* Effect.promise(() => NodeFSP.chmod(sourceTokenPath, 0o600));
        assert.deepEqual(
          (yield* currentMethods(harness.auth))?.map((method) => method.id),
          ["oauth-personal"],
        );

        if ((yield* HostProcess.Platform) !== "win32") {
          // World-readable 0644 -> omitted.
          yield* fs.writeFileString(sourceTokenPath, validPayload);
          yield* Effect.promise(() => NodeFSP.chmod(sourceTokenPath, 0o644));
          assert.deepEqual(
            (yield* currentMethods(harness.auth))?.map((method) => method.id),
            ["oauth-personal"],
          );

          // Symlink -> omitted.
          if (symlinksSupported) {
            const realTarget = path.join(root, "real-token");
            yield* fs.writeFileString(realTarget, validPayload);
            yield* Effect.promise(() => NodeFSP.chmod(realTarget, 0o600));
            yield* fs.remove(sourceTokenPath);
            yield* fs.symlink(realTarget, sourceTokenPath);
            assert.deepEqual(
              (yield* currentMethods(harness.auth))?.map((method) => method.id),
              ["oauth-personal"],
            );
            yield* fs.remove(sourceTokenPath);
          }
        }

        // Non-personal auth methods omit agy-cli-import and reject starting it.
        yield* fs.writeFileString(sourceTokenPath, validPayload);
        yield* Effect.promise(() => NodeFSP.chmod(sourceTokenPath, 0o600));
        const enterpriseHarness = yield* makeHarness({
          authMethod: "oauth-business",
          profileDirectory,
          userHome,
        });
        assert.isUndefined(yield* currentMethods(enterpriseHarness.auth));
        const rejected = yield* enterpriseHarness.auth.controller
          .start(owner, Effect.void, AGY_CLI_IMPORT_METHOD_ID)
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(rejected));
      }),
  );

  it.effect(
    "imports 0600 agy CLI token, writes origin marker, validates, hydrates models, and performs local-only logout without invoking agy logout",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const sourceTokenPath = resolveAgyCliTokenPath(userHome);
        const profileTokenPath = path.join(
          profileDirectory,
          "antigravity-acp",
          "antigravity-oauth-token",
        );
        const originPath = path.join(
          profileDirectory,
          "antigravity-acp",
          "hobotnica-credential-origin.json",
        );
        const rawPayload = JSON.stringify({
          token: { access_token: "ya29.import-success", refresh_token: "1//refresh-success" },
          id_token_email: "dev@example.com",
          auth_method: "oauth-personal",
        });
        yield* fs.makeDirectory(path.dirname(sourceTokenPath), { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(sourceTokenPath, rawPayload);
        yield* Effect.promise(() => NodeFSP.chmod(sourceTokenPath, 0o600));

        const harness = yield* makeHarness({
          interactive: false,
          profileDirectory,
          userHome,
        });
        const stopSessions = Effect.sync(() => harness.events.push("sessions-stop"));
        yield* harness.auth.controller.start(owner, stopSessions, AGY_CLI_IMPORT_METHOD_ID);
        yield* Deferred.await(harness.authenticateCalled);

        // Token and origin marker are copied with 0600 permissions before validation finishes.
        assert.equal(yield* fs.readFileString(profileTokenPath), rawPayload);
        const origin = yield* readAntigravityCredentialOrigin(profileDirectory, {
          homeDir: userHome,
        });
        assert.equal(origin?.origin, "agy-cli-import");
        if ((yield* HostProcess.Platform) !== "win32") {
          assert.equal(
            (yield* Effect.promise(() => NodeFSP.lstat(profileTokenPath))).mode & 0o777,
            0o600,
          );
          assert.equal(
            (yield* Effect.promise(() => NodeFSP.lstat(originPath))).mode & 0o777,
            0o600,
          );
        }

        yield* Deferred.succeed(harness.authenticated, undefined);
        yield* Deferred.succeed(harness.discovered, undefined);
        const succeeded = yield* phase(harness.auth, "succeeded");
        assert.include(succeeded.message ?? "", "dev@example.com");
        assert.equal(
          succeeded.methods?.find((method) => method.id === AGY_CLI_IMPORT_METHOD_ID)?.accountEmail,
          "dev@example.com",
        );
        assert.deepEqual(harness.catalog(), ["gemini-test"]);
        assert.deepEqual(harness.events, [
          "sessions-stop",
          "process-open",
          "initialize",
          "authenticate",
          "session-new",
          "catalog-published",
          "process-close",
        ]);

        // Logout after import MUST remove local copy ONLY and MUST NOT spawn agy logout.
        harness.events.length = 0;
        const siblingPath = path.join(profileDirectory, "antigravity-acp", "settings.json");
        yield* fs.writeFileString(siblingPath, '{"auth":{"type":"oauth-personal"}}\n');
        const loggedOut = yield* harness.auth.controller.logout(
          Effect.sync(() => harness.events.push("logout-sessions-stop")),
        );
        assert.equal(loggedOut.phase, "idle");
        assert.deepEqual(harness.events, ["logout-sessions-stop", "catalog-cleared"]);
        assert.notInclude(harness.events, "process-open");
        assert.notInclude(harness.events, "logout");
        assert.deepEqual(harness.catalog(), []);
        assert.isFalse(yield* fs.exists(profileTokenPath));
        assert.isFalse(yield* fs.exists(originPath));
        assert.isTrue(yield* fs.exists(siblingPath));
        assert.equal(yield* fs.readFileString(sourceTokenPath), rawPayload);
      }),
  );

  it.effect("rolls back copied token and origin marker when imported token validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(root, "home");
      const profileDirectory = path.join(root, "profile");
      const sourceTokenPath = resolveAgyCliTokenPath(userHome);
      const profileTokenPath = path.join(
        profileDirectory,
        "antigravity-acp",
        "antigravity-oauth-token",
      );
      const originPath = path.join(
        profileDirectory,
        "antigravity-acp",
        "hobotnica-credential-origin.json",
      );
      const rawPayload = JSON.stringify({
        token: { access_token: "ya29.expired-token" },
        id_token_email: "expired@example.com",
      });
      yield* fs.makeDirectory(path.dirname(sourceTokenPath), { recursive: true, mode: 0o700 });
      yield* fs.writeFileString(sourceTokenPath, rawPayload);
      yield* Effect.promise(() => NodeFSP.chmod(sourceTokenPath, 0o600));

      const harness = yield* makeHarness({
        interactive: false,
        profileDirectory,
        userHome,
      });
      yield* harness.auth.controller.start(owner, Effect.void, AGY_CLI_IMPORT_METHOD_ID);
      yield* Deferred.await(harness.authenticateCalled);
      assert.isTrue(yield* fs.exists(profileTokenPath));
      assert.isTrue(yield* fs.exists(originPath));

      yield* Deferred.fail(harness.authenticated, AcpErrors.AcpRequestError.authRequired());
      const failed = yield* phase(harness.auth, "failed");
      assert.include(failed.message ?? "", "rejected or has expired");
      assert.notInclude(failed.message ?? "", "ya29.expired-token");
      assert.isFalse(yield* fs.exists(profileTokenPath));
      assert.isFalse(yield* fs.exists(originPath));
      // Source token in user's ~/.gemini is untouched.
      assert.equal(yield* fs.readFileString(sourceTokenPath), rawPayload);
      assert.deepEqual(harness.catalog(), ["previous-account-model"]);
    }),
  );

  it.effect(
    "restores an existing Google sign-in token byte-for-byte when a subsequent agy-cli-import fails, is cancelled, or times out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const acpDirectory = path.join(profileDirectory, "antigravity-acp");
        const sourceTokenPath = resolveAgyCliTokenPath(userHome);
        const profileTokenPath = path.join(acpDirectory, "antigravity-oauth-token");
        const originPath = path.join(acpDirectory, "hobotnica-credential-origin.json");

        const existingGoogleToken = JSON.stringify({
          token: {
            access_token: "ya29.existing-google-signin",
            refresh_token: "1//google-refresh",
          },
          id_token_email: "google-user@example.com",
          auth_method: "oauth-personal",
        });
        const importedPayload = JSON.stringify({
          token: { access_token: "ya29.bad-imported-token" },
          id_token_email: "expired@example.com",
        });

        yield* fs.makeDirectory(path.dirname(sourceTokenPath), { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(sourceTokenPath, importedPayload);
        yield* Effect.promise(() => NodeFSP.chmod(sourceTokenPath, 0o600));

        yield* fs.makeDirectory(acpDirectory, { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(profileTokenPath, existingGoogleToken);
        yield* Effect.promise(() => NodeFSP.chmod(profileTokenPath, 0o600));

        // 1. Failed validation restores prior Google token and removes newly written origin marker.
        const failedHarness = yield* makeHarness({
          interactive: false,
          profileDirectory,
          userHome,
        });
        yield* failedHarness.auth.controller.start(owner, Effect.void, AGY_CLI_IMPORT_METHOD_ID);
        yield* Deferred.await(failedHarness.authenticateCalled);
        assert.equal(yield* fs.readFileString(profileTokenPath), importedPayload);
        assert.isTrue(yield* fs.exists(originPath));

        yield* Deferred.fail(failedHarness.authenticated, AcpErrors.AcpRequestError.authRequired());
        yield* phase(failedHarness.auth, "failed");
        assert.equal(yield* fs.readFileString(profileTokenPath), existingGoogleToken);
        assert.isFalse(yield* fs.exists(originPath));
        assert.deepEqual(failedHarness.catalog(), ["previous-account-model"]);
        if ((yield* HostProcess.Platform) !== "win32") {
          assert.equal(
            (yield* Effect.promise(() => NodeFSP.lstat(profileTokenPath))).mode & 0o777,
            0o600,
          );
        }

        // 2. Cancelled / interrupted validation restores prior Google token and removes origin marker.
        const cancelHarness = yield* makeHarness({
          interactive: false,
          profileDirectory,
          userHome,
        });
        const cancelFlow = yield* cancelHarness.auth.controller.start(
          owner,
          Effect.void,
          AGY_CLI_IMPORT_METHOD_ID,
        );
        yield* Deferred.await(cancelHarness.authenticateCalled);
        assert.equal(yield* fs.readFileString(profileTokenPath), importedPayload);
        assert.isTrue(yield* fs.exists(originPath));

        const cancelled = yield* cancelHarness.auth.controller.cancel(owner, cancelFlow.flowId!);
        assert.equal(cancelled.phase, "cancelled");
        assert.equal(yield* fs.readFileString(profileTokenPath), existingGoogleToken);
        assert.isFalse(yield* fs.exists(originPath));

        // 3. Timed-out validation restores prior Google token AND prior origin marker if one existed.
        const previousOriginJson = `${JSON.stringify({
          origin: "agy-cli-import",
          importedAt: "2026-11-01T12:00:00.000Z",
        })}\n`;
        yield* fs.writeFileString(originPath, previousOriginJson);
        yield* Effect.promise(() => NodeFSP.chmod(originPath, 0o600));

        const timeoutHarness = yield* makeHarness({
          interactive: false,
          profileDirectory,
          userHome,
        });
        yield* timeoutHarness.auth.controller.start(owner, Effect.void, AGY_CLI_IMPORT_METHOD_ID);
        yield* Deferred.await(timeoutHarness.authenticateCalled);
        assert.equal(yield* fs.readFileString(profileTokenPath), importedPayload);

        yield* TestClock.adjust("300 seconds");
        const timedOut = yield* phase(timeoutHarness.auth, "failed");
        assert.include(timedOut.message ?? "", "timed out");
        assert.equal(yield* fs.readFileString(profileTokenPath), existingGoogleToken);
        assert.equal(yield* fs.readFileString(originPath), previousOriginJson);
        assert.equal(yield* fs.readFileString(sourceTokenPath), importedPayload);
      }),
  );

  it.effect(
    "clears stale import origin marker after in-app Google code login so logout invokes agy logout",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const acpDirectory = path.join(profileDirectory, "antigravity-acp");
        const originPath = path.join(acpDirectory, "hobotnica-credential-origin.json");
        yield* fs.makeDirectory(acpDirectory, { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(
          originPath,
          JSON.stringify({ origin: "agy-cli-import", importedAt: "2026-11-27T00:00:00.000Z" }),
        );

        const harness = yield* makeHarness({
          codeLogin: true,
          profileDirectory,
          userHome,
        });
        const startedFlow = yield* harness.auth.controller.start(owner);
        yield* phase(harness.auth, "waiting");
        yield* harness.auth.controller.respond!(owner, {
          instanceId,
          flowId: startedFlow.flowId!,
          interactionId: startedFlow.flowId!,
          response: { type: "credentials", values: { code: "4/0Ab-code" } },
        });
        yield* Deferred.succeed(harness.authenticated, undefined);
        yield* Deferred.succeed(harness.discovered, undefined);
        yield* phase(harness.auth, "succeeded");
        assert.isFalse(yield* fs.exists(originPath));

        harness.events.length = 0;
        const loggedOut = yield* harness.auth.controller.logout(Effect.void);
        assert.equal(loggedOut.phase, "idle");
        assert.equal(loggedOut.message, "Signed out of Google.");
        assert.deepEqual(harness.events, [
          "process-open",
          "initialize",
          "logout",
          "catalog-cleared",
          "process-close",
        ]);
      }),
  );
});

const decodeAntigravitySettings = Schema.decodeSync(AntigravitySettings);
const antigravityDriver = ProviderDriverKind.make("antigravity");
const providerLayerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-antigravity-auth-email-test-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

it.layer(providerLayerTest)("AntigravityProvider auth.email", (it) => {
  it.effect(
    "populates auth.email on startup probe and session start, and clears it on sign-out and auth failure",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const homeDir = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const acpDir = path.join(profileDirectory, "antigravity-acp");
        const tokenPath = path.join(acpDir, "antigravity-oauth-token");
        yield* fs.makeDirectory(acpDir, { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(
          tokenPath,
          JSON.stringify({
            token: { access_token: "ya29.alice", refresh_token: "1//alice" },
            id_token_email: "alice@example.com",
            auth_method: "oauth-personal",
          }),
        );
        yield* Effect.promise(() => NodeFSP.chmod(tokenPath, 0o600));

        const probeReady = yield* Deferred.make<AcpSchema.InitializeResponse>();
        const provider = yield* makeAntigravityProvider(
          decodeAntigravitySettings({ enabled: true }),
          {
            stampIdentity: (snapshot) =>
              Effect.succeed({ ...snapshot, instanceId, driver: antigravityDriver }),
            auth: { type: "oauth-personal", label: "Google account" },
            resolveAccountEmail: () => readProfileAccountEmail(profileDirectory, { homeDir }),
            probe: Deferred.await(probeReady),
            supportsTextGeneration: Effect.succeed(true),
          },
        );
        const initialUpdate = yield* Stream.toPull(
          provider.snapshot.streamChanges.pipe(Stream.filter((snapshot) => snapshot.installed)),
        );
        yield* Deferred.succeed(probeReady, initialized);
        yield* initialUpdate;

        const probed = yield* provider.snapshot.getSnapshot;
        assert.equal(probed.auth.status, "unknown");
        assert.equal(probed.auth.email, "alice@example.com");

        yield* provider.onSessionStarted(started);
        const authenticated = yield* provider.snapshot.getSnapshot;
        assert.deepEqual(authenticated.auth, {
          status: "authenticated",
          type: "oauth-personal",
          label: "Google account",
          email: "alice@example.com",
        });

        // Token rotation updates email on subsequent refresh.
        yield* fs.writeFileString(
          tokenPath,
          JSON.stringify({
            token: { access_token: "ya29.bob", refresh_token: "1//bob" },
            id_token_email: "bob@example.com",
            auth_method: "oauth-personal",
          }),
        );
        yield* Effect.promise(() => NodeFSP.chmod(tokenPath, 0o600));
        const refreshed = yield* provider.snapshot.refresh;
        assert.equal(refreshed.auth.email, "bob@example.com");

        // Both sign-out and auth-required clear email and stay cleared across refreshes.
        for (const clear of [provider.onSignedOut, provider.onAuthRequired]) {
          yield* provider.onSessionStarted(started);
          assert.equal((yield* provider.snapshot.getSnapshot).auth.email, "bob@example.com");
          yield* clear;
          const cleared = yield* provider.snapshot.getSnapshot;
          assert.equal(cleared.auth.status, "unauthenticated");
          assert.isUndefined(cleared.auth.email);

          const refreshedAfterClear = yield* provider.snapshot.refresh;
          assert.equal(refreshedAfterClear.auth.status, "unauthenticated");
          assert.isUndefined(refreshedAfterClear.auth.email);
        }
      }),
  );

  it.effect("does not resolve or attach personal OAuth email for API key auth methods", () =>
    Effect.gen(function* () {
      let resolveCalls = 0;
      const probeReady = yield* Deferred.make<AcpSchema.InitializeResponse>();
      const provider = yield* makeAntigravityProvider(
        decodeAntigravitySettings({ enabled: true, authMethod: "gemini-api-key" }),
        {
          stampIdentity: (snapshot) =>
            Effect.succeed({ ...snapshot, instanceId, driver: antigravityDriver }),
          auth: { type: "gemini-api-key", label: "Gemini API key" },
          resolveAccountEmail: () =>
            Effect.sync(() => {
              resolveCalls += 1;
              return "should-not-appear@example.com";
            }),
          probe: Deferred.await(probeReady),
          supportsTextGeneration: Effect.succeed(true),
        },
      );
      const initialUpdate = yield* Stream.toPull(
        provider.snapshot.streamChanges.pipe(Stream.filter((snapshot) => snapshot.installed)),
      );
      yield* Deferred.succeed(probeReady, initialized);
      yield* initialUpdate;

      assert.isUndefined((yield* provider.snapshot.getSnapshot).auth.email);
      yield* provider.onSessionStarted(started);
      assert.isUndefined((yield* provider.snapshot.getSnapshot).auth.email);
      assert.equal(resolveCalls, 0);
    }),
  );

  it.effect("populates auth.email after agy CLI import and clears it on logout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(root, "home");
      const profileDirectory = path.join(root, "profile");
      const sourceTokenPath = resolveAgyCliTokenPath(userHome);
      yield* fs.makeDirectory(path.dirname(sourceTokenPath), { recursive: true, mode: 0o700 });
      yield* fs.writeFileString(
        sourceTokenPath,
        JSON.stringify({
          token: { access_token: "ya29.imported", refresh_token: "1//imported" },
          id_token_email: "imported@example.com",
          auth_method: "oauth-personal",
        }),
      );
      yield* Effect.promise(() => NodeFSP.chmod(sourceTokenPath, 0o600));

      const provider = yield* makeAntigravityProvider(
        decodeAntigravitySettings({ enabled: true }),
        {
          stampIdentity: (snapshot) =>
            Effect.succeed({ ...snapshot, instanceId, driver: antigravityDriver }),
          auth: { type: "oauth-personal", label: "Google account" },
          resolveAccountEmail: () =>
            readProfileAccountEmail(profileDirectory, { homeDir: userHome }),
          probe: Effect.succeed(initialized),
          supportsTextGeneration: Effect.succeed(true),
        },
      );
      const auth = yield* makeAntigravityAuth({
        instanceId,
        authMethod: "oauth-personal",
        profileDirectory,
        userHome,
        makeRuntime: () =>
          Effect.succeed({
            initialize: () => Effect.succeed(initialized),
            start: () => Effect.succeed(started),
            request: () => Effect.succeed({}),
          }),
        onAuthenticated: (result) => provider.onSessionStarted(result),
        onSignedOut: provider.onSignedOut,
      });

      yield* auth.controller.start(owner, Effect.void, AGY_CLI_IMPORT_METHOD_ID);
      yield* phase(auth, "succeeded");
      const signedIn = yield* provider.snapshot.getSnapshot;
      assert.equal(signedIn.auth.status, "authenticated");
      assert.equal(signedIn.auth.email, "imported@example.com");

      yield* auth.controller.logout(Effect.void);
      const signedOut = yield* provider.snapshot.getSnapshot;
      assert.equal(signedOut.auth.status, "unauthenticated");
      assert.isUndefined(signedOut.auth.email);
    }),
  );

  it.effect(
    "preserves a signed-in Google account, models, and backup token when agy CLI import fails with sign-in required",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const sourceTokenPath = resolveAgyCliTokenPath(userHome);
        const profileTokenPath = path.join(
          profileDirectory,
          "antigravity-acp",
          path.basename(sourceTokenPath),
        );
        const accountAToken = JSON.stringify({
          token: { access_token: "ya29.account-a", refresh_token: "1//account-a" },
          id_token_email: "account-a@example.com",
          auth_method: "oauth-personal",
        });
        const expiredBToken = JSON.stringify({
          token: { access_token: "ya29.expired-b", refresh_token: "1//expired-b" },
          id_token_email: "expired-b@example.com",
          auth_method: "oauth-personal",
        });
        yield* fs.makeDirectory(path.dirname(profileTokenPath), { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(profileTokenPath, accountAToken);
        yield* Effect.promise(() => NodeFSP.chmod(profileTokenPath, 0o600));
        yield* fs.makeDirectory(path.dirname(sourceTokenPath), { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(sourceTokenPath, expiredBToken);
        yield* Effect.promise(() => NodeFSP.chmod(sourceTokenPath, 0o600));

        const provider = yield* makeAntigravityProvider(
          decodeAntigravitySettings({ enabled: true }),
          {
            stampIdentity: (snapshot) =>
              Effect.succeed({ ...snapshot, instanceId, driver: antigravityDriver }),
            auth: { type: "oauth-personal", label: "Google account" },
            resolveAccountEmail: () =>
              readProfileAccountEmail(profileDirectory, { homeDir: userHome }),
            probe: Effect.succeed(initialized),
            supportsTextGeneration: Effect.succeed(true),
          },
        );
        yield* provider.onSessionStarted(started);
        const beforeImport = yield* provider.snapshot.getSnapshot;
        assert.equal(beforeImport.auth.status, "authenticated");
        assert.equal(beforeImport.auth.email, "account-a@example.com");
        assert.deepStrictEqual(
          beforeImport.models.map((model) => model.slug),
          ["gemini-test"],
        );

        const runtimeInputs: Array<{ readonly notifyAuthRequired?: boolean }> = [];
        const auth = yield* makeAntigravityAuth({
          instanceId,
          authMethod: "oauth-personal",
          profileDirectory,
          userHome,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInputs.push(
                input.notifyAuthRequired === undefined
                  ? {}
                  : { notifyAuthRequired: input.notifyAuthRequired },
              );
              return {
                initialize: () => Effect.succeed(initialized),
                start: () =>
                  Effect.fail(
                    new AcpErrors.AcpTransportError({
                      detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
                      cause: undefined,
                    }),
                  ),
                request: () => Effect.succeed({}),
              };
            }),
          onAuthenticated: (result) => provider.onSessionStarted(result),
          onSignedOut: provider.onSignedOut,
        });

        yield* auth.controller.start(owner, Effect.void, AGY_CLI_IMPORT_METHOD_ID);
        const failed = yield* phase(auth, "failed");
        assert.include(failed.message ?? "", "rejected or has expired");
        assert.deepStrictEqual(runtimeInputs, [{ notifyAuthRequired: false }]);
        assert.equal(yield* fs.readFileString(profileTokenPath), accountAToken);
        assert.isUndefined(
          yield* readAntigravityCredentialOrigin(profileDirectory, { homeDir: userHome }),
        );

        const afterImport = yield* provider.snapshot.getSnapshot;
        assert.equal(afterImport.status, "ready");
        assert.equal(afterImport.auth.status, "authenticated");
        assert.equal(afterImport.auth.email, "account-a@example.com");
        assert.deepStrictEqual(
          afterImport.models.map((model) => model.slug),
          ["gemini-test"],
        );
      }),
  );
});
