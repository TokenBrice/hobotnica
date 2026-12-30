import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderAuthState } from "@hobotnica/contracts";
import { AcpRegistrySettings } from "../settings.ts";
import * as Deferred from "effect/Deferred";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as AcpSchema from "effect-acp/compat";
import { AcpProcessExitedError, AcpRequestError } from "effect-acp/errors";

import * as PtyAdapter from "@hobotnica/shared/PtyAdapter";
import { formatFailureDetail, makeAcpRegistryAuth } from "./auth.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const instanceId = ProviderInstanceId.make("acp-auth-test");
const browserMethod = { id: "browser", name: "Browser", type: "agent" as const };
const terminalMethod = {
  id: "terminal",
  name: "Terminal",
  type: "terminal" as const,
  args: ["login"],
  env: { LOGIN: "yes", OVERRIDE: "method" },
};
const resolved: AcpRegistrySupport.ResolvedAcpRegistryAgent = {
  spawn: {
    command: "/managed/agent",
    args: ["--acp"],
    env: { OVERRIDE: "spawn", AGENT_HOME: "/custom/home" },
  },
};
const catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"] = {
  inspect: () =>
    Effect.succeed({
      status: "ready",
      agentId: "test-agent",
      version: null,
    }),
  resolve: () => Effect.succeed(resolved),
};

const loginSecret = "1234567890abcdef.SecretPart9876";
const loginPin = "482913";

const makeHarness = (
  method: AcpSchema.AuthMethod,
  failVerification = false,
  settings = decodeSettings({ source: "registry", agentId: "test-agent" }),
  providerInstanceId = instanceId,
  authenticateError?: AcpRequestError,
  logoutError?: AcpRequestError | AcpProcessExitedError,
) =>
  Effect.gen(function* () {
    const verify = yield* Deferred.make<void>();
    const changed: boolean[] = [];
    const closed: number[] = [];
    const authenticated: string[] = [];
    const started: number[] = [];
    const ended: string[] = [];
    const environments: Array<NodeJS.ProcessEnv | undefined> = [];
    let runtimes = 0;
    let terminalSpawn: PtyAdapter.PtySpawnInput | undefined;
    let data: ((data: string) => void) | undefined;
    let exit: ((event: PtyAdapter.PtyExitEvent) => void) | undefined;
    let killed = false;
    let closedBeforeTerminal = false;
    let resolveFailure: AcpRegistrySupport.AcpRegistryError | undefined;
    const written: Array<string | Buffer> = [];
    const sizes: number[][] = [];
    const controller = yield* makeAcpRegistryAuth({
      instanceId: providerInstanceId,
      settings,
      cwd: "/workspace",
      environment: { PATH: "/tools", OVERRIDE: "base" },
      sensitiveValues: [loginSecret, loginPin],
      onChanged: (value) =>
        Effect.sync(() => {
          changed.push(value);
        }),
      makeRuntime: () =>
        Effect.gen(function* () {
          const id = ++runtimes;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed.push(id);
              ended.push("runtime");
            }),
          );
          const initialized: AcpSchema.InitializeResponse = {
            protocolVersion: 2,
            agentCapabilities: { sessionCapabilities: { close: {} } },
            authMethods: [method],
          };
          let elicitation:
            | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleElicitation"]>[0]
            | undefined;
          return {
            initialize: () => Effect.succeed(initialized),
            handleElicitation: (handler) =>
              Effect.sync(() => {
                elicitation = handler;
              }),
            authenticate: (methodId) =>
              Effect.gen(function* () {
                authenticated.push(methodId);
                if (authenticateError !== undefined) {
                  return yield* authenticateError;
                }
                if (elicitation)
                  yield* elicitation(
                    {
                      mode: "url",
                      url: "https://example.com/login",
                      elicitationId: "consent",
                      requestId: "login",
                      message: "Sign in",
                    },
                    { requestId: "login", method: "elicitation/create" },
                  );
              }),
            start: () =>
              Effect.gen(function* () {
                started.push(id);
                yield* Deferred.await(verify);
                if (failVerification)
                  return yield* new AcpRequestError({
                    method: "session/new",
                    code: -32000,
                    errorMessage: "Authentication required",
                  });
                return {
                  sessionId: "verified",
                  initializeResult: initialized,
                  sessionSetupResult: { sessionId: "verified" },
                  modelConfigId: undefined,
                };
              }),
            closeSession: (sessionId) =>
              Effect.sync(() => {
                ended.push(`close:${sessionId}`);
                return {};
              }),
            deleteSession: (sessionId) =>
              Effect.sync(() => {
                ended.push(`delete:${sessionId}`);
                return {};
              }),
            logout: logoutError === undefined ? Effect.succeed({}) : Effect.fail(logoutError),
          };
        }),
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
        ...catalog,
        resolve: (_settings, _cwd, environment) =>
          Effect.suspend(() => {
            environments.push(environment);
            return resolveFailure === undefined
              ? Effect.succeed(resolved)
              : Effect.fail(resolveFailure);
          }),
        inspect: () =>
          Effect.sync(() => ({
            status: "ready" as const,
            agentId: "test-agent",
            version: null,
          })),
      }),
      Effect.provideService(PtyAdapter.PtyAdapter, {
        spawn: (input) =>
          Effect.sync(() => {
            terminalSpawn = input;
            closedBeforeTerminal = closed.includes(runtimes);
            return {
              pid: 123,
              write: (input) => {
                written.push(input);
              },
              resize: (cols, rows) => {
                sizes.push([cols, rows]);
              },
              kill: () => {
                killed = true;
              },
              onData: (callback) => {
                data = callback;
                return () => {
                  data = undefined;
                };
              },
              onExit: (callback) => {
                exit = callback;
                return () => {
                  exit = undefined;
                };
              },
            };
          }),
      }),
    );
    const state = (predicate: (state: ProviderAuthState) => boolean) =>
      controller
        .subscribe("owner")
        .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
    const phase = (phase: ProviderAuthState["phase"]) => state((value) => value.phase === phase);
    yield* state((value) => (value.methods?.length ?? 0) > 0);
    return {
      controller,
      verify,
      changed,
      closed,
      authenticated,
      started,
      ended,
      environments,
      phase,
      state,
      terminalSpawn: () => terminalSpawn,
      closedBeforeTerminal: () => closedBeforeTerminal,
      data: (value: string) => data?.(value),
      exit: (exitCode: number) => exit?.({ exitCode, signal: null }),
      killed: () => killed,
      written,
      sizes,
      runtimes: () => runtimes,
      failResolve: (error: AcpRegistrySupport.AcpRegistryError) => {
        resolveFailure = error;
      },
    };
  }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

it.effect("keeps local credentials separate from a matching registry agent ID", () =>
  Effect.gen(function* () {
    const registry = yield* makeHarness(browserMethod);
    const local = yield* makeHarness(
      browserMethod,
      false,
      decodeSettings({ source: "local", commandPath: "/different/agent" }),
      ProviderInstanceId.make("test-agent"),
    );
    assert.deepEqual(registry.controller.credentialBinding, {
      owner: "provider",
      key: "acp:test-agent",
    });
    assert.deepEqual(local.controller.credentialBinding, {
      owner: "provider",
      key: "acp:local:test-agent",
    });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "discovers methods without signing in, then waits for browser consent and session verification",
  () =>
    Effect.gen(function* () {
      const h = yield* makeHarness(browserMethod);
      assert.deepEqual(h.authenticated, []);
      assert.deepEqual(h.started, []);
      assert.deepEqual(h.closed, [1]);
      const flow = yield* h.controller.start("owner", Effect.void, "browser");
      const waiting = yield* h.phase("waiting");
      assert.deepEqual(waiting.interaction, {
        type: "browser",
        id: "consent",
        url: "https://example.com/login",
        requiresConsent: true,
      });
      yield* h.controller.respond!("owner", {
        instanceId,
        flowId: flow.flowId!,
        interactionId: "consent",
        response: { type: "browser", action: "accept" },
      });
      yield* h.phase("verifying");
      assert.deepEqual(h.changed, []);
      yield* Deferred.succeed(h.verify, undefined);
      yield* h.phase("succeeded");
      assert.deepEqual(h.authenticated, ["browser"]);
      assert.deepEqual(h.changed, [true]);
      assert.deepEqual(h.closed, [1, 2, 3]);
      yield* h.controller.logout(Effect.void);
      assert.deepEqual(h.changed, [true, false]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "runs terminal auth directly with the resolved environment and reconnects to verify",
  () =>
    Effect.gen(function* () {
      const h = yield* makeHarness(terminalMethod);
      const flow = yield* h.controller.start("owner", Effect.void, "terminal");
      yield* h.phase("waiting");
      assert.isTrue(h.closedBeforeTerminal());
      assert.deepEqual(h.terminalSpawn(), {
        shell: "/managed/agent",
        args: ["--acp", "login"],
        cwd: "/workspace",
        cols: 80,
        rows: 24,
        env: { PATH: "/tools", OVERRIDE: "method", AGENT_HOME: "/custom/home", LOGIN: "yes" },
      });
      h.data("Enter code: ");
      const output = yield* h.state(
        (value) =>
          value.interaction?.type === "terminal" && value.interaction.output === "Enter code: ",
      );
      assert.strictEqual(
        output.interaction?.type === "terminal" && output.interaction.outputOffset,
        12,
      );
      yield* h.controller.respond!("owner", {
        instanceId,
        flowId: flow.flowId!,
        interactionId: "terminal",
        response: { type: "terminal", data: "123\r", size: { cols: 100, rows: 30 } },
      });
      yield* h.controller.respond!("owner", {
        instanceId,
        flowId: flow.flowId!,
        interactionId: "terminal",
        response: { type: "terminal", data: "\x1b[M \x80(", binary: true },
      });
      assert.deepEqual(h.written, ["123\r", Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0x80, 0x28])]);
      assert.deepEqual(h.sizes, [[100, 30]]);
      h.exit(0);
      yield* h.phase("verifying");
      assert.isTrue(h.killed());
      assert.deepEqual(h.authenticated, []);
      yield* Deferred.succeed(h.verify, undefined);
      yield* h.phase("succeeded");
      assert.deepEqual(h.started, [4]);
      assert.deepEqual(h.changed, [true]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("ends the session a sign-in check opened before its agent stops", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness(terminalMethod);
    yield* h.controller.start("owner", Effect.void, "terminal");
    yield* h.phase("waiting");
    h.exit(0);
    yield* h.phase("verifying");
    h.ended.length = 0;
    yield* Deferred.succeed(h.verify, undefined);
    yield* h.phase("succeeded");
    assert.deepEqual(h.ended, ["close:verified", "delete:verified", "runtime"]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("keeps a GLM sign-in check out of the user's session history", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const h = yield* makeHarness(
      terminalMethod,
      false,
      // A saved registry row with a command path runs that local executable.
      decodeSettings({ source: "registry", agentId: "glm", commandPath: "/tools/glm-acp-agent" }),
    );
    assert.deepEqual(h.controller.credentialBinding?.key, `acp:local:${instanceId}`);
    h.environments.length = 0;
    yield* h.controller.start("owner", Effect.void, "terminal");
    yield* h.phase("waiting");
    h.exit(0);
    yield* h.phase("verifying");
    // Method discovery only initializes the agent, so it opens no session to keep out of history.
    const [discovery, ...signIn] = h.environments;
    assert.isUndefined(discovery?.ACP_GLM_SESSION_DIR);
    const directories = signIn.map((environment) => environment?.ACP_GLM_SESSION_DIR ?? "");
    assert.lengthOf(directories, 2);
    for (const directory of directories) assert.isTrue(yield* fs.exists(directory));
    yield* Deferred.succeed(h.verify, undefined);
    yield* h.phase("succeeded");
    for (const directory of directories) assert.isFalse(yield* fs.exists(directory));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("cancels the login PTY and rejects further terminal input", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness(terminalMethod);
    const flow = yield* h.controller.start("owner");
    yield* h.phase("waiting");
    yield* h.controller.cancel("owner", flow.flowId!);
    assert.isTrue(h.killed());
    assert.deepEqual(h.started, []);
    assert.deepEqual(h.changed, []);
    assert.strictEqual(
      (yield* h.controller.respond!("owner", {
        instanceId,
        flowId: flow.flowId!,
        interactionId: "terminal",
        response: { type: "terminal", data: "late\r" },
      }).pipe(Effect.result))._tag,
      "Failure",
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("does not report authentication when post-login verification fails", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness(terminalMethod, true);
    yield* h.controller.start("owner");
    yield* h.phase("waiting");
    h.exit(0);
    yield* h.phase("verifying");
    yield* Deferred.succeed(h.verify, undefined);
    const failed = yield* h.phase("failed");
    assert.deepEqual(h.changed, []);
    assert.isTrue(h.killed());
    assert.strictEqual(
      failed.message,
      "The provider could not create a session after terminal sign-in. Authentication required",
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("resolves the agent again before verifying a terminal sign-in", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness(terminalMethod);
    yield* h.controller.start("owner", Effect.void, "terminal");
    yield* h.phase("waiting");
    // The launcher now points somewhere the catalog refuses, such as into ~/.t3.
    h.failResolve(
      new AcpRegistrySupport.AcpRegistryError({
        reason: "runner_unavailable",
        detail: "Refusing to use the retargeted launcher.",
      }),
    );
    h.exit(0);
    const failed = yield* h.phase("failed");
    assert.include(failed.message, "Could not prepare the selected ACP agent.");
    assert.deepEqual(h.started, []);
    assert.deepEqual(h.changed, []);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("surfaces what the login command printed when it exits non-zero", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness(terminalMethod);
    yield* h.controller.start("owner", Effect.void, "terminal");
    yield* h.phase("waiting");
    h.data("Connect to the VPN, then sign in again.\r\n");
    h.exit(1);
    const failed = yield* h.phase("failed");
    assert.strictEqual(
      failed.message,
      "The provider login command did not finish successfully. Connect to the VPN, then sign in again.",
    );
    assert.deepEqual(h.changed, []);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("redacts instance secrets from what a failed login command printed", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness(terminalMethod);
    yield* h.controller.start("owner", Effect.void, "terminal");
    yield* h.phase("waiting");
    h.data(`401 Unauthorized for key ${loginSecret}\r\n`);
    h.exit(1);
    const failed = yield* h.phase("failed");
    assert.strictEqual(
      failed.message,
      "The provider login command did not finish successfully. 401 Unauthorized for key [redacted]",
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("surfaces the agent error message when authenticate fails with AcpRequestError", () =>
  Effect.gen(function* () {
    const error = new AcpRequestError({
      method: "authenticate",
      code: -32000,
      errorMessage: "Connect to the VPN, then sign in again.",
    });
    const h = yield* makeHarness(
      browserMethod,
      false,
      decodeSettings({ source: "registry", agentId: "test-agent" }),
      instanceId,
      error,
    );
    yield* h.controller.start("owner", Effect.void, "browser");
    const failed = yield* h.phase("failed");
    assert.strictEqual(
      failed.message,
      "The ACP agent could not complete sign-in. Connect to the VPN, then sign in again.",
    );
    assert.deepEqual(h.changed, []);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("redacts secrets an agent echoes in its sign-in error", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness(
      browserMethod,
      false,
      decodeSettings({ source: "registry", agentId: "test-agent" }),
      instanceId,
      new AcpRequestError({
        method: "authenticate",
        code: -32000,
        errorMessage: `Rejected key ${loginSecret} with Authorization: Bearer abc.def-123`,
        data: { key: loginSecret },
      }),
    );
    yield* h.controller.start("owner", Effect.void, "browser");
    const failed = yield* h.phase("failed");
    assert.strictEqual(
      failed.message,
      "The ACP agent could not complete sign-in. Rejected key [redacted] with Authorization: Bearer [redacted]",
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("sends clients a sign-out error whose cause holds no secret", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness(
      browserMethod,
      false,
      decodeSettings({ source: "registry", agentId: "test-agent" }),
      instanceId,
      undefined,
      new AcpRequestError({
        method: "logout",
        code: -32603,
        errorMessage: `Could not revoke ${loginSecret}`,
        data: { key: loginSecret },
      }),
    );
    const error = yield* Effect.flip(h.controller.logout(Effect.void));
    assert.include(error.detail, "Could not revoke [redacted]");
    assert.instanceOf(error.cause, AcpRequestError);
    assert.notInclude(NodeUtil.inspect(error, { depth: 10 }), loginSecret);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  [
    "a request error",
    new AcpRequestError({ code: -32000, errorMessage: `PIN ${loginPin} was rejected` }),
    "PIN [redacted] was rejected",
  ],
  [
    "a crash",
    new AcpProcessExitedError({ code: 1, stderr: `PIN ${loginPin} was rejected` }),
    undefined,
  ],
] as const)("redacts a six-digit PIN from %s", ([, agentError, detail]) =>
  Effect.gen(function* () {
    const h = yield* makeHarness(
      browserMethod,
      false,
      decodeSettings({ source: "registry", agentId: "test-agent" }),
      instanceId,
      undefined,
      agentError,
    );
    const error = yield* Effect.flip(h.controller.logout(Effect.void));
    if (detail !== undefined) assert.include(error.detail, detail);
    assert.include(String((error.cause as Error).message), "PIN [redacted] was rejected");
    assert.notInclude(NodeUtil.inspect(error, { depth: 10 }), loginPin);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "surfaces the agent error message when post-sign-in verification fails for agent auth",
  () =>
    Effect.gen(function* () {
      const h = yield* makeHarness(browserMethod, true);
      const flow = yield* h.controller.start("owner", Effect.void, "browser");
      yield* h.phase("waiting");
      yield* h.controller.respond!("owner", {
        instanceId,
        flowId: flow.flowId!,
        interactionId: "consent",
        response: { type: "browser", action: "accept" },
      });
      yield* h.phase("verifying");
      yield* Deferred.succeed(h.verify, undefined);
      const failed = yield* h.phase("failed");
      assert.strictEqual(
        failed.message,
        "The provider could not create a session after sign-in. Authentication required",
      );
      assert.deepEqual(h.changed, []);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it("formatFailureDetail handles all cause types and formatting edge cases cleanly", () => {
  const baseWithPeriod = "The ACP agent could not complete sign-in.";
  const baseWithoutPeriod = "The ACP agent could not complete sign-in";

  // 1. undefined or null cause
  assert.strictEqual(formatFailureDetail(baseWithPeriod, undefined), baseWithPeriod);
  assert.strictEqual(formatFailureDetail(baseWithPeriod, null), baseWithPeriod);

  // 2. plain Error object, string, number, or object defect
  assert.strictEqual(
    formatFailureDetail(baseWithPeriod, new Error("Something broke")),
    baseWithPeriod,
  );
  assert.strictEqual(formatFailureDetail(baseWithPeriod, "string error"), baseWithPeriod);
  assert.strictEqual(formatFailureDetail(baseWithPeriod, { foo: "bar" }), baseWithPeriod);

  // 3. AcpRequestError with empty or whitespace-only errorMessage
  const emptyError = new AcpRequestError({
    method: "authenticate",
    code: -32000,
    errorMessage: "",
  });
  const whitespaceError = new AcpRequestError({
    method: "authenticate",
    code: -32000,
    errorMessage: "   \t\n  ",
  });
  assert.strictEqual(formatFailureDetail(baseWithPeriod, emptyError), baseWithPeriod);
  assert.strictEqual(formatFailureDetail(baseWithPeriod, whitespaceError), baseWithPeriod);

  // 4. AcpRequestError with valid message: ensure no double periods, clean separation
  const validError = new AcpRequestError({
    method: "authenticate",
    code: -32000,
    errorMessage: "Connect to the VPN, then sign in again.",
  });
  assert.strictEqual(
    formatFailureDetail(baseWithPeriod, validError),
    "The ACP agent could not complete sign-in. Connect to the VPN, then sign in again.",
  );
  assert.strictEqual(
    formatFailureDetail(baseWithoutPeriod, validError),
    "The ACP agent could not complete sign-in. Connect to the VPN, then sign in again.",
  );

  // 5. AcpRequestError with trimmed message and message without ending period
  const unpunctError = new AcpRequestError({
    method: "authenticate",
    code: -32000,
    errorMessage: "  Invalid credentials  ",
  });
  assert.strictEqual(
    formatFailureDetail(baseWithPeriod, unpunctError),
    "The ACP agent could not complete sign-in. Invalid credentials",
  );

  // 6. Nested Cause (e.g. Cause.fail or Cause.die wrapping AcpRequestError)
  assert.strictEqual(
    formatFailureDetail(baseWithPeriod, Cause.fail(validError)),
    "The ACP agent could not complete sign-in. Connect to the VPN, then sign in again.",
  );
  assert.strictEqual(
    formatFailureDetail(baseWithPeriod, Cause.die(validError)),
    "The ACP agent could not complete sign-in. Connect to the VPN, then sign in again.",
  );

  // 7. Extremely long error message: truncates to 500 characters with ellipsis
  const longText = "A".repeat(600);
  const longError = new AcpRequestError({
    method: "authenticate",
    code: -32000,
    errorMessage: longText,
  });
  const expectedLong = `The ACP agent could not complete sign-in. ${"A".repeat(500)}…`;
  assert.strictEqual(formatFailureDetail(baseWithPeriod, longError), expectedLong);
});
